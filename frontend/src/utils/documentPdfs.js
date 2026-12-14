/**
 * Single-document PDFs. Put in src/utils/ (next to pdfCommon.js).
 *
 *   buildSalesOrderPdf({ order, company })                                  -> { doc, number }
 *   buildSupplierInvoicePdf({ invoice, order, loads, company })             -> { doc, number }
 *   buildHaulierInvoicePdf({ invoice, booking, company })                   -> { doc, number }
 *   buildDeliveryNotePdf({ delivery, shipment, lines, compliance, haulier, company }) -> { doc, number }
 *
 * Every builder takes (pack, { generatedBy, logo? }). Each PDF has the logo and company details (first page only), a QR code, a
 * verification code and "Page x of y" on every page, a USED BY / GIVEN TO box, and signature lines where a
 * document is signed. Amounts are shown in the document's own currency.
 */
import autoTable from 'jspdf-autotable';
import {
  BORDER, GREY, MARGIN, MUTED, NAVY, TEXT, checksum, day, drawFirstPageHeader, drawFooters, loadLogo, money, newDoc,
  newNumber, num, pretty, qrImage, qty, sectionBar, stamp, tableStyles, withDetails,
} from './pdfCommon';

/** autoTable, with each column's alignment also applied to its header and footer cells. */
const table = (doc, opts) => autoTable(doc, {
  ...opts,
  didParseCell: (d) => {
    if (d.section !== 'body') {
      const cs = opts.columnStyles && opts.columnStyles[d.column.index];
      if (cs && cs.halign) d.cell.styles.halign = cs.halign;
    }
    if (opts.didParseCell) opts.didParseCell(d);
  },
});

