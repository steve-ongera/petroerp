/**
 * Financial Summary.
 * The reports for this page are listed below; the shared ReportWorkspace draws the tabs, filters, charts and tables.
 * (Keep the two arrays outside the component so they stay the same between renders.)
 */
import ReportWorkspace from '../../components/ReportWorkspace';

const REPORTS = ['pl-ifrs18', 'pl-classification', 'pl-comparison', 'balance-comparison', 'cash-flow-forecast', 'fx-realized', 'fx-unrealized', 'entity-profitability'];
const LOOKUPS = [];

export default function FinancialSummary() {
  return (
    <ReportWorkspace
      title="Financial Summary"
      icon="bi-graph-up-arrow"
      subtitle="Profit, balance sheet, cash outlook and exchange gains, all in USD"
      storeKey="financial"
      reports={REPORTS}
      lookups={LOOKUPS}
    />
  );
}