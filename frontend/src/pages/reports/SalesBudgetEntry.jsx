/**
 * Sales budget entry.
 * One line per product (for all customers) or per product and customer. Each line has a price per litre in USD and the
 * litres planned for each month. Revenue is litres x price. The whole year is loaded and saved in one go.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useApp } from '../../context/AppContext';
import api, { errorMessage } from '../../services/api';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const fmt = (n) => new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(Math.round(n));
const toText = (v) => (num(v) ? String(num(v)) : '');
const list = (r) => (Array.isArray(r) ? r : (r?.results || []));

const CSS = `
.sbe-wrap{padding:18px 18px 60px}
.sbe-head{display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end;justify-content:space-between;margin-bottom:14px}
.sbe-head h1{font-size:1.5rem;margin:0}
.sbe-sub{color:#667085;font-size:.9rem}
.sbe-tools{display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end}
.sbe-tools label{display:flex;flex-direction:column;font-size:.75rem;color:#667085;gap:3px}
.sbe-card{background:#fff;border:1px solid #e4e7ec;border-radius:12px;overflow:hidden;margin-bottom:14px}
.sbe-add{display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end;padding:12px 14px;border-bottom:1px solid #eef0f4;background:#fafbfc}
.sbe-add label{display:flex;flex-direction:column;font-size:.75rem;color:#667085;gap:3px}
.sbe-scroll{overflow:auto;max-height:64vh}
.sbe-table{border-collapse:separate;border-spacing:0;width:100%;font-size:.86rem}
.sbe-table th,.sbe-table td{padding:4px 6px;border-bottom:1px solid #eef0f4;white-space:nowrap}
.sbe-table thead th{position:sticky;top:0;background:#f6f8fb;z-index:2;text-align:right;font-size:.72rem;text-transform:uppercase;letter-spacing:.04em;color:#475467}
.sbe-table th:first-child,.sbe-table td:first-child{position:sticky;left:0;background:#fff;z-index:1;text-align:left;min-width:220px;max-width:260px;overflow:hidden;text-overflow:ellipsis}
.sbe-table thead th:first-child{background:#f6f8fb;z-index:3}
.sbe-table input{width:84px;text-align:right;border:1px solid #d0d5dd;border-radius:6px;padding:4px 6px;font-variant-numeric:tabular-nums}
.sbe-table input.price{width:70px}
.sbe-table input:focus{outline:2px solid #1e5aa8;border-color:#1e5aa8}
.sbe-table .tot{text-align:right;font-weight:600;font-variant-numeric:tabular-nums;background:#fafbfc}
.sbe-sum td{font-weight:700;background:#f6f8fb}
.sbe-sum td:first-child{background:#f6f8fb}
.sbe-link{border:0;background:none;color:#1e5aa8;cursor:pointer;font-size:.9rem;padding:0 4px}
.sbe-link:hover{text-decoration:underline}
.sbe-link.del{color:#b42318}
.sbe-who{display:block;color:#667085;font-size:.78rem}
.sbe-msg{padding:40px;text-align:center;color:#667085}
.sbe-bar{position:sticky;bottom:0;display:flex;gap:10px;align-items:center;justify-content:space-between;background:#fff;border-top:1px solid #e4e7ec;padding:10px 14px;flex-wrap:wrap}
`;

export default function SalesBudgetEntry() {
  const { activeCompanyObj, notify } = useApp();
  const thisYear = new Date().getFullYear();
  const [companies, setCompanies] = useState([]);
  const [products, setProducts] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [company, setCompany] = useState(activeCompanyObj ? String(activeCompanyObj.id) : '');
  const [year, setYear] = useState(thisYear);
  const [lines, setLines] = useState([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  const [newProduct, setNewProduct] = useState('');
  const [newCustomer, setNewCustomer] = useState('');
  const [uplift, setUplift] = useState('');

  useEffect(() => { if (activeCompanyObj) setCompany(String(activeCompanyObj.id)); }, [activeCompanyObj]);
  useEffect(() => {
    if (activeCompanyObj) return;
    api.companies.listAll().then((r) => setCompanies(list(r))).catch(() => {});
  }, [activeCompanyObj]);
  useEffect(() => { api.products.listAll().then((r) => setProducts(list(r))).catch(() => {}); }, []);
  useEffect(() => {
    if (!company) { setCustomers([]); return; }
    api.customers.listAll({ company }).then((r) => setCustomers(list(r))).catch(() => {});
  }, [company]);

  const load = useCallback(() => {
    if (!company) { setLines([]); return; }
    setLoading(true); setError('');
    api.salesBudgets.grid(company, year)
      .then((g) => {
        setLines((g.lines || []).map((l) => ({ ...l, price: toText(l.price), litres: l.litres.map(toText) })));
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

  const patch = (i, fn) => { setLines((ls) => ls.map((l, k) => (k === i ? fn(l) : l))); setDirty(true); };
  const addLine = () => {
    const pid = Number(newProduct);
    const cid = newCustomer ? Number(newCustomer) : null;
    if (!pid) return;
    if (lines.some((l) => l.product === pid && (l.customer || null) === cid)) {
      notify('That product and customer is already on the list.', 'error');
      return;
    }
    const p = products.find((x) => x.id === pid);
    const c = customers.find((x) => x.id === cid);
    setLines((ls) => [...ls, { product: pid, product_name: p?.name || '', customer: cid, customer_name: c?.name || '', price: '', litres: Array(12).fill('') }]);
    setDirty(true); setNewProduct(''); setNewCustomer('');
  };
  const removeLine = (i) => { setLines((ls) => ls.filter((_, k) => k !== i)); setDirty(true); };
  const fillYear = (i) => patch(i, (l) => ({ ...l, litres: l.litres.map(() => l.litres[0]) }));
  const applyUplift = () => {
    const p = parseFloat(uplift);
    if (!Number.isFinite(p)) return;
    setLines((ls) => ls.map((l) => ({ ...l, litres: l.litres.map((x) => toText(num(x) * (1 + p / 100))) })));
    setDirty(true); setUplift('');
  };

  // A product planned for everyone and also per customer would be counted twice in the reports.
  const overlaps = useMemo(() => {
    const all = new Set(lines.filter((l) => !l.customer).map((l) => l.product));
    return [...new Set(lines.filter((l) => l.customer && all.has(l.product)).map((l) => l.product_name))];
  }, [lines]);

  const save = async () => {
    setSaving(true); setError('');
    try {
      const res = await api.salesBudgets.saveGrid({
        company: Number(company), year,
        lines: lines.map((l) => ({ product: l.product, customer: l.customer || null, price: num(l.price), litres: l.litres.map(num) })),
      });
      notify(`Sales budget ${year} saved: ${res.lines} line${res.lines === 1 ? '' : 's'}.`, 'success');
      setDirty(false);
    } catch (e) { setError(errorMessage(e)); } finally { setSaving(false); }
  };

  const totals = useMemo(() => {
    const litres = Array(12).fill(0);
    const revenue = Array(12).fill(0);
    lines.forEach((l) => l.litres.forEach((v, m) => { litres[m] += num(v); revenue[m] += num(v) * num(l.price); }));
    return { litres, revenue };
  }, [lines]);
  const sum = (a) => a.reduce((s, v) => s + v, 0);
  const years = [thisYear - 1, thisYear, thisYear + 1, thisYear + 2];

  return (
    <div className="sbe-wrap">
      <style>{CSS}</style>
      <div className="sbe-head">
        <div>
          <h1>Sales budget entry</h1>
          <div className="sbe-sub">Plan the litres you expect to sell each month, with a price per litre in USD. The sales budget reports compare this with what was invoiced.</div>
        </div>
        <div className="sbe-tools">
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
          <label>Raise litres by %
            <span style={{ display: 'flex', gap: 6 }}>
              <input className="form-control" style={{ width: 80 }} type="number" step="0.5" value={uplift} onChange={(e) => setUplift(e.target.value)} placeholder="e.g. 5" />
              <button className="btn btn-outline-secondary" onClick={applyUplift} disabled={!uplift || !lines.length}>Apply</button>
            </span>
          </label>
        </div>
      </div>

      {error && <div className="alert alert-danger">{error}</div>}
      {overlaps.length > 0 && (
        <div className="alert alert-warning">
          {overlaps.join(', ')} {overlaps.length === 1 ? 'is' : 'are'} planned for all customers and also for named customers, so the product reports count the litres twice.
          Plan each product either for all customers or per customer.
        </div>
      )}

      <div className="sbe-card">
        {!company ? <div className="sbe-msg">Choose a company to enter its sales budget.</div> : (
          <>
            <div className="sbe-add">
              <label>Product
                <select className="form-select" value={newProduct} onChange={(e) => setNewProduct(e.target.value)}>
                  <option value="">Choose a product</option>
                  {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </label>
              <label>Customer (leave empty for all customers)
                <select className="form-select" value={newCustomer} onChange={(e) => setNewCustomer(e.target.value)}>
                  <option value="">All customers</option>
                  {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </label>
              <button className="btn btn-outline-primary" onClick={addLine} disabled={!newProduct}>Add line</button>
            </div>
            {loading ? <div className="sbe-msg">Loading the sales budget...</div>
              : !lines.length ? <div className="sbe-msg">No lines yet. Choose a product above and press Add line.</div>
              : (
                <>
                  <div className="sbe-scroll">
                    <table className="sbe-table">
                      <thead>
                        <tr><th>Product</th><th>USD per L</th>{MONTHS.map((m) => <th key={m}>{m}</th>)}<th>Litres</th><th>Revenue</th><th /></tr>
                      </thead>
                      <tbody>
                        {lines.map((l, i) => (
                          <tr key={`${l.product}-${l.customer || 0}`}>
                            <td title={`${l.product_name}${l.customer_name ? ` / ${l.customer_name}` : ''}`}>
                              {l.product_name}
                              <span className="sbe-who">{l.customer_name || 'All customers'}</span>
                            </td>
                            <td><input className="price" type="number" min="0" step="any" inputMode="decimal" value={l.price} onChange={(e) => patch(i, (x) => ({ ...x, price: e.target.value }))} aria-label={`${l.product_name} price per litre`} /></td>
                            {l.litres.map((v, m) => (
                              <td key={m}><input type="number" min="0" step="any" inputMode="decimal" value={v} onChange={(e) => patch(i, (x) => ({ ...x, litres: x.litres.map((q, j) => (j === m ? e.target.value : q)) }))} aria-label={`${l.product_name} ${MONTHS[m]}`} /></td>
                            ))}
                            <td className="tot">{fmt(sum(l.litres.map(num)))}</td>
                            <td className="tot">{fmt(sum(l.litres.map(num)) * num(l.price))}</td>
                            <td>
                              <button className="sbe-link" title="Copy January to every month" onClick={() => fillYear(i)}>Jan to all</button>
                              <button className="sbe-link del" title="Remove this line" onClick={() => removeLine(i)}>Remove</button>
                            </td>
                          </tr>
                        ))}
                        <tr className="sbe-sum"><td>Planned litres</td><td />
                          {totals.litres.map((v, m) => <td key={m} className="tot">{fmt(v)}</td>)}
                          <td className="tot">{fmt(sum(totals.litres))}</td><td className="tot" /><td /></tr>
                        <tr className="sbe-sum"><td>Planned revenue (USD)</td><td />
                          {totals.revenue.map((v, m) => <td key={m} className="tot">{fmt(v)}</td>)}
                          <td className="tot" /><td className="tot">{fmt(sum(totals.revenue))}</td><td /></tr>
                      </tbody>
                    </table>
                  </div>
                  <div className="sbe-bar">
                    <span className="sbe-sub">
                      {fmt(sum(totals.litres))} litres · USD {fmt(sum(totals.revenue))} planned for {year}
                      {dirty && <strong style={{ color: '#b54708', marginLeft: 10 }}>Unsaved changes</strong>}
                    </span>
                    <span style={{ display: 'flex', gap: 8 }}>
                      <button className="btn btn-outline-secondary" onClick={load} disabled={!dirty || saving}>Discard changes</button>
                      <button className="btn btn-primary" onClick={save} disabled={!dirty || saving}>{saving ? 'Saving...' : 'Save sales budget'}</button>
                    </span>
                  </div>
                </>
              )}
          </>
        )}
      </div>
    </div>
  );
}
