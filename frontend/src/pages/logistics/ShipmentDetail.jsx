/**
 * Shipment detail - the operations cockpit.
 *
 * Tabs: Overview | Truck & Expenses | Loading | Tracking | Documents | Delivery | Financial Summary | Invoices & Ledger | Activity Log
 * A tab can be opened from a link: /logistics/shipments/:id?tab=delivery  (the trip journey uses this).
 *
 * Endpoints used:
 *   /shipments/:id/ (detail + lines)         PUT = edit header + replace lines (DRAFT only) | DELETE = delete a DRAFT
 *   /shipments/:id/submit/  update-status/  record-loading/  record-delivery/  cost/  cost-sheets/  fuel/
 *   /shipments/:id/financials/               money statement (revenue, fuel, extra costs, trip, profit); ?export=xlsx
 *   /shipments/:id/settlement/               invoices, cash, journals and accounts behind the shipment; ?export=xlsx
 *   /shipments/:id/import-po-costs/          turns the purchase order's estimated costs into DRAFT expenses
 *   /shipments/:id/compliance/               vehicle / driver / truck readiness checklist
 *   /shipments/:id/timeline/  history/       status history and audit trail
 *   /shipment-positions/                     position reports for the Tracking tab (map)
 *   /shipment-documents/                     documents (list / upload / delete)
 *   /shipment-deliveries/?shipment=          deliveries
 *   /trip-advances/                          trip budget -> advance -> reconciliation
 *   /expenses/?shipment=  /vehicle-maintenance/?vehicle=  /sales-orders/:id/
 *
 * Loading rule: LOADING -> LOADED needs a loaded quantity (and a source tank) on at least one line. That is
 * recorded on the Loading tab, so the status dialog checks it first and links to the tab.
 *
 * Direct supply (supply_source DIRECT): no tank anywhere; the goods receipt is recorded by the server at dispatch.
 * Own truck: its transport charge is entered once on the Financial Summary tab (/shipments/:id/own-truck-charge/).
 * Trip advances can be in USD or KES and are paid from an account of the same currency.
 *
 * Money rule: the Financial Summary tab shows every amount in the shipment currency and in the entity currency.
 * Estimated purchase order costs (customs, transport, road use) only become real shipment costs once they are posted
 * as expenses, approved and posted in Expenses.
 *
 * Truck & Expenses tab: truck booking, trip costs and trip advances in one place (?tab=trip opens it too).
 * Hired truck: hire charge less trip costs = what we pay the haulier (also shown on the Financial Summary).
 *
 * Invoices & Ledger tab (read only): the sales / supplier / haulier invoices, cash, journals (debit and credit) and
 * account totals behind the shipment, with PDF (QR code) and Excel downloads. See components/ShipmentSettlementTab.jsx.
 *
 * Trip journey: opening a shipment makes it the trip being followed (setJourney), see components/TripJourney.jsx.
 */
import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useAuth, useApp } from '../../context/AppContext';
import api, { errorMessage, fieldErrors } from '../../services/api';
import Modal from '../../components/Modal';
import Field from '../../components/Field';
import TableSkeleton from '../../components/TableSkeleton';
import ShipmentTrackingTab from '../../components/ShipmentTrackingTab';
import ShipmentSettlementTab from '../../components/ShipmentSettlementTab';
import TruckBookingTab from '../../components/TruckBookingTab';
import HaulierStatement from '../../components/HaulierStatement';
import { setJourney } from '../../components/TripJourney';
import { ChangeTankModal } from '../../components/TankSource';

const TABS = [
  { key: 'overview', label: 'Overview', icon: 'bi-info-circle' },
  { key: 'truck', label: 'Truck & Expenses', icon: 'bi-truck' },
  { key: 'loading', label: 'Loading', icon: 'bi-box-arrow-in-down' },
  { key: 'tracking', label: 'Tracking', icon: 'bi-pin-map' },
  { key: 'documents', label: 'Documents', icon: 'bi-paperclip' },
  { key: 'delivery', label: 'Delivery', icon: 'bi-geo-alt' },
  { key: 'financial', label: 'Financial Summary', icon: 'bi-calculator' },
  { key: 'settlement', label: 'Invoices & Ledger', icon: 'bi-journal-text' },
  { key: 'activity', label: 'Activity Log', icon: 'bi-clock-history' },
];

const TRANSITIONS = {
  DRAFT: ['CANCELLED'],
  AWAITING_APPROVAL: ['CANCELLED'],
  APPROVED: ['AWAITING_LOADING', 'CANCELLED'],
  AWAITING_LOADING: ['LOADING', 'CANCELLED'],
  LOADING: ['LOADED', 'CANCELLED'],
  LOADED: ['DISPATCHED', 'LOADING'],
  DISPATCHED: ['IN_TRANSIT', 'AT_BORDER'],
  IN_TRANSIT: ['AT_BORDER', 'ARRIVED'],
  AT_BORDER: ['UNDER_CUSTOMS', 'CLEARED'],
  UNDER_CUSTOMS: ['CLEARED'],
  CLEARED: ['IN_TRANSIT', 'ARRIVED'],
  ARRIVED: ['DELIVERED'],
  DELIVERED: ['RECONCILIATION_PENDING'],
  RECONCILIATION_PENDING: ['CLOSED'],
};

const TYPES = [['CUSTOMER_DELIVERY', 'Customer delivery'], ['DEPOT_TRANSFER', 'Depot transfer'], ['EXPORT', 'Export']];
const PRIORITIES = ['NORMAL', 'HIGH', 'URGENT'];
const DOC_TYPES = [
  ['SALES_ORDER', 'Sales order'],
  ['STOCK_REFERENCE', 'Purchase / stock reference'],
  ['DELIVERY_NOTE', 'Delivery note'],
  ['INVOICE', 'Invoice'],
  ['VEHICLE_COMPLIANCE', 'Vehicle compliance document'],
  ['DRIVER_DOCUMENT', 'Driver document'],
  ['COMMERCIAL_INVOICE', 'Commercial invoice (export)'],
  ['CERTIFICATE_OF_ORIGIN', 'Certificate of origin (export)'],
  ['TRANSIT_DOC', 'Transit document (export)'],
  ['EXPORT_DECLARATION', 'Export declaration'],
  ['IMPORT_DOC', 'Import document'],
  ['POD', 'Proof of delivery'],
  ['PHOTO', 'Photo'],
  ['OTHER', 'Other supporting document'],
];
const REQUIRED_DOCS = ['SALES_ORDER', 'STOCK_REFERENCE', 'DELIVERY_NOTE', 'INVOICE', 'VEHICLE_COMPLIANCE', 'DRIVER_DOCUMENT'];
const EXPORT_DOCS = ['EXPORT_DECLARATION', 'COMMERCIAL_INVOICE', 'CERTIFICATE_OF_ORIGIN', 'TRANSIT_DOC'];

const FLOW = ['Draft', 'Pending approval', 'Approved', 'Ready for dispatch', 'Dispatched', 'In transit', 'Delivered', 'Reconciled'];
const flowIndex = (s) => ({
  DRAFT: 0, AWAITING_APPROVAL: 1, APPROVED: 2, AWAITING_LOADING: 3, LOADING: 3, LOADED: 3, DISPATCHED: 4,
  IN_TRANSIT: 5, AT_BORDER: 5, UNDER_CUSTOMS: 5, CLEARED: 5, ARRIVED: 5, DELIVERED: 6, RECONCILIATION_PENDING: 7, CLOSED: 7,
}[s] ?? 0);

