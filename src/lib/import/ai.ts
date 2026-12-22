import Anthropic from "@anthropic-ai/sdk";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { DB } from "@/db/client";
import { categories, payeeMappings, transactions } from "@/db/schema";
import { normalizeKey } from "@/lib/format";
import type { ParsedRow } from "./parse";
import { isPlaceholderPayee, resolve, type ResolveContext } from "./resolve";

const MODEL = "claude-haiku-5-5";
const BATCH_SIZE = 40;
const CONCURRENCY = 3;
const CACHE_TTL_MS = 30 * 60_000;

export interface AiSuggestion {
  /** Clean payee name ("Rewe", "Bäckerei", …). */
  payee: string;
  /** Exact categories.name, or null when nothing fits. */
  category: string | null;
  /** high: clearly a payee/category already known in the DB. low: plausible guess, still needs review. */
  confident: boolean;
}

/** Keyed by normalizeKey(rawName). */
export type AiSuggestions = Map<string, AiSuggestion>;

export interface AiResult {
  suggestions: AiSuggestions;
  /** Set when the AI step was skipped or failed; the import itself continues without it. */
  error?: string;
}

interface Candidate {
  key: string;
  rawName: string;
  /** Payee a mapping/rule already found (category missing) – keep it, only categorize. */
  knownPayee: string | null;
  purposes: string[];
  amounts: number[];
  bookingTypes: string[];
  iban: string;
  ibanHints: string[];
}

export function aiEnabled(): boolean {
  return !!process.env.ANTHROPIC_API_KEY && process.env.AI_CATEGORIZE !== "0";
}

// Preview and confirm run on the same file; don't pay for the same answers twice.
const cache = new Map<string, { at: number; s: AiSuggestion | null }>();

/** Rows the rule/mapping pipeline can't settle and a model could: no payee or no category, not a placeholder like "Amazon X". */
function collectCandidates(rows: ParsedRow[], ctx: ResolveContext, skipHashes: Set<string>): Candidate[] {
  const byKey = new Map<string, Candidate>();
  for (const row of rows) {
    if (row.kind === "skip" || !row.rawName || skipHashes.has(row.hash)) continue;
    const r = resolve(row, ctx);
    if (!r.needsReview || (r.payee && isPlaceholderPayee(r.payee))) continue;
    const key = normalizeKey(row.rawName);
    let c = byKey.get(key);
    if (!c) {
      c = { key, rawName: row.rawName, knownPayee: r.payee, purposes: [], amounts: [], bookingTypes: [], iban: "", ibanHints: [] };
      byKey.set(key, c);
    }
    if (c.purposes.length < 3 && row.purpose && !c.purposes.includes(row.purpose)) c.purposes.push(row.purpose.slice(0, 140));
    if (c.amounts.length < 3) c.amounts.push(row.amountCents);
    if (row.bookingType && !c.bookingTypes.includes(row.bookingType)) c.bookingTypes.push(row.bookingType);
    if (row.iban && !c.iban) c.iban = row.iban;
  }
  return [...byKey.values()];
}

function existingHashes(db: DB, rows: ParsedRow[]): Set<string> {
  return new Set(
    db.select({ hash: transactions.hash }).from(transactions)
      .where(inArray(transactions.hash, rows.map((r) => r.hash))).all().map((r) => r.hash),
  );
}

/** How many recipients would be sent to Claude. Purely local. */
export function countAiCandidates(db: DB, rows: ParsedRow[], ctx: ResolveContext): number {
  return collectCandidates(rows, ctx, existingHashes(db, rows)).length;
}

/** Same IBAN already booked and resolved → strong hint for payee and category. */
function addIbanHints(db: DB, cands: Candidate[]) {
  const ibans = [...new Set(cands.map((c) => c.iban).filter(Boolean))];
  if (!ibans.length) return;
  const known = db
    .selectDistinct({ iban: transactions.iban, payee: transactions.payee, category: transactions.category })
    .from(transactions)
    .where(and(inArray(transactions.iban, ibans), isNotNull(transactions.payee), eq(transactions.needsReview, false)))
    .all();
  for (const c of cands) {
    if (!c.iban) continue;
    c.ibanHints = known.filter((k) => k.iban === c.iban).slice(0, 3).map((k) => `${k.payee} → ${k.category ?? "?"}`);
  }
}

