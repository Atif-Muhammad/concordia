const mongoose = require('mongoose');
const {
  Staff,
  Department,
  Attendance,
  Leave,
  Payroll,
  FinanceExpense,
  Wallet,
  WalletTransaction,
  User,
  ExtraChallan,
  FinanceIncome,
  FeePaymentReceipt,
  FeePayment,
  ExtraFeePayment,
  HostelFeePayment,
} = require('../../models');
const {
  parseMulti,
  toObjectIds,
  applyMultiIdFilter,
  applyMultiStringFilter,
  matchesMultiValue,
  resolveDateRange,
  formatRs,
  formatNum,
  formatPct,
  pctValue,
  formatDate,
  daysBetween,
  maskValue,
  loadUserPermissions,
  canViewPrivateData,
} = require('./reportHelpers');
const { loadCalendar, datesBetween } = require('../workingDays');
const { loadCashFlows } = require('../financeFlows');

// ---------------------------------------------------------------------------
// Shared Helpers (ponytail: keep permission, date, and dept matching concise)
// ---------------------------------------------------------------------------

function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toLocalDateStr(d) {
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return '';
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function safeDateRange(dateFrom, dateTo, defaultDaysBack = 90) {
  const base = resolveDateRange(dateFrom, dateTo, defaultDaysBack);
  // Preserve explicit YYYY-MM-DD strings without UTC-offset shifting
  const startStr = dateFrom && /^\d{4}-\d{2}-\d{2}/.test(String(dateFrom))
    ? String(dateFrom).slice(0, 10)
    : toLocalDateStr(base.start);
  const endStr = dateTo && /^\d{4}-\d{2}-\d{2}/.test(String(dateTo))
    ? String(dateTo).slice(0, 10)
    : toLocalDateStr(base.end);
  const [sy, sm, sd] = startStr.split('-').map(Number);
  const [ey, em, ed] = endStr.split('-').map(Number);
  const start = sy && sm && sd ? new Date(sy, sm - 1, sd, 0, 0, 0, 0) : base.start;
  const end = ey && em && ed ? new Date(ey, em - 1, ed, 23, 59, 59, 999) : base.end;
  return { start, end, startStr, endStr };
}

function monthBounds(monthParam) {
  const target = monthParam && /^\d{4}-\d{2}$/.test(String(monthParam).trim())
    ? String(monthParam).trim()
    : toLocalDateStr(new Date()).slice(0, 7);
  const [year, m] = target.split('-').map(Number);
  const daysInMonth = new Date(year, m, 0).getDate();
  const startStr = `${target}-01`;
  const endStr = `${target}-${String(daysInMonth).padStart(2, '0')}`;
  const start = new Date(year, m - 1, 1, 0, 0, 0, 0);
  const end = new Date(year, m - 1, daysInMonth, 23, 59, 59, 999);
  return { month: target, year, m, daysInMonth, startStr, endStr, start, end };
}

function enumerateDateStrings(startStr, endStr) {
  const dates = [];
  if (!startStr) return dates;
  const [sY, sM, sD] = String(startStr).slice(0, 10).split('-').map(Number);
  const [eY, eM, eD] = String(endStr || startStr).slice(0, 10).split('-').map(Number);
  if (!sY || !sM || !sD) return dates;
  const cur = new Date(sY, sM - 1, sD, 12, 0, 0);
  const last = new Date(eY || sY, (eM || sM) - 1, eD || sD, 12, 0, 0);
  while (cur <= last) {
    dates.push(toLocalDateStr(cur));
    cur.setDate(cur.getDate() + 1);
  }
  return dates;
}

async function resolveContext(ctxOrUser) {
  if (ctxOrUser && ctxOrUser.permCtx) return ctxOrUser;
  const reqUser = ctxOrUser?.reqUser || (ctxOrUser && (ctxOrUser.id || ctxOrUser._id || ctxOrUser.role) ? ctxOrUser : null);
  let permCtx = await loadUserPermissions(reqUser);
  // ponytail: allow inline test permissions when no DB User exists for mock reqUser
  if (!permCtx.userDoc && reqUser?.permissions && !permCtx.isSuper) {
    const raw = reqUser.permissions;
    const normalized = (raw.actions || raw.crud || raw.modules || raw.subModules)
      ? raw
      : { actions: raw, crud: raw };
    permCtx = {
      isSuper: Boolean(raw.all),
      permissions: normalized,
    };
  }
  return { reqUser, permCtx, sessionCtx: ctxOrUser?.sessionCtx || {} };
}

function staffDeptName(staff) {
  return staff?.departmentId?.name || staff?.empDepartment || 'Unassigned';
}

async function resolveDepartmentFilter(departmentId) {
  const raw = parseMulti(departmentId).filter((v) => v !== '*' && !/^all$/i.test(v));
  if (raw.length === 0) return null;
  const idStrs = new Set();
  const nameLowers = new Set();
  const objIds = [];
  for (const v of raw) {
    if (mongoose.Types.ObjectId.isValid(v)) {
      idStrs.add(String(v));
      objIds.push(new mongoose.Types.ObjectId(v));
    } else {
      nameLowers.add(v.trim().toLowerCase());
    }
  }
  if (objIds.length > 0) {
    const depts = await Department.find({ _id: { $in: objIds } }).select('name').lean();
    for (const d of depts) {
      if (d?.name) nameLowers.add(d.name.trim().toLowerCase());
    }
  }
  return { idStrs, nameLowers };
}

function matchesDepartment(staff, deptFilter) {
  if (!deptFilter) return true;
  const sDeptId = staff?.departmentId?._id ? String(staff.departmentId._id) : (staff?.departmentId ? String(staff.departmentId) : '');
  const sDeptName = staffDeptName(staff).toLowerCase();
  if (sDeptId && deptFilter.idStrs?.has(sDeptId)) return true;
  if (sDeptName && deptFilter.nameLowers?.has(sDeptName)) return true;
  return false;
}

function buildSelectedFilters(entries) {
  return entries
    .filter(([, value]) => value !== undefined && value !== null && value !== '' && value !== 'ALL' && value !== 'all')
    .map(([key, value, label]) => ({ key, label: label || key, value: String(value) }));
}

async function resolveLinkedStaffId(reqUser) {
  if (!reqUser) return null;
  if (reqUser.staffId && mongoose.Types.ObjectId.isValid(reqUser.staffId)) {
    return String(reqUser.staffId);
  }
  let userDoc = null;
  if (reqUser.id && mongoose.Types.ObjectId.isValid(reqUser.id)) {
    userDoc = await User.findById(reqUser.id).select('refId email').lean();
  }
  if (userDoc?.refId) return String(userDoc.refId);
  const email = userDoc?.email || reqUser.email;
  if (email) {
    const staff = await Staff.findOne({ email: new RegExp(`^${escapeRegex(email)}$`, 'i') }).select('_id').lean();
    if (staff) return String(staff._id);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Page 32 — Staff & Faculty Employee Register
// ---------------------------------------------------------------------------

async function buildStaffEmployeeRegister(query = {}, ctxOrUser = null) {
  const { permCtx } = await resolveContext(ctxOrUser);
  const canViewPrivate =
    canViewPrivateData(permCtx, 'Staff', 'directory') ||
    canViewPrivateData(permCtx, 'HR & Payroll', 'payroll');

  const deptFilter = await resolveDepartmentFilter(query.departmentId);
  const mongoFilter = {};
  applyMultiStringFilter(mongoFilter, 'status', query.status, { caseInsensitive: true });
  applyMultiStringFilter(mongoFilter, 'designation', query.designation, { caseInsensitive: true });
  if (query.dateFrom || query.dateTo) {
    const { start, end } = safeDateRange(query.dateFrom, query.dateTo, 3650);
    mongoFilter.joinDate = {};
    if (query.dateFrom) mongoFilter.joinDate.$gte = start;
    if (query.dateTo) mongoFilter.joinDate.$lte = end;
  }
  if (query.search && String(query.search).trim()) {
    const re = new RegExp(escapeRegex(String(query.search).trim()), 'i');
    mongoFilter.$or = [
      { name: re },
      { staffId: re },
      { designation: re },
      { empDepartment: re },
      { fatherName: re },
    ];
  }

  const allStaff = await Staff.find(mongoFilter)
    .populate('departmentId', 'name code')
    .sort({ name: 1 })
    .lean();

  const staffList = allStaff.filter(s => matchesDepartment(s, deptFilter));
  const activeStaff = staffList.filter(s => String(s.status || 'ACTIVE').toUpperCase() === 'ACTIVE');
  const isTeach = s => Boolean(s.isTeaching) || String(s.staffType || '').toUpperCase() === 'TEACHING';
  const teachingCount = activeStaff.filter(isTeach).length;
  const adminSupportCount = activeStaff.filter(s => !isTeach(s) || s.isNonTeaching || s.isSupportingStaff).length;
  const deptSet = new Set(staffList.map(s => staffDeptName(s)).filter(Boolean));

  let totalBasicPay = 0;
  const rows = staffList.map(s => {
    const rawBasic = Number(s.basicPay || s.baseSalary || 0);
    if (canViewPrivate) totalBasicPay += rawBasic;
    return {
      _rowId: String(s._id),
      staffId: s.staffId || '—',
      name: s.name || '—',
      department: staffDeptName(s),
      designation: s.designation || '—',
      joinDate: formatDate(s.joinDate),
      status: String(s.status || 'ACTIVE').toUpperCase(),
      phone: canViewPrivate ? (s.phone || '—') : maskValue(s.phone, 4),
      cnic: canViewPrivate ? (s.cnic || '—') : maskValue(s.cnic, 4),
      basicPay: canViewPrivate ? formatRs(rawBasic) : 'Restricted',
      rawBasicPay: canViewPrivate ? rawBasic : null,
    };
  });

  const columns = [
    { key: 'staffId', label: 'Employee ID', align: 'left' },
    { key: 'name', label: 'Name', align: 'left' },
    { key: 'department', label: 'Department', align: 'left' },
    { key: 'designation', label: 'Designation', align: 'left' },
    { key: 'joinDate', label: 'Joining date', align: 'left' },
    { key: 'status', label: 'Status', align: 'center' },
  ];
  if (canViewPrivate) {
    columns.push(
      { key: 'phone', label: 'Phone', align: 'left' },
      { key: 'cnic', label: 'CNIC', align: 'left' },
      { key: 'basicPay', label: 'Basic pay', align: 'right' }
    );
  }

  const totalsRow = rows.length
    ? {
        staffId: 'Total',
        name: `${rows.length} staff member(s)`,
        department: `${deptSet.size} dept(s)`,
        designation: `${teachingCount} teaching / ${adminSupportCount} admin-support`,
        joinDate: '—',
        status: `${activeStaff.length} Active`,
        ...(canViewPrivate ? { phone: '—', cnic: '—', basicPay: formatRs(totalBasicPay) } : {}),
      }
    : null;

  return {
    selectedFilters: buildSelectedFilters([
      ['departmentId', deptFilter?.nameLower || query.departmentId, 'Department'],
      ['designation', query.designation, 'Designation'],
      ['status', query.status, 'Status'],
      ['dateFrom', query.dateFrom, 'Joined from'],
      ['dateTo', query.dateTo, 'Joined to'],
      ['search', query.search, 'Search'],
    ]),
    kpis: [
      { label: 'Active employees', value: formatNum(activeStaff.length), tone: 'info' },
      { label: 'Teaching staff', value: formatNum(teachingCount), tone: 'success' },
      { label: 'Admin / support', value: formatNum(adminSupportCount), tone: 'default' },
      { label: 'Departments', value: formatNum(deptSet.size), tone: 'default' },
    ],
    columns,
    rows,
    totalsRow,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: canViewPrivate ? 'info' : 'warning',
      message: canViewPrivate
        ? `Showing ${rows.length} employee record(s) (${activeStaff.length} active across ${deptSet.size} department(s)).`
        : `Showing ${rows.length} employee record(s). Phone, CNIC, and salary columns are masked because you lack Staff directory or Payroll access.`,
    },
  };
}

// ---------------------------------------------------------------------------
// Page 33 — Staff Attendance & Punctuality
// ---------------------------------------------------------------------------

async function buildStaffAttendancePunctuality(query = {}) {
  const { month, startStr, endStr } = monthBounds(query.month);
  const deptFilter = await resolveDepartmentFilter(query.departmentId);

  const staffFilter = {};
  applyMultiIdFilter(staffFilter, '_id', query.staffId);
  const reqStatuses = parseMulti(query.status)
    .map(s => s.trim().toUpperCase())
    .filter(s => ['ACTIVE', 'TERMINATED', 'RETIRED'].includes(s));
  if (reqStatuses.length > 0) {
    staffFilter.status = reqStatuses.length === 1 ? reqStatuses[0] : { $in: reqStatuses };
  } else if (!staffFilter._id && (!query.status || query.status === 'ACTIVE')) {
    staffFilter.status = 'ACTIVE';
  }

  const allStaff = await Staff.find(staffFilter).populate('departmentId', 'name').sort({ name: 1 }).lean();
  const staffList = allStaff.filter(s => matchesDepartment(s, deptFilter));
  const staffIds = staffList.map(s => s._id);

  const [attendanceRecords, approvedLeaves, holidays] = await Promise.all([
    staffIds.length
      ? Attendance.find({
          staffId: { $in: staffIds },
          role: 'STAFF',
          date: { $regex: `^${escapeRegex(month)}` },
        }).lean()
      : [],
    staffIds.length
      ? Leave.find({
          staffId: { $in: staffIds },
          applicantType: 'STAFF',
          status: { $regex: /^approved$/i },
          fromDate: { $lte: endStr },
          toDate: { $gte: startStr },
        }).lean()
      : [],
    loadCalendar(startStr, endStr),
  ]);

  // Holidays for everyone, ranges and yearly ones (services/workingDays.js)
  const holidayDates = new Set(datesBetween(startStr, endStr).filter(d => holidays.holidayOn(d)));

  // Approved leave dates per staff (kept strictly separate from unapproved absence)
  const approvedLeaveDatesByStaff = new Map();
  approvedLeaves.forEach(l => {
    const sid = String(l.staffId);
    if (!approvedLeaveDatesByStaff.has(sid)) approvedLeaveDatesByStaff.set(sid, new Set());
    const set = approvedLeaveDatesByStaff.get(sid);
    enumerateDateStrings(l.fromDate, l.toDate || l.fromDate).forEach(d => {
      if (d.startsWith(month) && !holidayDates.has(d)) set.add(d);
    });
  });

  const attByStaffDate = new Map();
  attendanceRecords.forEach(rec => {
    const sid = String(rec.staffId);
    if (!attByStaffDate.has(sid)) attByStaffDate.set(sid, new Map());
    attByStaffDate.get(sid).set(String(rec.date).slice(0, 10), rec);
  });

  let totalWorkingDays = 0;
  let totalPresent = 0;
  let totalApprovedLeave = 0;
  let totalUnapprovedAbsent = 0;
  let totalLate = 0;
  let totalAttNumerator = 0;

  let rows = staffList.map(s => {
    const sid = String(s._id);
    const leaveDates = approvedLeaveDatesByStaff.get(sid) || new Set();
    const recMap = attByStaffDate.get(sid) || new Map();

    const allDates = new Set([...recMap.keys(), ...leaveDates]);
    let present = 0;
    let halfDay = 0;
    let late = 0;
    let approvedLeave = 0;
    let unapprovedAbsent = 0;

    allDates.forEach(d => {
      if (holidayDates.has(d)) return;
      // Approved Leave overrides any non-present / absent entry so it never pollutes unapproved absence
      if (leaveDates.has(d)) {
        approvedLeave += 1;
        return;
      }
      const rec = recMap.get(d);
      if (!rec || !rec.status) return;
      const st = String(rec.status).toUpperCase();
      if (st === 'HOLIDAY') return;
      if (st === 'LEAVE') {
        approvedLeave += 1;
      } else if (st === 'LATE') {
        late += 1;
        present += 1;
      } else if (st === 'PRESENT') {
        present += 1;
      } else if (st === 'HALF_DAY' || st === 'HALF DAY') {
        halfDay += 1;
      } else if (st === 'ABSENT') {
        unapprovedAbsent += 1;
      }
    });

    const workingDays = present + halfDay + approvedLeave + unapprovedAbsent;
    const effectivePresent = present + halfDay * 0.5;
    // Attendance rate measures presence against working days excluding approved leaves? Or total tracked workingDays:
    // Match attendance.service.js convention: present / tracked working days
    const rate = workingDays > 0 ? pctValue(effectivePresent, workingDays) : 0;

    totalWorkingDays += workingDays;
    totalPresent += present;
    totalApprovedLeave += approvedLeave;
    totalUnapprovedAbsent += unapprovedAbsent;
    totalLate += late;
    totalAttNumerator += effectivePresent;

    return {
      _rowId: sid,
      name: s.name || '—',
      department: staffDeptName(s),
      workingDays,
      present,
      approvedLeave,
      absent: unapprovedAbsent,
      late,
      attendancePct: workingDays > 0 ? `${rate.toFixed(1)}%` : '0.0%',
      rawAttendancePct: rate,
    };
  });

  // Optional status filter on attendance behavior
  const statusUpper = String(query.status || '').toUpperCase();
  if (statusUpper === 'HAS_ABSENCE') rows = rows.filter(r => r.absent > 0);
  else if (statusUpper === 'HAS_LATE') rows = rows.filter(r => r.late > 0);
  else if (statusUpper === 'BELOW_85') rows = rows.filter(r => r.workingDays > 0 && r.rawAttendancePct < 85);

  const overallRate = formatPct(totalAttNumerator, totalWorkingDays);
  const totalsRow = rows.length
    ? {
        name: 'Total / Overall',
        department: `${rows.length} staff`,
        workingDays: totalWorkingDays,
        present: totalPresent,
        approvedLeave: totalApprovedLeave,
        absent: totalUnapprovedAbsent,
        late: totalLate,
        attendancePct: overallRate,
      }
    : null;

  return {
    selectedFilters: buildSelectedFilters([
      ['month', month, 'Month'],
      ['departmentId', deptFilter?.nameLower || query.departmentId, 'Department'],
      ['staffId', query.staffId, 'Staff'],
      ['status', query.status, 'Status'],
    ]),
    kpis: [
      { label: 'Employees', value: formatNum(rows.length), tone: 'info' },
      { label: 'Attendance rate %', value: overallRate, tone: 'success' },
      { label: 'Late arrivals', value: formatNum(totalLate), tone: totalLate > 0 ? 'warning' : 'default' },
      { label: 'Unapproved absences', value: formatNum(totalUnapprovedAbsent), tone: totalUnapprovedAbsent > 0 ? 'danger' : 'default' },
    ],
    columns: [
      { key: 'name', label: 'Employee', align: 'left' },
      { key: 'department', label: 'Department', align: 'left' },
      { key: 'workingDays', label: 'Working days', align: 'right' },
      { key: 'present', label: 'Present', align: 'right' },
      { key: 'approvedLeave', label: 'Approved leave', align: 'right' },
      { key: 'absent', label: 'Absent', align: 'right' },
      { key: 'late', label: 'Late', align: 'right' },
      { key: 'attendancePct', label: 'Attendance %', align: 'right' },
    ],
    rows,
    totalsRow,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: totalUnapprovedAbsent > 0 ? 'warning' : 'info',
      message: `${month}: ${totalPresent} present days (${totalLate} late), ${totalApprovedLeave} approved leave days, and ${totalUnapprovedAbsent} unapproved absences tracked separately.`,
    },
  };
}

// ---------------------------------------------------------------------------
// Page 34 — HR Leave Register & Policy-Year Leave Balances
// ---------------------------------------------------------------------------

async function buildHrLeaveRegister(query = {}) {
  const deptFilter = await resolveDepartmentFilter(query.departmentId);
  const leaveFilter = { applicantType: 'STAFF' };

  applyMultiStringFilter(leaveFilter, 'leaveType', query.leaveType, { caseInsensitive: true });
  applyMultiStringFilter(leaveFilter, 'status', query.status, { caseInsensitive: true });
  if (query.dateFrom || query.dateTo) {
    const { startStr, endStr } = safeDateRange(query.dateFrom, query.dateTo, 365);
    if (query.dateFrom) leaveFilter.toDate = { $gte: startStr };
    if (query.dateTo) leaveFilter.fromDate = { $lte: endStr };
  }

  const policyYear = query.dateFrom && /^\d{4}/.test(String(query.dateFrom))
    ? String(query.dateFrom).slice(0, 4)
    : String(new Date().getFullYear());
  const yearStart = `${policyYear}-01-01`;
  const yearEnd = `${policyYear}-12-31`;

  const [leaves, activeStaff, policyLeaves] = await Promise.all([
    Leave.find(leaveFilter)
      .populate({
        path: 'staffId',
        select: 'name staffId departmentId empDepartment',
        populate: { path: 'departmentId', select: 'name' },
      })
      .populate('approvedBy', 'name')
      .sort({ fromDate: -1, createdAt: -1 })
      .lean(),
    Staff.find({ status: 'ACTIVE' })
      .populate('departmentId', 'name')
      .select('name staffId departmentId empDepartment leaveSettings')
      .sort({ name: 1 })
      .lean(),
    Leave.find({
      applicantType: 'STAFF',
      fromDate: { $lte: yearEnd },
      toDate: { $gte: yearStart },
    }).lean(),
  ]);

  const filteredLeaves = leaves.filter(l => !deptFilter || (l.staffId && matchesDepartment(l.staffId, deptFilter)));

  let approvedCount = 0;
  let pendingCount = 0;
  let rejectedCount = 0;
  let totalDays = 0;

  const rows = filteredLeaves.map(l => {
    const st = String(l.status || 'PENDING').toUpperCase();
    if (st === 'APPROVED') approvedCount += 1;
    else if (st === 'REJECTED') rejectedCount += 1;
    else pendingCount += 1;

    const days = Number(l.days) || (daysBetween(l.fromDate, l.toDate || l.fromDate) + 1);
    totalDays += days;
    const auditApprover = Array.isArray(l.actionAudit)
      ? [...l.actionAudit].reverse().find(a => /APPROVED|REJECTED/i.test(a.action || ''))?.byName
      : '';
    const approver = l.approvedBy?.name || auditApprover || (st === 'APPROVED' ? 'HR Admin' : '—');

    return {
      _rowId: String(l._id),
      employeeName: l.staffId?.name || 'Unknown Staff',
      department: l.staffId ? staffDeptName(l.staffId) : '—',
      leaveType: String(l.leaveType || 'CASUAL').toUpperCase(),
      fromDate: formatDate(l.fromDate),
      toDate: formatDate(l.toDate),
      days,
      status: st,
      approvedBy: approver,
    };
  });

  // Policy-Year Leave Balances (opening quotas - used - pending = closing)
  const usedMap = new Map();
  const pendingMap = new Map();
  const addDays = (map, sid, typeKey, d) => {
    if (!map.has(sid)) map.set(sid, { casual: 0, sick: 0, annual: 0, total: 0 });
    const entry = map.get(sid);
    entry[typeKey] = (entry[typeKey] || 0) + d;
    entry.total += d;
  };

  policyLeaves.forEach(l => {
    const sid = l.staffId ? String(l.staffId) : '';
    if (!sid) return;
    const st = String(l.status || 'PENDING').toUpperCase();
    const d = Number(l.days) || (daysBetween(l.fromDate, l.toDate || l.fromDate) + 1);
    const lt = String(l.leaveType || 'CASUAL').toUpperCase();
    const typeKey = lt === 'SICK' || lt === 'SK' ? 'sick' : (lt === 'ANNUAL' || lt === 'AL' ? 'annual' : 'casual');
    if (st === 'APPROVED') addDays(usedMap, sid, typeKey, d);
    else if (st === 'PENDING') addDays(pendingMap, sid, typeKey, d);
  });

  const deptStaff = activeStaff.filter(s => matchesDepartment(s, deptFilter));
  const balanceRows = deptStaff.map(s => {
    const sid = String(s._id);
    const ls = s.leaveSettings || {};
    const openCasual = Number(ls.casualAllowed || 0);
    const openSick = Number(ls.sickAllowed || 0);
    const openAnnual = Number(ls.annualAllowed || 0);
    const openingQuota = openCasual + openSick + openAnnual;
    const usedObj = usedMap.get(sid) || { casual: 0, sick: 0, annual: 0, total: 0 };
    const pendingObj = pendingMap.get(sid) || { casual: 0, sick: 0, annual: 0, total: 0 };
    const closingBalance = openingQuota - usedObj.total - pendingObj.total;

    return {
      employeeName: s.name || '—',
      department: staffDeptName(s),
      openingQuota,
      used: usedObj.total,
      pending: pendingObj.total,
      closingBalance,
      casualClosing: openCasual - usedObj.casual - pendingObj.casual,
      sickClosing: openSick - usedObj.sick - pendingObj.sick,
      annualClosing: openAnnual - usedObj.annual - pendingObj.annual,
    };
  });

  const totalsRow = rows.length
    ? {
        employeeName: 'Total',
        leaveType: `${rows.length} application(s)`,
        fromDate: '—',
        toDate: '—',
        days: totalDays,
        status: `${approvedCount} Appr / ${pendingCount} Pend`,
        approvedBy: '—',
      }
    : null;

  return {
    selectedFilters: buildSelectedFilters([
      ['dateFrom', query.dateFrom, 'From'],
      ['dateTo', query.dateTo, 'To'],
      ['departmentId', deptFilter?.nameLower || query.departmentId, 'Department'],
      ['leaveType', query.leaveType, 'Leave type'],
      ['status', query.status, 'Status'],
    ]),
    kpis: [
      { label: 'Applications', value: formatNum(rows.length), tone: 'info' },
      { label: 'Approved', value: formatNum(approvedCount), tone: 'success' },
      { label: 'Pending', value: formatNum(pendingCount), tone: pendingCount > 0 ? 'warning' : 'default' },
      { label: 'Rejected', value: formatNum(rejectedCount), tone: rejectedCount > 0 ? 'danger' : 'default' },
    ],
    columns: [
      { key: 'employeeName', label: 'Employee', align: 'left' },
      { key: 'leaveType', label: 'Leave type', align: 'left' },
      { key: 'fromDate', label: 'From', align: 'left' },
      { key: 'toDate', label: 'To', align: 'left' },
      { key: 'days', label: 'Days', align: 'right' },
      { key: 'status', label: 'Status', align: 'center' },
      { key: 'approvedBy', label: 'Approved by', align: 'left' },
    ],
    rows,
    totalsRow,
    charts: [],
    secondaryTables: [
      {
        title: 'Policy-Year Leave Balances',
        subtitle: `Policy year ${policyYear}: Closing = Opening quota - Used (approved) - Pending`,
        columns: [
          { key: 'employeeName', label: 'Employee', align: 'left' },
          { key: 'department', label: 'Department', align: 'left' },
          { key: 'openingQuota', label: 'Opening quota', align: 'right' },
          { key: 'used', label: 'Used', align: 'right' },
          { key: 'pending', label: 'Pending', align: 'right' },
          { key: 'closingBalance', label: 'Closing balance', align: 'right' },
        ],
        rows: balanceRows,
      },
    ],
    insight: {
      severity: pendingCount > 0 ? 'warning' : 'info',
      message: `${rows.length} leave application(s) totaling ${totalDays} day(s); ${pendingCount} pending approval. Policy-year ${policyYear} balances computed for ${balanceRows.length} active staff.`,
    },
  };
}

// ---------------------------------------------------------------------------
// Page 35 — Monthly Payroll Register
// ---------------------------------------------------------------------------

async function buildPayrollMonthlyRegister(query = {}, ctxOrUser = null) {
  const { reqUser, permCtx } = await resolveContext(ctxOrUser);
  const { month } = monthBounds(query.month);
  const deptFilter = await resolveDepartmentFilter(query.departmentId);

  const hasFullPayrollAccess =
    permCtx.isSuper ||
    permCtx.permissions?.all === true ||
    canViewPrivateData(permCtx, 'HR & Payroll', 'payroll');

  const payrollFilter = { month };
  applyMultiStringFilter(payrollFilter, 'status', query.status, { caseInsensitive: true });

  let restrictedSelfOnly = false;
  let allowedStaffIdSet = new Set();
  if (!hasFullPayrollAccess) {
    restrictedSelfOnly = true;
    const selfStaffId = await resolveLinkedStaffId(reqUser);
    if (!selfStaffId) {
      return {
        selectedFilters: buildSelectedFilters([['month', month, 'Month']]),
        kpis: [
          { label: 'Gross payroll', value: formatRs(0) },
          { label: 'Deductions', value: formatRs(0) },
          { label: 'Net payroll', value: formatRs(0) },
          { label: 'Employees', value: '0' },
        ],
        columns: [
          { key: 'employeeName', label: 'Employee', align: 'left' },
          { key: 'department', label: 'Department', align: 'left' },
          { key: 'basicSalary', label: 'Basic', align: 'right' },
          { key: 'allowances', label: 'Allowances', align: 'right' },
          { key: 'deductions', label: 'Deductions', align: 'right' },
          { key: 'netPay', label: 'Net pay', align: 'right' },
          { key: 'paidAmount', label: 'Paid amount', align: 'right' },
          { key: 'status', label: 'Payment', align: 'center' },
        ],
        rows: [],
        totalsRow: null,
        charts: [],
        secondaryTables: [],
        insight: {
          severity: 'warning',
          message: 'Restricted view: you do not have HR & Payroll access and no linked staff record was found for your user.',
        },
      };
    }
    payrollFilter.staffId = new mongoose.Types.ObjectId(selfStaffId);
    allowedStaffIdSet = new Set([String(selfStaffId)]);
  } else {
    applyMultiIdFilter(payrollFilter, 'staffId', query.staffId);
    allowedStaffIdSet = new Set(toObjectIds(query.staffId).map(String));
  }

  const payrolls = await Payroll.find(payrollFilter)
    .populate({
      path: 'staffId',
      select: 'name staffId departmentId empDepartment designation basicPay baseSalary',
      populate: { path: 'departmentId', select: 'name' },
    })
    .sort({ createdAt: -1 })
    .lean();

  const filtered = payrolls.filter(p => {
    if (allowedStaffIdSet.size > 0 && !allowedStaffIdSet.has(String(p.staffId?._id || p.staffId))) {
      return false;
    }
    return !deptFilter || (p.staffId && matchesDepartment(p.staffId, deptFilter));
  });

  let totalBasic = 0;
  let totalAllowances = 0;
  let totalDeductions = 0;
  let totalNet = 0;
  let totalPaid = 0;

  const rows = filtered.map(p => {
    const s = p.staffId || {};
    const basic = Number(p.currentSalary || p.basicSalary || p.baseSalary || s.basicPay || 0);
    const allowances = Number(p.totalAllowances || 0) ||
      (Number(p.travelAllowance || 0) + Number(p.houseRentAllowance || 0) + Number(p.medicalAllowance || 0) +
       Number(p.extraAllowance || 0) + Number(p.insuranceAllowance || 0) + Number(p.otherAllowance || 0));
    const deductions = Number(p.totalDeductions || 0);
    const net = Number(p.netSalary ?? Math.max(0, basic + allowances - deductions));
    const paymentsSum = Array.isArray(p.payments) && p.payments.length > 0
      ? p.payments.reduce((acc, item) => acc + Number(item.amount || 0), 0)
      : null;
    const paid = paymentsSum !== null ? paymentsSum : Number(p.paidAmount || 0);
    const status = String(p.status || 'PENDING').toUpperCase();

    totalBasic += basic;
    totalAllowances += allowances;
    totalDeductions += deductions;
    totalNet += net;
    totalPaid += paid;

    return {
      _rowId: String(p._id),
      staffId: s._id ? String(s._id) : String(p.staffId || ''),
      employeeName: s.name || 'Unknown Staff',
      department: staffDeptName(s),
      basicSalary: formatRs(basic),
      allowances: formatRs(allowances),
      deductions: formatRs(deductions),
      netPay: formatRs(net),
      paidAmount: formatRs(paid),
      status,
      // Raw numeric fields kept distinct for programmatic assertions
      rawBasicSalary: basic,
      rawAllowances: allowances,
      rawDeductions: deductions,
      netSalary: net,
      rawPaidAmount: paid,
    };
  });

  const grossPayroll = totalBasic + totalAllowances;
  const totalsRow = rows.length
    ? {
        employeeName: 'Total',
        department: `${rows.length} employee(s)`,
        basicSalary: formatRs(totalBasic),
        allowances: formatRs(totalAllowances),
        deductions: formatRs(totalDeductions),
        netPay: formatRs(totalNet),
        paidAmount: formatRs(totalPaid),
        status: `${formatPct(totalPaid, totalNet)} Paid`,
      }
    : null;

  return {
    selectedFilters: buildSelectedFilters([
      ['month', month, 'Month'],
      ['departmentId', deptFilter?.nameLower || query.departmentId, 'Department'],
      ['status', query.status, 'Payment status'],
      ['staffId', query.staffId, 'Staff'],
    ]),
    kpis: [
      { label: 'Gross payroll', value: formatRs(grossPayroll), tone: 'info' },
      { label: 'Deductions', value: formatRs(totalDeductions), tone: totalDeductions > 0 ? 'warning' : 'default' },
      { label: 'Net payroll', value: formatRs(totalNet), tone: 'success' },
      { label: 'Employees', value: formatNum(rows.length), tone: 'default' },
    ],
    columns: [
      { key: 'employeeName', label: 'Employee', align: 'left' },
      { key: 'department', label: 'Department', align: 'left' },
      { key: 'basicSalary', label: 'Basic', align: 'right' },
      { key: 'allowances', label: 'Allowances', align: 'right' },
      { key: 'deductions', label: 'Deductions', align: 'right' },
      { key: 'netPay', label: 'Net pay', align: 'right' },
      { key: 'paidAmount', label: 'Paid amount', align: 'right' },
      { key: 'status', label: 'Payment', align: 'center' },
    ],
    rows,
    totalsRow,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: restrictedSelfOnly ? 'warning' : (totalNet > totalPaid ? 'info' : 'success'),
      message: restrictedSelfOnly
        ? `Privacy filter active: showing only your own payroll record for ${month}. Net pay (${formatRs(totalNet)}) and Paid amount (${formatRs(totalPaid)}) are shown separately.`
        : `${month} payroll: Net payable ${formatRs(totalNet)} vs actual paid ${formatRs(totalPaid)} (${formatRs(Math.max(0, totalNet - totalPaid))} unpaid balance).`,
    },
  };
}

