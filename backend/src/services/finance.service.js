const mongoose = require('mongoose');
const {
  FinanceIncome,
  FinanceExpense,
  FinanceClosing,
  FinanceCategory,
  Wallet,
  WalletTransaction,
  User,
  Staff,
  HostelRegistration,
} = require('../models');
const { loadCashFlows, sumFlows, FEE_CATEGORY } = require('./financeFlows');
const { pktDateString } = require('./fee.payment.service');

// Voucher no. of an income / expense = its wallet transaction, as the Cash & Bank Book shows it (TX- + last 6 of the id)
const voucherNoOf = (txId) => (txId ? `TX-${String(txId._id || txId).slice(-6).toUpperCase()}` : '');

// Server-side search: category, sub category, description, account, entered by, exact amount, or voucher no.
const searchCondition = (search) => {
  const q = String(search || '').trim();
  if (!q) return null;
  const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const or = ['category', 'subCategory', 'description', 'walletName', 'createdByName'].map(f => ({ [f]: rx }));
  if (/^\d+(\.\d+)?$/.test(q)) or.push({ amount: Number(q) });
  const hex = q.replace(/^tx-?/i, '');
  if (/^[0-9a-f]{1,24}$/i.test(hex)) {
    or.push({ $expr: { $regexMatch: { input: { $ifNull: [{ $toString: '$transactionId' }, ''] }, regex: `${hex}$`, options: 'i' } } });
  }
  return { $or: or };
};