const DASH = '\u2014';
const fmtMoney = (n, c = '') => {
  if (n == null || n === '') return DASH;
  const x = Number(n);
  return Number.isNaN(x) ? String(n) : `${c ? `${c} ` : ''}${x.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
const fmtL = (n) => `${Number(n || 0).toLocaleString(undefined, { maximumFractionDigits: 3 })} L`;
const fmtDT = (v) => (v ? new Date(v).toLocaleString() : DASH);
const todayISO = () => new Date().toISOString().slice(0, 10);
const label = (s) => (s || '').replace(/_/g, ' ');
const idStr = (v) => (v == null ? '' : String(v));
const orNull = (v) => (v === '' || v == null ? null : v);
const num = (v) => Number(v || 0);
const typeLabel = (t) => (TYPES.find(([v]) => v === t) || [t, label(t)])[1];
const toLocalInput = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};

const statusPill = (s) => {
  if (s === 'DRAFT' || s === 'CLOSED') return 'status-pill--neutral';
  if (['AWAITING_APPROVAL', 'AWAITING_LOADING', 'LOADING', 'IN_TRANSIT', 'AT_BORDER', 'UNDER_CUSTOMS', 'RECONCILIATION_PENDING'].includes(s)) return 'status-pill--warning';
  if (['APPROVED', 'LOADED', 'DISPATCHED', 'CLEARED', 'ARRIVED', 'DELIVERED'].includes(s)) return 'status-pill--success';
  if (s === 'CANCELLED') return 'status-pill--danger';
  return 'status-pill--neutral';
};
const priorityPill = (p) => (p === 'URGENT' ? 'status-pill--danger' : p === 'HIGH' ? 'status-pill--warning' : 'status-pill--neutral');
const expensePill = (s) => {
  if (s === 'POSTED' || s === 'PAID') return 'status-pill--info';
  if (s === 'APPROVED') return 'status-pill--success';
  return 'status-pill--neutral';
};
const advancePill = (s) => {
  if (['AWAITING_APPROVAL', 'RECONCILIATION_PENDING'].includes(s)) return 'status-pill--warning';
  if (['APPROVED', 'RECONCILED'].includes(s)) return 'status-pill--success';
  if (s === 'PAID') return 'status-pill--info';
  if (s === 'CANCELLED') return 'status-pill--danger';
  return 'status-pill--neutral';
};

/** Small helper: padded body area inside a .page-card section. */
const Body = ({ children, flush }) => (
  <div style={flush ? undefined : { padding: '1rem 1.25rem' }}>{children}</div>
);

const SectionHeader = ({ icon, title, subtitle, children, first }) => (
  <div className="table-wrap__header" style={first ? undefined : { borderTop: '1px solid var(--border-color)' }}>
    <span className="panel-title">
      <i className={`bi ${icon} text-brand`}></i>
      {title}
    </span>
    {subtitle && <span className="chart-card__subtitle">{subtitle}</span>}
    {children}
  </div>
);

const KV = ({ items }) => (
  <div className="kv">
    {items.map(([k, v]) => (
      <div className="kv__item" key={k}>
        <div className="kv__label">{k}</div>
        <div className="kv__value">{v}</div>
      </div>
    ))}
  </div>
);

const EmptyState = ({ icon, title, text }) => (
  <div className="empty-state">
    <i className={`bi ${icon}`}></i>
    <h6>{title}</h6>
    {text && <p className="text-muted-soft">{text}</p>}
  </div>
);

/** Widens whichever dialog wrapper the Modal component renders, only for the form with this id. */
const WideModalStyle = ({ formId }) => (
  <style>{`
    .modal-dialog:has(#${formId}), .modal__dialog:has(#${formId}), .modal-box:has(#${formId}), .modal-panel:has(#${formId}) {
      width: min(1100px, 95vw); max-width: min(1100px, 95vw);
    }
    .modal-body:has(#${formId}), .modal__body:has(#${formId}) { max-height: 75vh; overflow-y: auto; }
  `}</style>
);

export default function ShipmentDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { can, user } = useAuth();
  const { notify } = useApp();
  const [searchParams] = useSearchParams();
  const [s, setS] = useState(null);
  const [lines, setLines] = useState([]);
  const [timeline, setTimeline] = useState([]);
  const [audit, setAudit] = useState([]);
  const [sheets, setSheets] = useState([]);
  const [fuel, setFuel] = useState(null);
  const [expenses, setExpenses] = useState([]);
  const [deliveries, setDeliveries] = useState([]);
  const [documents, setDocuments] = useState([]);
  const [advances, setAdvances] = useState([]);
  const [compliance, setCompliance] = useState(null);
  const [order, setOrder] = useState(null);
  const [maintenance, setMaintenance] = useState([]);
  const [tab, setTab] = useState('overview');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showTransition, setShowTransition] = useState(false);
  const [showEdit, setShowEdit] = useState(false);
  const [showTank, setShowTank] = useState(false);
  const [showLoad, setShowLoad] = useState(false);
  const [autoBusy, setAutoBusy] = useState(false);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [directLoad, setDirectLoad] = useState(null);   // goods receipt the server made at dispatch

  // open the tab named in the link (?tab=delivery), used by the trip journey
  useEffect(() => {
    const asked = searchParams.get('tab');
    const t = asked === 'trip' ? 'truck' : asked;   // trip expenses live on the truck tab
    if (t && TABS.some((x) => x.key === t)) setTab(t);
  }, [searchParams]);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const detail = await api.shipments.get(id);
      const [tl, hist, cs, fu, ex, dl, dc, ta, co, so, mt] = await Promise.all([
        api.shipments.timeline(id).catch(() => []),
        api.shipments.history(id).catch(() => []),
        api.shipments.costSheets(id).catch(() => []),
        api.shipments.fuel(id).catch(() => null),
        api.expenses.listAll({ shipment: id }).catch(() => []),
        api.shipmentDeliveries.listAll({ shipment: id }).catch(() => []),
        api.shipmentDocuments.listAll({ shipment: id }).catch(() => []),
        api.tripAdvances.listAll({ shipment: id }).catch(() => []),
        api.shipments.compliance(id).catch(() => null),
        detail.sales_order ? api.salesOrders.get(detail.sales_order).catch(() => null) : Promise.resolve(null),
        detail.vehicle ? api.vehicleMaintenance.listAll({ vehicle: detail.vehicle, ordering: '-maintenance_date' }).catch(() => []) : Promise.resolve([]),
      ]);
      setS(detail);
      setJourney({ shipment: detail.id, po: detail.purchase_order, so: detail.sales_order });   // this is the trip being followed
      setLines(detail.lines || []);
      setTimeline(tl || []);
      setAudit(hist || []);
      setSheets(cs || []);
      setFuel(fu);
      setExpenses(ex || []);
      setDeliveries(dl || []);
      setDocuments(dc || []);
      setAdvances(ta || []);
      setCompliance(co);
      setOrder(so);
      setMaintenance(mt || []);
      if (detail.supply_source === 'DIRECT' && detail.stock_issued && detail.purchase_order) {
        api.goodsReceipts.landedReport({ company: detail.company, purchase_order: detail.purchase_order })
          .then((r) => setDirectLoad(r.rows.find((x) => x.shipment === detail.id) || null))
          .catch(() => setDirectLoad(null));
      } else {
        setDirectLoad(null);
      }
    } catch (err) { setError(errorMessage(err)); }
    finally { setLoading(false); }
  }, [id]);

  useEffect(() => { load(); }, [load]);

  if (loading && !s) {
    return (
      <div>
        <section className="page-card"><TableSkeleton rows={8} columns={6} /></section>
      </div>
    );
  }
  if (error && !s) {
    return (
      <div>
        <div className="alert alert-danger" role="alert">
          <span style={{ flex: 1 }}>{error}</span>
          <button type="button" className="btn btn-sm btn-outline-danger" onClick={load}>Try again</button>
        </div>
      </div>
    );
  }
  if (!s) return null;

  const transitions = TRANSITIONS[s.status] || [];
  const forwardTransitions = transitions.filter((t) => t !== 'CANCELLED');
  const canCancel = can('shipments.edit') && s.status !== 'CLOSED' && s.status !== 'CANCELLED' && transitions.includes('CANCELLED');
  // The server only allows header/line edits while the shipment is a draft.
  const canEditShipment = s.status === 'DRAFT' && can('shipments.edit');
  const canWork = can('shipments.edit') && !['CLOSED', 'CANCELLED'].includes(s.status);

  const act = async (fn, msg) => {
    try { await fn(); notify(msg, 'success'); load(); }
    catch (err) { notify(errorMessage(err), 'error'); }
  };

  // Everything that can be done by itself (load, dispatch, costs, invoices, close). Safe to press again at any time.
  const runAutomation = async () => {
    setAutoBusy(true);
    try {
      const r = await api.shipments.autopilot(s.id);
      const issues = r.issues || [];
      if (issues.length) notify(`${issues[0].message}${issues.length > 1 ? ` (and ${issues.length - 1} more)` : ''}`, 'error');
      else if ((r.did || []).length) notify(`Done: ${r.did.join('; ')}.`, 'success');
      else notify((r.waiting || [])[0]?.message || 'Nothing more to do right now.', 'info');
      load();
    } catch (err) { notify(errorMessage(err), 'error'); }
    finally { setAutoBusy(false); }
  };
  // The whole record of this shipment as a PDF (logo, QR code, who used each document), for keeping offline.
  const downloadFile = async () => {
    setPdfBusy(true);
    try {
      const [{ buildShipmentFilePdf }, settlement, haulier] = await Promise.all([
        import('../../utils/shipmentFilePdf'),                         // loaded only when needed
        api.shipments.settlement(s.id),
        s.truck_ownership === 'HIRED' ? api.shipments.haulier(s.id).catch(() => null) : Promise.resolve(null),
      ]);
      const role = user?.role_name || user?.role || '';
      const who = [user?.name || user?.username, role && `(${role})`].filter(Boolean).join(' ');
      const { doc, number } = await buildShipmentFilePdf(
        { shipment: s, lines, deliveries, documents, history: audit, compliance, haulier, settlement }, { generatedBy: who });
      doc.save(`Shipment_${s.reference}_${number}.pdf`);
    } catch (err) {
      console.error('Shipment file PDF error:', err);
      notify('Failed to generate the PDF.', 'error');
    } finally { setPdfBusy(false); }
  };
  const BEFORE_LOAD = ['APPROVED', 'AWAITING_LOADING', 'LOADING', 'LOADED'];
  const onTheRoad = ['DISPATCHED', 'IN_TRANSIT', 'AT_BORDER', 'UNDER_CUSTOMS', 'CLEARED', 'ARRIVED'].includes(s.status);
  const autoNote = BEFORE_LOAD.includes(s.status) && !s.stock_issued
    ? 'Waiting to be loaded and dispatched. This happens by itself; press Run automation if it has not.'
    : onTheRoad
      ? 'On its way. The full litres are recorded as delivered by themselves; the status, invoices and costs follow.'
      : s.status === 'DELIVERED'
        ? 'Delivered. The invoices are posted by themselves; press Run automation to see anything that is blocking.'
        : s.status === 'RECONCILIATION_PENDING'
          ? 'Everything is done except payment. It closes by itself once every invoice is paid.' : '';

  const remove = async () => {
    if (!window.confirm(`Delete draft shipment ${s.reference}? This cannot be undone.`)) return;
    try {
      await api.shipments.remove(s.id);
      notify('Draft deleted.', 'success');
      navigate('/logistics/shipments', { replace: true });
    } catch (err) { notify(errorMessage(err), 'error'); }
  };

  const tabCount = { documents: documents.length, truck: advances.length, delivery: deliveries.length };

  return (
    <div>
      {/* ---------- Page header ---------- */}
      <div className="page-header">
        <div className="page-header__lead">

          <div className="page-header__text">
            <h1 className="page-title">
              {s.reference}{' '}
              <span className={`status-pill ${statusPill(s.status)}`}>{label(s.status)}</span>{' '}
              {s.priority && s.priority !== 'NORMAL' && (
                <span className={`status-pill ${priorityPill(s.priority)}`}>{label(s.priority)}</span>
              )}
            </h1>
            <p className="page-subtitle">
              {typeLabel(s.shipment_type)}{s.supply_source === 'DIRECT' ? ' (straight from supplier)' : ''} &middot; {s.customer_label || s.supplier_label || DASH} &middot; {s.product_label || s.product} &middot; {fmtL(s.quantity)}
            </p>
          </div>
        </div>
        <div className="page-header__actions">
          <Link to="/logistics/shipments" className="btn btn-secondary">
            <i className="bi bi-arrow-left"></i>
            Shipments
          </Link>
          <button className="btn btn-secondary" onClick={downloadFile} disabled={pdfBusy} title="Download everything about this shipment as a PDF">
            <i className="bi bi-file-earmark-pdf"></i>
            {pdfBusy ? 'Preparing...' : 'Download file (PDF)'}
          </button>
          {canEditShipment && (
            <button className="btn btn-secondary" onClick={() => setShowEdit(true)}>
              <i className="bi bi-pencil"></i>
              Edit
            </button>
          )}
          {s.status === 'DRAFT' && can('shipments.edit') && (
            <button className="btn btn-primary" onClick={() => act(() => api.shipments.submit(s.id), 'Submitted.')}>
              <i className="bi bi-send"></i>
              Submit
            </button>
          )}
          {s.supply_source !== 'DIRECT' && !s.stock_issued && ['APPROVED', 'AWAITING_LOADING', 'LOADING', 'LOADED'].includes(s.status) && can('shipments.edit') && (
            <button className="btn btn-secondary" onClick={() => setShowTank(true)}>
              <i className="bi bi-droplet-half"></i>
              Change source tank
            </button>
          )}
          {!['DRAFT', 'AWAITING_APPROVAL', 'CLOSED', 'CANCELLED'].includes(s.status) && can('shipments.edit') && (
            <button className="btn btn-primary" onClick={runAutomation} disabled={autoBusy}>
              <i className="bi bi-magic"></i>
              {autoBusy ? 'Working...' : 'Run automation'}
            </button>
          )}
          {!s.stock_issued && BEFORE_LOAD.includes(s.status) && can('shipments.edit') && (
            <button className="btn btn-secondary" onClick={() => setShowLoad(true)}>
              <i className="bi bi-truck"></i>
              Load manually
            </button>
          )}
          {/* Only the stops a person reports: border and customs. Everything else moves by itself. */}
          {['DISPATCHED', 'IN_TRANSIT', 'AT_BORDER', 'UNDER_CUSTOMS', 'CLEARED'].includes(s.status)
            && forwardTransitions.length > 0 && can('shipments.edit') && (
            <button className="btn btn-secondary" onClick={() => setShowTransition(true)}>
              <i className="bi bi-signpost-split"></i>
              Border / customs update
            </button>
          )}
          {canCancel && (
            <button
              className="btn btn-outline-danger"
              onClick={() => {
                if (!window.confirm(`Cancel shipment ${s.reference}?`)) return;
                act(() => api.shipments.updateStatus(s.id, { new_status: 'CANCELLED' }), 'Cancelled.');
              }}
            >
              <i className="bi bi-x-circle"></i>
              Cancel
            </button>
          )}
          {canEditShipment && (
            <button className="btn btn-outline-danger" onClick={remove}>
              <i className="bi bi-trash"></i>
              Delete
            </button>
          )}
        </div>
      </div>

      {autoNote && !error && (
        <div className="alert alert-info" role="status">
          <i className="bi bi-magic" aria-hidden="true"></i>
          <span style={{ flex: 1 }}>{autoNote}</span>
        </div>
      )}

      {error && (
        <div className="alert alert-danger" role="alert">
          <span style={{ flex: 1 }}>{error}</span>
          <button type="button" className="btn btn-sm btn-outline-danger" onClick={load}>Try again</button>
        </div>
      )}

      {/* ---------- Tabs ---------- */}
      <div className="tabs">
        {TABS.map((t) => (
          <button key={t.key} className={`tab ${tab === t.key ? 'active' : ''}`} onClick={() => setTab(t.key)}>
            <i className={`bi ${t.icon}`} aria-hidden="true"></i> {t.label}
            {tabCount[t.key] > 0 && <span className="badge badge-neutral" style={{ marginLeft: '0.4rem' }}>{tabCount[t.key]}</span>}
          </button>
        ))}
      </div>

      {tab === 'overview' && (
        <Overview s={s} directLoad={directLoad} lines={lines} fuel={fuel} order={order} deliveries={deliveries} compliance={compliance} maintenance={maintenance} />
      )}
      {tab === 'truck' && (
        <TruckBookingTab shipment={s} expenses={expenses} advances={advances} onChanged={load} canEdit={can('transport.edit')}
                         canAddCost={canWork}>
          <TripExpensesTab shipment={s} advances={advances} expenses={expenses} onChanged={load} canEdit={canWork} user={user} />
        </TruckBookingTab>
      )}
      {tab === 'loading' && <LoadingTab key={lines.map((l) => `${l.id}:${l.tank}:${l.loaded_quantity}`).join('|')} shipment={s} lines={lines} onChanged={load} canEdit={can('shipments.edit')} />}
      {tab === 'tracking' && (
        <ShipmentTrackingTab shipment={s} timeline={timeline} canEdit={can('shipments.edit')} onChanged={load} />
      )}
      {tab === 'documents' && <DocumentsTab shipment={s} documents={documents} onChanged={load} canEdit={canWork} />}
      {tab === 'delivery' && (
        <DeliveryTab shipment={s} order={order} deliveries={deliveries} lines={lines} compliance={compliance} onChanged={load} canEdit={can('shipments.edit')} />
      )}
      {tab === 'financial' && (
        <FinancialTab shipment={s} sheets={sheets} advances={advances} expenses={expenses} onChanged={load}
                      canFinalize={can('costing.finalize')} canEdit={canWork} />
      )}
      {tab === 'settlement' && <ShipmentSettlementTab shipment={s} />}
      {tab === 'activity' && <ActivityTab timeline={timeline} audit={audit} />}

      {showTransition && (
        <TransitionModal
          shipment={s}
          lines={lines}
          transitions={forwardTransitions}
          onGoToLoading={() => { setShowTransition(false); setTab('loading'); }}
          onClose={() => setShowTransition(false)}
          onDone={() => { setShowTransition(false); notify('Status updated.', 'success'); load(); }}
        />
      )}

      {showLoad && (
        <ConfirmLoadingModal
          shipment={s}
          lines={lines}
          onClose={() => setShowLoad(false)}
          onDone={() => { setShowLoad(false); notify('Loaded and on its way.', 'success'); load(); }}
        />
      )}

      {showTank && (
        <ChangeTankModal
          shipment={s}
          lines={lines}
          onClose={() => setShowTank(false)}
          onDone={() => { setShowTank(false); notify('Source tank changed.', 'success'); load(); }}
        />
      )}
      {showEdit && (
        <EditShipmentModal
          shipment={s}
          lines={lines}
          onClose={() => setShowEdit(false)}
          onDone={() => { setShowEdit(false); notify('Shipment updated.', 'success'); load(); }}
        />
      )}
    </div>
  );
}

/* ================================================================================================
 * Edit modal (DRAFT only)
 * ============================================================================================== */
const emptyShipLine = () => ({ product: '', tank: '', compartment: '', quantity: '', purchase_price: '', selling_price: '' });
const zeroToBlank = (v) => (v == null || v === '' || Number(v) === 0 ? '' : String(v));

function EditShipmentModal({ shipment, lines, onClose, onDone }) {
  const company = shipment.company;
  const [refs, setRefs] = useState({
    customers: [], suppliers: [], products: [], depots: [], tanks: [],
    vehicles: [], trailers: [], drivers: [], transporters: [], crossings: [],
  });
  const [hiredTrucks, setHiredTrucks] = useState([]);
  const [form, setForm] = useState(() => ({
    shipment_type: shipment.shipment_type || 'CUSTOMER_DELIVERY',
    priority: shipment.priority || 'NORMAL',
    customer: idStr(shipment.customer),
    supplier: idStr(shipment.supplier),
    product: idStr(shipment.product),
    quantity: shipment.quantity != null ? String(shipment.quantity) : '',
    purchase_price: zeroToBlank(shipment.purchase_price),
    selling_price: zeroToBlank(shipment.selling_price),
    depot: idStr(shipment.depot),
    loading_tank: idStr(shipment.loading_tank),
    planned_dispatch_date: shipment.planned_dispatch_date || shipment.loading_date || '',
    origin: shipment.origin || '',
    destination: shipment.destination || '',
    destination_country: shipment.destination_country || '',
    consignee: shipment.consignee || '',
    border_crossing: idStr(shipment.border_crossing),
    expected_delivery: toLocalInput(shipment.expected_delivery),
    distance_km: zeroToBlank(shipment.distance_km),
    truck_ownership: shipment.truck_ownership || 'OWNED',
    vehicle: idStr(shipment.vehicle),
    trailer: idStr(shipment.trailer),
    driver: idStr(shipment.driver),
    transporter: idStr(shipment.transporter),
    hired_truck: idStr(shipment.hired_truck),
  }));
  const [rows, setRows] = useState(() => (lines.length ? lines.map((l) => ({
    product: idStr(l.product),
    tank: idStr(l.tank),
    compartment: l.compartment || '',
    quantity: l.quantity != null ? String(l.quantity) : '',
    purchase_price: zeroToBlank(l.purchase_price),
    selling_price: zeroToBlank(l.selling_price),
  })) : [emptyShipLine()]));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldErr, setFieldErr] = useState({});

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const setRow = (i, k, v) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const owned = form.truck_ownership === 'OWNED';
  const isExport = form.shipment_type === 'EXPORT';
  const direct = shipment.supply_source === 'DIRECT';

  useEffect(() => {
    const safe = (p) => p.catch(() => []);
    Promise.all([
      safe(api.customers.listAll({ company })),
      safe(api.suppliers.listAll({ company })),
      safe(api.products.listAll()),
      safe(api.depots.listAll({ company })),
      safe(api.storageTanks.listAll({ company })),
      safe(api.vehicles.listAll({ company })),
      safe(api.trailers.listAll({ company })),
      safe(api.drivers.listAll({ company })),
      safe(api.transporters.listAll({ company })),
      safe(api.borderCrossings.listAll()),
    ]).then(([customers, suppliers, products, depots, tanks, vehicles, trailers, drivers, transporters, crossings]) => {
      setRefs({ customers, suppliers, products, depots, tanks, vehicles, trailers, drivers, transporters, crossings });
    });
  }, [company]);

  // Hired trucks belong to the chosen transporter.
  useEffect(() => {
    setHiredTrucks([]);
    if (!form.transporter) return undefined;
    let alive = true;
    api.transporterVehicles.listAll({ company, transporter: form.transporter, kind: 'TRUCK' })
      .then((v) => { if (alive) setHiredTrucks(v); })
      .catch(() => {});
    return () => { alive = false; };
  }, [company, form.transporter]);

  const changeTransporter = (e) => setForm((f) => ({ ...f, transporter: e.target.value, hired_truck: '' }));

  const submit = async (e) => {
    e.preventDefault(); setError(''); setFieldErr({});
    if (!form.product) { setError('Select the product.'); return; }
    if (!(num(form.quantity) > 0)) { setError('Enter a quantity above zero.'); return; }
    const used = rows.filter((r) => r.product || r.quantity);
    if (used.some((r) => !r.product || !(num(r.quantity) > 0))) {
      setError('Every line needs a product and a quantity above zero.'); return;
    }
    setBusy(true);
    try {
      const body = {
        company,
        shipment_type: form.shipment_type,
        supply_source: shipment.supply_source || 'TANK',
        priority: form.priority,
        customer: orNull(form.customer),
        supplier: orNull(form.supplier),
        product: form.product,
        quantity: form.quantity,
        purchase_price: form.purchase_price || 0,
        selling_price: form.selling_price || 0,
        depot: orNull(form.depot),
        loading_tank: direct ? null : orNull(form.loading_tank),
        // the loading date drives the exchange-rate date, so it follows the planned dispatch date
        planned_dispatch_date: orNull(form.planned_dispatch_date),
        loading_date: orNull(form.planned_dispatch_date),
        origin: form.origin,
        destination: form.destination,
        destination_country: isExport ? form.destination_country : '',
        consignee: isExport ? form.consignee : '',
        border_crossing: orNull(form.border_crossing),
        expected_delivery: orNull(form.expected_delivery),
        distance_km: form.distance_km || 0,
        truck_ownership: form.truck_ownership,
        // clear the fields of the other ownership type so nothing stale is left behind
        vehicle: owned ? orNull(form.vehicle) : null,
        trailer: owned ? orNull(form.trailer) : null,
        driver: owned ? orNull(form.driver) : null,
        transporter: owned ? null : orNull(form.transporter),
        hired_truck: owned ? null : orNull(form.hired_truck),
        // the server replaces the lines, so the full list is always sent
        lines: used.map((r) => ({
          product: r.product,
          quantity: r.quantity,
          compartment: r.compartment,
          purchase_price: r.purchase_price || 0,
          selling_price: r.selling_price || 0,
          ...(!direct && r.tank ? { tank: r.tank } : {}),
        })),
      };
      await api.shipments.update(shipment.id, body);
      onDone();
    } catch (err) { setError(errorMessage(err)); setFieldErr(fieldErrors(err)); }
    finally { setBusy(false); }
  };

  const opts = (list, text) => list.map((x) => <option key={x.id} value={x.id}>{text(x)}</option>);

  return (
    <Modal
      show
      onClose={onClose}
      title="Edit shipment"
      subtitle={`${shipment.reference} \u00b7 draft`}
      icon="bi-pencil-square"
      size="xl"
      wide
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="editShipmentForm" disabled={busy}>
            <i className="bi bi-save"></i>
            {busy ? 'Saving...' : 'Save changes'}
          </button>
        </>
      }
    >
      <WideModalStyle formId="editShipmentForm" />
      <form id="editShipmentForm" onSubmit={submit}>
        <h6 className="modal-section-title"><i className="bi bi-card-text" aria-hidden="true"></i>General Information</h6>
        <div className="form-grid">
          <Field label="Shipment type" err={fieldErr.shipment_type}>
            <select className="form-select" value={form.shipment_type} onChange={set('shipment_type')}>
              {TYPES.filter(([v]) => !direct || v !== 'DEPOT_TRANSFER').map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </Field>
          <Field label="Priority" err={fieldErr.priority}>
            <select className="form-select" value={form.priority} onChange={set('priority')}>
              {PRIORITIES.map((p) => <option key={p} value={p}>{label(p)}</option>)}
            </select>
          </Field>
          <Field label="Sales order">
            <input className="form-control" value={shipment.sales_order_label || DASH} disabled />
          </Field>
          <Field label="Purchase order">
            <input className="form-control" value={shipment.purchase_order_label || DASH} disabled />
          </Field>
          <Field label="Customer" err={fieldErr.customer}>
            <select className="form-select" value={form.customer} onChange={set('customer')}>
              <option value="">{DASH}</option>
              {opts(refs.customers, (c) => `${c.code} \u00b7 ${c.name}`)}
            </select>
          </Field>
          <Field label="Supplier" err={fieldErr.supplier}>
            <select className="form-select" value={form.supplier} onChange={set('supplier')} disabled={direct}>
              <option value="">{DASH}</option>
              {opts(refs.suppliers, (c) => `${c.code} \u00b7 ${c.name}`)}
            </select>
          </Field>
        </div>

        <h6 className="modal-section-title"><i className="bi bi-droplet-half" aria-hidden="true"></i>Product and Quantity</h6>
        <div className="form-grid">
          <Field label="Product" required err={fieldErr.product}>
            <select className="form-select" value={form.product} onChange={set('product')} required>
              <option value="">{DASH}</option>
              {opts(refs.products, (p) => `${p.code} \u00b7 ${p.name}`)}
            </select>
          </Field>
          <Field label="Quantity allocated (L)" required err={fieldErr.quantity}>
            <input type="number" step="0.001" className="form-control num" value={form.quantity} onChange={set('quantity')} required />
          </Field>
          <Field label="Purchase price / L" err={fieldErr.purchase_price}>
            <input type="number" step="0.000001" className="form-control num" value={form.purchase_price} onChange={set('purchase_price')} />
          </Field>
          <Field label="Selling price / L" err={fieldErr.selling_price}>
            <input type="number" step="0.000001" className="form-control num" value={form.selling_price} onChange={set('selling_price')} />
          </Field>
        </div>

        <h6 className="modal-section-title"><i className="bi bi-signpost-split" aria-hidden="true"></i>Route and Location</h6>
        <div className="form-grid">
          <Field label="Origin depot" err={fieldErr.depot}>
            <select className="form-select" value={form.depot} onChange={set('depot')}>
              <option value="">{DASH}</option>
              {opts(refs.depots, (d) => `${d.code} \u00b7 ${d.name}`)}
            </select>
          </Field>
          {!direct && (
            <Field label="Origin tank" err={fieldErr.loading_tank}>
              <select className="form-select" value={form.loading_tank} onChange={set('loading_tank')}>
                <option value="">{DASH}</option>
                {opts(refs.tanks, (t) => t.code)}
              </select>
            </Field>
          )}
          <Field label="Planned dispatch date" err={fieldErr.planned_dispatch_date}>
            <input type="date" className="form-control" value={form.planned_dispatch_date} onChange={set('planned_dispatch_date')} />
          </Field>
          <Field label="Expected delivery" err={fieldErr.expected_delivery}>
            <input type="datetime-local" className="form-control" value={form.expected_delivery} onChange={set('expected_delivery')} />
          </Field>
          <Field label="Dispatch location" err={fieldErr.origin}>
            <input className="form-control" value={form.origin} onChange={set('origin')} />
          </Field>
          <Field label="Destination" err={fieldErr.destination}>
            <input className="form-control" value={form.destination} onChange={set('destination')} />
          </Field>
          <Field label="Distance (km)" err={fieldErr.distance_km}>
            <input type="number" step="0.001" className="form-control num" value={form.distance_km} onChange={set('distance_km')} />
          </Field>
          {isExport && (
            <>
              <Field label="Destination country" err={fieldErr.destination_country}>
                <input className="form-control" value={form.destination_country} onChange={set('destination_country')} />
              </Field>
              <Field label="Consignee" err={fieldErr.consignee}>
                <input className="form-control" value={form.consignee} onChange={set('consignee')} />
              </Field>
              <Field label="Border crossing" err={fieldErr.border_crossing}>
                <select className="form-select" value={form.border_crossing} onChange={set('border_crossing')}>
                  <option value="">{DASH}</option>
                  {opts(refs.crossings, (b) => b.name)}
                </select>
              </Field>
            </>
          )}
        </div>

        <h6 className="modal-section-title"><i className="bi bi-truck" aria-hidden="true"></i>Fleet and Driver</h6>
        <div className="form-grid">
          <Field label="Truck ownership" required err={fieldErr.truck_ownership}>
            <select className="form-select" value={form.truck_ownership} onChange={set('truck_ownership')}>
              <option value="OWNED">Owned</option>
              <option value="HIRED">Hired</option>
            </select>
          </Field>
          {owned ? (
            <>
              <Field label="Vehicle" err={fieldErr.vehicle}>
                <select className="form-select" value={form.vehicle} onChange={set('vehicle')}>
                  <option value="">{DASH}</option>
                  {opts(refs.vehicles, (v) => v.registration_number)}
                </select>
              </Field>
              <Field label="Trailer" err={fieldErr.trailer}>
                <select className="form-select" value={form.trailer} onChange={set('trailer')}>
                  <option value="">{DASH}</option>
                  {opts(refs.trailers, (t) => t.registration_number)}
                </select>
              </Field>
              <Field label="Driver" err={fieldErr.driver}>
                <select className="form-select" value={form.driver} onChange={set('driver')}>
                  <option value="">{DASH}</option>
                  {opts(refs.drivers, (d) => d.full_name)}
                </select>
              </Field>
            </>
          ) : (
            <>
              <Field label="Transporter" err={fieldErr.transporter}>
                <select className="form-select" value={form.transporter} onChange={changeTransporter}>
                  <option value="">{DASH}</option>
                  {opts(refs.transporters, (t) => `${t.code} \u00b7 ${t.name}`)}
                </select>
              </Field>
              <Field label="Hired truck" err={fieldErr.hired_truck}>
                <select className="form-select" value={form.hired_truck} onChange={set('hired_truck')} disabled={!form.transporter}>
                  <option value="">{form.transporter ? DASH : 'Select the transporter first'}</option>
                  {form.hired_truck && !hiredTrucks.some((t) => String(t.id) === form.hired_truck) && (
                    <option value={form.hired_truck}>{shipment.hired_truck_label || `Truck #${form.hired_truck}`}</option>
                  )}
                  {opts(hiredTrucks, (t) => t.registration_number)}
                </select>
              </Field>
            </>
          )}
        </div>

        <h6 className="modal-section-title d-flex justify-content-between align-items-center">
          <span><i className="bi bi-list-ul" aria-hidden="true"></i>Compartments</span>
          <button type="button" className="btn btn-sm btn-secondary" onClick={() => setRows((rs) => [...rs, emptyShipLine()])}>
            <i className="bi bi-plus-lg"></i> Add line
          </button>
        </h6>
        <div className="table-responsive">
          <table className="table mb-0">
            <thead>
              <tr>
                <th>Product</th>
                <th className="text-right">Qty (L)</th>
                {!direct && <th>Tank</th>}
                <th>Compartment</th>
                <th className="text-right">Purchase / L</th>
                <th className="text-right">Selling / L</th>
                <th style={{ width: '3rem' }}></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i}>
                  <td>
                    <select className="form-select" value={r.product} onChange={(e) => setRow(i, 'product', e.target.value)}>
                      <option value="">{DASH}</option>
                      {opts(refs.products, (p) => `${p.code} \u00b7 ${p.name}`)}
                    </select>
                  </td>
                  <td><input type="number" step="0.001" className="form-control num" value={r.quantity} onChange={(e) => setRow(i, 'quantity', e.target.value)} /></td>
                  {!direct && (
                    <td>
                      <select className="form-select" value={r.tank} onChange={(e) => setRow(i, 'tank', e.target.value)}>
                        <option value="">{DASH}</option>
                        {opts(refs.tanks, (t) => t.code)}
                      </select>
                    </td>
                  )}
                  <td><input className="form-control" value={r.compartment} onChange={(e) => setRow(i, 'compartment', e.target.value)} /></td>
                  <td><input type="number" step="0.000001" className="form-control num" value={r.purchase_price} onChange={(e) => setRow(i, 'purchase_price', e.target.value)} /></td>
                  <td><input type="number" step="0.000001" className="form-control num" value={r.selling_price} onChange={(e) => setRow(i, 'selling_price', e.target.value)} /></td>
                  <td>
                    {rows.length > 1 && (
                      <button type="button" className="btn btn-icon" title="Remove line" aria-label="Remove line"
                              onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}>
                        <i className="bi bi-x-lg"></i>
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-muted-soft" style={{ fontSize: '0.8125rem', margin: '0.75rem 0 0' }}>
          Saving replaces all lines. Loaded quantities are recorded later on the Loading tab, once the shipment is in LOADING.
        </p>

        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}

