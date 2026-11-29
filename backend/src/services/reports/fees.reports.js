const mongoose = require('mongoose');
const {
  FeePaymentReceipt,
  FeeChallan,
  ExtraChallan,
  FeeHead,
  FeeStructure,
  StudentCreditLedger,
  FeeReminderLog,
  FeeConcessionRequest,
  FinanceClosing,
  Student,
  Program,
  Class,
  Section,
  User,
  Staff,
  AcademicSession,
  ActivityLog,
  HostelRegistration,
  HostelChallan,
} = require('../../models');
const { ACTIVE_STUDENT_FILTER } = require('../../utils/studentStatus');
const { buildStudentSearchCondition, buildFlexibleWhitespaceRegex } = require('../../utils/studentSearch');
const {
  parseMulti,
  toObjectIds,
  applyMultiIdFilter,
  resolveDateRange,
  resolveSession,
  formatRs,
  formatNum,
  formatPct,
  pctValue,
  formatDate,
  fullName,
} = require('./reportHelpers');

// ---------------------------------------------------------------------------
// Shared internal helpers (ponytail: single source of truth across P11-P18)
// ---------------------------------------------------------------------------

async function normalizeContext(ctx, query = {}) {
  const isEngineCtx = Boolean(ctx && typeof ctx === 'object' && ('reqUser' in ctx || 'sessionCtx' in ctx || 'def' in ctx));
  const reqUser = isEngineCtx ? ctx.reqUser : (ctx || null);
  const sessionCtx = (isEngineCtx && ctx.sessionCtx)
    ? ctx.sessionCtx
    : (mongoose.connection.readyState === 1 || Object.prototype.hasOwnProperty.call(AcademicSession, 'findOne')
      ? await resolveSession(query?.sessionId)
      : { _id: null, name: 'Default Session' });
  return { reqUser, sessionCtx };
}

function getExplicitSessionObjectId(query = {}) {
  const raw = query.sessionId;
  if (!raw || raw === 'all' || raw === '*' || raw === 'ALL') return null;
  return mongoose.Types.ObjectId.isValid(raw) ? new mongoose.Types.ObjectId(String(raw)) : null;
}

/** Convert Date or YYYY-MM-DD string to exact UTC midnight ms for timezone-safe day math. */
function toDayUtcMs(val) {
  if (!val) return null;
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val.trim())) {
    const [y, m, d] = val.trim().split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  }
  const dt = val instanceof Date ? val : new Date(val);
  if (Number.isNaN(dt.getTime())) return null;
  // Date-only ISO strings parse as 00:00:00.000Z; preserve UTC calendar day for those
  if (dt.getUTCHours() === 0 && dt.getUTCMinutes() === 0 && dt.getUTCSeconds() === 0 && dt.getUTCMilliseconds() === 0) {
    return Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate());
  }
  return Date.UTC(dt.getFullYear(), dt.getMonth(), dt.getDate());
}

function dayDiff(laterVal, earlierVal) {
  const a = toDayUtcMs(laterVal);
  const b = toDayUtcMs(earlierVal);
  if (a == null || b == null) return 0;
  return Math.round((a - b) / 86400000);
}

function toYmd(val, fallback = new Date()) {
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val.trim())) return val.trim();
  const dt = val ? new Date(val) : new Date(fallback);
  if (Number.isNaN(dt.getTime())) return new Date(fallback).toISOString().slice(0, 10);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function resolveDayBounds(dateFrom, dateTo, defaultDaysBack = 90) {
  const { start, end } = resolveDateRange(dateFrom, dateTo, defaultDaysBack);
  const startStr = typeof dateFrom === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateFrom)
    ? dateFrom
    : toYmd(start);
  const endStr = typeof dateTo === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateTo)
    ? dateTo
    : toYmd(end);
  return { start, end, startStr, endStr };
}

function buildStudentDisplayName(s) {
  if (!s) return 'Unknown Student';
  const name = fullName(s) || 'Unknown Student';
  return s.rollNumber ? `${name} (${s.rollNumber})` : name;
}

function formatStudentInfo(s) {
  if (!s) return '—';
  const name = fullName(s) || 'Unknown Student';
  const roll = s.rollNumber ? `Roll #: ${s.rollNumber}` : null;
  const father = s.fatherOrguardian || s.fatherName || s.guardianName ? `S/O: ${s.fatherOrguardian || s.fatherName || s.guardianName}` : null;
  const sub = [roll, father].filter(Boolean).join(' • ');
  return sub ? `${name}\n${sub}` : name;
}

function formatDateTime(val) {
  if (!val) return '—';
  const dt = new Date(val);
  if (Number.isNaN(dt.getTime())) return String(val);
  return `${formatDate(dt)} ${dt.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}`;
}

function getReceiptHeadBreakdown(r, challan) {
  const items = [];
  const challanType = r.challanType || (challan ? (challan.hostelFee != null ? 'HostelChallan' : (challan.heads != null && !challan.challanHeads ? 'ExtraChallan' : 'FeeChallan')) : 'FeeChallan');
  const amtPaid = Number(r.amountPaid || 0);

  if (challanType === 'HostelChallan') {
    items.push({ name: 'Hostel Fee', amount: amtPaid, isTuition: false });
    return items;
  }

  const tuitionPaid = Number(r.allocatedToTuition || 0);
  const headsPaid = Number(r.allocatedToHeads || 0);
  const latePaid = Number(r.allocatedToLateFee || 0);
  const arrearsPaid = Number(r.allocatedToArrears || 0);
  const totalTuition = tuitionPaid + arrearsPaid;

  const pushOrMergeHead = (hName, portion) => {
    if (portion <= 0) return;
    const isAbsentee = /absent/i.test(hName);
    const normalizedName = isAbsentee ? 'Absentee Fine' : hName;
    const existing = items.find(it => it.name.trim().toLowerCase() === normalizedName.trim().toLowerCase());
    if (existing) {
      existing.amount += portion;
    } else {
      items.push({ name: normalizedName, amount: portion, isTuition: false });
    }
  };

  let headsSnapshot = [];
  if (Array.isArray(challan?.challanHeads) && challan.challanHeads.length > 0) {
    headsSnapshot = challan.challanHeads;
  } else if (Array.isArray(challan?.heads) && challan.heads.length > 0) {
    headsSnapshot = challan.heads;
  } else if (challan?.installment?.heads && Array.isArray(challan.installment.heads) && challan.installment.heads.length > 0) {
    headsSnapshot = challan.installment.heads;
  } else if (Array.isArray(challan?.selectedHeads) && challan.selectedHeads.length > 0) {
    headsSnapshot = challan.selectedHeads;
  } else if (typeof challan?.selectedHeads === 'string') {
    try {
      const parsed = JSON.parse(challan.selectedHeads);
      if (Array.isArray(parsed)) headsSnapshot = parsed;
    } catch(e) {}
  }

  // Deduplicate and aggregate absentee fines: if on challan model as explicit property
  const hasAbsenteeInSnapshot = headsSnapshot.some(h => /absent/i.test(h?.name || h?.headName || ''));
  const explicitAbsenteeAmt = hasAbsenteeInSnapshot
    ? 0
    : Number(challan?.absenteeFineAmount ?? challan?.snapshotAbsentiesFine ?? challan?.installment?.absentiesFine ?? 0);
  if (explicitAbsenteeAmt > 0) {
    headsSnapshot = [...headsSnapshot, { name: 'Absentee Fine', amount: explicitAbsenteeAmt }];
  }

  if (totalTuition > 0 || headsPaid > 0 || latePaid > 0) {
    if (totalTuition > 0) items.push({ name: 'Tuition Fee', amount: totalTuition, isTuition: true });
    if (headsPaid > 0) {
      if (headsSnapshot.length > 0) {
        const sumHeads = headsSnapshot.reduce((s, h) => s + Number(h.amount || 0), 0) || 1;
        headsSnapshot.forEach(h => {
          const hName = h.name || h.headName || 'Fee Head';
          const portion = Math.round(headsPaid * (Number(h.amount || 0) / sumHeads));
          pushOrMergeHead(hName, portion);
        });
      } else {
        items.push({ name: 'Other Fee Heads', amount: headsPaid, isTuition: false });
      }
    }
    if (latePaid > 0) items.push({ name: 'Late Fee Fine', amount: latePaid, isFine: true });
  } else {
    if (challanType === 'ExtraChallan') {
      if (headsSnapshot.length > 0) {
        const sumHeads = headsSnapshot.reduce((s, h) => s + Number(h.amount || 0), 0) || 1;
        headsSnapshot.forEach(h => {
          const hName = h.name || h.headName || 'Extra Head';
          const portion = Math.round(amtPaid * (Number(h.amount || 0) / sumHeads));
          pushOrMergeHead(hName, portion);
        });
      } else {
        items.push({ name: challan?.remarks || 'Extra Fee', amount: amtPaid, isTuition: false });
      }
    } else {
      const basePay = Number(challan?.basePayable ?? challan?.snapshotBaseAmount ?? challan?.amount ?? 0);
      const sumHeads = headsSnapshot.reduce((s, h) => s + Number(h.amount || 0), 0);
      const latePay = Number(challan?.lateFeeAmount ?? challan?.fineAmount ?? challan?.snapshotLateFee ?? 0);
      const totalCh = basePay + sumHeads + latePay;

      if ((sumHeads > 0 || latePay > 0) && totalCh > 0) {
        const ratio = amtPaid / totalCh;
        const tAmt = Math.round(basePay * ratio);
        if (tAmt > 0) items.push({ name: 'Tuition Fee', amount: tAmt, isTuition: true });
        headsSnapshot.forEach(h => {
          const hName = h.name || h.headName || 'Fee Head';
          const portion = Math.round(Number(h.amount || 0) * ratio);
          pushOrMergeHead(hName, portion);
        });
        const lAmt = Math.round(latePay * ratio);
        if (lAmt > 0) items.push({ name: 'Late Fee Fine', amount: lAmt, isFine: true });
        const allocatedSum = items.reduce((s, it) => s + it.amount, 0);
        if (allocatedSum !== amtPaid && items.length > 0) {
          items[0].amount += (amtPaid - allocatedSum);
        }
      } else {
        items.push({ name: 'Tuition Fee', amount: amtPaid, isTuition: true });
      }
    }
  }

  if (items.length === 0) {
    items.push({ name: 'Tuition Fee', amount: amtPaid, isTuition: true });
  }
  return items;
}

function getReceiptThreePartBreakdown(r, challan) {
  const amtPaid = Number(r?.amountPaid || 0);
  if (amtPaid <= 0) {
    return { tuitionFee: 0, feeHeads: 0, lateFee: 0 };
  }
  const challanType = r?.challanType || (challan ? (challan.hostelFee != null ? 'HostelChallan' : (challan.heads != null && !challan.challanHeads ? 'ExtraChallan' : 'FeeChallan')) : 'FeeChallan');

  if (challanType === 'HostelChallan' || challanType === 'ExtraChallan') {
    return { tuitionFee: 0, feeHeads: amtPaid, lateFee: 0 };
  }

  const tuitionAlloc = Number(r?.allocatedToTuition || 0) + Number(r?.allocatedToArrears || 0);
  const headsAlloc = Number(r?.allocatedToHeads || 0);
  const lateAlloc = Number(r?.allocatedToLateFee || 0);

  if (tuitionAlloc > 0 || headsAlloc > 0 || lateAlloc > 0) {
    let t = tuitionAlloc;
    let h = headsAlloc;
    let l = lateAlloc;
    const diff = amtPaid - (t + h + l);
    if (diff !== 0) {
      if (t > 0) t += diff;
      else if (h > 0) h += diff;
      else l += diff;
    }
    return {
      tuitionFee: Math.max(0, t),
      feeHeads: Math.max(0, h),
      lateFee: Math.max(0, l),
    };
  }

  // Derive from challan structure
  const basePay = Math.max(0, Number(challan?.basePayable ?? challan?.amount ?? 0));
  const headsList = [
    ...(Array.isArray(challan?.challanHeads) ? challan.challanHeads : []),
    ...(Array.isArray(challan?.heads) ? challan.heads : []),
  ];
  const sumHeads = Math.max(0, headsList.reduce((s, head) => s + Number(head.amount || 0), 0));
  const latePay = Math.max(0, Number(challan?.lateFeeAmount ?? challan?.fineAmount ?? 0));
  const totalCh = basePay + sumHeads + latePay;

  if (totalCh > 0 && (sumHeads > 0 || latePay > 0)) {
    const ratio = amtPaid / totalCh;
    let t = Math.round(basePay * ratio);
    let l = Math.round(latePay * ratio);
    let h = amtPaid - t - l;
    if (h < 0) {
      t = Math.max(0, t + h);
      h = 0;
    }
    return {
      tuitionFee: t,
      feeHeads: h,
      lateFee: l,
    };
  }

  // Pure tuition installment
  return { tuitionFee: amtPaid, feeHeads: 0, lateFee: 0 };
}

function resolveProgramName(student) {
  return student?.programId?.name || '—';
}

function resolveClassName(student) {
  return student?.classId?.name || '—';
}

async function resolveCashierUserIds(cashierParam) {
  const rawVals = parseMulti(cashierParam);
  if (rawVals.length === 0) return null;
  const objIds = toObjectIds(cashierParam);
  if (objIds.length === 0) return [];
  if (mongoose.connection.readyState !== 1 && !Object.prototype.hasOwnProperty.call(User, 'find')) {
    return objIds;
  }
  // Support passing either User._id or Staff._id (mapped via User.refId or matching email/name)
  const [directUsers, staffDocs] = await Promise.all([
    User.find({ _id: { $in: objIds } }).select('_id').lean(),
    Staff.find({ _id: { $in: objIds } }).select('_id email name').lean(),
  ]);
  const ids = new Set(directUsers.map(u => String(u._id)));
  if (staffDocs.length > 0) {
    const emails = staffDocs.map(s => s.email).filter(Boolean);
    const names = staffDocs.map(s => s.name).filter(Boolean);
    const matched = await User.find({
      $or: [
        { refId: { $in: staffDocs.map(s => s._id) } },
        ...(emails.length ? [{ email: { $in: emails } }] : []),
        ...(names.length ? [{ name: { $in: names } }] : []),
      ],
    }).select('_id').lean();
    matched.forEach(u => ids.add(String(u._id)));
  }
  return Array.from(ids).map(id => new mongoose.Types.ObjectId(id));
}

async function buildFeeHeadOptions() {
  const options = [
    { value: 'all', label: 'All Fee Heads' },
    { value: 'tuition', label: 'Tuition Fee' },
  ];
  if (mongoose.connection.readyState === 1 || Object.prototype.hasOwnProperty.call(FeeHead, 'find')) {
    const heads = await FeeHead.find({ status: { $ne: 'INACTIVE' } })
      .select('_id name isTuition amount')
      .sort({ name: 1 })
      .lean();
    let hasAbsentee = false;
    heads.forEach(h => {
      if (/tuition/i.test(h.name)) return;
      if (/absent/i.test(h.name)) {
        if (!hasAbsentee) {
          options.push({
            value: 'absentee',
            label: 'Absentee Fine',
            amount: h.amount ? formatRs(h.amount) : undefined,
          });
          hasAbsentee = true;
        }
        return;
      }
      options.push({
        value: String(h._id),
        label: h.name,
        amount: h.amount ? formatRs(h.amount) : undefined,
      });
    });
  }
  options.push({ value: 'late_fee', label: 'Late Fee Fine' });
  return options;
}

async function loadFeeHeadFilterContext(feeHeadIdParam) {
  const rawVals = parseMulti(feeHeadIdParam);
  if (rawVals.length === 0 || rawVals.some(v => String(v).toLowerCase() === 'all')) return null;

  const includesTuition = rawVals.some(v => String(v).toLowerCase() === 'tuition');
  const includesLateFee = rawVals.some(v => /late[-_]?fee/i.test(String(v)));
  const includesAbsentee = rawVals.some(v => /absent/i.test(String(v)));
  const headIds = toObjectIds(rawVals);

  let heads = [];
  if (headIds.length > 0 && (mongoose.connection.readyState === 1 || Object.prototype.hasOwnProperty.call(FeeHead, 'find'))) {
    heads = await FeeHead.find({ _id: { $in: headIds } }).select('_id name isTuition').lean();
  }

  const names = new Set(heads.map(h => String(h.name || '').trim().toLowerCase()).filter(Boolean));
  rawVals.forEach(v => {
    if (!mongoose.Types.ObjectId.isValid(v)) {
      names.add(String(v).trim().toLowerCase());
    }
  });

  if (includesTuition) {
    names.add('tuition');
    names.add('tuition fee');
  }
  if (includesLateFee) {
    names.add('late fee fine');
    names.add('late fee');
  }
  if (includesAbsentee) {
    names.add('absentee fine');
    names.add('absentee');
  }

  const isTuitionFlag = includesTuition || heads.some(h => h.isTuition === true || /tuition/i.test(h.name || ''));

  const labels = [
    ...(includesTuition ? ['Tuition Fee'] : []),
    ...(includesLateFee ? ['Late Fee Fine'] : []),
    ...(includesAbsentee ? ['Absentee Fine'] : []),
    ...heads.map(h => (/absent/i.test(h.name) ? 'Absentee Fine' : h.name)).filter(Boolean),
  ];

  return {
    ids: new Set(headIds.map(String)),
    names,
    includesTuition: isTuitionFlag,
    includesLateFee,
    includesAbsentee,
    labels,
  };
}

function isHeadMatchingFilter(headName, headCtx) {
  if (!headCtx) return true;
  const lower = String(headName || '').trim().toLowerCase();
  if ((lower === 'tuition' || lower === 'tuition fee') && headCtx.includesTuition) return true;
  if (/late[-_]?fee/i.test(lower) && headCtx.includesLateFee) return true;
  if (/absent/i.test(lower) && headCtx.includesAbsentee) return true;
  if (headCtx.names.has(lower)) return true;
  for (const n of headCtx.names) {
    if (lower.includes(n) || n.includes(lower)) return true;
  }
  return false;
}

function challanMatchesFeeHead(challan, headCtx, receipt = null) {
  if (!headCtx) return true;
  if (headCtx.includesTuition) {
    if (receipt && (Number(receipt.allocatedToTuition || 0) > 0 || Number(receipt.allocatedToArrears || 0) > 0)) return true;
    if (challan && Number(challan.basePayable ?? challan.amount ?? 0) > 0 && !Array.isArray(challan.heads)) return true;
  }
  if (headCtx.includesLateFee) {
    if (receipt && Number(receipt.allocatedToLateFee || 0) > 0) return true;
    if (challan && Number(challan.lateFeeAmount ?? challan.fineAmount ?? 0) > 0) return true;
  }
  if (headCtx.includesAbsentee) {
    if (challan && Number(challan.absenteeFineAmount || 0) > 0) return true;
  }
  const headsList = [
    ...(Array.isArray(challan?.challanHeads) ? challan.challanHeads : []),
    ...(Array.isArray(challan?.selectedHeads) ? challan.selectedHeads : []),
    ...(Array.isArray(challan?.heads) ? challan.heads : []),
  ];
  for (const h of headsList) {
    const hid = String(h?.headId?._id || h?.headId || '');
    const hName = String(h?.name || h?.headName || '').trim().toLowerCase();
    if ((hid && headCtx.ids.has(hid)) || (hName && headCtx.names.has(hName))) return true;
    if (headCtx.includesAbsentee && /absent/i.test(hName)) return true;
  }
  if (receipt) {
    const breakdown = getReceiptHeadBreakdown(receipt, challan);
    if (breakdown.some(it => isHeadMatchingFilter(it.name, headCtx))) return true;
  }
  return false;
}

function extractChallanFeeHeadLabel(challan, challanType = 'FeeChallan', receipt = null) {
  if (!challan || typeof challan !== 'object') {
    if (challanType === 'HostelChallan') return 'Hostel Fee';
    if (challanType === 'ExtraChallan') return 'Extra Challan';
    return 'Tuition Fee';
  }
  if (challanType === 'HostelChallan') return 'Hostel Fee';
  const headItems = [
    ...(Array.isArray(challan.challanHeads) ? challan.challanHeads : []),
    ...(Array.isArray(challan.heads) ? challan.heads : []),
    ...(Array.isArray(challan.selectedHeads) ? challan.selectedHeads : []),
  ];
  const names = [...new Set(headItems.map(h => h?.name || h?.headName).filter(Boolean))];
  const hasTuition = Number(receipt?.allocatedToTuition || 0) > 0 || (challanType === 'FeeChallan' && Number(challan.basePayable ?? challan.amount ?? 0) > 0);
  if (names.length > 0) {
    if (hasTuition && !names.some(n => /tuition/i.test(n))) return `Tuition, ${names.join(', ')}`;
    return names.join(', ');
  }
  return challanType === 'ExtraChallan' ? 'Extra Challan' : 'Tuition Fee';
}

function computeFeeChallanNumbers(c, fallbackAmount = 0) {
  const base = Number(c.basePayable ?? c.amount ?? fallbackAmount ?? 0);
  const heads = Number(c.headsAmount ?? (Array.isArray(c.challanHeads)
    ? c.challanHeads.reduce((s, h) => s + Number(h.amount || 0), 0)
    : (Array.isArray(c.selectedHeads) ? c.selectedHeads.reduce((s, h) => s + Number(h?.amount || 0), 0) : 0)));
  const arrears = Number(c.arrearsAmount || 0);
  const late = Number(c.lateFeeAmount ?? c.fineAmount ?? 0);
  const discount = Number(c.discountAmount ?? c.discount ?? 0);
  const advance = Number(c.advanceApplied || 0);
  const gross = c.grossAmount != null ? Number(c.grossAmount) : (base + heads + arrears + late);
  const netRaw = c.netPayable != null
    ? Number(c.netPayable)
    : (c.totalAmount != null ? Number(c.totalAmount) : Math.max(0, gross - discount - advance));
  const amountDue = Math.max(0, netRaw);
  const paidAmount = Number(c.paidAmount || 0);
  const settledViaArrears = Number(c.settledViaArrearsAmount || 0);
  const st = String(c.status || 'PENDING').toUpperCase();
  const isSettled = st === 'SETTLED';
  // Partial payments MUST never be zeroed out even if status was inconsistently saved as PAID
  const isActuallyPaid = (st === 'PAID' && paidAmount >= amountDue) || isSettled;
  const balance = isActuallyPaid ? 0 : Math.max(0, amountDue - paidAmount - settledViaArrears);
  return { base, heads, arrears, late, discount, advance, gross, amountDue, paidAmount, settledViaArrears, balance, isSettled };
}

function buildActiveStudentQuery(query = {}) {
  const conds = [ACTIVE_STUDENT_FILTER];
  const progFilter = {};
  applyMultiIdFilter(progFilter, 'programId', query.programId);
  if (progFilter.programId) conds.push(progFilter);

  const classFilter = {};
  applyMultiIdFilter(classFilter, 'classId', query.classId);
  if (classFilter.classId) conds.push(classFilter);

  const sessId = getExplicitSessionObjectId(query);
  if (sessId) {
    conds.push({
      $or: [
        { sessionId: sessId },
        { 'academicRecords.sessionId': sessId },
        { 'installments.sessionId': sessId },
      ],
    });
  }

  if (query.search && String(query.search).trim()) {
    const searchCond = buildStudentSearchCondition(query.search, { extraFields: ['parentOrGuardianPhone'] });
    if (searchCond) conds.push(searchCond);
  }
  return conds.length === 1 ? conds[0] : { $and: conds };
}

