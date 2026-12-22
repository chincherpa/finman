import { eq, inArray, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { categories, payeeMappings, rules, splits, transactions } from "@/db/schema";
import { normalizeKey } from "@/lib/format";

/**
 * Categories are referenced by name (= payee name in werte.csv), so a rename has to follow every reference:
 * transactions, splits, mapping targets and rules. Otherwise the next reResolve brings the old name back.
 */
export function renameCategoryRefs(db: DB, oldName: string, newName: string): void {
  if (oldName === newName) return;
  const oldKey = normalizeKey(oldName);
  const isOld = (v: string | null) => v != null && normalizeKey(v) === oldKey;

  // Rows whose bank recipient *is* the category name have no mapping; without one they would lose their payee.
  const direct = db.select({ id: transactions.id }).from(transactions)
    .where(sql`${transactions.payee} = ${oldName} and ${transactions.resolvedBy} = 'category'`).get();
  if (direct && normalizeKey(newName) !== oldKey) {
    db.insert(payeeMappings).values({ rawName: oldName, rawKey: oldKey, payee: newName }).onConflictDoNothing().run();
  }

  db.update(transactions).set({ category: newName }).where(eq(transactions.category, oldName)).run();
  db.update(transactions).set({ payee: newName }).where(eq(transactions.payee, oldName)).run();
  db.update(splits).set({ category: newName }).where(eq(splits.category, oldName)).run();
  for (const m of db.select().from(payeeMappings).all()) {
    if (isOld(m.payee)) db.update(payeeMappings).set({ payee: newName }).where(eq(payeeMappings.id, m.id)).run();
  }
  for (const r of db.select().from(rules).all()) {
    const set: Partial<typeof rules.$inferInsert> = {};
    if (isOld(r.setCategory)) set.setCategory = newName;
    if (isOld(r.setPayee)) set.setPayee = newName;
    if (r.field === "payee" && r.op === "equals" && isOld(r.value)) set.value = newName;
    if (r.field2 === "payee" && r.op2 === "equals" && isOld(r.value2)) set.value2 = newName;
    if (Object.keys(set).length) db.update(rules).set(set).where(eq(rules.id, r.id)).run();
  }
}

/** Delete categories and send everything that used them back to review. */
export function deleteCategories(db: DB, ids: number[]): void {
  db.transaction((tx) => {
    for (const c of tx.select().from(categories).where(inArray(categories.id, ids)).all()) {
      tx.update(transactions)
        .set({ needsReview: true })
        .where(sql`${transactions.isTransfer} = 0 and (${transactions.category} = ${c.name}
          or ${transactions.id} in (select transaction_id from splits where category = ${c.name}))`).run();
      tx.update(transactions).set({ category: null }).where(eq(transactions.category, c.name)).run();
      tx.update(splits).set({ category: null }).where(eq(splits.category, c.name)).run();
      for (const r of tx.select().from(rules).all()) {
        if (!r.setCategory || normalizeKey(r.setCategory) !== c.nameKey) continue;
        // A rule that did nothing but set this category has no effect left.
        const active = r.active && !!(r.setPayee || r.setComment || r.setTransfer);
        tx.update(rules).set({ setCategory: null, active }).where(eq(rules.id, r.id)).run();
      }
      tx.delete(categories).where(eq(categories.id, c.id)).run();
    }
  });
}
