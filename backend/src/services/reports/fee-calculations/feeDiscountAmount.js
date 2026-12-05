/**
 * feeDiscountAmount.js
 * 
 * Computes total fee discount fields across eligible fee challans.
 * Evaluates challans that are PAID, SETTLED, or 100% ADVANCE-PAID.
 */

/**
 * Checks whether a challan is eligible for discount calculation:
 * PAID, SETTLED, or 100% advance-paid.
 * @param {Object} challan
 * @returns {boolean}
 */
function isEligibleForDiscount(challan) {
  if (!challan || challan.status === 'VOID') return false;

  const status = String(challan.status || '').toUpperCase();
  if (status === 'PAID' || status === 'SETTLED') return true;

  const advanceApplied = Number(challan.advanceApplied || 0);
  const directPaid = Number(challan.paidAmount || 0);
  const netPayable = challan.netPayable != null ? Number(challan.netPayable) : null;

  // Without grossAmount, rebuild it from the challan's components (never compare against 0)
  const gross = challan.grossAmount != null
    ? Number(challan.grossAmount)
    : Number(challan.basePayable ?? challan.amount ?? 0) + Number(challan.headsAmount || 0) +
      Number(challan.arrearsAmount || 0) + Number(challan.lateFeeAmount ?? challan.fineAmount ?? 0);
  if (advanceApplied > 0 && (netPayable === 0 || (gross > 0 && directPaid + advanceApplied >= gross))) {
    return true;
  }

  return false;
}

/**
 * Returns the discount amount for a single eligible challan.
 * @param {Object} challan
 * @returns {number}
 */
function challanDiscountAmount(challan) {
  if (!isEligibleForDiscount(challan)) return 0;
  return Number(challan.discountAmount ?? challan.discount ?? 0);
}

/**
 * Returns the sum of all discount fields in paid, settled, and 100% advance-paid challans.
 * @param {Array<Object>} challansList
 * @param {Object} [options]
 * @returns {number} Total discount amount
 */
function totalDiscountAmount(challansList, options = {}) {
  if (!Array.isArray(challansList) || challansList.length === 0) return 0;

  let total = 0;
  for (const c of challansList) {
    total += challanDiscountAmount(c);
  }

  return Math.round(total);
}

module.exports = {
  isEligibleForDiscount,
  challanDiscountAmount,
  totalDiscountAmount,
};
