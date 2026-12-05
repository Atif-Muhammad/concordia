/**
 * fee.payment.service.js — Fee challan payment flow v2.
 *
 * Runs alongside the legacy feeService.recordPayment (which stays untouched).
 * This part holds the PURE planning functions: no database access, no clock reads unless passed in,
 * no mutation of inputs. Everything a payment will change is computed here as a plan; the writer
 * (added in the next step) only persists a plan inside one MongoDB transaction.
 *
 * Payment order (agreed 2026-12-04):
 *   1. advance credit / cash are pooled (advance can never exceed what is due)
 *   2. arrears: older carried-forward challans, oldest first, each paid into ITS OWN items
 *   3. discount (tuition only, applied before money is placed)
 *   4. tuition -> 5. late fee -> 6. fee heads by priority -> 7. ad-hoc heads -> 8. attendance absentee fine
 *   9. anything left over (cash only) becomes advance credit
 *
 * All money is whole PKR. Any non-whole or negative amount is rejected, never rounded silently.
 */

const KIND_RANK = { TUITION: 0, LATE_FEE: 1, HEAD: 2, CUSTOM_HEAD: 3, ABSENTEE_FINE: 4 };
const DEFAULT_HEAD_PRIORITY = 100;
const OPEN_STATUSES = new Set(['PENDING', 'PARTIAL', 'OVERDUE']);
const CARRIED_STATUSES = new Set(['SUPERSEDED', 'SETTLED']);
const PKT_OFFSET_MS = 5 * 60 * 60 * 1000; // Pakistan Standard Time, no daylight saving
const DAY_MS = 24 * 60 * 60 * 1000;

class PaymentError extends Error {
  /**
   * @param {string} code - stable machine code (e.g. NOTHING_DUE)
   * @param {string} message - message safe to show the cashier
   * @param {number} [statusCode=400] - 400 bad input, 403 not permitted, 409 data integrity / state conflict
   */
  constructor(code, message, statusCode = 400, details = undefined) {
    super(message);
    this.name = 'PaymentError';
    this.code = code;
    this.statusCode = statusCode;
    if (details !== undefined) this.details = details;
  }
}

const idOf = (v) => (v && typeof v === 'object' ? String(v._id || v.id || '') : String(v || ''));

/** Whole, non-negative amount or a PaymentError. Missing values count as 0. */
function whole(value, label) {
  if (value === undefined || value === null || value === '') return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
    throw new PaymentError('INVALID_AMOUNT', `${label} must be a whole, non-negative amount (got ${value}).`);
  }
  return n;
}

/** Data already stored must be whole too; a bad stored value is an integrity problem, not user input. */
function storedWhole(value, label, challanNo) {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
    throw new PaymentError('INTEGRITY_BAD_AMOUNT', `Challan ${challanNo || ''} has an invalid stored ${label} (${value}).`, 409);
  }
  return n;
}

/** Calendar day number in Pakistan time (for late fee and date checks). */
function pktDay(date) {
  const t = new Date(date).getTime();
  if (!Number.isFinite(t)) throw new PaymentError('INVALID_DATE', `Invalid date: ${date}`);
  return Math.floor((t + PKT_OFFSET_MS) / DAY_MS);
}

/**
 * Late fee as of a given date: (whole days after the due date, Pakistan time) x rate per day.
 * Same rule as the hourly cron, but evaluated at the payment date so backdated entries are not overcharged.
 */
function computeLateFee({ dueDate, ratePerDay, asOf }) {
  const rate = storedWhole(ratePerDay, 'late fee rate');
  if (!dueDate || rate === 0) return 0;
  const days = pktDay(asOf) - pktDay(dueDate);
  return days > 0 ? days * rate : 0;
}

const pendingOf = (line) => line.billed - (line.discount || 0) - (line.paid || 0);

/**
 * Turns a FeeChallan into its chargeable items (no money placed yet).
 * @param {Object} challan - FeeChallan (lean)
 * @param {Object} options
 * @param {Map<string, number>} [options.headPriorityById] - current FeeHead priorities, snapshotted onto lines
 * @param {number} [options.lateFee] - late fee to bill on the LATE_FEE line (defaults to the challan's stored late fee)
 * @returns {Array<Object>} lines sorted in payment order with sequence 10, 20, ...
 */
function buildChallanLines(challan, { headPriorityById = new Map(), lateFee } = {}) {
  const no = challan.challanNo;
  const base = storedWhole(challan.basePayable ?? challan.amount, 'tuition', no);
  const storedDiscount = storedWhole(challan.discountAmount ?? challan.discount, 'discount', no);
  const discount = challan.isScholarship100 ? base : storedDiscount;
  if (discount > base) {
    throw new PaymentError('INTEGRITY_DISCOUNT', `Challan ${no} has a discount (${discount}) larger than its tuition (${base}).`, 409);
  }
  const late = lateFee !== undefined ? storedWhole(lateFee, 'late fee', no) : storedWhole(challan.lateFeeAmount ?? challan.fineAmount, 'late fee', no);

  const byKey = new Map();
  const add = (line) => {
    const existing = byKey.get(line.lineKey);
    if (existing) existing.billed += line.billed; // same head listed twice on one challan: one line
    else byKey.set(line.lineKey, line);
  };

  add({ lineKey: 'TUITION', kind: 'TUITION', headId: null, name: 'Tuition Fee', priority: null, billed: base, discount, paid: 0 });
  add({ lineKey: 'LATE_FEE', kind: 'LATE_FEE', headId: null, name: 'Late Fee Fine', priority: null, billed: late, discount: 0, paid: 0 });

  let headsTotal = 0;
  let hasAbsenteeItem = false;
  for (const h of challan.challanHeads || []) {
    const amount = storedWhole(h.amount, `head "${h.name}"`, no);
    headsTotal += amount;
    if (amount === 0) continue;
    const name = String(h.name || h.headName || 'Fee Head').trim();
    const headId = h.headId ? idOf(h.headId) : '';
    if (headId) {
      const priority = headPriorityById.has(headId) ? headPriorityById.get(headId) : (Number.isInteger(h.priority) ? h.priority : DEFAULT_HEAD_PRIORITY);
      add({ lineKey: `HEAD:${headId}`, kind: 'HEAD', headId, name, priority, billed: amount, discount: 0, paid: 0 });
    } else if (/absent/i.test(name)) {
      hasAbsenteeItem = true;
      add({ lineKey: 'ABSENTEE_FINE', kind: 'ABSENTEE_FINE', headId: null, name: 'Absentee Fine', priority: null, billed: amount, discount: 0, paid: 0 });
    } else {
      add({ lineKey: `CUSTOM:${name.toLowerCase()}`, kind: 'CUSTOM_HEAD', headId: null, name, priority: null, billed: amount, discount: 0, paid: 0 });
    }
  }
  if (challan.headsAmount != null && storedWhole(challan.headsAmount, 'heads total', no) !== headsTotal) {
    throw new PaymentError('INTEGRITY_HEADS', `Challan ${no}: heads total (${challan.headsAmount}) does not match its head items (${headsTotal}).`, 409);
  }
  // Older challan shape: absentee fine stored only on the challan, not as an item
  const explicitAbsentee = storedWhole(challan.absenteeFineAmount, 'absentee fine', no);
  if (!hasAbsenteeItem && explicitAbsentee > 0 && !(challan.challanHeads || []).some(h => !h.headId && /absent/i.test(h.name || ''))) {
    add({ lineKey: 'ABSENTEE_FINE', kind: 'ABSENTEE_FINE', headId: null, name: 'Absentee Fine', priority: null, billed: explicitAbsentee, discount: 0, paid: 0 });
  }

  return sortLines([...byKey.values()]).map((l, i) => ({ ...l, sequence: (i + 1) * 10 }));
}

/** Payment order: kind, then head priority, then name (deterministic). */
function sortLines(lines) {
  return [...lines].sort((a, b) =>
    (KIND_RANK[a.kind] - KIND_RANK[b.kind]) ||
    ((a.priority ?? 0) - (b.priority ?? 0)) ||
    String(a.name).localeCompare(String(b.name)) ||
    String(a.lineKey).localeCompare(String(b.lineKey)));
}

/**
 * Places `amount` on lines in sequence order. Returns new line objects (inputs untouched),
 * per-line amounts placed, and what was left over.
 */
function allocateInOrder(lines, amount) {
  let remaining = amount;
  const placed = [];
  const updated = [...lines].sort((a, b) => a.sequence - b.sequence).map((line) => {
    const due = pendingOf(line);
    if (due < 0) throw new PaymentError('INTEGRITY_LINE', `Line ${line.lineKey} is over-paid.`, 409);
    const take = Math.min(due, remaining);
    remaining -= take;
    if (take > 0) placed.push({ line, amount: take });
    return take > 0 ? { ...line, paid: (line.paid || 0) + take } : { ...line };
  });
  return { lines: updated, placed, leftover: remaining };
}

/**
 * Money a legacy (flow v1) challan already holds for its OWN items, following the arrears-first rule:
 * cash paid + advance applied go to arrears first; settlements received later through a newer
 * challan (settledViaArrearsAmount) always belong to own items.
 */
function legacyMoneySplit(challan) {
  const no = challan.challanNo;
  const paid = storedWhole(challan.paidAmount, 'paid amount', no);
  const advance = storedWhole(challan.advanceApplied, 'advance applied', no);
  const settledLater = storedWhole(challan.settledViaArrearsAmount, 'settled via arrears', no);
  const arrears = storedWhole(challan.arrearsAmount, 'arrears', no);
  const arrearsPaid = Math.min(arrears, paid + advance);
  return { arrearsPaid, ownMoney: paid + advance - arrearsPaid + settledLater };
}

/**
 * Lines for a challan that was billed / paid under the legacy flow: builds the items and places the
 * money it already holds in the v2 order. `legacyExcess` is own money beyond its items (the legacy flow
 * already turned such overpayments into advance credit).
 */
function materializeLines(challan, options = {}) {
  const lines = buildChallanLines(challan, options);
  const { ownMoney } = legacyMoneySplit(challan);
  const { lines: filled, leftover } = allocateInOrder(lines, ownMoney);
  return { lines: filled, legacyExcess: leftover };
}

/**
 * Older challans carried (as arrears) into `root`, deepest first, so the oldest debt is paid first.
 * @param {Object} root - FeeChallan
 * @param {Map<string, Object>} challanById - every challan the chain may touch
 * @returns {Array<Object>} older challans, oldest first
 */
