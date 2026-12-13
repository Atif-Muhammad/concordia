// One source of truth for money that actually moved in a date range (cash basis), used by every
// finance screen and report so their totals agree:
//   IN  FEE        non-void FeePaymentReceipt cash (fee, extra and hostel challans; settlements carry 0 cash)
//   IN  INCOME     FinanceIncome
//   OUT PAYROLL    each Payroll.payments[] entry on its payment date (legacy rows without payments: paidAmount on paymentDate)
//   OUT EXPENSE    FinanceExpense with status Approved (any case); pending and rejected never moved money
//   OUT HOSTEL     HostelExpense, plus HostelInventory bought as an expense
//   OUT INVENTORY  InventoryExpense, plus InventoryItem bought as an expense
// Dates are Pakistan calendar days (YYYY-MM-DD). from/to are optional and inclusive.
const {
  FeePaymentReceipt,
  FinanceIncome,
  FinanceExpense,
  Payroll,
  HostelExpense,
  HostelInventory,
  InventoryExpense,
  InventoryItem,
} = require('../models');
const { pktDateString } = require('./fee.payment.service');

const FEE_CATEGORY = { FeeChallan: 'Tuition Fee', ExtraChallan: 'Extra Challan', HostelChallan: 'Hostel Challan' };

const dayOf = (v) => {
  if (!v) return '';
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '' : pktDateString(d);
};
const inRange = (day, from, to) => Boolean(day) && (!from || day >= from) && (!to || day <= to);
const strRange = (from, to) => {
  const r = {};
  if (from) r.$gte = from;
  if (to) r.$lte = to;
  return Object.keys(r).length ? r : null;
};
const instantRange = (from, to) => {
  const r = {};
  if (from) r.$gte = new Date(`${from}T00:00:00.000+05:00`);
  if (to) r.$lte = new Date(`${to}T23:59:59.999+05:00`);
  return Object.keys(r).length ? r : null;
};
const idStr = (v) => (v ? String(v._id || v) : null);

// Payments of one payroll row that fall in the range, as { id, amount, date, walletId, walletName, actorName }.
function payrollPayments(p, from, to) {
  const list = Array.isArray(p.payments) && p.payments.length
    ? p.payments.map((pay, idx) => ({
        id: String(pay.id || idx),
        amount: Number(pay.amount || 0),
        date: dayOf(pay.paymentDate) || dayOf(pay.paidAt),
        walletId: idStr(pay.walletId),
        walletName: pay.walletName || '',
        actorName: pay.paidByName || '',
        mode: pay.paymentMethod || pay.paidBy || '',
      }))
    : [{
        id: 'legacy',
        amount: Number(p.paidAmount || 0),
        date: dayOf(p.paymentDate) || (p.month ? `${p.month}-01` : ''), // legacy rows without a payment date: the payroll month
        walletId: idStr(p.paidFromWallet?.walletId),
        walletName: p.paidFromWallet?.walletName || '',
        actorName: '',
        mode: p.paidBy || '',
      }];
  return list.filter((x) => x.amount !== 0 && inRange(x.date, from, to));
}

const where = (field, range, extra = {}) => (range ? { ...extra, [field]: range } : extra);

/**
 * @param {{from?: string, to?: string, detail?: boolean}} opts detail populates receipts for itemized screens
 * @returns {Promise<Array<{id, direction: 'IN'|'OUT', group, category, subCategory, date, amount, walletId,
 *   walletName, actorId, actorName, ref, description, doc}>>}
 */
