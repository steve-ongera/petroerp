/**
 * Shipment page -> Truck & Expenses tab: book the hired truck, see its driver, enter the trip costs and watch them
 * come off the hire charge. `children` (the trip advances) are shown underneath.
 */
import { useEffect, useState } from 'react';
import { useApp } from '../context/AppContext';
import api, { errorMessage } from '../services/api';
import Field from './Field';
import BookingModal from './BookingModal';
import { HaulierFigures, money, useHaulier } from './HaulierStatement';

const NOT_AGREED = ['DRAFT', 'AWAITING_APPROVAL', 'CANCELLED'];
const BEFORE_DISPATCH = ['DRAFT', 'AWAITING_APPROVAL', 'APPROVED', 'AWAITING_LOADING', 'LOADING', 'LOADED'];
const todayISO = () => new Date().toISOString().slice(0, 10);
// the payment method follows the account the money came from
const METHOD_FOR = { BANK: 'BANK', CASH: 'CASH', PETTY: 'CASH', MPESA: 'MPESA' };
const METHOD_LABEL = { BANK: 'Bank transfer', CASH: 'Cash', MPESA: 'M-Pesa' };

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

export default function TruckBookingTab({ shipment, expenses, advances, onChanged, canEdit, canAddCost, children }) {
  const { notify } = useApp();
  const { data, error } = useHaulier(shipment, expenses, advances);
  const [editing, setEditing] = useState(null);      // {} = new, or the booking record
  const [busy, setBusy] = useState(false);
  const closed = ['CLOSED', 'CANCELLED'].includes(shipment.status);
  const b = data?.booking;

  const run = async (fn, message) => {
    setBusy(true);
    try { const res = await fn(); notify(typeof message === 'function' ? message(res) : message, 'success'); onChanged(); }
    catch (err) { notify(errorMessage(err), 'error'); }
    finally { setBusy(false); }
  };

  const edit = async () => {
    try { setEditing(await api.transportBookings.get(b.id)); }
    catch (err) { notify(errorMessage(err), 'error'); }
  };

  if (error) return <><div className="alert alert-danger" role="alert">{error}</div>{children}</>;
  if (!data) return <section className="page-card"><p className="text-muted-soft" style={{ padding: '1rem 1.25rem' }}>Loading...</p></section>;

  return (
    <>
      {!b ? (
        <section className="page-card">
          <div className="empty-state">
            <i className="bi bi-truck"></i>
            <h6>No truck booked for this shipment</h6>
            <p className="text-muted-soft">
              {shipment.truck_ownership === 'OWNED'
                ? 'This shipment is set to our own truck. Booking a hired truck switches it to that haulier.'
                : 'Pick the haulier and truck; the driver, cargo and route fill in automatically.'}
            </p>
            {canEdit && !closed && BEFORE_DISPATCH.includes(shipment.status) && (
              <button className="btn btn-primary" onClick={() => setEditing({})}>
                <i className="bi bi-plus-lg"></i> Book a truck
              </button>
            )}
          </div>
        </section>
      ) : (
        <>
          <section className="page-card">
            <div className="table-wrap__header">
              <span className="panel-title"><i className="bi bi-truck text-brand"></i> {b.reference}</span>
              <span className={`status-pill ${NOT_AGREED.includes(b.status) ? 'status-pill--warning' : 'status-pill--success'}`}>
                {b.status.replace(/_/g, ' ')}
              </span>
              {canEdit && !closed && (
                <span style={{ display: 'inline-flex', gap: '0.5rem' }}>
                  {b.status === 'DRAFT' && (
                    <>
                      <button className="btn btn-sm btn-secondary" onClick={edit} disabled={busy}><i className="bi bi-pencil"></i> Edit</button>
                      <button className="btn btn-sm btn-primary" disabled={busy}
                              onClick={() => run(() => api.transportBookings.submit(b.id), (r) => (r.approval_request ? 'Sent for approval.' : 'Booking approved.'))}>
                        <i className="bi bi-send"></i> Submit booking
                      </button>
                    </>
                  )}
                  {['DRAFT', 'APPROVED'].includes(b.status) && BEFORE_DISPATCH.includes(shipment.status) && (
                    <button className="btn btn-sm btn-outline-danger" disabled={busy}
                            onClick={() => { if (window.confirm(`Cancel booking ${b.reference}?`)) run(() => api.transportBookings.cancel(b.id), 'Booking cancelled.'); }}>
                      Cancel booking
                    </button>
                  )}
                </span>
              )}
            </div>
            <div style={{ padding: '1rem 1.25rem' }}>
              <KV items={[
                ['Haulier', b.transporter],
                ['Truck', b.truck],
                ['Driver', b.driver.name || '—'],
                ['Driver phone', b.driver.phone || '—'],
                ['Driver licence', b.driver.licence || '—'],
                ['Route', `${b.origin || '—'} → ${b.destination || '—'}`],
                ['Quantity', `${Number(b.quantity).toLocaleString()} L`],
                ['Agreed rate', `${money(b.contracted_rate, data.currency)} ${b.rate_basis === 'PER_TRIP' ? 'per trip' : 'per litre'}`],
                ['Booked', b.booking_date],
                ['Expected delivery', b.expected_delivery || '—'],
              ]} />
              {b.status === 'AWAITING_APPROVAL' && <p className="mt-2 mb-0">Waiting for approval on the Approvals page.</p>}
            </div>
          </section>

          <section className="page-card">
            <div className="table-wrap__header">
              <span className="panel-title"><i className="bi bi-cash-coin text-brand"></i> What we pay the haulier</span>
            </div>
            {NOT_AGREED.includes(b.status) && (
              <p className="text-muted-soft" style={{ padding: '0.75rem 1.25rem 0', margin: 0 }}>
                Trip costs can be added once the booking is approved.
              </p>
            )}
            <HaulierFigures data={data} />
          </section>

          {canAddCost && !NOT_AGREED.includes(b.status) && b.status !== 'SETTLED' && (
            <TripCostEntry shipment={shipment} data={data} onSaved={onChanged} />
          )}
        </>
      )}

      {editing && (
        <BookingModal row={editing} shipment={shipment} onClose={() => setEditing(null)}
                      onSaved={() => { setEditing(null); notify('Booking saved.', 'success'); onChanged(); }} />
      )}

      {children}
    </>
  );
}

