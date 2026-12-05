/**
 * Customer detail (customer account / receivables ledger).   src/pages/sales/CustomerDetail.jsx
 *   GET  /customers/:id/                 the customer
 *   GET  /customers/:id/credit-status/   limit, exposure, available, utilisation, ageing, open invoices
 *   GET  /customers/:id/statement/?date_from&date_to[&export=pdf|xlsx]
 *   POST /customers/:id/send-statement/
 *   GET  /customers/:id/history/         issued statements = audit rows with action SEND_STATEMENT
 *
 * - Header: name, status, credit limit + edit / set credit limit
 * - Credit summary always visible: limit, owed now, available, utilisation bar
 * - Tabs: Overview / Credit / Statement (generate, email, PDF, Excel, print, re-send) / Contacts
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

/** Statement balance = debits - credits: Dr = the customer owes us, Cr = we owe the customer (overpaid / advance). */
const fmtBal = (n, c = '') => {
  if (n == null || n === '') return '—';
  const x = Number(n);
  if (Number.isNaN(x)) return String(n);
  return `${fmtMoney(Math.abs(x), c)} ${x > 0 ? 'Dr' : x < 0 ? 'Cr' : ''}`.trim();
};

const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
const periodLabel = (from, to) => (from || to ? `${from || 'start'} to ${to || 'today'}` : 'All transactions');

