/**
 * Supplier detail.
 * - Header: overview + edit
 * - Tabs: Overview / Statement / Prices / Performance / Contacts
 *
 * Statement tab: Generate (period) · Send email · Export PDF · Export Excel · Print · Re-send (issued list)
 *
 * Endpoints:
 *   /suppliers/:id/statement/?date_from&date_to[&export=pdf|xlsx]
 *   /suppliers/:id/send-statement/
 *   /suppliers/:id/history/   (issued statements = audit rows with action SEND_STATEMENT)
 *   /suppliers/:id/price-history/, /suppliers/:id/performance/
 *   /supplier-contacts/ (crud)
 */
import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useAuth, useApp } from '../../context/AppContext';
import api, { errorMessage, fieldErrors } from '../../services/api';
import Modal from '../../components/Modal';
import Field from '../../components/Field';
import TableSkeleton from '../../components/TableSkeleton';
import { SectionHeader, SectionBody, KV, EmptyState } from '../../components/PageSection';
import { SupplierModal, supplierStatusPill } from './Suppliers';

const TABS = [
  { key: 'overview', label: 'Overview', icon: 'bi-info-circle' },
  { key: 'statement', label: 'Statement', icon: 'bi-file-text' },
  { key: 'prices', label: 'Prices', icon: 'bi-tag' },
  { key: 'performance', label: 'Performance', icon: 'bi-speedometer2' },
  { key: 'contacts', label: 'Contacts', icon: 'bi-person-lines-fill' },
];

const fmtMoney = (n, c = '') => {
  if (n == null || n === '') return '—';
  const x = Number(n);
  return Number.isNaN(x) ? String(n) : `${c ? `${c} ` : ''}${x.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

/** Statement balance = debits - credits, so a negative balance means we owe the supplier (Cr). */
const fmtBal = (n, c = '') => {
  if (n == null || n === '') return '—';
  const x = Number(n);
  if (Number.isNaN(x)) return String(n);
  return `${fmtMoney(Math.abs(x), c)} ${x < 0 ? 'Cr' : x > 0 ? 'Dr' : ''}`.trim();
};

const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));

const periodLabel = (from, to) => (from || to ? `${from || 'start'} to ${to || 'today'}` : 'All transactions');

/** Opens a clean printable statement in a new window. Returns false if the browser blocked the window. */
function printStatement(supplier, data, from, to) {
  const w = window.open('', '_blank', 'width=900,height=700');
  if (!w) return false;
  const rows = [
    ...Object.entries(data.opening || {}).map(([c, b]) =>
      `<tr><td></td><td colspan="2"><em>Balance brought forward</em></td><td>${esc(c)}</td><td></td><td></td><td class="n">${esc(fmtBal(b))}</td></tr>`),
    ...(data.rows || []).map((r) =>
      `<tr><td>${esc(r.date)}</td><td>${esc(r.type)}</td><td>${esc(r.reference)}</td><td>${esc(r.currency)}</td>
       <td class="n">${esc(fmtMoney(r.debit))}</td><td class="n">${esc(fmtMoney(r.credit))}</td><td class="n">${esc(fmtBal(r.balance))}</td></tr>`),
  ].join('');
  const closing = Object.entries(data.closing || {})
    .map(([c, b]) => `<tr><td colspan="6"><strong>Closing balance (${esc(c)})</strong></td><td class="n"><strong>${esc(fmtBal(b))}</strong></td></tr>`).join('');
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Statement ${esc(supplier.code)}</title>
    <style>
      body{font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#111;margin:24px}
      h1{font-size:18px;margin:0 0 4px} p{margin:2px 0;color:#444}
      table{width:100%;border-collapse:collapse;margin-top:16px}
      th{background:#0B1F3A;color:#fff;text-align:left;padding:6px;font-size:11px}
      td{padding:5px 6px;border-bottom:1px solid #ddd} .n{text-align:right;font-variant-numeric:tabular-nums}
      th.n{text-align:right}
    </style></head><body>
    <h1>Supplier Statement</h1>
    <p><strong>${esc(supplier.name)}</strong> (${esc(supplier.code)})</p>
    <p>${esc(supplier.email || '')} ${esc(supplier.phone || '')}</p>
    <p>Period: ${esc(periodLabel(from, to))}</p>
    <table><thead><tr><th>Date</th><th>Type</th><th>Reference</th><th>Ccy</th><th class="n">Debit</th><th class="n">Credit</th><th class="n">Balance</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="7">No transactions in this period.</td></tr>'}${closing}</tbody></table>
    </body></html>`);
  w.document.close();
  w.focus();
  setTimeout(() => w.print(), 250);
  return true;
}

