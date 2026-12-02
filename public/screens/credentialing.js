'use strict';
/* Credentialing tracker screen (B.1) — provider credentials + expiry.
 *
 * Loaded after public/app.js; uses its helpers (get/post/patch/del,
 * esc(), pillFor(), toast(), cid(), canWrite()) and the same card /
 * grid-form / table markup as the other screens.
 *
 * Exposes one function the coordinator wires in:
 *   async function renderCredentialing()
 * It renders into #view when that element exists (the wiring the task
 * asked for); otherwise it returns the HTML string, so the coordinator
 * can also drop it into TAB_RENDER like every other screen and let
 * renderTab() assign it to #tabContent.
 *
 * Sidebar label: 'Credentialing' — tab key: 'credentialing'.
 * All event wiring (add / edit / renew / delete) is self-contained in
 * this file: it attaches its own submit + click handlers to the rendered
 * container, so nothing needs adding to app.js's delegated handlers.
 */

function credPill(status) {
  // pillFor() in app.js has no valid/expiring/lapsed entries; map them to
  // its ok / warn / bad classes in the same markup style.
  const cls = status === 'valid' ? 'ok' : status === 'expiring' ? 'warn' : status === 'lapsed' ? 'bad' : '';
  return `<span class="pill ${cls}">${esc(status)}</span>`;
}

function credDaysLabel(c) {
  if (c.days_left < 0) return `${-c.days_left}d overdue`;
  if (c.days_left === 0) return 'expires today';
  if (c.days_left === 1) return '1 day left';
  return `${c.days_left}d left`;
}

async function renderCredentialing() {
  // Parallel (B6): the two reads are independent — awaiting them one
  // after another doubled this tab's skeleton time.
  const [{ credentials }, exp] = await Promise.all([
    get(`/api/clinics/${cid()}/credentials`),
    get(`/api/clinics/${cid()}/credentials/expiring`),
  ]);
  const lapsed = credentials.filter((c) => c.status === 'lapsed');
  const expiring = credentials.filter((c) => c.status === 'expiring');

  const html = `
  <div class="card">
    <h2>Credentialing <span class="pill">${credentials.length} provider${credentials.length === 1 ? '' : 's'}</span></h2>
    <p>Licenses and payer credentials for this clinic's providers. A credential is <strong>expiring</strong> when it runs out within 90 days and <strong>lapsed</strong> once its expiry date has passed — a lapsed provider should not bill until renewed.</p>
    ${lapsed.length ? `
    <div class="alert-item bad">
      <div><strong>${lapsed.length} lapsed credential${lapsed.length === 1 ? '' : 's'} — action needed</strong><br>
      ${lapsed.map((c) => `<strong>${esc(c.name)}</strong> (${esc(c.role || 'no role')}) — expired ${esc(c.expiry_date)}${c.payer ? ` · ${esc(c.payer)}` : ''}`).join('<br>')}
      <br>Renew below (edit the expiry date) before this provider's sessions are billed.</div>
    </div>` : ''}
    ${!lapsed.length && expiring.length ? `
    <p><span class="pill warn">${expiring.length} expiring within 90 days</span> ${expiring.map((c) => `${esc(c.name)} (${credDaysLabel(c)})`).join(' · ')}</p>` : ''}
    ${canWrite() ? `
    <form class="grid" data-form="add-credential">
      <label>Provider name<input name="name" required placeholder="e.g. Jane Doe"></label>
      <label>Role<input name="role" placeholder="BCBA / RBT / BCaBA"></label>
      <label>Credential / license #<input name="credential_number"></label>
      <label>Payer (if payer-specific)<input name="payer" placeholder="BCBS / Aetna / UHC"></label>
      <label>Expiry date<input name="expiry_date" type="date" required></label>
      <label>Notes<input name="notes"></label>
      <span></span><span></span><span></span>
      <button class="btn" type="submit">Add credential</button>
    </form>` : '<p>Viewer accounts are read-only.</p>'}
    <div id="credEditBox"></div>
    <table><thead><tr><th>Provider</th><th>Role</th><th>Credential #</th><th>Payer</th><th>Expires</th><th>Status</th><th></th></tr></thead>
    <tbody>${credentials.map((c) => `<tr>
      <td><strong>${esc(c.name)}</strong></td>
      <td>${esc(c.role)}</td><td>${esc(c.credential_number)}</td><td>${esc(c.payer)}</td>
      <td>${esc(c.expiry_date)} <span class="pill ${c.status === 'lapsed' ? 'bad' : c.days_left <= 30 ? 'warn' : ''}">${credDaysLabel(c)}</span></td>
      <td>${credPill(c.status)}</td>
      <td>${canWrite() ? `
        <button class="btn ghost small" data-action="cred-edit" data-id="${c.id}">Edit</button>
        <button class="btn small" data-action="cred-renew" data-id="${c.id}">Renew</button>
        <button class="btn danger small" data-action="cred-delete" data-id="${c.id}">Delete</button>` : ''}</td>
    </tr>`).join('') || '<tr class="empty-row"><td colspan="7">No credentials yet — add the first provider above.</td></tr>'}</tbody></table>
    <p class="muted">Expiring soon: ${exp.summary.within_30} within 30 days · ${exp.summary.within_60} within 60 days · ${exp.summary.within_90} within 90 days · ${exp.summary.lapsed} lapsed.</p>
  </div>`;

  const view = document.querySelector('#view');
  if (view) {
    view.innerHTML = html;
    wireCredentialing(view);
    return;
  }
  // No #view element (the app uses #tabContent via renderTab): return the
  // HTML and wire it once the coordinator drops it into the page.
  setTimeout(() => {
    const host = document.querySelector('#tabContent');
    if (host) wireCredentialing(host);
  }, 0);
  return html;
}

