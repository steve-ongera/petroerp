/**
 * General ledger journals.
 * - GET /journals/          read-only posted journals (with lines)
 * - POST /journals/manual/  { company, date, description, currency?, exchange_rate?,
 *                             lines: [{account, debit, credit, narration?, party_type?, party_id?}] }
 * - POST /journals/:id/reverse/ { reason?, date? }
 *
 * Posted journals are immutable · corrections are reversing entries.
 * Paging is server-side (50 per page).
 */
import { useCallback, useEffect, useState } from 'react';
import { useApp } from '../../context/AppContext';
import { useAccess } from '../../utils/access';
import api, { errorMessage } from '../../services/api';
import Modal from '../../components/Modal';
import Field from '../../components/Field';
import ServerPager from '../../components/ServerPager';
import TableSkeleton from '../../components/TableSkeleton';

const PAGE_SIZE = 50;
const todayISO = () => new Date().toISOString().slice(0, 10);
const fmtMoney = (n) => {
  if (n == null || n === '') return '—';
  const x = Number(n);
  return Number.isNaN(x) ? String(n) : x.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
const pill = (s) => `status-pill ${s === 'POSTED' ? 'status-pill--success' : 'status-pill--neutral'}`;

const PARTY_TYPES = [
  ['', 'None'],
  ['CUSTOMER', 'Customer'],
  ['SUPPLIER', 'Supplier'],
  ['TRANSPORTER', 'Transporter'],
];
const blankLine = () => ({ account: '', debit: '', credit: '', narration: '', party_type: '', party_id: '' });

export default function Journals() {
  const { can } = useAccess();
  const { companyParams, activeCompanyObj, notify } = useApp();
  const [rows, setRows] = useState([]);
  const [count, setCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [detail, setDetail] = useState(null);
  const [manual, setManual] = useState(false);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const res = await api.journals.list({
        ...companyParams(), ordering: '-date', page,
        ...(search ? { search } : {}),
        ...(status ? { status } : {}),
        ...(from ? { date_from: from } : {}),
        ...(to ? { date_to: to } : {}),
      });
      const items = res?.results || res || [];
      setRows(items);
      setCount(res?.count ?? items.length);
    } catch (err) { setError(errorMessage(err)); }
    finally { setLoading(false); }
  }, [companyParams, page, search, status, from, to]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { setPage(1); }, [search, status, from, to]);

  const hasActiveFilters = !!(search || status || from || to);
  const clearFilters = () => { setSearch(''); setStatus(''); setFrom(''); setTo(''); };

  return (
    <div>
      {/* ---------- Page header ---------- */}
      <div className="page-header">
        <div className="page-header__lead">
          <div className="page-header__text">
            <h1 className="page-title">Journals</h1>
            <p className="page-subtitle">
              Posted general-ledger entries{activeCompanyObj ? ` · ${activeCompanyObj.name}` : ''}
            </p>
          </div>
        </div>
        <div className="page-header__actions">
          {can('finance.post') && (
            <button className="btn btn-primary" onClick={() => setManual(true)}>
              <i className="bi bi-plus-lg"></i>
              Manual journal
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="alert alert-danger" role="alert">
          <span style={{ flex: 1 }}>{error}</span>
          <button type="button" className="btn btn-sm btn-outline-danger" onClick={load}>Try again</button>
        </div>
      )}

      <section className="page-card">
        <div className="search-bar">
          <div className="search-bar__field">
            <i className="bi bi-search" aria-hidden="true"></i>
            <input
              type="text"
              className="form-control"
              placeholder="Search reference or description..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Search journals"
            />
            {search && (
              <button type="button" className="search-bar__clear" onClick={() => setSearch('')} aria-label="Clear search">
                <i className="bi bi-x-lg"></i>
              </button>
            )}
          </div>
          <select className="form-select" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
            <option value="">All statuses</option>
            <option value="POSTED">Posted</option>
            <option value="REVERSED">Reversed</option>
          </select>
          <input type="date" className="form-control" style={{ maxWidth: 170 }} value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From date" />
          <input type="date" className="form-control" style={{ maxWidth: 170 }} value={to} onChange={(e) => setTo(e.target.value)} aria-label="To date" />
          {hasActiveFilters && (
            <button className="btn btn-secondary" onClick={clearFilters}>
              <i className="bi bi-x-lg"></i> Clear
            </button>
          )}
        </div>

        {hasActiveFilters && (
          <div className="chip-row">
            {search && <span className="filter-chip">Search: "{search}"<button onClick={() => setSearch('')}><i className="bi bi-x"></i></button></span>}
            {status && <span className="filter-chip">Status: {status}<button onClick={() => setStatus('')}><i className="bi bi-x"></i></button></span>}
            {from && <span className="filter-chip">From: {from}<button onClick={() => setFrom('')}><i className="bi bi-x"></i></button></span>}
            {to && <span className="filter-chip">To: {to}<button onClick={() => setTo('')}><i className="bi bi-x"></i></button></span>}
          </div>
        )}

        <div className="table-wrap__header" style={{ borderTop: '1px solid var(--border-color)' }}>
          <span className="panel-title">
            <i className="bi bi-list-ul text-brand"></i>
            Journal Entries
          </span>
          <span className="chart-card__subtitle">{count} entr{count === 1 ? 'y' : 'ies'}</span>
        </div>

        {loading ? (
          <TableSkeleton rows={10} columns={8} />
        ) : rows.length === 0 ? (
          <div className="empty-state">
            <i className="bi bi-journal-x"></i>
            <h6>No journals found</h6>
            <p className="text-muted-soft">Try adjusting your search or filters</p>
          </div>
        ) : (
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr>
                    <th>Reference</th>
                    <th>Date</th>
                    <th>Description</th>
                    <th>Source</th>
                    <th className="text-right">Debit</th>
                    <th className="text-right">Credit</th>
                    <th>Status</th>
                    <th className="text-center" style={{ width: '5rem' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((j) => (
                    <tr key={j.id} style={{ cursor: 'pointer' }} onClick={() => setDetail(j)}>
                      <td className="cell-mono text-brand fw-600">{j.reference}</td>
                      <td>{j.date}</td>
                      <td className="cell-name" style={{ maxWidth: 300, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{j.description}</td>
                      <td>{j.source_type || 'Manual'}</td>
                      <td className="cell-num">{fmtMoney(j.total_debit)}</td>
                      <td className="cell-num">{fmtMoney(j.total_credit)}</td>
                      <td><span className={pill(j.status)}>{j.status}</span></td>
                      <td onClick={(e) => e.stopPropagation()}>
                        <div className="row-actions">
                          <button className="btn btn-icon" title="View" aria-label="View" onClick={() => setDetail(j)}>
                            <i className="bi bi-eye"></i>
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {!loading && <ServerPager page={page} count={count} onChange={setPage} size={PAGE_SIZE} label="entries" />}
      </section>

      {detail && (
        <JournalDetail
          journal={detail}
          canReverse={can('finance.post')}
          onClose={() => setDetail(null)}
          onReversed={() => { setDetail(null); notify('Reversed.', 'success'); load(); }}
        />
      )}
      {manual && (
        <ManualJournalModal
          companyParams={companyParams}
          onClose={() => setManual(false)}
          onSaved={() => { setManual(false); notify('Journal posted.', 'success'); load(); }}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ journal detail */
function JournalDetail({ journal, canReverse, onClose, onReversed }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lines = journal.lines || [];
  const reversible = journal.status === 'POSTED' && canReverse;
  const ccy = lines.find((l) => l.currency)?.currency;

  const reverse = async () => {
    if (!window.confirm(`Reverse ${journal.reference}? This posts a mirror journal.`)) return;
    setBusy(true); setError('');
    try { await api.journals.reverse(journal.id, { reason }); onReversed(); }
    catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title={journal.reference}
      subtitle={journal.description}
      icon="bi-journal-text"
      size="xl"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Close</button>
          {reversible && (
            <button className="btn btn-outline-danger" onClick={reverse} disabled={busy}>
              <i className="bi bi-arrow-counterclockwise"></i>
              {busy ? 'Reversing...' : 'Post reversal'}
            </button>
          )}
        </>
      }
    >
      <h6 className="modal-section-title"><i className="bi bi-info-circle" aria-hidden="true"></i>Journal</h6>
      <div className="kv">
        <div className="kv__item"><div className="kv__label">Date</div><div className="kv__value">{journal.date}</div></div>
        <div className="kv__item"><div className="kv__label">Period</div><div className="kv__value">{journal.period_label || journal.period}</div></div>
        <div className="kv__item"><div className="kv__label">Source</div><div className="kv__value">{journal.source_type || 'Manual'}</div></div>
        <div className="kv__item"><div className="kv__label">Entered in</div><div className="kv__value">{ccy || '—'}</div></div>
        <div className="kv__item"><div className="kv__label">Posted by</div><div className="kv__value">{journal.posted_by_label || '—'}</div></div>
        <div className="kv__item"><div className="kv__label">Status</div><div className="kv__value"><span className={pill(journal.status)}>{journal.status}</span></div></div>
      </div>

      <h6 className="modal-section-title"><i className="bi bi-list-ol" aria-hidden="true"></i>Lines</h6>
      <div className="table-wrap">
        <div className="table-responsive">
          <table className="table mb-0">
            <thead>
              <tr><th>Account</th><th>Party</th><th>Narration</th><th className="text-right">Debit</th><th className="text-right">Credit</th></tr>
            </thead>
            <tbody>
              {lines.map((l) => (
                <tr key={l.id}>
                  <td className="cell-mono text-brand fw-600">{l.account_label || l.account}</td>
                  <td>{l.party_name ? `${l.party_name} (${l.party_type.toLowerCase()})` : '—'}</td>
                  <td>{l.narration || '—'}</td>
                  <td className="cell-num">{fmtMoney(l.debit)}</td>
                  <td className="cell-num">{fmtMoney(l.credit)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th colSpan={3}>Totals (entity currency)</th>
                <th className="text-right">{fmtMoney(journal.total_debit)}</th>
                <th className="text-right">{fmtMoney(journal.total_credit)}</th>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>

      {reversible && (
        <>
          <h6 className="modal-section-title"><i className="bi bi-arrow-counterclockwise" aria-hidden="true"></i>Reversal</h6>
          <Field label="Reason">
            <input className="form-control" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. wrong account" />
          </Field>
        </>
      )}
      {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
    </Modal>
  );
}

/* ------------------------------------------------------------------ manual journal */
function ManualJournalModal({ companyParams, onClose, onSaved }) {
  const { activeCompanyObj } = useApp();
  const entityCcy = activeCompanyObj?.currency || activeCompanyObj?.functional_currency || 'USD';
  const [form, setForm] = useState({ date: todayISO(), description: '', currency: entityCcy, exchange_rate: '' });
  const [lines, setLines] = useState([blankLine(), blankLine()]);
  const [accounts, setAccounts] = useState([]);
  const [currencies, setCurrencies] = useState([]);
  const [parties, setParties] = useState({ CUSTOMER: [], SUPPLIER: [], TRANSPORTER: [] });
  const [tpl, setTpl] = useState(null);          // { key, note, amount }
  const [tplMenu, setTplMenu] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const cp = companyParams();
    api.accounts.listAll({ ...cp, is_postable: true }).then(setAccounts).catch(() => {});
    api.currencies.listAll().then(setCurrencies).catch(() => {});
    Promise.all([api.customers.listAll(cp), api.suppliers.listAll(cp), api.transporters.listAll(cp)])
      .then(([CUSTOMER, SUPPLIER, TRANSPORTER]) => setParties({ CUSTOMER, SUPPLIER, TRANSPORTER }))
      .catch(() => {});
  }, [companyParams]);

  const setLine = (i, patch) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const addLine = () => setLines((ls) => [...ls, blankLine()]);
  const removeLine = (i) => setLines((ls) => ls.filter((_, j) => j !== i));

  // choosing a receivable / payable account suggests the matching party type
  const pickAccount = (i, id) => {
    const a = accounts.find((x) => String(x.id) === String(id));
    const patch = { account: id };
    if (a?.subtype === 'AR') Object.assign(patch, { party_type: 'CUSTOMER', party_id: '' });
    else if (a?.subtype === 'AP') Object.assign(patch, { party_type: 'SUPPLIER', party_id: '' });
    setLine(i, patch);
  };

  const find = (test) => accounts.find(test)?.id || '';
  const isAR = (a) => a.subtype === 'AR' || /receivable/i.test(a.name);
  const isAP = (a) => a.subtype === 'AP' || (/payable/i.test(a.name) && !/loan/i.test(a.name));
  const isLoan = (a) => /loan|borrow/i.test(a.name);
  const isBank = (a) => ['BANK', 'MPESA'].includes(a.subtype) || /bank/i.test(a.name);

  // the three Dalmar situations. Debit is on the first line, credit on the second.
  const TEMPLATES = {
    on_behalf: {
      label: 'Customer paid supplier directly',
      note: "Customer paid the supplier on Dalmar's behalf: the supplier debt and the customer debt both fall. No Dalmar bank movement.",
      description: 'Customer payment made directly to supplier',
      dr: { account: find(isAP), party_type: 'SUPPLIER', narration: 'Payment received from customer' },
      cr: { account: find(isAR), party_type: 'CUSTOMER', narration: 'Payment made on behalf of supplier' },
    },
    bank_loan: {
      label: 'Bank paid supplier (loan)',
      note: 'The bank paid the supplier: Dalmar no longer owes the supplier, it now owes the bank. Repay later with Dr Loan / Cr Bank.',
      description: 'Bank financed supplier purchase',
      dr: { account: find(isAP), party_type: 'SUPPLIER', narration: 'Supplier paid by bank' },
      cr: { account: find(isLoan), party_type: '', narration: 'Bank loan payable' },
    },
    receipt: {
      label: "Customer paid Dalmar's bank",
      note: "Customer paid into Dalmar's bank account: cash goes up, the customer owes less.",
      description: 'Customer payment received in bank',
      dr: { account: find(isBank), party_type: '', narration: 'Payment received' },
      cr: { account: find(isAR), party_type: 'CUSTOMER', narration: 'Customer payment' },
    },
  };

  const applyTemplate = (key) => {
    const t = TEMPLATES[key];
    setTplMenu(false);
    setTpl({ key, note: t.note, amount: '' });
    setForm((f) => ({ ...f, description: t.description }));
    setLines([{ ...blankLine(), ...t.dr }, { ...blankLine(), ...t.cr }]);
  };
  const setTplAmount = (v) => {
    setTpl((t) => ({ ...t, amount: v }));
    setLines((ls) => ls.map((l, i) => (i === 0 ? { ...l, debit: v, credit: '' } : i === 1 ? { ...l, credit: v, debit: '' } : l)));
  };

  const totalD = lines.reduce((s, l) => s + Number(l.debit || 0), 0);
  const totalC = lines.reduce((s, l) => s + Number(l.credit || 0), 0);
  const balanced = totalD > 0 && Math.abs(totalD - totalC) < 0.005;
  const filled = lines.filter((l) => l.account && (l.debit || l.credit));
  const missingParty = filled.some((l) => l.party_type && !l.party_id);
  const foreign = form.currency && form.currency !== entityCcy;
  const ccy = form.currency || entityCcy;

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      await api.journals.manual({
        date: form.date,
        description: form.description,
        company: companyParams().company,
        currency: form.currency || undefined,
        ...(foreign && form.exchange_rate ? { exchange_rate: form.exchange_rate } : {}),
        lines: filled.map((l) => ({
          account: l.account, debit: l.debit || 0, credit: l.credit || 0, narration: l.narration || '',
          ...(l.party_type && l.party_id ? { party_type: l.party_type, party_id: l.party_id } : {}),
        })),
      });
      onSaved();
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title="Manual journal"
      subtitle="Debits must equal credits"
      icon="bi-journal-plus"
      size="xl"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="manualJournalForm" disabled={busy || !balanced || missingParty}>
            <i className="bi bi-send"></i>
            {busy ? 'Posting...' : 'Post journal'}
          </button>
        </>
      }
    >
      <form id="manualJournalForm" onSubmit={submit}>
        <div className="form-grid">
          <Field label="Date" required>
            <input type="date" className="form-control" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} required />
          </Field>
          <Field label="Currency" required>
            <select className="form-select" value={form.currency} onChange={(e) => setForm({ ...form, currency: e.target.value })}>
              {(currencies.length ? currencies : [{ code: entityCcy }]).map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}
            </select>
          </Field>
          {foreign && (
            <Field label={`Rate (1 ${form.currency} = ? ${entityCcy})`}>
              <input type="number" step="0.00000001" min="0" className="form-control num" value={form.exchange_rate}
                     onChange={(e) => setForm({ ...form, exchange_rate: e.target.value })} placeholder="blank = stored rate" />
            </Field>
          )}
          <Field label="Description / Narration" required span>
            <input className="form-control" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} required />
          </Field>
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', margin: '16px 0 8px' }}>
          <h6 className="modal-section-title" style={{ margin: 0 }}><i className="bi bi-list-ol" aria-hidden="true"></i>Lines</h6>
          <div style={{ display: 'flex', gap: 8, position: 'relative' }}>
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => setTplMenu((v) => !v)}>
              <i className="bi bi-file-earmark-text"></i> Templates
            </button>
            {tplMenu && (
              <div className="page-card" style={{ position: 'absolute', right: 70, top: '110%', zIndex: 10, minWidth: 260, padding: 6 }}>
                {Object.entries(TEMPLATES).map(([k, t]) => (
                  <button key={k} type="button" className="btn btn-sm btn-secondary"
                          style={{ display: 'block', width: '100%', textAlign: 'left', marginBottom: 4 }}
                          onClick={() => applyTemplate(k)}>{t.label}</button>
                ))}
              </div>
            )}
            <button type="button" className="btn btn-sm btn-secondary" onClick={addLine}>
              <i className="bi bi-plus-lg"></i> Add line
            </button>
          </div>
        </div>

        {tpl && (
          <div className="alert alert-info" role="status" style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ flex: 1 }}>{tpl.note}</span>
            <input type="number" step="0.01" min="0" className="form-control num" style={{ maxWidth: 170 }}
                   placeholder={`Amount (${ccy})`} value={tpl.amount} onChange={(e) => setTplAmount(e.target.value)} aria-label="Amount" />
          </div>
        )}

        <div className="table-wrap">
          <div className="table-responsive">
            <table className="table mb-0">
              <thead>
                <tr>
                  <th style={{ minWidth: 200 }}>Account</th>
                  <th>Narration</th>
                  <th className="text-right" style={{ width: 130 }}>Debit ({ccy})</th>
                  <th className="text-right" style={{ width: 130 }}>Credit ({ccy})</th>
                  <th style={{ width: 130 }}>Party type</th>
                  <th style={{ minWidth: 170 }}>Party name</th>
                  <th style={{ width: '3rem' }}></th>
                </tr>
              </thead>
              <tbody>
                {lines.map((l, i) => (
                  <tr key={i}>
                    <td>
                      <select className="form-select" value={l.account} onChange={(e) => pickAccount(i, e.target.value)}>
                        <option value="">—</option>
                        {accounts.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}
                      </select>
                    </td>
                    <td><input className="form-control" value={l.narration} onChange={(e) => setLine(i, { narration: e.target.value })} /></td>
                    <td>
                      <input type="number" step="0.01" className="form-control num" value={l.debit}
                             onChange={(e) => setLine(i, { debit: e.target.value, credit: e.target.value ? '' : l.credit })} />
                    </td>
                    <td>
                      <input type="number" step="0.01" className="form-control num" value={l.credit}
                             onChange={(e) => setLine(i, { credit: e.target.value, debit: e.target.value ? '' : l.debit })} />
                    </td>
                    <td>
                      <select className="form-select" value={l.party_type} onChange={(e) => setLine(i, { party_type: e.target.value, party_id: '' })}>
                        {PARTY_TYPES.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
                      </select>
                    </td>
                    <td>
                      <select className="form-select" value={l.party_id} disabled={!l.party_type}
                              onChange={(e) => setLine(i, { party_id: e.target.value })}>
                        <option value="">{l.party_type ? 'Select…' : '—'}</option>
                        {(parties[l.party_type] || []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                      </select>
                    </td>
                    <td>
                      {lines.length > 2 && (
                        <button type="button" className="btn btn-icon" aria-label="Remove line" onClick={() => removeLine(i)}>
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

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginTop: 14 }}>
          <div style={{ padding: '10px 14px', border: '1px solid var(--border-color)', borderRadius: 8 }}>
            <div className="text-muted-soft" style={{ fontSize: '0.8125rem' }}>Total debits ({ccy})</div>
            <div style={{ fontSize: '1.25rem', fontWeight: 600 }}>{fmtMoney(totalD)}</div>
          </div>
          <div style={{ padding: '10px 14px', border: '1px solid var(--border-color)', borderRadius: 8 }}>
            <div className="text-muted-soft" style={{ fontSize: '0.8125rem' }}>Total credits ({ccy})</div>
            <div style={{ fontSize: '1.25rem', fontWeight: 600 }}>{fmtMoney(totalC)}</div>
          </div>
          <div className={`alert ${balanced ? 'alert-success' : 'alert-warning'}`} role="status"
               style={{ margin: 0, display: 'flex', alignItems: 'center' }}>
            {balanced ? 'Balanced' : `Difference ${fmtMoney(totalD - totalC)}: debits and credits must match`}
          </div>
        </div>
        {missingParty && <div className="alert alert-warning mt-3" role="alert">Choose the party name on every line that has a party type.</div>}
        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}