"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { BarChart3, Clock, EyeOff, Filter, Search, Split as SplitIcon, Undo2 } from "lucide-react";
import clsx from "clsx";
import type { Account, Category } from "@/db/schema";
import type { TxRow, TxTab } from "@/lib/queries";
import { formatDate, formatEur, normalizeKey } from "@/lib/format";
import { fuzzyKey } from "@/lib/import/resolve";
import { useSelection } from "@/lib/useSelection";
import { bulkUpdate, matchingTransactionIds, restoreTransactions, type BulkPatch, type TxUndo } from "@/app/actions";
import { BulkBar, RowCheckbox } from "@/components/ui/bulk-bar";
import { PayeeInput } from "./payee-input";
import { TxEditor } from "./tx-editor";
import { CategoryInput } from "./category-input";
import { PayeeAvatar } from "./payee-avatar";
import { PayeeHistory } from "./payee-history";

const tabs: Array<{ id: TxTab; label: string }> = [
  { id: "all", label: "Alle" },
  { id: "review", label: "Zu prüfen" },
  { id: "uncategorized", label: "Ohne Kategorie" },
  { id: "split", label: "Aufgeteilt" },
  { id: "pending", label: "Vorgemerkt" },
  { id: "hidden", label: "Ausgeblendet" },
];

interface Props {
  result: { rows: TxRow[]; total: number; inCents: number; outCents: number; review: number };
  tab: TxTab;
  categories: Category[];
  payees: string[];
  accounts: Account[];
  groups: string[];
  /** Hide the tab switcher (review queue page). */
  lockTab?: boolean;
}

/** Rows count as similar when they share the payee or, while unknown, the bank recipient without store number/city. */
const similarKey = (r: TxRow) => (r.payee ? `p:${normalizeKey(r.payee)}` : `r:${fuzzyKey(r.rawName) || r.rawName}`);

