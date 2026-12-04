/**
 * Purchase order detail · header, lines, additional estimated costs, actions.
 * Endpoints:
 *   /purchase-orders/:id/             (detail + lines + costs + landed_cost, PUT while DRAFT)
 *   /purchase-orders/:id/submit/
 *   /purchase-orders/:id/receive/     { line, tank, observed_volume, standardized_volume?, temperature_c?, density?,
 *                                       receipt_date?, delivery_note?, vehicle_reg? }
 *   /purchase-orders/:id/cancel/
 *   /goods-receipts/landed/?purchase_order=   loads received on this order, with their landed cost
 *
 * Two supply routes: "Receive into our tank" (this page), or "Send straight to customer" (a shipment with
 * supply source DIRECT; the load is recorded automatically when that shipment is dispatched).
 *   /purchase-requisitions/?status=APPROVED   (requisition picker on the create form)
 *   /approvals/?doc_type=PurchaseOrder&status=PENDING   (finds the pending request while AWAITING_APPROVAL)
 *   /approvals/:id/approve/  /approvals/:id/reject/     { comment }
 *
 * Route can be either .../purchase-orders/:id or .../purchase-orders/new — if no id, show create form.
 *
 * The same form (POForm) is used to create a PO and to edit one that is still DRAFT.
 * On create, an APPROVED requisition can be picked: its company, product, quantity and required date
 * pre-fill the form, and everything stays editable. The server marks the requisition CONVERTED on save.
 * The company is always sent explicitly and cannot be changed once the PO exists.
 *
 * New PO defaults: currency USD, and the four additional-cost rows (transport, customs, road use, other) are
 * already listed. Rows left without an amount are not saved.
 *
 * Additional estimated costs (transport, customs, road use, other) are captured as editable rows after the lines.
 * The server returns `landed_cost` (product subtotal + costs, per litre, per line). These are estimates: they are
 * not posted. Actual costs are added on each received load, and those do change the stock value.
 *
 * New PurchaseOrder fields (models.py): collection_location, supplier_reference, notes.
 *
 * Trip journey: creating a PO starts a new trip (startJourney), see components/TripJourney.jsx.
 */
import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useAuth, useApp } from '../../context/AppContext';
import api, { errorMessage, fieldErrors } from '../../services/api';
import Modal from '../../components/Modal';
import Field from '../../components/Field';
import TableSkeleton from '../../components/TableSkeleton';
import { SectionHeader, SectionBody, KV, EmptyState } from '../../components/PageSection';
import { startJourney } from '../../components/TripJourney';
import { poStatusPill } from './PurchaseOrders';
import { litres as fmtLitres, perLitre as fmtPerLitre } from '../../components/LandedCosts';

