/**
 * Credit Notes, Returns and Adjustments.
 * The reports for this page are listed below; the shared ReportWorkspace draws the tabs, filters, charts and tables.
 * (Keep the arrays outside the component so they stay the same between renders.)
 */
import ReportWorkspace from '../../components/ReportWorkspace';

const REPORTS = ['credits-summary', 'sales-credit-notes', 'supplier-credit-notes', 'purchase-returns', 'stock-adjustments'];
const LOOKUPS = [];

export default function CreditsAdjustments() {
  return (
    <ReportWorkspace
      title="Credit Notes, Returns and Adjustments"
      icon="bi-receipt-cutoff"
      subtitle="Money and fuel that went back to customers and suppliers, and stock gains and losses, in USD"
      storeKey="credits"
      reports={REPORTS}
      lookups={LOOKUPS}
    />
  );
}
