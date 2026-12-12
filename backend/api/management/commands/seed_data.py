"""
seed_data - the management command.

Needs your existing file renamed to  api/management/commands/_seed_base.py
(the leading underscore stops Django treating it as a command).

    python manage.py seed_data --reset
    python manage.py seed_data --reset --end 2026-12-12 --trips-per-week 2.5 --seed 7
"""
import hashlib
from datetime import date, timedelta
from decimal import Decimal as D
from types import SimpleNamespace

from django.apps import apps
from django.core.management.base import BaseCommand, CommandError
from django.core.management.color import no_style
from django.db import connection, transaction

from ._seed_base import CAT_ACCOUNT, CATEGORIES, PASSWORD, ROUTES, Seeder, L, paye, q

KES_PER_USD = D('128.90')   # used to turn the KES haulier rate card into USD

# truck expenses that did not exist in the base categories (fuel is TRIP-FUEL)
for code, name, component in (('MILEAGE', 'Driver Mileage (Hired Truck)', 'DRIVER'),
                              ('TRIP-REPAIR', 'Vehicle Repair on Trip', 'TRANSPORT_HIRED'),
                              ('TRIP-OTHER', 'Other Trip Costs', 'OTHER')):
    CATEGORIES.append((code, name, 'TRANSPORT', component, True))
    CAT_ACCOUNT[code] = '5200'


def month_end(d):
    return date(d.year + (d.month == 12), d.month % 12 + 1, 1) - timedelta(days=1)


