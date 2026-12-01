"""
shipment_extras.py  -  shipment features and money controls (sits next to services.py / views.py in `api`).

  * registers the TripAdvance approval workflow into services.APPROVAL_FLOW / APPROVAL_HOOKS
  * trip advance actions: adjust approved amounts, pay, submit reconciliation, approve / reject reconciliation
  * shipment expenses post automatically (on reconciliation approval, on expense approval, and when the cost
    sheet is recomputed or finalised)
  * money controls: wraps services.post_expense, services.compute_cost_sheet and services.shipment_financials
    (active because views.py imports this module)
  * figures_check() / print_figures(): recomputes a shipment's figures from the source records and compares them
  * shipment_compliance(): readiness checklist for the detail page (also returns the figure checks)

Accounting note
  Paying an advance only RECORDS the payment. It does not post a journal. The ledger entry is made once, when each
  trip expense is posted (credit to the paying account). Cash handed back therefore needs no entry, PROVIDED
  actual spend + cash returned = advance paid. This module now enforces that. Approving the reconciliation (by a
  second user) approves and posts the trip expenses in the same step.
  Do not also enter the advance as a separate Payment: that would take the money out of the books twice.
  A trip advance is in one currency (blank = the entity currency) and is paid from an account in that currency.
"""
from django.core.exceptions import ValidationError
from django.db import transaction
from django.db.models import Sum
from django.utils import timezone

from . import haulier
from . import landed
from . import services as svc
from .models import (D0, AccountMapping, Expense, GoodsReceipt, JournalLine, SalesInvoiceLine, Shipment, ShipmentCostAllocation,
                     ShipmentCostSheet, ShipmentDelivery, StockMovement, TransportBooking, TripAdvance,
                     TripAdvanceLine, q2, q3, q6)

err = svc.err

POSTED_EXPENSE = ('POSTED', 'PAID')
OPEN_EXPENSE = ('DRAFT', 'AWAITING_APPROVAL', 'APPROVED')
POSTED_INVOICE = ('POSTED', 'PART_PAID', 'PAID')


def _sum(values):
    return sum(values, D0)


def _check_category(company, category):
    """A trip cost must be able to reach the cost sheet and the ledger BEFORE any money is paid or booked."""
    if category.cost_component == 'NONE':
        err(f'Expense category "{category.name}" has cost component NONE, so it would be left out of the shipment '
            'cost sheet. Set its cost component first.')
    keys = (f'EXP_{category.code}', f'EXP_{category.group}')
    if not AccountMapping.objects.filter(company=company, key__in=keys).exists():
        err(f'No accounting code for category "{category.name}". Map {keys[0]} or {keys[1]}.')


def _advance_currency(adv):
    return adv.currency_id or adv.company.functional_currency_id


def _check_paying_account(company, bank_account, currency):
    if bank_account is None:
        err('Select the cash, M-Pesa or bank account the advance is paid from.')
    if bank_account.company_id != company.id:
        err('The paying account belongs to another legal entity.')
    if bank_account.currency_id != currency:
        err(f'This trip advance is in {currency}: pay it from a {currency} account '
            f'(the selected account is {bank_account.currency_id}).')


def _check_balances(adv, lines, returned):
    """actual spend + cash returned must equal the advance paid, to the cent."""
    actual = _sum(l.actual_amount for l in lines)
    if actual > adv.paid_amount:
        err(f'Actual spend {actual} is more than the {adv.paid_amount} advanced. Record up to the advance here and '
            'handle the extra amount with a second trip advance.')
    expected = adv.paid_amount - actual
    if returned != expected:
        err(f'Advance {adv.paid_amount} - actual spend {actual} = {expected} to be returned, '
            f'but the returned amount is {returned}.')
    seen = set()
    for l in lines:
        if l.actual_amount <= 0:
            continue
        key = (l.category_id, l.actual_amount, l.receipt_no or l.description or '')
        if key in seen:
            err('Two lines have the same category, amount and receipt number / description. '
                'Give each its own receipt number.')
        seen.add(key)


# =========================================================== approval workflow registration
# (from_status, pending_status, approved_status, rejected_status)  - a rejected advance goes back to DRAFT
svc.APPROVAL_FLOW['TripAdvance'] = ('DRAFT', 'AWAITING_APPROVAL', 'APPROVED', 'DRAFT')


