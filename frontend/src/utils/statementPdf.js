/**
 * Customer and supplier statement PDFs. Put in src/utils/ (next to pdfCommon.js).
 *
 *   buildCustomerStatementPdf({ customer, data, from, to, company }, { generatedBy, logo? }) -> { doc, number }
 *   buildSupplierStatementPdf({ supplier, data, from, to, company }, { generatedBy, logo? }) -> { doc, number }
 *
 * Same look as the other document PDFs. `data` is the response of GET /customers/:id/statement/ or
 * GET /suppliers/:id/statement/ and every figure is printed as the server sent it.
 */
import autoTable from 'jspdf-autotable';
import {
  BORDER, GREY, MARGIN, MUTED, NAVY, TEXT, checksum, dash, day, drawFirstPageHeader, drawFooters, loadLogo, money, newDoc,
  newNumber, num, pretty, qrImage, sectionBar, tableStyles, withDetails,
} from './pdfCommon';

/** autoTable, with each column's alignment also applied to its header and footer cells. */
const table = (doc, opts) => autoTable(doc, {
  ...tableStyles(8),
  margin: { left: MARGIN, right: MARGIN, top: 28, bottom: 18 },
  ...opts,
  didParseCell: (d) => {
    const cs = opts.columnStyles && opts.columnStyles[d.column.index];
    if (d.section !== 'body' && cs && cs.halign) d.cell.styles.halign = cs.halign;
  },
});

/** Balance = debits - credits. Dr = they owe us, Cr = we owe them. */
const bal = (n) => {
  if (n == null || n === '') return '-';
  const x = Number(n);
  if (Number.isNaN(x)) return String(n);
  return `${money(Math.abs(x))} ${x > 0 ? 'Dr' : x < 0 ? 'Cr' : ''}`.trim();
};

/** Title, reference, status and QR code. Returns the y to continue at. */
const titleBlock = (doc, y, { title, reference, status, extra, qr }) => {
  const W = doc.internal.pageSize.getWidth();
  doc.setFont('helvetica', 'bold'); doc.setFontSize(15); doc.setTextColor(...NAVY);
  doc.text(title, MARGIN, y + 3);
  doc.setFontSize(12); doc.setTextColor(...TEXT);
  doc.text(dash(reference), MARGIN, y + 10);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(...MUTED);
  doc.text([status ? `Status: ${pretty(status)}` : '', extra].filter(Boolean).join('   |   '), MARGIN, y + 15);
  doc.addImage(qr, 'PNG', W - MARGIN - 28, y - 2, 28, 28);
  doc.setFontSize(6); doc.text('Scan to check', W - MARGIN - 14, y + 28, { align: 'center' });
  return y + 31;
};

/** Boxes side by side: { heading, lines[] }. */
const partyBoxes = (doc, y, boxes) => {
  const W = doc.internal.pageSize.getWidth();
  const gap = 4;
  const w = (W - 2 * MARGIN - gap * (boxes.length - 1)) / boxes.length;
  const rows = boxes.map((b) => b.lines.filter(Boolean));
  const h = 8 + Math.max(...rows.map((r) => r.length)) * 4 + 2;
  boxes.forEach((b, i) => {
    const x = MARGIN + i * (w + gap);
    doc.setDrawColor(...BORDER); doc.setLineWidth(0.2); doc.setFillColor(...GREY);
    doc.rect(x, y, w, 6, 'FD');
    doc.setFont('helvetica', 'bold'); doc.setFontSize(7.5); doc.setTextColor(...NAVY);
    doc.text(b.heading.toUpperCase(), x + 2, y + 4.1);
    doc.rect(x, y + 6, w, h - 6, 'S');
    rows[i].forEach((t, k) => {
      doc.setFont('helvetica', k === 0 ? 'bold' : 'normal'); doc.setFontSize(k === 0 ? 9 : 8); doc.setTextColor(...TEXT);
      doc.text(doc.splitTextToSize(String(t), w - 4)[0], x + 2, y + 10.5 + k * 4);
    });
  });
  return y + h + 4;
};

