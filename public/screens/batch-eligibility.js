'use strict';
/* Batch eligibility screen (B.3).
 *
 * Loaded after public/app.js — uses its helpers: get/post/patch, esc,
 * pillFor, toast, cid, canWrite.
 * Returns an HTML string for the coordinator to render into the tab
 * container (#tabContent in the live app; the task brief calls it #view).
 *
 * HONEST LIMIT, shown on the screen itself: there is no live payer
 * connection (Availity 270/271) yet. This screen only creates the pending
 * list and records each payer's answer as the biller learns it. Nothing
 * here is ever shown as "eligible" unless a payer actually said so.
 *
 * Wiring the coordinator must add (public/app.js):
 *   - Tab key 'batch-eligibility', sidebar label 'Batch Eligibility'
 *     (see NOTES-era-batch.md).
 *   - Submit branches for data-form="batch-eligibility" and
 *     data-form="record-verification-result" (snippets in NOTES).
 *     NOTE: app.js formData() collapses same-name checkboxes, so the
 *     batch handler must read the checked boxes directly from the form
 *     (querySelectorAll), not from `data`.
 */

async function renderBatchEligibility() {
  const [patientsRes, verificationsRes] = await Promise.all([
    get(`/api/clinics/${cid()}/patients`),
    get(`/api/clinics/${cid()}/verifications`),
  ]);
  const patients = patientsRes.patients;
  const verifications = verificationsRes.verifications;
  const pendingByPatient = new Set(
    verifications.filter((v) => v.status === 'pending').map((v) => v.patient_id)
  );
  return `
  <div class="card">
    <h2>Batch eligibility</h2>
    <p><strong>Batch verification — record each payer's answer; live auto-check needs a payer connection (Availity 270/271).</strong></p>
    <p>Pick patients, start the batch, then work the list: call or check each payer and record what they said. A patient who already has a pending verification is left out of the next batch — they are already on the list.</p>
    ${canWrite() ? `
    <form data-form="batch-eligibility">
      <table><thead><tr><th></th><th>Patient</th><th>Payer</th><th>Already on the list?</th></tr></thead>
      <tbody>${patients.map((p) => `<tr>
        <td><input type="checkbox" name="patient_ids" value="${p.id}" ${pendingByPatient.has(p.id) ? 'disabled' : ''}></td>
        <td><strong>${esc(p.initials)}</strong></td><td>${esc(p.payer)}</td>
        <td>${pendingByPatient.has(p.id) ? 'Yes — pending verification already open' : 'No'}</td>
      </tr>`).join('') || '<tr class="empty-row"><td colspan="4">No patients yet — add patients first.</td></tr>'}</tbody></table>
      <p><button class="btn" type="submit">Start batch verification</button></p>
    </form>` : ''}
  </div>
  <div class="card">
    <h2>Results — record the payer's answer</h2>
    <p>Eligible = the payer confirmed coverage. Not eligible = the payer said no. Needs info = the payer needs something first — the row stays pending so it is not lost.</p>
    <table><thead><tr><th>Patient</th><th>Payer</th><th>Status</th><th>Coverage</th><th>Result</th></tr></thead>
    <tbody>${verifications.map((v) => `<tr>
      <td><strong>${esc(v.patient_initials)}</strong></td><td>${esc(v.payer)}</td><td>${pillFor(v.status)}</td>
      <td>${esc(v.coverage_start || '')} → ${esc(v.coverage_end || '')}</td>
      <td>${canWrite() ? `
        <form data-form="record-verification-result" class="grid">
          <input type="hidden" name="verification_id" value="${v.id}">
          <label>Result
            <select name="result">
              <option value="eligible" ${v.status === 'eligible' ? 'selected' : ''}>Eligible</option>
              <option value="not_eligible" ${v.status === 'ineligible' ? 'selected' : ''}>Not eligible</option>
              <option value="needs_info" ${v.status === 'pending' ? 'selected' : ''}>Needs info</option>
            </select>
          </label>
          <label>Coverage start<input name="coverage_start" type="date" value="${esc(v.coverage_start || '')}"></label>
          <label>Coverage end<input name="coverage_end" type="date" value="${esc(v.coverage_end || '')}"></label>
          <label>Notes<input name="notes" value="${esc(v.notes || '')}" placeholder="What the payer said"></label>
          <button class="btn small" type="submit">Record result</button>
        </form>` : esc(v.notes || '')}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="5">No verifications yet — start a batch above.</td></tr>'}</tbody></table>
  </div>`;
}
