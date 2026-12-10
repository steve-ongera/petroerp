/**
 * The complete record of ONE shipment as a PDF, for keeping offline. Put in src/utils/.
 *
 *   buildShipmentFilePdf(pack, { generatedBy, logo? }) -> { doc, number }
 *
 * pack = { shipment, lines, deliveries, documents, history, compliance, haulier, settlement }
 * (everything the shipment page already loads, plus the settlement pack and the haulier statement). Amounts are in the
 * shipment's own currency (USD); the company-currency columns are left out.
 *
 * Sections: summary + result, parties, truck and driver, products and loading, deliveries, haulier, invoices,
 * cash, costs and how the result is worked out, DOCUMENT REGISTER (who used each document and who it was given to),
 * status history, signatures. Every page has the logo, a QR code on the first page and a verification code.
 */
import autoTable from 'jspdf-autotable';
import {
  BORDER, GREY, MARGIN, MUTED, NAVY, TEXT, checksum, dash, day, drawFooters, drawHeader, loadLogo, money, newDoc,
  newNumber, num, pretty, qrImage, qty, sectionBar, stamp, tableStyles, withDetails,
} from './pdfCommon';

const DOC_TYPE_LABEL = {
  SALES_ORDER: 'Sales order', STOCK_REFERENCE: 'Purchase / stock reference', DELIVERY_NOTE: 'Delivery note',
  INVOICE: 'Invoice', VEHICLE_COMPLIANCE: 'Vehicle compliance document', DRIVER_DOCUMENT: 'Driver document',
  COMMERCIAL_INVOICE: 'Commercial invoice (export)', CERTIFICATE_OF_ORIGIN: 'Certificate of origin',
  TRANSIT_DOC: 'Transit document', EXPORT_DECLARATION: 'Export declaration', IMPORT_DOC: 'Import document',
  POD: 'Proof of delivery', PHOTO: 'Photo', OTHER: 'Other supporting document',
};

/** Who uses a kind of document and who it is given to (or held by). */
const partiesOf = (type, who) => {
  const company = who.company;
  switch (type) {
    case 'SALES_ORDER': return [`${company} (sales)`, who.customer];
    case 'PURCHASE_ORDER': case 'STOCK_REFERENCE': return [`${company} (procurement)`, who.supplier];
    case 'BOOKING': return [`${company} (logistics)`, `${who.haulier}; driver ${who.driver}`];
    case 'DELIVERY': case 'DELIVERY_NOTE': return [company, `${who.receiver} (for ${who.customer})`];
    case 'POD': return [`${company}; ${who.customer}`, `${who.customer} (signed by ${who.receiver})`];
    case 'SALES_INVOICE': case 'INVOICE': return [`${company} (accounts)`, who.customer];
    case 'SUPPLIER_INVOICE': return [`${company} (accounts)`, `${who.supplier} (issued by)`];
    case 'HAULIER_INVOICE': return [`${company} (accounts)`, `${who.haulier} (issued by)`];
    case 'VEHICLE_COMPLIANCE': return [`${who.driver}; ${company} (dispatch check)`, who.haulier !== '-' ? who.haulier : company];
    case 'DRIVER_DOCUMENT': return [`${company} (dispatch check)`, who.driver];
    case 'COMMERCIAL_INVOICE': case 'CERTIFICATE_OF_ORIGIN': case 'TRANSIT_DOC': case 'EXPORT_DECLARATION': case 'IMPORT_DOC':
      return [`${company}; border and customs`, `Customs authority; ${who.driver}`];
    case 'COST_SHEET': case 'SETTLEMENT': return [`${company} (management and accounts)`, 'Internal only'];
    case 'PHOTO': return [company, 'Internal record'];
    default: return [company, '-'];
  }
};

const text = (v) => (v === undefined || v === null || v === '' ? '-' : String(v));

