/**
 * Brings attendance records to one name per thing (see utils/attendanceStatus.js):
 *
 * - status, role and leaveType are stored in upper case only ('present' -> 'PRESENT', 'HALF DAY' -> 'HALF_DAY').
 * - 'HD' -> 'HOLIDAY'. HD was only ever written meaning holiday: the old marking screens showed an off day as HD
 *   and saving the row stored it, and the staff "auto-generate" stored HD on a holiday. Nothing wrote HD for half day.
 * - A student holiday record is never deleted. When the holiday calendar does not have that day off for the
 *   student's class / section, the matching class holiday (AttendanceSkip) is created, so the marking screen and
 *   every report see the same off day. Days the calendar already has off are only listed.
 * - leaveType is kept only on LEAVE days. On a student LEAVE day that did not come from a leave request (no leaveId)
 *   it is cleared: the marking screen never sent a type, CASUAL was filled in automatically.
 * - Absentee fines are re-synced for the student months whose statuses changed.
 *
 * Dry run by default (prints what would change); --apply writes. --uri <mongo uri> overrides MONGO_URI.
 *   node src/migrations/normalizeAttendanceStatuses.js
 *   node src/migrations/normalizeAttendanceStatuses.js --apply
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env'), quiet: true });
const mongoose = require('mongoose');

const STATUS_MAP = {
  PRESENT: 'PRESENT', ABSENT: 'ABSENT', LATE: 'LATE', LEAVE: 'LEAVE', SHORT_LEAVE: 'SHORT_LEAVE',
  HALF_DAY: 'HALF_DAY', 'HALF DAY': 'HALF_DAY', HOLIDAY: 'HOLIDAY', HD: 'HOLIDAY',
};
const ROLE_MAP = { STUDENT: 'STUDENT', STAFF: 'STAFF', TEACHER: 'STAFF' };
const LEAVE_TYPES = ['CASUAL', 'SICK', 'ANNUAL'];

/** The changes one record needs ({} when none), or { problem } when a value cannot be mapped. */
function planRecord(rec) {
  const set = {};
  const problems = [];
  const rawStatus = rec.status == null ? null : String(rec.status).trim().toUpperCase();
  const status = rawStatus === null || rawStatus === '' ? null : STATUS_MAP[rawStatus];
  if (rawStatus && !status) problems.push(`status "${rec.status}"`);
  else if (status !== (rec.status ?? null)) set.status = status;

  const rawRole = String(rec.role || '').trim().toUpperCase();
  const role = ROLE_MAP[rawRole];
  if (!role) problems.push(`role "${rec.role}"`);
  else if (role !== rec.role) set.role = role;

  const finalStatus = status ?? rec.status;
  let leaveType = rec.leaveType == null ? null : String(rec.leaveType).trim().toUpperCase();
  if (finalStatus !== 'LEAVE') leaveType = null;
  else if ((role || rec.role) === 'STUDENT' && !rec.leaveId) leaveType = null;
  else if (leaveType && !LEAVE_TYPES.includes(leaveType)) problems.push(`leaveType "${rec.leaveType}"`);
  if (leaveType !== (rec.leaveType ?? null)) set.leaveType = leaveType;

  return problems.length ? { problem: problems.join(', ') } : set;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const uriIdx = process.argv.indexOf('--uri');
  const uri = uriIdx > -1 ? process.argv[uriIdx + 1] : (process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/concordia_erp');
  await mongoose.connect(uri);
  const { Attendance, AttendanceSkip, Class, Section } = require('../models');
  const { loadCalendar } = require('../services/workingDays');
  const col = Attendance.collection; // raw driver: old values are outside today's schema enums
  console.log(`Database: ${mongoose.connection.db.databaseName}${apply ? '' : ' (dry run)'}`);

  const records = await col.find({}).toArray();
  const updates = [];
  const problems = [];
  const counts = {};
  const fineMonths = new Map(); // YYYY-MM -> student ids
  for (const rec of records) {
    const plan = planRecord(rec);
    if (plan.problem) { problems.push(`  ${rec._id} ${rec.date}: ${plan.problem}`); continue; }
    if (Object.keys(plan).length === 0) continue;
    updates.push({ _id: rec._id, set: plan });
    for (const k of Object.keys(plan)) {
      const label = `${k}: ${rec[k] ?? 'null'} -> ${plan[k] ?? 'null'}`;
      counts[label] = (counts[label] || 0) + 1;
    }
    if (plan.status !== undefined && rec.studentId) {
      const month = String(rec.date).slice(0, 7);
      if (!fineMonths.has(month)) fineMonths.set(month, new Set());
      fineMonths.get(month).add(String(rec.studentId));
    }
  }

  // Student holiday records: the calendar must have the same off day
  const holidayRecs = records.filter(r => r.studentId && ['HD', 'HOLIDAY'].includes(String(r.status || '').trim().toUpperCase()));
  const skipsToAdd = new Map(); // classId_sectionId_date -> skip
  const alreadyOff = [];
  const noClass = [];
  if (holidayRecs.length) {
    const dates = holidayRecs.map(r => r.date).sort();
    const cal = await loadCalendar(dates[0], dates[dates.length - 1]);
    for (const r of holidayRecs) {
      if (!r.classId) { noClass.push(`  ${r._id} ${r.date} student ${r.studentId}`); continue; }
      if (cal.offDay(r.date, r.classId, r.sectionId)) { alreadyOff.push(r); continue; }
      const key = `${r.classId}_${r.sectionId || ''}_${r.date}`;
      if (!skipsToAdd.has(key)) {
        skipsToAdd.set(key, { classId: r.classId, sectionId: r.sectionId || null, date: r.date, reason: 'Marked as holiday on the attendance screen' });
      }
    }
  }
  const classNames = new Map((await Class.find({ _id: { $in: [...skipsToAdd.values()].map(s => s.classId) } }).select('name').lean()).map(c => [String(c._id), c.name]));
  const sectionNames = new Map((await Section.find({ _id: { $in: [...skipsToAdd.values()].map(s => s.sectionId).filter(Boolean) } }).select('name').lean()).map(c => [String(c._id), c.name]));

  console.log(`Records: ${records.length}; records to change: ${updates.length}`);
  Object.entries(counts).sort().forEach(([k, n]) => console.log(`  ${k}: ${n}`));
  console.log(`Student holiday records: ${holidayRecs.length} (calendar already off: ${alreadyOff.length}; class holidays to add: ${skipsToAdd.size})`);
  for (const s of skipsToAdd.values()) {
    console.log(`  add class holiday ${s.date} ${classNames.get(String(s.classId)) || s.classId}${s.sectionId ? ` / ${sectionNames.get(String(s.sectionId)) || s.sectionId}` : ' (whole class)'}`);
  }
  if (noClass.length) { console.log(`Student holiday records with no class (left as they are, check by hand): ${noClass.length}`); noClass.forEach(l => console.log(l)); }
  if (problems.length) { console.log(`Records with values that have no mapping (left as they are): ${problems.length}`); problems.forEach(l => console.log(l)); }

  if (!apply || (updates.length === 0 && skipsToAdd.size === 0)) {
    console.log(updates.length || skipsToAdd.size ? 'Dry run — nothing written. Run again with --apply to make these changes.' : 'Nothing to change.');
    await mongoose.disconnect();
    return;
  }

  if (skipsToAdd.size) {
    await AttendanceSkip.insertMany([...skipsToAdd.values()], { ordered: true });
    console.log(`Applied: ${skipsToAdd.size} class holiday(s) added.`);
  }
  for (let i = 0; i < updates.length; i += 500) {
    const batch = updates.slice(i, i + 500).map(u => ({ updateOne: { filter: { _id: u._id }, update: { $set: u.set } } }));
    await col.bulkWrite(batch, { ordered: true });
  }
  console.log(`Applied: ${updates.length} record(s) updated.`);
  if (fineMonths.size) {
    const feeService = require('../services/fee.service');
    for (const [month, ids] of fineMonths) await feeService.syncStudentAbsenteeFineForMonth([...ids], `${month}-01`);
    console.log(`Absentee fines re-synced for ${fineMonths.size} month(s).`);
  }
  await mongoose.disconnect();
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { planRecord };
