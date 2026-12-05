/**
 * extraChallanAmount.js
 * 
 * Computes paid amounts, pending amounts, and head-wise breakdowns for Extra Challans.
 */

/**
 * Resolves ancestor extra challan IDs whose arrears have been rolled into downstream extra challans.
 * @param {Array<Object>} extraChallansList
 * @returns {Set<string>}
 */
function resolveExtraAncestorIds(extraChallansList) {
  const ancestorIds = new Set();
  const studentMap = new Map();

  for (const ec of (extraChallansList || [])) {
    if (!ec || ec.status === 'VOID') continue;
    const ecId = String(ec._id);

    if (ec.status === 'SUPERSEDED' || ec.status === 'SETTLED' || ec.supersededBy || ec.settledByChallanId) {
      ancestorIds.add(ecId);
    }
    if (Array.isArray(ec.supersedes)) {
      for (const s of ec.supersedes) {
        if (s) ancestorIds.add(String(s._id || s));
      }
    }
    if (Array.isArray(ec.arrearAllocations)) {
      for (const alloc of ec.arrearAllocations) {
        if (alloc?.sourceChallanId) {
          ancestorIds.add(String(alloc.sourceChallanId._id || alloc.sourceChallanId));
        }
      }
    }

    const sId = String(ec.studentId?._id || ec.studentId || '');
    if (sId) {
      if (!studentMap.has(sId)) studentMap.set(sId, []);
      studentMap.get(sId).push(ec);
    }
  }

  for (const [, sChallans] of studentMap.entries()) {
    if (sChallans.length <= 1) continue;
    sChallans.sort((a, b) => new Date(a.dueDate || a.createdAt || 0).getTime() - new Date(b.dueDate || b.createdAt || 0).getTime());
    for (let i = 1; i < sChallans.length; i++) {
      if (Number(sChallans[i].arrearsAmount || 0) > 0) {
        for (let j = 0; j < i; j++) ancestorIds.add(String(sChallans[j]._id));
      }
    }
  }

  return ancestorIds;
}

/**
 * Returns the sum of all paid amounts from extra challans.
 * @param {Array<Object>} extraChallansList
 * @param {Object} [options]
 * @returns {number}
 */
function paidExtraChallansAmount(extraChallansList, options = {}) {
  if (!Array.isArray(extraChallansList) || extraChallansList.length === 0) return 0;

  let total = 0;
  for (const ec of extraChallansList) {
    if (!ec || ec.status === 'VOID') continue;
    total += Number(ec.paidAmount || 0);
  }

  return Math.round(total);
}

/**
 * Returns the sum of all pending/remaining amounts from active extra challans.
 * @param {Array<Object>} extraChallansList
 * @param {Object} [options]
 * @returns {number}
 */
function pendingExtraChallansAmount(extraChallansList, options = {}) {
  if (!Array.isArray(extraChallansList) || extraChallansList.length === 0) return 0;

  const ancestorIds = options.ancestorIds || resolveExtraAncestorIds(extraChallansList);
  let totalPending = 0;

  for (const ec of extraChallansList) {
    if (!ec || ec.status === 'VOID') continue;

    const status = String(ec.status || '').toUpperCase();
    if (status === 'PAID' || status === 'SETTLED' || status === 'SUPERSEDED') continue;

    const ecId = String(ec._id);
    if (ancestorIds.has(ecId)) continue;

    const netPayable = Number(ec.netPayable ?? ec.totalAmount ?? ec.amount ?? 0);
    const paid = Number(ec.paidAmount || 0);
    const settled = Number(ec.settledViaArrearsAmount || 0);

    const remaining = Math.max(0, netPayable - paid - settled);
    totalPending += remaining;
  }

  return Math.round(totalPending);
}

/**
 * Returns a breakdown per head as an object of heads along with their amounts for paid extra challans.
 * @param {Array<Object>} extraChallansList
 * @param {Object} [options]
 * @returns {Record<string, number>}
 */
function paidExtraChallansBreakdownAmount(extraChallansList, options = {}) {
  const breakdown = {};
  if (!Array.isArray(extraChallansList) || extraChallansList.length === 0) return breakdown;

  for (const ec of extraChallansList) {
    if (!ec || ec.status === 'VOID') continue;
    const status = String(ec.status || '').toUpperCase();

    // Breakdown strictly for paid or settled extra challans
    if (status === 'PAID' || status === 'SETTLED') {
      if (Array.isArray(ec.heads) && ec.heads.length > 0) {
        ec.heads.forEach(h => {
          const hName = String(h?.name || h?.headName || 'Extra Head').trim();
          const amt = Number(h?.amount || 0);
          if (amt > 0) {
            breakdown[hName] = (breakdown[hName] || 0) + amt;
          }
        });
      } else {
        const paid = Number(ec.paidAmount || ec.amount || 0);
        if (paid > 0) {
          const hName = String(ec.remarks || 'Extra Fee').trim();
          breakdown[hName] = (breakdown[hName] || 0) + paid;
        }
      }

      const late = Number(ec.lateFeeFine || 0);
      if (late > 0) {
        breakdown['Late Fee Fine'] = (breakdown['Late Fee Fine'] || 0) + late;
      }
    }
  }

  return breakdown;
}

module.exports = {
  resolveExtraAncestorIds,
  paidExtraChallansAmount,
  pendingExtraChallansAmount,
  paidExtraChallansBreakdownAmount,
};
