"""
seed_data - clean, coherent 12-month dataset for PetroERP (Dalmar Petroleum Kenya + Dalmar Congo).

Place at:  api/management/commands/seed_data.py   (with __init__.py in management/ and commands/)

    python manage.py seed_data                 # fresh DB only
    python manage.py seed_data --reset         # wipe every api table first, then seed
    python manage.py seed_data --end 2026-12-12 --trips-per-week 2.5 --seed 7

Business rules encoded (taken from your dump + what you told me):
  * ONE product: AGO (diesel). No PMS / DPK / JET.
  * Customers are in DRC and Uganda only. ALL invoicing is in USD.
  * Fuel suppliers: TotalEnergies, Galana, Vivo (USD invoices). Bahari (clearing) and Pwani (insurance)
    are service suppliers paid in KES.
  * Two supply modes: TANK (bought into our tanks, WAVG cost) and DIRECT (supplier -> customer).
  * Every journal balances; documents link to their journals; cash is funded by transfers so no
    cash/bank account goes negative; FX gain/loss is booked on every USD receipt/payment.
  * Every account-mapping key the app expects exists, and every expense category has an account.
  * Every user's password is: password123

Window = first day of (end month, one year earlier) -> end date, i.e. the last ~12 months.
"""
import hashlib
import math
import random
from collections import defaultdict
from datetime import date, datetime, time as dtime, timedelta, timezone
from decimal import Decimal as D, ROUND_HALF_UP

from django.apps import apps
from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction

PASSWORD = 'password123'
UTC = timezone.utc


def q(x, places=2):
    return D(x).quantize(D(1).scaleb(-places), ROUND_HALF_UP)


def dec(x):
    return D(str(x))


def at(d, h=12, m=0):
    return datetime(d.year, d.month, d.day, h, m, tzinfo=UTC)


def roundup(x, step):
    return D(math.ceil(D(x) / D(step))) * D(step)


def L(key, dr=0, cr=0, usd=None, rate=None, ship=None, party=None, narr=''):
    return dict(key=key, dr=q(dr), cr=q(cr), usd=None if usd is None else q(usd),
                rate=rate, ship=ship, party=party, narr=narr)


# --------------------------------------------------------------------------------------
# STATIC MASTER DATA
# --------------------------------------------------------------------------------------
CHART = [
    ('1000', 'Cash on Hand', 'ASSET', 'CASH', 'CASH'),
    ('1010', 'Equity Bank - KES Current', 'ASSET', 'BANK', 'BANK'),
    ('1020', 'M-Pesa Paybill Collection', 'ASSET', 'MPESA', 'MPESA'),
    ('1030', 'USD Bank Account', 'ASSET', 'BANK', 'BANK_USD'),
    ('1100', 'Accounts Receivable', 'ASSET', 'AR', 'AR'),
    ('1200', 'Fuel Inventory', 'ASSET', 'INVENTORY', 'INVENTORY'),
    ('1210', 'Fuel in Transit', 'ASSET', 'TRANSIT', 'TRANSIT'),
    ('1250', 'Supplier Advances', 'ASSET', 'ADVANCES', 'SUPPLIER_ADVANCES'),
    ('1300', 'Input VAT', 'ASSET', 'VAT_INPUT', 'VAT_INPUT'),
    ('1400', 'Intercompany Receivable', 'ASSET', 'IC_RECEIVABLE', 'IC_RECEIVABLE'),
    ('1500', 'Fixed Assets - Vehicles & Trailers', 'ASSET', 'FIXED_ASSET', 'FIXED_ASSET'),
    ('1510', 'Accumulated Depreciation', 'ASSET', 'ACCUM_DEP', 'ACCUM_DEP'),
    ('2000', 'Accounts Payable', 'LIABILITY', 'AP', 'AP'),
    ('2010', 'Goods Received Not Invoiced', 'LIABILITY', 'GRNI', 'GRNI'),
    ('2020', 'Customer Advances', 'LIABILITY', 'ADVANCES', 'CUSTOMER_ADVANCES'),
    ('2100', 'Output VAT', 'LIABILITY', 'VAT_OUTPUT', 'VAT_OUTPUT'),
    ('2110', 'Payroll Liabilities (PAYE/NSSF/SHIF/AHL)', 'LIABILITY', 'PAYROLL', 'PAYROLL_LIABILITY'),
    ('2200', 'Intercompany Payable', 'LIABILITY', 'IC_PAYABLE', 'IC_PAYABLE'),
    ('3000', 'Share Capital', 'EQUITY', '', 'SHARE_CAPITAL'),
    ('3100', 'Retained Earnings', 'EQUITY', '', 'RETAINED'),
    ('3200', 'Opening Balance Equity', 'EQUITY', '', 'OPENING_EQUITY'),
    ('4000', 'Fuel Sales Revenue', 'REVENUE', 'REVENUE', 'REVENUE'),
    ('4010', 'Sales Returns & Credit Notes', 'REVENUE', 'REVENUE', 'SALES_RETURNS'),
    ('4100', 'Other Income & Group Service Fees', 'REVENUE', 'OTHER_INCOME', 'OTHER_INCOME'),
    ('4200', 'Own Fleet Internal Income', 'REVENUE', 'OTHER_INCOME', 'TRUCK_INTERNAL_INCOME'),
    ('4900', 'Realised FX Gain', 'REVENUE', 'FX_GAIN', 'FX_GAIN'),
    ('4910', 'Unrealised FX Gain / (Loss)', 'REVENUE', 'FX_GAIN', 'FX_UNREALIZED'),
    ('4950', 'Gain / (Loss) on Asset Disposal', 'REVENUE', 'OTHER_INCOME', 'DISPOSAL_GAIN_LOSS'),
    ('5000', 'Cost of Goods Sold - Fuel', 'EXPENSE', 'COGS', 'COGS'),
    ('5100', 'Fuel Shortage / Transit Loss', 'EXPENSE', 'INVENTORY_LOSS', 'INVENTORY_LOSS'),
    ('5110', 'Stock Variance', 'EXPENSE', 'INVENTORY_LOSS', 'STOCK_VARIANCE'),
    ('5200', 'Transport Costs - Hired', 'EXPENSE', 'COGS', 'EXP_TRANSPORT_HIRED'),
    ('5210', 'Transport Costs - Own Fleet', 'EXPENSE', 'COGS', 'EXP_TRANSPORT_OWNED'),
    ('5220', 'Loading & Depot Charges', 'EXPENSE', 'COGS', 'EXP_LOADING'),
    ('5230', 'Border, Customs & Clearing', 'EXPENSE', 'COGS', 'EXP_BORDER'),
    ('5240', 'Transit Insurance', 'EXPENSE', 'COGS', 'EXP_INSURANCE'),
    ('5250', 'Offloading & Delivery', 'EXPENSE', 'COGS', 'EXP_OFFLOADING'),
    ('5300', 'Purchase Price Variance', 'EXPENSE', 'COGS', 'PURCHASE_VARIANCE'),
    ('5400', 'Intercompany Purchases', 'EXPENSE', 'COGS', 'IC_PURCHASES'),
    ('6000', 'Salaries & Wages', 'EXPENSE', 'OPEX', 'SALARIES'),
    ('6100', 'Depreciation', 'EXPENSE', 'OPEX', 'DEPRECIATION'),
    ('6200', 'Bank Charges', 'EXPENSE', 'OPEX', 'EXP_BANK'),
    ('6300', 'Office & Administration', 'EXPENSE', 'OPEX', 'EXP_ADMIN'),
    ('6400', 'Vehicle Repairs & Maintenance', 'EXPENSE', 'OPEX', 'EXP_MAINTENANCE'),
    ('6500', 'Realised FX Loss', 'EXPENSE', 'OPEX', 'FX_LOSS'),
]
# every "core key" the app complained about in your dump -> real account code
ALIASES = {
    'INVENTORY_IN_TRANSIT': '1210', 'TRANSIT_LOSS': '5100', 'SALES_REVENUE': '4000',
    'RETAINED_EARNINGS': '3100', 'FIXED_ASSETS': '1500', 'ACCUM_DEPRECIATION': '1510',
    'DEPRECIATION_EXP': '6100', 'SALARIES_EXP': '6000', 'PAYROLL_PAYABLE': '2110',
    'STATUTORY_PAYABLE': '2110', 'IC_REVENUE': '4100', 'EXP_OTHER': '6300',
}
IC_CODES = {'1400', '2200'}

# code, name, group, cost_component, in_cogs, account key
CATEGORIES = [
    ('LOADING', 'Loading / Throughput', 'PROCUREMENT', 'LOADING', True),
    ('TRANS-HIRE', 'Hired Transport (Third-party)', 'TRANSPORT', 'TRANSPORT_HIRED', True),
    ('DRV-ALLOW', 'Driver Trip Allowance', 'TRANSPORT', 'DRIVER', True),
    ('TRIP-FUEL', 'Trip Fuel (Diesel)', 'TRANSPORT', 'FUEL', True),
    ('BORDER-FEES', 'Border & Transit Fees', 'BORDER', 'BORDER', True),
    ('CLEARING', 'Clearing & Forwarding Agent', 'BORDER', 'CLEARING', True),
    ('INS-TRANSIT', 'Cargo Transit Insurance', 'BORDER', 'INSURANCE', True),
    ('OFFLOAD', 'Offloading & Delivery', 'DELIVERY', 'OFFLOADING', True),
    ('ADMIN', 'Office & Administration', 'ADMIN', 'OTHER', False),
    ('BANK-CHG', 'Bank Charges', 'FINANCE', 'BANK', False),
    ('VEH-MAINT', 'Vehicle Repairs & Maintenance', 'TRANSPORT', 'TRANSPORT_OWNED', False),
]
CAT_ACCOUNT = {  # category -> account code
    'LOADING': '5220', 'TRANS-HIRE': '5200', 'DRV-ALLOW': '5210', 'TRIP-FUEL': '5210',
    'BORDER-FEES': '5230', 'CLEARING': '5230', 'INS-TRANSIT': '5240', 'OFFLOAD': '5250',
    'ADMIN': '6300', 'BANK-CHG': '6200', 'VEH-MAINT': '6400',
}

ROUTES = {
    'LUB': dict(dest='Lubumbashi, Haut-Katanga, DRC', short='Lubumbashi', km=3350, border='KASUMBALESA',
                hired=D('25.00'), bf=(95000, 125000), cl=(60000, 75000), off=(38000, 52000),
                mk=(0.10, 0.13), short_pct=0.4),
    'KOL': dict(dest='Kolwezi, Lualaba, DRC', short='Kolwezi', km=3500, border='KASUMBALESA',
                hired=D('26.50'), bf=(100000, 130000), cl=(60000, 75000), off=(38000, 52000),
                mk=(0.10, 0.13), short_pct=0.4),
    'GOM': dict(dest='Goma, North Kivu, DRC', short='Goma', km=1850, border='BUNAGANA',
                hired=D('17.00'), bf=(85000, 110000), cl=(55000, 70000), off=(38000, 50000),
                mk=(0.09, 0.12), short_pct=0.3),
    'BUK': dict(dest='Bukavu, South Kivu, DRC', short='Bukavu', km=2050, border='BUNAGANA',
                hired=D('18.50'), bf=(90000, 115000), cl=(55000, 70000), off=(40000, 52000),
                mk=(0.09, 0.12), short_pct=0.3),
    'KLA': dict(dest='Kampala, Central Region, Uganda', short='Kampala', km=1180, border='MALABA',
                hired=D('9.00'), bf=(42000, 60000), cl=(30000, 40000), off=(22000, 32000),
                mk=(0.06, 0.085), short_pct=0.08),
    'JIN': dict(dest='Jinja, Eastern Region, Uganda', short='Jinja', km=1100, border='MALABA',
                hired=D('8.50'), bf=(40000, 58000), cl=(30000, 40000), off=(22000, 30000),
                mk=(0.06, 0.085), short_pct=0.08),
    'MBA': dict(dest='Mbale, Eastern Region, Uganda', short='Mbale', km=1010, border='MALABA',
                hired=D('7.50'), bf=(38000, 55000), cl=(28000, 38000), off=(20000, 30000),
                mk=(0.06, 0.085), short_pct=0.08),
}