/** Opens a clean printable statement in a new window. Returns false if the browser blocked the window. */
function printStatement(customer, data, from, to) {
  const w = window.open('', '_blank', 'width=900,height=700');
  if (!w) return false;
  const rows = [
    ...Object.entries(data.opening || {}).map(([c, b]) =>
      `<tr><td></td><td colspan="2"><em>Balance brought forward</em></td><td>${esc(c)}</td><td></td><td></td><td class="n">${esc(fmtBal(b))}</td></tr>`),
    ...(data.rows || []).map((r) =>
      `<tr><td>${esc(r.date)}</td><td>${esc(r.type)}</td><td>${esc(r.reference)}</td><td>${esc(r.currency)}</td>
       <td class="n">${esc(num(r.debit) ? fmtMoney(r.debit) : '')}</td><td class="n">${esc(num(r.credit) ? fmtMoney(r.credit) : '')}</td><td class="n">${esc(fmtBal(r.balance))}</td></tr>`),
  ].join('');
  const closing = Object.entries(data.closing || {})
    .map(([c, b]) => `<tr><td colspan="6"><strong>Balance owed (${esc(c)})</strong></td><td class="n"><strong>${esc(fmtBal(b))}</strong></td></tr>`).join('');
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Statement ${esc(customer.code)}</title>
    <style>
      body{font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#111;margin:24px}
      h1{font-size:18px;margin:0 0 4px} p{margin:2px 0;color:#444}
      table{width:100%;border-collapse:collapse;margin-top:16px}
      th{background:#0B1F3A;color:#fff;text-align:left;padding:6px;font-size:11px}
      td{padding:5px 6px;border-bottom:1px solid #ddd} .n{text-align:right;font-variant-numeric:tabular-nums}
      th.n{text-align:right}
    </style></head><body>
    <h1>Customer Statement</h1>
    <p><strong>${esc(customer.name)}</strong> (${esc(customer.code)})</p>
    <p>${esc(customer.email || '')} ${esc(customer.phone || '')}</p>
    <p>Period: ${esc(periodLabel(from, to))}</p>
    <table><thead><tr><th>Date</th><th>Type</th><th>Reference</th><th>Ccy</th><th class="n">Debit</th><th class="n">Credit</th><th class="n">Balance</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="7">No transactions in this period.</td></tr>'}${closing}</tbody></table>
    </body></html>`);
  w.document.close();
  w.focus();
  setTimeout(() => w.print(), 250);
  return true;
}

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
      {tab === 'statement' && <StatementTab customer={c} canSend={can('customers.edit')} />}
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
function StatementTab({ customer, canSend }) {
  const { notify } = useApp();
  const id = customer.id;
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [data, setData] = useState(null);
  const [shown, setShown] = useState({ from: '', to: '' });   // period of the statement on screen
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');                        // 'pdf' | 'xlsx' | 'resend:<id>'
  const [emailing, setEmailing] = useState(false);
  const [issued, setIssued] = useState([]);

  const generate = useCallback(async (f, t) => {
    setLoading(true); setError('');
    try {
      setData(await api.customers.statement(id, { date_from: f, date_to: t }));
      setShown({ from: f, to: t });
    } catch (e) { setError(errorMessage(e)); }
    finally { setLoading(false); }
  }, [id]);

  const loadIssued = useCallback(async () => {
    try {
      const log = await api.customers.history(id);
      setIssued((log.results || log).filter((a) => a.action === 'SEND_STATEMENT'));
    } catch { /* non-fatal */ }
  }, [id]);

  useEffect(() => { generate('', ''); loadIssued(); }, [generate, loadIssued]);

  const submitPeriod = (e) => {
    e.preventDefault();
    if (from && to && from > to) { notify('"From" date must be before "To" date.', 'error'); return; }
    generate(from, to);
  };

  const exportAs = async (fmt) => {
    setBusy(fmt);
    try { await api.customers.exportStatementPeriod(id, { date_from: shown.from, date_to: shown.to }, fmt); }
    catch (e) { notify(errorMessage(e), 'error'); }
    finally { setBusy(''); }
  };

  const print = () => {
    if (!data || !printStatement(customer, data, shown.from, shown.to)) {
      notify('Allow pop-ups for this site to print the statement.', 'error');
    }
  };

  const resend = async (a) => {
    const ch = a.changes || {};
    if (!window.confirm(`Re-send the statement (${periodLabel(ch.date_from, ch.date_to)}) to ${ch.to}?`)) return;
    setBusy(`resend:${a.id}`);
    try {
      await api.customers.sendStatement(id, { to: ch.to, date_from: ch.date_from || '', date_to: ch.date_to || '' });
      notify(`Statement re-sent to ${ch.to}.`, 'success');
      loadIssued();
    } catch (e) { notify(errorMessage(e), 'error'); }
    finally { setBusy(''); }
  };

  const rows = data?.rows || [];
  const opening = Object.entries(data?.opening || {});
  const closing = Object.entries(data?.closing || {});
  const totals = data?.totals || {};

  return (
    <>
      <section className="page-card">
        <SectionHeader first icon="bi-calendar-range" title="Generate Statement" subtitle={periodLabel(shown.from, shown.to)} />
        <SectionBody>
          <form onSubmit={submitPeriod} className="form-grid" style={{ alignItems: 'end' }}>
            <Field label="From">
              <input type="date" className="form-control" value={from} onChange={(e) => setFrom(e.target.value)} />
            </Field>
            <Field label="To">
              <input type="date" className="form-control" value={to} onChange={(e) => setTo(e.target.value)} />
            </Field>
            <div>
              <button className="btn btn-primary" type="submit" disabled={loading}>
                <i className="bi bi-arrow-repeat"></i> {loading ? 'Generating...' : 'Generate'}
              </button>
            </div>
          </form>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '.5rem', marginTop: '1rem' }}>
            {canSend && (
              <button className="btn btn-secondary" onClick={() => setEmailing(true)} disabled={!data}>
                <i className="bi bi-envelope"></i> Send email
              </button>
            )}
            <button className="btn btn-secondary" onClick={() => exportAs('pdf')} disabled={!data || busy === 'pdf'}>
              <i className="bi bi-file-earmark-pdf"></i> {busy === 'pdf' ? 'Preparing...' : 'Export PDF'}
            </button>
            <button className="btn btn-secondary" onClick={() => exportAs('xlsx')} disabled={!data || busy === 'xlsx'}>
              <i className="bi bi-file-earmark-excel"></i> {busy === 'xlsx' ? 'Preparing...' : 'Export Excel'}
            </button>
            <button className="btn btn-secondary" onClick={print} disabled={!data}>
              <i className="bi bi-printer"></i> Print
            </button>
          </div>
        </SectionBody>
      </section>

      {error && <div className="alert alert-danger" role="alert">{error}</div>}

      {loading && !data ? (
        <section className="page-card"><TableSkeleton rows={6} columns={7} /></section>
      ) : data && (
        <>
          {closing.length > 0 && (
            <section className="page-card">
              <SectionHeader first icon="bi-cash-stack" title="Account summary" subtitle="Dr = the customer owes us, Cr = we owe the customer" />
              <SectionBody>
                <KV items={[
                  ...opening.map(([ccy, bal]) => [`Brought forward (${ccy})`, fmtBal(bal, ccy)]),
                  ...closing.flatMap(([ccy, bal]) => {
                    const t = totals[ccy] || {};
                    return [
                      [`Invoiced in period (${ccy})`, fmtMoney(t.debit, ccy)],
                      [`Paid and credited in period (${ccy})`, fmtMoney(t.credit, ccy)],
                      [`Balance owed (${ccy})`, fmtBal(bal, ccy), Number(bal) > 0],
                    ];
                  }),
                ]} />
              </SectionBody>
            </section>
          )}

          <section className="page-card">
            <SectionHeader first icon="bi-file-text" title={`Statement: ${customer.name}`}
                           subtitle={`${rows.length} transaction${rows.length !== 1 ? 's' : ''}`} />
            {!rows.length && !opening.length ? (
              <EmptyState icon="bi-file-text" title="No transactions in this period" />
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
                      {opening.map(([ccy, bal]) => (
                        <tr key={`o-${ccy}`}>
                          <td></td><td colSpan={2}><em>Balance brought forward</em></td><td>{ccy}</td>
                          <td></td><td></td><td className="cell-num fw-600">{fmtBal(bal)}</td>
                        </tr>
                      ))}
                      {rows.map((r, i) => (
                        <tr key={i}>
                          <td>{r.date}</td>
                          <td><span className={`status-pill status-pill--${TYPE_TONE[r.type] || 'neutral'}`}>{r.type}</span></td>
                          <td className="cell-mono">{r.reference}</td>
                          <td>{r.currency}</td>
                          <td className="cell-num">{num(r.debit) ? fmtMoney(r.debit) : '—'}</td>
                          <td className="cell-num">{num(r.credit) ? fmtMoney(r.credit) : '—'}</td>
                          <td className="cell-num fw-600">{fmtBal(r.balance)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>
        </>
      )}

      <section className="page-card">
        <SectionHeader first icon="bi-send-check" title="Issued Statements" subtitle={`${issued.length} sent`} />
        {!issued.length ? (
          <EmptyState icon="bi-send-check" title="No statements emailed yet" />
        ) : (
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr>
                    <th>Sent</th><th>Period</th><th>Sent to</th><th>By</th>
                    <th className="text-center" style={{ width: '9rem' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {issued.map((a) => {
                    const ch = a.changes || {};
                    return (
                      <tr key={a.id}>
                        <td>{a.created_at ? new Date(a.created_at).toLocaleString() : '—'}</td>
                        <td>{periodLabel(ch.date_from, ch.date_to)}</td>
                        <td>{ch.to || '—'}</td>
                        <td>{a.user_label || '—'}</td>
                        <td>
                          {canSend && (
                            <div className="row-actions">
                              <button className="btn btn-sm btn-secondary" onClick={() => resend(a)}
                                disabled={busy === `resend:${a.id}`}>
                                <i className="bi bi-envelope-arrow-up"></i> {busy === `resend:${a.id}` ? 'Sending...' : 'Re-send'}
                              </button>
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
      </section>

      {emailing && (
        <EmailStatementModal
          customer={customer}
          from={shown.from}
          to={shown.to}
          onClose={() => setEmailing(false)}
          onSent={(addr) => { setEmailing(false); notify(`Statement sent to ${addr}.`, 'success'); loadIssued(); }}
        />
      )}
    </>
  );
}

function EmailStatementModal({ customer, from, to, onClose, onSent }) {
  const [email, setEmail] = useState(customer.email || '');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      await api.customers.sendStatement(customer.id, { to: email.trim(), date_from: from, date_to: to, message });
      onSent(email.trim());
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title="Email statement"
      subtitle={`${customer.name} · ${periodLabel(from, to)}`}
      icon="bi-envelope"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="customerStatementEmailForm" disabled={busy || !email.trim()}>
            <i className="bi bi-send"></i>
            {busy ? 'Sending...' : 'Send'}
          </button>
        </>
      }
    >
      <form id="customerStatementEmailForm" onSubmit={submit}>
        <div className="form-grid">
          <Field label="Send to" required>
            <input type="email" className="form-control" value={email} onChange={(e) => setEmail(e.target.value)} required />
          </Field>
        </div>
        {!customer.email && (
          <p className="text-muted-soft" style={{ marginTop: '.5rem' }}>
            This customer has no registered email, so type a recipient above.
          </p>
        )}
        <Field label="Message (optional)">
          <textarea className="form-control" rows={4} value={message} onChange={(e) => setMessage(e.target.value)}
            placeholder="Leave blank to use the standard message. The statement is attached as a PDF." />
        </Field>
        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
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