// ---------------------------------------------------------------------------
// Page 36 — Finance Income & Expense Statement
// ---------------------------------------------------------------------------

async function buildFinanceIncomeExpense(query = {}) {
  const basis = String(query.basis || 'CASH').toUpperCase() === 'ACCRUAL' ? 'ACCRUAL' : 'CASH';
  const rawStatuses = parseMulti(query.status).map(s => s.trim()).filter(Boolean);
  const statusFilter = rawStatuses.length ? rawStatuses.join(', ') : 'Approved';
  const hasAllStatus = rawStatuses.some(s => /^all$/i.test(s));
  const range = query.month && query.month !== 'all'
    ? monthBounds(query.month)
    : safeDateRange(query.dateFrom, query.dateTo, 30);
  const { start, end, startStr, endStr } = range;

  const expenseStatusMatch = hasAllStatus
    ? { status: { $not: /^rejected$/i } }
    : rawStatuses.length > 0
      ? (() => {
          const cond = {};
          applyMultiStringFilter(cond, 'status', rawStatuses.join(','), { caseInsensitive: true });
          return cond;
        })()
      : { status: { $regex: /^approved$/i } };

  const startMonth = startStr.slice(0, 7);
  const endMonth = endStr.slice(0, 7);
  const defaultStatus = rawStatuses.length === 0;

  // Same cash flows as every Finance screen; only accrual payroll and a non-default expense status read their own rows
  const [flows, accrualPayrolls, statusExpenses] = await Promise.all([
    loadCashFlows({ from: startStr, to: endStr }),
    basis === 'ACCRUAL' ? Payroll.find({ month: { $gte: startMonth, $lte: endMonth } }).lean() : [],
    defaultStatus ? [] : FinanceExpense.find({ ...expenseStatusMatch, date: { $gte: startStr, $lte: endStr } }).lean(),
  ]);

  const bucketMap = new Map();
  const addEntry = (cat, inc = 0, exp = 0) => {
    const key = String(cat || 'Uncategorized').trim() || 'Uncategorized';
    if (!bucketMap.has(key)) bucketMap.set(key, { category: key, income: 0, expense: 0 });
    const row = bucketMap.get(key);
    row.income += Number(inc || 0);
    row.expense += Number(exp || 0);
  };

  const feeLabel = { 'Tuition Fee': 'Tuition & Academic Fees', 'Extra Challan': 'Extra Challan Fees', 'Hostel Challan': 'Hostel / Boarding Fees' };
  for (const f of flows) {
    if (f.group === 'FEE') addEntry(feeLabel[f.category], f.amount, 0);
    else if (f.group === 'INCOME') addEntry(f.category || 'Other Income', f.amount, 0);
    else if (f.group === 'PAYROLL') { if (basis === 'CASH') addEntry('Staff Payroll', 0, f.amount); }
    else if (f.group === 'EXPENSE') { if (defaultStatus) addEntry(f.category || 'General Operations', 0, f.amount); }
    else if (f.group === 'HOSTEL') addEntry(`Hostel — ${f.subCategory || 'Operations'}`, 0, f.amount);
    else if (f.group === 'INVENTORY') addEntry(`Inventory — ${f.subCategory || 'Maintenance'}`, 0, f.amount);
  }
  accrualPayrolls.forEach(p => addEntry('Staff Payroll', 0, Number(p.netSalary || 0)));
  statusExpenses.forEach(e => addEntry(e.category || 'General Operations', 0, Number(e.amount || 0)));

  let entries = Array.from(bucketMap.values());
  // Category filter: exact names; "Hostel Expenses" / "Inventory Expenses" pick every "Hostel — …" / "Inventory — …" row
  const wanted = new Set(parseMulti(query.category).map(c => c.trim().toLowerCase()).filter(c => c && c !== 'all'));
  if (wanted.size) {
    const groupOf = (cat) => (cat.startsWith('Hostel — ') ? 'hostel expenses' : cat.startsWith('Inventory — ') ? 'inventory expenses' : null);
    entries = entries.filter(e => wanted.has(e.category.toLowerCase()) || wanted.has(groupOf(e.category)));
  }
  entries.sort((a, b) => (b.income + b.expense) - (a.income + a.expense));

  const totalIncome = entries.reduce((s, e) => s + e.income, 0);
  // Income that is not fee collection (Finance → Income), after the category filter like every other figure
  const feeLabels = new Set(Object.values(feeLabel));
  const otherIncomeTotal = entries.filter(e => !feeLabels.has(e.category)).reduce((s, e) => s + e.income, 0);
  const totalExpense = entries.reduce((s, e) => s + e.expense, 0);
  const netMovement = totalIncome - totalExpense;

  const rows = entries.map(e => ({
    category: e.category,
    income: formatRs(e.income),
    expense: formatRs(e.expense),
    net: formatRs(e.income - e.expense),
    shareOfExpense: totalExpense > 0 ? formatPct(e.expense, totalExpense) : '0.0%',
    rawIncome: e.income,
    rawExpense: e.expense,
    rawNet: e.income - e.expense,
  }));

  const totalsRow = rows.length
    ? {
        category: 'Total',
        income: formatRs(totalIncome),
        expense: formatRs(totalExpense),
        net: formatRs(netMovement),
        shareOfExpense: totalExpense > 0 ? '100.0%' : '0.0%',
      }
    : null;

  return {
    selectedFilters: buildSelectedFilters([
      ['month', query.month, 'Month'],
      ['dateFrom', startStr, 'From'],
      ['dateTo', endStr, 'To'],
      ['category', query.category, 'Category'],
      ['status', statusFilter, 'Expense status'],
      ['basis', basis, 'Accounting basis'],
    ]),
    kpis: [
      { label: 'Income', value: formatRs(totalIncome), tone: 'success' },
      { label: 'Expenses', value: formatRs(totalExpense), tone: totalExpense > totalIncome ? 'danger' : 'warning' },
      { label: 'Net movement', value: formatRs(netMovement), tone: netMovement >= 0 ? 'success' : 'danger' },
      { label: 'Other income', value: formatRs(otherIncomeTotal), tone: 'info' },
    ],
    columns: [
      { key: 'category', label: 'Category', align: 'left' },
      { key: 'income', label: 'Income', align: 'right' },
      { key: 'expense', label: 'Expense', align: 'right' },
      { key: 'net', label: 'Net', align: 'right' },
      { key: 'shareOfExpense', label: '% of expense', align: 'right' },
    ],
    rows,
    totalsRow,
    charts: rows.length
      ? [{
          id: 'income-vs-expense-bar',
          title: 'Income vs Expense by Category',
          type: 'bar',
          xKey: 'category',
          yKey: 'income',
          dataKey: 'income',
          series: [
            { dataKey: 'income', label: 'Income', color: '#16a34a' },
            { dataKey: 'expense', label: 'Expense', color: '#dc2626' },
          ],
          data: entries.map(e => ({ category: e.category, income: Number(e.income) || 0, expense: Number(e.expense) || 0 })),
        }]
      : [],
    secondaryTables: [],
    insight: {
      severity: netMovement < 0 ? 'warning' : 'info',
      message: basis === 'CASH'
        ? `Cash basis (${startStr} to ${endStr}): includes non-void FeePaymentReceipts and FinanceIncome against actual Payroll disbursements and ${statusFilter.toLowerCase()} operating expenses.`
        : `Accrual basis (${startStr} to ${endStr}): includes non-void FeePaymentReceipts and FinanceIncome against accrued monthly Payroll liabilities (netSalary) and ${statusFilter.toLowerCase()} operating expenses.`,
    },
  };
}

