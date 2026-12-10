/**
 * Transporter invoices.
 * - CRUD /transporter-invoices/ (make_serializer, computed outstanding)
 * - POST /transporter-invoices/:id/post/  ? svc.post_transporter_invoice (creates a linked Expense + journal)
 * Enter the FULL hire charge. Costs we paid for the truck (costs_taken_out) come off what we still owe.
 * An inbound-haul invoice can be posted only after its booking is linked to the received load (Bookings page);
 * the hire cost is then added to that load's stock cost.
 */
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth, useApp } from '../../context/AppContext';
import api, { errorMessage, fieldErrors } from '../../services/api';
import Modal from '../../components/Modal';
import Field from '../../components/Field';
import Pagination, { usePagination } from '../../components/Pagination';
import TableSkeleton from '../../components/TableSkeleton';

const STATUSES = ['DRAFT', 'POSTED', 'PART_PAID', 'PAID', 'CANCELLED'];
const todayISO = () => new Date().toISOString().slice(0, 10);
const fmtMoney = (n) => {
  if (n == null || n === '') return '—';
  const x = Number(n);
  return Number.isNaN(x) ? String(n) : x.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
/** "10 Dec 2026" and "09:41": when the invoice was created in the system. */
const createdParts = (v) => {
  if (!v) return ['—', ''];
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return [String(v), ''];
  return [
    d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }),
    d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
  ];
};
const statusPill = (s) => {
  if (s === 'PAID') return 'status-pill--success';
  if (s === 'POSTED') return 'status-pill--info';
  if (s === 'PART_PAID') return 'status-pill--warning';
  if (s === 'CANCELLED') return 'status-pill--danger';
  return 'status-pill--neutral';
};

