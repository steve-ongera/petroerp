/**
 * Hired transporter account, per truck.   NEW: src/pages/logistics/TransporterDetail.jsx
 *
 *   /transporters/:id/account/
 *
 * Balance we owe = invoiced - paid - credited - advances not yet offset against an invoice.
 * "Not invoiced" = agreed charge of bookings that have no posted invoice yet.
 */
import { Fragment, useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useApp } from '../../context/AppContext';
import api, { errorMessage } from '../../services/api';
import TableSkeleton from '../../components/TableSkeleton';
import { CurrencySwitch, StatBox, litres, money, statGrid } from '../../components/LandedCosts';

const MONEY = [
  ['charge', 'Agreed charge'], ['invoiced', 'Invoiced'], ['paid', 'Paid'], ['credited', 'Credited'],
  ['unapplied_advance', 'Advance not offset'], ['balance', 'Balance we owe'], ['not_invoiced', 'Not invoiced yet'],
];

export default function TransporterDetail() {
  const { id } = useParams();
  const { activeCompanyObj } = useApp();
  const [data, setData] = useState(null);
  const [currency, setCurrency] = useState('');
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
      setData(await api.transporters.account(id, query));
    } catch (err) { setError(errorMessage(err)); }
    finally { setLoading(false); }
  }, [id, currency, dates.date_from, dates.date_to]);

  useEffect(() => { load(); }, [load]);

  const t = data?.totals;

  return (
    <div>
      <div className="page-header">
        <div className="page-header__lead">
          <Link to="/logistics/transporters" className="btn btn-icon" aria-label="Back to transporters"><i className="bi bi-arrow-left"></i></Link>
          <div className="page-header__text">
            <h1 className="page-title">{data ? `Transporter account · ${data.transporter.name}` : 'Transporter account'}</h1>
            <p className="page-subtitle">Hired trucks: trips, charges, invoices, payments and advances</p>
          </div>
        </div>
        <div className="page-header__actions">
          <CurrencySwitch value={data?.currency || currency} onChange={setCurrency} extra={activeCompanyObj?.currency} />
        </div>
      </div>

      {error && (
        <div className="alert alert-danger" role="alert">
          <span style={{ flex: 1 }}>{error}</span>
          <button type="button" className="btn btn-sm btn-outline-danger" onClick={load}>Retry</button>
        </div>
      )}
      {data?.warnings.map((w) => <div key={w} className="alert alert-warning" role="alert">{w}</div>)}

      {t && (
        <section className="page-card" style={{ padding: '.9rem' }}>
          <div style={statGrid}>
            <StatBox label="Trips" value={t.trips} hint={`${litres(t.litres)} litres booked`} />
            <StatBox label={`Invoiced (${data.currency})`} value={money(t.invoiced)} hint={`Paid ${money(t.paid)}`} />
            <StatBox label={`Balance we owe (${data.currency})`} value={money(t.balance)} strong />
            <StatBox label={`Not invoiced yet (${data.currency})`} value={money(t.not_invoiced)} />
          </div>
        </section>
      )}

      <section className="page-card">
        <div className="search-bar">
          <label className="text-muted-soft" htmlFor="ta-from">Booked from</label>
          <input id="ta-from" type="date" className="form-control" value={dates.date_from}
            onChange={(e) => setDates((d) => ({ ...d, date_from: e.target.value }))} />
          <label className="text-muted-soft" htmlFor="ta-to">To</label>
          <input id="ta-to" type="date" className="form-control" value={dates.date_to}
            onChange={(e) => setDates((d) => ({ ...d, date_to: e.target.value }))} />
        </div>

        {loading ? (
          <TableSkeleton rows={5} columns={10} />
        ) : !data?.trucks.length ? (
          <div className="empty-state">
            <i className="bi bi-truck"></i>
            <h6>No bookings to show</h6>
            <p>Draft and cancelled bookings are not counted.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr>
                    <th>Truck</th><th className="text-right">Trips</th><th className="text-right">Litres</th>
                    {MONEY.map(([k, label]) => <th key={k} className="text-right">{label}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {data.trucks.map((truck) => (
                    <Fragment key={truck.truck}>
                      <tr>
                        <td>
                          <button type="button" className="btn btn-icon" aria-expanded={!!open[truck.truck]}
                            aria-label={`Show bookings of ${truck.registration_number}`}
                            onClick={() => setOpen((o) => ({ ...o, [truck.truck]: !o[truck.truck] }))}>
                            <i className={`bi ${open[truck.truck] ? 'bi-chevron-down' : 'bi-chevron-right'}`}></i>
                          </button>{' '}
                          <strong>{truck.registration_number}</strong>
                        </td>
                        <td className="cell-num">{truck.trips}</td>
                        <td className="cell-num">{litres(truck.litres)}</td>
                        {MONEY.map(([k]) => <td key={k} className="cell-num">{money(truck[k])}</td>)}
                      </tr>
                      {open[truck.truck] && (
                        <tr>
                          <td colSpan={10}>
                            <table className="table table-sm mb-0">
                              <thead>
                                <tr>
                                  <th>Booking</th><th>Date</th><th>Route</th><th>For</th><th>Invoice</th>
                                  <th className="text-right">As agreed</th>
                                  {MONEY.map(([k, label]) => <th key={k} className="text-right">{label}</th>)}
                                </tr>
                              </thead>
                              <tbody>
                                {truck.bookings.map((b) => (
                                  <tr key={b.id}>
                                    <td className="cell-mono">{b.reference}<div className="text-muted-soft">{b.status.replace(/_/g, ' ')}</div></td>
                                    <td>{b.date}</td>
                                    <td>{[b.origin, b.destination].filter(Boolean).join(' to ') || '—'}<div className="text-muted-soft">{litres(b.litres)} L</div></td>
                                    <td>
                                      {b.shipment ? <Link to={`/logistics/shipments/${b.shipment}`}>{b.shipment_reference}</Link>
                                        : b.load ? <Link to={`/procurement/receipts/${b.load}`}>{b.load_reference}</Link>
                                          : <Link to="/logistics/bookings">Load not linked yet</Link>}
                                    </td>
                                    <td>{b.invoice_numbers || '—'}</td>
                                    <td className="cell-num">{b.original_currency} {money(b.original_charge)}</td>
                                    {MONEY.map(([k]) => <td key={k} className="cell-num">{money(b[k])}</td>)}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <th>Total</th>
                    <th className="cell-num">{t.trips}</th>
                    <th className="cell-num">{litres(t.litres)}</th>
                    {MONEY.map(([k]) => <th key={k} className="cell-num">{money(t[k])}</th>)}
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        )}
      </section>

      <p className="text-muted-soft" style={{ fontSize: '0.8125rem' }}>
        Fuel or mileage deductions from hired transporters are not recorded here.
      </p>
    </div>
  );
}