// ---------------------------------------------------------------------------
// Page 37 — Cash & Bank Book
// ---------------------------------------------------------------------------

/**
 * Wallet movements in a period, shared by the Cash & Bank Book and the Wallet Report.
 * credit = money into a wallet, debit = money out (a reversal is stored as a negative amount, so it lands on the
 * opposite side). Opening = the wallet's own opening entry + everything before the period; a wallet without an
 * opening entry is worked back from today's balance (balance - in-period net - after-period net).
 */
async function loadWalletPeriod(query = {}) {
  const { startStr, endStr } = safeDateRange(query.dateFrom, query.dateTo, 30);

  const walletFilter = {};
  if (query.status) {
    applyMultiStringFilter(walletFilter, 'status', query.status, { uppercase: true });
  } else {
    walletFilter.status = 'ACTIVE';
  }
  applyMultiStringFilter(walletFilter, 'type', query.accountType, { uppercase: true });
  applyMultiIdFilter(walletFilter, '_id', query.walletId);

  const wallets = await Wallet.find(walletFilter).sort({ type: 1, name: 1 }).lean();
  const walletIds = wallets.map(w => w._id);
  const [txList, allWallets] = await Promise.all([
    walletIds.length
      ? WalletTransaction.find({
          $or: [{ sourceWallet: { $in: walletIds } }, { destinationWallet: { $in: walletIds } }],
          transactionType: { $nin: ['OPENING_BALANCE', 'WALLET_CREATED', 'WALLET_UPDATED'] },
        }).sort({ date: 1, createdAt: 1 }).lean()
      : [],
    Wallet.find({}).select('name').lean(), // names of the other side of transfers
  ]);
  const nameOf = new Map(allWallets.map(w => [String(w._id), w.name]));

  const stats = new Map(wallets.map(w => [String(w._id), { wallet: w, preNet: 0, credit: 0, debit: 0, postNet: 0 }]));
  const events = [];
  for (const tx of txList) {
    const txDate = String(tx.date || toLocalDateStr(tx.createdAt || new Date())).slice(0, 10);
    const amt = Number(tx.amount || 0);
    const impact = (walletId, delta, side) => {
      const st = stats.get(walletId);
      if (!st) return;
      if (txDate < startStr) { st.preNet += delta; return; }
      if (txDate > endStr) { st.postNet += delta; return; }
      const credit = delta >= 0 ? delta : 0;
      const debit = delta < 0 ? -delta : 0;
      st.credit += credit;
      st.debit += debit;
      events.push({ tx, txDate, walletId, wallet: st.wallet, side, credit, debit, createdAt: tx.createdAt ? new Date(tx.createdAt).getTime() : 0 });
    };
    if (tx.sourceWallet) impact(String(tx.sourceWallet), -amt, 'source');
    if (tx.destinationWallet) impact(String(tx.destinationWallet), amt, 'destination');
  }
  events.sort((a, b) => a.txDate.localeCompare(b.txDate) || a.createdAt - b.createdAt);

  const balances = wallets.map(w => {
    const st = stats.get(String(w._id));
    const hasExplicitOpening = Number(w.openingDebit || 0) !== 0 || Number(w.openingCredit || 0) !== 0;
    const opening = hasExplicitOpening
      ? (Number(w.openingDebit || 0) - Number(w.openingCredit || 0)) + st.preNet
      : Number(w.currentBalance || 0) - (st.credit - st.debit) - st.postNet;
    return { wallet: w, opening, credit: st.credit, debit: st.debit, closing: opening + st.credit - st.debit };
  });
  const sum = (k) => balances.reduce((s, b) => s + b[k], 0);
  const typeTotals = { CASH: 0, BANK: 0, DIGITAL_WALLET: 0 };
  balances.forEach(b => { if (typeTotals[b.wallet.type] !== undefined) typeTotals[b.wallet.type] += b.closing; });

  return {
    startStr, endStr, wallets, events, balances, nameOf, typeTotals,
    totals: { opening: sum('opening'), credit: sum('credit'), debit: sum('debit'), closing: sum('closing') },
    typeLine: `Cash: ${formatRs(typeTotals.CASH)} | Bank: ${formatRs(typeTotals.BANK)} | Digital wallets: ${formatRs(typeTotals.DIGITAL_WALLET)} | Total: ${formatRs(sum('closing'))}`,
  };
}

