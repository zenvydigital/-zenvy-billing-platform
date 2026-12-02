'use strict';
/* Multi-location support — clinic locations screen (Pass 7).
 *
 * Follows the public/app.js patterns: get/post/patch/del, esc(), money(),
 * pillFor(), toast(), cid(), canWrite(), isClinicOwner(), loadCache(),
 * patientOptions(), claimOptions(). Returns an HTML string like every
 * other render function in app.js; the coordinator wires it into
 * TAB_RENDER ('locations') and TABS ('Locations') and adds the
 * data-form / data-action cases listed in NOTES-copay-locations.md.
 * The screen renders into #tabContent through renderTab() — see NOTES
 * about the '#view' wording in the task.
 *
 * Rules shown here: the clinic's first location is its primary location
 * automatically; only one location is primary at a time; the primary
 * location cannot be deleted until another is made primary; records
 * with no location belong to the main location.
 */

const LOCATION_TIMEZONES = [
  'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles',
  'America/Anchorage', 'Pacific/Honolulu',
];

function locationOptions(locations, selected) {
  return locations.map((l) => `<option value="${l.id}" ${l.id === selected ? 'selected' : ''}>${esc(l.name)}${l.is_primary ? ' (primary)' : ''}</option>`).join('');
}

/** Manage locations, assign records to them, and per-location totals. */
async function renderLocations() {
  await loadCache();
  const [{ locations }, { summary }] = await Promise.all([
    get(`/api/clinics/${cid()}/locations`),
    get(`/api/clinics/${cid()}/locations/summary`),
  ]);
  const auths = (state.cache.auths || []);
  const owner = isClinicOwner();
  return `
  <div class="card">
    <h2>Locations <span class="pill">multi-location</span></h2>
    <p>One clinic, several offices. Patients, claims and authorizations with no location belong to the clinic's main location. The first location you add becomes the primary location automatically, and only one location is primary at a time.</p>
    ${owner && canWrite() ? `
    <form class="grid" data-form="add-location">
      <label>Location name<input name="name" required placeholder="e.g. Downtown Clinic"></label>
      <label>City<input name="city" placeholder="Columbus"></label>
      <label>State<input name="state" placeholder="OH" maxlength="2"></label>
      <label>Timezone<select name="timezone">${LOCATION_TIMEZONES.map((tz) => `<option>${tz}</option>`).join('')}</select></label>
      <span></span><span></span><span></span>
      <button class="btn" type="submit">Add location</button>
    </form>` : '<p>Only the clinic owner can add, edit or delete locations.</p>'}
    <table><thead><tr><th>Name</th><th>City / State</th><th>Timezone</th><th>Primary</th><th></th></tr></thead>
    <tbody>${locations.map((l) => `<tr>
      <td><strong>${esc(l.name)}</strong></td>
      <td>${esc(l.city || '')} ${esc(l.state || '')}</td>
      <td>${esc(l.timezone)}</td>
      <td>${l.is_primary ? pillFor('active') : ''}</td>
      <td>${owner && canWrite() ? `
        ${l.is_primary ? '' : `<button class="btn ghost small" data-action="set-primary-location" data-id="${l.id}">Set primary</button>`}
        <button class="btn danger small" data-action="delete-location" data-id="${l.id}" ${l.is_primary ? 'disabled title="Set another location as primary first"' : ''}>Delete</button>` : ''}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="5">No locations yet — add the first one above (it becomes the primary location).</td></tr>'}</tbody></table>
  </div>
  ${owner && canWrite() && locations.length > 0 ? `
  <div class="card">
    <h2>Edit a location</h2>
    <p>Leave a field blank to keep its current value. Tick "Make primary" to move the primary flag to this location.</p>
    <form class="grid" data-form="edit-location">
      <label>Location<select name="location_id">${locationOptions(locations)}</select></label>
      <label>Name<input name="name" placeholder="New name (blank = keep)"></label>
      <label>City<input name="city" placeholder="Blank = keep"></label>
      <label>State<input name="state" maxlength="2" placeholder="Blank = keep"></label>
      <label>Timezone<select name="timezone"><option value="">— keep —</option>${LOCATION_TIMEZONES.map((tz) => `<option>${tz}</option>`).join('')}</select></label>
      <label>Make primary<input name="is_primary" type="checkbox"></label>
      <button class="btn" type="submit">Save changes</button>
    </form>
  </div>` : ''}
  <div class="card">
    <h2>Per-location totals</h2>
    <table><thead><tr><th>Location</th><th>Claims</th><th>Billed</th><th>Recovered</th><th>Open AR</th></tr></thead>
    <tbody>${summary.map((s) => `<tr>
      <td><strong>${esc(s.location_name)}</strong>${s.is_primary ? ' ' + pillFor('active') : ''}</td>
      <td>${s.claim_count}</td><td>${money(s.billed)}</td><td>${money(s.recovered)}</td><td>${money(s.open_ar)}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="5">No claims yet.</td></tr>'}</tbody></table>
  </div>
  ${canWrite() && locations.length > 0 ? `
  <div class="card">
    <h2>Assign a location</h2>
    <p>Give a patient, claim or authorization a location. Choose "Main location (unassigned)" to clear it back to the main location.</p>
    <form class="grid" data-form="assign-location">
      <label>Patient<select name="patient_id"><option value="">— none —</option>${patientOptions()}</select></label>
      <label>Location<select name="location_id"><option value="">Main location (unassigned)</option>${locationOptions(locations)}</select></label>
      <button class="btn" type="submit">Assign patient</button>
    </form>
    <form class="grid" data-form="assign-location">
      <label>Claim<select name="claim_id"><option value="">— none —</option>${claimOptions()}</select></label>
      <label>Location<select name="location_id"><option value="">Main location (unassigned)</option>${locationOptions(locations)}</select></label>
      <button class="btn" type="submit">Assign claim</button>
    </form>
    <form class="grid" data-form="assign-location">
      <label>Authorization<select name="authorization_id"><option value="">— none —</option>${auths.map((a) => `<option value="${a.id}">${esc(a.auth_number)} · ${esc(a.patient_initials)}</option>`).join('')}</select></label>
      <label>Location<select name="location_id"><option value="">Main location (unassigned)</option>${locationOptions(locations)}</select></label>
      <button class="btn" type="submit">Assign authorization</button>
    </form>
  </div>` : ''}`;
}