const blank = (category = '', name = '', extra = false) => ({ category, name, extra, amount: '', description: '', receipt_no: '' });

/** The four usual trip costs ready to fill in, plus any others. Saved together and taken out of the hire. */
function TripCostEntry({ shipment, data, onSaved }) {
  const { notify } = useApp();
  const [cats, setCats] = useState({ standard: [], others: [] });
  const [accounts, setAccounts] = useState([]);
  const [rows, setRows] = useState([]);
  const [pay, setPay] = useState({ expense_date: todayISO(), bank_account: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const setP = (k) => (e) => setPay((p) => ({ ...p, [k]: e.target.value }));
  const setRow = (i, k, v) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const fresh = (list) => list.map((c) => blank(String(c.id), c.name));

  useEffect(() => {
    api.shipments.tripCostCategories()
      .then((c) => { setCats(c); setRows(fresh(c.standard)); })
      .catch((e) => setError(errorMessage(e)));
    api.bankAccounts.listAll({ company: shipment.company })
      .then((a) => setAccounts(a.filter((x) => x.is_active)))
      .catch((e) => setError(errorMessage(e)));
  }, [shipment.company]);

  const account = accounts.find((a) => String(a.id) === pay.bank_account);
  const method = account ? METHOD_FOR[account.account_type] : '';
  const used = rows.filter((r) => r.amount !== '');
  const entered = used.reduce((total, r) => total + Number(r.amount || 0), 0);
  // a preview only, and only without currency conversion; the saved figures come from the server
  const preview = account && account.currency === data.currency ? Number(data.to_pay) - entered : null;
  const every = [...cats.standard, ...cats.others];

  const submit = async (e) => {
    e.preventDefault(); setError('');
    if (!used.length) { setError('Type an amount beside at least one cost.'); return; }
    if (used.some((r) => !r.category || !(Number(r.amount) > 0))) {
      setError('Every cost needs a type and an amount above zero.'); return;
    }
    if (!account) { setError('Select the account the money was paid from.'); return; }
    setBusy(true);
    try {
      const saved = await api.shipments.addHaulierCosts(shipment.id, {
        ...pay,
        payment_method: method,
        currency: account.currency,
        items: used.map((r) => ({
          category: r.category, amount: r.amount, receipt_no: r.receipt_no,
          description: r.description || every.find((c) => String(c.id) === r.category)?.name || 'Trip cost',
        })),
      });
      const waiting = saved.filter((x) => x.status !== 'PAID').length;
      notify(waiting ? `Saved. ${waiting} waiting for approval.` : 'Taken out of the hire charge.', 'success');
      setRows(fresh(cats.standard));
      onSaved();
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };

  return (
    <section className="page-card">
      <div className="table-wrap__header">
        <span className="panel-title"><i className="bi bi-dash-circle text-brand"></i> Add trip expenses</span>
        <span className="chart-card__subtitle">Fill in only what you paid</span>
      </div>
      <form onSubmit={submit}>
        <div style={{ padding: '1rem 1.25rem' }}>
          <div className="form-grid">
            <Field label="Date paid" required>
              <input type="date" className="form-control" value={pay.expense_date} onChange={setP('expense_date')} required />
            </Field>
            <Field label="From account" required>
              <select className="form-select" value={pay.bank_account} onChange={setP('bank_account')}>
                <option value="">—</option>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.currency})</option>)}
              </select>
            </Field>
            <Field label="Paid by">
              <input className="form-control" value={METHOD_LABEL[method] || ''} placeholder="Follows the account" readOnly />
            </Field>
          </div>
        </div>

        <div className="table-responsive">
          <table className="table table-sm mb-0">
            <thead>
              <tr>
                <th>Expense</th>
                <th className="text-right">Amount{account ? ` (${account.currency})` : ''}</th>
                <th>Details</th>
                <th>Receipt no.</th>
                <th style={{ width: '3rem' }}></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i}>
                  <td className="cell-name">
                    {r.extra ? (
                      <select className="form-select" value={r.category} onChange={(e) => setRow(i, 'category', e.target.value)} aria-label="Expense type">
                        <option value="">Choose expense</option>
                        {every.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                      </select>
                    ) : r.name}
                  </td>
                  <td>
                    <input type="number" step="0.01" min="0.01" className="form-control num" value={r.amount}
                           onChange={(e) => setRow(i, 'amount', e.target.value)} aria-label={`Amount ${r.name}`} />
                  </td>
                  <td><input className="form-control" value={r.description} onChange={(e) => setRow(i, 'description', e.target.value)} aria-label="Details" /></td>
                  <td><input className="form-control" value={r.receipt_no} onChange={(e) => setRow(i, 'receipt_no', e.target.value)} aria-label="Receipt number" /></td>
                  <td>
                    {r.extra && (
                      <button type="button" className="btn btn-icon" title="Remove" aria-label="Remove"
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

        <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', padding: '1rem 1.25rem' }}>
          <button type="button" className="btn btn-secondary" onClick={() => setRows((rs) => [...rs, blank('', '', true)])}>
            <i className="bi bi-plus-lg"></i> Add another expense
          </button>
          {entered > 0 && (
            <span>
              {preview == null
                ? (account ? `Converted to ${data.currency} when saved.` : 'Choose the account to see what will be left to pay.')
                : <>To pay {money(data.to_pay, data.currency)} − {money(entered, data.currency)} = <strong>{money(preview, data.currency)}</strong></>}
            </span>
          )}
          <button type="submit" className="btn btn-primary" disabled={busy || !used.length}>
            <i className="bi bi-save"></i> {busy ? 'Saving...' : 'Save expenses'}
          </button>
        </div>
        {error && <div className="alert alert-danger" role="alert" style={{ margin: '0 1.25rem 1rem' }}>{error}</div>}
      </form>
    </section>
  );
}