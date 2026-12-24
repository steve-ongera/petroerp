/**
 * ReportWorkspace: one page of related reports, shared by Financial Summary, Accounts Payable, Haulier Performance,
 * Trip Performance and Expense Analysis.
 *
 * A page passes { title, subtitle, icon, reports, lookups, storeKey }. This component then gives it:
 *   - a row of tabs, one per report, each with a one-line description;
 *   - only the filters that report understands (period, as-at date, comparison, supplier, haulier, driver ...);
 *   - KPI cards, a chart you can switch between bars, ranked bars, share and trend, plain-language insights;
 *   - the table with search, sorting, paging and totals, plus Excel, PDF and CSV download.
 * Every figure comes from GET /reports/<name>/ in USD. Charts are plain SVG, so nothing new has to be installed.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApp, useAuth } from '../context/AppContext';
import api, { errorMessage } from '../services/api';

/* ------------------------------------------------------------------ what each report is for */

const INFO = {
  'line-summary': ['Business line profitability', 'Export and transit, own fleet and haulage for hire side by side: trips, litres, revenue, cost, profit and margin. The total is the whole fuel trading result.'],
  'line-trend': ['Profit by business line by month', 'Profit of each business line, month by month.'],
  'line-by-product': ['Business line by product', 'Within each business line: litres, revenue and profit for each fuel.'],
  'line-by-customer': ['Business line by customer', 'Within each business line: litres, revenue and profit for each customer.'],
  'line-pl': ['Profit and loss by business line', 'The ledger profit and loss split by business line. Costs with no shipment (rent, salaries) stay in a shared column.'],
  'budget-vs-actual': ['Budget vs actual', 'Each revenue and expense account: what was planned, what happened, and the difference. A plus is good.'],
  'budget-pl': ['Profit and loss budget performance', 'Revenue, cost of sales, expenses and net profit against the plan.'],
  'budget-trend': ['Budget vs actual by month', 'Planned and actual profit month by month, to see where the year drifted.'],
  'budget-forecast': ['Full-year forecast', 'Actual so far plus the budget for the months still to come, against the full-year budget.'],
  'sales-budget-vs-actual': ['Sales budget vs actual (by product)', 'Litres and revenue planned for each product against what was invoiced, with the percentage achieved.'],
  'sales-budget-by-customer': ['Sales budget vs actual (by customer)', 'The same for each customer. A product plan that is not split by customer shows on its own line.'],
  'sales-budget-trend': ['Sales budget vs actual by month', 'Planned and actual litres and revenue month by month, to see where sales fell behind or ran ahead.'],
  'price-vs-market': ['Our prices against the market', 'For each product: the market price, what we paid, what we charged, our margin per litre and how far we sit from the market.'],
  'margin-trend': ['Margin per litre by month', 'Average buying price, selling price and margin per litre, month by month.'],
  'supplier-price-comparison': ['Supplier price comparison', 'The price each supplier quotes for each product, with how far each is above the cheapest.'],
  'sales-quotations': ['Sales quotations', 'Every quotation in the period with its result, the share won, and the value won and still open.'],
  'contract-vs-market': ['Contract prices against the market', 'The price in each active customer contract against the latest market price.'],
  'approvals-pending': ['Approvals waiting', 'Requests waiting for a decision, the oldest first, with their value.'],
  'approvals-turnaround': ['Approval turnaround', 'For each document type: requests, how many were approved or rejected, and how many hours a decision took.'],
  'credit-exceptions': ['Credit exceptions', 'Customers at or over their credit limit, or on hold or blocked, with what they owe and what is overdue.'],
  'contracts-expiring': ['Contracts ending soon', 'Customer, supplier and haulier contracts that end within the chosen number of days, or that ended and are still marked active.'],
  'fleet-compliance': ['Fleet compliance expiry', 'Truck insurance and inspections, vehicle documents and driver licences that have expired or expire within the chosen number of days.'],
  'vehicle-documents': ['Vehicle documents', 'Every document on file for each truck, with its expiry date and whether a file is uploaded.'],
  'maintenance-due': ['Maintenance due', 'The last service of each kind per truck, and when the next one is due or overdue.'],
  'maintenance-history': ['Maintenance history', 'Every service, repair and tyre job in the period, with the workshop, odometer and cost.'],
  'maintenance-cost': ['Maintenance cost per truck', 'Maintenance, repairs and tyres per truck, with the cost per kilometre driven.'],
  'fleet-overview': ['Fleet overview', 'One line per truck: status, papers expiring, current driver, trips and distance.'],
  'advances-outstanding': ['Advances not accounted for', 'Cash advances given to drivers and escorts that are not yet reconciled, with how long they have been out.'],
  'advance-reconciliation': ['Advance reconciliation', 'Advances reconciled in the period: what was paid, spent and returned, and any difference.'],
  'advances-by-recipient': ['Advances by recipient', 'What each driver or escort received, spent, returned and still has to account for.'],
  'advance-spend-by-category': ['Advance spending by category', 'What the advances were spent on, against what was approved.'],
  'export-declarations': ['Export declarations', 'Every customs declaration with its border, dates, days to clear and status.'],
  'border-performance': ['Border crossing performance', 'Declarations, queries, rejections and the average days to clear at each border.'],
  'compliance-status': ['Document compliance status', 'Required export, import and transit documents: how many are provided and how many are still missing.'],
  'sales-credit-notes': ['Sales credit notes', 'Posted credit notes given to customers, with the invoice, litres, value and reason.'],
  'supplier-credit-notes': ['Supplier credit notes', 'Posted credit notes received from suppliers, with net, VAT and reason.'],
  'purchase-returns': ['Purchase returns', 'Fuel returned to suppliers, with the litres, value and reason.'],
  'stock-adjustments': ['Stock adjustments', 'Approved stock gains and losses, such as dip differences and evaporation, with the reason.'],
  'credits-summary': ['Credits, returns and adjustments by month', 'Sales and supplier credit notes, purchase returns and stock gains and losses, month by month.'],
  'intercompany-transactions': ['Intercompany transactions', 'Sales, transfers and settlements between the companies of the group.'],
  'intercompany-balances': ['Intercompany balances', 'What each company still owes another company in the group, and whether the books agree.'],
  'intercompany-by-product': ['Intercompany by product', 'Litres and value moved between group companies, per product.'],
  'depreciation-schedule': ['Depreciation schedule', 'Straight-line depreciation per asset: monthly charge, recorded depreciation, net book value and what is due but not yet posted.'],
  'depreciation-by-month': ['Depreciation by month', 'Depreciation charged each month, split by asset category.'],
  'asset-disposals': ['Asset disposals', 'Assets sold in the period with their net book value, proceeds and gain or loss.'],
  'leave-summary': ['Leave taken', 'Approved leave days per employee by type, and the requests still waiting.'],
  'leave-balance': ['Annual leave balance', 'Annual leave taken, booked ahead and left per employee for the year.'],
  'leave-requests': ['Leave requests', 'Every leave request in the period with its dates, days and status.'],
  'balance-sheet-by-line': ['Balance sheet by business line', 'Assets, liabilities and equity split by business line through the shipment on each entry. Only the total column has to balance.'],
  'mileage-by-driver': ['Mileage by driver', 'Distance, fuel and kilometres per litre of our own trucks, driver by driver.'],
  'mileage-by-customer': ['Mileage by customer', 'Distance and fuel of our own trucks on each customer\'s deliveries.'],
  'trip-time-detail': ['Trip time detail', 'Every trip: dispatched, delivered, days on the road and days after the expected delivery.'],
  'vendor-transactions': ['Transaction list by vendor', 'Every bill, credit note and payment of each supplier and haulier, with a running balance per vendor.'],
  'stock-by-vendor': ['Inventory stock status by vendor', 'For each supplier and product: litres received, returned, sent direct, issued, still in our tanks and still on order.'],
  'missing-cheques': ['Missing cheques', 'Gaps in each bank account\'s cheque numbers, cheques entered but not posted, and numbers used twice.'],
  'sales-by-customer-type': ['Sales by customer type', 'Litres, sales and average price for each type of customer (retail, industrial, government and so on).'],
  'sales-by-item-and-type': ['Sales by item and customer type, by volume', 'Litres of each product sold to each type of customer.'],
  'stock-status': ['Stock status', 'Every tank: litres now, how full it is, its minimum level and its value.'],
  'stock-by-product': ['Stock by product', 'Litres and value held for each product, with the average cost per litre.'],
  'stock-by-depot': ['Stock by depot', 'Litres and value held at each depot.'],
  'low-stock': ['Low stock (reorder list)', 'Tanks at or below their minimum level, and the litres needed to fill them.'],
  'stock-movement-summary': ['Stock movement summary', 'Per product: litres received, issued, transferred and adjusted in the period.'],
  'bank-balances': ['Bank and cash balances', 'What each bank, M-Pesa and cash account holds in the books, and when it was last reconciled.'],
  'cash-movement': ['Cash movement by account', 'Money in and out of each account in the period.'],
  'cash-trend': ['Cash in and out by month', 'Month by month: money received, money paid out, and the running net.'],
  'unmatched-bank': ['Unmatched bank transactions', 'Bank lines not yet matched to a payment, and how long they have waited.'],
  'deposit-detail': ['Deposit detail', 'Every receipt: the date, who paid, the account it went into, the method and the bank or M-Pesa reference.'],
  'payments-detail': ['Payments made (cheque and transfer detail)', 'Every payment out: who was paid, from which account, and the cheque, transfer or M-Pesa number.'],
  'reconciliation-history': ['Reconciliation history', 'Each bank reconciliation: statement balance, book balance, the difference and the lines left unmatched.'],
  'payroll-summary': ['Payroll summary', 'Each payroll run: gross pay, deductions, net pay and total cost to the company.'],
  'employee-earnings': ['Employee earnings', 'What each employee earned in the period: basic, allowances, overtime, deductions and net.'],
  'payroll-liabilities': ['Payroll liabilities', 'PAYE, pension and other amounts withheld or owed by the company, to pay over.'],
  'payroll-trend': ['Payroll by month', 'Gross pay, net pay and employer cost for each month.'],
  'payroll-item-detail': ['Payroll item detail', 'Each payroll item (basic pay, allowances, PAYE, NSSF and so on): payslips, people and the amount, as a share of gross pay.'],
  'payroll-transactions': ['Payroll transaction detail', 'One line per payslip: basic, allowances, overtime, gross, each deduction (PAYE, NSSF and so on) and net pay.'],
  'adjusted-trial-balance': ['Adjusted trial balance', 'Every account as one debit or credit balance in USD. The two totals must match.'],
  'account-listing': ['Account listing', 'The chart of accounts with each balance, and whether it can be posted to.'],
  'journal-listing': ['Journal listing', 'Every journal in the period: date, source, amount and who posted it.'],
  'audit-trail': ['Audit trail', 'Who created, changed or deleted what, and when.'],
  'fixed-asset-listing': ['Fixed asset listing', 'Each asset with its cost, depreciation and net book value.'],
  'income-tax': ['Income tax estimate', 'An estimate of income tax from the profit and loss. Check rates and allowances with your tax adviser.'],
  'income-tax-detail': ['Income tax estimate by month', 'The income tax estimate month by month, with the set-off of loss months.'],
  'vat-summary': ['VAT summary', 'VAT charged on sales against VAT paid on purchases, per entity.'],
  'pl-ifrs18': ['Statement of profit or loss', 'Revenue down to profit for the year in the IFRS 18 order: operating profit, investing, financing and income tax, against the period before.'],
  'pl-classification': ['Where each account is placed', 'Every revenue and expense account with the statement line it lands on and why, so an accountant can check or correct it.'],
  'pl-comparison': ['Profit and loss comparison', 'This period against the one before it, line by line, with the change in USD and in %.'],
  'balance-comparison': ['Balance sheet comparison', 'What we own, owe and are worth now, against the earlier date.'],
  'cash-flow-forecast': ['Cash flow forecast', 'Week by week: cash we expect to collect and pay, from open invoices and bills.'],
  'fx-realized': ['Exchange gain and loss (realised)', 'Gain or loss locked in when foreign-currency invoices were paid.'],
  'fx-unrealized': ['Exchange gain and loss (unrealised)', 'What open foreign-currency invoices would gain or lose at today\'s rate.'],
  'vendor-balances': ['Vendor balances', 'What we owe each supplier and haulier, and how much of it is overdue.'],
  'unpaid-bills': ['Unpaid bills', 'Every bill still open, the most overdue first.'],
  'ap-aging-detail': ['Payables aging detail', 'Each open bill placed in a lateness band: current, 1-30, 31-60, 61-90, 90+ days.'],
  'purchases-by-vendor': ['Purchases by vendor', 'How much we bought from each supplier and haulier in the period.'],
  'purchases-by-product': ['Purchases by product', 'Litres, spend and average cost per litre for each fuel.'],
  'open-purchase-orders': ['Open purchase orders', 'Orders not yet fully received: what is still to come and what it is worth.'],
  'po-vs-actual': ['Purchase orders vs invoiced', 'What we ordered against what the supplier actually billed.'],
  'haulier-performance': ['Haulier scorecard', 'Per haulier: trips, hire, costs we paid for them, what we owe, delivery time and shortages.'],
  'haulier-trips': ['Haulier trips', 'Every hired trip with its hire, deductions, payments and delivery result.'],
  'trip-performance': ['Trip performance', 'Every trip with route, time, shortage and profit.'],
  'trip-trend': ['Trip trend', 'Trips, profit, transit time and shortages month by month.'],
  'driver-performance': ['Driver performance', 'Trips, distance, on-time delivery, shortages and profit per driver.'],
  'mileage-summary': ['Mileage summary', 'Distance and fuel use of each of our own trucks, against the truck\'s fuel norm.'],
  'mileage-detail': ['Mileage detail', 'Every trip of our own trucks: route, distance, fuel and kilometres per litre.'],
  'expense-by-category': ['Expenses by category', 'Where the money goes: fuel, border, repairs and the rest.'],
  'expense-by-payee': ['Expenses by payee', 'Who we paid the most.'],
  'expense-trend': ['Expense trend', 'Spending by group, month by month.'],
  'expense-by-shipment': ['Expenses by shipment', 'What each shipment cost to run, in total and per litre.'],
  'expense-by-vehicle': ['Expenses by vehicle', 'Running cost of each truck, in total and per trip.'],
  'customer-balances': ['Customer balances', 'What each customer owes us, how much is overdue and how much of their credit limit is used.'],
  'open-invoices': ['Open invoices', 'Every sales invoice not fully paid, the most overdue first.'],
  'ar-aging-detail': ['Receivables aging detail', 'Each open invoice in a lateness band: current, 1-30, 31-60, 61-90, 90+ days.'],
  'customer-receipts': ['Customer receipts', 'Money received from customers, by method, and what is not yet applied to an invoice.'],
  'customer-statement': ['Customer statement', 'One customer\'s account: invoices, credits and receipts with a running balance. Choose a customer first.'],
  'sales-by-customer': ['Sales by customer', 'Litres, sales and average price for each customer.'],
  'sales-by-product': ['Sales by product', 'Litres, sales and average price for each fuel.'],
  'sales-by-destination': ['Sales by delivery location', 'Where the fuel we sold was delivered.'],
  'open-sales-orders': ['Open sales orders', 'Orders still being delivered: what is left to deliver and what it is worth.'],
  'unbilled-deliveries': ['Delivered, not invoiced', 'Fuel delivered but not yet billed: money earned and not yet invoiced.'],
  'trial-balance': ['Trial balance', 'Every account balance, debit against credit. The two totals must match.'],
  'general-ledger': ['General ledger', 'Every posting on an account, line by line.'],
  'profit-and-loss': ['Profit and loss', 'Revenue, cost of sales and expenses, down to net profit.'],
  'financial-position': ['Balance sheet', 'What the company owns, owes and is worth on the end date.'],
  'cash-flow': ['Cash flow', 'Where cash came from and where it went.'],
  'equity-changes': ['Changes in equity', 'How the owners\' share moved over the period.'],
  'ar-aging': ['Customers owing us', 'Unpaid sales invoices by how late they are.'],
  'ap-aging': ['Suppliers we owe', 'Unpaid supplier and haulier invoices by how late they are.'],
  'bank-reconciliation': ['Bank reconciliation', 'Bank statement against the books.'],
  vat: ['VAT', 'Tax charged and tax paid, and what is due.'],
  'daily-operations': ['Daily operations', 'One line a day: fuel in, fuel out and trips.'],
  'daily-shipments': ['Daily shipments', 'Shipments loaded, on the road and delivered each day.'],
  'fuel-purchases': ['Fuel purchases', 'Litres bought, from whom and at what price.'],
  'fuel-sales': ['Fuel sales', 'Litres sold, to whom and at what price.'],
  'tank-reconciliation': ['Tank reconciliation', 'Book stock against the dip reading in each tank.'],
  'inventory-movement': ['Stock movement', 'Fuel in, out and transferred, per tank.'],
  'stock-valuation': ['Stock valuation', 'What the fuel in the tanks is worth at cost.'],
  'shipment-costing': ['Shipment costing', 'The full cost sheet of each shipment, litre by litre.'],
  'fuel-variance': ['Fuel variance', 'Loaded against delivered: the shortages and gains.'],
  'owned-fleet': ['Our own fleet', 'Trips and running cost of the trucks we own.'],
  'hired-fleet': ['Hired fleet', 'What hired trucks cost us per transporter.'],
  'vehicle-expenses': ['Vehicle expenses', 'Fuel, repair and other costs per truck.'],
  'trip-costs': ['Trip costs', 'Everything spent on each trip.'],
  'driver-expenses': ['Driver expenses', 'Allowances and costs per driver.'],
  'vehicle-profitability': ['Truck profitability', 'Revenue against operating cost for each truck.'],
  'customer-profitability': ['Customer profitability', 'Which customers make us money, and how much.'],
  'product-profitability': ['Product profitability', 'Margin by fuel type.'],
  'shipment-profitability': ['Shipment profitability', 'Every shipment ranked by profit.'],
  'transporter-profitability': ['Haulier profitability', 'Profit on loads by transporter, with our own fleet as one line.'],
  'country-profitability': ['Country profitability', 'Profit by country of operation.'],
  'entity-profitability': ['Company profitability', 'Profit for each legal entity.'],
  'group-consolidated': ['Group consolidated', 'All companies combined in one reporting currency.'],
};
const prettyName = (n) => n.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
const labelOf = (n) => (INFO[n] ? INFO[n][0] : prettyName(n));
const aboutOf = (n) => (INFO[n] ? INFO[n][1] : '');

