# ABA Features (Pass 20)

The platform is ABA-native, not generic billing. Pass 20 adds the four
must-haves from the US market spec: a CPT/modifier engine, an
authorization unit tracker with 80%/90% alerts, the "No Signed Note =
No Bill" lock with a therapist overlap blocker, and a one-click AI
appeal PDF. All four are covered by `test/pass20-aba-features.test.js`
(76 checks).

## 1. CPT Modifier Engine — `src/cpt.js`, migration `031_aba_features.sql`

### Reference tables (seeded, standard published codes — no invented code or rate)

`cpt_codes` — all 8 ABA codes:

| Code | What it is | May bill | Supervision |
| --- | --- | --- | --- |
| 97151 | Behavior identification assessment, face-to-face with patient and/or guardian(s), each 15 minutes | BCBA/BCaBA | — |
| 97152 | Behavior identification-supporting assessment, each 15 minutes (add-on to 97151) | BCBA/BCaBA | — |
| 97153 | Adaptive behavior treatment by protocol, administered by technician, face-to-face with one patient, each 15 minutes | RBT/BCBA/BCaBA | **Yes** |
| 97154 | Group adaptive behavior treatment by protocol, administered by technician, face-to-face with two or more patients, each 15 minutes | RBT/BCBA/BCaBA | **Yes** |
| 97155 | Adaptive behavior treatment with protocol modification, administered by physician or other qualified health care professional, face-to-face with one patient, each 15 minutes | **BCBA only** | — |
| 97156 | Family adaptive behavior treatment guidance, administered by physician or other qualified health care professional, face-to-face with guardian(s)/caregiver(s), each 15 minutes | RBT/BCBA/BCaBA | — |
| 97157 | Multiple-family group adaptive behavior treatment guidance, administered by physician or other qualified health care professional, face-to-face with multiple sets of guardians/caregivers, each 15 minutes | BCBA/BCaBA | — |
| 97158 | Group adaptive behavior treatment with protocol modification, administered by physician or other qualified health care professional, face-to-face with multiple patients, each 15 minutes | **BCBA only** | — |

`cpt_modifiers` — HN (bachelor's degree level), HO (master's degree
level), U7 (Medicaid).

### Helpers (`src/cpt.js`)

- `getCpt(code)` / `allCpts()` / `allModifiers()` — the DB tables win
  when present; a static mirror is the fallback so the engine never
  dies on a missing table. Unknown codes look up `null` (never invented).
- `validateCptForRole(code, role)` — whether a BCBA, BCaBA or RBT may
  bill the code. Unknown code or role fails closed. **97155 and 97158
  are BCBA only** — deliberately stricter than the older Timesheet
  Converter, which also allowed BCaBA on 97155. The scrubber enforces
  BCBA-only at claim time.
- `validateSupervision(code, supervisionPercent)` — 97153/97154
  require BCBA supervision. Missing supervision → `reason: 'missing'`;
  below the standard → `reason: 'below-standard'`. The standard is
  `SUPERVISION_MIN_PERCENT = 5` (5%). A code that does not require
  supervision is always ok (`reason: 'not-required'`).
- `suggestModifiers(code, payerType, role?)` — BCBA → HO, RBT/BCaBA →
  HN, Medicaid → U7. Commercial with no role → `[]`. Unknown code → `[]`.

### Endpoint

`GET /api/reference/cpt` (signed-in users only) — `{ ok: true, codes,
modifiers }`. The Sessions tab renders it as a collapsible "CPT
reference — who may bill each code" table.

### Scrubber wiring (`src/scrub.js`, checks 7/8/9)

- `cpt-role` — a session whose `provider_role` may not bill the claim's
  CPT is a HARD error naming the code and the rule.