export default function TransporterInvoices() {
  const { can, user } = useAuth();
  const { companyParams, activeCompanyObj, notify } = useApp();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [editing, setEditing] = useState(null);
  const [pdfId, setPdfId] = useState(null);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const res = await api.transporterInvoices.list({
        ...companyParams(),
        ordering: '-created_at',   // newest created first, whatever its invoice date
        ...(search ? { search } : {}),
        ...(status ? { status } : {}),
        page_size: 500,
      });
      setRows(res?.results || res || []);
    } catch (err) { setError(errorMessage(err)); }
    finally { setLoading(false); }
  }, [companyParams, search, status]);

  useEffect(() => { load(); }, [load]);

  const post = async (inv) => {
    if (!window.confirm(`Post invoice ${inv.invoice_no}?`)) return;
    try { await api.transporterInvoices.post(inv.id); notify('Posted.', 'success'); load(); }
    catch (err) { notify(errorMessage(err), 'error'); setError(`${inv.reference}: ${errorMessage(err)}`); }
  };

  /** The haulier invoice as a PDF: the hire charge, the costs we paid that come off it, what is paid and what is left. */
  const downloadPdf = async (inv) => {
    setPdfId(inv.id);
    try {
      const [{ buildHaulierInvoicePdf }, booking] = await Promise.all([
        import('../../utils/documentPdfs'),                    // loaded only when needed
        inv.booking ? api.transportBookings.get(inv.booking).catch(() => null) : Promise.resolve(null),
      ]);
      const company = activeCompanyObj && (!inv.company || String(activeCompanyObj.id) === String(inv.company))
        ? activeCompanyObj : { name: inv.company_label || '' };
      const role = user?.role_name || user?.role || '';
      const who = [user?.name || user?.username, role && `(${role})`].filter(Boolean).join(' ');
      const { doc } = await buildHaulierInvoicePdf({ invoice: inv, booking: booking || {}, company }, { generatedBy: who });
      doc.save(`HaulierInvoice_${inv.reference}.pdf`);
    } catch (err) {
      console.error('Haulier invoice PDF error:', err);
      notify('Failed to generate the PDF.', 'error');
    } finally { setPdfId(null); }
  };

  const hasActiveFilters = !!(search || status);
  const clearFilters = () => { setSearch(''); setStatus(''); };
  const { pageRows, paginationProps } = usePagination(rows);

  return (
    <div>
      {/* ---------- Page header: icon tile + title + actions ---------- */}
      <div className="page-header">
        <div className="page-header__lead">
          
          <div className="page-header__text">
            <h1 className="page-title">Transporter invoices</h1>
            <p className="page-subtitle">
              Hire-cost invoices{activeCompanyObj ? ` · ${activeCompanyObj.name}` : ''}
            </p>
          </div>
        </div>
        <div className="page-header__actions">
          {can('transport.edit') && (
            <button className="btn btn-primary" onClick={() => setEditing({})}>
              <i className="bi bi-plus-lg"></i>
              New invoice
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

      {/* ---------- One white card: search, filters, table, pagination ---------- */}
      <section className="page-card">
        <div className="search-bar">
          <div className="search-bar__field">
            <i className="bi bi-search" aria-hidden="true"></i>
            <input
              type="text"
              className="form-control"
              placeholder="Search by reference or invoice number..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Search invoices"
            />
            {search && (
              <button type="button" className="search-bar__clear" onClick={() => setSearch('')} aria-label="Clear search">
                <i className="bi bi-x-lg"></i>
              </button>
            )}
          </div>
          <select className="form-select" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
            <option value="">All statuses</option>
            {STATUSES.map((s) => <option key={s} value={s}>{s.replace('_', ' ')}</option>)}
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
              <span className="filter-chip">
                Search: "{search}"
                <button onClick={() => setSearch('')}><i className="bi bi-x"></i></button>
              </span>
            )}
            {status && (
              <span className="filter-chip">
                Status: {status.replace('_', ' ')}
                <button onClick={() => setStatus('')}><i className="bi bi-x"></i></button>
              </span>
            )}
          </div>
        )}

        <div className="table-wrap__header" style={{ borderTop: '1px solid var(--border-color)' }}>
          <span className="panel-title">
            <i className="bi bi-list-ul text-brand"></i>
            Invoice List
          </span>
          <span className="chart-card__subtitle">
            {rows.length} invoice{rows.length !== 1 ? 's' : ''}
          </span>
        </div>

        {loading ? (
          <TableSkeleton rows={8} columns={11} />
        ) : rows.length === 0 ? (
          <div className="empty-state">
            <i className="bi bi-receipt"></i>
            <h6>{hasActiveFilters ? 'No invoices match your search' : 'No invoices yet'}</h6>
            <p className="text-muted-soft">
              {hasActiveFilters ? 'Try adjusting your search or filters' : "Click 'New invoice' to add the first one"}
            </p>
          </div>
        ) : (
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr>
                    <th>Reference</th>
                    <th>Invoice #</th>
                    <th>Date</th>
                    <th>Created</th>
                    <th>Transporter</th>
                    <th>Booking</th>
                    <th className="text-right">Hire charge</th>
                    <th className="text-right">Costs we paid</th>
                    <th className="text-right">Still to pay</th>
                    <th>Status</th>
                    <th className="text-center" style={{ width: '10rem' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((i) => (
                    <tr key={i.id}>
                      <td className="cell-mono text-brand fw-600">{i.reference}</td>
                      <td className="cell-mono">{i.invoice_no}</td>
                      <td>{i.invoice_date}</td>
                      <td>
                        {createdParts(i.created_at)[0]}
                        <div className="text-muted-soft" style={{ fontSize: '0.75rem' }}>{createdParts(i.created_at)[1]}</div>
                      </td>
                      <td className="cell-name">{i.transporter_label || i.transporter}</td>
                      <td className="cell-mono">{i.booking_label || i.booking}</td>
                      <td className="cell-num">{i.currency} {fmtMoney(i.total)}</td>
                      <td className="cell-num">
                        {i.costs_taken_out?.length ? (
                          <details>
                            <summary>
                              {i.status === 'DRAFT'
                                ? `${i.costs_taken_out.length} to take off`
                                : fmtMoney(i.costs_taken_out.reduce((sum, c) => sum + Number(c.deducted_amount || 0), 0))}
                            </summary>
                            {i.costs_taken_out.map((c) => (
                              <div key={c.id} className="text-muted-soft" style={{ textAlign: 'left', whiteSpace: 'normal' }}>
                                {c.reference} {c.category}: {c.currency} {fmtMoney(c.amount)}
                              </div>
                            ))}
                          </details>
                        ) : '—'}
                      </td>
                      <td className="cell-num">{i.status === 'DRAFT' ? '—' : fmtMoney(i.outstanding)}</td>
                      <td>
                        <span className={`status-pill ${statusPill(i.status)}`}>{i.status.replace('_', ' ')}</span>
                      </td>
                      <td>
                        <div className="row-actions">
                          <button className="btn btn-icon" title="Download PDF" aria-label="Download PDF"
                                  onClick={() => downloadPdf(i)} disabled={pdfId === i.id}>
                            <i className={pdfId === i.id ? 'bi bi-hourglass-split' : 'bi bi-file-earmark-pdf'}></i>
                          </button>
                          {can('transport.edit') && i.status === 'DRAFT' && (
                            <>
                              <button className="btn btn-sm btn-primary" onClick={() => post(i)}>Post</button>
                              <button className="btn btn-icon" title="Edit" aria-label="Edit" onClick={() => setEditing(i)}>
                                <i className="bi bi-pencil"></i>
                              </button>
                            </>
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

        {!loading && rows.length > 0 && <Pagination {...paginationProps} />}
      </section>

      {editing && (
        <InvoiceModal
          row={editing}
          companyParams={companyParams}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); notify('Saved.', 'success'); load(); }}
        />
      )}
    </div>
  );
}

function InvoiceModal({ row, companyParams, onClose, onSaved }) {
  const isNew = !row.id;
  const [transporters, setTransporters] = useState([]);
  const [bookings, setBookings] = useState([]);
  const [currencies, setCurrencies] = useState([]);
  const [form, setForm] = useState({
    transporter: row.transporter || '', booking: row.booking || '',
    invoice_no: row.invoice_no || '', invoice_date: row.invoice_date || todayISO(),
    due_date: row.due_date || '', subtotal: row.subtotal ?? '', tax_total: row.tax_total ?? '',
    currency: row.currency || '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldErr, setFieldErr] = useState({});
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const booking = bookings.find((b) => String(b.id) === String(form.booking));
  const inbound = !!(booking && booking.purchase_order && !booking.shipment);
  const bookingType = (b) => (b.shipment ? `shipment ${b.shipment_label || b.shipment}`
    : b.purchase_order ? `inbound ${b.goods_receipt ? `load ${b.goods_receipt_label}` : '(load not linked)'}` : 'not linked');

  const pickBooking = (id) => {
    const b = bookings.find((x) => String(x.id) === String(id));
    setForm((f) => ({
      ...f, booking: id,
      ...(b ? { transporter: b.transporter, currency: b.currency || f.currency, subtotal: f.subtotal === '' ? b.total_charge : f.subtotal } : {}),
    }));
  };

  useEffect(() => {
    Promise.all([
      api.transporters.listAll({ ...companyParams() }),
      api.transportBookings.listAll({ ...companyParams() }),
      api.currencies.listAll(),
    ]).then(([t, b, c]) => { setTransporters(t); setBookings(b); setCurrencies(c); }).catch(() => {});
  }, [companyParams]);

  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setError(''); setFieldErr({});
    try {
      const company = booking?.company ?? row.company ?? companyParams().company;
      const body = { ...form, company, tax_total: form.tax_total === '' ? 0 : form.tax_total };
      if (!body.currency) delete body.currency;
      if (!body.due_date) delete body.due_date;
      isNew ? await api.transporterInvoices.create(body) : await api.transporterInvoices.update(row.id, body);
      onSaved();
    } catch (err) { setError(errorMessage(err)); setFieldErr(fieldErrors(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title={isNew ? 'New transporter invoice' : `Edit ${row.invoice_no}`}
      subtitle="Hire-cost invoices"
      icon="bi-receipt-cutoff"
      size="lg"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="invoiceForm" disabled={busy}>
            <i className="bi bi-save"></i>
            {busy ? 'Saving...' : 'Save'}
          </button>
        </>
      }
    >
      <form id="invoiceForm" onSubmit={submit}>
        <h6 className="modal-section-title"><i className="bi bi-card-text" aria-hidden="true"></i>Invoice Details</h6>
        <div className="form-grid">
          <Field label="Transporter" required err={fieldErr.transporter}>
            <select className="form-select" value={form.transporter} onChange={set('transporter')} required>
              <option value="">—</option>
              {transporters.map((t) => <option key={t.id} value={t.id}>{t.code} · {t.name}</option>)}
            </select>
          </Field>
          <Field label="Booking" required err={fieldErr.booking}>
            <select className="form-select" value={form.booking} onChange={(e) => pickBooking(e.target.value)} required>
              <option value="">—</option>
              {bookings
                .filter((b) => (!form.transporter || String(b.transporter) === String(form.transporter))
                  && (!['INVOICED', 'SETTLED', 'CANCELLED'].includes(b.status) || String(b.id) === String(row.booking)))
                .map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.reference} · {bookingType(b)} · {b.currency} {fmtMoney(b.total_charge)} · {b.status.replace(/_/g, ' ')}
                  </option>
                ))}
            </select>
          </Field>
          <Field label="Invoice #" required err={fieldErr.invoice_no}>
            <input className="form-control font-mono" value={form.invoice_no} onChange={set('invoice_no')} required />
          </Field>
          <Field label="Invoice date" required>
            <input type="date" className="form-control" value={form.invoice_date} onChange={set('invoice_date')} required />
          </Field>
          <Field label="Due date">
            <input type="date" className="form-control" value={form.due_date} onChange={set('due_date')} />
          </Field>
          <Field label="Currency">
            <select className="form-select" value={form.currency} onChange={set('currency')}>
              <option value="">Functional</option>
              {currencies.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}
            </select>
          </Field>
        </div>

        <h6 className="modal-section-title"><i className="bi bi-cash-coin" aria-hidden="true"></i>Amounts</h6>
        <p className="text-muted-soft" style={{ fontSize: '0.8125rem' }}>
          Enter the full hire charge. Do not subtract fuel, mileage or border fees yourself: costs recorded as taken out
          of the hire charge are subtracted automatically when the invoice is posted.
        </p>
        <div className="form-grid">
          <Field label="Subtotal" required err={fieldErr.subtotal}>
            <input type="number" step="0.01" className="form-control num" value={form.subtotal} onChange={set('subtotal')} required />
          </Field>
          <Field label="Tax total">
            <input type="number" step="0.01" className="form-control num" value={form.tax_total} onChange={set('tax_total')} />
          </Field>
        </div>

        {inbound && !booking.goods_receipt && (
          <div className="alert alert-warning mt-3" role="status">
            This inbound booking has no load linked, so the invoice cannot be posted yet. Receive the fuel, then use
            Link load on the <Link to="/logistics/bookings">Bookings page</Link>.
          </div>
        )}
        {inbound && booking.goods_receipt && (
          <div className="alert alert-info mt-3" role="status">
            Posting adds this hire cost to the stock cost of load {booking.goods_receipt_label}. Do not enter it again as a load cost.
          </div>
        )}
        {booking && form.currency && booking.currency && form.currency !== booking.currency && (
          <div className="alert alert-warning mt-3" role="status">
            The booking is in {booking.currency}. Enter the invoice in the same currency: the server compares the invoice amount
            with the booked charge without converting.
          </div>
        )}

        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}