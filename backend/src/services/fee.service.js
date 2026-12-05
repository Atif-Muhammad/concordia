const mongoose = require('mongoose');
const {
  FeeHead,
  FeeChallanLine,
  ExtraChallanLine,
  HostelChallanLine,
  ExtraFeePayment,
  FeeStructure,
  FeeChallan,
  ExtraChallan,
  StudentCreditLedger,
  FeePaymentReceipt,
  FeeSettings,
  InstituteSettings,
  Student,
  Wallet,
  WalletTransaction,
  User,
  Class,
  Program,
  Section,
  HostelChallan,
  AcademicSession,
  Attendance
} = require('../models');
const {
  ACTIVE_STUDENT_FILTER,
  buildStudentStatusCondition,
  isStudentActive,
  withActiveStudentFilter,
  getActiveStudentIds,
} = require('../utils/studentStatus');
const {
  buildFlexibleWhitespaceRegex,
  buildStudentSearchCondition,
} = require('../utils/studentSearch');
const {
  resolveAncestorChallanIds,
  resolveExtraAncestorIds,
  loadChallanLines,
  summarizeChallanLines,
} = require('./reports/feeCalculations');
const { toObjectIds, applyMultiIdFilter, applyMultiStringFilter } = require('../utils/filterHelpers');
const feePayment = require('./fee.payment.service');
const extraPayment = require('./extra.payment.service');

const getPreviousMonthInfo = (monthInput) => {
  const monthNames = ["January","February","March","April","May","June","July","August","September","October","November","December"];
  if (!monthInput) {
    const now = new Date();
    const prevDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const prevYear = prevDate.getFullYear();
    const prevMonthNum = prevDate.getMonth() + 1;
    const prevMonthStr = `${prevYear}-${String(prevMonthNum).padStart(2, '0')}`;
    return {
      prevMonthStr,
      prevMonthName: monthNames[prevDate.getMonth()],
      prevMonthYear: prevYear
    };
  }

  const str = String(monthInput).trim();
  if (/^\d{4}-\d{1,2}$/.test(str)) {
    const [y, m] = str.split('-').map(Number);
    const date = new Date(y, m - 1, 1);
    date.setMonth(date.getMonth() - 1);
    const prevYear = date.getFullYear();
    const prevMonthNum = date.getMonth() + 1;
    const prevMonthStr = `${prevYear}-${String(prevMonthNum).padStart(2, '0')}`;
    return {
      prevMonthStr,
      prevMonthName: monthNames[date.getMonth()],
      prevMonthYear: prevYear
    };
  }

  const parts = str.split(/\s+/);
  let monthIdx = -1;
  let year = new Date().getFullYear();

  for (const part of parts) {
    const idx = monthNames.findIndex(m => m.toLowerCase() === part.toLowerCase());
    if (idx !== -1) monthIdx = idx;
    else if (/^\d{4}$/.test(part)) year = Number(part);
  }

  if (monthIdx !== -1) {
    const date = new Date(year, monthIdx, 1);
    date.setMonth(date.getMonth() - 1);
    const prevYear = date.getFullYear();
    const prevMonthNum = date.getMonth() + 1;
    const prevMonthStr = `${prevYear}-${String(prevMonthNum).padStart(2, '0')}`;
    return {
      prevMonthStr,
      prevMonthName: monthNames[date.getMonth()],
      prevMonthYear: prevYear
    };
  }

  const now = new Date();
  const prevDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const prevYear = prevDate.getFullYear();
  const prevMonthNum = prevDate.getMonth() + 1;
  const prevMonthStr = `${prevYear}-${String(prevMonthNum).padStart(2, '0')}`;
  return {
    prevMonthStr,
    prevMonthName: monthNames[prevDate.getMonth()],
    prevMonthYear: prevYear
  };
};

// Challans paid through payment flow v2 (fee.payment.service.js) keep their amounts in FeeChallanLine rows.
// Legacy writers (self-heal, cron, absentee sync, edit/delete/pay) must never change them.
const isPaymentFlowV2 = (c) => Number(c?.paymentFlowVersion) === 2;
const V2_FILTER = { paymentFlowVersion: { $ne: 2 } };
function refuseIfPaymentFlowV2(challan, action) {
  if (isPaymentFlowV2(challan)) {
    const err = new Error(`Challan ${challan.challanNo} uses the new payment flow and cannot be ${action} here.`);
    err.statusCode = 409;
    throw err;
  }
}

class FeeService {
  // Fee Heads
  async getHeads() {
    return FeeHead.find().sort({ priority: 1, name: 1 });
  }

  async createHead(data) {
    return FeeHead.create(data);
  }

  async updateHead(id, data) {
    return FeeHead.findByIdAndUpdate(id, data, { new: true, runValidators: true });
  }

  async deleteHead(id) {
    return FeeHead.findByIdAndDelete(id);
  }

  // Fee Structures
  async getStructures() {
    return FeeStructure.find()
      .populate('programId')
      .populate('classId')
      .populate('feeHeads.headId')
      .sort({ createdAt: -1 });
  }

  async createStructure(data) {
    return FeeStructure.create(data);
  }

  async updateStructure(id, data) {
    return FeeStructure.findByIdAndUpdate(id, data, { new: true });
  }

  async deleteStructure(id) {
    return FeeStructure.findByIdAndDelete(id);
  }

  // Challans / Installments
  async getChallans(filters = {}) {
    const query = {};
    if (filters.studentId) query.studentId = filters.studentId;

    if (filters.sessionId && filters.sessionId !== 'all') {
      query.sessionId = filters.sessionId;
    }

    if (filters.status && filters.status !== 'all') {
      const statuses = filters.status.split(',').map(s => s.trim()).filter(Boolean);
      if (statuses.length === 1) {
        query.status = { $regex: new RegExp(`^${statuses[0]}$`, 'i') };
      } else if (statuses.length > 1) {
        query.status = { $in: statuses.map(s => new RegExp(`^${s}$`, 'i')) };
      }
    }

    if (filters.month && filters.month !== 'all') {
      const months = Array.isArray(filters.month)
        ? filters.month
        : String(filters.month).split(',').map(m => m.trim()).filter(Boolean);
      if (months.length === 1) {
        query.month = { $regex: new RegExp(`^${months[0]}$`, 'i') };
      } else if (months.length > 1) {
        query.month = { $in: months.map(m => new RegExp(`^${m}$`, 'i')) };
      }
    }

    if (filters.installmentNumber && filters.installmentNumber !== 'all') {
      query.installmentNumber = Number(filters.installmentNumber);
    }

    if (filters.year && filters.year !== 'all') {
      const yr = Number(filters.year);
      if (!isNaN(yr)) {
        const startOfYear = new Date(yr, 0, 1);
        const endOfYear = new Date(yr, 11, 31, 23, 59, 59, 999);
        query.dueDate = { $gte: startOfYear, $lte: endOfYear };
      }
    }

    const studentFilter = {};
    if (filters.programId && filters.programId !== 'all') {
      const pIds = Array.isArray(filters.programId)
        ? filters.programId
        : String(filters.programId).split(',').map(s => s.trim()).filter(Boolean);
      studentFilter.programId = pIds.length > 1 ? { $in: pIds } : pIds[0];
    }
    if (filters.classId && filters.classId !== 'all') {
      const cIds = Array.isArray(filters.classId)
        ? filters.classId
        : String(filters.classId).split(',').map(s => s.trim()).filter(Boolean);
      studentFilter.classId = cIds.length > 1 ? { $in: cIds } : cIds[0];
    }
    if (filters.sectionId && filters.sectionId !== 'all') {
      const sIds = Array.isArray(filters.sectionId)
        ? filters.sectionId
        : String(filters.sectionId).split(',').map(s => s.trim()).filter(Boolean);
      studentFilter.sectionId = sIds.length > 1 ? { $in: sIds } : sIds[0];
    }

    const studentConditions = [];
    if (Object.keys(studentFilter).length > 0) {
      studentConditions.push(studentFilter);
    }
    if (filters.studentStatus && filters.studentStatus !== 'all') {
      studentConditions.push(buildStudentStatusCondition(filters.studentStatus));
    }

    const combinedStudentQuery = studentConditions.length === 1
      ? studentConditions[0]
      : (studentConditions.length > 1 ? { $and: studentConditions } : null);

    if (combinedStudentQuery) {
      const matchingStudents = await Student.find(combinedStudentQuery).select('_id').lean();
      const filteredStudentIds = matchingStudents.map(s => s._id);

      if (filters.search && filters.search.trim()) {
        const searchRegex = buildFlexibleWhitespaceRegex(filters.search);
        const searchMatch = buildStudentSearchCondition(filters.search);
        const searchStudents = await Student.find(
          searchMatch ? { $and: [...studentConditions, searchMatch] } : { $and: studentConditions }
        ).select('_id').lean();
        const searchStudentIds = searchStudents.map(s => s._id);

        query.$and = query.$and || [];
        query.$and.push({
          $or: [
            { challanNo: searchRegex, studentId: { $in: filteredStudentIds } },
            { studentId: { $in: searchStudentIds } }
          ]
        });
      } else {
        query.studentId = { $in: filteredStudentIds };
      }
    } else if (filters.search && filters.search.trim()) {
      const searchRegex = buildFlexibleWhitespaceRegex(filters.search);
      const searchMatch = buildStudentSearchCondition(filters.search);
      const matchingStudents = searchMatch
        ? await Student.find(searchMatch).select('_id').lean()
        : [];

      const matchingStudentIds = matchingStudents.map(s => s._id);

      query.$and = query.$and || [];
      query.$and.push({
        $or: [
          { challanNo: searchRegex },
          { studentId: { $in: matchingStudentIds } }
        ]
      });
    }

    const isReportMode = filters.report === 'true' || filters.report === true || filters.summary === 'true' || filters.summary === true;
    const page = Math.max(1, parseInt(filters.page) || 1);
    const limit = Math.max(1, parseInt(filters.limit) || (isReportMode ? 50000 : 10));
    const skip = (page - 1) * limit;

    const total = await FeeChallan.countDocuments(query);

    let challanQuery = FeeChallan.find(query);
    if (isReportMode) {
      challanQuery = challanQuery.select(
        '_id paymentFlowVersion challanNo installmentNumber amount basePayable dueDate fineAmount lateFeeAmount snapshotLateFee headsAmount arrearsAmount grossAmount discountAmount discount advanceApplied advanceAmount netPayable totalAmount status paidAmount directPaidAmount settledViaArrearsAmount settledAmount month session sessionId classId studentId challanHeads selectedHeads arrearAllocations advanceAllocations paidDate paidTime paidBy paymentMode walletId walletName receivedByName remarks'
      )
      .populate({
        path: 'studentId',
        select: '_id fName lName fatherOrguardian rollNumber status passedOut programId classId sectionId',
        populate: [
          { path: 'programId', select: '_id name code duration' },
          { path: 'classId', select: '_id name' },
          { path: 'sectionId', select: '_id name' }
        ]
      })
      .populate('sessionId', '_id name')
      .populate('classId', '_id name')
      .populate('arrearAllocations.sourceChallanId', '_id netPayable totalAmount grossAmount paidAmount');
    } else {
      challanQuery = challanQuery
        .populate({
          path: 'studentId',
          populate: [
            { path: 'programId' },
            { path: 'classId' },
            { path: 'sectionId' }
          ]
        })
        .populate('sessionId')
        .populate('classId')
        .populate('walletId')
        .populate('challanHeads.headId')
        .populate('arrearAllocations.sourceChallanId')
        .populate('supersededBy')
        .populate('supersedes');
    }

    const challans = await challanQuery
      .sort({ createdAt: -1, dueDate: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const challanIds = challans.map(c => c._id);
    const challanNos = challans.map(c => c.challanNo).filter(Boolean);

    const feeSettings = await FeeSettings.findOne().lean().catch(() => null);
    const defaultLateFeeRate = Number(feeSettings?.lateFeeRatePerDay || 0);

    // Fetch receipts for these challans to resolve recorded staff/admin user (skip in report mode)
    const paymentReceipts = isReportMode ? [] : await FeePaymentReceipt.find({
      challanId: { $in: challanIds }
    }).populate('recordedBy', 'name role email').sort({ createdAt: -1 }).lean();

    const receiptMap = {};
    const receiptsByChallan = {};
    for (const r of paymentReceipts) {
      const cId = r.challanId ? r.challanId.toString() : null;
      if (cId) {
        if (!receiptMap[cId]) {
          receiptMap[cId] = r;
        }
        if (!receiptsByChallan[cId]) {
          receiptsByChallan[cId] = [];
        }
        receiptsByChallan[cId].push(r);
      }
    }

    const reverseAllocChallans = isReportMode ? [] : await FeeChallan.find({
      'arrearAllocations.sourceChallanId': { $in: challanIds }
    }).select('_id challanNo arrearAllocations').lean();

    const reverseArrearMap = {};
    for (const rc of reverseAllocChallans) {
      if (Array.isArray(rc.arrearAllocations)) {
        for (const alloc of rc.arrearAllocations) {
          if (alloc.sourceChallanId) {
            const sId = alloc.sourceChallanId.toString();
            if (!reverseArrearMap[sId]) {
              reverseArrearMap[sId] = {
                settledAmount: 0,
                challanNos: [],
                challanIds: []
              };
            }
            reverseArrearMap[sId].settledAmount += Number(alloc.amountSettled || 0);
            if (rc.challanNo && !reverseArrearMap[sId].challanNos.includes(rc.challanNo)) {
              reverseArrearMap[sId].challanNos.push(rc.challanNo);
              reverseArrearMap[sId].challanIds.push(rc._id.toString());
            }
          }
        }
      }
    }

    // Advance Payment & Credit Provenance Linking (skip in report mode)
    const relatedCreditLedgers = isReportMode ? [] : await StudentCreditLedger.find({
      $or: [
        { sourceChallanId: { $in: challanIds } },
        { sourceChallanNo: { $in: challanNos } },
        { 'allocations.targetChallanId': { $in: challanIds } },
        { 'allocations.targetChallanNo': { $in: challanNos } }
      ]
    }).lean();

    const allRefIds = new Set();
    const allRefNos = new Set();
    for (const cl of relatedCreditLedgers) {
      if (cl.sourceChallanId) allRefIds.add(cl.sourceChallanId.toString());
      if (cl.sourceChallanNo) allRefNos.add(cl.sourceChallanNo);
      for (const a of cl.allocations || []) {
        if (a.targetChallanId) allRefIds.add(a.targetChallanId.toString());
        if (a.targetChallanNo) allRefNos.add(a.targetChallanNo);
      }
    }

    const refChallans = (allRefIds.size > 0 || allRefNos.size > 0)
      ? await FeeChallan.find({
          $or: [
            ...(allRefIds.size > 0 ? [{ _id: { $in: Array.from(allRefIds) } }] : []),
            ...(allRefNos.size > 0 ? [{ challanNo: { $in: Array.from(allRefNos) } }] : [])
          ]
        }).select('_id challanNo month installmentNumber').lean()
      : [];

    const metaLookup = {};
    for (const rc of refChallans) {
      const info = {
        month: rc.month || (rc.installmentNumber ? `Inst #${rc.installmentNumber}` : ''),
        challanNo: rc.challanNo
      };
      if (rc._id) metaLookup[rc._id.toString()] = info;
      if (rc.challanNo) metaLookup[rc.challanNo] = info;
    }

    const sourceCreditMap = {};
    const targetCreditMap = {};

    for (const cl of relatedCreditLedgers) {
      const sId = cl.sourceChallanId ? cl.sourceChallanId.toString() : null;
      const sNo = cl.sourceChallanNo || (sId ? metaLookup[sId]?.challanNo : null);
      const sMonth = (sId && metaLookup[sId]?.month) || (sNo && metaLookup[sNo]?.month) || '';

      const sKeys = [sId, sNo].filter(Boolean);
      for (const k of sKeys) {
        if (!sourceCreditMap[k]) {
          sourceCreditMap[k] = {
            totalCreditCreated: 0,
            remainingCredit: 0,
            adjustedTo: []
          };
        }
        sourceCreditMap[k].totalCreditCreated += Number(cl.amount || 0);
        sourceCreditMap[k].remainingCredit += Number(cl.remainingAmount || 0);

        for (const a of cl.allocations || []) {
          const tId = a.targetChallanId ? a.targetChallanId.toString() : null;
          const tNo = a.targetChallanNo || (tId ? metaLookup[tId]?.challanNo : '');
          const tMonth = (tId && metaLookup[tId]?.month) || (tNo && metaLookup[tNo]?.month) || '';
          sourceCreditMap[k].adjustedTo.push({
            challanId: tId,
            challanNo: tNo,
            month: tMonth,
            amount: Number(a.amountApplied || 0),
            appliedAt: a.appliedAt
          });
        }
      }

      for (const a of cl.allocations || []) {
        const tId = a.targetChallanId ? a.targetChallanId.toString() : null;
        const tNo = a.targetChallanNo;
        const tKeys = [tId, tNo].filter(Boolean);
        for (const tk of tKeys) {
          if (!targetCreditMap[tk]) {
            targetCreditMap[tk] = {
              totalAdvanceApplied: 0,
              sources: []
            };
          }
          targetCreditMap[tk].totalAdvanceApplied += Number(a.amountApplied || 0);
          targetCreditMap[tk].sources.push({
            sourceChallanId: sId,
            sourceChallanNo: sNo,
            sourceMonth: sMonth,
            amountApplied: Number(a.amountApplied || 0),
            appliedAt: a.appliedAt
          });
        }
      }
    }

    const mappedChallans = challans.map(c => {
      const student = c.studentId && typeof c.studentId === 'object' ? c.studentId : null;
      const basePayable = Number(c.basePayable ?? c.amount ?? 0);
      const headsAmount = Number(c.headsAmount ?? (Array.isArray(c.challanHeads) && c.challanHeads.length > 0
        ? c.challanHeads.reduce((s, h) => s + (Number(h.amount) || 0), 0)
        : (Array.isArray(c.selectedHeads) ? c.selectedHeads.reduce((s, h) => s + (Number(h?.amount) || 0), 0) : 0)));
      let arrearsAmount = Number(
        (c.arrearsAmount != null && !isNaN(Number(c.arrearsAmount)) && Number(c.arrearsAmount) > 0)
          ? c.arrearsAmount
          : (Array.isArray(c.arrearAllocations) ? c.arrearAllocations.reduce((s, a) => s + (Number(a.amountCarriedForward || a.amountSettled || a.amount) || 0), 0) : 0)
      );
      let arrearAllocChanged = false;
      if (!isPaymentFlowV2(c) && Array.isArray(c.arrearAllocations) && c.arrearAllocations.length > 0) {
        for (const alloc of c.arrearAllocations) {
          const src = alloc.sourceChallanId;
          if (src && typeof src === 'object') {
            const srcNet = Number(src.netPayable != null ? src.netPayable : (src.totalAmount != null ? src.totalAmount : src.grossAmount || 0));
            const srcPaid = Number(src.paidAmount || 0);
            const trueCarried = Math.max(0, srcNet - srcPaid);
            if (Number(alloc.amountCarriedForward || 0) !== trueCarried) {
              alloc.amountCarriedForward = trueCarried;
              alloc.originalDueAmount = srcNet;
              arrearAllocChanged = true;
            }
          }
        }
        if (arrearAllocChanged) {
          arrearsAmount = c.arrearAllocations.reduce((s, a) => s + (Number(a.amountCarriedForward) || 0), 0);
          c.arrearsAmount = arrearsAmount;
        }
      }
      let lateFeeAmount = Number(c.lateFeeAmount ?? c.fineAmount ?? 0);
      const isSettledOrVoid = ['PAID', 'VOID', 'SUPERSEDED', 'SETTLED'].includes(c.status);
      const hasDirectPayment = Number(c.paidAmount || 0) > 0;
      const isSettledOrSuperseded = ['PAID', 'VOID', 'SUPERSEDED', 'SETTLED'].includes(c.status) || Boolean(c.supersededBy) || Boolean(c.settledByChallanId);
      const isFullyPaidByAdvance = Number(c.advanceApplied || 0) >= (Number(c.grossAmount || c.totalAmount || 0)) && (Number(c.grossAmount || c.totalAmount || 0) > 0);
      const isEligibleForAutoFine = !isPaymentFlowV2(c) && ['PENDING', 'PARTIAL', 'OVERDUE'].includes(c.status) && !isSettledOrSuperseded && !hasDirectPayment && !isFullyPaidByAdvance;
      let fineUpdated = false;
      const effectiveRate = Number(c.lateFeeRatePerDay || defaultLateFeeRate || 0);

      if (isEligibleForAutoFine && c.dueDate && effectiveRate > 0) {
        const pktFormatter = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Karachi',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit'
        });
        const todayPKTStr = pktFormatter.format(new Date());
        const now = new Date(todayPKTStr + 'T00:00:00Z');
        const duePKTStr = pktFormatter.format(new Date(c.dueDate));
        const due = new Date(duePKTStr + 'T00:00:00Z');
        if (now > due) {
          const diffDays = Math.floor((now.getTime() - due.getTime()) / (1000 * 60 * 60 * 24));
          const autoFine = diffDays * effectiveRate;
          if (autoFine > lateFeeAmount) {
            lateFeeAmount = autoFine;
            c.lateFeeAmount = autoFine;
            c.fineAmount = autoFine;
            if (c.status === 'PENDING') {
              c.status = 'OVERDUE';
            }
            fineUpdated = true;
          }
        }
      }
      const discountAmount = Number(c.discountAmount ?? c.discount ?? 0);

      const sId = c._id?.toString();
      const sNo = c.challanNo;
      const srcCredit = (sId && sourceCreditMap[sId]) || (sNo && sourceCreditMap[sNo]) || null;
      const tgtCredit = (sId && targetCreditMap[sId]) || (sNo && targetCreditMap[sNo]) || null;

      const excessCreditGenerated = Number(c.excessCreditGenerated || (srcCredit ? srcCredit.totalCreditCreated : 0));
      const creditRemaining = srcCredit ? srcCredit.remainingCredit : 0;
      const creditAdjustedTo = srcCredit ? srcCredit.adjustedTo : [];

      let advanceApplied = Number(c.advanceApplied || (tgtCredit ? tgtCredit.totalAdvanceApplied : 0));
      const advanceAllocations = (Array.isArray(c.advanceAllocations) && c.advanceAllocations.length > 0)
        ? c.advanceAllocations
        : (tgtCredit ? tgtCredit.sources : []);
      const primarySource = advanceAllocations[0];
      const advanceFromChallanNo = c.advanceFromChallanNo || primarySource?.sourceChallanNo || primarySource?.challanNo || '';
      const advanceFromMonth = c.advanceFromMonth || primarySource?.sourceMonth || primarySource?.month || '';
      const advanceFromChallanId = c.advanceFromChallanId || primarySource?.sourceChallanId || primarySource?.challanId || null;

      const calculatedGross = basePayable + headsAmount + arrearsAmount + lateFeeAmount;
      const grossAmount = (fineUpdated || isEligibleForAutoFine || arrearAllocChanged || isReportMode)
        ? calculatedGross
        : (Number(c.grossAmount) > 0 ? Number(c.grossAmount) : calculatedGross);
      const calculatedNet = Math.max(0, grossAmount - discountAmount - advanceApplied);
      const netPayable = (fineUpdated || isEligibleForAutoFine || arrearAllocChanged || isReportMode)
        ? calculatedNet
        : ((c.netPayable != null && !isNaN(Number(c.netPayable)) && Number(c.netPayable) > 0)
            ? Number(c.netPayable)
            : (Number(c.totalAmount) || calculatedNet));

      if ((fineUpdated && isEligibleForAutoFine) || arrearAllocChanged) {
        FeeChallan.updateOne(
          { _id: c._id },
          {
            $set: {
              ...(arrearAllocChanged ? { arrearAllocations: c.arrearAllocations, arrearsAmount } : {}),
              lateFeeAmount,
              fineAmount: lateFeeAmount,
              grossAmount,
              netPayable,
              totalAmount: netPayable,
              status: c.status
            }
          }
        ).exec();
        if (c.studentId) {
          const sid = c.studentId._id || c.studentId;
          Student.updateOne(
            { _id: sid, 'installments.installmentNumber': c.installmentNumber },
            {
              $set: {
                'installments.$.status': c.status,
                'installments.$.pendingAmount': Math.max(0, netPayable - Number(c.paidAmount || 0)),
                'installments.$.totalAmount': netPayable
              }
            }
          ).exec();
        }
      }

      if (!isPaymentFlowV2(c) && advanceApplied > 0 && (!c.status || c.status === 'PENDING')) {
        c.status = (netPayable === 0 ? 'PAID' : 'PARTIAL');
        FeeChallan.updateOne(
          { _id: c._id },
          { $set: { status: c.status } }
        ).exec();
        if (c.studentId) {
          const sid = c.studentId._id || c.studentId;
          Student.updateOne(
            { _id: sid, 'installments.installmentNumber': c.installmentNumber },
            { $set: { 'installments.$.status': c.status, 'installments.$.paidAmount': advanceApplied } }
          ).exec();
        }
      }

      const directPaidAmount = Number(c.paidAmount || 0);
      const revInfo = reverseArrearMap[c._id?.toString()];
      let settledViaArrearsAmount = Number(c.settledViaArrearsAmount || (revInfo ? revInfo.settledAmount : 0) || 0);
      let isSettled = c.status === 'SETTLED';

      // Multi-hop downstream reconciliation for SUPERSEDED challans
      if (!isSettled && c.status === 'SUPERSEDED' && c.supersededBy) {
        let cur = c.supersededBy;
        const visitedIds = new Set([c._id.toString()]);
        while (cur) {
          const curId = (cur._id || cur).toString();
          if (visitedIds.has(curId)) break;
          visitedIds.add(curId);
          if (['PAID', 'SETTLED'].includes(cur.status)) {
            isSettled = true;
            c.status = 'SETTLED';
            if (settledViaArrearsAmount === 0 && directPaidAmount < netPayable) {
              settledViaArrearsAmount = Math.max(0, netPayable - directPaidAmount);
            }
            if (!c.settledByChallanNo) c.settledByChallanNo = cur.settledByChallanNo || cur.challanNo;
            if (!c.settledByChallanId) c.settledByChallanId = cur.settledByChallanId || cur._id;
            FeeChallan.updateOne(
              { _id: c._id, status: 'SUPERSEDED', ...V2_FILTER },
              { $set: { status: 'SETTLED', settledViaArrearsAmount, settledByChallanNo: c.settledByChallanNo, settledByChallanId: c.settledByChallanId } }
            ).exec();
            if (c.studentId) {
              const sid = c.studentId._id || c.studentId;
              Student.updateOne(
                { _id: sid, 'installments.installmentNumber': c.installmentNumber },
                { $set: { 'installments.$.status': 'SETTLED', 'installments.$.pendingAmount': 0 } }
              ).exec();
            }
            break;
          }
          cur = cur.supersededBy;
        }
      }

      if (isSettled && settledViaArrearsAmount === 0 && directPaidAmount < netPayable) {
        settledViaArrearsAmount = Math.max(0, netPayable - directPaidAmount);
      }
      const settledByChallanNo = c.settledByChallanNo || (revInfo?.challanNos?.length ? revInfo.challanNos.join(', ') : (c.supersededBy?.challanNo || ''));
      const settledByChallanId = c.settledByChallanId || (revInfo?.challanIds?.length ? revInfo.challanIds[0] : (c.supersededBy?._id || null));
      const totalSettledAmount = isSettled ? netPayable : (directPaidAmount + settledViaArrearsAmount);
      const remainingAmount = isSettled ? 0 : Math.max(0, netPayable - totalSettledAmount);

      const isGenericPayer = (val) => !val || /^(cash|bank|bank account|advance credit|advance|credit|online|cheque|check|easypaisa|jazzcash|other|wallet|pos|system)$/i.test(String(val).trim());
      const rec = sId ? receiptMap[sId] : null;
      const recUser = rec?.recordedBy?.name || null;
      const resolvedReceivedByName = c.receivedByName || recUser || (!isGenericPayer(c.paidBy) ? c.paidBy : null);
      const resolvedPaidBy = (!isGenericPayer(c.paidBy) ? c.paidBy : (resolvedReceivedByName || 'Super Admin'));
      const resolvedPaymentMode = c.paymentMode || rec?.paymentMode || (isGenericPayer(c.paidBy) ? c.paidBy : 'Cash');

      return {
        ...c,
        receipts: sId ? (receiptsByChallan[sId] || []) : [],
        studentAdvanceBalance: Number(student?.advanceBalance || 0),
        receivedByName: resolvedReceivedByName,
        paidBy: resolvedPaidBy,
        paymentMode: resolvedPaymentMode,
        id: c._id?.toString(),
        student,
        studentId: student?._id?.toString() || c.studentId?.toString(),
        studentStatus: student?.status || c.studentStatus || null,
        studentPassedOut: Boolean(student?.passedOut ?? c.studentPassedOut),
        studentClass: student?.classId || c.classId,
        studentProgram: student?.programId,
        studentSection: student?.sectionId,
        studentName: student ? `${student.fName || ''} ${student.lName || ''}`.trim() : (c.studentName || ''),
        fatherName: student?.fatherOrguardian || student?.fatherName || c.fatherName || '',
        rollNumber: student?.rollNumber || student?.admissionNo || c.rollNumber || '',
        basePayable,
        headsAmount,
        arrearsAmount,
        lateFeeAmount,
        discountAmount,
        advanceApplied,
        advanceFromChallanNo,
        advanceFromMonth,
        advanceFromChallanId,
        advanceAllocations,
        excessCreditGenerated,
        creditRemaining,
        creditAdjustedTo,
        grossAmount,
        netPayable,
        status: c.status,
        paidAmount: directPaidAmount > 0 ? directPaidAmount : (advanceApplied > 0 ? advanceApplied : 0),
        directPaidAmount,
        settledViaArrearsAmount,
        totalSettledAmount,
        settledAmount: settledViaArrearsAmount,
        settledByChallanNo,
        settledByChallanNumber: settledByChallanNo,
        settledByChallanId,
        remainingAmount,
        totalAmount: (isSettled || c.status === 'PAID') ? Number(c.totalAmount || netPayable) : netPayable,
      };
    });

    const lastPage = Math.ceil(total / limit) || 1;

    return {
      data: mappedChallans,
      meta: {
        total,
        page,
        limit,
        lastPage,
      }
    };
  }

