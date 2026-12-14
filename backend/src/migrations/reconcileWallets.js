/**
 * Makes every wallet (Configuration > Wallets, any number of them) agree with the money records.
 *
 * What each wallet should hold comes from the records, per kind of money:
 *   Fees      posted fee / extra / hostel receipts with money (the same as Finance income). The wallet is the
 *             receipt's, else its payment's, else its challan's, else the original wallet entry of that payment.
 *   Income    Finance incomes                      Expenses  approved Finance expenses
 *   Payroll   each salary payment                  Hostel / Inventory  hostel and inventory purchases / expenses
 * (services/financeFlows.js loadCashFlows, the source every Finance screen uses), plus the wallet's opening balance.
 * Transfers between wallets exist only as wallet entries, so they are kept as they are.
 *
 * What the wallet holds = its opening balance + its entries. For each wallet and kind where the two differ, one
 * "Wallet reconciliation" entry is posted (dated today) for the difference: for example the fee entries left behind
 * by deleted challans (counted twice) come out of the fee money. Nothing is deleted. Then the wallet's stored balance
 * is set to opening + entries, which also clears a stored balance that no entry explains.
 *
 * Money that cannot be placed in a wallet (a record with no wallet anywhere) is listed and not posted.
 *
 *   node src/migrations/reconcileWallets.js                 -> dry run: prints every wallet, kind and difference
 *   node src/migrations/reconcileWallets.js --apply         -> posts the entries and fixes the stored balances
 *   node src/migrations/reconcileWallets.js --undo <runId>  -> removes that run's entries, restores the balances
 *   --uri <mongo uri> overrides MONGO_URI.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env'), quiet: true });
const mongoose = require('mongoose');

const RUN_NAME = 'reconcileWallets';
const round = (n) => Math.round((Number(n) || 0) * 100) / 100;

// How each kind is written to a wallet: money in goes to destinationWallet, money out leaves sourceWallet
const KINDS = {
  FEE: { label: 'Fees', direction: 'IN', type: 'FEE', reversalType: 'FEE_REVERSAL', category: 'FEE' },
  INCOME: { label: 'Income', direction: 'IN', type: 'DEPOSIT', reversalType: 'INCOME_REVERSAL', category: 'DEPOSIT' },
  EXPENSE: { label: 'Expenses', direction: 'OUT', type: 'EXPENSE', reversalType: 'EXPENSE_REVERSAL', category: 'EXPENSE' },
  PAYROLL: { label: 'Payroll', direction: 'OUT', type: 'PAYROLL', reversalType: 'REVERSAL', category: 'PAYROLL' },
  HOSTEL: { label: 'Hostel', direction: 'OUT', type: 'EXPENSE', reversalType: 'EXPENSE_REVERSAL', category: 'HOSTEL_EXPENSE' },
  INVENTORY: { label: 'Inventory', direction: 'OUT', type: 'EXPENSE', reversalType: 'EXPENSE_REVERSAL', category: 'INVENTORY_EXPENSE' },
};

/** The kind of money a wallet entry records (TRANSFER and wallet set-up entries are not reconciled). */
function kindOfEntry(t) {
  const type = String(t.transactionType || '');
  const cat = String(t.category || '');
  if (['FEE', 'FEE_REVERSAL', 'HOSTEL_FEE'].includes(type) || ['FEE', 'FEE_REVERSAL', 'HOSTEL_FEE'].includes(cat)) return 'FEE';
  if (type === 'PAYROLL' || cat === 'PAYROLL') return 'PAYROLL';
  if (cat.startsWith('HOSTEL_')) return 'HOSTEL';
  if (cat.startsWith('INVENTORY_')) return 'INVENTORY';
  if (['EXPENSE', 'EXPENSE_REVERSAL'].includes(type) || ['EXPENSE', 'EXPENSE_REVERSAL'].includes(cat)) return 'EXPENSE';
  if (['DEPOSIT', 'INCOME_REVERSAL'].includes(type) || ['DEPOSIT', 'INCOME_REVERSAL'].includes(cat)) return 'INCOME';
  return null; // CONTRA_TRANSFER, OPENING_BALANCE, WALLET_CREATED / UPDATED
}

/** Signed effect of an entry on one wallet: + into the wallet, - out of it. */
function effectOn(t, walletId) {
  let e = 0;
  if (String(t.destinationWallet || '') === walletId) e += Number(t.amount) || 0;
  if (String(t.sourceWallet || '') === walletId) e -= Number(t.amount) || 0;
  return e;
}

/**
 * Pure planner. expected: [{ walletId, kind, amount }] signed (+ in, - out). Returns, per wallet, the rows per kind
 * (records vs entries), the correcting entries to post, and the balance the wallet should store afterwards.
 */