CUSTOMERS = [
    dict(name='Katanga Mining Logistics SARL', country='DRC', route='LUB', contact='Patrick Kasongo', phone='+243 99 481 2203', email='patrick@katanga.cd', tax='RCCM/CD/LUB/20-B-02824', terms='Net 30', days=30, limit=600000, w=3),
    dict(name='Haut-Katanga Transport Group', country='DRC', route='LUB', contact='Joel Mutombo', phone='+243 82 214 7790', email='joel@haut-katanga.cd', tax='RCCM/CD/LUB/20-B-09935', terms='Net 30', days=30, limit=500000, w=2),
    dict(name='Kolwezi Energie SARL', country='DRC', route='KOL', contact='Marie Ilunga', phone='+243 97 330 8841', email='marie@kolwezi.cd', tax='RCCM/CD/KOL/10-B-05506', terms='Net 30', days=30, limit=500000, w=3),
    dict(name='Goma Fuel Distributors SARL', country='DRC', route='GOM', contact='Eric Bahati', phone='+243 99 770 1156', email='eric@goma.cd', tax='RCCM/CD/GOM/13-B-04657', terms='Net 21', days=21, limit=400000, w=2),
    dict(name='Kivu Petroleum Distribution SARL', country='DRC', route='BUK', contact='Claudine Mushagalusa', phone='+243 81 905 6672', email='claudine@kivu.cd', tax='RCCM/CD/BUK/12-B-02679', terms='Net 21', days=21, limit=350000, w=2),
    dict(name='Kampala Petroleum Distributors Ltd', country='Uganda', route='KLA', contact='Moses Okello', phone='+256 772 410 118', email='moses@kpd.co.ug', tax='UG-TIN-1004418273', terms='Net 14', days=14, limit=300000, w=3),
    dict(name='Jinja Fuel Depot Ltd', country='Uganda', route='JIN', contact='David Mugisha', phone='+256 752 284 706', email='david@jinjafuel.co.ug', tax='UG-TIN-1007731920', terms='Net 21', days=21, limit=250000, w=1),
    dict(name='Mbale Energy Services Ltd', country='Uganda', route='MBA', contact='Sarah Nakato', phone='+256 701 553 092', email='sarah@mbaleenergy.co.ug', tax='UG-TIN-1009120345', terms='Net 21', days=21, limit=250000, w=1),
]

SUPPLIERS = [
    dict(key='TOT', code='SUP-00001', name='TotalEnergies Marketing Kenya Ltd', fuel=True, cur='USD', terms=14, prem=0.008, contact='Hamisi Mwinyi', phone='+254 722 410 118', email='accounts@totalenergies.co.ke', bank='KCB Bank Kenya', acct='11002938470', swift='KCBLKENX', pin='P051427760C', limit=3000000),
    dict(key='GAL', code='SUP-00002', name='Galana Oil Kenya Ltd', fuel=True, cur='USD', terms=21, prem=-0.004, contact='Grace Atieno', phone='+254 733 902 441', email='accounts@galana.co.ke', bank='Co-operative Bank', acct='11102938471', swift='KCOOKENA', pin='P051660931M', limit=2500000),
    dict(key='VIV', code='SUP-00003', name='Vivo Energy Kenya Ltd', fuel=True, cur='USD', terms=30, prem=0.002, contact='Brian Kariuki', phone='+254 720 553 092', email='accounts@vivoenergy.co.ke', bank='NCBA Bank', acct='11202938472', swift='CBAFKENX', pin='P051903347T', limit=3000000),
    dict(key='BAH', code='SUP-00004', name='Bahari Clearing & Forwarding Ltd', fuel=False, cur='KES', terms=30, prem=0, contact='Fatuma Juma', phone='+254 722 118 604', email='accounts@bahari.co.ke', bank='Equity Bank Kenya', acct='11402938474', swift='EQBLKENA', pin='P051572209R', limit=20000000),
    dict(key='PWA', code='SUP-00005', name='Pwani Marine Insurance Brokers Ltd', fuel=False, cur='KES', terms=30, prem=0, contact='Ali Shee', phone='+254 733 640 275', email='accounts@pwani.co.ke', bank='Absa Bank Kenya', acct='11502938475', swift='BARCKENX', pin='P051194872Q', limit=10000000),
]

TRANSPORTERS = [
    dict(code='TRN-00001', name='Mara Haulers Ltd', contact='David Maina', phone='+254720883001', email='ops@mara.co.ke', pin='P051739204B', factor=D('1.00'),
         trucks=[('KBA 0040Z', 'ZK 0070', 'John Ruto'), ('KBB 0141Z', 'ZK 0171', 'Abdi Noor')]),
    dict(code='TRN-00002', name='Trans-Africa Tankers Ltd', contact='Nancy Wambui', phone='+254721883011', email='ops@trans-africa.co.ke', pin='P051481956N', factor=D('1.03'),
         trucks=[('KCA 1040Z', 'ZL 1070', 'Ali Mohamed'), ('KCB 1141Z', 'ZL 1171', 'Paul Wekesa')]),
    dict(code='TRN-00003', name='Jambo Freight Services Ltd', contact='Said Omar', phone='+254722883021', email='ops@jambo.co.ke', pin='P051820643H', factor=D('0.98'),
         trucks=[('KDA 2040Z', 'ZM 2070', 'Juma Hamisi'), ('KDB 2141Z', 'ZM 2171', 'George Opiyo')]),
]

FLEET = [  # reg, make, model, trailer reg, driver, licence, cost, acquired
    ('KDG 412M', 'Scania', 'R 460', 'ZG 2145', 'Joseph Kiprono', 'DL-4471829', 9500000, date(2025, 2, 18)),
    ('KDH 118T', 'Volvo', 'FH 440', 'ZG 2146', 'Hassan Abdi', 'DL-3920174', 9650000, date(2025, 1, 29)),
    ('KDK 905P', 'Scania', 'R 500', 'ZH 3302', 'Samuel Mutua', 'DL-5108836', 9800000, date(2025, 1, 9)),
    ('KDL 267A', 'Mercedes-Benz', 'Actros 2645', 'ZH 3303', 'Daniel Ochieng', 'DL-4283019', 9950000, date(2024, 12, 20)),
    ('KDM 340C', 'Volvo', 'FH 460', 'ZJ 1190', 'Ibrahim Salim', 'DL-3774502', 10100000, date(2024, 11, 30)),
    ('KDN 771B', 'MAN', 'TGS 26.440', 'ZJ 1191', 'Moses Njoroge', 'DL-4890267', 10250000, date(2024, 11, 10)),
]

EMPLOYEES = [  # name, title, dept idx, basic, allowances, hired
    ('Amos Kiptoo', 'General Manager', 0, 380000, [('Housing', 36000), ('Transport', 24000)], date(2019, 1, 3)),
    ('Wanjiru Kamau', 'Finance Manager', 1, 260000, [('Housing', 21000), ('Transport', 14000)], date(2020, 2, 3)),
    ('Omar Hassan', 'Operations Manager', 0, 240000, [('Housing', 18000), ('Transport', 12000)], date(2021, 3, 3)),
    ('Peter Otieno', 'Depot Supervisor', 0, 150000, [('Housing', 12000), ('Transport', 8000)], date(2022, 4, 3)),
    ('Faith Chebet', 'Procurement Officer', 2, 120000, [('Housing', 9000), ('Transport', 6000)], date(2023, 5, 3)),
    ('Kevin Mwangi', 'Sales Officer', 3, 110000, [('Housing', 9000), ('Transport', 6000)], date(2024, 6, 3)),
    ('Amina Yusuf Mohammed', 'Accountant', 1, 130000, [('Housing', 9000), ('Transport', 6000)], date(2019, 7, 3)),
    ('Lucy Njeri', 'Logistics Coordinator', 4, 105000, [('Housing', 7200), ('Transport', 4800)], date(2020, 8, 3)),
    ('Tabitha Akinyi', 'Customs & Compliance Officer', 4, 115000, [('Housing', 7200), ('Transport', 4800)], date(2021, 9, 3)),
    ('Mohamed Ali', 'Depot Clerk', 0, 62000, [('Housing', 4800), ('Transport', 3200)], date(2022, 10, 3)),
]

DEPOTS = [  # code, name, location, tank code, capacity, min
    ('DPT-00001', 'Mombasa Kipevu Depot', 'Kipevu Oil Terminal, Mombasa', 'TNK-00001', 500000, 60000, 220000, D('136.40')),
    ('DPT-00002', 'Nairobi Embakasi Depot', 'Embakasi, Nairobi', 'TNK-00002', 200000, 30000, 90000, D('137.20')),
    ('DPT-00003', 'Eldoret Depot', 'Industrial Area, Eldoret', 'TNK-00003', 150000, 25000, 70000, D('137.80')),
]

ROLES = [('GROUP_ADMIN', 'Group Administrator'), ('FINANCE_MANAGER', 'Finance Manager'),
         ('OPERATIONS_MANAGER', 'Operations Manager'), ('DEPOT_OFFICER', 'Depot officer'),
         ('PROCUREMENT_OFFICER', 'Procurement Officer'), ('SALES_OFFICER', 'Sales Officer'),
         ('ACCOUNTANT', 'Accountant'), ('MD', 'Managing Director'),
         ('KE_FINANCE_MANAGER', 'Kenya Finance Manager'), ('DRC_FINANCE_MANAGER', 'DRC Finance Manager'),
         ('FLEET_MANAGER', 'Fleet Manager'), ('LOGISTICS_MANAGER', 'Logistics Manager'),
         ('CASHIER', 'Cashier'), ('INTERNAL_AUDITOR', 'Internal Auditor'),
         ('READONLY_MANAGER', 'Read-only Manager')]

USERS = [  # username, first, last, role, phone, companies, superuser
    ('admin', 'ICT', 'Admin', 'GROUP_ADMIN', '+254757790874', 'both', True),
    ('finance', 'Wanjiru', 'Kamau', 'FINANCE_MANAGER', '+254722100200', 'both', False),
    ('ops', 'Omar', 'Hassan', 'OPERATIONS_MANAGER', '+254733411522', 'dpk', False),
    ('depot', 'Peter', 'Otieno', 'DEPOT_OFFICER', '+254711622833', 'dpk', False),
    ('procurement', 'Faith', 'Chebet', 'PROCUREMENT_OFFICER', '+254720733944', 'dpk', False),
    ('sales', 'Kevin', 'Mwangi', 'SALES_OFFICER', '+254722844055', 'dpk', False),
    ('accountant', 'Amina', 'Yusuf', 'ACCOUNTANT', '+254733955166', 'dpk', False),
    ('drc_finance', 'Jean-Claude', 'Mbuyi', 'FINANCE_MANAGER', '+243994102288', 'dpc', False),
]


