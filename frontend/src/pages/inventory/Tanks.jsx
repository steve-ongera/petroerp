/**
 * Storage tanks.
 * - CRUD /storage-tanks/    (crud)
 * - GET  /stock-balances/   -> litres on hand per tank, shown as a level bar on every row (no click needed)
 * - GET  /storage-tanks/:id/position/?date=YYYY-MM-DD  -> opens when a tank row is clicked: level gauge + daily movements
 * - /depots/ (crud) is shown as a sibling tab so depot data can be managed here too.
 */
import { useCallback, useEffect, useState } from 'react';
import { useApp } from '../../context/AppContext';
import api, { errorMessage, fieldErrors } from '../../services/api';
import Modal from '../../components/Modal';
import Field from '../../components/Field';
import Pagination, { usePagination } from '../../components/Pagination';
import TableSkeleton from '../../components/TableSkeleton';

const STATUS = ['ACTIVE', 'MAINTENANCE', 'INACTIVE'];
const DASH = '\u2014';
const todayISO = () => new Date().toISOString().slice(0, 10);
const fmtMoney = (n, c = '') => {
  if (n == null || n === '') return DASH;
  const x = Number(n);
  return Number.isNaN(x) ? String(n) : `${c ? `${c} ` : ''}${x.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
const fmtL = (v) => `${Number(v || 0).toLocaleString(undefined, { maximumFractionDigits: 3 })} L`;
const tankPill = (s) =>
  s === 'ACTIVE' ? 'status-pill--success' : s === 'MAINTENANCE' ? 'status-pill--warning' : 'status-pill--neutral';

/** Level of one tank: percentage of capacity, and whether it is at or below the minimum level. */
const levelOf = (qty, capacity, minLevel) => {
  const q = Number(qty || 0);
  const cap = Number(capacity || 0);
  const min = Number(minLevel || 0);
  const pct = cap > 0 ? Math.min(100, Math.max(0, (q / cap) * 100)) : 0;
  const low = min > 0 && q <= min;
  const color = low ? '#dc2626' : pct < 25 ? '#f59e0b' : '#16a34a';
  return { q, cap, min, pct, low, color };
};

/* ---------- product colours (edit here if your fuel colours differ) ---------- */
const PRODUCT_COLORS = {
  DIESEL: '#E0A526',      // AGO / diesel: amber
  PETROL: '#E8590C',      // PMS / petrol: orange-red
  KEROSENE: '#7CC8F0',    // illuminating kerosene: light blue
  JET_FUEL: '#F3E08A',    // jet fuel: pale straw
  LPG: '#9DB8F5',
  LUBRICANT: '#8B5A2B',
  OTHER: '#94A3B8',
};
const PRODUCT_NAMES = {
  DIESEL: 'Diesel (AGO)', PETROL: 'Petrol (PMS)', KEROSENE: 'Kerosene', JET_FUEL: 'Jet fuel',
  LPG: 'LPG', LUBRICANT: 'Lubricant', OTHER: 'Other',
};
/** Product kind from its category, falling back to its name (e.g. "AGO", "Premium Motor Spirit"). */
const productKind = (category, name) => {
  if (category && category !== 'OTHER' && PRODUCT_COLORS[category]) return category;
  const n = (name || '').toLowerCase();
  if (/\bago\b|diesel/.test(n)) return 'DIESEL';
  if (/pms|petrol|motor spirit|premium/.test(n)) return 'PETROL';
  if (/kero|\bik\b|dpk/.test(n)) return 'KEROSENE';
  if (/jet|atk/.test(n)) return 'JET_FUEL';
  if (/lpg/.test(n)) return 'LPG';
  if (/lube|lubric/.test(n)) return 'LUBRICANT';
  return category ? 'OTHER' : null;
};
const EMPTY_TANK_COLOR = '#CBD5E1';

/** Cylindrical tank drawn with the liquid at its real level, in the colour of the product. */
function TankCylinder({ qty, capacity, minLevel, color, size = 'md', id }) {
  const { pct, low } = levelOf(qty, capacity, minLevel);
  const dims = size === 'lg' ? { w: 150, h: 210 } : size === 'sm' ? { w: 44, h: 62 } : { w: 96, h: 136 };
  const top = 20;
  const bottom = 120;
  const h = bottom - top;
  const y = bottom - (pct / 100) * h;
  const fill = color || EMPTY_TANK_COLOR;
  const clip = `tank-${id}-${size}`;
  const body = 'M10 20 V120 A40 10 0 0 0 90 120 V20 A40 10 0 0 0 10 20 Z';
  const cap = Number(capacity || 0);
  const minY = cap > 0 && Number(minLevel) > 0 ? bottom - Math.min(1, Number(minLevel) / cap) * h : null;
  return (
    <svg viewBox="0 0 100 140" width={dims.w} height={dims.h} role="img" aria-label={`Tank ${pct.toFixed(0)}% full`}
         style={{ flex: '0 0 auto' }}>
      <defs>
        <clipPath id={clip}><path d={body} /></clipPath>
        <linearGradient id={`${clip}-shade`} x1="0" x2="1" y1="0" y2="0">
          <stop offset="0" stopColor="#fff" stopOpacity="0.35" />
          <stop offset="0.35" stopColor="#fff" stopOpacity="0" />
          <stop offset="1" stopColor="#000" stopOpacity="0.2" />
        </linearGradient>
      </defs>
      <path d={body} fill="#F1F5F9" stroke="#64748B" strokeWidth="2" />
      {pct > 0 && (
        <g clipPath={`url(#${clip})`}>
          <rect x="10" y={y} width="80" height={bottom + 12 - y} fill={fill} />
          <ellipse cx="50" cy={y} rx="40" ry="10" fill={fill} />
          <ellipse cx="50" cy={y} rx="40" ry="10" fill="#fff" opacity="0.28" />
        </g>
      )}
      <path d={body} fill={`url(#${clip}-shade)`} style={{ pointerEvents: 'none' }} />
      <ellipse cx="50" cy="20" rx="40" ry="10" fill="none" stroke="#64748B" strokeWidth="2" />
      {size !== 'sm' && [0.25, 0.5, 0.75].map((f) => (
        <line key={f} x1="86" x2="94" y1={bottom - f * h} y2={bottom - f * h} stroke="#64748B" strokeWidth="1.5" />
      ))}
      {minY != null && (
        <line x1="10" x2="90" y1={minY} y2={minY} stroke={low ? '#dc2626' : '#0B1F3A'} strokeWidth="1.5" strokeDasharray="3 3" opacity="0.8" />
      )}
      {size !== 'sm' && (
        <text x="50" y="76" textAnchor="middle" fontSize="17" fontWeight="700" fill="#0F172A"
              stroke="#fff" strokeWidth="3" paintOrder="stroke" style={{ userSelect: 'none' }}>
          {pct.toFixed(0)}%
        </text>
      )}
    </svg>
  );
}

