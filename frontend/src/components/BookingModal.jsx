/**
 * Truck booking form, shared by the Bookings page and the Truck Booking tab of a shipment.
 * - <BookingModal shipment={s} />  books that shipment: product, quantity and route are filled in from it.
 * - Picking a transporter and truck fills in the truck's driver, phone and licence.
 * The server puts the booked transporter and truck on the shipment and calculates the total charge.
 */
import { useEffect, useState } from 'react';
import { useApp } from '../context/AppContext';
import api, { errorMessage, fieldErrors } from '../services/api';
import Modal from './Modal';
import Field from './Field';

const RATE_BASIS = ['PER_LITRE', 'PER_TRIP'];
const todayISO = () => new Date().toISOString().slice(0, 10);
const str = (v) => (v == null ? '' : String(v));
const driverOf = (truck, name) => {
  const own = truck?.driver_name || '';
  const same = !name || name.trim().toLowerCase() === own.trim().toLowerCase();
  return {
    name: name || own,
    phone: same ? truck?.driver_phone || '' : '',
    licence: same ? truck?.driver_licence || '' : '',
  };
};
/** What a shipment can tell the booking, so it is not typed twice. */
const fromShipment = (s) => ({
  shipment: str(s.id), product: str(s.product), quantity: str(s.quantity), origin: s.origin || '',
  destination: s.destination || '', expected_delivery: s.expected_delivery ? s.expected_delivery.slice(0, 10) : '',
  transporter: str(s.transporter), truck: str(s.hired_truck),
});