- `cpt-supervision` — a session on a supervision-required code with no
  `supervised_by` (and a non-BCBA role) is a HARD error. A BCBA billing
  97153 needs no supervisor. The scrubber does not know a supervision
  *percentage* — it checks the supervisor is recorded. The 5%
  percentage rule lives in `validateSupervision` and is enforced
  wherever a percentage is known.
- Both checks run only when the session actually records a role; legacy
  sessions with no role are skipped, never blocked.

## 2. Authorization Unit Tracker + 80%/90% Alerts — `src/auth-units.js`

### How usage is computed

Authorizations already carried `total_units` + `units_used` (migration
001) — migration 031 does **not** duplicate them. `units_used` is still
manually maintained (set at creation, editable, CSV-imported), so the
alerts do **not** trust it. `computeAuthUsage(q, clinicId, auth)`
counts live usage:

- units from claims linked to the auth with `status <> 'denied'`, plus
- units from completed, unclaimed sessions linked to the auth.

`remaining = total_units - used`, `pct = round(used / total * 100)`.

Query budget: `computeUsageByAuth(q, clinicId)` computes usage for
every auth in the clinic in ONE query (LEFT JOINs over claims and
sessions grouped by auth). The dashboard, the authorizations list and
the alerts feed all use it — never one query per auth. `computeAuthUsage`
(one auth) is built on the same batch query.

### Thresholds (named constants in `src/auth-units.js`)

- `AUTH_USAGE_WARN_PCT = 80` — warning.
- `AUTH_USAGE_URGENT_PCT = 90` — urgent.

At 80%: "Authorization AUTH-1 is at 80% — 20 unit(s) left."
At 90%: "Authorization AUTH-1 is at 90% — URGENT, 10 unit(s) left.
Renew it before the units run out."
Below 80%: no alert at all. Denied claims never count toward usage.

### Where it shows

- `GET /api/clinics/:clinicId/authorizations` — every auth carries
  `used_units_computed`, `units_remaining_computed`, `usage_pct`,
  `usage_level` (`ok` / `warning` / `urgent`). The stored
  `units_remaining` is unchanged. The Authorizations tab shows a Usage
  column (`90%` + an urgent pill, `79%` plain).
- `GET /api/clinics/:clinicId/alerts` and the dashboard route — an
  `authUsage` array (urgent first, then highest usage), rendered in the
  dashboard "Needs attention" feed and the portal Alerts feed next to
  the existing 30/14/7-day expiry alerts.

## 3. "No Signed Note = No Bill" Lock + Overlap Blocker

### Session columns (migration 031)

`start_time TIME`, `end_time TIME`, `therapist TEXT`,
`provider_role TEXT CHECK (RBT/BCaBA/BCBA)`, `supervised_by TEXT`,
`note_text TEXT`, `note_signed_by TEXT`, `note_signed_at TIMESTAMPTZ`.
All nullable — existing sessions have no times/notes and are never
blocked by that alone. An index on `(clinic_id, therapist,
session_date)` backs the overlap lookup.

### The lock — exact message

> **No Signed Note = No Bill — session on 2026-11-20 has no signed
> note. Sign the note before submitting.**

The scrubber (check 7, code `signed-note`) blocks the claim when ANY
session linked to it has `note_signed_at IS NULL` — a missing note and
an unsigned note block identically. The message names the session's
date. Sessions are linked by `claim.session_id` or by
`sessions.claim_id = claim.id`. Direct claims with no sessions have
nothing to check and are not blocked by this rule.

### Note UI (Sessions tab)

- The add-session form takes Start/End time, Therapist, Role (RBT /
  BCaBA / BCBA), Supervising BCBA, and a Note.