class FullSeeder(Seeder):
    def __init__(self, *a):
        super().__init__(*a)
        self._costs = None
        self._pending_plans = []
        self._mapped = set()
        self.hired = None
        self.assets = []
        self.depreciation = []      # (source_id, period_end, [(asset, amount)])
        self.intercompany = []      # (transaction pk, month key)
        self._booking = self._direct_po = self._route = None

    # ---------------- fixes to the base class ----------------
    def mk(self, model_name, /, **kw):
        # replaces the base mk(): its `name` parameter clashed with the models' `name` field
        # EXP_LOADING and EXP_ADMIN are both chart keys and category keys: create each mapping once
        if model_name == 'AccountMapping':
            key = (kw['company_id'], kw['key'])
            if key in self._mapped:
                return None
            self._mapped.add(key)
        # hauliers are booked, invoiced and paid in USD
        if model_name == 'Transporter':
            kw.update(currency_id='USD', credit_limit=q(kw['credit_limit'] / KES_PER_USD))
        elif model_name == 'TransporterRate':
            kw.update(currency_id='USD', rate_per_litre=q(kw['rate_per_litre'] / KES_PER_USD, 4))
        elif model_name == 'TransportBooking':
            rate = self.fx(kw['booking_date'])
            per_litre = q(kw['contracted_rate'] / KES_PER_USD, 4)
            total = q(kw['quantity'] * per_litre)
            kw.update(currency_id='USD', exchange_rate=rate, rate_source='CBK', contracted_rate=per_litre,
                      total_charge=total, advance_paid=D(0))
        elif model_name == 'TransporterContract':
            kw['terms'] = 'Per-litre USD rates per route; trip expenses paid by us are deducted; no advance.'
        elif model_name == 'Shipment':
            self._route = next(r for r in ROUTES.values() if r['dest'] == kw['destination'])
        elif model_name == 'ShipmentCostSheet' and self._booking:
            self.fix_cost_sheet(kw)
        Model = self.M(model_name)
        allowed = self.fields.get(model_name)
        if allowed is None:
            allowed = {n for f in Model._meta.concrete_fields for n in (f.name, f.attname)}
            self.fields[model_name] = allowed
        self.dropped.update(f'{model_name}.{k}' for k in kw if k not in allowed)
        obj = Model.objects.create(**{k: v for k, v in kw.items() if k in allowed})
        self.counts[model_name] += 1
        if model_name == 'Expense':
            # the base expense() assigns .total, which is a read-only property on the model
            return SimpleNamespace(pk=obj.pk, expense_date=obj.expense_date)
        if model_name == 'TransportBooking':
            self.truck_expenses(obj.pk, kw)
        return obj

    def expense(self, co, d, cat, desc, net, *a, **kw):
        ex = super().expense(co, d, cat, desc, net, *a, **kw)
        # hauliers are paid by hired_invoice(); only supplier plans are queued here
        if ex and kw.get('supplier') and kw.get('plan'):
            self._pending_plans.append((ex.pk, kw['supplier'], kw['plan']))
        return ex

    def settle_credit_expenses(self, co):
        for ex_pk, supplier, plan in self._pending_plans:
            for pay_date, amount in plan:
                self.kes_payment(co, pay_date, 'SUPPLIER', supplier, amount, 'INVOICE',
                                 alloc=dict(expense_id=ex_pk), narr=f'Payment to {supplier.name}')
        self._pending_plans = []

    # ---------------- purchase order estimated costs ----------------
    def po_stage(self, d, sup, qty, price, rate, depot_id, loc, tank=None):
        P = super().po_stage(d, sup, qty, price, rate, depot_id, loc, tank)
        if depot_id is None:
            self._direct_po = P        # costed after the trip, when the route and truck are known
        else:
            self.po_costs(P['po'].pk, q(qty * D('0.012')), q(qty * D('0.003')), q(qty * D('0.001')),
                          q(qty * D('0.0008')), 'Depot haulier')
        return P

    def po_costs(self, po_pk, transport, customs, road, other, haulier):
        for category, description, payee, amount in (
                ('TRANSPORT', 'Hired truck transport', haulier, transport),
                ('CUSTOMS', 'Customs charges', self.sup['BAH']['name'], customs),
                ('ROAD_USE', 'Road permit fees', 'Road and border authorities', road),
                ('OTHER', 'Other costs', 'Offloading agents', other)):
            self.mk('PurchaseOrderCost', order_id=po_pk, category=category, description=description, payee=payee,
                    amount=amount, currency_id=None, tax_code='', allocation_method='LITRES')

    def trip(self, d):
        self._booking = self._direct_po = self._route = None
        super().trip(d)
        P, R = self._direct_po, self._route
        if P:
            def mid(band):
                return q(D(sum(band)) / 2 / P['rate'])
            if self._booking:
                transport, haulier = self._booking['total'], self._booking['name']
            else:
                transport, haulier = q(P['qty'] * R['hired'] / KES_PER_USD), 'Own fleet'
            self.po_costs(P['po'].pk, transport, mid(R['cl']), mid(R['bf']), mid(R['off']), haulier)

    # ---------------- hired trucks: hire charge less the expenses we pay ----------------
    def usd_expense(self, d, cat, desc, amount, rate, sid, transporter_id, booking_pk, payee, on_credit=False):
        co = self.dpk
        ref = self.ref(co, 'EXP', d)
        return self.mk('Expense', created_by_id=self.u['accountant'].pk, company_id=co.pk, reference=ref,
                       currency_id='USD', exchange_rate=rate, rate_date=d, rate_source='CBK', expense_date=d,
                       category_id=self.cat[cat].pk, description=desc, shipment_id=sid,
                       transporter_id=transporter_id, payee=payee, truck_ownership='HIRED', amount=amount,
                       tax_amount=D(0), payment_method='CREDIT' if on_credit else 'BANK',
                       bank_account_id=None if on_credit else self.ba['USD'], receipt_no=f'RCP-{ref}',
                       duplicate_key=hashlib.sha1(f'{co.code}|{ref}'.encode()).hexdigest(), amount_paid=amount,
                       functional_total=q(amount * rate), journal_id=None, status='PAID',
                       haulier_booking_id=booking_pk, deducted_amount=D(0))

    def usd_to_haulier(self, d, desc, usd, booked_rate, transporter_pk, src, pk, link=None):
        """Money out of the USD bank that reduces what we owe the haulier."""
        rate = self.fx(d)
        owed, paid = q(usd * booked_rate), q(usd * rate)
        gain = owed - paid
        lines = [L('AP', dr=owed, usd=usd, rate=booked_rate, party=('TRANSPORTER', transporter_pk)),
                 L('BANK_USD', cr=paid, usd=usd, rate=rate),
                 L('FX_GAIN', cr=gain) if gain > 0 else L('FX_LOSS', dr=-gain)]
        self.ev(self.dpk, d, desc, lines, src, pk, link=link)
        return gain

    def truck_expenses(self, booking_pk, kw):
        d, total, rng = kw['booking_date'], kw['total_charge'], self.rng
        name = next(t['obj'].name for t in self.transporters if t['obj'].pk == kw['transporter_id'])
        b = dict(pk=booking_pk, total=total, rate=kw['exchange_rate'], sid=kw['shipment_id'], name=name, expenses=[], deducted=D(0))
        self._booking = b
        # category, description, share of the hire charge, chance it happens, days after booking
        for cat, desc, low, high, chance, days in (
                ('TRIP-FUEL', 'Fuel', 0.18, 0.24, 1.0, 0),
                ('MILEAGE', 'Mileage', 0.07, 0.10, 1.0, 0),
                ('TRIP-REPAIR', 'Vehicle repair', 0.02, 0.05, 0.3, 3),
                ('TRIP-OTHER', 'Other cost', 0.01, 0.02, 0.6, 2)):
            if rng.random() > chance:
                continue
            amount = q(total * D(str(round(rng.uniform(low, high), 4))), 0)
            paid_on = d + timedelta(days=days)
            ex = None
            if paid_on <= self.end:
                ex = self.usd_expense(paid_on, cat, f'{desc} for hired truck', amount, self.fx(paid_on),
                                      b['sid'], kw['transporter_id'], booking_pk, kw['driver_name'])
                self.usd_to_haulier(paid_on, f'{desc} paid for {name}, deducted from hire', amount, b['rate'],
                                    kw['transporter_id'], 'Expense', ex.pk, link=('Expense', ex.pk, 'journal_id'))
                b['expenses'].append((ex.pk, amount))
                b['deducted'] += amount
            self.mk('ShipmentTripCost', created_by_id=self.u['ops'].pk, shipment_id=b['sid'],
                    category_id=self.cat[cat].pk, amount=amount, description=desc,
                    expense_id=ex.pk if ex else None, bank_account_id=self.ba['USD'])

    def kes_payment(self, co, d, ptype, party, kes, purpose, **kw):
        if ptype == 'TRANSPORTER' and purpose == 'ADVANCE':
            return None                  # we never pay hauliers or their drivers an advance
        return super().kes_payment(co, d, ptype, party, kes, purpose, **kw)

    def hired_invoice(self, co, deliv, sid, tr, booking):
        b = self._booking
        inv_date = deliv + timedelta(days=self.rng.randint(0, 2))
        if inv_date > self.end:
            return
        total, rate = b['total'], b['rate']
        kes = q(total * rate)
        balance = total - b['deducted']
        pay_date = inv_date + timedelta(days=self.rng.randint(7, 30))
        paid = balance if pay_date <= self.end else D(0)
        status = 'PAID' if paid + b['deducted'] >= total else 'PART_PAID'

        ex = self.usd_expense(inv_date, 'TRANS-HIRE', f'Hired transport {booking.reference}', total, rate, sid,
                              tr['obj'].pk, None, tr['obj'].name, on_credit=True)
        self.ev(co, inv_date, f'Hired transport {booking.reference}',
                [L('EXP_TRANS-HIRE', dr=kes, ship=sid),
                 L('AP', cr=kes, usd=total, rate=rate, party=('TRANSPORTER', tr['obj'].pk))],
                'Expense', ex.pk, link=('Expense', ex.pk, 'journal_id'))
        self.mk('ShipmentCostAllocation', created_by_id=self.u['accountant'].pk, company_id=co.pk, shipment_id=sid,
                expense_id=ex.pk, method='DIRECT', percentage=D(100), amount=kes)
        ti = self.mk('TransporterInvoice', created_by_id=self.u['accountant'].pk, company_id=co.pk,
                     reference=self.ref(co, 'TINV', inv_date), currency_id='USD', exchange_rate=rate,
                     rate_date=inv_date, rate_source='CBK', subtotal=total, total=total, transporter_id=tr['obj'].pk,
                     booking_id=booking.pk, invoice_no=f'{tr["obj"].name[:3].upper()}/{inv_date:%y%m}/{booking.pk}',
                     invoice_date=inv_date, due_date=inv_date + timedelta(days=30), amount_paid=paid,
                     amount_credited=b['deducted'], functional_total=kes, expense_id=ex.pk, status=status)
        for ex_pk, amount in b['expenses']:
            self.M('Expense').objects.filter(pk=ex_pk).update(deducted_amount=amount)
        if balance > 0 and pay_date <= self.end:
            p = self.payment(co, pay_date, 'PAYMENT', 'TRANSPORTER', tr['obj'], 'INVOICE', usd=balance,
                             rate=self.fx(pay_date), bank_key='USD', narr=f'Balance on {ti.reference}')
            gain = self.usd_to_haulier(pay_date, f'Payment {p.reference}', balance, rate, tr['obj'].pk,
                                       'Payment', p.pk, link=('Payment', p.pk, 'journal_id'))
            self.alloc(p, balance, fx=gain, transporter_invoice_id=ti.pk)
        self.M('TransportBooking').objects.filter(pk=booking.pk).update(
            status='SETTLED' if status == 'PAID' else 'INVOICED')

    def fix_cost_sheet(self, kw):
        """Restate the hire cost at the USD booking value."""
        parts = dict(kw['components'])
        new = q(self._booking['total'] * self._booking['rate'])
        delta = new - D(parts['TRANSPORT_HIRED'])
        parts['TRANSPORT_HIRED'] = str(new)
        kw['components'] = parts
        for field in ('total_direct_expenses', 'total_shipment_cost', 'cogs_pool', 'cogs'):
            kw[field] += delta
        for field in ('gross_profit', 'contribution'):
            kw[field] -= delta
        kw['margin_pct'] = q(kw['gross_profit'] / kw['revenue'] * 100, 3)
        kw['delivered_cost_per_litre'] = q(kw['total_shipment_cost'] / kw['delivered_litres'], 6)
        self.stats['gp_kes'] -= delta

    # ---------------- monthly items ----------------
    def overheads(self, d):
        """Admin, bank charges and truck maintenance for the month of d."""
        self._costs = None
        first = d.replace(day=1)
        rng, co = self.rng, self.dpk
        self.expense(co, first + timedelta(days=2), 'ADMIN', f'Office rent & utilities {d:%b %Y}',
                     self.rint(380000, 460000), method='BANK', payee='Mombasa office landlord')
        self.expense(co, first + timedelta(days=24), 'BANK-CHG', f'Bank charges {d:%b %Y}',
                     self.rint(18000, 42000), method='BANK', payee='Equity Bank Kenya')
        for fl in rng.sample(self.fleet, 2):
            day = first + timedelta(days=rng.randint(5, 25))
            cost = self.rint(35000, 160000)
            desc = f'Service and repairs {fl["veh"].registration_number}'
            ex = self.expense(co, day, 'VEH-MAINT', desc, cost, tax=q(cost * D('0.16')), method='BANK',
                              payee='Mombasa Truck Services', own='OWNED', vehicle=fl['veh'].pk)
            if ex:
                self.mk('VehicleMaintenance', company_id=co.pk, vehicle_id=fl['veh'].pk, maintenance_type='SERVICE',
                        maintenance_date=day, description=desc, cost=ex.total, currency_id='KES', odometer_km=D(0),
                        next_due_date=day + timedelta(days=90), vendor='Mombasa Truck Services', expense_id=ex.pk)

    def payroll(self, d):
        co = self.dpk
        slips = []
        for e in self.employees:
            gross = e['basic'] + e['allow']
            nssf = min(q(gross * D('0.06')), D(6480))
            shif = q(gross * D('0.0275'))
            ahl = q(gross * D('0.015'))
            ded = {'PAYE': paye(gross - nssf - shif - ahl), 'NSSF': nssf, 'SHIF': shif, 'AHL': ahl}
            er = {'NSSF-ER': nssf, 'AHL-ER': ahl}
            slips.append((e, gross, ded, er))
        gross = sum(s[1] for s in slips)
        deductions = sum(sum(s[2].values()) for s in slips)
        employer = sum(sum(s[3].values()) for s in slips)
        run = self.mk('PayrollRun', created_by_id=self.u['accountant'].pk, company_id=co.pk,
                      reference=self.ref(co, 'PRN', d), period_start=d.replace(day=1), period_end=d,
                      total_gross=gross, total_deductions=deductions, total_net=gross - deductions,
                      total_employer_cost=employer, journal_id=None, status='POSTED')
        for e, g, ded, er in slips:
            self.mk('Payslip', run_id=run.pk, employee_id=e['obj'].pk, basic=e['basic'], allowances=e['allow'],
                    overtime=D(0), gross=g, deductions={k: str(v) for k, v in ded.items()},
                    total_deductions=sum(ded.values()), employer_contributions={k: str(v) for k, v in er.items()},
                    total_employer=sum(er.values()), net_pay=g - sum(ded.values()))
        self.ev(co, d, f'Payroll {d:%b %Y}',
                [L('SALARIES', dr=gross + employer), L('PAYROLL_LIABILITY', cr=deductions + employer),
                 L('BANK', cr=gross - deductions)], 'PayrollRun', run.pk, link=('PayrollRun', run.pk, 'journal_id'))
        # statutory remittance on the 9th of the next month (skipped if that is after the end date)
        self.ev(co, d + timedelta(days=9), f'Statutory remittance {d:%b %Y}',
                [L('PAYROLL_LIABILITY', dr=deductions + employer), L('BANK', cr=deductions + employer)],
                'PayrollRun', run.pk)

    def depreciate(self, d):
        rows = []
        for a in self.assets:
            amount = min(q((a['cost'] - a['salvage']) / 60), a['cost'] - a['salvage'] - a['accum'])
            if amount > 0:
                a['accum'] += amount
                rows.append((a['obj'], amount))
        if not rows:
            return
        total = sum(amount for _, amount in rows)
        key = f'{d:%Y-%m}'
        self.ev(self.dpk, d, f'Depreciation {d:%b %Y}', [L('DEPRECIATION', dr=total), L('ACCUM_DEP', cr=total)],
                'Depreciation', key)
        self.depreciation.append((key, d, rows))

    def service_fee(self, d):
        """Monthly group service fee: Kenya bills Congo in USD, Congo pays 15 days later."""
        usd, rate = D(8000), self.fx(d)
        kes = q(usd * rate)
        pay_date = d + timedelta(days=15)
        paid = pay_date <= self.end
        ic = self.mk('IntercompanyTransaction', created_by_id=self.u['accountant'].pk,
                     reference=f'IC-{d.year}-{d.month:02d}', txn_type='SERVICE', from_company_id=self.dpk.pk,
                     to_company_id=self.dpc.pk, txn_date=d, quantity=D(0), transfer_price=D(0), currency_id='USD',
                     amount=usd, seller_rate=rate, buyer_rate=D(1), from_journal_id=None, to_journal_id=None,
                     settled_amount=usd if paid else D(0), status='SETTLED' if paid else 'POSTED',
                     notes=f'Group service fee {d:%b %Y}')
        key = f'{d:%Y-%m}'
        self.intercompany.append((ic.pk, key))
        self.ev(self.dpk, d, f'Group service fee {d:%b %Y}',
                [L('IC_RECEIVABLE', dr=kes, usd=usd, rate=rate), L('IC_REVENUE', cr=kes)], 'Intercompany', key)
        self.ev(self.dpc, d, f'Group service fee {d:%b %Y}',
                [L('EXP_ADMIN', dr=usd), L('IC_PAYABLE', cr=usd)], 'Intercompany', key)
        if paid:
            r2 = self.fx(pay_date)
            received = q(usd * r2)
            gain = received - kes
            lines = [L('BANK_USD', dr=received, usd=usd, rate=r2), L('IC_RECEIVABLE', cr=kes, usd=usd, rate=rate),
                     L('FX_GAIN', cr=gain) if gain > 0 else L('FX_LOSS', dr=-gain)]
            self.ev(self.dpk, pay_date, f'Service fee received {d:%b %Y}', lines, 'IntercompanySettlement', key)
            self.ev(self.dpc, pay_date, f'Service fee paid {d:%b %Y}',
                    [L('IC_PAYABLE', dr=usd), L('BANK_USD', cr=usd, usd=usd, rate=D(1))], 'IntercompanySettlement', key)

    def reconcile_tanks(self, d):
        for t in self.tanks:
            self.mk('TankReading', company_id=self.dpk.pk, tank_id=t['obj'].pk, reading_date=d, reading_type='CLOSING',
                    observed_volume=t['qty'], standardized_volume=t['qty'], notes='Month-end dip')
            self.mk('TankReconciliation', company_id=self.dpk.pk, reference=self.ref(self.dpk, 'TRC', d),
                    tank_id=t['obj'].pk, product_id=self.ago.pk, recon_date=d, opening_qty=t['m_open'],
                    receipts=t['m_rec'], transfers_in=D(0), issues=t['m_iss'], transfers_out=D(0), adjustments=D(0),
                    closing_book=t['qty'], physical_qty=t['qty'], variance=D(0), variance_value=D(0),
                    officer_id=self.u['depot'].pk, adjustment_id=None, status='NO_VARIANCE')
            t['m_open'], t['m_rec'], t['m_iss'] = t['qty'], D(0), D(0)

    # ---------------- closing state ----------------
    def finish(self):
        Journal = self.M('Journal')
        for key, d, rows in self.depreciation:
            j = Journal.objects.get(company_id=self.dpk.pk, source_type='Depreciation', source_id=key)
            for asset, amount in rows:
                self.mk('AssetDepreciation', company_id=self.dpk.pk, asset_id=asset.pk, period_end=d,
                        amount=amount, journal_id=j.pk)
        for a in self.assets:
            self.M('FixedAsset').objects.filter(pk=a['obj'].pk).update(accumulated_depreciation=a['accum'])

        for pk, key in self.intercompany:
            found = Journal.objects.filter(source_type='Intercompany', source_id=key)
            self.M('IntercompanyTransaction').objects.filter(pk=pk).update(
                from_journal_id=found.get(company_id=self.dpk.pk).pk,
                to_journal_id=found.get(company_id=self.dpc.pk).pk)

        for t in self.tanks:
            self.mk('StockBalance', company_id=self.dpk.pk, tank_id=t['obj'].pk, product_id=self.ago.pk,
                    quantity=t['qty'], value=t['val'])
            for lay in t['layers']:
                if lay['rem'] > 0:
                    self.mk('StockLayer', company_id=self.dpk.pk, tank_id=t['obj'].pk, product_id=self.ago.pk,
                            received_date=lay['date'], remaining_qty=lay['rem'], unit_cost=lay['cost'])

        # trucks still on the road
        active = self.M('VehicleAssignment').objects.filter(status='ACTIVE')
        self.M('Vehicle').objects.filter(pk__in=active.values('vehicle_id')).update(status='ON_TRIP')
        self.M('Trailer').objects.filter(pk__in=active.values('trailer_id')).update(status='ON_TRIP')
        for fl in self.fleet:
            self.M('Vehicle').objects.filter(pk=fl['veh'].pk).update(odometer_km=fl['veh'].odometer_km + fl['km'])

        # delivered hired loads whose haulier invoice has not arrived yet
        invoiced = self.M('TransporterInvoice').objects.values('booking_id')
        self.M('TransportBooking').objects.filter(status='INVOICED').exclude(pk__in=invoiced).update(status='DELIVERED')

        self.number_sequences()

    def number_sequences(self):
        """So that documents created in the app carry on after the seeded numbers."""
        last = dict(self.seq)
        last.pop(('-', 'FA'), None)
        masters = {'SUP': 'Supplier', 'CUS': 'Customer', 'TRN': 'Transporter', 'VEH': 'Vehicle', 'TRL': 'Trailer',
                   'DRV': 'Driver', 'EMP': 'Employee', 'BR': 'Branch', 'DEP': 'Department', 'TNK': 'StorageTank',
                   'SCT': 'SupplierContract', 'TCT': 'TransporterContract', 'FA': 'FixedAsset'}
        for typ, model in masters.items():
            last[('DPK', typ)] = self.M(model).objects.filter(company_id=self.dpk.pk).count()
        ids = {c.code: c.pk for c in self.cos}
        for (code, typ), n in last.items():
            if code in ids:
                self.M('NumberSequence').objects.update_or_create(
                    company_id=ids[code], doc_type=typ, defaults=dict(prefix=typ, padding=5, next_number=n + 1))

    # ---------------- main loop ----------------
    def run(self):
        self.build_masters()
        self.opening()
        d, due = self.start, 0.0
        while d <= self.end:
            if d.day == 1:
                self.overheads(d)
            if d >= self.start + timedelta(days=2) and d.weekday() < 6:
                for t in self.tanks:
                    if t['qty'] / t['cap'] < D('0.30'):
                        self.replenish(t, d)
                due += self.tpw / 6 * self.rng.uniform(0.5, 1.5)
                while due >= 1:
                    self.trip(d)
                    due -= 1
            if d == month_end(d):
                self.payroll(d)
                self.depreciate(d)
                self.service_fee(d)
                self.reconcile_tanks(d)
            d += timedelta(days=1)
        self.flush()
        self.finish()