const httpError = (status, message) => Object.assign(new Error(message), { status });
// A flow without its source document, for API responses
const flowView = ({ doc, payment, ...f }) => f;
const exactName = (name) => new RegExp(`^${String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
const recordsOf = (type) => (String(type).toUpperCase() === 'INCOME' ? FinanceIncome : FinanceExpense);
const isApproved = (status) => String(status || '').toUpperCase() === 'APPROVED';

// Validates a manual income / expense and picks only the fields a user may set
async function cleanEntry(data = {}) {
  const amount = Number(data.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw httpError(400, 'Amount must be a number greater than zero.');
  const today = pktDateString(new Date());
  const date = String(data.date || today).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw httpError(400, 'Date must be a valid date (YYYY-MM-DD).');
  if (date > today) throw httpError(400, `Date cannot be in the future (${date}).`);
  const category = String(data.category || '').trim();
  if (!category) throw httpError(400, 'Category is required.');
  if (!data.walletId || !mongoose.isValidObjectId(data.walletId)) throw httpError(400, 'Select an account / wallet.');
  const wallet = await Wallet.findOne({ _id: data.walletId, status: 'ACTIVE' }).lean();
  if (!wallet) throw httpError(400, 'The selected account / wallet is not active or does not exist.');
  return {
    date,
    category,
    subCategory: String(data.subCategory || '').trim(),
    description: String(data.description || '').trim(),
    amount,
    wallet,
  };
}

const DEFAULT_EXPENSE_CATEGORIES = [
  { name: 'Bills', subCategories: ['Electricity Bill', 'Gas Bill', 'Water Bill', 'Internet Bill', 'Telephone Bill', 'Generator Fuel'] },
  { name: 'Payroll', subCategories: ['Teaching Salaries', 'Non-Teaching Salaries', 'Contract Wages', 'Bonuses', 'Payroll Taxes'] },
  { name: 'Operations', subCategories: ['Office Supplies', 'Printing & Stationery', 'Software Subscription', 'Bank Charges', 'Courier'] },
  { name: 'Maintenance', subCategories: ['Building Repair', 'Equipment Repair', 'Vehicle Maintenance', 'Cleaning', 'Security Services'] },
  { name: 'Academic', subCategories: ['Books & Library', 'Lab Consumables', 'Exam Material', 'Training & Workshops', 'Sports Material'] },
  { name: 'StudentWelfare', subCategories: ['Scholarships', 'Events', 'Medical Support', 'Transport Support', 'Meal Support'] },
  { name: 'Hostel', subCategories: ['Hostel Food', 'Hostel Utilities', 'Hostel Maintenance', 'Hostel Supplies'] },
  { name: 'Compliance', subCategories: ['Tax Payment', 'Legal Fee', 'Licensing & NOC', 'Audit Fee', 'Insurance'] },
  { name: 'Miscellaneous', subCategories: ['Donation', 'Emergency', 'Petty Cash', 'Other'] },
  { name: 'Inventory', subCategories: ['Inventory Purchase', 'Inventory Maintenance'] },
  { name: 'Salaries', subCategories: ['Salary Payment'] },
  { name: 'Utility Bills', subCategories: ['Electricity Bill', 'Gas Bill', 'Water Bill', 'Internet Bill', 'Telephone Bill'] },
  { name: 'Supplies', subCategories: ['General Supplies'] },
  { name: 'Other', subCategories: ['Other'] },
];

const DEFAULT_INCOME_CATEGORIES = [
  { name: 'Tuition Fee', subCategories: ['Monthly Tuition', 'Admission Fee', 'Registration Fee'] },
  { name: 'Extra Challan', subCategories: ['Fine', 'Late Fee', 'Lab Fee', 'Library Fee', 'Special Fee'] },
  { name: 'Hostel Challan', subCategories: ['Mess Fee', 'Room Rent', 'Utility Charges'] },
  { name: 'Donation', subCategories: ['General Donation', 'Zakat', 'Alumni Donation', 'Corporate Sponsor'] },
  { name: 'Funding', subCategories: ['Government Grant', 'Trust Fund', 'Research Grant'] },
  { name: 'Revenue', subCategories: ['Canteen Rent', 'Bookshop Rent', 'Uniform Sales', 'Event Revenue'] },
  { name: 'Investments', subCategories: ['Bank Profit', 'Dividends', 'Fixed Deposit Return'] },
  { name: 'Other', subCategories: ['Miscellaneous'] },
];

class FinanceService {
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // INCOME
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  async getIncomes({ dateFrom, dateTo, category, search }) {
    const query = {};
    if (dateFrom || dateTo) query.date = { ...(dateFrom && { $gte: dateFrom }), ...(dateTo && { $lte: dateTo }) };
    if (category && category !== 'all') {
      query.category = category;
    }
    Object.assign(query, searchCondition(search));
    const incomes = await FinanceIncome.find(query).sort({ date: -1 });
    return incomes.map(i => ({ ...i.toObject({ virtuals: true }), voucherNo: voucherNoOf(i.transactionId) }));
  }

  async createIncome(data, userId) {
    const entry = await cleanEntry(data);
    const user = userId ? await User.findById(userId).select('name role designation').lean() : null;

    // Credit the wallet atomically ($inc), then record the transaction and the income
    const wallet = await Wallet.findOneAndUpdate({ _id: entry.wallet._id }, { $inc: { currentBalance: entry.amount } }, { returnDocument: 'after' });
    const walletTx = await WalletTransaction.create({
      transactionType: 'DEPOSIT',
      category: 'OTHER',
      destinationWallet: wallet._id,
      amount: entry.amount,
      date: entry.date,
      sourceCategory: 'FINANCE_INCOME',
      sourceModule: 'Finance Income',
      description: entry.description || `Finance Income: ${entry.category}`,
      performedBy: userId || null,
      performedByName: user ? `${user.name} (${user.designation || (user.role === 'TEACHER' ? 'Teacher' : (user.role || 'Staff'))})` : 'System',
      balanceAfterDestination: wallet.currentBalance,
    });

    return FinanceIncome.create({
      date: entry.date,
      category: entry.category,
      subCategory: entry.subCategory,
      description: entry.description,
      amount: entry.amount,
      walletId: wallet._id,
      walletName: wallet.name,
      transactionId: walletTx._id,
      createdBy: userId || null,
      createdByName: user?.name || 'System',
    });
  }

  async deleteIncome(id, userId) {
    const income = await FinanceIncome.findById(id);
    if (!income) throw httpError(404, 'Income record not found');
    if (income.source) throw httpError(400, `This income was recorded automatically by ${income.source} and cannot be deleted here.`);

    if (income.walletId) {
      const amount = Number(income.amount || 0);
      const wallet = await Wallet.findOneAndUpdate({ _id: income.walletId }, { $inc: { currentBalance: -amount } }, { returnDocument: 'after' });
      if (wallet) {
        const user = userId ? await User.findById(userId).select('name role').lean() : null;
        await WalletTransaction.create({
          transactionType: 'DEPOSIT',
          category: 'OTHER',
          destinationWallet: wallet._id,
          amount: -Math.abs(amount),
          date: pktDateString(new Date()),
          sourceCategory: 'FINANCE_INCOME_REVERSAL',
          sourceModule: 'Finance Income',
          referenceNo: `REV-INC-${income._id.toString().slice(-6)}`,
          description: `Reversal: Income deleted - ${income.category || 'Income'}${income.description ? ` (${income.description})` : ''} reversed from ${wallet.name}`,
          performedBy: userId || null,
          performedByName: user ? `${user.name} (${user.role})` : 'System',
          balanceAfterDestination: wallet.currentBalance,
          isReversal: true,
        });
      }
    }

    return FinanceIncome.findByIdAndDelete(id);
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // EXPENSE
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  async getExpenses({ dateFrom, dateTo, category, subCategory, status, search }) {
    const query = { ...searchCondition(search) };
    if (dateFrom || dateTo) query.date = { ...(dateFrom && { $gte: dateFrom }), ...(dateTo && { $lte: dateTo }) };
    if (category && category !== 'all') query.category = category;
    if (subCategory && subCategory !== 'all') query.subCategory = subCategory;
    if (status && status !== 'all') query.status = { $regex: new RegExp(`^${String(status).replace(/[^a-z]/gi, '')}$`, 'i') };

    const expenses = await FinanceExpense.find(query)
      .populate('approvedBy', 'name role email')
      .populate('rejectedBy', 'name role email')
      .populate('createdBy', 'name role email')
      .populate({ path: 'transactionId', select: 'performedByName performedBy createdAt' })
      .sort({ date: -1, createdAt: -1 });

    return expenses.map((exp) => {
      const obj = exp.toObject ? exp.toObject({ virtuals: true }) : { ...exp };
      const isApproved = String(obj.status || '').toUpperCase() === 'APPROVED';
      const isRejected = String(obj.status || '').toUpperCase() === 'REJECTED';

      // 1. Resolve Approver's Name from DB
      let approvedByName = obj.approvedByName;
      if (!approvedByName && obj.approvedBy && typeof obj.approvedBy === 'object') {
        approvedByName = obj.approvedBy.name;
      }
      if (!approvedByName && obj.transactionId?.performedByName) {
        approvedByName = obj.transactionId.performedByName.replace(/\s*\([^)]*\)$/, '').trim();
      }
      if (!approvedByName && isApproved) {
        approvedByName = 'Administrator';
      }

      // 2. Resolve Approval Timestamp
      const approvedAt =
        obj.approvedAt ||
        (isApproved ? (obj.transactionId?.createdAt || obj.updatedAt || obj.createdAt) : null);

      // 3. Resolve Rejecter's Name from DB
      let rejectedByName = obj.rejectedByName;
      if (!rejectedByName && obj.rejectedBy && typeof obj.rejectedBy === 'object') {
        rejectedByName = obj.rejectedBy.name;
      }
      if (!rejectedByName && isRejected) {
        rejectedByName = 'Administrator';
      }

      // 4. Resolve Rejection Timestamp
      const rejectedAt =
        obj.rejectedAt ||
        (isRejected ? (obj.updatedAt || obj.createdAt) : null);

      // 5. Resolve Creator's Name
      let createdByName = obj.createdByName;
      if (!createdByName && obj.createdBy && typeof obj.createdBy === 'object') {
        createdByName = obj.createdBy.name;
      }

      return {
        ...obj,
        approvedByName: approvedByName || '',
        approvedAt,
        rejectedByName: rejectedByName || '',
        rejectedAt,
        createdByName: createdByName || '',
        voucherNo: voucherNoOf(obj.transactionId),
      };
    });
  }

  async createExpense(data, userId, userName = null) {
    const entry = await cleanEntry(data);
    let creatorName = userName;
    if (userId && !creatorName) creatorName = (await User.findById(userId).select('name').lean())?.name;

    // The wallet is charged only on approval
    return FinanceExpense.create({
      date: entry.date,
      category: entry.category,
      subCategory: entry.subCategory,
      description: entry.description,
      amount: entry.amount,
      walletId: entry.wallet._id,
      walletName: entry.wallet.name,
      transactionId: null,
      status: 'Pending',
      createdBy: userId || null,
      createdByName: creatorName || '',
    });
  }

  async deleteExpense(id, userId) {
    const expense = await FinanceExpense.findById(id);
    if (!expense) throw httpError(404, 'Expense record not found');
    if (expense.source) throw httpError(400, `This expense was recorded automatically by ${expense.source} and cannot be deleted here.`);

    // Only refund if the expense was approved (and so charged)
    if (isApproved(expense.status) && expense.walletId) {
      await this.refundExpense(expense, userId, 'deleted');
    }

    return FinanceExpense.findByIdAndDelete(id);
  }

  // Puts an approved expense's amount back into its wallet with a reversal transaction
  async refundExpense(expense, userId, reason) {
    const amount = Number(expense.amount || 0);
    const wallet = await Wallet.findOneAndUpdate({ _id: expense.walletId }, { $inc: { currentBalance: amount } }, { returnDocument: 'after' });
    if (!wallet) return;
    const user = userId ? await User.findById(userId).select('name role').lean() : null;
    await WalletTransaction.create({
      transactionType: 'EXPENSE',
      category: 'EXPENSE',
      sourceWallet: wallet._id,
      amount: -Math.abs(amount),
      date: pktDateString(new Date()),
      sourceCategory: 'FINANCE_EXPENSE_REVERSAL',
      sourceModule: 'Finance Expense',
      referenceNo: `REV-EXP-${expense._id.toString().slice(-6)}`,
      description: `Reversal: Expense ${reason} - ${expense.category || 'Expense'}${expense.subCategory ? ` (${expense.subCategory})` : ''} refunded to ${wallet.name}`,
      performedBy: userId || null,
      performedByName: user ? `${user.name} (${user.role})` : 'System',
      balanceAfterSource: wallet.currentBalance,
      isReversal: true,
    });
  }

  async approveExpense(id, userId, customWalletId = null, userName = null) {
    const existing = await FinanceExpense.findById(id).lean();
    if (!existing) throw httpError(404, 'Expense not found');
    if (isApproved(existing.status)) return FinanceExpense.findById(id).populate('approvedBy', 'name role email');

    const walletId = customWalletId || existing.walletId;
    const wallet = walletId ? await Wallet.findOne({ _id: walletId, status: 'ACTIVE' }).lean() : null;
    if (!wallet) throw httpError(400, 'Select an active account / wallet to pay this expense from.');

    const u = userId ? await User.findById(userId).select('name role').lean() : null;
    const approverName = u?.name || userName || 'Administrator';

    // Claim the approval first, so two clicks cannot charge the wallet twice
    const expense = await FinanceExpense.findOneAndUpdate(
      { _id: id, status: { $not: /^approved$/i } },
      { $set: { status: 'Approved', approvedBy: userId || null, approvedByName: approverName, approvedAt: new Date(), walletId: wallet._id, walletName: wallet.name } },
      { returnDocument: 'after' }
    );
    if (!expense) return FinanceExpense.findById(id).populate('approvedBy', 'name role email');

    const amount = Number(expense.amount || 0);
    const charged = await Wallet.findOneAndUpdate({ _id: wallet._id }, { $inc: { currentBalance: -amount } }, { returnDocument: 'after' });
    const walletTx = await WalletTransaction.create({
      transactionType: 'EXPENSE',
      category: 'EXPENSE',
      sourceWallet: charged._id,
      amount,
      date: expense.date || pktDateString(new Date()),
      sourceCategory: 'FINANCE_EXPENSE',
      sourceModule: 'Finance Expense',
      description: expense.description || `Finance Expense: ${expense.category}${expense.subCategory ? ' - ' + expense.subCategory : ''}`,
      performedBy: userId || null,
      performedByName: `${approverName} (${u?.role || 'Staff'})`,
      balanceAfterSource: charged.currentBalance,
    });
    expense.transactionId = walletTx._id;
    await expense.save();

    await expense.populate('approvedBy', 'name role email');
    return expense;
  }

  async rejectExpense(id, userId, rejectionReason, userName = null) {
    const existing = await FinanceExpense.findById(id).lean();
    if (!existing) throw httpError(404, 'Expense not found');

    let rejecterName = userName;
    if (userId && !rejecterName) rejecterName = (await User.findById(userId).select('name').lean())?.name;
    rejecterName = rejecterName || 'Administrator';

    // Claim the rejection first; refund only if this call moved it from Approved
    const expense = await FinanceExpense.findOneAndUpdate(
      { _id: id, status: { $not: /^rejected$/i } },
      { $set: { status: 'Rejected', rejectedBy: userId || null, rejectedByName: rejecterName, rejectedAt: new Date(), ...(rejectionReason ? { notes: rejectionReason } : {}) } },
      { returnDocument: 'before' }
    );
    if (expense && isApproved(expense.status) && expense.walletId) {
      await this.refundExpense(expense, userId, 'rejected after approval');
      await FinanceExpense.updateOne({ _id: id }, { $set: { transactionId: null } });
    }

    return FinanceExpense.findById(id).populate('rejectedBy', 'name role email');
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // CLOSINGS & HOLDINGS CHECKPOINT
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  /**
   * Format transaction metadata into clear human-readable origin/destination details
   */
  formatWalletTxDetail(tx, currentWalletId, isOutflow = false) {
    const isTransfer = tx.transactionType === 'CONTRA_TRANSFER' || tx.category === 'TRANSFER';
    const sourceName = tx.sourceWallet?.name || tx.sourceWalletName || '';
    const destName = tx.destinationWallet?.name || tx.destinationWalletName || '';

    let from = '';
    let to = '';

    if (isTransfer) {
      from = sourceName ? `Transfer from ${sourceName}` : 'Transferred from Wallet';
      to = destName ? `Transfer to ${destName}` : 'Transferred to Wallet';
    } else if (tx.transactionType === 'FEE' || tx.category === 'FEE') {
      const studentInfo = [
        tx.studentName ? tx.studentName : 'Student',
        tx.rollNumber ? `(Roll: ${tx.rollNumber})` : '',
        tx.challanNumber ? `[Challan #${tx.challanNumber}]` : '',
        tx.month ? `for ${tx.month}` : '',
      ].filter(Boolean).join(' ');
      from = `Fee Collection: ${studentInfo}`;
      to = destName ? `Treasury (${destName})` : 'Treasury';
    } else if (tx.transactionType === 'HOSTEL_FEE' || tx.category === 'HOSTEL_FEE') {
      const studentInfo = [
        tx.studentName ? tx.studentName : 'Hostel Resident',
        tx.rollNumber ? `(Roll: ${tx.rollNumber})` : '',
        tx.challanNumber ? `[Challan #${tx.challanNumber}]` : '',
      ].filter(Boolean).join(' ');
      from = `Hostel Fee: ${studentInfo}`;
      to = destName ? `Treasury (${destName})` : 'Treasury';
    } else if (tx.transactionType === 'PAYROLL' || tx.category === 'PAYROLL') {
      from = sourceName ? `Treasury (${sourceName})` : 'Treasury';
      to = `Staff Payroll: ${tx.payrollMonth || 'Salaries'} (${tx.staffCount || (tx.staffDetails?.length || 0)} Staff)`;
    } else if (tx.category?.includes('INVENTORY') || tx.transactionType?.includes('INVENTORY')) {
      from = sourceName ? `Treasury (${sourceName})` : 'Treasury';
      to = tx.description ? `Inventory: ${tx.description}` : 'Inventory Expense';
    } else if (tx.category?.includes('HOSTEL_EXPENSE')) {
      from = sourceName ? `Treasury (${sourceName})` : 'Treasury';
      to = tx.description ? `Hostel Expense: ${tx.description}` : 'Hostel Expense';
    } else if (tx.category === 'EXPENSE' || tx.transactionType === 'EXPENSE') {
      from = sourceName ? `Treasury (${sourceName})` : 'Treasury';
      to = tx.description || tx.sourceCategory || 'Operational Expense';
    } else if (tx.transactionType === 'DEPOSIT' || tx.category === 'DEPOSIT') {
      from = tx.source || tx.description || 'Cash / Bank Deposit';
      to = destName ? `Treasury (${destName})` : 'Treasury';
    } else if (tx.transactionType === 'OPENING_BALANCE') {
      from = 'Initial Opening Balance';
      to = destName ? `Treasury (${destName})` : 'Treasury';
    } else if (tx.isReversal || tx.transactionType?.includes('REVERSAL') || tx.category?.includes('REVERSAL')) {
      from = isOutflow ? (sourceName ? `Reversal from ${sourceName}` : 'Reversal Adjustment') : (tx.source || 'Reversal Refund');
      to = isOutflow ? (tx.description || 'Reversal Adjustment') : (destName ? `Treasury (${destName})` : 'Treasury');
    } else {
      from = tx.source || tx.description || (sourceName ? `Wallet: ${sourceName}` : 'External Source');
      to = tx.description || (destName ? `Wallet: ${destName}` : 'External Destination');
    }

    return {
      id: tx._id?.toString() || tx.id,
      date: tx.date || (tx.createdAt ? pktDateString(tx.createdAt) : ''),
      createdAt: tx.createdAt,
      transactionType: tx.transactionType || 'OTHER',
      category: tx.category || 'OTHER',
      amount: Number(tx.amount || 0),
      description: tx.description || '',
      referenceNo: tx.referenceNo || '',
      from,
      to,
      studentName: tx.studentName || '',
      rollNumber: tx.rollNumber || '',
      challanNumber: tx.challanNumber || '',
      payrollMonth: tx.payrollMonth || '',
      staffCount: tx.staffCount || (tx.staffDetails?.length || 0),
      staffDetails: Array.isArray(tx.staffDetails) ? tx.staffDetails : [],
      sourceWalletName: sourceName,
      destinationWalletName: destName,
      performedByName: tx.performedByName || 'System',
    };
  }

  /**
   * Calculate live holdings or exact date / period holdings and changes
   */
  async getClosingDashboard({ date, dateFrom, dateTo } = {}) {
    const targetDate = date || (dateFrom && dateFrom === dateTo ? dateFrom : null);
    const effectiveDateFrom = date || dateFrom;
    const effectiveDateTo = date || dateTo;
    const isFiltered = Boolean(targetDate || effectiveDateFrom || effectiveDateTo);

    const lastClosing = await FinanceClosing.findOne().sort({ createdAt: -1 });
    const lastClosingTime = lastClosing ? (lastClosing.closingDateTime || lastClosing.createdAt) : null;

    const wallets = await Wallet.find({ status: 'ACTIVE' }).sort({ name: 1 });

    // Check if an exact formal closing record exists for the selected date
    let exactClosing = null;
    if (targetDate) {
      exactClosing = await FinanceClosing.findOne({ date: targetDate })
        .sort({ closingDateTime: -1, createdAt: -1 })
        .populate('closedBy', 'name role email');
    }

    // Build transaction date filter
    let periodTxFilter = {};
    if (isFiltered) {
      const or = [];
      const strCond = {};
      if (effectiveDateFrom) strCond.$gte = String(effectiveDateFrom);
      if (effectiveDateTo) strCond.$lte = String(effectiveDateTo);
      or.push({ date: strCond });

      const dateCond = {};
      if (effectiveDateFrom) dateCond.$gte = new Date(`${effectiveDateFrom}T00:00:00.000+05:00`);
      if (effectiveDateTo) dateCond.$lte = new Date(`${effectiveDateTo}T23:59:59.999+05:00`);
      or.push({ date: { $in: [null, ''] }, createdAt: dateCond });

      periodTxFilter = { $or: or };
    } else {
      periodTxFilter = lastClosingTime ? { createdAt: { $gt: lastClosingTime } } : {};
    }

    // Transactions strictly after effectiveDateTo (to calculate historical wallet balance as of that date)
    let afterDateToFilter = null;
    if (effectiveDateTo) {
      afterDateToFilter = {
        $or: [
          { date: { $gt: String(effectiveDateTo) } },
          { date: { $in: [null, ''] }, createdAt: { $gt: new Date(`${effectiveDateTo}T23:59:59.999+05:00`) } },
        ],
      };
    }

    const inflowCategories = {};
    const outflowCategories = {};
    let totalInflows = 0;
    let totalOutflows = 0;
    let totalCurrentHolding = 0;
    let totalLastClosingHolding = 0;
    const walletsCalculated = [];

    for (const wallet of wallets) {
      const liveBalance = Number(wallet.currentBalance || 0);

      // Inflows and outflows in the period
      const inTx = await WalletTransaction.find({
        ...periodTxFilter,
        destinationWallet: wallet._id,
      })
        .populate('sourceWallet', 'name type bankName accountNumber')
        .populate('destinationWallet', 'name type bankName accountNumber')
        .sort({ createdAt: -1 });

      const walletInflow = inTx.reduce((s, tx) => {
        const amt = Number(tx.amount || 0);
        const cat = tx.category || tx.transactionType || 'OTHER';
        inflowCategories[cat] = (inflowCategories[cat] || 0) + amt;
        return s + amt;
      }, 0);

      const outTx = await WalletTransaction.find({
        ...periodTxFilter,
        sourceWallet: wallet._id,
      })
        .populate('sourceWallet', 'name type bankName accountNumber')
        .populate('destinationWallet', 'name type bankName accountNumber')
        .sort({ createdAt: -1 });

      const walletOutflow = outTx.reduce((s, tx) => {
        const amt = Number(tx.amount || 0);
        const cat = tx.category || tx.transactionType || 'OTHER';
        outflowCategories[cat] = (outflowCategories[cat] || 0) + amt;
        return s + amt;
      }, 0);

      totalInflows += walletInflow;
      totalOutflows += walletOutflow;

      // A day is always shown from the current records (a closed day included), so every table agrees
      let balanceAtPeriodEnd = liveBalance;
      if (afterDateToFilter) {
        const afterInTx = await WalletTransaction.find({
          ...afterDateToFilter,
          destinationWallet: wallet._id,
        });
        const afterInflow = afterInTx.reduce((s, tx) => s + Number(tx.amount || 0), 0);

        const afterOutTx = await WalletTransaction.find({
          ...afterDateToFilter,
          sourceWallet: wallet._id,
        });
        const afterOutflow = afterOutTx.reduce((s, tx) => s + Number(tx.amount || 0), 0);

        balanceAtPeriodEnd = liveBalance - afterInflow + afterOutflow;
      }
      totalCurrentHolding += balanceAtPeriodEnd;

      let balanceBefore = 0;
      if (!isFiltered && lastClosing && Array.isArray(lastClosing.walletsSnapshot)) {
        const snap = lastClosing.walletsSnapshot.find(s => s.walletId && s.walletId.toString() === wallet._id.toString());
        if (snap) {
          balanceBefore = Number(snap.balanceAtClosing || 0);
        } else {
          balanceBefore = balanceAtPeriodEnd - walletInflow + walletOutflow;
        }
      } else {
        balanceBefore = balanceAtPeriodEnd - walletInflow + walletOutflow;
      }

      const netChange = walletInflow - walletOutflow;
      totalLastClosingHolding += balanceBefore;

      const formattedInflows = inTx.map(tx => this.formatWalletTxDetail(tx, wallet._id, false));
      const formattedOutflows = outTx.map(tx => this.formatWalletTxDetail(tx, wallet._id, true));

      walletsCalculated.push({
        walletId: wallet._id,
        walletName: wallet.name,
        walletType: wallet.type,
        bankName: wallet.bankName || '',
        accountNumber: wallet.accountNumber || '',
        provider: wallet.provider || '',
        location: wallet.location || '',
        balanceAtLastClosing: balanceBefore,
        inflowsSinceLastClosing: walletInflow,
        outflowsSinceLastClosing: walletOutflow,
        netChange,
        currentBalance: balanceAtPeriodEnd,
        inflows: formattedInflows,
        outflows: formattedOutflows,
      });
    }

    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    // DETAILED CLOSING SECTOR BREAKDOWNS (Fee, Incomes, Payroll, Expenses)
    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    const todayStr = pktDateString(new Date());
    const queryDateFrom = effectiveDateFrom || todayStr;
    const queryDateTo = effectiveDateTo || todayStr;
    const startOfDay = new Date(`${queryDateFrom}T00:00:00.000+05:00`);
    const endOfDay = new Date(`${queryDateTo}T23:59:59.999+05:00`);

    const defaultWallet = wallets.find(w => w.type === 'CASH') || wallets[0] || null;
    const defaultWalletId = defaultWallet ? String(defaultWallet._id) : null;
    const defaultWalletName = defaultWallet ? defaultWallet.name : 'Cash in Hand';

    const flows = await loadCashFlows({ from: queryDateFrom, to: queryDateTo, detail: true });

    // Load Staff records to correctly resolve staff designations for loggedBy and disbursedBy
    const allStaff = await Staff.find({}, 'name email designation empDepartment specialization isTeaching').lean().catch(() => []);
    const staffById = new Map();
    const staffByEmail = new Map();
    const staffByName = new Map();
    for (const s of allStaff) {
      if (s._id) staffById.set(String(s._id), s);
      if (s.email) staffByEmail.set(s.email.toLowerCase().trim(), s);
      if (s.name) staffByName.set(s.name.toLowerCase().trim(), s);
    }

    const formatStaffWithDesignation = (userOrStaff, fallbackName = '') => {
      let name = '';
      let email = '';
      let desig = '';
      let role = '';
      let refId = '';

      if (userOrStaff && typeof userOrStaff === 'object') {
        name = userOrStaff.name || '';
        email = userOrStaff.email || '';
        desig = userOrStaff.designation || '';
        role = userOrStaff.role || '';
        refId = userOrStaff.refId ? String(userOrStaff.refId) : '';
      } else if (typeof userOrStaff === 'string') {
        name = userOrStaff;
      }
      if (!name && fallbackName) name = fallbackName;
      if (!name) return 'Super Admin';

      // Clean existing bracketed tag e.g. "(TEACHER)" or "(STAFF)" from name if present
      let rawName = name;
      const bracketMatch = rawName.match(/^(.*?)\s*\((.*?)\)$/);
      if (bracketMatch) {
        rawName = bracketMatch[1].trim();
        if (!desig) desig = bracketMatch[2].trim();
      }

      // Check Staff document for real designation (from Staff record)
      const staffDoc = (refId && staffById.get(refId)) ||
        (email && staffByEmail.get(email.toLowerCase().trim())) ||
        (rawName && staffByName.get(rawName.toLowerCase().trim()));

      if (staffDoc && staffDoc.designation && staffDoc.designation.trim()) {
        desig = staffDoc.designation.trim();
      } else if (staffDoc?.specialization && staffDoc.specialization.trim()) {
        desig = staffDoc.specialization.trim();
      } else if (desig && desig.toUpperCase() !== 'TEACHER' && desig.toUpperCase() !== 'STAFF') {
        // preserve specific user designation (e.g. "Accountant", "Vice Principal", "Registrar")
      } else if (staffDoc?.empDepartment) {
        desig = staffDoc.empDepartment;
      } else if (role && role.toUpperCase() !== 'TEACHER' && role.toUpperCase() !== 'STAFF') {
        desig = role.replace(/_/g, ' ');
      } else if (desig) {
        desig = desig.charAt(0).toUpperCase() + desig.slice(1).toLowerCase();
      } else if (role) {
        desig = role === 'TEACHER' ? 'Teacher' : (role === 'STAFF' ? 'Staff' : role);
      }

      // Title case if all-caps
      if (desig && desig === desig.toUpperCase() && desig.length > 2) {
        desig = desig.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
      }

      return desig ? `${rawName} (${desig})` : rawName;
    };

    // 1. Fee Collections Breakdown: non-void cash receipts (reversed payments are voided, settlements carry no cash)
    const feeReceipts = flows.filter(f => f.group === 'FEE').map(f => f.doc);
    const feeCollectionDetails = [];

    // Find any missing hostel registrations for external boarders in receipts
    const missingHostelRegIds = [];
    for (const r of feeReceipts) {
      if (r.challanType === 'HostelChallan' && !r.studentId) {
        const regId = r.challanId?.registrationId || r.challanId?.hostelRegistrationId;
        if (regId) missingHostelRegIds.push(String(regId));
      }
    }

    const hostelRegMap = new Map();
    if (missingHostelRegIds.length > 0) {
      const regs = await HostelRegistration.find({ _id: { $in: missingHostelRegIds } })
        .populate('studentId', 'fName lName firstName lastName fatherOrguardian fatherName guardianName rollNumber rollNo')
        .lean()
        .catch(() => []);
      regs.forEach(reg => hostelRegMap.set(String(reg._id), reg));
    }

    // 1A. Process explicit immutable FeePaymentReceipts
    for (const r of feeReceipts) {
      const ch = r.challanId && typeof r.challanId === 'object' ? r.challanId : null;
      const cNo = ch?.challanNo || ch?.challanNumber || r.challanNo || r.sourceChallanNo || '';
      const rId = String(r._id);
      const actualCashPaid = Number(r.amountPaid || 0);

      const reg = (ch?.registrationId && hostelRegMap.get(String(ch.registrationId))) ||
                  (ch?.hostelRegistrationId && hostelRegMap.get(String(ch.hostelRegistrationId))) ||
                  {};
      const st = r.studentId || ch?.studentId || reg?.studentId || {};
      const fName = st.fName || st.firstName || '';
      const lName = st.lName || st.lastName || '';
      const stName = `${fName} ${lName}`.trim() || ch?.studentName || reg?.externalName || 'Student';
      const father = st.fatherOrguardian || st.fatherName || ch?.fatherName || reg?.externalGuardianName || '—';
      const roll = st.rollNumber || st.rollNo || ch?.rollNumber || ch?.hostelRegNumber || reg?.hostelRegNumber || '—';

      const assignedWalletId = r.walletId?._id ? String(r.walletId._id) : (r.walletId ? String(r.walletId) : (ch?.walletId ? String(ch.walletId) : defaultWalletId));
      const assignedWalletName = r.walletId?.name || (r.walletId ? wallets.find(w => String(w._id) === String(r.walletId))?.name : (ch?.walletName || defaultWalletName)) || 'Cash in Hand';

      const challanType = r.challanType || (ch?.challanNumber ? 'HostelChallan' : (ch?.isExtra || ch?.extraFeeType ? 'ExtraChallan' : 'FeeChallan'));
      let entryType = 'Tuition Challan';
      let headsStr = 'Tuition Fee';
      let headsAmount = Number(ch?.headsAmount || 0);
      let baseAmount = Number(ch?.basePayable || ch?.amount || 0);
      let lateFeeFine = Number(r.allocatedToLateFee || ch?.lateFeeAmount || ch?.fineAmount || ch?.lateFeeFine || 0);
      let totalAmount = Number(ch?.totalAmount || ch?.grossAmount || actualCashPaid);

      if (challanType === 'ExtraChallan') {
        entryType = 'Extra Challan';
        headsStr = ch?.title || ch?.description || ch?.extraFeeType || (Array.isArray(ch?.heads) && ch.heads[0]?.name) || 'Extra Fee';
        baseAmount = Number(ch?.amount || ch?.baseAmount || actualCashPaid);
        headsAmount = baseAmount;
        lateFeeFine = Number(r.allocatedToLateFee || ch?.lateFeeFine || 0);
        totalAmount = Number(ch?.totalAmount || (baseAmount + lateFeeFine) || actualCashPaid);
      } else if (challanType === 'HostelChallan') {
        entryType = 'Hostel Challan';
        headsStr = ch?.month ? `Hostel Fee (${ch.month})` : 'Hostel Fee';
        baseAmount = Number(ch?.hostelFee || ch?.amount || actualCashPaid);
        const headsList = Array.isArray(ch?.heads) ? ch.heads : [];
        headsAmount = headsList.reduce((sum, h) => sum + Number(h.amount || 0), 0);
        lateFeeFine = Number(r.allocatedToLateFee || ch?.lateFeeFine || ch?.fineAmount || 0);
        totalAmount = Number(ch?.totalAmount || (baseAmount + headsAmount + lateFeeFine) || actualCashPaid);
      } else if (Array.isArray(ch?.challanHeads) && ch.challanHeads.length > 0) {
        headsStr = ch.challanHeads.map(h => `${h.name || h.headName}: PKR ${Number(h.amount || 0).toLocaleString()}`).join(', ');
      }

      feeCollectionDetails.push({
        id: rId,
        challanNo: cNo || '—',
        receiptNo: r.receiptNo || '—',
        receiptType: r.receiptType || 'DIRECT',
        studentName: stName,
        fatherName: father,
        rollNumber: roll,
        compositeStudent: `${stName} • Father: ${father} • Roll: ${roll}`,
        baseAmount,
        heads: headsStr,
        headsAmount,
        lateFeeFine,
        totalAmount,
        paidAmount: actualCashPaid,
        advanceCreditUsed: Number(r.advanceCreditUsed || 0),
        settledViaArrearsAmount: Number(r.settledViaArrearsAmount || 0),
        type: entryType,
        paymentMode: r.paymentMode || 'Cash',
        walletId: assignedWalletId,
        walletName: assignedWalletName,
        loggedBy: formatStaffWithDesignation(r.recordedBy, r.receivedByName || ch?.receivedByName || ch?.paidBy || 'Super Admin'),
      });
    }

    const totalFeeCollection = feeCollectionDetails.reduce((s, c) => s + c.paidAmount, 0);

    // 2. Other Incomes Breakdown
    const otherIncomeDetails = [];
    const seenIncomeIds = new Set();

    for (const f of flows.filter(x => x.group === 'INCOME')) {
      const inc = f.doc;
      seenIncomeIds.add(f.id);
      otherIncomeDetails.push({
        id: f.id,
        title: inc.description || inc.category || 'Other Revenue',
        category: inc.category || 'Revenue',
        subCategory: inc.subCategory || '',
        source: inc.source || 'Direct Receipt',
        amount: f.amount,
        walletId: f.walletId || defaultWalletId,
        walletName: f.walletName || wallets.find(w => String(w._id) === f.walletId)?.name || defaultWalletName,
        date: f.date,
        remarks: inc.description || inc.remarks || '—',
        loggedBy: formatStaffWithDesignation(null, inc.createdByName || inc.source || 'Super Admin'),
      });
    }

    // Also include any direct non-fee deposit transactions in WalletTransaction
    const directDeposits = await WalletTransaction.find({
      transactionType: 'DEPOSIT',
      amount: { $gt: 0 },
      isReversal: { $ne: true },
      sourceCategory: { $nin: ['CONTRA_TRANSFER', 'TRANSFER', 'FINANCE_INCOME'] },
      $or: [
        { date: { $gte: queryDateFrom, $lte: queryDateTo } },
        { date: { $in: [null, ''] }, createdAt: { $gte: startOfDay, $lte: endOfDay } },
      ],
    })
      .populate('performedBy', 'name role designation email refId')
      .lean()
      .catch(() => []);

    for (const dep of directDeposits) {
      const idStr = String(dep._id);
      if (seenIncomeIds.has(idStr)) continue;
      seenIncomeIds.add(idStr);

      const amt = Number(dep.amount || 0);
      if (amt <= 0) continue;

      const assignedWalletId = dep.destinationWallet ? String(dep.destinationWallet) : defaultWalletId;
      const assignedWalletName = (dep.destinationWallet ? wallets.find(w => String(w._id) === String(dep.destinationWallet))?.name : defaultWalletName) || 'Cash in Hand';

      otherIncomeDetails.push({
        id: idStr,
        title: dep.description || dep.sourceCategory || 'Direct Deposit',
        category: dep.sourceCategory || 'Deposit',
        subCategory: '',
        source: dep.referenceNo || 'Direct Receipt',
        amount: amt,
        walletId: assignedWalletId,
        walletName: assignedWalletName,
        date: dep.date || queryDateFrom,
        remarks: dep.description || '—',
        loggedBy: formatStaffWithDesignation(dep.performedBy, dep.performedByName || 'Super Admin'),
      });
    }

    const totalOtherRevenue = otherIncomeDetails.reduce((s, inc) => s + inc.amount, 0);
    const calculatedTotalIncome = totalFeeCollection + totalOtherRevenue;

    // Group other revenue by category
    const otherIncomeCategoriesMap = {};
    for (const inc of otherIncomeDetails) {
      const cat = inc.category || 'General';
      if (!otherIncomeCategoriesMap[cat]) {
        otherIncomeCategoriesMap[cat] = {
          category: cat,
          totalAmount: 0,
          items: [],
        };
      }
      otherIncomeCategoriesMap[cat].totalAmount += inc.amount;
      otherIncomeCategoriesMap[cat].items.push(inc);
    }
    const otherIncomeCategories = Object.values(otherIncomeCategoriesMap);

    // 3. Payroll / Salaries Breakdown: one row per salary payment made in the period
    const payrollDetails = [];
    for (const f of flows.filter(x => x.group === 'PAYROLL')) {
      const p = f.doc;
      const st = p.staffId || {};
      const staffName = st.name || p.staffName || 'Staff Member';
      const fatherName = st.fatherName || '—';
      const empId = st.staffId || '—';
      payrollDetails.push({
        id: f.id,
        staffName,
        fatherName,
        employeeId: empId,
        compositeStaff: `${staffName} • Father: ${fatherName} • ID: ${empId}`,
        designation: st.designation || p.designation || 'Staff',
        payable: Number(p.currentSalary || p.basicSalary || 0), // the month's salary the net pay was worked out from
        deductions: Number(p.totalDeductions || 0),
        allowance: Number(p.totalAllowances || 0),
        totalAmount: f.amount,
        month: p.month || '',
        walletId: f.walletId || defaultWalletId,
        walletName: f.walletName || wallets.find(w => String(w._id) === f.walletId)?.name || defaultWalletName,
        disbursedBy: formatStaffWithDesignation(null, f.actorName || 'Admin'),
      });
    }

    const totalPayroll = payrollDetails.reduce((s, p) => s + p.totalAmount, 0);

    // 4. Other Expenses Breakdown (approved finance expenses, hostel and inventory spending)
    const otherExpenseDetails = flows.filter(f => ['EXPENSE', 'HOSTEL', 'INVENTORY'].includes(f.group)).map(f => {
      const e = f.doc;
      return {
        id: f.id,
        title: f.description || f.category,
        category: f.category,
        subCategory: f.subCategory,
        voucherNo: e.voucherNo || f.id.slice(-6),
        vendor: e.vendor || e.supplier || e.source || '—',
        amount: f.amount,
        walletId: f.walletId || defaultWalletId,
        walletName: f.walletName || wallets.find(w => String(w._id) === f.walletId)?.name || defaultWalletName,
        remarks: e.description || e.remarks || '—',
        disbursedBy: formatStaffWithDesignation(null, e.approvedByName || e.createdByName || e.performedByName || 'Admin'),
      };
    });

    const totalOtherExpenses = otherExpenseDetails.reduce((s, e) => s + e.amount, 0);
    const calculatedTotalExpense = totalPayroll + totalOtherExpenses;
    const calculatedNetBalance = calculatedTotalIncome - calculatedTotalExpense;

    // Group other expenses by category
    const otherExpenseCategoriesMap = {};
    for (const exp of otherExpenseDetails) {
      const cat = exp.category || 'General';
      if (!otherExpenseCategoriesMap[cat]) {
        otherExpenseCategoriesMap[cat] = {
          category: cat,
          totalAmount: 0,
          items: [],
        };
      }
      otherExpenseCategoriesMap[cat].totalAmount += exp.amount;
      otherExpenseCategoriesMap[cat].items.push(exp);
    }
    const otherExpenseCategories = Object.values(otherExpenseCategoriesMap);

    // 5. Date-Specific Wallet Holdings Breakdown (Strictly Reconciled)
    const walletsDateBreakdown = wallets.map(w => {
      const wId = String(w._id);
      const feeIn = feeCollectionDetails.filter(c => c.walletId === wId).reduce((s, c) => s + c.paidAmount, 0);
      const incIn = otherIncomeDetails.filter(i => i.walletId === wId).reduce((s, i) => s + i.amount, 0);
      const dateInflow = feeIn + incIn;

      const payOut = payrollDetails.filter(p => p.walletId === wId).reduce((s, p) => s + p.totalAmount, 0);
      const expOut = otherExpenseDetails.filter(e => e.walletId === wId).reduce((s, e) => s + e.amount, 0);
      const dateOutflow = payOut + expOut;

      const dateNetBalance = dateInflow - dateOutflow;

      return {
        walletId: wId,
        walletName: w.name,
        walletType: w.type,
        bankName: w.bankName || '',
        accountNumber: w.accountNumber || '',
        location: w.location || '',
        dateInflow,
        dateOutflow,
        dateNetBalance,
        currentBalance: Number(w.currentBalance || 0),
      };
    });

    // Summary tables for Income and Expense
    const incomeSummary = [
      {
        sNo: 1,
        particular: 'Student Fee Collections',
        count: feeCollectionDetails.length,
        amount: totalFeeCollection,
      },
      {
        sNo: 2,
        particular: 'Other Revenue & Direct Receipts',
        count: otherIncomeDetails.length,
        amount: totalOtherRevenue,
      },
    ];

    const expenseSummary = [
      {
        sNo: 1,
        particular: 'Staff Payroll & Salaries',
        count: payrollDetails.length,
        amount: totalPayroll,
      },
      {
        sNo: 2,
        particular: 'Other Operating Expenses',
        count: otherExpenseDetails.length,
        amount: totalOtherExpenses,
      },
    ];

    return {
      isDateFiltered: isFiltered,
      isExactCheckpoint: Boolean(exactClosing),
      selectedDate: targetDate || null,
      filter: {
        date: targetDate || null,
        dateFrom: effectiveDateFrom || null,
        dateTo: effectiveDateTo || null,
      },
      lastClosing: exactClosing ? {
        id: exactClosing._id,
        date: exactClosing.date,
        closingDateTime: exactClosing.closingDateTime || exactClosing.createdAt,
        totalHolding: totalCurrentHolding,
        totalInflows: calculatedTotalIncome,
        totalOutflows: calculatedTotalExpense,
        netChange: calculatedNetBalance,
        closedByName: exactClosing.closedByName || exactClosing.closedBy?.name || 'Admin',
        remarks: exactClosing.remarks || '',
      } : (lastClosing ? {
        id: lastClosing._id,
        date: lastClosing.date,
        closingDateTime: lastClosing.closingDateTime || lastClosing.createdAt,
        totalHolding: lastClosing.totalHolding,
        totalInflows: lastClosing.totalInflows,
        totalOutflows: lastClosing.totalOutflows,
        netChange: lastClosing.netChange,
        closedByName: lastClosing.closedByName || 'Admin',
        remarks: lastClosing.remarks || '',
      } : null),
      wallets: walletsCalculated,
      summary: {
        totalIncome: calculatedTotalIncome,
        totalExpense: calculatedTotalExpense,
        netBalance: calculatedNetBalance,
        totalFeeCollection,
        totalOtherRevenue,
        totalPayroll,
        totalOtherExpenses,
        totalCurrentHolding: wallets.reduce((s, w) => s + Number(w.currentBalance || 0), 0),
        activeWalletsCount: wallets.length,
      },
      totalIncome: calculatedTotalIncome,
      totalExpense: calculatedTotalExpense,
      netBalance: calculatedNetBalance,
      totalFeeCollection,
      totalOtherRevenue,
      totalPayroll,
      totalOtherExpenses,
      incomeSummary,
      expenseSummary,
      feeCollectionDetails,
      otherIncomeDetails,
      otherIncomeCategories,
      payrollDetails,
      otherExpenseDetails,
      otherExpenseCategories,
      walletsDateBreakdown,
    };
  }

  async getClosings({ date, dateFrom, dateTo } = {}) {
    const query = {};
    if (date) {
      query.date = date;
    } else if (dateFrom && dateTo) {
      query.date = { $gte: dateFrom, $lte: dateTo };
    } else if (dateFrom) {
      query.date = { $gte: dateFrom };
    } else if (dateTo) {
      query.date = { $lte: dateTo };
    }
    const closings = await FinanceClosing.find(query)
      .sort({ date: -1, createdAt: -1 })
      .populate('closedBy', 'name role email');

    // Closings are stored checkpoints: never recalculated or rewritten here
    for (const closing of closings) {
      // Backwards compatibility: ensure walletsSnapshot has populated inflows and outflows
      if (Array.isArray(closing.walletsSnapshot)) {
        const needsPop = closing.walletsSnapshot.some(
          w => (!w.inflows || w.inflows.length === 0) && (w.inflowsSinceLastClosing > 0 || w.outflowsSinceLastClosing > 0)
        );
        if (needsPop) {
          const endTime = closing.closingDateTime || closing.createdAt;
          const startTime = closing.previousClosingDate || null;
          const timeFilter = startTime
            ? { createdAt: { $gt: startTime, $lte: endTime } }
            : { createdAt: { $lte: endTime } };

          for (const w of closing.walletsSnapshot) {
            if ((!w.inflows || w.inflows.length === 0) && w.inflowsSinceLastClosing > 0) {
              const inTxs = await WalletTransaction.find({
                ...timeFilter,
                destinationWallet: w.walletId,
              })
                .populate('sourceWallet', 'name type bankName accountNumber')
                .populate('destinationWallet', 'name type bankName accountNumber')
                .sort({ createdAt: -1 });
              w.inflows = inTxs.map(tx => this.formatWalletTxDetail(tx, w.walletId, false));
            }
            if ((!w.outflows || w.outflows.length === 0) && w.outflowsSinceLastClosing > 0) {
              const outTxs = await WalletTransaction.find({
                ...timeFilter,
                sourceWallet: w.walletId,
              })
                .populate('sourceWallet', 'name type bankName accountNumber')
                .populate('destinationWallet', 'name type bankName accountNumber')
                .sort({ createdAt: -1 });
              w.outflows = outTxs.map(tx => this.formatWalletTxDetail(tx, w.walletId, true));
            }
          }
        }
      }
    }

    return closings;
  }

  async createClosing(data, userId) {
    const today = pktDateString(new Date());
    const closingDate = data.date || today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(closingDate)) throw httpError(400, 'Closing date must be a valid date (YYYY-MM-DD).');
    if (closingDate > today) throw httpError(400, `A closing cannot be made for a future date (${closingDate}).`);
    if (await FinanceClosing.exists({ date: closingDate })) {
      throw httpError(400, `A closing checkpoint already exists for ${closingDate}. Duplicate closing for the same date is not allowed.`);
    }

    const [dashboard, previous, user] = await Promise.all([
      this.getClosingDashboard({ date: closingDate }),
      FinanceClosing.findOne({ date: { $lt: closingDate } }).sort({ date: -1, createdAt: -1 }).select('_id closingDateTime createdAt').lean(),
      userId ? User.findById(userId).select('name role').lean() : null,
    ]);

    // Wallet figures come from the wallet ledger as of the closing date (not today's live balance);
    // the income / expense totals come from the shared cash flows of that day
    const walletsSnapshot = (dashboard.wallets || []).map(w => ({
      walletId: w.walletId,
      walletName: w.walletName,
      walletType: w.walletType,
      bankName: w.bankName || '',
      accountNumber: w.accountNumber || '',
      balanceBefore: Number(w.balanceAtLastClosing || 0),
      inflowsSinceLastClosing: Number(w.inflowsSinceLastClosing || 0),
      outflowsSinceLastClosing: Number(w.outflowsSinceLastClosing || 0),
      netChange: Number(w.netChange || 0),
      balanceAtClosing: Number(w.currentBalance || 0),
      inflows: w.inflows || [],
      outflows: w.outflows || [],
    }));

    try {
      return await FinanceClosing.create({
        date: closingDate,
        closingDateTime: new Date(),
        type: 'HOLDINGS_CHECKPOINT',
        previousClosingDate: previous ? (previous.closingDateTime || previous.createdAt) : null,
        previousClosingId: previous ? previous._id : null,
        totalHolding: walletsSnapshot.reduce((s, w) => s + w.balanceAtClosing, 0),
        totalInflows: dashboard.totalIncome,
        totalOutflows: dashboard.totalExpense,
        netChange: dashboard.netBalance,
        walletsSnapshot,
        closedBy: userId || null,
        closedByName: user ? `${user.name} (${user.role})` : 'System Admin',
        remarks: data.remarks || '',
        totalIncome: dashboard.totalIncome,
        totalExpense: dashboard.totalExpense,
        incomeCount: (dashboard.feeCollectionDetails?.length || 0) + (dashboard.otherIncomeDetails?.length || 0),
        expenseCount: (dashboard.payrollDetails?.length || 0) + (dashboard.otherExpenseDetails?.length || 0),
      });
    } catch (err) {
      if (err?.code === 11000) throw httpError(400, `A closing checkpoint already exists for ${closingDate}.`);
      throw err;
    }
  }

  // A closing is an audit record: only its remarks can change
  async updateClosing(id, data = {}) {
    const extra = Object.keys(data).filter(k => k !== 'remarks');
    if (extra.length) throw httpError(400, `Only remarks can be changed on a closing (not ${extra.join(', ')}).`);
    const closing = await FinanceClosing.findByIdAndUpdate(id, { $set: { remarks: String(data.remarks ?? '') } }, { returnDocument: 'after' });
    if (!closing) throw httpError(404, 'Closing not found');
    return closing;
  }

  // Only the latest closing can be deleted (to undo a mistake); older closings are permanent
  async deleteClosing(id) {
    const [closing, latest] = await Promise.all([
      FinanceClosing.findById(id).select('date').lean(),
      FinanceClosing.findOne().sort({ date: -1, createdAt: -1 }).select('_id date').lean(),
    ]);
    if (!closing) throw httpError(404, 'Closing not found');
    if (String(latest._id) !== String(closing._id)) {
      throw httpError(400, `Only the latest closing (${latest.date}) can be deleted. The closing for ${closing.date} is permanent.`);
    }
    return FinanceClosing.findByIdAndDelete(id);
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // IN-BETWEEN DATES FINANCIAL CHANGES LEDGER & ANALYTICS
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  async getFinanceLedger({ dateFrom, dateTo, category, walletId, type }) {
    const audit = {
      FEE: (f) => `Fee receipt ${f.ref}${f.actorName ? ` by ${f.actorName}` : ''}`,
      INCOME: (f) => (f.doc.source ? `Automated ${f.doc.source}` : 'Direct Income'),
      PAYROLL: (f) => `Salary payment${f.actorName ? ` by ${f.actorName}` : ''}`,
      EXPENSE: (f) => `Approved by ${f.doc.approvedByName || 'Administrator'}`,
      HOSTEL: () => 'Hostel module',
      INVENTORY: () => 'Inventory module',
    };
    const flows = (await loadCashFlows({ from: dateFrom || null, to: dateTo || null })).filter((f) =>
      (!type || type === 'all' || (type === 'INCOME') === (f.direction === 'IN')) &&
      (!category || category === 'all' || f.category === category) &&
      (!walletId || walletId === 'all' || f.walletId === String(walletId)));

    const ledger = flows.map((f) => ({
      id: f.id,
      type: f.direction === 'IN' ? 'INCOME' : 'EXPENSE',
      group: f.group,
      date: f.date,
      category: f.category,
      subCategory: f.subCategory,
      description: f.description,
      amount: f.amount,
      walletId: f.walletId,
      walletName: f.walletName,
      status: 'Completed',
      auditText: audit[f.group](f),
      createdAt: f.doc.createdAt,
    })).sort((a, b) => b.date.localeCompare(a.date) || new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

    const incomes = ledger.filter((e) => e.type === 'INCOME');
    const totalIncome = sumFlows(incomes);
    const totalExpense = sumFlows(ledger) - totalIncome;

    return {
      ledger,
      stats: {
        totalIncome,
        totalExpense,
        netBalance: totalIncome - totalExpense,
        incomeCount: incomes.length,
        expenseCount: ledger.length - incomes.length,
        totalTransactions: ledger.length,
      },
    };
  }

  async getAnalytics({ dateFrom, dateTo }) {
    const { stats } = await this.getFinanceLedger({ dateFrom, dateTo });
    const { totalTransactions, ...rest } = stats;
    return rest;
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // FINANCIAL REPORTS: USER CONTRIBUTION, PROFIT & LOSS, ANNUAL P&L
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  async getUserContributionReport({ dateFrom, dateTo, staffId, type }) {
    const eligibleStaffList = await Staff.find({
      isNonTeaching: true,
      isSupportingStaff: { $ne: true }
    }).select('_id staffId name designation email phone isTeaching isNonTeaching').lean();

    const adminUsers = await User.find({
      role: { $in: ['SUPER_ADMIN', 'ADMIN'] }
    }).select('_id name email role').lean();

    const staffMap = new Map();
    const nameToStaffKey = new Map();
    const idToStaffKey = new Map();

    eligibleStaffList.forEach(s => {
      const key = s._id.toString();
      const roleLabel = s.isTeaching ? 'Both (Teaching + Non-Teaching)' : 'Non-Teaching';
      const staffObj = {
        id: key,
        staffId: s.staffId || '',
        name: s.name,
        designation: s.designation || 'Staff',
        roleType: roleLabel,
        totalIncome: 0,
        feeCollections: 0,
        customIncome: 0,
        totalExpense: 0,
        generalExpense: 0,
        boardingExpense: 0,
        inventoryExpense: 0,
        payrollAmount: 0,
        netContribution: 0,
        transactionCount: 0,
      };
      staffMap.set(key, staffObj);
      idToStaffKey.set(key, key);
      if (s.name) nameToStaffKey.set(s.name.trim().toLowerCase(), key);
      if (s.email) nameToStaffKey.set(s.email.trim().toLowerCase(), key);
    });

    adminUsers.forEach(u => {
      const uKey = u._id.toString();
      const matchedKey = (u.name && nameToStaffKey.get(u.name.trim().toLowerCase())) ||
                         (u.email && nameToStaffKey.get(u.email.trim().toLowerCase()));
      if (matchedKey) {
        idToStaffKey.set(uKey, matchedKey);
      } else {
        const staffObj = {
          id: uKey,
          staffId: 'ADMIN',
          name: u.name || 'Administrator',
          designation: u.role === 'SUPER_ADMIN' ? 'Super Admin' : 'Admin',
          roleType: 'Administration',
          totalIncome: 0,
          feeCollections: 0,
          customIncome: 0,
          totalExpense: 0,
          generalExpense: 0,
          boardingExpense: 0,
          inventoryExpense: 0,
          payrollAmount: 0,
          netContribution: 0,
          transactionCount: 0,
        };
        staffMap.set(uKey, staffObj);
        idToStaffKey.set(uKey, uKey);
        if (u.name) nameToStaffKey.set(u.name.trim().toLowerCase(), uKey);
        if (u.email) nameToStaffKey.set(u.email.trim().toLowerCase(), uKey);
      }
    });

    const resolveStaffKey = (userRef, nameRef, refId) => {
      for (const ref of [userRef, refId]) {
        if (!ref) continue;
        const strId = ref._id ? ref._id.toString() : ref.toString();
        if (idToStaffKey.has(strId)) return idToStaffKey.get(strId);
      }
      if (nameRef) {
        const cleanName = String(nameRef).replace(/\s*\([^)]*\)$/, '').trim().toLowerCase();
        if (nameToStaffKey.has(cleanName)) return nameToStaffKey.get(cleanName);
      }
      return null;
    };

    // Payroll is paid by the institution, not created by a staff member, so it is not attributed here
    const flows = (await loadCashFlows({ from: dateFrom || null, to: dateTo || null, detail: true }))
      .filter((f) => f.group !== 'PAYROLL');
    const bucket = { FEE: 'feeCollections', INCOME: 'customIncome', EXPENSE: 'generalExpense', HOSTEL: 'boardingExpense', INVENTORY: 'inventoryExpense' };
    const moduleName = { FEE: 'Fee Receipt', INCOME: 'Custom Income', EXPENSE: 'Finance Expense', HOSTEL: 'Hostel Expense', INVENTORY: 'Inventory Expense' };

    // Entries whose recorder is not a listed staff member / admin go to one "not linked" row, so totals match the records
    const unlinked = {
      id: 'unlinked', staffId: '', name: 'Not linked to a staff record', designation: '—', roleType: '—',
      totalIncome: 0, feeCollections: 0, customIncome: 0, totalExpense: 0, generalExpense: 0, boardingExpense: 0,
      inventoryExpense: 0, payrollAmount: 0, netContribution: 0, transactionCount: 0,
    };

    const itemized = flows.map((f) => {
      const isIncome = f.direction === 'IN';
      const sKey = resolveStaffKey(f.actorId, f.actorName, f.doc?.recordedBy?.refId);
      const staff = (sKey ? staffMap.get(sKey) : null) || unlinked;
      if (staff) {
        staff[isIncome ? 'totalIncome' : 'totalExpense'] += f.amount;
        staff[bucket[f.group]] += f.amount;
        staff.netContribution += isIncome ? f.amount : -f.amount;
        staff.transactionCount += 1;
      }
      return {
        id: f.id,
        date: f.date,
        staffId: staff.id,
        staffName: staff === unlinked ? (f.actorName || 'Not recorded') : staff.name,
        type: isIncome ? 'INCOME' : 'EXPENSE',
        category: f.group === 'FEE' ? 'Fee Collection' : f.category,
        sourceModule: moduleName[f.group],
        referenceNo: f.ref || f.id.slice(-6),
        description: f.description || f.category,
        amount: f.amount,
        paymentMode: f.doc?.paymentMode || 'Bank/Wallet',
        walletName: f.walletName,
      };
    });

    let finalStaffBreakdown = Array.from(staffMap.values());
    if (unlinked.transactionCount) finalStaffBreakdown.push(unlinked);
    if (staffId && staffId !== 'all') {
      finalStaffBreakdown = finalStaffBreakdown.filter(s => s.id === staffId || s.staffId === staffId);
    }

    let finalItemized = itemized;
    if (staffId && staffId !== 'all') {
      finalItemized = finalItemized.filter(i => i.staffId === staffId);
    }
    if (type && type !== 'all') {
      finalItemized = finalItemized.filter(i => i.type.toUpperCase() === type.toUpperCase());
    }

    finalItemized.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    finalStaffBreakdown.sort((a, b) => b.netContribution - a.netContribution);

    const totalIncomeBrought = finalStaffBreakdown.reduce((s, st) => s + st.totalIncome, 0);
    const totalExpenseCreated = finalStaffBreakdown.reduce((s, st) => s + st.totalExpense, 0);

    return {
      summary: {
        totalIncomeBrought,
        totalExpenseCreated,
        netContribution: totalIncomeBrought - totalExpenseCreated,
        activeStaffCount: finalStaffBreakdown.filter(s => s !== unlinked && s.transactionCount > 0).length,
        totalEligibleStaff: finalStaffBreakdown.filter(s => s !== unlinked).length,
      },
      staffBreakdown: finalStaffBreakdown,
      itemizedTransactions: finalItemized,
    };
  }

  async getProfitLossReport({ dateFrom, dateTo }) {
    const flows = await loadCashFlows({ from: dateFrom || null, to: dateTo || null });
    const sum = (pred) => sumFlows(flows, pred);
    const isIn = (f) => f.direction === 'IN';

    const regularFeeTotal = sum((f) => f.group === 'FEE' && f.category === FEE_CATEGORY.FeeChallan);
    const extraFeeTotal = sum((f) => f.group === 'FEE' && f.category === FEE_CATEGORY.ExtraChallan);
    const hostelFeeTotal = sum((f) => f.group === 'FEE' && f.category === FEE_CATEGORY.HostelChallan);
    const customIncomeTotal = sum((f) => f.group === 'INCOME');
    const totalRevenue = sum(isIn);

    const generalExpenseTotal = sum((f) => f.group === 'EXPENSE');
    const boardingExpenseTotal = sum((f) => f.group === 'HOSTEL');
    const inventoryExpenseTotal = sum((f) => f.group === 'INVENTORY');
    const payrollTotal = sum((f) => f.group === 'PAYROLL');
    const totalExpenses = sum((f) => !isIn(f));

    const netProfit = totalRevenue - totalExpenses;
    const marginPercentage = totalRevenue > 0 ? Number(((netProfit / totalRevenue) * 100).toFixed(2)) : 0;

    const byCategory = (group) => Array.from(flows.filter((f) => f.group === group).reduce((m, f) => {
      m.set(f.category, (m.get(f.category) || 0) + f.amount);
      return m;
    }, new Map()).entries()).map(([category, amount]) => ({ category, amount }));

    const inflowBreakdown = [
      { category: 'Regular Tuition & Academic Fees', amount: regularFeeTotal },
      { category: 'Hostel / Boarding Fees', amount: hostelFeeTotal },
      { category: 'Extra Challan Fees', amount: extraFeeTotal },
      ...byCategory('INCOME'),
    ].filter(x => x.amount !== 0);

    const outflowBreakdown = [
      { category: 'Staff Payroll & Salaries', amount: payrollTotal },
      { category: 'Boarding & Hostel Operations', amount: boardingExpenseTotal },
      { category: 'Inventory & Supplies', amount: inventoryExpenseTotal },
      ...byCategory('EXPENSE'),
    ].filter(x => x.amount !== 0);

    const dateMap = new Map();
    for (const f of flows) {
      if (!dateMap.has(f.date)) dateMap.set(f.date, { date: f.date, revenue: 0, expense: 0, net: 0 });
      const row = dateMap.get(f.date);
      if (isIn(f)) row.revenue += f.amount;
      else row.expense += f.amount;
      row.net = row.revenue - row.expense;
    }
    const timeseries = Array.from(dateMap.values()).sort((a, b) => a.date.localeCompare(b.date));

    return {
      period: { dateFrom: dateFrom || '', dateTo: dateTo || '' },
      kpis: {
        totalRevenue,
        totalExpenses,
        netProfit,
        marginPercentage,
      },
      inflows: {
        regularFees: regularFeeTotal,
        extraFees: extraFeeTotal,
        hostelFees: hostelFeeTotal,
        customIncome: customIncomeTotal,
        total: totalRevenue,
        breakdownByCategory: inflowBreakdown,
      },
      outflows: {
        generalExpenses: generalExpenseTotal,
        boardingExpenses: boardingExpenseTotal,
        inventoryExpenses: inventoryExpenseTotal,
        payrolls: payrollTotal,
        total: totalExpenses,
        breakdownByCategory: outflowBreakdown,
      },
      timeseries,
    };
  }

  async getAnnualProfitLossReport({ startYear, endYear, selectedYear }) {
    const curYear = Number(pktDateString(new Date()).slice(0, 4));
    const sYr = parseInt(startYear) || (curYear - 3);
    const eYr = parseInt(endYear) || curYear;
    const targetYear = parseInt(selectedYear) || curYear;

    const flows = await loadCashFlows({ from: `${sYr}-01-01`, to: `${eYr}-12-31` });

    const yearlyData = {};
    for (let y = sYr; y <= eYr; y++) {
      yearlyData[y] = {
        year: y,
        revenue: 0,
        expense: 0,
        netProfit: 0,
        marginPercentage: 0,
        yoyGrowth: null,
        fees: 0,
        customIncome: 0,
        payroll: 0,
        generalExpense: 0,
        boardingExpense: 0,
        inventoryExpense: 0,
      };
    }

    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const monthlyBreakdown = monthNames.map((name, i) => ({
      month: name,
      monthIndex: i + 1,
      year: targetYear,
      revenue: 0,
      expense: 0,
      netProfit: 0,
      margin: 0
    }));

    const groupField = { FEE: 'fees', INCOME: 'customIncome', PAYROLL: 'payroll', EXPENSE: 'generalExpense', HOSTEL: 'boardingExpense', INVENTORY: 'inventoryExpense' };
    for (const f of flows) {
      const y = Number(f.date.slice(0, 4));
      const row = yearlyData[y];
      if (!row) continue;
      const side = f.direction === 'IN' ? 'revenue' : 'expense';
      row[side] += f.amount;
      row[groupField[f.group]] += f.amount;
      if (y === targetYear) monthlyBreakdown[Number(f.date.slice(5, 7)) - 1][side] += f.amount;
    }

    const yearlyComparison = Object.values(yearlyData).sort((a, b) => a.year - b.year);

    yearlyComparison.forEach((row, idx) => {
      row.netProfit = row.revenue - row.expense;
      row.marginPercentage = row.revenue > 0 ? Number(((row.netProfit / row.revenue) * 100).toFixed(2)) : 0;
      if (idx > 0) {
        const prevRev = yearlyComparison[idx - 1].revenue;
        row.yoyGrowth = prevRev > 0 ? Number((((row.revenue - prevRev) / prevRev) * 100).toFixed(1)) : null; // null: no base year to compare
      } else {
        row.yoyGrowth = null;
      }
    });

    monthlyBreakdown.forEach(m => {
      m.netProfit = m.revenue - m.expense;
      m.margin = m.revenue > 0 ? Number(((m.netProfit / m.revenue) * 100).toFixed(1)) : 0;
    });

    return {
      selectedYear: targetYear,
      availableYears: yearlyComparison.map(y => y.year),
      yearlyComparison,
      monthlyBreakdown,
    };
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // CATEGORIES & SUB-CATEGORIES
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  async seedDefaultCategories() {
    const count = await FinanceCategory.countDocuments();
    if (count > 0) return;

    const docs = [];
    for (const item of DEFAULT_EXPENSE_CATEGORIES) {
      docs.push({
        type: 'EXPENSE',
        name: item.name,
        subCategories: item.subCategories || [],
        isDefault: true,
        isActive: true,
      });
    }
    for (const item of DEFAULT_INCOME_CATEGORIES) {
      docs.push({
        type: 'INCOME',
        name: item.name,
        subCategories: item.subCategories || [],
        isDefault: true,
        isActive: true,
      });
    }
    if (docs.length > 0) {
      await FinanceCategory.insertMany(docs, { ordered: false }).catch(() => {});
    }
  }

  async getCategories({ type } = {}) {
    await this.seedDefaultCategories();
    const query = { isActive: true };
    if (type) {
      query.type = type.toUpperCase();
    }
    return FinanceCategory.find(query).sort({ isDefault: -1, name: 1 });
  }

  async createCategory({ type, name, description = '', subCategories = [] }) {
    if (!type || !['INCOME', 'EXPENSE'].includes(type.toUpperCase())) {
      throw new Error('Valid category type (INCOME or EXPENSE) is required');
    }
    if (!name || !name.trim()) {
      throw new Error('Category name is required');
    }

    const cleanType = type.toUpperCase();
    const cleanName = name.trim();

    const existing = await FinanceCategory.findOne({
      type: cleanType,
      name: exactName(cleanName)
    });
    if (existing) {
      throw new Error(`Category "${cleanName}" already exists for ${cleanType}`);
    }

    const cleanSubCategories = Array.isArray(subCategories)
      ? [...new Set(subCategories.map(s => String(s).trim()).filter(Boolean))]
      : [];

    return FinanceCategory.create({
      type: cleanType,
      name: cleanName,
      description: description ? description.trim() : '',
      subCategories: cleanSubCategories,
      isDefault: false,
      isActive: true,
    });
  }

  async updateCategory(id, { name, description, subCategories }) {
    const category = await FinanceCategory.findById(id);
    if (!category) {
      throw new Error('Category not found');
    }
    let renamedFrom = null;

    if (name && name.trim() && name.trim().toLowerCase() !== category.name.toLowerCase()) {
      const duplicate = await FinanceCategory.findOne({
        _id: { $ne: id },
        type: category.type,
        name: exactName(name.trim())
      });
      if (duplicate) {
        throw new Error(`Category "${name.trim()}" already exists for ${category.type}`);
      }
      renamedFrom = category.name;
      category.name = name.trim();
    }

    if (description !== undefined) {
      category.description = description ? description.trim() : '';
    }

    if (Array.isArray(subCategories)) {
      category.subCategories = [...new Set(subCategories.map(s => String(s).trim()).filter(Boolean))];
    }

    await category.save();
    // Records store the category by name: rename them too, so reports and filters keep them together
    if (renamedFrom) await recordsOf(category.type).updateMany({ category: renamedFrom }, { $set: { category: category.name } });
    return category;
  }

  async deleteCategory(id) {
    const category = await FinanceCategory.findById(id);
    if (!category) {
      throw new Error('Category not found');
    }
    if (category.isDefault) {
      throw new Error('Cannot delete a system default category. You can modify its sub-categories instead.');
    }
    const used = await recordsOf(category.type).countDocuments({ category: category.name });
    if (used) throw httpError(400, `"${category.name}" is used by ${used} record(s). Rename it instead, or move those records to another category first.`);

    await FinanceCategory.findByIdAndDelete(id);
    return { success: true, message: 'Category deleted successfully' };
  }

  async addSubCategory(id, { name }) {
    if (!name || !name.trim()) {
      throw new Error('Sub-category name is required');
    }
    const category = await FinanceCategory.findById(id);
    if (!category) {
      throw new Error('Category not found');
    }

    const cleanSub = name.trim();
    const exists = (category.subCategories || []).some(
      s => s.toLowerCase() === cleanSub.toLowerCase()
    );
    if (exists) {
      throw new Error(`Sub-category "${cleanSub}" already exists in ${category.name}`);
    }

    category.subCategories.push(cleanSub);
    await category.save();
    return category;
  }

  async updateSubCategory(id, { oldName, newName }) {
    if (!oldName || !newName || !newName.trim()) {
      throw new Error('Both old and new sub-category names are required');
    }
    const category = await FinanceCategory.findById(id);
    if (!category) {
      throw new Error('Category not found');
    }

    const cleanNew = newName.trim();
    const index = (category.subCategories || []).findIndex(
      s => s.toLowerCase() === oldName.trim().toLowerCase()
    );
    if (index === -1) {
      throw new Error(`Sub-category "${oldName}" not found in ${category.name}`);
    }

    const storedOld = category.subCategories[index];
    category.subCategories[index] = cleanNew;
    category.subCategories = [...new Set(category.subCategories)];
    await category.save();
    await recordsOf(category.type).updateMany({ category: category.name, subCategory: storedOld }, { $set: { subCategory: cleanNew } });
    return category;
  }

  async deleteSubCategory(id, subName) {
    if (!subName || !subName.trim()) {
      throw new Error('Sub-category name is required');
    }
    const category = await FinanceCategory.findById(id);
    if (!category) {
      throw new Error('Category not found');
    }

    const stored = (category.subCategories || []).find(s => s.toLowerCase() === subName.trim().toLowerCase());
    const used = stored ? await recordsOf(category.type).countDocuments({ category: category.name, subCategory: stored }) : 0;
    if (used) throw httpError(400, `"${stored}" is used by ${used} record(s). Rename it instead, or move those records first.`);
    category.subCategories = (category.subCategories || []).filter(
      s => s.toLowerCase() !== subName.trim().toLowerCase()
    );
    await category.save();
    return category;
  }
}

module.exports = new FinanceService();
