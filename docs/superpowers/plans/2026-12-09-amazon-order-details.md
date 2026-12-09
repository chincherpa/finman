# Amazon-Bestelldetails Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Import Amazon's personal data export, link order items to Amazon bank transactions via the order ID in `purpose`, auto-categorize by shipping address, and show order details in the transaction editor.

**Architecture:** Two new tables (`amazon_order_items`, `amazon_address_rules`). Pure functions in `src/lib/amazon/` for order-ID extraction, export parsing and rule application; server actions wrap them. Settings gets an "Amazon" tab (upload + rules), `TxEditor` gets an order panel. Address-rule assignment runs after every Amazon import and every bank import.

**Tech Stack:** Next.js 15 server actions, drizzle-orm + better-sqlite3, papaparse, vitest, `fflate` (new, for ZIP).

**Spec:** `docs/superpowers/specs/2026-12-09-amazon-order-details-design.md`

## Global Constraints

- Never touch transactions with `resolvedBy = 'manual'`, with a non-null `category`, or with splits.
- Auto-assigned rows: `payee = category = <rule category>`, `needsReview = false`, `resolvedBy = 'amazon'`.
- Debit (`amountCents < 0`) → `debitCategory`; credit (`> 0`) → `creditCategory`.
- Seed rule: matchText `Boris Collum` → debit `Amazon Bo`, credit `Amazon Bo Erstattung`.
- Order-ID regex: `/\b[0-9A-Z]\d{2}-\d{7}-\d{7}\b/`.
- Order link: `https://www.amazon.de/your-orders/order-details?orderID=<id>`.
- Re-importing the same export must not duplicate items (replace by orderId).
- Orders with more than one distinct non-empty ship address: never auto-assigned.
- UI copy in German, matching existing components (`card`, `btn`, `input`, `label`, `text-muted`).
- The working tree has unrelated uncommitted changes: commit only the files each task names (`git add <paths>`), on branch `feature/amazon-orders`.

## Review Focus

1. Re-import of the same export (or an overlapping newer one) → item count unchanged, no duplicates. Test in Task 3.
2. `reResolve()` after auto-assignment → `'amazon'` rows keep their category. Test in Task 2.
3. Rule `category` names a category that doesn't exist in `categories` → rule is skipped, not applied with a dangling name. Test in Task 2.
4. Address text with different case / line breaks / extra spaces ("BORIS  COLLUM\nStraße…") → still matches. Test in Task 2.
5. Export prices in either "12,34" or "12.34" / with "€" → correct cents. Test in Task 3.

---

### Task 1: Schema, migration, seed rule

**Files:**
- Modify: `src/db/schema.ts`
- Create: `src/db/migrations/0001_amazon.sql` (via `pnpm db:generate`, then append seed INSERT)
- Test: `tests/amazon.test.ts`

**Interfaces:**
- Produces:
  - `amazonOrderItems` table `amazon_order_items`: `id` pk, `orderId` text notNull, `orderDate` text (ISO `YYYY-MM-DD`) notNull, `productName` text notNull, `quantity` int notNull default 1, `unitPriceCents` int, `totalCents` int, `shipAddress` text notNull default "", `status` text notNull default "", `source` text notNull default "", `importedAt` text default CURRENT_TIMESTAMP. Index on `orderId`.
  - `amazonAddressRules` table `amazon_address_rules`: `id` pk, `matchText` text notNull, `debitCategory` text notNull, `creditCategory` text notNull default "", `active` bool notNull default true.
  - `transactions.resolvedBy` enum gains `"amazon"`.
  - Types `AmazonOrderItem`, `NewAmazonOrderItem`, `AmazonAddressRule`.

- [ ] **Step 1: Write failing test** `tests/amazon.test.ts` › `describe("schema")` › `it("seeds the Boris rule")`: `openDb(":memory:")`, select all `amazonAddressRules` → `toEqual([expect.objectContaining({ matchText: "Boris Collum", debitCategory: "Amazon Bo", creditCategory: "Amazon Bo Erstattung", active: true })])`.
- [ ] **Step 2: Run** `pnpm test tests/amazon.test.ts` → FAIL (export `amazonAddressRules` missing).
- [ ] **Step 3: Add tables/types to `schema.ts`**, run `pnpm db:generate`, rename output to `0001_amazon.sql` (keep journal consistent), append `INSERT INTO amazon_address_rules (match_text, debit_category, credit_category, active) VALUES ('Boris Collum','Amazon Bo','Amazon Bo Erstattung',1);`
- [ ] **Step 4: Run** `pnpm test` → all PASS (existing import tests too).
- [ ] **Step 5: Commit** `feat(amazon): add order item and address rule tables`

### Task 2: Order-ID extraction and address-rule assignment

**Files:**
- Create: `src/lib/amazon/match.ts`
- Modify: `src/lib/import/importer.ts` (`reResolve`: keep `'amazon'` like `'ai'`)
- Test: `tests/amazon.test.ts`

