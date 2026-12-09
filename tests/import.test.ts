import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openDb, type DB } from "@/db/client";
import { balanceSnapshots, rules, transactions } from "@/db/schema";
import { parseGermanAmount } from "@/lib/format";
import { joinPurpose, parseBankCsv } from "@/lib/import/parse";
import { fuzzyKey } from "@/lib/import/resolve";
import { importCategories, importMappings } from "@/lib/import/lookups";
import { importBankCsv, reResolve } from "@/lib/import/importer";

const docs = path.join(process.cwd(), "documents");
// Fixture counts below belong to the January export; newer exports in documents/ are ignored.
const sampleFile = fs.readdirSync(docs).find((f) => f.startsWith("umsaetze-") && f.includes("07.01.2026"))!;
const sample = fs.readFileSync(path.join(docs, sampleFile));

const HEADER =
  "Kontonummer;Datum/Zeit;Buchungstag;Wertstellung;Soll/Haben;Buchungsschlüssel;Buchungsart;Empfänger/Auftraggeber Name;Empfänger/Auftraggeber IBAN;Empfänger/Auftraggeber BIC;Glaeubiger-ID;Mandatsreferenz;Mandatsdatum;Vwz.0;Vwz.1;End-to-End-Identifikation";

function seeded(): DB {
  const db = openDb(":memory:");
  importMappings(db, fs.readFileSync(path.join(docs, "mapping.csv")));
  importCategories(db, fs.readFileSync(path.join(docs, "werte.csv")));
  return db;
}

describe("parsing", () => {
  it("parses german amounts", () => {
    expect(parseGermanAmount("-1.000,00")).toBe(-100000);
    expect(parseGermanAmount("18,01")).toBe(1801);
  });

  it("joins purpose chunks and stops at SVWZ+", () => {
    expect(joinPurpose(["1047/PP. CrowdFar", "ming - La Ruche", "SVWZ+", "dup"])).toBe("1047/PP. CrowdFarming - La Ruche");
  });

  it("decodes Latin-1 sample and classifies rows", () => {
    const rows = parseBankCsv(sample);
    expect(rows).toHaveLength(166);
    expect(rows.filter((r) => r.bookingType === "Kartenzahlung/-en" && r.kind === "skip")).toHaveLength(3);
    expect(rows.some((r) => r.bookingType === "Gutschrift Überw.")).toBe(true);
    const saldo = rows.find((r) => r.balanceCents != null)!;
    expect(saldo.balanceCents).toBe(498909);
    expect(new Set(rows.map((r) => r.hash)).size).toBe(rows.length);
  });

  it("builds fuzzy keys", () => {
    expect(fuzzyKey("BAECKEREI U KONDITOREI TREI 28 GIR 79982677//STUTTGART/DE")).toBe("baeckerei u konditorei trei");
    expect(fuzzyKey("REWE SAGT DANKE. 45400302//stuttgart/de")).toBe("rewe sagt danke");
  });
});

