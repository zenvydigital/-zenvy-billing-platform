'use strict';
/* Zenvy Agent — in-app AI agent panel (Pass 11).
 *
 * Fragment, not a standalone page. The coordinator wires it:
 *   - add <script src="/agent.js"></script> to public/index.html
 *     AFTER public/app.js (it uses app.js globals: get, post, esc,
 *     money, cid, toast, state)
 *   - add ['agent', 'Zenvy Agent'] to TABS in public/app.js
 *   - add agent: (...a) => renderAgent(...a) to TAB_RENDER in
 *     public/app.js
 *
 * async function renderAgent() returns the HTML string (the same
 * pattern as the other render* functions in app.js, which renderTab
 * drops into #tabContent). Listeners are attached on the next tick,
 * after renderTab has set innerHTML.
 *
 * Navy/gold Zenvy branding, BEST/smooth standard, mobile verified
 * (single-column cards, wrapping buttons, chat input that stays
 * usable on a narrow screen). Header shows OUR logo —
 * /logo-light.png on navy, consistent with the branded emails.
 *
 * What the panel does (all clinic-scoped, all audited server-side):
 *   - Daily brief button (POST /agent/brief)
 *   - Watch list (GET /agent/watch) — denials, old AR, expiring
 *     auths, each with its one-click action
 *   - Action buttons: appeal letter, batch eligibility, AR
 *     follow-up, scrub claims, auth renewals, weekly report
 *     (POST /agent/actions) — every action is PREPARED, never sent
 *     to a payer or paid; the result always names what the owner
 *     must still approve
 *   - Chat (POST /agent/chat) — English + Urdu, grounded in the
 *     clinic's real data; the mode badge says honestly whether the
 *     AI chat is connected or the answer is data-grounded
 */

let agentChatLog = [];

function agentModeBadge(aiConnected, mode) {
  if (aiConnected && mode === 'ai') return '<span class="pill ok">AI connected</span>';
  return '<span class="pill warn">Data-grounded — AI chat not connected yet</span>';
}

function agentWatchItemHtml(w) {
  const sev = w.severity === 'urgent' ? 'bad' : w.severity === 'high' ? 'warn' : '';
  const btn = w.action === 'appeal-letter' && w.denialId
    ? `<button class="btn" data-agent-item-action="appeal-letter" data-denial-id="${w.denialId}">Draft appeal letter</button>`
    : w.action === 'ar-follow-up'
      ? `<button class="btn" data-agent-item-action="ar-follow-up">Draft follow-up</button>`
      : w.action === 'auth-renewals'
        ? `<button class="btn" data-agent-item-action="auth-renewals">Renewal checklist</button>`
        : '';
  return `<div style="padding:12px 0;border-bottom:1px solid var(--line-soft)">
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
      <span class="pill ${sev}">${esc(w.severity)}</span>
      <strong>${esc(w.title)}</strong>
      ${w.amount ? `<span class="muted">${money(w.amount)}</span>` : ''}
    </div>
    <p class="muted" style="margin:4px 0 8px">${esc(w.detail || '')}${w.deadline ? ` Appeal deadline: ${esc(w.deadline)}.` : ''}</p>
    ${btn}
  </div>`;
}

function agentResultHtml(title, bodyHtml, approvalNote) {
  return `<div class="card" id="agentResultCard">
    <h2>${esc(title)}</h2>
    ${bodyHtml}
    ${approvalNote ? `<p style="background:var(--gold-soft);border:1px solid var(--gold-line);border-radius:8px;padding:10px 12px"><strong>Needs your approval:</strong> ${esc(approvalNote)}</p>` : ''}
  </div>`;
}

