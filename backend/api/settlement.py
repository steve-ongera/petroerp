"""
Shipment settlement pack.

Everything behind one shipment in one payload, read-only (nothing is posted or changed here):
  documents     sales invoice, supplier (Galana) invoice, haulier (Mara) invoice: totals, paid, outstanding
  expenses      costs recorded on the shipment, and how each was settled
  cash          money received and paid out (payment allocations + expenses paid at posting)
  journals      every ledger entry (debit / credit) linked to the shipment, with a plain-language purpose
  accounts      T-account summary: what each account received and gave, and its system role (AR, AP, GRNI ...)
  computation   the money statement (revenue - costs = profit) and the latest cost sheet
  checks        simple reconciliation checks (journals balance, invoices agree with the statement, all settled)

The Excel export uses real formulas (SUM, SUMIF, SUMIFS) so the sheets can be audited like a manual workbook.
"""
import io
from decimal import Decimal

from django.core.exceptions import ValidationError
from django.db.models import Q

from . import models as m
from . import services as svc

D0 = m.D0
TOL = Decimal('0.01')
POSTED = ('POSTED', 'PART_PAID', 'PAID')

# What each kind of journal means in business terms (shown next to the debit / credit lines).
EXPLAIN = {
    'SalesInvoice': ('Customer billed', 'Accounts receivable goes up (debit); sales revenue is recognised (credit).'),
    'PurchaseInvoice': ('Supplier bill recorded', 'Goods received not invoiced is cleared (debit); accounts payable to the supplier goes up (credit).'),
    'TransporterInvoice': ('Haulier bill recorded', 'Truck-hire cost is recognised (debit); accounts payable to the haulier goes up (credit).'),
    'Expense': ('Cost recorded', 'The cost is recognised (debit); cash/bank goes down or a payable is raised (credit).'),
    'Payment': ('Cash movement', 'Receipt: bank goes up (debit), receivable goes down (credit). Payment: payable goes down (debit), bank goes down (credit).'),
    'GoodsReceipt': ('Fuel received from supplier', 'Fuel is recorded as received and owed to the supplier until its invoice is posted.'),
    'ShipmentDelivery': ('Fuel delivered to customer', 'Cost of sales is recognised (debit); stock in transit goes down (credit).'),
    'Shipment': ('Stock movement at dispatch', 'Fuel moves from supply into stock in transit for this shipment.'),
}


def _f(v):
    return float(v) if v not in (None, '') else 0.0


def _jref(j):
    return j.reference if j else ''


def _doc(kind, label, inv, reference, number, party, date_, due, subtotal, tax, total, journal, lines, **extra):
    paid, credited = inv.amount_paid, inv.amount_credited
    return {
        'kind': kind, 'label': label, 'id': inv.id, 'reference': reference, 'number': number, 'party': party,
        'date': date_, 'due_date': due, 'currency': inv.currency_id, 'exchange_rate': inv.exchange_rate,
        'subtotal': subtotal, 'tax_total': tax, 'total': total, 'credited': credited, 'paid': paid,
        'outstanding': total - paid - credited, 'status': inv.status, 'journal': _jref(journal),
        'lines': lines, **extra,
    }