export function TransactionsView({ result, tab, categories, payees, accounts, groups, lockTab }: Props) {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const [q, setQ] = useState(sp.get("q") ?? "");
  const [openId, setOpenId] = useState<number | null>(null);
  const rowIds = useMemo(() => result.rows.map((r) => r.id), [result.rows]);
  const { selected, setSelected, toggle, toggleAll, allSelected, setMany, clear } = useSelection(rowIds);
  const [bulkPayee, setBulkPayee] = useState("");
  const [bulkCategory, setBulkCategory] = useState("");
  const [remember, setRemember] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean; undo?: TxUndo[] } | null>(null);
  const [historyPayee, setHistoryPayee] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const setParam = (patch: Record<string, string | string[] | null>) => {
    const next = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(patch)) {
      next.delete(k);
      for (const x of Array.isArray(v) ? v : [v]) if (x) next.append(k, x);
    }
    router.replace(`${pathname}?${next}`);
  };

  useEffect(() => {
    const t = setTimeout(() => {
      if ((sp.get("q") ?? "") !== q) setParam({ q });
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  useEffect(() => setSelected(new Set()), [result, setSelected]);

  const days = useMemo(() => {
    const m = new Map<string, TxRow[]>();
    for (const r of result.rows) {
      const list = m.get(r.bookingDate) ?? [];
      list.push(r);
      m.set(r.bookingDate, list);
    }
    return [...m.entries()];
  }, [result.rows]);

  const open = result.rows.find((r) => r.id === openId) ?? null;
  const openIndex = open ? result.rows.indexOf(open) : -1;

  const bulk = (patch: BulkPatch, what: string, withMapping = false) => start(async () => {
    const r = await bulkUpdate([...selected], patch, withMapping);
    if (!r.ok) return setNotice({ text: r.error, error: true });
    const { undo, reResolved } = r.data!;
    setNotice({
      text: `${undo.length} Umsätze ${what}.${reResolved ? ` ${reResolved} weitere automatisch zugeordnet.` : ""}`,
      // Mappings may already have changed other rows, so there is no clean way back.
      undo: withMapping ? undefined : undo,
    });
    setBulkPayee("");
    setBulkCategory("");
    setRemember(false);
    clear();
  });
  const undoLast = () => start(async () => {
    const r = await restoreTransactions(notice!.undo!);
    setNotice(r.ok ? { text: "Änderung rückgängig gemacht." } : { text: r.error, error: true });
  });
  const assign = () => bulk(
    { ...(bulkPayee.trim() ? { payee: bulkPayee } : {}), ...(bulkCategory ? { category: bulkCategory } : {}) },
    "zugeordnet", remember && !!bulkPayee.trim(),
  );
  const pickBulkPayee = (p: string) => {
    setBulkPayee(p);
    const c = categories.find((x) => x.kat0 && x.nameKey === normalizeKey(p));
    if (c) setBulkCategory(c.name);
  };
  const selectAllMatches = () => start(async () => {
    const params: Record<string, string[]> = {};
    for (const k of new Set(sp.keys())) params[k] = sp.getAll(k);
    const r = await matchingTransactionIds(params, !!lockTab);
    if (r.ok) setSelected(new Set(r.data));
    else setNotice({ text: r.error, error: true });
  });
  const similar = useMemo(() => {
    const keys = new Set(result.rows.filter((r) => selected.has(r.id)).map(similarKey));
    return result.rows.filter((r) => !selected.has(r.id) && keys.has(similarKey(r))).map((r) => r.id);
  }, [result.rows, selected]);

  const activeFilters = ["category", "kat0", "kat1", "month"].filter((k) => sp.get(k));
  const includePayees = sp.getAll("payee");
  const excludePayees = sp.getAll("excludePayee");
  const removeFromList = (key: string, value: string) => setParam({ [key]: sp.getAll(key).filter((v) => v !== value) });
  const selectedNames = useMemo(() => {
    const names = new Set<string>();
    for (const r of result.rows) {
      if (selected.has(r.id) && (r.payee ?? r.rawName)) names.add(r.payee ?? r.rawName);
    }
    return [...names];
  }, [result.rows, selected]);

  return (
    <div className="card">
      <div className="flex flex-col gap-3 border-b border-border p-4">
        <div className="flex gap-2">
          <div className="relative flex-1">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
            <input
              className="input pl-8"
              placeholder="Empfänger, Verwendungszweck, Kommentar, Kategorie oder Betrag suchen"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className={clsx("seg", lockTab && "hidden")}>
            {tabs.map((t) => (
              <button key={t.id} data-active={tab === t.id} onClick={() => setParam({ tab: t.id === "all" ? null : t.id })}>
                {t.label}
              </button>
            ))}
          </div>
          <select className="input w-auto" value={sp.get("type") ?? ""} onChange={(e) => setParam({ type: e.target.value })}>
            <option value="">Alle Arten</option>
            <option value="in">Eingänge</option>
            <option value="out">Ausgänge</option>
          </select>
          <select className="input w-auto" value={sp.get("account") ?? ""} onChange={(e) => setParam({ account: e.target.value })}>
            <option value="">Alle Konten</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
          <select className="input w-auto" value={sp.get("kat0") ?? ""} onChange={(e) => setParam({ kat0: e.target.value })}>
            <option value="">Alle Gruppen</option>
            {groups.map((g) => <option key={g} value={g}>{g}</option>)}
            <option value="Unkategorisiert">Unkategorisiert</option>
          </select>
          {activeFilters.map((k) => (
            <button key={k} className="btn bg-accent-soft text-accent" onClick={() => setParam({ [k]: null })}>
              {sp.get(k)} ×
            </button>
          ))}
          {includePayees.map((name) => (
            <button key={`payee-${name}`} className="btn bg-accent-soft text-accent" onClick={() => removeFromList("payee", name)}>
              {name} ×
            </button>
          ))}
          {excludePayees.map((name) => (
            <button key={`exclude-${name}`} className="btn bg-surface-2 text-muted" onClick={() => removeFromList("excludePayee", name)}>
              <EyeOff size={11} className="inline" /> {name} ×
            </button>
          ))}
        </div>
        <p className="num text-xs text-muted">
          {result.total} Umsätze · <span className="text-positive">{formatEur(result.inCents)} ein</span> ·{" "}
          {formatEur(result.outCents)} aus
          {result.review > 0 && <> · <span className="text-accent">{result.review} zu prüfen</span></>}
          {result.total > result.rows.length && <> · erste {result.rows.length} angezeigt</>}
        </p>
      </div>

      {notice && (
        <div role="status" className={clsx("flex items-center gap-3 border-b border-border px-4 py-2 text-[13px]", notice.error ? "text-negative" : "text-positive")}>
          {notice.text}
          {notice.undo && <button className="btn" disabled={pending} onClick={undoLast}><Undo2 size={14} /> Rückgängig</button>}
          <button className="ml-auto text-muted" onClick={() => setNotice(null)} aria-label="Meldung schließen">×</button>
        </div>
      )}

      <BulkBar count={selected.size} onClear={clear}>
          {allSelected && result.total > selected.size && (
            <button className="btn" disabled={pending} onClick={selectAllMatches}>Alle {result.total} Treffer auswählen</button>
          )}
          {similar.length > 0 && (
            <button className="btn" onClick={() => setMany(similar, true)}>+ {similar.length} ähnliche</button>
          )}
          <form className="flex w-full flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (bulkPayee.trim() || bulkCategory) assign(); }}>
            <div className="w-60">
              <PayeeInput payees={payees} value={bulkPayee} onChange={pickBulkPayee} autoFocus={false} placeholder="Empfänger setzen…" className="input" />
            </div>
            <div className="w-64">
              <CategoryInput categories={categories} value={bulkCategory} onChange={setBulkCategory} placeholder="Kategorie setzen…" suggestFor={bulkPayee} />
            </div>
            <label className={clsx("flex items-center gap-1.5", !bulkPayee.trim() && "text-muted")} title="Speichert jeden Bank-Empfänger der Auswahl als Zuordnung für künftige Importe">
              <input type="checkbox" checked={remember} disabled={!bulkPayee.trim()} onChange={(e) => setRemember(e.target.checked)} /> Zuordnung merken
            </label>
            <button className="btn btn-primary" disabled={(!bulkPayee.trim() && !bulkCategory) || pending}>Zuweisen</button>
          </form>
          <button className="btn" disabled={pending} onClick={() => bulk({ reviewed: true }, "als geprüft markiert")}>Als geprüft markieren</button>
          <button className="btn" disabled={pending} onClick={() => bulk({ hidden: tab !== "hidden" }, tab === "hidden" ? "eingeblendet" : "ausgeblendet")}>
            {tab === "hidden" ? "Einblenden" : "Ausblenden"}
          </button>
          <button className="btn" disabled={pending} onClick={() => bulk({ isTransfer: true }, "als Umbuchung markiert")}>Als Umbuchung</button>
          <button className="btn" disabled={pending} onClick={() => bulk({ isTransfer: false }, "als normale Umsätze markiert")}>Keine Umbuchung</button>
          <button className="btn" disabled={!selectedNames.length}
            onClick={() => setParam({ payee: selectedNames, excludePayee: null })}>
            <Filter size={14} /> Nur diese zeigen
          </button>
          <button className="btn" disabled={!selectedNames.length}
            onClick={() => setParam({ excludePayee: [...new Set([...excludePayees, ...selectedNames])], payee: null })}>
            <EyeOff size={14} /> Diese ausblenden
          </button>
          <button className="btn" disabled={selectedNames.length !== 1} title={selectedNames.length > 1 ? "Nur für einen Empfänger" : undefined}
            onClick={() => setHistoryPayee(selectedNames[0])}>
            <BarChart3 size={14} /> Verlauf
          </button>
      </BulkBar>

      <table className="w-full table-fixed text-[13.5px]">
        <thead>
          <tr className="border-b border-border text-left text-xs text-muted">
            <th className="w-10 py-2 pl-4">
              <input type="checkbox" checked={allSelected} aria-label="Alle angezeigten auswählen" onChange={toggleAll} />
            </th>
            <th className="w-[34%] py-2 font-medium">Empfänger</th>
            <th className="w-[24%] py-2 font-medium">Kategorie</th>
            <th className="py-2 font-medium">Kommentar</th>
            <th className="w-[11%] py-2 pr-4 text-right font-medium">Betrag</th>
          </tr>
        </thead>
        <tbody>
          {days.map(([day, rows]) => (
            <DayGroup key={day} day={day} rows={rows} selected={selected} toggle={toggle} setMany={setMany} onOpen={setOpenId} onFilter={setParam} />
          ))}
          {result.rows.length === 0 && (
            <tr><td colSpan={5} className="py-16 text-center text-muted">
              Keine Umsätze im Zeitraum. CSV importieren oder Zeitraum ändern.
            </td></tr>
          )}
        </tbody>
      </table>

      {open && (
        <TxEditor
          key={open.id}
          tx={open}
          categories={categories}
          payees={payees}
          onClose={() => setOpenId(null)}
          onNext={openIndex < result.rows.length - 1 ? () => setOpenId(result.rows[openIndex + 1].id) : undefined}
          onPrev={openIndex > 0 ? () => setOpenId(result.rows[openIndex - 1].id) : undefined}
        />
      )}
      {historyPayee && <PayeeHistory payee={historyPayee} onClose={() => setHistoryPayee(null)} />}
    </div>
  );
}

type FilterPatch = (patch: Record<string, string | string[] | null>) => void;

function CategoryPath({ row, onFilter }: { row: TxRow; onFilter: FilterPatch }) {
  const levels = [row.kat0, row.kat1, row.kat2].filter(Boolean) as string[];
  if (!levels.length) levels.push(row.category ?? "");
  const last = levels.length - 1;
  const apply = (i: number) => {
    if (i === last) return onFilter({ category: row.category, kat0: null, kat1: null });
    onFilter({ category: null, kat0: row.kat0, kat1: i >= 1 ? row.kat1 : null });
  };
  return (
    <div className="truncate" title={row.category ?? undefined}>
      {levels.map((l, i) => (
        <span key={i}>
          {i > 0 && " - "}
          <button type="button" className="hover:text-accent hover:underline"
            onClick={(e) => { e.stopPropagation(); apply(i); }}>{l}</button>
        </span>
      ))}
    </div>
  );
}

function DayGroup({ day, rows, selected, toggle, setMany, onOpen, onFilter }: {
  day: string; rows: TxRow[]; selected: Set<number>; toggle: (id: number, shift?: boolean) => void;
  setMany: (ids: number[], on: boolean) => void; onOpen: (id: number) => void; onFilter: FilterPatch;
}) {
  const sum = rows.reduce((a, r) => a + r.amountCents, 0);
  const all = rows.every((r) => selected.has(r.id));
  return (
    <>
      <tr className="bg-surface-2 text-xs font-medium text-muted">
        <td className="py-1.5 pl-4">
          <input type="checkbox" checked={all} aria-label={`Alle vom ${formatDate(day)} auswählen`} onChange={() => setMany(rows.map((r) => r.id), !all)} />
        </td>
        <td colSpan={3} className="py-1.5">{formatDate(day)}</td>
        <td className="num px-4 py-1.5 text-right">{formatEur(sum)}</td>
      </tr>
      {rows.map((r) => (
        <tr key={r.id} className="cursor-pointer border-b border-border/70 hover:bg-surface-2/70" onClick={() => onOpen(r.id)}>
          <td className="py-2.5 pl-4" onClick={(e) => e.stopPropagation()}>
            <RowCheckbox checked={selected.has(r.id)} onToggle={(shift) => toggle(r.id, shift)} label="Umsatz auswählen" />
          </td>
          <td className="py-2.5 pr-3">
            <div className="flex items-center gap-2.5">
              {r.needsReview ? <span className="size-1.5 shrink-0 rounded-full bg-accent" title="Zu prüfen" /> : <span className="size-1.5 shrink-0" />}
              <PayeeAvatar name={r.payee ?? r.rawName} />
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 truncate font-medium">
                  {r.payee ?? <span className="text-muted">{r.rawName || r.bookingType}</span>}
                  {r.status === "pending" && <Clock size={12} className="text-muted" aria-label="Vorgemerkt" />}
                  {r.hidden && <EyeOff size={12} className="text-muted" />}
                </div>
                <div className="truncate text-xs text-muted">{r.purpose || r.rawName}</div>
              </div>
            </div>
          </td>
          <td className="py-2.5 pr-3">
            {r.isTransfer ? <span className="text-muted">Umbuchung</span>
              : r.splits.length ? (
                <span className="flex items-center gap-1.5">
                  <span className="rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-muted"><SplitIcon size={10} className="inline" /> Split</span>
                  <span className="truncate">{[...new Set(r.splits.map((s) => s.category ?? "?"))].join(", ")}</span>
                </span>
              ) : r.category ? (
                <CategoryPath row={r} onFilter={onFilter} />
              ) : <span className="text-accent">Unkategorisiert</span>}
          </td>
          <td className="truncate py-2.5 pr-3 text-muted">{r.comment}</td>
          <td className={clsx("num py-2.5 pr-4 text-right font-medium", r.amountCents > 0 && "text-positive")}>
            {formatEur(r.amountCents, { sign: true })}
          </td>
        </tr>
      ))}
    </>
  );
}