const balanceRows = (balances) => balances.map(b => ({
  walletName: b.wallet.name,
  type: b.wallet.type,
  status: b.wallet.status,
  openingBalance: formatRs(b.opening),
  credit: formatRs(b.credit),
  debit: formatRs(b.debit),
  closingBalance: formatRs(b.closing),
}));
const BALANCE_COLUMNS = [
  { key: 'walletName', label: 'Account / Wallet', align: 'left' },
  { key: 'type', label: 'Type', align: 'center' },
  { key: 'status', label: 'Status', align: 'center' },
  { key: 'openingBalance', label: 'Opening balance', align: 'right' },
  { key: 'credit', label: 'Credit', align: 'right' },
  { key: 'debit', label: 'Debit', align: 'right' },
  { key: 'closingBalance', label: 'Closing balance', align: 'right' },
];

// Challan ids / numbers of extra challans among the fee movements (older extra payments carry no sourceModule)
async function loadExtraChallanSet(events) {
  const feeTx = events.map(ev => ev.tx).filter(tx => tx.transactionType === 'FEE' || tx.transactionType === 'FEE_REVERSAL');
  const ids = feeTx.map(tx => tx.challanId).filter(Boolean);
  const nos = feeTx.map(tx => tx.challanNumber).filter(Boolean);
  const extras = feeTx.length
    ? await ExtraChallan.find({ $or: [{ _id: { $in: ids } }, { challanNo: { $in: nos } }] }).select('_id challanNo').lean()
    : [];
  return new Set(extras.flatMap(c => [String(c._id), String(c.challanNo || '')]).filter(Boolean));
}

