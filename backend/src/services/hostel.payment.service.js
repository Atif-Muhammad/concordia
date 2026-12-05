/**
 * hostel.payment.service.js — Hostel challan payments on the item-level flow (same rules as fee challans).
 *
 * A hostel challan has no installment plan. Its items, in payment order (the hostel fee takes the place
 * of tuition):
 *   1. arrears: older carried-forward hostel challans, oldest first, each paid into ITS OWN items
 *   2. hostel fee -> 3. late fee (as of the payment date; frozen after the first payment) -> 4. fine
 *   5. fee heads by priority -> 6. ad-hoc heads
 *   7. anything left over becomes the boarder's advance credit (HostelCreditLedger), used by the next challan
 * The challan discount is placed on the hostel fee first, then on the heads (never on the late fee or fine).
 *
 * Every rupee lands on exactly one item (HostelChallanLine) and is recorded in an immutable
 * HostelFeePayment, so reports read billed / paid / pending per item directly. Reversal never deletes.
 * Boarders can be external (no student record): items and payments belong to the hostel registration.
 */

const mongoose = require('mongoose');
const fp = require('./fee.payment.service');

const { PaymentError, pendingOf, allocateInOrder, buildArrearsChain, computeLateFee, pktDay, DEFAULT_HEAD_PRIORITY } = fp;

const OPEN_STATUSES = new Set(['PENDING', 'PARTIAL', 'OVERDUE']);
const CARRIED_STATUSES = new Set(['SUPERSEDED', 'SETTLED']);
const HEAD_KINDS = new Set(['HEAD', 'CUSTOM_HEAD']);
const DISCOUNTABLE = new Set(['HOSTEL_FEE', 'HEAD', 'CUSTOM_HEAD']);
const KIND_RANK = { HOSTEL_FEE: 0, LATE_FEE: 1, FINE: 2, HEAD: 3, CUSTOM_HEAD: 4 };
const models = () => require('../models');
const idOf = (v) => (v && typeof v === 'object' ? String(v._id || v.id || '') : String(v || ''));
const sumBy = (items, fn) => items.reduce((s, x) => s + fn(x), 0);
const regIdOf = (c) => c.registrationId || c.hostelRegistrationId || null;
const challanNoOf = (c) => c.challanNo || c.challanNumber || '';

/** Whole, non-negative stored amount or an integrity error (never rounded silently). */
function storedWhole(value, label, challanNo) {
  const n = value === undefined || value === null || value === '' ? 0 : Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new PaymentError('INTEGRITY_AMOUNT', `Hostel challan ${challanNo || ''} has an invalid ${label} (${value}).`, 409);
  }
  return n;
}

function wholeInput(value, label) {
  const n = value === undefined || value === null || value === '' ? 0 : Number(value);
  if (!Number.isInteger(n) || n < 0) throw new PaymentError('INVALID_AMOUNT', `${label} must be a whole, non-negative amount.`);
  return n;
}

/** Late fee rate per day for hostel challans (hostel setting, else the fee rate) — same as the late-fee cron. */
const hostelLateFeeRate = (instituteSettings, feeSettings) =>
  Number(instituteSettings?.hostelLateFee || 0) || Number(feeSettings?.lateFeeRatePerDay || 0);

// ---------------------------------------------------------------------------------------------
// PURE PART
// ---------------------------------------------------------------------------------------------

function sortHostelLines(lines) {
  return [...lines].sort((a, b) =>
    (KIND_RANK[a.kind] - KIND_RANK[b.kind]) ||
    ((a.priority ?? 0) - (b.priority ?? 0)) ||
    String(a.name).localeCompare(String(b.name)) ||
    String(a.lineKey).localeCompare(String(b.lineKey)));
}

/**
 * Items of a hostel challan, in payment order (sequence 10, 20, ...), with the challan discount placed
 * on the hostel fee first and then on the heads in payment order.
 */
function buildHostelLines(challan, { headPriorityById = new Map(), lateFee } = {}) {
  const no = challanNoOf(challan);
  const byKey = new Map();
  const add = (line) => {
    const existing = byKey.get(line.lineKey);
    if (existing) existing.billed += line.billed;
    else byKey.set(line.lineKey, line);
  };
  const base = { headId: null, priority: null, discount: 0, paid: 0 };
  add({ ...base, lineKey: 'HOSTEL_FEE', kind: 'HOSTEL_FEE', name: 'Hostel Fee', billed: storedWhole(challan.hostelFee, 'hostel fee', no) });
  const late = lateFee !== undefined ? storedWhole(lateFee, 'late fee', no) : storedWhole(challan.lateFeeFine, 'late fee', no);
  add({ ...base, lineKey: 'LATE_FEE', kind: 'LATE_FEE', name: 'Late Fee Fine', billed: late });
  const fine = storedWhole(challan.fineAmount, 'fine', no);
  if (fine > 0) add({ ...base, lineKey: 'FINE', kind: 'FINE', name: 'Fine', billed: fine });

  for (const h of challan.heads || []) {
    const amount = storedWhole(h.amount, `head "${h.headName || h.name}"`, no);
    if (amount === 0) continue;
    const name = String(h.headName || h.name || 'Fee Head').trim();
    const headId = h.feeHeadId ? idOf(h.feeHeadId) : (h.headId ? idOf(h.headId) : '');
    if (headId) {
      const priority = headPriorityById.has(headId) ? headPriorityById.get(headId) : DEFAULT_HEAD_PRIORITY;
      add({ ...base, lineKey: `HEAD:${headId}`, kind: 'HEAD', headId, name, priority, billed: amount });
    } else {
      add({ ...base, lineKey: `CUSTOM:${name.toLowerCase()}`, kind: 'CUSTOM_HEAD', name, billed: amount });
    }
  }

  const lines = sortHostelLines([...byKey.values()]).map((l, i) => ({ ...l, sequence: (i + 1) * 10 }));
  let discount = storedWhole(challan.discount, 'discount', no);
  const discountable = sumBy(lines.filter(l => DISCOUNTABLE.has(l.kind)), l => l.billed);
  if (discount > discountable) {
    throw new PaymentError('INTEGRITY_DISCOUNT', `Hostel challan ${no} has a discount (${discount}) larger than its hostel fee and heads (${discountable}).`, 409);
  }
  for (const l of lines) {
    if (discount === 0) break;
    if (!DISCOUNTABLE.has(l.kind)) continue;
    const take = Math.min(l.billed, discount);
    l.discount = take;
    discount -= take;
  }
  return lines;
}