/**
 * Sync active students' installments with live FeeChallan (+ optional ExtraChallan) without double-counting.
 */
async function collectActiveStudentObligations(query = {}, { includeExtraChallans = false, asOfRefDate = new Date(), includeAllChallanStatuses = false } = {}) {
  const studentFilter = buildActiveStudentQuery(query);
  const explicitSessId = getExplicitSessionObjectId(query);
  const headCtx = await loadFeeHeadFilterContext(query.feeHeadId);

  const students = await Student.find(studentFilter)
    .select('fName lName fatherOrguardian rollNumber parentOrGuardianPhone programId classId sessionId installments tuitionFee isScholarship100')
    .populate('programId', 'name code')
    .populate('classId', 'name')
    .lean();

  if (students.length === 0) return { students: [], items: [], headCtx };

  const studentIds = students.map(s => s._id);
  const challanFilter = includeAllChallanStatuses
    ? { studentId: { $in: studentIds }, status: { $ne: 'VOID' } }
    : { studentId: { $in: studentIds }, status: { $nin: ['VOID', 'SUPERSEDED'] } };

  if (explicitSessId) {
    challanFilter.$or = [{ sessionId: explicitSessId }, { sessionId: null }, { sessionId: { $exists: false } }];
  }

  const [challans, extraChallans] = await Promise.all([
    FeeChallan.find(challanFilter)
      .populate('challanHeads.headId', 'name isTuition')
      .populate('supersededBy', 'challanNo challanNumber')
      .lean(),
    includeExtraChallans
      ? ExtraChallan.find({ studentId: { $in: studentIds }, status: { $nin: ['VOID', 'SUPERSEDED', 'SETTLED'] } }).lean()
      : Promise.resolve([]),
  ]);

  const challansByStudent = new Map();
  for (const ch of challans) {
    const sid = String(ch.studentId);
    if (!challansByStudent.has(sid)) challansByStudent.set(sid, []);
    challansByStudent.get(sid).push(ch);
  }

  const extrasByStudent = new Map();
  for (const ec of extraChallans) {
    const sid = String(ec.studentId);
    if (!extrasByStudent.has(sid)) extrasByStudent.set(sid, []);
    extrasByStudent.get(sid).push(ec);
  }

  const items = [];
  for (const student of students) {
    const sid = String(student._id);
    const sChallans = challansByStudent.get(sid) || [];
    const matchedChallanIds = new Set();

    const instList = Array.isArray(student.installments) ? student.installments : [];
    for (const inst of instList) {
      if (explicitSessId && inst.sessionId && String(inst.sessionId) !== String(explicitSessId)) continue;

      const candidates = sChallans.filter(ch =>
        !matchedChallanIds.has(String(ch._id)) && (
          (ch.installmentId && inst._id && String(ch.installmentId) === String(inst._id)) ||
          (ch.installmentNumber != null && inst.installmentNumber != null && Number(ch.installmentNumber) === Number(inst.installmentNumber)) ||
          (ch.month && inst.month && String(ch.month).trim().toLowerCase() === String(inst.month).trim().toLowerCase())
        )
      );

      const matched = candidates.find(c => !['SUPERSEDED', 'VOID'].includes(String(c.status || '').toUpperCase())) ||
        candidates[candidates.length - 1];

      if (matched) {
        matchedChallanIds.add(String(matched._id));
        if (!challanMatchesFeeHead(matched, headCtx)) continue;

        const chStatus = String(matched.status || '').toUpperCase();
        const isSettled = chStatus === 'SETTLED';
        const isSuperseded = chStatus === 'SUPERSEDED';
        const settledIn = matched.settledByChallanNo ||
          matched.settledByChallanNumber ||
          matched.supersededBy?.challanNo ||
          matched.supersededBy?.challanNumber ||
          '';

        const nums = computeFeeChallanNumbers(matched, inst.amount);
        const dueDate = matched.dueDate || inst.dueDate;
        const overdueDays = dueDate ? dayDiff(asOfRefDate, dueDate) : 0;

        let status = 'PENDING';
        let amountDue = nums.amountDue;
        let paidAmount = nums.paidAmount;
        let balance = nums.balance;

        if (isSuperseded) {
          status = settledIn ? `SUPERSEDED (via #${settledIn})` : 'SUPERSEDED';
          paidAmount = nums.paidAmount;
          balance = 0; // Debt rolled into subsequent arrears
        } else if (isSettled) {
          status = settledIn ? `SETTLED (via #${settledIn})` : 'SETTLED';
          paidAmount = amountDue > 0 ? amountDue : (nums.paidAmount + (nums.settledViaArrears || 0));
          balance = 0;
        } else if (chStatus === 'PAID') {
          status = 'PAID';
          paidAmount = Math.max(paidAmount, amountDue);
          balance = 0;
        } else if (chStatus === 'PARTIAL') {
          status = 'PARTIAL';
          balance = Math.max(0, amountDue - paidAmount);
        } else if (chStatus === 'OVERDUE') {
          status = 'OVERDUE';
          balance = Math.max(0, amountDue - paidAmount);
        } else {
          balance = Math.max(0, amountDue - paidAmount);
          if (balance <= 0 && amountDue > 0) {
            status = 'PAID';
            paidAmount = Math.max(paidAmount, amountDue);
          } else if (paidAmount > 0) {
            status = 'PARTIAL';
          } else if (overdueDays > 0) {
            status = 'OVERDUE';
          } else {
            status = 'PENDING';
          }
        }

        items.push({
          student,
          studentId: sid,
          challanId: String(matched._id),
          challanNo: matched.challanNo || '',
          isGenerated: true,
          challanStatus: `Generated (#${matched.challanNo})`,
          installmentNumber: matched.installmentNumber ?? inst.installmentNumber ?? 1,
          month: matched.month || inst.month || '',
          dueDate,
          amountDue,
          paidAmount,
          balance,
          status,
          sourceType: 'FeeChallan',
        });
      } else {
        const rawSt = String(inst.status || 'PENDING').toUpperCase();
        if (!includeAllChallanStatuses && ['VOID', 'SUPERSEDED', 'SETTLED'].includes(rawSt)) continue;
        if (rawSt === 'VOID') continue;
        if (headCtx && !headCtx.includesTuition) continue;

        const gross = Number(inst.totalAmount ?? inst.amount ?? inst.basePayable ?? 0);
        const disc = Number(inst.discountAmount ?? inst.discount ?? 0);
        const amountDue = student.isScholarship100 ? 0 : Math.max(0, gross - disc);
        const directPaid = Number(inst.paidAmount || 0);
        const dueDate = inst.dueDate;
        const overdueDays = dueDate ? dayDiff(asOfRefDate, dueDate) : 0;

        let status = rawSt;
        let paidAmount = directPaid;
        let balance = Math.max(0, amountDue - paidAmount);

        if (rawSt === 'PAID') {
          paidAmount = Math.max(paidAmount, amountDue);
          balance = 0;
        } else if (balance <= 0 && amountDue > 0) {
          status = 'PAID';
        } else if (paidAmount > 0) {
          status = 'PARTIAL';
        } else if (overdueDays > 0) {
          status = 'OVERDUE';
        } else {
          status = rawSt || 'PENDING';
        }

        items.push({
          student,
          studentId: sid,
          challanId: null,
          challanNo: '',
          isGenerated: false,
          challanStatus: 'Not Generated',
          installmentNumber: inst.installmentNumber ?? 1,
          month: inst.month || '',
          dueDate,
          amountDue,
          paidAmount,
          balance,
          status,
          sourceType: 'InstallmentPlan',
        });
      }
    }

    // Any live FeeChallans without a matching Student.installments entry
    for (const ch of sChallans) {
      if (matchedChallanIds.has(String(ch._id))) continue;
      if (!challanMatchesFeeHead(ch, headCtx)) continue;

      const chStatus = String(ch.status || '').toUpperCase();
      const isSettled = chStatus === 'SETTLED';
      const isSuperseded = chStatus === 'SUPERSEDED';
      const settledIn = ch.settledByChallanNo ||
        ch.settledByChallanNumber ||
        ch.supersededBy?.challanNo ||
        ch.supersededBy?.challanNumber ||
        '';

      const nums = computeFeeChallanNumbers(ch, 0);
      const dueDate = ch.dueDate;
      const overdueDays = dueDate ? dayDiff(asOfRefDate, dueDate) : 0;

      let status = chStatus || 'PENDING';
      let amountDue = nums.amountDue;
      let paidAmount = nums.paidAmount;
      let balance = nums.balance;

      if (isSuperseded) {
        status = settledIn ? `SUPERSEDED (via #${settledIn})` : 'SUPERSEDED';
        balance = 0;
      } else if (isSettled) {
        status = settledIn ? `SETTLED (via #${settledIn})` : 'SETTLED';
        paidAmount = amountDue > 0 ? amountDue : (nums.paidAmount + (nums.settledViaArrears || 0));
        balance = 0;
      } else if (chStatus === 'PAID') {
        status = 'PAID';
        paidAmount = Math.max(paidAmount, amountDue);
        balance = 0;
      } else if (chStatus === 'PARTIAL') {
        status = 'PARTIAL';
        balance = Math.max(0, amountDue - paidAmount);
      } else if (chStatus === 'OVERDUE') {
        status = 'OVERDUE';
        balance = Math.max(0, amountDue - paidAmount);
      } else {
        balance = Math.max(0, amountDue - paidAmount);
        if (balance <= 0 && amountDue > 0) {
          status = 'PAID';
          paidAmount = Math.max(paidAmount, amountDue);
        } else if (paidAmount > 0) {
          status = 'PARTIAL';
        } else if (overdueDays > 0) {
          status = 'OVERDUE';
        } else {
          status = 'PENDING';
        }
      }

      items.push({
        student,
        studentId: sid,
        challanId: String(ch._id),
        challanNo: ch.challanNo || '',
        isGenerated: true,
        challanStatus: `Generated (#${ch.challanNo})`,
        installmentNumber: ch.installmentNumber ?? 1,
        month: ch.month || '',
        dueDate,
        amountDue,
        paidAmount,
        balance,
        status,
        sourceType: 'FeeChallan',
      });
    }

    if (includeExtraChallans) {
      const sExtras = extrasByStudent.get(sid) || [];
      for (const ec of sExtras) {
        if (!challanMatchesFeeHead(ec, headCtx)) continue;
        const totalDue = Math.max(
          0,
          ec.totalAmount != null
            ? Number(ec.totalAmount)
            : Number(ec.amount || 0) + Number(ec.arrearsAmount || 0) + Number(ec.lateFeeFine || 0) - Number(ec.discount || 0)
        );
        const paidAmount = Number(ec.paidAmount || 0);
        const settledArr = Number(ec.settledViaArrearsAmount || 0);
        const isPaid = String(ec.status || '').toUpperCase() === 'PAID' && paidAmount >= totalDue;
        const balance = isPaid ? 0 : Math.max(0, totalDue - paidAmount - settledArr);
        const overdueDays = ec.dueDate ? dayDiff(asOfRefDate, ec.dueDate) : 0;
        let status;
        if (balance <= 0) status = 'PAID';
        else if (paidAmount > 0) status = 'PARTIAL';
        else if (overdueDays > 0) status = 'OVERDUE';
        else status = 'PENDING';

        items.push({
          student,
          studentId: sid,
          challanId: String(ec._id),
          challanNo: ec.challanNo || '',
          isGenerated: true,
          challanStatus: `Generated (#${ec.challanNo})`,
          installmentNumber: null,
          month: 'Extra Challan',
          dueDate: ec.dueDate,
          amountDue: totalDue,
          paidAmount,
          balance,
          status,
          sourceType: 'ExtraChallan',
        });
      }
    }
  }

  return { students, items, headCtx };
}

async function loadLatestReminderMap(studentIds) {
  if (!studentIds || studentIds.length === 0) return { map: new Map(), logs: [], logsByStudent: new Map() };
  const logs = await FeeReminderLog.find({ studentId: { $in: studentIds } })
    .populate('staffId', 'name designation phone email')
    .populate('loggedBy', 'name email')
    .sort({ createdAt: -1 })
    .lean();

  const map = new Map();
  const logsByStudent = new Map();
  for (const log of logs) {
    const sid = String(log.studentId);
    if (!logsByStudent.has(sid)) logsByStudent.set(sid, []);
    const staffDispName = log.staffId?.name || log.staffName || log.loggedByName || log.loggedBy?.name || 'Staff';
    const formattedLog = {
      id: String(log._id),
      createdAt: log.createdAt ? formatDateTime(log.createdAt) : '—',
      rawCreatedAt: log.createdAt,
      channel: log.channel || 'CALL',
      status: log.status || 'SENT',
      contactedPerson: log.contactedPerson || '',
      contactPhone: log.contactPhone || '',
      commitmentDate: log.commitmentDate ? formatDate(log.commitmentDate) : null,
      rawCommitmentDate: log.commitmentDate,
      nextFollowUpDate: log.nextFollowUpDate ? formatDate(log.nextFollowUpDate) : null,
      rawNextFollowUpDate: log.nextFollowUpDate,
      contactOutcome: log.contactOutcome || '',
      remarks: log.remarks || '',
      loggedByName: staffDispName,
      staffDesignation: log.staffId?.designation || '',
    };
    logsByStudent.get(sid).push(formattedLog);

    const chKey = log.challanId ? `${sid}:ch:${log.challanId}` : null;
    const instKey = log.installmentNumber != null ? `${sid}:inst:${log.installmentNumber}` : null;
    const isStudentLevel = !log.challanId && log.installmentNumber == null;
    const stuKey = isStudentLevel ? `${sid}:stu` : null;
    if (chKey && !map.has(chKey)) map.set(chKey, formattedLog);
    if (instKey && !map.has(instKey)) map.set(instKey, formattedLog);
    if (stuKey && !map.has(stuKey)) map.set(stuKey, formattedLog);
  }
  return { map, logs, logsByStudent };
}

function pickLatestReminder(reminderCtx, studentId, challanId, installmentNumber) {
  if (!reminderCtx?.map) return null;
  const m = reminderCtx.map;
  if (challanId && m.has(`${studentId}:ch:${challanId}`)) return m.get(`${studentId}:ch:${challanId}`);
  if (installmentNumber != null && m.has(`${studentId}:inst:${installmentNumber}`)) return m.get(`${studentId}:inst:${installmentNumber}`);
  return m.get(`${studentId}:stu`) || null;
}

async function getFilterLabels(query = {}, extra = []) {
  const filters = [...extra];
  if (query.programId && query.programId !== 'all') {
    const ids = toObjectIds(query.programId);
    if (ids.length) {
      const progs = await Program.find({ _id: { $in: ids } }).select('name').lean();
      filters.push({ label: 'Program', value: progs.map(p => p.name).join(', ') || 'Selected' });
    }
  }
  if (query.classId && query.classId !== 'all') {
    const ids = toObjectIds(query.classId);
    if (ids.length) {
      const classes = await Class.find({ _id: { $in: ids } }).select('name').lean();
      filters.push({ label: 'Class', value: classes.map(c => c.name).join(', ') || 'Selected' });
    }
  }
  if (query.sectionId && query.sectionId !== 'all') {
    const ids = toObjectIds(query.sectionId);
    if (ids.length) {
      const sects = await Section.find({ _id: { $in: ids } }).select('name').lean();
      filters.push({ label: 'Section', value: sects.map(s => s.name).join(', ') || 'Selected' });
    }
  }
  if (query.cashierId && query.cashierId !== 'all') {
    const ids = toObjectIds(query.cashierId);
    if (ids.length) {
      const staffMembers = await Staff.find({ _id: { $in: ids } }).select('name staffId').lean();
      if (staffMembers.length > 0) {
        filters.push({ label: 'Cashier', value: staffMembers.map(s => s.name).join(', ') });
      } else {
        const users = await User.find({ _id: { $in: ids } }).select('name').lean();
        if (users.length > 0) {
          filters.push({ label: 'Cashier', value: users.map(u => u.name).join(', ') });
        }
      }
    }
  }
  const sessId = getExplicitSessionObjectId(query);
  if (sessId) {
    const sess = await AcademicSession.findById(sessId).select('name').lean();
    if (sess) filters.push({ label: 'Session', value: sess.name });
  }
  return filters;
}

async function buildCashierOptions() {
  if (mongoose.connection.readyState !== 1 && !Object.prototype.hasOwnProperty.call(Staff, 'find')) {
    return [];
  }
  const staffMembers = await Staff.find({
    status: 'ACTIVE',
    $or: [
      { isNonTeaching: true },
      { role: { $regex: /non[-_]?teaching|dual/i } },
      { isTeaching: true, isNonTeaching: true },
    ],
  }).select('_id name staffId role isTeaching isNonTeaching').sort({ name: 1 }).lean();

  if (staffMembers.length > 0) {
    return staffMembers.map(s => {
      const isDual = ((s.isTeaching === true || s.isTeaching === 'true') && (s.isNonTeaching === true || s.isNonTeaching === 'true')) ||
        String(s.role || '').toUpperCase().includes('DUAL');
      const roleLabel = isDual ? ' (Dual Role)' : '';
      const codeLabel = s.staffId ? ` [${s.staffId}]` : '';
      return {
        value: String(s._id),
        label: `${s.name || 'Staff'}${codeLabel}${roleLabel}`,
      };
    });
  }

  const users = await User.find({ status: 'ACTIVE' }).select('_id name role').sort({ name: 1 }).lean();
  return users.map(u => ({ value: String(u._id), label: u.name }));
}

function classifyPaymentMethod(mode) {
  const s = String(mode || 'Cash').trim();
  if (/online|jazzcash|easypaisa|raast|card|pos|wallet|app/i.test(s)) return 'online';
  if (/bank|transfer|ibft|cheque|check|dd|pay.?order|deposit/i.test(s)) return 'bankTransfer';
  return 'cash';
}

function logReportActivity(reqUser, action, description, target = {}) {
  ActivityLog.create({
    userId: reqUser?.id || null,
    userName: reqUser?.name || reqUser?.email || 'Administrator',
    userEmail: reqUser?.email || '',
    userRole: reqUser?.role || 'ADMIN',
    module: 'Fee Management',
    subModule: 'reports',
    action,
    actionType: 'REPORT_ACTION',
    description,
    method: 'POST',
    endpoint: '/api/reports/fees/action',
    status: 'SUCCESS',
    statusCode: 200,
    targetEntity: target,
  }).catch(() => {});
}

const REMINDER_ACTION_DEF = {
  name: 'log-fee-reminder',
  label: 'Log Reminder',
  scope: 'row',
  fields: [
    {
      key: 'channel',
      label: 'Channel',
      type: 'select',
      defaultValue: 'CALL',
      colSpan: 1,
      options: [
        { value: 'CALL', label: 'Phone Call' },
        { value: 'WHATSAPP', label: 'WhatsApp' },
        { value: 'SMS', label: 'SMS' },
        { value: 'EMAIL', label: 'Email' },
        { value: 'IN_PERSON', label: 'In Person' },
      ],
    },
    {
      key: 'status',
      label: 'Status',
      type: 'select',
      defaultValue: 'SENT',
      colSpan: 1,
      options: [
        { value: 'SENT', label: 'Sent / Contacted' },
        { value: 'RESPONDED', label: 'Responded' },
        { value: 'QUEUED', label: 'Queued' },
        { value: 'NOT_SENT', label: 'Not Sent' },
        { value: 'FAILED', label: 'Failed' },
      ],
    },
    {
      key: 'contactedPerson',
      label: 'Contacted Person',
      type: 'text',
      placeholder: 'e.g. Father, Mother, Student...',
      colSpan: 1,
    },
    {
      key: 'contactPhone',
      label: 'Contact / Phone',
      type: 'text',
      placeholder: '0300-XXXXXXX',
      colSpan: 1,
    },
    {
      key: 'commitmentDate',
      label: 'Commitment Date',
      type: 'date',
      placeholder: 'Date promised to pay',
      colSpan: 1,
    },
    {
      key: 'contactOutcome',
      label: 'Contact Outcome',
      type: 'text',
      placeholder: 'e.g. Promised payment on commitment date',
      colSpan: 1,
    },
    {
      key: 'remarks',
      label: 'Remarks / Notes',
      type: 'text',
      placeholder: 'Detailed conversation notes...',
      colSpan: 2,
    },
    {
      key: 'nextFollowUpDate',
      label: 'Next Follow-up Date',
      type: 'date',
      placeholder: 'Select next follow-up date',
      colSpan: 2,
    },
  ],
};

// ---------------------------------------------------------------------------
// Catalog definitions (Pages 11 - 18)
// ---------------------------------------------------------------------------

