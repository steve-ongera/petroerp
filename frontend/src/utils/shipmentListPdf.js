/**
 * The shipment list as a PDF (landscape), for keeping offline. Put in src/utils/.
 *
 *   buildShipmentListPdf({ shipments, fin, company, filters }, { generatedBy, logo? }) -> { doc, number }
 *
 * shipments = every shipment of the current filter (all pages), fin = { rows: { [id]: { revenue, total_cost, profit,
 * currency } }, totals: [{ currency, revenue, cost, profit }] } from the financial summary, company = the active
 * company (name, address, phone, email, tax_pin), filters = a short text describing what is filtered.
 */
import autoTable from 'jspdf-autotable';
import {
  GREY, MARGIN, MUTED, NAVY, TEXT, checksum, day, drawFooters, drawHeader, loadLogo, money, newDoc, newNumber, num,
  pretty, qrImage, qty, tableStyles,
} from './pdfCommon';

const text = (v) => (v === undefined || v === null || v === '' ? '-' : String(v));

export async function buildShipmentListPdf(pack, opts = {}) {
  const list = pack.shipments || [];
  const fin = pack.fin || { rows: {}, totals: [] };
  const co = pack.company || {};
  const number = newNumber('SHIPLIST');
  const generatedAt = new Date().toLocaleString('en-GB');
  const litres = list.reduce((t, s) => t + num(s.quantity), 0);
  const code = checksum([list.length, litres, list.map((s) => `${s.reference}:${s.status}`).join(','),
    (fin.totals || []).map((t) => `${t.currency}:${t.revenue}:${t.cost}:${t.profit}`).join(',')].join('|'));
  const qrText = [`${co.name || ''} - SHIPMENT LIST`, `Shipments: ${list.length}`, `Litres: ${qty(litres)}`,
    ...(fin.totals || []).map((t) => `Profit ${t.currency} ${money(t.profit)}`), pack.filters ? `Filter: ${pack.filters}` : '',
    `File: ${number}`, `Code: ${code}`, `By: ${opts.generatedBy || '-'}`, `Issued: ${new Date().toISOString()}`].filter(Boolean).join('\n');
  const [logo, qr] = await Promise.all([loadLogo(opts.logo), qrImage(qrText)]);

  const doc = newDoc('landscape');
  const W = doc.internal.pageSize.getWidth();
  let y = 30;

  doc.setFont('helvetica', 'bold'); doc.setFontSize(14); doc.setTextColor(...NAVY);
  doc.text('SHIPMENT LIST', MARGIN, y + 3);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(...MUTED);
  doc.text(`${list.length} shipment${list.length === 1 ? '' : 's'}  |  ${qty(litres)} L  |  Filter: ${pack.filters || 'none'}  |  File no: ${number}`, MARGIN, y + 9);
  doc.addImage(qr, 'PNG', W - MARGIN - 24, y - 2, 24, 24);
  y += 14;

  // totals per currency
  const totals = fin.totals || [];
  if (totals.length) {
    autoTable(doc, {
      ...tableStyles(8), startY: y, margin: { left: MARGIN, right: MARGIN + 30, top: 28, bottom: 18 },
      head: [['Currency', 'Revenue', 'Total cost', 'Profit']],
      body: totals.map((t) => [t.currency, money(t.revenue), money(t.cost), money(t.profit)]),
      columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right', fontStyle: 'bold' } },
      tableWidth: 150,
    });
    y = doc.lastAutoTable.finalY + 5;
  }

  autoTable(doc, {
    ...tableStyles(7.2), startY: y, margin: { left: MARGIN, right: MARGIN, top: 28, bottom: 18 },
    head: [['Reference', 'Dispatch', 'Customer / supplier', 'Product', 'Qty (L)', 'Revenue', 'Total cost', 'Profit', 'Route', 'Type',
      'Truck', 'Status']],
    body: list.map((s) => {
      const m = fin.rows[s.id];
      return [text(s.reference), day(s.planned_dispatch_date || s.loading_date), text(s.customer_label || s.supplier_label),
        text(s.product_label || s.product), qty(s.quantity), m ? `${m.currency} ${money(m.revenue)}` : '-',
        m ? `${m.currency} ${money(m.total_cost)}` : '-', m ? `${m.currency} ${money(m.profit)}` : '-',
        [s.origin, s.destination].filter(Boolean).join(' > ') || '-', pretty(s.shipment_type),
        s.truck_ownership === 'HIRED' ? 'Hired' : 'Own', pretty(s.status)];
    }),
    columnStyles: { 4: { halign: 'right' }, 5: { halign: 'right' }, 6: { halign: 'right' }, 7: { halign: 'right', fontStyle: 'bold' } },
    foot: [[{ content: `Total (${list.length})`, colSpan: 4 }, qty(litres), { content: '', colSpan: 7 }]],
    footStyles: { fillColor: GREY, textColor: TEXT, fontStyle: 'bold' }, showFoot: 'lastPage',
  });

  const total = doc.internal.getNumberOfPages();
  for (let p = 1; p <= total; p += 1) {
    doc.setPage(p);
    drawHeader(doc, { company: co, logo, title: 'SHIPMENT LIST', subtitle: generatedAt });
  }
  drawFooters(doc, { company: co, label: 'Shipment list', code, generatedBy: opts.generatedBy, generatedAt });
  return { doc, number };
}