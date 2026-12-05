/**
 * tuitionFeeAmount.js
 *
 * Realized base tuition (net of discount) per challan and across challans.
 * Allocation rules live in challanRealization.js (arrears -> late fee -> heads -> tuition, advance to tuition first).
 */

const { challanRealization } = require('./challanRealization');

/**
 * Returns the realized base tuition fee for a single challan.
 * @param {Object} challan - FeeChallan document or plain object
 * @returns {number} Realized base tuition amount (PKR)
 */
function challanTuitionFeeAmount(challan) {
  return challanRealization(challan).tuition;
}

/**
 * Returns the sum of realized base tuition fee across all fee challans.
 * @param {Array<Object>} challansList
 * @returns {number} Total realized base tuition amount (PKR)
 */
function totalTuitionFeeAmount(challansList) {
  if (!Array.isArray(challansList) || challansList.length === 0) return 0;
  return Math.round(challansList.reduce((s, c) => s + challanTuitionFeeAmount(c), 0));
}

module.exports = {
  challanTuitionFeeAmount,
  totalTuitionFeeAmount,
};