const CATALOG = [
  {
    key: 'fees-collection-register',
    pageNumber: 11,
    module: 'Fee Management',
    category: 'Fee Management',
    categoryKey: 'Fee Management',
    rbacModule: 'Fee Management',
    rbacSubModule: 'reports',
    title: 'Fees — Fee Collection Register',
    purpose: 'Comprehensive fee collection register detailing receipts by tuition fee (base installment amount), fee heads, and late fee fines.',
    signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
    filterSchema: [
      { key: 'sessionId', label: 'Academic session', type: 'session' },
      { key: 'dateFrom', label: 'Date from', type: 'date' },
      { key: 'dateTo', label: 'Date to', type: 'date' },
      { key: 'programId', label: 'Program', type: 'program' },
      { key: 'classId', label: 'Class', type: 'class' },
      { key: 'sectionId', label: 'Section', type: 'section' },
      { key: 'feeHeadId', label: 'Fee head', type: 'feeHead' },
      { key: 'search', label: 'Search', type: 'text', placeholder: 'Fee head name...' },
    ],
  },
  {
    key: 'fees-student-ledger',
    pageNumber: 12,
    module: 'Fee Management',
    category: 'Fee Management',
    categoryKey: 'Fee Management',
    rbacModule: 'Fee Management',
    rbacSubModule: 'student-history',
    title: 'Fees — Individual Student Fee Ledger',
    purpose: 'Show agreed tuition plan, session fee analytics, ordered challans, receipts, and balances for one student.',
    signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
    filterSchema: [
      { key: 'studentId', label: 'Student', type: 'student' },
      { key: 'sessionId', label: 'Academic session', type: 'session' },
    ],
  },
  {
    key: 'fees-installment-schedule',
    pageNumber: 13,
    module: 'Fee Management',
    category: 'Fee Management',
    categoryKey: 'Fee Management',
    rbacModule: 'Fee Management',
    rbacSubModule: 'installment-reports',
    title: 'Fees — Installment Schedule & Status',
    purpose: "View each student's installment plan, due dates and payment status.",
    signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
    filterSchema: [
      { key: 'sessionId', label: 'Academic session', type: 'session' },
      { key: 'programId', label: 'Program', type: 'program' },
      { key: 'dateFrom', label: 'Due from', type: 'date' },
      { key: 'dateTo', label: 'Due to', type: 'date' },
      {
        key: 'installmentNumber',
        label: 'Installment no.',
        type: 'select',
        options: [
          { value: 'all', label: 'All Installments' },
          { value: '1', label: 'Installment 1' },
          { value: '2', label: 'Installment 2' },
          { value: '3', label: 'Installment 3' },
          { value: '4', label: 'Installment 4' },
          { value: '5', label: 'Installment 5' },
          { value: '6', label: 'Installment 6' },
          { value: '7', label: 'Installment 7' },
          { value: '8', label: 'Installment 8' },
          { value: '9', label: 'Installment 9' },
          { value: '10', label: 'Installment 10' },
          { value: '11', label: 'Installment 11' },
          { value: '12', label: 'Installment 12' },
        ],
      },
      {
        key: 'challanStatus',
        label: 'Challan generation',
        type: 'select',
        options: [
          { value: 'all', label: 'All (Generated & Ungenerated)' },
          { value: 'GENERATED', label: 'Generated Challan' },
          { value: 'UNGENERATED', label: 'Not Generated' },
        ],
      },
      {
        key: 'status',
        label: 'Status',
        type: 'select',
        options: [
          { value: 'all', label: 'All Statuses' },
          { value: 'PAID', label: 'PAID' },
          { value: 'PARTIAL', label: 'PARTIAL' },
          { value: 'OVERDUE', label: 'OVERDUE' },
          { value: 'PENDING', label: 'PENDING' },
          { value: 'SETTLED', label: 'SETTLED' },
          { value: 'SUPERSEDED', label: 'SUPERSEDED' },
        ],
      },
    ],
  },
  {
    key: 'fees-defaulters-overdue',
    pageNumber: 14,
    module: 'Fee Management',
    category: 'Fee Management',
    categoryKey: 'Fee Management',
    rbacModule: 'Fee Management',
    rbacSubModule: 'pending-reports',
    title: 'Fees — Defaulters & Overdue Installments',
    purpose: 'Identify overdue installment balances and prioritize follow-up.',
    signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
    inlineActions: [REMINDER_ACTION_DEF],
    filterSchema: [
      { key: 'asOfDate', label: 'As of date', type: 'date' },
      { key: 'commitmentDate', label: 'Commitment date', type: 'date' },
      { key: 'programId', label: 'Program', type: 'program' },
      { key: 'classId', label: 'Class', type: 'class' },
      { key: 'minOverdueDays', label: 'Min overdue days', type: 'number', defaultValue: 1, placeholder: '1' },
      { key: 'minBalance', label: 'Min balance (Rs)', type: 'number', placeholder: '0' },
      { key: 'search', label: 'Search', type: 'text', placeholder: 'Student name, roll no...' },
    ],
  },
  {
    key: 'fees-receivables-ageing',
    pageNumber: 16,
    module: 'Fee Management',
    category: 'Fee Management',
    categoryKey: 'Fee Management',
    rbacModule: 'Fee Management',
    rbacSubModule: 'reports',
    title: 'Fees — Outstanding Receivables Ageing',
    purpose: 'Summarize unpaid balances by age to support cash-flow planning.',
    signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
    filterSchema: [
      { key: 'asOfDate', label: 'As of date', type: 'date' },
      { key: 'programId', label: 'Program', type: 'program' },
      { key: 'classId', label: 'Class', type: 'class' },
    ],
  },
  {
    key: 'fees-discounts-concessions',
    pageNumber: 17,
    module: 'Fee Management',
    category: 'Fee Management',
    categoryKey: 'Fee Management',
    rbacModule: 'Fee Management',
    rbacSubModule: 'reports',
    title: 'Fees — Student Discounts',
    purpose: 'Track fee discounts applied on student challans with itemized challan-level verification.',
    signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
    filterSchema: [
      { key: 'sessionId', label: 'Academic session', type: 'session' },
      { key: 'programId', label: 'Program', type: 'program' },
      { key: 'classId', label: 'Class', type: 'class' },
      { key: 'search', label: 'Search', type: 'text', placeholder: 'Student name, roll no...' },
    ],
  },
  {
    key: 'fees-scholarships',
    pageNumber: 49,
    module: 'Fee Management',
    category: 'Fee Management',
    categoryKey: 'Fee Management',
    rbacModule: 'Fee Management',
    rbacSubModule: 'reports',
    title: 'Fees — Student Scholarships',
    purpose: 'Compare standard program tuition fees vs agreed student decided fees with trend analytics.',
    signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
    filterSchema: [
      { key: 'sessionId', label: 'Academic session', type: 'session' },
      { key: 'programId', label: 'Program', type: 'program' },
      { key: 'classId', label: 'Class', type: 'class' },
      {
        key: 'scholarshipType',
        label: 'Scholarship type',
        type: 'select',
        options: [
          { value: 'all', label: 'All Students & Scholarships' },
          { value: '100_percent', label: '100% Full Scholarship' },
          { value: 'partial', label: 'Partial Scholarship / Concession' },
        ],
      },
      { key: 'search', label: 'Search', type: 'text', placeholder: 'Student name, roll no...' },
    ],
  },
  {
    key: 'fees-cashier-reconciliation',
    pageNumber: 18,
    module: 'Fee Management',
    category: 'Fee Management',
    categoryKey: 'Fee Management',
    rbacModule: 'Fee Management',
    rbacSubModule: 'reports',
    altRbacModule: 'Finance',
    altRbacSubModule: 'closing',
    title: 'Fees — Cashier & Payment Method Reconciliation',
    purpose: 'Reconcile receipts by cashier and payment method for a selected day.',
    signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
    filterSchema: [
      { key: 'dateFrom', label: 'Date from', type: 'date' },
      { key: 'dateTo', label: 'Date to', type: 'date' },
      { key: 'cashierId', label: 'Staff / Cashier', type: 'select', options: [] },
      {
        key: 'receiptStatus',
        label: 'Receipt status',
        type: 'select',
        defaultValue: 'POSTED',
        options: [
          { value: 'POSTED', label: 'Posted receipts (active)' },
          { value: 'ALL', label: 'All receipts' },
          { value: 'VOID', label: 'Void receipts only' },
        ],
      },
    ],
  },
  {
    key: 'fees-class-wise',
    pageNumber: 50,
    module: 'Fee Management',
    category: 'Fee Management',
    categoryKey: 'Fee Management',
    rbacModule: 'Fee Management',
    rbacSubModule: 'reports',
    title: 'Fees — Class-wise Fee Report',
    purpose: 'Aggregate assessed fee, collections and outstanding balance per class and section.',
    signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
    filterSchema: [
      { key: 'sessionId', label: 'Academic session', type: 'session' },
      { key: 'programId', label: 'Program', type: 'program' },
      { key: 'classId', label: 'Class', type: 'class' },
      { key: 'sectionId', label: 'Section', type: 'section' },
    ],
  },
];

// ---------------------------------------------------------------------------
// Report Handlers
// ---------------------------------------------------------------------------

// Page 11: Fee Collection Register
async function buildCollectionRegister(query = {}, ctx = null) {
  await normalizeContext(ctx, query);
  const explicitSessId = getExplicitSessionObjectId(query);
  const { start, end, startStr, endStr } = resolveDayBounds(query.dateFrom, query.dateTo, 90);
  const programIds = new Set(toObjectIds(query.programId).map(String));
  const classIds = new Set(toObjectIds(query.classId).map(String));
  const sectionIds = new Set(toObjectIds(query.sectionId).map(String));
  const [headCtx, feeHeadOptions] = await Promise.all([
    loadFeeHeadFilterContext(query.feeHeadId),
    buildFeeHeadOptions(),
  ]);

  const dateCond = {
    $or: [
      { paidDate: { $gte: start, $lte: end } },
      { paidDate: null, createdAt: { $gte: start, $lte: end } },
    ],
  };

  const [postedRaw, voidReceiptsRaw, voidChallansRaw] = await Promise.all([
    FeePaymentReceipt.find({
      status: { $ne: 'VOID' },
      receiptType: { $nin: ['ADVANCE_SETTLEMENT', 'ARREARS_SETTLEMENT'] },
      ...dateCond,
    })
      .populate({
        path: 'studentId',
        select: 'fName lName rollNumber programId classId sectionId fatherOrguardian fatherName guardianName sessionId',
        populate: [
          { path: 'programId', select: 'name' },
          { path: 'classId', select: 'name' },
          { path: 'sectionId', select: 'name' },
          { path: 'sessionId', select: 'name' },
        ],
      })
      .populate('challanId')
      .populate('recordedBy', 'name role email')
      .sort({ paidDate: -1, createdAt: -1 })
      .lean(),
    FeePaymentReceipt.find({
      status: 'VOID',
      $or: [
        { voidedAt: { $gte: start, $lte: end } },
        { paidDate: { $gte: start, $lte: end } },
        { createdAt: { $gte: start, $lte: end } },
      ],
    })
      .populate({
        path: 'studentId',
        select: 'fName lName rollNumber programId classId sectionId fatherOrguardian fatherName guardianName sessionId',
        populate: [
          { path: 'programId', select: 'name' },
          { path: 'classId', select: 'name' },
          { path: 'sectionId', select: 'name' },
        ],
      })
      .populate('challanId')
      .sort({ voidedAt: -1, createdAt: -1 })
      .lean(),
    FeeChallan.find({
      status: 'VOID',
      updatedAt: { $gte: start, $lte: end },
    })
      .populate({
        path: 'studentId',
        select: 'fName lName rollNumber programId classId sectionId fatherOrguardian fatherName guardianName sessionId',
        populate: [
          { path: 'programId', select: 'name' },
          { path: 'classId', select: 'name' },
          { path: 'sectionId', select: 'name' },
        ],
      })
      .sort({ updatedAt: -1 })
      .lean(),
  ]);

  const matchesSession = (challan, student) => {
    if (!explicitSessId) return true;
    const chSess = challan?.sessionId?._id || challan?.sessionId;
    const stSess = student?.sessionId?._id || student?.sessionId;
    if (chSess) return String(chSess) === String(explicitSessId);
    if (stSess) return String(stSess) === String(explicitSessId);
    return false;
  };

  const searchRegex = query.search && String(query.search).trim()
    ? buildFlexibleWhitespaceRegex(query.search)
    : null;

  const matchesCommonFilters = (student, extraTexts = []) => {
    if (programIds.size > 0) {
      const pid = String(student?.programId?._id || student?.programId || '');
      if (!programIds.has(pid)) return false;
    }
    if (classIds.size > 0) {
      const cid = String(student?.classId?._id || student?.classId || '');
      if (!classIds.has(cid)) return false;
    }
    if (sectionIds.size > 0) {
      const secId = String(student?.sectionId?._id || student?.sectionId || '');
      if (!sectionIds.has(secId)) return false;
    }
    if (searchRegex) {
      const hay = [
        fullName(student),
        student?.rollNumber,
        student?.fatherOrguardian || student?.fatherName || student?.guardianName,
        student?.programId?.name,
        student?.classId?.name,
        student?.sectionId?.name,
        ...extraTexts,
      ].filter(Boolean).join(' ');
      if (!searchRegex.test(hay)) return false;
    }
    return true;
  };

  const filteredPosted = [];
  const headSummaryMap = {};
  const headCountMap = {};
  let tuitionTotalCollected = 0;
  let otherHeadsTotalCollected = 0;
  let lateFeeTotalCollected = 0;

  for (const r of postedRaw) {
    const student = r.studentId;
    const challan = r.challanId;
    if (!matchesSession(challan, student)) continue;
    if (!challanMatchesFeeHead(challan, headCtx, r)) continue;
    if (!matchesCommonFilters(student, [r.receiptNo, challan?.challanNo, r.remarks])) continue;

    const breakdownItems = getReceiptHeadBreakdown(r, challan);

    // If headCtx is specified, only include items matching the filter
    const matchingItems = headCtx
      ? breakdownItems.filter(it => isHeadMatchingFilter(it.name, headCtx))
      : breakdownItems;

    if (matchingItems.length === 0) continue;

    const receiptAmount = matchingItems.reduce((s, it) => s + Number(it.amount || 0), 0);
    filteredPosted.push({ r, student, challan, amt: receiptAmount, matchingItems });

    for (const it of matchingItems) {
      const isAbsentee = /absent/i.test(it.name);
      const keyName = isAbsentee ? 'Absentee Fine' : it.name;
      headSummaryMap[keyName] = (headSummaryMap[keyName] || 0) + it.amount;
      headCountMap[keyName] = (headCountMap[keyName] || 0) + 1;
      if (it.isTuition) tuitionTotalCollected += it.amount;
      else if (it.isFine || it.name === 'Late Fee Fine') lateFeeTotalCollected += it.amount;
      else otherHeadsTotalCollected += it.amount;
    }
  }

  const voidedReceipts = voidReceiptsRaw.filter(vr =>
    matchesSession(vr.challanId, vr.studentId) &&
    matchesCommonFilters(vr.studentId, [vr.receiptNo, vr.challanId?.challanNo, vr.voidReason])
  );
  const voidedChallans = voidChallansRaw.filter(vc =>
    matchesSession(vc, vc.studentId) &&
    matchesCommonFilters(vc.studentId, [vc.challanNo, vc.remarks])
  );

  // Discover all system heads (Tuition Fee + active FeeHeads in DB + Late Fee Fine + heads from receipts)
  const allSystemHeads = new Set(['Tuition Fee']);
  let dbHeads = [];
  if (mongoose.connection.readyState === 1 || Object.prototype.hasOwnProperty.call(FeeHead, 'find')) {
    dbHeads = await FeeHead.find({ status: { $ne: 'INACTIVE' } })
      .select('_id name isTuition amount')
      .sort({ name: 1 })
      .lean();
    dbHeads.forEach(h => {
      if (h.name && !/tuition/i.test(h.name)) {
        const normName = /absent/i.test(h.name) ? 'Absentee Fine' : h.name;
        allSystemHeads.add(normName);
      }
    });
  }
  allSystemHeads.add('Late Fee Fine');
  Object.keys(headSummaryMap).forEach(name => {
    if (name === 'Arrears Settled') return;
    const normName = /absent/i.test(name) ? 'Absentee Fine' : name;
    allSystemHeads.add(normName);
  });

  const candidateHeads = Array.from(allSystemHeads).filter(name => isHeadMatchingFilter(name, headCtx));

  candidateHeads.sort((a, b) => {
    const amtA = headSummaryMap[a] || 0;
    const amtB = headSummaryMap[b] || 0;
    if (amtB !== amtA) return amtB - amtA;
    if (a === 'Tuition Fee') return -1;
    if (b === 'Tuition Fee') return 1;
    return a.localeCompare(b);
  });

  const totalCollected = candidateHeads.reduce((s, h) => s + (headSummaryMap[h] || 0), 0);
  const receiptCount = filteredPosted.length;
  const avgReceipt = receiptCount > 0 ? Math.round(totalCollected / receiptCount) : 0;
  const voidedExcludedCount = voidedReceipts.length;

  const headBreakdownRows = candidateHeads.map((headName, idx) => {
    const sumAmt = headSummaryMap[headName] || 0;
    const count = headCountMap[headName] || 0;
    const pct = totalCollected > 0 ? ((sumAmt / totalCollected) * 100).toFixed(1) : '0.0';
    return {
      id: `head-${idx}`,
      headName,
      collected: formatRs(sumAmt),
      receipts: formatNum(count),
      pct: `${pct}%`,
      _raw: {
        headName,
        collected: sumAmt,
        receipts: count,
      },
    };
  });

  const columns = [
    { key: 'headName', label: 'Fee Head / Category', align: 'left' },
    { key: 'collected', label: 'Amount Collected (Rs)', align: 'right' },
    { key: 'pct', label: '% of Collection', align: 'right' },
  ];

  const rows = headBreakdownRows;

  const totalsRow = {
    headName: 'TOTAL',
    collected: formatRs(totalCollected),
    pct: '100%',
  };

  const secondaryTables = [];

  const chartData = candidateHeads.map(headName => ({
    name: headName,
    value: headSummaryMap[headName] || 0,
  }));

  const charts = chartData.length > 0
    ? [{
        type: 'bar',
        title: 'Collection by Fee Head',
        xKey: 'name',
        dataKey: 'value',
        data: chartData,
        height: 260,
      }]
    : [];

  const allCandidateHeads = Array.from(allSystemHeads);
  allCandidateHeads.sort((a, b) => {
    const amtA = headSummaryMap[a] || 0;
    const amtB = headSummaryMap[b] || 0;
    if (amtB !== amtA) return amtB - amtA;
    if (a === 'Tuition Fee') return -1;
    if (b === 'Tuition Fee') return 1;
    return a.localeCompare(b);
  });

  const dynamicFeeHeadOptions = [
    { value: 'all', label: 'All Fee Heads' },
    { value: 'tuition', label: 'Tuition Fee' },
  ];

  allCandidateHeads.forEach(headName => {
    if (headName === 'Tuition Fee' || headName === 'Late Fee Fine') return;
    const dbMatch = (dbHeads || []).find(dh => dh.name.trim().toLowerCase() === headName.trim().toLowerCase());
    const val = dbMatch ? String(dbMatch._id) : (/absent/i.test(headName) ? 'absentee' : headName);
    const amt = dbMatch?.amount || 0;
    dynamicFeeHeadOptions.push({
      value: val,
      label: headName,
      amount: amt > 0 ? formatRs(amt) : undefined,
    });
  });

  dynamicFeeHeadOptions.push({
    value: 'late_fee',
    label: 'Late Fee Fine',
  });

  const selectedFilters = await getFilterLabels(query, [
    { label: 'Date Range', value: `${startStr} to ${endStr}` },
    ...(headCtx ? [{ label: 'Fee Head', value: headCtx.labels.join(', ') }] : []),
    ...(query.search ? [{ label: 'Search', value: String(query.search).trim() }] : []),
  ]);

  const topHead = chartData.sort((a, b) => b.value - a.value)[0];
  const insightMsg = receiptCount === 0
    ? `No posted fee receipts recorded between ${startStr} and ${endStr}.`
    : `Collected ${formatRs(totalCollected)} across ${formatNum(receiptCount)} receipt(s) (Tuition: ${formatRs(tuitionTotalCollected)} • Heads: ${formatRs(otherHeadsTotalCollected)} • Late Fees: ${formatRs(lateFeeTotalCollected)}).${topHead ? ` Top head: ${topHead.name} (${formatRs(topHead.value)}).` : ''}`;

  return {
    signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
    selectedFilters,
    kpis: [
      { key: 'collected', label: 'Total collection', value: formatRs(totalCollected), rawValue: totalCollected },
      { key: 'tuitionCollected', label: 'Tuition fee', value: formatRs(tuitionTotalCollected), rawValue: tuitionTotalCollected },
      { key: 'headsCollected', label: 'Fee heads', value: formatRs(otherHeadsTotalCollected), rawValue: otherHeadsTotalCollected },
      { key: 'lateFeeCollected', label: 'Late fee fines', value: formatRs(lateFeeTotalCollected), rawValue: lateFeeTotalCollected },
      { key: 'receipts', label: 'Receipts count', value: formatNum(receiptCount), rawValue: receiptCount },
      { key: 'averageReceipt', label: 'Average receipt', value: formatRs(avgReceipt), rawValue: avgReceipt },
      { key: 'voidedExcluded', label: 'Voided receipts excluded', value: formatNum(voidedExcludedCount), rawValue: voidedExcludedCount },
    ],
    tableTitle: 'Head-wise Fee Collection Breakdown',
    columns,
    rows,
    totalsRow,
    secondaryTables,
    charts,
    insight: {
      severity: voidedReceipts.length > 0 ? 'warning' : 'info',
      message: insightMsg,
    },
    rawExtra: {
      filterOptions: { feeHeadId: dynamicFeeHeadOptions },
      totalCollected,
      tuitionTotalCollected,
      otherHeadsTotalCollected,
      lateFeeTotalCollected,
      receiptCount,
      avgReceipt,
      voidedExcludedCount,
      voidedChallansCount: voidedChallans.length,
    },
  };
}

