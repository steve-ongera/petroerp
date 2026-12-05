/**
 * "What we pay the haulier": the hire charge beside the trip costs taken out of it.
 * Every figure comes from GET /shipments/:id/haulier/ - nothing is calculated here.
 * Pass `data` when the parent already loaded it; otherwise it loads itself.
 */
import { useEffect, useState } from 'react';
import api, { errorMessage } from '../services/api';

export const money = (n, c = '') => {
  if (n == null || n === '') return '—';
  return `${c ? `${c} ` : ''}${Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

export function useHaulier(shipment, expenses, advances) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    api.shipments.haulier(shipment.id)
      .then((d) => { if (alive) { setData(d); setError(''); } })
      .catch((e) => { if (alive) setError(errorMessage(e)); });
    return () => { alive = false; };
  }, [shipment.id, shipment.updated_at, expenses, advances]);
  return { data, error };
}

const where = (i) => {
  if (i.taken_out) return ['status-pill--success', 'Taken out'];
  if (i.status.startsWith('ADVANCE_')) return ['status-pill--warning', 'Trip advance, not yet posted'];
  return ['status-pill--warning', `${i.status.replace(/_/g, ' ')}, not yet posted`];
};

function Figure({ title, value, note, strong }) {
  return (
    <div style={{
      flex: '1 1 11rem', padding: '0.75rem 1rem', borderRadius: 8,
      border: `${strong ? 2 : 1}px solid ${strong ? '#0B1F3A' : 'var(--border-color)'}`,
    }}>
      <div className="kv__label">{title}</div>
      <div style={{ fontSize: strong ? '1.4rem' : '1.15rem', fontWeight: 600 }}>{value}</div>
      {note && <div className="text-muted-soft" style={{ fontSize: '0.75rem' }}>{note}</div>}
    </div>
  );
}

export function HaulierFigures({ data }) {
  const c = data.currency;
  return (
    <>
      <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', padding: '1rem 1.25rem' }}>
        <Figure title={data.invoice ? `Haulier invoice ${data.invoice.number}` : 'Hire charge agreed'} value={money(data.hire_charge, c)} />
        <Figure title="Less: trip costs taken out" value={money(data.taken_out, c)}
                note={Number(data.pending) ? `Plus ${money(data.pending, c)} not yet posted` : undefined} />
        <Figure title="Less: advances and payments" value={money(data.paid, c)} />
        <Figure strong title="We will pay the haulier" value={money(data.to_pay, c)}
                note={Number(data.pending) ? `After all trip costs. Owed on the books today: ${money(data.owed_now, c)}` : undefined} />
      </div>
      {data.warnings.map((w) => <div className="alert alert-danger" role="alert" key={w} style={{ margin: '0 1.25rem 1rem' }}>{w}</div>)}
      {data.items.length === 0 ? (
        <p className="text-muted-soft" style={{ padding: '0 1.25rem 1rem', margin: 0 }}>No trip cost has been taken out of this hire yet.</p>
      ) : (
        <div className="table-responsive">
          <table className="table table-sm mb-0">
            <thead><tr><th>Date</th><th>Reference</th><th>Trip cost</th><th className="text-right">Comes off hire</th><th>Status</th></tr></thead>
            <tbody>
              {data.items.map((i) => (
                <tr key={i.key}>
                  <td>{i.date}</td>
                  <td className="cell-mono">{i.reference}</td>
                  <td>{i.category}{i.description ? `: ${i.description}` : ''}</td>
                  <td className="cell-num">
                    {money(i.amount, c)}
                    {i.original_currency !== c && <div className="text-muted-soft">paid {money(i.original_amount, i.original_currency)}</div>}
                  </td>
                  <td><span className={`status-pill ${where(i)[0]}`}>{where(i)[1]}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

export default function HaulierStatement({ shipment, expenses, advances }) {
  const { data, error } = useHaulier(shipment, expenses, advances);
  return (
    <section className="page-card">
      <div className="table-wrap__header">
        <span className="panel-title"><i className="bi bi-cash-coin text-brand"></i> What we pay the haulier</span>
        {data?.booking && <span className="chart-card__subtitle">{data.booking.reference} · {data.booking.transporter}</span>}
      </div>
      {error && <div className="alert alert-danger" role="alert">{error}</div>}
      {!error && !data && <p className="text-muted-soft" style={{ padding: '1rem 1.25rem', margin: 0 }}>Loading...</p>}
      {data && !data.booking && (
        <p className="text-muted-soft" style={{ padding: '1rem 1.25rem', margin: 0 }}>No truck booking yet. Book it on the Truck & Expenses tab.</p>
      )}
      {data?.booking && <HaulierFigures data={data} />}
    </section>
  );
}