/* ------------------------------------------------------------------ how each report is drawn and filtered */
// label: column that names each row; measure: column to chart first; pick: how many measures to chart by default;
// kind: bar | hbar | donut | line; kpis: [summary key, label, format] where format is money | pct | int | text.
const META = {
  'line-summary': { label: 'Business line', measure: 'Profit', kind: 'bar', kpis: [['revenue', 'Revenue', 'money'], ['profit', 'Profit', 'money'], ['margin_pct', 'Margin', 'pct'], ['trips', 'Trips', 'int'], ['litres', 'Litres delivered', 'int']] },
  'line-trend': { label: 'Month', pick: 3, kind: 'line', kpis: [['export_and_transit', 'Export and transit', 'money'], ['own_fleet', 'Own fleet', 'money'], ['haulage_for_hire', 'Haulage for hire', 'money'], ['total', 'Total profit', 'money']] },
  'line-by-product': { label: 'Product', measure: 'Profit', kind: 'hbar', kpis: [['revenue', 'Revenue', 'money'], ['profit', 'Profit', 'money'], ['rows', 'Lines shown', 'int']] },
  'line-by-customer': { label: 'Customer', measure: 'Profit', kind: 'hbar', kpis: [['revenue', 'Revenue', 'money'], ['profit', 'Profit', 'money'], ['rows', 'Lines shown', 'int']] },
  'line-pl': { label: 'Line', pick: 3, kind: 'bar', noNotes: true, kpis: [['revenue', 'Revenue', 'money'], ['net_profit', 'Net profit', 'money'], ['shared_cost', 'Shared costs', 'money']] },
  'budget-vs-actual': { label: 'Account', pick: 2, kind: 'bar', kpis: [['budget_profit', 'Planned profit', 'money'], ['actual_profit', 'Actual profit', 'money'], ['profit_variance', 'Difference', 'money'], ['costs_used_pct', 'Costs used', 'pct'], ['over_budget', 'Accounts over budget', 'int']] },
  'budget-pl': { label: 'Line', pick: 2, kind: 'bar', noNotes: true, kpis: [['budget_profit', 'Planned profit', 'money'], ['actual_profit', 'Actual profit', 'money'], ['profit_variance', 'Difference', 'money'], ['actual_margin_pct', 'Actual margin', 'pct']] },
  'budget-trend': { label: 'Month', pick: 2, kind: 'bar', kpis: [['budget_profit', 'Planned profit', 'money'], ['actual_profit', 'Actual profit', 'money'], ['profit_variance', 'Difference', 'money'], ['months_on_plan', 'Months on plan', 'int']] },
  'budget-forecast': { label: 'Account', pick: 2, kind: 'bar', kpis: [['budget_profit', 'Budgeted profit', 'money'], ['forecast_profit', 'Forecast profit', 'money'], ['profit_variance', 'Difference', 'money'], ['months_left', 'Months left', 'int']] },
  'sales-budget-vs-actual': { label: 'Product', measure: 'Actual revenue', kind: 'bar', noNotes: true, kpis: [['planned_revenue', 'Planned revenue', 'money'], ['actual_revenue', 'Actual revenue', 'money'], ['achievement_pct', 'Achieved', 'pct'], ['planned_litres', 'Planned litres', 'int'], ['actual_litres', 'Actual litres', 'int']] },
  'sales-budget-by-customer': { label: 'Customer', measure: 'Actual revenue', kind: 'hbar', noNotes: true, kpis: [['planned_revenue', 'Planned revenue', 'money'], ['actual_revenue', 'Actual revenue', 'money'], ['achievement_pct', 'Achieved', 'pct']] },
  'sales-budget-trend': { label: 'Month', measure: 'Actual revenue', kind: 'line', noNotes: true, kpis: [['planned_revenue', 'Planned revenue', 'money'], ['actual_revenue', 'Actual revenue', 'money'], ['achievement_pct', 'Achieved', 'pct'], ['months_on_plan', 'Months on plan', 'int']] },
  'price-vs-market': { label: 'Product', measure: 'Margin per L', kind: 'bar', noNotes: true, kpis: [['selling_price', 'Selling price per L', 'money'], ['buying_price', 'Buying price per L', 'money'], ['margin_per_litre', 'Margin per L', 'money'], ['litres_sold', 'Litres sold', 'int']] },
  'margin-trend': { label: 'Month', measure: 'Margin per L', kind: 'line', noNotes: true, kpis: [['average_margin_per_litre', 'Average margin per L', 'money'], ['best_month_margin', 'Best month', 'money'], ['worst_month_margin', 'Worst month', 'money']] },
  'supplier-price-comparison': { label: 'Supplier', measure: 'Latest price per L', kind: 'hbar', noNotes: true, kpis: [['prices', 'Prices', 'int'], ['suppliers', 'Suppliers', 'int'], ['products', 'Products', 'int'], ['dearest_above_cheapest_pct', 'Dearest above cheapest', 'pct']] },
  'sales-quotations': { label: 'Quotation', measure: 'Quoted value', kind: 'hbar', kpis: [['quotations', 'Quotations', 'int'], ['won', 'Won', 'int'], ['win_rate_pct', 'Win rate', 'pct'], ['value_won', 'Value won', 'money'], ['value_open', 'Value open', 'money']] },
  'contract-vs-market': { label: 'Customer', measure: 'Difference per L', kind: 'hbar', noNotes: true, kpis: [['contracts', 'Contracts', 'int'], ['below_market', 'Below market', 'int'], ['above_market', 'Above market', 'int']] },
  'approvals-pending': { label: 'Type', measure: 'Amount', kind: 'hbar', kpis: [['waiting', 'Waiting', 'int'], ['value', 'Value waiting', 'money'], ['oldest_days', 'Oldest (days)', 'int'], ['over_3_days', 'Over 3 days', 'int']] },
  'approvals-turnaround': { label: 'Document type', measure: 'Requests', kind: 'bar', noNotes: true, kpis: [['requests', 'Requests', 'int'], ['approved', 'Approved', 'int'], ['rejected', 'Rejected', 'int'], ['waiting', 'Waiting', 'int'], ['average_hours', 'Average hours', 'int']] },
  'credit-exceptions': { label: 'Customer', measure: 'Limit used %', kind: 'hbar', noNotes: true, kpis: [['customers', 'Customers', 'int'], ['over_limit', 'Over limit', 'int'], ['near_limit', 'Near limit', 'int'], ['over_limit_amount', 'Over by', 'money']] },
  'contracts-expiring': { label: 'Name', measure: 'Days left', kind: 'hbar', noNotes: true, kpis: [['contracts', 'Contracts', 'int'], ['already_ended', 'Already ended', 'int'], ['ending_in_30_days', 'Ending in 30 days', 'int']] },
  'fleet-compliance': { label: 'Truck or driver', measure: 'Days left', kind: 'hbar', noNotes: true, kpis: [['items', 'Items', 'int'], ['expired', 'Expired', 'int'], ['due_in_30_days', 'Due in 30 days', 'int'], ['dates_missing', 'Dates missing', 'int']] },
  'vehicle-documents': { label: 'Truck', measure: 'Days left', kind: 'hbar', noNotes: true, kpis: [['documents', 'Documents', 'int'], ['expired', 'Expired', 'int'], ['no_file', 'No file uploaded', 'int']] },
  'maintenance-due': { label: 'Truck', measure: 'Days left', kind: 'hbar', noNotes: true, kpis: [['due', 'Jobs due', 'int'], ['overdue', 'Overdue', 'int'], ['due_in_30_days', 'Due in 30 days', 'int']] },
  'maintenance-history': { label: 'Truck', measure: 'Cost', kind: 'hbar', kpis: [['jobs', 'Jobs', 'int'], ['cost', 'Cost', 'money']] },
  'maintenance-cost': { label: 'Truck', measure: 'Total', kind: 'hbar', kpis: [['trucks', 'Trucks', 'int'], ['total_cost', 'Total cost', 'money']] },
  'fleet-overview': { label: 'Truck', measure: 'Distance km', kind: 'hbar', noNotes: true, kpis: [['trucks', 'Trucks', 'int'], ['available', 'Available', 'int'], ['on_trip', 'On trip', 'int'], ['in_maintenance', 'In maintenance', 'int'], ['papers_expired', 'Papers expired', 'int']] },
  'advances-outstanding': { label: 'Given to', measure: 'Not accounted for', kind: 'hbar', kpis: [['advances', 'Advances', 'int'], ['paid', 'Paid', 'money'], ['not_accounted_for', 'Not accounted for', 'money'], ['oldest_days', 'Oldest (days)', 'int'], ['over_14_days', 'Over 14 days', 'int']] },
  'advance-reconciliation': { label: 'Given to', measure: 'Paid', kind: 'hbar', noNotes: true, kpis: [['reconciled', 'Reconciled', 'int'], ['paid', 'Paid', 'money'], ['difference', 'Difference', 'money']] },
  'advances-by-recipient': { label: 'Given to', measure: 'Paid', kind: 'hbar', kpis: [['people', 'People', 'int'], ['paid', 'Paid', 'money'], ['still_to_account_for', 'Still to account for', 'money']] },
  'advance-spend-by-category': { label: 'Category', measure: 'Spent', kind: 'donut', kpis: [['categories', 'Categories', 'int'], ['approved', 'Approved', 'money'], ['spent', 'Spent', 'money']] },
  'export-declarations': { label: 'Border', measure: 'Days to clear', kind: 'hbar', noNotes: true, kpis: [['declarations', 'Declarations', 'int'], ['cleared', 'Cleared', 'int'], ['queried', 'Queried', 'int'], ['rejected', 'Rejected', 'int'], ['not_cleared', 'Not cleared', 'int']] },
  'border-performance': { label: 'Border', measure: 'Declarations', kind: 'hbar', kpis: [['borders', 'Borders', 'int'], ['declarations', 'Declarations', 'int'], ['cleared', 'Cleared', 'int'], ['queried', 'Queried', 'int'], ['rejected', 'Rejected', 'int']] },
  'compliance-status': { label: 'Requirement', measure: 'Still pending', kind: 'hbar', noNotes: true, kpis: [['requirements', 'Requirements', 'int'], ['pending', 'Still pending', 'int'], ['complete_pct', 'Complete', 'pct']] },
  'sales-credit-notes': { label: 'Customer', measure: 'Total', kind: 'hbar', kpis: [['credit_notes', 'Credit notes', 'int'], ['value', 'Value', 'money'], ['drafts_not_shown', 'Drafts not shown', 'int']] },
  'supplier-credit-notes': { label: 'Supplier', measure: 'Total', kind: 'hbar', kpis: [['credit_notes', 'Credit notes', 'int'], ['value', 'Value', 'money'], ['drafts_not_shown', 'Drafts not shown', 'int']] },
  'purchase-returns': { label: 'Supplier', measure: 'Value', kind: 'hbar', kpis: [['returns', 'Returns', 'int'], ['litres', 'Litres', 'int'], ['value', 'Value', 'money']] },
  'stock-adjustments': { label: 'Tank', measure: 'Value', kind: 'hbar', noNotes: true, kpis: [['adjustments', 'Adjustments', 'int'], ['litres_gained', 'Litres gained', 'int'], ['litres_lost', 'Litres lost', 'int'], ['net_value', 'Net value', 'money'], ['waiting_for_approval', 'Waiting for approval', 'int']] },
  'credits-summary': { label: 'Month', measure: 'Sales credit notes', kind: 'bar', kpis: [['sales_credit_notes', 'Sales credit notes', 'money'], ['supplier_credit_notes', 'Supplier credit notes', 'money'], ['purchase_returns', 'Purchase returns', 'money'], ['stock_losses', 'Stock losses', 'money']] },
  'intercompany-transactions': { label: 'Buyer', measure: 'Amount', kind: 'hbar', kpis: [['transactions', 'Transactions', 'int'], ['amount', 'Amount', 'money'], ['open', 'Still open', 'money']] },
  'intercompany-balances': { label: 'Owes (buyer)', measure: 'Still owed', kind: 'hbar', kpis: [['pairs', 'Company pairs', 'int'], ['still_owed', 'Still owed', 'money'], ['not_agreeing', 'Books differ', 'int']] },
  'intercompany-by-product': { label: 'Product', measure: 'Value', kind: 'donut', kpis: [['products', 'Products', 'int'], ['litres', 'Litres', 'int'], ['value', 'Value', 'money']] },
  'depreciation-schedule': { label: 'Asset', measure: 'Net book value', kind: 'hbar', kpis: [['assets', 'Assets', 'int'], ['cost', 'Cost', 'money'], ['net_book_value', 'Net book value', 'money'], ['not_yet_recorded', 'Not yet recorded', 'money']] },
  'depreciation-by-month': { label: 'Month', measure: 'Total', kind: 'bar', kpis: [['total', 'Total charged', 'money']] },
  'asset-disposals': { label: 'Asset', measure: 'Gain or loss', kind: 'hbar', kpis: [['assets', 'Assets', 'int'], ['proceeds', 'Proceeds', 'money'], ['gain_or_loss', 'Gain or loss', 'money']] },
  'leave-summary': { label: 'Employee', measure: 'Total days', kind: 'hbar', kpis: [['employees', 'Employees', 'int'], ['days_taken', 'Days taken', 'int'], ['requests_waiting', 'Requests waiting', 'int']] },
  'leave-balance': { label: 'Employee', measure: 'Days left', kind: 'hbar', kpis: [['employees', 'Employees', 'int'], ['days_taken', 'Days taken', 'int'], ['days_booked_ahead', 'Booked ahead', 'int']] },
  'leave-requests': { label: 'Employee', measure: 'Days', kind: 'hbar', noNotes: true, kpis: [['requests', 'Requests', 'int'], ['approved', 'Approved', 'int'], ['waiting', 'Waiting', 'int'], ['rejected', 'Rejected', 'int']] },
  'balance-sheet-by-line': { label: 'Account', pick: 3, kind: 'bar', noNotes: true, kpis: [['assets', 'Total assets', 'money'], ['liabilities', 'Total liabilities', 'money'], ['equity', 'Total equity', 'money']] },
  'mileage-by-driver': { label: 'Driver', measure: 'Distance km', kind: 'hbar', kpis: [['drivers', 'Drivers', 'int'], ['trips', 'Trips', 'int'], ['distance_km', 'Distance km', 'int']] },
  'mileage-by-customer': { label: 'Customer', measure: 'Distance km', kind: 'hbar', kpis: [['customers', 'Customers', 'int'], ['trips', 'Trips', 'int'], ['distance_km', 'Distance km', 'int']] },
  'trip-time-detail': { label: 'Shipment', measure: 'Days on the road', kind: 'hbar', noNotes: true, kpis: [['trips', 'Dispatched trips', 'int'], ['measured', 'Delivered', 'int'], ['average_days', 'Average days on the road', 'days'], ['late_trips', 'Late trips', 'int']] },
  'vendor-transactions': { label: 'Vendor', measure: 'Bills', kind: 'hbar', noNotes: true, noChart: true, kpis: [['billed', 'Billed', 'money'], ['paid', 'Paid and credited', 'money'], ['owed', 'Owed at the end', 'money'], ['vendors', 'Vendors', 'int']] },
  'stock-by-vendor': { label: 'Vendor', measure: 'Received L', kind: 'hbar', kpis: [['received', 'Litres received', 'int'], ['in_stock', 'Still in stock', 'int'], ['stock_value', 'Stock value', 'money'], ['on_order', 'On order', 'int']] },
  'missing-cheques': { label: 'Bank account', measure: 'Amount', kind: 'hbar', noNotes: true, noChart: true, kpis: [['missing_numbers', 'Missing numbers', 'int'], ['used_twice', 'Used twice', 'int'], ['not_posted', 'Not posted', 'int'], ['accounts_checked', 'Accounts checked', 'int']] },
  'sales-by-customer-type': { label: 'Customer type', measure: 'Sales (before tax)', kind: 'donut', kpis: [['sales', 'Sales', 'money'], ['litres', 'Litres sold', 'int'], ['types', 'Types with sales', 'int'], ['customers_without_type', 'Customers with no type', 'int']] },
  'sales-by-item-and-type': { label: 'Product', pick: 3, kind: 'bar', kpis: [['litres', 'Litres sold', 'int'], ['products', 'Products', 'int'], ['largest_type_litres', 'Largest type (litres)', 'int'], ['not_set_litres', 'Litres with no type', 'int']] },
  'stock-status': { label: 'Tank', measure: 'Litres', kind: 'hbar', kpis: [['litres', 'Litres held', 'int'], ['value', 'Stock value', 'money'], ['tanks', 'Tanks', 'int'], ['below_minimum', 'Below minimum', 'int']] },
  'stock-by-product': { label: 'Product', measure: 'Value', kind: 'donut', kpis: [['litres', 'Litres held', 'int'], ['value', 'Stock value', 'money'], ['groups', 'Products', 'int']] },
  'stock-by-depot': { label: 'Depot', measure: 'Value', kind: 'donut', kpis: [['litres', 'Litres held', 'int'], ['value', 'Stock value', 'money'], ['groups', 'Depots', 'int']] },
  'low-stock': { label: 'Tank', measure: 'To fill the tank', kind: 'hbar', kpis: [['tanks', 'Tanks to refill', 'int'], ['to_fill', 'Litres to fill', 'int'], ['empty', 'Empty', 'int']] },
  'stock-movement-summary': { label: 'Product', measure: 'Net change (L)', kind: 'bar', kpis: [['received', 'Litres received', 'int'], ['issued', 'Litres issued', 'int'], ['net', 'Net change (L)', 'int'], ['received_value', 'Value received', 'money'], ['issued_value', 'Value issued', 'money']] },
  'bank-balances': { label: 'Account', measure: 'Balance (books)', kind: 'hbar', kpis: [['total', 'Total cash and bank', 'money'], ['accounts', 'Accounts', 'int'], ['never_reconciled', 'Never reconciled', 'int']] },
  'cash-movement': { label: 'Account', pick: 2, kind: 'bar', kpis: [['money_in', 'Money in', 'money'], ['money_out', 'Money out', 'money'], ['net', 'Net', 'money'], ['receipts', 'Receipts', 'int'], ['payments', 'Payments', 'int']] },
  'cash-trend': { label: 'Month', measure: 'Net', kind: 'line', kpis: [['money_in', 'Money in', 'money'], ['money_out', 'Money out', 'money'], ['net', 'Net', 'money']] },
  'unmatched-bank': { label: 'Reference', measure: 'Money in', kind: 'hbar', kpis: [['count', 'Unmatched lines', 'int'], ['money_in', 'Money in', 'money'], ['money_out', 'Money out', 'money'], ['oldest_days', 'Oldest (days)', 'int']] },
  'deposit-detail': { label: 'Received from', measure: 'Amount', kind: 'hbar', kpis: [['total', 'Total received', 'money'], ['receipts', 'Receipts', 'int']] },
  'payments-detail': { label: 'Paid to', measure: 'Amount', kind: 'hbar', kpis: [['total', 'Total paid out', 'money'], ['payments', 'Payments', 'int']] },
  'reconciliation-history': { label: 'Account', measure: 'Statement balance', kind: 'bar', noNotes: true, kpis: [['reconciliations', 'Reconciliations', 'int'], ['open', 'Still open', 'int'], ['with_difference', 'With a difference', 'int']] },
  'payroll-summary': { label: 'Payroll run', measure: 'Gross pay', kind: 'bar', kpis: [['gross', 'Gross pay', 'money'], ['net', 'Net pay', 'money'], ['employer', 'Employer cost', 'money'], ['total_cost', 'Total cost', 'money'], ['runs', 'Runs', 'int']] },
  'employee-earnings': { label: 'Employee', measure: 'Gross', kind: 'hbar', kpis: [['gross', 'Gross pay', 'money'], ['net', 'Net pay', 'money'], ['employees', 'Employees', 'int'], ['average_gross', 'Average gross', 'money']] },
  'payroll-liabilities': { label: 'Item', measure: 'Total to pay over', kind: 'donut', kpis: [['withheld', 'Withheld from employees', 'money'], ['employer', 'Paid by employer', 'money'], ['total', 'Total to pay over', 'money']] },
  'payroll-trend': { label: 'Month', measure: 'Total cost', kind: 'line', kpis: [['total_cost', 'Total cost', 'money'], ['months', 'Months', 'int']] },
  'payroll-item-detail': { label: 'Payroll item', measure: 'Amount', kind: 'hbar', kpis: [['earnings', 'Earnings', 'money'], ['deductions', 'Deductions', 'money'], ['items', 'Payroll items', 'int']] },
  'payroll-transactions': { label: 'Employee', measure: 'Net pay', kind: 'hbar', kpis: [['payslips', 'Payslips', 'int'], ['gross', 'Gross pay', 'money'], ['net', 'Net pay', 'money']] },
  'adjusted-trial-balance': { label: 'Account', measure: 'Debit', kind: 'hbar', kpis: [['debit', 'Total debit', 'money'], ['credit', 'Total credit', 'money'], ['difference', 'Difference', 'money'], ['accounts', 'Accounts', 'int']] },
  'account-listing': { label: 'Account', measure: 'Balance', kind: 'hbar', kpis: [['accounts', 'Accounts', 'int'], ['with_balance', 'With a balance', 'int'], ['inactive', 'Inactive', 'int']] },
  'journal-listing': { label: 'Journal', measure: 'Amount', kind: 'bar', kpis: [['journals', 'Journals', 'int'], ['total', 'Total value', 'money'], ['reversed', 'Reversed', 'int']] },
  'audit-trail': { label: 'Record', kind: 'bar', kpis: [['events', 'Events', 'int'], ['users', 'Users', 'int'], ['deletes', 'Deletions', 'int']] },
  'fixed-asset-listing': { label: 'Name', measure: 'Net book value', kind: 'hbar', kpis: [['cost', 'Cost', 'money'], ['depreciation', 'Depreciation', 'money'], ['net_book_value', 'Net book value', 'money'], ['active', 'Active assets', 'int']] },
  'income-tax': { label: 'Line', measure: 'Amount', kind: 'bar', noNotes: true, kpis: [['profit_before_tax', 'Profit before tax', 'money'], ['estimated_tax', 'Estimated tax', 'money'], ['profit_after_tax', 'Profit after tax', 'money'], ['effective_pct', 'Effective rate', 'pct']] },
  'income-tax-detail': { label: 'Month', measure: 'Profit before tax', kind: 'line', noNotes: true, kpis: [['profit_before_tax', 'Profit before tax', 'money'], ['estimated_tax', 'Estimated tax', 'money'], ['profit_after_tax', 'Profit after tax', 'money']] },
  'vat-summary': { label: 'Entity', pick: 2, kind: 'bar', kpis: [['output', 'VAT charged', 'money'], ['input', 'VAT paid', 'money'], ['net', 'Net VAT', 'money']] },
  'pl-ifrs18': { label: 'Account', pick: 2, kind: 'bar', kpis: [['revenue', 'Revenue', 'money'], ['gross_profit', 'Gross profit', 'money'], ['operating_profit', 'Operating profit', 'money'], ['profit_for_year', 'Profit for the year', 'money'], ['margin_pct', 'Net margin', 'pct']] },
  'pl-classification': { label: 'Account', measure: 'Amount in the period', kind: 'hbar', noNotes: true, noChart: true, kpis: [['accounts', 'Accounts', 'int'], ['tagged', 'Tagged by you', 'int'], ['by_name', 'Placed by name', 'int'], ['by_default', 'Left in operating', 'int'], ['to_check', 'To check', 'int']] },
  'pl-comparison': { label: 'Account', pick: 2, kind: 'bar', kpis: [['revenue', 'Revenue', 'money'], ['gross_profit', 'Gross profit', 'money'], ['net_profit', 'Net profit', 'money'], ['margin_pct', 'Net margin', 'pct']] },
  'balance-comparison': { label: 'Account', pick: 2, kind: 'bar', kpis: [['assets', 'Assets', 'money'], ['liabilities', 'Liabilities', 'money'], ['equity', 'Equity', 'money']] },
  'cash-flow-forecast': { label: 'Period', measure: 'Closing cash', pick: 2, kind: 'bar', kpis: [['opening_cash', 'Cash now', 'money'], ['expected_collections', 'To collect', 'money'], ['expected_payments', 'To pay', 'money'], ['projected_cash', 'Projected cash', 'money'], ['lowest_cash', 'Lowest point', 'money']] },
  'fx-realized': { label: 'Party', measure: 'Gain / (loss)', kpis: [['gains', 'Gains', 'money'], ['losses', 'Losses', 'money'], ['net', 'Net', 'money']] },
  'fx-unrealized': { label: 'Document', measure: 'Gain / (loss)', kpis: [['net', 'Net unrealised', 'money'], ['count', 'Open foreign documents', 'int']] },
  'entity-profitability': {},
  'vendor-balances': { label: 'Vendor', measure: 'Outstanding', kind: 'hbar', kpis: [['outstanding', 'Total we owe', 'money'], ['overdue', 'Overdue', 'money'], ['overdue_pct', 'Overdue share', 'pct'], ['vendors', 'Vendors owed', 'int']] },
  'unpaid-bills': { label: 'Vendor', measure: 'Outstanding', kind: 'hbar', kpis: [['outstanding', 'Total unpaid', 'money'], ['overdue', 'Overdue', 'money'], ['bills', 'Open bills', 'int']] },
  'ap-aging-detail': { label: 'Vendor', measure: 'Total', kind: 'hbar', kpis: [['total', 'Total unpaid', 'money'], ['current', 'Not yet due', 'money'], ['over_30', 'Over 30 days', 'money'], ['over_90', 'Over 90 days', 'money']] },
  'purchases-by-vendor': { label: 'Vendor', measure: 'Total billed', kind: 'donut', kpis: [['total', 'Total billed', 'money'], ['vendors', 'Vendors', 'int'], ['bills', 'Bills', 'int']] },
  'purchases-by-product': { label: 'Product', measure: 'Spend', kind: 'donut', kpis: [['spend', 'Total spend', 'money'], ['litres', 'Litres bought', 'int']] },
  'open-purchase-orders': { label: 'PO', measure: 'Open value', kind: 'hbar', kpis: [['orders', 'Open orders', 'int'], ['open_value', 'Still to receive (value)', 'money'], ['open_litres', 'Still to receive (litres)', 'int']] },
  'po-vs-actual': { label: 'PO', pick: 2, measure: 'PO value', kind: 'bar', kpis: [['po_value', 'PO value', 'money'], ['invoiced', 'Invoiced', 'money'], ['variance', 'Variance (billed orders)', 'money'], ['orders', 'Orders', 'int']] },
  'haulier-performance': { label: 'Haulier', measure: 'Hire charged', kind: 'hbar', kpis: [['hauliers', 'Hauliers', 'int'], ['trips', 'Trips', 'int'], ['hire', 'Hire charged', 'money'], ['net_hire', 'Net hire', 'money'], ['owed', 'Still owed', 'money']] },
  'haulier-trips': { label: 'Booking', measure: 'Net hire', kind: 'hbar', kpis: [['trips', 'Trips', 'int'], ['hire', 'Hire', 'money'], ['net_hire', 'Net hire', 'money'], ['owed', 'Still owed', 'money']] },
  'trip-performance': { label: 'Shipment', measure: 'Profit', kind: 'hbar', kpis: [['trips', 'Trips', 'int'], ['revenue', 'Revenue', 'money'], ['profit', 'Profit', 'money'], ['margin_pct', 'Margin', 'pct'], ['shortage_pct', 'Shortage', 'pct']] },
  'trip-trend': { label: 'Month', measure: 'Profit', kind: 'line', kpis: [['trips', 'Trips', 'int'], ['revenue', 'Revenue', 'money'], ['profit', 'Profit', 'money']] },
  'driver-performance': { label: 'Driver', measure: 'Profit', kind: 'hbar', kpis: [['drivers', 'Drivers', 'int'], ['trips', 'Trips', 'int']] },
  'mileage-summary': { label: 'Truck', measure: 'Distance km', kind: 'hbar', kpis: [['trucks', 'Trucks', 'int'], ['trips', 'Trips', 'int'], ['distance_km', 'Distance km', 'int']] },
  'mileage-detail': { label: 'Shipment', measure: 'Distance km', kind: 'hbar', kpis: [['trips', 'Trips', 'int'], ['distance_km', 'Distance km', 'int']] },
  'expense-by-category': { label: 'Category', measure: 'Amount', kind: 'donut', kpis: [['total', 'Total expenses', 'money'], ['count', 'Expenses', 'int'], ['categories', 'Categories', 'int']] },
  'expense-by-payee': { label: 'Payee', measure: 'Amount', kind: 'hbar', kpis: [['total', 'Total paid', 'money'], ['payees', 'Payees', 'int']] },
  'expense-trend': { label: 'Month', measure: 'Total', kind: 'line', kpis: [['total', 'Total expenses', 'money'], ['months', 'Months', 'int']] },
  'expense-by-shipment': { label: 'Shipment', measure: 'Amount', kind: 'hbar', kpis: [['total', 'Total expenses', 'money'], ['shipments', 'Shipments', 'int']] },
  'expense-by-vehicle': { label: 'Vehicle', measure: 'Amount', kind: 'hbar', kpis: [['total', 'Total expenses', 'money'], ['vehicles', 'Vehicles', 'int']] },
  'customer-balances': { label: 'Customer', measure: 'Outstanding', kind: 'hbar', kpis: [['outstanding', 'Total owed to us', 'money'], ['overdue', 'Overdue', 'money'], ['overdue_pct', 'Overdue share', 'pct'], ['customers', 'Customers owing', 'int'], ['over_limit', 'Over credit limit', 'int']] },
  'open-invoices': { label: 'Customer', measure: 'Outstanding', kind: 'hbar', kpis: [['outstanding', 'Total unpaid', 'money'], ['overdue', 'Overdue', 'money'], ['invoices', 'Open invoices', 'int']] },
  'ar-aging-detail': { label: 'Customer', measure: 'Total', kind: 'hbar', kpis: [['total', 'Total unpaid', 'money'], ['current', 'Not yet due', 'money'], ['over_30', 'Over 30 days', 'money'], ['over_90', 'Over 90 days', 'money']] },
  'customer-receipts': { label: 'Customer', measure: 'Amount', kind: 'hbar', kpis: [['received', 'Received', 'money'], ['count', 'Receipts', 'int'], ['mpesa', 'By M-Pesa', 'money'], ['bank', 'By bank', 'money'], ['unapplied', 'Not yet applied', 'money']] },
  'customer-statement': { label: 'Reference', measure: 'Balance', kind: 'line', kpis: [['opening', 'Opening balance', 'money'], ['invoiced', 'Invoiced', 'money'], ['received', 'Paid and credited', 'money'], ['closing', 'Closing balance', 'money']] },
  'sales-by-customer': { label: 'Customer', measure: 'Sales (before tax)', kind: 'donut', kpis: [['sales', 'Sales', 'money'], ['litres', 'Litres sold', 'int'], ['customers', 'Customers', 'int'], ['invoices', 'Invoices', 'int']] },
  'sales-by-product': { label: 'Product', measure: 'Sales (before tax)', kind: 'donut', kpis: [['sales', 'Sales', 'money'], ['litres', 'Litres sold', 'int']] },
  'sales-by-destination': { label: 'Delivered to', measure: 'Sales (before tax)', kind: 'hbar', kpis: [['sales', 'Sales', 'money'], ['locations', 'Locations', 'int']] },
  'open-sales-orders': { label: 'Order', measure: 'Value still to deliver', kind: 'hbar', kpis: [['orders', 'Open orders', 'int'], ['open_value', 'Value still to deliver', 'money'], ['open_litres', 'Litres still to deliver', 'int']] },
  'unbilled-deliveries': { label: 'Sales order', measure: 'Value to invoice', kind: 'hbar', kpis: [['value', 'Not yet invoiced', 'money'], ['litres', 'Litres', 'int'], ['orders', 'Orders', 'int']] },
};
const TRIP_FILTERS = ['period', 'customer', 'product', 'transporter', 'driver', 'vehicle', 'shipment'];
/** Reports that cannot run until one filter is chosen: [filter, what to choose]. */
const NEEDS = { 'customer-statement': ['customer', 'a customer'] };