function agentActionButtonsHtml() {
  const defs = [
    ['appeal-letter', 'Draft appeal letter', 'From the oldest open denial'],
    ['batch-eligibility', 'Run batch eligibility', 'Pending checks for active patients'],
    ['ar-follow-up', 'AR follow-up', 'Oldest AR first, draft included'],
    ['scrub-claims', 'Scrub claims', 'Flags errors, lists fixes for you'],
    ['auth-renewals', 'Auth renewal checklists', 'Authorizations ending in 30 days'],
    ['weekly-report', 'Weekly report', 'Report + digest preview, not sent'],
  ];
  return defs.map(([a, label, sub]) =>
    `<div style="flex:1 1 200px;min-width:200px;border:1px solid var(--line);border-radius:12px;padding:14px">
      <button class="btn" style="width:100%" data-agent-action="${a}">${label}</button>
      <p class="muted" style="margin:8px 0 0">${sub}</p>
    </div>`).join('');
}

async function renderAgent() {
  let watch = [];
  let counts = {};
  try {
    const w = await get(`/api/clinics/${cid()}/agent/watch`);
    watch = w.watch || [];
    counts = w.counts || {};
  } catch { /* watch is a nicety — the panel still loads without it */ }

  const html = `
  <div class="card" style="background:var(--navy);border-color:var(--navy);color:#fff">
    <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap">
      <img src="/logo-light.png" alt="Zenvy Digitals logo" style="height:44px;object-fit:contain">
      <div style="flex:1;min-width:200px">
        <h2 style="color:#fff;margin:0">Zenvy Agent</h2>
        <p style="color:#dbe4ef;margin:4px 0 0">Your clinic's own AI agent — it watches your denials, AR and authorizations, answers from your real data, and does the prep work. Nothing is ever sent to a payer or paid without your approval.</p>
      </div>
      <span class="pill" style="background:var(--gold);color:var(--navy);border:none">Zenvy Agent</span>
    </div>
  </div>

  <div class="card">
    <h2>Daily brief</h2>
    <p class="muted">What needs attention today, the top 3 actions, and the money at stake — from this clinic's real data.</p>
    <div class="btnrow"><button class="btn" id="agentBriefBtn">Get daily brief</button></div>
    <div id="agentBriefOut" style="margin-top:12px"></div>
  </div>

  <div class="card">
    <h2>Needs attention ${watch.length ? `<span class="pill warn">${watch.length} item${watch.length === 1 ? '' : 's'}</span>` : ''}</h2>
    <p class="muted">Open AR ${money(counts.openAr)} across ${counts.openArClaims || 0} claims · ${counts.openDenials || 0} open denials · ${counts.expiringAuths || 0} authorizations expiring soon.</p>
    ${watch.length ? watch.map(agentWatchItemHtml).join('') : '<p>No open denials, no old AR, no authorizations expiring soon. Everything looks clear.</p>'}
  </div>

  <div class="card">
    <h2>Ask Zenvy Agent to do it</h2>
    <p class="muted">Each action prepares the work and tells you what still needs your approval. The agent never submits a claim, never files an appeal, never pays anything and never deletes data.</p>
    <div style="display:flex;gap:12px;flex-wrap:wrap">${agentActionButtonsHtml()}</div>
    <div id="agentActionOut" style="margin-top:12px"></div>
  </div>

  <div class="card">
    <h2>Chat with Zenvy Agent</h2>
    <p class="muted">Ask about denials, AR, authorizations or recoveries — in English or Urdu. Answers come only from your clinic's real numbers; if the data isn't there, the agent says so.</p>
    <div id="agentChatLog" style="display:flex;flex-direction:column;gap:10px;margin:12px 0;max-height:420px;overflow-y:auto"></div>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <input id="agentChatInput" type="text" placeholder="Ask about denials, AR, authorizations…" autocomplete="off"
        style="flex:1;min-width:200px;padding:10px 12px;border:1px solid var(--line);border-radius:8px;font-size:15px">
      <button class="btn" id="agentChatSend">Send</button>
    </div>
    <p class="muted" id="agentChatMode" style="margin:8px 0 0"></p>
  </div>`;

  setTimeout(() => wireAgentPanel(), 0);
  return html;
}

