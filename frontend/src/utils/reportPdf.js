/**
 * Clean PDF of one report, in the same letterhead style as the document PDFs: logo, company details, title and
 * period, QR code and verification code, a row of key figures, a short "what stands out" note, one tidy table
 * with right-aligned figures and bold totals, and a footer with the code and "Page x of y" on every page.
 * Put in src/utils/. Built in the browser from the report the page already shows (nothing is asked of the server).
 *
 * buildReportPdf({
 *   title, description, company, filters: [[label, value]], kpis: [{label, text, tone}], notes: [text],
 *   columns: [name], rows: [[cell]], kinds: ['data'|'total'|'section'], numeric: [bool per column],
 *   fmt: (value, columnIndex) => text, currency,
 * }, { generatedBy, logo })  ->  { doc, fileName }
 */
import autoTable from 'jspdf-autotable';
import {
  NAVY, GREY, BORDER, TEXT, MUTED, MARGIN, newDoc, loadLogo, qrImage, checksum, newNumber, withDetails,
  drawHeader, drawFooters, tableStyles, sectionBar, dash,
} from './pdfCommon';

const GOOD = [22, 120, 70];
const BAD = [180, 40, 40];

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

const safeName = (s) => String(s || 'Report').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'Report';

export async function buildReportPdf(report, opts = {}) {
  const co = withDetails(report.company || {});
  const columns = report.columns || [];
  const rows = report.rows || [];
  const kinds = report.kinds || rows.map(() => 'data');
  const numeric = report.numeric || columns.map(() => false);
  const fmt = report.fmt || ((v) => dash(v));
  const filters = (report.filters || []).filter((f) => f && f[1] !== undefined && f[1] !== '');
  const kpis = report.kpis || [];
  const notes = report.notes || [];
  const dataRows = kinds.filter((k) => k === 'data').length;

  const number = newNumber('RPT');
  const code = checksum([report.title, filters.map((f) => f.join('=')).join(';'), columns.join(','),
    rows.map((r) => r.join('~')).join('|')].join('#'));
  const generatedAt = new Date().toLocaleString('en-GB');
  const period = filters.find((f) => /period|as at/i.test(f[0])) || filters[0];

  // wide reports print on a landscape page
  const landscape = columns.length > 6;
  const [logo, qr] = await Promise.all([
    loadLogo(opts.logo),
    qrImage([`${co.name || ''} - REPORT`, `Report: ${report.title}`, period ? `${period[0]}: ${period[1]}` : '',
      `Rows: ${dataRows}`, `Code: ${code}`].filter(Boolean).join('\n')),
  ]);
  const doc = newDoc(landscape ? 'landscape' : 'portrait');
  const W = doc.internal.pageSize.getWidth();
  const H = doc.internal.pageSize.getHeight();
  const base = { ...tableStyles(landscape ? 7.5 : 8), margin: { left: MARGIN, right: MARGIN, top: 28, bottom: 18 } };

  /* title block: name, description and the period on the left, QR code on the right */
  let y = 30;
  doc.setFont('helvetica', 'bold'); doc.setFontSize(15); doc.setTextColor(...NAVY);
  doc.text(report.title || 'Report', MARGIN, y + 3);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(...MUTED);
  const descLines = report.description ? doc.splitTextToSize(report.description, W - 2 * MARGIN - 40) : [];
  if (descLines.length) doc.text(descLines.slice(0, 3), MARGIN, y + 9);
  const afterDesc = y + 9 + Math.min(descLines.length, 3) * 4;
  doc.setFontSize(8); doc.setTextColor(...TEXT);
  doc.text(`${report.currency ? `Amounts in ${report.currency}   |   ` : ''}${dataRows.toLocaleString()} ${dataRows === 1 ? 'row' : 'rows'}   |   Report ${number}`,
    MARGIN, afterDesc + 2);
  doc.addImage(qr, 'PNG', W - MARGIN - 26, y - 2, 26, 26);
  doc.setFontSize(6); doc.setTextColor(...MUTED);
  doc.text('Scan to check', W - MARGIN - 13, y + 26.5, { align: 'center' });
  y = Math.max(afterDesc + 6, y + 30);

  /* what was asked for */
  if (filters.length) {
    y = sectionBar(doc, y, 'Report settings', '', 20);
    const per = Math.min(filters.length, landscape ? 4 : 3);
    const body = [];
    for (let i = 0; i < filters.length; i += per) {
      const chunk = filters.slice(i, i + per);
      const row = [];
      chunk.forEach((f) => { row.push(String(f[0]), String(f[1])); });
      while (row.length < per * 2) row.push('', '');
      body.push(row);
    }
    const labelW = 26;
    const valueW = (W - 2 * MARGIN - labelW * per) / per;
    const cs = {};
    for (let i = 0; i < per; i += 1) { cs[i * 2] = { fontStyle: 'bold', fillColor: GREY, cellWidth: labelW }; cs[i * 2 + 1] = { cellWidth: valueW }; }
    table(doc, { ...base, startY: y, theme: 'grid', body, columnStyles: cs });
    y = doc.lastAutoTable.finalY + 5;
  }

  /* key figures: a row of boxes */
  if (kpis.length) {
    y = sectionBar(doc, y, 'Key figures', '', 24);
    const gap = 3;
    const n = Math.min(kpis.length, 5);
    const w = (W - 2 * MARGIN - gap * (n - 1)) / n;
    kpis.slice(0, n).forEach((k, i) => {
      const x = MARGIN + i * (w + gap);
      doc.setDrawColor(...BORDER); doc.setLineWidth(0.2); doc.setFillColor(...GREY);
      doc.roundedRect(x, y, w, 15, 1.2, 1.2, 'FD');
      doc.setFont('helvetica', 'normal'); doc.setFontSize(7); doc.setTextColor(...MUTED);
      doc.text(doc.splitTextToSize(String(k.label || ''), w - 4)[0], x + 2.5, y + 4.8);
      doc.setFont('helvetica', 'bold'); doc.setFontSize(10.5);
      doc.setTextColor(...(k.tone === 'bad' ? BAD : k.tone === 'good' ? GOOD : NAVY));
      let t = String(k.text ?? '');
      while (t.length > 3 && doc.getTextWidth(t) > w - 4) t = t.slice(0, -1);
      doc.text(t, x + 2.5, y + 11.5);
    });
    y += 19;
  }

  /* what stands out */
  if (notes.length) {
    y = sectionBar(doc, y, 'What stands out', '', 12 + notes.length * 4.5);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(...TEXT);
    notes.slice(0, 4).forEach((n) => {
      const lines = doc.splitTextToSize(n, W - 2 * MARGIN - 5);
      if (y > H - 24) { doc.addPage(); y = 30; }
      doc.text('-', MARGIN + 1, y + 3);
      doc.text(lines, MARGIN + 5, y + 3);
      y += lines.length * 4 + 1;
    });
    y += 3;
  }

  /* the report itself */
  y = sectionBar(doc, y, 'Report', `${dataRows.toLocaleString()} ${dataRows === 1 ? 'row' : 'rows'}`, 30);
  if (!rows.length) {
    doc.setFont('helvetica', 'italic'); doc.setFontSize(9); doc.setTextColor(...MUTED);
    doc.text('Nothing to show for these settings.', MARGIN, y + 4);
  } else {
    // rows stay in the order of the report, so statements (profit and loss) keep their sections and sub-totals
    const order = rows.map((_, i) => i);
    const cell = (i, j) => {
      const v = rows[i][j];
      if (v === '' || v === null || v === undefined) return '';
      return fmt(v, j);
    };
    const columnStyles = {};
    columns.forEach((_, j) => { if (numeric[j]) columnStyles[j] = { halign: 'right' }; });
    table(doc, {
      ...base, startY: y,
      head: [columns],
      body: order.map((i) => columns.map((_, j) => cell(i, j))),
      columnStyles,
      showHead: 'everyPage',
      rowPageBreak: 'avoid',
      didParseCell: (d) => {
        if (d.section !== 'body') return;
        const i = order[d.row.index];
        if (kinds[i] === 'total') { d.cell.styles.fontStyle = 'bold'; d.cell.styles.fillColor = GREY; d.cell.styles.textColor = NAVY; }
        else if (kinds[i] === 'section') { d.cell.styles.fontStyle = 'bold'; d.cell.styles.fillColor = [235, 239, 246]; d.cell.styles.textColor = NAVY; }
        else if (numeric[d.column.index] && /^-/.test(String(d.cell.raw || ''))) d.cell.styles.textColor = BAD;
      },
    });
  }

  /* the letterhead goes on every page, then the footers */
  const total = doc.internal.getNumberOfPages();
  for (let p = 1; p <= total; p += 1) {
    doc.setPage(p);
    drawHeader(doc, { company: co, logo, title: 'REPORT', subtitle: period ? `${period[1]}` : generatedAt.slice(0, 10) });
  }
  const label = (() => {
    const s = String(report.title || 'Report');
    const max = landscape ? 60 : 22;
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  })();
  drawFooters(doc, { company: co, label, code, generatedBy: opts.generatedBy, generatedAt });

  const stamp = new Date().toISOString().slice(0, 10);
  return { doc, fileName: `${safeName(report.title)}_${stamp}.pdf`, number, code };
}