async function loadCashFlows({ from = null, to = null, detail = false } = {}) {
  const sRange = strRange(from, to);
  const tRange = instantRange(from, to);

  const receiptQuery = FeePaymentReceipt.find(where('paidDate', tRange, { status: { $ne: 'VOID' }, amountPaid: { $gt: 0 } }))
    .populate('walletId', 'name type')
    .populate('recordedBy', 'name role designation email refId')
    .lean();
  if (detail) {
    receiptQuery
      .populate('challanId')
      .populate('studentId', 'fName lName firstName lastName fatherOrguardian fatherName guardianName rollNumber rollNo');
  }

  const payrollQuery = tRange
    ? {
        $or: [
          { 'payments.paymentDate': sRange },
          { 'payments.paidAt': tRange },
          { 'payments.0': { $exists: false }, paidAmount: { $gt: 0 }, paymentDate: tRange },
          { 'payments.0': { $exists: false }, paidAmount: { $gt: 0 }, paymentDate: null, month: strRange(from && from.slice(0, 7), to && to.slice(0, 7)) },
        ],
      }
    : { paidAmount: { $gt: 0 } };

  const [receipts, incomes, expenses, payrolls, hostelExpenses, hostelInventory, inventoryExpenses, inventoryItems] = await Promise.all([
    receiptQuery,
    FinanceIncome.find(where('date', sRange)).lean(),
    FinanceExpense.find(where('date', sRange, { status: { $regex: /^approved$/i } })).lean(),
    Payroll.find(payrollQuery).populate('staffId', 'name fatherName staffId designation department').lean(),
    HostelExpense.find(where('date', sRange)).lean(),
    HostelInventory.find({ isExpense: true, expenseAmount: { $gt: 0 } }).populate('transactionId', 'date').lean(),
    InventoryExpense.find(where('date', sRange)).lean(),
    InventoryItem.find(where('purchaseDate', sRange, { isExpense: true, expenseAmount: { $gt: 0 } })).lean(),
  ]);

  const flows = [];
  const push = (f) => {
    if (!Number(f.amount) || !inRange(f.date, from, to)) return;
    flows.push({ subCategory: '', ref: '', description: '', walletName: '', actorId: null, actorName: '', ...f, amount: Number(f.amount) });
  };

  for (const r of receipts) {
    push({
      id: String(r._id), direction: 'IN', group: 'FEE', category: FEE_CATEGORY[r.challanType] || 'Tuition Fee',
      date: dayOf(r.paidDate), amount: r.amountPaid, walletId: idStr(r.walletId), walletName: r.walletId?.name || '',
      actorId: idStr(r.recordedBy), actorName: r.recordedBy?.name || '', ref: r.receiptNo || '',
      description: `Fee receipt ${r.receiptNo || ''}`.trim(), doc: r,
    });
  }
  for (const i of incomes) {
    push({
      id: String(i._id), direction: 'IN', group: 'INCOME', category: i.category || 'Other', subCategory: i.subCategory || '',
      date: dayOf(i.date), amount: i.amount, walletId: idStr(i.walletId), walletName: i.walletName || '',
      actorId: idStr(i.createdBy), actorName: i.createdByName || '', description: i.description || '', doc: i,
    });
  }
  for (const p of payrolls) {
    const staffName = p.staffId?.name || 'Staff Member';
    payrollPayments(p, from, to).forEach((pay) => push({
      id: `${p._id}:${pay.id}`, direction: 'OUT', group: 'PAYROLL', category: 'Payroll', subCategory: p.month || '',
      date: pay.date, amount: pay.amount, walletId: pay.walletId, walletName: pay.walletName, actorName: pay.actorName,
      ref: p.month || '', description: `Salary ${p.month || ''} - ${staffName}`, payment: pay, doc: p,
    }));
  }
  for (const e of expenses) {
    push({
      id: String(e._id), direction: 'OUT', group: 'EXPENSE', category: e.category || 'Other', subCategory: e.subCategory || '',
      date: dayOf(e.date), amount: e.amount, walletId: idStr(e.walletId), walletName: e.walletName || '',
      actorId: idStr(e.createdBy), actorName: e.createdByName || '', description: e.description || '', doc: e,
    });
  }
  for (const e of hostelExpenses) {
    push({
      id: String(e._id), direction: 'OUT', group: 'HOSTEL', category: 'Hostel', subCategory: e.category || '',
      date: dayOf(e.date), amount: e.amount, walletId: idStr(e.walletId), walletName: e.walletName || '',
      actorId: idStr(e.createdBy), actorName: e.createdByName || '', description: e.description || e.title || 'Hostel expense', doc: e,
    });
  }
  for (const h of hostelInventory) {
    push({
      id: String(h._id), direction: 'OUT', group: 'HOSTEL', category: 'Hostel', subCategory: 'Inventory purchase',
      date: dayOf(h.transactionId?.date) || dayOf(h.createdAt), amount: h.expenseAmount, walletId: idStr(h.walletId),
      walletName: h.walletName || '', description: `Hostel inventory: ${h.itemName || ''}`.trim(), doc: h,
    });
  }
  for (const e of inventoryExpenses) {
    push({
      id: String(e._id), direction: 'OUT', group: 'INVENTORY', category: 'Inventory', subCategory: e.expenseType || '',
      date: dayOf(e.date), amount: e.amount, walletId: idStr(e.walletId), walletName: e.walletName || '',
      actorId: idStr(e.createdBy), actorName: e.createdByName || '', description: e.description || 'Inventory expense', doc: e,
    });
  }
  for (const it of inventoryItems) {
    push({
      id: String(it._id), direction: 'OUT', group: 'INVENTORY', category: 'Inventory', subCategory: 'Purchase',
      date: dayOf(it.purchaseDate), amount: it.expenseAmount, walletId: idStr(it.walletId), walletName: it.walletName || '',
      description: `Inventory purchase: ${it.itemName || ''}`.trim(), doc: it,
    });
  }

  return flows.sort((a, b) => a.date.localeCompare(b.date));
}

const sumFlows = (flows, pred = () => true) => flows.reduce((s, f) => (pred(f) ? s + f.amount : s), 0);

module.exports = { loadCashFlows, sumFlows, payrollPayments, dayOf, inRange, FEE_CATEGORY };
