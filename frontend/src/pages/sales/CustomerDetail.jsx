/**
 * Customer detail (customer account / receivables ledger).   src/pages/sales/CustomerDetail.jsx
 *   GET  /customers/:id/                 the customer
 *   GET  /customers/:id/credit-status/   limit, exposure, available, utilisation, ageing, open invoices
 *   GET  /customers/:id/statement/       ledger rows, closing balance and totals per currency
 *   GET  /customers/:id/statement/?export=pdf|xlsx
 *
 * - Header: name, status, credit limit + edit / set credit limit
 * - Credit summary always visible: limit, owed now, available, utilisation bar
 * - Tabs: Overview / Credit (ageing + open invoices) / Statement (ledger + export) / Contacts
 * - Nothing is calculated here: every figure comes from the server.
 */
import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useAuth, useApp } from '../../context/AppContext';
import api, { errorMessage, fieldErrors } from '../../services/api';
import Modal from '../../components/Modal';
import Field from '../../components/Field';
import TableSkeleton from '../../components/TableSkeleton';
import { SectionHeader, SectionBody, KV, EmptyState } from '../../components/PageSection';
import { CustomerModal, customerStatusPill } from './Customers';

const TABS = [
  { key: 'overview', label: 'Overview', icon: 'bi-info-circle' },
  { key: 'credit', label: 'Credit', icon: 'bi-credit-card' },
  { key: 'statement', label: 'Statement', icon: 'bi-file-text' },
  { key: 'contacts', label: 'Contacts', icon: 'bi-person-lines-fill' },
];

// ageing buckets, in the order the server sends them
const BUCKETS = [
  ['current', 'Not yet due'],
  ['d1_30', '1–30 days late'],
  ['d31_60', '31–60 days late'],
  ['d61_90', '61–90 days late'],
  ['d90_plus', 'Over 90 days late'],
];
const BUCKET_COLORS = ['#10b981', '#f59e0b', '#f97316', '#ef4444', '#b91c1c'];

// statement row type -> pill colour
const TYPE_TONE = { Invoice: 'info', Receipt: 'success', 'Credit note': 'warning' };

