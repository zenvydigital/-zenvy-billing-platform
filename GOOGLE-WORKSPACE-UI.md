# Google Workspace + Google Ads Hybrid Design System (Pass 24)

The Zenvy Billing Platform (Website 2: Core Software & Super Admin
Portal) wears a Google Workspace signature shell — Gmail / Drive /
Calendar layout language with Google Ads-style clean data tables —
so the software feels like an authentic Google-grade SaaS product.

This is a **frontend + read-endpoint pass only**. No migration, no
new table, no new endpoint, no change to any backend logic — and no
change to the Pass 17 Stedi submit path. Every number, counter,
balance and list comes from a real API read. Where a record does not
exist, the UI says so honestly instead of inventing one.

## Design tokens

New tokens only (the existing theme variables already carried the
Google values — `--hover` IS `#F1F3F4` in Day, `--side-active-bg`
IS `#E8F0FE`, `--primary` IS `#1A73E8`):

- `--canvas: #F8FAFD` — the Workspace canvas behind the cards
  (Day; `#202124` in Night, same as `--bg` there).
- `--gw-card: #FFFFFF` — white cards on the canvas (Day; `#303134`
  in Night, same as `--surface` there).

Status chips reuse the existing pastels: Paid/Approved/Active
`#E6F4EA` / `#137333`; Expiring/Low Hours/Pending `#FEF7E0` /
`#B06000` (text uses the Pass 14 contrast-adjusted `#935900`);
Denied/Action Required `#FCE8E6` / `#C5221F` (text `#A50E0E`).
Font stays the existing stack (Roboto + system fallback) — the repo
loads Roboto from Google Fonts and falls back cleanly offline. The
existing light/dark theme system is untouched.

Mobile-first: the header wraps, the search chips hide ≤640px, the
slide-over goes full-width, and everything renders at 375px with
zero horizontal overflow.

## 1. Signature shell

**Top header bar** (`public/index.html`, `.gw-topbar`):

- Left: hamburger (`#gwHamburger`, toggles `.gw-rail-hidden` on
  `#appView` — the rail hides on desktop and on the ≤900px strip
  alike) + Zenvy brand mark + the existing Clinic Switcher
  (`#clinicPicker` — platform owner sees all clinics, a clinic user
  sees only their own; the switcher hides for single-clinic users,
  as before).
- Center: rounded Google-style Global Search Pill (`#gwSearch`,
  `#F1F3F4` at rest, white with a soft elevation shadow on focus)
  with filter chips — All / Patients / CPT 97153 / Denied Claims.
  Search really works: on first focus it builds a client-side index
  from `GET /patients` + `GET /claims` + `GET /api/reference/cpt`
  (the data the app already loads), then matches initials, claim
  numbers, CPT codes and descriptions. A patient result opens the
  Patients tab; a claim result opens Claims with that claim's
  category selected; a CPT result opens the dock cheat sheet on that
  code. No match says so honestly; a failed index says the search is
  unavailable — never a fake result.
- Right: status pill (`#gwStatusPill` — live Test Pass countdown
  from the clinic row, e.g. "Test Pass: 47h 12m left", red under 6
  hours; "Live — Stedi unlocked" for a live clinic; otherwise the
  real Stedi connection status from `GET /stedi/status`) +
  Prepaid Wallet Chip (`#gwWalletChip` — the REAL balance from
  `GET /wallet`, e.g. "Wallet: $42.50"; the spec's "$120.00" was an
  example only and is never hard-coded) + Notification Bell
  (`#gwBell`, badge = the count of real alerts) + Settings gear
  (existing Settings tab) + 9-dot App Launcher (`#gwLauncher` —
  Billing, Authorizations, Stedi Logs, BAA Vault, US Support; each
  navigates to a real existing tab) + the existing User Profile
  Avatar (`#whoBox`, same account menu as before).

**Notification Bell** — the feed is the dashboard's real "Needs
attention" alerts (`GET /alerts`: authorizations expiring within
30 days, 80%/90% authorization-unit usage, appeal deadlines within
14 days). Each item opens its tab. No invented notifications; an
empty feed says "Nothing needs attention right now."

**"+ New Claim"** (`#gwNewClaim`, Gmail Compose-style floating
rounded pill at the top of the left rail) opens the EXISTING
claim-creation form on the Claims tab and focuses it — no new flow.

**Left rail** — all 35 existing tabs keep working; the shell wraps
the navigation, it removes or hides nothing. Active items are
pill-shaped (`border-radius: 999px` on desktop) with the
`#E8F0FE` background and `#1A73E8` icon + text.

**Right-side 48px quick-tool dock** (`#gwDock`, far right, like
Gmail/Drive) — four icons opening instant slide-over panels
(`#gwSlideOver`, 480px, full-width on small screens) without
leaving the current screen:

1. **15-Minute ABA Unit Calculator** — start/end time → billing
   units, the same conservative rule as the Timesheet Converter
   (`src/timesheet.js`: 1 unit = 15 minutes, floor, minimum 1,
   leftover reported, partial blocks never rounded up). Pure
   client-side maths; a link opens the Timesheet Converter for a
   real session.
2. **ABA CPT & Modifier Cheat Sheet** — rendered from the REAL
   `GET /api/reference/cpt` data (all 8 codes 97151–97158 with who
   can bill + supervision, and the HN / HO / U7 modifiers), not
   hard-coded marketing copy. A failed load says so honestly.
