'use strict';

/**
 * Pass 13.4 verification test — speed (Appeals + Agent) + stale first load.
 *
 * Live evidence (browser test 3 Dec 03:40–03:46 PKT, commit 03f28ecc):
 *   - Dashboard / Fee Schedules / Payer Rules / Sessions / Claims now
 *     load in ~3–5s live (the 13.3 fix held for them).
 *   - BUT Appeals showed skeletons 10s+ on first visit and 10–25s on
 *     the second; Zenvy Agent took up to ~20s on both visits.
 *   - AND the first dashboard load showed Open AR $14,200, 24 claims,
 *     8 drafts, 2 denials, AUTH-DEMO-1 "24 units left" — never seen
 *     again; every later load showed Open AR $160, 4 claims, 1 denial,
 *     AUTH-DEMO-1 "32 units left".
 *
 * Root causes found (see the fixes — every one is measured here):
 *
 *   MIDDLEWARE (the big one — most of both tabs' slowness): every
 *     sub-router mounts `router.use(requireAuth, loadClinic, ...)`,
 *     and Express runs a router's middleware even when none of its
 *     routes match. A request to a late-mounted router therefore paid
 *     the user lookup + token-version lookup + clinic lookup ONCE
 *     PER EARLIER ROUTER that fell through. Measured in the harness
 *     before the fix: GET /agent/watch ran 23 middleware queries
 *     before its handler ran one (7 routers x 3); GET /appeals paid
 *     ~20. The dashboard (first-mounted router, 3 middleware
 *     queries) rendered in 3–5s while Appeals took 10–25s and the
 *     Agent tab ~20s — the query counts line up with the live
 *     timings. Fix: requireAuth / checkTokenVersion / loadClinic are
 *     now idempotent per request (src/middleware.js, src/security.js)
 *     — a verified request reuses req.user / req.clinic instead of
 *     re-querying. No router's mount lines changed.
 *   AGENT (a) gatherClinicFacts() ran 9 queries in Promise.all
 *     through a pool of max 1, so they SERIALISED into 9 sequential
 *     Vercel→Supabase round-trips, and getTimelyFiling() added a
 *     10th (two queries of its own, sequential). Now 5 queries: the
 *     aggregates are one SELECT with scalar subselects and timely
 *     filing is one query (LEFT JOIN on payer_filing_limits).
 *   AGENT (b) GET /agent/tasks was N+1: listTasks() ran loadSteps()
 *     once PER task plus a draft-existence lookup per Done appeal
 *     task (1 + 2N queries), and the Agent tab polls it every second
 *     while any task runs — with setInterval never awaiting the
 *     previous tick, slow polls piled up overlapping, each holding a
 *     pooler client. Now 3 queries max (one steps IN query + one
 *     draft IN query) and the poll skips a tick while one is in
 *     flight.
 *   AGENT (c) renderAgent() fired GET /agent/watch AND then
 *     wireAgentPanel() fired GET /agent/tasks — two invocations for
 *     one render. Now one GET /agent/panel returns watch + counts +
 *     tasks, and the panel consumes the preloaded tasks.
 *   APPEALS renderAppeals() fired GET /appeal-drafts + GET /denials
 *     in parallel — two invocations for two single-query reads. Now
 *     one GET /appeals returns both lists.
 *   DASHBOARD ran 6 sequential aggregate awaits + 4 sequential
 *     sections (11 queries). Now 1 aggregate query + 4 sections in
 *     Promise.all (6 queries total).
 *   STALE FIRST LOAD: no server-side payload cache exists anywhere
 *     (every Map in src/ is a per-request local), the SW is
 *     network-only for /api/* (test/pass13-3-sw.test.js), and every
 *     dashboard query is clinic-scoped — BUT /api/* responses
 *     carried NO Cache-Control header at all, so any intermediary
 *     was free to serve a stored copy. Now every /api/* response
 *     carries Cache-Control: no-store (server), fetch() sends
 *     cache: 'no-store' (client), vercel.json sends no-cache for the
 *     app code, and the dashboard/panel/appeals responses carry a
 *     generatedAt timestamp so a live re-test can date a response.
 *     The stale figures match NO seed state in this repo (the demo
 *     seed is $160 / 4 claims / 0 drafts / 1 denial / 32 units left)
 *     — a second clinic seeded below reproduces them EXACTLY
 *     ($14,200 / 24 claims / 8 drafts / 2 denials / 24 units left),
 *     which is what a wrong-clinic first render (or data that changed
 *     under the test) looks like. The tests prove clinic A's
 *     endpoints never return clinic B's figures, and that a platform
 *     owner's last-used clinic is now remembered across loads so the
 *     first render no longer defaults to the alphabetically first
 *     clinic.
 *
 * The pool cap stays at 1 (test asserts it): the Supabase session
 * pooler holds 15 connections shared by EVERY warm container, so
 * raising the cap would re-create the 13.2 saturation. The fix is
 * fewer queries per call, not more clients — the serialisation
 * measurement below shows why (5 serial round-trips ≈ 5x one
 * round-trip; the same 5 queries in parallel ≈ 1x).
 *
 * Timing assertions are structural (query counts), never absolute
 * ms — the harness DB is pg-mem, so local ms do not match live.
 * The one wall-clock measurement injects a fixed 40ms per-query
 * latency and compares serial vs parallel queueing of the SAME
 * queries, which is a property of the pool, not of pg-mem speed.
 *
 * Run with: node test/pass13-4-speed.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass13-4-speed';
process.env.NODE_ENV = 'test';
delete process.env.RESEND_API_KEY;

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const bcrypt = require('bcryptjs');
const { newDb } = require('pg-mem');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const root = path.join(__dirname, '..');
const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
const agentJs = fs.readFileSync(path.join(root, 'public', 'agent.js'), 'utf8');

async function main() {
  /* --- pool cap stays 1 (justified, not raised blindly) ------------- */
  const { poolConfig } = require('../src/db');
  check('pool max is still exactly 1 (15-slot Supabase session pooler shared by all warm containers)', poolConfig.max === 1);
  check('pool idle timeout is 5000ms', poolConfig.idleTimeoutMillis === 5000);
  check('pool connection timeout is short', poolConfig.connectionTimeoutMillis <= 5000);

  /* --- server + seeded clinics -------------------------------------- */
  const db = newDb();
  db.public.registerFunction({
    name: 'char_length', args: ['text'], returns: 'int',
    implementation: (s) => (s === null || s === undefined ? null : [...s].length),
  });
  db.public.registerFunction({
    name: 'length', args: ['text'], returns: 'int',
    implementation: (s) => (s === null || s === undefined ? null : [...s].length),
  });
  const { Pool } = db.adapters.createPg();
  const memPool = new Pool();
  // Counting wrapper: every query the app runs goes through here, so
  // each endpoint's DB cost is measured exactly.
  let queryCount = 0;
  const queryLog = [];
  const countingPool = {
    query: async (text, params) => {
      queryCount += 1;
      queryLog.push(String(text).replace(/\s+/g, ' ').slice(0, 90));
      return memPool.query(text, params);
    },
  };
  require('../src/db').setPool(countingPool);
  await require('../src/migrate').migrate();
  const app = require('../src/index');
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const realFetch = global.fetch;
  const q = async (sql, params) => (await memPool.query(sql, params)).rows;
  const countQueries = async (fn) => { queryCount = 0; queryLog.length = 0; const out = await fn(); return { out, n: queryCount, log: [...queryLog] }; };
  try {
    let r = await realFetch(base + '/api/auth/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' }),
    });
    check('bootstrap owner created', r.status === 201);
    r = await realFetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'owner@zenvydigitals.online', password: 'password123' }),
    });
    check('bootstrap owner login works', r.status === 200);
    const ownerCookie = r.headers.get('set-cookie').split(';')[0];

    // --- clinic A (the clinic under test) — same seed as 13.3 -------
    r = await realFetch(base + '/api/clinics', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
      body: JSON.stringify({ name: 'Speed Clinic', city: 'Columbus', state: 'OH' }),
    });
    check('clinic A created', r.status === 201);
    const clinicId = (await r.json()).clinic.id;
    await memPool.query("UPDATE clinics SET subscription_status = 'active', baa_signed = TRUE WHERE id = $1", [clinicId]);
    const hash = await bcrypt.hash('password123', 10);
    await memPool.query(
      "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic Owner', 'clinic-owner@example.com', $2, 'owner', TRUE)",
      [clinicId, hash]
    );
    r = await realFetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'clinic-owner@example.com', password: 'password123' }),
    });
    check('clinic A owner login works', r.status === 200);
    const clinicCookie = r.headers.get('set-cookie').split(';')[0];

    const iso = (d) => d.toISOString().slice(0, 10);
    const inDays = (n) => new Date(Date.now() + n * 86400000);
    const dos = iso(inDays(-10));
    const patient = (await q(
      "INSERT INTO patients (clinic_id, initials, payer, member_id, status) VALUES ($1, 'L.M.', 'Aetna', 'M1', 'active') RETURNING *",
      [clinicId]
    ))[0];
    const auth = (await q(
      "INSERT INTO authorizations (clinic_id, patient_id, auth_number, payer, total_units, units_used, start_date, end_date, status) VALUES ($1, $2, 'AUTH-1', 'Aetna', 40, 8, $3, $4, 'active') RETURNING *",
      [clinicId, patient.id, iso(inDays(-30)), iso(inDays(10))]
    ))[0];
    const paidClaim = (await q(
      "INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status) VALUES ($1, $2, $3, $4, '97153', 4, 240, 240, 'paid') RETURNING *",
      [clinicId, patient.id, auth.id, dos]
    ))[0];
    const openClaim = (await q(
      "INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status) VALUES ($1, $2, $3, $4, '97153', 4, 500, 0, 'submitted') RETURNING *",
      [clinicId, patient.id, auth.id, dos]
    ))[0];
    const denial = (await q(
      "INSERT INTO denials (clinic_id, claim_id, patient_id, denial_code, reason, status, appeal_deadline) VALUES ($1, $2, $3, 'CO-97', 'Bundled', 'open', $4) RETURNING *",
      [clinicId, openClaim.id, patient.id, iso(inDays(5))]
    ))[0];
    await q(
      "INSERT INTO providers (clinic_id, name, role, expiry_date) VALUES ($1, 'Jane Doe', 'BCBA', $2), ($1, 'John Old', 'RBT', $3)",
      [clinicId, iso(inDays(10)), iso(inDays(-5))]
    );
    await q(
      "INSERT INTO audit_log (actor_name, actor_role, clinic_id, entity, entity_id, action, detail) VALUES ('Clinic Owner', 'owner', $1, 'claim', $2, 'create', '{}')",
      [clinicId, paidClaim.id]
    );
    // Aetna timely-filing limit 90 days (configured, not the default).
    await q(
      "INSERT INTO payer_filing_limits (clinic_id, payer, limit_days) VALUES ($1, 'Aetna', 90)",
      [clinicId]
    );
    // One real appeal draft (via the API, so the draft is genuine).
    r = await realFetch(base + `/api/clinics/${clinicId}/denials/${denial.id}/appeal-draft`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: clinicCookie },
    });
    check('clinic A appeal draft created via API', r.status === 201);
    const draftId = (await r.json()).draft.id;

    // Three Done tasks with steps (seeded directly — the list endpoint
    // is what is under test, not the task runner). One is a Done
    // appeal-letter task pointing at the real draft, so the
    // draft-existence check has something to find.
    const mkTask = async (kind, title, result) => (await q(
      "INSERT INTO agent_tasks (clinic_id, kind, title, input, status, result) VALUES ($1, $2, $3, '{}', 'done', $4) RETURNING *",
      [clinicId, kind, title, result === null ? null : JSON.stringify(result)]
    ))[0];
    const t1 = await mkTask('appeal-letter', 'Appeal denial', { data: { draftId } });
    const t2 = await mkTask('weekly-report', 'Prepare weekly report', null);
    const t3 = await mkTask('scrub-claims', 'Scrub claims', null);
    for (const [task, names] of [
      [t1, ['Find the denial', 'Draft the appeal letter', 'Prepare the completion report']],
      [t2, ['Gather the week’s numbers', 'Prepare the completion report']],
      [t3, ['Find draft and ready claims', 'Scrub each claim', 'Prepare the completion report']],
    ]) {
      for (const name of names) {
        await q("INSERT INTO agent_task_steps (task_id, name, status) VALUES ($1, $2, 'done')", [task.id, name]);
      }
    }

    // --- clinic B: reproduces the stale-live figures EXACTLY ---------
    // Open AR $14,200, 24 claims, 8 drafts, 2 open denials (of 8),
    // AUTH-OTHER-9 with 24 units left (40 total, 16 used). If clinic
    // A's endpoints ever returned these, that would be the cross-clinic
    // leak the stale first load looked like.
    r = await realFetch(base + '/api/clinics', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
      body: JSON.stringify({ name: 'Other Clinic', city: 'Austin', state: 'TX' }),
    });
    check('clinic B created', r.status === 201);
    const clinicB = (await r.json()).clinic.id;
    await memPool.query("UPDATE clinics SET subscription_status = 'active', baa_signed = TRUE WHERE id = $1", [clinicB]);
    const patientB = (await q(
      "INSERT INTO patients (clinic_id, initials, payer, member_id, status) VALUES ($1, 'Z.Z.', 'BCBS', 'M9', 'active') RETURNING *",
      [clinicB]
    ))[0];
    await q(
      "INSERT INTO authorizations (clinic_id, patient_id, auth_number, payer, total_units, units_used, start_date, end_date, status) VALUES ($1, $2, 'AUTH-OTHER-9', 'BCBS', 40, 16, $3, $4, 'active')",
      [clinicB, patientB.id, iso(inDays(-30)), iso(inDays(9))]
    );
    // 1 submitted claim ($14,200 open AR) + 15 drafts + 8 denied ($0).
    const bigClaim = (await q(
      "INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status) VALUES ($1, $2, $3, '97153', 4, 14200, 0, 'submitted') RETURNING *",
      [clinicB, patientB.id, dos]
    ))[0];
    for (let i = 0; i < 15; i += 1) {
      await q(
        "INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status) VALUES ($1, $2, $3, '97153', 4, 100, 0, 'draft')",
        [clinicB, patientB.id, dos]
      );
    }
    for (let i = 0; i < 8; i += 1) {
      const dc = (await q(
        "INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status) VALUES ($1, $2, $3, '97153', 4, 0, 0, 'denied') RETURNING *",
        [clinicB, patientB.id, dos]
      ))[0];
      const dd = (await q(
        "INSERT INTO denials (clinic_id, claim_id, patient_id, denial_code, reason, status, appeal_deadline) VALUES ($1, $2, $3, 'CO-16', 'Missing info', $4, $5) RETURNING *",
        [clinicB, dc.id, patientB.id, i < 2 ? 'open' : 'appealed', iso(inDays(5))]
      ))[0];
      await q(
        "INSERT INTO appeal_drafts (denial_id, claim_id, payer, template, draft_text, status) VALUES ($1, $2, 'BCBS', 'generic', 'draft text', 'draft')",
        [dd.id, dc.id]
      );
    }
    check('clinic B seed mirrors the stale-live figures (24 claims, 8 drafts, 2 open denials)',
      Number((await q('SELECT count(*)::int AS n FROM claims WHERE clinic_id = $1', [clinicB]))[0].n) === 24
      && Number((await q('SELECT count(*)::int AS n FROM appeal_drafts ad JOIN claims c ON c.id = ad.claim_id WHERE c.clinic_id = $1', [clinicB]))[0].n) === 8
      && Number((await q("SELECT count(*)::int AS n FROM denials WHERE clinic_id = $1 AND status = 'open'", [clinicB]))[0].n) === 2);

    const get = async (p, cookie = clinicCookie) => {
      const res = await realFetch(base + p, { headers: { Cookie: cookie } });
      const body = await res.json().catch(() => ({}));
      return { status: res.status, body, headers: res.headers };
    };

    /* --- QUERY COUNTS (the structural proof — local ms mean nothing) -
     * Per-request overhead is 3 (requireAuth user lookup +
     * checkTokenVersion token lookup + loadClinic), then the handler.
     * Pre-fix costs in brackets. */

    /* gatherClinicFacts directly: exactly 5 queries (was 10). */
    const { gatherClinicFacts } = require('../src/agent');
    {
      const { out: facts, n } = await countQueries(() => gatherClinicFacts(clinicId));
      check('gatherClinicFacts runs exactly 5 DB queries (was 10: 9 Promise.all + timely 2nd query)', n === 5);
      check('gatherClinicFacts still returns the same figures (open AR 500, 1 open denial, recovered 240)',
        facts.openAr === 500 && facts.openArClaims === 1 && facts.openDenials === 1 && facts.recoveredThisMonth === 240);
      check('gatherClinicFacts still returns the auth with 32 units left (40 total, 8 used)',
        facts.auths.length === 1 && facts.auths[0].authNumber === 'AUTH-1' && facts.auths[0].unitsRemaining === 32);
      check('gatherClinicFacts timely filing uses the configured 90-day Aetna limit (not the 365 default)',
        facts.timelyFiling.items.length >= 1
        && facts.timelyFiling.items.every((i) => i.limit_days === 90 && i.limit_source === 'configured'));
      console.log(`  [count] gatherClinicFacts: ${n} queries`);
    }

    /* getTimelyFiling directly: exactly 1 query (was 2). */
    {
      const { getTimelyFiling } = require('../src/timely-filing');
      const { out: items, n } = await countQueries(() => getTimelyFiling(require('../src/db').query, clinicId));
      check('getTimelyFiling runs exactly 1 DB query (was 2: claims, then limits)', n === 1);
      check('getTimelyFiling still applies the configured limit to the submitted claim',
        items.length === 1 && items[0].limit_days === 90 && items[0].limit_source === 'configured');
    }

    /* GET /agent/watch: 3 + 5 gather + 1 audit = 9 (was 29: 23
     * middleware fall-through queries + 10 gather + 1 audit). */
    {
      const { out: res, n, log } = await countQueries(() => get(`/api/clinics/${clinicId}/agent/watch`));
      check('GET /agent/watch returns 200', res.status === 200);
      check('GET /agent/watch runs 9 DB queries (was 29)', n === 9);
      check('middleware runs once per request, not once per router (1 user lookup, 1 token lookup, 1 clinic lookup)',
        log.filter((s) => s.startsWith('SELECT id, clinic_id, name, email, role, token_version FROM users')).length === 1
        && log.filter((s) => s.startsWith('SELECT token_version FROM users')).length === 1
        && log.filter((s) => s.startsWith('SELECT * FROM clinics WHERE id')).length === 1);
      check('watch still lists the CO-97 denial', res.body.watch.some((w) => w.denialId === denial.id));
      console.log(`  [count] GET /agent/watch: ${n} queries`);
    }

    /* GET /agent/tasks: 3 + 1 list + 1 steps + 1 draft-check = 6,
     * however many tasks exist (was 3 + 1 + N steps + N draft checks). */
    {
      const { out: res, n } = await countQueries(() => get(`/api/clinics/${clinicId}/agent/tasks`));
      check('GET /agent/tasks returns 200', res.status === 200);
      check('GET /agent/tasks runs 6 DB queries for 3 tasks (was 28: 23 middleware + 1 list + 3 steps + 1 draft)', n === 6);
      check('task list still carries every task with all its steps (no N+1 loss)',
        res.body.tasks.length === 3
        && res.body.tasks.find((t) => t.id === t1.id).stepsTotal === 3
        && res.body.tasks.find((t) => t.id === t2.id).stepsTotal === 2
        && res.body.tasks.find((t) => t.id === t3.id).stepsTotal === 3);
      check('Done appeal task is NOT flagged draftMissing (its draft exists)',
        res.body.tasks.find((t) => t.id === t1.id).draftMissing !== true);
      console.log(`  [count] GET /agent/tasks (3 tasks): ${n} queries`);
    }

    /* GET /agent/panel: 3 + 5 gather + 3 tasks + 1 audit + 1 kill-switch
       read (Pass 23: widget_enabled rides with the panel so the Agent
       tab needs no second call) = 13, ONE call. */
    {
      const { out: res, n } = await countQueries(() => get(`/api/clinics/${clinicId}/agent/panel`));
      check('GET /agent/panel returns 200', res.status === 200);
      check('GET /agent/panel runs 13 DB queries (was 57 across two calls: watch 29 + tasks 28)',
        n === 13);
      check('panel carries watch + counts + tasks in one response',
        Array.isArray(res.body.watch) && res.body.watch.length >= 1
        && res.body.counts.openDenials === 1 && res.body.counts.openAr === 500
        && Array.isArray(res.body.tasks) && res.body.tasks.length === 3);
      check('panel carries a generatedAt timestamp', typeof res.body.generatedAt === 'string' && !Number.isNaN(Date.parse(res.body.generatedAt)));
      console.log(`  [count] GET /agent/panel: ${n} queries`);
    }

    /* GET /appeals: 3 + 2 = 5, ONE call (was 3 + 3 across two calls). */
    {
      const { out: res, n } = await countQueries(() => get(`/api/clinics/${clinicId}/appeals`));
      check('GET /appeals returns 200', res.status === 200);
      check('GET /appeals runs 5 DB queries (was 30 across two calls: drafts 21 + denials 9)', n === 5);
      check('combined appeals agrees with the old endpoints (1 draft, 1 denial, CO-97)',
        res.body.drafts.length === 1 && res.body.drafts[0].id === draftId
        && res.body.denials.length === 1 && res.body.denials[0].denial_code === 'CO-97');
      check('combined appeals carries a generatedAt timestamp', typeof res.body.generatedAt === 'string' && !Number.isNaN(Date.parse(res.body.generatedAt)));
      const oldDrafts = await get(`/api/clinics/${clinicId}/appeal-drafts`);
      const oldDenials = await get(`/api/clinics/${clinicId}/denials`);
      check('old /appeal-drafts still returns 200 and agrees', oldDrafts.status === 200 && oldDrafts.body.drafts.length === res.body.drafts.length);
      check('old /denials still returns 200 and agrees', oldDenials.status === 200 && oldDenials.body.denials.length === res.body.denials.length);
      console.log(`  [count] GET /appeals: ${n} queries`);
    }

    /* GET /dashboard: 3 + 1 aggregate + 4 alerts + 1 creds + 1 revenue
     * + 1 activity + 1 aging (Pass 15 AR buckets) = 12 (was 10 before
     * the Pass 20 auth-usage alerts added 2: the auth list + one
     * batched usage query for the whole clinic — never one per auth;
     * was 14 before the Pass 13.4 batching; was 9 before Pass 15
     * aging, whose section reuses the AR screen's OPEN_AR_SQL so the
     * chart and the AR screen always agree). */
    {
      const { out: res, n } = await countQueries(() => get(`/api/clinics/${clinicId}/dashboard`));
      check('GET /dashboard returns 200', res.status === 200);
      check('GET /dashboard runs 12 DB queries (was 10 before Pass 20 auth-usage alerts, was 14, was 9 before Pass 15 aging)', n === 12);
      const d = res.body.dashboard;
      check('dashboard values unchanged (open AR 500, recovered 240, 1 denial, 1 expiring auth)',
        d.openAr === 500 && d.recoveredThisMonth === 240 && d.openDenials === 1 && d.authsExpiring30d === 1);
      check('dashboard alerts name AUTH-1 with 32 units left',
        res.body.alerts.authExpiries.length === 1
        && res.body.alerts.authExpiries[0].auth_number === 'AUTH-1'
        && res.body.alerts.authExpiries[0].units_remaining === 32);
      check('dashboard carries a generatedAt timestamp within the last minute',
        typeof res.body.generatedAt === 'string'
        && Date.now() - Date.parse(res.body.generatedAt) < 60000);
      console.log(`  [count] GET /dashboard: ${n} queries`);
    }

    /* --- CLINIC SCOPING: clinic A never sees clinic B's figures ----- */
    {
      const bDash = await get(`/api/clinics/${clinicB}/dashboard`, ownerCookie);
      check('clinic B dashboard really holds the stale-live figures (open AR 14200, 24 claims, 2 denials)',
        bDash.status === 200 && bDash.body.dashboard.openAr === 14200
        && bDash.body.dashboard.totalClaims === 24 && bDash.body.dashboard.openDenials === 2);
      const aDash = await get(`/api/clinics/${clinicId}/dashboard`);
      check('clinic A dashboard does NOT contain clinic B figures (open AR 500, not 14200; 2 claims, not 24)',
        aDash.body.dashboard.openAr === 500 && aDash.body.dashboard.totalClaims === 2
        && !JSON.stringify(aDash.body).includes('AUTH-OTHER-9')
        && !JSON.stringify(aDash.body).includes('14200'));
      const aAppeals = await get(`/api/clinics/${clinicId}/appeals`);
      check('clinic A appeals contain no clinic B rows (no CO-16, no B drafts)',
        !JSON.stringify(aAppeals.body).includes('CO-16') && aAppeals.body.drafts.length === 1);
      const aWatch = await get(`/api/clinics/${clinicId}/agent/watch`);
      check('clinic A agent watch contains no clinic B rows',
        !JSON.stringify(aWatch.body).includes('AUTH-OTHER-9')
        && !JSON.stringify(aWatch.body).includes('Z.Z.'));
    }

    /* --- NO-STORE: no API response may be cached anywhere ------------ */
    for (const p of [
      `/api/clinics/${clinicId}/dashboard`,
      `/api/clinics/${clinicId}/appeals`,
      `/api/clinics/${clinicId}/agent/watch`,
      `/api/clinics/${clinicId}/agent/panel`,
      `/api/clinics/${clinicId}/denials`,
    ]) {
      const res = await realFetch(base + p, { headers: { Cookie: clinicCookie } });
      await res.text().catch(() => {});
      check(`GET ${p.split('/').slice(3).join('/')} sends Cache-Control: no-store`,
        res.headers.get('cache-control') === 'no-store');
    }

    /* --- SERIALISATION: pool max 1 vs pool max 5 (same 5 queries) ----
     * The harness DB is pg-mem, so absolute ms prove nothing about
     * live — but the QUEUEING does: a 40ms fixed latency is injected
     * per query, once with the queries forced through a single slot
     * (what pool max 1 does live) and once with all 5 running
     * together (what pool max 5 would allow). Same code, same
     * queries, only the queueing differs. If the gather were still
     * 10 queries, the serial wall would be ~400ms; at 5 it is ~200ms.
     * The cap stays at 1 anyway (15-slot pooler shared by all warm
     * containers) — this measurement exists to show the cost the
     * query-count cut is paying down, not to argue for raising it. */
    {
      const { gatherClinicFacts } = require('../src/agent');
      const delayedPool = (delayMs, serialize) => {
        let chain = Promise.resolve();
        return {
          query: (...args) => {
            const run = () => new Promise((res) => setTimeout(res, delayMs)).then(() => memPool.query(...args));
            if (!serialize) return run();
            const p = chain.then(run);
            chain = p.catch(() => {});
            return p;
          },
        };
      };
      require('../src/db').setPool(delayedPool(40, true));
      const tSerial = Date.now();
      await gatherClinicFacts(clinicId);
      const serialMs = Date.now() - tSerial;
      require('../src/db').setPool(delayedPool(40, false));
      const tPar = Date.now();
      await gatherClinicFacts(clinicId);
      const parallelMs = Date.now() - tPar;
      require('../src/db').setPool(countingPool);
      console.log(`  [timing LOCAL] gatherClinicFacts with 40ms injected per-query latency: serial (pool max 1) ${serialMs}ms vs parallel (pool max 5) ${parallelMs}ms (harness only — not live proof)`);
      check('serial gather (pool max 1) costs ~5 round-trips (5 x 40ms = 200ms)', serialMs >= 150);
      check('parallel gather (pool max 5) costs ~1 round-trip', parallelMs < 120);
      check('serial wall is more than 2x the parallel wall (queueing dominates)', serialMs > 2 * parallelMs);
    }

    /* --- SOURCE CHECKS (prevention that lives outside the DB) ------- */
    check('client fetch() sends cache: no-store on every API call',
      /cache: 'no-store'/.test(appJs));
    check('showApp remembers the last-used clinic (no more clinics[0] default for the platform owner)',
      appJs.includes("localStorage.getItem('zenvy-clinic-id')")
      && appJs.includes("localStorage.setItem('zenvy-clinic-id'"));
    check('remembered clinic id is validated against the clinics list before use',
      /storedClinic[\s\S]{0,400}clinics\.find\(\(c\) => c\.id === storedClinicId\)/.test(appJs)
      || /clinics\.find\(\(c\) => c\.id === storedClinicId\)/.test(appJs));
    check('Agent tab no longer calls /agent/watch on render (panel replaces it)',
      !/async function renderAgent\(\)[\s\S]{0,800}get\(`\/api\/clinics\/\$\{cid\(\)\}\/agent\/watch`/.test(agentJs));
    check('Agent tab calls the combined /agent/panel endpoint on render',
      /async function renderAgent\(\)[\s\S]{0,800}get\(`\/api\/clinics\/\$\{cid\(\)\}\/agent\/panel`/.test(agentJs));
    check('task poll skips a tick while a fetch is in flight (overlap guard)',
      agentJs.includes('agentTasksLoading') && /if \(agentTasksLoading\) return/.test(agentJs));
    check('task list consumes the panel-preloaded tasks instead of re-fetching',
      agentJs.includes('agentPanelTasks') && /if \(agentPanelTasks !== null\)/.test(agentJs));
    check('renderAppeals calls the combined /appeals endpoint (not drafts + denials)',
      /async function renderAppeals\(\)[\s\S]{0,800}get\(`\/api\/clinics\/\$\{cid\(\)\}\/appeals`/.test(appJs)
      && !/async function renderAppeals\(\)[\s\S]{0,800}get\(`\/api\/clinics\/\$\{cid\(\)\}\/appeal-drafts`/.test(appJs));
    {
      const vercel = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
      const noCacheSources = (vercel.headers || [])
        .filter((h) => (h.headers || []).some((x) => x.key === 'Cache-Control' && x.value === 'no-cache'))
        .map((h) => h.source);
      for (const src of ['/', '/index.html', '/app.js', '/agent.js', '/pwa.js', '/sw.js', '/style.css', '/screens/(.*)']) {
        check(`vercel.json sends Cache-Control: no-cache for ${src}`, noCacheSources.includes(src));
      }
      check('vercel.json still rewrites /api/* to the function (untouched)', (vercel.rewrites || []).some((rw) => rw.source === '/api/:path*' && rw.destination === '/api/index'));
    }

    /* --- vm: tab renders make ONE call each, with cache: no-store --- */
    await vmRenderTests({ base, clinicCookie, clinicId, denial });
    console.log(`\nPASS13-4-SPEED: ${passed} checks passed`);
  } finally {
    server.close();
  }
}

module.exports = { main };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });

