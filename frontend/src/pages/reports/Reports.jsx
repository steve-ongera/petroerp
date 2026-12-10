/**
 * Reports.
 * - GET /reports/                 the reports this user may run
 * - GET /reports/<name>/          { title, columns, rows, summary? }   (?export=xlsx|pdf downloads)
 *
 * What the page does with the plain { columns, rows, summary } a report returns, with no per-report code:
 *   - works out which column is the label and which are amounts, rates (%, per litre) and codes;
 *   - shows KPI cards (the report's own summary and the totals of its main amounts);
 *   - draws a chart you can switch between bars, ranked bars, share (donut) and trend, on one to three measures;
 *   - writes short plain-language insights (largest item, share of the top three, how many are above average);
 *   - shows the table with search, sorting, paging, totals kept at the bottom, and a data bar on the chosen measure.
 * Charts are drawn with SVG here, so nothing new has to be installed.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../../context/AppContext';
import api, { REPORT_GROUPS, errorMessage } from '../../services/api';

/* ------------------------------------------------------------------ what each report is for */

const GROUP_ICON = { Financial: 'bi-bank', Operational: 'bi-fuel-pump', Fleet: 'bi-truck', Management: 'bi-graph-up-arrow', Other: 'bi-journal-text' };
const GROUP_HINT = {
  Financial: 'The books: profit, position, cash and who owes whom',
  Operational: 'Fuel, tanks and shipments day to day',
  Fleet: 'Trucks, drivers and what each trip costs',
  Management: 'Profit by customer, product, shipment and company',
};
const INFO = {
  'trial-balance': ['Trial balance', 'Every account balance, debit against credit. The two totals must match.'],
  'general-ledger': ['General ledger', 'Every posting on an account, line by line.'],
  'profit-and-loss': ['Profit and loss', 'Revenue, cost of sales and expenses, down to net profit.'],
  'financial-position': ['Balance sheet', 'What the company owns, owes and is worth on the end date.'],
  'cash-flow': ['Cash flow', 'Where cash came from and where it went.'],
  'equity-changes': ['Changes in equity', 'How the owners\' share moved over the period.'],
  'ar-aging': ['Customers owing us', 'Unpaid sales invoices by how late they are.'],
  'ap-aging': ['Suppliers we owe', 'Unpaid supplier and haulier invoices by how late they are.'],
  'bank-reconciliation': ['Bank reconciliation', 'Bank statement against the books.'],
  vat: ['VAT', 'Tax charged and tax paid, and what is due.'],
  'daily-operations': ['Daily operations', 'One line a day: fuel in, fuel out and trips.'],
  'daily-shipments': ['Daily shipments', 'Shipments loaded, on the road and delivered each day.'],
  'fuel-purchases': ['Fuel purchases', 'Litres bought, from whom and at what price.'],
  'fuel-sales': ['Fuel sales', 'Litres sold, to whom and at what price.'],
  'tank-reconciliation': ['Tank reconciliation', 'Book stock against the dip reading in each tank.'],
  'inventory-movement': ['Stock movement', 'Fuel in, out and transferred, per tank.'],
  'stock-valuation': ['Stock valuation', 'What the fuel in the tanks is worth at cost.'],
  'shipment-costing': ['Shipment costing', 'The full cost sheet of each shipment, litre by litre.'],
  'fuel-variance': ['Fuel variance', 'Loaded against delivered: the shortages and gains.'],
  'owned-fleet': ['Our own fleet', 'Trips and running cost of the trucks we own.'],
  'hired-fleet': ['Hired fleet', 'What hired trucks cost us per transporter.'],
  'vehicle-expenses': ['Vehicle expenses', 'Fuel, repair and other costs per truck.'],
  'trip-costs': ['Trip costs', 'Everything spent on each trip.'],
  'driver-expenses': ['Driver expenses', 'Allowances and costs per driver.'],
  'vehicle-profitability': ['Truck profitability', 'Revenue against operating cost for each truck.'],
  'customer-profitability': ['Customer profitability', 'Which customers make us money, and how much.'],
  'product-profitability': ['Product profitability', 'Margin by fuel type.'],
  'shipment-profitability': ['Shipment profitability', 'Every shipment ranked by profit.'],
  'transporter-profitability': ['Haulier profitability', 'Profit on loads by transporter, with our own fleet as one line.'],
  'country-profitability': ['Country profitability', 'Profit by country of operation.'],
  'entity-profitability': ['Company profitability', 'Profit for each legal entity.'],
  'group-consolidated': ['Group consolidated', 'All companies combined in one reporting currency.'],
};
const prettyName = (n) => n.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
const labelOf = (n) => (INFO[n] ? INFO[n][0] : prettyName(n));
const aboutOf = (n) => (INFO[n] ? INFO[n][1] : '');

/* ------------------------------------------------------------------ reading the data */

const NUM_RE = /^-?\d+(\.\d+)?$/;
const toNum = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && NUM_RE.test(v.trim())) return Number(v);
  return null;
};
const ID_RE = /code|ref|version|\bid\b|number|^no\.?$|entity|type|year|month|period|date|status/i;
const RATE_RE = /%|pct|margin|per l|\/l|rate|price|density/i;
const PCT_RE = /%|pct/i;
const PRECISE_RE = /per l|\/l|price|rate|density/i;
// Subtotals are matched by name, so a customer called "Total Energies" stays a normal row.
const TOTAL_RE = /^(gross|net)\s+(profit|loss|income|cash|assets|change|increase|decrease|movement)|^total\s+(revenue|income|expenses?|assets?|liabilit|equity|cost|sales|purchases|current|non-?current|operating|other|debit|credit|receivable|payable|cash|capital|profit|loss)/i;
const TOTAL_EXACT = /^(grand\s+)?totals?$/i;
/** Best column to chart first, in order of how useful it usually is. */
const MAIN_ORDER = [/contribution/i, /profit/i, /revenue|sales/i, /amount|balance|outstanding|^total/i, /value|debit|litres/i, /cost/i];
const DATE_RE = /^\d{4}-\d{2}(-\d{2})?/;

function analyse(data) {
  const cols = data?.columns || [];
  const rows = data?.rows || [];
  const info = cols.map((name, j) => {
    const vals = rows.map((r) => r[j]).filter((v) => v !== '' && v != null);
    const nums = vals.filter((v) => toNum(v) !== null);
    const isNum = !ID_RE.test(name) && vals.length > 0 && nums.length / vals.length >= 0.7;
    const distinct = new Set(vals.filter((v) => toNum(v) === null || !isNum).map(String)).size;
    return { j, name, isNum, rate: RATE_RE.test(name), pct: PCT_RE.test(name), precise: PRECISE_RE.test(name), distinct };
  });
  const measures = info.filter((c) => c.isNum);
  const kinds = rows.map((r) => {
    const texts = r.filter((v) => v !== '' && v != null && toNum(v) === null).map(String);
    const hasAmount = measures.some((c) => toNum(r[c.j]) !== null);
    if (texts.some((t) => TOTAL_EXACT.test(t.trim()) || TOTAL_RE.test(t.trim()))) return 'total';
    if (!hasAmount && texts.length) return 'section';
    return 'data';
  });
  const structured = kinds.includes('section');
  const textCols = info.filter((c) => !c.isNum && !ID_RE.test(c.name));
  const pool = textCols.length ? textCols : info.filter((c) => !c.isNum);
  // Statements (profit and loss) read "Section / Account / Amount": the account name is the rightmost text column.
  const labelCol = (pool.length
    ? (structured ? pool[pool.length - 1] : pool.reduce((a, b) => (b.distinct > a.distinct ? b : a)))
    : info[0]) || { j: 0, name: '' };
  const main = measures.filter((c) => !c.rate);
  let defaultMeasure = null;
  MAIN_ORDER.some((re) => { defaultMeasure = main.find((c) => re.test(c.name)) || null; return defaultMeasure; });
  defaultMeasure = defaultMeasure || main[0] || measures[0] || null;
  return { cols, rows, info, measures, labelCol, kinds, defaultMeasure, structured };
}

