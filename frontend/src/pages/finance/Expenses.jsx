/**
 * Expenses.   NEW: src/pages/finance/Expenses.jsx
 *
 *   /expenses/                     list, create, delete (draft)
 *   /expenses/:id/submit/          approval (or automatic approval when no policy applies)
 *   /expenses/:id/post/            posts the journal
 *   /goods-receipts/:id/costs/     a cost that goes INTO the cost of a load (and the own-truck charge on a load)
 *   /shipments/:id/own-truck-charge/
 *
 * What the expense is FOR decides where it is counted:
 *   LOAD      landed cost of a truckload we bought -> added to the stock value
 *   SHIPMENT  cost of a delivery                   -> shipment cost sheet
 *   TRIP      our truck's mileage / fuel / repairs bringing a load in -> truck account only
 *   VEHICLE   truck cost not tied to a trip        -> truck account only
 *   CHARGE    our own truck's transport charge on a shipment (no money paid)
 *   GENERAL   any other business expense
 *
 * A SHIPMENT cost we paid for a HIRED truck can be taken out of its hire charge (from_hire). It is then paid by us,
 * is not added to the shipment cost again, and reduces what we owe the haulier.
 *
 * Can be opened prefilled:  ?shipment=<id>   ?trip_load=<goods receipt id>   ?vehicle=<id>
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useAuth, useApp } from '../../context/AppContext';
import api, { errorMessage, fieldErrors } from '../../services/api';
import Modal from '../../components/Modal';
import Field from '../../components/Field';
import Pagination, { usePagination } from '../../components/Pagination';
import TableSkeleton from '../../components/TableSkeleton';
import { LoadCostModal, StatBox, litres, money, statGrid, today } from '../../components/LandedCosts';

const STATUSES = ['DRAFT', 'AWAITING_APPROVAL', 'APPROVED', 'POSTED', 'PAID', 'REJECTED'];
const GROUPS = ['PROCUREMENT', 'TRANSPORT', 'BORDER', 'DELIVERY', 'ADMIN', 'FINANCE'];
const COMPONENTS = [
  ['NONE', 'None (never on a shipment)'], ['LOADING', 'Loading'], ['DEPOT', 'Depot'],
  ['TRANSPORT_HIRED', 'Hired transport'], ['TRANSPORT_OWNED', 'Own transport'], ['DRIVER', 'Driver / mileage'],
  ['FUEL', 'Truck fuel'], ['BORDER', 'Border / cess / road'], ['CLEARING', 'Customs clearing'],
  ['INSURANCE', 'Insurance'], ['TRANSIT', 'Transit'], ['OFFLOADING', 'Offloading'], ['BANK', 'Bank'], ['OTHER', 'Other'],
];
const RUNNING = ['TRANSPORT_OWNED', 'DRIVER', 'FUEL', 'OTHER', 'NONE'];   // costs of the truck itself
const KINDS = [
  ['LOAD', 'Landed cost of a load we bought (goes into stock cost)'],
  ['SHIPMENT', 'Cost of a shipment / delivery'],
  ['TRIP', "Our truck's cost on a trip bringing a load in"],
  ['VEHICLE', 'Truck cost not tied to a trip'],
  ['CHARGE', "Our own truck's transport charge on a shipment"],
  ['GENERAL', 'General business expense'],
];

const statusPill = (s) => ({
  PAID: 'status-pill--success', POSTED: 'status-pill--info', APPROVED: 'status-pill--info',
  AWAITING_APPROVAL: 'status-pill--warning', REJECTED: 'status-pill--danger',
}[s] || 'status-pill--neutral');

const kindOf = (e) => {
  if (e.haulier_booking) return ['Out of hire charge', e.shipment_label || e.haulier_booking_label];
  if (e.internal_charge) return ['Own-truck charge', e.shipment_label || e.goods_receipt_label];
  if (e.goods_receipt) return ['Load cost', e.goods_receipt_label];
  if (e.trip_load) return ['Truck trip', e.trip_load_label];
  if (e.shipment) return ['Shipment', e.shipment_label];
  if (e.vehicle) return ['Truck', e.vehicle_label];
  return ['General', ''];
};

export default function Expenses() {
  const { can } = useAuth();
  const { companyParams, activeCompanyObj, notify } = useApp();
  const [params, setParams] = useSearchParams();
  const [rows, setRows] = useState([]);
  const [categories, setCategories] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState({ search: '', status: '', category: '', currency: '', date_from: '', date_to: '' });
  const [creating, setCreating] = useState(null);
  const [newCategory, setNewCategory] = useState(false);
  const [busyId, setBusyId] = useState(null);

  const mayEdit = can('expenses.edit') || can('shipments.edit') || can('fleet.edit') || can('payments.edit');

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const query = { ...companyParams(), ordering: '-expense_date' };
      ['status', 'category', 'currency', 'date_from', 'date_to'].forEach((k) => { if (filter[k]) query[k] = filter[k]; });
      setRows(await api.expenses.listAll(query));
    } catch (err) { setError(errorMessage(err)); }
    finally { setLoading(false); }
  }, [companyParams, filter.status, filter.category, filter.currency, filter.date_from, filter.date_to]);

  const loadCategories = useCallback(() => {
    api.expenseCategories.listAll().then(setCategories).catch(() => {});
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { loadCategories(); }, [loadCategories]);

  // open the form prefilled when another page links here
  useEffect(() => {
    const preset = params.get('trip_load') ? { kind: 'TRIP', trip_load: params.get('trip_load') }
      : params.get('vehicle') ? { kind: 'VEHICLE', vehicle: params.get('vehicle') }
        : params.get('shipment') ? { kind: 'SHIPMENT', shipment: params.get('shipment') } : null;
    if (preset) { setCreating(preset); setParams({}, { replace: true }); }
  }, [params, setParams]);

  const shown = useMemo(() => {
    const q = filter.search.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((e) => [e.reference, e.description, e.payee, e.receipt_no, e.shipment_label, e.vehicle_label,
      e.goods_receipt_label, e.trip_load_label, e.category_label].some((v) => String(v ?? '').toLowerCase().includes(q)));
  }, [rows, filter.search]);
  const { pageRows, paginationProps } = usePagination(shown);

  // per currency: never adds USD to KES
  const totals = useMemo(() => {
    const out = {};
    shown.filter((e) => e.status !== 'REJECTED' && !e.internal_charge).forEach((e) => {
      out[e.currency] = out[e.currency] || { total: 0, unpaid: 0 };
      out[e.currency].total += Number(e.total || 0);
      if (e.status === 'POSTED') out[e.currency].unpaid += Number(e.outstanding || 0);
    });
    return Object.entries(out);
  }, [shown]);

  const run = async (e, action, done) => {
    setBusyId(e.id); setError('');
    try {
      const res = await action();
      notify(typeof done === 'function' ? done(res) : done, 'success');
      await load();
    } catch (err) { setError(`${e.reference}: ${errorMessage(err)}`); }
    finally { setBusyId(null); }
  };

  const setF = (k) => (ev) => setFilter((f) => ({ ...f, [k]: ev.target.value }));

  return (
    <div>
      <div className="page-header">
        <div className="page-header__lead">
          <div className="page-header__text">
            <h1 className="page-title">Expenses</h1>
            <p className="page-subtitle">Money spent, in USD or KES{activeCompanyObj ? ` · ${activeCompanyObj.name}` : ''}</p>
          </div>
        </div>
        {mayEdit && (
          <div className="page-header__actions">
            <button className="btn btn-secondary" onClick={() => setNewCategory(true)}>
              <i className="bi bi-tags"></i> New category
            </button>
            <button className="btn btn-primary" onClick={() => setCreating({ kind: 'GENERAL' })}>
              <i className="bi bi-plus-lg"></i> New expense
            </button>
          </div>
        )}
      </div>

      {error && (
        <div className="alert alert-danger" role="alert">
          <span style={{ flex: 1 }}>
            {error}
            {/accounting code|Account mapping/i.test(error) && (
              <> <Link to="/admin/account-mappings">Open Account mappings</Link></>
            )}
          </span>
          <button type="button" className="btn btn-sm btn-outline-danger" onClick={() => { setError(''); load(); }}>Refresh</button>
        </div>
      )}

      {totals.length > 0 && (
        <section className="page-card" style={{ padding: '.9rem' }}>
          <div style={statGrid}>
            {totals.map(([ccy, t]) => (
              <StatBox key={ccy} label={`Spent in ${ccy} (listed, with VAT)`} value={money(t.total)} strong
                hint={`Not yet paid: ${money(t.unpaid)}`} />
            ))}
          </div>
        </section>
      )}

      <section className="page-card">
        <div className="search-bar">
          <div className="search-bar__field">
            <i className="bi bi-search" aria-hidden="true"></i>
            <input className="form-control" placeholder="Search reference, description, payee, truck, load..."
              value={filter.search} onChange={setF('search')} aria-label="Search expenses" />
          </div>
          <select className="form-select" value={filter.status} onChange={setF('status')} aria-label="Status">
            <option value="">All statuses</option>
            {STATUSES.map((s) => <option key={s} value={s}>{s.replace(/_/g, ' ')}</option>)}
          </select>
          <select className="form-select" value={filter.category} onChange={setF('category')} aria-label="Category">
            <option value="">All categories</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <select className="form-select" value={filter.currency} onChange={setF('currency')} aria-label="Currency">
            <option value="">All currencies</option>
            <option value="USD">USD</option>
            <option value="KES">KES</option>
          </select>
          <input type="date" className="form-control" value={filter.date_from} onChange={setF('date_from')} aria-label="From date" />
          <input type="date" className="form-control" value={filter.date_to} onChange={setF('date_to')} aria-label="To date" />
        </div>

        {loading ? (
          <TableSkeleton rows={8} columns={9} />
        ) : !shown.length ? (
          <div className="empty-state">
            <i className="bi bi-receipt"></i>
            <h6>No expenses to show</h6>
          </div>
        ) : (
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr>
                    <th>Reference</th><th>Date</th><th>Category</th><th>For</th><th>Description / payee</th>
                    <th className="text-right">Amount</th><th>Paid by</th><th>Status</th><th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((e) => {
                    const [kind, ref] = kindOf(e);
                    return (
                      <tr key={e.id}>
                        <td className="cell-mono text-brand fw-600">{e.reference}</td>
                        <td>{e.expense_date}</td>
                        <td>{e.category_label}</td>
                        <td>{kind}{ref && <div className="text-muted-soft cell-mono">{ref}</div>}</td>
                        <td>{e.description || '—'}{e.payee && <div className="text-muted-soft">{e.payee}</div>}</td>
                        <td className="cell-num">{e.currency} {money(e.total)}</td>
                        <td>{e.internal_charge ? 'No cash (internal)' : e.payment_method}</td>
                        <td><span className={`status-pill ${statusPill(e.status)}`}>{e.status.replace(/_/g, ' ')}</span></td>
                        <td>
                          {mayEdit && (
                            <div className="row-actions">
                              {e.status === 'DRAFT' && (
                                <button className="btn btn-sm btn-primary" disabled={busyId === e.id}
                                  onClick={() => run(e, () => api.expenses.submit(e.id),
                                    (r) => (r.approval_request ? 'Sent for approval.' : 'Approved.'))}>
                                  Submit
                                </button>
                              )}
                              {e.status === 'APPROVED' && (
                                <button className="btn btn-sm btn-primary" disabled={busyId === e.id}
                                  onClick={() => run(e, () => api.expenses.post(e.id), 'Posted.')}>
                                  Post
                                </button>
                              )}
                              {e.status === 'DRAFT' && (
                                <button className="btn btn-icon" title="Delete draft" aria-label={`Delete ${e.reference}`}
                                  onClick={() => window.confirm(`Delete draft ${e.reference}?`)
                                    && run(e, () => api.expenses.remove(e.id), 'Deleted.')}>
                                  <i className="bi bi-trash"></i>
                                </button>
                              )}
                              {e.status === 'AWAITING_APPROVAL' && <Link to="/approvals">Approvals</Link>}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
        {!loading && shown.length > 0 && <Pagination {...paginationProps} />}
      </section>

      {creating && (
        <ExpenseModal
          preset={creating}
          categories={categories}
          onClose={() => setCreating(null)}
          onDone={(message, problem) => {
            setCreating(null);
            if (problem) setError(problem); else notify(message, 'success');
            load(); loadCategories();
          }}
        />
      )}
      {newCategory && (
        <CategoryModal onClose={() => setNewCategory(false)}
          onSaved={() => { setNewCategory(false); notify('Category saved. Map its account on the Account mappings page.', 'success'); loadCategories(); }} />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ create */

