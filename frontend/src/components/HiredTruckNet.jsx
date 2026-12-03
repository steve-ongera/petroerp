/**
 * Hired truck: what we pay the haulier.
 *
 *   hire charge (booking)                 12,000.00
 *   less mileage                          (2,300.00)
 *   less road use                         (2,000.00)
 *   less other                              (100.00)
 *   less cess                               (200.00)
 *   net payable to the haulier             7,400.00
 *
 * Reads the booking (api.transportBookings) and the costs taken out of the hire charge (expenses with haulier_booking).
 * Display only: nothing is posted from here. The shipment cost still counts the full hire charge once.
 * If the haulier invoice is posted, its outstanding balance is compared with this figure.
 *
 * Use in ShipmentDetail's FinancialTab, above <MoneyStatement />:
 *   {shipment.truck_ownership === 'HIRED' && <HiredTruckNet shipment={shipment} expenses={expenses} />}
 */
import { useEffect, useMemo, useState } from 'react';
import api from '../services/api';
import { SectionHeader, SectionBody } from './PageSection';

const money = (n) => Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pretty = (s) => String(s || '').replace(/_/g, ' ').toLowerCase();

export default function HiredTruckNet({ shipment, expenses }) {
  const [booking, setBooking] = useState(null);
  const [invoice, setInvoice] = useState(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const all = await api.transportBookings.listAll({ shipment: shipment.id });
        const b = all.find((x) => String(x.shipment) === String(shipment.id) && x.status !== 'CANCELLED') || null;
        const inv = b
          ? (await api.transporterInvoices.listAll({ booking: b.id }).catch(() => []))
            .find((i) => String(i.booking) === String(b.id) && i.status !== 'CANCELLED') || null
          : null;
        if (alive) { setBooking(b); setInvoice(inv); }
      } catch { /* the block simply stays hidden */ }
      finally { if (alive) setLoaded(true); }
    })();
    return () => { alive = false; };
  }, [shipment.id, shipment.updated_at, expenses]);

  const calc = useMemo(() => {
    if (!booking) return null;
    const ccy = booking.currency;
    const taken = (expenses || []).filter((e) => e.haulier_booking && String(e.haulier_booking) === String(booking.id) && e.status !== 'REJECTED');
    const same = taken.filter((e) => !e.currency || e.currency === ccy);
    const foreign = taken.length - same.length;
    const groups = {};
    same.forEach((e) => {
      const k = e.category_label || e.category || 'Other';
      groups[k] = groups[k] || { total: 0, pending: false };
      groups[k].total += Number(e.total || 0);
      if (!['POSTED', 'PAID'].includes(e.status)) groups[k].pending = true;
    });
    const gross = Number(booking.total_charge || 0);
    const off = Object.values(groups).reduce((t, g) => t + g.total, 0);
    return { ccy, gross, groups, off, net: gross - off, foreign };
  }, [booking, expenses]);

  if (!loaded || !calc) return null;
  const invoiceDiffers = invoice && invoice.status !== 'DRAFT' && Math.abs(Number(invoice.outstanding) - calc.net) > 0.01
    && invoice.status !== 'PAID';

  return (
    <section className="page-card">
      <SectionHeader first icon="bi-truck" title="Hired truck: what we pay the haulier"
                     subtitle={`${booking.reference} · ${shipment.hired_truck_label || ''}`} />
      <div className="table-wrap">
        <div className="table-responsive">
          <table className="table mb-0">
            <tbody>
              <tr>
                <td className="cell-name">Hire charge</td>
                <td className="text-muted-soft">{booking.rate_basis === 'PER_LITRE' ? 'litres × rate' : 'flat rate'}</td>
                <td className="cell-num">{calc.ccy} {money(calc.gross)}</td>
              </tr>
              {Object.entries(calc.groups).map(([name, g]) => (
                <tr key={name}>
                  <td>Less {name.toLowerCase()}</td>
                  <td className="text-muted-soft">{g.pending ? 'not posted yet' : 'posted'}</td>
                  <td className="cell-num">({money(g.total)})</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={2}><strong>Net payable to the haulier</strong></td>
                <td className="cell-num"><strong>{calc.ccy} {money(calc.net)}</strong></td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
      <SectionBody>
        <p className="text-muted-soft mb-0" style={{ fontSize: '0.8125rem' }}>
          The costs we paid for the truck come off the hire charge, so we pay the haulier {calc.ccy} {money(calc.off)} less.
          The shipment cost counts the full hire charge once, so the profit does not change.
          {invoice && ` Haulier invoice ${invoice.invoice_no}: ${pretty(invoice.status)}${invoice.status !== 'DRAFT' ? `, still to pay ${calc.ccy} ${money(invoice.outstanding)}` : ''}.`}
        </p>
        {calc.foreign > 0 && (
          <div className="alert alert-warning mt-2 mb-0" role="status">
            {calc.foreign} cost{calc.foreign !== 1 ? 's are' : ' is'} in another currency and not in this net figure.
          </div>
        )}
        {invoiceDiffers && (
          <div className="alert alert-warning mt-2 mb-0" role="status">
            The invoice shows {calc.ccy} {money(invoice.outstanding)} still to pay, not {money(calc.net)}. Some costs may be
            unposted, or posted after the invoice. Pay the invoice figure only after you have checked the difference.
          </div>
        )}
      </SectionBody>
    </section>
  );
}