/* ------------------------------------------------------------------ formatting */

const fmtNum = (n, col) => {
  if (n === null || n === undefined) return '—';
  if (col && col.pct) return `${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
  if (col && col.precise) return n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  if (Number.isInteger(n)) return n.toLocaleString();
  return n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
const compact = (n) => {
  const a = Math.abs(n);
  if (a >= 1e9) return `${(n / 1e9).toFixed(a >= 1e10 ? 0 : 1)}B`;
  if (a >= 1e6) return `${(n / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e4) return `${(n / 1e3).toFixed(0)}K`;
  if (a >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
};
const cut = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
const pretty = (k) => String(k).replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const PALETTE = ['#1e5aa8', '#e67e22', '#14a085', '#8e44ad', '#c0392b', '#7f8c8d'];

const PERIODS = [
  ['This month', () => { const n = new Date(); return [ymd(new Date(n.getFullYear(), n.getMonth(), 1)), ymd(n)]; }],
  ['Last month', () => { const n = new Date(); return [ymd(new Date(n.getFullYear(), n.getMonth() - 1, 1)), ymd(new Date(n.getFullYear(), n.getMonth(), 0))]; }],
  ['This quarter', () => { const n = new Date(); return [ymd(new Date(n.getFullYear(), Math.floor(n.getMonth() / 3) * 3, 1)), ymd(n)]; }],
  ['This year', () => { const n = new Date(); return [ymd(new Date(n.getFullYear(), 0, 1)), ymd(n)]; }],
  ['Last 12 months', () => { const n = new Date(); return [ymd(new Date(n.getFullYear() - 1, n.getMonth(), n.getDate() + 1)), ymd(n)]; }],
  ['All time', () => ['', ymd(new Date())]],
];

const STORE = 'petroerp.reports.v2';
const readStore = () => { try { return JSON.parse(window.localStorage.getItem(STORE) || '{}'); } catch { return {}; } };
const writeStore = (v) => { try { window.localStorage.setItem(STORE, JSON.stringify(v)); } catch { /* private mode */ } };

/* ------------------------------------------------------------------ charts (SVG) */

function useWidth() {
  const ref = useRef(null);
  const [w, setW] = useState(640);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    setW(Math.max(280, Math.floor(el.clientWidth || 640)));
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.floor(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

function niceTicks(min, max, n = 5) {
  let lo = Math.min(0, min);
  let hi = Math.max(0, max);
  if (lo === hi) hi = lo + 1;
  const raw = (hi - lo) / n;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  const out = [];
  for (let t = lo; t <= hi + step / 2; t += step) out.push(Number(t.toFixed(10)));
  return out;
}

function Tip({ x, y, width, title, rows }) {
  const left = Math.min(Math.max(x, 70), width - 70);
  return (
    <div className="rpt-tip" style={{ left, top: y }}>
      <strong>{title}</strong>
      {rows.map((r) => (
        <div key={r.name}><i style={{ background: r.color }} />{r.name}<b>{r.text}</b></div>
      ))}
    </div>
  );
}

/** Vertical bars, one group per label, up to three series side by side. */
function BarChart({ labels, series, fmt, height = 300 }) {
  const [ref, W] = useWidth();
  const [hover, setHover] = useState(null);
  const n = labels.length;
  const rotate = n > Math.floor((W - 70) / 64);
  const m = { t: 14, r: 14, b: rotate ? 74 : 36, l: 58 };
  const pw = W - m.l - m.r;
  const ph = height - m.t - m.b;
  const all = series.flatMap((s) => s.values);
  const ticks = niceTicks(Math.min(...all, 0), Math.max(...all, 0));
  const lo = ticks[0];
  const hi = ticks[ticks.length - 1];
  const y = (v) => m.t + ph * (1 - (v - lo) / (hi - lo || 1));
  const bw = pw / n;
  const gw = Math.min(bw * 0.72, 64 * series.length);
  const sw = gw / series.length;
  return (
    <div className="rpt-chart" ref={ref} style={{ height }}>
      <svg width={W} height={height} role="img" aria-label="Bar chart">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={m.l} x2={W - m.r} y1={y(t)} y2={y(t)} className={t === 0 ? 'rpt-zero' : 'rpt-gl'} />
            <text x={m.l - 8} y={y(t) + 3.5} textAnchor="end" className="rpt-axis">{compact(t)}</text>
          </g>
        ))}
        {labels.map((lb, i) => {
          const cx = m.l + bw * i + bw / 2;
          return (
            <g key={lb + i} onMouseEnter={() => setHover({ i, x: cx, y: m.t })} onMouseLeave={() => setHover(null)}>
              <rect x={m.l + bw * i} y={m.t} width={bw} height={ph} fill="transparent" />
              {hover && hover.i === i && <rect x={m.l + bw * i} y={m.t} width={bw} height={ph} className="rpt-hover" />}
              {series.map((s, k) => {
                const v = s.values[i];
                const top = y(Math.max(v, 0));
                const h = Math.max(Math.abs(y(v) - y(0)), v === 0 ? 0 : 1);
                return (
                  <rect key={s.name} x={cx - gw / 2 + sw * k + 1} y={top} width={Math.max(sw - 2, 2)} height={h} rx="2"
                        fill={series.length === 1 && v < 0 ? '#c0392b' : s.color} />
                );
              })}
              <text
                x={cx} y={height - m.b + 16} className="rpt-axis" textAnchor={rotate ? 'end' : 'middle'}
                transform={rotate ? `rotate(-35 ${cx} ${height - m.b + 16})` : undefined}
              >{cut(lb, rotate ? 16 : 11)}</text>
            </g>
          );
        })}
      </svg>
      {hover && (
        <Tip x={hover.x} y={hover.y} width={W} title={labels[hover.i]}
             rows={series.map((s) => ({ name: s.name, color: s.color, text: fmt(s.values[hover.i], s) }))} />
      )}
    </div>
  );
}

/** Ranked horizontal bars: best for long names. One measure. */
function HBarChart({ labels, series, fmt }) {
  const [ref, W] = useWidth();
  const s = series[0];
  const lw = Math.min(190, Math.max(110, W * 0.3));
  const rowH = 30;
  const max = Math.max(...s.values.map(Math.abs), 1);
  const pw = W - lw - 96;
  return (
    <div className="rpt-chart" ref={ref}>
      <svg width={W} height={labels.length * rowH + 8} role="img" aria-label="Ranked bar chart">
        {labels.map((lb, i) => {
          const v = s.values[i];
          const bar = Math.max((Math.abs(v) / max) * pw, v === 0 ? 0 : 2);
          const cy = 4 + i * rowH;
          return (
            <g key={lb + i}>
              <title>{`${lb}: ${fmt(v, s)}`}</title>
              <text x={lw - 10} y={cy + rowH / 2 + 3.5} textAnchor="end" className="rpt-label">{cut(lb, 26)}</text>
              <rect x={lw} y={cy + 5} width={pw} height={rowH - 12} rx="3" className="rpt-track" />
              <rect x={lw} y={cy + 5} width={bar} height={rowH - 12} rx="3" fill={v < 0 ? '#c0392b' : PALETTE[0]} opacity={i === 0 ? 1 : 0.82} />
              <text x={lw + bar + 8} y={cy + rowH / 2 + 3.5} className="rpt-value">{fmt(v, s)}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/** Share of the total: top items and the rest as "Other". Positive values only. */
function DonutChart({ labels, series, fmt }) {
  const s = series[0];
  const items = labels.map((l, i) => ({ l, v: Math.max(s.values[i], 0) })).filter((x) => x.v > 0).sort((a, b) => b.v - a.v);
  const head = items.slice(0, 6);
  const rest = items.slice(6).reduce((t, x) => t + x.v, 0);
  const parts = rest > 0 ? [...head, { l: 'Other', v: rest }] : head;
  const total = parts.reduce((t, x) => t + x.v, 0) || 1;
  const R = 82;
  const r = 52;
  let a0 = -Math.PI / 2;
  const arcs = parts.map((p, i) => {
    const a1 = a0 + (p.v / total) * Math.PI * 2;
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const pt = (rad, a) => [105 + rad * Math.cos(a), 105 + rad * Math.sin(a)];
    const [x0, y0] = pt(R, a0); const [x1, y1] = pt(R, a1); const [x2, y2] = pt(r, a1); const [x3, y3] = pt(r, a0);
    const d = parts.length === 1
      ? `M105 ${105 - R} A${R} ${R} 0 1 1 104.99 ${105 - R} L104.99 ${105 - r} A${r} ${r} 0 1 0 105 ${105 - r} Z`
      : `M${x0} ${y0} A${R} ${R} 0 ${large} 1 ${x1} ${y1} L${x2} ${y2} A${r} ${r} 0 ${large} 0 ${x3} ${y3} Z`;
    a0 = a1;
    return { ...p, d, color: PALETTE[i % PALETTE.length] };
  });
  return (
    <div className="rpt-donut">
      <svg width="210" height="210" viewBox="0 0 210 210" role="img" aria-label="Share chart">
        {arcs.map((a) => <path key={a.l} d={a.d} fill={a.color}><title>{`${a.l}: ${fmt(a.v, s)} (${((a.v / total) * 100).toFixed(1)}%)`}</title></path>)}
        <text x="105" y="100" textAnchor="middle" className="rpt-donut-total">{compact(total)}</text>
        <text x="105" y="118" textAnchor="middle" className="rpt-axis">{cut(s.name, 20)}</text>
      </svg>
      <ul className="rpt-legend">
        {arcs.map((a) => (
          <li key={a.l}>
            <i style={{ background: a.color }} /><span title={a.l}>{cut(a.l, 28)}</span>
            <b>{((a.v / total) * 100).toFixed(1)}%</b><em>{fmt(a.v, s)}</em>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Lines over the labels in order (dates or months read left to right). */
function LineChart({ labels, series, fmt, height = 300 }) {
  const [ref, W] = useWidth();
  const [hover, setHover] = useState(null);
  const n = labels.length;
  const m = { t: 14, r: 18, b: 40, l: 58 };
  const pw = W - m.l - m.r;
  const ph = height - m.t - m.b;
  const all = series.flatMap((s) => s.values);
  const ticks = niceTicks(Math.min(...all, 0), Math.max(...all, 0));
  const lo = ticks[0];
  const hi = ticks[ticks.length - 1];
  const y = (v) => m.t + ph * (1 - (v - lo) / (hi - lo || 1));
  const x = (i) => (n === 1 ? m.l + pw / 2 : m.l + (pw * i) / (n - 1));
  const every = Math.ceil(n / Math.max(Math.floor(pw / 80), 1));
  return (
    <div className="rpt-chart" ref={ref} style={{ height }}>
      <svg width={W} height={height} role="img" aria-label="Line chart">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={m.l} x2={W - m.r} y1={y(t)} y2={y(t)} className={t === 0 ? 'rpt-zero' : 'rpt-gl'} />
            <text x={m.l - 8} y={y(t) + 3.5} textAnchor="end" className="rpt-axis">{compact(t)}</text>
          </g>
        ))}
        {series.map((s, k) => {
          const pts = s.values.map((v, i) => `${x(i)},${y(v)}`);
          return (
            <g key={s.name}>
              {k === 0 && n > 1 && <path d={`M${x(0)},${y(0)} L${pts.join(' L')} L${x(n - 1)},${y(0)} Z`} fill={s.color} opacity="0.1" />}
              <polyline points={pts.join(' ')} fill="none" stroke={s.color} strokeWidth="2.2" strokeLinejoin="round" />
              {s.values.map((v, i) => <circle key={labels[i] + i} cx={x(i)} cy={y(v)} r={hover === i ? 4.5 : 3} fill={s.color} />)}
            </g>
          );
        })}
        {labels.map((lb, i) => (i % every === 0 ? (
          <text key={lb + i} x={x(i)} y={height - m.b + 18} textAnchor="middle" className="rpt-axis">{cut(lb, 10)}</text>
        ) : null))}
        {labels.map((lb, i) => (
          <rect key={`h${lb}${i}`} x={x(i) - pw / Math.max(n - 1, 1) / 2} y={m.t} width={pw / Math.max(n - 1, 1)} height={ph} fill="transparent"
                onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} />
        ))}
      </svg>
      {hover !== null && (
        <Tip x={x(hover)} y={m.t} width={W} title={labels[hover]} rows={series.map((s) => ({ name: s.name, color: s.color, text: fmt(s.values[hover], s) }))} />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ the page */

const KIND_TIPS = {
  bar: 'Compare items side by side',
  hbar: 'Ranked list, best for long names',
  donut: 'Share of the total',
  line: 'Change in order, for dates and months',
};

export default function Reports() {
  const { companyParams, activeCompanyObj, notify } = useApp();
  const saved = useMemo(readStore, []);
  const [allowed, setAllowed] = useState([]);
  const [loadingList, setLoadingList] = useState(true);
  const [selected, setSelected] = useState(saved.selected || '');
  const [menuSearch, setMenuSearch] = useState('');
  const [open, setOpen] = useState({});
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const firstOfMonth = ymd(new Date(new Date().getFullYear(), new Date().getMonth(), 1));
  const blank = { date_from: firstOfMonth, date_to: ymd(new Date()), country: '', product: '', customer: '', shipment: '' };
  const [filters, setFilters] = useState({ ...blank, ...(saved.filters || {}) });
  const [draft, setDraft] = useState({ ...blank, ...(saved.filters || {}) });
  const [lists, setLists] = useState({ products: [], customers: [], shipments: [] });
  const [showFilters, setShowFilters] = useState(true);

  /* what the chart shows */
  const [kind, setKind] = useState('');
  const [picked, setPicked] = useState([]);
  const [topN, setTopN] = useState(10);
  /* the table */
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);

  useEffect(() => {
    api.reports.list()
      .then((r) => {
        const names = r.map((x) => x.name);
        setAllowed(names);
        setSelected((cur) => (cur && names.includes(cur) ? cur : names[0] || ''));
      })
      .catch((e) => setError(errorMessage(e)))
      .finally(() => setLoadingList(false));
  }, []);

  useEffect(() => {
    const cp = companyParams();
    Promise.all([
      api.products.listAll({ ...cp }).catch(() => []),
      api.customers.listAll({ ...cp }).catch(() => []),
      api.shipments.listAll({ ...cp }).catch(() => []),
    ]).then(([products, customers, shipments]) => setLists({ products, customers, shipments }));
  }, [companyParams]);

  const run = useCallback(async () => {
    if (!selected) return;
    setLoading(true); setError('');
    try {
      const params = Object.fromEntries(Object.entries({ ...filters, ...companyParams() }).filter(([, v]) => v !== '' && v != null));
      setData(await api.reports.run(selected, params));
    } catch (err) { setData(null); setError(errorMessage(err)); }
    finally { setLoading(false); }
  }, [selected, filters, companyParams]);

  useEffect(() => { run(); }, [run, tick]);
  useEffect(() => { writeStore({ selected, filters }); }, [selected, filters]);
  useEffect(() => { setKind(''); setPicked([]); setSearch(''); setSort(null); setPage(1); }, [selected]);
  useEffect(() => { setPage(1); }, [search, sort, pageSize, data]);

  const grouped = useMemo(() => {
    const map = {};
    Object.entries(REPORT_GROUPS).forEach(([g, names]) => {
      const list = names.filter((n) => allowed.includes(n));
      if (list.length) map[g] = list;
    });
    const mapped = Object.values(REPORT_GROUPS).flat();
    const rest = allowed.filter((n) => !mapped.includes(n));
    if (rest.length) map.Other = rest;
    return map;
  }, [allowed]);

  const q = menuSearch.trim().toLowerCase();
  const visibleGroups = useMemo(() => {
    if (!q) return grouped;
    const out = {};
    Object.entries(grouped).forEach(([g, names]) => {
      const hit = names.filter((n) => `${labelOf(n)} ${aboutOf(n)}`.toLowerCase().includes(q));
      if (hit.length) out[g] = hit;
    });
    return out;
  }, [grouped, q]);

  const A = useMemo(() => analyse(data), [data]);
  const measureCols = A.measures;
  const active = useMemo(() => {
    const chosen = picked.map((j) => measureCols.find((c) => c.j === j)).filter(Boolean);
    if (chosen.length) return chosen;
    return A.defaultMeasure ? [A.defaultMeasure] : [];
  }, [picked, measureCols, A.defaultMeasure]);

  /* chart data: data rows that have a label and a number, biggest first unless it reads as a timeline */
  const chart = useMemo(() => {
    if (!active.length) return null;
    const lab = A.labelCol.j;
    let items = [];
    A.rows.forEach((r, i) => {
      if (A.kinds[i] !== 'data') return;
      const label = r[lab];
      if (label === '' || label == null || (toNum(label) !== null && ID_RE.test(A.labelCol.name))) return;
      const vals = active.map((c) => toNum(r[c.j]));
      if (vals[0] === null) return;
      items.push({ label: String(label), vals: vals.map((v) => v ?? 0) });
    });
    const timeline = items.length > 1 && items.every((it) => DATE_RE.test(it.label));
    if (timeline) items = [...items].sort((a, b) => (a.label < b.label ? -1 : 1));
    else items = [...items].sort((a, b) => Math.abs(b.vals[0]) - Math.abs(a.vals[0]));
    const total = items.length;
    const shown = timeline ? items.slice(-Math.max(topN, 12)) : (topN ? items.slice(0, topN) : items);
    return { items: shown, total, all: items, timeline };
  }, [A, active, topN]);

  const chartKind = kind || (chart && (chart.timeline ? 'line' : chart.items.length > 12 || chart.items.some((i) => i.label.length > 14) ? 'hbar' : 'bar')) || 'bar';
  const multi = active.length > 1;
  const series = chart ? active.map((c, k) => ({ name: c.name, color: PALETTE[k], col: c, values: chart.items.map((it) => it.vals[k]) })) : [];
  const fmtSeries = (v, s) => fmtNum(v, s && s.col);

  /* KPI cards: the report's own summary, then the totals of its main amounts */
  const kpis = useMemo(() => {
    if (!data) return [];
    const out = [];
    const sum = data.summary || {};
    const ccy = typeof sum.currency === 'string' ? sum.currency : '';
    Object.entries(sum).forEach(([k, v]) => {
      if (k === 'currency' || v === null || v === undefined || v === '') return;
      if (typeof v === 'boolean') { out.push({ label: pretty(k), text: v ? 'Yes' : 'No', tone: v ? 'good' : 'bad' }); return; }
      const nv = toNum(v);
      out.push({ label: pretty(k), text: nv !== null ? `${ccy ? `${ccy} ` : ''}${fmtNum(nv)}` : String(v), tone: nv !== null && nv < 0 ? 'bad' : '' });
    });
    const have = new Set(out.map((k) => k.label.toLowerCase()));
    if (!A.structured) {
      const rank = (c) => { const k = MAIN_ORDER.findIndex((re) => re.test(c.name)); return k < 0 ? 99 : k; };
      [...A.measures.filter((c) => !c.rate)].sort((a, b) => rank(a) - rank(b)).slice(0, 4).forEach((c) => {
        if (out.length >= 4) return;
        const t = A.rows.reduce((s, r, i) => (A.kinds[i] === 'data' ? s + (toNum(r[c.j]) || 0) : s), 0);
        if (have.has(c.name.toLowerCase()) || have.has(`total ${c.name}`.toLowerCase())) return;
        out.push({ label: `Total ${c.name.toLowerCase()}`, text: fmtNum(t, c), tone: t < 0 ? 'bad' : '' });
      });
    }
    const dataRows = A.kinds.filter((k) => k === 'data').length;
    out.unshift({ label: 'Rows', text: dataRows.toLocaleString(), tone: '' });
    return out.slice(0, 5);
  }, [data, A]);

  /* plain-language insights on the first chosen measure */
  const notes = useMemo(() => {
    // On a statement (profit and loss) the lines are not parts of one whole, so shares would mislead.
    if (!chart || !active.length || chart.all.length < 2 || A.structured) return [];
    const c = active[0];
    const items = chart.all.map((it) => ({ label: it.label, v: it.vals[0] }));
    const total = items.reduce((s, x) => s + x.v, 0);
    const top = items[0];
    const out = [];
    const f = (v) => fmtNum(v, c);
    if (c.rate) {
      const avg = total / items.length;
      const hi = items.reduce((a, b) => (b.v > a.v ? b : a));
      const lo = items.reduce((a, b) => (b.v < a.v ? b : a));
      out.push(`Average ${c.name.toLowerCase()} is ${f(avg)}.`);
      out.push(`Highest: ${hi.label} at ${f(hi.v)}. Lowest: ${lo.label} at ${f(lo.v)}.`);
      return out;
    }
    if (total > 0 && top.v > 0) out.push(`${top.label} is the largest ${c.name.toLowerCase()}: ${f(top.v)}, ${((top.v / total) * 100).toFixed(1)}% of the total ${f(total)}.`);
    if (items.length >= 5 && total > 0) {
      const t3 = items.slice(0, 3).reduce((s, x) => s + Math.max(x.v, 0), 0);
      out.push(`The top three make up ${((t3 / total) * 100).toFixed(0)}% of the total.`);
    }
    const avg = total / items.length;
    out.push(`Average per ${cut(A.labelCol.name.toLowerCase() || 'item', 20)}: ${f(avg)}. ${items.filter((x) => x.v > avg).length} of ${items.length} are above it.`);
    const neg = items.filter((x) => x.v < 0);
    if (neg.length) out.push(`${neg.length} ${neg.length === 1 ? 'item is' : 'items are'} negative, the worst being ${neg.reduce((a, b) => (b.v < a.v ? b : a)).label}.`);
    return out;
  }, [chart, active, A.labelCol, A.structured]);

  /* the table */
  const view = useMemo(() => {
    const idx = A.rows.map((_, i) => i);
    const s = search.trim().toLowerCase();
    let rows = idx;
    if (s) rows = rows.filter((i) => A.kinds[i] === 'data' && A.rows[i].some((v) => String(v).toLowerCase().includes(s)));
    if (sort && !A.structured) {
      const col = A.info[sort.j];
      const body = rows.filter((i) => A.kinds[i] === 'data');
      const tail = rows.filter((i) => A.kinds[i] !== 'data');
      body.sort((a, b) => {
        const va = A.rows[a][sort.j]; const vb = A.rows[b][sort.j];
        const na = toNum(va); const nb = toNum(vb);
        const cmp = col.isNum && na !== null && nb !== null ? na - nb : String(va ?? '').localeCompare(String(vb ?? ''), undefined, { numeric: true });
        return sort.dir === 'asc' ? cmp : -cmp;
      });
      rows = [...body, ...tail];
    }
    return rows;
  }, [A, search, sort]);
  const paged = A.structured ? view : view.slice((page - 1) * pageSize, page * pageSize);
  const pages = A.structured ? 1 : Math.max(Math.ceil(view.length / pageSize), 1);
  const barMax = useMemo(() => {
    const c = active[0];
    if (!c) return 0;
    return Math.max(...A.rows.map((r, i) => (A.kinds[i] === 'data' ? Math.abs(toNum(r[c.j]) || 0) : 0)), 0);
  }, [A, active]);

  const toggleSort = (j) => setSort((cur) => (!cur || cur.j !== j ? { j, dir: 'desc' } : cur.dir === 'desc' ? { j, dir: 'asc' } : null));
  const toggleMeasure = (j) => setPicked((cur) => {
    const base = cur.length ? cur : (A.defaultMeasure ? [A.defaultMeasure.j] : []);
    if (base.includes(j)) return base.length > 1 ? base.filter((x) => x !== j) : base;
    return [...base, j].slice(-3);
  });

  const exportFile = async (fmt) => {
    try {
      const params = Object.fromEntries(Object.entries({ ...filters, ...companyParams() }).filter(([, v]) => v !== '' && v != null));
      await api.reports.download(selected, params, fmt);
    } catch (err) { notify(errorMessage(err), 'error'); }
  };
  const exportCsv = () => {
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const text = [A.cols.map(esc).join(','), ...view.map((i) => A.rows[i].map(esc).join(','))].join('\n');
    const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url; a.download = `${selected}_${ymd(new Date())}.csv`; a.click();
    URL.revokeObjectURL(url);
  };

  const applyFilters = () => setFilters({ ...draft });
  const resetFilters = () => { setDraft({ ...blank }); setFilters({ ...blank }); };
  const setPeriod = (fn) => { const [a, b] = fn(); const next = { ...draft, date_from: a, date_to: b }; setDraft(next); setFilters(next); };
  const activeChips = [
    filters.date_from || filters.date_to ? ['Period', `${filters.date_from || 'start'} to ${filters.date_to || 'today'}`] : null,
    filters.country && ['Country', filters.country],
    filters.product && ['Product', (lists.products.find((p) => String(p.id) === String(filters.product)) || {}).name || filters.product],
    filters.customer && ['Customer', (lists.customers.find((c) => String(c.id) === String(filters.customer)) || {}).name || filters.customer],
    filters.shipment && ['Shipment', (lists.shipments.find((s) => String(s.id) === String(filters.shipment)) || {}).reference || filters.shipment],
  ].filter(Boolean);
  const dirty = JSON.stringify(draft) !== JSON.stringify(filters);

  const hasData = !!data && !!A.rows.length;

  return (
    <div className="rpt">
      <style>{CSS}</style>

      <div className="page-header">
        <div className="page-header__lead">
          <div className="page-header__text">
            <h1 className="page-title">Reports</h1>
            <p className="page-subtitle">
              {activeCompanyObj ? activeCompanyObj.name : 'All entities'} · {allowed.length} report{allowed.length === 1 ? '' : 's'} available
            </p>
          </div>
        </div>
        <div className="page-header__actions">
          {selected && (
            <>
              <button className="btn btn-secondary" onClick={() => exportFile('xlsx')} title="Download as an Excel file"><i className="bi bi-file-earmark-excel"></i> Excel</button>
              <button className="btn btn-secondary" onClick={() => exportFile('pdf')} title="Download as a PDF"><i className="bi bi-file-earmark-pdf"></i> PDF</button>
              <button className="btn btn-secondary" onClick={exportCsv} disabled={!hasData} title="Download what is shown in the table"><i className="bi bi-filetype-csv"></i> CSV</button>
              <button className="btn btn-primary" onClick={() => setTick((t) => t + 1)} disabled={loading}><i className="bi bi-arrow-clockwise"></i> {loading ? 'Running...' : 'Refresh'}</button>
            </>
          )}
        </div>
      </div>

      <div className="rpt-layout">
        {/* ---------------------------------------------------- report picker */}
        <aside className="rpt-side page-card">
          <div className="rpt-side__search">
            <i className="bi bi-search" aria-hidden="true"></i>
            <input className="form-control" placeholder="Find a report..." value={menuSearch} onChange={(e) => setMenuSearch(e.target.value)} aria-label="Find a report" />
          </div>
          {loadingList ? <p className="text-muted-soft p-3 mb-0">Loading...</p>
            : !allowed.length ? <p className="text-muted-soft p-3 mb-0">No reports for your role.</p>
              : Object.entries(visibleGroups).map(([g, names]) => (
                <div key={g} className="rpt-group">
                  <button type="button" className="rpt-group__head" onClick={() => setOpen((o) => ({ ...o, [g]: o[g] === false }))} aria-expanded={open[g] !== false}>
                    <i className={`bi ${GROUP_ICON[g] || 'bi-folder'}`}></i>
                    <span>{g}<small>{GROUP_HINT[g] || ''}</small></span>
                    <i className={`bi ${open[g] === false ? 'bi-chevron-right' : 'bi-chevron-down'} rpt-chev`}></i>
                  </button>
                  {open[g] !== false && names.map((n) => (
                    <button key={n} type="button" className={`rpt-item ${selected === n ? 'is-active' : ''}`} onClick={() => setSelected(n)}>
                      {labelOf(n)}
                    </button>
                  ))}
                </div>
              ))}
          {!loadingList && q && !Object.keys(visibleGroups).length && <p className="text-muted-soft p-3 mb-0">No report matches "{menuSearch}".</p>}
        </aside>

        <div className="rpt-main">
          {/* small screens: a plain select instead of the side list */}
          <select className="form-select rpt-mobile-pick" value={selected} onChange={(e) => setSelected(e.target.value)} aria-label="Report">
            {allowed.map((n) => <option key={n} value={n}>{labelOf(n)}</option>)}
          </select>

          {/* ---------------------------------------------------- title and filters */}
          <section className="page-card rpt-head">
            <div className="rpt-head__row">
              <div>
                <h2 className="rpt-title">{data?.title || (selected ? labelOf(selected) : 'Report')}</h2>
                <p className="rpt-about">{aboutOf(selected)}</p>
              </div>
              <button type="button" className="btn btn-sm btn-secondary" onClick={() => setShowFilters((s) => !s)}>
                <i className="bi bi-funnel"></i> {showFilters ? 'Hide filters' : 'Filters'}
              </button>
            </div>

            {showFilters && (
              <div className="rpt-filters">
                <div className="rpt-presets" role="group" aria-label="Period">
                  {PERIODS.map(([name, fn]) => <button key={name} type="button" className="rpt-chipbtn" onClick={() => setPeriod(fn)}>{name}</button>)}
                </div>
                <div className="rpt-grid">
                  <label>From<input type="date" className="form-control" value={draft.date_from} onChange={(e) => setDraft({ ...draft, date_from: e.target.value })} /></label>
                  <label>To<input type="date" className="form-control" value={draft.date_to} onChange={(e) => setDraft({ ...draft, date_to: e.target.value })} /></label>
                  <label>Country
                    <input className="form-control" list="rpt-countries" placeholder="All" value={draft.country} onChange={(e) => setDraft({ ...draft, country: e.target.value.toUpperCase() })} />
                    <datalist id="rpt-countries"><option value="KE" /><option value="CD" /><option value="UG" /><option value="TZ" /><option value="RW" /></datalist>
                  </label>
                  <label>Product
                    <select className="form-select" value={draft.product} onChange={(e) => setDraft({ ...draft, product: e.target.value })}>
                      <option value="">All products</option>
                      {lists.products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                  </label>
                  <label>Customer
                    <select className="form-select" value={draft.customer} onChange={(e) => setDraft({ ...draft, customer: e.target.value })}>
                      <option value="">All customers</option>
                      {lists.customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                  </label>
                  <label>Shipment
                    <select className="form-select" value={draft.shipment} onChange={(e) => setDraft({ ...draft, shipment: e.target.value })}>
                      <option value="">All shipments</option>
                      {lists.shipments.map((s) => <option key={s.id} value={s.id}>{s.reference}</option>)}
                    </select>
                  </label>
                </div>
                <div className="rpt-filters__actions">
                  <button type="button" className="btn btn-primary" onClick={applyFilters} disabled={loading || !dirty}>
                    <i className="bi bi-play-fill"></i> {loading ? 'Running...' : dirty ? 'Run report' : 'Up to date'}
                  </button>
                  <button type="button" className="btn btn-secondary" onClick={resetFilters}>Reset</button>
                </div>
              </div>
            )}
            {!showFilters && activeChips.length > 0 && (
              <div className="chip-row">{activeChips.map(([k, v]) => <span key={k} className="filter-chip">{k}: {v}</span>)}</div>
            )}
          </section>

          {error && (
            <div className="alert alert-danger" role="alert">
              <span style={{ flex: 1 }}>{error}</span>
              <button type="button" className="btn btn-sm btn-outline-danger" onClick={() => setTick((t) => t + 1)}>Try again</button>
            </div>
          )}

          {loading && !data && (
            <section className="page-card rpt-skel"><div className="rpt-kpis">{[0, 1, 2, 3].map((i) => <div key={i} className="rpt-kpi rpt-pulse" />)}</div><div className="rpt-pulse rpt-skel__chart" /></section>
          )}

          {!loading && !error && data && !hasData && (
            <section className="page-card">
              <div className="empty-state">
                <i className="bi bi-bar-chart-line"></i>
                <h6>No data for these filters</h6>
                <p className="text-muted-soft">Try a wider period, such as "This year" or "All time", or clear the country, product or customer.</p>
              </div>
            </section>
          )}

          {hasData && (
            <div className={loading ? 'rpt-dim' : ''}>
              {/* ---------------------------------------------------- KPI cards */}
              <div className="rpt-kpis">
                {kpis.map((k) => (
                  <div key={k.label} className={`rpt-kpi ${k.tone ? `rpt-kpi--${k.tone}` : ''}`}>
                    <span>{k.label}</span>
                    <strong>{k.text}</strong>
                  </div>
                ))}
              </div>

              {/* ---------------------------------------------------- chart */}
              {chart && chart.items.length > 0 && active.length > 0 && (
                <section className="page-card rpt-chartcard">
                  <div className="rpt-chartcard__bar">
                    <div>
                      <span className="panel-title"><i className="bi bi-bar-chart-line text-brand"></i> {active.map((c) => c.name).join(' and ')}</span>
                      <span className="chart-card__subtitle rpt-by">by {A.labelCol.name.toLowerCase() || 'item'}{chart.total > chart.items.length ? ` · ${chart.timeline ? 'latest' : 'top'} ${chart.items.length} of ${chart.total}` : ''}</span>
                    </div>
                    <div className="rpt-ctrls">
                      <div className="rpt-seg" role="group" aria-label="Chart type">
                        {[['bar', 'bi-bar-chart-fill', 'Bars'], ['hbar', 'bi-list-nested', 'Ranked'], ['donut', 'bi-pie-chart-fill', 'Share'], ['line', 'bi-graph-up', 'Trend']].map(([k, icon, name]) => (
                          <button key={k} type="button" className={chartKind === k ? 'is-on' : ''} onClick={() => setKind(k)} title={KIND_TIPS[k]}>
                            <i className={`bi ${icon}`}></i><span>{name}</span>
                          </button>
                        ))}
                      </div>
                      {!chart.timeline && (
                        <select className="form-select form-select-sm rpt-top" value={topN} onChange={(e) => setTopN(Number(e.target.value))} aria-label="How many to show">
                          <option value={5}>Top 5</option><option value={10}>Top 10</option><option value={15}>Top 15</option><option value={0}>All</option>
                        </select>
                      )}
                    </div>
                  </div>

                  {measureCols.length > 1 && (
                    <div className="rpt-measures" role="group" aria-label="Measures to chart">
                      <span>Show</span>
                      {measureCols.map((c) => {
                        const on = active.some((a) => a.j === c.j);
                        return <button key={c.j} type="button" className={`rpt-chipbtn ${on ? 'is-on' : ''}`} onClick={() => toggleMeasure(c.j)} aria-pressed={on}>{c.name}</button>;
                      })}
                      {multi && <em>up to three; the first sets the order</em>}
                    </div>
                  )}

                  <div className="rpt-chartbody">
                    {chartKind === 'bar' && <BarChart labels={chart.items.map((i) => i.label)} series={series} fmt={fmtSeries} />}
                    {chartKind === 'hbar' && <HBarChart labels={chart.items.map((i) => i.label)} series={series} fmt={fmtSeries} />}
                    {chartKind === 'donut' && <DonutChart labels={chart.items.map((i) => i.label)} series={series} fmt={fmtSeries} />}
                    {chartKind === 'line' && <LineChart labels={chart.items.map((i) => i.label)} series={series} fmt={fmtSeries} />}
                  </div>
                  {multi && chartKind !== 'bar' && chartKind !== 'line' && <p className="rpt-note">This view shows the first measure only. Use Bars or Trend to compare several.</p>}
                  {multi && (
                    <div className="rpt-key">{series.map((s) => <span key={s.name}><i style={{ background: s.color }} />{s.name}</span>)}</div>
                  )}

                  {notes.length > 0 && (
                    <div className="rpt-insights">
                      <strong><i className="bi bi-lightbulb"></i> What stands out</strong>
                      <ul>{notes.map((t) => <li key={t}>{t}</li>)}</ul>
                    </div>
                  )}
                </section>
              )}

              {/* ---------------------------------------------------- table */}
              <section className="page-card">
                <div className="table-wrap__header">
                  <span className="panel-title"><i className="bi bi-table text-brand"></i> Details</span>
                  <div className="rpt-tools">
                    <div className="search-bar__field rpt-tsearch">
                      <i className="bi bi-search" aria-hidden="true"></i>
                      <input className="form-control" placeholder="Search this report..." value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search rows" />
                      {search && <button type="button" className="search-bar__clear" onClick={() => setSearch('')} aria-label="Clear search"><i className="bi bi-x-lg"></i></button>}
                    </div>
                    <span className="chart-card__subtitle">{view.length.toLocaleString()} of {A.rows.length.toLocaleString()} rows</span>
                  </div>
                </div>
                <div className="table-wrap">
                  <div className="table-responsive rpt-scroll">
                    <table className="table table-hover mb-0 rpt-table">
                      <thead>
                        <tr>
                          {A.info.map((c) => {
                            const on = sort && sort.j === c.j;
                            return (
                              <th key={c.j} className={c.isNum ? 'text-right' : ''}>
                                {A.structured ? c.name : (
                                  <button type="button" className="rpt-th" onClick={() => toggleSort(c.j)} title="Click to sort">
                                    {c.name}<i className={`bi ${on ? (sort.dir === 'desc' ? 'bi-sort-down' : 'bi-sort-up') : 'bi-arrow-down-up'} ${on ? 'is-on' : ''}`}></i>
                                  </button>
                                )}
                              </th>
                            );
                          })}
                        </tr>
                      </thead>
                      <tbody>
                        {paged.map((i) => {
                          const r = A.rows[i];
                          const kd = A.kinds[i];
                          return (
                            <tr key={i} className={kd === 'total' ? 'rpt-row--total' : kd === 'section' ? 'rpt-row--section' : ''}>
                              {A.info.map((c) => {
                                const v = r[c.j];
                                const n = c.isNum ? toNum(v) : null;
                                if (n !== null) {
                                  const bar = active[0] && active[0].j === c.j && kd === 'data' && barMax ? Math.min((Math.abs(n) / barMax) * 100, 100) : 0;
                                  return (
                                    <td key={c.j} className={`cell-num ${n < 0 ? 'rpt-neg' : ''}`}
                                        style={bar ? { backgroundImage: `linear-gradient(90deg, rgba(30,90,168,0.13) ${bar}%, transparent ${bar}%)` } : undefined}>
                                      {fmtNum(n, c)}
                                    </td>
                                  );
                                }
                                return <td key={c.j} className={c.isNum ? 'cell-num' : ''}>{v === '' || v == null ? (kd === 'data' && !A.structured ? '—' : '') : String(v)}</td>;
                              })}
                            </tr>
                          );
                        })}
                        {!paged.length && <tr><td colSpan={A.info.length} className="text-center text-muted-soft p-4">No row matches "{search}".</td></tr>}
                      </tbody>
                    </table>
                  </div>
                </div>
                {!A.structured && view.length > 10 && (
                  <div className="rpt-pager">
                    <label>Rows per page
                      <select className="form-select form-select-sm" value={pageSize} onChange={(e) => setPageSize(Number(e.target.value))}>
                        {[10, 25, 50, 100].map((n) => <option key={n} value={n}>{n}</option>)}
                      </select>
                    </label>
                    <span>{(page - 1) * pageSize + 1}-{Math.min(page * pageSize, view.length)} of {view.length.toLocaleString()}</span>
                    <div>
                      <button type="button" className="btn btn-sm btn-secondary" onClick={() => setPage(1)} disabled={page === 1} aria-label="First page"><i className="bi bi-chevron-double-left"></i></button>
                      <button type="button" className="btn btn-sm btn-secondary" onClick={() => setPage((p) => Math.max(p - 1, 1))} disabled={page === 1} aria-label="Previous page"><i className="bi bi-chevron-left"></i></button>
                      <span className="rpt-pg">Page {page} of {pages}</span>
                      <button type="button" className="btn btn-sm btn-secondary" onClick={() => setPage((p) => Math.min(p + 1, pages))} disabled={page === pages} aria-label="Next page"><i className="bi bi-chevron-right"></i></button>
                      <button type="button" className="btn btn-sm btn-secondary" onClick={() => setPage(pages)} disabled={page === pages} aria-label="Last page"><i className="bi bi-chevron-double-right"></i></button>
                    </div>
                  </div>
                )}
              </section>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ styles (scoped to .rpt) */

const CSS = `
.rpt { --rpt-brand:#1e5aa8; --rpt-line:var(--border-color, rgba(127,127,127,.28)); --rpt-soft:rgba(127,127,127,.07); }
.rpt-layout { display:grid; grid-template-columns:264px minmax(0,1fr); gap:16px; align-items:start; }
.rpt-side { padding:0; position:sticky; top:12px; max-height:calc(100vh - 24px); overflow:auto; }
.rpt-side__search { position:relative; padding:12px; border-bottom:1px solid var(--rpt-line); }
.rpt-side__search i { position:absolute; left:23px; top:50%; transform:translateY(-50%); opacity:.5; font-size:.85rem; }
.rpt-side__search input { padding-left:32px; }
.rpt-group { border-bottom:1px solid var(--rpt-line); padding:6px 0; }
.rpt-group:last-child { border-bottom:0; }
.rpt-group__head { display:flex; align-items:center; gap:10px; width:100%; background:none; border:0; padding:8px 14px; text-align:left; color:inherit; cursor:pointer; }
.rpt-group__head > i:first-child { color:var(--rpt-brand); font-size:1.05rem; }
.rpt-group__head span { flex:1; font-weight:600; font-size:.875rem; line-height:1.2; }
.rpt-group__head small { display:block; font-weight:400; font-size:.72rem; opacity:.62; margin-top:2px; }
.rpt-chev { opacity:.45; font-size:.75rem; }
.rpt-item { display:block; width:100%; text-align:left; background:none; border:0; border-left:3px solid transparent; padding:7px 14px 7px 40px; font-size:.84rem; color:inherit; cursor:pointer; }
.rpt-item:hover { background:var(--rpt-soft); }
.rpt-item.is-active { background:rgba(30,90,168,.1); color:var(--rpt-brand); font-weight:600; border-left-color:var(--rpt-brand); }
.rpt-main { min-width:0; display:flex; flex-direction:column; gap:16px; }
.rpt-main > .page-card, .rpt-main > div > .page-card { margin:0; }
.rpt-main > div { display:flex; flex-direction:column; gap:16px; }
.rpt-mobile-pick { display:none; }
.rpt-head { padding:16px 18px; }
.rpt-head__row { display:flex; justify-content:space-between; gap:12px; align-items:flex-start; }
.rpt-title { font-size:1.2rem; font-weight:700; margin:0; }
.rpt-about { margin:4px 0 0; font-size:.86rem; opacity:.7; }
.rpt-filters { margin-top:14px; padding-top:14px; border-top:1px solid var(--rpt-line); }
.rpt-presets { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:12px; }
.rpt-chipbtn { border:1px solid var(--rpt-line); background:transparent; color:inherit; border-radius:999px; padding:4px 12px; font-size:.78rem; cursor:pointer; }
.rpt-chipbtn:hover { border-color:var(--rpt-brand); color:var(--rpt-brand); }
.rpt-chipbtn.is-on { background:var(--rpt-brand); border-color:var(--rpt-brand); color:#fff; }
.rpt-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:12px; }
.rpt-grid label { display:flex; flex-direction:column; gap:4px; font-size:.76rem; font-weight:600; opacity:.9; }
.rpt-grid label .form-control, .rpt-grid label .form-select { font-weight:400; }
.rpt-filters__actions { display:flex; gap:8px; margin-top:14px; }
.rpt-kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:12px; }
.rpt-kpi { border:1px solid var(--rpt-line); border-radius:10px; padding:12px 14px; display:flex; flex-direction:column; gap:4px; background:transparent; border-top:3px solid var(--rpt-brand); min-height:74px; }
.rpt-kpi span { font-size:.74rem; text-transform:uppercase; letter-spacing:.04em; opacity:.68; }
.rpt-kpi strong { font-size:1.25rem; line-height:1.2; word-break:break-word; }
.rpt-kpi--good { border-top-color:#14a085; } .rpt-kpi--good strong { color:#14a085; }
.rpt-kpi--bad { border-top-color:#c0392b; } .rpt-kpi--bad strong { color:#c0392b; }
.rpt-chartcard { padding:16px 18px; }
.rpt-chartcard__bar { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; margin-bottom:10px; }
.rpt-by { margin-left:8px; }
.rpt-ctrls { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.rpt-top { width:auto; }
.rpt-seg { display:inline-flex; border:1px solid var(--rpt-line); border-radius:8px; overflow:hidden; }
.rpt-seg button { background:transparent; border:0; color:inherit; padding:5px 11px; font-size:.8rem; display:inline-flex; gap:6px; align-items:center; cursor:pointer; border-right:1px solid var(--rpt-line); }
.rpt-seg button:last-child { border-right:0; }
.rpt-seg button:hover { background:var(--rpt-soft); }
.rpt-seg button.is-on { background:var(--rpt-brand); color:#fff; }
.rpt-measures { display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin-bottom:8px; font-size:.78rem; }
.rpt-measures > span { opacity:.65; margin-right:2px; } .rpt-measures em { opacity:.55; font-size:.74rem; }
.rpt-chartbody { padding-top:4px; }
.rpt-chart { position:relative; width:100%; }
.rpt-chart svg { display:block; overflow:visible; }
.rpt-chart .rpt-gl { stroke:var(--rpt-line); stroke-width:1; stroke-dasharray:3 4; }
.rpt-zero { stroke:currentColor; opacity:.45; stroke-width:1; }
.rpt-axis { font-size:10.5px; fill:currentColor; opacity:.62; }
.rpt-label { font-size:12px; fill:currentColor; }
.rpt-value { font-size:12px; fill:currentColor; font-weight:600; }
.rpt-track { fill:var(--rpt-soft); }
.rpt-hover { fill:rgba(30,90,168,.07); }
.rpt-tip { position:absolute; transform:translate(-50%,0); pointer-events:none; background:#17233c; color:#fff; border-radius:8px; padding:8px 11px; font-size:.76rem; box-shadow:0 6px 18px rgba(0,0,0,.22); z-index:5; min-width:130px; }
.rpt-tip strong { display:block; margin-bottom:4px; font-size:.78rem; }
.rpt-tip div { display:flex; align-items:center; gap:6px; white-space:nowrap; }
.rpt-tip div b { margin-left:auto; padding-left:14px; }
.rpt-tip i, .rpt-key i, .rpt-legend i { display:inline-block; width:9px; height:9px; border-radius:2px; flex:none; }
.rpt-donut { display:flex; gap:28px; align-items:center; flex-wrap:wrap; justify-content:center; padding:6px 0; }
.rpt-donut-total { font-size:22px; font-weight:700; fill:currentColor; }
.rpt-legend { list-style:none; margin:0; padding:0; min-width:260px; flex:1; max-width:440px; }
.rpt-legend li { display:flex; align-items:center; gap:8px; padding:6px 0; border-bottom:1px solid var(--rpt-line); font-size:.83rem; }
.rpt-legend li:last-child { border-bottom:0; }
.rpt-legend span { flex:1; } .rpt-legend em { font-style:normal; opacity:.65; min-width:84px; text-align:right; }
.rpt-key { display:flex; gap:16px; flex-wrap:wrap; justify-content:center; font-size:.8rem; margin-top:6px; }
.rpt-key span { display:inline-flex; gap:6px; align-items:center; }
.rpt-note { font-size:.76rem; opacity:.6; text-align:center; margin:6px 0 0; }
.rpt-insights { margin-top:14px; padding:12px 14px; border-radius:10px; background:rgba(30,90,168,.06); border:1px solid rgba(30,90,168,.16); font-size:.85rem; }
.rpt-insights strong { display:block; margin-bottom:4px; color:var(--rpt-brand); }
.rpt-insights ul { margin:0; padding-left:18px; } .rpt-insights li { margin:3px 0; }
.rpt-tools { display:flex; align-items:center; gap:12px; flex-wrap:wrap; }
.rpt-tsearch { min-width:220px; }
.rpt-scroll { max-height:620px; overflow:auto; }
.rpt-table thead th { position:sticky; top:0; z-index:2; background:var(--rpt-head-bg, #f4f6fa); white-space:nowrap; }
.rpt-th { background:none; border:0; padding:0; font:inherit; font-weight:inherit; color:inherit; display:inline-flex; gap:6px; align-items:center; cursor:pointer; text-transform:inherit; letter-spacing:inherit; }
.rpt-th i { opacity:.3; font-size:.72rem; } .rpt-th i.is-on { opacity:1; color:var(--rpt-brand); }
.rpt-table td { white-space:nowrap; }
.rpt-table td.cell-num { font-variant-numeric:tabular-nums; }
.rpt-neg { color:#c0392b; }
.rpt-row--total td { font-weight:700; background:rgba(127,127,127,.09); border-top:1px solid var(--rpt-line); }
.rpt-row--section td { font-weight:700; text-transform:uppercase; font-size:.74rem; letter-spacing:.05em; color:var(--rpt-brand); background:rgba(30,90,168,.06); }
.rpt-pager { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; padding:12px 16px; border-top:1px solid var(--rpt-line); font-size:.82rem; }
.rpt-pager label { display:flex; gap:8px; align-items:center; } .rpt-pager .form-select { width:auto; }
.rpt-pager > div { display:flex; gap:4px; align-items:center; } .rpt-pg { padding:0 10px; opacity:.75; }
.rpt-dim { opacity:.55; pointer-events:none; transition:opacity .15s; }
.rpt-pulse { background:linear-gradient(90deg, rgba(127,127,127,.08), rgba(127,127,127,.18), rgba(127,127,127,.08)); background-size:200% 100%; animation:rptp 1.2s infinite; border-radius:10px; }
.rpt-skel { padding:16px; } .rpt-skel__chart { height:280px; margin-top:14px; }
@keyframes rptp { 0% { background-position:200% 0; } 100% { background-position:-200% 0; } }
@media (max-width:991px) {
  .rpt-layout { grid-template-columns:minmax(0,1fr); }
  .rpt-side { display:none; }
  .rpt-mobile-pick { display:block; }
  .rpt-seg button span { display:none; }
}
`;