/** Who uses this document and who it is given to. */
const usedByBox = (doc, y, usedBy, givenTo) => {
  const W = doc.internal.pageSize.getWidth();
  doc.setDrawColor(...BORDER); doc.setLineWidth(0.3); doc.setFillColor(247, 249, 252);
  doc.rect(MARGIN, y, W - 2 * MARGIN, 11, 'FD');
  doc.setFont('helvetica', 'bold'); doc.setFontSize(7.5); doc.setTextColor(...NAVY);
  doc.text('USED BY:', MARGIN + 2, y + 4.5);
  doc.text('GIVEN TO / HELD BY:', MARGIN + 2, y + 8.7);
  doc.setFont('helvetica', 'normal'); doc.setTextColor(...TEXT);
  doc.text(String(usedBy), MARGIN + 38, y + 4.5);
  doc.text(String(givenTo), MARGIN + 38, y + 8.7);
  return y + 15;
};

export async function buildCustomerStatementPdf(pack, opts = {}) {
  const c = pack.customer || {};
  const data = pack.data || {};
  const co = withDetails(pack.company || { name: c.company_label || '' });
  const rows = data.rows || [];
  const opening = Object.entries(data.opening || {});
  const closing = Object.entries(data.closing || {});
  const totals = data.totals || {};
  const period = pack.from || pack.to ? `${pack.from || 'start'} to ${pack.to || 'today'}` : 'All transactions';
  const number = newNumber('STMT');
  const closingText = closing.map(([ccy, b]) => `${ccy} ${bal(b)}`).join(', ') || '-';
  const code = checksum([c.code, period, rows.length, closingText].join('|'));

  const [logo, qr] = await Promise.all([
    loadLogo(opts.logo),
    qrImage([`${co.name || ''} - CUSTOMER STATEMENT`, `Customer: ${c.name} (${c.code})`, `Period: ${period}`,
      `Balance: ${closingText}`, `Code: ${code}`].join('\n')),
  ]);
  const doc = newDoc('portrait');

  let y = titleBlock(doc, 30, { title: 'CUSTOMER STATEMENT', reference: c.code, status: c.status, extra: `Period: ${period}`, qr });
  y = partyBoxes(doc, y, [
    { heading: 'Issued by', lines: [co.name, co.address, [co.phone, co.email].filter(Boolean).join('  |  ')] },
    { heading: 'Customer', lines: [c.name, c.address, [c.phone, c.email].filter(Boolean).join('  |  '), c.tax_registration ? `Tax reg: ${c.tax_registration}` : ''] },
  ]);
  y = usedByBox(doc, y, `${co.name || 'Company'} (sales and accounts: follow-up of balances)`, `${c.name || 'Customer'} (customer copy)`);

  if (closing.length) {
    y = sectionBar(doc, y, 'Account summary', 'Dr = the customer owes us, Cr = we owe the customer');
    table(doc, {
      startY: y,
      head: [['Currency', 'Brought forward', 'Invoiced in period', 'Paid and credited', 'Balance owed']],
      body: closing.map(([ccy, b]) => {
        const t = totals[ccy] || {};
        const open = (data.opening || {})[ccy];
        return [ccy, bal(open), money(t.debit), money(t.credit), bal(b)];
      }),
      columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' }, 4: { halign: 'right', fontStyle: 'bold' } },
    });
    y = doc.lastAutoTable.finalY + 5;
  }

  y = sectionBar(doc, y, 'Transactions', `${rows.length} transaction${rows.length !== 1 ? 's' : ''}`);
  const body = [
    ...opening.map(([ccy, b]) => ['', 'Balance brought forward', '', ccy, '', '', bal(b)]),
    ...rows.map((r) => [day(r.date), dash(r.type), dash(r.reference), dash(r.currency),
      num(r.debit) ? money(r.debit) : '', num(r.credit) ? money(r.credit) : '', bal(r.balance)]),
  ];
  table(doc, {
    startY: y,
    head: [['Date', 'Type', 'Reference', 'Ccy', 'Debit', 'Credit', 'Balance']],
    body: body.length ? body : [[{ content: 'No transactions in this period.', colSpan: 7 }]],
    foot: closing.map(([ccy, b]) => [{ content: `Balance owed (${ccy})`, colSpan: 6 }, { content: bal(b), styles: { halign: 'right' } }]),
    showFoot: 'lastPage',
    footStyles: { fillColor: GREY, textColor: TEXT, fontStyle: 'bold' },
    columnStyles: { 4: { halign: 'right' }, 5: { halign: 'right' }, 6: { halign: 'right' } },
  });

  drawFirstPageHeader(doc, { company: co, logo, title: 'CUSTOMER STATEMENT', subtitle: dash(c.code) });
  drawFooters(doc, {
    company: co, label: `Statement ${dash(c.code)}`, code,
    generatedBy: opts.generatedBy, generatedAt: new Date().toLocaleString('en-GB'),
  });
  return { doc, number };
}