function buildArrearsChain(root, challanById) {
  const ordered = [];
  const done = new Set();
  const visit = (challan, path) => {
    const allocs = [...(challan.arrearAllocations || [])].sort((a, b) =>
      (Number(a.sourceInstallmentNumber || 0) - Number(b.sourceInstallmentNumber || 0)));
    for (const alloc of allocs) {
      const srcId = idOf(alloc.sourceChallanId);
      if (!srcId) {
        throw new PaymentError('INTEGRITY_ARREARS_SOURCE', `Challan ${challan.challanNo} carries arrears that are not linked to an older challan.`, 409);
      }
      if (path.has(srcId)) {
        throw new PaymentError('INTEGRITY_ARREARS_CYCLE', `Challan ${challan.challanNo} has a circular arrears chain.`, 409);
      }
      const src = challanById.get(srcId);
      if (!src) {
        throw new PaymentError('INTEGRITY_ARREARS_MISSING', `Challan ${challan.challanNo} carries arrears from a challan that no longer exists (${alloc.sourceChallanNo || srcId}).`, 409);
      }
      if (!CARRIED_STATUSES.has(String(src.status).toUpperCase())) {
        throw new PaymentError('INTEGRITY_ARREARS_OPEN', `Challan ${src.challanNo} is carried into ${challan.challanNo} as arrears but is still ${src.status}; it would be billed twice.`, 409);
      }
      if (done.has(srcId)) continue;
      visit(src, new Set([...path, srcId]));
      done.add(srcId);
      ordered.push(src);
    }
  };
  visit(root, new Set([idOf(root)]));
  return ordered;
}

/**
 * Chooses advance-credit entries to use, oldest first.
 * @param {Array<Object>} ledgers - StudentCreditLedger entries
 * @param {number} amount
 */
function planAdvanceCredit(ledgers, amount) {
  const wanted = whole(amount, 'Advance credit to use');
  if (wanted === 0) return [];
  const usable = (ledgers || [])
    .filter(l => String(l.status || '').toUpperCase() === 'AVAILABLE' && Number(l.remainingAmount) > 0)
    .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0) || idOf(a).localeCompare(idOf(b)));
  const available = usable.reduce((s, l) => s + Number(l.remainingAmount), 0);
  if (wanted > available) {
    throw new PaymentError('ADVANCE_INSUFFICIENT', `Only ${available} advance credit is available (requested ${wanted}).`);
  }
  let rem = wanted;
  const sources = [];
  for (const l of usable) {
    if (rem === 0) break;
    const take = Math.min(rem, storedWhole(l.remainingAmount, 'advance credit balance'));
    sources.push({ ledgerId: idOf(l), amount: take });
    rem -= take;
  }
  return sources;
}

/** Challan status from its lines. Carried-forward challans stay SUPERSEDED until 100% paid, then SETTLED. */
function deriveChallanStatus(lines, { carriedForward = false } = {}) {
  const pending = lines.reduce((s, l) => s + pendingOf(l), 0);
  if (carriedForward) return pending === 0 ? 'SETTLED' : 'SUPERSEDED';
  return pending === 0 ? 'PAID' : 'PARTIAL';
}

const sumBy = (items, fn) => items.reduce((s, x) => s + fn(x), 0);

/**
 * Plans one payment on a fee challan. Pure: returns everything the writer must persist.
 *
 * @param {Object} input
 * @param {Object} input.challan - the challan being paid (must be PENDING / PARTIAL / OVERDUE)
 * @param {Array<Object>} input.lines - its current lines (materialized), each with an _id
 * @param {Array<{challan:Object, lines:Array}>} [input.olderChallans] - arrears chain, oldest first, with their lines
 * @param {number} [input.expectedArrearsPending] - arrears the challan still shows as owed; must equal the chain's pending
 * @param {number} [input.cash]
 * @param {number} [input.advanceToUse]
 * @param {Array<Object>} [input.creditLedgers] - student's advance credit entries
 * @param {{amount:number, reason:string, permitted:boolean}} [input.discount]
 * @param {Date|string} input.paidDate
 * @param {Date} input.now - current time (passed in so the function stays pure)
 * @param {number} [input.lateFeeRatePerDay]
 * @param {boolean} input.hasPriorPayment - true once any payment was taken (late fee is frozen)
 *
 * Inactive students (struck off, expelled, passed out) may still pay what they owe (decided 2026-12-04).
 */
function planPayment(input) {
  const { challan } = input;
  if (!challan) throw new PaymentError('CHALLAN_NOT_FOUND', 'Challan not found.', 404);
  const challanNo = challan.challanNo;
  const status = String(challan.status || '').toUpperCase();

  // 1. Challan state
  if (status === 'VOID') throw new PaymentError('CHALLAN_VOID', `Challan ${challanNo} is void.`, 409);
  if (status === 'PAID') throw new PaymentError('CHALLAN_PAID', `Challan ${challanNo} is already fully paid.`, 409);
  if (CARRIED_STATUSES.has(status)) {
    throw new PaymentError('CHALLAN_CARRIED_FORWARD', `Challan ${challanNo} was carried forward to a newer challan; take the payment on the latest challan.`, 409);
  }
  if (!OPEN_STATUSES.has(status)) throw new PaymentError('CHALLAN_STATUS', `Challan ${challanNo} has an unknown status (${challan.status}).`, 409);

  // 2. Amounts and date
  const cash = whole(input.cash, 'Cash amount');
  const advanceToUse = whole(input.advanceToUse, 'Advance credit to use');
  const discountAmount = whole(input.discount?.amount, 'Discount');
  if (cash + advanceToUse + discountAmount === 0) {
    throw new PaymentError('INVALID_AMOUNT', 'Enter a payment amount, advance credit or discount.');
  }
  if (!input.now) throw new PaymentError('INVALID_DATE', 'Current time is required.');
  if (input.paidDate === undefined || input.paidDate === null || input.paidDate === '') {
    throw new PaymentError('INVALID_DATE', 'Payment date is required.');
  }
  const paidDay = pktDay(input.paidDate);
  if (paidDay > pktDay(input.now)) throw new PaymentError('INVALID_DATE', 'Payment date cannot be in the future.');
  if (challan.createdAt && paidDay < pktDay(challan.createdAt)) {
    throw new PaymentError('INVALID_DATE', 'Payment date cannot be before the challan was created.');
  }

  // 3. Lines (root + arrears chain) with integrity checks
  const rootLines = (input.lines || []).map(l => ({ ...l }));
  if (rootLines.length === 0) throw new PaymentError('INTEGRITY_NO_LINES', `Challan ${challanNo} has no items.`, 409);
  const older = (input.olderChallans || []).map(o => ({ challan: o.challan, lines: (o.lines || []).map(l => ({ ...l })) }));
  for (const l of [...rootLines, ...older.flatMap(o => o.lines)]) {
    if (!l._id) throw new PaymentError('INTEGRITY_LINE', `Line ${l.lineKey} has no id.`, 409);
    if (pendingOf(l) < 0) throw new PaymentError('INTEGRITY_LINE', `Line ${l.lineKey} is over-paid.`, 409);
  }
  const arrearsPending = sumBy(older, o => sumBy(o.lines, pendingOf));
  if (input.expectedArrearsPending !== undefined && whole(input.expectedArrearsPending, 'expected arrears') !== arrearsPending) {
    throw new PaymentError(
      'INTEGRITY_ARREARS_MISMATCH',
      `Challan ${challanNo} shows ${input.expectedArrearsPending} arrears owed, but its older challans have ${arrearsPending} unpaid. Payment blocked until the records are reconciled.`,
      409,
      { expected: input.expectedArrearsPending, found: arrearsPending }
    );
  }

  // 4. Late fee: set at the first payment (as of the payment date), frozen afterwards
  const lateLine = rootLines.find(l => l.kind === 'LATE_FEE');
  let lateFeeAsOfPayment = lateLine ? lateLine.billed : 0;
  if (lateLine && !input.hasPriorPayment) {
    lateFeeAsOfPayment = computeLateFee({ dueDate: challan.dueDate, ratePerDay: input.lateFeeRatePerDay, asOf: input.paidDate });
    if (lateFeeAsOfPayment < (lateLine.paid || 0)) {
      throw new PaymentError('INTEGRITY_LATE_FEE', `Late fee already paid (${lateLine.paid}) exceeds the late fee as of the payment date.`, 409);
    }
    lateLine.billed = lateFeeAsOfPayment;
  }

  const ownPendingBeforeDiscount = sumBy(rootLines, pendingOf);
  if (ownPendingBeforeDiscount + arrearsPending === 0) {
    throw new PaymentError('NOTHING_DUE', `Nothing is due on challan ${challanNo}.`, 409);
  }

  // 5. Discount (tuition only, permitted users, with a reason, never on 100% scholarship)
  const tuition = rootLines.find(l => l.kind === 'TUITION');
  if (discountAmount > 0) {
    if (!input.discount?.permitted) throw new PaymentError('DISCOUNT_NOT_PERMITTED', 'You do not have permission to give discounts.', 403);
    if (!String(input.discount.reason || '').trim()) throw new PaymentError('DISCOUNT_REASON_REQUIRED', 'A reason is required for a discount.');
    if (challan.isScholarship100) throw new PaymentError('DISCOUNT_SCHOLARSHIP', 'This challan already has a 100% scholarship.');
    const tuitionPending = tuition ? pendingOf(tuition) : 0;
    if (discountAmount > tuitionPending) {
      throw new PaymentError('DISCOUNT_TOO_LARGE', `Discount (${discountAmount}) cannot exceed the unpaid tuition (${tuitionPending}).`);
    }
    tuition.discount = (tuition.discount || 0) + discountAmount;
  }

  const dueAfterDiscount = sumBy(rootLines, pendingOf) + arrearsPending;
  const funds = cash + advanceToUse;
  if (funds === 0 && dueAfterDiscount > 0) {
    throw new PaymentError('DISCOUNT_DOES_NOT_CLEAR', `A discount without payment must clear the challan; ${dueAfterDiscount} would still be due.`);
  }
  if (funds > 0 && dueAfterDiscount === 0) {
    throw new PaymentError('NOTHING_DUE_AFTER_DISCOUNT', 'The discount already clears this challan; remove the payment amount.');
  }
  if (advanceToUse > dueAfterDiscount) {
    throw new PaymentError('ADVANCE_EXCEEDS_DUE', `Advance credit (${advanceToUse}) cannot exceed the amount due (${dueAfterDiscount}).`);
  }
  const advanceSources = planAdvanceCredit(input.creditLedgers, advanceToUse);

  // 6. Place money: arrears chain (oldest first), then this challan's items
  let pool = funds;
  const allocations = [];
  const olderResults = older.map(({ challan: oc, lines }) => {
    const { lines: updated, placed, leftover } = allocateInOrder(lines, pool);
    pool = leftover;
    for (const p of placed) allocations.push(toAllocation(oc, p, true));
    return {
      challanId: idOf(oc),
      challanNo: oc.challanNo,
      lines: updated,
      allocated: sumBy(placed, p => p.amount),
      status: deriveChallanStatus(updated, { carriedForward: true }),
    };
  });
  const rootResult = allocateInOrder(rootLines, pool);
  for (const p of rootResult.placed) allocations.push(toAllocation(challan, p, false));
  const overpayment = rootResult.leftover; // only cash can be left over (advance <= due)

  const newRootStatus = deriveChallanStatus(rootResult.lines);
  const byKind = (kinds, arrears = false) => sumBy(allocations.filter(a => a.isArrears === arrears && kinds.includes(a.kind)), a => a.amount);

  return {
    challanId: idOf(challan),
    challanNo,
    cash,
    advanceUsed: advanceToUse,
    advanceSources,
    discount: { amount: discountAmount, reason: discountAmount > 0 ? String(input.discount.reason).trim() : '' },
    lateFeeAsOfPayment,
    overpayment,
    allocations,
    root: {
      lines: rootResult.lines,
      status: newRootStatus,
      legacy: projectLegacyFields(challan, rootResult.lines, { cash, advanceUsed: advanceToUse, status: newRootStatus }),
    },
    olderChallans: olderResults.filter(r => r.allocated > 0),
    breakdown: {
      arrears: sumBy(allocations.filter(a => a.isArrears), a => a.amount),
      tuition: byKind(['TUITION']),
      lateFee: byKind(['LATE_FEE']),
      heads: byKind(['HEAD', 'CUSTOM_HEAD']),
      absenteeFine: byKind(['ABSENTEE_FINE']),
      overpayment,
      discount: discountAmount,
    },
  };
}