export async function buildShipmentFilePdf(pack, opts = {}) {
  const sh = pack.shipment || {};
  const st = pack.settlement || {};
  const co = withDetails(st.company || { name: sh.company_label || '' });
  const fin = st.computation || null;
  const ccy = (fin && fin.currency) || sh.currency || (st.shipment && st.shipment.currency) || '';
  const usd = (v) => `${ccy} ${money(v)}`.trim();
  const lines = pack.lines || [];
  const deliveries = (pack.deliveries || []).filter((d) => d.status !== 'REJECTED');
  const docs = pack.documents || [];
  const history = pack.history || [];
  const comp = pack.compliance || {};
  const hb = pack.haulier && pack.haulier.booking ? pack.haulier : null;
  const hired = sh.truck_ownership === 'HIRED';

  const number = newNumber('SHIPFILE');
  const generatedAt = new Date().toLocaleString('en-GB');
  const loaded = lines.reduce((t, l) => t + num(l.loaded_quantity), 0);
  const delivered = deliveries.filter((d) => d.status === 'APPROVED').reduce((t, d) => t + num(d.delivered_quantity), 0);
  const lastDelivery = deliveries[deliveries.length - 1];

  // who is who (used for the document register and the parties table)
  const driverObj = hired
    ? { name: comp.hired_truck && comp.hired_truck.driver_name || (hb && hb.booking.driver && hb.booking.driver.name) || '',
      phone: comp.hired_truck && comp.hired_truck.driver_phone || (hb && hb.booking.driver && hb.booking.driver.phone) || '', licence: (hb && hb.booking.driver && hb.booking.driver.licence) || '' }
    : { name: (comp.driver && comp.driver.full_name) || sh.driver_label || '', phone: (comp.driver && comp.driver.phone) || '',
      licence: comp.driver && comp.driver.licence_number ? `${comp.driver.licence_number}${comp.driver.licence_expiry ? ` (expires ${comp.driver.licence_expiry})` : ''}` : '' };
  const who = {
    company: co.name || 'Company',
    customer: text(sh.customer_label || (st.shipment && st.shipment.customer)),
    supplier: text(sh.supplier_label || (st.shipment && st.shipment.supplier)),
    haulier: hired ? text((comp.transporter && comp.transporter.name) || sh.transporter_label) : '-',
    driver: text(driverObj.name),
    receiver: /^automatic/i.test((lastDelivery && lastDelivery.received_by) || '') ? 'Customer representative (not named)' : text(lastDelivery && lastDelivery.received_by),
  };

  const code = checksum([sh.reference, sh.status, sh.quantity, loaded, delivered, fin && fin.revenue, fin && fin.total_cost,
    fin && fin.profit, (st.documents || []).map((d) => `${d.number}:${d.total}`).join(',')].join('|'));
  const qrText = [`${co.name || ''} - SHIPMENT FILE`, `Shipment: ${sh.reference}`, `Status: ${pretty(sh.status)}`,
    `Customer: ${who.customer}`, `Product: ${sh.product_label || ''} ${qty(sh.quantity)} L`,
    `Delivered: ${qty(delivered)} L`, fin ? `Profit: ${usd(fin.profit)}` : '', `File: ${number}`, `Code: ${code}`,
    `By: ${opts.generatedBy || '-'}`, `Issued: ${new Date().toISOString()}`].filter(Boolean).join('\n');
  const [logo, qr] = await Promise.all([loadLogo(opts.logo), qrImage(qrText)]);

  const doc = newDoc('portrait');
  const W = doc.internal.pageSize.getWidth();
  const base = { ...tableStyles(7.5), margin: { left: MARGIN, right: MARGIN, top: 28, bottom: 18 } };
  let y = 30;
  const after = (gap = 4) => { y = doc.lastAutoTable.finalY + gap; };

  // ------------------------------------------------------------------ title block with QR
  doc.setFont('helvetica', 'bold'); doc.setFontSize(15); doc.setTextColor(...NAVY);
  doc.text('SHIPMENT FILE', MARGIN, y + 3);
  doc.setFontSize(12); doc.setTextColor(...TEXT);
  doc.text(text(sh.reference), MARGIN, y + 10);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(...MUTED);
  doc.text(`Status: ${pretty(sh.status)}   |   File no: ${number}`, MARGIN, y + 15);
  doc.addImage(qr, 'PNG', W - MARGIN - 30, y - 2, 30, 30);
  doc.setFontSize(6); doc.text('Scan to check', W - MARGIN - 15, y + 30, { align: 'center' });
  y += 19;

  // result boxes
  if (fin) {
    autoTable(doc, {
      ...base, startY: y, margin: { ...base.margin, right: MARGIN + 34 },
      head: [['Revenue', 'Total cost', 'Profit', 'Margin', 'Cost per litre']],
      body: [[usd(fin.revenue), usd(fin.total_cost), usd(fin.profit), `${num(fin.margin_pct).toFixed(2)}%`,
        `${ccy} ${num(fin.cost_per_litre).toFixed(4)}`]],
      styles: { ...base.styles, halign: 'center', fontSize: 8.5, fontStyle: 'bold' }, headStyles: { ...base.headStyles, fontSize: 7 },
    });
    after(6);
  } else { y += 4; }
  y = Math.max(y, 62);

  // ------------------------------------------------------------------ 1 shipment
  y = sectionBar(doc, y, '1. The shipment', pretty(sh.shipment_type));
  autoTable(doc, {
    ...base, startY: y, theme: 'grid',
    body: [
      ['Product', text(sh.product_label), 'Quantity ordered', `${qty(sh.quantity)} L`],
      ['Loaded', `${qty(loaded)} L`, 'Delivered', `${qty(delivered)} L`],
      ['Sales order', text(sh.sales_order_label), 'Purchase order', text(sh.purchase_order_label)],
      ['Supply', sh.supply_source === 'DIRECT' ? 'Straight from supplier to customer' : 'From our tank', 'Loading depot / tank',
        `${text(sh.depot_label)}${sh.loading_tank_label ? ` / ${sh.loading_tank_label}` : ''}`],
      ['Dispatch location', text(sh.origin), 'Destination', text(sh.destination)],
      ['Planned dispatch', day(sh.planned_dispatch_date || sh.loading_date), 'Expected delivery', stamp(sh.expected_delivery)],
      ['Dispatched', stamp(sh.dispatched_at), 'Actual delivery', stamp(sh.actual_delivery)],
      ['Selling price / L', usd(sh.selling_price), 'Purchase price / L', usd(sh.purchase_price)],
    ],
    columnStyles: { 0: { fontStyle: 'bold', fillColor: GREY, cellWidth: 30 }, 1: { cellWidth: 60 }, 2: { fontStyle: 'bold', fillColor: GREY, cellWidth: 34 } },
  });
  after();

  // ------------------------------------------------------------------ 2 parties
  y = sectionBar(doc, y, '2. Parties and contacts', 'who is involved');
  const parties = [
    ['Company (us)', who.company, [co.address, co.phone, co.email, co.tax_pin && `PIN ${co.tax_pin}`].filter(Boolean).join('; ')],
    ['Customer', who.customer, text(sh.consignee && `Consignee: ${sh.consignee}`).replace(/^-$/, '')],
    ['Supplier', who.supplier, ''],
    ...(hired ? [['Haulier (transporter)', who.haulier, hb ? `Booking ${hb.booking.reference}; truck ${hb.booking.truck}` : '']] : []),
    ['Driver', who.driver, [driverObj.phone && `Tel ${driverObj.phone}`, driverObj.licence && `Licence ${driverObj.licence}`].filter(Boolean).join('; ')],
    ['Truck', text(hired ? (comp.hired_truck && comp.hired_truck.registration_number) : (comp.vehicle && comp.vehicle.registration_number) || sh.vehicle_label),
      hired ? `Hired; capacity ${qty(comp.hired_truck && comp.hired_truck.capacity)} L` : 'Our own truck'],
    ['Received by (customer)', who.receiver, lastDelivery ? [lastDelivery.receiver_contact && `Tel ${lastDelivery.receiver_contact}`, lastDelivery.delivery_note_no && `Delivery note ${lastDelivery.delivery_note_no}`].filter(Boolean).join('; ') : ''],
  ];
  autoTable(doc, {
    ...base, startY: y, head: [['Role', 'Name', 'Details']], body: parties.map((r) => r.map((c) => text(c))),
    columnStyles: { 0: { fontStyle: 'bold', cellWidth: 38 }, 1: { cellWidth: 55 } },
  });
  after();

  // ------------------------------------------------------------------ 3 products and loading
  y = sectionBar(doc, y, '3. Products and loading');
  autoTable(doc, {
    ...base, startY: y, head: [['Product', 'Source', 'Ordered (L)', 'Loaded (L)', 'Purchase / L', 'Selling / L']],
    body: lines.length ? lines.map((l) => [text(l.product_label || l.product), sh.supply_source === 'DIRECT' ? 'Supplier' : text(l.tank_label),
      qty(l.quantity), qty(l.loaded_quantity), usd(l.purchase_price), usd(l.selling_price)]) : [['No lines', '', '', '', '', '']],
    columnStyles: { 2: { halign: 'right' }, 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right' } },
  });
  after();

  // ------------------------------------------------------------------ 4 deliveries
  y = sectionBar(doc, y, '4. Deliveries to the customer', `${deliveries.length} record${deliveries.length === 1 ? '' : 's'}`);
  autoTable(doc, {
    ...base, startY: y, head: [['Reference', 'Date', 'Litres', 'Shortage', 'Received by', 'Contact', 'Delivery note', 'Status']],
    body: deliveries.length ? deliveries.map((d) => [text(d.reference), day(d.delivery_date), qty(d.delivered_quantity),
      num(d.shortage_litres) ? `${qty(d.shortage_litres)} L (${num(d.shortage_pct).toFixed(2)}%)` : '-', text(d.received_by),
      text(d.receiver_contact), text(d.delivery_note_no), pretty(d.status)]) : [['None yet', '', '', '', '', '', '', '']],
    columnStyles: { 2: { halign: 'right' } },
  });
  after();

  // ------------------------------------------------------------------ 5 haulier
  if (hired && hb) {
    y = sectionBar(doc, y, '5. Hired truck: what we pay the haulier', `${hb.booking.reference} | ${hb.booking.transporter}`, 40);
    autoTable(doc, {
      ...base, startY: y, theme: 'grid',
      body: [
        ['Hire charge (invoice)', `${hb.currency} ${money(hb.hire_charge)}`, 'Costs we paid, taken out', `${hb.currency} ${money(hb.taken_out)}`],
        ['Paid to the haulier', `${hb.currency} ${money(hb.paid)}`, 'Still to pay', `${hb.currency} ${money(Math.max(num(hb.to_pay), 0))}`],
      ],
      columnStyles: { 0: { fontStyle: 'bold', fillColor: GREY, cellWidth: 40 }, 2: { fontStyle: 'bold', fillColor: GREY, cellWidth: 44 } },
    });
    after(2);
    if ((hb.items || []).length) {
      autoTable(doc, {
        ...base, startY: y, head: [['Date', 'Reference', 'Cost taken out of the hire', 'Amount', 'Status']],
        body: hb.items.map((i) => [day(i.date), text(i.reference), `${text(i.category)}${i.description ? `: ${i.description}` : ''}`,
          `${hb.currency} ${money(i.amount)}`, pretty(i.status)]),
        columnStyles: { 3: { halign: 'right' } },
      });
      after();
    }
  }

  // ------------------------------------------------------------------ 6 invoices
  const sdocs = st.documents || [];
  y = sectionBar(doc, y, '6. Invoices', `${sdocs.length} document${sdocs.length === 1 ? '' : 's'}`);
  autoTable(doc, {
    ...base, startY: y, head: [['Document', 'Number', 'Party', 'Date', 'Total', 'Paid', 'Outstanding', 'Status']],
    body: sdocs.length ? sdocs.map((d) => [text(d.label), text(d.number), text(d.party), day(d.date), `${d.currency} ${money(d.total)}`,
      money(d.paid), money(d.outstanding), pretty(d.status)]) : [['No invoices', '', '', '', '', '', '', '']],
    columnStyles: { 4: { halign: 'right' }, 5: { halign: 'right' }, 6: { halign: 'right' } },
  });
  after();

  // ------------------------------------------------------------------ 7 cash
  const cash = (st.cash || []).filter((c) => c.counts !== false);
  y = sectionBar(doc, y, '7. Cash received and paid', `${cash.length} movement${cash.length === 1 ? '' : 's'}`);
  autoTable(doc, {
    ...base, startY: y, head: [['Direction', 'Date', 'Reference', 'Method', 'Account', 'For document', 'Amount']],
    body: cash.length ? cash.map((c) => [c.direction === 'RECEIPT' ? 'Received' : 'Paid', day(c.date), text(c.reference), pretty(c.method),
      text(c.account), text(c.document), `${c.currency} ${money(c.amount)}`]) : [['No cash has moved yet', '', '', '', '', '', '']],
    columnStyles: { 6: { halign: 'right' } },
  });
  after(2);
  (st.cash_summary || []).forEach((s) => {
    doc.setFont('helvetica', 'bold'); doc.setFontSize(7.5); doc.setTextColor(...TEXT);
    doc.text(`Net cash (${s.currency}) = received ${money(s.received)} - paid ${money(s.paid)} = ${money(s.net)}`, W - MARGIN, y + 3, { align: 'right' });
    y += 4;
  });
  y += 3;

  // ------------------------------------------------------------------ 8 costs and result
  y = sectionBar(doc, y, '8. How the result is worked out', ccy ? `in ${ccy}` : '', 40);
  if (fin) {
    autoTable(doc, {
      ...base, startY: y, head: [['Section', 'Item', 'Source', 'Status', 'Amount']],
      body: fin.rows.map((r) => [text(r.section), text(r.item), text(r.source), r.status ? pretty(r.status) : '-', money(r.amount)]),
      foot: [[{ content: 'Total cost', colSpan: 4 }, money(fin.total_cost)],
        [{ content: `Profit = revenue ${money(fin.revenue)} - total cost (${num(fin.margin_pct).toFixed(2)}%)`, colSpan: 4 }, money(fin.profit)],
        [{ content: `Cost per litre = total cost / ${qty(fin.litres)} L`, colSpan: 4 }, num(fin.cost_per_litre).toFixed(4)]],
      footStyles: { fillColor: GREY, textColor: TEXT, fontStyle: 'bold' }, showFoot: 'lastPage',
      columnStyles: { 4: { halign: 'right' } },
    });
    after();
    (st.warnings || []).concat(st.notes || []).forEach((t) => {
      doc.setFont('helvetica', 'italic'); doc.setFontSize(6.5); doc.setTextColor(...MUTED);
      const parts = doc.splitTextToSize(`Note: ${t}`, W - 2 * MARGIN);
      doc.text(parts, MARGIN, y); y += parts.length * 3 + 1;
    });
    y += 2;
  } else { doc.setFontSize(8); doc.text('The money statement could not be calculated.', MARGIN, y + 3); y += 8; }

  // ------------------------------------------------------------------ 9 document register
  y = sectionBar(doc, y, '9. Document register', 'who uses each document and who it was given to', 40);
  const register = [];
  const add = (kind, label, ref, date) => { const [used, given] = partiesOf(kind, who); register.push([label, text(ref), day(date), used, given]); };
  if (sh.sales_order_label) add('SALES_ORDER', 'Sales order', sh.sales_order_label);
  if (sh.purchase_order_label) add('PURCHASE_ORDER', 'Purchase order', sh.purchase_order_label);
  if (hired && hb) add('BOOKING', 'Transport booking', hb.booking.reference, hb.booking.booking_date);
  deliveries.forEach((d) => add('DELIVERY', 'Delivery record', d.reference, d.delivery_date));
  sdocs.forEach((d) => add(d.kind === 'SALES' || /sales/i.test(d.label) ? 'SALES_INVOICE' : /haulier|transport/i.test(d.label) ? 'HAULIER_INVOICE' : 'SUPPLIER_INVOICE',
    d.label, d.number, d.date));
  docs.forEach((d) => add(d.doc_type, DOC_TYPE_LABEL[d.doc_type] || pretty(d.doc_type), d.number || d.notes, d.created_at));
  add('COST_SHEET', 'Cost sheet and settlement pack', sh.reference, new Date().toISOString());
  autoTable(doc, {
    ...base, startY: y, head: [['Document', 'Number', 'Date', 'Used by', 'Given to / held by']], body: register,
    columnStyles: { 0: { cellWidth: 38 }, 1: { cellWidth: 36 }, 2: { cellWidth: 20 } },
  });
  after();

  // ------------------------------------------------------------------ 10 history
  y = sectionBar(doc, y, '10. Status history', `${history.length} change${history.length === 1 ? '' : 's'}`, 30);
  autoTable(doc, {
    ...base, startY: y, head: [['When', 'From', 'To', 'By', 'Note']],
    body: history.length ? history.map((h) => [stamp(h.changed_at || h.created_at), pretty(h.previous_status), pretty(h.new_status),
      text(h.updated_by_label || h.updated_by), text(h.comments || h.location)]) : [['No history', '', '', '', '']],
  });
  after(8);

  // ------------------------------------------------------------------ signatures
  const H = doc.internal.pageSize.getHeight();
  if (y > H - 52) { doc.addPage(); y = 34; }
  doc.setDrawColor(...BORDER); doc.setLineWidth(0.25);
  doc.rect(W - MARGIN - 52, y, 52, 28);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(6.5); doc.setTextColor(...MUTED);
  doc.text('Company stamp', W - MARGIN - 26, y + 14, { align: 'center' });
  doc.setFont('helvetica', 'bold'); doc.setFontSize(7.5); doc.setTextColor(...TEXT);
  doc.text('Prepared by', MARGIN, y + 4); doc.text('Checked by', MARGIN + 62, y + 4);
  doc.setDrawColor(...TEXT); doc.setLineWidth(0.2);
  doc.line(MARGIN, y + 20, MARGIN + 52, y + 20); doc.line(MARGIN + 62, y + 20, MARGIN + 114, y + 20);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(6.5); doc.setTextColor(...MUTED);
  doc.text(opts.generatedBy || '', MARGIN, y + 24); doc.text('Name, signature and date', MARGIN + 62, y + 24);

  // ------------------------------------------------------------------ header and footer on every page
  const total = doc.internal.getNumberOfPages();
  for (let p = 1; p <= total; p += 1) {
    doc.setPage(p);
    drawHeader(doc, { company: co, logo, title: 'SHIPMENT FILE', subtitle: text(sh.reference) });
  }
  drawFooters(doc, { company: co, label: `Shipment ${text(sh.reference)}`, code, generatedBy: opts.generatedBy, generatedAt });
  return { doc, number };
}