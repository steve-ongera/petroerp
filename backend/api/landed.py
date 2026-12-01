"""
Landed cost, direct supply and truck accounts.   Save as  api/landed.py

A "load" is one GoodsReceipt (one truck).

TANK load   : fuel enters our tank. Every cost added to the load (transport, customs, cess, offloading, other,
              own-truck charge) is added to the value of the stock:
                  Dr Inventory (share of the load still in the tank)
                  Dr Cost of goods sold (share already sold, when a bill arrives late)
              The still-in-tank share follows the FIFO layer of the load.
DIRECT load : fuel goes straight from the supplier to the customer. At DISPATCHED the shipment posts
                  Dr Stock in transit / Cr GRNI   (supplier price)
              and the other costs are ordinary shipment expenses, so they appear on the cost sheet.

OWN-TRUCK CHARGE : what our own truck "earns" for carrying our own fuel. No money moves:
                  Dr cost (stock or shipment expense) / Cr Truck internal income
              The truck's real running costs on that trip (mileage, fuel, repairs, others) are posted as normal
              vehicle expenses and deducted in the truck account, so they are NOT counted again in the load or
              shipment cost.
"""
from django.db import IntegrityError, transaction
from django.core.exceptions import ValidationError
from django.db.models import Q, Sum

from . import models as m
from . import services as svc

D0 = m.D0
q2, q3, q6 = m.q2, m.q3, m.q6

POSTED = ('POSTED', 'PAID')
OWN_CHARGE_CATEGORY = ('OWN_TRUCK_CHARGE', 'Own-truck transport charge', 'TRANSPORT', 'TRANSPORT_OWNED')
OFFLOAD_CATEGORY = ('LOAD_OFFLOAD', 'Offloading charges', 'DELIVERY', 'OFFLOADING')

# cost components that are the TRUCK's running costs (everything else is a cost of the CARGO)
RUNNING_COMPONENTS = ('TRANSPORT_OWNED', 'DRIVER', 'FUEL', 'OTHER', 'NONE')
BUCKETS = {'TRANSPORT_HIRED': 'transport', 'TRANSPORT_OWNED': 'transport', 'CLEARING': 'customs',
           'BORDER': 'road', 'OFFLOADING': 'offloading'}
BUCKET_KEYS = ('transport', 'customs', 'road', 'offloading', 'other')


def _sum(values):
    return sum(values, D0)


def _plate(text):
    return ''.join((text or '').upper().split())


def find_truck(company, vehicle_reg):
    """(our vehicle, hired truck) matching a number plate; spaces and letter case are ignored."""
    key = _plate(vehicle_reg)
    if not key:
        return None, None
    for v in m.Vehicle.objects.filter(company=company):
        if _plate(v.registration_number) == key:
            return v, None
    for t in m.TransporterVehicle.objects.filter(company=company, kind='TRUCK'):
        if _plate(t.registration_number) == key:
            return None, t
    return None, None


def _category(spec):
    code, name, group, component = spec
    cat, _ = m.ExpenseCategory.objects.get_or_create(
        code=code, defaults={'name': name, 'group': group, 'cost_component': component})
    return cat


# =========================================================== currency for reports
def _show(func_amount, own_amount, own_ccy, display, fc, on_date):
    """The original amount when it is already in the display currency, otherwise converted at the document date."""
    if own_amount is not None and own_ccy == display:
        return q2(own_amount)
    if display == fc:
        return q2(func_amount)
    return svc.convert(func_amount, fc, display, on_date)


def _expense_value(e, display):
    """Expense without VAT in the display currency."""
    return _show(q2(e.amount * (e.exchange_rate or 1)), e.amount, e.currency_id, display,
                 e.company.functional_currency_id, e.expense_date)


# =========================================================== putting cost into stock
def _layer(gr, required=True):
    """The FIFO layer created by this load (older loads, received before this update, are matched once)."""
    if gr.layer_id:
        return m.StockLayer.objects.select_for_update().get(pk=gr.layer_id)
    product_id = gr.line.product_id
    siblings = list(m.GoodsReceipt.objects.filter(
        tank_id=gr.tank_id, line__product_id=product_id, receipt_date=gr.receipt_date, unit_cost=gr.unit_cost,
        layer__isnull=True).order_by('id').values_list('id', flat=True))
    taken = m.GoodsReceipt.objects.filter(layer__isnull=False).values_list('layer_id', flat=True)
    layers = list(m.StockLayer.objects.select_for_update().filter(
        company_id=gr.company_id, tank_id=gr.tank_id, product_id=product_id, received_date=gr.receipt_date,
        unit_cost=gr.unit_cost).exclude(pk__in=list(taken)).order_by('id'))
    index = siblings.index(gr.pk) if gr.pk in siblings else 0
    if index < len(layers):
        gr.layer = layers[index]
        gr.save(update_fields=['layer'])
        return layers[index]
    if required:
        svc.err(f'The stock layer of {gr.reference} cannot be identified, so cost cannot be added to it.')
    return None