/** Small coloured dot + product name. */
function ProductTag({ kind, name }) {
  if (!name) return <span>{DASH}</span>;
  return (
    <span className="chip" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <span style={{ width: 10, height: 10, borderRadius: '50%', background: kind ? PRODUCT_COLORS[kind] : EMPTY_TANK_COLOR, display: 'inline-block' }}></span>
      {name}
    </span>
  );
}

/** Horizontal level bar. `big` is used in the position modal. */
function LevelBar({ qty, capacity, minLevel, big = false }) {
  const { q, cap, pct, low, color } = levelOf(qty, capacity, minLevel);
  const minPct = cap > 0 && Number(minLevel) > 0 ? Math.min(100, (Number(minLevel) / cap) * 100) : null;
  return (
    <div style={{ minWidth: big ? 0 : '11rem' }}>
      <div style={{ position: 'relative', height: big ? 18 : 8, borderRadius: 999, background: 'var(--border-color)', overflow: 'hidden' }}
           role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}
           aria-label="Tank level">
        <div style={{ width: `${pct}%`, height: '100%', background: color, transition: 'width .4s ease' }}></div>
        {minPct != null && (
          <div title="Minimum level" style={{ position: 'absolute', left: `${minPct}%`, top: 0, bottom: 0, width: 2, background: '#0B1F3A', opacity: 0.6 }}></div>
        )}
      </div>
      <div style={{ fontSize: big ? '0.9rem' : '0.75rem', marginTop: 4, display: 'flex', justifyContent: 'space-between', gap: '0.5rem' }}>
        <span>{fmtL(q)}{cap > 0 ? ` of ${fmtL(cap)}` : ''}</span>
        <span style={{ color: low ? '#dc2626' : undefined, fontWeight: low ? 600 : 400 }}>
          {cap > 0 ? `${pct.toFixed(0)}%` : DASH}{low ? ' \u00b7 low' : ''}
        </span>
      </div>
    </div>
  );
}

