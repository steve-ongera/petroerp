/**
 * Tank stock helpers + "Change source tank" dialog.  Save as  src/components/TankSource.jsx
 * The litres shown here come from the server, and the server checks them again on save.
 */
import { useEffect, useMemo, useState } from 'react';
import api, { errorMessage } from '../services/api';
import Modal from './Modal';

const EPS = 0.0005;
export const litres = (n) => Number(n || 0).toLocaleString(undefined, { maximumFractionDigits: 3 });

/** { rows, loading, error, reload } - free litres per tank for one legal entity. */
export function useTankAvailability(company, excludeShipment) {
  const [state, setState] = useState({ rows: [], loading: false, error: '' });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!company) { setState({ rows: [], loading: false, error: '' }); return undefined; }
    let alive = true;
    setState({ rows: [], loading: true, error: '' });
    api.shipments.tankAvailability({ company, ...(excludeShipment ? { exclude_shipment: excludeShipment } : {}) })
      .then((rows) => { if (alive) setState({ rows, loading: false, error: '' }); })
      .catch((e) => { if (alive) setState({ rows: [], loading: false, error: errorMessage(e) }); });
    return () => { alive = false; };
  }, [company, excludeShipment, tick]);
  return { ...state, reload: () => setTick((t) => t + 1) };
}

/** Litres already taken from `tank` by the OTHER lines of the same form. */
export const takenByOthers = (lines, index, tank, key = 'quantity') =>
  lines.reduce((t, l, i) => (i !== index && String(l.tank) === String(tank) ? t + Number(l[key] || 0) : t), 0);

/** Active tanks of the product (and depot) that can still supply `need` litres. */
export const eligibleTanks = (rows, { product, depot, need = 0, taken = () => 0 }) =>
  rows
    .filter((r) => r.status === 'ACTIVE'
      && (!product || String(r.product) === String(product))
      && (!depot || String(r.depot) === String(depot)))
    .map((r) => ({ ...r, left: Number(r.free) - taken(r.tank) }))
    .filter((r) => r.left > EPS && r.left + EPS >= Number(need || 0));

export const tankLabel = (r) => `${r.code} · ${r.product_name} · ${litres(r.left ?? r.free)} L free`;

/** Replace the source tank of a line before dispatch; the quantity can be split across several tanks. */
export function ChangeTankModal({ shipment, lines, onClose, onDone }) {
  const basisOf = (l) => (Number(l?.loaded_quantity) > 0 ? Number(l.loaded_quantity) : Number(l?.quantity || 0));
  const [lineId, setLineId] = useState(String(lines[0]?.id || ''));
  const line = lines.find((l) => String(l.id) === lineId);
  const basis = basisOf(line);
  const [parts, setParts] = useState([{ tank: '', quantity: String(basisOf(lines[0])) }]);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { rows, loading, error: loadError } = useTankAvailability(shipment.company, shipment.id);

  const pickLine = (id) => {
    setLineId(id); setError('');
    setParts([{ tank: '', quantity: String(basisOf(lines.find((l) => String(l.id) === id))) }]);
  };
  const setPart = (i, k, v) => setParts((ps) => ps.map((p, j) => (j === i ? { ...p, [k]: v } : p)));

  // Free litres after what this shipment's OTHER lines take from the same tank.
  const otherLines = useMemo(
    () => lines.filter((l) => String(l.id) !== lineId).map((l) => ({
      tank: l.tank,
      quantity: shipment.status === 'LOADED' ? Number(l.loaded_quantity || 0) : basisOf(l),
    })),
    [lines, lineId, shipment.status],
  );
  const choicesFor = (i, need) => eligibleTanks(rows, {
    product: line?.product,
    depot: shipment.depot,
    need,
    taken: (tank) => takenByOthers(otherLines, -1, tank),
  }).filter((r) => !parts.some((p, j) => j !== i && String(p.tank) === String(r.tank)));

  const total = Math.round(parts.reduce((t, p) => t + Number(p.quantity || 0), 0) * 1000) / 1000;
  const single = parts.length === 1;
  const noSingle = !loading && single && choicesFor(0, basis).length === 0;
  const valid = Math.abs(total - basis) < EPS
    && parts.every((p, i) => p.tank && Number(p.quantity) > 0
      && choicesFor(i, p.quantity).some((r) => String(r.tank) === String(p.tank)));

  const split = () => setParts((ps) => (ps.length === 1
    ? [{ tank: '', quantity: '' }, { tank: '', quantity: '' }]
    : [...ps, { tank: '', quantity: '' }]));

  const save = async () => {
    setBusy(true); setError('');
    try {
      await api.shipments.changeSourceTank(shipment.id, {
        line: Number(lineId),
        sources: parts.map((p) => ({ tank: Number(p.tank), quantity: Number(p.quantity).toFixed(3) })),
        reason,
      });
      onDone();
    } catch (e) { setError(errorMessage(e)); setBusy(false); }
  };

  return (
    <Modal
      show
      onClose={onClose}
      title="Change source tank"
      subtitle={shipment.reference}
      icon="bi-droplet-half"
      size="lg"
      wide
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="button" className="btn btn-primary" onClick={save} disabled={busy || !valid}>
            {busy ? 'Saving...' : 'Change tank'}
          </button>
        </>
      }
    >
      {(error || loadError) && <div className="alert alert-danger" role="alert">{error || loadError}</div>}
      {lines.length > 1 && (
        <select className="form-select mb-2" value={lineId} onChange={(e) => pickLine(e.target.value)} aria-label="Shipment line">
          {lines.map((l) => (
            <option key={l.id} value={l.id}>
              {`Line #${l.id} · ${l.product_label} · ${litres(basisOf(l))} L · ${l.tank_label || 'no tank'}`}
            </option>
          ))}
        </select>
      )}
      <p>
        <strong>{litres(basis)} L</strong> of {line?.product_label}, now from <strong>{line?.tank_label || 'no tank'}</strong>.
        Only tanks with enough free stock are listed.
      </p>
      {loading && <p>Checking tank stock...</p>}
      {noSingle && (
        <div className="alert alert-info" role="status">No single tank can supply {litres(basis)} L. Split it across tanks.</div>
      )}
      {parts.map((p, i) => (
        <div key={i} style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.5rem' }}>
          <select className="form-select" value={p.tank} onChange={(e) => setPart(i, 'tank', e.target.value)} aria-label="New source tank">
            <option value="">Choose a tank</option>
            {choicesFor(i, single ? basis : p.quantity).map((r) => <option key={r.tank} value={r.tank}>{tankLabel(r)}</option>)}
          </select>
          <input type="number" min="0.001" step="0.001" className="form-control num" value={p.quantity} disabled={single}
                 placeholder="Litres" onChange={(e) => setPart(i, 'quantity', e.target.value)} aria-label="Litres from this tank" />
          {!single && (
            <button type="button" className="btn btn-icon" aria-label="Remove tank"
                    onClick={() => setParts((ps) => (ps.length === 2
                      ? [{ tank: '', quantity: String(basis) }]
                      : ps.filter((_, j) => j !== i)))}>
              <i className="bi bi-x-lg"></i>
            </button>
          )}
        </div>
      ))}
      <button type="button" className="btn btn-sm btn-secondary" onClick={split}>Split across tanks</button>
      {!single && <p>Entered {litres(total)} of {litres(basis)} L</p>}
      <input className="form-control mt-3" placeholder="Reason (kept in the activity log)" value={reason}
             onChange={(e) => setReason(e.target.value)} aria-label="Reason" />
    </Modal>
  );
}