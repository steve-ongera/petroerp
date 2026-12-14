/**
 * Fleet Compliance and Maintenance.
 * The reports for this page are listed below; the shared ReportWorkspace draws the tabs, filters, charts and tables.
 * (Keep the arrays outside the component so they stay the same between renders.)
 */
import ReportWorkspace from '../../components/ReportWorkspace';

const REPORTS = ['fleet-compliance', 'vehicle-documents', 'maintenance-due', 'maintenance-history', 'maintenance-cost', 'fleet-overview'];
const LOOKUPS = [];

export default function FleetCompliance() {
  return (
    <ReportWorkspace
      title="Fleet Compliance and Maintenance"
      icon="bi-truck"
      subtitle="Papers that expire, maintenance that is due and what each truck costs to keep running, in USD"
      storeKey="fleet"
      reports={REPORTS}
      lookups={LOOKUPS}
    />
  );
}