@transaction.atomic
def capitalise(gr, amount, on_date, user, source=None, narration=''):
    """
    Add `amount` (entity currency, may be negative) to the cost of a TANK load.
    Returns (added_to_stock, belongs_to_litres_already_gone).
    """
    layer = _layer(gr)
    bal = m.StockBalance.objects.select_for_update().filter(
        company_id=gr.company_id, tank_id=gr.tank_id, product_id=gr.line.product_id).first()
    still_here = min(layer.remaining_qty, gr.quantity, bal.quantity if bal else D0)
    if still_here <= 0 or gr.quantity <= 0:
        return D0, amount
    to_stock = amount if still_here == gr.quantity else q2(amount * still_here / gr.quantity)
    if bal.value + to_stock < 0:
        to_stock = -bal.value
    bal.value += to_stock
    bal.save()
    layer.unit_cost = max(q6(layer.unit_cost + to_stock / layer.remaining_qty), D0)
    layer.save(update_fields=['unit_cost'])
    m.StockMovement.objects.create(
        company=gr.company, reference=svc.next_reference(gr.company, 'MV', on_date), movement_type='COST_ADJ',
        movement_date=svc.as_date(on_date), tank=gr.tank, product=gr.line.product, quantity=D0, unit_cost=D0,
        total_cost=to_stock, balance_after=bal.quantity,
        source_type=source.__class__.__name__ if source is not None else 'GoodsReceipt',
        source_id=str(source.pk if source is not None else gr.pk),
        narration=(narration or f'Landed cost {gr.reference}')[:255],
        created_by=user if getattr(user, 'pk', None) else None)
    return to_stock, amount - to_stock


@transaction.atomic
def capitalise_price_difference(inv, po_line, difference, user):
    """
    The supplier invoiced a different price from the purchase order. The share of the difference that belongs to
    tank loads becomes part of their cost. Returns (to_stock, to_cost_of_goods_sold); the rest stays a variance.
    """
    receipts = list(m.GoodsReceipt.objects.filter(line=po_line, status='POSTED').select_related('line', 'company'))
    all_litres = _sum(g.quantity for g in receipts)
    tank_loads = [g for g in receipts if g.tank_id]
    tank_litres = _sum(g.quantity for g in tank_loads)
    if not difference or not all_litres or not tank_litres:
        return D0, D0
    share = difference if tank_litres == all_litres else q2(difference * tank_litres / all_litres)
    stock = used = running = D0
    for i, gr in enumerate(tank_loads):
        part = share - running if i == len(tank_loads) - 1 else q2(share * gr.quantity / tank_litres)
        running += part
        if not part or _layer(gr, required=False) is None:
            continue
        a, b = capitalise(gr, part, inv.invoice_date, user, source=inv,
                          narration=f'Price difference {inv.supplier_invoice_no} / {gr.reference}')
        stock, used = stock + a, used + b
        gr.price_adjustment += part
        gr.save(update_fields=['price_adjustment'])
    return stock, used


# =========================================================== adding costs to a load or an own-truck trip
def _create_and_submit(user, **fields):
    try:
        with transaction.atomic():
            exp = m.Expense.objects.create(status='DRAFT', created_by=user, **fields)
    except IntegrityError:
        svc.err('The same cost (same category, date, amount and receipt number / description) is already recorded. '
                'Give this one its own receipt number.')
    svc.submit_document(exp, user)             # posts at once unless an approval policy applies
    exp.refresh_from_db()
    return exp


