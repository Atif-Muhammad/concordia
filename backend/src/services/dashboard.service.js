const mongoose = require('mongoose');
const {
  Student,
  Staff,
  FeeChallan,
  ExtraChallan,
  HostelChallan,
  Attendance,
  Leave,
  FrontOfficeInquiry,
  FrontOfficeComplaint,
  FrontOfficeVisitor,
  FrontOfficeContact,
  Program,
  Class,
  Section,
  Subject,
  Exam,
  HostelRoom,
  HostelRegistration,
  HostelExpense,
  InventoryItem,
  AdvanceSalary,
  FinanceIncome,
  FinanceExpense,
  Wallet,
  AcademicSession,
  FeeHead,
  FeeChallanLine,
  ExtraChallanLine,
  HostelChallanLine,
  HostelFeePayment,
  StudentCreditLedger,
} = require('../models');
const {
  buildStudentStatusCondition,
  withActiveStudentFilter,
  getActiveStudentIds,
} = require('../utils/studentStatus');
const { loadChallanLines } = require('./reports/feeCalculations');
const { loadExtraChallanLines } = require('./extra.payment.service');
const { loadHostelChallanLines } = require('./hostel.payment.service');

const CLOSED_STATUSES = new Set(['PAID', 'SETTLED']);
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
// Finance entries store their date as YYYY-MM-DD text
const inDateRange = (dateStr, from, to) => {
  if (!from) return true;
  const d = String(dateStr || '').slice(0, 10);
  return d >= from && d <= to;
};

class DashboardService {
  _buildSessionFilters(sessionId) {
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
    return { sessionMatch, studentSessionMatch };
  }

  /**
   * 1. Student Statistics
   */
  async getStudentsStats(sessionId) {
    const { studentSessionMatch } = this._buildSessionFilters(sessionId);
    const hasSessionMatch = Object.keys(studentSessionMatch).length > 0;
    const withSession = (condition) => (hasSessionMatch ? { $and: [studentSessionMatch, condition] } : condition);

    const [
      enrolledTotal,
      activeStudents,
      expelledStudents,
      struckOffStudents,
      passedOutStudents,
      studentsWithProg,
    ] = await Promise.all([
      Student.countDocuments(studentSessionMatch).catch(() => 0),
      Student.countDocuments(withActiveStudentFilter(studentSessionMatch)).catch(() => 0),
      Student.countDocuments(withSession(buildStudentStatusCondition('EXPELLED'))).catch(() => 0),
      Student.countDocuments(withSession(buildStudentStatusCondition('STRUCK_OFF'))).catch(() => 0),
      Student.countDocuments(withSession(buildStudentStatusCondition('GRADUATED'))).catch(() => 0),
      Student.find(withActiveStudentFilter(studentSessionMatch)).select('programId status').populate('programId', 'name level').lean().catch(() => []),
    ]);

    const byProgram = { intermediate: 0, diploma: 0, bs: 0, shortCourse: 0, coaching: 0 };
    const programCountMap = {};

    for (const s of studentsWithProg) {
      const p = s.programId;
      const pName = p?.name || 'General';
      programCountMap[pName] = (programCountMap[pName] || 0) + 1;

      const level = (p?.level || '').toUpperCase();
      const name = (p?.name || '').toLowerCase();

      if (level === 'INTERMEDIATE' || name.includes('fsc') || name.includes('fa') || name.includes('ics') || name.includes('inter')) {
        byProgram.intermediate++;
      } else if (level === 'DIPLOMA' || name.includes('diploma') || name.includes('dit')) {
        byProgram.diploma++;
      } else if (level === 'UNDERGRADUATE' || name.includes('bs') || name.includes('bachelor')) {
        byProgram.bs++;
      } else if (level === 'SHORT_COURSE' || name.includes('short')) {
        byProgram.shortCourse++;
      } else if (level === 'COACHING' || name.includes('coach')) {
        byProgram.coaching++;
      } else {
        byProgram.intermediate++;
      }
    }

    const programDistribution = Object.entries(programCountMap).map(([name, value]) => ({
      name,
      value
    }));

    return {
      totalStudents: activeStudents,
      enrolledStudents: enrolledTotal,
      activeStudents,
      expelledStudents,
      struckOffStudents,
      passedOutStudents,
      total: activeStudents,
      active: activeStudents,
      expelled: expelledStudents,
      struckOff: struckOffStudents,
      passedOut: passedOutStudents,
      byStatus: {
        active: activeStudents,
        expelled: expelledStudents,
        struckOff: struckOffStudents,
        passedOut: passedOutStudents
      },
      byProgram,
      programDistribution
    };
  }

