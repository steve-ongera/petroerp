/**
 * Inventory.
 * The reports for this page are listed below; the shared ReportWorkspace draws the tabs, filters, charts and tables.
 * (Keep the arrays outside the component so they stay the same between renders.)
 */
import ReportWorkspace from '../../components/ReportWorkspace';

const REPORTS = [
  'stock-status',
  'stock-by-product',
  'stock-by-depot',
  'low-stock',
  'stock-movement-summary',
  'stock-valuation',
  'inventory-movement',
  'tank-reconciliation',
  'fuel-variance',
  'stock-by-vendor',
];
const LOOKUPS = ['product', 'supplier'];

export default function Inventory() {
  return (
    <ReportWorkspace
      title="Inventory"
      icon="bi-fuel-pump"
      subtitle="Stock held, stock value, reorder list and movements, in litres and USD"
      storeKey="inventory"
      reports={REPORTS}
      lookups={LOOKUPS}
    />
  );
}