def shipment_settlement(sh):
    co = sh.company
    fc = co.functional_currency_id
    ccy = sh.currency_id or fc
    docs, notes, warnings = [], [], []
    names = {('Shipment', str(sh.id)): sh.reference}     # (journal source type, id) -> document number
    jids = set()                                          # journals reached through documents

    # ------------------------------------------------------------ sales invoices (lines of THIS shipment)
    by_inv = {}
    for l in (m.SalesInvoiceLine.objects.filter(shipment=sh).exclude(invoice__status='CANCELLED')
              .select_related('invoice__customer', 'invoice__journal', 'product').order_by('invoice_id', 'id')):
        by_inv.setdefault(l.invoice_id, []).append(l)
    sales_ids = list(by_inv)
    for ls in by_inv.values():
        inv = ls[0].invoice
        shared = inv.lines.exclude(shipment=sh).exists()
        if shared:
            notes.append(f'{inv.reference} also bills other shipments; its totals are for the whole invoice.')
        docs.append(_doc('SALES_INVOICE', 'Sales invoice', inv, inv.reference, inv.reference, inv.customer.name,
                         inv.invoice_date, inv.due_date, inv.subtotal, inv.tax_total, inv.total, inv.journal,
                         [{'description': l.product.name, 'quantity': l.quantity, 'unit_price': l.unit_price,
                           'amount': l.line_total} for l in ls], shared=shared))
        names[('SalesInvoice', str(inv.id))] = inv.reference
        if inv.journal_id:
            jids.add(inv.journal_id)

    # ------------------------------------------------------------ supplier invoices (through the purchase order)
    purchase_ids = []
    if sh.purchase_order_id:
        for inv in (m.PurchaseInvoice.objects.filter(purchase_order_id=sh.purchase_order_id).exclude(status='CANCELLED')
                    .select_related('supplier', 'journal').prefetch_related('lines__product').order_by('id')):
            purchase_ids.append(inv.id)
            docs.append(_doc('PURCHASE_INVOICE', 'Supplier invoice', inv, inv.reference, inv.supplier_invoice_no,
                             inv.supplier.name, inv.invoice_date, inv.due_date, inv.subtotal, inv.tax_total, inv.total,
                             inv.journal, [{'description': l.product.name, 'quantity': l.quantity,
                                            'unit_price': l.unit_price, 'amount': l.line_total} for l in inv.lines.all()],
                             match_status=inv.match_status))
            names[('PurchaseInvoice', str(inv.id))] = inv.supplier_invoice_no
            if inv.journal_id:
                jids.add(inv.journal_id)
        if m.Shipment.objects.filter(purchase_order_id=sh.purchase_order_id).exclude(pk=sh.pk).exclude(status='CANCELLED').exists():
            notes.append('The purchase order also supplies other shipments; supplier invoice totals are for the whole order.')

    # ------------------------------------------------------------ haulier invoices (through the booking)
    trans_ids = []
    for inv in (m.TransporterInvoice.objects.filter(booking__shipment=sh).exclude(status='CANCELLED')
                .select_related('transporter', 'booking', 'expense__journal').order_by('id')):
        trans_ids.append(inv.id)
        b = inv.booking
        taken = sum((e.deducted_amount for e in m.Expense.objects.filter(haulier_booking=b, status='PAID')), D0)
        j = inv.expense.journal if inv.expense_id else None
        items = [{'description': f'Truck hire {b.reference} ({b.rate_basis.replace("_", " ").lower()})',
                  'quantity': 1 if b.rate_basis == 'PER_TRIP' else b.quantity,     # a per-trip rate is for one trip, not per litre
                  'unit_price': b.contracted_rate, 'amount': inv.subtotal}]
        if taken:
            items.append({'description': 'Less: trip costs we paid for this truck', 'quantity': 1,
                          'unit_price': -taken, 'amount': -taken})
            notes.append(f'{inv.invoice_no}: total {inv.currency_id} {inv.total:,.2f}, less trip costs we paid for the '
                         f'truck {taken:,.2f}, paid to the haulier {inv.amount_paid:,.2f}, still owing '
                         f'{inv.total - inv.amount_paid - inv.amount_credited:,.2f}.')
        docs.append(_doc('TRANSPORTER_INVOICE', 'Haulier invoice', inv, inv.invoice_no, inv.invoice_no,
                         inv.transporter.name, inv.invoice_date, inv.due_date, inv.subtotal, inv.tax_total, inv.total, j,
                         items, booking=b.reference, deducted=taken))
        names[('TransporterInvoice', str(inv.id))] = inv.invoice_no
        if j:
            jids.add(j.id)

    # ------------------------------------------------------------ expenses on the shipment
    carried = set(m.TransporterInvoice.objects.filter(booking__shipment=sh, expense__isnull=False)
                  .values_list('expense_id', flat=True))
    deductions = set()                                    # expense ids taken out of a hire charge
    exp_rows, exps = [], list(m.Expense.objects.filter(shipment=sh).exclude(status='REJECTED')
                              .select_related('category', 'journal').order_by('expense_date', 'id'))
    for e in exps:
        exp_rows.append({
            'id': e.id, 'reference': e.reference, 'date': e.expense_date, 'category': e.category.name,
            'description': e.description, 'payee': e.payee, 'currency': e.currency_id, 'amount': e.amount,
            'tax': e.tax_amount, 'total': e.total, 'paid': e.amount_paid, 'outstanding': e.outstanding,
            'status': e.status, 'method': e.payment_method, 'internal_charge': e.internal_charge,
            'via_invoice': e.id in carried, 'journal': _jref(e.journal)})
        names[('Expense', str(e.id))] = e.reference
        if e.haulier_booking_id:
            deductions.add(str(e.id))
        if e.journal_id:
            jids.add(e.journal_id)

    # ------------------------------------------------------------ cash: allocations + expenses paid when posted
    cond = Q()
    if sales_ids:
        cond |= Q(sales_invoice_id__in=sales_ids)
    if purchase_ids:
        cond |= Q(purchase_invoice_id__in=purchase_ids)
    if trans_ids:
        cond |= Q(transporter_invoice_id__in=trans_ids)
    own_exp = [e.id for e in exps if e.id not in carried]
    if own_exp:
        cond |= Q(expense_id__in=own_exp)
    cash, summary = [], {}

    def bucket(c):
        return summary.setdefault(c, {'currency': c, 'received': D0, 'paid': D0})

    if cond:
        for a in (m.PaymentAllocation.objects.filter(cond)
                  .select_related('payment__bank_account', 'payment__journal', 'sales_invoice', 'purchase_invoice',
                                  'transporter_invoice', 'expense').order_by('payment__payment_date', 'id')):
            p = a.payment
            if a.sales_invoice_id:
                doc, cur = a.sales_invoice.reference, a.sales_invoice.currency_id
            elif a.purchase_invoice_id:
                doc, cur = a.purchase_invoice.supplier_invoice_no, a.purchase_invoice.currency_id
            elif a.transporter_invoice_id:
                doc, cur = a.transporter_invoice.invoice_no, a.transporter_invoice.currency_id
            else:
                doc, cur = a.expense.reference, a.expense.currency_id
            counts = p.status == 'POSTED'
            cash.append({'direction': p.direction, 'date': p.payment_date, 'reference': p.reference, 'method': p.method,
                         'account': p.bank_account.name, 'document': doc, 'currency': cur, 'amount': a.amount,
                         'status': p.status, 'counts': counts, 'journal': _jref(p.journal)})
            if counts:
                b = bucket(cur)
                if p.direction == 'RECEIPT':
                    b['received'] += a.amount
                else:
                    b['paid'] += a.amount
            if p.journal_id:
                jids.add(p.journal_id)
            names[('Payment', str(p.id))] = p.reference
    for e in exps:                                    # paid at once (bank / cash / M-Pesa), no payment document
        if e.id in carried or e.internal_charge or e.payment_method == 'CREDIT' or e.status not in ('POSTED', 'PAID'):
            continue
        cash.append({'direction': 'PAYMENT', 'date': e.expense_date, 'reference': e.reference,
                     'method': e.payment_method, 'account': e.bank_account.name if e.bank_account_id else '',
                     'document': e.reference, 'currency': e.currency_id, 'amount': e.total, 'status': e.status,
                     'counts': True, 'journal': _jref(e.journal)})
        bucket(e.currency_id)['paid'] += e.total
    for b in summary.values():
        b['net'] = b['received'] - b['paid']

    # ------------------------------------------------------------ journals
    gr_ids = []
    for g in m.GoodsReceipt.objects.filter(shipment=sh):
        gr_ids.append(str(g.id))
        names[('GoodsReceipt', str(g.id))] = g.reference
    dl_ids = []
    for d in m.ShipmentDelivery.objects.filter(shipment=sh):
        dl_ids.append(str(d.id))
        names[('ShipmentDelivery', str(d.id))] = d.reference
        if d.journal_id:
            jids.add(d.journal_id)
    q = Q(source_type='Shipment', source_id=str(sh.id)) | Q(lines__shipment=sh) | Q(pk__in=list(jids))
    if gr_ids:
        q |= Q(source_type='GoodsReceipt', source_id__in=gr_ids)
    if dl_ids:
        q |= Q(source_type='ShipmentDelivery', source_id__in=dl_ids)
    roles = {}
    for am in m.AccountMapping.objects.filter(company=co):
        roles.setdefault(am.account_id, []).append(am.key)

    journals, acc = [], {}
    for j in (m.Journal.objects.filter(company=co).filter(q).distinct().select_related('reverses')
              .prefetch_related('lines__account').order_by('date', 'id')):
        title, why = EXPLAIN.get(j.source_type, ('Journal entry', ''))
        if j.source_type == 'Expense' and j.source_id in deductions:
            title, why = ('Paid for the haulier', 'Accounts payable to the haulier goes down (debit); cash/bank goes '
                          'down (credit). It is not a second cost.')
        title = f'{title} ({fc})'
        lines = []
        for l in sorted(j.lines.all(), key=lambda x: x.id):
            a = l.account
            lines.append({'code': a.code, 'name': a.name, 'type': a.account_type, 'debit': l.debit,
                          'credit': l.credit, 'narration': l.narration})
            row = acc.setdefault(a.id, {'code': a.code, 'name': a.name, 'type': a.account_type,
                                        'role': ', '.join(roles.get(a.id, [])), 'debit': D0, 'credit': D0})
            row['debit'] += l.debit
            row['credit'] += l.credit
        journals.append({
            'id': j.id, 'reference': j.reference, 'date': j.date, 'status': j.status, 'description': j.description,
            'source_type': j.source_type, 'source_ref': names.get((j.source_type, j.source_id), ''),
            'title': title, 'explain': why, 'reverses': _jref(j.reverses),
            'total_debit': j.total_debit, 'total_credit': j.total_credit, 'lines': lines})
    accounts = []
    for r in sorted(acc.values(), key=lambda x: x['code']):
        r['balance'] = r['debit'] - r['credit']
        r['side'] = 'Dr' if r['balance'] >= 0 else 'Cr'
        accounts.append(r)
    if journals:
        notes.append(f'Ledger entries and account balances are in {fc}, the company currency.')
        notes.append('Journals are shown in full. A payment that also settles other documents shows its whole entry.')

    # ------------------------------------------------------------ computation
    fin, cs = None, None
    try:
        fin = svc.shipment_financials(sh)
    except ValidationError as ex:
        warnings.append(' '.join(ex.messages))
    sheet = m.ShipmentCostSheet.objects.filter(shipment=sh).order_by('-version').first()
    if sheet:
        cs = {'version': sheet.version, 'is_final': sheet.is_final, 'currency': fc,
              'purchase_cost': sheet.purchase_cost, 'direct_expenses': sheet.total_direct_expenses,
              'total_cost': sheet.total_shipment_cost, 'delivered_litres': sheet.delivered_litres,
              'cost_per_litre': sheet.delivered_cost_per_litre, 'revenue': sheet.revenue, 'cogs': sheet.cogs,
              'gross_profit': sheet.gross_profit, 'contribution': sheet.contribution, 'margin_pct': sheet.margin_pct,
              'components': {k: v for k, v in sheet.components.items() if Decimal(str(v or 0)) != 0}}

    # ------------------------------------------------------------ totals and checks
    totals = []
    for kind, label in (('SALES_INVOICE', 'Sales invoices'), ('PURCHASE_INVOICE', 'Supplier invoices'),
                        ('TRANSPORTER_INVOICE', 'Haulier invoices')):
        mine = [d for d in docs if d['kind'] == kind and d['currency'] == ccy]
        if mine:
            totals.append({'kind': kind, 'label': label, 'count': len(mine), 'currency': ccy,
                           'total': sum((d['total'] for d in mine), D0), 'paid': sum((d['paid'] for d in mine), D0),
                           'outstanding': sum((d['outstanding'] for d in mine), D0)})
    if any(d['currency'] != ccy for d in docs):
        warnings.append(f'Some documents are not in {ccy}; the totals above leave them out.')

    checks = []
    bad = [j['reference'] for j in journals if j['total_debit'] != j['total_credit']]
    checks.append({'label': 'Every journal balances (debits = credits)', 'ok': not bad,
                   'detail': ', '.join(bad) if bad else f'{len(journals)} journal(s) checked'})
    sales_docs = [d for d in docs if d['kind'] == 'SALES_INVOICE' and d['status'] in POSTED and d['currency'] == ccy]
    if fin and sales_docs:
        inv_rev = sum((l['amount'] for d in sales_docs for l in d['lines']), D0)
        checks.append({'label': 'Posted sales invoices agree with the shipment revenue',
                       'ok': abs(inv_rev - fin['revenue']) <= TOL,
                       'detail': f'Invoiced {inv_rev} vs shipment revenue {fin["revenue"]}'})
    buy_docs = [d for d in docs if d['kind'] == 'PURCHASE_INVOICE' and d['status'] in POSTED and d['currency'] == ccy]
    if fin and buy_docs and not any(n.startswith('The purchase order also supplies') for n in notes):
        billed = sum((d['subtotal'] for d in buy_docs), D0)
        checks.append({'label': 'Posted supplier invoices agree with the fuel cost',
                       'ok': abs(billed - fin['fuel_cost']) <= TOL,
                       'detail': f'Invoiced {billed} vs fuel cost {fin["fuel_cost"]}'})
    open_docs = [d['number'] for d in docs if d['status'] in POSTED and d['outstanding'] > TOL]
    drafts = [d['number'] for d in docs if d['status'] == 'DRAFT']
    # The same amount on the same day for the same shipment, under different costs: often one cost entered twice.
    seen = {}
    for e in exps:
        seen.setdefault((e.amount, e.currency_id, e.expense_date), []).append(e)
    twins = [' = '.join(x.reference for x in g) for g in seen.values() if len(g) > 1 and g[0].amount]
    checks.append({'label': 'No cost entered twice (same amount, same day)', 'ok': not twins,
                   'detail': ('Check: ' + '; '.join(twins)) if twins else 'No repeated amounts'})
    checks.append({'label': 'Every posted document is fully paid', 'ok': not open_docs,
                   'detail': ('Still owing: ' + ', '.join(open_docs)) if open_docs else 'Nothing outstanding'})
    if drafts:
        checks.append({'label': 'No draft documents', 'ok': False, 'detail': 'Draft: ' + ', '.join(drafts)})

    return {
        'shipment': {'id': sh.id, 'reference': sh.reference, 'status': sh.status, 'customer': str(sh.customer or ''),
                     'supplier': str(sh.supplier or ''), 'product': sh.product.name, 'litres': sh.quantity,
                     'currency': ccy, 'functional_currency': fc, 'sales_order': str(sh.sales_order or ''),
                     'purchase_order': str(sh.purchase_order or ''), 'origin': sh.origin, 'destination': sh.destination,
                     'truck': str(sh.vehicle or sh.hired_truck or ''), 'selling_price': sh.selling_price,
                     'purchase_price': sh.purchase_price},
        'company': {'code': co.code, 'name': co.name, 'tax_pin': co.tax_pin, 'address': co.address,
                    'phone': co.phone, 'email': co.email},
        'documents': docs, 'document_totals': totals, 'expenses': exp_rows, 'cash': cash,
        'cash_summary': list(summary.values()), 'journals': journals, 'accounts': accounts,
        'computation': fin, 'cost_sheet': cs, 'checks': checks, 'notes': notes, 'warnings': warnings,
    }


