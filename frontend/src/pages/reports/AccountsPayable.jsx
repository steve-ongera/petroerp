/**
 * Accounts Payable.
 * The reports for this page are listed below; the shared ReportWorkspace draws the tabs, filters, charts and tables.
 * (Keep the two arrays outside the component so they stay the same between renders.)
 */
import ReportWorkspace from '../../components/ReportWorkspace';

const REPORTS = ['vendor-balances', 'unpaid-bills', 'ap-aging-detail', 'purchases-by-vendor', 'purchases-by-product', 'open-purchase-orders', 'po-vs-actual', 'vendor-transactions'];
const LOOKUPS = ['supplier', 'transporter', 'product'];

export default function AccountsPayable() {
  return (
    <ReportWorkspace
      title="Accounts Payable"
      icon="bi-receipt"
      subtitle="What we owe suppliers and hauliers, and what we bought, in USD"
      storeKey="payables"
      reports={REPORTS}
      lookups={LOOKUPS}
    />
  );
}
