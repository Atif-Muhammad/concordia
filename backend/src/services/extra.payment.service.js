/**
 * extra.payment.service.js — Extra challan payments on the item-level flow (same rules as fee challans).
 *
 * An extra challan has no tuition: its items are the late fee, each fee head and ad-hoc heads.
 * Payment order (same as fee challans, without tuition):
 *   1. arrears: older carried-forward extra challans, oldest first, each paid into ITS OWN items
 *   2. late fee (as of the payment date; frozen after the first payment)
 *   3. fee heads by priority -> 4. ad-hoc heads
 * Extra challans keep no advance credit, so a payment larger than what is due is refused.
 *
 * Every rupee lands on exactly one item (ExtraChallanLine) and is recorded in an immutable
 * ExtraFeePayment, so reports read billed / paid / pending per head directly. Reversal never deletes.
 */

const mongoose = require('mongoose');
const fp = require('./fee.payment.service');

const { PaymentError, pendingOf, sortLines, allocateInOrder, buildArrearsChain, computeLateFee, pktDay, DEFAULT_HEAD_PRIORITY } = fp;

const OPEN_STATUSES = new Set(['PENDING', 'PARTIAL', 'OVERDUE']);
const CARRIED_STATUSES = new Set(['SUPERSEDED', 'SETTLED']);
const HEAD_KINDS = new Set(['HEAD', 'CUSTOM_HEAD']);
const models = () => require('../models');
const idOf = (v) => (v && typeof v === 'object' ? String(v._id || v.id || '') : String(v || ''));
const sumBy = (items, fn) => items.reduce((s, x) => s + fn(x), 0);

/** Whole, non-negative stored amount or an integrity error (never rounded silently). */
function storedWhole(value, label, challanNo) {
  const n = value === undefined || value === null || value === '' ? 0 : Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new PaymentError('INTEGRITY_AMOUNT', `Extra challan ${challanNo || ''} has an invalid ${label} (${value}).`, 409);
  }
  return n;
}

function wholeInput(value, label) {
  const n = value === undefined || value === null || value === '' ? 0 : Number(value);
  if (!Number.isInteger(n) || n < 0) throw new PaymentError('INVALID_AMOUNT', `${label} must be a whole, non-negative amount.`);
  return n;
}

/** Late fee rate for extra challans (its own setting, else the fee rate). */
const extraLateFeeRate = (settings) => Number(settings?.extraChallanLateFee ?? 0) || Number(settings?.lateFeeRatePerDay ?? 0);

// ---------------------------------------------------------------------------------------------
// PURE PART
// ---------------------------------------------------------------------------------------------

/**
 * Items of an extra challan, in payment order (sequence 10, 20, ...). The challan's discount is placed
 * on its heads in payment order (never on the late fee).
 */
function buildExtraLines(challan, { headPriorityById = new Map(), lateFee } = {}) {
  const no = challan.challanNo;
  const byKey = new Map();
  const add = (line) => {
    const existing = byKey.get(line.lineKey);
    if (existing) existing.billed += line.billed;
    else byKey.set(line.lineKey, line);
  };
  const late = lateFee !== undefined ? storedWhole(lateFee, 'late fee', no) : storedWhole(challan.lateFeeFine, 'late fee', no);
  add({ lineKey: 'LATE_FEE', kind: 'LATE_FEE', headId: null, name: 'Late Fee Fine', priority: null, billed: late, discount: 0, paid: 0 });

  let headsTotal = 0;
  for (const h of challan.heads || []) {
    const amount = storedWhole(h.amount, `head "${h.name}"`, no);
    headsTotal += amount;
    if (amount === 0) continue;
    const name = String(h.name || h.headName || 'Fee Head').trim();
    const headId = h.headId ? idOf(h.headId) : '';
    if (headId) {
      const priority = headPriorityById.has(headId) ? headPriorityById.get(headId) : DEFAULT_HEAD_PRIORITY;
      add({ lineKey: `HEAD:${headId}`, kind: 'HEAD', headId, name, priority, billed: amount, discount: 0, paid: 0 });
    } else {
      add({ lineKey: `CUSTOM:${name.toLowerCase()}`, kind: 'CUSTOM_HEAD', headId: null, name, priority: null, billed: amount, discount: 0, paid: 0 });
    }
  }
  const amount = storedWhole(challan.amount, 'amount', no);
  if ((challan.heads || []).length > 0 && amount !== headsTotal) {
    throw new PaymentError('INTEGRITY_HEADS', `Extra challan ${no}: amount (${amount}) does not match its heads (${headsTotal}).`, 409);
  }
  if ((challan.heads || []).length === 0 && amount > 0) {
    add({ lineKey: 'CUSTOM:extra charges', kind: 'CUSTOM_HEAD', headId: null, name: 'Extra Charges', priority: null, billed: amount, discount: 0, paid: 0 });
  }

  const lines = sortLines([...byKey.values()]).map((l, i) => ({ ...l, sequence: (i + 1) * 10 }));
  let discount = storedWhole(challan.discount, 'discount', no);
  const headsBilled = sumBy(lines.filter(l => HEAD_KINDS.has(l.kind)), l => l.billed);
  if (discount > headsBilled) {
    throw new PaymentError('INTEGRITY_DISCOUNT', `Extra challan ${no} has a discount (${discount}) larger than its heads (${headsBilled}).`, 409);
  }
  for (const l of lines) {
    if (discount === 0) break;
    if (!HEAD_KINDS.has(l.kind)) continue;
    const take = Math.min(l.billed, discount);
    l.discount = take;
    discount -= take;
  }
  return lines;
}

