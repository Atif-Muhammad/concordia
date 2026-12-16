/**
 * Removes exam marks and exam results whose exam no longer exists.
 *
 * Deleting an exam used to delete only the exam: its marks and results stayed, and student profiles (e.g. the
 * Student 360° Profile) showed them under a nameless "Exam". Deleting an exam now takes its marks and results with
 * it; this clears the ones left behind earlier.
 *
 * Each deleted exam is listed with its counts and, when the activity log has it, who deleted it and when.
 *
 * Dry run by default (prints what would change); --apply writes. --uri <mongo uri> overrides MONGO_URI.
 *   node src/migrations/removeOrphanExamRecords.js
 *   node src/migrations/removeOrphanExamRecords.js --apply
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env'), quiet: true });
const mongoose = require('mongoose');

async function main() {
  const apply = process.argv.includes('--apply');
  const uriIdx = process.argv.indexOf('--uri');
  const uri = uriIdx > -1 ? process.argv[uriIdx + 1] : (process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/concordia_erp');
  await mongoose.connect(uri);
  const { Exam, ExamMarks, ExamResult, ActivityLog } = require('../models');
  console.log(`Database: ${mongoose.connection.db.databaseName}${apply ? '' : ' (dry run)'}`);

  const examIds = await Exam.distinct('_id');
  const orphanFilter = { examId: { $nin: examIds } };
  const group = (Model) => Model.aggregate([
    { $match: orphanFilter },
    { $group: { _id: '$examId', n: { $sum: 1 }, students: { $addToSet: '$studentId' } } },
  ]);
  const [marks, results] = await Promise.all([group(ExamMarks), group(ExamResult)]);
  const byExam = new Map();
  for (const [kind, rows] of [['marks', marks], ['results', results]]) {
    for (const r of rows) {
      const k = String(r._id);
      if (!byExam.has(k)) byExam.set(k, { marks: 0, results: 0, students: new Set() });
      const e = byExam.get(k);
      e[kind] = r.n;
      r.students.forEach(id => e.students.add(String(id)));
    }
  }

  if (byExam.size === 0) {
    console.log('Nothing to change: every mark and result belongs to an existing exam.');
    await mongoose.disconnect();
    return;
  }

  let totalMarks = 0;
  let totalResults = 0;
  for (const [examId, e] of byExam) {
    totalMarks += e.marks;
    totalResults += e.results;
    const log = await ActivityLog.findOne({ endpoint: { $regex: `/exams/${examId}$` }, method: 'DELETE' })
      .sort({ timestamp: -1 }).select('timestamp userName description').lean();
    const who = log ? ` — deleted ${new Date(log.timestamp).toISOString().slice(0, 10)} by ${log.userName}` : ' — no delete entry in the activity log';
    const name = log?.description?.match(/Delete Exam for '([^']+)'/)?.[1];
    console.log(`Exam ${examId}${name ? ` "${name}"` : ''}: ${e.marks} marks, ${e.results} results, ${e.students.size} students${who}`);
  }
  console.log(`Total: ${totalMarks} marks and ${totalResults} results of ${byExam.size} deleted exam(s).`);

  if (!apply) {
    console.log('Dry run — nothing written. Run again with --apply to delete them.');
  } else {
    const [m, r] = await Promise.all([ExamMarks.deleteMany(orphanFilter), ExamResult.deleteMany(orphanFilter)]);
    console.log(`Deleted ${m.deletedCount} marks and ${r.deletedCount} results.`);
  }
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
