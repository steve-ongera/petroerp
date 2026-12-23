/**
 * Payments & receipts.
 * - CRUD /payments/ (PaymentSerializer with allocations)
 * - POST /payments/:id/submit/            (outgoing only; needs approval)
 * - POST /payments/:id/approve/           { comment }      (needs approvals.decide)
 * - POST /payments/:id/post/              { allocations:[{sales_invoice|purchase_invoice|transporter_invoice|expense, amount}] }
 * - POST /payments/:id/apply-advance/     allocate an existing unallocated advance
 * - POST /payments/:id/reverse/           { reason }
 * - GET  /payments/:id/suggest-matches/   M-Pesa/bank receipt -> likely invoices
 *
 * Segregation of duties is enforced server-side for ordinary users: approver != submitter, executor != approver.
 * The Group Administrator / superuser may submit, approve and execute a payment alone.
 *
 * "To do" (header): money to receive, documents to pay and payments not finished. Picking a line fills everything in.
 * The same links are used by the trip journey:
 *   ?receive=<sales invoice>  ?invoice=<purchase invoice>  ?haul=<haulier invoice>  ?expense=<credit expense>
 *   ?open=<payment>  (continue an unfinished one)
 * A payment has no invoice field: the document reference is kept in the narration, and Post / Execute uses it to
 * pre-select the document. A receipt created from an invoice goes straight on to Post.
 *
 * Paying for a shipment: "New payment", then pick the shipment. api.shipments.payables() returns what is
 * owed and api.shipments.createPayments() creates one payment per ticked line (with who is paid).
 * Paging is server-side (25 per page).
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useApp } from '../../context/AppContext';
import { useAccess } from '../../utils/access';
import api, { errorMessage, fieldErrors } from '../../services/api';
import Modal from '../../components/Modal';
import Field from '../../components/Field';
import ServerPager from '../../components/ServerPager';
import TableSkeleton from '../../components/TableSkeleton';
import { buildRemaining, RemainingList } from '../../components/TripJourney';

const DIRECTIONS = ['RECEIPT', 'PAYMENT'];
const PARTY_TYPES = ['CUSTOMER', 'SUPPLIER', 'TRANSPORTER', 'OTHER'];
const METHODS = ['BANK', 'CASH', 'MPESA'];
const PURPOSES = ['INVOICE', 'ADVANCE', 'BANK_CHARGE', 'OTHER'];
const STATUSES = ['DRAFT', 'AWAITING_APPROVAL', 'APPROVED', 'POSTED', 'REVERSED', 'REJECTED'];
const PAGE_SIZE = 25;
const OPEN_INVOICE = ['POSTED', 'PART_PAID'];
const PENDING_PAYMENT = ['DRAFT', 'AWAITING_APPROVAL', 'APPROVED'];
const TODO_INVOICE = ['DRAFT', 'POSTED', 'PART_PAID'];      // what the "To do" list shows
const HAULIER_LIVE = ['POSTED', 'PART_PAID', 'PAID'];       // PAID ones still own the hire expense

/**
 * Ask the server only for the statuses we need, all at once, instead of downloading every record
 * of a company and filtering in the browser (that was what made the Execute window take a minute).
 */
const listBy = (resource, statuses, params = {}) => Promise.all(
  statuses.map((s) => resource.listAll({ ...params, status: s })),
).then((parts) => parts.flat());
const listCreditExpenses = (params = {}) => api.expenses.listAll({ ...params, status: 'POSTED', payment_method: 'CREDIT' });
// bank account type -> payment method
const METHOD_FOR = { BANK: 'BANK', CASH: 'CASH', PETTY: 'CASH', MPESA: 'MPESA' };

const PILL = {
  DRAFT: 'status-pill--neutral',
  AWAITING_APPROVAL: 'status-pill--warning',
  APPROVED: 'status-pill--success',
  POSTED: 'status-pill--success',
  REVERSED: 'status-pill--neutral',
  REJECTED: 'status-pill--danger',
};
const pill = (s) => `status-pill ${PILL[s] || 'status-pill--neutral'}`;

