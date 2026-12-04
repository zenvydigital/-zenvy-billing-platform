'use strict';

/**
 * Timesheet Converter — pure conversion rules (Pass 15, feature 3 of 3).
 *
 * Turns a session's timesheet (role, session type, start/end times,
 * location) into billable units: CPT code, modifiers, place of service,
 * and the scrubber checks that decide whether a session may be created.
 * No DB access here — the route in src/routes/timesheet.js owns all
 * lookups (patient, authorization, fee schedule, scrubber, daily cap).
 *
 * UNITS RULE (the app's definition, src/agent.js): 1 unit = 15 minutes,
 * hours x 4 = units. The app defines NO rounding rule for partial
 * blocks, so this converter uses the CONSERVATIVE rule and documents
 * it: units = floor(minutes / 15), minimum 1 unit when minutes > 0,
 * and the leftover minutes are reported so the biller can see exactly
 * what was NOT billed (e.g. 50 min → 3 units + 5 min unbilled). It
 * never over-bills: a partial 15-minute block is never rounded up.
 *
 * ROLE → MODIFIER: RBT → HN (bachelor's level), BCaBA → HN,
 * BCBA → HO (master's level). Telehealth appends 95. HP is
 * doctoral level: it is NOT auto-mapped from any of the three roles
 * (RBT / BCaBA / BCBA) — it is available only as a manual modifier
 * override on the route, for a doctoral-level renderer.
 *
 * ROLE-FIT RULES (converter rules — standard ABA rendering rules, they
 * do not contradict the app's scrubber, which does not check role):
 *   - 97155 Protocol Modification / Supervision needs a BCBA/BCaBA —
 *     an RBT may not bill it.
 *   - 97151 Assessment needs a BCBA/BCaBA — an RBT may not bill it.
 *   - 97153 Direct 1:1 Therapy and 97156 Family Guidance fit all
 *     three roles.
 *   - 2027 (Pass 17): 97173 QHP Direct Treatment and 97180 QHP
 *     Non-Face-to-Face need a BCBA (the QHP) — an RBT or BCaBA may not
 *     bill them. 97173 is the 2027 home of "the BCBA treats the patient
 *     directly" (formerly billed as 97155). 97180 is reported ONCE A
 *     WEEK by aggregating the prior 7 days into one claim line.
 */

const ROLES = ['RBT', 'BCaBA', 'BCBA'];

const SESSION_TYPES = [
  { key: 'assessment', label: 'Assessment', cpt: '97151' },
  { key: 'direct', label: 'Direct 1:1 Therapy', cpt: '97153' },
  { key: 'supervision', label: 'Protocol Modification / Supervision', cpt: '97155' },
  { key: 'family', label: 'Family Guidance', cpt: '97156' },
  // 2027 codes (effective 1 Jan 2027 — AMA 2027 CPT set, verified).
  { key: 'qhp-direct', label: 'QHP Direct Treatment (2027)', cpt: '97173' },
  { key: 'non-face-to-face', label: 'QHP Non-Face-to-Face — weekly (2027)', cpt: '97180', weekly: true },
];

const LOCATIONS = [
  { key: 'home', label: 'Home', pos: '12' },
  { key: 'clinic', label: 'Clinic', pos: '11' },
  { key: 'school', label: 'School', pos: '03' },
  { key: 'telehealth', label: 'Telehealth', pos: '02' },
];

/** 'HH:MM' (24-hour) → minutes since midnight. Throws on a bad value. */
function parseTime(value, label) {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value.trim())) {
    throw new Error(`${label} must be a time in HH:MM format (24-hour).`);
  }
  const [h, m] = value.trim().split(':').map(Number);
  return h * 60 + m;
}

/** Minutes between two HH:MM times. Throws when either time is bad or the end is not after the start. */
function minutesBetween(start, end) {
  const s = parseTime(start, 'Start time');
  const e = parseTime(end, 'End time');
  if (e <= s) throw new Error('End time must be after start time.');
  return e - s;
}

/**
 * Conservative units rule: floor(minutes / 15), minimum 1 unit when
 * minutes > 0, leftover minutes reported. Throws on 0 / negative /
 * non-numeric minutes — a session with no minutes cannot be billed.
 */
function unitsForMinutes(minutes) {
  const n = Number(minutes);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error('Session length must be more than 0 minutes.');
  }
  const floored = Math.floor(n / 15);
  const units = Math.max(1, floored);
  // Leftover is measured against the floored blocks, not the minimum:
  // 14 min is 1 unit (minimum) with 14 min leftover, never -1.
  return { units, leftoverMinutes: n - floored * 15 };
}

/** Auto-mapped modifiers for a role + location (e.g. ['HN'] or ['HO', '95']). */
function modifierFor(role, location) {
  if (!ROLES.includes(role)) throw new Error(`Role must be one of: ${ROLES.join(', ')}.`);
  const loc = LOCATIONS.find((l) => l.key === location);
  if (!loc) throw new Error(`Location must be one of: ${LOCATIONS.map((l) => l.key).join(', ')}.`);
  const mods = role === 'BCBA' ? ['HO'] : ['HN'];
  if (location === 'telehealth') mods.push('95');
  return mods;
}

/** CPT code for a session-type key. Throws on an unknown key. */
function cptForSessionType(key) {
  const t = SESSION_TYPES.find((s) => s.key === key);
  if (!t) throw new Error(`Session type must be one of: ${SESSION_TYPES.map((s) => s.key).join(', ')}.`);
  return t.cpt;
}

/** Place-of-service code for a location key. Throws on an unknown key. */
function posForLocation(key) {
  const loc = LOCATIONS.find((l) => l.key === key);
  if (!loc) throw new Error(`Location must be one of: ${LOCATIONS.map((l) => l.key).join(', ')}.`);
  return loc.pos;
}

/**
 * Whether a role may render (bill) a CPT. 97155 and 97151 need a
 * BCBA/BCaBA; 97153 and 97156 fit all three roles. 2027: 97173 and
 * 97180 are QHP-only — only a BCBA may bill them.
 */
function roleFitsCpt(role, cpt) {
  if (cpt === '97173' || cpt === '97180') return role === 'BCBA';
  if (cpt === '97155' || cpt === '97151') return role === 'BCBA' || role === 'BCaBA';
  return ROLES.includes(role);
}

module.exports = {
  ROLES,
  SESSION_TYPES,
  LOCATIONS,
  minutesBetween,
  unitsForMinutes,
  modifierFor,
  cptForSessionType,
  posForLocation,
  roleFitsCpt,
};
