'use strict';
/* ERA auto-posting screen (B.2).
 *
 * Loaded after public/app.js — uses its helpers: get/post, esc, money,
 * pillFor, toast, cid, canWrite, parseCsv, readFileAsText.
 * Returns an HTML string for the coordinator to render into the tab
 * container (#tabContent in the live app; the task brief calls it #view).
 *
 * Wiring the coordinator must add (public/app.js):
 *   - Tab key 'era-auto', sidebar label 'ERA Auto-Post' (see NOTES-era-batch.md).
 *   - A submit branch for data-form="era-auto-import" (snippet in NOTES).
 *   - Match / Post buttons reuse the EXISTING data-action="match-era" and
 *     data-action="post-era" handlers — no new click wiring needed.
 */

async function renderEraAuto() {
  const [summaryRes, eraRes] = await Promise.all([
    get(`/api/clinics/${cid()}/era/summary`),
    get(`/api/clinics/${cid()}/era`),
  ]);
  const s = summaryRes.summary;
  const era = eraRes.era;
  const unmatched = era.filter((e) => e.status === 'unmatched');
  const matchPct = Math.round((s.matchRate || 0) * 100);
  return `
  <div class="card">
    <h2>ERA auto-posting <span class="pill">financial records — ERA lines are never deleted</span></h2>
    <p>Import an ERA file (CSV with payer_claim_number, patient_initials, date_of_service, cpt_code, paid_amount). Lines auto-match by payer claim number first, then by patient + date + CPT. With auto-post ON, matched lines post immediately and the payment lands on the claim. Unmatched lines are never auto-posted — they wait below for a manual match.</p>
    <div class="statgrid">
      <div class="stat"><div class="n">${s.total}</div><div class="l">ERA lines</div></div>
      <div class="stat"><div class="n">${matchPct}%</div><div class="l">Match rate</div></div>
      <div class="stat"><div class="n">${s.matched}</div><div class="l">Matched — awaiting post</div></div>
      <div class="stat"><div class="n">${s.posted}</div><div class="l">Posted</div></div>
      <div class="stat"><div class="n">${s.unmatched}</div><div class="l">Unmatched — review queue</div></div>
      <div class="stat"><div class="n">${money(s.collected)}</div><div class="l">Collected (posted lines only)</div></div>
    </div>
    ${canWrite() ? `
    <form class="grid" data-form="era-auto-import">
      <label>ERA file (CSV)<input type="file" name="file" accept=".csv,text/csv" required></label>
      <label><input type="checkbox" name="auto_post"> Auto-post matched lines on import</label>
      <span></span>
      <button class="btn" type="submit">Import ERA</button>
    </form>
    <div id="eraAutoResult"></div>` : ''}
  </div>
  <div class="card">
    <h2>Review queue — unmatched lines (${unmatched.length})</h2>
    <p>These lines found no claim. Match each one by hand, or leave it — an unmatched line never posts money anywhere.</p>
    <table><thead><tr><th>Payer claim #</th><th>Patient</th><th>DOS</th><th>CPT</th><th>Paid</th><th></th></tr></thead>
    <tbody>${unmatched.map((e) => `<tr>
      <td>${esc(e.payer_claim_number)}</td><td>${esc(e.patient_initials)}</td><td>${esc(e.date_of_service)}</td>
      <td>${esc(e.cpt_code)}</td><td>${money(e.paid_amount)}</td>
      <td>${canWrite() ? `<button class="btn small" data-action="match-era" data-id="${e.id}">Match to claim</button>` : ''}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="6">Nothing unmatched — every line found its claim.</td></tr>'}</tbody></table>
  </div>
  <div class="card">
    <h2>All ERA lines</h2>
    <table><thead><tr><th>Payer claim #</th><th>Patient</th><th>DOS</th><th>CPT</th><th>Paid</th><th>Status</th><th></th></tr></thead>
    <tbody>${era.map((e) => `<tr>
      <td>${esc(e.payer_claim_number)}</td><td>${esc(e.patient_initials)}</td><td>${esc(e.date_of_service)}</td>
      <td>${esc(e.cpt_code)}</td><td>${money(e.paid_amount)}</td><td>${pillFor(e.status)}</td>
      <td>${canWrite() ? `
        ${e.status === 'unmatched' ? `<button class="btn small" data-action="match-era" data-id="${e.id}">Match to claim</button>` : ''}
        ${e.status === 'matched' ? `<button class="btn small" data-action="post-era" data-id="${e.id}">Post payment</button>` : ''}
      ` : ''}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="7">No ERA lines yet.</td></tr>'}</tbody></table>
  </div>`;
}
