/**
 * Banking.
 * The reports for this page are listed below; the shared ReportWorkspace draws the tabs, filters, charts and tables.
 * (Keep the arrays outside the component so they stay the same between renders.)
 */
import ReportWorkspace from '../../components/ReportWorkspace';

const REPORTS = [
  'bank-balances',
  'cash-movement',
  'cash-trend',
  'unmatched-bank',
  'deposit-detail',
  'payments-detail',
  'reconciliation-history',
  'bank-reconciliation',
  'missing-cheques',
];
const LOOKUPS = [];

export default function Banking() {
  return (
    <ReportWorkspace
      title="Banking"
      icon="bi-bank2"
      subtitle="Bank, M-Pesa and cash balances, money in and out, and unmatched lines, in USD"
      storeKey="banking"
      reports={REPORTS}
      lookups={LOOKUPS}
    />
  );
}