function agentAddChat(role, text, mode) {
  agentChatLog.push({ role, text, mode });
  const log = document.getElementById('agentChatLog');
  if (!log) return;
  const mine = role === 'me';
  const div = document.createElement('div');
  div.style.cssText = mine
    ? 'align-self:flex-end;max-width:85%;background:var(--navy);color:#fff;border-radius:12px 12px 4px 12px;padding:10px 14px;white-space:pre-wrap'
    : 'align-self:flex-start;max-width:85%;background:var(--navy-50);border:1px solid var(--line-soft);border-radius:12px 12px 12px 4px;padding:10px 14px;white-space:pre-wrap';
  div.textContent = text;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
  const modeEl = document.getElementById('agentChatMode');
  if (modeEl && !mine) {
    modeEl.innerHTML = mode === 'ai'
      ? 'Answered by AI, grounded in your clinic’s data.'
      : 'Answered from your clinic’s data (AI chat not connected yet).';
  }
}

async function agentRunAction(action, params) {
  const out = document.getElementById('agentActionOut');
  if (out) out.innerHTML = '<p class="muted">Working on it…</p>';
  try {
    const r = await post(`/api/clinics/${cid()}/agent/actions`, { action, params: params || {} });
    if (out) out.innerHTML = agentActionResultHtml(r);
  } catch (e) {
    if (out) out.innerHTML = `<p style="color:var(--red)">${esc(e.message)}</p>`;
    else toast(e.message, true);
  }
}

function agentActionResultHtml(r) {
  const res = r.result || {};
  let body = '';
  if (r.action === 'appeal-letter' && res.draft) {
    body = `<p>Draft #${res.draft.id} prepared for denial #${res.denialId} (${esc(res.templateLabel || res.template || '')}).</p>
      <p class="muted">Status: <strong>${esc(res.draft.status)}</strong> — the denial is still open. Review the draft in the Appeals tab.</p>`;
  } else if (r.action === 'batch-eligibility' && res.summary) {
    body = `<p>Created <strong>${res.summary.created}</strong> pending verification${res.summary.created === 1 ? '' : 's'}${res.summary.skipped ? `, skipped ${res.summary.skipped} (already pending)` : ''}.</p>`;
  } else if (r.action === 'ar-follow-up') {
    const rows = (res.prioritized || []).map((p) =>
      `<li>Claim #${p.claimId} (${esc(p.patientInitials)}) — ${money(p.balance)}, ${p.ageDays} days old (${esc(p.bucket)} days)</li>`).join('');
    body = `<p>Open AR: <strong>${money(res.totalOpenAr)}</strong>. Oldest first:</p><ul>${rows || '<li>No open AR.</li>'}</ul>
      ${res.draft ? `<h3>Draft follow-up — oldest claim first</h3><p style="white-space:pre-wrap;background:var(--navy-50);border-radius:8px;padding:12px">${esc(res.draft.script)}</p>` : ''}`;
  } else if (r.action === 'scrub-claims') {
    const rows = (res.claims || []).map((c) =>
      `<li>Claim #${c.claimId} (${esc(c.patientInitials || '')}) — ${c.passed ? '<strong>passed</strong>' : '<strong>needs fixes</strong>'}${c.passed ? '' : `: ${esc(c.errors.map((e) => e.message).join('; '))}`}</li>`).join('');
    body = `<p>Checked <strong>${res.checked}</strong> claim${res.checked === 1 ? '' : 's'} — ${res.passed} passed, ${res.failed} need fixes${res.markedReady ? `, ${res.markedReady} moved draft → ready` : ''}.</p><ul>${rows}</ul>`;
  } else if (r.action === 'auth-renewals') {
    const rows = (res.checklists || []).map((c) =>
      `<li><strong>${esc(c.authNumber)}</strong> (${esc(c.patientInitials)}) — ends ${esc(c.endDate)} (${c.daysLeft} day${c.daysLeft === 1 ? '' : 's'} left, ${c.unitsRemaining} unit${c.unitsRemaining === 1 ? '' : 's'} left)<ul>${c.checklist.map((s) => `<li>${esc(s)}</li>`).join('')}</ul></li>`).join('');
    body = `<p>${res.expiring} authorization${res.expiring === 1 ? '' : 's'} expiring within 30 days.</p><ul>${rows || '<li>None expiring soon.</li>'}</ul>`;
  } else if (r.action === 'weekly-report' && res.report) {
    const w = res.report.week, t = res.report.totals;
    body = `<div class="statgrid">
        <div class="stat"><div class="n">${w.claimsCreated}</div><div class="l">Claims created (7 days)</div></div>
        <div class="stat"><div class="n">${money(w.recovered)}</div><div class="l">Recovered (7 days)</div></div>
        <div class="stat"><div class="n">${money(t.openAr)}</div><div class="l">Open AR</div></div>
        <div class="stat"><div class="n">${t.openDenials}</div><div class="l">Open denials</div></div>
      </div>
      <h3>Digest preview — ${esc(res.digestSubject || '')}</h3>
      <p style="white-space:pre-wrap;background:var(--navy-50);border-radius:8px;padding:12px">${esc(res.digestPreview || '')}</p>`;
  } else {
    body = `<pre style="white-space:pre-wrap">${esc(JSON.stringify(res, null, 2))}</pre>`;
  }
  return agentResultHtml('Done — review before you approve', body, r.approvalNote);
}

