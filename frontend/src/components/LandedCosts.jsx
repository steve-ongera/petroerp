/**
 * Shared pieces for landed cost and truck pages.   Save as  src/components/LandedCosts.jsx
 *   money / litres / perLitre   number formatting
 *   CurrencySwitch              USD / KES view of a report (the server converts; nothing is calculated here)
 *   LoadCostModal               add a landed cost, or the own-truck charge, to one load
 *   BUCKETS                     transport, customs, cess / road, offloading, other
 */
import { useEffect, useState } from 'react';
import api, { errorMessage, fieldErrors } from '../services/api';
import Modal from './Modal';
import Field from './Field';

const fmt = (v, d) => (v == null || v === '' ? '—'
  : Number(v).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }));
export const money = (v) => fmt(v, 2);
export const litres = (v) => fmt(v, 0);
export const perLitre = (v) => fmt(v, 4);
export const today = () => {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};

export const BUCKETS = [
  ['transport', 'Transport'],
  ['customs', 'Customs duty'],
  ['road', 'Cess / road'],
  ['offloading', 'Offloading'],
  ['other', 'Other'],
];

export const LOAD_COST_TYPES = [
  ['TRANSPORT', 'Transport (hired truck, no booking)'],
  ['CUSTOMS', 'Customs duty'],
  ['ROAD_USE', 'Cess / road charges'],
  ['OFFLOADING', 'Offloading'],
  ['OTHER', 'Other landed cost'],
  ['OWN_TRUCK', 'Own-truck transport charge'],
];

export function CurrencySwitch({ value, onChange, extra }) {
  const options = [...new Set(['USD', 'KES', extra].filter(Boolean))];
  return (
    <div className="btn-group" role="group" aria-label="Show amounts in">
      {options.map((c) => (
        <button key={c} type="button" className={`btn btn-sm ${value === c ? 'btn-primary' : 'btn-secondary'}`}
          aria-pressed={value === c} onClick={() => onChange(c)}>{c}</button>
      ))}
    </div>
  );
}

export function StatBox({ label, value, strong, hint }) {
  return (
    <div style={{ border: '1px solid var(--border-color)', borderRadius: 'var(--radius-md)', padding: '.65rem .85rem' }}>
      <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--ink-500)' }}>{label}</div>
      <div style={{ fontSize: strong ? '1.2rem' : '1rem', fontWeight: strong ? 700 : 600 }}>{value}</div>
      {hint && <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--ink-500)' }}>{hint}</div>}
    </div>
  );
}

export const statGrid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(11rem,1fr))', gap: '.6rem' };

/**
 * load: one row of /goods-receipts/landed/  (needs id, reference, company, litres, truck, truck_type, direct)
 */
