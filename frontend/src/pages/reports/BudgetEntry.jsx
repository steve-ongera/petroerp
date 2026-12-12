/**
 * Budget entry.
 * One row per revenue / expense account, one column per month, for one company and one year. Amounts are in USD.
 * The whole year is loaded and saved in one go, so a budget is never half saved.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useApp } from '../../context/AppContext';
import api, { errorMessage } from '../../services/api';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const GROUPS = [
  ['REVENUE', 'Revenue'],
  ['COST', 'Cost of sales'],
  ['EXPENSE', 'Expenses'],
];
const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const fmt = (n) => new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(Math.round(n));
const groupOf = (r) => (r.type === 'REVENUE' ? 'REVENUE' : r.subtype === 'COGS' ? 'COST' : 'EXPENSE');
const toText = (v) => (num(v) ? String(num(v)) : '');

const CSS = `
.bud-wrap{padding:18px 18px 60px}
.bud-head{display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end;justify-content:space-between;margin-bottom:14px}
.bud-head h1{font-size:1.5rem;margin:0}
.bud-sub{color:#667085;font-size:.9rem}
.bud-tools{display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end}
.bud-tools label{display:flex;flex-direction:column;font-size:.75rem;color:#667085;gap:3px}
.bud-card{background:#fff;border:1px solid #e4e7ec;border-radius:12px;overflow:hidden}
.bud-scroll{overflow:auto;max-height:68vh}
.bud-table{border-collapse:separate;border-spacing:0;width:100%;font-size:.86rem}
.bud-table th,.bud-table td{padding:4px 6px;border-bottom:1px solid #eef0f4;white-space:nowrap}
.bud-table thead th{position:sticky;top:0;background:#f6f8fb;z-index:2;text-align:right;font-size:.72rem;text-transform:uppercase;letter-spacing:.04em;color:#475467}
.bud-table th:first-child,.bud-table td:first-child{position:sticky;left:0;background:#fff;z-index:1;text-align:left;min-width:230px;max-width:280px;overflow:hidden;text-overflow:ellipsis}
.bud-table thead th:first-child{background:#f6f8fb;z-index:3}
.bud-table input{width:84px;text-align:right;border:1px solid #d0d5dd;border-radius:6px;padding:4px 6px;font-variant-numeric:tabular-nums}
.bud-table input:focus{outline:2px solid #1e5aa8;border-color:#1e5aa8}
.bud-table .tot{text-align:right;font-weight:600;font-variant-numeric:tabular-nums;background:#fafbfc}
.bud-grp td{background:#eef3fa;font-weight:700;color:#1e3a5f;font-size:.78rem;text-transform:uppercase;letter-spacing:.05em}
.bud-sum td{font-weight:700;background:#f6f8fb}
.bud-sum td:first-child{background:#f6f8fb}
.bud-fill{border:0;background:none;color:#1e5aa8;cursor:pointer;font-size:.9rem;padding:0 4px}
.bud-fill:hover{text-decoration:underline}
.bud-code{color:#98a2b3;margin-right:6px}
.bud-msg{padding:40px;text-align:center;color:#667085}
.bud-bar{position:sticky;bottom:0;display:flex;gap:10px;align-items:center;justify-content:space-between;background:#fff;border-top:1px solid #e4e7ec;padding:10px 14px;flex-wrap:wrap}
.bud-pos{color:#067647}.bud-neg{color:#b42318}
`;

export default function BudgetEntry() {
  const { activeCompanyObj, notify } = useApp();
  const thisYear = new Date().getFullYear();
  const [companies, setCompanies] = useState([]);
  const [company, setCompany] = useState(activeCompanyObj ? String(activeCompanyObj.id) : '');
  const [year, setYear] = useState(thisYear);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  const [uplift, setUplift] = useState('');

  useEffect(() => { if (activeCompanyObj) setCompany(String(activeCompanyObj.id)); }, [activeCompanyObj]);
  useEffect(() => {
    if (activeCompanyObj) return;
    api.companies.listAll().then((r) => setCompanies(Array.isArray(r) ? r : (r?.results || []))).catch(() => {});
  }, [activeCompanyObj]);

  const load = useCallback(() => {
    if (!company) { setRows([]); return; }
    setLoading(true); setError('');
    api.budgets.grid(company, year)
      .then((g) => {
        setRows((g.rows || []).map((r) => ({ ...r, months: r.months.map(toText) })));
        setDirty(false);
      })
      .catch((e) => setError(errorMessage(e)))
      .finally(() => setLoading(false));
  }, [company, year]);
  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (!dirty) return undefined;
    const warn = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const change = (i, m, value) => {
    setRows((rs) => rs.map((r, k) => (k === i ? { ...r, months: r.months.map((x, j) => (j === m ? value : x)) } : r)));
    setDirty(true);
  };
  const fillYear = (i) => {
    setRows((rs) => rs.map((r, k) => (k === i ? { ...r, months: r.months.map(() => r.months[0]) } : r)));
    setDirty(true);
  };
  const applyUplift = () => {
    const p = parseFloat(uplift);
    if (!Number.isFinite(p)) return;
    setRows((rs) => rs.map((r) => ({ ...r, months: r.months.map((x) => toText(num(x) * (1 + p / 100))) })));
    setDirty(true); setUplift('');
  };
  const clearAll = () => {
    if (!window.confirm('Clear every amount on this screen? Nothing is deleted until you press Save.')) return;
    setRows((rs) => rs.map((r) => ({ ...r, months: r.months.map(() => '') })));
    setDirty(true);
  };

  const save = async () => {
    setSaving(true); setError('');
    try {
      const res = await api.budgets.saveGrid({ company: Number(company), year, rows: rows.map((r) => ({ account: r.account, months: r.months.map(num) })) });
      notify(`Budget ${year} saved: ${res.saved} amounts${res.cleared ? `, ${res.cleared} cleared` : ''}.`, 'success');
      setDirty(false);
    } catch (e) { setError(errorMessage(e)); } finally { setSaving(false); }
  };

  const totals = useMemo(() => {
    const by = { REVENUE: Array(12).fill(0), COST: Array(12).fill(0), EXPENSE: Array(12).fill(0) };
    rows.forEach((r) => r.months.forEach((v, m) => { by[groupOf(r)][m] += num(v); }));
    const net = by.REVENUE.map((v, m) => v - by.COST[m] - by.EXPENSE[m]);
    return { by, net };
  }, [rows]);
  const sum = (a) => a.reduce((s, v) => s + v, 0);
  const years = [thisYear - 1, thisYear, thisYear + 1, thisYear + 2];

  return (
    <div className="bud-wrap">
      <style>{CSS}</style>
      <div className="bud-head">
        <div>
          <h1>Budget entry</h1>
          <div className="bud-sub">Plan each month for revenue, cost of sales and expenses, in USD. The Budget reports compare this with what really happened.</div>
        </div>
        <div className="bud-tools">
          {!activeCompanyObj && (
            <label>Company
              <select className="form-select" value={company} onChange={(e) => setCompany(e.target.value)}>
                <option value="">Choose a company</option>
                {companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </label>
          )}
          <label>Year
            <select className="form-select" value={year} onChange={(e) => setYear(Number(e.target.value))}>
              {years.map((y) => <option key={y} value={y}>{y}</option>)}
            </select>
          </label>
          <label>Raise all by %
            <span style={{ display: 'flex', gap: 6 }}>
              <input className="form-control" style={{ width: 80 }} type="number" step="0.5" value={uplift} onChange={(e) => setUplift(e.target.value)} placeholder="e.g. 5" />
              <button className="btn btn-outline-secondary" onClick={applyUplift} disabled={!uplift || !rows.length}>Apply</button>
            </span>
          </label>
          <button className="btn btn-outline-secondary" onClick={clearAll} disabled={!rows.length}>Clear all</button>
        </div>
      </div>

      {error && <div className="alert alert-danger">{error}</div>}

      <div className="bud-card">
        {!company ? <div className="bud-msg">Choose a company to enter its budget.</div>
          : loading ? <div className="bud-msg">Loading the budget...</div>
          : !rows.length ? <div className="bud-msg">This company has no revenue or expense accounts to budget for yet.</div>
          : (
            <>
              <div className="bud-scroll">
                <table className="bud-table">
                  <thead>
                    <tr><th>Account</th>{MONTHS.map((m) => <th key={m}>{m}</th>)}<th>Year</th><th /></tr>
                  </thead>
                  <tbody>
                    {GROUPS.map(([g, label]) => {
                      const list = rows.map((r, i) => [r, i]).filter(([r]) => groupOf(r) === g);
                      if (!list.length) return null;
                      return [
                        <tr className="bud-grp" key={`h${g}`}><td colSpan={15}>{label}</td></tr>,
                        ...list.map(([r, i]) => (
                          <tr key={r.account}>
                            <td title={`${r.code} ${r.name}`}><span className="bud-code">{r.code}</span>{r.name}</td>
                            {r.months.map((v, m) => (
                              <td key={m}><input type="number" min="0" step="any" inputMode="decimal" value={v} onChange={(e) => change(i, m, e.target.value)} aria-label={`${r.name} ${MONTHS[m]}`} /></td>
                            ))}
                            <td className="tot">{fmt(sum(r.months.map(num)))}</td>
                            <td><button className="bud-fill" title="Copy January to every month" onClick={() => fillYear(i)}>Jan to all</button></td>
                          </tr>
                        )),
                      ];
                    })}
                    <tr className="bud-sum"><td>Planned profit</td>
                      {totals.net.map((v, m) => <td key={m} className={`tot ${v < 0 ? 'bud-neg' : 'bud-pos'}`}>{fmt(v)}</td>)}
                      <td className={`tot ${sum(totals.net) < 0 ? 'bud-neg' : 'bud-pos'}`}>{fmt(sum(totals.net))}</td><td /></tr>
                  </tbody>
                </table>
              </div>
              <div className="bud-bar">
                <span className="bud-sub">
                  Revenue {fmt(sum(totals.by.REVENUE))} · Cost of sales {fmt(sum(totals.by.COST))} · Expenses {fmt(sum(totals.by.EXPENSE))} · USD
                  {dirty && <strong style={{ color: '#b54708', marginLeft: 10 }}>Unsaved changes</strong>}
                </span>
                <span style={{ display: 'flex', gap: 8 }}>
                  <button className="btn btn-outline-secondary" onClick={load} disabled={!dirty || saving}>Discard changes</button>
                  <button className="btn btn-primary" onClick={save} disabled={!dirty || saving}>{saving ? 'Saving...' : 'Save budget'}</button>
                </span>
              </div>
            </>
          )}
      </div>
    </div>
  );
}
