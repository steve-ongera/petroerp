/**
 * Group, Assets and Leave.
 * The reports for this page are listed below; the shared ReportWorkspace draws the tabs, filters, charts and tables.
 * (Keep the arrays outside the component so they stay the same between renders.)
 */
import ReportWorkspace from '../../components/ReportWorkspace';

const REPORTS = ['intercompany-transactions', 'intercompany-balances', 'intercompany-by-product', 'depreciation-schedule', 'depreciation-by-month', 'asset-disposals', 'leave-summary', 'leave-balance', 'leave-requests'];
const LOOKUPS = [];

export default function GroupAssetsLeave() {
  return (
    <ReportWorkspace
      title="Group, Assets and Leave"
      icon="bi-building-gear"
      subtitle="What the group companies owe each other, how assets lose value and how much leave staff have taken"
      storeKey="group"
      reports={REPORTS}
      lookups={LOOKUPS}
    />
  );
}
