"""
Shipment autopilot: everything about a trip that does not need a human decision is done by itself.

advance(shipment, user) runs the chain as far as it can and can be run again at any time (every step first checks
whether it is already done):

  1. ready          approved shipment -> awaiting loading
  2. load           planned litres loaded, shipment dispatched and in transit
  3. costs          the purchase order's customs / road-use / other costs become expenses and are posted
  4. invoices       sales, supplier and (hired truck) haulier invoices, from the planned litres
  5. delivery       the full loaded litres are recorded as delivered (AUTO_DELIVER)
  6. after delivery the sales invoice is set to the delivered litres; every invoice is posted (AUTO_POST)
  7. costed         cost sheet finalised: the trip is "Reconciliation pending" - everything is done except payment
  8. close          closed by itself once every invoice is paid

A step that cannot be done (an approval is needed, a credit limit is exceeded, a tank is short ...) never stops the
others and never undoes work: its reason is returned in `issues` and the step is tried again on the next run.
Nothing is paid here: payments stay in Payments.

Called from: shipment creation, the approval of a shipment, the confirmation of the final delivery, and the
"Run automation" button (POST /shipments/<id>/autopilot/).
"""
from decimal import Decimal
from types import SimpleNamespace

from django.core.exceptions import ValidationError
from django.db import transaction
from django.db.models import Sum

from . import models as m
from . import services as svc
from . import shipment_haulier as haulier

D0 = Decimal('0')

# The litres loaded are recorded as delivered, in full, as soon as the truck is dispatched. A delivery cannot be
# undone afterwards, so set this to False if the customer's receipt should be recorded by hand.
AUTO_DELIVER = True

# Which invoices are posted without a click once the delivery is confirmed.
#   sales    - the customer invoice: delivered litres x the sales order price
#   supplier - the supplier invoice, under our own reference AUTO-<shipment>
#   haulier  - the haulier invoice (the hire charge), under our own reference AUTO-<booking>
# A posted invoice cannot be edited, so set one to False to keep it a draft until the real invoice number is known.
AUTO_POST = {'sales': True, 'supplier': True, 'haulier': True}

# Post the sales invoice even when the customer is over the credit limit (the fuel is already delivered). Each case
# is written to the audit log as AUTO_CREDIT_OVERRIDE. Set to False to keep such an invoice as a draft.
AUTO_CREDIT_OVERRIDE = True

BEFORE_LOAD = ('APPROVED', 'AWAITING_LOADING', 'LOADING', 'LOADED')
PAID_OR_VOID = ('PAID', 'CANCELLED')
POSTED = ('POSTED', 'PART_PAID', 'PAID')


def _text(ex):
    if isinstance(ex, ValidationError):
        return ' '.join(ex.messages)
    detail = getattr(ex, 'detail', None)           # rest_framework ValidationError
    if detail is not None:
        flat = []

        def walk(x):
            if isinstance(x, dict):
                for v in x.values():
                    walk(v)
            elif isinstance(x, (list, tuple)):
                for v in x:
                    walk(v)
            else:
                flat.append(str(x))
        walk(detail)
        return ' '.join(flat)
    return str(ex)


def _loaded(sh):
    return sum((l.loaded_quantity for l in sh.lines.all()), D0)


def _delivered(sh):
    return m.ShipmentDelivery.objects.filter(shipment=sh, status='APPROVED') \
        .aggregate(s=Sum('delivered_quantity'))['s'] or D0


def _final_delivery(sh):
    return m.ShipmentDelivery.objects.filter(shipment=sh, status='APPROVED', is_final=True).exists()


# ------------------------------------------------------------------ 2. load and dispatch
def _load(sh, user):
    if sh.stock_issued or sh.status not in BEFORE_LOAD:
        return None
    svc.confirm_loading(sh, user)
    return 'Loaded and dispatched'


# ------------------------------------------------------------------ 5. delivery
def _deliver(sh, user):
    if not AUTO_DELIVER or not sh.stock_issued or sh.status not in ('DISPATCHED', 'IN_TRANSIT'):
        return None
    if m.ShipmentDelivery.objects.filter(shipment=sh).exists():
        return None                                                # somebody recorded a delivery: leave it to them
    qty = _loaded(sh)
    if qty <= 0:
        return None
    svc.record_delivery(sh, user, delivered_quantity=qty, delivery_date=svc.today(), is_final=True,
                        received_by='Automatic: full quantity')
    return f'Delivered {qty:,.0f} L'