@transaction.atomic
def add_load_cost(gr, user, *, category, amount, expense_date, tax_amount=D0, currency=None, supplier=None,
                  transporter=None, payee='', payment_method='CREDIT', bank_account=None, receipt_no='',
                  description=''):
    gr = m.GoodsReceipt.objects.select_for_update().get(pk=gr.pk)
    if gr.status != 'POSTED':
        svc.err(f'{gr.reference} is {gr.status}; costs cannot be added.')
    if amount <= 0 or tax_amount < 0:
        svc.err('Enter an amount above zero (VAT cannot be negative).')
    if category == 'OWN_TRUCK':
        return add_own_truck_charge(user, amount=amount, expense_date=expense_date, currency=currency,
                                    description=description, goods_receipt=gr)
    for party in (supplier, transporter, bank_account):
        if party is not None and party.company_id != gr.company_id:
            svc.err(f'{party} belongs to another legal entity.')
    if category == 'OFFLOADING':
        cat = _category(OFFLOAD_CATEGORY)
    else:
        cat = _category(svc.PO_COST_CATEGORY[category])
    if category == 'TRANSPORT':
        if m.TransportBooking.objects.filter(goods_receipt=gr).exclude(status='CANCELLED').exists():
            svc.err('This load has a transport booking. Post the transporter invoice instead; it adds the '
                    'transport cost to the load.')
        if m.Expense.objects.filter(goods_receipt=gr, internal_charge=True).exclude(status='REJECTED').exists():
            svc.err('This load already has an own-truck transport charge.')
    reg = gr.vehicle_reg or (gr.vehicle.registration_number if gr.vehicle_id else '')
    text = ' '.join(x for x in (cat.name, gr.reference, reg, description) if x)
    return _create_and_submit(
        user, company=gr.company, expense_date=expense_date, category=cat, description=text[:255],
        goods_receipt=gr, shipment=gr.shipment, supplier=supplier, transporter=transporter,
        payee=(payee or (transporter.name if transporter else supplier.name if supplier else ''))[:150],
        amount=q2(amount), tax_amount=q2(tax_amount), currency=currency, payment_method=payment_method,
        bank_account=bank_account if payment_method != 'CREDIT' else None, receipt_no=receipt_no)


@transaction.atomic
def add_own_truck_charge(user, *, amount, expense_date, currency=None, description='', goods_receipt=None,
                         shipment=None):
    """One charge per trip: on a load (inbound or direct) or on an outbound shipment carried by our own truck."""
    gr = goods_receipt
    if gr is not None and gr.shipment_id:
        shipment = gr.shipment
    if amount <= 0:
        svc.err('Enter a transport charge above zero.')
    if shipment is not None:
        if shipment.truck_ownership != 'OWNED' or not shipment.vehicle_id:
            svc.err(f'{shipment.reference} is not carried by one of our own trucks.')
        if shipment.status in ('CLOSED', 'CANCELLED'):
            svc.err(f'{shipment.reference} is {shipment.status}.')
        company, vehicle, trip = shipment.company, shipment.vehicle, shipment.reference
        existing = m.Expense.objects.filter(shipment=shipment, internal_charge=True)
    elif gr is not None:
        if not gr.vehicle_id:
            svc.err(f'{gr.reference} was not carried by one of our own trucks. Its number plate must match a truck '
                    'on the Vehicles page.')
        company, vehicle, trip = gr.company, gr.vehicle, gr.reference
        existing = m.Expense.objects.filter(goods_receipt=gr, internal_charge=True)
        if m.Expense.objects.filter(goods_receipt=gr, category__cost_component='TRANSPORT_HIRED') \
                .exclude(status='REJECTED').exists():
            svc.err('This load already has a hired transport cost.')
    else:
        svc.err('Choose the load or the shipment the charge belongs to.')
    if existing.exclude(status='REJECTED').exists():
        svc.err(f'{trip} already has an own-truck transport charge.')
    text = ' '.join(x for x in ('Own-truck charge', trip, vehicle.registration_number, description) if x)
    again = existing.count()
    if again:
        text = f'{text} ({again + 1})'
    return _create_and_submit(
        user, company=company, expense_date=expense_date, category=_category(OWN_CHARGE_CATEGORY),
        description=text[:255], goods_receipt=gr, shipment=shipment, vehicle=vehicle, truck_ownership='OWNED',
        payee=f'Own truck {vehicle.registration_number}'[:150], amount=q2(amount), currency=currency,
        payment_method='CREDIT', internal_charge=True)


def is_running_cost(category, logged_on_vehicle=False):
    return logged_on_vehicle or category.cost_component in RUNNING_COMPONENTS


