'use strict';
/* My Connections — self-service integrations (Pass 7, workstream B.8).
 *
 * Follows the public/app.js patterns: get/post/patch/del, esc(),
 * pillFor(), toast(), cid(), isClinicOwner(), canWrite(). Returns an
 * HTML string like every other render function in app.js; the
 * coordinator wires it into TAB_RENDER ('connections') and TABS
 * ('My Connections') — or merges it into the Integrations tab — and
 * adds the data-form / data-action cases listed in
 * NOTES-integrations.md. The screen renders into #tabContent through
 * renderTab() (the app has no #view element — renderTab puts the
 * returned HTML into #tabContent).
 *
 * What the clinic sees per vendor: a status pill + plain-language
 * reason, what syncs in and out, a credential form (fields per
 * authKind), a Test connection button, a sync-enable toggle + four
 * scope checkboxes, and a remove-credentials button. Credential
 * values are never shown back — a saved credential only ever shows
 * as "Saved".
 *
 * Honest copy on the page: the global banner always says Simulation
 * mode — no live vendor data has been synced. "Test connection" only
 * checks that the saved credentials are shaped right; it never calls
 * the vendor and never syncs data. Zenvy staff never see or handle a
 * clinic's vendor passwords — the clinic enters them here itself.
 * For OAuth vendors (Availity, Change Healthcare, Optum) the page
 * takes a client ID + client secret for now; the OAuth redirect /
 * sign-in flow is a follow-up and is NOT built — the page says so.
 */

function connPill(status) {
  if (status === 'connected') return pillFor('passed');
  if (status === 'error') return pillFor('failed');
  return pillFor('pending');
}

function connStatusLabel(status) {
  if (status === 'connected') return 'Connected';
  if (status === 'error') return 'Error';
  return 'Not connected';
}

