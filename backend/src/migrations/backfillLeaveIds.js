/**
 * Tags the LEAVE days written by student leaves approved before leaveId existed, so they behave like new ones:
 * the marking screen shows "Approved leave" (no Undo) and cancelling the leave takes them back.
 *
 * A LEAVE record is tagged when an approved student leave of the same student covers its date. Days of an approved
 * leave that now hold another status (a teacher changed them after the approval) are listed and left alone.
 *
 * Dry run by default (prints what would change); --apply writes. --uri <mongo uri> overrides MONGO_URI.
 *   node src/migrations/backfillLeaveIds.js
 *   node src/migrations/backfillLeaveIds.js --apply
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env'), quiet: true });
const mongoose = require('mongoose');

async function main() {
  const apply = process.argv.includes('--apply');
  const uriIdx = process.argv.indexOf('--uri');
  const uri = uriIdx > -1 ? process.argv[uriIdx + 1] : (process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/concordia_erp');
  await mongoose.connect(uri);
  const { Attendance, Leave } = require('../models');
  console.log(`Database: ${mongoose.connection.db.databaseName}${apply ? '' : ' (dry run)'}`);

  const leaves = await Leave.find({ applicantType: 'STUDENT', status: { $regex: /^approved$/i }, studentId: { $ne: null } }).lean();
  const tags = [];
  const changed = [];
  for (const leave of leaves) {
    const records = await Attendance.find({
      studentId: leave.studentId,
      role: { $in: ['STUDENT', 'student'] },
      date: { $gte: leave.fromDate, $lte: leave.toDate },
    }).select('date status leaveId').lean();
    for (const r of records) {
      if (/^leave$/i.test(r.status || '')) {
        if (!r.leaveId) tags.push({ _id: r._id, leaveId: leave._id });
      } else {
        changed.push(`${r.date} ${r.status} (leave ${leave.fromDate} to ${leave.toDate})`);
      }
    }
  }

  console.log(`Approved student leaves: ${leaves.length}; LEAVE days to tag: ${tags.length}`);
  if (changed.length) console.log(`Days of an approved leave with another status (left alone):\n  ${changed.join('\n  ')}`);
  if (apply && tags.length) {
    await Attendance.bulkWrite(tags.map(t => ({ updateOne: { filter: { _id: t._id }, update: { $set: { leaveId: t.leaveId, status: 'LEAVE' } } } })));
    console.log(`Applied: ${tags.length} day(s) tagged.`);
  } else if (!apply) {
    console.log('Dry run — nothing written. Run again with --apply to make these changes.');
  }
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