export default function SupplierDetail() {
  const { id } = useParams();
  const { can } = useAuth();
  const { notify } = useApp();
  const [supplier, setSupplier] = useState(null);
  const [tab, setTab] = useState('overview');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try { setSupplier(await api.suppliers.get(id)); }
    catch (err) { setError(errorMessage(err)); }
    finally { setLoading(false); }
  }, [id]);

  useEffect(() => { load(); }, [load]);

  if (loading && !supplier) {
    return <div><section className="page-card"><TableSkeleton rows={6} columns={4} /></section></div>;
  }
  if (error && !supplier) {
    return (
      <div>
        <div className="alert alert-danger" role="alert">
          <span style={{ flex: 1 }}>{error}</span>
          <button type="button" className="btn btn-sm btn-outline-danger" onClick={load}>Try again</button>
        </div>
      </div>
    );
  }
  if (!supplier) return null;
  const s = supplier;

  return (
    <div>
      <div className="page-header">
        <div className="page-header__lead">
          <div className="page-header__text">
            <h1 className="page-title">
              {s.name}{' '}
              <span className={`status-pill ${supplierStatusPill(s.status)}`}>{s.status}</span>
            </h1>
            <p className="page-subtitle">
              {s.code} · {s.country} · {s.payment_terms_days} days · credit limit {fmtMoney(s.credit_limit, s.currency)}
            </p>
          </div>
        </div>
        <div className="page-header__actions">
          <Link to="/procurement/suppliers" className="btn btn-secondary">
            <i className="bi bi-arrow-left"></i>
            Suppliers
          </Link>
          {can('suppliers.edit') && (
            <button className="btn btn-primary" onClick={() => setEditing(true)}>
              <i className="bi bi-pencil"></i>
              Edit
            </button>
          )}
        </div>
      </div>

      <div className="tabs">
        {TABS.map((t) => (
          <button key={t.key} className={`tab ${tab === t.key ? 'active' : ''}`} onClick={() => setTab(t.key)}>
            <i className={`bi ${t.icon}`} aria-hidden="true"></i> {t.label}
          </button>
        ))}
      </div>

      {tab === 'overview' && <Overview s={s} />}
      {tab === 'statement' && <StatementTab supplier={s} canSend={can('suppliers.edit')} />}
      {tab === 'prices' && <PricesTab id={id} />}
      {tab === 'performance' && <PerformanceTab id={id} />}
      {tab === 'contacts' && <ContactsTab supplier={s} canEdit={can('suppliers.edit')} />}

      {editing && (
        <SupplierModal
          row={s}
          onClose={() => setEditing(false)}
          onSaved={() => { setEditing(false); notify('Saved.', 'success'); load(); }}
        />
      )}
    </div>
  );
}

function Overview({ s }) {
  return (
    <section className="page-card">
      <SectionHeader first icon="bi-info-circle" title="Supplier Details" />
      <SectionBody>
        <KV items={[
          ['Tax PIN', s.tax_pin || '—'],
          ['Registration', s.registration_number || '—'],
          ['Contact person', s.contact_person || '—'],
          ['Phone', s.phone || '—'],
          ['Email', s.email || '—'],
          ['Bank', s.bank_name || '—'],
          ['Bank account', s.bank_account || '—'],
          ['SWIFT', s.bank_swift || '—'],
        ]} />
        {s.address && (
          <p className="text-muted-soft" style={{ marginTop: '1rem', marginBottom: 0 }}>
            <i className="bi bi-geo-alt"></i> {s.address}
          </p>
        )}
      </SectionBody>
    </section>
  );
}