# ------------------------------------------------------------------ 3. purchase order costs
def _post_costs(sh, user, issues):
    if sh.supply_source != 'DIRECT' or not sh.purchase_order_id or not sh.stock_issued:
        return None
    before = m.Expense.objects.filter(shipment=sh).count()
    svc.import_po_costs(sh, user)                                  # once each: it skips costs already made
    done = 0
    for e in m.Expense.objects.filter(shipment=sh, status='DRAFT', receipt_no__startswith='POC'):
        twin = m.Expense.objects.filter(shipment=sh, category=e.category, amount=e.amount, expense_date=e.expense_date) \
            .exclude(pk=e.pk).exclude(status='REJECTED').first()
        if twin:                                                   # the same cost, same amount, same day: never twice
            issues.append({'step': 'costs', 'message': f'{e.reference} has the same category, amount and date as '
                                                       f'{twin.reference}. It was not posted: delete it or post it yourself.'})
            continue
        try:
            with transaction.atomic():
                svc.submit_document(e, user)                       # approved at once unless a policy asks for approval
                e.refresh_from_db()
                if e.status == 'APPROVED':
                    svc.post_expense(e, user)
                    done += 1
        except Exception as ex:                                    # noqa: BLE001 - reported, never fatal
            issues.append({'step': 'costs', 'message': f'{e.reference}: {_text(ex)}'})
    made = m.Expense.objects.filter(shipment=sh).count() - before
    return f'{made} cost(s) created, {done} posted' if made or done else None


# ------------------------------------------------------------------ trip costs of a hired truck
_METHOD = {'CASH': 'CASH', 'PETTY': 'CASH', 'MPESA': 'MPESA', 'BANK': 'BANK'}


def _post_trip_costs(sh, user, issues):
    """
    The trip costs entered when the shipment was created are posted as paid from the account chosen there. Each one
    comes off the hire charge, so the haulier invoice is owed net of them: it can never be overpaid.
    """
    if sh.truck_ownership != 'HIRED' or not sh.stock_issued:
        return None
    plans = list(m.ShipmentTripCost.objects.filter(shipment=sh, expense__isnull=True)
                 .select_related('category', 'bank_account'))
    booking = _booking(sh)
    if not plans or not booking:
        return None
    ctx = {'request': SimpleNamespace(user=user)}
    done = 0
    for pc in plans:
        acct = pc.bank_account
        if not acct:
            issues.append({'step': 'trip costs', 'message': f'{pc.category.name}: no account to pay it from. Add it '
                                                            'on the Truck & Expenses tab.'})
            continue
        try:
            with transaction.atomic():
                haulier.add_haulier_cost(sh, user, {
                    'category': pc.category_id, 'expense_date': svc.today(), 'amount': pc.amount,
                    'currency': booking.currency_id, 'payment_method': _METHOD.get(acct.account_type, 'BANK'),
                    'bank_account': acct.id, 'plan': pc.id,
                    'description': pc.description or f'{pc.category.name} (trip cost)'}, ctx)
            done += 1
        except Exception as ex:                                    # noqa: BLE001 - reported, never fatal
            issues.append({'step': 'trip costs', 'message': f'{pc.category.name}: {_text(ex)}'})
    return f'{done} trip cost(s) posted' if done else None


# ------------------------------------------------------------------ 4. draft invoices
def _sales_invoice(sh, user):
    so = sh.sales_order
    if not so:
        return None
    line = m.SalesInvoiceLine.objects.filter(shipment=sh).select_related('invoice').first()
    if line:
        return None
    ol = m.SalesOrderLine.objects.filter(order=so, product=sh.product).first()
    price = ol.unit_price if ol and ol.unit_price else sh.selling_price
    inv = m.SalesInvoice.objects.create(
        company=sh.company, customer_id=sh.customer_id or so.customer_id, sales_order=so,
        invoice_date=svc.today(), currency_id=so.currency_id, status='DRAFT', created_by=user)
    m.SalesInvoiceLine.objects.create(
        invoice=inv, product=sh.product, quantity=_loaded(sh) or sh.quantity, unit_price=price,
        tax_code=ol.tax_code if ol else '', tax_rate=ol.tax_rate if ol else D0, order_line=ol, shipment=sh)
    inv.recalc()
    return f'Sales invoice {inv.reference}'


