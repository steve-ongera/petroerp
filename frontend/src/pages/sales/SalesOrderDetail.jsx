/**
 * Sales order detail (create, view and edit).
 * - POST   /sales-orders/                  create with lines + pricing method per line
 * - PUT    /sales-orders/:id/              edit (server allows this only while the order is DRAFT;
 *                                          lines are replaced and apply_line_pricing runs again)
 * - DELETE /sales-orders/:id/              delete a DRAFT order
 * - POST   /sales-orders/:id/reserve/  { depot }   -> creates StockReservation rows
 * - POST   /sales-orders/:id/submit/
 * - POST   /sales-orders/:id/cancel/
 * - POST   /approvals/:requestId/approve/ | reject/  { comment }  (the order's pending approval request)
 *
 * Form helpers (display only, the server stays the authority for price, cost, margin and tax):
 * - live line totals, tax and order total
 * - estimated cost per litre and margin per line (from the purchase order's landed cost when the form is opened
 *   with ?po=<id>, otherwise from the average cost of stock). Shown only when it is in the order currency.
 * - tax code per line (active, verified tax configs; blank = Exempt)
 * - customer contract picker (fills pricing method and fixed price)
 * - customer credit status (limit, exposure, available)
 *
 * Purchase order: every sales order carries the purchase order its fuel is bought against, so the shipment form
 * fills the supplier, price and dispatch location by itself. It is chosen automatically (the order of the trip
 * being followed, or the only open purchase order) and can be changed; it also fills currency, delivery location
 * and lines when those are still empty. The server refuses an order from another legal entity.
 *
 * Open the create form from a purchase order with  /sales/orders/new?po=<purchaseOrderId>  to pre-fill the
 * legal entity, currency, delivery location, products and quantities.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useAuth, useApp } from '../../context/AppContext';
import api, { errorMessage, fieldErrors } from '../../services/api';
import Modal from '../../components/Modal';
import Field from '../../components/Field';
import TableSkeleton from '../../components/TableSkeleton';
import { SectionHeader, SectionBody, KV, EmptyState } from '../../components/PageSection';
import { orderStatusPill } from './SalesOrders';
import { getJourney } from '../../components/TripJourney';

const PRICING = ['FIXED', 'MARKET', 'COST_PLUS'];
// Purchase orders a sales order can be bought against.
const PO_USABLE = ['APPROVED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'INVOICED'];
const INCOTERMS = ['EXW', 'FCA', 'FOB', 'CFR', 'CIF', 'DAP', 'DDP'];
const fmtMoney = (n, c = '') => {
  if (n == null || n === '') return '\u2014';
  const x = Number(n);
  return Number.isNaN(x) ? String(n) : `${c ? `${c} ` : ''}${x.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
const fmtRate = (n, c = '') => {
  if (n == null || n === '' || Number.isNaN(Number(n))) return '\u2014';
  return `${c ? `${c} ` : ''}${Number(n).toLocaleString(undefined, { minimumFractionDigits: 4, maximumFractionDigits: 4 })}`;
};
const fmtPct = (n) => (n == null || Number.isNaN(n) ? '\u2014' : `${n.toFixed(1)}%`);
const num = (v) => Number(v) || 0;
const todayISO = () => new Date().toISOString().slice(0, 10);
const emptyLine = () => ({
  product: '', quantity: '', pricing_method: 'FIXED',
  unit_price: '', base_price: '', premium: '', target_margin_pct: '',
  tax_code: '', tax_rate: '',
});
const rightInput = { textAlign: 'right' };

/** Zero / null from the server means "not set" for these optional price fields. */
const nz = (v) => (v == null || v === '' || Number(v) === 0 ? '' : String(v));

/** Turn a saved order line into the shape the edit form works with. */
const lineFromApi = (l) => ({
  product: l.product != null ? String(l.product) : '',
  quantity: l.quantity != null ? String(l.quantity) : '',
  pricing_method: l.pricing_method || 'FIXED',
  unit_price: l.pricing_method === 'FIXED' && l.unit_price != null ? String(l.unit_price) : '',
  base_price: nz(l.base_price),
  premium: nz(l.premium),
  target_margin_pct: l.target_margin_pct == null ? '' : String(l.target_margin_pct),
  tax_code: l.tax_code || '',
  tax_rate: l.tax_rate != null && l.tax_code ? String(l.tax_rate) : '',
});

export default function SalesOrderDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const isNew = id === 'new';

  if (isNew) {
    return (
      <CreateSO
        onCreated={(so) => navigate(`/sales/orders/${so.id}`, { replace: true })}
        onCancel={() => navigate('/sales/orders')}
      />
    );
  }
  return <EditSO id={id} />;
}

function SummaryBox({ label, value, strong, tone }) {
  const color = tone === 'bad' ? '#c2272d' : tone === 'good' ? '#15803d' : undefined;
  return (
    <div style={{
      border: '1px solid var(--border-color)', borderRadius: 'var(--radius-md)', padding: '.55rem .75rem',
      background: strong ? 'var(--blue-50)' : undefined,
    }}>
      <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--ink-500)' }}>{label}</div>
      <div style={{ fontSize: 'var(--fs-lg)', fontWeight: 700, fontVariantNumeric: 'tabular-nums', color }}>{value}</div>
    </div>
  );
}

/* ---------------------------------------------------------------- shared order form (create + edit) */

/**
 * `initial` = a saved order -> edit mode (PUT). No `initial` -> create mode (POST).
 * `poId`    = create mode only: pre-fill from this purchase order.
 * The legal entity cannot be changed on an existing order (its customer and prices depend on it).
 */