function buildSystem(db: DB): string {
  const cats = db.select().from(categories).all().filter((c) => c.kat0)
    .map((c) => `${c.name} | ${c.kat0} > ${c.kat1} > ${c.kat2}`).join("\n");
  const maps = db.select().from(payeeMappings).all().map((m) => `${m.rawName} => ${m.payee}`).join("\n");
  return `Du ordnest Banktransaktionen eines deutschen Privathaushalts zu (Sparkasse/BW-Bank-Export).

Für jeden Eintrag lieferst du:
- payee: kurzer, sauberer Empfängername im Stil der bestehenden Zuordnungen (z.B. "Aldi", "Bäckerei", "Tankstelle Aral", "UKV"). Ohne Filialnummern, Orte, Rechtsformen, Terminal-IDs. Ist "knownPayee" gesetzt, übernimm ihn unverändert.
- category: GENAU ein Name aus der Kategorienliste unten (Spalte vor dem "|"), Zeichen für Zeichen kopiert. Bevorzuge den Eintrag, dessen Name dem Empfänger entspricht. Gibt es den Empfänger nicht, nimm den Eintrag eines gleichartigen Empfängers, dessen Kategorien (kat0 > kat1 > kat2) passen. Passt nichts, leerer String.
- confidence: "high" nur, wenn Empfänger und Kategorie eindeutig einem bereits bekannten Empfänger entsprechen (gleicher Händler, gleiche IBAN-Historie). Bei Analogien, Personen-Überweisungen oder Unsicherheit "low".

Positive Beträge sind Eingänge, negative Ausgaben (in Cent). "ibanHints" zeigt, wie frühere Buchungen mit derselben IBAN zugeordnet wurden – das ist ein starkes Signal.

## Bestehende Umbenennungen (Rohname => Empfänger)
${maps}

## Kategorienliste (Name | kat0 > kat1 > kat2)
${cats}`;
}

const SCHEMA = {
  type: "object",
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "integer" },
          payee: { type: "string" },
          category: { type: "string" },
          confidence: { type: "string", enum: ["high", "low"] },
        },
        required: ["id", "payee", "category", "confidence"],
        additionalProperties: false,
      },
    },
  },
  required: ["results"],
  additionalProperties: false,
} as const;

type RawResult = { id: number; payee: string; category: string; confidence: "high" | "low" };

async function askBatch(client: Anthropic, system: string, batch: Candidate[]): Promise<RawResult[]> {
  const items = batch.map((c, id) => ({
    id,
    rawName: c.rawName,
    ...(c.knownPayee ? { knownPayee: c.knownPayee } : {}),
    purposes: c.purposes,
    amountsCents: c.amounts,
    bookingTypes: c.bookingTypes,
    ...(c.ibanHints.length ? { ibanHints: c.ibanHints } : {}),
  }));
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 16000,
    // Category list and mappings are identical across batches and between preview and confirm.
    system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: `Ordne diese Einträge zu:\n${JSON.stringify(items)}` }],
    output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
  });
  if (response.stop_reason === "refusal") throw new Error("Anfrage vom Modell abgelehnt");
  if (response.stop_reason === "max_tokens") throw new Error("Antwort abgeschnitten (max_tokens)");
  const text = response.content.find((b): b is Anthropic.TextBlock => b.type === "text")?.text ?? "";
  return (JSON.parse(text) as { results: RawResult[] }).results;
}

/**
 * Ask Claude for payee/category of rows the deterministic pipeline left open.
 * Never throws: any failure is reported in `error` and the import proceeds without suggestions.
 */
export async function suggestForImport(db: DB, rows: ParsedRow[], ctx: ResolveContext): Promise<AiResult> {
  const suggestions: AiSuggestions = new Map();
  if (!aiEnabled()) return { suggestions };

  const all = collectCandidates(rows, ctx, existingHashes(db, rows));
  const now = Date.now();
  const todo: Candidate[] = [];
  for (const c of all) {
    const hit = cache.get(c.key);
    if (hit && now - hit.at < CACHE_TTL_MS) {
      if (hit.s) suggestions.set(c.key, hit.s);
    } else todo.push(c);
  }
  if (!todo.length) return { suggestions };

  addIbanHints(db, todo);
  const categoryByKey = new Map(db.select().from(categories).all().map((c) => [normalizeKey(c.name), c.name]));
  const system = buildSystem(db);
  const client = new Anthropic({ timeout: 90_000, maxRetries: 2 });

  const batches: Candidate[][] = [];
  for (let i = 0; i < todo.length; i += BATCH_SIZE) batches.push(todo.slice(i, i + BATCH_SIZE));

  const errors: string[] = [];
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const batch = batches[next++];
      try {
        const results = await askBatch(client, system, batch);
        for (const r of results) {
          const c = batch[r.id];
          if (!c) continue;
          const payee = (c.knownPayee ?? r.payee).trim();
          // Only accept categories that really exist; the model must not invent new ones.
          const category = categoryByKey.get(normalizeKey(r.category)) ?? categoryByKey.get(normalizeKey(payee)) ?? null;
          const s: AiSuggestion | null = payee ? { payee, category, confident: r.confidence === "high" && !!category } : null;
          cache.set(c.key, { at: Date.now(), s });
          if (s) suggestions.set(c.key, s);
        }
      } catch (e) {
        errors.push(e instanceof Anthropic.APIError ? `${e.status ?? ""} ${e.message}`.trim() : e instanceof Error ? e.message : String(e));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker));

  if (errors.length) console.error("[ai] categorization failed:", errors);
  return { suggestions, error: errors.length ? `KI-Zuordnung teilweise fehlgeschlagen: ${errors[0]}` : undefined };
}
