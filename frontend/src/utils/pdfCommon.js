/**
 * Shared pieces of the PDF files (shipment file, shipment list): logo, QR code, verification code, page header and
 * footer, and a few formatters. Put in src/utils/.
 *
 * Logo: the first image found in src/assets whose name contains "logo" (png, jpg, jpeg, webp), or the `logo` option
 * (any image URL). Without one the header simply shows the company name.
 * Libraries: jspdf, jspdf-autotable and qrcode (the same ones the settlement PDF uses).
 */
import jsPDF from 'jspdf';
import QRCode from 'qrcode';

export const NAVY = [16, 42, 92];
export const GREY = [243, 245, 248];
export const BORDER = [200, 205, 214];
export const TEXT = [30, 30, 30];
export const MUTED = [110, 110, 110];
export const MARGIN = 12;

// Vite replaces this call at build time; outside Vite it throws and the logo is just skipped.
let logoModules = {};
try { logoModules = import.meta.glob('../assets/*logo*.{png,jpg,jpeg,webp,PNG,JPG}', { eager: true }); } catch { logoModules = {}; }
const bundledLogo = () => {
  const first = Object.values(logoModules)[0];
  return (first && (first.default || first)) || null;
};

/** An image URL -> data URL (png) and its size. Resolves to null when it cannot be loaded. */
export const loadImage = (url) => new Promise((resolve) => {
  if (!url) { resolve(null); return; }
  const img = new Image();
  img.crossOrigin = 'Anonymous';
  img.onload = () => {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = img.width; canvas.height = img.height;
      canvas.getContext('2d').drawImage(img, 0, 0);
      resolve({ data: canvas.toDataURL('image/png'), w: img.width, h: img.height });
    } catch { resolve(null); }
  };
  img.onerror = () => resolve(null);
  img.src = url;
});

export const loadLogo = (override) => loadImage(override || bundledLogo());

/** Short code over the figures of a file: a copy that was edited no longer matches the code in the system. */
export const checksum = (str) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).toUpperCase().padStart(8, '0');
};

