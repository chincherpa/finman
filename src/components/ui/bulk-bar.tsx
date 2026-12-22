import { X } from "lucide-react";

/** Sticky bar with actions for the current multi-selection. Renders nothing while nothing is selected. */
export function BulkBar({ count, onClear, children }: { count: number; onClear: () => void; children: React.ReactNode }) {
  if (count === 0) return null;
  return (
    <div className="sticky top-0 z-20 flex flex-wrap items-center gap-2 border-b border-border bg-accent-soft px-4 py-2 text-[13px] shadow-sm">
      <span className="num font-medium">{count} ausgewählt</span>
      <button type="button" className="rounded p-1 text-muted hover:text-text" onClick={onClear} aria-label="Auswahl aufheben" title="Auswahl aufheben">
        <X size={14} />
      </button>
      {children}
    </div>
  );
}

/** Checkbox that reports whether Shift was held, for range selection. */
export function RowCheckbox({ checked, onToggle, label }: { checked: boolean; onToggle: (shift: boolean) => void; label: string }) {
  return (
    <input type="checkbox" checked={checked} aria-label={label} title="Umschalt+Klick wählt einen Bereich"
      onChange={(e) => onToggle((e.nativeEvent as MouseEvent).shiftKey)} />
  );
}
