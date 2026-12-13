/**
 * Payroll.
 * The reports for this page are listed below; the shared ReportWorkspace draws the tabs, filters, charts and tables.
 * (Keep the arrays outside the component so they stay the same between renders.)
 */
import ReportWorkspace from '../../components/ReportWorkspace';

const REPORTS = [
  'payroll-summary',
  'employee-earnings',
  'payroll-liabilities',
  'payroll-trend',
  'payroll-item-detail',
  'payroll-transactions',
];
const LOOKUPS = [];

export default function Payroll() {
  return (
    <ReportWorkspace
      title="Payroll"
      icon="bi-wallet2"
      subtitle="Pay runs, employee earnings and what is owed to others, in USD"
      storeKey="payroll"
      reports={REPORTS}
      lookups={LOOKUPS}
    />
  );
}