describe("import", () => {
  let db: DB;
  beforeEach(() => {
    db = seeded();
  });

  it("imports sample, resolves known payees and dedupes on re-import", () => {
    const s1 = importBankCsv(db, sampleFile, sample);
    expect(s1.inserted).toBeGreaterThan(150);
    expect(s1.pending).toBe(0);
    expect(db.select().from(balanceSnapshots).all()).toHaveLength(1);

    const edeka = db.select().from(transactions).where(eq(transactions.rawName, "EDEKA WECKERT//STUTTGART/DE")).all();
    expect(edeka.length).toBeGreaterThan(0);
    expect(edeka[0].payee).toBe("Edeka");
    expect(edeka[0].category).toBe("Edeka");

    const s2 = importBankCsv(db, sampleFile, sample);
    expect(s2.inserted).toBe(0);
    expect(s2.duplicates).toBe(s1.inserted);
  });

  it("dedupes re-exports that Excel mangled (E2E-ID, purpose, mandate ref changed)", () => {
    const orig = `${HEADER}
1;22.10.2026 08:18;22.10.2026;22.10.2026;-0,54;;Debitkartenzahlung;DM Drogerie//Stuttgart/DE;;;;000001393259;;DM DROGERIEMARKT;SAGT DANKE;69723046011384211026161659
1;30.09.2026 08:32;30.09.2026;30.09.2026;1.098,83;;Gutschrift Überw.;Techniker Krankenkasse;;;;;;Monat 07-10/2026;;5508915358
1;04.11.2026 00:05;04.11.2026;04.11.2026;-5,00;;Lastschrift;VHS;;;;;;Kurs 1;;A
1;04.11.2026 00:05;04.11.2026;04.11.2026;-5,00;;Lastschrift;VHS;;;;;;Kurs 2;;B
`;
    const mangled = `${HEADER}
1;22.10.2026 08:18;22.10.2026;22.10.2026;-0,54;;Debitkartenzahlung;DM Drogerie//Stuttgart/DE;;;;1393259;;DM DROGERIEMARKT;SAGT DANKE;6,9723E+25
1;30.09.2026 08:32;30.09.2026;30.09.2026;1.098,83;;Gutschrift Überw.;Techniker Krankenkasse;;;;;;Monat 07-Okt 26;;5508915358
1;04.11.2026 00:05;04.11.2026;04.11.2026;-5,00;;Lastschrift;VHS;;;;;;Kurs 1;;A
1;04.11.2026 00:05;04.11.2026;04.11.2026;-5,00;;Lastschrift;VHS;;;;;;Kurs 2;;B
1;04.11.2026 00:05;04.11.2026;04.11.2026;-5,00;;Lastschrift;VHS;;;;;;Kurs 3;;C
1;05.11.2026 10:00;05.11.2026;05.11.2026;-1,00;;Lastschrift;Neu;;;;;;neu;;
`;
    expect(importBankCsv(db, "orig.csv", orig).inserted).toBe(4);
    const s = importBankCsv(db, "mangled.csv", mangled);
    expect(s.duplicates).toBe(4);
    // Third VHS row with same minute/amount/name is a genuinely new booking.
    expect(s.inserted).toBe(2);
    expect(db.select().from(transactions).all()).toHaveLength(6);
  });

  it("ignores pending card payments", () => {
    const pending = `${HEADER}\n1;05.01.2026 14:44;05.01.2026;;-14,65;;Kartenzahlung/-en;Kartenzahlung/-en;;;;;;EC 79982677 050126144447 04;;\n`;
    const s = importBankCsv(db, "a.csv", pending);
    expect(s.inserted).toBe(0);
    expect(db.select().from(transactions).all()).toHaveLength(0);
  });

  it("applies rules and flags unknown payees", () => {
    db.insert(rules).values({ field: "purpose", op: "contains", value: "Spotify", field2: "payee", op2: "equals", value2: "Paypal", setPayee: "Paypal", setCategory: "Paypal Freizeit" }).run();
    importBankCsv(db, sampleFile, sample);
    const spotify = db.select().from(transactions).all().find((t) => t.purpose.includes("Spotify"))!;
    expect(spotify.category).toBe("Paypal Freizeit");
    expect(spotify.needsReview).toBe(false);
    const otherPaypal = db.select().from(transactions).all().find((t) => t.payee === "Paypal" && !t.purpose.includes("Spotify"))!;
    expect(otherPaypal.needsReview).toBe(true);

    const unknown = db.select().from(transactions).where(eq(transactions.rawName, "Andreas Johann Pospiech")).get()!;
    expect(unknown.needsReview).toBe(true);
    expect(unknown.payee).toBeNull();
  });

  it("fills unresolved payees from AI suggestions and keeps them on re-resolve", () => {
    const ai = new Map([
      ["andreas johann pospiech", { payee: "Andreas Pospiech", category: "Edeka", confident: true }],
    ]);
    const s = importBankCsv(db, sampleFile, sample, { ai });
    expect(s.aiResolved).toBeGreaterThan(0);
    const t = db.select().from(transactions).where(eq(transactions.rawName, "Andreas Johann Pospiech")).get()!;
    expect(t.payee).toBe("Andreas Pospiech");
    expect(t.category).toBe("Edeka");
    expect(t.resolvedBy).toBe("ai");
    expect(t.needsReview).toBe(false);
    // Known payees are never overridden by a suggestion.
    expect(db.select().from(transactions).where(eq(transactions.rawName, "EDEKA WECKERT//STUTTGART/DE")).get()!.resolvedBy).not.toBe("ai");

    reResolve(db);
    expect(db.select().from(transactions).where(eq(transactions.id, t.id)).get()!.payee).toBe("Andreas Pospiech");
  });

  it("low-confidence AI suggestions stay in review", () => {
    const ai = new Map([["andreas johann pospiech", { payee: "Andreas Pospiech", category: null, confident: false }]]);
    importBankCsv(db, sampleFile, sample, { ai });
    const t = db.select().from(transactions).where(eq(transactions.rawName, "Andreas Johann Pospiech")).get()!;
    expect(t.payee).toBe("Andreas Pospiech");
    expect(t.needsReview).toBe(true);
  });

  it("re-resolve leaves manual edits alone", () => {
    importBankCsv(db, sampleFile, sample);
    const t = db.select().from(transactions).where(eq(transactions.rawName, "EDEKA WECKERT//STUTTGART/DE")).get()!;
    db.update(transactions).set({ payee: "Foo", category: null, resolvedBy: "manual" }).where(eq(transactions.id, t.id)).run();
    reResolve(db);
    expect(db.select().from(transactions).where(eq(transactions.id, t.id)).get()!.payee).toBe("Foo");
  });
});