const REPORT_FILTERS = {
  'line-summary': ['period', 'customer', 'product'], 'line-trend': ['period', 'customer', 'product'],
  'line-by-product': ['period', 'customer', 'product'], 'line-by-customer': ['period', 'customer', 'product'], 'line-pl': ['period'],
  'budget-vs-actual': ['period'], 'budget-pl': ['period'], 'budget-trend': ['period'], 'budget-forecast': ['asof'],
  'sales-budget-vs-actual': ['period', 'customer', 'product'], 'sales-budget-by-customer': ['period', 'customer', 'product'], 'sales-budget-trend': ['period', 'customer', 'product'],
  'price-vs-market': ['period', 'product'], 'margin-trend': ['period', 'product'], 'supplier-price-comparison': ['period', 'product', 'supplier'],
  'sales-quotations': ['period', 'customer', 'product'], 'contract-vs-market': ['asof', 'customer', 'product'],
  'approvals-pending': ['asof'], 'approvals-turnaround': ['period'], 'credit-exceptions': ['asof'], 'contracts-expiring': ['asof', 'days'],
  'fleet-compliance': ['asof', 'days'],
  'vehicle-documents': ['asof', 'days'],
  'maintenance-due': ['asof', 'days'],
  'maintenance-history': ['period'],
  'maintenance-cost': ['period'],
  'fleet-overview': ['period'],
  'advances-outstanding': ['asof'],
  'advance-reconciliation': ['period'],
  'advances-by-recipient': ['period'],
  'advance-spend-by-category': ['period'],
  'export-declarations': ['period'],
  'border-performance': ['period'],
  'compliance-status': ['period'],
  'sales-credit-notes': ['period'],
  'supplier-credit-notes': ['period'],
  'purchase-returns': ['period'],
  'stock-adjustments': ['period'],
  'credits-summary': ['period'],
  'intercompany-transactions': ['period'],
  'intercompany-balances': ['asof'],
  'intercompany-by-product': ['period'],
  'depreciation-schedule': ['asof'],
  'depreciation-by-month': ['period'],
  'asset-disposals': ['period'],
  'leave-summary': ['period'],
  'leave-balance': ['asof'],
  'leave-requests': ['period'],
  'balance-sheet-by-line': ['asof'], 'mileage-by-driver': TRIP_FILTERS, 'mileage-by-customer': TRIP_FILTERS, 'trip-time-detail': TRIP_FILTERS,
  'vendor-transactions': ['period', 'supplier', 'transporter'], 'stock-by-vendor': ['period', 'supplier', 'product'], 'missing-cheques': ['period'],
  'sales-by-customer-type': ['period', 'customer', 'product'], 'sales-by-item-and-type': ['period', 'customer', 'product'],
  'stock-status': ['asof', 'product'], 'stock-by-product': ['asof', 'product'], 'stock-by-depot': ['asof', 'product'], 'low-stock': ['asof', 'product'],
  'stock-movement-summary': ['period', 'product'], 'stock-valuation': ['product'], 'inventory-movement': ['period', 'product'], 'tank-reconciliation': ['period'],
  'fuel-variance': ['period', 'product'],
  'bank-balances': ['asof'], 'cash-movement': ['period'], 'cash-trend': ['period'], 'unmatched-bank': ['asof'],
  'payroll-summary': ['period'], 'employee-earnings': ['period'], 'payroll-liabilities': ['period'], 'payroll-trend': ['period'],
  'payroll-item-detail': ['period'], 'payroll-transactions': ['period'], 'deposit-detail': ['period'], 'payments-detail': ['period'],
  'reconciliation-history': ['period'], 'income-tax-detail': ['period', 'taxrate'],
  'adjusted-trial-balance': ['asof'], 'account-listing': ['asof'], 'journal-listing': ['period'],
  'audit-trail': ['period', 'model', 'action'], 'fixed-asset-listing': ['asof'], 'income-tax': ['period', 'taxrate'], 'vat-summary': ['period'],
  'trial-balance': ['period'], 'bank-reconciliation': ['asof'], vat: ['period'],
  'pl-ifrs18': ['period', 'compare'], 'pl-classification': ['period'], 'pl-comparison': ['period', 'compare'], 'balance-comparison': ['period', 'compare'], 'cash-flow-forecast': ['days'],
  'fx-realized': ['period'], 'fx-unrealized': ['asof'], 'entity-profitability': ['period', 'country'],
  'vendor-balances': ['asof', 'supplier', 'transporter'], 'unpaid-bills': ['asof', 'supplier', 'transporter'],
  'ap-aging-detail': ['asof', 'supplier', 'transporter'],
  'purchases-by-vendor': ['period', 'supplier', 'transporter'], 'purchases-by-product': ['period', 'product', 'supplier'],
  'open-purchase-orders': ['asof', 'supplier', 'product'], 'po-vs-actual': ['period', 'supplier', 'product'],
  'haulier-performance': ['period', 'transporter', 'customer', 'product'], 'haulier-trips': ['period', 'transporter', 'shipment'],
  'trip-performance': TRIP_FILTERS, 'trip-trend': TRIP_FILTERS, 'driver-performance': TRIP_FILTERS,
  'mileage-summary': TRIP_FILTERS, 'mileage-detail': TRIP_FILTERS,
  'expense-by-category': ['period', 'category', 'product', 'shipment', 'vehicle'], 'expense-by-payee': ['period', 'category', 'product', 'shipment', 'vehicle'],
  'expense-trend': ['period', 'category', 'product', 'shipment', 'vehicle'], 'expense-by-shipment': ['period', 'category', 'product', 'vehicle'],
  'expense-by-vehicle': ['period', 'category', 'product'],
  'customer-balances': ['asof', 'customer'], 'open-invoices': ['asof', 'customer'], 'ar-aging-detail': ['asof', 'customer'],
  'customer-receipts': ['period', 'customer'], 'customer-statement': ['period', 'customer'],
  'sales-by-customer': ['period', 'customer', 'product'], 'sales-by-product': ['period', 'customer', 'product'],
  'sales-by-destination': ['period', 'customer', 'product'], 'open-sales-orders': ['asof', 'customer', 'product'],
  'unbilled-deliveries': ['asof', 'customer', 'product'],
};
const DEFAULT_FILTERS = ['period', 'country', 'product', 'customer', 'shipment'];
// lookup filters: key -> [label, "all" text, api resource, how to name an option]
const LOOKUP = {
  product: ['Product', 'All products', 'products', (x) => x.name],
  customer: ['Customer', 'All customers', 'customers', (x) => x.name],
  shipment: ['Shipment', 'All shipments', 'shipments', (x) => x.reference],
  supplier: ['Supplier', 'All suppliers', 'suppliers', (x) => x.name],
  transporter: ['Haulier', 'All hauliers', 'transporters', (x) => x.name],
  driver: ['Driver', 'All drivers', 'drivers', (x) => x.full_name || x.name],
  vehicle: ['Vehicle', 'All vehicles', 'vehicles', (x) => x.registration_number || x.name],
  category: ['Expense category', 'All categories', 'expenseCategories', (x) => x.name],
};
const SELECTS = {
  compare: ['Compare with', [['previous', 'The period just before'], ['year', 'Same period last year']]],
  action: ['Action', [['', 'Any action'], ['CREATE', 'Created'], ['UPDATE', 'Changed'], ['DELETE', 'Deleted'], ['POST', 'Posted'], ['REVERSE', 'Reversed']]],
  days: ['Look ahead', [['30', '30 days'], ['60', '60 days'], ['90', '90 days'], ['180', '6 months']]],
};
const REPORT_ICON = {
  'line-summary': 'bi-diagram-3', 'line-trend': 'bi-graph-up', 'line-by-product': 'bi-droplet-half', 'line-by-customer': 'bi-people', 'line-pl': 'bi-clipboard-data',
  'budget-vs-actual': 'bi-bullseye', 'budget-pl': 'bi-clipboard-data', 'budget-trend': 'bi-graph-up', 'budget-forecast': 'bi-binoculars',
  'stock-status': 'bi-fuel-pump', 'stock-by-product': 'bi-droplet-half', 'stock-by-depot': 'bi-houses', 'low-stock': 'bi-exclamation-triangle',
  'stock-movement-summary': 'bi-arrow-left-right', 'bank-balances': 'bi-bank2', 'cash-movement': 'bi-cash-stack', 'cash-trend': 'bi-graph-up',
  'unmatched-bank': 'bi-question-circle', 'payroll-summary': 'bi-wallet2', 'employee-earnings': 'bi-person-vcard', 'payroll-liabilities': 'bi-piggy-bank',
  'payroll-trend': 'bi-bar-chart-line',
  'sales-budget-vs-actual': 'bi-bullseye', 'sales-budget-by-customer': 'bi-people', 'sales-budget-trend': 'bi-graph-up-arrow',
  'price-vs-market': 'bi-tags', 'margin-trend': 'bi-graph-up', 'supplier-price-comparison': 'bi-shop', 'sales-quotations': 'bi-file-earmark-text',
  'contract-vs-market': 'bi-file-earmark-check', 'approvals-pending': 'bi-hourglass-split', 'approvals-turnaround': 'bi-stopwatch',
  'credit-exceptions': 'bi-exclamation-triangle', 'contracts-expiring': 'bi-calendar-x',
  'fleet-compliance': 'bi-shield-exclamation',
  'vehicle-documents': 'bi-file-earmark-text',
  'maintenance-due': 'bi-tools',
  'maintenance-history': 'bi-clock-history',
  'maintenance-cost': 'bi-wrench-adjustable',
  'fleet-overview': 'bi-truck',
  'advances-outstanding': 'bi-hourglass-split',
  'advance-reconciliation': 'bi-check2-square',
  'advances-by-recipient': 'bi-person-lines-fill',
  'advance-spend-by-category': 'bi-pie-chart',
  'export-declarations': 'bi-file-earmark-check',
  'border-performance': 'bi-signpost-2',
  'compliance-status': 'bi-patch-check',
  'sales-credit-notes': 'bi-receipt-cutoff',
  'supplier-credit-notes': 'bi-receipt',
  'purchase-returns': 'bi-arrow-return-left',
  'stock-adjustments': 'bi-sliders',
  'credits-summary': 'bi-bar-chart',
  'intercompany-transactions': 'bi-arrow-left-right',
  'intercompany-balances': 'bi-diagram-2',
  'intercompany-by-product': 'bi-droplet-half',
  'depreciation-schedule': 'bi-graph-down',
  'depreciation-by-month': 'bi-calendar3',
  'asset-disposals': 'bi-box-arrow-right',
  'leave-summary': 'bi-calendar-check',
  'leave-balance': 'bi-calendar2-heart',
  'leave-requests': 'bi-calendar-event',
  'balance-sheet-by-line': 'bi-columns-gap', 'mileage-by-driver': 'bi-person-badge', 'mileage-by-customer': 'bi-people', 'trip-time-detail': 'bi-stopwatch',
  'vendor-transactions': 'bi-journal-text', 'stock-by-vendor': 'bi-truck', 'missing-cheques': 'bi-exclamation-diamond',
  'sales-by-customer-type': 'bi-tags', 'sales-by-item-and-type': 'bi-grid-3x3-gap',
  'payroll-item-detail': 'bi-list-check', 'payroll-transactions': 'bi-journal-text', 'deposit-detail': 'bi-box-arrow-in-down', 'payments-detail': 'bi-box-arrow-up',
  'reconciliation-history': 'bi-clock-history', 'income-tax-detail': 'bi-calendar3', 'mileage-summary': 'bi-speedometer2', 'mileage-detail': 'bi-signpost-split',
  'adjusted-trial-balance': 'bi-list-columns-reverse', 'account-listing': 'bi-list-ol', 'journal-listing': 'bi-journal-text', 'audit-trail': 'bi-shield-check',
  'fixed-asset-listing': 'bi-building-gear', 'income-tax': 'bi-percent', 'vat-summary': 'bi-receipt',
  'pl-ifrs18': 'bi-file-earmark-bar-graph', 'pl-classification': 'bi-tags', 'pl-comparison': 'bi-graph-up-arrow', 'balance-comparison': 'bi-bank', 'cash-flow-forecast': 'bi-cash-coin', 'fx-realized': 'bi-currency-exchange',
  'fx-unrealized': 'bi-arrow-left-right', 'entity-profitability': 'bi-buildings', 'vendor-balances': 'bi-people', 'unpaid-bills': 'bi-receipt',
  'ap-aging-detail': 'bi-hourglass-split', 'purchases-by-vendor': 'bi-shop', 'purchases-by-product': 'bi-fuel-pump', 'open-purchase-orders': 'bi-box-seam',
  'po-vs-actual': 'bi-arrows-collapse-vertical', 'haulier-performance': 'bi-truck', 'haulier-trips': 'bi-signpost-split', 'trip-performance': 'bi-speedometer2',
  'trip-trend': 'bi-graph-up', 'driver-performance': 'bi-person-badge', 'expense-by-category': 'bi-pie-chart', 'expense-by-payee': 'bi-person-lines-fill',
  'expense-trend': 'bi-bar-chart-line', 'expense-by-shipment': 'bi-boxes', 'expense-by-vehicle': 'bi-truck-front',
  'customer-balances': 'bi-people', 'open-invoices': 'bi-receipt-cutoff', 'ar-aging-detail': 'bi-hourglass-split', 'customer-receipts': 'bi-cash-stack',
  'customer-statement': 'bi-file-earmark-text', 'sales-by-customer': 'bi-person-check', 'sales-by-product': 'bi-fuel-pump',
  'sales-by-destination': 'bi-geo-alt', 'open-sales-orders': 'bi-box-seam', 'unbilled-deliveries': 'bi-hourglass-top',
};

