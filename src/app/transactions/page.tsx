import { PageHeader } from "@/components/layout/page-header";
import { TransactionsView } from "@/components/transactions/transactions-view";
import { ImportButton } from "@/components/transactions/import-button";
import { listAccounts, listCategories, listPayees, listTransactions, txFilterFromParams, type TxTab } from "@/lib/queries";
import { getParam, periodFromParams, type SearchParams } from "@/lib/period";

export default async function TransactionsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const period = periodFromParams(sp);
  const tab = (getParam(sp, "tab") as TxTab) ?? "all";
  const result = listTransactions(txFilterFromParams(sp));
  const categories = listCategories();

  return (
    <>
      <PageHeader title="Umsätze" subtitle="Importierte Kontoumsätze" period={period} actions={<ImportButton />} />
      <TransactionsView
        result={result}
        tab={tab}
        categories={categories}
        payees={listPayees()}
        accounts={listAccounts()}
        groups={[...new Set(categories.map((c) => c.kat0).filter(Boolean))].sort()}
      />
    </>
  );
}
