"""
shipment_haulier.py  -  truck booking from the shipment page, and what we pay the haulier.  (next to haulier.py)

  * a booking made for a shipment puts its transporter and truck on the shipment (one live booking per shipment)
  * the statement:   hire charge (or the haulier's invoice)
                     - trip costs already taken out
                     - advances / payments made
                     = owed now
                     - trip costs recorded but not yet posted
                     = what we will pay the haulier
All figures are calculated here, never in the browser.
"""
from django.core.exceptions import ValidationError
from django.db import transaction
from django.utils import timezone

from . import haulier, landed
from . import models as m
from . import services as svc
from .models import D0, q2

err = svc.err

BEFORE_DISPATCH = ('DRAFT', 'AWAITING_APPROVAL', 'APPROVED', 'AWAITING_LOADING', 'LOADING', 'LOADED')
CAN_SWITCH_FROM_OWNED = ('DRAFT', 'AWAITING_APPROVAL', 'APPROVED', 'AWAITING_LOADING')
# trip advance money that is approved or already gone, so it will come out of the hire charge
ADVANCE_COUNTS = ('APPROVED', 'PAID', 'RECONCILIATION_PENDING', 'RECONCILED')


def live_booking(shipment):
    return (m.TransportBooking.objects.filter(shipment=shipment).exclude(status='CANCELLED')
            .select_related('transporter', 'truck', 'currency').order_by('-id').first())


# =========================================================== booking <-> shipment
def check_truck(transporter, truck):
    if truck.transporter_id != transporter.id:
        err(f'Truck {truck.registration_number} does not belong to {transporter.name}.')
    if truck.kind != 'TRUCK':
        err(f'{truck.registration_number} is a trailer, not a truck.')


def check_booking(shipment, transporter, truck, company=None, booking=None):
    """May this transporter and truck be booked on this shipment?"""
    if shipment.status in ('CLOSED', 'CANCELLED'):
        err(f'Shipment {shipment.reference} is {shipment.status}.')
    if transporter.company_id != shipment.company_id or (company and company.id != shipment.company_id):
        err('The shipment and the transporter must belong to the same legal entity.')
    others = m.TransportBooking.objects.filter(shipment=shipment).exclude(status='CANCELLED')
    if booking is not None:
        others = others.exclude(pk=booking.pk)
    if others.exists():
        err(f'{shipment.reference} already has booking {others.first().reference}. Edit or delete that one.')
    changes = (shipment.truck_ownership != 'HIRED' or shipment.transporter_id != transporter.id
               or shipment.hired_truck_id != truck.id)
    if not changes:
        return
    if shipment.status not in BEFORE_DISPATCH:
        err(f'{shipment.reference} has already left; its truck cannot be changed.')
    if shipment.truck_ownership == 'OWNED':
        if shipment.status not in CAN_SWITCH_FROM_OWNED:
            err(f'{shipment.reference} is already loading on our own truck.')
        if landed.has_own_charge(shipment):
            err(f'{shipment.reference} already carries an own-truck charge, so it cannot be moved to a hired truck.')


def sync_shipment(booking, user):
    """The shipment always shows the transporter and truck of its booking."""
    if not booking.shipment_id:
        return
    sh = m.Shipment.objects.select_for_update().get(pk=booking.shipment_id)
    if (sh.truck_ownership, sh.transporter_id, sh.hired_truck_id) == ('HIRED', booking.transporter_id, booking.truck_id):
        return
    m.Shipment.objects.filter(pk=sh.pk).update(
        truck_ownership='HIRED', transporter_id=booking.transporter_id, hired_truck_id=booking.truck_id,
        vehicle=None, trailer=None, driver=None, updated_at=timezone.now())
    svc.audit(user, 'SHIPMENT_TRUCK_FROM_BOOKING', sh, {'booking': booking.reference})


def check_shipment_matches_booking(sh):
    """Called when the shipment's truck is changed from the shipment edit form."""
    b = live_booking(sh)
    if b and (sh.truck_ownership, sh.transporter_id, sh.hired_truck_id) != ('HIRED', b.transporter_id, b.truck_id):
        err(f'Booking {b.reference} holds the truck of this shipment. Change it on the Truck & Expenses tab.')