/* ------------------------------------------------------------------ reading the data */

const NUM_RE = /^-?\d+(\.\d+)?$/;
const toNum = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && NUM_RE.test(v.trim())) return Number(v);
  return null;
};
const ID_RE = /code|ref|version|\bid\b|number|^no\.?$|entity|type|year|month|period|date|status/i;
const RATE_RE = /%|pct|margin|per l|\/l|rate|price|density/i;
const PCT_RE = /%|pct/i;
const PRECISE_RE = /per l|\/l|price|rate|density/i;
// Subtotals are matched by name, so a customer called "Total Energies" stays a normal row.
const TOTAL_RE = /^(gross|net)\s+(profit|loss|income|cash|assets|change|increase|decrease|movement)|^operating\s+profit|^profit\s+(before|after|for)\s|^total\s+(investing|financing|income\s+tax|revenue|income|expenses?|assets?|liabilit|equity|cost|sales|purchases|current|non-?current|operating|other|debit|credit|receivable|payable|cash|capital|profit|loss)/i;
const TOTAL_EXACT = /^(grand\s+)?totals?$/i;
/** Best column to chart first, in order of how useful it usually is. */
const MAIN_ORDER = [/contribution/i, /profit/i, /revenue|sales/i, /amount|balance|outstanding|^total/i, /value|debit|litres/i, /cost/i];
const DATE_RE = /^\d{4}-\d{2}(-\d{2})?/;

