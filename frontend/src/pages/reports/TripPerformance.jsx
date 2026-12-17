/**
 * Trip Performance.
 * The reports for this page are listed below; the shared ReportWorkspace draws the tabs, filters, charts and tables.
 * (Keep the two arrays outside the component so they stay the same between renders.)
 */
import ReportWorkspace from '../../components/ReportWorkspace';

const REPORTS = ['trip-performance', 'trip-trend', 'driver-performance', 'mileage-summary', 'mileage-detail', 'mileage-by-driver', 'mileage-by-customer', 'trip-time-detail', 'shipment-profitability'];
const LOOKUPS = ['customer', 'product', 'transporter', 'driver', 'vehicle', 'shipment'];

export default function TripPerformance() {
  return (
    <ReportWorkspace
      title="Trip Performance"
      icon="bi-speedometer2"
      subtitle="Every trip, month and driver: time, shortages and profit, in USD"
      storeKey="trips"
      reports={REPORTS}
      lookups={LOOKUPS}
    />
  );
}