/**
 * Receipt no. and category of each wallet movement (by transaction id).
 * - Fee / extra / hostel payments (flow v2): the payment's receipt (its reversal shows the same receipt).
 * - Older fee payments: the receipt of the same challan, amount and day.
 *   ponytail: matched by challan + amount + date (no stored link); two equal payments on one challan the same day
 *   show both receipt numbers. A stored walletTransactionId on receipts would make it exact.
 * - Finance income / expense: their category (and sub category); they have no receipt of their own.
 * - Anything else: the movement's source (salary, transfer, ...).
 */
async function loadVoucherDetails(events, nameOf) {
  const txIds = [...new Set(events.map(ev => String(ev.tx._id)))].map(id => new mongoose.Types.ObjectId(id));
  const byTx = { walletTransactionId: { $in: txIds } };
  const byReversal = { 'reversal.walletTransactionId': { $in: txIds } };
  const payFields = 'paymentNo legacyReceiptId walletTransactionId reversal.walletTransactionId';
  const [payments, incomes, expenses, extraChallans] = await Promise.all([
    Promise.all([FeePayment, ExtraFeePayment, HostelFeePayment].map(M => M.find({ $or: [byTx, byReversal] }).select(payFields).lean())).then(r => r.flat()),
    FinanceIncome.find({ transactionId: { $in: txIds } }).select('transactionId category subCategory').lean(),
    FinanceExpense.find({ transactionId: { $in: txIds } }).select('transactionId category subCategory').lean(),
    loadExtraChallanSet(events),
  ]);

  const receiptIds = payments.map(p => p.legacyReceiptId).filter(Boolean);
  const linkedTx = new Set(payments.flatMap(p => [String(p.walletTransactionId || ''), String(p.reversal?.walletTransactionId || '')]));
  const legacyFee = events.map(ev => ev.tx).filter(tx => tx.transactionType === 'FEE' && !tx.isReversal && Number(tx.amount) > 0
    && tx.challanId && !linkedTx.has(String(tx._id)));
  const receipts = await FeePaymentReceipt.find({
    $or: [
      { _id: { $in: receiptIds } },
      ...(legacyFee.length ? [{ challanId: { $in: legacyFee.map(tx => tx.challanId) }, receiptType: { $nin: ['ADVANCE_SETTLEMENT', 'ARREARS_SETTLEMENT'] } }] : []),
    ],
  }).select('receiptNo challanId amountPaid paidDate createdAt').lean();
  const receiptNoById = new Map(receipts.map(r => [String(r._id), r.receiptNo]));
  const legacyKey = (challanId, amount, date) => `${challanId}|${Math.round(Number(amount))}|${String(date).slice(0, 10)}`;
  const legacyReceipts = new Map();
  for (const r of receipts) {
    const key = legacyKey(r.challanId, r.amountPaid, toLocalDateStr(r.paidDate || r.createdAt));
    legacyReceipts.set(key, [...(legacyReceipts.get(key) || []), r.receiptNo]);
  }

  const receiptOf = new Map();
  for (const p of payments) {
    const no = receiptNoById.get(String(p.legacyReceiptId || '')) || p.paymentNo || '';
    if (p.walletTransactionId) receiptOf.set(String(p.walletTransactionId), no);
    if (p.reversal?.walletTransactionId) receiptOf.set(String(p.reversal.walletTransactionId), no);
  }
  for (const tx of legacyFee) {
    const nos = legacyReceipts.get(legacyKey(tx.challanId, tx.amount, tx.date));
    if (nos && !receiptOf.has(String(tx._id))) receiptOf.set(String(tx._id), nos.join(', '));
  }
  const financeCategory = new Map([...incomes, ...expenses].map(f => [
    String(f.transactionId), f.subCategory ? `${f.category} / ${f.subCategory}` : f.category,
  ]));

  return (ev) => ({
    receiptNo: receiptOf.get(String(ev.tx._id)) || '—',
    category: financeCategory.get(String(ev.tx._id)) || walletSourceOf(ev, nameOf, extraChallans),
  });
}

