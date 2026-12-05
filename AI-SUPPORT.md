# AI Support Assistant — Pass 23

**Status:** built, tested, pushed-ready (branch work only — NOT pushed; the parent pushes).
**Test:** `test/pass23-ai-support.test.js` — **209 checks PASS**; full suite green (`npm test` exit 0).

## What it is

The platform already had a "Zenvy Agent" (Pass 11) — an in-app AI agent
with a Gemini chat, a daily brief, a watch list and owner-initiated
actions. Pass 23 **locks that agent's chat down to strict read-only /
zero-task**. It does NOT build a second agent.

The assistant is a friendly, fluent-English **Tier-1 Product & ABA
Billing Guide**: it answers "How-to" questions and walks users through
screens step-by-step. It never does anything — it only answers.

## The zero-task guarantee

The chat backend is `src/support-chat.js` + `src/support-knowledge.js`
+ `src/routes/support-public.js`, plus the chat handler in
`src/routes/agent.js`. It:

- **never imports or calls any mutation function** — no Stedi claim
  submission (`submitRawX12`), no wallet charge/refund (`topUpWallet`,
  `chargeOverageForSubmit`, `refundOverage`, `chargeSavedCard`), no
  test-pass extension (`grantTestPass`, `activatePaid`), no appeal
  drafting (`createAppealDraft`), no scrubbing (`runScrub`), no agent
  actions (`runAction`). It imports only `./db` and
  `./support-knowledge` (plus `node:crypto` for session ids).
- **only calls the LLM (Gemini) and reads the knowledge base** — plus
  its own three tables (`ai_chat_logs`, `ai_support_tickets`,
  `ai_settings`).
- The clinic-data grounded answer is injected as a plain function
  argument (`groundedAnswerRich` from `src/agent.js`), so the chat
  module never even sees the orchestrator.

This is enforced by a test, not by convention:
`test/pass23-ai-support.test.js` greps the three chat-backend files
and the chat-handler slice of `src/routes/agent.js` for every mutation
name and module, and **fails** if any appears.

The `/actions` and `/tasks` endpoints (Pass 11/12) are **explicit
owner-initiated actions** and are NOT part of the chat — they are
unchanged. The chat never triggers them.

## How a chat turn works (in order)

1. **Kill switch** — if Super Admin turned the widget off
   (`ai_settings` key `widget_enabled` = `'false'`), the chat answers
   **503**. The in-app FAB + chat inputs hide; the Website 1 FAB hides.
2. **PHI guard** — a message carrying an obvious SSN pattern
   (`123-45-6789`, `123 45 6789`, a bare 9-digit run) or naming a
   Social Security number is refused with a short message. It is
   **never sent to the LLM and never stored**: the chat log keeps
   `[message removed — possible personal information]`, and the audit
   row carries the same redaction (never the raw text).
3. **Clinic-data grounded answer** — when the question matches a
   clinic-data intent (denials, AR, authorizations, recoveries,
   units, timely filing, call scripts), the existing `chatWithAgent`
   behaviour is kept exactly (Gemini with the clinic's real facts,
   then the grounded fallback). This preserves the Pass 11 contract.
4. **Knowledge base** — otherwise the closed knowledge base answers:
   Gemini with **KB-only context** (the system prompt forbids anything
   else), or the top matched entry's text **verbatim** when Gemini is
   missing or fails. Retrieval is deterministic token scoring over
   active `ai_knowledge` rows (title hits count 3, content hits 1;
   a title hit or a content score ≥ 5 is required to match).
5. **Fallback** — when neither matches, the assistant answers with
   exactly:
   > `I don’t have the exact answer to that—let me connect you with our live support specialist.`
   (exact em-dash and wording — pinned by test).

Every turn is appended to `ai_chat_logs` (one row per chat session id)
and audited (`entity: 'agent'`, `action: 'chat'`).

## Closed knowledge base

