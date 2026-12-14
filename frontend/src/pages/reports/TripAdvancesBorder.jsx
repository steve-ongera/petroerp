/**
 * Trip Advances and Border.
 * The reports for this page are listed below; the shared ReportWorkspace draws the tabs, filters, charts and tables.
 * (Keep the arrays outside the component so they stay the same between renders.)
 */
import ReportWorkspace from '../../components/ReportWorkspace';

const REPORTS = ['advances-outstanding', 'advance-reconciliation', 'advances-by-recipient', 'advance-spend-by-category', 'export-declarations', 'border-performance', 'compliance-status'];
const LOOKUPS = [];

export default function TripAdvancesBorder() {
  return (
    <ReportWorkspace
      title="Trip Advances and Border"
      icon="bi-signpost-2"
      subtitle="Cash given to drivers, customs declarations and the documents each shipment still needs, in USD"
      storeKey="advances-border"
      reports={REPORTS}
      lookups={LOOKUPS}
    />
  );
}