/**
 * Money a hostel challan already holds for its own items. Cash paid and advance credit applied go to its
 * arrears first; amounts settled later through a newer challan are its own.
 */
function hostelMoneySplit(challan) {
  const no = challanNoOf(challan);
  const paid = storedWhole(challan.paidAmount, 'paid amount', no);
  const advance = storedWhole(challan.advanceApplied, 'advance applied', no);
  const settledLater = storedWhole(challan.settledViaArrearsAmount, 'settled via arrears', no);
  const arrears = storedWhole(challan.arrearsAmount, 'arrears', no);
  const arrearsPaid = Math.min(arrears, paid + advance);
  return { arrearsPaid, ownMoney: paid + advance - arrearsPaid + settledLater };
}

/** Items of a hostel challan paid under the old flow, with the money it holds placed in payment order. */
function materializeHostelLines(challan, options = {}) {
  const lines = buildHostelLines(challan, options);
  const { lines: filled, leftover } = allocateInOrder(lines, hostelMoneySplit(challan).ownMoney);
  return { lines: filled, legacyExcess: leftover };
}

function deriveStatus(lines, { carriedForward = false } = {}) {
  const pending = sumBy(lines, pendingOf);
  if (carriedForward) return pending === 0 ? 'SETTLED' : 'SUPERSEDED';
  return pending === 0 ? 'PAID' : 'PARTIAL';
}

/** Hostel challan fields read by existing screens, kept consistent with the items. */
function projectHostelLegacy(challan, lines, { cashToChallan, status }) {
  const no = challanNoOf(challan);
  const billed = sumBy(lines, l => l.billed);
  const discount = sumBy(lines, l => l.discount || 0);
  const late = lines.find(l => l.kind === 'LATE_FEE')?.billed || 0;
  const arrears = storedWhole(challan.arrearsAmount, 'arrears', no);
  const advance = storedWhole(challan.advanceApplied, 'advance applied', no);
  const total = Math.max(0, billed + arrears - discount - advance);
  return {
    lateFeeFine: late,
    discount,
    totalAmount: total,
    amount: total,
    paidAmount: storedWhole(challan.paidAmount, 'paid amount', no) + cashToChallan,
    status,
  };
}

const toAllocation = (challan, { line, amount }, isArrears) => ({
  challanId: idOf(challan),
  challanNo: challanNoOf(challan),
  lineId: idOf(line._id),
  lineKey: line.lineKey,
  kind: line.kind,
  headId: line.headId ? idOf(line.headId) : null,
  name: line.name,
  isArrears,
  amount,
});

/**
 * Plans one payment on a hostel challan. Pure.
 * @param {Object} input - { challan, lines, olderChallans, expectedArrearsPending, cash, paidDate, now, lateFeeRatePerDay, hasPriorPayment }
 */
function planHostelPayment(input) {
  const { challan } = input;
  if (!challan) throw new PaymentError('CHALLAN_NOT_FOUND', 'Challan not found.', 404);
  const no = challanNoOf(challan);
  const status = String(challan.status || '').toUpperCase();
  if (status === 'VOID') throw new PaymentError('CHALLAN_VOID', `Challan ${no} is void.`, 409);
  if (status === 'PAID') throw new PaymentError('CHALLAN_PAID', `Challan ${no} is already fully paid.`, 409);
  if (CARRIED_STATUSES.has(status)) {
    throw new PaymentError('CHALLAN_CARRIED_FORWARD', `Challan ${no} was carried forward to a newer hostel challan; take the payment on the latest challan.`, 409);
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
      `Challan ${no} shows ${input.expectedArrearsPending} arrears owed, but its older hostel challans have ${arrearsPending} unpaid. Payment blocked until the records are reconciled.`,
      409,
      { expected: input.expectedArrearsPending, found: arrearsPending }
    );
  }

  // Late fee: set at the first payment (as of the payment date), frozen afterwards.
  // With no rate configured the stored (manually entered) late fee is kept.
  const lateLine = rootLines.find(l => l.kind === 'LATE_FEE');
  let lateFeeAsOfPayment = lateLine ? lateLine.billed : 0;
  if (lateLine && !input.hasPriorPayment && Number(input.lateFeeRatePerDay || 0) > 0) {
    lateFeeAsOfPayment = computeLateFee({ dueDate: challan.dueDate, ratePerDay: input.lateFeeRatePerDay, asOf: input.paidDate });
    if (lateFeeAsOfPayment < (lateLine.paid || 0)) {
      throw new PaymentError('INTEGRITY_LATE_FEE', `Late fee already paid (${lateLine.paid}) exceeds the late fee as of the payment date.`, 409);
    }
    lateLine.billed = lateFeeAsOfPayment;
  }

  const due = sumBy(rootLines, pendingOf) + arrearsPending;
  if (due === 0) throw new PaymentError('NOTHING_DUE', `Nothing is due on challan ${no}.`, 409);

  let pool = cash;
  const allocations = [];
  const olderResults = older.map(({ challan: oc, lines }) => {
    const { lines: updated, placed, leftover } = allocateInOrder(lines, pool);
    pool = leftover;
    for (const p of placed) allocations.push(toAllocation(oc, p, true));
    return { challanId: idOf(oc), challanNo: challanNoOf(oc), lines: updated, allocated: sumBy(placed, p => p.amount), status: deriveStatus(updated, { carriedForward: true }) };
  });
  const rootResult = allocateInOrder(rootLines, pool);
  for (const p of rootResult.placed) allocations.push(toAllocation(challan, p, false));
  const overpayment = rootResult.leftover;
  const newStatus = deriveStatus(rootResult.lines);
  const own = (kinds) => sumBy(allocations.filter(a => !a.isArrears && kinds.includes(a.kind)), a => a.amount);
  const arrears = sumBy(allocations.filter(a => a.isArrears), a => a.amount);

  return {
    challanId: idOf(challan),
    challanNo: no,
    cash,
    overpayment,
    lateFeeAsOfPayment,
    allocations,
    root: {
      lines: rootResult.lines,
      status: newStatus,
      // cash kept by this challan (arrears + own items); the overpayment is advance credit, not challan money
      legacy: projectHostelLegacy(challan, rootResult.lines, { cashToChallan: cash - overpayment, status: newStatus }),
    },
    olderChallans: olderResults.filter(r => r.allocated > 0),
    breakdown: {
      arrears,
      hostelFee: own(['HOSTEL_FEE']),
      lateFee: own(['LATE_FEE']),
      fine: own(['FINE']),
      heads: own(['HEAD', 'CUSTOM_HEAD']),
      overpayment,
    },
  };
}

