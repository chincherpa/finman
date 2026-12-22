"use server";

import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db, type DB } from "@/db/client";
import {
  accounts, balanceSnapshots, categories, loans, payeeMappings, rules, splits, transactions,
  type AccountType, type Rule,
} from "@/db/schema";
import { normalizeKey, parseGermanAmount } from "@/lib/format";
import { importBankCsvWithAi, reResolve, type ImportSummary } from "@/lib/import/importer";
import { importCategories, importMappings, type LookupImportResult } from "@/lib/import/lookups";
import { deleteCategories, renameCategoryRefs } from "@/lib/categories";
import { payeeHistory as queryPayeeHistory, transactionIds, txFilterFromParams } from "@/lib/queries";
import type { SearchParams } from "@/lib/period";

function refresh() {
  revalidatePath("/", "layout");
}

export type ActionResult<T = undefined> = { ok: true; data?: T } | { ok: false; error: string };

function fail(e: unknown): { ok: false; error: string } {
  return { ok: false, error: e instanceof Error ? e.message : String(e) };
}

/** "1.234,50" / "12.50" / "-3" → cents (sign kept). A comma means German notation. */
function cents(value: string): number {
  const v = value.replace(/[€\s]/g, "");
  const n = v.includes(",") ? parseGermanAmount(v) : Math.round(Number(v) * 100);
  if (Number.isNaN(n)) throw new Error(`Ungültiger Betrag: "${value}"`);
  return n;
}

// ---------------------------------------------------------------- import