/** FILE-261210-7K3QX9: date plus a random part. */
export const newNumber = (prefix) => {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint32Array(6);
  (window.crypto || globalThis.crypto).getRandomValues(bytes);
  const rand = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
  const d = new Date();
  const ymd = `${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return `${prefix}-${ymd}-${rand}`;
};

export const qrImage = (text) => QRCode.toDataURL(text, { margin: 1, width: 320, errorCorrectionLevel: 'M' });

export const num = (v) => Number(v || 0);
export const money = (v) => num(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const qty = (v) => num(v).toLocaleString('en-US', { maximumFractionDigits: 3 });
export const pretty = (s) => String(s || '').replace(/_/g, ' ').toLowerCase().replace(/^\w|\s\w/g, (c) => c.toUpperCase());
export const day = (v) => (v ? String(v).slice(0, 10) : '-');
export const stamp = (v) => (v ? String(v).replace('T', ' ').slice(0, 16) : '-');
export const dash = (v) => (v === undefined || v === null || v === '' ? '-' : String(v));

export const newDoc = (orientation = 'portrait') => new jsPDF({ orientation, unit: 'mm', format: 'a4' });

const fit = (doc, img, maxW, maxH) => {
  const ratio = img.w / img.h || 1;
  let w = maxH * ratio;
  let h = maxH;
  if (w > maxW) { w = maxW; h = w / ratio; }
  return { w, h };
};

/** Logo, company details, a title on the right and a rule. Drawn on every page. */
export const drawHeader = (doc, { company = {}, logo, title, subtitle }) => {
  const W = doc.internal.pageSize.getWidth();
  let x = MARGIN;
  if (logo) {
    const { w, h } = fit(doc, logo, 30, 15);
    doc.addImage(logo.data, 'PNG', MARGIN, 6 + (15 - h) / 2, w, h);
    x = MARGIN + w + 4;
  }
  doc.setFont('helvetica', 'bold'); doc.setFontSize(12); doc.setTextColor(...NAVY);
  doc.text(company.name || '', x, 10.5);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(7); doc.setTextColor(...TEXT);
  const lines = [company.address, [company.phone, company.email].filter(Boolean).join('  |  '),
    company.tax_pin ? `PIN: ${company.tax_pin}` : ''].filter(Boolean);
  lines.slice(0, 3).forEach((t, i) => doc.text(String(t).replace(/\s*\n\s*/g, ', ').slice(0, 90), x, 14.5 + i * 3.3));
  doc.setFont('helvetica', 'bold'); doc.setFontSize(10); doc.setTextColor(...NAVY);
  doc.text(title || '', W - MARGIN, 10.5, { align: 'right' });
  if (subtitle) {
    doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(...TEXT);
    doc.text(subtitle, W - MARGIN, 15, { align: 'right' });
  }
  doc.setDrawColor(...NAVY); doc.setLineWidth(0.6);
  doc.line(MARGIN, 24, W - MARGIN, 24);
};

/** Footer with the verification code and "Page x of y" on every page. Call once, after all content. */
export const drawFooters = (doc, { company = {}, label, code, generatedBy, generatedAt }) => {
  const W = doc.internal.pageSize.getWidth();
  const H = doc.internal.pageSize.getHeight();
  const total = doc.internal.getNumberOfPages();
  for (let p = 1; p <= total; p += 1) {
    doc.setPage(p);
    doc.setDrawColor(...BORDER); doc.setLineWidth(0.2);
    doc.line(MARGIN, H - 13, W - MARGIN, H - 13);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(7); doc.setTextColor(...TEXT);
    doc.text(`${company.name || ''}  |  ${label}`, MARGIN, H - 9);
    doc.text(`Code: ${code}`, W / 2, H - 9, { align: 'center' });
    doc.text(`Page ${p} of ${total}`, W - MARGIN, H - 9, { align: 'right' });
    doc.setFont('helvetica', 'normal'); doc.setFontSize(6); doc.setTextColor(...MUTED);
    doc.text(`Generated by ${generatedBy || '-'} on ${generatedAt}. For record keeping. Scan the QR code or quote the code to check it against the system.`,
      MARGIN, H - 5.5);
  }
};

export const tableStyles = (fontSize = 7.5) => ({
  theme: 'grid',
  styles: { font: 'helvetica', fontSize, cellPadding: 1.4, lineColor: BORDER, lineWidth: 0.2, textColor: TEXT, overflow: 'linebreak', valign: 'middle' },
  headStyles: { fillColor: NAVY, textColor: [255, 255, 255], fontStyle: 'bold', lineColor: NAVY },
  alternateRowStyles: { fillColor: [250, 251, 253] },
});

/** A navy section bar. Starts a new page when fewer than `need` mm are left. Returns the y to continue at. */
export const sectionBar = (doc, y, title, note = '', need = 30) => {
  const W = doc.internal.pageSize.getWidth();
  const H = doc.internal.pageSize.getHeight();
  let top = y;
  if (top > H - 15 - need) { doc.addPage(); top = 30; }
  doc.setFillColor(...GREY); doc.setDrawColor(...BORDER); doc.setLineWidth(0.2);
  doc.rect(MARGIN, top, W - 2 * MARGIN, 6.2, 'FD');
  doc.setFillColor(...NAVY); doc.rect(MARGIN, top, 1.6, 6.2, 'F');
  doc.setFont('helvetica', 'bold'); doc.setFontSize(8.5); doc.setTextColor(...NAVY);
  doc.text(title.toUpperCase(), MARGIN + 4, top + 4.2);
  if (note) {
    doc.setFont('helvetica', 'normal'); doc.setFontSize(7); doc.setTextColor(...MUTED);
    doc.text(note, W - MARGIN - 2, top + 4.2, { align: 'right' });
  }
  return top + 8;
};