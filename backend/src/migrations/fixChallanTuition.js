/**
 * Corrects the tuition billed on one fee challan when the student actually paid the corrected amount
 * (for example a challan imported with tuition 8,000 while the plan and the money received say 10,000).
 *
 * The difference is applied everywhere that amount lives, so nothing disagrees afterwards:
 *   challan       amount / basePayable, grossAmount / netPayable / totalAmount, paidAmount
 *   TUITION item  billed and paid
 *   receipt       the challan's DIRECT receipt: amountPaid and allocatedToTuition
 *   payment       its posted payment: cashAmount and the TUITION allocation
 *   wallet        that payment's wallet entry amount, and the wallet's current balance
 * then the student's instalment records are re-synced from the items. Arrears carried to later challans
 * do not change (the challan's remaining balance stays the same). One transaction; logged for undo.
 *
 *   node src/migrations/fixChallanTuition.js --challan 11038257 --tuition 10000           -> dry run
 *   node src/migrations/fixChallanTuition.js --challan 11038257 --tuition 10000 --apply   -> writes
 *   node src/migrations/fixChallanTuition.js --undo <runId>                               -> restores
 *   --uri <mongo uri> overrides MONGO_URI.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env'), quiet: true });
const mongoose = require('mongoose');

const RUN_NAME = 'fixChallanTuition';
const COLS = ['feechallans', 'feechallanlines', 'feepaymentreceipts', 'feepayments', 'wallettransactions', 'wallets'];

/** The writes for one correction. Pure: throws when the records do not support a clean correction. */
function planTuitionFix({ challan, tuitionLine, receipts, payments, walletTx, wallet, newTuition }) {
  const diff = Math.round(Number(newTuition) - Number(challan.basePayable ?? challan.amount ?? 0));
  if (!Number.isFinite(diff) || diff === 0) throw new Error('The new tuition equals the current one: nothing to change.');
  if (!tuitionLine) throw new Error('This challan has no TUITION item.');
  if (Number(tuitionLine.paid) !== Number(tuitionLine.billed) - Number(tuitionLine.discount || 0)) {
    throw new Error('The tuition on this challan is not fully paid; correct it with a challan edit instead.');
  }
  const direct = receipts.filter(r => r.receiptType === 'DIRECT' && r.status !== 'VOID');
  if (direct.length !== 1) throw new Error(`Expected exactly one posted DIRECT receipt, found ${direct.length}.`);
  const receipt = direct[0];
  const payment = payments.find(p => String(p.legacyReceiptId) === String(receipt._id) && p.status === 'POSTED');
  if (!payment) throw new Error(`No posted payment for receipt ${receipt.receiptNo}.`);
  const alloc = (payment.allocations || []).find(a => String(a.challanId) === String(challan._id) && a.lineKey === 'TUITION');
  if (!alloc) throw new Error(`Payment ${payment.paymentNo} has no tuition allocation on this challan.`);
  if (alloc.amount + diff < 0 || Number(receipt.allocatedToTuition || 0) + diff < 0) throw new Error('The payment did not pay enough tuition to lower it by that much.');
  if (!walletTx || !wallet) throw new Error(`Payment ${payment.paymentNo} has no wallet entry / wallet to correct.`);

  const add = (v) => Number(v || 0) + diff;
  return {
    diff,
    challan: { amount: add(challan.amount), basePayable: add(challan.basePayable), grossAmount: add(challan.grossAmount), netPayable: add(challan.netPayable), totalAmount: add(challan.totalAmount), paidAmount: add(challan.paidAmount) },
    tuitionLine: { billed: add(tuitionLine.billed), paid: add(tuitionLine.paid) },
    receipt: { _id: receipt._id, receiptNo: receipt.receiptNo, set: { amountPaid: add(receipt.amountPaid), allocatedToTuition: add(receipt.allocatedToTuition) } },
    payment: { _id: payment._id, paymentNo: payment.paymentNo, set: { cashAmount: add(payment.cashAmount), allocations: payment.allocations.map(a => (a === alloc ? { ...a, amount: a.amount + diff } : a)) } },
    walletTx: { _id: walletTx._id, set: { amount: add(walletTx.amount) } },
    wallet: { _id: wallet._id, name: wallet.name, balance: add(wallet.currentBalance) },
  };
}