function planReconciliation({ wallets, expected, entries }) {
  return wallets.map(w => {
    const wid = String(w._id);
    const opening = round((Number(w.openingDebit) || 0) - (Number(w.openingCredit) || 0));
    const rows = Object.keys(KINDS).map(kind => {
      const fromRecords = round(expected.filter(x => x.walletId === wid && x.kind === kind).reduce((s, x) => s + x.amount, 0));
      const inWallet = round(entries.filter(t => kindOfEntry(t) === kind).reduce((s, t) => s + effectOn(t, wid), 0));
      return { kind, label: KINDS[kind].label, fromRecords, inWallet, difference: round(fromRecords - inWallet) };
    });
    const transfers = round(entries.filter(t => kindOfEntry(t) === null).reduce((s, t) => s + effectOn(t, wid), 0));
    const entriesTotal = round(entries.reduce((s, t) => s + effectOn(t, wid), 0));
    const corrections = rows.filter(r => r.difference !== 0).map(r => {
      const k = KINDS[r.kind];
      // money in: into destinationWallet by the difference; money out: out of sourceWallet by minus the difference
      const amount = k.direction === 'IN' ? r.difference : -r.difference;
      return {
        kind: r.kind,
        difference: r.difference,
        entry: {
          transactionType: amount < 0 ? k.reversalType : k.type,
          category: k.category,
          isReversal: amount < 0,
          [k.direction === 'IN' ? 'destinationWallet' : 'sourceWallet']: w._id,
          amount,
        },
      };
    });
    const balanceAfter = round(opening + entriesTotal + corrections.reduce((s, c) => s + c.difference, 0));
    return { walletId: wid, name: w.name, opening, rows, transfers, storedBalance: round(w.currentBalance), balanceAfter, corrections };
  });
}

async function walletOfReceipts(db, receipts) {
  // receipt -> its payment (v2) -> its challan -> the original wallet entry of that payment
  const ids = receipts.map(r => r._id);
  const [feePays, extraPays, hostelPays] = await Promise.all(['feepayments', 'extrafeepayments', 'hostelfeepayments']
    .map(c => db.collection(c).find({ legacyReceiptId: { $in: ids } }).project({ legacyReceiptId: 1, walletId: 1 }).toArray()));
  const payWallet = new Map([...feePays, ...extraPays, ...hostelPays].filter(p => p.walletId).map(p => [String(p.legacyReceiptId), String(p.walletId)]));
  const challanIds = receipts.map(r => r.challanId).filter(Boolean);
  const challans = new Map();
  for (const c of ['feechallans', 'extrachallans', 'hostelchallans']) {
    (await db.collection(c).find({ _id: { $in: challanIds } }).project({ walletId: 1, challanNo: 1, challanNumber: 1 }).toArray())
      .forEach(x => challans.set(String(x._id), x));
  }
  const feeEntries = await db.collection('wallettransactions').find({ isReversal: { $ne: true }, amount: { $gt: 0 }, destinationWallet: { $ne: null } })
    .project({ challanId: 1, challanNumber: 1, amount: 1, destinationWallet: 1 }).toArray();
  const usedEntry = new Set();
  return receipts.map(r => {
    if (r.walletId) return String(r.walletId);
    if (payWallet.has(String(r._id))) return payWallet.get(String(r._id));
    const ch = challans.get(String(r.challanId));
    if (ch?.walletId) return String(ch.walletId);
    const no = ch?.challanNo || ch?.challanNumber;
    const hit = feeEntries.find(t => !usedEntry.has(String(t._id)) && Number(t.amount) === Number(r.amountPaid)
      && (String(t.challanId || '') === String(r.challanId) || (no && t.challanNumber === no)));
    if (hit) { usedEntry.add(String(hit._id)); return String(hit.destinationWallet); }
    return null;
  });
}

