/**
 * feeSummaryAmount.js
 *
 * Aggregates challanRealization() over a list of challans: overall totals, head-wise breakdown,
 * and per program / class / section groups. Used by the month-wise Fee Summary report.
 */

const { challanRealization } = require('./challanRealization');
const { challanDiscountAmount, isEligibleForDiscount } = require('./feeDiscountAmount');

const idOf = (v) => (v && typeof v === 'object' ? String(v._id || v.id || '') : String(v || ''));
const nameOf = (v) => (v && typeof v === 'object' ? (v.name || v.programName || v.className || v.sectionName || '') : '');

const SUM_FIELDS = [
  'billedTuition', 'billedHeads', 'billedLateFee', 'billedDiscount', 'billedNet',
  'tuition', 'heads', 'lateFee', 'collected', 'discount',
  'collectedCleared', 'collectedPartial', 'advanceCredit',
  'outstandingTuition', 'outstandingHeads', 'outstandingLateFee', 'outstanding', 'closedShortfall',
  'arrearsCarriedIn', 'arrearsCollected', 'excessCredit', 'cashReceived', 'advanceUsed',
];

function emptyTotals() {
  const t = { challanCount: 0 };
  for (const f of SUM_FIELDS) t[f] = 0;
  return t;
}

function addTo(totals, r) {
  totals.challanCount += 1;
  for (const f of SUM_FIELDS) totals[f] += r[f];
}

function roundTotals(t) {
  for (const f of SUM_FIELDS) t[f] = Math.round(t[f]);
  return t;
}

/** Student / class refs a challan belongs to. Class prefers the challan's own (historical) class. */
function challanGroupRefs(c) {
  const s = c?.studentId && typeof c.studentId === 'object' ? c.studentId : {};
  const cls = c?.classId || s.classId;
  const program = (cls && typeof cls === 'object' && cls.programId) || s.programId;
  return { program, cls, section: s.sectionId };
}

function groupKey(c, groupBy) {
  const { program, cls, section } = challanGroupRefs(c);
  const p = { programId: idOf(program), programName: nameOf(program) || 'Other Program' };
  if (groupBy === 'program') return { key: p.programId || p.programName, ...p };
  const k = { ...p, classId: idOf(cls), className: nameOf(cls) || 'Other Class' };
  if (groupBy === 'class') return { key: `${k.programId}|${k.classId}`, ...k };
  return {
    key: `${k.programId}|${k.classId}|${idOf(section)}`,
    ...k,
    sectionId: idOf(section),
    sectionName: nameOf(section) || 'No Section',
  };
}

/**
 * Summarizes challans: totals, head-wise breakdown and optional groups.
 * @param {Array<Object>} challansList
 * @param {Object} [options]
 * @param {Set<string>} [options.activeStudentSet] - outstanding counts only for these students (all when omitted)
 * @param {'program'|'class'|'section'} [options.groupBy] - also return grouped rows
 * @param {Array<string>} [options.headNames] - heads always listed (with 0 when not billed), in this order;
 *   names are matched case-insensitively so near-duplicate head names share one row
 * @param {Map<string, number>} [options.advanceBySource] - unused advance credit per source challan id
 *   (overpayment not yet applied anywhere); added to that challan's month / group as advanceCredit
 * @returns {{ totals: Object, headsBreakdown: Array, groups: Array }}
 */
function summarizeFeeChallans(challansList, options = {}) {
  const totals = emptyTotals();
  const heads = new Map();
  const groups = new Map();
  const activeSet = options.activeStudentSet || null;
  const norm = (n) => String(n || '').trim().toLowerCase();
  const display = new Map(); // normalized name -> display name (first seen wins, defined heads first)
  const displayOf = (n) => {
    const k = norm(n);
    if (!display.has(k)) display.set(k, String(n).trim());
    return display.get(k);
  };
  for (const n of options.headNames || []) {
    const name = displayOf(n);
    if (!heads.has(name)) heads.set(name, { name, billed: 0, collected: 0, outstanding: 0, count: 0 });
  }

  for (const c of (challansList || [])) {
    if (!c || String(c.status || '').toUpperCase() === 'VOID') continue;
    const sId = idOf(c.studentId);
    const r = challanRealization(c, { isActiveStudent: !activeSet || activeSet.has(sId) });
    // Discount granted: challan discount field on cleared challans (feeDiscountAmount rules)
    r.discount = challanDiscountAmount(c);
    // Collected split: cleared challans (exact per component) vs partly paid (not yet allocated to heads)
    r.collectedCleared = isEligibleForDiscount(c) ? r.collected : 0;
    r.collectedPartial = r.collected - r.collectedCleared;
    r.advanceCredit = Number(options.advanceBySource?.get(idOf(c)) || 0);

    addTo(totals, r);
    for (const h of r.headItems) {
      h.name = displayOf(h.name);
      const e = heads.get(h.name) || { name: h.name, billed: 0, collected: 0, outstanding: 0, count: 0 };
      e.billed += h.billed;
      e.collected += h.collected;
      e.outstanding += h.outstanding;
      e.count += 1;
      heads.set(h.name, e);
    }

    if (options.groupBy) {
      const g = groupKey(c, options.groupBy);
      if (!groups.has(g.key)) {
        const { key, ...labels } = g;
        groups.set(key, { ...labels, ...emptyTotals(), headsBilled: {} });
      }
      const grp = groups.get(g.key);
      addTo(grp, r);
      for (const h of r.headItems) grp.headsBilled[h.name] = (grp.headsBilled[h.name] || 0) + h.billed;
    }
  }

  // Defined heads keep their given order; ad-hoc heads follow, largest billed first
  const definedCount = new Set((options.headNames || []).map(norm)).size;
  const all = Array.from(heads.values())
    .map(h => ({ ...h, billed: Math.round(h.billed), collected: Math.round(h.collected), outstanding: Math.round(h.outstanding) }));
  const headsBreakdown = [...all.slice(0, definedCount), ...all.slice(definedCount).sort((a, b) => b.billed - a.billed)];

  const groupRows = Array.from(groups.values())
    .map(g => {
      for (const k of Object.keys(g.headsBilled)) g.headsBilled[k] = Math.round(g.headsBilled[k]);
      return roundTotals(g);
    })
    .sort((a, b) =>
      a.programName.localeCompare(b.programName) ||
      String(a.className || '').localeCompare(String(b.className || '')) ||
      String(a.sectionName || '').localeCompare(String(b.sectionName || '')));

  return { totals: roundTotals(totals), headsBreakdown, groups: groupRows };
}

/** Grouped shortcuts. */
const summarizeFeeChallansByProgram = (list, opts = {}) => summarizeFeeChallans(list, { ...opts, groupBy: 'program' }).groups;
const summarizeFeeChallansByClass = (list, opts = {}) => summarizeFeeChallans(list, { ...opts, groupBy: 'class' }).groups;
const summarizeFeeChallansBySection = (list, opts = {}) => summarizeFeeChallans(list, { ...opts, groupBy: 'section' }).groups;

module.exports = {
  summarizeFeeChallans,
  summarizeFeeChallansByProgram,
  summarizeFeeChallansByClass,
  summarizeFeeChallansBySection,
};