def has_own_charge(sh, posted_only=False):
    if sh.truck_ownership != 'OWNED' or not sh.vehicle_id:
        return False
    qs = m.Expense.objects.filter(shipment=sh, internal_charge=True)
    return (qs.filter(status__in=POSTED) if posted_only else qs.exclude(status='REJECTED')).exists()


def excluded_expense_ids(sh, posted_only=True):
    """
    Running costs of our own truck on a shipment that is charged a transport fee. The shipment already carries the
    fee, so these are deducted in the truck account only.
    """
    if not has_own_charge(sh, posted_only):
        return set()
    items = list(m.Expense.objects.filter(shipment=sh, vehicle_id=sh.vehicle_id, internal_charge=False,
                                          goods_receipt__isnull=True).select_related('category'))
    logged = set(m.VehicleExpense.objects.filter(expense__in=items).values_list('expense_id', flat=True))
    return {e.id for e in items if is_running_cost(e.category, e.id in logged)}


# =========================================================== direct supply (supplier -> customer)
def check_direct_shipment(sh, litres_of=None):
    """Replaces the tank-stock check for a direct shipment: the purchase order must be able to supply it."""
    from . import tank_stock
    litres_of = litres_of or (lambda l: l.loaded_quantity if l.loaded_quantity > 0 else l.quantity)
    if not sh.purchase_order_id:
        svc.err('Direct supply needs the purchase order the supplier is loading against.')
    po = m.PurchaseOrder.objects.select_for_update().get(pk=sh.purchase_order_id)
    if po.company_id != sh.company_id:
        svc.err('The purchase order belongs to another legal entity.')
    if po.status not in ('APPROVED', 'PARTIALLY_RECEIVED'):
        svc.err(f'{po.reference} is {po.status}; only an approved order with litres still to collect can be used.')
    if sh.shipment_type == 'DEPOT_TRANSFER':
        svc.err('A depot transfer moves our own tank stock; it cannot be direct supply.')
    lines = list(sh.lines.select_related('product'))
    if any(l.tank_id for l in lines):
        svc.err('A direct shipment does not use our tanks: remove the source tank.')
    need, names = {}, {}
    for ln in lines:
        need[ln.product_id] = need.get(ln.product_id, D0) + litres_of(ln)
        names[ln.product_id] = ln.product.name
    tolerance = svc._tolerance(sh.company)
    for product_id, qty in need.items():
        po_lines = list(po.lines.filter(product_id=product_id))
        if not po_lines:
            svc.err(f'{po.reference} has no {names[product_id]} line.')
        open_litres = _sum(l.quantity * (1 + tolerance) - l.received_quantity for l in po_lines)
        others = m.ShipmentLine.objects.filter(
            shipment__supply_source='DIRECT', shipment__purchase_order=po, product_id=product_id,
            shipment__status__in=tank_stock.HOLDING, shipment__stock_issued=False)
        if sh.pk:
            others = others.exclude(shipment_id=sh.pk)
        held = _sum(tank_stock.litres_held(l, l.shipment.status) for l in others.select_related('shipment'))
        if qty > open_litres - held:
            svc.err(f'{po.reference} can still supply {q3(max(open_litres - held, D0))} L of {names[product_id]} '
                    f'(other direct shipments hold {q3(held)} L); this shipment needs {q3(qty)} L.')