Answers come **only** from active `ai_knowledge` rows (plus the
clinic's own read-only data for denials/AR/authorizations). The
system prompt (see `kbSystemPrompt` in `src/support-chat.js`) forbids:

- answering from anything but the supplied entries — never inventing
  a price, code, rate or policy;
- repeating, asking for, or using patient names, SSNs, DOBs or any
  personal health information;
- legal advice;
- promising or guaranteeing insurance reimbursement or payment.

Outside the knowledge base it must reply with the exact fallback
phrase and nothing else. The internal $0.30 Stedi wholesale cost is
**not** in the knowledge base and is never published.

Seeded entries (migration 035, 16 total): 3-tier pricing
($500/1,000 claims, $799/2,500, $1,199/5,000; overage
$0.45/$0.35/$0.25; wallet top-ups $50/$100; ACH 0% / card 4.5%),
the Prepaid Claim Wallet, the 1–3 day test-pass policy (24h/72h,
auto-lock, data kept), the 3-step Magic NPI signup, the Go-Live
checklist (BAA + plan/card + wallet top-up), why live Stedi is locked
(the 3 gates), Stedi onboarding (sandbox vs production, per-payer
enrollment, ERA exclusivity), submitting a claim through Stedi, the
ABA CPT codes 97151–97158, modifiers HN/HO/U7, 15-minute units +
80%/90% alerts + the No Signed Note lock, authorizations, appealing a
denial, adding a patient / creating a claim, topping up the wallet,
and HIPAA. All from verified specs and the migration 031 seed — no
invented facts.

## PHI rules

- **Permanent warning** in both in-app chat surfaces and the Website 1
  widget: `Never share patient names, Social Security numbers, or dates of birth here.`
- **Backend blocks** obvious SSN patterns before the LLM and before
  storage (see above).
- **Model instruction** to refuse any PHI (see the system prompt).
- **No legal advice, no guaranteed reimbursement promises** (system
  prompt + tested).

## Human escalation

A permanent **"Talk to Human Support"** button sits in both in-app
chat surfaces and the Website 1 widget. It creates a priority ticket
in `ai_support_tickets` — `status: 'open'`, `priority: 'high'` — with
the summary built **server-side** from the stored conversation (first
user question + last agent answer), so the frontend never invents it.
The chat log is marked `escalated = true`. Super Admin is notified
**only** for escalations — never for every chat.

In-app: `POST /api/clinics/:clinicId/agent/escalate` (signed in).
Website 1: `POST /api/public/support/escalate` (optional name/email).

## Super Admin panel — "AI Knowledge & Chat Logs"

A new tab in the app (platform owner only; clinic users never see it
and get **403** from every endpoint):

- **Knowledge base editor** — add / edit / activate-deactivate /
  delete `ai_knowledge` entries. Editing here changes what the
  assistant may say immediately — no code change, no redeploy.
- **Kill switch** — one toggle for `widget_enabled` (on/off everywhere:
  in-app + Website 1).
- **Most-asked questions** — the first user message of each session,
  normalised and counted (`GET /api/admin/ai/most-asked`).
- **Past conversations** — `GET /api/admin/ai/chat-logs` (paginated,
  filterable by escalated/clinic) + single-conversation view.
- **Support tickets** — `GET /api/admin/ai/tickets` + status moves
  (`open` → `in_progress` → `resolved`; `resolved_at` is set on resolve).

Endpoints (all `requireAuth` + `requirePlatformOwner`, mounted at
`/api/admin`): `GET/POST /ai/knowledge`, `PATCH/DELETE
/ai/knowledge/:id`, `GET/POST /ai/settings`, `GET /ai/chat-logs`,
`GET /ai/chat-logs/:id`, `GET /ai/most-asked`, `GET /ai/tickets`,
`PATCH /ai/tickets/:id`. Knowledge and ticket changes are audited.

## Non-intrusive — "best but NOT annoying"

Rza's rule, kept exactly:

- The widget **never auto-opens**, **no proactive popups**, **no
  "Need help?" interruptions**. The user opens it only when they want
  help (FAB click in-app, "Ask Zenvy" button on Website 1).
- Super Admin is notified **only for escalations** (ticket creation),
  never for every chat.
- The kill switch disables the widget everywhere with one toggle.
  The in-app flag rides with the existing `GET /agent/panel`
  response (no extra call per tab render — the Pass 13.4 "exactly 1
  call" contract is kept; the panel now runs 13 DB queries instead
  of 12, the one extra being the indexed `ai_settings` lookup).
  The floating button also checks `GET /agent/support-status` once
  at sign-in.

## Website 1 widget

The same widget (read-only, same knowledge base, same fallback
phrase, same PHI warning, same "Talk to Human Support" button) on
the marketing site, in `~/workspace/zenvy-website-deploy/index.html`
(+ the twin `zenvy-digitals-website.html`, kept in sync). It is a
self-contained inline snippet (style + markup + script) — the Netlify
deploy uploads only the single `index.html`, so there is no separate
`.js` file. **Not deployed** — Rza deploys via Netlify.

It calls the public read-only endpoint on the app:

- `GET /api/public/support/status` — `{ widgetEnabled }` (the FAB
  hides itself when off).
- `POST /api/public/support/chat` — `{ message, sessionId }` → KB
  answer or the exact fallback phrase. No auth. **5/hour per IP**
  (shared with escalate) + honeypot. It has **no clinic context at
  all** — it can never return clinic data.
- `POST /api/public/support/escalate` — `{ sessionId, name?,
  email? }` → priority ticket.

**CORS:** these three routes answer CORS for
`https://zenvydigitals.online` + `https://www.zenvydigitals.online`
only, and handle `OPTIONS` (204). Any other origin gets no CORS
headers, so the browser refuses the cross-origin call. No other route
in the app answers CORS.

## Migration 035

`db/migrations/035_ai_support.sql` (also appended verbatim to
`db/all-migrations.sql`):

- `ai_knowledge` — `id, title (UNIQUE), content, category CHECK
  (howto/cpt/stedi/pricing/policy), is_active, updated_by,
  created_at, updated_at`. Seeded with the 16 entries above.
- `ai_chat_logs` — `id, clinic_id NULLABLE (NULL = Website 1
  visitor), user_id, session_id, messages JSONB, started_at,
  ended_at, escalated BOOLEAN DEFAULT FALSE`.
- `ai_support_tickets` — `id, clinic_id, user_id, chat_log_id,
  summary, contact_name, contact_email, status CHECK
  (open/in_progress/resolved) DEFAULT 'open', priority CHECK
  (low/normal/high) DEFAULT 'high', created_at, resolved_at`.
- `ai_settings` — `key TEXT PRIMARY KEY, value TEXT, updated_at`;
  seeded with `widget_enabled = 'true'`.

**Not run on live** — Rza runs migrations at the merges (like 029–034).

## Files changed

| File | What |
|---|---|
| `db/migrations/035_ai_support.sql` | New migration (tables + 16-entry seed + kill switch) |
| `db/all-migrations.sql` | Registry + verbatim 035 content |
| `src/support-knowledge.js` | Closed-KB retrieval (deterministic token scoring) |
| `src/support-chat.js` | Zero-task chat backend: PHI guard, KB answer, Gemini KB-only call, chat logging, ticket creation, kill switch, most-asked |
| `src/routes/support-public.js` | Website 1 public endpoint (no auth, 5/hr/IP, honeypot, CORS allowlist) |
| `src/routes/ai-admin.js` | Super Admin panel API (knowledge CRUD, settings, chat logs, most-asked, tickets) |
| `src/routes/agent.js` | Chat handler reworked to the read-only flow (kill switch → PHI guard → clinic-data grounded → KB → exact fallback) + `POST /escalate` + `GET /support-status`; `GET /panel` now also returns `widgetEnabled` |
| `src/agent.js` | The no-match refusals extracted to exported constants (`NO_DATA_EN/UR`, `NO_MATCH_EN/UR`) — same wording, so the route can tell a matched answer from a no-match one |
| `src/app.js` | Mounts `/api/public/support` + `/api/admin` (ai-admin) |
| `public/agent.js` | PHI warning + "Talk to Human Support" in both chat surfaces, per-page-load session id, kill-switch paint (flag rides with the panel; direct status check at sign-in) |
| `public/index.html` | Floating panel: PHI warning + escalate button + off note |
| `public/app.js` | New "AI Support" tab (35th tab, platform owner only) + `renderAiSupport` + `ai-*` delegated actions |
| `~/workspace/zenvy-website-deploy/index.html` + twin | Website 1 widget (inline, self-contained) |
| `test/pass23-ai-support.test.js` | 209 checks (see below) |
| `test/pass11-agent.test.js` | The two no-match assertions now expect the exact fallback phrase (real behaviour change) |
| `test/pass13-frontend.test.js`, `test/pass13-2-frontend.test.js`, `test/pass14-themes.test.js` | Tab count 34 → 35; the two render-all-tabs tests treat `ai-support` as platform-only (skipped for clinic users, rendered with the owner session); platform-owner visible-tab count 33 → 34 |
| `test/pass13-4-speed.test.js` | Panel query pin 12 → 13 (the one extra query is the kill-switch read) |
| `package.json` | `test:pass23` + pass23 in the `test` chain |
| `AI-SUPPORT.md` | This file |

## Tests — what `test/pass23-ai-support.test.js` covers (209 checks)

- **Pure units:** the exact fallback phrase; SSN blocking (dashed,
  spaced, bare 9-digit, named) + no false positives on NPIs/dates;
  the refusal wording; `redactForLog`; the permanent warning; the KB
  system prompt rules (closed, no legal advice, no reimbursement
  promises, no PHI, exact fallback); KB search scoring (pricing
  matches, weather doesn't, inactive entries never returned).
- **Zero-task grep:** no mutation name or module in the four
  chat-backend files, and none in the chat-handler slice of
  `src/routes/agent.js`; the chat backend requires only `./db`,
  `./support-knowledge`, `node:crypto`.
- **Migration 035:** all four tables + columns, the CHECK
  constraints, 16 seeded entries covering pricing/test-pass/Magic
  NPI/Go-Live/Stedi/all 8 CPT codes, no `$0.30` wholesale cost in the
  seed, `widget_enabled = 'true'`, `all-migrations.sql` registry +
  content.
- **Knowledge CRUD:** owner create/patch/deactivate/list/filter/
  delete; clinic user 403 on every knowledge endpoint; no session 401.
- **Kill switch:** settings read/write (owner only), off → 503 on the
  in-app chat, the Website 1 chat and the status endpoints; back on.
- **Clinic chat:** KB answer ($500 Core, 1,000 claims) with the honest
  not-connected note; exact fallback for an off-topic question;
  clinic-data denials answer preserved (Pass 11 contract); Urdu
  pricing question finds the pricing entry; empty message 400;
  clinic user can chat on their own clinic, 403 on another's.
- **PHI:** dashed + bare 9-digit SSNs refused (`phiBlocked: true`);
  the log and the audit rows never contain the raw number.
- **Logging:** one log row per session, turns appended, audit rows
  written.
- **Escalation:** ticket created (open + high, linked to the log,
  summary attached), log marked escalated, no-session 400, admin
  ticket list + status moves + bogus status 400, clinic user 403.
- **Most-asked:** the pricing question is top with count 4 (asked in
  4 sessions); clinic user 403.
- **Chat logs:** admin list + single-conversation view; clinic user 403.
- **Public endpoint:** no-auth KB answer (never carries clinic data);
  clinic-data phrasing gets the exact fallback; SSN refused + not
  stored; honeypot 400; empty 400; 5/hour/IP then 429; CORS allowlist
  (website origin gets the header, another origin gets none, OPTIONS
  204); public escalation creates a clinic-free high-priority ticket
  with visitor contact + summary.
- **vm renders:** the AI Support tab (kill switch, knowledge form +
  entries, most-asked, tickets, chat logs, exact fallback phrase,
  never-auto-opens rule); the Agent chat card (PHI warning +
  escalate button); the widget-off panel hides the FAB; the floating
  panel markup; the Website 1 widget (present, PHI warning,
  escalate button, never auto-opens, no "free trial", twin in sync).

## Follow-ups / not built

- **Pass 11's `chatWithAgent` still calls the LLM with clinic facts
  for matched intents** — that is the preserved Pass 11 behaviour,
  not a Pass 23 gap.
- The `groundedAnswer` / `groundedAnswerRich` **functions** still
  return the old "I can't answer that from your clinic's data"
  wording (pinned by `pass13-2-agent.test.js`); only the HTTP chat
  path maps a no-match to the exact fallback phrase.
- The in-app escalation route is behind `requireActiveSubscription`,
  so a clinic whose test pass expired cannot escalate from inside
  the app — the Website 1 public escalate is their fallback.
- The `ai_chat_logs` table has no retention/cleanup job yet; the
  most-asked aggregation reads the latest 500 sessions.
- No Super Admin notification channel exists yet for escalations
  (the ticket is stored; nothing emails or pushes it). Super Admin
  sees it by opening the AI Support tab.