const text = (v) => (v === undefined || v === null || v === '' ? '-' : String(v));
const price = (v) => num(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
const cur = (c, v) => `${c ? `${c} ` : ''}${money(v)}`;

/** Title, reference, status and QR code. Returns the y to continue at. */
const titleBlock = (doc, y, { title, reference, status, extra, qr }) => {
  const W = doc.internal.pageSize.getWidth();
  doc.setFont('helvetica', 'bold'); doc.setFontSize(15); doc.setTextColor(...NAVY);
  doc.text(title, MARGIN, y + 3);
  doc.setFontSize(12); doc.setTextColor(...TEXT);
  doc.text(text(reference), MARGIN, y + 10);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(...MUTED);
  doc.text([status ? `Status: ${pretty(status)}` : '', extra].filter(Boolean).join('   |   '), MARGIN, y + 15);
  doc.addImage(qr, 'PNG', W - MARGIN - 28, y - 2, 28, 28);
  doc.setFontSize(6); doc.text('Scan to check', W - MARGIN - 14, y + 28, { align: 'center' });
  return y + 31;
};

/** Two or three boxes side by side: { heading, lines[] }. */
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

/** Signature lines. boxes = [{ label, name }]. */
const signatureBlock = (doc, y, boxes) => {
  const W = doc.internal.pageSize.getWidth();
  const H = doc.internal.pageSize.getHeight();
  let top = y;
  if (top > H - 15 - 38) { doc.addPage(); top = 30; }
  const gap = 5;
  const w = (W - 2 * MARGIN - gap * (boxes.length - 1)) / boxes.length;
  boxes.forEach((b, i) => {
    const x = MARGIN + i * (w + gap);
    doc.setDrawColor(...BORDER); doc.setLineWidth(0.2); doc.rect(x, top, w, 32, 'S');
    doc.setFont('helvetica', 'bold'); doc.setFontSize(7.5); doc.setTextColor(...NAVY);
    doc.text(b.label.toUpperCase(), x + 2, top + 4.5);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(7.5); doc.setTextColor(...MUTED);
    doc.text(`Name: ${b.name || '..............................'}`, x + 2, top + 22, { maxWidth: w - 4 });
    doc.text('Signature: ........................   Date: ..............', x + 2, top + 28, { maxWidth: w - 4 });
  });
  return top + 36;
};

/** Letterhead on the first page only, then the footer (code and "Page x of y") on every page. */
const finish = (doc, { company, label, code, generatedBy, logo, title, subtitle }) => {
  drawFirstPageHeader(doc, { company, logo, title, subtitle });
  drawFooters(doc, { company, label, code, generatedBy, generatedAt: new Date().toLocaleString('en-GB') });
};

const start = async (company, qrText, opts) => {
  const [logo, qr] = await Promise.all([loadLogo(opts.logo), qrImage(qrText)]);
  const doc = newDoc('portrait');
  return { doc, logo, qr, co: company || {} };
};

const baseTable = (doc, extra = {}) => ({
  ...tableStyles(8), margin: { left: MARGIN, right: MARGIN, top: 28, bottom: 18 }, ...extra,
});

/** Totals block on the right-hand side under a table. rows = [[label, value, bold?]]. */
const totalsTable = (doc, y, rows) => {
  const W = doc.internal.pageSize.getWidth();
  table(doc, {
    ...baseTable(doc), startY: y, theme: 'plain', margin: { left: W - MARGIN - 80, right: MARGIN, top: 28, bottom: 18 },
    body: rows.map((r) => [r[0], r[1]]),
    styles: { font: 'helvetica', fontSize: 8.5, cellPadding: 1.2, textColor: TEXT },
    columnStyles: { 0: { halign: 'left' }, 1: { halign: 'right', fontStyle: 'bold' } },
    didParseCell: (d) => { if (rows[d.row.index][2]) { d.cell.styles.fontStyle = 'bold'; d.cell.styles.fillColor = GREY; } },
  });
  return doc.lastAutoTable.finalY + 4;
};

/* ------------------------------------------------------------------------------------------------ sales order */

export async function buildSalesOrderPdf(pack, opts = {}) {
  const o = pack.order || {};
  const co = withDetails(pack.company || { name: o.company_label || '' });
  const lines = o.lines || [];
  const c = o.currency || '';
  const number = newNumber('SO');
  const customer = text(o.customer_label || o.customer);
  const delivered = lines.reduce((t, l) => t + num(l.delivered_quantity), 0);
  const invoiced = lines.reduce((t, l) => t + num(l.invoiced_quantity), 0);
  const ordered = lines.reduce((t, l) => t + num(l.quantity), 0);
  const code = checksum([o.reference, o.status, o.total, ordered, delivered, o.customer].join('|'));
  const { doc, logo, qr } = await start(co, [`${co.name || ''} - SALES ORDER`, `Order: ${o.reference}`, `Customer: ${customer}`,
    `Ordered: ${qty(ordered)} L`, `Total: ${cur(c, o.total)}`, `Status: ${pretty(o.status)}`, `Code: ${code}`].join('\n'), opts);

  let y = titleBlock(doc, 30, { title: 'SALES ORDER', reference: o.reference, status: o.status, extra: `Order date: ${day(o.order_date)}`, qr });
  y = partyBoxes(doc, y, [
    { heading: 'Seller', lines: [co.name, co.address, [co.phone, co.email].filter(Boolean).join('  |  '), co.tax_pin ? `PIN: ${co.tax_pin}` : ''] },
    { heading: 'Customer', lines: [customer, o.delivery_location ? `Deliver to: ${o.delivery_location}` : ''] },
  ]);
  y = usedByBox(doc, y, `${co.name || 'Company'} (sales, logistics and accounts)`, `${customer} (customer copy)`);

  y = sectionBar(doc, y, 'Order details');
  table(doc, {
    ...baseTable(doc), startY: y, theme: 'grid', body: [
      ['Order date', day(o.order_date), 'Required by', day(o.required_date)],
      ['Delivery location', text(o.delivery_location), 'Delivery terms', text(o.delivery_terms)],
      ['Currency', text(c), 'Payment terms', o.payment_terms_days ? `${o.payment_terms_days} days` : '-'],
      ['Purchase order (fuel source)', text(o.purchase_order_label), 'Contract / quotation', text(o.contract_label || o.quotation_label)],
    ],
    columnStyles: { 0: { fontStyle: 'bold', fillColor: GREY, cellWidth: 40 }, 1: { cellWidth: 56 }, 2: { fontStyle: 'bold', fillColor: GREY, cellWidth: 34 }, 3: { cellWidth: 'auto' } },
  });
  y = doc.lastAutoTable.finalY + 5;

  y = sectionBar(doc, y, 'Products ordered');
  table(doc, {
    ...baseTable(doc), startY: y,
    head: [['Product', 'Litres', 'Unit price', 'Tax', 'Line total', 'Delivered (L)', 'Invoiced (L)']],
    body: lines.map((l) => [text(l.product_label || l.product), qty(l.quantity), price(l.unit_price),
      l.tax_code ? `${l.tax_code} ${num(l.tax_rate)}%` : '-', money(l.line_total), qty(l.delivered_quantity), qty(l.invoiced_quantity)]),
    foot: [['Total', qty(ordered), '', '', '', qty(delivered), qty(invoiced)]],
    footStyles: { fillColor: GREY, textColor: TEXT, fontStyle: 'bold' },
    columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right' }, 6: { halign: 'right' } },
  });
  y = doc.lastAutoTable.finalY + 3;
  y = totalsTable(doc, y, [['Subtotal', cur(c, o.subtotal)], ['Tax', cur(c, o.tax_total)], ['Order total', cur(c, o.total), true]]);

  if (o.notes) {
    y = sectionBar(doc, y, 'Notes', '', 20);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(...TEXT);
    const t = doc.splitTextToSize(String(o.notes), 180); doc.text(t, MARGIN, y + 2); y += t.length * 4 + 6;
  }
  y = signatureBlock(doc, y + 4, [{ label: `Accepted for ${customer}`, name: '' }, { label: `For ${co.name || 'the company'}`, name: '' }]);

  finish(doc, { company: co, label: `Sales order ${text(o.reference)}`, code, logo, title: 'SALES ORDER', subtitle: text(o.reference), generatedBy: opts.generatedBy });
  return { doc, number };
}

/* --------------------------------------------------------------------------------------------- supplier invoice */

export async function buildSupplierInvoicePdf(pack, opts = {}) {
  const i = pack.invoice || {};
  const po = pack.order || null;
  const loads = pack.loads || [];
  const co = withDetails(pack.company || { name: i.company_label || '' });
  const lines = i.lines || [];
  const c = i.currency || (po && po.currency) || '';
  const number = newNumber('SINV');
  const supplier = text(i.supplier_label || i.supplier);
  const paid = num(i.amount_paid);
  const credited = num(i.amount_credited);
  const outstanding = i.outstanding !== undefined && i.outstanding !== null ? num(i.outstanding)
    : (i.status === 'DRAFT' ? num(i.total) : num(i.total) - paid - credited);
  const invoicedL = lines.reduce((t, l) => t + num(l.quantity), 0);
  const receivedL = loads.reduce((t, r) => t + num(r.litres), 0);
  const auto = /^AUTO-/i.test(i.supplier_invoice_no || '');
  const code = checksum([i.reference, i.supplier_invoice_no, i.status, i.total, paid, invoicedL, i.match_status].join('|'));
  const { doc, logo, qr } = await start(co, [`${co.name || ''} - SUPPLIER INVOICE`, `Ref: ${i.reference}`,
    `Supplier invoice no: ${i.supplier_invoice_no}`, `Supplier: ${supplier}`, `Total: ${cur(c, i.total)}`,
    `Outstanding: ${cur(c, outstanding)}`, `Status: ${pretty(i.status)}`, `Code: ${code}`].join('\n'), opts);

  let y = titleBlock(doc, 30, { title: 'SUPPLIER INVOICE', reference: i.reference, status: i.status,
    extra: `Supplier invoice no: ${text(i.supplier_invoice_no)}`, qr });
  y = partyBoxes(doc, y, [
    { heading: 'Issued by (supplier)', lines: [supplier] },
    { heading: 'Received by', lines: [co.name, co.address, co.tax_pin ? `PIN: ${co.tax_pin}` : ''] },
  ]);
  y = usedByBox(doc, y, `${co.name || 'Company'} (procurement and accounts: matching, posting, payment)`, `${supplier} (their invoice; payment advice goes to them)`);

  y = sectionBar(doc, y, 'Invoice details');
  table(doc, {
    ...baseTable(doc), startY: y, theme: 'grid', body: [
      ['Our reference', text(i.reference), 'Supplier invoice no', text(i.supplier_invoice_no)],
      ['Invoice date', day(i.invoice_date), 'Due date', day(i.due_date)],
      ['Purchase order', text(i.purchase_order_label || (po && po.reference)), 'Currency', text(c)],
      ['Match with order and receipts', pretty(i.match_status), 'Match notes', text(i.match_notes)],
    ],
    columnStyles: { 0: { fontStyle: 'bold', fillColor: GREY, cellWidth: 42 }, 1: { cellWidth: 54 }, 2: { fontStyle: 'bold', fillColor: GREY, cellWidth: 34 }, 3: { cellWidth: 'auto' } },
  });
  y = doc.lastAutoTable.finalY + 5;
  if (auto) {
    doc.setFont('helvetica', 'italic'); doc.setFontSize(7); doc.setTextColor(...MUTED);
    doc.text('The invoice number above was generated by the system. It is the company reference for this supplier charge.', MARGIN, y);
    y += 5;
  }

  y = sectionBar(doc, y, 'Invoice lines');
  table(doc, {
    ...baseTable(doc), startY: y,
    head: [['Product', 'Litres invoiced', 'Unit price', 'Tax', 'Line total']],
    body: lines.map((l) => [text(l.product_label || l.product), qty(l.quantity), price(l.unit_price),
      l.tax_code ? `${l.tax_code} ${num(l.tax_rate)}%` : '-', money(l.line_total)]),
    columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 4: { halign: 'right' } },
  });
  y = doc.lastAutoTable.finalY + 3;
  const totals = [['Subtotal', cur(c, i.subtotal)], ['Tax', cur(c, i.tax_total)], ['Invoice total', cur(c, i.total), true]];
  if (i.status !== 'DRAFT') {
    totals.push(['Paid', cur(c, paid)]);
    if (credited) totals.push(['Credits', cur(c, credited)]);
    totals.push(['Still owed to supplier', cur(c, outstanding), true]);
  }
  y = totalsTable(doc, y, totals);

  if (loads.length) {
    y = sectionBar(doc, y, 'Fuel received against this order', `Invoiced ${qty(invoicedL)} L, received ${qty(receivedL)} L`, 40);
    table(doc, {
      ...baseTable(doc), startY: y,
      head: [['Load', 'Date', 'Truck', 'Delivery note', 'Went to', 'Litres']],
      body: loads.map((r) => [text(r.reference), day(r.date), text(r.truck), text(r.delivery_note),
        r.direct ? `Customer ${r.shipment_reference || ''}`.trim() : `Tank ${r.tank_code || ''}`.trim(), qty(r.litres)]),
      foot: [['Total received', '', '', '', '', qty(receivedL)]], footStyles: { fillColor: GREY, textColor: TEXT, fontStyle: 'bold' },
      columnStyles: { 5: { halign: 'right' } },
    });
    y = doc.lastAutoTable.finalY + 4;
  }
  y = signatureBlock(doc, y + 2, [{ label: 'Checked by (procurement)', name: '' }, { label: 'Approved by (accounts)', name: '' }]);

  finish(doc, { company: co, label: `Supplier invoice ${text(i.reference)}`, code, logo, title: 'SUPPLIER INVOICE', subtitle: text(i.reference), generatedBy: opts.generatedBy });
  return { doc, number };
}