export function LoadCostModal({ load, defaultCategory = 'CUSTOMS', onClose, onDone }) {
  const own = load.truck_type === 'OWNED';
  const [form, setForm] = useState({
    category: defaultCategory, amount: '', tax_amount: '', currency: 'USD', expense_date: today(),
    payment_method: 'CREDIT', bank_account: '', supplier: '', transporter: '', payee: '', receipt_no: '',
    description: '',
  });
  const [lists, setLists] = useState({ currencies: [], banks: [], suppliers: [], transporters: [] });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldErr, setFieldErr] = useState({});
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const isCharge = form.category === 'OWN_TRUCK';

  useEffect(() => {
    Promise.all([
      api.currencies.listAll(),
      api.bankAccounts.listAll({ company: load.company }).catch(() => []),
      api.suppliers.listAll({ company: load.company }).catch(() => []),
      api.transporters.listAll({ company: load.company }).catch(() => []),
    ]).then(([currencies, banks, suppliers, transporters]) => setLists({ currencies, banks, suppliers, transporters }))
      .catch((err) => setError(errorMessage(err)));
  }, [load.company]);

  const banks = lists.banks.filter((b) => b.currency === form.currency);

  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setError(''); setFieldErr({});
    try {
      const body = {
        category: form.category, amount: form.amount, currency: form.currency, expense_date: form.expense_date,
        description: form.description,
      };
      if (!isCharge) {
        Object.assign(body, { payment_method: form.payment_method, receipt_no: form.receipt_no, payee: form.payee });
        if (form.tax_amount) body.tax_amount = form.tax_amount;
        if (form.supplier) body.supplier = form.supplier;
        if (form.transporter) body.transporter = form.transporter;
        if (form.payment_method !== 'CREDIT') body.bank_account = form.bank_account || null;
      }
      const expense = await api.goodsReceipts.addCost(load.id, body);
      onDone(expense);
    } catch (err) { setError(errorMessage(err)); setFieldErr(fieldErrors(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title="Add cost to load"
      subtitle={`${load.reference}${load.truck ? ` · ${load.truck}` : ''} · ${litres(load.litres)} L`}
      icon="bi-cash-stack"
      size="lg"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="loadCostForm" className="btn btn-primary" disabled={busy}>
            <i className="bi bi-check-lg"></i> {busy ? 'Saving...' : 'Add cost'}
          </button>
        </>
      }
    >
      <form id="loadCostForm" onSubmit={submit}>
        <div className="form-grid">
          <Field label="Cost type" required err={fieldErr.category} span>
            <select className="form-select" value={form.category} onChange={set('category')}>
              {LOAD_COST_TYPES.filter(([k]) => k !== 'OWN_TRUCK' || own)
                .map(([k, label]) => <option key={k} value={k}>{label}</option>)}
            </select>
          </Field>
          <Field label="Amount (without VAT)" required err={fieldErr.amount}>
            <input type="number" step="0.01" min="0.01" className="form-control num" value={form.amount}
              onChange={set('amount')} required />
          </Field>
          <Field label="Currency" required err={fieldErr.currency}>
            <select className="form-select" value={form.currency}
              onChange={(e) => setForm((f) => ({ ...f, currency: e.target.value, bank_account: '' }))}>
              {lists.currencies.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}
            </select>
          </Field>
          <Field label="Date" required err={fieldErr.expense_date}>
            <input type="date" className="form-control" value={form.expense_date} onChange={set('expense_date')} required />
          </Field>
          {!isCharge && (
            <>
              <Field label="VAT amount" err={fieldErr.tax_amount}>
                <input type="number" step="0.01" min="0" className="form-control num" value={form.tax_amount}
                  onChange={set('tax_amount')} />
              </Field>
              <Field label="How it is paid" required>
                <select className="form-select" value={form.payment_method} onChange={set('payment_method')}>
                  <option value="CREDIT">On credit (pay later)</option>
                  <option value="BANK">Paid from bank</option>
                  <option value="CASH">Paid in cash</option>
                  <option value="MPESA">Paid by M-Pesa</option>
                </select>
              </Field>
              {form.payment_method !== 'CREDIT' && (
                <Field label={`Paying account (${form.currency})`} required err={fieldErr.bank_account}>
                  <select className="form-select" value={form.bank_account} onChange={set('bank_account')} required>
                    <option value="">{banks.length ? '—' : `No ${form.currency} account`}</option>
                    {banks.map((b) => <option key={b.id} value={b.id}>{b.name || b.account_name || `Account ${b.id}`}</option>)}
                  </select>
                </Field>
              )}
              <Field label="Supplier">
                <select className="form-select" value={form.supplier} onChange={set('supplier')}>
                  <option value="">—</option>
                  {lists.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </Field>
              <Field label="Transporter">
                <select className="form-select" value={form.transporter} onChange={set('transporter')}>
                  <option value="">—</option>
                  {lists.transporters.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
              </Field>
              <Field label="Payee (if not listed)">
                <input className="form-control" value={form.payee} onChange={set('payee')} />
              </Field>
              <Field label="Receipt / invoice no.">
                <input className="form-control" value={form.receipt_no} onChange={set('receipt_no')} />
              </Field>
            </>
          )}
          <Field label="Note" span>
            <input className="form-control" value={form.description} onChange={set('description')} />
          </Field>
        </div>
        <p className="text-muted-soft mt-3 mb-0" style={{ fontSize: '0.8125rem' }}>
          {isCharge
            ? `What our truck ${load.truck} earns for carrying this load. No money is paid. It is added to the cost of the fuel and shows as income in the truck account. Enter the truck's mileage, fuel and repairs separately as trip costs.`
            : load.direct
              ? 'This load went straight to the customer, so the cost appears on the shipment cost sheet.'
              : 'The cost is added to the stock value of this load. Any litres already sold take their share into cost of goods sold.'}
          {' '}Check the figures before saving: a posted cost cannot be edited.
        </p>
        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}