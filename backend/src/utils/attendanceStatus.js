/**
 * One meaning per attendance status. Stored values are upper case only (see migrations/normalizeAttendanceStatuses.js).
 * The frontend has the same rules in frontend/src/lib/attendanceStatus.js; keep the two in step.
 *
 * - PRESENT, LATE, HALF_DAY count as present (LATE is also counted on its own).
 * - ABSENT counts as absent; LEAVE as leave.
 * - SHORT_LEAVE is its own state: not present, not leave, not in the rate.
 * - HOLIDAY (staff records only) is an off day. Student off days come from the holiday calendar (services/workingDays.js).
 * - Rate = present ÷ (present + absent + leave). Unmarked days and off days never count.
 */
const STATUS = Object.freeze({
  PRESENT: 'PRESENT',
  ABSENT: 'ABSENT',
  LATE: 'LATE',
  LEAVE: 'LEAVE',
  SHORT_LEAVE: 'SHORT_LEAVE',
  HALF_DAY: 'HALF_DAY',
  HOLIDAY: 'HOLIDAY',
});

const STUDENT_STATUSES = [STATUS.PRESENT, STATUS.ABSENT, STATUS.LEAVE, STATUS.SHORT_LEAVE];
const STAFF_STATUSES = [STATUS.PRESENT, STATUS.ABSENT, STATUS.LATE, STATUS.LEAVE, STATUS.SHORT_LEAVE, STATUS.HALF_DAY, STATUS.HOLIDAY];

const KIND = Object.freeze({
  PRESENT: 'present',
  LATE: 'present',
  HALF_DAY: 'present',
  ABSENT: 'absent',
  LEAVE: 'leave',
  SHORT_LEAVE: 'shortLeave',
  HOLIDAY: 'off',
});

/** 'present' | 'absent' | 'leave' | 'shortLeave' | 'off', or null for unmarked / unknown. */
const classify = (status) => KIND[status] || null;

/** Percentage with one decimal, or null when there is nothing to measure. */
const attendanceRate = ({ present = 0, absent = 0, leave = 0 }) => {
  const base = present + absent + leave;
  return base > 0 ? Math.round((present / base) * 1000) / 10 : null;
};

/** Counts a list of statuses (or records with .status). */
function tally(items = []) {
  const c = { present: 0, late: 0, halfDay: 0, absent: 0, leave: 0, shortLeave: 0, off: 0, unmarked: 0 };
  for (const item of items) {
    const status = item && typeof item === 'object' ? item.status : item;
    const kind = classify(status);
    if (!kind) c.unmarked += 1;
    else c[kind] += 1;
    if (status === STATUS.LATE) c.late += 1;
    if (status === STATUS.HALF_DAY) c.halfDay += 1;
  }
  return { ...c, rate: attendanceRate(c) };
}

module.exports = { STATUS, STUDENT_STATUSES, STAFF_STATUSES, classify, attendanceRate, tally };
