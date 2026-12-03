'use strict';
/* Zenvy Billing Platform — Payer performance analytics screen (B.5).
 *
 * Fragment, not a standalone page. The coordinator wires it:
 *   - load this file after public/app.js (it uses app.js globals:
 *     get, esc, money, cid)
 *   - add ['analytics', 'Analytics'] to TABS in public/app.js
 *   - add analytics: renderAnalytics to TAB_RENDER in public/app.js
 *   - add <script src="/screens/analytics.js"></script> to public/index.html
 *
 * async function renderAnalytics() returns the HTML string (the same
 * pattern as the other render* functions in app.js, which renderTab
 * drops into #tabContent). If an element #view exists it is also filled
 * directly, so the screen works under either container.
 *
 * Read-only: one GET to /analytics/summary. No numbers are invented —
 * an empty clinic shows the server's "Not enough data yet" note and
 * zeros. Charts are plain divs/CSS bars (no chart library); bar width
 * is proportional to the value, scaled to the largest value shown.
 * Pass 14.7: the fills use the Google Analytics palette
 * (--chart-blue/green/amber/red in style.css — canonical in Day, light
 * tints in Night) and are coloured by the metric's severity: denial
 * rates are green below 10%, amber at 10–25%, red at 25%+ (the same
 * thresholds as analyticsRatePill); plain counts (denials by reason)
 * are neutral blue. The old --navy/--navy-50 fills were removed with
 * the Pass 14 themes and rendered invisible — the track is now the
 * theme-neutral --line-soft.
 */

function analyticsRatePill(rate) {
  const pct = `${(Number(rate) * 100).toFixed(1).replace(/\.0$/, '')}%`;
  const cls = rate >= 0.25 ? 'bad' : rate >= 0.1 ? 'warn' : 'ok';
  return `<span class="pill ${cls}">${pct} denied</span>`;
}

/** Severity tone for a denial rate — the same thresholds as
 *  analyticsRatePill, so the bar fill and the pill always agree. */
function analyticsTone(rate) {
  const r = Number(rate) || 0;
  if (r >= 0.25) return 'bad';
  if (r >= 0.1) return 'warn';
  return 'ok';
}

/* Bar fill per tone (Pass 14.7): the Google Analytics palette via the
 * --chart-* theme variables, so the bars read in Day and Night. */
const ANALYTICS_BAR_FILL = {
  ok: 'var(--chart-green)',
  warn: 'var(--chart-amber)',
  bad: 'var(--chart-red)',
  info: 'var(--chart-blue)',
};

function analyticsBar(label, valueText, fraction, tone) {
  const pct = Math.max(0, Math.min(1, Number(fraction) || 0)) * 100;
  const fill = ANALYTICS_BAR_FILL[tone] || ANALYTICS_BAR_FILL.info;
  return `
  <div title="${esc(label)}: ${esc(valueText)}" style="display:grid;grid-template-columns:170px 1fr 90px;gap:10px;align-items:center;padding:7px 0;border-bottom:1px solid var(--line-soft)">
    <div style="font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(label)}</div>
    <div style="background:var(--line-soft);border-radius:6px;height:16px;overflow:hidden">
      <div style="width:${pct.toFixed(1)}%;height:100%;background:${fill};border-radius:6px"></div>
    </div>
    <div style="text-align:right;font-weight:600;color:var(--ink-soft)">${esc(valueText)}</div>
  </div>`;
}

