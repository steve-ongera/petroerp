/**
 * Budget vs Actual.
 * The reports for this page are listed below; the shared ReportWorkspace draws the tabs, filters, charts and tables.
 * (Keep the arrays outside the component so they stay the same between renders.)
 */
import ReportWorkspace from '../../components/ReportWorkspace';

const REPORTS = [
  'budget-vs-actual', 'budget-pl', 'budget-trend', 'budget-forecast',
  'sales-budget-vs-actual', 'sales-budget-by-customer', 'sales-budget-trend',
];
const LOOKUPS = ['customer', 'product'];

export default function BudgetPerformance() {
  return (
    <ReportWorkspace
      title="Budget vs Actual"
      icon="bi-bullseye"
      subtitle="Money and sales plan against what really happened, and the full-year outlook, in USD"
      storeKey="budget"
      reports={REPORTS}
      lookups={LOOKUPS}
    />
  );
}