/* --------------------------------------------------------------------------------------------- haulier invoice */

export async function buildHaulierInvoicePdf(pack, opts = {}) {
  const i = pack.invoice || {};
  const b = pack.booking || {};
  const co = withDetails(pack.company || { name: i.company_label || '' });
  const c = i.currency || b.currency || '';
  const number = newNumber('HINV');
  const haulier = text(i.transporter_label || i.transporter || b.transporter_label);
  const draft = i.status === 'DRAFT';
  const costs = (i.costs_taken_out || []).map((x) => ({ ...x, take: draft ? num(x.amount) : num(x.deducted_amount) }));
  const costTotal = costs.reduce((t, x) => t + x.take, 0);
  const paid = num(i.amount_paid);
  const credited = num(i.amount_credited);
  const otherCredit = draft ? 0 : Math.max(credited - costTotal, 0);
  const netPayable = num(i.total) - costTotal - otherCredit;
  const stillToPay = draft ? netPayable : (i.outstanding !== undefined && i.outstanding !== null ? num(i.outstanding) : netPayable - paid);
  const code = checksum([i.reference, i.invoice_no, i.status, i.total, costTotal, paid, stillToPay].join('|'));
  const { doc, logo, qr } = await start(co, [`${co.name || ''} - HAULIER INVOICE`, `Ref: ${i.reference}`, `Invoice no: ${i.invoice_no}`,
    `Transporter: ${haulier}`, `Hire charge: ${cur(c, i.total)}`, `Costs we paid: ${cur(c, costTotal)}`,
    `Still to pay: ${cur(c, stillToPay)}`, `Status: ${pretty(i.status)}`, `Code: ${code}`].join('\n'), opts);

  let y = titleBlock(doc, 30, { title: 'HAULIER INVOICE', reference: i.reference, status: i.status, extra: `Invoice no: ${text(i.invoice_no)}`, qr });
  y = partyBoxes(doc, y, [
    { heading: 'Issued by (haulier)', lines: [haulier, b.driver_name ? `Driver: ${b.driver_name}` : ''] },
    { heading: 'Paid by', lines: [co.name, co.address, co.tax_pin ? `PIN: ${co.tax_pin}` : ''] },
  ]);
  y = usedByBox(doc, y, `${co.name || 'Company'} (logistics and accounts: hire cost, deductions, payment)`, `${haulier} (their invoice; payment advice goes to them)`);

  y = sectionBar(doc, y, 'Invoice and trip');
  table(doc, {
    ...baseTable(doc), startY: y, theme: 'grid', body: [
      ['Our reference', text(i.reference), 'Haulier invoice no', text(i.invoice_no)],
      ['Invoice date', day(i.invoice_date), 'Due date', day(i.due_date)],
      ['Booking', text(i.booking_label || b.reference), 'Shipment', text(b.shipment_label)],
      ['Truck', text(b.truck_label || b.truck_registration), 'Driver', text(b.driver_name)],
      ['Route', [b.origin, b.destination].filter(Boolean).join(' to ') || '-', 'Fuel carried', b.quantity ? `${qty(b.quantity)} L` : '-'],
      ['Charged', b.rate_basis ? `${pretty(b.rate_basis)} at ${price(b.contracted_rate)}` : '-', 'Currency', text(c)],
    ],
    columnStyles: { 0: { fontStyle: 'bold', fillColor: GREY, cellWidth: 34 }, 1: { cellWidth: 62 }, 2: { fontStyle: 'bold', fillColor: GREY, cellWidth: 34 }, 3: { cellWidth: 'auto' } },
  });
  y = doc.lastAutoTable.finalY + 5;

  y = sectionBar(doc, y, 'How much we pay the haulier');
  table(doc, {
    ...baseTable(doc), startY: y, theme: 'grid',
    head: [['Item', 'Amount']],
    body: [
      ['Hire charge (subtotal)', cur(c, i.subtotal)],
      ...(num(i.tax_total) ? [['Tax', cur(c, i.tax_total)]] : []),
      ['Invoice total', cur(c, i.total)],
      ...costs.map((x) => [`Less: ${text(x.reference)} ${pretty(x.category)} (we paid this for the truck)`, `-${money(x.take)}`]),
      ...(otherCredit ? [['Less: other credits', `-${money(otherCredit)}`]] : []),
      ['Net payable to the haulier', cur(c, netPayable)],
      ...(draft ? [] : [['Less: paid to the haulier', `-${money(paid)}`]]),
      ['Still to pay', cur(c, stillToPay)],
    ],
    columnStyles: { 1: { halign: 'right', cellWidth: 45 } },
    didParseCell: (d) => {
      const lbl = String(d.row.raw && d.row.raw[0]);
      if (d.section === 'body' && /^(Invoice total|Net payable|Still to pay)/.test(lbl)) { d.cell.styles.fontStyle = 'bold'; d.cell.styles.fillColor = GREY; }
    },
  });
  y = doc.lastAutoTable.finalY + 3;
  doc.setFont('helvetica', 'italic'); doc.setFontSize(7); doc.setTextColor(...MUTED);
  doc.text(draft ? 'Draft: the costs listed will be taken off when the invoice is posted.'
    : 'The costs we paid for the truck are taken off the hire charge, so they are not paid to the haulier twice.', MARGIN, y + 2);
  y = signatureBlock(doc, y + 8, [{ label: 'Checked by (logistics)', name: '' }, { label: 'Approved by (accounts)', name: '' }]);

  finish(doc, { company: co, label: `Haulier invoice ${text(i.reference)}`, code, logo, title: 'HAULIER INVOICE', subtitle: text(i.reference), generatedBy: opts.generatedBy });
  return { doc, number };
}