**Interfaces:**
- Consumes: Task 1 tables.
- Produces:
  - `extractOrderId(purpose: string): string | null`
  - `normalizeAddress(s: string): string` — lowercase, collapse all whitespace incl. newlines to single space.
  - `applyAmazonRules(db: DB, opts?: { dryRun?: boolean }): { assigned: number; byCategory: Record<string, number> }` — synchronous, one db transaction; dryRun counts without writing.

- [ ] **Step 1: Write failing tests** (insert transactions directly with `db.insert(transactions)`, seed categories `Amazon Bo` and `Amazon Bo Erstattung` via `db.insert(categories)`):
  - `extractOrderId("028-5859406-5176319 Amazon.de 2UAF…")` → `"028-5859406-5176319"`; `"P02-4053966-0212333 amzn.com/pmts …"` → `"P02-4053966-0212333"`; `"Spotify"` → `null`.
  - debit −999 with order whose item `shipAddress: "BORIS  COLLUM\nMusterstr. 1"` → category/payee `"Amazon Bo"`, `needsReview false`, `resolvedBy "amazon"`; `assigned === 1`.
  - credit +500 same order → `"Amazon Bo Erstattung"`.
  - tx with `resolvedBy: "manual"`, tx with category `"Amazon Family"`, tx with a split → unchanged.
  - order with items at two different addresses → unchanged.
  - rule whose `debitCategory` is `"Gibt es nicht"` → unchanged.
  - `dryRun: true` → returns `assigned 1`, row still `category null`.
  - after `applyAmazonRules`, `reResolve(db)` → category still `"Amazon Bo"`.
- [ ] **Step 2: Run** `pnpm test tests/amazon.test.ts` → FAIL.
- [ ] **Step 3: Implement** `match.ts`. Load active rules (drop those whose category is not in `categories.name`), candidate transactions (`category IS NULL`, `resolvedBy` ≠ manual, no splits, `extractOrderId(purpose)` non-null), item addresses grouped by orderId; first rule whose normalized `matchText` is contained in the order's single normalized address wins. In `reResolve`, change the skip to `(t.resolvedBy === "ai" || t.resolvedBy === "amazon") && r.needsReview`.
- [ ] **Step 4: Run** `pnpm test` → PASS.
- [ ] **Step 5: Commit** `feat(amazon): assign categories by shipping address`

### Task 3: Export parser and import — ⚠ BLOCKED until real export arrives

**Files:**
- Create: `src/lib/amazon/export.ts`
- Create: `tests/fixtures/amazon-order-history.csv` (anonymized, ~5 rows, real header)
- Modify: `package.json` (add `fflate`)
- Test: `tests/amazon.test.ts`

**Interfaces:**
- Consumes: Task 1 tables, `applyAmazonRules` (Task 2).
- Produces:
  - `parseAmazonOrderHistory(input: Buffer | string): NewAmazonOrderItem[]`
  - `readAmazonExport(filename: string, buf: Buffer): Array<{ name: string; content: Buffer }>` — ZIP → contained order-history CSV(s) (`fflate.unzipSync`); `.csv` → itself.
  - `type AmazonImportSummary = { files: string[]; orders: number; items: number; replacedItems: number; linkedTransactions: number; assigned: number; byCategory: Record<string, number>; newestOrderDate: string | null }`
  - `importAmazonExport(db: DB, files: Array<{ name: string; content: Buffer }>, opts?: { dryRun?: boolean }): AmazonImportSummary` — one db transaction: delete items whose orderId is in the file, insert, run `applyAmazonRules`; dryRun rolls back (same `DryRunRollback` pattern as `importBankCsv`).

- [ ] **Step 0: Inspect the real export.** Unzip, find order-history CSV(s) (expected `Retail.OrderHistory.*.csv`; also check digital-items file), note exact column names, date and number formats, encoding. Write anonymized fixture. Map columns → `NewAmazonOrderItem` fields; record the mapping as a const in `export.ts`. If digital-items columns allow orderId + productName, parse them too with `shipAddress ""`.
- [ ] **Step 1: Write failing tests:**
  - fixture parses to expected item count; first item's `orderId`, `orderDate` (ISO), `productName`, `totalCents` equal fixture values.
  - price cell variants `"12,34"`, `"12.34"`, `"12,34 €"` → `1234`.
  - import fixture twice → `amazonOrderItems` count equals first import's count; second summary `replacedItems > 0`.
  - with a tx whose purpose contains a fixture orderId shipped to "Boris Collum" → summary `assigned 1`, `linkedTransactions ≥ 1`.
  - `dryRun` → no rows in `amazon_order_items` afterwards.
  - file without the expected header → throws `"Keine Amazon-Bestellverlauf-Datei"`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** with papaparse (`header: true`, skip empty lines); amounts via existing `parseGermanAmount` when a comma is present, else `Math.round(Number(x) * 100)`.
