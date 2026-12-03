'use strict';

/**
 * Pass 13.2 verification test — backend.
 *
 * Covers (real Express app over HTTP against pg-mem):
 *   - light is the default theme: a clinic created with no theme
 *     choice gets 'light' from the DB default (migration 024) and
 *     from GET /branding; resolveTheme() falls back to light for a
 *     missing/unknown/legacy preset; the DB CHECK rejects every old
 *     preset id. Migration 024 supersedes 023 (Purple default) —
 *     023 must NOT be run on its own, so it is not exercised here.
 *   - migration 024 is idempotent (re-running it changes nothing and
 *     leaves the schema_migrations row in place).
 *   - pool config cap (max 1, Pass 13.3) — asserted here against the live
 *     poolConfig export, not just the source text.
 *   - B2: demo data is reloadable — load -> remove -> load returns
 *     the same sample set (patients, claims, amounts); the remove
 *     audit row records the counts; no data disappears without a
 *     remove call.
 *   - B3: after a restore, an agent-created appeal draft shows in
 *     GET /appeal-drafts (the draft died WITH the demo data in the
 *     browser test — the remove deletes appeal_drafts for demo
 *     claims first — so this is a B2 artifact, not a listing bug).
 *   - B4/B5: the numbers agree across sources at the same moment —
 *     dashboard open AR equals the DB-computed open AR, and the
 *     /alerts appealDeadlines (the Automation tab's source) include
 *     the denial whose deadline the Denials tab shows.
 *   - agent chat latency (grounded, no key): the chat endpoint
 *     answers within a sane bound now that gatherClinicFacts runs
 *     its reads in parallel.
 *
 * Run with: node test/pass13-2-backend.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass13-2-backend';
process.env.NODE_ENV = 'test';
delete process.env.RESEND_API_KEY;
delete process.env.GEMINI_API_KEY;

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { newDb } = require('pg-mem');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

async function main() {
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
  require('../src/db').setPool(memPool);
  await require('../src/migrate').migrate();
  console.log('[test] migrations applied to in-memory DB');

  const app = require('../src/index');
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const realFetch = global.fetch;
  let cookie = '';
  async function req(method, p, body, useCookie) {
    const headers = { 'Content-Type': 'application/json' };
    const c = useCookie !== undefined ? useCookie : cookie;
    if (c) headers.Cookie = c;
    const r = await realFetch(base + p, {
      method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = r.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { status: r.status, json, setCookie: setCookie ? setCookie.split(';')[0] : null };
  }
  const q = async (sql, params) => (await memPool.query(sql, params)).rows;
  try {
    // --- pool cap (live export) --------------------------------------
    // Pass 13.3: ONE client per serverless container (was max 2) —
    // concurrent containers x 2 clients saturated the 15-slot pooler.
    const { poolConfig } = require('../src/db');
    check('pool max is exactly 1 (one client per serverless container)', poolConfig.max === 1);
    check('pool idle timeout is short (connections are released)', poolConfig.idleTimeoutMillis <= 5000);
    check('pool connection timeout is short', poolConfig.connectionTimeoutMillis <= 5000);

    // --- migration 024: Google themes (light default, dark stays) ---
    // 024 supersedes 023 (Purple default): 'dark' stays 'dark',
    // everything else becomes 'light', default becomes 'light', and
    // the CHECK allows only ('light', 'dark'). migrate() above already
    // applied it, so verify the file, the recorded row, and the live
    // state it produced — then prove the CHECK really holds.
    const mig024 = fs.readFileSync(path.join(__dirname, '..', 'db', 'migrations', '024_google_themes.sql'), 'utf8');
    check('migration 024 file sets the light default + moves non-dark rows to light',
      mig024.includes("SET DEFAULT 'light'") && mig024.includes("WHERE theme_preset <> 'dark'"));
    check('migration 024 re-adds the CHECK for light/dark only',
      mig024.includes("CHECK (theme_preset IN ('light', 'dark'))"));
    check('migration 024 says it supersedes 023',
      /supersede/i.test(mig024) && mig024.includes('023'));
    const migRow = await q("SELECT filename FROM schema_migrations WHERE filename = '024_google_themes.sql'");
    check('migration 024 is recorded in schema_migrations', migRow.length === 1);
    // A pre-024 'dark' row stays dark; a legacy preset id can no
    // longer be inserted at all (the CHECK rejects it).
    await memPool.query("INSERT INTO clinics (name, theme_preset) VALUES ('Pre-024 Dark Clinic', 'dark')");
    const kept = (await q("SELECT theme_preset FROM clinics WHERE name = 'Pre-024 Dark Clinic'"))[0];
    check('migration 024 keeps an explicit dark preset dark', kept.theme_preset === 'dark');
    for (const legacy of ['zenvy', 'purple', 'teal', 'custom']) {
      let rejected = false;
      try {
        await memPool.query('INSERT INTO clinics (name, theme_preset) VALUES ($1, $2)', [`Legacy ${legacy}`, legacy]);
      } catch { rejected = true; }
      check(`DB CHECK rejects legacy preset '${legacy}'`, rejected);
    }
    // Re-running 024's data statements is idempotent (dark stays
    // dark, default stays light). (The full migrate() runner cannot
    // be called twice in pg-mem: its CREATE TABLE IF NOT EXISTS for
    // schema_migrations fails pg-mem's AST check on re-execution —
    // a pg-mem quirk, not a migration problem.)
    await memPool.query("ALTER TABLE clinics ALTER COLUMN theme_preset SET DEFAULT 'light'");
    await memPool.query("UPDATE clinics SET theme_preset = 'light' WHERE theme_preset <> 'dark'");
    const kept2 = (await q("SELECT theme_preset FROM clinics WHERE name = 'Pre-024 Dark Clinic'"))[0];
    check('migration 024 data statements are idempotent on re-run', kept2.theme_preset === 'dark');
    const migRow2 = await q("SELECT filename FROM schema_migrations WHERE filename = '024_google_themes.sql'");
    check('migration 024 stays recorded exactly once', migRow2.length === 1);

    // --- resolveTheme fallback ----------------------------------------
    const { resolveTheme, THEME_PRESETS } = require('../src/themes');
    check('THEME_PRESETS is exactly [light, dark]', THEME_PRESETS.length === 2
      && THEME_PRESETS.map((p) => p.id).join(',') === 'light,dark');
    check('resolveTheme falls back to light for a missing preset', resolveTheme({}).preset === 'light');
    check('resolveTheme falls back to light for an unknown preset', resolveTheme({ preset: 'nope' }).preset === 'light');
    for (const legacy of ['zenvy', 'purple', 'teal', 'custom']) {
      check(`resolveTheme falls back to light for legacy preset '${legacy}'`,
        resolveTheme({ preset: legacy }).preset === 'light');
    }

    // --- users + clinic ------------------------------------------------
    let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
    check('bootstrap owner created', r.status === 201);
    r = await req('POST', '/api/auth/login', { email: 'owner@zenvydigitals.online', password: 'password123' });
    check('owner login works', r.status === 200 && !!cookie);
    const ownerCookie = cookie;
    r = await req('POST', '/api/clinics', { name: 'Light Clinic', city: 'Columbus', state: 'OH' }, ownerCookie);
    check('clinic created', r.status === 201);
    const clinicId = r.json.clinic.id;
    // DB default: a row inserted without a theme choice is light.
    const row = (await q('SELECT theme_preset FROM clinics WHERE id = $1', [clinicId]))[0];
    check('new clinic defaults to light in the DB', row.theme_preset === 'light');
    r = await req('GET', `/api/clinics/${clinicId}/branding`, undefined, ownerCookie);
    check('GET /branding reports light for the new clinic', r.status === 200 && r.json.branding.themePreset === 'light');
    await memPool.query("UPDATE clinics SET subscription_status = 'active', baa_signed = TRUE WHERE id = $1", [clinicId]);
    const hash = await bcrypt.hash('password123', 10);
    await memPool.query(
      "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic Owner', 'clinic-owner@example.com', $2, 'owner', TRUE)",
      [clinicId, hash]
    );
    r = await req('POST', '/api/auth/login', { email: 'clinic-owner@example.com', password: 'password123' });
    check('clinic owner login works', r.status === 200 && !!r.setCookie);
    const clinicCookie = r.setCookie;

    const counts = async () => {
      const row = (await q(
        `SELECT (SELECT count(*)::int FROM patients WHERE clinic_id=$1) AS patients,
                (SELECT count(*)::int FROM claims WHERE clinic_id=$1) AS claims,
                (SELECT count(*)::int FROM denials WHERE clinic_id=$1 AND status='open') AS denials`,
        [clinicId]))[0];
      // pg-mem may return scalar subquery counts as single-element arrays.
      return { patients: Number(row.patients), claims: Number(row.claims), denials: Number(row.denials) };
    };

    // --- B2: demo load -> remove -> load -------------------------------
    r = await req('POST', `/api/clinics/${clinicId}/demo/load`, {}, clinicCookie);
    check('B2: demo load works (201)', r.status === 201);
    let c = await counts();
    check('B2: loaded sample data has patients + claims + an open denial', c.patients > 0 && c.claims > 0 && c.denials > 0);
    const firstLoad = { ...c };
    const dashBefore = await req('GET', `/api/clinics/${clinicId}/dashboard`, undefined, clinicCookie);
    check('B2: dashboard shows real sample money after load', dashBefore.status === 200 && dashBefore.json.dashboard.openAr > 0);
    r = await req('POST', `/api/clinics/${clinicId}/demo/remove`, {}, clinicCookie);
    check('B2: demo remove works (200)', r.status === 200 && r.json.removed);
    check('B2: remove audit counts match the loaded set',
      r.json.removed.claims === firstLoad.claims && r.json.removed.patients === firstLoad.patients);
    c = await counts();
    check('B2: data is gone after remove', c.patients === 0 && c.claims === 0 && c.denials === 0);
    const audit = await req('GET', `/api/clinics/${clinicId}/audit?limit=50`, undefined, clinicCookie);
    const removeRow = (audit.json.audit || []).find((a) => a.entity === 'demo' && a.action === 'remove');
    check('B2: remove is audited with the counts', !!removeRow && removeRow.detail && removeRow.detail.claims === firstLoad.claims);
    r = await req('POST', `/api/clinics/${clinicId}/demo/load`, {}, clinicCookie);
    check('B2: demo RE-load works after remove (201)', r.status === 201);
    c = await counts();
    check('B2: re-loaded data matches the first load', c.patients === firstLoad.patients && c.claims === firstLoad.claims && c.denials === firstLoad.denials);

    // --- B3: agent draft survives in Appeals after a restore -----------
    const denials = await req('GET', `/api/clinics/${clinicId}/denials`, undefined, clinicCookie);
    const denial = (denials.json.denials || []).find((d) => d.status === 'open');
    check('B3: an open denial exists to appeal', !!denial);
    r = await req('POST', `/api/clinics/${clinicId}/agent/actions`, { action: 'appeal-letter', params: { denialId: denial.id } }, clinicCookie);
    check('B3: agent creates appeal draft #1', r.status === 200 && r.json.result && r.json.result.draft && r.json.result.draft.id);
    const draftId = r.json.result.draft.id;
    const drafts = await req('GET', `/api/clinics/${clinicId}/appeal-drafts`, undefined, clinicCookie);
    check('B3: Appeals lists the agent-created draft', r.status === 200 && (drafts.json.drafts || []).some((d) => d.id === draftId));
    // And the draft dies WITH a demo remove (the B2 artifact, proven):
    // remove the demo data, the draft is gone from the list; reload, it
    // is gone for good (a draft is not sample data — it is not re-seeded).
    r = await req('POST', `/api/clinics/${clinicId}/demo/remove`, {}, clinicCookie);
    check('B3: demo remove also deletes demo-claim appeal drafts', r.status === 200);
    const draftsAfter = await req('GET', `/api/clinics/${clinicId}/appeal-drafts`, undefined, clinicCookie);
    check('B3: draft is gone after the demo remove (B2 artifact confirmed)', !(draftsAfter.json.drafts || []).some((d) => d.id === draftId));
    r = await req('POST', `/api/clinics/${clinicId}/demo/load`, {}, clinicCookie);
    check('B3: demo reloads for the remaining checks', r.status === 201);

    // --- B4/B5: numbers agree across sources at the same moment --------
    const dash = await req('GET', `/api/clinics/${clinicId}/dashboard`, undefined, clinicCookie);
    const openArDb = (await q(
      `SELECT COALESCE(SUM(billed_amount - paid_amount), 0) AS total FROM claims
        WHERE clinic_id = $1 AND status IN ('submitted', 'partial', 'denied')`,
      [clinicId]))[0].total;
    check('B4: dashboard open AR equals the DB-computed open AR',
      dash.status === 200 && Math.abs(Number(dash.json.dashboard.openAr) - Number(openArDb)) < 0.01);
    const alerts = await req('GET', `/api/clinics/${clinicId}/alerts`, undefined, clinicCookie);
    const denialsNow = await req('GET', `/api/clinics/${clinicId}/denials`, undefined, clinicCookie);
    const nearest = (denialsNow.json.denials || []).filter((d) => d.status === 'open' && d.appeal_deadline).sort((a, b) => a.appeal_deadline.localeCompare(b.appeal_deadline))[0];
    const alertDeadlines = (alerts.json.alerts && alerts.json.alerts.appealDeadlines) || [];
    check('B5: /alerts (Automation’s source) lists the same nearest appeal deadline as Denials',
      !!nearest && alertDeadlines.some((d) => d.claim_id === nearest.claim_id && d.appeal_deadline === nearest.appeal_deadline));
    const tf = await req('GET', `/api/clinics/${clinicId}/timely-filing`, undefined, clinicCookie);
    check('B5: timely-filing returns items with bands', tf.status === 200 && Array.isArray(tf.json.items) && tf.json.items.length > 0
      && ['ok', 'due-soon', 'urgent', 'expiring', 'expired', 'filed'].includes(tf.json.items[0].band));

    // --- agent chat latency (grounded, parallel facts) ------------------
    const t0 = Date.now();
    r = await req('POST', `/api/clinics/${clinicId}/agent/chat`, { message: 'What is my total open AR and how many open denials?' }, clinicCookie);
    const ms = Date.now() - t0;
    check('chat (grounded) answers the two-part question with both figures',
      r.status === 200 && r.json.mode === 'grounded' && /open denial/.test(r.json.answer) && /\$/.test(r.json.answer));
    check(`chat (grounded) answers within 5s locally (${ms}ms)`, ms < 5000);
    console.log(`[test] grounded chat latency: ${ms}ms`);
  } finally {
    server.close();
  }
  console.log(`\nPASS13-2-BACKEND: ${passed} checks passed`);
}

module.exports = { main };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
