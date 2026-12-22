import { and, eq, gte, inArray, isNotNull, lte, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { accounts, balanceSnapshots, categories, imports, payeeMappings, rules, transactions } from "@/db/schema";
import { normalizeKey } from "@/lib/format";
import { aiEnabled, countAiCandidates, suggestForImport, type AiSuggestions } from "./ai";
import { parseBankCsv, type ParsedRow } from "./parse";
import { buildContext, isPlaceholderPayee, resolve, type Resolution, type ResolveContext } from "./resolve";

export interface ImportPreviewRow {
  bookingDate: string;
  amountCents: number;
  payee: string | null;
  rawName: string;
  purpose: string;
  category: string | null;
  needsReview: boolean;
  /** Payee/category came from the Claude suggestion. */
  ai: boolean;
}

export interface ImportSummary {
  importId: number;
  accountId: number;
  rowsRead: number;
  inserted: number;
  duplicates: number;
  replacedPending: number;
  removedPending: number;
  pending: number;
  balanceSnapshots: number;
  needsReview: number;
  /** Rows whose payee/category Claude filled in. */
  aiResolved: number;
  aiError?: string;
  /** Unknown recipients Claude could be asked about; 0 when AI is off or was already used. */
  aiCandidates?: number;
  rows: ImportPreviewRow[];
}

const DAY = 86_400_000;

/**
 * Fallback identity for a booking: fields Excel leaves intact when a CSV is opened and re-saved
 * (it rewrites E2E-IDs as "6,9723E+25", strips leading zeros, turns "07-10" into "07-Okt"), which
 * would otherwise change the row hash and re-insert the booking.
 */
function softKey(r: { bookedAt: string; amountCents: number; rawName: string }): string {
  return `${r.bookedAt}|${r.amountCents}|${r.rawName}`;
}

/** Thrown to unwind a dry-run import transaction; carries the summary that would have been returned. */
class DryRunRollback extends Error {
  constructor(public summary: ImportSummary) {
    super("dry-run");
  }
}

export function loadResolveContext(db: DB, opts: { independentTerminals?: boolean } = {}): ResolveContext {
  const conds = [isNotNull(transactions.terminalId), isNotNull(transactions.payee), eq(transactions.needsReview, false)];
  if (opts.independentTerminals) conds.push(inArray(transactions.resolvedBy, ["manual", "ai"]));
  const terminals = db
    .selectDistinct({ terminalId: transactions.terminalId, payee: transactions.payee })
    .from(transactions)
    .where(and(...conds))
    .all() as Array<{ terminalId: string; payee: string }>;
  return buildContext(
    db.select().from(payeeMappings).all(),
    db.select().from(categories).all(),
    db.select().from(rules).all(),
    terminals,
  );
}

function ensureAccount(db: DB, accountNumber: string): number {
  const existing = db.select().from(accounts).where(eq(accounts.accountNumber, accountNumber)).get();
  if (existing) return existing.id;
  return db
    .insert(accounts)
    .values({ name: `Girokonto ${accountNumber}`, accountNumber, type: "checking" })
    .returning({ id: accounts.id })
    .get().id;
}

/** Deterministic resolution first; a Claude suggestion only fills what it left open. */
function resolveWithAi(row: ParsedRow, ctx: ResolveContext, ai?: AiSuggestions): Omit<Resolution, "resolvedBy"> & { resolvedBy: Resolution["resolvedBy"] | "ai" } {
  const r = resolve(row, ctx);
  if (!r.needsReview || !ai || (r.payee && isPlaceholderPayee(r.payee))) return r;
  const s = ai.get(normalizeKey(row.rawName));
  if (!s) return r;
  const payee = r.payee ?? s.payee;
  const category = r.category ?? s.category;
  return { ...r, payee, category, resolvedBy: "ai", needsReview: !s.confident || !category };
}

function toValues(row: ParsedRow, accountId: number, importId: number, ctx: ResolveContext, ai?: AiSuggestions) {
  const r = resolveWithAi(row, ctx, ai);
  return {
    accountId,
    importId,
    bookedAt: row.bookedAt,
    bookingDate: row.bookingDate,
    valueDate: row.valueDate,
    amountCents: row.amountCents,
    bookingType: row.bookingType,
    rawName: row.rawName,
    iban: row.iban,
    bic: row.bic,
    creditorId: row.creditorId,
    mandateRef: row.mandateRef,
    purpose: row.purpose,
    e2eId: row.e2eId,
    terminalId: row.terminalId,
    status: row.kind === "pending" ? ("pending" as const) : ("booked" as const),
    hash: row.hash,
    payee: r.payee,
    category: r.category,
    comment: r.comment,
    needsReview: r.needsReview,
    isTransfer: r.isTransfer,
    resolvedBy: r.resolvedBy,
  };
}

export interface ImportOptions {
  dryRun?: boolean;
  /** Claude suggestions for rows the mappings/rules can't resolve (see importBankCsvWithAi). */
  ai?: AiSuggestions;
  aiError?: string;
}

/** Import, optionally asking Claude about unknown payees first. Bank data only leaves the machine with `useAi`. */
export async function importBankCsvWithAi(db: DB, filename: string, input: Buffer | string, opts: { dryRun?: boolean; useAi?: boolean } = {}): Promise<ImportSummary> {
  const { dryRun, useAi } = opts;
  const rows = parseBankCsv(input);
  const ctx = loadResolveContext(db);
  if (!useAi) {
    const summary = importBankCsv(db, filename, input, { dryRun });
    return { ...summary, aiCandidates: dryRun && aiEnabled() ? countAiCandidates(db, rows, ctx) : 0 };
  }
  const { suggestions, error } = await suggestForImport(db, rows, ctx);
  return importBankCsv(db, filename, input, { dryRun, ai: suggestions, aiError: error });
}

export function importBankCsv(db: DB, filename: string, input: Buffer | string, opts: ImportOptions = {}): ImportSummary {
  const rows = parseBankCsv(input);
  if (rows.length === 0) throw new Error("Datei enthält keine Umsätze.");
  const accountNumber = rows[0].accountNumber;
  if (!accountNumber) throw new Error("Spalte 'Kontonummer' fehlt – ist das ein Umsatz-Export?");

  try {
    return db.transaction((tx) => {
      const d = tx as unknown as DB;
      const accountId = ensureAccount(d, accountNumber);
      const ctx = loadResolveContext(d);
      const importId = tx.insert(imports).values({ filename, accountId }).returning({ id: imports.id }).get().id;

      const s: ImportSummary = {
        importId, accountId, rowsRead: rows.length, inserted: 0, duplicates: 0,
        replacedPending: 0, removedPending: 0, pending: 0, balanceSnapshots: 0, needsReview: 0,
        aiResolved: 0, aiError: opts.aiError, rows: [],
      };

      const existing = new Set(
        tx.select({ hash: transactions.hash }).from(transactions)
          .where(inArray(transactions.hash, rows.map((r) => r.hash))).all().map((r) => r.hash),
      );
      const pendingInDb = tx.select().from(transactions)
        .where(and(eq(transactions.accountId, accountId), eq(transactions.status, "pending"))).all();
      const consumedPending = new Set<number>();
      const dates = rows.map((r) => r.bookingDate).filter(Boolean).sort();

      // Booked rows already in the DB for this file's date range, counted per softKey. Counting (not a set)
      // keeps genuinely identical bookings – same shop, amount and minute – that the file lists more often.
      const softInDb = new Map<string, number>();
      if (dates.length) {
        const inRange = tx.select({ bookedAt: transactions.bookedAt, amountCents: transactions.amountCents, rawName: transactions.rawName })
          .from(transactions)
          .where(and(eq(transactions.accountId, accountId), eq(transactions.status, "booked"),
            gte(transactions.bookingDate, dates[0]), lte(transactions.bookingDate, dates[dates.length - 1])))
          .all();
        for (const t of inRange) softInDb.set(softKey(t), (softInDb.get(softKey(t)) ?? 0) + 1);
      }
      const takeSoft = (key: string) => {
        const n = softInDb.get(key) ?? 0;
        if (n > 0) softInDb.set(key, n - 1);
        return n > 0;
      };
      // Exact hash matches claim their DB row first, so a mangled row can't take it from them.
      for (const row of rows) if (row.kind !== "skip" && existing.has(row.hash)) takeSoft(softKey(row));

      const snapshots = new Map<string, number>();
      const newDates = new Set<string>();
      for (const row of rows) {
        if (row.kind === "balance" || row.kind === "skip") {
          if (row.balanceCents != null) {
            if (!snapshots.has(row.bookingDate)) snapshots.set(row.bookingDate, row.balanceCents);
          }
          if (row.kind === "skip") continue;
        }
        if (existing.has(row.hash) || (row.kind !== "pending" && takeSoft(softKey(row)))) {
          s.duplicates++;
          continue;
        }
        existing.add(row.hash);
        newDates.add(row.bookingDate);
        const values = toValues(row, accountId, importId, ctx, opts.ai);

        // A booked card payment supersedes its earlier pending ("Kartenzahlung/-en") version.
        if (row.kind !== "pending" && row.terminalId) {
          const t = Date.parse(row.bookingDate);
          const match = pendingInDb.find((p) =>
            !consumedPending.has(p.id) && p.terminalId === row.terminalId && p.amountCents === row.amountCents &&
            Math.abs(Date.parse(p.bookingDate) - t) <= 7 * DAY);
          if (match) {
            consumedPending.add(match.id);
            const keepManual = match.resolvedBy === "manual";
            tx.update(transactions).set({
              ...values,
              ...(keepManual ? { payee: match.payee, category: match.category, comment: match.comment,
                needsReview: match.needsReview, isTransfer: match.isTransfer, resolvedBy: match.resolvedBy } : {}),
            }).where(eq(transactions.id, match.id)).run();
            s.replacedPending++;
            continue;
          }
        }

        tx.insert(transactions).values(values).run();
        s.inserted++;
        s.rows.push({
          bookingDate: row.bookingDate, amountCents: row.amountCents, payee: values.payee,
          rawName: row.rawName, purpose: row.purpose, category: values.category, needsReview: values.needsReview,
          ai: values.resolvedBy === "ai",
        });
        if (values.resolvedBy === "ai") s.aiResolved++;
        if (values.status === "pending") s.pending++;
        if (values.needsReview) s.needsReview++;
      }

      // A later export of the same day carries a newer closing balance. It is recognised by bringing new bookings
      // for that day, so re-importing an older file never overwrites the newer balance.
      for (const [date, balanceCents] of snapshots) {
        const insert = tx.insert(balanceSnapshots).values({ accountId, date, balanceCents, source: "endsaldo" });
        const res = newDates.has(date)
          ? insert.onConflictDoUpdate({
            target: [balanceSnapshots.accountId, balanceSnapshots.date, balanceSnapshots.source], set: { balanceCents },
          }).run()
          : insert.onConflictDoNothing().run();
        s.balanceSnapshots += res.changes;
      }

      // Pending rows inside this export's date range that the bank no longer lists are gone.
      const fileHashes = new Set(rows.map((r) => r.hash));
      const stale = pendingInDb.filter((p) => !consumedPending.has(p.id) && !fileHashes.has(p.hash) &&
        p.bookingDate >= dates[0] && p.bookingDate <= dates[dates.length - 1]);
      if (stale.length) {
        tx.delete(transactions).where(inArray(transactions.id, stale.map((p) => p.id))).run();
        s.removedPending = stale.length;
      }

      tx.update(imports).set({ rowsNew: s.inserted, rowsDuplicate: s.duplicates, rowsReplaced: s.replacedPending })
        .where(eq(imports.id, importId)).run();
      if (opts.dryRun) throw new DryRunRollback(s);
      return s;
    });
  } catch (e) {
    if (e instanceof DryRunRollback) return e.summary;
    throw e;
  }
}

/**
 * Re-run mapping/rules/category resolution. Manually edited transactions are never touched.
 * Returns number of rows changed.
 */
export function reResolve(db: DB, opts: { onlyNeedsReview?: boolean } = {}): number {
  // Terminals learned from mappings/rules are re-learned below: otherwise a card payment would vouch for its
  // own payee and keep it after the mapping behind it was deleted.
  const ctx = loadResolveContext(db, { independentTerminals: true });
  for (const t of db.select().from(transactions).where(and(isNotNull(transactions.terminalId), sql`coalesce(${transactions.resolvedBy}, '') not in ('manual', 'ai')`)).all()) {
    const r = resolve({ ...t, terminalId: null }, ctx);
    if (r.payee && !r.needsReview) ctx.payeeByTerminal.set(t.terminalId!, r.payee);
  }
  const conds = [sql`coalesce(${transactions.resolvedBy}, '') != 'manual'`];
  if (opts.onlyNeedsReview) conds.push(eq(transactions.needsReview, true));
  const rows = db.select().from(transactions).where(and(...conds)).all();
  let changed = 0;
  db.transaction((tx) => {
    for (const t of rows) {
      const r = resolve(t, ctx);
      // Keep Claude's suggestion unless mappings/rules now resolve the row properly.
      if (t.resolvedBy === "ai" && r.needsReview) continue;
      if (r.payee === t.payee && r.category === t.category && r.needsReview === t.needsReview &&
        r.isTransfer === t.isTransfer && (r.comment === t.comment || !r.comment)) continue;
      tx.update(transactions).set({
        payee: r.payee, category: r.category, needsReview: r.needsReview, isTransfer: r.isTransfer,
        resolvedBy: r.resolvedBy, comment: r.comment || t.comment,
      }).where(eq(transactions.id, t.id)).run();
      changed++;
    }
  });
  return changed;
}