/** Money an extra challan already holds for its own items: cash pays its arrears first; later settlements are its own. */
function extraMoneySplit(challan) {
  const no = challan.challanNo;
  const paid = storedWhole(challan.paidAmount, 'paid amount', no);
  const settledLater = storedWhole(challan.settledViaArrearsAmount, 'settled via arrears', no);
  const arrears = storedWhole(challan.arrearsAmount, 'arrears', no);
  const arrearsPaid = Math.min(arrears, paid);
  return { arrearsPaid, ownMoney: paid - arrearsPaid + settledLater };
}

/** Items of an extra challan paid under the old flow, with the money it holds placed in payment order. */
function materializeExtraLines(challan, options = {}) {
  const lines = buildExtraLines(challan, options);
  const { lines: filled, leftover } = allocateInOrder(lines, extraMoneySplit(challan).ownMoney);
  return { lines: filled, legacyExcess: leftover };
}

function deriveStatus(lines, { carriedForward = false } = {}) {
  const pending = sumBy(lines, pendingOf);
  if (carriedForward) return pending === 0 ? 'SETTLED' : 'SUPERSEDED';
  return pending === 0 ? 'PAID' : 'PARTIAL';
}

/** Legacy extra challan fields (read by existing screens) kept consistent with the items. */
function projectExtraLegacy(challan, lines, { cash, status }) {
  const no = challan.challanNo;
  const heads = lines.filter(l => HEAD_KINDS.has(l.kind));
  const amount = sumBy(heads, l => l.billed);
  const discount = sumBy(heads, l => l.discount || 0);
  const late = lines.find(l => l.kind === 'LATE_FEE')?.billed || 0;
  const arrears = storedWhole(challan.arrearsAmount, 'arrears', no);
  return {
    amount,
    discount,
    lateFeeFine: late,
    totalAmount: Math.max(0, amount + arrears + late - discount),
    paidAmount: storedWhole(challan.paidAmount, 'paid amount', no) + cash,
    status,
  };
}

const toAllocation = (challan, { line, amount }, isArrears) => ({
  challanId: idOf(challan),
  challanNo: challan.challanNo || '',
  lineId: idOf(line._id),
  lineKey: line.lineKey,
  kind: line.kind,
  headId: line.headId ? idOf(line.headId) : null,
  name: line.name,
  isArrears,
  amount,
});

/**
 * Plans one payment on an extra challan. Pure.
 * @param {Object} input - { challan, lines, olderChallans, expectedArrearsPending, cash, paidDate, now, lateFeeRatePerDay, hasPriorPayment }
 */