def wipe():
    tables = [m._meta.db_table for m in apps.get_app_config('api').get_models(include_auto_created=True)]
    sql = connection.ops.sql_flush(no_style(), tables, reset_sequences=True, allow_cascade=True)
    connection.ops.execute_sql_flush(sql)


class Command(BaseCommand):
    help = 'Seed about 12 months of PetroERP demo data.'

    def add_arguments(self, parser):
        parser.add_argument('--reset', action='store_true', help='wipe every api table first')
        parser.add_argument('--end', type=date.fromisoformat, default=None, help='YYYY-MM-DD (default: today)')
        parser.add_argument('--trips-per-week', type=float, default=2.5)
        parser.add_argument('--seed', type=int, default=7)

    def handle(self, *args, **o):
        with transaction.atomic():          # any error rolls everything back, including the wipe on --reset
            if o['reset']:
                wipe()
            elif apps.get_model('api', 'Company').objects.exists():
                raise CommandError('The database already has data. Run again with --reset to wipe it.')
            s = FullSeeder(o['end'] or date.today(), o['seed'], o['trips_per_week'], self.stdout)
            s.run()

        self.stdout.write(self.style.SUCCESS(f'Seeded {s.start} to {s.end}'))
        for name, n in sorted(s.counts.items()):
            self.stdout.write(f'  {name:28} {n}')
        self.stdout.write(f'Trips: {s.stats["trips"]}  revenue USD: {s.stats["revenue_usd"]:,.2f}  '
                          f'gross profit KES: {s.stats["gp_kes"]:,.2f}')
        if s.dropped:
            self.stdout.write(self.style.WARNING('Fields not on your models (ignored): ' + ', '.join(sorted(s.dropped))))
        self.stdout.write(f'All users have the password: {PASSWORD}')