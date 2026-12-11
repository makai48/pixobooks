import { useMemo, useState } from "react";
import { Download, ReceiptText } from "lucide-react";
import { useSales } from "@/hooks/useSales";
import { usePurchaseOrders } from "@/hooks/usePurchaseOrders";
import { useShopSettings } from "@/hooks/useShopSettings";
import GlassSelect from "@/components/ui/GlassSelect";
import StatCard from "@/components/ui/StatCard";
import MoneyText from "@/components/ui/MoneyText";
import { MONTH_NAMES } from "@/types";
import { download, formatMoney } from "@/lib/utils";
import { monthBounds, monthlyVatRows, vatSummary } from "@/lib/vat";

const csvNumber = (n: number) => (Math.round(n * 100) / 100).toFixed(2);

/**
 * VAT return workbook.
 *
 * Reads the tax already snapshotted on sales and received purchase orders,
 * nets output against input for the chosen month, and shows the twelve months
 * of the year beside it so a figure can be checked in context before filing.
 * It is a working paper, not a filed return: the authority's own form and the
 * government portal (EFRIS) remain the submission channel.
 */
export default function VatWorkbook() {
  const { data: sales = [] } = useSales(5000);
  const { data: purchaseOrders = [] } = usePurchaseOrders();
  const { data: settings } = useShopSettings();
  const [now] = useState(() => new Date());
  const [month, setMonth] = useState(now.getMonth());
  const [year, setYear] = useState(now.getFullYear());
  const currency = settings?.currency || "USD";

  const { from, to } = monthBounds(year, month);
  const summary = useMemo(
    () => vatSummary(sales, purchaseOrders, from, to),
    [sales, purchaseOrders, from, to],
  );
  const rows = useMemo(
    () => monthlyVatRows(sales, purchaseOrders, year),
    [sales, purchaseOrders, year],
  );
  const totals = rows.reduce(
    (a, r) => ({
      output: a.output + r.outputVat,
      input: a.input + r.inputVat,
      net: a.net + r.net,
    }),
    { output: 0, input: 0, net: 0 },
  );

  const years = useMemo(() => {
    const y: number[] = [];
    for (let i = now.getFullYear() - 5; i <= now.getFullYear() + 1; i++) y.push(i);
    return y;
  }, [now]);

  const exportCsv = () => {
    const lines = [
      ["Month", "Output VAT", "Input VAT", "Net VAT"],
      ...rows.map((r) => [MONTH_NAMES[r.month], csvNumber(r.outputVat), csvNumber(r.inputVat), csvNumber(r.net)]),
      ["Total", csvNumber(totals.output), csvNumber(totals.input), csvNumber(totals.net)],
    ];
    download(
      `vat-return-${year}.csv`,
      lines.map((l) => l.join(",")).join("\n"),
    );
  };

  return (
    <div className="space-y-2 md:space-y-3">
      <div className="flex flex-wrap items-center gap-1.5 md:gap-2">
        <GlassSelect
          value={String(month)}
          onChange={(v) => setMonth(Number(v))}
          ariaLabel="VAT month"
          options={MONTH_NAMES.map((m, i) => ({ value: String(i), label: m }))}
          className="input input-sm select-glass max-md:px-1.5"
        />
        <GlassSelect
          value={String(year)}
          onChange={(v) => setYear(Number(v))}
          ariaLabel="VAT year"
          options={years.map((y) => ({ value: String(y), label: String(y) }))}
          className="input input-sm select-glass max-md:px-1.5"
        />
        <button type="button" onClick={exportCsv} className="btn btn-outline btn-sm ml-auto">
          <Download className="h-3.5 w-3.5" />
          Export CSV
        </button>
      </div>

      <div className="grid grid-cols-2 gap-1.5 md:grid-cols-4 md:gap-3">
        <StatCard label="Output VAT" value={formatMoney(summary.outputVat, currency)} fill="warning" />
        <StatCard label="Input VAT" value={formatMoney(summary.inputVat, currency)} fill="success" />
        <StatCard
          label={summary.net < 0 ? "VAT credit" : "VAT payable"}
          value={formatMoney(Math.abs(summary.net), currency)}
          fill={summary.net > 0 ? "danger" : "success"}
        />
        <StatCard label="Taxable sales" value={formatMoney(summary.taxableSales, currency)} fill="ink" />
      </div>

      <div className="overflow-x-auto rounded-md border border-line/60">
        <table className="w-full text-[10px] md:text-xs">
          <thead>
            <tr className="bg-paper/60 text-left uppercase tracking-wide text-ink-mute md:tracking-widest">
              <th className="px-2 py-1.5 md:px-3 md:py-2">Month</th>
              <th className="px-2 py-1.5 text-right md:px-3 md:py-2">Output</th>
              <th className="px-2 py-1.5 text-right md:px-3 md:py-2">Input</th>
              <th className="px-2 py-1.5 pr-2 text-right md:px-3 md:pr-3 md:py-2">Net</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line/60">
            {rows.map((r) => (
              <tr
                key={r.month}
                className={r.month === month ? "bg-brand/10 font-semibold" : undefined}
              >
                <td className="px-2 py-1 md:px-3 md:py-1.5">{MONTH_NAMES[r.month]}</td>
                <td className="num px-2 py-1 text-right md:px-3 md:py-1.5">
                  <MoneyText value={formatMoney(r.outputVat, currency)} />
                </td>
                <td className="num px-2 py-1 text-right md:px-3 md:py-1.5">
                  <MoneyText value={formatMoney(r.inputVat, currency)} />
                </td>
                <td
                  className={`num px-2 py-1 pr-2 text-right md:px-3 md:py-1.5 md:pr-3 ${
                    r.net > 0 ? "text-danger" : r.net < 0 ? "text-success" : "text-ink-mute"
                  }`}
                >
                  <MoneyText value={formatMoney(r.net, currency)} />
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-line bg-paper/40 font-bold">
              <td className="px-2 py-1.5 md:px-3 md:py-2">Total {year}</td>
              <td className="num px-2 py-1.5 text-right md:px-3 md:py-2">
                <MoneyText value={formatMoney(totals.output, currency)} />
              </td>
              <td className="num px-2 py-1.5 text-right md:px-3 md:py-2">
                <MoneyText value={formatMoney(totals.input, currency)} />
              </td>
              <td className="num px-2 py-1.5 pr-2 text-right md:px-3 md:pr-3 md:py-2">
                <MoneyText value={formatMoney(totals.net, currency)} />
              </td>
            </tr>
          </tfoot>
        </table>
      </div>

      <p className="flex items-start gap-1.5 px-0.5 text-[10px] leading-relaxed text-ink-mute md:text-[11px]">
        <ReceiptText className="mt-0.5 h-3 w-3 shrink-0 md:h-3.5 md:w-3.5" />
        <span>
          Output VAT is the tax on {summary.salesCount} sale
          {summary.salesCount === 1 ? "" : "s"}; input VAT is the tax on{" "}
          {summary.purchasesCount} fully received purchase order
          {summary.purchasesCount === 1 ? "" : "s"}. Expenses carry no tax field, so
          they are not claimed. A negative net is a credit to carry forward. This is a
          working paper, not a filed return.
        </span>
      </p>
    </div>
  );
}