function planExtraPayment(input) {
  const { challan } = input;
  if (!challan) throw new PaymentError('CHALLAN_NOT_FOUND', 'Challan not found.', 404);
  const no = challan.challanNo;
  const status = String(challan.status || '').toUpperCase();
  if (status === 'VOID') throw new PaymentError('CHALLAN_VOID', `Challan ${no} is void.`, 409);
  if (status === 'PAID') throw new PaymentError('CHALLAN_PAID', `Challan ${no} is already fully paid.`, 409);
  if (CARRIED_STATUSES.has(status)) {
    throw new PaymentError('CHALLAN_CARRIED_FORWARD', `Challan ${no} was carried forward to a newer extra challan; take the payment on the latest challan.`, 409);
  }
  if (!OPEN_STATUSES.has(status)) throw new PaymentError('CHALLAN_STATUS', `Challan ${no} has an unknown status (${challan.status}).`, 409);

  const cash = wholeInput(input.cash, 'Payment amount');
  if (cash === 0) throw new PaymentError('INVALID_AMOUNT', 'Enter a payment amount.');
  if (!input.now) throw new PaymentError('INVALID_DATE', 'Current time is required.');
  if (input.paidDate === undefined || input.paidDate === null || input.paidDate === '') {
    throw new PaymentError('INVALID_DATE', 'Payment date is required.');
  }
  const paidDay = pktDay(input.paidDate);
  if (paidDay > pktDay(input.now)) throw new PaymentError('INVALID_DATE', 'Payment date cannot be in the future.');
  if (challan.createdAt && paidDay < pktDay(challan.createdAt)) {
    throw new PaymentError('INVALID_DATE', 'Payment date cannot be before the challan was created.');
  }

  const rootLines = (input.lines || []).map(l => ({ ...l }));
  if (rootLines.length === 0) throw new PaymentError('INTEGRITY_NO_LINES', `Challan ${no} has no items.`, 409);
  const older = (input.olderChallans || []).map(o => ({ challan: o.challan, lines: (o.lines || []).map(l => ({ ...l })) }));
  for (const l of [...rootLines, ...older.flatMap(o => o.lines)]) {
    if (!l._id) throw new PaymentError('INTEGRITY_LINE', `Line ${l.lineKey} has no id.`, 409);
    if (pendingOf(l) < 0) throw new PaymentError('INTEGRITY_LINE', `Line ${l.lineKey} is over-paid.`, 409);
  }
  const arrearsPending = sumBy(older, o => sumBy(o.lines, pendingOf));
  if (input.expectedArrearsPending !== undefined && input.expectedArrearsPending !== arrearsPending) {
    throw new PaymentError(
      'INTEGRITY_ARREARS_MISMATCH',
      `Challan ${no} shows ${input.expectedArrearsPending} arrears owed, but its older extra challans have ${arrearsPending} unpaid. Payment blocked until the records are reconciled.`,
      409,
      { expected: input.expectedArrearsPending, found: arrearsPending }
    );
  }

  // Late fee: set at the first payment (as of the payment date), frozen afterwards
  const lateLine = rootLines.find(l => l.kind === 'LATE_FEE');
  let lateFeeAsOfPayment = lateLine ? lateLine.billed : 0;
  if (lateLine && !input.hasPriorPayment) {
    lateFeeAsOfPayment = computeLateFee({ dueDate: challan.dueDate, ratePerDay: input.lateFeeRatePerDay, asOf: input.paidDate });
    if (lateFeeAsOfPayment < (lateLine.paid || 0)) {
      throw new PaymentError('INTEGRITY_LATE_FEE', `Late fee already paid (${lateLine.paid}) exceeds the late fee as of the payment date.`, 409);
    }
    lateLine.billed = lateFeeAsOfPayment;
  }

  const due = sumBy(rootLines, pendingOf) + arrearsPending;
  if (due === 0) throw new PaymentError('NOTHING_DUE', `Nothing is due on challan ${no}.`, 409);
  if (cash > due) {
    throw new PaymentError('OVERPAYMENT_NOT_ALLOWED', `Only ${due} is due on extra challan ${no}; extra challans do not keep advance credit.`, 400, { due });
  }

  let pool = cash;
  const allocations = [];
  const olderResults = older.map(({ challan: oc, lines }) => {
    const { lines: updated, placed, leftover } = allocateInOrder(lines, pool);
    pool = leftover;
    for (const p of placed) allocations.push(toAllocation(oc, p, true));
    return { challanId: idOf(oc), challanNo: oc.challanNo, lines: updated, allocated: sumBy(placed, p => p.amount), status: deriveStatus(updated, { carriedForward: true }) };
  });
  const rootResult = allocateInOrder(rootLines, pool);
  for (const p of rootResult.placed) allocations.push(toAllocation(challan, p, false));
  const newStatus = deriveStatus(rootResult.lines);
  const own = (kinds) => sumBy(allocations.filter(a => !a.isArrears && kinds.includes(a.kind)), a => a.amount);

  return {
    challanId: idOf(challan),
    challanNo: no,
    cash,
    lateFeeAsOfPayment,
    allocations,
    root: { lines: rootResult.lines, status: newStatus, legacy: projectExtraLegacy(challan, rootResult.lines, { cash, status: newStatus }) },
    olderChallans: olderResults.filter(r => r.allocated > 0),
    breakdown: {
      arrears: sumBy(allocations.filter(a => a.isArrears), a => a.amount),
      lateFee: own(['LATE_FEE']),
      heads: own(['HEAD', 'CUSTOM_HEAD']),
    },
  };
}

/** Plans reversing one posted extra payment. Pure. Newest first; not after the challan was carried forward. */
function planExtraReversal(input) {
  const { payment, challan } = input;
  if (!payment) throw new PaymentError('PAYMENT_NOT_FOUND', 'Payment not found.', 404);
  if (payment.status === 'REVERSED') throw new PaymentError('ALREADY_REVERSED', `Payment ${payment.paymentNo} is already reversed.`, 409);
  if (payment.migratedFromLegacy) throw new PaymentError('LEGACY_PAYMENT', `Payment ${payment.paymentNo} was recorded before the item-level flow and cannot be reversed here.`, 409);
  const reason = String(input.reason || '').trim();
  if (!reason) throw new PaymentError('REASON_REQUIRED', 'A reason is required to reverse a payment.');
  if (!challan) throw new PaymentError('CHALLAN_NOT_FOUND', 'Challan not found.', 404);
  if ((input.laterPaymentNos || []).length > 0) {
    throw new PaymentError('LATER_PAYMENTS_EXIST', `Reverse the newer payment(s) on these challans first: ${input.laterPaymentNos.join(', ')}.`, 409, { laterPayments: input.laterPaymentNos });
  }
  const status = String(challan.status || '').toUpperCase();
  if (status === 'VOID') throw new PaymentError('CHALLAN_VOID', `Challan ${challan.challanNo} is void.`, 409);
  if (CARRIED_STATUSES.has(status) || challan.supersededBy) {
    throw new PaymentError('CHALLAN_CARRIED_FORWARD', `Challan ${challan.challanNo} was already carried forward to a newer challan; this payment can no longer be reversed.`, 409);
  }

  const rootLines = (input.lines || []).map(l => ({ ...l }));
  const older = (input.olderChallans || []).map(o => ({ challan: o.challan, lines: (o.lines || []).map(l => ({ ...l })) }));
  const byId = new Map([...rootLines, ...older.flatMap(o => o.lines)].map(l => [idOf(l._id), l]));
  const released = new Map();
  for (const a of payment.allocations || []) {
    const line = byId.get(idOf(a.lineId));
    if (!line) throw new PaymentError('INTEGRITY_LINE', `Item ${a.lineKey} of payment ${payment.paymentNo} no longer exists.`, 409);
    if ((line.paid || 0) < a.amount) throw new PaymentError('INTEGRITY_LINE', `Item ${a.lineKey} has less paid (${line.paid}) than this payment placed on it (${a.amount}).`, 409);
    line.paid -= a.amount;
    if (a.isArrears) released.set(idOf(a.challanId), (released.get(idOf(a.challanId)) || 0) + a.amount);
  }
  const cash = payment.cashAmount || 0;
  const remainingPaid = storedWhole(challan.paidAmount, 'paid amount', challan.challanNo) - cash;
  if (remainingPaid < 0) throw new PaymentError('INTEGRITY_AMOUNTS', `Challan ${challan.challanNo} shows less paid than this payment recorded.`, 409);
  const pending = sumBy(rootLines, pendingOf);
  let newStatus;
  if (pending === 0) newStatus = 'PAID';
  else if (rootLines.some(l => (l.paid || 0) > 0) || remainingPaid > 0) newStatus = 'PARTIAL';
  else newStatus = challan.dueDate && pktDay(input.now) > pktDay(challan.dueDate) ? 'OVERDUE' : 'PENDING';

  return {
    paymentId: idOf(payment),
    paymentNo: payment.paymentNo,
    reason,
    cash,
    root: { lines: rootLines, status: newStatus, legacy: projectExtraLegacy(challan, rootLines, { cash: -cash, status: newStatus }) },
    olderChallans: older.map(o => ({
      challanId: idOf(o.challan), challanNo: o.challan.challanNo, lines: o.lines,
      released: released.get(idOf(o.challan)) || 0, status: deriveStatus(o.lines, { carriedForward: true }),
    })),
  };
}