  async getChallanById(id) {
    if (!id) return null;
    const mongoose = require('mongoose');
    let queryId = id;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      const ch = await FeeChallan.findOne({ challanNo: id }).select('_id').lean();
      if (!ch) return null;
      queryId = ch._id;
    }
    const c = await FeeChallan.findById(queryId)
      .populate({
        path: 'studentId',
        populate: [
          { path: 'programId' },
          { path: 'classId' },
          { path: 'sectionId' }
        ]
      })
      .populate('sessionId')
      .populate('classId')
      .populate('walletId')
      .populate('challanHeads.headId')
      .populate('arrearAllocations.sourceChallanId')
      .populate('supersededBy')
      .populate('supersedes')
      .lean();
    if (!c) return null;

    const reverseAllocChallans = await FeeChallan.find({
      'arrearAllocations.sourceChallanId': c._id
    }).select('_id challanNo arrearAllocations').lean();

    let revSettled = 0;
    const revChallanNos = [];
    const revChallanIds = [];
    for (const rc of reverseAllocChallans) {
      if (Array.isArray(rc.arrearAllocations)) {
        for (const alloc of rc.arrearAllocations) {
          if (alloc.sourceChallanId?.toString() === c._id.toString()) {
            revSettled += Number(alloc.amountSettled || 0);
            if (rc.challanNo && !revChallanNos.includes(rc.challanNo)) {
              revChallanNos.push(rc.challanNo);
              revChallanIds.push(rc._id.toString());
            }
          }
        }
      }
    }

    let lateFeeAmount = Number(c.lateFeeAmount ?? c.fineAmount ?? 0);
    const feeSettings = await FeeSettings.findOne().lean().catch(() => null);
    const defaultLateFeeRate = Number(feeSettings?.lateFeeRatePerDay || 0);
    const effectiveRate = Number(c.lateFeeRatePerDay || defaultLateFeeRate || 0);
    const hasDirectPayment = Number(c.paidAmount || 0) > 0;
    const isSettledOrSuperseded = ['PAID', 'VOID', 'SUPERSEDED', 'SETTLED'].includes(c.status) || Boolean(c.supersededBy) || Boolean(c.settledByChallanId);
    const isFullyPaidByAdvance = Number(c.advanceApplied || 0) >= (Number(c.grossAmount || c.totalAmount || 0)) && (Number(c.grossAmount || c.totalAmount || 0) > 0);
    const isEligibleForAutoFine = !isPaymentFlowV2(c) && ['PENDING', 'PARTIAL', 'OVERDUE'].includes(c.status) && !isSettledOrSuperseded && !hasDirectPayment && !isFullyPaidByAdvance;
    let fineUpdated = false;

    if (isEligibleForAutoFine && c.dueDate && effectiveRate > 0) {
      const pktFormatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Karachi',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      });
      const todayPKTStr = pktFormatter.format(new Date());
      const now = new Date(todayPKTStr + 'T00:00:00Z');
      const duePKTStr = pktFormatter.format(new Date(c.dueDate));
      const due = new Date(duePKTStr + 'T00:00:00Z');
      if (now > due) {
        const diffDays = Math.floor((now.getTime() - due.getTime()) / (1000 * 60 * 60 * 24));
        const autoFine = diffDays * effectiveRate;
        if (autoFine > lateFeeAmount) {
          lateFeeAmount = autoFine;
          c.lateFeeAmount = autoFine;
          c.fineAmount = autoFine;
          if (c.status === 'PENDING') {
            c.status = 'OVERDUE';
          }
          fineUpdated = true;
        }
      }
    }

    const basePayable = Number(c.basePayable ?? c.amount ?? 0);
    const headsAmount = Number(c.headsAmount ?? (Array.isArray(c.challanHeads) && c.challanHeads.length > 0
      ? c.challanHeads.reduce((s, h) => s + (Number(h.amount) || 0), 0)
      : (Array.isArray(c.selectedHeads) ? c.selectedHeads.reduce((s, h) => s + (Number(h?.amount) || 0), 0) : 0)));
    let arrearsAmount = Number(c.arrearsAmount ?? (Array.isArray(c.arrearAllocations) ? c.arrearAllocations.reduce((s, a) => s + (Number(a.amountCarriedForward) || 0), 0) : 0));
    let arrearAllocChanged = false;
    if (!isPaymentFlowV2(c) && Array.isArray(c.arrearAllocations) && c.arrearAllocations.length > 0) {
      for (const alloc of c.arrearAllocations) {
        const src = alloc.sourceChallanId;
        if (src && typeof src === 'object') {
          const srcNet = Number(src.netPayable != null ? src.netPayable : (src.totalAmount != null ? src.totalAmount : src.grossAmount || 0));
          const srcPaid = Number(src.paidAmount || 0);
          const trueCarried = Math.max(0, srcNet - srcPaid);
          if (Number(alloc.amountCarriedForward || 0) !== trueCarried) {
            alloc.amountCarriedForward = trueCarried;
            alloc.originalDueAmount = srcNet;
            arrearAllocChanged = true;
          }
        }
      }
      if (arrearAllocChanged) {
        arrearsAmount = c.arrearAllocations.reduce((s, a) => s + (Number(a.amountCarriedForward) || 0), 0);
        c.arrearsAmount = arrearsAmount;
      }
    }
    const discountAmount = Number(c.discountAmount ?? c.discount ?? 0);
    const advanceApplied = Number(c.advanceApplied || 0);

    const calculatedGross = basePayable + headsAmount + arrearsAmount + lateFeeAmount;
    const grossAmount = (fineUpdated || isEligibleForAutoFine || arrearAllocChanged)
      ? calculatedGross
      : Number(c.grossAmount || calculatedGross);
    const calculatedNet = Math.max(0, grossAmount - discountAmount - advanceApplied);
    const netPayable = (fineUpdated || isEligibleForAutoFine || arrearAllocChanged)
      ? calculatedNet
      : ((c.netPayable != null && !isNaN(Number(c.netPayable)) && Number(c.netPayable) > 0)
          ? Number(c.netPayable)
          : (Number(c.totalAmount) || calculatedNet));

    if ((fineUpdated && isEligibleForAutoFine) || arrearAllocChanged) {
      FeeChallan.updateOne(
        { _id: c._id },
        {
          $set: {
            ...(arrearAllocChanged ? { arrearAllocations: c.arrearAllocations, arrearsAmount } : {}),
            lateFeeAmount,
            fineAmount: lateFeeAmount,
            grossAmount,
            netPayable,
            totalAmount: netPayable,
            status: c.status
          }
        }
      ).exec();
      if (c.studentId) {
        const sid = c.studentId._id || c.studentId;
        Student.updateOne(
          { _id: sid, 'installments.installmentNumber': c.installmentNumber },
          {
            $set: {
              'installments.$.status': c.status,
              'installments.$.pendingAmount': Math.max(0, netPayable - Number(c.paidAmount || 0)),
              'installments.$.totalAmount': netPayable
            }
          }
        ).exec();
      }
    }

    const directPaidAmount = Number(c.paidAmount || 0);
    const isSettled = c.status === 'SETTLED';
    let settledViaArrearsAmount = Number(c.settledViaArrearsAmount || revSettled || 0);
    if (isSettled && settledViaArrearsAmount === 0 && directPaidAmount < netPayable) {
      settledViaArrearsAmount = Math.max(0, netPayable - directPaidAmount);
    }
    const settledByChallanNo = c.settledByChallanNo || (revChallanNos.length ? revChallanNos.join(', ') : (c.supersededBy?.challanNo || ''));
    const settledByChallanId = c.settledByChallanId || (revChallanIds.length ? revChallanIds[0] : (c.supersededBy?._id || null));
    const totalSettledAmount = isSettled ? netPayable : (directPaidAmount + settledViaArrearsAmount);

    const student = (c.studentId && typeof c.studentId === 'object') ? c.studentId : null;

    const rec = await FeePaymentReceipt.findOne({ challanId: c._id })
      .populate('recordedBy', 'name role email')
      .sort({ createdAt: -1 })
      .lean();
    const isGenericPayer = (val) => !val || /^(cash|bank|bank account|advance credit|advance|credit|online|cheque|check|easypaisa|jazzcash|other|wallet|pos|system)$/i.test(String(val).trim());
    const recUser = rec?.recordedBy?.name || null;
    const resolvedReceivedByName = c.receivedByName || recUser || (!isGenericPayer(c.paidBy) ? c.paidBy : null);
    const resolvedPaidBy = (!isGenericPayer(c.paidBy) ? c.paidBy : (resolvedReceivedByName || 'Super Admin'));
    const resolvedPaymentMode = c.paymentMode || rec?.paymentMode || (isGenericPayer(c.paidBy) ? c.paidBy : 'Cash');

