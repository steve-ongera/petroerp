/**
 * Pricing and Quotations.
 * The reports for this page are listed below; the shared ReportWorkspace draws the tabs, filters, charts and tables.
 * (Keep the arrays outside the component so they stay the same between renders.)
 */
import ReportWorkspace from '../../components/ReportWorkspace';

const REPORTS = ['price-vs-market', 'margin-trend', 'supplier-price-comparison', 'sales-quotations', 'contract-vs-market'];
const LOOKUPS = ['customer', 'product', 'supplier'];

export default function PricingQuotations() {
  return (
    <ReportWorkspace
      title="Pricing and Quotations"
      icon="bi-tags"
      subtitle="What we pay, what we charge and where the market is, in USD"
      storeKey="pricing"
      reports={REPORTS}
      lookups={LOOKUPS}
    />
  );
}
