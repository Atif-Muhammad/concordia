/**
 * feeHeadsAmount.js
 *
 * Realized fee heads amounts and head-by-head breakdowns.
 * Heads are paid before tuition in the payment waterfall, so partial / superseded challans
 * contribute whatever part of their heads was actually covered (see challanRealization.js).
 * All absentee fine variations are consolidated into a single "Absentee Fine" row.
 */

const { extractChallanHeads, challanRealization } = require('./challanRealization');

/**
 * True when every head on the challan is fully realized (PAID, SETTLED, or 100% advance-paid).
 * @param {Object} challan
 * @returns {boolean}
 */
function isEligibleForFeeHeads(challan) {
  if (!challan || challan.status === 'VOID') return false;
  const status = String(challan.status || '').toUpperCase();
  if (status === 'PAID' || status === 'SETTLED') return true;
  const r = challanRealization(challan);
  return r.billedHeads > 0 && r.heads >= r.billedHeads && r.fullyCleared;
}

/**
 * Sum of realized fee heads (incl. absentee fines) across challans.
 * @param {Array<Object>} challansList
 * @returns {number}
 */
function totalHeadsAmount(challansList) {
  if (!Array.isArray(challansList) || challansList.length === 0) return 0;
  return Math.round(challansList.reduce((s, c) => s + challanRealization(c).heads, 0));
}

/**
 * Realized amount per head name across challans.
 * @param {Array<Object>} challansList
 * @returns {Record<string, number>} { [headName]: amount }
 */
function headsBreakdownAmount(challansList) {
  const breakdown = {};
  if (!Array.isArray(challansList)) return breakdown;
  for (const c of challansList) {
    for (const h of challanRealization(c).headItems) {
      if (h.collected > 0) breakdown[h.name] = (breakdown[h.name] || 0) + h.collected;
    }
  }
  return breakdown;
}

module.exports = {
  isEligibleForFeeHeads,
  extractChallanHeads,
  totalHeadsAmount,
  headsBreakdownAmount,
};