function analyse(data, meta = {}) {
  const cols = data?.columns || [];
  const rows = data?.rows || [];
  const info = cols.map((name, j) => {
    const vals = rows.map((r) => r[j]).filter((v) => v !== '' && v != null);
    const nums = vals.filter((v) => toNum(v) !== null);
    const isNum = !ID_RE.test(name) && vals.length > 0 && nums.length / vals.length >= 0.7;
    const distinct = new Set(vals.filter((v) => toNum(v) === null || !isNum).map(String)).size;
    return { j, name, isNum, rate: RATE_RE.test(name), pct: PCT_RE.test(name), precise: PRECISE_RE.test(name), distinct };
  });
  const measures = info.filter((c) => c.isNum);
  const kinds = rows.map((r) => {
    const texts = r.filter((v) => v !== '' && v != null && toNum(v) === null).map(String);
    const hasAmount = measures.some((c) => toNum(r[c.j]) !== null);
    if (texts.some((t) => TOTAL_EXACT.test(t.trim()) || TOTAL_RE.test(t.trim()))) return 'total';
    if (!hasAmount && texts.length) return 'section';
    return 'data';
  });
  const structured = kinds.includes('section');
  const textCols = info.filter((c) => !c.isNum && !ID_RE.test(c.name));
  const pool = textCols.length ? textCols : info.filter((c) => !c.isNum);
  // Statements (profit and loss) read "Section / Account / Amount": the account name is the rightmost text column.
  let labelCol = (pool.length
    ? (structured ? pool[pool.length - 1] : pool.reduce((a, b) => (b.distinct > a.distinct ? b : a)))
    : info[0]) || { j: 0, name: '' };
  if (meta.label) labelCol = info.find((c) => c.name === meta.label) || labelCol;
  const main = measures.filter((c) => !c.rate);
  let defaultMeasure = null;
  MAIN_ORDER.some((re) => { defaultMeasure = main.find((c) => re.test(c.name)) || null; return defaultMeasure; });
  defaultMeasure = defaultMeasure || main[0] || measures[0] || null;
  if (meta.measure) defaultMeasure = measures.find((c) => c.name === meta.measure) || defaultMeasure;
  // 'pick: 2' charts the first two amount columns together, e.g. this period against the last one
  const defaults = meta.pick > 1 ? main.slice(0, meta.pick) : (defaultMeasure ? [defaultMeasure] : []);
  if (meta.pick > 1 && meta.measure) { const first = main.findIndex((c) => c.name === meta.measure); if (first >= 0) defaults.splice(0, defaults.length, ...main.slice(first, first + meta.pick)); }
  return { cols, rows, info, measures, labelCol, kinds, defaultMeasure, defaults, structured };
}

/* ------------------------------------------------------------------ formatting */