  /** Session scope: the session doc (for its date range) and the filters used to pick its challans. */
  async _feeScope(sessionId) {
    const { sessionMatch, studentSessionMatch } = this._buildSessionFilters(sessionId);
    const hasSession = Boolean(sessionMatch.sessionId);
    const [session, sessionStudentIds] = await Promise.all([
      hasSession ? AcademicSession.findById(sessionMatch.sessionId).select('name startDate endDate').lean().catch(() => null) : null,
      hasSession ? Student.find(studentSessionMatch).distinct('_id').catch(() => []) : [],
    ]);
    // Hostel challans carry no session: a selected session takes those due inside its dates
    const hostelFilter = {};
    if (hasSession && session?.startDate && session?.endDate) {
      hostelFilter.dueDate = { $gte: new Date(session.startDate), $lte: new Date(session.endDate) };
    }
    return {
      hasSession,
      session,
      sessionStudentIds,
      feeFilter: sessionMatch,
      extraFilter: hasSession ? { $or: [{ sessionId: sessionMatch.sessionId }, { studentId: { $in: sessionStudentIds } }] } : {},
      hostelFilter,
    };
  }

  /**
   * Item-level money of a set of challans (same numbers as the fee reports): paid = money in the challans'
   * items, pending = what open challans' items still owe (each item once, on its own challan; carried-forward
   * challans keep their items, the newer challan only shows them as arrears). Pending counts active students
   * only (dashboard rule); what inactive students still owe is returned apart as inactivePending. Hostel
   * challans of outside boarders (no student) count as active.
   */
  _sumChallanItems(challans, linesById, activeStudentSet, counts, allowExternalNull = false) {
    const out = { billed: 0, discount: 0, paid: 0, pending: 0, inactivePending: 0, problems: [] };
    const today = new Date();
    for (const c of challans) {
      const status = String(c.status || '').toUpperCase();
      if (status === 'VOID') continue;
      const entry = linesById.get(String(c._id));
      if (!entry || entry.origin === 'error') { out.problems.push(c.challanNo); continue; }
      const closed = CLOSED_STATUSES.has(status);
      let owed = 0;
      for (const l of entry.lines) {
        const billed = Number(l.billed) || 0;
        const discount = Number(l.discount) || 0;
        const paid = Number(l.paid) || 0;
        out.billed += billed;
        out.discount += discount;
        out.paid += paid;
        if (!closed) owed += Math.max(0, billed - discount - paid);
      }
      const sId = String(c.studentId?._id || c.studentId || '');
      const isActive = sId ? activeStudentSet.has(sId) : allowExternalNull;
      if (closed) { counts.paid += 1; continue; }
      if (!isActive) { out.inactivePending += owed; continue; }
      out.pending += owed;
      if (status === 'SUPERSEDED') continue; // shown through the newer challan that carries it
      if (owed > 0) {
        if (status === 'OVERDUE' || (c.dueDate && new Date(c.dueDate) < today)) counts.overdue += 1;
        else counts.pending += 1;
      }
    }
    return out;
  }

