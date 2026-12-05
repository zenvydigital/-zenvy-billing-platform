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
 * Google-colours Zenvy branding, BEST/smooth standard, mobile verified
 * (single-column cards, wrapping buttons, chat input that stays
 * usable on a narrow screen). Header shows OUR logo — the navy
 * logo in Day, the white logo-light variant in Night.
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
 *     clinic's real data; one shared status state says honestly
 *     whether the last answer came from the AI or from the data
 *
 * Pass 13.2 (item 13 + follow-up 5): rich answers — real numbers in
 * small tables + suggested follow-up chips after each answer;
 * typing indicator + optimistic send; 1s task polling while a task
 * runs; quick-action chips for all 7 actions (incl. "Prepare a
 * call" — a phone SCRIPT, never a real call); a persistent floating
 * agent button + panel on EVERY screen sharing ONE conversation
 * state (same chat history, same task-runs) with the Agent tab;
 * FREE voice only — browser-native SpeechRecognition mic +
 * speechSynthesis read-aloud, both feature-detected (the controls
 * simply do not appear where unsupported, never a dead button, and a
 * plain note says so in both chat surfaces — Pass 13.3, issue 5).
 * The agent NEVER phones anyone: no "Call now", no dial button, no
 * "calling…" state, no fake call log, no invented phone number.
 */

let agentChatLog = [];

/* Pass 23 — AI Support Assistant (read-only / zero-task).
 * - agentSessionId: one id per page load, sent with every chat turn
 *   and with the escalation — the server logs the conversation
 *   under it (ai_chat_logs) and builds the ticket summary from it.
 * - agentSupportEnabled: the kill switch (ai_settings
 *   'widget_enabled'). When Super Admin turns the widget off, the
 *   FAB + chat inputs hide and the chat card shows a note — the
 *   server enforces the same switch (503), so the widget can never
 *   answer while off. The "Talk to Human Support" button stays
 *   usable when the widget is off: turning off the chat must never
 *   cut off human contact.
 * - The widget NEVER auto-opens and NEVER pops up: the floating
 *   panel opens only on the FAB click, and the Agent tab only when
 *   the owner opens it. No proactive prompts, no "Need help?"
 *   interruptions. Super Admin is notified ONLY for escalations. */
function agentNewSessionId() {
  try {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  } catch { /* fall through to the fallback below */ }
  return 'sess-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}
let agentSessionId = agentNewSessionId();
let agentSupportEnabled = true;

async function agentCheckSupportStatus() {
  try {
    const r = await get(`/api/clinics/${cid()}/agent/support-status`);
    agentSupportEnabled = r.widgetEnabled !== false;
  } catch {
    // Fail open — the chat route enforces the kill switch server-side.
    agentSupportEnabled = true;
  }
  agentPaintSupportOff();
  return agentSupportEnabled;
}

function agentPaintSupportOff() {
  const fab = document.getElementById('agentFab');
  if (fab) fab.style.display = agentSupportEnabled ? '' : 'none';
  const panel = document.getElementById('agentFloat');
  if (panel && !agentSupportEnabled) panel.classList.add('hidden');
  for (const id of ['agentChatOffNote', 'agentFloatOffNote']) {
    const el = document.getElementById(id);
    if (el) el.classList.toggle('hidden', agentSupportEnabled);
  }
  for (const id of ['agentChatSend', 'agentFloatSend']) {
    const el = document.getElementById(id);
    if (el) el.disabled = !agentSupportEnabled;
  }
}

/** "Talk to Human Support" — creates a priority ticket from this
 *  chat session (status 'open', priority 'high'), for a human rep.
 *  The summary is built server-side from the stored conversation. */
async function agentEscalate(btn) {
  try {
    const r = await post(`/api/clinics/${cid()}/agent/escalate`, { sessionId: agentSessionId });
    agentAddChat('agent', 'I’ve passed this conversation to our live support specialist. They will get back to you soon.', 'grounded');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Request sent ✓';
    }
    toast('Your request has been sent to our support team.');
    return r.ticketId;
  } catch (e) {
    toast(e.message, true);
    return null;
  }
}

/* Shared agent status (Pass 13.3, issue 5) — ONE state, ONE paint.
 * The floating panel header, the sidebar chat footer and the brief
 * badge used to disagree: the float said "AI connected" from the last
 * chat answer while the sidebar brief badge said "AI chat is not
 * connected right now" from a /brief response that never checked the
 * chat LLM. Now every agent response (chat + brief) updates this one
 * state, and agentPaintStatus() paints all three places from it.
 * "AI connected" appears ONLY when the last chat answer actually had
 * mode 'ai' AND aiConnected true — Gemini is still blocked on the
 * owner's Google account verification, so a grounded answer must
 * never claim otherwise. Grounded wording says what the last answer
 * was, never "not connected" as a blanket fact. */
let agentStatus = { mode: 'grounded', aiConnected: false, source: 'none' };
function agentSetStatus(patch) {
  agentStatus = {
    mode: (patch && patch.mode) || 'grounded',
    aiConnected: !!(patch && patch.aiConnected === true),
    source: (patch && patch.source) || 'chat',
  };
  agentPaintStatus();
}
function agentPaintStatus() {
  const ai = agentStatus.mode === 'ai' && agentStatus.aiConnected === true;
  const floatMode = document.getElementById('agentFloatMode');
  if (floatMode) floatMode.textContent = ai ? 'AI connected' : 'Data-grounded';
  const modeEl = document.getElementById('agentChatMode');
  if (modeEl) {
    modeEl.textContent = ai
      ? 'Answered by AI, grounded in your clinic’s data.'
      : 'Answered from your clinic’s data.';
  }
  // The daily brief is always built from real data — its badge is a
  // plain "Data-grounded" pill, never a claim about the chat LLM.
  const briefBadge = document.getElementById('agentBriefBadge');
  if (briefBadge) briefBadge.textContent = 'Data-grounded';
}

/** Zenvy Agent avatar (Pass 12) — the exact character Rza gave us:
 *  the original Muse-style plush figure (white hooded onesie, gold
 *  trim, little gold crown, blue Z logo on its belly), as a circular
 *  badge image (public/agent-avatar.png, transparent outside the
 *  circle). It bobs very gently so it still feels alive (see
 *  .agent-avatar in style.css); prefers-reduced-motion turns the bob
 *  off. Reusable: the panel header uses a large one, each agent chat
 *  message uses a small one. The white Z logo in the header stays as
 *  the branding — this avatar is the face beside it. */
function agentAvatar(size) {
  const s = Number(size) || 48;
  return `<img class="agent-avatar" src="/agent-avatar.png" width="${s}" height="${s}" alt="Zenvy Agent" />`;
}

function agentWatchItemHtml(w) {
  const sev = w.severity === 'urgent' ? 'bad' : w.severity === 'high' ? 'warn' : '';
  // One-tap Run (Pass 12): starts the matching task in plain words —
  // the agent does the whole job in the background and reports back
  // in the Tasks card below. Nothing runs on the payer's side.
  const btn = w.action === 'appeal-letter' && w.denialId
    ? `<button class="btn" data-agent-task data-agent-task-message="Appeal denial #${w.denialId}">Run — draft appeal letter</button>`
    : w.action === 'ar-follow-up'
      ? `<button class="btn" data-agent-task data-agent-task-message="Follow up on old AR">Run — draft follow-up</button>`
      : w.action === 'auth-renewals'
        ? `<button class="btn" data-agent-task data-agent-task-message="Prepare the authorization renewal checklists">Run — renewal checklist</button>`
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
    ${approvalNote ? `<p style="background:var(--amber-bg);border:1px solid var(--amber-line);border-radius:8px;padding:10px 12px"><strong>Needs your approval:</strong> ${esc(approvalNote)}</p>` : ''}
  </div>`;
}

/** Quick-action chips for the chat card + floating panel: the 7
 *  actions, one tap each. "Prepare a call" makes a phone SCRIPT —
 *  the agent never dials. */
function agentQuickChipsHtml() {
  const defs = [
    ['appeal-letter', 'Draft appeal letter'],
    ['batch-eligibility', 'Batch eligibility'],
    ['ar-follow-up', 'AR follow-up'],
    ['scrub-claims', 'Scrub claims'],
    ['auth-renewals', 'Auth renewals'],
    ['weekly-report', 'Weekly report'],
    ['prepare-call', 'Prepare a call'],
  ];
  return defs.map(([a, label]) => `<button type="button" class="chip" data-agent-action="${a}">${label}</button>`).join('');
}

function agentActionButtonsHtml() {
  const defs = [
    ['appeal-letter', 'Draft appeal letter', 'From the oldest open denial'],
    ['batch-eligibility', 'Run batch eligibility', 'Pending checks for active patients'],
    ['ar-follow-up', 'AR follow-up', 'Oldest AR first, draft included'],
    ['scrub-claims', 'Scrub claims', 'Flags errors, lists fixes for you'],
    ['auth-renewals', 'Auth renewal checklists', 'Authorizations ending in 30 days'],
    ['weekly-report', 'Weekly report', 'Report + digest preview, not sent'],
    // 7th chip (follow-up 5): PREPARE a call — a phone script from
    // real data. The agent never dials; the owner makes the call.
    ['prepare-call', 'Prepare a call', 'Phone script from your real data — you make the call'],
  ];
  return defs.map(([a, label, sub]) =>
    `<div style="flex:1 1 200px;min-width:200px;border:1px solid var(--line);border-radius:12px;padding:14px">
      <button class="btn" style="width:100%" data-agent-action="${a}">${label}</button>
      <p class="muted" style="margin:8px 0 0">${sub}</p>
    </div>`).join('');
}

async function renderAgent() {
  // Pass 13.4 — ONE call: GET /agent/panel returns the watch list,
  // the counts AND the task list together. The tab used to fire
  // GET /agent/watch and then wireAgentPanel() fired GET /agent/tasks
  // on top — two invocations, each running a full gather / an N+1
  // task list through the pool of 1 — and sat on a skeleton ~20s
  // live. The tasks ride along here so the panel below does not
  // re-fetch them (see agentPanelTasks / agentLoadTasks).
  let watch = [];
  let counts = {};
  try {
    const p = await get(`/api/clinics/${cid()}/agent/panel`);
    watch = p.watch || [];
    counts = p.counts || {};
    agentPanelTasks = p.tasks || [];
    // Pass 23: the kill switch rides with the panel (no extra call) —
    // when Super Admin turns the widget off, the FAB + chat inputs hide.
    agentSupportEnabled = p.widgetEnabled !== false;
    agentPaintSupportOff();
  } catch { /* watch is a nicety — the panel still loads without it */ }

  // Pass 14: the hero card is a light primary tint in Day and a flat
  // dark surface in Night — white text on the Night blue would not
  // read, so the card uses theme ink, and the logo variant follows
  // the mode (navy logo on the light tint, white logo on dark).
  const heroLogo = document.documentElement.dataset.theme === 'dark' ? '/logo-light.png' : '/logo.png';
  const html = `
  <div class="card" style="background:var(--primary-50);border-color:var(--line-soft);color:var(--ink)">
    <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap">
      <img src="${heroLogo}" alt="Zenvy Digitals logo" style="height:44px;object-fit:contain">
      ${agentAvatar(48)}
      <div style="flex:1;min-width:200px">
        <h2 style="margin:0">Zenvy Agent</h2>
        <p style="color:var(--muted);margin:4px 0 0">Your clinic's own AI agent — it watches your denials, AR and authorizations, answers from your real data, and does the prep work. Nothing is ever sent to a payer or paid without your approval.</p>
      </div>
      <span class="pill" style="background:var(--primary);color:var(--surface);border:none">Zenvy Agent</span>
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
    <h2>Tasks Zenvy Agent is working on</h2>
    <p class="muted">Give the agent a job in plain words — it breaks it into steps, works through them in the background while you use other tabs, and reports back here. Try “appeal this denial”, “check eligibility for these patients” or “prepare my weekly report”.</p>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <input id="agentTaskInput" type="text" placeholder="e.g. Appeal this denial, prepare my weekly report…" autocomplete="off"
        style="flex:1;min-width:200px;padding:10px 12px;border:1px solid var(--line);border-radius:8px;font-size:15px">
      <button class="btn" id="agentTaskStart">Start task</button>
    </div>
    <p class="muted" id="agentTaskError" style="margin:8px 0 0"></p>
    <div id="agentTaskList" style="margin-top:12px"></div>
  </div>

  <div class="card">
    <h2>Chat with Zenvy Agent</h2>
    <p class="muted">Ask about denials, AR, authorizations or recoveries — in English or Urdu. Answers come only from your clinic's real numbers; if the data isn't there, the agent says so.</p>
    <p class="muted" style="background:var(--amber-bg);border:1px solid var(--amber-line);border-radius:8px;padding:10px 12px">Never share patient names, Social Security numbers, or dates of birth here.</p>
    <p class="muted hidden" id="agentChatOffNote" style="margin:8px 0 0">Support chat is turned off right now — use Talk to Human Support below, or email billing@zenvydigitals.online.</p>
    <div class="agent-chips" id="agentQuickChips">${agentQuickChipsHtml()}</div>
    <div id="agentChatLog" style="display:flex;flex-direction:column;gap:10px;margin:12px 0;max-height:420px;overflow-y:auto"></div>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <input id="agentChatInput" type="text" placeholder="Ask about denials, AR, authorizations…" autocomplete="off"
        style="flex:1;min-width:200px;padding:10px 12px;border:1px solid var(--line);border-radius:8px;font-size:15px">
      <button class="btn ghost hidden" id="agentChatMic" type="button" title="Speak your question" aria-label="Speak your question">🎙️</button>
      <button class="btn" id="agentChatSend">Send</button>
    </div>
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px">
      <button class="btn ghost small hidden" id="agentChatReadAloud" type="button" title="Read answers aloud">🔇 Read aloud: off</button>
      <button class="btn ghost small" id="agentEscalateBtn" type="button">Talk to Human Support</button>
      <p class="muted" id="agentChatMode" style="margin:0"></p>
    </div>
    <p class="muted hidden" id="agentChatVoiceNote" style="margin:8px 0 0"></p>
  </div>`;

  setTimeout(() => wireAgentPanel(), 0);
  return html;
}

function agentChatTableHtml(t) {
  if (!t || !Array.isArray(t.headers) || !Array.isArray(t.rows)) return '';
  return `<table class="agent-table"><caption>${esc(t.title || '')}</caption><thead><tr>${t.headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${t.rows.map((r) => `<tr>${r.map((c) => `<td>${esc(String(c))}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}

/** One chat bubble DOM node (user right / agent left with avatar). */
function agentChatBubble(role, text, mode, extras) {
  const mine = role === 'me';
  const div = document.createElement('div');
  if (mine) {
    div.style.cssText = 'align-self:flex-end;max-width:85%;background:var(--primary);color:var(--surface);border-radius:12px 12px 4px 12px;padding:10px 14px;white-space:pre-wrap';
    div.textContent = text;
  } else {
    // Agent messages get the blinking avatar face beside the bubble.
    div.style.cssText = 'align-self:flex-start;max-width:85%;display:flex;gap:8px;align-items:flex-start';
    const av = document.createElement('span');
    av.className = 'agent-chat-avatar';
    av.innerHTML = agentAvatar(32);
    const bubble = document.createElement('div');
    bubble.style.cssText = 'background:var(--primary-50);border:1px solid var(--line-soft);border-radius:12px 12px 12px 4px;padding:10px 14px;flex:1;min-width:0';
    const txt = document.createElement('div');
    txt.style.whiteSpace = 'pre-wrap';
    txt.textContent = text;
    bubble.appendChild(txt);
    // Rich answers (Pass 13.2): real numbers in small tables, built
    // server-side from the clinic's data — escaped, never raw HTML.
    if (extras && Array.isArray(extras.tables)) {
      for (const t of extras.tables) {
        const wrap = document.createElement('div');
        wrap.innerHTML = agentChatTableHtml(t);
        bubble.appendChild(wrap);
      }
    }
    // Suggested follow-up chips after each answer.
    if (extras && Array.isArray(extras.followUps) && extras.followUps.length) {
      const chips = document.createElement('div');
      chips.className = 'agent-chips';
      for (const q of extras.followUps) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'chip';
        b.textContent = q;
        b.addEventListener('click', () => agentSendChat(q));
        chips.appendChild(b);
      }
      bubble.appendChild(chips);
    }
    div.appendChild(av);
    div.appendChild(bubble);
  }
  return div;
}

/** Chat log containers: the Agent tab and the floating panel share ONE conversation. */
function agentLogEls() {
  return [document.getElementById('agentChatLog'), document.getElementById('agentFloatLog')].filter(Boolean);
}

/** Re-render every visible chat log from the shared history (used
 *  after the Agent tab re-renders and when the floating panel opens). */
function agentReplayChatLog() {
  for (const log of agentLogEls()) {
    log.innerHTML = '';
    for (const m of agentChatLog) {
      log.appendChild(agentChatBubble(m.role, m.text, m.mode, m.extras));
    }
    log.scrollTop = log.scrollHeight;
  }
  // The shared status (not the log) is the source of truth — the last
  // answer may have been a brief, not a chat turn. Just paint the
  // current status into the freshly rendered footer.
  agentPaintStatus();
}

function agentAddChat(role, text, mode, extras, aiConnected) {
  agentChatLog.push({ role, text, mode, extras: extras || null, aiConnected: aiConnected === true });
  for (const log of agentLogEls()) {
    log.appendChild(agentChatBubble(role, text, mode, extras));
    log.scrollTop = log.scrollHeight;
  }
  // One shared status (Pass 13.3, issue 5): the float header and the
  // sidebar footer are painted from the same state, so they can never
  // disagree. "AI connected" only when this answer really was AI.
  if (role !== 'me') {
    agentSetStatus({ mode: mode || 'grounded', aiConnected: aiConnected === true, source: 'chat' });
  }
}

/** Typing indicator while an answer prepares (removed on reply). */
function agentShowTyping() {
  agentHideTyping();
  for (const log of agentLogEls()) {
    const div = document.createElement('div');
    div.className = 'agent-typing';
    div.style.cssText = 'align-self:flex-start;display:flex;gap:8px;align-items:center';
    div.innerHTML = `${agentAvatar(32)}<span class="typing-dots" aria-label="Zenvy Agent is typing"><i></i><i></i><i></i></span>`;
    log.appendChild(div);
    log.scrollTop = log.scrollHeight;
  }
}
function agentHideTyping() {
  document.querySelectorAll('.agent-typing').forEach((el) => el.remove());
}

/* ------------------------------------------------------------------ */
/* Voice — FREE browser-native only, feature-detected.                 */
/* Mic: SpeechRecognition / webkitSpeechRecognition. Read-aloud:      */
/* speechSynthesis. Where unsupported the controls stay hidden —      */
/* never a dead button — AND a plain note says so in BOTH the sidebar */
/* chat and the floating panel (Pass 13.3, issue 5): the old code hid  */
/* the controls silently, so the owner could not tell whether voice   */
/* was broken or simply unavailable in that browser.                  */
/* ------------------------------------------------------------------ */

/** Honest voice note, painted in both chat surfaces whenever either
 *  voice API is missing. Called from wireAgentPanel (every Agent tab
 *  render) and initAgentFloat (the panel is wired once at sign-in). */
function agentPaintVoiceNotes() {
  const parts = [];
  if (!agentMicSupported()) parts.push("Voice input isn't available in this browser — type your question.");
  if (!agentSpeechSupported()) parts.push("Read-aloud isn't available in this browser.");
  const text = parts.join(' ');
  for (const id of ['agentChatVoiceNote', 'agentFloatVoiceNote']) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.textContent = text;
    el.classList.toggle('hidden', !text);
  }
}

const agentVoice = {
  readAloud: (typeof localStorage !== 'undefined' && localStorage.getItem('zenvy-agent-readaloud') === '1'),
  listening: false,
  recognition: null,
};

function agentMicSupported() {
  return typeof window !== 'undefined' && !!(window.SpeechRecognition || window.webkitSpeechRecognition);
}
function agentSpeechSupported() {
  return typeof window !== 'undefined' && !!window.speechSynthesis;
}

function agentSpeak(text) {
  if (!agentVoice.readAloud || !agentSpeechSupported() || !text) return;
  try {
    window.speechSynthesis.cancel();
    const clean = String(text).replace(/\s+/g, ' ').trim().slice(0, 600);
    if (!clean) return;
    const u = new SpeechSynthesisUtterance(clean);
    u.lang = /[\u0600-\u06FF]/.test(clean) ? 'ur-PK' : 'en-US';
    window.speechSynthesis.speak(u);
  } catch { /* speech is a nicety — never break the chat */ }
}

/** Wire a mic button (if the browser supports speech recognition):
 *  dictation goes into the paired input; Enter/a final result sends. */
function agentWireMic(btn, input) {
  if (!btn || !input || !agentMicSupported()) return;
  btn.classList.remove('hidden');
  btn.addEventListener('click', () => {
    try {
      if (agentVoice.listening && agentVoice.recognition) {
        agentVoice.recognition.stop();
        return;
      }
      const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
      const rec = new Rec();
      rec.lang = 'en-US';
      rec.interimResults = true;
      rec.continuous = false;
      rec.onresult = (ev) => {
        let finalText = '';
        let interim = '';
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          if (ev.results[i].isFinal) finalText += ev.results[i][0].transcript;
          else interim += ev.results[i][0].transcript;
        }
        if (finalText) {
          input.value = (input.value ? input.value + ' ' : '') + finalText.trim();
          input.focus();
        } else if (interim) {
          input.value = interim;
        }
      };
      rec.onend = () => { agentVoice.listening = false; agentVoice.recognition = null; btn.classList.remove('listening'); btn.textContent = '🎙️'; };
      rec.onerror = () => { agentVoice.listening = false; agentVoice.recognition = null; btn.classList.remove('listening'); btn.textContent = '🎙️'; };
      agentVoice.recognition = rec;
      agentVoice.listening = true;
      btn.classList.add('listening');
      btn.textContent = '●';
      rec.start();
    } catch { /* mic is a nicety */ }
  });
}

/** Wire a read-aloud toggle (if the browser supports speech synthesis). */
function agentWireReadAloud(btn) {
  if (!btn || !agentSpeechSupported()) return;
  btn.classList.remove('hidden');
  const paint = () => { btn.textContent = agentVoice.readAloud ? '🔊 Read aloud: on' : '🔇 Read aloud: off'; };
  paint();
  btn.addEventListener('click', () => {
    agentVoice.readAloud = !agentVoice.readAloud;
    try { localStorage.setItem('zenvy-agent-readaloud', agentVoice.readAloud ? '1' : '0'); } catch { /* ignore */ }
    if (!agentVoice.readAloud) { try { window.speechSynthesis.cancel(); } catch { /* ignore */ } }
    paint();
  });
}

/** One chat turn, shared by the Agent tab and the floating panel:
 *  the user's message shows immediately (optimistic), a typing
 *  indicator shows while the answer prepares, then the grounded
 *  answer arrives with its tables + follow-up chips. */
async function agentSendChat(text) {
  const clean = (text || '').trim();
  if (!clean) return;
  agentAddChat('me', clean);
  agentShowTyping();
  const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  try {
    const r = await post(`/api/clinics/${cid()}/agent/chat`, { message: clean, sessionId: agentSessionId });
    if (r.sessionId) agentSessionId = r.sessionId;
    agentHideTyping();
    agentAddChat('agent', (r.note ? r.note + '\n\n' : '') + r.answer, r.mode, { tables: r.tables || [], followUps: r.followUps || [] }, r.aiConnected);
    agentSpeak(r.answer);
    if (typeof window !== 'undefined' && window.__agentChatMs !== undefined) {
      window.__agentChatMs = Math.round(((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0);
    }
  } catch (e) {
    agentHideTyping();
    agentAddChat('agent', e.message, 'grounded');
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
      ${res.draft ? `<h3>Draft follow-up — oldest claim first</h3><p style="white-space:pre-wrap;background:var(--primary-50);border-radius:8px;padding:12px">${esc(res.draft.script)}</p>` : ''}`;
  } else if (r.action === 'scrub-claims') {
    const rows = (res.claims || []).map((c) =>
      `<li>Claim #${c.claimId} (${esc(c.patientInitials || '')}) — ${c.passed ? '<strong>passed</strong>' : '<strong>needs fixes</strong>'}${c.passed ? '' : `: ${esc(c.errors.map((e) => e.message).join('; '))}`}</li>`).join('');
    body = `<p>Checked <strong>${res.checked}</strong> claim${res.checked === 1 ? '' : 's'} — ${res.passed} passed, ${res.failed} need fixes${res.markedReady ? `, ${res.markedReady} moved draft → ready` : ''}.</p><ul>${rows}</ul>`;
  } else if (r.action === 'auth-renewals') {
    const rows = (res.checklists || []).map((c) =>
      `<li><strong>${esc(c.authNumber)}</strong> (${esc(c.patientInitials)}) — ends ${esc(c.endDate)} (${c.daysLeft} day${c.daysLeft === 1 ? '' : 's'} left, ${c.unitsRemaining} unit${c.unitsRemaining === 1 ? '' : 's'} left)<ul>${c.checklist.map((s) => `<li>${esc(s)}</li>`).join('')}</ul></li>`).join('');
    body = `<p>${res.expiring} authorization${res.expiring === 1 ? '' : 's'} expiring within 30 days.</p><ul>${rows || '<li>None expiring soon.</li>'}</ul>`;
  } else if (r.action === 'prepare-call' && res.script) {
    const s = res.script;
    if (!s.available) {
      body = `<p>${esc(s.text || 'There is nothing to call about right now.')}</p>`;
    } else {
      body = `<p><strong>${esc(s.title)}</strong></p>
      <p class="muted">${esc(s.phoneNote)}</p>
      <p style="white-space:pre-wrap;background:var(--primary-50);border-radius:8px;padding:12px">${esc(s.script)}</p>
      ${(s.checklist || []).length ? `<h3>Before you hang up</h3><ul>${s.checklist.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>` : ''}
      <p class="muted">The agent prepared this script — it cannot phone anyone. You make the call yourself.</p>`;
    }
  } else if (r.action === 'weekly-report' && res.report) {
    const w = res.report.week, t = res.report.totals;
    body = `<div class="statgrid">
        <div class="stat"><div class="n">${w.claimsCreated}</div><div class="l">Claims created (7 days)</div></div>
        <div class="stat"><div class="n">${money(w.recovered)}</div><div class="l">Recovered (7 days)</div></div>
        <div class="stat"><div class="n">${money(t.openAr)}</div><div class="l">Open AR</div></div>
        <div class="stat"><div class="n">${t.openDenials}</div><div class="l">Open denials</div></div>
      </div>
      <h3>Digest preview — ${esc(res.digestSubject || '')}</h3>
      <p style="white-space:pre-wrap;background:var(--primary-50);border-radius:8px;padding:12px">${esc(res.digestPreview || '')}</p>`;
  } else {
    body = `<pre style="white-space:pre-wrap">${esc(JSON.stringify(res, null, 2))}</pre>`;
  }
  return agentResultHtml('Done — review before you approve', body, r.approvalNote);
}

/* Task-run view (Pass 12) — the list of background tasks, their
 * steps and completion reports. Expanded task ids survive list
 * refreshes; a poll timer runs only while a task is queued/running.
 * Pass 13.2 (B6/B8d + follow-up 6): poll every 1s while a task runs
 * (was 3s — the owner stared at a spinner); the first step is
 * already visible because createAgentTask returns the task WITH its
 * steps, and agentStartTask shows it immediately (optimistic). */
let agentTasks = [];
let agentExpandedTasks = new Set();
let agentTaskPollTimer = null;
let agentTaskStatusSeen = {};
/* Pass 13.4 — tasks that arrived with the panel render (renderAgent
 * above). agentLoadTasks() consumes these instead of firing a second
 * GET /agent/tasks the moment the panel wires up. Null = no panel
 * payload (e.g. the floating panel opened before the Agent tab ever
 * rendered) — then the list is fetched normally. */
let agentPanelTasks = null;
/* Pass 13.4 — overlap guard for the 1s task poll. setInterval does
 * not wait for the previous tick: while a task runs, a slow
 * GET /agent/tasks (seconds on live) used to pile up overlapping
 * invocations, each holding a pooler client — the same contention
 * that made the second Appeals visit slower than the first. A tick
 * that finds a fetch still in flight simply skips. */
let agentTasksLoading = false;

function agentTaskStatusPill(status) {
  const cls = status === 'done' ? 'ok' : status === 'failed' ? 'bad' : status === 'waiting-approval' ? 'warn' : status === 'running' ? 'warn' : '';
  const label = status === 'queued' ? 'Queued' : status === 'running' ? 'Working…' : status === 'done' ? 'Done' : status === 'failed' ? 'Failed' : status === 'waiting-approval' ? 'Needs approval' : status;
  return `<span class="pill ${cls}">${esc(label)}</span>`;
}

function agentTaskReportHtml(result) {
  if (!result) return '';
  const list = (items) => (items && items.length)
    ? `<ul>${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '';
  const caps = (result.capabilities || []).length
    ? `<h3>What I can do</h3><ul>${result.capabilities.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>` : '';
  return `<div style="background:var(--primary-50);border:1px solid var(--line-soft);border-radius:8px;padding:12px;margin-top:10px">
    <p style="margin:0 0 8px"><strong>${esc(result.summary || '')}</strong></p>
    ${result.checked && result.checked.length ? `<h3 style="margin:8px 0 4px">What I checked</h3>${list(result.checked)}` : ''}
    ${result.did && result.did.length ? `<h3 style="margin:8px 0 4px">What I did</h3>${list(result.did)}` : ''}
    ${result.needsOwnerDecision && result.needsOwnerDecision.length ? `<h3 style="margin:8px 0 4px">Needs your decision</h3>${list(result.needsOwnerDecision)}` : ''}
    ${caps}
    ${result.approvalNote ? `<p style="background:var(--amber-bg);border:1px solid var(--amber-line);border-radius:8px;padding:10px 12px;margin:8px 0 0"><strong>Needs your approval:</strong> ${esc(result.approvalNote)}</p>` : ''}
  </div>`;
}

function agentTaskItemHtml(t) {
  const open = agentExpandedTasks.has(t.id);
  const steps = t.steps || [];
  const total = t.stepsTotal || steps.length;
  const done = t.stepsDone || 0;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const running = steps.find((s) => s.status === 'running');
  const stepRows = steps.map((s) => {
    const mark = s.status === 'done' ? '✓' : s.status === 'failed' ? '✕' : s.status === 'running' ? '…' : '·';
    return `<li style="margin:2px 0"><span style="display:inline-block;width:18px">${mark}</span>${esc(s.name)} <span class="muted">— ${esc(s.status)}</span></li>`;
  }).join('');
  return `<div style="padding:12px 0;border-bottom:1px solid var(--line-soft)">
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
      <button class="btn" style="padding:4px 10px" data-agent-task-toggle="${t.id}">${open ? '▾' : '▸'}</button>
      <strong>${esc(t.title)}</strong>
      ${agentTaskStatusPill(t.status)}
      <span class="muted">step ${done} of ${total}</span>
      ${running ? `<span class="muted">— now: ${esc(running.name)}</span>` : ''}
    </div>
    <div class="task-progress" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="Task progress"><i style="width:${pct}%"></i></div>
    ${open ? `<ul style="margin:10px 0 0;padding-left:8px;list-style:none">${stepRows}</ul>
      ${t.status === 'failed' && t.error ? `<p style="color:var(--red);margin:8px 0 0">${esc(t.error)}</p>` : ''}
      ${t.draftMissing ? `<p style="background:var(--amber-bg);border:1px solid var(--amber-line);border-radius:8px;padding:10px 12px;margin:8px 0 0"><strong>Draft removed:</strong> ${esc(t.draftMissingNote || 'The draft this task made was removed with the sample data — run the task again.')}</p>` : ''}
      ${t.status === 'done' ? agentTaskReportHtml(t.result) : ''}` : ''}
  </div>`;
}

function agentRenderTaskList() {
  const el = document.getElementById('agentTaskList');
  if (!el) return;
  el.innerHTML = agentTasks.length
    ? agentTasks.map(agentTaskItemHtml).join('')
    : '<p class="muted">No tasks yet — give Zenvy Agent its first job above, or press Run on an item in “Needs attention”.</p>';
  el.querySelectorAll('[data-agent-task-toggle]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.agentTaskToggle);
      if (agentExpandedTasks.has(id)) agentExpandedTasks.delete(id);
      else agentExpandedTasks.add(id);
      // Refresh the expanded task's detail (steps + report) from the server.
      try {
        const r = await get(`/api/clinics/${cid()}/agent/tasks/${id}`);
        const i = agentTasks.findIndex((x) => x.id === id);
        if (i >= 0 && r.task) agentTasks[i] = r.task;
      } catch { /* keep the list copy — the toggle still works */ }
      agentRenderTaskList();
    });
  });
}

async function agentLoadTasks() {
  // Pass 13.4: the Agent tab's render already fetched the task list
  // with the panel — use it, do not fetch the same list again.
  if (agentPanelTasks !== null) {
    const preloaded = agentPanelTasks;
    agentPanelTasks = null;
    agentTasks = preloaded;
    // Seed the seen-status map so a later poll can still announce a
    // task that finishes after this first sighting.
    for (const t of agentTasks) agentTaskStatusSeen[t.id] = t.status;
    agentRenderTaskList();
    agentRenderFloatTaskLine();
    const busy = agentTasks.some((t) => t.status === 'queued' || t.status === 'running');
    if (busy && !agentTaskPollTimer) {
      agentTaskPollTimer = setInterval(agentLoadTasks, 1000);
    } else if (!busy && agentTaskPollTimer) {
      clearInterval(agentTaskPollTimer);
      agentTaskPollTimer = null;
    }
    return;
  }
  if (agentTasksLoading) return; // a poll is still in flight — skip this tick
  agentTasksLoading = true;
  try {
    const r = await get(`/api/clinics/${cid()}/agent/tasks`);
    const prev = agentTaskStatusSeen;
    agentTasks = r.tasks || [];
    // Announce a task that just finished (voice read-aloud only).
    for (const t of agentTasks) {
      if (prev[t.id] && prev[t.id] !== 'done' && t.status === 'done') {
        agentSpeak(`Your task ${t.title} is done.`);
      }
      agentTaskStatusSeen[t.id] = t.status;
    }
    agentRenderTaskList();
    agentRenderFloatTaskLine();
    const busy = agentTasks.some((t) => t.status === 'queued' || t.status === 'running');
    if (busy && !agentTaskPollTimer) {
      agentTaskPollTimer = setInterval(agentLoadTasks, 1000);
    } else if (!busy && agentTaskPollTimer) {
      clearInterval(agentTaskPollTimer);
      agentTaskPollTimer = null;
    }
  } catch { /* tasks are a nicety — the panel still loads without them */ }
  finally { agentTasksLoading = false; }
}

async function agentStartTask(message) {
  const errEl = document.getElementById('agentTaskError');
  if (errEl) errEl.textContent = '';
  const text = (message || '').trim();
  if (!text) {
    if (errEl) errEl.textContent = 'Tell Zenvy Agent what to do, in plain words.';
    return;
  }
  try {
    const r = await post(`/api/clinics/${cid()}/agent/tasks`, { message: text });
    if (r.task) {
      agentTasks.unshift(r.task);
      agentExpandedTasks.add(r.task.id);
      agentRenderTaskList();
      const input = document.getElementById('agentTaskInput');
      if (input) input.value = '';
      if (!agentTaskPollTimer) agentTaskPollTimer = setInterval(agentLoadTasks, 1000);
    }
  } catch (e) {
    if (errEl) errEl.textContent = e.message;
    else toast(e.message, true);
  }
}

/**
 * Pass 13.4, issue 5 — the oldest open denial's id, from the server
 * watch list (GET /agent/watch). The watch is built from
 * gatherClinicFacts, whose denials query is the SAME lookup the
 * plain-words task route uses: denials with status 'open', earliest
 * appeal deadline first. Returns null when there is no open denial.
 */
async function agentOldestOpenDenialId() {
  const w = await get(`/api/clinics/${cid()}/agent/watch`);
  const item = (w.watch || []).find((x) => x.action === 'appeal-letter' && Number.isInteger(x.denialId));
  return item ? item.denialId : null;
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
          // Pass 13.3 (issue 5): the brief is always data-grounded —
          // a plain pill, never a claim about the chat LLM. The old
          // agentModeBadge() said "AI chat is not connected" from a
          // response that never checked the chat at all.
          out.innerHTML = `<span class="pill" id="agentBriefBadge">Data-grounded</span>
            <p style="margin:10px 0"><strong>${esc(b.headline || '')}</strong></p>
            ${b.moneyAtStake ? `<p class="muted">Money at stake: <strong>${money(b.moneyAtStake)}</strong></p>` : ''}
            ${actions ? `<h3>Top actions</h3><ul>${actions}</ul>` : ''}`;
        }
        // Every agent response updates the one shared status — the
        // brief is grounded, so the float header + chat footer say so
        // until the next chat answer.
        agentSetStatus({ mode: 'grounded', aiConnected: false, source: 'brief' });
      } catch (e) {
        if (out) out.innerHTML = `<p style="color:var(--red)">${esc(e.message)}</p>`;
      }
    });
  }

  document.querySelectorAll('#tabContent [data-agent-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.agentAction;
      const params = {};
      if (action === 'appeal-letter') {
        // Oldest open denial from the SERVER watch list — the same
        // lookup the task route uses (see agentOldestOpenDenialId).
        // NEVER scrape the brief's "Do it" button for this: that
        // button only exists after "Get daily brief" has run, so on
        // a fresh Agent tab this always failed with "No open
        // denial..." even when the page listed an open denial.
        let denialId;
        try {
          denialId = await agentOldestOpenDenialId();
        } catch (e) { toast(e.message, true); return; }
        if (!denialId) { toast('No open denial to appeal right now.', true); return; }
        params.denialId = denialId;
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

  document.querySelectorAll('#tabContent [data-agent-item-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.agentItemAction;
      const params = {};
      if (action === 'appeal-letter') params.denialId = Number(btn.dataset.denialId);
      await agentRunAction(action, params);
    });
  });

  // Task-run view (Pass 12): start a task in plain words, load the
  // task list, and one-tap Run buttons on watch items.
  const taskStartBtn = document.getElementById('agentTaskStart');
  const taskInput = document.getElementById('agentTaskInput');
  if (taskStartBtn) {
    taskStartBtn.addEventListener('click', async () => {
      await agentStartTask(taskInput ? taskInput.value : '');
    });
  }
  if (taskInput) {
    taskInput.addEventListener('keydown', async (e) => {
      if (e.key === 'Enter') await agentStartTask(taskInput.value);
    });
  }
  document.querySelectorAll('#tabContent [data-agent-task]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await agentStartTask(btn.dataset.agentTaskMessage || '');
    });
  });
  agentLoadTasks();

  // Chat (Pass 13.2): one shared send path for the tab and the
  // floating panel — optimistic message, typing indicator, rich
  // answer with tables + follow-up chips. Restore the shared
  // history into the freshly rendered log.
  const sendBtn = document.getElementById('agentChatSend');
  const input = document.getElementById('agentChatInput');
  async function sendChat() {
    if (!input || !input.value.trim()) return;
    const text = input.value.trim();
    input.value = '';
    await agentSendChat(text);
  }
  if (sendBtn) sendBtn.addEventListener('click', sendChat);
  if (input) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendChat(); });
  agentWireMic(document.getElementById('agentChatMic'), input);
  agentWireReadAloud(document.getElementById('agentChatReadAloud'));
  agentPaintVoiceNotes();
  // Pass 23: human escalation. (The kill switch already rode in with
  // the panel render above — no extra status call per tab render.)
  const escalateBtn = document.getElementById('agentEscalateBtn');
  if (escalateBtn) escalateBtn.addEventListener('click', () => agentEscalate(escalateBtn));
  agentReplayChatLog();
}

/* ------------------------------------------------------------------ */
/* Floating agent (follow-up 5) — on EVERY screen, one shared state.  */
/* The button + panel live in index.html; the panel and the Agent tab  */
/* share agentChatLog (same history) and agentTasks (same task-runs):  */
/* ask in the panel, open the Agent tab, the same conversation is      */
/* there. On mobile the panel slides up over content, small button,    */
/* clear close button, out of the way when closed.                    */
/* ------------------------------------------------------------------ */

function agentRenderFloatTaskLine() {
  const el = document.getElementById('agentFloatTask');
  if (!el) return;
  const busy = agentTasks.find((t) => t.status === 'queued' || t.status === 'running');
  const done = agentTasks.find((t) => t.status === 'done');
  if (busy) {
    el.textContent = `Working: ${busy.title} — step ${busy.stepsDone || 0} of ${busy.stepsTotal || (busy.steps || []).length}`;
  } else if (done) {
    el.textContent = `Latest task done: ${done.title}`;
  } else {
    el.textContent = '';
  }
}

/** Plain-words jobs for the floating panel chips — the task-run
 *  model, so progress shows live in the panel's task line. */
function agentFloatTaskMessage(action) {
  return {
    'appeal-letter': 'Appeal the oldest open denial',
    'batch-eligibility': 'Check eligibility for active patients',
    'ar-follow-up': 'Follow up on old AR',
    'scrub-claims': 'Scrub my claims',
    'auth-renewals': 'Prepare the authorization renewal checklists',
    'weekly-report': 'Prepare my weekly report',
    'prepare-call': 'Prepare a call about the oldest denial',
  }[action] || action;
}

function initAgentFloat() {
  const fab = document.getElementById('agentFab');
  const panel = document.getElementById('agentFloat');
  if (!fab || !panel || fab.dataset.wired) return;
  fab.dataset.wired = '1';
  const chipsEl = document.getElementById('agentFloatChips');
  if (chipsEl) {
    chipsEl.innerHTML = agentQuickChipsHtml();
    chipsEl.querySelectorAll('[data-agent-action]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await agentStartTask(agentFloatTaskMessage(btn.dataset.agentAction));
        agentRenderFloatTaskLine();
      });
    });
  }
  const input = document.getElementById('agentFloatInput');
  const sendBtn = document.getElementById('agentFloatSend');
  async function sendFloat() {
    if (!input || !input.value.trim()) return;
    const text = input.value.trim();
    input.value = '';
    await agentSendChat(text);
  }
  if (sendBtn) sendBtn.addEventListener('click', sendFloat);
  if (input) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendFloat(); });
  agentWireMic(document.getElementById('agentFloatMic'), input);
  agentWireReadAloud(document.getElementById('agentFloatReadAloud'));
  agentPaintVoiceNotes();
  // Pass 23: human escalation + kill-switch check (the widget never
  // auto-opens — it only opens on the FAB click below).
  const floatEscalateBtn = document.getElementById('agentFloatEscalateBtn');
  if (floatEscalateBtn) floatEscalateBtn.addEventListener('click', () => agentEscalate(floatEscalateBtn));
  agentCheckSupportStatus();
  const closeBtn = document.getElementById('agentFloatClose');
  function toggle(open) {
    const show = open !== undefined ? open : panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !show);
    fab.setAttribute('aria-expanded', String(show));
    if (show) {
      agentReplayChatLog();
      agentRenderFloatTaskLine();
      agentLoadTasks();
      if (input) input.focus();
    }
  }
  fab.addEventListener('click', () => toggle());
  if (closeBtn) closeBtn.addEventListener('click', () => toggle(false));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !panel.classList.contains('hidden')) toggle(false);
  });
}