    return {
      ...c,
      receivedByName: resolvedReceivedByName,
      paidBy: resolvedPaidBy,
      paymentMode: resolvedPaymentMode,
      id: c._id?.toString(),
      student,
      studentId: student?._id?.toString() || c.studentId?.toString(),
      studentClass: student?.classId || c.classId,
      studentProgram: student?.programId,
      studentSection: student?.sectionId,
      studentName: student ? `${student.fName || ''} ${student.lName || ''}`.trim() : (c.studentName || ''),
      fatherName: student?.fatherOrguardian || student?.fatherName || c.fatherName || '',
      rollNumber: student?.rollNumber || student?.admissionNo || c.rollNumber || '',
      directPaidAmount,
      settledViaArrearsAmount,
      totalSettledAmount,
      settledAmount: settledViaArrearsAmount,
      settledByChallanNo,
      settledByChallanNumber: settledByChallanNo,
      settledByChallanId,
      grossAmount,
      netPayable,
      lateFeeAmount,
      totalAmount: (isSettled || c.status === 'PAID') ? Number(c.totalAmount || netPayable) : netPayable,
      remainingAmount: isSettled ? 0 : Math.max(0, netPayable - totalSettledAmount)
    };
  }

  async generate8DigitChallanNo() {
    let challanNo;
    let exists = true;
    let attempts = 0;
    while (exists && attempts < 30) {
      attempts++;
      // 8-digit numeric string (10000000 to 99999999), e.g. 85404742
      challanNo = Math.floor(10000000 + Math.random() * 90000000).toString();
      const [feeMatch, extraMatch] = await Promise.all([
        FeeChallan.findOne({ challanNo }).select('_id').lean(),
        ExtraChallan.findOne({ challanNo }).select('_id').lean()
      ]);
      exists = !!(feeMatch || extraMatch);
    }
    if (exists) {
      const ts = Date.now().toString().slice(-6);
      const rnd = Math.floor(10 + Math.random() * 90).toString();
      challanNo = `${ts}${rnd}`;
    }
    return challanNo;
  }

  async createChallan(data) {
    let targetStudent = null;
    if (data.studentId) {
      targetStudent = await Student.findById(data.studentId).lean();
      if (targetStudent && !isStudentActive(targetStudent)) {
        const err = new Error(`Cannot create challan for inactive student (${targetStudent.status || 'INACTIVE'})`);
        err.status = 400;
        throw err;
      }
    }

    if (!data.challanNo) {
      data.challanNo = await this.generate8DigitChallanNo();
    }

    // Block generation if a prior installment in the student's plan has no associated challan
    if (data.studentId && (data.installmentNumber || data.month)) {
      const student = targetStudent || await Student.findById(data.studentId).lean();
      if (student && Array.isArray(student.installments) && student.installments.length > 0) {
        const sortedPlan = [...student.installments].sort((a, b) => {
          const numA = Number(a.installmentNumber || 0);
          const numB = Number(b.installmentNumber || 0);
          if (numA && numB) return numA - numB;
          return new Date(a.dueDate || 0) - new Date(b.dueDate || 0);
        });

        const mMonth = (data.month || '').trim().toLowerCase();
        const instNum = Number(data.installmentNumber || 0);
        const matchingIndex = sortedPlan.findIndex(i =>
          (data.installmentId && i._id && String(i._id) === String(data.installmentId)) ||
          (instNum && i.installmentNumber && Number(i.installmentNumber) === instNum) ||
          (mMonth && i.month && (i.month || '').trim().toLowerCase() === mMonth)
        );

        if (matchingIndex > 0) {
          const priorPlanInsts = sortedPlan.slice(0, matchingIndex);
          const allStudentChallans = await FeeChallan.find({
            studentId: student._id,
            status: { $ne: 'VOID' }
          }).lean();

          const missingPriorInsts = priorPlanInsts.filter(pInst => {
            const hasChallan = Boolean(
              pInst.challanGenerated ||
              allStudentChallans.some(c =>
                (c.installmentNumber && pInst.installmentNumber && Number(c.installmentNumber) === Number(pInst.installmentNumber)) ||
                (c.installmentId && pInst._id && String(c.installmentId) === String(pInst._id)) ||
                (c.month && pInst.month && (c.month || '').trim().toLowerCase() === (pInst.month || '').trim().toLowerCase())
              )
            );
            return !hasChallan;
          });

          if (missingPriorInsts.length > 0) {
            const missingName = missingPriorInsts[0].month || (missingPriorInsts[0].installmentNumber ? `Inst #${missingPriorInsts[0].installmentNumber}` : 'earlier installment');
            throw new Error(`Previous installment (${missingName}) challan not generated yet. Please generate ${missingName} challan first.`);
          }
        }
      }
    }
    if (data.studentId && data.month && data.absenteeCount === undefined) {
      try {
        const { prevMonthStr, prevMonthName } = getPreviousMonthInfo(data.month);
        const settings = await this.getSettings().catch(() => null);
        const absenteeRate = Number(settings?.absenteeFinePerDay || 300);
        const studentObjId = mongoose.Types.ObjectId.isValid(data.studentId)
          ? new mongoose.Types.ObjectId(String(data.studentId))
          : data.studentId;
        const distinctDates = await Attendance.distinct('date', {
          studentId: studentObjId,
          status: { $regex: /^absent$/i },
          date: { $regex: `^${prevMonthStr}` }
        });
        const count = distinctDates.length;
        if (count > 0) {
          const fine = count * absenteeRate;
          data.absenteeCount = count;
          data.absenteeFineAmount = fine;
          data.absenteeMonth = prevMonthName;
          data.absenteeRate = absenteeRate;

          data.challanHeads = data.challanHeads || [];
          data.challanHeads.push({
            name: `Absentee Fine (${count} ${count === 1 ? 'day' : 'days'} absent in ${prevMonthName})`,
            category: 'custom',
            amount: fine,
            isCustom: true,
            appliedAt: new Date()
          });
          data.headsAmount = (Number(data.headsAmount) || 0) + fine;
        }
      } catch (err) {
        console.error('Error auto-calculating absentee fine in createChallan:', err);
      }
    }

    // Ensure grossAmount and netPayable are properly computed
    const basePay = Number(data.basePayable ?? data.amount ?? 0);
    data.amount = data.amount ?? basePay;
    data.basePayable = data.basePayable ?? basePay;

    if (data.studentId && data.isScholarship100 === undefined) {
      const studentObj = await Student.findById(data.studentId).select('isScholarship100 scholarshipAuthority').lean().catch(() => null);
      if (studentObj?.isScholarship100) {
        data.isScholarship100 = true;
        if (data.discountAmount === undefined && data.discount === undefined) {
          data.discount = basePay;
          data.discountAmount = basePay;
        }
      }
    }

    const arrears = Number(data.arrearsAmount || 0);
    const heads = Number(data.headsAmount || 0);
    data.grossAmount = basePay + arrears + heads;

    // Payment flow v2: advance credit is applied as a v2 payment after creation (initializeChallanV2), in the
    // same transaction as the challan. A manually entered advanceApplied is not taken from here.
    await feePayment.assertTransactionsSupported();
    data.advanceApplied = 0;
    const discountAmount = Number(data.discountAmount || data.discount || 0);
    data.netPayable = Math.max(0, data.grossAmount - discountAmount);
    data.totalAmount = data.netPayable;

    if (data.netPayable === 0 && data.isScholarship100) {
      data.status = 'PAID';
      data.paidDate = new Date();
      data.paidBy = '100% Scholarship';
      data.paymentMode = 'Scholarship';
      data.remarks = data.remarks || '100% Scholarship';
    } else {
      data.status = 'PENDING';
      delete data.paidDate;
    }

    let createdChallan;
    await mongoose.connection.transaction(async (session) => {
      const [created] = await FeeChallan.create([data], { session });
      if (created.studentId) {
        await feePayment.initializeChallanV2(created._id, { session });
        createdChallan = await FeeChallan.findById(created._id).session(session);
      } else {
        createdChallan = created;
      }
    });

    if (createdChallan.studentId) {
      await this.syncStudentAdvanceBalance(createdChallan.studentId);
    }

    return createdChallan;
  }

  async updateChallan(id, data) {
    let challan = await FeeChallan.findById(id);
    if (!challan) {
      challan = await ExtraChallan.findById(id);
      if (!challan) throw new Error('Challan not found');
      if (Array.isArray(data.heads)) {
        data.heads = data.heads.map(h => {
          const candidateHeadId = (h.headId && mongoose.Types.ObjectId.isValid(h.headId))
            ? h.headId
            : (h.id && h.id !== -1 && h.id !== '-1' && mongoose.Types.ObjectId.isValid(h.id) ? h.id : null);
          return {
            headId: candidateHeadId ? new mongoose.Types.ObjectId(candidateHeadId) : undefined,
            name: h.name || h.headName || 'Fee Head',
            headName: h.headName || h.name || 'Fee Head',
            amount: Math.max(0, Number(h.amount) || 0)
          };
        });
        if (data.amount === undefined) {
          data.amount = data.heads.reduce((sum, h) => sum + (Number(h.amount) || 0), 0);
        }
      }
      return ExtraChallan.findByIdAndUpdate(id, data, { new: true });
    }

    {
      const err = new Error(`Challan ${challan.challanNo} is edited through the new challan editor (PATCH /api/fee/v2/challans/:id).`);
      err.statusCode = 409;
      throw err;
    }
    const isLocked = ['PAID', 'SETTLED', 'VOID', 'SUPERSEDED'].includes((challan.status || '').toUpperCase()) ||
      (Number(challan.netPayable || 0) === 0 && Number(challan.advanceApplied || 0) > 0) ||
      (Number(challan.paidAmount || 0) >= Number(challan.netPayable || challan.totalAmount || 0) && Number(challan.totalAmount || challan.netPayable || 0) > 0);
    if (isLocked) {
      throw new Error('Challan is locked (PAID, SETTLED, or fully satisfied) and cannot be updated');
    }

    // Base tuition amount cannot be updated in edit challan
    if (challan.basePayable != null) {
      challan.amount = challan.basePayable;
    } else if (data.amount !== undefined) {
      const amt = Math.max(0, Math.round(Number(data.amount) || 0));
      challan.basePayable = amt;
      challan.amount = amt;
    }

    const hasDirectPayment = Number(challan.paidAmount || 0) > 0;
    const isScholarshipChallan = Boolean(
      challan.isScholarship100 ||
      challan.paidBy === '100% Scholarship'
    );

    if (data.discount !== undefined || data.discountAmount !== undefined) {
      const disc = Math.max(0, Math.round(Number(data.discount !== undefined ? data.discount : data.discountAmount) || 0));
      const currentDisc = Math.round(Number(challan.discountAmount ?? challan.discount ?? 0));
      if (isScholarshipChallan && disc !== currentDisc) {
        throw new Error('Discount originating from 100% scholarship is locked and cannot be modified');
      }
      if (hasDirectPayment && disc !== currentDisc) {
        throw new Error('Cannot add or modify discount on a challan that has already received direct payment');
      }
      challan.discount = disc;
      challan.discountAmount = disc;
    }

    if (data.remarks !== undefined) {
      challan.remarks = data.remarks;
    }

    if (data.dueDate) {
      challan.dueDate = new Date(data.dueDate);
      const feeSettings = await FeeSettings.findOne().lean().catch(() => null);
      const defaultLateFeeRate = Number(feeSettings?.lateFeeRatePerDay || 0);
      const effectiveRate = Number(challan.lateFeeRatePerDay || defaultLateFeeRate || 0);

      if (!hasDirectPayment && effectiveRate > 0) {
        const pktFormatter = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Karachi',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit'
        });
        const todayPKTStr = pktFormatter.format(new Date());
        const now = new Date(todayPKTStr + 'T00:00:00Z');
        const duePKTStr = pktFormatter.format(new Date(challan.dueDate));
        const due = new Date(duePKTStr + 'T00:00:00Z');

        if (now > due) {
          const diffDays = Math.floor((now.getTime() - due.getTime()) / (1000 * 60 * 60 * 24));
          const autoFine = diffDays * effectiveRate;
          challan.lateFeeAmount = autoFine;
          challan.fineAmount = autoFine;
          if (challan.status === 'PENDING') {
            challan.status = 'OVERDUE';
          }
        } else {
          challan.lateFeeAmount = 0;
          challan.fineAmount = 0;
          if (challan.status === 'OVERDUE') {
            challan.status = 'PENDING';
          }
        }
      }
    } else if (data.fineAmount !== undefined) {
      challan.lateFeeAmount = Math.max(0, Number(data.fineAmount) || 0);
      challan.fineAmount = challan.lateFeeAmount;
    }

    // Process fee heads (catalog heads + custom 'Other' head)
    if (Array.isArray(data.challanHeads) || Array.isArray(data.selectedHeads)) {
      const rawHeads = data.challanHeads || data.selectedHeads || [];
      const processedHeads = rawHeads.map(h => {
        const isCustom = h.isCustom === true || h.id === -1 || h.id === '-1' || h.name === 'Fine' || h.name === 'Other';
        const candidateHeadId = (h.headId && mongoose.Types.ObjectId.isValid(h.headId))
          ? h.headId
          : (h.id && h.id !== -1 && h.id !== '-1' && mongoose.Types.ObjectId.isValid(h.id) ? h.id : null);
        return {
          headId: candidateHeadId ? new mongoose.Types.ObjectId(candidateHeadId) : null,
          name: h.name || 'Fee Head',
          category: h.category || (h.type === 'tuition' ? 'monthly' : 'custom'),
          amount: Math.max(0, Number(h.amount) || 0),
          isCustom,
          appliedAt: h.appliedAt || new Date(),
        };
      });

      challan.challanHeads = processedHeads;
      challan.selectedHeads = rawHeads;
      challan.headsAmount = processedHeads.reduce((sum, h) => sum + (Number(h.amount) || 0), 0);
    }

    // Recompute financials
    const base = Number(challan.basePayable ?? challan.amount ?? 0);
    const heads = Number(challan.headsAmount || 0);
    const arrears = Number(challan.arrearsAmount || 0);
    const late = Number(challan.lateFeeAmount ?? challan.fineAmount ?? 0);
    const disc = Number(challan.discountAmount ?? challan.discount ?? 0);
    const adv = Number(challan.advanceApplied || 0);

    challan.grossAmount = base + heads + arrears + late;
    challan.netPayable = Math.max(0, challan.grossAmount - disc - adv);
    challan.totalAmount = challan.netPayable;
    challan.amount = base;

    if (Number(challan.paidAmount || 0) > 0 && challan.netPayable < Number(challan.paidAmount || 0)) {
      throw new Error(`Total payable amount (PKR ${challan.netPayable}) cannot be less than already paid amount (PKR ${challan.paidAmount})`);
    }

    // Adjust status if needed
    const totalEffectivePaid = Number(challan.paidAmount || 0) + adv;
    if (totalEffectivePaid >= (challan.grossAmount - disc) && (challan.grossAmount - disc) > 0) {
      challan.status = 'PAID';
    } else if (totalEffectivePaid > 0 && !['SUPERSEDED', 'SETTLED', 'VOID'].includes(challan.status)) {
      challan.status = 'PARTIAL';
    }

    await challan.save();

    // Sync student installment if exists
    if (challan.studentId && challan.installmentNumber) {
      const sid = challan.studentId._id || challan.studentId;
      await Student.updateOne(
        { _id: sid, 'installments.installmentNumber': challan.installmentNumber },
        {
          $set: {
            'installments.$.dueDate': challan.dueDate,
            'installments.$.basePayable': challan.basePayable,
            'installments.$.pendingAmount': Math.max(0, challan.netPayable - Number(challan.paidAmount || 0)),
            'installments.$.totalAmount': challan.netPayable
          }
        }
      ).exec();
    }

    // Cascade any changes to leading challans (arrears carried forward)
    await this.cascadeArrearUpdatesToLeadingChallans(challan);

    return challan;
  }

  async cascadeArrearUpdatesToLeadingChallans(updatedChallan) {
    let current = updatedChallan;
    const visited = new Set([current._id.toString()]);

    while (current) {
      const newCarriedAmount = Math.max(0, Number(current.netPayable || 0) - Number(current.paidAmount || 0));

      const leadingChallans = await FeeChallan.find({
        $or: [
          { 'arrearAllocations.sourceChallanId': current._id },
          { supersedes: current._id },
          ...(current.supersededBy ? [{ _id: current.supersededBy }] : [])
        ]
      });

      if (!leadingChallans || leadingChallans.length === 0) {
        break;
      }

      let nextLeader = null;

      for (const leader of leadingChallans) {
        if (visited.has(leader._id.toString())) continue;
        if (isPaymentFlowV2(leader)) continue;
        visited.add(leader._id.toString());

        let matchedAlloc = false;
        if (Array.isArray(leader.arrearAllocations)) {
          for (const alloc of leader.arrearAllocations) {
            const allocSrcId = alloc.sourceChallanId?.toString();
            const currId = current._id?.toString();
            if (
              (allocSrcId && allocSrcId === currId) ||
              (current.challanNo && alloc.sourceChallanNo === current.challanNo) ||
              (current.installmentNumber && alloc.sourceInstallmentNumber === current.installmentNumber)
            ) {
              alloc.amountCarriedForward = newCarriedAmount;
              alloc.originalDueAmount = Number(current.netPayable || 0);
              if (!alloc.sourceChallanId && current._id) {
                alloc.sourceChallanId = current._id;
              }
              if (!alloc.sourceChallanNo && current.challanNo) {
                alloc.sourceChallanNo = current.challanNo;
              }
              matchedAlloc = true;
            }
          }
        }

        if (!matchedAlloc) {
          if (!Array.isArray(leader.arrearAllocations)) leader.arrearAllocations = [];
          leader.arrearAllocations.push({
            sourceChallanId: current._id,
            sourceChallanNo: current.challanNo,
            sourceInstallmentNumber: current.installmentNumber,
            sourceMonth: current.month,
            originalDueAmount: Number(current.netPayable || 0),
            amountCarriedForward: newCarriedAmount,
            amountSettled: 0
          });
        }

        if (Array.isArray(leader.supersedes)) {
          if (!leader.supersedes.some(sid => sid?.toString() === current._id.toString())) {
            leader.supersedes.push(current._id);
          }
        } else {
          leader.supersedes = [current._id];
        }

        leader.arrearsAmount = leader.arrearAllocations.reduce((sum, a) => sum + (Number(a.amountCarriedForward) || 0), 0);
        const lBase = Number(leader.basePayable ?? leader.amount ?? 0);
        const lHeads = Number(leader.headsAmount || 0);
        const lArrears = Number(leader.arrearsAmount || 0);
        const lLate = Number(leader.lateFeeAmount ?? leader.fineAmount ?? 0);
        const lDisc = Number(leader.discountAmount ?? leader.discount ?? 0);
        const lAdv = Number(leader.advanceApplied || 0);

        leader.grossAmount = lBase + lHeads + lArrears + lLate;
        leader.netPayable = Math.max(0, leader.grossAmount - lDisc - lAdv);
        leader.totalAmount = leader.netPayable;

        await leader.save();

        if (leader.studentId && leader.installmentNumber) {
          const sid = leader.studentId._id || leader.studentId;
          await Student.updateOne(
            { _id: sid, 'installments.installmentNumber': leader.installmentNumber },
            {
              $set: {
                'installments.$.pendingAmount': Math.max(0, leader.netPayable - Number(leader.paidAmount || 0)),
                'installments.$.totalAmount': leader.netPayable
              }
            }
          ).exec();
        }

        nextLeader = leader;
      }

      current = nextLeader;
    }
  }

  async runLateFeeCronJob() {
    try {
      const [feeSettings, activeStudentIds] = await Promise.all([
        FeeSettings.findOne().lean().catch(() => null),
        getActiveStudentIds(Student).catch(() => []),
      ]);
      const defaultLateFeeRate = Number(feeSettings?.lateFeeRatePerDay || 0);
      const activeStudentSet = new Set((activeStudentIds || []).map(id => String(id)));

      const pktFormatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Karachi',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      });
      const todayPKTStr = pktFormatter.format(new Date());
      const nowPKT = new Date(todayPKTStr + 'T00:00:00Z');

      const eligibleChallans = await FeeChallan.find({
        status: { $nin: ['PAID', 'SETTLED', 'VOID', 'SUPERSEDED'] },
        ...V2_FILTER,
        supersededBy: { $in: [null, undefined] },
        settledByChallanId: { $in: [null, undefined] },
        paidDate: { $in: [null, undefined] },
        dueDate: { $exists: true, $ne: null }
      });

      let updatedCount = 0;
      for (const c of eligibleChallans) {
        const studentIdStr = String(c.studentId?._id || c.studentId || '');
        if (!studentIdStr || !activeStudentSet.has(studentIdStr)) continue;
        const statusUpper = (c.status || '').toUpperCase();
        if (['PAID', 'SETTLED', 'VOID', 'SUPERSEDED'].includes(statusUpper)) continue;
        if (c.supersededBy || c.settledByChallanId) continue;
        if (c.paidDate) continue;
        if (Number(c.paidAmount || 0) > 0) continue;
        const targetDue = Number(c.netPayable ?? c.totalAmount ?? 0);
        if (targetDue <= 0) continue;
        const paidSoFar = Number(c.paidAmount || 0) + Number(c.advanceApplied || 0);
        if (paidSoFar >= targetDue && targetDue > 0) continue;

        const effectiveRate = Number(c.lateFeeRatePerDay || defaultLateFeeRate || 0);
        if (effectiveRate <= 0 || !c.dueDate) continue;

        const duePKTStr = pktFormatter.format(new Date(c.dueDate));
        const duePKT = new Date(duePKTStr + 'T00:00:00Z');

        let autoFine = 0;
        if (nowPKT > duePKT) {
          const diffDays = Math.floor((nowPKT.getTime() - duePKT.getTime()) / (1000 * 60 * 60 * 24));
          autoFine = diffDays * effectiveRate;
        }

        const currentFine = Number(c.lateFeeAmount ?? c.fineAmount ?? 0);
        if (autoFine !== currentFine) {
          c.lateFeeAmount = autoFine;
          c.fineAmount = autoFine;
          if (c.status === 'PENDING' && autoFine > 0) {
            c.status = 'OVERDUE';
          } else if (c.status === 'OVERDUE' && autoFine === 0) {
            c.status = 'PENDING';
          }

          const base = Number(c.basePayable ?? c.amount ?? 0);
          const heads = Number(c.headsAmount || 0);
          const arrears = Number(c.arrearsAmount || 0);
          const disc = Number(c.discountAmount ?? c.discount ?? 0);
          const adv = Number(c.advanceApplied || 0);

          c.grossAmount = base + heads + arrears + autoFine;
          c.netPayable = Math.max(0, c.grossAmount - disc - adv);
          c.totalAmount = c.netPayable;

          await c.save();

          if (c.studentId && c.installmentNumber) {
            const sid = c.studentId._id || c.studentId;
            await Student.updateOne(
              { _id: sid, 'installments.installmentNumber': c.installmentNumber },
              {
                $set: {
                  'installments.$.status': c.status,
                  'installments.$.pendingAmount': Math.max(0, c.netPayable - Number(c.paidAmount || 0)),
                  'installments.$.totalAmount': c.netPayable
                }
              }
            ).exec();
          }

          await this.cascadeArrearUpdatesToLeadingChallans(c);
          updatedCount++;
        }
      }
      if (updatedCount > 0) {
        console.log(`[FeeCron] Automatically updated late fee for ${updatedCount} installment challans.`);
      }

      // Payment flow v2 challans: late fee kept current until the first real payment freezes it
      const v2Open = await FeeChallan.find({
        paymentFlowVersion: 2,
        status: { $in: ['PENDING', 'OVERDUE', 'PARTIAL'] },
        paidAmount: { $in: [0, null] },
        dueDate: { $ne: null }
      }).select('_id studentId').lean();
      let v2Updated = 0;
      for (const c of v2Open) {
        if (!activeStudentSet.has(String(c.studentId))) continue;
        try {
          if ((await feePayment.refreshLateFeeV2(c._id)) !== null) v2Updated++;
        } catch (v2Err) {
          console.error(`[FeeCron] Late fee refresh failed for v2 challan ${c._id}:`, v2Err.message);
        }
      }
      if (v2Updated > 0) {
        console.log(`[FeeCron] Updated late fee for ${v2Updated} payment-flow-v2 challans.`);
      }

      // Auto late fee update for ExtraChallan
      try {
        const extraLateFeeRate = Number(feeSettings?.extraChallanLateFee || feeSettings?.lateFeeRatePerDay || 0);
        if (extraLateFeeRate > 0) {
          const eligibleExtraChallans = await ExtraChallan.find({
            status: { $in: ['PENDING', 'OVERDUE'] },
            paidDate: null,
            dueDate: { $exists: true, $ne: null }
          });
          let extraUpdated = 0;
          for (const ec of eligibleExtraChallans) {
            const extraStudentIdStr = String(ec.studentId?._id || ec.studentId || '');
            if (!extraStudentIdStr || !activeStudentSet.has(extraStudentIdStr)) continue;
            const st = (ec.status || '').toUpperCase();
            if (['PAID', 'VOID', 'SETTLED', 'SUPERSEDED'].includes(st)) continue;
            if (ec.paidDate || Number(ec.paidAmount || 0) > 0) continue;
            const duePKTStr = pktFormatter.format(new Date(ec.dueDate));
            const duePKT = new Date(duePKTStr + 'T00:00:00Z');
            let autoFine = 0;
            if (nowPKT > duePKT) {
              const diffDays = Math.floor((nowPKT.getTime() - duePKT.getTime()) / (1000 * 60 * 60 * 24));
              autoFine = diffDays * extraLateFeeRate;
            }
            if (autoFine !== Number(ec.lateFeeFine || 0)) {
              ec.lateFeeFine = autoFine;
              if (ec.status === 'PENDING' && autoFine > 0) ec.status = 'OVERDUE';
              else if (ec.status === 'OVERDUE' && autoFine === 0) ec.status = 'PENDING';
              ec.totalAmount = Math.max(0, Number(ec.amount || 0) + Number(ec.arrearsAmount || 0) + autoFine - Number(ec.discount || 0));
              await ec.save();
              await ExtraChallanLine.updateOne({ challanId: ec._id, lineKey: 'LATE_FEE', paid: 0 }, { $set: { billed: autoFine, pending: autoFine, status: autoFine > 0 ? 'PENDING' : 'PAID' } });
              extraUpdated++;
            }
          }
          if (extraUpdated > 0) {
            console.log(`[FeeCron] Automatically updated late fee for ${extraUpdated} extra challans.`);
          }
        }
      } catch (extraErr) {
        console.error('[FeeCron] Error updating late fee for ExtraChallans:', extraErr);
      }

      // Auto late fee update for HostelChallan
      try {
        const instituteSettings = await InstituteSettings.findOne().lean().catch(() => null);
        const hostelLateFeeRate = Number(instituteSettings?.hostelLateFee || feeSettings?.lateFeeRatePerDay || 0);
        if (hostelLateFeeRate > 0) {
          const eligibleHostelChallans = await HostelChallan.find({
            status: { $in: ['PENDING', 'OVERDUE'] },
            paidDate: null,
            dueDate: { $exists: true, $ne: null }
          });
          let hostelUpdated = 0;
          for (const hc of eligibleHostelChallans) {
            const hostelStudentIdStr = hc.studentId ? String(hc.studentId._id || hc.studentId) : '';
            if (hostelStudentIdStr && !activeStudentSet.has(hostelStudentIdStr)) continue;
            const st = (hc.status || '').toUpperCase();
            if (['PAID', 'VOID', 'SETTLED', 'SUPERSEDED'].includes(st)) continue;
            if (hc.supersededBy || hc.settledByChallanId) continue;
            if (hc.paidDate || Number(hc.paidAmount || 0) > 0) continue;
            const duePKTStr = pktFormatter.format(new Date(hc.dueDate));
            const duePKT = new Date(duePKTStr + 'T00:00:00Z');
            let autoFine = 0;
            if (nowPKT > duePKT) {
              const diffDays = Math.floor((nowPKT.getTime() - duePKT.getTime()) / (1000 * 60 * 60 * 24));
              autoFine = diffDays * hostelLateFeeRate;
            }
            if (autoFine !== Number(hc.lateFeeFine || 0)) {
              hc.lateFeeFine = autoFine;
              if (hc.status === 'PENDING' && autoFine > 0) hc.status = 'OVERDUE';
              else if (hc.status === 'OVERDUE' && autoFine === 0) hc.status = 'PENDING';
              const base = Number(hc.hostelFee || 0);
              const heads = Array.isArray(hc.heads) ? hc.heads.reduce((sum, h) => sum + (Number(h.amount) || 0), 0) : 0;
              const arrears = Number(hc.arrearsAmount || 0);
              const disc = Number(hc.discount || 0);
              const fine = Number(hc.fineAmount || 0);
              const advance = Number(hc.advanceApplied || 0);
              hc.totalAmount = Math.max(0, base + heads + arrears + fine + autoFine - disc - advance);
              hc.amount = hc.totalAmount;
              await hc.save();
              // Item-level flow: keep the (still unpaid) late fee item in step
              await HostelChallanLine.updateOne(
                { challanId: hc._id, lineKey: 'LATE_FEE', paid: 0 },
                { $set: { billed: autoFine, pending: autoFine, status: autoFine > 0 ? 'PENDING' : 'PAID' } }
              );
              hostelUpdated++;
            }
          }
          if (hostelUpdated > 0) {
            console.log(`[FeeCron] Automatically updated late fee for ${hostelUpdated} hostel challans.`);
          }
        }
      } catch (hostelErr) {
        console.error('[FeeCron] Error updating late fee for HostelChallans:', hostelErr);
      }
    } catch (err) {
      console.error('[FeeCron] Error in runLateFeeCronJob:', err);
    }
  }

  async deleteChallan(id, userId) {
    const challan = await FeeChallan.findById(id);
    if (!challan) {
      return this.deleteExtraChallan(id, userId);
    }
    if (isPaymentFlowV2(challan)) {
      const { FeePayment, FeeChallanLine } = require('../models');
      const paid = await FeePayment.exists({ status: 'POSTED', $or: [{ challanId: challan._id }, { 'allocations.challanId': challan._id }] });
      if (paid) {
        const err = new Error(`Challan ${challan.challanNo} has payments. Reverse them first (Reverse Payments), then delete.`);
        err.statusCode = 409;
        throw err;
      }
      await FeeChallanLine.deleteMany({ challanId: challan._id });
    }

    // 0. Reverse any wallet deductions / deposits associated with this challan
    try {
      const user = userId ? await User.findById(userId).select('name role') : null;
      const userName = user ? `${user.name} (${user.role})` : 'System';
      const challanNo = challan.challanNo || challan.challanNumber || '';
      const studentName = challan.studentName || '';
      const rollNumber = challan.rollNumber || '';

      const feeTxs = await WalletTransaction.find({
        challanId: challan._id,
        amount: { $gt: 0 },
      });

      if (feeTxs.length > 0) {
        for (const tx of feeTxs) {
          const targetWalletId = tx.destinationWallet || challan.walletId;
          if (targetWalletId) {
            const wallet = await Wallet.findById(targetWalletId);
            if (wallet) {
              const txAmt = Number(tx.amount || 0);
              wallet.currentBalance = (Number(wallet.currentBalance) || 0) - txAmt;
              await wallet.save();

              await WalletTransaction.create({
                transactionType: 'FEE',
                category: 'FEE',
                destinationWallet: wallet._id,
                amount: -Math.abs(txAmt),
                date: new Date().toISOString().split('T')[0],
                month: tx.month || challan.month || (challan.installmentNumber ? `Inst #${challan.installmentNumber}` : ''),
                referenceNo: `REV-${tx.referenceNo || challanNo || challan._id}`,
                challanId: challan._id,
                challanNumber: challanNo || tx.challanNumber || '',
                studentName: tx.studentName || studentName,
                rollNumber: tx.rollNumber || rollNumber,
                sourceCategory: 'FEE_REVERSAL',
                sourceModule: 'Fee Challan',
                paymentMode: tx.paymentMode || 'Reversal',
                description: `Reversal: Challan #${challanNo || tx.referenceNo} deleted - fee reversed from ${wallet.name}`,
                performedBy: userId || null,
                performedByName: userName,
                balanceAfterDestination: wallet.currentBalance,
                isReversal: true,
              });
            }
          }
        }
      } else if (challan.walletId && Number(challan.paidAmount || 0) > 0) {
        // Fallback: If no WalletTransaction was found but walletId and paidAmount exist
        const wallet = await Wallet.findById(challan.walletId);
        if (wallet) {
          const paidAmt = Number(challan.paidAmount || 0);
          wallet.currentBalance = (Number(wallet.currentBalance) || 0) - paidAmt;
          await wallet.save();

          await WalletTransaction.create({
            transactionType: 'FEE',
            category: 'FEE',
            destinationWallet: wallet._id,
            amount: -Math.abs(paidAmt),
            date: new Date().toISOString().split('T')[0],
            month: challan.month || (challan.installmentNumber ? `Inst #${challan.installmentNumber}` : ''),
            referenceNo: `REV-${challanNo || challan._id}`,
            challanId: challan._id,
            challanNumber: challanNo,
            studentName,
            rollNumber,
            sourceCategory: 'FEE_REVERSAL',
            sourceModule: 'Fee Challan',
            paymentMode: challan.paymentMode || 'Reversal',
            description: `Reversal: Challan #${challanNo} deleted - fee reversed from ${wallet.name}`,
            performedBy: userId || null,
            performedByName: userName,
            balanceAfterDestination: wallet.currentBalance,
            isReversal: true,
          });
        }
      }
    } catch (wErr) {
      console.error('Error reverting wallet transactions on challan delete:', wErr);
    }

    // 1. Bi-directional Arrears Reversion & Provenance
    // 1A. Any previous challans or unbilled installments marked SUPERSEDED / SETTLED via arrears in this challan
    if (Array.isArray(challan.arrearAllocations) && challan.arrearAllocations.length > 0) {
      for (const alloc of challan.arrearAllocations) {
        if (alloc.sourceChallanId) {
          const source = await FeeChallan.findById(alloc.sourceChallanId);
          if (source) {
            source.supersededBy = null;
            source.settledViaArrearsAmount = Math.max(0, (source.settledViaArrearsAmount || 0) - (alloc.amountSettled || 0));
            if (source.settledByChallanId?.toString() === challan._id.toString()) {
              source.settledByChallanId = null;
              source.settledByChallanNo = '';
            }
            // Restore status based ONLY on direct payments received on that source challan
            const directPaid = Number(source.paidAmount || 0);
            const sourceTarget = (source.netPayable != null && !isNaN(Number(source.netPayable)) && Number(source.netPayable) > 0)
              ? Number(source.netPayable)
              : (Number(source.totalAmount) || Number(source.amount) || Number(source.basePayable) || 0);
            if (directPaid >= sourceTarget && sourceTarget > 0) {
              source.status = 'PAID';
            } else if (directPaid > 0) {
              source.status = 'PARTIAL';
            } else if (source.dueDate && new Date(source.dueDate) < new Date()) {
              source.status = 'OVERDUE';
            } else {
              source.status = 'PENDING';
            }
            await source.save();

            // Sync matching installment on Student
            if (source.studentId) {
              const student = await Student.findById(source.studentId);
              if (student && Array.isArray(student.installments)) {
                const inst = student.installments.find(i =>
                  (source.installmentId && i._id?.toString() === source.installmentId.toString()) ||
                  (source.installmentNumber && i.installmentNumber === source.installmentNumber) ||
                  (source.month && i.month && source.month.trim().toLowerCase() === i.month.trim().toLowerCase())
                );
                if (inst) {
                  inst.status = source.status;
                  await student.save();
                }
              }
            }
          }
        } else if (challan.studentId && (alloc.sourceInstallmentNumber || alloc.sourceMonth)) {
          // Unbilled installment carried as arrears - restore it from SUPERSEDED
          const student = await Student.findById(challan.studentId);
          if (student && Array.isArray(student.installments)) {
            const inst = student.installments.find(i =>
              (alloc.sourceInstallmentNumber && i.installmentNumber === alloc.sourceInstallmentNumber) ||
              (alloc.sourceMonth && i.month && i.month.trim().toLowerCase() === alloc.sourceMonth.trim().toLowerCase())
            );
            if (inst && inst.status === 'SUPERSEDED') {
              inst.status = (inst.dueDate && new Date(inst.dueDate) < new Date()) ? 'OVERDUE' : 'PENDING';
              await student.save();
            }
          }
        }
      }
    }

    // 1B. Restore any challans in challan.supersedes list
    if (Array.isArray(challan.supersedes) && challan.supersedes.length > 0) {
      for (const prevId of challan.supersedes) {
        if (!prevId) continue;
        const prevChallan = await FeeChallan.findById(prevId);
        if (prevChallan && prevChallan.supersededBy?.toString() === challan._id.toString()) {
          prevChallan.supersededBy = null;
          const directPaid = Number(prevChallan.paidAmount || 0);
          const target = (prevChallan.netPayable != null && !isNaN(Number(prevChallan.netPayable)) && Number(prevChallan.netPayable) > 0)
            ? Number(prevChallan.netPayable)
            : (Number(prevChallan.totalAmount) || Number(prevChallan.amount) || 0);
          if (directPaid >= target && target > 0) {
            prevChallan.status = 'PAID';
          } else if (directPaid > 0) {
            prevChallan.status = 'PARTIAL';
          } else if (prevChallan.dueDate && new Date(prevChallan.dueDate) < new Date()) {
            prevChallan.status = 'OVERDUE';
          } else {
            prevChallan.status = 'PENDING';
          }
          await prevChallan.save();

          if (prevChallan.studentId) {
            const student = await Student.findById(prevChallan.studentId);
            if (student && Array.isArray(student.installments)) {
              const inst = student.installments.find(i =>
                (prevChallan.installmentId && i._id?.toString() === prevChallan.installmentId.toString()) ||
                (prevChallan.installmentNumber && i.installmentNumber === prevChallan.installmentNumber) ||
                (prevChallan.month && i.month && prevChallan.month.trim().toLowerCase() === i.month.trim().toLowerCase())
              );
              if (inst) {
                inst.status = prevChallan.status;
                await student.save();
              }
            }
          }
        }
      }
    }

    // 1C. Reverse any parent challans that carried THIS deleted challan as arrears
    const parentChallans = await FeeChallan.find({
      $or: [
        { 'arrearAllocations.sourceChallanId': challan._id },
        { supersedes: challan._id }
      ]
    });
    for (const pc of parentChallans) {
      const alloc = (pc.arrearAllocations || []).find(a => a.sourceChallanId?.toString() === challan._id.toString());
      const carriedAmt = alloc ? Number(alloc.amountCarriedForward || 0) : 0;
      if (Array.isArray(pc.arrearAllocations)) {
        pc.arrearAllocations = pc.arrearAllocations.filter(a => a.sourceChallanId?.toString() !== challan._id.toString());
      }
      if (Array.isArray(pc.supersedes)) {
        pc.supersedes = pc.supersedes.filter(sid => sid?.toString() !== challan._id.toString());
      }
      if (carriedAmt > 0) {
        pc.arrearsAmount = Math.max(0, (Number(pc.arrearsAmount) || 0) - carriedAmt);
        pc.grossAmount = Math.max(0, (Number(pc.grossAmount) || 0) - carriedAmt);
        const adv = Number(pc.advanceApplied || 0);
        const disc = Number(pc.discountAmount ?? pc.discount ?? 0);
        pc.netPayable = Math.max(0, pc.grossAmount - disc - adv);
        pc.totalAmount = pc.netPayable;
      }
      await pc.save();
    }

    // 2. Clean up & restore StudentCreditLedger
    // 2A. Remove any credit ledgers GENERATED BY this deleted challan
    const createdLedgers = await StudentCreditLedger.find({
      $or: [
        { sourceChallanId: challan._id },
        ...(challan.challanNo ? [{ sourceChallanNo: challan.challanNo }] : [])
      ]
    });
    for (const cl of createdLedgers) {
      if (Array.isArray(cl.allocations) && cl.allocations.length > 0) {
        for (const alloc of cl.allocations) {
          if (alloc.targetChallanId && alloc.amountApplied > 0) {
            const targetChallan = await FeeChallan.findById(alloc.targetChallanId);
            if (targetChallan) {
              targetChallan.advanceApplied = Math.max(0, (Number(targetChallan.advanceApplied) || 0) - alloc.amountApplied);
              if (Array.isArray(targetChallan.advanceAllocations)) {
                targetChallan.advanceAllocations = targetChallan.advanceAllocations.filter(
                  a => a.sourceChallanId?.toString() !== challan._id.toString() && a.sourceChallanNo !== challan.challanNo
                );
              }
              const base = Number(targetChallan.basePayable ?? targetChallan.amount ?? 0);
              const heads = Number(targetChallan.headsAmount || 0);
              const arr = Number(targetChallan.arrearsAmount || 0);
              const late = Number(targetChallan.lateFeeAmount ?? targetChallan.fineAmount ?? 0);
              const disc = Number(targetChallan.discountAmount ?? targetChallan.discount ?? 0);
              targetChallan.grossAmount = base + heads + arr + late;
              targetChallan.netPayable = Math.max(0, targetChallan.grossAmount - disc - (targetChallan.advanceApplied || 0));
              targetChallan.totalAmount = targetChallan.netPayable;
              const effPaid = (Number(targetChallan.paidAmount) || 0) + (Number(targetChallan.advanceApplied) || 0);
              if (effPaid >= targetChallan.netPayable && targetChallan.netPayable > 0) {
                targetChallan.status = 'PAID';
              } else if (effPaid > 0) {
                targetChallan.status = 'PARTIAL';
              } else if (targetChallan.dueDate && new Date(targetChallan.dueDate) < new Date()) {
                targetChallan.status = 'OVERDUE';
              } else {
                targetChallan.status = 'PENDING';
              }
              await targetChallan.save();
            }
          }
        }
      }
    }
    await StudentCreditLedger.deleteMany({
      $or: [
        { sourceChallanId: challan._id },
        ...(challan.challanNo ? [{ sourceChallanNo: challan.challanNo }] : [])
      ]
    });

    // 2B. Restore Advance Credit CONSUMED by this deleted challan
    if (challan.advanceApplied > 0) {
      const consumedLedgers = await StudentCreditLedger.find({
        $or: [
          { 'allocations.targetChallanId': challan._id },
          ...(challan.challanNo ? [{ 'allocations.targetChallanNo': challan.challanNo }] : [])
        ]
      });

      for (const ledger of consumedLedgers) {
        const allocEntry = (ledger.allocations || []).find(
          a => a.targetChallanId?.toString() === challan._id.toString() || (challan.challanNo && a.targetChallanNo === challan.challanNo)
        );
        if (allocEntry) {
          ledger.remainingAmount = (Number(ledger.remainingAmount) || 0) + Number(allocEntry.amountApplied || 0);
          ledger.allocations = ledger.allocations.filter(
            a => a.targetChallanId?.toString() !== challan._id.toString() && (!challan.challanNo || a.targetChallanNo !== challan.challanNo)
          );
          if (ledger.sourceChallanId) {
            const srcExists = await FeeChallan.exists({ _id: ledger.sourceChallanId });
            if (!srcExists) {
              await StudentCreditLedger.findByIdAndDelete(ledger._id);
              continue;
            }
          }
          ledger.status = ledger.remainingAmount > 0 ? 'AVAILABLE' : 'EXHAUSTED';
          await ledger.save();
        }
      }
    }

    // 2C. Prune all orphan credit ledgers for this student whose source challan no longer exists
    if (challan.studentId) {
      const studentLedgers = await StudentCreditLedger.find({ studentId: challan.studentId });
      for (const sl of studentLedgers) {
        if (sl.sourceChallanId) {
          const srcExists = await FeeChallan.exists({ _id: sl.sourceChallanId });
          if (!srcExists) {
            await StudentCreditLedger.findByIdAndDelete(sl._id);
          }
        }
      }

      await this.syncStudentAdvanceBalance(challan.studentId);
    }

    // 3. Reset challanGenerated, paidAmount, pendingAmount, and status on Student installment for this deleted challan
    if (challan.studentId) {
      const student = await Student.findById(challan.studentId);
      if (student && Array.isArray(student.installments)) {
        const matchingInsts = student.installments.filter(i =>
          (challan.installmentId && i._id?.toString() === challan.installmentId.toString()) ||
          (challan.installmentNumber && i.installmentNumber === challan.installmentNumber) ||
          (challan.month && i.month && challan.month.trim().toLowerCase() === i.month.trim().toLowerCase())
        );

        for (const inst of matchingInsts) {
          // Check if any other non-void challan exists for this student & installment
          const otherChallans = await FeeChallan.find({
            _id: { $ne: challan._id },
            studentId: challan.studentId,
            status: { $nin: ['VOID'] },
            $or: [
              ...(inst._id ? [{ installmentId: inst._id }] : []),
              ...(inst.installmentNumber ? [{ installmentNumber: inst.installmentNumber, session: student.session }] : []),
              ...(inst.month ? [{ month: inst.month, session: student.session }] : [])
            ]
          });

          if (otherChallans.length === 0) {
            // Full clean reset so challan can have a fresh start for this month
            inst.challanGenerated = false;
            inst.paidAmount = 0;
            inst.pendingAmount = Number(inst.amount ?? inst.basePayable ?? 0);
            inst.status = (inst.dueDate && new Date(inst.dueDate) < new Date()) ? 'OVERDUE' : 'PENDING';
          } else {
            const otherPaid = otherChallans.reduce((sum, oc) => sum + (Number(oc.paidAmount) || 0), 0);
            const targetAmount = Number(inst.amount ?? inst.basePayable ?? 0);
            inst.challanGenerated = true;
            inst.paidAmount = otherPaid;
            inst.pendingAmount = Math.max(0, targetAmount - otherPaid);
            if (otherPaid >= targetAmount && targetAmount > 0) {
              inst.status = 'PAID';
            } else if (otherPaid > 0) {
              inst.status = 'PARTIAL';
            } else {
              inst.status = (inst.dueDate && new Date(inst.dueDate) < new Date()) ? 'OVERDUE' : 'PENDING';
            }
          }
        }
        await student.save();
      }
    }

    // 4. Clean up any receipts created for this challan
    await FeePaymentReceipt.deleteMany({ challanId: id });

    return FeeChallan.findByIdAndDelete(id);
  }

  async recordPayment({ challanId, id, amount, paidDate, paidBy, paymentMode, remarks, walletId, useAdvanceCredit, receivedByName }, userId) {
    const targetId = challanId || id;
    let challan = await FeeChallan.findById(targetId);
    if (challan) {
      const err = new Error(`Challan ${challan.challanNo} is paid through the new payment flow (POST /api/fee/v2/challans/:id/payments).`);
      err.statusCode = 409;
      throw err;
    }
    let isExtra = false;
    if (!challan) {
      challan = await ExtraChallan.findById(targetId);
      if (!challan) throw new Error('Challan not found');
      isExtra = true;
      const err = new Error(`Extra challan ${challan.challanNo} is paid through the item-level payment flow (POST /api/fee/v2/extra-challans/:id/payments).`);
      err.statusCode = 409;
      throw err;
    }

    const payAmount = Number(amount) || 0;
    const advanceCreditToUse = Math.max(0, Number(useAdvanceCredit) || 0);

    if (payAmount <= 0 && advanceCreditToUse <= 0) {
      throw new Error('Valid payment amount or advance credit is required');
    }

    let advanceDeducted = 0;
    // Apply requested advance credit from StudentCreditLedger if requested
    if (advanceCreditToUse > 0 && !isExtra && challan.studentId) {
      const ledgers = await StudentCreditLedger.find({
        studentId: challan.studentId,
        status: 'AVAILABLE',
        remainingAmount: { $gt: 0 }
      }).sort({ createdAt: 1 });

      let remAdvance = advanceCreditToUse;
      const advanceAllocations = [];
      for (const record of ledgers) {
        if (remAdvance <= 0) break;
        const take = Math.min(remAdvance, record.remainingAmount);
        record.remainingAmount -= take;
        record.allocations.push({
          targetChallanId: challan._id,
          targetChallanNo: challan.challanNo,
          amountApplied: take,
          appliedAt: new Date()
        });
        if (record.remainingAmount === 0) record.status = 'EXHAUSTED';
        await record.save();

        let sourceMonth = '';
        if (record.sourceChallanId) {
          const srcCh = await FeeChallan.findById(record.sourceChallanId).select('month installmentNumber').lean();
          sourceMonth = srcCh?.month || (srcCh?.installmentNumber ? `Inst #${srcCh.installmentNumber}` : '');
        }

        advanceAllocations.push({
          sourceChallanId: record.sourceChallanId,
          sourceChallanNo: record.sourceChallanNo,
          sourceMonth,
          amountApplied: take,
          appliedAt: new Date()
        });

        advanceDeducted += take;
        remAdvance -= take;
      }
      challan.advanceApplied = (challan.advanceApplied || 0) + advanceDeducted;
      if (advanceAllocations.length > 0) {
        challan.advanceAllocations = [...(challan.advanceAllocations || []), ...advanceAllocations];
        challan.advanceFromChallanNo = advanceAllocations.map(a => a.sourceChallanNo).filter(Boolean).join(', ');
        challan.advanceFromMonth = advanceAllocations[0].sourceMonth || '';
        challan.advanceFromChallanId = advanceAllocations[0].sourceChallanId || null;
      }
    }

    // Waterfall allocation: Option A (Strict FIFO)
    let remPay = payAmount;
    let allocatedToArrears = 0;
    let allocatedToLateFee = 0;
    let allocatedToHeads = 0;
    let allocatedToTuition = 0;
    let excessCredited = 0;

    if (!isExtra) {
      // 1. Oldest Arrears first
      if (Array.isArray(challan.arrearAllocations) && challan.arrearAllocations.length > 0) {
        for (const alloc of challan.arrearAllocations) {
          const needed = Math.max(0, (alloc.amountCarriedForward || 0) - (alloc.amountSettled || 0));
          if (needed > 0 && remPay > 0) {
            const settle = Math.min(needed, remPay);
            alloc.amountSettled = (alloc.amountSettled || 0) + settle;
            remPay -= settle;
            allocatedToArrears += settle;

            // Track settlement on source challan and all its ancestors (N-hop chain)
            if (alloc.sourceChallanId && settle > 0) {
              const collectAncestors = async (startChallanId) => {
                const chain = [];
                const visited = new Set();
                const queue = [startChallanId.toString()];
                while (queue.length > 0) {
                  const currId = queue.shift();
                  if (visited.has(currId)) continue;
                  visited.add(currId);
                  const ch = await FeeChallan.findById(currId);
                  if (!ch) continue;
                  chain.push(ch);
                  if (Array.isArray(ch.arrearAllocations)) {
                    for (const a of ch.arrearAllocations) {
                      if (a.sourceChallanId && !visited.has(a.sourceChallanId.toString())) {
                        queue.push(a.sourceChallanId.toString());
                      }
                    }
                  }
                  if (Array.isArray(ch.supersedes)) {
                    for (const sid of ch.supersedes) {
                      if (sid && !visited.has(sid.toString())) {
                        queue.push(sid.toString());
                      }
                    }
                  }
                  const supersededPriors = await FeeChallan.find({ supersededBy: ch._id, _id: { $nin: Array.from(visited) } }).select('_id').lean();
                  for (const sp of supersededPriors) {
                    queue.push(sp._id.toString());
                  }
                }
                // Sort chronologically (oldest first for FIFO settlement)
                chain.sort((a, b) => (a.installmentNumber || 0) - (b.installmentNumber || 0) || new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
                return chain;
              };

              const ancestors = await collectAncestors(alloc.sourceChallanId);
              let remSettleToDistribute = settle;

              for (const anc of ancestors) {
                const ancTarget = (anc.netPayable != null && !isNaN(Number(anc.netPayable)) && Number(anc.netPayable) > 0)
                  ? Number(anc.netPayable)
                  : (Number(anc.totalAmount) || Number(anc.basePayable) || Number(anc.amount) || 0);
                const ancPaid = Number(anc.paidAmount || 0);
                const ancAlreadySettled = Number(anc.settledViaArrearsAmount || 0);
                const ownDue = Math.max(0, (Number(anc.basePayable ?? anc.amount ?? 0) + Number(anc.headsAmount || 0) + Number(anc.lateFeeAmount || 0)) - Number(anc.discountAmount || anc.discount || 0) - ancPaid - ancAlreadySettled);
                const effectiveDue = ownDue > 0 ? ownDue : Math.max(0, ancTarget - ancPaid - ancAlreadySettled);

                const ancAlloc = remSettleToDistribute > 0 ? Math.min(effectiveDue, remSettleToDistribute) : 0;
                remSettleToDistribute -= ancAlloc;

                anc.settledViaArrearsAmount = (anc.settledViaArrearsAmount || 0) + ancAlloc;
                anc.settledByChallanId = challan._id;
                anc.settledByChallanNo = challan.challanNo;

                if (alloc.amountSettled >= alloc.amountCarriedForward || (anc.paidAmount + anc.settledViaArrearsAmount >= effectiveDue && effectiveDue > 0)) {
                  anc.status = 'SETTLED';
                }
                await anc.save();

                if (ancAlloc > 0) {
                  const arrRecNo = `REC-ARR-${anc.challanNo || anc._id.toString().slice(-4)}-${Date.now().toString().slice(-4)}`;
                  await FeePaymentReceipt.create({
                    receiptNo: arrRecNo,
                    challanId: anc._id,
                    studentId: anc.studentId,
                    receiptType: 'ARREARS_SETTLEMENT',
                    amountPaid: 0,
                    settledViaArrearsAmount: ancAlloc,
                    sourceChallanId: challan._id,
                    sourceChallanNo: challan.challanNo,
                    paymentMode: 'Arrears Transfer',
                    paidDate: challan.paidDate || new Date(),
                    recordedBy: userId || null,
                    remarks: `Settled via arrears on Challan #${challan.challanNo}`
                  }).catch(() => null);
                }

                // Update installment on Student
                if (anc.studentId) {
                  const student = await Student.findById(anc.studentId);
                  if (student && Array.isArray(student.installments)) {
                    const inst = student.installments.find(i =>
                      (anc.installmentId && i._id?.toString() === anc.installmentId.toString()) ||
                      (anc.installmentNumber && i.installmentNumber === anc.installmentNumber) ||
                      (anc.month && i.month && anc.month.trim().toLowerCase() === anc.month.trim().toLowerCase())
                    );
                    if (inst) {
                      if (anc.status === 'SETTLED') {
                        inst.status = 'SETTLED';
                        inst.pendingAmount = 0;
                      } else if (ancAlloc > 0) {
                        inst.paidAmount = (Number(inst.paidAmount) || 0) + ancAlloc;
                        inst.pendingAmount = Math.max(0, (Number(inst.amount) || 0) - inst.paidAmount);
                      }
                      await student.save();
                    }
                  }
                }
              }
            } else if (!alloc.sourceChallanId && challan.studentId && settle > 0) {
              // Unbilled installment carried as arrears
              const student = await Student.findById(challan.studentId);
              if (student && Array.isArray(student.installments)) {
                const inst = student.installments.find(i =>
                  (alloc.sourceInstallmentNumber && i.installmentNumber === alloc.sourceInstallmentNumber) ||
                  (alloc.sourceMonth && i.month && i.month.trim().toLowerCase() === alloc.sourceMonth.trim().toLowerCase())
                );
                if (inst) {
                  inst.paidAmount = (Number(inst.paidAmount) || 0) + settle;
                  inst.pendingAmount = Math.max(0, (Number(inst.amount) || 0) - inst.paidAmount);
                  if (inst.paidAmount >= inst.amount) {
                    inst.status = 'PAID';
                  } else if (inst.paidAmount > 0) {
                    inst.status = 'PARTIAL';
                  }
                  await student.save();
                }
              }
            }
          }
        }
      }

      // 1B. Unallocated Arrears fallback
      const totalArrearsDue = Math.max(0, Number(challan.arrearsAmount || 0));
      const unallocatedArrears = Math.max(0, totalArrearsDue - allocatedToArrears);
      if (unallocatedArrears > 0 && remPay > 0) {
        const arrChunk = Math.min(unallocatedArrears, remPay);
        allocatedToArrears += arrChunk;
        remPay -= arrChunk;
      }

      // 2. Current Late Fees
      let lateDue = Math.max(0, Number(challan.lateFeeAmount ?? challan.fineAmount ?? 0));
      if (lateDue === 0 && challan.dueDate) {
        const settings = await FeeSettings.findOne();
        const ratePerDay = Number(settings?.lateFeeRatePerDay ?? 0);
        if (ratePerDay > 0) {
          const now = new Date(paidDate || Date.now());
          now.setHours(0, 0, 0, 0);
          const due = new Date(challan.dueDate);
          due.setHours(0, 0, 0, 0);
          if (now > due) {
            const diffDays = Math.floor(Math.abs(now.getTime() - due.getTime()) / (1000 * 60 * 60 * 24));
            lateDue = diffDays * ratePerDay;
            challan.lateFeeAmount = lateDue;
            challan.fineAmount = lateDue;
            challan.netPayable = Number(challan.netPayable || challan.totalAmount || 0) + lateDue;
            challan.totalAmount = Number(challan.totalAmount || challan.netPayable || 0) + lateDue;
          }
        }
      }

      // Check what prior DIRECT receipts on this challan already allocated to components
      const priorReceipts = await FeePaymentReceipt.find({
        challanId: challan._id,
        receiptType: { $ne: 'ARREARS_SETTLEMENT' }
      }).select('allocatedToLateFee allocatedToHeads allocatedToTuition').lean();

      const alreadyAllocatedLate = priorReceipts.reduce((sum, r) => sum + (Number(r.allocatedToLateFee) || 0), 0);
      const alreadyAllocatedHeads = priorReceipts.reduce((sum, r) => sum + (Number(r.allocatedToHeads) || 0), 0);
      const alreadyAllocatedTuition = priorReceipts.reduce((sum, r) => sum + (Number(r.allocatedToTuition) || 0), 0);

      const remainingLateDue = Math.max(0, lateDue - alreadyAllocatedLate);
      if (remainingLateDue > 0 && remPay > 0) {
        const lateChunk = Math.min(remainingLateDue, remPay);
        allocatedToLateFee += lateChunk;
        remPay -= lateChunk;
      }

      // 3. Current Fee Heads (subtracting what was already paid in earlier receipts)
      const totalHeads = Math.max(0, Number(challan.headsAmount || 0));
      const remainingHeadsDue = Math.max(0, totalHeads - alreadyAllocatedHeads);
      if (remainingHeadsDue > 0 && remPay > 0) {
        const headsChunk = Math.min(remainingHeadsDue, remPay);
        allocatedToHeads += headsChunk;
        remPay -= headsChunk;
      }

      // 4. Current Base Tuition (net of advanceApplied, discount, and earlier receipts)
      const basePay = Number(challan.basePayable ?? challan.amount ?? 0);
      const advApplied = Number(challan.advanceApplied || 0);
      const disc = Number(challan.discountAmount || challan.discount || 0);
      const netTuitionDue = Math.max(0, basePay - advApplied - disc);
      const remainingTuitionDue = Math.max(0, netTuitionDue - alreadyAllocatedTuition);
      if (remainingTuitionDue > 0 && remPay > 0) {
        const tuitionChunk = Math.min(remainingTuitionDue, remPay);
        allocatedToTuition += tuitionChunk;
        remPay -= tuitionChunk;
      }

      // 5. Excess Payment -> StudentCreditLedger
      if (remPay > 0 && challan.studentId) {
        await StudentCreditLedger.create({
          studentId: challan.studentId,
          sourceChallanId: challan._id,
          sourceChallanNo: challan.challanNo,
          amount: remPay,
          remainingAmount: remPay,
          status: 'AVAILABLE',
          notes: `Overpayment on Challan #${challan.challanNo}`,
        });
        excessCredited = remPay;
        challan.excessCreditGenerated = (challan.excessCreditGenerated || 0) + remPay;
        await this.syncStudentAdvanceBalance(challan.studentId);
      }
    }

    if (isExtra) {
      if ((!challan.lateFeeFine || challan.lateFeeFine === 0) && challan.dueDate) {
        const settings = await FeeSettings.findOne();
        const extraRate = Number(settings?.extraChallanLateFee ?? 0) || Number(settings?.lateFeeRatePerDay ?? 0);
        if (extraRate > 0) {
          const now = new Date(paidDate || Date.now());
          now.setHours(0, 0, 0, 0);
          const due = new Date(challan.dueDate);
          due.setHours(0, 0, 0, 0);
          if (now > due) {
            const diffDays = Math.floor(Math.abs(now.getTime() - due.getTime()) / (1000 * 60 * 60 * 24));
            const autoLate = diffDays * extraRate;
            challan.lateFeeFine = autoLate;
            challan.totalAmount = Math.max(0, Number(challan.amount || 0) + Number(challan.arrearsAmount || 0) + autoLate - Number(challan.discount || 0));
          }
        }
      }

      // 1. Settle arrearAllocations across previous extra challans (FIFO waterfall, N-hop chain)
      if (Array.isArray(challan.arrearAllocations) && challan.arrearAllocations.length > 0) {
        for (const alloc of challan.arrearAllocations) {
          const needed = Math.max(0, (alloc.amountCarriedForward || 0) - (alloc.amountSettled || 0));
          if (needed > 0 && remPay > 0) {
            const settle = Math.min(needed, remPay);
            alloc.amountSettled = (alloc.amountSettled || 0) + settle;
            remPay -= settle;
            allocatedToArrears += settle;

            if (alloc.sourceChallanId && settle > 0) {
              const collectExtraAncestors = async (startChallanId) => {
                const chain = [];
                const visited = new Set();
                const queue = [startChallanId.toString()];
                while (queue.length > 0) {
                  const currId = queue.shift();
                  if (visited.has(currId)) continue;
                  visited.add(currId);
                  const ch = await ExtraChallan.findById(currId);
                  if (!ch) continue;
                  chain.push(ch);
                  if (Array.isArray(ch.arrearAllocations)) {
                    for (const a of ch.arrearAllocations) {
                      if (a.sourceChallanId && !visited.has(a.sourceChallanId.toString())) {
                        queue.push(a.sourceChallanId.toString());
                      }
                    }
                  }
                }
                chain.sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
                return chain;
              };

              const ancestors = await collectExtraAncestors(alloc.sourceChallanId);
              let remSettleToDistribute = settle;

              for (const anc of ancestors) {
                const ancTotal = Number(anc.totalAmount != null ? anc.totalAmount : anc.amount || 0);
                const ancPaid = Number(anc.paidAmount || 0);
                const ancAlreadySettled = Number(anc.settledViaArrearsAmount || 0);
                const effectiveDue = Math.max(0, ancTotal - ancPaid - ancAlreadySettled);

                const ancAlloc = remSettleToDistribute > 0 ? Math.min(effectiveDue, remSettleToDistribute) : 0;
                remSettleToDistribute -= ancAlloc;

                anc.settledViaArrearsAmount = (anc.settledViaArrearsAmount || 0) + ancAlloc;
                anc.settledByChallanId = challan._id;
                anc.settledByChallanNo = challan.challanNo;

                if (anc.paidAmount + anc.settledViaArrearsAmount >= ancTotal && ancTotal > 0) {
                  anc.status = 'SETTLED';
                }
                await anc.save();

                if (ancAlloc > 0) {
                  const arrRecNo = `REC-ARR-EXT-${anc.challanNo || anc._id.toString().slice(-4)}-${Date.now().toString().slice(-4)}`;
                  await FeePaymentReceipt.create({
                    receiptNo: arrRecNo,
                    challanType: 'ExtraChallan',
                    challanId: anc._id,
                    studentId: anc.studentId,
                    receiptType: 'ARREARS_SETTLEMENT',
                    amountPaid: 0,
                    settledViaArrearsAmount: ancAlloc,
                    sourceChallanId: challan._id,
                    sourceChallanNo: challan.challanNo,
                    paymentMode: 'Arrears Transfer',
                    paidDate: challan.paidDate || new Date(),
                    recordedBy: userId || null,
                    remarks: `Settled via arrears on Extra Challan #${challan.challanNo}`
                  }).catch(() => null);
                }
              }
            }
          }
        }
      }

      // 2. Late fee fine
      const extraLateDue = Math.max(0, Number(challan.lateFeeFine || 0));
      if (extraLateDue > 0 && remPay > 0) {
        const lateChunk = Math.min(extraLateDue, remPay);
        allocatedToLateFee += lateChunk;
        remPay -= lateChunk;
      }

      // 3. Heads / base charges
      const extraBaseDue = Math.max(0, Number(challan.amount || 0) - Number(challan.discount || 0));
      if (extraBaseDue > 0 && remPay > 0) {
        const baseChunk = Math.min(extraBaseDue, remPay);
        allocatedToHeads += baseChunk;
        remPay -= baseChunk;
      }
      // Explicit requirement: no advance payment / credit ledger for extra challans
    }

    // Update paid amount and status
    challan.paidAmount = (challan.paidAmount || 0) + payAmount;
    const targetNet = (challan.netPayable != null && !isNaN(Number(challan.netPayable)) && Number(challan.netPayable) > 0)
      ? Number(challan.netPayable)
      : (Number(challan.totalAmount) || Number(challan.amount) || Number(challan.basePayable) || 0);

    if ((challan.paidAmount || 0) >= targetNet && targetNet > 0) {
      challan.status = 'PAID';
    } else if ((challan.paidAmount || 0) > 0 || (challan.advanceApplied || 0) > 0) {
      challan.status = 'PARTIAL';
    }

    const isGenericPayer = (val) => !val || /^(cash|bank|bank account|advance credit|advance|credit|online|cheque|check|easypaisa|jazzcash|other|wallet|pos|system)$/i.test(String(val).trim());
    const user = userId ? await User.findById(userId).select('name role') : null;
    const staffOrAdminName = (receivedByName && !isGenericPayer(receivedByName))
      ? String(receivedByName).trim()
      : (user?.name || (!isGenericPayer(paidBy) ? String(paidBy).trim() : 'Super Admin'));
    const resolvedMode = paymentMode || (isGenericPayer(paidBy) ? paidBy : 'Cash');

    challan.paidDate = paidDate ? new Date(paidDate) : new Date();
    challan.receivedBy = userId || null;
    challan.receivedByName = staffOrAdminName;
    challan.paymentMode = resolvedMode;
    challan.paidBy = staffOrAdminName;
    if (remarks !== undefined) challan.remarks = remarks;

    // Update matching installment on Student
    let student = null;
    if (challan.studentId) {
      student = await Student.findById(challan.studentId);
      if (student && !isExtra && Array.isArray(student.installments)) {
        const inst = student.installments.find(i =>
          (challan.installmentId && i._id?.toString() === challan.installmentId.toString()) ||
          (challan.installmentNumber && i.installmentNumber === challan.installmentNumber)
        );
        if (inst) {
          inst.paidAmount = (inst.paidAmount || 0) + payAmount + advanceDeducted;
          const challanDiscount = Number(challan.discountAmount || challan.discount || 0);
          if (challanDiscount > 0) {
            inst.discount = challanDiscount;
          }
          if (challan.status === 'PAID' || inst.paidAmount + challanDiscount >= inst.amount) {
            inst.status = 'PAID';
          } else if (inst.paidAmount > 0) {
            inst.status = 'PARTIAL';
          }
          await student.save();
        }
      }
    }

    // Create itemized FeePaymentReceipt
    const receiptPrefix = isExtra ? 'REC-EXT' : 'REC';
    const receiptNo = `${receiptPrefix}-${Date.now().toString().slice(-6)}-${Math.floor(1000 + Math.random() * 9000)}`;
    await FeePaymentReceipt.create({
      receiptNo,
      challanType: isExtra ? 'ExtraChallan' : 'FeeChallan',
      challanId: challan._id,
      studentId: challan.studentId,
      receiptType: payAmount > 0 ? 'DIRECT' : 'ADVANCE_SETTLEMENT',
      amountPaid: payAmount,
      walletId: walletId || undefined,
      paymentMode: resolvedMode,
      paidDate: challan.paidDate,
      recordedBy: userId || null,
      allocatedToArrears: isExtra ? 0 : allocatedToArrears,
      allocatedToLateFee: isExtra ? Number(challan.lateFeeFine || 0) : allocatedToLateFee,
      allocatedToHeads: isExtra ? Number(challan.amount || payAmount) : allocatedToHeads,
      allocatedToTuition: isExtra ? 0 : allocatedToTuition,
      excessCredited: isExtra ? 0 : excessCredited,
      advanceCreditUsed: isExtra ? 0 : advanceDeducted,
      remarks: remarks || ''
    });

    // Deposit to wallet if payAmount > 0 (defaults to United Bank Limited / main bank wallet)
    if (payAmount > 0) {
      let targetWalletId = walletId;
      if (!targetWalletId) {
        const defaultWallet = await Wallet.findOne({ name: /United Bank Limited/i, status: 'ACTIVE' }) ||
                              await Wallet.findOne({ type: 'BANK', status: 'ACTIVE' }) ||
                              await Wallet.findOne({ status: 'ACTIVE' });
        if (defaultWallet) targetWalletId = defaultWallet._id;
      }

      if (targetWalletId) {
        const wallet = await Wallet.findById(targetWalletId);
        if (wallet) {
          wallet.currentBalance = (Number(wallet.currentBalance) || 0) + payAmount;
          await wallet.save();

          const user = userId ? await User.findById(userId).select('name role') : null;
          const pDate = paidDate
            ? (typeof paidDate === 'string' ? paidDate.split('T')[0] : new Date(paidDate).toISOString().split('T')[0])
            : new Date().toISOString().split('T')[0];

          const studentName = student
            ? `${student.fName || ''} ${student.lName || ''}`.trim()
            : (challan.studentName || 'Student');
          const rollNo = student?.rollNumber || challan.rollNumber || '';
          const challanNo = challan.challanNo || challan.challanNumber || '';

          await WalletTransaction.create({
            transactionType: 'FEE',
            category: 'FEE',
            destinationWallet: wallet._id,
            amount: payAmount,
            date: pDate,
            month: challan.month || (challan.installmentNumber ? `Inst #${challan.installmentNumber}` : ''),
            referenceNo: challanNo,
            challanId: challan._id,
            challanNumber: challanNo,
            studentName,
            rollNumber: rollNo,
            paymentMode: paymentMode || paidBy || (wallet.type === 'BANK' ? 'Bank Transfer' : 'Cash'),
            description: remarks || `${isExtra ? 'Extra' : 'Tuition'} fee collection for Challan #${challanNo} (${challan.month || ''}) - ${studentName}`,
            performedBy: userId || null,
            performedByName: user ? `${user.name} (${user.designation || (user.role === 'TEACHER' ? 'Teacher' : (user.role || 'Staff'))})` : 'System',
            balanceAfterDestination: wallet.currentBalance,
          });

          challan.walletId = wallet._id;
          challan.walletName = wallet.name;
        }
      }
    }

    await challan.save();
    return challan;
  }

  // Extra Challans
  async getExtraChallans(filters = {}) {
    // Self-heal: ensure any extra challans rolled forward into an active extra challan are marked SUPERSEDED
    try {
      const activeCarryingArrears = await ExtraChallan.find({
        status: { $in: ['PENDING', 'PARTIAL', 'OVERDUE'] },
        'arrearAllocations.0': { $exists: true }
      }).select('_id challanNo arrearAllocations').lean();

      for (const ac of activeCarryingArrears) {
        const sourceIds = (ac.arrearAllocations || []).map(a => a.sourceChallanId).filter(Boolean);
        if (sourceIds.length > 0) {
          await ExtraChallan.updateMany(
            {
              _id: { $in: sourceIds },
              status: { $in: ['PENDING', 'PARTIAL', 'OVERDUE'] }
            },
            {
              $set: {
                status: 'SUPERSEDED',
                supersededBy: ac._id,
                supersededByChallanNo: ac.challanNo
              }
            }
          );
        }
      }
    } catch (healErr) {
      console.error('Error self-healing superseded extra challans:', healErr);
    }

    const query = {};
    if (filters.studentId) {
      query.studentId = filters.studentId;
    }
    if (filters.status && filters.status !== 'all') {
      query.status = { $regex: new RegExp(`^${filters.status}$`, 'i') };
    }

    let allowedStudentIds = null;
    if (filters.studentStatus && filters.studentStatus !== 'all') {
      const allowedStudents = await Student.find(buildStudentStatusCondition(filters.studentStatus)).select('_id').lean();
      allowedStudentIds = allowedStudents.map(s => s._id);
    }

    if (filters.search && filters.search.trim()) {
      const searchRegex = buildFlexibleWhitespaceRegex(filters.search);
      const searchCond = buildStudentSearchCondition(filters.search);
      const studentSearchQuery = allowedStudentIds !== null
        ? (searchCond ? { $and: [searchCond, { _id: { $in: allowedStudentIds } }] } : { _id: { $in: allowedStudentIds } })
        : searchCond;
      const matchingStudents = studentSearchQuery
        ? await Student.find(studentSearchQuery).select('_id').lean()
        : [];
      const studentIds = matchingStudents.map(s => s._id);

      const searchOr = [
        { challanNo: searchRegex },
        { remarks: searchRegex },
        { studentId: { $in: studentIds } }
      ];
      if (allowedStudentIds !== null) {
        query.$and = query.$and || [];
        query.$and.push({ studentId: { $in: allowedStudentIds } }, { $or: searchOr });
      } else {
        query.$or = searchOr;
      }
    } else if (allowedStudentIds !== null && !query.studentId) {
      query.studentId = { $in: allowedStudentIds };
    }

    const page = parseInt(filters.page) || 1;
    const limit = parseInt(filters.limit) || 10;
    const total = await ExtraChallan.countDocuments(query);

    const data = await ExtraChallan.find(query)
      .populate({
        path: 'studentId',
        populate: [
          { path: 'classId', select: 'name' },
          { path: 'sectionId', select: 'name' },
          { path: 'programId', select: 'name' }
        ]
      })
      .populate('heads.headId', 'name amount')
      .populate('arrearAllocations.sourceChallanId', '_id challanNo totalAmount amount paidAmount status')
      .populate('settledByChallanId', '_id challanNo')
      .populate('supersededBy', '_id challanNo status')
      .populate('supersedes', '_id challanNo status')
      .sort({ createdAt: -1, dueDate: -1 })
      .skip((page - 1) * limit)
      .limit(limit);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        lastPage: Math.ceil(total / limit) || 1
      }
    };
  }

  async createExtraChallan(data) {
    if (Array.isArray(data.studentIds) && data.studentIds.length > 0) {
      const results = [];
      const students = await Student.find({ _id: { $in: data.studentIds } }).lean();

      let resolvedHeads = Array.isArray(data.heads) ? [...data.heads] : [];
      if (Array.isArray(data.feeHeadIds) && data.feeHeadIds.length > 0) {
        const foundHeads = await FeeHead.find({ _id: { $in: data.feeHeadIds } }).lean();
        for (const fh of foundHeads) {
          if (!resolvedHeads.some(h => (h.headId && h.headId.toString() === fh._id.toString()) || (h.name && h.name.toLowerCase() === fh.name.toLowerCase()) || (h.headName && h.headName.toLowerCase() === fh.name.toLowerCase()))) {
            resolvedHeads.push({
              headId: fh._id,
              name: fh.name,
              headName: fh.name,
              amount: Number(fh.amount || 0)
            });
          }
        }
      }

      const normalizedHeads = resolvedHeads.map(h => ({
        headId: h.headId || undefined,
        name: h.headName || h.name || 'Fee Head',
        amount: Number(h.amount || 0)
      })).filter(h => h.name && h.amount > 0);

      const totalAmount = data.amount !== undefined && data.amount !== null
        ? Number(data.amount)
        : normalizedHeads.reduce((sum, h) => sum + (Number(h.amount) || 0), 0);

      const discount = Number(data.discount || 0);
      const effectiveDueDate = data.dueDate ? new Date(data.dueDate) : new Date();

      for (const student of students) {
        if (!isStudentActive(student)) {
          results.push({
            studentId: student._id.toString(),
            studentName: `${student.fName} ${student.lName || ''}`.trim(),
            status: 'FAILED',
            error: `Cannot create extra challan for inactive student (${student.status || 'INACTIVE'})`,
          });
          continue;
        }
        try {
          const challanNo = await this.generate8DigitChallanNo();

          let studentArrears = 0;
          const studentAllocations = [];
          const prevChallans = await ExtraChallan.find({
            studentId: student._id,
            status: { $in: ['PENDING', 'PARTIAL', 'OVERDUE'] }
          }).sort({ createdAt: 1 });
          for (const pc of prevChallans) {
            const pcBalance = Math.max(0, (pc.totalAmount != null ? pc.totalAmount : pc.amount) - (pc.paidAmount || 0));
            if (pcBalance > 0) {
              studentArrears += pcBalance;
              studentAllocations.push({
                sourceChallanId: pc._id,
                sourceChallanNo: pc.challanNo,
                amountCarriedForward: pcBalance,
                amountSettled: 0
              });
            }
          }

          const netTotal = Math.max(0, totalAmount + studentArrears - discount);
          const extraChallan = await ExtraChallan.create({
            studentId: student._id,
            challanNo,
            amount: totalAmount,
            arrearsAmount: studentArrears,
            arrearAllocations: studentAllocations,
            supersedes: studentAllocations.map(a => a.sourceChallanId).filter(Boolean),
            discount,
            totalAmount: netTotal,
            dueDate: effectiveDueDate,
            heads: normalizedHeads,
            remarks: data.remarks || '',
            status: 'PENDING',
          });

          if (studentAllocations.length > 0) {
            const sourceIds = studentAllocations.map(a => a.sourceChallanId).filter(Boolean);
            if (sourceIds.length > 0) {
              await ExtraChallan.updateMany(
                { _id: { $in: sourceIds } },
                {
                  $set: {
                    status: 'SUPERSEDED',
                    supersededBy: extraChallan._id,
                    supersededByChallanNo: extraChallan.challanNo,
                  }
                }
              );
            }
          }

          results.push({
            id: extraChallan._id.toString(),
            studentId: student._id.toString(),
            studentName: `${student.fName} ${student.lName || ''}`.trim(),
            status: 'CREATED',
            challanNumber: challanNo,
          });
        } catch (err) {
          results.push({
            studentId: student._id.toString(),
            studentName: `${student.fName} ${student.lName || ''}`.trim(),
            status: 'FAILED',
            error: err.message,
          });
        }
      }
      return results;
    }

    if (data.studentId) {
      const targetStudent = await Student.findById(data.studentId).select('status passedOut').lean();
      if (targetStudent && !isStudentActive(targetStudent)) {
        const err = new Error(`Cannot create extra challan for inactive student (${targetStudent.status || 'INACTIVE'})`);
        err.status = 400;
        throw err;
      }
    }

    if (!data.challanNo) {
      data.challanNo = await this.generate8DigitChallanNo();
    }
    if (Array.isArray(data.heads)) {
      data.heads = data.heads.map(h => ({
        headId: (h.headId && mongoose.Types.ObjectId.isValid(h.headId)) ? h.headId : undefined,
        name: h.headName || h.name || 'Fee Head',
        amount: Number(h.amount || 0)
      })).filter(h => h.name && h.amount > 0);
      data.amount = data.heads.reduce((sum, h) => sum + (Number(h.amount) || 0), 0);
    } else {
      data.amount = Number(data.amount || 0);
    }
    const discount = Number(data.discount || 0);
    data.discount = discount;

    let arrearsAmount = Number(data.arrearsAmount || 0);
    let arrearAllocations = Array.isArray(data.arrearAllocations) ? data.arrearAllocations : [];
    if (data.studentId) {
      const prevChallans = await ExtraChallan.find({
        studentId: data.studentId,
        status: { $in: ['PENDING', 'PARTIAL', 'OVERDUE'] }
      }).sort({ createdAt: 1 });

      if (arrearAllocations.length === 0) {
        arrearsAmount = 0;
        for (const pc of prevChallans) {
          const pcBalance = Math.max(0, (pc.totalAmount != null ? pc.totalAmount : pc.amount) - (pc.paidAmount || 0));
          if (pcBalance > 0) {
            arrearsAmount += pcBalance;
            arrearAllocations.push({
              sourceChallanId: pc._id,
              sourceChallanNo: pc.challanNo,
              amountCarriedForward: pcBalance,
              amountSettled: 0
            });
          }
        }
      } else {
        if (arrearsAmount === 0 && arrearAllocations.length > 0) {
          arrearsAmount = arrearAllocations.reduce((sum, a) => sum + (Number(a.amountCarriedForward) || 0), 0);
        }
      }
    }
    data.arrearsAmount = arrearsAmount;
    data.arrearAllocations = arrearAllocations;
    data.supersedes = arrearAllocations.map(a => a.sourceChallanId).filter(Boolean);
    data.totalAmount = Math.max(0, (data.amount || 0) + arrearsAmount + Number(data.lateFeeFine || 0) - discount);
    
    const createdChallan = await ExtraChallan.create(data);

    if (arrearAllocations.length > 0) {
      const sourceIds = arrearAllocations.map(a => a.sourceChallanId).filter(Boolean);
      if (sourceIds.length > 0) {
        await ExtraChallan.updateMany(
          { _id: { $in: sourceIds } },
          {
            $set: {
              status: 'SUPERSEDED',
              supersededBy: createdChallan._id,
              supersededByChallanNo: createdChallan.challanNo,
            }
          }
        );
      }
    }
    return createdChallan;
  }

  async updateExtraChallan(id, data) {
    const challan = await ExtraChallan.findById(id);
    if (!challan) throw new Error('Challan not found');

    const paid = Number(challan.paidAmount || 0);
    const isLocked = ['PAID', 'SETTLED', 'VOID', 'SUPERSEDED'].includes((challan.status || '').toUpperCase()) ||
      (paid >= Number(challan.totalAmount || 0) && Number(challan.totalAmount || 0) > 0);
    if (isLocked) {
      throw new Error('Challan is locked (PAID, SETTLED, or SUPERSEDED) and cannot be updated');
    }

    if (paid > 0 && data.discount !== undefined && Number(data.discount) !== Number(challan.discount || 0)) {
      throw new Error('Cannot add or modify discount on a challan that has already received direct payment');
    }

    if (Array.isArray(data.heads)) {
      data.heads = data.heads.map(h => ({
        headId: (h.headId && mongoose.Types.ObjectId.isValid(h.headId)) ? h.headId : undefined,
        name: h.headName || h.name || 'Fee Head',
        amount: Number(h.amount || 0)
      })).filter(h => h.name && h.amount > 0);
      data.amount = data.heads.reduce((sum, h) => sum + h.amount, 0);
    } else if (data.amount !== undefined) {
      data.amount = Number(data.amount || 0);
    } else {
      data.amount = Number(challan.amount || 0);
    }

    const discount = data.discount !== undefined ? Number(data.discount || 0) : Number(challan.discount || 0);
    // Stop incrementing late fee fine when partial paid (direct)
    const lateFine = paid > 0 ? Number(challan.lateFeeFine || 0) : (data.lateFeeFine !== undefined ? Number(data.lateFeeFine || 0) : Number(challan.lateFeeFine || 0));
    const arrears = data.arrearsAmount !== undefined ? Number(data.arrearsAmount || 0) : Number(challan.arrearsAmount || 0);
    data.discount = discount;
    data.lateFeeFine = lateFine;
    data.arrearsAmount = arrears;
    data.totalAmount = Math.max(0, data.amount + arrears + lateFine - discount);

    if (paid > 0 && data.totalAmount < paid) {
      throw new Error(`Total amount (PKR ${data.totalAmount}) cannot be less than already paid amount (PKR ${paid})`);
    }

    if (paid >= data.totalAmount && data.totalAmount > 0) {
      data.status = 'PAID';
    } else if (paid > 0) {
      data.status = 'PARTIAL';
    } else if (lateFine > 0) {
      data.status = 'OVERDUE';
    } else {
      data.status = 'PENDING';
    }

    // Challans already on the item-level flow keep their items in step (refused if a paid head would be dropped)
    const merged = { ...challan.toObject(), ...data };
    return feePayment.runAtomically(async (session) => {
      await extraPayment.syncExtraLinesAfterEdit(merged, { session });
      return ExtraChallan.findByIdAndUpdate(id, data, { new: true, session });
    });
  }

  async deleteExtraChallan(id, userId) {
    const challan = await ExtraChallan.findById(id);
    if (!challan) return null;
    if (await ExtraFeePayment.exists({ status: 'POSTED', $or: [{ challanId: challan._id }, { 'allocations.challanId': challan._id }] })) {
      const err = new Error(`Extra challan ${challan.challanNo} has payments. Reverse them before deleting the challan.`);
      err.statusCode = 409;
      throw err;
    }
    await ExtraChallanLine.deleteMany({ challanId: challan._id });

    try {
      const user = userId ? await User.findById(userId).select('name role') : null;
      const userName = user ? `${user.name} (${user.role})` : 'System';
      const challanNo = challan.challanNo || challan.challanNumber || '';

      const feeTxs = await WalletTransaction.find({
        challanId: challan._id,
        amount: { $gt: 0 },
      });

      if (feeTxs.length > 0) {
        for (const tx of feeTxs) {
          const targetWalletId = tx.destinationWallet || challan.walletId;
          if (targetWalletId) {
            const wallet = await Wallet.findById(targetWalletId);
            if (wallet) {
              const txAmt = Number(tx.amount || 0);
              wallet.currentBalance = (Number(wallet.currentBalance) || 0) - txAmt;
              await wallet.save();

              await WalletTransaction.create({
                transactionType: 'FEE',
                category: 'FEE',
                destinationWallet: wallet._id,
                amount: -Math.abs(txAmt),
                date: new Date().toISOString().split('T')[0],
                month: tx.month || challan.month || '',
                referenceNo: `REV-${tx.referenceNo || challanNo || challan._id}`,
                challanId: challan._id,
                challanNumber: challanNo || tx.challanNumber || '',
                studentName: tx.studentName || challan.studentName || '',
                rollNumber: tx.rollNumber || challan.rollNumber || '',
                sourceCategory: 'FEE_REVERSAL',
                sourceModule: 'Extra Challan',
                paymentMode: tx.paymentMode || 'Reversal',
                description: `Reversal: Extra Challan #${challanNo || tx.referenceNo} deleted - fee reversed from ${wallet.name}`,
                performedBy: userId || null,
                performedByName: userName,
                balanceAfterDestination: wallet.currentBalance,
                isReversal: true,
              });
            }
          }
        }
      } else if (challan.walletId && Number(challan.paidAmount || 0) > 0) {
        const wallet = await Wallet.findById(challan.walletId);
        if (wallet) {
          const paidAmt = Number(challan.paidAmount || 0);
          wallet.currentBalance = (Number(wallet.currentBalance) || 0) - paidAmt;
          await wallet.save();

          await WalletTransaction.create({
            transactionType: 'FEE',
            category: 'FEE',
            destinationWallet: wallet._id,
            amount: -Math.abs(paidAmt),
            date: new Date().toISOString().split('T')[0],
            month: challan.month || '',
            referenceNo: `REV-${challanNo || challan._id}`,
            challanId: challan._id,
            challanNumber: challanNo,
            studentName: challan.studentName || '',
            rollNumber: challan.rollNumber || '',
            sourceCategory: 'FEE_REVERSAL',
            sourceModule: 'Extra Challan',
            paymentMode: challan.paymentMode || 'Reversal',
            description: `Reversal: Extra Challan #${challanNo} deleted - fee reversed from ${wallet.name}`,
            performedBy: userId || null,
            performedByName: userName,
            balanceAfterDestination: wallet.currentBalance,
            isReversal: true,
          });
        }
      }
    } catch (wErr) {
      console.error('Error reverting wallet transactions on extra challan delete:', wErr);
    }

    // Clean up any receipts created for this extra challan
    await FeePaymentReceipt.deleteMany({ challanId: id });

    // Revert previous challans that were superseded by this deleted challan
    if (Array.isArray(challan.supersedes) && challan.supersedes.length > 0) {
      const supersededChallans = await ExtraChallan.find({ _id: { $in: challan.supersedes } });
      for (const sc of supersededChallans) {
        sc.supersededBy = undefined;
        sc.supersededByChallanNo = undefined;
        if (sc.status === 'SUPERSEDED') {
          sc.status = (Number(sc.paidAmount || 0) > 0) ? 'PARTIAL' : 'PENDING';
        }
        await sc.save();
      }
    }

    return ExtraChallan.findByIdAndDelete(id);
  }

  // Settings
  async getSettings() {
    let settings = await FeeSettings.findOne();
    if (!settings) {
      settings = await FeeSettings.create({});
    }
    const obj = settings.toObject();
    const rate = Number(obj.lateFeeRatePerDay ?? obj.lateFeeFinePerDay ?? 0);
    const absenteeRate = Number(obj.absenteeFinePerDay ?? 300);
    return {
      ...obj,
      lateFeeRatePerDay: rate,
      lateFeeFinePerDay: rate,
      absenteeFinePerDay: absenteeRate,
      extraChallanLateFee: Number(obj.extraChallanLateFee ?? 0),
      defaultDueDays: Number(obj.defaultDueDays ?? 10),
      challanPrefix: obj.challanPrefix || 'CH-',
      bankName: obj.bankName || 'United Bank Limited',
      accountNumber: obj.accountNumber || '',
      accountTitle: obj.accountTitle || 'Concordia College'
    };
  }

  async updateSettings(data, reqUser = null) {
    let settings = await FeeSettings.findOne();
    const oldAbsenteeRate = Number(settings?.absenteeFinePerDay ?? 300);
    const payload = { ...data };
    delete payload.paymentFlowV2; // v2 is the only flow; no switch
    if (payload.lateFeeRatePerDay !== undefined) {
      payload.lateFeeRatePerDay = Number(payload.lateFeeRatePerDay) || 0;
      payload.lateFeeFinePerDay = payload.lateFeeRatePerDay;
      try {
        await InstituteSettings.findOneAndUpdate({}, { lateFeeRatePerDay: payload.lateFeeRatePerDay });
      } catch (e) {
        console.error('Failed to sync InstituteSettings lateFeeRatePerDay:', e);
      }
    } else if (payload.lateFeeFinePerDay !== undefined) {
      payload.lateFeeFinePerDay = Number(payload.lateFeeFinePerDay) || 0;
      payload.lateFeeRatePerDay = payload.lateFeeFinePerDay;
      try {
        await InstituteSettings.findOneAndUpdate({}, { lateFeeRatePerDay: payload.lateFeeFinePerDay });
      } catch (e) {
        console.error('Failed to sync InstituteSettings lateFeeRatePerDay:', e);
      }
    }
    if (payload.absenteeFinePerDay !== undefined) {
      payload.absenteeFinePerDay = Number(payload.absenteeFinePerDay) || 0;
    }
    // Remove stale legacy field if passed
    delete payload.absenteeFinePerSubject;

    if (payload.extraChallanLateFee !== undefined) {
      payload.extraChallanLateFee = Number(payload.extraChallanLateFee) || 0;
    }
    if (payload.defaultDueDays !== undefined) {
      payload.defaultDueDays = Number(payload.defaultDueDays) || 10;
    }

    if (!settings) {
      settings = await FeeSettings.create(payload);
    } else {
      settings = await FeeSettings.findByIdAndUpdate(settings._id, payload, { returnDocument: 'after' });
    }
    const obj = settings.toObject();
    const rate = Number(obj.lateFeeRatePerDay ?? obj.lateFeeFinePerDay ?? 0);
    const absenteeRate = Number(obj.absenteeFinePerDay ?? 300);

    // Propagate updated absentee fine rate across all collectable challans (PENDING, PARTIAL, and unsettled SUPERSEDED)
    if (payload.absenteeFinePerDay !== undefined && absenteeRate !== oldAbsenteeRate) {
      try {
        await this.syncAbsenteeFineRateAcrossCollectableChallans(absenteeRate);
      } catch (syncErr) {
        console.error('Failed to propagate absentee fine rate update across collectable challans:', syncErr);
      }
    }

    return {
      ...obj,
      lateFeeRatePerDay: rate,
      lateFeeFinePerDay: rate,
      absenteeFinePerDay: absenteeRate,
      extraChallanLateFee: Number(obj.extraChallanLateFee ?? 0),
      defaultDueDays: Number(obj.defaultDueDays ?? 10),
      challanPrefix: obj.challanPrefix || 'CH-',
      bankName: obj.bankName || 'United Bank Limited',
      accountNumber: obj.accountNumber || '',
      accountTitle: obj.accountTitle || 'Concordia College'
    };
  }

  async syncAbsenteeFineRateAcrossCollectableChallans(newRate) {
    if (!Number.isFinite(newRate) || newRate < 0) return { updatedCount: 0 };

    const activeStudentIds = await getActiveStudentIds(Student).catch(() => []);
    if (activeStudentIds.length === 0) return { updatedCount: 0 };

    const monthNames = ["January","February","March","April","May","June","July","August","September","October","November","December"];

    const challans = await FeeChallan.find({
      studentId: { $in: activeStudentIds },
      status: { $in: ['PENDING', 'PARTIAL', 'SUPERSEDED'] },
      ...V2_FILTER
    }).lean();

    const allChallans = await FeeChallan.find({
      status: { $in: ['PAID', 'SETTLED', 'PENDING', 'PARTIAL', 'SUPERSEDED'] }
    }).select('_id status supersededBy challanNo arrearsAmount grossAmount netPayable totalAmount arrearAllocations').lean();
    const challanLookup = new Map(allChallans.map(c => [c._id.toString(), c]));

    const isSettledDownstream = (ch) => {
      if (['PAID', 'SETTLED'].includes(ch.status)) return true;
      if (ch.status !== 'SUPERSEDED') return false;
      let cur = ch.supersededBy;
      const seen = new Set([ch._id.toString()]);
      while (cur) {
        const curId = (cur._id || cur).toString();
        if (seen.has(curId)) break;
        seen.add(curId);
        const nextCh = challanLookup.get(curId) || cur;
        if (['PAID', 'SETTLED'].includes(nextCh.status)) return true;
        cur = nextCh.supersededBy;
      }
      return false;
    };

    let updatedCount = 0;

    for (const c of challans) {
      if (isSettledDownstream(c)) {
        continue;
      }

      const pInfo = getPreviousMonthInfo(c.month || (c.dueDate ? new Date(c.dueDate).toISOString().slice(0, 7) : ''));
      const prevMonthName = pInfo.prevMonthName;
      const prevMonthStr = pInfo.prevMonthStr;

      const distinctDates = await Attendance.distinct('date', {
        studentId: c.studentId,
        status: { $regex: /^absent$/i },
        date: { $regex: `^${prevMonthStr}` }
      });

      const count = distinctDates.length;
      const newFine = count * newRate;

      const currentHeads = c.challanHeads || [];
      const nonAbsenteeHeads = currentHeads.filter(h => !/^absentee fine/i.test(h.name || ''));
      const updatedHeads = [...nonAbsenteeHeads];

      if (count > 0 && newFine > 0) {
        const dayWord = count === 1 ? 'day' : 'days';
        updatedHeads.push({
          name: `Absentee Fine (${count} ${dayWord} absent in ${prevMonthName})`,
          category: 'custom',
          amount: newFine,
          isCustom: true,
          appliedAt: new Date()
        });
      }

      const headsAmount = updatedHeads.reduce((sum, h) => sum + (Number(h.amount) || 0), 0);
      const basePayable = Number(c.basePayable || c.amount || 0);
      const arrearsAmount = Number(c.arrearsAmount || 0);
      const lateFeeAmount = Number(c.lateFeeAmount || c.fineAmount || 0);
      const discountAmount = Number(c.discountAmount || c.discount || 0);
      const grossAmount = basePayable + arrearsAmount + headsAmount + lateFeeAmount;
      const netBeforeAdvance = Math.max(0, grossAmount - discountAmount);

      let advanceApplied = Number(c.advanceApplied || 0);
      if (advanceApplied > netBeforeAdvance) {
        const creditDiff = advanceApplied - netBeforeAdvance;
        advanceApplied = netBeforeAdvance;
        const srcChNo = c.advanceAllocations?.[0]?.sourceChallanNo;
        if (srcChNo) {
          await StudentCreditLedger.updateOne(
            { studentId: c.studentId, sourceChallanNo: srcChNo },
            { $inc: { remainingAmount: creditDiff }, $set: { status: 'AVAILABLE' } }
          );
        }
      }

      const oldNetPayable = Number(c.netPayable || c.totalAmount || 0);
      const netPayable = Math.max(0, netBeforeAdvance - advanceApplied);
      const paidAmount = Number(c.paidAmount || 0);

      await FeeChallan.updateOne(
        { _id: c._id },
        {
          $set: {
            absenteeCount: count,
            absenteeFineAmount: newFine,
            absenteeRate: newRate,
            absenteeMonth: count > 0 ? prevMonthName : '',
            challanHeads: updatedHeads,
            selectedHeads: updatedHeads.map(h => ({
              name: h.name,
              amount: Number(h.amount) || 0,
              category: h.category || 'custom',
              isCustom: h.isCustom !== undefined ? h.isCustom : true,
              type: 'additional',
              isSelected: true
            })),
            headsAmount,
            grossAmount,
            advanceApplied,
            netPayable,
            totalAmount: netPayable
          }
        }
      );

      if (c.studentId && c.installmentNumber) {
        await Student.updateOne(
          { _id: c.studentId, 'installments.installmentNumber': c.installmentNumber },
          {
            $set: {
              'installments.$.pendingAmount': Math.max(0, netPayable - paidAmount),
              'installments.$.totalAmount': netPayable
            }
          }
        );
      }

      if (c.status === 'SUPERSEDED' && c.supersededBy) {
        const diff = netPayable - oldNetPayable;
        if (diff !== 0) {
          const downCh = await FeeChallan.findById(c.supersededBy).lean();
          if (downCh && !['PAID', 'SETTLED'].includes(downCh.status)) {
            const newDownArrears = Math.max(0, (Number(downCh.arrearsAmount) || 0) + diff);
            const newDownGross = (Number(downCh.basePayable || downCh.amount || 0)) + newDownArrears + (Number(downCh.headsAmount) || 0) + (Number(downCh.lateFeeAmount || downCh.fineAmount) || 0);
            const downDiscount = Number(downCh.discountAmount || downCh.discount || 0);
            const newDownNetBeforeAdv = Math.max(0, newDownGross - downDiscount);
            const newDownNetPayable = Math.max(0, newDownNetBeforeAdv - (Number(downCh.advanceApplied) || 0));

            const updatedAlloc = (downCh.arrearAllocations || []).map(a => {
              if (a.sourceChallanId && a.sourceChallanId.toString() === c._id.toString()) {
                return {
                  ...a,
                  amountCarriedForward: Math.max(0, (Number(a.amountCarriedForward) || 0) + diff),
                  originalDueAmount: Math.max(0, (Number(a.originalDueAmount) || 0) + diff)
                };
              }
              return a;
            });

            await FeeChallan.updateOne(
              { _id: downCh._id, ...V2_FILTER },
              {
                $set: {
                  arrearsAmount: newDownArrears,
                  grossAmount: newDownGross,
                  netPayable: newDownNetPayable,
                  totalAmount: newDownNetPayable,
                  arrearAllocations: updatedAlloc
                }
              }
            );

            if (downCh.studentId && downCh.installmentNumber) {
              await Student.updateOne(
                { _id: downCh.studentId, 'installments.installmentNumber': downCh.installmentNumber },
                {
                  $set: {
                    'installments.$.pendingAmount': Math.max(0, newDownNetPayable - (Number(downCh.paidAmount) || 0)),
                    'installments.$.totalAmount': newDownNetPayable
                  }
                }
              );
            }
          }
        }
      }

      updatedCount++;
    }

    return { updatedCount };
  }

  async syncStudentAbsenteeFineForMonth(studentIds, dateStr) {
    if (!studentIds || !dateStr) return;
    const rawIdList = (Array.isArray(studentIds) ? studentIds : [studentIds])
      .map(id => id instanceof mongoose.Types.ObjectId ? id : new mongoose.Types.ObjectId(String(id)));
    const sIdList = await Student.find(withActiveStudentFilter({ _id: { $in: rawIdList } })).distinct('_id');
    if (sIdList.length === 0) return;

    const dateMonthStr = String(dateStr).slice(0, 7);
    const monthNames = ["January","February","March","April","May","June","July","August","September","October","November","December"];
    const [y, m] = dateMonthStr.split('-').map(Number);
    if (!y || !m) return;

    const targetMonthName = monthNames[m - 1];
    const nextDate = new Date(y, m, 1);
    const nextMonthName = monthNames[nextDate.getMonth()];

    const settings = await this.getSettings().catch(() => null);
    const defaultRate = Number(settings?.absenteeFinePerDay || 300);

    for (const studentId of sIdList) {
      const challan = await FeeChallan.findOne({
        studentId,
        status: { $in: ['PENDING', 'PARTIAL', 'SUPERSEDED'] },
        ...V2_FILTER,
        $or: [
          { absenteeMonth: { $regex: new RegExp(`^${targetMonthName}$`, 'i') } },
          { month: { $regex: new RegExp(`^${nextMonthName}$`, 'i') } }
        ]
      }).sort({ createdAt: -1 });

      if (!challan) continue;

      const distinctDates = await Attendance.distinct('date', {
        studentId,
        status: { $regex: /^absent$/i },
        date: { $regex: `^${dateMonthStr}` }
      });

      const count = distinctDates.length;
      const rate = Number(challan.absenteeRate || defaultRate);
      const newFine = count * rate;

      const currentHeads = challan.challanHeads || [];
      const nonAbsenteeHeads = currentHeads.filter(h => !/^absentee fine/i.test(h.name || ''));
      const updatedHeads = [...nonAbsenteeHeads];

      if (count > 0 && newFine > 0) {
        const dayWord = count === 1 ? 'day' : 'days';
        updatedHeads.push({
          name: `Absentee Fine (${count} ${dayWord} absent in ${targetMonthName})`,
          category: 'custom',
          amount: newFine,
          isCustom: true,
          appliedAt: new Date()
        });
      }

      const headsAmount = updatedHeads.reduce((sum, h) => sum + (Number(h.amount) || 0), 0);
      const basePayable = Number(challan.basePayable || challan.amount || 0);
      const arrearsAmount = Number(challan.arrearsAmount || 0);
      const lateFeeAmount = Number(challan.lateFeeAmount || challan.fineAmount || 0);
      const discountAmount = Number(challan.discountAmount || challan.discount || 0);
      const grossAmount = basePayable + arrearsAmount + headsAmount + lateFeeAmount;
      const netBeforeAdvance = Math.max(0, grossAmount - discountAmount);

      let advanceApplied = Number(challan.advanceApplied || 0);
      if (advanceApplied > netBeforeAdvance) {
        const creditDiff = advanceApplied - netBeforeAdvance;
        advanceApplied = netBeforeAdvance;
        const srcChNo = challan.advanceAllocations?.[0]?.sourceChallanNo;
        if (srcChNo) {
          await StudentCreditLedger.updateOne(
            { studentId, sourceChallanNo: srcChNo },
            { $inc: { remainingAmount: creditDiff }, $set: { status: 'AVAILABLE' } }
          );
        }
      }

      const netPayable = Math.max(0, netBeforeAdvance - advanceApplied);
      const paidAmount = Number(challan.paidAmount || 0);
      const oldNetPayable = Number(challan.netPayable || challan.totalAmount || 0);
      const diff = netPayable - oldNetPayable;

      await FeeChallan.updateOne(
        { _id: challan._id },
        {
          $set: {
            absenteeCount: count,
            absenteeFineAmount: newFine,
            absenteeRate: rate,
            absenteeMonth: count > 0 ? targetMonthName : '',
            challanHeads: updatedHeads,
            selectedHeads: updatedHeads.map(h => ({
              name: h.name,
              amount: Number(h.amount) || 0,
              category: h.category || 'custom',
              isCustom: h.isCustom !== undefined ? h.isCustom : true,
              type: 'additional',
              isSelected: true
            })),
            headsAmount,
            grossAmount,
            advanceApplied,
            netPayable,
            totalAmount: netPayable
          }
        }
      );

      if (challan.installmentNumber) {
        await Student.updateOne(
          { _id: studentId, 'installments.installmentNumber': challan.installmentNumber },
          {
            $set: {
              'installments.$.pendingAmount': Math.max(0, netPayable - paidAmount),
              'installments.$.totalAmount': netPayable
            }
          }
        );
      }

      if (challan.status === 'SUPERSEDED' && challan.supersededBy && Math.abs(diff) > 0.01) {
        const downCh = await FeeChallan.findById(challan.supersededBy).lean();
        if (downCh && !['PAID', 'SETTLED'].includes(downCh.status)) {
          const newDownArrears = Math.max(0, (Number(downCh.arrearsAmount) || 0) + diff);
          const newDownGross = (Number(downCh.basePayable || downCh.amount || 0)) + newDownArrears + (Number(downCh.headsAmount) || 0) + (Number(downCh.lateFeeAmount || downCh.fineAmount) || 0);
          const downDiscount = Number(downCh.discountAmount || downCh.discount || 0);
          const newDownNetBeforeAdv = Math.max(0, newDownGross - downDiscount);
          const newDownNetPayable = Math.max(0, newDownNetBeforeAdv - (Number(downCh.advanceApplied) || 0));

          const updatedAlloc = (downCh.arrearAllocations || []).map(a => {
            if (a.sourceChallanId && a.sourceChallanId.toString() === challan._id.toString()) {
              return {
                ...a,
                amountCarriedForward: Math.max(0, (Number(a.amountCarriedForward) || 0) + diff),
                originalDueAmount: Math.max(0, (Number(a.originalDueAmount) || 0) + diff)
              };
            }
            return a;
          });

          await FeeChallan.updateOne(
            { _id: downCh._id, ...V2_FILTER },
            {
              $set: {
                arrearsAmount: newDownArrears,
                grossAmount: newDownGross,
                netPayable: newDownNetPayable,
                totalAmount: newDownNetPayable,
                arrearAllocations: updatedAlloc
              }
            }
          );

          if (downCh.studentId && downCh.installmentNumber) {
            await Student.updateOne(
              { _id: downCh.studentId, 'installments.installmentNumber': downCh.installmentNumber },
              {
                $set: {
                  'installments.$.pendingAmount': Math.max(0, newDownNetPayable - (Number(downCh.paidAmount) || 0)),
                  'installments.$.totalAmount': newDownNetPayable
                }
              }
            );
          }
        }
      }
    }
  }

  // Reports
  _buildFeeReportFilters(filters = {}) {
    const { sessionId, type, dateFrom, dateTo, period, groupBy } = filters;
    const sessionMatch = {};
    const studentSessionMatch = {};

    if (sessionId && sessionId !== 'all') {
      try {
        const sId = new mongoose.Types.ObjectId(sessionId);
        sessionMatch.sessionId = sId;
        studentSessionMatch.$or = [
          { sessionId: sId },
          { 'academicRecords.sessionId': sId },
          { 'installments.sessionId': sId }
        ];
      } catch (e) {
        // Ignore invalid ObjectId
      }
    }

    return {
      sessionId: (sessionId && sessionId !== 'all') ? sessionId : null,
      type: type || 'all',
      dateFrom,
      dateTo,
      period: period || groupBy || 'month',
      sessionMatch,
      studentSessionMatch
    };
  }

  /**
   * Month-wise Fee Summary report (Fee Management > Reports > Fee Summary).
   * All money figures come from the shared fee-calculation engines (reports/fee-calculations).
   * Filters: sessionId, month (comma list), programId, classId, sectionId, status (comma list).
   * Program / class use the challan's own (historical) class; section uses the student's current section.
   */
  async getMonthWiseFeeSummary(filters = {}) {
    const query = {};
    applyMultiIdFilter(query, 'sessionId', filters.sessionId);
    applyMultiStringFilter(query, 'month', filters.month);
    applyMultiStringFilter(query, 'status', filters.status);

    const programIds = toObjectIds(filters.programId);
    const classIds = toObjectIds(filters.classId);
    if (programIds.length > 0) {
      const programClassIds = await Class.find({ programId: { $in: programIds } }).distinct('_id');
      const allowed = classIds.length > 0
        ? classIds.filter(id => programClassIds.some(p => p.equals(id)))
        : programClassIds;
      query.classId = { $in: allowed };
    } else if (classIds.length > 0) {
      query.classId = { $in: classIds };
    }
    const sectionIds = toObjectIds(filters.sectionId);
    if (sectionIds.length > 0) {
      query.studentId = { $in: await Student.find({ sectionId: { $in: sectionIds } }).distinct('_id') };
    }

    const [challans, activeIds, feeHeads] = await Promise.all([
      FeeChallan.find(query)
        .populate({ path: 'studentId', select: '_id status passedOut isScholarship100 sectionId', populate: { path: 'sectionId', select: '_id name' } })
        .populate({ path: 'classId', select: '_id name programId', populate: { path: 'programId', select: '_id name' } })
        .lean(),
      getActiveStudentIds(Student),
      FeeHead.find({ isTuition: { $ne: true } }).select('name').sort({ name: 1 }).lean(),
    ]);

    const groupBy = ['program', 'class', 'section'].includes(filters.groupBy) ? filters.groupBy : 'class';
    // Item-level amounts (payment flow v2 items; older challans' money placed into items in the same order)
    const linesById = await loadChallanLines(challans, { FeeChallanLine, FeeHead });
    const { components, totals, groups, problems } = summarizeChallanLines(challans, linesById, {
      feeHeads,
      groupBy,
      activeStudentSet: new Set(activeIds.map(String)),
    });

    return {
      filters: {
        sessionId: filters.sessionId || 'all',
        month: filters.month || 'all',
        status: filters.status || 'all',
        groupBy,
      },
      components,
      totals,
      groups,
      problems,
    };
  }

  async getFeeReportSummary(filters = {}) {
    const { sessionId, type, dateFrom, dateTo, sessionMatch, studentSessionMatch } = this._buildFeeReportFilters(filters);

    let sessionStudentIds = [];
    if (sessionId) {
      sessionStudentIds = await Student.find(studentSessionMatch).distinct('_id').catch(() => []);
    }

    const challanFilter = {};
    if (sessionId) {
      challanFilter.$or = [
        { sessionId: sessionMatch.sessionId },
        { studentId: { $in: sessionStudentIds } }
      ];
    }

    const extraFilter = {};
    if (sessionId) {
      extraFilter.studentId = { $in: sessionStudentIds };
    }

    const hostelFilter = {};
    if (sessionId) {
      hostelFilter.$or = [
        { sessionId: sessionMatch.sessionId },
        { studentId: { $in: sessionStudentIds } }
      ];
    }

    const [challans, extraChallans, hostelChallans, rawActiveIds] = await Promise.all([
      FeeChallan.find(challanFilter).lean().catch(() => []),
      ExtraChallan.find(extraFilter).lean().catch(() => []),
      HostelChallan.find(hostelFilter).lean().catch(() => []),
      getActiveStudentIds(Student).catch(() => [])
    ]);

    const activeStudentSet = new Set((rawActiveIds || []).map(id => id.toString()));

    const hasDateFilter = Boolean(dateFrom || dateTo);
    const fromTime = dateFrom ? new Date(dateFrom).getTime() : -Infinity;
    const toTime = dateTo ? new Date(dateTo).setHours(23, 59, 59, 999) : Infinity;

    const matchesDate = (item) => {
      if (!hasDateFilter) return true;
      const d = item.paidDate ? new Date(item.paidDate).getTime() : (item.updatedAt ? new Date(item.updatedAt).getTime() : null);
      if (!d) return false;
      return d >= fromTime && d <= toTime;
    };

    const regularAncestorIds = resolveAncestorChallanIds(challans);
    const extraAncestorIds = resolveExtraAncestorIds(extraChallans);
    const hostelAncestorIds = resolveAncestorChallanIds(hostelChallans);

    let regularCollected = 0;
    let regularPending = 0;
    for (const c of challans) {
      if (c.status === 'VOID') continue;
      const paid = Number(c.paidAmount || 0);
      const isScholarship100 = Boolean(
        c.isScholarship100 === true ||
        c.isScholarship100 === 'true' ||
        String(c.scholarshipCategory || '').toLowerCase().includes('100%') ||
        (c.studentId && typeof c.studentId === 'object' && (c.studentId.isScholarship100 === true || c.studentId.isScholarship100 === 'true'))
      );
      const total = isScholarship100 ? 0 : Number(c.netPayable ?? c.totalAmount ?? c.amount ?? 0);
      if (paid > 0 && matchesDate(c)) {
        regularCollected += paid;
      }
      const sId = (c.studentId?._id || c.studentId || '').toString();
      const isInactive = !sId || !activeStudentSet.has(sId);
      const isAncestor = regularAncestorIds.has(String(c._id));
      if (!['PAID', 'SETTLED'].includes(c.status) && !isAncestor && !isInactive && !isScholarship100) {
        regularPending += Math.max(0, total - paid);
      }
    }

    let extraCollected = 0;
    let extraPending = 0;
    for (const ec of extraChallans) {
      if (ec.status === 'VOID') continue;
      const paid = Number(ec.paidAmount || 0);
      const total = Number(ec.netPayable ?? ec.totalAmount ?? ec.amount ?? 0);
      if (paid > 0 && matchesDate(ec)) {
        extraCollected += paid;
      }
      const sId = (ec.studentId?._id || ec.studentId || '').toString();
      const isInactive = !sId || !activeStudentSet.has(sId);
      const isAncestor = extraAncestorIds.has(String(ec._id));
      if (ec.status !== 'PAID' && !isAncestor && !isInactive) {
        extraPending += Math.max(0, total - paid);
      }
    }

    let hostelCollected = 0;
    let hostelPending = 0;
    for (const hc of hostelChallans) {
      if (hc.status === 'VOID') continue;
      const paid = Number(hc.paidAmount || 0);
      const total = Number(hc.netPayable ?? hc.totalAmount ?? hc.amount ?? hc.hostelFee ?? 0);
      if (paid > 0 && matchesDate(hc)) {
        hostelCollected += paid;
      }
      const sId = (hc.studentId?._id || hc.studentId || '').toString();
      const isInactive = Boolean(sId) && !activeStudentSet.has(sId);
      const isAncestor = hostelAncestorIds.has(String(hc._id));
      if (!['PAID', 'SETTLED'].includes(hc.status) && !isAncestor && !isInactive) {
        hostelPending += Math.max(0, total - paid);
      }
    }

    let totalRevenue = 0;
    let totalOutstanding = 0;

    if (type === 'installment') {
      totalRevenue = regularCollected;
      totalOutstanding = regularPending;
    } else if (type === 'extra') {
      totalRevenue = extraCollected;
      totalOutstanding = extraPending;
    } else {
      totalRevenue = regularCollected + extraCollected + hostelCollected;
      totalOutstanding = regularPending + extraPending + hostelPending;
    }

    const totalExpected = totalRevenue + totalOutstanding;
    const collectionRate = totalExpected > 0 ? Math.round((totalRevenue / totalExpected) * 100) : 0;

    return {
      totalRevenue,
      totalOutstanding,
      regularRevenue: regularCollected,
      extraRevenue: extraCollected,
      hostelRevenue: hostelCollected,
      installmentOutstanding: regularPending,
      extraOutstanding: extraPending,
      hostelOutstanding: hostelPending,
      collectionRate
    };
  }

  async getRevenueOverTime(filters = {}) {
    const { sessionId, sessionMatch, studentSessionMatch } = this._buildFeeReportFilters(filters);

    let sessionStudentIds = [];
    if (sessionId) {
      sessionStudentIds = await Student.find(studentSessionMatch).distinct('_id').catch(() => []);
    }

    const challanFilter = {
      status: { $in: ['PAID', 'PARTIAL', 'SETTLED'] },
      paidAmount: { $gt: 0 },
    };
    if (sessionId) {
      challanFilter.$or = [
        { sessionId: sessionMatch.sessionId },
        { studentId: { $in: sessionStudentIds } }
      ];
    }

    const extraFilter = {
      status: { $in: ['PAID', 'PARTIAL'] },
      paidAmount: { $gt: 0 },
    };
    if (sessionId) {
      extraFilter.studentId = { $in: sessionStudentIds };
    }

    const [challans, extraChallans] = await Promise.all([
      FeeChallan.find(challanFilter).select('paidAmount paidDate updatedAt createdAt').lean().catch(() => []),
      ExtraChallan.find(extraFilter).select('paidAmount paidDate updatedAt createdAt').lean().catch(() => []),
    ]);

    // Build default past 12 months map: "YYYY-MM"
    const monthMap = {};
    const now = new Date();
    for (let i = 11; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      monthMap[key] = { name: key, installment: 0, extra: 0, value: 0 };
    }

    const getMonthKey = (item) => {
      const d = item.paidDate ? new Date(item.paidDate) : (item.updatedAt ? new Date(item.updatedAt) : (item.createdAt ? new Date(item.createdAt) : null));
      if (!d || isNaN(d.getTime())) return null;
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    };

    for (const c of challans) {
      const k = getMonthKey(c);
      if (!k) continue;
      if (!monthMap[k]) {
        monthMap[k] = { name: k, installment: 0, extra: 0, value: 0 };
      }
      const paid = Number(c.paidAmount || 0);
      monthMap[k].installment += paid;
      monthMap[k].value += paid;
    }

    for (const ec of extraChallans) {
      const k = getMonthKey(ec);
      if (!k) continue;
      if (!monthMap[k]) {
        monthMap[k] = { name: k, installment: 0, extra: 0, value: 0 };
      }
      const paid = Number(ec.paidAmount || 0);
      monthMap[k].extra += paid;
      monthMap[k].value += paid;
    }

    return Object.keys(monthMap).sort().map(k => monthMap[k]);
  }

  async getClassStats(filters = {}) {
    const { sessionId, sessionMatch, studentSessionMatch } = this._buildFeeReportFilters(filters);

    let sessionStudentFilter = {};
    if (sessionId) {
      sessionStudentFilter = studentSessionMatch;
    }

    // 1. Fetch classes with their program (Program -> Class relationship)
    const allClasses = await Class.find().populate('programId').lean().catch(() => []);

    // 2. Fetch active students matching session filter for enrollment & outstanding dues,
    //    and all session students if session-filtered so historical collections stay accurate.
    const [students, sessionAllStudentIds] = await Promise.all([
      Student.find(withActiveStudentFilter(sessionStudentFilter))
        .select('_id classId programId sectionId')
        .populate('programId', 'name')
        .lean()
        .catch(() => []),
      sessionId
        ? Student.find(studentSessionMatch).distinct('_id').catch(() => [])
        : Promise.resolve([])
    ]);

    const activeStudentSet = new Set(students.map(s => s._id.toString()));

    // Map active student to classId and programName
    const studentClassMap = new Map();
    const studentProgramMap = new Map();
    for (const s of students) {
      if (s.classId) {
        studentClassMap.set(s._id.toString(), s.classId.toString());
      }
      if (s.programId?.name) {
        studentProgramMap.set(s._id.toString(), s.programId.name);
      }
    }

    // 3. Fetch FeeChallan & ExtraChallan
    const challanFilter = {
      status: { $nin: ['VOID', 'SUPERSEDED'] }
    };
    if (sessionId) {
      challanFilter.$or = [
        { sessionId: sessionMatch.sessionId },
        { studentId: { $in: sessionAllStudentIds } }
      ];
    }

    const extraFilter = {
      status: { $nin: ['VOID', 'SUPERSEDED'] }
    };
    if (sessionId) {
      extraFilter.studentId = { $in: sessionAllStudentIds };
    }

    const [challans, extraChallans] = await Promise.all([
      FeeChallan.find(challanFilter).lean().catch(() => []),
      ExtraChallan.find(extraFilter).lean().catch(() => []),
    ]);

    // 4. Map per class
    const classStatsMap = new Map();

    for (const c of allClasses) {
      const cId = c._id.toString();
      classStatsMap.set(cId, {
        classId: cId,
        className: c.name,
        programName: c.programId?.name || 'General',
        collected: 0,
        outstanding: 0,
        totalStudents: 0
      });
    }

    // Count students per class
    for (const s of students) {
      if (s.classId) {
        const cId = s.classId.toString();
        const stat = classStatsMap.get(cId);
        if (stat) {
          stat.totalStudents++;
        }
      }
    }

    // Aggregate FeeChallan amounts
    for (const c of challans) {
      const cId = (c.classId ? c.classId.toString() : null) || (c.studentId ? studentClassMap.get(c.studentId.toString()) : null);
      if (!cId) continue;

      let stat = classStatsMap.get(cId);
      if (!stat) {
        const pName = (c.studentId ? studentProgramMap.get(c.studentId.toString()) : '') || 'General';
        stat = {
          classId: cId,
          className: 'Class',
          programName: pName,
          collected: 0,
          outstanding: 0,
          totalStudents: 0
        };
        classStatsMap.set(cId, stat);
      }

      const paid = Number(c.paidAmount || 0);
      const total = Number(c.totalAmount || c.netPayable || c.amount || 0);
      stat.collected += paid;

      const sIdStr = c.studentId ? c.studentId.toString() : '';
      if (!['PAID', 'SETTLED'].includes(c.status) && sIdStr && activeStudentSet.has(sIdStr)) {
        stat.outstanding += Math.max(0, total - paid);
      }
    }

    // Aggregate ExtraChallan amounts
    for (const ec of extraChallans) {
      const cId = ec.studentId ? studentClassMap.get(ec.studentId.toString()) : null;
      if (!cId) continue;

      let stat = classStatsMap.get(cId);
      if (!stat) {
        const pName = (ec.studentId ? studentProgramMap.get(ec.studentId.toString()) : '') || 'General';
        stat = {
          classId: cId,
          className: 'Class',
          programName: pName,
          collected: 0,
          outstanding: 0,
          totalStudents: 0
        };
        classStatsMap.set(cId, stat);
      }

      const paid = Number(ec.paidAmount || 0);
      const total = Number(ec.totalAmount || ec.amount || 0);
      stat.collected += paid;

      const sIdStr = ec.studentId ? ec.studentId.toString() : '';
      if (ec.status !== 'PAID' && sIdStr && activeStudentSet.has(sIdStr)) {
        stat.outstanding += Math.max(0, total - paid);
      }
    }

    return Array.from(classStatsMap.values()).map(item => ({
      ...item,
      collected: Math.round(item.collected),
      outstanding: Math.round(item.outstanding)
    }));
  }

  async getFeeReportsAnalytics(filters = {}) {
    const [summary, timeline, classComparison] = await Promise.all([
      this.getFeeReportSummary(filters),
      this.getRevenueOverTime(filters),
      this.getClassStats(filters),
    ]);

    return {
      summary,
      timeline,
      classComparison,
      // Backward compatibility fields
      totalCollected: summary.totalRevenue,
      totalPending: summary.totalOutstanding,
      recentChallans: await FeeChallan.find().sort({ createdAt: -1 }).limit(10).lean().catch(() => [])
    };
  }

  async getAnalytics(filters = {}) {
    return this.getFeeReportsAnalytics(filters);
  }

  // Optimized Lean Report API for Student Installment Reports
  async getStudentInstallmentReport(filters = {}) {
    const andConditions = [];
    if (filters.status && filters.status !== 'all') {
      andConditions.push(buildStudentStatusCondition(filters.status));
    } else if (filters.status !== 'all') {
      andConditions.push(ACTIVE_STUDENT_FILTER);
    }

    const query = {};
    if (filters.studentId) {
      query._id = filters.studentId;
    }

    if (filters.programId && filters.programId !== 'all') {
      const pIds = Array.isArray(filters.programId)
        ? filters.programId
        : String(filters.programId).split(',').map(s => s.trim()).filter(Boolean);
      if (pIds.length === 1) query.programId = pIds[0];
      else if (pIds.length > 1) query.programId = { $in: pIds };
    }

    if (filters.classId && filters.classId !== 'all') {
      const cIds = Array.isArray(filters.classId)
        ? filters.classId
        : String(filters.classId).split(',').map(s => s.trim()).filter(Boolean);
      if (cIds.length === 1) query.classId = cIds[0];
      else if (cIds.length > 1) query.classId = { $in: cIds };
    }

    if (filters.sectionId && filters.sectionId !== 'all') {
      const sIds = Array.isArray(filters.sectionId)
        ? filters.sectionId
        : String(filters.sectionId).split(',').map(s => s.trim()).filter(Boolean);
      if (sIds.length === 1) query.sectionId = sIds[0];
      else if (sIds.length > 1) query.sectionId = { $in: sIds };
    }

    if (filters.sessionId && filters.sessionId !== 'all') {
      const sessIds = Array.isArray(filters.sessionId)
        ? filters.sessionId
        : String(filters.sessionId).split(',').map(s => s.trim()).filter(Boolean);
      if (sessIds.length === 1) query.sessionId = sessIds[0];
      else if (sessIds.length > 1) query.sessionId = { $in: sessIds };
    }

    const search = (filters.search || filters.searchQuery || '').trim();
    if (search) {
      const searchCond = buildStudentSearchCondition(search);
      if (searchCond) andConditions.push(searchCond);
    }

    if (andConditions.length > 0) {
      query.$and = andConditions;
    }

    // Lean, targeted projection - only fetch needed fields!
    const students = await Student.find(query)
      .select('fName lName fatherOrguardian rollNumber tuitionFee numberOfInstallments installments programId classId sectionId sessionId status passedOut isScholarship100 scholarshipCategory concessionType scholarshipRemarks scholarshipAuthority')
      .populate('programId', 'name')
      .populate('classId', 'name allowSections')
      .populate('sectionId', 'name')
      .populate('sessionId', 'name')
      .sort({ rollNumber: 1 })
      .lean();

    return students.map(s => {
      const fullName = [s.fName, s.lName].filter(Boolean).join(' ').trim() || 'Unknown Student';
      const fatherName = s.fatherOrguardian || '-';
      const rollNumber = (s.rollNumber ?? '').toString() || '-';

      const isActive = isStudentActive(s);
      const isScholarshipStudent = Boolean(
        s.isScholarship100 === true ||
        s.isScholarship100 === 'true' ||
        String(s.scholarshipCategory || '').toLowerCase().includes('100%') ||
        String(s.concessionType || '').toLowerCase().includes('100%') ||
        String(s.scholarshipRemarks || '').toLowerCase().includes('100%') ||
        String(s.scholarshipAuthority || '').toLowerCase().includes('100%')
      );

      const installments = (s.installments || []).map(inst => {
        const amount = Number(inst.amount ?? inst.basePayable ?? 0);
        const paidAmount = Number(inst.paidAmount ?? 0);
        const pendingAmount = isActive ? (isScholarshipStudent ? 0 : Number(inst.pendingAmount ?? Math.max(0, amount - paidAmount))) : 0;
        return {
          id: inst._id?.toString() || `${s._id}-inst-${inst.installmentNumber}`,
          installmentNumber: inst.installmentNumber,
          month: inst.month || '-',
          dueDate: inst.dueDate,
          amount,
          paidAmount,
          pendingAmount,
          status: isScholarshipStudent && paidAmount === 0 ? 'SCHOLARSHIP' : (inst.status || 'PENDING').toUpperCase()
        };
      }).sort((a, b) => a.installmentNumber - b.installmentNumber);

      const totalInstallmentAmount = installments.reduce((sum, i) => sum + i.amount, 0);
      const totalPaidAmount = installments.reduce((sum, i) => sum + i.paidAmount, 0);
      const totalPendingAmount = installments.reduce((sum, i) => sum + i.pendingAmount, 0);
      const decidedTuitionFee = isScholarshipStudent ? 0 : Number(s.tuitionFee ?? totalInstallmentAmount ?? 0);

      return {
        id: s._id.toString(),
        status: s.status || null,
        passedOut: Boolean(s.passedOut),
        isScholarship100: isScholarshipStudent,
        scholarshipAuthority: s.scholarshipAuthority || null,
        scholarshipCategory: s.scholarshipCategory || null,
        scholarshipRemarks: s.scholarshipRemarks || null,
        concessionType: s.concessionType || null,
        studentName: fullName,
        fatherName,
        rollNumber,
        program: s.programId ? { id: s.programId._id?.toString(), name: s.programId.name } : null,
        class: s.classId ? { id: s.classId._id?.toString(), name: s.classId.name, allowSections: s.classId.allowSections } : null,
        section: s.sectionId ? { id: s.sectionId._id?.toString(), name: s.sectionId.name } : null,
        session: s.sessionId ? { id: s.sessionId._id?.toString(), name: s.sessionId.name } : null,
        programName: s.programId?.name || '-',
        className: s.classId?.name || '-',
        sectionName: s.sectionId?.name || '',
        sessionName: s.sessionId?.name || '-',
        tuitionFee: decidedTuitionFee,
        totalFee: isScholarshipStudent ? 0 : totalInstallmentAmount,
        totalPaid: totalPaidAmount,
        totalPending: totalPendingAmount,
        installments,
        totalInstallmentsCount: installments.length
      };
    });
  }

  // Installment Plans & Bulk Challans
  async getInstallmentPlans(filters = {}) {
    if (filters.reportOnly || filters.report) {
      return this.getStudentInstallmentReport(filters);
    }
    const query = {};
    if (filters.status && filters.status !== 'all') {
      Object.assign(query, buildStudentStatusCondition(filters.status));
    } else if (filters.status !== 'all') {
      Object.assign(query, ACTIVE_STUDENT_FILTER);
    }

    if (filters.studentId) {
      query._id = filters.studentId;
    }
    if (filters.programId && filters.programId !== 'all') {
      const pIds = Array.isArray(filters.programId)
        ? filters.programId
        : String(filters.programId).split(',').map(s => s.trim()).filter(Boolean);
      if (pIds.length === 1) query.programId = pIds[0];
      else if (pIds.length > 1) query.programId = { $in: pIds };
    }
    if (filters.classId && filters.classId !== 'all') {
      const cIds = Array.isArray(filters.classId)
        ? filters.classId
        : String(filters.classId).split(',').map(s => s.trim()).filter(Boolean);
      if (cIds.length === 1) query.classId = cIds[0];
      else if (cIds.length > 1) query.classId = { $in: cIds };
    }
    if (filters.sectionId && filters.sectionId !== 'all') {
      const sIds = Array.isArray(filters.sectionId)
        ? filters.sectionId
        : String(filters.sectionId).split(',').map(s => s.trim()).filter(Boolean);
      if (sIds.length === 1) query.sectionId = sIds[0];
      else if (sIds.length > 1) query.sectionId = { $in: sIds };
    }
    if (filters.sessionId && filters.sessionId !== 'all') {
      query.sessionId = filters.sessionId;
    }

    const search = (filters.search || filters.searchQuery || '').trim();
    if (search) {
      const searchCond = buildStudentSearchCondition(search);
      if (searchCond) {
        query.$and = query.$and || [];
        query.$and.push(searchCond);
      }
    }

    const students = await Student.find(query)
      .populate('programId')
      .populate('classId')
      .populate('sectionId')
      .populate('sessionId')
      .sort({ rollNumber: 1 })
      .lean();

    const studentIds = students.map(s => s._id);
    const [challans, creditLedgers] = await Promise.all([
      FeeChallan.find({ studentId: { $in: studentIds } }).lean(),
      StudentCreditLedger.find({
        studentId: { $in: studentIds },
        status: 'AVAILABLE',
        remainingAmount: { $gt: 0 }
      }).lean()
    ]);

    // Self-healing: Filter out and prune orphan credit ledgers whose sourceChallan was deleted
    const activeChallanIds = new Set(challans.map(c => c._id.toString()));
    const validCreditLedgers = [];
    const orphanLedgerIds = [];

    for (const cl of creditLedgers) {
      if (cl.sourceChallanId && !activeChallanIds.has(cl.sourceChallanId.toString())) {
        orphanLedgerIds.push(cl._id);
      } else {
        validCreditLedgers.push(cl);
      }
    }

    if (orphanLedgerIds.length > 0) {
      StudentCreditLedger.deleteMany({ _id: { $in: orphanLedgerIds } }).catch(err => {
        console.error('Error pruning orphan credit ledgers in getInstallmentPlans:', err);
      });
    }

    // Calculate absentee fine preview for previous month
    const absenteeCountMap = new Map();
    let absenteeRate = 300;
    let targetPrevMonthName = '';

    if (students.length > 0) {
      try {
        const { prevMonthStr, prevMonthName } = getPreviousMonthInfo(filters.month);
        targetPrevMonthName = prevMonthName;
        const settings = await this.getSettings().catch(() => null);
        absenteeRate = Number(settings?.absenteeFinePerDay || 300);

        const objectIdStudentIds = studentIds.map(id =>
          id instanceof mongoose.Types.ObjectId ? id : new mongoose.Types.ObjectId(String(id))
        );

        const attendanceCounts = await Attendance.aggregate([
          {
            $match: {
              studentId: { $in: objectIdStudentIds },
              status: { $regex: /^absent$/i },
              date: { $regex: `^${prevMonthStr}` }
            }
          },
          {
            $group: {
              _id: { studentId: '$studentId', date: '$date' }
            }
          },
          {
            $group: {
              _id: '$_id.studentId',
              count: { $sum: 1 }
            }
          }
        ]);

        attendanceCounts.forEach(item => {
          absenteeCountMap.set(item._id.toString(), item.count);
        });
      } catch (err) {
        console.error('Error fetching attendance counts in getInstallmentPlans:', err);
      }
    }

    return students.map(s => {
      const studentChallans = challans.filter(c => c.studentId?.toString() === s._id.toString());
      const studentCredits = validCreditLedgers.filter(cl => cl.studentId?.toString() === s._id.toString());
      const availableAdvanceCredit = studentCredits.reduce((sum, cl) => sum + (Number(cl.remainingAmount) || 0), 0);

      const studentClassObj = s.classId ? {
        id: s.classId._id?.toString(),
        name: s.classId.name,
        year: s.classId.year,
        semester: s.classId.semester,
        allowSections: s.classId.allowSections
      } : null;

      const installments = (s.installments || []).map(inst => {
        const matchingChallans = studentChallans.filter(c => 
          c.status !== 'VOID' &&
          ((c.installmentNumber && c.installmentNumber === inst.installmentNumber) ||
          (c.installmentId && c.installmentId.toString() === inst._id?.toString()) ||
          (c.month && inst.month && c.month.toLowerCase() === inst.month.toLowerCase()))
        );

        const isPaid = matchingChallans.some(c => c.status === 'PAID');
        const isSettled = matchingChallans.some(c => c.status === 'SETTLED') || inst.status === 'SETTLED';
        const hasChallan = matchingChallans.length > 0;

        let status = 'PENDING';
        if (hasChallan) {
          if (isPaid) {
            status = 'PAID';
          } else if (isSettled) {
            status = 'SETTLED';
          } else {
            const firstCh = matchingChallans[0];
            if (firstCh.status === 'SUPERSEDED') {
              const chMap = new Map(studentChallans.map(sc => [sc._id.toString(), sc]));
              let cur = firstCh.supersededBy;
              const seen = new Set([firstCh._id.toString()]);
              while (cur) {
                const curId = (cur._id || cur).toString();
                if (seen.has(curId)) break;
                seen.add(curId);
                const nextCh = chMap.get(curId) || cur;
                if (['PAID', 'SETTLED'].includes(nextCh.status)) {
                  status = 'SETTLED';
                  break;
                }
                cur = nextCh.supersededBy;
              }
            }
            if (status !== 'SETTLED') {
              status = firstCh.status || 'PENDING';
            }
          }
        } else {
          status = isSettled ? 'SETTLED' : (Number(inst.paidAmount || 0) > 0 ? (inst.paidAmount >= inst.amount ? 'PAID' : 'PARTIAL') : (inst.status || 'PENDING'));
        }

        return {
          ...inst,
          class: studentClassObj,
          classId: inst.classId || s.classId?._id,
          programId: inst.programId || s.programId?._id,
          challans: matchingChallans,
          challanGenerated: hasChallan || false,
          pendingAmount: status === 'SETTLED' ? 0 : inst.pendingAmount,
          status
        };
      });

      const count = absenteeCountMap.get(s._id.toString()) || 0;
      const absenteeFineAmount = count * absenteeRate;

      return {
        ...s,
        id: s._id.toString(),
        class: studentClassObj,
        program: s.programId ? { id: s.programId._id?.toString(), name: s.programId.name } : null,
        section: s.sectionId ? { id: s.sectionId._id?.toString(), name: s.sectionId.name } : null,
        installments,
        feeInstallments: installments,
        challans: studentChallans,
        availableAdvanceCredit,
        advanceBalance: availableAdvanceCredit,
        creditDetails: studentCredits,
        absenteeCount: count,
        absenteeFineAmount,
        absenteeMonth: count > 0 ? targetPrevMonthName : '',
        absenteeRate
      };
    });
  }

  async bulkGenerateChallans({ studentIds = [], month, dueDate, sessionId, selectedHeads = [], studentIdsWithHeads = null }) {
    const results = [];
    if (!Array.isArray(studentIds) || studentIds.length === 0) {
      return { results };
    }

    let resolvedHeads = [];
    if (Array.isArray(selectedHeads) && selectedHeads.length > 0) {
      if (typeof selectedHeads[0] === 'string' || (selectedHeads[0] && typeof selectedHeads[0] === 'object' && !selectedHeads[0].name && selectedHeads[0]._id)) {
        const headIds = selectedHeads.map(h => (typeof h === 'object' ? h._id : h));
        resolvedHeads = await FeeHead.find({ _id: { $in: headIds } }).lean();
      } else {
        resolvedHeads = selectedHeads;
      }
    }

    const [selYear, selMonthNum] = (month || '').split('-').map(Number);
    const monthNames = ["January","February","March","April","May","June","July","August","September","October","November","December"];
    const monthName = selMonthNum ? monthNames[selMonthNum - 1] : '';

    const students = await Student.find({ _id: { $in: studentIds } })
      .populate('classId')
      .populate('programId')
      .populate('sectionId');

    const { prevMonthStr, prevMonthName } = getPreviousMonthInfo(month);
    const settings = await this.getSettings().catch(() => null);
    const absenteeRate = Number(settings?.absenteeFinePerDay || 300);
    // Payment flow v2 is the only flow: challans get their items at generation and available advance credit is
    // applied as a v2 payment, all in one transaction. Without transaction support nothing is generated.
    await feePayment.assertTransactionsSupported();

    const objectIdStudentIds = studentIds.map(id =>
      id instanceof mongoose.Types.ObjectId ? id : new mongoose.Types.ObjectId(String(id))
    );

    const attendanceCounts = await Attendance.aggregate([
      {
        $match: {
          studentId: { $in: objectIdStudentIds },
          status: { $regex: /^absent$/i },
          date: { $regex: `^${prevMonthStr}` }
        }
      },
      {
        $group: {
          _id: { studentId: '$studentId', date: '$date' }
        }
      },
      {
        $group: {
          _id: '$_id.studentId',
          count: { $sum: 1 }
        }
      }
    ]);

    const absenteeCountMap = new Map();
    attendanceCounts.forEach(item => {
      absenteeCountMap.set(item._id.toString(), item.count);
    });

    for (const student of students) {
      if (!isStudentActive(student)) {
        results.push({
          studentId: student._id.toString(),
          studentName: `${student.fName || ''} ${student.lName || ''}`.trim(),
          status: 'BLOCKED',
          reason: `Cannot generate challan for inactive student (${student.status || 'INACTIVE'})`
        });
        continue;
      }
      try {
        let matchingInst = (student.installments || []).find(inst => {
          const mMatch = monthName && (inst.month || '').trim().toLowerCase() === monthName.toLowerCase();
          const yMatch = inst.dueDate ? new Date(inst.dueDate).getFullYear() === selYear : true;
          return mMatch && yMatch;
        });

        if (!matchingInst && (student.installments || []).length > 0) {
          matchingInst = student.installments.find(inst =>
            monthName && (inst.month || '').trim().toLowerCase() === monthName.toLowerCase()
          );
        }

        if (!matchingInst) {
          results.push({
            studentId: student._id.toString(),
            studentName: `${student.fName} ${student.lName || ''}`.trim(),
            status: 'BLOCKED',
            reason: `No installment scheduled for ${monthName || month} in student plan`
          });
          continue;
        }

        const installmentNumber = matchingInst.installmentNumber || 1;
        const basePayable = matchingInst.amount || matchingInst.basePayable || student.tuitionFee || 0;
        const effectiveDueDate = dueDate ? new Date(dueDate) : (matchingInst.dueDate || new Date());

        const existing = await FeeChallan.findOne({
          studentId: student._id,
          status: { $ne: 'VOID' },
          $or: [
            { installmentNumber, session: student.session },
            { month: monthName || month, session: student.session },
            { installmentId: matchingInst._id }
          ]
        });

        if (existing) {
          const studentObj = student.toObject ? student.toObject() : student;
          const existingObj = existing.toObject ? existing.toObject() : existing;
          const fullName = `${student.fName || ''} ${student.lName || ''}`.trim();
          results.push({
            studentId: student._id.toString(),
            studentName: fullName,
            status: 'ALREADY_EXISTS',
            reason: `Challan ${existing.challanNo} already exists for ${monthName || month}`,
            challanNumber: existing.challanNo,
            challan: {
              ...existingObj,
              id: existing._id?.toString(),
              challanNumber: existing.challanNo,
              student: studentObj,
              studentId: studentObj,
              studentName: fullName,
              fatherName: student.fatherOrguardian || student.fatherName || '',
              rollNumber: student.rollNumber || student.admissionNo || '',
              studentClass: student.classId,
              studentProgram: student.programId,
              studentSection: student.sectionId,
            }
          });
          continue;
        }

        // 1. Traceable Arrears (N-level chains across prior unpaid installments)
        const allStudentChallans = await FeeChallan.find({
          studentId: student._id,
          status: { $ne: 'VOID' }
        }).sort({ dueDate: 1, installmentNumber: 1, createdAt: 1 });

        // Check if any prior installment in the student's plan is missing an associated challan
        const sortedPlan = [...(student.installments || [])].sort((a, b) => {
          const numA = Number(a.installmentNumber || 0);
          const numB = Number(b.installmentNumber || 0);
          if (numA && numB) return numA - numB;
          return new Date(a.dueDate || 0) - new Date(b.dueDate || 0);
        });

        const matchingIndex = sortedPlan.findIndex(i =>
          (matchingInst._id && i._id && String(i._id) === String(matchingInst._id)) ||
          (matchingInst.installmentNumber && i.installmentNumber && Number(i.installmentNumber) === Number(matchingInst.installmentNumber)) ||
          (monthName && i.month && (i.month || '').trim().toLowerCase() === monthName.toLowerCase())
        );

        const priorPlanInsts = matchingIndex > 0
          ? sortedPlan.slice(0, matchingIndex)
          : sortedPlan.filter(inst => {
              if (matchingInst.installmentNumber && inst.installmentNumber) {
                return Number(inst.installmentNumber) < Number(matchingInst.installmentNumber);
              }
              return new Date(inst.dueDate || 0) < new Date(matchingInst.dueDate || 0);
            });

        const missingPriorInsts = priorPlanInsts.filter(pInst => {
          const hasChallan = Boolean(
            pInst.challanGenerated ||
            allStudentChallans.some(c =>
              (c.installmentNumber && pInst.installmentNumber && Number(c.installmentNumber) === Number(pInst.installmentNumber)) ||
              (c.installmentId && pInst._id && String(c.installmentId) === String(pInst._id)) ||
              (c.month && pInst.month && (c.month || '').trim().toLowerCase() === (pInst.month || '').trim().toLowerCase())
            )
          );
          return !hasChallan;
        });

        if (missingPriorInsts.length > 0) {
          const missingName = missingPriorInsts[0].month || (missingPriorInsts[0].installmentNumber ? `Inst #${missingPriorInsts[0].installmentNumber}` : 'earlier installment');
          const fullName = `${student.fName || ''} ${student.lName || ''}`.trim();
          results.push({
            studentId: student._id.toString(),
            studentName: fullName,
            status: 'BLOCKED',
            reason: `Previous installment (${missingName}) challan not generated yet. Please generate ${missingName} challan first.`
          });
          continue;
        }

        const priorUnpaidChallans = allStudentChallans.filter(c =>
          ['PENDING', 'PARTIAL', 'OVERDUE'].includes(c.status)
        );

        const eligiblePriors = priorUnpaidChallans.filter(p =>
          (p.month || '').trim().toLowerCase() !== (monthName || '').trim().toLowerCase() &&
          (p.installmentNumber < installmentNumber || (p.dueDate && new Date(p.dueDate) < effectiveDueDate))
        );

        let totalArrears = 0;
        const arrearAllocations = [];
        const supersededChallanIds = [];

        for (const prev of eligiblePriors) {
          const prevTarget = (prev.netPayable != null && !isNaN(Number(prev.netPayable)) && Number(prev.netPayable) > 0)
            ? Number(prev.netPayable)
            : (Number(prev.totalAmount) || Number(prev.amount) || Number(prev.basePayable) || 0);
          const prevPaid = Number(prev.paidAmount || 0);
          const prevRem = Math.max(0, prevTarget - prevPaid);
          if (prevRem > 0) {
            totalArrears += prevRem;
            arrearAllocations.push({
              sourceChallanId: prev._id,
              sourceChallanNo: prev.challanNo,
              sourceInstallmentNumber: prev.installmentNumber,
              sourceMonth: prev.month,
              originalDueAmount: prevTarget,
              amountCarriedForward: prevRem,
              amountSettled: 0
            });
            supersededChallanIds.push(prev._id);
          }
        }

        // Check also for prior installments on student that were never generated into challans and are unpaid
        const priorUnbilledInsts = (student.installments || []).filter(inst => {
          if (inst.installmentNumber >= installmentNumber) return false;
          if (inst.month && monthName && inst.month.trim().toLowerCase() === monthName.trim().toLowerCase()) return false;

          const existingChallan = allStudentChallans.find(c =>
            (c.installmentNumber && c.installmentNumber === inst.installmentNumber) ||
            (c.installmentId && c.installmentId.toString() === inst._id?.toString()) ||
            (c.month && inst.month && c.month.trim().toLowerCase() === inst.month.trim().toLowerCase())
          );

          if (existingChallan) {
            if (['PAID', 'SETTLED', 'SUPERSEDED'].includes(existingChallan.status)) {
              if (inst.status !== 'PAID' && existingChallan.status === 'PAID') {
                inst.status = 'PAID';
              }
              return false;
            }
            // If it's unpaid (PENDING/PARTIAL/OVERDUE), it's already captured in eligiblePriors
            return false;
          }

          const isPaid = ['PAID', 'SETTLED', 'SUPERSEDED'].includes(inst.status);
          return !isPaid;
        });

        for (const unbilled of priorUnbilledInsts) {
          const unbilledDiscount = Number(unbilled.discount || 0);
          const unbilledTarget = Math.max(0, Number(unbilled.pendingAmount ?? unbilled.amount ?? unbilled.basePayable ?? 0) - unbilledDiscount);
          const unbilledPaid = Number(unbilled.paidAmount || 0);
          const unbilledRem = Math.max(0, unbilledTarget - unbilledPaid);
          if (unbilledRem > 0) {
            totalArrears += unbilledRem;
            arrearAllocations.push({
              sourceInstallmentNumber: unbilled.installmentNumber,
              sourceMonth: unbilled.month,
              originalDueAmount: unbilledTarget,
              amountCarriedForward: unbilledRem,
              amountSettled: 0
            });
            unbilled.status = 'SUPERSEDED';
          }
        }

        // Calculate absentee fine for previous month
        const absenteeCount = absenteeCountMap.get(student._id.toString()) || 0;
        const absenteeFineAmount = absenteeCount * absenteeRate;
        const challanHeads = [];
        let headsAmount = 0;

        // Add selected fee heads if any (only to selected students who have heads enabled)
        const applyHeadsToThisStudent = !Array.isArray(studentIdsWithHeads) ||
          studentIdsWithHeads.some(sid => String(sid) === student._id.toString());

        if (applyHeadsToThisStudent && Array.isArray(resolvedHeads) && resolvedHeads.length > 0) {
          for (const h of resolvedHeads) {
            const hAmount = Number(h.amount) || 0;
            challanHeads.push({
              headId: h._id || h.headId || undefined,
              name: h.name,
              category: h.type || h.category || 'monthly',
              amount: hAmount,
              isCustom: false,
              appliedAt: new Date()
            });
            headsAmount += hAmount;
          }
        }

        if (absenteeCount > 0 && absenteeFineAmount > 0) {
          challanHeads.push({
            name: `Absentee Fine (${absenteeCount} ${absenteeCount === 1 ? 'day' : 'days'} absent in ${prevMonthName})`,
            category: 'custom',
            amount: absenteeFineAmount,
            isCustom: true,
            appliedAt: new Date()
          });
          headsAmount += absenteeFineAmount;
        }

        const isScholarshipStudent = Boolean(student.isScholarship100);
        const discountAmount = isScholarshipStudent
          ? basePayable
          : Number(matchingInst.discountAmount || matchingInst.discount || 0);
        const grossAmount = basePayable + totalArrears + headsAmount;
        const netBeforeAdvance = Math.max(0, grossAmount - discountAmount);
        const netPayable = netBeforeAdvance;
        const isScholarshipPaid = Boolean(isScholarshipStudent && netPayable === 0);

        const challanNo = await this.generate8DigitChallanNo();
        const challanData = {
          studentId: student._id,
          challanNo,
          installmentNumber,
          amount: basePayable,
          basePayable,
          challanHeads,
          headsAmount,
          arrearsAmount: totalArrears,
          grossAmount,
          discount: discountAmount,
          discountAmount,
          advanceApplied: 0,
          netPayable,
          totalAmount: netPayable,
          dueDate: effectiveDueDate,
          month: monthName || month,
          session: student.session || '',
          sessionId: (sessionId && sessionId !== 'all') ? sessionId : student.sessionId,
          classId: student.classId?._id || student.classId,
          installmentId: matchingInst._id,
          arrearAllocations,
          supersedes: supersededChallanIds,
          status: isScholarshipPaid ? 'PAID' : 'PENDING',
          paidAmount: 0,
          paidDate: isScholarshipPaid ? new Date() : undefined,
          paidBy: isScholarshipPaid ? '100% Scholarship' : 'Cash',
          paymentMode: isScholarshipPaid ? 'Scholarship' : 'Cash',
          isScholarship100: isScholarshipStudent,
          remarks: isScholarshipStudent ? (student.scholarshipAuthority ? `100% Scholarship (${student.scholarshipAuthority})` : '100% Scholarship') : '',
          absenteeCount,
          absenteeFineAmount,
          absenteeMonth: absenteeCount > 0 ? prevMonthName : '',
          absenteeRate
        };

        if (isScholarshipPaid) {
          matchingInst.status = 'PAID';
          matchingInst.discount = basePayable;
          matchingInst.discountAmount = basePayable;
          matchingInst.pendingAmount = 0;
          matchingInst.paidAmount = 0;
        }
        if (supersededChallanIds.length > 0 && Array.isArray(student.installments)) {
          for (const prevId of supersededChallanIds) {
            const prevChallan = eligiblePriors.find(p => p._id.toString() === prevId.toString());
            if (prevChallan) {
              const prevInst = student.installments.find(i =>
                (prevChallan.installmentId && i._id?.toString() === prevChallan.installmentId.toString()) ||
                (prevChallan.installmentNumber && i.installmentNumber === prevChallan.installmentNumber) ||
                (prevChallan.month && i.month && prevChallan.month.toLowerCase() === i.month.toLowerCase())
              );
              if (prevInst) prevInst.status = 'SUPERSEDED';
            }
          }
        }
        matchingInst.challanGenerated = true;

        // 3. Save everything in one transaction: challan, superseded older challans, student, items, and
        //    available advance credit applied as a v2 payment (credit is only taken if still available: no double spend)
        let createdChallan;
        await mongoose.connection.transaction(async (session) => {
          const [created] = await FeeChallan.create([challanData], { session });
          if (supersededChallanIds.length > 0) {
            await FeeChallan.updateMany(
              { _id: { $in: supersededChallanIds } },
              { $set: { status: 'SUPERSEDED', supersededBy: created._id } },
              { session }
            );
          }
          await student.save({ session });
          await feePayment.initializeChallanV2(created._id, { session });
          createdChallan = await FeeChallan.findById(created._id).session(session);
        });
        await this.syncStudentAdvanceBalance(student._id);

        const studentObj = student.toObject ? student.toObject() : student;
        const createdObj = createdChallan.toObject ? createdChallan.toObject() : createdChallan;
        const fullName = `${student.fName || ''} ${student.lName || ''}`.trim();
        results.push({
          studentId: student._id.toString(),
          studentName: fullName,
          status: 'CREATED',
          challanNumber: challanNo,
          challan: {
            ...createdObj,
            id: createdChallan._id?.toString(),
            challanNumber: challanNo,
            student: studentObj,
            studentId: studentObj,
            studentName: fullName,
            fatherName: student.fatherOrguardian || student.fatherName || '',
            rollNumber: student.rollNumber || student.admissionNo || '',
            studentClass: student.classId,
            studentProgram: student.programId,
            studentSection: student.sectionId,
          }
        });
      } catch (err) {
        let cleanReason = err.message || 'Failed to generate challan';
        if (cleanReason.includes('arrearAllocations') || cleanReason.includes('sourceChallan')) {
          cleanReason = 'Unable to resolve prior arrear records for this student. Please check previous challan statuses.';
        } else if (cleanReason.includes('duplicate key') || cleanReason.includes('E11000')) {
          cleanReason = 'A challan for this month or with this challan number already exists.';
        } else if (cleanReason.includes('validation failed')) {
          cleanReason = 'Challan data validation failed. Please check student installment plan and fee settings.';
        }
        results.push({
          studentId: student._id.toString(),
          studentName: `${student.fName} ${student.lName || ''}`.trim(),
          status: 'BLOCKED',
          reason: cleanReason
        });
      }
    }

    return { results };
  }

  async syncStudentAdvanceBalance(studentId) {
    if (!studentId) return 0;
    try {
      const ledgers = await StudentCreditLedger.find({
        studentId,
        status: 'AVAILABLE',
        remainingAmount: { $gt: 0 }
      }).sort({ createdAt: 1 });

      const validCredits = [];
      for (const cl of ledgers) {
        if (cl.sourceChallanId) {
          const srcExists = await FeeChallan.exists({ _id: cl.sourceChallanId });
          if (!srcExists) {
            await StudentCreditLedger.findByIdAndDelete(cl._id);
            continue;
          }
        }
        validCredits.push(cl);
      }

      const totalAvailableCredit = validCredits.reduce((sum, item) => sum + (Number(item.remainingAmount) || 0), 0);
      await Student.findByIdAndUpdate(studentId, { advanceBalance: Math.max(0, totalAvailableCredit) });
      return totalAvailableCredit;
    } catch (err) {
      console.error('Error in syncStudentAdvanceBalance:', err);
      return 0;
    }
  }

  async getStudentCreditBalance(studentId) {
    if (!studentId) return { availableCredit: 0, records: [] };
    const totalAvailableCredit = await this.syncStudentAdvanceBalance(studentId);
    const ledgers = await StudentCreditLedger.find({
      studentId,
      status: 'AVAILABLE',
      remainingAmount: { $gt: 0 }
    }).sort({ createdAt: 1 });

    return {
      studentId,
      availableCredit: totalAvailableCredit,
      records: ledgers
    };
  }

  // Payment Receipts
  async getChallanReceipts(challanId) {
    if (!challanId) return [];
    const receipts = await FeePaymentReceipt.find({ challanId })
      .populate('recordedBy', 'name role designation email')
      .populate('walletId', 'name type')
      .sort({ createdAt: -1 })
      .lean();

    if (receipts && receipts.length > 0) {
      return receipts;
    }

    // Fallback 1: WalletTransaction
    const walletTxs = await WalletTransaction.find({ challanId })
      .populate('destinationWallet', 'name type')
      .populate('performedBy', 'name role designation email')
      .sort({ createdAt: -1 })
      .lean();

    if (walletTxs && walletTxs.length > 0) {
      return walletTxs.map(tx => ({
        _id: tx._id,
        receiptNo: tx.referenceNo || `TX-${tx._id.toString().slice(-6)}`,
        amountPaid: tx.amount,
        paidDate: tx.createdAt || tx.date,
        paymentMode: tx.paymentMode || 'Cash',
        walletId: tx.destinationWallet,
        recordedBy: tx.performedBy || { name: tx.performedByName || 'Super Admin' },
        remarks: tx.description || ''
      }));
    }

    // Fallback 2: Check challan itself if direct payment was recorded
    const challan = await FeeChallan.findById(challanId).populate('walletId', 'name type').populate('receivedBy', 'name role designation').lean() ||
                    await ExtraChallan.findById(challanId).populate('walletId', 'name type').populate('receivedBy', 'name role designation').lean() ||
                    await HostelChallan.findById(challanId).populate('walletId', 'name type').populate('receivedBy', 'name role designation').lean();
    if (challan && Number(challan.paidAmount) > 0) {
      return [{
        _id: challan._id,
        receiptNo: challan.challanNo ? `REC-${challan.challanNo}` : `REC-${challan._id.toString().slice(-6)}`,
        amountPaid: Number(challan.paidAmount),
        paidDate: challan.paidDate || challan.updatedAt,
        paymentMode: challan.paymentMode || challan.paidBy || 'Cash',
        walletId: challan.walletId || (challan.walletName ? { name: challan.walletName } : null),
        recordedBy: challan.receivedBy || { name: challan.receivedByName || challan.paidBy || 'Super Admin' },
        remarks: challan.remarks || ''
      }];
    }

    return [];
  }

  // Student Installments with Linked Challans and Payment Transactions
  async getStudentInstallments(studentId) {
    if (!studentId) return [];

    const student = await Student.findById(studentId)
      .populate('programId')
      .populate('classId')
      .populate('sectionId')
      .populate('sessionId')
      .lean();

    if (!student) return [];

    const challans = await FeeChallan.find({ studentId })
      .populate('sessionId')
      .populate('classId')
      .populate('walletId')
      .populate('challanHeads.headId')
      .populate('arrearAllocations.sourceChallanId')
      .populate('supersededBy')
      .sort({ createdAt: 1, installmentNumber: 1 })
      .lean();

    const feeSettings = await FeeSettings.findOne().lean().catch(() => null);
    const defaultLateFeeRate = Number(feeSettings?.lateFeeRatePerDay || 0);

    const challanIds = challans.map(c => c._id);
    const [receipts, reverseAllocChallans] = await Promise.all([
      FeePaymentReceipt.find({
        $or: [
          { studentId },
          { challanId: { $in: challanIds } }
        ]
      })
        .populate('walletId', 'name type')
        .populate('recordedBy', 'name role')
        .sort({ paidDate: 1, createdAt: 1 })
        .lean(),
      FeeChallan.find({
        'arrearAllocations.sourceChallanId': { $in: challanIds }
      }).select('_id challanNo arrearAllocations').lean()
    ]);

    const reverseArrearMap = {};
    for (const rc of reverseAllocChallans) {
      if (Array.isArray(rc.arrearAllocations)) {
        for (const alloc of rc.arrearAllocations) {
          if (alloc.sourceChallanId) {
            const sId = alloc.sourceChallanId.toString();
            if (!reverseArrearMap[sId]) {
              reverseArrearMap[sId] = {
                settledAmount: 0,
                challanNos: [],
                challanIds: []
              };
            }
            reverseArrearMap[sId].settledAmount += Number(alloc.amountSettled || 0);
            if (rc.challanNo && !reverseArrearMap[sId].challanNos.includes(rc.challanNo)) {
              reverseArrearMap[sId].challanNos.push(rc.challanNo);
              reverseArrearMap[sId].challanIds.push(rc._id.toString());
            }
          }
        }
      }
    }

    const receiptsByChallan = {};
    for (const r of receipts) {
      const cId = r.challanId?.toString();
      if (cId) {
        if (!receiptsByChallan[cId]) receiptsByChallan[cId] = [];
        receiptsByChallan[cId].push({
          id: r._id?.toString(),
          receiptNo: r.receiptNo,
          challanId: cId,
          amountPaid: Number(r.amountPaid || 0),
          walletId: r.walletId?._id?.toString() || r.walletId?.toString(),
          walletName: r.walletId?.name || '',
          walletType: r.walletId?.type || '',
          paymentMode: r.paymentMode || 'Cash',
          paidDate: r.paidDate || r.createdAt,
          recordedBy: r.recordedBy ? {
            id: r.recordedBy._id?.toString(),
            name: r.recordedBy.name,
            role: r.recordedBy.role
          } : null,
          allocatedToArrears: Number(r.allocatedToArrears || 0),
          allocatedToLateFee: Number(r.allocatedToLateFee || 0),
          allocatedToHeads: Number(r.allocatedToHeads || 0),
          allocatedToTuition: Number(r.allocatedToTuition || 0),
          excessCredited: Number(r.excessCredited || 0),
          advanceCreditUsed: Number(r.advanceCreditUsed || 0),
          remarks: r.remarks || ''
        });
      }
    }

    const mappedChallans = challans.map(c => {
      const cId = c._id.toString();
      let txs = receiptsByChallan[cId] || [];

      const baseAmount = Number(c.basePayable ?? c.amount ?? 0);
      const arrearsAmount = Number(c.arrearsAmount ?? (Array.isArray(c.arrearAllocations) ? c.arrearAllocations.reduce((s, a) => s + (Number(a.amountCarriedForward) || 0), 0) : 0));
      let lateFeeAmount = Number(c.lateFeeAmount ?? c.fineAmount ?? 0);
      const isSettledOrVoid = ['PAID', 'VOID', 'SUPERSEDED', 'SETTLED'].includes(c.status);
      const hasDirectPayment = Number(c.paidAmount || 0) > 0;
      const isSettledOrSuperseded = ['PAID', 'VOID', 'SUPERSEDED', 'SETTLED'].includes(c.status) || Boolean(c.supersededBy) || Boolean(c.settledByChallanId);
      const isFullyPaidByAdvance = Number(c.advanceApplied || 0) >= (Number(c.grossAmount || c.totalAmount || 0)) && (Number(c.grossAmount || c.totalAmount || 0) > 0);
      const isEligibleForAutoFine = !isPaymentFlowV2(c) && ['PENDING', 'PARTIAL', 'OVERDUE'].includes(c.status) && !isSettledOrSuperseded && !hasDirectPayment && !isFullyPaidByAdvance;
      let fineUpdated = false;
      const effectiveRate = Number(c.lateFeeRatePerDay || defaultLateFeeRate || 0);

      if (isEligibleForAutoFine && c.dueDate && effectiveRate > 0) {
        const pktFormatter = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Karachi',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit'
        });
        const todayPKTStr = pktFormatter.format(new Date());
        const now = new Date(todayPKTStr + 'T00:00:00Z');
        const duePKTStr = pktFormatter.format(new Date(c.dueDate));
        const due = new Date(duePKTStr + 'T00:00:00Z');
        if (now > due) {
          const diffDays = Math.floor((now.getTime() - due.getTime()) / (1000 * 60 * 60 * 24));
          const autoFine = diffDays * effectiveRate;
          if (autoFine > lateFeeAmount) {
            lateFeeAmount = autoFine;
            c.lateFeeAmount = autoFine;
            c.fineAmount = autoFine;
            if (c.status === 'PENDING') {
              c.status = 'OVERDUE';
            }
            fineUpdated = true;
          }
        }
      }
      const headsAmount = Number(c.headsAmount ?? (Array.isArray(c.challanHeads) && c.challanHeads.length > 0
        ? c.challanHeads.reduce((s, h) => s + (Number(h.amount) || 0), 0)
        : (Array.isArray(c.selectedHeads) ? c.selectedHeads.reduce((s, h) => s + (Number(h?.amount) || 0), 0) : 0)));
      const discountAmount = Number(c.discountAmount ?? c.discount ?? 0);
      const advanceApplied = Number(c.advanceApplied || 0);

      const calculatedGross = baseAmount + headsAmount + arrearsAmount + lateFeeAmount;
      const grossAmount = (fineUpdated || isEligibleForAutoFine)
        ? calculatedGross
        : Number(c.grossAmount || calculatedGross);
      const calculatedNet = Math.max(0, grossAmount - discountAmount - advanceApplied);
      const netPayable = (fineUpdated || isEligibleForAutoFine)
        ? calculatedNet
        : ((c.netPayable != null && !isNaN(Number(c.netPayable)) && Number(c.netPayable) > 0)
            ? Number(c.netPayable)
            : (Number(c.totalAmount) || calculatedNet));
      const totalAmount = (c.status === 'SETTLED' || c.status === 'PAID')
        ? Number(c.totalAmount ?? netPayable)
        : netPayable;

      if (fineUpdated && isEligibleForAutoFine) {
        FeeChallan.updateOne(
          { _id: c._id },
          {
            $set: {
              lateFeeAmount,
              fineAmount: lateFeeAmount,
              grossAmount,
              netPayable,
              totalAmount: netPayable,
              status: c.status
            }
          }
        ).exec();
        if (c.studentId) {
          const sid = c.studentId._id || c.studentId;
          Student.updateOne(
            { _id: sid, 'installments.installmentNumber': c.installmentNumber },
            {
              $set: {
                'installments.$.status': c.status,
                'installments.$.pendingAmount': Math.max(0, netPayable - Number(c.paidAmount || 0)),
                'installments.$.totalAmount': netPayable
              }
            }
          ).exec();
        }
      }
      const paidAmount = Number(c.paidAmount ?? 0);

      const revInfo = reverseArrearMap[cId];
      let settledViaArrearsAmount = Number(c.settledViaArrearsAmount || (revInfo ? revInfo.settledAmount : 0) || 0);
      let isSettled = c.status === 'SETTLED';

      // Multi-hop downstream reconciliation for SUPERSEDED challans
      if (!isSettled && c.status === 'SUPERSEDED') {
        const challanMap = new Map(challans.map(ch => [ch._id.toString(), ch]));
        let cur = c.supersededBy;
        const visited = new Set([cId]);
        while (cur) {
          const curId = (cur._id || cur).toString();
          if (visited.has(curId)) break;
          visited.add(curId);
          const nextCh = challanMap.get(curId) || cur;
          if (['PAID', 'SETTLED'].includes(nextCh.status)) {
            isSettled = true;
            c.status = 'SETTLED';
            if (settledViaArrearsAmount === 0 && paidAmount < totalAmount) {
              settledViaArrearsAmount = Math.max(0, totalAmount - paidAmount);
            }
            if (!c.settledByChallanNo) c.settledByChallanNo = nextCh.settledByChallanNo || nextCh.challanNo;
            if (!c.settledByChallanId) c.settledByChallanId = nextCh.settledByChallanId || nextCh._id;
            FeeChallan.updateOne(
              { _id: c._id, status: 'SUPERSEDED', ...V2_FILTER },
              { $set: { status: 'SETTLED', settledViaArrearsAmount, settledByChallanNo: c.settledByChallanNo, settledByChallanId: c.settledByChallanId } }
            ).exec();
            if (c.studentId) {
              const sid = c.studentId._id || c.studentId;
              Student.updateOne(
                { _id: sid, 'installments.installmentNumber': c.installmentNumber },
                { $set: { 'installments.$.status': 'SETTLED', 'installments.$.pendingAmount': 0 } }
              ).exec();
            }
            break;
          }
          cur = nextCh.supersededBy;
        }
      }

      if (isSettled && settledViaArrearsAmount === 0 && paidAmount < totalAmount) {
        settledViaArrearsAmount = Math.max(0, totalAmount - paidAmount);
      }
      const settledByChallanNo = c.settledByChallanNo || (revInfo?.challanNos?.length ? revInfo.challanNos.join(', ') : (c.supersededBy?.challanNo || ''));
      const settledByChallanId = c.settledByChallanId || (revInfo?.challanIds?.length ? revInfo.challanIds[0] : (c.supersededBy?._id || null));
      const totalSettledAmount = isSettled ? totalAmount : (paidAmount + settledViaArrearsAmount);
      const remainingAmount = isSettled ? 0 : Math.max(0, totalAmount - totalSettledAmount);

      // Fallback synthetic transaction if paidAmount > 0 but no receipts were logged
      if (txs.length === 0 && paidAmount > 0) {
        txs = [{
          id: `synth-${cId}`,
          receiptNo: `REC-${c.challanNo || cId.slice(-6)}`,
          challanId: cId,
          amountPaid: paidAmount,
          walletId: c.walletId?._id?.toString() || c.walletId?.toString() || '',
          walletName: c.walletName || c.walletId?.name || '',
          paymentMode: c.paidBy || 'Cash',
          paidDate: c.paidDate || c.updatedAt || c.createdAt,
          recordedBy: null,
          allocatedToArrears: Number(c.settledViaArrearsAmount || 0),
          allocatedToLateFee: Number(c.lateFeeAmount || c.fineAmount || 0),
          allocatedToHeads: Number(c.headsAmount || 0),
          allocatedToTuition: Math.max(0, paidAmount - Number(c.headsAmount || 0) - Number(c.lateFeeAmount || c.fineAmount || 0)),
          excessCredited: Number(c.excessCreditGenerated || 0),
          advanceCreditUsed: Number(c.advanceApplied || 0),
          remarks: c.remarks || 'Payment'
        }];
      }

      // If settled via arrears, append an explicit arrears settlement transaction entry
      if (settledViaArrearsAmount > 0) {
        txs.push({
          id: `settle-arr-${cId}`,
          receiptNo: `SETTLED-ARR`,
          challanId: cId,
          amountPaid: settledViaArrearsAmount,
          walletId: '',
          walletName: settledByChallanNo ? `Settled via Challan ${settledByChallanNo}` : 'Settled via Arrears',
          paymentMode: 'Arrears Settlement',
          paidDate: c.paidDate || c.updatedAt || c.createdAt,
          recordedBy: null,
          allocatedToArrears: settledViaArrearsAmount,
          allocatedToLateFee: 0,
          allocatedToHeads: 0,
          allocatedToTuition: 0,
          excessCredited: 0,
          advanceCreditUsed: 0,
          settledViaArrears: settledViaArrearsAmount,
          settledByChallanNo,
          isArrearsSettlement: true,
          remarks: settledByChallanNo ? `Settled via Arrears carried forward to ${settledByChallanNo}` : 'Settled via Arrears carry forward'
        });
      }

      return {
        id: cId,
        _id: cId,
        challanNumber: c.challanNo,
        challanNo: c.challanNo,
        installmentNumber: c.installmentNumber,
        installmentId: c.installmentId?.toString(),
        month: c.month,
        session: c.session || c.sessionId?.name,
        sessionId: c.sessionId?._id || c.sessionId,
        generatedDate: c.createdAt,
        createdAt: c.createdAt,
        dueDate: c.dueDate,
        paidDate: c.paidDate,
        paidTime: c.paidTime,
        paidBy: c.paidBy,
        status: c.status,
        snapshotBaseAmount: baseAmount,
        basePayable: baseAmount,
        snapshotArrearsAmount: arrearsAmount,
        arrearsAmount: arrearsAmount,
        snapshotLateFee: lateFeeAmount,
        lateFeeAmount: lateFeeAmount,
        fineAmount: lateFeeAmount,
        discountAmount: discountAmount,
        discount: discountAmount,
        advanceApplied: Number(c.advanceApplied || 0),
        snapshotTotalDue: totalAmount,
        totalDue: totalAmount,
        totalAmount: totalAmount,
        amountReceived: paidAmount,
        paidAmount: paidAmount,
        settledViaArrearsAmount,
        settledAmount: settledViaArrearsAmount,
        settledByChallanNo,
        settledByChallanId,
        totalSettledAmount,
        isSettledViaArrears: settledViaArrearsAmount > 0,
        remainingAmount: remainingAmount,
        heads: c.challanHeads || [],
        headsAmount: Number(c.headsAmount || 0),
        arrearAllocations: c.arrearAllocations || [],
        advanceAllocations: c.advanceAllocations || [],
        walletName: c.walletName || c.walletId?.name || '',
        transactions: txs
      };
    });

    const studentInstallments = Array.isArray(student.installments) ? student.installments : [];
    const matchedChallanIds = new Set();

    let mappedInstallments = [];

    if (studentInstallments.length > 0) {
      mappedInstallments = studentInstallments.map((inst, index) => {
        const matchingChallans = mappedChallans.filter(c => {
          const idMatch = c.installmentId && inst._id && c.installmentId.toString() === inst._id.toString();
          const numMatch = c.installmentNumber != null && inst.installmentNumber != null && Number(c.installmentNumber) === Number(inst.installmentNumber);
          const monthMatch = c.month && inst.month && c.month.trim().toLowerCase() === inst.month.trim().toLowerCase();
          return idMatch || numMatch || monthMatch;
        });

        matchingChallans.forEach(c => matchedChallanIds.add(c.id));

        const hasChallan = matchingChallans.length > 0;
        const primaryChallan = matchingChallans[0];

        const basePayable = Number(inst.basePayable ?? (primaryChallan ? primaryChallan.basePayable : inst.amount) ?? 0);
        const arrears = Number(primaryChallan ? primaryChallan.arrearsAmount : (inst.arrears || 0));
        const lateFeeFine = Number(primaryChallan ? primaryChallan.lateFeeAmount : (inst.lateFeeRatePerDay || 0));
        const discount = Number(primaryChallan ? primaryChallan.discount : 0);
        const totalAmount = Number(primaryChallan ? primaryChallan.totalAmount : (inst.totalAmount || inst.amount || 0));
        const paidAmount = hasChallan
          ? matchingChallans.reduce((sum, c) => sum + Number(c.paidAmount || 0), 0)
          : Number(inst.paidAmount || 0);
        const settledViaArrearsTotal = matchingChallans.reduce((sum, c) => sum + Number(c.settledViaArrearsAmount || 0), 0);
        const totalSettled = matchingChallans.reduce((sum, c) => sum + Number(c.totalSettledAmount || c.paidAmount || 0), paidAmount);
        const isSettled = matchingChallans.some(c => c.status === 'SETTLED') || (hasChallan && totalSettled >= totalAmount && totalAmount > 0 && settledViaArrearsTotal > 0);
        const pendingAmount = isSettled ? 0 : Math.max(0, totalAmount - (hasChallan ? totalSettled : paidAmount));

        let status = inst.status || 'PENDING';
        if (hasChallan) {
          if (matchingChallans.some(c => c.status === 'PAID')) {
            status = 'PAID';
          } else if (isSettled || matchingChallans.some(c => c.status === 'SETTLED')) {
            status = 'SETTLED';
          } else if (matchingChallans.some(c => c.status === 'PARTIAL') || (totalSettled > 0 && totalSettled < totalAmount)) {
            status = 'PARTIAL';
          } else if (matchingChallans.every(c => c.status === 'VOID')) {
            status = 'VOID';
          } else {
            status = primaryChallan?.status || 'PENDING';
          }
        } else {
          if (paidAmount >= totalAmount && totalAmount > 0) {
            status = 'PAID';
          } else if (paidAmount > 0) {
            status = 'PARTIAL';
          }
        }

        return {
          id: inst._id?.toString() || `inst-${index + 1}`,
          _id: inst._id?.toString() || `inst-${index + 1}`,
          installmentNumber: inst.installmentNumber || (index + 1),
          month: inst.month || (primaryChallan?.month || ''),
          dueDate: inst.dueDate || primaryChallan?.dueDate,
          sessionId: inst.sessionId || student.sessionId?._id || student.sessionId,
          sessionName: student.sessionId?.name || '',
          basePayable,
          arrears,
          lateFeeFine,
          discount,
          totalAmount,
          paidAmount,
          settledViaArrearsAmount: settledViaArrearsTotal,
          settledByChallanNo: matchingChallans.find(c => c.settledByChallanNo)?.settledByChallanNo || '',
          totalSettledAmount: totalSettled,
          pendingAmount,
          status,
          challanGenerated: hasChallan || inst.challanGenerated || false,
          isLocked: inst.isLocked || false,
          challans: matchingChallans
        };
      });
    }

    // Any challans not matched to student.installments (or if student had no installments array)
    const unmatchedChallans = mappedChallans.filter(c => !matchedChallanIds.has(c.id));
    if (unmatchedChallans.length > 0) {
      if (mappedInstallments.length === 0) {
        unmatchedChallans.forEach((c, idx) => {
          mappedInstallments.push({
            id: c.id,
            _id: c.id,
            installmentNumber: c.installmentNumber || (idx + 1),
            month: c.month || '',
            dueDate: c.dueDate,
            sessionId: c.sessionId || student.sessionId?._id || student.sessionId,
            sessionName: student.sessionId?.name || '',
            basePayable: c.basePayable,
            arrears: c.arrearsAmount,
            lateFeeFine: c.lateFeeAmount,
            discount: c.discount,
            totalAmount: c.totalAmount,
            paidAmount: c.paidAmount,
            pendingAmount: c.remainingAmount,
            status: c.status,
            challanGenerated: true,
            isLocked: false,
            challans: [c]
          });
        });
      } else {
        mappedInstallments.push({
          id: 'extra-challans',
          _id: 'extra-challans',
          installmentNumber: 'Supplementary',
          month: 'Other',
          dueDate: unmatchedChallans[0]?.dueDate,
          sessionId: student.sessionId?._id || student.sessionId,
          sessionName: student.sessionId?.name || '',
          basePayable: unmatchedChallans.reduce((s, c) => s + c.basePayable, 0),
          arrears: unmatchedChallans.reduce((s, c) => s + c.arrearsAmount, 0),
          lateFeeFine: unmatchedChallans.reduce((s, c) => s + c.lateFeeAmount, 0),
          discount: unmatchedChallans.reduce((s, c) => s + c.discount, 0),
          totalAmount: unmatchedChallans.reduce((s, c) => s + c.totalAmount, 0),
          paidAmount: unmatchedChallans.reduce((s, c) => s + c.paidAmount, 0),
          pendingAmount: unmatchedChallans.reduce((s, c) => s + c.remainingAmount, 0),
          status: unmatchedChallans.every(c => c.status === 'PAID') ? 'PAID' : (unmatchedChallans.some(c => c.paidAmount > 0) ? 'PARTIAL' : 'PENDING'),
          challanGenerated: true,
          isLocked: false,
          challans: unmatchedChallans
        });
      }
    }

    return mappedInstallments;
  }
}

module.exports = new FeeService();