async function buildFinanceCashBankBook(query = {}) {
  const { startStr, endStr, wallets, events, balances, nameOf, totals, typeLine } = await loadWalletPeriod(query);
  const detailsOf = await loadVoucherDetails(events, nameOf);
  const totalOpening = totals.opening;
  const totalCredit = totals.credit;
  const totalDebit = totals.debit;
  const totalClosing = totals.closing;
  const walletClosingRows = balanceRows(balances);
  const ledgerEvents = events.map(ev => ({
    txDate: ev.txDate,
    createdAt: ev.createdAt,
    voucherNo: ev.tx.referenceNo || ev.tx.challanNumber || `TX-${String(ev.tx._id).slice(-6).toUpperCase()}`,
    ...detailsOf(ev),
    description: ev.tx.description || ev.tx.sourceCategory || ev.tx.transactionType || 'Transaction',
    account: ev.wallet.name,
    credit: ev.credit,
    debit: ev.debit,
    performedBy: ev.tx.performedByName || '—',
  }));

  ledgerEvents.sort((a, b) => a.txDate.localeCompare(b.txDate) || a.createdAt - b.createdAt);

  let runningBalance = totalOpening;
  const rows = ledgerEvents.map(ev => {
    runningBalance += ev.credit - ev.debit;
    return {
      date: formatDate(ev.txDate),
      voucherNo: ev.voucherNo,
      receiptNo: ev.receiptNo,
      category: ev.category,
      description: ev.description,
      account: ev.account,
      credit: ev.credit > 0 ? formatRs(ev.credit) : '—',
      debit: ev.debit > 0 ? formatRs(ev.debit) : '—',
      balance: formatRs(runningBalance),
      performedBy: ev.performedBy,
      rawCredit: ev.credit,
      rawDebit: ev.debit,
      rawBalance: runningBalance,
    };
  });

  return {
    selectedFilters: buildSelectedFilters([
      ['dateFrom', startStr, 'From'],
      ['dateTo', endStr, 'To'],
      ['accountType', query.accountType, 'Account type'],
      ['walletId', query.walletId, 'Wallet'],
      ['status', query.status, 'Wallet status'],
    ]),
    kpis: [
      { label: 'Opening', value: formatRs(totalOpening), tone: 'default' },
      { label: 'Credit (in)', value: formatRs(totalCredit), tone: 'success' },
      { label: 'Debit (out)', value: formatRs(totalDebit), tone: 'warning' },
      { label: 'Closing', value: formatRs(totalClosing), tone: 'info' },
    ],
    columns: [
      { key: 'date', label: 'Date', align: 'left' },
      { key: 'voucherNo', label: 'Voucher', align: 'left' },
      { key: 'receiptNo', label: 'Receipt #', align: 'left' },
      { key: 'category', label: 'Category', align: 'left', className: 'max-w-[180px] whitespace-normal break-words leading-tight' },
      { key: 'description', label: 'Description', align: 'left', className: 'max-w-[240px] whitespace-normal break-words leading-tight' },
      { key: 'account', label: 'Account', align: 'left' },
      { key: 'credit', label: 'Credit', align: 'right' },
      { key: 'debit', label: 'Debit', align: 'right' },
      { key: 'balance', label: 'Balance', align: 'right' },
      { key: 'performedBy', label: 'Performed By', align: 'left' },
    ],
    rows,
    groupRowsBy: 'date',
    totalsRow: {
      date: 'Period Total',
      voucherNo: `${rows.length} entry(s)`,
      description: `Opening ${formatRs(totalOpening)} -> Closing ${formatRs(totalClosing)}`,
      account: `${wallets.length} wallet(s)`,
      credit: formatRs(totalCredit),
      debit: formatRs(totalDebit),
      balance: formatRs(totalClosing),
      performedBy: '',
    },
    charts: [],
    secondaryTables: [
      {
        title: 'Closing Balances by Account',
        subtitle: typeLine,
        columns: BALANCE_COLUMNS,
        rows: walletClosingRows,
      },
    ],
    insight: {
      severity: totalClosing < 0 ? 'warning' : 'info',
      message: `${startStr} to ${endStr}: Opening ${formatRs(totalOpening)} + Credit ${formatRs(totalCredit)} - Debit ${formatRs(totalDebit)} = Closing ${formatRs(totalClosing)}. ${typeLine}.`,
    },
  };
}

