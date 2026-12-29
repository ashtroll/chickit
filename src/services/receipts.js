'use strict';
/**
 * Order receipts as downloadable A4 PDFs.
 *
 * Receipts are rendered on demand from the database rather than stored, so a
 * receipt always reflects the order's current state (a later cancellation
 * shows "not payable") and there are no files to back up or leak.
 *
 * Two copies:
 *  - customer: reached through the signed tracking link; phone masked, no
 *    internal notes or audit trail.
 *  - shop: staff only (butcher and admin); full phone, delivery note and the
 *    status history with who changed what and when.
 *
 * The built-in Helvetica font is used so the PDF needs no embedded font files.
 * It covers Latin text only: characters outside Latin-1 (for example a name
 * typed in Devanagari) print as "?". Screens show such text correctly.
 */
const PDFDocument = require('pdfkit');
const { CUSTOMER_STAGE, TERMINAL } = require('../lib/orderStatus');

const BRAND = '#A8231A';
const RED = '#B3261E';
const INK = '#1a1a1a';
const MUTED = '#5f5f5f';
const RULE = '#d9d9d9';
const PAGE = { left: 50, right: 545.28, bottom: 841.89 - 60 };

const PAYMENT_LABELS = { online: 'Paid online', cod: 'Cash on delivery', upi_on_delivery: 'UPI on delivery' };
const STAFF_STATUS = {
  placed: 'New',
  accepted: 'Accepted',
  preparing: 'Preparing',
  ready: 'Ready for pickup',
  out_for_delivery: 'Out for delivery',
  delivered: 'Delivered',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
};
const CUSTOMER_STATUS = {
  placed: 'Order placed',
  cutting: 'Being prepared',
  out_for_delivery: 'Out for delivery',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
};

const money = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const rs = (paise) => `Rs. ${money.format(paise / 100)}`;
const kg = (grams) => (grams < 1000 ? `${grams} g` : `${(grams / 1000).toLocaleString('en-IN', { maximumFractionDigits: 2 })} kg`);
const istFormat = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});
const ist = (ms) => `${istFormat.format(new Date(ms))} IST`;

/** Makes text safe for the WinAnsi-encoded standard fonts. */
function pdfText(value) {
  return String(value ?? '')
    .normalize('NFC')
    .replace(/[ -​   ]/g, ' ')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...')
    .replace(/₹/g, 'Rs.')
    .replace(/[^\x09\x0A\x0D\x20-\x7E\xA1-\xFF]/g, '?');
}

// ---------- Amount in words (Indian numbering: thousand, lakh, crore) ----------
const ONES = [
  '', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve',
  'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen',
];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function belowHundred(n) {
  if (n < 20) return ONES[n];
  return TENS[Math.floor(n / 10)] + (n % 10 ? ` ${ONES[n % 10]}` : '');
}

function numberToWords(n) {
  if (n === 0) return 'Zero';
  const parts = [];
  const crore = Math.floor(n / 1e7);
  const lakh = Math.floor(n / 1e5) % 100;
  const thousand = Math.floor(n / 1e3) % 100;
  const hundred = Math.floor(n / 100) % 10;
  const rest = n % 100;
  if (crore) parts.push(`${numberToWords(crore)} Crore`);
  if (lakh) parts.push(`${belowHundred(lakh)} Lakh`);
  if (thousand) parts.push(`${belowHundred(thousand)} Thousand`);
  if (hundred) parts.push(`${ONES[hundred]} Hundred`);
  if (rest) parts.push(belowHundred(rest));
  return parts.join(' ');
}

function amountInWords(paise) {
  const rupees = Math.floor(paise / 100);
  const p = paise % 100;
  return `Rupees ${numberToWords(rupees)}${p ? ` and ${belowHundred(p)} Paise` : ''} Only`;
}

const ONLINE_STATUS = {
  pending: 'Awaiting payment',
  paid: 'Paid',
  expired: 'Not paid (order cancelled)',
  refund_pending: 'Refund in progress',
  refunded: 'Refunded in full',
  refund_failed: 'Refund pending (shop is retrying)',
};