/* ------------------------------------------------------------------------------------------------ delivery note */

export async function buildDeliveryNotePdf(pack, opts = {}) {
  const d = pack.delivery || {};
  const sh = pack.shipment || {};
  const comp = pack.compliance || {};
  const hb = pack.haulier && pack.haulier.booking ? pack.haulier : null;
  const co = withDetails(pack.company || { name: sh.company_label || '' });
  const hired = sh.truck_ownership === 'HIRED';
  const line = (pack.lines || [])[0] || {};
  const noteNo = d.delivery_note_no || d.reference;
  const number = newNumber('DNOTE');
  const customer = text(sh.customer_label);
  const automatic = /^automatic/i.test(d.received_by || '');
  const receiver = automatic ? '' : (d.received_by || '');
  const truck = hired ? (comp.hired_truck && comp.hired_truck.registration_number) : ((comp.vehicle && comp.vehicle.registration_number) || sh.vehicle_label);
  const driverName = hired
    ? ((comp.hired_truck && comp.hired_truck.driver_name) || (hb && hb.booking.driver && hb.booking.driver.name) || '')
    : ((comp.driver && comp.driver.full_name) || sh.driver_label || '');
  const driverPhone = hired
    ? ((comp.hired_truck && comp.hired_truck.driver_phone) || (hb && hb.booking.driver && hb.booking.driver.phone) || '')
    : ((comp.driver && comp.driver.phone) || '');
  const haulier = hired ? ((comp.transporter && comp.transporter.name) || sh.transporter_label) : '';
  const loadedL = num(line.loaded_quantity || sh.loading_quantity);
  const code = checksum([d.reference, noteNo, sh.reference, d.delivered_quantity, d.delivery_date, d.status, truck].join('|'));
  const { doc, logo, qr } = await start(co, [`${co.name || ''} - DELIVERY NOTE`, `Note: ${noteNo}`, `Shipment: ${sh.reference}`,
    `Customer: ${customer}`, `Product: ${sh.product_label || ''}`, `Delivered: ${qty(d.delivered_quantity)} L`,
    `Date: ${day(d.delivery_date)}`, `Truck: ${text(truck)}`, `Code: ${code}`].join('\n'), opts);

  let y = titleBlock(doc, 30, { title: 'DELIVERY NOTE', reference: noteNo, status: d.status,
    extra: `Shipment: ${text(sh.reference)}   |   Date: ${day(d.delivery_date)}`, qr });
  y = partyBoxes(doc, y, [
    { heading: 'Delivered by', lines: [co.name, co.address, [co.phone, co.email].filter(Boolean).join('  |  '), `From: ${text(sh.origin || sh.depot_label)}`] },
    { heading: 'Delivered to', lines: [customer, `Place: ${text(sh.destination)}`, sh.delivery_address ? sh.delivery_address : '',
      receiver ? `Received by: ${receiver}${d.receiver_contact ? ` (${d.receiver_contact})` : ''}` : ''] },
  ]);
  y = usedByBox(doc, y, `${co.name || 'Company'} (dispatch, accounts and the sales invoice)`, `${customer} (receiver's copy), driver (copy returned signed)`);

  y = sectionBar(doc, y, 'Truck and driver');
  table(doc, {
    ...baseTable(doc), startY: y, theme: 'grid', body: [
      ['Truck', text(truck), 'Driver', text(driverName)],
      ['Driver phone', text(driverPhone), 'Haulier', hired ? text(haulier) : 'Our own truck'],
    ],
    columnStyles: { 0: { fontStyle: 'bold', fillColor: GREY, cellWidth: 34 }, 1: { cellWidth: 62 }, 2: { fontStyle: 'bold', fillColor: GREY, cellWidth: 34 }, 3: { cellWidth: 'auto' } },
  });
  y = doc.lastAutoTable.finalY + 5;

  y = sectionBar(doc, y, 'Fuel delivered');
  table(doc, {
    ...baseTable(doc), startY: y, theme: 'grid',
    head: [['Product', 'Loaded (L)', 'Delivered (L)', 'Shortage (L)', 'Shortage %']],
    body: [[text(sh.product_label), qty(loadedL), qty(d.delivered_quantity), qty(d.shortage_litres), `${num(d.shortage_pct).toFixed(3)}%`]],
    styles: { ...tableStyles(9).styles, fontSize: 9, fontStyle: 'bold', halign: 'right' },
    columnStyles: { 0: { halign: 'left' } },
  });
  y = doc.lastAutoTable.finalY + 3;
  table(doc, {
    ...baseTable(doc), startY: y, theme: 'grid', body: [
      ['Shipment', text(sh.reference), 'Sales order', text(sh.sales_order_label)],
      ['Delivery date', day(d.delivery_date), 'Last delivery of this shipment', d.is_final ? 'Yes' : 'No'],
      ['Temperature', d.temperature_c ? `${d.temperature_c} C` : '-', 'Density', d.density ? String(d.density) : '-'],
      ['Notes', text(d.notes), 'Recorded', stamp(d.created_at)],
    ],
    columnStyles: { 0: { fontStyle: 'bold', fillColor: GREY, cellWidth: 34 }, 1: { cellWidth: 62 }, 2: { fontStyle: 'bold', fillColor: GREY, cellWidth: 40 }, 3: { cellWidth: 'auto' } },
  });
  y = doc.lastAutoTable.finalY + 5;
  doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(...TEXT);
  const decl = 'The receiver confirms the litres shown above were received in good order. Any difference must be written on this note before it is signed.';
  const dl = doc.splitTextToSize(decl, 180); doc.text(dl, MARGIN, y); y += dl.length * 4 + 4;
  y = signatureBlock(doc, y, [{ label: 'Driver', name: driverName }, { label: `Receiver (${customer})`, name: receiver }, { label: `${co.name || 'Company'} stamp`, name: '' }]);

  finish(doc, { company: co, label: `Delivery note ${text(noteNo)}`, code, logo, title: 'DELIVERY NOTE', subtitle: text(noteNo), generatedBy: opts.generatedBy });
  return { doc, number };
}