/* ------------------------------------------------------------------ statement */
function StatementTab({ supplier, canSend }) {
  const { notify } = useApp();
  const id = supplier.id;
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
      setData(await api.suppliers.statement(id, { date_from: f, date_to: t }));
      setShown({ from: f, to: t });
    } catch (e) { setError(errorMessage(e)); }
    finally { setLoading(false); }
  }, [id]);

  const loadIssued = useCallback(async () => {
    try {
      const log = await api.suppliers.history(id);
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
    try { await api.suppliers.exportStatement(id, { date_from: shown.from, date_to: shown.to }, fmt); }
    catch (e) { notify(errorMessage(e), 'error'); }
    finally { setBusy(''); }
  };

  const print = () => {
    if (!data || !printStatement(supplier, data, shown.from, shown.to)) {
      notify('Allow pop-ups for this site to print the statement.', 'error');
    }
  };

  const resend = async (a) => {
    const ch = a.changes || {};
    if (!window.confirm(`Re-send the statement (${periodLabel(ch.date_from, ch.date_to)}) to ${ch.to}?`)) return;
    setBusy(`resend:${a.id}`);
    try {
      await api.suppliers.sendStatement(id, { to: ch.to, date_from: ch.date_from || '', date_to: ch.date_to || '' });
      notify(`Statement re-sent to ${ch.to}.`, 'success');
      loadIssued();
    } catch (e) { notify(errorMessage(e), 'error'); }
    finally { setBusy(''); }
  };

  const rows = data?.rows || [];
  const opening = Object.entries(data?.opening || {});
  const closing = Object.entries(data?.closing || {});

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
          <section className="page-card">
            <SectionHeader first icon="bi-cash-stack" title="Balances" subtitle="Cr = we owe the supplier" />
            {!closing.length ? (
              <EmptyState icon="bi-cash-stack" title="No movements" />
            ) : (
              <SectionBody>
                <KV items={[
                  ...opening.map(([ccy, bal]) => [`Brought forward (${ccy})`, fmtBal(bal, ccy)]),
                  ...closing.map(([ccy, bal]) => [`Closing (${ccy})`, fmtBal(bal, ccy), Number(bal) < 0]),
                ]} />
              </SectionBody>
            )}
          </section>

          <section className="page-card">
            <SectionHeader first icon="bi-file-text" title="Statement" subtitle={`${rows.length} transaction${rows.length !== 1 ? 's' : ''}`} />
            {!rows.length ? (
              <EmptyState icon="bi-file-text" title="No transactions in this period" />
            ) : (
              <div className="table-wrap">
                <div className="table-responsive">
                  <table className="table table-hover mb-0">
                    <thead>
                      <tr>
                        <th>Date</th><th>Type</th><th>Reference</th><th>Ccy</th>
                        <th className="text-right">Debit</th>
                        <th className="text-right">Credit</th>
                        <th className="text-right">Balance</th>
                      </tr>
                    </thead>
                    <tbody>
                      {opening.map(([ccy, bal]) => (
                        <tr key={`o-${ccy}`}>
                          <td></td><td colSpan={2}><em>Balance brought forward</em></td><td>{ccy}</td>
                          <td></td><td></td><td className="cell-num">{fmtBal(bal)}</td>
                        </tr>
                      ))}
                      {rows.map((r, i) => (
                        <tr key={i}>
                          <td>{r.date}</td>
                          <td>{r.type}</td>
                          <td className="cell-mono">{r.reference}</td>
                          <td>{r.currency}</td>
                          <td className="cell-num">{fmtMoney(r.debit)}</td>
                          <td className="cell-num">{fmtMoney(r.credit)}</td>
                          <td className="cell-num">{fmtBal(r.balance)}</td>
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
          supplier={supplier}
          from={shown.from}
          to={shown.to}
          onClose={() => setEmailing(false)}
          onSent={(addr) => { setEmailing(false); notify(`Statement sent to ${addr}.`, 'success'); loadIssued(); }}
        />
      )}
    </>
  );
}

function EmailStatementModal({ supplier, from, to, onClose, onSent }) {
  const [email, setEmail] = useState(supplier.email || '');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      await api.suppliers.sendStatement(supplier.id, { to: email.trim(), date_from: from, date_to: to, message });
      onSent(email.trim());
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title="Email statement"
      subtitle={`${supplier.name} · ${periodLabel(from, to)}`}
      icon="bi-envelope"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="statementEmailForm" disabled={busy || !email.trim()}>
            <i className="bi bi-send"></i>
            {busy ? 'Sending...' : 'Send'}
          </button>
        </>
      }
    >
      <form id="statementEmailForm" onSubmit={submit}>
        <div className="form-grid">
          <Field label="Send to" required>
            <input type="email" className="form-control" value={email} onChange={(e) => setEmail(e.target.value)} required />
          </Field>
        </div>
        {!supplier.email && (
          <p className="text-muted-soft" style={{ marginTop: '.5rem' }}>
            This supplier has no registered email, so type a recipient above.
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

/* ------------------------------------------------------------------ prices / performance */
function PricesTab({ id }) {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    setLoading(true);
    api.suppliers.priceHistory(id).then(setRows).catch(() => {}).finally(() => setLoading(false));
  }, [id]);

  return (
    <section className="page-card">
      <SectionHeader first icon="bi-tag" title="Price History" subtitle={`${rows.length} record${rows.length !== 1 ? 's' : ''}`} />
      {loading ? (
        <TableSkeleton rows={5} columns={5} />
      ) : !rows.length ? (
        <EmptyState icon="bi-tag" title="No price records" />
      ) : (
        <div className="table-wrap">
          <div className="table-responsive">
            <table className="table table-hover mb-0">
              <thead>
                <tr><th>Date</th><th>Product</th><th className="text-right">Price</th><th>Ccy</th><th>Source</th></tr>
              </thead>
              <tbody>
                {rows.map((p, i) => (
                  <tr key={i}>
                    <td>{p.date}</td>
                    <td className="cell-name">{p.product}</td>
                    <td className="cell-num">{Number(p.price).toFixed(6)}</td>
                    <td>{p.currency}</td>
                    <td><span className="badge badge-neutral">{p.source}</span></td>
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

function PerformanceTab({ id }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    setLoading(true);
    api.suppliers.performance(id).then(setData).catch(() => {}).finally(() => setLoading(false));
  }, [id]);

  return (
    <section className="page-card">
      <SectionHeader first icon="bi-speedometer2" title="Performance" />
      {loading ? (
        <TableSkeleton rows={3} columns={3} />
      ) : !data ? (
        <EmptyState icon="bi-speedometer2" title="Performance data unavailable" />
      ) : (
        <SectionBody>
          <KV items={[
            ['Orders', data.orders ?? 0],
            ['Litres ordered', Number(data.litres_ordered || 0).toLocaleString()],
            ['Litres received', Number(data.litres_received || 0).toLocaleString()],
            ['Fill rate %', data.fill_rate_pct != null ? Number(data.fill_rate_pct).toFixed(2) : '—'],
            ['Invoice match exceptions', data.invoice_match_exceptions ?? 0],
          ]} />
        </SectionBody>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ contacts */
function ContactsTab({ supplier, canEdit }) {
  const { notify } = useApp();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    try { setRows(await api.supplierContacts.listAll({ supplier: supplier.id })); }
    catch { /* non-fatal */ }
    finally { setLoading(false); }
  }, [supplier.id]);
  useEffect(() => { load(); }, [load]);

  const remove = async (c) => {
    if (!window.confirm(`Delete contact ${c.name}?`)) return;
    try { await api.supplierContacts.remove(c.id); notify('Deleted.', 'success'); load(); }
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
                  {rows.map((c) => (
                    <tr key={c.id}>
                      <td className="cell-name">{c.name}</td>
                      <td>{c.position || '—'}</td>
                      <td>{c.phone || '—'}</td>
                      <td>{c.email || '—'}</td>
                      <td>
                        {canEdit && (
                          <div className="row-actions">
                            <button className="btn btn-icon" title="Edit" aria-label="Edit" onClick={() => setEditing(c)}>
                              <i className="bi bi-pencil"></i>
                            </button>
                            <button className="btn btn-icon" title="Delete" aria-label="Delete" onClick={() => remove(c)}>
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
          supplier={supplier}
          row={editing}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); notify('Saved.', 'success'); load(); }}
        />
      )}
    </>
  );
}

function ContactModal({ supplier, row, onClose, onSaved }) {
  const isNew = !row.id;
  const [form, setForm] = useState({
    name: row.name || '', position: row.position || '', phone: row.phone || '', email: row.email || '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldErr, setFieldErr] = useState({});
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setError(''); setFieldErr({});
    try {
      // The API uses a full PUT on edit, so `supplier` is required on both create and update.
      const payload = { ...form, supplier: supplier.id };
      if (isNew) await api.supplierContacts.create(payload);
      else await api.supplierContacts.update(row.id, payload);
      onSaved();
    } catch (err) { setError(errorMessage(err)); setFieldErr(fieldErrors(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title={isNew ? 'New contact' : 'Edit contact'}
      subtitle={supplier.name}
      icon="bi-person-lines-fill"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="supplierContactForm" disabled={busy}>
            <i className="bi bi-save"></i>
            {busy ? 'Saving...' : 'Save'}
          </button>
        </>
      }
    >
      <form id="supplierContactForm" onSubmit={submit}>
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