# =========================================================================== Excel (real formulas)
def settlement_xlsx(d):
    import openpyxl
    from openpyxl.styles import Font, PatternFill

    wb = openpyxl.Workbook()
    HF, HFILL, BOLD = Font(bold=True, color='FFFFFF'), PatternFill('solid', fgColor='1F3864'), Font(bold=True)
    NUM = '#,##0.00'

    def head(ws, row):
        for c in ws[row]:
            c.font, c.fill = HF, HFILL

    def widths(ws, ws_widths):
        for i, w in enumerate(ws_widths, 1):
            ws.column_dimensions[openpyxl.utils.get_column_letter(i)].width = w

    sh, fin = d['shipment'], d['computation']
    ccy = sh['currency']

    # ---- Summary: the computation, with formulas
    ws = wb.active
    ws.title = 'Summary'
    ws.append([f"Shipment settlement {sh['reference']}"])
    ws['A1'].font = Font(bold=True, size=13)
    ws.append([f"{d['company']['name']} | {sh['customer']} | {sh['product']} | {sh['status']} | {ccy}"])
    ws.append([])
    ws.append(['Litres', _f(sh['litres'])])                       # B4
    ws.append([])
    ws.append(['Section', 'Item', 'Source', 'Status', f'Amount ({ccy})'])
    head(ws, 6)
    if fin:
        rev = first = last = None
        for r in fin['rows']:
            ws.append([r['section'], r['item'], r['source'], r['status'], _f(r['amount'])])
            n = ws.max_row
            if r['section'] == 'Revenue':
                rev = n
            else:
                first = first or n
                last = n
        if rev and first:
            ws.append(['Total cost', '', '', '', f'=SUM(E{first}:E{last})'])
            tot = ws.max_row
            ws.append(['Profit', '', '', '', f'=E{rev}-E{tot}'])
            prof = ws.max_row
            ws.append(['Margin %', '', '', '', f'=IF(E{rev}=0,0,E{prof}/E{rev})'])
            ws.cell(ws.max_row, 5).number_format = '0.00%'
            ws.append(['Cost per litre', '', '', '', f'=IF($B$4=0,0,E{tot}/$B$4)'])
            ws.cell(ws.max_row, 5).number_format = '0.0000'
            for rr in (tot, prof):
                ws.cell(rr, 1).font = BOLD
        for row in ws.iter_rows(min_row=7, max_col=5, min_col=5):
            for c in row:
                if c.number_format == 'General':
                    c.number_format = NUM
    else:
        ws.append(['The money statement could not be calculated.'])
    cs = d['cost_sheet']
    if cs:
        ws.append([])
        ws.append([f"Cost sheet v{cs['version']}{' (final)' if cs['is_final'] else ' (provisional)'} in {cs['currency']}"])
        ws.cell(ws.max_row, 1).font = BOLD
        for k in ('purchase_cost', 'direct_expenses', 'total_cost', 'revenue', 'cogs', 'gross_profit', 'contribution'):
            ws.append([k.replace('_', ' ').title(), '', '', '', _f(cs[k])])
            ws.cell(ws.max_row, 5).number_format = NUM
        for k, v in cs['components'].items():
            ws.append([f'Component: {k.replace("_", " ").title()}', '', '', '', _f(v)])
            ws.cell(ws.max_row, 5).number_format = NUM
    widths(ws, [22, 52, 30, 14, 18])

    # ---- Documents
    wd = wb.create_sheet('Documents')
    wd.append(['Type', 'Reference', 'Number', 'Party', 'Date', 'Due', 'Currency', 'Total', 'Credited', 'Paid',
               'Outstanding', 'Status', 'Journal'])
    head(wd, 1)
    for x in d['documents']:
        n = wd.max_row + 1
        wd.append([x['label'], x['reference'], x['number'], x['party'], x['date'], x['due_date'], x['currency'],
                   _f(x['total']), _f(x['credited']), _f(x['paid']), f'=H{n}-I{n}-J{n}', x['status'], x['journal']])
    last = wd.max_row
    wd.append([])
    wd.append(['Per type', '', '', '', '', '', '', 'Total', 'Credited', 'Paid', 'Outstanding'])
    head(wd, wd.max_row)
    for label in ('Sales invoice', 'Supplier invoice', 'Haulier invoice'):
        wd.append([label, '', '', '', '', '', '']
                  + [f'=SUMIFS({c}$2:{c}${max(last, 2)},$A$2:$A${max(last, 2)},$A{wd.max_row + 1},$G$2:$G${max(last, 2)},"{ccy}")'
                     for c in 'HIJK'])
    for row in wd.iter_rows(min_row=2, min_col=8, max_col=11):
        for c in row:
            c.number_format = NUM
    widths(wd, [18, 22, 22, 26, 12, 12, 10, 14, 12, 14, 14, 12, 18])

    # ---- Cash
    wc = wb.create_sheet('Cash')
    wc.append(['Direction', 'Date', 'Reference', 'Method', 'Account', 'Document', 'Currency', 'Amount', 'Status', 'Counts'])
    head(wc, 1)
    for x in d['cash']:
        wc.append([x['direction'], x['date'], x['reference'], x['method'], x['account'], x['document'],
                   x['currency'], _f(x['amount']), x['status'], 'Yes' if x['counts'] else 'No'])
    n = max(wc.max_row, 2)
    wc.append([])
    base = wc.max_row + 1
    wc.append(['Cash received', '', '', '', '', '', '', f'=SUMIFS(H$2:H${n},A$2:A${n},"RECEIPT",J$2:J${n},"Yes",G$2:G${n},"{ccy}")'])
    wc.append(['Cash paid out', '', '', '', '', '', '', f'=SUMIFS(H$2:H${n},A$2:A${n},"PAYMENT",J$2:J${n},"Yes",G$2:G${n},"{ccy}")'])
    wc.append(['Net cash', '', '', '', '', '', '', f'=H{base}-H{base + 1}'])
    wc.cell(wc.max_row, 1).font = BOLD
    for row in wc.iter_rows(min_row=2, min_col=8, max_col=8):
        for c in row:
            c.number_format = NUM
    widths(wc, [16, 12, 22, 10, 24, 22, 10, 16, 12, 8])

    # ---- Journals
    wj = wb.create_sheet('Journals')
    wj.append(['Journal', 'Date', 'Status', 'Source', 'Description', 'Account code', 'Account',
               f"Debit ({sh['functional_currency']})", f"Credit ({sh['functional_currency']})", 'Narration'])
    head(wj, 1)
    for j in d['journals']:
        for l in j['lines']:
            wj.append([j['reference'], j['date'], j['status'], f"{j['title']} {j['source_ref']}".strip(), j['description'],
                       str(l['code']), l['name'], _f(l['debit']), _f(l['credit']), l['narration']])
    jn = max(wj.max_row, 2)
    wj.append(['TOTAL', '', '', '', '', '', '', f'=SUM(H2:H{jn})', f'=SUM(I2:I{jn})'])
    wj.cell(wj.max_row, 1).font = BOLD
    wj.append(['CHECK', '', '', '', '', '', '', f'=IF(ROUND(H{wj.max_row - 0}-I{wj.max_row - 0},2)=0,"BALANCED","OUT OF BALANCE")'])
    for row in wj.iter_rows(min_row=2, min_col=8, max_col=9):
        for c in row:
            c.number_format = NUM
    widths(wj, [18, 12, 10, 34, 44, 12, 34, 14, 14, 30])

    # ---- Accounts (T-account summary built with SUMIF over the Journals sheet)
    wa = wb.create_sheet('Accounts')
    home = sh['functional_currency']
    wa.append(['Code', 'Account', 'Type', 'System role', f'Debit ({home})', f'Credit ({home})', f'Balance Dr - Cr ({home})'])
    head(wa, 1)
    for a in d['accounts']:
        n = wa.max_row + 1
        wa.append([str(a['code']), a['name'], a['type'], a['role'],
                   f'=SUMIF(Journals!$F$2:$F${jn},A{n},Journals!$H$2:$H${jn})',
                   f'=SUMIF(Journals!$F$2:$F${jn},A{n},Journals!$I$2:$I${jn})', f'=E{n}-F{n}'])
    an = max(wa.max_row, 2)
    wa.append(['TOTAL', '', '', '', f'=SUM(E2:E{an})', f'=SUM(F2:F{an})', f'=SUM(G2:G{an})'])
    wa.cell(wa.max_row, 1).font = BOLD
    for row in wa.iter_rows(min_row=2, min_col=5, max_col=7):
        for c in row:
            c.number_format = NUM
    widths(wa, [12, 36, 12, 24, 16, 16, 18])

    wb.calculation.fullCalcOnLoad = True
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()