def _approve_trip_advance(adv, user):
    """Runs when the approval is granted. Unless the approver adjusted the amounts, approve what was requested."""
    lines = list(adv.lines.all())
    untouched = not any(l.approved_amount for l in lines)
    for l in lines:
        if untouched or l.approved_amount > l.requested_amount:     # never approve more than requested
            l.approved_amount = l.requested_amount
            l.save(update_fields=['approved_amount'])


svc.APPROVAL_HOOKS['TripAdvance'] = _approve_trip_advance


# =========================================================== trip advance actions
@transaction.atomic
def adjust_approved_amounts(adv, user, items):
    """Approver may reduce amounts while the advance is awaiting approval. items: [{id, approved_amount}]."""
    adv = TripAdvance.objects.select_for_update().get(pk=adv.pk)
    if adv.status != 'AWAITING_APPROVAL':
        err('Approved amounts can only be adjusted while the advance is awaiting approval.')
    by_id = {l.id: l for l in adv.lines.all()}
    if not any(l.approved_amount for l in by_id.values()):
        for l in by_id.values():                    # lines the approver does not change stay at the requested amount
            l.approved_amount = l.requested_amount
            l.save(update_fields=['approved_amount'])
    for it in items:
        line = by_id.get(it['id'])
        if not line:
            err(f'Line {it["id"]} does not belong to this advance.')
        amount = q2(it['approved_amount'])
        if amount < 0 or amount > line.requested_amount:
            err(f'Approved amount for {line.category.name} must be between 0 and the requested {line.requested_amount}.')
        line.approved_amount = amount
        line.save(update_fields=['approved_amount'])
    if not any(l.approved_amount for l in by_id.values()):
        err('The approved total cannot be zero. Reject the request instead.')
    svc.audit(user, 'TRIP_ADVANCE_ADJUST', adv, {'approved_total': adv.approved_total})
    return adv


@transaction.atomic
def pay_trip_advance(adv, user, *, payment_method, bank_account=None, payment_reference='', recipient=None,
                     recipient_name='', recipient_phone=''):
    adv = TripAdvance.objects.select_for_update().get(pk=adv.pk)
    if adv.status != 'APPROVED':
        err('Only an approved trip advance can be paid.')
    total = adv.approved_total
    if total <= 0:
        err('The approved total is zero; there is nothing to pay.')
    if payment_method in ('MPESA', 'BANK') and not payment_reference:
        err('Enter the M-Pesa / bank payment reference.')
    currency = _advance_currency(adv)
    _check_paying_account(adv.company, bank_account, currency)
    svc.get_rate(currency, adv.company.functional_currency_id, svc.today())      # fail now, not at reconciliation
    adv.currency_id = currency
    hired = adv.shipment.truck_ownership == 'HIRED'     # we pay for the haulier; it comes out of the hire charge
    if hired:
        haulier.booking_for(adv.shipment)
        if payment_method not in ('CASH', 'MPESA', 'BANK'):
            err('Select how the money is paid: cash, M-Pesa or bank.')
    for line in adv.lines.select_related('category'):
        if line.approved_amount > 0:
            if not hired:
                _check_category(adv.company, line.category)
            elif line.category.cost_component == 'DRIVER':
                err(haulier.NO_DRIVER)
    adv.payment_method = payment_method
    adv.bank_account = bank_account
    adv.payment_reference = payment_reference
    if recipient is not None:
        adv.recipient = recipient
    if recipient_name:
        adv.recipient_name = recipient_name
    if recipient_phone:
        adv.recipient_phone = recipient_phone
    if not adv.recipient_name:
        err('Enter the name of the person receiving the advance.')
    adv.paid_amount, adv.paid_at, adv.paid_by, adv.status = total, timezone.now(), user, 'PAID'
    adv.save()
    svc.audit(user, 'TRIP_ADVANCE_PAID', adv, {'amount': total, 'method': payment_method, 'reference': payment_reference})
    return adv