# =========================================================== statement
def _driver(booking):
    truck = booking.truck
    name = booking.driver_name or truck.driver_name
    same = name.strip().lower() == truck.driver_name.strip().lower()
    return {'name': name, 'phone': truck.driver_phone if same else '',
            'licence': truck.driver_licence if same else ''}


def haulier_statement(shipment):
    booking = live_booking(shipment)
    if not booking:
        return {'booking': None}
    company_ccy = shipment.company.functional_currency_id
    ccy = booking.currency_id or company_ccy
    warnings, items = [], []

    def in_booking_ccy(amount, from_ccy, day):
        from_ccy = from_ccy or company_ccy
        if from_ccy == ccy:
            return q2(amount)
        try:
            return q2(svc.convert(amount, from_ccy, ccy, day))
        except ValidationError as ex:
            warnings.append(' '.join(ex.messages))
            return None

    def add(key, day, reference, category, description, amount, original, original_ccy, taken, status):
        if amount is None:
            return
        items.append({'key': key, 'date': day, 'reference': reference, 'category': category,
                      'description': description, 'amount': amount, 'original_amount': original,
                      'original_currency': original_ccy or company_ccy, 'taken_out': taken, 'status': status})

    # 1. costs recorded as expenses against this hire
    for e in (m.Expense.objects.filter(haulier_booking=booking).exclude(status='REJECTED')
              .select_related('category').order_by('expense_date', 'id')):
        add(f'e{e.id}', e.expense_date, e.reference, e.category.name, e.description,
            in_booking_ccy(e.amount, e.currency_id, e.expense_date), e.amount, e.currency_id,
            e.status == 'PAID', e.status)

    # 1b. trip costs planned when the shipment was created and not paid yet
    for pc in (m.ShipmentTripCost.objects.filter(shipment=shipment, expense__isnull=True)
               .select_related('category').order_by('id')):
        add(f'p{pc.id}', pc.created_at.date(), 'Planned', pc.category.name, pc.description or 'Planned trip cost',
            q2(pc.amount), pc.amount, ccy, False, 'PLANNED')

    # 2. trip advance money that has not become an expense yet
    advances = (m.TripAdvance.objects.filter(shipment=shipment, status__in=ADVANCE_COUNTS)
                .prefetch_related('lines__category'))
    for a in advances:
        day = a.paid_at.date() if a.paid_at else svc.today()
        for line in a.lines.all():
            if line.expense_id or line.category.cost_component == 'DRIVER':
                continue
            value = line.actual_amount if a.status in ('RECONCILIATION_PENDING', 'RECONCILED') else line.approved_amount
            if not value:
                continue
            add(f'a{line.id}', day, a.reference, line.category.name, line.description or 'Trip advance',
                in_booking_ccy(value, a.currency_id, day), value, a.currency_id, False, f'ADVANCE_{a.status}')

    taken = sum((i['amount'] for i in items if i['taken_out']), D0)
    pending = sum((i['amount'] for i in items if not i['taken_out']), D0)

    invoice = haulier.invoice_of(booking)
    if invoice:
        today = svc.today()
        basis = in_booking_ccy(invoice.total, invoice.currency_id, today) or D0
        owed_now = in_booking_ccy(invoice.outstanding, invoice.currency_id, today) or D0
        paid = in_booking_ccy(invoice.amount_paid, invoice.currency_id, today) or D0
        taken = basis - paid - owed_now                   # what has actually been credited on the invoice
    else:
        basis = booking.total_charge
        paid = D0
        for p in m.Payment.objects.filter(booking=booking, status='POSTED', purpose='ADVANCE'):
            paid += in_booking_ccy(p.amount, p.currency_id, p.payment_date) or D0
        owed_now = basis - taken - paid

    to_pay = owed_now - pending
    if to_pay < 0:
        warnings.append('The costs and payments are more than the hire charge. Check the amounts.')

    return {
        'booking': {
            'id': booking.id, 'reference': booking.reference, 'status': booking.status,
            'booking_date': booking.booking_date, 'expected_delivery': booking.expected_delivery,
            'transporter': booking.transporter.name, 'truck': booking.truck.registration_number,
            'origin': booking.origin, 'destination': booking.destination, 'quantity': booking.quantity,
            'rate_basis': booking.rate_basis, 'contracted_rate': booking.contracted_rate,
            'total_charge': booking.total_charge, 'driver': _driver(booking),
        },
        'currency': ccy,
        'invoice': {'reference': invoice.reference, 'number': invoice.invoice_no} if invoice else None,
        'hire_charge': basis, 'taken_out': taken, 'paid': paid, 'owed_now': owed_now,
        'pending': pending, 'to_pay': to_pay, 'items': items, 'warnings': sorted(set(warnings)),
    }


