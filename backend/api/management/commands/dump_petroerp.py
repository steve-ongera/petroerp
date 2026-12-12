"""
Dump the whole PetroERP database into ONE compact JSON file.

Put this file at:   api/management/commands/dump_petroerp.py
and make sure these two EMPTY files exist too:
    api/management/__init__.py
    api/management/commands/__init__.py

Run (PowerShell, from the folder that has manage.py):
    python manage.py dump_petroerp
    python manage.py dump_petroerp --out D:\\BACKUP\\petroerp_dump.json
    python manage.py dump_petroerp --max-rows 300        # keep only the newest 300 rows of each big table
    python manage.py dump_petroerp --redact-personal     # blank IDs, phones, emails, bank numbers
    python manage.py dump_petroerp --include-audit       # also the audit log (large, rarely useful)

Output: ONE file, petroerp_dump_<timestamp>.json, organised so it is easy to read AND small:
  * indented sections (meta, account_mappings, trial_balance, tables), one table per block
  * every table is {"columns": [...], "rows": [...]} with ONE ROW PER LINE (column names written once, not per row)
  * columns that are empty in EVERY row (null / "" / 0 / false / [] / {}) are dropped and listed in "dropped_empty_columns"
  * numbers trimmed, timestamps without microseconds
  * passwords and MFA secrets are never exported; uploaded files are exported as file names only

Top of the file (read first): "meta", "account_mappings", "trial_balance", then "tables".
"""
import json
from collections import defaultdict
from datetime import date, datetime, time
from decimal import Decimal
from pathlib import Path

from django.apps import apps
from django.conf import settings
from django.core.management.base import BaseCommand
from django.db import connection
from django.db.models import Sum
from django.utils import timezone

# never exported
SECRET_FIELDS = {'User': {'password', 'mfa_secret'}}

# tables skipped unless asked for (noise for business analysis)
NOISE_TABLES = {'AuditLog', 'Notification', 'Attachment', 'ApprovalAction', 'Permission'}

# blanked only with --redact-personal
PERSONAL_FIELDS = {
    'User': {'email', 'phone', 'first_name', 'last_name'},
    'Employee': {'national_id', 'tax_number', 'bank_account', 'bank_name'},
    'Driver': {'id_number', 'licence_number', 'phone'},
    'Supplier': {'bank_account', 'bank_swift', 'phone', 'email'},
    'Customer': {'phone', 'email'},
    'Transporter': {'bank_account', 'phone', 'email'},
    'TransporterVehicle': {'driver_licence', 'driver_phone'},
    'BankAccount': {'account_number'},
    'Company': {'phone', 'email'},
}

# keys the services code posts to. A missing one makes that posting fail.
CORE_MAPPING_KEYS = [
    'INVENTORY', 'INVENTORY_IN_TRANSIT', 'GRNI', 'AP', 'AR', 'VAT_INPUT', 'VAT_OUTPUT', 'SALES_REVENUE', 'SALES_RETURNS',
    'COGS', 'PURCHASE_VARIANCE', 'TRANSIT_LOSS', 'STOCK_VARIANCE', 'OPENING_EQUITY', 'RETAINED_EARNINGS',
    'CUSTOMER_ADVANCES', 'SUPPLIER_ADVANCES', 'FX_GAIN', 'FX_LOSS', 'FX_UNREALIZED', 'TRUCK_INTERNAL_INCOME',
    'FIXED_ASSETS', 'ACCUM_DEPRECIATION', 'DEPRECIATION_EXP', 'DISPOSAL_GAIN_LOSS',
    'IC_RECEIVABLE', 'IC_PAYABLE', 'IC_REVENUE', 'IC_PURCHASES',
    'SALARIES_EXP', 'PAYROLL_PAYABLE', 'STATUTORY_PAYABLE',
]


def compact(v):
    """Make a database value JSON friendly and short."""
    if isinstance(v, Decimal):
        if v == 0:
            return '0'
        return format(v.normalize(), 'f')
    if isinstance(v, datetime):
        return v.replace(microsecond=0).isoformat()
    if isinstance(v, (date, time)):
        return v.isoformat()
    if isinstance(v, (str, int, float, bool, list, dict)) or v is None:
        return v
    return str(v)


