"""
haulier.py  -  costs we pay for a HIRED truck and take out of its hire charge.   (sits next to services.py)

Example: hire agreed USD 12,000. We pay USD 500 trip fuel for that truck.
  * the cost of the shipment's transport stays USD 12,000 (the haulier's invoice)
  * the 500 is NOT a second cost: it reduces what we owe the haulier       Dr Payables (haulier) / Cr Bank
  * we pay the haulier USD 11,500
A deduction is an Expense with `haulier_booking` set. It may be recorded before or after the haulier's invoice.
We do not pay the drivers of hired trucks, so driver costs are refused on them.

Also here: the haulier's actual invoice replaces the purchase order's transport ESTIMATE, so transport is counted once.
"""
from django.db import transaction

from . import services as svc
from .models import (D0, Expense, Payment, ShipmentCostAllocation, TransportBooking, TransporterInvoice, q2)

err = svc.err

POSTED_INVOICE = ('POSTED', 'PART_PAID', 'PAID')
BOOKING_NOT_AGREED = ('DRAFT', 'AWAITING_APPROVAL', 'CANCELLED', 'REJECTED')
NO_DRIVER = 'We do not pay the driver of a hired truck. Driver costs cannot be recorded for it.'


def booking_for(shipment):
    """The agreed booking of a shipment carried by a hired truck."""
    booking = TransportBooking.objects.filter(shipment=shipment).exclude(status__in=BOOKING_NOT_AGREED) \
        .order_by('-id').first()
    if not booking:
        err(f'{shipment.reference} uses a hired truck. Make and approve its transport booking first, so the costs '
            'we pay can be taken out of the hire charge.')
    return booking


def invoice_of(booking):
    return TransporterInvoice.objects.filter(booking=booking, status__in=POSTED_INVOICE).order_by('-id').first()


def check_driver_cost(exp):
    hired = exp.haulier_booking_id or (exp.shipment_id and exp.shipment.truck_ownership == 'HIRED')
    if hired and exp.category.cost_component == 'DRIVER':
        err(NO_DRIVER)


def _in_currency(amount, from_ccy, to_ccy, day):
    return amount if from_ccy == to_ccy else q2(svc.convert(amount, from_ccy, to_ccy, day))


@transaction.atomic
def post_deduction(exp, user):
    """Dr Payables (haulier) / Cr the paying account. No expense account, no shipment cost."""
    if exp.status != 'APPROVED':
        err('Expense must be approved before posting.')
    booking = TransportBooking.objects.select_for_update().get(pk=exp.haulier_booking_id)
    co = exp.company
    if booking.company_id != co.id:
        err('This booking belongs to another legal entity.')
    if booking.status in BOOKING_NOT_AGREED:
        err(f'Booking {booking.reference} is {booking.status}. Approve it before taking costs out of it.')
    if exp.shipment_id and booking.shipment_id != exp.shipment_id:
        err(f'Booking {booking.reference} is not the booking of this shipment.')
    if exp.vehicle_id or exp.goods_receipt_id or exp.trip_load_id or exp.internal_charge:
        err('A cost taken out of a haulier\'s charge cannot also be a cost of our truck or of a load.')
    check_driver_cost(exp)
    if exp.tax_amount:
        err('Enter a cost taken out of the hire charge as one amount, without separate VAT.')
    if exp.payment_method == 'CREDIT' or not exp.bank_account_id:
        err('Select the cash, M-Pesa or bank account we paid it from.')
    if exp.bank_account.currency_id != exp.currency_id:
        err('Expense currency must equal the paying account currency.')

    paid = q2(exp.amount * exp.exchange_rate)
    j = svc.post_journal(co, exp.expense_date, f'Paid for haulier, {booking.reference}: {exp.description}', [
        {'account': svc.acct(co, 'AP'), 'debit': paid, 'party_type': 'TRANSPORTER', 'party_id': booking.transporter_id,
         'narration': exp.description},
        {'account': exp.bank_account.gl_account, 'credit': paid}], source=exp, user=user)
    exp.transporter, exp.truck_ownership = booking.transporter, 'HIRED'
    exp.journal, exp.status, exp.amount_paid = j, 'PAID', exp.total
    exp.functional_total = D0                  # not a cost of ours: keeps it out of every expense total
    exp.save()

    invoice = invoice_of(booking)
    if invoice:
        apply_deduction(exp, invoice, user)
    else:
        _check_within_charge(booking)
    svc.audit(user, 'POST_HAULIER_DEDUCTION', exp, {'booking': booking.reference, 'amount': exp.amount})
    return exp


def _check_within_charge(booking):
    """Before the invoice arrives: deductions plus advances may not exceed the agreed charge."""
    total = D0
    for e in Expense.objects.filter(haulier_booking=booking, status='PAID'):
        total += _in_currency(e.amount, e.currency_id, booking.currency_id, e.expense_date)
    for p in Payment.objects.filter(booking=booking, status='POSTED', purpose='ADVANCE'):
        total += _in_currency(p.amount, p.currency_id, booking.currency_id, p.payment_date)
    if total > booking.total_charge:
        err(f'Costs taken out and advances would be {booking.currency_id} {total}, more than the hire charge of '
            f'{booking.currency_id} {booking.total_charge}.')