const fmtMoney = (n, c = '') => {
  if (n == null || n === '') return '—';
  const x = Number(n);
  return Number.isNaN(x) ? String(n) : `${c ? `${c} ` : ''}${x.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
const fmtRate = (n, c = '') => {
  if (n == null || n === '') return '—';
  const x = Number(n);
  return Number.isNaN(x) ? String(n) : `${c ? `${c} ` : ''}${x.toLocaleString(undefined, { minimumFractionDigits: 4, maximumFractionDigits: 4 })}`;
};
const todayISO = () => new Date().toISOString().slice(0, 10);
const emptyLine = () => ({ product: '', quantity: '', unit_price: '', tax_code: '' });
const emptyCost = () => ({
  category: 'TRANSPORT', description: '', payee: '', amount: '', currency: '', tax_code: '', allocation_method: 'LITRES',
});
// The four costs every new purchase order starts with. Rows left without an amount are not saved.
const defaultCosts = () => [
  { ...emptyCost(), category: 'TRANSPORT', description: 'Hired truck transport' },
  { ...emptyCost(), category: 'CUSTOMS', description: 'Customs charges' },
  { ...emptyCost(), category: 'ROAD_USE', description: 'Road permit fees' },
  { ...emptyCost(), category: 'OTHER', description: 'Other costs' },
];

const COST_CATEGORIES = [
  ['TRANSPORT', 'Transport fee'],
  ['CUSTOMS', 'Customs duties'],
  ['ROAD_USE', 'Road use charges'],
  ['OTHER', 'Other costs'],
];
const catLabel = (c) => (COST_CATEGORIES.find(([k]) => k === c) || [, c])[1];
const ALLOCATION = [['LITRES', 'By litres'], ['VALUE', 'By value']];
const allocLabel = (a) => (ALLOCATION.find(([k]) => k === a) || [, a])[1];

export default function PurchaseOrderDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const isNew = id === 'new';

  if (isNew) {
    return (
      <POForm
        onSaved={(po) => navigate(`/procurement/purchase-orders/${po.id}`, { replace: true })}
        onCancel={() => navigate('/procurement/purchase-orders')}
      />
    );
  }
  return <EditPO id={id} />;
}

/* ------------------------------------------------------------------ create / edit form */

function POForm({ po, onSaved, onCancel }) {
  const isEdit = Boolean(po);
  const { user } = useAuth();
  const { companyParams, notify } = useApp();

  const myCompanies = user?.companies || [];
  const initialCompany = () => {
    if (isEdit) return String(po.company);
    const selected = companyParams()?.company;
    if (selected) return String(selected);
    if (myCompanies.length === 1) return String(myCompanies[0].id);
    return '';
  };

  const [company, setCompany] = useState(initialCompany);
  const [requisition, setRequisition] = useState('');
  const [requisitions, setRequisitions] = useState([]);
  const [suppliers, setSuppliers] = useState([]);
  const [products, setProducts] = useState([]);
  const [depots, setDepots] = useState([]);
  const [currencies, setCurrencies] = useState([]);
  const [form, setForm] = useState(() => (isEdit ? {
    supplier: String(po.supplier ?? ''),
    order_date: po.order_date || todayISO(),
    expected_loading_date: po.expected_loading_date || '',
    loading_depot: po.loading_depot ? String(po.loading_depot) : '',
    collection_location: po.collection_location || '',
    delivery_location: po.delivery_location || '',
    payment_terms_days: po.payment_terms_days ?? 30,
    currency: po.currency || '',
    supplier_reference: po.supplier_reference || '',
    notes: po.notes || '',
  } : {
    supplier: '', order_date: todayISO(), expected_loading_date: '',
    loading_depot: '', collection_location: '', delivery_location: '', payment_terms_days: 30,
    currency: 'USD', supplier_reference: '', notes: '',
  }));
  const [lines, setLines] = useState(() => (isEdit && (po.lines || []).length
    ? po.lines.map((l) => ({
      product: String(l.product), quantity: l.quantity, unit_price: l.unit_price, tax_code: l.tax_code || '',
    }))
    : [emptyLine()]));
  const [costs, setCosts] = useState(() => (isEdit
    ? (po.costs || []).map((c) => ({
      category: c.category, description: c.description || '', payee: c.payee || '', amount: c.amount,
      currency: c.currency || '', tax_code: c.tax_code || '', allocation_method: c.allocation_method || 'LITRES',
    }))
    : defaultCosts()));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldErr, setFieldErr] = useState({});
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  // If the user's company list arrives after first render, pick the default then (create only).
  useEffect(() => {
    if (!isEdit && !company) setCompany(initialCompany());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  // Products and currencies are global; suppliers and depots belong to the chosen company.
  useEffect(() => {
    Promise.all([api.products.listAll(), api.currencies.listAll()])
      .then(([p, c]) => { setProducts(p); setCurrencies(c); })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!company) { setSuppliers([]); setDepots([]); return; }
    Promise.all([
      api.suppliers.listAll({ company, status: 'ACTIVE' }),
      api.depots.listAll({ company }),
    ]).then(([s, d]) => { setSuppliers(s); setDepots(d); }).catch(() => {});
    // a supplier/depot from another company is no longer valid (company is locked when editing)
    if (!isEdit) setForm((f) => ({ ...f, supplier: '', loading_depot: '' }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [company]);

  // Approved requisitions that can still be turned into a PO (create only).
  // With no company chosen yet, every approved requisition the user can access is listed.
  useEffect(() => {
    if (isEdit) return;
    api.purchaseRequisitions.listAll({ status: 'APPROVED', ...(company ? { company } : {}) })
      .then(setRequisitions)
      .catch(() => setRequisitions([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [company]);

  const setLine = (i, k, v) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, [k]: v } : l)));
  const setCost = (i, k, v) => setCosts((cs) => cs.map((c, j) => (j === i ? { ...c, [k]: v } : c)));

  const changeCompany = (value) => {
    setCompany(value);
    // a requisition from another company no longer applies
    const picked = requisitions.find((r) => String(r.id) === String(requisition));
    if (picked && String(picked.company) !== String(value)) setRequisition('');
  };

  const pickRequisition = (value) => {
    if (!value) { setRequisition(''); return; }
    const r = requisitions.find((x) => String(x.id) === String(value));
    if (!r) return;
    const dirty = lines.some((l) => l.product || l.quantity || l.unit_price);
    if (dirty && !window.confirm('Replace the current lines with the items from this requisition?')) return;
    setRequisition(String(value));
    if (String(r.company) !== String(company)) setCompany(String(r.company));
    setLines([{ product: String(r.product), quantity: r.quantity, unit_price: '', tax_code: '' }]);
    setForm((f) => ({ ...f, expected_loading_date: f.expected_loading_date || r.required_date || '' }));
  };

  // ---- live landed-cost preview (costs in another currency are converted by the server on save)
  const poCurrency = form.currency || myCompanies.find((c) => String(c.id) === String(company))?.currency || '';
  const num = (v) => Number(v) || 0;
  const productTotal = lines.reduce((a, l) => a + num(l.quantity) * num(l.unit_price), 0);
  const litres = lines.reduce((a, l) => a + num(l.quantity), 0);
  const sameCcy = (c) => !c.currency || c.currency === poCurrency;
  const extra = costs.filter(sameCcy).reduce((a, c) => a + num(c.amount), 0);
  const foreign = costs.filter((c) => num(c.amount) > 0 && !sameCcy(c)).length;
  const landed = productTotal + extra;
  const perLitre = litres ? landed / litres : 0;
  const basePerLitre = litres ? productTotal / litres : 0;

  const submit = async (e) => {
    e.preventDefault();
    if (!company) { setError('Select the company (legal entity) for this purchase order.'); return; }
    setBusy(true); setError(''); setFieldErr({});
    try {
      const body = {
        ...form,
        company: Number(company),
        lines: lines.filter((l) => l.product && l.quantity && l.unit_price).map((l) => ({
          product: l.product, quantity: l.quantity, unit_price: l.unit_price,
          ...(l.tax_code ? { tax_code: l.tax_code } : {}),
        })),
        // Rows without an amount are ignored. Sending [] on edit clears the costs.
        costs: costs.filter((c) => c.amount !== '' && num(c.amount) > 0).map((c) => ({
          category: c.category, description: c.description, payee: c.payee, amount: c.amount,
          tax_code: c.tax_code, allocation_method: c.allocation_method,
          ...(c.currency ? { currency: c.currency } : {}),
        })),
      };
      if (!body.lines.length) { setError('Add at least one line with product, quantity and unit price.'); setBusy(false); return; }

      if (isEdit) {
        // Clearable optional fields must be sent as null on PUT, otherwise the old value would be kept/invalid.
        ['expected_loading_date', 'loading_depot', 'currency'].forEach((k) => { if (!body[k]) body[k] = null; });
        // Force the server to re-derive the exchange rate from the (possibly changed) currency / order date.
        body.exchange_rate = null;
        body.rate_date = null;
        body.rate_source = '';
        await api.purchaseOrders.update(po.id, body);
        notify('Purchase order updated.', 'success');
        onSaved();
      } else {
        ['expected_loading_date', 'loading_depot', 'currency'].forEach((k) => { if (!body[k]) delete body[k]; });
        if (requisition) body.requisition = Number(requisition);
        const created = await api.purchaseOrders.create(body);
        startJourney({ po: created.id });   // a new purchase order starts a new trip
        notify('Purchase order created.', 'success');
        onSaved(created);
      }
    } catch (err) { setError(errorMessage(err)); setFieldErr(fieldErrors(err)); }
    finally { setBusy(false); }
  };

  // Keep the current supplier / depot selectable even if it is no longer in the active list.
  const supplierMissing = isEdit && form.supplier && !suppliers.some((s) => String(s.id) === String(form.supplier));
  const depotMissing = isEdit && form.loading_depot && !depots.some((d) => String(d.id) === String(form.loading_depot));

  return (
    <div>
      <div className="page-header">
        <div className="page-header__lead">
          <div className="page-header__text">
            <h1 className="page-title">{isEdit ? `Edit ${po.reference}` : 'New purchase order'}</h1>
            <p className="page-subtitle">
              {isEdit
                ? 'Draft orders can be changed until they are submitted for approval'
                : 'Create a draft, then submit it for approval from the order page'}
            </p>
          </div>
        </div>
        <div className="page-header__actions">
          {isEdit ? (
            <button type="button" className="btn btn-secondary" onClick={onCancel}>
              <i className="bi bi-arrow-left"></i>
              Back to order
            </button>
          ) : (
            <Link to="/procurement/purchase-orders" className="btn btn-secondary">
              <i className="bi bi-arrow-left"></i>
              Purchase orders
            </Link>
          )}
        </div>
      </div>

      {error && <div className="alert alert-danger" role="alert">{error}</div>}

      <form onSubmit={submit}>
        {/* ---------- requisition picker (create) / linked requisition (edit) */}
        {!isEdit && (
          <section className="page-card">
            <SectionHeader first icon="bi-clipboard-check" title="Requisition" subtitle="Optional" />
            <SectionBody>
              <div className="form-grid">
                <Field label="Approved requisition" err={fieldErr.requisition} span>
                  <>
                    <select className="form-select" value={requisition} onChange={(e) => pickRequisition(e.target.value)}>
                      <option value="">None (enter the order manually)</option>
                      {requisitions.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.reference} · {r.product_label || r.product} · {Number(r.quantity).toLocaleString()} L
                          {r.required_date ? ` · needed ${r.required_date}` : ''}
                        </option>
                      ))}
                    </select>
                    <p className="text-muted-soft mt-2 mb-0" style={{ fontSize: '0.8125rem' }}>
                      {requisition
                        ? 'The company, product, quantity and required date were filled from the requisition. You can still change them, and enter the unit price below.'
                        : requisitions.length
                          ? 'Pick an approved requisition to fill in the order automatically.'
                          : 'No approved requisitions are waiting to be converted.'}
                    </p>
                  </>
                </Field>
              </div>
            </SectionBody>
          </section>
        )}

        <section className="page-card">
          <SectionHeader first icon="bi-card-text" title="Order Details" />
          <SectionBody>
            <div className="form-grid">
              {isEdit && po.requisition && (
                <Field label="Requisition">
                  <input className="form-control" value={po.requisition_label || po.requisition} disabled readOnly />
                </Field>
              )}
              <Field label="Company" required err={fieldErr.company}>
                <select className="form-select" value={company} onChange={(e) => changeCompany(e.target.value)} required disabled={isEdit}>
                  <option value="">—</option>
                  {myCompanies.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}
                </select>
              </Field>
              <Field label="Supplier" required err={fieldErr.supplier}>
                <select className="form-select" value={form.supplier} onChange={set('supplier')} required disabled={!company}>
                  <option value="">—</option>
                  {supplierMissing && <option value={form.supplier}>{po.supplier_label || form.supplier}</option>}
                  {suppliers.map((s) => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}
                </select>
              </Field>
              <Field label="Order date" required err={fieldErr.order_date}>
                <input type="date" className="form-control" value={form.order_date} onChange={set('order_date')} required />
              </Field>
              <Field label="Expected loading" err={fieldErr.expected_loading_date}>
                <input type="date" className="form-control" value={form.expected_loading_date} onChange={set('expected_loading_date')} />
              </Field>
              <Field label="Loading depot" err={fieldErr.loading_depot}>
                <select className="form-select" value={form.loading_depot} onChange={set('loading_depot')} disabled={!company}>
                  <option value="">—</option>
                  {depotMissing && <option value={form.loading_depot}>{po.loading_depot_label || form.loading_depot}</option>}
                  {depots.map((d) => <option key={d.id} value={d.id}>{d.code} · {d.name}</option>)}
                </select>
              </Field>
              <Field label="Collection location" err={fieldErr.collection_location}>
                <input className="form-control" placeholder="e.g. Galana Loading Facility" value={form.collection_location} onChange={set('collection_location')} />
              </Field>
              <Field label="Delivery location" err={fieldErr.delivery_location}>
                <input className="form-control" value={form.delivery_location} onChange={set('delivery_location')} />
              </Field>
              <Field label="Payment terms (days)" err={fieldErr.payment_terms_days}>
                <input type="number" min="0" className="form-control num" value={form.payment_terms_days} onChange={set('payment_terms_days')} />
              </Field>
              <Field label="Currency" err={fieldErr.currency}>
                <select className="form-select" value={form.currency} onChange={set('currency')}>
                  <option value="">Functional</option>
                  {currencies.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}
                </select>
              </Field>
            </div>
          </SectionBody>
        </section>

        <section className="page-card">
          <SectionHeader first icon="bi-droplet-half" title="Lines" subtitle={`${lines.length} line${lines.length !== 1 ? 's' : ''}`}>
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => setLines((ls) => [...ls, emptyLine()])}>
              <i className="bi bi-plus-lg"></i> Add line
            </button>
          </SectionHeader>
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table mb-0">
                <thead>
                  <tr>
                    <th>Product</th>
                    <th className="text-right">Quantity</th>
                    <th className="text-right">Unit price</th>
                    <th>Tax code</th>
                    <th style={{ width: '3rem' }}></th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l, i) => (
                    <tr key={i}>
                      <td>
                        <select className="form-select" value={l.product} onChange={(e) => setLine(i, 'product', e.target.value)}>
                          <option value="">—</option>
                          {products.map((p) => <option key={p.id} value={p.id}>{p.code} · {p.name}</option>)}
                        </select>
                      </td>
                      <td><input type="number" step="0.001" className="form-control num" value={l.quantity} onChange={(e) => setLine(i, 'quantity', e.target.value)} /></td>
                      <td><input type="number" step="0.000001" className="form-control num" value={l.unit_price} onChange={(e) => setLine(i, 'unit_price', e.target.value)} /></td>
                      <td><input className="form-control" value={l.tax_code} onChange={(e) => setLine(i, 'tax_code', e.target.value)} /></td>
                      <td>
                        {lines.length > 1 && (
                          <button type="button" className="btn btn-icon" title="Remove line" aria-label="Remove line"
                                  onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>
                            <i className="bi bi-x-lg"></i>
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        {/* ---------- additional estimated costs (landing and delivery) */}
        <section className="page-card">
          <SectionHeader
            first
            icon="bi-truck"
            title="Additional estimated costs"
            subtitle="Landing and delivery expenses: transport, customs, road use and other"
          >
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => setCosts((cs) => [...cs, emptyCost()])}>
              <i className="bi bi-plus-lg"></i> Add cost
            </button>
          </SectionHeader>

          {costs.length === 0 ? (
            <SectionBody>
              <p className="text-muted-soft mb-0" style={{ fontSize: '0.8125rem' }}>
                No additional costs. Use Add cost for each charge you expect to pay to get the fuel to its destination.
                You can add several rows of the same type (for example two transport charges).
              </p>
            </SectionBody>
          ) : (
            <div className="table-wrap">
              <div className="table-responsive">
                <table className="table mb-0">
                  <thead>
                    <tr>
                      <th style={{ minWidth: '10rem' }}>Cost category</th>
                      <th style={{ minWidth: '12rem' }}>Description</th>
                      <th style={{ minWidth: '11rem' }}>Supplier / payee</th>
                      <th className="text-right" style={{ minWidth: '8rem' }}>Amount</th>
                      <th style={{ minWidth: '7rem' }}>Currency</th>
                      <th style={{ minWidth: '6rem' }}>Tax code</th>
                      <th style={{ minWidth: '8rem' }}>Allocation</th>
                      <th style={{ width: '3rem' }}></th>
                    </tr>
                  </thead>
                  <tbody>
                    {costs.map((c, i) => (
                      <tr key={i}>
                        <td>
                          <select className="form-select" value={c.category} onChange={(e) => setCost(i, 'category', e.target.value)}>
                            {COST_CATEGORIES.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                          </select>
                        </td>
                        <td><input className="form-control" value={c.description} onChange={(e) => setCost(i, 'description', e.target.value)} placeholder="Explanation of the charge" /></td>
                        <td><input className="form-control" value={c.payee} onChange={(e) => setCost(i, 'payee', e.target.value)} placeholder="Who is paid" /></td>
                        <td><input type="number" step="0.01" min="0" className="form-control num" value={c.amount} onChange={(e) => setCost(i, 'amount', e.target.value)} /></td>
                        <td>
                          <select className="form-select" value={c.currency} onChange={(e) => setCost(i, 'currency', e.target.value)}>
                            <option value="">{poCurrency ? `${poCurrency} (order)` : 'Order currency'}</option>
                            {currencies.filter((x) => x.code !== poCurrency).map((x) => <option key={x.code} value={x.code}>{x.code}</option>)}
                          </select>
                        </td>
                        <td><input className="form-control" value={c.tax_code} onChange={(e) => setCost(i, 'tax_code', e.target.value)} /></td>
                        <td>
                          <select className="form-select" value={c.allocation_method} onChange={(e) => setCost(i, 'allocation_method', e.target.value)}>
                            {ALLOCATION.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                          </select>
                        </td>
                        <td>
                          <button type="button" className="btn btn-icon" title="Remove cost" aria-label="Remove cost"
                                  onClick={() => setCosts((cs) => cs.filter((_, j) => j !== i))}>
                            <i className="bi bi-x-lg"></i>
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <SectionBody>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(11rem,1fr))', gap: '.6rem' }}>
              <SummaryBox label="Product subtotal" value={fmtMoney(productTotal, poCurrency)} />
              <SummaryBox label="Additional costs" value={fmtMoney(extra, poCurrency)} />
              <SummaryBox label="Total estimated landed cost" value={fmtMoney(landed, poCurrency)} strong />
              <SummaryBox label="Landed cost per litre" value={fmtRate(perLitre, poCurrency)} strong />
              <SummaryBox label="Original price per litre" value={fmtRate(basePerLitre, poCurrency)} />
              <SummaryBox label="Additional cost per litre" value={fmtRate(litres ? extra / litres : 0, poCurrency)} />
            </div>
            <p className="text-muted-soft mt-3 mb-0" style={{ fontSize: '0.8125rem' }}>
              Estimates only. They are not posted. Enter actual costs on each load after it is received. Tax treatment and actual amounts must be verified.
              {foreign > 0 && ` ${foreign} cost${foreign !== 1 ? 's are' : ' is'} in another currency and ${foreign !== 1 ? 'are' : 'is'} not in these totals; the server converts ${foreign !== 1 ? 'them' : 'it'} at the order-date rate when you save.`}
            </p>
          </SectionBody>
        </section>

        {/* ---------- other information */}
        <section className="page-card">
          <SectionHeader first icon="bi-chat-left-text" title="Other information" />
          <SectionBody>
            <div className="form-grid">
              <Field label="Supplier quotation / reference" err={fieldErr.supplier_reference}>
                <input className="form-control" placeholder="e.g. GAL-2026-987" value={form.supplier_reference} onChange={set('supplier_reference')} />
              </Field>
              <Field label="Internal notes" err={fieldErr.notes}>
                <input className="form-control" placeholder="Add any additional notes..." value={form.notes} onChange={set('notes')} />
              </Field>
            </div>
          </SectionBody>
        </section>

        <div className="d-flex gap-2">
          <button type="button" className="btn btn-secondary" onClick={onCancel}>Cancel</button>
          <button className="btn btn-primary" disabled={busy}>
            <i className="bi bi-save"></i>
            {busy ? 'Saving...' : isEdit ? 'Save changes' : 'Create PO'}
          </button>
        </div>
      </form>
    </div>
  );
}

function SummaryBox({ label, value, strong }) {
  return (
    <div style={{
      border: '1px solid var(--border-color)', borderRadius: 'var(--radius-md)', padding: '.55rem .75rem',
      background: strong ? 'var(--blue-50)' : undefined,
    }}>
      <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--ink-500)' }}>{label}</div>
      <div style={{ fontSize: 'var(--fs-lg)', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{value}</div>
    </div>
  );
}

/* ------------------------------------------------------------------ view */

function EditPO({ id }) {
  const { can, user } = useAuth();
  const { notify } = useApp();
  const [po, setPo] = useState(null);
  const [approval, setApproval] = useState(null);
  const [deciding, setDeciding] = useState(null);   // 'approve' | 'reject' | null
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [receiving, setReceiving] = useState(null);
  const [editing, setEditing] = useState(false);
  const [loads, setLoads] = useState(null);         // loads received on this order, with landed cost
  const [loadsError, setLoadsError] = useState('');
  const [newReceipt, setNewReceipt] = useState(null);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const p = await api.purchaseOrders.get(id);
      setPo(p);
      setLoadsError('');
      api.goodsReceipts.landedReport({ company: p.company, purchase_order: p.id, ...(p.currency ? { currency: p.currency } : {}) })
        .then(setLoads)
        .catch((err) => { setLoads(null); setLoadsError(errorMessage(err)); });
      if (p.status === 'AWAITING_APPROVAL') {
        const reqs = await api.approvals
          .listAll({ doc_type: 'PurchaseOrder', status: 'PENDING', company: p.company })
          .catch(() => []);
        setApproval(reqs.find((r) => String(r.object_id) === String(p.id)) || null);
      } else {
        setApproval(null);
      }
    } catch (err) { setError(errorMessage(err)); }
    finally { setLoading(false); }
  }, [id]);

  useEffect(() => { load(); }, [load]);

  if (loading && !po) {
    return <div><section className="page-card"><TableSkeleton rows={6} columns={6} /></section></div>;
  }
  if (error && !po) {
    return (
      <div>
        <div className="alert alert-danger" role="alert">
          <span style={{ flex: 1 }}>{error}</span>
          <button type="button" className="btn btn-sm btn-outline-danger" onClick={load}>Try again</button>
        </div>
      </div>
    );
  }
  if (!po) return null;

  // Only drafts are editable (the server enforces the same rule).
  if (editing && po.status === 'DRAFT') {
    return (
      <POForm
        po={po}
        onCancel={() => setEditing(false)}
        onSaved={() => { setEditing(false); load(); }}
      />
    );
  }

  const submit = async () => {
    try {
      const res = await api.purchaseOrders.submit(po.id);
      notify(res.approval_request ? 'Sent for approval.' : 'Approved.', 'success');
      load();
    } catch (err) { notify(errorMessage(err), 'error'); }
  };

  const cancel = async () => {
    if (!window.confirm(`Cancel ${po.reference}?`)) return;
    try { await api.purchaseOrders.cancel(po.id); notify('Cancelled.', 'success'); load(); }
    catch (err) { notify(errorMessage(err), 'error'); }
  };

  const decide = async (comment) => {
    try {
      if (deciding === 'approve') await api.approvals.approve(approval.id, comment);
      else await api.approvals.reject(approval.id, comment);
      notify(deciding === 'approve' ? 'Purchase order approved.' : 'Purchase order rejected and returned to draft.', 'success');
      setDeciding(null);
      load();
    } catch (err) { notify(errorMessage(err), 'error'); setDeciding(null); }
  };

  const lines = po.lines || [];
  const costs = po.costs || [];
  const lc = po.landed_cost;
  const hasCosts = costs.length > 0 && !!lc;
  const lcLine = (lineId) => lc?.lines?.find((x) => x.line === lineId);
  const lcCost = (costId) => lc?.costs?.find((x) => x.id === costId);
  const lcCcy = lc?.currency || po.currency || '';
  const canEdit = can('procurement.edit');
  const canTakeDelivery = ['APPROVED', 'PARTIALLY_RECEIVED'].includes(po.status);
  const openLine = lines.find((l) => Number(l.received_quantity || 0) < Number(l.quantity));
  // the person who submitted the request cannot approve it (the server enforces this too)
  const canDecide = po.status === 'AWAITING_APPROVAL' && approval && approval.created_by !== user?.id;

  return (
    <div>
      <div className="page-header">
        <div className="page-header__lead">
          <div className="page-header__text">
            <h1 className="page-title">
              {po.reference}{' '}
              <span className={`status-pill ${poStatusPill(po.status)}`}>{po.status.replace(/_/g, ' ')}</span>
            </h1>
            <p className="page-subtitle">
              {po.supplier_label || po.supplier} · {fmtMoney(po.total, po.currency)}
              {hasCosts && ` · landed ${fmtMoney(lc.landed_total, lcCcy)}`}
            </p>
          </div>
        </div>
        <div className="page-header__actions">
          <Link to="/procurement/purchase-orders" className="btn btn-secondary">
            <i className="bi bi-arrow-left"></i>
            Purchase orders
          </Link>
          {po.status === 'DRAFT' && canEdit && (
            <button className="btn btn-secondary" onClick={() => setEditing(true)}>
              <i className="bi bi-pencil"></i>
              Edit
            </button>
          )}
          {po.status === 'DRAFT' && canEdit && (
            <button className="btn btn-primary" onClick={submit}>
              <i className="bi bi-send"></i>
              Submit
            </button>
          )}
          {canDecide && (
            <>
              <button className="btn btn-outline-danger" onClick={() => setDeciding('reject')}>
                <i className="bi bi-x-octagon"></i>
                Reject
              </button>
              <button className="btn btn-success" onClick={() => setDeciding('approve')}>
                <i className="bi bi-check-circle"></i>
                Approve
              </button>
            </>
          )}
          {canTakeDelivery && can('inventory.edit') && (
            <button className="btn btn-primary" onClick={() => setReceiving(openLine || lines[0] || null)}>
              <i className="bi bi-box-arrow-in-down"></i>
              Receive into our tank
            </button>
          )}
          {canTakeDelivery && can('shipments.edit') && (
            <Link className="btn btn-secondary" to={`/logistics/shipments?new=1&supply=DIRECT&po=${po.id}`}>
              <i className="bi bi-truck"></i>
              Send straight to customer
            </Link>
          )}
          {['DRAFT', 'AWAITING_APPROVAL', 'APPROVED'].includes(po.status) && canEdit && (
            <button className="btn btn-outline-danger" onClick={cancel}>
              <i className="bi bi-x-circle"></i>
              Cancel
            </button>
          )}
        </div>
      </div>

      {newReceipt && (
        <div className="alert alert-success" role="status">
          <span style={{ flex: 1 }}>
            {newReceipt.reference} received. Add its transport, customs, cess and other costs so the stock carries the full landed cost.
          </span>
          <Link className="btn btn-sm btn-primary" to={`/procurement/receipts/${newReceipt.id}`}>Add landed costs</Link>
        </div>
      )}

      <section className="page-card">
        <SectionHeader first icon="bi-info-circle" title="Order Details" />
        <SectionBody>
          <KV items={[
            ['Company', po.company_label || po.company],
            ['Supplier', po.supplier_label || po.supplier],
            ['Requisition', po.requisition_label || '—'],
            ['Order date', po.order_date],
            ['Expected loading', po.expected_loading_date || '—'],
            ['Loading depot', po.loading_depot_label || '—'],
            ['Collection location', po.collection_location || '—'],
            ['Delivery location', po.delivery_location || '—'],
            ['Payment terms', `${po.payment_terms_days} days`],
            ['Currency', po.currency || 'functional'],
            ['Exchange rate', po.exchange_rate || '—'],
            ['Supplier quotation / reference', po.supplier_reference || '—'],
            ['Internal notes', po.notes || '—'],
          ]} />
        </SectionBody>
      </section>

      <section className="page-card">
        <SectionHeader first icon="bi-list-ul" title="Lines" subtitle={`${lines.length} line${lines.length !== 1 ? 's' : ''}`} />
        {!lines.length ? (
          <EmptyState icon="bi-droplet" title="No lines" />
        ) : (
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr>
                    <th>Product</th>
                    <th className="text-right">Qty</th>
                    <th className="text-right">Received</th>
                    <th className="text-right">Unit price</th>
                    <th className="text-right">Total</th>
                    <th>Tax</th>
                    {hasCosts && <th className="text-right">Landed / L</th>}
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l) => (
                    <tr key={l.id}>
                      <td className="cell-name">{l.product_label || l.product}</td>
                      <td className="cell-num">{Number(l.quantity).toLocaleString()}</td>
                      <td className="cell-num">{Number(l.received_quantity || 0).toLocaleString()}</td>
                      <td className="cell-num">{Number(l.unit_price).toFixed(6)}</td>
                      <td className="cell-num">{fmtMoney(l.line_total)}</td>
                      <td>{l.tax_code || '—'}</td>
                      {hasCosts && <td className="cell-num">{fmtRate(lcLine(l.id)?.landed_per_litre)}</td>}
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr><td colSpan={4}>Subtotal</td><td className="cell-num">{fmtMoney(po.subtotal)}</td><td />{hasCosts && <td />}</tr>
                  <tr><td colSpan={4}>Tax</td><td className="cell-num">{fmtMoney(po.tax_total)}</td><td />{hasCosts && <td />}</tr>
                  <tr><td colSpan={4}><strong>Total</strong></td><td className="cell-num"><strong>{fmtMoney(po.total)}</strong></td><td />{hasCosts && <td />}</tr>
                </tfoot>
              </table>
            </div>
          </div>
        )}
      </section>

      {costs.length > 0 && (
        <section className="page-card">
          <SectionHeader
            first
            icon="bi-truck"
            title="Additional estimated costs"
            subtitle={`${costs.length} cost${costs.length !== 1 ? 's' : ''} · estimates, not posted`}
          />
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr>
                    <th>Category</th>
                    <th>Description</th>
                    <th>Supplier / payee</th>
                    <th className="text-right">Amount</th>
                    <th className="text-right">In {lcCcy || 'order currency'}</th>
                    <th>Tax code</th>
                    <th>Allocation</th>
                  </tr>
                </thead>
                <tbody>
                  {costs.map((c) => (
                    <tr key={c.id}>
                      <td className="cell-name">{catLabel(c.category)}</td>
                      <td>{c.description || '—'}</td>
                      <td>{c.payee || '—'}</td>
                      <td className="cell-num">{fmtMoney(c.amount, c.currency || '')}</td>
                      <td className="cell-num">{fmtMoney(lcCost(c.id)?.amount_in_po_currency)}</td>
                      <td>{c.tax_code || '—'}</td>
                      <td>{allocLabel(c.allocation_method)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td colSpan={4}><strong>Additional costs total</strong></td>
                    <td className="cell-num"><strong>{fmtMoney(lc?.additional_total, lcCcy)}</strong></td>
                    <td colSpan={2} />
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        </section>
      )}

      {hasCosts && (
        <section className="page-card">
          <SectionHeader first icon="bi-calculator" title="Estimated landed cost" subtitle={`in ${lcCcy}`} />
          <SectionBody>
            {(lc.warnings || []).map((w, i) => <div key={i} className="alert alert-warning py-2">{w}</div>)}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(11rem,1fr))', gap: '.6rem' }}>
              <SummaryBox label="Product subtotal" value={fmtMoney(lc.product_subtotal, lcCcy)} />
              <SummaryBox label="Additional costs" value={fmtMoney(lc.additional_total, lcCcy)} />
              <SummaryBox label="Total estimated landed cost" value={fmtMoney(lc.landed_total, lcCcy)} strong />
              <SummaryBox label="Landed cost per litre" value={fmtRate(lc.landed_per_litre, lcCcy)} strong />
              <SummaryBox label="Original price per litre" value={fmtRate(lc.product_price_per_litre, lcCcy)} />
              <SummaryBox label="Additional cost per litre" value={fmtRate(lc.additional_per_litre, lcCcy)} />
              <SummaryBox label="Total quantity" value={`${Number(lc.litres).toLocaleString()} L`} />
            </div>
            <p className="text-muted-soft mt-3 mb-0" style={{ fontSize: '0.8125rem' }}>
              Estimates only, for planning. The actual landed cost is in Loads on this order, from the costs entered on each load.
            </p>
          </SectionBody>
        </section>
      )}

      <section className="page-card">
        <SectionHeader first icon="bi-box-seam" title="Loads on this order"
          subtitle={loads ? `actual posted costs, in ${loads.currency}` : 'actual posted costs'} />
        {loadsError ? (
          <SectionBody><div className="alert alert-danger mb-0" role="alert">{loadsError}</div></SectionBody>
        ) : !loads ? (
          <TableSkeleton rows={2} columns={8} />
        ) : !loads.rows.length ? (
          <EmptyState icon="bi-box-seam" title="Nothing received or sent yet" />
        ) : (
          <>
            {loads.warnings?.length > 0 && (
              <SectionBody>{loads.warnings.map((w) => <div key={w} className="alert alert-warning py-2">{w}</div>)}</SectionBody>
            )}
            <div className="table-wrap">
              <div className="table-responsive">
                <table className="table table-hover mb-0">
                  <thead>
                    <tr>
                      <th>Load</th><th>Date</th><th>Truck</th><th>Went to</th><th className="text-right">Litres</th>
                      <th className="text-right">Supplier cost</th><th className="text-right">Other costs</th>
                      <th className="text-right">Landed cost</th><th className="text-right">Landed / L</th>
                    </tr>
                  </thead>
                  <tbody>
                    {loads.rows.map((r) => (
                      <tr key={r.id}>
                        <td><Link className="cell-mono text-brand fw-600" to={`/procurement/receipts/${r.id}`}>{r.reference}</Link></td>
                        <td>{r.date}</td>
                        <td>{r.truck || '—'}{r.truck_type && <div className="text-muted-soft">{r.truck_type === 'OWNED' ? 'own' : 'hired'}</div>}</td>
                        <td>
                          {r.direct
                            ? <>Customer{r.shipment && <> · <Link to={`/logistics/shipments/${r.shipment}`}>{r.shipment_reference}</Link></>}</>
                            : `Tank ${r.tank_code || ''}`}
                        </td>
                        <td className="cell-num">{fmtLitres(r.litres)}</td>
                        <td className="cell-num">{fmtMoney(r.supplier_cost)}</td>
                        <td className="cell-num">{fmtMoney(r.extra_cost)}</td>
                        <td className="cell-num">{fmtMoney(r.landed_cost)}</td>
                        <td className="cell-num">{fmtPerLitre(r.landed_per_litre)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td colSpan={4}><strong>Total · {loads.totals.loads} load(s)</strong></td>
                      <td className="cell-num"><strong>{fmtLitres(loads.totals.litres)}</strong></td>
                      <td className="cell-num">{fmtMoney(loads.totals.supplier_cost)}</td>
                      <td className="cell-num">{fmtMoney(loads.totals.extra_cost)}</td>
                      <td className="cell-num"><strong>{fmtMoney(loads.totals.landed_cost)}</strong></td>
                      <td className="cell-num">{fmtPerLitre(loads.totals.landed_per_litre)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
            {loads.rows.some((r) => r.direct) && (
              <SectionBody>
                <p className="text-muted-soft mb-0" style={{ fontSize: '0.8125rem' }}>
                  For fuel sent straight to a customer, transport and other costs are entered on the shipment. Its cost sheet has the full cost.
                </p>
              </SectionBody>
            )}
          </>
        )}
      </section>

      {deciding && (
        <DecisionModal
          po={po}
          approving={deciding === 'approve'}
          onClose={() => setDeciding(null)}
          onSubmit={decide}
        />
      )}

      {receiving && (
        <ReceiveModal
          po={po}
          line={receiving}
          onClose={() => setReceiving(null)}
          onDone={(grn) => { setReceiving(null); setNewReceipt(grn?.id ? grn : null); notify('Goods received.', 'success'); load(); }}
        />
      )}
    </div>
  );
}

function DecisionModal({ po, approving, onClose, onSubmit }) {
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    await onSubmit(comment);
    setBusy(false);
  };

  return (
    <Modal
      show
      onClose={onClose}
      title={approving ? 'Approve purchase order' : 'Reject purchase order'}
      subtitle={po.reference}
      icon={approving ? 'bi-check-circle' : 'bi-x-octagon'}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className={`btn ${approving ? 'btn-success' : 'btn-danger'}`} type="submit" form="decisionForm" disabled={busy}>
            <i className={`bi ${approving ? 'bi-check-lg' : 'bi-x-lg'}`}></i>
            {busy ? 'Saving...' : approving ? 'Approve' : 'Reject'}
          </button>
        </>
      }
    >
      <form id="decisionForm" onSubmit={submit}>
        <p className="mb-3">
          {po.supplier_label || po.supplier} · {fmtMoney(po.total, po.currency)}
        </p>
        <Field label={approving ? 'Comment (optional)' : 'Reason for rejection'} required={!approving}>
          <textarea
            className="form-control"
            rows={3}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            required={!approving}
          />
        </Field>
        {!approving && (
          <p className="text-muted-soft mt-3 mb-0" style={{ fontSize: '0.8125rem' }}>
            A rejected order goes back to draft so it can be edited and submitted again.
          </p>
        )}
      </form>
    </Modal>
  );
}

const normReg = (s) => String(s || '').toUpperCase().replace(/\s+/g, ' ').trim();

/** Searchable plate field: pick from own / hired trucks, or keep a plate typed by hand. */
function VehiclePicker({ value, onChange, options }) {
  const [open, setOpen] = useState(false);
  const q = normReg(value);
  const shown = options.filter((o) => !q || o.reg.includes(q) || (o.meta || '').toUpperCase().includes(q));
  const exact = options.some((o) => o.reg === q);
  const groups = [...new Set(shown.map((o) => o.group))];
  const rowStyle = {
    display: 'flex', justifyContent: 'space-between', gap: '.75rem', width: '100%', textAlign: 'left',
    padding: '.4rem .75rem', border: 0, background: 'none', color: 'inherit', cursor: 'pointer', fontSize: 'var(--fs-sm)',
  };

  return (
    <div style={{ position: 'relative' }}>
      <input
        className="form-control font-mono"
        value={value}
        placeholder="Search or type a plate"
        autoComplete="off"
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onChange={(e) => { onChange(e.target.value); setOpen(true); }}
      />
      {open && (shown.length > 0 || (q && !exact)) && (
        <div style={{
          position: 'absolute', zIndex: 20, left: 0, right: 0, top: '100%', marginTop: '.25rem', maxHeight: '14rem', overflowY: 'auto',
          background: 'var(--surface,#fff)', border: '1px solid var(--border-color)', borderRadius: 'var(--radius-md)', boxShadow: 'var(--shadow-md)',
        }}>
          {groups.map((g) => (
            <div key={g}>
              <div style={{ padding: '.3rem .75rem', fontSize: 'var(--fs-xs)', fontWeight: 700, color: 'var(--ink-500)', background: 'var(--bg-app,#f3f4f6)' }}>{g}</div>
              {shown.filter((o) => o.group === g).map((o) => (
                <button
                  type="button"
                  key={o.key}
                  disabled={!!o.reason}
                  style={{ ...rowStyle, opacity: o.reason ? 0.5 : 1, cursor: o.reason ? 'not-allowed' : 'pointer' }}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => { onChange(o.reg); setOpen(false); }}
                >
                  <span><strong className="font-mono">{o.reg}</strong>{o.meta ? ` · ${o.meta}` : ''}</span>
                  <span style={{ color: 'var(--ink-500)' }}>
                    {o.capacity ? `${o.capacity.toLocaleString()} L` : ''}{o.reason ? ` (${o.reason})` : ''}
                  </span>
                </button>
              ))}
            </div>
          ))}
          {q && !exact && (
            <button type="button" style={{ ...rowStyle, borderTop: '1px solid var(--border-color)' }}
                    onMouseDown={(e) => e.preventDefault()} onClick={() => { onChange(q); setOpen(false); }}>
              <span>Use <strong className="font-mono">{q}</strong> as typed</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function ReceiveModal({ po, line, onClose, onDone }) {
  const [tanks, setTanks] = useState([]);
  const [onHand, setOnHand] = useState({});          // { tankId: litres currently in the tank }
  const [form, setForm] = useState({
    line: line?.id || '', tank: '', observed_volume: '',
    standardized_volume: '', temperature_c: '', density: '',
    receipt_date: todayISO(), delivery_note: '', vehicle_reg: '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldErr, setFieldErr] = useState({});
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  useEffect(() => {
    Promise.all([
      api.storageTanks.listAll({ company: po.company }),
      api.stockBalances.listAll({ company: po.company }),
    ]).then(([t, b]) => {
      setTanks(t);
      const m = {};
      b.forEach((x) => { m[x.tank] = (m[x.tank] || 0) + Number(x.quantity || 0); });
      setOnHand(m);
    }).catch(() => {});
  }, [po.company]);

  // ---- vehicles: own fleet + hired trucks, and the truck of a linked shipment (filled in automatically)
  const [vehicleOptions, setVehicleOptions] = useState([]);
  const [vehicleHint, setVehicleHint] = useState('');
  useEffect(() => {
    Promise.all([
      api.vehicles.listAll({ company: po.company }).catch(() => []),
      api.transporterVehicles.listAll({ company: po.company, kind: 'TRUCK' }).catch(() => []),
      api.purchaseOrders.vehicleSuggestion(po.id).catch(() => ({})),
    ]).then(([own, hired, sug]) => {
      setVehicleOptions([
        ...own.map((v) => ({
          key: `v${v.id}`, reg: normReg(v.registration_number), group: 'Own fleet',
          meta: [v.make, v.model].filter(Boolean).join(' '), capacity: Number(v.tank_capacity) || 0,
          reason: ['MAINTENANCE', 'INACTIVE'].includes(v.status) ? v.status.toLowerCase() : '',
        })),
        ...hired.map((t) => ({
          key: `t${t.id}`, reg: normReg(t.registration_number), group: `Hired · ${t.transporter_label || 'transporter'}`,
          meta: t.driver_name || '', capacity: Number(t.capacity) || 0, reason: t.status === 'INACTIVE' ? 'inactive' : '',
        })),
      ]);
      if (sug?.registration_number) {
        setForm((f) => (f.vehicle_reg ? f : { ...f, vehicle_reg: normReg(sug.registration_number) }));
        setVehicleHint(`Filled in from shipment ${sug.shipment} (${sug.ownership === 'HIRED' ? 'hired truck' : 'own truck'}). You can change it.`);
      }
    });
  }, [po.company, po.id]);
  const vehicleMatch = vehicleOptions.find((o) => o.reg === normReg(form.vehicle_reg));

  // ---- tank info: product held, fill level and room left
  const selLine = (po.lines || []).find((l) => String(l.id) === String(form.line));
  const info = (t) => {
    const qty = onHand[t.id] || 0;
    const cap = Number(t.capacity) || 0;
    return { qty, cap, pct: cap ? (qty / cap) * 100 : null, free: cap ? cap - qty : null };
  };
  const pctText = (p) => (p == null ? 'level n/a' : `${Math.round(p)}% full`);
  const blocked = (t) => {
    if (['MAINTENANCE', 'INACTIVE'].includes(t.status)) return `${t.status.toLowerCase()}`;
    if (t.product && selLine && String(t.product) !== String(selLine.product)) return `holds ${t.product_label || 'another product'}`;
    return '';
  };
  const tankOptions = [...tanks].sort((a, b) => Number(!!blocked(a)) - Number(!!blocked(b)) || String(a.code).localeCompare(String(b.code)));
  const selTank = tanks.find((t) => String(t.id) === String(form.tank));
  const selInfo = selTank ? info(selTank) : null;
  const incoming = Number(form.standardized_volume || form.observed_volume) || 0;
  const projected = selInfo ? selInfo.qty + incoming : 0;
  const projectedPct = selInfo?.cap ? (projected / selInfo.cap) * 100 : null;
  const overflow = selInfo?.cap && projected > selInfo.cap ? projected - selInfo.cap : 0;

  // a tank that no longer fits the chosen line (different product) is cleared
  useEffect(() => {
    if (selTank && blocked(selTank)) setForm((f) => ({ ...f, tank: '' }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.line]);

  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setError(''); setFieldErr({});
    try {
      const body = { ...form };
      body.vehicle_reg = normReg(body.vehicle_reg);
      if (!body.vehicle_reg) delete body.vehicle_reg;
      ['standardized_volume', 'temperature_c', 'density'].forEach((k) => { if (!body[k]) delete body[k]; });
      const grn = await api.purchaseOrders.receive(po.id, body);
      onDone(grn);
    } catch (err) { setError(errorMessage(err)); setFieldErr(fieldErrors(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title="Receive goods"
      subtitle={po.reference}
      icon="bi-box-arrow-in-down"
      size="lg"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="receiveForm" disabled={busy}>
            <i className="bi bi-check-lg"></i>
            {busy ? 'Receiving...' : 'Receive'}
          </button>
        </>
      }
    >
      <form id="receiveForm" onSubmit={submit}>
        <h6 className="modal-section-title"><i className="bi bi-card-text" aria-hidden="true"></i>Receipt Details</h6>
        <div className="form-grid">
          <Field label="Line" required err={fieldErr.line} span>
            <select className="form-select" value={form.line} onChange={set('line')} required>
              <option value="">—</option>
              {(po.lines || []).map((l) => (
                <option key={l.id} value={l.id}>
                  {l.product_label || l.product} · ordered {Number(l.quantity).toLocaleString()} · received {Number(l.received_quantity || 0).toLocaleString()}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Tank" required err={fieldErr.tank}>
            <select className="form-select" value={form.tank} onChange={set('tank')} required>
              <option value="">—</option>
              {tankOptions.map((t) => {
                const why = blocked(t);
                return (
                  <option key={t.id} value={t.id} disabled={!!why}>
                    {t.code}{t.depot_label ? ` · ${t.depot_label}` : ''} · {t.product_label || 'Empty (no product yet)'} · {pctText(info(t).pct)}
                    {why ? ` (${why})` : ''}
                  </option>
                );
              })}
            </select>
          </Field>
          <Field label="Receipt date" required>
            <input type="date" className="form-control" value={form.receipt_date} onChange={set('receipt_date')} required />
          </Field>
          <Field label="Delivery note">
            <input className="form-control" value={form.delivery_note} onChange={set('delivery_note')} />
          </Field>
          <Field label="Vehicle reg">
            <>
              <VehiclePicker
                value={form.vehicle_reg}
                options={vehicleOptions}
                onChange={(v) => { setVehicleHint(''); setForm((f) => ({ ...f, vehicle_reg: v })); }}
              />
              {vehicleHint && <div className="form-text-hint">{vehicleHint}</div>}
              {vehicleMatch?.reason && (
                <div className="form-text-hint" style={{ color: '#c2272d' }}>This vehicle is {vehicleMatch.reason}.</div>
              )}
              {form.vehicle_reg && !vehicleMatch && vehicleOptions.length > 0 && (
                <div className="form-text-hint">Not in your fleet or transporter list. It will be saved as typed.</div>
              )}
              {vehicleMatch?.capacity > 0 && incoming > vehicleMatch.capacity && (
                <div className="form-text-hint" style={{ color: '#b45309' }}>
                  Truck capacity is {vehicleMatch.capacity.toLocaleString()} L but you are receiving {Math.round(incoming).toLocaleString()} L.
                </div>
              )}
            </>
          </Field>
        </div>

        {selTank && selInfo && (
          <div style={{ border: '1px solid var(--border-color)', borderRadius: 'var(--radius-md)', padding: '.7rem .9rem', margin: '.2rem 0 1rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap', fontSize: 'var(--fs-sm)' }}>
              <span><strong>{selTank.code}</strong> · {selTank.product_label || 'Empty (no product yet)'}</span>
              <span>
                {Math.round(selInfo.qty).toLocaleString()} L{selInfo.cap ? ` of ${Math.round(selInfo.cap).toLocaleString()} L` : ''}
                {selInfo.pct != null ? ` · ${Math.round(selInfo.pct)}% full` : ''}
              </span>
            </div>
            {selInfo.cap > 0 && (
              <div style={{ height: '.55rem', borderRadius: '999px', background: 'var(--border-color)', margin: '.5rem 0', overflow: 'hidden', display: 'flex' }}>
                <div style={{ width: `${Math.min(selInfo.pct, 100)}%`, background: 'var(--blue-600)' }} />
                {incoming > 0 && (
                  <div style={{ width: `${Math.max(0, Math.min(projectedPct, 100) - Math.min(selInfo.pct, 100))}%`, background: overflow ? '#c2272d' : '#60a5fa' }} />
                )}
              </div>
            )}
            <div style={{ fontSize: 'var(--fs-xs)', color: overflow ? '#c2272d' : 'var(--ink-500)' }}>
              {overflow
                ? `This receipt is ${Math.round(overflow).toLocaleString()} L more than the tank can take.`
                : selInfo.free != null
                  ? `Room left: ${Math.round(selInfo.free).toLocaleString()} L${incoming > 0 ? ` · after this receipt: ${Math.round(projectedPct)}% full` : ''}`
                  : 'No capacity set for this tank.'}
            </div>
          </div>
        )}

        <h6 className="modal-section-title"><i className="bi bi-thermometer-half" aria-hidden="true"></i>Volume & Measurement</h6>
        <div className="form-grid">
          <Field label="Observed volume (L)" required err={fieldErr.observed_volume}>
            <input type="number" step="0.001" className="form-control num" value={form.observed_volume} onChange={set('observed_volume')} required />
          </Field>
          <Field label="Standardized volume (L)">
            <input type="number" step="0.001" className="form-control num" value={form.standardized_volume} onChange={set('standardized_volume')} />
          </Field>
          <Field label="Temperature (°C)">
            <input type="number" step="0.01" className="form-control num" value={form.temperature_c} onChange={set('temperature_c')} />
          </Field>
          <Field label="Density">
            <input type="number" step="0.0001" className="form-control num" value={form.density} onChange={set('density')} />
          </Field>
        </div>
        <p className="text-muted-soft mt-3" style={{ fontSize: '0.8125rem' }}>
          Stock moves into the tank at the PO price. Receive one truckload at a time, with its plate. After receiving, add the
          load&apos;s transport, customs, cess and other costs; they are added to the stock cost. GRNI is credited until the invoice is posted.
        </p>

        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}