/* ================================================================================================
 * Overview
 * ============================================================================================== */
function WorkflowStepper({ status }) {
  if (status === 'CANCELLED') {
    return <div className="alert alert-danger" role="status" style={{ margin: '1rem 1.25rem' }}>This shipment was cancelled.</div>;
  }
  const idx = flowIndex(status);
  const closed = status === 'CLOSED';
  return (
    <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', padding: '1rem 1.25rem' }}>
      {FLOW.map((name, i) => {
        const done = closed || i < idx;
        const current = !closed && i === idx;
        return (
          <div key={name} style={{ flex: '1 1 6.5rem', minWidth: '6rem' }}>
            <div style={{ height: 4, borderRadius: 2, background: done || current ? '#0B1F3A' : 'var(--border-color)', opacity: done ? 0.55 : 1 }}></div>
            <div style={{ fontSize: '0.75rem', marginTop: '0.35rem', fontWeight: current ? 600 : 400, opacity: done || current ? 1 : 0.6 }}>
              {done && <i className="bi bi-check-lg" style={{ marginRight: 2 }}></i>}{name}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function Overview({ s, directLoad, lines, fuel, order, deliveries, compliance, maintenance }) {
  const direct = s.supply_source === 'DIRECT';
  const orderLine = order?.lines?.find((l) => String(l.product) === String(s.product));
  const deliveredTotal = deliveries.filter((d) => d.status === 'APPROVED').reduce((t, d) => t + num(d.delivered_quantity), 0);
  const dispatched = s.stock_issued ? num(s.loading_quantity) : 0;
  const owned = s.truck_ownership === 'OWNED';
  const v = compliance?.vehicle;
  const d = compliance?.driver;
  const ht = compliance?.hired_truck;

  return (
    <>
      <section className="page-card">
        <SectionHeader first icon="bi-diagram-3" title="Shipment Progress" />
        <WorkflowStepper status={s.status} />
      </section>

      <section className="page-card">
        <SectionHeader first icon="bi-info-circle" title="General Information" />
        <Body>
          <KV items={[
            ['Shipment number', s.reference],
            ['Shipment type', typeLabel(s.shipment_type)],
            ['Priority', <span className={`status-pill ${priorityPill(s.priority)}`} key="p">{label(s.priority)}</span>],
            ['Sales order', s.sales_order_label || DASH],
            ['Purchase order', s.purchase_order_label || DASH],
            ['Fuel source', direct ? 'Straight from supplier to customer' : 'From our tank'],
            ...(directLoad ? [['Goods receipt', <Link key="gr" className="text-brand" to={`/procurement/receipts/${directLoad.id}`}>{directLoad.reference}</Link>]] : []),
            ['Customer', s.customer_label || DASH],
            ['Supplier', s.supplier_label || DASH],
            ['Created', fmtDT(s.created_at)],
          ]} />
        </Body>
      </section>

      <section className="page-card">
        <SectionHeader first icon="bi-signpost-split" title="Route and Location" />
        <Body>
          <KV items={[
            ['Dispatch location', s.origin || DASH],
            direct ? ['Loading depot', s.depot_label || DASH]
              : ['Origin depot / tank', `${s.depot_label || DASH} \u00b7 ${s.loading_tank_label || DASH}`],
            ['Destination', s.destination || DASH],
            ['Planned dispatch', s.planned_dispatch_date || s.loading_date || DASH],
            ['Expected delivery', fmtDT(s.expected_delivery)],
            ['Actual delivery', fmtDT(s.actual_delivery)],
            ...(s.shipment_type === 'EXPORT' ? [
              ['Destination country', s.destination_country || DASH],
              ['Consignee', s.consignee || DASH],
              ['Border crossing', s.border_crossing_label || DASH],
            ] : []),
          ]} />
        </Body>
      </section>

      <section className="page-card">
        <SectionHeader first icon="bi-droplet-half" title="Fuel / Product Details" />
        <Body>
          <KV items={[
            ['Product', s.product_label || s.product],
            ['Unit of measurement', 'Litres'],
            ['Quantity ordered', orderLine ? fmtL(orderLine.quantity) : DASH],
            ['Quantity allocated', fmtL(s.quantity)],
            ['Quantity loaded', fmtL(s.loading_quantity)],
            ['Quantity dispatched', s.stock_issued ? fmtL(dispatched) : 'Not dispatched yet'],
            ['Quantity delivered', fmtL(deliveredTotal)],
            ['Purchase price / L', fmtMoney(s.purchase_price, s.currency)],
            ['Unit selling price', fmtMoney(s.selling_price, s.currency)],
            ['Total sales value', fmtMoney(s.total_sales_value, s.currency)],
          ]} />
          <p className="text-muted-soft mt-2 mb-0" style={{ fontSize: '0.8125rem' }}>
            {direct
              ? 'No tank is used. At dispatch the server records the goods receipt from the supplier and carries the fuel as stock in transit.'
              : 'Allocation reserves fuel for this shipment. The stock movement out of the tank is only recorded when the shipment is dispatched.'}
          </p>
        </Body>
      </section>

      <section className="page-card">
        <SectionHeader first icon="bi-truck" title="Fleet and Driver"
                       subtitle={compliance ? (compliance.ready ? 'Ready' : 'Needs attention') : undefined}>
          {compliance && (
            <span className={`status-pill ${compliance.ready ? 'status-pill--success' : 'status-pill--warning'}`}>
              {compliance.ready ? 'All checks passed' : 'Checks failing'}
            </span>
          )}
        </SectionHeader>
        <Body>
          <KV items={owned ? [
            ['Ownership', 'Owned fleet'],
            ['Vehicle registration', v?.registration_number || DASH],
            ['Vehicle type', v ? `${v.truck_type || DASH}${v.make ? ` \u00b7 ${v.make} ${v.model || ''}` : ''}` : DASH],
            ['Tank capacity', v ? fmtL(v.tank_capacity) : DASH],
            ['Driver', d?.full_name || DASH],
            ['Driver contact', d?.phone || DASH],
            ['Licence', d ? `${d.licence_number || DASH}${d.licence_expiry ? ` \u00b7 expires ${d.licence_expiry}` : ''}` : DASH],
          ] : [
            ['Ownership', 'Hired truck'],
            ['Transporter', compliance?.transporter?.name || s.transporter_label || DASH],
            ['Truck registration', ht?.registration_number || DASH],
            ['Truck capacity', ht ? fmtL(ht.capacity) : DASH],
            ['Driver', ht?.driver_name || DASH],
            ['Driver contact', ht?.driver_phone || DASH],
          ]} />
        </Body>
        {compliance?.checks?.length > 0 && (
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table mb-0">
                <thead><tr><th>Compliance check</th><th>Result</th><th>Detail</th></tr></thead>
                <tbody>
                  {compliance.checks.map((c) => (
                    <tr key={c.key}>
                      <td className="cell-name">{c.label}</td>
                      <td><span className={`status-pill ${c.ok ? 'status-pill--success' : 'status-pill--danger'}`}>{c.ok ? 'OK' : 'Failed'}</span></td>
                      <td className="text-muted-soft">{c.detail || DASH}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
        {owned && s.vehicle && (
          <>
            <SectionHeader icon="bi-tools" title="Vehicle Maintenance" subtitle={`${maintenance.length} record${maintenance.length !== 1 ? 's' : ''}`} />
            {maintenance.length === 0 ? (
              <EmptyState icon="bi-tools" title="No maintenance records for this vehicle" />
            ) : (
              <div className="table-wrap">
                <div className="table-responsive">
                  <table className="table table-hover mb-0">
                    <thead>
                      <tr><th>Date</th><th>Type</th><th>Description</th><th>Provider</th><th className="text-right">Cost</th><th>Next due</th></tr>
                    </thead>
                    <tbody>
                      {maintenance.slice(0, 5).map((m) => (
                        <tr key={m.id}>
                          <td>{m.maintenance_date}</td>
                          <td>{label(m.maintenance_type)}</td>
                          <td className="text-truncate" style={{ maxWidth: 240 }}>{m.description || DASH}</td>
                          <td>{m.vendor || DASH}</td>
                          <td className="cell-num">{fmtMoney(m.cost)}</td>
                          <td>{m.next_due_date || DASH}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </>
        )}
      </section>

      <section className="page-card">
        <SectionHeader first icon="bi-list-ul" title="Compartments" subtitle={`${lines.length} line${lines.length !== 1 ? 's' : ''}`} />
        {lines.length === 0 ? (
          <EmptyState icon="bi-droplet" title="No lines" />
        ) : (
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr>
                    <th>Product</th>
                    <th>Compartment</th>
                    <th>Source tank</th>
                    <th className="text-right">Allocated</th>
                    <th className="text-right">Loaded</th>
                    <th className="text-right">Unit cost</th>
                    <th className="text-right">Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l) => (
                    <tr key={l.id}>
                      <td className="cell-name">{l.product_label || l.product}</td>
                      <td>{l.compartment || DASH}</td>
                      <td>{direct ? 'Supplier' : l.tank_label || DASH}</td>
                      <td className="cell-num">{num(l.quantity).toLocaleString()}</td>
                      <td className="cell-num">{num(l.loaded_quantity).toLocaleString()}</td>
                      <td className="cell-num">{num(l.unit_cost).toFixed(6)}</td>
                      <td className="cell-num">{fmtMoney(l.cost_total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      {fuel && fuel.expected_litres != null && (
        <section className="page-card">
          <SectionHeader first icon="bi-fuel-pump" title="Truck Fuel Variance">
            {fuel.flag && <span className="status-pill status-pill--warning">Flag</span>}
          </SectionHeader>
          <Body>
            <KV items={[
              ['Expected', `${num(fuel.expected_litres).toFixed(3)} L`],
              ['Actual', `${num(fuel.actual_litres).toFixed(3)} L`],
              ['Variance', `${num(fuel.variance_litres).toFixed(3)} L`],
              ['Variance %', `${num(fuel.variance_pct).toFixed(3)} %`],
            ]} />
          </Body>
        </section>
      )}
    </>
  );
}

/* ================================================================================================
 * Loading tab
 * ============================================================================================== */
function LoadingTab({ shipment, lines, onChanged, canEdit }) {
  const direct = shipment.supply_source === 'DIRECT';
  const [tanks, setTanks] = useState([]);
  const [rows, setRows] = useState(() => lines.map((l) => ({
    id: l.id, loaded_quantity: l.loaded_quantity || '', tank: l.tank || '', compartment: l.compartment || '',
  })));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => { api.storageTanks.listAll({ company: shipment.company }).then(setTanks).catch(() => {}); }, [shipment.company]);

  const setRow = (i, k, v) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, [k]: v } : r)));

  // Copies the allocated litres into every empty "Loaded" box and defaults the tank to the line's planned
  // tank, or the shipment's origin tank. The person still adjusts anything that differs from the real load.
  const fillFromAllocated = () => setRows((rs) => rs.map((r) => {
    const l = lines.find((x) => x.id === r.id);
    return {
      ...r,
      loaded_quantity: r.loaded_quantity || (l?.quantity ? String(l.quantity) : ''),
      tank: direct ? '' : r.tank || l?.tank || shipment.loading_tank || '',
    };
  }));

  const save = async (e) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      await api.shipments.recordLoading(shipment.id, {
        lines: rows.map((r) => ({
          id: r.id, loaded_quantity: r.loaded_quantity || 0,
          ...(r.tank ? { tank: r.tank } : {}),
          ...(r.compartment ? { compartment: r.compartment } : {}),
        })),
      });
      onChanged();
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };

  if (shipment.status !== 'LOADING') {
    return (
      <section className="page-card">
        <SectionHeader first icon="bi-box-arrow-in-down" title="Record Loading" />
        <EmptyState
          icon="bi-lock"
          title="Loading is only editable while status is LOADING"
          text={'Move the shipment to AWAITING LOADING \u2192 LOADING first.'}
        />
      </section>
    );
  }

  const totalLoaded = rows.reduce((t, r) => t + num(r.loaded_quantity), 0);

  return (
    <section className="page-card">
      <SectionHeader first icon="bi-box-arrow-in-down" title="Record Loading" subtitle={`${rows.length} line${rows.length !== 1 ? 's' : ''}`} />
      <Body>
        <p className="text-muted-soft mb-0" style={{ fontSize: '0.8125rem' }}>
          {direct
            ? 'Enter the litres the supplier actually loaded on each line'
            : 'Enter the litres actually loaded and the source tank on each line'}, then press Save loading. The shipment is
          normally loaded by itself with the planned litres; use this only when the loaded litres differ.
        </p>
      </Body>
      <form onSubmit={save}>
        <div className="table-wrap">
          <div className="table-responsive">
            <table className="table mb-0">
              <thead>
                <tr>
                  <th>Line</th>
                  <th>Product</th>
                  <th className="text-right">Allocated</th>
                  <th className="text-right">Loaded</th>
                  {!direct && <th>Tank</th>}
                  <th>Compartment</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => {
                  const l = lines.find((x) => x.id === r.id);
                  return (
                    <tr key={r.id}>
                      <td className="cell-mono">#{r.id}</td>
                      <td className="cell-name">{l?.product_label || DASH}</td>
                      <td className="cell-num">{num(l?.quantity).toLocaleString()}</td>
                      <td>
                        <input type="number" step="0.001" className="form-control num" value={r.loaded_quantity}
                               disabled={!canEdit} onChange={(e) => setRow(i, 'loaded_quantity', e.target.value)} />
                      </td>
                      {!direct && (
                        <td>
                          <select className="form-select" value={r.tank} disabled={!canEdit} onChange={(e) => setRow(i, 'tank', e.target.value)}>
                            <option value="">{DASH}</option>
                            {tanks.map((t) => <option key={t.id} value={t.id}>{t.code}</option>)}
                          </select>
                        </td>
                      )}
                      <td>
                        <input className="form-control" value={r.compartment} disabled={!canEdit}
                               onChange={(e) => setRow(i, 'compartment', e.target.value)} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={2}><strong>Total</strong></td>
                  <td className="cell-num"><strong>{num(shipment.quantity).toLocaleString()}</strong></td>
                  <td className="cell-num"><strong>{totalLoaded.toLocaleString()}</strong></td>
                  <td colSpan={direct ? 1 : 2}></td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
        {error && <div className="alert alert-danger" role="alert" style={{ margin: '1rem 1.25rem 0' }}>{error}</div>}
        {canEdit && (
          <Body>
            <button className="btn btn-primary" disabled={busy}>
              <i className="bi bi-save"></i>
              {busy ? 'Saving...' : 'Save loading'}
            </button>
            <button type="button" className="btn btn-secondary" style={{ marginLeft: '0.5rem' }} onClick={fillFromAllocated} disabled={busy}>
              <i className="bi bi-magic"></i> Fill from allocated
            </button>
          </Body>
        )}
      </form>
    </section>
  );
}

/* ================================================================================================
 * Documents tab
 * ============================================================================================== */
function DocumentsTab({ shipment, documents, onChanged, canEdit }) {
  const { notify } = useApp();
  const [showNew, setShowNew] = useState(false);
  const has = (t) => documents.some((d) => d.doc_type === t);
  const required = shipment.shipment_type === 'EXPORT' ? [...REQUIRED_DOCS, ...EXPORT_DOCS] : REQUIRED_DOCS;
  const docLabel = (t) => (DOC_TYPES.find(([v]) => v === t) || [t, label(t)])[1];

  const remove = async (d) => {
    if (!window.confirm(`Delete ${docLabel(d.doc_type)}${d.number ? ` ${d.number}` : ''}?`)) return;
    try { await api.shipmentDocuments.remove(d.id); notify('Document deleted.', 'success'); onChanged(); }
    catch (err) { notify(errorMessage(err), 'error'); }
  };

  return (
    <>
      <section className="page-card">
        <SectionHeader first icon="bi-check2-square" title="Document Checklist"
                       subtitle={`${required.filter(has).length} of ${required.length} provided`} />
        <div className="table-wrap">
          <div className="table-responsive">
            <table className="table mb-0">
              <thead><tr><th>Document</th><th>Purpose</th><th>Status</th></tr></thead>
              <tbody>
                {required.map((t) => (
                  <tr key={t}>
                    <td className="cell-name">{docLabel(t)}</td>
                    <td className="text-muted-soft">
                      {{
                        SALES_ORDER: 'Confirms the customer order',
                        STOCK_REFERENCE: 'Establishes the stock source',
                        DELIVERY_NOTE: 'Documents the delivery',
                        INVOICE: 'Customer billing',
                        VEHICLE_COMPLIANCE: 'Fleet compliance',
                        DRIVER_DOCUMENT: 'Driver compliance',
                        EXPORT_DECLARATION: 'Customs / export',
                        COMMERCIAL_INVOICE: 'Customs / export',
                        CERTIFICATE_OF_ORIGIN: 'Customs / export',
                        TRANSIT_DOC: 'Customs / export',
                      }[t] || DASH}
                    </td>
                    <td>
                      <span className={`status-pill ${has(t) ? 'status-pill--success' : 'status-pill--warning'}`}>
                        {has(t) ? 'Provided' : 'Missing'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <section className="page-card">
        <SectionHeader first icon="bi-paperclip" title="Attached Documents" subtitle={`${documents.length} file${documents.length !== 1 ? 's' : ''}`}>
          {canEdit && (
            <button className="btn btn-sm btn-primary" onClick={() => setShowNew(true)}>
              <i className="bi bi-plus-lg"></i> Attach document
            </button>
          )}
        </SectionHeader>
        {documents.length === 0 ? (
          <EmptyState icon="bi-paperclip" title="No documents attached yet" />
        ) : (
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr><th>Type</th><th>Reference</th><th>File</th><th>Notes</th><th>Added</th><th style={{ width: '4rem' }}></th></tr>
                </thead>
                <tbody>
                  {documents.map((d) => (
                    <tr key={d.id}>
                      <td className="cell-name">{docLabel(d.doc_type)}</td>
                      <td className="cell-mono">{d.number || DASH}</td>
                      <td>
                        {d.file ? <a href={d.file} target="_blank" rel="noreferrer" className="text-brand"><i className="bi bi-download"></i> Open</a> : DASH}
                      </td>
                      <td className="text-truncate" style={{ maxWidth: 240 }}>{d.notes || DASH}</td>
                      <td>{fmtDT(d.created_at)}</td>
                      <td>
                        {canEdit && (
                          <button className="btn btn-icon" title="Delete" aria-label="Delete" onClick={() => remove(d)}>
                            <i className="bi bi-trash"></i>
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      {showNew && (
        <DocumentModal
          shipment={shipment}
          onClose={() => setShowNew(false)}
          onDone={() => { setShowNew(false); notify('Document attached.', 'success'); onChanged(); }}
        />
      )}
    </>
  );
}

function DocumentModal({ shipment, onClose, onDone }) {
  const [form, setForm] = useState({ doc_type: 'SALES_ORDER', number: '', notes: '', file: null });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const submit = async (e) => {
    e.preventDefault(); setError('');
    if (!form.file) { setError('Choose the file to attach.'); return; }
    setBusy(true);
    try {
      await api.shipmentDocuments.upload({ company: shipment.company, shipment: shipment.id, ...form });
      onDone();
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title="Attach document"
      subtitle={shipment.reference}
      icon="bi-paperclip"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="documentForm" disabled={busy}>
            <i className="bi bi-upload"></i> {busy ? 'Uploading...' : 'Attach'}
          </button>
        </>
      }
    >
      <form id="documentForm" onSubmit={submit}>
        <div className="form-grid">
          <Field label="Document type" required>
            <select className="form-select" value={form.doc_type} onChange={set('doc_type')}>
              {DOC_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </Field>
          <Field label="Reference number">
            <input className="form-control" value={form.number} onChange={set('number')} />
          </Field>
          <Field label="File" required span>
            <input type="file" className="form-control" onChange={(e) => setForm((f) => ({ ...f, file: e.target.files?.[0] || null }))} />
          </Field>
          <Field label="Notes" span>
            <input className="form-control" value={form.notes} onChange={set('notes')} />
          </Field>
        </div>
        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}

/* ================================================================================================
 * Trip expenses tab: trip budget -> advance -> reconciliation
 * ============================================================================================== */
function TripExpensesTab({ shipment, advances, expenses, onChanged, canEdit, user }) {
  const hired = shipment.truck_ownership === 'HIRED';
  const [editing, setEditing] = useState(null);   // 'new' or an advance
  const active = advances.filter((a) => a.status !== 'CANCELLED');

  return (
    <>
      <section className="page-card">
        <SectionHeader first icon="bi-wallet2" title={hired ? 'Trip money paid for the hired truck' : 'Trip Budget and Driver Expenses'}
                       subtitle={`${active.length} advance${active.length !== 1 ? 's' : ''}`}>
          {canEdit && (
            <button className="btn btn-sm btn-primary" onClick={() => setEditing('new')}>
              <i className="bi bi-plus-lg"></i> New trip advance
            </button>
          )}
        </SectionHeader>
        <Body>
          <p className="text-muted-soft mb-0" style={{ fontSize: '0.8125rem' }}>
            Flow: request &rarr; approval (Approvals page) &rarr; payment &rarr; actual expenses submitted &rarr; reconciliation approved by
            a different user. Approving the reconciliation creates draft expenses for the actual spend, which are then approved and posted
            in Expenses so they reach the shipment costing.
          </p>
          {hired && (
            <p className="mt-2 mb-0" style={{ fontSize: '0.8125rem' }}>
              <strong>Hired truck:</strong> fuel, mileage, county and border fees and other money we pay for this truck come
              out of its hire charge. They are not added to the shipment cost again; we pay the haulier that much less.
              We do not pay its driver. The transport booking must be approved first, and reconcile the advance before
              you pay the haulier in full.
            </p>
          )}
        </Body>
      </section>


      {advances.length === 0 && (
        <section className="page-card">
          <EmptyState icon="bi-wallet2" title="No trip advance for this shipment"
                      text={hired ? "Create one for fuel, county and border fees or other money paid for this truck."
                        : "Create one to budget the driver's meals, accommodation, route charges and other approved trip expenses."} />
        </section>
      )}

      {advances.map((a) => (
        <TripAdvanceCard key={a.id} advance={a} shipment={shipment} expenses={expenses} canEdit={canEdit}
                         user={user} onChanged={onChanged} onEdit={() => setEditing(a)} />
      ))}

      {editing && (
        <AdvanceFormModal
          shipment={shipment}
          advance={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onDone={() => { setEditing(null); onChanged(); }}
        />
      )}
    </>
  );
}

function TripAdvanceCard({ advance: a, shipment, expenses, canEdit, user, onChanged, onEdit }) {
  const { notify } = useApp();
  const homeCcy = useCompanyCurrency(shipment.company);
  const advanceCcy = a.currency || homeCcy;
  const [attachments, setAttachments] = useState([]);
  const [modal, setModal] = useState('');   // adjust | pay | reconcile
  const [busy, setBusy] = useState(false);
  const lines = a.lines || [];

  const loadAttachments = useCallback(() => {
    api.tripAdvances.attachments(a.id).then(setAttachments).catch(() => setAttachments([]));
  }, [a.id]);
  useEffect(() => { loadAttachments(); }, [loadAttachments]);

  const act = async (fn, msg) => {
    setBusy(true);
    try { await fn(); notify(msg, 'success'); onChanged(); }
    catch (err) { notify(errorMessage(err), 'error'); }
    finally { setBusy(false); }
  };

  const attach = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const description = window.prompt('Describe this receipt / document (optional):') || '';
    await act(() => api.tripAdvances.attach(a.id, file, description), 'File attached.');
    loadAttachments();
  };

  const remove = () => {
    if (!window.confirm(`Delete draft trip advance ${a.reference}?`)) return;
    act(() => api.tripAdvances.remove(a.id), 'Trip advance deleted.');
  };

  const paidStage = ['PAID', 'RECONCILIATION_PENDING', 'RECONCILED'].includes(a.status);
  const sodBlocked = a.status === 'RECONCILIATION_PENDING' && a.reconciled_by === user?.id;
  const expenseRef = (id) => expenses.find((e) => e.id === id)?.reference;
  const hasStatutory = lines.some((l) => l.legal_basis || l.issuing_authority);

  return (
    <section className="page-card">
      <SectionHeader first icon="bi-cash-coin" title={a.reference}>
        <span className={`status-pill ${advancePill(a.status)}`}>{label(a.status)}</span>
        {advanceCcy && <span className="badge badge-neutral">{advanceCcy}</span>}
        <span className="row-actions">
          {canEdit && a.status === 'DRAFT' && (
            <>
              <button className="btn btn-sm btn-secondary" onClick={onEdit} disabled={busy}><i className="bi bi-pencil"></i> Edit</button>
              <button className="btn btn-sm btn-primary" disabled={busy}
                      onClick={() => act(() => api.tripAdvances.submit(a.id), 'Sent for approval.')}>
                <i className="bi bi-send"></i> Submit for approval
              </button>
              <button className="btn btn-sm btn-outline-danger" onClick={remove} disabled={busy}><i className="bi bi-trash"></i></button>
            </>
          )}
          {canEdit && a.status === 'AWAITING_APPROVAL' && (
            <button className="btn btn-sm btn-secondary" onClick={() => setModal('adjust')} disabled={busy}>
              <i className="bi bi-sliders"></i> Adjust approved amounts
            </button>
          )}
          {canEdit && a.status === 'APPROVED' && (
            <button className="btn btn-sm btn-primary" onClick={() => setModal('pay')} disabled={busy}>
              <i className="bi bi-cash"></i> Record payment
            </button>
          )}
          {canEdit && a.status === 'PAID' && (
            <button className="btn btn-sm btn-primary" onClick={() => setModal('reconcile')} disabled={busy}>
              <i className="bi bi-clipboard-check"></i> Submit actual expenses
            </button>
          )}
          {canEdit && a.status === 'RECONCILIATION_PENDING' && (
            <>
              <button className="btn btn-sm btn-secondary" onClick={() => setModal('reconcile')} disabled={busy}>
                <i className="bi bi-pencil"></i> Revise
              </button>
              <button className="btn btn-sm btn-primary" disabled={busy || sodBlocked}
                      title={sodBlocked ? 'You submitted this reconciliation, so another user must approve it.' : undefined}
                      onClick={() => {
                        if (!window.confirm(`Approve the reconciliation of ${a.reference}? Draft expenses will be created for the actual spend.`)) return;
                        act(() => api.tripAdvances.approveReconciliation(a.id), 'Reconciliation approved. Draft expenses created.');
                      }}>
                <i className="bi bi-check-lg"></i> Approve
              </button>
              <button className="btn btn-sm btn-outline-danger" disabled={busy || sodBlocked}
                      title={sodBlocked ? 'You submitted this reconciliation, so another user must decide it.' : undefined}
                      onClick={() => {
                        const reason = window.prompt('Why is the reconciliation being rejected?');
                        if (reason === null) return;
                        act(() => api.tripAdvances.rejectReconciliation(a.id, reason), 'Reconciliation sent back.');
                      }}>
                <i className="bi bi-x-lg"></i> Reject
              </button>
            </>
          )}
        </span>
      </SectionHeader>

      <Body>
        <KV items={[
          ['Person receiving the advance', `${a.recipient_name || DASH}${a.recipient_phone ? ` \u00b7 ${a.recipient_phone}` : ''}`],
          ['Payment method', label(a.payment_method)],
          ['Payment reference', a.payment_reference || DASH],
          ['Paid on', fmtDT(a.paid_at)],
          ['Total requested', fmtMoney(a.total)],
          ['Total approved', a.status === 'DRAFT' || a.status === 'AWAITING_APPROVAL' ? DASH : fmtMoney(a.approved_total)],
          ...(a.notes ? [['Notes', a.notes]] : []),
        ]} />
        {a.status === 'AWAITING_APPROVAL' && (
          <div className="alert alert-info mt-3 mb-0" role="status">
            Awaiting approval. The approver decides on the <Link to="/approvals" className="text-brand">Approvals page</Link>.
          </div>
        )}
      </Body>

      <div className="table-wrap">
        <div className="table-responsive">
          <table className="table table-hover mb-0">
            <thead>
              <tr>
                <th>Expense category</th>
                <th>Description</th>
                <th className="text-right">Budget</th>
                <th className="text-right">Requested</th>
                <th className="text-right">Approved</th>
                <th className="text-right">Actual</th>
                <th>Receipt</th>
                {hasStatutory && <th>Legal basis / authority</th>}
                {a.status === 'RECONCILED' && <th>Expense</th>}
              </tr>
            </thead>
            <tbody>
              {lines.map((l) => (
                <tr key={l.id}>
                  <td className="cell-name">{l.category_label || l.category}</td>
                  <td>{l.description || DASH}</td>
                  <td className="cell-num">{fmtMoney(l.budget_amount)}</td>
                  <td className="cell-num">{fmtMoney(l.requested_amount)}</td>
                  <td className="cell-num">{['DRAFT', 'AWAITING_APPROVAL'].includes(a.status) && !num(l.approved_amount) ? DASH : fmtMoney(l.approved_amount)}</td>
                  <td className="cell-num">{paidStage && a.status !== 'PAID' ? fmtMoney(l.actual_amount) : DASH}</td>
                  <td className="cell-mono">{l.receipt_no || DASH}</td>
                  {hasStatutory && <td>{[l.legal_basis, l.issuing_authority].filter(Boolean).join(' \u00b7 ') || DASH}</td>}
                  {a.status === 'RECONCILED' && <td className="cell-mono">{l.expense ? (expenseRef(l.expense) || `#${l.expense}`) : DASH}</td>}
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={2}><strong>Total</strong></td>
                <td className="cell-num"><strong>{fmtMoney(lines.reduce((t, l) => t + num(l.budget_amount), 0))}</strong></td>
                <td className="cell-num"><strong>{fmtMoney(a.total)}</strong></td>
                <td className="cell-num"><strong>{fmtMoney(a.approved_total)}</strong></td>
                <td className="cell-num"><strong>{paidStage && a.status !== 'PAID' ? fmtMoney(a.actual_total) : DASH}</strong></td>
                <td colSpan={1 + (hasStatutory ? 1 : 0) + (a.status === 'RECONCILED' ? 1 : 0)}></td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>

      {paidStage && (
        <>
          <SectionHeader icon="bi-arrow-left-right" title="Trip Advance Reconciliation"
                         subtitle={a.status === 'RECONCILIATION_PENDING' ? 'Awaiting reconciliation approval' : undefined} />
          <Body>
            <KV items={[
              ['Advance issued', fmtMoney(a.paid_amount)],
              ['Actual approved expenses', a.status === 'PAID' ? DASH : fmtMoney(a.actual_total)],
              [num(a.balance_to_return) >= 0 ? 'Amount to return' : 'Owed to the employee',
                a.status === 'PAID' ? DASH : fmtMoney(Math.abs(num(a.balance_to_return)))],
              ['Returned so far', a.status === 'PAID' ? DASH : `${fmtMoney(a.returned_amount)}${a.return_reference ? ` \u00b7 ${a.return_reference}` : ''}`],
              ...(a.reconciliation_notes ? [['Reconciliation notes', a.reconciliation_notes]] : []),
            ]} />
          </Body>
        </>
      )}

      <SectionHeader icon="bi-paperclip" title="Receipts and Supporting Documents" subtitle={`${attachments.length} file${attachments.length !== 1 ? 's' : ''}`}>
        {canEdit && a.status !== 'RECONCILED' && (
          <label className="btn btn-sm btn-secondary" style={{ margin: 0, cursor: 'pointer' }}>
            <i className="bi bi-upload"></i> Attach receipt
            <input type="file" hidden onChange={attach} />
          </label>
        )}
      </SectionHeader>
      {attachments.length === 0 ? (
        <Body><span className="text-muted-soft">Keep receipts for the expenses, including receipts for statutory charges.</span></Body>
      ) : (
        <Body>
          <ul style={{ margin: 0, paddingLeft: '1.1rem' }}>
            {attachments.map((f) => (
              <li key={f.id}>
                <a href={f.file} target="_blank" rel="noreferrer" className="text-brand">{f.description || `Document ${f.id}`}</a>
                <span className="text-muted-soft"> &middot; {fmtDT(f.at)}</span>
              </li>
            ))}
          </ul>
        </Body>
      )}

      {modal === 'adjust' && (
        <AdjustModal advance={a} onClose={() => setModal('')} onDone={() => { setModal(''); onChanged(); }} />
      )}
      {modal === 'pay' && (
        <PayModal advance={a} shipment={shipment} onClose={() => setModal('')} onDone={() => { setModal(''); onChanged(); }} />
      )}
      {modal === 'reconcile' && (
        <ReconcileModal advance={a} onClose={() => setModal('')} onDone={() => { setModal(''); onChanged(); }} />
      )}
    </section>
  );
}

const emptyAdvLine = () => ({ category: '', description: '', budget_amount: '', requested_amount: '', legal_basis: '', issuing_authority: '' });

/** The shipment company's own currency (what a trip advance is in when none is chosen). */
function useCompanyCurrency(companyId) {
  const { user } = useAuth();
  return (user?.companies || []).find((c) => String(c.id) === String(companyId))?.currency || '';
}

function AdvanceFormModal({ shipment, advance, onClose, onDone }) {
  const homeCcy = useCompanyCurrency(shipment.company);
  const [currencies, setCurrencies] = useState([]);
  useEffect(() => { api.currencies.listAll().then(setCurrencies).catch(() => {}); }, []);
  const [cats, setCats] = useState([]);
  const [drivers, setDrivers] = useState([]);
  const [form, setForm] = useState(() => ({
    recipient: idStr(advance ? advance.recipient : shipment.driver),
    recipient_name: advance?.recipient_name || '',
    recipient_phone: advance?.recipient_phone || '',
    payment_method: advance?.payment_method || 'CASH',
    currency: advance?.currency || '',
    notes: advance?.notes || '',
  }));
  const [lines, setLines] = useState(() => (advance?.lines?.length ? advance.lines.map((l) => ({
    category: idStr(l.category), description: l.description || '', budget_amount: zeroToBlank(l.budget_amount),
    requested_amount: zeroToBlank(l.requested_amount), legal_basis: l.legal_basis || '', issuing_authority: l.issuing_authority || '',
  })) : [emptyAdvLine()]));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const setLine = (i, k, v) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, [k]: v } : l)));

  useEffect(() => {
    api.expenseCategories.listAll().then(setCats).catch(() => {});
    api.drivers.listAll({ company: shipment.company }).then((d) => {
      setDrivers(d);
      // new advance: default the recipient to the assigned driver
      if (!advance && shipment.driver) {
        const drv = d.find((x) => x.id === shipment.driver);
        if (drv) setForm((f) => ({ ...f, recipient_name: f.recipient_name || drv.full_name, recipient_phone: f.recipient_phone || drv.phone || '' }));
      }
    }).catch(() => {});
  }, [shipment.company, shipment.driver, advance]);

  const pickRecipient = (e) => {
    const drv = drivers.find((x) => String(x.id) === e.target.value);
    setForm((f) => ({
      ...f, recipient: e.target.value,
      recipient_name: drv ? drv.full_name : f.recipient_name,
      recipient_phone: drv ? (drv.phone || '') : f.recipient_phone,
    }));
  };

  const totalReq = lines.reduce((t, l) => t + num(l.requested_amount), 0);
  const totalBud = lines.reduce((t, l) => t + num(l.budget_amount), 0);

  const submit = async (e) => {
    e.preventDefault(); setError('');
    if (!form.recipient_name.trim()) { setError('Enter the person receiving the advance.'); return; }
    const used = lines.filter((l) => l.category || l.requested_amount || l.budget_amount);
    if (!used.length) { setError('Add at least one budget line.'); return; }
    if (used.some((l) => !l.category || !(num(l.requested_amount) > 0))) {
      setError('Every line needs an expense category and a requested amount above zero.'); return;
    }
    setBusy(true);
    try {
      const body = {
        shipment: shipment.id,
        recipient: orNull(form.recipient),
        recipient_name: form.recipient_name,
        recipient_phone: form.recipient_phone,
        payment_method: form.payment_method,
        ...(form.currency || homeCcy ? { currency: form.currency || homeCcy } : {}),
        notes: form.notes,
        lines: used.map((l) => ({
          category: l.category, description: l.description, budget_amount: l.budget_amount || 0,
          requested_amount: l.requested_amount || 0, legal_basis: l.legal_basis, issuing_authority: l.issuing_authority,
        })),
      };
      if (advance) await api.tripAdvances.update(advance.id, body);
      else await api.tripAdvances.create(body);
      onDone();
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title={advance ? `Edit ${advance.reference}` : 'New trip advance'}
      subtitle={shipment.reference}
      icon="bi-wallet2"
      size="xl"
      wide
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="advanceForm" disabled={busy}>
            <i className="bi bi-save"></i> {busy ? 'Saving...' : 'Save'}
          </button>
        </>
      }
    >
      <WideModalStyle formId="advanceForm" />
      <form id="advanceForm" onSubmit={submit}>
        <div className="form-grid">
          <Field label="Driver (optional)">
            <select className="form-select" value={form.recipient} onChange={pickRecipient}>
              <option value="">{DASH}</option>
              {drivers.map((d) => <option key={d.id} value={d.id}>{d.full_name}</option>)}
            </select>
          </Field>
          <Field label="Person receiving the advance" required>
            <input className="form-control" value={form.recipient_name} onChange={set('recipient_name')} />
          </Field>
          <Field label="Phone">
            <input className="form-control" value={form.recipient_phone} onChange={set('recipient_phone')} />
          </Field>
          <Field label="Payment method">
            <select className="form-select" value={form.payment_method} onChange={set('payment_method')}>
              <option value="CASH">Cash</option>
              <option value="MPESA">M-Pesa</option>
              <option value="BANK">Bank transfer</option>
            </select>
          </Field>
          <Field label="Currency of all amounts" required>
            <select className="form-select" value={form.currency || homeCcy} onChange={set('currency')}>
              {!homeCcy && <option value="">Company currency</option>}
              {currencies.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}
            </select>
          </Field>
          <Field label="Notes" span>
            <input className="form-control" value={form.notes} onChange={set('notes')} />
          </Field>
        </div>

        <h6 className="modal-section-title d-flex justify-content-between align-items-center">
          <span><i className="bi bi-list-ul" aria-hidden="true"></i>Budget lines</span>
          <button type="button" className="btn btn-sm btn-secondary" onClick={() => setLines((ls) => [...ls, emptyAdvLine()])}>
            <i className="bi bi-plus-lg"></i> Add line
          </button>
        </h6>
        <div className="table-responsive">
          <table className="table mb-0">
            <thead>
              <tr>
                <th>Expense category</th>
                <th>Description</th>
                <th className="text-right">Budget</th>
                <th className="text-right">Requested</th>
                <th>Legal basis</th>
                <th>Issuing authority</th>
                <th style={{ width: '3rem' }}></th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={i}>
                  <td>
                    <select className="form-select" value={l.category} onChange={(e) => setLine(i, 'category', e.target.value)}>
                      <option value="">{DASH}</option>
                      {cats.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                  </td>
                  <td><input className="form-control" value={l.description} onChange={(e) => setLine(i, 'description', e.target.value)} /></td>
                  <td><input type="number" min="0" step="0.01" className="form-control num" value={l.budget_amount} onChange={(e) => setLine(i, 'budget_amount', e.target.value)} /></td>
                  <td><input type="number" min="0" step="0.01" className="form-control num" value={l.requested_amount} onChange={(e) => setLine(i, 'requested_amount', e.target.value)} /></td>
                  <td><input className="form-control" placeholder="Statutory charges only" value={l.legal_basis} onChange={(e) => setLine(i, 'legal_basis', e.target.value)} /></td>
                  <td><input className="form-control" value={l.issuing_authority} onChange={(e) => setLine(i, 'issuing_authority', e.target.value)} /></td>
                  <td>
                    {lines.length > 1 && (
                      <button type="button" className="btn btn-icon" aria-label="Remove line" onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>
                        <i className="bi bi-x-lg"></i>
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={2}><strong>Total</strong></td>
                <td className="cell-num"><strong>{fmtMoney(totalBud)}</strong></td>
                <td className="cell-num"><strong>{fmtMoney(totalReq)}</strong></td>
                <td colSpan={3}></td>
              </tr>
            </tfoot>
          </table>
        </div>
        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}

function AdjustModal({ advance, onClose, onDone }) {
  const [vals, setVals] = useState(() => Object.fromEntries((advance.lines || []).map((l) => [l.id, String(num(l.approved_amount) || num(l.requested_amount))])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e) => {
    e.preventDefault(); setError(''); setBusy(true);
    try {
      await api.tripAdvances.adjust(advance.id, (advance.lines || []).map((l) => ({ id: l.id, approved_amount: vals[l.id] || 0 })));
      onDone();
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title="Adjust approved amounts"
      subtitle={`${advance.reference} \u00b7 amounts can be reduced, not increased`}
      icon="bi-sliders"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="adjustForm" disabled={busy}>{busy ? 'Saving...' : 'Save'}</button>
        </>
      }
    >
      <form id="adjustForm" onSubmit={submit}>
        <div className="table-responsive">
          <table className="table mb-0">
            <thead><tr><th>Expense category</th><th className="text-right">Requested</th><th className="text-right">Approved</th></tr></thead>
            <tbody>
              {(advance.lines || []).map((l) => (
                <tr key={l.id}>
                  <td className="cell-name">{l.category_label || l.category}</td>
                  <td className="cell-num">{fmtMoney(l.requested_amount)}</td>
                  <td>
                    <input type="number" min="0" max={l.requested_amount} step="0.01" className="form-control num"
                           value={vals[l.id]} onChange={(e) => setVals((v) => ({ ...v, [l.id]: e.target.value }))} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-muted-soft mt-2 mb-0" style={{ fontSize: '0.8125rem' }}>
          Saving does not approve the advance. Approve it on the Approvals page after adjusting.
        </p>
        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}

function PayModal({ advance, shipment, onClose, onDone }) {
  const homeCcy = useCompanyCurrency(shipment.company);
  const advanceCcy = advance.currency || homeCcy;
  const [banks, setBanks] = useState([]);
  const payingBanks = banks.filter((b) => !advanceCcy || b.currency === advanceCcy);
  const [form, setForm] = useState({
    payment_method: advance.payment_method || 'CASH', bank_account: '', payment_reference: '',
    recipient_name: advance.recipient_name || '', recipient_phone: advance.recipient_phone || '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  useEffect(() => { api.bankAccounts.listAll({ company: shipment.company }).then(setBanks).catch(() => {}); }, [shipment.company]);

  const submit = async (e) => {
    e.preventDefault(); setError('');
    if (form.payment_method !== 'CASH' && !form.payment_reference.trim()) { setError('Enter the M-Pesa / bank payment reference.'); return; }
    setBusy(true);
    try {
      await api.tripAdvances.pay(advance.id, { ...form, bank_account: orNull(form.bank_account) });
      onDone();
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title="Record advance payment"
      subtitle={`${advance.reference} \u00b7 ${fmtMoney(advance.approved_total, advanceCcy)}`}
      icon="bi-cash"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="payForm" disabled={busy}>
            <i className="bi bi-check-lg"></i> {busy ? 'Saving...' : 'Record payment'}
          </button>
        </>
      }
    >
      <form id="payForm" onSubmit={submit}>
        <div className="form-grid">
          <Field label="Person receiving the advance" required>
            <input className="form-control" value={form.recipient_name} onChange={set('recipient_name')} />
          </Field>
          <Field label="Phone">
            <input className="form-control" value={form.recipient_phone} onChange={set('recipient_phone')} />
          </Field>
          <Field label="Payment method" required>
            <select className="form-select" value={form.payment_method} onChange={set('payment_method')}>
              <option value="CASH">Cash</option>
              <option value="MPESA">M-Pesa</option>
              <option value="BANK">Bank transfer</option>
            </select>
          </Field>
          <Field label={`Paid from account${advanceCcy ? ` (${advanceCcy})` : ''}`} required>
            <select className="form-select" value={form.bank_account} onChange={set('bank_account')} required>
              <option value="">{banks.length && !payingBanks.length ? `No ${advanceCcy} account` : DASH}</option>
              {payingBanks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </Field>
          <Field label="Payment reference" required={form.payment_method !== 'CASH'} span>
            <input className="form-control" value={form.payment_reference} onChange={set('payment_reference')} />
          </Field>
        </div>
        <p className="text-muted-soft mt-2 mb-0" style={{ fontSize: '0.8125rem' }}>
          This records who was paid, how and when. The ledger entry is created later, when the actual expenses are posted.
        </p>
        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}

function ReconcileModal({ advance, onClose, onDone }) {
  const [rows, setRows] = useState(() => (advance.lines || []).map((l) => ({
    id: l.id, label: l.category_label || l.category, approved: l.approved_amount,
    actual_amount: String(num(l.actual_amount) || ''), receipt_no: l.receipt_no || '',
    legal_basis: l.legal_basis || '', issuing_authority: l.issuing_authority || '',
  })));
  const [returned, setReturned] = useState(String(num(advance.returned_amount) || ''));
  const [returnRef, setReturnRef] = useState(advance.return_reference || '');
  const [notes, setNotes] = useState(advance.status === 'RECONCILIATION_PENDING' ? (advance.reconciliation_notes || '') : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const setRow = (i, k, v) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, [k]: v } : r)));

  const actualTotal = rows.reduce((t, r) => t + num(r.actual_amount), 0);
  const balance = num(advance.paid_amount) - actualTotal;

  const submit = async (e) => {
    e.preventDefault(); setError(''); setBusy(true);
    try {
      await api.tripAdvances.submitReconciliation(advance.id, {
        lines: rows.map((r) => ({
          id: r.id, actual_amount: r.actual_amount || 0, receipt_no: r.receipt_no,
          legal_basis: r.legal_basis, issuing_authority: r.issuing_authority,
        })),
        returned_amount: returned || 0,
        return_reference: returnRef,
        notes,
      });
      onDone();
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title="Trip expense reconciliation"
      subtitle={`${advance.reference} \u00b7 advance issued ${fmtMoney(advance.paid_amount)}`}
      icon="bi-clipboard-check"
      size="xl"
      wide
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="reconcileForm" disabled={busy}>
            <i className="bi bi-send"></i> {busy ? 'Submitting...' : 'Submit for approval'}
          </button>
        </>
      }
    >
      <WideModalStyle formId="reconcileForm" />
      <form id="reconcileForm" onSubmit={submit}>
        <div className="table-responsive">
          <table className="table mb-0">
            <thead>
              <tr>
                <th>Expense</th>
                <th className="text-right">Advance (approved)</th>
                <th className="text-right">Actual</th>
                <th>Receipt no.</th>
                <th>Legal basis</th>
                <th>Issuing authority</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={r.id}>
                  <td className="cell-name">{r.label}</td>
                  <td className="cell-num">{fmtMoney(r.approved)}</td>
                  <td><input type="number" min="0" step="0.01" className="form-control num" value={r.actual_amount} onChange={(e) => setRow(i, 'actual_amount', e.target.value)} /></td>
                  <td><input className="form-control" value={r.receipt_no} onChange={(e) => setRow(i, 'receipt_no', e.target.value)} /></td>
                  <td><input className="form-control" value={r.legal_basis} onChange={(e) => setRow(i, 'legal_basis', e.target.value)} /></td>
                  <td><input className="form-control" value={r.issuing_authority} onChange={(e) => setRow(i, 'issuing_authority', e.target.value)} /></td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td><strong>Total</strong></td>
                <td className="cell-num"><strong>{fmtMoney(advance.paid_amount)}</strong></td>
                <td className="cell-num"><strong>{fmtMoney(actualTotal)}</strong></td>
                <td colSpan={3}></td>
              </tr>
            </tfoot>
          </table>
        </div>

        <div className={`alert ${balance < 0 ? 'alert-danger' : 'alert-info'} mt-3`} role="status">
          {balance >= 0
            ? `Amount to return: ${fmtMoney(balance)}`
            : `The actual expenses are ${fmtMoney(Math.abs(balance))} more than the advance (owed to the employee).`}
        </div>

        <div className="form-grid">
          <Field label="Cash returned so far">
            <input type="number" min="0" step="0.01" className="form-control num" value={returned} onChange={(e) => setReturned(e.target.value)} />
          </Field>
          <Field label="Return reference (M-Pesa / receipt)">
            <input className="form-control" value={returnRef} onChange={(e) => setReturnRef(e.target.value)} />
          </Field>
          <Field label="Notes" span>
            <input className="form-control" value={notes} onChange={(e) => setNotes(e.target.value)} />
          </Field>
        </div>
        <p className="text-muted-soft mt-2 mb-0" style={{ fontSize: '0.8125rem' }}>
          Attach the receipts on the advance after submitting. Another user approves the reconciliation.
        </p>
        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}

/* ================================================================================================
 * Delivery tab (delivery confirmation)
 * ============================================================================================== */
function DeliveryTab({ shipment, order, deliveries, lines, compliance, onChanged, canEdit }) {
  const { user } = useAuth();
  const { notify, activeCompanyObj } = useApp();
  const [showNew, setShowNew] = useState(false);
  const [noteBusy, setNoteBusy] = useState(null);

  // A printable delivery note for one delivery: truck, driver, litres, and signature lines for the driver and the receiver.
  const downloadNote = async (d) => {
    setNoteBusy(d.id);
    try {
      const [{ buildDeliveryNotePdf }, haulier] = await Promise.all([
        import('../../utils/documentPdfs'),                    // loaded only when needed
        shipment.truck_ownership === 'HIRED' ? api.shipments.haulier(shipment.id).catch(() => null) : Promise.resolve(null),
      ]);
      const company = activeCompanyObj && (!shipment.company || String(activeCompanyObj.id) === String(shipment.company))
        ? activeCompanyObj : { name: shipment.company_label || '' };
      const role = user?.role_name || user?.role || '';
      const who = [user?.name || user?.username, role && `(${role})`].filter(Boolean).join(' ');
      const { doc } = await buildDeliveryNotePdf({ delivery: d, shipment, lines, compliance, haulier, company }, { generatedBy: who });
      doc.save(`DeliveryNote_${d.delivery_note_no || d.reference}.pdf`);
    } catch (err) {
      console.error('Delivery note PDF error:', err);
      notify('Failed to generate the delivery note.', 'error');
    } finally { setNoteBusy(null); }
  };
  const lastNote = [...deliveries].reverse().find((d) => d.status === 'APPROVED') || null;
  const orderLine = order?.lines?.find((l) => String(l.product) === String(shipment.product));
  const dispatched = shipment.stock_issued ? num(shipment.loading_quantity) : 0;
  const active = deliveries.filter((d) => ['APPROVED', 'PENDING_APPROVAL'].includes(d.status));
  const received = active.reduce((t, d) => t + num(d.delivered_quantity), 0);
  const approved = deliveries.filter((d) => d.status === 'APPROVED').reduce((t, d) => t + num(d.delivered_quantity), 0);
  const discrepancy = dispatched - received;
  const hasFinal = deliveries.some((d) => d.is_final && d.status === 'APPROVED');
  const pending = deliveries.some((d) => d.status === 'PENDING_APPROVAL');
  const hasNoteNo = deliveries.some((d) => d.delivery_note_no);
  const hasFiles = deliveries.some((d) => d.pod_file || d.receiver_signature);

  return (
    <>
      <section className="page-card">
        <SectionHeader first icon="bi-clipboard2-check" title="Delivery Confirmation">
          {lastNote && (
            <button className="btn btn-sm btn-secondary" onClick={() => downloadNote(lastNote)} disabled={noteBusy === lastNote.id}
                    title="Print the delivery note for the latest delivery">
              <i className="bi bi-file-earmark-pdf"></i> {noteBusy === lastNote.id ? 'Preparing...' : 'Delivery note (PDF)'}
            </button>
          )}
          {canEdit && ['DISPATCHED', 'IN_TRANSIT', 'ARRIVED'].includes(shipment.status) && (
            <button className="btn btn-sm btn-primary" onClick={() => setShowNew(true)}>
              <i className="bi bi-plus-lg"></i> Record delivery
            </button>
          )}
        </SectionHeader>
        <Body>
          <KV items={[
            ['Shipment reference', shipment.reference],
            ['Ordered quantity', orderLine ? fmtL(orderLine.quantity) : DASH],
            ['Allocated quantity', fmtL(shipment.quantity)],
            ['Dispatched quantity', shipment.stock_issued ? fmtL(dispatched) : 'Not dispatched yet'],
            ['Received quantity (confirmed)', fmtL(approved)],
            ['Delivery discrepancy', shipment.stock_issued ? fmtL(discrepancy) : DASH],
            ['Final delivery', hasFinal ? 'Recorded' : 'Not yet'],
          ]} />
          {shipment.stock_issued && Math.abs(discrepancy) > 0.0005 && (
            <div className="alert alert-warning mt-3 mb-0" role="status">
              {discrepancy > 0
                ? `${fmtL(discrepancy)} of the dispatched quantity is not yet confirmed as received.`
                : 'More was received than was dispatched. Check the quantities.'}
              {' '}The shipment cannot be marked delivered until the final delivery is recorded
              {pending ? ' and the variance awaiting approval is decided.' : '.'}
            </div>
          )}
          {!['DISPATCHED', 'IN_TRANSIT', 'ARRIVED'].includes(shipment.status) && !hasFinal && (
            <p className="text-muted-soft mt-2 mb-0" style={{ fontSize: '0.8125rem' }}>
              Deliveries are recorded once the shipment is on its way. Recording one marks it arrived, and the final one marks it delivered.
            </p>
          )}
        </Body>

        <SectionHeader icon="bi-geo-alt" title="Deliveries" subtitle={`${deliveries.length} deliver${deliveries.length !== 1 ? 'ies' : 'y'}`} />
        {deliveries.length === 0 ? (
          <EmptyState icon="bi-geo-alt" title="No deliveries yet" />
        ) : (
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr>
                    <th>Reference</th>
                    <th>Date</th>
                    <th>Received by</th>
                    {hasNoteNo && <th>Delivery note</th>}
                    <th className="text-right">Delivered</th>
                    <th className="text-right">Shortage</th>
                    <th className="text-right">Shortage %</th>
                    {hasFiles && <th>Documents</th>}
                    <th>Final</th>
                    <th>Status</th>
                    <th style={{ width: '3rem' }}></th>
                  </tr>
                </thead>
                <tbody>
                  {deliveries.map((d) => (
                    <tr key={d.id}>
                      <td className="cell-mono text-brand fw-600">{d.reference}</td>
                      <td>{d.delivery_date}</td>
                      <td>
                        {d.received_by || DASH}
                        {d.receiver_contact && <div className="text-muted-soft" style={{ fontSize: '0.75rem' }}>{d.receiver_contact}</div>}
                      </td>
                      {hasNoteNo && <td className="cell-mono">{d.delivery_note_no || DASH}</td>}
                      <td className="cell-num">{num(d.delivered_quantity).toLocaleString()}</td>
                      <td className="cell-num">{num(d.shortage_litres).toLocaleString()}</td>
                      <td className="cell-num">{num(d.shortage_pct).toFixed(3)}%</td>
                      {hasFiles && (
                        <td>
                          {d.pod_file && <a href={d.pod_file} target="_blank" rel="noreferrer" className="text-brand">Signed note</a>}
                          {d.pod_file && d.receiver_signature && ' \u00b7 '}
                          {d.receiver_signature && <a href={d.receiver_signature} target="_blank" rel="noreferrer" className="text-brand">Signature</a>}
                          {!d.pod_file && !d.receiver_signature && DASH}
                        </td>
                      )}
                      <td>{d.is_final ? <span className="status-pill status-pill--success">Final</span> : DASH}</td>
                      <td>
                        <span className={`status-pill ${d.status === 'APPROVED' ? 'status-pill--success' : d.status === 'REJECTED' ? 'status-pill--danger' : 'status-pill--warning'}`}>
                          {label(d.status)}
                        </span>
                      </td>
                      <td>
                        {d.status !== 'REJECTED' && (
                          <button className="btn btn-icon" title="Delivery note (PDF)" aria-label="Delivery note (PDF)"
                                  onClick={() => downloadNote(d)} disabled={noteBusy === d.id}>
                            <i className={noteBusy === d.id ? 'bi bi-hourglass-split' : 'bi bi-file-earmark-pdf'}></i>
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      {showNew && (
        <NewDeliveryModal
          shipment={shipment}
          dispatched={dispatched}
          received={received}
          onClose={() => setShowNew(false)}
          onDone={() => { setShowNew(false); onChanged(); }}
        />
      )}
    </>
  );
}

/**
 * Four entries: received quantity, actual delivery date, receiver name and contact.
 * When the whole quantity in transit is received, it is the final delivery automatically. Only when less is received
 * one tick appears: is the rest still coming (default), or is it lost / short (final delivery)?
 */
function NewDeliveryModal({ shipment, dispatched, received, onClose, onDone }) {
  const { notify } = useApp();
  const [form, setForm] = useState({
    delivered_quantity: '', delivery_date: todayISO(), received_by: '', receiver_contact: '',
  });
  const [noMore, setNoMore] = useState(false);     // only matters when less than the quantity in transit is received
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldErr, setFieldErr] = useState({});
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const remaining = dispatched - received;
  const entered = num(form.delivered_quantity);
  const short = entered > 0 && remaining - entered > 0.0005;
  const isFinal = entered > 0 && (!short || noMore);
  const shortage = short && noMore ? remaining - entered : 0;
  const shortagePct = dispatched ? (shortage / dispatched) * 100 : 0;

  const submit = async (e) => {
    e.preventDefault(); setError(''); setFieldErr({});
    if (!form.received_by.trim()) { setError('Enter the name of the customer representative who received the fuel.'); return; }
    setBusy(true);
    try {
      const dv = await api.shipments.recordDelivery(shipment.id, { ...form, is_final: isFinal });
      if (dv?.status === 'PENDING_APPROVAL') notify('Delivery recorded. The shortage needs approval before it is confirmed.', 'success');
      onDone();
    } catch (err) { setError(errorMessage(err)); setFieldErr(fieldErrors(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title="Delivery confirmation"
      subtitle={shipment.reference}
      icon="bi-geo-alt"
      size="lg"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="deliveryForm" disabled={busy}>
            <i className="bi bi-save"></i>
            {busy ? 'Recording...' : 'Record delivery'}
          </button>
        </>
      }
    >
      <form id="deliveryForm" onSubmit={submit}>
        <KV items={[
          ['Dispatched quantity', fmtL(dispatched)],
          ['Already confirmed', fmtL(received)],
          ['Still in transit', fmtL(remaining)],
        ]} />

        <div className="form-grid mt-3">
          <Field label="Received quantity (L)" required err={fieldErr.delivered_quantity}>
            <input type="number" step="0.001" className="form-control num" value={form.delivered_quantity}
                   onChange={set('delivered_quantity')} required />
          </Field>
          <Field label="Actual delivery date" required err={fieldErr.delivery_date}>
            <input type="date" className="form-control" value={form.delivery_date} onChange={set('delivery_date')} required />
          </Field>
          <Field label="Receiver name (customer representative)" required err={fieldErr.received_by}>
            <input className="form-control" value={form.received_by} onChange={set('received_by')} required />
          </Field>
          <Field label="Receiver contact" err={fieldErr.receiver_contact}>
            <input className="form-control" value={form.receiver_contact} onChange={set('receiver_contact')} />
          </Field>
        </div>

        {short && (
          <div className="alert alert-warning mt-3 mb-0" role="status">
            <div>
              <div>{fmtL(remaining - entered)} less than the quantity in transit.</div>
              <label className="form-check mt-2 mb-0">
                <input type="checkbox" checked={noMore} onChange={(e) => setNoMore(e.target.checked)} />{' '}
                No more fuel is coming: this is a shortage
              </label>
              <div className="mt-1">
                {noMore
                  ? `Shortage: ${fmtL(shortage)} (${shortagePct.toFixed(3)}%). Above the company tolerance it needs approval first.`
                  : 'Left unticked, the rest stays in transit and you record it later.'}
              </div>
            </div>
          </div>
        )}
        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}

/* ================================================================================================
 * Financial summary tab
 * ============================================================================================== */

/**
 * Money statement: every amount of the shipment in its own currency and in the entity currency.
 * Calculated by the server (GET /shipments/:id/financials/). Estimated purchase order costs show as "NOT POSTED"
 * until they are posted as draft expenses with the button below, then approved and posted in Expenses.
 */
function MoneyStatement({ shipment, expenses, advances, onChanged, canEdit }) {
  const { notify } = useApp();
  const [f, setF] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    api.shipments.financials(shipment.id)
      .then((d) => { if (alive) { setF(d); setError(''); } })
      .catch((e) => { if (alive) setError(errorMessage(e)); });
    return () => { alive = false; };
  }, [shipment.id, shipment.updated_at, expenses, advances]);

  const importCosts = async () => {
    setBusy(true);
    try {
      const r = await api.shipments.importPoCosts(shipment.id);
      notify(`${r.created.length} draft expense(s) created. Approve and post them in Expenses so they reach the costing.`, 'success');
      onChanged();
    } catch (e) { notify(errorMessage(e), 'error'); }
    finally { setBusy(false); }
  };

  const exportXlsx = async () => {
    try { await api.shipments.exportFinancials(shipment.id); }
    catch (e) { notify(errorMessage(e), 'error'); }
  };

  if (error) return <div className="alert alert-danger" role="alert">{error}</div>;
  if (!f) return <section className="page-card"><TableSkeleton rows={6} columns={5} /></section>;

  const same = true;   // amounts are shown in the shipment's own currency (USD) only; no company-currency column

  return (
    <section className="page-card">
      <SectionHeader first icon="bi-cash-stack" title="Money Statement"
                     subtitle={`${fmtL(f.litres)}${same ? '' : ` \u00b7 rate ${num(f.exchange_rate)} ${f.functional_currency}/${f.currency}`}`}>
        <span className="row-actions">
          {canEdit && f.pending_po_costs > 0 && (
            <button className="btn btn-sm btn-primary" onClick={importCosts} disabled={busy}>
              <i className="bi bi-box-arrow-in-down"></i>{' '}
              {busy ? 'Creating...' : `Post ${f.pending_po_costs} PO cost${f.pending_po_costs !== 1 ? 's' : ''} as draft expenses`}
            </button>
          )}
          <button className="btn btn-sm btn-secondary" onClick={exportXlsx}>
            <i className="bi bi-file-earmark-excel"></i> Excel
          </button>
        </span>
      </SectionHeader>

      {f.warnings.length > 0 && (
        <div className="alert alert-warning" role="status" style={{ margin: '1rem 1.25rem 0' }}>{f.warnings.join(' | ')}</div>
      )}
      {f.pending_po_costs > 0 && (
        <div className="alert alert-info" role="status" style={{ margin: '1rem 1.25rem 0' }}>
          {f.pending_po_costs} purchase order cost{f.pending_po_costs !== 1 ? 's are' : ' is'} still an estimate. Post them as draft
          expenses, then approve and post them in Expenses to make them real shipment costs.
        </div>
      )}
      {shipment.supply_source !== 'DIRECT' && (
        <div className="alert alert-info" role="status" style={{ margin: '1rem 1.25rem 0' }}>
          The cost of fuel from our tank already includes the landed costs posted on the loads (transport, customs, cess). Do not
          enter them again on this shipment.
        </div>
      )}

      <div className="table-wrap">
        <div className="table-responsive">
          <table className="table mb-0">
            <thead>
              <tr>
                <th>Section</th>
                <th>Item</th>
                <th>Source</th>
                <th>Status</th>
                <th className="text-right">{f.currency}</th>
                {!same && <th className="text-right">{f.functional_currency}</th>}
              </tr>
            </thead>
            <tbody>
              {f.rows.map((r, i) => (
                <tr key={i}>
                  <td className="cell-name">{r.section}</td>
                  <td>{r.item}</td>
                  <td className="text-muted-soft">{r.source}</td>
                  <td>{r.status ? <span className="status-pill status-pill--neutral">{label(r.status)}</span> : DASH}</td>
                  <td className="cell-num">{fmtMoney(r.amount)}</td>
                  {!same && <td className="cell-num">{fmtMoney(r.amount_functional)}</td>}
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={4}><strong>Total cost</strong></td>
                <td className="cell-num"><strong>{fmtMoney(f.total_cost)}</strong></td>
                {!same && <td className="cell-num"><strong>{fmtMoney(f.total_cost_functional)}</strong></td>}
              </tr>
              <tr>
                <td colSpan={4}><strong>Profit ({num(f.margin_pct).toFixed(1)}%)</strong></td>
                <td className="cell-num" style={num(f.profit) < 0 ? { color: '#b42318' } : undefined}><strong>{fmtMoney(f.profit)}</strong></td>
                {!same && <td className="cell-num" style={num(f.profit_functional) < 0 ? { color: '#b42318' } : undefined}><strong>{fmtMoney(f.profit_functional)}</strong></td>}
              </tr>
              <tr>
                <td colSpan={4}>Cost per litre</td>
                <td className="cell-num">{num(f.cost_per_litre).toFixed(4)}</td>
                {!same && <td className="cell-num">{num(f.cost_per_litre_functional).toFixed(4)}</td>}
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    </section>
  );
}

/** Our own truck's transport charge on this shipment (one per shipment; no money is paid). */
function OwnTruckSection({ shipment, expenses, onChanged, canEdit }) {
  const { notify } = useApp();
  const homeCcy = useCompanyCurrency(shipment.company);
  const charge = expenses.find((e) => e.internal_charge && e.status !== 'REJECTED');
  const [currencies, setCurrencies] = useState([]);
  const [form, setForm] = useState({ amount: '', currency: shipment.currency || homeCcy, expense_date: todayISO(), description: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  useEffect(() => { api.currencies.listAll().then(setCurrencies).catch(() => {}); }, []);
  const open = !['CLOSED', 'CANCELLED'].includes(shipment.status);

  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      const body = { ...form };
      if (!body.currency) delete body.currency;
      const exp = await api.shipments.ownTruckCharge(shipment.id, body);
      notify(exp.status === 'AWAITING_APPROVAL' ? 'Charge saved. It posts when approved.' : 'Own-truck charge posted.', 'success');
      onChanged();
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };

  return (
    <section className="page-card">
      <SectionHeader first icon="bi-truck" title="Our Truck" subtitle={shipment.vehicle_label || ''}>
        <span className="row-actions">
          <Link className="btn btn-sm btn-secondary" to={`/logistics/vehicles/${shipment.vehicle}`}>Truck account</Link>
          {canEdit && open && (
            <Link className="btn btn-sm btn-secondary" to={`/finance/expenses?shipment=${shipment.id}`}>Add mileage, fuel or repair</Link>
          )}
        </span>
      </SectionHeader>
      <Body>
        {charge ? (
          <p className="mb-0">
            Transport charge: <strong>{fmtMoney(charge.amount, charge.currency)}</strong> ({charge.reference},{' '}
            {label(charge.status).toLowerCase()}). This is the shipment&apos;s transport cost. The truck&apos;s mileage, fuel and
            repairs on this trip are deducted from it in the truck account, not added to the shipment again.
          </p>
        ) : canEdit && open ? (
          <form onSubmit={submit}>
            <div className="form-grid">
              <Field label="Transport charge" required>
                <input type="number" min="0.01" step="0.01" className="form-control num" value={form.amount} onChange={set('amount')} required />
              </Field>
              <Field label="Currency">
                <select className="form-select" value={form.currency} onChange={set('currency')}>
                  {!form.currency && <option value="">Company currency</option>}
                  {currencies.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}
                </select>
              </Field>
              <Field label="Date" required>
                <input type="date" className="form-control" value={form.expense_date} onChange={set('expense_date')} required />
              </Field>
              <Field label="Description"><input className="form-control" value={form.description} onChange={set('description')} /></Field>
            </div>
            <button className="btn btn-primary mt-3" disabled={busy}>{busy ? 'Saving...' : 'Add own-truck charge'}</button>
            <p className="text-muted-soft mt-2 mb-0" style={{ fontSize: '0.8125rem' }}>
              No money is paid. Once added, this charge replaces the truck&apos;s own running costs on the shipment&apos;s cost sheet.
            </p>
            {error && (
              <div className="alert alert-danger mt-3 mb-0" role="alert">
                {error}{/accounting code|Account mapping/i.test(error) && <> <Link to="/admin/account-mappings">Open Account mappings</Link></>}
              </div>
            )}
          </form>
        ) : (
          <p className="text-muted-soft mb-0">No transport charge recorded.</p>
        )}
      </Body>
    </section>
  );
}

function FinancialTab({ shipment, sheets, advances, expenses, onChanged, canFinalize, canEdit }) {
  // The cost sheet is kept in the company currency; it is shown here in the shipment's own currency (USD).
  const ownRate = Number(shipment.exchange_rate) || 1;
  const usd = (v) => fmtMoney(num(v) / ownRate, shipment.currency);
  const latest = sheets[0];
  const homeCcy = useCompanyCurrency(shipment.company);
  const live = advances.filter((a) => a.status !== 'CANCELLED');
  // one set of totals per currency: USD and KES are never added together
  const advanceTotals = [...new Set(live.map((a) => a.currency || homeCcy))].map((ccy) => {
    const mine = live.filter((a) => (a.currency || homeCcy) === ccy);
    const sum = (list, key) => list.reduce((t, a) => t + num(a[key]), 0);
    return {
      ccy,
      requested: sum(mine, 'total'),
      approved: sum(mine.filter((a) => !['DRAFT', 'AWAITING_APPROVAL'].includes(a.status)), 'approved_total'),
      paid: sum(mine, 'paid_amount'),
      actual: sum(mine.filter((a) => ['RECONCILIATION_PENDING', 'RECONCILED'].includes(a.status)), 'actual_total'),
    };
  });

  return (
    <>
      {shipment.truck_ownership === 'OWNED' && shipment.vehicle && (
        <OwnTruckSection shipment={shipment} expenses={expenses} onChanged={onChanged} canEdit={canEdit} />
      )}

      {shipment.truck_ownership === 'HIRED' && <HaulierStatement shipment={shipment} expenses={expenses} advances={advances} />}

      <MoneyStatement shipment={shipment} expenses={expenses} advances={advances} onChanged={onChanged} canEdit={canEdit} />

      <section className="page-card">
        <SectionHeader first icon="bi-graph-up" title="Booked Profitability (cost sheet)"
                       subtitle={latest ? `Cost sheet v${latest.version}${latest.is_final ? ' \u00b7 final' : ' \u00b7 provisional'}` : 'No cost sheet yet'} />
        <Body>
          <KV items={[
            ['Expected sales value', fmtMoney(shipment.total_sales_value, shipment.currency)],
            ['Revenue (invoiced)', latest ? usd(latest.revenue) : DASH],
            ['Total shipment cost', latest ? usd(latest.total_shipment_cost) : DASH],
            ['Gross profit', latest ? usd(latest.gross_profit) : DASH],
            ['Contribution', latest ? usd(latest.contribution) : DASH],
            ['Margin %', latest ? `${num(latest.margin_pct).toFixed(2)}%` : DASH],
          ]} />
        </Body>
        <SectionHeader icon="bi-wallet2" title="Trip Budget vs Actual" subtitle={`${live.length} advance${live.length !== 1 ? 's' : ''}`} />
        <Body>
          {!advanceTotals.length && <p className="text-muted-soft mb-0">No trip advance.</p>}
          {advanceTotals.map((t) => (
            <KV key={t.ccy} items={[
              ['Trip budget requested', fmtMoney(t.requested, t.ccy)],
              ['Approved', fmtMoney(t.approved, t.ccy)],
              ['Advance paid', fmtMoney(t.paid, t.ccy)],
              ['Actual spend (submitted)', fmtMoney(t.actual, t.ccy)],
            ]} />
          ))}
        </Body>
      </section>

      <CostingTab shipment={shipment} sheets={sheets} onChanged={onChanged} canFinalize={canFinalize} />
      <ExpensesTab expenses={expenses} shipment={shipment} canEdit={canEdit} />
    </>
  );
}

function CostingTab({ shipment, sheets, onChanged, canFinalize }) {
  // The cost sheet is kept in the company currency; it is shown here in the shipment's own currency (USD).
  const ownRate = Number(shipment.exchange_rate) || 1;
  const usd = (v) => fmtMoney(num(v) / ownRate, shipment.currency);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const compute = async (opts = {}) => {
    setBusy(true); setError('');
    try {
      await api.shipments.cost(shipment.id, { ...opts, notes: '' });
      onChanged();
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };

  const exportSheet = async () => {
    try { await api.shipments.exportCostSheet(shipment.id, 'xlsx'); }
    catch (err) { setError(errorMessage(err)); }
  };

  const latest = sheets[0];
  const components = Object.entries(latest?.components || {});

  return (
    <>
      {error && <div className="alert alert-danger" role="alert">{error}</div>}

      <section className="page-card">
        <SectionHeader first icon="bi-calculator" title="Cost Sheet" subtitle={latest ? `v${latest.version}${latest.is_final ? ' \u00b7 final' : ''}` : undefined}>
          <span className="row-actions">
            {latest && (
              <>
                <button className="btn btn-sm btn-secondary" onClick={exportSheet}>
                  <i className="bi bi-download"></i> Export
                </button>
                {canFinalize && !latest.is_final && (
                  <button className="btn btn-sm btn-primary" onClick={() => compute({ finalize: true })} disabled={busy}>Finalise</button>
                )}
                {canFinalize && latest.is_final && (
                  <button className="btn btn-sm btn-secondary" onClick={() => compute({ reopen: true })} disabled={busy}>Reopen</button>
                )}
                <button className="btn btn-sm btn-secondary" onClick={() => compute({})} disabled={busy}>
                  <i className="bi bi-arrow-clockwise"></i> {busy ? 'Computing...' : 'Recompute'}
                </button>
              </>
            )}
            {!latest && (
              <button className="btn btn-sm btn-primary" onClick={() => compute({})} disabled={busy}>
                {busy ? 'Computing...' : 'Compute first version'}
              </button>
            )}
          </span>
        </SectionHeader>

        {!latest ? (
          <EmptyState icon="bi-calculator" title="No cost sheet yet" text="Compute a provisional version after expenses are posted." />
        ) : (
          <Body>
            <KV items={[
              ['Version', `v${latest.version}${latest.is_final ? ' \u00b7 final' : ''}`],
              ['Purchase cost', usd(latest.purchase_cost)],
              ['Direct expenses', usd(latest.total_direct_expenses)],
              ['Total cost', usd(latest.total_shipment_cost)],
              ['Loaded', fmtL(latest.loaded_litres)],
              ['Delivered', fmtL(latest.delivered_litres)],
              ['Delivered cost / L', `${shipment.currency || ''} ${(num(latest.delivered_cost_per_litre) / ownRate).toFixed(4)}`.trim()],
              ['Revenue', usd(latest.revenue)],
              ['COGS', usd(latest.cogs)],
              ['Gross profit', usd(latest.gross_profit)],
              ['Contribution', usd(latest.contribution)],
              ['Margin %', `${num(latest.margin_pct).toFixed(2)}%`],
            ]} />
          </Body>
        )}

        {latest && components.length > 0 && (
          <>
            <SectionHeader icon="bi-diagram-3" title="Components" subtitle={`${components.length} item${components.length !== 1 ? 's' : ''}`} />
            <div className="table-wrap">
              <div className="table-responsive">
                <table className="table table-hover mb-0">
                  <thead>
                    <tr><th>Component</th><th className="text-right">Amount</th></tr>
                  </thead>
                  <tbody>
                    {components.map(([k, v]) => (
                      <tr key={k}><td className="cell-name">{label(k)}</td><td className="cell-num">{usd(v)}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}
      </section>

      {sheets.length > 1 && (
        <section className="page-card">
          <SectionHeader first icon="bi-clock-history" title="Version History" subtitle={`${sheets.length} versions`} />
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr>
                    <th>Version</th>
                    <th>Final</th>
                    <th className="text-right">Total cost</th>
                    <th className="text-right">Delivered L</th>
                    <th className="text-right">Cost / L</th>
                    <th className="text-right">Contribution</th>
                    <th>Created</th>
                  </tr>
                </thead>
                <tbody>
                  {sheets.map((sh) => (
                    <tr key={sh.id}>
                      <td className="cell-mono fw-600">v{sh.version}</td>
                      <td>{sh.is_final ? <span className="status-pill status-pill--success">Final</span> : DASH}</td>
                      <td className="cell-num">{usd(sh.total_shipment_cost)}</td>
                      <td className="cell-num">{num(sh.delivered_litres).toLocaleString()}</td>
                      <td className="cell-num">{(num(sh.delivered_cost_per_litre) / ownRate).toFixed(4)}</td>
                      <td className="cell-num">{usd(sh.contribution)}</td>
                      <td>{fmtDT(sh.created_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}
    </>
  );
}

function ExpensesTab({ expenses, shipment, canEdit }) {
  return (
    <section className="page-card">
      <SectionHeader first icon="bi-receipt" title="Expenses on this shipment" subtitle={`${expenses.length} expense${expenses.length !== 1 ? 's' : ''}`}>
        {canEdit && (
          <Link className="btn btn-sm btn-primary" to={`/finance/expenses?shipment=${shipment.id}`}>
            <i className="bi bi-plus-lg"></i> Add expense
          </Link>
        )}
      </SectionHeader>
      {!expenses.length ? (
        <EmptyState icon="bi-receipt" title="No expenses yet" text="Approved trip reconciliations and posted purchase order costs create draft expenses here. Allocate other expenses from the Expenses page." />
      ) : (
        <div className="table-wrap">
          <div className="table-responsive">
            <table className="table table-hover mb-0">
              <thead>
                <tr>
                  <th>Reference</th>
                  <th>Date</th>
                  <th>Category</th>
                  <th>Description</th>
                  <th className="text-right">Total</th>
                  <th className="text-right">Outstanding</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {expenses.map((e) => (
                  <tr key={e.id}>
                    <td className="cell-mono text-brand fw-600">{e.reference}</td>
                    <td>{e.expense_date}</td>
                    <td>{e.category_label || e.category}{e.internal_charge && <div className="text-muted-soft">own truck, no cash</div>}</td>
                    <td className="text-truncate" style={{ maxWidth: 260 }}>{e.description}</td>
                    <td className="cell-num">{fmtMoney(e.total, e.currency)}</td>
                    <td className="cell-num">
                      {e.status === 'REJECTED' ? (
                        fmtMoney(0)
                      ) : /^Truck hire /.test(e.description || '') ? (
                        <span className="text-muted-soft" title="The hire is owed on the haulier invoice, not on this line. See the Truck booking tab.">on haulier invoice</span>
                      ) : (
                        fmtMoney(e.outstanding)
                      )}
                    </td>
                    <td><span className={`status-pill ${expensePill(e.status)}`}>{label(e.status)}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}

/* ================================================================================================
 * Activity log: status history + audit trail, newest first
 * ============================================================================================== */
function ActivityTab({ timeline, audit }) {
  const items = [
    ...timeline.map((h) => ({
      key: `s${h.id}`, at: h.at, kind: 'status', title: label(h.to), pill: statusPill(h.to),
      meta: [h.location, h.by].filter(Boolean).join(' \u00b7 '), text: h.comments,
    })),
    ...audit.map((a) => ({
      key: `a${a.id}`, at: a.created_at, kind: 'audit', title: label(a.action), pill: 'status-pill--neutral',
      meta: a.user_label || '', text: '',
    })),
  ].sort((x, y) => new Date(y.at) - new Date(x.at));

  return (
    <section className="page-card">
      <SectionHeader first icon="bi-clock-history" title="Activity Log" subtitle={`${items.length} event${items.length !== 1 ? 's' : ''}`} />
      {!items.length ? (
        <EmptyState icon="bi-clock-history" title="No activity yet" />
      ) : (
        <Body>
          <ul className="stack-sm" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {items.map((it) => (
              <li key={it.key} className="d-flex items-start gap-3" style={{ padding: '0.5rem 0' }}>
                <span className={`status-pill ${it.pill}`}>{it.title}</span>
                <div className="flex-1">
                  <div className="cell-name">{it.kind === 'status' ? 'Status change' : 'Record activity'}</div>
                  <div className="text-muted-soft" style={{ fontSize: '0.75rem' }}>{it.meta ? `${it.meta} \u00b7 ` : ''}{fmtDT(it.at)}</div>
                  {it.text && <div style={{ fontSize: '0.8125rem' }}>{it.text}</div>}
                </div>
              </li>
            ))}
          </ul>
        </Body>
      )}
    </section>
  );
}

/* ================================================================================================
 * Status transition modal
 * ============================================================================================== */
/**
 * One step for loading and dispatch. The loaded litres are filled in from the planned litres; change them only when the
 * real load differs. A source tank is asked for only when a line has none. The status moves by itself:
 * loaded, dispatched, in transit.
 */
function ConfirmLoadingModal({ shipment, lines, onClose, onDone }) {
  const direct = shipment.supply_source === 'DIRECT';
  const [tanks, setTanks] = useState([]);
  const [rows, setRows] = useState(() => lines.map((l) => ({ id: l.id, planned: String(l.quantity), loaded: String(l.quantity), tank: '' })));
  const [date, setDate] = useState(todayISO());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!direct) api.storageTanks.listAll({ company: shipment.company }).then(setTanks).catch(() => {});
  }, [direct, shipment.company]);
  const setRow = (i, k, v) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const needsTank = (l) => !direct && !l.tank && !shipment.loading_tank;
  const tankChoices = (l) => tanks.filter((x) => (!shipment.depot || String(x.depot) === String(shipment.depot))
    && (!x.product || String(x.product) === String(l.product)));

  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      await api.shipments.confirmLoading(shipment.id, {
        loading_date: date,
        lines: rows.map((r, i) => ({
          id: r.id,
          ...(r.loaded !== r.planned ? { loaded_quantity: r.loaded } : {}),
          ...(needsTank(lines[i]) && r.tank ? { tank: r.tank } : {}),
        })),
      });
      onDone();
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title="Confirm loaded and dispatch"
      subtitle={shipment.reference}
      icon="bi-truck"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="confirmLoadForm" disabled={busy}>
            <i className="bi bi-check-lg"></i>
            {busy ? 'Working...' : 'Confirm and dispatch'}
          </button>
        </>
      }
    >
      <form id="confirmLoadForm" onSubmit={submit}>
        <p className="text-muted-soft">
          {direct ? 'The supplier loads the truck and it leaves.' : 'The fuel is issued from the tank and the truck leaves.'}
          {' '}The status moves to loaded, dispatched and in transit by itself. Change a quantity only if the real load differs.
        </p>
        <div className="form-grid">
          <Field label="Loading date" required>
            <input type="date" className="form-control" value={date} max={todayISO()} onChange={(e) => setDate(e.target.value)} required />
          </Field>
        </div>
        {lines.map((l, i) => (
          <div className="form-grid mt-2" key={l.id}>
            <Field label={`${l.product_label || l.product} loaded (L)`} required>
              <input type="number" step="0.001" min="0.001" className="form-control num" value={rows[i].loaded}
                     onChange={(e) => setRow(i, 'loaded', e.target.value)} required />
            </Field>
            {needsTank(l) ? (
              <Field label="Source tank" required>
                <select className="form-select" value={rows[i].tank} onChange={(e) => setRow(i, 'tank', e.target.value)} required>
                  <option value="">{DASH}</option>
                  {tankChoices(l).map((x) => <option key={x.id} value={x.id}>{x.code || x.name}</option>)}
                </select>
              </Field>
            ) : (
              <Field label="Source">
                <div className="form-control" style={{ background: 'var(--bg-subtle, #f6f7f9)' }}>
                  {direct ? 'Supplier' : (l.tank_label || 'Origin tank')}
                </div>
              </Field>
            )}
          </div>
        ))}
        {error && <div className="alert alert-danger mt-3 mb-0" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}

function TransitionModal({ shipment, lines = [], transitions, onGoToLoading, onClose, onDone }) {
  const [status, setStatus] = useState(transitions[0] || '');
  const [when, setWhen] = useState(new Date().toISOString().slice(0, 16));
  const [location, setLocation] = useState('');
  const [comments, setComments] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldErr, setFieldErr] = useState({});

  // LOADING -> LOADED needs litres loaded (and a source tank) on at least one line. They are recorded on the
  // Loading tab, so stop here instead of sending a request the server will refuse.
  const toLoaded = status === 'LOADED';
  const loadedLines = lines.filter((l) => num(l.loaded_quantity) > 0);
  const noLoading = toLoaded && loadedLines.length === 0;
  const noTank = shipment.supply_source !== 'DIRECT' && toLoaded && !noLoading && loadedLines.some((l) => !l.tank);
  const blocked = noLoading || noTank;

  const submit = async (e) => {
    e.preventDefault();
    if (blocked) return;
    setBusy(true); setError(''); setFieldErr({});
    try {
      await api.shipments.updateStatus(shipment.id, { new_status: status, when, location, comments });
      onDone();
    } catch (err) { setError(errorMessage(err)); setFieldErr(fieldErrors(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title="Update status"
      subtitle={`${shipment.reference} \u00b7 currently ${label(shipment.status)}`}
      icon="bi-arrow-repeat"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="transitionForm" disabled={busy || blocked}>
            <i className="bi bi-check-lg"></i>
            {busy ? 'Updating...' : 'Update'}
          </button>
        </>
      }
    >
      <form id="transitionForm" onSubmit={submit}>
        <h6 className="modal-section-title"><i className="bi bi-card-text" aria-hidden="true"></i>Status Change</h6>
        <div className="form-grid">
          <Field label="Next status" required err={fieldErr.new_status}>
            <select className="form-select" value={status} onChange={(e) => setStatus(e.target.value)}>
              {transitions.map((t) => <option key={t} value={t}>{label(t)}</option>)}
            </select>
          </Field>
          <Field label="When">
            <input type="datetime-local" className="form-control" value={when} onChange={(e) => setWhen(e.target.value)} />
          </Field>
          <Field label="Location" span>
            <input className="form-control" value={location} onChange={(e) => setLocation(e.target.value)} />
          </Field>
          <Field label="Comments" span>
            <textarea className="form-control" rows={2} value={comments} onChange={(e) => setComments(e.target.value)} />
          </Field>
        </div>

        {blocked && (
          <div className="alert alert-warning mt-3" role="status">
            {noLoading
              ? 'Record the loaded quantity on at least one line before marking the shipment as loaded.'
              : 'Every loaded line needs a source tank. Set the tank on the Loading tab.'}{' '}
            {onGoToLoading && (
              <button type="button" className="btn btn-sm btn-secondary" onClick={onGoToLoading}>
                Go to Loading tab
              </button>
            )}
          </div>
        )}
        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}