- The table shows Time (`09:00–10:00`), Therapist (with a role pill
  and "Supervised by …"), and Note status: **Signed** (with the
  signer's name), **Unsigned note**, or **No note**.
- "Note" opens an inline form; "Sign note" signs the session in one
  tap. Saving a note that is already signed clears the signature —
  the corrected note must be re-signed.

### Endpoints

- `POST /api/clinics/:clinicId/sessions/:id/note` — `{ note_text }`
  (non-empty). Editing a signed note clears `note_signed_by` /
  `note_signed_at`.
- `POST /api/clinics/:clinicId/sessions/:id/sign-note` — refuses an
  empty note (400, "Write the session note first"), then stamps
  `note_signed_by` (the signed-in user's name/email) and
  `note_signed_at` (now).

### Overlap blocker (`src/session-overlap.js`)

- `timesOverlap` compares `[start, end)` in minutes — touching edges
  (10:00 after 09:00–10:00) is fine. A missing time never overlaps.
- **Create/update:** `POST /sessions` and `PATCH /sessions/:id`
  refuse (400) a session whose `start_time`/`end_time` overlaps
  another session for the **same therapist on the same date** (the
  update excludes itself). Different therapist, different date, or no
  times → allowed. Times are both-or-neither; the end must be after
  the start.
- **Scrubber:** check 8 (code `session-overlap`) is a HARD error when
  two sessions behind one claim overlap for the same therapist on the
  same date. Sessions without times are skipped.
- The Timesheet Converter now stores the parsed start/end time and the
  role on the sessions it creates (it records no therapist, so the
  overlap check skips them).

### Demo data

`src/sample-data.js` seeds the two demo sessions with signed notes, a
therapist (RBT) and a supervising BCBA — otherwise the demo "clean
claim" would (correctly) be blocked by the lock.

## 4. One-Click AI Appeal PDF — `src/appeal-pdf.js`, `src/pdf.js`

### Endpoint

`POST /api/clinics/:clinicId/claims/:claimId/appeal-pdf`
(signed-in, clinic-scoped, active-subscription, write permission) —
returns `application/pdf` as a download
(`zenvy-appeal-claim-<id>.pdf`) with `X-Appeal-Draft-Id` and
`X-Appeal-AI-Paragraph` (`yes`/`no`) headers.

- Only a **denied** claim can be appealed — anything else is 400
  ("Only a denied claim can be appealed — claim #N is <status>.").
  Unknown claim → 404.
- The letter: clinic letterhead (name + billing address), payer name,
  **patient initials only — never a full name or date of birth**,
  claim ID, date of service, CPT + units + billed amount, denial
  code/reason, and a short appeal paragraph.
- If the claim has no `denials` row yet, one is created with no denial
  code invented — the letter says "Claim denied — see payer remittance
  for the denial code and reason."
- The appeal paragraph is template-based from the denial reason
  (`buildAppealDraft` in `src/appeals.js`). If `GEMINI_API_KEY` is set,
  Gemini drafts a supporting paragraph from the facts only (initials
  only); when Gemini is unavailable or the key is unset, the template
  paragraph is used and the PDF still succeeds — the AI never fails
  the download.
- The draft is saved to `appeal_drafts` (template `appeal-pdf`, status
  `draft`, linked to the denial) and an audit entry is written, so the
  trail is kept.

### PDF writer (`src/pdf.js`)

Hand-rolled, no new dependency — US Letter, Helvetica, word wrap,
correct xref offsets. `buildPdf({ title, lines })` returns a Buffer.
Non-ASCII characters are replaced with `?`.

### Button

The Claims tab shows **"Download appeal PDF"** on denied claims. It
downloads the file and toasts "Appeal PDF downloaded — review it
before filing. A draft was saved in Denials."

## Known follow-ups (not built here)

- The scrubber's *stored* `units_used` auth check still uses the
  manually-maintained value; the live-computed usage is used for
  alerts and API fields only. Unifying the two is a follow-up.
- The scrubber's supervision check verifies a supervisor is recorded;
  it does not verify the 5% *percentage* (no supervision-hours data
  exists yet). `validateSupervision` is the home of that rule when the
  data arrives.
- After this pass merges, the live test clinic's claim #30 needs a
  signed note before any future submit — by design.