@transaction.atomic
def dispatch_direct(sh, user, on_date):
    """The supplier's litres leave for the customer: Dr Stock in transit / Cr GRNI, plus the goods receipt."""
    if sh.stock_issued:
        svc.err('Stock already issued for this shipment.')
    check_direct_shipment(sh, litres_of=lambda l: l.loaded_quantity)
    po = m.PurchaseOrder.objects.select_for_update().get(pk=sh.purchase_order_id)
    lines = [l for l in sh.lines.select_related('product').order_by('id') if l.loaded_quantity > 0]
    qty = _sum(l.loaded_quantity for l in lines)
    if qty <= 0:
        svc.err('Nothing to dispatch: loaded quantity is zero.')
    if len({l.product_id for l in lines}) != 1:
        svc.err('A direct shipment carries one product.')
    tolerance = svc._tolerance(sh.company)
    po_line = next((l for l in po.lines.select_related('product').filter(product_id=lines[0].product_id).order_by('id')
                    if l.received_quantity + qty <= l.quantity * (1 + tolerance)), None)
    if not po_line:
        svc.err(f'No single line of {po.reference} has {qty} L left to supply.')
    unit_cost = q6(po_line.unit_price * po.exchange_rate)
    total = q2(qty * unit_cost)
    running = D0
    for i, ln in enumerate(lines):
        ln.unit_cost = unit_cost
        ln.cost_total = total - running if i == len(lines) - 1 else q2(ln.loaded_quantity * unit_cost)
        running += ln.cost_total
        ln.save()
    owned = sh.truck_ownership == 'OWNED'
    truck = sh.vehicle if owned else sh.hired_truck
    grn = m.GoodsReceipt.objects.create(
        company=sh.company, purchase_order=po, line=po_line, depot=None, tank=None, shipment=sh,
        vehicle=sh.vehicle if owned else None, hired_truck=None if owned else sh.hired_truck,
        vehicle_reg=(truck.registration_number if truck else '')[:30], receipt_date=on_date,
        observed_volume=qty, volume_basis='OBSERVED', quantity=qty, unit_cost=unit_cost, total_cost=total,
        status='POSTED', created_by=user)
    svc.post_journal(sh.company, on_date, f'Direct supply {grn.reference}: {po.reference} to {sh.reference}',
                     [{'account': svc.acct(sh.company, 'INVENTORY_IN_TRANSIT'), 'debit': total, 'shipment': sh},
                      {'account': svc.acct(sh.company, 'GRNI'), 'credit': total, 'shipment': sh}],
                     source=grn, user=user)
    po_line.received_quantity += qty
    po_line.save(update_fields=['received_quantity'])
    svc.update_po_receipt_status(po)
    if sh.sales_order_id:
        m.StockReservation.objects.filter(sales_order_id=sh.sales_order_id, status='ACTIVE') \
            .update(status='CONSUMED', shipment=sh)
    sh.stock_issued = True
    sh.save(update_fields=['stock_issued'])
    svc.audit(user, 'DIRECT_SUPPLY_RECEIPT', grn, {'qty': qty, 'shipment': sh.reference})


# =========================================================== transport booking for an inbound haul
@transaction.atomic
def link_booking_to_load(booking, gr, user):
    b = m.TransportBooking.objects.select_for_update().get(pk=booking.pk)
    if b.shipment_id:
        svc.err('This booking is for a shipment, not for an inbound load.')
    if b.status in ('INVOICED', 'SETTLED', 'CANCELLED'):
        svc.err(f'Booking {b.reference} is {b.status}.')
    if b.goods_receipt_id:
        svc.err('This booking is already linked to a load.')
    if gr.company_id != b.company_id:
        svc.err('The load belongs to another legal entity.')
    if gr.shipment_id:
        svc.err('That load went straight to the customer: book the truck against the shipment instead.')
    if b.purchase_order_id and gr.purchase_order_id != b.purchase_order_id:
        svc.err('That load is from a different purchase order.')
    if m.TransportBooking.objects.filter(goods_receipt=gr).exclude(status='CANCELLED').exists():
        svc.err(f'{gr.reference} already has a transport booking.')
    if m.Expense.objects.filter(goods_receipt=gr,
                                category__cost_component__in=('TRANSPORT_HIRED', 'TRANSPORT_OWNED')) \
            .exclude(status='REJECTED').exists():
        svc.err(f'{gr.reference} already has a transport cost, so linking would count transport twice.')
    b.goods_receipt = gr
    b.purchase_order = gr.purchase_order
    if b.status in ('APPROVED', 'IN_TRANSIT'):
        b.status = 'DELIVERED'
    b.save()
    svc.audit(user, 'LINK_BOOKING_LOAD', b, {'load': gr.reference})
    return b