/** Supplier statement. Balance = debits - credits, so Cr = we owe the supplier. */
export async function buildSupplierStatementPdf(pack, opts = {}) {
  const s = pack.supplier || {};
  const data = pack.data || {};
  const co = withDetails(pack.company || { name: s.company_label || '' });
  const rows = data.rows || [];
  const opening = Object.entries(data.opening || {});
  const closing = Object.entries(data.closing || {});
  const totals = data.totals; // only printed if the server sends it
  const period = pack.from || pack.to ? `${pack.from || 'start'} to ${pack.to || 'today'}` : 'All transactions';
  const number = newNumber('STMT');
  const closingText = closing.map(([ccy, b]) => `${ccy} ${bal(b)}`).join(', ') || '-';
  const code = checksum([s.code, period, rows.length, closingText].join('|'));

  const [logo, qr] = await Promise.all([
    loadLogo(opts.logo),
    qrImage([`${co.name || ''} - SUPPLIER STATEMENT`, `Supplier: ${s.name} (${s.code})`, `Period: ${period}`,
      `Balance: ${closingText}`, `Code: ${code}`].join('\n')),
  ]);
  const doc = newDoc('portrait');

  let y = titleBlock(doc, 30, { title: 'SUPPLIER STATEMENT', reference: s.code, status: s.status, extra: `Period: ${period}`, qr });
  y = partyBoxes(doc, y, [
    { heading: 'Issued by', lines: [co.name, co.address, [co.phone, co.email].filter(Boolean).join('  |  ')] },
    { heading: 'Supplier', lines: [s.name, s.address, [s.phone, s.email].filter(Boolean).join('  |  '), s.tax_pin ? `Tax PIN: ${s.tax_pin}` : ''] },
  ]);
  y = usedByBox(doc, y, `${co.name || 'Company'} (procurement and accounts: reconciliation)`, `${s.name || 'Supplier'} (supplier copy)`);

  if (closing.length) {
    y = sectionBar(doc, y, 'Account summary', 'Cr = we owe the supplier, Dr = the supplier owes us');
    table(doc, {
      startY: y,
      head: [['Currency', 'Brought forward', ...(totals ? ['Debits in period', 'Credits in period'] : []), 'Closing balance']],
      body: closing.map(([ccy, b]) => [
        ccy,
        bal((data.opening || {})[ccy]),
        ...(totals ? [money(totals[ccy]?.debit), money(totals[ccy]?.credit)] : []),
        bal(b),
      ]),
      columnStyles: totals
        ? { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' }, 4: { halign: 'right', fontStyle: 'bold' } }
        : { 1: { halign: 'right' }, 2: { halign: 'right', fontStyle: 'bold' } },
    });
    y = doc.lastAutoTable.finalY + 5;
  }

  y = sectionBar(doc, y, 'Transactions', `${rows.length} transaction${rows.length !== 1 ? 's' : ''}`);
  const body = [
    ...opening.map(([ccy, b]) => ['', 'Balance brought forward', '', ccy, '', '', bal(b)]),
    ...rows.map((r) => [day(r.date), dash(r.type), dash(r.reference), dash(r.currency),
      num(r.debit) ? money(r.debit) : '', num(r.credit) ? money(r.credit) : '', bal(r.balance)]),
  ];
  table(doc, {
    startY: y,
    head: [['Date', 'Type', 'Reference', 'Ccy', 'Debit', 'Credit', 'Balance']],
    body: body.length ? body : [[{ content: 'No transactions in this period.', colSpan: 7 }]],
    foot: closing.map(([ccy, b]) => [{ content: `Closing balance (${ccy})`, colSpan: 6 }, { content: bal(b), styles: { halign: 'right' } }]),
    showFoot: 'lastPage',
    footStyles: { fillColor: GREY, textColor: TEXT, fontStyle: 'bold' },
    columnStyles: { 4: { halign: 'right' }, 5: { halign: 'right' }, 6: { halign: 'right' } },
  });

  drawFirstPageHeader(doc, { company: co, logo, title: 'SUPPLIER STATEMENT', subtitle: dash(s.code) });
  drawFooters(doc, {
    company: co, label: `Statement ${dash(s.code)}`, code,
    generatedBy: opts.generatedBy, generatedAt: new Date().toLocaleString('en-GB'),
  });
  return { doc, number };
}