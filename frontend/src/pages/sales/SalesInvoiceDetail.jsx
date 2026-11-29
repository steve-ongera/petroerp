/**
 * Sales invoice detail: create, edit a draft, view and post.
 *
 * Pick the delivered shipment and the form fills company data: customer, sales order, currency, product,
 * litres still to invoice, price, tax code, sales order line, shipment link and due date.
 * Picking a sales order adds every delivered, uninvoiced shipment of that order.
 *
 * Litres still to invoice = approved deliveries - litres on POSTED / PART_PAID / PAID invoices.
 * A shipment that is already on another draft is not offered again.
 * The server still enforces the delivered-litres limit and the credit limit when the invoice is posted.
 */
import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useAuth, useApp } from '../../context/AppContext';
import api, { errorMessage, fieldErrors } from '../../services/api';
import Field from '../../components/Field';
import TableSkeleton from '../../components/TableSkeleton';
import { SectionHeader, SectionBody, KV, EmptyState } from '../../components/PageSection';
import { invoiceStatusPill } from './SalesInvoices';

const BILLED = ['POSTED', 'PART_PAID', 'PAID'];
const EPS = 0.0005;

const fmtMoney = (n, c = '') => {
  if (n == null || n === '') return '—';
  const x = Number(n);
  return Number.isNaN(x) ? String(n) : `${c ? `${c} ` : ''}${x.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
const fmtL = (n) => Number(n || 0).toLocaleString(undefined, { maximumFractionDigits: 3 });
const round3 = (n) => Math.round(n * 1000) / 1000;
const pad = (n) => String(n).padStart(2, '0');
const localISO = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;   // local date, not UTC
const addDays = (iso, days) => {
  const [y, m, d] = iso.split('-').map(Number);
  return localISO(new Date(y, m - 1, d + Number(days || 0)));
};
const emptyLine = () => ({ product: '', quantity: '', unit_price: '', tax_code: '', shipment: '', order_line: '' });
const str = (v) => (v === null || v === undefined ? '' : String(v));

export default function SalesInvoiceDetail() {
  const { id } = useParams();
  const navigate = useNavigate();

  if (id === 'new' || !id) {
    return (
      <InvoiceForm
        onSaved={(inv) => navigate(`/sales/invoices/${inv.id}`, { replace: true })}
        onCancel={() => navigate('/sales/invoices')}
      />
    );
  }
  return <ViewInvoice key={id} id={id} />;
}

/* ---------------------------------------------------------------- create / edit draft */

const NO_DATA = { customers: [], orders: [], shipments: [], deliveries: [], invoices: [] };

function InvoiceForm({ invoice, onSaved, onCancel }) {
  const { user } = useAuth();
  const { companyParams, notify } = useApp();
  const companies = user?.companies || [];

  const [company, setCompany] = useState(() => str(
    invoice?.company || companyParams()?.company || (companies.length === 1 ? companies[0].id : ''),
  ));
  const [data, setData] = useState(NO_DATA);
  const [products, setProducts] = useState([]);
  const [currencies, setCurrencies] = useState([]);
  const [loading, setLoading] = useState(false);
  const [form, setForm] = useState(() => ({
    customer: str(invoice?.customer),
    sales_order: str(invoice?.sales_order),
    invoice_date: invoice?.invoice_date || localISO(new Date()),
    due_date: invoice?.due_date || '',
    currency: str(invoice?.currency),
  }));
  const [dueTouched, setDueTouched] = useState(Boolean(invoice?.due_date));
  const [lines, setLines] = useState(() => (invoice?.lines?.length
    ? invoice.lines.map((l) => ({
      product: str(l.product), quantity: str(l.quantity), unit_price: str(l.unit_price), tax_code: l.tax_code || '',
      shipment: str(l.shipment), order_line: str(l.order_line),
    }))
    : [emptyLine()]));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldErr, setFieldErr] = useState({});

  useEffect(() => {
    Promise.all([api.products.listAll(), api.currencies.listAll()])
      .then(([p, c]) => { setProducts(p); setCurrencies(c); })
      .catch((e) => setError(errorMessage(e)));
  }, []);

  useEffect(() => {
    setData(NO_DATA);
    if (!company) return undefined;
    let alive = true;
    setLoading(true);
    const q = { company };
    Promise.all([
      api.customers.listAll(q),
      api.salesOrders.listAll(q),
      api.shipments.listAll(q),
      api.shipmentDeliveries.listAll(q),
      api.salesInvoices.listAll(q),
    ])
      .then(([customers, orders, shipments, deliveries, invoices]) => {
        if (alive) setData({ customers, orders, shipments, deliveries, invoices });
      })
      .catch((e) => { if (alive) setError(errorMessage(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [company]);

  /* ---------- derived ---------- */
  const companyObj = companies.find((c) => String(c.id) === company);
  const customer = data.customers.find((c) => String(c.id) === form.customer);
  const order = data.orders.find((o) => String(o.id) === form.sales_order);
  const hasShipment = lines.some((l) => l.shipment);
  const ccy = form.currency || str(companyObj?.currency);

  /** Delivered, billed and still-open litres of one shipment (this invoice is not counted). */
  const position = (shipmentId) => {
    const delivered = data.deliveries
      .filter((d) => String(d.shipment) === String(shipmentId) && d.status === 'APPROVED')
      .reduce((t, d) => t + Number(d.delivered_quantity || 0), 0);
    let billed = 0;
    let draft = null;
    data.invoices.forEach((i) => {
      if (invoice && i.id === invoice.id) return;
      (i.lines || []).filter((l) => String(l.shipment) === String(shipmentId)).forEach((l) => {
        if (BILLED.includes(i.status)) billed += Number(l.quantity || 0);
        else if (i.status === 'DRAFT') draft = i;
      });
    });
    return { delivered, billed, draft, open: round3(Math.max(delivered - billed, 0)) };
  };

  const candidates = data.shipments
    .filter((s) => s.customer && s.status !== 'CANCELLED')
    .map((s) => ({ ...s, pos: position(s.id) }))
    .filter((s) => s.pos.open > EPS);
  const ready = candidates.filter((s) => !s.pos.draft);
  const onDraft = candidates.filter((s) => s.pos.draft);
  const unusedFor = (current) => ready.filter((s) => (
    String(s.id) === current
    || (!lines.some((l) => l.shipment === String(s.id))
      && (!form.customer || String(s.customer) === form.customer || !hasShipment)
      && (!form.sales_order || String(s.sales_order) === form.sales_order || !hasShipment)
      && (!hasShipment || !form.currency || !s.currency || String(s.currency) === form.currency))
  ));

  /* ---------- autofill ---------- */
  const dueFor = (customerId, invoiceDate) => {
    const c = data.customers.find((x) => String(x.id) === String(customerId));
    return c && invoiceDate ? addDays(invoiceDate, c.credit_period_days) : '';
  };

  const lineFromShipment = (s) => {
    const o = data.orders.find((x) => String(x.id) === String(s.sales_order));
    const ol = o?.lines?.find((l) => String(l.product) === String(s.product));
    return {
      product: str(s.product),
      quantity: String(s.pos.open),
      unit_price: str(ol?.unit_price ?? s.selling_price),
      tax_code: ol?.tax_code || '',
      shipment: String(s.id),
      order_line: str(ol?.id),
    };
  };

  const applyHeader = (customerId, orderId, currency) => {
    setForm((f) => ({
      ...f,
      customer: str(customerId),
      sales_order: str(orderId),
      currency: str(currency),
      due_date: dueTouched ? f.due_date : dueFor(customerId, f.invoice_date),
    }));
  };

  const pickShipment = (index, shipmentId) => {
    setError('');
    if (!shipmentId) {
      setLines((ls) => ls.map((l, j) => (j === index ? emptyLine() : l)));
      return;
    }
    const s = ready.find((x) => String(x.id) === shipmentId);
    if (!s) return;
    const o = data.orders.find((x) => String(x.id) === String(s.sales_order));
    applyHeader(s.customer, s.sales_order, o?.currency || s.currency);
    setLines((ls) => ls.map((l, j) => (j === index ? lineFromShipment(s) : l)));
  };

  const pickOrder = (orderId) => {
    setError('');
    const o = data.orders.find((x) => String(x.id) === orderId);
    if (!o) { setForm((f) => ({ ...f, sales_order: '' })); setLines([emptyLine()]); return; }
    applyHeader(o.customer, o.id, o.currency);
    const found = ready.filter((s) => String(s.sales_order) === String(o.id));
    setLines(found.length ? found.map(lineFromShipment) : [emptyLine()]);
    if (!found.length) {
      setError(`${o.reference} has no delivered shipment waiting to be invoiced. Check the delivery, or an existing draft.`);
    }
  };

  const pickCustomer = (customerId) => {
    setError('');
    applyHeader(customerId, '', '');
    setLines([emptyLine()]);
  };

  const changeCompany = (value) => {
    setCompany(value); setError(''); setDueTouched(false); setLines([emptyLine()]);
    setForm((f) => ({ ...f, customer: '', sales_order: '', currency: '', due_date: '' }));
  };

  const changeInvoiceDate = (value) => setForm((f) => ({
    ...f, invoice_date: value, due_date: dueTouched ? f.due_date : dueFor(f.customer, value),
  }));

  // fills the due date once the customer list has loaded (e.g. editing a draft without one)
  useEffect(() => {
    if (!dueTouched && customer && !form.due_date && form.invoice_date) {
      setForm((f) => ({ ...f, due_date: addDays(f.invoice_date, customer.credit_period_days) }));
    }
  }, [customer, dueTouched, form.due_date, form.invoice_date]);

  const setLine = (i, k, v) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, [k]: v } : l)));

  /* ---------- checks and save ---------- */
  const lineProblem = (l) => {
    if (!l.product) return 'Select a shipment (or a product).';
    if (!(Number(l.quantity) > 0)) return 'Quantity must be above zero.';
    if (!(Number(l.unit_price) > 0)) return 'Unit price must be above zero.';
    if (l.shipment) {
      const open = position(l.shipment).open;
      if (Number(l.quantity) > open + EPS) return `Only ${fmtL(open)} L are delivered and not yet invoiced.`;
      if (position(l.shipment).draft) return `Already on draft ${position(l.shipment).draft.reference}. Open that draft instead.`;
    }
    return '';
  };

  const validate = () => {
    if (!company) return 'Select the company.';
    if (loading) return 'Still loading. Try again in a moment.';
    if (!form.customer) return 'Select the customer.';
    if (!form.invoice_date) return 'Enter the invoice date.';
    if (form.due_date && form.due_date < form.invoice_date) return 'The due date cannot be before the invoice date.';
    for (let i = 0; i < lines.length; i += 1) {
      const msg = lineProblem(lines[i]);
      if (msg) return `Line ${i + 1}: ${msg}`;
    }
    return '';
  };

  const submit = async (e) => {
    e.preventDefault(); setError(''); setFieldErr({});
    const msg = validate();
    if (msg) { setError(msg); return; }
    if (lines.some((l) => !l.shipment) && !window.confirm(
      'A line has no shipment. It will NOT count as invoicing any delivery, and that shipment cannot be finalised. Continue?',
    )) return;
    const body = {
      company: Number(company),
      customer: Number(form.customer),
      sales_order: form.sales_order ? Number(form.sales_order) : null,
      invoice_date: form.invoice_date,
      due_date: form.due_date || null,
      ...(form.currency ? { currency: form.currency } : {}),
      ...(invoice ? { exchange_rate: null } : {}),      // edited draft: the server looks the rate up again
      lines: lines.map((l) => ({
        product: Number(l.product),
        quantity: l.quantity,
        unit_price: l.unit_price,
        tax_code: l.tax_code.trim(),
        shipment: l.shipment ? Number(l.shipment) : null,
        order_line: l.order_line ? Number(l.order_line) : null,
      })),
    };
    setBusy(true);
    try {
      const saved = invoice ? await api.salesInvoices.update(invoice.id, body) : await api.salesInvoices.create(body);
      notify(invoice ? 'Draft saved.' : 'Draft created. Check it, then press Post.', 'success');
      onSaved(saved);
    } catch (err) { setError(errorMessage(err)); setFieldErr(fieldErrors(err)); }
    finally { setBusy(false); }
  };

  const subtotal = lines.reduce((t, l) => t + Number(l.quantity || 0) * Number(l.unit_price || 0), 0);
  const customerChoices = data.customers.filter((c) => c.status === 'ACTIVE' || String(c.id) === form.customer);
  const orderChoices = data.orders.filter((o) => (
    String(o.id) === form.sales_order
    || (!['DRAFT', 'AWAITING_APPROVAL', 'CANCELLED'].includes(o.status)
      && (!form.customer || String(o.customer) === form.customer))
  ));

  return (
    <div>
      <div className="page-header">
        <div className="page-header__lead">
          <div className="page-header__text">
            <h1 className="page-title">{invoice ? `Edit ${invoice.reference}` : 'New sales invoice'}</h1>
            <p className="page-subtitle">Pick the delivered shipment and the rest fills in. Save the draft, then post it.</p>
          </div>
        </div>
        <div className="page-header__actions">
          <Link to="/sales/invoices" className="btn btn-secondary">
            <i className="bi bi-arrow-left"></i>
            Sales invoices
          </Link>
        </div>
      </div>

      {error && <div className="alert alert-danger" role="alert">{error}</div>}
      {company && loading && <div className="alert alert-info" role="status">Loading shipments and orders...</div>}
      {company && !loading && ready.length === 0 && !hasShipment && (
        <div className="alert alert-info" role="status">No delivered shipment is waiting to be invoiced for this company.</div>
      )}
      {onDraft.length > 0 && (
        <div className="alert alert-info" role="status">
          <span>
            Already on a draft:{' '}
            {onDraft.map((s) => (
              <Link key={s.id} to={`/sales/invoices/${s.pos.draft.id}`} style={{ marginRight: '.75rem' }}>
                {s.reference} → {s.pos.draft.reference}
              </Link>
            ))}
          </span>
        </div>
      )}

      <form onSubmit={submit} noValidate>
        <section className="page-card">
          <SectionHeader first icon="bi-card-text" title="Invoice Details" />
          <SectionBody>
            <div className="form-grid">
              <Field label="Company" required err={fieldErr.company}>
                <select className="form-select" value={company} disabled={Boolean(invoice)} onChange={(e) => changeCompany(e.target.value)}>
                  <option value="">Select company...</option>
                  {companies.map((c) => <option key={c.id} value={c.id}>{c.code ? `${c.code} · ` : ''}{c.name}</option>)}
                </select>
              </Field>
              <Field label="Sales order" err={fieldErr.sales_order}>
                <select className="form-select" value={form.sales_order} disabled={!company || loading} onChange={(e) => pickOrder(e.target.value)}>
                  <option value="">—</option>
                  {orderChoices.map((o) => <option key={o.id} value={o.id}>{o.reference} · {o.customer_label}</option>)}
                </select>
              </Field>
              <Field label="Customer" required err={fieldErr.customer}>
                <select className="form-select" value={form.customer} disabled={!company || loading || Boolean(order)}
                        onChange={(e) => pickCustomer(e.target.value)}>
                  <option value="">—</option>
                  {customerChoices.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}
                </select>
              </Field>
              <Field label="Currency" err={fieldErr.currency}>
                <select className="form-select" value={form.currency} disabled={Boolean(order) || hasShipment}
                        onChange={(e) => setForm((f) => ({ ...f, currency: e.target.value }))}>
                  <option value="">Company currency</option>
                  {currencies.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}
                </select>
              </Field>
              <Field label="Invoice date" required err={fieldErr.invoice_date}>
                <input type="date" className="form-control" value={form.invoice_date} onChange={(e) => changeInvoiceDate(e.target.value)} />
              </Field>
              <Field label="Due date" err={fieldErr.due_date}>
                <input type="date" className="form-control" value={form.due_date}
                       onChange={(e) => { setDueTouched(true); setForm((f) => ({ ...f, due_date: e.target.value })); }} />
                {customer && !dueTouched && (
                  <div className="form-text-hint">Invoice date + {customer.credit_period_days || 0} credit days</div>
                )}
              </Field>
            </div>
            {order && (
              <p className="form-text-hint">Customer and currency come from {order.reference}. Clear the sales order to change them.</p>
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
                    <th>Shipment</th>
                    <th>Product</th>
                    <th className="text-right">Qty (L)</th>
                    <th className="text-right">Unit price</th>
                    <th>Tax code</th>
                    <th className="text-right">Amount before tax</th>
                    <th style={{ width: '3rem' }}></th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l, i) => {
                    const pos = l.shipment ? position(l.shipment) : null;
                    const s = data.shipments.find((x) => String(x.id) === l.shipment);
                    const problem = !loading && l.shipment ? lineProblem(l) : '';
                    const priceDiffers = s && l.unit_price && Number(s.selling_price) > 0
                      && Math.abs(Number(s.selling_price) - Number(l.unit_price)) > 0.0000005;
                    return (
                      <tr key={i}>
                        <td style={{ minWidth: '15rem' }}>
                          <select className="form-select" value={l.shipment} disabled={!company || loading}
                                  onChange={(e) => pickShipment(i, e.target.value)} aria-label="Shipment">
                            <option value="">Select delivered shipment...</option>
                            {unusedFor(l.shipment).map((x) => (
                              <option key={x.id} value={x.id}>{x.reference} · {fmtL(x.pos.open)} L to invoice</option>
                            ))}
                            {l.shipment && !ready.some((x) => String(x.id) === l.shipment) && (
                              <option value={l.shipment}>{s?.reference || `Shipment ${l.shipment}`}</option>
                            )}
                          </select>
                          {pos && !loading && (
                            <div className="form-text-hint">Delivered {fmtL(pos.delivered)} L · already invoiced {fmtL(pos.billed)} L</div>
                          )}
                          {problem && <div className="text-danger" style={{ fontSize: '0.8rem' }}>{problem}</div>}
                        </td>
                        <td style={{ minWidth: '13rem' }}>
                          <select className="form-select" value={l.product} disabled={Boolean(l.shipment)}
                                  onChange={(e) => setLines((ls) => ls.map((x, j) => (j === i ? { ...x, product: e.target.value, order_line: '' } : x)))}
                                  aria-label="Product">
                            <option value="">—</option>
                            {products.map((p) => <option key={p.id} value={p.id}>{p.code} · {p.name}</option>)}
                          </select>
                        </td>
                        <td><input type="number" min="0.001" step="0.001" className="form-control num" value={l.quantity}
                                   onChange={(e) => setLine(i, 'quantity', e.target.value)} aria-label="Quantity" /></td>
                        <td>
                          <input type="number" min="0" step="0.000001" className="form-control num" value={l.unit_price}
                                 readOnly={Boolean(l.order_line)} onChange={(e) => setLine(i, 'unit_price', e.target.value)} aria-label="Unit price" />
                          {l.order_line && <div className="form-text-hint">From the sales order</div>}
                          {priceDiffers && (
                            <div className="text-danger" style={{ fontSize: '0.8rem' }}>Shipment price is {Number(s.selling_price)}. Check before posting.</div>
                          )}
                        </td>
                        <td><input className="form-control" value={l.tax_code} onChange={(e) => setLine(i, 'tax_code', e.target.value)} aria-label="Tax code" /></td>
                        <td className="cell-num">{fmtMoney(Number(l.quantity || 0) * Number(l.unit_price || 0))}</td>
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
                <tfoot>
                  <tr>
                    <td colSpan={5}><strong>Subtotal before tax (preview)</strong></td>
                    <td className="cell-num"><strong>{fmtMoney(subtotal, ccy)}</strong></td>
                    <td></td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
          <SectionBody>
            <p className="form-text-hint mb-0">Tax and the final total are calculated by the server when the draft is saved.</p>
          </SectionBody>
        </section>

        <div className="d-flex gap-2">
          <button type="button" className="btn btn-secondary" onClick={onCancel}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy || loading}>
            <i className="bi bi-save"></i>
            {busy ? 'Saving...' : invoice ? 'Save draft' : 'Create invoice'}
          </button>
        </div>
      </form>
    </div>
  );
}

/* ---------------------------------------------------------------- view */

function ViewInvoice({ id }) {
  const { can, user } = useAuth();
  const { notify } = useApp();
  const navigate = useNavigate();
  const [inv, setInv] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try { setInv(await api.salesInvoices.get(id)); }
    catch (err) { setError(errorMessage(err)); }
    finally { setLoading(false); }
  }, [id]);
  useEffect(() => { load(); }, [load]);

  if (loading && !inv) {
    return <div><section className="page-card"><TableSkeleton rows={6} columns={5} /></section></div>;
  }
  if (error && !inv) {
    return (
      <div>
        <div className="alert alert-danger" role="alert">
          <span style={{ flex: 1 }}>{error}</span>
          <button type="button" className="btn btn-sm btn-outline-danger" onClick={load}>Try again</button>
        </div>
      </div>
    );
  }
  if (!inv) return null;

  if (editing && inv.status === 'DRAFT') {
    return <InvoiceForm invoice={inv} onSaved={() => { setEditing(false); load(); }} onCancel={() => setEditing(false)} />;
  }

  const lines = inv.lines || [];
  const unlinked = lines.some((l) => !l.shipment);
  const companyObj = (user?.companies || []).find((c) => String(c.id) === String(inv.company));

  const post = async () => {
    const note = unlinked ? '\n\nWARNING: a line has no shipment, so it will not count as invoicing any delivery.' : '';
    if (!window.confirm(`Post ${inv.reference} for ${fmtMoney(inv.total, inv.currency)}?${note}`)) return;
    setBusy(true);
    try {
      await api.salesInvoices.post(inv.id, false);
      notify('Posted.', 'success'); load();
    } catch (err) {
      const msg = errorMessage(err);
      if (/credit limit/i.test(msg) && can('credit.override')) {
        if (window.confirm(`${msg}\n\nOverride credit limit and post anyway?`)) {
          try { await api.salesInvoices.post(inv.id, true); notify('Posted with override.', 'success'); load(); }
          catch (e) { notify(errorMessage(e), 'error'); }
        }
      } else notify(msg, 'error');
    } finally { setBusy(false); }
  };

  const remove = async () => {
    if (!window.confirm(`Delete draft ${inv.reference}?`)) return;
    try {
      await api.salesInvoices.remove(inv.id);
      notify('Draft deleted.', 'success');
      navigate('/sales/invoices', { replace: true });
    } catch (err) { notify(errorMessage(err), 'error'); }
  };

  return (
    <div>
      <div className="page-header">
        <div className="page-header__lead">
          <div className="page-header__text">
            <h1 className="page-title">
              {inv.reference}{' '}
              <span className={`status-pill ${invoiceStatusPill(inv.status)}`}>{inv.status.replace('_', ' ')}</span>
            </h1>
            <p className="page-subtitle">
              {inv.customer_label || inv.customer} · {fmtMoney(inv.total, inv.currency)} · outstanding {fmtMoney(inv.outstanding)}
            </p>
          </div>
        </div>
        <div className="page-header__actions">
          <Link to="/sales/invoices" className="btn btn-secondary">
            <i className="bi bi-arrow-left"></i>
            Sales invoices
          </Link>
          {inv.status === 'DRAFT' && can('sales.edit') && (
            <>
              <button type="button" className="btn btn-outline-danger" onClick={remove}>
                <i className="bi bi-trash"></i> Delete
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => setEditing(true)}>
                <i className="bi bi-pencil"></i> Edit
              </button>
              <button type="button" className="btn btn-primary" onClick={post} disabled={busy}>
                <i className="bi bi-send-check"></i> {busy ? 'Posting...' : 'Post'}
              </button>
            </>
          )}
        </div>
      </div>

      {unlinked && inv.status !== 'CANCELLED' && (
        <div className="alert alert-warning" role="status">
          A line is not linked to a shipment, so it does not count as invoicing any delivery.
          {inv.status === 'DRAFT'
            ? ' Press Edit and select the shipment.'
            : ' Do not bill the delivery again; ask your accountant to correct this invoice.'}
        </div>
      )}

      <section className="page-card">
        <SectionHeader first icon="bi-info-circle" title="Invoice Details" />
        <SectionBody>
          <KV items={[
            ['Company', companyObj?.name || inv.company_label || inv.company],
            ['Customer', inv.customer_label || inv.customer],
            ['Invoice date', inv.invoice_date],
            ['Due date', inv.due_date || '—'],
            ['Sales order', inv.sales_order_label || '—'],
            ['Currency', inv.currency || 'functional'],
            ['Exchange rate', inv.exchange_rate || '—'],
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
                    <th>Shipment</th>
                    <th>Product</th>
                    <th className="text-right">Qty</th>
                    <th className="text-right">Unit price</th>
                    <th className="text-right">Tax</th>
                    <th className="text-right">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l) => (
                    <tr key={l.id}>
                      <td>
                        {l.shipment
                          ? <Link to={`/logistics/shipments/${l.shipment}`} className="text-brand">{l.shipment_label || l.shipment}</Link>
                          : <span className="text-danger">Not linked</span>}
                      </td>
                      <td className="cell-name">{l.product_label || l.product}</td>
                      <td className="cell-num">{Number(l.quantity).toLocaleString()}</td>
                      <td className="cell-num">{Number(l.unit_price).toFixed(6)}</td>
                      <td className="cell-num">{fmtMoney(l.tax_amount)}</td>
                      <td className="cell-num">{fmtMoney(l.line_total)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr><td colSpan={5}>Subtotal</td><td className="cell-num">{fmtMoney(inv.subtotal)}</td></tr>
                  <tr><td colSpan={5}>Tax</td><td className="cell-num">{fmtMoney(inv.tax_total)}</td></tr>
                  <tr><td colSpan={5}><strong>Total</strong></td><td className="cell-num"><strong>{fmtMoney(inv.total)}</strong></td></tr>
                </tfoot>
              </table>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}