@transaction.atomic
def submit_reconciliation(adv, user, lines, returned_amount=0, return_reference='', notes=''):
    """The driver / responsible employee submits actual spend. lines: [{id, actual_amount, receipt_no?, legal_basis?, issuing_authority?}]."""
    adv = TripAdvance.objects.select_for_update().get(pk=adv.pk)
    if adv.status not in ('PAID', 'RECONCILIATION_PENDING'):
        err('Expenses can only be reconciled for an advance that has been paid.')
    by_id = {l.id: l for l in adv.lines.all()}
    ids = [it['id'] for it in lines]
    if sorted(ids) != sorted(by_id):
        err('Give an actual amount for every line of the advance, once each (enter 0 if nothing was spent).')
    for it in lines:
        line = by_id.get(it['id'])
        if not line:
            err(f'Line {it["id"]} does not belong to this advance.')
        actual = q2(it['actual_amount'])
        if actual < 0:
            err('Actual amounts cannot be negative.')
        line.actual_amount = actual
        for f in ('receipt_no', 'legal_basis', 'issuing_authority'):
            if f in it and it[f] is not None:
                setattr(line, f, it[f])
        line.save()
    returned = q2(returned_amount)
    if returned < 0 or returned > adv.paid_amount:
        err('The returned amount must be between 0 and the advance that was paid.')
    _check_balances(adv, list(by_id.values()), returned)           # an error here rolls everything back
    adv.returned_amount, adv.return_reference, adv.reconciliation_notes = returned, return_reference, notes[:255]
    adv.status, adv.reconciled_by, adv.reconciled_at = 'RECONCILIATION_PENDING', user, timezone.now()
    adv.save()
    svc.audit(user, 'TRIP_ADVANCE_RECONCILE_SUBMIT', adv, {'actual': adv.actual_total, 'returned': returned})
    return adv


@transaction.atomic
def approve_reconciliation(adv, user):
    """A DIFFERENT user approves. Creates one Expense per line with actual spend and posts it immediately."""
    adv = TripAdvance.objects.select_for_update().get(pk=adv.pk)
    if adv.status != 'RECONCILIATION_PENDING':
        err('This advance is not awaiting reconciliation approval.')
    if adv.reconciled_by_id == user.id:
        err('Segregation of duties: someone other than the person who submitted the reconciliation must approve it.')
    if adv.company_id not in user.allowed_company_ids():
        err('You are not authorised for this legal entity.')
    _check_paying_account(adv.company, adv.bank_account, _advance_currency(adv))
    lines = list(adv.lines.select_related('category'))
    _check_balances(adv, lines, adv.returned_amount)
    hired = adv.shipment.truck_ownership == 'HIRED'
    for line in lines:
        if line.actual_amount > 0:
            if not hired:
                _check_category(adv.company, line.category)
            elif line.category.cost_component == 'DRIVER':
                err(haulier.NO_DRIVER)
    paid_on = timezone.localtime(adv.paid_at).date() if adv.paid_at else svc.today()   # the day the money left
    sh = adv.shipment
    owned = sh.truck_ownership == 'OWNED'
    booking = haulier.booking_for(sh) if hired and any(l.actual_amount > 0 for l in lines) else None
    for line in lines:
        if line.actual_amount <= 0 or line.expense_id:
            continue
        exp = Expense.objects.create(
            company=adv.company, expense_date=paid_on, category=line.category,
            currency_id=_advance_currency(adv),
            description=f'{adv.reference} - {line.description or line.category.name}'[:255],
            shipment=sh, vehicle=sh.vehicle if owned else None, payee=(adv.recipient_name or '')[:150],
            haulier_booking=booking,
            truck_ownership='OWNED' if owned else 'HIRED', amount=line.actual_amount,
            payment_method=adv.payment_method, bank_account=adv.bank_account, receipt_no=line.receipt_no,
            status='DRAFT', created_by=user)
        line.expense = exp
        line.save(update_fields=['expense'])
    adv.status = 'RECONCILED'
    adv.reconciliation_approved_by, adv.reconciliation_approved_at = user, timezone.now()
    adv.save()
    # post after the advance is saved as RECONCILED; any posting problem rolls the whole approval back
    for line in adv.lines.select_related('expense'):
        if line.expense and line.expense.status in ('DRAFT', 'APPROVED'):
            _approve_and_post(line.expense, user, f'reconciliation of {adv.reference} approved')
    svc.audit(user, 'TRIP_ADVANCE_RECONCILED', adv, {'actual': adv.actual_total, 'to_return': adv.balance_to_return})
    return adv