# =========================================================== add a cost that comes out of the hire
@transaction.atomic
def add_haulier_cost(shipment, user, data, context):
    """
    Record money we paid for the hired truck. It is submitted at once and, when no approval policy applies,
    posted, so it comes off the hire charge immediately. Any failure rolls the whole thing back.
    """
    from . import serializers as sz                        # imported here to avoid a circular import
    haulier.booking_for(shipment)
    fields = ('category', 'expense_date', 'amount', 'currency', 'payment_method', 'bank_account', 'receipt_no',
              'description')   # (an optional `plan` id names the planned cost this payment settles)
    body = {k: data.get(k) for k in fields if data.get(k) not in (None, '')}
    body.update(company=shipment.company_id, shipment=shipment.id, from_hire=True)
    ser = sz.ExpenseSerializer(data=body, context=context)
    ser.is_valid(raise_exception=True)
    account = ser.validated_data.get('bank_account')
    if account and account.company_id != shipment.company_id:
        err('That account belongs to another legal entity.')
    if not ser.validated_data.get('amount') or ser.validated_data['amount'] <= 0:
        err('Enter an amount above zero.')
    exp = ser.save(created_by=user)
    svc.audit(user, 'CREATE', exp)
    _settle_plan(shipment, exp, data.get('plan'))
    svc.submit_document(exp, user)
    exp.refresh_from_db()
    if exp.status == 'APPROVED':
        exp = svc.post_expense(exp, user)
    return exp


def _settle_plan(shipment, exp, plan_id=None):
    """The cost being paid replaces its planned line (the one named, else the oldest of the same category),
    so the same money is never counted as planned and as paid."""
    plans = m.ShipmentTripCost.objects.select_for_update().filter(shipment=shipment, expense__isnull=True)
    line = (plans.filter(pk=plan_id).first() if plan_id else None) or plans.filter(category_id=exp.category_id).order_by('id').first()
    if line:
        line.expense = exp
        line.save(update_fields=['expense'])


@transaction.atomic
def cancel_booking(booking, user):
    """Cancel a wrong booking so another truck can be booked. Refused once money or movement depends on it."""
    booking = m.TransportBooking.objects.select_for_update().get(pk=booking.pk)
    if booking.status not in ('DRAFT', 'APPROVED'):
        err(f'Booking {booking.reference} is {booking.status} and cannot be cancelled.')
    if booking.shipment_id and booking.shipment.status not in BEFORE_DISPATCH + ('CANCELLED',):
        err('The truck has already left; this booking cannot be cancelled.')
    if booking.goods_receipt_id:
        err('A received load is linked to this booking.')
    if m.Expense.objects.filter(haulier_booking=booking).exclude(status='REJECTED').exists():
        err('Costs are already being taken out of this hire charge.')
    if m.Payment.objects.filter(booking=booking).exclude(status__in=('REVERSED', 'REJECTED', 'CANCELLED')).exists():
        err('There is a payment or advance on this booking.')
    if m.TransporterInvoice.objects.filter(booking=booking).exclude(status='CANCELLED').exists():
        err('The haulier has already invoiced this booking.')
    booking.status = 'CANCELLED'
    booking.save(update_fields=['status'])
    svc.audit(user, 'CANCEL_BOOKING', booking)
    return booking


# =========================================================== the ready-made trip costs
# (code, name, cost component) - never DRIVER: costs of that kind are refused on a hired truck
STANDARD_COSTS = (
    ('TRIP_FUEL', 'Trip fuel', 'FUEL'),
    ('TRIP_MILEAGE', 'Mileage', 'OTHER'),
    ('TRIP_REPAIR', 'Vehicle maintenance & repair', 'OTHER'),
    ('TRIP_OTHER', 'Other costs', 'OTHER'),
)