function wireCredentialing(root) {
  if (!root || root._credWired) return;
  root._credWired = true;

  root.addEventListener('submit', async (e) => {
    const form = e.target;
    if (!form.dataset || (form.dataset.form !== 'add-credential' && form.dataset.form !== 'edit-credential')) return;
    e.preventDefault();
    const data = {};
    for (const el of new FormData(form).entries()) data[el[0]] = el[1];
    try {
      if (form.dataset.form === 'add-credential') {
        await post(`/api/clinics/${cid()}/credentials`, data);
        toast('Credential added.');
      } else {
        await patch(`/api/clinics/${cid()}/credentials/${form.dataset.id}`, data);
        toast('Credential updated.');
      }
      renderTab();
    } catch (err) {
      toast(err.message, true);
    }
  });

  root.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn || !btn.dataset.action.startsWith('cred-')) return;
    const action = btn.dataset.action;
    if (action === 'cred-edit-cancel') {
      const box = root.querySelector('#credEditBox');
      if (box) box.innerHTML = '';
      return;
    }
    const id = btn.dataset.id;
    try {
      if (action === 'cred-delete') {
        if (!confirm('Delete this credential?')) return;
        await del(`/api/clinics/${cid()}/credentials/${id}`);
        toast('Credential deleted.');
        renderTab();
        return;
      }
      // Edit and Renew both open the same inline form; Renew pre-fills
      // only the expiry date so the user just enters the new one.
      const { credentials } = await get(`/api/clinics/${cid()}/credentials`);
      const c = credentials.find((x) => String(x.id) === String(id));
      if (!c) { toast('Credential not found.', true); return; }
      const box = root.querySelector('#credEditBox');
      const renewing = action === 'cred-renew';
      box.innerHTML = `
      <div class="card">
        <h3>${renewing ? `Renew credential — ${esc(c.name)}` : `Edit credential — ${esc(c.name)}`}</h3>
        <form class="grid" data-form="edit-credential" data-id="${c.id}">
          <label>Provider name<input name="name" required value="${esc(c.name)}"></label>
          <label>Role<input name="role" value="${esc(c.role)}"></label>
          <label>Credential / license #<input name="credential_number" value="${esc(c.credential_number)}"></label>
          <label>Payer<input name="payer" value="${esc(c.payer)}"></label>
          <label>Expiry date<input name="expiry_date" type="date" required value="${renewing ? '' : esc(c.expiry_date)}" ${renewing ? 'autofocus' : ''}></label>
          <label>Notes<input name="notes" value="${esc(c.notes)}"></label>
          <span></span>
          <button class="btn" type="submit">${renewing ? 'Save new expiry date' : 'Save changes'}</button>
          <button class="btn ghost" type="button" data-action="cred-edit-cancel">Cancel</button>
        </form>
      </div>`;
      box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (err) {
      toast(err.message, true);
    }
  });
}