function paymentStatus(row) {
  if (row.payment_method === 'online') return ONLINE_STATUS[row.payment_status] || row.payment_status;
  if (row.status === 'delivered') return 'Paid on delivery';
  if (TERMINAL.includes(row.status)) return 'Not payable';
  return 'Due on delivery';
}

/** True when money was taken and is (being) returned. */
const isRefund = (row) => ['refund_pending', 'refunded', 'refund_failed'].includes(row.payment_status);

const maskPhone = (phone) => `******${String(phone).slice(-4)}`;

/**
 * Renders a receipt and resolves with the PDF bytes.
 * @param {{row, items, history}} order  as returned by the order service
 * @param {'customer'|'shop'} copy
 * @param {object} shop  { name, address, phone, fssai, gstin }
 */
function renderReceipt(order, copy, shop, { now = Date.now(), compress = true } = {}) {
  const { row, items, history, payment, riders = new Map() } = order;
  const isShop = copy === 'shop';
  const closedUnpaid = row.status === 'rejected' || row.status === 'cancelled';

  const doc = new PDFDocument({
    size: 'A4',
    margins: { top: 50, bottom: 40, left: PAGE.left, right: 841.89 - PAGE.right },
    compress,
    info: {
      Title: `Receipt ${row.order_number}`,
      Author: pdfText(shop.name),
      Subject: `Order receipt (${isShop ? 'shop' : 'customer'} copy)`,
      CreationDate: new Date(now),
    },
  });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const width = PAGE.right - PAGE.left;
  const text = (value, x, y, opts = {}) => doc.text(pdfText(value), x, y, { lineBreak: true, ...opts });
  const rule = (y, color = RULE) => doc.moveTo(PAGE.left, y).lineTo(PAGE.right, y).lineWidth(0.8).strokeColor(color).stroke();

  // ---------- Header: shop on the left, receipt details on the right ----------
  doc.fillColor(BRAND).font('Helvetica-Bold').fontSize(22);
  text(shop.name, PAGE.left, 50, { width: 300 });
  doc.fillColor(MUTED).font('Helvetica').fontSize(9);
  const shopLines = [
    shop.address,
    shop.phone ? `Phone: ${shop.phone}` : '',
    shop.fssai ? `FSSAI Lic. No.: ${shop.fssai}` : '',
    shop.gstin ? `GSTIN: ${shop.gstin}` : '',
  ].filter(Boolean);
  text(shopLines.join('\n') || 'Fresh chicken, cut to order', PAGE.left, doc.y + 4, { width: 280 });
  const shopBottom = doc.y;

  doc.fillColor(INK).font('Helvetica-Bold').fontSize(16);
  text('ORDER RECEIPT', 330, 52, { width: 215.28, align: 'right' });
  doc.font('Helvetica').fontSize(9).fillColor(MUTED);
  text(isShop ? 'Shop copy' : 'Customer copy', 330, doc.y + 2, { width: 215.28, align: 'right' });
  doc.fillColor(INK).fontSize(10);
  const meta = [
    ['Order no.', row.order_number],
    ['Order date', ist(row.created_at)],
    ['Status', isShop ? STAFF_STATUS[row.status] : CUSTOMER_STATUS[CUSTOMER_STAGE[row.status]]],
  ];
  if (row.delivered_at) meta.push(['Delivered', ist(row.delivered_at)]);
  const rider = row.status === 'delivered' && row.rider_id ? riders.get(row.rider_id) : null;
  if (rider) meta.push(['Delivered by', isShop ? rider.name : rider.name.split(/\s+/)[0]]);
  let metaY = doc.y + 6;
  for (const [label, value] of meta) {
    doc.font('Helvetica').fillColor(MUTED);
    text(label, 330, metaY, { width: 80 });
    doc.font('Helvetica-Bold').fillColor(INK);
    text(value, 410, metaY, { width: 135.28, align: 'right' });
    metaY = doc.y + 3;
  }

  let y = Math.max(shopBottom, metaY) + 12;
  rule(y, BRAND);
  y += 14;

  // ---------- Customer and payment ----------
  const colW = width / 2 - 10;
  doc.font('Helvetica-Bold').fontSize(9).fillColor(MUTED);
  text('DELIVER TO', PAGE.left, y);
  text('PAYMENT', PAGE.left + width / 2 + 10, y);
  y += 14;
  doc.font('Helvetica-Bold').fontSize(11).fillColor(INK);
  text(row.customer_name, PAGE.left, y, { width: colW });
  doc.font('Helvetica').fontSize(10);
  const custLines = [
    row.phone ? `Phone: ${isShop ? `+91 ${row.phone}` : maskPhone(row.phone)}` : '',
    row.address,
    row.landmark ? `Landmark: ${row.landmark}` : '',
    row.pincode ? `PIN: ${row.pincode}` : '',
  ].filter(Boolean);
  text(custLines.join('\n'), PAGE.left, doc.y + 2, { width: colW });
  const leftBottom = doc.y;

  const px = PAGE.left + width / 2 + 10;
  doc.font('Helvetica').fontSize(10).fillColor(INK);
  text(`Method: ${PAYMENT_LABELS[row.payment_method] || row.payment_method}`, px, y, { width: colW });
  doc.font('Helvetica-Bold').fillColor(closedUnpaid ? RED : INK);
  text(`Payment: ${paymentStatus(row)}`, px, doc.y + 2, { width: colW });
  doc.font('Helvetica').fontSize(9).fillColor(MUTED);
  if (payment?.paymentId) text(`Payment ID: ${payment.paymentId}`, px, doc.y + 2, { width: colW });
  if (payment?.refundId) text(`Refund ID: ${payment.refundId}`, px, doc.y + 2, { width: colW });
  const rightBottom = doc.y;
  y = Math.max(leftBottom, rightBottom) + 16;

  // ---------- Cancelled banner ----------
  if (closedUnpaid) {
    const reason = row.status_reason ? `Reason: ${row.status_reason}` : '';
    doc.font('Helvetica').fontSize(10);
    const h = 30 + (reason ? doc.heightOfString(pdfText(reason), { width: width - 24 }) + 2 : 0);
    doc.rect(PAGE.left, y, width, h).fillColor('#FDEBEE').fill();
    doc.fillColor(RED).font('Helvetica-Bold').fontSize(12);
    const outcome = isRefund(row) ? 'FULL REFUND TO YOUR ORIGINAL PAYMENT METHOD' : 'NOTHING TO PAY';
    text(`ORDER ${row.status === 'rejected' ? 'REJECTED' : 'CANCELLED'}: ${outcome}`, PAGE.left + 12, y + 9, { width: width - 24 });
    if (reason) {
      doc.font('Helvetica').fontSize(10).fillColor(INK);
      text(reason, PAGE.left + 12, doc.y + 2, { width: width - 24 });
    }
    y += h + 14;
  }

  // ---------- Items ----------
  const cols = [
    { key: 'n', label: '#', x: PAGE.left, w: 22, align: 'left' },
    { key: 'name', label: 'Item', x: PAGE.left + 22, w: 218, align: 'left' },
    { key: 'qty', label: 'Qty', x: PAGE.left + 240, w: 60, align: 'right' },
    { key: 'rate', label: 'Rate', x: PAGE.left + 300, w: 100, align: 'right' },
    { key: 'amount', label: 'Amount', x: PAGE.left + 400, w: width - 400, align: 'right' },
  ];
  function tableHeader() {
    doc.rect(PAGE.left, y, width, 20).fillColor('#f2f2f2').fill();
    doc.font('Helvetica-Bold').fontSize(9).fillColor(MUTED);
    for (const c of cols) text(c.label, c.x + (c.align === 'left' ? 4 : 0), y + 6, { width: c.w - 4, align: c.align });
    y += 24;
  }
  function ensureSpace(h) {
    if (y + h <= PAGE.bottom) return false;
    doc.addPage();
    y = 50;
    return true;
  }
  tableHeader();
  items.forEach((item, i) => {
    const cells = {
      n: String(i + 1),
      name: item.category ? `${item.product_name}\n${item.category}` : item.product_name,
      qty: kg(item.quantity_grams),
      // Up to 1 kg each weight has its own set price; above that it is the 1 kg rate times the weight.
      rate: item.quantity_grams <= 1000 ? 'Set price' : `${rs(item.price_per_kg_paise)}/kg`,
      amount: rs(item.line_total_paise),
    };
    doc.font('Helvetica').fontSize(10);
    const h = Math.max(16, doc.heightOfString(pdfText(cells.name), { width: cols[1].w - 4 })) + 8;
    if (ensureSpace(h)) tableHeader();
    for (const c of cols) {
      doc.font(c.key === 'name' ? 'Helvetica-Bold' : 'Helvetica').fontSize(10).fillColor(INK);
      if (c.key === 'name') {
        text(item.product_name, c.x + 4, y, { width: c.w - 4 });
        if (item.category) {
          doc.font('Helvetica').fontSize(8).fillColor(MUTED);
          text(item.category, c.x + 4, doc.y, { width: c.w - 4 });
        }
      } else {
        text(cells[c.key], c.x + (c.align === 'left' ? 4 : 0), y, { width: c.w - 4, align: c.align });
      }
    }
    y += h;
    rule(y - 4);
  });

  // ---------- Totals ----------
  ensureSpace(110);
  y += 6;
  const tx = PAGE.left + 260;
  const tw = width - 260;
  const totalLine = (label, value, bold = false) => {
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 12 : 10).fillColor(INK);
    text(label, tx, y, { width: 120 });
    const labelBottom = doc.y;
    text(value, tx + 120, y, { width: tw - 124, align: 'right' });
    y = Math.max(labelBottom, doc.y) + 5;
  };
  totalLine('Subtotal', rs(row.subtotal_paise));
  totalLine('Delivery fee', row.delivery_fee_paise ? rs(row.delivery_fee_paise) : 'Free');
  doc.moveTo(tx, y).lineTo(PAGE.right, y).lineWidth(1).strokeColor(INK).stroke();
  y += 6;
  totalLine(closedUnpaid ? 'Order value' : 'Total', rs(row.total_paise), true);
  doc.font('Helvetica-Oblique').fontSize(9).fillColor(MUTED);
  text(amountInWords(row.total_paise), PAGE.left, y + 2, { width, align: 'right' });
  y = doc.y + 16;

  // ---------- Shop copy extras: note and audit trail ----------
  if (isShop && row.notes) {
    ensureSpace(50);
    doc.font('Helvetica-Bold').fontSize(9).fillColor(MUTED);
    text('CUSTOMER NOTE', PAGE.left, y);
    doc.font('Helvetica').fontSize(10).fillColor(INK);
    text(row.notes, PAGE.left, doc.y + 3, { width });
    y = doc.y + 14;
  }
  if (isShop && history.length) {
    ensureSpace(40);
    doc.font('Helvetica-Bold').fontSize(9).fillColor(MUTED);
    text('STATUS HISTORY', PAGE.left, y);
    y = doc.y + 5;
    for (const h of history) {
      const label = h.to_status === 'placed' ? 'Placed' : STAFF_STATUS[h.to_status] || h.to_status;
      const actor = h.actor_role === 'rider' && riders.get(h.rider_id) ? `rider ${riders.get(h.rider_id).name}` : h.actor_role;
      const line = `${label} by ${actor}${h.reason ? `: ${h.reason}` : ''}`;
      doc.font('Helvetica').fontSize(9);
      const lh = doc.heightOfString(pdfText(line), { width: width - 150 }) + 4;
      ensureSpace(lh);
      doc.fillColor(MUTED);
      text(ist(h.created_at), PAGE.left, y, { width: 145 });
      doc.fillColor(INK);
      text(line, PAGE.left + 150, y, { width: width - 150 });
      y += lh;
    }
    y += 10;
  }

  // ---------- Footer ----------
  ensureSpace(50);
  rule(y);
  doc.font('Helvetica').fontSize(8.5).fillColor(MUTED);
  text(
    `This is a computer-generated receipt and needs no signature. Generated ${ist(now)}.` +
      (isShop ? '' : `\nThank you for ordering from ${shop.name}.`),
    PAGE.left,
    y + 8,
    { width, align: 'center' },
  );

  doc.end();
  return done;
}

const receiptFilename = (orderNumber, copy) => `${copy === 'shop' ? 'shop-copy-' : ''}receipt-${orderNumber}.pdf`;

module.exports = { renderReceipt, receiptFilename, amountInWords, numberToWords, pdfText };
