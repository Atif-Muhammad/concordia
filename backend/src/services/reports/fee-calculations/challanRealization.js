/**
 * challanRealization.js
 *
 * Single source of truth for "how much of a challan's own charges were actually realized".
 * Mirrors the payment waterfall used by feeService.recordPayment:
 *   cash -> arrears of older challans -> late fee -> fee heads -> tuition (net of discount) -> excess (advance credit)
 *   advance credit is applied to tuition first; any leftover advance covers late fee / heads.
 * Money settled later through a downstream challan (settledViaArrearsAmount) counts toward the
 * challan's own charges, so a month keeps credit for dues that were rolled over and paid later.
 * Realization is money-based for every status (never exceeds money recorded on the challan).
 * PAID / SETTLED challans owe nothing; any own charge their money does not cover is reported
 * as closedShortfall so the gap stays visible instead of being booked as collected.
 */

const N = (v) => Number(v || 0);

function isScholarshipStudent(c) {
  if (!c) return false;
  return Boolean(
    c.isScholarship100 === true ||
    c.isScholarship100 === 'true' ||
    String(c.scholarshipCategory || '').toLowerCase().includes('100%') ||
    (c.studentId && typeof c.studentId === 'object' && (c.studentId.isScholarship100 === true || c.studentId.isScholarship100 === 'true'))
  );
}

/**
 * Extracts normalized itemized fee heads and absentee fines from a challan.
 * All absentee variations are consolidated under "Absentee Fine".
 * @returns {Array<{ name: string, amount: number }>}
 */
function extractChallanHeads(challan) {
  const items = [];
  if (!challan) return items;

  let headsSnapshot = [];
  if (Array.isArray(challan.challanHeads) && challan.challanHeads.length > 0) {
    headsSnapshot = challan.challanHeads;
  } else if (Array.isArray(challan.heads) && challan.heads.length > 0) {
    headsSnapshot = challan.heads;
  } else if (Array.isArray(challan.selectedHeads) && challan.selectedHeads.length > 0) {
    headsSnapshot = challan.selectedHeads;
  } else if (challan.installment?.heads && Array.isArray(challan.installment.heads)) {
    headsSnapshot = challan.installment.heads;
  } else if (typeof challan.selectedHeads === 'string') {
    try {
      const parsed = JSON.parse(challan.selectedHeads);
      if (Array.isArray(parsed)) headsSnapshot = parsed;
    } catch (e) {}
  }

  let hasAbsentee = false;
  headsSnapshot.forEach(h => {
    const rawName = String(h?.name || h?.headName || '').trim();
    if (!rawName) return;
    const amt = N(h?.amount);
    if (amt <= 0) return;

    // Only ad-hoc absentee fines (not linked to a defined FeeHead) are consolidated;
    // defined heads such as "Saturday Absentee Fine" keep their own name.
    if (/absent/i.test(rawName) && !h?.headId) {
      hasAbsentee = true;
      items.push({ name: 'Absentee Fine', amount: amt });
    } else {
      items.push({ name: rawName, amount: amt });
    }
  });

  if (!hasAbsentee) {
    const explicitAbsentee = N(
      challan.absenteeFineAmount ??
      challan.snapshotAbsentiesFine ??
      challan.installment?.absentiesFine
    );
    if (explicitAbsentee > 0) items.push({ name: 'Absentee Fine', amount: explicitAbsentee });
  }

  return items;
}

const EMPTY = Object.freeze({
  billedTuition: 0, billedHeads: 0, billedLateFee: 0, billedDiscount: 0, billedNet: 0,
  tuition: 0, heads: 0, lateFee: 0, collected: 0,
  outstandingTuition: 0, outstandingHeads: 0, outstandingLateFee: 0, outstanding: 0, closedShortfall: 0,
  arrearsCarriedIn: 0, arrearsCollected: 0, excessCredit: 0, cashReceived: 0, advanceUsed: 0,
  headItems: [], fullyCleared: false, isScholarship: false,
});

/**
 * Breaks a challan into billed / realized / outstanding amounts for its OWN charges (arrears excluded).
 * @param {Object} c - FeeChallan (lean or populated)
 * @param {Object} [options]
 * @param {boolean} [options.isActiveStudent=true] - outstanding is only reported for active students
 */
function challanRealization(c, options = {}) {
  if (!c || String(c.status || '').toUpperCase() === 'VOID') return { ...EMPTY, headItems: [] };

  const status = String(c.status || '').toUpperCase();
  const isScholarship = isScholarshipStudent(c);
  const isActiveStudent = options.isActiveStudent !== false;

  const items = extractChallanHeads(c);
  const H = items.reduce((s, h) => s + h.amount, 0);
  const L = N(c.lateFeeAmount ?? c.fineAmount);
  const base = N(c.basePayable ?? c.amount);
  // Discount comes from the challan discount field; a 100% scholarship is a full tuition discount
  const D = isScholarship ? base : Math.min(base, N(c.discountAmount ?? c.discount));
  const T = Math.max(0, base - D);

  const arr = N(c.arrearsAmount);
  const paid = N(c.paidAmount);
  const sva = N(c.settledViaArrearsAmount);
  const adv = N(c.advanceApplied);

  const arrearsCollected = Math.min(arr, paid);
  let pool = paid - arrearsCollected + sva;
  const advToTuition = Math.min(T, adv);
  pool += adv - advToTuition;
  const late = Math.min(L, pool); pool -= late;
  const heads = Math.min(H, pool); pool -= heads;
  const cashToTuition = Math.min(T - advToTuition, pool); pool -= cashToTuition;
  const tuition = advToTuition + cashToTuition;

  const isClosed = status === 'PAID' || status === 'SETTLED';
  const owesOutstanding = isActiveStudent && !isScholarship && !isClosed;

  // Spread realized heads across items in challan order (ponytail: FIFO by item order, not pro-rata)
  let headsLeft = heads;
  const headItems = items.map(h => {
    const got = Math.min(h.amount, headsLeft);
    headsLeft -= got;
    return { name: h.name, billed: h.amount, collected: got, outstanding: owesOutstanding ? h.amount - got : 0 };
  });

  const outstandingTuition = owesOutstanding ? T - tuition : 0;
  const outstandingHeads = owesOutstanding ? H - heads : 0;
  const outstandingLateFee = owesOutstanding ? L - late : 0;
  const collected = tuition + heads + late;
  // PAID / SETTLED challans whose recorded money does not cover their own charges (data inconsistency)
  const closedShortfall = isClosed ? Math.max(0, T + H + L - collected) : 0;

  return {
    billedTuition: base,
    billedHeads: H,
    billedLateFee: L,
    billedDiscount: D,
    billedNet: base + H + L - D,
    tuition,
    heads,
    lateFee: late,
    collected,
    outstandingTuition,
    outstandingHeads,
    outstandingLateFee,
    outstanding: outstandingTuition + outstandingHeads + outstandingLateFee,
    closedShortfall,
    arrearsCarriedIn: arr,
    arrearsCollected,
    excessCredit: Math.max(0, pool),
    cashReceived: paid,
    advanceUsed: adv,
    headItems,
    fullyCleared: collected >= T + H + L,
    isScholarship,
  };
}

/** Sum of realized late fee across challans. */
function totalLateFeeAmount(challansList) {
  if (!Array.isArray(challansList)) return 0;
  return Math.round(challansList.reduce((s, c) => s + challanRealization(c).lateFee, 0));
}

module.exports = {
  isScholarshipStudent,
  extractChallanHeads,
  challanRealization,
  totalLateFeeAmount,
};