@transaction.atomic
def reject_reconciliation(adv, user, comment=''):
    adv = TripAdvance.objects.select_for_update().get(pk=adv.pk)
    if adv.status != 'RECONCILIATION_PENDING':
        err('This advance is not awaiting reconciliation approval.')
    if adv.reconciled_by_id == user.id:
        err('Segregation of duties: someone other than the person who submitted the reconciliation must decide.')
    adv.status = 'PAID'
    if comment:
        adv.reconciliation_notes = f'Rejected: {comment}'[:255]
    adv.save()
    svc.audit(user, 'TRIP_ADVANCE_RECONCILE_REJECTED', adv, {'comment': comment})
    return adv


# =========================================================== automatic posting of shipment expenses
def _post_now(exp, user):
    """Post one approved expense. If posting is impossible, say which expense and why."""
    try:
        svc.post_expense(exp, user)
    except ValidationError as exc:
        err(f'{exp.reference} could not be posted: {" ".join(exc.messages)}')


def _approve_and_post(exp, user, reason):
    if exp.status == 'DRAFT':
        exp.status = 'APPROVED'
        exp.save(update_fields=['status'])
        svc.audit(user, 'AUTO_APPROVED', exp, {'reason': reason})
    _post_now(exp, user)


def _post_when_approved(exp, user):
    """Runs when an expense is approved (on submit, or on the Approvals page)."""
    if exp.shipment_id or exp.goods_receipt_id or exp.trip_load_id or exp.internal_charge or exp.haulier_booking_id:
        _post_now(exp, user)


svc.APPROVAL_HOOKS['Expense'] = _post_when_approved


@transaction.atomic
def auto_post_shipment_expenses(sh, user):
    """
    Post every unposted expense of a shipment that is allowed to be posted:
      * APPROVED expenses
      * trip expenses of a reconciled advance (a second user already approved them)
      * other drafts that no approval policy covers
    Expenses that an approval policy covers are NOT bypassed: they are returned, and post once approved.
    """
    waiting = []
    for exp in Expense.objects.filter(shipment=sh, status__in=OPEN_EXPENSE).select_related('category', 'company'):
        trip = TripAdvanceLine.objects.filter(expense=exp, advance__status='RECONCILED').exists()
        if exp.status == 'APPROVED' or (exp.status == 'DRAFT' and trip):
            _approve_and_post(exp, user, 'reconciled trip expense' if trip else 'approved shipment expense')
        elif exp.status == 'DRAFT' and not svc.has_pending_policy(exp.company, 'Expense', exp.total):
            svc.submit_document(exp, user)                      # auto-approves; the hook above posts it
        else:
            waiting.append(exp)
    return waiting


# =========================================================== money controls (wrap functions in services.py)
def _net(expense):
    """Expense amount without VAT in the entity currency: what the ledger expense and the cost sheet carry."""
    return q2(expense.amount * (expense.exchange_rate or 1))


def _delivered(sh):
    return ShipmentDelivery.objects.filter(shipment=sh, status='APPROVED') \
        .aggregate(s=Sum('delivered_quantity'))['s'] or D0


def _invoice_lines(sh):
    return list(SalesInvoiceLine.objects.filter(shipment=sh, invoice__status__in=POSTED_INVOICE)
                .select_related('invoice'))


def _guard_post_expense(original):
    @transaction.atomic
    def post_expense(exp, user, source_doc=None):
        if exp.shipment_id and not exp.haulier_booking_id and exp.category.cost_component == 'NONE':
            err(f'Category "{exp.category.name}" has cost component NONE: this shipment cost would be missing from '
                'the cost sheet. Set the cost component, then post.')
        line = TripAdvanceLine.objects.filter(expense=exp).select_related('advance').first()
        if line:
            adv = line.advance
            if exp.amount != line.actual_amount or exp.tax_amount != 0:
                err(f'{exp.reference} must stay at {line.actual_amount} with no added tax, '
                    f'as reconciled on {adv.reference}.')
            # an older advance may have no paying account recorded: then it may be chosen on the expense
            if exp.shipment_id != adv.shipment_id or exp.payment_method != adv.payment_method \
                    or (adv.bank_account_id and exp.bank_account_id != adv.bank_account_id):
                err(f'{exp.reference} must keep the shipment, payment method and paying account of {adv.reference}.')
        return original(exp, user, source_doc=source_doc)
    return post_expense