@transaction.atomic
def apply_deduction(exp, invoice, user):
    """Take one posted deduction off the haulier's invoice (in the invoice currency)."""
    invoice = TransporterInvoice.objects.select_for_update().get(pk=invoice.pk)
    if exp.deducted_amount:
        return invoice
    amount = _in_currency(exp.amount, exp.currency_id, invoice.currency_id, exp.expense_date)
    if amount > invoice.outstanding:
        err(f'{exp.reference}: {invoice.currency_id} {amount} cannot be taken out of invoice {invoice.invoice_no}; '
            f'only {invoice.currency_id} {invoice.outstanding} is still owed on it.')
    # exchange difference between the day we paid the cost and the invoice rate
    diff = q2(exp.amount * exp.exchange_rate) - q2(amount * invoice.exchange_rate)
    if diff:
        co = exp.company
        party = {'account': svc.acct(co, 'AP'), 'party_type': 'TRANSPORTER', 'party_id': invoice.transporter_id}
        svc.post_journal(co, exp.expense_date, f'Exchange difference on {exp.reference} against {invoice.invoice_no}', [
            {**party, 'credit' if diff > 0 else 'debit': abs(diff)},
            {'account': svc.acct(co, 'FX_LOSS' if diff > 0 else 'FX_GAIN'), 'debit' if diff > 0 else 'credit': abs(diff)},
        ], source=exp, user=user)
    invoice.amount_credited += amount                      # the row is locked above
    invoice.save(update_fields=['amount_credited'])
    svc._refresh_invoice_status(invoice)
    if invoice.outstanding <= 0:
        TransportBooking.objects.filter(pk=invoice.booking_id).update(status='SETTLED')
    exp.deducted_amount = amount
    exp.save(update_fields=['deducted_amount'])
    return invoice


@transaction.atomic
def drop_replaced_po_estimates(shipment, user):
    """
    A haulier invoice is the actual transport cost. A transport ESTIMATE imported from the purchase order for the
    same shipment is removed (its journal reversed), so that transport is not counted twice.
    """
    invoice = TransporterInvoice.objects.filter(booking__shipment=shipment, status__in=POSTED_INVOICE).first()
    if not invoice:
        return []
    dropped = []
    for e in Expense.objects.filter(shipment=shipment, receipt_no__startswith='POC').exclude(status='REJECTED') \
            .select_related('category'):
        if e.category.cost_component != 'TRANSPORT_HIRED':
            continue
        if e.status in ('POSTED', 'PAID') and (e.amount_paid or e.payment_method != 'CREDIT'):
            err(f'{e.reference} is the purchase order\'s transport estimate and money has been paid against it, while '
                f'haulier invoice {invoice.invoice_no} charges transport too. Reverse that payment first.')
        ShipmentCostAllocation.objects.filter(expense=e).delete()
        if e.journal_id:
            svc.reverse_journal(e.journal, user, f'Estimate replaced by haulier invoice {invoice.invoice_no}')
        e.status = 'REJECTED'
        e.description = f'REPLACED by haulier invoice {invoice.invoice_no}: {e.description}'[:255]
        e.save(update_fields=['status', 'description'])
        svc.audit(user, 'PO_ESTIMATE_REPLACED', e, {'invoice': invoice.invoice_no, 'amount': e.amount})
        dropped.append(e)
    return dropped


# =========================================================== hooks around services.py
def _wrap_post_expense(original):
    def post_expense(exp, user, source_doc=None):
        if exp.haulier_booking_id:
            return post_deduction(exp, user)
        check_driver_cost(exp)
        return original(exp, user, source_doc=source_doc)
    return post_expense


def _wrap_post_transporter_invoice(original):
    @transaction.atomic
    def post_transporter_invoice(inv, user):
        out = original(inv, user)
        if out.booking.shipment_id:
            drop_replaced_po_estimates(out.booking.shipment, user)
        for e in Expense.objects.filter(haulier_booking=out.booking, status='PAID', deducted_amount=0).order_by('id'):
            apply_deduction(e, out, user)
        out.refresh_from_db()
        return out
    return post_transporter_invoice


def _wrap_estimate_replaced(original):
    def _po_estimate_replaced(cost, expenses):
        return original(cost, [e for e in expenses if not e.haulier_booking_id])
    return _po_estimate_replaced


if not getattr(svc, '_haulier_installed', False):
    svc.post_expense = _wrap_post_expense(svc.post_expense)
    svc.post_transporter_invoice = _wrap_post_transporter_invoice(svc.post_transporter_invoice)
    svc._po_estimate_replaced = _wrap_estimate_replaced(svc._po_estimate_replaced)
    svc._haulier_installed = True