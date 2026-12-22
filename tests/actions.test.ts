import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

vi.mock("next/cache", () => ({ revalidatePath: () => {} }));

import * as A from "@/app/actions";
import { db } from "@/db/client";
import { balanceSnapshots, categories, imports, payeeMappings, rules, splits, transactions } from "@/db/schema";
import { parseAmountQuery } from "@/lib/format";
import { importBankCsv, importBankCsvWithAi, reResolve } from "@/lib/import/importer";
import { withParams } from "@/lib/period";
import { getLines, listTransactions, reviewCounts, transactionIds, txFilterFromParams, UNCATEGORIZED } from "@/lib/queries";

const HEADER = "Kontonummer;Datum/Zeit;Buchungstag;Wertstellung;Soll/Haben;Buchungsart;Empfänger/Auftraggeber Name;Vwz.0;End-to-End-Identifikation";
const row = (date: string, amount: string, name: string, purpose = "") => `1;${date} 10:00;${date};${date};${amount};Lastschrift;${name};${purpose};`;
const load = (...rows: string[]) => importBankCsv(db, "t.csv", [HEADER, ...rows].join("\n"));
const all = { from: "1900-01-01", to: "2999-12-31" };
const tx = (rawName: string) => db.select().from(transactions).where(eq(transactions.rawName, rawName)).get()!;
const cat = async (name: string, kat0: string, kat1 = "") => {
  await A.saveCategory({ name, kat0, kat1, kat2: "", fixed: false });
  return db.select().from(categories).where(eq(categories.name, name)).get()!.id;
};
const rule = (o: Partial<A.RuleInput>) => A.saveRule({ field: "purpose", op: "contains", value: "x", ...o } as A.RuleInput);

beforeEach(() => {
  expect(process.env.DATABASE_FILE).toBe(":memory:");
  for (const t of [splits, transactions, balanceSnapshots, imports, rules, payeeMappings, categories]) db.delete(t).run();
});

describe("reports", () => {
  it("nets refunds against their base category, unknown credits stay income", async () => {
    await cat("Amazon Bo", "Shopping", "Amazon");
    await cat("Amazon Bo Erstattung", "Erstattung", "Shopping Erstattung");
    load(row("01.03.2026", "-100,00", "Amazon Bo"), row("02.03.2026", "40,00", "Amazon Bo Erstattung"), row("03.03.2026", "7,00", "Wer"));
    const lines = getLines(all);
    const sum = (kind: string) => lines.filter((l) => l.kind === kind).reduce((a, l) => a + l.amountCents, 0);
    expect(sum("expense")).toBe(-6000);
    expect(sum("income")).toBe(700);
  });
});

describe("categories", () => {
  it("rename follows mappings, rules and directly matched rows through a full re-resolve", async () => {
    const edeka = await cat("Edeka", "Essen");
    const music = await cat("Spotify", "Freizeit");
    await A.saveMapping({ rawName: "EDEKA WECKERT", payee: "Edeka", defaultComment: "" });
    await rule({ value: "spot", setPayee: "Paypal", setCategory: "Spotify" });
    load(row("01.03.2026", "-1,00", "EDEKA WECKERT"), row("01.03.2026", "-2,00", "Edeka"), row("01.03.2026", "-3,00", "PP", "spot"));
    await A.saveCategory({ id: edeka, name: "Edeka Markt", kat0: "Essen", kat1: "", kat2: "", fixed: false });
    await A.saveCategory({ id: music, name: "Musikabo", kat0: "Freizeit", kat1: "", kat2: "", fixed: false });
    reResolve(db);
    for (const n of ["EDEKA WECKERT", "Edeka"]) expect(tx(n)).toMatchObject({ payee: "Edeka Markt", category: "Edeka Markt", needsReview: false });
    expect(tx("PP")).toMatchObject({ payee: "Paypal", category: "Musikabo", needsReview: false });
  });

  it("delete sends rows to review, also manual ones, and stays gone", async () => {
    const id = await cat("Edeka", "Essen");
    await rule({ value: "spot", setCategory: "Edeka" });
    load(row("01.03.2026", "-1,00", "Edeka"), row("01.03.2026", "-2,00", "PP", "spot"));
    await A.bulkUpdate([tx("Edeka").id], { category: "Edeka" });
    await A.deleteCategoriesById([id]);
    reResolve(db);
    for (const n of ["Edeka", "PP"]) expect(tx(n)).toMatchObject({ category: null, needsReview: true });
    expect(db.select().from(rules).get()).toMatchObject({ setCategory: null, active: false });
  });

  it("finds rows whose category no longer exists like the reports do", async () => {
    load(row("01.03.2026", "-1,00", "Alt"));
    db.update(transactions).set({ category: "Gibtsnicht", needsReview: false }).run();
    expect(getLines(all)[0].kat0).toBe(UNCATEGORIZED);
    expect(listTransactions({ ...all, kat0: UNCATEGORIZED }).total).toBe(1);
    expect(listTransactions({ ...all, tab: "uncategorized" }).total).toBe(1);
    expect(reviewCounts().uncategorized).toBe(1);
  });
});

