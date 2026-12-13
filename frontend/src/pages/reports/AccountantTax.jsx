/**
 * Accountant and Tax.
 * The reports for this page are listed below; the shared ReportWorkspace draws the tabs, filters, charts and tables.
 * (Keep the arrays outside the component so they stay the same between renders.)
 */
import ReportWorkspace from '../../components/ReportWorkspace';

const REPORTS = [
  'adjusted-trial-balance', 'account-listing', 'journal-listing', 'audit-trail',
  'fixed-asset-listing', 'income-tax', 'income-tax-detail', 'vat-summary', 'bank-reconciliation',
];
const LOOKUPS = [];

export default function AccountantTax() {
  return (
    <ReportWorkspace
      title="Accountant and Tax"
      icon="bi-calculator"
      subtitle="Trial balance, journals, audit trail, fixed assets and tax, in USD"
      storeKey="accountant"
      reports={REPORTS}
      lookups={LOOKUPS}
    />
  );
}