# =========================================================== landed cost report
def load_row(gr, display):
    fc = gr.company.functional_currency_id
    po = gr.purchase_order
    warnings = []

    def safe(fn):
        try:
            return fn()
        except ValidationError as ex:
            msg = ' '.join(ex.messages)
            if msg not in warnings:
                warnings.append(msg)
            return None

    supplier_func = gr.total_cost + gr.price_adjustment
    original = q2(gr.quantity * gr.line.unit_price) if not gr.price_adjustment else None
    supplier = safe(lambda: _show(supplier_func, original, po.currency_id, display, fc, gr.receipt_date))

    if gr.tank_id:
        qs = m.Expense.objects.filter(goods_receipt=gr)
        excluded = set()
    else:
        qs = m.Expense.objects.filter(Q(shipment_id=gr.shipment_id) | Q(goods_receipt=gr))
        excluded = excluded_expense_ids(gr.shipment, posted_only=True)
    qs = qs.filter(haulier_booking__isnull=True)       # paid for a hired truck: already inside its hire charge
    items, costs, pending, internal = [], {k: D0 for k in BUCKET_KEYS}, D0, D0
    for e in qs.exclude(status='REJECTED').select_related('category', 'company').order_by('id'):
        if e.id in excluded:
            continue
        value = safe(lambda: _expense_value(e, display))
        bucket = BUCKETS.get(e.category.cost_component, 'other')
        posted = e.status in POSTED
        items.append({'id': e.id, 'reference': e.reference, 'date': e.expense_date, 'category': e.category.name,
                      'bucket': bucket, 'description': e.description, 'payee': e.payee, 'status': e.status,
                      'currency': e.currency_id, 'original_amount': e.amount, 'amount': value,
                      'internal': e.internal_charge})
        if value is None:
            continue
        if posted:
            costs[bucket] += value
            if e.internal_charge:
                internal += value
        else:
            pending += value

    extra = _sum(costs.values())
    landed = None if supplier is None or warnings else supplier + extra
    layer_left = gr.layer.remaining_qty if gr.tank_id and gr.layer_id else (None if gr.tank_id else D0)
    unsold_internal = q2(internal * layer_left / gr.quantity) if layer_left and gr.quantity else D0
    own, hired = gr.vehicle, gr.hired_truck
    return {
        'id': gr.id, 'reference': gr.reference, 'status': gr.status, 'date': gr.receipt_date,
        'company': gr.company_id, 'purchase_order': po.id, 'purchase_order_reference': po.reference,
        'supplier': po.supplier_id, 'supplier_name': po.supplier.name,
        'product': gr.line.product_id, 'product_name': gr.line.product.name,
        'truck': own.registration_number if own else hired.registration_number if hired else gr.vehicle_reg,
        'truck_type': 'OWNED' if own else 'HIRED' if hired else '',
        'vehicle': gr.vehicle_id, 'delivery_note': gr.delivery_note,
        'direct': not gr.tank_id, 'tank': gr.tank_id, 'tank_code': gr.tank.code if gr.tank_id else '',
        'shipment': gr.shipment_id, 'shipment_reference': gr.shipment.reference if gr.shipment_id else '',
        'litres': gr.quantity, 'litres_left': layer_left,
        'currency': display, 'supplier_cost': supplier, 'costs': costs, 'extra_cost': extra,
        'pending_cost': pending, 'landed_cost': landed,
        'supplier_per_litre': q6(supplier / gr.quantity) if supplier is not None and gr.quantity else None,
        'landed_per_litre': q6(landed / gr.quantity) if landed is not None and gr.quantity else None,
        'own_charge_in_unsold_stock': unsold_internal,
        'items': items, 'warnings': warnings,
    }


def loads_report(queryset, display):
    rows = [load_row(g, display) for g in queryset.select_related(
        'company', 'purchase_order__supplier', 'line__product', 'tank', 'shipment__vehicle', 'vehicle',
        'hired_truck', 'layer')[:500]]
    good = [r for r in rows if r['landed_cost'] is not None and r['status'] == 'POSTED']
    totals = {k: _sum(r[k] for r in good) for k in ('litres', 'supplier_cost', 'extra_cost', 'landed_cost',
                                                    'pending_cost', 'own_charge_in_unsold_stock')}
    totals['costs'] = {k: _sum(r['costs'][k] for r in good) for k in BUCKET_KEYS}
    totals['landed_per_litre'] = q6(totals['landed_cost'] / totals['litres']) if totals['litres'] else None
    totals['loads'] = len(good)
    warnings = sorted({w for r in rows for w in r['warnings']})
    return {'currency': display, 'rows': rows, 'totals': totals, 'warnings': warnings}


# =========================================================== own truck account
COLUMNS = ('charge', 'mileage', 'fuel', 'repairs', 'others')


def _cost_column(e, log_type):
    code = f'{e.category.code} {e.category.name}'.upper()
    if log_type in ('REPAIR', 'TYRES') or any(w in code for w in ('REPAIR', 'MAINT', 'TYRE', 'TIRE', 'SERVICE')):
        return 'repairs'
    if log_type == 'FUEL' or e.category.cost_component == 'FUEL':
        return 'fuel'
    if log_type == 'ALLOWANCE' or e.category.cost_component == 'DRIVER' or 'MILEAGE' in code:
        return 'mileage'
    return 'others'