function wireAgentPanel() {
  const briefBtn = document.getElementById('agentBriefBtn');
  if (briefBtn) {
    briefBtn.addEventListener('click', async () => {
      const out = document.getElementById('agentBriefOut');
      if (out) out.innerHTML = '<p class="muted">Building your brief…</p>';
      try {
        const r = await post(`/api/clinics/${cid()}/agent/brief`, {});
        const b = r.brief || {};
        const actions = (b.actions || []).map((a) =>
          `<li>${esc(a.text)} <button class="btn" data-agent-item-action="${esc(a.action)}" ${a.denialId ? `data-denial-id="${a.denialId}"` : ''}>Do it</button></li>`).join('');
        if (out) {
          out.innerHTML = `${agentModeBadge(r.aiConnected, r.mode)}
            <p style="margin:10px 0"><strong>${esc(b.headline || '')}</strong></p>
            ${b.moneyAtStake ? `<p class="muted">Money at stake: <strong>${money(b.moneyAtStake)}</strong></p>` : ''}
            ${actions ? `<h3>Top actions</h3><ul>${actions}</ul>` : ''}`;
        }
      } catch (e) {
        if (out) out.innerHTML = `<p style="color:var(--red)">${esc(e.message)}</p>`;
      }
    });
  }

  document.querySelectorAll('[data-agent-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.agentAction;
      const params = {};
      if (action === 'appeal-letter') {
        // Oldest open denial from the watch list, if one is shown.
        const first = document.querySelector('[data-agent-item-action="appeal-letter"]');
        if (!first) { toast('No open denial to appeal right now.', true); return; }
        params.denialId = Number(first.dataset.denialId);
      }
      if (action === 'batch-eligibility') {
        try {
          const p = await get(`/api/clinics/${cid()}/patients`);
          params.patientIds = (p.patients || []).filter((x) => x.status === 'active').map((x) => x.id);
          if (!params.patientIds.length) { toast('No active patients to check.', true); return; }
        } catch (e) { toast(e.message, true); return; }
      }
      await agentRunAction(action, params);
    });
  });

  document.querySelectorAll('[data-agent-item-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.agentItemAction;
      const params = {};
      if (action === 'appeal-letter') params.denialId = Number(btn.dataset.denialId);
      await agentRunAction(action, params);
    });
  });

  const sendBtn = document.getElementById('agentChatSend');
  const input = document.getElementById('agentChatInput');
  async function sendChat() {
    if (!input || !input.value.trim()) return;
    const text = input.value.trim();
    input.value = '';
    agentAddChat('me', text);
    try {
      const r = await post(`/api/clinics/${cid()}/agent/chat`, { message: text });
      agentAddChat('agent', (r.note ? r.note + '\n\n' : '') + r.answer, r.mode);
    } catch (e) {
      agentAddChat('agent', e.message, 'grounded');
    }
  }
  if (sendBtn) sendBtn.addEventListener('click', sendChat);
  if (input) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendChat(); });
}