// ---------------------------------------------------------------------------
// Wallet Report — where each wallet's money came from and went to
// ---------------------------------------------------------------------------

// The source / purpose of one wallet movement, from that wallet's side
function walletSourceOf(ev, nameOf, extraChallans) {
  const { tx, side } = ev;
  const type = tx.transactionType || '';
  const cat = tx.category || '';
  const src = tx.sourceCategory || '';
  if (type === 'CONTRA_TRANSFER' || cat === 'TRANSFER') {
    const other = side === 'destination' ? tx.sourceWallet : tx.destinationWallet;
    const otherName = nameOf.get(String(other)) || 'another account';
    return side === 'destination' ? `Transfer from ${otherName}` : `Transfer to ${otherName}`;
  }
  // Older reversals were saved as a negative FEE / HOSTEL_FEE entry rather than a *_REVERSAL type
  const reversed = tx.isReversal || Number(tx.amount) < 0;
  // Older extra-challan payments carry no sourceModule: their challan identifies them
  const extra = tx.sourceModule === 'Extra Challan'
    || extraChallans.has(String(tx.challanId || '')) || extraChallans.has(String(tx.challanNumber || ''));
  if (type === 'FEE_REVERSAL' || (type === 'FEE' && reversed)) return extra ? 'Extra challan payment reversals' : 'Fee payment reversals';
  if (type === 'FEE') return extra ? 'Extra challan collections' : 'Tuition fee collections';
  if (type === 'HOSTEL_FEE') return reversed ? 'Hostel fee reversals' : 'Hostel fee collections';
  if (type === 'PAYROLL') return 'Salary payments';
  if (src === 'FINANCE_INCOME') return 'Finance income';
  if (src === 'FINANCE_INCOME_REVERSAL') return 'Finance income reversals';
  if (src === 'FINANCE_EXPENSE') return 'Finance expenses';
  if (src === 'FINANCE_EXPENSE_REVERSAL') return 'Finance expense refunds';
  if (cat.includes('HOSTEL') || src.includes('HOSTEL')) return tx.isReversal ? 'Hostel expense refunds' : 'Hostel expenses';
  if (cat.includes('INVENTORY') || src.includes('INVENTORY')) return tx.isReversal ? 'Inventory refunds' : 'Inventory purchases & expenses';
  if (type === 'DEPOSIT') return 'Direct deposits';
  if (type === 'EXPENSE') return 'Other expenses';
  return type || 'Other';
}

async function buildFinanceWalletReport(query = {}) {
  const { startStr, endStr, events, balances, nameOf, totals, typeLine } = await loadWalletPeriod(query);
  const extraChallans = await loadExtraChallanSet(events);

  // One row per wallet and source, in wallet order then largest movement first
  const groups = new Map();
  for (const ev of events) {
    const source = walletSourceOf(ev, nameOf, extraChallans);
    const key = `${ev.walletId}|${source}`;
    if (!groups.has(key)) groups.set(key, { walletId: ev.walletId, wallet: ev.wallet.name, source, credit: 0, debit: 0, entries: 0, first: ev.txDate, last: ev.txDate });
    const g = groups.get(key);
    g.credit += ev.credit;
    g.debit += ev.debit;
    g.entries += 1;
    g.last = ev.txDate;
  }
  const walletOrder = new Map(balances.map((b, i) => [String(b.wallet._id), i]));
  const list = [...groups.values()].sort((a, b) =>
    (walletOrder.get(a.walletId) - walletOrder.get(b.walletId)) || ((b.credit + b.debit) - (a.credit + a.debit)));

  const rows = list.map(g => ({
    wallet: g.wallet,
    source: g.source,
    credit: g.credit ? formatRs(g.credit) : '—',
    debit: g.debit ? formatRs(g.debit) : '—',
    net: formatRs(g.credit - g.debit),
    entries: formatNum(g.entries),
    period: g.first === g.last ? formatDate(g.first) : `${formatDate(g.first)} – ${formatDate(g.last)}`,
    rawCredit: g.credit,
    rawDebit: g.debit,
  }));

  // Chart: credit vs debit per source across the selected wallets
  const bySource = new Map();
  list.forEach(g => {
    const row = bySource.get(g.source) || { source: g.source, credit: 0, debit: 0 };
    row.credit += g.credit;
    row.debit += g.debit;
    bySource.set(g.source, row);
  });

  return {
    selectedFilters: buildSelectedFilters([
      ['dateFrom', startStr, 'From'],
      ['dateTo', endStr, 'To'],
      ['accountType', query.accountType, 'Account type'],
      ['walletId', query.walletId, 'Wallet'],
      ['status', query.status, 'Wallet status'],
    ]),
    kpis: [
      { label: 'Opening', value: formatRs(totals.opening), tone: 'default' },
      { label: 'Credit (in)', value: formatRs(totals.credit), tone: 'success' },
      { label: 'Debit (out)', value: formatRs(totals.debit), tone: 'warning' },
      { label: 'Closing', value: formatRs(totals.closing), tone: 'info' },
    ],
    columns: [
      { key: 'wallet', label: 'Account / Wallet', align: 'left' },
      { key: 'source', label: 'Source / Purpose', align: 'left' },
      { key: 'credit', label: 'Credit', align: 'right' },
      { key: 'debit', label: 'Debit', align: 'right' },
      { key: 'net', label: 'Net', align: 'right' },
      { key: 'entries', label: 'Entries', align: 'right' },
      { key: 'period', label: 'Dates', align: 'left' },
    ],
    rows,
    groupRowsBy: 'wallet',
    totalsRow: rows.length
      ? { wallet: 'Total', source: `${rows.length} line(s)`, credit: formatRs(totals.credit), debit: formatRs(totals.debit), net: formatRs(totals.credit - totals.debit), entries: formatNum(events.length), period: '' }
      : null,
    charts: bySource.size
      ? [{
          id: 'wallet-sources-bar',
          title: 'Credit vs Debit by Source',
          type: 'bar',
          xKey: 'source',
          yKey: 'credit',
          dataKey: 'credit',
          series: [
            { dataKey: 'credit', label: 'Credit', color: '#16a34a' },
            { dataKey: 'debit', label: 'Debit', color: '#dc2626' },
          ],
          data: [...bySource.values()],
        }]
      : [],
    secondaryTables: [
      { title: 'Balances by Account', subtitle: typeLine, columns: BALANCE_COLUMNS, rows: balanceRows(balances) },
    ],
    insight: {
      severity: totals.closing < 0 ? 'warning' : 'info',
      message: `${startStr} to ${endStr}: Opening ${formatRs(totals.opening)} + Credit ${formatRs(totals.credit)} - Debit ${formatRs(totals.debit)} = Closing ${formatRs(totals.closing)}. Transfers between accounts appear on both accounts (out of one, into the other).`,
    },
  };
}