  /**
   * 2. Fee Statistics — computed by the same item-level engines as the fee reports
   */
  async getFeesStats(sessionId) {
    const scope = await this._feeScope(sessionId);
    const [challans, extraChallans, hostelChallans, rawActiveStudentIds, credit, thisMonth] = await Promise.all([
      FeeChallan.find(scope.feeFilter).lean().catch(() => []),
      ExtraChallan.find(scope.extraFilter).lean().catch(() => []),
      HostelChallan.find(scope.hostelFilter).lean().catch(() => []),
      getActiveStudentIds(Student).catch(() => []),
      StudentCreditLedger.aggregate([
        { $match: { status: 'AVAILABLE', remainingAmount: { $gt: 0 }, ...(scope.hasSession ? { studentId: { $in: scope.sessionStudentIds } } : {}) } },
        { $group: { _id: null, total: { $sum: '$remainingAmount' } } },
      ]).catch(() => []),
      this._collectionInRange(sessionId, null, null),
    ]);
    const activeStudentSet = new Set((rawActiveStudentIds || []).map(id => id.toString()));

    const [feeLines, extraLines, hostelLines] = await Promise.all([
      loadChallanLines(challans, { FeeChallanLine, FeeHead }),
      loadExtraChallanLines(extraChallans, { ExtraChallanLine, FeeHead }),
      loadHostelChallanLines(hostelChallans, { HostelChallanLine, FeeHead }),
    ]);

    const counts = { paid: 0, pending: 0, overdue: 0 };
    const fee = this._sumChallanItems(challans, feeLines, activeStudentSet, counts);
    const extra = this._sumChallanItems(extraChallans, extraLines, activeStudentSet, counts);
    const hostel = this._sumChallanItems(hostelChallans, hostelLines, activeStudentSet, counts, true);
    const advanceCreditHeld = Number(credit?.[0]?.total || 0);

    const totalFeeCollected = fee.paid + extra.paid + hostel.paid;
    const pendingAmount = fee.pending + extra.pending + hostel.pending;
    const breakdownOf = (x) => ({
      collected: x.paid,
      outstanding: x.pending,
      billed: x.billed,
      discount: x.discount,
      inactiveOutstanding: x.inactivePending,
    });

    return {
      totalFeeCollected,
      pendingAmount,
      advanceCreditHeld,
      // Same as the Fee Collection report for the current month (fee + extra challans)
      thisMonth,
      totalChallans: challans.length,
      paidChallans: counts.paid,
      pendingChallans: counts.pending,
      overdueChallans: counts.overdue,
      extraChallans: extraChallans.length,
      regularRevenue: fee.paid,
      hostelRevenue: hostel.paid,
      extraRevenue: extra.paid,
      installmentPendingAmount: fee.pending,
      hostelPendingAmount: hostel.pending,
      extraPendingAmount: extra.pending,
      breakdown: {
        installment: breakdownOf(fee),
        hostel: breakdownOf(hostel),
        extraChallans: breakdownOf(extra),
      },
      byStatus: counts,
      problems: [...fee.problems, ...extra.problems, ...hostel.problems],
    };
  }

  /**
   * Collection in a date range, from the Fee Collection report itself (fee + extra challans), so the dashboard
   * and the report always agree. No dates = the current month (the report's default).
   */
  async _collectionInRange(sessionId, dateFrom, dateTo) {
    // Required here to avoid a load-order cycle (the reports module pulls in many services)
    const { HANDLERS } = require('./reports/fees.reports');
    const query = { sessionId: sessionId || 'all' };
    if (dateFrom) query.dateFrom = dateFrom;
    if (dateTo) query.dateTo = dateTo;
    try {
      const report = await HANDLERS['fees-collection-register'](query, null);
      const kpi = (key) => Number(report.kpis.find(k => k.key === key)?.rawValue || 0);
      const range = report.selectedFilters?.find?.(f => f.label === 'Date Range')?.value || '';
      return { collected: kpi('collected'), pending: kpi('pending'), advanceHeld: kpi('advanceHeld'), range };
    } catch (err) {
      console.error('Dashboard: collection report failed', err);
      return { collected: 0, pending: 0, advanceHeld: 0, range: '' };
    }
  }