export default function BookingModal({ row = {}, shipment, onClose, onSaved }) {
  const { notify, companyParams } = useApp();
  const isNew = !row.id;
  const [refs, setRefs] = useState({ transporters: [], trucks: [], products: [], shipments: [], orders: [], currencies: [] });
  const [loaded, setLoaded] = useState(false);
  const [haul, setHaul] = useState(row.purchase_order && !row.shipment ? 'INBOUND' : 'SHIPMENT');
  const [form, setForm] = useState(() => {
    const start = isNew && shipment ? fromShipment(shipment) : {};
    const pick = (k, d = '') => str(row[k] ?? start[k] ?? d);
    return {
      shipment: pick('shipment'), purchase_order: pick('purchase_order'), currency: pick('currency'),
      transporter: pick('transporter'), truck: pick('truck'), product: pick('product'), quantity: pick('quantity'),
      booking_date: pick('booking_date', todayISO()), origin: pick('origin'), destination: pick('destination'),
      rate_basis: pick('rate_basis', shipment ? 'PER_TRIP' : 'PER_LITRE'), contracted_rate: pick('contracted_rate'),
      expected_delivery: pick('expected_delivery'),
    };
  });
  const [driver, setDriver] = useState({ name: row.driver_name || '', phone: '', licence: '' });
  const [saveOnTruck, setSaveOnTruck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldErr, setFieldErr] = useState({});
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const setD = (k) => (e) => setDriver((d) => ({ ...d, [k]: e.target.value }));

  const company = shipment?.company ?? row.company;

  useEffect(() => {
    const scope = company ? { company } : companyParams();
    Promise.all([
      api.transporters.listAll(scope),
      api.transporterVehicles.listAll({ ...scope, kind: 'TRUCK' }),
      api.products.listAll(),
      shipment ? [] : api.shipments.listAll(scope).catch(() => []),
      shipment ? [] : api.purchaseOrders.listAll(scope).catch(() => []),
      api.currencies.listAll(),
    ]).then(([transporters, trucks, products, shipments, orders, currencies]) => {
      setRefs({
        transporters, trucks, products, currencies,
        shipments: shipments.filter((s) => !['CLOSED', 'CANCELLED'].includes(s.status) || str(s.id) === str(row.shipment)),
        orders: orders.filter((o) => ['APPROVED', 'PARTIALLY_RECEIVED', 'RECEIVED'].includes(o.status)
          || str(o.id) === str(row.purchase_order)),
      });
      setLoaded(true);
    }).catch((err) => setError(errorMessage(err)));
  }, [company, companyParams, shipment, row.shipment, row.purchase_order]);

  // the truck already chosen (editing, or taken from the shipment): show its driver once the lists arrive
  useEffect(() => {
    if (!loaded) return;
    const t = refs.trucks.find((x) => str(x.id) === form.truck);
    if (t) { setDriver(driverOf(t, row.driver_name)); setSaveOnTruck(!t.driver_name); }
    if (!form.currency && isNew) {
      const tr = refs.transporters.find((x) => str(x.id) === form.transporter);
      if (tr?.currency) setForm((f) => ({ ...f, currency: tr.currency }));
    }
  }, [loaded]); // eslint-disable-line react-hooks/exhaustive-deps

  const trucksOf = (transporter) => refs.trucks.filter((t) => str(t.transporter) === transporter);

  const pickTruck = (id) => {
    const t = refs.trucks.find((x) => str(x.id) === id);
    setForm((f) => ({ ...f, truck: id, transporter: t ? str(t.transporter) : f.transporter }));
    setDriver(driverOf(t));
    setSaveOnTruck(!!t && !t.driver_name);
  };

  const pickTransporter = (id) => {
    const tr = refs.transporters.find((x) => str(x.id) === id);
    setForm((f) => ({ ...f, transporter: id, currency: tr?.currency || f.currency }));
    const own = trucksOf(id);
    pickTruck(own.length === 1 ? str(own[0].id) : '');
  };

  const pickShipment = (id) => {
    const s = refs.shipments.find((x) => str(x.id) === id);
    if (!s) { setForm((f) => ({ ...f, shipment: id })); return; }
    const from = fromShipment(s);
    // keep whatever the shipment leaves empty
    setForm((f) => ({ ...f, ...Object.fromEntries(Object.entries(from).filter(([, v]) => v !== '' && v !== '0')) }));
    if (from.truck) {
      const t = refs.trucks.find((x) => str(x.id) === from.truck);
      setDriver(driverOf(t));
      setSaveOnTruck(!!t && !t.driver_name);
    }
  };

  const pickOrder = (id) => {
    const o = refs.orders.find((x) => str(x.id) === id);
    const line = o?.lines?.[0];
    setForm((f) => ({
      ...f, purchase_order: id,
      product: line ? str(line.product) : f.product,
      destination: f.destination || o?.delivery_location || '',
    }));
  };

  const suggestRate = async () => {
    if (!form.transporter || !form.origin || !form.destination) {
      notify('Select a transporter and enter origin and destination first.', 'error');
      return;
    }
    try {
      const r = await api.transportBookings.suggestRate({
        transporter: form.transporter, origin: form.origin, destination: form.destination, date: form.booking_date,
      });
      const currency = (f) => r.currency || f.currency;
      if (r.rate_per_litre) setForm((f) => ({ ...f, rate_basis: 'PER_LITRE', contracted_rate: r.rate_per_litre, currency: currency(f) }));
      else if (r.rate_per_trip) setForm((f) => ({ ...f, rate_basis: 'PER_TRIP', contracted_rate: r.rate_per_trip, currency: currency(f) }));
      else notify('No rate found for this route.', 'error');
    } catch (err) { notify(errorMessage(err), 'error'); }
  };

  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setError(''); setFieldErr({});
    try {
      const picked = haul === 'INBOUND'
        ? refs.orders.find((o) => str(o.id) === form.purchase_order)
        : refs.shipments.find((s) => str(s.id) === form.shipment);
      const body = {
        ...form,
        driver_name: driver.name,
        // the company comes from what is being hauled, else from the transporter, else from the top bar
        company: shipment?.company ?? picked?.company
          ?? refs.transporters.find((t) => str(t.id) === form.transporter)?.company
          ?? row.company ?? companyParams().company,
      };
      if (haul === 'INBOUND') body.shipment = ''; else if (!row.goods_receipt) body.purchase_order = '';
      if (isNew) {
        ['shipment', 'purchase_order'].forEach((k) => { if (!body[k]) delete body[k]; });
      } else {
        ['shipment', 'purchase_order'].forEach((k) => { if (!body[k]) body[k] = null; });
        // a changed currency needs its own exchange rate
        if (body.currency && body.currency !== row.currency) {
          body.exchange_rate = null; body.rate_date = null; body.rate_source = '';
        }
      }
      ['expected_delivery', 'currency'].forEach((k) => { if (!body[k]) delete body[k]; });
      const saved = isNew ? await api.transportBookings.create(body) : await api.transportBookings.update(row.id, body);
      if (saveOnTruck && driver.name) {
        await api.transporterVehicles
          .patch(form.truck, { driver_name: driver.name, driver_phone: driver.phone, driver_licence: driver.licence })
          .catch((err) => notify(`Booking saved, but the driver was not saved on the truck: ${errorMessage(err)}`, 'error'));
      }
      onSaved(saved);
    } catch (err) { setError(errorMessage(err)); setFieldErr(fieldErrors(err)); }
    finally { setBusy(false); }
  };

  const trucks = form.transporter ? trucksOf(form.transporter) : refs.trucks;

  return (
    <Modal
      show
      onClose={onClose}
      title={isNew ? 'Book a truck' : `Edit ${row.reference}`}
      subtitle={shipment ? `Shipment ${shipment.reference}` : 'Hired truck bookings'}
      icon="bi-truck"
      size="lg"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="bookingForm" disabled={busy || !loaded}>
            <i className="bi bi-save"></i>
            {busy ? 'Saving...' : 'Save booking'}
          </button>
        </>
      }
    >
      <form id="bookingForm" onSubmit={submit}>
        {!shipment && (
          <div className="form-grid">
            <Field label="This booking is for" required span>
              <select className="form-select" value={haul} onChange={(e) => setHaul(e.target.value)} disabled={!!row.goods_receipt}>
                <option value="SHIPMENT">A shipment (delivery to a customer, or straight from the supplier)</option>
                <option value="INBOUND">Inbound haul: bringing fuel from the supplier into our tank</option>
              </select>
            </Field>
            {haul === 'INBOUND' ? (
              <Field label="Purchase order" required span err={fieldErr.purchase_order}>
                <select className="form-select" value={form.purchase_order} onChange={(e) => pickOrder(e.target.value)} required disabled={!!row.goods_receipt}>
                  <option value="">—</option>
                  {refs.orders.map((o) => <option key={o.id} value={o.id}>{o.reference} · {o.supplier_label || o.supplier}</option>)}
                </select>
              </Field>
            ) : (
              <Field label="Shipment" span err={fieldErr.shipment}>
                <select className="form-select" value={form.shipment} onChange={(e) => pickShipment(e.target.value)}>
                  <option value="">—</option>
                  {refs.shipments.map((s) => <option key={s.id} value={s.id}>{s.reference} · {s.destination || 'no destination'}</option>)}
                </select>
              </Field>
            )}
          </div>
        )}

        <h6 className="modal-section-title"><i className="bi bi-truck" aria-hidden="true"></i>Haulier, Truck and Driver</h6>
        <div className="form-grid">
          <Field label="Transporter (haulier)" required err={fieldErr.transporter}>
            <select className="form-select" value={form.transporter} onChange={(e) => pickTransporter(e.target.value)} required>
              <option value="">—</option>
              {refs.transporters.map((t) => <option key={t.id} value={t.id}>{t.code} · {t.name}</option>)}
            </select>
          </Field>
          <Field label="Truck" required err={fieldErr.truck}>
            <select className="form-select" value={form.truck} onChange={(e) => pickTruck(e.target.value)} required>
              <option value="">{form.transporter && loaded && !trucks.length ? 'This transporter has no truck yet' : '—'}</option>
              {trucks.map((t) => <option key={t.id} value={t.id}>{t.registration_number}{t.driver_name ? ` · ${t.driver_name}` : ''}</option>)}
            </select>
          </Field>
          <Field label="Driver name">
            <input className="form-control" value={driver.name} onChange={setD('name')} />
          </Field>
          <Field label="Driver phone">
            <input className="form-control" value={driver.phone} onChange={setD('phone')} />
          </Field>
          <Field label="Driver licence">
            <input className="form-control" value={driver.licence} onChange={setD('licence')} />
          </Field>
        </div>
        {form.truck && (
          <label className="mt-2" style={{ fontSize: '0.8125rem', display: 'block' }}>
            <input type="checkbox" checked={saveOnTruck} onChange={(e) => setSaveOnTruck(e.target.checked)} />{' '}
            Save these driver details on the truck, so they fill in next time
          </label>
        )}

        <h6 className="modal-section-title"><i className="bi bi-geo-alt" aria-hidden="true"></i>Cargo and Route</h6>
        <div className="form-grid">
          <Field label="Product" required err={fieldErr.product}>
            <select className="form-select" value={form.product} onChange={set('product')} required>
              <option value="">—</option>
              {refs.products.map((p) => <option key={p.id} value={p.id}>{p.code} · {p.name}</option>)}
            </select>
          </Field>
          <Field label="Quantity (L)" required err={fieldErr.quantity}>
            <input type="number" step="0.001" className="form-control num" value={form.quantity} onChange={set('quantity')} required />
          </Field>
          <Field label="Origin"><input className="form-control" value={form.origin} onChange={set('origin')} /></Field>
          <Field label="Destination"><input className="form-control" value={form.destination} onChange={set('destination')} /></Field>
          <Field label="Booking date" required>
            <input type="date" className="form-control" value={form.booking_date} onChange={set('booking_date')} required />
          </Field>
          <Field label="Expected delivery">
            <input type="date" className="form-control" value={form.expected_delivery} onChange={set('expected_delivery')} />
          </Field>
        </div>

        <h6 className="modal-section-title"><i className="bi bi-cash-coin" aria-hidden="true"></i>Hire Charge</h6>
        <div className="form-grid">
          <Field label="Currency" err={fieldErr.currency}>
            <select className="form-select" value={form.currency} onChange={set('currency')}>
              <option value="">Company currency</option>
              {refs.currencies.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}
            </select>
          </Field>
          <Field label="Rate basis">
            <select className="form-select" value={form.rate_basis} onChange={set('rate_basis')}>
              {RATE_BASIS.map((r) => <option key={r} value={r}>{r.replace('_', ' ')}</option>)}
            </select>
          </Field>
          <Field label={form.rate_basis === 'PER_TRIP' ? 'Agreed amount for the trip' : 'Agreed rate per litre'} required err={fieldErr.contracted_rate}>
            <div className="input-group">
              <input type="number" step="0.000001" className="form-control num" value={form.contracted_rate} onChange={set('contracted_rate')} required />
              <button type="button" className="btn btn-secondary" onClick={suggestRate}>
                <i className="bi bi-magic"></i> Suggest
              </button>
            </div>
          </Field>
        </div>

        {error && <div className="alert alert-danger mt-3" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}