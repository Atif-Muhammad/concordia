/**
 * Recomputes every student's instalment records (student.installments) from their fee challan items.
 *
 * Before this fix a payment added its whole amount to the paid instalment, arrears included, and the older
 * instalment it settled got the same money again; totals also included arrears. Afterwards each instalment holds
 * only its own challan's charges, paid and owed amounts (see src/services/fee.installments.sync.js), so adding
 * instalments up gives the student's real paid / owed figures.
 *
 * Only these instalment fields change: challanGenerated, totalAmount, discount, discountAmount, paidAmount,
 * pendingAmount, status. Instalments without a challan are not touched. Students' updatedAt is kept.
 *
 * Dry run by default (prints what would change); --apply writes. --uri <mongo uri> overrides MONGO_URI.
 *   node src/migrations/syncInstallmentsFromItems.js
 *   node src/migrations/syncInstallmentsFromItems.js --apply
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env'), quiet: true });
const mongoose = require('mongoose');

async function main() {
  const apply = process.argv.includes('--apply');
  const uriIdx = process.argv.indexOf('--uri');
  const uri = uriIdx > -1 ? process.argv[uriIdx + 1] : (process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/concordia_erp');
  await mongoose.connect(uri);
  const { Student, FeeChallan } = require('../models');
  const { installmentChanges, computeInstallmentMoney, loadLines, syncStudentInstallments } = require('../services/fee.installments.sync');
  console.log(`Database: ${mongoose.connection.db.databaseName}${apply ? '' : ' (dry run)'}`);

  const [students, challans] = await Promise.all([
    Student.find({ 'installments.0': { $exists: true } }).select('fName lName rollNumber installments').lean(),
    FeeChallan.find({ status: { $ne: 'VOID' } }).lean(),
  ]);
  const linesById = await loadLines(challans, null);
  const problems = [...linesById.entries()].filter(([, e]) => e.origin === 'error');
  const byStudent = new Map();
  for (const c of challans) {
    const k = String(c.studentId?._id || c.studentId || '');
    if (!byStudent.has(k)) byStudent.set(k, []);
    byStudent.get(k).push(c);
  }

  const sum = (list, f) => list.reduce((t, i) => t + (Number(i[f]) || 0), 0);
  let changedStudents = 0;
  let changedInstalments = 0;
  const before = { paid: 0, pending: 0 };
  const after = { paid: 0, pending: 0 };
  const samples = [];
  const toChange = [];
  for (const s of students) {
    const generated = (s.installments || []).filter(i => i.challanGenerated);
    before.paid += sum(generated, 'paidAmount');
    before.pending += sum(generated, 'pendingAmount');
    const ch = installmentChanges(s, byStudent.get(String(s._id)) || [], linesById);
    // Totals after: what each instalment will hold (unchanged ones keep their values)
    const money = computeInstallmentMoney(s.installments || [], byStudent.get(String(s._id)) || [], linesById);
    const nextGenerated = (s.installments || []).map(i => ({ ...i, ...(money.get(String(i._id)) || {}) })).filter(i => i.challanGenerated);
    after.paid += sum(nextGenerated, 'paidAmount');
    after.pending += sum(nextGenerated, 'pendingAmount');
    if (!ch) continue;
    changedStudents += 1;
    changedInstalments += ch.arrayFilters.length;
    toChange.push(s._id);
    if (samples.length < 8) {
      samples.push(`  ${`${s.fName || ''} ${s.lName || ''}`.trim()} (${s.rollNumber || '—'}): paid ${sum(generated, 'paidAmount')} -> ${sum(nextGenerated, 'paidAmount')}, owed ${sum(generated, 'pendingAmount')} -> ${sum(nextGenerated, 'pendingAmount')}`);
    }
  }

  console.log(`Students with instalments: ${students.length}; to change: ${changedStudents} (${changedInstalments} instalment(s))`);
  console.log(`Instalments with a challan — paid: ${before.paid} -> ${after.paid}; owed: ${before.pending} -> ${after.pending}`);
  samples.forEach(l => console.log(l));
  if (problems.length > 0) console.log(`Skipped ${problems.length} challan(s) whose items could not be read: ${problems.slice(0, 5).map(([id]) => id).join(', ')}`);

  if (apply && toChange.length > 0) {
    const done = await syncStudentInstallments(toChange);
    console.log(`Applied: ${done} student(s) updated.`);
  } else if (toChange.length > 0) {
    console.log('Dry run — nothing written. Run again with --apply to make these changes.');
  } else {
    console.log('Nothing to change.');
  }
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