function ExpenseModal({ preset, categories, onClose, onDone }) {
  const { user } = useAuth();
  const { companyParams } = useApp();
  const companies = user?.companies || [];
  const [company, setCompany] = useState(() => String(companyParams()?.company || (companies.length === 1 ? companies[0].id : '')));
  const [kind, setKind] = useState(preset.kind);
  const [lists, setLists] = useState({ currencies: [], shipments: [], vehicles: [], loads: [], banks: [], suppliers: [], transporters: [] });
  const [form, setForm] = useState({
    category: '', description: '', expense_date: today(), currency: 'USD', amount: '', tax_amount: '',
    payment_method: 'CREDIT', bank_account: '', supplier: '', transporter: '', payee: '', receipt_no: '',
    shipment: preset.shipment || '', vehicle: preset.vehicle || '', trip_load: preset.trip_load || '', load: '',
  });
  const [fromHire, setFromHire] = useState(false);
  const [loadCost, setLoadCost] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldErr, setFieldErr] = useState({});
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  // When opened from a link the company may not be chosen yet: take it from the linked record.
  useEffect(() => {
    if (company) return;
    const fetcher = preset.trip_load ? api.goodsReceipts.get(preset.trip_load)
      : preset.shipment ? api.shipments.get(preset.shipment)
        : preset.vehicle ? api.vehicles.get(preset.vehicle) : null;
    fetcher?.then((r) => setCompany(String(r.company))).catch((err) => setError(errorMessage(err)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!company) return;
    const q = { company };
    Promise.all([
      api.currencies.listAll(),
      api.shipments.listAll({ ...q, ordering: '-id' }).catch(() => []),
      api.vehicles.listAll(q).catch(() => []),
      api.goodsReceipts.landedReport(q).then((r) => r.rows).catch(() => []),
      api.bankAccounts.listAll(q).catch(() => []),
      api.suppliers.listAll(q).catch(() => []),
      api.transporters.listAll(q).catch(() => []),
    ]).then(([currencies, shipments, vehicles, loads, banks, suppliers, transporters]) => setLists({
      currencies, vehicles, banks, suppliers, transporters,
      shipments: shipments.filter((s) => !['CLOSED', 'CANCELLED'].includes(s.status)),
      loads: loads.filter((l) => l.status === 'POSTED'),
    })).catch((err) => setError(errorMessage(err)));
  }, [company]);

  const tripLoads = lists.loads.filter((l) => l.truck_type === 'OWNED' && !l.direct);
  const tripLoad = tripLoads.find((l) => String(l.id) === String(form.trip_load));
  const shipment = lists.shipments.find((s) => String(s.id) === String(form.shipment));
  const usableCategories = categories.filter((c) => c.is_active !== false && c.code !== 'OWN_TRUCK_CHARGE'
    && (['TRIP', 'VEHICLE'].includes(kind) ? RUNNING.includes(c.cost_component) : true)
    && (kind === 'SHIPMENT' && !fromHire ? c.cost_component !== 'NONE' : true)
    && (kind === 'SHIPMENT' && shipment?.truck_ownership === 'HIRED' ? c.cost_component !== 'DRIVER' : true));
  const banks = lists.banks.filter((b) => b.currency === form.currency);
  const shipmentChoices = kind === 'CHARGE' ? lists.shipments.filter((s) => s.truck_ownership === 'OWNED' && s.vehicle) : lists.shipments;
  const isCharge = kind === 'CHARGE';
  const hiredShipment = kind === 'SHIPMENT' && shipment?.truck_ownership === 'HIRED';
  const deducting = hiredShipment && fromHire;

  const submit = async (e) => {
    e.preventDefault(); setError(''); setFieldErr({});
    if (kind === 'LOAD') {
      const row = lists.loads.find((l) => String(l.id) === String(form.load));
      if (row) setLoadCost(row);
      return;
    }
    setBusy(true);
    try {
      if (isCharge) {
        const exp = await api.shipments.ownTruckCharge(form.shipment, {
          amount: form.amount, currency: form.currency, expense_date: form.expense_date, description: form.description,
        });
        onDone(exp.status === 'AWAITING_APPROVAL' ? 'Charge saved. It posts when approved.' : 'Own-truck charge posted.');
        return;
      }
      const body = {
        company, category: form.category, description: form.description, expense_date: form.expense_date,
        currency: form.currency, amount: form.amount, tax_amount: form.tax_amount || 0,
        payment_method: form.payment_method, payee: form.payee, receipt_no: form.receipt_no,
      };
      if (form.payment_method !== 'CREDIT') body.bank_account = form.bank_account;
      if (form.supplier) body.supplier = form.supplier;
      if (form.transporter) body.transporter = form.transporter;
      if (kind === 'SHIPMENT') {
        body.shipment = form.shipment;
        if (shipment?.truck_ownership === 'OWNED' && shipment.vehicle) {
          body.vehicle = shipment.vehicle;
          body.truck_ownership = 'OWNED';
        }
        if (deducting) {                          // the server fills in the haulier from the transport booking
          body.from_hire = true;
          body.tax_amount = 0;
          delete body.supplier;
          delete body.transporter;
        }
      }
      if (kind === 'TRIP') {
        if (!tripLoad) { setError('Choose a load that our own truck brought in.'); setBusy(false); return; }
        body.trip_load = tripLoad.id;
        body.vehicle = tripLoad.vehicle;
        body.truck_ownership = 'OWNED';
      }
      if (kind === 'VEHICLE') { body.vehicle = form.vehicle; body.truck_ownership = 'OWNED'; }

      const created = await api.expenses.create(body);
      // Save and post in one step. If anything stops it, the draft is kept and the reason is shown.
      try {
        const res = await api.expenses.submit(created.id);
        if (res.approval_request) { onDone(`${created.reference} sent for approval.`); return; }
        const fresh = await api.expenses.get(created.id);
        if (fresh.status === 'APPROVED') await api.expenses.post(created.id);
        onDone(`${created.reference} posted.`);
      } catch (err) {
        onDone('', `${created.reference} was saved but not posted: ${errorMessage(err)}`);
      }
    } catch (err) { setError(errorMessage(err)); setFieldErr(fieldErrors(err)); setBusy(false); }
  };

  if (loadCost) {
    return (
      <LoadCostModal load={loadCost} onClose={onClose}
        onDone={(exp) => onDone(exp.status === 'AWAITING_APPROVAL' ? 'Saved. It posts when approved.' : 'Cost added to the load.')} />
    );
  }

  return (
    <Modal show onClose={onClose} title="New expense" icon="bi-receipt" size="lg"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="expenseForm" className="btn btn-primary" disabled={busy || !company}>
            <i className="bi bi-check-lg"></i> {busy ? 'Saving...' : kind === 'LOAD' ? 'Continue' : 'Save and post'}
          </button>
        </>
      }>
      <form id="expenseForm" onSubmit={submit}>
        <div className="form-grid">
          {companies.length > 1 && (
            <Field label="Company" required span>
              <select className="form-select" value={company} required
                onChange={(e) => { setCompany(e.target.value); setForm((f) => ({ ...f, shipment: '', vehicle: '', trip_load: '', load: '', bank_account: '', supplier: '', transporter: '' })); }}>
                <option value="">—</option>
                {companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </Field>
          )}
          <Field label="What is this expense for?" required span>
            <select className="form-select" value={kind} onChange={(e) => { setKind(e.target.value); setFromHire(false); setForm((f) => ({ ...f, category: '' })); }}>
              {KINDS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
            </select>
          </Field>

          {kind === 'LOAD' && (
            <Field label="Load" required span>
              <select className="form-select" value={form.load} onChange={set('load')} required>
                <option value="">—</option>
                {lists.loads.map((l) => (
                  <option key={l.id} value={l.id}>{l.reference} · {l.date} · {l.truck || 'no truck'} · {litres(l.litres)} L {l.product_name}</option>
                ))}
              </select>
            </Field>
          )}
          {(kind === 'SHIPMENT' || isCharge) && (
            <Field label="Shipment" required span err={fieldErr.shipment}>
              <select className="form-select" value={form.shipment} required
                onChange={(e) => { setFromHire(false); setForm((f) => ({ ...f, shipment: e.target.value, category: '' })); }}>
                <option value="">—</option>
                {shipmentChoices.map((s) => <option key={s.id} value={s.id}>{s.reference} · {s.status.replace(/_/g, ' ')} · {s.customer_label || ''}</option>)}
              </select>
            </Field>
          )}
          {hiredShipment && (
            <Field label="Hired truck" span err={fieldErr.from_hire}>
              <label style={{ display: 'flex', gap: '.5rem', alignItems: 'flex-start' }}>
                <input type="checkbox" checked={fromHire}
                  onChange={(e) => {
                    const on = e.target.checked;
                    setFromHire(on);
                    setForm((f) => ({
                      ...f, category: '', tax_amount: on ? '' : f.tax_amount,
                      payment_method: on && f.payment_method === 'CREDIT' ? 'BANK' : f.payment_method,
                    }));
                  }} />
                <span>
                  <strong>Take it out of the hire charge.</strong> We paid this for the haulier (fuel, mileage, county or
                  border fee ...). It is not added to the shipment cost again; we pay the haulier that much less.
                  Leave it unticked if it is our own cost on top of the hire.
                </span>
              </label>
            </Field>
          )}
          {kind === 'TRIP' && (
            <Field label="Load our truck brought in" required span err={fieldErr.trip_load}>
              <select className="form-select" value={form.trip_load} onChange={set('trip_load')} required>
                <option value="">{tripLoads.length ? '—' : 'No loads carried by our trucks'}</option>
                {tripLoads.map((l) => <option key={l.id} value={l.id}>{l.reference} · {l.date} · {l.truck} · {litres(l.litres)} L</option>)}
              </select>
            </Field>
          )}
          {kind === 'VEHICLE' && (
            <Field label="Truck" required span err={fieldErr.vehicle}>
              <select className="form-select" value={form.vehicle} onChange={set('vehicle')} required>
                <option value="">—</option>
                {lists.vehicles.map((v) => <option key={v.id} value={v.id}>{v.registration_number}</option>)}
              </select>
            </Field>
          )}

          {kind !== 'LOAD' && (
            <>
              {!isCharge && (
                <Field label="Category" required err={fieldErr.category}>
                  <select className="form-select" value={form.category} onChange={set('category')} required>
                    <option value="">—</option>
                    {usableCategories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </Field>
              )}
              <Field label="Date" required err={fieldErr.expense_date}>
                <input type="date" className="form-control" value={form.expense_date} onChange={set('expense_date')} required />
              </Field>
              <Field label="Currency" required err={fieldErr.currency}>
                <select className="form-select" value={form.currency} onChange={(e) => setForm((f) => ({ ...f, currency: e.target.value, bank_account: '' }))}>
                  {lists.currencies.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}
                </select>
              </Field>
              <Field label={isCharge ? 'Transport charge' : 'Amount (without VAT)'} required err={fieldErr.amount}>
                <input type="number" step="0.01" min="0.01" className="form-control num" value={form.amount} onChange={set('amount')} required />
              </Field>
              {!isCharge && (
                <>
                  {!deducting && (
                    <Field label="VAT amount" err={fieldErr.tax_amount}>
                      <input type="number" step="0.01" min="0" className="form-control num" value={form.tax_amount} onChange={set('tax_amount')} />
                    </Field>
                  )}
                  <Field label="How it is paid" required err={fieldErr.payment_method}>
                    <select className="form-select" value={form.payment_method} onChange={set('payment_method')}>
                      {!deducting && <option value="CREDIT">On credit (pay later)</option>}
                      <option value="BANK">Paid from bank</option>
                      <option value="CASH">Paid in cash</option>
                      <option value="MPESA">Paid by M-Pesa</option>
                    </select>
                  </Field>
                  {form.payment_method !== 'CREDIT' && (
                    <Field label={`Paying account (${form.currency})`} required err={fieldErr.bank_account}>
                      <select className="form-select" value={form.bank_account} onChange={set('bank_account')} required>
                        <option value="">{banks.length ? '—' : `No ${form.currency} account`}</option>
                        {banks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                      </select>
                    </Field>
                  )}
                  {!deducting && (
                  <Field label="Supplier">
                    <select className="form-select" value={form.supplier} onChange={set('supplier')}>
                      <option value="">—</option>
                      {lists.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                    </select>
                  </Field>
                  )}
                  {!deducting && (
                  <Field label="Transporter">
                    <select className="form-select" value={form.transporter} onChange={set('transporter')}>
                      <option value="">—</option>
                      {lists.transporters.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                    </select>
                  </Field>
                  )}
                  <Field label="Payee"><input className="form-control" value={form.payee} onChange={set('payee')} /></Field>
                  <Field label="Receipt / invoice no."><input className="form-control" value={form.receipt_no} onChange={set('receipt_no')} /></Field>
                </>
              )}
              <Field label="Description" required={!isCharge} span err={fieldErr.description}>
                <input className="form-control" value={form.description} onChange={set('description')} required={!isCharge} />
              </Field>
            </>
          )}
        </div>
        {isCharge && (
          <p className="text-muted-soft mt-3 mb-0" style={{ fontSize: '0.8125rem' }}>
            No money is paid. The shipment carries this as its transport cost and the truck account shows it as income.
            The truck&apos;s own mileage, fuel and repairs on this shipment are then deducted in the truck account only.
          </p>
        )}
        {kind === 'TRIP' && (
          <p className="text-muted-soft mt-3 mb-0" style={{ fontSize: '0.8125rem' }}>
            This is not added to the fuel cost. It is deducted from the truck&apos;s transport charge in the truck account.
          </p>
        )}
        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}

function CategoryModal({ onClose, onSaved }) {
  const [form, setForm] = useState({ code: '', name: '', group: 'TRANSPORT', cost_component: 'OTHER', in_cogs: true });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setError('');
    try { await api.expenseCategories.create({ ...form, code: form.code.trim().toUpperCase() }); onSaved(); }
    catch (err) { setError(errorMessage(err)); setBusy(false); }
  };

  return (
    <Modal show onClose={onClose} title="New expense category" icon="bi-tags"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="categoryForm" className="btn btn-primary" disabled={busy}>Save</button>
        </>
      }>
      <form id="categoryForm" onSubmit={submit}>
        <div className="form-grid">
          <Field label="Code" required><input className="form-control font-mono" value={form.code} onChange={set('code')} placeholder="MILEAGE" required /></Field>
          <Field label="Name" required><input className="form-control" value={form.name} onChange={set('name')} placeholder="Driver mileage" required /></Field>
          <Field label="Group" required>
            <select className="form-select" value={form.group} onChange={set('group')}>
              {GROUPS.map((g) => <option key={g} value={g}>{g}</option>)}
            </select>
          </Field>
          <Field label="Cost type" required>
            <select className="form-select" value={form.cost_component} onChange={set('cost_component')}>
              {COMPONENTS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
            </select>
          </Field>
        </div>
        <label className="mt-3" style={{ display: 'flex', gap: '.5rem', alignItems: 'center' }}>
          <input type="checkbox" checked={form.in_cogs} onChange={(e) => setForm((f) => ({ ...f, in_cogs: e.target.checked }))} />
          Part of the cost of the fuel on a shipment (cost of goods sold)
        </label>
        <p className="text-muted-soft mt-3 mb-0" style={{ fontSize: '0.8125rem' }}>
          For the truck account: use Driver / mileage for mileage, Truck fuel for fuel, a name containing &quot;Repair&quot;
          or &quot;Maintenance&quot; with cost type Other for repairs, and Other for the rest.
        </p>
        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}