describe("import", () => {
  const saldo = (v: string) => row("10.05.2026", "0,00", "x", `**Endsaldo** ${v}H`);
  const balance = () => db.select().from(balanceSnapshots).all().map((s) => s.balanceCents);

  it("takes the newer closing balance of a day, but not from an older file", () => {
    load(saldo("100,00"));
    load(row("10.05.2026", "-30,00", "Spät"), saldo("70,00"));
    expect(balance()).toEqual([7000]);
    load(saldo("100,00"));
    expect(balance()).toEqual([7000]);
  });

  it("rejects unreadable dates as a whole and ignores empty Excel rows", () => {
    expect(() => load(row("01.04.2026", "-1,00", "Ok"), row("01.04.26", "-3,00", "Kurz"))).toThrow(/Zeile 3.*01\.04\.26/);
    expect(db.select().from(transactions).all()).toHaveLength(0);
    expect(load(row("01.04.2026", "-1,00", "Ok"), ";;;;;;;;").inserted).toBe(1);
  });

  it("previews without contacting Claude and reports how many recipients it could ask about", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const csv = [HEADER, row("01.04.2026", "-1,00", "Unbekannt")].join("\n");
    expect(await importBankCsvWithAi(db, "t.csv", csv, { dryRun: true })).toMatchObject({ inserted: 1, aiCandidates: 1 });
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });
});

describe("filters", () => {
  it("handles payees containing commas, one or several", async () => {
    load(row("01.03.2026", "-1,00", "Muster, Eva"), row("01.03.2026", "-2,00", "Rewe"), row("01.03.2026", "-3,00", "Lidl"));
    expect(listTransactions({ ...all, payees: ["Muster, Eva"] }).total).toBe(1);
    expect(listTransactions(txFilterFromParams({ p: "all", payee: ["Muster, Eva", "Rewe"] })).total).toBe(2);
    expect(listTransactions(txFilterFromParams({ p: "all", excludePayee: "Muster, Eva" })).total).toBe(2);
    expect(withParams("/x", { payee: ["A", "B, C"] }, {})).toBe("/x?payee=A&payee=B%2C+C");
  });

  it("parses typed amounts", () => {
    const cases: Array<[string, number | null]> = [
      ["12.50", 1250], ["12,50", 1250], ["-12,5 €", 1250], ["1.234", 123400], ["1.234,56", 123456], ["1234", 123400], ["Rewe", null], ["01.02.2026", null],
    ];
    for (const [q, want] of cases) expect(parseAmountQuery(q), q).toBe(want);
  });

  it("finds amounts and long numbers in the purpose", () => {
    load(row("01.03.2026", "-12,50", "A"), row("01.03.2026", "-1,00", "B", "Rechnung 4711001"));
    expect(listTransactions({ ...all, q: "12.50" }).total).toBe(1);
    expect(listTransactions({ ...all, q: "4711001" }).total).toBe(1);
  });
});

describe("bulk changes", () => {
  it("assigns payee and category, remembers recipients and re-resolves the rest", async () => {
    await cat("Bäcker", "Essen");
    load(row("01.03.2026", "-1,00", "BROT A"), row("02.03.2026", "-1,00", "BROT A"), row("01.03.2026", "-1,00", "SEMMEL B"));
    const ids = [tx("BROT A").id, tx("SEMMEL B").id];
    const r = await A.bulkUpdate(ids, { payee: "Bäcker", category: "Bäcker" }, true);
    expect(r).toMatchObject({ ok: true, data: { reResolved: 1 } });
    expect(db.select().from(transactions).all().every((t) => t.payee === "Bäcker" && !t.needsReview)).toBe(true);
    expect(db.select().from(payeeMappings).all()).toHaveLength(2);
  });

  it("clears review for transfers and can be undone", async () => {
    load(row("01.03.2026", "-1,00", "A"));
    const before = tx("A");
    const r = await A.bulkUpdate([before.id], { isTransfer: true });
    expect(tx("A")).toMatchObject({ isTransfer: true, needsReview: false });
    if (!r.ok) throw new Error(r.error);
    await A.restoreTransactions(r.data!.undo);
    expect(tx("A")).toEqual(before);
  });

  it("rejects unknown categories", async () => {
    load(row("01.03.2026", "-1,00", "A"));
    expect(await A.bulkUpdate([tx("A").id], { category: "Nope" })).toMatchObject({ ok: false });
  });

  it("covers matches beyond the display limit", () => {
    load(...Array.from({ length: 620 }, (_, i) => row("01.03.2026", `-${i + 1},00`, `N${i}`)));
    expect(listTransactions(all).rows).toHaveLength(500);
    expect(transactionIds(all)).toHaveLength(620);
  });

  it("deleting a mapping takes effect at once, also for card payments with a terminal id", async () => {
    await cat("Bäcker", "Essen");
    await A.saveMapping({ rawName: "TREIBER", payee: "Bäcker", defaultComment: "" });
    load(row("01.03.2026", "-1,00", "TREIBER GIR 79982677//ORT/DE"));
    expect(tx("TREIBER GIR 79982677//ORT/DE").payee).toBe("Bäcker");
    await A.deleteMappings(db.select().from(payeeMappings).all().map((m) => m.id));
    expect(tx("TREIBER GIR 79982677//ORT/DE")).toMatchObject({ payee: null, needsReview: true });
  });
});
