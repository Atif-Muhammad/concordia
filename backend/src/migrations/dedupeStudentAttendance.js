/**
 * Removes duplicate student attendance: more than one record for the same student and date.
 *
 * They came from marking a class with "All Sections" (saved with no section) and again with a section selected
 * (saved with the section): the screen looked up by section, did not see the first record, and created a second.
 * Reports then counted that day twice. Marking now keeps one record per student per day.
 *
 * For each duplicated student-day the most recently marked record is kept (it is the one the marking screen now
 * shows) and the others are deleted. Days whose records disagree on the status are listed so they can be checked.
 * The open fee challans' absentee fines are re-synced for the affected students.
 *
 * Staff duplicates (same staff member and date) are removed the same way, keeping the latest marking.
 * Both must be gone before the unique indexes in models/Attendance.js can build.
 *
 * Dry run by default (prints what would change); --apply writes. --uri <mongo uri> overrides MONGO_URI.
 *   node src/migrations/dedupeStudentAttendance.js
 *   node src/migrations/dedupeStudentAttendance.js --apply
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env'), quiet: true });
const mongoose = require('mongoose');

async function main() {
  const apply = process.argv.includes('--apply');
  const uriIdx = process.argv.indexOf('--uri');
  const uri = uriIdx > -1 ? process.argv[uriIdx + 1] : (process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/concordia_erp');
  await mongoose.connect(uri);
  const { Attendance, Student } = require('../models');
  console.log(`Database: ${mongoose.connection.db.databaseName}${apply ? '' : ' (dry run)'}`);

  const groups = await Attendance.aggregate([
    { $match: { role: { $in: ['STUDENT', 'student'] }, studentId: { $ne: null } } },
    { $group: { _id: { studentId: '$studentId', date: '$date' }, n: { $sum: 1 }, recs: { $push: { _id: '$_id', status: '$status', sectionId: '$sectionId', markedAt: '$markedAt' } } } },
    { $match: { n: { $gt: 1 } } },
    { $sort: { '_id.date': 1 } },
  ]);
  const students = new Map((await Student.find({ _id: { $in: groups.map(g => g._id.studentId) } }).select('fName lName rollNumber').lean())
    .map(s => [String(s._id), `${[s.fName, s.lName].filter(Boolean).join(' ')} (${s.rollNumber || 'no roll'})`]));

  const toDelete = [];
  const byMonth = new Map(); // YYYY-MM -> student ids (fine re-sync)
  const conflicts = [];
  for (const g of groups) {
    const sorted = [...g.recs].sort((a, b) => new Date(b.markedAt || 0) - new Date(a.markedAt || 0));
    const [keep, ...drop] = sorted;
    toDelete.push(...drop.map(r => r._id));
    const month = String(g._id.date).slice(0, 7);
    if (!byMonth.has(month)) byMonth.set(month, new Set());
    byMonth.get(month).add(String(g._id.studentId));
    if (new Set(g.recs.map(r => r.status)).size > 1) {
      conflicts.push(`  ${g._id.date} ${students.get(String(g._id.studentId)) || g._id.studentId}: keeps ${keep.status} (marked ${new Date(keep.markedAt).toISOString()}), drops ${drop.map(r => r.status).join(', ')}`);
    }
  }

  const staffGroups = await Attendance.aggregate([
    { $match: { staffId: { $ne: null } } },
    { $group: { _id: { staffId: '$staffId', date: '$date' }, n: { $sum: 1 }, recs: { $push: { _id: '$_id', status: '$status', markedAt: '$markedAt' } } } },
    { $match: { n: { $gt: 1 } } },
  ]);
  const studentDeletes = toDelete.length;
  for (const g of staffGroups) {
    const [, ...drop] = [...g.recs].sort((a, b) => new Date(b.markedAt || 0) - new Date(a.markedAt || 0));
    toDelete.push(...drop.map(r => r._id));
  }

  console.log(`Student-days with more than one record: ${groups.length}; records to delete: ${studentDeletes}`);
  console.log(`Staff-days with more than one record: ${staffGroups.length}; records to delete: ${toDelete.length - studentDeletes}`);
  console.log(`Dates: ${[...new Set(groups.map(g => g._id.date))].join(', ') || '—'}`);
  if (conflicts.length) {
    console.log(`Days whose records disagree (${conflicts.length}) — the latest marking is kept:`);
    conflicts.forEach(l => console.log(l));
  }

  if (!apply || toDelete.length === 0) {
    console.log(toDelete.length ? 'Dry run — nothing written. Run again with --apply to make these changes.' : 'Nothing to change.');
    await mongoose.disconnect();
    return;
  }

  const { deletedCount } = await Attendance.deleteMany({ _id: { $in: toDelete } });
  console.log(`Applied: ${deletedCount} duplicate record(s) deleted.`);
  const feeService = require('../services/fee.service');
  for (const [month, ids] of byMonth) await feeService.syncStudentAbsenteeFineForMonth([...ids], `${month}-01`);
  console.log(`Absentee fines re-synced for ${byMonth.size} month(s).`);
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
