"""
Report pack: ALL the new reports live in this one file.
Financial summary, Accounts payable, Receivables and sales, Haulier performance, Trip performance, Expense analysis.

Every report here returns {title, columns, rows, summary} like the older ones in services.py and is registered with
register(REPORTS) at the bottom of services.py. All money is translated to ONE reporting currency (default USD, or
?currency=XXX), so a user never sees the ledger currency (KES) unless they ask for it.

Extra query parameters are read from f['params']: compare=previous|year, days, supplier, transporter, vehicle, driver,
category, currency.
"""
import re
from collections import defaultdict
from datetime import date, datetime, timedelta
from decimal import Decimal

from django.db.models import Q, Sum

from . import models as m
from . import services as svc

D0 = Decimal('0')
q2 = svc.q2


# ----------------------------------------------------------------------------------------------------- helpers
class _Fx:
    """Functional -> reporting currency translation with a small cache (one rate lookup per entity and day)."""

    def __init__(self, f):
        self.ccy = (f.get('params') or {}).get('currency') or svc._rep_ccy()
        self._co, self._cache = {}, {}

    def company(self, cid):
        if cid not in self._co:
            self._co[cid] = m.Company.objects.get(pk=cid)
        return self._co[cid]

    def f(self, company_id, on):
        on = svc.as_date(on)
        k = (company_id, on)
        if k not in self._cache:
            co = self.company(company_id)
            fc = co.functional_currency_id
            if fc == self.ccy:
                self._cache[k] = Decimal(1)
            else:
                # Prefer the stored USD->KES style rate and invert it at full precision, so USD figures do not drift by cents.
                rates = m.ExchangeRate.objects.filter(from_currency_id=self.ccy, to_currency_id=fc)
                r = rates.filter(rate_date__lte=on).order_by('-rate_date', '-id').first()
                if r is None:                        # an old period from before the first stored rate: use the earliest one
                    r = rates.order_by('rate_date', 'id').first()
                self._cache[k] = (Decimal(1) / r.rate) if r and r.rate else svc._fx_factor(co, on, self.ccy)
        return self._cache[k]

    def fn(self, company_id, amount, on):            # amount already in the entity's functional currency
        if not amount:
            return D0                                # nothing to translate, so no rate is needed
        return q2(Decimal(amount) * self.f(company_id, on))

    def doc(self, d, amount, on):                    # amount in the document's own currency
        if not amount:
            return D0
        if d.currency_id == self.ccy:
            return q2(Decimal(amount))               # already in the reporting currency: no conversion, no rounding drift
        return q2(Decimal(amount) * (d.exchange_rate or 1) * self.f(d.company_id, on))


def _p(f):
    return f.get('params') or {}


def _period(f):
    dt = f['date_to']
    return (f['date_from'] or date(dt.year, 1, 1)), dt


def _shift_year(d, n):
    try:
        return d.replace(year=d.year + n)
    except ValueError:
        return d.replace(year=d.year + n, day=28)


def _prior(f, df, dt):
    if _p(f).get('compare') == 'year':
        return _shift_year(df, -1), _shift_year(dt, -1)
    span = (dt - df).days + 1
    return df - timedelta(days=span), df - timedelta(days=1)


def _pct(part, whole):
    return q2(Decimal(part) * 100 / Decimal(whole)) if whole else D0


def _chg_pct(cur, prev):
    return q2((cur - prev) * 100 / abs(prev)) if prev else ''


def _day(v):
    return v.date() if isinstance(v, datetime) else v


def _days_between(a, b):
    if not a or not b:
        return None
    return q2(Decimal((b - a).total_seconds()) / Decimal(86400))


def _month(d):
    return f'{d.year}-{d.month:02d}'


def _months(df, dt):
    y, mth, out = df.year, df.month, []
    while (y, mth) <= (dt.year, dt.month):
        out.append(f'{y}-{mth:02d}')
        y, mth = (y + 1, 1) if mth == 12 else (y, mth + 1)
    return out


def _ccy_title(base, X):
    return f'{base} ({X.ccy})'


def _tally():
    return defaultdict(lambda: D0)


# ============================================================================================= 1. FINANCIAL SUMMARY
def _pl_parts(f, df, dt, X):
    rev, cogs, opex = _tally(), _tally(), _tally()
    for a, (d, c) in svc._account_balances(f['company_ids'], df, dt, ('REVENUE', 'EXPENSE'), True).items():
        if d == c:
            continue
        k = X.f(a.company_id, dt)
        if a.account_type == 'REVENUE':
            rev[a.name] += q2((c - d) * k)
        elif a.subtype == 'COGS':
            cogs[a.name] += q2((d - c) * k)
        else:
            opex[a.name] += q2((d - c) * k)
    return rev, cogs, opex


def _cmp_section(rows, title, cur, prev, total_label):
    rows.append([title, '', '', '', '', ''])
    for n in sorted(set(cur) | set(prev)):
        c, p = cur.get(n, D0), prev.get(n, D0)
        rows.append(['', n, c, p, c - p, _chg_pct(c, p)])
    tc, tp = sum(cur.values(), D0), sum(prev.values(), D0)
    rows.append([total_label, '', tc, tp, tc - tp, _chg_pct(tc, tp)])
    return tc, tp


def report_pl_comparison(f):
    X = _Fx(f)
    df, dt = _period(f)
    pdf, pdt = _prior(f, df, dt)
    r1, c1, o1 = _pl_parts(f, df, dt, X)
    r0, c0, o0 = _pl_parts(f, pdf, pdt, X)
    rows = []
    rc, rp = _cmp_section(rows, 'REVENUE', r1, r0, 'Total revenue')
    cc, cp = _cmp_section(rows, 'COST OF SALES', c1, c0, 'Total cost of sales')
    rows.append(['Gross profit', '', rc - cc, rp - cp, (rc - cc) - (rp - cp), _chg_pct(rc - cc, rp - cp)])
    oc, op = _cmp_section(rows, 'OPERATING & FINANCE EXPENSES', o1, o0, 'Total expenses')
    net_c, net_p = rc - cc - oc, rp - cp - op
    rows.append(['NET PROFIT / (LOSS)', '', net_c, net_p, net_c - net_p, _chg_pct(net_c, net_p)])
    return {'title': _ccy_title('Profit and Loss: Period Comparison', X),
            'columns': ['Section', 'Account', f'{df} to {dt}', f'{pdf} to {pdt}', 'Change', 'Change %'], 'rows': rows,
            'summary': {'currency': X.ccy, 'revenue': rc, 'previous_revenue': rp, 'gross_profit': rc - cc, 'net_profit': net_c,
                        'previous_net_profit': net_p, 'margin_pct': _pct(net_c, rc), 'previous_margin_pct': _pct(net_p, rp),
                        'period': f'{df} to {dt}', 'previous_period': f'{pdf} to {pdt}'}}


# ---------------------------------------------------------------------------- statement of profit or loss (IFRS 18 layout)
# Each revenue / expense account falls in one section. The account's subtype decides first (tag it COGS, OPEX, INVESTING,
# FINANCING or INCOME_TAX on the Accounts page); an untagged account is placed by a few name rules; anything else is an
# operating expense, so no amount can ever drop out and the profit for the year always equals the ledger.
_PL_TAGS = ('COGS', 'OPEX', 'INVESTING', 'FINANCING', 'INCOME_TAX')
_PL_RULES = (
    ('INCOME_TAX', re.compile(r'\b(income|corporate|corporation) tax\b|\btax expense\b', re.I)),
    ('FINANCING', re.compile(r'interest (expense|paid|on (loan|borrow|overdraft))|loan interest|overdraft interest|finance (cost|charge)', re.I)),
    ('INVESTING', re.compile(r'interest (income|received)|dividend|investment (income|gain|loss)|rental income', re.I)),
)
_PL_REVIEW = re.compile(r'bank|exchange|forex|\bfx\b|interest|loan|tax|penalt|fine', re.I)


def _pl_section(a):
    """-> (section, basis, needs_review). section: REVENUE, COGS, OPEX, INVESTING, FINANCING or INCOME_TAX."""
    sub = (a.subtype or '').upper()
    if sub in _PL_TAGS:
        sec = sub
        if a.account_type == 'REVENUE' and sec in ('COGS', 'OPEX'):
            sec = 'REVENUE'
        return sec, 'Tagged', False
    for sec, rx in _PL_RULES:
        if rx.search(a.name or ''):
            return sec, 'Name rule', False
    if a.account_type == 'REVENUE':
        return 'REVENUE', 'Account type', bool(_PL_REVIEW.search(a.name or ''))
    return 'OPEX', 'Default', bool(_PL_REVIEW.search(a.name or ''))


def _ifrs_parts(f, df, dt, X):
    S = {k: _tally() for k in ('REVENUE', 'COGS', 'OPEX', 'INVESTING', 'FINANCING', 'INCOME_TAX')}
    for a, (d, c) in svc._account_balances(f['company_ids'], df, dt, ('REVENUE', 'EXPENSE'), True).items():
        if d == c:
            continue
        sec = _pl_section(a)[0]
        k = X.f(a.company_id, dt)
        if sec in ('REVENUE', 'INVESTING', 'FINANCING'):
            S[sec][a.name] += q2((c - d) * k)      # income is plus, expense is minus
        else:
            S[sec][a.name] += q2((d - c) * k)      # costs are shown as plain positive amounts
    return S


def _stmt_section(rows, title, cur, prev, total_label):
    names = sorted(set(cur) | set(prev))
    if names:
        rows.append([title, '', '', '', '', ''])
        for n in names:
            c, p = cur.get(n, D0), prev.get(n, D0)
            rows.append(['', n, c, p, c - p, _chg_pct(c, p)])
    tc, tp = sum(cur.values(), D0), sum(prev.values(), D0)
    rows.append([total_label, '', tc, tp, tc - tp, _chg_pct(tc, tp)])
    return tc, tp


def _stmt_line(rows, label, c, p):
    rows.append([label, '', c, p, c - p, _chg_pct(c, p)])


def report_pl_ifrs18(f):
    X = _Fx(f)
    df, dt = _period(f)
    pdf, pdt = _prior(f, df, dt)
    cur, prev = _ifrs_parts(f, df, dt, X), _ifrs_parts(f, pdf, pdt, X)
    rows = []
    rc, rp = _stmt_section(rows, 'Revenue', cur['REVENUE'], prev['REVENUE'], 'Total revenue')
    cc, cp = _stmt_section(rows, 'Cost of sales', cur['COGS'], prev['COGS'], 'Total cost of sales')
    gc, gp = rc - cc, rp - cp
    _stmt_line(rows, 'Gross profit', gc, gp)
    oc, op = _stmt_section(rows, 'Operating expenses', cur['OPEX'], prev['OPEX'], 'Total operating expenses')
    opc, opp = gc - oc, gp - op
    _stmt_line(rows, 'Operating profit', opc, opp)
    ic, ip = _stmt_section(rows, 'Investing income and expenses', cur['INVESTING'], prev['INVESTING'],
                           'Total investing income and expenses')
    bc, bp = opc + ic, opp + ip
    _stmt_line(rows, 'Profit before financing and income taxes', bc, bp)
    fc, fp = _stmt_section(rows, 'Financing income and expenses', cur['FINANCING'], prev['FINANCING'],
                           'Total financing income and expenses')
    tc, tp = _stmt_section(rows, 'Income tax expense', cur['INCOME_TAX'], prev['INCOME_TAX'], 'Total income tax expense')
    nc, npv = bc + fc - tc, bp + fp - tp
    _stmt_line(rows, 'Profit for the year', nc, npv)
    return {'title': _ccy_title('Statement of Profit or Loss', X),
            'columns': ['Line', 'Account', f'{df} to {dt}', f'{pdf} to {pdt}', 'Change', 'Change %'], 'rows': rows,
            'summary': {'currency': X.ccy, 'revenue': rc, 'previous_revenue': rp, 'gross_profit': gc, 'operating_profit': opc,
                        'profit_for_year': nc, 'previous_profit_for_year': npv, 'income_tax': tc,
                        'margin_pct': _pct(nc, rc), 'period': f'{df} to {dt}', 'previous_period': f'{pdf} to {pdt}'}}


_PL_LABEL = {'REVENUE': 'Revenue', 'COGS': 'Cost of sales', 'OPEX': 'Operating expenses', 'INVESTING': 'Investing income and expenses',
             'FINANCING': 'Financing income and expenses', 'INCOME_TAX': 'Income tax expense'}


def report_pl_classification(f):
    """Which line of the statement each revenue and expense account lands on, so an accountant can check it."""
    order = list(_PL_LABEL)
    X = _Fx(f)
    df, dt = _period(f)
    bal = {a.id: abs(c - d) * X.f(a.company_id, dt)
           for a, (d, c) in svc._account_balances(f['company_ids'], df, dt, ('REVENUE', 'EXPENSE'), True).items()}
    accts = m.Account.objects.filter(company_id__in=f['company_ids'], account_type__in=('REVENUE', 'EXPENSE'), is_active=True) \
        .select_related('company').order_by('company__code', 'code')
    items = []
    for a in accts:
        sec, basis, review = _pl_section(a)
        items.append((order.index(sec), a.company.code, a.code, a.name, a.account_type.title(), _PL_LABEL[sec], basis, review,
                      q2(bal.get(a.id, D0))))
    items.sort(key=lambda x: (x[0], x[1], x[2]))
    rows = [[i[5], i[1], i[2], i[3], i[4], i[6], i[8], 'Please check' if i[7] else ''] for i in items]
    review = sum(1 for i in items if i[7])
    return {'title': 'Profit and Loss: Where Each Account Is Placed',
            'columns': ['Statement line', 'Entity', 'Code', 'Account', 'Type', 'How it was placed', 'Amount in the period', 'Check'],
            'rows': rows,
            'summary': {'accounts': len(rows), 'tagged': sum(1 for i in items if i[6] == 'Tagged'),
                        'by_name': sum(1 for i in items if i[6] == 'Name rule'),
                        'by_default': sum(1 for i in items if i[6] in ('Default', 'Account type')), 'to_check': review}}


def _bs_parts(f, on, X):
    sec = {'ASSET': _tally(), 'LIABILITY': _tally(), 'EQUITY': _tally()}
    earnings = D0
    for a, (d, c) in svc._account_balances(f['company_ids'], None, on, None, False).items():
        k = X.f(a.company_id, on)
        if a.account_type in sec and d != c:
            sec[a.account_type][a.name] += q2(((d - c) if a.account_type == 'ASSET' else (c - d)) * k)
        elif a.account_type in ('REVENUE', 'EXPENSE'):
            earnings += q2((c - d) * k)
    sec['EQUITY']['Current period earnings (unclosed)'] += earnings
    return sec


def report_balance_comparison(f):
    X = _Fx(f)
    df, dt = _period(f)
    _, pdt = _prior(f, df, dt)
    cur, prev = _bs_parts(f, dt, X), _bs_parts(f, pdt, X)
    rows, tot = [], {}
    for t, label in (('ASSET', 'Assets'), ('LIABILITY', 'Liabilities'), ('EQUITY', 'Equity')):
        tot[t] = _cmp_section(rows, label.upper(), cur[t], prev[t], f'Total {label.lower()}')
    return {'title': _ccy_title('Balance Sheet: Comparison', X),
            'columns': ['Section', 'Account', f'As at {dt}', f'As at {pdt}', 'Change', 'Change %'], 'rows': rows,
            'summary': {'currency': X.ccy, 'assets': tot['ASSET'][0], 'liabilities': tot['LIABILITY'][0], 'equity': tot['EQUITY'][0],
                        'previous_assets': tot['ASSET'][1], 'previous_liabilities': tot['LIABILITY'][1],
                        'previous_equity': tot['EQUITY'][1],
                        'balanced': tot['ASSET'][0] == tot['LIABILITY'][0] + tot['EQUITY'][0]}}


def _open_docs(f, X, as_of):
    """Open receivables ('in') and payables ('out'): (due_date, amount in reporting currency, party, kind)."""
    ids, out = f['company_ids'], []
    for i in m.SalesInvoice.objects.filter(company_id__in=ids, status__in=('POSTED', 'PART_PAID')).select_related('customer'):
        out.append((i.due_date or i.invoice_date, X.doc(i, i.outstanding, as_of), i.customer.name, 'in'))
    carried = m.TransporterInvoice.objects.exclude(expense=None).values_list('expense_id', flat=True)
    for M, who in ((m.PurchaseInvoice, 'supplier'), (m.TransporterInvoice, 'transporter')):
        for i in M.objects.filter(company_id__in=ids, status__in=('POSTED', 'PART_PAID')).select_related(who):
            out.append((i.due_date or i.invoice_date, X.doc(i, i.outstanding, as_of), getattr(i, who).name, 'out'))
    for e in m.Expense.objects.filter(company_id__in=ids, status='POSTED', payment_method='CREDIT').exclude(pk__in=carried):
        out.append((e.expense_date, X.doc(e, e.outstanding, as_of), e.payee or 'Expense payee', 'out'))
    return out


