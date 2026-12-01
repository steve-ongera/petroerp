"""
Tank stock guard for shipments.  Save as  api/tank_stock.py

  free litres = tank book balance
                - litres already held by OTHER shipments that have not been dispatched yet

* DRAFT shipments hold nothing (an old draft must not block real work).
* Once a shipment is dispatched the stock has left the tank balance, so it no longer "holds" anything.
* This module never moves stock and never posts to the ledger.
"""
from collections import defaultdict

from django.db import transaction

from . import models as m
from . import services as svc

HOLDING = ('AWAITING_APPROVAL', 'APPROVED', 'AWAITING_LOADING', 'LOADING', 'LOADED')
CHANGEABLE = ('APPROVED', 'AWAITING_LOADING', 'LOADING', 'LOADED')
D0 = m.D0


def litres_held(line, status):
    """Litres one shipment line holds on its tank."""
    if status == 'LOADED':
        return line.loaded_quantity                     # final: a line with nothing loaded takes nothing
    if status == 'LOADING' and line.loaded_quantity > 0:
        return line.loaded_quantity
    return line.quantity


def _committed(tank_ids, exclude_shipment=None):
    """{(tank_id, product_id): {shipment reference: litres}}"""
    qs = m.ShipmentLine.objects.filter(
        tank_id__in=tank_ids, shipment__status__in=HOLDING, shipment__stock_issued=False,
    ).select_related('shipment')
    if exclude_shipment:
        qs = qs.exclude(shipment_id=exclude_shipment)
    out = defaultdict(lambda: defaultdict(lambda: D0))
    for ln in qs:
        out[(ln.tank_id, ln.product_id)][ln.shipment.reference] += litres_held(ln, ln.shipment.status)
    return out


def tank_availability(company_ids, exclude_shipment=None):
    """One row per tank that has a product: on hand, held by other shipments, and free."""
    tanks = list(m.StorageTank.objects.filter(company_id__in=company_ids, product__isnull=False)
                 .select_related('depot', 'product').order_by('depot__name', 'code'))
    ids = [t.id for t in tanks]
    balances = {(b.tank_id, b.product_id): b.quantity for b in m.StockBalance.objects.filter(tank_id__in=ids)}
    held = _committed(ids, exclude_shipment)
    rows = []
    for t in tanks:
        key = (t.id, t.product_id)
        holders = held.get(key, {})
        on_hand = balances.get(key, D0)
        committed = sum(holders.values(), D0)
        rows.append({
            'tank': t.id, 'code': t.code, 'status': t.status, 'company': t.company_id,
            'depot': t.depot_id, 'depot_name': t.depot.name,
            'product': t.product_id, 'product_name': t.product.name,
            'on_hand': on_hand, 'committed': committed, 'free': max(on_hand - committed, D0),
            'held_by': sorted(holders),
        })
    return rows


def _fmt(n):
    return f'{n:,.3f}'.rstrip('0').rstrip('.')


@transaction.atomic
def check_shipment_stock(sh, litres_of=None, only_tanks=None):
    """
    Raise unless every source tank of this shipment can supply what the shipment takes from it.
    Lines sharing a tank are added together.

    litres_of  : line -> litres to check (default: loaded litres when recorded, else allocated)
    only_tanks : check just these tank ids (used when one wrong tank is being replaced)
    """
    if sh.supply_source == 'DIRECT':                        # supplier -> customer: no tank is involved
        from . import landed
        landed.check_direct_shipment(sh, litres_of=litres_of)
        return
    litres_of = litres_of or (lambda l: l.loaded_quantity if l.loaded_quantity > 0 else l.quantity)
    lines = list(sh.lines.select_related('tank__depot', 'product'))

    need, untanked, sample = defaultdict(lambda: D0), defaultdict(lambda: D0), {}
    for ln in lines:
        qty = litres_of(ln)
        if qty <= 0:
            continue
        if ln.tank_id:
            key = (ln.tank_id, ln.product_id)
            need[key] += qty
            sample[key] = ln
        else:
            untanked[ln.product_id] += qty
            sample[(None, ln.product_id)] = ln

    # Lock the balances so two users cannot take the same litres at the same moment.
    lock = m.StockBalance.objects.select_for_update().filter(company=sh.company)
    list(lock.order_by('id'))

    rows = tank_availability([sh.company_id], exclude_shipment=sh.pk)
    by_tank = {(r['tank'], r['product']): r for r in rows}

    for key, qty in need.items():
        tank_id, product_id = key
        if only_tanks is not None and tank_id not in only_tanks:
            continue
        ln = sample[key]
        tank = ln.tank
        if tank.company_id != sh.company_id:
            svc.err(f'Tank {tank.code} belongs to another legal entity.')
        if tank.product_id and tank.product_id != product_id:
            svc.err(f'Tank {tank.code} does not hold {ln.product.name}.')
        if tank.status != 'ACTIVE':
            svc.err(f'Tank {tank.code} is {tank.status}.')
        if sh.depot_id and tank.depot_id != sh.depot_id:
            svc.err(f'Tank {tank.code} is not in the origin depot of this shipment.')
        row = by_tank.get(key)
        free = row['free'] if row else D0
        if qty > free:
            msg = (f'Not enough stock in tank {tank.code}: {_fmt(qty)} L needed, {_fmt(free)} L free'
                   f' (on hand {_fmt(row["on_hand"] if row else D0)} L')
            if row and row['held_by']:
                msg += f', {_fmt(row["committed"])} L held by {", ".join(row["held_by"][:5])}'
            msg += ').'
            better = [f'{r["code"]} ({_fmt(r["free"])} L free)' for r in rows
                      if r['product'] == product_id and r['depot'] == tank.depot_id
                      and r['status'] == 'ACTIVE' and r['free'] >= qty and r['tank'] != tank_id]
            msg += (f' Tanks that can supply it: {", ".join(better)}.' if better
                    else ' No single tank in this depot can supply it; split the quantity across tanks.')
            svc.err(msg)

    # Lines whose tank is "chosen at loading": the depot as a whole must still have the litres.
    if only_tanks is None and sh.depot_id:
        for product_id, qty in untanked.items():
            free = D0
            for r in rows:
                if r['product'] == product_id and r['depot'] == sh.depot_id and r['status'] == 'ACTIVE':
                    free += max(r['free'] - need.get((r['tank'], product_id), D0), D0)
            if qty > free:
                name = sample[(None, product_id)].product.name
                svc.err(f'Not enough {name} at the origin depot: {_fmt(qty)} L needed, {_fmt(free)} L free.')