// Page 12: Individual Student Fee Ledger
async function buildStudentLedger(query = {}, ctx = null) {
  await normalizeContext(ctx, query);
  const explicitSessId = getExplicitSessionObjectId(query);

  const columns = [
    { key: 'date', label: 'Date', align: 'left' },
    { key: 'transaction', label: 'Transaction / Description', align: 'left' },
    { key: 'installment', label: 'Installment', align: 'left' },
    { key: 'debit', label: 'Debit / billed', align: 'right' },
    { key: 'credit', label: 'Credit / paid', align: 'right' },
    { key: 'balance', label: 'Balance', align: 'right' },
  ];

  // If no student is searched/selected, prompt the user rather than auto-selecting
  if (!query.studentId || !String(query.studentId).trim()) {
    return {
      selectedFilters: [],
      kpis: [
        { key: 'totalBilled', label: 'Total billed', value: '—', rawValue: 0 },
        { key: 'approvedConcession', label: 'Approved concession', value: '—', rawValue: 0 },
        { key: 'paid', label: 'Paid', value: '—', rawValue: 0 },
        { key: 'outstanding', label: 'Outstanding', value: '—', rawValue: 0 },
      ],
      columns,
      rows: [],
      totalsRow: null,
      secondaryTables: [],
      charts: [],
      insight: {
        severity: 'info',
        message: 'Please search and select a student above to generate their comprehensive fee ledger.',
      },
      rawExtra: { openingBalance: 0, totalCharges: 0, totalCredits: 0, closingBalance: 0, studentSelected: false },
    };
  }

  let student = null;
  if (mongoose.Types.ObjectId.isValid(query.studentId)) {
    student = await Student.findById(query.studentId)
      .populate('programId', 'name')
      .populate('classId', 'name')
      .populate('sectionId', 'name')
      .populate('sessionId', 'name')
      .lean();
  }
  if (!student) {
    const cond = buildStudentSearchCondition(query.studentId);
    if (cond) {
      student = await Student.findOne(cond)
        .populate('programId', 'name')
        .populate('classId', 'name')
        .populate('sectionId', 'name')
        .populate('sessionId', 'name')
        .lean();
    }
  }

  if (!student) {
    return {
      selectedFilters: [],
      kpis: [
        { key: 'totalBilled', label: 'Total billed', value: formatRs(0), rawValue: 0 },
        { key: 'approvedConcession', label: 'Approved concession', value: formatRs(0), rawValue: 0 },
        { key: 'paid', label: 'Paid', value: formatRs(0), rawValue: 0 },
        { key: 'outstanding', label: 'Outstanding', value: formatRs(0), rawValue: 0 },
      ],
      columns,
      rows: [],
      totalsRow: null,
      secondaryTables: [],
      charts: [],
      insight: { severity: 'warning', message: `No student record found matching "${query.studentId}".` },
      rawExtra: { openingBalance: 0, totalCharges: 0, totalCredits: 0, closingBalance: 0 },
    };
  }

  const sid = student._id;
  const challanSessionCond = explicitSessId
    ? { $or: [{ sessionId: explicitSessId }, { sessionId: null }, { sessionId: { $exists: false } }] }
    : {};

  const isDbLive = mongoose.connection.readyState === 1;
  const [allChallans, extraChallans, hostelRegistrations, concessionReqs, refundedCredits] = await Promise.all([
    FeeChallan.find({ studentId: sid, ...challanSessionCond })
      .populate('challanHeads.headId', 'name isTuition')
      .populate('supersededBy', 'challanNo')
      .sort({ createdAt: 1 })
      .lean(),
    (isDbLive || Object.prototype.hasOwnProperty.call(ExtraChallan, 'find'))
      ? ExtraChallan.find({ studentId: sid, status: { $nin: ['VOID'] } }).sort({ createdAt: 1 }).lean().catch(() => [])
      : Promise.resolve([]),
    (isDbLive || Object.prototype.hasOwnProperty.call(HostelRegistration, 'find'))
      ? HostelRegistration.find({ studentId: sid }).select('_id').lean().catch(() => [])
      : Promise.resolve([]),
    (isDbLive || Object.prototype.hasOwnProperty.call(FeeConcessionRequest, 'find'))
      ? FeeConcessionRequest.find({
          studentId: sid,
          ...(explicitSessId ? { $or: [{ sessionId: explicitSessId }, { sessionId: null }] } : {}),
        })
          .populate('approvedBy', 'name')
          .sort({ createdAt: 1 })
          .lean()
          .catch(() => [])
      : Promise.resolve([]),
    (isDbLive || Object.prototype.hasOwnProperty.call(StudentCreditLedger, 'find'))
      ? StudentCreditLedger.find({ studentId: sid, status: 'REFUNDED' }).sort({ updatedAt: 1 }).lean().catch(() => [])
      : Promise.resolve([]),
  ]);

  const regIds = (hostelRegistrations || []).map(r => r._id);
  const hostelChallans = regIds.length > 0 && (isDbLive || Object.prototype.hasOwnProperty.call(HostelChallan, 'find'))
    ? await HostelChallan.find({
        $or: [
          { registrationId: { $in: regIds } },
          { hostelRegistrationId: { $in: regIds } },
        ],
        status: { $ne: 'VOID' },
      }).sort({ dueDate: 1 }).lean().catch(() => [])
    : [];

  // All regular non-void challans (including ACTIVE, SETTLED, and SUPERSEDED)
  const regularChallans = allChallans.filter(c => String(c.status || '').toUpperCase() !== 'VOID');
  const regularChallanIds = new Set(regularChallans.map(c => String(c._id)));
  const extraIds = extraChallans.map(ec => ec._id);

  // Fetch all payment receipts (including DIRECT, ADVANCE_SETTLEMENT, and ARREARS_SETTLEMENT)
  const receipts = (isDbLive || Object.prototype.hasOwnProperty.call(FeePaymentReceipt, 'find'))
    ? await FeePaymentReceipt.find({
        status: { $ne: 'VOID' },
        $or: [
          { studentId: sid },
          ...(regularChallans.length ? [{ challanId: { $in: regularChallans.map(c => c._id) } }] : []),
          ...(extraIds.length ? [{ challanId: { $in: extraIds } }] : []),
        ],
      })
        .populate('challanId')
        .sort({ paidDate: 1, createdAt: 1 })
        .lean()
        .catch(() => [])
    : [];

  // Order regular challans ascending by installment number, then date
  regularChallans.sort((a, b) => {
    const ia = a.installmentNumber != null && !Number.isNaN(Number(a.installmentNumber)) ? Number(a.installmentNumber) : 999;
    const ib = b.installmentNumber != null && !Number.isNaN(Number(b.installmentNumber)) ? Number(b.installmentNumber) : 999;
    if (ia !== ib) return ia - ib;
    const da = a.dueDate ? new Date(a.dueDate).getTime() : (a.createdAt ? new Date(a.createdAt).getTime() : 0);
    const db = b.dueDate ? new Date(b.dueDate).getTime() : (b.createdAt ? new Date(b.createdAt).getTime() : 0);
    return da - db;
  });

  const entries = [];
  let totalChallanDiscountCredits = 0;
  const receiptsByChallan = new Map();
  for (const r of receipts) {
    const chId = String(r.challanId?._id || r.challanId || '');
    if (chId) {
      if (!receiptsByChallan.has(chId)) receiptsByChallan.set(chId, []);
      receiptsByChallan.get(chId).push(r);
    }
  }

  // 1. Regular Tuition Challans & Ordered Receipts
  for (const ch of regularChallans) {
    const chIdStr = String(ch._id);
    const base = Number(ch.basePayable ?? ch.amount ?? 0);
    const rawHeads = Array.isArray(ch.challanHeads)
      ? ch.challanHeads
      : (Array.isArray(ch.selectedHeads) ? ch.selectedHeads : []);
    const hasAbsenteeInHeads = rawHeads.some(h => (h?.name || '').toLowerCase().includes('absent'));
    const totalHeads = Number(ch.headsAmount ?? rawHeads.reduce((s, h) => s + Number(h?.amount || 0), 0));
    
    // Deduplicate absentee fine: if already represented inside headsAmount / challanHeads, do not add it again!
    const absentee = hasAbsenteeInHeads ? 0 : Number(ch.absenteeFineAmount || 0);
    const displayedAbsentee = Number(ch.absenteeFineAmount || 0) || (hasAbsenteeInHeads ? Number(rawHeads.find(h => (h?.name || '').toLowerCase().includes('absent'))?.amount || 0) : 0);
    const late = Number(ch.lateFeeAmount ?? ch.fineAmount ?? 0);

    // Arrears already debited on prior regular challans must not be debited again
    let unbilledOpeningArrears = 0;
    if (Array.isArray(ch.arrearAllocations) && ch.arrearAllocations.length > 0) {
      for (const alloc of ch.arrearAllocations) {
        const srcId = alloc.sourceChallanId ? String(alloc.sourceChallanId) : '';
        const srcInstNum = alloc.sourceInstallmentNumber;
        const alreadyBilled = (srcId && regularChallanIds.has(srcId)) ||
          (srcInstNum != null && regularChallans.some(c => Number(c.installmentNumber) === Number(srcInstNum)));
        if (!alreadyBilled) {
          unbilledOpeningArrears += Number(alloc.amountCarriedForward || 0);
        }
      }
    } else if (Number(ch.arrearsAmount || 0) > 0) {
      const supersedesAny = Array.isArray(ch.supersedes) && ch.supersedes.some(id => regularChallanIds.has(String(id)));
      const hasPriorChallans = regularChallans.some(c =>
        String(c._id) !== chIdStr && (
          (c.installmentNumber != null && ch.installmentNumber != null && Number(c.installmentNumber) < Number(ch.installmentNumber)) ||
          (new Date(c.createdAt).getTime() < new Date(ch.createdAt).getTime())
        )
      );
      if (!supersedesAny && !hasPriorChallans) {
        unbilledOpeningArrears = Number(ch.arrearsAmount || 0);
      }
    }

    const debitAmt = Math.max(0, base + totalHeads + late + absentee + unbilledOpeningArrears);
    const instLabel = ch.installmentNumber != null
      ? `Inst #${ch.installmentNumber}${ch.month ? ` (${ch.month})` : ''}`
      : (ch.month || 'Challan');

    const chReceipts = receiptsByChallan.get(chIdStr) || [];
    let chargeDate = ch.createdAt || ch.dueDate || new Date();
    if (ch.dueDate && new Date(chargeDate) > new Date(ch.dueDate)) {
      chargeDate = ch.dueDate;
    }
    const minReceiptDate = chReceipts.length
      ? Math.min(...chReceipts.map(r => new Date(r.paidDate || r.createdAt || Date.now()).getTime()))
      : null;
    if (minReceiptDate && minReceiptDate < new Date(chargeDate).getTime()) {
      chargeDate = new Date(minReceiptDate);
    }

    const chStatus = String(ch.status || '').toUpperCase();
    const isSuperseded = chStatus === 'SUPERSEDED';
    const settledIn = ch.settledByChallanNo ||
      ch.settledByChallanNumber ||
      (allChallans.find(other => String(other._id) === String(ch.supersededBy?._id || ch.supersededBy))?.challanNo) ||
      ch.supersededBy?.challanNo ||
      ch.supersededBy?.challanNumber ||
      '';

    let txDesc = `Challan #${ch.challanNo}${late > 0 ? ` (incl. Rs ${Math.round(late)} late fee)` : ''}${displayedAbsentee > 0 ? ` (incl. Rs ${Math.round(displayedAbsentee)} absentee fine)` : ''}`;
    if (isSuperseded) {
      txDesc += settledIn ? ` [Superseded via #${settledIn}]` : ' [Superseded]';
    }

    if (debitAmt > 0) {
      entries.push({
        dt: new Date(chargeDate),
        order: 1,
        kind: 'CHARGE',
        transaction: txDesc,
        installment: instLabel,
        debit: debitAmt,
        credit: 0,
      });
    }

    const disc = Number(ch.discountAmount ?? ch.discount ?? 0);
    if (disc > 0) {
      totalChallanDiscountCredits += disc;
      entries.push({
        dt: new Date(chargeDate),
        order: 2,
        kind: 'CONCESSION',
        transaction: ch.isScholarship100
          ? `100% Scholarship — Challan #${ch.challanNo}`
          : `Challan Discount / Waiver — #${ch.challanNo}`,
        installment: instLabel,
        debit: 0,
        credit: disc,
      });
    }

    // Receipts specifically paying this challan
    let chReceiptSum = 0;
    for (const r of chReceipts) {
      const rAmt = Number(r.amountPaid || 0);
      if (rAmt <= 0) continue;
      chReceiptSum += rAmt;

      let typeTag = '[DIRECT]';
      if (r.receiptType === 'ADVANCE_SETTLEMENT' || (Number(r.advanceCreditUsed || 0) > 0 && !r.amountPaid)) {
        typeTag = '[ADVANCE]';
      } else if (r.receiptType === 'ARREARS_SETTLEMENT' || Number(r.settledViaArrearsAmount || 0) > 0) {
        typeTag = '[SETTLED]';
      }

      entries.push({
        dt: new Date(r.paidDate || r.createdAt || new Date()),
        order: 3,
        kind: 'PAYMENT',
        transaction: `Payment Receipt #${r.receiptNo} ${typeTag} (${r.paymentMode || 'Cash'})`,
        installment: instLabel,
        debit: 0,
        credit: rAmt,
      });
    }

    // Direct payment recorded on challan doc if receipts are not separately emitted
    const paidAmt = Number(ch.paidAmount || 0);
    const gap = paidAmt - chReceiptSum;
    if (gap > 0.5) {
      entries.push({
        dt: new Date(ch.paidDate || ch.updatedAt || ch.createdAt || new Date()),
        order: 3,
        kind: 'PAYMENT',
        transaction: `Direct Challan Payment [DIRECT] (${ch.paymentMode || ch.paidBy || 'Cash'}) — #${ch.challanNo}`,
        installment: instLabel,
        debit: 0,
        credit: gap,
      });
    }
  }

  // 2. Approved standalone concessions (not on challan)
  const pendingConcessions = [];
  const rejectedConcessions = [];
  for (const cr of concessionReqs) {
    const st = String(cr.status || 'PENDING').toUpperCase();
    if (st === 'PENDING') {
      pendingConcessions.push(cr);
      continue;
    }
    if (st === 'REJECTED') {
      rejectedConcessions.push(cr);
      continue;
    }
    if (st === 'APPROVED') {
      const amt = Number(cr.amount || 0);
      if (
        student.isScholarship100 &&
        cr.concessionType === 'SCHOLARSHIP' &&
        totalChallanDiscountCredits > 0 &&
        Math.abs(totalChallanDiscountCredits - amt) < 1
      ) {
        continue;
      }
      if (amt > 0) {
        entries.push({
          dt: new Date(cr.approvedAt || cr.updatedAt || cr.createdAt || new Date()),
          order: 2,
          kind: 'CONCESSION',
          transaction: `Approved Concession (${cr.concessionType})${cr.reason ? ` — ${cr.reason}` : ''}`,
          installment: 'Waiver / Concession',
          debit: 0,
          credit: amt,
        });
      }
    }
  }

  // 3. Unlinked / orphan student receipts not tied to regular challans
  for (const r of receipts) {
    const chId = String(r.challanId?._id || r.challanId || '');
    if (!chId || (!regularChallanIds.has(chId) && !extraIds.some(eid => String(eid) === chId))) {
      const rAmt = Number(r.amountPaid || 0);
      if (rAmt <= 0) continue;
      let typeTag = '[DIRECT]';
      if (r.receiptType === 'ADVANCE_SETTLEMENT') typeTag = '[ADVANCE]';
      else if (r.receiptType === 'ARREARS_SETTLEMENT') typeTag = '[SETTLED]';

      entries.push({
        dt: new Date(r.paidDate || r.createdAt || new Date()),
        order: 3,
        kind: 'PAYMENT',
        transaction: `Direct Student Receipt #${r.receiptNo} ${typeTag} (${r.paymentMode || 'Cash'})`,
        installment: 'Direct Receipt',
        debit: 0,
        credit: rAmt,
      });
    }
  }

  // 4. StudentCreditLedger refunds
  for (const cl of refundedCredits) {
    const allocatedSum = (cl.allocations || []).reduce((s, a) => s + Number(a.amountApplied || 0), 0);
    const refundAmt = Number(cl.remainingAmount > 0 ? cl.remainingAmount : Math.max(0, Number(cl.amount || 0) - allocatedSum));
    if (refundAmt > 0) {
      entries.push({
        dt: new Date(cl.updatedAt || cl.createdAt || new Date()),
        order: 4,
        kind: 'REFUND',
        transaction: `Credit Refund Issued${cl.sourceChallanNo ? ` (Ref Challan #${cl.sourceChallanNo})` : ''}${cl.notes ? ` — ${cl.notes}` : ''}`,
        installment: 'Refund',
        debit: refundAmt,
        credit: 0,
      });
    }
  }

  let runningBalance = 0;
  let totalCharges = 0;
  let totalCredits = 0;
  let totalFeeBilled = 0;
  let totalConcession = 0;
  let totalPaid = 0;
  let totalRefunded = 0;

  const rows = entries.map((e, idx) => {
    runningBalance += e.debit - e.credit;
    totalCharges += e.debit;
    totalCredits += e.credit;
    if (e.kind === 'CHARGE') totalFeeBilled += e.debit;
    else if (e.kind === 'REFUND') totalRefunded += e.debit;
    else if (e.kind === 'CONCESSION') totalConcession += e.credit;
    else if (e.kind === 'PAYMENT') totalPaid += e.credit;

    return {
      id: `row-${idx}`,
      date: formatDate(e.dt),
      transaction: e.transaction,
      installment: e.installment,
      debit: e.debit > 0 ? formatRs(e.debit) : '—',
      credit: e.credit > 0 ? formatRs(e.credit) : '—',
      balance: formatRs(runningBalance),
      _raw: { debit: e.debit, credit: e.credit, balance: runningBalance, kind: e.kind },
    };
  });

  const closingBalance = totalCharges - totalCredits;

  const totalsRow = {
    date: '',
    transaction: `Closing Balance — ${buildStudentDisplayName(student)}`,
    installment: '',
    debit: formatRs(totalCharges),
    credit: formatRs(totalCredits),
    balance: formatRs(closingBalance),
  };

  // Section: Installment Plan Schedule Table
  let totalPlanAgreed = 0;
  let totalPlanDiscount = 0;
  let totalPlanPaid = 0;
  let totalPlanBalance = 0;
  let genChallansCount = 0;
  let ungenChallansCount = 0;

  const installmentRows = (student.installments || []).map((inst, idx) => {
    // Find matching candidate challans from regularChallans (all non-void regular challans)
    const candidates = regularChallans.filter(c =>
      (c.installmentNumber != null && Number(c.installmentNumber) === Number(inst.installmentNumber)) ||
      (inst._id && String(c.installmentId || '') === String(inst._id)) ||
      (c.month && inst.month && c.month.trim().toLowerCase() === inst.month.trim().toLowerCase())
    );

    // Prefer active / non-superseded candidate, else fallback to latest candidate
    const ch = candidates.find(c => !['SUPERSEDED', 'VOID'].includes(String(c.status || '').toUpperCase())) ||
      candidates[candidates.length - 1];

    const agreedAmt = Number(inst.amount || 0);
    const chStatus = ch ? String(ch.status || '').toUpperCase() : '';
    const isSuperseded = chStatus === 'SUPERSEDED';
    const isSettled = chStatus === 'SETTLED';

    const directPaid = ch ? Number(ch.paidAmount || 0) : Number(inst.paidAmount || 0);
    const settledArrears = ch ? Number(ch.settledViaArrearsAmount ?? ch.settledAmount ?? 0) : 0;
    const effectiveSettledArrears = settledArrears > 0 
      ? settledArrears 
      : (isSettled ? Math.max(0, (ch.netPayable || ch.totalAmount || 0) - directPaid) : 0);
    const totalEffective = isSettled ? (directPaid + effectiveSettledArrears) : directPaid;
    const netDue = ch ? Number(ch.netPayable ?? ch.totalAmount ?? agreedAmt) : agreedAmt;

    let instDiscount = 0;
    if (student.isScholarship100 || inst.isScholarship100 || ch?.isScholarship100) {
      instDiscount = agreedAmt;
    } else {
      const rawDisc = Number(ch ? (ch.discountAmount ?? ch.discount) : (inst.discountAmount ?? inst.discount)) || 0;
      instDiscount = Math.min(agreedAmt, rawDisc);
    }

    // Debt of superseded/settled challans is rolled forward into subsequent challans; ungenerated show agreed tuition
    const bal = (isSuperseded || isSettled || student.isScholarship100 || instDiscount >= agreedAmt)
      ? 0
      : (ch ? Math.max(0, netDue - directPaid) : Math.max(0, agreedAmt - instDiscount - directPaid));

    let st = 'PENDING';
    let paidDisplay = formatRs(directPaid);

    if (ch) {
      const settledIn = ch.settledByChallanNo ||
        ch.settledByChallanNumber ||
        (allChallans.find(other => String(other._id) === String(ch.supersededBy?._id || ch.supersededBy))?.challanNo) ||
        ch.supersededBy?.challanNo ||
        ch.supersededBy?.challanNumber ||
        '';

      if (isSuperseded) {
        st = settledIn ? `SUPERSEDED (via #${settledIn})` : 'SUPERSEDED';
        paidDisplay = formatRs(directPaid);
      } else if (isSettled) {
        st = settledIn ? `SETTLED (via #${settledIn})` : 'SETTLED';
        paidDisplay = effectiveSettledArrears > 0
          ? `${formatRs(totalEffective)}\nDirect: ${formatRs(directPaid)} | Settled: ${formatRs(effectiveSettledArrears)}`
          : formatRs(directPaid);
      } else if (student.isScholarship100 || instDiscount >= agreedAmt) {
        st = 'PAID';
      } else {
        st = ch.status || (directPaid >= netDue ? 'PAID' : (directPaid > 0 ? 'PARTIAL' : 'PENDING'));
        if (Number(ch.excessCreditGenerated || 0) > 0 || (directPaid > netDue && netDue > 0)) {
          paidDisplay = `${formatRs(directPaid)} (Overpaid)`;
        }
      }
    } else {
      if (student.isScholarship100 || instDiscount >= agreedAmt) {
        st = 'PAID';
      } else {
        st = directPaid >= agreedAmt ? 'PAID' : (directPaid > 0 ? 'PARTIAL' : (inst.status || 'PENDING'));
      }
    }

    totalPlanAgreed += agreedAmt;
    totalPlanDiscount += instDiscount;
    totalPlanPaid += directPaid;
    totalPlanBalance += bal;
    if (ch) genChallansCount += 1;
    else ungenChallansCount += 1;

    return {
      installmentNo: `Inst #${inst.installmentNumber || (idx + 1)}`,
      dueDate: formatDate(inst.dueDate),
      month: inst.month || '—',
      agreedAmount: formatRs(agreedAmt),
      discount: formatRs(instDiscount),
      challanStatus: ch ? `Generated (#${ch.challanNo})` : 'Not Generated',
      paidAmount: paidDisplay,
      balance: formatRs(bal),
      status: st,
    };
  });

  const installmentTotalsRow = {
    installmentNo: 'Decided Fee Total',
    dueDate: '—',
    month: `${installmentRows.length} installment(s)`,
    agreedAmount: formatRs(totalPlanAgreed),
    discount: formatRs(totalPlanDiscount),
    challanStatus: `${genChallansCount} gen / ${ungenChallansCount} ungen`,
    paidAmount: formatRs(totalPlanPaid),
    balance: formatRs(totalPlanBalance),
    status: totalPlanBalance === 0 ? 'CLEARED' : 'OUTSTANDING',
  };

  // Section: Session Fee Breakdown & Standing Analytics
  // 1. Separate non-absentee fee heads from absentee fines in assessed charges across all regular challans
  let regularHeadsBilled = 0;
  let absenteeBilled = 0;
  for (const ch of regularChallans) {
    const rawHeads = Array.isArray(ch.challanHeads) ? ch.challanHeads : (Array.isArray(ch.selectedHeads) ? ch.selectedHeads : []);
    let chAbsentee = Number(ch.absenteeFineAmount || 0);
    let chRegularHeads = 0;

    if (rawHeads.length > 0) {
      for (const h of rawHeads) {
        const hAmt = Number(h?.amount || 0);
        if ((h?.name || '').toLowerCase().includes('absent')) {
          chAbsentee = Math.max(chAbsentee, hAmt);
        } else {
          chRegularHeads += hAmt;
        }
      }
    } else {
      const totHeads = Number(ch.headsAmount || 0);
      chRegularHeads = Math.max(0, totHeads - chAbsentee);
    }
    regularHeadsBilled += chRegularHeads;
    absenteeBilled += chAbsentee;
  }

  const tuitionBilled = regularChallans.reduce((s, c) => s + Number(c.basePayable ?? c.amount ?? 0), 0);
  const lateBilled = regularChallans.reduce((s, c) => s + Number(c.lateFeeAmount ?? c.fineAmount ?? 0), 0);
  const discBilled = totalConcession;

  // 2. Cascade payments according to accounting priority: Late fee fines -> Fee heads -> Absentee fines -> Tuition
  const latePaid = Math.min(lateBilled, totalPaid);
  const rem1 = Math.max(0, totalPaid - latePaid);
  const headsPaid = Math.min(regularHeadsBilled, rem1);
  const rem2 = Math.max(0, rem1 - headsPaid);
  const absenteePaid = Math.min(absenteeBilled, rem2);
  const rem3 = Math.max(0, rem2 - absenteePaid);
  const tuitionPaid = Math.min(tuitionBilled, rem3);

  const assessedTuition = tuitionBilled > 0
    ? tuitionBilled
    : (student.isScholarship100 ? Number(student.tuitionFee || 0) : 0);
  const challanDiscounts = regularChallans.reduce((s, c) => s + Number(c.discountAmount ?? c.discount ?? 0), 0);
  const tuitionDiscount = student.isScholarship100
    ? assessedTuition
    : Math.min(assessedTuition, Math.max(challanDiscounts, discBilled));
  const tuitionPending = student.isScholarship100
    ? 0
    : Math.max(0, assessedTuition - tuitionDiscount - tuitionPaid);

  let tuitionStatus = 'Pending';
  if (student.isScholarship100) {
    tuitionStatus = '100% Scholarship';
  } else if (tuitionPaid + tuitionDiscount >= assessedTuition && assessedTuition > 0) {
    tuitionStatus = 'Fully Settled';
  } else if (tuitionPaid > 0) {
    tuitionStatus = 'Partially Paid';
  } else if (assessedTuition === 0) {
    tuitionStatus = 'None';
  } else {
    tuitionStatus = 'Pending';
  }

  const headsPending = Math.max(0, regularHeadsBilled - headsPaid);
  const headsStatus = headsPaid >= regularHeadsBilled
    ? (regularHeadsBilled === 0 ? 'None' : 'Cleared')
    : (headsPaid > 0 ? 'Partially Paid' : 'Pending');

  const latePending = Math.max(0, lateBilled - latePaid);
  const lateStatus = latePaid >= lateBilled
    ? (lateBilled === 0 ? 'None' : 'Cleared')
    : 'Unpaid';

  const absenteePending = Math.max(0, absenteeBilled - absenteePaid);
  const absenteeStatus = absenteePaid >= absenteeBilled
    ? (absenteeBilled === 0 ? 'None' : 'Cleared')
    : 'Unpaid';

  const effectiveConcession = student.isScholarship100 ? tuitionDiscount : discBilled;

  const analyticsRows = [
    {
      category: 'Tuition Fee (Agreed Package)',
      totalAmount: formatRs(assessedTuition),
      discount: formatRs(tuitionDiscount),
      paidAmount: formatRs(tuitionPaid),
      pendingAmount: formatRs(tuitionPending),
      status: tuitionStatus,
    },
    {
      category: 'Fee Heads (Admission, Allied, Lab, etc.)',
      totalAmount: formatRs(regularHeadsBilled),
      discount: formatRs(0),
      paidAmount: formatRs(headsPaid),
      pendingAmount: formatRs(headsPending),
      status: headsStatus,
    },
    {
      category: 'Late Fee Fines',
      totalAmount: formatRs(lateBilled),
      discount: formatRs(0),
      paidAmount: formatRs(latePaid),
      pendingAmount: formatRs(latePending),
      status: lateStatus,
    },
    {
      category: 'Absentee Fines',
      totalAmount: formatRs(absenteeBilled),
      discount: formatRs(0),
      paidAmount: formatRs(absenteePaid),
      pendingAmount: formatRs(absenteePending),
      status: absenteeStatus,
    },
    {
      category: 'Approved Concessions & Waivers',
      totalAmount: formatRs(effectiveConcession),
      discount: formatRs(effectiveConcession),
      paidAmount: formatRs(effectiveConcession),
      pendingAmount: formatRs(0),
      status: student.isScholarship100 ? '100% Scholarship (Deducted)' : 'Deducted from Ledger',
    },
  ];

  const totalAssessedSum = assessedTuition + regularHeadsBilled + lateBilled + absenteeBilled;
  const totalDiscountSum = tuitionDiscount;
  const totalPaidSum = tuitionPaid + headsPaid + latePaid + absenteePaid;
  const totalPendingSum = student.isScholarship100
    ? Math.max(0, headsPending + latePending + absenteePending)
    : Math.max(0, totalAssessedSum - totalDiscountSum - totalPaidSum);

  const analyticsTotalsRow = {
    category: 'TOTAL',
    totalAmount: formatRs(totalAssessedSum),
    discount: formatRs(totalDiscountSum),
    paidAmount: formatRs(totalPaidSum),
    pendingAmount: formatRs(totalPendingSum),
    status: totalPendingSum === 0 ? 'CLEARED' : (totalPaidSum > 0 || totalDiscountSum > 0 ? 'PARTIAL' : 'OUTSTANDING'),
  };

  // Section: Extra Fee Challans & Payments
  const extraChallanRows = extraChallans.map(ec => {
    const chAmt = Number(ec.amount || 0);
    const ecLate = Number(ec.lateFeeFine || 0);
    const ecDisc = Number(ec.discount || 0);
    const ecPaid = Number(ec.paidAmount || 0);
    const ecTotal = chAmt + ecLate - ecDisc;
    const ecBal = Math.max(0, ecTotal - ecPaid);
    const headNames = (ec.heads || []).map(h => h.name || h.headName).filter(Boolean).join(', ') || ec.remarks || 'Extra Challan';

    return {
      challanNo: ec.challanNo,
      date: formatDate(ec.dueDate || ec.createdAt),
      purpose: headNames,
      amountBilled: formatRs(chAmt + ecLate),
      discount: formatRs(ecDisc),
      amountPaid: formatRs(ecPaid),
      balance: formatRs(ecBal),
      status: ec.status || (ecPaid >= ecTotal ? 'PAID' : (ecPaid > 0 ? 'PARTIAL' : 'PENDING')),
    };
  });

  // Section: Hostel Fee Challans & Payments
  const hostelChallanRows = hostelChallans.map(hc => {
    const hFee = Number(hc.hostelFee ?? hc.amount ?? 0);
    const headsSum = (hc.heads || []).reduce((s, h) => s + Number(h.amount || 0), 0);
    const totDue = Number(hc.totalAmount ?? (hFee + headsSum));
    const paid = Number(hc.paidAmount || 0);
    const bal = Math.max(0, totDue - paid);

    return {
      challanNo: hc.challanNo,
      month: hc.month || '—',
      dueDate: formatDate(hc.dueDate),
      hostelFee: formatRs(hFee),
      heads: formatRs(headsSum),
      totalDue: formatRs(totDue),
      paidAmount: formatRs(paid),
      balance: formatRs(bal),
      status: hc.status || (paid >= totDue ? 'PAID' : (paid > 0 ? 'PARTIAL' : 'PENDING')),
    };
  });

  const pendingTotalAmt = pendingConcessions.reduce((s, p) => s + Number(p.amount || 0), 0);

  const secondaryTables = [
    {
      title: 'Student Fee Installment Plan & Status',
      placement: 'top',
      columns: [
        { key: 'installmentNo', label: 'Inst. #', align: 'left' },
        { key: 'dueDate', label: 'Due date', align: 'left' },
        { key: 'month', label: 'Month', align: 'left' },
        { key: 'agreedAmount', label: 'Agreed tuition (Rs)', align: 'right' },
        { key: 'discount', label: 'Discount (Rs)', align: 'right' },
        { key: 'challanStatus', label: 'Challan status', align: 'left' },
        { key: 'paidAmount', label: 'Paid (Rs)', align: 'right' },
        { key: 'balance', label: 'Balance (Rs)', align: 'right' },
        { key: 'status', label: 'Status', align: 'left' },
      ],
      rows: installmentRows,
      totalsRow: installmentTotalsRow,
    },
    {
      title: 'Session Fee Standing & Breakdown Analytics',
      placement: 'top',
      columns: [
        { key: 'category', label: 'Fee category', align: 'left' },
        { key: 'totalAmount', label: 'Total assessed (Rs)', align: 'right' },
        { key: 'discount', label: 'Discount (Rs)', align: 'right' },
        { key: 'paidAmount', label: 'Paid / Collected (Rs)', align: 'right' },
        { key: 'pendingAmount', label: 'Pending (Rs)', align: 'right' },
        { key: 'status', label: 'Standing / Status', align: 'left' },
      ],
      rows: analyticsRows,
      totalsRow: analyticsTotalsRow,
    },
  ];

  if (extraChallanRows.length > 0) {
    secondaryTables.push({
      title: 'Extra Fee Challans & Payments',
      placement: 'bottom',
      columns: [
        { key: 'challanNo', label: 'Challan #', align: 'left' },
        { key: 'date', label: 'Date', align: 'left' },
        { key: 'purpose', label: 'Purpose / Heads', align: 'left' },
        { key: 'amountBilled', label: 'Billed (Rs)', align: 'right' },
        { key: 'discount', label: 'Discount (Rs)', align: 'right' },
        { key: 'amountPaid', label: 'Paid (Rs)', align: 'right' },
        { key: 'balance', label: 'Balance (Rs)', align: 'right' },
        { key: 'status', label: 'Status', align: 'left' },
      ],
      rows: extraChallanRows,
    });
  }

  if (hostelChallanRows.length > 0) {
    secondaryTables.push({
      title: 'Hostel & Boarding Fee Challans & Payments',
      placement: 'bottom',
      columns: [
        { key: 'challanNo', label: 'Challan #', align: 'left' },
        { key: 'month', label: 'Month', align: 'left' },
        { key: 'dueDate', label: 'Due date', align: 'left' },
        { key: 'hostelFee', label: 'Hostel fee (Rs)', align: 'right' },
        { key: 'heads', label: 'Other heads (Rs)', align: 'right' },
        { key: 'totalDue', label: 'Total due (Rs)', align: 'right' },
        { key: 'paidAmount', label: 'Paid (Rs)', align: 'right' },
        { key: 'balance', label: 'Balance (Rs)', align: 'right' },
        { key: 'status', label: 'Status', align: 'left' },
      ],
      rows: hostelChallanRows,
    });
  }

  if (pendingConcessions.length > 0 || rejectedConcessions.length > 0) {
    secondaryTables.push({
      title: 'Pending & Rejected Concession Requests — NOT deducted from student balance',
      placement: 'bottom',
      columns: [
        { key: 'challanNo', label: 'Challan #', align: 'left' },
        { key: 'date', label: 'Date', align: 'left' },
        { key: 'purpose', label: 'Purpose / Heads', align: 'left' },
        { key: 'amountBilled', label: 'Billed (Rs)', align: 'right' },
        { key: 'discount', label: 'Discount (Rs)', align: 'right' },
        { key: 'amountPaid', label: 'Paid (Rs)', align: 'right' },
        { key: 'balance', label: 'Balance (Rs)', align: 'right' },
        { key: 'status', label: 'Status', align: 'left' },
      ],
      rows: extraChallanRows,
    });
  }

  if (hostelChallanRows.length > 0) {
    secondaryTables.push({
      title: 'Hostel & Boarding Fee Challans & Payments',
      columns: [
        { key: 'challanNo', label: 'Challan #', align: 'left' },
        { key: 'month', label: 'Month', align: 'left' },
        { key: 'dueDate', label: 'Due date', align: 'left' },
        { key: 'hostelFee', label: 'Hostel fee (Rs)', align: 'right' },
        { key: 'heads', label: 'Other heads (Rs)', align: 'right' },
        { key: 'totalDue', label: 'Total due (Rs)', align: 'right' },
        { key: 'paidAmount', label: 'Paid (Rs)', align: 'right' },
        { key: 'balance', label: 'Balance (Rs)', align: 'right' },
        { key: 'status', label: 'Status', align: 'left' },
      ],
      rows: hostelChallanRows,
    });
  }

  if (pendingConcessions.length > 0 || rejectedConcessions.length > 0) {
    secondaryTables.push({
      title: 'Pending & Rejected Concession Requests — NOT deducted from student balance',
      columns: [
        { key: 'type', label: 'Type', align: 'left' },
        { key: 'amount', label: 'Requested amount', align: 'right' },
        { key: 'status', label: 'Status', align: 'left' },
        { key: 'reason', label: 'Reason', align: 'left' },
        { key: 'date', label: 'Requested on', align: 'left' },
      ],
      rows: [...pendingConcessions, ...rejectedConcessions].map(cr => ({
        type: cr.concessionType,
        amount: formatRs(cr.amount || 0),
        status: cr.status,
        reason: cr.reason || '—',
        date: formatDate(cr.createdAt),
      })),
    });
  }

  const progName = resolveProgramName(student);
  const className = resolveClassName(student);
  const secName = student.sectionId?.name || '';
  const progClassSec = [progName, className, secName].filter((v) => v && v !== '—').join(' / ');

  const selectedFilters = await getFilterLabels(query, [
    { label: 'Student', value: buildStudentDisplayName(student) },
    { label: 'Father / Guardian', value: student.fatherOrguardian || student.fatherName || student.guardianName || '—' },
    { label: 'Program / Class / Section', value: progClassSec || '—' },
  ]);

  const studentProfile = {
    name: fullName(student),
    rollNumber: student.rollNumber || '—',
    fatherName: student.fatherOrguardian || student.fatherName || student.guardianName || '—',
    program: progName,
    class: className,
    section: secName,
    programClassSection: progClassSec || '—',
    session: student.sessionId?.name || '—',
    agreedTuitionFee: Number(student.tuitionFee || 0),
    numberOfInstallments: Number(student.numberOfInstallments || student.installments?.length || 1),
    advanceBalance: Number(student.advanceBalance || 0),
    scholarship: student.isScholarship100 ? '100% Scholarship' : 'Standard',
    totalBilled: totalCharges,
    totalPaid: totalCredits,
    closingBalance,
  };

  const pendingNote = pendingConcessions.length > 0
    ? ` Note: ${pendingConcessions.length} PENDING concession request(s) totaling ${formatRs(pendingTotalAmt)} are excluded and NOT deducted from the student's balance until approved.`
    : '';

  return {
    signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
    selectedFilters,
    studentProfile,
    kpis: [
      { key: 'totalBilled', label: 'Total billed', value: formatRs(totalCharges), rawValue: totalCharges },
      { key: 'approvedConcession', label: 'Approved concession', value: formatRs(totalConcession), rawValue: totalConcession },
      { key: 'paid', label: 'Paid / Credited', value: formatRs(totalPaid), rawValue: totalPaid },
      { key: 'outstanding', label: 'Outstanding balance', value: formatRs(closingBalance), rawValue: closingBalance },
    ],
    tableTitle: 'Head-wise Fee Collection Breakdown',
    columns,
    rows,
    totalsRow,
    secondaryTables,
    charts: [],
    insight: {
      severity: closingBalance > 0 || pendingConcessions.length > 0 ? 'warning' : 'info',
      message: `${buildStudentDisplayName(student)}: Charges ${formatRs(totalCharges)} - Credits ${formatRs(totalCredits)} = Outstanding balance ${formatRs(closingBalance)}.${pendingNote}`,
    },
    rawExtra: {
      studentId: String(sid),
      studentProfile,
      openingBalance: 0,
      totalCharges,
      totalCredits,
      closingBalance,
      totalFeeBilled,
      totalConcession,
      totalPaid,
      totalRefunded,
      pendingConcessionCount: pendingConcessions.length,
      pendingConcessionAmount: pendingTotalAmt,
    },
  };
}

// Page 13: Installment Schedule & Status
async function buildInstallmentSchedule(query = {}, ctx = null) {
  await normalizeContext(ctx, query);
  const { items } = await collectActiveStudentObligations(query, {
    includeExtraChallans: false,
    includeAllChallanStatuses: true,
  });

  const hasFrom = Boolean(query.dateFrom);
  const hasTo = Boolean(query.dateTo);
  const fromMs = hasFrom ? toDayUtcMs(query.dateFrom) : null;
  const toMs = hasTo ? toDayUtcMs(query.dateTo) : null;
  const instNumFilter = query.installmentNumber && query.installmentNumber !== 'all' ? Number(query.installmentNumber) : null;
  const challanGenFilter = query.challanStatus && query.challanStatus !== 'all' ? String(query.challanStatus).toUpperCase() : null;
  const statusValues = parseMulti(query.status)
    .filter(s => !/^all$/i.test(s))
    .map(s => s.trim().toUpperCase());

  const filteredItems = items.filter(it => {
    if (fromMs || toMs) {
      const dueMs = toDayUtcMs(it.dueDate);
      if (dueMs == null) return false;
      if (fromMs && dueMs < fromMs) return false;
      if (toMs && dueMs > toMs) return false;
    }
    if (instNumFilter != null && Number(it.installmentNumber) !== instNumFilter) {
      return false;
    }
    if (challanGenFilter === 'GENERATED' && !it.isGenerated) return false;
    if (challanGenFilter === 'UNGENERATED' && it.isGenerated) return false;
    if (statusValues.length > 0) {
      const itSt = String(it.status || '').toUpperCase();
      const matched = statusValues.some(sv => itSt.includes(sv));
      if (!matched) return false;
    }
    return true;
  });

  filteredItems.sort((a, b) => {
    const da = toDayUtcMs(a.dueDate) || 0;
    const db = toDayUtcMs(b.dueDate) || 0;
    if (da !== db) return da - db;
    return String(a.student?.rollNumber || '').localeCompare(String(b.student?.rollNumber || ''));
  });

  let paidCount = 0;
  let partialCount = 0;
  let overdueCount = 0;
  let pendingCount = 0;
  let settledCount = 0;
  let supersededCount = 0;
  let generatedCount = 0;
  let ungeneratedCount = 0;

  let totalDueAmt = 0;
  let totalPaidAmt = 0;
  let totalBalanceAmt = 0;

  for (const it of filteredItems) {
    totalDueAmt += it.amountDue;
    totalPaidAmt += it.paidAmount;
    totalBalanceAmt += it.balance;

    if (it.isGenerated) generatedCount++;
    else ungeneratedCount++;

    const st = String(it.status || '').toUpperCase();
    if (st.includes('SETTLED')) settledCount++;
    else if (st.includes('SUPERSEDED')) supersededCount++;
    else if (st === 'PAID') paidCount++;
    else if (st === 'PARTIAL') partialCount++;
    else if (st === 'OVERDUE') overdueCount++;
    else pendingCount++;
  }

  const columns = [
    { key: 'studentName', label: 'Student', align: 'left' },
    { key: 'programName', label: 'Program', align: 'left' },
    { key: 'installmentNumber', label: 'Inst. no.', align: 'right' },
    { key: 'dueDate', label: 'Due date', align: 'left' },
    { key: 'challanStatus', label: 'Challan', align: 'left' },
    { key: 'amountDue', label: 'Amount due', align: 'right' },
    { key: 'paidAmount', label: 'Paid', align: 'right' },
    { key: 'balance', label: 'Balance', align: 'right' },
    { key: 'status', label: 'Status', align: 'left' },
  ];

  const rows = filteredItems.map((it, idx) => ({
    id: `${it.studentId}-${it.challanId || it.installmentNumber || idx}`,
    studentName: formatStudentInfo(it.student),
    programName: resolveProgramName(it.student),
    installmentNumber: it.installmentNumber ?? '—',
    dueDate: formatDate(it.dueDate),
    challanStatus: it.challanStatus || (it.isGenerated ? 'Generated' : 'Not Generated'),
    amountDue: formatRs(it.amountDue),
    paidAmount: formatRs(it.paidAmount),
    balance: formatRs(it.balance),
    status: it.status,
    drilldownKey: 'fees-student-ledger',
    drilldownFilters: { studentId: it.studentId },
    _raw: {
      amountDue: it.amountDue,
      paidAmount: it.paidAmount,
      balance: it.balance,
      status: it.status,
      isGenerated: it.isGenerated,
    },
  }));

  const totalsRow = {
    studentName: 'TOTAL',
    programName: `${formatNum(filteredItems.length)} installments`,
    installmentNumber: '',
    dueDate: '',
    challanStatus: `${formatNum(generatedCount)} gen / ${formatNum(ungeneratedCount)} ungen`,
    amountDue: formatRs(totalDueAmt),
    paidAmount: formatRs(totalPaidAmt),
    balance: formatRs(totalBalanceAmt),
    status: '',
  };

  const chartData = [
    { name: 'PAID', value: paidCount },
    { name: 'PARTIAL', value: partialCount },
    { name: 'OVERDUE', value: overdueCount },
    { name: 'SETTLED', value: settledCount },
    { name: 'SUPERSEDED', value: supersededCount },
    { name: 'PENDING', value: pendingCount },
  ].filter(d => d.value > 0);

  const selectedFilters = await getFilterLabels(query, [
    ...(hasFrom || hasTo ? [{ label: 'Due Date Range', value: `${hasFrom ? query.dateFrom : 'Start'} to ${hasTo ? query.dateTo : 'Any'}` }] : []),
    ...(instNumFilter != null ? [{ label: 'Installment #', value: `Installment ${instNumFilter}` }] : []),
    ...(challanGenFilter ? [{ label: 'Challan', value: challanGenFilter === 'GENERATED' ? 'Generated Only' : 'Not Generated Only' }] : []),
    ...(statusValues.length > 0 ? [{ label: 'Status', value: statusValues.join(', ') }] : []),
  ]);

  const kpis = [
    { key: 'scheduled', label: 'Installments scheduled', value: formatNum(filteredItems.length), rawValue: filteredItems.length },
    { key: 'generated', label: 'Challans generated', value: formatNum(generatedCount), rawValue: generatedCount },
    { key: 'ungenerated', label: 'Not generated', value: formatNum(ungeneratedCount), rawValue: ungeneratedCount },
    { key: 'paid', label: 'Paid installments', value: formatNum(paidCount), rawValue: paidCount },
    { key: 'partial', label: 'Partial installments', value: formatNum(partialCount), rawValue: partialCount },
    { key: 'overdue', label: 'Overdue installments', value: formatNum(overdueCount), rawValue: overdueCount },
    { key: 'settled', label: 'Settled installments', value: formatNum(settledCount), rawValue: settledCount },
    { key: 'superseded', label: 'Superseded installments', value: formatNum(supersededCount), rawValue: supersededCount },
    { key: 'pending', label: 'Pending installments', value: formatNum(pendingCount), rawValue: pendingCount },
    { key: 'totalDue', label: 'Total assessed due', value: formatRs(totalDueAmt), rawValue: totalDueAmt },
    { key: 'totalPaid', label: 'Total paid / settled', value: formatRs(totalPaidAmt), rawValue: totalPaidAmt },
    { key: 'totalBalance', label: 'Total outstanding', value: formatRs(totalBalanceAmt), rawValue: totalBalanceAmt },
  ];

  return {
    signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
    selectedFilters,
    kpis,
    columns,
    rows,
    totalsRow,
    secondaryTables: [],
    charts: chartData.length ? [{ type: 'pie', title: 'Installment Status Distribution', nameKey: 'name', dataKey: 'value', data: chartData }] : [],
    insight: {
      severity: overdueCount > 0 || partialCount > 0 ? 'warning' : 'info',
      message: `${formatNum(filteredItems.length)} installment(s) scheduled (${generatedCount} generated, ${ungeneratedCount} ungenerated): ${paidCount} paid, ${settledCount} settled, ${partialCount} partial (${formatRs(totalBalanceAmt)} unpaid remaining across open/partial plans), ${overdueCount} overdue, ${supersededCount} superseded, ${pendingCount} pending.`,
    },
    rawExtra: {
      totalScheduled: filteredItems.length,
      generatedCount,
      ungeneratedCount,
      paidCount,
      settledCount,
      supersededCount,
      partialCount,
      overdueCount,
      pendingCount,
      totalDueAmt,
      totalPaidAmt,
      totalBalanceAmt,
    },
  };
}

// Page 14: Defaulters & Overdue Installments
async function buildDefaultersOverdue(query = {}, ctx = null) {
  await normalizeContext(ctx, query);
  const asOfRef = query.asOfDate ? new Date(query.asOfDate) : new Date();
  const minOverdueDays = Math.max(1, Number(query.minOverdueDays ?? 1));
  const minBalance = Math.max(0, Number(query.minBalance ?? 0));

  const { students, items } = await collectActiveStudentObligations(query, {
    includeExtraChallans: true,
    asOfRefDate: asOfRef,
  });

  const reminderCtx = await loadLatestReminderMap(students.map(s => s._id));

  const overdueItems = [];
  const commitmentFilterStr = query.commitmentDate ? toYmd(new Date(query.commitmentDate)) : null;

  for (const it of items) {
    if (it.balance <= 0 || it.balance < minBalance) continue;
    const daysOverdue = dayDiff(asOfRef, it.dueDate);
    if (daysOverdue < minOverdueDays) continue;

    const studentLogs = reminderCtx.logsByStudent?.get(it.studentId) || [];
    const latestReminder = pickLatestReminder(reminderCtx, it.studentId, it.challanId, it.installmentNumber);

    if (commitmentFilterStr) {
      const hasMatchingCommitment = studentLogs.some(
        l => l.rawCommitmentDate && toYmd(new Date(l.rawCommitmentDate)) === commitmentFilterStr
      );
      if (!hasMatchingCommitment) continue;
    }

    overdueItems.push({
      ...it,
      daysOverdue,
      latestReminder,
      reminderHistory: studentLogs,
    });
  }

  overdueItems.sort((a, b) => (b.daysOverdue - a.daysOverdue) || (b.balance - a.balance));

  const uniqueStudents = new Set(overdueItems.map(i => i.studentId));
  let totalDue = 0;
  let totalPaid = 0;
  let totalOverdueBalance = 0;
  let over30Count = 0;

  for (const it of overdueItems) {
    totalDue += it.amountDue;
    totalPaid += it.paidAmount;
    totalOverdueBalance += it.balance;
    if (it.daysOverdue > 30) over30Count++;
  }

  const columns = [
    { key: 'studentName', label: 'Student', align: 'left' },
    { key: 'programName', label: 'Program', align: 'left' },
    { key: 'guardianPhone', label: 'Guardian contact', align: 'left' },
    { key: 'dueDate', label: 'Due date', align: 'left' },
    { key: 'commitmentDate', label: 'Commitment date', align: 'left' },
    { key: 'daysOverdue', label: 'Days overdue', align: 'right' },
    { key: 'amountDue', label: 'Due', align: 'right' },
    { key: 'paidAmount', label: 'Paid', align: 'right' },
    { key: 'balance', label: 'Balance', align: 'right' },
  ];

  const rows = overdueItems.map((it, idx) => ({
    id: `${it.studentId}-${it.challanId || it.installmentNumber || idx}`,
    studentName: formatStudentInfo(it.student),
    programName: resolveProgramName(it.student),
    guardianPhone: it.student?.parentOrGuardianPhone || '—',
    dueDate: formatDate(it.dueDate),
    commitmentDate: it.latestReminder?.commitmentDate || (it.latestReminder?.rawCommitmentDate ? formatDate(it.latestReminder.rawCommitmentDate) : '—'),
    daysOverdue: it.daysOverdue,
    amountDue: formatRs(it.amountDue),
    paidAmount: formatRs(it.paidAmount),
    balance: formatRs(it.balance),
    drilldownKey: 'fees-student-ledger',
    drilldownFilters: { studentId: it.studentId },
    actionContext: {
      studentId: it.studentId,
      challanId: it.challanId,
      installmentNumber: it.installmentNumber,
      contactPhone: it.student?.parentOrGuardianPhone || '',
      contactedPerson: it.student?.fatherOrguardian ? `Father (${it.student.fatherOrguardian})` : 'Guardian',
      defaultChannel: 'CALL',
      reminderHistory: it.reminderHistory || [],
    },
    _raw: {
      daysOverdue: it.daysOverdue,
      amountDue: it.amountDue,
      paidAmount: it.paidAmount,
      balance: it.balance,
      commitmentDate: it.latestReminder?.rawCommitmentDate || null,
      latestReminderStatus: it.latestReminder?.status || 'NOT_SENT',
      latestReminderChannel: it.latestReminder?.channel || '',
    },
  }));

  const totalsRow = {
    studentName: 'TOTAL',
    programName: `${formatNum(uniqueStudents.size)} students`,
    guardianPhone: '',
    dueDate: '',
    commitmentDate: '',
    daysOverdue: '',
    amountDue: formatRs(totalDue),
    paidAmount: formatRs(totalPaid),
    balance: formatRs(totalOverdueBalance),
  };

  const selectedFilters = await getFilterLabels(query, [
    { label: 'As of Date', value: toYmd(asOfRef) },
    ...(commitmentFilterStr ? [{ label: 'Commitment Date', value: commitmentFilterStr }] : []),
    { label: 'Min Overdue Days', value: String(minOverdueDays) },
    ...(minBalance > 0 ? [{ label: 'Min Balance', value: formatRs(minBalance) }] : []),
    ...(query.search ? [{ label: 'Search', value: String(query.search).trim() }] : []),
  ]);

  return {
    signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
    selectedFilters,
    kpis: [
      { key: 'overdueInstallments', label: 'Overdue installments', value: formatNum(overdueItems.length), rawValue: overdueItems.length },
      { key: 'overdueBalance', label: 'Overdue balance', value: formatRs(totalOverdueBalance), rawValue: totalOverdueBalance },
      { key: 'studentsAffected', label: 'Students affected', value: formatNum(uniqueStudents.size), rawValue: uniqueStudents.size },
      { key: 'over30Days', label: 'Over 30 days', value: formatNum(over30Count), rawValue: over30Count },
    ],
    columns,
    rows,
    totalsRow,
    secondaryTables: [],
    charts: [],
    insight: {
      severity: overdueItems.length > 0 ? 'warning' : 'info',
      message: overdueItems.length === 0
        ? `No overdue installments found as of ${toYmd(asOfRef)} (>= ${minOverdueDays} days overdue).`
        : `${formatNum(overdueItems.length)} overdue installment(s) totaling ${formatRs(totalOverdueBalance)} across ${uniqueStudents.size} student(s); ${over30Count} item(s) are overdue by more than 30 days.`,
    },
    rawExtra: {
      asOfDate: toYmd(asOfRef),
      commitmentDate: commitmentFilterStr,
      totalOverdueBalance,
      studentsAffected: uniqueStudents.size,
      over30Count,
    },
  };
}

// Page 15: Upcoming Installment Reminder List
async function buildUpcomingReminders(query = {}, ctx = null) {
  await normalizeContext(ctx, query);
  const windowDays = Math.max(1, Number(query.dueWindowDays || 15));
  const todayRef = new Date();
  const todayUtcMs = toDayUtcMs(todayRef);
  const windowEndUtcMs = todayUtcMs + windowDays * 86400000;
  const statusValues = parseMulti(query.status)
    .filter(s => !['all', 'upcoming', 'unpaid'].includes(s.toLowerCase()))
    .map(s => s.trim().toUpperCase());

  const { students, items } = await collectActiveStudentObligations(query, {
    includeExtraChallans: true,
    asOfRefDate: todayRef,
  });

  const reminderCtx = await loadLatestReminderMap(students.map(s => s._id));
  const upcomingItems = [];

  for (const it of items) {
    if (it.balance <= 0) continue;
    const dueMs = toDayUtcMs(it.dueDate);
    // CRITICAL RULE: strictly todayStart <= dueDate <= windowEnd; NEVER include overdue items!
    if (dueMs == null || dueMs < todayUtcMs || dueMs > windowEndUtcMs) continue;
    const displayStatus = it.paidAmount > 0 ? 'PARTIAL' : 'PENDING';
    if (statusValues.length > 0 && !statusValues.includes(displayStatus)) continue;
    const latestReminder = pickLatestReminder(reminderCtx, it.studentId, it.challanId, it.installmentNumber);
    upcomingItems.push({ ...it, displayStatus, latestReminder });
  }

  upcomingItems.sort((a, b) => (toDayUtcMs(a.dueDate) - toDayUtcMs(b.dueDate)) || (b.balance - a.balance));

  const uniqueStudents = new Set(upcomingItems.map(i => i.studentId));
  const totalDueInWindow = upcomingItems.reduce((s, i) => s + i.balance, 0);
  const loggedAttemptsCount = upcomingItems.filter(i => i.latestReminder && i.latestReminder.status !== 'NOT_SENT').length;

  const columns = [
    { key: 'studentName', label: 'Student', align: 'left' },
    { key: 'programName', label: 'Program', align: 'left' },
    { key: 'guardianPhone', label: 'Guardian', align: 'left' },
    { key: 'dueDate', label: 'Due date', align: 'left' },
    { key: 'amount', label: 'Amount', align: 'right' },
    { key: 'reminderChannel', label: 'Reminder channel', align: 'left' },
    { key: 'reminderStatus', label: 'Reminder status', align: 'left' },
  ];

  const rows = upcomingItems.map((it, idx) => ({
    id: `${it.studentId}-${it.challanId || it.installmentNumber || idx}`,
    studentName: buildStudentDisplayName(it.student),
    programName: resolveProgramName(it.student),
    guardianPhone: it.student?.parentOrGuardianPhone || '—',
    dueDate: formatDate(it.dueDate),
    amount: formatRs(it.balance),
    reminderChannel: it.latestReminder?.channel || '—',
    reminderStatus: it.latestReminder?.status || 'Not sent',
    drilldownKey: 'fees-student-ledger',
    drilldownFilters: { studentId: it.studentId },
    actionContext: {
      studentId: it.studentId,
      challanId: it.challanId,
      installmentNumber: it.installmentNumber,
    },
    _raw: {
      amount: it.balance,
      status: it.displayStatus,
      dueDate: it.dueDate,
    },
  }));

  const totalsRow = {
    studentName: 'TOTAL',
    programName: `${formatNum(uniqueStudents.size)} students`,
    guardianPhone: '',
    dueDate: '',
    amount: formatRs(totalDueInWindow),
    reminderChannel: '',
    reminderStatus: `${loggedAttemptsCount} logged`,
  };

  const selectedFilters = await getFilterLabels(query, [
    { label: 'Due Window', value: `Next ${windowDays} days (${toYmd(todayRef)} to ${toYmd(new Date(windowEndUtcMs))})` },
    ...(statusValues.length > 0 ? [{ label: 'Status', value: statusValues.join(', ') }] : []),
  ]);

  return {
    signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
    selectedFilters,
    kpis: [
      { key: 'upcomingInstallments', label: 'Upcoming installments', value: formatNum(upcomingItems.length), rawValue: upcomingItems.length },
      { key: 'dueInWindow', label: 'Due in window', value: formatRs(totalDueInWindow), rawValue: totalDueInWindow },
      { key: 'studentsToNotify', label: 'Students to notify', value: formatNum(uniqueStudents.size), rawValue: uniqueStudents.size },
      { key: 'reminderAttempts', label: 'Reminder attempts logged', value: formatNum(loggedAttemptsCount), rawValue: loggedAttemptsCount },
    ],
    columns,
    rows,
    totalsRow,
    secondaryTables: [],
    charts: [],
    insight: {
      severity: 'info',
      message: `${formatNum(upcomingItems.length)} upcoming installment(s) totaling ${formatRs(totalDueInWindow)} are due within the next ${windowDays} days across ${uniqueStudents.size} student(s). ${loggedAttemptsCount} reminder(s) already logged.`,
    },
    rawExtra: {
      windowDays,
      totalDueInWindow,
      studentsToNotify: uniqueStudents.size,
      reminderAttemptsLogged: loggedAttemptsCount,
    },
  };
}

// Page 16: Outstanding Receivables Ageing
async function buildReceivablesAgeing(query = {}, ctx = null) {
  await normalizeContext(ctx, query);
  const asOfRef = query.asOfDate ? new Date(query.asOfDate) : new Date();
  const { items } = await collectActiveStudentObligations(query, {
    includeExtraChallans: false,
    asOfRefDate: asOfRef,
  });

  const bucketDefs = [
    { key: 'notYetDue', label: 'Not yet due', priority: 'Monitor', min: -Infinity, max: 0 },
    { key: 'days1To15', label: '1–15 days', priority: 'Reminder', min: 1, max: 15 },
    { key: 'days16To50', label: '16–50 days', priority: 'Follow-up', min: 16, max: 50 },
    { key: 'days50Plus', label: '50+ days', priority: 'Escalate', min: 51, max: Infinity },
  ];

  const bucketMap = new Map(
    bucketDefs.map(b => [b.key, { ...b, students: new Set(), amount: 0 }])
  );
  const breakdownMap = new Map();
  const allUnpaidStudents = new Set();

  for (const it of items) {
    if (it.balance <= 0) continue;
    const bal = Number(it.balance);
    allUnpaidStudents.add(it.studentId);
    const daysOverdue = it.dueDate ? dayDiff(asOfRef, it.dueDate) : 0;

    let matchedKey = 'notYetDue';
    if (daysOverdue > 50) matchedKey = 'days50Plus';
    else if (daysOverdue >= 16) matchedKey = 'days16To50';
    else if (daysOverdue >= 1) matchedKey = 'days1To15';

    const b = bucketMap.get(matchedKey);
    b.amount += bal;
    b.students.add(it.studentId);

    const pName = resolveProgramName(it.student);
    const cName = resolveClassName(it.student);
    const bk = `${pName}::${cName}`;
    if (!breakdownMap.has(bk)) {
      breakdownMap.set(bk, {
        programName: pName,
        className: cName,
        students: new Set(),
        notYetDue: 0,
        days1To15: 0,
        days16To50: 0,
        days50Plus: 0,
        total: 0,
      });
    }
    const br = breakdownMap.get(bk);
    br.students.add(it.studentId);
    br[matchedKey] += bal;
    br.total += bal;
  }

  const bucketList = bucketDefs.map(d => bucketMap.get(d.key));
  const totalOutstanding = bucketList.reduce((s, b) => s + b.amount, 0);
  const notYetDueAmt = bucketMap.get('notYetDue').amount;
  const days1To15Amt = bucketMap.get('days1To15').amount;
  const days16To50Amt = bucketMap.get('days16To50').amount;
  const days50PlusAmt = bucketMap.get('days50Plus').amount;

  const columns = [
    { key: 'bucket', label: 'Age bucket', align: 'left' },
    { key: 'students', label: 'Students', align: 'right' },
    { key: 'amountOutstanding', label: 'Amount outstanding', align: 'right' },
    { key: 'shareOfTotal', label: 'Share of total', align: 'right' },
    { key: 'actionPriority', label: 'Action priority', align: 'left' },
  ];

  const rows = bucketList.map(b => ({
    bucket: b.label,
    students: b.students.size,
    amountOutstanding: formatRs(b.amount),
    shareOfTotal: formatPct(b.amount, totalOutstanding),
    actionPriority: b.priority,
    _raw: {
      bucketKey: b.key,
      students: b.students.size,
      amount: b.amount,
      sharePct: pctValue(b.amount, totalOutstanding),
    },
  }));

  const totalsRow = {
    bucket: 'TOTAL',
    students: allUnpaidStudents.size,
    amountOutstanding: formatRs(totalOutstanding),
    shareOfTotal: totalOutstanding > 0 ? '100.0%' : '0.0%',
    actionPriority: '',
  };

  const breakdownRows = Array.from(breakdownMap.values())
    .sort((a, b) => b.total - a.total)
    .map(br => ({
      programName: br.programName,
      className: br.className,
      students: br.students.size,
      notYetDue: formatRs(br.notYetDue),
      days1To15: formatRs(br.days1To15),
      days16To50: formatRs(br.days16To50),
      days50Plus: formatRs(br.days50Plus),
      totalOutstanding: formatRs(br.total),
    }));

  const secondaryTables = [
    {
      title: 'Program / Class Breakdown',
      columns: [
        { key: 'programName', label: 'Program', align: 'left' },
        { key: 'className', label: 'Class', align: 'left' },
        { key: 'students', label: 'Students', align: 'right' },
        { key: 'notYetDue', label: 'Not yet due', align: 'right' },
        { key: 'days1To15', label: '1–15 days', align: 'right' },
        { key: 'days16To50', label: '16–50 days', align: 'right' },
        { key: 'days50Plus', label: '50+ days', align: 'right' },
        { key: 'totalOutstanding', label: 'Total outstanding', align: 'right' },
      ],
      rows: breakdownRows,
    },
  ];

  const charts = [
    {
      type: 'bar',
      title: 'Receivables Ageing by Bucket',
      xKey: 'name',
      dataKey: 'value',
      data: bucketList.map(b => ({ name: b.label, value: Math.round(b.amount) })),
    },
  ];

  const selectedFilters = await getFilterLabels(query, [
    { label: 'As of Date', value: toYmd(asOfRef) },
  ]);

  return {
    signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
    selectedFilters,
    kpis: [
      { key: 'totalOutstanding', label: 'Total outstanding', value: formatRs(totalOutstanding), rawValue: totalOutstanding },
      { key: 'notYetDue', label: 'Not yet due', value: formatRs(notYetDueAmt), rawValue: notYetDueAmt },
      { key: 'days1To15', label: '1–15 days (Reminder)', value: formatRs(days1To15Amt), rawValue: days1To15Amt },
      { key: 'days16To50', label: '16–50 days (Follow-up)', value: formatRs(days16To50Amt), rawValue: days16To50Amt },
      { key: 'days50Plus', label: '50+ days (Escalate)', value: formatRs(days50PlusAmt), rawValue: days50PlusAmt },
    ],
    tableTitle: 'Head-wise Fee Collection Breakdown',
    columns,
    rows,
    totalsRow,
    secondaryTables,
    charts,
    insight: {
      severity: days50PlusAmt > 0 || days16To50Amt > 0 ? 'warning' : 'info',
      message: `Total outstanding receivables: ${formatRs(totalOutstanding)} across ${allUnpaidStudents.size} active student(s) (Not yet due: ${formatRs(notYetDueAmt)}, 1–15d: ${formatRs(days1To15Amt)}, 16–50d: ${formatRs(days16To50Amt)}, 50+d: ${formatRs(days50PlusAmt)}).`,
    },
    rawExtra: {
      totalOutstanding,
      notYetDueAmt,
      days1To15Amt,
      days16To50Amt,
      days50PlusAmt,
      bucketTotalsSum: totalOutstanding,
    },
  };
}

// Page 17: Fees — Student Discounts
async function buildDiscounts(query = {}, ctx = null) {
  await normalizeContext(ctx, query);
  const explicitSessId = getExplicitSessionObjectId(query);
  const programIds = new Set(toObjectIds(query.programId).map(String));
  const classIds = new Set(toObjectIds(query.classId).map(String));
  const searchRegex = query.search && String(query.search).trim()
    ? buildFlexibleWhitespaceRegex(query.search)
    : null;

  const [discountedFeeChallans, discountedExtraChallans] = await Promise.all([
    FeeChallan.find({
      status: { $nin: ['VOID'] },
      $or: [
        { discountAmount: { $gt: 0 } },
        { discount: { $gt: 0 } },
      ],
      ...(explicitSessId ? { $or: [{ sessionId: explicitSessId }, { sessionId: null }, { sessionId: { $exists: false } }] } : {}),
    })
      .populate({
        path: 'studentId',
        select: 'fName lName rollNumber fatherOrguardian fatherName guardianName programId classId sessionId',
        populate: [
          { path: 'programId', select: 'name code' },
          { path: 'classId', select: 'name' },
        ],
      })
      .sort({ createdAt: -1 })
      .lean(),
    ExtraChallan.find({
      status: { $nin: ['VOID'] },
      discount: { $gt: 0 },
      ...(explicitSessId ? { sessionId: explicitSessId } : {}),
    })
      .populate({
        path: 'studentId',
        select: 'fName lName rollNumber fatherOrguardian fatherName guardianName programId classId sessionId',
        populate: [
          { path: 'programId', select: 'name code' },
          { path: 'classId', select: 'name' },
        ],
      })
      .sort({ createdAt: -1 })
      .lean(),
  ]);

  const studentMap = new Map();

  const addChallanToStudent = (ch, type = 'FeeChallan') => {
    const student = ch.studentId;
    if (!student || !student._id) return;
    const sid = String(student._id);

    const pid = String(student.programId?._id || student.programId || '');
    if (programIds.size > 0 && !programIds.has(pid)) return;

    const cid = String(student.classId?._id || student.classId || '');
    if (classIds.size > 0 && !classIds.has(cid)) return;

    if (searchRegex) {
      const hay = [
        fullName(student),
        student.rollNumber,
        student.fatherOrguardian || student.fatherName || student.guardianName,
        ch.challanNo,
      ].filter(Boolean).join(' ');
      if (!searchRegex.test(hay)) return;
    }

    const discount = Number(ch.discountAmount ?? ch.discount ?? 0);
    if (discount <= 0) return;

    let challanAmount = 0;
    let finalAmount = 0;

    if (type === 'ExtraChallan') {
      challanAmount = Number(ch.amount || 0);
      finalAmount = Math.max(0, challanAmount - discount);
    } else {
      const base = Number(ch.basePayable ?? ch.amount ?? 0);
      const rawHeads = Array.isArray(ch.challanHeads)
        ? ch.challanHeads
        : (Array.isArray(ch.selectedHeads) ? ch.selectedHeads : []);
      const heads = Number(ch.headsAmount ?? rawHeads.reduce((s, h) => s + Number(h?.amount || 0), 0));
      const hasAbsenteeInHeads = rawHeads.some(h => (h?.name || '').toLowerCase().includes('absent'));
      const absentee = hasAbsenteeInHeads ? 0 : Number(ch.absenteeFineAmount || 0);
      const arrears = Number(ch.arrearsAmount || 0);
      const late = Number(ch.lateFeeAmount ?? ch.fineAmount ?? 0);

      // Confirm every amount component of the challan is considered (base, heads, arrears, late fee, absentee fine)
      const componentsGross = base + heads + arrears + late + absentee;
      const rawGross = ch.grossAmount != null ? Number(ch.grossAmount) : componentsGross;
      challanAmount = Math.max(componentsGross, rawGross, discount);
      finalAmount = Math.max(0, challanAmount - discount);
    }
    const paidAmount = Number(ch.paidAmount || 0);

    const installmentLabel = type === 'ExtraChallan'
      ? 'Extra Challan'
      : (ch.installmentMonth || (ch.installmentNumber ? `Inst #${ch.installmentNumber}` : 'Tuition Challan'));

    const item = {
      challanNo: ch.challanNo || '—',
      installment: installmentLabel,
      dueDate: formatDate(ch.dueDate),
      grossAmount: formatRs(challanAmount),
      discountAmount: formatRs(discount),
      netPayable: formatRs(finalAmount),
      paidAmount: formatRs(paidAmount),
      status: String(ch.status || 'PENDING').toUpperCase(),
      remarks: ch.remarks || (type === 'ExtraChallan' ? 'Extra Challan Discount' : 'Direct Challan Discount'),
      _raw: { challanAmount, discount, finalAmount, paidAmount },
    };

    if (!studentMap.has(sid)) {
      studentMap.set(sid, {
        student,
        challans: [],
        totalChallanAmount: 0,
        totalDiscount: 0,
        finalAmount: 0,
        totalPaid: 0,
        reasons: new Set(),
      });
    }

    const entry = studentMap.get(sid);
    entry.challans.push(item);
    entry.totalChallanAmount += challanAmount;
    entry.totalDiscount += discount;
    entry.finalAmount += finalAmount;
    entry.totalPaid += paidAmount;
    if (ch.remarks) entry.reasons.add(ch.remarks);
    else entry.reasons.add('Direct Challan Discount');
  };

  discountedFeeChallans.forEach(ch => addChallanToStudent(ch, 'FeeChallan'));
  discountedExtraChallans.forEach(ch => addChallanToStudent(ch, 'ExtraChallan'));

  const columns = [
    { key: 'student', label: 'Student', align: 'left' },
    { key: 'programClass', label: 'Program · Class', align: 'left' },
    { key: 'challanCount', label: 'Discounted challans', align: 'right' },
    { key: 'challanAmount', label: 'Challan amount (gross)', align: 'right' },
    { key: 'discount', label: 'Discount amount', align: 'right' },
    { key: 'finalAmount', label: 'Final amount (payable)', align: 'right' },
    { key: 'reasons', label: 'Discount details', align: 'left', className: 'max-w-[240px] whitespace-normal break-words leading-tight' },
  ];

  let grandChallanAmount = 0;
  let grandDiscount = 0;
  let grandFinalAmount = 0;
  let grandChallanCount = 0;

  const rows = Array.from(studentMap.entries())
    .map(([sid, d]) => {
      grandChallanAmount += d.totalChallanAmount;
      grandDiscount += d.totalDiscount;
      grandFinalAmount += d.finalAmount;
      grandChallanCount += d.challans.length;

      const studentName = fullName(d.student) || 'Unknown Student';
      const rollNumber = d.student.rollNumber || 'No Roll #';

      const childScreen = {
        title: `Challan Discounts — ${studentName} (${rollNumber})`,
        subtitle: `Itemized fee challans with discounts for ${studentName} (${resolveProgramName(d.student)} · ${resolveClassName(d.student)})`,
        kpis: [
          { key: 'studentGross', label: 'Total Challan Amount', value: formatRs(d.totalChallanAmount), changeType: 'neutral' },
          { key: 'studentDiscount', label: 'Total Discount Applied', value: formatRs(d.totalDiscount), changeType: 'positive' },
          { key: 'studentFinal', label: 'Final Net Payable', value: formatRs(d.finalAmount), changeType: 'neutral' },
          { key: 'discountedCount', label: 'Discounted Challans', value: d.challans.length, changeType: 'neutral' },
        ],
        columns: [
          { key: 'challanNo', label: 'Challan no.', align: 'left' },
          { key: 'installment', label: 'Installment / Month', align: 'left' },
          { key: 'dueDate', label: 'Due date', align: 'left' },
          { key: 'grossAmount', label: 'Challan amount', align: 'right' },
          { key: 'discountAmount', label: 'Discount', align: 'right' },
          { key: 'netPayable', label: 'Final amount', align: 'right' },
          { key: 'paidAmount', label: 'Paid', align: 'right' },
          { key: 'status', label: 'Status', align: 'left' },
        ],
        rows: d.challans,
        totalsRow: {
          challanNo: 'TOTAL',
          installment: '—',
          dueDate: '—',
          grossAmount: formatRs(d.totalChallanAmount),
          discountAmount: formatRs(d.totalDiscount),
          netPayable: formatRs(d.finalAmount),
          paidAmount: formatRs(d.totalPaid),
          status: '—',
        },
      };

      return {
        id: sid,
        student: formatStudentInfo(d.student),
        programClass: `${resolveProgramName(d.student)} · ${resolveClassName(d.student)}`,
        challanCount: d.challans.length,
        challanAmount: formatRs(d.totalChallanAmount),
        discount: formatRs(d.totalDiscount),
        finalAmount: formatRs(d.finalAmount),
        reasons: Array.from(d.reasons).join('; ') || 'Challan Discount',
        childScreen,
        _raw: {
          studentId: sid,
          totalChallanAmount: d.totalChallanAmount,
          totalDiscount: d.totalDiscount,
          finalAmount: d.finalAmount,
          challanCount: d.challans.length,
        },
      };
    })
    .sort((a, b) => b._raw.totalDiscount - a._raw.totalDiscount);

  const totalsRow = {
    student: 'TOTAL',
    programClass: `${formatNum(rows.length)} discounted students`,
    challanCount: grandChallanCount,
    challanAmount: formatRs(grandChallanAmount),
    discount: formatRs(grandDiscount),
    finalAmount: formatRs(grandFinalAmount),
    reasons: '—',
  };

  const selectedFilters = await getFilterLabels(query);

  return {
    signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
    selectedFilters,
    kpis: [
      { key: 'studentsWithDiscount', label: 'Discounted students', value: formatNum(rows.length), rawValue: rows.length },
      { key: 'totalDiscount', label: 'Total discount granted', value: formatRs(grandDiscount), rawValue: grandDiscount },
      { key: 'grossAssessed', label: 'Gross challan amount', value: formatRs(grandChallanAmount), rawValue: grandChallanAmount },
      { key: 'netRealizable', label: 'Net realizable fee', value: formatRs(grandFinalAmount), rawValue: grandFinalAmount },
    ],
    columns,
    rows,
    totalsRow,
    secondaryTables: [],
    charts: [],
    insight: {
      severity: 'info',
      message: `A total of ${formatRs(grandDiscount)} in direct discounts has been applied across ${rows.length} student(s) and ${grandChallanCount} fee challan(s). Gross assessed: ${formatRs(grandChallanAmount)}, net realizable: ${formatRs(grandFinalAmount)}.`,
    },
    rawExtra: {
      studentCount: rows.length,
      challanCount: grandChallanCount,
      totalChallanAmount: grandChallanAmount,
      totalDiscount: grandDiscount,
      finalAmount: grandFinalAmount,
    },
  };
}

function formatShortProgramClass(progName, className) {
  const p = String(progName || 'Prog')
    .replace(/Faculty of Science/gi, '')
    .replace(/FSc\s+/gi, '')
    .replace(/FSC\s+/gi, '')
    .replace(/Pre-Engineering/gi, 'Pre-Eng')
    .replace(/Pre-Medical/gi, 'Pre-Med')
    .replace(/Computer Science/gi, 'CS')
    .replace(/Humanities/gi, 'Arts')
    .trim();
  const c = String(className || 'Class')
    .replace(/1st year/gi, '1st Yr')
    .replace(/2nd year/gi, '2nd Yr')
    .replace(/Grade\s+/gi, 'Gr ')
    .replace(/Class\s+/gi, 'Cls ')
    .trim();
  return `${p}(${c})`;
}

// Page 49: Fees — Student Scholarships
async function buildScholarships(query = {}, ctx = null) {
  await normalizeContext(ctx, query);
  const explicitSessId = getExplicitSessionObjectId(query);
  const studentFilter = buildActiveStudentQuery(query);

  const [students, programs, structures] = await Promise.all([
    Student.find(studentFilter)
      .select('fName lName fatherOrguardian fatherName guardianName rollNumber programId classId sectionId sessionId tuitionFee isScholarship100 scholarshipAuthority scholarshipRemarks installments')
      .populate('programId', 'name code')
      .populate('classId', 'name')
      .lean(),
    Program.find().select('_id name code').lean(),
    FeeStructure.find({
      ...(explicitSessId
        ? {
            $or: [
              { sessionId: explicitSessId },
              { sessionId: null },
              { sessionId: { $exists: false } },
            ],
          }
        : {}),
    })
      .populate('feeHeads.headId')
      .lean(),
  ]);

  if (students.length === 0) {
    const selectedFilters = await getFilterLabels(query);
    return {
      signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
      selectedFilters,
      kpis: [
        { key: 'totalStudents', label: 'Enrolled students', value: '0', rawValue: 0 },
        { key: 'beneficiaries', label: 'Scholarship beneficiaries', value: '0', rawValue: 0 },
        { key: 'standardFeeTotal', label: 'Standard tuition total', value: 'Rs 0', rawValue: 0 },
        { key: 'decidedFeeTotal', label: 'Agreed tuition total', value: 'Rs 0', rawValue: 0 },
        { key: 'concessionsTotal', label: 'Total grant amount', value: 'Rs 0', rawValue: 0 },
      ],
      columns: [
        { key: 'student', label: 'Student', align: 'left' },
        { key: 'program', label: 'Program', align: 'left' },
        { key: 'class', label: 'Class', align: 'left' },
        { key: 'standardFee', label: 'Standard tuition (Rs)', align: 'right' },
        { key: 'decidedFee', label: 'Agreed fee (Rs)', align: 'right' },
        { key: 'grantAmount', label: 'Scholarship grant (Rs)', align: 'right' },
        { key: 'scholarshipPct', label: 'Concession %', align: 'right' },
        { key: 'scholarshipCategory', label: 'Authority / Category', align: 'left' },
        { key: 'status', label: 'Standing', align: 'left' },
      ],
      rows: [],
      totalsRow: null,
      secondaryTables: [],
      charts: [],
      insight: { severity: 'info', message: 'No active student records found for the selected criteria.' },
      rawExtra: { totalStudents: 0, beneficiaries: 0, standardFeeTotal: 0, decidedFeeTotal: 0, concessionsTotal: 0 },
    };
  }

  // Derive program benchmark standard tuition fee from FeeStructuresTab (FeeStructure model)
  const progStandardFeeMap = new Map();
  const classProgStandardFeeMap = new Map();

  for (const struct of structures) {
    const pid = String(struct.programId?._id || struct.programId || '');
    const cid = String(struct.classId?._id || struct.classId || '');
    let fee = Number(struct.totalAmount || 0);

    const headsList = Array.isArray(struct.feeHeads) ? struct.feeHeads : (Array.isArray(struct.heads) ? struct.heads : []);
    if (headsList.length > 0) {
      const tuitionHeadSum = headsList
        .filter(h => h?.headId?.isTuition === true || /tuition/i.test(h?.headId?.name || ''))
        .reduce((sum, h) => sum + Number(h.amount || 0), 0);
      if (tuitionHeadSum > 0) fee = tuitionHeadSum;
    }

    if (pid && cid && fee > 0) {
      classProgStandardFeeMap.set(`${pid}_${cid}`, fee);
    }
    if (pid && fee > 0) {
      if (!progStandardFeeMap.has(pid) || fee > progStandardFeeMap.get(pid)) {
        progStandardFeeMap.set(pid, fee);
      }
    }
  }

  // Ensure every program has its defined benchmark tuition fee
  for (const prog of programs) {
    const pid = String(prog._id);
    if (!progStandardFeeMap.has(pid) || progStandardFeeMap.get(pid) <= 0) {
      const candidateFees = students
        .filter(s => String(s.programId?._id || s.programId) === pid)
        .map(s => {
          const plan = Array.isArray(s.installments) && s.installments.length
            ? s.installments.reduce((sum, i) => sum + Number(i.amount ?? i.basePayable ?? i.totalAmount ?? i.discountAmount ?? i.discount ?? 0), 0)
            : 0;
          return Math.max(Number(s.tuitionFee || 0), plan);
        })
        .filter(f => f > 0);
      const fee = candidateFees.length ? Math.max(...candidateFees) : 0;
      progStandardFeeMap.set(pid, fee);
    }
  }

  const scholarshipType = String(query.scholarshipType || 'all').toLowerCase();

  const progClassAggMap = new Map();
  const allRows = [];
  let grandStandard = 0;
  let grandDecided = 0;
  let grandGrant = 0;
  let beneficiaryCount = 0;

  for (const s of students) {
    const pid = String(s.programId?._id || s.programId || '');
    const cid = String(s.classId?._id || s.classId || '');
    const progName = s.programId?.name || 'General';
    const className = resolveClassName(s) || s.classId?.name || 'Class';
    const benchmark = classProgStandardFeeMap.get(`${pid}_${cid}`) || progStandardFeeMap.get(pid) || 0;
    const isFull = Boolean(s.isScholarship100);

    const installmentPlanTotal = Array.isArray(s.installments) && s.installments.length > 0
      ? s.installments.reduce((sum, i) => sum + Number(i.amount ?? i.basePayable ?? i.totalAmount ?? i.discountAmount ?? i.discount ?? 0), 0)
      : 0;
    const studentBasePackage = Math.max(Number(s.tuitionFee || 0), installmentPlanTotal);

    let standardFee = 0;
    let decidedFee = 0;
    let grantAmount = 0;
    let grantPct = 0;

    if (isFull) {
      standardFee = Math.max(benchmark, studentBasePackage);
      decidedFee = 0;
      grantAmount = standardFee;
      grantPct = 100;
    } else {
      decidedFee = studentBasePackage > 0
        ? (s.tuitionFee != null && Number(s.tuitionFee) > 0 ? Number(s.tuitionFee) : studentBasePackage)
        : benchmark;
      standardFee = Math.max(benchmark, decidedFee, studentBasePackage);
      grantAmount = Math.max(0, standardFee - decidedFee);
      grantPct = standardFee > 0 ? Math.round((grantAmount / standardFee) * 100) : 0;
    }

    // Track program & class metrics for the trend chart
    const progClassKey = `${pid}_${cid}`;
    const shortLabel = formatShortProgramClass(progName, className);
    if (!progClassAggMap.has(progClassKey)) {
      const pcBenchmark = classProgStandardFeeMap.get(`${pid}_${cid}`) || progStandardFeeMap.get(pid) || benchmark;
      progClassAggMap.set(progClassKey, {
        program: shortLabel,
        programName: progName,
        className,
        standardSum: 0,
        decidedSum: 0,
        count: 0,
        benchmark: pcBenchmark,
      });
    }
    const pca = progClassAggMap.get(progClassKey);
    pca.standardSum += standardFee;
    pca.decidedSum += decidedFee;
    pca.count += 1;
    if (standardFee > pca.benchmark) pca.benchmark = standardFee;

    if (scholarshipType === '100_percent' && !isFull && grantPct < 100) continue;
    if (scholarshipType === 'partial' && (isFull || grantPct === 100 || grantAmount <= 0)) continue;

    grandStandard += standardFee;
    grandDecided += decidedFee;
    grandGrant += grantAmount;
    if (grantAmount > 0 || isFull) beneficiaryCount += 1;

    allRows.push({
      id: String(s._id),
      student: formatStudentInfo(s),
      program: progName,
      class: resolveClassName(s),
      standardFee: formatRs(standardFee),
      decidedFee: formatRs(decidedFee),
      grantAmount: formatRs(grantAmount),
      scholarshipPct: `${grantPct}%`,
      scholarshipCategory: isFull
        ? '100% Full Scholarship'
        : (s.scholarshipAuthority || (grantAmount > 0 ? 'Concession / Merit' : 'Standard Tuition')),
      status: isFull
        ? 'Full Scholarship'
        : (grantAmount > 0 ? 'Partial Scholarship' : 'Full Fee Package'),
      _raw: {
        standardFee,
        decidedFee,
        grantAmount,
        grantPct,
        isScholarship100: isFull,
      },
    });
  }

  // Sort rows: beneficiaries on top, highest grant first
  allRows.sort((a, b) => b._raw.grantAmount - a._raw.grantAmount);

  const chartData = [];
  const charts = [];

  const columns = [
    { key: 'student', label: 'Student', align: 'left' },
    { key: 'program', label: 'Program', align: 'left' },
    { key: 'class', label: 'Class', align: 'left' },
    { key: 'standardFee', label: 'Standard tuition (Rs)', align: 'right' },
    { key: 'decidedFee', label: 'Agreed fee (Rs)', align: 'right' },
    { key: 'grantAmount', label: 'Scholarship grant (Rs)', align: 'right' },
    { key: 'scholarshipPct', label: 'Concession %', align: 'right' },
    { key: 'scholarshipCategory', label: 'Authority / Category', align: 'left' },
    { key: 'status', label: 'Standing', align: 'left' },
  ];

  const totalsRow = {
    student: 'TOTAL',
    program: `${formatNum(allRows.length)} students evaluated`,
    class: '—',
    standardFee: formatRs(grandStandard),
    decidedFee: formatRs(grandDecided),
    grantAmount: formatRs(grandGrant),
    scholarshipPct: formatPct(grandGrant, grandStandard),
    scholarshipCategory: `${formatNum(beneficiaryCount)} beneficiaries`,
    status: '—',
  };

  const selectedFilters = await getFilterLabels(query);

  return {
    signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
    selectedFilters,
    kpis: [
      { key: 'totalStudents', label: 'Enrolled students', value: formatNum(students.length), rawValue: students.length },
      { key: 'beneficiaries', label: 'Scholarship beneficiaries', value: formatNum(beneficiaryCount), rawValue: beneficiaryCount },
      { key: 'standardFeeTotal', label: 'Standard tuition total', value: formatRs(grandStandard), rawValue: grandStandard },
      { key: 'decidedFeeTotal', label: 'Agreed tuition commitment', value: formatRs(grandDecided), rawValue: grandDecided },
      { key: 'concessionsTotal', label: 'Total scholarships granted', value: formatRs(grandGrant), rawValue: grandGrant },
      { key: 'averageConcessionRate', label: 'Overall concession rate', value: formatPct(grandGrant, grandStandard), rawValue: pctValue(grandGrant, grandStandard) },
    ],
    columns,
    rows: allRows,
    totalsRow,
    secondaryTables: [],
    charts,
    insight: {
      severity: 'info',
      message: `Out of ${students.length} active student(s), ${beneficiaryCount} receive scholarships or concessions totaling ${formatRs(grandGrant)} (${formatPct(grandGrant, grandStandard)} of benchmark standard tuition). Institutional net fee commitment: ${formatRs(grandDecided)}.`,
    },
    rawExtra: {
      totalStudents: students.length,
      beneficiaries: beneficiaryCount,
      standardFeeTotal: grandStandard,
      decidedFeeTotal: grandDecided,
      concessionsTotal: grandGrant,
      chartData,
    },
  };
}

// Page 18: Cashier & Payment Method Reconciliation
async function buildCashierReconciliation(query = {}, ctx = null) {
  await normalizeContext(ctx, query);
  const { start, end, startStr, endStr } = resolveDayBounds(query.dateFrom, query.dateTo, 0);
  const receiptStatus = String(query.receiptStatus || 'POSTED').trim().toUpperCase();
  const [cashierIds, cashierOptions] = await Promise.all([
    resolveCashierUserIds(query.cashierId),
    buildCashierOptions(),
  ]);
  const cashierSet = cashierIds ? new Set(cashierIds.map(String)) : null;

  const statusCond = receiptStatus === 'VOID'
    ? { status: 'VOID' }
    : receiptStatus === 'ALL'
      ? {}
      : { status: { $ne: 'VOID' } };

  const receipts = await FeePaymentReceipt.find({
    ...statusCond,
    receiptType: { $nin: ['ADVANCE_SETTLEMENT', 'ARREARS_SETTLEMENT'] },
    $or: [
      { paidDate: { $gte: start, $lte: end } },
      { paidDate: null, createdAt: { $gte: start, $lte: end } },
    ],
  })
    .populate('recordedBy', 'name role email')
    .populate({
      path: 'studentId',
      select: 'fName lName rollNumber fatherOrguardian fatherName guardianName',
    })
    .populate({
      path: 'challanId',
      select: 'challanNo status grossAmount netPayable basePayable installmentMonth installmentNumber',
    })
    .sort({ paidDate: -1, createdAt: -1 })
    .lean();

  const groupMap = new Map();
  for (const r of receipts) {
    const recId = r.recordedBy?._id ? String(r.recordedBy._id) : (r.recordedBy ? String(r.recordedBy) : 'counter');
    if (cashierSet && !cashierSet.has(recId)) continue;
    const cashierName = r.recordedBy?.name || 'Counter / Front Desk';
    if (!groupMap.has(recId)) {
      groupMap.set(recId, {
        cashierId: recId === 'counter' ? null : recId,
        cashierName,
        cash: 0,
        bankTransfer: 0,
        online: 0,
        receiptCount: 0,
        total: 0,
        receipts: [],
      });
    }
    const g = groupMap.get(recId);
    const amt = Number(r.amountPaid || 0);
    const bucket = classifyPaymentMethod(r.paymentMode);
    g[bucket] += amt;
    g.receiptCount += 1;
    g.total += amt;

    const studentInfo = r.studentId
      ? formatStudentInfo(r.studentId)
      : 'Unknown Student';
    const challanNo = r.challanId?.challanNo || '—';

    g.receipts.push({
      receiptNo: r.receiptNo || '—',
      paidDate: formatDate(r.paidDate || r.createdAt),
      student: studentInfo,
      challanNo,
      paymentMode: r.paymentMode || 'Cash',
      amount: formatRs(amt),
      status: String(r.status || 'POSTED').toUpperCase(),
      remarks: r.remarks || r.transactionId || '—',
      _raw: { amt, paymentMode: r.paymentMode },
    });
  }

  const columns = [
    { key: 'cashierName', label: 'Staff / Cashier', align: 'left' },
    { key: 'cash', label: 'Cash (Rs)', align: 'right' },
    { key: 'bankTransfer', label: 'Bank transfer (Rs)', align: 'right' },
    { key: 'online', label: 'Online (Rs)', align: 'right' },
    { key: 'receiptCount', label: 'Receipts', align: 'right' },
    { key: 'total', label: 'Total collected (Rs)', align: 'right' },
  ];

  let grandCash = 0;
  let grandBank = 0;
  let grandOnline = 0;
  let grandCount = 0;
  let grandTotal = 0;

  const rows = Array.from(groupMap.values())
    .sort((a, b) => b.total - a.total)
    .map(g => {
      grandCash += g.cash;
      grandBank += g.bankTransfer;
      grandOnline += g.online;
      grandCount += g.receiptCount;
      grandTotal += g.total;

      const childScreen = {
        title: `Cashier Receipts — ${g.cashierName}`,
        subtitle: `Itemized collection records received by ${g.cashierName} (${formatDate(start)} to ${formatDate(end)})`,
        kpis: [
          { key: 'totalCollected', label: 'Total Amount Collected', value: formatRs(g.total), changeType: 'positive' },
          { key: 'cash', label: 'Cash Amount', value: formatRs(g.cash), changeType: 'neutral' },
          { key: 'bankTransfer', label: 'Bank Transfer Amount', value: formatRs(g.bankTransfer), changeType: 'neutral' },
          { key: 'online', label: 'Online / Gateway Amount', value: formatRs(g.online), changeType: 'neutral' },
          { key: 'receiptCount', label: 'Total Receipts Issued', value: g.receiptCount, changeType: 'neutral' },
        ],
        columns: [
          { key: 'receiptNo', label: 'Receipt no.', align: 'left' },
          { key: 'paidDate', label: 'Paid date', align: 'left' },
          { key: 'student', label: 'Student', align: 'left' },
          { key: 'challanNo', label: 'Challan no.', align: 'left' },
          { key: 'paymentMode', label: 'Payment mode', align: 'left' },
          { key: 'amount', label: 'Amount (Rs)', align: 'right' },
          { key: 'status', label: 'Status', align: 'left' },
          { key: 'remarks', label: 'Remarks / Ref', align: 'left' },
        ],
        rows: g.receipts,
        totalsRow: {
          receiptNo: 'TOTAL',
          paidDate: '—',
          student: '—',
          challanNo: '—',
          paymentMode: '—',
          amount: formatRs(g.total),
          status: '—',
          remarks: '—',
        },
      };

      return {
        id: g.cashierId || 'counter',
        cashierName: g.cashierName,
        cash: formatRs(g.cash),
        bankTransfer: formatRs(g.bankTransfer),
        online: formatRs(g.online),
        receiptCount: g.receiptCount,
        total: formatRs(g.total),
        childScreen,
        _raw: {
          cash: g.cash,
          bankTransfer: g.bankTransfer,
          online: g.online,
          receiptCount: g.receiptCount,
          total: g.total,
        },
      };
    });

  const totalsRow = {
    cashierName: 'TOTAL',
    cash: formatRs(grandCash),
    bankTransfer: formatRs(grandBank),
    online: formatRs(grandOnline),
    receiptCount: grandCount,
    total: formatRs(grandTotal),
  };

  const charts = rows.length ? [{
    type: 'bar',
    title: 'Collection by Staff / Cashier & Payment Method',
    xKey: 'name',
    series: [
      { dataKey: 'cash', label: 'Cash (Rs)' },
      { dataKey: 'bankTransfer', label: 'Bank Transfer (Rs)' },
      { dataKey: 'online', label: 'Online (Rs)' },
    ],
    data: rows.map(r => ({
      name: r.cashierName,
      cash: Math.round(r._raw.cash),
      bankTransfer: Math.round(r._raw.bankTransfer),
      online: Math.round(r._raw.online),
    })),
  }] : [];

  const selectedFilters = await getFilterLabels(query);

  return {
    signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
    selectedFilters,
    kpis: [
      { key: 'totalCollected', label: 'Total Collections', value: formatRs(grandTotal), rawValue: grandTotal },
      { key: 'cashShare', label: 'Cash Collected', value: formatRs(grandCash), rawValue: grandCash },
      { key: 'bankShare', label: 'Bank Transfers', value: formatRs(grandBank), rawValue: grandBank },
      { key: 'onlineShare', label: 'Online Gateway', value: formatRs(grandOnline), rawValue: grandOnline },
      { key: 'receiptCount', label: 'Receipts Issued', value: formatNum(grandCount), rawValue: grandCount },
    ],
    columns,
    rows,
    totalsRow,
    secondaryTables: [],
    charts,
    insight: {
      severity: 'info',
      message: `Total collections across all cashiers and counters amount to ${formatRs(grandTotal)} across ${grandCount} receipt(s). Cash: ${formatRs(grandCash)}, Bank transfer: ${formatRs(grandBank)}, Online: ${formatRs(grandOnline)}. Click on any cashier row to inspect itemized receipts.`,
    },
    rawExtra: {
      filterOptions: { cashierId: cashierOptions },
      grandCash,
      grandBank,
      grandOnline,
      grandCount,
      grandTotal,
    },
  };
}

// Page 50: Fees — Class-wise Fee Report
async function buildClassWiseFee(query = {}, ctx = null) {
  await normalizeContext(ctx, query);
  const explicitSessId = getExplicitSessionObjectId(query);
  const studentFilter = buildActiveStudentQuery(query);

  const students = await Student.find(studentFilter)
    .select('fName lName rollNumber programId classId sectionId sessionId')
    .populate('programId', 'name code')
    .populate('classId', 'name')
    .populate('sectionId', 'name')
    .lean();

  if (students.length === 0) {
    const selectedFilters = await getFilterLabels(query);
    return {
      signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
      selectedFilters,
      kpis: [
        { key: 'totalAmount', label: 'Total Assessed Fee', value: 'Rs 0', rawValue: 0 },
        { key: 'totalPaid', label: 'Total Collected Fee', value: 'Rs 0', rawValue: 0 },
        { key: 'totalDue', label: 'Total Outstanding Due', value: 'Rs 0', rawValue: 0 },
        { key: 'recoveryRate', label: 'Overall Recovery Rate', value: '0%', rawValue: 0 },
      ],
      columns: [
        { key: 'classSection', label: 'Class & Section', align: 'left' },
        { key: 'program', label: 'Program', align: 'left' },
        { key: 'studentCount', label: 'Students', align: 'right' },
        { key: 'totalAmount', label: 'Total Amount (Rs)', align: 'right' },
        { key: 'totalPaid', label: 'Total Paid (Rs)', align: 'right' },
        { key: 'totalDue', label: 'Total Due (Rs)', align: 'right' },
        { key: 'recoveryRate', label: 'Recovery %', align: 'right' },
      ],
      rows: [],
      totalsRow: null,
      secondaryTables: [],
      charts: [],
      insight: { severity: 'info', message: 'No active student records match the selected class and section criteria.' },
      rawExtra: { totalAmount: 0, totalPaid: 0, totalDue: 0, studentCount: 0 },
    };
  }

  const studentIds = students.map(s => s._id);

  const [feeChallans, extraChallans] = await Promise.all([
    FeeChallan.find({
      studentId: { $in: studentIds },
      status: { $nin: ['VOID'] },
      ...(explicitSessId ? { $or: [{ sessionId: explicitSessId }, { sessionId: null }, { sessionId: { $exists: false } }] } : {}),
    }).lean(),
    ExtraChallan.find({
      studentId: { $in: studentIds },
      status: { $nin: ['VOID'] },
      ...(explicitSessId ? { sessionId: explicitSessId } : {}),
    }).lean(),
  ]);

  const studentChallanMap = new Map();
  for (const ch of feeChallans) {
    const sid = String(ch.studentId);
    if (!studentChallanMap.has(sid)) studentChallanMap.set(sid, []);
    studentChallanMap.get(sid).push(ch);
  }

  const extraChallanMap = new Map();
  for (const ec of extraChallans) {
    const sid = String(ec.studentId);
    if (!extraChallanMap.has(sid)) extraChallanMap.set(sid, []);
    extraChallanMap.get(sid).push(ec);
  }

  const studentTotals = new Map();
  for (const s of students) {
    const sid = String(s._id);
    const regChallans = studentChallanMap.get(sid) || [];
    const exChallans = extraChallanMap.get(sid) || [];

    // Order regular challans by installment number or date
    regChallans.sort((a, b) => {
      const ia = a.installmentNumber != null && !Number.isNaN(Number(a.installmentNumber)) ? Number(a.installmentNumber) : 999;
      const ib = b.installmentNumber != null && !Number.isNaN(Number(b.installmentNumber)) ? Number(b.installmentNumber) : 999;
      if (ia !== ib) return ia - ib;
      const da = a.dueDate ? new Date(a.dueDate).getTime() : (a.createdAt ? new Date(a.createdAt).getTime() : 0);
      const db = b.dueDate ? new Date(b.dueDate).getTime() : (b.createdAt ? new Date(b.createdAt).getTime() : 0);
      return da - db;
    });

    let sDebit = 0;
    let sDiscount = 0;
    let sPaid = 0;

    for (const ch of regChallans) {
      const base = Number(ch.basePayable ?? ch.amount ?? 0);
      const rawHeads = Array.isArray(ch.challanHeads)
        ? ch.challanHeads
        : (Array.isArray(ch.selectedHeads) ? ch.selectedHeads : []);
      const heads = Number(ch.headsAmount ?? rawHeads.reduce((s, h) => s + Number(h?.amount || 0), 0));
      const hasAbsenteeInHeads = rawHeads.some(h => (h?.name || '').toLowerCase().includes('absent'));
      const absentee = hasAbsenteeInHeads ? 0 : Number(ch.absenteeFineAmount || 0);
      const late = Number(ch.lateFeeAmount ?? ch.fineAmount ?? 0);
      const discount = Number(ch.discountAmount ?? ch.discount ?? 0);

      // Deduplicate arrears carried over: if already billed on prior regular challan, do not debit again
      let unbilledOpeningArrears = 0;
      if (Number(ch.arrearsAmount || 0) > 0) {
        const hasPrior = regChallans.some(other =>
          String(other._id) !== String(ch._id) && (
            (other.installmentNumber != null && ch.installmentNumber != null && Number(other.installmentNumber) < Number(ch.installmentNumber)) ||
            (new Date(other.createdAt).getTime() < new Date(ch.createdAt).getTime())
          )
        );
        if (!hasPrior) unbilledOpeningArrears = Number(ch.arrearsAmount);
      }

      const debit = base + heads + late + absentee + unbilledOpeningArrears;
      sDebit += debit;
      sDiscount += discount;
      sPaid += Number(ch.paidAmount || 0);
    }

    for (const ec of exChallans) {
      const amt = Math.max(0, Number(ec.amount || 0) - Number(ec.discount || 0));
      sDebit += amt;
      sPaid += Number(ec.paidAmount || 0);
    }

    const assessed = Math.max(0, sDebit - sDiscount);
    const paid = sPaid;
    const due = Math.max(0, assessed - paid);
    studentTotals.set(sid, { amount: assessed, paid, due });
  }

  // Group by Class & Section in a single cell
  const groupMap = new Map();

  for (const s of students) {
    const sid = String(s._id);
    const className = s.classId?.name || 'Class';
    const sectionName = s.sectionId?.name || null;
    const classSectionKey = `${s.classId?._id || 'noclass'}_${s.sectionId?._id || 'nosect'}`;
    const classSectionLabel = sectionName ? `${className} · Section ${sectionName}` : `${className} (No Section)`;
    const progName = s.programId?.name || '—';

    if (!groupMap.has(classSectionKey)) {
      groupMap.set(classSectionKey, {
        classSection: classSectionLabel,
        program: progName,
        studentCount: 0,
        totalAmount: 0,
        totalPaid: 0,
        totalDue: 0,
      });
    }

    const g = groupMap.get(classSectionKey);
    g.studentCount += 1;
    const totals = studentTotals.get(sid);
    if (totals) {
      g.totalAmount += totals.amount;
      g.totalPaid += totals.paid;
      g.totalDue += totals.due;
    }
  }

  const columns = [
    { key: 'classSection', label: 'Class & Section', align: 'left' },
    { key: 'program', label: 'Program', align: 'left' },
    { key: 'studentCount', label: 'Students', align: 'right' },
    { key: 'totalAmount', label: 'Total Amount (Rs)', align: 'right' },
    { key: 'totalPaid', label: 'Total Paid (Rs)', align: 'right' },
    { key: 'totalDue', label: 'Total Due (Rs)', align: 'right' },
    { key: 'recoveryRate', label: 'Recovery %', align: 'right' },
  ];

  let grandStudents = 0;
  let grandTotalAmount = 0;
  let grandTotalPaid = 0;
  let grandTotalDue = 0;

  const rows = Array.from(groupMap.values())
    .map(g => {
      grandStudents += g.studentCount;
      grandTotalAmount += g.totalAmount;
      grandTotalPaid += g.totalPaid;
      grandTotalDue += g.totalDue;

      return {
        classSection: g.classSection,
        program: g.program,
        studentCount: g.studentCount,
        totalAmount: formatRs(g.totalAmount),
        totalPaid: formatRs(g.totalPaid),
        totalDue: formatRs(g.totalDue),
        recoveryRate: formatPct(g.totalPaid, g.totalAmount),
        _raw: {
          studentCount: g.studentCount,
          totalAmount: g.totalAmount,
          totalPaid: g.totalPaid,
          totalDue: g.totalDue,
        },
      };
    })
    .sort((a, b) => b._raw.totalDue - a._raw.totalDue);

  const totalsRow = {
    classSection: 'TOTAL',
    program: '—',
    studentCount: grandStudents,
    totalAmount: formatRs(grandTotalAmount),
    totalPaid: formatRs(grandTotalPaid),
    totalDue: formatRs(grandTotalDue),
    recoveryRate: formatPct(grandTotalPaid, grandTotalAmount),
  };

  const charts = [];

  const selectedFilters = await getFilterLabels(query);

  return {
    signatures: ['Admin & Accounts Manager', 'Accounts Officer', 'Principal / Director'],
    selectedFilters,
    kpis: [
      { key: 'totalAmount', label: 'Total Assessed Fee', value: formatRs(grandTotalAmount), rawValue: grandTotalAmount },
      { key: 'totalPaid', label: 'Total Collected Fee', value: formatRs(grandTotalPaid), rawValue: grandTotalPaid },
      { key: 'totalDue', label: 'Total Outstanding Due', value: formatRs(grandTotalDue), rawValue: grandTotalDue },
      { key: 'recoveryRate', label: 'Overall Recovery Rate', value: formatPct(grandTotalPaid, grandTotalAmount), rawValue: pctValue(grandTotalPaid, grandTotalAmount) },
    ],
    columns,
    rows,
    totalsRow,
    secondaryTables: [],
    charts,
    insight: {
      severity: grandTotalDue > 0 ? 'warning' : 'info',
      message: `Across ${rows.length} class and section group(s) with ${grandStudents} student(s), total assessed fee is ${formatRs(grandTotalAmount)}. Total collections stand at ${formatRs(grandTotalPaid)} (${formatPct(grandTotalPaid, grandTotalAmount)} recovery rate) with ${formatRs(grandTotalDue)} outstanding due.`,
    },
    rawExtra: {
      totalAmount: grandTotalAmount,
      totalPaid: grandTotalPaid,
      totalDue: grandTotalDue,
      studentCount: grandStudents,
    },
  };
}

// ---------------------------------------------------------------------------
// Inline Report Actions
// ---------------------------------------------------------------------------

async function handleLogFeeReminder(payload = {}, ctx = null) {
  const { reqUser } = await normalizeContext(ctx);
  const {
    studentId,
    challanId,
    installmentNumber,
    contactOutcome,
    commitmentDate,
    nextFollowUpDate,
    contactedPerson,
    contactPhone,
    remarks,
  } = payload;

  if (!studentId || !mongoose.Types.ObjectId.isValid(studentId)) {
    const err = new Error('Valid studentId is required to log a fee reminder');
    err.statusCode = 400;
    throw err;
  }

  // Resolve staff if reqUser is linked to a Staff document
  let staffId = null;
  let staffName = '';
  if (reqUser) {
    const searchConditions = [];
    if (reqUser.refId && mongoose.Types.ObjectId.isValid(reqUser.refId)) {
      searchConditions.push({ _id: reqUser.refId });
    }
    if (reqUser.id && mongoose.Types.ObjectId.isValid(reqUser.id)) {
      searchConditions.push({ _id: reqUser.id });
    }
    if (reqUser.email) {
      searchConditions.push({ email: reqUser.email });
    }
    if (searchConditions.length > 0 && (mongoose.connection.readyState === 1 || Object.prototype.hasOwnProperty.call(Staff, 'findOne'))) {
      try {
        const staffDoc = await Staff.findOne({ $or: searchConditions }).lean();
        if (staffDoc) {
          staffId = staffDoc._id;
          staffName = staffDoc.name || '';
        }
      } catch {
        staffId = null;
      }
    }
  }
  if (!staffName) {
    staffName = reqUser?.name || reqUser?.email || 'Staff';
  }

  const allowedChannels = ['SMS', 'WHATSAPP', 'CALL', 'EMAIL', 'IN_PERSON'];
  const allowedStatuses = ['NOT_SENT', 'QUEUED', 'SENT', 'RESPONDED', 'FAILED'];
  const channel = allowedChannels.includes(String(payload.channel || '').toUpperCase())
    ? String(payload.channel).toUpperCase()
    : 'CALL';
  const status = allowedStatuses.includes(String(payload.status || '').toUpperCase())
    ? String(payload.status).toUpperCase()
    : 'SENT';

  const record = await FeeReminderLog.create({
    studentId,
    challanId: challanId && mongoose.Types.ObjectId.isValid(challanId) ? challanId : undefined,
    installmentNumber: installmentNumber != null && installmentNumber !== '' ? Number(installmentNumber) : null,
    channel,
    status,
    contactedPerson: String(contactedPerson || '').trim(),
    contactPhone: String(contactPhone || '').trim(),
    commitmentDate: commitmentDate ? new Date(commitmentDate) : null,
    contactOutcome: String(contactOutcome || '').trim(),
    remarks: String(remarks || '').trim(),
    nextFollowUpDate: nextFollowUpDate ? new Date(nextFollowUpDate) : null,
    staffId: staffId || undefined,
    staffName,
    loggedBy: reqUser?.id || null,
    loggedByName: staffName,
  });

  logReportActivity(
    reqUser,
    'LOG_FEE_REMINDER',
    `Logged ${channel} fee reminder (${status}) for student ${studentId}`,
    { entityType: 'FeeReminderLog', entityId: String(record._id) }
  );

  return {
    ok: true,
    message: `${channel} reminder logged (${status}).${commitmentDate ? ` Payment commitment: ${toYmd(new Date(commitmentDate))}.` : ''}`,
    record,
  };
}

async function handleCreateConcession(payload = {}, ctx = null) {
  const { reqUser } = await normalizeContext(ctx);
  const rawStudent = String(payload.studentId || '').trim();
  if (!rawStudent) {
    const err = new Error('Student ID or Roll Number is required');
    err.statusCode = 400;
    throw err;
  }

  const student = mongoose.Types.ObjectId.isValid(rawStudent)
    ? await Student.findById(rawStudent).lean()
    : await Student.findOne({ rollNumber: rawStudent }).lean();

  if (!student) {
    const err = new Error(`Student not found: ${rawStudent}`);
    err.statusCode = 404;
    throw err;
  }

  const amount = Number(payload.amount || 0);
  if (amount <= 0) {
    const err = new Error('Concession amount must be greater than 0');
    err.statusCode = 400;
    throw err;
  }

  const validTypes = ['SCHOLARSHIP', 'SIBLING', 'STAFF', 'MERIT', 'NEED_BASED', 'SPECIAL'];
  const cType = validTypes.includes(String(payload.concessionType || '').toUpperCase())
    ? String(payload.concessionType).toUpperCase()
    : 'SPECIAL';

  const grossAmount = Number(payload.grossAmount || student.tuitionFee || amount);

  const record = await FeeConcessionRequest.create({
    studentId: student._id,
    sessionId: payload.sessionId || student.sessionId || undefined,
    concessionType: cType,
    grossAmount,
    amount,
    reason: String(payload.reason || '').trim(),
    status: 'PENDING',
    createdBy: reqUser?.id || null,
    createdByName: reqUser?.name || reqUser?.email || 'Administrator',
  });

  logReportActivity(
    reqUser,
    'CREATE_CONCESSION_REQUEST',
    `Created PENDING ${cType} concession request of ${formatRs(amount)} for ${fullName(student)}`,
    { entityType: 'FeeConcessionRequest', entityId: String(record._id) }
  );

  return { ok: true, message: 'Concession request submitted (Pending approval).', record };
}

async function handleApproveConcession(payload = {}, ctx = null) {
  const { reqUser } = await normalizeContext(ctx);
  const { requestId, remarks } = payload;

  if (!requestId || !mongoose.Types.ObjectId.isValid(requestId)) {
    const err = new Error('Only pending/existing FeeConcessionRequest records can be approved via this action');
    err.statusCode = 400;
    throw err;
  }

  const doc = await FeeConcessionRequest.findById(requestId);
  if (!doc) {
    const err = new Error('Concession request not found');
    err.statusCode = 404;
    throw err;
  }
  if (doc.status === 'APPROVED') {
    return { ok: true, message: 'Concession request is already approved.', record: doc };
  }

  doc.status = 'APPROVED';
  doc.approvedBy = reqUser?.id || null;
  doc.approvedByName = reqUser?.name || reqUser?.email || 'Administrator';
  doc.approvedAt = new Date();
  if (remarks) doc.reason = doc.reason ? `${doc.reason} (${String(remarks).trim()})` : String(remarks).trim();
  await doc.save();

  logReportActivity(
    reqUser,
    'APPROVE_CONCESSION',
    `Approved ${doc.concessionType} concession of ${formatRs(doc.amount)}`,
    { entityType: 'FeeConcessionRequest', entityId: String(doc._id) }
  );

  return { ok: true, message: `Approved ${formatRs(doc.amount)} concession request.`, record: doc };
}

async function handleRejectConcession(payload = {}, ctx = null) {
  const { reqUser } = await normalizeContext(ctx);
  const { requestId, remarks } = payload;

  if (!requestId || !mongoose.Types.ObjectId.isValid(requestId)) {
    const err = new Error('Valid FeeConcessionRequest requestId is required');
    err.statusCode = 400;
    throw err;
  }

  const doc = await FeeConcessionRequest.findById(requestId);
  if (!doc) {
    const err = new Error('Concession request not found');
    err.statusCode = 404;
    throw err;
  }

  doc.status = 'REJECTED';
  doc.rejectedBy = reqUser?.id || null;
  doc.rejectedByName = reqUser?.name || reqUser?.email || 'Administrator';
  doc.rejectedAt = new Date();
  if (remarks) doc.reason = doc.reason ? `${doc.reason} [Rejected: ${String(remarks).trim()}]` : `Rejected: ${String(remarks).trim()}`;
  await doc.save();

  logReportActivity(
    reqUser,
    'REJECT_CONCESSION',
    `Rejected ${doc.concessionType} concession request of ${formatRs(doc.amount)}`,
    { entityType: 'FeeConcessionRequest', entityId: String(doc._id) }
  );

  return { ok: true, message: 'Concession request rejected.', record: doc };
}

async function handleSaveCashierReconciliation(payload = {}, ctx = null) {
  const { reqUser } = await normalizeContext(ctx);
  const dateStr = toYmd(payload.date);
  const cashierId = payload.cashierId && mongoose.Types.ObjectId.isValid(payload.cashierId)
    ? new mongoose.Types.ObjectId(String(payload.cashierId))
    : null;
  const cashierName = String(payload.cashierName || 'Counter').trim();

  const openingCash = Number(payload.openingCash || 0);
  const cashCollected = Number(payload.cashCollected || 0);
  const bankTransfer = Number(payload.bankTransfer || 0);
  const onlineCollected = Number(payload.onlineCollected || 0);
  const cashCounted = Number(payload.cashCounted ?? cashCollected);
  const variance = cashCounted - (openingCash + cashCollected);

  const entry = {
    cashierId,
    cashierName,
    openingCash,
    cashCollected,
    bankTransfer,
    onlineCollected,
    cashCounted,
    variance,
    bankReference: String(payload.bankReference || '').trim(),
    approvedByName: reqUser?.name || reqUser?.email || 'Administrator',
    approvedAt: new Date(),
  };

  let closing = await FinanceClosing.findOne({ date: dateStr }).sort({ createdAt: -1 });
  if (closing) {
    const list = Array.isArray(closing.cashierReconciliation) ? closing.cashierReconciliation : [];
    const idx = list.findIndex(item =>
      (cashierId && item.cashierId && String(item.cashierId) === String(cashierId)) ||
      (item.cashierName && item.cashierName.toLowerCase() === cashierName.toLowerCase())
    );
    if (idx >= 0) list[idx] = entry;
    else list.push(entry);
    closing.cashierReconciliation = list;
    if (payload.remarks) closing.remarks = String(payload.remarks).trim();
    await closing.save();
  } else {
    closing = await FinanceClosing.create({
      date: dateStr,
      type: 'CASHIER_RECONCILIATION',
      closedBy: reqUser?.id || null,
      closedByName: reqUser?.name || reqUser?.email || 'Administrator',
      remarks: String(payload.remarks || 'Cashier reconciliation saved from Fee Report').trim(),
      cashierReconciliation: [entry],
    });
  }

  logReportActivity(
    reqUser,
    'SAVE_CASHIER_RECONCILIATION',
    `Saved cashier reconciliation for ${cashierName} on ${dateStr} (variance: ${formatRs(variance)})`,
    { entityType: 'FinanceClosing', entityId: String(closing._id) }
  );

  return {
    ok: true,
    message: `Saved reconciliation for ${cashierName} (variance: ${formatRs(variance)}).`,
    record: entry,
    closingId: String(closing._id),
  };
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

const HANDLERS = {
  'fees-collection-register': buildCollectionRegister,
  'fees-student-ledger': buildStudentLedger,
  'fees-installment-schedule': buildInstallmentSchedule,
  'fees-defaulters-overdue': buildDefaultersOverdue,
  'fees-upcoming-reminders': buildUpcomingReminders,
  'fees-receivables-ageing': buildReceivablesAgeing,
  'fees-discounts': buildDiscounts,
  'fees-discounts-concessions': buildDiscounts,
  'fees-scholarships': buildScholarships,
  'fees-cashier-reconciliation': buildCashierReconciliation,
  'fees-class-wise': buildClassWiseFee,
};

const ACTIONS = {
  'log-fee-reminder': handleLogFeeReminder,
  'create-concession': handleCreateConcession,
  'approve-concession': handleApproveConcession,
  'reject-concession': handleRejectConcession,
};

module.exports = { CATALOG, HANDLERS, ACTIONS };
