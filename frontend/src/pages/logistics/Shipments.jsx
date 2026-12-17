/**
 * Shipments list + "New shipment" form.
 *
 * List: every shipment with its money (revenue, total cost, profit), totals cards and an Excel export.
 *   - GET /shipments/                     (server-side pagination)
 *   - GET /shipments/financial-summary/   (money of every filtered shipment; ?export=xlsx downloads it)
 *
 * New shipment: numbered sections (1 Shipment information, 2 Dispatch location, 3 Delivery location, 4 Fuel,
 * 5 Fleet and driver; "Export details" appears only for exports and the numbers follow on).
 * "Create shipment" stays disabled until every required field is filled in and valid. The footer says how many
 * items are left and names the next one (click it to jump there). A section's number turns green when complete.
 *
 * As few entries as possible:
 *   - not asked: shipment number, shipment date, priority, remarks, delivery address / county, compartments,
 *     documents (attach them on the shipment page). The server numbers the shipment and sets priority Normal.
 *   - from the sales order: customer, product, quantity still to ship, selling price, currency, destination,
 *     expected delivery date (when the order has a required date)
 *   - from the purchase order: supplier, purchase price, dispatch location, depot, dispatch date, product
 *   - dispatch date defaults to today; source tank is picked automatically; own truck brings its trailer and last
 *     driver; hired truck brings its transporter
 *
 * The sales order carries its purchase order. Choosing the sales order here also fills the purchase order, the
 * supplier, the purchase price and the dispatch location, and sets "Straight from supplier to customer".
 * (Choose "From our tank" to ship from stock instead.)
 *
 * Hired truck: the form also asks for the hire charge (taken from the transport fee already entered on the purchase
 * order when the supplier loads straight to the customer, otherwise from the transporter's rate for the route) and the trip costs we pay for the truck (trip fuel, mileage, maintenance and repair, other, and any other
 * category). They come off the hire charge, and the form shows what we will pay the haulier. The server makes the
 * transport booking from them, so there is no separate booking step.
 *
 * A shipment can be linked to its purchase order: the supplier, currency, purchase price and depot are filled in,
 * and the landed cost per litre (product + customs + transport + road use) is shown before saving.
 *
 * Fuel source: "From our tank", or "Straight from supplier to customer" (supply_source DIRECT). A direct shipment
 * needs the purchase order and never touches our tanks; the server records the goods receipt when it is dispatched.
 * The page can be opened prefilled:  ?new=1&supply=DIRECT&po=<purchase order id>
 *
 * - CRUD /shipments/  (header + one line, atomically)
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth, useApp } from '../../context/AppContext';
import api, { errorMessage, fieldErrors } from '../../services/api';
import { useTankAvailability, eligibleTanks, tankLabel, litres as tankLitres } from '../../components/TankSource';
import Modal from '../../components/Modal';
import Field from '../../components/Field';
import TableSkeleton from '../../components/TableSkeleton';
import { getJourney } from '../../components/TripJourney';

const DASH = '\u2014';
const STATUSES = [
  'DRAFT', 'AWAITING_APPROVAL', 'APPROVED', 'AWAITING_LOADING', 'LOADING', 'LOADED',
  'DISPATCHED', 'IN_TRANSIT', 'AT_BORDER', 'UNDER_CUSTOMS', 'CLEARED', 'ARRIVED',
  'DELIVERED', 'RECONCILIATION_PENDING', 'CLOSED', 'CANCELLED',
];
const TYPES = [
  ['CUSTOMER_DELIVERY', 'Customer delivery'],
  ['DEPOT_TRANSFER', 'Depot transfer'],
  ['EXPORT', 'Export'],
];
const PRIORITIES = ['NORMAL', 'HIGH', 'URGENT'];
const OWNERSHIP = ['OWNED', 'HIRED'];
const PAGE_SIZE = 25;
// Shipments in these statuses no longer count as "on the way" against a sales order.
const FINISHED = ['DELIVERED', 'RECONCILIATION_PENDING', 'CLOSED', 'CANCELLED'];
// Statuses in which the truck and the driver are busy (same list the server uses at loading / dispatch).
const ACTIVE = ['LOADING', 'LOADED', 'DISPATCHED', 'IN_TRANSIT', 'AT_BORDER', 'UNDER_CUSTOMS', 'CLEARED', 'ARRIVED'];
// Purchase orders a shipment can draw stock from.
const PO_USABLE = ['APPROVED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'INVOICED'];
// Direct supply: only an order that still has litres to collect.
const PO_DIRECT = ['APPROVED', 'PARTIALLY_RECEIVED'];
// A direct shipment in one of these has reserved litres on its order but has not been dispatched yet.
const NOT_DISPATCHED = ['DRAFT', 'AWAITING_APPROVAL', 'APPROVED', 'AWAITING_LOADING', 'LOADING', 'LOADED'];

const NO_DATA = {
  orders: [], shipments: [], customers: [], suppliers: [], products: [], currencies: [],
  depots: [], tanks: [], vehicles: [], trailers: [], drivers: [], transporters: [], hiredTrucks: [],
  crossings: [], purchaseOrders: [], bankAccounts: [],
};
const emptyForm = () => ({
  shipment_type: 'CUSTOMER_DELIVERY', supply_source: 'TANK',
  sales_order: '', customer: '', supplier: '', purchase_order: '', currency: '',
  product: '', quantity: '', purchase_price: '', selling_price: '',
  depot: '', loading_tank: '', origin: '', destination: '',
  planned_dispatch_date: todayISO(), expected_delivery: '', destination_country: '', consignee: '', border_crossing: '',
  truck_ownership: 'OWNED', vehicle: '', trailer: '', driver: '', transporter: '', hired_truck: '',
  hire_charge: '', hire_currency: '', trip_cost_account: '',
});

const label = (s) => (s || '').replace(/_/g, ' ');
/** Today in the user's own time zone. */
const todayISO = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
const fmtLitres = (n) => Number(n || 0).toLocaleString(undefined, { maximumFractionDigits: 3 });
const fmtMoney = (n, c = '') => {
  const x = Number(n);
  if (n == null || n === '' || Number.isNaN(x)) return DASH;
  return `${c ? `${c} ` : ''}${x.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const statusPill = (s) => {
  if (s === 'DRAFT' || s === 'CLOSED') return 'status-pill--neutral';
  if (['AWAITING_APPROVAL', 'AWAITING_LOADING', 'LOADING', 'IN_TRANSIT', 'AT_BORDER', 'UNDER_CUSTOMS', 'RECONCILIATION_PENDING'].includes(s)) return 'status-pill--warning';
  if (['APPROVED', 'LOADED', 'DISPATCHED', 'CLEARED', 'ARRIVED', 'DELIVERED'].includes(s)) return 'status-pill--success';
  if (s === 'CANCELLED') return 'status-pill--danger';
  return 'status-pill--neutral';
};
const priorityPill = (p) => (p === 'URGENT' ? 'status-pill--danger' : p === 'HIGH' ? 'status-pill--warning' : 'status-pill--neutral');

export default function Shipments() {
  const { can, user } = useAuth();
  const { companyParams, activeCompanyObj, notify } = useApp();
  const navigate = useNavigate();
  const [pdfBusy, setPdfBusy] = useState(false);
  const [rows, setRows] = useState([]);
  const [count, setCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [ownership, setOwnership] = useState('');
  const [type, setType] = useState('');
  const [priority, setPriority] = useState('');
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const [preset, setPreset] = useState(null);       // from ?new=1&supply=DIRECT&po=
  const [params, setParams] = useSearchParams();
  useEffect(() => {
    if (params.get('new') !== '1') return;
    setPreset({ supply: params.get('supply') === 'DIRECT' ? 'DIRECT' : 'TANK', po: params.get('po') || '' });
    setCreating(true);
    setParams({}, { replace: true });
  }, [params, setParams]);
  const [fin, setFin] = useState({ rows: {}, totals: [] });

  const filterParams = useCallback(() => ({
    ...companyParams(),
    ...(search ? { search } : {}),
    ...(status ? { status } : {}),
    ...(ownership ? { truck_ownership: ownership } : {}),
    ...(type ? { shipment_type: type } : {}),
    ...(priority ? { priority } : {}),
  }), [companyParams, search, status, ownership, type, priority]);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const res = await api.shipments.list({ ...filterParams(), ordering: '-id', page });
      setRows(res?.results || res || []);
      setCount(res?.count ?? (res?.results || res || []).length);
    } catch (err) { setError(errorMessage(err)); }
    finally { setLoading(false); }
  }, [filterParams, page]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { setPage(1); }, [search, status, ownership, type, priority]);

  // Money of every filtered shipment (revenue, total cost, profit). Calculated by the server.
  useEffect(() => {
    let alive = true;
    api.shipments.financialSummary(filterParams())
      .then((r) => {
        if (!alive) return;
        setFin({ rows: Object.fromEntries((r.rows || []).map((x) => [x.id, x])), totals: r.totals || [] });
      })
      .catch(() => { if (alive) setFin({ rows: {}, totals: [] }); });
    return () => { alive = false; };
  }, [filterParams, rows]);

  const downloadExcel = async () => {
    try { await api.shipments.exportFinancialSummary(filterParams()); }
    catch (err) { notify(errorMessage(err), 'error'); }
  };

  // Every shipment of the current filter (not just this page) as a PDF with the company logo and a QR code.
  const downloadPdf = async () => {
    setPdfBusy(true);
    try {
      const [{ buildShipmentListPdf }, all, money] = await Promise.all([
        import('../../utils/shipmentListPdf'),
        api.shipments.listAll({ ...filterParams(), ordering: '-id' }),
        api.shipments.financialSummary(filterParams()).catch(() => ({ rows: [], totals: [] })),
      ]);
      const role = user?.role_name || user?.role || '';
      const who = [user?.name || user?.username, role && `(${role})`].filter(Boolean).join(' ');
      const filters = [search && `search "${search}"`, status && label(status), ownership && label(ownership), type && typeLabel(type),
        priority && label(priority)].filter(Boolean).join(', ');
      const { doc, number } = await buildShipmentListPdf({
        shipments: all, company: activeCompanyObj || {}, filters,
        fin: { rows: Object.fromEntries((money.rows || []).map((x) => [x.id, x])), totals: money.totals || [] },
      }, { generatedBy: who });
      doc.save(`Shipments_${number}.pdf`);
    } catch (err) {
      console.error('Shipment list PDF error:', err);
      notify('Failed to generate the PDF.', 'error');
    } finally { setPdfBusy(false); }
  };

  const hasActiveFilters = !!(search || status || ownership || type || priority);
  const clearFilters = () => { setSearch(''); setStatus(''); setOwnership(''); setType(''); setPriority(''); };
  const typeLabel = (t) => (TYPES.find(([v]) => v === t) || [t, label(t)])[1];

  return (
    <div>
      {/* ---------- Page header ---------- */}
      <div className="page-header">
        <div className="page-header__lead">

          <div className="page-header__text">
            <h1 className="page-title">Shipments</h1>
            <p className="page-subtitle">
              Orders, dispatch, trip budgets, delivery and costing{activeCompanyObj ? ` \u00b7 ${activeCompanyObj.name}` : ''}
            </p>
          </div>
        </div>
        <div className="page-header__actions">
          <button className="btn btn-secondary" onClick={downloadExcel}>
            <i className="bi bi-file-earmark-excel"></i>
            Excel
          </button>
          <button className="btn btn-secondary" onClick={downloadPdf} disabled={pdfBusy}>
            <i className="bi bi-file-earmark-pdf"></i>
            {pdfBusy ? 'Preparing...' : 'PDF'}
          </button>
          {can('shipments.edit') && (
            <button className="btn btn-primary" onClick={() => setCreating(true)}>
              <i className="bi bi-plus-lg"></i>
              New shipment
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="alert alert-danger" role="alert">
          <span style={{ flex: 1 }}>{error}</span>
          <button type="button" className="btn btn-sm btn-outline-danger" onClick={load}>Try again</button>
        </div>
      )}

      {/* ---------- Money totals of the filtered shipments ---------- */}
      {fin.totals.length > 0 && (
        <section className="page-card">
          <div style={{ display: 'flex', gap: '2rem', flexWrap: 'wrap', padding: '1rem 1.25rem' }}>
            {fin.totals.map((t) => (
              <div key={t.currency} style={{ display: 'flex', gap: '2rem', flexWrap: 'wrap' }}>
                <div><div className="text-muted-soft">Revenue ({t.currency})</div><strong>{fmtMoney(t.revenue)}</strong></div>
                <div><div className="text-muted-soft">Total cost ({t.currency})</div><strong>{fmtMoney(t.cost)}</strong></div>
                <div>
                  <div className="text-muted-soft">Profit ({t.currency})</div>
                  <strong style={Number(t.profit) < 0 ? { color: '#b42318' } : undefined}>{fmtMoney(t.profit)}</strong>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* ---------- One white card: search, filters, table, pagination ---------- */}
      <section className="page-card">
        <div className="search-bar">
          <div className="search-bar__field">
            <i className="bi bi-search" aria-hidden="true"></i>
            <input
              type="text"
              className="form-control"
              placeholder="Search by reference, customer, origin or destination..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Search shipments"
            />
            {search && (
              <button type="button" className="search-bar__clear" onClick={() => setSearch('')} aria-label="Clear search">
                <i className="bi bi-x-lg"></i>
              </button>
            )}
          </div>
          <select className="form-select" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
            <option value="">All statuses</option>
            {STATUSES.map((s) => <option key={s} value={s}>{label(s)}</option>)}
          </select>
          <select className="form-select" value={type} onChange={(e) => setType(e.target.value)} aria-label="Shipment type">
            <option value="">All types</option>
            {TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
          <select className="form-select" value={priority} onChange={(e) => setPriority(e.target.value)} aria-label="Priority">
            <option value="">Any priority</option>
            {PRIORITIES.map((p) => <option key={p} value={p}>{label(p)}</option>)}
          </select>
          <select className="form-select" value={ownership} onChange={(e) => setOwnership(e.target.value)} aria-label="Ownership">
            <option value="">Any ownership</option>
            {OWNERSHIP.map((o) => <option key={o} value={o}>{o}</option>)}
          </select>
          {hasActiveFilters && (
            <button className="btn btn-secondary" onClick={clearFilters}>
              <i className="bi bi-x-lg"></i> Clear
            </button>
          )}
        </div>

        {hasActiveFilters && (
          <div className="chip-row">
            {search && (
              <span className="filter-chip">
                Search: &quot;{search}&quot;
                <button onClick={() => setSearch('')}><i className="bi bi-x"></i></button>
              </span>
            )}
            {status && (
              <span className="filter-chip">
                Status: {label(status)}
                <button onClick={() => setStatus('')}><i className="bi bi-x"></i></button>
              </span>
            )}
            {type && (
              <span className="filter-chip">
                Type: {typeLabel(type)}
                <button onClick={() => setType('')}><i className="bi bi-x"></i></button>
              </span>
            )}
            {priority && (
              <span className="filter-chip">
                Priority: {label(priority)}
                <button onClick={() => setPriority('')}><i className="bi bi-x"></i></button>
              </span>
            )}
            {ownership && (
              <span className="filter-chip">
                Ownership: {ownership}
                <button onClick={() => setOwnership('')}><i className="bi bi-x"></i></button>
              </span>
            )}
          </div>
        )}

        <div className="table-wrap__header" style={{ borderTop: '1px solid var(--border-color)' }}>
          <span className="panel-title">
            <i className="bi bi-list-ul text-brand"></i>
            Shipment List
          </span>
          <span className="chart-card__subtitle">
            {count} shipment{count !== 1 ? 's' : ''}
          </span>
        </div>

        {loading ? (
          <TableSkeleton rows={8} columns={12} />
        ) : rows.length === 0 ? (
          <div className="empty-state">
            <i className="bi bi-box-seam"></i>
            <h6>{hasActiveFilters ? 'No shipments match your search' : 'No shipments yet'}</h6>
            <p className="text-muted-soft">
              {hasActiveFilters ? 'Try adjusting your search or filters' : "Click 'New shipment' to add the first one"}
            </p>
          </div>
        ) : (
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr>
                    <th>Reference</th>
                    <th>Dispatch</th>
                    <th>Customer / Supplier</th>
                    <th>Product</th>
                    <th className="text-right">Qty (L)</th>
                    <th className="text-right">Revenue</th>
                    <th className="text-right">Total cost</th>
                    <th className="text-right">Profit</th>
                    <th>Route</th>
                    <th>Type</th>
                    <th>Ownership</th>
                    <th>Status</th>
                    <th className="text-center" style={{ width: '6rem' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((s) => {
                    const m = fin.rows[s.id];
                    return (
                      <tr key={s.id}>
                        <td className="cell-mono fw-600">
                          <Link to={`/logistics/shipments/${s.id}`} className="text-brand">{s.reference}</Link>
                        </td>
                        <td>{s.planned_dispatch_date || s.loading_date || DASH}</td>
                        <td className="cell-name">
                          {s.customer_label || s.supplier_label || DASH}
                          {(s.customer || s.supplier) && (
                            <div className="text-muted-soft" style={{ fontSize: '0.75rem' }}>
                              {s.customer ? 'Customer' : 'Supplier'}
                            </div>
                          )}
                        </td>
                        <td>{s.product_label || s.product}</td>
                        <td className="cell-num">{Number(s.quantity || 0).toLocaleString()}</td>
                        <td className="cell-num">{m ? fmtMoney(m.revenue, m.currency) : DASH}</td>
                        <td className="cell-num">
                          {m ? fmtMoney(m.total_cost, m.currency) : DASH}
                          {m && m.pending_po_costs > 0 && (
                            <div className="text-muted-soft" style={{ fontSize: '0.75rem' }}>
                              {m.pending_po_costs} estimate{m.pending_po_costs !== 1 ? 's' : ''} not posted
                            </div>
                          )}
                        </td>
                        <td className="cell-num" style={m && Number(m.profit) < 0 ? { color: '#b42318' } : undefined}>
                          {m ? fmtMoney(m.profit, m.currency) : DASH}
                          {m && <div className="text-muted-soft" style={{ fontSize: '0.75rem' }}>{Number(m.margin_pct).toFixed(1)}%</div>}
                        </td>
                        <td>
                          {s.origin || DASH} <i className="bi bi-arrow-right"></i> {s.destination || DASH}
                          {s.destination_county && (
                            <div className="text-muted-soft" style={{ fontSize: '0.75rem' }}>{s.destination_county}</div>
                          )}
                        </td>
                        <td>
                          <span className="badge badge-neutral">{typeLabel(s.shipment_type)}</span>
                          {s.supply_source === 'DIRECT' && (
                            <div className="text-muted-soft" style={{ fontSize: '0.75rem' }}>Straight from supplier</div>
                          )}
                          {s.priority && s.priority !== 'NORMAL' && (
                            <div><span className={`status-pill ${priorityPill(s.priority)}`}>{label(s.priority)}</span></div>
                          )}
                        </td>
                        <td><span className="badge badge-neutral">{s.truck_ownership || DASH}</span></td>
                        <td>
                          <span className={`status-pill ${statusPill(s.status)}`}>{label(s.status)}</span>
                        </td>
                        <td>
                          <div className="row-actions">
                            <Link to={`/logistics/shipments/${s.id}`} className="btn btn-icon" title="Open" aria-label="Open">
                              <i className="bi bi-arrow-right"></i>
                            </Link>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {!loading && rows.length > 0 && <ServerPagination page={page} count={count} onChange={setPage} />}
      </section>

      {creating && can('shipments.edit') && (
        <NewShipmentModal
          preset={preset}
          onClose={() => { setCreating(false); setPreset(null); }}
          onDone={(sh) => {
            setCreating(false); setPreset(null);
            notify(`Shipment ${sh.reference} created.`, 'success');
            navigate(`/logistics/shipments/${sh.id}`);
          }}
        />
      )}
    </div>
  );
}

/* ================================================================================================
 * New shipment form (one page, numbered sections, as few entries as possible)
 * ============================================================================================== */

/**
 * One cell of the form grid. `w` is the number of columns it takes out of 6:
 *   2 = a third of the row (short fields: dates, selects, numbers)
 *   3 = half of the row   (names, longer selects)
 * Declared outside the modal so inputs keep focus while typing.
 */
function Col({ w = 2, children }) {
  return <div className={`sf-col sf-w${w}`}>{children}</div>;
}

/** Section heading with its number; the number turns green when nothing required is left in it. */
function SectionTitle({ id, n, done, children }) {
  return (
    <h6 className="modal-section-title" id={`sf-sec-${id}`}>
      <span className={`sf-num${done ? ' is-done' : ''}`} title={done ? `Section ${n} is complete` : `Section ${n}`}>
        {n}
      </span>
      {children}
    </h6>
  );
}

const FORM_CSS = `
  .modal-dialog:has(#shipmentForm), .modal__dialog:has(#shipmentForm),
  .modal-box:has(#shipmentForm), .modal-panel:has(#shipmentForm) { width: min(1000px, 95vw); max-width: min(1000px, 95vw); }
  .modal-body:has(#shipmentForm), .modal__body:has(#shipmentForm) { max-height: 75vh; overflow-y: auto; }

  /* Six-column grid: 2 + 2 + 2 or 3 + 3 */
  #shipmentForm .sf-grid {
    display: grid;
    grid-template-columns: repeat(6, minmax(0, 1fr));
    gap: 1rem 1.25rem;
    align-items: start;
  }
  #shipmentForm .sf-col { min-width: 0; }
  #shipmentForm .sf-col > * { margin-bottom: 0; }
  #shipmentForm .sf-col .form-control,
  #shipmentForm .sf-col .form-select { width: 100%; }
  #shipmentForm .sf-w2 { grid-column: span 2; }
  #shipmentForm .sf-w3 { grid-column: span 3; }

  /* Section headings: clear separation between the parts of the form */
  #shipmentForm .modal-section-title {
    margin: 1.75rem 0 0.9rem;
    padding-bottom: 0.5rem;
    border-bottom: 1px solid var(--border-color, #e5e7eb);
  }
  #shipmentForm .modal-section-title:first-of-type { margin-top: 0; }
  #shipmentForm .sf-num {
    display: inline-flex; align-items: center; justify-content: center;
    width: 1.6rem; height: 1.6rem; margin-right: 0.5rem; border-radius: 50%;
    border: 1.5px solid currentColor; font-size: 0.8rem; font-weight: 700; line-height: 1;
  }
  #shipmentForm .sf-num.is-done { background: #198754; border-color: #198754; color: #fff; }

  @media (max-width: 991.98px) {
    #shipmentForm .sf-w2 { grid-column: span 3; }
  }
  @media (max-width: 575.98px) {
    #shipmentForm .sf-w2, #shipmentForm .sf-w3 { grid-column: span 6; }
  }
`;

const depotLabel = (d) => (d ? `${d.name}${d.location ? `, ${d.location}` : ''}` : '');

function NewShipmentModal({ preset, onClose, onDone }) {
  const { user } = useAuth();
  const { companyParams } = useApp();
  const companies = user?.companies || [];
  const [company, setCompany] = useState(() => String(companyParams().company || (companies.length === 1 ? companies[0].id : '')));
  const [data, setData] = useState(NO_DATA);
  const [loadingData, setLoadingData] = useState(false);
  const [form, setForm] = useState(() => ({ ...emptyForm(), supply_source: preset?.supply || 'TANK' }));
  const [presetPO, setPresetPO] = useState(preset?.po || '');     // applied once the lists have loaded
  const [assignLater, setAssignLater] = useState(false);
  const [cats, setCats] = useState({ standard: [], others: [] });   // trip cost categories
  const [costs, setCosts] = useState({});                            // standard category id -> amount
  const [moreCosts, setMoreCosts] = useState([]);                    // [{ category, amount, description }]
  const hireTouched = useRef(false);                                 // once typed, the transporter's rate no longer overwrites it
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldErr, setFieldErr] = useState({});
  const errorRef = useRef(null);
  const dateTouched = useRef(false);     // once the user picks a dispatch date, the purchase order no longer changes it

  const set = (k) => (e) => { const v = e.target.value; setForm((f) => ({ ...f, [k]: v })); };

  // The form can be longer than the screen, so bring an error into view when it appears.
  useEffect(() => {
    if (error && errorRef.current) errorRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [error]);

  // Everything in the dropdowns belongs to the chosen legal entity.
  useEffect(() => {
    setData(NO_DATA);
    if (!company) return undefined;
    let alive = true;
    setLoadingData(true); setError('');
    const q = { company };
    const sources = {
      orders: api.salesOrders.listAll(q),
      shipments: api.shipments.listAll(q),
      customers: api.customers.listAll(q),
      products: api.products.listAll(),
      currencies: api.currencies.listAll(),
      depots: api.depots.listAll(q),
      vehicles: api.vehicles.listAll(q),
      trailers: api.trailers.listAll(q),
      drivers: api.drivers.listAll(q),
      transporters: api.transporters.listAll(q),
      hiredTrucks: api.transporterVehicles.listAll({ ...q, kind: 'TRUCK' }),
      crossings: api.borderCrossings.listAll(),
      purchaseOrders: api.purchaseOrders.listAll(q),
      bankAccounts: api.bankAccounts.listAll(q),
    };
    const keys = Object.keys(sources);
    Promise.allSettled(Object.values(sources)).then((results) => {
      if (!alive) return;
      const next = { ...NO_DATA };
      const failed = [];
      results.forEach((r, i) => {
        if (r.status === 'fulfilled') next[keys[i]] = r.value;
        else failed.push(`${keys[i]}: ${errorMessage(r.reason)}`);
      });
      setData(next);
      if (failed.length) setError(`Some lists did not load. ${failed.join(' | ')}`);
      setLoadingData(false);
    });
    return () => { alive = false; };
  }, [company]);

  // Opened from a purchase order: choose its company first, then fill in from the order.
  useEffect(() => {
    if (!preset?.po) return;
    api.purchaseOrders.get(preset.po)
      .then((p) => setCompany(String(p.company)))
      .catch((err) => { setPresetPO(''); setError(errorMessage(err)); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const changeCompany = (e) => {
    setCompany(e.target.value); setForm(emptyForm()); dateTouched.current = false;
    setError(''); setFieldErr({});
  };

  // The trip cost categories (only needed for a hired truck).
  useEffect(() => {
    if (form.truck_ownership !== 'HIRED' || cats.standard.length) return;
    api.shipments.tripCostCategories().then(setCats).catch(() => {});
  }, [form.truck_ownership, cats.standard.length]);

  /* ---------- derived values ---------- */
  const companyObj = companies.find((c) => String(c.id) === String(company));
  const ccy = form.currency || companyObj?.currency || '';
  const isExport = form.shipment_type === 'EXPORT';
  const isTransfer = form.shipment_type === 'DEPOT_TRANSFER';
  const direct = form.supply_source === 'DIRECT';
  const owned = form.truck_ownership === 'OWNED';
  const openOrders = data.orders.filter((o) => ['APPROVED', 'IN_FULFILMENT'].includes(o.status));
  const order = data.orders.find((o) => String(o.id) === String(form.sales_order));
  const orderLine = order?.lines?.find((l) => String(l.product) === String(form.product));
  const openPOs = data.purchaseOrders.filter((p) => (direct ? PO_DIRECT : PO_USABLE).includes(p.status));
  const purchaseOrder = data.purchaseOrders.find((p) => String(p.id) === String(form.purchase_order));
  const poProductLines = (purchaseOrder?.lines || []).filter((l) => String(l.product) === String(form.product));
  /** Litres of this product still to collect on the order, less direct shipments not yet dispatched. */
  const poOpen = !direct || !purchaseOrder || !form.product ? null : Math.max(0,
    poProductLines.reduce((t, l) => t + Number(l.quantity || 0) - Number(l.received_quantity || 0), 0)
    - data.shipments
      .filter((s) => s.supply_source === 'DIRECT' && String(s.purchase_order) === String(purchaseOrder.id)
        && String(s.product) === String(form.product) && NOT_DISPATCHED.includes(s.status))
      .reduce((t, s) => t + Number(s.quantity || 0), 0));
  const landed = purchaseOrder?.landed_cost;
  const onDate = form.planned_dispatch_date || todayISO();

  /** Litres of an order line not yet delivered and not already on another unfinished shipment. */
  const litresLeft = (o, line) => {
    const onTheWay = data.shipments
      .filter((s) => String(s.sales_order) === String(o.id) && String(s.product) === String(line.product) && !FINISHED.includes(s.status))
      .reduce((t, s) => t + Number(s.quantity || 0), 0);
    return Math.max(Number(line.quantity || 0) - Number(line.delivered_quantity || 0) - onTheWay, 0);
  };
  const left = order && orderLine ? litresLeft(order, orderLine) : null;

  const total = Math.round(Number(form.quantity || 0) * 1000) / 1000;
  const salesValue = total * Number(form.selling_price || 0);

  // Source tank: the one chosen, otherwise the tank with the most free stock that can hold the whole quantity.
  const stock = useTankAvailability(company);
  const tanksFor = (need) => eligibleTanks(stock.rows, {
    product: form.product, depot: form.depot, need, taken: () => 0,
  });
  const fitting = !direct && form.depot && form.product && total > 0 && !stock.loading ? tanksFor(total) : [];
  const autoTank = [...fitting].sort((a, b) => Number(b.left) - Number(a.left))[0];
  const tank = direct ? '' : (form.loading_tank || (autoTank ? String(autoTank.tank) : ''));
  const chosenTankShort = !!form.loading_tank && total > 0 && !stock.loading
    && !tanksFor(total).some((r) => String(r.tank) === String(form.loading_tank));

  const busyVehicles = new Set(data.shipments.filter((s) => ACTIVE.includes(s.status) && s.vehicle).map((s) => String(s.vehicle)));
  const busyDrivers = new Set(data.shipments.filter((s) => ACTIVE.includes(s.status) && s.driver).map((s) => String(s.driver)));
  const vehicleProblems = (v) => {
    const out = [];
    if (['MAINTENANCE', 'INACTIVE'].includes(v.status)) out.push(`status ${label(v.status).toLowerCase()}`);
    if (v.insurance_expiry && v.insurance_expiry < onDate) out.push('insurance expired');
    if (v.inspection_expiry && v.inspection_expiry < onDate) out.push('inspection expired');
    if (busyVehicles.has(String(v.id))) out.push('on another active shipment');
    return out;
  };
  const driverProblems = (d) => {
    const out = [];
    if (d.employment_status !== 'ACTIVE') out.push(`status ${label(d.employment_status).toLowerCase()}`);
    if (d.licence_expiry && d.licence_expiry < onDate) out.push('licence expired');
    if (busyDrivers.has(String(d.id))) out.push('on another active shipment');
    return out;
  };

  const vehicle = data.vehicles.find((v) => String(v.id) === String(form.vehicle));
  const driver = data.drivers.find((d) => String(d.id) === String(form.driver));
  const hiredTruck = data.hiredTrucks.find((t) => String(t.id) === String(form.hired_truck));
  const truckChoices = data.hiredTrucks.filter((t) => !form.transporter || String(t.transporter) === String(form.transporter));
  const transporterObj = data.transporters.find((t) => String(t.id) === String(form.transporter));
  const hireCcy = form.hire_currency || transporterObj?.currency || ccy;
  const hire = Number(form.hire_charge) || 0;
  const costRows = [
    ...cats.standard.map((c) => ({ category: String(c.id), amount: Number(costs[c.id]) || 0, description: '' })),
    ...moreCosts.map((c) => ({ category: c.category, amount: Number(c.amount) || 0, description: c.description })),
  ];
  const costTotal = costRows.reduce((t, c) => t + c.amount, 0);
  const toPayHaulier = hire - costTotal;
  // the account the trip costs are paid from must be in the hire currency
  const payAccounts = (data.bankAccounts || []).filter((a) => a.is_active !== false && String(a.currency) === String(hireCcy));
  const capacity = Number((owned ? vehicle?.tank_capacity : hiredTruck?.capacity) || 0);
  const overCapacity = capacity > 0 && total > capacity;

  /* ---------- handlers that fill dependent fields ---------- */
  const applyOrderLine = (o, line) => {
    const lt = litresLeft(o, line);
    setForm((f) => ({
      ...f,
      sales_order: String(o.id),
      customer: String(o.customer),
      currency: o.currency || '',
      destination: o.delivery_location || f.destination,
      expected_delivery: o.required_date && o.required_date >= f.planned_dispatch_date ? o.required_date : f.expected_delivery,
      product: String(line.product),
      selling_price: line.unit_price || '',
      quantity: lt ? String(lt) : '',
    }));
  };
  const pickOrder = (id) => {
    const o = data.orders.find((x) => String(x.id) === String(id));
    if (!o) { setForm((f) => ({ ...f, sales_order: '', selling_price: '' })); return; }
    const line = (o.lines || []).find((l) => litresLeft(o, l) > 0) || o.lines?.[0];
    if (line) applyOrderLine(o, line);
    else setForm((f) => ({ ...f, sales_order: String(o.id), customer: String(o.customer) }));
    // The order already knows its purchase order: take it (straight from supplier to customer).
    const po = o.purchase_order && data.purchaseOrders.find((p) => String(p.id) === String(o.purchase_order));
    if (po && !isTransfer && PO_USABLE.includes(po.status)) {
      fillFromPO(po, { asDirect: true, productId: line ? String(line.product) : form.product, switchToDirect: true });
    }
  };
  /**
   * Fill supplier, currency, price, quantity, depot, route and date from a purchase order.
   * `asDirect` and `productId` are passed in because the form state may not have updated yet.
   */
  const fillFromPO = (po, { asDirect = direct, productId = form.product, switchToDirect = false } = {}) => {
    const line = (po.lines || []).find((l) => !productId || String(l.product) === String(productId)) || po.lines?.[0];
    const depot = data.depots.find((d) => String(d.id) === String(po.loading_depot));
    const toCollect = line ? Number(line.quantity || 0) - Number(line.received_quantity || 0) : 0;
    setForm((f) => ({
      ...f,
      ...(switchToDirect ? { supply_source: 'DIRECT', loading_tank: '' } : {}),
      purchase_order: String(po.id),
      supplier: String(po.supplier),
      currency: f.sales_order ? f.currency : (po.currency || f.currency),
      product: f.product || (line ? String(line.product) : ''),
      purchase_price: line ? String(line.unit_price) : f.purchase_price,
      quantity: f.quantity || (asDirect && toCollect > 0 ? String(toCollect) : ''),
      depot: asDirect ? (po.loading_depot ? String(po.loading_depot) : '') : (f.depot || (po.loading_depot ? String(po.loading_depot) : '')),
      origin: asDirect
        ? (po.collection_location || depotLabel(depot) || po.supplier_label || '').slice(0, 120)
        : (f.origin || depotLabel(depot)),
      destination: f.destination || po.delivery_location || '',
      planned_dispatch_date: dateTouched.current ? f.planned_dispatch_date : (po.expected_loading_date || f.planned_dispatch_date),
    }));
  };
  /** Picking the purchase order fills supplier, currency, price, quantity, depot, route and date from it. */
  const pickPO = (id) => {
    const po = data.purchaseOrders.find((x) => String(x.id) === String(id));
    if (!po) { setForm((f) => ({ ...f, purchase_order: '', supplier: '', purchase_price: '' })); return; }
    fillFromPO(po);
  };
  // Apply the purchase order passed in the link, then the sales order of the trip being followed.
  useEffect(() => {
    if (!presetPO || loadingData) return;
    if (!data.purchaseOrders.some((p) => String(p.id) === String(presetPO))) return;
    pickPO(presetPO);
    const trip = getJourney();
    if (String(trip.po) === String(presetPO) && trip.so && openOrders.some((o) => String(o.id) === String(trip.so))) pickOrder(trip.so);
    setPresetPO('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presetPO, loadingData, data.purchaseOrders]);

  // Direct supply: the purchase price always follows the order line of the chosen product.
  const poPrice = direct ? poProductLines[0]?.unit_price : undefined;
  useEffect(() => {
    if (poPrice !== undefined) setForm((f) => ({ ...f, purchase_price: String(poPrice) }));
  }, [poPrice]);

  const pickSupply = (value) => {
    setForm((f) => ({
      ...f, supply_source: value, loading_tank: '', depot: '', origin: '',
      purchase_order: '', supplier: '', purchase_price: '',
    }));
    setError('');
    const po = value === 'DIRECT' && order?.purchase_order && data.purchaseOrders.find((p) => String(p.id) === String(order.purchase_order));
    if (po) fillFromPO(po, { asDirect: true, productId: form.product });
  };
  const pickType = (e) => {
    const v = e.target.value;
    if (v === 'DEPOT_TRANSFER' && direct) pickSupply('TANK');
    setForm((f) => ({ ...f, shipment_type: v }));
  };
  const pickProduct = (id) => {
    const line = order?.lines?.find((l) => String(l.product) === String(id));
    if (line) { applyOrderLine(order, line); return; }
    setForm((f) => ({ ...f, product: id, loading_tank: '' }));
  };
  const pickDepot = (id) => {
    const d = data.depots.find((x) => String(x.id) === String(id));
    setForm((f) => ({ ...f, depot: id, loading_tank: '', origin: depotLabel(d) }));
  };
  // Only one depot: choose it without asking.
  useEffect(() => {
    if (!direct && !form.depot && data.depots.length === 1) pickDepot(String(data.depots[0].id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [direct, form.depot, data.depots]);

  /** Own truck: bring its trailer, and the driver who last drove it (if free and licensed). */
  const pickVehicle = (id) => {
    const v = data.vehicles.find((x) => String(x.id) === String(id));
    const last = data.shipments
      .filter((s) => String(s.vehicle) === String(id) && s.driver)
      .sort((a, b) => b.id - a.id)[0];
    const usual = last && data.drivers.find((d) => String(d.id) === String(last.driver));
    setForm((f) => ({
      ...f,
      vehicle: id,
      trailer: v?.trailer ? String(v.trailer) : '',
      driver: usual && !driverProblems(usual).length ? String(usual.id) : '',
    }));
  };
  /** Hired truck: picking the truck also fills the transporter (its driver comes with it). */
  const pickHiredTruck = (id) => {
    const t = data.hiredTrucks.find((x) => String(x.id) === String(id));
    setForm((f) => ({ ...f, hired_truck: id, transporter: t ? String(t.transporter) : f.transporter }));
  };

  // The transport fee already entered on the purchase order is the hire charge of the trip (a straight supplier-to-customer
  // shipment, our share of the order by litres, the same share the server uses), so it is not typed a second time.
  const poHire = (() => {
    if (owned || assignLater || !direct || !purchaseOrder || !(total > 0)) return null;
    const rows = (purchaseOrder.costs || []).filter((c) => c.category === 'TRANSPORT' && Number(c.amount) > 0);
    const poLitres = Number(landed?.litres) || 0;
    if (!rows.length || !(poLitres > 0)) return null;
    const cur = String(rows[0].currency || purchaseOrder.currency || ccy || '');
    if (!rows.every((c) => String(c.currency || purchaseOrder.currency || ccy || '') === cur)) return null;   // several currencies: type it
    const fee = rows.reduce((s, c) => s + Number(c.amount), 0);
    const share = Math.min(total / poLitres, 1);
    return { po: purchaseOrder.reference, id: purchaseOrder.id, fee, litres: poLitres, share, currency: cur,
             charge: String(Math.round(fee * share * 100) / 100) };
  })();
  const poHireKey = poHire ? `${poHire.id}|${poHire.charge}|${poHire.currency}` : '';
  useEffect(() => {
    if (!poHire || hireTouched.current) return;
    setForm((f) => (String(f.hire_charge) === poHire.charge && String(f.hire_currency) === poHire.currency ? f
      : { ...f, hire_charge: poHire.charge, hire_currency: poHire.currency }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [poHireKey]);
  const hireFromPO = !!poHire && String(form.hire_charge) === poHire.charge && String(hireCcy) === poHire.currency;

  // Without that, the transporter's contracted rate for this route fills the hire charge (until someone types it).
  const rateKey = `${form.transporter}|${form.origin}|${form.destination}|${form.planned_dispatch_date}`;
  useEffect(() => {
    if (owned || assignLater || poHire || !form.transporter || !form.origin || !form.destination || hireTouched.current) return undefined;
    let alive = true;
    api.transportBookings.suggestRate({
      transporter: form.transporter, origin: form.origin, destination: form.destination, date: form.planned_dispatch_date,
    }).then((r) => {
      if (!alive || hireTouched.current) return;
      const charge = r?.rate_per_trip ? Number(r.rate_per_trip) : r?.rate_per_litre ? Number(r.rate_per_litre) * total : 0;
      if (charge > 0) setForm((f) => ({ ...f, hire_charge: String(Math.round(charge * 100) / 100), hire_currency: r.currency || f.hire_currency }));
    }).catch(() => {});
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rateKey, owned, assignLater, !!poHire]);

  /* ---------- what is still missing or wrong, in the order of the form ---------- */
  const findProblems = () => {
    const out = [];
    const need = (section, bad, text) => { if (bad) out.push({ section, text }); };

    need('info', !company, 'Select the legal entity.');
    need('info', form.shipment_type === 'CUSTOMER_DELIVERY' && !form.sales_order, 'Select the approved sales order.');
    need('info', direct && !form.purchase_order, 'Select the purchase order the supplier is loading against.');

    need('dispatch', !direct && !form.depot, 'Select the origin depot.');
    need('dispatch', direct && !form.origin.trim(), 'Enter the dispatch location (where the supplier loads the truck).');

    need('delivery', !form.destination.trim(), 'Enter the destination.');
    need('delivery', !form.planned_dispatch_date, 'Enter the dispatch date.');
    need('delivery', !!form.expected_delivery && !!form.planned_dispatch_date && form.expected_delivery < form.planned_dispatch_date,
      'Expected delivery cannot be before the dispatch date.');

    need('export', isExport && !form.destination_country.trim(), 'Enter the destination country.');
    need('export', isExport && !form.consignee.trim(), 'Enter the consignee.');

    need('product', !form.product, 'Select the product.');
    need('product', direct && !!form.product && !!purchaseOrder && !poProductLines.length,
      `${purchaseOrder?.reference} does not include this product.`);
    need('product', !(total > 0), 'Enter the quantity of fuel.');
    if (total > 0 && !direct && form.product && form.depot) {
      if (stock.loading) need('product', true, 'Checking tank stock...');
      else if (stock.error) need('product', true, `Tank stock could not be checked: ${stock.error}`);
      else {
        const depotFree = tanksFor(0).reduce((t, r) => t + r.left, 0);
        need('product', total > depotFree + 0.0005,
          `This depot has only ${tankLitres(depotFree)} L free of this product, but you entered ${tankLitres(total)} L.`);
        need('dispatch', chosenTankShort, 'The source tank does not have enough free stock. Choose another or leave it on automatic.');
      }
    }
    need('product', left != null && total > left + 0.0005,
      `${fmtLitres(total)} L is more than the ${fmtLitres(left)} L still to ship on this order.`);

    if (!assignLater) {
      if (owned) {
        need('fleet', !form.vehicle, 'Select the vehicle, or tick "Assign the fleet later".');
        need('fleet', !form.driver, 'Select the driver, or tick "Assign the fleet later".');
        const vp = vehicle ? vehicleProblems(vehicle) : [];
        need('fleet', vp.length > 0, `Vehicle ${vehicle?.registration_number} cannot be assigned: ${vp.join(', ')}.`);
        const dp = driver ? driverProblems(driver) : [];
        need('fleet', dp.length > 0, `Driver ${driver?.full_name} cannot be assigned: ${dp.join(', ')}.`);
      } else {
        need('fleet', !form.hired_truck || !form.transporter, 'Select the hired truck, or tick "Assign the fleet later".');
      }
      if (!owned) {
        need('fleet', !(hire > 0), 'Enter the hire charge agreed with the transporter.');
        need('fleet', costTotal > 0 && !form.trip_cost_account, 'Choose the account the trip costs are paid from.');
        need('fleet', costTotal > hire + 0.0005, `The trip costs (${fmtMoney(costTotal)}) are more than the hire charge (${fmtMoney(hire)}).`);
        need('fleet', moreCosts.some((c) => (Number(c.amount) > 0) !== !!c.category),
          'Choose a category for each extra trip cost and enter its amount.');
      }
      need('fleet', overCapacity, `${fmtLitres(total)} L is more than the truck capacity of ${fmtLitres(capacity)} L.`);
    }
    // in the order of the sections on screen
    const order_ = ['info', 'dispatch', 'delivery', 'export', 'product', 'fleet'];
    return out.sort((a, b) => order_.indexOf(a.section) - order_.indexOf(b.section));
  };
  const problems = findProblems();
  const complete = (section) => !loadingData && !!company && !problems.some((p) => p.section === section);
  const goTo = (section) => document.getElementById(`sf-sec-${section}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });

  // section numbers follow what is on screen ("Export details" only for exports)
  const sectionKeys = ['info', 'dispatch', 'delivery', ...(isExport ? ['export'] : []), 'product', 'fleet'];
  const num = (key) => sectionKeys.indexOf(key) + 1;

  /* ---------- save ---------- */
  const submit = async () => {
    setError(''); setFieldErr({});
    if (problems.length) { setError(problems[0].text); goTo(problems[0].section); return; }
    const purchase = form.purchase_price || '0';
    const selling = form.selling_price || '0';
    // Shipment number, priority (Normal) and the dates of record are filled in by the server.
    const body = {
      company: Number(company),
      shipment_type: form.shipment_type,
      supply_source: form.supply_source,
      product: form.product,
      quantity: total.toFixed(3),
      purchase_price: purchase,
      selling_price: selling,
      truck_ownership: form.truck_ownership,
      origin: form.origin,
      destination: form.destination,
      destination_country: isExport ? form.destination_country : '',
      consignee: isExport ? form.consignee : '',
      lines: [{
        product: form.product,
        quantity: total.toFixed(3),
        purchase_price: purchase,
        selling_price: selling,
        ...(tank ? { tank } : {}),
      }],
    };
    if (tank) body.loading_tank = tank;
    // The loading date drives the exchange rate date, so it follows the planned dispatch date.
    if (form.planned_dispatch_date) { body.planned_dispatch_date = form.planned_dispatch_date; body.loading_date = form.planned_dispatch_date; }
    const optional = ['sales_order', 'customer', 'supplier', 'purchase_order', 'currency', 'depot', 'border_crossing'];
    optional.forEach((k) => { if (form[k]) body[k] = form[k]; });
    if (!assignLater) {
      (owned ? ['vehicle', 'trailer', 'driver'] : ['transporter', 'hired_truck']).forEach((k) => { if (form[k]) body[k] = form[k]; });
      if (!owned && hire > 0) {
        // the server makes the transport booking and keeps the trip costs as a plan that comes off the hire charge
        body.hire_charge = hire.toFixed(2);
        body.hire_currency = hireCcy;
        if (costTotal > 0) body.trip_cost_account = Number(form.trip_cost_account);
        body.trip_costs = costRows.filter((c) => c.amount > 0 && c.category)
          .map((c) => ({ category: Number(c.category), amount: c.amount.toFixed(2), ...(c.description ? { description: c.description } : {}) }));
      }
    }
    // a date only: "late" starts after the end of that day
    if (form.expected_delivery) body.expected_delivery = new Date(`${form.expected_delivery}T23:59:00`).toISOString();

    setBusy(true);
    try {
      const sh = await api.shipments.create(body);
      setBusy(false);
      onDone(sh);
    } catch (err) {
      setError(errorMessage(err)); setFieldErr(fieldErrors(err)); setBusy(false);
    }
  };

  const options = (rows, text) => rows.map((r) => <option key={r.id} value={r.id}>{text(r)}</option>);
  const productName = (id) => data.products.find((p) => String(p.id) === String(id))?.name || id;

  return (
    <Modal
      show
      onClose={onClose}
      title="New shipment"
      subtitle="Choose the order and most of the form fills itself"
      icon="bi-box-seam"
      size="xl"
      wide
      footer={
        <>
          <div style={{ marginRight: 'auto', minWidth: 0, flex: '1 1 220px', textAlign: 'left' }} aria-live="polite">
            {loadingData ? (
              <span className="text-muted-soft">Loading...</span>
            ) : problems.length ? (
              <button type="button" className="btn btn-sm btn-link" onClick={() => goTo(problems[0].section)}
                      style={{ padding: 0, textAlign: 'left', whiteSpace: 'normal' }} title="Go to this section">
                <strong>{problems.length} left</strong> &middot; {num(problems[0].section)}. {problems[0].text}
              </button>
            ) : (
              <span className="status-pill status-pill--success">All required fields are filled in</span>
            )}
          </div>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className="btn btn-primary" onClick={submit} disabled={busy || loadingData || problems.length > 0}
                  title={problems.length ? problems.map((p) => p.text).join('\n') : undefined}>
            <i className="bi bi-save"></i>
            {busy ? 'Creating...' : 'Create shipment'}
          </button>
        </>
      }
    >
      <style>{FORM_CSS}</style>

      <form id="shipmentForm" onSubmit={(e) => { e.preventDefault(); }}>
        {error && <div className="alert alert-danger mb-3" role="alert" ref={errorRef}>{error}</div>}

        {/* =============== SHIPMENT INFORMATION =============== */}
        <SectionTitle id="info" n={num('info')} done={complete('info')}>Shipment Information</SectionTitle>
        <div className="sf-grid">
          {companies.length > 1 && (
            <Col w={6}>
              <Field label="Legal entity" required err={fieldErr.company}>
                <select className="form-select" value={company} onChange={changeCompany} required>
                  <option value="">{DASH}</option>
                  {options(companies, (c) => `${c.code} · ${c.name}`)}
                </select>
              </Field>
            </Col>
          )}
          <Col w={3}>
            <Field label="Shipment type" required err={fieldErr.shipment_type}>
              <select className="form-select" value={form.shipment_type} onChange={pickType}>
                {TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </Field>
          </Col>
          <Col w={3}>
            <Field label="Where the fuel comes from" required err={fieldErr.supply_source}>
              <select className="form-select" value={form.supply_source} onChange={(e) => pickSupply(e.target.value)}>
                <option value="TANK">From our tank</option>
                <option value="DIRECT" disabled={isTransfer}>Straight from supplier to customer</option>
              </select>
            </Field>
          </Col>
          <Col w={3}>
            <Field label="Sales order" required={form.shipment_type === 'CUSTOMER_DELIVERY'} err={fieldErr.sales_order}>
              <select className="form-select" value={form.sales_order} onChange={(e) => pickOrder(e.target.value)} disabled={!company || loadingData}>
                <option value="">{loadingData ? 'Loading...' : `${DASH} no sales order ${DASH}`}</option>
                {options(openOrders, (o) => `${o.reference} · ${o.customer_label || o.customer}`)}
              </select>
            </Field>
          </Col>
          <Col w={3}>
            <Field label={direct ? 'Purchase order the supplier loads against' : 'Purchase order (optional)'} required={direct} err={fieldErr.purchase_order}>
              <select className="form-select" value={form.purchase_order} onChange={(e) => pickPO(e.target.value)} disabled={!company || loadingData}>
                <option value="">{DASH}</option>
                {options(openPOs, (p) => `${p.reference} · ${p.supplier_label || p.supplier}`)}
              </select>
            </Field>
          </Col>
          {/* with a sales order the customer comes from it */}
          {!order && !isTransfer && form.shipment_type !== 'CUSTOMER_DELIVERY' && (
            <Col w={3}>
              <Field label="Customer" err={fieldErr.customer}>
                <select className="form-select" value={form.customer} onChange={set('customer')}>
                  <option value="">{DASH}</option>
                  {options(data.customers, (c) => `${c.code} · ${c.name}`)}
                </select>
              </Field>
            </Col>
          )}
        </div>
        {order && !order.purchase_order && !isTransfer && (
          <div className="alert alert-warning mt-3 mb-0" role="status">
            {order.reference} has no purchase order yet. Choose one below, or add it to the sales order so it fills in by itself.
          </div>
        )}
        {(order || purchaseOrder) && (
          <div className="alert alert-info mt-3 mb-0" role="status">
            {order && (
              <div>
                Customer <strong>{order.customer_label || order.customer}</strong> from {order.reference}.{' '}
                {(order.lines || []).map((l) =>
                  `${l.product_label || productName(l.product)}: ordered ${fmtLitres(l.quantity)} L, still to ship ${fmtLitres(litresLeft(order, l))} L`).join(' | ')}
              </div>
            )}
            {purchaseOrder && (
              <div>
                Supplier <strong>{purchaseOrder.supplier_label || purchaseOrder.supplier}</strong> from {purchaseOrder.reference}
                {order && String(order.purchase_order) === String(purchaseOrder.id) ? ` (the purchase order of ${order.reference})` : ''}
                {form.purchase_price ? `, purchase price ${purchaseOrder.currency || ''} ${form.purchase_price} per litre` : ''}.
              </div>
            )}
          </div>
        )}

        {/* =============== DISPATCH =============== */}
        <SectionTitle id="dispatch" n={num('dispatch')} done={complete('dispatch')}>Dispatch location</SectionTitle>
        <div className="sf-grid">
          {direct ? (
            <Col w={6}>
              <Field label="Where the supplier loads the truck" required err={fieldErr.origin}>
                <input className="form-control" maxLength={120} placeholder="Filled in from the purchase order" value={form.origin} onChange={set('origin')} />
              </Field>
            </Col>
          ) : (
            <>
              <Col w={3}>
                <Field label="Origin depot" required err={fieldErr.depot}>
                  <select className="form-select" value={form.depot} onChange={(e) => pickDepot(e.target.value)}>
                    <option value="">{DASH}</option>
                    {options(data.depots, (d) => `${d.code} · ${d.name}`)}
                  </select>
                </Field>
              </Col>
              <Col w={3}>
                <Field label="Source tank" err={fieldErr.loading_tank}>
                  <select className="form-select" value={form.loading_tank} onChange={set('loading_tank')} disabled={!form.depot || !form.product}>
                    <option value="">
                      {!form.depot ? 'Select the depot first' : autoTank ? `Automatic: ${tankLabel(autoTank)}`
                        : total > 0 && !stock.loading ? 'Choose at loading' : 'Automatic'}
                    </option>
                    {tanksFor(total).map((r) => <option key={r.tank} value={r.tank}>{tankLabel(r)}</option>)}
                  </select>
                </Field>
              </Col>
            </>
          )}
        </div>
        {!direct && total > 0 && form.depot && form.product && !stock.loading && !tank && !problems.some((p) => p.section === 'product') && (
          <div className="alert alert-warning mt-2 mb-0" role="status">
            No single tank holds {fmtLitres(total)} L. Split it between tanks on the shipment page before loading.
          </div>
        )}

        {/* =============== DELIVERY =============== */}
        <SectionTitle id="delivery" n={num('delivery')} done={complete('delivery')}>Delivery location</SectionTitle>
        <div className="sf-grid">
          <Col w={2}>
            <Field label="Destination" required err={fieldErr.destination}>
              <input className="form-control" maxLength={160} value={form.destination} onChange={set('destination')} />
            </Field>
          </Col>
          <Col w={2}>
            <Field label="Dispatch date" required err={fieldErr.planned_dispatch_date}>
              <input type="date" className="form-control" value={form.planned_dispatch_date}
                     onChange={(e) => { dateTouched.current = true; set('planned_dispatch_date')(e); }} />
            </Field>
          </Col>
          <Col w={2}>
            <Field label="Expected delivery date" err={fieldErr.expected_delivery}>
              <input type="date" className="form-control" min={form.planned_dispatch_date || undefined}
                     value={form.expected_delivery} onChange={set('expected_delivery')} />
            </Field>
          </Col>
        </div>

        {isExport && (
          <>
            <SectionTitle id="export" n={num('export')} done={complete('export')}>Export details</SectionTitle>
            <div className="sf-grid">
              <Col w={2}>
                <Field label="Destination country" required err={fieldErr.destination_country}>
                  <input className="form-control" value={form.destination_country} onChange={set('destination_country')} />
                </Field>
              </Col>
              <Col w={2}>
                <Field label="Consignee" required err={fieldErr.consignee}>
                  <input className="form-control" value={form.consignee} onChange={set('consignee')} />
                </Field>
              </Col>
              <Col w={2}>
                <Field label="Border crossing" err={fieldErr.border_crossing}>
                  <select className="form-select" value={form.border_crossing} onChange={set('border_crossing')}>
                    <option value="">{DASH}</option>
                    {options(data.crossings, (b) => b.name)}
                  </select>
                </Field>
              </Col>
            </div>
            <div className="alert alert-info mt-3 mb-0" role="status">
              Export shipments need customs and export documents. Attach them on the shipment page.
            </div>
          </>
        )}

        {/* =============== FUEL =============== */}
        <SectionTitle id="product" n={num('product')} done={complete('product')}>Fuel / Product</SectionTitle>
        <div className="sf-grid">
          <Col w={3}>
            <Field label="Product" required err={fieldErr.product}>
              <select className="form-select" value={form.product} onChange={(e) => pickProduct(e.target.value)} required>
                <option value="">{DASH}</option>
                {options(
                  order ? data.products.filter((p) => order.lines?.some((l) => String(l.product) === String(p.id))) : data.products,
                  (p) => `${p.code} · ${p.name}`,
                )}
              </select>
            </Field>
          </Col>
          <Col w={3}>
            <Field label="Quantity of fuel allocated (L)" required err={fieldErr.quantity}>
              <input type="number" min="0.001" step="0.001" className="form-control num" value={form.quantity} onChange={set('quantity')} />
            </Field>
          </Col>
          {/* price and currency only have to be typed when there is no sales order to take them from */}
          {!order && !isTransfer && (
            <>
              <Col w={3}>
                <Field label="Selling price per litre" err={fieldErr.selling_price}>
                  <input type="number" min="0" step="0.000001" className="form-control num" value={form.selling_price} onChange={set('selling_price')} />
                </Field>
              </Col>
              <Col w={3}>
                <Field label="Currency" err={fieldErr.currency}>
                  <select className="form-select" value={form.currency} onChange={set('currency')}>
                    <option value="">Company currency</option>
                    {data.currencies.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}
                  </select>
                </Field>
              </Col>
            </>
          )}
        </div>
        {Number(form.selling_price) > 0 && total > 0 && (
          <p className="text-muted-soft mt-2 mb-0">
            Selling price {fmtMoney(form.selling_price, ccy)} per litre &middot; sales value <strong>{fmtMoney(salesValue, ccy)}</strong>
          </p>
        )}

        {poOpen != null && (
          <div className={`alert ${total > poOpen + 0.0005 ? 'alert-warning' : 'alert-info'} mt-3 mb-0`} role="status">
            {purchaseOrder.reference}: about {fmtLitres(poOpen)} L of this product left to collect.
            {total > poOpen + 0.0005 && ' The quantity is above this. The server will refuse it if it is beyond the receiving tolerance.'}
          </div>
        )}

        {direct && purchaseOrder && landed && (
          <div className="alert alert-info mt-3 mb-0" role="status">
            <div>
              Landed cost ({landed.currency}): product {fmtMoney(landed.product_price_per_litre)}
              {' '}+ extra costs {fmtMoney(landed.additional_per_litre)} = <strong>{fmtMoney(landed.landed_per_litre)} per litre</strong>.
            </div>
            {ccy === landed.currency && Number(form.selling_price) > 0 && (
              <div>
                Indicative margin: {fmtMoney(Number(form.selling_price) - Number(landed.landed_per_litre))} per litre
                {' '}&middot; {fmtMoney(total * (Number(form.selling_price) - Number(landed.landed_per_litre)), ccy)} on {fmtLitres(total)} L.
              </div>
            )}
          </div>
        )}

        {/* =============== FLEET & DRIVER =============== */}
        <SectionTitle id="fleet" n={num('fleet')} done={complete('fleet')}>Fleet and Driver</SectionTitle>
        <div className="sf-grid">
          <Col w={3}>
            <Field label="Truck ownership">
              <select className="form-select" value={form.truck_ownership} onChange={set('truck_ownership')} disabled={assignLater}>
                <option value="OWNED">Owned fleet</option>
                <option value="HIRED">Hired (third-party transporter)</option>
              </select>
            </Field>
          </Col>
          <Col w={3}>
            <Field label="Fleet assignment">
              <label className="form-check">
                <input type="checkbox" checked={assignLater} onChange={(e) => setAssignLater(e.target.checked)} />{' '}
                Assign the fleet later (needed before loading)
              </label>
            </Field>
          </Col>
        </div>

        {!assignLater && owned && (
          <>
            <div className="sf-grid mt-3">
              <Col w={2}>
                <Field label="Vehicle registration" required err={fieldErr.vehicle}>
                  <select className="form-select" value={form.vehicle} onChange={(e) => pickVehicle(e.target.value)}>
                    <option value="">{DASH}</option>
                    {data.vehicles.map((v) => {
                      const p = vehicleProblems(v);
                      return (
                        <option key={v.id} value={v.id} disabled={p.length > 0}>
                          {v.registration_number}{v.truck_type ? ` · ${v.truck_type}` : ''}{p.length ? ` (${p.join(', ')})` : ''}
                        </option>
                      );
                    })}
                  </select>
                </Field>
              </Col>
              <Col w={2}>
                <Field label="Driver" required err={fieldErr.driver}>
                  <select className="form-select" value={form.driver} onChange={set('driver')}>
                    <option value="">{DASH}</option>
                    {data.drivers.map((d) => {
                      const p = driverProblems(d);
                      return (
                        <option key={d.id} value={d.id} disabled={p.length > 0}>
                          {d.full_name}{p.length ? ` (${p.join(', ')})` : ''}
                        </option>
                      );
                    })}
                  </select>
                </Field>
              </Col>
              <Col w={2}>
                <Field label="Trailer" err={fieldErr.trailer}>
                  <select className="form-select" value={form.trailer} onChange={set('trailer')}>
                    <option value="">{DASH}</option>
                    {options(data.trailers, (t) => t.registration_number)}
                  </select>
                </Field>
              </Col>
            </div>
            {(vehicle || driver) && (
              <p className="text-muted-soft mt-2 mb-0">
                {vehicle ? `Capacity ${fmtLitres(vehicle.tank_capacity)} L` : ''}
                {driver ? `${vehicle ? ' · ' : ''}Driver contact ${driver.phone || DASH} · licence ${driver.licence_number || DASH}` : ''}
              </p>
            )}
          </>
        )}

        {!assignLater && !owned && (
          <>
            <div className="sf-grid mt-3">
              <Col w={3}>
                <Field label="Hired truck" required err={fieldErr.hired_truck}>
                  <select className="form-select" value={form.hired_truck} onChange={(e) => pickHiredTruck(e.target.value)}>
                    <option value="">{DASH}</option>
                    {options(truckChoices, (t) => `${t.registration_number}${t.transporter_label ? ` · ${t.transporter_label}` : ''}`)}
                  </select>
                </Field>
              </Col>
              <Col w={3}>
                <Field label="Transporter" required err={fieldErr.transporter}>
                  <select className="form-select" value={form.transporter}
                          onChange={(e) => { const v = e.target.value; setForm((f) => ({ ...f, transporter: v, hired_truck: '' })); }}>
                    <option value="">{DASH}</option>
                    {options(data.transporters, (t) => `${t.code} · ${t.name}`)}
                  </select>
                </Field>
              </Col>
            </div>
            {hiredTruck && (
              <p className="text-muted-soft mt-2 mb-0">
                Capacity {fmtLitres(hiredTruck.capacity)} L &middot; Driver {hiredTruck.driver_name || DASH} &middot; {hiredTruck.driver_phone || DASH}
              </p>
            )}

            <div className="sf-grid mt-3">
              <Col w={2}>
                <Field label="Hire charge (per trip)" required err={fieldErr.hire_charge}>
                  <input type="number" min="0" step="0.01" className="form-control num" value={form.hire_charge}
                         onChange={(e) => { hireTouched.current = true; set('hire_charge')(e); }} />
                  {hireFromPO && (
                    <div className="form-text">
                      From {poHire.po}: transport fee {fmtMoney(poHire.fee, poHire.currency)}
                      {poHire.share < 1 ? `, your share for ${fmtLitres(total)} of ${fmtLitres(poHire.litres)} L` : ''}.
                    </div>
                  )}
                  {poHire && !hireFromPO && (
                    <div className="form-text">
                      The purchase order {poHire.po} has a transport fee of {fmtMoney(poHire.fee, poHire.currency)}.{' '}
                      <button type="button" className="btn btn-link btn-sm p-0 align-baseline"
                              onClick={() => { hireTouched.current = false; setForm((f) => ({ ...f, hire_charge: poHire.charge, hire_currency: poHire.currency })); }}>
                        Use it
                      </button>
                    </div>
                  )}
                </Field>
              </Col>
              <Col w={2}>
                <Field label="Hire currency">
                  <select className="form-select" value={hireCcy} onChange={set('hire_currency')}>
                    {!data.currencies.some((c) => c.code === hireCcy) && hireCcy && <option value={hireCcy}>{hireCcy}</option>}
                    {data.currencies.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}
                  </select>
                </Field>
              </Col>
              <Col w={2}>
                <Field label="We pay the haulier">
                  <div className="form-control num" style={{ background: 'var(--bg-subtle, #f6f7f9)', fontWeight: 700,
                         color: toPayHaulier < 0 ? '#b42318' : undefined }}>
                    {hire > 0 ? fmtMoney(toPayHaulier, hireCcy) : DASH}
                  </div>
                </Field>
              </Col>
            </div>

            <p className="mt-3 mb-2"><strong>Trip costs we pay for this truck</strong>
              <span className="text-muted-soft"> &middot; paid from the account below when the truck is dispatched and taken off the hire charge (leave empty if none)</span>
            </p>
            <div className="sf-grid">
              {cats.standard.map((c) => (
                <Col w={2} key={c.id}>
                  <Field label={c.name}>
                    <input type="number" min="0" step="0.01" className="form-control num" value={costs[c.id] || ''}
                           onChange={(e) => { const v = e.target.value; setCosts((x) => ({ ...x, [c.id]: v })); }} />
                  </Field>
                </Col>
              ))}
            </div>
            {moreCosts.map((c, i) => (
              <div className="sf-grid mt-2" key={i}>
                <Col w={2}>
                  <select className="form-select" value={c.category} aria-label="Cost category"
                          onChange={(e) => { const v = e.target.value; setMoreCosts((l) => l.map((x, j) => (j === i ? { ...x, category: v } : x))); }}>
                    <option value="">Choose a cost...</option>
                    {cats.others.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                  </select>
                </Col>
                <Col w={2}>
                  <input type="number" min="0" step="0.01" className="form-control num" placeholder="Amount" value={c.amount} aria-label="Amount"
                         onChange={(e) => { const v = e.target.value; setMoreCosts((l) => l.map((x, j) => (j === i ? { ...x, amount: v } : x))); }} />
                </Col>
                <Col w={2}>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setMoreCosts((l) => l.filter((_, j) => j !== i))}>
                    <i className="bi bi-x-lg"></i> Remove
                  </button>
                </Col>
              </div>
            ))}
            {cats.others.length > 0 && (
              <button type="button" className="btn btn-secondary btn-sm mt-2"
                      onClick={() => setMoreCosts((l) => [...l, { category: '', amount: '', description: '' }])}>
                <i className="bi bi-plus-lg"></i> Add another cost
              </button>
            )}
            {costTotal > 0 && (
              <div className="sf-grid mt-3">
                <Col w={3}>
                  <Field label="Trip costs paid from" required err={fieldErr.trip_cost_account}>
                    <select className="form-select" value={payAccounts.some((a) => String(a.id) === String(form.trip_cost_account)) ? form.trip_cost_account : ''}
                            onChange={set('trip_cost_account')}>
                      <option value="">Choose a cash, M-Pesa or bank account ({hireCcy})...</option>
                      {payAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </select>
                  </Field>
                </Col>
              </div>
            )}
            {hire > 0 && costTotal > 0 && (
              <p className="text-muted-soft mt-2 mb-0">
                Hire {fmtMoney(hire, hireCcy)} &minus; trip costs {fmtMoney(costTotal)} = <strong>{fmtMoney(toPayHaulier, hireCcy)}</strong> to the haulier.
                The transport booking is made automatically when you create the shipment.
              </p>
            )}
          </>
        )}

        {capacity > 0 && !assignLater && overCapacity && (
          <div className="alert alert-danger mt-3 mb-0" role="alert">
            {fmtLitres(total)} L is more than the truck capacity of {fmtLitres(capacity)} L.
          </div>
        )}
      </form>
    </Modal>
  );
}

function ServerPagination({ page, count, onChange, size = PAGE_SIZE }) {
  const pages = Math.max(1, Math.ceil((count || 0) / size));
  if (count <= size) return null;
  return (
    <div className="pagination pagination--bordered">
      <span className="pagination__info">Page <strong>{page}</strong> of <strong>{pages}</strong> &middot; {count} items</span>
      <div className="pagination__list">
        <button className="pagination__btn" disabled={page <= 1} onClick={() => onChange(page - 1)}>Prev</button>
        <button className="pagination__btn active">{page}</button>
        <button className="pagination__btn" disabled={page >= pages} onClick={() => onChange(page + 1)}>Next</button>
      </div>
    </div>
  );
}