// ---------------------------------------------------------------------------
// Catalog & Exports
// ---------------------------------------------------------------------------

const CATALOG = [
  {
    key: 'staff-employee-register',
    pageNumber: 32,
    module: 'Staff',
    category: 'Staff',
    categoryKey: 'Staff',
    rbacModule: 'Staff',
    rbacSubModule: 'reports',
    title: 'Staff & Faculty Employee Register',
    purpose: 'Directory of teaching, administrative, and support personnel with RBAC-protected contact and salary visibility.',
    filterSchema: [
      { key: 'departmentId', label: 'Department', type: 'select', optionsSource: 'departments' },
      { key: 'designation', label: 'Designation', type: 'text' },
      {
        key: 'status',
        label: 'Status',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All' },
          { value: 'ACTIVE', label: 'Active' },
          { value: 'TERMINATED', label: 'Terminated' },
          { value: 'RETIRED', label: 'Retired' },
        ],
      },
      { key: 'dateFrom', label: 'Joined From', type: 'date' },
      { key: 'dateTo', label: 'Joined To', type: 'date' },
      { key: 'search', label: 'Search', type: 'text' },
    ],
  },
  {
    key: 'staff-attendance-punctuality',
    pageNumber: 33,
    module: 'HR & Payroll',
    category: 'HR & Payroll',
    categoryKey: 'HR & Payroll',
    rbacModule: 'HR & Payroll',
    rbacSubModule: 'reports',
    altRbacModule: 'Staff',
    altRbacSubModule: 'reports',
    title: 'Staff Attendance & Punctuality',
    purpose: 'Monthly staff presence, late arrivals, approved leaves, and unapproved absences tracked separately.',
    filterSchema: [
      { key: 'month', label: 'Month (YYYY-MM)', type: 'month' },
      { key: 'departmentId', label: 'Department', type: 'select', optionsSource: 'departments' },
      { key: 'staffId', label: 'Employee', type: 'select', optionsSource: 'staff' },
      {
        key: 'status',
        label: 'Status',
        type: 'select',
        options: [
          { value: 'ACTIVE', label: 'Active Staff' },
          { value: 'ALL', label: 'All Staff' },
          { value: 'HAS_ABSENCE', label: 'With Unapproved Absence' },
          { value: 'HAS_LATE', label: 'With Late Arrivals' },
          { value: 'BELOW_85', label: 'Below 85% Attendance' },
        ],
      },
    ],
  },
  {
    key: 'hr-leave-register',
    pageNumber: 34,
    module: 'HR & Payroll',
    category: 'HR & Payroll',
    categoryKey: 'HR & Payroll',
    rbacModule: 'HR & Payroll',
    rbacSubModule: 'reports',
    title: 'HR Leave Register & Balances',
    purpose: 'Staff leave applications register with policy-year quota, used, pending, and closing leave balances.',
    filterSchema: [
      { key: 'dateFrom', label: 'From Date', type: 'date' },
      { key: 'dateTo', label: 'To Date', type: 'date' },
      { key: 'departmentId', label: 'Department', type: 'select', optionsSource: 'departments' },
      {
        key: 'leaveType',
        label: 'Leave Type',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All' },
          { value: 'CASUAL', label: 'Casual' },
          { value: 'SICK', label: 'Sick' },
          { value: 'ANNUAL', label: 'Annual' },
        ],
      },
      {
        key: 'status',
        label: 'Status',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All' },
          { value: 'PENDING', label: 'Pending' },
          { value: 'APPROVED', label: 'Approved' },
          { value: 'REJECTED', label: 'Rejected' },
        ],
      },
    ],
  },
  {
    key: 'payroll-monthly-register',
    pageNumber: 35,
    module: 'HR & Payroll',
    category: 'HR & Payroll',
    categoryKey: 'HR & Payroll',
    rbacModule: 'HR & Payroll',
    rbacSubModule: 'reports',
    title: 'Monthly Payroll Register',
    purpose: 'Monthly employee salary register showing net pay separately from paid amount and RBAC self-service scoping.',
    filterSchema: [
      { key: 'month', label: 'Month (YYYY-MM)', type: 'month' },
      { key: 'departmentId', label: 'Department', type: 'select', optionsSource: 'departments' },
      {
        key: 'status',
        label: 'Payment Status',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All' },
          { value: 'PAID', label: 'Paid' },
          { value: 'PARTIALLY_PAID', label: 'Partially Paid' },
          { value: 'PENDING', label: 'Pending' },
          { value: 'UNPAID', label: 'Unpaid' },
        ],
      },
      { key: 'staffId', label: 'Employee', type: 'select', optionsSource: 'staff' },
    ],
  },
  {
    key: 'finance-income-expense',
    pageNumber: 36,
    module: 'Finance',
    category: 'Finance',
    categoryKey: 'Finance',
    rbacModule: 'Finance',
    rbacSubModule: 'reports',
    title: 'Income & Expense Statement',
    purpose: 'Category-wise institutional income vs expenditure summary supporting Cash and Accrual basis.',
    filterSchema: [
      { key: 'month', label: 'Month (YYYY-MM)', type: 'month' },
      { key: 'dateFrom', label: 'From Date', type: 'date' },
      { key: 'dateTo', label: 'To Date', type: 'date' },
      { key: 'category', label: 'Category', type: 'multiselect', optionsSource: 'financeCategories' },
      {
        key: 'status',
        label: 'Expense Status',
        type: 'select',
        options: [
          { value: 'Approved', label: 'Approved' },
          { value: 'ALL', label: 'All (excl. Rejected)' },
        ],
      },
      {
        key: 'basis',
        label: 'Basis',
        type: 'select',
        options: [
          { value: 'CASH', label: 'Cash Basis' },
          { value: 'ACCRUAL', label: 'Accrual Basis' },
        ],
      },
    ],
  },
  {
    key: 'finance-cash-bank-book',
    pageNumber: 37,
    module: 'Finance',
    category: 'Finance',
    categoryKey: 'Finance',
    rbacModule: 'Finance',
    rbacSubModule: 'reports',
    title: 'Cash & Bank Book',
    purpose: 'Chronological treasury ledger of cash, bank, and digital wallet inflows, outflows, and closing balances.',
    filterSchema: [
      { key: 'dateFrom', label: 'From Date', type: 'date', defaultValue: 'month-start' },
      { key: 'dateTo', label: 'To Date', type: 'date', defaultValue: 'month-end' },
      {
        key: 'accountType',
        label: 'Account Type',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All' },
          { value: 'CASH', label: 'Cash' },
          { value: 'BANK', label: 'Bank' },
          { value: 'DIGITAL_WALLET', label: 'Digital Wallet' },
        ],
      },
      { key: 'walletId', label: 'Wallet / Account', type: 'select', optionsSource: 'wallets' },
      {
        key: 'status',
        label: 'Wallet Status',
        type: 'select',
        options: [
          { value: 'ACTIVE', label: 'Active' },
          { value: 'INACTIVE', label: 'Inactive' },
          { value: 'ALL', label: 'All' },
        ],
      },
    ],
  },
  {
    key: 'finance-wallet-report',
    pageNumber: 53,
    module: 'Finance',
    category: 'Finance',
    categoryKey: 'Finance',
    rbacModule: 'Finance',
    rbacSubModule: 'reports',
    title: 'Wallet Report',
    purpose: 'Where each wallet\'s money came from and went to: credits and debits by source, with opening and closing balances.',
    filterSchema: [
      { key: 'dateFrom', label: 'From Date', type: 'date', defaultValue: 'month-start' },
      { key: 'dateTo', label: 'To Date', type: 'date', defaultValue: 'month-end' },
      {
        key: 'accountType',
        label: 'Account Type',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All' },
          { value: 'CASH', label: 'Cash' },
          { value: 'BANK', label: 'Bank' },
          { value: 'DIGITAL_WALLET', label: 'Digital Wallet' },
        ],
      },
      { key: 'walletId', label: 'Wallet / Account', type: 'select', optionsSource: 'wallets' },
      {
        key: 'status',
        label: 'Wallet Status',
        type: 'select',
        options: [
          { value: 'ACTIVE', label: 'Active' },
          { value: 'INACTIVE', label: 'Inactive' },
          { value: 'ALL', label: 'All' },
        ],
      },
    ],
  },
];

const HANDLERS = {
  'staff-employee-register': buildStaffEmployeeRegister,
  'staff-attendance-punctuality': buildStaffAttendancePunctuality,
  'hr-leave-register': buildHrLeaveRegister,
  'payroll-monthly-register': buildPayrollMonthlyRegister,
  'finance-income-expense': buildFinanceIncomeExpense,
  'finance-cash-bank-book': buildFinanceCashBankBook,
  'finance-wallet-report': buildFinanceWalletReport,
};

const ACTIONS = {};

module.exports = {
  CATALOG,
  HANDLERS,
  ACTIONS,
  buildStaffEmployeeRegister,
  buildStaffAttendancePunctuality,
  buildHrLeaveRegister,
  buildPayrollMonthlyRegister,
  buildFinanceIncomeExpense,
  buildFinanceCashBankBook,
};