/**
 * Plans reversing one posted hostel payment. Pure. Newest first; not after the challan was carried
 * forward; not when the advance credit it created was already used by a newer challan.
 */
function planHostelReversal(input) {
  const { payment, challan } = input;
  if (!payment) throw new PaymentError('PAYMENT_NOT_FOUND', 'Payment not found.', 404);
  if (payment.status === 'REVERSED') throw new PaymentError('ALREADY_REVERSED', `Payment ${payment.paymentNo} is already reversed.`, 409);
  const reason = String(input.reason || '').trim();
  if (!reason) throw new PaymentError('REASON_REQUIRED', 'A reason is required to reverse a payment.');
  if (!challan) throw new PaymentError('CHALLAN_NOT_FOUND', 'Challan not found.', 404);
  if ((input.laterPaymentNos || []).length > 0) {
    throw new PaymentError('LATER_PAYMENTS_EXIST', `Reverse the newer payment(s) on these challans first: ${input.laterPaymentNos.join(', ')}.`, 409, { laterPayments: input.laterPaymentNos });
  }
  const status = String(challan.status || '').toUpperCase();
  const no = challanNoOf(challan);
  if (status === 'VOID') throw new PaymentError('CHALLAN_VOID', `Challan ${no} is void.`, 409);
  if (CARRIED_STATUSES.has(status) || challan.supersededBy) {
    throw new PaymentError('CHALLAN_CARRIED_FORWARD', `Challan ${no} was already carried forward to a newer challan; this payment can no longer be reversed.`, 409);
  }
  const overpayment = payment.overpayment || 0;
  if (overpayment > 0) {
    const ledger = input.creditLedger;
    if (!ledger || Number(ledger.availableBalance || 0) < overpayment || String(ledger.status || '') !== 'AVAILABLE') {
      throw new PaymentError('OVERPAYMENT_USED', `The ${overpayment} advance credit from this payment has already been used by a newer challan; it can no longer be reversed.`, 409);
    }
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
  const cashToChallan = cash - overpayment;
  const remainingPaid = storedWhole(challan.paidAmount, 'paid amount', no) - cashToChallan;
  if (remainingPaid < 0) throw new PaymentError('INTEGRITY_AMOUNTS', `Challan ${no} shows less paid than this payment recorded.`, 409);
  const pending = sumBy(rootLines, pendingOf);
  let newStatus;
  if (pending === 0) newStatus = 'PAID';
  else if (rootLines.some(l => (l.paid || 0) > 0) || remainingPaid > 0 || Number(challan.advanceApplied || 0) > 0) newStatus = 'PARTIAL';
  else newStatus = challan.dueDate && pktDay(input.now) > pktDay(challan.dueDate) ? 'OVERDUE' : 'PENDING';

  return {
    paymentId: idOf(payment),
    paymentNo: payment.paymentNo,
    reason,
    cash,
    overpayment,
    root: { lines: rootLines, status: newStatus, legacy: projectHostelLegacy(challan, rootLines, { cashToChallan: -cashToChallan, status: newStatus }) },
    olderChallans: older.map(o => ({
      challanId: idOf(o.challan), challanNo: challanNoOf(o.challan), lines: o.lines,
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

/** Takes `amount` back off lines, last item first (exact undo of an in-order placement). Pure. */
function releaseInReverse(lines, amount) {
  let rem = amount;
  const updated = [...lines].sort((a, b) => b.sequence - a.sequence).map((l) => {
    const give = Math.min(l.paid || 0, rem);
    rem -= give;
    return give > 0 ? { ...l, paid: (l.paid || 0) - give } : { ...l };
  });
  return { lines: updated, leftover: rem };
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

/** Loads a hostel challan, its arrears chain and their items (unsaved documents for challans without items). */
async function loadHostelContext(challanId, session) {
  const { HostelChallan, HostelChallanLine, HostelRegistration } = models();
  const root = await HostelChallan.findById(challanId).session(session).lean();
  if (!root) throw new PaymentError('CHALLAN_NOT_FOUND', 'Challan not found.', 404);
  root.challanNo = challanNoOf(root);
  const byId = new Map([[String(root._id), root]]);
  let frontier = [root];
  while (frontier.length > 0) {
    const ids = [...new Set(frontier.flatMap(c => (c.arrearAllocations || []).map(a => idOf(a.sourceChallanId)).filter(Boolean)))].filter(id => !byId.has(id));
    if (ids.length === 0) break;
    const found = await HostelChallan.find({ _id: { $in: ids } }).session(session).lean();
    for (const c of found) { c.challanNo = challanNoOf(c); byId.set(String(c._id), c); }
    frontier = found;
  }
  const chain = buildArrearsChain(root, byId);
  const all = [root, ...chain];
  const regId = regIdOf(root);
  const registration = regId ? await HostelRegistration.findById(regId).session(session).lean() : null;
  if (!registration) throw new PaymentError('INTEGRITY_REGISTRATION', `Hostel challan ${root.challanNo} is not linked to a hostel registration.`, 409);
  const stored = await HostelChallanLine.find({ challanId: { $in: all.map(c => c._id) } }).session(session);
  const docsByChallan = new Map(all.map(c => [String(c._id), []]));
  for (const d of stored) docsByChallan.get(String(d.challanId)).push(d);
  let priorities = null;
  const linesFor = async (c) => {
    const docs = docsByChallan.get(String(c._id));
    if (docs.length > 0) return docs;
    if (!priorities) priorities = await headPriorities(session);
    const { lines } = materializeHostelLines(c, { headPriorityById: priorities });
    return lines.map(l => new HostelChallanLine({
      ...l, challanId: c._id, registrationId: regIdOf(c) || registration._id, studentId: registration.studentId || null,
    }));
  };
  const rootDocs = await linesFor(root);
  const olderDocs = [];
  for (const c of chain) olderDocs.push({ challan: c, docs: await linesFor(c) });
  return { root, chain, registration, rootDocs, olderDocs };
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

function boarderName(registration, student) {
  if (student) return `${student.fName || ''} ${student.lName || ''}`.trim();
  return registration?.externalName || 'Boarder';
}

/** Applies the planned paid amounts to the item documents and saves the ones that changed. */
async function saveLineDocs(docs, plannedLines, session) {
  const planned = new Map(plannedLines.map(l => [String(l._id), l]));
  for (const doc of docs) {
    const p = planned.get(String(doc._id));
    if (p) {
      doc.billed = p.billed;
      doc.discount = p.discount || 0;
      doc.paid = p.paid;
    }
    if (doc.isNew || doc.isModified()) await doc.save({ session });
  }
}

/**
 * Takes a payment on a hostel challan.
 * @param {Object} request - { challanId, requestKey, cash, paidDate, paymentMode, walletId, remarks }
 * @param {Object} reqUser
 * @param {Object} [options] - { now, failAfterWrites }
 */
async function payHostelChallan(request, reqUser, options = {}) {
  const { HostelFeePayment, FeeSettings, InstituteSettings } = models();
  const now = options.now || new Date();
  const requestKey = String(request.requestKey || '').trim();
  if (requestKey.length < 8 || requestKey.length > 100) {
    throw new PaymentError('REQUEST_KEY_REQUIRED', 'A payment request key (8-100 characters) is required.');
  }
  if (!mongoose.Types.ObjectId.isValid(String(request.challanId || ''))) throw new PaymentError('CHALLAN_NOT_FOUND', 'Challan not found.', 404);
  const existing = await HostelFeePayment.findOne({ requestKey }).lean();
  if (existing) return { duplicate: true, payment: existing };

  await fp.assertTransactionsSupported();
  const cash = wholeInput(request.cash, 'Payment amount');
  if (cash > 0 && !request.walletId) throw new PaymentError('WALLET_REQUIRED', 'Select the account the cash was received into.');
  const [feeSettings, instituteSettings] = await Promise.all([
    FeeSettings.findOne().lean(),
    InstituteSettings ? InstituteSettings.findOne().lean() : null,
  ]);
  const userName = await userNameOf(reqUser);

  try {
    let result;
    await mongoose.connection.transaction(async (session) => {
      result = await writeHostelPayment({
        request: { ...request, requestKey, cash },
        lateFeeRatePerDay: hostelLateFeeRate(instituteSettings, feeSettings),
        now, reqUser, userName, session, failAfterWrites: options.failAfterWrites,
      });
    });
    return result;
  } catch (err) {
    if (isDuplicateKey(err, 'requestKey')) {
      const first = await HostelFeePayment.findOne({ requestKey }).lean();
      if (first) return { duplicate: true, payment: first };
    }
    if (isConflict(err)) throw conflictError();
    throw err;
  }
}

async function writeHostelPayment({ request, lateFeeRatePerDay, now, reqUser, userName, session, failAfterWrites }) {
  const { HostelChallan, HostelFeePayment, HostelCreditLedger, HostelRegistration, Counter, FeePaymentReceipt, Student, Wallet, WalletTransaction } = models();
  const { root, registration, rootDocs, olderDocs } = await loadHostelContext(request.challanId, session);
  const hasPriorPayment = Number(root.paidAmount || 0) > 0 ||
    Boolean(await HostelFeePayment.exists({ challanId: root._id, status: 'POSTED' }).session(session));
  const { arrearsPaid } = hostelMoneySplit(root);

  const plan = planHostelPayment({
    challan: root,
    lines: rootDocs.map(asPlain),
    olderChallans: olderDocs.map(o => ({ challan: o.challan, lines: o.docs.map(asPlain) })),
    expectedArrearsPending: storedWhole(root.arrearsAmount, 'arrears', root.challanNo) - arrearsPaid,
    cash: request.cash,
    paidDate: request.paidDate,
    now,
    lateFeeRatePerDay,
    hasPriorPayment,
  });

  await saveLineDocs([...rootDocs, ...olderDocs.flatMap(o => o.docs)], [...plan.root.lines, ...plan.olderChallans.flatMap(o => o.lines)], session);

  const paymentId = new mongoose.Types.ObjectId();
  const paymentNo = `HFP-${pad(await Counter.next('hostelFeePayment', session))}`;
  const paidDate = new Date(request.paidDate);
  const student = registration.studentId
    ? await Student.findById(registration.studentId).select('fName lName rollNumber').session(session).lean()
    : null;
  const name = boarderName(registration, student);
  const paymentMode = request.paymentMode || 'Cash';

  const wallet = await Wallet.findOneAndUpdate(
    { _id: request.walletId, status: 'ACTIVE' },
    { $inc: { currentBalance: plan.cash } },
    { session, returnDocument: 'after' }
  );
  if (!wallet) throw new PaymentError('WALLET_NOT_FOUND', 'The selected account does not exist or is inactive.');
  const [walletTx] = await WalletTransaction.create([{
    transactionType: 'HOSTEL_FEE', category: 'HOSTEL_FEE', destinationWallet: wallet._id, amount: plan.cash,
    date: PKT_DATE.format(paidDate), month: root.month || '',
    referenceNo: root.challanNo, challanId: root._id, challanNumber: root.challanNo,
    studentName: name, rollNumber: student?.rollNumber || '', paymentMode,
    sourceModule: 'Hostel Fee',
    description: request.remarks || `Hostel fee collection for Challan #${root.challanNo} (${root.month || ''}) - ${name} [${paymentNo}]`,
    performedBy: reqUser?.id || null, performedByName: userName, balanceAfterDestination: wallet.currentBalance,
  }], { session });

  // Overpayment -> the boarder's advance credit (used automatically by the next challan)
  let creditLedger = null;
  if (plan.overpayment > 0) {
    [creditLedger] = await HostelCreditLedger.create([{
      registrationId: registration._id, studentId: registration.studentId || null,
      sourceChallanId: root._id, sourceChallanNo: root.challanNo, sourceMonth: root.month || '', sourcePaymentId: paymentId,
      amount: plan.overpayment, availableBalance: plan.overpayment, status: 'AVAILABLE', allocations: [],
    }], { session });
    await HostelRegistration.updateOne({ _id: registration._id }, { $inc: { advanceBalance: plan.overpayment } }, { session });
  }

  const [receipt] = await FeePaymentReceipt.create([{
    receiptNo: `REC-HST-${pad(await Counter.next('feeReceipt', session))}`,
    challanType: 'HostelChallan', challanId: root._id, studentId: registration.studentId || undefined,
    amountPaid: plan.cash, walletId: wallet._id, paymentMode, paidDate,
    recordedBy: reqUser?.id || null,
    allocatedToArrears: plan.breakdown.arrears, allocatedToLateFee: plan.breakdown.lateFee + plan.breakdown.fine,
    allocatedToHeads: plan.breakdown.heads, allocatedToTuition: plan.breakdown.hostelFee,
    excessCredited: plan.overpayment, advanceCreditUsed: 0,
    receiptType: 'DIRECT',
    remarks: `${paymentNo}${request.remarks ? ` - ${request.remarks}` : ''}`,
  }], { session });

  const historyEntry = {
    amount: plan.cash, paymentDate: paidDate, paymentMethod: paymentMode, paidBy: paymentMode,
    remarks: request.remarks || '', walletId: wallet._id, walletName: wallet.name, walletType: wallet.type,
    transactionId: walletTx._id, receiptId: receipt._id, receiptNo: receipt.receiptNo,
    paymentNo, hostelFeePaymentId: paymentId, status: 'POSTED',
  };
  const rootUpdate = await HostelChallan.updateOne(
    { _id: root._id, updatedAt: root.updatedAt },
    {
      $set: {
        ...plan.root.legacy,
        arrearAllocations: shiftArrearsSettled(root.arrearAllocations, plan.breakdown.arrears),
        paidDate, paidAt: paidDate, paidBy: paymentMode, paymentMode,
        walletId: wallet._id, walletName: wallet.name,
      },
      $inc: { excessCreditGenerated: plan.overpayment },
      $push: { payments: historyEntry },
    },
    { session }
  );
  if (rootUpdate.matchedCount !== 1) throw conflictError();

  const touched = new Map(plan.olderChallans.map(o => [o.challanId, o]));
  for (const { challan: oc } of olderDocs) {
    const t = touched.get(String(oc._id));
    if (!t) continue;
    const res = await HostelChallan.updateOne(
      { _id: oc._id, updatedAt: oc.updatedAt },
      {
        $set: { status: t.status, settledByChallanId: root._id, settledByChallanNo: root.challanNo, settledByMonth: root.month || '' },
        $inc: { settledViaArrearsAmount: t.allocated },
      },
      { session }
    );
    if (res.matchedCount !== 1) throw new PaymentError('CONFLICT', `Challan ${oc.challanNo} was changed while saving. Please reload and try again.`, 409);
  }

  const arrearsReceiptIds = [];
  for (const o of plan.olderChallans) {
    const [r] = await FeePaymentReceipt.create([{
      receiptNo: `REC-HST-${pad(await Counter.next('feeReceipt', session))}`,
      challanType: 'HostelChallan', challanId: o.challanId, studentId: registration.studentId || undefined, receiptType: 'ARREARS_SETTLEMENT',
      amountPaid: 0, settledViaArrearsAmount: o.allocated, sourceChallanNo: root.challanNo,
      paymentMode: 'Arrears Transfer', paidDate, recordedBy: reqUser?.id || null,
      remarks: `Settled via arrears on Hostel Challan #${root.challanNo} (${paymentNo})`,
    }], { session });
    arrearsReceiptIds.push(r._id);
  }

  const [payment] = await HostelFeePayment.create([{
    _id: paymentId, paymentNo, requestKey: request.requestKey,
    challanId: root._id, challanNo: root.challanNo, registrationId: registration._id, studentId: registration.studentId || null,
    cashAmount: plan.cash, lateFeeAsOfPayment: plan.lateFeeAsOfPayment, allocations: plan.allocations,
    overpayment: plan.overpayment, creditLedgerId: creditLedger?._id || null,
    paidDate, paymentMode,
    walletId: wallet._id, walletTransactionId: walletTx._id, legacyReceiptId: receipt._id, arrearsReceiptIds,
    remarks: request.remarks || '', recordedBy: reqUser?.id || null, recordedByName: userName,
  }], { session });

  if (failAfterWrites) await failAfterWrites();
  return { duplicate: false, payment: payment.toObject(), challanStatus: plan.root.status, breakdown: plan.breakdown };
}

/** Reverses one posted hostel payment (newest first). Nothing is deleted. */
async function reverseHostelPayment(paymentId, reason, reqUser, options = {}) {
  if (!mongoose.Types.ObjectId.isValid(String(paymentId || ''))) throw new PaymentError('PAYMENT_NOT_FOUND', 'Payment not found.', 404);
  await fp.assertTransactionsSupported();
  const now = options.now || new Date();
  const userName = await userNameOf(reqUser);
  try {
    let result;
    await mongoose.connection.transaction(async (session) => {
      result = await writeHostelReversal({ paymentId, reason, reqUser, userName, now, session, failAfterWrites: options.failAfterWrites });
    });
    return result;
  } catch (err) {
    if (isConflict(err)) throw conflictError();
    throw err;
  }
}

async function writeHostelReversal({ paymentId, reason, reqUser, userName, now, session, failAfterWrites }) {
  const { HostelChallan, HostelChallanLine, HostelFeePayment, HostelCreditLedger, HostelRegistration, FeePaymentReceipt, Wallet, WalletTransaction } = models();
  const payment = await HostelFeePayment.findById(paymentId).session(session);
  if (!payment) throw new PaymentError('PAYMENT_NOT_FOUND', 'Payment not found.', 404);
  const challan = await HostelChallan.findById(payment.challanId).session(session).lean();
  if (challan) challan.challanNo = challanNoOf(challan);
  const touchedIds = [...new Set([String(payment.challanId), ...payment.allocations.map(a => String(a.challanId))])];
  const others = await HostelFeePayment.find({
    _id: { $ne: payment._id }, status: 'POSTED',
    $or: [{ challanId: { $in: touchedIds } }, { 'allocations.challanId': { $in: touchedIds } }],
  }).session(session).lean();
  const isNewer = (o) => new Date(o.createdAt) > new Date(payment.createdAt) ||
    (+new Date(o.createdAt) === +new Date(payment.createdAt) && String(o._id) > String(payment._id));
  const olderIds = touchedIds.filter(id => id !== String(payment.challanId));
  const lineDocs = await HostelChallanLine.find({ challanId: { $in: touchedIds } }).session(session);
  const olderChallans = olderIds.length > 0 ? await HostelChallan.find({ _id: { $in: olderIds } }).session(session).lean() : [];
  for (const c of olderChallans) c.challanNo = challanNoOf(c);
  const linesOf = (id) => lineDocs.filter(d => String(d.challanId) === id).map(asPlain);
  const creditLedger = payment.creditLedgerId ? await HostelCreditLedger.findById(payment.creditLedgerId).session(session).lean() : null;

  const plan = planHostelReversal({
    payment: payment.toObject(), challan,
    lines: linesOf(String(payment.challanId)),
    olderChallans: olderChallans.map(c => ({ challan: c, lines: linesOf(String(c._id)) })),
    laterPaymentNos: others.filter(isNewer).map(o => o.paymentNo),
    creditLedger,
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
      transactionType: 'HOSTEL_FEE', category: 'HOSTEL_FEE', isReversal: true, destinationWallet: wallet._id, amount: -plan.cash,
      date: PKT_DATE.format(now), month: challan.month || '', referenceNo: `REV-${payment.paymentNo}`, challanId: challan._id, challanNumber: challan.challanNo,
      paymentMode: payment.paymentMode || 'Reversal', sourceCategory: 'HOSTEL_FEE_REVERSAL', sourceModule: 'Hostel Fee',
      description: `Reversal of ${payment.paymentNo} on Hostel Challan #${challan.challanNo}: ${plan.reason}`,
      performedBy: reqUser?.id || null, performedByName: userName, balanceAfterDestination: wallet.currentBalance,
    }], { session });
  }

  if (plan.overpayment > 0) {
    const r = await HostelCreditLedger.updateOne(
      { _id: payment.creditLedgerId, status: 'AVAILABLE', availableBalance: { $gte: plan.overpayment } },
      { $inc: { availableBalance: -plan.overpayment }, $set: { status: 'REVERSED' } },
      { session }
    );
    if (r.matchedCount !== 1) throw new PaymentError('OVERPAYMENT_USED', `The advance credit from ${payment.paymentNo} was used while reversing. Please reload and try again.`, 409);
    await HostelRegistration.updateOne(
      { _id: payment.registrationId },
      [{ $set: { advanceBalance: { $max: [0, { $subtract: [{ $ifNull: ['$advanceBalance', 0] }, plan.overpayment] }] } } }],
      { session, updatePipeline: true }
    );
  }

  const arrearsReleased = sumBy(plan.olderChallans, o => o.released);
  const lastPaid = await HostelFeePayment.findOne({ challanId: challan._id, status: 'POSTED', _id: { $ne: payment._id } })
    .sort({ paidDate: -1 }).session(session).lean();
  const keepPaidDate = lastPaid ? lastPaid.paidDate : (plan.root.legacy.paidAmount > 0 ? challan.paidDate : null);
  const res = await HostelChallan.updateOne(
    { _id: challan._id, updatedAt: challan.updatedAt },
    {
      $set: {
        ...plan.root.legacy,
        arrearAllocations: shiftArrearsSettled(challan.arrearAllocations, -arrearsReleased),
        paidDate: keepPaidDate,
        paidAt: keepPaidDate,
        'payments.$[p].status': 'REVERSED',
        'payments.$[p].reversedAt': now,
        'payments.$[p].reversalReason': plan.reason,
      },
      $inc: { excessCreditGenerated: -plan.overpayment },
    },
    { session, arrayFilters: [{ 'p.hostelFeePaymentId': payment._id }] }
  );
  if (res.matchedCount !== 1) throw conflictError();
  for (const o of plan.olderChallans) {
    if (o.released === 0) continue;
    const oc = olderChallans.find(c => String(c._id) === o.challanId);
    const r = await HostelChallan.updateOne(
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

/**
 * Payments of one hostel challan, newest first; `canReverse` marks the newest posted one taken on it.
 * Payments recorded before the item-level flow are listed too (source LEGACY), without reversal.
 */
async function listHostelPayments(challanId) {
  const { HostelFeePayment, HostelChallan } = models();
  if (!mongoose.Types.ObjectId.isValid(String(challanId || ''))) throw new PaymentError('CHALLAN_NOT_FOUND', 'Challan not found.', 404);
  const id = new mongoose.Types.ObjectId(String(challanId));
  const [payments, challan] = await Promise.all([
    HostelFeePayment.find({ $or: [{ challanId: id }, { 'allocations.challanId': id }] })
      .populate('walletId', 'name type').sort({ createdAt: -1, _id: -1 }).lean(),
    HostelChallan.findById(id).select('payments challanNo challanNumber').lean(),
  ]);
  if (!challan) throw new PaymentError('CHALLAN_NOT_FOUND', 'Challan not found.', 404);
  let newestPostedSeen = false;
  const v2 = payments.map((p) => {
    const onThisChallan = String(p.challanId) === String(id);
    const sum = (pred) => p.allocations.filter(pred).reduce((t, a) => t + a.amount, 0);
    const canReverse = onThisChallan && p.status === 'POSTED' && !newestPostedSeen;
    if (onThisChallan && p.status === 'POSTED') newestPostedSeen = true;
    return {
      id: String(p._id), paymentNo: p.paymentNo, source: 'PAYMENT', status: p.status, onThisChallan,
      challanNo: p.challanNo, paidDate: p.paidDate, createdAt: p.createdAt, cashAmount: p.cashAmount,
      advanceUsed: 0, discount: { amount: 0 }, overpayment: p.overpayment || 0, paymentMode: p.paymentMode,
      walletName: p.walletId?.name || '', recordedByName: p.recordedByName, remarks: p.remarks,
      reversal: p.status === 'REVERSED' ? p.reversal : null, canReverse,
      breakdown: {
        arrears: sum(a => a.isArrears),
        tuition: sum(a => !a.isArrears && a.kind === 'HOSTEL_FEE'),
        lateFee: sum(a => !a.isArrears && (a.kind === 'LATE_FEE' || a.kind === 'FINE')),
        heads: sum(a => !a.isArrears && HEAD_KINDS.has(a.kind)),
        toThisChallan: onThisChallan ? null : sum(a => String(a.challanId) === String(id)),
      },
    };
  });
  const legacy = (challan.payments || []).filter(p => !p.hostelFeePaymentId).map(p => ({
    id: String(p._id), paymentNo: p.receiptNo || 'Earlier payment', source: 'LEGACY', status: 'POSTED', onThisChallan: true,
    challanNo: challanNoOf(challan), paidDate: p.paymentDate, createdAt: p.paymentDate, cashAmount: Number(p.amount || 0),
    advanceUsed: 0, discount: { amount: 0 }, overpayment: 0, paymentMode: p.paymentMethod || p.paidBy || '',
    walletName: p.walletName || '', recordedByName: '', remarks: p.remarks || '', reversal: null, canReverse: false,
    breakdown: null,
  }));
  return [...v2, ...legacy.sort((a, b) => new Date(b.paidDate) - new Date(a.paidDate))];
}

/** Items of hostel challans for reports: stored items, else built from the old record. */
async function loadHostelChallanLines(challans, { HostelChallanLine, FeeHead }) {
  const out = new Map();
  if (!challans || challans.length === 0) return out;
  const [stored, heads] = await Promise.all([
    HostelChallanLine.find({ challanId: { $in: challans.map(c => c._id) } }).lean(),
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
      const { lines } = materializeHostelLines(c, { headPriorityById });
      out.set(id, { lines: lines.map(l => ({ ...l, pending: pendingOf(l) })), origin: 'legacy' });
    } catch (err) {
      out.set(id, { lines: [], origin: 'error', error: err.message });
    }
  }
  return out;
}

/** Billed / discount / paid / pending of one hostel challan from its items (closed challans owe nothing). */
function hostelChallanNumbers(challan, entry) {
  const status = String(challan?.status || '').toUpperCase();
  const lines = entry?.lines || [];
  const billed = sumBy(lines, l => Number(l.billed) || 0);
  const discount = sumBy(lines, l => Number(l.discount) || 0);
  const paid = sumBy(lines, l => Number(l.paid) || 0);
  const owed = Math.max(0, billed - discount - paid);
  const closed = status === 'PAID' || status === 'SETTLED' || status === 'VOID';
  return { billed, discount, net: billed - discount, paid, pending: closed ? 0 : owed, unrecorded: closed ? owed : 0 };
}

/**
 * Keeps an open hostel challan's stored items in step after it was edited (only when it already has items).
 * Refuses to drop an item that has money on it or bill it below what was paid.
 */
async function syncHostelLinesAfterEdit(challan, { session = null } = {}) {
  const { HostelChallanLine } = models();
  const q = HostelChallanLine.find({ challanId: challan._id });
  const docs = await (session ? q.session(session) : q);
  if (docs.length === 0) return false;
  const fresh = buildHostelLines(challan, { headPriorityById: await headPriorities(session) });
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
    if (!fresh.some(f => f.lineKey === d.lineKey)) await HostelChallanLine.deleteOne({ _id: d._id }, { session });
  }
  const regId = regIdOf(challan);
  for (const f of fresh) {
    const d = byKey.get(f.lineKey) || new HostelChallanLine({ ...f, challanId: challan._id, registrationId: regId, studentId: docs[0].studentId || null, paid: 0 });
    d.billed = f.billed;
    d.discount = f.discount;
    d.sequence = f.sequence;
    d.name = f.name;
    await d.save({ session });
  }
  return true;
}

/**
 * New challan generated with advance credit applied: the advance pays the carried arrears first, into the
 * older challans' own items (oldest first), exactly like a payment. Returns the amount placed.
 */
async function settleArrearsFromAdvance(challanId, amount, { session = null } = {}) {
  const { HostelChallan } = models();
  if (!(amount > 0)) return 0;
  const { root, olderDocs } = await loadHostelContext(challanId, session);
  let pool = amount;
  let placedTotal = 0;
  for (const { challan: oc, docs } of olderDocs) {
    if (pool === 0) break;
    const { lines, placed, leftover } = allocateInOrder(docs.map(asPlain), pool);
    const allocated = sumBy(placed, p => p.amount);
    pool = leftover;
    await saveLineDocs(docs, lines, session);
    if (allocated === 0) continue;
    placedTotal += allocated;
    await HostelChallan.updateOne(
      { _id: oc._id },
      {
        $set: { status: deriveStatus(lines, { carriedForward: true }), settledByChallanId: root._id, settledByChallanNo: root.challanNo, settledByMonth: root.month || '' },
        $inc: { settledViaArrearsAmount: allocated },
      },
      { session }
    );
  }
  if (placedTotal > 0) {
    await HostelChallan.updateOne({ _id: root._id }, { $set: { arrearAllocations: shiftArrearsSettled(root.arrearAllocations, placedTotal) } }, { session });
  }
  return placedTotal;
}

/**
 * A challan is being deleted. When its older challans have stored items, takes back what this challan
 * placed on them (advance credit applied at generation; last item first) and restores their status:
 * the challan it carried forward becomes open again, older ones in the chain stay carried forward.
 * Returns false when the older challans have no stored items (the record-based cleanup applies).
 */
async function undoArrearsForDelete(challan, { session = null } = {}) {
  const { HostelChallan } = models();
  const ctx = await loadHostelContext(challan._id, session);
  const stored = ctx.olderDocs.filter(o => o.docs.length > 0 && !o.docs[0].isNew);
  if (stored.length === 0) return false;
  if (stored.length !== ctx.olderDocs.length) {
    throw new PaymentError('INTEGRITY_ITEMS', `Older challans of ${ctx.root.challanNo} are only partly itemised; the challan cannot be deleted safely.`, 409);
  }
  let rem = sumBy(challan.arrearAllocations || [], a => Number(a.amountSettled || 0));
  const now = new Date();
  for (const { challan: oc, docs } of [...ctx.olderDocs].reverse()) {
    const { lines, leftover } = releaseInReverse(docs.map(asPlain), rem);
    const released = rem - leftover;
    rem = leftover;
    await saveLineDocs(docs, lines, session);
    const isDirect = String(oc.supersededBy || '') === String(challan._id);
    let status;
    if (isDirect) {
      const pending = sumBy(lines, pendingOf);
      if (pending === 0) status = 'PAID';
      else if (lines.some(l => (l.paid || 0) > 0) || Number(oc.paidAmount || 0) > 0 || Number(oc.advanceApplied || 0) > 0) status = 'PARTIAL';
      else status = oc.dueDate && pktDay(now) > pktDay(oc.dueDate) ? 'OVERDUE' : 'PENDING';
    } else {
      status = deriveStatus(lines, { carriedForward: true });
    }
    const set = { status };
    if (isDirect) Object.assign(set, { supersededBy: null, settledByChallanId: null, settledByChallanNo: '', settledByMonth: '' });
    await HostelChallan.updateOne({ _id: oc._id }, { $set: set, $inc: { settledViaArrearsAmount: -released } }, { session });
  }
  if (rem !== 0) throw new PaymentError('INTEGRITY_ARREARS', `Could not take back ${rem} of the arrears settled by ${ctx.root.challanNo}.`, 409);
  return true;
}

module.exports = {
  payHostelChallan,
  reverseHostelPayment,
  listHostelPayments,
  loadHostelChallanLines,
  loadHostelContext,
  syncHostelLinesAfterEdit,
  settleArrearsFromAdvance,
  undoArrearsForDelete,
  hostelChallanNumbers,
  hostelLateFeeRate,
  // pure (unit tests)
  buildHostelLines,
  materializeHostelLines,
  hostelMoneySplit,
  planHostelPayment,
  planHostelReversal,
  projectHostelLegacy,
  shiftArrearsSettled,
  releaseInReverse,
};
