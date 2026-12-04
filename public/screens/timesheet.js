'use strict';
/* Timesheet Converter — clinic-staff screen (Pass 15, feature 3 of 3).
 *
 * Follows the public/app.js patterns: get, post, esc(), money(), cid(),
 * canWrite(), loadCache(), patientOptions(), toast(). Returns an HTML
 * string like every other render function; the coordinator wires it
 * into TAB_RENDER ('timesheet') and TABS ('Timesheet Converter') and
 * adds a <script src="/screens/timesheet.js"></script> to
 * public/index.html. This screen does NOT touch public/app.js.
 *
 * COORDINATOR CONTRACT — the delegated handler to add in public/app.js:
 *
 *   Form: <form data-form="timesheet"> with fields
 *     patient_id, role, session_type, date, start_time, end_time,
 *     location, authorization_id ('' = no authorization),
 *     modifier_override (optional).
 *
 *   data-action="ts-calculate" — read the form (or call the global
 *     timesheetCollectForm() below, which returns the POST body with
 *     create: false), POST /api/clinics/:cid/timesheet/convert, then
 *     call timesheetShowResult(result) to store it and paint the
 *     result area. On a 400/404/409 the server returns { error } —
 *     show it with toast(msg, true).
 *
 *   data-action="ts-create" — same body with create: true, POST the
 *     same endpoint, then call timesheetShowCreated(payload) to store
 *     the created session and paint it. A 409 means a blocking check
 *     appeared — show the payload's checks via timesheetShowResult.
 *
 *   data-action="ts-create-claim" data-id={sessionId} — POST
 *     /api/clinics/:cid/sessions/:id/create-claim (the existing
 *     endpoint), toast the result, and re-render the tab.
 *
 *   Patient change — when the patient select changes, call
 *     timesheetRefreshAuths() so the authorization select only lists
 *     that patient's authorizations (the screen loads them from the
 *     cache: loadCache(['auths'])).
 *
 *   State: tsLast (last calculation) and tsCreated (last created
 *   session) are module-level, so they survive a re-render of the tab.
 *   Viewers are read-only: the form renders disabled and no
 *   Calculate / Create buttons are shown.
 */

let tsLast = null;
let tsCreated = null;

/** Read the timesheet form into the POST body the route expects. */
function timesheetCollectForm() {
  const form = document.querySelector('[data-form="timesheet"]');
  if (!form) return null;
  const fd = new FormData(form);
  const body = {
    patient_id: Number(fd.get('patient_id')),
    role: String(fd.get('role') || ''),
    session_type: String(fd.get('session_type') || ''),
    date: String(fd.get('date') || ''),
    start_time: String(fd.get('start_time') || ''),
    end_time: String(fd.get('end_time') || ''),
    location: String(fd.get('location') || ''),
    authorization_id: String(fd.get('authorization_id') || ''),
    modifier_override: String(fd.get('modifier_override') || ''),
  };
  if (!body.authorization_id) delete body.authorization_id;
  return body;
}

/** Re-filter the authorization select to the chosen patient's auths. */
function timesheetRefreshAuths() {
  const form = document.querySelector('[data-form="timesheet"]');
  if (!form) return;
  const patientId = Number(form.patient_id && form.patient_id.value);
  const authSel = form.authorization_id;
  if (!authSel) return;
  const auths = (state.cache.auths || []).filter((a) => Number(a.patient_id) === patientId);
  const current = authSel.value;
  authSel.innerHTML = '<option value="">No authorization</option>' + auths.map((a) =>
    `<option value="${a.id}">${esc(a.auth_number)} · ${esc(a.status || '')} · ${a.total_units - (a.units_used || 0)} unit(s) left</option>`).join('');
  if ([...authSel.options].some((o) => o.value === current)) authSel.value = current;
}

function timesheetCheckRow(c) {
  const cls = c.severity === 'error' ? 'bad' : c.severity === 'warning' ? 'warn' : '';
  const label = c.severity === 'error' ? 'Error' : c.severity === 'warning' ? 'Warning' : 'Note';
  return `<li><span class="pill ${cls}">${label}</span> ${esc(c.message || '')}</li>`;
}

function timesheetResultHtml(r) {
  if (!r) return '<p class="muted">Fill in the timesheet and press Calculate — the converted units, CPT, modifiers and scrubber checks appear here.</p>';
  return `
  <div class="statgrid">
    <div class="stat"><div class="n">${r.minutes} min</div><div class="l">Session length</div></div>
    <div class="stat"><div class="n">${r.units} unit(s)</div><div class="l">Billable units${r.leftoverMinutes ? ` · ${r.leftoverMinutes} min unbilled` : ''}</div></div>
    <div class="stat"><div class="n">${esc(r.cpt)}</div><div class="l">CPT code</div></div>
    <div class="stat"><div class="n">${esc((r.modifiers || []).join(', ') || '—')}</div><div class="l">Modifier(s)</div></div>
    <div class="stat"><div class="n">${esc(r.pos)}</div><div class="l">Place of service</div></div>
    <div class="stat"><div class="n">${r.billedAmount === null || r.billedAmount === undefined ? 'Rate not set' : money(r.billedAmount)}</div><div class="l">Billed amount${r.rate !== null && r.rate !== undefined ? ` (${money(r.rate)} / unit)` : ''}</div></div>
  </div>
  ${r.billedAmount === null || r.billedAmount === undefined ? '<p class="muted">No rate is set for this payer and CPT — add it in Fee Schedules before creating the claim. No rate is guessed.</p>' : ''}
  <h3>Checks ${r.canCreate ? '<span class="pill ok">Ready to create</span>' : '<span class="pill bad">Blocked</span>'}</h3>
  ${(r.checks || []).length === 0
    ? '<p>No checks flagged — eligibility, authorization and duplicates all pass.</p>'
    : `<ul>${(r.checks || []).map(timesheetCheckRow).join('')}</ul>`}`;
}