function toAllocation(challan, { line, amount }, isArrears) {
  return {
    challanId: idOf(challan),
    challanNo: challan.challanNo || '',
    lineId: idOf(line._id),
    lineKey: line.lineKey,
    kind: line.kind,
    headId: line.headId ? idOf(line.headId) : null,
    name: line.name,
    isArrears,
    amount,
  };
}

/**
 * Keeps the legacy challan fields (read by existing screens and reports) consistent with the lines.
 * paidAmount stays "cash received on this challan" (including any overpayment), as in the legacy flow.
 */
function projectLegacyFields(challan, lines, { cash, advanceUsed, status }) {
  const no = challan.challanNo;
  const line = (kind) => lines.find(l => l.kind === kind);
  const base = line('TUITION')?.billed || 0;
  const discount = line('TUITION')?.discount || 0;
  const late = line('LATE_FEE')?.billed || 0;
  const heads = sumBy(lines.filter(l => ['HEAD', 'CUSTOM_HEAD', 'ABSENTEE_FINE'].includes(l.kind)), l => l.billed);
  const arrears = storedWhole(challan.arrearsAmount, 'arrears', no);
  const advanceApplied = storedWhole(challan.advanceApplied, 'advance applied', no) + advanceUsed;
  const grossAmount = base + heads + arrears + late;
  const netPayable = Math.max(0, grossAmount - discount - advanceApplied);
  return {
    lateFeeAmount: late,
    fineAmount: late,
    discountAmount: discount,
    discount,
    advanceApplied,
    paidAmount: storedWhole(challan.paidAmount, 'paid amount', no) + cash,
    grossAmount,
    netPayable,
    totalAmount: netPayable,
    status,
  };
}

/**
 * Plans reversing one posted payment (never deletes anything). Pure.
 *
 * Refuses when undoing would leave other records wrong:
 *  - a newer posted payment touched the same challans (undo newest first, so item order stays valid)
 *  - the challan has since been carried forward into a newer challan
 *  - the overpayment credit from this payment has already been used
 *
 * @param {Object} input
 * @param {Object} input.payment - FeePayment
 * @param {Object} input.challan - the challan the payment was taken on
 * @param {Array<Object>} input.lines - its lines
 * @param {Array<{challan:Object, lines:Array}>} input.olderChallans - older challans this payment paid into
 * @param {Array<string>} input.laterPaymentNos - newer posted payments touching the same challans
 * @param {Object|null} input.overpaymentLedger - credit entry created by this payment
 * @param {string} input.reason
 * @param {Date} input.now
 */
function planReversal(input) {
  const { payment, challan } = input;
  if (!payment) throw new PaymentError('PAYMENT_NOT_FOUND', 'Payment not found.', 404);
  if (payment.status === 'REVERSED') throw new PaymentError('ALREADY_REVERSED', `Payment ${payment.paymentNo} is already reversed.`, 409);
  if (payment.migratedFromLegacy) throw new PaymentError('LEGACY_PAYMENT', `Payment ${payment.paymentNo} was recorded before the item-level flow and cannot be reversed here.`, 409);
  const reason = String(input.reason || '').trim();
  if (!reason) throw new PaymentError('REASON_REQUIRED', 'A reason is required to reverse a payment.');
  if (!challan) throw new PaymentError('CHALLAN_NOT_FOUND', 'Challan not found.', 404);
  if ((input.laterPaymentNos || []).length > 0) {
    throw new PaymentError(
      'LATER_PAYMENTS_EXIST',
      `Reverse the newer payment(s) on these challans first: ${input.laterPaymentNos.join(', ')}.`,
      409,
      { laterPayments: input.laterPaymentNos }
    );
  }
  const status = String(challan.status || '').toUpperCase();
  if (status === 'VOID') throw new PaymentError('CHALLAN_VOID', `Challan ${challan.challanNo} is void.`, 409);
  if (CARRIED_STATUSES.has(status) || challan.supersededBy) {
    throw new PaymentError('CHALLAN_CARRIED_FORWARD', `Challan ${challan.challanNo} was already carried forward to a newer challan; this payment can no longer be reversed.`, 409);
  }
  if (payment.overpayment > 0) {
    const l = input.overpaymentLedger;
    const untouched = l && String(l.status).toUpperCase() === 'AVAILABLE' && Number(l.remainingAmount) === payment.overpayment &&
      Number(l.amount) === payment.overpayment && (l.allocations || []).length === 0;
    if (!untouched) {
      throw new PaymentError('OVERPAYMENT_USED', `The ${payment.overpayment} advance credit from this payment has already been used; reverse that use first.`, 409);
    }
  }

  // Take each allocation back off its line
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
  const discountAmount = Number(payment.discount?.amount || 0);
  if (discountAmount > 0) {
    const tuition = rootLines.find(l => l.kind === 'TUITION');
    if (!tuition || (tuition.discount || 0) < discountAmount) {
      throw new PaymentError('INTEGRITY_LINE', `The tuition discount no longer includes this payment's ${discountAmount}.`, 409);
    }
    tuition.discount -= discountAmount;
  }

  // Status: paid / partly paid / back to unpaid (overdue when past the due date)
  const cash = payment.cashAmount || 0;
  const advanceUsed = payment.advanceUsed || 0;
  const remainingPaid = storedWhole(challan.paidAmount, 'paid amount', challan.challanNo) - cash;
  const remainingAdvance = storedWhole(challan.advanceApplied, 'advance applied', challan.challanNo) - advanceUsed;
  if (remainingPaid < 0 || remainingAdvance < 0) {
    throw new PaymentError('INTEGRITY_AMOUNTS', `Challan ${challan.challanNo} shows less paid than this payment recorded.`, 409);
  }
  const pending = sumBy(rootLines, pendingOf);
  let newStatus;
  if (pending === 0) newStatus = 'PAID';
  else if (rootLines.some(l => (l.paid || 0) > 0) || remainingPaid > 0 || remainingAdvance > 0) newStatus = 'PARTIAL';
  else newStatus = challan.dueDate && pktDay(input.now) > pktDay(challan.dueDate) ? 'OVERDUE' : 'PENDING';

  return {
    paymentId: idOf(payment),
    paymentNo: payment.paymentNo,
    reason,
    cash,
    advanceUsed,
    advanceSources: payment.advanceSources || [],
    overpaymentLedgerId: payment.overpayment > 0 ? idOf(input.overpaymentLedger) : null,
    root: {
      lines: rootLines,
      status: newStatus,
      legacy: projectLegacyFields(challan, rootLines, { cash: -cash, advanceUsed: -advanceUsed, status: newStatus }),
    },
    olderChallans: older.map(o => ({
      challanId: idOf(o.challan),
      challanNo: o.challan.challanNo,
      lines: o.lines,
      released: released.get(idOf(o.challan)) || 0,
      status: deriveChallanStatus(o.lines, { carriedForward: true }),
    })),
  };
}

// ===========================================================================
// WRITER — loads everything inside one MongoDB transaction, plans with the pure
// functions above, and persists the plan atomically. Nothing is written outside
// the transaction, so a failure at any point leaves the database unchanged.
// ===========================================================================

const mongoose = require('mongoose');

// Lazy model access: models/index.js is only required when the writer runs, so the
// pure planner above stays importable without a database (unit tests).
const models = () => require('../models');

let transactionsSupported; // cached: true / false once checked

/** True when MongoDB runs as a replica set (multi-document transactions available). */
async function supportsTransactions(connection = mongoose.connection) {
  if (transactionsSupported === undefined) {
    const hello = await connection.db.admin().command({ hello: 1 });
    transactionsSupported = Boolean(hello.setName);
  }
  return transactionsSupported;
}

/**
 * Runs fn(session, onRollback) in a transaction when the database supports it. Without transactions
 * (production before the replica-set switch) fn runs directly and every undo step registered with
 * onRollback runs, newest first, if fn throws. Callers order their writes so the risky one comes first.
 */
async function runAtomically(fn) {
  if (await supportsTransactions()) {
    let out;
    await mongoose.connection.transaction(async (session) => { out = await fn(session, () => {}); });
    return out;
  }
  const undo = [];
  try {
    return await fn(null, (step) => undo.push(step));
  } catch (err) {
    for (const step of undo.reverse()) {
      try { await step(); } catch (undoErr) { console.error('[runAtomically] undo step failed:', undoErr); }
    }
    throw err;
  }
}

