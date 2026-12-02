'use strict';
/* Copay collection — clinic-staff screen (Pass 7).
 *
 * Follows the public/app.js patterns: get/post/patch/del, esc(), money(),
 * pillFor(), toast(), cid(), canWrite(), loadCache(), patientOptions(),
 * claimOptions(). Returns an HTML string like every other render function
 * in app.js; the coordinator wires it into TAB_RENDER ('copay') and TABS
 * ('Copays') and adds the data-form / data-action cases listed in
 * NOTES-copay-locations.md. The screen renders into #tabContent through
 * renderTab() — see NOTES about the '#view' wording in the task.
 *
 * This is a CLINIC-STAFF screen, not a public link: no login sharing,
 * no parent/guardian portal, no online checkout. Families pay by phone
 * (or cash / card / check in person) and staff record the payment
 * manually. There is deliberately NO pay link here — the platform has
 * only the $500/month subscription Paddle price, no one-time copay
 * price, so a live pay link cannot exist yet (owner step in NOTES).
 */

const COPAY_METHODS = ['phone', 'cash', 'card', 'check'];

/** Per-patient copay balances + record-payment form + payment history. */
async function renderCopay() {
  await loadCache(['patients', 'claims']); // patientOptions() + claimOptions() only — no auths
  const [{ due }, { payments }] = await Promise.all([
    get(`/api/clinics/${cid()}/copay/due`),
    get(`/api/clinics/${cid()}/copay/payments`),
  ]);
  const today = new Date().toISOString().slice(0, 10);
  const totalDue = due.reduce((sum, d) => sum + Number(d.due || 0), 0);
  return `
  <div class="card">
    <h2>Copays <span class="pill">staff only — no public link</span></h2>
    <p>Copay due is worked out from each patient's authorizations (their per-visit copay) minus the payments recorded here. Nothing is stored as a balance — the due is always calculated fresh from those two numbers.</p>
    <p><strong>Pay by phone — call the clinic.</strong> There is no online copay checkout: families pay by phone, or by cash / card / check in person, and clinic staff record the payment below. Do not send a family a payment link for a copay.</p>
    <div class="statgrid">
      <div class="stat"><div class="n">${money(totalDue)}</div><div class="l">Total copay due (${due.filter((d) => d.due > 0).length} patients)</div></div>
      <div class="stat"><div class="n">${money(payments.reduce((s, p) => s + Number(p.amount || 0), 0))}</div><div class="l">Copays recorded (${payments.length} payments)</div></div>
    </div>
  </div>
  <div class="card">
    <h2>Copay due by patient</h2>
    <table><thead><tr><th>Patient</th><th>Copay (authorizations)</th><th>Paid</th><th>Due</th></tr></thead>
    <tbody>${due.map((d) => `<tr>
      <td><strong>${esc(d.initials)}</strong></td>
      <td>${money(d.copay_total)}</td><td>${money(d.paid_total)}</td>
      <td>${d.due > 0 ? `<strong>${money(d.due)}</strong> ${pillFor('open')}` : `${money(0)} ${pillFor('paid')}`}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="4">No copays due — no patient has a copay on an authorization yet.</td></tr>'}</tbody></table>
    <p class="muted">A patient appears here once an authorization carries a copay amount, or once a payment has been recorded for them. Set the per-visit copay on the authorization (Authorizations tab).</p>
  </div>
  ${canWrite() ? `
  <div class="card">
    <h2>Record a copay payment</h2>
    <p>Use this after the family has paid by phone or in person. The payment is recorded against the patient — link a claim only if you know which one it belongs to.</p>
    <form class="grid" data-form="record-copay-payment">
      <label>Patient<select name="patient_id" required>${patientOptions()}</select></label>
      <label>Amount ($)<input name="amount" type="number" min="0.01" step="0.01" required placeholder="25.00"></label>
      <label>Method<select name="method">${COPAY_METHODS.map((m) => `<option>${m}</option>`).join('')}</select></label>
      <label>Date paid<input name="paid_at" type="date" value="${today}"></label>
      <label>Claim (optional)<select name="claim_id"><option value="">— no claim linked —</option>${claimOptions()}</select></label>
      <label>Notes<input name="notes" placeholder="e.g. Paid by phone"></label>
      <button class="btn" type="submit">Record payment</button>
    </form>
  </div>` : '<div class="card"><p>Viewer accounts are read-only.</p></div>'}
  <div class="card">
    <h2>Payment history</h2>
    <table><thead><tr><th>Date</th><th>Patient</th><th>Amount</th><th>Method</th><th>Recorded by</th><th>Notes</th></tr></thead>
    <tbody>${payments.map((p) => `<tr>
      <td>${esc(String(p.paid_at || '').slice(0, 10))}</td>
      <td><strong>${esc(p.patient_initials)}</strong></td>
      <td>${money(p.amount)}</td><td>${esc(p.method)}</td>
      <td>${esc(p.recorded_by)}</td><td>${esc(p.notes)}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="6">No copay payments recorded yet.</td></tr>'}</tbody></table>
  </div>`;
}