def paye(taxable):
    bands = [(D(24000), D('0.10')), (D(8333), D('0.25')), (D(467667), D('0.30')),
             (D(300000), D('0.325')), (None, D('0.35'))]
    tax, rem = D(0), D(taxable)
    for width, r in bands:
        if rem <= 0:
            break
        part = rem if width is None else min(rem, width)
        tax += part * r
        rem -= part
    return max(q(tax - D(2400)), D(0))


# --------------------------------------------------------------------------------------
class Seeder:
    def __init__(self, end, rng_seed, tpw, out):
        self.end = end
        self.start = date(end.year - 1, end.month, 1)
        self.rng = random.Random(rng_seed)
        self.tpw = tpw
        self.out = out
        self.counts = defaultdict(int)
        self.dropped = set()
        self.fields = {}
        self.seq = defaultdict(int)
        self.events = []
        self.eseq = 0
        self.bal = defaultdict(D)
        self.fxw = {}
        self.acc = {}
        self.period = {}
        self.injections = 0
        self.stats = defaultdict(D)
        self.payroll_liab = {}

    # ---------------- plumbing ----------------
    def M(self, name):
        return apps.get_model('api', name)

    def mk(self, name, **kw):
        Model = self.M(name)
        allowed = self.fields.get(name)
        if allowed is None:
            allowed = set()
            for f in Model._meta.concrete_fields:
                allowed.add(f.name)
                allowed.add(f.attname)
            self.fields[name] = allowed
        clean = {}
        for k, v in kw.items():
            if k in allowed:
                clean[k] = v
            else:
                self.dropped.add(f'{name}.{k}')
        obj = Model.objects.create(**clean)
        self.counts[name] += 1
        return obj

    def ref(self, co, typ, d):
        self.seq[(co.code, typ)] += 1
        return f'{co.code}-{typ}-{d.year}-{self.seq[(co.code, typ)]:05d}'

    def plain(self, typ):
        self.seq[('-', typ)] += 1
        return f'{typ}-{self.seq[("-", typ)]:05d}'

    def fx(self, d):
        return self.fxw[d - timedelta(days=d.weekday())]

    def weighted(self, items):
        r = self.rng.random() * sum(i['w'] for i in items)
        for i in items:
            r -= i['w']
            if r <= 0:
                return i
        return items[-1]

    def rint(self, lo, hi, step=1000):
        return D(int(self.rng.randint(lo, hi) // step * step))

    # ---------------- ledger engine ----------------
    def ev(self, co, d, desc, lines, src_type='', src_id='', link=None, prio=1):
        if d > self.end:
            return False
        self.eseq += 1
        self.events.append(dict(co=co, date=d, prio=prio, seq=self.eseq, desc=desc[:200], lines=lines,
                                src=(src_type, str(src_id)), link=link))
        return True

    def period_id(self, co, d):
        return self.period[(co.pk, d.year, d.month)]

    def write_journal(self, e):
        co, d, lines = e['co'], e['date'], e['lines']
        td = sum(l['dr'] for l in lines)
        tc = sum(l['cr'] for l in lines)
        if abs(td - tc) > D('0.005'):
            raise CommandError(f'Unbalanced journal {e["desc"]}: {td} vs {tc}')
        self.seq[(co.code, 'JV')] += 1
        ref = f'{co.code}-JV-{d.year}-{self.seq[(co.code, "JV")]:05d}'
        j = self.mk('Journal', company_id=co.pk, reference=ref, date=d, period_id=self.period_id(co, d),
                    description=e['desc'], status='POSTED', source_type=e['src'][0], source_id=e['src'][1],
                    reverses_id=None, total_debit=td, total_credit=tc,
                    posted_by_id=self.u['finance'].pk, posted_at=at(d, 14))
        for l in lines:
            fx = l['usd'] is not None and l['key'] != 'BANK_USD_NOFX'
            self.mk('JournalLine', journal_id=j.pk, account_id=self.acc[(co.code, l['key'])],
                    debit=l['dr'], credit=l['cr'], currency_id='USD' if fx else None,
                    foreign_amount=l['usd'] if fx else D(0), exchange_rate=l['rate'] if fx else None,
                    shipment_id=l['ship'], party_type=l['party'][0] if l['party'] else '',
                    party_id=l['party'][1] if l['party'] else None, narration=l['narr'])
            k = l['key']
            if k in ('CASH', 'MPESA', 'BANK'):
                self.bal[(co.code, k)] += l['dr'] - l['cr']
            elif k == 'BANK_USD':
                self.bal[(co.code, 'USD')] += (l['usd'] or D(0)) * (1 if l['dr'] > l['cr'] else -1)
        if e['link']:
            name, pk, field = e['link']
            M = self.M(name)
            if isinstance(pk, (list, tuple)):
                M.objects.filter(pk__in=list(pk)).update(**{field: j.pk})
            else:
                M.objects.filter(pk=pk).update(**{field: j.pk})
        return j

    def post_now(self, co, d, desc, lines, src_type='', src_id=''):
        self.eseq += 1
        self.write_journal(dict(co=co, date=d, desc=desc, lines=lines, src=(src_type, str(src_id)), link=None))

    def fund(self, e):
        """Insert transfers so cash / M-Pesa / KES bank / USD bank never go negative."""
        co, d = e['co'], e['date']
        if co.code != 'DPK':
            return
        net = defaultdict(D)
        usd_net = D(0)
        for l in e['lines']:
            k = l['key']
            if k in ('CASH', 'MPESA', 'BANK'):
                net[k] += l['cr'] - l['dr']
            elif k == 'BANK_USD':
                usd_net += (l['usd'] or D(0)) * (1 if l['cr'] > l['dr'] else -1)
        for k, pad in (('CASH', 2000000), ('MPESA', 1000000)):
            short = net[k] - self.bal[(co.code, k)]
            if short > 0:
                amt = roundup(short + pad, 500000)
                self.post_now(co, d, f'Funding transfer: bank to {k.lower()}',
                              [L(k, dr=amt), L('BANK', cr=amt)], 'Transfer')
        short = net['BANK'] - self.bal[(co.code, 'BANK')]
        if short > 0:
            rate = self.fx(d)
            amt = roundup(short + 3000000, 1000000)
            usd = q(amt / rate) + D('0.01')
            kes = q(usd * rate)
            self.post_now(co, d, 'Currency conversion: USD to KES',
                          [L('BANK', dr=kes), L('BANK_USD', cr=kes, usd=usd, rate=rate)], 'Transfer')
        usd_short = usd_net - self.bal[(co.code, 'USD')]
        if usd_short > 0:
            rate = self.fx(d)
            usd = roundup(usd_short + 500000, 100000)
            kes = q(usd * rate)
            self.injections += 1
            self.post_now(co, d, 'Shareholder capital injection (USD)',
                          [L('BANK_USD', dr=kes, usd=usd, rate=rate), L('SHARE_CAPITAL', cr=kes)], 'Capital')

    def flush(self):
        for e in sorted(self.events, key=lambda e: (e['date'], e['prio'], e['seq'])):
            self.fund(e)
            self.write_journal(e)
        self.events = []

    # ---------------- masters ----------------
    def build_fx(self):
        r = D('128.90')
        d = self.start - timedelta(days=self.start.weekday())
        while d <= self.end:
            self.fxw[d] = r
            self.mk('ExchangeRate', from_currency_id='USD', to_currency_id='KES', rate=r, rate_date=d, source='CBK')
            self.mk('ExchangeRate', from_currency_id='KES', to_currency_id='USD', rate=q(D(1) / r, 8), rate_date=d, source='CBK')
            if d.day <= 7:
                self.mk('ExchangeRate', from_currency_id='USD', to_currency_id='CDF', rate=D(2780 + self.rng.randint(0, 40)), rate_date=d, source='BCC')
            r = min(max(r + q(self.rng.gauss(0, 0.14), 4), D('127.60')), D('130.40'))
            d += timedelta(days=7)

    def build_masters(self):
        mk, rng = self.mk, self.rng
        for code, name, sym in (('USD', 'US Dollar', '$'), ('KES', 'Kenya Shilling', 'KSh'), ('CDF', 'Congolese Franc', 'FC')):
            mk('Currency', code=code, name=name, symbol=sym, decimal_places=2, is_active=True)
        self.build_fx()

        self.dpk = mk('Company', code='DPK', name='Dalmar Petroleum Kenya Ltd', country='KE', functional_currency_id='KES',
                      tax_pin='P051284936K', registration_number='CPR/2019/284715',
                      address='Kipevu Oil Terminal Road, Mombasa, Kenya', phone='+254 41 222 4410',
                      email='accounts@dalmarpetroleum.co.ke', inventory_valuation='WAVG', min_margin_pct=D(3),
                      match_tolerance_pct=D(1), delivery_loss_tolerance_pct=D('0.5'), is_active=True)
        self.dpc = mk('Company', code='DPC', name='Dalmar Congo SARL', country='CD', functional_currency_id='USD',
                      tax_pin='A2108471X', registration_number='CD/LSH/RCCM/21-B-01542',
                      address='Avenue Kasavubu 118, Lubumbashi, DRC', phone='+243 99 410 2288',
                      email='finance@dalmarcongo.cd', inventory_valuation='FIFO', min_margin_pct=D(3),
                      match_tolerance_pct=D(1), delivery_loss_tolerance_pct=D('0.5'), is_active=True)
        self.cos = [self.dpk, self.dpc]

        # roles + users
        self.roles = {c: mk('Role', code=c, name=n) for c, n in ROLES}
        self.u = {}
        U = get_user_model()
        names = {f.name for f in U._meta.concrete_fields} | {f.attname for f in U._meta.concrete_fields}
        for username, first, last, role, phone, cos, sup in USERS:
            kw = dict(username=username, first_name=first, last_name=last, email=f'{username}@dalmar.example',
                      is_staff=sup, is_superuser=sup, is_active=True, role_id=self.roles[role].pk, phone=phone)
            u = U(**{k: v for k, v in kw.items() if k in names})
            u.set_password(PASSWORD)
            u.save()
            self.counts['User'] += 1
            if hasattr(u, 'companies'):
                u.companies.set({'both': self.cos, 'dpk': [self.dpk], 'dpc': [self.dpc]}[cos])
            self.u[username] = u

        # fiscal years / periods
        self.open_periods = []
        for co in self.cos:
            for y in range(self.start.year, self.end.year + 1):
                fy = mk('FiscalYear', company_id=co.pk, name=f'FY{y}', start_date=date(y, 1, 1),
                        end_date=date(y, 12, 31), status='OPEN')
                for m in range(1, 13):
                    s = date(y, m, 1)
                    e = (date(y + (m == 12), (m % 12) + 1, 1) - timedelta(days=1))
                    p = mk('AccountingPeriod', company_id=co.pk, fiscal_year_id=fy.pk, name=f'{y}-{m:02d}',
                           start_date=s, end_date=e, status='OPEN')
                    self.period[(co.pk, y, m)] = p.pk
                    if e < date(self.end.year, self.end.month, 1):
                        self.open_periods.append(p.pk)

        # chart of accounts + mappings (both companies)
        cat_keys = {f'EXP_{c}': CAT_ACCOUNT[c] for c in CAT_ACCOUNT}
        for co in self.cos:
            by_code = {}
            for code, name, typ, sub, grp in CHART:
                a = mk('Account', company_id=co.pk, code=code, name=name, account_type=typ, subtype=sub,
                       group_code=grp, is_postable=True, is_intercompany=code in IC_CODES, is_active=True)
                by_code[code] = a.pk
                self.acc[(co.code, grp)] = a.pk
                mk('AccountMapping', company_id=co.pk, key=grp, account_id=a.pk)
            for key, code in {**ALIASES, **cat_keys}.items():
                self.acc[(co.code, key)] = by_code[code]
                mk('AccountMapping', company_id=co.pk, key=key, account_id=by_code[code])
            self.acc[(co.code, 'EXP_OTHER')] = by_code['6300']

        # tax
        for co, rows in ((self.dpk, [('VAT16', 'VAT Standard Rate', 16), ('ZERO', 'VAT Zero-rated (exports)', 0), ('EXEMPT', 'VAT Exempt', 0)]),
                         (self.dpc, [('TVA16', 'TVA Standard Rate', 16), ('ZERO', 'TVA Zero-rated', 0)])):
            for code, name, rate in rows:
                mk('TaxConfig', company_id=co.pk, code=code, name=name, tax_type='VAT', rate_percent=D(rate),
                   effective_from=date(2020, 1, 1), is_active=True, verified_by_id=self.u['admin'].pk,
                   verified_at=at(self.start), notes='Verify against current KRA/DGI rates')

        # org
        for i, (n, a) in enumerate((('Mombasa HQ', 'Kipevu Oil Terminal Road, Mombasa'), ('Nairobi', 'Embakasi, Nairobi'), ('Eldoret', 'Industrial Area, Eldoret')), 1):
            mk('Branch', company_id=self.dpk.pk, code=f'BR-{i:05d}', name=n, address=a, is_active=True)
        self.depts = [mk('Department', company_id=self.dpk.pk, code=f'DEP-{i:05d}', name=n, branch_id=None)
                      for i, n in enumerate(('Operations', 'Finance', 'Procurement', 'Sales', 'Fleet & Logistics', 'HR & Admin'), 1)]
        # approval policy
        rm = self.roles
        for doc, amt, role in (('PurchaseOrder', 1000000, 'FINANCE_MANAGER'), ('PurchaseOrder', 20000000, 'GROUP_ADMIN'),
                               ('SalesOrder', 5000000, 'FINANCE_MANAGER'), ('Expense', 500000, 'FINANCE_MANAGER'),
                               ('Payment', 1000000, 'FINANCE_MANAGER'), ('StockAdjustment', 0, 'OPERATIONS_MANAGER'),
                               ('ShipmentDelivery', 0, 'OPERATIONS_MANAGER')):
            mk('ApprovalPolicy', company_id=self.dpk.pk, doc_type=doc, min_amount=D(amt), approver_role_id=rm[role].pk)

        # product
        self.ago = mk('Product', code='AGO', name='Automotive Gas Oil (Diesel)', category='DIESEL', unit='L',
                      density_min=D('0.82'), density_max=D('0.86'), specification='KS 1851 / EN 590 (500ppm)',
                      tax_category='VAT16', valuation_method='DEFAULT', reference_temp_c=D(15),
                      expansion_coefficient=D('0.00083'), min_margin_pct=D(3), status='ACTIVE')

        # depots, tanks, calibration, opening stock state
        self.tanks = []
        for i, (dcode, dname, loc, tcode, cap, mn, open_l, open_c) in enumerate(DEPOTS):
            dep = mk('Depot', company_id=self.dpk.pk, code=dcode, name=dname, location=loc, country='Kenya', is_active=True)
            t = mk('StorageTank', company_id=self.dpk.pk, code=tcode, depot_id=dep.pk, product_id=self.ago.pk,
                   capacity=D(cap), min_level=D(mn), status='ACTIVE')
            table = [{'dip_cm': c, 'litres': int(cap * c / 600)} for c in range(0, 601, 50)]
            mk('TankCalibration', tank_id=t.pk, calibration_date=self.start - timedelta(days=30),
               certificate_no=f'KEBS/CAL/{self.start.year}/{i + 1:04d}', strapping_table=table,
               next_due=self.start + timedelta(days=335), calibrated_by='Kenya Bureau of Standards')
            self.tanks.append(dict(obj=t, dep=dep, dname=dname, cap=D(cap), min=D(mn), qty=D(open_l),
                                   val=q(D(open_l) * open_c), layers=[dict(date=self.start, rem=D(open_l), cost=open_c, pk=None)],
                                   m_open=D(open_l), m_rec=D(0), m_iss=D(0), last_sup=None, last_po=None))
        # market prices (monthly)
        d = self.start
        while d <= self.end:
            mk('MarketPrice', company_id=self.dpk.pk, product_id=self.ago.pk, market_reference='Platts CFR Mombasa (adj.)',
               reference_date=d, base_price=self.sup_price(d, dict(prem=0)), currency_id='USD', source='Platts / internal desk')
            d = date(d.year + (d.month == 12), (d.month % 12) + 1, 1)

        # banks
        self.ba = {}
        for key, co, name, typ, bank, no, cur, gl in (
                ('KES', self.dpk, 'Equity Bank KES Current', 'BANK', 'Equity Bank Kenya', '0120192837465', 'KES', 'BANK'),
                ('USD', self.dpk, 'Stanbic Bank USD Current', 'BANK', 'Stanbic Bank Kenya', '9100004827163', 'USD', 'BANK_USD'),
                ('MPESA', self.dpk, 'M-Pesa Paybill 4012956', 'MPESA', 'Safaricom M-Pesa', '4012956', 'KES', 'MPESA'),
                ('PETTY', self.dpk, 'Petty Cash - Mombasa', 'PETTY', '', '', 'KES', 'CASH'),
                ('DPC', self.dpc, 'Rawbank USD Current', 'BANK', 'Rawbank', '05100-00231-90021', 'USD', 'BANK_USD')):
            self.ba[key] = mk('BankAccount', company_id=co.pk, name=name, account_type=typ, bank_name=bank,
                              account_number=no, currency_id=cur, gl_account_id=self.acc[(co.code, gl)],
                              mpesa_shortcode='4012956' if typ == 'MPESA' else '', is_active=True).pk

        # expense categories
        self.cat = {}
        for code, name, grp, comp, cogs in CATEGORIES:
            self.cat[code] = mk('ExpenseCategory', code=code, name=name, group=grp, cost_component=comp,
                                in_cogs=cogs, is_active=True)

        # suppliers
        self.sup = {}
        for s in SUPPLIERS:
            o = mk('Supplier', created_by_id=self.u['procurement'].pk, company_id=self.dpk.pk, code=s['code'],
                   name=s['name'], country='Kenya', tax_pin=s['pin'], registration_number='', address='Mombasa, Kenya',
                   contact_person=s['contact'], phone=s['phone'], email=s['email'], bank_name=s['bank'],
                   bank_account=s['acct'], bank_swift=s['swift'], payment_terms_days=s['terms'],
                   credit_limit=D(s['limit']), currency_id=s['cur'], status='ACTIVE')
            mk('SupplierContact', supplier_id=o.pk, name=s['contact'], position='Accounts Manager', phone=s['phone'], email=s['email'])
            s['obj'] = o
            self.sup[s['key']] = s
        self.fuel_sups = [s for s in SUPPLIERS if s['fuel']]
        self.sup_rr = 0
        for i, s in enumerate(self.fuel_sups, 1):
            mk('SupplierContract', company_id=self.dpk.pk, reference=f'SCT-{i:05d}', supplier_id=s['obj'].pk,
               product_id=self.ago.pk, start_date=self.start, end_date=self.start + timedelta(days=365),
               price_basis='Monthly average posted price + agreed premium', max_quantity=D(6000000),
               terms='Payment per supplier terms; quality per KEBS spec.', status='ACTIVE')

        # customers
        for i, c in enumerate(CUSTOMERS, 1):
            o = mk('Customer', created_by_id=self.u['sales'].pk, company_id=self.dpk.pk, code=f'CUS-{i:05d}', name=c['name'],
                   country=c['country'], address=ROUTES[c['route']]['dest'], tax_registration=c['tax'],
                   contact_person=c['contact'], phone=c['phone'], email=c['email'], currency_id='USD',
                   credit_limit=D(c['limit']), payment_terms=c['terms'], credit_period_days=c['days'], status='ACTIVE')
            mk('CustomerContact', customer_id=o.pk, name=c['contact'], position='Procurement Manager', phone=c['phone'], email=c['email'])
            mk('CustomerCreditLimit', customer_id=o.pk, limit=D(c['limit']), effective_date=self.start,
               approved_by_id=self.u['finance'].pk, reason='Annual credit review')
            c['obj'] = o

        # borders / compliance
        self.border = {}
        for code, name, a, b in (('MALABA', 'Malaba One Stop Border Post', 'Kenya', 'Uganda'),
                                 ('BUNAGANA', 'Bunagana Border Post', 'Uganda', 'DRC'),
                                 ('KASUMBALESA', 'Kasumbalesa Border Post', 'Zambia', 'DRC')):
            self.border[code] = mk('BorderCrossing', code=code, name=name, country_from=a, country_to=b, is_active=True).pk
        self.reqs = [mk('ComplianceRequirement', company_id=self.dpk.pk, code=c, name=n, applies_to=ap, mandatory=True,
                        effective_from=date(2024, 1, 1), notes='Configure per regulator guidance.')
                     for c, n, ap in (('EXP-DECL', 'Export declaration (customs entry)', 'EXPORT'),
                                      ('TRANSIT-DOC', 'Transit / bond document', 'TRANSIT'),
                                      ('IMPORT-DECL', 'Destination import declaration', 'IMPORT'))]

        # transporters
        self.transporters = []
        for i, t in enumerate(TRANSPORTERS, 1):
            o = mk('Transporter', company_id=self.dpk.pk, code=t['code'], name=t['name'], registration_number=f'CPR/201{5 + i}/30884{i}',
                   contact_person=t['contact'], phone=t['phone'], email=t['email'], tax_pin=t['pin'],
                   bank_name='Equity Bank Kenya', bank_account=f'01700{i}8827364', payment_terms_days=30,
                   credit_limit=D(25000000), currency_id='KES', status='ACTIVE')
            mk('TransporterContract', company_id=self.dpk.pk, reference=f'TCT-{i:05d}', transporter_id=o.pk,
               start_date=self.start, end_date=self.start + timedelta(days=365),
               terms='Per-litre rates per route; 50% advance on dispatch.', status='ACTIVE')
            for rk, R in ROUTES.items():
                mk('TransporterRate', company_id=self.dpk.pk, transporter_id=o.pk, origin='Mombasa',
                   destination=R['short'], rate_per_litre=q(R['hired'] * t['factor']), currency_id='KES',
                   effective_from=self.start)
            trucks = []
            for reg, trl, drv in t['trucks']:
                tr = mk('TransporterVehicle', company_id=self.dpk.pk, transporter_id=o.pk, kind='TRUCK', registration_number=reg,
                        capacity=D(36000), compartments=[12000, 12000, 12000], driver_name=drv,
                        driver_licence=f'DL-{rng.randint(5200000, 5299999)}', driver_phone=f'+2547{rng.randint(10000000, 49999999)}', status='ACTIVE')
                tl = mk('TransporterVehicle', company_id=self.dpk.pk, transporter_id=o.pk, kind='TRAILER', registration_number=trl,
                        capacity=D(36000), compartments=[12000, 12000, 12000], driver_name='', driver_licence='', driver_phone='', status='ACTIVE')
                trucks.append((tr, tl, drv))
            self.transporters.append(dict(obj=o, factor=t['factor'], trucks=trucks))

        # own fleet
        self.fleet = []
        for i, (reg, make, model, trl, drv, lic, cost, acq) in enumerate(FLEET, 1):
            tr = mk('Trailer', company_id=self.dpk.pk, code=f'TRL-{i:05d}', registration_number=trl, capacity=D(36000),
                    compartments=[12000, 12000, 12000], status='AVAILABLE')
            v = mk('Vehicle', created_by_id=self.u['ops'].pk, company_id=self.dpk.pk, code=f'VEH-{i:05d}', registration_number=reg,
                   make=make, model=model, truck_type='Prime mover + tanker trailer', trailer_id=tr.pk, tank_capacity=D(36000),
                   compartments=[12000, 12000, 12000], ownership='OWNED', purchase_value=D(cost), purchase_date=acq,
                   insurance_expiry=self.end + timedelta(days=200 + i * 20), inspection_expiry=self.end + timedelta(days=150 + i * 25),
                   fuel_norm_km_per_litre=D('2.1'), odometer_km=D(150000 + i * 9000), status='AVAILABLE')
            dr = mk('Driver', company_id=self.dpk.pk, code=f'DRV-{i:05d}', full_name=drv, id_number=str(20100000 + i * 913477),
                    licence_number=lic, licence_category='CE', licence_expiry=self.end + timedelta(days=400 + i * 30),
                    phone=f'+25471{i}5500210', photo='', employment_status='ACTIVE')
            for dt, no, ex in (('INSURANCE', f'POL/2026/41{i:02d}', v.insurance_expiry), ('INSPECTION', f'NTSA/INS/77{i:02d}', v.inspection_expiry)):
                mk('VehicleDocument', company_id=self.dpk.pk, vehicle_id=v.pk, doc_type=dt, number=no, expiry_date=ex)
            months = (self.start.year - acq.year) * 12 + self.start.month - acq.month
            for kind, asset_cost, nm, vid in (('TRUCK', cost, f'{make} {model} - {reg}', v.pk), ('TRAILER', int(cost * 0.33), f'Tanker trailer {trl}', None)):
                salvage = q(D(asset_cost) * D('0.10'))
                accum = q((D(asset_cost) - salvage) / 60 * months)
                fa = mk('FixedAsset', company_id=self.dpk.pk, reference=self.plain('FA'), name=nm, category=kind,
                        acquisition_date=acq, cost=D(asset_cost), salvage_value=salvage, useful_life_months=60,
                        accumulated_depreciation=accum, location='Mombasa', vehicle_id=vid, status='ACTIVE')
                self.assets = getattr(self, 'assets', [])
                self.assets.append(dict(obj=fa, cost=D(asset_cost), salvage=salvage, accum=accum))
            self.fleet.append(dict(veh=v, trailer=tr, driver=dr, free=self.start, km=D(0)))

        # employees (+drivers)
        self.employees = []
        for i, (nm, title, dep, basic, allow, hired) in enumerate(EMPLOYEES, 1):
            self.employees.append(self.emp(i, nm, title, self.depts[dep].pk, basic, allow, hired, False))
        for j, f in enumerate(self.fleet, len(EMPLOYEES) + 1):
            self.employees.append(self.emp(j, f['driver'].full_name, 'Truck Driver', self.depts[4].pk, 55000,
                                           [('Housing', 12000), ('Hardship', 8000)], date(2023, 1, 3), True))
        for i, (code, nm, kind, base, cap, ceil_) in enumerate((
                ('PAYE', 'PAYE', 'BRACKETS', 0, 0, 0), ('NSSF', 'NSSF (employee)', 'PERCENT', 6, 6480, 0),
                ('SHIF', 'SHIF', 'PERCENT', 2.75, 0, 0), ('AHL', 'Affordable Housing Levy (employee)', 'PERCENT', 1.5, 0, 0),
                ('NSSF-ER', 'NSSF (employer)', 'PERCENT', 6, 6480, 0), ('AHL-ER', 'Affordable Housing Levy (employer)', 'PERCENT', 1.5, 0, 0))):
            mk('PayrollConfig', company_id=self.dpk.pk, code=code, name=nm,
               kind='EMPLOYER_CONTRIBUTION' if code.endswith('-ER') else 'DEDUCTION', calc_type=kind, base='GROSS',
               value=dec(base), brackets=[{'up_to': 24000, 'rate': 10}, {'up_to': 32333, 'rate': 25}, {'up_to': 500000, 'rate': 30},
                                          {'up_to': 800000, 'rate': 32.5}, {'up_to': None, 'rate': 35}] if code == 'PAYE' else [],
               cap=dec(cap), liability_account_id=self.acc[('DPK', 'PAYROLL_LIABILITY')], effective_from=date(2025, 7, 1), is_active=True)

    def emp(self, i, nm, title, dept_id, basic, allow, hired, is_driver):
        return dict(obj=self.mk('Employee', company_id=self.dpk.pk, code=f'EMP-{i:05d}', full_name=nm,
                                national_id=str(24000000 + i * 731211), job_title=title, department_id=dept_id,
                                hire_date=hired, basic_salary=D(basic), currency_id='KES',
                                allowances=[{'name': n, 'amount': a} for n, a in allow], bank_name='Equity Bank Kenya',
                                bank_account=f'01700{i:02d}8271645', tax_number=f'A00{i:07d}Z', is_driver=is_driver,
                                user_id=None, status='ACTIVE'),
                    basic=D(basic), allow=D(sum(a for _, a in allow)), driver=is_driver)

    def sup_price(self, d, sup):
        doy = (d - self.start).days
        base = 1.07 + 0.045 * math.sin(doy / 58.0) + sup['prem']
        return q(dec(round(base + self.rng.uniform(-0.006, 0.006), 5)), 4)

    # ---------------- opening balances ----------------
    def opening(self):
        d, rate = self.start, self.fx(self.start)
        usd = D(2000000)
        lines = [L('BANK_USD', dr=q(usd * rate), usd=usd, rate=rate), L('BANK', dr=25000000),
                 L('CASH', dr=1000000), L('MPESA', dr=500000)]
        inv = D(0)
        for t in self.tanks:
            inv += t['val']
            for l in t['layers']:
                pass
            self.mk('StockMovement', company_id=self.dpk.pk, reference=self.ref(self.dpk, 'MOV', d), movement_type='OPENING',
                    movement_date=d, tank_id=t['obj'].pk, product_id=self.ago.pk, quantity=t['qty'], unit_cost=q(t['val'] / t['qty'], 6),
                    total_cost=t['val'], balance_after=t['qty'], shipment_id=None, source_type='', source_id='',
                    observed_volume=D(0), temperature_c=None, density=None, standardized_volume=D(0),
                    narration='Opening stock balance', created_by_id=self.u['depot'].pk)
        lines.append(L('INVENTORY', dr=inv))
        cost = sum(a['cost'] for a in self.assets)
        accum = sum(a['accum'] for a in self.assets)
        lines += [L('FIXED_ASSET', dr=cost), L('ACCUM_DEP', cr=accum), L('SHARE_CAPITAL', cr=300000000)]
        plug = sum(l['dr'] for l in lines) - sum(l['cr'] for l in lines)
        lines.append(L('RETAINED', cr=plug))
        self.ev(self.dpk, d, 'Opening balances', lines, 'Opening', '', prio=-1)
        self.ev(self.dpc, d, 'Opening balances - Dalmar Congo',
                [L('BANK_USD', dr=1500000, usd=1500000, rate=D(1)), L('SHARE_CAPITAL', cr=1000000), L('RETAINED', cr=500000)],
                'Opening', '', prio=-1)

    # ---------------- generic builders ----------------
    def bank_ref(self, prefix):
        return f'{prefix}{self.rng.randint(100000000, 999999999)}'

    def expense(self, co, d, cat, desc, net, tax=0, method='BANK', supplier=None, transporter=None, ship=None,
                own='NA', payee='', booking=None, plan=None, currency_ok=True, vehicle=None):
        if d > self.end:
            return None
        net, tax = q(net), q(tax)
        total = net + tax
        ref = self.ref(co, 'EXP', d)
        n = self.seq[(co.code, 'EXP')]
        if method == 'CREDIT':
            paid = sum(a for _, a in (plan or []))
        else:
            paid = total
        bank = {'BANK': self.ba['KES'], 'MPESA': self.ba['MPESA'], 'CASH': self.ba['PETTY']}.get(method)
        ex = self.mk('Expense', created_by_id=self.u['accountant'].pk, company_id=co.pk, reference=ref, currency_id='KES',
                     exchange_rate=D(1), rate_date=d, rate_source='IDENTITY', expense_date=d, category_id=self.cat[cat].pk,
                     description=desc[:250], shipment_id=ship, vehicle_id=vehicle, supplier_id=supplier.pk if supplier else None,
                     transporter_id=transporter.pk if transporter else None, payee=payee, truck_ownership=own, amount=net,
                     tax_amount=tax, payment_method=method, bank_account_id=bank, receipt_no=f'RCP-{d:%y%m}-{n:05d}',
                     duplicate_key=hashlib.sha1(f'{co.code}|{ref}'.encode()).hexdigest(), amount_paid=paid,
                     functional_total=total, journal_id=None, status='PAID' if paid >= total else 'POSTED',
                     haulier_booking_id=booking, deducted_amount=D(0))
        cr = {'BANK': 'BANK', 'CASH': 'CASH', 'MPESA': 'MPESA'}.get(method)
        party = None if cr else (('SUPPLIER', supplier.pk) if supplier else ('TRANSPORTER', transporter.pk))
        lines = [L(f'EXP_{cat}', dr=net, ship=ship, narr=desc[:120])]
        if tax:
            lines.append(L('VAT_INPUT', dr=tax))
        lines.append(L(cr or 'AP', cr=total, party=party))
        self.ev(co, d, f'Expense {ref}: {desc}', lines, 'Expense', ex.pk, link=('Expense', ex.pk, 'journal_id'))
        ex.total, ex.net = total, net
        if ship and self._costs is not None:
            comp = self.cat[cat].cost_component
            self._costs.append((comp, net))
            self.mk('ShipmentCostAllocation', created_by_id=self.u['accountant'].pk, company_id=co.pk, shipment_id=ship,
                    expense_id=ex.pk, method='DIRECT', percentage=D(100), amount=net)
        return ex

    def make_plan(self, d, amount, lo, hi):
        pd = d + timedelta(days=self.rng.randint(lo, hi))
        return [(pd, q(amount))] if pd <= self.end else []

    def payment(self, co, d, direction, ptype, party, purpose, usd=None, kes=None, rate=None, method='BANK',
                bank_key='KES', booking=None, narr=''):
        cur = 'USD' if usd is not None else 'KES'
        amt = usd if usd is not None else kes
        return self.mk('Payment', created_by_id=self.u['accountant'].pk, company_id=co.pk, reference=self.ref(co, 'PAY', d),
                       currency_id=cur, exchange_rate=rate if usd is not None else D(1), rate_date=d,
                       rate_source='CBK' if usd is not None else 'IDENTITY', direction=direction, party_type=ptype,
                       customer_id=party.pk if ptype == 'CUSTOMER' else None, supplier_id=party.pk if ptype == 'SUPPLIER' else None,
                       transporter_id=party.pk if ptype == 'TRANSPORTER' else None, payee='', method=method,
                       bank_account_id=self.ba[bank_key], payment_date=d, amount=amt, purpose=purpose, booking_id=booking,
                       mpesa_reference='', bank_reference=self.bank_ref('SWF' if direction == 'RECEIPT' else 'EQB'),
                       narration=narr, allocated_amount=D(0),
                       approved_by_id=self.u['finance'].pk if direction == 'PAYMENT' else None,
                       approved_at=at(d, 9) if direction == 'PAYMENT' else None,
                       executed_by_id=self.u['accountant'].pk, journal_id=None, status='POSTED')

    def alloc(self, pay, amount, fx=D(0), **target):
        self.M('Payment').objects.filter(pk=pay.pk).update(allocated_amount=q(amount))
        self.mk('PaymentAllocation', payment_id=pay.pk, amount=q(amount), fx_gain_loss=q(fx),
                sales_invoice_id=target.get('sales_invoice_id'), purchase_invoice_id=target.get('purchase_invoice_id'),
                transporter_invoice_id=target.get('transporter_invoice_id'), expense_id=target.get('expense_id'))

    def kes_payment(self, co, d, ptype, party, kes, purpose, alloc=None, booking=None, narr=''):
        """KES supplier/transporter payment: Dr AP, Cr Bank."""
        p = self.payment(co, d, 'PAYMENT', ptype, party, purpose, kes=q(kes), booking=booking, narr=narr)
        self.ev(co, d, f'Payment {p.reference}', [L('AP', dr=kes, party=(ptype, party.pk)), L('BANK', cr=kes)],
                'Payment', p.pk, link=('Payment', p.pk, 'journal_id'))
        if alloc:
            self.alloc(p, kes, **alloc)
        return p

    # ---------------- purchasing ----------------
    def po_stage(self, d, sup, qty, price, rate, depot_id, loc, tank=None):
        usd = q(qty * price)
        terms = sup['terms']
        pdate = d + timedelta(days=max(5, terms + self.rng.randint(-3, 3)))
        po = self.mk('PurchaseOrder', created_by_id=self.u['procurement'].pk, company_id=self.dpk.pk, reference=self.ref(self.dpk, 'PO', d),
                     currency_id='USD', exchange_rate=rate, rate_date=d, rate_source='CBK', subtotal=usd, tax_total=D(0), total=usd,
                     supplier_id=sup['obj'].pk, requisition_id=None, order_date=d, loading_depot_id=depot_id, delivery_location=loc,
                     expected_loading_date=d, payment_terms_days=terms, status='CLOSED' if pdate <= self.end else 'INVOICED',
                     collection_location='')
        pol = self.mk('PurchaseOrderLine', product_id=self.ago.pk, quantity=qty, unit_price=price, tax_code='ZERO', tax_rate=D(0),
                      tax_amount=D(0), line_total=usd, order_id=po.pk, received_quantity=qty)
        return dict(po=po, pol=pol, sup=sup, qty=qty, price=price, rate=rate, usd=usd, kes=q(usd * rate), pdate=pdate, d=d)

    def receipt_stage(self, P, tank=None, ship=None):
        d, sup, qty, rate = P['d'], P['sup'], P['qty'], P['rate']
        temp = D(self.rng.randint(28, 32))
        observed = q(qty * (1 + D('0.00083') * (temp - 15)), 3)
        grn = self.mk('GoodsReceipt', created_by_id=self.u['depot'].pk, company_id=self.dpk.pk, reference=self.ref(self.dpk, 'GRN', d),
                      purchase_order_id=P['po'].pk, line_id=P['pol'].pk, depot_id=tank['dep'].pk if tank else None,
                      tank_id=tank['obj'].pk if tank else None, shipment_id=ship, hired_truck_id=None, receipt_date=d,
                      delivery_note=f'DN-{self.rng.randint(100000, 999999)}',
                      vehicle_reg=f'K{self.rng.choice("BCD")}{self.rng.choice("ABCDEF")} {self.rng.randint(100, 999)}{self.rng.choice("ABCDEFGH")}',
                      observed_volume=observed, temperature_c=temp, density=D('0.84'), standardized_volume=qty,
                      volume_basis='STANDARDIZED', quantity=qty, unit_cost=q(P['kes'] / qty, 6), total_cost=P['kes'], status='POSTED')
        self.ev(self.dpk, d, f'Goods receipt {grn.reference} / {P["po"].reference}',
                [L('INVENTORY' if tank else 'TRANSIT', dr=P['kes'], ship=ship), L('GRNI', cr=P['kes'], ship=ship)],
                'GoodsReceipt', grn.pk)
        if tank:
            tank['qty'] += qty
            tank['val'] += P['kes']
            tank['m_rec'] += qty
            tank['layers'].append(dict(date=d, rem=qty, cost=q(P['kes'] / qty, 6)))
            tank['last_sup'], tank['last_po'] = sup['obj'].pk, P['po'].pk
            self.mk('StockMovement', company_id=self.dpk.pk, reference=grn.reference, movement_type='RECEIPT', movement_date=d,
                    tank_id=tank['obj'].pk, product_id=self.ago.pk, quantity=qty, unit_cost=q(P['kes'] / qty, 6), total_cost=P['kes'],
                    balance_after=tank['qty'], shipment_id=None, source_type='GoodsReceipt', source_id=str(grn.pk),
                    observed_volume=observed, temperature_c=temp, density=D('0.84'), standardized_volume=qty,
                    narration=f'Receipt {grn.reference} from {sup["name"]}', created_by_id=self.u['depot'].pk)
        # supplier invoice (same day -> no GRNI rate difference)
        pdate = P['pdate']
        pay_usd = P['usd'] if pdate <= self.end else D(0)
        inv = self.mk('PurchaseInvoice', created_by_id=self.u['accountant'].pk, company_id=self.dpk.pk, reference=self.ref(self.dpk, 'PINV', d),
                      currency_id='USD', exchange_rate=rate, rate_date=d, rate_source='CBK', subtotal=P['usd'], tax_total=D(0),
                      total=P['usd'], supplier_id=sup['obj'].pk, purchase_order_id=P['po'].pk,
                      supplier_invoice_no=f'{sup["key"]}/{d:%y%m}/{self.rng.randint(1000, 9999)}', invoice_date=d,
                      due_date=d + timedelta(days=sup['terms']), amount_paid=pay_usd, functional_total=P['kes'],
                      match_status='MATCHED', match_notes='Three-way match within tolerance.', journal_id=None,
                      status='PAID' if pay_usd else 'POSTED')
        self.mk('PurchaseInvoiceLine', product_id=self.ago.pk, quantity=qty, unit_price=P['price'], tax_code='ZERO', tax_rate=D(0),
                tax_amount=D(0), line_total=P['usd'], invoice_id=inv.pk, po_line_id=P['pol'].pk)
        self.ev(self.dpk, d, f'Supplier invoice {inv.supplier_invoice_no} ({sup["name"]})',
                [L('GRNI', dr=P['kes'], ship=ship), L('AP', cr=P['kes'], usd=P['usd'], rate=rate, party=('SUPPLIER', sup['obj'].pk))],
                'PurchaseInvoice', inv.pk, link=('PurchaseInvoice', inv.pk, 'journal_id'))
        self.mk('SupplierPrice', created_by_id=self.u['procurement'].pk, company_id=self.dpk.pk, supplier_id=sup['obj'].pk,
                product_id=self.ago.pk, price=P['price'], currency_id='USD', effective_date=d, source='INVOICE')
        if pay_usd:
            r2 = self.fx(pdate)
            kes_pay = q(P['usd'] * r2)
            gain = P['kes'] - kes_pay
            pay = self.payment(self.dpk, pdate, 'PAYMENT', 'SUPPLIER', sup['obj'], 'INVOICE', usd=P['usd'], rate=r2, bank_key='USD',
                               narr=f'Payment for {inv.reference}')
            lines = [L('AP', dr=P['kes'], usd=P['usd'], rate=rate, party=('SUPPLIER', sup['obj'].pk)),
                     L('BANK_USD', cr=kes_pay, usd=P['usd'], rate=r2)]
            lines.append(L('FX_GAIN', cr=gain) if gain > 0 else L('FX_LOSS', dr=-gain))
            self.ev(self.dpk, pdate, f'Payment {pay.reference}', lines, 'Payment', pay.pk, link=('Payment', pay.pk, 'journal_id'))
            self.alloc(pay, P['usd'], fx=gain, purchase_invoice_id=inv.pk)
        self.stats['purchases_usd'] += P['usd']
        return grn

    def next_fuel_supplier(self):
        self.sup_rr += 1
        return self.fuel_sups[self.sup_rr % len(self.fuel_sups)]

    def replenish(self, t, d):
        litres = min(int(t['cap'] * D('0.85') - t['qty']), self.rng.randint(150, 300) * 1000) // 1000 * 1000
        if litres < 50000:
            return
        sup = self.next_fuel_supplier()
        qty, rate = D(litres), self.fx(d)
        P = self.po_stage(d, sup, qty, self.sup_price(d, sup), rate, t['dep'].pk, t['dname'])
        self.receipt_stage(P, tank=t)

    def pick_tank(self, qty, d):
        ok = [t for t in self.tanks if t['qty'] - qty >= t['min']]
        if not ok and (d - self.start).days >= 3:
            self.replenish(min(self.tanks, key=lambda t: t['qty'] / t['cap']), d)
            ok = [t for t in self.tanks if t['qty'] - qty >= t['min']]
        return max(ok, key=lambda t: t['qty']) if ok else None

    # ---------------- the trip (shipment lifecycle) ----------------
    def trip(self, d):
        rng, end, co = self.rng, self.end, self.dpk
        cust = self.weighted(CUSTOMERS)
        R = ROUTES[cust['route']]
        rate = self.fx(d)
        qty = D(rng.choice([36000] * 7 + [35000, 34000, 33000, 30000]))
        transit = math.ceil(R['km'] / 320) + 4
        deliv = d + timedelta(days=transit)
        border = deliv - timedelta(days=3)
        clear = border + timedelta(days=1)
        delivered = deliv <= end
        self._costs = []

        tank = self.pick_tank(qty, d) if rng.random() < 0.55 else None
        mode = 'TANK' if tank else 'DIRECT'

        # product cost
        P = None
        if tank:
            unit_kes = q(tank['val'] / tank['qty'], 6)
            cost_kes = q(unit_kes * qty)
            prod_usd = unit_kes / rate
            sup_obj, po_id = tank['last_sup'], tank['last_po']
        else:
            sup = self.next_fuel_supplier()
            price = self.sup_price(d, sup)
            P = self.po_stage(d, sup, qty, price, rate, None, 'Supplier terminal, Mombasa')
            cost_kes = P['kes']
            unit_kes = q(cost_kes / qty, 6)
            prod_usd = price
            sup_obj, po_id = sup['obj'].pk, P['po'].pk

        # transport choice
        free = [f for f in self.fleet if f['free'] <= d]
        own = bool(free) and rng.random() < 0.85
        if own:
            fl = free[0]
            fl['free'] = d + timedelta(days=2 * transit - 2)
            fuel_l = D(int(R['km'] / 2.1 * rng.uniform(0.96, 1.04)))
            fuel_price = q(dec(round(rng.uniform(182, 190), 2)))
            fuel_cost = q(fuel_l * fuel_price)
            allowance = D(int(R['km'] * rng.uniform(17, 21) / 1000) * 1000)
            hired_total = D(0)
        else:
            tr = rng.choice(self.transporters)
            truck, trailer, drvname = rng.choice(tr['trucks'])
            hired_rate = q(R['hired'] * tr['factor'])
            hired_total = q(qty * hired_rate)
            fuel_l = D(0)

        # standard (hired-equivalent) cost -> cost-plus price
        std_other = D((R['bf'][0] + R['bf'][1] + R['cl'][0] + R['cl'][1] + R['off'][0] + R['off'][1]) // 2) + q(cost_kes * D('0.0012'))
        if tank:
            std_other += q(qty * D('0.45'))
        std_cost = q(prod_usd + R['hired'] / rate + std_other / qty / rate, 6)
        mk_pct = q(dec(round(rng.uniform(*R['mk']), 4)), 4)
        unit_price = q(std_cost * (1 + mk_pct), 4)
        short_l = D(0)
        if delivered and rng.random() < 0.6 and R['short_pct'] > 0:
            short_l = q(qty * dec(round(rng.uniform(0.0, R['short_pct']) / 100, 6)), 1)
        del_qty = qty - short_l

        # status history (final status = last step on/before END)
        steps = [('DRAFT', d - timedelta(days=2), 8), ('AWAITING_APPROVAL', d - timedelta(days=2), 10),
                 ('APPROVED', d - timedelta(days=1), 9), ('AWAITING_LOADING', d - timedelta(days=1), 15),
                 ('LOADING', d, 8), ('LOADED', d, 10), ('DISPATCHED', d, 11), ('IN_TRANSIT', d + timedelta(days=1), 7),
                 ('AT_BORDER', border, 9), ('UNDER_CUSTOMS', border, 14), ('CLEARED', clear, 11),
                 ('ARRIVED', deliv, 7), ('DELIVERED', deliv, 11), ('RECONCILIATION_PENDING', deliv + timedelta(days=2), 10),
                 ('CLOSED', deliv + timedelta(days=5), 10)]
        steps = [s for s in steps if s[1] <= end]
        status = steps[-1][0]

        # sales order
        so = self.mk('SalesOrder', created_by_id=self.u['sales'].pk, company_id=co.pk, reference=self.ref(co, 'SO', d), currency_id='USD',
                     exchange_rate=rate, rate_date=d, rate_source='CBK', subtotal=q(qty * unit_price), total=q(qty * unit_price),
                     customer_id=cust['obj'].pk, contract_id=None, quotation_id=None, purchase_order_id=P['po'].pk if P else None,
                     order_date=d - timedelta(days=2), required_date=deliv, delivery_location=R['dest'], delivery_terms='DAP',
                     status='COMPLETED' if delivered else 'IN_FULFILMENT')
        sol = self.mk('SalesOrderLine', product_id=self.ago.pk, quantity=qty, unit_price=unit_price, tax_code='ZERO',
                      line_total=q(qty * unit_price), order_id=so.pk, pricing_method='COST_PLUS', cost_per_litre=std_cost,
                      base_price=D(0), premium=D(0), markup_pct=q(mk_pct * 100, 3), target_margin_pct=q(mk_pct * 100, 3),
                      profit_per_litre=q(unit_price - std_cost, 6), margin_pct=q((unit_price - std_cost) / unit_price * 100, 3),
                      delivered_quantity=del_qty if delivered else D(0), invoiced_quantity=del_qty if delivered else D(0))

        # shipment
        sref = self.ref(co, 'SHP', d)
        border_pk = self.border[R['border']]
        depot = tank['dep'] if tank else None
        ship = self.mk('Shipment', created_by_id=self.u['ops'].pk, company_id=co.pk, reference=sref, currency_id='USD', exchange_rate=rate,
                       rate_date=d, rate_source='CBK', customer_id=cust['obj'].pk, supplier_id=sup_obj, purchase_order_id=po_id,
                       sales_order_id=so.pk, supply_source=mode, shipment_type='CUSTOMER_DELIVERY', priority='NORMAL', remarks='',
                       product_id=self.ago.pk, quantity=qty, purchase_price=q(prod_usd, 6), selling_price=unit_price,
                       depot_id=depot.pk if depot else None, loading_tank_id=tank['obj'].pk if tank else None, loading_date=d,
                       planned_dispatch_date=d, loading_quantity=qty,
                       origin=tank['dname'] if tank else 'Supplier terminal, Mombasa', destination=R['dest'], destination_county='',
                       delivery_address=R['dest'], border_crossing_id=border_pk, expected_delivery=at(deliv, 9),
                       actual_delivery=at(deliv, 11) if delivered else None, truck_ownership='OWNED' if own else 'HIRED',
                       vehicle_id=fl['veh'].pk if own else None, trailer_id=fl['trailer'].pk if own else None,
                       driver_id=fl['driver'].pk if own else None, transporter_id=None if own else tr['obj'].pk,
                       hired_truck_id=None if own else truck.pk, distance_km=D(R['km']), fuel_issued_litres=fuel_l,
                       fuel_used_litres=q(fuel_l * D('0.97'), 2), dispatched_at=at(d, 11), stock_issued=True, status=status)
        sid = ship.pk
        self.mk('ShipmentLine', shipment_id=sid, product_id=self.ago.pk, tank_id=tank['obj'].pk if tank else None, compartment='',
                quantity=qty, loaded_quantity=qty, purchase_price=q(prod_usd, 6), selling_price=unit_price,
                unit_cost=unit_kes, cost_total=cost_kes)

        # product cost postings
        if tank:
            # FIFO layer consumption, WAVG value
            need = qty
            for lay in tank['layers']:
                take = min(lay['rem'], need)
                lay['rem'] -= take
                need -= take
                if need <= 0:
                    break
            tank['qty'] -= qty
            tank['val'] -= cost_kes
            tank['m_iss'] += qty
            self.mk('StockMovement', company_id=co.pk, reference=self.ref(co, 'MOV', d), movement_type='ISSUE', movement_date=d,
                    tank_id=tank['obj'].pk, product_id=self.ago.pk, quantity=qty, unit_cost=unit_kes, total_cost=cost_kes,
                    balance_after=tank['qty'], shipment_id=sid, source_type='Shipment', source_id=str(sid), observed_volume=D(0),
                    temperature_c=None, density=None, standardized_volume=D(0), narration=f'Loaded for {sref} to {R["short"]}',
                    created_by_id=self.u['depot'].pk)
            self.ev(co, d, f'Dispatch {sref}: stock in transit', [L('TRANSIT', dr=cost_kes, ship=sid), L('INVENTORY', cr=cost_kes, ship=sid)],
                    'Shipment', sid)
        else:
            self.receipt_stage(P, ship=sid)

        # costs ---------------------------------------------------
        if tank:
            self.expense(co, d, 'LOADING', f'Loading / throughput {sref}', qty * D('0.45'), tax=q(qty * D('0.45') * D('0.16')),
                         method='BANK', payee=f'{tank["dname"]} operator', ship=sid)
        self.expense(co, d, 'INS-TRANSIT', f'Cargo transit insurance {sref}', cost_kes * D('0.0012'), method='CREDIT',
                     supplier=self.sup['PWA']['obj'], ship=sid, plan=self.make_plan(d, q(cost_kes * D('0.0012')), 25, 35))
        ins = self._costs[-1] if self._costs else None
        # pay-plans for credit expenses are executed right after creation (see settle())
        veh_expenses = []
        if own:
            e1 = self.expense(co, d + timedelta(days=1), 'TRIP-FUEL', f'Trip diesel {fl["veh"].registration_number} - {sref}', fuel_cost,
                              method='BANK', payee='Fuel card - Total Energies Mombasa', ship=sid, own='OWNED', vehicle=fl['veh'].pk)
            e2 = self.expense(co, d + timedelta(days=1), 'DRV-ALLOW', f'Driver allowance {sref}', allowance, method='MPESA',
                              payee=fl['driver'].full_name, ship=sid, own='OWNED', vehicle=fl['veh'].pk)
            for e_, typ, lit in ((e1, 'FUEL', fuel_l), (e2, 'ALLOWANCE', D(0))):
                if e_:
                    self.mk('VehicleExpense', company_id=co.pk, vehicle_id=fl['veh'].pk, shipment_id=sid, expense_type=typ,
                            expense_date=e_.expense_date, litres=lit, odometer_km=D(0), amount=e_.net, expense_id=e_.pk)
            fl['km'] += D(R['km'] * 2)
            self.mk('VehicleAssignment', created_by_id=self.u['ops'].pk, company_id=co.pk, vehicle_id=fl['veh'].pk,
                    trailer_id=fl['trailer'].pk, driver_id=fl['driver'].pk, shipment_id=sid, start_at=at(d, 6),
                    end_at=at(deliv, 15) if delivered else None, status='COMPLETED' if delivered else 'ACTIVE')
        else:
            advance = q(hired_total / 2)
            booking = self.mk('TransportBooking', created_by_id=self.u['ops'].pk, company_id=co.pk, reference=self.ref(co, 'TB', d),
                              currency_id='KES', exchange_rate=D(1), rate_date=d, rate_source='IDENTITY', shipment_id=sid,
                              transporter_id=tr['obj'].pk, truck_id=truck.pk, trailer_id=None, driver_name=drvname, product_id=self.ago.pk,
                              quantity=qty, booking_date=d, origin=tank['dname'] if tank else 'Mombasa', destination=R['short'],
                              rate_basis='PER_LITRE', contracted_rate=hired_rate, total_charge=hired_total, advance_paid=advance,
                              expected_delivery=deliv, status='SETTLED' if False else ('INVOICED' if delivered else 'IN_TRANSIT'))
            adv_pay = self.kes_payment(co, d, 'TRANSPORTER', tr['obj'], advance, 'ADVANCE', booking=booking.pk,
                                       narr=f'Advance to {tr["obj"].name}')
            self.hired = dict(tr=tr, booking=booking, total=hired_total, advance=advance, adv_pay=adv_pay, rate=hired_rate)

        # border & clearing (our cost), offloading at delivery
        bf = self.rint(*R['bf'])
        self.expense(co, border, 'BORDER-FEES', f'Border & transit fees {sref}', bf, method='CASH', payee=f'{R["border"].title()} Border Post',
                     ship=sid, own='OWNED' if own else 'HIRED')
        cl = self.rint(*R['cl'])
        self.expense(co, clear, 'CLEARING', f'Clearing & forwarding {sref}', cl, tax=q(cl * D('0.16')), method='CREDIT',
                     supplier=self.sup['BAH']['obj'], ship=sid, plan=self.make_plan(clear, q(cl * D('1.16')), 20, 32))
        off = self.rint(*R['off'])
        self.expense(co, deliv, 'OFFLOAD', f'Offloading & delivery {sref}', off, method='CASH', payee=cust['name'], ship=sid,
                     own='OWNED' if own else 'HIRED')
        self.settle_credit_expenses(co)

        # delivery, invoice, receipts, cost sheet --------------------------------
        inv = None
        if delivered:
            cogs = q(cost_kes * del_qty / qty)
            loss = cost_kes - cogs
            dl = self.mk('ShipmentDelivery', created_by_id=self.u['ops'].pk, company_id=co.pk, reference=self.ref(co, 'DLV', deliv),
                         shipment_id=sid, delivery_date=deliv, delivered_quantity=del_qty, remaining_before=qty, is_final=True,
                         shortage_litres=short_l, shortage_pct=q(short_l / qty * 100, 2), cogs_value=cogs, loss_value=loss,
                         temperature_c=D(rng.randint(24, 31)), density=D('0.84'), received_by=cust['contact'], receiver_contact=cust['phone'],
                         delivery_note_no=f'DN-{rng.randint(1000, 9999)}', notes='Delivered and signed POD.', journal_id=None, status='APPROVED')
            lines = [L('COGS', dr=cogs, ship=sid), L('TRANSIT', cr=cost_kes, ship=sid)]
            if loss > 0:
                lines.insert(1, L('INVENTORY_LOSS', dr=loss, ship=sid))
            self.ev(co, deliv, f'Delivery {dl.reference} on {sref}', lines, 'ShipmentDelivery', dl.pk, link=('ShipmentDelivery', dl.pk, 'journal_id'))

            inv_rate = self.fx(deliv)
            usd_total = q(del_qty * unit_price)
            inv_kes = q(usd_total * inv_rate)
            parts = [usd_total]
            if rng.random() < 0.15:
                first = q(usd_total * D('0.5'))
                parts = [first, usd_total - first]
            plan, pdate = [], deliv + timedelta(days=max(7, cust['days'] + rng.randint(-10, 18)))
            for i, u_ in enumerate(parts):
                if i:
                    pdate += timedelta(days=rng.randint(10, 25))
                if pdate <= end:
                    plan.append((pdate, u_))
            paid_usd = sum(u_ for _, u_ in plan)
            inv = self.mk('SalesInvoice', created_by_id=self.u['accountant'].pk, company_id=co.pk, reference=self.ref(co, 'INV', deliv),
                          currency_id='USD', exchange_rate=inv_rate, rate_date=deliv, rate_source='CBK', subtotal=usd_total,
                          total=usd_total, customer_id=cust['obj'].pk, sales_order_id=so.pk, invoice_date=deliv,
                          due_date=deliv + timedelta(days=cust['days']), amount_paid=paid_usd, amount_credited=D(0),
                          functional_total=inv_kes, journal_id=None,
                          status='PAID' if paid_usd >= usd_total else ('PART_PAID' if paid_usd else 'POSTED'))
            self.mk('SalesInvoiceLine', product_id=self.ago.pk, quantity=del_qty, unit_price=unit_price, tax_code='ZERO',
                    line_total=usd_total, invoice_id=inv.pk, order_line_id=sol.pk, shipment_id=sid)
            self.ev(co, deliv, f'Sales invoice {inv.reference} ({cust["name"]})',
                    [L('AR', dr=inv_kes, usd=usd_total, rate=inv_rate, party=('CUSTOMER', cust['obj'].pk), ship=sid),
                     L('REVENUE', cr=inv_kes, ship=sid, narr='Automotive Gas Oil (Diesel)')],
                    'SalesInvoice', inv.pk, link=('SalesInvoice', inv.pk, 'journal_id'))
            done = D(0)
            for idx, (pd_, u_) in enumerate(plan):
                share = inv_kes - done if idx == len(parts) - 1 else q(inv_kes * u_ / usd_total)
                done += share
                r2 = self.fx(pd_)
                kes_in = q(u_ * r2)
                gain = kes_in - share
                pay = self.payment(co, pd_, 'RECEIPT', 'CUSTOMER', cust['obj'], 'INVOICE', usd=u_, rate=r2, bank_key='USD',
                                   narr=f'Receipt {inv.reference} from {cust["name"]}')
                lines = [L('BANK_USD', dr=kes_in, usd=u_, rate=r2), L('AR', cr=share, usd=u_, rate=inv_rate, party=('CUSTOMER', cust['obj'].pk))]
                lines.append(L('FX_GAIN', cr=gain) if gain > 0 else L('FX_LOSS', dr=-gain))
                self.ev(co, pd_, f'Receipt {pay.reference}', lines, 'Payment', pay.pk, prio=0, link=('Payment', pay.pk, 'journal_id'))
                self.alloc(pay, u_, fx=gain, sales_invoice_id=inv.pk)
            self.stats['revenue_usd'] += usd_total
            self.stats['revenue_kes'] += inv_kes
            self.stats['cogs_kes'] += cogs

            if not own:
                self.hired_invoice(co, deliv, sid, tr, booking)
            # cost sheet
            comp = defaultdict(D)
            for c, n in self._costs:
                comp[c] += n
            direct = sum(comp.values(), D(0))
            if not own:
                direct += hired_total
                comp['TRANSPORT_HIRED'] += hired_total
            total = cost_kes + direct
            gp = inv_kes - total
            self.mk('ShipmentCostSheet', company_id=co.pk, shipment_id=sid, version=1, is_final=True, is_provisional=False,
                    purchase_cost=cost_kes, components={k: str(q(v)) for k, v in comp.items()}, total_direct_expenses=q(direct),
                    total_shipment_cost=q(total), cogs_pool=q(total), additional_expenses=D(0), loaded_litres=qty,
                    delivered_litres=del_qty, shortage_litres=short_l, shortage_value=loss, invoiced_litres=del_qty,
                    revenue=inv_kes, cogs=q(total), gross_profit=q(gp), contribution=q(gp), margin_pct=q(gp / inv_kes * 100, 3),
                    delivered_cost_per_litre=q(total / del_qty, 6), notes='Finalised on close', created_by_id=self.u['accountant'].pk)
            self.stats['gp_kes'] += gp

        # history / stages / compliance / export declaration
        prev = ''
        for st_, sd, hr in steps:
            self.mk('ShipmentStatusHistory', company_id=co.pk, shipment_id=sid, previous_status=prev, new_status=st_, changed_at=at(sd, hr),
                    location=R['dest'] if st_ in ('ARRIVED', 'DELIVERED') else ('Head Office, Mombasa' if st_ in ('DRAFT', 'AWAITING_APPROVAL', 'APPROVED') else ''),
                    updated_by_id=self.u['ops'].pk, comments=f'Status moved to {st_.replace("_", " ").title()}.',
                    confirmation_type='CUSTOMER' if st_ == 'DELIVERED' else 'NONE', confirmed_by=cust['contact'] if st_ == 'DELIVERED' else '')
            prev = st_
        for stg, pd_ in (('LOADING', d), ('DEPARTURE', d + timedelta(days=1)), ('BORDER', border), ('CUSTOMS', clear), ('DELIVERY', deliv)):
            self.mk('ShipmentStage', company_id=co.pk, shipment_id=sid, stage=stg, planned_at=at(pd_, 6),
                    actual_at=at(pd_, 7) if pd_ <= end else None, location=R['dest'] if stg == 'DELIVERY' else R['border'].title() + ' Border Post'
                    if stg in ('BORDER', 'CUSTOMS') else (tank['dname'] if tank else 'Mombasa'))
        for rq in self.reqs:
            ok = clear <= end or rq.applies_to != 'IMPORT'
            self.mk('ShipmentComplianceCheck', company_id=co.pk, shipment_id=sid, requirement_id=rq.pk,
                    status='PROVIDED' if ok else 'PENDING', document_ref=f'{rq.code}-{sref[-5:]}' if ok else '',
                    checked_by_id=self.u['ops'].pk if ok else None, checked_at=at(min(clear, end), 12) if ok else None)
        n_exd = self.seq[(co.code, 'EXD')] + 1
        self.mk('ExportDeclaration', created_by_id=self.u['ops'].pk, company_id=co.pk, reference=self.ref(co, 'EXD', d), shipment_id=sid,
                declaration_number=f'KE-EXP-{d.year}-{n_exd:05d}', customs_reference=f'KRA/C/{d:%y}/{n_exd:05d}',
                commercial_invoice_no=f'CI-{n_exd:05d}', certificate_of_origin_no=f'COO-{n_exd:05d}', transit_document_no=f'TRN-{n_exd:05d}',
                customs_broker=self.sup['BAH']['name'], border_crossing_id=border_pk, export_date=d + timedelta(days=1),
                clearance_date=clear if clear <= end else None, import_document_no=f'IMP-{n_exd:05d}' if clear <= end else '',
                import_clearance_date=clear + timedelta(days=2) if clear + timedelta(days=2) <= end else None,
                status='CLEARED' if clear + timedelta(days=2) <= end else 'SUBMITTED')
        self.stats['trips'] += 1
        self.stats['trips_tank'] += 1 if tank else 0
        self.stats['trips_own'] += 1 if own else 0
        self.hired = None

    def settle_credit_expenses(self, co):
        """Run payment plans for credit expenses created in this trip (supplier services)."""
        for ex in list(self._pending_plans):
            pass

    def hired_invoice(self, co, deliv, sid, tr, booking):
        h = self.hired
        inv_date = deliv + timedelta(days=self.rng.randint(0, 2))
        if inv_date > self.end:
            return
        bal_date = inv_date + timedelta(days=self.rng.randint(7, 30))
        plan = [(co and bal_date, q(h['total'] - h['advance']))] if bal_date <= self.end else []
        paid = h['advance'] + sum(a for _, a in plan)
        ex = self.expense(co, inv_date, 'TRANS-HIRE', f'Hired transport {booking.reference}', h['total'], method='CREDIT',
                          transporter=tr['obj'], ship=sid, own='HIRED', booking=booking.pk, plan=[(inv_date, h['advance'])] + plan)
        ti = self.mk('TransporterInvoice', created_by_id=self.u['accountant'].pk, company_id=co.pk, reference=self.ref(co, 'TINV', inv_date),
                     currency_id='KES', exchange_rate=D(1), rate_date=inv_date, rate_source='IDENTITY', subtotal=h['total'], total=h['total'],
                     transporter_id=tr['obj'].pk, booking_id=booking.pk, invoice_no=f'{tr["obj"].name[:3].upper()}/{inv_date:%y%m}/{self.rng.randint(100, 999)}',
                     invoice_date=inv_date, due_date=inv_date + timedelta(days=30), amount_paid=paid, amount_credited=D(0),
                     functional_total=h['total'], expense_id=ex.pk, status='PAID' if paid >= h['total'] else 'PART_PAID')
        self.alloc(h['adv_pay'], h['advance'], transporter_invoice_id=ti.pk)
        if plan:
            self.kes_payment(co, plan[0][0], 'TRANSPORTER', tr['obj'], plan[0][1], 'INVOICE', alloc=dict(transporter_invoice_id=ti.pk),
                             narr=f'Payment {ti.reference}')
        self.M('TransportBooking').objects.filter(pk=booking.pk).update(status='SETTLED' if paid >= h['total'] else 'INVOICED')
        self.stats['hired_kes'] += h['total']