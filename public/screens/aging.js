'use strict';
/* Zenvy Billing Platform — AR aging bucket chart (Pass 15).
 *
 * Fragment, not a standalone page. The coordinator wires it:
 *   - load this file after public/app.js (it uses app.js globals:
 *     esc, money, moneyShort)
 *   - call agingChartHtml(aging) with the dashboard's `aging`
 *     section (GET /:clinicId/dashboard) and drop the returned
 *     HTML into the dashboard.
 *
 * Shape it expects (the clinic's real open-AR buckets — submitted /
 * partial / denied claims only, balance = billed - paid, aged from
 * date_of_service; the backend computes it with the same logic as
 * GET /:clinicId/ar, so the chart and the AR screen always agree):
 *   { buckets: { '0-30': { count, balance },
 *                '31-60': { count, balance },
 *                '61-90': { count, balance },
 *                '90+': { count, balance } },
 *     total: <sum of balances, rounded to cents> }
 *
 * Renders in the Pass 14.7 chart language (.chart-wrap / .chart-axis
 * / .chart / .bar-col / .bar-val / .bar / .bar-tip / .bar-lab from
 * public/style.css — same 134px geometry: 14px value label + 5px gap
 * + 96px bar zone + 5px gap + 14px bucket label, Y-axis ticks at
 * 19/43/67/91/115px): a value label over EVERY bar (including $0),
 * bar heights scaled to the 96px zone (max bucket = 96px, zero = 4px
 * flat), a dark hover tooltip ("Bucket: $value") on each bar, and a
 * Y-axis of the max's quarters. Bar colours are an age-severity ramp
 * from the Google palette: 0–30 blue, 31–60 green, 61–90 amber,
 * 90+ red. No numbers are invented — an empty clinic says so
 * honestly instead of drawing bars.
 */

/** AR aging chart: one bar per age bucket, from the clinic's own open AR. */
function agingChartHtml(aging) {
  if (!aging || typeof aging.total !== 'number' || !(aging.total > 0)) {
    return '<div class="chart-empty">No open AR — nothing outstanding.</div>';
  }
  const buckets = aging.buckets || {};
  const defs = [
    { key: '0-30', label: '0–30', color: 'var(--chart-blue)' },
    { key: '31-60', label: '31–60', color: 'var(--chart-green)' },
    { key: '61-90', label: '61–90', color: 'var(--chart-amber)' },
    { key: '90+', label: '90+', color: 'var(--chart-red)' },
  ];
  const values = defs.map((d) => {
    const b = buckets[d.key] || {};
    return { ...d, balance: Number(b.balance) || 0 };
  });
  // A positive total with no positive bucket balance is inconsistent
  // input (the backend always sends matching buckets) — say so
  // honestly rather than drawing flat bars for money that exists.
  if (values.every((v) => v.balance <= 0)) {
    return '<div class="chart-empty">No open AR — nothing outstanding.</div>';
  }
  const max = Math.max(...values.map((v) => v.balance), 0);
  // Y-axis ticks: max, 3/4, 1/2, 1/4, $0 — centred on the gridlines
  // (19/43/67/91/115px down the 134px chart; see style.css).
  const ticks = [max, max * 0.75, max * 0.5, max * 0.25, 0];
  const tops = [19, 43, 67, 91, 115];
  return `<div class="chart-wrap"><div class="chart-axis" aria-hidden="true">${ticks.map((t, i) => `<span style="top:${tops[i]}px">${moneyShort(t)}</span>`).join('')}</div><div class="chart">${values.map((v) => {
    const h = max > 0 ? Math.max(4, Math.round((v.balance / max) * 96)) : 4;
    return `<div class="bar-col"><span class="bar-val">${moneyShort(v.balance)}</span><div class="bar ${v.balance === 0 ? 'zero' : ''}" style="height:${h}px;background:${v.color}"><span class="bar-tip">${esc(v.label)}: ${money(v.balance)}</span></div><span class="bar-lab">${esc(v.label)}</span></div>`;
  }).join('')}</div></div>`;
}
