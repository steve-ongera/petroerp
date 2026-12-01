/**
 * Truck account (our own truck).   NEW: src/pages/logistics/VehicleDetail.jsx
 *
 *   /vehicles/:id/account/
 *
 * Per trip:   net = transport charge - mileage - fuel - repairs & maintenance - others
 * Every figure comes from the server. Only POSTED and PAID expenses are counted.
 */
import { Fragment, useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useAuth, useApp } from '../../context/AppContext';
import api, { errorMessage } from '../../services/api';
import TableSkeleton from '../../components/TableSkeleton';
import { CurrencySwitch, StatBox, litres, money, statGrid } from '../../components/LandedCosts';

const KIND = { INBOUND: 'Bringing a load in', DIRECT: 'Supplier to customer', DELIVERY: 'Delivery to customer' };
const COLUMNS = [['charge', 'Transport charge'], ['mileage', 'Mileage'], ['fuel', 'Fuel'], ['repairs', 'R&M'], ['others', 'Others']];
const COLUMN_LABEL = Object.fromEntries(COLUMNS);

const Net = ({ value }) => (
  <strong style={{ color: Number(value) < 0 ? 'var(--danger, #b42318)' : undefined }}>{money(value)}</strong>
);

function Items({ items, currency }) {
  if (!items.length) return <span className="text-muted-soft">Nothing recorded yet.</span>;
  return (
    <table className="table table-sm mb-0">
      <thead><tr><th>Expense</th><th>Date</th><th>Column</th><th>Category / description</th><th className="text-right">As entered</th><th className="text-right">{currency}</th></tr></thead>
      <tbody>
        {items.map((i) => (
          <tr key={i.id}>
            <td className="cell-mono">{i.reference}</td>
            <td>{i.date}</td>
            <td>{COLUMN_LABEL[i.column]}</td>
            <td>{i.category}{i.description && <span className="text-muted-soft"> · {i.description}</span>}</td>
            <td className="cell-num">{i.currency} {money(i.original_amount)}</td>
            <td className="cell-num">{money(i.amount)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default function VehicleDetail() {
  const { id } = useParams();
  const { can } = useAuth();
  const { activeCompanyObj } = useApp();
  const [data, setData] = useState(null);
  const [currency, setCurrency] = useState('');   // '' = the company's own currency
  const [dates, setDates] = useState({ date_from: '', date_to: '' });
  const [open, setOpen] = useState({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const query = {};
      if (currency) query.currency = currency;
      if (dates.date_from) query.date_from = dates.date_from;
      if (dates.date_to) query.date_to = dates.date_to;
      setData(await api.vehicles.account(id, query));
    } catch (err) { setError(errorMessage(err)); }
    finally { setLoading(false); }
  }, [id, currency, dates.date_from, dates.date_to]);

  useEffect(() => { load(); }, [load]);

  const toggle = (key) => setOpen((o) => ({ ...o, [key]: !o[key] }));
  const v = data?.vehicle;
  const t = data?.totals;
  const showGeneral = data && (data.general.items.length > 0);

  return (
    <div>
      <div className="page-header">
        <div className="page-header__lead">
          <Link to="/logistics/vehicles" className="btn btn-icon" aria-label="Back to vehicles"><i className="bi bi-arrow-left"></i></Link>
          <div className="page-header__text">
            <h1 className="page-title">{v ? `Truck account · ${v.registration_number}` : 'Truck account'}</h1>
            <p className="page-subtitle">
              {v ? [v.make, v.model].filter(Boolean).join(' ') : ''} Net = transport charge − mileage − fuel − R&amp;M − others
            </p>
          </div>
        </div>
        <div className="page-header__actions">
          <CurrencySwitch value={data?.currency || currency} onChange={setCurrency} extra={activeCompanyObj?.currency} />
          {(can('fleet.edit') || can('expenses.edit') || can('payments.edit')) && (
            <Link className="btn btn-primary" to={`/finance/expenses?vehicle=${id}`}>
              <i className="bi bi-plus-lg"></i> Truck expense (no trip)
            </Link>
          )}
        </div>
      </div>

      {error && (
        <div className="alert alert-danger" role="alert">
          <span style={{ flex: 1 }}>{error}</span>
          <button type="button" className="btn btn-sm btn-outline-danger" onClick={load}>Retry</button>
        </div>
      )}
      {data?.warnings.map((w) => <div key={w} className="alert alert-warning" role="alert">{w}</div>)}
      {data?.pending_expenses > 0 && (
        <div className="alert alert-warning" role="alert">
          <span style={{ flex: 1 }}>{data.pending_expenses} expense(s) for this truck are not posted yet and are not in these figures.</span>
          <Link to="/finance/expenses">Open expenses</Link>
        </div>
      )}
      {Number(data?.cargo_costs_not_counted) > 0 && (
        <div className="alert alert-info" role="alert">
          {data.currency} {money(data.cargo_costs_not_counted)} of cargo costs (for example customs or cess) are recorded against
          this truck. They belong to the fuel or the shipment, so they are not deducted here.
        </div>
      )}

      {t && (
        <section className="page-card" style={{ padding: '.9rem' }}>
          <div style={statGrid}>
            <StatBox label="Trips" value={t.trips} hint={`${litres(t.litres)} litres carried`} />
            <StatBox label={`Transport charge (${data.currency})`} value={money(t.charge)} />
            <StatBox label={`Truck costs (${data.currency})`} value={money(t.costs)} />
            <StatBox label={`Net (${data.currency})`} value={money(t.net)} strong />
          </div>
        </section>
      )}

      <section className="page-card">
        <div className="search-bar">
          <label className="text-muted-soft" htmlFor="va-from">From</label>
          <input id="va-from" type="date" className="form-control" value={dates.date_from}
            onChange={(e) => setDates((d) => ({ ...d, date_from: e.target.value }))} />
          <label className="text-muted-soft" htmlFor="va-to">To</label>
          <input id="va-to" type="date" className="form-control" value={dates.date_to}
            onChange={(e) => setDates((d) => ({ ...d, date_to: e.target.value }))} />
        </div>

        {loading ? (
          <TableSkeleton rows={6} columns={10} />
        ) : !data || (!data.trips.length && !showGeneral) ? (
          <div className="empty-state">
            <i className="bi bi-truck"></i>
            <h6>No trips yet</h6>
            <p>A trip appears when this truck brings in a received load, or is dispatched on a shipment.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr>
                    <th>Date</th><th>Trip</th><th>Route</th><th className="text-right">Litres</th>
                    {COLUMNS.map(([k, label]) => <th key={k} className="text-right">{label}</th>)}
                    <th className="text-right">Net</th>
                  </tr>
                </thead>
                <tbody>
                  {data.trips.map((r) => {
                    const key = r.shipment ? `s${r.shipment}` : `l${r.load}`;
                    return (
                      <Fragment key={key}>
                        <tr>
                          <td>{r.date}</td>
                          <td>
                            <button type="button" className="btn btn-icon" aria-expanded={!!open[key]}
                              aria-label={`Show expenses of ${r.reference}`} onClick={() => toggle(key)}>
                              <i className={`bi ${open[key] ? 'bi-chevron-down' : 'bi-chevron-right'}`}></i>
                            </button>{' '}
                            <Link className="cell-mono text-brand"
                              to={r.shipment ? `/logistics/shipments/${r.shipment}` : `/procurement/receipts/${r.load}`}>
                              {r.reference}
                            </Link>
                            <div className="text-muted-soft">{KIND[r.kind]} · {r.product}</div>
                          </td>
                          <td>{r.route || '—'}</td>
                          <td className="cell-num">{litres(r.litres)}</td>
                          {COLUMNS.map(([k]) => <td key={k} className="cell-num">{money(r[k])}</td>)}
                          <td className="cell-num"><Net value={r.net} /></td>
                        </tr>
                        {open[key] && (
                          <tr><td colSpan={10}><Items items={r.items} currency={data.currency} /></td></tr>
                        )}
                      </Fragment>
                    );
                  })}
                  {showGeneral && (
                    <>
                      <tr>
                        <td>—</td>
                        <td>
                          <button type="button" className="btn btn-icon" aria-expanded={!!open.general}
                            aria-label="Show costs not tied to a trip" onClick={() => toggle('general')}>
                            <i className={`bi ${open.general ? 'bi-chevron-down' : 'bi-chevron-right'}`}></i>
                          </button>{' '}
                          Not tied to a trip
                        </td>
                        <td>—</td><td className="cell-num">—</td>
                        {COLUMNS.map(([k]) => <td key={k} className="cell-num">{money(data.general[k])}</td>)}
                        <td className="cell-num"><Net value={data.general.net} /></td>
                      </tr>
                      {open.general && (
                        <tr><td colSpan={10}><Items items={data.general.items} currency={data.currency} /></td></tr>
                      )}
                    </>
                  )}
                </tbody>
                <tfoot>
                  <tr>
                    <th colSpan={3}>Total · {t.trips} trip(s)</th>
                    <th className="cell-num">{litres(t.litres)}</th>
                    {COLUMNS.map(([k]) => <th key={k} className="cell-num">{money(t[k])}</th>)}
                    <th className="cell-num"><Net value={t.net} /></th>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        )}
      </section>

      <p className="text-muted-soft" style={{ fontSize: '0.8125rem' }}>
        The transport charge is entered once per load (on the received load) or per shipment. Add a trip&apos;s mileage, fuel and
        repairs on the Expenses page: choose &quot;Our truck&apos;s cost on a trip bringing a load in&quot; or the shipment.
      </p>
    </div>
  );
}