/** Store a calculation result and paint the result area in place. */
function timesheetShowResult(result) {
  tsLast = result || null;
  const area = document.querySelector('#ts-result');
  if (area) area.innerHTML = timesheetResultHtml(tsLast);
  const createBtn = document.querySelector('[data-action="ts-create"]');
  if (createBtn) createBtn.disabled = !(tsLast && tsLast.canCreate);
}

/** Store a created session and paint it (with the draft-claim button). */
function timesheetShowCreated(payload) {
  tsCreated = (payload && payload.session) || null;
  tsLast = payload || tsLast;
  const area = document.querySelector('#ts-created');
  if (area && tsCreated) {
    area.innerHTML = `
    <h3>Session created</h3>
    <p>Session #${tsCreated.id} · ${esc(tsCreated.session_date || '')} · CPT ${esc(tsCreated.cpt_code)} · ${tsCreated.units} unit(s) · ${tsCreated.duration_min} min · completed.</p>
    <p class="muted">${esc(tsCreated.notes || '')}</p>
    <p class="muted">${esc(payload.nextStep || '')}</p>
    <div class="btnrow"><button class="btn" type="button" data-action="ts-create-claim" data-id="${tsCreated.id}">Create draft claim</button></div>`;
  }
  timesheetShowResult(payload);
}

async function renderTimesheet() {
  let patients = [];
  let auths = [];
  try {
    await loadCache(['patients', 'auths']);
    patients = state.cache.patients || [];
    auths = state.cache.auths || [];
  } catch (err) {
    return `<div class="card"><h2>Timesheet Converter</h2><p>Could not load patients — ${esc(err && err.message ? err.message : 'please try again.')}</p></div>`;
  }
  if (patients.length === 0) {
    return `<div class="card"><h2>Timesheet Converter</h2><p>Turn a session's timesheet into billable units — role, times and location in, CPT + modifier + scrubber checks out.</p><p>Add a patient first.</p></div>`;
  }
  const readOnly = !canWrite();
  const today = new Date().toISOString().slice(0, 10);
  const selectedPatient = (tsLast && tsLast.patient_id) || patients[0].id;
  const patientAuths = auths.filter((a) => Number(a.patient_id) === Number(selectedPatient));
  const disabled = readOnly ? 'disabled' : '';
  const html = `
  <div class="card">
    <h2>Timesheet Converter</h2>
    <p>Turn a session's timesheet into billable units — role, times and location in, CPT + modifier + scrubber checks out.</p>
    ${readOnly ? '<p><span class="pill warn">Read-only</span> Viewer accounts cannot calculate or create sessions.</p>' : ''}
    <form class="grid" data-form="timesheet">
      <label>Patient<select name="patient_id" ${disabled}>${patientOptions(selectedPatient)}</select></label>
      <label>Role<select name="role" ${disabled}><option>RBT</option><option>BCaBA</option><option>BCBA</option></select></label>
      <label>Session type<select name="session_type" ${disabled}>
        <option value="assessment">Assessment — CPT 97151</option>
        <option value="direct" selected>Direct 1:1 Therapy — CPT 97153</option>
        <option value="supervision">Protocol Modification / Supervision — CPT 97155</option>
        <option value="family">Family Guidance — CPT 97156</option>
        <option value="qhp-direct">QHP Direct Treatment — CPT 97173 (2027)</option>
        <option value="non-face-to-face">QHP Non-Face-to-Face — CPT 97180, weekly (2027)</option>
      </select></label>
      <label>Date<input name="date" type="date" value="${today}" ${disabled}></label>
      <label>Start time<input name="start_time" type="time" value="09:00" ${disabled}></label>
      <label>End time<input name="end_time" type="time" value="10:00" ${disabled}></label>
      <label>Location<select name="location" ${disabled}>
        <option value="home">Home — POS 12</option>
        <option value="clinic">Clinic — POS 11</option>
        <option value="school">School — POS 03</option>
        <option value="telehealth">Telehealth — POS 02</option>
      </select></label>
      <label>Authorization<select name="authorization_id" ${disabled}>
        <option value="">No authorization</option>
        ${patientAuths.map((a) => `<option value="${a.id}">${esc(a.auth_number)} · ${esc(a.status || '')} · ${a.total_units - (a.units_used || 0)} unit(s) left</option>`).join('')}
      </select></label>
      <label>Modifier override (optional)<input name="modifier_override" type="text" placeholder="e.g. HP — leave blank to use the auto-mapped modifier" ${disabled}></label>
    </form>
    ${readOnly ? '' : `
    <div class="btnrow">
      <button class="btn" type="button" data-action="ts-calculate">Calculate</button>
      <button class="btn" type="button" data-action="ts-create" ${tsLast && tsLast.canCreate ? '' : 'disabled'}>Create session</button>
    </div>`}
  </div>
  <div class="card">
    <h2>Result</h2>
    <div id="ts-result">${timesheetResultHtml(tsLast)}</div>
    <div id="ts-created">${tsCreated ? `<h3>Session created</h3><p>Session #${tsCreated.id} · ${esc(tsCreated.session_date || '')} · CPT ${esc(tsCreated.cpt_code)} · ${tsCreated.units} unit(s) · completed.</p><div class="btnrow"><button class="btn" type="button" data-action="ts-create-claim" data-id="${tsCreated.id}">Create draft claim</button></div>` : ''}</div>
  </div>`;

  const view = document.querySelector('#view');
  if (view) view.innerHTML = html;
  return html;
}
