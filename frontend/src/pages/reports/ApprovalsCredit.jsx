/**
 * Approvals and Credit Control.
 * The reports for this page are listed below; the shared ReportWorkspace draws the tabs, filters, charts and tables.
 * (Keep the arrays outside the component so they stay the same between renders.)
 */
import ReportWorkspace from '../../components/ReportWorkspace';

const REPORTS = ['approvals-pending', 'approvals-turnaround', 'credit-exceptions', 'contracts-expiring'];
const LOOKUPS = [];

export default function ApprovalsCredit() {
  return (
    <ReportWorkspace
      title="Approvals and Credit Control"
      icon="bi-shield-check"
      subtitle="What is waiting for a decision, who is over their limit and which contracts end soon, in USD"
      storeKey="controls"
      reports={REPORTS}
      lookups={LOOKUPS}
    />
  );
}