/** Per-vendor card: status, sync mapping, credentials, test, sync scope. */
function connCard(c) {
  const owner = isClinicOwner();
  // Pass 17 (Stedi): choice fields render as a <select> (environment:
  // sandbox / production). Every other field is a TEXT input, not a
  // password input — a password-type field gets auto-filled by the
  // browser's saved site login (the app password), which overwrites the
  // pasted API key and makes every test fail "Unauthorized". A text
  // input is never auto-filled with a password, and the pasted key is
  // visible so the owner can verify the full key is there before saving.
  // autocomplete="new-password" is the extra guard: without it the
  // browser autofills the saved EMAIL into a text field instead (that
  // happened on 5 Dec ~02:00 PKT — the email got saved as the credential
  // and the user had to remove it). "new-password" tells the browser
  // this is a fresh credential, not an existing login, so it must not
  // autofill anything.
  const fieldInputs = c.credentialFields.map((f) => {
    if (f.type === 'select' && Array.isArray(f.options)) {
      return `
      <label>${esc(f.label)}<select name="${esc(f.key)}" required>${f.options.map((o) => `<option value="${esc(o)}">${o === 'sandbox' ? 'Sandbox — test only, no real claims' : o === 'production' ? 'Production — real payer routing' : esc(o)}</option>`).join('')}</select></label>`;
    }
    return `
      <label>${esc(f.label)}<input name="${esc(f.key)}" type="text" autocomplete="new-password" spellcheck="false" autocapitalize="off"
        placeholder="${c.hasCredentials ? 'Saved — enter a new value to replace it' : `Enter your ${esc(f.label)}`}" required></label>`;
  }).join('');
  const scopeBoxes = [
    ['sync_sessions', 'Sessions'],
    ['sync_authorizations', 'Authorizations'],
    ['sync_claims', 'Claims'],
    ['sync_era', 'ERA / payments'],
  ].map(([key, label]) => `
      <label class="check"><input type="checkbox" name="${key}" ${c[key] ? 'checked' : ''} ${!owner || !c.hasCredentials ? 'disabled' : ''}> ${label}</label>`).join('');
  // Pass 17 (Stedi): the environment is visible as a badge — a sandbox
  // key must never be mistaken for a live one.
  const envBadge = c.vendor === 'stedi' && c.environment
    ? (c.sandbox ? ' <span class="pill warn">Sandbox — test only</span>' : ' <span class="pill ok">Live</span>')
    : '';
  return `
  <div class="card">
    <h2>${esc(c.label)} ${connPill(c.status)} <span class="muted">${connStatusLabel(c.status)}</span>${envBadge}</h2>
    <p><strong>${esc(c.kind)}</strong> — ${esc(c.what)}</p>
    <p>${esc(c.statusReason)}</p>
    ${c.vendor === 'stedi' ? `<p class="muted">Stedi is the one live clearinghouse: “Test connection” really asks Stedi to check this key (a Payer Network search — no claim is submitted, no data is synced). The other vendors’ tests only check that the saved credentials are shaped right.</p>` : ''}
    ${c.lastTestAt ? `<p class="muted">Last test: ${esc(String(c.lastTestAt).slice(0, 19).replace('T', ' '))} — ${esc(c.lastTestResult || '')}${c.lastTestError ? ` — ${esc(c.lastTestError)}` : ''}</p>` : ''}
    <p><strong>Syncs in:</strong> ${c.syncIn.map((s) => esc(s)).join(' · ')}</p>
    <p><strong>Syncs out:</strong> ${c.syncOut.map((s) => esc(s)).join(' · ')}</p>
    ${c.authKind === 'oauth' ? `<p class="muted">Sign-in with ${esc(c.label)} (OAuth) is coming — for now, paste the client ID and client secret from your ${esc(c.label)} developer account. No redirect or sign-in happens yet.</p>` : ''}
    ${owner ? `
    <form class="grid" data-form="conn-credentials" data-vendor="${esc(c.vendor)}">
      ${fieldInputs}
      <button class="btn" type="submit">Save credentials</button>
    </form>
    <div class="btnrow">
      <button class="btn" data-action="conn-test" data-id="${esc(c.vendor)}" ${!c.hasCredentials ? 'disabled' : ''}>Test connection</button>
      ${c.hasCredentials ? `<button class="btn danger" data-action="conn-delete" data-id="${esc(c.vendor)}">Remove credentials</button>` : ''}
    </div>
    <form class="grid" data-form="conn-sync" data-vendor="${esc(c.vendor)}">
      <label class="check"><input type="checkbox" name="sync_enabled" ${c.syncEnabled ? 'checked' : ''} ${!c.hasCredentials ? 'disabled' : ''}> <strong>Sync enabled</strong> — ${c.hasCredentials ? 'turn this on once the test has passed' : 'save credentials and pass the test first'}</label>
      ${scopeBoxes}
      <button class="btn ghost" type="submit">Save sync choices</button>
    </form>` : '<p class="muted">Only the clinic owner can connect a system or change sync settings.</p>'}
    <details><summary>What the clinic must obtain for live (${esc(c.label)})</summary>
      <ol>${c.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>
    </details>
  </div>`;
}

/** My Connections — the clinic connects its own systems itself. */
async function renderClinicConnections() {
  const { connections, banner, split } = await get(`/api/clinics/${cid()}/connections`);
  const connected = connections.filter((c) => c.status === 'connected').length;
  const errors = connections.filter((c) => c.status === 'error').length;
  return `
  <div class="card">
    <h2>My Connections <span class="pill sim">Simulation mode — no live vendor data has been synced</span></h2>
    <p>${esc(banner)}</p>
    <p>${esc(split)}</p>
    <p><strong>5-minute setup:</strong> enter the credentials for a system below → Test connection → choose what syncs → turn sync on. Zenvy staff never see or handle your vendor passwords — you enter them here yourself, and there is no waiting on us.</p>
    <p><strong>Test connection</strong> only checks that what you saved is shaped like a real credential. It never calls the vendor and never moves any data. Until a live connection exists, the working path is file upload: ERA file, aging report and CSV import — the bridge, not a failure.</p>
    <div class="statgrid">
      <div class="stat"><div class="n">${connected} / ${connections.length}</div><div class="l">Connected</div></div>
      <div class="stat"><div class="n">${errors}</div><div class="l">Need attention</div></div>
      <div class="stat"><div class="n">${connections.filter((c) => c.hasCredentials).length}</div><div class="l">Credentials saved</div></div>
    </div>
  </div>
  ${connections.map((c) => connCard(c)).join('')}`;
}