  /** Hostel money paid per calendar month (YYYY-MM): item-level payments by payment date, older challans by paid date. */
  async _hostelCollectionByMonth(hostelFilter) {
    const byMonth = new Map();
    const add = (d, amt) => {
      if (!d || !(amt > 0)) return;
      const dt = new Date(d);
      const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
      byMonth.set(key, (byMonth.get(key) || 0) + amt);
    };
    const challans = await HostelChallan.find(hostelFilter).lean().catch(() => []);
    if (challans.length === 0) return byMonth;
    const ids = new Set(challans.map(c => String(c._id)));
    const [lines, payments] = await Promise.all([
      loadHostelChallanLines(challans, { HostelChallanLine, FeeHead }),
      HostelFeePayment.find({ status: 'POSTED', 'allocations.challanId': { $in: challans.map(c => c._id) } }).lean().catch(() => []),
    ]);
    const allocatedByLine = new Map();
    for (const p of payments) {
      for (const a of p.allocations || []) {
        if (!ids.has(String(a.challanId))) continue;
        add(p.paidDate, Number(a.amount || 0));
        allocatedByLine.set(String(a.lineId), (allocatedByLine.get(String(a.lineId)) || 0) + Number(a.amount || 0));
      }
    }
    // Money already on the items before item-level payments existed
    for (const c of challans) {
      if (String(c.status).toUpperCase() === 'VOID') continue;
      const entry = lines.get(String(c._id));
      if (!entry || entry.origin === 'error') continue;
      for (const l of entry.lines) {
        const older = Number(l.paid || 0) - (entry.origin === 'v2' ? (allocatedByLine.get(String(l._id)) || 0) : 0);
        add(c.paidDate || c.paidAt || c.updatedAt, older);
      }
    }
    return byMonth;
  }

  /**
   * 3. Attendance Statistics
   */
  async getAttendanceStats(sessionId) {
    const { studentSessionMatch } = this._buildSessionFilters(sessionId);

    const activeStudentIds = await getActiveStudentIds(Student, studentSessionMatch).catch(() => []);
    const attnFilter = {
      $or: [
        { studentId: { $in: activeStudentIds } },
        { role: { $ne: 'STUDENT' }, studentId: { $exists: false } },
        { role: { $ne: 'STUDENT' }, studentId: null },
      ]
    };

    const allAttn = await Attendance.find(attnFilter).lean().catch(() => []);
    const today = new Date().toISOString().split('T')[0];

    const todayRecords = allAttn.filter(a => a.date === today);
    const todayPresent = todayRecords.filter(a => ['PRESENT', 'present', 'Present'].includes(a.status)).length;
    const todayAbsent = todayRecords.filter(a => ['ABSENT', 'absent', 'Absent'].includes(a.status)).length;
    const todayLeave = todayRecords.filter(a => ['LEAVE', 'leave', 'Leave', 'HALF_DAY'].includes(a.status)).length;
    const todayTotal = todayPresent + todayAbsent + todayLeave;
    const todayRate = todayTotal > 0 ? Math.round((todayPresent / todayTotal) * 100) : 0;

    const sessionPresent = allAttn.filter(a => ['PRESENT', 'present', 'Present'].includes(a.status)).length;
    const sessionAbsent = allAttn.filter(a => ['ABSENT', 'absent', 'Absent'].includes(a.status)).length;
    const sessionLeave = allAttn.filter(a => ['LEAVE', 'leave', 'Leave', 'HALF_DAY'].includes(a.status)).length;
    const sessionTotal = sessionPresent + sessionAbsent + sessionLeave;
    const overallRate = sessionTotal > 0 ? Math.round((sessionPresent / sessionTotal) * 100) : 0;

    return {
      today: {
        present: todayPresent,
        absent: todayAbsent,
        leave: todayLeave,
        total: todayTotal,
        rate: todayRate
      },
      todayAttendance: todayPresent,
      totalRecords: sessionTotal,
      overallRate,
      byStatus: {
        present: todayTotal > 0 ? todayPresent : sessionPresent,
        absent: todayTotal > 0 ? todayAbsent : sessionAbsent,
        leave: todayTotal > 0 ? todayLeave : sessionLeave
      }
    };
  }

