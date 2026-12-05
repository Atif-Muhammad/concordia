/**
 * index.js
 *
 * Barrel export for all fee calculation engines in backend.
 */

const challanRealization = require('./challanRealization');
const tuitionFeeAmount = require('./tuitionFeeAmount');
const feeChallanAmount = require('./feeChallanAmount');
const feeHeadsAmount = require('./feeHeadsAmount');
const feeDiscountAmount = require('./feeDiscountAmount');
const extraChallanAmount = require('./extraChallanAmount');
const feeSummaryAmount = require('./feeSummaryAmount');
const challanLines = require('./challanLines');

module.exports = {
  ...challanRealization,
  ...tuitionFeeAmount,
  ...feeChallanAmount,
  ...feeHeadsAmount,
  ...feeDiscountAmount,
  ...extraChallanAmount,
  ...feeSummaryAmount,
  ...challanLines,
};