function OrderForm({ initial, poId, onSaved, onCancel }) {
  const isEdit = Boolean(initial);
  const { user } = useAuth();
  const { companyParams, notify } = useApp();
  const companies = user?.companies || [];

  // The server requires a company. With "All entities" selected there is none, so the user picks it here.
  const [company, setCompany] = useState(() => (isEdit
    ? String(initial.company)
    : String(companyParams().company || (companies.length === 1 ? companies[0].id : ''))));
  const [currencies, setCurrencies] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [products, setProducts] = useState([]);
  const [taxConfigs, setTaxConfigs] = useState([]);
  const [contracts, setContracts] = useState([]);
  const [contract, setContract] = useState(() => (isEdit && initial.contract ? String(initial.contract) : ''));
  const [credit, setCredit] = useState(null);
  const [costMap, setCostMap] = useState({});          // { productId: { cost, ccy, source } }
  const [poSource, setPoSource] = useState(null);
  const [purchaseOrder, setPurchaseOrder] = useState(() => (isEdit && initial.purchase_order ? String(initial.purchase_order) : ''));
  const [poList, setPoList] = useState([]);
  const [poLoaded, setPoLoaded] = useState(false);
  const [poAuto, setPoAuto] = useState(false);          // chosen by the page, not by the user
  const poTouched = useRef(false);
  const [form, setForm] = useState(() => (isEdit ? {
    customer: initial.customer != null ? String(initial.customer) : '',
    order_date: initial.order_date || todayISO(),
    required_date: initial.required_date || '',
    delivery_location: initial.delivery_location || '',
    delivery_terms: initial.delivery_terms || '',
    currency: initial.currency || '',
  } : {
    customer: '', order_date: todayISO(), required_date: '',
    delivery_location: '', delivery_terms: '', currency: '',
  }));
  const [lines, setLines] = useState(() => (isEdit && initial.lines?.length ? initial.lines.map(lineFromApi) : [emptyLine()]));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldErr, setFieldErr] = useState({});
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const setLine = (i, k, v) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, [k]: v } : l)));
  // changing the tax code drops the saved rate so the server looks up the rate of the new code
  const pickTax = (i, code) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, tax_code: code, tax_rate: '' } : l)));

  useEffect(() => {
    Promise.all([api.products.listAll(), api.currencies.listAll()])
      .then(([p, c]) => { setProducts(p); setCurrencies(c); })
      .catch((err) => setError(errorMessage(err)));
  }, []);

  /** Take currency, delivery location and (when no line is filled in yet) the lines from a purchase order. */
  const fillFromPO = (p) => {
    setPoSource(p);
    setForm((f) => ({
      ...f,
      currency: f.currency || p.currency || '',
      delivery_location: f.delivery_location || p.delivery_location || '',
    }));
    if ((p.lines || []).length) {
      setLines((ls) => (ls.every((l) => !l.product && !l.quantity)
        ? p.lines.map((l) => ({ ...emptyLine(), product: String(l.product), quantity: String(l.quantity) }))
        : ls));
    }
  };

  // Opened from a purchase order (?po=): choose its legal entity and fill the form from it.
  useEffect(() => {
    if (isEdit || !poId) return undefined;
    let alive = true;
    api.purchaseOrders.get(poId)
      .then((p) => {
        if (!alive) return;
        poTouched.current = true;
        setCompany(String(p.company));
        setPurchaseOrder(String(p.id));
        fillFromPO(p);
      })
      .catch((err) => { if (alive) setError(`Could not load purchase order ${poId}: ${errorMessage(err)}`); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEdit, poId]);

  // Editing: load the saved purchase order for its landed cost.
  useEffect(() => {
    if (!isEdit || !initial.purchase_order) return;
    api.purchaseOrders.get(initial.purchase_order).then(setPoSource).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The purchase orders of this legal entity.
  useEffect(() => {
    setPoList([]); setPoLoaded(false);
    if (!company) return undefined;
    let alive = true;
    api.purchaseOrders.listAll({ company })
      .then((r) => { if (alive) { setPoList(r); setPoLoaded(true); } })
      .catch(() => { if (alive) setPoLoaded(true); });
    return () => { alive = false; };
  }, [company]);
  const poChoices = poList.filter((p) => PO_USABLE.includes(p.status) || String(p.id) === String(purchaseOrder));

  // New order and none chosen yet: the trip's purchase order, otherwise the only open one.
  useEffect(() => {
    if (isEdit || poId || !poLoaded || poTouched.current || purchaseOrder) return;
    const trip = getJourney();
    const open = poList.filter((p) => PO_USABLE.includes(p.status));
    const pick = open.find((p) => String(p.id) === String(trip?.po)) || (open.length === 1 ? open[0] : null);
    if (!pick) return;
    poTouched.current = true;
    setPurchaseOrder(String(pick.id)); setPoAuto(true); fillFromPO(pick);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEdit, poId, poLoaded, poList, purchaseOrder]);

  const pickPO = (value) => {
    poTouched.current = true; setPoAuto(false);
    setPurchaseOrder(value);
    const p = poList.find((x) => String(x.id) === String(value));
    if (p) fillFromPO(p); else setPoSource(null);
  };

  // Customers and tax codes belong to one legal entity.
  useEffect(() => {
    setCustomers([]); setTaxConfigs([]);
    if (!company) return undefined;
    let alive = true;
    api.customers.listAll({ company, status: 'ACTIVE' })
      .then((c) => { if (alive) setCustomers(c); })
      .catch((err) => { if (alive) setError(errorMessage(err)); });
    api.taxConfigs.listAll({ company })
      .then((t) => { if (alive) setTaxConfigs(t); })
      .catch(() => { if (alive) setTaxConfigs([]); });
    return () => { alive = false; };
  }, [company]);

  // Active contracts of the chosen customer (the contracts list has no customer filter, so it is filtered here).
  useEffect(() => {
    setContracts([]);
    if (!company || !form.customer) return undefined;
    let alive = true;
    api.customerContracts.listAll({ company, status: 'ACTIVE' })
      .then((cs) => {
        if (!alive) return;
        const on = form.order_date || todayISO();
        setContracts(cs.filter((c) => String(c.customer) === String(form.customer)
          && (!c.valid_from || c.valid_from <= on) && (!c.valid_to || c.valid_to >= on)));
      })
      .catch(() => { if (alive) setContracts([]); });
    return () => { alive = false; };
  }, [company, form.customer, form.order_date]);

  // Credit position of the chosen customer.
  useEffect(() => {
    setCredit(null);
    if (!form.customer) return undefined;
    let alive = true;
    api.customers.creditStatus(form.customer)
      .then((c) => { if (alive) setCredit(c); })
      .catch(() => { if (alive) setCredit(null); });
    return () => { alive = false; };
  }, [form.customer]);

  const companyCcy = companies.find((c) => String(c.id) === String(company))?.currency || '';
  const orderCcy = form.currency || companyCcy;

  // Estimated cost per litre: average stock cost, replaced by the purchase order's landed cost when we have one.
  useEffect(() => {
    setCostMap({});
    if (!company) return undefined;
    let alive = true;
    api.stockBalances.listAll({ company })
      .then((rows) => {
        if (!alive) return;
        const agg = {};
        rows.forEach((b) => {
          const k = String(b.product);
          agg[k] ||= { q: 0, v: 0 };
          agg[k].q += Number(b.quantity || 0);
          agg[k].v += Number(b.value || 0);
        });
        const map = {};
        Object.entries(agg).forEach(([k, a]) => {
          if (a.q > 0) map[k] = { cost: a.v / a.q, ccy: companyCcy, source: 'average stock cost' };
        });
        if (poSource?.landed_cost?.lines) {
          (poSource.lines || []).forEach((l) => {
            const lc = poSource.landed_cost.lines.find((x) => x.line === l.id);
            if (lc?.landed_per_litre != null) {
              map[String(l.product)] = { cost: Number(lc.landed_per_litre), ccy: poSource.landed_cost.currency, source: 'purchase order landed cost' };
            }
          });
        }
        setCostMap(map);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [company, companyCcy, poSource]);

  const changeCompany = (e) => {
    setCompany(e.target.value);
    setContract(''); setPurchaseOrder(''); setPoSource(null); setPoAuto(false); poTouched.current = false;
    setForm((f) => ({ ...f, customer: '', currency: '' }));
  };

  /** Picking a customer fills in their currency (it can be changed). Payment terms come from the customer record. */
  const pickCustomer = (e) => {
    const value = e.target.value;
    const c = customers.find((x) => String(x.id) === value);
    setContract('');
    setForm((f) => ({ ...f, customer: value, currency: c?.currency || f.currency }));
  };

  /** A contract fills the pricing method and the fixed price of the matching lines. */
  const pickContract = (value) => {
    setContract(value);
    const c = contracts.find((x) => String(x.id) === String(value));
    if (!c) return;
    if (c.currency) setForm((f) => ({ ...f, currency: c.currency }));
    setLines((ls) => ls.map((l) => {
      if (l.product && String(l.product) !== String(c.product)) return l;
      return {
        ...l, product: String(c.product), pricing_method: c.pricing_method,
        unit_price: c.pricing_method === 'FIXED' ? String(Number(c.price_per_litre)) : l.unit_price,
      };
    }));
  };

  // ---- live preview (display only)
  const taxRate = (l) => {
    const cfg = taxConfigs.find((t) => t.code === l.tax_code);
    return cfg ? num(cfg.rate_percent) : num(l.tax_rate);
  };
  const costOf = (l) => {
    const cm = costMap[String(l.product)];
    return cm && cm.ccy === orderCcy ? cm.cost : null;
  };
  const priceOf = (l) => {
    if (l.pricing_method === 'FIXED') return num(l.unit_price);
    if (l.pricing_method === 'MARKET') return l.base_price ? num(l.base_price) + num(l.premium) : 0;
    const c = costOf(l);
    const m = num(l.target_margin_pct);
    return c != null && m < 100 ? c / (1 - m / 100) : 0;
  };
  const rows = lines.map((l) => {
    const price = priceOf(l);
    const cost = costOf(l);
    const total = num(l.quantity) * price;
    const margin = price > 0 && cost != null ? ((price - cost) / price) * 100 : null;
    const product = products.find((p) => String(p.id) === String(l.product));
    const floor = product?.min_margin_pct;
    const below = floor != null && floor !== '' && margin != null && margin < num(floor);
    return { price, cost, total, margin, tax: total * taxRate(l) / 100, floor, below, name: product?.name };
  });
  const subtotal = rows.reduce((a, r) => a + r.total, 0);
  const taxTotal = rows.reduce((a, r) => a + r.tax, 0);
  const orderTotal = subtotal + taxTotal;
  const costTotal = lines.reduce((a, l, i) => a + (rows[i].cost != null ? rows[i].cost * num(l.quantity) : 0), 0);
  const allCosted = lines.length > 0 && lines.every((l, i) => !l.product || rows[i].cost != null);
  const orderMargin = allCosted && subtotal > 0 ? ((subtotal - costTotal) / subtotal) * 100 : null;
  const costSources = [...new Set(lines.map((l) => costMap[String(l.product)]).filter((c) => c && c.ccy === orderCcy).map((c) => c.source))];
  const missingCost = lines.some((l) => l.product && costOf(l) == null);
  const belowRows = rows.filter((r) => r.below);

  const creditLimit = credit ? num(credit.credit_limit) : 0;
  const creditAvail = credit && creditLimit > 0 ? num(credit.available) : null;
  const overCredit = creditAvail != null && orderCcy === companyCcy && orderTotal > creditAvail;
  const selectedCustomer = customers.find((c) => String(c.id) === String(form.customer));

  const submit = async (e) => {
    e.preventDefault(); setError(''); setFieldErr({});
    if (!company) { setError('Select the legal entity.'); return; }
    const used = lines.filter((l) => l.product || l.quantity);
    if (!used.length || used.some((l) => !l.product || !(Number(l.quantity) > 0))) {
      setError('Every line needs a product and a quantity above zero.'); return;
    }
    if (used.some((l) => l.pricing_method === 'FIXED' && !(Number(l.unit_price) > 0))) {
      setError('Enter a price for every FIXED line.'); return;
    }
    if (used.some((l) => l.pricing_method === 'COST_PLUS' && l.target_margin_pct === '')) {
      setError('Enter a target margin for every COST PLUS line.'); return;
    }
    setBusy(true);
    try {
      const body = {
        ...form, company: Number(company),
        lines: used.map((l) => ({
          product: l.product, quantity: l.quantity,
          pricing_method: l.pricing_method,
          ...(l.pricing_method === 'FIXED' ? { unit_price: l.unit_price } : {}),
          ...(l.pricing_method === 'MARKET' && l.base_price ? { base_price: l.base_price } : {}),
          ...(l.pricing_method === 'MARKET' && l.premium ? { premium: l.premium } : {}),
          ...(l.pricing_method === 'COST_PLUS' ? { target_margin_pct: l.target_margin_pct } : {}),
          // blank tax code = exempt. A saved rate is kept only while its code is unchanged.
          ...(l.tax_code ? { tax_code: l.tax_code, ...(l.tax_rate !== '' ? { tax_rate: l.tax_rate } : {}) } : {}),
        })),
      };

      let so;
      if (isEdit) {
        const newCurrency = form.currency || null;
        body.required_date = form.required_date || null;
        body.currency = newCurrency;
        body.contract = contract ? Number(contract) : null;
        body.purchase_order = purchaseOrder ? Number(purchaseOrder) : null;
        // The booked exchange rate belongs to the old currency; clear it so the server fetches the new one.
        if (newCurrency !== (initial.currency || null)) body.exchange_rate = null;
        so = await api.salesOrders.update(initial.id, body);
        notify('Sales order updated.', 'success');
      } else {
        ['required_date', 'currency'].forEach((k) => { if (!body[k]) delete body[k]; });
        if (contract) body.contract = Number(contract);
        if (purchaseOrder) body.purchase_order = Number(purchaseOrder);
        so = await api.salesOrders.create(body);
        notify('Sales order created.', 'success');
      }
      onSaved(so);
    } catch (err) { setError(errorMessage(err)); setFieldErr(fieldErrors(err)); }
    finally { setBusy(false); }
  };

  // An edited order may point at a customer who is no longer ACTIVE; keep them selectable.
  const customerMissing = form.customer && !customers.some((c) => String(c.id) === String(form.customer));
  const contractMissing = contract && !contracts.some((c) => String(c.id) === String(contract));
  const taxOptions = useMemo(() => taxConfigs.filter((t) => t.is_active && t.verified_at), [taxConfigs]);

  return (
    <>
      {error && <div className="alert alert-danger" role="alert">{error}</div>}

      <form onSubmit={submit}>
        <section className="page-card">
          <SectionHeader first icon="bi-card-text" title="Order Details" />
          <SectionBody>
            <div className="form-grid">
              <Field label="Legal entity" required err={fieldErr.company}>
                <select className="form-select" value={company} onChange={changeCompany} required disabled={isEdit}>
                  <option value="">&mdash;</option>
                  {companies.map((c) => <option key={c.id} value={c.id}>{c.code} &middot; {c.name}</option>)}
                </select>
              </Field>
              <Field label="Customer" required err={fieldErr.customer}>
                <select className="form-select" value={form.customer} onChange={pickCustomer} required disabled={!company}>
                  <option value="">{company ? '\u2014' : 'Select the legal entity first'}</option>
                  {customerMissing && (
                    <option value={form.customer}>{initial?.customer_label || `Customer #${form.customer}`}</option>
                  )}
                  {customers.map((c) => <option key={c.id} value={c.id}>{c.code} &middot; {c.name}</option>)}
                </select>
              </Field>
              <Field label="Customer contract" err={fieldErr.contract}>
                <>
                  <select className="form-select" value={contract} onChange={(e) => pickContract(e.target.value)} disabled={!form.customer}>
                    <option value="">{form.customer ? 'No contract' : 'Select the customer first'}</option>
                    {contractMissing && <option value={contract}>{initial?.contract_label || `Contract #${contract}`}</option>}
                    {contracts.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.reference} &middot; {String(c.pricing_method).replace('_', ' ')}
                        {c.pricing_method === 'FIXED' ? ` \u00b7 ${Number(c.price_per_litre)}` : ''}
                      </option>
                    ))}
                  </select>
                  {form.customer && !contracts.length && (
                    <p className="text-muted-soft mt-2 mb-0" style={{ fontSize: '0.8125rem' }}>This customer has no active contract on the order date.</p>
                  )}
                </>
              </Field>
              <Field label="Purchase order (where the fuel comes from)" err={fieldErr.purchase_order}>
                <>
                  <select className="form-select" value={purchaseOrder} onChange={(e) => pickPO(e.target.value)} disabled={!company}>
                    <option value="">{company ? 'None' : 'Select the legal entity first'}</option>
                    {poChoices.map((p) => (
                      <option key={p.id} value={p.id}>{p.reference} &middot; {p.supplier_label || p.supplier}</option>
                    ))}
                  </select>
                  {purchaseOrder && (
                    <p className="text-muted-soft mt-2 mb-0" style={{ fontSize: '0.8125rem' }}>
                      {poAuto ? 'Chosen automatically. Change it if it is the wrong one. ' : ''}
                      The shipment form will fill in the supplier, price and dispatch location from it.
                    </p>
                  )}
                </>
              </Field>
              <Field label="Currency" err={fieldErr.currency}>
                <select className="form-select" value={form.currency} onChange={set('currency')}>
                  <option value="">Company currency</option>
                  {currencies.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}
                </select>
              </Field>
              <Field label="Order date" required err={fieldErr.order_date}>
                <input type="date" className="form-control" value={form.order_date} onChange={set('order_date')} required />
              </Field>
              <Field label="Required date" err={fieldErr.required_date}>
                <input type="date" className="form-control" value={form.required_date} onChange={set('required_date')} />
              </Field>
              <Field label="Delivery location" err={fieldErr.delivery_location}>
                <input className="form-control" value={form.delivery_location} onChange={set('delivery_location')} />
              </Field>
              <Field label="Delivery terms" err={fieldErr.delivery_terms}>
                <>
                  <input className="form-control" list="delivery-terms-list" placeholder="e.g. DAP, CIF, FOB"
                         value={form.delivery_terms} onChange={set('delivery_terms')} />
                  <datalist id="delivery-terms-list">
                    {INCOTERMS.map((t) => <option key={t} value={t} />)}
                  </datalist>
                </>
              </Field>
            </div>

            {credit && (
              <div style={{ marginTop: '1rem' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(11rem,1fr))', gap: '.6rem' }}>
                  <SummaryBox label="Credit limit" value={creditLimit > 0 ? fmtMoney(creditLimit, companyCcy) : 'No limit set'} />
                  <SummaryBox label="Current exposure" value={fmtMoney(credit.exposure, companyCcy)} />
                  <SummaryBox label="Available credit" value={creditAvail != null ? fmtMoney(creditAvail, companyCcy) : '\u2014'}
                              tone={creditAvail != null && creditAvail <= 0 ? 'bad' : undefined} />
                  <SummaryBox label="Payment terms"
                              value={selectedCustomer ? `${selectedCustomer.credit_period_days} days` : '\u2014'} />
                </div>
                {(credit.overdue_invoices || []).length > 0 && (
                  <div className="alert alert-warning mt-2 mb-0" role="alert">
                    This customer has {credit.overdue_invoices.length} overdue invoice{credit.overdue_invoices.length !== 1 ? 's' : ''}.
                  </div>
                )}
                {overCredit && (
                  <div className="alert alert-danger mt-2 mb-0" role="alert">
                    This order ({fmtMoney(orderTotal, orderCcy)}) is more than the available credit. The invoice cannot be posted unless someone with credit override permission approves it.
                  </div>
                )}
              </div>
            )}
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
                    <th style={{ minWidth: '13rem' }}>Product</th>
                    <th className="text-right" style={{ minWidth: '8rem' }}>Qty</th>
                    <th style={{ minWidth: '9rem' }}>Pricing</th>
                    <th className="text-right" style={{ minWidth: '8rem' }}>Fixed / base price</th>
                    <th className="text-right" style={{ minWidth: '7rem' }}>Premium</th>
                    <th className="text-right" style={{ minWidth: '7rem' }}>Target margin %</th>
                    <th style={{ minWidth: '9rem' }}>Tax</th>
                    <th className="text-right" style={{ minWidth: '8rem' }}>Est. cost / L</th>
                    <th className="text-right" style={{ minWidth: '7rem' }}>Est. margin</th>
                    <th className="text-right" style={{ minWidth: '9rem' }}>Line total</th>
                    <th style={{ width: '3rem' }}></th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l, i) => {
                    const r = rows[i];
                    const savedTaxMissing = l.tax_code && !taxOptions.some((t) => t.code === l.tax_code);
                    return (
                      <tr key={i}>
                        <td>
                          <select className="form-select" value={l.product} onChange={(e) => setLine(i, 'product', e.target.value)}>
                            <option value="">&mdash;</option>
                            {products.map((p) => <option key={p.id} value={p.id}>{p.code} &middot; {p.name}</option>)}
                          </select>
                        </td>
                        <td><input type="number" step="0.001" className="form-control num" style={rightInput} value={l.quantity} onChange={(e) => setLine(i, 'quantity', e.target.value)} /></td>
                        <td>
                          <select className="form-select" value={l.pricing_method} onChange={(e) => setLine(i, 'pricing_method', e.target.value)}>
                            {PRICING.map((p) => <option key={p} value={p}>{p.replace('_', ' ')}</option>)}
                          </select>
                        </td>
                        <td>
                          {l.pricing_method === 'FIXED' ? (
                            <input type="number" step="0.000001" className="form-control num" style={rightInput} value={l.unit_price}
                                   onChange={(e) => setLine(i, 'unit_price', e.target.value)} />
                          ) : (
                            <input type="number" step="0.000001" className="form-control num" style={rightInput} value={l.base_price}
                                   onChange={(e) => setLine(i, 'base_price', e.target.value)} disabled={l.pricing_method === 'COST_PLUS'} />
                          )}
                        </td>
                        <td>
                          <input type="number" step="0.000001" className="form-control num" style={rightInput} value={l.premium}
                                 onChange={(e) => setLine(i, 'premium', e.target.value)} disabled={l.pricing_method !== 'MARKET'} />
                        </td>
                        <td>
                          <input type="number" step="0.001" className="form-control num" style={rightInput} value={l.target_margin_pct}
                                 onChange={(e) => setLine(i, 'target_margin_pct', e.target.value)} disabled={l.pricing_method !== 'COST_PLUS'} />
                        </td>
                        <td>
                          <select className="form-select" value={l.tax_code} onChange={(e) => pickTax(i, e.target.value)}>
                            <option value="">Exempt</option>
                            {savedTaxMissing && <option value={l.tax_code}>{l.tax_code}</option>}
                            {taxOptions.map((t) => <option key={t.id} value={t.code}>{t.code} ({t.rate_percent}%)</option>)}
                          </select>
                        </td>
                        <td className="cell-num">{r.cost != null ? fmtRate(r.cost) : '\u2014'}</td>
                        <td className="cell-num" style={{ color: r.below ? '#c2272d' : undefined, fontWeight: r.below ? 700 : undefined }}>
                          {fmtPct(r.margin)}
                        </td>
                        <td className="cell-num fw-600">{r.total ? fmtMoney(r.total) : '\u2014'}</td>
                        <td>
                          {lines.length > 1 && (
                            <button type="button" className="btn btn-icon" title="Remove line" aria-label="Remove line"
                                    onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>
                              <i className="bi bi-x-lg"></i>
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          <SectionBody>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(11rem,1fr))', gap: '.6rem' }}>
              <SummaryBox label="Subtotal" value={fmtMoney(subtotal, orderCcy)} />
              <SummaryBox label="Tax" value={fmtMoney(taxTotal, orderCcy)} />
              <SummaryBox label="Order total" value={fmtMoney(orderTotal, orderCcy)} strong />
              <SummaryBox label="Estimated margin" value={fmtPct(orderMargin)}
                          tone={belowRows.length ? 'bad' : orderMargin != null ? 'good' : undefined} />
            </div>

            {belowRows.length > 0 && (
              <div className="alert alert-warning mt-3 mb-0" role="alert">
                {belowRows.map((r) => `${r.name}: ${fmtPct(r.margin)} is below the minimum margin of ${r.floor}%`).join('. ')}.
                {' '}Only users with permission to sell below margin can save this order.
              </div>
            )}

            <p className="text-muted-soft mt-3 mb-0" style={{ fontSize: '0.8125rem' }}>
              Totals and margins here are estimates. The server sets the final price, cost, margin and tax when the order is saved
              and checks the price against the minimum margin; you need permission to sell below it.
              {costSources.length > 0 && ` Estimated cost comes from the ${costSources.join(' and ')}.`}
              {missingCost && ' Cost is not shown for lines with no stock or purchase cost in the order currency.'}
              {isEdit && ' Saving replaces all lines and recalculates cost, margin and totals.'}
            </p>
          </SectionBody>
        </section>

        <div className="d-flex gap-2" style={{ marginTop: '1rem' }}>
          <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={busy}>Cancel</button>
          <button className="btn btn-primary" disabled={busy}>
            <i className="bi bi-save"></i>
            {busy ? (isEdit ? 'Saving...' : 'Creating...') : (isEdit ? 'Save changes' : 'Create order')}
          </button>
        </div>
      </form>
    </>
  );
}

/* ---------------------------------------------------------------- create */

function CreateSO({ onCreated, onCancel }) {
  const [params] = useSearchParams();
  const poId = params.get('po') || '';

  return (
    <div>
      <div className="page-header">
        <div className="page-header__lead">
         
          <div className="page-header__text">
            <h1 className="page-title">New sales order</h1>
            <p className="page-subtitle">
              {poId ? 'Pre-filled from the purchase order. Pricing is applied per line when the order is saved'
                : 'Pricing is applied per line when the order is saved'}
            </p>
          </div>
        </div>
        <div className="page-header__actions">
          <Link to="/sales/orders" className="btn btn-secondary">
            <i className="bi bi-arrow-left"></i>
            Sales orders
          </Link>
        </div>
      </div>

      <OrderForm poId={poId} onSaved={onCreated} onCancel={onCancel} />
    </div>
  );
}

/* ---------------------------------------------------------------- edit / view */

function EditSO({ id }) {
  const { can, user } = useAuth();
  const { notify, activeCompanyObj } = useApp();
  const navigate = useNavigate();
  const [so, setSo] = useState(null);
  const [depots, setDepots] = useState([]);
  const [reserving, setReserving] = useState(false);
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [approval, setApproval] = useState(null);       // pending approval request for this order
  const [needRole, setNeedRole] = useState('');         // role name required by the approval policy
  const [approvalError, setApprovalError] = useState('');
  const [actionError, setActionError] = useState('');
  const [deciding, setDeciding] = useState(false);
  const [pdfBusy, setPdfBusy] = useState(false);

  // The order as a PDF (logo, QR code, who uses it and who it is given to), for the customer or for offline records.
  const downloadPdf = async () => {
    setPdfBusy(true);
    try {
      const { buildSalesOrderPdf } = await import('../../utils/documentPdfs');   // loaded only when needed
      const role = user?.role_name || user?.role || '';
      const who = [user?.name || user?.username, role && `(${role})`].filter(Boolean).join(' ');
      const company = activeCompanyObj && (!so?.company || String(activeCompanyObj.id) === String(so.company))
        ? activeCompanyObj : { name: so?.company_label || '' };
      const { doc } = await buildSalesOrderPdf({ order: so, company }, { generatedBy: who });
      doc.save(`SalesOrder_${so.reference}.pdf`);
    } catch (err) {
      console.error('Sales order PDF error:', err);
      notify('Failed to generate the PDF.', 'error');
    } finally { setPdfBusy(false); }
  };

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const o = await api.salesOrders.get(id);
      const d = await api.depots.listAll({ company: o.company });   // only this order's depots
      setSo(o); setDepots(d);

      setApproval(null); setNeedRole(''); setApprovalError('');
      if (o.status === 'AWAITING_APPROVAL') {
        try {
          const requests = await api.approvals.listAll({ company: o.company, doc_type: 'SalesOrder', status: 'PENDING' });
          const req = requests.find((r) => String(r.object_id) === String(o.id));
          if (!req) { setApprovalError('No pending approval request was found for this order.'); }
          else {
            // Same rule as the server: the policy with the highest minimum amount that this order reaches.
            try {
              const policies = await api.approvalPolicies.listAll({ company: o.company });
              const policy = policies
                .filter((x) => String(x.company) === String(o.company) && x.doc_type === 'SalesOrder'
                  && Number(x.min_amount) <= Number(req.amount))
                .sort((a, b) => Number(b.min_amount) - Number(a.min_amount))[0];
              setNeedRole(policy?.approver_role_label || '');
            } catch { /* the server still enforces the policy */ }
            setApproval(req);
          }
        } catch (err) { setApprovalError(`Could not load the approval request: ${errorMessage(err)}`); }
      }
    } catch (err) { setError(errorMessage(err)); }
    finally { setLoading(false); }
  }, [id]);

  useEffect(() => { load(); }, [load]);

  if (loading && !so) {
    return <div><section className="page-card"><TableSkeleton rows={6} columns={6} /></section></div>;
  }
  if (error && !so) {
    return (
      <div>
        <div className="alert alert-danger" role="alert">
          <span style={{ flex: 1 }}>{error}</span>
          <button type="button" className="btn btn-sm btn-outline-danger" onClick={load}>Try again</button>
        </div>
      </div>
    );
  }
  if (!so) return null;

  const canEditOrder = so.status === 'DRAFT' && can('sales.edit');

  const submit = async () => {
    try {
      const res = await api.salesOrders.submit(so.id);
      notify(res.approval_request ? 'Sent for approval.' : 'Approved.', 'success');
      load();
    } catch (err) { notify(errorMessage(err), 'error'); }
  };
  const cancel = async () => {
    if (!window.confirm(`Cancel ${so.reference}?`)) return;
    try { await api.salesOrders.cancel(so.id); notify('Cancelled.', 'success'); load(); }
    catch (err) { notify(errorMessage(err), 'error'); }
  };
  const remove = async () => {
    if (!window.confirm(`Delete draft ${so.reference}? This cannot be undone.`)) return;
    try {
      await api.salesOrders.remove(so.id);
      notify('Draft deleted.', 'success');
      navigate('/sales/orders', { replace: true });
    } catch (err) { notify(errorMessage(err), 'error'); }
  };
  const reserve = async (depot) => {
    try { await api.salesOrders.reserve(so.id, depot); notify('Stock reserved.', 'success'); load(); }
    catch (err) { notify(errorMessage(err), 'error'); }
    finally { setReserving(false); }
  };

  /* ---- editing: swap the read-only sections for the form */
  if (editing) {
    return (
      <div>
        <div className="page-header">
          <div className="page-header__lead">
           
            <div className="page-header__text">
              <h1 className="page-title">Edit {so.reference}</h1>
              <p className="page-subtitle">Draft orders can be changed until they are submitted</p>
            </div>
          </div>
          <div className="page-header__actions">
            <button type="button" className="btn btn-secondary" onClick={() => setEditing(false)}>
              <i className="bi bi-arrow-left"></i>
              Back to order
            </button>
          </div>
        </div>

        <OrderForm
          initial={so}
          onCancel={() => setEditing(false)}
          onSaved={() => { setEditing(false); load(); }}
        />
      </div>
    );
  }

  const lines = so.lines || [];

  // Why this user cannot decide ('' = they can). The server checks the same rules again.
  const isAdmin = ['GROUP_ADMIN', 'SUPERUSER'].includes(user?.role);
  let blocked = '';
  if (approval) {
    if (approval.created_by === user?.id) {
      blocked = `You submitted this order, so another user must approve or reject it${needRole ? ` (policy role: ${needRole}, or an admin)` : ''}.`;
    } else if (needRole && !isAdmin && user?.role_name !== needRole) {
      blocked = `Your role is "${user?.role_name || 'No role'}". Only ${needRole} or an admin can approve or reject this order.`;
    }
  }

  const decide = async (approve) => {
    let comment = '';
    if (approve) {
      if (!window.confirm(`Approve ${so.reference} for ${fmtMoney(so.total, so.currency)}?`)) return;
    } else {
      const reason = window.prompt(`Why are you rejecting ${so.reference}?`);
      if (reason === null) return;
      if (!reason.trim()) { setActionError('Enter a reason to reject the order.'); return; }
      comment = reason.trim();
    }
    setDeciding(true); setActionError('');
    try {
      if (approve) await api.approvals.approve(approval.id, comment);
      else await api.approvals.reject(approval.id, comment);
      notify(approve ? 'Order approved.' : 'Order rejected and returned to draft.', 'success');
      await load();
    } catch (err) { setActionError(errorMessage(err)); notify(errorMessage(err), 'error'); }
    finally { setDeciding(false); }
  };

  return (
    <div>
      <div className="page-header">
        <div className="page-header__lead">

          <div className="page-header__text">
            <h1 className="page-title">
              {so.reference}{' '}
              <span className={`status-pill ${orderStatusPill(so.status)}`}>{so.status.replace('_', ' ')}</span>
            </h1>
            <p className="page-subtitle">
              {so.customer_label || so.customer} &middot; {fmtMoney(so.total, so.currency)}
            </p>
          </div>
        </div>
        <div className="page-header__actions">
          <Link to="/sales/orders" className="btn btn-secondary">
            <i className="bi bi-arrow-left"></i>
            Sales orders
          </Link>
          <button className="btn btn-secondary" onClick={downloadPdf} disabled={pdfBusy} title="Download this sales order as a PDF">
            <i className="bi bi-file-earmark-pdf"></i>
            {pdfBusy ? 'Preparing...' : 'Download PDF'}
          </button>
          {canEditOrder && (
            <button className="btn btn-secondary" onClick={() => setEditing(true)}>
              <i className="bi bi-pencil"></i>
              Edit
            </button>
          )}
          {so.status === 'AWAITING_APPROVAL' && (
            <>
              <button className="btn btn-primary" onClick={() => decide(true)}
                      disabled={!approval || !!blocked || deciding} title={blocked || undefined}>
                <i className="bi bi-check-lg"></i>
                {deciding ? 'Working...' : 'Approve'}
              </button>
              <button className="btn btn-secondary" onClick={() => decide(false)}
                      disabled={!approval || !!blocked || deciding} title={blocked || undefined}>
                <i className="bi bi-arrow-counterclockwise"></i>
                Reject
              </button>
            </>
          )}
          {canEditOrder && (
            <button className="btn btn-primary" onClick={submit}>
              <i className="bi bi-send"></i>
              Submit
            </button>
          )}
          {['APPROVED', 'IN_FULFILMENT'].includes(so.status) && can('sales.edit') && (
            <button className="btn btn-primary" onClick={() => setReserving(true)}>
              <i className="bi bi-box-seam"></i>
              Reserve stock
            </button>
          )}
          {['DRAFT', 'AWAITING_APPROVAL', 'APPROVED'].includes(so.status) && can('sales.edit') && (
            <button className="btn btn-outline-danger" onClick={cancel}>
              <i className="bi bi-x-circle"></i>
              Cancel
            </button>
          )}
          {canEditOrder && (
            <button className="btn btn-outline-danger" onClick={remove}>
              <i className="bi bi-trash"></i>
              Delete
            </button>
          )}
        </div>
      </div>

      {(approvalError || actionError) && (
        <div className="alert alert-danger" role="alert">{actionError || approvalError}</div>
      )}
      {approval && (
        <div className="alert alert-info" role="status">
          <span>
            {blocked || 'This order is waiting for your decision.'}
            {approval.created_by_label ? ` Submitted by ${approval.created_by_label}.` : ''}
          </span>
        </div>
      )}

      <section className="page-card">
        <SectionHeader first icon="bi-info-circle" title="Order Details" />
        <SectionBody>
          <KV items={[
            ['Legal entity', so.company_label || so.company],
            ['Customer', so.customer_label || so.customer],
            ['Customer contract', so.contract_label || '\u2014'],
            ['Purchase order', so.purchase_order_label || '\u2014'],
            ['Order date', so.order_date],
            ['Required date', so.required_date || '\u2014'],
            ['Delivery location', so.delivery_location || '\u2014'],
            ['Delivery terms', so.delivery_terms || '\u2014'],
            ['Currency', so.currency || 'functional'],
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
                    <th>Pricing</th>
                    <th className="text-right">Unit price</th>
                    <th className="text-right">Cost / L</th>
                    <th className="text-right">Margin %</th>
                    <th className="text-right">Delivered</th>
                    <th className="text-right">Invoiced</th>
                    <th className="text-right">Line total</th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l) => (
                    <tr key={l.id}>
                      <td className="cell-name">{l.product_label || l.product}</td>
                      <td className="cell-num">{Number(l.quantity).toLocaleString()}</td>
                      <td><span className="badge badge-neutral">{String(l.pricing_method).replace('_', ' ')}</span></td>
                      <td className="cell-num">{Number(l.unit_price).toFixed(6)}</td>
                      <td className="cell-num">{Number(l.cost_per_litre || 0).toFixed(6)}</td>
                      <td className="cell-num">{Number(l.margin_pct || 0).toFixed(3)}</td>
                      <td className="cell-num">{Number(l.delivered_quantity || 0).toLocaleString()}</td>
                      <td className="cell-num">{Number(l.invoiced_quantity || 0).toLocaleString()}</td>
                      <td className="cell-num">{fmtMoney(l.line_total)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr><td colSpan={8}>Subtotal</td><td className="cell-num">{fmtMoney(so.subtotal)}</td></tr>
                  <tr><td colSpan={8}>Tax</td><td className="cell-num">{fmtMoney(so.tax_total)}</td></tr>
                  <tr><td colSpan={8}><strong>Total</strong></td><td className="cell-num"><strong>{fmtMoney(so.total)}</strong></td></tr>
                </tfoot>
              </table>
            </div>
          </div>
        )}
      </section>

      {reserving && <ReserveModal depots={depots} onClose={() => setReserving(false)} onDone={reserve} />}
    </div>
  );
}

function ReserveModal({ depots, onClose, onDone }) {
  const [depot, setDepot] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    await onDone(depot); // parent closes the modal when finished
  };

  return (
    <Modal
      show
      onClose={onClose}
      title="Reserve stock"
      subtitle="Creates StockReservation rows for every order line"
      icon="bi-box-seam"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="reserveForm" disabled={busy || !depot}>
            <i className="bi bi-check-lg"></i>
            {busy ? 'Reserving...' : 'Reserve'}
          </button>
        </>
      }
    >
      <form id="reserveForm" onSubmit={submit}>
        <div className="form-grid">
          <Field label="Depot" required span>
            <select className="form-select" value={depot} onChange={(e) => setDepot(e.target.value)} required>
              <option value="">&mdash;</option>
              {depots.map((d) => <option key={d.id} value={d.id}>{d.code} &middot; {d.name}</option>)}
            </select>
          </Field>
        </div>
      </form>
    </Modal>
  );
}