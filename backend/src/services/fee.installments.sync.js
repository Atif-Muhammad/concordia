/**
 * Student instalment records (student.installments) kept in step with the fee challan items.
 *
 * Every instalment that has a challan shows that challan's OWN charges only, worked out from its items:
 *   totalAmount   = billed - discount of its own items (tuition, heads, late fee, absentee fine; never arrears)
 *   discount      = discount on its own items
 *   paidAmount    = money paid into its own items (whatever paid it: its own payment, a newer challan's arrears
 *                   payment, or advance credit)
 *   pendingAmount = what its own items still owe (0 once the challan is paid / settled)
 *   status        = the challan's status
 * Each rupee therefore appears on exactly one instalment, so adding instalments up gives the student's real
 * paid and owed amounts (the same numbers the fee reports use). Arrears shown on a newer challan stay owed on
 * the older instalment they belong to. Instalments with no challan yet (the plan) are left as they are.
 *
 * Writers call syncStudentInstallments() after changing a student's challans or payments instead of writing
 * these fields themselves.
 */
const mongoose = require('mongoose');

const CLOSED = new Set(['PAID', 'SETTLED']);
const n = (v) => Number(v) || 0;
const idStr = (v) => (v && typeof v === 'object' ? String(v._id || v) : String(v || ''));

/** The instalment a challan belongs to: by instalment id, else by number within the same session. */
function installmentForChallan(installments, challan) {
  const list = installments || [];
  if (challan.installmentId) {
    const byId = list.find(i => idStr(i._id) === idStr(challan.installmentId));
    if (byId) return byId;
  }
  if (challan.installmentNumber == null) return null;
  const sameNumber = list.filter(i => Number(i.installmentNumber) === Number(challan.installmentNumber));
  if (sameNumber.length <= 1) return sameNumber[0] || null;
  const cs = idStr(challan.sessionId);
  return sameNumber.find(i => cs && idStr(i.sessionId) === cs) || sameNumber.find(i => !i.sessionId) || sameNumber[0];
}

/**
 * Pure: the money fields each instalment should hold.
 * @param {Array} installments the student's instalments
 * @param {Array} challans the student's fee challans (VOID ones are ignored)
 * @param {Map<string, {lines: Array, origin: string}>} linesById items per challan id
 * @returns {Map<string, object>} instalment id -> { challanGenerated, totalAmount, discount, discountAmount, paidAmount, pendingAmount, status }
 */
function computeInstallmentMoney(installments, challans, linesById) {
  const groups = new Map(); // instalment id -> challans
  for (const c of challans || []) {
    if (String(c.status || '').toUpperCase() === 'VOID') continue;
    const inst = installmentForChallan(installments, c);
    if (!inst) continue;
    const k = idStr(inst._id);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }
  const out = new Map();
  for (const [instId, list] of groups) {
    let billed = 0;
    let discount = 0;
    let paid = 0;
    let pending = 0;
    let readable = true;
    for (const c of list) {
      const entry = linesById.get(idStr(c._id));
      if (!entry || entry.origin === 'error') { readable = false; break; }
      const closed = CLOSED.has(String(c.status || '').toUpperCase());
      for (const l of entry.lines) {
        billed += n(l.billed);
        discount += n(l.discount);
        paid += n(l.paid);
        if (!closed) pending += Math.max(0, n(l.billed) - n(l.discount) - n(l.paid));
      }
    }
    if (!readable) continue; // leave an instalment whose challan items cannot be read untouched
    const latest = [...list].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))[0];
    out.set(instId, {
      challanGenerated: true,
      totalAmount: Math.max(0, billed - discount),
      discount,
      discountAmount: discount,
      paidAmount: paid,
      pendingAmount: pending,
      status: String(latest.status || 'PENDING').toUpperCase(),
    });
  }
  return out;
}

