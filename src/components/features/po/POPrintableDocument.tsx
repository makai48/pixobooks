import { useEffect } from "react";
import { createPortal } from "react-dom";
import type { PurchaseOrder, Settings, SupplierRecord } from "@/types";
import { amountInWords } from "@/types";
import { formatCurrency, formatDate, formatQuantity } from "@/lib/utils";

type Props = {
  po: PurchaseOrder;
  settings?: Settings;
  supplier?: SupplierRecord;
  orderingStaff?: string | null;
  staffEmail?: string | null;
  showSupplierContacts: boolean;
  onDone: () => void;
};

/**
 * A4-friendly document isolated from the app shell. The browser's print
 * dialog provides the reliable "Save as PDF" path without adding a PDF
 * library to the initial bundle.
 */
export default function POPrintableDocument({
  po,
  settings,
  supplier,
  orderingStaff,
  staffEmail,
  showSupplierContacts,
  onDone,
}: Props) {
  useEffect(() => {
    const previousTitle = document.title;
    const supplier = po.vendor.trim() || "Supplier";
    const orderNumber = po.number.trim().replace(/^PO[-\s]*/i, "");
    const fileTitle = `${supplier} PO-${orderNumber || "order"}`
      .replace(/[\\/:*?"<>|]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    document.title = fileTitle;
    const timer = window.setTimeout(() => window.print(), 80);
    const cleanup = () => {
      window.clearTimeout(timer);
      document.title = previousTitle;
      onDone();
    };
    window.addEventListener("afterprint", cleanup, { once: true });
    return () => {
      window.clearTimeout(timer);
      document.title = previousTitle;
      window.removeEventListener("afterprint", cleanup);
    };
  }, [onDone, po.number, po.vendor]);

  if (typeof document === "undefined") return null;

  const businessContact = [
    settings?.phone,
    settings?.mobile,
    settings?.officePhone,
    settings?.email,
  ]
    .map((value) => value?.trim())
    .filter(Boolean)
    .filter((value, index, values) => values.indexOf(value) === index)
    .join(" · ");

  return createPortal(
    <div className="print-portal">
      <article className="po-print-sheet">
        <header className="po-print-header">
          <div className="po-print-brand">
            {settings?.logoUrl ? (
              <img src={settings.logoUrl} alt="" className="po-print-logo" />
            ) : (
              <div className="po-print-mark" aria-hidden="true">
                {(settings?.shopName || "P").slice(0, 1).toUpperCase()}
              </div>
            )}
            <div>
              <h1>{settings?.shopName || "Business name"}</h1>
              {settings?.address && <div className="po-print-muted">{settings.address}</div>}
              {businessContact && <div className="po-print-muted">{businessContact}</div>}
            </div>
          </div>
          <div className="po-print-title">
            <h2>Purchase Order</h2>
            <div className="po-print-number-row">
              <div className="po-print-number">{po.number}</div>
              <div className="po-print-staff">{orderingStaff || po.createdByName || "Not recorded"}</div>
            </div>
            <span className={`po-print-status po-print-status--${po.status}`}>{po.status}</span>
          </div>
        </header>

        <section className="po-print-parties">
          <div>
            <div className="po-print-eyebrow">Supplier</div>
            <strong>{po.vendor || supplier?.name || "Supplier"}</strong>
            {showSupplierContacts && (po.supplierAgentName || supplier?.contactPerson) && (
              <div>Agent / staff: {po.supplierAgentName || supplier?.contactPerson}</div>
            )}
            {showSupplierContacts && supplier?.address && <div>{supplier.address}</div>}
            {showSupplierContacts && supplier?.location && <div>{supplier.location}</div>}
            {showSupplierContacts && supplier?.phone && <div>{supplier.phone}</div>}
            {showSupplierContacts && supplier?.email && <div>{supplier.email}</div>}
          </div>
          <div className="po-print-order-dates">
            <div><strong>Order date:</strong> {formatDate(po.createdAt)}</div>
            {po.expectedDate && <div><strong>Expected delivery:</strong> {formatDate(po.expectedDate)}</div>}
            {staffEmail && <div><strong>Staff email:</strong> {staffEmail}</div>}
          </div>
        </section>

        <table className="po-print-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Description</th>
              <th className="po-print-right">Quantity</th>
              <th className="po-print-right">Unit cost</th>
              <th className="po-print-right">Line total</th>
            </tr>
          </thead>
          <tbody>
            {po.lines.map((line, index) => (
              <tr key={`${line.materialId}-${index}`}>
                <td>{index + 1}</td>
                <td>{line.name || "Unspecified item"}</td>
                <td className="po-print-right">{formatQuantity(line.qty)} {line.unit || ""}</td>
                <td className="po-print-right">{formatCurrency(line.unitCost, settings?.currency)}</td>
                <td className="po-print-right">{formatCurrency(line.qty * line.unitCost, settings?.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <section className="po-print-summary">
          <dl>
            <div><dt>Subtotal</dt><dd>{formatCurrency(po.subtotal, settings?.currency)}</dd></div>
            <div><dt>Tax</dt><dd>{formatCurrency(po.tax, settings?.currency)}</dd></div>
            <div className="po-print-grand-total"><dt>Total</dt><dd>{formatCurrency(po.total, settings?.currency)}</dd></div>
          </dl>
          {/* Two lines below the totals, not beside them. */}
          <div className="po-print-words">
            <div className="po-print-eyebrow">Total amount in words</div>
            <strong>{amountInWords(po.total, settings?.currency || "USD")}</strong>
          </div>
        </section>
        {po.notes && (
          <section className="po-print-notes">
            <div className="po-print-eyebrow">Notes</div>
            <div>{po.notes}</div>
          </section>
        )}

        <footer className="po-print-footer">
          <span>Powered by PixoBooks USA</span>
        </footer>
      </article>
    </div>,
    document.body,
  );
}
