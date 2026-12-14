/**
 * Editing a student's fee plan (agreed tuition, instalments, 100% scholarship) only changes the future:
 * an instalment that is already billed keeps everything it has, and its challan is never touched.
 *
 * Billed = it has a (non-void) challan, was carried as arrears into another challan, or has money on it.
 * Only unbilled instalments take the form's amount, due date and month; their money fields are set here
 * (never taken from the form). The billed ones get their money fields from the challan items through
 * syncStudentInstallments, which writes only the student's instalment records.
 */
const { installmentForChallan } = require('./fee.installments.sync');

const idStr = (v) => (v && typeof v === 'object' ? String(v._id || v) : String(v || ''));
const n = (v) => Number(v) || 0;

/** Ids of the instalments that are already billed. Pure. */
function billedInstallmentIds(installments, challans) {
  const list = installments || [];
  const billed = new Set();
  for (const c of challans || []) {
    if (String(c.status || '').toUpperCase() === 'VOID') continue;
    const inst = installmentForChallan(list, c);
    if (inst) billed.add(idStr(inst._id));
    // An instalment that never had its own challan but was carried as arrears into this one
    for (const a of c.arrearAllocations || []) {
      if (a.sourceChallanId || a.sourceInstallmentNumber == null) continue;
      const carried = list.find(i => Number(i.installmentNumber) === Number(a.sourceInstallmentNumber)
        && (!c.sessionId || !i.sessionId || idStr(i.sessionId) === idStr(c.sessionId)));
      if (carried) billed.add(idStr(carried._id));
    }
  }
  for (const i of list) {
    const status = String(i.status || '').toUpperCase();
    if (i.challanGenerated || n(i.paidAmount) > 0 || ['SUPERSEDED', 'SETTLED', 'PARTIAL'].includes(status)) billed.add(idStr(i._id));
  }
  return billed;
}

const badRequest = (message) => Object.assign(new Error(message), { status: 400, statusCode: 400 });

/**
 * The instalments to save. Pure.
 * @param {object} p
 * @param {Array} p.stored       the student's instalments as saved
 * @param {Array} p.incoming     the instalments sent by the form
 * @param {Set<string>} p.billedIds from billedInstallmentIds
 * @param {boolean} p.isScholarship 100% scholarship after this edit
 * @param {string} [p.classId]   the student's class after this edit
 * @param {Date} [p.now]
 */
function mergeInstallmentPlan({ stored, incoming, billedIds, isScholarship, classId, now = new Date() }) {
  const storedById = new Map((stored || []).map(i => [idStr(i._id), i]));
  const seen = new Set();
  const out = [];

  for (const inc of incoming || []) {
    const id = inc._id ? idStr(inc._id) : '';
    const before = id ? storedById.get(id) : null;
    if (before && billedIds.has(id)) {
      // The form shows amount, else basePayable (StudentForm), so compare the same way
      const savedAmount = n(before.amount) || n(before.basePayable);
      if (Math.abs(n(inc.amount) - savedAmount) >= 0.005) {
        throw badRequest(`Instalment #${before.installmentNumber} (${before.month || 'no month'}) already has a challan, so its amount (Rs ${savedAmount}) cannot change. Change only the instalments not generated yet, or edit that challan.`);
      }
      out.push(before);
      seen.add(id);
      continue;
    }
    if (before) seen.add(id);
    const amount = n(inc.amount);
    const plan = {
      ...(before ? { _id: before._id } : {}),
      installmentNumber: inc.installmentNumber,
      amount,
      basePayable: amount,
      totalAmount: amount,
      dueDate: inc.dueDate,
      month: inc.month,
      session: inc.session,
      sessionId: inc.sessionId || null,
      classId: inc.classId || null,
      programId: inc.programId || null,
      paidAmount: 0,
      challanGenerated: false,
    };
    if (isScholarship) {
      Object.assign(plan, { discount: amount, discountAmount: amount, pendingAmount: 0, status: 'PAID' });
    } else {
      const due = inc.dueDate ? new Date(inc.dueDate) : null;
      Object.assign(plan, { discount: 0, discountAmount: 0, pendingAmount: amount, status: due && due < now ? 'OVERDUE' : 'PENDING' });
    }
    out.push(plan);
  }

  // Not sent by the form: billed ones always stay; unbilled ones of another class stay (the form edits one class)
  for (const s of stored || []) {
    const id = idStr(s._id);
    if (seen.has(id)) continue;
    const otherClass = classId && s.classId && idStr(s.classId) !== idStr(classId);
    if (billedIds.has(id) || otherClass) out.push(s);
  }
  const time = (i) => (i.dueDate ? new Date(i.dueDate).getTime() : Infinity);
  return out.sort((a, b) => (time(a) - time(b)) || (n(a.installmentNumber) - n(b.installmentNumber)));
}

module.exports = { billedInstallmentIds, mergeInstallmentPlan };