def _supplier_invoice(sh, user):
    po = sh.purchase_order
    if not po or sh.supply_source != 'DIRECT':
        return None                                                # fuel from our tank is invoiced on its goods receipt
    number = f'AUTO-{sh.reference}'
    if m.PurchaseInvoice.objects.filter(company=sh.company, supplier=po.supplier, supplier_invoice_no=number).exists():
        return None
    pl = po.lines.filter(product=sh.product).first()
    if not pl:
        svc.err(f'{po.reference} has no line for {sh.product.name}.')
    inv = m.PurchaseInvoice.objects.create(
        company=sh.company, supplier=po.supplier, purchase_order=po, supplier_invoice_no=number,
        invoice_date=svc.today(), currency_id=po.currency_id, status='DRAFT', created_by=user)
    m.PurchaseInvoiceLine.objects.create(
        invoice=inv, product=sh.product, quantity=_loaded(sh) or sh.quantity, unit_price=pl.unit_price,
        tax_code=pl.tax_code, tax_rate=pl.tax_rate, po_line=pl)
    inv.recalc()
    return f'Supplier invoice {inv.reference}'


def _booking(sh):
    return m.TransportBooking.objects.filter(shipment=sh).exclude(status='CANCELLED').order_by('-id').first()


def _haulier_invoice(sh, user):
    if sh.truck_ownership != 'HIRED':
        return None
    b = _booking(sh)
    if not b or m.TransporterInvoice.objects.filter(booking=b).exists():
        return None
    inv = m.TransporterInvoice.objects.create(
        company=sh.company, transporter=b.transporter, booking=b, invoice_no=f'AUTO-{b.reference}',
        invoice_date=svc.today(), currency_id=b.currency_id, subtotal=b.total_charge, tax_total=D0, status='DRAFT',
        created_by=user)
    inv.recalc()
    return f'Haulier invoice {inv.reference}'


# ------------------------------------------------------------------ 5. after the delivery
def _sales_after_delivery(sh, user):
    delivered = _delivered(sh)
    out = []
    for inv in m.SalesInvoice.objects.filter(lines__shipment=sh, status='DRAFT').distinct():
        already = m.SalesInvoiceLine.objects.filter(shipment=sh, invoice__status__in=POSTED) \
            .exclude(invoice=inv).aggregate(s=Sum('quantity'))['s'] or D0
        qty = delivered - already
        if qty <= 0:
            continue
        for ln in inv.lines.filter(shipment=sh):
            ln.quantity = qty
            ln.save()
        inv.recalc()
        if AUTO_POST['sales']:
            try:
                with transaction.atomic():
                    svc.post_sales_invoice(inv, user)
            except ValidationError as ex:
                # The fuel is already delivered under an approved sales order, so a credit limit can no longer
                # stop the sale; it must not stop the invoice either. The override is written to the audit log.
                if 'credit limit' not in _text(ex).lower() or not AUTO_CREDIT_OVERRIDE:
                    raise
                svc.audit(user, 'AUTO_CREDIT_OVERRIDE', inv, {'reason': _text(ex), 'shipment': sh.reference})
                svc.post_sales_invoice(inv, user, override_credit=True)
            out.append(f'Sales invoice {inv.reference} posted')
    return out


def _post_draft(model, flt, poster, user):
    out = []
    for inv in model.objects.filter(status='DRAFT', **flt):
        poster(inv, user)
        out.append(f'{inv.reference} posted')
    return out


# ------------------------------------------------------------------ 6. close
def _documents(sh):
    """The invoices this trip must have: (label, list) - the same set the trip journey looks at."""
    docs = []
    if sh.sales_order_id:
        docs.append(('Sales invoice', list(m.SalesInvoice.objects.filter(sales_order_id=sh.sales_order_id)
                                           .exclude(status='CANCELLED'))))
    if sh.purchase_order_id and sh.supply_source == 'DIRECT':
        docs.append(('Supplier invoice', list(m.PurchaseInvoice.objects.filter(purchase_order_id=sh.purchase_order_id)
                                              .exclude(status='CANCELLED'))))
    if sh.truck_ownership == 'HIRED':
        b = _booking(sh)
        docs.append(('Haulier invoice', list(m.TransporterInvoice.objects.filter(booking=b).exclude(status='CANCELLED'))
                     if b else []))
    return docs