def trip_cost_categories():
    """The four standard categories (created on first use) followed by every other one that may come off a hire."""
    standard = [m.ExpenseCategory.objects.get_or_create(
        code=code, defaults={'name': name, 'group': 'TRANSPORT', 'cost_component': component})[0]
        for code, name, component in STANDARD_COSTS]
    others = (m.ExpenseCategory.objects.filter(is_active=True)
              .exclude(pk__in=[c.pk for c in standard])
              .exclude(cost_component__in=('DRIVER', 'TRANSPORT_HIRED', 'TRANSPORT_OWNED'))
              .order_by('name'))
    return {'standard': [{'id': c.id, 'name': c.name} for c in standard],
            'others': [{'id': c.id, 'name': c.name} for c in others]}


@transaction.atomic
def add_haulier_costs(shipment, user, data, context):
    """Several costs paid the same way, saved together: all of them or none."""
    items = data.get('items')
    if not isinstance(items, list) or not items or not all(isinstance(i, dict) for i in items):
        err('Enter at least one cost.')
    shared = {k: data.get(k) for k in ('expense_date', 'currency', 'payment_method', 'bank_account')}
    return [add_haulier_cost(shipment, user, {**shared, **item}, context) for item in items]


# =========================================================== hire charge and trip costs entered with the shipment
def check_hire_plan(hire_charge, trip_costs):
    """Shape and amounts only (no database writes). Raises a ValidationError message."""
    if hire_charge is None or hire_charge <= 0:
        err('Enter the hire charge agreed with the transporter.')
    total = D0
    for c in trip_costs or []:
        if not c.get('category'):
            err('Choose a category for every trip cost.')
        if q2(c.get('amount') or 0) <= 0:
            err('Enter an amount above zero for every trip cost.')
        total += q2(c['amount'])
    if total > hire_charge:
        err(f'The trip costs ({total:,.2f}) are more than the hire charge ({hire_charge:,.2f}).')


@transaction.atomic
def plan_hire(shipment, user, hire_charge, currency, trip_costs, account=None):
    """
    A shipment created on a hired truck: make its transport booking (per trip, at the hire charge) and approve it
    when no approval policy applies, then keep the trip costs as a plan that comes off the hire charge.
    Nothing is paid here: paying stays in Payments.
    """
    if shipment.truck_ownership != 'HIRED' or not shipment.hired_truck_id or not shipment.transporter_id:
        err('Choose the hired truck before entering the hire charge.')
    check_hire_plan(hire_charge, trip_costs)
    if trip_costs and not account:
        err('Choose the account the trip costs are paid from.')
    truck, transporter = shipment.hired_truck, shipment.transporter
    check_truck(transporter, truck)
    check_booking(shipment, transporter, truck)
    booking = m.TransportBooking.objects.create(
        company=shipment.company, shipment=shipment, transporter=transporter, truck=truck,
        driver_name=truck.driver_name or '', product=shipment.product, quantity=shipment.quantity,
        booking_date=svc.today(), origin=shipment.origin, destination=shipment.destination,
        rate_basis='PER_TRIP', contracted_rate=hire_charge,
        currency_id=currency or shipment.currency_id or None, created_by=user,
        expected_delivery=shipment.expected_delivery.date() if shipment.expected_delivery else None)
    svc.prepare_booking(booking)
    m.TransportBooking.objects.filter(pk=booking.pk).update(total_charge=booking.total_charge)
    if account:
        if account.company_id != shipment.company_id or not account.is_active:
            err('Choose an active account of this legal entity to pay the trip costs from.')
        if account.currency_id != booking.currency_id:
            err(f'The trip costs are paid in {booking.currency_id} (the hire currency), but {account.name} is an '
                f'{account.currency_id} account. Choose a {booking.currency_id} account.')
    svc.audit(user, 'CREATE', booking)
    svc.submit_document(booking, user)
    for c in trip_costs or []:
        cat = m.ExpenseCategory.objects.get(pk=c['category'])
        if cat.cost_component == 'DRIVER':
            err(haulier.NO_DRIVER)
        m.ShipmentTripCost.objects.create(shipment=shipment, category=cat, amount=q2(c['amount']), bank_account=account,
                                          description=(c.get('description') or '')[:160], created_by=user)
    return booking