def is_empty(v):
    return v is None or v is False or v == '' or v == '0' or v == [] or v == {}


def pretty(v, level=0, key=None):
    """Readable JSON: structure indented, every table row and every small record on ONE line."""
    pad = '  ' * level
    one = lambda x: json.dumps(x, ensure_ascii=False)
    if isinstance(v, dict):
        if not v:
            return '{}'
        parts = [f'{pad}  {one(k)}: {pretty(x, level + 1, k)}' for k, x in v.items()]
        return '{\n' + ',\n'.join(parts) + '\n' + pad + '}'
    if isinstance(v, list):
        if not v:
            return '[]'
        if key == 'rows' or all(not isinstance(x, (dict, list)) for x in v):
            if key == 'rows':
                return '[\n' + ',\n'.join(f'{pad}  {one(r)}' for r in v) + '\n' + pad + ']'
            return one(v)
        parts = []
        for x in v:
            if isinstance(x, dict) and all(not isinstance(y, (dict, list)) for y in x.values()):
                parts.append(f'{pad}  {one(x)}')
            elif isinstance(x, list) and all(not isinstance(y, (dict, list)) for y in x):
                parts.append(f'{pad}  {one(x)}')
            else:
                parts.append(f'{pad}  {pretty(x, level + 1)}')
        return '[\n' + ',\n'.join(parts) + '\n' + pad + ']'
    return one(v)


