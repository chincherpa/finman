"use client";

import { useMemo, useRef, useState } from "react";

/** Checkbox selection over an ordered id list; Shift extends from the last clicked row. */
export function useSelection(ids: number[]) {
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const anchor = useRef<number | null>(null);
  const allSelected = useMemo(() => ids.length > 0 && ids.every((id) => selected.has(id)), [ids, selected]);

  const setMany = (list: number[], on: boolean) => setSelected((s) => {
    const n = new Set(s);
    for (const id of list) if (on) n.add(id); else n.delete(id);
    return n;
  });

  const toggle = (id: number, shift = false) => {
    const from = anchor.current == null ? -1 : ids.indexOf(anchor.current);
    const to = ids.indexOf(id);
    const range = shift && from >= 0 && to >= 0 ? ids.slice(Math.min(from, to), Math.max(from, to) + 1) : [id];
    setMany(range, !selected.has(id));
    anchor.current = id;
  };

  const clear = () => { setSelected(new Set()); anchor.current = null; };
  const toggleAll = () => setMany(ids, !allSelected);
  return { selected, setSelected, toggle, toggleAll, allSelected, setMany, clear };
}
