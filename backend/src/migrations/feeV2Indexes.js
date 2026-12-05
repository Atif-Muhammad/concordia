/**
 * Payment flow v2 indexes.
 *
 *   node src/migrations/feeV2Indexes.js           -> dry run: reports duplicates, changes nothing
 *   node src/migrations/feeV2Indexes.js --apply   -> creates the indexes (refuses if duplicates exist)
 *
 * 1. FeeChallan: at most one active (non-VOID) challan per student + installment. Stops two
 *    concurrent generations from billing the same month twice (generation issue G1).
 * 2. FeeChallanLine / FeePayment: their unique indexes (challan+lineKey, paymentNo, requestKey).
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env'), quiet: true });
const mongoose = require('mongoose');
const { FeeChallan, FeeChallanLine, FeePayment, Counter } = require('../models');

const ACTIVE_STATUSES = ['PENDING', 'PARTIAL', 'OVERDUE', 'PAID', 'SUPERSEDED', 'SETTLED'];
const INDEX_NAME = 'uniq_active_challan_per_student_installment';

async function findDuplicates() {
  return FeeChallan.aggregate([
    { $match: { status: { $in: ACTIVE_STATUSES }, installmentId: { $type: 'objectId' } } },
    { $group: { _id: { studentId: '$studentId', installmentId: '$installmentId' }, n: { $sum: 1 }, challans: { $push: { no: '$challanNo', status: '$status', month: '$month' } } } },
    { $match: { n: { $gt: 1 } } },
  ]);
}

async function run() {
  const apply = process.argv.includes('--apply');
  await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/concordia_erp');

  const dups = await findDuplicates();
  console.log(`Active challans sharing the same student + installment: ${dups.length}`);
  for (const d of dups) console.log(`  student ${d._id.studentId} installment ${d._id.installmentId}: ${d.challans.map(c => `${c.no} (${c.status}, ${c.month})`).join(', ')}`);

  const existing = (await FeeChallan.collection.indexes()).some(i => i.name === INDEX_NAME);
  console.log(`FeeChallan index ${INDEX_NAME}: ${existing ? 'already exists' : 'missing'}`);

  if (!apply) {
    console.log('\nDry run only. Re-run with --apply to create indexes.');
    return;
  }
  if (dups.length > 0) {
    console.error('\nRefusing to create the FeeChallan index: resolve the duplicates above first (void one of each pair).');
    process.exitCode = 1;
    return;
  }

  if (!existing) {
    await FeeChallan.collection.createIndex(
      { studentId: 1, installmentId: 1 },
      {
        name: INDEX_NAME,
        unique: true,
        partialFilterExpression: { status: { $in: ACTIVE_STATUSES }, installmentId: { $type: 'objectId' } },
      }
    );
    console.log(`Created ${INDEX_NAME}`);
  }
  for (const model of [FeeChallanLine, FeePayment, Counter]) {
    await model.createIndexes();
    console.log(`Indexes ensured for ${model.modelName}`);
  }
}

run()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
