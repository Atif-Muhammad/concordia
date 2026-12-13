/**
 * Fills in who recorded a Finance income when the income itself has no createdBy.
 *
 * Some early incomes (October 2026) were saved without createdBy / createdByName, so reports could not say who
 * brought the money in. Each of them has the wallet transaction it created (transactionId), and that transaction
 * records the user who performed it (performedBy). This copies that user onto the income. Incomes whose wallet
 * transaction has no performer are listed and left alone.
 *
 * Dry run by default (prints what would change); --apply writes. --uri <mongo uri> overrides MONGO_URI.
 *   node src/migrations/backfillFinanceIncomeCreators.js
 *   node src/migrations/backfillFinanceIncomeCreators.js --apply
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env'), quiet: true });
const mongoose = require('mongoose');

async function main() {
  const apply = process.argv.includes('--apply');
  const uriIdx = process.argv.indexOf('--uri');
  const uri = uriIdx > -1 ? process.argv[uriIdx + 1] : (process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/concordia_erp');
  await mongoose.connect(uri);
  const { FinanceIncome, WalletTransaction, User } = require('../models');
  console.log(`Database: ${mongoose.connection.db.databaseName}${apply ? '' : ' (dry run)'}`);

  const incomes = await FinanceIncome.find({ $or: [{ createdBy: null }, { createdBy: { $exists: false } }] }).lean();
  const updates = [];
  const unresolved = [];
  for (const inc of incomes) {
    const tx = inc.transactionId ? await WalletTransaction.findById(inc.transactionId).select('performedBy').lean() : null;
    const user = tx?.performedBy ? await User.findById(tx.performedBy).select('name').lean() : null;
    if (!user) {
      unresolved.push(inc);
      continue;
    }
    updates.push({ inc, user });
    console.log(`  ${inc.date} ${inc.category} ${inc.amount}: recorded by ${user.name}`);
  }
  console.log(`Incomes without a creator: ${incomes.length}; resolved from their wallet transaction: ${updates.length}`);
  unresolved.forEach(i => console.log(`  not resolved (no performer on its wallet transaction): ${i._id} ${i.date} ${i.category} ${i.amount}`));

  if (!apply || updates.length === 0) {
    console.log(updates.length ? 'Dry run — nothing written. Run again with --apply to make these changes.' : 'Nothing to change.');
    await mongoose.disconnect();
    return;
  }

  for (const { inc, user } of updates) {
    // timestamps: false keeps the record's original updatedAt
    await FinanceIncome.updateOne({ _id: inc._id }, { $set: { createdBy: user._id, createdByName: user.name } }, { timestamps: false });
  }
  console.log(`Applied: ${updates.length} income(s) updated.`);
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