def _blank():
    return {k: D0 for k in COLUMNS}


def _finish(row):
    row['costs'] = _sum(row[k] for k in COLUMNS if k != 'charge')
    row['net'] = row['charge'] - row['costs']
    return row


def vehicle_account(vehicle, display, date_from=None, date_to=None):
    """Per trip:  net = transport charge - mileage - fuel - repairs - others."""
    trips, load_key, warnings = {}, {}, []
    for g in m.GoodsReceipt.objects.filter(vehicle=vehicle, shipment__isnull=True, status='POSTED') \
            .select_related('purchase_order__supplier', 'tank__depot', 'line__product').order_by('receipt_date', 'id'):
        note = g.delivery_note.strip().upper()
        key = ('L', note, g.receipt_date) if note else ('L', g.id)       # one truck, several tanks = one trip
        load_key[g.id] = key
        if key in trips:
            trips[key]['litres'] += g.quantity
            trips[key]['reference'] += f', {g.reference}'
        else:
            trips[key] = {'kind': 'INBOUND', 'date': g.receipt_date, 'reference': g.reference, 'load': g.id,
                          'shipment': None, 'route': f'{g.purchase_order.supplier.name} to {g.tank.depot.name}',
                          'product': g.line.product.name, 'litres': g.quantity, 'items': [], **_blank()}
    for s in m.Shipment.objects.filter(vehicle=vehicle, truck_ownership='OWNED') \
            .exclude(status__in=('DRAFT', 'AWAITING_APPROVAL', 'CANCELLED')) \
            .select_related('product', 'customer').order_by('id'):
        when = s.loading_date or (s.dispatched_at.date() if s.dispatched_at else s.created_at.date())
        trips[('S', s.id)] = {
            'kind': 'DIRECT' if s.supply_source == 'DIRECT' else 'DELIVERY', 'date': when, 'reference': s.reference,
            'load': None, 'shipment': s.id,
            'route': ' to '.join(x for x in (s.origin, s.destination) if x) or str(s.customer or ''),
            'product': s.product.name, 'litres': s.loading_quantity or s.quantity, 'items': [], **_blank()}

    expenses = list(m.Expense.objects.filter(vehicle=vehicle, company=vehicle.company).exclude(status='REJECTED')
                    .select_related('category', 'company', 'goods_receipt').order_by('expense_date', 'id'))
    logs = dict(m.VehicleExpense.objects.filter(expense__in=expenses).values_list('expense_id', 'expense_type'))
    general = {'items': [], **_blank()}
    pending, cargo = 0, D0

    def inside(day):
        return (not date_from or str(day) >= str(date_from)) and (not date_to or str(day) <= str(date_to))

    for e in expenses:
        if e.internal_charge:
            column = 'charge'
        elif e.goods_receipt_id:
            continue                                                     # cargo cost of a load
        elif is_running_cost(e.category, e.id in logs):
            column = _cost_column(e, logs.get(e.id))
        else:
            column = None                                                # cargo cost (customs, cess ...)
        key = None
        if e.trip_load_id:
            key = load_key.get(e.trip_load_id)
        if key is None and e.internal_charge and e.goods_receipt_id:
            key = load_key.get(e.goods_receipt_id)
        if key is None and e.shipment_id and ('S', e.shipment_id) in trips:
            key = ('S', e.shipment_id)
        target = trips[key] if key else general
        if not inside(target.get('date', e.expense_date) if key else e.expense_date):
            continue
        if e.status not in POSTED:
            pending += 1
            continue
        try:
            value = _expense_value(e, display)
        except ValidationError as ex:
            warnings.extend(x for x in ex.messages if x not in warnings)
            continue
        if column is None:
            cargo += value
            continue
        target[column] += value
        target['items'].append({'id': e.id, 'reference': e.reference, 'date': e.expense_date, 'column': column,
                                'category': e.category.name, 'description': e.description, 'amount': value,
                                'currency': e.currency_id, 'original_amount': e.amount})

    rows = [_finish(t) for t in trips.values() if inside(t['date'])]
    rows.sort(key=lambda r: (r['date'], r['reference']), reverse=True)
    _finish(general)
    totals = {k: _sum(r[k] for r in rows) + general[k] for k in (*COLUMNS, 'costs', 'net')}
    totals['trips'] = len(rows)
    totals['litres'] = _sum(r['litres'] for r in rows)
    return {'vehicle': {'id': vehicle.id, 'registration_number': vehicle.registration_number, 'make': vehicle.make,
                        'model': vehicle.model, 'status': vehicle.status, 'company': vehicle.company_id},
            'currency': display, 'trips': rows, 'general': general, 'totals': totals,
            'pending_expenses': pending, 'cargo_costs_not_counted': cargo, 'warnings': warnings}


