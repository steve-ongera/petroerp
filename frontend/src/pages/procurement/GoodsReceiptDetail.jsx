/**
 * One load (goods receipt) with its landed cost.   src/pages/procurement/GoodsReceiptDetail.jsx
 * Route: /procurement/receipts/:id
 *   GET  /goods-receipts/:id/            measurements
 *   GET  /goods-receipts/:id/landed/     costs per bucket, per litre and total, in USD or KES
 *   POST /goods-receipts/:id/costs/      add a cost or the own-truck charge
 *   POST /purchase-returns/              send fuel of a tank load back to the supplier
 *
 * Added on this page:
 *   - plain-language summary (supplier price vs what a litre really costs)
 *   - "where the money goes" bar
 *   - receipt checks (delivery note, truck, payee on every cost, costs waiting approval, unpaid costs)
 *   - cost status shown in plain words (Paid / Posted, not paid yet / Waiting for approval)
 *   - payee flagged when missing
 *   - date AND time the receipt was created
 *   - "Return to supplier" for tank loads
 *   - standardized volume shows a dash instead of 0 when it was not entered
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useApp } from '../../context/AppContext';
import api, { errorMessage } from '../../services/api';
import Modal from '../../components/Modal';
import Field from '../../components/Field';
import TableSkeleton from '../../components/TableSkeleton';
import { SectionHeader, SectionBody, KV, EmptyState } from '../../components/PageSection';
import {
  BUCKETS, CurrencySwitch, LoadCostModal, StatBox, litres, money, perLitre, statGrid,
} from '../../components/LandedCosts';

// status of a cost, in plain words: [label, pill colour]
const COST_STATUS = {
  PAID: ['Paid', 'success'],
  POSTED: ['Posted, not paid yet', 'warning'],
  AWAITING_APPROVAL: ['Waiting for approval', 'warning'],
  APPROVED: ['Approved, not posted', 'info'],
  DRAFT: ['Draft', 'neutral'],
  REJECTED: ['Rejected', 'danger'],
};
const costStatus = (s) => COST_STATUS[s] || [String(s || '').replace(/_/g, ' '), 'neutral'];

const BAR_COLORS = ['#4f46e5', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#64748b'];
const num = (v) => Number(v || 0);
const fmtDateTime = (iso) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—');

export default function GoodsReceiptDetail() {
  const { id } = useParams();
  const { activeCompanyObj, notify } = useApp();
  const [grn, setGrn] = useState(null);
  const [row, setRow] = useState(null);
  const [currency, setCurrency] = useState('USD');
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(false);
  const [returning, setReturning] = useState(false);
  const [showHelp, setShowHelp] = useState(false);

  const load = useCallback(async () => {
    setError('');
    try {
      const [receipt, landed] = await Promise.all([
        api.goodsReceipts.get(id),
        api.goodsReceipts.landed(id, currency ? { currency } : {}),
      ]);
      setGrn(receipt); setRow(landed);
    } catch (err) { setError(errorMessage(err)); }
  }, [id, currency]);

  useEffect(() => { load(); }, [load]);

  const ccy = row?.currency;
  const share = (value) => (value != null && num(row?.litres) ? num(value) / num(row.litres) : null);

  const breakdown = useMemo(() => (row ? [
    ['Purchase from supplier', row.supplier_cost],
    ...BUCKETS.map(([key, label]) => [label, row.costs[key]]),
  ] : []), [row]);

  // ------- things worth telling the user, worked out from data already on the page
  const items = row?.items || [];
  const liveItems = items.filter((e) => e.status !== 'REJECTED');
  const noPayee = liveItems.filter((e) => !e.payee && !e.internal);
  const unpaid = liveItems.filter((e) => e.status === 'POSTED' && !e.internal);
  const unpaidTotal = unpaid.reduce((t, e) => t + num(e.amount), 0);
  const waiting = liveItems.filter((e) => e.status === 'AWAITING_APPROVAL');

  const checks = row && grn ? [
    { ok: !!(row.delivery_note || '').trim(), label: 'Delivery note number recorded',
      detail: row.delivery_note ? row.delivery_note : 'Missing. Ask the driver for the supplier delivery note.' },
    { ok: !!row.truck, label: 'Truck recorded', detail: row.truck || 'No truck number was entered when the fuel was received.' },
    { ok: !noPayee.length, label: 'Every added cost says who was paid',
      detail: noPayee.length ? `${noPayee.length} cost(s) have no payee: ${noPayee.map((e) => e.reference).join(', ')}` : 'All costs have a payee.' },
    { ok: !waiting.length, label: 'No costs waiting for approval',
      detail: waiting.length ? `${waiting.length} cost(s) are not in the landed cost yet.` : 'Nothing is waiting.' },
    { ok: !unpaid.length, label: 'All added costs are paid',
      detail: unpaid.length ? `${money(unpaidTotal)} ${ccy} is posted but not paid yet.` : 'Nothing is owing on the added costs.' },
  ] : [];
  const failed = checks.filter((c) => !c.ok).length;

  if (!row || !grn) {
    return error
      ? <div className="alert alert-danger" role="alert">{error} <Link to="/procurement/receipts">Back to receipts</Link></div>
      : <TableSkeleton rows={6} columns={5} />;
  }

  const supplierPer = num(row.supplier_per_litre);
  const landedPer = num(row.landed_per_litre);
  const extraPct = num(row.supplier_cost) > 0 ? (num(row.extra_cost) / num(row.supplier_cost)) * 100 : 0;
  const barParts = breakdown.filter(([, v]) => num(v) > 0);
  const total = num(row.landed_cost);
  const canReturn = row.status === 'POSTED' && !row.direct;

  return (
    <div>
      <div className="page-header">
        <div className="page-header__lead">
          <div className="page-header__text">
            <h1 className="page-title">
              {row.reference} <span className="status-pill status-pill--info">{row.status}</span>
            </h1>
            <p className="page-subtitle">
              {row.supplier_name} · {row.product_name} · {litres(row.litres)} L · {row.truck || 'no truck recorded'}
              {row.truck_type && ` (${row.truck_type === 'OWNED' ? 'our truck' : 'hired'})`}
            </p>
          </div>
        </div>
        <div className="page-header__actions">
          <Link to="/procurement/receipts" className="btn btn-secondary"><i className="bi bi-arrow-left"></i> Receipts</Link>
          <CurrencySwitch value={currency || ccy} onChange={setCurrency} extra={activeCompanyObj?.currency} />
          {row.truck_type === 'OWNED' && !row.direct && (
            <Link to={`/finance/expenses?trip_load=${row.id}`} className="btn btn-secondary">
              <i className="bi bi-fuel-pump"></i> Truck trip cost
            </Link>
          )}
          {canReturn && (
            <button className="btn btn-secondary" onClick={() => setReturning(true)}>
              <i className="bi bi-box-arrow-left"></i> Return to supplier
            </button>
          )}
          {row.status === 'POSTED' && (
            <button className="btn btn-primary" onClick={() => setAdding(true)}>
              <i className="bi bi-plus-lg"></i> Add cost
            </button>
          )}
        </div>
      </div>

      {error && <div className="alert alert-danger" role="alert">{error}</div>}
      {row.warnings.map((w) => <div key={w} className="alert alert-warning" role="alert">{w}</div>)}

      {/* ---------- Plain-language summary ---------- */}
      <div className="alert alert-info" role="status">
        <div>
          The supplier charged <strong>{perLitre(supplierPer)}</strong> {ccy} a litre. After the transport, customs and other
          costs, each litre really costs you <strong>{perLitre(landedPer)}</strong> {ccy}
          {extraPct > 0 && <> (<strong>{extraPct.toFixed(1)}% more</strong> than the supplier price)</>}.
          Never sell this fuel below {perLitre(landedPer)} a litre or you lose money on it.
          {' '}
          <button type="button" className="btn btn-sm btn-outline-secondary" style={{ marginLeft: 8 }} onClick={() => setShowHelp((v) => !v)}>
            {showHelp ? 'Hide explanation' : 'How is this worked out?'}
          </button>
        </div>
        {showHelp && (
          <ul className="mb-0 mt-2" style={{ paddingLeft: '1.1rem' }}>
            <li><strong>Purchase</strong> = litres × the supplier price per litre.</li>
            <li><strong>Added costs</strong> = every extra cost you attached to this load (transport, customs, road charges, offloading, other).</li>
            <li><strong>Landed cost</strong> = purchase + added costs. This is the full cost of the fuel once it has landed with you.</li>
            <li><strong>Per litre</strong> = landed cost ÷ litres. Use this number when you set a selling price.</li>
            <li>Costs still waiting for approval are <em>not</em> counted until they are approved.</li>
          </ul>
        )}
      </div>

      <section className="page-card">
        <SectionHeader first icon="bi-calculator" title="Landed cost" subtitle={`in ${ccy}, without VAT, posted costs only`} />
        <SectionBody>
          <div style={statGrid}>
            <StatBox label="Purchase" value={money(row.supplier_cost)} hint={`${perLitre(row.supplier_per_litre)} per litre`} />
            <StatBox label="Added costs" value={money(row.extra_cost)} hint={extraPct > 0 ? `${extraPct.toFixed(1)}% on top of purchase` : undefined} />
            <StatBox label="Landed cost of this truck" value={money(row.landed_cost)} strong />
            <StatBox label="Landed cost per litre" value={perLitre(row.landed_per_litre)} strong />
          </div>

          {barParts.length > 0 && total > 0 && (
            <div className="mt-3">
              <div className="text-muted-soft" style={{ fontSize: '0.8125rem', marginBottom: 6 }}>Where the money goes</div>
              <div style={{ display: 'flex', height: 14, borderRadius: 7, overflow: 'hidden', background: 'var(--border-color)' }}
                   role="img" aria-label="Share of each part in the landed cost">
                {barParts.map(([label, v], i) => (
                  <div key={label} title={`${label}: ${money(v)} (${((num(v) / total) * 100).toFixed(1)}%)`}
                       style={{ width: `${(num(v) / total) * 100}%`, background: BAR_COLORS[i % BAR_COLORS.length] }} />
                ))}
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 16px', marginTop: 8, fontSize: '0.8125rem' }}>
                {barParts.map(([label, v], i) => (
                  <span key={label}>
                    <span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: 2, marginRight: 6, background: BAR_COLORS[i % BAR_COLORS.length] }} />
                    {label} {((num(v) / total) * 100).toFixed(1)}%
                  </span>
                ))}
              </div>
            </div>
          )}

          {num(row.pending_cost) > 0 && (
            <div className="alert alert-warning mt-3 mb-0">
              {money(row.pending_cost)} {ccy} of costs is waiting for approval and is not in the landed cost yet.{' '}
              <Link to="/approvals">Open Approvals</Link>
            </div>
          )}
          {num(row.own_charge_in_unsold_stock) > 0 && (
            <p className="text-muted-soft mt-3 mb-0" style={{ fontSize: '0.8125rem' }}>
              {money(row.own_charge_in_unsold_stock)} {ccy} of the own-truck charge is still inside unsold stock. It is
              internal profit: your accountant should remove it from stock and truck income when preparing period-end accounts.
            </p>
          )}
        </SectionBody>
        <div className="table-responsive">
          <table className="table table-hover mb-0">
            <thead><tr><th>Part</th><th className="text-right">Per truck</th><th className="text-right">Per litre</th></tr></thead>
            <tbody>
              {breakdown.map(([label, value]) => (
                <tr key={label}>
                  <td>{label}</td>
                  <td className="cell-num">{money(value)}</td>
                  <td className="cell-num">{perLitre(share(value))}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td><strong>Total</strong></td>
                <td className="cell-num"><strong>{money(row.landed_cost)}</strong></td>
                <td className="cell-num"><strong>{perLitre(row.landed_per_litre)}</strong></td>
              </tr>
            </tfoot>
          </table>
        </div>
      </section>

      {/* ---------- Receipt checks ---------- */}
      <section className="page-card">
        <SectionHeader first icon="bi-patch-check" title="Receipt checks"
                       subtitle={failed ? `${failed} thing(s) need attention` : 'Everything looks complete'} />
        <SectionBody>
          <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {checks.map((c) => (
              <li key={c.label} style={{ display: 'flex', gap: 10, padding: '8px 0', borderBottom: '1px solid var(--border-color)' }}>
                <i className={`bi ${c.ok ? 'bi-check-circle-fill text-success' : 'bi-exclamation-triangle-fill text-warning'}`} aria-hidden="true"></i>
                <div>
                  <div className="fw-600">{c.label}</div>
                  <div className="text-muted-soft" style={{ fontSize: '0.8125rem' }}>{c.detail}</div>
                </div>
              </li>
            ))}
          </ul>
        </SectionBody>
      </section>

      <section className="page-card">
        <SectionHeader first icon="bi-receipt" title="Costs on this load" subtitle={`${items.length} record(s)`} />
        {!items.length ? (
          <EmptyState icon="bi-receipt" title="No added costs yet" />
        ) : (
          <div className="table-responsive">
            <table className="table table-hover mb-0">
              <thead>
                <tr>
                  <th>Expense</th><th>Date</th><th>Type</th><th>Paid to</th><th>Description</th>
                  <th className="text-right">Entered</th><th className="text-right">In {ccy}</th><th>Status</th>
                </tr>
              </thead>
              <tbody>
                {items.map((e) => {
                  const [label, tone] = costStatus(e.status);
                  return (
                    <tr key={e.id}>
                      <td className="cell-mono">{e.reference}</td>
                      <td>{e.date}</td>
                      <td>{e.category}{e.internal && <span className="badge badge-neutral ms-1">internal</span>}</td>
                      <td>
                        {e.payee
                          ? e.payee
                          : e.internal
                            ? <span className="text-muted-soft">Own truck (no cash)</span>
                            : <span className="status-pill status-pill--warning">Not recorded</span>}
                      </td>
                      <td>{e.description}</td>
                      <td className="cell-num">{e.currency} {money(e.original_amount)}</td>
                      <td className="cell-num">{money(e.amount)}</td>
                      <td><span className={`status-pill status-pill--${tone}`}>{label}</span></td>
                    </tr>
                  );
                })}
              </tbody>
              {unpaid.length > 0 && (
                <tfoot>
                  <tr>
                    <td colSpan={6}><strong>Owing on these costs (posted, not paid yet)</strong></td>
                    <td className="cell-num"><strong>{money(unpaidTotal)}</strong></td>
                    <td></td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        )}
        {unpaid.length > 0 && (
          <SectionBody>
            <p className="text-muted-soft mb-0" style={{ fontSize: '0.8125rem' }}>
              Unpaid costs are paid from <Link to="/finance/payments">Payments</Link>.
              {row.direct && row.shipment ? ' This load went straight to a customer, so pick its shipment under New payment.' : ''}
            </p>
          </SectionBody>
        )}
      </section>

      <section className="page-card">
        <SectionHeader first icon="bi-info-circle" title="Receipt details" />
        <SectionBody>
          <KV items={[
            ['Receipt date', row.date],
            ['Recorded on', fmtDateTime(grn.created_at)],
            ['Purchase order', <Link key="po" to={`/procurement/purchase-orders/${row.purchase_order}`}>{row.purchase_order_reference}</Link>],
            ['Went to', row.direct
              ? <Link key="sh" to={`/logistics/shipments/${row.shipment}`}>Straight to customer · {row.shipment_reference}</Link>
              : `Tank ${row.tank_code}`],
            ['Litres still in tank (this load)', row.litres_left == null ? 'not tracked for old receipts' : litres(row.litres_left)],
            ['Delivery note', row.delivery_note || '—'],
            ['Observed volume (L)', litres(grn.observed_volume)],
            ['Standardized volume (L)', num(grn.standardized_volume) > 0 ? litres(grn.standardized_volume) : '—'],
            ['Litres used for the cost', litres(grn.quantity)],
            ['Quantity basis', grn.volume_basis],
            ['Temperature (°C)', grn.temperature_c ?? '—'],
            ['Density', grn.density ?? '—'],
          ]} />
        </SectionBody>
      </section>

      {adding && (
        <LoadCostModal
          load={row}
          onClose={() => setAdding(false)}
          onDone={(expense) => {
            setAdding(false);
            notify(expense.status === 'AWAITING_APPROVAL' ? 'Saved. It will post when approved.' : 'Cost added and posted.', 'success');
            load();
          }}
        />
      )}
      {returning && (
        <ReturnModal
          row={row}
          grn={grn}
          onClose={() => setReturning(false)}
          onDone={() => { setReturning(false); notify('Fuel returned to the supplier.', 'success'); load(); }}
        />
      )}
    </div>
  );
}

/** Send fuel of a tank load back to the supplier (stock goes down, the supplier is owed less). */
function ReturnModal({ row, grn, onClose, onDone }) {
  const max = row.litres_left == null ? num(grn.quantity) : num(row.litres_left);
  const [qty, setQty] = useState('');
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e) => {
    e.preventDefault(); setError('');
    const q = Number(qty);
    if (!(q > 0)) { setError('Enter how many litres go back.'); return; }
    if (q > max) { setError(`You can return at most ${litres(max)} L: that is what is still in the tank from this load.`); return; }
    if (!reason.trim()) { setError('Write why the fuel is going back (for example: wrong product or contaminated).'); return; }
    if (!window.confirm(`Return ${litres(q)} L of ${row.reference} to ${row.supplier_name}? This takes the fuel out of the tank and cannot be undone here.`)) return;
    setBusy(true);
    try {
      await api.purchaseReturns.create({ goods_receipt: grn.id, quantity: String(q), return_date: date, reason: reason.trim() });
      onDone();
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title={`Return ${row.reference} to supplier`}
      subtitle={`${row.supplier_name} · ${row.product_name}`}
      icon="bi-box-arrow-left"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="returnForm" disabled={busy}>
            <i className="bi bi-check2-circle"></i>{busy ? 'Working...' : 'Return fuel'}
          </button>
        </>
      }
    >
      <form id="returnForm" onSubmit={submit}>
        <div className="alert alert-info" role="status">
          Still in the tank from this load: <strong>{litres(max)} L</strong>. Only fuel that is still in the tank can go back.
          Extra costs you already paid (transport, customs) stay as a cost and are not refunded by the supplier.
        </div>
        <div className="form-grid">
          <Field label="Litres to return" required>
            <input type="number" step="0.001" min="0.001" max={max} className="form-control num" value={qty}
                   onChange={(e) => setQty(e.target.value)} required />
          </Field>
          <Field label="Return date" required>
            <input type="date" className="form-control" value={date} onChange={(e) => setDate(e.target.value)} required />
          </Field>
          <Field label="Reason" required span>
            <input className="form-control" value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
        </div>
        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}