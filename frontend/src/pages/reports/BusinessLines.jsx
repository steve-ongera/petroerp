/**
 * Business Lines.
 * Export and transit, own fleet and haulage for hire. A shipment's line comes from its type and its truck,
 * so nothing extra is entered. (The rule lives at the top of the business-lines section in report_pack.py.)
 * The reports for this page are listed below; the shared ReportWorkspace draws the tabs, filters, charts and tables.
 */
import ReportWorkspace from '../../components/ReportWorkspace';

const REPORTS = ['line-summary', 'line-trend', 'line-by-product', 'line-by-customer', 'line-pl', 'balance-sheet-by-line'];
const LOOKUPS = ['customer', 'product'];

export default function BusinessLines() {
  return (
    <ReportWorkspace
      title="Business Lines"
      icon="bi-diagram-3"
      subtitle="Export and transit, own fleet and haulage for hire, in USD"
      storeKey="lines"
      reports={REPORTS}
      lookups={LOOKUPS}
    />
  );
}