/** `useAi` sends unknown recipients to Claude – only set it after the user asked for it. */
export async function previewImportFiles(formData: FormData, useAi = false): Promise<ActionResult<Array<{ file: string; summary?: ImportSummary; error?: string }>>> {
  const results = [];
  for (const f of formData.getAll("files")) {
    if (!(f instanceof File)) continue;
    try {
      const summary = await importBankCsvWithAi(db, f.name, Buffer.from(await f.arrayBuffer()), { dryRun: true, useAi });
      results.push({ file: f.name, summary });
    } catch (e) {
      results.push({ file: f.name, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { ok: true, data: results };
}

export async function importFiles(formData: FormData, useAi = false): Promise<ActionResult<Array<{ file: string; summary?: ImportSummary; error?: string }>>> {
  const results = [];
  for (const f of formData.getAll("files")) {
    if (!(f instanceof File)) continue;
    try {
      const summary = await importBankCsvWithAi(db, f.name, Buffer.from(await f.arrayBuffer()), { useAi });
      results.push({ file: f.name, summary });
    } catch (e) {
      results.push({ file: f.name, error: e instanceof Error ? e.message : String(e) });
    }
  }
  refresh();
  return { ok: true, data: results };
}

export async function importLookupFile(kind: "mappings" | "categories", formData: FormData): Promise<ActionResult<LookupImportResult>> {
  try {
    const f = formData.get("file");
    if (!(f instanceof File)) throw new Error("Keine Datei gewählt.");
    const buf = Buffer.from(await f.arrayBuffer());
    const data = kind === "mappings" ? importMappings(db, buf) : importCategories(db, buf);
    reResolve(db);
    refresh();
    return { ok: true, data };
  } catch (e) {
    return fail(e);
  }
}

export async function reResolveAll(): Promise<ActionResult<number>> {
  const n = reResolve(db);
  refresh();
  return { ok: true, data: n };
}

// ---------------------------------------------------------------- transactions

export interface TxUpdate {
  id: number;
  payee: string | null;
  category: string | null;
  comment: string;
  hidden: boolean;
  isTransfer: boolean;
  /** Save "raw name → payee" to mapping table. */
  saveMapping?: boolean;
  /** Create a rule from this decision. */
  rule?: { field: Rule["field"]; op: Rule["op"]; value: string; setCategory: boolean } | null;
}

export async function updateTransaction(u: TxUpdate): Promise<ActionResult<{ reResolved: number }>> {
  try {
    const t = db.select().from(transactions).where(eq(transactions.id, u.id)).get();
    if (!t) throw new Error("Umsatz nicht gefunden.");
    const payee = u.payee?.trim() || null;
    const category = u.category?.trim() || null;
    const hasSplits = db.select().from(splits).where(eq(splits.transactionId, u.id)).all().length > 0;
    db.update(transactions).set({
      payee, category, comment: u.comment, hidden: u.hidden, isTransfer: u.isTransfer,
      needsReview: !(u.isTransfer || u.hidden || hasSplits || (payee && category)),
      resolvedBy: "manual",
    }).where(eq(transactions.id, u.id)).run();

    if (u.saveMapping && payee && t.rawName) {
      const rawKey = normalizeKey(t.rawName);
      db.insert(payeeMappings).values({ rawName: t.rawName, rawKey, payee, defaultComment: u.comment })
        .onConflictDoUpdate({ target: payeeMappings.rawKey, set: { payee, defaultComment: u.comment } }).run();
    }
    if (u.rule?.value.trim()) {
      db.insert(rules).values({
        name: `${payee ?? ""} ${category ? `→ ${category}` : ""}`.trim(),
        priority: 50, field: u.rule.field, op: u.rule.op, value: u.rule.value.trim(),
        setPayee: payee, setCategory: u.rule.setCategory ? category : null,
        setComment: u.comment || null, setTransfer: u.isTransfer || null,
      }).run();
    }
    const reResolved = u.saveMapping || u.rule ? reResolve(db, { onlyNeedsReview: true }) : 0;
    refresh();
    return { ok: true, data: { reResolved } };
  } catch (e) {
    return fail(e);
  }
}

export async function setSplits(id: number, parts: Array<{ amount: string; category: string; comment: string }>): Promise<ActionResult> {
  try {
    const t = db.select().from(transactions).where(eq(transactions.id, id)).get();
    if (!t) throw new Error("Umsatz nicht gefunden.");
    const rows = parts.filter((p) => p.amount.trim()).map((p) => ({
      transactionId: id,
      amountCents: Math.sign(t.amountCents) * Math.abs(cents(p.amount)),
      category: p.category.trim() || null,
      comment: p.comment,
    }));
    const sum = rows.reduce((a, r) => a + r.amountCents, 0);
    if (rows.length && sum !== t.amountCents) {
      throw new Error(`Summe der Aufteilung (${(sum / 100).toFixed(2)}) ≠ Betrag (${(t.amountCents / 100).toFixed(2)}).`);
    }
    db.transaction((tx) => {
      tx.delete(splits).where(eq(splits.transactionId, id)).run();
      if (rows.length) tx.insert(splits).values(rows).run();
      tx.update(transactions).set({
        needsReview: rows.length ? rows.some((r) => !r.category) : !(t.payee && t.category),
        resolvedBy: "manual",
      }).where(eq(transactions.id, id)).run();
    });
    refresh();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export interface BulkPatch {
  category?: string;
  payee?: string;
  comment?: string;
  hidden?: boolean;
  reviewed?: boolean;
  isTransfer?: boolean;
}

const undoFields = {
  id: transactions.id, payee: transactions.payee, category: transactions.category, comment: transactions.comment,
  hidden: transactions.hidden, isTransfer: transactions.isTransfer, needsReview: transactions.needsReview, resolvedBy: transactions.resolvedBy,
};
export type TxUndo = Pick<typeof transactions.$inferSelect, keyof typeof undoFields>;

/** SQLite allows ~32k bound values per statement. */
function chunks<T>(list: T[], size = 5000): T[][] {
  return Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
}

/**
 * Apply one change to many transactions. Returns the previous values for restoreTransactions().
 * With `remember`, every distinct bank recipient in the selection is also saved as mapping to `patch.payee`.
 */
export async function bulkUpdate(ids: number[], patch: BulkPatch, remember = false): Promise<ActionResult<{ undo: TxUndo[]; reResolved: number }>> {
  try {
    const payee = patch.payee?.trim();
    if (patch.payee !== undefined && !payee) throw new Error("Empfänger fehlt.");
    if (patch.category !== undefined && !db.select().from(categories).where(eq(categories.name, patch.category)).get()) {
      throw new Error(`Kategorie "${patch.category}" gibt es nicht.`);
    }
    const set: Record<string, unknown> = { resolvedBy: "manual" };
    if (patch.category !== undefined) set.category = patch.category;
    if (payee) set.payee = payee;
    if (patch.comment !== undefined) set.comment = patch.comment;
    if (patch.hidden !== undefined) set.hidden = patch.hidden;
    if (patch.isTransfer !== undefined) set.isTransfer = patch.isTransfer;

    if (patch.reviewed || patch.category || patch.isTransfer) set.needsReview = false;
    else if (payee) set.needsReview = sql`case when ${transactions.category} is null then ${transactions.needsReview} else 0 end`;
    else if (patch.isTransfer === false) {
      set.needsReview = sql`case when (${transactions.payee} is not null and ${transactions.category} is not null)
        or exists (select 1 from splits s where s.transaction_id = ${transactions.id}) then 0 else 1 end`;
    }

    const undo: TxUndo[] = [];
    db.transaction((tx) => {
      for (const part of chunks(ids)) {
        undo.push(...tx.select(undoFields).from(transactions).where(inArray(transactions.id, part)).all());
        if (remember && payee) {
          const names = tx.selectDistinct({ rawName: transactions.rawName }).from(transactions)
            .where(and(inArray(transactions.id, part), ne(transactions.rawName, ""))).all();
          for (const { rawName } of names) {
            tx.insert(payeeMappings).values({ rawName, rawKey: normalizeKey(rawName), payee })
              .onConflictDoUpdate({ target: payeeMappings.rawKey, set: { payee } }).run();
          }
        }
        tx.update(transactions).set(set).where(inArray(transactions.id, part)).run();
      }
    });
    const reResolved = remember && payee ? reResolve(db, { onlyNeedsReview: true }) : 0;
    refresh();
    return { ok: true, data: { undo, reResolved } };
  } catch (e) {
    return fail(e);
  }
}

export async function restoreTransactions(undo: TxUndo[]): Promise<ActionResult> {
  try {
    db.transaction((tx) => {
      for (const { id, payee, category, comment, hidden, isTransfer, needsReview, resolvedBy } of undo) {
        tx.update(transactions).set({ payee, category, comment, hidden, isTransfer, needsReview, resolvedBy })
          .where(eq(transactions.id, id)).run();
      }
    });
    refresh();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/** Ids of all transactions matching the list's current URL filter, including those beyond the display limit. */
export async function matchingTransactionIds(sp: SearchParams, reviewQueue: boolean): Promise<ActionResult<number[]>> {
  try {
    return { ok: true, data: transactionIds(txFilterFromParams(sp, reviewQueue)) };
  } catch (e) {
    return fail(e);
  }
}

export async function getPayeeHistory(payee: string): Promise<ActionResult<{ months: Array<{ month: string; cents: number; count: number }>; total: number }>> {
  try {
    return { ok: true, data: queryPayeeHistory(payee) };
  } catch (e) {
    return fail(e);
  }
}

export async function deleteTransaction(id: number): Promise<ActionResult> {
  const t = db.select().from(transactions).where(eq(transactions.id, id)).get();
  if (t?.bookingType !== "Manuell" && t?.status !== "pending") return { ok: false, error: "Nur manuelle oder vorgemerkte Umsätze können gelöscht werden." };
  db.delete(transactions).where(eq(transactions.id, id)).run();
  refresh();
  return { ok: true };
}

// ---------------------------------------------------------------- lookups CRUD

/** Run a lookup change and apply it to all transactions that weren't edited manually. */
function change(fn: () => void): ActionResult {
  try {
    fn();
    reResolve(db);
    refresh();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function saveMapping(m: { id?: number; rawName: string; payee: string; defaultComment: string }): Promise<ActionResult> {
  try {
    const values = { rawName: m.rawName.trim(), rawKey: normalizeKey(m.rawName), payee: m.payee.trim(), defaultComment: m.defaultComment.trim() };
    if (!values.rawName || !values.payee) throw new Error("Original und Empfänger sind Pflicht.");
    if (m.id) db.update(payeeMappings).set(values).where(eq(payeeMappings.id, m.id)).run();
    else db.insert(payeeMappings).values(values).run();
    reResolve(db);
    refresh();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function deleteMappings(ids: number[]): Promise<ActionResult> {
  return change(() => {
    for (const part of chunks(ids)) db.delete(payeeMappings).where(inArray(payeeMappings.id, part)).run();
  });
}

export async function bulkUpdateMappings(ids: number[], payee: string): Promise<ActionResult> {
  return change(() => {
    if (!payee.trim()) throw new Error("Empfänger fehlt.");
    for (const part of chunks(ids)) db.update(payeeMappings).set({ payee: payee.trim() }).where(inArray(payeeMappings.id, part)).run();
  });
}

export async function saveCategory(c: { id?: number; name: string; kat0: string; kat1: string; kat2: string; fixed: boolean }): Promise<ActionResult> {
  try {
    const values = { name: c.name.trim(), nameKey: normalizeKey(c.name), kat0: c.kat0.trim(), kat1: c.kat1.trim(), kat2: c.kat2.trim(), fixed: c.fixed };
    if (!values.name || !values.kat0) throw new Error("Name und Kategorie 0 sind Pflicht.");
    if (c.id) {
      const old = db.select().from(categories).where(eq(categories.id, c.id)).get();
      db.transaction((tx) => {
        tx.update(categories).set(values).where(eq(categories.id, c.id!)).run();
        if (old) renameCategoryRefs(tx as unknown as DB, old.name, values.name);
      });
    } else db.insert(categories).values(values).run();
    reResolve(db, { onlyNeedsReview: true });
    refresh();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function deleteCategoriesById(ids: number[]): Promise<ActionResult> {
  return change(() => { for (const part of chunks(ids)) deleteCategories(db, part); });
}

export async function bulkUpdateCategories(ids: number[], patch: { kat0?: string; kat1?: string; kat2?: string; fixed?: boolean }): Promise<ActionResult> {
  return change(() => {
    const set: typeof patch = {};
    if (patch.kat0?.trim()) set.kat0 = patch.kat0.trim();
    if (patch.kat1?.trim()) set.kat1 = patch.kat1.trim();
    if (patch.kat2?.trim()) set.kat2 = patch.kat2.trim();
    if (patch.fixed !== undefined) set.fixed = patch.fixed;
    if (!Object.keys(set).length) throw new Error("Nichts zu ändern.");
    for (const part of chunks(ids)) db.update(categories).set(set).where(inArray(categories.id, part)).run();
  });
}

export type RuleInput = Omit<typeof rules.$inferInsert, "id"> & { id?: number };

export async function saveRule(r: RuleInput): Promise<ActionResult<number>> {
  try {
    if (!r.value?.trim()) throw new Error("Bedingung fehlt.");
    if (r.op === "regex") new RegExp(r.value);
    const { id, ...values } = r;
    if (id) db.update(rules).set(values).where(eq(rules.id, id)).run();
    else db.insert(rules).values(values).run();
    const n = reResolve(db);
    refresh();
    return { ok: true, data: n };
  } catch (e) {
    return fail(e);
  }
}

export async function deleteRules(ids: number[]): Promise<ActionResult> {
  return change(() => { for (const part of chunks(ids)) db.delete(rules).where(inArray(rules.id, part)).run(); });
}

export async function bulkUpdateRules(ids: number[], patch: { active?: boolean; setCategory?: string }): Promise<ActionResult> {
  return change(() => {
    const set: typeof patch = {};
    if (patch.active !== undefined) set.active = patch.active;
    if (patch.setCategory) set.setCategory = patch.setCategory;
    if (!Object.keys(set).length) throw new Error("Nichts zu ändern.");
    for (const part of chunks(ids)) db.update(rules).set(set).where(inArray(rules.id, part)).run();
  });
}

// ---------------------------------------------------------------- accounts, balances, loans

export async function saveAccount(a: { id?: number; name: string; type: AccountType; accountNumber?: string; includeInNetWorth: boolean }): Promise<ActionResult> {
  try {
    if (!a.name.trim()) throw new Error("Name fehlt.");
    const values = { name: a.name.trim(), type: a.type, accountNumber: a.accountNumber?.trim() || null, includeInNetWorth: a.includeInNetWorth };
    if (a.id) db.update(accounts).set(values).where(eq(accounts.id, a.id)).run();
    else db.insert(accounts).values(values).run();
    refresh();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function addSnapshot(s: { accountId: number; date: string; balance: string }): Promise<ActionResult> {
  try {
    db.insert(balanceSnapshots).values({ accountId: s.accountId, date: s.date, balanceCents: cents(s.balance), source: "manual" })
      .onConflictDoUpdate({ target: [balanceSnapshots.accountId, balanceSnapshots.date, balanceSnapshots.source], set: { balanceCents: cents(s.balance) } })
      .run();
    refresh();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function saveLoan(l: { id?: number; name: string; counterparty: string; principal: string; interestRate: string; startDate: string; matchText: string; isLiability: boolean }): Promise<ActionResult> {
  try {
    if (!l.name.trim() || !l.matchText.trim()) throw new Error("Name und Suchtext sind Pflicht.");
    const values = {
      name: l.name.trim(), counterparty: l.counterparty.trim(), principalCents: Math.abs(cents(l.principal)),
      interestRate: Number(l.interestRate.replace(",", ".")) || 0, startDate: l.startDate, matchText: l.matchText.trim(), isLiability: l.isLiability,
    };
    if (l.id) db.update(loans).set(values).where(eq(loans.id, l.id)).run();
    else db.insert(loans).values(values).run();
    refresh();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function deleteLoan(id: number): Promise<ActionResult> {
  db.delete(loans).where(eq(loans.id, id)).run();
  refresh();
  return { ok: true };
}
