/**
 * Rebuilds fee data recorded before the item-level payment flow (v2) into v2 records.
 *
 *   node src/migrations/rebuildLegacyFees.js                 -> dry run: does everything inside a transaction,
 *                                                                runs every check, then rolls it all back
 *   node src/migrations/rebuildLegacyFees.js --apply         -> same, and commits when every check passes
 *   node src/migrations/rebuildLegacyFees.js --apply --approve-wallet=<txId,txId|clear>
 *                                                             -> also reverses the listed duplicate wallet entries
 *                                                                ("clear" = every clear duplicate the report lists)
 *   node src/migrations/rebuildLegacyFees.js --undo <runId>  -> restores every record the run changed
 *
 *   Options: --uri <mongodb uri> (default MONGO_URI), --report <file.json> (default ./rebuild-legacy-fees-<runId>.json)
 *
 * What it does, per student, oldest challan first, in the v2 payment order
 * (arrears oldest first -> tuition -> late fee -> defined heads by FeeHead.priority -> custom heads -> absentee fine):
 *  1. Fee challans: writes FeeChallanLine items for every challan and re-derives the money each item holds by
 *     replaying every recorded payment (DIRECT receipts) and advance-credit use (StudentCreditLedger allocations).
 *     Recomputes settledViaArrearsAmount, statuses, arrears settled, advance applied, totals and overpayment.
 *  2. One FeePayment per old receipt / advance use (migratedFromLegacy: true, not reversible), dated as the original.
 *  3. Receipts: breakdowns corrected in place; duplicate or wrong zero-cash receipts voided; missing ones created.
 *  4. Advance credit: ledgers rewritten to the real overpayments. Credit used that payments never created is
 *     recovered: from the student's own real credit when there is some, otherwise as an "Advance credit
 *     correction" item on the student's open challan. Nothing is written off.
 *  5. Extra challans: ExtraChallanLine items + ExtraFeePayment per receipt.
 *  6. Wallets: only entries passed with --approve-wallet get a reversing transaction (nothing is deleted).
 *
 * Dates: existing records keep createdAt / updatedAt (raw driver writes, no Mongoose timestamps). New records
 * describing a past event carry that event's time. Corrections and wallet reversals are dated when applied.
 * Every change is logged in `datamigrationlogs` (before / after) so --undo can restore it.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env'), quiet: true });
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mongoose = require('mongoose');
const fp = require('../services/fee.payment.service');
const ep = require('../services/extra.payment.service');

const { ObjectId } = mongoose.Types;
const RUN_NAME = 'rebuildLegacyFees';
const OPEN = new Set(['PENDING', 'PARTIAL', 'OVERDUE']);
const CARRIED = new Set(['SUPERSEDED', 'SETTLED']);
const HEAD_KINDS = new Set(['HEAD', 'CUSTOM_HEAD', 'ABSENTEE_FINE']);
const CORRECTION_HEAD = 'Advance credit correction';
const SAME_EVENT_MS = 5000; // advance allocations this close together were one generation-time use
const ARREARS_RECEIPT_WINDOW_MS = 5 * 60 * 1000;

const id = (v) => (v ? String(v._id || v) : '');
const n = (v) => Number(v || 0);
const sum = (xs, f = (x) => x) => xs.reduce((s, x) => s + f(x), 0);
const pad = (x) => String(x).padStart(6, '0');
const upper = (s) => String(s || '').toUpperCase();
const pendingOf = fp.pendingOf;
const time = (d) => new Date(d || 0).getTime();

class MigrationError extends Error {}
class DryRunRollback extends Error {}

// ---------------------------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------------------------
async function loadAll(db) {
  const all = async (name, q = {}) => db.collection(name).find(q).toArray();
  const [heads, challans, receipts, ledgers, students, wallets, feeTx, extras, users] = await Promise.all([
    all('feeheads'), all('feechallans'), all('feepaymentreceipts'), all('studentcreditledgers'), all('students'),
    all('wallets'), all('wallettransactions', { transactionType: { $in: ['FEE', 'FEE_REVERSAL'] } }), all('extrachallans'), all('users'),
  ]);
  return { heads, challans, receipts, ledgers, students, wallets, feeTx, extras, users };
}

// ---------------------------------------------------------------------------------------------
// Fee challan replay
// ---------------------------------------------------------------------------------------------
function buildReplay(data, { now }) {
  const prio = new Map(data.heads.map(h => [id(h), Number.isInteger(h.priority) ? h.priority : fp.DEFAULT_HEAD_PRIORITY]));
  const byId = new Map(data.challans.map(c => [id(c), c]));
  const userName = new Map(data.users.map(u => [id(u), u.name || '']));
  const carried = new Set();
  for (const c of data.challans) for (const a of c.arrearAllocations || []) carried.add(id(a.sourceChallanId));

  const receiptsOf = new Map();
  for (const r of data.receipts) {
    if (r.challanType && r.challanType !== 'FeeChallan') continue;
    const k = id(r.challanId);
    (receiptsOf.get(k) || receiptsOf.set(k, []).get(k)).push(r);
  }

  // Ledger state: real amount is known once its source challan has been replayed
  const L = new Map(data.ledgers.map(l => [id(l), { doc: l, real: null, remaining: 0, draws: [], outsideReplay: !byId.has(id(l.sourceChallanId)) }]));
  for (const st of L.values()) if (st.outsideReplay) { st.real = n(st.doc.amount); st.remaining = st.real; }
  const ledgersBySource = new Map();
  const allocsByTarget = new Map();
  for (const l of data.ledgers) {
    (ledgersBySource.get(id(l.sourceChallanId)) || ledgersBySource.set(id(l.sourceChallanId), []).get(id(l.sourceChallanId))).push(l);
    for (const a of l.allocations || []) {
      const k = id(a.targetChallanId);
      (allocsByTarget.get(k) || allocsByTarget.set(k, []).get(k)).push({ ledgerId: id(l), amount: n(a.amountApplied), at: a.appliedAt || l.createdAt, allocId: a._id });
    }
  }

  const S = new Map(); // challanId -> replay state
  const newLedgers = []; // overpayment ledgers that did not exist + correction ledgers
  const issues = [];
  const issue = (code, detail) => issues.push({ code, ...detail });
  const done = new Set();
  const inProgress = new Set();
  const correctionsByStudent = new Map(); // studentId -> [{ challan, amount, ledger }]

  const drawFrom = (st, want) => {
    const take = Math.min(want, Math.max(0, st.remaining));
    st.remaining -= take;
    return take;
  };

  function realCreditOf(studentId, exceptLedgerId) {
    return [...L.values()]
      .filter(st => id(st.doc.studentId) === studentId && st.real !== null && st.remaining > 0 && id(st.doc) !== exceptLedgerId)
      .concat(newLedgers.filter(st => !st.isCorrection && id(st.doc.studentId) === studentId && st.remaining > 0))
      .sort((a, b) => time(a.doc.createdAt) - time(b.doc.createdAt));
  }

  function linesFor(ch) {
    const lines = fp.buildChallanLines(ch, { headPriorityById: prio });
    return lines.map(l => ({ ...l, _id: new ObjectId() }));
  }

  function process(ch) {
    const cid = id(ch);
    if (done.has(cid)) return;
    if (inProgress.has(cid)) throw new MigrationError(`Circular dependency at challan ${ch.challanNo}`);
    inProgress.add(cid);
    for (const a of ch.arrearAllocations || []) {
      const src = byId.get(id(a.sourceChallanId));
      if (src) process(src);
    }
    for (const a of allocsByTarget.get(cid) || []) {
      const src = byId.get(id(L.get(a.ledgerId)?.doc.sourceChallanId));
      if (src && id(src) !== cid) process(src);
    }
    replayChallan(ch);
    inProgress.delete(cid);
    done.add(cid);
  }

  function replayChallan(ch) {
    const cid = id(ch);
    const no = ch.challanNo;
    const studentId = id(ch.studentId);
    const status = upper(ch.status);
    const isOpen = OPEN.has(status);
    const lines = linesFor(ch);
    const st = {
      ch, lines, isOpen, carried: carried.has(cid), via: 0, settledBy: null, events: [], payments: [],
      allocSettled: new Map(), advanceReal: 0, advanceCorrection: 0, overpayments: [], phantomUnapplied: 0,
    };
    S.set(cid, st);

    // Arrears chain (oldest first) and which direct source each older challan sits under
    const chain = fp.buildArrearsChain(ch, byId);
    const underSource = new Map();
    for (const a of ch.arrearAllocations || []) {
      const src = byId.get(id(a.sourceChallanId));
      if (!src) continue;
      for (const o of [...fp.buildArrearsChain(src, byId), src]) if (!underSource.has(id(o))) underSource.set(id(o), id(src));
    }
    const chainPending = sum(chain, o => sum(S.get(id(o)).lines, pendingOf));
    const arrears = n(ch.arrearsAmount);
    if (chainPending !== arrears) issue('ARREARS_BILLED_DIFFERS', { challanNo: no, billed: arrears, chainPending });
    let arrearsRoom = Math.min(arrears, chainPending);

    // Events: advance uses (ledger allocations, grouped per moment) and cash receipts, in time order
    const allocs = (allocsByTarget.get(cid) || []).slice().sort((a, b) => time(a.at) - time(b.at));
    const allocSum = sum(allocs, a => a.amount);
    const consumed = Math.max(allocSum, n(ch.advanceApplied));
    const formula = n(ch.basePayable) + n((ch.__original || ch).headsAmount) + n(ch.lateFeeAmount) + arrears - n(ch.discountAmount) - n(ch.totalAmount);
    if (formula !== consumed && !(isOpen && formula === n(ch.advanceApplied))) {
      issue('ADVANCE_RECORDS_DISAGREE', { challanNo: no, advanceApplied: n(ch.advanceApplied), ledgerAllocations: allocSum, impliedByTotal: formula });
    }
    const advEvents = [];
    for (const a of allocs) {
      const last = advEvents[advEvents.length - 1];
      if (last && Math.abs(time(a.at) - time(last.at)) <= SAME_EVENT_MS) last.parts.push({ ...a });
      else advEvents.push({ type: 'ADV', at: a.at, parts: [{ ...a }] });
    }
    if (consumed > allocSum) {
      const extra = { ledgerId: null, amount: consumed - allocSum, at: ch.createdAt };
      if (advEvents.length > 0) advEvents[0].parts.push(extra);
      else advEvents.push({ type: 'ADV', at: ch.createdAt, parts: [extra] });
    }
    const cashReceipts = (receiptsOf.get(cid) || [])
      .filter(r => upper(r.status) !== 'VOID' && (r.receiptType || 'DIRECT') === 'DIRECT')
      .sort((a, b) => time(a.createdAt) - time(b.createdAt));
    const cashTotal = sum(cashReceipts, r => n(r.amountPaid));
    if (cashTotal !== n(ch.paidAmount)) {
      throw new MigrationError(`Challan ${no}: receipts total ${cashTotal} but the challan records ${n(ch.paidAmount)} paid.`);
    }
    const events = [...advEvents, ...cashReceipts.map(r => ({ type: 'CASH', at: r.createdAt, receipt: r, amount: n(r.amountPaid) }))]
      .sort((a, b) => time(a.at) - time(b.at) || (a.type === 'ADV' ? -1 : 1));

    // Real advance: drawn from the ledgers' real balances; what they cannot cover is credit that never existed
    for (const ev of events.filter(e => e.type === 'ADV')) {
      ev.sources = [];
      ev.phantom = 0;
      for (const p of ev.parts) {
        let want = p.amount;
        if (p.ledgerId) {
          const lst = L.get(p.ledgerId);
          const take = drawFrom(lst, want);
          if (take > 0) ev.sources.push({ st: lst, amount: take, at: p.at, allocId: p.allocId });
          want -= take;
        }
        for (const other of want > 0 ? realCreditOf(studentId, p.ledgerId) : []) {
          const take = drawFrom(other, want);
          if (take > 0) ev.sources.push({ st: other, amount: take, at: p.at });
          want -= take;
          if (want === 0) break;
        }
        ev.phantom += want;
      }
    }
    const phantom = sum(events.filter(e => e.type === 'ADV'), e => e.phantom);

    // Correction needed: only what this (closed) challan really lacks compared with what was recorded
    let correction = 0;
    if (phantom > 0 && !isOpen) {
      const realMoney = cashTotal + sum(events.filter(e => e.type === 'ADV'), e => sum(e.sources, s => s.amount));
      const ownDue = sum(lines, l => l.billed - l.discount);
      const realPending = Math.max(0, ownDue + arrearsRoom - realMoney);
      const recordedPending = Math.max(0, ownDue + arrearsRoom - (cashTotal + consumed));
      correction = Math.min(phantom, Math.max(0, realPending - recordedPending));
    }
    st.phantomUnapplied = phantom - correction;
    let correctionLeft = correction;
    let correctionLedger = null;
    if (correction > 0) {
      correctionLedger = {
        isCorrection: true,
        doc: {
          _id: new ObjectId(), studentId: ch.studentId, sourceChallanId: null, sourceChallanNo: '',
          amount: correction, remainingAmount: 0, status: 'EXHAUSTED', allocations: [],
          notes: `Credit correction: advance credit used on Challan #${no} that no payment created; recovered on the student's open challan`,
          createdAt: now, updatedAt: now, __v: 0,
        },
        real: correction, remaining: correction, draws: [],
      };
      newLedgers.push(correctionLedger);
      (correctionsByStudent.get(studentId) || correctionsByStudent.set(studentId, []).get(studentId)).push({ challan: ch, amount: correction, ledger: correctionLedger });
    }

    // Place each event's money: arrears (oldest challan first, item order) -> own items -> overpayment
    for (const ev of events) {
      let money;
      if (ev.type === 'CASH') money = ev.amount;
      else {
        if (correctionLeft > 0 && ev.phantom > 0) {
          const take = Math.min(correctionLeft, ev.phantom);
          correctionLedger.remaining -= take;
          ev.sources.push({ st: correctionLedger, amount: take, at: ev.parts[0].at });
          correctionLeft -= take;
        }
        money = sum(ev.sources, s => s.amount);
        st.advanceReal += sum(ev.sources.filter(s => !s.st.isCorrection), s => s.amount);
        st.advanceCorrection += sum(ev.sources.filter(s => s.st.isCorrection), s => s.amount);
        for (const s of ev.sources) s.st.draws.push({ targetChallan: ch, amount: s.amount, at: s.at, allocId: s.allocId });
      }
      if (money === 0) { ev.allocations = []; ev.overpayment = 0; continue; }
      const allocations = [];
      let left = money;
      const toArrears = Math.min(left, arrearsRoom);
      let arrearsLeft = toArrears;
      for (const o of chain) {
        if (arrearsLeft === 0) break;
        const ost = S.get(id(o));
        const amt = Math.min(arrearsLeft, sum(ost.lines, pendingOf));
        if (amt === 0) continue;
        const r = fp.allocateInOrder(ost.lines, amt);
        ost.lines = r.lines;
        for (const p of r.placed) allocations.push(toAlloc(o, p, true));
        ost.via += amt;
        ost.settledBy = ch;
        const srcKey = underSource.get(id(o));
        st.allocSettled.set(srcKey, (st.allocSettled.get(srcKey) || 0) + amt);
        (ev.arrearsTo || (ev.arrearsTo = new Map())).set(id(o), ((ev.arrearsTo && ev.arrearsTo.get(id(o))) || 0) + amt);
        arrearsLeft -= amt;
      }
      const placedArrears = toArrears - arrearsLeft;
      arrearsRoom -= placedArrears;
      left -= placedArrears;
      const r = fp.allocateInOrder(st.lines, left);
      st.lines = r.lines;
      for (const p of r.placed) allocations.push(toAlloc(ch, p, false));
      ev.allocations = allocations;
      ev.overpayment = r.leftover;
      if (r.leftover > 0) st.overpayments.push({ amount: r.leftover, at: ev.at, ev });
    }
    st.events = events;
    st.arrearsRoomLeft = arrearsRoom;
    assignOverpaymentLedgers(st);
  }

  // Real overpayments fill this challan's existing ledgers in creation order; any excess gets a new ledger
  function assignOverpaymentLedgers(st) {
    const ch = st.ch;
    const existing = (ledgersBySource.get(id(ch)) || []).slice().sort((a, b) => time(a.createdAt) - time(b.createdAt)).map(l => L.get(id(l)));
    for (const lst of existing) { lst.real = 0; lst.remaining = 0; }
    let i = 0;
    for (const op of st.overpayments) {
      let left = op.amount;
      while (left > 0) {
        const lst = existing[i];
        if (!lst) {
          const created = {
            doc: {
              _id: new ObjectId(), studentId: ch.studentId, sourceChallanId: ch._id, sourceChallanNo: ch.challanNo,
              amount: 0, remainingAmount: 0, status: 'AVAILABLE', allocations: [],
              notes: `Overpayment on Challan #${ch.challanNo} (rebuilt from the payment records)`,
              createdAt: op.at, updatedAt: op.at, __v: 0,
            },
            real: 0, remaining: 0, draws: [], isNew: true,
          };
          newLedgers.push(created);
          existing.push(created);
        }
        const target = existing[i];
        const room = target.isNew ? left : Math.max(0, n(target.doc.amount) - target.real);
        const take = Math.min(left, room);
        if (take === 0) { i += 1; continue; }
        target.real += take;
        target.remaining += take;
        if (!op.ev.overpaymentLedger) op.ev.overpaymentLedger = target;
        left -= take;
        if (!target.isNew && target.real === n(target.doc.amount)) i += 1;
      }
    }
  }

  function toAlloc(challan, { line, amount }, isArrears) {
    return {
      challanId: challan._id, challanNo: challan.challanNo || '', lineId: line._id, lineKey: line.lineKey,
      kind: line.kind, headId: line.headId ? new ObjectId(String(line.headId)) : null, name: line.name, isArrears, amount,
    };
  }

  // Per student: closed challans first (oldest first), then add corrections to the open challan, then open ones
  const byStudent = new Map();
  for (const c of data.challans) {
    if (upper(c.status) === 'VOID') continue;
    (byStudent.get(id(c.studentId)) || byStudent.set(id(c.studentId), []).get(id(c.studentId))).push(c);
  }
  const order = (a, b) => n(a.installmentNumber) - n(b.installmentNumber) || time(a.createdAt) - time(b.createdAt);
  const correctionHeads = new Map(); // open challanId -> { amount, from: [challanNo] }
  for (const [studentId, list] of byStudent) {
    const closed = list.filter(c => !OPEN.has(upper(c.status))).sort(order);
    const open = list.filter(c => OPEN.has(upper(c.status))).sort(order);
    for (const c of closed) process(c);
    const corr = correctionsByStudent.get(studentId) || [];
    const debt = sum(corr, x => x.amount);
    if (debt > 0) {
      const target = open[open.length - 1];
      if (!target) throw new MigrationError(`Student ${studentId} owes ${debt} advance credit correction but has no open challan to carry it.`);
      const from = corr.map(x => x.challan.challanNo);
      correctionHeads.set(id(target), { amount: debt, from });
      // the open challan is billed the correction as a custom item
      const head = { headId: null, name: `${CORRECTION_HEAD} (from #${from.join(', #')})`, category: 'other', amount: debt, isCustom: true, appliedAt: now, _id: new ObjectId() };
      target.challanHeads = [...(target.challanHeads || []), head];
      target.headsAmount = n(target.headsAmount) + debt;
      target.__correctionHead = head;
      for (const x of corr) {
        x.ledger.doc.sourceChallanId = target._id;
        x.ledger.doc.sourceChallanNo = target.challanNo;
        x.ledger.doc.notes = `Credit correction: advance credit used on Challan #${x.challan.challanNo} that no payment created; billed on Challan #${target.challanNo}`;
      }
    }
    for (const c of open) process(c);
  }

  return { S, L, newLedgers, issues, correctionHeads, byId, carried, prio, userName, receiptsOf };
}

// ---------------------------------------------------------------------------------------------
// Turning the replay into writes
// ---------------------------------------------------------------------------------------------
function planWrites(data, replay, { now, runId }) {
  const { S, L, newLedgers, correctionHeads, userName, receiptsOf } = replay;
  const updates = []; // { coll, _id, set, unset? }
  const inserts = []; // { coll, doc }
  const report = { challansChanged: [], receipts: { updated: 0, voided: [], created: [] }, ledgers: [], students: [], corrections: [], openAdvanceReduced: [] };
  const setIfChanged = (coll, doc, fields) => {
    const set = {};
    for (const [k, v] of Object.entries(fields)) {
      if (JSON.stringify(doc[k] ?? null) !== JSON.stringify(v ?? null)) set[k] = v;
    }
    if (Object.keys(set).length > 0) updates.push({ coll, _id: doc._id, set });
    return set;
  };

  // --- Lines + challan fields
  const challanFinal = new Map();
  for (const st of S.values()) {
    const ch = st.ch;
    for (const l of st.lines) {
      inserts.push({
        coll: 'feechallanlines',
        doc: {
          _id: l._id, challanId: ch._id, studentId: ch.studentId, sessionId: ch.sessionId || null, month: ch.month || '',
          installmentNumber: ch.installmentNumber, lineKey: l.lineKey, kind: l.kind, headId: l.headId ? new ObjectId(String(l.headId)) : null,
          name: l.name, sequence: l.sequence, priority: l.priority ?? null, billed: l.billed, discount: l.discount || 0, paid: l.paid || 0,
          pending: pendingOf(l), status: pendingOf(l) === 0 ? 'PAID' : (l.paid > 0 ? 'PARTIAL' : 'PENDING'),
          createdAt: ch.createdAt, updatedAt: ch.updatedAt, __v: 0,
        },
      });
    }
    const pending = sum(st.lines, pendingOf);
    const anyMoney = st.lines.some(l => l.paid > 0) || n(ch.paidAmount) > 0 || st.via > 0;
    const prevStatus = upper(ch.status);
    let status;
    if (st.carried) status = pending === 0 ? 'SETTLED' : 'SUPERSEDED';
    else if (pending === 0 && st.arrearsRoomLeft === 0) status = 'PAID';
    else if (anyMoney) status = 'PARTIAL';
    else status = OPEN.has(prevStatus) ? prevStatus : 'PENDING';
    if (!st.carried && !OPEN.has(prevStatus) && status !== 'PAID') {
      throw new MigrationError(`Challan ${ch.challanNo} was ${prevStatus} but its payments leave ${pending + st.arrearsRoomLeft} unpaid after the rebuild.`);
    }
    if (OPEN.has(prevStatus) && status === 'PARTIAL' && prevStatus === 'OVERDUE' && n(ch.paidAmount) === 0 && !st.lines.some(l => l.paid > 0)) status = 'OVERDUE';
    const line = (k) => st.lines.find(l => l.kind === k);
    const base = line('TUITION')?.billed || 0;
    const discount = line('TUITION')?.discount || 0;
    const late = line('LATE_FEE')?.billed || 0;
    const heads = sum(st.lines.filter(l => HEAD_KINDS.has(l.kind)), l => l.billed);
    const advanceApplied = st.advanceReal + st.advanceCorrection;
    const grossAmount = base + heads + n(ch.arrearsAmount) + late;
    const netPayable = Math.max(0, grossAmount - discount - advanceApplied);
    const advanceAllocations = [];
    for (const ev of st.events.filter(e => e.type === 'ADV')) {
      for (const s of ev.sources) {
        advanceAllocations.push({
          sourceChallanId: s.st.doc.sourceChallanId || null, sourceChallanNo: s.st.doc.sourceChallanNo || '',
          sourceMonth: s.st.isCorrection ? CORRECTION_HEAD : (replay.byId.get(id(s.st.doc.sourceChallanId))?.month || ''),
          amountApplied: s.amount, appliedAt: s.at, _id: new ObjectId(),
        });
      }
    }
    const keepOld = (old, next) => {
      // keep the original allocation sub-documents when the numbers did not change
      const sig = (a) => (a || []).map(x => `${id(x.sourceChallanId)}:${n(x.amountApplied)}`).join('|');
      return sig(old) === sig(next) ? old : next;
    };
    const fields = {
      status,
      settledViaArrearsAmount: st.via,
      advanceApplied,
      advanceAllocations: keepOld(ch.advanceAllocations, advanceAllocations),
      grossAmount,
      netPayable,
      totalAmount: netPayable,
      excessCreditGenerated: sum(st.overpayments, o => o.amount),
      paymentFlowVersion: 2,
      arrearAllocations: (ch.arrearAllocations || []).map(a => ({ ...a, amountSettled: st.allocSettled.get(id(a.sourceChallanId)) || 0 })),
    };
    if (st.settledBy) { fields.settledByChallanId = st.settledBy._id; fields.settledByChallanNo = st.settledBy.challanNo; }
    if (ch.__correctionHead) { fields.challanHeads = ch.challanHeads; fields.headsAmount = n(ch.headsAmount); }
    const original = data.challans.find(c => id(c) === id(ch));
    const set = setIfChanged('feechallans', original.__original || original, fields);
    challanFinal.set(id(ch), { ...ch, ...fields });
    const visible = Object.keys(set).filter(k => !['paymentFlowVersion', 'arrearAllocations', 'advanceAllocations'].includes(k));
    if (visible.length > 0) {
      report.challansChanged.push({
        challanNo: ch.challanNo, student: id(ch.studentId),
        changes: Object.fromEntries(visible.map(k => [k, { from: (original.__original || original)[k] ?? null, to: k === 'challanHeads' ? '(+ correction item)' : set[k] }])),
      });
    }
    if (st.isOpen && st.phantomUnapplied > 0) {
      report.openAdvanceReduced.push({ challanNo: ch.challanNo, student: id(ch.studentId), advanceRemoved: st.phantomUnapplied });
    }
  }

  // --- Ledgers
  const ledgerUpdate = (lst) => {
    if (lst.real === null) throw new MigrationError(`Ledger ${id(lst.doc)}: its source challan ${lst.doc.sourceChallanNo} was not replayed.`);
    const draws = lst.draws.slice().sort((a, b) => time(a.at) - time(b.at));
    const oldAllocs = lst.doc.allocations || [];
    const allocations = draws.map((d) => {
      const old = d.allocId && oldAllocs.find(a => id(a._id) === id(d.allocId));
      return {
        targetChallanId: d.targetChallan._id, targetChallanNo: d.targetChallan.challanNo, amountApplied: d.amount,
        appliedAt: d.at, _id: old ? old._id : new ObjectId(),
      };
    });
    const amount = lst.real;
    const remaining = amount - sum(draws, d => d.amount);
    if (remaining < 0) throw new MigrationError(`Ledger ${id(lst.doc)} would be overdrawn (${remaining}).`);
    const status = amount === 0 ? 'VOID' : (remaining > 0 ? 'AVAILABLE' : 'EXHAUSTED');
    return { amount, remainingAmount: remaining, allocations, status };
  };
  for (const lst of L.values()) {
    const f = ledgerUpdate(lst);
    const sig = (a) => (a || []).map(x => `${id(x.targetChallanId)}:${n(x.amountApplied)}`).join('|');
    const fields = { ...f };
    if (sig(lst.doc.allocations) === sig(f.allocations)) fields.allocations = lst.doc.allocations;
    if (f.status === 'VOID' && !String(lst.doc.notes || '').includes('[rebuilt]')) fields.notes = `${lst.doc.notes || ''} [rebuilt] no real overpayment behind this credit`.trim();
    const set = setIfChanged('studentcreditledgers', lst.doc, fields);
    if (Object.keys(set).length > 0) {
      report.ledgers.push({ ledger: id(lst.doc), source: lst.doc.sourceChallanNo, student: id(lst.doc.studentId), amount: [n(lst.doc.amount), f.amount], remaining: [n(lst.doc.remainingAmount), f.remainingAmount], status: [lst.doc.status, f.status] });
    }
  }
  for (const lst of newLedgers) {
    const f = ledgerUpdate(lst);
    if (lst.isCorrection) { f.status = 'EXHAUSTED'; }
    if (f.amount === 0) continue;
    inserts.push({ coll: 'studentcreditledgers', doc: { ...lst.doc, ...f } });
    report.ledgers.push({ ledger: id(lst.doc), source: lst.doc.sourceChallanNo, student: id(lst.doc.studentId), amount: [0, f.amount], remaining: [0, f.remainingAmount], status: [null, f.status], new: true, correction: Boolean(lst.isCorrection) });
  }
  for (const [cid, c] of correctionHeads) {
    const ch = replay.byId.get(cid);
    report.corrections.push({ challanNo: ch.challanNo, student: id(ch.studentId), amount: c.amount, from: c.from });
  }

  // --- Payments (numbered in the order the money arrived) + receipts
  const payments = [];
  for (const st of S.values()) {
    for (const ev of st.events) {
      if (ev.type === 'ADV' && sum(ev.sources, s => s.amount) === 0) continue;
      payments.push({ st, ev });
    }
  }
  payments.sort((a, b) => time(a.ev.at) - time(b.ev.at) || id(a.st.ch).localeCompare(id(b.st.ch)));
  const feeTxByNo = new Map();
  for (const t of data.feeTx) if (t.transactionType === 'FEE' && !t.isReversal) (feeTxByNo.get(t.challanNumber) || feeTxByNo.set(t.challanNumber, []).get(t.challanNumber)).push(t);
  const usedTx = new Set();
  const usedArrearsReceipts = new Set();
  const usedAdvReceipts = new Set();
  let receiptSeq = 0;
  const newReceiptNo = (prefix, no) => `${prefix}-${no}-M${String(++receiptSeq).padStart(4, '0')}`;
  const voidReceipt = (r, why) => {
    updates.push({ coll: 'feepaymentreceipts', _id: r._id, set: { status: 'VOID', voidedAt: now, voidReason: `${why} (data rebuild ${runId})` } });
    report.receipts.voided.push({ receiptNo: r.receiptNo, type: r.receiptType, why });
  };
  const breakdownOf = (allocs) => ({
    allocatedToArrears: sum(allocs.filter(a => a.isArrears), a => a.amount),
    allocatedToTuition: sum(allocs.filter(a => !a.isArrears && a.kind === 'TUITION'), a => a.amount),
    allocatedToLateFee: sum(allocs.filter(a => !a.isArrears && a.kind === 'LATE_FEE'), a => a.amount),
    allocatedToHeads: sum(allocs.filter(a => !a.isArrears && HEAD_KINDS.has(a.kind)), a => a.amount),
  });

  payments.forEach(({ st, ev }, i) => {
    const ch = st.ch;
    const paymentNo = `PAY-${pad(i + 1)}`;
    const paymentId = new ObjectId();
    const at = new Date(ev.at);
    let legacyReceiptId = null;
    let walletTransactionId = null;
    const allocs = ev.allocations || [];
    const bd = breakdownOf(allocs);
    const arrearsReceiptIds = [];

    if (ev.type === 'CASH') {
      const r = ev.receipt;
      legacyReceiptId = r._id;
      const candidates = (feeTxByNo.get(ch.challanNo) || []).filter(t => !usedTx.has(id(t)) && n(t.amount) === ev.amount)
        .sort((a, b) => Math.abs(time(a.createdAt) - time(r.createdAt)) - Math.abs(time(b.createdAt) - time(r.createdAt)));
      if (candidates[0]) { usedTx.add(id(candidates[0])); walletTransactionId = candidates[0]._id; }
      const set = setIfChanged('feepaymentreceipts', r, { ...bd, excessCredited: ev.overpayment, advanceCreditUsed: 0 });
      if (Object.keys(set).length > 0) report.receipts.updated += 1;
    } else {
      const advUsed = sum(ev.sources, s => s.amount);
      const existing = (receiptsOf.get(id(ch)) || [])
        .filter(r => r.receiptType === 'ADVANCE_SETTLEMENT' && upper(r.status) !== 'VOID' && !usedAdvReceipts.has(id(r)))
        .sort((a, b) => Math.abs(time(a.createdAt) - time(ev.at)) - Math.abs(time(b.createdAt) - time(ev.at)))[0];
      const fields = { ...bd, amountPaid: 0, advanceCreditUsed: advUsed, excessCredited: ev.overpayment };
      if (existing) {
        usedAdvReceipts.add(id(existing));
        legacyReceiptId = existing._id;
        const set = setIfChanged('feepaymentreceipts', existing, fields);
        if (Object.keys(set).length > 0) report.receipts.updated += 1;
      } else {
        const doc = {
          _id: new ObjectId(), receiptNo: newReceiptNo('REC-ADV', ch.challanNo), challanType: 'FeeChallan', challanId: ch._id, studentId: ch.studentId,
          paymentMode: 'Advance Credit', paidDate: at, recordedBy: null, receiptType: 'ADVANCE_SETTLEMENT', sourceChallanNo: '',
          settledViaArrearsAmount: 0, remarks: `${paymentNo} - advance credit applied (rebuilt)`, status: 'POSTED', voidedAt: null, voidReason: '',
          ...fields, createdAt: at, updatedAt: at, __v: 0,
        };
        inserts.push({ coll: 'feepaymentreceipts', doc });
        legacyReceiptId = doc._id;
        report.receipts.created.push({ receiptNo: doc.receiptNo, type: doc.receiptType, amount: advUsed });
      }
    }

    // Arrears settlement receipts of this payment: match the old ones written at the same moment
    for (const [olderId, amount] of ev.arrearsTo || []) {
      const older = replay.byId.get(olderId);
      // Old receipts of the same payment were written at the same moment; imported ones only carry a date,
      // so fall back to the closest unused receipt from the same paying challan.
      const candidates = (receiptsOf.get(olderId) || [])
        .filter(r => r.receiptType === 'ARREARS_SETTLEMENT' && upper(r.status) !== 'VOID' && !usedArrearsReceipts.has(id(r)) &&
          (id(r.sourceChallanId) === id(ch) || r.sourceChallanNo === ch.challanNo))
        .sort((a, b) => Math.abs(time(a.createdAt) - time(ev.at)) - Math.abs(time(b.createdAt) - time(ev.at)));
      const laterPaymentOfSamePayer = (st.events || []).some(e => e !== ev && e.arrearsTo?.has(olderId) && time(e.at) > time(ev.at));
      const match = candidates.find(r => Math.abs(time(r.createdAt) - time(ev.at)) <= ARREARS_RECEIPT_WINDOW_MS) ||
        (laterPaymentOfSamePayer ? candidates.find(r => time(r.createdAt) <= time(ev.at) + ARREARS_RECEIPT_WINDOW_MS) : candidates[0]);
      if (match) {
        usedArrearsReceipts.add(id(match));
        const set = setIfChanged('feepaymentreceipts', match, { settledViaArrearsAmount: amount });
        if (Object.keys(set).length > 0) report.receipts.updated += 1;
        arrearsReceiptIds.push(match._id);
      } else {
        const doc = {
          _id: new ObjectId(), receiptNo: newReceiptNo('REC-ARR', older.challanNo), challanType: 'FeeChallan', challanId: older._id, studentId: older.studentId,
          amountPaid: 0, paymentMode: 'Arrears Transfer', paidDate: ev.receipt?.paidDate || at, recordedBy: ev.receipt?.recordedBy || null,
          allocatedToArrears: 0, allocatedToLateFee: 0, allocatedToHeads: 0, allocatedToTuition: 0, excessCredited: 0, advanceCreditUsed: 0,
          receiptType: 'ARREARS_SETTLEMENT', sourceChallanNo: ch.challanNo, sourceChallanId: ch._id, settledViaArrearsAmount: amount,
          remarks: `Settled via arrears on Challan #${ch.challanNo} (${paymentNo}, rebuilt)`, status: 'POSTED', voidedAt: null, voidReason: '',
          createdAt: at, updatedAt: at, __v: 0,
        };
        inserts.push({ coll: 'feepaymentreceipts', doc });
        arrearsReceiptIds.push(doc._id);
        report.receipts.created.push({ receiptNo: doc.receiptNo, type: doc.receiptType, amount });
      }
    }

    const r = ev.receipt;
    const advanceSources = ev.type === 'ADV' ? ev.sources.map(s => ({ ledgerId: s.st.doc._id, amount: s.amount })) : [];
    // merge duplicates of one ledger
    const merged = [];
    for (const s of advanceSources) {
      const m = merged.find(x => id(x.ledgerId) === id(s.ledgerId));
      if (m) m.amount += s.amount; else merged.push({ ...s });
    }
    inserts.push({
      coll: 'feepayments',
      doc: {
        _id: paymentId, paymentNo, requestKey: ev.type === 'CASH' ? `LEGACY-RECEIPT-${id(r)}` : `LEGACY-ADV-${id(ch)}-${time(ev.at)}`,
        flowVersion: 2, source: ev.type === 'CASH' ? 'PAYMENT' : 'GENERATION_ADVANCE', migratedFromLegacy: true,
        challanId: ch._id, challanNo: ch.challanNo, studentId: ch.studentId, sessionId: ch.sessionId || null,
        cashAmount: ev.type === 'CASH' ? ev.amount : 0, advanceUsed: sum(merged, s => s.amount), advanceSources: merged,
        discount: { amount: 0, reason: '', approvedBy: null, approvedByName: '' },
        lateFeeAsOfPayment: st.lines.find(l => l.kind === 'LATE_FEE')?.billed || 0,
        overpayment: ev.overpayment || 0, overpaymentLedgerId: ev.overpaymentLedger ? ev.overpaymentLedger.doc._id : null,
        allocations: allocs,
        paidDate: ev.type === 'CASH' ? (r.paidDate || r.createdAt) : at,
        paymentMode: ev.type === 'CASH' ? (r.paymentMode || 'Cash') : 'Advance Credit',
        walletId: ev.type === 'CASH' ? (r.walletId || null) : null, walletTransactionId, legacyReceiptId, arrearsReceiptIds,
        remarks: ev.type === 'CASH' ? (r.remarks || '') : 'Advance credit applied when the challan was generated',
        recordedBy: ev.type === 'CASH' ? (r.recordedBy || null) : null,
        recordedByName: ev.type === 'CASH' ? (userName.get(id(r.recordedBy)) || ch.receivedByName || '') : 'System',
        status: 'POSTED',
        reversal: { reversedAt: null, reversedBy: null, reversedByName: '', reason: '', walletTransactionId: null },
        createdAt: at, updatedAt: at, __v: 0,
      },
    });
  });

  // Old receipts no payment matched: duplicates / wrong ones -> VOID (dates kept)
  for (const rs of receiptsOf.values()) {
    for (const r of rs) {
      if (upper(r.status) === 'VOID') continue;
      if (r.receiptType === 'ARREARS_SETTLEMENT' && !usedArrearsReceipts.has(id(r))) voidReceipt(r, 'Arrears settlement not backed by a payment (duplicate or superseded record)');
      if (r.receiptType === 'ADVANCE_SETTLEMENT' && !usedAdvReceipts.has(id(r))) voidReceipt(r, 'Advance use not backed by real advance credit');
    }
  }

  // --- Students: advance balance + instalment projection
  const credit = new Map();
  for (const lst of [...L.values(), ...newLedgers]) {
    if (lst.isCorrection) continue;
    const f = ledgerUpdate(lst);
    if (f.status === 'AVAILABLE') credit.set(id(lst.doc.studentId), (credit.get(id(lst.doc.studentId)) || 0) + f.remainingAmount);
  }
  const finalByStudent = new Map();
  for (const c of challanFinal.values()) (finalByStudent.get(id(c.studentId)) || finalByStudent.set(id(c.studentId), []).get(id(c.studentId))).push(c);
  for (const s of data.students) {
    const set = {};
    const adv = credit.get(id(s)) || 0;
    if (n(s.advanceBalance) !== adv) set.advanceBalance = adv;
    const installments = (s.installments || []).map((inst) => {
      const c = (finalByStudent.get(id(s)) || []).find(x => (x.installmentId && id(x.installmentId) === id(inst._id)) || (!x.installmentId && x.installmentNumber === inst.installmentNumber));
      if (!c) return inst;
      const st = S.get(id(c));
      const pending = st ? sum(st.lines, pendingOf) : 0;
      const next = { ...inst, status: c.status, pendingAmount: CARRIED.has(c.status) ? pending : Math.max(0, c.netPayable - n(c.paidAmount)) };
      return next;
    });
    if (JSON.stringify(installments) !== JSON.stringify(s.installments || [])) set.installments = installments;
    if (Object.keys(set).length > 0) {
      updates.push({ coll: 'students', _id: s._id, set });
      if (set.advanceBalance !== undefined) report.students.push({ student: id(s), roll: s.rollNumber, name: `${s.fName || ''} ${s.lName || ''}`.trim(), advanceBalance: [n(s.advanceBalance), adv] });
    }
  }

  return { updates, inserts, report, paymentCount: payments.length, challanFinal, credit };
}

// ---------------------------------------------------------------------------------------------
// Extra challans
// ---------------------------------------------------------------------------------------------
function planExtra(data, replay) {
  const inserts = [];
  const updates = [];
  const report = [];
  const receipts = data.receipts.filter(r => r.challanType === 'ExtraChallan');
  let seq = 0;
  const sorted = data.extras.slice().sort((a, b) => time(a.createdAt) - time(b.createdAt));
  const events = [];
  for (const ec of sorted) {
    if (upper(ec.status) === 'VOID') continue;
    if (n(ec.arrearsAmount) > 0 || (ec.arrearAllocations || []).length > 0) throw new MigrationError(`Extra challan ${ec.challanNo} carries arrears; not handled by this migration.`);
    let lines = ep.buildExtraLines(ec, { headPriorityById: replay.prio }).map(l => ({ ...l, _id: new ObjectId() }));
    const rs = receipts.filter(r => id(r.challanId) === id(ec) && upper(r.status) !== 'VOID' && (r.receiptType || 'DIRECT') === 'DIRECT')
      .sort((a, b) => time(a.createdAt) - time(b.createdAt));
    if (sum(rs, r => n(r.amountPaid)) !== n(ec.paidAmount)) throw new MigrationError(`Extra challan ${ec.challanNo}: receipts do not add up to its paid amount.`);
    for (const r of rs) {
      const res = fp.allocateInOrder(lines, n(r.amountPaid));
      if (res.leftover > 0) throw new MigrationError(`Extra challan ${ec.challanNo} was overpaid by ${res.leftover}; not handled by this migration.`);
      lines = res.lines;
      events.push({ ec, r, placed: res.placed });
    }
    for (const l of lines) {
      inserts.push({
        coll: 'extrachallanlines',
        doc: {
          _id: l._id, challanId: ec._id, studentId: ec.studentId, lineKey: l.lineKey, kind: l.kind, headId: l.headId ? new ObjectId(String(l.headId)) : null,
          name: l.name, sequence: l.sequence, priority: l.priority ?? null, billed: l.billed, discount: l.discount || 0, paid: l.paid || 0,
          pending: pendingOf(l), status: pendingOf(l) === 0 ? 'PAID' : (l.paid > 0 ? 'PARTIAL' : 'PENDING'),
          createdAt: ec.createdAt, updatedAt: ec.updatedAt, __v: 0,
        },
      });
    }
    const pending = sum(lines, pendingOf);
    const status = pending === 0 ? 'PAID' : (lines.some(l => l.paid > 0) ? 'PARTIAL' : upper(ec.status));
    if (status !== upper(ec.status)) updates.push({ coll: 'extrachallans', _id: ec._id, set: { status } });
    report.push({ challanNo: ec.challanNo, status, items: lines.map(l => `${l.name}: ${l.paid}/${l.billed - l.discount}`) });
  }
  events.sort((a, b) => time(a.r.createdAt) - time(b.r.createdAt));
  for (const { ec, r, placed } of events) {
    const allocations = placed.map(p => ({
      challanId: ec._id, challanNo: ec.challanNo, lineId: p.line._id, lineKey: p.line.lineKey, kind: p.line.kind,
      headId: p.line.headId ? new ObjectId(String(p.line.headId)) : null, name: p.line.name, isArrears: false, amount: p.amount,
    }));
    const tx = data.feeTx.find(t => t.challanNumber === ec.challanNo && n(t.amount) === n(r.amountPaid) && !t.isReversal);
    inserts.push({
      coll: 'extrafeepayments',
      doc: {
        _id: new ObjectId(), paymentNo: `EXP-${pad(++seq)}`, requestKey: `LEGACY-RECEIPT-${id(r)}`, migratedFromLegacy: true,
        challanId: ec._id, challanNo: ec.challanNo, studentId: ec.studentId, cashAmount: n(r.amountPaid),
        lateFeeAsOfPayment: n(ec.lateFeeFine), allocations, paidDate: r.paidDate || r.createdAt, paymentMode: r.paymentMode || 'Cash',
        walletId: r.walletId || null, walletTransactionId: tx ? tx._id : null, legacyReceiptId: r._id, arrearsReceiptIds: [],
        remarks: r.remarks || '', recordedBy: r.recordedBy || null, recordedByName: replay.userName.get(id(r.recordedBy)) || ec.receivedByName || '',
        status: 'POSTED', reversal: { reversedAt: null, reversedBy: null, reversedByName: '', reason: '', walletTransactionId: null },
        createdAt: r.createdAt, updatedAt: r.createdAt, __v: 0,
      },
    });
    const late = sum(placed.filter(p => p.line.kind === 'LATE_FEE'), p => p.amount);
    const set = {};
    if (n(r.allocatedToLateFee) !== late) set.allocatedToLateFee = late;
    if (n(r.allocatedToHeads) !== n(r.amountPaid) - late) set.allocatedToHeads = n(r.amountPaid) - late;
    if (Object.keys(set).length > 0) updates.push({ coll: 'feepaymentreceipts', _id: r._id, set });
  }
  return { inserts, updates, report, paymentCount: seq };
}

// ---------------------------------------------------------------------------------------------
// Wallet entries left behind by deleted challans
// ---------------------------------------------------------------------------------------------
function findWalletLeftovers(data) {
  const challanNos = new Set([...data.challans, ...data.extras].map(c => c.challanNo));
  const studentByRoll = new Map(data.students.map(s => [s.rollNumber, s]));
  const noOfStudent = new Map();
  for (const c of data.challans) (noOfStudent.get(id(c.studentId)) || noOfStudent.set(id(c.studentId), new Set()).get(id(c.studentId))).add(c.challanNo);
  const fee = data.feeTx.filter(t => t.transactionType === 'FEE');
  const orphans = fee.filter(t => !t.isReversal && t.challanNumber && !challanNos.has(t.challanNumber));
  const reversals = fee.filter(t => t.isReversal && !challanNos.has(t.challanNumber));
  const usedRev = new Set();
  const clear = [];
  const unclear = [];
  const usedMatch = new Set();
  for (const t of orphans.sort((a, b) => time(a.createdAt) - time(b.createdAt))) {
    const rev = reversals.find(r => !usedRev.has(id(r)) && r.challanNumber === t.challanNumber && n(r.amount) === -n(t.amount));
    if (rev) { usedRev.add(id(rev)); continue; }
    const s = studentByRoll.get(t.rollNumber);
    const ownNos = s ? noOfStudent.get(id(s)) || new Set() : new Set();
    const match = fee.find(x => !x.isReversal && !usedMatch.has(id(x)) && ownNos.has(x.challanNumber) && n(x.amount) === n(t.amount) && x.date === t.date);
    const wallet = data.wallets.find(w => id(w) === id(t.destinationWallet));
    const row = { txId: id(t), deletedChallanNo: t.challanNumber, roll: t.rollNumber, student: t.studentName, amount: n(t.amount), date: t.date, wallet: wallet?.name || '' };
    if (match) {
      usedMatch.add(id(match));
      clear.push({ ...row, enteredAgainOn: match.challanNumber, enteredAgainWallet: data.wallets.find(w => id(w) === id(match.destinationWallet))?.name || '', enteredAgainTxId: id(match) });
    } else unclear.push(row);
  }
  // Wallet balance vs its transactions
  const all = data.allTx || [];
  const balances = data.wallets.map((w) => {
    let fromTx = n(w.openingDebit) - n(w.openingCredit);
    for (const t of all) {
      if (id(t.destinationWallet) === id(w)) fromTx += n(t.amount);
      if (id(t.sourceWallet) === id(w)) fromTx -= n(t.amount);
    }
    return { wallet: w.name, balance: n(w.currentBalance), fromTransactions: fromTx, difference: n(w.currentBalance) - fromTx };
  });
  return { clear, unclear, balances };
}

function planWalletReversals(data, leftovers, approveArg, { now, runId }) {
  if (!approveArg) return { inserts: [], incs: [], posted: [] };
  const wanted = approveArg === 'clear' ? new Set(leftovers.clear.map(r => r.txId)) : new Set(approveArg.split(',').map(s => s.trim()).filter(Boolean));
  const known = new Map([...leftovers.clear, ...leftovers.unclear].map(r => [r.txId, r]));
  const inserts = [];
  const incs = [];
  const posted = [];
  const pkt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  for (const txId of wanted) {
    const row = known.get(txId);
    if (!row) throw new MigrationError(`--approve-wallet: ${txId} is not a wallet entry of a deleted challan.`);
    const t = data.feeTx.find(x => id(x) === txId);
    inserts.push({
      coll: 'wallettransactions',
      doc: {
        _id: new ObjectId(), transactionType: 'FEE_REVERSAL', category: 'FEE_REVERSAL', isReversal: true, sourceWallet: null,
        destinationWallet: t.destinationWallet, amount: -n(t.amount), date: pkt, month: t.month || '',
        referenceNo: `DUP-${txId}`, challanId: t.challanId || null, challanNumber: t.challanNumber, studentName: t.studentName || '', rollNumber: t.rollNumber || '',
        paymentMode: 'Reversal', sourceCategory: 'FEE_REVERSAL', sourceModule: 'Fee Challan',
        description: `Duplicate entry reversal: PKR ${n(t.amount)} of ${t.date} on deleted Challan #${t.challanNumber}` +
          (row.enteredAgainOn ? ` was entered again on Challan #${row.enteredAgainOn}` : '') + ` (approved, data rebuild ${runId})`,
        performedBy: null, performedByName: 'Data rebuild', staffDetails: [], payrollIds: [], staffCount: 0, payrollMonth: '',
        balanceAfterSource: null, balanceAfterDestination: null, createdAt: now, updatedAt: now, __v: 0,
      },
    });
    incs.push({ walletId: t.destinationWallet, amount: -n(t.amount) });
    posted.push(row);
  }
  return { inserts, incs, posted };
}

// ---------------------------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------------------------
function moneyChecks(data, replay, writes) {
  const problems = [];
  const { S, L, newLedgers } = replay;
  const byStudent = new Map();
  const acc = (sid) => byStudent.get(sid) || byStudent.set(sid, { cash: 0, linesPaid: 0, correction: 0, credit: 0 }).get(sid);
  for (const st of S.values()) {
    const a = acc(id(st.ch.studentId));
    a.cash += n(st.ch.paidAmount);
    a.linesPaid += sum(st.lines, l => l.paid);
  }
  for (const lst of newLedgers.filter(x => x.isCorrection)) acc(id(lst.doc.studentId)).correction += lst.real;
  for (const lst of [...L.values(), ...newLedgers.filter(x => !x.isCorrection)]) acc(id(lst.doc.studentId)).credit += lst.remaining;
  for (const [sid, a] of byStudent) {
    if (a.cash !== a.linesPaid - a.correction + a.credit) {
      problems.push(`Student ${sid}: cash ${a.cash} != items paid ${a.linesPaid} - corrections ${a.correction} + remaining credit ${a.credit}`);
    }
  }
  const totals = [...byStudent.values()].reduce((t, a) => ({ cash: t.cash + a.cash, linesPaid: t.linesPaid + a.linesPaid, correction: t.correction + a.correction, credit: t.credit + a.credit }), { cash: 0, linesPaid: 0, correction: 0, credit: 0 });

  // Every closed, not carried challan fully paid; carried ones only owe what newer challans carry
  for (const st of S.values()) {
    const s = upper(st.ch.status);
    if (!OPEN.has(s) && !st.carried && sum(st.lines, pendingOf) > 0) problems.push(`Challan ${st.ch.challanNo} (${s}) still owes ${sum(st.lines, pendingOf)}`);
  }
  // Outstanding: open challans' own + carried items
  let outstandingAfter = 0;
  let outstandingBefore = 0;
  for (const st of S.values()) {
    if (!OPEN.has(upper(st.ch.status))) continue;
    outstandingBefore += Math.max(0, n(st.ch.__original?.totalAmount ?? st.ch.totalAmount) - n(st.ch.paidAmount));
    outstandingAfter += sum(st.lines, pendingOf) + sum(fp.buildArrearsChain(st.ch, replay.byId), o => sum(S.get(id(o)).lines, pendingOf));
  }
  const creditBefore = sum(data.students, s => n(s.advanceBalance));
  const creditAfter = sum([...writes.credit.values()]);
  const corrections = totals.correction;
  const openReduced = sum(writes.report.openAdvanceReduced, x => x.advanceRemoved);
  // Wallet FEE money per challan unchanged
  return { problems, totals, outstandingBefore, outstandingAfter, creditBefore, creditAfter, corrections, openReduced };
}

async function verifyInsideTransaction(db, session, data, models) {
  const problems = [];
  // 1. createdAt / updatedAt of every existing record unchanged
  const snap = { feechallans: data.challans, feepaymentreceipts: data.receipts, studentcreditledgers: data.ledgers, students: data.students, wallets: data.wallets, extrachallans: data.extras };
  for (const [coll, docs] of Object.entries(snap)) {
    const now = await db.collection(coll).find({ _id: { $in: docs.map(d => d._id) } }, { session, projection: { createdAt: 1, updatedAt: 1 } }).toArray();
    const m = new Map(now.map(d => [id(d), d]));
    for (const d of docs) {
      const x = m.get(id(d));
      if (!x) { problems.push(`${coll} ${id(d)} disappeared`); continue; }
      if (time(x.createdAt) !== time(d.createdAt) || time(x.updatedAt) !== time(d.updatedAt)) problems.push(`${coll} ${id(d)} dates changed`);
    }
  }
  // 2. Wallet FEE money per challan number still equals the challan's paid amount
  const tx = await db.collection('wallettransactions').find({ transactionType: 'FEE' }, { session }).toArray();
  const byNo = new Map();
  for (const t of tx) byNo.set(t.challanNumber, (byNo.get(t.challanNumber) || 0) + n(t.amount));
  const challans = await db.collection('feechallans').find({}, { session }).toArray();
  for (const c of challans) if ((byNo.get(c.challanNo) || 0) !== n(c.paidAmount)) problems.push(`Challan ${c.challanNo}: wallet ${byNo.get(c.challanNo) || 0} != paid ${n(c.paidAmount)}`);
  // 3. Every open challan passes the v2 payment checks (same as payment / generation)
  for (const c of challans.filter(x => OPEN.has(upper(x.status)))) {
    try {
      const { root, rootDocs, olderDocs } = await fp.loadPaymentContext(c._id, session);
      if (rootDocs.some(d => d.isNew) || olderDocs.some(o => o.docs.some(d => d.isNew))) problems.push(`Challan ${c.challanNo}: items missing`);
      const expected = n(root.arrearsAmount) - fp.legacyMoneySplit(root).arrearsPaid;
      const found = sum(olderDocs, o => sum(o.docs, d => pendingOf(d)));
      if (expected !== found) problems.push(`Challan ${c.challanNo}: arrears ${expected} but older challans owe ${found}`);
    } catch (err) {
      problems.push(`Challan ${c.challanNo}: ${err.message}`);
    }
  }
  // 4. Model rules (lines / payments)
  const { FeeChallanLine, FeePayment, ExtraChallanLine, ExtraFeePayment } = models;
  for (const [Model, coll] of [[FeeChallanLine, 'feechallanlines'], [FeePayment, 'feepayments'], [ExtraChallanLine, 'extrachallanlines'], [ExtraFeePayment, 'extrafeepayments']]) {
    const docs = await db.collection(coll).find({}, { session }).toArray();
    for (const d of docs) {
      try { await new Model(d).validate(); } catch (err) { problems.push(`${coll} ${id(d)}: ${err.message}`); }
    }
  }
  // 5. Ledgers consistent and student advance balance = available credit
  const ledgers = await db.collection('studentcreditledgers').find({}, { session }).toArray();
  const avail = new Map();
  for (const l of ledgers) {
    if (n(l.amount) - sum(l.allocations || [], a => n(a.amountApplied)) !== n(l.remainingAmount)) problems.push(`Ledger ${id(l)}: remaining does not match`);
    if (l.status === 'AVAILABLE') avail.set(id(l.studentId), (avail.get(id(l.studentId)) || 0) + n(l.remainingAmount));
  }
  for (const s of await db.collection('students').find({}, { session, projection: { advanceBalance: 1 } }).toArray()) {
    if ((avail.get(id(s)) || 0) !== n(s.advanceBalance)) problems.push(`Student ${id(s)}: advance ${n(s.advanceBalance)} != credit ${avail.get(id(s)) || 0}`);
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------
// Run / undo
// ---------------------------------------------------------------------------------------------
function arg(name) {
  const i = process.argv.findIndex(a => a === name || a.startsWith(`${name}=`));
  if (i < 0) return undefined;
  const a = process.argv[i];
  return a.includes('=') ? a.slice(a.indexOf('=') + 1) : process.argv[i + 1];
}

async function run() {
  const apply = process.argv.includes('--apply');
  const undoRun = arg('--undo');
  const uri = arg('--uri') || process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/concordia_erp';
  await mongoose.connect(uri);
  const db = mongoose.connection.db;
  console.log(`Database: ${db.databaseName}`);
  if (!(await fp.supportsTransactions())) throw new MigrationError('The database is not a replica set; this migration needs transactions.');
  if (undoRun) return undo(db, undoRun);

  const previous = await db.collection('datamigrationruns').findOne({ name: RUN_NAME, status: 'APPLIED' });
  if (previous) throw new MigrationError(`Already applied (run ${previous._id} on ${previous.finishedAt?.toISOString()}). Undo it first to run again.`);
  for (const coll of ['feechallanlines', 'feepayments', 'extrachallanlines', 'extrafeepayments']) {
    const count = await db.collection(coll).countDocuments();
    if (count > 0) throw new MigrationError(`${coll} already has ${count} records; this migration expects none (data from before the item-level flow).`);
  }

  const now = new Date();
  const runId = `${now.toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
  const data = await loadAll(db);
  data.allTx = await db.collection('wallettransactions').find().toArray();
  // the replay mutates copies only
  const replayData = { ...data, challans: data.challans.map(c => ({ ...c, __original: c })) };
  const replay = buildReplay(replayData, { now });
  const writes = planWrites(replayData, replay, { now, runId });
  const extra = planExtra(data, replay);
  const leftovers = findWalletLeftovers(data);
  const wallet = planWalletReversals(data, leftovers, arg('--approve-wallet'), { now, runId });
  const checks = moneyChecks(replayData, replay, writes);

  const updates = [...writes.updates, ...extra.updates];
  const inserts = [...writes.inserts, ...extra.inserts, ...wallet.inserts];
  const report = {
    runId, database: db.databaseName, mode: apply ? 'apply' : 'dry-run', at: now,
    summary: {
      feeChallans: replay.S.size, items: writes.inserts.filter(i => i.coll === 'feechallanlines').length, payments: writes.paymentCount,
      extraChallans: extra.report.length, extraPayments: extra.paymentCount,
      challansChanged: writes.report.challansChanged.length, receiptsUpdated: writes.report.receipts.updated,
      receiptsVoided: writes.report.receipts.voided.length, receiptsCreated: writes.report.receipts.created.length,
      cashReceived: checks.totals.cash, itemsPaid: checks.totals.linesPaid,
      outstandingBefore: checks.outstandingBefore, outstandingAfter: checks.outstandingAfter,
      advanceCreditBefore: checks.creditBefore, advanceCreditAfter: checks.creditAfter,
      creditCorrectionsBilled: checks.corrections, advanceRemovedFromOpenChallans: checks.openReduced,
    },
    corrections: writes.report.corrections,
    openAdvanceReduced: writes.report.openAdvanceReduced,
    studentsAdvanceChanged: writes.report.students,
    ledgers: writes.report.ledgers,
    challansChanged: writes.report.challansChanged,
    receipts: writes.report.receipts,
    extraChallans: extra.report,
    wallet: { clearDuplicates: leftovers.clear, unclear: leftovers.unclear, balances: leftovers.balances, reversalsPosted: wallet.posted },
    dataNotes: replay.issues,
    problems: [...checks.problems],
  };

  const reportFile = arg('--report') || path.resolve(`rebuild-legacy-fees-${runId}.json`);
  const finish = () => { fs.writeFileSync(reportFile, JSON.stringify(report, null, 2)); printSummary(report, reportFile); };

  if (report.problems.length > 0) {
    finish();
    throw new MigrationError(`${report.problems.length} check(s) failed before writing; nothing was changed.`);
  }

  const models = require('../models');
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const logs = [];
      const before = new Map();
      const docsOf = { feechallans: data.challans, feepaymentreceipts: data.receipts, studentcreditledgers: data.ledgers, students: data.students, extrachallans: data.extras, wallets: data.wallets };
      for (const [coll, docs] of Object.entries(docsOf)) for (const d of docs) before.set(`${coll}:${id(d)}`, d);
      // merge updates per document so each gets one log entry
      const merged = new Map();
      for (const u of updates) {
        const k = `${u.coll}:${id(u._id)}`;
        const m = merged.get(k) || merged.set(k, { coll: u.coll, _id: u._id, set: {} }).get(k);
        Object.assign(m.set, u.set);
      }
      for (const u of merged.values()) {
        await db.collection(u.coll).updateOne({ _id: u._id }, { $set: u.set }, { session });
        const b = before.get(`${u.coll}:${id(u._id)}`);
        const after = await db.collection(u.coll).findOne({ _id: u._id }, { session });
        logs.push({ runId, op: 'update', coll: u.coll, docId: u._id, before: stripInternal(b), after, at: now });
      }
      for (const w of wallet.incs) {
        const b = await db.collection('wallets').findOne({ _id: w.walletId }, { session });
        await db.collection('wallets').updateOne({ _id: w.walletId }, { $inc: { currentBalance: w.amount } }, { session });
        logs.push({ runId, op: 'inc', coll: 'wallets', docId: w.walletId, field: 'currentBalance', amount: w.amount, before: { currentBalance: b.currentBalance }, at: now });
      }
      const byColl = new Map();
      for (const i of inserts) (byColl.get(i.coll) || byColl.set(i.coll, []).get(i.coll)).push(i.doc);
      for (const [coll, docs] of byColl) {
        await db.collection(coll).insertMany(docs, { session, ordered: true });
        for (const d of docs) logs.push({ runId, op: 'insert', coll, docId: d._id, at: now });
      }
      const payCount = writes.paymentCount;
      if (payCount > 0) await db.collection('counters').updateOne({ _id: 'feePayment' }, { $max: { seq: payCount } }, { session, upsert: true });
      if (extra.paymentCount > 0) await db.collection('counters').updateOne({ _id: 'extraFeePayment' }, { $max: { seq: extra.paymentCount } }, { session, upsert: true });
      for (let i = 0; i < logs.length; i += 500) await db.collection('datamigrationlogs').insertMany(logs.slice(i, i + 500), { session });

      const problems = await verifyInsideTransaction(db, session, data, models);
      // the wallet reversals are the only intended change to wallet money per challan number
      const walletOk = (p) => !wallet.posted.some(r => p.startsWith(`Challan ${r.deletedChallanNo}:`));
      report.problems.push(...problems.filter(walletOk));
      if (report.problems.length > 0) throw new MigrationError(`${report.problems.length} check(s) failed; everything was rolled back.`);
      if (!apply) throw new DryRunRollback();
      await db.collection('datamigrationruns').insertOne({
        _id: runId, name: RUN_NAME, status: 'APPLIED', startedAt: now, finishedAt: new Date(), database: db.databaseName,
        summary: report.summary, logCount: logs.length,
      }, { session });
    });
    report.result = 'APPLIED';
  } catch (err) {
    if (err instanceof DryRunRollback) report.result = 'DRY RUN: all checks passed; everything was rolled back';
    else { report.result = `FAILED: ${err.message}`; finish(); throw err; }
  } finally {
    await session.endSession();
  }
  finish();
}

const stripInternal = (d) => {
  if (!d) return d;
  const { __original, __correctionHead, ...rest } = d;
  return rest;
};

async function undo(db, runId) {
  const runDoc = await db.collection('datamigrationruns').findOne({ _id: runId, name: RUN_NAME });
  if (!runDoc || runDoc.status !== 'APPLIED') throw new MigrationError(`Run ${runId} is not an applied ${RUN_NAME} run.`);
  const logs = await db.collection('datamigrationlogs').find({ runId }).sort({ _id: -1 }).toArray();
  const session = await mongoose.startSession();
  const changedSince = [];
  try {
    await session.withTransaction(async () => {
      for (const l of logs) {
        if (l.op === 'update') {
          const cur = await db.collection(l.coll).findOne({ _id: l.docId }, { session });
          if (JSON.stringify(cur) !== JSON.stringify(l.after)) changedSince.push(`${l.coll} ${id(l.docId)}`);
          await db.collection(l.coll).replaceOne({ _id: l.docId }, l.before, { session });
        } else if (l.op === 'insert') {
          await db.collection(l.coll).deleteOne({ _id: l.docId }, { session });
        } else if (l.op === 'inc') {
          await db.collection(l.coll).updateOne({ _id: l.docId }, { $inc: { [l.field]: -l.amount } }, { session });
        }
      }
      if (changedSince.length > 0) throw new MigrationError(`These records changed after the run; undo would lose that work: ${changedSince.slice(0, 20).join(', ')}${changedSince.length > 20 ? ' ...' : ''}`);
      const counts = await db.collection('feepayments').countDocuments({ migratedFromLegacy: { $ne: true } }, { session });
      if (counts > 0) throw new MigrationError('Payments were taken through the new flow after the run; undo is not safe.');
      await db.collection('counters').updateOne({ _id: 'feePayment' }, { $set: { seq: 0 } }, { session });
      await db.collection('counters').updateOne({ _id: 'extraFeePayment' }, { $set: { seq: 0 } }, { session });
      await db.collection('datamigrationruns').updateOne({ _id: runId }, { $set: { status: 'UNDONE', undoneAt: new Date() } }, { session });
    });
  } finally {
    await session.endSession();
  }
  console.log(`Run ${runId} undone (${logs.length} changes restored).`);
}

function printSummary(report, file) {
  const s = report.summary;
  const pkr = (v) => Number(v || 0).toLocaleString('en-US');
  console.log(`\n=== Rebuild legacy fee data: ${report.mode} (${report.runId}) ===`);
  console.log(`Fee challans ${s.feeChallans} | items ${s.items} | payments ${s.payments} | extra challans ${s.extraChallans} (${s.extraPayments} payments)`);
  console.log(`Challans with changed figures ${s.challansChanged} | receipts corrected ${s.receiptsUpdated}, voided ${s.receiptsVoided}, created ${s.receiptsCreated}`);
  console.log(`Cash received ${pkr(s.cashReceived)} | items paid ${pkr(s.itemsPaid)}`);
  console.log(`Outstanding on open challans: ${pkr(s.outstandingBefore)} -> ${pkr(s.outstandingAfter)} (${pkr(s.outstandingAfter - s.outstandingBefore)})`);
  console.log(`Advance credit: ${pkr(s.advanceCreditBefore)} -> ${pkr(s.advanceCreditAfter)} (${pkr(s.advanceCreditAfter - s.advanceCreditBefore)})`);
  console.log(`Credit corrections billed ${pkr(s.creditCorrectionsBilled)} | advance removed from open challans ${pkr(s.advanceRemovedFromOpenChallans)}`);
  for (const c of report.corrections) console.log(`  correction: Challan #${c.challanNo} +${pkr(c.amount)} (from #${c.from.join(', #')})`);
  for (const c of report.openAdvanceReduced) console.log(`  open challan #${c.challanNo}: advance credit reduced by ${pkr(c.advanceRemoved)}`);
  for (const st of report.studentsAdvanceChanged) console.log(`  ${st.roll} ${st.name}: advance ${pkr(st.advanceBalance[0])} -> ${pkr(st.advanceBalance[1])}`);
  console.log(`Wallet entries of deleted challans: ${report.wallet.clearDuplicates.length} clear duplicates (${pkr(report.wallet.clearDuplicates.reduce((t, r) => t + r.amount, 0))}), ` +
    `${report.wallet.unclear.length} unclear (${pkr(report.wallet.unclear.reduce((t, r) => t + r.amount, 0))}); reversals posted: ${report.wallet.reversalsPosted.length}`);
  for (const b of report.wallet.balances.filter(x => x.difference !== 0)) console.log(`  wallet ${b.wallet}: balance ${pkr(b.balance)} vs transactions ${pkr(b.fromTransactions)} (difference ${pkr(b.difference)})`);
  if (report.dataNotes.length) console.log(`Data notes: ${report.dataNotes.length} (see report)`);
  if (report.problems.length) { console.log(`PROBLEMS (${report.problems.length}):`); report.problems.slice(0, 30).forEach(p => console.log(`  - ${p}`)); }
  console.log(`Result: ${report.result || 'not written'}`);
  console.log(`Full report: ${file}`);
}

if (require.main === module) {
  run()
    .catch((err) => { console.error(err instanceof MigrationError ? `\n${err.message}` : err); process.exitCode = 1; })
    .finally(() => mongoose.disconnect());
}

module.exports = { buildReplay, planWrites, planExtra, findWalletLeftovers, moneyChecks };
