/**
 * When a day's student attendance can still be marked, changed or undone: on its date and for EDIT_DAYS days
 * after it (10th → until the end of the 12th). Never for a future date. After that the day is locked.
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

/** Why the date cannot be marked / changed / undone, or '' when it can. */
function attendanceDateError(date) {
  if (!isValidDate(date)) return 'Select a valid attendance date.';
  const today = clock.today();
  if (date > today) return 'Attendance cannot be marked for a future date.';
  if (addDays(date, EDIT_DAYS) < today) {
    return `Attendance for ${date} is locked. It can only be marked, changed or undone within ${EDIT_DAYS} days of the date.`;
  }
  return '';
}

module.exports = { EDIT_DAYS, clock, addDays, attendanceDateError };