async function renderAnalytics() {
  const s = await get(`/api/clinics/${cid()}/analytics/summary`);
  const o = s.overall || {};
  const payers = s.payers || [];
  const cpt = s.cpt || [];
  const reasons = s.reasons || [];
  const maxPayerRate = Math.max(0, ...payers.map((p) => p.denialRate));
  const maxCptRate = Math.max(0, ...cpt.map((c) => c.denialRate));
  const maxReasonCount = Math.max(0, ...reasons.map((x) => x.count));

  const html = `
  <div class="card">
    <h2>Payer performance</h2>
    <p>Computed from this clinic's real claims, payments and denials — nothing is estimated. A payer is the payer recorded on the patient; claims whose patient has no payer recorded appear under “Unknown payer”.</p>
    ${!s.hasData ? `<p><span class="pill warn">Not enough data yet</span></p><p>${esc(s.note || '')}</p>` : ''}
    <div class="statgrid">
      <div class="stat"><div class="n">${o.totalClaims || 0}</div><div class="l">Total claims</div></div>
      <div class="stat"><div class="n">${o.deniedClaims || 0}</div><div class="l">Denied claims (${((Number(o.denialRate) || 0) * 100).toFixed(1).replace(/\.0$/, '')}%)</div></div>
      <div class="stat"><div class="n">${money(o.totalBilled)}</div><div class="l">Total billed</div></div>
      <div class="stat"><div class="n">${money(o.totalRecovered)}</div><div class="l">Total recovered</div></div>
      <div class="stat"><div class="n">${o.averageDaysToPay === null || o.averageDaysToPay === undefined ? '—' : `${o.averageDaysToPay} days`}</div><div class="l">Average days to pay (${o.paidClaims || 0} paid)</div></div>
      <div class="stat"><div class="n">${o.totalDenials || 0}</div><div class="l">Denial records</div></div>
    </div>
    <p class="muted">${esc(s.daysToPayNote || '')}</p>
  </div>

  <div class="card">
    <h2>By payer</h2>
    ${payers.length === 0 ? '<p>No claims yet — payer performance will appear here once claims exist.</p>' : `
    <table>
      <thead><tr><th>Payer</th><th>Claims</th><th>Denied</th><th>Denial rate</th><th>Billed</th><th>Recovered</th><th>Avg days to pay</th></tr></thead>
      <tbody>
        ${payers.map((p) => `<tr>
          <td><strong>${esc(p.payer)}</strong></td>
          <td>${p.totalClaims}</td>
          <td>${p.deniedClaims}</td>
          <td>${analyticsRatePill(p.denialRate)}</td>
          <td>${money(p.totalBilled)}</td>
          <td>${money(p.totalRecovered)}</td>
          <td>${p.averageDaysToPay === null || p.averageDaysToPay === undefined ? '—' : `${p.averageDaysToPay} days`}</td>
        </tr>`).join('')}
      </tbody>
    </table>
    <h3 style="margin-top:18px">Denial rate by payer</h3>
    ${payers.map((p) => analyticsBar(p.payer, `${(p.denialRate * 100).toFixed(1).replace(/\.0$/, '')}%`, maxPayerRate ? p.denialRate / maxPayerRate : 0, analyticsTone(p.denialRate))).join('')}`}
  </div>

  <div class="card">
    <h2>By CPT code</h2>
    ${cpt.length === 0 ? '<p>No claims yet.</p>' : `
    <table>
      <thead><tr><th>CPT</th><th>Claims</th><th>Denied</th><th>Denial rate</th></tr></thead>
      <tbody>
        ${cpt.map((c) => `<tr>
          <td><strong>${esc(c.cptCode)}</strong></td>
          <td>${c.totalClaims}</td>
          <td>${c.deniedClaims}</td>
          <td>${analyticsRatePill(c.denialRate)}</td>
        </tr>`).join('')}
      </tbody>
    </table>
    <h3 style="margin-top:18px">Denial rate by CPT</h3>
    ${cpt.map((c) => analyticsBar(c.cptCode, `${(c.denialRate * 100).toFixed(1).replace(/\.0$/, '')}%`, maxCptRate ? c.denialRate / maxCptRate : 0, analyticsTone(c.denialRate))).join('')}`}
  </div>

  <div class="card">
    <h2>Denial reasons</h2>
    <p>Counts come from the denials table — one row per denial record. A claim can have zero or several denial records, so this total can differ from the denied-claim count above.</p>
    ${reasons.length === 0 ? '<p>No denial records yet.</p>' : `
    <table>
      <thead><tr><th>Denial code</th><th>Reason</th><th>Count</th><th>Share of denials</th></tr></thead>
      <tbody>
        ${reasons.map((x) => `<tr>
          <td><strong>${esc(x.denialCode || '—')}</strong></td>
          <td>${esc(x.reason || '—')}</td>
          <td>${x.count}</td>
          <td>${(x.rate * 100).toFixed(1).replace(/\.0$/, '')}%</td>
        </tr>`).join('')}
      </tbody>
    </table>
    <h3 style="margin-top:18px">Denials by reason</h3>
    ${reasons.map((x) => analyticsBar(x.denialCode || 'No code', `${x.count}`, maxReasonCount ? x.count / maxReasonCount : 0, 'info')).join('')}`}
  </div>`;

  const view = document.querySelector('#view');
  if (view) view.innerHTML = html;
  return html;
}
