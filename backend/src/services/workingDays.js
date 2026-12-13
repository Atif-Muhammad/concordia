// Which days are off. Staff decide this: a day is off only when a holiday (for everyone) or a class holiday
// (for a class, or one section of it) covers it. No weekday is off by itself, so a Sunday class is a normal day.
const { Holiday, AttendanceSkip, AcademicSession } = require('../models');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const isValidDate = (date) => {
  if (!DATE_RE.test(String(date || ''))) return false;
  const [y, m, d] = date.split('-').map(Number);
  return ymd(new Date(y, m - 1, d, 12)) === date;
};

/** Every YYYY-MM-DD from `from` to `to`, both included. */
function datesBetween(from, to) {
  const out = [];
  if (!isValidDate(from) || !isValidDate(to || from)) return out;
  const [y, m, d] = from.split('-').map(Number);
  const cur = new Date(y, m - 1, d, 12);
  for (let s = ymd(cur); s <= (to || from); cur.setDate(cur.getDate() + 1), s = ymd(cur)) out.push(s);
  return out;
}

/**
 * True when the holiday covers the date. A yearly holiday covers the same month-days every year from its first
 * year on (a range may run over the new year, e.g. 30 Dec – 2 Jan).
 */
function holidayCovers(h, date) {
  const from = h.date;
  const to = h.endDate || h.date;
  if (from <= date && date <= to) return true;
  if (!h.repeatYearly || date.slice(0, 4) < from.slice(0, 4)) return false;
  const md = date.slice(5);
  const fromMd = from.slice(5);
  const toMd = to.slice(5);
  return fromMd <= toMd ? fromMd <= md && md <= toMd : md >= fromMd || md <= toMd;
}

const sameId = (a, b) => String(a?._id || a) === String(b?._id || b);

/** A class holiday covers a student when it is for the student's class and is class-wide or for their section. */
const skipCovers = (skip, classId, sectionId) =>
  sameId(skip.classId, classId) && (!skip.sectionId || (sectionId && sameId(skip.sectionId, sectionId)));

/**
 * Loads the holidays and class holidays for a date range once; then answers per day / per student.
 * offDay(date, classId, sectionId) → { title, kind: 'holiday' | 'class' } or null.
 */
async function loadCalendar(from, to, { session = null } = {}) {
  const [holidays, skips] = await Promise.all([
    Holiday.find({}, null, { session }).lean(),
    AttendanceSkip.find({ date: { $gte: from, $lte: to || from } }, null, { session }).lean(),
  ]);
  const holidayOn = (date) => holidays.find(h => holidayCovers(h, date)) || null;
  const offDay = (date, classId, sectionId) => {
    const h = holidayOn(date);
    if (h) return { title: h.title || 'Holiday', kind: 'holiday' };
    const s = classId ? skips.find(sk => sk.date === date && skipCovers(sk, classId, sectionId)) : null;
    return s ? { title: s.reason || 'Class holiday', kind: 'class' } : null;
  };
  return { holidays, skips, holidayOn, offDay };
}

const isoDay = (d) => (d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : String(d || '').slice(0, 10));

/**
 * Loads the academic sessions once; sessionOn(date) gives the id of the one session whose start..end contains the
 * date, or null when none does (or more than one does, so a record is never linked to a guessed session).
 */
async function loadSessions({ session = null } = {}) {
  const sessions = await AcademicSession.find({}, null, { session }).select('name startDate endDate').lean();
  const ranges = sessions
    .map(s => ({ id: s._id, name: s.name, from: isoDay(s.startDate), to: isoDay(s.endDate) }))
    .filter(r => isValidDate(r.from) && isValidDate(r.to));
  const matching = (date) => ranges.filter(r => r.from <= date && date <= r.to);
  const sessionOn = (date) => {
    const found = matching(date);
    return found.length === 1 ? found[0].id : null;
  };
  return { ranges, matching, sessionOn };
}

/** The id of the academic session containing the date, or null. */
const sessionForDate = async (date, opts) => (await loadSessions(opts)).sessionOn(date);

module.exports = { isValidDate, datesBetween, holidayCovers, skipCovers, loadCalendar, loadSessions, sessionForDate };
