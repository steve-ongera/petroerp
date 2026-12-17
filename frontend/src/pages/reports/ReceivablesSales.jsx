/**
 * Receivables and Sales.
 * Who owes us, what we received, what we sold and what is delivered but not yet invoiced.
 * The shared ReportWorkspace draws the tabs, filters, charts and tables.
 * (Keep the two arrays outside the component so they stay the same between renders.)
 */
import ReportWorkspace from '../../components/ReportWorkspace';

const REPORTS = [
  'customer-balances', 'open-invoices', 'ar-aging-detail', 'customer-receipts', 'customer-statement',
  'sales-by-customer', 'sales-by-product', 'sales-by-destination', 'open-sales-orders', 'unbilled-deliveries',
  'customer-profitability',
  'sales-by-customer-type',
  'sales-by-item-and-type',
];
const LOOKUPS = ['customer', 'product'];

export default function ReceivablesSales() {
  return (
    <ReportWorkspace
      title="Receivables and Sales"
      icon="bi-cash-stack"
      subtitle="Who owes us, what we received and what we sold, in USD"
      storeKey="receivables"
      reports={REPORTS}
      lookups={LOOKUPS}
    />
  );
}