def _close(sh, user):
    sh = m.Shipment.objects.get(pk=sh.pk)
    if sh.status == 'DELIVERED':
        for label, invs in _documents(sh):
            if not any(i.status in POSTED for i in invs):
                return f'waiting: {label} is not posted'
        if m.Expense.objects.filter(shipment=sh, status__in=('DRAFT', 'AWAITING_APPROVAL', 'APPROVED')).exists():
            return 'waiting: an expense on this shipment is not posted'
        last = m.ShipmentCostSheet.objects.filter(shipment=sh).order_by('-version').first()
        if not last or not last.is_final:
            svc.compute_cost_sheet(sh, user, finalize=True, notes='Finalised automatically')
        svc.update_shipment_status(sh, 'RECONCILIATION_PENDING', user, comments='Invoiced and costed (automatic)')
        sh = m.Shipment.objects.get(pk=sh.pk)
    if sh.status == 'RECONCILIATION_PENDING':
        for label, invs in _documents(sh):
            if not invs or any(i.status not in PAID_OR_VOID for i in invs):
                return f'waiting: {label} is not paid'
        if m.ShipmentTripCost.objects.filter(shipment=sh, expense__isnull=True).exists():
            return 'waiting: a planned trip cost is not paid'
        svc.update_shipment_status(sh, 'CLOSED', user, comments='Everything paid (automatic)')
        return 'Closed'
    return None


# ------------------------------------------------------------------ the whole chain
def advance(sh, user):
    """Run every step that can be done now. Returns {'status', 'did': [...], 'issues': [{'step', 'message'}]}."""
    did, issues = [], []
    sh = m.Shipment.objects.get(pk=sh.pk)
    if sh.status in ('DRAFT', 'AWAITING_APPROVAL', 'CANCELLED', 'CLOSED'):
        return {'status': sh.status, 'did': did, 'issues': issues}

    def step(name, fn):
        try:
            with transaction.atomic():
                r = fn()
            for x in (r if isinstance(r, list) else [r]):
                if x:
                    (did if not str(x).startswith('waiting') else issues_waiting).append(x)
        except Exception as ex:                                    # noqa: BLE001 - reported, never fatal
            issues.append({'step': name, 'message': _text(ex)})

    issues_waiting = []

    def fresh():
        return m.Shipment.objects.get(pk=sh.pk)

    step('ready', lambda: svc._make_ready(fresh(), user))
    step('load', lambda: _load(fresh(), user))
    if fresh().stock_issued:
        step('trip costs', lambda: _post_trip_costs(fresh(), user, issues))   # before the haulier invoice is posted
        step('costs', lambda: _post_costs(fresh(), user, issues))
        step('invoices', lambda: [_sales_invoice(fresh(), user), _supplier_invoice(fresh(), user),
                                  _haulier_invoice(fresh(), user)])
    if fresh().stock_issued:
        step('delivery', lambda: _deliver(fresh(), user))
    if _final_delivery(sh):
        step('sales invoice', lambda: _sales_after_delivery(fresh(), user))
        if AUTO_POST['supplier']:
            step('supplier invoice', lambda: _post_draft(
                m.PurchaseInvoice, {'purchase_order_id': sh.purchase_order_id, 'supplier_invoice_no': f'AUTO-{sh.reference}'},
                svc.post_purchase_invoice, user)
                if sh.purchase_order_id and sh.supply_source == 'DIRECT' else None)
        if AUTO_POST['haulier'] and sh.truck_ownership == 'HIRED':
            step('haulier invoice', lambda: _post_draft(
                m.TransporterInvoice, {'booking__shipment': sh, 'invoice_no__startswith': 'AUTO-'},
                svc.post_transporter_invoice, user))
        step('close', lambda: _close(fresh(), user))
    sh = fresh()
    waiting = [{'step': 'waiting', 'message': w.replace('waiting: ', '')} for w in issues_waiting]
    return {'status': sh.status, 'did': did, 'issues': issues, 'waiting': waiting}