const fmtNum = (n, col) => {
  if (n === null || n === undefined) return '—';
  if (col && col.pct) return `${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
  if (col && col.precise) return n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  if (Number.isInteger(n)) return n.toLocaleString();
  return n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
const compact = (n) => {
  const a = Math.abs(n);
  if (a >= 1e9) return `${(n / 1e9).toFixed(a >= 1e10 ? 0 : 1)}B`;
  if (a >= 1e6) return `${(n / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e4) return `${(n / 1e3).toFixed(0)}K`;
  if (a >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
};
const cut = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
const pretty = (k) => String(k).replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const PALETTE = ['#1e5aa8', '#e67e22', '#14a085', '#8e44ad', '#c0392b', '#7f8c8d'];

const PERIODS = [
  ['This month', () => { const n = new Date(); return [ymd(new Date(n.getFullYear(), n.getMonth(), 1)), ymd(n)]; }],
  ['Last month', () => { const n = new Date(); return [ymd(new Date(n.getFullYear(), n.getMonth() - 1, 1)), ymd(new Date(n.getFullYear(), n.getMonth(), 0))]; }],
  ['This quarter', () => { const n = new Date(); return [ymd(new Date(n.getFullYear(), Math.floor(n.getMonth() / 3) * 3, 1)), ymd(n)]; }],
  ['This year', () => { const n = new Date(); return [ymd(new Date(n.getFullYear(), 0, 1)), ymd(n)]; }],
  ['Last 12 months', () => { const n = new Date(); return [ymd(new Date(n.getFullYear() - 1, n.getMonth(), n.getDate() + 1)), ymd(n)]; }],
  ['All time', () => ['', ymd(new Date())]],
];

const readStore = (key) => { try { return JSON.parse(window.localStorage.getItem(`petroerp.reports.v3.${key}`) || '{}'); } catch { return {}; } };
const writeStore = (key, v) => { try { window.localStorage.setItem(`petroerp.reports.v3.${key}`, JSON.stringify(v)); } catch { /* private mode */ } };

/* ------------------------------------------------------------------ charts (SVG) */

function useWidth() {
  const ref = useRef(null);
  const [w, setW] = useState(640);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    setW(Math.max(280, Math.floor(el.clientWidth || 640)));
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.floor(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

function niceTicks(min, max, n = 5) {
  let lo = Math.min(0, min);
  let hi = Math.max(0, max);
  if (lo === hi) hi = lo + 1;
  const raw = (hi - lo) / n;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  const out = [];
  for (let t = lo; t <= hi + step / 2; t += step) out.push(Number(t.toFixed(10)));
  return out;
}

function Tip({ x, y, width, title, rows }) {
  const left = Math.min(Math.max(x, 70), width - 70);
  return (
    <div className="rpt-tip" style={{ left, top: y }}>
      <strong>{title}</strong>
      {rows.map((r) => (
        <div key={r.name}><i style={{ background: r.color }} />{r.name}<b>{r.text}</b></div>
      ))}
    </div>
  );
}

/** Vertical bars, one group per label, up to three series side by side. */
function BarChart({ labels, series, fmt, height = 300 }) {
  const [ref, W] = useWidth();
  const [hover, setHover] = useState(null);
  const n = labels.length;
  const rotate = n > Math.floor((W - 70) / 64);
  const m = { t: 14, r: 14, b: rotate ? 74 : 36, l: 58 };
  const pw = W - m.l - m.r;
  const ph = height - m.t - m.b;
  const all = series.flatMap((s) => s.values);
  const ticks = niceTicks(Math.min(...all, 0), Math.max(...all, 0));
  const lo = ticks[0];
  const hi = ticks[ticks.length - 1];
  const y = (v) => m.t + ph * (1 - (v - lo) / (hi - lo || 1));
  const bw = pw / n;
  const gw = Math.min(bw * 0.72, 64 * series.length);
  const sw = gw / series.length;
  return (
    <div className="rpt-chart" ref={ref} style={{ height }}>
      <svg width={W} height={height} role="img" aria-label="Bar chart">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={m.l} x2={W - m.r} y1={y(t)} y2={y(t)} className={t === 0 ? 'rpt-zero' : 'rpt-gl'} />
            <text x={m.l - 8} y={y(t) + 3.5} textAnchor="end" className="rpt-axis">{compact(t)}</text>
          </g>
        ))}
        {labels.map((lb, i) => {
          const cx = m.l + bw * i + bw / 2;
          return (
            <g key={lb + i} onMouseEnter={() => setHover({ i, x: cx, y: m.t })} onMouseLeave={() => setHover(null)}>
              <rect x={m.l + bw * i} y={m.t} width={bw} height={ph} fill="transparent" />
              {hover && hover.i === i && <rect x={m.l + bw * i} y={m.t} width={bw} height={ph} className="rpt-hover" />}
              {series.map((s, k) => {
                const v = s.values[i];
                const top = y(Math.max(v, 0));
                const h = Math.max(Math.abs(y(v) - y(0)), v === 0 ? 0 : 1);
                return (
                  <rect key={s.name} x={cx - gw / 2 + sw * k + 1} y={top} width={Math.max(sw - 2, 2)} height={h} rx="2"
                        fill={series.length === 1 && v < 0 ? '#c0392b' : s.color} />
                );
              })}
              <text
                x={cx} y={height - m.b + 16} className="rpt-axis" textAnchor={rotate ? 'end' : 'middle'}
                transform={rotate ? `rotate(-35 ${cx} ${height - m.b + 16})` : undefined}
              >{cut(lb, rotate ? 16 : 11)}</text>
            </g>
          );
        })}
      </svg>
      {hover && (
        <Tip x={hover.x} y={hover.y} width={W} title={labels[hover.i]}
             rows={series.map((s) => ({ name: s.name, color: s.color, text: fmt(s.values[hover.i], s) }))} />
      )}
    </div>
  );
}

/** Ranked horizontal bars: best for long names. One measure. */
function HBarChart({ labels, series, fmt }) {
  const [ref, W] = useWidth();
  const s = series[0];
  const lw = Math.min(190, Math.max(110, W * 0.3));
  const rowH = 30;
  const max = Math.max(...s.values.map(Math.abs), 1);
  const pw = W - lw - 96;
  return (
    <div className="rpt-chart" ref={ref}>
      <svg width={W} height={labels.length * rowH + 8} role="img" aria-label="Ranked bar chart">
        {labels.map((lb, i) => {
          const v = s.values[i];
          const bar = Math.max((Math.abs(v) / max) * pw, v === 0 ? 0 : 2);
          const cy = 4 + i * rowH;
          return (
            <g key={lb + i}>
              <title>{`${lb}: ${fmt(v, s)}`}</title>
              <text x={lw - 10} y={cy + rowH / 2 + 3.5} textAnchor="end" className="rpt-label">{cut(lb, 26)}</text>
              <rect x={lw} y={cy + 5} width={pw} height={rowH - 12} rx="3" className="rpt-track" />
              <rect x={lw} y={cy + 5} width={bar} height={rowH - 12} rx="3" fill={v < 0 ? '#c0392b' : PALETTE[0]} opacity={i === 0 ? 1 : 0.82} />
              <text x={lw + bar + 8} y={cy + rowH / 2 + 3.5} className="rpt-value">{fmt(v, s)}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/** Share of the total: top items and the rest as "Other". Positive values only. */
function DonutChart({ labels, series, fmt }) {
  const s = series[0];
  const items = labels.map((l, i) => ({ l, v: Math.max(s.values[i], 0) })).filter((x) => x.v > 0).sort((a, b) => b.v - a.v);
  const head = items.slice(0, 6);
  const rest = items.slice(6).reduce((t, x) => t + x.v, 0);
  const parts = rest > 0 ? [...head, { l: 'Other', v: rest }] : head;
  const total = parts.reduce((t, x) => t + x.v, 0) || 1;
  const R = 82;
  const r = 52;
  let a0 = -Math.PI / 2;
  const arcs = parts.map((p, i) => {
    const a1 = a0 + (p.v / total) * Math.PI * 2;
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const pt = (rad, a) => [105 + rad * Math.cos(a), 105 + rad * Math.sin(a)];
    const [x0, y0] = pt(R, a0); const [x1, y1] = pt(R, a1); const [x2, y2] = pt(r, a1); const [x3, y3] = pt(r, a0);
    const d = parts.length === 1
      ? `M105 ${105 - R} A${R} ${R} 0 1 1 104.99 ${105 - R} L104.99 ${105 - r} A${r} ${r} 0 1 0 105 ${105 - r} Z`
      : `M${x0} ${y0} A${R} ${R} 0 ${large} 1 ${x1} ${y1} L${x2} ${y2} A${r} ${r} 0 ${large} 0 ${x3} ${y3} Z`;
    a0 = a1;
    return { ...p, d, color: PALETTE[i % PALETTE.length] };
  });
  return (
    <div className="rpt-donut">
      <svg width="210" height="210" viewBox="0 0 210 210" role="img" aria-label="Share chart">
        {arcs.map((a) => <path key={a.l} d={a.d} fill={a.color}><title>{`${a.l}: ${fmt(a.v, s)} (${((a.v / total) * 100).toFixed(1)}%)`}</title></path>)}
        <text x="105" y="100" textAnchor="middle" className="rpt-donut-total">{compact(total)}</text>
        <text x="105" y="118" textAnchor="middle" className="rpt-axis">{cut(s.name, 20)}</text>
      </svg>
      <ul className="rpt-legend">
        {arcs.map((a) => (
          <li key={a.l}>
            <i style={{ background: a.color }} /><span title={a.l}>{cut(a.l, 28)}</span>
            <b>{((a.v / total) * 100).toFixed(1)}%</b><em>{fmt(a.v, s)}</em>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Lines over the labels in order (dates or months read left to right). */
function LineChart({ labels, series, fmt, height = 300 }) {
  const [ref, W] = useWidth();
  const [hover, setHover] = useState(null);
  const n = labels.length;
  const m = { t: 14, r: 18, b: 40, l: 58 };
  const pw = W - m.l - m.r;
  const ph = height - m.t - m.b;
  const all = series.flatMap((s) => s.values);
  const ticks = niceTicks(Math.min(...all, 0), Math.max(...all, 0));
  const lo = ticks[0];
  const hi = ticks[ticks.length - 1];
  const y = (v) => m.t + ph * (1 - (v - lo) / (hi - lo || 1));
  const x = (i) => (n === 1 ? m.l + pw / 2 : m.l + (pw * i) / (n - 1));
  const every = Math.ceil(n / Math.max(Math.floor(pw / 80), 1));
  return (
    <div className="rpt-chart" ref={ref} style={{ height }}>
      <svg width={W} height={height} role="img" aria-label="Line chart">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={m.l} x2={W - m.r} y1={y(t)} y2={y(t)} className={t === 0 ? 'rpt-zero' : 'rpt-gl'} />
            <text x={m.l - 8} y={y(t) + 3.5} textAnchor="end" className="rpt-axis">{compact(t)}</text>
          </g>
        ))}
        {series.map((s, k) => {
          const pts = s.values.map((v, i) => `${x(i)},${y(v)}`);
          return (
            <g key={s.name}>
              {k === 0 && n > 1 && <path d={`M${x(0)},${y(0)} L${pts.join(' L')} L${x(n - 1)},${y(0)} Z`} fill={s.color} opacity="0.1" />}
              <polyline points={pts.join(' ')} fill="none" stroke={s.color} strokeWidth="2.2" strokeLinejoin="round" />
              {s.values.map((v, i) => <circle key={labels[i] + i} cx={x(i)} cy={y(v)} r={hover === i ? 4.5 : 3} fill={s.color} />)}
            </g>
          );
        })}
        {labels.map((lb, i) => (i % every === 0 ? (
          <text key={lb + i} x={x(i)} y={height - m.b + 18} textAnchor="middle" className="rpt-axis">{cut(lb, 10)}</text>
        ) : null))}
        {labels.map((lb, i) => (
          <rect key={`h${lb}${i}`} x={x(i) - pw / Math.max(n - 1, 1) / 2} y={m.t} width={pw / Math.max(n - 1, 1)} height={ph} fill="transparent"
                onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} />
        ))}
      </svg>
      {hover !== null && (
        <Tip x={x(hover)} y={m.t} width={W} title={labels[hover]} rows={series.map((s) => ({ name: s.name, color: s.color, text: fmt(s.values[hover], s) }))} />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ the page */

const KIND_TIPS = {
  bar: 'Compare items side by side',
  hbar: 'Ranked list, best for long names',
  donut: 'Share of the total',
  line: 'Change in order, for dates and months',
};

export default function ReportWorkspace({ title, subtitle, icon = 'bi-bar-chart-line', reports, lookups = [], storeKey }) {
  const { companyParams, activeCompanyObj, notify } = useApp();
  const { user } = useAuth();
  const [pdfBusy, setPdfBusy] = useState(false);
  const saved = useMemo(() => readStore(storeKey), [storeKey]);
  const [allowed, setAllowed] = useState([]);
  const [loadingList, setLoadingList] = useState(true);
  const [selected, setSelected] = useState(saved.selected || '');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const now = new Date();
  const blank = {
    date_from: ymd(new Date(now.getFullYear(), 0, 1)), date_to: ymd(now), compare: 'previous', days: '90', country: '', model: '', action: '', taxrate: '30', account: '',
    product: '', customer: '', shipment: '', supplier: '', transporter: '', driver: '', vehicle: '', category: '',
  };
  const [filters, setFilters] = useState({ ...blank, ...(saved.filters || {}) });
  const [draft, setDraft] = useState({ ...blank, ...(saved.filters || {}) });
  const [lists, setLists] = useState({});
  const [showFilters, setShowFilters] = useState(true);
  const meta = META[selected] || {};
  const fset = REPORT_FILTERS[selected] || DEFAULT_FILTERS;

  /* what the chart shows */
  const [kind, setKind] = useState('');
  const [picked, setPicked] = useState([]);
  const [topN, setTopN] = useState(10);
  /* the table */
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);

  useEffect(() => {
    api.reports.list()
      .then((r) => {
        const have = new Set(r.map((x) => x.name));
        const names = reports.filter((n) => have.has(n));
        setAllowed(names);
        setSelected((cur) => (cur && names.includes(cur) ? cur : names[0] || ''));
      })
      .catch((e) => setError(errorMessage(e)))
      .finally(() => setLoadingList(false));
  }, [reports]);

  useEffect(() => {
    const cp = companyParams();
    lookups.forEach((k) => {
      const spec = LOOKUP[k];
      if (!spec || !api[spec[2]]) return;
      api[spec[2]].listAll({ ...cp }).catch(() => []).then((rows) => setLists((cur) => ({ ...cur, [k]: rows })));
    });
  }, [companyParams, lookups]);

  // only the filters this report understands are sent
  const paramsFor = useCallback((f) => {
    const p = { ...companyParams() };
    const put = (k) => { if (f[k] !== '' && f[k] != null) p[k] = f[k]; };
    (REPORT_FILTERS[selected] || DEFAULT_FILTERS).forEach((k) => {
      if (k === 'period') { put('date_from'); put('date_to'); } else if (k === 'asof') put('date_to'); else put(k);
    });
    return p;
  }, [selected, companyParams]);

  const needs = NEEDS[selected];
  const missing = needs && !filters[needs[0]] ? needs[1] : '';

  const run = useCallback(async () => {
    if (!selected) return;
    if (missing) { setData(null); setError(''); setLoading(false); return; }
    setLoading(true); setError('');
    try { setData(await api.reports.run(selected, paramsFor(filters))); }
    catch (err) { setData(null); setError(errorMessage(err)); }
    finally { setLoading(false); }
  }, [selected, filters, paramsFor, missing]);

  useEffect(() => { run(); }, [run, tick]);
  useEffect(() => { writeStore(storeKey, { selected, filters }); }, [storeKey, selected, filters]);
  useEffect(() => { setKind(''); setPicked([]); setSearch(''); setSort(null); setPage(1); }, [selected]);
  useEffect(() => { setPage(1); }, [search, sort, pageSize, data]);

  const A = useMemo(() => analyse(data, meta), [data, meta]);
  const measureCols = A.measures;
  const active = useMemo(() => {
    const chosen = picked.map((j) => measureCols.find((c) => c.j === j)).filter(Boolean);
    if (chosen.length) return chosen;
    return A.defaults || [];
  }, [picked, measureCols, A.defaults]);

  /* chart data: data rows that have a label and a number, biggest first unless it reads as a timeline */
  const chart = useMemo(() => {
    if (!active.length) return null;
    const lab = A.labelCol.j;
    let items = [];
    A.rows.forEach((r, i) => {
      if (A.kinds[i] !== 'data') return;
      const label = r[lab];
      if (label === '' || label == null || (toNum(label) !== null && ID_RE.test(A.labelCol.name))) return;
      const vals = active.map((c) => toNum(r[c.j]));
      if (vals[0] === null) return;
      items.push({ label: String(label), vals: vals.map((v) => v ?? 0) });
    });
    const timeline = items.length > 1 && items.every((it) => DATE_RE.test(it.label));
    if (timeline) items = [...items].sort((a, b) => (a.label < b.label ? -1 : 1));
    else items = [...items].sort((a, b) => Math.abs(b.vals[0]) - Math.abs(a.vals[0]));
    const total = items.length;
    const shown = timeline ? items.slice(-Math.max(topN, 12)) : (topN ? items.slice(0, topN) : items);
    return { items: shown, total, all: items, timeline };
  }, [A, active, topN]);

  const chartKind = kind || meta.kind || (chart && (chart.timeline ? 'line' : chart.items.length > 12 || chart.items.some((i) => i.label.length > 14) ? 'hbar' : 'bar')) || 'bar';
  const multi = active.length > 1;
  const series = chart ? active.map((c, k) => ({ name: c.name, color: PALETTE[k], col: c, values: chart.items.map((it) => it.vals[k]) })) : [];
  const fmtSeries = (v, s) => fmtNum(v, s && s.col);

  /* KPI cards: the report's own summary, then the totals of its main amounts */
  const kpis = useMemo(() => {
    if (!data) return [];
    const out = [];
    const sum = data.summary || {};
    const ccy = typeof sum.currency === 'string' ? sum.currency : '';
    if (meta.kpis) {
      meta.kpis.forEach(([key, label, fmt]) => {
        const nv = toNum(sum[key]);
        if (nv === null) return;
        const text = fmt === 'money' ? `${ccy ? `${ccy} ` : ''}${fmtNum(nv)}` : fmt === 'pct' ? `${fmtNum(nv)}%` : fmtNum(nv);
        out.push({ label, text, tone: fmt === 'money' && nv < 0 ? 'bad' : '' });
      });
      if (out.length) return out.slice(0, 5);
    }
    Object.entries(sum).forEach(([k, v]) => {
      if (k === 'currency' || v === null || v === undefined || v === '') return;
      if (typeof v === 'boolean') { out.push({ label: pretty(k), text: v ? 'Yes' : 'No', tone: v ? 'good' : 'bad' }); return; }
      const nv = toNum(v);
      out.push({ label: pretty(k), text: nv !== null ? `${ccy ? `${ccy} ` : ''}${fmtNum(nv)}` : String(v), tone: nv !== null && nv < 0 ? 'bad' : '' });
    });
    const have = new Set(out.map((k) => k.label.toLowerCase()));
    if (!A.structured) {
      const rank = (c) => { const k = MAIN_ORDER.findIndex((re) => re.test(c.name)); return k < 0 ? 99 : k; };
      [...A.measures.filter((c) => !c.rate)].sort((a, b) => rank(a) - rank(b)).slice(0, 4).forEach((c) => {
        if (out.length >= 4) return;
        const t = A.rows.reduce((s, r, i) => (A.kinds[i] === 'data' ? s + (toNum(r[c.j]) || 0) : s), 0);
        if (have.has(c.name.toLowerCase()) || have.has(`total ${c.name}`.toLowerCase())) return;
        out.push({ label: `Total ${c.name.toLowerCase()}`, text: fmtNum(t, c), tone: t < 0 ? 'bad' : '' });
      });
    }
    const dataRows = A.kinds.filter((k) => k === 'data').length;
    out.unshift({ label: 'Rows', text: dataRows.toLocaleString(), tone: '' });
    return out.slice(0, 5);
  }, [data, A, meta]);

  /* plain-language insights on the first chosen measure */
  const notes = useMemo(() => {
    // On a statement (profit and loss) the lines are not parts of one whole, so shares would mislead.
    if (!chart || !active.length || chart.all.length < 2 || A.structured || meta.noNotes) return [];
    const c = active[0];
    const items = chart.all.map((it) => ({ label: it.label, v: it.vals[0] }));
    const total = items.reduce((s, x) => s + x.v, 0);
    const top = items[0];
    const out = [];
    const f = (v) => fmtNum(v, c);
    if (chart.timeline) {
      // a run of months: say what changed, not what share each month is of the whole
      const best = items.reduce((x, y) => (y.v > x.v ? y : x));
      const last = items[items.length - 1];
      const prev = items[items.length - 2];
      out.push(`Best ${c.name.toLowerCase()}: ${best.label} at ${f(best.v)}.`);
      if (prev && prev.v) out.push(`${last.label} is ${f(last.v)}, ${last.v >= prev.v ? 'up' : 'down'} ${Math.abs(((last.v - prev.v) / Math.abs(prev.v)) * 100).toFixed(0)}% on ${prev.label}.`);
      if (!c.rate) out.push(`Total over these months: ${f(total)}.`);
      return out;
    }
    if (c.rate) {
      const avg = total / items.length;
      const hi = items.reduce((a, b) => (b.v > a.v ? b : a));
      const lo = items.reduce((a, b) => (b.v < a.v ? b : a));
      out.push(`Average ${c.name.toLowerCase()} is ${f(avg)}.`);
      out.push(`Highest: ${hi.label} at ${f(hi.v)}. Lowest: ${lo.label} at ${f(lo.v)}.`);
      return out;
    }
    if (total > 0 && top.v > 0) out.push(`${top.label} is the largest ${c.name.toLowerCase()}: ${f(top.v)}, ${((top.v / total) * 100).toFixed(1)}% of the total ${f(total)}.`);
    if (items.length >= 5 && total > 0) {
      const t3 = items.slice(0, 3).reduce((s, x) => s + Math.max(x.v, 0), 0);
      out.push(`The top three make up ${((t3 / total) * 100).toFixed(0)}% of the total.`);
    }
    const avg = total / items.length;
    out.push(`Average per ${cut(A.labelCol.name.toLowerCase() || 'item', 20)}: ${f(avg)}. ${items.filter((x) => x.v > avg).length} of ${items.length} are above it.`);
    const neg = items.filter((x) => x.v < 0);
    if (neg.length) out.push(`${neg.length} ${neg.length === 1 ? 'item is' : 'items are'} negative, the worst being ${neg.reduce((a, b) => (b.v < a.v ? b : a)).label}.`);
    return out;
  }, [chart, active, A.labelCol, A.structured]);

  /* the table */
  const view = useMemo(() => {
    const idx = A.rows.map((_, i) => i);
    const s = search.trim().toLowerCase();
    let rows = idx;
    if (s) rows = rows.filter((i) => A.kinds[i] === 'data' && A.rows[i].some((v) => String(v).toLowerCase().includes(s)));
    if (sort && !A.structured) {
      const col = A.info[sort.j];
      const body = rows.filter((i) => A.kinds[i] === 'data');
      const tail = rows.filter((i) => A.kinds[i] !== 'data');
      body.sort((a, b) => {
        const va = A.rows[a][sort.j]; const vb = A.rows[b][sort.j];
        const na = toNum(va); const nb = toNum(vb);
        const cmp = col.isNum && na !== null && nb !== null ? na - nb : String(va ?? '').localeCompare(String(vb ?? ''), undefined, { numeric: true });
        return sort.dir === 'asc' ? cmp : -cmp;
      });
      rows = [...body, ...tail];
    }
    return rows;
  }, [A, search, sort]);
  const paged = A.structured ? view : view.slice((page - 1) * pageSize, page * pageSize);
  const pages = A.structured ? 1 : Math.max(Math.ceil(view.length / pageSize), 1);
  const barMax = useMemo(() => {
    const c = active[0];
    if (!c) return 0;
    return Math.max(...A.rows.map((r, i) => (A.kinds[i] === 'data' ? Math.abs(toNum(r[c.j]) || 0) : 0)), 0);
  }, [A, active]);

  const toggleSort = (j) => setSort((cur) => (!cur || cur.j !== j ? { j, dir: 'desc' } : cur.dir === 'desc' ? { j, dir: 'asc' } : null));
  const toggleMeasure = (j) => setPicked((cur) => {
    const base = cur.length ? cur : (A.defaults || []).map((c) => c.j);
    if (base.includes(j)) return base.length > 1 ? base.filter((x) => x !== j) : base;
    return [...base, j].slice(-3);
  });

  const exportFile = async (fmt) => {
    try {
      await api.reports.download(selected, paramsFor(filters), fmt);
    } catch (err) { notify(errorMessage(err), 'error'); }
  };
  // The PDF is drawn here from what the page already shows, in the same letterhead style as the other documents.
  const exportPdf = async () => {
    if (!data) return;
    setPdfBusy(true);
    try {
      const { buildReportPdf } = await import('../utils/reportPdf');   // loaded only when needed
      const sum = data.summary || {};
      const role = user?.role_name || user?.role || '';
      const who = [user?.name || user?.username, role && `(${role})`].filter(Boolean).join(' ');
      const { doc, fileName } = await buildReportPdf({
        title: data.title || labelOf(selected),
        description: aboutOf(selected),
        company: activeCompanyObj || { name: 'All entities' },
        filters: [['Entity', activeCompanyObj ? activeCompanyObj.name : 'All entities'], ...activeChips],
        currency: typeof sum.currency === 'string' ? sum.currency : '',
        kpis,
        notes,
        columns: A.cols,
        rows: A.rows,
        kinds: A.kinds,
        numeric: A.info.map((c) => c.isNum),
        fmt: (v, j) => { const n = toNum(v); return n !== null && A.info[j] && A.info[j].isNum ? fmtNum(n, A.info[j]) : String(v); },
      }, { generatedBy: who });
      doc.save(fileName);
    } catch (err) {
      console.error('Report PDF error:', err);
      notify('Failed to generate the PDF.', 'error');
    } finally { setPdfBusy(false); }
  };
  const exportCsv = () => {
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const text = [A.cols.map(esc).join(','), ...view.map((i) => A.rows[i].map(esc).join(','))].join('\n');
    const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url; a.download = `${selected}_${ymd(new Date())}.csv`; a.click();
    URL.revokeObjectURL(url);
  };

  const applyFilters = () => setFilters({ ...draft });
  const resetFilters = () => { setDraft({ ...blank }); setFilters({ ...blank }); };
  const setPeriod = (fn) => { const [a, b] = fn(); const next = { ...draft, date_from: a, date_to: b }; setDraft(next); setFilters(next); };
  const nameOf = (k, v) => {
    const spec = LOOKUP[k];
    const hit = (lists[k] || []).find((x) => String(x.id) === String(v));
    return hit && spec ? spec[3](hit) : v;
  };
  const activeChips = [
    (fset.includes('period') || fset.includes('asof')) && ['Period', fset.includes('asof') ? `as at ${filters.date_to || 'today'}` : `${filters.date_from || 'start'} to ${filters.date_to || 'today'}`],
    fset.includes('compare') && ['Compared with', (SELECTS.compare[1].find(([v]) => v === filters.compare) || [])[1]],
    fset.includes('days') && ['Looking ahead', `${filters.days} days`],
    fset.includes('country') && filters.country && ['Country', filters.country],
    fset.includes('taxrate') && ['Tax rate', `${filters.taxrate}%`],
    ...fset.filter((k) => LOOKUP[k] && filters[k]).map((k) => [LOOKUP[k][0], nameOf(k, filters[k])]),
  ].filter(Boolean);
  const dirty = JSON.stringify(draft) !== JSON.stringify(filters);

  const hasData = !!data && !!A.rows.length;

  return (
    <div className="rpt">
      <style>{CSS}</style>

      <div className="page-header">
        <div className="page-header__lead">
          <div className="page-header__text">
            <h1 className="page-title"><i className={`bi ${icon} rpt-ttl-ico`}></i> {title}</h1>
            <p className="page-subtitle">
              {activeCompanyObj ? activeCompanyObj.name : 'All entities'} · {subtitle}
            </p>
          </div>
        </div>
        <div className="page-header__actions">
          {selected && (
            <>
              <button className="btn btn-secondary" onClick={() => exportFile('xlsx')} title="Download as an Excel file"><i className="bi bi-file-earmark-excel"></i> Excel</button>
              <button className="btn btn-secondary" onClick={exportPdf} disabled={!data || pdfBusy} title="Download as a PDF"><i className={`bi ${pdfBusy ? 'bi-hourglass-split' : 'bi-file-earmark-pdf'}`}></i> PDF</button>
              <button className="btn btn-secondary" onClick={exportCsv} disabled={!hasData} title="Download what is shown in the table"><i className="bi bi-filetype-csv"></i> CSV</button>
              <button className="btn btn-primary" onClick={() => setTick((t) => t + 1)} disabled={loading}><i className="bi bi-arrow-clockwise"></i> {loading ? 'Running...' : 'Refresh'}</button>
            </>
          )}
        </div>
      </div>

      <div className="rpt-layout">
        <div className="rpt-main">
          {/* ---------------------------------------------------- report tabs */}
          {loadingList ? <p className="text-muted-soft mb-0">Loading...</p>
            : !allowed.length ? <section className="page-card"><div className="empty-state"><i className="bi bi-lock"></i><h6>No reports for your role</h6><p className="text-muted-soft">Ask an administrator to give you access to this page.</p></div></section>
              : (
                <div className="rpt-tabs" role="tablist" aria-label="Reports">
                  {allowed.map((n) => (
                    <button key={n} type="button" role="tab" aria-selected={selected === n} className={`rpt-tab ${selected === n ? 'is-active' : ''}`} onClick={() => setSelected(n)}>
                      <i className={`bi ${REPORT_ICON[n] || 'bi-journal-text'}`}></i>
                      <span><strong>{labelOf(n)}</strong><small>{aboutOf(n)}</small></span>
                    </button>
                  ))}
                </div>
              )}

          {/* ---------------------------------------------------- title and filters */}
          <section className="page-card rpt-head">
            <div className="rpt-head__row">
              <div>
                <h2 className="rpt-title">{data?.title || (selected ? labelOf(selected) : 'Report')}</h2>
                <p className="rpt-about">{aboutOf(selected)}</p>
              </div>
              <button type="button" className="btn btn-sm btn-secondary" onClick={() => setShowFilters((s) => !s)}>
                <i className="bi bi-funnel"></i> {showFilters ? 'Hide filters' : 'Filters'}
              </button>
            </div>

            {showFilters && (
              <div className="rpt-filters">
                {fset.includes('period') && (
                  <div className="rpt-presets" role="group" aria-label="Period">
                    {PERIODS.map(([name, fn]) => <button key={name} type="button" className="rpt-chipbtn" onClick={() => setPeriod(fn)}>{name}</button>)}
                  </div>
                )}
                <div className="rpt-grid">
                  {fset.includes('period') && (
                    <>
                      <label>From<input type="date" className="form-control" value={draft.date_from} onChange={(e) => setDraft({ ...draft, date_from: e.target.value })} /></label>
                      <label>To<input type="date" className="form-control" value={draft.date_to} onChange={(e) => setDraft({ ...draft, date_to: e.target.value })} /></label>
                    </>
                  )}
                  {fset.includes('asof') && (
                    <label>As at<input type="date" className="form-control" value={draft.date_to} onChange={(e) => setDraft({ ...draft, date_to: e.target.value })} /></label>
                  )}
                  {['compare', 'days', 'action'].filter((k) => fset.includes(k)).map((k) => (
                    <label key={k}>{SELECTS[k][0]}
                      <select className="form-select" value={draft[k]} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })}>
                        {SELECTS[k][1].map(([v, text]) => <option key={v} value={v}>{text}</option>)}
                      </select>
                    </label>
                  ))}
                  {fset.includes('model') && (
                    <label>Record type<input className="form-control" placeholder="e.g. Shipment" value={draft.model} onChange={(e) => setDraft({ ...draft, model: e.target.value })} /></label>
                  )}
                  {fset.includes('taxrate') && (
                    <label>Tax rate (%)<input type="number" min="0" max="100" step="0.5" className="form-control" value={draft.taxrate} onChange={(e) => setDraft({ ...draft, taxrate: e.target.value })} /></label>
                  )}
                  {fset.includes('country') && (
                    <label>Country
                      <input className="form-control" list="rpt-countries" placeholder="All" value={draft.country} onChange={(e) => setDraft({ ...draft, country: e.target.value.toUpperCase() })} />
                      <datalist id="rpt-countries"><option value="KE" /><option value="CD" /><option value="UG" /><option value="TZ" /><option value="RW" /></datalist>
                    </label>
                  )}
                  {fset.filter((k) => LOOKUP[k]).map((k) => (
                    <label key={k}>{LOOKUP[k][0]}
                      <select className="form-select" value={draft[k]} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })}>
                        <option value="">{LOOKUP[k][1]}</option>
                        {(lists[k] || []).map((x) => <option key={x.id} value={x.id}>{LOOKUP[k][3](x)}</option>)}
                      </select>
                    </label>
                  ))}
                </div>
                <div className="rpt-filters__actions">
                  <button type="button" className="btn btn-primary" onClick={applyFilters} disabled={loading || !dirty}>
                    <i className="bi bi-play-fill"></i> {loading ? 'Running...' : dirty ? 'Run report' : 'Up to date'}
                  </button>
                  <button type="button" className="btn btn-secondary" onClick={resetFilters}>Reset</button>
                </div>
              </div>
            )}
            {!showFilters && activeChips.length > 0 && (
              <div className="chip-row">{activeChips.map(([k, v]) => <span key={k} className="filter-chip">{k}: {v}</span>)}</div>
            )}
          </section>

          {missing && (
            <section className="page-card" style={{ textAlign: 'center', padding: '2.5rem 1rem' }}>
              <h3 style={{ margin: 0, fontSize: '1.05rem' }}>Choose {missing} to see this report</h3>
              <p className="text-muted" style={{ margin: '.5rem 0 0' }}>Pick one in the filters above, then press Up to date.</p>
            </section>
          )}

          {error && (
            <div className="alert alert-danger" role="alert">
              <span style={{ flex: 1 }}>{error}</span>
              <button type="button" className="btn btn-sm btn-outline-danger" onClick={() => setTick((t) => t + 1)}>Try again</button>
            </div>
          )}

          {loading && !data && (
            <section className="page-card rpt-skel"><div className="rpt-kpis">{[0, 1, 2, 3].map((i) => <div key={i} className="rpt-kpi rpt-pulse" />)}</div><div className="rpt-pulse rpt-skel__chart" /></section>
          )}

          {!loading && !error && data && !hasData && (
            <section className="page-card">
              <div className="empty-state">
                <i className="bi bi-bar-chart-line"></i>
                <h6>No data for these filters</h6>
                <p className="text-muted-soft">Try a wider period, such as "This year" or "All time", or clear the country, product or customer.</p>
              </div>
            </section>
          )}

          {hasData && (
            <div className={loading ? 'rpt-dim' : ''}>
              {/* ---------------------------------------------------- KPI cards */}
              <div className="rpt-kpis">
                {kpis.map((k) => (
                  <div key={k.label} className={`rpt-kpi ${k.tone ? `rpt-kpi--${k.tone}` : ''}`}>
                    <span>{k.label}</span>
                    <strong>{k.text}</strong>
                  </div>
                ))}
              </div>

              {/* ---------------------------------------------------- chart */}
              {chart && !meta.noChart && chart.items.length > 0 && active.length > 0 && (
                <section className="page-card rpt-chartcard">
                  <div className="rpt-chartcard__bar">
                    <div>
                      <span className="panel-title"><i className="bi bi-bar-chart-line text-brand"></i> {active.map((c) => c.name).join(' and ')}</span>
                      <span className="chart-card__subtitle rpt-by">by {A.labelCol.name.toLowerCase() || 'item'}{chart.total > chart.items.length ? ` · ${chart.timeline ? 'latest' : 'top'} ${chart.items.length} of ${chart.total}` : ''}</span>
                    </div>
                    <div className="rpt-ctrls">
                      <div className="rpt-seg" role="group" aria-label="Chart type">
                        {[['bar', 'bi-bar-chart-fill', 'Bars'], ['hbar', 'bi-list-nested', 'Ranked'], ['donut', 'bi-pie-chart-fill', 'Share'], ['line', 'bi-graph-up', 'Trend']].map(([k, icon, name]) => (
                          <button key={k} type="button" className={chartKind === k ? 'is-on' : ''} onClick={() => setKind(k)} title={KIND_TIPS[k]}>
                            <i className={`bi ${icon}`}></i><span>{name}</span>
                          </button>
                        ))}
                      </div>
                      {!chart.timeline && (
                        <select className="form-select form-select-sm rpt-top" value={topN} onChange={(e) => setTopN(Number(e.target.value))} aria-label="How many to show">
                          <option value={5}>Top 5</option><option value={10}>Top 10</option><option value={15}>Top 15</option><option value={0}>All</option>
                        </select>
                      )}
                    </div>
                  </div>

                  {measureCols.length > 1 && (
                    <div className="rpt-measures" role="group" aria-label="Measures to chart">
                      <span>Show</span>
                      {measureCols.map((c) => {
                        const on = active.some((a) => a.j === c.j);
                        return <button key={c.j} type="button" className={`rpt-chipbtn ${on ? 'is-on' : ''}`} onClick={() => toggleMeasure(c.j)} aria-pressed={on}>{c.name}</button>;
                      })}
                      {multi && <em>up to three; the first sets the order</em>}
                    </div>
                  )}

                  <div className="rpt-chartbody">
                    {chartKind === 'bar' && <BarChart labels={chart.items.map((i) => i.label)} series={series} fmt={fmtSeries} />}
                    {chartKind === 'hbar' && <HBarChart labels={chart.items.map((i) => i.label)} series={series} fmt={fmtSeries} />}
                    {chartKind === 'donut' && <DonutChart labels={chart.items.map((i) => i.label)} series={series} fmt={fmtSeries} />}
                    {chartKind === 'line' && <LineChart labels={chart.items.map((i) => i.label)} series={series} fmt={fmtSeries} />}
                  </div>
                  {multi && chartKind !== 'bar' && chartKind !== 'line' && <p className="rpt-note">This view shows the first measure only. Use Bars or Trend to compare several.</p>}
                  {multi && (
                    <div className="rpt-key">{series.map((s) => <span key={s.name}><i style={{ background: s.color }} />{s.name}</span>)}</div>
                  )}

                  {notes.length > 0 && (
                    <div className="rpt-insights">
                      <strong><i className="bi bi-lightbulb"></i> What stands out</strong>
                      <ul>{notes.map((t) => <li key={t}>{t}</li>)}</ul>
                    </div>
                  )}
                </section>
              )}

              {/* ---------------------------------------------------- table */}
              <section className="page-card">
                <div className="table-wrap__header">
                  <span className="panel-title"><i className="bi bi-table text-brand"></i> Details</span>
                  <div className="rpt-tools">
                    <div className="search-bar__field rpt-tsearch">
                      <i className="bi bi-search" aria-hidden="true"></i>
                      <input className="form-control" placeholder="Search this report..." value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search rows" />
                      {search && <button type="button" className="search-bar__clear" onClick={() => setSearch('')} aria-label="Clear search"><i className="bi bi-x-lg"></i></button>}
                    </div>
                    <span className="chart-card__subtitle">{view.length.toLocaleString()} of {A.rows.length.toLocaleString()} rows</span>
                  </div>
                </div>
                <div className="table-wrap">
                  <div className="table-responsive rpt-scroll">
                    <table className="table table-hover mb-0 rpt-table">
                      <thead>
                        <tr>
                          {A.info.map((c) => {
                            const on = sort && sort.j === c.j;
                            return (
                              <th key={c.j} className={c.isNum ? 'text-right' : ''}>
                                {A.structured ? c.name : (
                                  <button type="button" className="rpt-th" onClick={() => toggleSort(c.j)} title="Click to sort">
                                    {c.name}<i className={`bi ${on ? (sort.dir === 'desc' ? 'bi-sort-down' : 'bi-sort-up') : 'bi-arrow-down-up'} ${on ? 'is-on' : ''}`}></i>
                                  </button>
                                )}
                              </th>
                            );
                          })}
                        </tr>
                      </thead>
                      <tbody>
                        {paged.map((i) => {
                          const r = A.rows[i];
                          const kd = A.kinds[i];
                          return (
                            <tr key={i} className={kd === 'total' ? 'rpt-row--total' : kd === 'section' ? 'rpt-row--section' : ''}>
                              {A.info.map((c) => {
                                const v = r[c.j];
                                const n = c.isNum ? toNum(v) : null;
                                if (n !== null) {
                                  const bar = active[0] && active[0].j === c.j && kd === 'data' && barMax ? Math.min((Math.abs(n) / barMax) * 100, 100) : 0;
                                  return (
                                    <td key={c.j} className={`cell-num ${n < 0 ? 'rpt-neg' : ''}`}
                                        style={bar ? { backgroundImage: `linear-gradient(90deg, rgba(30,90,168,0.13) ${bar}%, transparent ${bar}%)` } : undefined}>
                                      {fmtNum(n, c)}
                                    </td>
                                  );
                                }
                                return <td key={c.j} className={c.isNum ? 'cell-num' : ''}>{v === '' || v == null ? (kd === 'data' && !A.structured ? '—' : '') : String(v)}</td>;
                              })}
                            </tr>
                          );
                        })}
                        {!paged.length && <tr><td colSpan={A.info.length} className="text-center text-muted-soft p-4">No row matches "{search}".</td></tr>}
                      </tbody>
                    </table>
                  </div>
                </div>
                {!A.structured && view.length > 10 && (
                  <div className="rpt-pager">
                    <label>Rows per page
                      <select className="form-select form-select-sm" value={pageSize} onChange={(e) => setPageSize(Number(e.target.value))}>
                        {[10, 25, 50, 100].map((n) => <option key={n} value={n}>{n}</option>)}
                      </select>
                    </label>
                    <span>{(page - 1) * pageSize + 1}-{Math.min(page * pageSize, view.length)} of {view.length.toLocaleString()}</span>
                    <div>
                      <button type="button" className="btn btn-sm btn-secondary" onClick={() => setPage(1)} disabled={page === 1} aria-label="First page"><i className="bi bi-chevron-double-left"></i></button>
                      <button type="button" className="btn btn-sm btn-secondary" onClick={() => setPage((p) => Math.max(p - 1, 1))} disabled={page === 1} aria-label="Previous page"><i className="bi bi-chevron-left"></i></button>
                      <span className="rpt-pg">Page {page} of {pages}</span>
                      <button type="button" className="btn btn-sm btn-secondary" onClick={() => setPage((p) => Math.min(p + 1, pages))} disabled={page === pages} aria-label="Next page"><i className="bi bi-chevron-right"></i></button>
                      <button type="button" className="btn btn-sm btn-secondary" onClick={() => setPage(pages)} disabled={page === pages} aria-label="Last page"><i className="bi bi-chevron-double-right"></i></button>
                    </div>
                  </div>
                )}
              </section>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ styles (scoped to .rpt) */

const CSS = `
.rpt { --rpt-brand:#1e5aa8; --rpt-line:var(--border-color, rgba(127,127,127,.28)); --rpt-soft:rgba(127,127,127,.07); }
.rpt-layout { display:block; }
.rpt-ttl-ico { color:var(--rpt-brand); margin-right:6px; }
.rpt-main > .rpt-tabs { display:flex; flex-direction:row; gap:10px; overflow-x:auto; padding:2px 2px 8px; margin-bottom:6px; scrollbar-width:thin; }
.rpt-tab { flex:0 0 auto; width:220px; display:flex; gap:10px; align-items:flex-start; text-align:left; border:1px solid var(--rpt-line); background:transparent; color:inherit; border-radius:12px; padding:10px 12px; cursor:pointer; transition:border-color .15s, box-shadow .15s; }
.rpt-tab:hover { border-color:var(--rpt-brand); }
.rpt-tab > i { font-size:1.25rem; color:var(--rpt-brand); margin-top:1px; }
.rpt-tab strong { display:block; font-size:.86rem; line-height:1.2; }
.rpt-tab small { display:block; font-size:.72rem; opacity:.65; margin-top:3px; line-height:1.3; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
.rpt-tab.is-active { border-color:var(--rpt-brand); background:rgba(30,90,168,.09); box-shadow:0 0 0 1px var(--rpt-brand) inset; }
.rpt-chev { opacity:.45; font-size:.75rem; }
.rpt-main { min-width:0; display:flex; flex-direction:column; gap:16px; }
.rpt-main > .page-card, .rpt-main > div > .page-card { margin:0; }
.rpt-main > div { display:flex; flex-direction:column; gap:16px; }
.rpt-head { padding:16px 18px; }
.rpt-head__row { display:flex; justify-content:space-between; gap:12px; align-items:flex-start; }
.rpt-title { font-size:1.2rem; font-weight:700; margin:0; }
.rpt-about { margin:4px 0 0; font-size:.86rem; opacity:.7; }
.rpt-filters { margin-top:14px; padding-top:14px; border-top:1px solid var(--rpt-line); }
.rpt-presets { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:12px; }
.rpt-chipbtn { border:1px solid var(--rpt-line); background:transparent; color:inherit; border-radius:999px; padding:4px 12px; font-size:.78rem; cursor:pointer; }
.rpt-chipbtn:hover { border-color:var(--rpt-brand); color:var(--rpt-brand); }
.rpt-chipbtn.is-on { background:var(--rpt-brand); border-color:var(--rpt-brand); color:#fff; }
.rpt-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:12px; }
.rpt-grid label { display:flex; flex-direction:column; gap:4px; font-size:.76rem; font-weight:600; opacity:.9; }
.rpt-grid label .form-control, .rpt-grid label .form-select { font-weight:400; }
.rpt-filters__actions { display:flex; gap:8px; margin-top:14px; }
.rpt-kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:12px; }
.rpt-kpi { border:1px solid var(--rpt-line); border-radius:10px; padding:12px 14px; display:flex; flex-direction:column; gap:4px; background:transparent; border-top:3px solid var(--rpt-brand); min-height:74px; }
.rpt-kpi span { font-size:.74rem; text-transform:uppercase; letter-spacing:.04em; opacity:.68; }
.rpt-kpi strong { font-size:1.25rem; line-height:1.2; word-break:break-word; }
.rpt-kpi--good { border-top-color:#14a085; } .rpt-kpi--good strong { color:#14a085; }
.rpt-kpi--bad { border-top-color:#c0392b; } .rpt-kpi--bad strong { color:#c0392b; }
.rpt-chartcard { padding:16px 18px; }
.rpt-chartcard__bar { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; margin-bottom:10px; }
.rpt-by { margin-left:8px; }
.rpt-ctrls { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.rpt-top { width:auto; }
.rpt-seg { display:inline-flex; border:1px solid var(--rpt-line); border-radius:8px; overflow:hidden; }
.rpt-seg button { background:transparent; border:0; color:inherit; padding:5px 11px; font-size:.8rem; display:inline-flex; gap:6px; align-items:center; cursor:pointer; border-right:1px solid var(--rpt-line); }
.rpt-seg button:last-child { border-right:0; }
.rpt-seg button:hover { background:var(--rpt-soft); }
.rpt-seg button.is-on { background:var(--rpt-brand); color:#fff; }
.rpt-measures { display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin-bottom:8px; font-size:.78rem; }
.rpt-measures > span { opacity:.65; margin-right:2px; } .rpt-measures em { opacity:.55; font-size:.74rem; }
.rpt-chartbody { padding-top:4px; }
.rpt-chart { position:relative; width:100%; }
.rpt-chart svg { display:block; overflow:visible; }
.rpt-chart .rpt-gl { stroke:var(--rpt-line); stroke-width:1; stroke-dasharray:3 4; }
.rpt-zero { stroke:currentColor; opacity:.45; stroke-width:1; }
.rpt-axis { font-size:10.5px; fill:currentColor; opacity:.62; }
.rpt-label { font-size:12px; fill:currentColor; }
.rpt-value { font-size:12px; fill:currentColor; font-weight:600; }
.rpt-track { fill:var(--rpt-soft); }
.rpt-hover { fill:rgba(30,90,168,.07); }
.rpt-tip { position:absolute; transform:translate(-50%,0); pointer-events:none; background:#17233c; color:#fff; border-radius:8px; padding:8px 11px; font-size:.76rem; box-shadow:0 6px 18px rgba(0,0,0,.22); z-index:5; min-width:130px; }
.rpt-tip strong { display:block; margin-bottom:4px; font-size:.78rem; }
.rpt-tip div { display:flex; align-items:center; gap:6px; white-space:nowrap; }
.rpt-tip div b { margin-left:auto; padding-left:14px; }
.rpt-tip i, .rpt-key i, .rpt-legend i { display:inline-block; width:9px; height:9px; border-radius:2px; flex:none; }
.rpt-donut { display:flex; gap:28px; align-items:center; flex-wrap:wrap; justify-content:center; padding:6px 0; }
.rpt-donut-total { font-size:22px; font-weight:700; fill:currentColor; }
.rpt-legend { list-style:none; margin:0; padding:0; min-width:260px; flex:1; max-width:440px; }
.rpt-legend li { display:flex; align-items:center; gap:8px; padding:6px 0; border-bottom:1px solid var(--rpt-line); font-size:.83rem; }
.rpt-legend li:last-child { border-bottom:0; }
.rpt-legend span { flex:1; } .rpt-legend em { font-style:normal; opacity:.65; min-width:84px; text-align:right; }
.rpt-key { display:flex; gap:16px; flex-wrap:wrap; justify-content:center; font-size:.8rem; margin-top:6px; }
.rpt-key span { display:inline-flex; gap:6px; align-items:center; }
.rpt-note { font-size:.76rem; opacity:.6; text-align:center; margin:6px 0 0; }
.rpt-insights { margin-top:14px; padding:12px 14px; border-radius:10px; background:rgba(30,90,168,.06); border:1px solid rgba(30,90,168,.16); font-size:.85rem; }
.rpt-insights strong { display:block; margin-bottom:4px; color:var(--rpt-brand); }
.rpt-insights ul { margin:0; padding-left:18px; } .rpt-insights li { margin:3px 0; }
.rpt-tools { display:flex; align-items:center; gap:12px; flex-wrap:wrap; }
.rpt-tsearch { min-width:220px; }
.rpt-scroll { max-height:620px; overflow:auto; }
.rpt-table thead th { position:sticky; top:0; z-index:2; background:var(--rpt-head-bg, #f4f6fa); white-space:nowrap; }
.rpt-th { background:none; border:0; padding:0; font:inherit; font-weight:inherit; color:inherit; display:inline-flex; gap:6px; align-items:center; cursor:pointer; text-transform:inherit; letter-spacing:inherit; }
.rpt-th i { opacity:.3; font-size:.72rem; } .rpt-th i.is-on { opacity:1; color:var(--rpt-brand); }
.rpt-table td { white-space:nowrap; }
.rpt-table td.cell-num { font-variant-numeric:tabular-nums; }
.rpt-neg { color:#c0392b; }
.rpt-row--total td { font-weight:700; background:rgba(127,127,127,.09); border-top:1px solid var(--rpt-line); }
.rpt-row--section td { font-weight:700; text-transform:uppercase; font-size:.74rem; letter-spacing:.05em; color:var(--rpt-brand); background:rgba(30,90,168,.06); }
.rpt-pager { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; padding:12px 16px; border-top:1px solid var(--rpt-line); font-size:.82rem; }
.rpt-pager label { display:flex; gap:8px; align-items:center; } .rpt-pager .form-select { width:auto; }
.rpt-pager > div { display:flex; gap:4px; align-items:center; } .rpt-pg { padding:0 10px; opacity:.75; }
.rpt-dim { opacity:.55; pointer-events:none; transition:opacity .15s; }
.rpt-pulse { background:linear-gradient(90deg, rgba(127,127,127,.08), rgba(127,127,127,.18), rgba(127,127,127,.08)); background-size:200% 100%; animation:rptp 1.2s infinite; border-radius:10px; }
.rpt-skel { padding:16px; } .rpt-skel__chart { height:280px; margin-top:14px; }
@keyframes rptp { 0% { background-position:200% 0; } 100% { background-position:-200% 0; } }
@media (max-width:991px) {
  .rpt-tab { width:190px; }
  .rpt-seg button span { display:none; }
}
`;