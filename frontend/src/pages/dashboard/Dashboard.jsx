/**
 * Dashboard.
 * Everything on this page comes from GET /dashboard/ (svc.dashboard_metrics):
 *   - 5 metric cards    <- data.cards                       (unchanged <MetricCard/> row)
 *   - combo chart       <- data.charts.revenue_trend        { labels, revenue, margin_pct }  bars + margin line
 *   - donut chart       <- data.charts.expense_analysis     [{ category, amount }]
 *                          (falls back to data.charts.shipment_status [{ status, count }])
 *   - bar chart         <- data.charts.shipment_profitability [{ shipment, contribution, margin_pct }]
 *   - financial summary <- data.summary                     [{ group, label, kind, value, share_pct }]
 * The server strips financial data for users without finance.view. The page only formats values.
 * Every figure is shown in full (no k / M abbreviations). Charts are dependency-free SVG.
 *
 * Structure (same as the Purchase orders page):
 *   .page-header  : page-header__lead (title + subtitle)  |  page-header__actions (period + month + refresh)
 *   stat-grid     : metric cards (unchanged)
 *   .page-card    : every panel is a <section className="page-card"> with a .table-wrap__header
 *                   (panel-title + chart-card__subtitle) and a body of ONE fixed height, so all four
 *                   panels are exactly the same size. Long content (financial summary, long legends,
 *                   many shipments) scrolls inside its own panel instead of stretching it.
 *
 * Layout:
 *   row 1 : metric cards
 *   row 2 : Revenue & Margin (6 cols)         | Expense Breakdown (6 cols)
 *   row 3 : Shipment Profitability (6 cols)   | Financial Summary (6 cols)
 *
 * The filter group (Daily/Weekly/Monthly/Annual + month + refresh) is always pinned to the far
 * right end of the header, on every screen size.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../../context/AppContext';
import { useAccess } from '../../utils/access';
import api, { errorMessage } from '../../services/api';
import MetricCard from '../../components/MetricCard';

/* ------------------------------------------------------------------ config */
const PERIODS = [
  { key: 'daily', label: 'Daily' },
  { key: 'weekly', label: 'Weekly' },
  { key: 'monthly', label: 'Monthly' },
  { key: 'annual', label: 'Annual' },
];

// variant matches the MetricCard / .dm-card--<variant> colours in main.css
const STAT_META = {
  group_revenue: { label: 'Group revenue', kind: 'money', icon: 'bi-graph-up-arrow', variant: 'success' },
  net_profit: { label: 'Net profit', kind: 'money', icon: 'bi-piggy-bank', variant: 'primary' },
  receivables: { label: 'Receivables', kind: 'money', icon: 'bi-arrow-down-left-circle', variant: 'warning' },
  active_shipments: { label: 'Active shipments', kind: 'count', icon: 'bi-box-seam', variant: 'primary' },
  fuel_stock_litres: { label: 'Fuel in stock', kind: 'litres', icon: 'bi-fuel-pump', variant: 'success' },
  // used only to fill the row when finance cards are hidden for the user's role
  delayed_shipments: { label: 'Delayed shipments', kind: 'count', icon: 'bi-exclamation-triangle', variant: 'danger' },
  stock_in_transit_litres: { label: 'Fuel in transit', kind: 'litres', icon: 'bi-truck', variant: 'warning' },
  completed_shipments: { label: 'Completed shipments', kind: 'count', icon: 'bi-check2-circle', variant: 'success' },
  fleet_utilization_pct: { label: 'Fleet utilisation', kind: 'pct', icon: 'bi-speedometer2', variant: 'primary' },
};
const STAT_ORDER = [
  'group_revenue', 'net_profit', 'receivables', 'active_shipments', 'fuel_stock_litres',
  'delayed_shipments', 'stock_in_transit_litres', 'completed_shipments', 'fleet_utilization_pct',
];
const STAT_COUNT = 5;

const PALETTE = ['#2f6fed', '#14a38b', '#f59e0b', '#8a5cf6', '#e0524d', '#06b6d4', '#e86fa3', '#7c8b3a', '#c2703d', '#6b7a90'];
const C_BAR = '#2f6fed';
const C_MARGIN = '#f59e0b';
const C_GOOD = '#10b981';
const C_BAD = '#e0524d';

/* ------------------------------------------------------------------ formatting (full figures only) */
const num = (v) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
const cardValue = (v) => {
  if (v == null) return null;
  if (typeof v === 'object' && 'value' in v) return v.value;
  return v;
};
const cardDelta = (v) => (v && typeof v === 'object' && 'delta' in v ? v.delta : null);

