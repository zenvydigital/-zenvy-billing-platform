'use strict';

/**
 * Therapist time-overlap blocker (Pass 20).
 *
 * One therapist cannot be in two places at once: a session is
 * refused when the same therapist already has another session whose
 * start/end times overlap on the same date. Sessions without times
 * (legacy) are skipped, never blocked — there is nothing to compare.
 * Sessions without a therapist name are skipped too — the overlap
 * is per therapist, and an unnamed session cannot be attributed.
 *
 * Times are 'HH:MM' (24-hour) strings, or TIME values from the
 * database (which pg returns as 'HH:MM:SS' strings). Both are
 * normalised to minutes since midnight before comparing.
 */

function timeToMinutes(value) {
  if (value === null || value === undefined) return null;
  const m = String(value).trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const mins = Number(m[1]) * 60 + Number(m[2]);
  if (!Number.isFinite(mins) || mins < 0 || mins >= 24 * 60) return null;
  return mins;
}

/** Pure overlap test on two [start, end) minute ranges. */
function timesOverlap(aStart, aEnd, bStart, bEnd) {
  if (aStart === null || aEnd === null || bStart === null || bEnd === null) return false;
  return aStart < bEnd && bStart < aEnd;
}

/** 'HH:MM' format check (24-hour). A TIME value read back from the
 *  database arrives as 'HH:MM:SS' — that is accepted too. */
function isValidTime(value) {
  return /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(String(value || '').trim());
}

/**
 * Find another session for the same therapist on the same date whose
 * times overlap the given range. Returns the conflicting session row
 * or null. excludeId skips the session being updated (an update must
 * not conflict with itself).
 */
async function findOverlappingSession(q, clinicId, { therapist, sessionDate, startTime, endTime, excludeId }) {
  const start = timeToMinutes(startTime);
  const end = timeToMinutes(endTime);
  if (!therapist || !String(therapist).trim() || start === null || end === null) return null;
  if (end <= start) return null; // invalid range — the caller's own validation reports it
  const { rows } = await q(
    `SELECT * FROM sessions
      WHERE clinic_id = $1 AND therapist = $2 AND session_date = $3
        AND start_time IS NOT NULL AND end_time IS NOT NULL
        AND id <> $4
      ORDER BY start_time ASC`,
    [clinicId, String(therapist).trim(), sessionDate, excludeId || -1]
  );
  for (const row of rows) {
    if (timesOverlap(start, end, timeToMinutes(row.start_time), timeToMinutes(row.end_time))) {
      return row;
    }
  }
  return null;
}

/** The plain refusal message, naming the conflicting session. */
function overlapMessage(therapist, sessionDate, conflicting) {
  const when = conflicting && conflicting.start_time
    ? `${String(conflicting.start_time).slice(0, 5)}–${String(conflicting.end_time).slice(0, 5)}`
    : 'that time';
  return `${therapist} already has a session on ${sessionDate} at ${when} — sessions for the same therapist cannot overlap.`;
}

module.exports = {
  timeToMinutes,
  timesOverlap,
  isValidTime,
  findOverlappingSession,
  overlapMessage,
};