def _before_finalise(sh):
    pending = TripAdvance.objects.filter(shipment=sh).exclude(status__in=('RECONCILED', 'CANCELLED'))
    if pending.exists():
        err('Reconcile or cancel these trip advances first: ' + ', '.join(a.reference for a in pending))
    if sh.truck_ownership == 'HIRED':               # a haulier bill not yet posted would be missing from the profit
        unbilled = TransportBooking.objects.filter(shipment=sh, status__in=('APPROVED', 'IN_TRANSIT', 'DELIVERED'))
        if unbilled.exists():
            err('Post the transporter invoice first: ' + ', '.join(b.reference for b in unbilled)
                + ' has no posted invoice, so the transport cost would be missing from the final profit.')
    for l in TripAdvanceLine.objects.filter(advance__shipment=sh, advance__status='RECONCILED', actual_amount__gt=0) \
            .select_related('advance', 'expense'):
        if l.expense is None or l.expense.status == 'REJECTED':
            err(f'{l.advance.reference}: actual spend of {l.actual_amount} has no valid expense.')
    for e in Expense.objects.filter(shipment=sh, status__in=POSTED_EXPENSE, haulier_booking__isnull=True) \
            .select_related('category', 'company'):
        allocations = list(ShipmentCostAllocation.objects.filter(expense=e))
        if not allocations:
            err(f'{e.reference} is posted but not allocated to any shipment cost (category "{e.category.name}").')
        if all(a.company_id == e.company_id for a in allocations) and _sum(a.amount for a in allocations) != _net(e):
            err(f'{e.reference}: allocated amounts do not add up to {_net(e)}.')
    delivered = _delivered(sh)
    invoiced = _sum(l.quantity for l in _invoice_lines(sh))
    if delivered <= 0 or invoiced != delivered:
        err(f'Invoice all delivered litres first: delivered {delivered} L, on posted invoices linked to this '
            f'shipment {invoiced} L.')


def _guard_cost_sheet(original):
    @transaction.atomic
    def compute_cost_sheet(sh, user, *, finalize=False, reopen=False, notes=''):
        haulier.drop_replaced_po_estimates(sh, user)        # rolled back if the sheet cannot be changed
        waiting = auto_post_shipment_expenses(sh, user)
        if finalize:
            if waiting:
                err('Waiting for approval: ' + ', '.join(e.reference for e in waiting)
                    + '. Approve on the Approvals page (submit any still in draft); they post automatically.')
            _before_finalise(sh)
        sheet = original(sh, user, finalize=finalize, reopen=reopen, notes=notes)
        if finalize:                                                    # any mismatch rolls the new version back
            allocated = _sum(a.amount for a in ShipmentCostAllocation.objects.filter(
                shipment=sh, expense__status__in=POSTED_EXPENSE)
                .exclude(expense_id__in=landed.excluded_expense_ids(sh)))
            if (sheet.total_shipment_cost != sheet.purchase_cost + allocated
                    or sheet.cogs_pool + sheet.additional_expenses != sheet.total_shipment_cost
                    or sheet.gross_profit != sheet.revenue - sheet.cogs
                    or sheet.contribution != sheet.gross_profit - sheet.additional_expenses):
                err('The cost sheet figures do not agree with each other, so it was not finalised.')
        return sheet
    return compute_cost_sheet


