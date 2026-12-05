/**
 * challanLines.js
 *
 * Item-level (line) amounts for fee challans, the same items the payment flow v2 pays into:
 * tuition, late fee, each fee head, custom heads and the attendance absentee fine.
 *
 *  - v2 challans: their stored FeeChallanLine rows (exact billed / discount / paid / pending per item).
 *  - older challans without items: built from the challan and the money it holds, placed in the v2
 *    payment order (materializeLines), exactly as the payment flow does the first time it touches them.
 *
 * Arrears are never counted on the challan that carries them: money paid towards arrears sits on the
 * older challan's own items, so every rupee is counted once, on the month it was billed.
 */

const feePayment = require('../../fee.payment.service');

const idOf = (v) => (v && typeof v === 'object' ? String(v._id || v.id || '') : String(v || ''));
const nameOf = (v) => (v && typeof v === 'object' ? (v.name || v.programName || v.className || v.sectionName || '') : '');
const CLOSED = new Set(['PAID', 'SETTLED']);

const isAbsenteeName = (n) => /absent/i.test(String(n || ''));
const normName = (n) => String(n || '').trim().toLowerCase();

const RESERVED_LABELS = new Set(['tuition fee', 'late fee fine', 'absentee fine', 'custom heads']);

/** Every defined head gets its own column, absentee-fine heads included (they are real heads). */
const reportableHeads = (feeHeads = []) => [...feeHeads];

/**
 * Column labels for defined heads. Heads sharing a name stay separate columns, labelled with their
 * amount (and a short id if that is shared too) so they can be told apart.
 * @returns {Map<string, string>} head id -> label
 */