/* ------------------------------------------------------------------ */
/* vm render harness — counts the fetch calls each tab render makes.   */
/* Loads public/app.js + public/agent.js concatenated (the same two    */
/* script tags the real page loads, sharing one scope) and drives the  */
/* real render functions against the real server through a counting    */
/* fetch stub that also records the cache mode of every call.          */
/* ------------------------------------------------------------------ */

function makeEl() {
  const children = [];
  const classes = new Set();
  return {
    children, innerHTML: '', textContent: '', value: '', style: {}, dataset: {},
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, f) => {
        if (f === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); }
        else if (f) classes.add(c); else classes.delete(c);
      },
      contains: (c) => classes.has(c),
    },
    addEventListener() {}, removeEventListener() {},
    appendChild(c) { children.push(c); return c; },
    querySelector: () => null, querySelectorAll: () => [],
    setAttribute() {}, getAttribute: () => null, closest: () => null, matches: () => false,
    focus() {}, click() {}, scrollIntoView() {}, after() {}, before() {}, remove() {},
    scrollTop: 0, scrollHeight: 0, clientWidth: 0, scrollWidth: 0,
    disabled: false, checked: false, files: [],
  };
}

async function vmRenderTests({ base, clinicCookie, clinicId, denial }) {
  const els = {};
  const elFor = (id) => { if (!els[id]) els[id] = makeEl(); return els[id]; };
  const documentStub = {
    getElementById: (id) => elFor(id),
    querySelector: (sel) => {
      if (typeof sel === 'string' && (sel.startsWith('#') || sel.startsWith('.'))) return elFor(sel);
      return null;
    },
    querySelectorAll: () => [],
    addEventListener() {},
    createElement: () => makeEl(),
    documentElement: { dataset: {}, style: { setProperty() {} } },
    body: makeEl(),
  };
  let calls = [];
  const realFetch = global.fetch;
  const fetchStub = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, cache: opts.cache || null });
    const res = await realFetch(base + u, {
      method: opts.method || 'GET',
      headers: { 'Content-Type': 'application/json', Cookie: clinicCookie },
      body: opts.body,
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, json: async () => data };
  };
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: fetchStub,
    document: documentStub,
    location: { search: '', pathname: '/', href: base + '/' },
    history: { replaceState() {}, pushState() {} },
    addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
    navigator: {},
    localStorage: { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    FileReader: class { readAsDataURL() {} readAsText() {} },
    Image: class { constructor() { this.onload = null; } set src(v) { if (this.onload) this.onload(); } },
    confirm: () => true, alert: () => {},
    performance: { now: () => Date.now() },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    appJs + '\n' + agentJs + '\n;globalThis.__test4 = { state, TAB_RENDER, renderAgent };',
    sandbox, { filename: 'pass13-4-vm-bundle.js' }
  );
  check('vm: app.js + agent.js load without throwing', true);
  // app.js calls boot() at load: /me -> showApp -> /clinics +
  // /branding -> renderTab -> dashboard. Let that settle before
  // counting calls, or boot traffic pollutes the counts.
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  {
    let stableFor = 0;
    let lastLen = -1;
    for (let i = 0; i < 50 && stableFor < 200; i += 1) {
      await sleep(100);
      if (calls.length === lastLen) stableFor += 100; else { stableFor = 0; lastLen = calls.length; }
    }
  }
  calls = [];
  const T = sandbox.__test4;
  const clinicObj = { id: clinicId, name: 'Speed Clinic', city: 'Columbus', state: 'OH', baa_signed: true, subscription_status: 'active', is_demo: false };
  T.state.user = { id: 999, name: 'Clinic Owner', email: 'clinic-owner@example.com', role: 'owner', clinic_id: clinicId };
  T.state.clinicId = clinicId;
  T.state.clinics = [clinicObj];
  T.state.branding = null;

  // --- appeals: exactly 1 API call, cache: no-store ------------------
  T.state.tab = 'appeals'; T.state.cache = {};
  calls = [];
  let html = await T.TAB_RENDER.appeals();
  check('vm: renderAppeals makes exactly 1 API call (was 5, then 2)', calls.length === 1);
  check('vm: that 1 call is the combined /appeals endpoint',
    calls.length === 1 && calls[0].url.endsWith(`/api/clinics/${clinicId}/appeals`));
  check('vm: renderAppeals sends cache: no-store (never a stored copy)',
    calls.length === 1 && calls[0].cache === 'no-store');
  check('vm: appeals render still lists the seeded denial + draft', html.includes('CO-97'));

  // --- agent: exactly 1 API call for the whole first render ---------
  // renderAgent fires /agent/panel; wireAgentPanel (setTimeout 0)
  // must consume the preloaded tasks, NOT fire /agent/tasks, and
  // must NOT fire /agent/watch either. Let the wiring settle, then
  // count — the total must still be 1.
  T.state.tab = 'agent'; T.state.cache = {};
  calls = [];
  html = await T.renderAgent();
  check('vm: renderAgent makes exactly 1 API call (was 2: watch + tasks)', calls.length === 1);
  check('vm: that 1 call is the combined /agent/panel endpoint',
    calls.length === 1 && calls[0].url.endsWith(`/api/clinics/${clinicId}/agent/panel`));
  check('vm: renderAgent sends cache: no-store',
    calls.length === 1 && calls[0].cache === 'no-store');
  check('vm: agent render shows the watch item + counts from the panel',
    typeof html === 'string' && html.includes('CO-97') && html.includes('$500.00'));
  await sleep(300);
  check('vm: after the panel wires up, still exactly 1 call (preloaded tasks consumed, no /agent/tasks or /agent/watch re-fetch)',
    calls.length === 1);
  check('vm: no call to /agent/watch or /agent/tasks happened at all',
    calls.every((c) => !c.url.includes('/agent/watch') && !c.url.includes('/agent/tasks')));
}