3. **Safe Read-Only AI Support Assistant** — reuses the EXISTING
   Zenvy Agent float panel (Pass 23: read-only / zero-task, closed
   knowledge base, exact fallback phrase, PHI warning). The dock
   icon just opens that panel; it builds no second agent and no
   second chat path.
4. **Human Support Callback / Ticket Quick Form** — name, contact
   email, what you need (with the PHI warning) → a real
   `ai_support_tickets` row via the existing
   `POST /api/clinics/:clinicId/agent/escalate` endpoint (a fresh
   `gw-support-…` session id; the summary is stored verbatim).
   Returns the real ticket number. An expired-pass clinic gets the
   endpoint's honest 402, as in the app.

## 2. Gmail-style claims tabs & hover actions

The Claims tab's single-status dropdown is replaced by Google-style
top category tabs with **live counters computed from the real claims
list** (one fetch, client-side filter): All Claims | Drafts &
Scrubbing | Ready for Stedi | Submitted | Paid (ERA) | Denied
(Action Needed). Paid (ERA) covers both `paid` and `partial`
(money posted via ERA). Clicking a tab filters the table.

Hovering a claim row reveals the right-aligned quick actions
(muted grey until hover; always full colour on touch devices,
where there is no hover):

- **Scrub Check** — the existing scrub, every row.
- **Submit via Stedi** — the existing submit flow, enabled only for
  `ready` claims; otherwise disabled with the reason "Scrub this
  claim first — only ready claims can go to Stedi."
- **Download appeal PDF** — the existing endpoint, enabled only for
  `denied` claims; otherwise disabled with "Appeal letters are for
  denied claims only."
- **Download CMS-1500** — disabled everywhere with the reason
  "CMS-1500 PDF is not in this build yet — it arrives with the next
  platform update." There is **no CMS-1500 endpoint in this branch**
  (it lives on `pass17-complete`, unmerged); the button is honest
  about that instead of pretending to work.

All other row actions (Score risk, Submit, Duplicate, Record
payment, 276/277 check, Stedi status, Delete) are unchanged.

## 3. Compliance & ERA Vault

New tab **Compliance Vault** (`vault`, visible to every clinic
user — it shows the clinic's own records), styled like Google
Drive folders. Four folders, each listing REAL records only:

- **Signed HIPAA BAA** — `GET /baa`. A signed BAA shows the signer,
  date and terms version with a 1-click "Download BAA PDF" link to
  the real `pdf_url` (`/api/clinics/:id/baa.pdf`). Unsigned: "No
  signed BAA yet — sign it from the Subscribe tab."
- **Stedi ERA Remittances** — `GET /era`. Real posted ERA lines
  (payer claim number, patient initials, date of service, paid
  amount, status) with "View in ERA". ERA lines are records, not
  files, so there is deliberately **no** download button here.
- **Denial Appeal Letters** — `GET /appeals`. Real appeal drafts
  with a 1-click Download link to the real
  `GET /appeal-drafts/:id/download` file.
- **Monthly Invoices** — `GET /subscription`. Shows the real plan,
  price, status, next billing date and card last-4, plus "Manage
  billing" when Paddle is configured. Invoices themselves live in
  the billing portal — the folder says so and shows no
  invented invoice rows or amounts. No active subscription: "No
  active subscription yet — invoices will appear here once billing
  starts."

Every folder has an honest empty state and a "could not load"
state when its read fails. Lists cap at 10 items with a "showing 10
of N" note.

## What was deliberately NOT built

- **CMS-1500 download** — no endpoint exists in this branch (see
  above). Needs the `pass17-complete` merge (which adds the PDF
  endpoint + the fix to allow it for submitted/paid claims); then
  the disabled button becomes a real download.
- **A global-search server endpoint** — the search is a client-side
  index over data the app already fetches. A server endpoint would
  be a new read endpoint; the index covers patients / claims / CPT
  reference, which is what the header search needs.
- **Real invoice rows in the Vault** — no invoice-list endpoint
  exists (Paddle holds invoices in its customer portal). Needs a
  Paddle invoice-list read if the Vault should ever list them.
- **Bell push / email notifications** — the bell is a read of the
  existing alerts feed. Push/email alerting is a separate feature.
- **A 6-item collapsed rail / role-based views** — out of scope for
  this pass (the shell wraps all 35 existing tabs; the rail
  collapse and role views are a separate design decision).

## Files

- `public/index.html` — header, "+ New Claim" pill, dock, slide-over.
- `public/style.css` — Pass 24 block (tokens, header, dock,
  slide-over, claims tabs, vault, responsive rules).
- `public/app.js` — `gwCalcUnits`, `gwClaimCategory`,
  `gwClaimCounts`, `gwStatusPillForClinic` (pure); `refreshGwHeader`
  / `gwPaintHeader`; search index + results; bell + launcher;
  `gwOpenPanel` / dock tools; `gwOpenNewClaim`; `renderVault`;
  `gwInitShell`; claims category tabs + hover actions in
  `renderClaims`; `vault` tab in `TABS` / `TAB_RENDER`.
- `test/pass24-google-workspace-ui.test.js` — pure helpers, vm
  renders (claims tabs + counters + filter, hover disabled states,
  vault folders + empty states), static checks (tokens, shell
  elements, no hard-coded balance, AI reuse, no new agent chat
  path).

## Tests

`npm test` — full suite green (see the push report). The Pass 24
test file is wired into `package.json` (`test:pass24` + chain).
Tab-count assertions updated for the new Vault tab: TABS 35 → 36,
clinic-visible 31 → 32, platform-owner-visible 34 → 35.
