/**
 * Removes duplicate finance closings: more than one FinanceClosing for the same date.
 *
 * They came from two "Perform Closing" requests arriving together (the 2026-12-03 pair was created 17 ms apart):
 * both passed the "already closed?" check before either was saved. The newest closing of each date is kept: the
 * old code linked the next day's closing (previousClosingId) to the newest one, so that link stays valid.
 * Dates whose duplicates disagree on totals are listed.
 * The duplicates must be gone before the unique index on FinanceClosing.date (models/Finance.js) can build.
 *
 * Dry run by default (prints what would change); --apply writes. --uri <mongo uri> overrides MONGO_URI.
 *   node src/migrations/dedupeFinanceClosings.js
 *   node src/migrations/dedupeFinanceClosings.js --apply
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env'), quiet: true });
const mongoose = require('mongoose');

async function main() {
  const apply = process.argv.includes('--apply');
  const uriIdx = process.argv.indexOf('--uri');
  const uri = uriIdx > -1 ? process.argv[uriIdx + 1] : (process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/concordia_erp');
  await mongoose.connect(uri);
  const { FinanceClosing } = require('../models');
  console.log(`Database: ${mongoose.connection.db.databaseName}${apply ? '' : ' (dry run)'}`);

  const groups = await FinanceClosing.aggregate([
    { $sort: { createdAt: -1, _id: -1 } }, // newest first: recs[0] is kept
    { $group: { _id: '$date', n: { $sum: 1 }, recs: { $push: { _id: '$_id', createdAt: '$createdAt', totalHolding: '$totalHolding', totalInflows: '$totalInflows', totalOutflows: '$totalOutflows' } } } },
    { $match: { n: { $gt: 1 } } },
    { $sort: { _id: 1 } },
  ]);

  const toDelete = [];
  for (const g of groups) {
    const [keep, ...drop] = g.recs;
    toDelete.push(...drop.map(r => r._id));
    const same = drop.every(r => r.totalHolding === keep.totalHolding && r.totalInflows === keep.totalInflows && r.totalOutflows === keep.totalOutflows);
    console.log(`  ${g._id}: keeps ${keep._id} (created ${new Date(keep.createdAt).toISOString()}), deletes ${drop.map(r => r._id).join(', ')}${same ? '' : '  <-- totals differ, check'}`);
  }
  console.log(`Dates with more than one closing: ${groups.length}; closings to delete: ${toDelete.length}`);

  // Closings pointing at a deleted duplicate are re-pointed to the kept one
  const repoint = groups.flatMap(g => g.recs.slice(1).map(r => ({ from: r._id, to: g.recs[0]._id })));

  if (!apply || toDelete.length === 0) {
    console.log(toDelete.length ? 'Dry run — nothing written. Run again with --apply to make these changes.' : 'Nothing to change.');
    await mongoose.disconnect();
    return;
  }

  for (const { from, to } of repoint) {
    await FinanceClosing.updateMany({ previousClosingId: from }, { $set: { previousClosingId: to } });
  }
  const { deletedCount } = await FinanceClosing.deleteMany({ _id: { $in: toDelete } });
  await FinanceClosing.syncIndexes();
  console.log(`Applied: ${deletedCount} duplicate closing(s) deleted; unique date index built.`);
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
