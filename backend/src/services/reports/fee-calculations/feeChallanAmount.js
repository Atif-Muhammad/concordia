/**
 * feeChallanAmount.js
 * 
 * Computes paid and pending fee amounts across fee challans.
 * Solves roll-over compounding arrears by excluding superseded/settled ancestor challans
 * whose debt has already been absorbed into downstream challans.
 */

const { isScholarshipStudent } = require('./challanRealization');

/**
 * Resolves all ancestor challan IDs whose unpaid balances were rolled over into subsequent challans.
 * @param {Array<Object>} challansList
 * @returns {Set<string>} Set of ancestor challan IDs (as strings)
 */
function resolveAncestorChallanIds(challansList) {
  const ancestorIds = new Set();
  const studentChallanMap = new Map();

  for (const c of (challansList || [])) {
    if (!c || c.status === 'VOID') continue;
    const cId = String(c._id);

    // Explicit status & direct reference links
    if (c.status === 'SUPERSEDED' || c.status === 'SETTLED' || c.supersededBy || c.settledByChallanId) {
      ancestorIds.add(cId);
    }
    if (Array.isArray(c.supersedes)) {
      for (const s of c.supersedes) {
        if (s) ancestorIds.add(String(s._id || s));
      }
    }
    if (Array.isArray(c.arrearAllocations)) {
      for (const alloc of c.arrearAllocations) {
        if (alloc?.sourceChallanId) {
          ancestorIds.add(String(alloc.sourceChallanId._id || alloc.sourceChallanId));
        }
      }
    }

    // Group for chronological multi-month roll-over detection
    const sId = String(c.studentId?._id || c.studentId || '');
    if (sId) {
      if (!studentChallanMap.has(sId)) studentChallanMap.set(sId, []);
      studentChallanMap.get(sId).push(c);
    }
  }

  // Multi-month chronological roll-over:
  // If installment N carries arrearsAmount > 0, all prior unpaid installments for that student are ancestors
  for (const [, sChallans] of studentChallanMap.entries()) {
    if (sChallans.length <= 1) continue;

    sChallans.sort((a, b) => {
      const instA = Number(a.installmentNumber || 0);
      const instB = Number(b.installmentNumber || 0);
      if (instA !== instB) return instA - instB;
      const dateA = new Date(a.dueDate || a.createdAt || 0).getTime();
      const dateB = new Date(b.dueDate || b.createdAt || 0).getTime();
      return dateA - dateB;
    });

    for (let i = 1; i < sChallans.length; i++) {
      const current = sChallans[i];
      if (Number(current.arrearsAmount || 0) > 0) {
        for (let j = 0; j < i; j++) {
          ancestorIds.add(String(sChallans[j]._id));
        }
      }
    }
  }

  return ancestorIds;
}

/**
 * Returns the sum of all paid amounts from fee challans.
 * @param {Array<Object>} challansList
 * @param {Object} [options]
 * @param {boolean} [options.includeAdvance=false] - Include advance credit applied if direct payment was 0.
 *   Off by default: advance credit is cash already counted in the source challan's paidAmount (overpayment),
 *   so adding it again double-counts whenever the source challan is in the same list.
 * @param {boolean} [options.includeSettledArrears=false] - Include settledViaArrearsAmount (default false to prevent roll-over double-counting)
 * @returns {number} Total paid amount
 */
function paidFeeChallansAmount(challansList, options = {}) {
  if (!Array.isArray(challansList) || challansList.length === 0) return 0;

  const includeAdvance = options.includeAdvance === true;
  const includeSettled = options.includeSettledArrears === true;

  let total = 0;
  for (const c of challansList) {
    if (!c || c.status === 'VOID') continue;

    const directPaid = Number(c.paidAmount || 0);
    const advanceApplied = Number(c.advanceApplied || 0);
    const settledArrears = Number(c.settledViaArrearsAmount || 0);

    total += directPaid;

    // Advance credit covered the challan when no direct cash was paid
    if (includeAdvance && directPaid === 0 && advanceApplied > 0) {
      const netPayable = c.netPayable != null ? Number(c.netPayable) : null;
      if (c.status === 'PAID' || netPayable === 0) {
        total += advanceApplied;
      }
    }

    if (includeSettled) {
      total += settledArrears;
    }
  }

  return Math.round(total);
}

/**
 * Returns the sum of pending/unpaid/remaining amounts from fee challans.
 * Automatically resolves ancestry to prevent multi-month roll-over compounding double-counting.
 * @param {Array<Object>} challansList
 * @param {Object} [options]
 * @param {Set<string>} [options.ancestorIds] - Optional pre-computed ancestor IDs
 * @param {Set<string>} [options.activeStudentSet] - Optional set of active student IDs
 * @returns {number} Total pending amount
 */
function pendingFeeChallansAmount(challansList, options = {}) {
  if (!Array.isArray(challansList) || challansList.length === 0) return 0;

  const ancestorIds = options.ancestorIds || resolveAncestorChallanIds(challansList);
  const activeStudentSet = options.activeStudentSet || null;

  let totalPending = 0;

  for (const c of challansList) {
    if (!c || c.status === 'VOID') continue;

    const status = String(c.status || '').toUpperCase();
    if (status === 'PAID' || status === 'SETTLED' || status === 'SUPERSEDED') continue;

    const cId = String(c._id);
    if (ancestorIds.has(cId)) continue;

    // Exclude inactive students if active student set provided
    if (activeStudentSet && c.studentId) {
      const sId = String(c.studentId?._id || c.studentId || '');
      if (sId && !activeStudentSet.has(sId)) continue;
    }

    if (isScholarshipStudent(c)) continue;

    // Resolve component dues and net payable
    const base = Number(c.basePayable ?? c.amount ?? 0);
    let heads = Number(c.headsAmount || 0);
    if (heads === 0) {
      const hList = c.challanHeads || c.heads || [];
      heads = hList.reduce((s, h) => s + Number(h?.amount || 0), 0);
    }
    const arrears = Number(c.arrearsAmount || 0);
    const late = Number(c.lateFeeAmount ?? c.fineAmount ?? 0);
    const discount = Number(c.discountAmount ?? c.discount ?? 0);
    const advance = Number(c.advanceApplied || 0);
    const gross = c.grossAmount != null ? Number(c.grossAmount) : (base + heads + arrears + late);

    const netPayable = c.netPayable != null
      ? Number(c.netPayable)
      : (c.totalAmount != null ? Number(c.totalAmount) : Math.max(0, gross - discount - advance));

    const paid = Number(c.paidAmount || 0);
    const settledViaArrears = Number(c.settledViaArrearsAmount || 0);

    const remaining = Math.max(0, netPayable - paid - settledViaArrears);
    totalPending += remaining;
  }

  return Math.round(totalPending);
}

/**
 * Advance credit received but not yet used: remaining balance on StudentCreditLedger entries
 * (overpayments). Refunded entries are excluded.
 * @param {Array<Object>} ledgers - StudentCreditLedger documents
 * @returns {number}
 */
function unusedAdvanceCreditAmount(ledgers) {
  if (!Array.isArray(ledgers)) return 0;
  return Math.round(ledgers
    .filter(l => l && String(l.status || '').toUpperCase() !== 'REFUNDED')
    .reduce((s, l) => s + Math.max(0, Number(l.remainingAmount || 0)), 0));
}

module.exports = {
  unusedAdvanceCreditAmount,
  resolveAncestorChallanIds,
  paidFeeChallansAmount,
  pendingFeeChallansAmount,
};
