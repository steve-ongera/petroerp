/**
 * One load (goods receipt) with its landed cost.   NEW: src/pages/procurement/GoodsReceiptDetail.jsx
 * Route: /procurement/receipts/:id
 *   GET  /goods-receipts/:id/            measurements
 *   GET  /goods-receipts/:id/landed/     costs per bucket, per litre and total, in USD or KES
 *   POST /goods-receipts/:id/costs/      add a cost or the own-truck charge
 */
import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useApp } from '../../context/AppContext';
import api, { errorMessage } from '../../services/api';
import TableSkeleton from '../../components/TableSkeleton';
import { SectionHeader, SectionBody, KV, EmptyState } from '../../components/PageSection';
import {
  BUCKETS, CurrencySwitch, LoadCostModal, StatBox, litres, money, perLitre, statGrid,
} from '../../components/LandedCosts';

export default function GoodsReceiptDetail() {
  const { id } = useParams();
  const { activeCompanyObj, notify } = useApp();
  const [grn, setGrn] = useState(null);
  const [row, setRow] = useState(null);
  const [currency, setCurrency] = useState('');
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(false);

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

  if (!row || !grn) {
    return error
      ? <div className="alert alert-danger" role="alert">{error} <Link to="/procurement/receipts">Back to receipts</Link></div>
      : <TableSkeleton rows={6} columns={5} />;
  }
  const ccy = row.currency;
  const share = (value) => (value != null && Number(row.litres) ? Number(value) / Number(row.litres) : null);
  const breakdown = [
    ['Purchase from supplier', row.supplier_cost],
    ...BUCKETS.map(([key, label]) => [label, row.costs[key]]),
  ];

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
          {row.status === 'POSTED' && (
            <button className="btn btn-primary" onClick={() => setAdding(true)}>
              <i className="bi bi-plus-lg"></i> Add cost
            </button>
          )}
        </div>
      </div>

      {error && <div className="alert alert-danger" role="alert">{error}</div>}
      {row.warnings.map((w) => <div key={w} className="alert alert-warning" role="alert">{w}</div>)}

      <section className="page-card">
        <SectionHeader first icon="bi-calculator" title="Landed cost" subtitle={`in ${ccy}, without VAT, posted costs only`} />
        <SectionBody>
          <div style={statGrid}>
            <StatBox label="Purchase" value={money(row.supplier_cost)} hint={`${perLitre(row.supplier_per_litre)} per litre`} />
            <StatBox label="Added costs" value={money(row.extra_cost)} />
            <StatBox label="Landed cost of this truck" value={money(row.landed_cost)} strong />
            <StatBox label="Landed cost per litre" value={perLitre(row.landed_per_litre)} strong />
          </div>
          {Number(row.pending_cost) > 0 && (
            <div className="alert alert-warning mt-3 mb-0">
              {money(row.pending_cost)} {ccy} of costs is waiting for approval and is not in the landed cost yet.{' '}
              <Link to="/approvals">Open Approvals</Link>
            </div>
          )}
          {Number(row.own_charge_in_unsold_stock) > 0 && (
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

      <section className="page-card">
        <SectionHeader first icon="bi-receipt" title="Costs on this load" subtitle={`${row.items.length} record(s)`} />
        {!row.items.length ? (
          <EmptyState icon="bi-receipt" title="No added costs yet" />
        ) : (
          <div className="table-responsive">
            <table className="table table-hover mb-0">
              <thead>
                <tr>
                  <th>Expense</th><th>Date</th><th>Type</th><th>Payee</th><th>Description</th>
                  <th className="text-right">Entered</th><th className="text-right">In {ccy}</th><th>Status</th>
                </tr>
              </thead>
              <tbody>
                {row.items.map((e) => (
                  <tr key={e.id}>
                    <td className="cell-mono">{e.reference}</td>
                    <td>{e.date}</td>
                    <td>{e.category}{e.internal && <span className="badge badge-neutral ms-1">internal</span>}</td>
                    <td>{e.payee || '—'}</td>
                    <td>{e.description}</td>
                    <td className="cell-num">{e.currency} {money(e.original_amount)}</td>
                    <td className="cell-num">{money(e.amount)}</td>
                    <td><span className="status-pill status-pill--info">{e.status.replace(/_/g, ' ')}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="page-card">
        <SectionHeader first icon="bi-info-circle" title="Receipt details" />
        <SectionBody>
          <KV items={[
            ['Receipt date', row.date],
            ['Purchase order', <Link key="po" to={`/procurement/purchase-orders/${row.purchase_order}`}>{row.purchase_order_reference}</Link>],
            ['Went to', row.direct
              ? <Link key="sh" to={`/logistics/shipments/${row.shipment}`}>Straight to customer · {row.shipment_reference}</Link>
              : `Tank ${row.tank_code}`],
            ['Litres still in tank (this load)', row.litres_left == null ? 'not tracked for old receipts' : litres(row.litres_left)],
            ['Delivery note', row.delivery_note || '—'],
            ['Observed volume (L)', litres(grn.observed_volume)],
            ['Standardized volume (L)', grn.standardized_volume ? litres(grn.standardized_volume) : '—'],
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
    </div>
  );
}