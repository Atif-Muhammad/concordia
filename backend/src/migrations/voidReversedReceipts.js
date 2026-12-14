/**
 * Every receipt of a reversed payment must be VOID, so challan prints, payment lists and the
 * student ledger stop showing that money as paid. Reversal (fee, extra and hostel payments)
 * already voids them; this finds and voids any receipt still POSTED under a REVERSED payment,
 * for example from data written before that rule or by hand.
 *
 *   node src/migrations/voidReversedReceipts.js           -> dry run: lists the receipts it would void
 *   node src/migrations/voidReversedReceipts.js --apply   -> voids them (reason and date of the reversal)
 *   --uri <mongo uri> overrides MONGO_URI.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env'), quiet: true });
const mongoose = require('mongoose');

const PAYMENT_COLLECTIONS = ['feepayments', 'extrafeepayments', 'hostelfeepayments'];

/** Receipts still POSTED that belong to a reversed payment: [{ receipt, payment }]. Pure. */
function receiptsToVoid(payments, receipts) {
  const byId = new Map(receipts.map(r => [String(r._id), r]));
  const out = [];
  for (const p of payments) {
    if (p.status !== 'REVERSED') continue;
    for (const id of [p.legacyReceiptId, ...(p.arrearsReceiptIds || [])].filter(Boolean)) {
      const r = byId.get(String(id));
      if (r && r.status !== 'VOID') out.push({ receipt: r, payment: p });
    }
  }
  return out;
}

async function run({ apply }) {
  const db = mongoose.connection.db;
  const found = [];
  for (const col of PAYMENT_COLLECTIONS) {
    const payments = await db.collection(col).find({ status: 'REVERSED' }).toArray();
    const ids = payments.flatMap(p => [p.legacyReceiptId, ...(p.arrearsReceiptIds || [])]).filter(Boolean);
    const receipts = ids.length ? await db.collection('feepaymentreceipts').find({ _id: { $in: ids } }).toArray() : [];
    found.push(...receiptsToVoid(payments, receipts));
  }

  if (found.length === 0) {
    console.log('Every receipt of a reversed payment is already VOID.');
    return;
  }
  for (const { receipt, payment } of found) {
    console.log(`${receipt.receiptNo}  Rs ${receipt.amountPaid}  (${receipt.receiptType || 'DIRECT'})  payment ${payment.paymentNo} reversed`);
  }
  if (!apply) {
    console.log(`\n${found.length} receipt(s) to void. Dry run: re-run with --apply to void them.`);
    return;
  }
  for (const { receipt, payment } of found) {
    await db.collection('feepaymentreceipts').updateOne(
      { _id: receipt._id, status: { $ne: 'VOID' } },
      { $set: { status: 'VOID', voidedAt: payment.reversal?.reversedAt || new Date(), voidReason: payment.reversal?.reason || `Payment ${payment.paymentNo} reversed` } }
    );
  }
  console.log(`\nVoided ${found.length} receipt(s).`);
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const uriAt = args.indexOf('--uri');
  const uri = uriAt >= 0 ? args[uriAt + 1] : process.env.MONGO_URI;
  mongoose.connect(uri)
    .then(() => run({ apply: args.includes('--apply') }))
    .then(() => mongoose.disconnect())
    .catch(async (err) => { console.error(err); await mongoose.disconnect(); process.exit(1); });
}

module.exports = { receiptsToVoid };