export default function Tanks() {
  const { companyParams, activeCompanyObj, companies = [], notify } = useApp();
  const [tab, setTab] = useState('tanks');
  const [tanks, setTanks] = useState([]);
  const [depots, setDepots] = useState([]);
  const [products, setProducts] = useState([]);
  const [levels, setLevels] = useState({});       // tank id -> litres on hand
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(null);
  const [position, setPosition] = useState(null);
  const [view, setView] = useState('gauges');     // gauges (cylinders) | table

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const [t, d, p, b] = await Promise.all([
        api.storageTanks.listAll({ ...companyParams(), ordering: 'code' }),
        api.depots.listAll({ ...companyParams(), ordering: 'code' }),
        api.products.listAll(),
        api.stockBalances.listAll({ ...companyParams() }).catch(() => []),
      ]);
      setTanks(t); setDepots(d); setProducts(p);
      const byTank = {};
      b.forEach((x) => { byTank[x.tank] = (byTank[x.tank] || 0) + Number(x.quantity || 0); });
      setLevels(byTank);
    } catch (err) { setError(errorMessage(err)); }
    finally { setLoading(false); }
  }, [companyParams]);

  useEffect(() => { load(); }, [load]);

  const remove = async (r, resource) => {
    if (!window.confirm(`Delete ${r.code}?`)) return;
    try { await resource.remove(r.id); notify('Deleted.', 'success'); load(); }
    catch (err) { notify(errorMessage(err), 'error'); }
  };

  // Clicking a tank opens its position automatically: level gauge plus the day's movements.
  const showPosition = async (t) => {
    try {
      const data = await api.storageTanks.position(t.id, todayISO());
      setPosition({ tank: t, data });
    } catch (err) { notify(errorMessage(err), 'error'); }
  };

  const activeRows = tab === 'tanks' ? tanks : depots;
  const { pageRows, paginationProps } = usePagination(activeRows);
  const lowCount = tanks.filter((t) => levelOf(levels[t.id], t.capacity, t.min_level).low).length;
  const catByProduct = Object.fromEntries(products.map((p) => [p.id, p.category]));
  const kindOf = (t) => (t.product ? productKind(catByProduct[t.product], t.product_label) : null);
  const kindsInUse = [...new Set(tanks.map(kindOf).filter(Boolean))];

  return (
    <div>
      {/* ---------- Page header: icon tile + title + actions ---------- */}
      <div className="page-header">
        <div className="page-header__lead">

          <div className="page-header__text">
            <h1 className="page-title">Tanks &amp; depots</h1>
            <p className="page-subtitle">{activeCompanyObj ? activeCompanyObj.name : 'All entities'}</p>
          </div>
        </div>
        <div className="page-header__actions">
          <button className="btn btn-secondary" onClick={load} disabled={loading} title="Refresh the tank levels">
            <i className="bi bi-arrow-clockwise"></i>
            Refresh
          </button>
          <button className="btn btn-primary" onClick={() => setEditing({ kind: tab, row: {} })}>
            <i className="bi bi-plus-lg"></i>
            New {tab === 'tanks' ? 'tank' : 'depot'}
          </button>
        </div>
      </div>

      {error && (
        <div className="alert alert-danger" role="alert">
          <span style={{ flex: 1 }}>{error}</span>
          <button type="button" className="btn btn-sm btn-outline-danger" onClick={load}>Try again</button>
        </div>
      )}

      {tab === 'tanks' && lowCount > 0 && (
        <div className="alert alert-warning" role="status">
          {lowCount} tank{lowCount !== 1 ? 's are' : ' is'} at or below the minimum level.
        </div>
      )}

      {tab === 'tanks' && kindsInUse.length > 0 && (
        <div className="chip-row" aria-label="Product colours">
          {kindsInUse.map((k) => (
            <span key={k} className="chip" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span style={{ width: 10, height: 10, borderRadius: '50%', background: PRODUCT_COLORS[k], display: 'inline-block' }}></span>
              {PRODUCT_NAMES[k]}
            </span>
          ))}
        </div>
      )}

      {/* ---------- Tabs sitting on top of the white card ---------- */}
      <div className="page-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'tanks'}
          className={`page-tab${tab === 'tanks' ? ' is-active' : ''}`} onClick={() => setTab('tanks')}>
          <i className="bi bi-fuel-pump"></i> Tanks <span className="tab__count">{tanks.length}</span>
        </button>
        <button type="button" role="tab" aria-selected={tab === 'depots'}
          className={`page-tab${tab === 'depots' ? ' is-active' : ''}`} onClick={() => setTab('depots')}>
          <i className="bi bi-building"></i> Depots <span className="tab__count">{depots.length}</span>
        </button>
      </div>

      <section className="page-card">
        <div className="table-wrap__header">
          <span className="panel-title">
            <i className={`bi ${tab === 'tanks' ? 'bi-fuel-pump' : 'bi-building'} text-brand`}></i>
            {tab === 'tanks' ? 'Tank List' : 'Depot List'}
          </span>
          <span className="chart-card__subtitle">
            {activeRows.length} {tab === 'tanks' ? 'tank' : 'depot'}{activeRows.length !== 1 ? 's' : ''}
            {tab === 'tanks' ? ' \u00b7 click a tank to see its level and movements' : ''}
          </span>
          {tab === 'tanks' && (
            <span className="row-actions" style={{ marginLeft: 'auto' }}>
              <button type="button" className={`btn btn-sm ${view === 'gauges' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setView('gauges')}>
                <i className="bi bi-grid"></i> Tanks
              </button>
              <button type="button" className={`btn btn-sm ${view === 'table' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setView('table')}>
                <i className="bi bi-list-ul"></i> Table
              </button>
            </span>
          )}
        </div>

        {loading ? (
          <TableSkeleton rows={8} columns={tab === 'tanks' ? 8 : 6} />
        ) : activeRows.length === 0 ? (
          <div className="empty-state">
            <i className={`bi ${tab === 'tanks' ? 'bi-fuel-pump' : 'bi-building'}`}></i>
            <h6>{tab === 'tanks' ? 'No tanks yet' : 'No depots yet'}</h6>
            <p className="text-muted-soft">Click &apos;New {tab === 'tanks' ? 'tank' : 'depot'}&apos; to add the first one</p>
          </div>
        ) : tab === 'tanks' && view === 'gauges' ? (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(17rem, 1fr))', gap: '1rem', padding: '1rem 1.25rem' }}>
            {pageRows.map((t) => {
              const kind = kindOf(t);
              const lvl = levelOf(levels[t.id], t.capacity, t.min_level);
              return (
                <div
                  key={t.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => showPosition(t)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); showPosition(t); } }}
                  title="Click to see this tank's level and movements"
                  style={{
                    display: 'flex', gap: '1rem', alignItems: 'center', cursor: 'pointer', padding: '1rem',
                    border: `1px solid ${lvl.low ? '#dc2626' : 'var(--border-color)'}`, borderRadius: 12, position: 'relative',
                    background: 'var(--card-bg, #fff)',
                  }}
                >
                  <TankCylinder id={t.id} qty={levels[t.id]} capacity={t.capacity} minLevel={t.min_level}
                                color={kind ? PRODUCT_COLORS[kind] : null} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="cell-mono text-brand fw-600">{t.code}</div>
                    <div className="cell-name" style={{ marginBottom: 6 }}>{t.name}</div>
                    <ProductTag kind={kind} name={t.product_label} />
                    <div style={{ marginTop: 8, fontSize: '1.05rem', fontWeight: 600 }}>{fmtL(levels[t.id])}</div>
                    <div className="text-muted-soft" style={{ fontSize: '0.75rem' }}>
                      {lvl.cap > 0 ? `of ${fmtL(lvl.cap)} \u00b7 ${lvl.pct.toFixed(0)}% full` : 'No capacity set'}
                      {lvl.low ? ' \u00b7 below minimum' : ''}
                    </div>
                    <div className="text-muted-soft" style={{ fontSize: '0.75rem' }}>{t.depot_label || DASH}</div>
                    <div style={{ marginTop: 6 }}><span className={`status-pill ${tankPill(t.status)}`}>{t.status}</span></div>
                  </div>
                  <div className="row-actions" style={{ position: 'absolute', top: 6, right: 6 }} onClick={(e) => e.stopPropagation()}>
                    <button className="btn btn-icon" title="Edit" aria-label="Edit" onClick={() => setEditing({ kind: 'tanks', row: t })}>
                      <i className="bi bi-pencil"></i>
                    </button>
                    <button className="btn btn-icon" title="Delete" aria-label="Delete" onClick={() => remove(t, api.storageTanks)}>
                      <i className="bi bi-trash"></i>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : tab === 'tanks' ? (
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr>
                    <th>Code</th>
                    <th>Name</th>
                    <th>Depot</th>
                    <th>Product</th>
                    <th style={{ minWidth: '13rem' }}>Level</th>
                    <th className="text-right">Min level</th>
                    <th>Status</th>
                    <th className="text-center" style={{ width: '8rem' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((t) => (
                    <tr key={t.id} onClick={() => showPosition(t)} style={{ cursor: 'pointer' }} title="Click to see this tank's level and movements">
                      <td className="cell-mono text-brand fw-600">{t.code}</td>
                      <td className="cell-name">{t.name}</td>
                      <td>{t.depot_label || DASH}</td>
                      <td><ProductTag kind={kindOf(t)} name={t.product_label} /></td>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                          <TankCylinder id={t.id} size="sm" qty={levels[t.id]} capacity={t.capacity} minLevel={t.min_level}
                                        color={kindOf(t) ? PRODUCT_COLORS[kindOf(t)] : null} />
                          <div style={{ flex: 1 }}><LevelBar qty={levels[t.id]} capacity={t.capacity} minLevel={t.min_level} /></div>
                        </div>
                      </td>
                      <td className="cell-num">{Number(t.min_level || 0).toLocaleString()}</td>
                      <td><span className={`status-pill ${tankPill(t.status)}`}>{t.status}</span></td>
                      <td onClick={(e) => e.stopPropagation()}>
                        <div className="row-actions">
                          <button className="btn btn-icon" title="Edit" aria-label="Edit" onClick={() => setEditing({ kind: 'tanks', row: t })}>
                            <i className="bi bi-pencil"></i>
                          </button>
                          <button className="btn btn-icon" title="Delete" aria-label="Delete" onClick={() => remove(t, api.storageTanks)}>
                            <i className="bi bi-trash"></i>
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <div className="table-wrap">
            <div className="table-responsive">
              <table className="table table-hover mb-0">
                <thead>
                  <tr>
                    <th>Code</th>
                    <th>Name</th>
                    <th>Location</th>
                    <th>Country</th>
                    <th>Status</th>
                    <th className="text-center" style={{ width: '7rem' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((d) => (
                    <tr key={d.id}>
                      <td className="cell-mono text-brand fw-600">{d.code}</td>
                      <td className="cell-name">{d.name}</td>
                      <td>{d.location || DASH}</td>
                      <td>{d.country}</td>
                      <td>
                        <span className={`status-pill ${d.is_active ? 'status-pill--success' : 'status-pill--neutral'}`}>
                          {d.is_active ? 'Active' : 'Inactive'}
                        </span>
                      </td>
                      <td>
                        <div className="row-actions">
                          <button className="btn btn-icon" title="Edit" aria-label="Edit" onClick={() => setEditing({ kind: 'depots', row: d })}>
                            <i className="bi bi-pencil"></i>
                          </button>
                          <button className="btn btn-icon" title="Delete" aria-label="Delete" onClick={() => remove(d, api.depots)}>
                            <i className="bi bi-trash"></i>
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {!loading && activeRows.length > 0 && <Pagination {...paginationProps} />}
      </section>

      {editing && editing.kind === 'tanks' && (
        <TankModal row={editing.row} depots={depots} products={products} companies={companies} companyParams={companyParams}
                   onClose={() => setEditing(null)} onSaved={() => { setEditing(null); notify('Saved.', 'success'); load(); }} />
      )}
      {editing && editing.kind === 'depots' && (
        <DepotModal row={editing.row} companies={companies} companyParams={companyParams}
                    onClose={() => setEditing(null)} onSaved={() => { setEditing(null); notify('Saved.', 'success'); load(); }} />
      )}
      {position && (
        <PositionModal tank={position.tank} data={position.data} kind={kindOf(position.tank)} onClose={() => setPosition(null)} />
      )}
    </div>
  );
}

/** The legal entity: the active one if selected, else the user's only entity, else the user chooses. */
const initialCompany = (row, companyParams, companies) => String(
  row.company || companyParams().company || (companies.length === 1 ? companies[0].id : ''),
);

function TankModal({ row, depots, products, companies, companyParams, onClose, onSaved }) {
  const isNew = !row.id;
  const [form, setForm] = useState({
    company: initialCompany(row, companyParams, companies),
    code: row.code || '', name: row.name || '', depot: row.depot ? String(row.depot) : '',
    product: row.product ? String(row.product) : '', capacity: row.capacity ?? '', min_level: row.min_level ?? '',
    status: row.status || 'ACTIVE',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldErr, setFieldErr] = useState({});
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  // depots belong to one legal entity, so the list follows the chosen entity
  const depotChoices = depots.filter((d) => !form.company || String(d.company) === String(form.company));

  const submit = async (e) => {
    e.preventDefault(); setError(''); setFieldErr({});
    if (!form.company) { setError('Select the legal entity.'); return; }
    setBusy(true);
    try {
      const body = { ...form, company: Number(form.company) };
      if (!body.product) delete body.product;
      isNew ? await api.storageTanks.create(body) : await api.storageTanks.update(row.id, body);
      onSaved();
    } catch (err) { setError(errorMessage(err)); setFieldErr(fieldErrors(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title={isNew ? 'New tank' : `Edit ${row.code}`}
      subtitle="Storage tank details"
      icon="bi-fuel-pump"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="tankForm" disabled={busy}>
            <i className="bi bi-save"></i>
            {busy ? 'Saving...' : 'Save'}
          </button>
        </>
      }
    >
      <form id="tankForm" onSubmit={submit}>
        <div className="form-grid">
          <Field label="Legal entity" required err={fieldErr.company}>
            <select className="form-select" value={form.company}
                    onChange={(e) => { const v = e.target.value; setForm((f) => ({ ...f, company: v, depot: '' })); }}
                    required disabled={!isNew}>
              <option value="">{DASH}</option>
              {companies.map((c) => <option key={c.id} value={c.id}>{c.code} &middot; {c.name}</option>)}
            </select>
          </Field>
          <Field label="Code" err={fieldErr.code} hint="Leave empty to generate it automatically">
            <input className="form-control font-mono" value={form.code} onChange={set('code')} disabled={!isNew} />
          </Field>
          <Field label="Name" required err={fieldErr.name}>
            <input className="form-control" value={form.name} onChange={set('name')} required />
          </Field>
          <Field label="Depot" required err={fieldErr.depot}>
            <select className="form-select" value={form.depot} onChange={set('depot')} required disabled={!form.company}>
              <option value="">{form.company ? DASH : 'Select the legal entity first'}</option>
              {depotChoices.map((d) => <option key={d.id} value={d.id}>{d.code} &middot; {d.name}</option>)}
            </select>
          </Field>
          <Field label="Product" err={fieldErr.product}>
            <select className="form-select" value={form.product} onChange={set('product')}>
              <option value="">{DASH} assigned by stock movements {DASH}</option>
              {products.map((p) => <option key={p.id} value={p.id}>{p.code} &middot; {p.name}</option>)}
            </select>
          </Field>
          <Field label="Capacity (L)" err={fieldErr.capacity}>
            <input type="number" step="0.001" className="form-control num" value={form.capacity} onChange={set('capacity')} />
          </Field>
          <Field label="Min level (L)" err={fieldErr.min_level}>
            <input type="number" step="0.001" className="form-control num" value={form.min_level} onChange={set('min_level')} />
          </Field>
          <Field label="Status" err={fieldErr.status}>
            <select className="form-select" value={form.status} onChange={set('status')}>
              {STATUS.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </Field>
        </div>
        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}

function DepotModal({ row, companies, companyParams, onClose, onSaved }) {
  const isNew = !row.id;
  const [form, setForm] = useState({
    company: initialCompany(row, companyParams, companies),
    code: row.code || '', name: row.name || '', location: row.location || '',
    country: row.country || 'Kenya', is_active: row.is_active ?? true,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldErr, setFieldErr] = useState({});
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));

  const submit = async (e) => {
    e.preventDefault(); setError(''); setFieldErr({});
    if (!form.company) { setError('Select the legal entity.'); return; }
    setBusy(true);
    try {
      const body = { ...form, company: Number(form.company) };
      isNew ? await api.depots.create(body) : await api.depots.update(row.id, body);
      onSaved();
    } catch (err) { setError(errorMessage(err)); setFieldErr(fieldErrors(err)); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title={isNew ? 'New depot' : `Edit ${row.code}`}
      subtitle="Depot details"
      icon="bi-building"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="depotForm" disabled={busy}>
            <i className="bi bi-save"></i>
            {busy ? 'Saving...' : 'Save'}
          </button>
        </>
      }
    >
      <form id="depotForm" onSubmit={submit}>
        <div className="form-grid">
          <Field label="Legal entity" required err={fieldErr.company}>
            <select className="form-select" value={form.company} onChange={set('company')} required disabled={!isNew}>
              <option value="">{DASH}</option>
              {companies.map((c) => <option key={c.id} value={c.id}>{c.code} &middot; {c.name}</option>)}
            </select>
          </Field>
          <Field label="Code" err={fieldErr.code}>
            <input className="form-control font-mono" value={form.code} onChange={set('code')} disabled={!isNew} />
          </Field>
          <Field label="Name" required err={fieldErr.name}>
            <input className="form-control" value={form.name} onChange={set('name')} required />
          </Field>
          <Field label="Location" span err={fieldErr.location}>
            <input className="form-control" value={form.location} onChange={set('location')} />
          </Field>
          <Field label="Country" err={fieldErr.country}>
            <input className="form-control" value={form.country} onChange={set('country')} />
          </Field>
          <Field label="Active">
            <div className="form-check">
              <input className="form-check-input" type="checkbox" id="depotActive" checked={!!form.is_active} onChange={set('is_active')} />
              <label className="form-check-label" htmlFor="depotActive">Active</label>
            </div>
          </Field>
        </div>
        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}

function PositionModal({ tank, data, kind, onClose }) {
  const lvl = levelOf(data.on_hand, tank.capacity, tank.min_level);
  const free = lvl.cap > 0 ? Math.max(lvl.cap - lvl.q, 0) : null;
  return (
    <Modal
      show
      onClose={onClose}
      dismissOnBackdrop
      title={`${tank.code} \u00b7 Level and position`}
      subtitle={`${tank.name}${tank.product_label ? ` \u00b7 ${tank.product_label}` : ''}`}
      icon="bi-bar-chart"
      footer={<button type="button" className="btn btn-secondary" onClick={onClose}>Close</button>}
    >
      <h6 className="modal-section-title"><i className="bi bi-droplet-half" aria-hidden="true"></i>Current level</h6>
      <div style={{ display: 'flex', alignItems: 'center', gap: '1.5rem', flexWrap: 'wrap' }}>
        <TankCylinder id={`pos-${tank.id}`} size="lg" qty={data.on_hand} capacity={tank.capacity} minLevel={tank.min_level}
                      color={kind ? PRODUCT_COLORS[kind] : null} />
        <div style={{ flex: '1 1 14rem' }}>
          <div style={{ marginBottom: 8 }}><ProductTag kind={kind} name={tank.product_label || (kind ? PRODUCT_NAMES[kind] : '')} /></div>
          <LevelBar qty={data.on_hand} capacity={tank.capacity} minLevel={tank.min_level} big />
          <div className="text-muted-soft" style={{ fontSize: '0.75rem', marginTop: 6 }}>
            The dashed line on the tank marks the minimum level.
          </div>
        </div>
      </div>
      {lvl.low && (
        <div className="alert alert-warning mt-3 mb-0" role="status">
          The level is at or below the minimum of {fmtL(lvl.min)}. Plan a replenishment.
        </div>
      )}

      <h6 className="modal-section-title"><i className="bi bi-list-ul" aria-hidden="true"></i>Position as of {data.date}</h6>
      <div className="kv">
        <div className="kv__item"><div className="kv__label">On hand</div><div className="kv__value">{fmtL(data.on_hand)}</div></div>
        <div className="kv__item"><div className="kv__label">Capacity</div><div className="kv__value">{lvl.cap > 0 ? fmtL(lvl.cap) : DASH}</div></div>
        <div className="kv__item"><div className="kv__label">Free space</div><div className="kv__value">{free == null ? DASH : fmtL(free)}</div></div>
        <div className="kv__item"><div className="kv__label">Value</div><div className="kv__value">{fmtMoney(data.value)}</div></div>
        <div className="kv__item"><div className="kv__label">Opening</div><div className="kv__value">{fmtL(data.opening)}</div></div>
        <div className="kv__item"><div className="kv__label">Receipts</div><div className="kv__value">{fmtL(data.receipts)}</div></div>
        <div className="kv__item"><div className="kv__label">Transfers in</div><div className="kv__value">{fmtL(data.transfers_in)}</div></div>
        <div className="kv__item"><div className="kv__label">Issues</div><div className="kv__value">{fmtL(data.issues)}</div></div>
        <div className="kv__item"><div className="kv__label">Transfers out</div><div className="kv__value">{fmtL(data.transfers_out)}</div></div>
        <div className="kv__item"><div className="kv__label">Adjustments</div><div className="kv__value">{fmtL(data.adjustments)}</div></div>
      </div>
    </Modal>
  );
}