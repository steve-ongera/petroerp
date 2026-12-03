"""What is still to be paid for one shipment, and creating the payments in one go."""
import re

from django.db import transaction

from . import models as m
from . import services as svc

D0 = m.D0
err = svc.err
PENDING = ('DRAFT', 'AWAITING_APPROVAL', 'APPROVED')
OPEN = ('POSTED', 'PART_PAID')
METHOD_FOR = {'BANK': 'BANK', 'CASH': 'CASH', 'PETTY': 'CASH', 'MPESA': 'MPESA'}


def _tokens(text):
    return set(re.split(r'[^A-Za-z0-9-]+', text or ''))


def _in_progress(company, ref):
    """Payments not finished yet that name this document (the narration carries the reference)."""
    rows = [p for p in m.Payment.objects.filter(company=company, direction='PAYMENT', status__in=PENDING,
                                                narration__icontains=ref) if ref in _tokens(p.narration)]
    return (sum((p.amount for p in rows), D0),
            [{'reference': p.reference, 'status': p.status, 'amount': p.amount} for p in rows])


def _row(sh, kind, label, doc, ref, number, party, party_type, status, outstanding, total, paid,
         party_missing=False, **extra):
    blocked = ''
    if status in ('DRAFT', 'AWAITING_APPROVAL', 'APPROVED'):
        blocked = f'{label} is not posted yet. Post it first.'
    elif status == 'PAID' or (status in OPEN and outstanding <= 0):
        blocked = 'Already fully paid.'
    busy, busy_list = _in_progress(sh.company, ref)
    payable = D0 if blocked else max(outstanding - busy, D0)
    if not blocked and payable <= 0:
        blocked = 'Already covered by payments waiting for approval/execution.'
    return {'kind': kind, 'id': doc.id, 'label': label, 'reference': ref, 'number': number, 'party': party,
            'party_type': party_type, 'party_missing': party_missing, 'currency': doc.currency_id,
            'status': status, 'total': total, 'paid': paid, 'outstanding': outstanding,
            'in_progress': busy, 'in_progress_list': busy_list, 'payable': payable, 'blocked': blocked, **extra}


def shipment_payables(sh):
    items, notes = [], []
    if sh.purchase_order_id:
        for i in (m.PurchaseInvoice.objects.filter(purchase_order_id=sh.purchase_order_id)
                  .exclude(status='CANCELLED').select_related('supplier').order_by('id')):
            items.append(_row(sh, 'PURCHASE_INVOICE', 'Supplier invoice', i, i.reference, i.supplier_invoice_no,
                              i.supplier.name, 'SUPPLIER', i.status, i.outstanding, i.total, i.amount_paid,
                              supplier=i.supplier_id, transporter=None, payee='', due_date=i.due_date))
        if m.Shipment.objects.filter(purchase_order_id=sh.purchase_order_id).exclude(pk=sh.pk) \
                .exclude(status='CANCELLED').exists():
            notes.append('The purchase order also supplies other shipments; the supplier invoice is for the whole order.')
    carried = set()
    for i in (m.TransporterInvoice.objects.filter(booking__shipment=sh).exclude(status='CANCELLED')
              .select_related('transporter').order_by('id')):
        if i.expense_id:
            carried.add(i.expense_id)
        items.append(_row(sh, 'TRANSPORTER_INVOICE', 'Haulier invoice', i, i.reference, i.invoice_no,
                          i.transporter.name, 'TRANSPORTER', i.status, i.outstanding, i.total, i.amount_paid,
                          supplier=None, transporter=i.transporter_id, payee='', due_date=i.due_date))
    for e in (m.Expense.objects.filter(shipment=sh, payment_method='CREDIT', internal_charge=False,
                                       haulier_booking__isnull=True).exclude(status='REJECTED')
              .exclude(pk__in=carried).select_related('supplier', 'transporter', 'category').order_by('id')):
        named = e.supplier.name if e.supplier_id else e.transporter.name if e.transporter_id else e.payee
        party = named or e.category.name        # fallback name; the user can type the real payee on the line
        items.append(_row(sh, 'EXPENSE', f'Expense: {e.category.name}', e, e.reference, e.receipt_no, party,
                          'TRANSPORTER' if e.transporter_id else 'SUPPLIER', e.status, e.outstanding, e.total,
                          e.amount_paid, party_missing=not named, supplier=e.supplier_id,
                          transporter=e.transporter_id, payee=e.payee, due_date=e.expense_date))
    totals = {}
    for r in items:
        t = totals.setdefault(r['currency'], {'currency': r['currency'], 'outstanding': D0, 'payable': D0})
        t['outstanding'] += r['outstanding'] if not r['blocked'] or r['payable'] else D0
        t['payable'] += r['payable']
    return {'shipment': {'id': sh.id, 'reference': sh.reference, 'status': sh.status,
                         'customer': str(sh.customer or '')},
            'company': sh.company_id, 'items': items, 'notes': notes, 'totals': list(totals.values())}


@transaction.atomic
def create_payments(sh, user, items, submit=False):
    """One DRAFT outgoing payment per document, each from its own bank account. Optionally sent for approval."""
    m.Shipment.objects.select_for_update().get(pk=sh.pk)          # two people cannot create at the same moment
    if not items:
        err('Select at least one item to pay.')
    rows = {(r['kind'], r['id']): r for r in shipment_payables(sh)['items']}
    seen, made = set(), []
    for it in items:
        key = (it['kind'], it['id'])
        if key in seen:
            err('The same document is listed twice.')
        seen.add(key)
        row = rows.get(key)
        if not row:
            err('A selected document does not belong to this shipment.')
        if row['payable'] <= 0:
            err(f"{row['reference']}: {row['blocked'] or 'nothing left to pay'}")
        amount = m.q2(it['amount'])
        if amount <= 0 or amount > row['payable']:
            err(f"{row['reference']}: amount must be between 0.01 and {row['payable']} "
                f"(outstanding {row['outstanding']}, already in progress {row['in_progress']}).")
        bank = it['bank_account']
        if bank.company_id != sh.company_id or not bank.is_active:
            err(f'Account {bank.name} cannot be used for this company.')
        if bank.currency_id != row['currency']:
            err(f"{row['reference']} is in {row['currency']}: pay it from a {row['currency']} account.")
        method = METHOD_FOR.get(bank.account_type, 'BANK')
        ref = it.get('reference', '')
        payee = (it.get('payee') or row['payee'] or row['party'] or '')[:150]    # who is paid, always recorded
        p = m.Payment.objects.create(
            company=sh.company, direction='PAYMENT', party_type=row['party_type'],
            supplier_id=row['supplier'], transporter_id=row['transporter'], payee=payee,
            method=method, bank_account=bank, currency_id=bank.currency_id,
            payment_date=it.get('payment_date') or svc.today(), amount=amount, purpose='INVOICE',
            mpesa_reference=ref if method == 'MPESA' else '', bank_reference=ref if method == 'BANK' else '',
            narration=f"{row['reference']} {sh.reference} {row['label']} {row['number']}".strip()[:255],
            status='DRAFT', created_by=user)
        svc.audit(user, 'CREATE', p)
        if submit:
            svc.request_payment_approval(p, user)
        made.append(p)
    return made