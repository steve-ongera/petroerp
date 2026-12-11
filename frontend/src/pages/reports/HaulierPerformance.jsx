/**
 * Haulier Performance.
 * The reports for this page are listed below; the shared ReportWorkspace draws the tabs, filters, charts and tables.
 * (Keep the two arrays outside the component so they stay the same between renders.)
 */
import ReportWorkspace from '../../components/ReportWorkspace';

const REPORTS = ['haulier-performance', 'haulier-trips', 'transporter-profitability'];
const LOOKUPS = ['transporter', 'customer', 'product', 'shipment'];

export default function HaulierPerformance() {
  return (
    <ReportWorkspace
      title="Haulier Performance"
      icon="bi-truck"
      subtitle="How each hired haulier performs on cost, time and shortages, in USD"
      storeKey="hauliers"
      reports={REPORTS}
      lookups={LOOKUPS}
    />
  );
}
