/**
 * Goods receipts = loads bought, one row per truck, with landed cost.
 * - GET /goods-receipts/landed/   { company, currency, date_from, date_to }
 * - "Add cost" adds transport / customs / cess / offloading / other / own-truck charge to the load.
 * Receipts are created by receiving a purchase order into a tank, or by dispatching a direct shipment.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useApp } from '../../context/AppContext';
import api, { errorMessage } from '../../services/api';
import Pagination, { usePagination } from '../../components/Pagination';
import TableSkeleton from '../../components/TableSkeleton';
import { CurrencySwitch, LoadCostModal, StatBox, litres, money, perLitre, statGrid } from '../../components/LandedCosts';

export default function GoodsReceipts() {
  const { companyParams, activeCompanyObj, notify } = useApp();
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [currency, setCurrency] = useState('');
  const [search, setSearch] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [adding, setAdding] = useState(null);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      setReport(await api.goodsReceipts.landedReport({
        ...companyParams(),
        ...(currency ? { currency } : {}),
        ...(from ? { date_from: from } : {}),
        ...(to ? { date_to: to } : {}),
      }));
    } catch (err) { setError(errorMessage(err)); setReport(null); }
    finally { setLoading(false); }
  }, [companyParams, currency, from, to]);

  useEffect(() => { load(); }, [load]);

  const rows = useMemo(() => {
    const all = report?.rows || [];
    const q = search.trim().toLowerCase();
    if (!q) return all;
    return all.filter((g) => [g.reference, g.purchase_order_reference, g.supplier_name, g.product_name, g.truck,
      g.delivery_note, g.tank_code, g.shipment_reference].some((v) => String(v ?? '').toLowerCase().includes(q)));
  }, [report, search]);
  const { pageRows, paginationProps } = usePagination(rows);
  const ccy = report?.currency || currency || activeCompanyObj?.currency || '';
  const totals = report?.totals;

  return (
    <div>
      <div className="page-header">
        <div className="page-header__lead">
          <div className="page-header__text">
            <h1 className="page-title">Goods receipts</h1>
            <p className="page-subtitle">Loads bought and their landed cost{activeCompanyObj ? ` · ${activeCompanyObj.name}` : ''}</p>
          </div>
        </div>
        <div className="page-header__actions">
          <CurrencySwitch value={ccy} onChange={setCurrency} extra={activeCompanyObj?.currency} />
        </div>
      </div>

      {error && (
        <div className="alert alert-danger" role="alert">
          <span style={{ flex: 1 }}>{error}</span>
          <button type="button" className="btn btn-sm btn-outline-danger" onClick={load}>Try again</button>
        </div>
      )}
      {(report?.warnings || []).map((w) => (
        <div key={w} className="alert alert-warning" role="alert">{w} Rows needing that rate are left out of the totals.</div>
      ))}

      {totals && (
        <section className="page-card" style={{ padding: '.9rem' }}>
          <div style={statGrid}>
            <StatBox label={search ? 'Loads (all, ignores search)' : 'Loads'} value={totals.loads} />
            <StatBox label="Litres bought" value={litres(totals.litres)} />
            <StatBox label={`Purchase (${ccy})`} value={money(totals.supplier_cost)} />
            <StatBox label={`Added costs (${ccy})`} value={money(totals.extra_cost)} />
            <StatBox label={`Landed cost (${ccy})`} value={money(totals.landed_cost)} strong />
            <StatBox label="Landed per litre" value={perLitre(totals.landed_per_litre)} strong />
          </div>
        </section>
      )}

      <section className="page-card">
        <div className="search-bar">
          <div className="search-bar__field">
            <i className="bi bi-search" aria-hidden="true"></i>
            <input type="text" className="form-control" placeholder="Search reference, PO, supplier, product or truck..."
              value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search goods receipts" />
          </div>
          <input type="date" className="form-control" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From date" title="From date" />
          <input type="date" className="form-control" value={to} onChange={(e) => setTo(e.target.value)} aria-label="To date" title="To date" />
          {(search || from || to) && (
            <button className="btn btn-secondary" onClick={() => { setSearch(''); setFrom(''); setTo(''); }}>
              <i className="bi bi-x-lg"></i> Clear
            </button>
          )}
        </div>

        {loading ? (
          <TableSkeleton rows={8} columns={11} />
        ) : rows.length === 0 ? (
          <div className="empty-state">
            <i className="bi bi-box-seam"></i>
            <h6>No loads to show</h6>
            <p className="text-muted-soft">Receive a purchase order into a tank, or dispatch a direct shipment.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr>
                    <th>Load</th><th>Date</th><th>Truck</th><th>Supplier</th><th>Product</th>
                    <th className="text-right">Litres</th><th className="text-right">Purchase</th>
                    <th className="text-right">Added costs</th><th className="text-right">Landed</th>
                    <th className="text-right">Per L</th><th>Went to</th><th style={{ width: '6rem' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((g) => (
                    <tr key={g.id}>
                      <td className="cell-mono fw-600">
                        <Link to={`/procurement/receipts/${g.id}`}>{g.reference}</Link>
                        {g.status !== 'POSTED' && <div><span className="badge badge-neutral">{g.status}</span></div>}
                      </td>
                      <td>{g.date}</td>
                      <td className="cell-mono">{g.truck || '—'}{g.truck_type && <div className="text-muted-soft">{g.truck_type === 'OWNED' ? 'ours' : 'hired'}</div>}</td>
                      <td>{g.supplier_name}</td>
                      <td className="cell-name">{g.product_name}</td>
                      <td className="cell-num">{litres(g.litres)}</td>
                      <td className="cell-num">{money(g.supplier_cost)}</td>
                      <td className="cell-num">
                        {money(g.extra_cost)}
                        {Number(g.pending_cost) > 0 && <div className="text-muted-soft">+{money(g.pending_cost)} waiting</div>}
                      </td>
                      <td className="cell-num fw-600">{money(g.landed_cost)}</td>
                      <td className="cell-num">{perLitre(g.landed_per_litre)}</td>
                      <td>{g.direct
                        ? <Link to={`/logistics/shipments/${g.shipment}`}>Customer · {g.shipment_reference}</Link>
                        : g.tank_code}</td>
                      <td>
                        <Link to={`/procurement/receipts/${g.id}`} className="btn btn-icon" title="Open" aria-label={`Open ${g.reference}`}>
                          <i className="bi bi-eye"></i>
                        </Link>
                        {g.status === 'POSTED' && (
                          <button type="button" className="btn btn-icon" title="Add cost" aria-label={`Add cost to ${g.reference}`}
                            onClick={() => setAdding(g)}>
                            <i className="bi bi-plus-circle"></i>
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
        {!loading && rows.length > 0 && <Pagination {...paginationProps} />}
        {(report?.rows?.length || 0) >= 500 && (
          <p className="text-muted-soft" style={{ padding: '0 1rem' }}>Showing the latest 500 loads. Use the dates to see older ones.</p>
        )}
      </section>

      {adding && (
        <LoadCostModal load={adding} onClose={() => setAdding(null)}
          onDone={(e) => {
            setAdding(null);
            notify(e.status === 'AWAITING_APPROVAL' ? 'Saved. It will post when approved.' : 'Cost added and posted.', 'success');
            load();
          }} />
      )}
    </div>
  );
}