const num = (v) => Number(v || 0);
const fmtMoney = (n, c = '') => {
  if (n == null || n === '') return '—';
  const x = Number(n);
  return Number.isNaN(x) ? String(n) : `${c ? `${c} ` : ''}${x.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
const meterColor = (pct) => (pct > 100 ? '#ef4444' : pct >= 80 ? '#f59e0b' : '#10b981');

export default function CustomerDetail() {
  const { id } = useParams();
  const { can } = useAuth();
  const { notify } = useApp();
  const [customer, setCustomer] = useState(null);
  const [credit, setCredit] = useState(null);
  const [tab, setTab] = useState('overview');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [creditOpen, setCreditOpen] = useState(false);

  const loadCredit = useCallback(async () => {
    try { setCredit(await api.customers.creditStatus(id)); }
    catch { setCredit(null); }
  }, [id]);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try { setCustomer(await api.customers.get(id)); }
    catch (err) { setError(errorMessage(err)); }
    finally { setLoading(false); }
    loadCredit();
  }, [id, loadCredit]);

  useEffect(() => { load(); }, [load]);

  if (loading && !customer) {
    return <div><section className="page-card"><TableSkeleton rows={6} columns={4} /></section></div>;
  }
  if (error && !customer) {
    return (
      <div>
        <div className="alert alert-danger" role="alert">
          <span style={{ flex: 1 }}>{error}</span>
          <button type="button" className="btn btn-sm btn-outline-danger" onClick={load}>Try again</button>
        </div>
      </div>
    );
  }
  if (!customer) return null;
  const c = customer;
  const limitCcy = credit?.currency || c.currency;

  return (
    <div>
      <div className="page-header">
        <div className="page-header__lead">
          <div className="page-header__text">
            <h1 className="page-title">
              {c.name}{' '}
              <span className={`status-pill ${customerStatusPill(c.status)}`}>{c.status.replace('_', ' ')}</span>
            </h1>
            <p className="page-subtitle">
              {c.code} · {c.country} · {c.credit_period_days} days payment terms · credit limit {num(c.credit_limit) > 0 ? fmtMoney(c.credit_limit, limitCcy) : 'not set'}
            </p>
          </div>
        </div>
        <div className="page-header__actions">
          <Link to="/sales/customers" className="btn btn-secondary">
            <i className="bi bi-arrow-left"></i>
            Customers
          </Link>
          {can('credit.override') && (
            <button className="btn btn-secondary" onClick={() => setCreditOpen(true)}>
              <i className="bi bi-credit-card"></i>
              Set credit limit
            </button>
          )}
          {can('customers.edit') && (
            <button className="btn btn-primary" onClick={() => setEditing(true)}>
              <i className="bi bi-pencil"></i>
              Edit
            </button>
          )}
        </div>
      </div>

      <CreditSummary data={credit} />

      <div className="tabs">
        {TABS.map((t) => (
          <button key={t.key} className={`tab ${tab === t.key ? 'active' : ''}`} onClick={() => setTab(t.key)}>
            <i className={`bi ${t.icon}`} aria-hidden="true"></i> {t.label}
          </button>
        ))}
      </div>

      {tab === 'overview' && <Overview c={c} />}
      {tab === 'credit' && <CreditTab data={credit} />}
      {tab === 'statement' && <StatementTab id={id} customer={c} />}
      {tab === 'contacts' && <ContactsTab customer={c} canEdit={can('customers.edit')} />}

      {editing && (
        <CustomerModal
          row={c}
          onClose={() => setEditing(false)}
          onSaved={() => { setEditing(false); notify('Saved.', 'success'); load(); }}
        />
      )}
      {creditOpen && (
        <SetCreditModal
          customer={c}
          onClose={() => setCreditOpen(false)}
          onSaved={() => { setCreditOpen(false); notify('Credit limit updated.', 'success'); load(); }}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ credit summary (above the tabs) */
const statBox = { padding: '12px 16px', border: '1px solid var(--border-color)', borderRadius: 8 };

function Stat({ label, value, hint, tone }) {
  return (
    <div style={statBox}>
      <div className="text-muted-soft" style={{ fontSize: '0.8125rem' }}>{label}</div>
      <div style={{ fontSize: '1.25rem', fontWeight: 600, color: tone || 'inherit' }}>{value}</div>
      {hint && <div className="text-muted-soft" style={{ fontSize: '0.75rem', marginTop: 2 }}>{hint}</div>}
    </div>
  );
}

function CreditSummary({ data }) {
  if (!data) return null;
  const ccy = data.currency;
  const hasLimit = num(data.credit_limit) > 0;
  const pct = data.utilisation_pct != null ? num(data.utilisation_pct) : null;
  const over = hasLimit && num(data.available) < 0;
  const overdue = num(data.overdue_total);

  return (
    <section className="page-card" style={{ marginBottom: '1rem' }}>
      <SectionBody>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
          <Stat label="Credit limit" value={hasLimit ? fmtMoney(data.credit_limit, ccy) : 'No limit set'} />
          <Stat label="Owed to us now" value={fmtMoney(data.exposure, ccy)}
                hint={overdue > 0 ? `${fmtMoney(overdue, ccy)} of it is overdue` : 'Nothing overdue'}
                tone={overdue > 0 ? '#b45309' : undefined} />
          <Stat label="Available credit" value={hasLimit ? fmtMoney(data.available, ccy) : '—'}
                hint={over ? 'Over the limit: new invoices need a credit override' : undefined}
                tone={over ? '#dc2626' : undefined} />
        </div>
        {hasLimit && pct != null && (
          <div style={{ marginTop: 14 }}>
            <div className="text-muted-soft" style={{ fontSize: '0.8125rem', marginBottom: 6 }}>
              {pct.toFixed(1)}% of the credit limit is used
            </div>
            <div style={{ height: 10, borderRadius: 5, background: 'var(--border-color)', overflow: 'hidden' }}
                 role="img" aria-label={`${pct.toFixed(1)} percent of the credit limit used`}>
              <div style={{ width: `${Math.min(pct, 100)}%`, height: '100%', background: meterColor(pct) }} />
            </div>
          </div>
        )}
      </SectionBody>
    </section>
  );
}

/* ------------------------------------------------------------------ overview */
function Overview({ c }) {
  return (
    <section className="page-card">
      <SectionHeader first icon="bi-info-circle" title="Customer Details" />
      <SectionBody>
        <KV items={[
          ['Tax registration', c.tax_registration || '—'],
          ['Contact', c.contact_person || '—'],
          ['Phone', c.phone || '—'],
          ['Email', c.email || '—'],
          ['Currency', c.currency || '—'],
          ['Payment terms', c.payment_terms || `${c.credit_period_days} days`],
        ]} />
        {c.address && (
          <p className="text-muted-soft" style={{ marginTop: '1rem', marginBottom: 0 }}>
            <i className="bi bi-geo-alt"></i> {c.address}
          </p>
        )}
      </SectionBody>
    </section>
  );
}

/* ------------------------------------------------------------------ credit tab: ageing + open invoices */
function CreditTab({ data }) {
  if (!data) return <section className="page-card"><EmptyState icon="bi-credit-card" title="Credit status unavailable" /></section>;

  const ccy = data.currency;
  const ageing = data.ageing || {};
  const total = num(data.exposure);
  const invoices = data.invoices || [];
  const late = invoices.filter((i) => i.days_overdue > 0).length;

  return (
    <>
      <section className="page-card">
        <SectionHeader first icon="bi-hourglass-split" title="Ageing" subtitle={`from each invoice's due date, in ${ccy}`} />
        <SectionBody>
          {total > 0 && (
            <div style={{ display: 'flex', height: 14, borderRadius: 7, overflow: 'hidden', background: 'var(--border-color)', marginBottom: 14 }}
                 role="img" aria-label="Share of the balance in each ageing bucket">
              {BUCKETS.map(([key, label], i) => num(ageing[key]) > 0 && (
                <div key={key} title={`${label}: ${fmtMoney(ageing[key], ccy)}`}
                     style={{ width: `${(num(ageing[key]) / total) * 100}%`, background: BUCKET_COLORS[i] }} />
              ))}
            </div>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 12 }}>
            {BUCKETS.map(([key, label], i) => (
              <div key={key} style={{ ...statBox, borderLeft: `4px solid ${BUCKET_COLORS[i]}` }}>
                <div className="text-muted-soft" style={{ fontSize: '0.8125rem' }}>{label}</div>
                <div style={{ fontWeight: 600 }}>{fmtMoney(ageing[key], ccy)}</div>
              </div>
            ))}
          </div>
          <p className="text-muted-soft mt-3 mb-0" style={{ fontSize: '0.8125rem' }}>
            The {data.credit_period_days ?? ''} payment terms do not make every invoice late after that period:
            each invoice is aged from its own due date.
          </p>
        </SectionBody>
      </section>

      <section className="page-card">
        <SectionHeader first icon="bi-receipt" title="Open invoices"
                       subtitle={`${invoices.length} unpaid${late ? `, ${late} overdue` : ''}`} />
        {!invoices.length ? (
          <EmptyState icon="bi-check-circle" title="No unpaid invoices" />
        ) : (
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr>
                    <th>Reference</th><th>Due</th><th>Status</th>
                    <th className="text-right">Outstanding</th>
                    <th className="text-right">In {ccy}</th>
                  </tr>
                </thead>
                <tbody>
                  {invoices.map((i) => (
                    <tr key={i.reference}>
                      <td className="cell-mono text-brand fw-600">{i.reference}</td>
                      <td>{i.due}</td>
                      <td>
                        {i.days_overdue > 0
                          ? <span className="status-pill status-pill--danger">{i.days_overdue} day{i.days_overdue !== 1 ? 's' : ''} late</span>
                          : <span className="status-pill status-pill--success">{i.days_overdue === 0 ? 'Due today' : `Due in ${-i.days_overdue} days`}</span>}
                      </td>
                      <td className="cell-num">{fmtMoney(i.outstanding, i.currency)}</td>
                      <td className="cell-num">{fmtMoney(i.outstanding_functional)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    </>
  );
}

/* ------------------------------------------------------------------ statement tab */
function StatementTab({ id, customer }) {
  const { notify } = useApp();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState('');

  useEffect(() => {
    setLoading(true);
    api.customers.statement(id).then(setData).catch(() => {}).finally(() => setLoading(false));
  }, [id]);

  const exportAs = async (fmt) => {
    setExporting(fmt);
    try { await api.customers.exportStatement(id, fmt); }
    catch (err) { notify(errorMessage(err), 'error'); }
    finally { setExporting(''); }
  };

  if (loading) return <section className="page-card"><TableSkeleton rows={6} columns={7} /></section>;
  if (!data) return <section className="page-card"><EmptyState icon="bi-file-text" title="Statement unavailable" /></section>;

  const rows = data.rows || [];
  const closing = Object.entries(data.closing || {});
  const totals = data.totals || {};

  return (
    <>
      {closing.length > 0 && (
        <section className="page-card">
          <SectionHeader first icon="bi-cash-stack" title="Account summary" subtitle="what this customer owes us">
            <button className="btn btn-sm btn-secondary" onClick={() => exportAs('pdf')} disabled={!!exporting}>
              <i className="bi bi-file-earmark-pdf"></i> {exporting === 'pdf' ? 'Preparing...' : 'PDF'}
            </button>
            <button className="btn btn-sm btn-secondary" onClick={() => exportAs('xlsx')} disabled={!!exporting} style={{ marginLeft: 8 }}>
              <i className="bi bi-file-earmark-excel"></i> {exporting === 'xlsx' ? 'Preparing...' : 'Excel'}
            </button>
          </SectionHeader>
          <SectionBody>
            <KV items={closing.flatMap(([ccy, bal]) => {
              const t = totals[ccy] || {};
              return [
                [`Total invoiced (${ccy})`, fmtMoney(t.debit, ccy)],
                [`Paid and credited (${ccy})`, fmtMoney(t.credit, ccy)],
                [`Balance owed (${ccy})`, fmtMoney(bal, ccy), Number(bal) > 0],
              ];
            })} />
          </SectionBody>
        </section>
      )}

      <section className="page-card">
        <SectionHeader first icon="bi-file-text" title={`Statement: ${customer.name}`}
                       subtitle={`${rows.length} transaction${rows.length !== 1 ? 's' : ''}`} />
        {!rows.length ? (
          <EmptyState icon="bi-file-text" title="No transactions" />
        ) : (
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr>
                    <th>Date</th><th>Type</th><th>Reference</th><th>Ccy</th>
                    <th className="text-right">Debit (customer owes)</th>
                    <th className="text-right">Credit (customer paid)</th>
                    <th className="text-right">Balance</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={i}>
                      <td>{r.date}</td>
                      <td><span className={`status-pill status-pill--${TYPE_TONE[r.type] || 'neutral'}`}>{r.type}</span></td>
                      <td className="cell-mono">{r.reference}</td>
                      <td>{r.currency}</td>
                      <td className="cell-num">{num(r.debit) ? fmtMoney(r.debit) : '—'}</td>
                      <td className="cell-num">{num(r.credit) ? fmtMoney(r.credit) : '—'}</td>
                      <td className="cell-num fw-600">{fmtMoney(r.balance)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    </>
  );
}

/* ------------------------------------------------------------------ contacts */
function ContactsTab({ customer, canEdit }) {
  const { notify } = useApp();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    try { setRows(await api.customerContacts.listAll({ customer: customer.id })); }
    catch { /* ignore */ }
    finally { setLoading(false); }
  }, [customer.id]);
  useEffect(() => { load(); }, [load]);

  const remove = async (c) => {
    if (!window.confirm(`Delete contact ${c.name}?`)) return;
    try { await api.customerContacts.remove(c.id); notify('Deleted.', 'success'); load(); }
    catch (err) { notify(errorMessage(err), 'error'); }
  };

  return (
    <>
      <section className="page-card">
        <SectionHeader first icon="bi-person-lines-fill" title="Contacts" subtitle={`${rows.length} contact${rows.length !== 1 ? 's' : ''}`}>
          {canEdit && (
            <button className="btn btn-sm btn-primary" onClick={() => setEditing({})}>
              <i className="bi bi-plus-lg"></i> Add contact
            </button>
          )}
        </SectionHeader>

        {loading ? (
          <TableSkeleton rows={3} columns={5} />
        ) : !rows.length ? (
          <EmptyState icon="bi-person-lines-fill" title="No contacts yet" text={canEdit ? "Click 'Add contact' to add the first one" : undefined} />
        ) : (
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr>
                    <th>Name</th><th>Position</th><th>Phone</th><th>Email</th>
                    <th className="text-center" style={{ width: '7rem' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id}>
                      <td className="cell-name">{r.name}</td>
                      <td>{r.position || '—'}</td>
                      <td>{r.phone || '—'}</td>
                      <td>{r.email || '—'}</td>
                      <td>
                        {canEdit && (
                          <div className="row-actions">
                            <button className="btn btn-icon" title="Edit" aria-label="Edit" onClick={() => setEditing(r)}>
                              <i className="bi bi-pencil"></i>
                            </button>
                            <button className="btn btn-icon" title="Delete" aria-label="Delete" onClick={() => remove(r)}>
                              <i className="bi bi-trash"></i>
                            </button>
                          </div>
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

      {editing && (
        <ContactModal
          customer={customer}
          row={editing}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); notify('Saved.', 'success'); load(); }}
        />
      )}
    </>
  );
}

function ContactModal({ customer, row, onClose, onSaved }) {
  const isNew = !row.id;
  const [form, setForm] = useState({ name: row.name || '', position: row.position || '', phone: row.phone || '', email: row.email || '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldErr, setFieldErr] = useState({});
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setError(''); setFieldErr({});
    try {
      isNew ? await api.customerContacts.create({ ...form, customer: customer.id })
            : await api.customerContacts.update(row.id, { ...form, customer: customer.id });
      onSaved();
    } catch (err) { setError(errorMessage(err)); setFieldErr(fieldErrors(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title={isNew ? 'New contact' : 'Edit contact'}
      subtitle={customer.name}
      icon="bi-person-lines-fill"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="contactForm" disabled={busy}>
            <i className="bi bi-save"></i>
            {busy ? 'Saving...' : 'Save'}
          </button>
        </>
      }
    >
      <form id="contactForm" onSubmit={submit}>
        <h6 className="modal-section-title"><i className="bi bi-card-text" aria-hidden="true"></i>Contact Details</h6>
        <div className="form-grid">
          <Field label="Name" required err={fieldErr.name}>
            <input className="form-control" value={form.name} onChange={set('name')} required />
          </Field>
          <Field label="Position"><input className="form-control" value={form.position} onChange={set('position')} /></Field>
          <Field label="Phone"><input className="form-control" value={form.phone} onChange={set('phone')} /></Field>
          <Field label="Email" err={fieldErr.email}>
            <input type="email" className="form-control" value={form.email} onChange={set('email')} />
          </Field>
        </div>
        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}

/* ------------------------------------------------------------------ set credit limit */
function SetCreditModal({ customer, onClose, onSaved }) {
  const [form, setForm] = useState({ limit: customer.credit_limit ?? '', reason: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setError('');
    try { await api.customers.setCreditLimit(customer.id, form.limit, form.reason); onSaved(); }
    catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title="Set credit limit"
      subtitle={customer.name}
      icon="bi-credit-card"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="creditForm" disabled={busy}>
            <i className="bi bi-save"></i>
            {busy ? 'Saving...' : 'Save'}
          </button>
        </>
      }
    >
      <form id="creditForm" onSubmit={submit}>
        <div className="form-grid">
          <Field label="New limit" required>
            <input type="number" step="0.01" min="0" className="form-control num" value={form.limit}
                   onChange={(e) => setForm({ ...form, limit: e.target.value })} required />
          </Field>
          <Field label="Reason" span>
            <textarea className="form-control" rows={2} value={form.reason}
                      onChange={(e) => setForm({ ...form, reason: e.target.value })} />
          </Field>
        </div>
        <p className="text-muted-soft mt-3" style={{ fontSize: '0.8125rem' }}>
          This creates an approved credit-limit history row. The limit is in the company currency.
        </p>
        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}