/** Items of the given challans, read inside the session when one is given (so a payment's own writes count). */
async function loadLines(challans, session) {
  // Required here: fee.payment.service requires this module
  const feePayment = require('./fee.payment.service');
  const { FeeChallanLine, FeeHead } = require('../models');
  const out = new Map();
  if (challans.length === 0) return out;
  const q = FeeChallanLine.find({ challanId: { $in: challans.map(c => c._id) } });
  const hq = FeeHead.find({}).select('priority');
  if (session) { q.session(session); hq.session(session); }
  const [stored, heads] = await Promise.all([q.lean(), hq.lean()]);
  const byChallan = new Map();
  for (const l of stored) {
    const k = String(l.challanId);
    if (!byChallan.has(k)) byChallan.set(k, []);
    byChallan.get(k).push(l);
  }
  const headPriorityById = new Map(heads.map(h => [String(h._id), Number.isInteger(h.priority) ? h.priority : feePayment.DEFAULT_HEAD_PRIORITY]));
  for (const c of challans) {
    const id = String(c._id);
    if (byChallan.has(id)) { out.set(id, { lines: byChallan.get(id), origin: 'v2' }); continue; }
    try {
      out.set(id, { lines: feePayment.materializeLines(c, { headPriorityById }).lines, origin: 'legacy' });
    } catch (err) {
      out.set(id, { lines: [], origin: 'error', error: err.message });
    }
  }
  return out;
}

const FIELDS = ['challanGenerated', 'totalAmount', 'discount', 'discountAmount', 'paidAmount', 'pendingAmount', 'status'];

/**
 * The $set changes for one student, or null when nothing changes. Pure given its inputs.
 */
function installmentChanges(student, challans, linesById) {
  const money = computeInstallmentMoney(student.installments || [], challans, linesById);
  const set = {};
  const arrayFilters = [];
  let i = 0;
  for (const inst of student.installments || []) {
    const next = money.get(idStr(inst._id));
    if (!next) continue;
    const key = `s${i}`;
    let changed = false;
    for (const f of FIELDS) {
      const cur = inst[f];
      const same = typeof next[f] === 'number' ? Math.abs(n(cur) - next[f]) < 0.005 && cur != null : cur === next[f];
      if (!same) { set[`installments.$[${key}].${f}`] = next[f]; changed = true; }
    }
    if (changed) { arrayFilters.push({ [`${key}._id`]: inst._id }); i += 1; }
  }
  return arrayFilters.length > 0 ? { set, arrayFilters } : null;
}

/**
 * Brings the instalment records of these students in line with their challan items.
 * @param {Array<string|ObjectId>} studentIds
 * @param {{ session?: ClientSession }} [opts]
 * @returns {Promise<number>} how many students were changed
 */
async function syncStudentInstallments(studentIds, { session = null } = {}) {
  const { Student, FeeChallan } = require('../models');
  const ids = [...new Set((studentIds || []).map(idStr).filter(id => mongoose.Types.ObjectId.isValid(id)))];
  if (ids.length === 0) return 0;
  const sq = Student.find({ _id: { $in: ids } }).select('installments');
  const cq = FeeChallan.find({ studentId: { $in: ids }, status: { $ne: 'VOID' } });
  if (session) { sq.session(session); cq.session(session); }
  const [students, challans] = await Promise.all([sq.lean(), cq.lean()]);
  const linesById = await loadLines(challans, session);
  const byStudent = new Map();
  for (const c of challans) {
    const k = idStr(c.studentId);
    if (!byStudent.has(k)) byStudent.set(k, []);
    byStudent.get(k).push(c);
  }
  let changed = 0;
  for (const s of students) {
    const ch = installmentChanges(s, byStudent.get(String(s._id)) || [], linesById);
    if (!ch) continue;
    await Student.updateOne({ _id: s._id }, { $set: ch.set }, { arrayFilters: ch.arrayFilters, session, timestamps: false });
    changed += 1;
  }
  return changed;
}

/** Fire-and-forget form for read paths that used to patch instalments on the side. */
function syncStudentInstallmentsLater(studentIds) {
  syncStudentInstallments(studentIds).catch((err) => console.error('Instalment sync failed:', err.message));
}

module.exports = {
  computeInstallmentMoney,
  installmentChanges,
  installmentForChallan,
  syncStudentInstallments,
  syncStudentInstallmentsLater,
  loadLines,
};
