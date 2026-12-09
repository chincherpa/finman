"use client";

import { useMemo, useState } from "react";
import clsx from "clsx";
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { colorFor } from "@/components/charts/colors";
import { formatDate, formatEur } from "@/lib/format";
import { addDays, type SalaryPeriodData } from "@/lib/salaryPeriods";

const MAX_SELECTED = 8;
const DEFAULT_SELECTED = 4;

/** One line per selected salary period, x = days since salary, y = running balance. */
export function SalaryPeriodsChart({ periods }: { periods: SalaryPeriodData[] }) {
  const [selected, setSelected] = useState<string[]>(() => periods.slice(0, DEFAULT_SELECTED).map((p) => p.start));

  const byStart = useMemo(() => new Map(periods.map((p) => [p.start, p])), [periods]);
  const years = useMemo(() => Map.groupBy(periods, (p) => p.start.slice(0, 4)), [periods]);

  // Newest first, so colors and legend follow the chip order.
  const shown = periods.filter((p) => selected.includes(p.start));
  const color = new Map(shown.map((p, i) => [p.start, colorFor(p.label, i)]));
  const length = Math.max(0, ...shown.map((p) => p.series.length));
  const data = Array.from({ length }, (_, day) => {
    const row: Record<string, number> = { day };
    for (const p of shown) if (day < p.series.length) row[p.start] = p.series[day];
    return row;
  });
  const dipsBelowZero = shown.some((p) => p.series.some((v) => v < 0));

  const toggle = (start: string) =>
    setSelected((s) => (s.includes(start) ? s.filter((x) => x !== start) : s.length < MAX_SELECTED ? [...s, start] : s));

  if (!periods.length) {
    return <p className="py-16 text-center text-sm text-muted">Keine Gehaltseingänge gefunden.</p>;
  }

  return (
    <>
      <div className="mb-4 flex max-h-40 flex-col gap-1.5 overflow-y-auto pr-1">
        {[...years].map(([year, list]) => (
          <div key={year} className="flex flex-wrap items-center gap-1.5">
            <span className="label num w-10">{year}</span>
            {list.map((p) => {
              const on = selected.includes(p.start);
              const full = !on && selected.length >= MAX_SELECTED;
              return (
                <button
                  key={p.start}
                  type="button"
                  onClick={() => toggle(p.start)}
                  disabled={full}
                  aria-pressed={on}
                  title={`${formatDate(p.start, "short")} – ${p.open ? "heute" : formatDate(p.end, "short")} · Gehalt ${formatEur(p.salaryCents)}${p.bonus ? " · Sonderzahlung" : ""}${full ? ` · max. ${MAX_SELECTED} Perioden` : ""}`}
                  className={clsx(
                    "flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[12.5px] transition-colors",
                    on ? "border-transparent bg-accent-soft font-medium text-text" : "border-border text-muted hover:bg-black/[0.04]",
                    full && "cursor-not-allowed opacity-40",
                  )}
                >
                  {on && <span className="size-2 rounded-full" style={{ background: color.get(p.start) }} />}
                  {p.label}
                  {p.bonus && <span className="text-accent" aria-label="Sonderzahlung">★</span>}
                  {p.open && <span className="text-muted">·&nbsp;laufend</span>}
                </button>
              );
            })}
          </div>
        ))}
      </div>

      {shown.length === 0 ? (
        <p className="py-16 text-center text-sm text-muted">Periode oben auswählen.</p>
      ) : (
        <div className="h-80">
          <ResponsiveContainer>
            <LineChart data={data} margin={{ top: 8, right: 8, left: 8, bottom: 8 }}>
              <CartesianGrid vertical={false} stroke="var(--border)" />
              <XAxis
                dataKey="day" type="number" domain={[0, Math.max(length - 1, 1)]} allowDecimals={false}
                tick={{ fontSize: 11, fill: "var(--muted)" }} axisLine={false} tickLine={false}
                label={{ value: "Tage seit Gehalt", position: "insideBottomRight", offset: -4, fontSize: 11, fill: "var(--muted)" }}
              />
              <YAxis tickFormatter={(v) => formatEur(Number(v), { short: true })} tick={{ fontSize: 11, fill: "var(--muted)" }}
                axisLine={false} tickLine={false} width={80} />
              {dipsBelowZero && <ReferenceLine y={0} stroke="var(--negative)" strokeOpacity={0.6} />}
              <Tooltip
                labelFormatter={(d) => `Tag ${d}`}
                formatter={(v, _name, item) => {
                  const p = byStart.get(String(item.dataKey));
                  return [formatEur(Number(v)), p ? `${p.label} · ${formatDate(addDays(p.start, Number(item.payload.day)), "short")}` : ""];
                }}
                itemSorter={(item) => -Number(item.value)}
                contentStyle={{ borderRadius: 8, fontSize: 12, border: "1px solid var(--border)" }}
              />
              {shown.map((p) => (
                <Line
                  key={p.start} dataKey={p.start} name={p.label} type="stepAfter" stroke={color.get(p.start)} strokeWidth={2}
                  strokeDasharray={p.open ? "5 4" : undefined} dot={false} isAnimationActive={false} connectNulls={false}
                />
              ))}
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}
    </>
  );
}
