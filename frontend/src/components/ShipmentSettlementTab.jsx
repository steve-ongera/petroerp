/**
 * Shipment "Invoices & Ledger" tab: the paperwork behind one shipment, fully computed by the server.
 *
 *   1. Checks            journals balance, invoices agree with the statement, everything paid
 *   2. Invoices          sales invoice, supplier (Galana) invoice, haulier (Mara) invoice: total, paid, outstanding
 *   3. Computation       revenue - costs = profit, the way a manual sheet would show it
 *   4. Cash              what came in and what went out, and for which document
 *   5. Ledger entries    every journal, debit and credit, with its purpose in plain language
 *   6. Accounts          which account received and gave what (T-account summary + its system role)
 *
 * Downloads: PDF (QR code + verification code, see utils/settlementPdf.js) and Excel (real formulas, from the server).
 * Read only: nothing here posts or changes a record.
 */
import { Fragment, useCallback, useEffect, useState } from 'react';
import { useApp, useAuth } from '../context/AppContext';
import api, { errorMessage } from '../services/api';
import TableSkeleton from './TableSkeleton';

const DASH = '\u2014';
const num = (v) => Number(v || 0);
const money = (v) => num(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const moneyOrBlank = (v) => (num(v) === 0 ? '' : money(v));
const label = (s) => (s || '').replace(/_/g, ' ');

const pill = (s) => {
  if (['PAID', 'POSTED', 'APPROVED'].includes(s)) return 'status-pill--success';
  if (['PART_PAID', 'AWAITING_APPROVAL'].includes(s)) return 'status-pill--warning';
  if (['REVERSED', 'REJECTED', 'CANCELLED'].includes(s)) return 'status-pill--danger';
  return 'status-pill--neutral';
};

const Section = ({ icon, title, subtitle, first, children, actions }) => (
  <section className="page-card">
    <div className="table-wrap__header" style={first ? undefined : undefined}>
      <span className="panel-title"><i className={`bi ${icon} text-brand`}></i>{title}</span>
      {subtitle && <span className="chart-card__subtitle">{subtitle}</span>}
      {actions}
    </div>
    {children}
  </section>
);

const Empty = ({ text }) => (
  <div className="empty-state"><i className="bi bi-inbox"></i><p className="text-muted-soft">{text}</p></div>
);

export default function ShipmentSettlementTab({ shipment }) {
  const { notify } = useApp();
  const { user } = useAuth();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');          // '' | pdf | xlsx
  const [open, setOpen] = useState({});          // expanded invoice lines

  const load = useCallback(async () => {
    setError('');
    try { setData(await api.shipments.settlement(shipment.id)); }
    catch (e) { setError(errorMessage(e)); }
  }, [shipment.id]);

  useEffect(() => { load(); }, [load, shipment.updated_at, shipment.status]);

  const downloadPdf = async () => {
    if (!data) return;
    setBusy('pdf');
    try {
      const { buildSettlementPdf } = await import('../utils/settlementPdf');   // loaded only when needed
      const role = user?.role_name || user?.role || '';
      const who = [user?.name || user?.username, role && `(${role})`].filter(Boolean).join(' ');
      const { doc, number } = await buildSettlementPdf(data, { generatedBy: who });
      doc.save(`Settlement_${data.shipment.reference}_${number}.pdf`);
    } catch (e) {
      console.error('Settlement PDF error:', e);
      notify('Failed to generate the PDF.', 'error');
    } finally { setBusy(''); }
  };

  const downloadXlsx = async () => {
    setBusy('xlsx');
    try { await api.shipments.exportSettlement(shipment.id); }
    catch (e) { notify(errorMessage(e), 'error'); }
    finally { setBusy(''); }
  };

  if (error) {
    return (
      <div className="alert alert-danger" role="alert">
        <span style={{ flex: 1 }}>{error}</span>
        <button type="button" className="btn btn-sm btn-outline-danger" onClick={load}>Try again</button>
      </div>
    );
  }
  if (!data) return <section className="page-card"><TableSkeleton rows={8} columns={6} /></section>;

  const { documents, expenses, cash, cash_summary: sums, journals, accounts, computation: fin, checks, document_totals: totals } = data;
  const ccy = data.shipment.currency;
  const totDr = accounts.reduce((t, a) => t + num(a.debit), 0);
  const totCr = accounts.reduce((t, a) => t + num(a.credit), 0);

  return (
    <>
      {/* ---------------------------------------------------------------- actions + checks */}
      <Section
        icon="bi-journal-check" title="Settlement Pack"
        subtitle={`${documents.length} document${documents.length !== 1 ? 's' : ''} \u00b7 ${journals.length} journal${journals.length !== 1 ? 's' : ''}`}
        actions={(
          <span className="row-actions">
            <button className="btn btn-sm btn-secondary" onClick={load} disabled={!!busy}><i className="bi bi-arrow-clockwise"></i> Refresh</button>
            <button className="btn btn-sm btn-secondary" onClick={downloadXlsx} disabled={!!busy}>
              <i className="bi bi-file-earmark-excel"></i> {busy === 'xlsx' ? 'Preparing...' : 'Excel'}
            </button>
            <button className="btn btn-sm btn-primary" onClick={downloadPdf} disabled={!!busy}>
              <i className="bi bi-file-earmark-pdf"></i> {busy === 'pdf' ? 'Preparing...' : 'Download PDF'}
            </button>
          </span>
        )}
      >
        <div style={{ padding: '1rem 1.25rem' }}>
          {data.warnings.map((w) => <div key={w} className="alert alert-warning" role="status">{w}</div>)}
          <div className="table-responsive">
            <table className="table table-sm mb-0">
              <thead><tr><th>Check</th><th>Result</th><th>Detail</th></tr></thead>
              <tbody>
                {checks.map((c) => (
                  <tr key={c.label}>
                    <td className="cell-name">{c.label}</td>
                    <td><span className={`status-pill ${c.ok ? 'status-pill--success' : 'status-pill--warning'}`}>{c.ok ? 'OK' : 'Review'}</span></td>
                    <td className="text-muted-soft">{c.detail || DASH}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data.notes.map((t) => <p key={t} className="text-muted-soft mt-2 mb-0" style={{ fontSize: '0.8125rem' }}>{t}</p>)}
        </div>
      </Section>

      {/* ---------------------------------------------------------------- invoices */}
      <Section icon="bi-receipt" title="Invoices" subtitle="What was billed to the customer and by the supplier and haulier">
        {documents.length === 0 ? <Empty text="No invoices linked to this shipment yet." /> : (
          <div className="table-wrap"><div className="table-responsive">
            <table className="table table-hover mb-0">
              <thead>
                <tr><th></th><th>Document</th><th>Number</th><th>Party</th><th>Date</th><th>Due</th><th className="text-right">Total</th>
                  <th className="text-right">Paid</th><th className="text-right">Outstanding</th><th>Status</th><th>Journal</th></tr>
              </thead>
              <tbody>
                {documents.map((d) => {
                  const k = `${d.kind}-${d.id}`;
                  return (
                    <Fragment key={k}>
                      <tr>
                        <td>
                          <button type="button" className="btn btn-icon" aria-label="Show lines" onClick={() => setOpen((o) => ({ ...o, [k]: !o[k] }))}>
                            <i className={`bi ${open[k] ? 'bi-chevron-down' : 'bi-chevron-right'}`}></i>
                          </button>
                        </td>
                        <td className="cell-name">{d.label}</td>
                        <td className="cell-mono text-brand fw-600">{d.number}</td>
                        <td>{d.party}</td>
                        <td>{d.date || DASH}</td>
                        <td>{d.due_date || DASH}</td>
                        <td className="cell-num">{d.currency} {money(d.total)}</td>
                        <td className="cell-num">{money(d.paid)}</td>
                        <td className="cell-num"><strong>{money(d.outstanding)}</strong></td>
                        <td><span className={`status-pill ${pill(d.status)}`}>{label(d.status)}</span></td>
                        <td className="cell-mono">{d.journal || DASH}</td>
                      </tr>
                      {open[k] && (
                        <tr>
                          <td></td>
                          <td colSpan={10}>
                            <table className="table table-sm mb-0">
                              <thead><tr><th>Item</th><th className="text-right">Quantity</th><th className="text-right">Price</th><th className="text-right">Amount</th></tr></thead>
                              <tbody>
                                {d.lines.map((l, i) => (
                                  <tr key={i}>
                                    <td>{l.description}</td>
                                    <td className="cell-num">{num(l.quantity).toLocaleString()}</td>
                                    <td className="cell-num">{num(l.unit_price).toFixed(4)}</td>
                                    <td className="cell-num">{money(l.amount)}</td>
                                  </tr>
                                ))}
                                {num(d.tax_total) > 0 && <tr><td colSpan={3} className="text-right">Tax</td><td className="cell-num">{money(d.tax_total)}</td></tr>}
                                {num(d.deducted) > 0 && <tr><td colSpan={3} className="text-right">Costs we paid for the truck (taken out)</td><td className="cell-num">{money(d.deducted)}</td></tr>}
                              </tbody>
                            </table>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
              {totals.length > 0 && (
                <tfoot>
                  {totals.map((t) => (
                    <tr key={t.kind}>
                      <td></td><td colSpan={5}><strong>{t.label} ({t.count})</strong></td>
                      <td className="cell-num"><strong>{t.currency} {money(t.total)}</strong></td>
                      <td className="cell-num"><strong>{money(t.paid)}</strong></td>
                      <td className="cell-num"><strong>{money(t.outstanding)}</strong></td>
                      <td colSpan={2}></td>
                    </tr>
                  ))}
                </tfoot>
              )}
            </table>
          </div></div>
        )}
      </Section>

      {/* ---------------------------------------------------------------- computation */}
      <Section icon="bi-calculator" title="How the result is worked out" subtitle={`in ${ccy}`}>
        {!fin ? <Empty text="The money statement could not be calculated." /> : (
          <div className="table-wrap"><div className="table-responsive">
            <table className="table mb-0">
              <thead><tr><th>Section</th><th>Item (quantity x price)</th><th>Source</th><th>Status</th><th className="text-right">Amount</th></tr></thead>
              <tbody>
                {fin.rows.map((r, i) => (
                  <tr key={i}>
                    <td className="cell-name">{r.section}</td><td>{r.item}</td><td className="text-muted-soft">{r.source}</td>
                    <td>{r.status ? label(r.status) : DASH}</td><td className="cell-num">{money(r.amount)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr><td colSpan={4}><strong>Total cost</strong></td><td className="cell-num"><strong>{money(fin.total_cost)}</strong></td></tr>
                <tr><td colSpan={4}><strong>Profit = revenue - total cost ({num(fin.margin_pct).toFixed(2)}%)</strong></td>
                  <td className="cell-num" style={num(fin.profit) < 0 ? { color: '#b42318' } : undefined}><strong>{money(fin.profit)}</strong></td></tr>
                <tr><td colSpan={4}>Cost per litre = total cost / {num(fin.litres).toLocaleString()} L</td><td className="cell-num">{num(fin.cost_per_litre).toFixed(4)}</td></tr>
              </tfoot>
            </table>
          </div></div>
        )}
      </Section>

      {/* ---------------------------------------------------------------- cash */}
      <Section icon="bi-cash-stack" title="Cash received and paid" subtitle={`${cash.length} movement${cash.length !== 1 ? 's' : ''}`}>
        {cash.length === 0 ? <Empty text="No cash has moved on this shipment yet." /> : (
          <div className="table-wrap"><div className="table-responsive">
            <table className="table table-hover mb-0">
              <thead><tr><th>Direction</th><th>Date</th><th>Reference</th><th>Method</th><th>Account</th><th>For document</th><th className="text-right">Amount</th><th>Status</th></tr></thead>
              <tbody>
                {cash.map((c, i) => (
                  <tr key={i} style={c.counts ? undefined : { opacity: 0.55 }}>
                    <td><span className={`status-pill ${c.direction === 'RECEIPT' ? 'status-pill--success' : 'status-pill--neutral'}`}>{c.direction === 'RECEIPT' ? 'Received' : 'Paid'}</span></td>
                    <td>{c.date}</td><td className="cell-mono">{c.reference}</td><td>{label(c.method)}</td><td>{c.account || DASH}</td>
                    <td className="cell-mono">{c.document}</td><td className="cell-num">{c.currency} {money(c.amount)}</td>
                    <td><span className={`status-pill ${pill(c.status)}`}>{label(c.status)}</span></td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                {sums.map((s) => (
                  <Fragment key={s.currency}>
                    <tr><td colSpan={6}>Received ({s.currency})</td><td className="cell-num">{money(s.received)}</td><td></td></tr>
                    <tr><td colSpan={6}>Paid out ({s.currency})</td><td className="cell-num">{money(s.paid)}</td><td></td></tr>
                    <tr><td colSpan={6}><strong>Net cash = received - paid ({s.currency})</strong></td><td className="cell-num"><strong>{money(s.net)}</strong></td><td></td></tr>
                  </Fragment>
                ))}
              </tfoot>
            </table>
          </div></div>
        )}
      </Section>

      {/* ---------------------------------------------------------------- journals */}
      <Section icon="bi-journal-text" title="Ledger entries (debit and credit)" subtitle={`${journals.length} journal${journals.length !== 1 ? 's' : ''}`}>
        {journals.length === 0 ? <Empty text="No ledger entries yet. They appear as invoices, costs and payments are posted." /> : journals.map((j) => (
          <div key={j.id} style={{ padding: '0.75rem 1.25rem', borderTop: '1px solid var(--border-color)' }}>
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'baseline' }}>
              <strong className="cell-mono text-brand">{j.reference}</strong>
              <span>{j.date}</span>
              <span className="cell-name">{j.title}{j.source_ref ? ` \u00b7 ${j.source_ref}` : ''}</span>
              <span className={`status-pill ${pill(j.status)}`}>{label(j.status)}</span>
              {j.reverses && <span className="text-muted-soft">reverses {j.reverses}</span>}
            </div>
            {j.explain && <div className="text-muted-soft" style={{ fontSize: '0.8125rem', margin: '0.25rem 0 0.5rem' }}>{j.explain}</div>}
            <div className="table-responsive">
              <table className="table table-sm mb-0">
                <thead><tr><th>Code</th><th>Account</th><th>Narration</th><th className="text-right">Debit</th><th className="text-right">Credit</th></tr></thead>
                <tbody>
                  {j.lines.map((l, i) => (
                    <tr key={i}>
                      <td className="cell-mono">{l.code}</td><td>{l.name}</td><td className="text-muted-soft">{l.narration || DASH}</td>
                      <td className="cell-num">{moneyOrBlank(l.debit)}</td><td className="cell-num">{moneyOrBlank(l.credit)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr><td colSpan={3}><strong>Total</strong></td><td className="cell-num"><strong>{money(j.total_debit)}</strong></td><td className="cell-num"><strong>{money(j.total_credit)}</strong></td></tr>
                </tfoot>
              </table>
            </div>
          </div>
        ))}
      </Section>

      {/* ---------------------------------------------------------------- accounts */}
      <Section icon="bi-diagram-3" title="Which account did what" subtitle="All entries above, added up by account">
        {accounts.length === 0 ? <Empty text="No accounts touched yet." /> : (
          <div className="table-wrap"><div className="table-responsive">
            <table className="table table-hover mb-0">
              <thead><tr><th>Code</th><th>Account</th><th>Type</th><th>Role in the system</th><th className="text-right">Debit</th><th className="text-right">Credit</th><th className="text-right">Balance</th></tr></thead>
              <tbody>
                {accounts.map((a) => (
                  <tr key={a.code}>
                    <td className="cell-mono">{a.code}</td><td className="cell-name">{a.name}</td><td>{label(a.type)}</td>
                    <td className="text-muted-soft">{a.role || DASH}</td>
                    <td className="cell-num">{moneyOrBlank(a.debit)}</td><td className="cell-num">{moneyOrBlank(a.credit)}</td>
                    <td className="cell-num">{money(Math.abs(num(a.balance)))} {a.side}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={4}><strong>Total</strong></td>
                  <td className="cell-num"><strong>{money(totDr)}</strong></td><td className="cell-num"><strong>{money(totCr)}</strong></td>
                  <td className="cell-num"><strong>{Math.abs(totDr - totCr) < 0.005 ? 'Balanced' : 'Out of balance'}</strong></td>
                </tr>
              </tfoot>
            </table>
          </div></div>
        )}
      </Section>

      {expenses.length > 0 && (
        <Section icon="bi-receipt-cutoff" title="Costs recorded on the shipment" subtitle={`${expenses.length} cost${expenses.length !== 1 ? 's' : ''}`}>
          <div className="table-wrap"><div className="table-responsive">
            <table className="table table-hover mb-0">
              <thead><tr><th>Reference</th><th>Date</th><th>Category</th><th>Description</th><th className="text-right">Total</th><th className="text-right">Paid</th><th>How settled</th><th>Status</th></tr></thead>
              <tbody>
                {expenses.map((e) => (
                  <tr key={e.id}>
                    <td className="cell-mono text-brand fw-600">{e.reference}</td><td>{e.date}</td><td>{e.category}</td>
                    <td className="text-truncate" style={{ maxWidth: 240 }}>{e.description}</td>
                    <td className="cell-num">{e.currency} {money(e.total)}</td><td className="cell-num">{money(e.paid)}</td>
                    <td>{e.internal_charge ? 'Internal charge (no cash)' : e.via_invoice ? 'Through the haulier invoice' : e.method === 'CREDIT' ? 'On credit (pay later)' : `Paid by ${label(e.method).toLowerCase()}`}</td>
                    <td><span className={`status-pill ${pill(e.status)}`}>{label(e.status)}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div></div>
        </Section>
      )}
    </>
  );
}