def _correct_money_statement(original):
    def shipment_financials(sh):
        """
        Same statement as services.py with two corrections:
          * the fuel line shows the litres and unit cost that really produce its amount
          * expenses are shown without VAT, matching the ledger expense and the cost sheet
        """
        d = original(sh)
        rate = d['exchange_rate']
        expenses = {f'EXPENSE {e.reference}': e for e in Expense.objects.filter(shipment=sh)}
        taken_out = {k for k, e in expenses.items() if e.haulier_booking_id}      # inside the hire charge already
        d['rows'] = d['rows'][:2] + [r for r in d['rows'][2:] if r['source'] not in taken_out
                                     and not (sh.truck_ownership == 'HIRED' and r['section'] == 'Trip expenses')]
        if taken_out:
            d['warnings'].append(f'{len(taken_out)} cost(s) paid for the hired truck are taken out of the hire charge, '
                                 'so they are not added again here.')
        for row in d['rows']:
            e = expenses.get(row['source'])
            if e:
                row['amount_functional'] = _net(e)
                row['amount'] = q2(_net(e) / rate) if rate else D0
        if sh.stock_issued:
            loaded = _sum(l.loaded_quantity for l in sh.lines.all())
            if loaded:
                basis = 'supplier cost' if sh.supply_source == 'DIRECT' else 'actual stock cost'
                d['rows'][1]['item'] = f'{loaded} L x {q6(d["fuel_cost"] / loaded)} ({basis})'
        extra = _sum(r['amount'] for r in d['rows'][2:])
        extra_f = _sum(r['amount_functional'] for r in d['rows'][2:])
        d['extra_costs'], d['extra_costs_functional'] = extra, extra_f
        d['total_cost'] = d['fuel_cost'] + extra
        d['total_cost_functional'] = d['fuel_cost_functional'] + extra_f
        d['profit'] = d['revenue'] - d['total_cost']
        d['profit_functional'] = d['revenue_functional'] - d['total_cost_functional']
        d['margin_pct'] = q3(d['profit_functional'] / d['revenue_functional'] * 100) if d['revenue_functional'] else D0
        qty = d['litres']
        d['cost_per_litre'] = q6(d['total_cost'] / qty) if qty else D0
        d['cost_per_litre_functional'] = q6(d['total_cost_functional'] / qty) if qty else D0
        if any(e.status in OPEN_EXPENSE for e in expenses.values()):
            d['warnings'].append('Includes expenses that are not posted yet')
        if ShipmentDelivery.objects.filter(shipment=sh, status='APPROVED', is_final=True).exists():
            short = d['litres'] - _delivered(sh)
            if short > 0:
                d['warnings'].append(f'Revenue here is on {d["litres"]} L ordered; {short} L were not delivered. '
                                     'Use the invoiced revenue on the cost sheet.')
        return d
    return shipment_financials


if not getattr(svc, '_money_controls_installed', False):
    svc.post_expense = _guard_post_expense(svc.post_expense)
    svc.compute_cost_sheet = _guard_cost_sheet(svc.compute_cost_sheet)
    svc.shipment_financials = _correct_money_statement(svc.shipment_financials)
    svc._money_controls_installed = True


