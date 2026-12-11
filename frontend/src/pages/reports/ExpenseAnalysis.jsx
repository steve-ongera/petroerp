/**
 * Expense Analysis.
 * The reports for this page are listed below; the shared ReportWorkspace draws the tabs, filters, charts and tables.
 * (Keep the two arrays outside the component so they stay the same between renders.)
 */
import ReportWorkspace from '../../components/ReportWorkspace';

const REPORTS = ['expense-by-category', 'expense-by-payee', 'expense-trend', 'expense-by-shipment', 'expense-by-vehicle'];
const LOOKUPS = ['category', 'product', 'shipment', 'vehicle'];

export default function ExpenseAnalysis() {
  return (
    <ReportWorkspace
      title="Expense Analysis"
      icon="bi-pie-chart"
      subtitle="Where the money goes: by category, payee, month, shipment and truck, in USD"
      storeKey="expenses"
      reports={REPORTS}
      lookups={LOOKUPS}
    />
  );
}