def report_cash_flow_forecast(f):
    X = _Fx(f)
    start = svc.today()
    days = max(7, min(int(_p(f).get('days') or 90), 365))
    nb = -(-days // 7)
    opening = D0
    for cid in f['company_ids']:
        co = X.company(cid)
        opening += sum((X.fn(cid, svc._gl_net(co, s, start), start) for s in ('CASH', 'BANK', 'MPESA', 'PETTY')), D0)
    buckets = [[D0, D0] for _ in range(nb + 1)]            # 0 = overdue / due now
    for due, amt, _, kind in _open_docs(f, X, start):
        due = _day(due)
        idx = 0 if due is None or due <= start else (due - start).days // 7 + 1
        if idx > nb:
            continue
        buckets[idx][0 if kind == 'in' else 1] += amt
    rows, cash = [['Opening cash', '', '', D0, D0, D0, opening]], opening
    for i, (cin, cout) in enumerate(buckets):
        cash += cin - cout
        if i == 0:
            rows.append(['Overdue / due now', '', start, cin, cout, cin - cout, cash])
        else:
            a = start + timedelta(days=(i - 1) * 7 + 1)
            rows.append([f'Week {i}', a, a + timedelta(days=6), cin, cout, cin - cout, cash])
    tin, tout = sum((b[0] for b in buckets), D0), sum((b[1] for b in buckets), D0)
    return {'title': _ccy_title(f'Cash Flow Forecast: next {days} days', X),
            'columns': ['Period', 'From', 'To', 'Collections', 'Payments', 'Net', 'Closing cash'], 'rows': rows,
            'summary': {'currency': X.ccy, 'opening_cash': opening, 'expected_collections': tin, 'expected_payments': tout,
                        'projected_cash': opening + tin - tout, 'lowest_cash': min((r[6] for r in rows[1:]), default=opening),
                        'basis': 'Open invoices and credit expenses by due date. No new sales or purchases are assumed.'}}


def report_fx_realized(f):
    X = _Fx(f)
    df, dt = _period(f)
    qs = m.PaymentAllocation.objects.filter(payment__company_id__in=f['company_ids'], payment__status='POSTED',
                                            payment__payment_date__gte=df, payment__payment_date__lte=dt) \
        .exclude(fx_gain_loss=0).select_related('payment__customer', 'payment__supplier', 'payment__transporter', 'sales_invoice',
                                                 'purchase_invoice', 'transporter_invoice', 'expense').order_by('payment__payment_date')
    rows, gain, loss = [], D0, D0
    for a in qs:
        p = a.payment
        v = X.fn(p.company_id, a.fx_gain_loss, p.payment_date)
        party = p.customer or p.supplier or p.transporter
        doc = a.sales_invoice or a.purchase_invoice or a.transporter_invoice or a.expense
        rows.append([p.payment_date, p.reference, party.name if party else (p.payee or ''), doc.reference if doc else '',
                     p.currency_id or '', v])
        if v > 0:
            gain += v
        else:
            loss += v
    return {'title': _ccy_title('Realised Exchange Gain / (Loss)', X),
            'columns': ['Date', 'Payment', 'Party', 'Document', 'Currency', 'Gain / (loss)'], 'rows': rows,
            'summary': {'currency': X.ccy, 'gains': gain, 'losses': loss, 'net': gain + loss, 'count': len(rows)}}


def report_fx_unrealized(f):
    X = _Fx(f)
    on = f['date_to']
    rows, total = [], D0
    for cid in f['company_ids']:
        co = X.company(cid)
        res = svc.revalue_foreign_balances(co, on, f['user'], post=False)
        for typ, ref, ccy, outstanding, booked, closing, gl in res['rows']:
            v = X.fn(cid, gl, on)
            total += v
            rows.append([co.code, 'Receivable' if typ == 'AR' else 'Payable', ref, ccy, outstanding, booked, closing, v])
    return {'title': _ccy_title(f'Unrealised Exchange Gain / (Loss) at {on}', X),
            'columns': ['Entity', 'Type', 'Document', 'Currency', 'Outstanding', 'Booked rate', 'Closing rate', 'Gain / (loss)'],
            'rows': rows, 'summary': {'currency': X.ccy, 'net': total, 'count': len(rows)}}


# ============================================================================================= 2. ACCOUNTS PAYABLE
def _payables(f, X):
    """Every open bill we owe, in reporting currency. Mirrors the AP aging rules."""
    p, as_of, ids = _p(f), f['date_to'], f['company_ids']
    only_sup, only_tr = p.get('supplier'), p.get('transporter')
    out = []

    def add(kind, party, d, ref, vref, bdate, due, shipment=''):
        o = X.doc(d, d.outstanding, as_of)
        if o == 0:
            return
        due_d = _day(due)
        out.append({'kind': kind, 'party': party, 'ref': ref, 'vref': vref, 'date': bdate, 'due': due_d,
                    'late': max((as_of - due_d).days, 0) if due_d else 0,
                    'total': X.doc(d, d.total, as_of), 'paid': X.doc(d, getattr(d, 'amount_paid', D0), as_of), 'out': o,
                    'status': d.status, 'shipment': shipment})

    if not only_tr:
        qs = m.PurchaseInvoice.objects.filter(company_id__in=ids, status__in=('POSTED', 'PART_PAID')).select_related('supplier')
        if only_sup:
            qs = qs.filter(supplier_id=only_sup)
        for i in qs:
            add('Supplier', i.supplier.name, i, i.reference, i.supplier_invoice_no, i.invoice_date, i.due_date or i.invoice_date)
    if not only_sup:
        qs = m.TransporterInvoice.objects.filter(company_id__in=ids, status__in=('POSTED', 'PART_PAID')) \
            .select_related('transporter', 'booking__shipment')
        if only_tr:
            qs = qs.filter(transporter_id=only_tr)
        for i in qs:
            sh = i.booking.shipment.reference if i.booking_id and i.booking.shipment_id else ''
            add('Haulier', i.transporter.name, i, i.reference, i.invoice_no, i.invoice_date, i.due_date or i.invoice_date, sh)
        if not only_tr:
            carried = m.TransporterInvoice.objects.exclude(expense=None).values_list('expense_id', flat=True)
            for e in m.Expense.objects.filter(company_id__in=ids, status='POSTED', payment_method='CREDIT').exclude(pk__in=carried) \
                    .select_related('shipment', 'category'):
                add('Other payee', e.payee or e.category.name, e, e.reference, e.receipt_no, e.expense_date, e.expense_date,
                    e.shipment.reference if e.shipment_id else '')
    return out


def report_vendor_balances(f):
    X = _Fx(f)
    g = defaultdict(lambda: {'n': 0, 'out': D0, 'late_amt': D0, 'max': 0})
    for r in _payables(f, X):
        a = g[(r['party'], r['kind'])]
        a['n'] += 1
        a['out'] += r['out']
        if r['late'] > 0:
            a['late_amt'] += r['out']
        a['max'] = max(a['max'], r['late'])
    total = sum((a['out'] for a in g.values()), D0)
    late = sum((a['late_amt'] for a in g.values()), D0)
    rows = [[k[0], k[1], a['n'], a['out'], a['late_amt'], a['max'], _pct(a['out'], total)]
            for k, a in sorted(g.items(), key=lambda x: -x[1]['out'])]
    if rows:
        rows.append(['TOTAL', '', sum(r[2] for r in rows), total, late, max(r[5] for r in rows), Decimal(100)])
    return {'title': _ccy_title(f'Vendor Balances as at {f["date_to"]}', X),
            'columns': ['Vendor', 'Type', 'Open bills', 'Outstanding', 'Overdue amount', 'Oldest (days overdue)', 'Share %'],
            'rows': rows, 'summary': {'currency': X.ccy, 'outstanding': total, 'overdue': late, 'vendors': len(g),
                                      'overdue_pct': _pct(late, total)}}


def report_unpaid_bills(f):
    X = _Fx(f)
    docs = sorted(_payables(f, X), key=lambda r: (-r['late'], r['party']))
    rows = [[r['party'], r['kind'], r['ref'], r['vref'], r['shipment'], r['date'], r['due'], r['late'], r['total'], r['paid'],
             r['out'], r['status']] for r in docs]
    tot = sum((r['out'] for r in docs), D0)
    if rows:
        rows.append(['TOTAL', '', '', '', '', '', '', '', sum((r['total'] for r in docs), D0), sum((r['paid'] for r in docs), D0), tot, ''])
    return {'title': _ccy_title(f'Unpaid Bills as at {f["date_to"]}', X),
            'columns': ['Vendor', 'Type', 'Our ref', 'Vendor invoice no', 'Shipment', 'Bill date', 'Due date', 'Days overdue',
                        'Total', 'Paid', 'Outstanding', 'Status'],
            'rows': rows, 'summary': {'currency': X.ccy, 'outstanding': tot, 'bills': len(docs),
                                      'overdue': sum((r['out'] for r in docs if r['late'] > 0), D0)}}


def report_ap_aging_detail(f):
    X = _Fx(f)
    rows, tot = [], [D0] * 5
    for r in sorted(_payables(f, X), key=lambda r: (r['party'], r['due'] or date.min)):
        b = 0 if r['late'] <= 0 else 1 if r['late'] <= 30 else 2 if r['late'] <= 60 else 3 if r['late'] <= 90 else 4
        cells = [D0] * 5
        cells[b] = r['out']
        tot[b] += r['out']
        rows.append([r['party'], r['ref'], r['vref'], r['due'], r['late'], *cells, r['out']])
    if rows:
        rows.append(['TOTAL', '', '', '', '', *tot, sum(tot, D0)])
    return {'title': _ccy_title(f'Accounts Payable Aging Detail as at {f["date_to"]}', X),
            'columns': ['Vendor', 'Our ref', 'Vendor invoice no', 'Due date', 'Days overdue', 'Current', '1-30', '31-60', '61-90', '90+', 'Total'],
            'rows': rows, 'summary': {'currency': X.ccy, 'total': sum(tot, D0), 'current': tot[0], 'over_30': sum(tot[2:], D0),
                                      'over_90': tot[4]}}


def report_purchases_by_vendor(f):
    X = _Fx(f)
    df, dt = _period(f)
    p, ids = _p(f), f['company_ids']
    g = defaultdict(lambda: {'n': 0, 'total': D0, 'paid': D0, 'out': D0})
    for M, who, kind in ((m.PurchaseInvoice, 'supplier', 'Supplier'), (m.TransporterInvoice, 'transporter', 'Haulier')):
        if (kind == 'Haulier' and p.get('supplier')) or (kind == 'Supplier' and p.get('transporter')):
            continue
        qs = M.objects.filter(company_id__in=ids, status__in=('POSTED', 'PART_PAID', 'PAID'),
                              invoice_date__gte=df, invoice_date__lte=dt).select_related(who)
        if p.get(who):
            qs = qs.filter(**{f'{who}_id': p[who]})
        for i in qs:
            a = g[(getattr(i, who).name, kind)]
            a['n'] += 1
            a['total'] += X.doc(i, i.total, i.invoice_date)
            a['paid'] += X.doc(i, i.amount_paid, i.invoice_date)
            a['out'] += X.doc(i, i.outstanding, i.invoice_date)
    total = sum((a['total'] for a in g.values()), D0)
    rows = [[k[0], k[1], a['n'], a['total'], a['paid'], a['out'], _pct(a['total'], total), q2(a['total'] / a['n'])]
            for k, a in sorted(g.items(), key=lambda x: -x[1]['total'])]
    if rows:
        n = sum(r[2] for r in rows)
        rows.append(['TOTAL', '', n, total, sum((r[4] for r in rows), D0), sum((r[5] for r in rows), D0), Decimal(100), q2(total / n)])
    return {'title': _ccy_title(f'Purchases by Vendor, {df} to {dt}', X),
            'columns': ['Vendor', 'Type', 'Bills', 'Total billed', 'Paid', 'Outstanding', 'Share %', 'Average bill'],
            'rows': rows, 'summary': {'currency': X.ccy, 'total': total, 'vendors': len(g), 'bills': sum(a['n'] for a in g.values())}}


def report_purchases_by_product(f):
    X = _Fx(f)
    df, dt = _period(f)
    qs = m.PurchaseInvoiceLine.objects.filter(invoice__company_id__in=f['company_ids'], invoice__status__in=('POSTED', 'PART_PAID', 'PAID'),
                                              invoice__invoice_date__gte=df, invoice__invoice_date__lte=dt) \
        .select_related('invoice', 'product')
    if f['product']:
        qs = qs.filter(product_id=f['product'])
    if _p(f).get('supplier'):
        qs = qs.filter(invoice__supplier_id=_p(f)['supplier'])
    g = defaultdict(lambda: {'litres': D0, 'spend': D0, 'bills': set(), 'sup': set()})
    for l in qs:
        a = g[l.product.name]
        a['litres'] += l.quantity
        a['spend'] += X.doc(l.invoice, l.line_total, l.invoice.invoice_date)
        a['bills'].add(l.invoice_id)
        a['sup'].add(l.invoice.supplier_id)
    total = sum((a['spend'] for a in g.values()), D0)
    rows = [[k, a['litres'], a['spend'], q2(a['spend'] / a['litres']) if a['litres'] else D0, len(a['bills']), len(a['sup']),
             _pct(a['spend'], total)] for k, a in sorted(g.items(), key=lambda x: -x[1]['spend'])]
    return {'title': _ccy_title(f'Purchases by Product, {df} to {dt}', X),
            'columns': ['Product', 'Litres', 'Spend', 'Average cost per litre', 'Bills', 'Suppliers', 'Share %'], 'rows': rows,
            'summary': {'currency': X.ccy, 'spend': total, 'litres': sum((a['litres'] for a in g.values()), D0)}}


def _po_lines(f):
    qs = m.PurchaseOrderLine.objects.filter(order__company_id__in=f['company_ids']).select_related('order__supplier', 'product')
    if _p(f).get('supplier'):
        qs = qs.filter(order__supplier_id=_p(f)['supplier'])
    if f['product']:
        qs = qs.filter(product_id=f['product'])
    return qs


def report_open_purchase_orders(f):
    X = _Fx(f)
    as_of = f['date_to']
    g = {}
    for l in _po_lines(f).filter(order__status__in=('APPROVED', 'PARTIALLY_RECEIVED')):
        o = l.order
        a = g.setdefault(o.id, {'o': o, 'prod': set(), 'ord': D0, 'rec': D0, 'val': D0, 'open_val': D0})
        open_q = max(l.quantity - l.received_quantity, D0)
        a['prod'].add(l.product.name)
        a['ord'] += l.quantity
        a['rec'] += l.received_quantity
        a['val'] += X.doc(o, l.line_total, o.order_date)
        a['open_val'] += X.doc(o, open_q * l.unit_price, o.order_date)
    rows = []
    for a in sorted(g.values(), key=lambda a: a['o'].order_date):
        o = a['o']
        rows.append([o.reference, o.supplier.name, o.order_date, ', '.join(sorted(a['prod'])), a['ord'], a['rec'],
                     max(a['ord'] - a['rec'], D0), a['val'], a['open_val'], (as_of - o.order_date).days, o.status])
    return {'title': _ccy_title('Open Purchase Orders', X),
            'columns': ['PO', 'Supplier', 'Order date', 'Product', 'Ordered L', 'Received L', 'Open L', 'Order value', 'Open value',
                        'Days open', 'Status'],
            'rows': rows, 'summary': {'currency': X.ccy, 'orders': len(rows), 'open_value': sum((r[8] for r in rows), D0),
                                      'open_litres': sum((r[6] for r in rows), D0)}}


def report_po_vs_actual(f):
    X = _Fx(f)
    df, dt = _period(f)
    g = {}
    for l in _po_lines(f).filter(order__order_date__gte=df, order__order_date__lte=dt).exclude(order__status__in=('DRAFT', 'CANCELLED')):
        o = l.order
        a = g.setdefault(o.id, {'o': o, 'ord': D0, 'rec': D0, 'val': D0, 'inv_q': D0, 'inv_v': D0})
        a['ord'] += l.quantity
        a['rec'] += l.received_quantity
        a['val'] += X.doc(o, l.line_total, o.order_date)
    for l in m.PurchaseInvoiceLine.objects.filter(po_line__order_id__in=list(g), invoice__status__in=('POSTED', 'PART_PAID', 'PAID')) \
            .select_related('invoice', 'po_line'):
        a = g[l.po_line.order_id]
        a['inv_q'] += l.quantity
        a['inv_v'] += X.doc(l.invoice, l.line_total, l.invoice.invoice_date)
    rows = []
    for a in sorted(g.values(), key=lambda a: a['o'].order_date):
        o = a['o']
        billed = bool(a['inv_q'])
        var = a['inv_v'] - a['val'] if billed else D0
        rows.append([o.reference, o.supplier.name, o.order_date, a['ord'], a['rec'], a['inv_q'], a['val'], a['inv_v'], var,
                     _chg_pct(a['inv_v'], a['val']) if billed and a['val'] else '', o.status])
    billed_rows = [r for r in rows if r[5]]
    return {'title': _ccy_title(f'Purchase Orders vs Actual Invoiced, {df} to {dt}', X),
            'columns': ['PO', 'Supplier', 'Order date', 'Ordered L', 'Received L', 'Invoiced L', 'PO value', 'Invoiced value', 'Variance',
                        'Variance %', 'Status'],
            'rows': rows, 'summary': {'currency': X.ccy, 'orders': len(rows), 'po_value': sum((r[6] for r in rows), D0),
                                      'invoiced': sum((r[7] for r in rows), D0), 'billed_orders': len(billed_rows),
                                      'variance': sum((r[8] for r in billed_rows), D0)}}


# ============================================================================================= trips (shared)
_NOT_TRIPS = ('DRAFT', 'AWAITING_APPROVAL', 'REJECTED', 'CANCELLED')


def _trips(f, df, dt):
    p = _p(f)
    qs = m.Shipment.objects.filter(company_id__in=f['company_ids']).exclude(status__in=_NOT_TRIPS) \
        .filter(Q(loading_date__gte=df, loading_date__lte=dt) |
                Q(loading_date__isnull=True, created_at__date__gte=df, created_at__date__lte=dt)) \
        .select_related('customer', 'product', 'vehicle', 'hired_truck', 'driver', 'transporter').order_by('-loading_date', '-id')
    for key, field in (('customer', 'customer_id'), ('product', 'product_id'), ('shipment', 'id')):
        if f.get(key):
            qs = qs.filter(**{field: f[key]})
    for key in ('transporter', 'driver', 'vehicle'):
        if p.get(key):
            qs = qs.filter(**{f'{key}_id': p[key]})
    return list(qs)


def _trip_facts(ships):
    ids = [s.id for s in ships]
    dl = {r['shipment_id']: r for r in m.ShipmentDelivery.objects.filter(shipment_id__in=ids, status='APPROVED')
          .values('shipment_id').annotate(q=Sum('delivered_quantity'), sh=Sum('shortage_litres'))}
    sheets = {}
    for s in m.ShipmentCostSheet.objects.filter(shipment_id__in=ids).order_by('shipment_id', 'version'):
        sheets[s.shipment_id] = s                      # the highest version wins
    return dl, sheets


def _trip_row(s, dl, sheets, X):
    d, cs = dl.get(s.id) or {}, sheets.get(s.id)
    on = s.loading_date or _day(s.created_at)
    rev = X.fn(s.company_id, cs.revenue, on) if cs else D0
    profit = X.fn(s.company_id, cs.contribution, on) if cs else D0
    loaded, delivered, short = s.loading_quantity or D0, d.get('q') or D0, d.get('sh') or D0
    cost = rev - profit
    ontime = ('Yes' if s.actual_delivery <= s.expected_delivery else 'No') if (s.actual_delivery and s.expected_delivery) else ''
    if s.truck_ownership == 'HIRED' and s.hired_truck_id:
        truck = f'{s.hired_truck.registration_number} ({s.transporter.name})' if s.transporter_id else s.hired_truck.registration_number
        driver = (s.driver.full_name if s.driver_id else s.hired_truck.driver_name) or 'Unassigned'
    else:
        truck = s.vehicle.registration_number if s.vehicle_id else ''
        driver = s.driver.full_name if s.driver_id else 'Unassigned'
    return {'s': s, 'on': on, 'truck': truck, 'driver': driver, 'transit': _days_between(s.dispatched_at, s.actual_delivery),
            'ontime': ontime, 'loaded': loaded, 'delivered': delivered, 'short': short, 'short_pct': _pct(short, loaded),
            'rev': rev, 'cost': cost, 'profit': profit, 'margin': _pct(profit, rev),
            'cpl': q2(cost / delivered) if delivered else D0}


def _acc(a, r):
    """Add one trip's numbers to a running tally."""
    a['n'] += 1
    for k in ('rev', 'cost', 'profit', 'delivered', 'short', 'loaded'):
        a[k] += r[k]
    if r['transit'] is not None:
        a['tn'] += 1
        a['td'] += r['transit']
    if r['ontime']:
        a['on_n'] += 1
        if r['ontime'] == 'Yes':
            a['on_y'] += 1


def report_trip_performance(f):
    X = _Fx(f)
    df, dt = _period(f)
    ships = _trips(f, df, dt)
    dl, sheets = _trip_facts(ships)
    rows, t = [], _tally()
    for s in ships:
        r = _trip_row(s, dl, sheets, X)
        rows.append([s.reference, r['on'], s.customer.name if s.customer_id else '', s.product.name, r['truck'], r['driver'],
                     f'{s.origin or "-"} to {s.destination or "-"}', s.distance_km or D0,
                     r['transit'] if r['transit'] is not None else '', r['ontime'], r['loaded'], r['delivered'], r['short_pct'],
                     r['rev'], r['cost'], r['profit'], r['margin'], r['cpl'], s.status])
        for k in ('rev', 'cost', 'profit', 'delivered', 'short', 'loaded'):
            t[k] += r[k]
    return {'title': _ccy_title(f'Trip Performance, {df} to {dt}', X),
            'columns': ['Shipment', 'Loading date', 'Customer', 'Product', 'Truck', 'Driver', 'Route', 'Distance km', 'Transit days',
                        'On time', 'Loaded L', 'Delivered L', 'Shortage %', 'Revenue', 'Total cost', 'Profit', 'Margin %',
                        'Cost per L', 'Status'],
            'rows': rows, 'summary': {'currency': X.ccy, 'trips': len(rows), 'revenue': t['rev'], 'cost': t['cost'], 'profit': t['profit'],
                                      'margin_pct': _pct(t['profit'], t['rev']), 'delivered_litres': t['delivered'],
                                      'shortage_pct': _pct(t['short'], t['loaded'])}}


def report_trip_trend(f):
    X = _Fx(f)
    df, dt = _period(f)
    ships = _trips(f, df, dt)
    dl, sheets = _trip_facts(ships)
    g = {k: _tally() for k in _months(df, dt)}
    for s in ships:
        r = _trip_row(s, dl, sheets, X)
        _acc(g.setdefault(_month(r['on']), _tally()), r)
    rows = [[k, int(a['n']), a['delivered'], a['rev'], a['cost'], a['profit'], _pct(a['profit'], a['rev']),
             q2(a['td'] / a['tn']) if a['tn'] else D0, _pct(a['on_y'], a['on_n']) if a['on_n'] else '', _pct(a['short'], a['loaded'])]
            for k, a in sorted(g.items())]
    return {'title': _ccy_title(f'Trip Trend by Month, {df} to {dt}', X),
            'columns': ['Month', 'Trips', 'Delivered L', 'Revenue', 'Total cost', 'Profit', 'Margin %', 'Avg transit days',
                        'On-time %', 'Shortage %'],
            'rows': rows, 'summary': {'currency': X.ccy, 'trips': sum(r[1] for r in rows), 'revenue': sum((r[3] for r in rows), D0),
                                      'profit': sum((r[5] for r in rows), D0)}}


def report_driver_performance(f):
    X = _Fx(f)
    df, dt = _period(f)
    ships = _trips(f, df, dt)
    dl, sheets = _trip_facts(ships)
    g, kind = defaultdict(_tally), {}
    for s in ships:
        r = _trip_row(s, dl, sheets, X)
        kind[r['driver']] = 'Hired' if s.truck_ownership == 'HIRED' else 'Own fleet'
        g[r['driver']]['km'] += s.distance_km or D0
        _acc(g[r['driver']], r)
    rows = [[k, kind[k], int(a['n']), a['km'], a['delivered'], q2(a['td'] / a['tn']) if a['tn'] else D0,
             _pct(a['on_y'], a['on_n']) if a['on_n'] else '', a['short'], _pct(a['short'], a['loaded']), a['rev'], a['profit'],
             _pct(a['profit'], a['rev'])] for k, a in sorted(g.items(), key=lambda x: -x[1]['n'])]
    return {'title': _ccy_title(f'Driver Performance, {df} to {dt}', X),
            'columns': ['Driver', 'Fleet', 'Trips', 'Distance km', 'Delivered L', 'Avg transit days', 'On-time %', 'Shortage L',
                        'Shortage %', 'Revenue', 'Profit', 'Margin %'],
            'rows': rows, 'summary': {'currency': X.ccy, 'drivers': len(rows), 'trips': sum(r[2] for r in rows)}}


# ============================================================================================= 3. HAULIER
def _booking_money(books, X):
    """Per booking: hire, costs we paid (deducted), invoiced, paid, owed, all in reporting currency."""
    ids = [b.id for b in books]
    bk = {b.id: b for b in books}
    by = {b.id: {'hire': X.doc(b, b.total_charge, b.booking_date), 'ded': D0, 'inv': D0, 'paid': D0, 'owed': D0} for b in books}
    for e in m.Expense.objects.filter(haulier_booking_id__in=ids, status__in=('POSTED', 'PAID')):
        b = bk[e.haulier_booking_id]
        by[b.id]['ded'] += X.doc(b, e.deducted_amount, b.booking_date)
    for i in m.TransporterInvoice.objects.filter(booking_id__in=ids).exclude(status__in=('DRAFT', 'CANCELLED')):
        a = by[i.booking_id]
        a['inv'] += X.doc(i, i.total, i.invoice_date)
        a['paid'] += X.doc(i, i.amount_paid, i.invoice_date)
        a['owed'] += X.doc(i, i.outstanding, i.invoice_date)
    return by


def report_haulier_performance(f):
    X = _Fx(f)
    df, dt = _period(f)
    ships = [s for s in _trips(f, df, dt) if s.transporter_id]
    dl, _ = _trip_facts(ships)
    books = list(m.TransportBooking.objects.filter(shipment_id__in=[s.id for s in ships]).exclude(status='CANCELLED')
                 .select_related('transporter'))
    money = _booking_money(books, X)
    g, name = defaultdict(_tally), {}
    for s in ships:
        a, d = g[s.transporter_id], dl.get(s.id) or {}
        name[s.transporter_id] = s.transporter.name
        a['n'] += 1
        a['loaded'] += s.loading_quantity or D0
        a['delivered'] += d.get('q') or D0
        a['short'] += d.get('sh') or D0
        t = _days_between(s.dispatched_at, s.actual_delivery)
        if t is not None:
            a['tn'] += 1
            a['td'] += t
        if s.actual_delivery and s.expected_delivery:
            a['on_n'] += 1
            if s.actual_delivery <= s.expected_delivery:
                a['on_y'] += 1
    for b in books:
        name[b.transporter_id] = b.transporter.name
        for k in ('hire', 'ded', 'inv', 'paid', 'owed'):
            g[b.transporter_id][k] += money[b.id][k]
    rows = []
    for tid, a in sorted(g.items(), key=lambda x: -x[1]['hire']):
        net = a['hire'] - a['ded']
        rows.append([name[tid], int(a['n']), a['delivered'], a['hire'], a['ded'], net, a['inv'], a['paid'], a['owed'],
                     q2(net / a['delivered']) if a['delivered'] else D0, q2(a['td'] / a['tn']) if a['tn'] else D0,
                     _pct(a['on_y'], a['on_n']) if a['on_n'] else '', a['short'], _pct(a['short'], a['loaded'])])
    body = list(rows)
    if rows:
        tot = lambda i: sum((r[i] for r in body), D0)
        rows.append(['TOTAL', sum(r[1] for r in body), tot(2), tot(3), tot(4), tot(5), tot(6), tot(7), tot(8),
                     q2(tot(5) / tot(2)) if tot(2) else D0, '', '', tot(12), ''])
    return {'title': _ccy_title(f'Haulier Performance, {df} to {dt}', X),
            'columns': ['Haulier', 'Trips', 'Delivered L', 'Hire charged', 'Costs we paid', 'Net hire', 'Invoiced', 'Paid', 'Owed',
                        'Net cost per L', 'Avg transit days', 'On-time %', 'Shortage L', 'Shortage %'],
            'rows': rows, 'summary': {'currency': X.ccy, 'hauliers': len(body), 'trips': sum(r[1] for r in body),
                                      'hire': sum((r[3] for r in body), D0), 'net_hire': sum((r[5] for r in body), D0),
                                      'owed': sum((r[8] for r in body), D0)}}


def report_haulier_trips(f):
    X = _Fx(f)
    df, dt = _period(f)
    p = _p(f)
    qs = m.TransportBooking.objects.filter(company_id__in=f['company_ids'], booking_date__gte=df, booking_date__lte=dt) \
        .exclude(status='CANCELLED').select_related('truck', 'transporter', 'shipment').order_by('-booking_date', '-id')
    if p.get('transporter'):
        qs = qs.filter(transporter_id=p['transporter'])
    if f['shipment']:
        qs = qs.filter(shipment_id=f['shipment'])
    books = list(qs)
    money = _booking_money(books, X)
    dl, _ = _trip_facts([b.shipment for b in books if b.shipment_id])
    rows = []
    for b in books:
        s, mo = b.shipment, money[b.id]
        d = (dl.get(s.id) or {}) if s else {}
        loaded = ((s.loading_quantity if s else None) or b.quantity) or D0
        t = _days_between(s.dispatched_at, s.actual_delivery) if s else None
        on = ('Yes' if s.actual_delivery <= s.expected_delivery else 'No') if (s and s.actual_delivery and s.expected_delivery) else ''
        rows.append([b.reference, s.reference if s else '', b.transporter.name, b.truck.registration_number, b.driver_name,
                     _day(s.dispatched_at) if s and s.dispatched_at else '', _day(s.actual_delivery) if s and s.actual_delivery else '',
                     t if t is not None else '', on, loaded, d.get('q') or D0, _pct(d.get('sh') or D0, loaded), mo['hire'], mo['ded'],
                     mo['hire'] - mo['ded'], mo['paid'], mo['owed'], b.status])
    return {'title': _ccy_title(f'Haulier Trips, {df} to {dt}', X),
            'columns': ['Booking', 'Shipment', 'Haulier', 'Truck', 'Driver', 'Dispatched', 'Delivered', 'Transit days', 'On time',
                        'Loaded L', 'Delivered L', 'Shortage %', 'Hire', 'Costs we paid', 'Net hire', 'Paid', 'Owed', 'Status'],
            'rows': rows, 'summary': {'currency': X.ccy, 'trips': len(rows), 'hire': sum((r[12] for r in rows), D0),
                                      'net_hire': sum((r[14] for r in rows), D0), 'owed': sum((r[16] for r in rows), D0)}}


# ============================================================================================= 4. EXPENSES
def _expenses(f, X, df, dt):
    p = _p(f)
    qs = m.Expense.objects.filter(company_id__in=f['company_ids'], status__in=('POSTED', 'PAID'), internal_charge=False,
                                  expense_date__gte=df, expense_date__lte=dt) \
        .select_related('category', 'vehicle', 'supplier', 'transporter', 'shipment__customer', 'shipment__product')
    if f['shipment']:
        qs = qs.filter(shipment_id=f['shipment'])
    if f['product']:
        qs = qs.filter(shipment__product_id=f['product'])
    for key in ('vehicle', 'supplier', 'transporter'):
        if p.get(key):
            qs = qs.filter(**{f'{key}_id': p[key]})
    if p.get('category'):
        qs = qs.filter(Q(category_id=p['category']) | Q(category__group=p['category']))
    out = []
    for e in qs:
        amt = X.fn(e.company_id, e.functional_total, e.expense_date)
        if amt:
            out.append((e, amt))
    return out


def _payee(e):
    if e.payee:
        return e.payee, 'Payee'
    if e.supplier_id:
        return e.supplier.name, 'Supplier'
    if e.transporter_id:
        return e.transporter.name, 'Haulier'
    return e.category.name, 'Other'


def report_expense_by_category(f):
    X = _Fx(f)
    df, dt = _period(f)
    g, meta = defaultdict(lambda: {'n': 0, 'amt': D0}), {}
    for e, amt in _expenses(f, X, df, dt):
        g[e.category_id]['n'] += 1
        g[e.category_id]['amt'] += amt
        meta[e.category_id] = e.category
    total = sum((a['amt'] for a in g.values()), D0)
    rows = [[meta[k].group.title(), meta[k].name, a['n'], a['amt'], _pct(a['amt'], total), q2(a['amt'] / a['n']),
             'Cost of sales' if meta[k].in_cogs else 'Operating'] for k, a in sorted(g.items(), key=lambda x: -x[1]['amt'])]
    if rows:
        n = sum(r[2] for r in rows)
        rows.append(['TOTAL', '', n, total, Decimal(100), q2(total / n), ''])
    return {'title': _ccy_title(f'Expenses by Category, {df} to {dt}', X),
            'columns': ['Group', 'Category', 'Count', 'Amount', 'Share %', 'Average', 'Treated as'], 'rows': rows,
            'summary': {'currency': X.ccy, 'total': total, 'count': sum(a['n'] for a in g.values()), 'categories': len(g)}}


def report_expense_by_payee(f):
    X = _Fx(f)
    df, dt = _period(f)
    g = defaultdict(lambda: {'n': 0, 'amt': D0, 'last': None})
    for e, amt in _expenses(f, X, df, dt):
        a = g[_payee(e)]
        a['n'] += 1
        a['amt'] += amt
        a['last'] = max(a['last'], e.expense_date) if a['last'] else e.expense_date
    total = sum((a['amt'] for a in g.values()), D0)
    rows = [[k[0], k[1], a['n'], a['amt'], _pct(a['amt'], total), q2(a['amt'] / a['n']), a['last']]
            for k, a in sorted(g.items(), key=lambda x: -x[1]['amt'])]
    return {'title': _ccy_title(f'Expenses by Payee, {df} to {dt}', X),
            'columns': ['Payee', 'Type', 'Count', 'Amount', 'Share %', 'Average', 'Last paid'], 'rows': rows,
            'summary': {'currency': X.ccy, 'total': total, 'payees': len(g)}}


def report_expense_trend(f):
    X = _Fx(f)
    df, dt = _period(f)
    groups = [g for g, _ in m.ExpenseCategory._meta.get_field('group').choices] or \
        ['PROCUREMENT', 'TRANSPORT', 'BORDER', 'DELIVERY', 'ADMIN', 'FINANCE']
    mon = {k: _tally() for k in _months(df, dt)}
    for e, amt in _expenses(f, X, df, dt):
        mon.setdefault(_month(e.expense_date), _tally())[e.category.group] += amt
    rows, prev = [], None
    for k, a in sorted(mon.items()):
        tot = sum((a[g] for g in groups), D0)
        rows.append([k, *[a[g] for g in groups], tot, _chg_pct(tot, prev) if prev is not None else ''])
        prev = tot
    return {'title': _ccy_title(f'Expense Trend by Month, {df} to {dt}', X),
            'columns': ['Month', *[g.title() for g in groups], 'Total', 'Change %'], 'rows': rows,
            'summary': {'currency': X.ccy, 'total': sum((r[-2] for r in rows), D0), 'months': len(rows)}}


def report_expense_by_shipment(f):
    X = _Fx(f)
    df, dt = _period(f)
    g, ship = defaultdict(lambda: {'n': 0, 'amt': D0}), {}
    for e, amt in _expenses(f, X, df, dt):
        k = e.shipment_id or 0
        g[k]['n'] += 1
        g[k]['amt'] += amt
        if e.shipment_id:
            ship[k] = e.shipment
    rows = []
    for k, a in sorted(g.items(), key=lambda x: -x[1]['amt']):
        s = ship.get(k)
        litres = (s.loading_quantity if s else None) or D0
        rows.append([s.reference if s else 'No shipment (general)', s.customer.name if s and s.customer_id else '',
                     s.product.name if s else '', a['n'], a['amt'], litres, q2(a['amt'] / litres) if litres else D0])
    return {'title': _ccy_title(f'Expenses by Shipment, {df} to {dt}', X),
            'columns': ['Shipment', 'Customer', 'Product', 'Expenses', 'Amount', 'Litres loaded', 'Cost per L'], 'rows': rows,
            'summary': {'currency': X.ccy, 'total': sum((r[4] for r in rows), D0), 'shipments': len(ship)}}


def report_expense_by_vehicle(f):
    X = _Fx(f)
    df, dt = _period(f)
    g, veh = defaultdict(lambda: {'n': 0, 'amt': D0}), {}
    for e, amt in _expenses(f, X, df, dt):
        if e.vehicle_id:
            g[e.vehicle_id]['n'] += 1
            g[e.vehicle_id]['amt'] += amt
            veh[e.vehicle_id] = e.vehicle
    trips = defaultdict(int)
    for s in m.Shipment.objects.filter(company_id__in=f['company_ids'], vehicle_id__in=list(g), loading_date__gte=df,
                                       loading_date__lte=dt).exclude(status__in=_NOT_TRIPS):
        trips[s.vehicle_id] += 1
    total = sum((a['amt'] for a in g.values()), D0)
    rows = [[veh[k].registration_number, veh[k].truck_type or veh[k].make, a['n'], a['amt'], _pct(a['amt'], total), trips[k],
             q2(a['amt'] / trips[k]) if trips[k] else D0] for k, a in sorted(g.items(), key=lambda x: -x[1]['amt'])]
    return {'title': _ccy_title(f'Expenses by Vehicle, {df} to {dt}', X),
            'columns': ['Vehicle', 'Type', 'Expenses', 'Amount', 'Share %', 'Trips', 'Cost per trip'], 'rows': rows,
            'summary': {'currency': X.ccy, 'total': total, 'vehicles': len(g)}}


# ============================================================================================= 5. RECEIVABLES AND SALES
AR_STATUS = ('POSTED', 'PART_PAID')
SOLD_STATUS = ('POSTED', 'PART_PAID', 'PAID')


# ----------------------------------------------------------------------------------------------------- receivables
def _receivables(f, X):
    """Every open sales invoice, in reporting currency, as at f['date_to']."""
    as_of, out = f['date_to'], []
    qs = m.SalesInvoice.objects.filter(company_id__in=f['company_ids'], status__in=AR_STATUS).select_related('customer', 'sales_order')
    if f['customer']:
        qs = qs.filter(customer_id=f['customer'])
    for i in qs:
        o = X.doc(i, i.outstanding, as_of)
        if o == 0:
            continue
        due = _day(i.due_date or i.invoice_date)
        out.append({'cust': i.customer, 'ref': i.reference, 'order': i.sales_order.reference if i.sales_order_id else '',
                    'date': i.invoice_date, 'due': due, 'late': max((as_of - due).days, 0) if due else 0,
                    'total': X.doc(i, i.total, as_of), 'settled': X.doc(i, (i.amount_paid or D0) + (i.amount_credited or D0), as_of),
                    'out': o, 'status': i.status})
    return out


def report_customer_balances(f):
    X = _Fx(f)
    as_of = f['date_to']
    g = defaultdict(lambda: {'n': 0, 'out': D0, 'late_amt': D0, 'max': 0})
    cust = {}
    for r in _receivables(f, X):
        a = g[r['cust'].id]
        cust[r['cust'].id] = r['cust']
        a['n'] += 1
        a['out'] += r['out']
        if r['late'] > 0:
            a['late_amt'] += r['out']
        a['max'] = max(a['max'], r['late'])
    total = sum((a['out'] for a in g.values()), D0)
    late = sum((a['late_amt'] for a in g.values()), D0)
    rows = []
    for cid, a in sorted(g.items(), key=lambda x: -x[1]['out']):
        c = cust[cid]
        limit = X.fn(c.company_id, c.credit_limit, as_of)
        rows.append([c.name, a['n'], a['out'], a['late_amt'], a['max'], limit, _pct(a['out'], limit) if limit else '', c.status.title().replace('_', ' ')])
    if rows:
        rows.append(['TOTAL', sum(r[1] for r in rows), total, late, max(r[4] for r in rows), '', '', ''])
    over = sum(1 for r in rows[:-1] if r[6] != '' and r[6] > 100)
    return {'title': _ccy_title(f'Customer Balances as at {as_of}', X),
            'columns': ['Customer', 'Open invoices', 'Outstanding', 'Overdue amount', 'Oldest (days overdue)', 'Credit limit', 'Limit used %', 'Status'],
            'rows': rows, 'summary': {'currency': X.ccy, 'outstanding': total, 'overdue': late, 'overdue_pct': _pct(late, total),
                                      'customers': len(g), 'over_limit': over}}


def report_open_invoices(f):
    X = _Fx(f)
    docs = sorted(_receivables(f, X), key=lambda r: (-r['late'], r['cust'].name))
    rows = [[r['cust'].name, r['ref'], r['order'], r['date'], r['due'], r['late'], r['total'], r['settled'], r['out'], r['status']] for r in docs]
    tot = sum((r['out'] for r in docs), D0)
    if rows:
        rows.append(['TOTAL', '', '', '', '', '', sum((r['total'] for r in docs), D0), sum((r['settled'] for r in docs), D0), tot, ''])
    return {'title': _ccy_title(f'Open Invoices as at {f["date_to"]}', X),
            'columns': ['Customer', 'Invoice', 'Sales order', 'Invoice date', 'Due date', 'Days overdue', 'Total', 'Paid / credited', 'Outstanding', 'Status'],
            'rows': rows, 'summary': {'currency': X.ccy, 'outstanding': tot, 'invoices': len(docs),
                                      'overdue': sum((r['out'] for r in docs if r['late'] > 0), D0)}}


def report_ar_aging_detail(f):
    X = _Fx(f)
    rows, tot = [], [D0] * 5
    for r in sorted(_receivables(f, X), key=lambda r: (r['cust'].name, r['due'] or date.min)):
        b = 0 if r['late'] <= 0 else 1 if r['late'] <= 30 else 2 if r['late'] <= 60 else 3 if r['late'] <= 90 else 4
        cells = [D0] * 5
        cells[b] = r['out']
        tot[b] += r['out']
        rows.append([r['cust'].name, r['ref'], r['due'], r['late'], *cells, r['out']])
    if rows:
        rows.append(['TOTAL', '', '', '', *tot, sum(tot, D0)])
    return {'title': _ccy_title(f'Receivables Aging Detail as at {f["date_to"]}', X),
            'columns': ['Customer', 'Invoice', 'Due date', 'Days overdue', 'Current', '1-30', '31-60', '61-90', '90+', 'Total'],
            'rows': rows, 'summary': {'currency': X.ccy, 'total': sum(tot, D0), 'current': tot[0], 'over_30': sum(tot[2:], D0), 'over_90': tot[4]}}


def report_customer_receipts(f):
    X = _Fx(f)
    df, dt = _period(f)
    qs = m.Payment.objects.filter(company_id__in=f['company_ids'], direction='RECEIPT', status='POSTED', party_type='CUSTOMER',
                                  payment_date__gte=df, payment_date__lte=dt).select_related('customer').order_by('-payment_date', '-id')
    if f['customer']:
        qs = qs.filter(customer_id=f['customer'])
    rows, by = [], _tally()
    for p in qs:
        amt = X.doc(p, p.amount, p.payment_date)
        alloc = X.doc(p, p.allocated_amount, p.payment_date)
        by[p.method] += amt
        rows.append([p.payment_date, p.reference, p.customer.name if p.customer_id else '', p.method.title(),
                     p.mpesa_reference or p.bank_reference, p.purpose.title().replace('_', ' '), amt, alloc, amt - alloc])
    total, n = sum((r[6] for r in rows), D0), len(rows)
    if rows:
        rows.append(['TOTAL', '', '', '', '', '', total, sum((r[7] for r in rows), D0), sum((r[8] for r in rows), D0)])
    return {'title': _ccy_title(f'Customer Receipts, {df} to {dt}', X),
            'columns': ['Date', 'Receipt', 'Customer', 'Method', 'Reference', 'Purpose', 'Amount', 'Applied to invoices', 'Not yet applied'],
            'rows': rows, 'summary': {'currency': X.ccy, 'received': total, 'count': n, 'unapplied': sum((r[8] for r in rows[:-1]), D0) if rows else D0,
                                      'bank': by['BANK'], 'mpesa': by['MPESA'], 'cash': by['CASH']}}


# ----------------------------------------------------------------------------------------------------- sales analysis
def _sold(f):
    qs = m.SalesInvoice.objects.filter(company_id__in=f['company_ids'], status__in=SOLD_STATUS) \
        .select_related('customer', 'sales_order').prefetch_related('lines__product', 'lines__shipment')
    df, dt = _period(f)
    qs = qs.filter(invoice_date__gte=df, invoice_date__lte=dt)
    if f['customer']:
        qs = qs.filter(customer_id=f['customer'])
    if f['product']:
        qs = qs.filter(lines__product_id=f['product']).distinct()
    return qs


def report_sales_by_customer(f):
    X = _Fx(f)
    df, dt = _period(f)
    g = defaultdict(lambda: {'n': 0, 'litres': D0, 'sales': D0, 'out': D0, 'paid': D0})
    for i in _sold(f):
        a = g[i.customer.name]
        a['n'] += 1
        for l in i.lines.all():
            if f['product'] and str(l.product_id) != str(f['product']):
                continue
            a['litres'] += l.quantity
            a['sales'] += X.doc(i, l.line_total, i.invoice_date)
        a['out'] += X.doc(i, i.outstanding, i.invoice_date)
        a['paid'] += X.doc(i, i.amount_paid, i.invoice_date)
    total = sum((a['sales'] for a in g.values()), D0)
    rows = [[k, a['n'], a['litres'], a['sales'], q2(a['sales'] / a['litres']) if a['litres'] else D0, a['paid'], a['out'], _pct(a['sales'], total)]
            for k, a in sorted(g.items(), key=lambda x: -x[1]['sales'])]
    if rows:
        lit = sum((r[2] for r in rows), D0)
        rows.append(['TOTAL', sum(r[1] for r in rows), lit, total, q2(total / lit) if lit else D0, sum((r[5] for r in rows), D0),
                     sum((r[6] for r in rows), D0), Decimal(100)])
    return {'title': _ccy_title(f'Sales by Customer, {df} to {dt}', X),
            'columns': ['Customer', 'Invoices', 'Litres', 'Sales (before tax)', 'Average price per L', 'Paid', 'Outstanding', 'Share %'],
            'rows': rows, 'summary': {'currency': X.ccy, 'sales': total, 'customers': len(g), 'invoices': sum(a['n'] for a in g.values()),
                                      'litres': sum((a['litres'] for a in g.values()), D0)}}


def report_sales_by_product(f):
    X = _Fx(f)
    df, dt = _period(f)
    g = defaultdict(lambda: {'litres': D0, 'sales': D0, 'inv': set(), 'cust': set()})
    for i in _sold(f):
        for l in i.lines.all():
            if f['product'] and str(l.product_id) != str(f['product']):
                continue
            a = g[l.product.name]
            a['litres'] += l.quantity
            a['sales'] += X.doc(i, l.line_total, i.invoice_date)
            a['inv'].add(i.id)
            a['cust'].add(i.customer_id)
    total = sum((a['sales'] for a in g.values()), D0)
    rows = [[k, a['litres'], a['sales'], q2(a['sales'] / a['litres']) if a['litres'] else D0, len(a['inv']), len(a['cust']), _pct(a['sales'], total)]
            for k, a in sorted(g.items(), key=lambda x: -x[1]['sales'])]
    return {'title': _ccy_title(f'Sales by Product, {df} to {dt}', X),
            'columns': ['Product', 'Litres', 'Sales (before tax)', 'Average price per L', 'Invoices', 'Customers', 'Share %'], 'rows': rows,
            'summary': {'currency': X.ccy, 'sales': total, 'litres': sum((a['litres'] for a in g.values()), D0)}}


def report_sales_by_destination(f):
    """Sales by ship-to: where the fuel was delivered (shipment destination, else the order's delivery location)."""
    X = _Fx(f)
    df, dt = _period(f)
    g = defaultdict(lambda: {'litres': D0, 'sales': D0, 'cust': set(), 'trips': set()})
    for i in _sold(f):
        for l in i.lines.all():
            if f['product'] and str(l.product_id) != str(f['product']):
                continue
            where = (l.shipment.destination if l.shipment_id and l.shipment.destination else '') or \
                    (i.sales_order.delivery_location if i.sales_order_id and i.sales_order.delivery_location else '') or 'Not recorded'
            a = g[where]
            a['litres'] += l.quantity
            a['sales'] += X.doc(i, l.line_total, i.invoice_date)
            a['cust'].add(i.customer_id)
            if l.shipment_id:
                a['trips'].add(l.shipment_id)
    total = sum((a['sales'] for a in g.values()), D0)
    rows = [[k, a['litres'], a['sales'], q2(a['sales'] / a['litres']) if a['litres'] else D0, len(a['trips']), len(a['cust']), _pct(a['sales'], total)]
            for k, a in sorted(g.items(), key=lambda x: -x[1]['sales'])]
    return {'title': _ccy_title(f'Sales by Delivery Location, {df} to {dt}', X),
            'columns': ['Delivered to', 'Litres', 'Sales (before tax)', 'Average price per L', 'Trips', 'Customers', 'Share %'], 'rows': rows,
            'summary': {'currency': X.ccy, 'sales': total, 'locations': len(g)}}


def _order_lines(f):
    qs = m.SalesOrderLine.objects.filter(order__company_id__in=f['company_ids']).exclude(order__status__in=('DRAFT', 'CANCELLED')) \
        .select_related('order__customer', 'product')
    if f['customer']:
        qs = qs.filter(order__customer_id=f['customer'])
    if f['product']:
        qs = qs.filter(product_id=f['product'])
    return qs


def report_open_sales_orders(f):
    X = _Fx(f)
    as_of = f['date_to']
    g = {}
    for l in _order_lines(f).filter(order__status__in=('APPROVED', 'IN_FULFILMENT')):
        o = l.order
        a = g.setdefault(o.id, {'o': o, 'prod': set(), 'ord': D0, 'del': D0, 'inv': D0, 'val': D0, 'open_val': D0})
        a['prod'].add(l.product.name)
        a['ord'] += l.quantity
        a['del'] += l.delivered_quantity
        a['inv'] += l.invoiced_quantity
        a['val'] += X.doc(o, l.line_total, o.order_date)
        a['open_val'] += X.doc(o, max(l.quantity - l.delivered_quantity, D0) * l.unit_price, o.order_date)
    rows = []
    for a in sorted(g.values(), key=lambda a: a['o'].order_date):
        o = a['o']
        rows.append([o.reference, o.customer.name, o.order_date, o.required_date or '', ', '.join(sorted(a['prod'])), a['ord'], a['del'],
                     max(a['ord'] - a['del'], D0), a['val'], a['open_val'], (as_of - o.order_date).days, o.status.title().replace('_', ' ')])
    return {'title': _ccy_title('Open Sales Orders', X),
            'columns': ['Order', 'Customer', 'Order date', 'Required by', 'Product', 'Ordered L', 'Delivered L', 'Still to deliver L', 'Order value',
                        'Value still to deliver', 'Days open', 'Status'],
            'rows': rows, 'summary': {'currency': X.ccy, 'orders': len(rows), 'open_value': sum((r[9] for r in rows), D0),
                                      'open_litres': sum((r[7] for r in rows), D0)}}


def report_unbilled_deliveries(f):
    """Fuel delivered but not yet invoiced: money we have earned and not billed."""
    X = _Fx(f)
    as_of = f['date_to']
    rows = []
    for l in _order_lines(f):
        gap = l.delivered_quantity - l.invoiced_quantity
        if gap <= 0:
            continue
        o = l.order
        rows.append([o.reference, o.customer.name, l.product.name, l.delivered_quantity, l.invoiced_quantity, gap, l.unit_price,
                     X.doc(o, gap * l.unit_price, as_of), (as_of - o.order_date).days])
    rows.sort(key=lambda r: -r[7])
    return {'title': _ccy_title('Delivered but Not Yet Invoiced', X),
            'columns': ['Sales order', 'Customer', 'Product', 'Delivered L', 'Invoiced L', 'Not invoiced L', 'Unit price', 'Value to invoice', 'Order age (days)'],
            'rows': rows, 'summary': {'currency': X.ccy, 'value': sum((r[7] for r in rows), D0), 'litres': sum((r[5] for r in rows), D0), 'orders': len(rows)}}


def report_customer_statement(f):
    """One customer's account: invoices, credit notes and receipts with a running balance."""
    if not f['customer']:
        svc.err('Choose a customer to print a statement for.')
    X = _Fx(f)
    df, dt = _period(f)
    cust = m.Customer.objects.get(pk=f['customer'], company_id__in=f['company_ids'])
    ids = f['company_ids']
    ev = []                                        # (date, order, type, reference, description, charge, payment)
    for i in m.SalesInvoice.objects.filter(company_id__in=ids, customer=cust, status__in=SOLD_STATUS, invoice_date__lte=dt):
        ev.append((i.invoice_date, 0, 'Invoice', i.reference, f'Due {i.due_date}' if i.due_date else '', X.doc(i, i.total, i.invoice_date), D0))
    for c in m.SalesCreditNote.objects.filter(company_id__in=ids, invoice__customer=cust, status='POSTED', note_date__lte=dt):
        ev.append((c.note_date, 1, 'Credit note', c.reference, c.reason, D0, X.doc(c, c.total, c.note_date)))
    for p in m.Payment.objects.filter(company_id__in=ids, customer=cust, direction='RECEIPT', status='POSTED', payment_date__lte=dt):
        ev.append((p.payment_date, 2, 'Receipt', p.reference, (p.mpesa_reference or p.bank_reference or p.method.title()), D0, X.doc(p, p.amount, p.payment_date)))
    ev.sort(key=lambda e: (e[0], e[1]))
    opening = sum((e[5] - e[6] for e in ev if e[0] < df), D0)
    rows, bal = [[df, 'Opening balance', '', '', D0, D0, opening]], opening
    charges = pays = D0
    for d, _, typ, ref, desc, ch, pay in ev:
        if d < df:
            continue
        bal += ch - pay
        charges += ch
        pays += pay
        rows.append([d, typ, ref, desc, ch, pay, bal])
    return {'title': _ccy_title(f'Customer Statement: {cust.name}, {df} to {dt}', X),
            'columns': ['Date', 'Type', 'Reference', 'Details', 'Charges', 'Payments and credits', 'Balance'], 'rows': rows,
            'summary': {'currency': X.ccy, 'opening': opening, 'invoiced': charges, 'received': pays, 'closing': bal, 'customer': cust.name}}


# ============================================================================================= 6. ACCOUNTANT AND TAX
def _signed(a, d, c):
    """Balance in the account's natural direction: assets and expenses by debit, the rest by credit."""
    return (d - c) if a.account_type in ('ASSET', 'EXPENSE') else (c - d)


def report_adjusted_trial_balance(f):
    X = _Fx(f)
    dt = f['date_to']
    rows, td, tc = [], D0, D0
    items = sorted(svc._account_balances(f['company_ids'], None, dt, None, False).items(), key=lambda x: (x[0].company_id, x[0].code))
    for a, (d, c) in items:
        if d == c:
            continue
        net = X.fn(a.company_id, d - c, dt)
        deb, cre = (net, D0) if net > 0 else (D0, -net)
        td, tc = td + deb, tc + cre
        rows.append([X.company(a.company_id).code, a.code, a.name, a.account_type.title(), deb, cre])
    if rows:
        rows.append(['', '', 'TOTAL', '', td, tc])
    return {'title': _ccy_title(f'Adjusted Trial Balance as at {dt}', X),
            'columns': ['Entity', 'Code', 'Account', 'Type', 'Debit', 'Credit'], 'rows': rows,
            'summary': {'currency': X.ccy, 'debit': td, 'credit': tc, 'difference': td - tc, 'accounts': max(len(rows) - 1, 0),
                        'balanced': abs(td - tc) < Decimal('0.05')}}


def report_account_listing(f):
    X = _Fx(f)
    dt = f['date_to']
    bal = {a.id: (a, d, c) for a, (d, c) in svc._account_balances(f['company_ids'], None, dt, None, False).items()}
    rows = []
    for a in m.Account.objects.filter(company_id__in=f['company_ids']).order_by('company_id', 'code'):
        _, d, c = bal.get(a.id, (a, D0, D0))
        rows.append([X.company(a.company_id).code, a.code, a.name, a.account_type.title(), a.subtype.replace('_', ' ').title(),
                     X.fn(a.company_id, _signed(a, d, c), dt), 'Yes' if a.is_postable else 'Heading', 'Yes' if a.is_active else 'No'])
    used = sum(1 for r in rows if r[5] != 0)
    return {'title': _ccy_title(f'Account Listing as at {dt}', X),
            'columns': ['Entity', 'Code', 'Account', 'Type', 'Subtype', 'Balance', 'Posting allowed', 'Active'], 'rows': rows,
            'summary': {'currency': X.ccy, 'accounts': len(rows), 'with_balance': used,
                        'inactive': sum(1 for r in rows if r[7] == 'No')}}


def report_journal_listing(f):
    X = _Fx(f)
    df, dt = _period(f)
    qs = m.Journal.objects.filter(company_id__in=f['company_ids'], date__gte=df, date__lte=dt).select_related('posted_by').order_by('-date', '-id')
    if f['account']:
        qs = qs.filter(lines__account_id=f['account']).distinct()
    rows, tot = [], D0
    for j in qs[:3000]:
        amt = X.fn(j.company_id, j.total_debit, j.date)
        tot += amt
        rows.append([j.date, j.reference, j.source_type.replace('_', ' ').title() or 'Manual', j.description, amt,
                     j.status.title(), str(j.posted_by) if j.posted_by_id else 'System'])
    return {'title': _ccy_title(f'Journal Listing, {df} to {dt}', X),
            'columns': ['Date', 'Journal', 'Source', 'Description', 'Amount', 'Status', 'Posted by'], 'rows': rows,
            'summary': {'currency': X.ccy, 'journals': len(rows), 'total': tot, 'reversed': sum(1 for r in rows if r[5] == 'Reversed'),
                        'note': 'The newest 3000 journals are shown.' if len(rows) >= 3000 else ''}}


def report_audit_trail(f):
    df, dt = _period(f)
    p = _p(f)
    qs = m.AuditLog.objects.filter(Q(company_id__in=f['company_ids']) | Q(company__isnull=True),
                                   created_at__date__gte=df, created_at__date__lte=dt).select_related('user', 'company').order_by('-created_at')
    if p.get('model'):
        qs = qs.filter(model_name__icontains=p['model'])
    if p.get('action'):
        qs = qs.filter(action__iexact=p['action'])
    rows = []
    for a in qs[:3000]:
        ch = a.changes if isinstance(a.changes, dict) else {}
        what = ', '.join(list(ch.keys())[:4]) + (' ...' if len(ch) > 4 else '')
        rows.append([a.created_at.strftime('%Y-%m-%d %H:%M:%S'), str(a.user) if a.user_id else 'System', a.company.code if a.company_id else '',
                     a.action.title(), a.model_name, a.object_repr or a.object_id, what])
    users = {r[1] for r in rows}
    return {'title': f'Audit Trail, {df} to {dt}',
            'columns': ['When', 'User', 'Entity', 'Action', 'Record type', 'Record', 'What changed'], 'rows': rows,
            'summary': {'events': len(rows), 'users': len(users), 'deletes': sum(1 for r in rows if r[3].lower().startswith('delet')),
                        'note': 'The newest 3000 events are shown.' if len(rows) >= 3000 else ''}}


def report_fixed_asset_listing(f):
    X = _Fx(f)
    dt = f['date_to']
    qs = m.FixedAsset.objects.filter(company_id__in=f['company_ids'], acquisition_date__lte=dt).order_by('company_id', 'category', 'name')
    rows, cost, dep = [], D0, D0
    for a in qs:
        c, d = X.fn(a.company_id, a.cost, dt), X.fn(a.company_id, a.accumulated_depreciation, dt)
        active = a.status == 'ACTIVE'
        if active:
            cost, dep = cost + c, dep + d
        rows.append([a.reference, a.name, X.company(a.company_id).code, a.category.title(), a.acquisition_date, c, d, c - d,
                     a.useful_life_months, a.status.title()])
    return {'title': _ccy_title(f'Fixed Asset Listing as at {dt}', X),
            'columns': ['Asset', 'Name', 'Entity', 'Category', 'Acquired', 'Cost', 'Accumulated depreciation', 'Net book value', 'Life (months)', 'Status'],
            'rows': rows, 'summary': {'currency': X.ccy, 'cost': cost, 'depreciation': dep, 'net_book_value': cost - dep,
                                      'active': sum(1 for r in rows if r[9] == 'Active'), 'assets': len(rows)}}


def report_income_tax(f):
    """An ESTIMATE of income tax from the profit and loss. Rates and allowances must be checked by a tax professional."""
    X = _Fx(f)
    df, dt = _period(f)
    rate = Decimal(str(_p(f).get('taxrate') or 30))
    rev, cogs, opex = _pl_parts(f, df, dt, X)
    r, c, o = sum(rev.values(), D0), sum(cogs.values(), D0), sum(opex.values(), D0)
    pbt = r - c - o
    tax = q2(max(pbt, D0) * rate / 100)
    rows = [['Revenue', r], ['Cost of sales', -c], ['Gross profit', r - c], ['Operating and finance expenses', -o],
            ['Profit before tax', pbt], [f'Income tax at {rate}% (estimate)', -tax], ['Profit after tax', pbt - tax]]
    return {'title': _ccy_title(f'Income Tax Estimate, {df} to {dt}', X), 'columns': ['Line', 'Amount'], 'rows': rows,
            'summary': {'currency': X.ccy, 'profit_before_tax': pbt, 'estimated_tax': tax, 'profit_after_tax': pbt - tax, 'rate': rate,
                        'effective_pct': _pct(tax, pbt) if pbt > 0 else D0,
                        'note': 'An estimate on accounting profit: no allowances, losses or disallowed costs. Confirm with your tax adviser.'}}


def report_vat_summary(f):
    X = _Fx(f)
    df, dt = _period(f)
    rows, out_t, in_t = [], D0, D0
    for co in m.Company.objects.filter(id__in=f['company_ids']):
        got = {}
        for key in ('VAT_OUTPUT', 'VAT_INPUT'):
            acc = m.AccountMapping.objects.filter(company=co, key=key).first()
            if not acc:
                continue
            s = m.JournalLine.objects.filter(account=acc.account, journal__date__gte=df, journal__date__lte=dt) \
                .aggregate(d=Sum('debit'), c=Sum('credit'))
            got[key] = (s['c'] or D0) - (s['d'] or D0) if key == 'VAT_OUTPUT' else (s['d'] or D0) - (s['c'] or D0)
        o, i = X.fn(co.id, got.get('VAT_OUTPUT', D0), dt), X.fn(co.id, got.get('VAT_INPUT', D0), dt)
        out_t, in_t = out_t + o, in_t + i
        rows.append([co.code, o, i, o - i, 'Payable' if o - i > 0 else 'Refundable' if o - i < 0 else 'Nil'])
    return {'title': _ccy_title(f'VAT Summary, {df} to {dt}', X),
            'columns': ['Entity', 'VAT charged on sales', 'VAT paid on purchases', 'Net VAT', 'Position'], 'rows': rows,
            'summary': {'currency': X.ccy, 'output': out_t, 'input': in_t, 'net': out_t - in_t}}


# ============================================================================================= 7. INVENTORY
_IN = ('OPENING', 'RECEIPT', 'TRANSFER_IN', 'RETURN_IN', 'ADJ_IN')
_OUT = ('ISSUE', 'TRANSFER_OUT', 'RETURN_OUT', 'ADJ_OUT')


def _stock(f, X):
    """One row per tank that holds or can hold fuel, with its current litres and value in the reporting currency."""
    dt = f['date_to']
    qs = m.StockBalance.objects.filter(company_id__in=f['company_ids']).select_related('tank__depot', 'product', 'company')
    if f['product']:
        qs = qs.filter(product_id=f['product'])
    out = []
    for b in qs:
        cap, low = b.tank.capacity or D0, b.tank.min_level or D0
        out.append({'b': b, 'depot': b.tank.depot.name, 'tank': b.tank.code if hasattr(b.tank, 'code') else str(b.tank),
                    'product': b.product.name, 'litres': b.quantity, 'cap': cap, 'low': low,
                    'value': X.fn(b.company_id, b.value, dt), 'status': b.tank.status})
    return out


def report_stock_status(f):
    X = _Fx(f)
    rows, lit, val, below = [], D0, D0, 0
    for s in sorted(_stock(f, X), key=lambda s: (s['depot'], s['tank'])):
        fill = _pct(s['litres'], s['cap'])
        flag = 'Below minimum' if s['litres'] <= s['low'] and s['low'] else ('Empty' if not s['litres'] else 'OK')
        below += flag == 'Below minimum'
        lit, val = lit + s['litres'], val + s['value']
        rows.append([s['depot'], s['tank'], s['product'], s['litres'], s['cap'], fill, s['low'], s['value'],
                     q2(s['value'] / s['litres']) if s['litres'] else D0, flag])
    return {'title': _ccy_title(f'Stock Status as at {f["date_to"]}', X),
            'columns': ['Depot', 'Tank', 'Product', 'Litres', 'Capacity', 'Full %', 'Minimum level', 'Value', 'Cost per litre', 'Status'], 'rows': rows,
            'summary': {'currency': X.ccy, 'litres': lit, 'value': val, 'tanks': len(rows), 'below_minimum': below,
                        'note': 'Stock is the current balance held in each tank.'}}


def _stock_group(f, key, title, first):
    X = _Fx(f)
    acc = defaultdict(lambda: [D0, D0, D0, set()])
    for s in _stock(f, X):
        a = acc[s[key]]
        a[0] += s['litres']; a[1] += s['value']; a[2] += s['cap']; a[3].add(s['tank'])
    rows = [[k, a[0], a[1], q2(a[1] / a[0]) if a[0] else D0, a[2], _pct(a[0], a[2]), len(a[3])]
            for k, a in sorted(acc.items(), key=lambda x: -x[1][1])]
    lit, val = sum((r[1] for r in rows), D0), sum((r[2] for r in rows), D0)
    if rows:
        rows.append(['TOTAL', lit, val, q2(val / lit) if lit else D0, sum((r[4] for r in rows), D0), '', sum(r[6] for r in rows)])
    return {'title': _ccy_title(f'{title} as at {f["date_to"]}', X),
            'columns': [first, 'Litres', 'Value', 'Cost per litre', 'Capacity', 'Full %', 'Tanks'], 'rows': rows,
            'summary': {'currency': X.ccy, 'litres': lit, 'value': val, 'groups': max(len(rows) - 1, 0)}}


def report_stock_by_product(f):
    return _stock_group(f, 'product', 'Stock by Product', 'Product')


def report_stock_by_depot(f):
    return _stock_group(f, 'depot', 'Stock by Depot', 'Depot')


def report_low_stock(f):
    """The reorder list: tanks at or below their minimum level, and the litres needed to fill them."""
    X = _Fx(f)
    rows, need = [], D0
    for s in _stock(f, X):
        if s['status'] != 'ACTIVE' or not s['low'] or s['litres'] > s['low']:
            continue
        gap = max(s['cap'] - s['litres'], D0)
        need += gap
        rows.append([s['depot'], s['tank'], s['product'], s['litres'], s['low'], s['low'] - s['litres'], gap,
                     'Empty' if not s['litres'] else 'Below minimum'])
    rows.sort(key=lambda r: r[3] - r[4])
    return {'title': f'Low Stock, reorder list as at {f["date_to"]}',
            'columns': ['Depot', 'Tank', 'Product', 'Litres now', 'Minimum level', 'Short of minimum', 'To fill the tank', 'Status'], 'rows': rows,
            'summary': {'tanks': len(rows), 'to_fill': need, 'empty': sum(1 for r in rows if r[7] == 'Empty')}}


def report_stock_movement_summary(f):
    X = _Fx(f)
    df, dt = _period(f)
    qs = m.StockMovement.objects.filter(company_id__in=f['company_ids'], movement_date__gte=df, movement_date__lte=dt).select_related('product')
    if f['product']:
        qs = qs.filter(product_id=f['product'])
    acc = defaultdict(lambda: {'rec': D0, 'iss': D0, 'tin': D0, 'tout': D0, 'adj': D0, 'rv': D0, 'iv': D0})
    for mv in qs:
        a, q = acc[mv.product.name], mv.quantity
        if mv.movement_type in ('RECEIPT', 'OPENING', 'RETURN_IN'):
            a['rec'] += q; a['rv'] += X.fn(mv.company_id, mv.total_cost, mv.movement_date)
        elif mv.movement_type in ('ISSUE', 'RETURN_OUT'):
            a['iss'] += q; a['iv'] += X.fn(mv.company_id, mv.total_cost, mv.movement_date)
        elif mv.movement_type == 'TRANSFER_IN':
            a['tin'] += q
        elif mv.movement_type == 'TRANSFER_OUT':
            a['tout'] += q
        elif mv.movement_type == 'ADJ_IN':
            a['adj'] += q
        elif mv.movement_type == 'ADJ_OUT':
            a['adj'] -= q
    rows = [[k, a['rec'], a['iss'], a['tin'], a['tout'], a['adj'], a['rec'] + a['tin'] + a['adj'] - a['iss'] - a['tout'], a['rv'], a['iv']]
            for k, a in sorted(acc.items())]
    tot = [sum((r[i] for r in rows), D0) for i in range(1, 9)]
    if rows:
        rows.append(['TOTAL'] + tot)
    return {'title': _ccy_title(f'Stock Movement Summary, {df} to {dt}', X),
            'columns': ['Product', 'Received (L)', 'Issued (L)', 'Transfers in (L)', 'Transfers out (L)', 'Adjustments (L)', 'Net change (L)', 'Value received', 'Value issued'],
            'rows': rows, 'summary': {'currency': X.ccy, 'received': tot[0], 'issued': tot[1], 'net': tot[5], 'received_value': tot[6], 'issued_value': tot[7],
                                      'products': max(len(rows) - 1, 0)}}


# ============================================================================================= 8. BANKING
def _bank_amt(X, ba, amount, on):
    """An amount in the bank account's own currency, in the reporting currency."""
    if not amount:
        return D0
    if ba.currency_id == X.ccy:
        return q2(Decimal(amount))
    if ba.currency_id == X.company(ba.company_id).functional_currency_id:
        return X.fn(ba.company_id, amount, on)
    return q2(Decimal(amount) * svc.get_rate(ba.currency_id, X.ccy, on)[0])


def report_bank_balances(f):
    X = _Fx(f)
    dt = f['date_to']
    rows, tot = [], D0
    for ba in m.BankAccount.objects.filter(company_id__in=f['company_ids'], is_active=True).select_related('gl_account', 'currency').order_by('company_id', 'account_type', 'name'):
        s = m.JournalLine.objects.filter(account_id=ba.gl_account_id, journal__date__lte=dt).aggregate(d=Sum('debit'), c=Sum('credit'))
        bal = X.fn(ba.company_id, (s['d'] or D0) - (s['c'] or D0), dt)
        rec = m.BankReconciliation.objects.filter(bank_account=ba, statement_date__lte=dt).order_by('-statement_date', '-id').first()
        tot += bal
        rows.append([X.company(ba.company_id).code, ba.name, ba.account_type.title(), ba.bank_name or '', ba.currency_id, bal,
                     rec.statement_date if rec else '', rec.difference if rec else '', rec.status.title() if rec else 'Never'])
    if rows:
        rows.append(['', 'TOTAL', '', '', '', tot, '', '', ''])
    return {'title': _ccy_title(f'Bank and Cash Balances as at {dt}', X),
            'columns': ['Entity', 'Account', 'Type', 'Bank', 'Account currency', 'Balance (books)', 'Last reconciled', 'Difference then', 'Reconciliation'], 'rows': rows,
            'summary': {'currency': X.ccy, 'total': tot, 'accounts': max(len(rows) - 1, 0),
                        'never_reconciled': sum(1 for r in rows if r[8] == 'Never')}}


def _payments(f, X, df, dt):
    qs = m.Payment.objects.filter(company_id__in=f['company_ids'], status='POSTED', payment_date__gte=df, payment_date__lte=dt) \
        .select_related('bank_account', 'customer', 'supplier', 'transporter')
    return [(p, X.doc(p, p.amount, p.payment_date)) for p in qs]


def report_cash_movement(f):
    X = _Fx(f)
    df, dt = _period(f)
    acc = defaultdict(lambda: [D0, D0, 0, 0])
    for p, amt in _payments(f, X, df, dt):
        a = acc[(X.company(p.company_id).code, p.bank_account.name, p.method.title())]
        if p.direction == 'RECEIPT':
            a[0] += amt; a[2] += 1
        else:
            a[1] += amt; a[3] += 1
    rows = [[k[0], k[1], k[2], a[0], a[1], a[0] - a[1], a[2], a[3]] for k, a in sorted(acc.items())]
    tot = [sum((r[i] for r in rows), D0) for i in (3, 4, 5, 6, 7)]
    if rows:
        rows.append(['', 'TOTAL', '', *tot])
    return {'title': _ccy_title(f'Cash Movement by Account, {df} to {dt}', X),
            'columns': ['Entity', 'Account', 'Method', 'Money in', 'Money out', 'Net', 'Receipts', 'Payments'], 'rows': rows,
            'summary': {'currency': X.ccy, 'money_in': tot[0], 'money_out': tot[1], 'net': tot[2], 'receipts': tot[3], 'payments': tot[4]}}


def report_cash_trend(f):
    X = _Fx(f)
    df, dt = _period(f)
    mi, mo = _tally(), _tally()
    for p, amt in _payments(f, X, df, dt):
        (mi if p.direction == 'RECEIPT' else mo)[_month(p.payment_date)] += amt
    rows, run = [], D0
    for mth in _months(df, dt):
        run += mi[mth] - mo[mth]
        rows.append([mth, mi[mth], mo[mth], mi[mth] - mo[mth], run])
    ti, to = sum(mi.values(), D0), sum(mo.values(), D0)
    return {'title': _ccy_title(f'Cash In and Out by Month, {df} to {dt}', X),
            'columns': ['Month', 'Money in', 'Money out', 'Net', 'Running net'], 'rows': rows,
            'summary': {'currency': X.ccy, 'money_in': ti, 'money_out': to, 'net': ti - to, 'months': len(rows)}}


def report_unmatched_bank(f):
    X = _Fx(f)
    dt = f['date_to']
    qs = m.BankTransaction.objects.filter(company_id__in=f['company_ids'], status='UNMATCHED', txn_date__lte=dt) \
        .select_related('bank_account__currency').order_by('txn_date', 'id')
    rows, tin, tout = [], D0, D0
    for t in qs[:3000]:
        i, o = _bank_amt(X, t.bank_account, t.money_in, t.txn_date), _bank_amt(X, t.bank_account, t.money_out, t.txn_date)
        tin, tout = tin + i, tout + o
        rows.append([t.txn_date, t.bank_account.name, t.reference, t.description, i, o, (dt - t.txn_date).days])
    return {'title': _ccy_title(f'Unmatched Bank Transactions as at {dt}', X),
            'columns': ['Date', 'Account', 'Reference', 'Description', 'Money in', 'Money out', 'Days waiting'], 'rows': rows,
            'summary': {'currency': X.ccy, 'count': len(rows), 'money_in': tin, 'money_out': tout,
                        'oldest_days': max((r[6] for r in rows), default=0)}}


# ============================================================================================= 9. PAYROLL
def _slips(f, df, dt):
    return m.Payslip.objects.filter(run__company_id__in=f['company_ids'], run__status='POSTED', run__period_end__gte=df, run__period_end__lte=dt) \
        .select_related('run', 'employee__department')


def report_payroll_summary(f):
    X = _Fx(f)
    df, dt = _period(f)
    acc = defaultdict(lambda: [D0] * 5 + [0])
    for s in _slips(f, df, dt):
        k, a = s.run.period_end, acc[(s.run.reference, s.run.period_start, s.run.period_end)]
        for i, v in enumerate((s.gross, s.total_deductions, s.net_pay, s.total_employer)):
            a[i] += X.fn(s.run.company_id, v, k)
        a[4] += X.fn(s.run.company_id, s.gross + s.total_employer, k)
        a[5] += 1
    rows = [[k[0], k[1], k[2], a[5], a[0], a[1], a[2], a[3], a[4]] for k, a in sorted(acc.items(), key=lambda x: x[0][2])]
    tot = [sum((r[i] for r in rows), D0) for i in range(4, 9)]
    if rows:
        rows.append(['TOTAL', '', '', '', *tot])
    return {'title': _ccy_title(f'Payroll Summary, {df} to {dt}', X),
            'columns': ['Payroll run', 'From', 'To', 'Employees', 'Gross pay', 'Deductions', 'Net pay', 'Employer cost', 'Total cost'], 'rows': rows,
            'summary': {'currency': X.ccy, 'gross': tot[0], 'deductions': tot[1], 'net': tot[2], 'employer': tot[3], 'total_cost': tot[4],
                        'runs': max(len(rows) - 1, 0)}}


def report_employee_earnings(f):
    X = _Fx(f)
    df, dt = _period(f)
    acc = defaultdict(lambda: [D0] * 6 + [0])
    for s in _slips(f, df, dt):
        k, a = s.run.period_end, acc[s.employee_id]
        for i, v in enumerate((s.basic, s.allowances, s.overtime, s.gross, s.total_deductions, s.net_pay)):
            a[i] += X.fn(s.run.company_id, v, k)
        a[6] += 1
    emp = {e.id: e for e in m.Employee.objects.filter(id__in=list(acc)).select_related('department')}
    rows = [[emp[i].full_name, emp[i].job_title or '', emp[i].department.name if emp[i].department_id else '', a[6], *a[:6]]
            for i, a in sorted(acc.items(), key=lambda x: -x[1][3])]
    tot = [sum((r[i] for r in rows), D0) for i in range(4, 10)]
    if rows:
        rows.append(['TOTAL', '', '', '', *tot])
    return {'title': _ccy_title(f'Employee Earnings, {df} to {dt}', X),
            'columns': ['Employee', 'Job title', 'Department', 'Payslips', 'Basic', 'Allowances', 'Overtime', 'Gross', 'Deductions', 'Net pay'], 'rows': rows,
            'summary': {'currency': X.ccy, 'gross': tot[3], 'net': tot[5], 'employees': max(len(rows) - 1, 0),
                        'average_gross': q2(tot[3] / (len(rows) - 1)) if len(rows) > 1 else D0}}


def report_payroll_liabilities(f):
    """What payroll deductions and employer contributions the company owes to others (PAYE, pension, insurance ...)."""
    X = _Fx(f)
    df, dt = _period(f)
    acc = defaultdict(lambda: [D0, D0])
    for s in _slips(f, df, dt):
        k = s.run.period_end
        for code, v in (s.deductions or {}).items():
            acc[code][0] += X.fn(s.run.company_id, Decimal(str(v)), k)
        for code, v in (s.employer_contributions or {}).items():
            acc[code][1] += X.fn(s.run.company_id, Decimal(str(v)), k)
    rows = [[c, a[0], a[1], a[0] + a[1]] for c, a in sorted(acc.items(), key=lambda x: -(x[1][0] + x[1][1]))]
    tot = [sum((r[i] for r in rows), D0) for i in (1, 2, 3)]
    if rows:
        rows.append(['TOTAL', *tot])
    return {'title': _ccy_title(f'Payroll Liabilities, {df} to {dt}', X),
            'columns': ['Item', 'Withheld from employees', 'Paid by employer', 'Total to pay over'], 'rows': rows,
            'summary': {'currency': X.ccy, 'withheld': tot[0], 'employer': tot[1], 'total': tot[2], 'items': max(len(rows) - 1, 0)}}


def report_payroll_trend(f):
    X = _Fx(f)
    df, dt = _period(f)
    g, n, e, c = _tally(), _tally(), _tally(), defaultdict(int)
    for s in _slips(f, df, dt):
        k, mth = s.run.period_end, _month(s.run.period_end)
        g[mth] += X.fn(s.run.company_id, s.gross, k); n[mth] += X.fn(s.run.company_id, s.net_pay, k)
        e[mth] += X.fn(s.run.company_id, s.total_employer, k); c[mth] += 1
    rows = [[mth, c[mth], g[mth], n[mth], e[mth], g[mth] + e[mth]] for mth in _months(df, dt)]
    return {'title': _ccy_title(f'Payroll by Month, {df} to {dt}', X),
            'columns': ['Month', 'Payslips', 'Gross pay', 'Net pay', 'Employer cost', 'Total cost'], 'rows': rows,
            'summary': {'currency': X.ccy, 'total_cost': sum((r[5] for r in rows), D0), 'months': len(rows)}}


# ============================================================================================= 10. BUDGET
_CAT_ORDER = {'Revenue': 0, 'Cost of sales': 1, 'Expenses': 2}


def _category(a):
    if a.account_type == 'REVENUE':
        return 'Revenue'
    return 'Cost of sales' if a.subtype == 'COGS' else 'Expenses'


def _month_bounds(mth, df, dt):
    y, n = int(mth[:4]), int(mth[5:])
    start = date(y, n, 1)
    end = (date(y + 1, 1, 1) if n == 12 else date(y, n + 1, 1)) - timedelta(days=1)
    return max(start, df), min(end, dt)


def _budgets(f, X, months):
    """{(account_id, 'YYYY-MM'): amount in the reporting currency} and {account_id: Account}."""
    want = {(int(k[:4]), int(k[5:])) for k in months}
    out, accs = defaultdict(lambda: D0), {}
    qs = m.Budget.objects.filter(company_id__in=f['company_ids'], year__in={y for y, _ in want}).select_related('account')
    for b in qs:
        if (b.year, b.month) not in want or not b.amount:
            continue
        on = date(b.year, b.month, 1)
        amt = q2(b.amount) if b.currency_id == X.ccy else q2(b.amount * svc.get_rate(b.currency_id, X.ccy, on)[0])
        out[(b.account_id, f'{b.year}-{b.month:02d}')] += amt
        accs[b.account_id] = b.account
    return out, accs


def _actuals(f, X, months, df, dt):
    """{(account_id, 'YYYY-MM'): actual in the reporting currency, in the account's natural direction}."""
    out, accs = defaultdict(lambda: D0), {}
    for mth in months:
        s, e = _month_bounds(mth, df, dt)
        if s > e:
            continue
        for a, (d, c) in svc._account_balances(f['company_ids'], s, e, ('REVENUE', 'EXPENSE'), True).items():
            if d == c:
                continue
            k = X.f(a.company_id, e)
            out[(a.id, mth)] += q2((c - d) * k) if a.account_type == 'REVENUE' else q2((d - c) * k)
            accs[a.id] = a
    return out, accs


def _fav(cat, budget, actual):
    """Variance as 'good is positive': revenue above plan, or costs below plan."""
    return actual - budget if cat == 'Revenue' else budget - actual


def _bva(f):
    X = _Fx(f)
    df, dt = _period(f)
    months = _months(df, dt)
    bud, ba = _budgets(f, X, months)
    act, aa = _actuals(f, X, months, df, dt)
    accs = {**ba, **aa}
    per = {}
    for (aid, _m), v in bud.items():
        per.setdefault(aid, [D0, D0])[0] += v
    for (aid, _m), v in act.items():
        per.setdefault(aid, [D0, D0])[1] += v
    return X, df, dt, months, accs, per, bool(bud)


def _totals(accs, per):
    t = {c: [D0, D0] for c in _CAT_ORDER}
    for aid, (b, a) in per.items():
        c = _category(accs[aid])
        t[c][0] += b; t[c][1] += a
    rb, ra = t['Revenue']
    cb, ca = t['Cost of sales']
    eb, ea = t['Expenses']
    return t, (rb - cb - eb, ra - ca - ea)


_NO_BUDGET = 'No budget has been entered for this period. Enter one under Budget entry.'


def report_budget_vs_actual(f):
    X, df, dt, months, accs, per, has = _bva(f)
    rows = []
    for aid in sorted(per, key=lambda i: (_CAT_ORDER[_category(accs[i])], accs[i].code)):
        b, a = per[aid]
        cat = _category(accs[aid])
        v = _fav(cat, b, a) if b else None
        if cat == 'Revenue':
            st = 'No budget' if not b else ('On or above plan' if a >= b else 'Behind plan')
        else:
            st = 'No budget' if not b else ('Within budget' if a <= b else 'Over budget')
        rows.append([cat, accs[aid].name, b, a, v, _pct(v, b) if b else None, st])
    t, (pb, pa) = _totals(accs, per)
    eb = t['Cost of sales'][0] + t['Expenses'][0]
    ea = t['Cost of sales'][1] + t['Expenses'][1]
    return {'title': _ccy_title(f'Budget vs Actual, {df} to {dt}', X),
            'columns': ['Group', 'Account', 'Budget', 'Actual', 'Variance (+ is good)', 'Variance %', 'Status'], 'rows': rows,
            'summary': {'currency': X.ccy, 'budget_revenue': t['Revenue'][0], 'actual_revenue': t['Revenue'][1],
                        'budget_costs': eb, 'actual_costs': ea, 'budget_profit': pb, 'actual_profit': pa, 'profit_variance': (pa - pb) if has else D0,
                        'costs_used_pct': _pct(ea, eb) if eb else D0,
                        'over_budget': sum(1 for r in rows if r[6] == 'Over budget'),
                        'note': '' if has else _NO_BUDGET}}


def report_budget_pl(f):
    X, df, dt, months, accs, per, has = _bva(f)
    t, (pb, pa) = _totals(accs, per)
    rb, ra = t['Revenue']; cb, ca = t['Cost of sales']; eb, ea = t['Expenses']

    def line(name, b, a, good_up):
        v = ((a - b) if good_up else (b - a)) if b else None
        return [name, b, a, v, _pct(v, b) if b else None]
    rows = [line('Revenue', rb, ra, True), line('Cost of sales', cb, ca, False), line('Gross profit', rb - cb, ra - ca, True),
            line('Expenses', eb, ea, False), line('Net profit', pb, pa, True)]
    return {'title': _ccy_title(f'Profit and Loss Budget Performance, {df} to {dt}', X),
            'columns': ['Line', 'Budget', 'Actual', 'Variance (+ is good)', 'Variance %'], 'rows': rows,
            'summary': {'currency': X.ccy, 'budget_profit': pb, 'actual_profit': pa, 'profit_variance': (pa - pb) if has else D0,
                        'budget_margin_pct': _pct(pb, rb) if rb else D0, 'actual_margin_pct': _pct(pa, ra) if ra else D0,
                        'note': '' if has else _NO_BUDGET}}


def report_budget_trend(f):
    X, df, dt, months, accs, per, has = _bva(f)
    bud, _ = _budgets(f, X, months)
    act, _ = _actuals(f, X, months, df, dt)
    allacc = {**accs}

    def month_totals(src, mth):
        r = c = D0
        for (aid, k), v in src.items():
            if k != mth:
                continue
            if allacc[aid].account_type == 'REVENUE':
                r += v
            else:
                c += v
        return r, c
    rows = []
    for mth in months:
        br, bc = month_totals(bud, mth)
        ar, ac = month_totals(act, mth)
        rows.append([mth, br - bc, ar - ac, ((ar - ac) - (br - bc)) if has else None, br, ar, bc, ac])
    tb, ta = sum((r[1] for r in rows), D0), sum((r[2] for r in rows), D0)
    best = max((r for r in rows if r[3] is not None), key=lambda r: r[3], default=None)
    return {'title': _ccy_title(f'Budget vs Actual by Month, {df} to {dt}', X),
            'columns': ['Month', 'Budget profit', 'Actual profit', 'Variance (+ is good)', 'Budget revenue', 'Actual revenue', 'Budget costs', 'Actual costs'],
            'rows': rows,
            'summary': {'currency': X.ccy, 'budget_profit': tb, 'actual_profit': ta, 'profit_variance': (ta - tb) if has else D0,
                        'months_on_plan': sum(1 for r in rows if r[3] is not None and r[3] >= 0), 'months': len(rows),
                        'best_month': best[0] if best and has else '', 'note': '' if has else _NO_BUDGET}}


def report_budget_forecast(f):
    """Full-year outlook: what has really happened so far, plus the budget for the months still to come."""
    X = _Fx(f)
    dt = f['date_to']
    y = dt.year
    start = date(y, 1, 1)
    all_m, done = _months(start, date(y, 12, 31)), _months(start, dt)
    left = [k for k in all_m if k not in done]
    bud, ba = _budgets(f, X, all_m)
    act, aa = _actuals(f, X, done, start, dt)
    accs = {**ba, **aa}
    rows, per = [], {}
    for aid in accs:
        year_b = sum((v for (i, _k), v in bud.items() if i == aid), D0)
        rest_b = sum((v for (i, k), v in bud.items() if i == aid and k in left), D0)
        so_far = sum((v for (i, _k), v in act.items() if i == aid), D0)
        if not (year_b or so_far or rest_b):
            continue
        fc = so_far + rest_b
        per[aid] = (year_b, fc)
        cat = _category(accs[aid])
        v = _fav(cat, year_b, fc) if year_b else None
        rows.append((_CAT_ORDER[cat], accs[aid].code, [cat, accs[aid].name, year_b, fc, so_far, rest_b, v, _pct(v, year_b) if year_b else None]))
    rows = [r[2] for r in sorted(rows, key=lambda r: (r[0], r[1]))]
    t, (pb, pf) = _totals(accs, per)
    return {'title': _ccy_title(f'Full-Year Forecast vs Budget, {y} (actual to {dt})', X),
            'columns': ['Group', 'Account', 'Full-year budget', 'Forecast', 'Actual to date', 'Budget for remaining months', 'Variance (+ is good)', 'Variance %'],
            'rows': rows,
            'summary': {'currency': X.ccy, 'year': y, 'budget_profit': pb, 'forecast_profit': pf, 'profit_variance': (pf - pb) if bud else D0,
                        'months_left': len(left), 'budget_revenue': t['Revenue'][0], 'forecast_revenue': t['Revenue'][1],
                        'note': '' if bud else _NO_BUDGET}}


# ============================================================================================= 11. BUSINESS LINES
# Which business line a shipment belongs to. Change the rule here and every business-line report follows it.
LINE_EXPORT, LINE_OWN, LINE_HIRE = 'Export and transit', 'Own fleet', 'Haulage for hire'
LINES = (LINE_EXPORT, LINE_OWN, LINE_HIRE)
_SHARED = 'Shared (not linked to a shipment)'


def _line_of(shipment_type, truck_ownership):
    if shipment_type == 'EXPORT':
        return LINE_EXPORT
    return LINE_OWN if truck_ownership == 'OWNED' else LINE_HIRE


def _line_trips(f):
    X = _Fx(f)
    df, dt = _period(f)
    ships = _trips(f, df, dt)
    dl, sheets = _trip_facts(ships)
    return X, df, dt, [(_line_of(s.shipment_type, s.truck_ownership), _trip_row(s, dl, sheets, X)) for s in ships]


def _line_row(label, a):
    return [label, int(a['n']), a['delivered'], a['rev'], a['cost'], a['profit'], _pct(a['profit'], a['rev']),
            q2(a['profit'] / a['delivered']) if a['delivered'] else D0, a['short']]


def report_line_summary(f):
    X, df, dt, trips = _line_trips(f)
    g = defaultdict(_tally)
    for line, r in trips:
        _acc(g[line], r)
    rows = [_line_row(line, g[line]) for line in LINES if line in g]
    tot = _tally()
    for line in g:
        for k in ('n', 'delivered', 'rev', 'cost', 'profit', 'short', 'loaded'):
            tot[k] += g[line][k]
    if rows:
        rows.append(_line_row('TOTAL', tot))
    best = max((r for r in rows[:-1]), key=lambda r: r[5], default=None)
    return {'title': _ccy_title(f'Profitability by Business Line, {df} to {dt}', X),
            'columns': ['Business line', 'Trips', 'Delivered L', 'Revenue', 'Cost', 'Profit', 'Margin %', 'Profit per litre', 'Shortage L'],
            'rows': rows,
            'summary': {'currency': X.ccy, 'trips': int(tot['n']), 'litres': tot['delivered'], 'revenue': tot['rev'], 'profit': tot['profit'],
                        'margin_pct': _pct(tot['profit'], tot['rev']), 'best_line': best[0] if best else ''}}


def report_line_trend(f):
    X, df, dt, trips = _line_trips(f)
    cell = defaultdict(_tally)
    for line, r in trips:
        cell[(_month(r['on']), line)]['p'] += r['profit']
    rows = []
    for mth in _months(df, dt):
        vals = [cell[(mth, ln)]['p'] for ln in LINES]
        rows.append([mth, *vals, sum(vals, D0)])
    tot = [sum((r[i] for r in rows), D0) for i in range(1, 5)]
    return {'title': _ccy_title(f'Profit by Business Line by Month, {df} to {dt}', X),
            'columns': ['Month', *LINES, 'Total'], 'rows': rows,
            'summary': {'currency': X.ccy, **{ln.lower().replace(' ', '_'): tot[i] for i, ln in enumerate(LINES)}, 'total': tot[3]}}


def _line_split(f, title, key):
    X, df, dt, trips = _line_trips(f)
    g = defaultdict(_tally)
    for line, r in trips:
        _acc(g[(line, key(r['s']))], r)
    order = {ln: i for i, ln in enumerate(LINES)}
    rows = [[k[0], k[1], int(a['n']), a['delivered'], a['rev'], a['profit'], _pct(a['profit'], a['rev']),
             q2(a['profit'] / a['delivered']) if a['delivered'] else D0]
            for k, a in sorted(g.items(), key=lambda x: (order[x[0][0]], -x[1]['profit']))]
    return X, df, dt, rows, {'currency': X.ccy, 'rows': len(rows), 'profit': sum((r[5] for r in rows), D0), 'revenue': sum((r[4] for r in rows), D0)}


def report_line_by_product(f):
    X, df, dt, rows, summ = _line_split(f, 'Product', lambda s: s.product.name if s.product_id else 'Unspecified')
    return {'title': _ccy_title(f'Business Line by Product, {df} to {dt}', X),
            'columns': ['Business line', 'Product', 'Trips', 'Delivered L', 'Revenue', 'Profit', 'Margin %', 'Profit per litre'], 'rows': rows, 'summary': summ}


def report_line_by_customer(f):
    X, df, dt, rows, summ = _line_split(f, 'Customer', lambda s: str(s.customer) if s.customer_id else 'Unspecified')
    return {'title': _ccy_title(f'Business Line by Customer, {df} to {dt}', X),
            'columns': ['Business line', 'Customer', 'Trips', 'Delivered L', 'Revenue', 'Profit', 'Margin %', 'Profit per litre'], 'rows': rows, 'summary': summ}


def report_line_pl(f):
    """Profit and loss from the ledger, split by business line through the shipment on each journal line."""
    X = _Fx(f)
    df, dt = _period(f)
    qs = m.JournalLine.objects.filter(journal__company_id__in=f['company_ids'], journal__date__gte=df, journal__date__lte=dt,
                                      journal__is_closing=False, account__account_type__in=('REVENUE', 'EXPENSE'))
    agg = list(qs.values('account__account_type', 'account__subtype', 'account__company_id', 'shipment_id').annotate(d=Sum('debit'), c=Sum('credit')))
    ships = {s['id']: _line_of(s['shipment_type'], s['truck_ownership'])
             for s in m.Shipment.objects.filter(id__in={a['shipment_id'] for a in agg if a['shipment_id']}).values('id', 'shipment_type', 'truck_ownership')}
    cols = [*LINES, _SHARED]
    cell = defaultdict(_tally)
    k = {}
    for a in agg:
        co = a['account__company_id']
        k.setdefault(co, X.f(co, dt))
        line = ships.get(a['shipment_id'], _SHARED) if a['shipment_id'] else _SHARED
        if a['account__account_type'] == 'REVENUE':
            cell[line]['rev'] += q2((a['c'] - a['d']) * k[co])
        elif a['account__subtype'] == 'COGS':
            cell[line]['cogs'] += q2((a['d'] - a['c']) * k[co])
        else:
            cell[line]['opex'] += q2((a['d'] - a['c']) * k[co])

    def row(label, fn):
        v = [fn(cell[c]) for c in cols]
        return [label, *v, sum(v, D0)]
    rows = [row('Revenue', lambda c: c['rev']), row('Cost of sales', lambda c: c['cogs']),
            row('Gross profit', lambda c: c['rev'] - c['cogs']), row('Expenses', lambda c: c['opex']),
            row('Net profit', lambda c: c['rev'] - c['cogs'] - c['opex'])]
    net = rows[-1]
    return {'title': _ccy_title(f'Profit and Loss by Business Line, {df} to {dt}', X),
            'columns': ['Line', *cols, 'Total'], 'rows': rows,
            'summary': {'currency': X.ccy, 'revenue': rows[0][-1], 'net_profit': net[-1], 'shared_cost': cell[_SHARED]['cogs'] + cell[_SHARED]['opex'],
                        'note': 'Costs with no shipment (rent, salaries and so on) are shown in the shared column, not spread across the lines.'}}



# ============================================================================================= 12. DETAIL REPORTS
def report_payroll_item_detail(f):
    """Each payroll item (basic pay, allowances, PAYE, NSSF and so on): how many payslips, how many people and how much."""
    X = _Fx(f)
    df, dt = _period(f)
    acc = defaultdict(lambda: [D0, 0, set()])
    gross = D0
    for s in _slips(f, df, dt):
        k, co = s.run.period_end, s.run.company_id
        gross += X.fn(co, s.gross, k)
        lines = [((0, 'Basic pay'), 'Earning', s.basic), ((0, 'Allowances'), 'Earning', s.allowances), ((0, 'Overtime'), 'Earning', s.overtime)]
        lines += [((1, n), 'Deduction', Decimal(str(v or 0))) for n, v in (s.deductions or {}).items()]
        lines += [((2, f'{n} (employer)'), 'Employer cost', Decimal(str(v or 0))) for n, v in (s.employer_contributions or {}).items()]
        for key, kind, v in lines:
            if v:
                a = acc[key + (kind,)]
                a[0] += X.fn(co, v, k); a[1] += 1; a[2].add(s.employee_id)
    rows = [[key[1], key[2], a[1], len(a[2]), a[0], _pct(a[0], gross)] for key, a in sorted(acc.items())]
    earn = sum((r[4] for r in rows if r[1] == 'Earning'), D0)
    ded = sum((r[4] for r in rows if r[1] == 'Deduction'), D0)
    return {'title': _ccy_title(f'Payroll Item Detail, {df} to {dt}', X),
            'columns': ['Payroll item', 'Type', 'Payslips', 'Employees', 'Amount', '% of gross pay'], 'rows': rows,
            'summary': {'currency': X.ccy, 'earnings': earn, 'deductions': ded, 'items': len(rows), 'gross': gross}}


def report_payroll_transactions(f):
    """One row per posted payslip, with a column for each deduction (PAYE, NSSF and so on)."""
    X = _Fx(f)
    df, dt = _period(f)
    slips = list(_slips(f, df, dt).order_by('-run__period_end', 'employee__full_name')[:3000])
    names = sorted({n for s in slips for n, v in (s.deductions or {}).items() if Decimal(str(v or 0))})
    rows, tot = [], None
    for s in slips:
        k, co = s.run.period_end, s.run.company_id
        v = [X.fn(co, x, k) for x in (s.basic, s.allowances, s.overtime, s.gross)]
        v += [X.fn(co, Decimal(str((s.deductions or {}).get(n) or 0)), k) for n in names]
        v += [X.fn(co, s.total_deductions, k), X.fn(co, s.net_pay, k)]
        tot = v if tot is None else [a + b for a, b in zip(tot, v)]
        rows.append([k, s.run.reference, s.employee.full_name, s.employee.department.name if s.employee.department_id else '', *v])
    if rows:
        rows.append(['', 'TOTAL', '', '', *tot])
    return {'title': _ccy_title(f'Payroll Transaction Detail, {df} to {dt}', X),
            'columns': ['Period end', 'Payroll run', 'Employee', 'Department', 'Basic', 'Allowances', 'Overtime', 'Gross', *names, 'Total deductions', 'Net pay'],
            'rows': rows, 'summary': {'currency': X.ccy, 'payslips': len(rows) - 1 if rows else 0, 'gross': tot[3] if tot else D0, 'net': tot[-1] if tot else D0}}


def _own_trips(f, df, dt):
    return [s for s in _trips(f, df, dt) if s.vehicle_id]


def report_mileage_summary(f):
    """Distance and fuel use of our own trucks, with the fuel norm of each truck."""
    df, dt = _period(f)
    g = defaultdict(lambda: {'n': 0, 'km': D0, 'used': D0, 'issued': D0})
    veh = {}
    for s in _own_trips(f, df, dt):
        a = g[s.vehicle_id]
        veh[s.vehicle_id] = s.vehicle
        a['n'] += 1; a['km'] += s.distance_km or D0
        a['used'] += s.fuel_used_litres or D0; a['issued'] += s.fuel_issued_litres or D0
    logged = {r['vehicle_id']: r['l'] or D0 for r in m.VehicleExpense.objects.filter(
        company_id__in=f['company_ids'], expense_date__gte=df, expense_date__lte=dt, vehicle_id__in=list(g)).values('vehicle_id').annotate(l=Sum('litres'))}
    rows = []
    for vid, a in sorted(g.items(), key=lambda x: -x[1]['km']):
        v = veh[vid]
        kpl = q2(a['km'] / a['used']) if a['used'] else ''
        norm = v.fuel_norm_km_per_litre or ''
        var = _pct(kpl - norm, norm) if kpl != '' and norm else ''
        rows.append([v.registration_number, f'{v.make} {v.model}'.strip(), a['n'], a['km'], a['issued'], a['used'], logged.get(vid, D0),
                     kpl, norm, var, v.odometer_km or D0])
    km = sum((r[3] for r in rows), D0)
    trips = sum(r[2] for r in rows)
    if rows:
        rows.append(['TOTAL', '', trips, km, sum((r[4] for r in rows), D0), sum((r[5] for r in rows), D0),
                     sum((r[6] for r in rows), D0), '', '', '', ''])
    return {'title': f'Mileage Summary, {df} to {dt}',
            'columns': ['Truck', 'Make and model', 'Trips', 'Distance km', 'Fuel issued L', 'Fuel used L', 'Fuel bought L', 'Actual km per L',
                        'Norm km per L', 'Against norm %', 'Odometer km'], 'rows': rows,
            'summary': {'trucks': max(len(rows) - 1, 0), 'trips': trips, 'distance_km': km,
                        'note': 'Own trucks only. Hired trucks are measured in the haulier reports.'}}


def report_mileage_detail(f):
    """Every trip of our own trucks: route, distance, fuel and km per litre."""
    df, dt = _period(f)
    rows, km = [], D0
    for s in _own_trips(f, df, dt)[:3000]:
        used = s.fuel_used_litres or D0
        km += s.distance_km or D0
        rows.append([s.loading_date or s.created_at.date(), s.reference, s.vehicle.registration_number, s.driver.full_name if s.driver_id else '',
                     f'{s.origin or "-"} to {s.destination or "-"}', s.distance_km or D0, s.fuel_issued_litres or D0, used,
                     q2((s.distance_km or D0) / used) if used else '', s.vehicle.fuel_norm_km_per_litre or ''])
    return {'title': f'Mileage Detail, {df} to {dt}',
            'columns': ['Date', 'Shipment', 'Truck', 'Driver', 'Route', 'Distance km', 'Fuel issued L', 'Fuel used L', 'Actual km per L', 'Norm km per L'],
            'rows': rows, 'summary': {'trips': len(rows), 'distance_km': km}}


def _payment_lines(f, direction):
    X = _Fx(f)
    df, dt = _period(f)
    rows, tot = [], D0
    for p, amt in sorted(_payments(f, X, df, dt), key=lambda x: (x[0].payment_date, x[0].id)):
        if p.direction != direction:
            continue
        who = (p.customer.name if p.customer_id else p.supplier.name if p.supplier_id else p.transporter.name if p.transporter_id else p.payee) or ''
        tot += amt
        rows.append([p.payment_date, p.reference, p.bank_account.name, who, p.method.title(), p.mpesa_reference or p.bank_reference or '',
                     p.purpose.title().replace('_', ' '), amt])
    if rows:
        rows.append(['', 'TOTAL', '', '', '', '', '', tot])
    return X, df, dt, rows, tot


def report_deposit_detail(f):
    """Money received, one line per receipt, with the account it went into and the bank or M-Pesa reference."""
    X, df, dt, rows, tot = _payment_lines(f, 'RECEIPT')
    return {'title': _ccy_title(f'Deposit Detail, {df} to {dt}', X),
            'columns': ['Date', 'Receipt', 'Deposited into', 'Received from', 'Method', 'Reference', 'Purpose', 'Amount'], 'rows': rows,
            'summary': {'currency': X.ccy, 'total': tot, 'receipts': max(len(rows) - 1, 0)}}


def report_payments_detail(f):
    """Money paid out by bank, M-Pesa and cash, with the cheque, transfer or M-Pesa number."""
    X, df, dt, rows, tot = _payment_lines(f, 'PAYMENT')
    return {'title': _ccy_title(f'Payments Made (Cheque and Transfer Detail), {df} to {dt}', X),
            'columns': ['Date', 'Payment', 'Paid from', 'Paid to', 'Method', 'Cheque / transfer / M-Pesa no.', 'Purpose', 'Amount'], 'rows': rows,
            'summary': {'currency': X.ccy, 'total': tot, 'payments': max(len(rows) - 1, 0)}}


def report_reconciliation_history(f):
    X = _Fx(f)
    df, dt = _period(f)
    qs = m.BankReconciliation.objects.filter(bank_account__company_id__in=f['company_ids'], statement_date__gte=df, statement_date__lte=dt) \
        .select_related('bank_account').order_by('-statement_date', '-id')
    rows = []
    for r in qs[:2000]:
        ba = r.bank_account
        rows.append([r.statement_date, ba.name, r.status.title(), _bank_amt(X, ba, r.statement_balance, r.statement_date),
                     _bank_amt(X, ba, r.book_balance, r.statement_date), _bank_amt(X, ba, r.difference, r.statement_date), r.unmatched_count, r.notes or ''])
    return {'title': _ccy_title(f'Reconciliation History, {df} to {dt}', X),
            'columns': ['Statement date', 'Account', 'Status', 'Statement balance', 'Book balance', 'Difference', 'Unmatched lines', 'Notes'], 'rows': rows,
            'summary': {'currency': X.ccy, 'reconciliations': len(rows), 'open': sum(1 for r in rows if r[2] == 'Open'),
                        'with_difference': sum(1 for r in rows if r[5])}}


def report_income_tax_detail(f):
    """The income tax estimate month by month."""
    X = _Fx(f)
    df, dt = _period(f)
    rate = Decimal(str(_p(f).get('taxrate') or 30))
    rows, T = [], [D0] * 5
    for mth in _months(df, dt):
        a, b = _month_bounds(mth, df, dt)
        rev, cogs, opex = _pl_parts(f, a, b, X)
        r, c, o = sum(rev.values(), D0), sum(cogs.values(), D0), sum(opex.values(), D0)
        pbt = r - c - o
        tax = q2(max(pbt, D0) * rate / 100)
        T = [x + y for x, y in zip(T, [r, c, o, pbt, tax])]
        rows.append([mth, r, c, o, pbt, tax, pbt - tax])
    year_tax = q2(max(T[3], D0) * rate / 100)
    if year_tax != T[4]:
        # the tax is worked on the whole period's profit, so a loss month is set against the profit months
        rows.append(['Set-off of loss months', '', '', '', '', year_tax - T[4], T[4] - year_tax])
    rows.append(['TOTAL', *T[:4], year_tax, T[3] - year_tax])
    return {'title': _ccy_title(f'Income Tax Estimate by Month, {df} to {dt}', X),
            'columns': ['Month', 'Revenue', 'Cost of sales', 'Expenses', 'Profit before tax', f'Tax at {rate}% (month)', 'Profit after tax'], 'rows': rows,
            'summary': {'currency': X.ccy, 'profit_before_tax': T[3], 'estimated_tax': year_tax, 'profit_after_tax': T[3] - year_tax,
                        'note': 'An estimate. The tax is worked on the whole period profit, so a loss month is set against profit months. Confirm with your tax adviser.'}}



# ============================================================================================= 13. SALES BUDGET
def _sales_plan(f, df, dt):
    months = {(int(x[:4]), int(x[5:])) for x in _months(df, dt)}
    qs = m.SalesBudget.objects.filter(company_id__in=f['company_ids'], year__gte=df.year, year__lte=dt.year).select_related('product', 'customer')
    if f['product']:
        qs = qs.filter(product_id=f['product'])
    if f['customer']:
        qs = qs.filter(customer_id=f['customer'])
    return [b for b in qs if (b.year, b.month) in months]


def _sales_actual(f, X):
    """(month, product, customer, litres, sales before tax) for every sold invoice line in the period."""
    out = []
    for i in _sold(f):
        for l in i.lines.all():
            if f['product'] and str(l.product_id) != str(f['product']):
                continue
            out.append((i.invoice_date.strftime('%Y-%m'), l.product, i.customer, l.quantity, X.doc(i, l.line_total, i.invoice_date)))
    return out


_NO_SALES_BUDGET = 'No sales budget has been entered for this period. Enter one under Sales budget entry.'


def _sales_bva_rows(names, plan, act, order):
    rows = []
    for k in sorted(names, key=order):
        pl, a = plan[k], act[k]
        has = bool(pl[0] or pl[1])
        rows.append([names[k], pl[0], a[0], a[0] - pl[0] if has else '', _pct(a[0], pl[0]) if pl[0] else '',
                     pl[1], a[1], a[1] - pl[1] if has else '', _pct(a[1], pl[1]) if pl[1] else ''])
    return rows


_SBVA_COLS = ['Planned litres', 'Actual litres', 'Litres difference', 'Litres achieved %', 'Planned revenue', 'Actual revenue', 'Revenue difference', 'Revenue achieved %']


def _sbva_total(rows):
    if not rows:
        return {'planned_litres': D0, 'actual_litres': D0, 'planned_revenue': D0, 'actual_revenue': D0, 'achievement_pct': D0, 'note': _NO_SALES_BUDGET}
    pl, al = sum((r[1] for r in rows), D0), sum((r[2] for r in rows), D0)
    pr, ar = sum((r[5] for r in rows), D0), sum((r[6] for r in rows), D0)
    rows.append(['TOTAL', pl, al, al - pl if pl else '', _pct(al, pl) if pl else '', pr, ar, ar - pr if pr else '', _pct(ar, pr) if pr else ''])
    s = {'planned_litres': pl, 'actual_litres': al, 'planned_revenue': pr, 'actual_revenue': ar, 'achievement_pct': _pct(ar, pr) if pr else D0}
    if not pr:
        s['note'] = _NO_SALES_BUDGET
    return s


def report_sales_budget_vs_actual(f):
    """Planned against actual litres and revenue for each product."""
    X = _Fx(f)
    df, dt = _period(f)
    plan, act, names = defaultdict(lambda: [D0, D0]), defaultdict(lambda: [D0, D0]), {}
    for b in _sales_plan(f, df, dt):
        plan[b.product_id][0] += b.litres; plan[b.product_id][1] += b.amount; names[b.product_id] = b.product.name
    for _mth, p, _c, q, s in _sales_actual(f, X):
        act[p.id][0] += q; act[p.id][1] += s; names[p.id] = p.name
    rows = _sales_bva_rows(names, plan, act, lambda k: -max(plan[k][1], act[k][1]))
    s = _sbva_total(rows)
    return {'title': f'Sales Budget vs Actual by Product, {df} to {dt} (USD)', 'columns': ['Product', *_SBVA_COLS], 'rows': rows, 'summary': {'currency': 'USD', **s}}


def report_sales_budget_by_customer(f):
    """Planned against actual for each customer. A product plan that is not split by customer shows on its own line."""
    X = _Fx(f)
    df, dt = _period(f)
    plan, act, names = defaultdict(lambda: [D0, D0]), defaultdict(lambda: [D0, D0]), {}
    for b in _sales_plan(f, df, dt):
        k = b.customer_id or 0
        plan[k][0] += b.litres; plan[k][1] += b.amount
        names[k] = b.customer.name if b.customer_id else 'Not split by customer'
    for _mth, _p_, c, q, s in _sales_actual(f, X):
        act[c.id][0] += q; act[c.id][1] += s; names[c.id] = c.name
    rows = _sales_bva_rows(names, plan, act, lambda k: (k == 0, -max(plan[k][1], act[k][1])))
    s = _sbva_total(rows)                        # appends the TOTAL row; actuals count every customer, the unsplit line adds plan only
    for r in rows:
        if r[0] == 'Not split by customer':
            r[2] = r[3] = r[4] = r[6] = r[7] = r[8] = ''
    return {'title': f'Sales Budget vs Actual by Customer, {df} to {dt} (USD)', 'columns': ['Customer', *_SBVA_COLS], 'rows': rows, 'summary': {'currency': 'USD', **s}}


def report_sales_budget_trend(f):
    X = _Fx(f)
    df, dt = _period(f)
    plan = defaultdict(lambda: [D0, D0])
    for b in _sales_plan(f, df, dt):
        k = f'{b.year}-{b.month:02d}'
        plan[k][0] += b.litres; plan[k][1] += b.amount
    act = defaultdict(lambda: [D0, D0])
    for mth, _p_, _c, q, s in _sales_actual(f, X):
        act[mth][0] += q; act[mth][1] += s
    rows = []
    for mth in _months(df, dt):
        pl, a = plan[mth], act[mth]
        rows.append([mth, pl[0], a[0], _pct(a[0], pl[0]) if pl[0] else '', pl[1], a[1], _pct(a[1], pl[1]) if pl[1] else ''])
    pr, ar = sum((r[4] for r in rows), D0), sum((r[5] for r in rows), D0)
    pl_, al_ = sum((r[1] for r in rows), D0), sum((r[2] for r in rows), D0)
    rows.append(['TOTAL', pl_, al_, _pct(al_, pl_) if pl_ else '', pr, ar, _pct(ar, pr) if pr else ''])
    s = {'currency': 'USD', 'planned_revenue': pr, 'actual_revenue': ar, 'achievement_pct': _pct(ar, pr) if pr else D0,
         'months_on_plan': sum(1 for r in rows[:-1] if r[6] != '' and r[6] >= 100)}
    if not pr:
        s['note'] = _NO_SALES_BUDGET
    return {'title': f'Sales Budget vs Actual by Month, {df} to {dt} (USD)',
            'columns': ['Month', 'Planned litres', 'Actual litres', 'Litres achieved %', 'Planned revenue', 'Actual revenue', 'Revenue achieved %'],
            'rows': rows, 'summary': s}


# ============================================================================================= 14. PRICING AND QUOTATIONS
def _to_rep(X, company_id, currency_id, amount, on):
    """A price in its own currency into the reporting currency. A currency other than USD is taken as the company's own."""
    if not amount:
        return D0
    return q2(Decimal(amount)) if currency_id == X.ccy else X.fn(company_id, amount, on)


def _buy_lines(f, df, dt):
    qs = m.PurchaseInvoiceLine.objects.filter(invoice__company_id__in=f['company_ids'], invoice__status__in=('POSTED', 'PART_PAID', 'PAID'),
                                              invoice__invoice_date__gte=df, invoice__invoice_date__lte=dt).select_related('invoice', 'product')
    if f['product']:
        qs = qs.filter(product_id=f['product'])
    return qs


def report_price_vs_market(f):
    """What we paid, what we charged and what the market price was, for each product."""
    X = _Fx(f)
    df, dt = _period(f)
    sell, buy, mk, names = defaultdict(lambda: [D0, D0]), defaultdict(lambda: [D0, D0]), defaultdict(list), {}
    for _mth, p, _c, q, s in _sales_actual(f, X):
        sell[p.id][0] += q; sell[p.id][1] += s; names[p.id] = p.name
    for l in _buy_lines(f, df, dt):
        buy[l.product_id][0] += l.quantity; buy[l.product_id][1] += X.doc(l.invoice, l.line_total, l.invoice.invoice_date); names[l.product_id] = l.product.name
    qs = m.MarketPrice.objects.filter(company_id__in=f['company_ids'], reference_date__gte=df, reference_date__lte=dt).select_related('product')
    if f['product']:
        qs = qs.filter(product_id=f['product'])
    for r in qs:
        mk[r.product_id].append(_to_rep(X, r.company_id, r.currency_id, r.base_price, r.reference_date)); names[r.product_id] = r.product.name
    rows = []
    for pid in sorted(names, key=lambda k: names[k]):
        sp = q2(sell[pid][1] / sell[pid][0]) if sell[pid][0] else ''
        bp = q2(buy[pid][1] / buy[pid][0]) if buy[pid][0] else ''
        mp = q2(sum(mk[pid], D0) / len(mk[pid])) if mk[pid] else ''
        margin = sp - bp if sp != '' and bp != '' else ''
        rows.append([names[pid], mp, bp, sp, margin, _pct(margin, sp) if margin != '' and sp else '',
                     sp - mp if sp != '' and mp != '' else '', sell[pid][0]])
    tl = sum((sell[k][0] for k in sell), D0)
    ts = sum((sell[k][1] for k in sell), D0)
    tb = sum((buy[k][1] for k in buy), D0)
    tbl = sum((buy[k][0] for k in buy), D0)
    s = {'currency': X.ccy, 'selling_price': q2(ts / tl) if tl else D0, 'buying_price': q2(tb / tbl) if tbl else D0,
         'litres_sold': tl, 'products': len(rows)}
    s['margin_per_litre'] = s['selling_price'] - s['buying_price'] if tl and tbl else D0
    return {'title': _ccy_title(f'Our Prices against the Market, {df} to {dt}', X),
            'columns': ['Product', 'Market price per L', 'Our buying price per L', 'Our selling price per L', 'Margin per L', 'Margin %',
                        'Selling vs market per L', 'Litres sold'], 'rows': rows, 'summary': s}


def report_margin_trend(f):
    """Average buying price, selling price and margin per litre, month by month."""
    X = _Fx(f)
    df, dt = _period(f)
    sell, buy = defaultdict(lambda: [D0, D0]), defaultdict(lambda: [D0, D0])
    for mth, _p_, _c, q, s in _sales_actual(f, X):
        sell[mth][0] += q; sell[mth][1] += s
    for l in _buy_lines(f, df, dt):
        k = l.invoice.invoice_date.strftime('%Y-%m')
        buy[k][0] += l.quantity; buy[k][1] += X.doc(l.invoice, l.line_total, l.invoice.invoice_date)
    rows = []
    for mth in _months(df, dt):
        sp = q2(sell[mth][1] / sell[mth][0]) if sell[mth][0] else ''
        bp = q2(buy[mth][1] / buy[mth][0]) if buy[mth][0] else ''
        mg = sp - bp if sp != '' and bp != '' else ''
        rows.append([mth, sell[mth][0], bp, sp, mg, _pct(mg, sp) if mg != '' and sp else ''])
    good = [r[4] for r in rows if r[4] != '']
    s = {'currency': X.ccy, 'average_margin_per_litre': q2(sum(good, D0) / len(good)) if good else D0,
         'best_month_margin': max(good) if good else D0, 'worst_month_margin': min(good) if good else D0, 'months': len(rows)}
    return {'title': _ccy_title(f'Margin per Litre by Month, {df} to {dt}', X),
            'columns': ['Month', 'Litres sold', 'Average buying price per L', 'Average selling price per L', 'Margin per L', 'Margin %'],
            'rows': rows, 'summary': s}


def report_supplier_price_comparison(f):
    """The price each supplier quotes for each product, against the cheapest."""
    X = _Fx(f)
    df, dt = _period(f)
    qs = m.SupplierPrice.objects.filter(company_id__in=f['company_ids'], effective_date__lte=dt).select_related('supplier', 'product') \
        .order_by('effective_date', 'id')
    if f['product']:
        qs = qs.filter(product_id=f['product'])
    if _p(f).get('supplier'):
        qs = qs.filter(supplier_id=_p(f)['supplier'])
    g = defaultdict(list)
    for r in qs:
        g[(r.product.name, r.supplier.name)].append((r.effective_date, _to_rep(X, r.company_id, r.currency_id, r.price, r.effective_date), r.source))
    cheapest = {}
    for (prod, _sup), pts in g.items():
        last = pts[-1][1]
        if last and (prod not in cheapest or last < cheapest[prod]):
            cheapest[prod] = last
    rows = []
    for (prod, sup), pts in sorted(g.items()):
        last = pts[-1]
        inp = [p[1] for p in pts if df <= p[0] <= dt]
        rows.append([prod, sup, last[1], last[0], last[2].title(), min(inp) if inp else '', max(inp) if inp else '',
                     q2(sum(inp, D0) / len(inp)) if inp else '', len(inp),
                     _pct(last[1] - cheapest[prod], cheapest[prod]) if cheapest.get(prod) else ''])
    return {'title': _ccy_title(f'Supplier Price Comparison as at {dt}', X),
            'columns': ['Product', 'Supplier', 'Latest price per L', 'Since', 'Source', 'Lowest in period', 'Highest in period',
                        'Average in period', 'Price changes in period', 'Above cheapest %'], 'rows': rows,
            'summary': {'currency': X.ccy, 'prices': len(rows), 'suppliers': len({r[1] for r in rows}), 'products': len({r[0] for r in rows}),
                        'dearest_above_cheapest_pct': max((r[9] for r in rows if r[9] != ''), default=D0)}}


def report_sales_quotations(f):
    """Every sales quotation in the period with its result, and the share that were won."""
    X = _Fx(f)
    df, dt = _period(f)
    qs = m.SalesQuotation.objects.filter(company_id__in=f['company_ids'], quote_date__gte=df, quote_date__lte=dt).select_related('customer', 'product') \
        .order_by('-quote_date', '-id')
    if f['customer']:
        qs = qs.filter(customer_id=f['customer'])
    if f['product']:
        qs = qs.filter(product_id=f['product'])
    rows, cnt, val = [], defaultdict(int), defaultdict(lambda: D0)
    for q in qs[:3000]:
        v = X.doc(q, q.quantity * q.selling_price, q.quote_date)
        cnt[q.status] += 1; val[q.status] += v
        rows.append([q.quote_date, q.reference, q.customer.name, q.product.name, q.quantity, X.doc(q, q.selling_price, q.quote_date), v,
                     X.doc(q, q.expected_profit, q.quote_date), q.valid_until or '', q.status.title()])
    won = cnt['ACCEPTED'] + cnt['CONVERTED']
    decided = won + cnt['REJECTED'] + cnt['EXPIRED']
    return {'title': _ccy_title(f'Sales Quotations, {df} to {dt}', X),
            'columns': ['Date', 'Quotation', 'Customer', 'Product', 'Litres', 'Price per L', 'Quoted value', 'Expected profit', 'Valid until', 'Status'],
            'rows': rows, 'summary': {'currency': X.ccy, 'quotations': len(rows), 'won': won, 'win_rate_pct': _pct(Decimal(won), Decimal(decided)) if decided else D0,
                                      'value_won': val['ACCEPTED'] + val['CONVERTED'], 'value_open': val['DRAFT'] + val['SENT']}}


def report_contract_vs_market(f):
    """The price in each customer contract against the latest market price."""
    X = _Fx(f)
    dt = f['date_to']
    latest = {}
    for r in m.MarketPrice.objects.filter(company_id__in=f['company_ids'], reference_date__lte=dt).order_by('reference_date', 'id'):
        latest[(r.company_id, r.product_id)] = (_to_rep(X, r.company_id, r.currency_id, r.base_price, r.reference_date), r.reference_date)
    qs = m.CustomerContract.objects.filter(company_id__in=f['company_ids'], status='ACTIVE', valid_from__lte=dt).select_related('customer', 'product') \
        .filter(Q(valid_to__isnull=True) | Q(valid_to__gte=dt))
    if f['customer']:
        qs = qs.filter(customer_id=f['customer'])
    if f['product']:
        qs = qs.filter(product_id=f['product'])
    rows = []
    for c in qs.order_by('customer__name'):
        price = X.doc(c, c.price_per_litre, dt)
        mp = latest.get((c.company_id, c.product_id))
        diff = price - mp[0] if mp else ''
        rows.append([c.customer.name, c.reference, c.product.name, c.pricing_method.title().replace('_', ' '), price, mp[0] if mp else '',
                     diff, _pct(diff, mp[0]) if mp and mp[0] else '', c.contract_quantity, c.valid_to or ''])
    return {'title': _ccy_title(f'Customer Contract Prices against the Market as at {dt}', X),
            'columns': ['Customer', 'Contract', 'Product', 'Pricing', 'Contract price per L', 'Latest market price per L', 'Difference per L',
                        'Difference %', 'Contract litres', 'Valid to'], 'rows': rows,
            'summary': {'currency': X.ccy, 'contracts': len(rows), 'below_market': sum(1 for r in rows if r[6] != '' and r[6] < 0),
                        'above_market': sum(1 for r in rows if r[6] != '' and r[6] > 0)}}


# ============================================================================================= 15. APPROVALS AND CREDIT CONTROL
def _approval_usd(X, req, on):
    t = req.target
    if t is not None and getattr(t, 'currency_id', None) and hasattr(t, 'exchange_rate'):
        return X.doc(t, req.amount, on)
    return X.fn(req.company_id, req.amount, on)


def report_approvals_pending(f):
    """Requests waiting for a decision, the oldest first."""
    X = _Fx(f)
    dt = f['date_to']
    qs = m.ApprovalRequest.objects.filter(company_id__in=f['company_ids'], status='PENDING').select_related('created_by').order_by('created_at')
    rows, tot = [], D0
    for r in qs[:2000]:
        d = r.created_at.date()
        amt = _approval_usd(X, r, d)
        tot += amt
        rows.append([d, max((dt - d).days, 0), r.doc_type, r.summary, amt, (r.created_by.get_full_name() or r.created_by.username) if r.created_by_id else ''])
    return {'title': _ccy_title(f'Approvals Waiting as at {dt}', X),
            'columns': ['Submitted', 'Waiting (days)', 'Type', 'Summary', 'Amount', 'Submitted by'], 'rows': rows,
            'summary': {'currency': X.ccy, 'waiting': len(rows), 'value': tot, 'oldest_days': max((r[1] for r in rows), default=0),
                        'over_3_days': sum(1 for r in rows if r[1] > 3)}}


def report_approvals_turnaround(f):
    """How many requests each document type raised, how they were decided and how long it took."""
    df, dt = _period(f)
    g = defaultdict(lambda: {'n': 0, 'ok': 0, 'no': 0, 'open': 0, 'hrs': []})
    for r in m.ApprovalRequest.objects.filter(company_id__in=f['company_ids'], created_at__date__gte=df, created_at__date__lte=dt):
        a = g[r.doc_type]
        a['n'] += 1
        if r.status == 'APPROVED':
            a['ok'] += 1
        elif r.status == 'REJECTED':
            a['no'] += 1
        elif r.status == 'PENDING':
            a['open'] += 1
        if r.decided_at:
            a['hrs'].append(Decimal((r.decided_at - r.created_at).total_seconds()) / 3600)
    rows = []
    for k, a in sorted(g.items(), key=lambda x: -x[1]['n']):
        rows.append([k, a['n'], a['ok'], a['no'], a['open'], _pct(Decimal(a['ok']), Decimal(a['n'] - a['open'])) if a['n'] - a['open'] else '',
                     q2(sum(a['hrs'], D0) / len(a['hrs'])) if a['hrs'] else '', q2(max(a['hrs'])) if a['hrs'] else ''])
    if rows:
        allh = [h for a in g.values() for h in a['hrs']]
        rows.append(['TOTAL', sum(r[1] for r in rows), sum(r[2] for r in rows), sum(r[3] for r in rows), sum(r[4] for r in rows), '',
                     q2(sum(allh, D0) / len(allh)) if allh else '', q2(max(allh)) if allh else ''])
    t = rows[-1] if rows else [0] * 8
    return {'title': f'Approval Turnaround, {df} to {dt}',
            'columns': ['Document type', 'Requests', 'Approved', 'Rejected', 'Still waiting', 'Approved %', 'Average hours to decide', 'Slowest (hours)'],
            'rows': rows, 'summary': {'requests': t[1], 'approved': t[2], 'rejected': t[3], 'waiting': t[4], 'average_hours': t[6] or D0}}


def report_credit_exceptions(f):
    """Customers at or over their credit limit, or on hold or blocked."""
    X = _Fx(f)
    as_of = f['date_to']
    g = defaultdict(lambda: {'out': D0, 'late': D0, 'max': 0})
    cust = {}
    for r in _receivables(f, X):
        a = g[r['cust'].id]
        cust[r['cust'].id] = r['cust']
        a['out'] += r['out']
        if r['late'] > 0:
            a['late'] += r['out']
        a['max'] = max(a['max'], r['late'])
    for c in m.Customer.objects.filter(company_id__in=f['company_ids']).exclude(status='ACTIVE'):
        cust[c.id] = c
        g[c.id]
    rows = []
    for cid, c in cust.items():
        a = g[cid]
        limit = X.fn(c.company_id, c.credit_limit, as_of)
        used = _pct(a['out'], limit) if limit else ''
        flags = []
        if limit and a['out'] > limit:
            flags.append('Over limit')
        elif used != '' and used >= 80:
            flags.append('Near limit')
        if c.status != 'ACTIVE':
            flags.append(c.status.title().replace('_', ' '))
        if not flags:
            continue
        rows.append([c.name, c.status.title().replace('_', ' '), limit, a['out'], used, max(a['out'] - limit, D0) if limit else '',
                     a['late'], a['max'], ', '.join(flags)])
    rows.sort(key=lambda r: -(r[4] if r[4] != '' else -1))
    return {'title': _ccy_title(f'Credit Exceptions as at {as_of}', X),
            'columns': ['Customer', 'Status', 'Credit limit', 'Outstanding', 'Limit used %', 'Over limit by', 'Overdue amount', 'Oldest (days overdue)', 'Flag'],
            'rows': rows, 'summary': {'currency': X.ccy, 'customers': len(rows), 'over_limit': sum(1 for r in rows if 'Over limit' in r[8]),
                                      'near_limit': sum(1 for r in rows if 'Near limit' in r[8]), 'on_hold_or_blocked': sum(1 for r in rows if r[1] in ('On Hold', 'Blocked')),
                                      'over_limit_amount': sum((r[5] for r in rows if r[5] != ''), D0)}}


def report_contracts_expiring(f):
    """Customer, supplier and haulier contracts that have ended or end soon."""
    as_of = f['date_to']
    days = max(7, min(int(_p(f).get('days') or 90), 365))
    horizon = as_of + timedelta(days=days)
    co = f['company_ids']
    out = []
    for c in m.CustomerContract.objects.filter(company_id__in=co, status='ACTIVE', valid_to__isnull=False, valid_to__lte=horizon).select_related('customer', 'product'):
        out.append(['Customer', c.customer.name, c.reference, c.product.name, c.valid_to])
    for c in m.SupplierContract.objects.filter(company_id__in=co, status='ACTIVE', end_date__isnull=False, end_date__lte=horizon).select_related('supplier', 'product'):
        out.append(['Supplier', c.supplier.name, c.reference, c.product.name if c.product_id else '', c.end_date])
    for c in m.TransporterContract.objects.filter(company_id__in=co, status='ACTIVE', end_date__isnull=False, end_date__lte=horizon).select_related('transporter'):
        out.append(['Haulier', c.transporter.name, c.reference, '', c.end_date])
    out.sort(key=lambda r: r[4])
    rows = [[*r, (r[4] - as_of).days, 'Ended, still marked active' if r[4] < as_of else 'Ends soon'] for r in out]
    return {'title': f'Contracts Ending within {days} Days of {as_of}',
            'columns': ['Contract with', 'Name', 'Contract', 'Product', 'Ends', 'Days left', 'Status'], 'rows': rows,
            'summary': {'contracts': len(rows), 'already_ended': sum(1 for r in rows if r[5] < 0), 'ending_in_30_days': sum(1 for r in rows if 0 <= r[5] <= 30)}}


# ============================================================================================= fleet, advances, credits, group
LEAVE_ENTITLEMENT_DAYS = 21          # statutory minimum annual leave in Kenya; shown in the leave balance note


def _usd(X, company_id, currency_id, amount, on):
    """An amount in a document's own currency (blank = the entity's own currency) in the reporting currency."""
    if not amount:
        return D0
    on = svc.as_date(on)
    fc = X.company(company_id).functional_currency_id
    cur = currency_id or fc
    if cur == X.ccy:
        return q2(Decimal(amount))
    if cur == fc:
        return X.fn(company_id, amount, on)
    r = m.ExchangeRate.objects.filter(from_currency_id=cur, to_currency_id=X.ccy, rate_date__lte=on).order_by('-rate_date', '-id').first()
    if r and r.rate:
        return q2(Decimal(amount) * r.rate)
    r = m.ExchangeRate.objects.filter(from_currency_id=X.ccy, to_currency_id=cur, rate_date__lte=on).order_by('-rate_date', '-id').first()
    if r and r.rate:
        return q2(Decimal(amount) / r.rate)
    return X.fn(company_id, amount, on)


def _horizon(f, default=60):
    try:
        return max(7, min(int(_p(f).get('days') or default), 365))
    except (TypeError, ValueError):
        return default


def _expiry_status(left, horizon):
    if left < 0:
        return 'Expired'
    if left <= 30:
        return 'Due within 30 days'
    if left <= horizon:
        return 'Due soon'
    return 'Valid'


def _nice(v):
    return (v or '').replace('_', ' ').capitalize()


# ---------------------------------------------------------------------------------------------- fleet compliance
def report_fleet_compliance(f):
    """Truck insurance, inspections, vehicle documents and driver licences that have expired or expire soon."""
    as_of, co = f['date_to'], f['company_ids']
    hz = _horizon(f)
    limit = as_of + timedelta(days=hz)
    items, missing = [], 0
    for v in m.Vehicle.objects.filter(company_id__in=co).exclude(status='INACTIVE'):
        for label, d in (('Truck insurance', v.insurance_expiry), ('Truck inspection', v.inspection_expiry)):
            if d is None:
                missing += 1
            elif d <= limit:
                items.append([label, v.registration_number, '', d])
    for d in m.VehicleDocument.objects.filter(company_id__in=co, expiry_date__isnull=False, expiry_date__lte=limit).select_related('vehicle'):
        items.append([f'Truck {_nice(d.doc_type).lower()}', d.vehicle.registration_number, d.number, d.expiry_date])
    for d in m.Driver.objects.filter(company_id__in=co, employment_status='ACTIVE'):
        if d.licence_expiry is None:
            missing += 1
        elif d.licence_expiry <= limit:
            items.append(['Driver licence', d.full_name, d.licence_number, d.licence_expiry])
    items.sort(key=lambda r: r[3])
    rows = [[r[0], r[1], r[2], r[3], (r[3] - as_of).days, _expiry_status((r[3] - as_of).days, hz)] for r in items]
    return {'title': f'Fleet Compliance Expiry within {hz} Days of {as_of}',
            'columns': ['Item', 'Truck or driver', 'Number', 'Expires', 'Days left', 'Status'], 'rows': rows,
            'summary': {'items': len(rows), 'expired': sum(1 for r in rows if r[4] < 0),
                        'due_in_30_days': sum(1 for r in rows if 0 <= r[4] <= 30), 'dates_missing': missing,
                        'note': 'Trucks that are inactive and drivers who are not active are left out. "Dates missing" counts trucks and drivers with no expiry date recorded.'}}


def report_vehicle_documents(f):
    """Every vehicle document on file with its expiry."""
    as_of, hz = f['date_to'], _horizon(f)
    rows = []
    qs = m.VehicleDocument.objects.filter(company_id__in=f['company_ids']).select_related('vehicle').order_by('vehicle__registration_number', 'doc_type')
    for d in qs:
        left = (d.expiry_date - as_of).days if d.expiry_date else ''
        rows.append([d.vehicle.registration_number, _nice(d.doc_type), d.number, d.expiry_date or '', left,
                     _expiry_status(left, hz) if left != '' else 'No expiry date', 'Yes' if d.file else 'No'])
    return {'title': f'Vehicle Documents as at {as_of}',
            'columns': ['Truck', 'Document', 'Number', 'Expires', 'Days left', 'Status', 'File uploaded'], 'rows': rows,
            'summary': {'documents': len(rows), 'expired': sum(1 for r in rows if r[4] != '' and r[4] < 0),
                        'no_file': sum(1 for r in rows if r[6] == 'No')}}


def _maint_usd(X, r):
    return _usd(X, r.company_id, r.currency_id, r.cost, r.maintenance_date)


def report_maintenance_due(f):
    """The last service of each kind per truck, and when the next one is due."""
    as_of, hz, X = f['date_to'], _horizon(f), _Fx(f)
    limit = as_of + timedelta(days=hz)
    latest = {}
    qs = m.VehicleMaintenance.objects.filter(company_id__in=f['company_ids']).select_related('vehicle').order_by('-maintenance_date', '-id')
    for r in qs:
        latest.setdefault((r.vehicle_id, r.maintenance_type), r)
    rows = []
    for r in latest.values():
        if r.next_due_date and r.next_due_date <= limit and r.vehicle.status != 'INACTIVE':
            left = (r.next_due_date - as_of).days
            rows.append([r.vehicle.registration_number, _nice(r.maintenance_type), r.maintenance_date, r.next_due_date, left,
                         'Overdue' if left < 0 else ('Due within 30 days' if left <= 30 else 'Due soon'), _maint_usd(X, r), r.odometer_km or ''])
    rows.sort(key=lambda x: x[4])
    return {'title': _ccy_title(f'Maintenance Due within {hz} Days of {as_of}', X),
            'columns': ['Truck', 'Kind', 'Last done', 'Next due', 'Days left', 'Status', 'Last cost', 'Odometer km'], 'rows': rows,
            'summary': {'due': len(rows), 'overdue': sum(1 for r in rows if r[4] < 0),
                        'due_in_30_days': sum(1 for r in rows if 0 <= r[4] <= 30),
                        'note': 'Only trucks with a "next due" date on their last service record are listed.'}}


def report_maintenance_history(f):
    df, dt = _period(f)
    X = _Fx(f)
    rows = []
    qs = m.VehicleMaintenance.objects.filter(company_id__in=f['company_ids'], maintenance_date__gte=df, maintenance_date__lte=dt) \
        .select_related('vehicle').order_by('-maintenance_date', '-id')
    for r in qs:
        rows.append([r.maintenance_date, r.vehicle.registration_number, _nice(r.maintenance_type), r.description, r.vendor,
                     r.odometer_km or '', _maint_usd(X, r), r.next_due_date or ''])
    total = sum((r[6] for r in rows), D0)
    if rows:
        rows.append(['TOTAL', '', '', '', '', '', total, ''])
    return {'title': _ccy_title(f'Maintenance History, {df} to {dt}', X),
            'columns': ['Date', 'Truck', 'Kind', 'What was done', 'Workshop', 'Odometer km', 'Cost', 'Next due'], 'rows': rows,
            'summary': {'jobs': max(len(rows) - 1, 0), 'cost': total}}


def report_maintenance_cost(f):
    """Maintenance, repairs and tyres per truck, with the cost per kilometre driven."""
    df, dt = _period(f)
    X = _Fx(f)
    g = defaultdict(lambda: {'maint': D0, 'repair': D0, 'jobs': 0, 'trips': 0, 'km': D0})
    veh = {}
    for r in m.VehicleMaintenance.objects.filter(company_id__in=f['company_ids'], maintenance_date__gte=df, maintenance_date__lte=dt).select_related('vehicle'):
        a = g[r.vehicle_id]; veh[r.vehicle_id] = r.vehicle
        a['maint'] += _maint_usd(X, r); a['jobs'] += 1
    for r in m.VehicleExpense.objects.filter(company_id__in=f['company_ids'], expense_date__gte=df, expense_date__lte=dt,
                                             expense_type__in=('REPAIR', 'TYRES')).select_related('vehicle'):
        a = g[r.vehicle_id]; veh[r.vehicle_id] = r.vehicle
        a['repair'] += X.fn(r.company_id, r.amount, r.expense_date)
    for s in _own_trips(f, df, dt):
        a = g[s.vehicle_id]; veh[s.vehicle_id] = s.vehicle
        a['trips'] += 1; a['km'] += s.distance_km or D0
    rows = []
    for vid, a in sorted(g.items(), key=lambda x: -(x[1]['maint'] + x[1]['repair'])):
        tot = a['maint'] + a['repair']
        rows.append([veh[vid].registration_number, a['jobs'], a['maint'], a['repair'], tot, a['trips'], a['km'],
                     q2(tot / a['km']) if a['km'] else ''])
    if rows:
        km = sum((r[6] for r in rows), D0); tot = sum((r[4] for r in rows), D0)
        rows.append(['TOTAL', sum(r[1] for r in rows), sum((r[2] for r in rows), D0), sum((r[3] for r in rows), D0), tot,
                     sum(r[5] for r in rows), km, q2(tot / km) if km else ''])
    return {'title': _ccy_title(f'Maintenance Cost per Truck, {df} to {dt}', X),
            'columns': ['Truck', 'Service jobs', 'Maintenance', 'Repairs and tyres logged', 'Total', 'Trips', 'Distance km', 'Cost per km'],
            'rows': rows,
            'summary': {'trucks': max(len(rows) - 1, 0), 'total_cost': rows[-1][4] if rows else D0,
                        'note': 'Maintenance records and repair or tyre expenses logged against the truck. Distance is from our own trips.'}}


def report_fleet_overview(f):
    """One line per truck: status, papers, driver and use."""
    df, dt = _period(f)
    as_of, co = f['date_to'], f['company_ids']
    drivers = {}
    for a in m.VehicleAssignment.objects.filter(company_id__in=co, status='ACTIVE').select_related('driver').order_by('start_at'):
        drivers[a.vehicle_id] = a.driver.full_name
    use = defaultdict(lambda: [0, D0])
    for s in _own_trips(f, df, dt):
        use[s.vehicle_id][0] += 1; use[s.vehicle_id][1] += s.distance_km or D0
    rows = []
    for v in m.Vehicle.objects.filter(company_id__in=co).order_by('registration_number'):
        left = [(d - as_of).days for d in (v.insurance_expiry, v.inspection_expiry) if d]
        rows.append([v.registration_number, f'{v.make} {v.model}'.strip(), _nice(v.ownership), _nice(v.status), v.odometer_km or '',
                     v.insurance_expiry or '', v.inspection_expiry or '', min(left) if left else '', drivers.get(v.id, ''),
                     use[v.id][0], use[v.id][1]])
    return {'title': f'Fleet Overview, {df} to {dt}',
            'columns': ['Truck', 'Make and model', 'Ownership', 'Status', 'Odometer km', 'Insurance expires', 'Inspection expires',
                        'Days to nearest expiry', 'Driver now', 'Trips', 'Distance km'], 'rows': rows,
            'summary': {'trucks': len(rows), 'available': sum(1 for r in rows if r[3] == 'Available'),
                        'on_trip': sum(1 for r in rows if r[3] == 'On trip'), 'in_maintenance': sum(1 for r in rows if r[3] == 'Maintenance'),
                        'papers_expired': sum(1 for r in rows if r[7] != '' and r[7] < 0)}}


# ---------------------------------------------------------------------------------------------- trip advances and border
def _advances(f):
    return m.TripAdvance.objects.filter(company_id__in=f['company_ids']).select_related('shipment', 'recipient', 'company').prefetch_related('lines')


def _adv_facts(a, X):
    on = _day(a.paid_at) or a.created_at.date()
    paid = _usd(X, a.company_id, a.currency_id, a.paid_amount, on)
    spent = _usd(X, a.company_id, a.currency_id, sum((l.actual_amount or D0 for l in a.lines.all()), D0), on)
    back = _usd(X, a.company_id, a.currency_id, a.returned_amount, on)
    return paid, spent, back


def _adv_who(a):
    return a.recipient.full_name if a.recipient_id else (a.recipient_name or 'Not named')


def report_advances_outstanding(f):
    """Advances given to drivers that are not yet accounted for."""
    as_of, X = f['date_to'], _Fx(f)
    rows = []
    for a in _advances(f).filter(status__in=('PAID', 'RECONCILIATION_PENDING'), paid_at__isnull=False):
        paid, spent, back = _adv_facts(a, X)
        days = (as_of - _day(a.paid_at)).days
        rows.append([a.reference, a.shipment.reference, _adv_who(a), _day(a.paid_at), days, paid, spent, back, paid - spent - back, _nice(a.status)])
    rows.sort(key=lambda r: -r[4])
    tot = sum((r[8] for r in rows), D0)
    if rows:
        rows.append(['TOTAL', '', '', '', '', sum((r[5] for r in rows), D0), sum((r[6] for r in rows), D0), sum((r[7] for r in rows), D0), tot, ''])
    n = len(rows) - 1 if rows else 0
    return {'title': _ccy_title(f'Advances Not Yet Accounted For as at {as_of}', X),
            'columns': ['Advance', 'Shipment', 'Given to', 'Paid on', 'Days out', 'Paid', 'Spent so far', 'Returned', 'Not accounted for', 'Status'],
            'rows': rows,
            'summary': {'advances': n, 'paid': rows[-1][5] if rows else D0, 'not_accounted_for': tot,
                        'oldest_days': rows[0][4] if rows else 0, 'over_14_days': sum(1 for r in rows[:n] if r[4] > 14)}}


def report_advance_reconciliation(f):
    """Advances that were reconciled in the period: paid against spent and returned."""
    df, dt = _period(f)
    X = _Fx(f)
    rows = []
    for a in _advances(f).filter(status='RECONCILED'):
        done = _day(a.reconciled_at) or _day(a.paid_at)
        if not done or done < df or done > dt:
            continue
        paid, spent, back = _adv_facts(a, X)
        rows.append([a.reference, a.shipment.reference, _adv_who(a), _day(a.paid_at), done,
                     (done - _day(a.paid_at)).days if a.paid_at else '', paid, spent, back, paid - spent - back])
    rows.sort(key=lambda r: r[4])
    if rows:
        rows.append(['TOTAL', '', '', '', '', '', *(sum((r[i] for r in rows), D0) for i in (6, 7, 8, 9))])
    return {'title': _ccy_title(f'Advance Reconciliation, {df} to {dt}', X),
            'columns': ['Advance', 'Shipment', 'Given to', 'Paid on', 'Reconciled on', 'Days to reconcile', 'Paid', 'Spent', 'Returned', 'Difference'],
            'rows': rows,
            'summary': {'reconciled': max(len(rows) - 1, 0), 'paid': rows[-1][6] if rows else D0, 'difference': rows[-1][9] if rows else D0,
                        'note': 'A difference is cash paid out that is neither spent nor returned. It should be zero.'}}


def report_advances_by_recipient(f):
    df, dt = _period(f)
    X = _Fx(f)
    g = defaultdict(lambda: {'n': 0, 'paid': D0, 'spent': D0, 'back': D0, 'open': D0, 'days': [], })
    for a in _advances(f).filter(paid_at__isnull=False):
        if not df <= _day(a.paid_at) <= dt:
            continue
        paid, spent, back = _adv_facts(a, X)
        r = g[_adv_who(a)]
        r['n'] += 1; r['paid'] += paid; r['spent'] += spent; r['back'] += back
        if a.status in ('PAID', 'RECONCILIATION_PENDING'):
            r['open'] += paid - spent - back
        elif a.status == 'RECONCILED' and a.reconciled_at:
            r['days'].append((_day(a.reconciled_at) - _day(a.paid_at)).days)
    rows = [[k, v['n'], v['paid'], v['spent'], v['back'], v['open'], q2(Decimal(sum(v['days'])) / len(v['days'])) if v['days'] else '']
            for k, v in sorted(g.items(), key=lambda x: -x[1]['paid'])]
    if rows:
        rows.append(['TOTAL', sum(r[1] for r in rows), *(sum((r[i] for r in rows), D0) for i in (2, 3, 4, 5)), ''])
    return {'title': _ccy_title(f'Advances by Recipient, {df} to {dt}', X),
            'columns': ['Given to', 'Advances', 'Paid', 'Spent', 'Returned', 'Still to account for', 'Average days to reconcile'], 'rows': rows,
            'summary': {'people': max(len(rows) - 1, 0), 'paid': rows[-1][2] if rows else D0, 'still_to_account_for': rows[-1][5] if rows else D0}}


def report_advance_spend_by_category(f):
    df, dt = _period(f)
    X = _Fx(f)
    g = defaultdict(lambda: {'n': 0, 'budget': D0, 'approved': D0, 'actual': D0})
    for a in _advances(f).filter(paid_at__isnull=False).exclude(status='CANCELLED'):
        on = _day(a.paid_at)
        if not df <= on <= dt:
            continue
        for l in a.lines.all():
            r = g[l.category.name]
            r['n'] += 1
            r['budget'] += _usd(X, a.company_id, a.currency_id, l.budget_amount, on)
            r['approved'] += _usd(X, a.company_id, a.currency_id, l.approved_amount, on)
            r['actual'] += _usd(X, a.company_id, a.currency_id, l.actual_amount, on)
    rows = [[k, v['n'], v['budget'], v['approved'], v['actual'], v['approved'] - v['actual'], _pct(v['actual'], v['approved'])]
            for k, v in sorted(g.items(), key=lambda x: -x[1]['actual'])]
    if rows:
        ap, ac = sum((r[3] for r in rows), D0), sum((r[4] for r in rows), D0)
        rows.append(['TOTAL', sum(r[1] for r in rows), sum((r[2] for r in rows), D0), ap, ac, ap - ac, _pct(ac, ap)])
    return {'title': _ccy_title(f'Advance Spending by Category, {df} to {dt}', X),
            'columns': ['Category', 'Lines', 'Budget', 'Approved', 'Spent', 'Approved less spent', 'Spent of approved %'], 'rows': rows,
            'summary': {'categories': max(len(rows) - 1, 0), 'approved': rows[-1][3] if rows else D0, 'spent': rows[-1][4] if rows else D0}}


def _declarations(f, df, dt):
    """Declarations dated in the period: by export date, or by the day it was made when no export date is set."""
    qs = m.ExportDeclaration.objects.filter(company_id__in=f['company_ids']).select_related('shipment', 'border_crossing').order_by('-created_at')
    return [d for d in qs if df <= (d.export_date or d.created_at.date()) <= dt]


def report_export_declarations(f):
    df, dt = _period(f)
    rows = []
    for d in _declarations(f, df, dt):
        days = (d.clearance_date - d.export_date).days if d.clearance_date and d.export_date else ''
        rows.append([d.reference, d.shipment.reference, d.declaration_number, d.border_crossing.name if d.border_crossing_id else '',
                     d.customs_broker, d.export_date or '', d.clearance_date or '', days, _nice(d.status)])
    return {'title': f'Export Declarations, {df} to {dt}',
            'columns': ['Declaration', 'Shipment', 'Customs number', 'Border', 'Customs broker', 'Exported', 'Cleared', 'Days to clear', 'Status'],
            'rows': rows,
            'summary': {'declarations': len(rows), 'cleared': sum(1 for r in rows if r[8] == 'Cleared'),
                        'queried': sum(1 for r in rows if r[8] == 'Queried'), 'rejected': sum(1 for r in rows if r[8] == 'Rejected'),
                        'not_cleared': sum(1 for r in rows if r[8] in ('Draft', 'Submitted', 'Queried'))}}


def report_border_performance(f):
    df, dt = _period(f)
    g = defaultdict(lambda: {'n': 0, 'cleared': 0, 'queried': 0, 'rejected': 0, 'open': 0, 'days': []})
    for d in _declarations(f, df, dt):
        r = g[d.border_crossing.name if d.border_crossing_id else 'Border not set']
        r['n'] += 1
        r['cleared'] += d.status == 'CLEARED'; r['queried'] += d.status == 'QUERIED'; r['rejected'] += d.status == 'REJECTED'
        r['open'] += d.status in ('DRAFT', 'SUBMITTED')
        if d.clearance_date and d.export_date:
            r['days'].append((d.clearance_date - d.export_date).days)
    rows = [[k, v['n'], v['cleared'], v['queried'], v['rejected'], v['open'],
             q2(Decimal(sum(v['days'])) / len(v['days'])) if v['days'] else '', max(v['days']) if v['days'] else '']
            for k, v in sorted(g.items(), key=lambda x: -x[1]['n'])]
    return {'title': f'Border Crossing Performance, {df} to {dt}',
            'columns': ['Border', 'Declarations', 'Cleared', 'Queried', 'Rejected', 'Not yet submitted or cleared', 'Average days to clear', 'Longest days'],
            'rows': rows,
            'summary': {'borders': len(rows), 'declarations': sum(r[1] for r in rows), 'cleared': sum(r[2] for r in rows),
                        'queried': sum(r[3] for r in rows), 'rejected': sum(r[4] for r in rows)}}


def report_compliance_status(f):
    """Required export, import and transit documents: which are in, which are still missing."""
    df, dt = _period(f)
    g = defaultdict(lambda: {'n': 0, 'provided': 0, 'pending': 0, 'waived': 0, 'na': 0, 'mand': False, 'for': ''})
    qs = m.ShipmentComplianceCheck.objects.filter(company_id__in=f['company_ids']).select_related('requirement', 'shipment')
    for c in qs:
        on = c.shipment.loading_date or c.created_at.date()
        if not df <= on <= dt:
            continue
        r = g[c.requirement.name]
        r['n'] += 1; r['mand'] = c.requirement.mandatory; r['for'] = _nice(c.requirement.applies_to)
        r['provided'] += c.status == 'PROVIDED'; r['pending'] += c.status == 'PENDING'
        r['waived'] += c.status == 'WAIVED'; r['na'] += c.status == 'NOT_APPLICABLE'
    rows = []
    for k, v in sorted(g.items(), key=lambda x: -x[1]['pending']):
        due = v['n'] - v['na']
        rows.append([k, v['for'], 'Yes' if v['mand'] else 'No', v['n'], v['provided'], v['pending'], v['waived'], v['na'],
                     _pct(v['provided'] + v['waived'], due)])
    if rows:
        n = sum(r[3] for r in rows); pv = sum(r[4] for r in rows); wv = sum(r[6] for r in rows); na = sum(r[7] for r in rows)
        rows.append(['TOTAL', '', '', n, pv, sum(r[5] for r in rows), wv, na, _pct(pv + wv, n - na)])
    return {'title': f'Document Compliance Status, {df} to {dt}',
            'columns': ['Requirement', 'Applies to', 'Mandatory', 'Checks', 'Provided', 'Still pending', 'Waived', 'Not applicable', 'Complete %'],
            'rows': rows,
            'summary': {'requirements': max(len(rows) - 1, 0), 'pending': rows[-1][5] if rows else 0,
                        'complete_pct': rows[-1][8] if rows else ''}}


# ---------------------------------------------------------------------------------------------- credit notes, returns, adjustments
def report_sales_credit_notes(f):
    df, dt = _period(f)
    X = _Fx(f)
    qs = m.SalesCreditNote.objects.filter(company_id__in=f['company_ids'], note_date__gte=df, note_date__lte=dt) \
        .select_related('invoice__customer', 'product').order_by('-note_date', '-id')
    rows, drafts = [], 0
    for c in qs:
        if c.status != 'POSTED':
            drafts += 1
            continue
        rows.append([c.reference, c.note_date, c.invoice.customer.name, c.invoice.reference, c.product.name if c.product_id else '',
                     c.quantity, X.doc(c, c.total, c.note_date), c.reason])
    if rows:
        rows.append(['TOTAL', '', '', '', '', sum((r[5] for r in rows), D0), sum((r[6] for r in rows), D0), ''])
    return {'title': _ccy_title(f'Sales Credit Notes, {df} to {dt}', X),
            'columns': ['Credit note', 'Date', 'Customer', 'Invoice', 'Product', 'Litres', 'Total', 'Reason'], 'rows': rows,
            'summary': {'credit_notes': max(len(rows) - 1, 0), 'value': rows[-1][6] if rows else D0, 'drafts_not_shown': drafts}}


def report_supplier_credit_notes(f):
    df, dt = _period(f)
    X = _Fx(f)
    qs = m.SupplierCreditNote.objects.filter(company_id__in=f['company_ids'], note_date__gte=df, note_date__lte=dt) \
        .select_related('supplier', 'invoice').order_by('-note_date', '-id')
    rows, drafts = [], 0
    for c in qs:
        if c.status != 'POSTED':
            drafts += 1
            continue
        net, vat = X.doc(c, c.amount, c.note_date), X.doc(c, c.tax_amount, c.note_date)
        rows.append([c.reference, c.note_date, c.supplier.name, c.invoice.reference if c.invoice_id else '', net, vat, net + vat, c.reason])
    if rows:
        rows.append(['TOTAL', '', '', '', *(sum((r[i] for r in rows), D0) for i in (4, 5, 6)), ''])
    return {'title': _ccy_title(f'Supplier Credit Notes, {df} to {dt}', X),
            'columns': ['Credit note', 'Date', 'Supplier', 'Invoice', 'Net', 'VAT', 'Total', 'Reason'], 'rows': rows,
            'summary': {'credit_notes': max(len(rows) - 1, 0), 'value': rows[-1][6] if rows else D0, 'drafts_not_shown': drafts}}


def report_purchase_returns(f):
    df, dt = _period(f)
    X = _Fx(f)
    qs = m.PurchaseReturn.objects.filter(company_id__in=f['company_ids'], return_date__gte=df, return_date__lte=dt) \
        .select_related('goods_receipt__purchase_order__supplier').order_by('-return_date', '-id')
    rows = [[r.reference, r.return_date, r.goods_receipt.purchase_order.supplier.name, r.goods_receipt.reference, r.quantity,
             X.fn(r.company_id, r.value, r.return_date), r.reason] for r in qs]
    if rows:
        rows.append(['TOTAL', '', '', '', sum((r[4] for r in rows), D0), sum((r[5] for r in rows), D0), ''])
    return {'title': _ccy_title(f'Purchase Returns, {df} to {dt}', X),
            'columns': ['Return', 'Date', 'Supplier', 'Goods receipt', 'Litres', 'Value', 'Reason'], 'rows': rows,
            'summary': {'returns': max(len(rows) - 1, 0), 'litres': rows[-1][4] if rows else D0, 'value': rows[-1][5] if rows else D0}}


def report_stock_adjustments(f):
    """Approved stock gains and losses (dip differences, evaporation, theft), with the reason given."""
    df, dt = _period(f)
    X = _Fx(f)
    qs = m.StockAdjustment.objects.filter(company_id__in=f['company_ids'], adjustment_date__gte=df, adjustment_date__lte=dt) \
        .select_related('tank', 'product').order_by('-adjustment_date', '-id')
    rows, pending = [], 0
    for a in qs:
        if a.status == 'PENDING':
            pending += 1
        if a.status != 'APPROVED':
            continue
        rows.append([a.reference, a.adjustment_date, a.tank.name if hasattr(a.tank, 'name') else str(a.tank), a.product.name, a.quantity,
                     X.fn(a.company_id, a.value, a.adjustment_date), a.reason])
    gain = sum((r[4] for r in rows if r[4] > 0), D0)
    loss = sum((r[4] for r in rows if r[4] < 0), D0)
    if rows:
        rows.append(['TOTAL', '', '', '', gain + loss, sum((r[5] for r in rows), D0), ''])
    return {'title': _ccy_title(f'Stock Adjustments, {df} to {dt}', X),
            'columns': ['Adjustment', 'Date', 'Tank', 'Product', 'Litres (+ gain, - loss)', 'Value', 'Reason'], 'rows': rows,
            'summary': {'adjustments': max(len(rows) - 1, 0), 'litres_gained': gain, 'litres_lost': loss,
                        'net_value': rows[-1][5] if rows else D0, 'waiting_for_approval': pending}}


def report_credits_summary(f):
    """Credit notes, returns and stock adjustments side by side, month by month."""
    df, dt = _period(f)
    X = _Fx(f)
    co = f['company_ids']
    g = defaultdict(lambda: defaultdict(lambda: D0))
    for c in m.SalesCreditNote.objects.filter(company_id__in=co, note_date__gte=df, note_date__lte=dt, status='POSTED'):
        g[_month(c.note_date)]['sales'] += X.doc(c, c.total, c.note_date)
    for c in m.SupplierCreditNote.objects.filter(company_id__in=co, note_date__gte=df, note_date__lte=dt, status='POSTED'):
        g[_month(c.note_date)]['supplier'] += X.doc(c, c.amount + c.tax_amount, c.note_date)
    for r in m.PurchaseReturn.objects.filter(company_id__in=co, return_date__gte=df, return_date__lte=dt):
        g[_month(r.return_date)]['returns'] += X.fn(r.company_id, r.value, r.return_date)
    for a in m.StockAdjustment.objects.filter(company_id__in=co, adjustment_date__gte=df, adjustment_date__lte=dt, status='APPROVED'):
        v = X.fn(a.company_id, a.value, a.adjustment_date)
        g[_month(a.adjustment_date)]['gain' if a.quantity >= 0 else 'loss'] += v
    rows = []
    for mo in _months(df, dt):
        a = g[mo]
        rows.append([mo, a['sales'], a['supplier'], a['returns'], a['gain'], a['loss']])
    tot = [sum((r[i] for r in rows), D0) for i in range(1, 6)]
    if rows:
        rows.append(['TOTAL', *tot])
    return {'title': _ccy_title(f'Credits, Returns and Adjustments by Month, {df} to {dt}', X),
            'columns': ['Month', 'Sales credit notes', 'Supplier credit notes', 'Purchase returns', 'Stock gains', 'Stock losses'], 'rows': rows,
            'summary': {'sales_credit_notes': tot[0], 'supplier_credit_notes': tot[1], 'purchase_returns': tot[2],
                        'stock_losses': tot[4], 'stock_gains': tot[3]}}


# ---------------------------------------------------------------------------------------------- intercompany
def _ic_usd(X, t, amount):
    if not amount:
        return D0
    if t.currency_id == X.ccy:
        return q2(Decimal(amount))
    return q2(Decimal(amount) * (t.seller_rate or 1) * X.f(t.from_company_id, t.txn_date))


def _ic(f):
    co = f['company_ids']
    return m.IntercompanyTransaction.objects.filter(Q(from_company_id__in=co) | Q(to_company_id__in=co)).select_related('from_company', 'to_company', 'product')


def report_intercompany_transactions(f):
    df, dt = _period(f)
    X = _Fx(f)
    rows = []
    for t in _ic(f).filter(txn_date__gte=df, txn_date__lte=dt).order_by('-txn_date', '-id'):
        amt = _ic_usd(X, t, t.amount)
        rows.append([t.reference, t.txn_date, _nice(t.txn_type), t.from_company.name, t.to_company.name, t.product.name if t.product_id else '',
                     t.quantity or '', amt, _ic_usd(X, t, t.settled_amount), amt - _ic_usd(X, t, t.settled_amount), _nice(t.status)])
    if rows:
        rows.append(['TOTAL', '', '', '', '', '', sum((r[6] or D0 for r in rows), D0), *(sum((r[i] for r in rows), D0) for i in (7, 8, 9)), ''])
    return {'title': _ccy_title(f'Intercompany Transactions, {df} to {dt}', X),
            'columns': ['Reference', 'Date', 'Kind', 'Seller', 'Buyer', 'Product', 'Litres', 'Amount', 'Settled', 'Open', 'Status'], 'rows': rows,
            'summary': {'transactions': max(len(rows) - 1, 0), 'amount': rows[-1][7] if rows else D0, 'open': rows[-1][9] if rows else D0}}


def report_intercompany_balances(f):
    """What each company still owes another company in the group, with the last reconciliation result."""
    as_of, X = f['date_to'], _Fx(f)
    g = defaultdict(lambda: {'n': 0, 'total': D0, 'open': D0})
    for t in _ic(f).filter(txn_date__lte=as_of):
        r = g[(t.from_company_id, t.to_company_id)]
        r['n'] += 1
        r['total'] += _ic_usd(X, t, t.amount)
        r['open'] += _ic_usd(X, t, t.outstanding)
    names = {c.id: c.name for c in m.Company.objects.all()}
    rows = []
    for (a, b), v in sorted(g.items(), key=lambda x: -x[1]['open']):
        last = m.IntercompanyBalance.objects.filter(company_id=a, counterparty_id=b, as_of_date__lte=as_of).order_by('-as_of_date', '-id').first()
        rows.append([names.get(b, ''), names.get(a, ''), v['n'], v['total'], v['total'] - v['open'], v['open'],
                     last.as_of_date if last else '', ('Agrees' if last.difference == 0 else 'Differs') if last else 'Not checked'])
    if rows:
        rows.append(['TOTAL', '', sum(r[2] for r in rows), *(sum((r[i] for r in rows), D0) for i in (3, 4, 5)), '', ''])
    return {'title': _ccy_title(f'Intercompany Balances as at {as_of}', X),
            'columns': ['Owes (buyer)', 'Owed to (seller)', 'Transactions', 'Billed', 'Settled', 'Still owed', 'Last checked', 'Books agree'], 'rows': rows,
            'summary': {'pairs': max(len(rows) - 1, 0), 'still_owed': rows[-1][5] if rows else D0,
                        'not_agreeing': sum(1 for r in rows if r[7] == 'Differs'),
                        'note': 'Run the intercompany reconciliation to refresh the "Books agree" result.'}}


def report_intercompany_by_product(f):
    df, dt = _period(f)
    X = _Fx(f)
    g = defaultdict(lambda: {'n': 0, 'l': D0, 'v': D0})
    for t in _ic(f).filter(txn_date__gte=df, txn_date__lte=dt):
        r = g[t.product.name if t.product_id else 'Not product related']
        r['n'] += 1; r['l'] += t.quantity or D0; r['v'] += _ic_usd(X, t, t.amount)
    rows = [[k, v['n'], v['l'], v['v'], q2(v['v'] / v['l']) if v['l'] else ''] for k, v in sorted(g.items(), key=lambda x: -x[1]['v'])]
    if rows:
        l, v = sum((r[2] for r in rows), D0), sum((r[3] for r in rows), D0)
        rows.append(['TOTAL', sum(r[1] for r in rows), l, v, q2(v / l) if l else ''])
    return {'title': _ccy_title(f'Intercompany by Product, {df} to {dt}', X),
            'columns': ['Product', 'Transactions', 'Litres', 'Value', 'Average per litre'], 'rows': rows,
            'summary': {'products': max(len(rows) - 1, 0), 'litres': rows[-1][2] if rows else D0, 'value': rows[-1][3] if rows else D0}}


# ---------------------------------------------------------------------------------------------- fixed assets
def _months_between(a, b):
    return max((b.year - a.year) * 12 + (b.month - a.month), 0)


def report_depreciation_schedule(f):
    """Straight-line depreciation per asset: charge, what should be written off by now, and what is recorded."""
    as_of, X = f['date_to'], _Fx(f)
    rows = []
    for a in m.FixedAsset.objects.filter(company_id__in=f['company_ids'], status='ACTIVE').order_by('category', 'name'):
        life = max(a.useful_life_months or 1, 1)
        base = (a.cost or D0) - (a.salvage_value or D0)
        monthly = base / life
        used = min(_months_between(a.acquisition_date, as_of), life) if a.acquisition_date else 0
        expected = min(monthly * used, base)
        recorded = a.accumulated_depreciation or D0
        fx = lambda v: X.fn(a.company_id, v, as_of)
        rows.append([a.name, _nice(a.category), a.acquisition_date or '', fx(a.cost), fx(q2(monthly)), used, life - used,
                     fx(recorded), fx((a.cost or D0) - recorded), fx(q2(expected - recorded))])
    if rows:
        rows.append(['TOTAL', '', '', *(sum((r[i] for r in rows), D0) for i in (3, 4)), '', '', *(sum((r[i] for r in rows), D0) for i in (7, 8, 9))])
    return {'title': _ccy_title(f'Depreciation Schedule as at {as_of}', X),
            'columns': ['Asset', 'Category', 'Bought', 'Cost', 'Depreciation charge', 'Months used', 'Months left', 'Depreciation recorded',
                        'Net book value', 'Not yet recorded'], 'rows': rows,
            'summary': {'assets': max(len(rows) - 1, 0), 'cost': rows[-1][3] if rows else D0, 'net_book_value': rows[-1][8] if rows else D0,
                        'not_yet_recorded': rows[-1][9] if rows else D0,
                        'note': 'Straight line over the useful life, less salvage value. "Not yet recorded" is depreciation due that is not yet posted.'}}


def report_depreciation_by_month(f):
    df, dt = _period(f)
    X = _Fx(f)
    g = defaultdict(lambda: defaultdict(lambda: D0))
    cats = set()
    for d in m.AssetDepreciation.objects.filter(company_id__in=f['company_ids'], period_end__gte=df, period_end__lte=dt).select_related('asset'):
        c = _nice(d.asset.category)
        g[_month(d.period_end)][c] += X.fn(d.company_id, d.amount, d.period_end)
        cats.add(c)
    cats = sorted(cats)
    rows = [[mo, *(g[mo][c] for c in cats), sum((g[mo][c] for c in cats), D0)] for mo in _months(df, dt)]
    if rows and cats:
        rows.append(['TOTAL', *(sum((r[i] for r in rows), D0) for i in range(1, len(cats) + 2))])
    return {'title': _ccy_title(f'Depreciation Charged by Month, {df} to {dt}', X),
            'columns': ['Month', *cats, 'Total'], 'rows': rows if cats else [],
            'summary': {'total': rows[-1][-1] if rows and cats else D0}}


def report_asset_disposals(f):
    df, dt = _period(f)
    X = _Fx(f)
    rows = []
    for a in m.FixedAsset.objects.filter(company_id__in=f['company_ids'], status='DISPOSED', disposal_date__gte=df, disposal_date__lte=dt).order_by('-disposal_date'):
        fx = lambda v: X.fn(a.company_id, v, a.disposal_date)
        nbv = (a.cost or D0) - (a.accumulated_depreciation or D0)
        rows.append([a.name, _nice(a.category), a.disposal_date, fx(a.cost), fx(a.accumulated_depreciation), fx(nbv),
                     fx(a.disposal_proceeds), fx(a.disposal_gain_loss)])
    if rows:
        rows.append(['TOTAL', '', '', *(sum((r[i] for r in rows), D0) for i in range(3, 8))])
    return {'title': _ccy_title(f'Asset Disposals, {df} to {dt}', X),
            'columns': ['Asset', 'Category', 'Sold on', 'Cost', 'Depreciation', 'Net book value', 'Proceeds', 'Gain or loss'], 'rows': rows,
            'summary': {'assets': max(len(rows) - 1, 0), 'proceeds': rows[-1][6] if rows else D0, 'gain_or_loss': rows[-1][7] if rows else D0}}


# ---------------------------------------------------------------------------------------------- leave
_LEAVE = ('ANNUAL', 'SICK', 'MATERNITY', 'PATERNITY', 'UNPAID', 'OTHER')


def _days_in(a, b, df, dt):
    """Leave days that fall inside the period, when a request straddles the period boundary."""
    if a >= df and b <= dt:
        return None
    lo, hi = max(a, df), min(b, dt)
    return max((hi - lo).days + 1, 0)


def report_leave_summary(f):
    df, dt = _period(f)
    g = defaultdict(lambda: {'dept': '', 'pending': 0, **{k: D0 for k in _LEAVE}})
    qs = m.LeaveRequest.objects.filter(company_id__in=f['company_ids'], start_date__lte=dt, end_date__gte=df).select_related('employee__department')
    for r in qs:
        e = g[r.employee.full_name]
        e['dept'] = r.employee.department.name if r.employee.department_id else ''
        if r.status == 'DRAFT':
            e['pending'] += 1
        elif r.status == 'APPROVED':
            part = _days_in(r.start_date, r.end_date, df, dt)
            e[r.leave_type] += r.days if part is None else Decimal(part)
    rows = []
    for k, v in sorted(g.items()):
        tot = sum((v[t] for t in _LEAVE), D0)
        rows.append([k, v['dept'], *(v[t] for t in _LEAVE), tot, v['pending']])
    if rows:
        rows.append(['TOTAL', '', *(sum((r[i] for r in rows), D0) for i in range(2, 9)), sum(r[9] for r in rows)])
    return {'title': f'Leave Taken, {df} to {dt}',
            'columns': ['Employee', 'Department', 'Annual', 'Sick', 'Maternity', 'Paternity', 'Unpaid', 'Other', 'Total days', 'Requests waiting'],
            'rows': rows,
            'summary': {'employees': max(len(rows) - 1, 0), 'days_taken': rows[-1][8] if rows else D0, 'requests_waiting': rows[-1][9] if rows else 0,
                        'note': 'Approved leave only. Leave that crosses the start or end of the period counts only the days inside it.'}}


def report_leave_balance(f):
    """Annual leave left for the year of the chosen end date."""
    as_of = f['date_to']
    y0, y1 = date(as_of.year, 1, 1), date(as_of.year, 12, 31)
    taken, booked = defaultdict(lambda: D0), defaultdict(lambda: D0)
    for r in m.LeaveRequest.objects.filter(company_id__in=f['company_ids'], leave_type='ANNUAL', status='APPROVED', start_date__lte=y1, end_date__gte=y0):
        part = _days_in(r.start_date, r.end_date, y0, y1)
        d = r.days if part is None else Decimal(part)
        (taken if r.start_date <= as_of else booked)[r.employee_id] += d
    rows = []
    for e in m.Employee.objects.filter(company_id__in=f['company_ids'], status='ACTIVE').select_related('department').order_by('full_name'):
        t, b = taken[e.id], booked[e.id]
        ent = Decimal(LEAVE_ENTITLEMENT_DAYS)
        rows.append([e.full_name, e.department.name if e.department_id else '', ent, t, b, ent - t - b, _pct(t + b, ent)])
    return {'title': f'Annual Leave Balance, {as_of.year}',
            'columns': ['Employee', 'Department', 'Entitlement days', 'Taken so far', 'Booked ahead', 'Days left', 'Used %'], 'rows': rows,
            'summary': {'employees': len(rows), 'days_taken': sum((r[3] for r in rows), D0), 'days_booked_ahead': sum((r[4] for r in rows), D0),
                        'note': f'Every employee is given {LEAVE_ENTITLEMENT_DAYS} days a year, the statutory minimum. Carry-over and longer entitlements are not recorded in the system.'}}


def report_leave_requests(f):
    df, dt = _period(f)
    rows = []
    qs = m.LeaveRequest.objects.filter(company_id__in=f['company_ids'], start_date__lte=dt, end_date__gte=df).select_related('employee').order_by('-start_date')
    for r in qs:
        rows.append([r.reference, r.employee.full_name, _nice(r.leave_type), r.start_date, r.end_date, r.days, _nice(r.status)])
    return {'title': f'Leave Requests, {df} to {dt}',
            'columns': ['Request', 'Employee', 'Kind', 'From', 'To', 'Days', 'Status'], 'rows': rows,
            'summary': {'requests': len(rows), 'approved': sum(1 for r in rows if r[6] == 'Approved'),
                        'waiting': sum(1 for r in rows if r[6] == 'Draft'), 'rejected': sum(1 for r in rows if r[6] == 'Rejected')}}


# ============================================================================================= 18. LAST CLIENT REQUESTS
# Balance sheet by business line, mileage and time lines, vendor transactions, stock by vendor, missing cheques,
# sales by customer type.

def report_balance_sheet_by_line(f):
    """Balance sheet from the ledger, split by business line through the shipment on each journal line."""
    X = _Fx(f)
    dt = f['date_to']
    qs = m.JournalLine.objects.filter(journal__company_id__in=f['company_ids'], journal__date__lte=dt)
    agg = list(qs.values('account__account_type', 'account__name', 'account__company_id', 'shipment_id').annotate(d=Sum('debit'), c=Sum('credit')))
    ships = {s['id']: _line_of(s['shipment_type'], s['truck_ownership'])
             for s in m.Shipment.objects.filter(id__in={a['shipment_id'] for a in agg if a['shipment_id']}).values('id', 'shipment_type', 'truck_ownership')}
    cols = [*LINES, _SHARED]
    sec = {t: defaultdict(lambda: defaultdict(lambda: D0)) for t in ('ASSET', 'LIABILITY', 'EQUITY')}
    earn = defaultdict(lambda: D0)
    k = {}
    for a in agg:
        co = a['account__company_id']
        k.setdefault(co, X.f(co, dt))
        line = ships.get(a['shipment_id'], _SHARED) if a['shipment_id'] else _SHARED
        typ, d, c = a['account__account_type'], a['d'] or D0, a['c'] or D0
        if typ in sec:
            v = (d - c) if typ == 'ASSET' else (c - d)
            if v:
                sec[typ][a['account__name']][line] += q2(v * k[co])
        elif typ in ('REVENUE', 'EXPENSE'):
            earn[line] += q2((c - d) * k[co])
    if any(earn.values()):
        sec['EQUITY']['Current period earnings (unclosed)'] = earn
    rows, tot = [], {}
    for t, label in (('ASSET', 'Assets'), ('LIABILITY', 'Liabilities'), ('EQUITY', 'Equity')):
        rows.append([label.upper(), '', *([''] * (len(cols) + 1))])
        sums = [D0] * len(cols)
        for name in sorted(sec[t]):
            v = [sec[t][name].get(c, D0) for c in cols]
            sums = [x + y for x, y in zip(sums, v)]
            rows.append(['', name, *v, sum(v, D0)])
        rows.append([f'Total {label.lower()}', '', *sums, sum(sums, D0)])
        tot[t] = sums
    diff = [tot['ASSET'][i] - tot['LIABILITY'][i] - tot['EQUITY'][i] for i in range(len(cols))]
    rows.append(['Assets less liabilities and equity', '', *diff, sum(diff, D0)])
    ta, tl, te = (sum(tot[t], D0) for t in ('ASSET', 'LIABILITY', 'EQUITY'))
    return {'title': _ccy_title(f'Balance Sheet by Business Line, as at {dt}', X),
            'columns': ['Section', 'Account', *cols, 'Total'], 'rows': rows,
            'summary': {'currency': X.ccy, 'assets': ta, 'liabilities': tl, 'equity': te, 'balanced': ta == tl + te,
                        'shared_assets': sum(sec['ASSET'][n].get(_SHARED, D0) for n in sec['ASSET']),
                        'note': 'Only the Total column has to balance. A business line column holds just the entries posted against its shipments, '
                                'so cash, bank and equity that belong to no shipment stay in the shared column.'}}


def _own_mileage_groups(f, key):
    df, dt = _period(f)
    g = defaultdict(lambda: {'n': 0, 'km': D0, 'used': D0, 'issued': D0, 'ltr': D0, 'trucks': set()})
    for s in _own_trips(f, df, dt):
        who = key(s)
        a = g[who]
        a['n'] += 1; a['km'] += s.distance_km or D0
        a['used'] += s.fuel_used_litres or D0; a['issued'] += s.fuel_issued_litres or D0
        a['trucks'].add(s.vehicle_id)
    return df, dt, g


def _mileage_rows(g):
    rows = []
    for who, a in sorted(g.items(), key=lambda x: -x[1]['km']):
        rows.append([who, a['n'], len(a['trucks']), a['km'], q2(a['km'] / a['n']) if a['n'] else D0, a['issued'], a['used'],
                     q2(a['km'] / a['used']) if a['used'] else ''])
    return rows


def report_mileage_by_driver(f):
    """Distance and fuel of our own trucks, driver by driver."""
    df, dt, g = _own_mileage_groups(f, lambda s: s.driver.full_name if s.driver_id else 'No driver recorded')
    rows = _mileage_rows(g)
    return {'title': f'Mileage by Driver, {df} to {dt}',
            'columns': ['Driver', 'Trips', 'Trucks', 'Distance km', 'Average trip km', 'Fuel issued L', 'Fuel used L', 'Actual km per L'], 'rows': rows,
            'summary': {'drivers': len(rows), 'trips': sum(r[1] for r in rows), 'distance_km': sum((r[3] for r in rows), D0)}}


def report_mileage_by_customer(f):
    """Distance and fuel of our own trucks, customer by customer (each customer is a job)."""
    df, dt, g = _own_mileage_groups(f, lambda s: s.customer.name if s.customer_id else 'No customer (transfer)')
    rows = _mileage_rows(g)
    return {'title': f'Mileage by Customer, {df} to {dt}',
            'columns': ['Customer', 'Trips', 'Trucks', 'Distance km', 'Average trip km', 'Fuel issued L', 'Fuel used L', 'Actual km per L'], 'rows': rows,
            'summary': {'customers': len(rows), 'trips': sum(r[1] for r in rows), 'distance_km': sum((r[3] for r in rows), D0)}}


def _stamp(x):
    """A date and time as text in the local time zone, blank when missing."""
    if not x:
        return ''
    from django.utils import timezone
    return (timezone.localtime(x) if timezone.is_aware(x) else x).strftime('%Y-%m-%d %H:%M')


def _days(a, b):
    """Whole and part days from a to b (datetimes or dates); blank when either is missing or b is before a."""
    if not a or not b:
        return ''
    try:
        d = (b - a).total_seconds() / 86400
    except AttributeError:
        d = (b - a).days
    return q2(Decimal(str(d))) if d >= 0 else ''


def report_trip_time_detail(f):
    """How long every dispatched trip takes: dispatch to delivery (or to now while still on the road), and against the expected delivery."""
    from django.utils import timezone
    df, dt = _period(f)
    now = timezone.now()
    rows, spans, late, waiting = [], [], 0, 0
    for s in _trips(f, df, dt)[:3000]:
        if not s.dispatched_at:
            waiting += 1
            continue
        delivered = bool(s.actual_delivery)
        end = s.actual_delivery or now
        days = _days(s.dispatched_at, end)
        over = _days(s.expected_delivery, end) if s.expected_delivery else ''
        over = D0 if over == '' else over
        if delivered:
            spans.append(days)
        if over > 0:
            late += 1
        rows.append([s.loading_date or s.created_at.date(), s.reference, s.customer.name if s.customer_id else '',
                     (s.vehicle.registration_number if s.vehicle_id else s.hired_truck.registration_number if s.hired_truck_id else ''),
                     s.driver.full_name if s.driver_id else '', _stamp(s.dispatched_at), _stamp(s.actual_delivery),
                     'Delivered' if delivered else 'On the road', days, over])
    avg = q2(sum(spans, D0) / len(spans)) if spans else D0
    return {'title': f'Trip Time Detail, {df} to {dt}',
            'columns': ['Loading date', 'Shipment', 'Customer', 'Truck', 'Driver', 'Dispatched', 'Delivered', 'Status', 'Days on the road', 'Days after expected'],
            'rows': rows, 'summary': {'trips': len(rows), 'measured': len(spans), 'average_days': avg, 'late_trips': late, 'not_dispatched': waiting,
                                      'note': 'Trips still on the road count days up to now. Trips not yet dispatched are left out. Delivery times are only meaningful when deliveries are recorded when the truck arrives.'}}


def report_vendor_transactions(f):
    """Every bill, credit note and payment of each vendor (suppliers and hauliers) with a running balance per vendor."""
    X = _Fx(f)
    df, dt = _period(f)
    ids = f['company_ids']
    p = _p(f)
    only_sup, only_tr = p.get('supplier'), p.get('transporter')
    ev = defaultdict(list)                         # (kind, id, name) -> [(date, order, type, ref, details, bill, paid)]

    def add(kind, v, date, order, typ, ref, desc, bill, paid):
        ev[(kind, v.id, v.name)].append((date, order, typ, ref, desc, bill, paid))
    if not only_tr:
        for i in m.PurchaseInvoice.objects.filter(company_id__in=ids, status__in=('POSTED', 'PART_PAID', 'PAID'), invoice_date__lte=dt).select_related('supplier'):
            if not only_sup or str(i.supplier_id) == str(only_sup):
                add('Supplier', i.supplier, i.invoice_date, 0, 'Bill', i.reference, i.supplier_invoice_no, X.doc(i, i.total, i.invoice_date), D0)
        for c in m.SupplierCreditNote.objects.filter(company_id__in=ids, status='POSTED', note_date__lte=dt).select_related('supplier'):
            if not only_sup or str(c.supplier_id) == str(only_sup):
                add('Supplier', c.supplier, c.note_date, 1, 'Credit note', c.reference, c.reason, D0, X.doc(c, c.amount + c.tax_amount, c.note_date))
    if not only_sup:
        for i in m.TransporterInvoice.objects.filter(company_id__in=ids, status__in=('POSTED', 'PART_PAID', 'PAID'), invoice_date__lte=dt).select_related('transporter'):
            if not only_tr or str(i.transporter_id) == str(only_tr):
                add('Haulier', i.transporter, i.invoice_date, 0, 'Bill', i.reference, i.invoice_no, X.doc(i, i.total, i.invoice_date), D0)
    pay = m.Payment.objects.filter(company_id__in=ids, direction='PAYMENT', status='POSTED', payment_date__lte=dt) \
        .filter(Q(supplier__isnull=False) | Q(transporter__isnull=False)).select_related('supplier', 'transporter')
    for y in pay:
        if y.supplier_id and not only_tr and (not only_sup or str(y.supplier_id) == str(only_sup)):
            add('Supplier', y.supplier, y.payment_date, 2, 'Payment', y.reference, y.cheque_number and f'Cheque {y.cheque_number}' or y.bank_reference or y.mpesa_reference or y.method.title(),
                D0, X.doc(y, y.amount, y.payment_date))
        elif y.transporter_id and not only_sup and (not only_tr or str(y.transporter_id) == str(only_tr)):
            add('Haulier', y.transporter, y.payment_date, 2, 'Payment', y.reference, y.cheque_number and f'Cheque {y.cheque_number}' or y.bank_reference or y.mpesa_reference or y.method.title(),
                D0, X.doc(y, y.amount, y.payment_date))
    rows, billed, paid_tot, owed, n = [], D0, D0, D0, 0
    for (kind, _id, name), items in sorted(ev.items(), key=lambda x: (x[0][2].lower(), x[0][0])):
        items.sort(key=lambda e: (e[0], e[1]))
        opening = sum((e[5] - e[6] for e in items if e[0] < df), D0)
        inside = [e for e in items if e[0] >= df]
        if not inside and opening == 0:
            continue
        bal = opening
        if opening:
            rows.append([name, kind, df, 'Opening balance', '', '', D0, D0, opening])
        for d, _, typ, ref, desc, bill, pd in inside:
            bal += bill - pd
            billed += bill; paid_tot += pd
            rows.append([name, kind, d, typ, ref, desc, bill, pd, bal])
            n += 1
        owed += bal
    return {'title': _ccy_title(f'Transaction List by Vendor, {df} to {dt}', X),
            'columns': ['Vendor', 'Kind', 'Date', 'Type', 'Reference', 'Details', 'Bills', 'Payments and credits', 'Balance'], 'rows': rows[:5000],
            'summary': {'currency': X.ccy, 'vendors': len({r[0] for r in rows}), 'transactions': n, 'billed': billed, 'paid': paid_tot, 'owed': owed}}


def report_stock_by_vendor(f):
    """Loads received from each supplier: what is still in our tanks, what went to customers directly, and what is still on order."""
    X = _Fx(f)
    df, dt = _period(f)
    p = _p(f)
    qs = m.GoodsReceipt.objects.filter(company_id__in=f['company_ids'], receipt_date__gte=df, receipt_date__lte=dt) \
        .select_related('purchase_order__supplier', 'line__product', 'layer')
    if p.get('supplier'):
        qs = qs.filter(purchase_order__supplier_id=p['supplier'])
    if f['product']:
        qs = qs.filter(line__product_id=f['product'])
    g = defaultdict(lambda: {'rec': D0, 'ret': D0, 'direct': D0, 'stock': D0, 'value': D0, 'val_rec': D0, 'loads': 0})
    returned = {r['goods_receipt_id']: r['q'] or D0 for r in m.PurchaseReturn.objects.filter(goods_receipt__in=qs).values('goods_receipt_id').annotate(q=Sum('quantity'))}
    for r in qs:
        a = g[(r.purchase_order.supplier.name, r.line.product.name, r.purchase_order.supplier_id, r.line.product_id)]
        a['loads'] += 1
        a['rec'] += r.quantity
        a['ret'] += returned.get(r.id, D0)
        a['val_rec'] += X.fn(r.company_id, r.total_cost, r.receipt_date)
        if r.layer_id:
            a['stock'] += r.layer.remaining_qty
            a['value'] += X.fn(r.company_id, q2(r.layer.remaining_qty * r.layer.unit_cost), r.receipt_date)
        else:
            a['direct'] += r.quantity - returned.get(r.id, D0)
    ordered = defaultdict(lambda: D0)
    ol = m.PurchaseOrderLine.objects.filter(order__company_id__in=f['company_ids'], order__status__in=('APPROVED', 'PARTIALLY_RECEIVED')).select_related('order', 'product')
    if p.get('supplier'):
        ol = ol.filter(order__supplier_id=p['supplier'])
    if f['product']:
        ol = ol.filter(product_id=f['product'])
    for l in ol:
        ordered[(l.order.supplier.name, l.product.name, l.order.supplier_id, l.product_id)] += max(l.quantity - l.received_quantity, D0)
    for key in ordered:
        g[key]
    rows = []
    for key, a in sorted(g.items(), key=lambda x: (x[0][0].lower(), x[0][1])):
        sold = max(a['rec'] - a['ret'] - a['direct'] - a['stock'], D0)
        rows.append([key[0], key[1], a['loads'], a['rec'], a['ret'], a['direct'], sold, a['stock'], a['value'], ordered.get(key, D0)])
    if rows:
        rows.append(['TOTAL', '', sum(r[2] for r in rows), *(sum((r[i] for r in rows), D0) for i in range(3, 10))])
    return {'title': _ccy_title(f'Inventory Stock Status by Vendor, loads received {df} to {dt}', X),
            'columns': ['Vendor', 'Product', 'Loads', 'Received L', 'Returned L', 'Direct to customer L', 'Issued or sold L', 'In stock now L', 'Stock value', 'On order L'],
            'rows': rows,
            'summary': {'currency': X.ccy, 'vendors': len({r[0] for r in rows if r[0] != 'TOTAL'}), 'received': rows[-1][3] if rows else D0,
                        'in_stock': rows[-1][7] if rows else D0, 'stock_value': rows[-1][8] if rows else D0, 'on_order': rows[-1][9] if rows else D0,
                        'note': 'Stock in tanks is counted against the load it came from (first in, first out). Today\'s balance of the loads received in the period.'}}


def report_missing_cheques(f):
    """Gaps in the cheque numbers of each bank account, cheques entered but not posted, and cheque numbers used twice."""
    X = _Fx(f)
    df, dt = _period(f)
    qs = m.Payment.objects.filter(company_id__in=f['company_ids'], direction='PAYMENT', payment_date__lte=dt).exclude(cheque_number='') \
        .select_related('bank_account', 'customer', 'supplier', 'transporter').order_by('payment_date', 'id')
    by_acc = defaultdict(list)
    for y in qs:
        by_acc[y.bank_account_id].append(y)
    rows, missing_n, gaps, dup, notposted = [], 0, 0, 0, 0
    for acc_id, pays in by_acc.items():
        acc = pays[0].bank_account
        nums = defaultdict(list)
        for y in pays:
            nums[y.cheque_number.strip()].append(y)
        digits = sorted({int(n) for n in nums if n.isdigit()})
        first_seen = {int(n): v[0] for n, v in nums.items() if n.isdigit()}
        for a, b in zip(digits, digits[1:]):
            if b - a > 1:
                nxt = first_seen[b]
                if nxt.payment_date < df:
                    continue
                size = b - a - 1
                missing_n += size; gaps += 1
                label = str(a + 1) if size == 1 else f'{a + 1} to {b - 1}'
                rows.append([acc.name, label, 'Missing', nxt.payment_date, '', '', D0,
                             f'{size} cheque number{"s" if size > 1 else ""} not entered, between {a} ({first_seen[a].payment_date}) and {b} ({nxt.payment_date})'])
        for num, items in nums.items():
            live = [y for y in items if y.status != 'REJECTED']
            if len(live) > 1 and any(df <= y.payment_date <= dt for y in live):
                dup += 1
                for y in live:
                    rows.append([acc.name, num, 'Used twice', y.payment_date, y.reference, y.payee or (y.supplier.name if y.supplier_id else y.transporter.name if y.transporter_id else ''),
                                 X.doc(y, y.amount, y.payment_date), f'Cheque number {num} appears on {len(live)} payments'])
            for y in items:
                if y.status != 'POSTED' and df <= y.payment_date <= dt:
                    notposted += 1
                    rows.append([acc.name, num, _nice(y.status), y.payment_date, y.reference,
                                 y.payee or (y.supplier.name if y.supplier_id else y.transporter.name if y.transporter_id else ''),
                                 X.doc(y, y.amount, y.payment_date), 'Cheque number used but the payment is not posted'])
    rows.sort(key=lambda r: (r[0], r[3] or df))
    no_number = m.Payment.objects.filter(company_id__in=f['company_ids'], direction='PAYMENT', method='BANK', status='POSTED',
                                         payment_date__gte=df, payment_date__lte=dt, cheque_number='').count()
    return {'title': _ccy_title(f'Missing Cheques, {df} to {dt}', X),
            'columns': ['Bank account', 'Cheque number', 'Problem', 'Date', 'Payment', 'Paid to', 'Amount', 'Details'], 'rows': rows,
            'summary': {'currency': X.ccy, 'missing_numbers': missing_n, 'gaps': gaps, 'used_twice': dup, 'not_posted': notposted,
                        'accounts_checked': len(by_acc), 'bank_payments_without_number': no_number,
                        'note': 'Gaps are found in each bank account\'s numeric cheque numbers up to the end date. Bank payments with no cheque number are treated as transfers and are not counted.'}}


CUSTOMER_TYPES = ('RETAIL', 'INDUSTRIAL', 'GOVERNMENT', 'DISTRIBUTOR', 'TRANSPORT', 'OTHER')
_NOT_SET = 'Not set'


def _ctype(customer):
    return customer.customer_type.title() if customer.customer_type else _NOT_SET


def report_sales_by_customer_type(f):
    X = _Fx(f)
    df, dt = _period(f)
    g = defaultdict(lambda: {'litres': D0, 'sales': D0, 'inv': set(), 'cust': set()})
    unset = set()
    for i in _sold(f):
        t = _ctype(i.customer)
        if t == _NOT_SET:
            unset.add(i.customer_id)
        for l in i.lines.all():
            if f['product'] and str(l.product_id) != str(f['product']):
                continue
            a = g[t]
            a['litres'] += l.quantity
            a['sales'] += X.doc(i, l.line_total, i.invoice_date)
            a['inv'].add(i.id); a['cust'].add(i.customer_id)
    total = sum((a['sales'] for a in g.values()), D0)
    rows = [[k, a['litres'], a['sales'], q2(a['sales'] / a['litres']) if a['litres'] else D0, len(a['inv']), len(a['cust']), _pct(a['sales'], total)]
            for k, a in sorted(g.items(), key=lambda x: -x[1]['sales'])]
    return {'title': _ccy_title(f'Sales by Customer Type, {df} to {dt}', X),
            'columns': ['Customer type', 'Litres', 'Sales (before tax)', 'Average price per L', 'Invoices', 'Customers', 'Share %'], 'rows': rows,
            'summary': {'currency': X.ccy, 'sales': total, 'litres': sum((a['litres'] for a in g.values()), D0), 'types': len([r for r in rows if r[0] != _NOT_SET]),
                        'customers_without_type': len(unset)}}


def report_sales_by_item_and_type(f):
    """Litres sold of each product to each type of customer."""
    df, dt = _period(f)
    types = [t.title() for t in CUSTOMER_TYPES] + [_NOT_SET]
    g = defaultdict(lambda: defaultdict(lambda: D0))
    for i in _sold(f):
        t = _ctype(i.customer)
        for l in i.lines.all():
            if f['product'] and str(l.product_id) != str(f['product']):
                continue
            g[l.product.name][t] += l.quantity
    rows = []
    for prod, a in sorted(g.items(), key=lambda x: -sum(x[1].values())):
        rows.append([prod, *[a.get(t, D0) for t in types], sum(a.values(), D0)])
    if rows:
        rows.append(['TOTAL', *(sum((r[i] for r in rows), D0) for i in range(1, len(types) + 2))])
    tot = rows[-1] if rows else [''] + [D0] * (len(types) + 1)
    top = max(range(len(types)), key=lambda i: tot[i + 1]) if rows else 0
    return {'title': f'Sales by Item and Customer Type, by Volume (litres), {df} to {dt}',
            'columns': ['Product', *[f'{t} L' for t in types], 'Total L'], 'rows': rows,
            'summary': {'litres': tot[-1], 'products': max(len(rows) - 1, 0), 'largest_type': types[top] if rows and tot[top + 1] else '',
                        'largest_type_litres': tot[top + 1] if rows else D0, 'not_set_litres': tot[len(types)] if rows else D0}}


# ============================================================================================= registry
def register(R):
    F, Rr = svc._F, svc._R
    AP = tuple(dict.fromkeys(tuple(F) + ('PROCUREMENT_MANAGER',)))
    R.update({
        'pl-ifrs18': (report_pl_ifrs18, F), 'pl-classification': (report_pl_classification, F),
        'pl-comparison': (report_pl_comparison, F), 'balance-comparison': (report_balance_comparison, F),
        'cash-flow-forecast': (report_cash_flow_forecast, F), 'fx-realized': (report_fx_realized, F),
        'fx-unrealized': (report_fx_unrealized, F),
        'vendor-balances': (report_vendor_balances, AP), 'unpaid-bills': (report_unpaid_bills, AP),
        'ap-aging-detail': (report_ap_aging_detail, AP), 'purchases-by-vendor': (report_purchases_by_vendor, AP),
        'purchases-by-product': (report_purchases_by_product, AP), 'open-purchase-orders': (report_open_purchase_orders, AP),
        'po-vs-actual': (report_po_vs_actual, AP),
        'haulier-performance': (report_haulier_performance, Rr), 'haulier-trips': (report_haulier_trips, Rr),
        'trip-performance': (report_trip_performance, Rr), 'trip-trend': (report_trip_trend, Rr),
        'driver-performance': (report_driver_performance, Rr),
        'expense-by-category': (report_expense_by_category, Rr), 'expense-by-payee': (report_expense_by_payee, Rr),
        'expense-trend': (report_expense_trend, Rr), 'expense-by-shipment': (report_expense_by_shipment, Rr),
        'expense-by-vehicle': (report_expense_by_vehicle, Rr),
        'adjusted-trial-balance': (report_adjusted_trial_balance, F), 'account-listing': (report_account_listing, F),
        'journal-listing': (report_journal_listing, F), 'audit-trail': (report_audit_trail, F),
        'fixed-asset-listing': (report_fixed_asset_listing, F), 'income-tax': (report_income_tax, F), 'vat-summary': (report_vat_summary, F),
        'stock-status': (report_stock_status, Rr), 'stock-by-product': (report_stock_by_product, Rr),
        'stock-by-depot': (report_stock_by_depot, Rr), 'low-stock': (report_low_stock, Rr),
        'stock-movement-summary': (report_stock_movement_summary, Rr),
        'bank-balances': (report_bank_balances, F), 'cash-movement': (report_cash_movement, F), 'cash-trend': (report_cash_trend, F),
        'unmatched-bank': (report_unmatched_bank, F),
        'payroll-summary': (report_payroll_summary, F), 'employee-earnings': (report_employee_earnings, F),
        'payroll-liabilities': (report_payroll_liabilities, F), 'payroll-trend': (report_payroll_trend, F),
        'payroll-item-detail': (report_payroll_item_detail, F), 'payroll-transactions': (report_payroll_transactions, F),
        'mileage-summary': (report_mileage_summary, Rr), 'mileage-detail': (report_mileage_detail, Rr),
        'deposit-detail': (report_deposit_detail, F), 'payments-detail': (report_payments_detail, F),
        'reconciliation-history': (report_reconciliation_history, F), 'income-tax-detail': (report_income_tax_detail, F),
        'sales-budget-vs-actual': (report_sales_budget_vs_actual, F), 'sales-budget-by-customer': (report_sales_budget_by_customer, F),
        'sales-budget-trend': (report_sales_budget_trend, F),
        'price-vs-market': (report_price_vs_market, F), 'margin-trend': (report_margin_trend, F),
        'supplier-price-comparison': (report_supplier_price_comparison, F), 'sales-quotations': (report_sales_quotations, F),
        'contract-vs-market': (report_contract_vs_market, F),
        'approvals-pending': (report_approvals_pending, F), 'approvals-turnaround': (report_approvals_turnaround, F),
        'credit-exceptions': (report_credit_exceptions, F), 'contracts-expiring': (report_contracts_expiring, F),
        'budget-vs-actual': (report_budget_vs_actual, F), 'budget-pl': (report_budget_pl, F),
        'budget-trend': (report_budget_trend, F), 'budget-forecast': (report_budget_forecast, F),
        'line-summary': (report_line_summary, Rr), 'line-trend': (report_line_trend, Rr),
        'line-by-product': (report_line_by_product, Rr), 'line-by-customer': (report_line_by_customer, Rr),
        'line-pl': (report_line_pl, F),
        'fleet-compliance': (report_fleet_compliance, Rr), 'vehicle-documents': (report_vehicle_documents, Rr),
        'maintenance-due': (report_maintenance_due, Rr), 'maintenance-history': (report_maintenance_history, Rr),
        'maintenance-cost': (report_maintenance_cost, Rr), 'fleet-overview': (report_fleet_overview, Rr),
        'advances-outstanding': (report_advances_outstanding, F), 'advance-reconciliation': (report_advance_reconciliation, F),
        'advances-by-recipient': (report_advances_by_recipient, F), 'advance-spend-by-category': (report_advance_spend_by_category, F),
        'export-declarations': (report_export_declarations, Rr), 'border-performance': (report_border_performance, Rr),
        'compliance-status': (report_compliance_status, Rr),
        'sales-credit-notes': (report_sales_credit_notes, F), 'supplier-credit-notes': (report_supplier_credit_notes, F),
        'purchase-returns': (report_purchase_returns, F), 'stock-adjustments': (report_stock_adjustments, F),
        'credits-summary': (report_credits_summary, F),
        'intercompany-transactions': (report_intercompany_transactions, F), 'intercompany-balances': (report_intercompany_balances, F),
        'intercompany-by-product': (report_intercompany_by_product, F),
        'depreciation-schedule': (report_depreciation_schedule, F), 'depreciation-by-month': (report_depreciation_by_month, F),
        'asset-disposals': (report_asset_disposals, F),
        'leave-summary': (report_leave_summary, F), 'leave-balance': (report_leave_balance, F), 'leave-requests': (report_leave_requests, F),
        'balance-sheet-by-line': (report_balance_sheet_by_line, F),
        'mileage-by-driver': (report_mileage_by_driver, Rr), 'mileage-by-customer': (report_mileage_by_customer, Rr),
        'trip-time-detail': (report_trip_time_detail, Rr),
        'vendor-transactions': (report_vendor_transactions, AP), 'stock-by-vendor': (report_stock_by_vendor, AP),
        'missing-cheques': (report_missing_cheques, F),
        'sales-by-customer-type': (report_sales_by_customer_type, Rr), 'sales-by-item-and-type': (report_sales_by_item_and_type, Rr),
    })
    AR = tuple(dict.fromkeys(tuple(F) + ('SALES_MANAGER',)))
    R.update({
        'customer-balances': (report_customer_balances, AR), 'open-invoices': (report_open_invoices, AR),
        'ar-aging-detail': (report_ar_aging_detail, AR), 'customer-receipts': (report_customer_receipts, AR),
        'customer-statement': (report_customer_statement, AR), 'unbilled-deliveries': (report_unbilled_deliveries, AR),
        'sales-by-customer': (report_sales_by_customer, Rr), 'sales-by-product': (report_sales_by_product, Rr),
        'sales-by-destination': (report_sales_by_destination, Rr), 'open-sales-orders': (report_open_sales_orders, Rr),
    })