# =========================================================== figure verification (read only)
def figures_check(sh):
    """Recompute from source records. Returns [{check, expected, actual, ok}]. Stages not reached are skipped."""
    out = []
    co = sh.company

    def add(check, expected, actual):
        out.append({'check': check, 'expected': expected, 'actual': actual, 'ok': expected == actual})

    def ledger(key, journal_ids, side):
        account = svc.acct(co, key)
        return _sum(getattr(j, side) for j in JournalLine.objects.filter(
            journal_id__in=journal_ids, account=account, shipment=sh))

    lines = list(sh.lines.all())
    loaded = _sum(l.loaded_quantity for l in lines)
    fuel = _sum(l.cost_total for l in lines)
    if sh.stock_issued:
        add('Allocated litres on lines = shipment quantity', sh.quantity, _sum(l.quantity for l in lines))
        add('Loaded litres on lines = shipment loaded', loaded, sh.loading_quantity)
        if sh.supply_source == 'DIRECT':
            receipts = list(GoodsReceipt.objects.filter(shipment=sh, status='POSTED'))
            add('Litres received from supplier = loaded', loaded, _sum(g.quantity for g in receipts))
            add('Supplier cost on receipt = fuel cost on lines', fuel, _sum(g.total_cost for g in receipts))
        else:
            issues = list(StockMovement.objects.filter(shipment=sh, movement_type='ISSUE'))
            add('Litres issued from stock = loaded', loaded, _sum(i.quantity for i in issues))
            add('Stock issue value = fuel cost on lines', fuel, _sum(i.total_cost for i in issues))

    deliveries = list(ShipmentDelivery.objects.filter(shipment=sh, status='APPROVED'))
    delivered = _sum(d.delivered_quantity for d in deliveries)
    if any(d.is_final for d in deliveries):
        add('Delivered + shortage = loaded', loaded, delivered + _sum(d.shortage_litres for d in deliveries))
        cogs, loss = _sum(d.cogs_value for d in deliveries), _sum(d.loss_value for d in deliveries)
        add('Delivery cost + transit loss = fuel cost', fuel, cogs + loss)
        ids = [d.journal_id for d in deliveries]
        add('Ledger: cost of goods sold', cogs, ledger('COGS', ids, 'debit'))
        if loss:
            add('Ledger: transit loss', loss, ledger('TRANSIT_LOSS', ids, 'debit'))

    for adv in TripAdvance.objects.filter(shipment=sh, status='RECONCILED'):
        items = list(adv.lines.select_related('expense'))
        add(f'{adv.reference}: actual + returned = paid', adv.paid_amount,
            _sum(l.actual_amount for l in items) + adv.returned_amount)
        add(f'{adv.reference}: expenses = actual spend', _sum(l.actual_amount for l in items),
            _sum(l.expense.amount for l in items if l.expense and l.expense.status != 'REJECTED'))

    for e in Expense.objects.filter(shipment=sh, status__in=POSTED_EXPENSE, haulier_booking__isnull=True):
        add(f'{e.reference}: allocated to shipment costs', _net(e),
            _sum(a.amount for a in ShipmentCostAllocation.objects.filter(expense=e)))
        add(f'{e.reference}: ledger expense entry', _net(e),
            _sum(j.debit for j in JournalLine.objects.filter(journal_id=e.journal_id, shipment=sh)))

    inv = _invoice_lines(sh)
    revenue = _sum(q2(l.line_total * l.invoice.exchange_rate) for l in inv)
    if inv:
        add('Invoiced litres = delivered litres', delivered, _sum(l.quantity for l in inv))
        add('Ledger: sales revenue', revenue,
            ledger('SALES_REVENUE', [l.invoice.journal_id for l in inv], 'credit'))

    sheet = ShipmentCostSheet.objects.filter(shipment=sh).order_by('-version').first()
    if sheet:
        allocated = _sum(a.amount for a in ShipmentCostAllocation.objects.filter(
            shipment=sh, expense__status__in=POSTED_EXPENSE)
            .exclude(expense_id__in=landed.excluded_expense_ids(sh)))
        if sh.stock_issued:
            add('Cost sheet: purchase cost', fuel, sheet.purchase_cost)
            add('Cost sheet: total cost', fuel + allocated, sheet.total_shipment_cost)
        add('Cost sheet: revenue (before any credit notes)', revenue, sheet.revenue)
        add('Cost sheet: gross profit', sheet.revenue - sheet.cogs, sheet.gross_profit)
        add('Cost sheet: contribution', sheet.gross_profit - sheet.additional_expenses, sheet.contribution)
    return out


def print_figures(reference):
    """python manage.py shell  ->  from api import shipment_extras as sx; sx.print_figures('DPK-SHP-2026-00057')"""
    sh = Shipment.objects.get(reference=reference)
    rows = figures_check(sh)
    for r in rows:
        print(f'{"PASS" if r["ok"] else "FAIL"}  {r["check"]}: expected {r["expected"]}, found {r["actual"]}')
    print(f'{sum(not r["ok"] for r in rows)} failed out of {len(rows)} checks')

    m = svc.shipment_financials(sh)
    print('\nMONEY STATEMENT')
    for k in ('revenue', 'fuel_cost', 'extra_costs', 'total_cost', 'profit', 'margin_pct', 'cost_per_litre'):
        print(f'  {k}: {m[k]}')
    sheet = ShipmentCostSheet.objects.filter(shipment=sh).order_by('-version').first()
    if sheet:
        print(f'COST SHEET v{sheet.version} (final: {sheet.is_final})')
        for k in ('purchase_cost', 'total_direct_expenses', 'total_shipment_cost', 'delivered_cost_per_litre', 'revenue',
                  'cogs', 'gross_profit', 'contribution', 'margin_pct', 'shortage_litres', 'shortage_value'):
            print(f'  {k}: {getattr(sheet, k)}')