@transaction.atomic
def change_source_tank(shipment, line_id, sources, user, reason=''):
    """
    Replace the source tank of one line before dispatch, optionally splitting it across several tanks.
    sources: [{'tank': StorageTank, 'quantity': Decimal}]  - must add up to the line's current litres
    (loaded litres if recorded, otherwise allocated). The shipment status and total quantity do not change.
    """
    sh = m.Shipment.objects.select_for_update().get(pk=shipment.pk)
    if sh.supply_source == 'DIRECT':
        svc.err('A direct shipment does not use a source tank.')
    if sh.stock_issued or sh.status not in CHANGEABLE:
        svc.err(f'The source tank can only be changed before dispatch (status is {sh.status}).')
    line = sh.lines.select_related('tank', 'product').filter(pk=line_id).first()
    if not line:
        svc.err('Shipment line not found.')

    was_loaded = line.loaded_quantity > 0
    basis = line.loaded_quantity if was_loaded else line.quantity
    if not sources or any(s['quantity'] <= 0 for s in sources):
        svc.err('Every source needs a tank and a quantity above zero.')
    if len({s['tank'].id for s in sources}) != len(sources):
        svc.err('Use each tank only once.')
    total = sum((s['quantity'] for s in sources), D0)
    if total != basis:
        svc.err(f'The tank quantities must add up to {_fmt(basis)} L (they add up to {_fmt(total)} L).')
    for s in sources:
        if s['tank'].company_id != sh.company_id:
            svc.err('Tank belongs to another legal entity.')
        if s['tank'].product_id != line.product_id:
            svc.err(f'Tank {s["tank"].code} does not hold {line.product.name}.')

    old_tank_id = line.tank_id
    old_code = line.tank.code if line.tank_id else None
    allocated, used = line.quantity, D0
    for i, s in enumerate(sources):
        # the allocated litres are shared in the same proportion; the last part takes the rounding
        share = allocated - used if i == len(sources) - 1 else m.q3(allocated * s['quantity'] / basis)
        used += share
        target = line if i == 0 else m.ShipmentLine(
            shipment=sh, product=line.product, compartment=line.compartment,
            purchase_price=line.purchase_price, selling_price=line.selling_price)
        target.tank = s['tank']
        target.quantity = share
        target.loaded_quantity = s['quantity'] if was_loaded else D0
        target.save()

    if not sh.loading_tank_id or sh.loading_tank_id == old_tank_id:
        sh.loading_tank = sources[0]['tank']
        sh.save(update_fields=['loading_tank', 'updated_at'])

    # raises (and rolls everything back) if a newly chosen tank cannot supply its litres
    check_shipment_stock(sh, only_tanks={s['tank'].id for s in sources})

    svc.audit(user, 'CHANGE_SOURCE_TANK', sh, {
        'line': line_id, 'from': old_code, 'reason': reason,
        'to': [{'tank': s['tank'].code, 'litres': s['quantity']} for s in sources]})
    return sh