function headLabelsOf(feeHeads = []) {
  const byName = new Map();
  for (const h of feeHeads) {
    const k = normName(h.name);
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(h);
  }
  const labels = new Map();
  for (const group of byName.values()) {
    for (const h of group) {
      // a defined head named like a built-in column (e.g. "Absentee Fine") is marked as the fee head
      const base = RESERVED_LABELS.has(normName(h.name)) ? `${h.name} (fee head)` : h.name;
      if (group.length === 1) { labels.set(idOf(h), base); continue; }
      const amount = Number(h.amount || 0);
      const sameAmount = group.filter(x => Number(x.amount || 0) === amount).length > 1;
      labels.set(idOf(h), `${base} (${amount.toLocaleString('en-US')}${sameAmount ? ` #${idOf(h).slice(-4)}` : ''})`);
    }
  }
  return labels;
}

/**
 * Report column a line (or payment allocation) belongs to.
 * Defined heads always by their id (never merged, whatever their name). Items saved without a head id:
 * the attendance absentee fine goes to Absentee Fine; others match a defined head only when exactly one
 * head has that name; the rest share the Custom Heads column.
 * @param {Object} line - { kind, headId, name }
 * @param {Map<string, string>} [headIdByName] - lower-case unique defined head name -> head id
 */
function componentKeyOf(line, headIdByName = null) {
  switch (line.kind) {
    case 'TUITION': return 'TUITION';
    case 'LATE_FEE': return 'LATE_FEE';
    case 'ABSENTEE_FINE': return 'ABSENTEE_FINE';
    case 'HEAD': return `HEAD:${idOf(line.headId)}`;
    default: {
      if (line.headId) return `HEAD:${idOf(line.headId)}`;
      if (isAbsenteeName(line.name)) return 'ABSENTEE_FINE';
      const id = headIdByName?.get(normName(line.name));
      return id ? `HEAD:${id}` : 'CUSTOM';
    }
  }
}

/** Name -> head id, only for names used by exactly one defined head (a shared name is ambiguous). */
function headIdByNameOf(feeHeads = []) {
  const count = new Map();
  for (const h of feeHeads) count.set(normName(h.name), (count.get(normName(h.name)) || 0) + 1);
  return new Map(feeHeads.filter(h => count.get(normName(h.name)) === 1).map(h => [normName(h.name), idOf(h)]));
}

async function loadChallanLines(challans, { FeeChallanLine, FeeHead }) {
  const out = new Map();
  if (!challans || challans.length === 0) return out;
  const [stored, heads] = await Promise.all([
    FeeChallanLine.find({ challanId: { $in: challans.map(c => c._id) } }).lean(),
    FeeHead.find({}).select('priority').lean(),
  ]);
  const byChallan = new Map();
  for (const l of stored) {
    const k = String(l.challanId);
    if (!byChallan.has(k)) byChallan.set(k, []);
    byChallan.get(k).push(l);
  }
  const headPriorityById = new Map(heads.map(h => [String(h._id), Number.isInteger(h.priority) ? h.priority : feePayment.DEFAULT_HEAD_PRIORITY]));

  for (const c of challans) {
    const id = String(c._id);
    if (byChallan.has(id)) {
      out.set(id, { lines: byChallan.get(id), origin: 'v2' });
      continue;
    }
    try {
      const { lines } = feePayment.materializeLines(c, { headPriorityById });
      out.set(id, { lines: lines.map(l => ({ ...l, pending: feePayment.pendingOf(l) })), origin: 'legacy' });
    } catch (err) {
      out.set(id, { lines: [], origin: 'error', error: err.message });
    }
  }
  return out;
}

function emptyAmounts() {
  return { billed: 0, discount: 0, paid: 0, pending: 0, unrecorded: 0 };
}

function addAmounts(target, a) {
  target.billed += a.billed;
  target.discount += a.discount;
  target.paid += a.paid;
  target.pending += a.pending;
  target.unrecorded += a.unrecorded;
}

/** Student / class refs a challan belongs to. Class prefers the challan's own (historical) class. */
function groupKey(c, groupBy) {
  const s = c?.studentId && typeof c.studentId === 'object' ? c.studentId : {};
  const cls = c?.classId || s.classId;
  const program = (cls && typeof cls === 'object' && cls.programId) || s.programId;
  const p = { programId: idOf(program), programName: nameOf(program) || 'Other Program' };
  if (groupBy === 'program') return { key: p.programId || p.programName, ...p };
  const k = { ...p, classId: idOf(cls), className: nameOf(cls) || 'Other Class' };
  if (groupBy === 'class') return { key: `${k.programId}|${k.classId}`, ...k };
  const section = s.sectionId;
  return { key: `${k.programId}|${k.classId}|${idOf(section)}`, ...k, sectionId: idOf(section), sectionName: nameOf(section) || 'No Section' };
}

/**
 * Billed / discount / paid / pending per component, in total and per group.
 *
 * pending  = still owed on open, partly paid or carried-forward challans (whoever the student is).
 * unrecorded = older challans marked PAID / SETTLED whose recorded money does not cover their items
 *              (left over from the old payment flow; not collectable as pending).
 *
 * @param {Array<Object>} challans - FeeChallan (lean); VOID challans are skipped
 * @param {Map} linesById - from loadChallanLines
 * @param {Object} [options]
 * @param {Array<{_id, name}>} [options.feeHeads] - defined heads, always listed (0 when not billed), in this order
 * @param {'program'|'class'|'section'} [options.groupBy]
 * @param {Set<string>} [options.activeStudentSet] - to report how much of the pending is owed by inactive students
 */
function summarizeChallanLines(challans, linesById, options = {}) {
  const feeHeads = reportableHeads(options.feeHeads || []);
  const headIdByName = headIdByNameOf(feeHeads);
  const headNameById = headLabelsOf(feeHeads);
  const components = new Map();
  const ensure = (key, label, kind) => {
    if (!components.has(key)) components.set(key, { key, label, kind, ...emptyAmounts() });
    return components.get(key);
  };
  ensure('TUITION', 'Tuition Fee', 'TUITION');
  for (const h of feeHeads) ensure(`HEAD:${idOf(h)}`, headNameById.get(idOf(h)), 'HEAD');

  const totals = { challanCount: 0, ...emptyAmounts(), inactivePending: 0 };
  const groups = new Map();
  const problems = [];

  for (const c of challans || []) {
    if (!c || String(c.status || '').toUpperCase() === 'VOID') continue;
    const entry = linesById.get(String(c._id));
    if (!entry || entry.origin === 'error') {
      problems.push({ challanNo: c.challanNo, message: entry?.error || 'No items found' });
      continue;
    }
    const closed = CLOSED.has(String(c.status || '').toUpperCase());
    const isActive = !options.activeStudentSet || options.activeStudentSet.has(idOf(c.studentId));
    totals.challanCount += 1;

    let grp = null;
    if (options.groupBy) {
      const g = groupKey(c, options.groupBy);
      if (!groups.has(g.key)) {
        const { key, ...labels } = g;
        groups.set(key, { ...labels, challanCount: 0, ...emptyAmounts(), components: {} });
      }
      grp = groups.get(g.key);
      grp.challanCount += 1;
    }

    for (const line of entry.lines) {
      const key = componentKeyOf(line, headIdByName);
      const kind = key.startsWith('HEAD:') ? 'HEAD' : key === 'CUSTOM' ? 'CUSTOM_HEAD' : key;
      const label = kind === 'HEAD' ? (headNameById.get(key.slice(5)) || line.name)
        : { TUITION: 'Tuition Fee', LATE_FEE: 'Late Fee Fine', ABSENTEE_FINE: 'Absentee Fine', CUSTOM_HEAD: 'Custom Heads' }[kind];
      const billed = Number(line.billed) || 0;
      const discount = Number(line.discount) || 0;
      const paid = Number(line.paid) || 0;
      const owed = Math.max(0, billed - discount - paid);
      // Only legacy records can be closed with money missing; v2 statuses come from the items themselves
      const a = { billed, discount, paid, pending: closed ? 0 : owed, unrecorded: closed ? owed : 0 };

      addAmounts(ensure(key, label, kind), a);
      addAmounts(totals, a);
      if (!isActive) totals.inactivePending += a.pending;
      if (grp) {
        addAmounts(grp, a);
        if (!grp.components[key]) grp.components[key] = emptyAmounts();
        addAmounts(grp.components[key], a);
      }
    }
  }

  // Order: tuition, defined heads (given order), heads no longer defined, custom heads, late fee, absentee fine
  const all = Array.from(components.values());
  const rank = (c) => ({ TUITION: 0, HEAD: 1, CUSTOM_HEAD: 2, LATE_FEE: 3, ABSENTEE_FINE: 4 }[c.kind] ?? 2);
  const definedOrder = new Map(feeHeads.map((h, i) => [`HEAD:${idOf(h)}`, i]));
  const ordered = all.filter(c => c.kind !== 'HEAD' || definedOrder.has(c.key) || c.billed > 0);
  // Late fee and absentee fine always listed
  if (!components.has('LATE_FEE')) ordered.push({ key: 'LATE_FEE', label: 'Late Fee Fine', kind: 'LATE_FEE', ...emptyAmounts() });
  if (!components.has('ABSENTEE_FINE')) ordered.push({ key: 'ABSENTEE_FINE', label: 'Absentee Fine', kind: 'ABSENTEE_FINE', ...emptyAmounts() });
  ordered.sort((a, b) => rank(a) - rank(b) || (definedOrder.get(a.key) ?? 9999) - (definedOrder.get(b.key) ?? 9999) || String(a.label).localeCompare(String(b.label)));

  const withNet = (x) => ({ ...x, net: x.billed - x.discount });
  const groupRows = Array.from(groups.values())
    .map(g => ({ ...withNet(g), components: Object.fromEntries(Object.entries(g.components).map(([k, v]) => [k, withNet(v)])) }))
    .sort((a, b) =>
      a.programName.localeCompare(b.programName) ||
      String(a.className || '').localeCompare(String(b.className || '')) ||
      String(a.sectionName || '').localeCompare(String(b.sectionName || '')));

  return { components: ordered.map(withNet), totals: withNet(totals), groups: groupRows, problems };
}

module.exports = {
  componentKeyOf,
  headIdByNameOf,
  headLabelsOf,
  reportableHeads,
  loadChallanLines,
  summarizeChallanLines,
};