# =========================================================== fleet / driver readiness (display only)
def shipment_compliance(sh):
    """
    Checklist shown on the shipment page. It mirrors services.check_dispatch_resources (which still
    enforces the rules when the shipment goes to LOADING / DISPATCHED) and adds the capacity check.
    """
    today = svc.today()
    checks, info = [], {'vehicle': None, 'driver': None, 'transporter': None, 'hired_truck': None}

    def add(key, label, ok, detail=''):
        checks.append({'key': key, 'label': label, 'ok': bool(ok), 'detail': detail})

    capacity = D0
    if sh.truck_ownership == 'OWNED':
        v, d = sh.vehicle, sh.driver
        add('vehicle_assigned', 'Vehicle assigned', v, '' if v else 'No vehicle selected')
        add('driver_assigned', 'Driver assigned', d, '' if d else 'No driver selected')
        if v:
            capacity = v.tank_capacity
            info['vehicle'] = {'id': v.id, 'registration_number': v.registration_number, 'truck_type': v.truck_type,
                               'make': v.make, 'model': v.model, 'tank_capacity': v.tank_capacity, 'status': v.status,
                               'insurance_expiry': v.insurance_expiry, 'inspection_expiry': v.inspection_expiry,
                               'odometer_km': v.odometer_km}
            add('vehicle_available', 'Vehicle available for trips', v.status not in ('MAINTENANCE', 'INACTIVE'),
                f'Status: {v.status}')
            add('insurance', 'Insurance valid', not v.insurance_expiry or v.insurance_expiry >= today,
                f'Expires {v.insurance_expiry}' if v.insurance_expiry else 'No expiry date recorded')
            add('inspection', 'Inspection valid', not v.inspection_expiry or v.inspection_expiry >= today,
                f'Expires {v.inspection_expiry}' if v.inspection_expiry else 'No expiry date recorded')
            busy = Shipment.objects.filter(status__in=svc.ACTIVE_SHIPMENT, vehicle=v).exclude(pk=sh.pk)
            add('vehicle_free', 'Vehicle not on another active shipment', not busy.exists(),
                ', '.join(busy.values_list('reference', flat=True)[:3]))
        if d:
            info['driver'] = {'id': d.id, 'full_name': d.full_name, 'phone': d.phone, 'licence_number': d.licence_number,
                              'licence_category': d.licence_category, 'licence_expiry': d.licence_expiry,
                              'employment_status': d.employment_status}
            add('driver_active', 'Driver is active', d.employment_status == 'ACTIVE', f'Status: {d.employment_status}')
            add('licence', 'Driving licence valid', not d.licence_expiry or d.licence_expiry >= today,
                f'Expires {d.licence_expiry}' if d.licence_expiry else 'No expiry date recorded')
            busy = Shipment.objects.filter(status__in=svc.ACTIVE_SHIPMENT, driver=d).exclude(pk=sh.pk)
            add('driver_free', 'Driver not on another active shipment', not busy.exists(),
                ', '.join(busy.values_list('reference', flat=True)[:3]))
    else:
        t, truck = sh.transporter, sh.hired_truck
        add('transporter_assigned', 'Transporter selected', t, '' if t else 'No transporter selected')
        add('truck_assigned', 'Hired truck selected', truck, '' if truck else 'No hired truck selected')
        if t:
            info['transporter'] = {'id': t.id, 'name': t.name, 'phone': t.phone}
        if truck:
            capacity = truck.capacity
            info['hired_truck'] = {'id': truck.id, 'registration_number': truck.registration_number, 'capacity': truck.capacity,
                                   'driver_name': truck.driver_name, 'driver_phone': truck.driver_phone,
                                   'driver_licence': truck.driver_licence, 'status': truck.status}
            add('truck_active', 'Hired truck is active', truck.status == 'ACTIVE', f'Status: {truck.status}')
        booked = TransportBooking.objects.filter(shipment=sh, status__in=('APPROVED', 'IN_TRANSIT', 'DELIVERED', 'INVOICED')).exists()
        add('booking', 'Approved transport booking', booked, '' if booked else 'Required before loading')

    if capacity:
        add('capacity', 'Quantity within truck capacity', sh.quantity <= capacity,
            f'{sh.quantity} L allocated, capacity {capacity} L')

    try:
        figures = figures_check(sh)
    except Exception as exc:                        # a missing account mapping must not break the shipment page
        figures = [{'check': 'Figure checks could not run', 'expected': '', 'actual': str(exc), 'ok': False}]
    return {'ready': all(c['ok'] for c in checks) and bool(checks), 'checks': checks, 'figures': figures, **info}