class Command(BaseCommand):
    help = 'Dump every PetroERP table into ONE compact JSON file for analysis.'

    def add_arguments(self, parser):
        parser.add_argument('--out', help='Output file (default: <project>/exports/petroerp_dump_<timestamp>.json)')
        parser.add_argument('--max-rows', type=int, default=0,
                            help='Keep only the newest N rows of each table (0 = all rows)')
        parser.add_argument('--include-audit', action='store_true', help='Also dump the audit log and other noise tables')
        parser.add_argument('--redact-personal', action='store_true', help='Blank personal/bank details')

    # ------------------------------------------------------------------ one table
    def read_table(self, model, redact, max_rows):
        name = model.__name__
        skip = set(SECRET_FIELDS.get(name, ()))
        blank = set(PERSONAL_FIELDS.get(name, ())) if redact else set()
        fields = [f.attname for f in model._meta.concrete_fields if f.name not in skip]
        qs = model._default_manager.all()
        total = qs.count()
        truncated = bool(max_rows and total > max_rows)
        qs = qs.order_by('-pk')[:max_rows] if truncated else qs.order_by('pk')
        rows = []
        for r in qs.values_list(*fields):
            row = [compact(v) for v in r]
            for i, f in enumerate(fields):
                if f in blank and row[i]:
                    row[i] = '[redacted]'
            rows.append(row)
        if truncated:
            rows.reverse()                                    # oldest first again
        # drop columns that are empty everywhere
        keep = [i for i in range(len(fields)) if any(not is_empty(r[i]) for r in rows)] if rows else []
        info = {'columns': [fields[i] for i in keep], 'rows': [[r[i] for i in keep] for r in rows]}
        dropped = [fields[i] for i in range(len(fields)) if i not in keep]
        return info, total, truncated, dropped

    # ------------------------------------------------------------------ account mappings
    def resolved_mappings(self, M):
        Company, Account, AccountMapping, Category = M['Company'], M['Account'], M['AccountMapping'], M['ExpenseCategory']
        accounts = {a.id: a for a in Account.objects.all()}
        categories = list(Category.objects.all())
        out = {}
        for co in Company.objects.order_by('code'):
            rows, have = [], set()
            for m in AccountMapping.objects.filter(company=co).order_by('key'):
                a = accounts.get(m.account_id)
                have.add(m.key)
                rows.append({'key': m.key,
                             'account': f'{a.code} {a.name}' if a else None,
                             'type': a.account_type if a else None, 'subtype': a.subtype if a else None,
                             'group_code': a.group_code if a else None, 'postable': a.is_postable if a else None})
            out[co.code] = {
                'company_id': co.id, 'name': co.name, 'functional_currency': co.functional_currency_id,
                'mappings': rows,
                'missing_core_keys': [k for k in CORE_MAPPING_KEYS if k not in have],
                'expense_categories_without_account': [
                    c.code for c in categories if f'EXP_{c.code}' not in have and f'EXP_{c.group}' not in have],
            }
        return out

    def trial_balance(self, M):
        accounts = {a.id: a for a in M['Account'].objects.select_related('company')}
        out = defaultdict(list)
        qs = M['JournalLine'].objects.values('account_id').annotate(d=Sum('debit'), c=Sum('credit'))
        for r in qs:
            a = accounts.get(r['account_id'])
            if not a:
                continue
            d, c = r['d'] or Decimal(0), r['c'] or Decimal(0)
            out[a.company.code].append([a.code, a.name, a.account_type, a.subtype, compact(d), compact(c), compact(d - c)])
        for rows in out.values():
            rows.sort(key=lambda x: x[0])
        return {'columns': ['code', 'name', 'type', 'subtype', 'debit', 'credit', 'debit_minus_credit'], 'by_company': out}

    # ------------------------------------------------------------------ main
    def handle(self, *args, **opts):
        stamp = timezone.now().strftime('%Y%m%d_%H%M%S')
        out = Path(opts['out']) if opts.get('out') else Path(settings.BASE_DIR) / 'exports' / f'petroerp_dump_{stamp}.json'
        out.parent.mkdir(parents=True, exist_ok=True)

        models = sorted(apps.get_app_config('api').get_models(), key=lambda m: m.__name__)
        M = {m.__name__: m for m in models}

        tables, counts, truncated, dropped, skipped = {}, {}, {}, {}, []
        for model in models:
            name = model.__name__
            if name in NOISE_TABLES and not opts['include_audit']:
                skipped.append(name)
                continue
            info, total, was_cut, drop = self.read_table(model, opts['redact_personal'], opts['max_rows'])
            tables[name] = info
            counts[name] = total
            if was_cut:
                truncated[name] = f"newest {len(info['rows'])} of {total}"
            if drop:
                dropped[name] = drop
            self.stdout.write(f'  {name:<28} {total:>8} rows')

        # which user can open which company
        through = M['User'].companies.through
        user_companies = [[r['user_id'], r['company_id']] for r in through.objects.values('user_id', 'company_id')]

        try:
            from api import services as svc
            chain = svc.verify_audit_chain()
            chain = {'ok': chain['ok'], 'tampered_count': len(chain['tampered_ids'])}
        except Exception as ex:  # noqa: BLE001
            chain = {'error': str(ex)}

        data = {
            'meta': {
                'generated_at': timezone.now().isoformat(timespec='seconds'),
                'database_engine': connection.vendor,
                'format': 'tables[Model] = {columns:[...], rows:[[...]]}; money as strings; FK columns end with _id',
                'redacted_personal_data': bool(opts['redact_personal']),
                'skipped_tables': skipped,
                'truncated_tables': truncated,
                'row_counts': counts,
                'dropped_empty_columns': dropped,
                'audit_chain': chain,
            },
            'account_mappings': self.resolved_mappings(M),
            'trial_balance': self.trial_balance(M),
            'user_companies': {'columns': ['user_id', 'company_id'], 'rows': user_companies},
            'tables': tables,
        }
        with open(out, 'w', encoding='utf-8') as fh:
            fh.write(pretty(data))
            fh.write('\n')

        size = out.stat().st_size
        self.stdout.write(self.style.SUCCESS(f'\nDone: {out}  ({size / 1024 / 1024:.2f} MB)'))
        if size > 1_500_000:
            self.stdout.write(self.style.WARNING(
                'This is large for pasting into a chat. Attach the file instead, or re-run with --max-rows 300 '
                'to keep only the newest rows of each table.'))