/** 1,234,567.89 (with currency prefix when given) */
function fmtMoney(n, currency = '') {
  if (n == null || n === '') return '—';
  const x = Number(n);
  if (Number.isNaN(x)) return String(n);
  return `${currency ? `${currency} ` : ''}${x.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
/** 1,234,567 */
function fmtNum(n) {
  if (n == null || n === '') return '—';
  const x = Number(n);
  return Number.isNaN(x) ? String(n) : x.toLocaleString();
}
/** whole-number axis / label text: 1,234,567 */
function fmtWhole(n) {
  const x = Number(n);
  return Number.isFinite(x) ? x.toLocaleString(undefined, { maximumFractionDigits: 0 }) : '—';
}
function fmtStat(kind, value, currency) {
  if (value == null || value === '') return '—';
  switch (kind) {
    case 'money': return fmtMoney(value, currency);
    case 'litres': return `${fmtNum(value)} L`;
    case 'pct': return `${fmtNum(num(value))}%`;
    default: return fmtNum(value);
  }
}
const sentence = (s) => {
  const t = String(s || '').replace(/_/g, ' ').toLowerCase();
  return t.charAt(0).toUpperCase() + t.slice(1);
};
const truncate = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

/** Round axis bounds and ticks to friendly numbers. */
function niceScale(min, max, count = 4) {
  let lo = min;
  let hi = max;
  if (lo === hi) hi = lo + 1;
  const rough = (hi - lo) / count;
  const pow = 10 ** Math.floor(Math.log10(rough));
  const f = rough / pow;
  const step = (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * pow;
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Number(v.toFixed(10)));
  return { lo, hi, ticks };
}

/* ------------------------------------------------------------------ month picker helpers */
const pad2 = (n) => String(n).padStart(2, '0');
const isoLocal = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const monthKey = (d = new Date()) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
/** Last day of the chosen month, capped at today (the server never reports the future). */
function monthEnd(key) {
  const [y, m] = key.split('-').map(Number);
  const last = new Date(y, m, 0);
  const today = new Date();
  return isoLocal(last > today ? today : last);
}

/* ------------------------------------------------------------------ page */
export default function Dashboard() {
  const { can, isAdmin } = useAccess();
  const { companyParams, activeCompanyObj } = useApp();
  const [period, setPeriod] = useState('monthly');
  const [month, setMonth] = useState(monthKey());
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const reqId = useRef(0);

  const load = useCallback(async () => {
    const id = ++reqId.current;
    setLoading(true);
    setError('');
    try {
      const res = await api.dashboard.get({ period, date_to: monthEnd(month), ...companyParams() });
      if (id === reqId.current) setData(res);
    } catch (err) {
      if (id === reqId.current) setError(errorMessage(err));
    } finally {
      if (id === reqId.current) setLoading(false);
    }
  }, [period, month, companyParams]);

  useEffect(() => { load(); }, [load]);

  const canFinance = can('finance.view');
  const cards = data?.cards || {};
  const charts = data?.charts || {};
  const currency = data?.currency || activeCompanyObj?.currency || '';
  const periodText = data?.period ? `${data.period.from} to ${data.period.to}` : '';
  const periodLabel = PERIODS.find((p) => p.key === period)?.label.toLowerCase();

  // exactly five cards, in priority order, from whatever the server sent
  const statKeys = useMemo(
    () => STAT_ORDER.filter((k) => cards[k] != null).slice(0, STAT_COUNT),
    [cards],
  );

  // combo chart
  const trend = charts.revenue_trend;
  const trendLabels = trend?.labels || [];
  const revenueSeries = useMemo(() => (trend?.revenue || []).map(num), [trend]);
  const marginSeries = useMemo(() => (trend?.margin_pct || []).map(num), [trend]);

  // donut chart
  const expenseItems = useMemo(
    () => (charts.expense_analysis || [])
      .map((e, i) => ({ label: e.category, value: num(e.amount), color: PALETTE[i % PALETTE.length] }))
      .filter((e) => e.value > 0),
    [charts.expense_analysis],
  );
  const statusItems = useMemo(
    () => (charts.shipment_status || [])
      .map((s, i) => ({ label: sentence(s.status), value: num(s.count), color: PALETTE[i % PALETTE.length] }))
      .filter((s) => s.value > 0),
    [charts.shipment_status],
  );
  const donutIsExpenses = expenseItems.length > 0;
  const donutItems = donutIsExpenses ? expenseItems : statusItems;
  const donutTotal = donutItems.reduce((a, b) => a + b.value, 0);

  // bar chart
  const profitItems = useMemo(
    () => (charts.shipment_profitability || []).map((s) => ({ label: s.shipment, value: num(s.contribution), sub: num(s.margin_pct) })),
    [charts.shipment_profitability],
  );

  // financial summary: flat rows, a thicker divider where the group changes
  const summaryRows = useMemo(() => {
    let prev = null;
    return (data?.summary || []).map((r) => {
      const startsGroup = prev !== null && r.group !== prev;
      prev = r.group;
      return { ...r, startsGroup };
    });
  }, [data]);
  const hasShare = summaryRows.some((r) => r.share_pct != null);
  const financeEmpty = canFinance ? null : 'Visible to roles with finance access';

  return (
    <div className="dx">
      <style>{STYLES}</style>

      {/* ---------- Page header (same structure as Purchase orders) ---------- */}
      <div className="page-header">
        <div className="page-header__lead">
          <div className="page-header__text">
            <h1 className="page-title">Dashboard</h1>
            <p className="page-subtitle">
              Overview of your petroleum business performance
              {activeCompanyObj ? ` · ${activeCompanyObj.name}` : ''}
            </p>
          </div>
        </div>

        {/* filters: always pinned to the far right end of the header */}
        <div className="page-header__actions dx-controls">
          <div className="dx-pills" role="tablist" aria-label="Period">
            {PERIODS.map((p) => (
              <button
                key={p.key}
                type="button"
                role="tab"
                aria-selected={period === p.key}
                className={period === p.key ? 'active' : ''}
                onClick={() => setPeriod(p.key)}
              >
                {p.label}
              </button>
            ))}
          </div>
          <label className="dx-month" title={periodText || undefined}>
            <i className="bi bi-calendar3" aria-hidden="true"></i>
            <input
              type="month"
              value={month}
              max={monthKey()}
              onChange={(e) => e.target.value && setMonth(e.target.value)}
              aria-label="Reporting month"
            />
          </label>
          <button type="button" className="dx-refresh" onClick={load} disabled={loading} aria-label="Refresh" title="Refresh">
            <i className={`bi bi-arrow-clockwise ${loading ? 'dx-spin' : ''}`}></i>
          </button>
        </div>
      </div>

      {error && (
        <div className="alert alert-danger" role="alert">
          <span style={{ flex: 1 }}>{error}</span>
          <button type="button" className="btn btn-sm btn-outline-danger" onClick={load}>Try again</button>
        </div>
      )}

      {data?.fx_missing?.length > 0 && (
        <div className="alert alert-warning" role="alert">
          <i className="bi bi-exclamation-triangle" aria-hidden="true"></i>
          <span style={{ flex: 1 }}>
            Some amounts are shown as zero because no exchange rate exists for: {data.fx_missing.join(', ')}.
            Add the rates under Currencies and rates.
          </span>
        </div>
      )}

      {loading && !data ? (
        <DashboardSkeleton />
      ) : (
        <>
          {/* ---------- Row 1: key metrics (unchanged) ---------- */}
          {statKeys.length === 0 ? (
            <section className="page-card">
              <div className="empty-state">
                <i className="bi bi-speedometer2"></i>
                <h6>No metrics available</h6>
                <p className="text-muted-soft">The server has not returned any figures for this period</p>
              </div>
            </section>
          ) : (
            <div className="stat-grid">
              {statKeys.map((key) => {
                const meta = STAT_META[key];
                const raw = cards[key];
                const value = cardValue(raw);
                const delta = cardDelta(raw);
                const negative = meta.kind === 'money' && num(value) < 0;
                const warn = key === 'delayed_shipments' && num(value) > 0;
                const sub = delta != null
                  ? `${Number(delta) >= 0 ? '▲' : '▼'} ${Math.abs(Number(delta)).toLocaleString()} vs previous period`
                  : (meta.kind === 'money' ? `For the ${periodLabel} period` : undefined);
                return (
                  <MetricCard
                    key={key}
                    icon={meta.icon}
                    variant={negative ? 'danger' : warn ? 'danger' : meta.variant}
                    label={meta.label}
                    value={fmtStat(meta.kind, value, currency)}
                    sub={sub}
                  />
                );
              })}
            </div>
          )}
          {!canFinance && !isAdmin && (
            <p className="dx-note">Financial figures and charts are hidden for your role.</p>
          )}

          {/* ---------- Row 2: Revenue & Margin | Expense Breakdown ---------- */}
          <div className="row g-3 dx-row">
            <div className="col-12 col-lg-6">
              <Panel
                icon="bi-bar-chart-line-fill"
                title="Revenue & Margin"
                legend={revenueSeries.length > 0 ? [
                  { name: 'Revenue', color: C_BAR },
                  ...(marginSeries.length > 0 ? [{ name: 'Gross Margin', color: C_MARGIN }] : []),
                ] : null}
                empty={revenueSeries.length === 0}
                emptyIcon="bi-bar-chart-line"
                emptyText={financeEmpty || 'No revenue recorded yet'}
              >
                <ComboChart
                  labels={trendLabels}
                  bars={{ name: 'Revenue', values: revenueSeries, color: C_BAR, fmt: (v) => fmtMoney(v, currency) }}
                  line={marginSeries.length > 0
                    ? { name: 'Gross margin', values: marginSeries, color: C_MARGIN, fmt: (v) => `${fmtNum(v)}%` }
                    : null}
                  fmtLeft={fmtWhole}
                  fmtRight={(v) => `${fmtWhole(v)}%`}
                />
              </Panel>
            </div>

            <div className="col-12 col-lg-6">
              <Panel
                icon={donutIsExpenses ? 'bi-pie-chart-fill' : 'bi-box-seam-fill'}
                title={donutIsExpenses ? 'Expense Breakdown' : 'Shipments by Status'}
                meta={donutItems.length > 0 ? `${donutItems.length} ${donutIsExpenses ? 'categories' : 'statuses'}` : null}
                empty={donutItems.length === 0}
                emptyIcon="bi-pie-chart"
                emptyText="Nothing to show for this period"
              >
                <DonutChart
                  items={donutItems}
                  fmt={donutIsExpenses ? (v) => fmtMoney(v, currency) : fmtNum}
                  centerTop="Total"
                  centerMid={donutIsExpenses ? currency : 'Shipments'}
                  centerText={donutIsExpenses ? fmtWhole(donutTotal) : fmtNum(donutTotal)}
                />
              </Panel>
            </div>
          </div>

          {/* ---------- Row 3: Shipment Profitability | Financial Summary ---------- */}
          <div className="row g-3 dx-row">
            <div className="col-12 col-lg-6">
              <Panel
                icon="bi-graph-up-arrow"
                title="Shipment Profitability"
                meta={profitItems.length > 0 ? `${profitItems.length} shipment${profitItems.length !== 1 ? 's' : ''}` : null}
                empty={profitItems.length === 0}
                emptyIcon="bi-bar-chart"
                emptyText={financeEmpty || 'No costed shipments in this period'}
              >
                <HBarChart items={profitItems} fmt={fmtWhole} fmtFull={(v) => fmtMoney(v, currency)} />
              </Panel>
            </div>

            <div className="col-12 col-lg-6">
              <Panel
                icon="bi-calculator-fill"
                title="Financial Summary"
                meta={summaryRows.length > 0 ? 'Income and expenses' : null}
                empty={summaryRows.length === 0}
                emptyIcon="bi-calculator"
                emptyText={financeEmpty || 'No summary for this period'}
                flush
              >
                <div className="table-responsive dx-scroll">
                  <table className="dx-summary">
                    <thead>
                      <tr>
                        <th>Measure</th>
                        <th className="dx-r">Value</th>
                        {hasShare && <th className="dx-r">Share of Revenue</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {summaryRows.map((r) => {
                        const neg = r.kind === 'money' && num(r.value) < 0;
                        return (
                          <tr key={`${r.group}-${r.label}`} className={r.startsGroup ? 'dx-gap' : ''}>
                            <td className="dx-measure">{r.label}</td>
                            <td className={`dx-r dx-val ${neg ? 'is-neg' : ''}`}>{fmtStat(r.kind, r.value, currency)}</td>
                            {hasShare && (
                              <td className="dx-r dx-val">{r.share_pct != null ? `${num(r.share_pct).toFixed(1)}%` : '—'}</td>
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </Panel>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ loading skeleton */
function DashboardSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading dashboard">
      <div className="stat-grid">
        {[1, 2, 3, 4, 5].map((i) => (
          <div key={i} className="dm-card" aria-hidden="true">
            <div className="dm-card__top">
              <div className="skeleton" style={{ width: 90, height: 12 }}></div>
              <div className="skeleton" style={{ width: 30, height: 30 }}></div>
            </div>
            <div className="skeleton" style={{ width: 110, height: 24 }}></div>
          </div>
        ))}
      </div>
      <div className="row g-3 dx-row">
        {[1, 2, 3, 4].map((i) => (
          <div key={i} className="col-12 col-lg-6">
            <section className="page-card dx-panel">
              <div className="table-wrap__header">
                <div className="skeleton" style={{ width: 170, height: 18 }}></div>
              </div>
              <div className="dx-panel__body">
                <div className="skeleton" style={{ width: '100%', height: '100%' }}></div>
              </div>
            </section>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ panel shell (all four panels share this, so they are identical in size) */
function Panel({ icon, title, meta, legend, empty, emptyIcon, emptyText, flush, children }) {
  return (
    <section className="page-card dx-panel">
      <div className="table-wrap__header">
        <span className="panel-title">
          <i className={`bi ${icon} text-brand`} aria-hidden="true"></i>
          {title}
        </span>
        {legend && (
          <ul className="dx-legend">
            {legend.map((l) => (
              <li key={l.name}><span className="dx-dot" style={{ background: l.color }} />{l.name}</li>
            ))}
          </ul>
        )}
        {meta && <span className="chart-card__subtitle">{meta}</span>}
      </div>
      <div className={flush ? 'dx-panel__body dx-panel__body--flush' : 'dx-panel__body'}>
        {empty ? (
          <div className="empty-state">
            <i className={`bi ${emptyIcon}`}></i>
            <h6>{emptyText}</h6>
          </div>
        ) : children}
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ combo chart: revenue bars + margin line */
function ComboChart({ labels, bars, line, fmtLeft, fmtRight }) {
  const [hover, setHover] = useState(null);
  const W = 640;
  const H = 320;
  const pl = 84;                          // room for full (unabbreviated) amounts on the left axis
  const pr = line ? 52 : 16;
  const pt = 14;
  const pb = 32;
  const iw = W - pl - pr;
  const ih = H - pt - pb;
  const n = labels.length;

  if (!n || !bars.values.length) return <div className="dx-empty">No data.</div>;

  const L = niceScale(0, Math.max(0, ...bars.values));
  const R = line ? niceScale(Math.min(0, ...line.values), Math.max(0, ...line.values)) : null;

  const band = iw / n;
  const cx = (i) => pl + band * i + band / 2;
  const yL = (v) => pt + ih - ((v - L.lo) / (L.hi - L.lo || 1)) * ih;
  const yR = (v) => pt + ih - ((v - R.lo) / (R.hi - R.lo || 1)) * ih;
  const barW = Math.min(46, band * 0.5);

  const rows = [{ ...bars, v: (i) => bars.values[i] }];
  if (line) rows.push({ ...line, v: (i) => line.values[i] });

  const tipW = 236;
  const tipH = 24 + rows.length * 17;
  const tipX = hover == null ? 0 : Math.min(Math.max(cx(hover) - tipW / 2, pl), W - pr - tipW);

  const linePts = line ? line.values.map((v, i) => [cx(i), yR(v)]) : [];

  return (
    <div className="dx-chart dx-chart--fit">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Revenue and gross margin" onMouseLeave={() => setHover(null)}>
        <defs>
          <linearGradient id="dx-bar" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#2f6fed" />
            <stop offset="100%" stopColor="#1d4fd8" />
          </linearGradient>
        </defs>

        {L.ticks.map((t) => (
          <g key={`l${t}`}>
            <line x1={pl} x2={W - pr} y1={yL(t)} y2={yL(t)} stroke="currentColor" strokeOpacity={t === 0 ? 0.3 : 0.1} />
            <text x={pl - 10} y={yL(t) + 4} textAnchor="end" className="dx-axis">{fmtLeft(t)}</text>
          </g>
        ))}
        {R && R.ticks.map((t) => (
          <text key={`r${t}`} x={W - pr + 10} y={yR(t) + 4} textAnchor="start" className="dx-axis">{fmtRight(t)}</text>
        ))}
        {labels.map((lb, i) => (
          <text key={lb + i} x={cx(i)} y={H - 10} textAnchor="middle" className="dx-axis dx-axis--x">{lb}</text>
        ))}

        {bars.values.map((v, i) => {
          const top = yL(v);
          const h = Math.max(yL(0) - top, 0);
          return (
            <rect
              key={`b${i}`}
              x={cx(i) - barW / 2}
              y={top}
              width={barW}
              height={h}
              rx="3"
              fill="url(#dx-bar)"
              opacity={hover == null || hover === i ? 1 : 0.55}
            />
          );
        })}

        {line && linePts.length > 0 && (
          <>
            <path
              d={linePts.map((p, i) => `${i ? 'L' : 'M'}${p[0]},${p[1]}`).join(' ')}
              fill="none" stroke={line.color} strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round"
            />
            {linePts.map((p, i) => (
              <circle key={`d${i}`} cx={p[0]} cy={p[1]} r={hover === i ? 5.5 : 4} fill="#fff" stroke={line.color} strokeWidth="2.25" />
            ))}
          </>
        )}

        {labels.map((lb, i) => (
          <rect
            key={`h${i}`}
            x={cx(i) - band / 2}
            y={pt}
            width={band}
            height={ih}
            fill="transparent"
            onMouseEnter={() => setHover(i)}
            onFocus={() => setHover(i)}
            tabIndex={0}
            aria-label={`${lb}: ${rows.map((s) => `${s.name} ${s.fmt(s.v(i) ?? 0)}`).join(', ')}`}
          />
        ))}
        {hover != null && (
          <g pointerEvents="none">
            <g transform={`translate(${tipX},${pt + 2})`}>
              <rect width={tipW} height={tipH} rx="6" fill="var(--dx-tip-bg, #14202e)" opacity="0.96" />
              <text x="10" y="17" className="dx-tip-title">{labels[hover]}</text>
              {rows.map((s, k) => (
                <g key={s.name} transform={`translate(10,${36 + k * 17})`}>
                  <circle cx="4" cy="-4" r="3.5" fill={s.color} />
                  <text x="14" y="0" className="dx-tip-text">{s.name}: {s.fmt(s.v(hover) ?? 0)}</text>
                </g>
              ))}
            </g>
          </g>
        )}
      </svg>
    </div>
  );
}

/* ------------------------------------------------------------------ donut chart
 * Thin ring. Every slice has a leader line in its own colour: it leaves the slice radially,
 * bends, and runs horizontally to a one-line label "Name - 21.05%" (left labels end at the line,
 * right labels start at it). Labels are spread vertically so they never overlap.
 * Full amounts show in the centre and in the tooltip when a slice is hovered.
 */
function DonutChart({ items, fmt, centerTop, centerMid, centerText }) {
  const [active, setActive] = useState(null);
  const total = items.reduce((a, b) => a + b.value, 0);
  if (!total) return <div className="dx-empty">No data.</div>;

  const W = 640;
  const H = 360;
  const cx = W / 2;
  const cy = H / 2;
  const R = 92;
  const SW = 26;
  const outer = R + SW / 2;
  const C = 2 * Math.PI * R;
  const tailX = outer + 46;               // where the horizontal part of every leader ends

  let acc = 0;
  const slices = items.map((it, i) => {
    const frac = it.value / total;
    const start = acc;
    acc += frac;
    const theta = (start + frac / 2) * 2 * Math.PI - Math.PI / 2;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    return {
      ...it,
      i,
      frac,
      len: frac * C,
      off: start * C,
      side: cos >= 0 ? 1 : -1,
      x0: cx + (outer + 1) * cos,          // leader starts on the ring's outer edge
      y0: cy + (outer + 1) * sin,
      x1: cx + (outer + 16) * cos,         // bend
      y: cy + (outer + 16) * sin,          // label height (spread below)
    };
  });

  // keep a minimum gap between labels on each side
  [1, -1].forEach((side) => {
    const col = slices.filter((s) => s.side === side).sort((a, b) => a.y - b.y);
    if (!col.length) return;
    const lo = 22;
    const hi = H - 22;
    const gap = Math.min(32, (hi - lo) / Math.max(col.length - 1, 1));
    col.forEach((s, k) => { s.y = Math.max(s.y, k ? col[k - 1].y + gap : lo); });
    if (col[col.length - 1].y > hi) col[col.length - 1].y = hi;
    for (let k = col.length - 2; k >= 0; k -= 1) col[k].y = Math.min(col[k].y, col[k + 1].y - gap);
  });

  const a = active != null ? slices[active] : null;

  return (
    <div className="dx-chart dx-chart--scroll">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Breakdown" className="dx-donut__svg">
        <circle cx={cx} cy={cy} r={R} fill="none" stroke="currentColor" strokeOpacity="0.06" strokeWidth={SW} />

        {slices.map((s) => (
          <circle
            key={s.label}
            cx={cx}
            cy={cy}
            r={R}
            fill="none"
            stroke={s.color}
            strokeWidth={active === s.i ? SW + 4 : SW}
            strokeDasharray={`${Math.max(s.len - (slices.length > 1 ? 1 : 0), 0)} ${C}`}
            strokeDashoffset={-s.off}
            transform={`rotate(-90 ${cx} ${cy})`}
            style={{ transition: 'stroke-width .15s' }}
            onMouseEnter={() => setActive(s.i)}
            onMouseLeave={() => setActive(null)}
          >
            <title>{`${s.label}: ${fmt(s.value)} (${(s.frac * 100).toFixed(2)}%)`}</title>
          </circle>
        ))}

        {slices.map((s) => {
          const ex = cx + s.side * tailX;
          const on = active == null || active === s.i;
          return (
            <g
              key={`l-${s.label}`}
              opacity={on ? 1 : 0.35}
              onMouseEnter={() => setActive(s.i)}
              onMouseLeave={() => setActive(null)}
            >
              <path
                d={`M${s.x0},${s.y0} L${s.x1},${s.y} L${ex},${s.y}`}
                fill="none"
                stroke={s.color}
                strokeWidth="1.25"
                strokeLinejoin="round"
              />
              <text
                x={ex + s.side * 6}
                y={s.y + 4}
                textAnchor={s.side === 1 ? 'start' : 'end'}
                className="dx-donut__label"
              >
                {truncate(s.label, 16)} - {(s.frac * 100).toFixed(2)}%
              </text>
            </g>
          );
        })}

        {a ? (
          <>
            <text x={cx} y={cy - 8} textAnchor="middle" className="dx-donut__mid">{truncate(a.label, 18)}</text>
            <text x={cx} y={cy + 14} textAnchor="middle" className="dx-donut__value">{fmt(a.value)}</text>
          </>
        ) : (
          <>
            <text x={cx} y={cy - 12} textAnchor="middle" className="dx-donut__mid">{centerTop}</text>
            {centerMid && <text x={cx} y={cy + 4} textAnchor="middle" className="dx-donut__mid">{centerMid}</text>}
            <text x={cx} y={cy + 26} textAnchor="middle" className="dx-donut__value">{centerText}</text>
          </>
        )}
      </svg>
    </div>
  );
}

/* ------------------------------------------------------------------ horizontal bar chart */
function HBarChart({ items, fmt, fmtFull }) {
  const [hover, setHover] = useState(null);
  const W = 560;
  const rowH = 42;
  const pl = 86;
  const pr = 110;                         // room for the full contribution figure after the bar
  const pt = 6;
  const pb = 6;
  const H = pt + pb + items.length * rowH;
  const vals = items.map((i) => i.value);
  const lo = Math.min(0, ...vals);
  let hi = Math.max(0, ...vals);
  if (hi === lo) hi = lo + 1;
  const iw = W - pl - pr;
  const x = (v) => pl + ((v - lo) / (hi - lo)) * iw;
  const zero = x(0);

  return (
    <div className="dx-chart dx-chart--hbar">
      <div className="dx-scroll">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Contribution by shipment" onMouseLeave={() => setHover(null)}>
          <line x1={zero} x2={zero} y1={pt} y2={H - pb} stroke="currentColor" strokeOpacity="0.3" />
          {items.map((it, i) => {
            const cy = pt + i * rowH + rowH / 2;
            const x1 = Math.min(zero, x(it.value));
            const w = Math.max(Math.abs(x(it.value) - zero), 1.5);
            const neg = it.value < 0;
            return (
              <g key={it.label + i} onMouseEnter={() => setHover(i)} opacity={hover == null || hover === i ? 1 : 0.55}>
                <title>{`${it.label}: ${fmtFull(it.value)} (margin ${fmtNum(it.sub)}%)`}</title>
                <rect x="0" y={cy - rowH / 2} width={W} height={rowH} fill="transparent" />
                <text x="0" y={cy + 4} textAnchor="start" className="dx-axis dx-axis--label">{truncate(it.label, 14)}</text>
                <rect x={x1} y={cy - 10} width={w} height="20" rx="3" fill={neg ? C_BAD : C_GOOD} />
                <text x={neg ? zero + 8 : x(it.value) + 8} y={cy + 4} textAnchor="start" className="dx-axis dx-axis--strong">
                  {fmt(it.value)}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      <ul className="dx-legend dx-legend--foot">
        <li><span className="dx-dot" style={{ background: C_GOOD }} />Profit</li>
        <li><span className="dx-dot" style={{ background: C_BAD }} />Loss</li>
      </ul>
    </div>
  );
}

/* ------------------------------------------------------------------ scoped styles */
const STYLES = `
.dx .is-neg { color: ${C_BAD}; }
.dx .dx-note { margin: -4px 0 16px; font-size: 13px; opacity: .65; }
.dx .dx-empty { padding: 40px 12px; text-align: center; opacity: .65; }
.dx .stat-grid { margin-bottom: 16px; }
.dx .dx-row { margin-top: 0; margin-bottom: 4px; }

/* ----- header: filters always pinned to the far right end ----- */
.dx .page-header { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px; margin-bottom: 20px; }
.dx .page-header__lead { min-width: 0; }
.dx .dx-controls { margin-left: auto; display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 6px; }

.dx .dx-pills { display: inline-flex; padding: 2px; border-radius: 999px; background: var(--surface, #fff); box-shadow: 0 1px 3px rgba(15,23,42,.08); }
.dx .dx-pills button { border: 0; background: transparent; padding: 4px 11px; font-size: 12px; font-weight: 500; border-radius: 999px; cursor: pointer; color: inherit; transition: background .15s, color .15s; }
.dx .dx-pills button:hover:not(.active) { background: rgba(127,127,127,.1); }
.dx .dx-pills button.active { background: #1d4fd8; color: #fff; font-weight: 600; box-shadow: 0 1px 3px rgba(29,79,216,.35); }

.dx .dx-month { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; background: var(--surface, #fff); box-shadow: 0 1px 3px rgba(15,23,42,.08); font-size: 12px; font-weight: 500; cursor: pointer; margin: 0; }
.dx .dx-month input { border: 0; background: transparent; font: inherit; color: inherit; outline: none; cursor: pointer; padding: 0; }
.dx .dx-refresh { width: 28px; height: 28px; font-size: 13px; display: grid; place-items: center; border: 0; border-radius: 50%; background: var(--surface, #fff); box-shadow: 0 1px 3px rgba(15,23,42,.08); cursor: pointer; color: inherit; }
.dx .dx-refresh:disabled { opacity: .6; cursor: default; }
.dx .dx-spin { display: inline-block; animation: dx-rot .9s linear infinite; }
@keyframes dx-rot { to { transform: rotate(360deg); } }

/* ----- panels: ONE fixed size for all four, content scrolls inside ----- */
.dx { --dx-panel-h: 400px; }
.dx .dx-panel { height: 100%; display: flex; flex-direction: column; overflow: hidden; }
.dx .dx-panel .table-wrap__header { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.dx .dx-panel__body { flex: none; height: var(--dx-panel-h); padding: 16px 20px; overflow: auto; min-width: 0; display: flex; flex-direction: column; justify-content: center; }
.dx .dx-panel__body--flush { padding: 0; justify-content: flex-start; }
.dx .dx-panel__body .empty-state { margin: auto; }

.dx .dx-scroll { overflow: auto; max-height: 100%; }
.dx .dx-panel__body--flush .dx-scroll { height: 100%; max-height: none; }

.dx .dx-legend { list-style: none; margin: 0 0 0 auto; padding: 0; display: flex; gap: 16px; font-size: 13px; }
.dx .dx-legend li { display: flex; align-items: center; gap: 7px; }
.dx .dx-legend--foot { margin: 10px 0 0; flex: none; }
.dx .dx-dot { width: 10px; height: 10px; border-radius: 50%; flex: none; display: inline-block; }

/* ----- charts ----- */
.dx .dx-chart { width: 100%; min-height: 0; }
.dx .dx-chart svg { width: 100%; height: auto; display: block; overflow: visible; }
.dx .dx-chart--fit { height: 100%; display: flex; align-items: center; }
.dx .dx-chart--fit svg { max-height: 100%; }
.dx .dx-chart--hbar { height: 100%; display: flex; flex-direction: column; justify-content: center; min-height: 0; }
.dx .dx-chart--hbar .dx-scroll { flex: 0 1 auto; min-height: 0; }
.dx .dx-chart--scroll { height: 100%; overflow-x: auto; display: flex; align-items: center; }
.dx .dx-chart--scroll svg { min-width: 520px; max-height: 100%; }
.dx .dx-axis { font-size: 11.5px; fill: currentColor; opacity: .7; }
.dx .dx-axis--x { opacity: .8; }
.dx .dx-axis--label { font-size: 13px; font-weight: 600; opacity: 1; }
.dx .dx-axis--strong { opacity: 1; font-weight: 700; font-size: 13px; }
.dx .dx-tip-title { font-size: 12px; font-weight: 600; fill: #fff; }
.dx .dx-tip-text { font-size: 11.5px; fill: #e6edf5; }
.dx .dx-chart rect:focus { outline: none; }

.dx .dx-donut__mid { font-size: 12.5px; fill: currentColor; opacity: .7; }
.dx .dx-donut__value { font-size: 17px; font-weight: 700; fill: currentColor; }
.dx .dx-donut__label { font-size: 13.5px; font-weight: 500; fill: currentColor; font-variant-numeric: tabular-nums; }

/* ----- financial summary ----- */
.dx .dx-summary { width: 100%; border-collapse: collapse; font-size: 14px; }
.dx .dx-summary thead th { position: sticky; top: 0; z-index: 1; background: var(--surface, #fff); box-shadow: inset 0 -1px 0 rgba(127,127,127,.2); font-size: 13px; font-weight: 600; padding: 11px 20px; text-align: left; }
.dx .dx-summary td { padding: 12px 20px; border-bottom: 1px solid rgba(127,127,127,.15); }
.dx .dx-summary tbody tr:last-child td { border-bottom: 0; }
.dx .dx-summary .dx-gap td { border-top: 8px solid rgba(127,127,127,.08); }
.dx .dx-summary .dx-r { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.dx .dx-summary .dx-measure { font-weight: 700; }
.dx .dx-summary .dx-val { font-weight: 500; }

@media (max-width: 575px) {
  .dx .page-header__lead { flex: 1 1 100%; }
  .dx .dx-pills button { padding: 4px 8px; }
}
`;