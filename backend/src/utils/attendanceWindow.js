/**
 * A student's day can be marked on any past date or today that has no saved attendance yet; never a future date.
 * A saved day can be changed or undone only on its date and for EDIT_DAYS days after it (10th → until the end of
 * the 12th); after that the saved day is locked.
 * Dates are YYYY-MM-DD in the server's local time zone (Asia/Karachi, set by TZ in docker-compose.yml).
 */
const EDIT_DAYS = 2;

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

// Tests replace clock.today to pin "today"
const clock = { today: () => ymd(new Date()) };

const isValidDate = (date) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return false;
  const [y, m, d] = date.split('-').map(Number);
  return ymd(new Date(y, m - 1, d, 12)) === date;
};

const addDays = (date, n) => {
  const [y, m, d] = date.split('-').map(Number);
  return ymd(new Date(y, m - 1, d + n, 12));
};

/** Why the date cannot be marked at all (not yet saved students), or '' when it can. */
function attendanceMarkError(date) {
  if (!isValidDate(date)) return 'Select a valid attendance date.';
  if (date > clock.today()) return 'Attendance cannot be marked for a future date.';
  return '';
}

/** Why saved attendance of the date cannot be changed / undone, or '' when it can. */
function attendanceDateError(date) {
  const markError = attendanceMarkError(date);
  if (markError) return markError;
  if (addDays(date, EDIT_DAYS) < clock.today()) {
    return `Saved attendance for ${date} is locked. It can only be changed or undone within ${EDIT_DAYS} days of the date.`;
  }
  return '';
}

module.exports = { EDIT_DAYS, clock, addDays, attendanceMarkError, attendanceDateError };