const fmtMoney = (n, c = '') => {
  if (n == null || n === '') return '—';
  const x = Number(n);
  return Number.isNaN(x) ? String(n) : `${c ? `${c} ` : ''}${x.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const fmtTime = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');

/** True when the narration names this invoice reference (whole reference only). */
const mentions = (text, ref) => !!ref && String(text || '').split(/[^A-Za-z0-9-]+/).includes(ref);
const isOpen = (i) => OPEN_INVOICE.includes(i.status) && Number(i.outstanding) > 0;
const money2 = (n) => Number(n || 0).toFixed(2);

// what a payment can be made against (the query parameter has the same name as `param`)
const DOC_KINDS = {
  sales: { param: 'receive', direction: 'RECEIPT', label: 'Sales invoices (receive money)', resource: 'salesInvoices' },
  purchase: { param: 'invoice', direction: 'PAYMENT', label: 'Supplier invoices', resource: 'purchaseInvoices' },
  haulier: { param: 'haul', direction: 'PAYMENT', label: 'Haulier invoices', resource: 'transporterInvoices' },
  expense: { param: 'expense', direction: 'PAYMENT', label: 'Expenses bought on credit', resource: 'expenses' },
};

/** One shape for every kind of document. */
function toDoc(kind, r) {
  const doc = {
    key: `${kind}:${r.id}`, kind, id: r.id, ref: r.reference, company: r.company, currency: r.currency,
    status: r.status, outstanding: r.outstanding, total: r.total, paid: r.amount_paid, due: r.due_date,
    direction: DOC_KINDS[kind].direction, customer: '', supplier: '', transporter: '', payee: '',
  };
  if (kind === 'sales') {
    return { ...doc, party_type: 'CUSTOMER', customer: r.customer, name: r.customer_label || r.customer,
      number: '', narration: `Receipt for ${r.reference}` };
  }
  if (kind === 'purchase') {
    return { ...doc, party_type: 'SUPPLIER', supplier: r.supplier, name: r.supplier_label || r.supplier,
      number: r.supplier_invoice_no, narration: `Payment for ${r.reference} (supplier invoice ${r.supplier_invoice_no})` };
  }
  if (kind === 'haulier') {
    return { ...doc, party_type: 'TRANSPORTER', transporter: r.transporter, name: r.transporter_label || r.transporter,
      number: r.invoice_no, narration: `Payment for ${r.reference} (haulier invoice ${r.invoice_no})` };
  }
  const name = r.supplier_label || r.transporter_label || r.payee || r.category_label || 'Expense';
  return { ...doc, party_type: r.transporter ? 'TRANSPORTER' : 'SUPPLIER', supplier: r.transporter ? '' : (r.supplier || ''),
    transporter: r.transporter || '', payee: r.payee || (r.supplier || r.transporter ? '' : name), name, due: r.expense_date,
    number: r.receipt_no || '', narration: `Payment for ${r.reference}` };
}

const isPayable = (kind, r, carried) => (kind !== 'expense' ? isOpen(r)
  : r.status === 'POSTED' && r.payment_method === 'CREDIT' && Number(r.outstanding) > 0 && !r.internal_charge
    && !r.haulier_booking && !carried.has(String(r.id)));

export default function Payments() {
  const { can, user } = useAccess();
  const { companyParams, activeCompanyObj, notify } = useApp();
  // Group Administrator / superuser can submit, approve and execute alone (the server allows the same).
  const isAdmin = ['GROUP_ADMIN', 'SUPERUSER'].includes(user?.role);
  const [rows, setRows] = useState([]);
  const [count, setCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [direction, setDirection] = useState('');
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState(null);
  const [posting, setPosting] = useState(null);
  const [suggest, setSuggest] = useState(null);
  const [actionError, setActionError] = useState('');
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();

  /* ---------- "To do": everything still open for the active company ---------- */
  const [todo, setTodo] = useState([]);
  const [todoOpen, setTodoOpen] = useState(false);
  const loadTodo = useCallback(async () => {
    const q = companyParams();
    const safe = (p) => p.catch(() => []);
    const [sInv, pInv, tInv, expenses, payments] = await Promise.all([
      safe(listBy(api.salesInvoices, TODO_INVOICE, q)),
      safe(listBy(api.purchaseInvoices, TODO_INVOICE, q)),
      safe(listBy(api.transporterInvoices, [...TODO_INVOICE, 'PAID'], q)),
      safe(listCreditExpenses(q)),
      safe(listBy(api.payments, PENDING_PAYMENT, q)),
    ]);
    setTodo(buildRemaining({ sInv, pInv, tInv, expenses, payments }));
  }, [companyParams]);

  /** Continue a payment that was saved but not finished. */
  const openExisting = async (id) => {
    try {
      const p = await api.payments.get(id);
      const canPost = p.direction === 'RECEIPT' && ['DRAFT', 'APPROVED'].includes(p.status) && can('payments.edit');
      const canExecute = p.direction === 'PAYMENT' && p.status === 'APPROVED'
        && (isAdmin || (can('payments.execute') && p.approved_by !== user?.id));
      if (canPost || canExecute) { setPosting(p); return; }
      // otherwise show it in the list, where its Submit / Approve button is
      setStatus(''); setDirection(''); setSearch(p.reference);
      notify(p.status === 'DRAFT' ? `Press Submit on ${p.reference}.`
        : p.status === 'AWAITING_APPROVAL' ? `${p.reference} is waiting for approval.`
          : `${p.reference} is ${p.status.replace(/_/g, ' ')}.`, 'success');
    } catch (err) { setActionError(errorMessage(err)); }
  };

  // Arriving from a link (To do, trip journey, "Pay" on Purchase invoices): act once, then clear the link.
  const linkKey = searchParams.toString();
  useEffect(() => {
    const kind = Object.keys(DOC_KINDS).find((k) => searchParams.get(DOC_KINDS[k].param));
    const openId = searchParams.get('open');
    if (!kind && !openId) return;
    if (openId) openExisting(openId);
    else if (can('payments.edit')) setEditing({ doc: { kind, id: searchParams.get(DOC_KINDS[kind].param) } });
    else setActionError('Your role cannot create payments.');
    const next = new URLSearchParams(searchParams);
    Object.values(DOC_KINDS).forEach((d) => next.delete(d.param));
    next.delete('open');
    setSearchParams(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkKey]);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const res = await api.payments.list({
        ...companyParams(), ordering: '-id', page,
        ...(status ? { status } : {}),
        ...(direction ? { direction } : {}),
        ...(search ? { search } : {}),
      });
      const items = res?.results || res || [];
      setRows(items);
      setCount(res?.count ?? items.length);
      loadTodo();
    } catch (err) { setError(errorMessage(err)); }
    finally { setLoading(false); }
  }, [companyParams, page, status, direction, search, loadTodo]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { setPage(1); }, [status, direction, search]);

  const act = async (fn, success) => {
    setActionError('');
    try { await fn(); notify(success, 'success'); load(); }
    catch (err) { setActionError(errorMessage(err)); notify(errorMessage(err), 'error'); }
  };

  const hasActiveFilters = !!(search || status || direction);
  const clearFilters = () => { setSearch(''); setStatus(''); setDirection(''); };

  return (
    <div>
      {/* ---------- Page header ---------- */}
      <div className="page-header">
        <div className="page-header__lead">

          <div className="page-header__text">
            <h1 className="page-title">Payments</h1>
            <p className="page-subtitle">
              Receipts and outgoing payments{activeCompanyObj ? ` · ${activeCompanyObj.name}` : ''}
            </p>
          </div>
        </div>
        <div className="page-header__actions">
          <div style={{ position: 'relative' }} onKeyDown={(e) => { if (e.key === 'Escape') setTodoOpen(false); }}
               onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setTodoOpen(false); }}>
            <button type="button" className="btn btn-secondary" aria-expanded={todoOpen} onClick={() => setTodoOpen((v) => !v)}>
              <i className="bi bi-list-check"></i>
              To do ({todo.length})
              <i className={`bi ${todoOpen ? 'bi-chevron-up' : 'bi-chevron-down'}`} aria-hidden="true"></i>
            </button>
            {todoOpen && (
              <div tabIndex={-1}
                   style={{ position: 'absolute', right: 0, top: 'calc(100% + 4px)', zIndex: 50, width: 'min(440px, 92vw)',
                     background: 'var(--card-bg, var(--bs-body-bg, #fff))', border: '1px solid var(--border-color)',
                     borderRadius: 8, boxShadow: '0 10px 30px rgba(0,0,0,.18)' }}>
                <RemainingList items={todo} onPick={(item) => { setTodoOpen(false); navigate(item.to); }} />
              </div>
            )}
          </div>
          {can('payments.edit') && (
            <button className="btn btn-secondary" onClick={() => setEditing({ payInvoice: true })}>
              <i className="bi bi-receipt-cutoff"></i>
              Pay purchase invoice
            </button>
          )}
          {can('payments.edit') && (
            <button className="btn btn-primary" onClick={() => setEditing({})}>
              <i className="bi bi-plus-lg"></i>
              New payment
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

      {actionError && (
        <div className="alert alert-danger" role="alert">
          <span style={{ flex: 1 }}>{actionError}</span>
          <button type="button" className="btn btn-sm btn-outline-danger" onClick={() => setActionError('')}>Close</button>
        </div>
      )}

      <section className="page-card">
        <div className="search-bar">
          <div className="search-bar__field">
            <i className="bi bi-search" aria-hidden="true"></i>
            <input
              type="text"
              className="form-control"
              placeholder="Search reference, M-Pesa code, phone..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Search payments"
            />
            {search && (
              <button type="button" className="search-bar__clear" onClick={() => setSearch('')} aria-label="Clear search">
                <i className="bi bi-x-lg"></i>
              </button>
            )}
          </div>
          <select className="form-select" value={direction} onChange={(e) => setDirection(e.target.value)} aria-label="Direction">
            <option value="">All directions</option>
            {DIRECTIONS.map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
          <select className="form-select" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
            <option value="">All statuses</option>
            {STATUSES.map((s) => <option key={s} value={s}>{s.replace(/_/g, ' ')}</option>)}
          </select>
          {hasActiveFilters && (
            <button className="btn btn-secondary" onClick={clearFilters}>
              <i className="bi bi-x-lg"></i> Clear
            </button>
          )}
        </div>

        {hasActiveFilters && (
          <div className="chip-row">
            {search && (
              <span className="filter-chip">Search: "{search}"<button onClick={() => setSearch('')}><i className="bi bi-x"></i></button></span>
            )}
            {direction && (
              <span className="filter-chip">Direction: {direction}<button onClick={() => setDirection('')}><i className="bi bi-x"></i></button></span>
            )}
            {status && (
              <span className="filter-chip">Status: {status.replace(/_/g, ' ')}<button onClick={() => setStatus('')}><i className="bi bi-x"></i></button></span>
            )}
          </div>
        )}

        <div className="table-wrap__header" style={{ borderTop: '1px solid var(--border-color)' }}>
          <span className="panel-title">
            <i className="bi bi-list-ul text-brand"></i>
            Payment List
          </span>
          <span className="chart-card__subtitle">{count} record{count !== 1 ? 's' : ''}</span>
        </div>

        {loading ? (
          <TableSkeleton rows={8} columns={8} />
        ) : rows.length === 0 ? (
          <div className="empty-state">
            <i className="bi bi-cash-coin"></i>
            <h6>{hasActiveFilters ? 'No payments match your filters' : 'No payments yet'}</h6>
            <p className="text-muted-soft">
              {hasActiveFilters ? 'Try adjusting your search or filters' : "Click 'New payment' to record a receipt or a payment"}
            </p>
          </div>
        ) : (
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr>
                    <th>Reference</th>
                    <th>Date &amp; time</th>
                    <th>Direction</th>
                    <th>Paid to / received from</th>
                    <th className="text-right">Amount</th>
                    <th className="text-right">Unallocated</th>
                    <th>Status</th>
                    <th className="text-center" style={{ minWidth: '9rem' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id} style={{ cursor: r.status === 'DRAFT' ? 'pointer' : 'default' }}
                        onClick={() => { if (r.status === 'DRAFT' && can('payments.edit')) setEditing(r); }}>
                      <td className="cell-mono text-brand fw-600">{r.reference}</td>
                      <td>
                        {r.payment_date}
                        <div className="text-muted-soft" style={{ fontSize: '0.75rem' }}
                             title={r.executed_at ? 'Time it was executed' : 'Time it was created'}>
                          {fmtTime(r.executed_at || r.created_at)}
                        </div>
                      </td>
                      <td>
                        <span className={`status-pill ${r.direction === 'RECEIPT' ? 'status-pill--success' : 'status-pill--neutral'}`}>
                          {r.direction}
                        </span>
                      </td>
                      <td className="cell-name">
                        {r.customer_label || r.supplier_label || r.transporter_label || r.payee || '—'}
                        <div className="text-muted-soft" style={{ fontSize: '0.8rem' }}>{r.party_type}</div>
                      </td>
                      <td className="cell-num">{fmtMoney(r.amount, r.currency)}</td>
                      <td className="cell-num">{fmtMoney(r.unallocated_amount)}</td>
                      <td><span className={pill(r.status)}>{r.status.replace(/_/g, ' ')}</span></td>
                      <td onClick={(e) => e.stopPropagation()}>
                        <div className="row-actions" style={{ flexWrap: 'wrap' }}>
                          {r.status === 'DRAFT' && r.direction === 'PAYMENT' && can('payments.edit') && (
                            <button className="btn btn-sm btn-secondary" onClick={() => act(() => api.payments.submit(r.id), 'Sent for approval.')}>Submit</button>
                          )}
                          {r.status === 'AWAITING_APPROVAL' && (isAdmin || (can('approvals.decide') && r.created_by !== user?.id)) && (
                            <button className="btn btn-sm btn-primary" onClick={() => act(() => api.payments.approve(r.id), 'Payment approved.')}>Approve</button>
                          )}
                          {r.status === 'APPROVED' && (isAdmin || (can('payments.execute') && r.approved_by !== user?.id)) && (
                            <button className="btn btn-sm btn-primary" onClick={() => setPosting(r)}>Execute</button>
                          )}
                          {!isAdmin && r.status === 'AWAITING_APPROVAL' && r.created_by === user?.id && (
                            <span className="text-muted-soft" style={{ fontSize: '0.75rem' }}>Another user must approve</span>
                          )}
                          {!isAdmin && r.status === 'APPROVED' && r.approved_by === user?.id && (
                            <span className="text-muted-soft" style={{ fontSize: '0.75rem' }}>Another user must execute</span>
                          )}
                          {r.status === 'DRAFT' && r.direction === 'RECEIPT' && can('payments.edit') && (
                            <button className="btn btn-sm btn-primary" onClick={() => setPosting(r)}>Post</button>
                          )}
                          {r.status === 'POSTED' && r.unallocated_amount > 0 && can('payments.edit') && (
                            <button className="btn btn-sm btn-secondary" onClick={() => setPosting(r)}>Apply</button>
                          )}
                          {r.direction === 'RECEIPT' && r.status === 'DRAFT' && (
                            <button className="btn btn-icon" title="Suggest matches" aria-label="Suggest matches" onClick={async () => {
                              try { setSuggest(await api.payments.suggestMatches(r.id)); } catch (err) { notify(errorMessage(err), 'error'); }
                            }}>
                              <i className="bi bi-magic"></i>
                            </button>
                          )}
                          {r.status === 'POSTED' && can('finance.post') && (
                            <button className="btn btn-icon" title="Reverse" aria-label="Reverse" onClick={() => {
                              if (window.confirm(`Reverse ${r.reference}?`)) act(() => api.payments.reverse(r.id, ''), 'Payment reversed.');
                            }}>
                              <i className="bi bi-arrow-counterclockwise"></i>
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {!loading && <ServerPager page={page} count={count} onChange={setPage} size={PAGE_SIZE} />}
      </section>

      {editing && (
        <PaymentModal
          key={editing.doc ? `${editing.doc.kind}-${editing.doc.id}` : editing.id || 'new'}
          row={editing}
          companyParams={companyParams}
          onClose={() => setEditing(null)}
          onSaved={(direction, message, receipt) => {
            setEditing(null); setActionError('');
            notify(message || (direction === 'PAYMENT' ? 'Saved as draft. Next: press Submit to send it for approval.'
              : receipt ? 'Receipt saved. Check the invoice below and press Post.' : 'Saved.'), 'success');
            if (receipt) setPosting(receipt);
            load();
          }}
        />
      )}
      {posting && (
        <PostPaymentModal
          key={posting.id}
          payment={posting}
          onClose={() => setPosting(null)}
          onSaved={() => { setPosting(null); notify('Posted.', 'success'); load(); }}
        />
      )}
      {suggest && <SuggestModal data={suggest} onClose={() => setSuggest(null)} />}
    </div>
  );
}

function PaymentModal({ row, companyParams, onClose, onSaved }) {
  const isNew = !row.id;
  const startOut = !!row.payInvoice || (!!row.doc && DOC_KINDS[row.doc.kind].direction === 'PAYMENT');
  const [form, setForm] = useState({
    direction: row.direction || (startOut ? 'PAYMENT' : 'RECEIPT'),
    party_type: row.party_type || (startOut ? 'SUPPLIER' : 'CUSTOMER'),
    customer: row.customer || '', supplier: row.supplier || '', transporter: row.transporter || '',
    payee: row.payee || '', method: row.method || 'BANK', bank_account: row.bank_account || '',
    payment_date: row.payment_date || new Date().toISOString().slice(0, 10),
    amount: row.amount ?? '', purpose: row.purpose || 'INVOICE',
    mpesa_reference: row.mpesa_reference || '', bank_reference: row.bank_reference || '',
    narration: row.narration || '',
  });
  const [bankAccounts, setBankAccounts] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [suppliers, setSuppliers] = useState([]);
  const [transporters, setTransporters] = useState([]);
  const [docs, setDocs] = useState([]);              // everything open (see DOC_KINDS)
  const [doc, setDoc] = useState(null);              // the one being received / paid
  const [pending, setPending] = useState([]);        // unfinished payments already made for it
  const [loadingData, setLoadingData] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldErr, setFieldErr] = useState({});
  const canPickShipment = isNew && !row.payInvoice && !row.doc;
  const [shipments, setShipments] = useState([]);
  const [shipmentId, setShipmentId] = useState('');
  const [ps, setPs] = useState({ busy: false, count: 0 });  // state of the shipment panel, for the footer
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const company = doc?.company ?? row.company ?? companyParams().company;
  const bank = bankAccounts.find((x) => String(x.id) === String(form.bank_account));
  const sameCompany = (x) => !company || String(x.company) === String(company);
  const bankChoices = bankAccounts.filter((x) => x.is_active !== false && sameCompany(x)
    && (!doc || x.currency === doc.currency));
  const outstanding = doc ? Number(doc.outstanding) : 0;
  const tooMuch = !!doc && Number(form.amount) > outstanding;
  const kinds = Object.keys(DOC_KINDS).filter((k) => (row.payInvoice ? k === 'purchase' : DOC_KINDS[k].direction === form.direction));
  const choices = docs.filter((d) => kinds.includes(d.kind));
  const payeeOnly = doc?.kind === 'expense' && !doc.supplier && !doc.transporter;   // expense with no supplier on file
  const missingOption = (list, id) => doc && id && !list.some((x) => String(x.id) === String(id));

  useEffect(() => {
    Promise.all([
      api.bankAccounts.listAll({ ...companyParams() }),
      api.customers.listAll({ ...companyParams() }),
      api.suppliers.listAll({ ...companyParams() }),
      api.transporters.listAll({ ...companyParams() }),
    ]).then(([b, c, s, t]) => { setBankAccounts(b); setCustomers(c); setSuppliers(s); setTransporters(t); })
      .catch((err) => setError(errorMessage(err)));
  }, [companyParams]);

  // Shipments that can be paid for (new, manual payments only).
  useEffect(() => {
    if (!canPickShipment) return;
    api.shipments.list({ ...companyParams(), ordering: '-id', page_size: 300 })
      .then((r) => setShipments((r?.results || r || []).filter((s) => !['DRAFT', 'CANCELLED'].includes(s.status))))
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Fill the form from a document. keep = true leaves a saved draft's values alone. */
  const chooseDoc = (d, keep = false) => {
    setDoc(d);
    if (!d || keep) return;
    setForm((f) => ({
      ...f,
      direction: d.direction, party_type: d.party_type, purpose: 'INVOICE',
      customer: d.customer, supplier: d.supplier, transporter: d.transporter, payee: d.payee,
      amount: money2(d.outstanding), bank_account: '', narration: d.narration,
    }));
  };

  // Load what is open, then select the one asked for (or the one a draft names).
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const q = companyParams();
        const names = Object.keys(DOC_KINDS);
        const fetchers = {
          sales: () => listBy(api.salesInvoices, OPEN_INVOICE, q),
          purchase: () => listBy(api.purchaseInvoices, OPEN_INVOICE, q),
          haulier: () => listBy(api.transporterInvoices, HAULIER_LIVE, q),
          expense: () => listCreditExpenses(q),
        };
        const lists = await Promise.all(names.map((k) => fetchers[k]()));
        const carried = new Set(lists[names.indexOf('haulier')]
          .filter((i) => i.status !== 'CANCELLED' && i.expense).map((i) => String(i.expense)));
        const open = names.flatMap((k, n) => lists[n].filter((r) => isPayable(k, r, carried)).map((r) => toDoc(k, r)));
        let wanted = null;
        if (row.doc) {
          wanted = open.find((d) => d.kind === row.doc.kind && String(d.id) === String(row.doc.id));
          if (!wanted) {
            const one = await api[DOC_KINDS[row.doc.kind].resource].get(row.doc.id);
            if (isPayable(row.doc.kind, one, carried)) { wanted = toDoc(row.doc.kind, one); open.unshift(wanted); }
            else if (alive) setError(`${one.reference} is ${one.status.replace(/_/g, ' ')} and has nothing open.`);
          }
        } else if (row.id) {
          wanted = open.find((d) => d.direction === row.direction && mentions(row.narration, d.ref));
        }
        if (!alive) return;
        setDocs(open);
        if (wanted) chooseDoc(wanted, !!row.id);
      } catch (err) { if (alive) setError(errorMessage(err)); }
      finally { if (alive) setLoadingData(false); }
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Warn about other unfinished payments for the same document, and only offer what is left.
  useEffect(() => {
    setPending([]);
    if (!doc) return undefined;
    let alive = true;
    listBy(api.payments, PENDING_PAYMENT, { company: doc.company, direction: doc.direction })
      .then((all) => {
        if (!alive) return;
        const found = all.filter((p) => p.id !== row.id && PENDING_PAYMENT.includes(p.status) && mentions(p.narration, doc.ref));
        setPending(found);
        if (isNew && found.length) {
          const left = Number(doc.outstanding) - found.reduce((t, p) => t + Number(p.amount), 0);
          setForm((f) => ({ ...f, amount: left > 0 ? money2(left) : '' }));
        }
      }).catch(() => {});
    return () => { alive = false; };
  }, [doc, row.id, isNew]);

  // If only one account has the document's currency, select it.
  useEffect(() => {
    if (!doc || form.bank_account || bankChoices.length !== 1) return;
    pickBank(String(bankChoices[0].id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, bankAccounts, form.bank_account]);

  function pickBank(id) {
    const b = bankAccounts.find((x) => String(x.id) === String(id));
    setForm((f) => ({ ...f, bank_account: id, method: METHOD_FOR[b?.account_type] || f.method }));
  }

  const submit = async (e) => {
    e.preventDefault(); setError(''); setFieldErr({});
    if (row.payInvoice && !doc) { setError('Select the purchase invoice to pay.'); return; }
    if (tooMuch) { setError(`The amount is more than the ${money2(outstanding)} outstanding on ${doc.ref}.`); return; }
    if (doc && bank && bank.currency !== doc.currency) {
      setError(`Pick an account in ${doc.currency}, the currency of ${doc.ref}.`); return;
    }
    if (pending.length && !window.confirm(
      `${pending.map((p) => p.reference).join(', ')} is already made for ${doc.ref} and is not finished. Save another one anyway?`
    )) return;
    setBusy(true);
    try {
      const body = { ...form, company: company || bank?.company };
      // The payment currency is always the currency of the account the money moves through.
      if (bank) {
        body.currency = bank.currency;
        if (!isNew && row.currency !== bank.currency) Object.assign(body, { exchange_rate: null, rate_date: null, rate_source: '' });
      } else if (row.currency) body.currency = row.currency;
      // Keep the document reference in the narration so Post / Execute can find it.
      if (doc && !mentions(body.narration, doc.ref)) {
        body.narration = `${doc.ref} ${body.narration}`.trim();
      }
      ['customer', 'supplier', 'transporter'].forEach((k) => { if (!body[k]) delete body[k]; });
      const saved = isNew ? await api.payments.create(body) : await api.payments.update(row.id, body);
      // a receipt for an invoice needs no approval: go straight on to Post
      onSaved(body.direction, undefined, isNew && doc && body.direction === 'RECEIPT' ? saved : null);
    } catch (err) { setError(errorMessage(err)); setFieldErr(fieldErrors(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title={isNew ? 'New payment' : `Edit ${row.reference}`}
      subtitle="Receipt or outgoing payment"
      icon="bi-cash-coin"
      size="lg"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          {shipmentId ? (
            <button className="btn btn-primary" type="submit" form="shipPayForm" disabled={ps.busy || !ps.count}>
              <i className="bi bi-save"></i>
              {ps.busy ? 'Saving...' : `Create ${ps.count} payment${ps.count === 1 ? '' : 's'}`}
            </button>
          ) : (
            <button className="btn btn-primary" type="submit" form="paymentForm" disabled={busy || loadingData}>
              <i className="bi bi-save"></i>
              {busy ? 'Saving...' : isNew && doc && doc.direction === 'RECEIPT' ? 'Save and continue' : 'Save'}
            </button>
          )}
        </>
      }
    >
      {canPickShipment && (
        <div className="form-grid" style={{ marginBottom: 12 }}>
          <Field label="Pay for a shipment (optional)" span>
            <select className="form-select" value={shipmentId} onChange={(e) => setShipmentId(e.target.value)}>
              <option value="">None: enter a single payment manually</option>
              {shipments.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.reference} · {s.customer_label || '—'} · {s.destination || '—'} · {s.status.replace(/_/g, ' ')}
                </option>
              ))}
            </select>
          </Field>
        </div>
      )}

      {shipmentId ? (
        <ShipmentPayPanel
          key={shipmentId}
          shipmentId={shipmentId}
          formId="shipPayForm"
          onState={setPs}
          onDone={(msg) => onSaved('PAYMENT', msg)}
        />
      ) : (
        <form id="paymentForm" onSubmit={submit}>
          <h6 className="modal-section-title">
            <i className="bi bi-receipt-cutoff" aria-hidden="true"></i>
            {form.direction === 'RECEIPT' ? 'Invoice being paid by the customer' : 'What you are paying'}
          </h6>
          <div className="form-grid">
            <Field label={form.direction === 'RECEIPT' ? 'Sales invoice' : 'Document to pay'} required={!!row.payInvoice} span>
              <select
                className="form-select" value={doc ? doc.key : ''} disabled={loadingData}
                onChange={(e) => chooseDoc(docs.find((d) => d.key === e.target.value) || null)}
              >
                <option value="">{loadingData ? 'Loading...' : '— none —'}</option>
                {kinds.map((k) => {
                  const list = choices.filter((d) => d.kind === k);
                  return list.length ? (
                    <optgroup key={k} label={DOC_KINDS[k].label}>
                      {list.map((d) => (
                        <option key={d.key} value={d.key}>
                          {d.ref} · {d.name}{d.number ? ` · ${d.number}` : ''} · {d.direction === 'RECEIPT' ? 'not paid' : 'owes'}{' '}
                          {fmtMoney(d.outstanding, d.currency)}
                        </option>
                      ))}
                    </optgroup>
                  ) : null;
                })}
              </select>
            </Field>
          </div>
          {!loadingData && !choices.length && (
            <p className="text-muted-soft">Nothing posted has a balance {form.direction === 'RECEIPT' ? 'to receive' : 'to pay'}.</p>
          )}
          {doc && (
            <div className="alert alert-info mt-3 mb-0" role="status">
              <div>
                <strong>{doc.ref}</strong> · {doc.name} · due {doc.due || '—'} · total {fmtMoney(doc.total, doc.currency)} ·{' '}
                paid {fmtMoney(doc.paid, doc.currency)} · outstanding <strong>{fmtMoney(doc.outstanding, doc.currency)}</strong>
              </div>
            </div>
          )}
          {pending.length > 0 && (
            <div className="alert alert-danger mt-3 mb-0" role="alert">
              <span>
                Already started in {pending.map((p) => `${p.reference} (${fmtMoney(p.amount, p.currency)}, ${p.status.replace(/_/g, ' ')})`).join(', ')}.
                Finish that one, or check before saving so it is not recorded twice.
              </span>
            </div>
          )}

          <h6 className="modal-section-title"><i className="bi bi-person-lines-fill" aria-hidden="true"></i>Party</h6>
          <div className="form-grid">
            <Field label="Direction" required>
              <select className="form-select" value={form.direction} disabled={!!doc}
                      onChange={(e) => { const v = e.target.value; setForm((f) => ({ ...f, direction: v })); }}>
                {DIRECTIONS.map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
            </Field>
            <Field label="Party type" required>
              <select className="form-select" value={form.party_type} onChange={set('party_type')} disabled={!!doc}>
                {PARTY_TYPES.map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
            </Field>
            {form.party_type === 'CUSTOMER' && (
              <Field label="Customer" required err={fieldErr.customer} span>
                <select className="form-select" value={form.customer} onChange={set('customer')} required disabled={!!doc}>
                  {missingOption(customers, doc?.customer) && <option value={doc.customer}>{doc.name}</option>}
                  <option value="">—</option>
                  {customers.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}
                </select>
              </Field>
            )}
            {form.party_type === 'SUPPLIER' && !payeeOnly && (
              <Field label="Supplier" required err={fieldErr.supplier} span>
                <select className="form-select" value={form.supplier} onChange={set('supplier')} required disabled={!!doc}>
                  {missingOption(suppliers, doc?.supplier) && <option value={doc.supplier}>{doc.name}</option>}
                  <option value="">—</option>
                  {suppliers.map((s) => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}
                </select>
              </Field>
            )}
            {form.party_type === 'TRANSPORTER' && (
              <Field label="Transporter" required err={fieldErr.transporter} span>
                <select className="form-select" value={form.transporter} onChange={set('transporter')} required disabled={!!doc}>
                  {missingOption(transporters, doc?.transporter) && <option value={doc.transporter}>{doc.name}</option>}
                  <option value="">—</option>
                  {transporters.map((t) => <option key={t.id} value={t.id}>{t.code} · {t.name}</option>)}
                </select>
              </Field>
            )}
            {(form.party_type === 'OTHER' || payeeOnly) && (
              <Field label="Payee" span>
                <input className="form-control" value={form.payee} onChange={set('payee')} />
              </Field>
            )}
          </div>

          <h6 className="modal-section-title"><i className="bi bi-bank" aria-hidden="true"></i>Payment Details</h6>
          <div className="form-grid">
            <Field label="Method" required>
              <select className="form-select" value={form.method} onChange={set('method')}>
                {METHODS.map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
            </Field>
            <Field label="Bank / cash account" required err={fieldErr.bank_account}>
              <>
                <select className="form-select" value={form.bank_account} onChange={(e) => pickBank(e.target.value)} required>
                  <option value="">—</option>
                  {bankChoices.map((b) => <option key={b.id} value={b.id}>{b.name} · {b.currency}</option>)}
                </select>
                {doc && !loadingData && !bankChoices.length && (
                  <p className="text-muted-soft mt-2 mb-0">No {doc.currency} account for this company. Add one under Bank.</p>
                )}
              </>
            </Field>
            <Field label="Date" required err={fieldErr.payment_date}>
              <input type="date" className="form-control" value={form.payment_date} onChange={set('payment_date')} required />
            </Field>
            <Field label="Amount" required err={fieldErr.amount}>
              <>
                <input type="number" step="0.01" min="0.01" className="form-control num" value={form.amount} onChange={set('amount')} required />
                {doc && (
                  <p className="text-muted-soft mt-2 mb-0" style={{ fontSize: '0.8125rem' }}>
                    {tooMuch ? 'More than the outstanding amount.' : 'You can enter less to part-pay.'}
                  </p>
                )}
              </>
            </Field>
            <Field label="Purpose">
              <select className="form-select" value={form.purpose} onChange={set('purpose')} disabled={!!doc}>
                {PURPOSES.map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
            </Field>
            {form.method === 'MPESA' && (
              <Field label="M-Pesa reference" err={fieldErr.mpesa_reference}>
                <input className="form-control font-mono" value={form.mpesa_reference} onChange={set('mpesa_reference')} />
              </Field>
            )}
            {form.method === 'BANK' && (
              <Field label="Bank reference">
                <input className="form-control font-mono" value={form.bank_reference} onChange={set('bank_reference')} />
              </Field>
            )}
            <Field label="Narration" span>
              <input className="form-control" value={form.narration} onChange={set('narration')} />
            </Field>
          </div>

          {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
        </form>
      )}
    </Modal>
  );
}

/** Everything still owed on one shipment; creates one payment per ticked line. */
function ShipmentPayPanel({ shipmentId, formId, onState, onDone }) {
  const [data, setData] = useState(null);
  const [banks, setBanks] = useState([]);
  const [sel, setSel] = useState({});            // "KIND-id" -> { on, amount, bank, ref, payee }
  const [submitToo, setSubmitToo] = useState(true);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const keyOf = (i) => `${i.kind}-${i.id}`;
  const banksFor = (cur) => banks.filter((b) => b.currency === cur);

  useEffect(() => {
    let alive = true;
    setLoading(true); setError(''); setData(null);
    (async () => {
      try {
        const d = await api.shipments.payables(shipmentId);
        const b = (await api.bankAccounts.listAll({ company: d.company })).filter((x) => x.is_active !== false);
        if (!alive) return;
        const init = {};
        d.items.forEach((i) => {
          const opts = b.filter((x) => x.currency === i.currency);
          init[`${i.kind}-${i.id}`] = {
            on: Number(i.payable) > 0, amount: money2(i.payable), bank: opts.length === 1 ? String(opts[0].id) : '', ref: '',
            payee: i.party_missing ? i.party : '',
          };
        });
        setBanks(b); setData(d); setSel(init);
      } catch (err) { if (alive) setError(errorMessage(err)); }
      finally { if (alive) setLoading(false); }
    })();
    return () => { alive = false; };
  }, [shipmentId]);

  const chosen = useMemo(() => (data?.items || []).filter((i) => sel[keyOf(i)]?.on), [data, sel]);
  useEffect(() => { onState({ busy, count: chosen.length }); }, [busy, chosen.length, onState]);

  const patch = (i, p) => setSel((s) => ({ ...s, [keyOf(i)]: { ...s[keyOf(i)], ...p } }));
  const totals = {};
  chosen.forEach((i) => { totals[i.currency] = (totals[i.currency] || 0) + Number(sel[keyOf(i)].amount || 0); });

  const applyBank = (id) => {
    const b = banks.find((x) => String(x.id) === String(id));
    if (!b) return;
    setSel((s) => {
      const n = { ...s };
      (data?.items || []).forEach((i) => {
        if (i.currency === b.currency && n[keyOf(i)]) n[keyOf(i)] = { ...n[keyOf(i)], bank: String(b.id) };
      });
      return n;
    });
  };

  const submit = async (e) => {
    e.preventDefault(); setError('');
    for (const i of chosen) {
      const s = sel[keyOf(i)];
      if (!s.bank) { setError(`Choose the paying account for ${i.reference}.`); return; }
      if (i.party_missing && !(s.payee || '').trim()) { setError(`Enter who is paid for ${i.reference}.`); return; }
      const a = Number(s.amount);
      if (!(a > 0) || a > Number(i.payable)) { setError(`${i.reference}: the amount must be between 0.01 and ${money2(i.payable)}.`); return; }
    }
    setBusy(true);
    try {
      const res = await api.shipments.createPayments(shipmentId, {
        submit: submitToo,
        items: chosen.map((i) => ({
          kind: i.kind, id: i.id, amount: sel[keyOf(i)].amount, bank_account: sel[keyOf(i)].bank,
          reference: sel[keyOf(i)].ref, payee: sel[keyOf(i)].payee,
        })),
      });
      onDone(`${res.created.length} payment(s) created${submitToo ? ' and sent for approval' : ' as drafts'}: ${res.created.join(', ')}`);
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };

  if (loading) return <p className="text-muted-soft">Loading what is owed...</p>;
  if (!data) return error ? <div className="alert alert-danger" role="alert">{error}</div> : null;

  const currencies = [...new Set(data.items.map((i) => i.currency))];
  return (
    <form id={formId} onSubmit={submit}>
      <div className="alert alert-info" role="status">
        <strong>{data.shipment.reference}</strong> · {data.shipment.customer || '—'}. The amounts below are worked out by the
        system. Anything already paid, or already in a payment waiting for approval, cannot be paid again.
      </div>
      {data.notes.map((n) => <p key={n} className="text-muted-soft mb-1">{n}</p>)}

      {!data.items.length ? (
        <p className="text-muted-soft">This shipment has no supplier invoice, haulier invoice or credit expense to pay.</p>
      ) : (
        <>
          {banks.length > 0 && (
            <div className="form-grid" style={{ marginBottom: 8 }}>
              <Field label="Use one account for all (same currency)" span>
                <select className="form-select" value="" onChange={(e) => applyBank(e.target.value)}>
                  <option value="">Choose to apply to every line...</option>
                  {banks.map((b) => <option key={b.id} value={b.id}>{b.name} · {b.currency}</option>)}
                </select>
              </Field>
            </div>
          )}
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr>
                    <th style={{ width: '2.5rem' }}></th><th>Document</th><th>Pay to</th>
                    <th className="text-right">Outstanding</th><th className="text-right">In progress</th>
                    <th>Amount to pay</th><th>Paying account</th><th>M-Pesa / bank ref</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((i) => {
                    const s = sel[keyOf(i)] || {};
                    const off = Number(i.payable) <= 0;
                    return (
                      <tr key={keyOf(i)} style={off ? { opacity: 0.6 } : undefined}>
                        <td>
                          <input type="checkbox" className="form-check-input" disabled={off} checked={!!s.on}
                                 onChange={(e) => patch(i, { on: e.target.checked })} aria-label={`Pay ${i.reference}`} />
                        </td>
                        <td>
                          <div className="cell-mono text-brand fw-600">{i.reference}</div>
                          <div className="text-muted-soft" style={{ fontSize: '0.75rem' }}>{i.label}{i.number ? ` · ${i.number}` : ''}</div>
                          {i.blocked && <span className="status-pill status-pill--neutral">{i.blocked}</span>}
                        </td>
                        <td>
                          {i.party_missing && !off && s.on ? (
                            <input className="form-control" placeholder="Who is paid?" value={s.payee || ''}
                                   onChange={(e) => patch(i, { payee: e.target.value })} required />
                          ) : i.party}
                        </td>
                        <td className="cell-num">{fmtMoney(i.outstanding, i.currency)}</td>
                        <td className="cell-num">
                          {Number(i.in_progress) > 0 ? (
                            <span title={(i.in_progress_list || []).map((p) => `${p.reference} ${p.status}`).join(', ')}>
                              {fmtMoney(i.in_progress)}
                            </span>
                          ) : '—'}
                        </td>
                        <td>
                          {!off && s.on && (
                            <input type="number" step="0.01" min="0.01" max={money2(i.payable)} className="form-control num" style={{ width: 150 }}
                                   value={s.amount} onChange={(e) => patch(i, { amount: e.target.value })} />
                          )}
                          {!off && <div className="text-muted-soft" style={{ fontSize: '0.75rem' }}>max {money2(i.payable)}</div>}
                        </td>
                        <td>
                          {!off && s.on && (
                            <select className="form-select" value={s.bank} onChange={(e) => patch(i, { bank: e.target.value })} required>
                              <option value="">—</option>
                              {banksFor(i.currency).map((b) => <option key={b.id} value={b.id}>{b.name} · {b.currency}</option>)}
                            </select>
                          )}
                        </td>
                        <td>
                          {!off && s.on && (
                            <input className="form-control font-mono" value={s.ref} onChange={(e) => patch(i, { ref: e.target.value })} />
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          <p className="mt-3 mb-1">
            <strong>To pay now:</strong>{' '}
            {currencies.map((c) => fmtMoney(totals[c] || 0, c)).join('  ·  ')}
          </p>
          <label className="mt-2" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input type="checkbox" className="form-check-input" checked={submitToo} onChange={(e) => setSubmitToo(e.target.checked)} />
            Send for approval straight away (an ordinary user needs another user to approve and execute; the admin can do all three)
          </label>
        </>
      )}
      {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
    </form>
  );
}

function PostPaymentModal({ payment, onClose, onSaved }) {
  const [allocations, setAllocations] = useState([]);
  const [candidates, setCandidates] = useState([]);
  const [loadingDocs, setLoadingDocs] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const isAdvanceApply = payment.status === 'POSTED';
  const available = Number(isAdvanceApply ? payment.unallocated_amount : payment.amount);
  const allocated = allocations.reduce((t, a) => t + Number(a.amount || 0), 0);
  const left = Math.round((available - allocated) * 100) / 100;

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const SOURCES = [
          ['sales_invoice', api.salesInvoices, 'customer', 'RECEIPT'],
          ['purchase_invoice', api.purchaseInvoices, 'supplier', 'PAYMENT'],
          ['transporter_invoice', api.transporterInvoices, 'transporter', 'PAYMENT'],
        ];
        // every lookup runs at the same time, and each one asks only for this party's open documents
        const invoiceJobs = SOURCES
          .filter(([, , party, direction]) => direction === payment.direction && payment[party])
          .map(async ([kind, resource, party]) => {
            const inv = await listBy(resource, OPEN_INVOICE, { company: payment.company, [party]: payment[party] });
            return inv.filter((i) => isOpen(i) && i.currency === payment.currency).map((i) => ({
              kind, id: i.id, ref: i.reference, extra: i.supplier_invoice_no || i.invoice_no || '', outstanding: i.outstanding,
            }));
          });
        // credit expenses are only those whose reference the narration names, so search for just those
        const expenseJob = (async () => {
          if (payment.direction !== 'PAYMENT') return [];
          const refs = [...new Set(String(payment.narration || '').split(/[^A-Za-z0-9-]+/)
            .filter((w) => w.length > 5 && w.includes('-') && /\d/.test(w)))].slice(0, 6);
          const found = await Promise.all(refs.map((r) => listCreditExpenses({ company: payment.company, search: r })));
          const seen = new Set();
          return found.flat().filter((x) => !seen.has(x.id) && seen.add(x.id)
            && Number(x.outstanding) > 0 && x.currency === payment.currency && mentions(payment.narration, x.reference))
            .map((x) => ({
              kind: 'expense', id: x.id, ref: x.reference, extra: x.receipt_no || x.description || '', outstanding: x.outstanding,
            }));
        })();
        const list = (await Promise.all([...invoiceJobs, expenseJob])).flat();
        if (!alive) return;
        setCandidates(list);
        // Pre-select the document named in the narration.
        const named = list.find((c) => mentions(payment.narration, c.ref));
        if (named) {
          setAllocations([{ kind: named.kind, id: named.id, ref: named.ref, amount: money2(Math.min(Number(named.outstanding), available)) }]);
        }
      } catch (err) { if (alive) setError(errorMessage(err)); }
      finally { if (alive) setLoadingDocs(false); }
    };
    load();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payment]);

  const toggle = (c) => {
    setAllocations((as) => {
      const exists = as.find((a) => a.kind === c.kind && a.id === c.id);
      if (exists) return as.filter((a) => a !== exists);
      const free = available - as.reduce((t, a) => t + Number(a.amount || 0), 0);
      return [...as, { kind: c.kind, id: c.id, ref: c.ref, amount: money2(Math.max(Math.min(Number(c.outstanding), free), 0)) }];
    });
  };
  const setAmt = (c, v) => setAllocations((as) => as.map((a) => (a.kind === c.kind && a.id === c.id ? { ...a, amount: v } : a)));

  const submit = async (e) => {
    e.preventDefault(); setError('');
    if (left < 0) { setError('You have allocated more than the payment amount.'); return; }
    if (!isAdvanceApply && ['INVOICE', 'ADVANCE'].includes(payment.purpose) && left > 0 && !window.confirm(
      `${money2(left)} is not allocated to any invoice and will be held as an advance. Continue?`
    )) return;
    setBusy(true);
    try {
      const payload = allocations.map((a) => ({ [a.kind]: a.id, amount: a.amount }));
      if (isAdvanceApply) await api.payments.applyAdvance(payment.id, payload);
      else await api.payments.post(payment.id, payload);
      onSaved();
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };

  const verb = isAdvanceApply ? 'Apply' : (payment.direction === 'PAYMENT' ? 'Execute' : 'Post');

  return (
    <Modal
      show
      onClose={onClose}
      title={`${verb} ${payment.reference}`}
      subtitle="Allocate to open invoices (leave empty to hold as an advance)"
      icon="bi-cash-coin"
      size="lg"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="postPaymentForm" disabled={busy}>
            <i className="bi bi-check2-circle"></i>
            {busy ? 'Working...' : verb}
          </button>
        </>
      }
    >
      <form id="postPaymentForm" onSubmit={submit}>
        <div className="kv">
          <div className="kv__item"><div className="kv__label">Payment amount</div><div className="kv__value">{fmtMoney(payment.amount, payment.currency)}</div></div>
          <div className="kv__item"><div className="kv__label">Unallocated</div><div className="kv__value">{fmtMoney(payment.unallocated_amount)}</div></div>
        </div>

        <h6 className="modal-section-title"><i className="bi bi-receipt" aria-hidden="true"></i>Open Invoices</h6>
        {loadingDocs ? (
          <p className="text-muted-soft">Finding the open invoices...</p>
        ) : !candidates.length ? (
          <p className="text-muted-soft">No open invoices found for this party.</p>
        ) : (
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr><th style={{ width: '2.5rem' }}></th><th>Invoice</th><th className="text-right">Outstanding</th><th>Allocate</th></tr>
                </thead>
                <tbody>
                  {candidates.map((c) => {
                    const a = allocations.find((x) => x.kind === c.kind && x.id === c.id);
                    return (
                      <tr key={`${c.kind}-${c.id}`}>
                        <td><input type="checkbox" className="form-check-input" checked={!!a} onChange={() => toggle(c)} /></td>
                        <td className="cell-mono text-brand fw-600">
                          {c.ref}
                          {c.extra && <div className="text-muted-soft" style={{ fontSize: '0.75rem' }}>{c.extra}</div>}
                        </td>
                        <td className="cell-num">{fmtMoney(c.outstanding)}</td>
                        <td>
                          {a && (
                            <input type="number" step="0.01" className="form-control num" style={{ width: 150 }}
                                   value={a.amount} onChange={(e) => setAmt(c, e.target.value)} />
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
        <p className="text-muted-soft mt-3 mb-0">Not allocated: {fmtMoney(left, payment.currency)}</p>
        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}

function SuggestModal({ data, onClose }) {
  return (
    <Modal
      show
      onClose={onClose}
      title="Suggested matches"
      subtitle={data.customer_name || 'No customer identified'}
      icon="bi-magic"
      footer={<button type="button" className="btn btn-secondary" onClick={onClose}>Close</button>}
    >
      {!data.invoices?.length ? (
        <p className="text-muted-soft">No open invoices.</p>
      ) : (
        <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {data.invoices.map((i) => (
            <li key={i.invoice} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 0', borderBottom: '1px solid var(--border-color)' }}>
              <span>
                <span className="cell-mono text-brand fw-600">{i.reference}</span>
                {i.exact_match && <span className="status-pill status-pill--success" style={{ marginLeft: 8 }}>EXACT MATCH</span>}
              </span>
              <span className="cell-num">{fmtMoney(i.outstanding)}</span>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}