'use strict';

/**
 * Minimal hand-rolled PDF writer (Pass 20).
 *
 * No dependency — the platform has no PDF library (the CMS-1500 PDF
 * on the pass17-complete branch is hand-rolled the same way, but it
 * is not in this branch, so this file stands alone). One page,
 * Helvetica, US Letter, plain text lines with word wrap. Only ASCII
 * text is emitted, so byte offsets stay exact; anything outside
 * printable ASCII is replaced with '?' instead of corrupting the
 * file.
 *
 * buildPdf({ title, lines }) → Buffer. lines is an array of strings;
 * blank strings are blank lines. Long lines wrap at ~85 characters.
 * Each line is placed with an absolute text matrix (Tm), so no
 * positioning state accumulates between lines.
 */

function pdfEscape(s) {
  return String(s)
    .replace(/[^\x20-\x7E]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function wrapLine(line, width) {
  if (line.length <= width) return [line];
  const words = line.split(/\s+/).filter(Boolean);
  const out = [];
  let cur = '';
  for (const w of words) {
    if (!cur) { cur = w; continue; }
    if (cur.length + 1 + w.length <= width) { cur += ' ' + w; continue; }
    out.push(cur);
    cur = w;
  }
  if (cur) out.push(cur);
  // A single word longer than the width is hard-split (never lost).
  const final = [];
  for (const l of out) {
    if (l.length <= width) { final.push(l); continue; }
    for (let i = 0; i < l.length; i += width) final.push(l.slice(i, i + width));
  }
  return final;
}

function buildPdf({ title, lines }) {
  const wrapped = [];
  for (const line of lines || []) {
    wrapped.push(...wrapLine(String(line === null || line === undefined ? '' : line), 85));
  }
  // One page, Letter (612 x 792), 1-inch margins, 14pt line height.
  const ops = [];
  ops.push('BT /F1 16 Tf 1 0 0 1 72 720 Tm');
  ops.push(`(${(pdfEscape(title || 'Document'))}) Tj ET`);
  let y = 688;
  ops.push('BT /F1 11 Tf');
  for (const line of wrapped) {
    if (y < 60) break; // page is full — the letter is one page by design
    ops.push(`1 0 0 1 72 ${y} Tm (${pdfEscape(line)}) Tj`);
    y -= 14;
  }
  ops.push('ET');
  const stream = ops.join('\n');
  const streamBytes = Buffer.byteLength(stream, 'ascii');

  const objects = [];
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push('<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>');
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  objects.push(`<< /Length ${streamBytes} >>\nstream\n${stream}\nendstream`);

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(Buffer.byteLength(pdf, 'ascii'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefAt = Buffer.byteLength(pdf, 'ascii');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(pdf, 'ascii');
}

module.exports = { buildPdf, pdfEscape, wrapLine };