async function run(db, { challanNo, tuition, apply }) {
  const challan = await db.collection('feechallans').findOne({ challanNo: String(challanNo) });
  if (!challan) throw new Error(`Challan ${challanNo} not found.`);
  const tuitionLine = await db.collection('feechallanlines').findOne({ challanId: challan._id, lineKey: 'TUITION' });
  const receipts = await db.collection('feepaymentreceipts').find({ challanId: challan._id }).toArray();
  const payments = await db.collection('feepayments').find({ challanId: challan._id }).toArray();
  const pay = payments.find(p => p.status === 'POSTED' && receipts.some(r => String(r._id) === String(p.legacyReceiptId) && r.receiptType === 'DIRECT'));
  const walletTx = pay?.walletTransactionId ? await db.collection('wallettransactions').findOne({ _id: pay.walletTransactionId }) : null;
  const walletId = pay?.walletId || walletTx?.destinationWallet;
  const wallet = walletId ? await db.collection('wallets').findOne({ _id: walletId }) : null;
  const plan = planTuitionFix({ challan, tuitionLine, receipts, payments, walletTx, wallet, newTuition: tuition });

  console.log(`Challan ${challan.challanNo}: tuition ${challan.basePayable} -> ${plan.challan.basePayable}, total ${challan.netPayable} -> ${plan.challan.netPayable}, paid ${challan.paidAmount} -> ${plan.challan.paidAmount}`);
  console.log(`Receipt ${plan.receipt.receiptNo}: ${plan.receipt.set.amountPaid - plan.diff} -> ${plan.receipt.set.amountPaid}; payment ${plan.payment.paymentNo}: cash -> ${plan.payment.set.cashAmount}`);
  console.log(`Wallet entry: ${walletTx.amount} -> ${plan.walletTx.set.amount}; wallet "${wallet.name}" balance ${wallet.currentBalance} -> ${plan.wallet.balance}`);
  if (!apply) { console.log('\nDry run: nothing written. Re-run with --apply.'); return; }

  const before = {
    feechallans: [challan], feechallanlines: [tuitionLine],
    feepaymentreceipts: receipts.filter(r => String(r._id) === String(plan.receipt._id)),
    feepayments: payments.filter(p => String(p._id) === String(plan.payment._id)),
    wallettransactions: [walletTx], wallets: [wallet],
  };
  const runId = new mongoose.Types.ObjectId();
  const now = new Date();
  await mongoose.connection.transaction(async (session) => {
    const o = { session };
    await db.collection('feechallans').updateOne({ _id: challan._id }, { $set: { ...plan.challan, updatedAt: now } }, o);
    await db.collection('feechallanlines').updateOne({ _id: tuitionLine._id }, { $set: { ...plan.tuitionLine, updatedAt: now }, $inc: { __v: 1 } }, o);
    await db.collection('feepaymentreceipts').updateOne({ _id: plan.receipt._id }, { $set: plan.receipt.set }, o);
    await db.collection('feepayments').updateOne({ _id: plan.payment._id }, { $set: plan.payment.set }, o);
    await db.collection('wallettransactions').updateOne({ _id: plan.walletTx._id }, { $set: plan.walletTx.set }, o);
    await db.collection('wallets').updateOne({ _id: plan.wallet._id }, { $inc: { currentBalance: plan.diff } }, o);
    await db.collection('datamigrationruns').insertOne({ _id: runId, name: RUN_NAME, status: 'APPLIED', appliedAt: now, challanNo: challan.challanNo, diff: plan.diff, before }, o);
  });
  const { syncStudentInstallments } = require('../services/fee.installments.sync');
  await syncStudentInstallments([challan.studentId]);
  console.log(`\nApplied. runId ${runId} (undo: --undo ${runId}).`);
}

async function undo(db, runId) {
  const run = await db.collection('datamigrationruns').findOne({ _id: new mongoose.Types.ObjectId(runId), name: RUN_NAME, status: 'APPLIED' });
  if (!run) throw new Error(`No applied ${RUN_NAME} run ${runId}.`);
  await mongoose.connection.transaction(async (session) => {
    for (const col of COLS) {
      for (const doc of run.before[col] || []) {
        if (col === 'wallets') await db.collection(col).updateOne({ _id: doc._id }, { $inc: { currentBalance: -run.diff } }, { session });
        else await db.collection(col).replaceOne({ _id: doc._id }, doc, { session });
      }
    }
    await db.collection('datamigrationruns').updateOne({ _id: run._id }, { $set: { status: 'UNDONE', undoneAt: new Date() } }, { session });
  });
  const { syncStudentInstallments } = require('../services/fee.installments.sync');
  await syncStudentInstallments([run.before.feechallans[0].studentId]);
  console.log(`Undone ${runId}.`);
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const arg = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  require('../models');
  mongoose.connect(arg('--uri') || process.env.MONGO_URI)
    .then(() => (arg('--undo')
      ? undo(mongoose.connection.db, arg('--undo'))
      : run(mongoose.connection.db, { challanNo: arg('--challan'), tuition: Number(arg('--tuition')), apply: args.includes('--apply') })))
    .then(() => mongoose.disconnect())
    .catch(async (err) => { console.error(err.message); await mongoose.disconnect(); process.exit(1); });
}

module.exports = { planTuitionFix };