  /**
   * 4. Staff Statistics
   */
  async getStaffStats(sessionId) {
    const [totalStaff, teachingStaff, nonTeachingStaff, supportingStaff] = await Promise.all([
      Staff.countDocuments({ status: { $in: ['ACTIVE', 'Active'] } }).catch(() => 0),
      Staff.countDocuments({ status: { $in: ['ACTIVE', 'Active'] }, isTeaching: true }).catch(() => 0),
      Staff.countDocuments({ status: { $in: ['ACTIVE', 'Active'] }, isNonTeaching: true }).catch(() => 0),
      Staff.countDocuments({ status: { $in: ['ACTIVE', 'Active'] }, isSupportingStaff: true }).catch(() => 0),
    ]);

    return {
      totalStaff,
      teachingStaff,
      nonTeachingStaff,
      supportingStaff,
      total: totalStaff,
      teaching: teachingStaff,
      nonTeaching: nonTeachingStaff,
      supporting: supportingStaff
    };
  }

  /**
   * 5. Finance Statistics
   */
  async getFinanceStats(sessionId) {
    const [feeStats, scope] = await Promise.all([this.getFeesStats(sessionId), this._feeScope(sessionId)]);
    // A selected session takes the income / expenses dated inside it
    const from = scope.session?.startDate ? ymd(new Date(scope.session.startDate)) : null;
    const to = scope.session?.endDate ? ymd(new Date(scope.session.endDate)) : null;

    const [incomes, expenses, hostelExpenses, wallets, corrections] = await Promise.all([
      FinanceIncome.find().lean().catch(() => []),
      FinanceExpense.find({ status: { $ne: 'Rejected' } }).lean().catch(() => []),
      HostelExpense.find().lean().catch(() => []),
      Wallet.find({ status: 'ACTIVE' }).lean().catch(() => []),
      // Credit the legacy-data rebuild used to pay closed challans with no cash behind it (the amount is billed
      // again on the student's open challan as "Advance credit correction"), so it is not money received
      StudentCreditLedger.aggregate([
        { $match: { notes: /^Credit correction:/, ...(scope.hasSession ? { studentId: { $in: scope.sessionStudentIds } } : {}) } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]).catch(() => []),
    ]);
    const creditCorrections = Number(corrections?.[0]?.total || 0);
    const inScope = (x) => inDateRange(x.date || x.createdAt?.toISOString?.(), from, to);

    const directIncome = incomes.filter(inScope).reduce((sum, i) => sum + Number(i.amount || 0), 0);
    const directExpense = expenses.filter(inScope).reduce((sum, e) => sum + Number(e.amount || 0), 0);
    const totalHostelExpense = hostelExpenses.filter(inScope).reduce((sum, e) => sum + Number(e.amount || 0), 0);
    const totalWalletBalance = wallets.reduce((sum, w) => sum + Number(w.currentBalance || 0), 0);

    // Fee money received = money paid into challan items + overpayments still held as advance credit
    // - item payments made with correction credit (no cash)
    const feesReceived = feeStats.totalFeeCollected + feeStats.advanceCreditHeld - creditCorrections;
    const totalInflow = directIncome + feesReceived;
    const totalOutflow = directExpense + totalHostelExpense;
    const totalPending = feeStats.pendingAmount;
    const netBalance = totalInflow - totalOutflow;

    return {
      totalInflow,
      totalOutflow,
      totalPending,
      netBalance,
      monthlyIncome: totalInflow,
      monthlyExpense: totalOutflow,
      totalReceivable: totalPending,
      totalWalletBalance,
      collectedThisMonth: feeStats.thisMonth?.collected || 0,
      thisMonthRange: feeStats.thisMonth?.range || '',
      breakdown: {
        directIncome,
        feesCollected: feeStats.totalFeeCollected,
        advanceCreditHeld: feeStats.advanceCreditHeld,
        creditCorrections,
        feesReceived,
        directExpense,
        hostelExpense: totalHostelExpense
      }
    };
  }

  /**
   * 6. Charts Data (Monthly Fee Collections and Weekly Attendance Trends)
   */
  async getChartsData(sessionId) {
    const { studentSessionMatch } = this._buildSessionFilters(sessionId);
    const scope = await this._feeScope(sessionId);

    const activeSessionAttendanceIds = await getActiveStudentIds(Student, studentSessionMatch).catch(() => []);
    const allAttn = await Attendance.find({
      $or: [
        { studentId: { $in: activeSessionAttendanceIds } },
        { role: { $ne: 'STUDENT' }, studentId: { $exists: false } },
        { role: { $ne: 'STUDENT' }, studentId: null },
      ]
    }).lean().catch(() => []);

    // Months: the session's months up to this month (and on to the last due date still owed); "all" starts at
    // the first challan. Money is loaded once for the whole span (same rules as the Fee Collection report) and
    // split by the month it was paid; pending is what active students still owe, by due month.
    const now = new Date();
    // Money can be paid before the session starts (admissions), so start at the earliest payment too
    const [earliest] = await FeeChallan.aggregate([
      { $match: { ...scope.feeFilter, status: { $ne: 'VOID' } } },
      { $group: { _id: null, paid: { $min: '$paidDate' }, created: { $min: '$createdAt' }, due: { $min: '$dueDate' } } },
    ]).catch(() => []);
    const candidates = [scope.session?.startDate, earliest?.paid, earliest?.created, earliest?.due]
      .filter(Boolean).map(d => new Date(d)).filter(d => !Number.isNaN(d.getTime()));
    const first = candidates.length > 0
      ? new Date(Math.min(...candidates.map(d => d.getTime())))
      : new Date(now.getFullYear(), now.getMonth(), 1);
    const lastDue = await FeeChallan.findOne({ ...scope.feeFilter, status: { $nin: ['VOID', 'PAID', 'SETTLED'] } })
      .sort({ dueDate: -1 }).select('dueDate').lean().catch(() => null);
    let last = lastDue?.dueDate && new Date(lastDue.dueDate) > now ? new Date(lastDue.dueDate) : now;
    if (scope.session?.endDate && new Date(scope.session.endDate) < last) last = new Date(scope.session.endDate);

    const months = [];
    for (let d = new Date(first.getFullYear(), first.getMonth(), 1); d <= last && months.length < 36; d = new Date(d.getFullYear(), d.getMonth() + 1, 1)) {
      months.push(d);
    }
    const spansYears = months.some(m => m.getFullYear() !== now.getFullYear());
    const monthKeyOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const buckets = new Map(months.map(d => [monthKeyOf(d), {
      month: `${MONTH_NAMES[d.getMonth()]}${spansYears ? ` ${String(d.getFullYear()).slice(2)}` : ''}`,
      monthKey: monthKeyOf(d),
      collected: 0,
      pending: 0,
    }]));

    if (months.length > 0) {
      const start = new Date(months[0].getFullYear(), months[0].getMonth(), 1);
      const lastMonth = months[months.length - 1];
      const end = new Date(lastMonth.getFullYear(), lastMonth.getMonth() + 1, 0, 23, 59, 59, 999);
      const { loadCollectionEntries } = require('./reports/fees.reports');
      const [entries, hostelByMonth, rawActiveIds] = await Promise.all([
        loadCollectionEntries({ start, end, sessionId: scope.hasSession ? scope.feeFilter.sessionId : null }),
        this._hostelCollectionByMonth(scope.hostelFilter),
        getActiveStudentIds(Student).catch(() => []),
      ]);
      const activeStudentSet = new Set((rawActiveIds || []).map(String));
      for (const e of entries.money) {
        const b = buckets.get(monthKeyOf(e.date));
        if (b) b.collected += e.amount;
      }
      // Pending counts active students only, like the Installment Fees card
      for (const e of entries.pending) {
        if (!activeStudentSet.has(e.studentId)) continue;
        const b = buckets.get(monthKeyOf(e.dueDate));
        if (b) b.pending += e.amount;
      }
      for (const [key, amount] of hostelByMonth) {
        const b = buckets.get(key);
        if (b) b.collected += amount;
      }
    }
    const perMonth = Array.from(buckets.values()).map(b => ({ ...b, collected: Math.round(b.collected), pending: Math.round(b.pending) }));
    // Drop empty months at the start and end
    let a = 0; let b = perMonth.length;
    while (a < b && perMonth[a].collected === 0 && perMonth[a].pending === 0) a += 1;
    while (b > a && perMonth[b - 1].collected === 0 && perMonth[b - 1].pending === 0) b -= 1;
    const monthlyFeeCollection = a < b ? perMonth.slice(a, b) : perMonth.slice(-6);

    const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const weekdayMap = {};
    for (const day of weekdays) {
      weekdayMap[day] = { present: 0, total: 0 };
    }

    // Weekday by lookup (toLocaleDateString per record is slow on thousands of records). Attendance dates are
    // YYYY-MM-DD text, which parses as UTC midnight, so the UTC weekday is the calendar weekday.
    const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    for (const a of allAttn) {
      if (!a.date) continue;
      const d = new Date(a.date);
      if (Number.isNaN(d.getTime())) continue;
      const isDateOnly = typeof a.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(a.date);
      const dayName = DAY_NAMES[isDateOnly ? d.getUTCDay() : d.getDay()];
      if (weekdayMap[dayName]) {
        const st = (a.status || '').toUpperCase();
        if (st === 'PRESENT') {
          weekdayMap[dayName].present++;
          weekdayMap[dayName].total++;
        } else if (['ABSENT', 'LEAVE', 'HALF_DAY'].includes(st)) {
          weekdayMap[dayName].total++;
        }
      }
    }

    const weeklyAttendance = weekdays.map(day => {
      const stats = weekdayMap[day];
      const rate = stats.total > 0 ? Math.round((stats.present / stats.total) * 100) : 0;
      return { day, rate };
    });

    return {
      monthlyFeeCollection,
      weeklyAttendance
    };
  }

  /**
   * 7. Class-wise Average Tuition Fee
   */
  async getAverageTuitionByClass(sessionId) {
    const match = withActiveStudentFilter();
    if (sessionId && sessionId !== 'all') {
      try {
        const sId = new mongoose.Types.ObjectId(sessionId);
        match.$or = [
          { sessionId: sId },
          { 'academicRecords.sessionId': sId },
          { 'installments.sessionId': sId }
        ];
      } catch (e) {
        // If not a valid ObjectId, ignore
      }
    }

    const results = await Student.aggregate([
      { $match: match },
      { $group: {
        _id: '$classId',
        totalStudents: { $sum: 1 },
        totalDecidedFee: { $sum: '$tuitionFee' },
        averageTuitionFee: { $avg: '$tuitionFee' },
      }},
      { $lookup: { from: 'classes', localField: '_id', foreignField: '_id', as: 'classDoc' }},
      { $unwind: { path: '$classDoc', preserveNullAndEmptyArrays: true }},
      { $lookup: { from: 'programs', localField: 'classDoc.programId', foreignField: '_id', as: 'programDoc' }},
      { $unwind: { path: '$programDoc', preserveNullAndEmptyArrays: true }},
      { $project: {
        className: { $ifNull: ['$classDoc.name', 'Unassigned Class'] },
        programName: { $ifNull: ['$programDoc.name', 'General'] },
        totalStudents: 1,
        totalDecidedFee: 1,
        averageTuitionFee: { $round: [{ $ifNull: ['$averageTuitionFee', 0] }, 0] },
      }},
      { $sort: { programName: 1, className: 1 }},
    ]);

    return results;
  }

  /**
   * 8. Comprehensive Stats (combines all modules)
   */
  async getStats(sessionId) {
    const [studentsStats, feesStats, attendanceStats, staffStats, financeStats, activeStudentIds] = await Promise.all([
      this.getStudentsStats(sessionId),
      this.getFeesStats(sessionId),
      this.getAttendanceStats(sessionId),
      this.getStaffStats(sessionId),
      this.getFinanceStats(sessionId),
      getActiveStudentIds(Student).catch(() => []),
    ]);

    const [
      pendingInquiries,
      totalVisitors,
      pendingComplaints,
      totalCalls,
      totalPrograms,
      totalClasses,
      totalSections,
      totalSubjects,
      totalRooms,
      activeHostelResidents,
      totalInventoryItems,
      lowStockItems,
      pendingLeaves,
      pendingAdvanceSalary,
      totalExams
    ] = await Promise.all([
      FrontOfficeInquiry.countDocuments({ status: { $in: ['NEW', 'New', 'Pending', 'PENDING'] } }).catch(() => 0),
      FrontOfficeVisitor.countDocuments().catch(() => 0),
      FrontOfficeComplaint.countDocuments({ status: { $in: ['Pending', 'PENDING', 'New', 'NEW'] } }).catch(() => 0),
      FrontOfficeContact.countDocuments().catch(() => 0),
      Program.countDocuments().catch(() => 0),
      Class.countDocuments().catch(() => 0),
      Section.countDocuments().catch(() => 0),
      Subject.countDocuments().catch(() => 0),
      HostelRoom.countDocuments().catch(() => 0),
      HostelRegistration.countDocuments({
        status: { $in: ['ACTIVE', 'Active', 'active'] },
        $or: [{ studentId: null }, { studentId: { $exists: false } }, { studentId: { $in: activeStudentIds } }]
      }).catch(() => 0),
      InventoryItem.countDocuments().catch(() => 0),
      InventoryItem.countDocuments({
        $expr: { $lte: [{ $ifNull: ['$quantity', 0] }, { $ifNull: ['$reorderLevel', 5] }] }
      }).catch(() => 0),
      Leave.countDocuments({
        status: { $in: ['Pending', 'PENDING'] },
        $or: [{ applicantType: { $ne: 'STUDENT' } }, { studentId: { $in: activeStudentIds } }]
      }).catch(() => 0),
      AdvanceSalary.countDocuments({ status: { $in: ['Pending', 'PENDING'] } }).catch(() => 0),
      Exam.countDocuments().catch(() => 0),
    ]);

    return {
      // Direct root properties for compatibility
      totalStudents: studentsStats.totalStudents,
      activeStudents: studentsStats.activeStudents,
      totalStaff: staffStats.totalStaff,
      teachingStaff: staffStats.teachingStaff,
      nonTeachingStaff: staffStats.nonTeachingStaff,
      supportingStaff: staffStats.supportingStaff,
      todayAttendance: attendanceStats.todayAttendance,
      pendingInquiries,
      pendingComplaints,
      totalFeeCollected: feesStats.totalFeeCollected,
      pendingAmount: feesStats.pendingAmount,
      totalInflow: financeStats.totalInflow,
      totalOutflow: financeStats.totalOutflow,
      netBalance: financeStats.netBalance,
      byProgram: studentsStats.byProgram,
      programDistribution: studentsStats.programDistribution,
      byStatus: studentsStats.byStatus,
      breakdown: feesStats.breakdown,
      regularRevenue: feesStats.regularRevenue,
      hostelRevenue: feesStats.hostelRevenue,
      extraRevenue: feesStats.extraRevenue,
      installmentPendingAmount: feesStats.installmentPendingAmount,
      hostelPendingAmount: feesStats.hostelPendingAmount,
      extraPendingAmount: feesStats.extraPendingAmount,

      // Structured module sections
      students: studentsStats,
      staff: staffStats,
      attendance: attendanceStats,
      fees: feesStats,
      finance: financeStats,
      frontOffice: {
        inquiries: pendingInquiries,
        visitors: totalVisitors,
        complaints: pendingComplaints,
        calls: totalCalls,
      },
      academics: {
        programs: totalPrograms,
        classes: totalClasses,
        sections: totalSections,
        subjects: totalSubjects,
      },
      hostel: {
        rooms: totalRooms,
        residents: activeHostelResidents,
      },
      inventory: {
        totalItems: totalInventoryItems,
        lowStock: lowStockItems,
      },
      hr: {
        pendingLeaves,
        pendingAdvanceSalary,
      },
      examination: {
        totalExams,
      },
      complaints: {
        pending: pendingComplaints,
      },
    };
  }
}

module.exports = new DashboardService();