async function main() {
  const apply = process.argv.includes('--apply');
  const arg = (name) => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : null; };
  await mongoose.connect(arg('--uri') || process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/concordia_erp');
  const db = mongoose.connection.db;
  const { Wallet, WalletTransaction } = require('../models');
  const undoRun = arg('--undo');

  if (undoRun) {
    const run = await db.collection('datamigrationruns').findOne({ _id: undoRun, name: RUN_NAME, status: 'APPLIED' });
    if (!run) throw new Error(`Run ${undoRun} is not an applied ${RUN_NAME} run.`);
    await WalletTransaction.deleteMany({ _id: { $in: run.entryIds } });
    for (const b of run.balancesBefore) await Wallet.updateOne({ _id: b.walletId }, { $set: { currentBalance: b.balance } });
    await db.collection('datamigrationruns').updateOne({ _id: undoRun }, { $set: { status: 'UNDONE', undoneAt: new Date() } });
    console.log(`Undone: ${run.entryIds.length} reconciliation entr(ies) removed, ${run.balancesBefore.length} balance(s) restored.`);
    await mongoose.disconnect();
    return;
  }

  const { loadCashFlows } = require('../services/financeFlows');
  const [wallets, entries, flows] = await Promise.all([
    Wallet.find({}).lean(),
    WalletTransaction.find({}).lean(),
    loadCashFlows({}),
  ]);

  // Fee receipts: place each in its wallet (Finance flows carry the receipt's own wallet only)
  const feeFlows = flows.filter(f => f.group === 'FEE');
  const receipts = await db.collection('feepaymentreceipts').find({ _id: { $in: feeFlows.map(f => new mongoose.Types.ObjectId(f.id)) } }).toArray();
  const walletOf = new Map((await walletOfReceipts(db, receipts)).map((w, i) => [String(receipts[i]._id), w]));
  const expected = [];
  const unplaced = [];
  for (const f of flows) {
    const walletId = f.group === 'FEE' ? walletOf.get(f.id) : (f.walletId ? String(f.walletId) : null);
    const amount = f.direction === 'IN' ? f.amount : -f.amount;
    if (!walletId) { unplaced.push(f); continue; }
    expected.push({ walletId, kind: f.group, amount });
  }

  const plan = planReconciliation({ wallets, expected, entries });
  console.log(`Database: ${db.databaseName}${apply ? '' : ' (dry run)'}\n`);
  for (const w of plan) {
    console.log(`${w.name}`);
    console.log(`  opening ${w.opening.toLocaleString()} | transfers ${w.transfers.toLocaleString()}`);
    for (const r of w.rows) {
      if (r.fromRecords === 0 && r.inWallet === 0) continue;
      console.log(`  ${r.label.padEnd(10)} records ${r.fromRecords.toLocaleString().padStart(12)} | wallet entries ${r.inWallet.toLocaleString().padStart(12)} | ${r.difference === 0 ? 'matches' : `correction ${r.difference > 0 ? '+' : ''}${r.difference.toLocaleString()}`}`);
    }
    console.log(`  stored balance ${w.storedBalance.toLocaleString()} -> ${w.balanceAfter.toLocaleString()}${w.storedBalance === w.balanceAfter ? ' (no change)' : ''}\n`);
  }
  if (unplaced.length) {
    console.log(`Records with no wallet anywhere (not posted, check by hand): ${unplaced.length}`);
    unplaced.forEach(f => console.log(`  ${f.date} ${f.direction} ${f.group} ${f.amount} ${f.description || f.ref || f.id}`));
  }
  const toPost = plan.flatMap(w => w.corrections.map(c => ({ w, c })));
  const balanceChanges = plan.filter(w => w.storedBalance !== w.balanceAfter);
  if (!apply || (toPost.length === 0 && balanceChanges.length === 0)) {
    console.log(toPost.length || balanceChanges.length ? 'Dry run — nothing written. Run again with --apply to post the corrections.' : 'Every wallet already matches the records.');
    await mongoose.disconnect();
    return;
  }

  const runId = `${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${process.pid}`;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const created = await WalletTransaction.insertMany(toPost.map(({ w, c }) => ({
    ...c.entry,
    date: today,
    referenceNo: `RECON-${runId}`,
    sourceModule: 'Wallet Reconciliation',
    sourceCategory: c.entry.category,
    description: `Wallet reconciliation: ${KINDS[c.kind].label.toLowerCase()} entries brought in line with the records (${c.difference > 0 ? '+' : ''}${c.difference.toLocaleString()})`,
    performedByName: 'Wallet reconciliation (script)',
  })));
  for (const w of plan) await Wallet.updateOne({ _id: w.walletId }, { $set: { currentBalance: w.balanceAfter } });
  await db.collection('datamigrationruns').insertOne({
    _id: runId, name: RUN_NAME, status: 'APPLIED', finishedAt: new Date(), database: db.databaseName,
    entryIds: created.map(t => t._id),
    balancesBefore: plan.map(w => ({ walletId: w.walletId, balance: w.storedBalance })),
  });
  console.log(`Applied (run ${runId}): ${created.length} reconciliation entr(ies) posted, ${plan.length} wallet balance(s) set. Undo: --undo ${runId}`);
  await mongoose.disconnect();
}

if (require.main === module) {
  main().catch((err) => { console.error(err.message || err); process.exit(1); });
}

module.exports = { planReconciliation, kindOfEntry, effectOn, KINDS };
