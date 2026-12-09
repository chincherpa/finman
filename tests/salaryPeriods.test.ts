import { describe, expect, it } from "vitest";
import { addDays, buildPeriods, daysBetween, isSalary, periodLabel, periodSeries } from "@/lib/salaryPeriods";

const tx = (o: Partial<{ payee: string | null; rawName: string; purpose: string; amountCents: number }>) => ({
  payee: "Bertrandt", rawName: "Bertrandt", purpose: "Lohn/Gehalt 00030482/202610 Gehalt Lutz", amountCents: 350000, ...o,
});

describe("isSalary", () => {
  it("accepts Bertrandt with Lohn/Gehalt", () => {
    expect(isSalary(tx({}))).toBe(true);
    expect(isSalary(tx({ payee: null, rawName: "BERTRANDT Technikum GmbH Birkensee 1" }))).toBe(true);
  });
  it("rejects travel-expense refunds from Bertrandt", () => {
    expect(isSalary(tx({ purpose: "0540059856/28.2.2026Collum Lutz 16.11.25 - 20.11.25Cluj-Napo", amountCents: 33551 }))).toBe(false);
  });
  it("rejects other payers and outgoing bookings", () => {
    expect(isSalary(tx({ payee: "Familienkasse", rawName: "Familienkasse" }))).toBe(false);
    expect(isSalary(tx({ amountCents: -350000 }))).toBe(false);
  });
});

describe("date helpers", () => {
  it("adds days across month and DST boundaries", () => {
    expect(addDays("2026-10-28", 5)).toBe("2026-11-02");
    expect(addDays("2026-03-28", 2)).toBe("2026-03-30");
    expect(daysBetween("2026-03-27", "2026-04-28")).toBe(32);
  });
  it("labels by salary month", () => {
    expect(periodLabel("2026-10-28")).toBe("Okt 26");
    expect(periodLabel("2025-03-27")).toBe("Mär 25");
  });
});

describe("buildPeriods", () => {
  const salaries = [
    { date: "2026-08-27", amountCents: 351027 },
    { date: "2026-06-29", amountCents: 507509 },
    { date: "2026-07-29", amountCents: 351027 },
    { date: "2026-08-27", amountCents: 351027 }, // duplicate booking, same day
    { date: "2026-09-28", amountCents: 351027 },
  ];
  const periods = buildPeriods(salaries, "2026-10-10");

  it("returns one period per salary day, newest first", () => {
    expect(periods.map((p) => p.start)).toEqual(["2026-09-28", "2026-08-27", "2026-07-29", "2026-06-29"]);
  });
  it("ends each period the day before the next salary", () => {
    expect(periods[1]).toMatchObject({ start: "2026-08-27", end: "2026-09-27", days: 32, open: false });
  });
  it("leaves the newest period open until the last date", () => {
    expect(periods[0]).toMatchObject({ end: "2026-10-10", open: true, days: 13 });
  });
  it("flags bonus salaries above 1.3 x median", () => {
    expect(periods.filter((p) => p.bonus).map((p) => p.start)).toEqual(["2026-06-29"]);
  });
  it("returns nothing without salaries", () => {
    expect(buildPeriods([], "2026-10-10")).toEqual([]);
  });
});

describe("periodSeries", () => {
  it("runs the cumulative sum of all bookings from the salary day", () => {
    const [p] = buildPeriods([{ date: "2026-09-28", amountCents: 300000 }], "2026-10-01");
    const daily = new Map([
      ["2026-09-27", -99999], // before the period: ignored
      ["2026-09-28", 300000 - 5000], // salary and a same-day purchase
      ["2026-09-30", 77700 - 20000], // Kindergeld minus groceries
      ["2026-10-01", -400000],
    ]);
    expect(periodSeries(p, daily)).toEqual([295000, 295000, 352700, -47300]);
  });
});