- [ ] **Step 4: Run** `pnpm test` → PASS.
- [ ] **Step 5: Commit** `feat(amazon): import order history from data export`

### Task 4: Settings tab "Amazon" (upload, preview, rules)

**Files:**
- Modify: `src/app/actions.ts`, `src/app/settings/page.tsx`, `src/lib/queries.ts`
- Create: `src/app/settings/amazon.tsx`

**Interfaces:**
- Consumes: `importAmazonExport`, `readAmazonExport`, `applyAmazonRules`.
- Produces:
  - actions: `previewAmazonImport(fd: FormData): Promise<ActionResult<AmazonImportSummary>>`, `importAmazon(fd: FormData)` (same), `saveAmazonRule(r: { id?: number; matchText: string; debitCategory: string; creditCategory: string; active: boolean }): Promise<ActionResult>` (runs `applyAmazonRules` after save), `deleteAmazonRule(id: number): Promise<ActionResult>`.
  - queries: `listAmazonRules(): AmazonAddressRule[]`, `amazonStats(): { orders: number; items: number; newestOrderDate: string | null }`.

- [ ] **Step 1: Implement actions + queries** following the `previewImportFiles`/`importFiles` pattern (files from `fd.getAll("files")`, `refresh()` after write).
- [ ] **Step 2: Build `AmazonPanel`** in `amazon.tsx`: stats line ("312 Bestellungen, letzte vom 14.11.2026"), file input accepting `.zip,.csv` → preview modal showing summary fields (Bestellungen, Positionen, ersetzt, verknüpfte Umsätze, automatisch zugeordnet je Kategorie) → "Importieren"; below, rules table modeled on `RulesTable` (matchText, debit/credit category via existing `CategorySelect`, active, delete).
- [ ] **Step 3: Add tab** `{ id: "amazon", label: "Amazon" }` in `settings/page.tsx`.
- [ ] **Step 4: Verify** `pnpm lint && pnpm build` pass; `pnpm dev`, open `/settings?tab=amazon`, upload fixture CSV → preview numbers match the Task 3 test, confirm, stats update; add/delete a rule.
- [ ] **Step 5: Commit** `feat(amazon): settings tab for export import and address rules`

### Task 5: Order panel in TxEditor

**Files:**
- Create: `src/components/transactions/amazon-order.tsx`
- Modify: `src/components/transactions/tx-editor.tsx`, `src/app/actions.ts`, `src/lib/queries.ts`

**Interfaces:**
- Consumes: `extractOrderId` (Task 2).
- Produces:
  - query `getAmazonOrder(orderId: string): { orderId: string; orderDate: string; shipAddresses: string[]; items: AmazonOrderItem[]; totalCents: number } | null`
  - action `fetchAmazonOrder(orderId: string): Promise<ActionResult<ReturnType<typeof getAmazonOrder>>>`
  - component `<AmazonOrder purpose={string} amountCents={number} />` — renders nothing if `extractOrderId` is null.

- [ ] **Step 1: Implement query, action, component.** Layout per spec sketch: header "Amazon-Bestellung <id> · <Datum>" + link "Bei Amazon öffnen ↗" (`target="_blank" rel="noreferrer"`), "Versand an: …", item rows `<qty>× <title> … <price>` (titles truncate with `title` attr), footer "Bestellsumme X · diese Abbuchung Y" using `formatEur`. No data → id + link + muted "Keine Exportdaten".
- [ ] **Step 2: Mount** in `TxEditor` above the Kategorie field; key by `tx.id` so it refetches on next/prev.
- [ ] **Step 3: Verify** `pnpm lint && pnpm build`; in `pnpm dev`, open an uncategorized Amazon tx from the fixture order → items shown, link opens correct URL; a P02 tx → link only; non-Amazon tx → no panel.
- [ ] **Step 4: Commit** `feat(amazon): show order details in transaction editor`

### Task 6: Apply rules after bank import

**Files:**
- Modify: `src/lib/import/importer.ts` (`ImportSummary` + `importBankCsv`), `src/components/transactions/import-button.tsx`
- Test: `tests/amazon.test.ts`

**Interfaces:**
- Consumes: `applyAmazonRules`.
- Produces: `ImportSummary.amazonAssigned: number`.

- [ ] **Step 1: Write failing test:** insert fixture order item (Boris address, orderId X), then `importBankCsv` a CSV built from `HEADER` (export it from `tests/import.test.ts` or copy) with one Amazon row whose Vwz.0 starts with X → summary `amazonAssigned 1`, tx category `"Amazon Bo"`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement:** call `applyAmazonRules(d, { dryRun: opts.dryRun })` inside the import transaction before the dry-run rollback; store `.assigned` in summary. Show "Amazon zugeordnet" row in the import preview/result `dl`.
- [ ] **Step 4: Run** `pnpm test` → PASS.
- [ ] **Step 5: Commit** `feat(amazon): auto-assign Amazon debits on bank import`