# =========================================================== hired truck account
def transporter_account(transporter, display, date_from=None, date_to=None):
    """Per hired truck: trips, agreed charge, invoiced, paid, advances not yet offset, and what we still owe."""
    fc = transporter.company.functional_currency_id
    qs = m.TransportBooking.objects.filter(transporter=transporter).exclude(status__in=('DRAFT', 'CANCELLED')) \
        .select_related('truck', 'shipment', 'goods_receipt', 'purchase_order').order_by('-booking_date', '-id')
    if date_from:
        qs = qs.filter(booking_date__gte=date_from)
    if date_to:
        qs = qs.filter(booking_date__lte=date_to)
    keys = ('charge', 'invoiced', 'paid', 'credited', 'unapplied_advance', 'unapplied_deduction', 'balance',
            'not_invoiced')
    trucks, warnings = {}, []
    for b in qs:
        def show(amount, rate, ccy, day):
            return _show(q2(amount * (rate or 1)), amount, ccy, display, fc, day)
        try:
            row = {k: D0 for k in keys}
            row['charge'] = show(b.total_charge, b.exchange_rate, b.currency_id, b.booking_date)
            invoices = list(m.TransporterInvoice.objects.filter(booking=b, status__in=('POSTED', 'PART_PAID', 'PAID')))
            for i in invoices:
                row['invoiced'] += show(i.total, i.exchange_rate, i.currency_id, i.invoice_date)
                row['paid'] += show(i.amount_paid, i.exchange_rate, i.currency_id, i.invoice_date)
                row['credited'] += show(i.amount_credited, i.exchange_rate, i.currency_id, i.invoice_date)
            for p in m.Payment.objects.filter(booking=b, status='POSTED', purpose='ADVANCE'):
                if p.unallocated_amount > 0:
                    row['unapplied_advance'] += show(p.unallocated_amount, p.exchange_rate, p.currency_id,
                                                     p.payment_date)
            for e in m.Expense.objects.filter(haulier_booking=b, status='PAID', deducted_amount=0):
                row['unapplied_deduction'] += show(e.amount, e.exchange_rate, e.currency_id, e.expense_date)
            row['balance'] = row['invoiced'] - row['paid'] - row['credited'] - row['unapplied_advance'] \
                - row['unapplied_deduction']
            row['not_invoiced'] = D0 if invoices else row['charge']
        except ValidationError as ex:
            warnings.extend(x for x in ex.messages if x not in warnings)
            continue
        truck = trucks.setdefault(b.truck_id, {
            'truck': b.truck_id, 'registration_number': b.truck.registration_number,
            'trips': 0, 'litres': D0, 'bookings': [], **{k: D0 for k in keys}})
        truck['trips'] += 1
        truck['litres'] += b.quantity
        for k in keys:
            truck[k] += row[k]
        truck['bookings'].append({
            'id': b.id, 'reference': b.reference, 'date': b.booking_date, 'status': b.status,
            'origin': b.origin, 'destination': b.destination, 'litres': b.quantity,
            'shipment': b.shipment_id, 'shipment_reference': b.shipment.reference if b.shipment_id else '',
            'load': b.goods_receipt_id, 'load_reference': b.goods_receipt.reference if b.goods_receipt_id else '',
            'original_currency': b.currency_id, 'original_charge': b.total_charge,
            'invoice_numbers': ', '.join(i.invoice_no for i in invoices), **row})
    rows = sorted(trucks.values(), key=lambda t: t['registration_number'])
    totals = {k: _sum(t[k] for t in rows) for k in (*keys, 'litres')}
    totals['trips'] = sum(t['trips'] for t in rows)
    return {'transporter': {'id': transporter.id, 'name': transporter.name, 'company': transporter.company_id},
            'currency': display, 'trucks': rows, 'totals': totals, 'warnings': warnings}