/** Spreads `amount` (positive settle / negative release) over the challan's arrearAllocations, oldest first. */
function shiftArrearsSettled(allocs, amount) {
  const out = (allocs || []).map(a => ({ ...(a.toObject ? a.toObject() : a) }));
  let rem = amount;
  const list = rem >= 0 ? out : [...out].reverse();
  for (const a of list) {
    if (rem === 0) break;
    const settled = Number(a.amountSettled || 0);
    if (rem > 0) {
      const take = Math.min(Math.max(0, Number(a.amountCarriedForward || 0) - settled), rem);
      a.amountSettled = settled + take;
      rem -= take;
    } else {
      const give = Math.min(settled, -rem);
      a.amountSettled = settled - give;
      rem += give;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// WRITER
// ---------------------------------------------------------------------------------------------

async function headPriorities(session = null) {
  const { FeeHead } = models();
  const q = FeeHead.find({}).select('priority');
  const heads = await (session ? q.session(session) : q).lean();
  return new Map(heads.map(h => [String(h._id), Number.isInteger(h.priority) ? h.priority : DEFAULT_HEAD_PRIORITY]));
}

/** Loads an extra challan, its arrears chain and their items (unsaved documents for challans without items). */
async function loadExtraContext(challanId, session) {
  const { ExtraChallan, ExtraChallanLine } = models();
  const root = await ExtraChallan.findById(challanId).session(session).lean();
  if (!root) throw new PaymentError('CHALLAN_NOT_FOUND', 'Challan not found.', 404);
  const byId = new Map([[String(root._id), root]]);
  let frontier = [root];
  while (frontier.length > 0) {
    const ids = [...new Set(frontier.flatMap(c => (c.arrearAllocations || []).map(a => idOf(a.sourceChallanId)).filter(Boolean)))].filter(id => !byId.has(id));
    if (ids.length === 0) break;
    const found = await ExtraChallan.find({ _id: { $in: ids } }).session(session).lean();
    for (const c of found) byId.set(String(c._id), c);
    frontier = found;
  }
  const chain = buildArrearsChain(root, byId);
  const all = [root, ...chain];
  const stored = await ExtraChallanLine.find({ challanId: { $in: all.map(c => c._id) } }).session(session);
  const docsByChallan = new Map(all.map(c => [String(c._id), []]));
  for (const d of stored) docsByChallan.get(String(d.challanId)).push(d);
  let priorities = null;
  const linesFor = async (c) => {
    const docs = docsByChallan.get(String(c._id));
    if (docs.length > 0) return docs;
    if (!priorities) priorities = await headPriorities(session);
    const { lines } = materializeExtraLines(c, { headPriorityById: priorities });
    return lines.map(l => new ExtraChallanLine({ ...l, challanId: c._id, studentId: c.studentId }));
  };
  const rootDocs = await linesFor(root);
  const olderDocs = [];
  for (const c of chain) olderDocs.push({ challan: c, docs: await linesFor(c) });
  return { root, chain, rootDocs, olderDocs };
}

const asPlain = (doc) => {
  const o = doc.toObject({ virtuals: false });
  return { ...o, _id: String(o._id), headId: o.headId ? String(o.headId) : null };
};

const PKT_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' });
const pad = (n) => String(n).padStart(6, '0');
const isDuplicateKey = (err, field) => err && (err.code === 11000 || err.code === 11001) && (!field || Object.keys(err.keyPattern || err.keyValue || {}).includes(field));

async function userNameOf(reqUser) {
  const { User } = models();
  const user = reqUser?.id && mongoose.Types.ObjectId.isValid(String(reqUser.id))
    ? await User.findById(reqUser.id).select('name').lean()
    : null;
  return user?.name || reqUser?.name || 'System';
}

const conflictError = () => new PaymentError('CONFLICT', 'This challan was changed by someone else while saving. Please reload and try again.', 409);
const isConflict = (err) => err instanceof mongoose.Error.VersionError || err?.errorLabels?.includes?.('TransientTransactionError') || err?.code === 112;

/**
 * Takes a payment on an extra challan.
 * @param {Object} request - { challanId, requestKey, cash, paidDate, paymentMode, walletId, remarks }
 * @param {Object} reqUser
 * @param {Object} [options] - { now, failAfterWrites }
 */
async function payExtraChallan(request, reqUser, options = {}) {
  const { ExtraFeePayment, FeeSettings } = models();
  const now = options.now || new Date();
  const requestKey = String(request.requestKey || '').trim();
  if (requestKey.length < 8 || requestKey.length > 100) {
    throw new PaymentError('REQUEST_KEY_REQUIRED', 'A payment request key (8-100 characters) is required.');
  }
  if (!mongoose.Types.ObjectId.isValid(String(request.challanId || ''))) throw new PaymentError('CHALLAN_NOT_FOUND', 'Challan not found.', 404);
  const existing = await ExtraFeePayment.findOne({ requestKey }).lean();
  if (existing) return { duplicate: true, payment: existing };

  await fp.assertTransactionsSupported();
  const cash = wholeInput(request.cash, 'Payment amount');
  if (cash > 0 && !request.walletId) throw new PaymentError('WALLET_REQUIRED', 'Select the account the cash was received into.');
  const settings = (await FeeSettings.findOne().lean()) || {};
  const userName = await userNameOf(reqUser);

  try {
    let result;
    await mongoose.connection.transaction(async (session) => {
      result = await writeExtraPayment({ request: { ...request, requestKey, cash }, settings, now, reqUser, userName, session, failAfterWrites: options.failAfterWrites });
    });
    return result;
  } catch (err) {
    if (isDuplicateKey(err, 'requestKey')) {
      const first = await ExtraFeePayment.findOne({ requestKey }).lean();
      if (first) return { duplicate: true, payment: first };
    }
    if (isConflict(err)) throw conflictError();
    throw err;
  }
}

async function writeExtraPayment({ request, settings, now, reqUser, userName, session, failAfterWrites }) {
  const { ExtraChallan, ExtraFeePayment, Counter, FeePaymentReceipt, Student, Wallet, WalletTransaction } = models();
  const { root, rootDocs, olderDocs } = await loadExtraContext(request.challanId, session);
  const hasPriorPayment = Number(root.paidAmount || 0) > 0 ||
    Boolean(await ExtraFeePayment.exists({ challanId: root._id, status: 'POSTED' }).session(session));
  const { arrearsPaid } = extraMoneySplit(root);

  const plan = planExtraPayment({
    challan: root,
    lines: rootDocs.map(asPlain),
    olderChallans: olderDocs.map(o => ({ challan: o.challan, lines: o.docs.map(asPlain) })),
    expectedArrearsPending: storedWhole(root.arrearsAmount, 'arrears', root.challanNo) - arrearsPaid,
    cash: request.cash,
    paidDate: request.paidDate,
    now,
    lateFeeRatePerDay: extraLateFeeRate(settings),
    hasPriorPayment,
  });

  const planned = new Map([...plan.root.lines, ...plan.olderChallans.flatMap(o => o.lines)].map(l => [String(l._id), l]));
  for (const doc of [...rootDocs, ...olderDocs.flatMap(o => o.docs)]) {
    const p = planned.get(String(doc._id));
    if (p) {
      doc.billed = p.billed;
      doc.discount = p.discount || 0;
      doc.paid = p.paid;
    }
    if (doc.isNew || doc.isModified()) await doc.save({ session });
  }

  const paymentNo = `EXP-${pad(await Counter.next('extraFeePayment', session))}`;
  const paidDate = new Date(request.paidDate);
  const student = await Student.findById(root.studentId).select('fName lName rollNumber').session(session).lean();
  const studentName = student ? `${student.fName || ''} ${student.lName || ''}`.trim() : '';

  const wallet = await Wallet.findOneAndUpdate(
    { _id: request.walletId, status: 'ACTIVE' },
    { $inc: { currentBalance: plan.cash } },
    { session, returnDocument: 'after' }
  );
  if (!wallet) throw new PaymentError('WALLET_NOT_FOUND', 'The selected account does not exist or is inactive.');
  const [walletTx] = await WalletTransaction.create([{
    transactionType: 'FEE', category: 'FEE', destinationWallet: wallet._id, amount: plan.cash,
    date: PKT_DATE.format(paidDate), month: '',
    referenceNo: root.challanNo, challanId: root._id, challanNumber: root.challanNo,
    studentName, rollNumber: student?.rollNumber || '', paymentMode: request.paymentMode || 'Cash',
    sourceModule: 'Extra Challan',
    description: request.remarks || `Extra fee collection for Challan #${root.challanNo} - ${studentName} [${paymentNo}]`,
    performedBy: reqUser?.id || null, performedByName: userName, balanceAfterDestination: wallet.currentBalance,
  }], { session });

  const rootUpdate = await ExtraChallan.updateOne(
    { _id: root._id, updatedAt: root.updatedAt },
    {
      $set: {
        ...plan.root.legacy,
        arrearAllocations: shiftArrearsSettled(root.arrearAllocations, plan.breakdown.arrears),
        paidDate,
        paymentMode: request.paymentMode || 'Cash',
        receivedBy: reqUser?.id || null,
        receivedByName: userName,
        paidBy: userName,
        walletId: wallet._id,
        walletName: wallet.name,
        ...(request.remarks !== undefined ? { remarks: String(request.remarks) } : {}),
      },
    },
    { session }
  );
  if (rootUpdate.matchedCount !== 1) throw conflictError();

  const touched = new Map(plan.olderChallans.map(o => [o.challanId, o]));
  for (const { challan: oc } of olderDocs) {
    const t = touched.get(String(oc._id));
    if (!t) continue;
    const res = await ExtraChallan.updateOne(
      { _id: oc._id, updatedAt: oc.updatedAt },
      { $set: { status: t.status, settledByChallanId: root._id, settledByChallanNo: root.challanNo }, $inc: { settledViaArrearsAmount: t.allocated } },
      { session }
    );
    if (res.matchedCount !== 1) throw new PaymentError('CONFLICT', `Challan ${oc.challanNo} was changed while saving. Please reload and try again.`, 409);
  }

  const [receipt] = await FeePaymentReceipt.create([{
    receiptNo: `REC-EXT-${pad(await Counter.next('feeReceipt', session))}`,
    challanType: 'ExtraChallan', challanId: root._id, studentId: root.studentId,
    amountPaid: plan.cash, walletId: wallet._id, paymentMode: request.paymentMode || 'Cash', paidDate,
    recordedBy: reqUser?.id || null,
    allocatedToArrears: plan.breakdown.arrears, allocatedToLateFee: plan.breakdown.lateFee,
    allocatedToHeads: plan.breakdown.heads, allocatedToTuition: 0, excessCredited: 0, advanceCreditUsed: 0,
    receiptType: 'DIRECT',
    remarks: `${paymentNo}${request.remarks ? ` - ${request.remarks}` : ''}`,
  }], { session });
  const arrearsReceiptIds = [];
  for (const o of plan.olderChallans) {
    const oc = olderDocs.find(x => String(x.challan._id) === o.challanId).challan;
    const [r] = await FeePaymentReceipt.create([{
      receiptNo: `REC-EXT-${pad(await Counter.next('feeReceipt', session))}`,
      challanType: 'ExtraChallan', challanId: oc._id, studentId: root.studentId, receiptType: 'ARREARS_SETTLEMENT',
      amountPaid: 0, settledViaArrearsAmount: o.allocated, sourceChallanId: root._id, sourceChallanNo: root.challanNo,
      paymentMode: 'Arrears Transfer', paidDate, recordedBy: reqUser?.id || null,
      remarks: `Settled via arrears on Extra Challan #${root.challanNo} (${paymentNo})`,
    }], { session });
    arrearsReceiptIds.push(r._id);
  }

  const [payment] = await ExtraFeePayment.create([{
    paymentNo, requestKey: request.requestKey,
    challanId: root._id, challanNo: root.challanNo, studentId: root.studentId,
    cashAmount: plan.cash, lateFeeAsOfPayment: plan.lateFeeAsOfPayment, allocations: plan.allocations,
    paidDate, paymentMode: request.paymentMode || 'Cash',
    walletId: wallet._id, walletTransactionId: walletTx._id, legacyReceiptId: receipt._id, arrearsReceiptIds,
    remarks: request.remarks || '', recordedBy: reqUser?.id || null, recordedByName: userName,
  }], { session });

  if (failAfterWrites) await failAfterWrites();
  return { duplicate: false, payment: payment.toObject(), challanStatus: plan.root.status, breakdown: plan.breakdown };
}

/** Reverses one posted extra payment (newest first). Nothing is deleted. */
async function reverseExtraPayment(paymentId, reason, reqUser, options = {}) {
  if (!mongoose.Types.ObjectId.isValid(String(paymentId || ''))) throw new PaymentError('PAYMENT_NOT_FOUND', 'Payment not found.', 404);
  await fp.assertTransactionsSupported();
  const now = options.now || new Date();
  const userName = await userNameOf(reqUser);
  try {
    let result;
    await mongoose.connection.transaction(async (session) => {
      result = await writeExtraReversal({ paymentId, reason, reqUser, userName, now, session, failAfterWrites: options.failAfterWrites });
    });
    return result;
  } catch (err) {
    if (isConflict(err)) throw conflictError();
    throw err;
  }
}

async function writeExtraReversal({ paymentId, reason, reqUser, userName, now, session, failAfterWrites }) {
  const { ExtraChallan, ExtraChallanLine, ExtraFeePayment, FeePaymentReceipt, Wallet, WalletTransaction } = models();
  const payment = await ExtraFeePayment.findById(paymentId).session(session);
  if (!payment) throw new PaymentError('PAYMENT_NOT_FOUND', 'Payment not found.', 404);
  const challan = await ExtraChallan.findById(payment.challanId).session(session).lean();
  const touchedIds = [...new Set([String(payment.challanId), ...payment.allocations.map(a => String(a.challanId))])];
  const others = await ExtraFeePayment.find({
    _id: { $ne: payment._id }, status: 'POSTED',
    $or: [{ challanId: { $in: touchedIds } }, { 'allocations.challanId': { $in: touchedIds } }],
  }).session(session).lean();
  const isNewer = (o) => new Date(o.createdAt) > new Date(payment.createdAt) ||
    (+new Date(o.createdAt) === +new Date(payment.createdAt) && String(o._id) > String(payment._id));
  const olderIds = touchedIds.filter(id => id !== String(payment.challanId));
  const lineDocs = await ExtraChallanLine.find({ challanId: { $in: touchedIds } }).session(session);
  const olderChallans = olderIds.length > 0 ? await ExtraChallan.find({ _id: { $in: olderIds } }).session(session).lean() : [];
  const linesOf = (id) => lineDocs.filter(d => String(d.challanId) === id).map(asPlain);

  const plan = planExtraReversal({
    payment: payment.toObject(), challan,
    lines: linesOf(String(payment.challanId)),
    olderChallans: olderChallans.map(c => ({ challan: c, lines: linesOf(String(c._id)) })),
    laterPaymentNos: others.filter(isNewer).map(o => o.paymentNo),
    reason, now,
  });

  const planned = new Map([...plan.root.lines, ...plan.olderChallans.flatMap(o => o.lines)].map(l => [String(l._id), l]));
  for (const doc of lineDocs) {
    const p = planned.get(String(doc._id));
    if (p && p.paid !== doc.paid) {
      doc.paid = p.paid;
      await doc.save({ session });
    }
  }

  let reversalTx = null;
  if (plan.cash > 0 && payment.walletId) {
    const wallet = await Wallet.findOneAndUpdate({ _id: payment.walletId }, { $inc: { currentBalance: -plan.cash } }, { session, returnDocument: 'after' });
    if (!wallet) throw new PaymentError('WALLET_NOT_FOUND', 'The account this payment was received into no longer exists.', 409);
    [reversalTx] = await WalletTransaction.create([{
      transactionType: 'FEE_REVERSAL', category: 'FEE_REVERSAL', isReversal: true, destinationWallet: wallet._id, amount: -plan.cash,
      date: PKT_DATE.format(now), referenceNo: `REV-${payment.paymentNo}`, challanId: challan._id, challanNumber: challan.challanNo,
      paymentMode: payment.paymentMode || 'Reversal', sourceCategory: 'FEE_REVERSAL', sourceModule: 'Extra Challan',
      description: `Reversal of ${payment.paymentNo} on Extra Challan #${challan.challanNo}: ${plan.reason}`,
      performedBy: reqUser?.id || null, performedByName: userName, balanceAfterDestination: wallet.currentBalance,
    }], { session });
  }

  const arrearsReleased = sumBy(plan.olderChallans, o => o.released);
  const lastPaid = await ExtraFeePayment.findOne({ challanId: challan._id, status: 'POSTED', _id: { $ne: payment._id } })
    .sort({ paidDate: -1 }).session(session).lean();
  const res = await ExtraChallan.updateOne(
    { _id: challan._id, updatedAt: challan.updatedAt },
    {
      $set: {
        ...plan.root.legacy,
        arrearAllocations: shiftArrearsSettled(challan.arrearAllocations, -arrearsReleased),
        paidDate: lastPaid ? lastPaid.paidDate : (plan.root.legacy.paidAmount > 0 ? challan.paidDate : null),
      },
    },
    { session }
  );
  if (res.matchedCount !== 1) throw conflictError();
  for (const o of plan.olderChallans) {
    if (o.released === 0) continue;
    const oc = olderChallans.find(c => String(c._id) === o.challanId);
    const r = await ExtraChallan.updateOne(
      { _id: oc._id, updatedAt: oc.updatedAt },
      { $set: { status: o.status }, $inc: { settledViaArrearsAmount: -o.released } },
      { session }
    );
    if (r.matchedCount !== 1) throw new PaymentError('CONFLICT', `Challan ${oc.challanNo} was changed while saving. Please reload and try again.`, 409);
  }

  const receiptIds = [payment.legacyReceiptId, ...(payment.arrearsReceiptIds || [])].filter(Boolean);
  if (receiptIds.length > 0) {
    await FeePaymentReceipt.updateMany({ _id: { $in: receiptIds } }, { $set: { status: 'VOID', voidedAt: now, voidReason: plan.reason } }, { session });
  }

  payment.status = 'REVERSED';
  payment.reversal = { reversedAt: now, reversedBy: reqUser?.id || null, reversedByName: userName, reason: plan.reason, walletTransactionId: reversalTx?._id || null };
  await payment.save({ session });
  if (failAfterWrites) await failAfterWrites();
  return { payment: payment.toObject(), challanStatus: plan.root.status };
}

/** Payments of one extra challan, newest first; `canReverse` marks the newest posted one taken on it. */
async function listExtraPayments(challanId) {
  const { ExtraFeePayment } = models();
  if (!mongoose.Types.ObjectId.isValid(String(challanId || ''))) throw new PaymentError('CHALLAN_NOT_FOUND', 'Challan not found.', 404);
  const id = new mongoose.Types.ObjectId(String(challanId));
  const payments = await ExtraFeePayment.find({ $or: [{ challanId: id }, { 'allocations.challanId': id }] })
    .populate('walletId', 'name type').sort({ createdAt: -1, _id: -1 }).lean();
  let newestPostedSeen = false;
  return payments.map((p) => {
    const onThisChallan = String(p.challanId) === String(id);
    const sum = (pred) => p.allocations.filter(pred).reduce((t, a) => t + a.amount, 0);
    const canReverse = onThisChallan && p.status === 'POSTED' && !newestPostedSeen && !p.migratedFromLegacy;
    if (onThisChallan && p.status === 'POSTED') newestPostedSeen = true;
    return {
      id: String(p._id), paymentNo: p.paymentNo, source: 'PAYMENT', migratedFromLegacy: Boolean(p.migratedFromLegacy), status: p.status, onThisChallan,
      challanNo: p.challanNo, paidDate: p.paidDate, createdAt: p.createdAt, cashAmount: p.cashAmount,
      advanceUsed: 0, discount: { amount: 0 }, overpayment: 0, paymentMode: p.paymentMode,
      walletName: p.walletId?.name || '', recordedByName: p.recordedByName, remarks: p.remarks,
      reversal: p.status === 'REVERSED' ? p.reversal : null, canReverse,
      breakdown: {
        arrears: sum(a => a.isArrears),
        tuition: 0,
        lateFee: sum(a => !a.isArrears && a.kind === 'LATE_FEE'),
        heads: sum(a => !a.isArrears && HEAD_KINDS.has(a.kind)),
        toThisChallan: onThisChallan ? null : sum(a => String(a.challanId) === String(id)),
      },
    };
  });
}

/** Items of extra challans for reports: stored items, else built from the old record. */
async function loadExtraChallanLines(challans, { ExtraChallanLine, FeeHead }) {
  const out = new Map();
  if (!challans || challans.length === 0) return out;
  const [stored, heads] = await Promise.all([
    ExtraChallanLine.find({ challanId: { $in: challans.map(c => c._id) } }).lean(),
    FeeHead.find({}).select('priority').lean(),
  ]);
  const byChallan = new Map();
  for (const l of stored) {
    const k = String(l.challanId);
    if (!byChallan.has(k)) byChallan.set(k, []);
    byChallan.get(k).push(l);
  }
  const headPriorityById = new Map(heads.map(h => [String(h._id), Number.isInteger(h.priority) ? h.priority : DEFAULT_HEAD_PRIORITY]));
  for (const c of challans) {
    const id = String(c._id);
    if (byChallan.has(id)) { out.set(id, { lines: byChallan.get(id), origin: 'v2' }); continue; }
    try {
      const { lines } = materializeExtraLines(c, { headPriorityById });
      out.set(id, { lines: lines.map(l => ({ ...l, pending: pendingOf(l) })), origin: 'legacy' });
    } catch (err) {
      out.set(id, { lines: [], origin: 'error', error: err.message });
    }
  }
  return out;
}

/**
 * Keeps an open extra challan's stored items in step after its heads / discount / due date were edited
 * (only when it already has items). Refuses to drop a head that has money on it or bill it below what was paid.
 */
async function syncExtraLinesAfterEdit(challan, { session = null } = {}) {
  const { ExtraChallanLine } = models();
  const q = ExtraChallanLine.find({ challanId: challan._id });
  const docs = await (session ? q.session(session) : q);
  if (docs.length === 0) return false;
  const fresh = buildExtraLines(challan, { headPriorityById: await headPriorities(session) });
  const byKey = new Map(docs.map(d => [d.lineKey, d]));
  for (const d of docs) {
    if (!fresh.some(f => f.lineKey === d.lineKey) && d.paid > 0) {
      throw new PaymentError('HEAD_HAS_PAYMENT', `${d.name} already has ${d.paid} paid and cannot be removed.`, 409);
    }
  }
  for (const f of fresh) {
    const d = byKey.get(f.lineKey);
    if (d && f.billed - f.discount < d.paid) {
      throw new PaymentError('HEAD_BELOW_PAID', `${f.name} cannot be less than the ${d.paid} already paid.`, 409);
    }
  }
  for (const d of docs) {
    if (!fresh.some(f => f.lineKey === d.lineKey)) await ExtraChallanLine.deleteOne({ _id: d._id }, { session });
  }
  for (const f of fresh) {
    const d = byKey.get(f.lineKey) || new ExtraChallanLine({ ...f, challanId: challan._id, studentId: challan.studentId, paid: 0 });
    d.billed = f.billed;
    d.discount = f.discount;
    d.sequence = f.sequence;
    d.name = f.name;
    await d.save({ session });
  }
  return true;
}

module.exports = {
  payExtraChallan,
  reverseExtraPayment,
  listExtraPayments,
  loadExtraChallanLines,
  loadExtraContext,
  syncExtraLinesAfterEdit,
  extraLateFeeRate,
  // pure (unit tests)
  buildExtraLines,
  materializeExtraLines,
  extraMoneySplit,
  planExtraPayment,
  planExtraReversal,
  projectExtraLegacy,
  shiftArrearsSettled,
};