/** Refuses to run without transaction support (MongoDB must be a replica set). */
async function assertTransactionsSupported(connection = mongoose.connection) {
  if (!(await supportsTransactions(connection))) {
    throw new PaymentError(
      'TRANSACTIONS_UNAVAILABLE',
      'Fee challans cannot be generated, paid, edited or reversed: the database is not running as a replica set, so the change could not be saved safely.',
      503
    );
  }
}

const PKT_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' });
const pktDateString = (d) => PKT_DATE.format(new Date(d));
const pad = (n) => String(n).padStart(6, '0');
const isDuplicateKey = (err, field) => err && (err.code === 11000 || err.code === 11001) && (!field || Object.keys(err.keyPattern || err.keyValue || {}).includes(field));

/**
 * Loads a challan, its arrears chain and their lines. Challans without lines get them created
 * from their legacy money (returned as unsaved documents, saved by the writer in the same transaction).
 */
async function loadPaymentContext(challanId, session) {
  const { FeeChallan, FeeChallanLine, FeeHead } = models();
  const root = await FeeChallan.findById(challanId).session(session).lean();
  if (!root) throw new PaymentError('CHALLAN_NOT_FOUND', 'Challan not found.', 404);

  // Collect every challan reachable through arrearAllocations (the chain is short; at most a few hops)
  const byId = new Map([[String(root._id), root]]);
  let frontier = [root];
  while (frontier.length > 0) {
    const ids = [...new Set(frontier.flatMap(c => (c.arrearAllocations || []).map(a => idOf(a.sourceChallanId)).filter(Boolean)))]
      .filter(id => !byId.has(id));
    if (ids.length === 0) break;
    const found = await FeeChallan.find({ _id: { $in: ids } }).session(session).lean();
    for (const c of found) byId.set(String(c._id), c);
    frontier = found;
  }
  const chain = buildArrearsChain(root, byId);

  const all = [root, ...chain];
  const stored = await FeeChallanLine.find({ challanId: { $in: all.map(c => c._id) } }).session(session);
  const docsByChallan = new Map(all.map(c => [String(c._id), []]));
  for (const doc of stored) docsByChallan.get(String(doc.challanId)).push(doc);

  let headPriorityById = null;
  const linesFor = async (c) => {
    const docs = docsByChallan.get(String(c._id));
    if (docs.length > 0) return docs;
    if (!headPriorityById) {
      const heads = await FeeHead.find({}).select('priority').session(session).lean();
      headPriorityById = new Map(heads.map(h => [String(h._id), Number.isInteger(h.priority) ? h.priority : DEFAULT_HEAD_PRIORITY]));
    }
    // First time on the new flow: build the items and place the money the challan already holds
    const { lines } = materializeLines(c, { headPriorityById });
    return lines.map(l => new FeeChallanLine({
      ...l,
      challanId: c._id,
      studentId: c.studentId,
      sessionId: c.sessionId || null,
      month: c.month || '',
      installmentNumber: c.installmentNumber,
    }));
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

/**
 * Takes a payment on a fee challan through flow v2.
 *
 * @param {Object} request
 * @param {string} request.challanId
 * @param {string} request.requestKey - unique per payment attempt (the payment dialog makes one when it opens)
 * @param {number} [request.cash]
 * @param {number} [request.advanceToUse]
 * @param {number} [request.discountAmount]
 * @param {string} [request.discountReason]
 * @param {string|Date} request.paidDate
 * @param {string} [request.paymentMode]
 * @param {string} [request.walletId] - required when cash > 0
 * @param {string} [request.remarks]
 * @param {Object} reqUser - authenticated user ({ id, role, name })
 * @param {Object} [options]
 * @param {Date} [options.now]
 * @param {Function} [options.hasPermission] - (user, module, sub, action) => Promise<boolean>
 * @param {Function} [options.failAfterWrites] - test hook: called inside the transaction after all writes
 */
async function payChallan(request, reqUser, options = {}) {
  const { FeePayment, FeeSettings, User } = models();
  const now = options.now || new Date();
  const hasPermission = options.hasPermission || require('../middlewares/rbac').hasPermission;

  const requestKey = String(request.requestKey || '').trim();
  if (requestKey.length < 8 || requestKey.length > 100) {
    throw new PaymentError('REQUEST_KEY_REQUIRED', 'A payment request key (8-100 characters) is required.');
  }
  if (!mongoose.Types.ObjectId.isValid(String(request.challanId || ''))) {
    throw new PaymentError('CHALLAN_NOT_FOUND', 'Challan not found.', 404);
  }

  // Same request again (double click / retry): return the first result, never pay twice
  const existing = await FeePayment.findOne({ requestKey }).lean();
  if (existing) return { duplicate: true, payment: existing };

  await assertTransactionsSupported();
  const settings = (await FeeSettings.findOne().lean()) || {};

  const cash = whole(request.cash, 'Cash amount');
  const discountAmount = whole(request.discountAmount, 'Discount');
  if (cash > 0 && !request.walletId) {
    throw new PaymentError('WALLET_REQUIRED', 'Select the account the cash was received into.');
  }
  const permitted = discountAmount > 0 ? await hasPermission(reqUser, 'Fee Management', 'challans', 'discount') : false;
  const user = reqUser?.id && mongoose.Types.ObjectId.isValid(String(reqUser.id))
    ? await User.findById(reqUser.id).select('name').lean()
    : null;
  const userName = user?.name || reqUser?.name || 'System';

  try {
    let result;
    await mongoose.connection.transaction(async (session) => {
      result = await writePayment({
        request: { ...request, requestKey, cash, discountAmount },
        settings, now, permitted, reqUser, userName, session, failAfterWrites: options.failAfterWrites,
      });
    });
    return result;
  } catch (err) {
    if (isDuplicateKey(err, 'requestKey')) {
      const first = await FeePayment.findOne({ requestKey }).lean();
      if (first) return { duplicate: true, payment: first };
    }
    if (err instanceof mongoose.Error.VersionError || err?.errorLabels?.includes?.('TransientTransactionError') || err?.code === 112) {
      throw new PaymentError('CONFLICT', 'This challan was changed by someone else while saving. Please reload and try again.', 409);
    }
    throw err;
  }
}

async function writePayment({ request, settings, now, permitted, reqUser, userName, session, failAfterWrites }) {
  const {
    FeeChallan, FeeChallanLine, FeePayment, Counter, StudentCreditLedger,
    FeePaymentReceipt, Student, Wallet, WalletTransaction,
  } = models();

  const { root, rootDocs, olderDocs } = await loadPaymentContext(request.challanId, session);
  const creditLedgers = await StudentCreditLedger.find({
    studentId: root.studentId, status: 'AVAILABLE', remainingAmount: { $gt: 0 },
  }).session(session).lean();
  const hasPriorPayment = Number(root.paidAmount || 0) > 0 ||
    Boolean(await FeePayment.exists({ challanId: root._id, status: 'POSTED', source: { $ne: 'GENERATION_ADVANCE' } }).session(session));
  const { arrearsPaid } = legacyMoneySplit(root);

  const plan = planPayment({
    challan: root,
    lines: rootDocs.map(asPlain),
    olderChallans: olderDocs.map(o => ({ challan: o.challan, lines: o.docs.map(asPlain) })),
    expectedArrearsPending: storedWhole(root.arrearsAmount, 'arrears', root.challanNo) - arrearsPaid,
    cash: request.cash,
    advanceToUse: request.advanceToUse,
    creditLedgers,
    discount: { amount: request.discountAmount, reason: request.discountReason, permitted },
    paidDate: request.paidDate,
    now,
    lateFeeRatePerDay: Number(root.lateFeeRatePerDay || settings.lateFeeRatePerDay || 0),
    hasPriorPayment,
  });

  // 1. Lines: apply planned values, save existing (version-checked) and new ones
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

  // 2. Numbers (rolled back with the transaction if anything fails)
  const paymentNo = `PAY-${pad(await Counter.next('feePayment', session))}`;
  const studentId = root.studentId;
  const paidDate = new Date(request.paidDate);

  // 3. Advance credit used: take from ledgers, refusing if another payment already used it
  for (const src of plan.advanceSources) {
    const ledger = await StudentCreditLedger.findOneAndUpdate(
      { _id: src.ledgerId, status: 'AVAILABLE', remainingAmount: { $gte: src.amount } },
      {
        $inc: { remainingAmount: -src.amount },
        $push: { allocations: { targetChallanId: root._id, targetChallanNo: root.challanNo, amountApplied: src.amount, appliedAt: now } },
      },
      { session, returnDocument: 'after' }
    );
    if (!ledger) throw new PaymentError('CONFLICT', 'Advance credit was used by another payment. Please reload and try again.', 409);
    if (ledger.remainingAmount === 0) await StudentCreditLedger.updateOne({ _id: ledger._id }, { $set: { status: 'EXHAUSTED' } }, { session });
  }

  // 4. Overpayment becomes advance credit
  let overpaymentLedgerId = null;
  if (plan.overpayment > 0) {
    const [ledger] = await StudentCreditLedger.create([{
      studentId, sourceChallanId: root._id, sourceChallanNo: root.challanNo,
      amount: plan.overpayment, remainingAmount: plan.overpayment, status: 'AVAILABLE',
      notes: `Overpayment on Challan #${root.challanNo} (${paymentNo})`,
    }], { session });
    overpaymentLedgerId = ledger._id;
  }

  // 5. Wallet (cash only): atomic balance change + transaction record
  let wallet = null;
  let walletTx = null;
  const student = await Student.findById(studentId).select('fName lName rollNumber installments').session(session).lean();
  const studentName = student ? `${student.fName || ''} ${student.lName || ''}`.trim() : '';
  if (plan.cash > 0) {
    wallet = await Wallet.findOneAndUpdate(
      { _id: request.walletId, status: 'ACTIVE' },
      { $inc: { currentBalance: plan.cash } },
      { session, returnDocument: 'after' }
    );
    if (!wallet) throw new PaymentError('WALLET_NOT_FOUND', 'The selected account does not exist or is inactive.');
    [walletTx] = await WalletTransaction.create([{
      transactionType: 'FEE', category: 'FEE', destinationWallet: wallet._id, amount: plan.cash,
      date: pktDateString(paidDate), month: root.month || (root.installmentNumber ? `Inst #${root.installmentNumber}` : ''),
      referenceNo: root.challanNo, challanId: root._id, challanNumber: root.challanNo,
      studentName, rollNumber: student?.rollNumber || '', paymentMode: request.paymentMode || 'Cash',
      description: request.remarks || `Fee collection for Challan #${root.challanNo} (${root.month || ''}) - ${studentName} [${paymentNo}]`,
      performedBy: reqUser?.id || null, performedByName: userName, balanceAfterDestination: wallet.currentBalance,
    }], { session });
  }

  // 6. Challans: the paid one gets the projected legacy fields; older ones their settlement
  const rootUpdate = await FeeChallan.updateOne(
    { _id: root._id, updatedAt: root.updatedAt },
    {
      $set: {
        ...plan.root.legacy,
        paymentFlowVersion: 2,
        paidDate,
        paymentMode: request.paymentMode || (plan.cash > 0 ? 'Cash' : (plan.advanceUsed > 0 ? 'Advance Credit' : 'Discount')),
        receivedBy: reqUser?.id || null,
        receivedByName: userName,
        paidBy: userName,
        ...(wallet ? { walletId: wallet._id, walletName: wallet.name } : {}),
        ...(request.remarks !== undefined ? { remarks: String(request.remarks) } : {}),
      },
    },
    { session }
  );
  if (rootUpdate.matchedCount !== 1) throw new PaymentError('CONFLICT', 'This challan was changed by someone else while saving. Please reload and try again.', 409);

  const touched = new Map(plan.olderChallans.map(o => [o.challanId, o]));
  for (const { challan: oc } of olderDocs) {
    const t = touched.get(String(oc._id));
    const res = await FeeChallan.updateOne(
      { _id: oc._id, updatedAt: oc.updatedAt },
      t
        ? { $set: { paymentFlowVersion: 2, status: t.status, settledByChallanId: root._id, settledByChallanNo: root.challanNo }, $inc: { settledViaArrearsAmount: t.allocated } }
        : { $set: { paymentFlowVersion: 2 } },
      { session }
    );
    if (res.matchedCount !== 1) throw new PaymentError('CONFLICT', `Challan ${oc.challanNo} was changed while saving. Please reload and try again.`, 409);
  }

  // 7. Student: instalment records (for existing screens) and advance balance
  if (student) {
    const set = {};
    const arrayFilters = [];
    const instFor = (c) => (student.installments || []).find(i =>
      (c.installmentId && String(i._id) === String(c.installmentId)) ||
      (!c.installmentId && c.installmentNumber && i.installmentNumber === c.installmentNumber));
    const rootInst = instFor(root);
    if (rootInst) {
      const lg = plan.root.legacy;
      const paid = Number(rootInst.paidAmount || 0) + plan.cash + plan.advanceUsed;
      set['installments.$[r].paidAmount'] = paid;
      set['installments.$[r].status'] = plan.root.status;
      set['installments.$[r].pendingAmount'] = Math.max(0, lg.netPayable - lg.paidAmount);
      if (plan.discount.amount > 0) {
        set['installments.$[r].discount'] = lg.discountAmount;
        set['installments.$[r].discountAmount'] = lg.discountAmount;
      }
      arrayFilters.push({ 'r._id': rootInst._id });
    }
    plan.olderChallans.forEach((o, i) => {
      const oc = olderDocs.find(x => String(x.challan._id) === o.challanId)?.challan;
      const inst = oc && instFor(oc);
      if (!inst) return;
      const key = `o${i}`;
      if (o.status === 'SETTLED') {
        set[`installments.$[${key}].status`] = 'SETTLED';
        set[`installments.$[${key}].pendingAmount`] = 0;
      } else {
        const paid = Number(inst.paidAmount || 0) + o.allocated;
        set[`installments.$[${key}].paidAmount`] = paid;
        set[`installments.$[${key}].pendingAmount`] = Math.max(0, Number(inst.amount || 0) - paid);
      }
      arrayFilters.push({ [`${key}._id`]: inst._id });
    });
    const credit = await StudentCreditLedger.aggregate([
      { $match: { studentId: new mongoose.Types.ObjectId(String(studentId)), status: 'AVAILABLE' } },
      { $group: { _id: null, total: { $sum: '$remainingAmount' } } },
    ]).session(session);
    set.advanceBalance = Math.max(0, credit[0]?.total || 0);
    await Student.updateOne({ _id: studentId }, { $set: set }, { session, arrayFilters });
  }

  // 8. Legacy receipts (existing receipt screens and reports read these)
  let legacyReceiptId = null;
  if (plan.cash > 0 || plan.advanceUsed > 0) {
    const [receipt] = await FeePaymentReceipt.create([{
      receiptNo: `REC-V2-${pad(await Counter.next('feeReceipt', session))}`,
      challanType: 'FeeChallan', challanId: root._id, studentId,
      amountPaid: plan.cash, walletId: wallet?._id, paymentMode: request.paymentMode || 'Cash', paidDate,
      recordedBy: reqUser?.id || null,
      allocatedToArrears: plan.breakdown.arrears, allocatedToLateFee: plan.breakdown.lateFee,
      allocatedToHeads: plan.breakdown.heads + plan.breakdown.absenteeFine, allocatedToTuition: plan.breakdown.tuition,
      excessCredited: plan.overpayment, advanceCreditUsed: plan.advanceUsed,
      receiptType: plan.cash > 0 ? 'DIRECT' : 'ADVANCE_SETTLEMENT',
      remarks: `${paymentNo}${request.remarks ? ` - ${request.remarks}` : ''}`,
    }], { session });
    legacyReceiptId = receipt._id;
  }
  const arrearsReceiptIds = [];
  for (const o of plan.olderChallans) {
    const oc = olderDocs.find(x => String(x.challan._id) === o.challanId).challan;
    const [arrearsReceipt] = await FeePaymentReceipt.create([{
      receiptNo: `REC-V2-${pad(await Counter.next('feeReceipt', session))}`,
      challanType: 'FeeChallan', challanId: oc._id, studentId, receiptType: 'ARREARS_SETTLEMENT',
      amountPaid: 0, settledViaArrearsAmount: o.allocated, sourceChallanId: root._id, sourceChallanNo: root.challanNo,
      paymentMode: 'Arrears Transfer', paidDate, recordedBy: reqUser?.id || null,
      remarks: `Settled via arrears on Challan #${root.challanNo} (${paymentNo})`,
    }], { session });
    arrearsReceiptIds.push(arrearsReceipt._id);
  }

  // 9. The payment record (unique requestKey makes a concurrent duplicate fail and roll back)
  const [payment] = await FeePayment.create([{
    paymentNo, requestKey: request.requestKey, source: request.source || 'PAYMENT',
    challanId: root._id, challanNo: root.challanNo, studentId, sessionId: root.sessionId || null,
    cashAmount: plan.cash, advanceUsed: plan.advanceUsed, advanceSources: plan.advanceSources,
    discount: plan.discount.amount > 0
      ? { amount: plan.discount.amount, reason: plan.discount.reason, approvedBy: reqUser?.id || null, approvedByName: userName }
      : { amount: 0, reason: '' },
    lateFeeAsOfPayment: plan.lateFeeAsOfPayment,
    overpayment: plan.overpayment, overpaymentLedgerId,
    allocations: plan.allocations,
    paidDate, paymentMode: request.paymentMode || 'Cash',
    walletId: wallet?._id || null, walletTransactionId: walletTx?._id || null, legacyReceiptId, arrearsReceiptIds,
    remarks: request.remarks || '', recordedBy: reqUser?.id || null, recordedByName: userName,
  }], { session });

  if (failAfterWrites) await failAfterWrites();

  return {
    duplicate: false,
    payment: payment.toObject(),
    challanStatus: plan.root.status,
    breakdown: plan.breakdown,
    overpayment: plan.overpayment,
  };
}

/**
 * Reverses one posted payment through flow v2. Nothing is deleted: lines, challans, credit, wallet and
 * receipts are restored with reversing entries, and the payment is marked REVERSED with who/why/when.
 *
 * @param {string} paymentId
 * @param {string} reason
 * @param {Object} reqUser
 * @param {Object} [options] - { now, failAfterWrites }
 */
async function reversePayment(paymentId, reason, reqUser, options = {}) {
  const { User } = models();
  const now = options.now || new Date();
  if (!mongoose.Types.ObjectId.isValid(String(paymentId || ''))) {
    throw new PaymentError('PAYMENT_NOT_FOUND', 'Payment not found.', 404);
  }
  if (!String(reason || '').trim()) throw new PaymentError('REASON_REQUIRED', 'A reason is required to reverse a payment.');
  await assertTransactionsSupported();
  const user = reqUser?.id && mongoose.Types.ObjectId.isValid(String(reqUser.id))
    ? await User.findById(reqUser.id).select('name').lean()
    : null;
  const userName = user?.name || reqUser?.name || 'System';

  try {
    let result;
    await mongoose.connection.transaction(async (session) => {
      result = await writeReversal({ paymentId, reason, reqUser, userName, now, session, failAfterWrites: options.failAfterWrites });
    });
    return result;
  } catch (err) {
    if (err instanceof mongoose.Error.VersionError || err?.errorLabels?.includes?.('TransientTransactionError') || err?.code === 112) {
      throw new PaymentError('CONFLICT', 'These records were changed by someone else while reversing. Please reload and try again.', 409);
    }
    throw err;
  }
}

async function writeReversal({ paymentId, reason, reqUser, userName, now, session, failAfterWrites }) {
  const {
    FeeChallan, FeeChallanLine, FeePayment, StudentCreditLedger, FeePaymentReceipt, Student, Wallet, WalletTransaction,
  } = models();

  const payment = await FeePayment.findById(paymentId).session(session);
  if (!payment) throw new PaymentError('PAYMENT_NOT_FOUND', 'Payment not found.', 404);
  const root = await FeeChallan.findById(payment.challanId).session(session).lean();
  const olderIds = [...new Set(payment.allocations.filter(a => a.isArrears).map(a => String(a.challanId)))];
  const touchedIds = [String(payment.challanId), ...olderIds];

  // Newer posted payments on any of these challans must be reversed first (newest first keeps item order valid)
  const others = await FeePayment.find({
    _id: { $ne: payment._id },
    status: 'POSTED',
    $or: [{ challanId: { $in: touchedIds } }, { 'allocations.challanId': { $in: touchedIds } }],
  }).select('paymentNo createdAt paidDate challanId').session(session).lean();
  const isNewer = (o) => o.createdAt > payment.createdAt || (+o.createdAt === +payment.createdAt && String(o._id) > String(payment._id));
  const laterPaymentNos = others.filter(isNewer).map(o => o.paymentNo);

  const lineDocs = await FeeChallanLine.find({ challanId: { $in: touchedIds } }).session(session);
  const olderChallans = olderIds.length > 0 ? await FeeChallan.find({ _id: { $in: olderIds } }).session(session).lean() : [];
  const overpaymentLedger = payment.overpaymentLedgerId
    ? await StudentCreditLedger.findById(payment.overpaymentLedgerId).session(session).lean()
    : null;

  const plain = payment.toObject({ virtuals: false });
  const plan = planReversal({
    payment: { ...plain, _id: String(plain._id) },
    challan: root,
    lines: lineDocs.filter(d => String(d.challanId) === String(payment.challanId)).map(asPlain),
    olderChallans: olderChallans.map(oc => ({ challan: oc, lines: lineDocs.filter(d => String(d.challanId) === String(oc._id)).map(asPlain) })),
    laterPaymentNos,
    overpaymentLedger,
    reason,
    now,
  });

  // 1. Lines back to their earlier paid / discount values (version-checked)
  const planned = new Map([...plan.root.lines, ...plan.olderChallans.flatMap(o => o.lines)].map(l => [String(l._id), l]));
  for (const doc of lineDocs) {
    const p = planned.get(String(doc._id));
    if (!p) continue;
    doc.paid = p.paid;
    doc.discount = p.discount || 0;
    if (doc.isModified()) await doc.save({ session });
  }

  // 2. Challan: legacy fields; payment date falls back to the latest remaining payment
  const remainingOnRoot = others.filter(o => String(o.challanId) === String(payment.challanId));
  const latestPaidDate = remainingOnRoot.reduce((d, o) => (!d || o.paidDate > d ? o.paidDate : d), null);
  const legacyMoneyLeft = plan.root.legacy.paidAmount > 0 || plan.root.legacy.advanceApplied > 0;
  const rootUpdate = await FeeChallan.updateOne(
    { _id: root._id, updatedAt: root.updatedAt },
    { $set: { ...plan.root.legacy, paidDate: latestPaidDate || (legacyMoneyLeft ? root.paidDate : null) } },
    { session }
  );
  if (rootUpdate.matchedCount !== 1) throw new PaymentError('CONFLICT', 'This challan was changed by someone else while reversing. Please reload and try again.', 409);

  for (const o of plan.olderChallans) {
    const oc = olderChallans.find(c => String(c._id) === o.challanId);
    const settledLeft = Number(oc.settledViaArrearsAmount || 0) - o.released;
    if (settledLeft < 0) throw new PaymentError('INTEGRITY_AMOUNTS', `Challan ${oc.challanNo} shows less settled than this payment placed on it.`, 409);
    const res = await FeeChallan.updateOne(
      { _id: oc._id, updatedAt: oc.updatedAt },
      {
        $set: {
          status: o.status,
          settledViaArrearsAmount: settledLeft,
          ...(settledLeft === 0 ? { settledByChallanId: null, settledByChallanNo: '' } : {}),
        },
      },
      { session }
    );
    if (res.matchedCount !== 1) throw new PaymentError('CONFLICT', `Challan ${oc.challanNo} was changed while reversing. Please reload and try again.`, 409);
  }

  // 3. Advance credit that this payment used goes back to its entries (one allocation each)
  for (const src of plan.advanceSources) {
    const ledger = await StudentCreditLedger.findById(src.ledgerId).session(session);
    if (!ledger) throw new PaymentError('INTEGRITY_CREDIT', 'An advance credit entry used by this payment no longer exists.', 409);
    let idx = -1;
    ledger.allocations.forEach((a, i) => {
      if (String(a.targetChallanId) === String(payment.challanId) && Number(a.amountApplied) === Number(src.amount)) idx = i;
    });
    if (idx === -1) throw new PaymentError('INTEGRITY_CREDIT', 'The advance credit entry has no record of this payment using it.', 409);
    ledger.allocations.splice(idx, 1);
    ledger.remainingAmount = Number(ledger.remainingAmount || 0) + Number(src.amount);
    if (ledger.remainingAmount > Number(ledger.amount)) throw new PaymentError('INTEGRITY_CREDIT', 'Restoring this credit would exceed its original amount.', 409);
    ledger.status = 'AVAILABLE';
    await ledger.save({ session });
  }

  // 4. The overpayment credit created by this payment is voided (it was proven unused by the planner)
  if (plan.overpaymentLedgerId) {
    const res = await StudentCreditLedger.updateOne(
      { _id: plan.overpaymentLedgerId, status: 'AVAILABLE', remainingAmount: payment.overpayment },
      { $set: { status: 'VOID', remainingAmount: 0, notes: `${overpaymentLedger.notes || ''} | Voided: ${payment.paymentNo} reversed`.trim() } },
      { session }
    );
    if (res.matchedCount !== 1) throw new PaymentError('OVERPAYMENT_USED', 'The advance credit from this payment was just used; reverse that use first.', 409);
  }

  // 5. Wallet: reversing entry (the original transaction stays for the audit trail)
  let reversalTx = null;
  if (plan.cash > 0) {
    const wallet = await Wallet.findOneAndUpdate({ _id: payment.walletId }, { $inc: { currentBalance: -plan.cash } }, { session, returnDocument: 'after' });
    if (!wallet) throw new PaymentError('INTEGRITY_WALLET', 'The account this payment was received into no longer exists.', 409);
    [reversalTx] = await WalletTransaction.create([{
      transactionType: 'FEE_REVERSAL', category: 'FEE_REVERSAL', isReversal: true, destinationWallet: wallet._id, amount: -plan.cash,
      date: pktDateString(now), month: root.month || '', referenceNo: `REV-${payment.paymentNo}`, challanId: root._id, challanNumber: root.challanNo,
      paymentMode: 'Reversal', sourceCategory: 'FEE_REVERSAL', sourceModule: 'Fee Challan',
      description: `Reversal of ${payment.paymentNo} on Challan #${root.challanNo}: ${plan.reason}`,
      performedBy: reqUser?.id || null, performedByName: userName, balanceAfterDestination: wallet.currentBalance,
    }], { session });
  }

  // 6. Receipts created by this payment are voided, not deleted
  const receiptIds = [payment.legacyReceiptId, ...(payment.arrearsReceiptIds || [])].filter(Boolean);
  if (receiptIds.length > 0) {
    await FeePaymentReceipt.updateMany({ _id: { $in: receiptIds } }, { $set: { status: 'VOID', voidedAt: now, voidReason: plan.reason } }, { session });
  }

  // 7. Student instalments and advance balance
  const student = await Student.findById(payment.studentId).select('installments').session(session).lean();
  if (student) {
    const set = {};
    const arrayFilters = [];
    const instFor = (c) => (student.installments || []).find(i =>
      (c.installmentId && String(i._id) === String(c.installmentId)) ||
      (!c.installmentId && c.installmentNumber && i.installmentNumber === c.installmentNumber));
    const rootInst = instFor(root);
    if (rootInst) {
      const lg = plan.root.legacy;
      set['installments.$[r].paidAmount'] = Math.max(0, Number(rootInst.paidAmount || 0) - plan.cash - plan.advanceUsed);
      set['installments.$[r].status'] = plan.root.status;
      set['installments.$[r].pendingAmount'] = Math.max(0, lg.netPayable - lg.paidAmount);
      if (Number(payment.discount?.amount || 0) > 0) {
        set['installments.$[r].discount'] = lg.discountAmount;
        set['installments.$[r].discountAmount'] = lg.discountAmount;
      }
      arrayFilters.push({ 'r._id': rootInst._id });
    }
    plan.olderChallans.forEach((o, i) => {
      const oc = olderChallans.find(c => String(c._id) === o.challanId);
      const inst = oc && instFor(oc);
      if (!inst) return;
      const k = `o${i}`;
      set[`installments.$[${k}].status`] = o.status;
      set[`installments.$[${k}].pendingAmount`] = o.lines.reduce((t, l) => t + pendingOf(l), 0);
      arrayFilters.push({ [`${k}._id`]: inst._id });
    });
    const credit = await StudentCreditLedger.aggregate([
      { $match: { studentId: new mongoose.Types.ObjectId(String(payment.studentId)), status: 'AVAILABLE' } },
      { $group: { _id: null, total: { $sum: '$remainingAmount' } } },
    ]).session(session);
    set.advanceBalance = Math.max(0, credit[0]?.total || 0);
    await Student.updateOne({ _id: payment.studentId }, { $set: set }, { session, arrayFilters });
  }

  // 8. The payment itself: REVERSED with who / why / when (all other fields stay as posted)
  payment.status = 'REVERSED';
  payment.reversal = {
    reversedAt: now, reversedBy: reqUser?.id || null, reversedByName: userName, reason: plan.reason,
    walletTransactionId: reversalTx?._id || null,
  };
  await payment.save({ session });

  if (failAfterWrites) await failAfterWrites();

  return { payment: payment.toObject(), challanStatus: plan.root.status };
}

/**
 * Makes a freshly generated challan a v2 challan, inside the caller's transaction:
 * creates its items (and the items of the older challans it carries), verifies the carried
 * arrears match those older items, and applies available advance credit as a GENERATION_ADVANCE
 * payment (so the arrears chain is settled exactly like a cashier payment would).
 *
 * @returns {Promise<{advanceApplied:number, payment:Object|null}>}
 */
async function initializeChallanV2(challanId, { session, now = new Date(), reqUser = null, userName = 'System' } = {}) {
  if (!session) {
    throw new PaymentError('TRANSACTIONS_UNAVAILABLE', 'The new payment flow needs the database to run as a replica set.', 503);
  }
  const { FeeChallan, FeeSettings, StudentCreditLedger } = models();
  const settings = await FeeSettings.findOne().session(session).lean();
  const { root, rootDocs, olderDocs } = await loadPaymentContext(challanId, session);

  const { arrearsPaid } = legacyMoneySplit(root);
  const expectedArrears = storedWhole(root.arrearsAmount, 'arrears', root.challanNo) - arrearsPaid;
  const chainPending = sumBy(olderDocs, o => sumBy(o.docs.map(asPlain), pendingOf));
  if (expectedArrears !== chainPending) {
    throw new PaymentError(
      'INTEGRITY_ARREARS_MISMATCH',
      `Challan ${root.challanNo} would carry ${expectedArrears} arrears, but the older challans have ${chainPending} unpaid. Reconcile those records first.`,
      409,
      { expected: expectedArrears, found: chainPending }
    );
  }

  const credit = sumBy(
    await StudentCreditLedger.find({ studentId: root.studentId, status: 'AVAILABLE', remainingAmount: { $gt: 0 } }).session(session).lean(),
    l => Number(l.remainingAmount)
  );
  if (credit > 0) {
    const rootLines = rootDocs.map(asPlain);
    const late = rootLines.find(l => l.kind === 'LATE_FEE');
    const lateNow = computeLateFee({ dueDate: root.dueDate, ratePerDay: Number(root.lateFeeRatePerDay || settings?.lateFeeRatePerDay || 0), asOf: now });
    const due = sumBy(rootLines, pendingOf) + (late ? lateNow - late.billed : 0) + chainPending;
    const advance = Math.min(credit, due);
    if (advance > 0) {
      const res = await writePayment({
        request: {
          challanId: String(root._id), requestKey: `GEN-ADV-${root._id}`, cash: 0, advanceToUse: advance, discountAmount: 0,
          paidDate: now, paymentMode: 'Advance Credit', source: 'GENERATION_ADVANCE',
          remarks: 'Advance credit applied when the challan was generated',
        },
        settings, now, permitted: false, reqUser, userName, session,
      });
      return { advanceApplied: advance, payment: res.payment };
    }
  }

  for (const doc of [...rootDocs, ...olderDocs.flatMap(o => o.docs)]) {
    if (doc.isNew) await doc.save({ session });
  }
  await FeeChallan.updateMany(
    { _id: { $in: [root._id, ...olderDocs.map(o => o.challan._id)] } },
    { $set: { paymentFlowVersion: 2 } },
    { session }
  );
  return { advanceApplied: 0, payment: null };
}

/**
 * Keeps the late fee of an unpaid v2 challan current (the legacy cron skips v2 challans).
 * Only until the first real payment: after that the late fee is frozen.
 * @returns {Promise<number|null>} new late fee, or null when nothing changed
 */
async function refreshLateFeeV2(challanId, { now = new Date() } = {}) {
  const { FeeChallan, FeeChallanLine, FeePayment, FeeSettings, Student } = models();
  let changed = null;
  await mongoose.connection.transaction(async (session) => {
    changed = null;
    const root = await FeeChallan.findById(challanId).session(session).lean();
    if (!root || Number(root.paymentFlowVersion) !== 2 || !OPEN_STATUSES.has(String(root.status).toUpperCase())) return;
    if (Number(root.paidAmount || 0) > 0) return;
    if (await FeePayment.exists({ challanId: root._id, status: 'POSTED', source: { $ne: 'GENERATION_ADVANCE' } }).session(session)) return;

    const docs = await FeeChallanLine.find({ challanId: root._id }).session(session);
    const late = docs.find(d => d.kind === 'LATE_FEE');
    if (!late) return;
    const settings = await FeeSettings.findOne().session(session).lean();
    const fee = computeLateFee({ dueDate: root.dueDate, ratePerDay: Number(root.lateFeeRatePerDay || settings?.lateFeeRatePerDay || 0), asOf: now });
    if (fee === late.billed || fee < late.paid) return;

    late.billed = fee;
    await late.save({ session });
    const lines = docs.map(asPlain);
    let status = String(root.status).toUpperCase();
    if (status === 'PENDING' && fee > 0) status = 'OVERDUE';
    else if (status === 'OVERDUE' && fee === 0) status = 'PENDING';
    const legacy = projectLegacyFields(root, lines, { cash: 0, advanceUsed: 0, status });
    const res = await FeeChallan.updateOne({ _id: root._id, updatedAt: root.updatedAt }, { $set: legacy }, { session });
    if (res.matchedCount !== 1) return;

    if (root.installmentId) {
      await Student.updateOne(
        { _id: root.studentId },
        { $set: { 'installments.$[r].status': status, 'installments.$[r].pendingAmount': Math.max(0, legacy.netPayable - legacy.paidAmount), 'installments.$[r].totalAmount': legacy.netPayable } },
        { session, arrayFilters: [{ 'r._id': root.installmentId }] }
      );
    }
    changed = fee;
  });
  return changed;
}

/**
 * Payments for the reversal pane: those taken on this challan (reversible here) and those taken on a
 * newer challan that paid this one as arrears (shown for information; reversed from that challan).
 * Newest first. `canReverse` marks the newest posted payment taken on this challan.
 */
async function listChallanPayments(challanId) {
  const { FeePayment } = models();
  if (!mongoose.Types.ObjectId.isValid(String(challanId || ''))) {
    throw new PaymentError('CHALLAN_NOT_FOUND', 'Challan not found.', 404);
  }
  const id = new mongoose.Types.ObjectId(String(challanId));
  const payments = await FeePayment.find({ $or: [{ challanId: id }, { 'allocations.challanId': id }] })
    .populate('walletId', 'name type')
    .sort({ createdAt: -1, _id: -1 })
    .lean();

  let newestPostedSeen = false;
  return payments.map((p) => {
    const onThisChallan = String(p.challanId) === String(id);
    const sum = (pred) => p.allocations.filter(pred).reduce((t, a) => t + a.amount, 0);
    const canReverse = onThisChallan && p.status === 'POSTED' && !newestPostedSeen && !p.migratedFromLegacy;
    if (onThisChallan && p.status === 'POSTED') newestPostedSeen = true;
    return {
      id: String(p._id),
      paymentNo: p.paymentNo,
      source: p.source || 'PAYMENT',
      migratedFromLegacy: Boolean(p.migratedFromLegacy),
      status: p.status,
      onThisChallan,
      challanNo: p.challanNo,
      paidDate: p.paidDate,
      createdAt: p.createdAt,
      cashAmount: p.cashAmount,
      advanceUsed: p.advanceUsed,
      discount: p.discount,
      overpayment: p.overpayment,
      paymentMode: p.paymentMode,
      walletName: p.walletId?.name || '',
      recordedByName: p.recordedByName,
      remarks: p.remarks,
      reversal: p.status === 'REVERSED' ? p.reversal : null,
      canReverse,
      breakdown: {
        arrears: sum(a => a.isArrears),
        tuition: sum(a => !a.isArrears && a.kind === 'TUITION'),
        lateFee: sum(a => !a.isArrears && a.kind === 'LATE_FEE'),
        heads: sum(a => !a.isArrears && ['HEAD', 'CUSTOM_HEAD', 'ABSENTEE_FINE'].includes(a.kind)),
        // for payments on a newer challan: how much of it paid THIS challan
        toThisChallan: onThisChallan ? null : sum(a => String(a.challanId) === String(id)),
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Editing an open challan (heads, due date, remarks)
// ---------------------------------------------------------------------------

const HEAD_KINDS = new Set(['HEAD', 'CUSTOM_HEAD', 'ABSENTEE_FINE']);

/** Cleans the head list sent by the edit form. Amounts must be whole; zero amounts are dropped. */
function normalizeEditHeads(heads) {
  if (!Array.isArray(heads)) throw new PaymentError('INVALID_HEADS', 'Heads must be a list.');
  const out = [];
  for (const h of heads) {
    const name = String(h?.name || h?.headName || '').trim();
    const amount = whole(h?.amount, `Amount of "${name || 'head'}"`);
    if (amount === 0) continue;
    if (!name) throw new PaymentError('INVALID_HEADS', 'Every head needs a name.');
    const rawId = h.headId && typeof h.headId === 'object' ? (h.headId._id || h.headId.id) : h.headId;
    const headId = rawId && mongoose.Types.ObjectId.isValid(String(rawId)) ? String(rawId) : null;
    out.push({
      ...(headId ? { headId } : {}),
      name,
      amount,
      category: h.category || (headId ? 'head' : 'custom'),
      isCustom: !headId,
      appliedAt: h.appliedAt || new Date(),
    });
  }
  return out;
}

/**
 * Plans an edit of an open challan's heads and late fee. Pure.
 * Money already paid stays where it is: a paid head cannot be removed or billed below what it holds.
 *
 * @param {Object} input
 * @param {Object} input.challan - FeeChallan (lean)
 * @param {Array<Object>} input.lines - its current lines (plain, with lineKey/billed/discount/paid/priority)
 * @param {Array<Object>} input.heads - normalized heads (normalizeEditHeads)
 * @param {Map<string, number>} [input.headPriorityById]
 * @param {number} [input.lateFee] - new late fee bill, or undefined to keep the current one
 * @param {number} [input.chainPending] - arrears still owed on older challans carried by this one
 * @param {{amount:number, minimum:number}} [input.discount] - new total tuition discount (undefined keeps it);
 *   `minimum` is what payments already gave as discount (cannot be taken back here)
 * @param {Date} input.now
 * @returns {{ lines: Array, removed: Array<string>, status: string, headsAmount: number, absenteeFineAmount: number }}
 */
function planChallanEdit(input) {
  const { challan, lines, heads, headPriorityById = new Map(), lateFee, chainPending = 0, discount, now } = input;
  const no = challan.challanNo;
  const current = new Map(lines.map(l => [l.lineKey, l]));

  // Head lines the new list asks for (built exactly as generation builds them)
  const fresh = buildChallanLines(
    { ...challan, challanHeads: heads, headsAmount: undefined, absenteeFineAmount: 0, lateFeeAmount: 0, fineAmount: 0 },
    { headPriorityById }
  ).filter(l => HEAD_KINDS.has(l.kind));
  const wanted = new Map(fresh.map(l => [l.lineKey, l]));

  // Older challan shape: absentee fine kept only on the challan (not a head item) is not in the form; keep it
  const legacyAbsentee = current.get('ABSENTEE_FINE');
  if (legacyAbsentee && !wanted.has('ABSENTEE_FINE') && !(challan.challanHeads || []).some(h => !h.headId && /absent/i.test(h.name || ''))) {
    wanted.set('ABSENTEE_FINE', { ...legacyAbsentee });
  }

  const result = [];
  const removed = [];
  for (const line of lines) {
    if (!HEAD_KINDS.has(line.kind)) {
      if (line.kind === 'LATE_FEE' && lateFee !== undefined) {
        result.push({ ...line, billed: Math.max(lateFee, line.paid || 0) });
      } else if (line.kind === 'TUITION' && discount !== undefined && discount.amount !== (line.discount || 0)) {
        if (challan.isScholarship100) throw new PaymentError('DISCOUNT_SCHOLARSHIP', 'This challan already has a 100% scholarship; its discount cannot be changed.', 409);
        const max = line.billed - (line.paid || 0);
        if (discount.amount > max) {
          throw new PaymentError('DISCOUNT_TOO_LARGE', `Discount (${discount.amount}) cannot exceed the unpaid tuition (${max}).`);
        }
        if (discount.amount < (discount.minimum || 0)) {
          throw new PaymentError('DISCOUNT_BELOW_PAYMENTS', `Discount cannot be less than the ${discount.minimum} given with payments. Reverse that payment instead.`, 409);
        }
        result.push({ ...line, discount: discount.amount });
      } else {
        result.push({ ...line });
      }
      continue;
    }
    const next = wanted.get(line.lineKey);
    if (!next) {
      if ((line.paid || 0) > 0) {
        throw new PaymentError('HEAD_HAS_PAYMENT', `"${line.name}" already has ${line.paid} paid on challan ${no} and cannot be removed.`, 409);
      }
      removed.push(line.lineKey);
      continue;
    }
    if (next.billed < (line.paid || 0)) {
      throw new PaymentError('HEAD_BELOW_PAID', `"${line.name}" cannot be less than the ${line.paid} already paid on it.`, 409);
    }
    // Keep the priority captured when the line was created
    result.push({ ...line, name: next.name, billed: next.billed });
    wanted.delete(line.lineKey);
  }
  for (const line of wanted.values()) result.push({ ...line, discount: 0, paid: 0, isNew: true });

  const sorted = sortLines(result).map((l, i) => ({ ...l, sequence: (i + 1) * 10 }));
  const pending = sumBy(sorted, pendingOf) + chainPending;
  const holdsMoney = sorted.some(l => (l.paid || 0) > 0) || storedWhole(challan.advanceApplied, 'advance applied', no) > 0
    || storedWhole(challan.paidAmount, 'paid amount', no) > 0;
  let status;
  if (pending === 0) status = 'PAID';
  else if (holdsMoney) status = 'PARTIAL';
  else status = challan.dueDate && pktDay(now) > pktDay(challan.dueDate) ? 'OVERDUE' : 'PENDING';

  const headsAmount = sumBy(heads, h => h.amount);
  const absentee = sorted.find(l => l.kind === 'ABSENTEE_FINE');
  return { lines: sorted, removed, status, headsAmount, absenteeFineAmount: absentee ? absentee.billed : 0 };
}

/**
 * Edits an open fee challan (PENDING / PARTIAL / OVERDUE): heads, due date, remarks.
 * Paid, settled, superseded and void challans are locked. Discounts are given in the payment dialog.
 * The late fee follows a new due date until the first real payment; after that it is frozen.
 *
 * @param {string} challanId
 * @param {{ challanHeads?: Array, dueDate?: string|Date, remarks?: string, updatedAt?: string,
 *           discountAmount?: number, discountReason?: string }} data - discountAmount is the new total tuition discount
 */
async function editChallan(challanId, data = {}, reqUser = null, options = {}) {
  const now = options.now || new Date();
  const hasPermission = options.hasPermission || require('../middlewares/rbac').hasPermission;
  const { FeeChallan, FeeChallanLine, FeeHead, FeePayment, FeeSettings, Student, User } = models();
  const newDiscount = data.discountAmount === undefined || data.discountAmount === null || data.discountAmount === ''
    ? undefined : whole(data.discountAmount, 'Discount');
  if (!mongoose.Types.ObjectId.isValid(String(challanId || ''))) {
    throw new PaymentError('CHALLAN_NOT_FOUND', 'Challan not found.', 404);
  }
  await assertTransactionsSupported();

  let out;
  await mongoose.connection.transaction(async (session) => {
    const { root, rootDocs, olderDocs } = await loadPaymentContext(challanId, session);
    const status = String(root.status || '').toUpperCase();
    if (!OPEN_STATUSES.has(status)) {
      throw new PaymentError('CHALLAN_LOCKED', `Challan ${root.challanNo} is ${status.toLowerCase()} and cannot be edited.`, 409);
    }
    if (data.updatedAt && new Date(data.updatedAt).getTime() !== new Date(root.updatedAt).getTime()) {
      throw new PaymentError('CONFLICT', 'This challan was changed by someone else. Reload and try again.', 409);
    }

    let dueDate = root.dueDate;
    if (data.dueDate !== undefined && data.dueDate !== null && data.dueDate !== '') {
      const d = new Date(data.dueDate);
      if (Number.isNaN(d.getTime())) throw new PaymentError('INVALID_DATE', 'Due date is not a valid date.');
      dueDate = d;
    }
    const dueChanged = !root.dueDate || pktDay(dueDate) !== pktDay(root.dueDate);

    let lateFee;
    if (dueChanged) {
      const realPayment = Number(root.paidAmount || 0) > 0 || await FeePayment.exists({
        challanId: root._id, status: 'POSTED', source: { $ne: 'GENERATION_ADVANCE' },
      }).session(session);
      if (!realPayment) {
        const settings = (await FeeSettings.findOne().session(session).lean()) || {};
        lateFee = computeLateFee({ dueDate, ratePerDay: Number(root.lateFeeRatePerDay || settings.lateFeeRatePerDay || 0), asOf: now });
      }
    }

    const heads = data.challanHeads !== undefined ? normalizeEditHeads(data.challanHeads) : (root.challanHeads || []).map(h => ({ ...h }));
    const feeHeads = await FeeHead.find({}).select('priority').session(session).lean();
    const headPriorityById = new Map(feeHeads.map(h => [String(h._id), Number.isInteger(h.priority) ? h.priority : DEFAULT_HEAD_PRIORITY]));
    const chainPending = sumBy(olderDocs, o => sumBy(o.docs.map(asPlain), pendingOf));

    // Discount change: tuition only, needs the discount permission and a reason
    const tuitionLine = rootDocs.find(d => d.kind === 'TUITION');
    const previousDiscount = tuitionLine ? tuitionLine.discount || 0 : 0;
    let discount;
    if (newDiscount !== undefined && newDiscount !== previousDiscount) {
      if (!(await hasPermission(reqUser, 'Fee Management', 'challans', 'discount'))) {
        throw new PaymentError('DISCOUNT_NOT_PERMITTED', 'You do not have permission to give discounts.', 403);
      }
      if (!String(data.discountReason || '').trim()) {
        throw new PaymentError('DISCOUNT_REASON_REQUIRED', 'A reason is required for a discount change.');
      }
      const given = await FeePayment.find({ challanId: root._id, status: 'POSTED', 'discount.amount': { $gt: 0 } })
        .select('discount.amount').session(session).lean();
      discount = { amount: newDiscount, minimum: sumBy(given, p => p.discount.amount) };
    }

    const plan = planChallanEdit({
      challan: { ...root, dueDate }, lines: rootDocs.map(asPlain), heads, headPriorityById, lateFee, chainPending, discount, now,
    });

    // Lines: update / create / remove
    const docByKey = new Map(rootDocs.map(d => [d.lineKey, d]));
    for (const key of plan.removed) {
      const doc = docByKey.get(key);
      if (!doc.isNew) await FeeChallanLine.deleteOne({ _id: doc._id }, { session });
    }
    for (const line of plan.lines) {
      const doc = docByKey.get(line.lineKey);
      if (doc) {
        doc.set({ name: line.name, billed: line.billed, sequence: line.sequence, discount: line.discount || 0 });
        await doc.save({ session });
      } else {
        await new FeeChallanLine({
          lineKey: line.lineKey, kind: line.kind, headId: line.headId || null, name: line.name,
          priority: line.priority ?? null, sequence: line.sequence, billed: line.billed, discount: 0, paid: 0,
          challanId: root._id, studentId: root.studentId, sessionId: root.sessionId || null,
          month: root.month || '', installmentNumber: root.installmentNumber,
        }).save({ session });
      }
    }
    // Older challans first seen by the new flow keep the items they were given
    for (const o of olderDocs) for (const doc of o.docs) if (doc.isNew) await doc.save({ session });

    const legacy = projectLegacyFields(root, plan.lines, { cash: 0, advanceUsed: 0, status: plan.status });
    const set = {
      ...legacy,
      challanHeads: heads,
      headsAmount: plan.headsAmount,
      absenteeFineAmount: plan.absenteeFineAmount,
      dueDate,
      paymentFlowVersion: 2,
    };
    if (data.remarks !== undefined) set.remarks = String(data.remarks || '');
    if (plan.status === 'PAID' && !root.paidDate) set.paidDate = now;
    const update = { $set: set };
    if (discount) {
      const user = reqUser?.id && mongoose.Types.ObjectId.isValid(String(reqUser.id))
        ? await User.findById(reqUser.id).select('name').session(session).lean() : null;
      update.$push = { discountEdits: {
        previous: previousDiscount, amount: discount.amount, reason: String(data.discountReason).trim(),
        approvedBy: user?._id || null, approvedByName: user?.name || reqUser?.name || 'System', at: now,
      } };
    }
    const res = await FeeChallan.updateOne({ _id: root._id, updatedAt: root.updatedAt }, update, { session });
    if (res.matchedCount !== 1) {
      throw new PaymentError('CONFLICT', 'This challan was changed by someone else. Reload and try again.', 409);
    }
    if (olderDocs.length > 0) {
      await FeeChallan.updateMany({ _id: { $in: olderDocs.map(o => o.challan._id) } }, { $set: { paymentFlowVersion: 2 } }, { session });
    }

    if (root.installmentId) {
      await Student.updateOne(
        { _id: root.studentId },
        { $set: {
          'installments.$[r].status': plan.status,
          'installments.$[r].pendingAmount': Math.max(0, legacy.netPayable - legacy.paidAmount),
          'installments.$[r].totalAmount': legacy.netPayable,
          'installments.$[r].dueDate': dueDate,
          'installments.$[r].discount': legacy.discountAmount,
          'installments.$[r].discountAmount': legacy.discountAmount,
        } },
        { session, arrayFilters: [{ 'r._id': root.installmentId }] }
      );
    }
    out = await FeeChallan.findById(root._id).session(session).lean();
  });
  return out;
}

module.exports = {
  editChallan,
  planChallanEdit,
  normalizeEditHeads,
  payChallan,
  reversePayment,
  listChallanPayments,
  initializeChallanV2,
  refreshLateFeeV2,
  runAtomically,
  supportsTransactions,
  // Tests only: simulate a database without transactions (production before the replica-set switch)
  __setTransactionsSupportedForTests: (v) => { transactionsSupported = v; },
  loadPaymentContext,
  assertTransactionsSupported,
  PaymentError,
  DEFAULT_HEAD_PRIORITY,
  pktDay,
  computeLateFee,
  pendingOf,
  buildChallanLines,
  sortLines,
  allocateInOrder,
  legacyMoneySplit,
  materializeLines,
  buildArrearsChain,
  planAdvanceCredit,
  deriveChallanStatus,
  planPayment,
  planReversal,
  projectLegacyFields,
};
