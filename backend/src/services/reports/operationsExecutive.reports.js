const mongoose = require('mongoose');
const {
  FrontOfficeInquiry,
  FrontOfficeVisitor,
  FrontOfficeComplaint,
  HostelRoom,
  HostelRegistration,
  HostelAllocation,
  InventoryItem,
  InventoryExpense,
  StockMovement,
  PurchaseOrder,
  Student,
  Program,
  Class,
  Staff,
  Attendance,
  FeeChallan,
  FeeChallanLine,
  FeeHead,
  FeePaymentReceipt,
  Exam,
  ExamResult,
  ReportExportLog,
  ActivityLog,
  User,
  AcademicSession,
} = require('../../models');
const {
  COMPLAINT_CATEGORIES,
  COMPLAINT_STATUSES,
  COMPLAINT_CLOSED_STATUSES,
  complaintStatusLabel,
  complaintStatusSteps,
} = require('../../models/FrontOffice');
const { ACTIVE_STUDENT_FILTER, withActiveStudentFilter } = require('../../utils/studentStatus');
const {
  parseMulti,
  applyMultiIdFilter,
  applyMultiStringFilter,
  matchesMultiValue,
  parseBooleanFlag,
  toObjectIds,
  resolveDateRange,
  resolveSession,
  formatRs,
  formatNum,
  formatPct,
  pctValue,
  formatDate,
  daysBetween,
  fullName,
  maskValue,
  loadUserPermissions,
  canViewPrivateData,
} = require('./reportHelpers');
const { classify, tally } = require('../../utils/attendanceStatus');
const { loadCalendar } = require('../workingDays');
const { loadChallanLines } = require('./feeCalculations');
// Challans that owe nothing more (an uncovered amount on them is old bookkeeping, not collectable)
const FEE_CLOSED = new Set(['PAID', 'SETTLED']);
// Days in the attendance rate: present (incl. late / half day), absent, leave. Short leave and off days are not.
const COUNTED = new Set(['present', 'absent', 'leave']);

// ---------------------------------------------------------------------------
// Shared Helpers (ponytail: local context, date & permission checks)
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
  const prevDate = new Date(year, m - 2, 1);
  const prevMonth = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, '0')}`;
  const prevDays = new Date(prevDate.getFullYear(), prevDate.getMonth() + 1, 0).getDate();
  const prevStartStr = `${prevMonth}-01`;
  const prevEndStr = `${prevMonth}-${String(prevDays).padStart(2, '0')}`;
  const prevStart = new Date(prevDate.getFullYear(), prevDate.getMonth(), 1, 0, 0, 0, 0);
  const prevEnd = new Date(prevDate.getFullYear(), prevDate.getMonth(), prevDays, 23, 59, 59, 999);
  return {
    month: target,
    startStr,
    endStr,
    start,
    end,
    prevMonth,
    prevStartStr,
    prevEndStr,
    prevStart,
    prevEnd,
  };
}

async function resolveContext(ctxOrUser) {
  if (ctxOrUser && ctxOrUser.permCtx) return ctxOrUser;
  const reqUser = ctxOrUser?.reqUser || (ctxOrUser && (ctxOrUser.id || ctxOrUser._id || ctxOrUser.role) ? ctxOrUser : null);
  let permCtx = await loadUserPermissions(reqUser);
  // ponytail: allow inline mock permissions in direct unit tests without a DB User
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
  const sessionCtx = ctxOrUser?.sessionCtx || await resolveSession();
  return { reqUser, permCtx, sessionCtx, def: ctxOrUser?.def || null };
}

function canMutate(permCtx, checks = []) {
  if (!permCtx) return false;
  if (permCtx.isSuper || permCtx.permissions?.all === true) return true;
  const actions = permCtx.permissions?.actions || permCtx.permissions?.crud || permCtx.permissions;
  if (!actions || typeof actions !== 'object') return false;
  return checks.some(([modLabel, subId]) => {
    const mKey = Object.keys(actions).find(k => k.toLowerCase() === modLabel.toLowerCase());
    const modObj = mKey ? actions[mKey] : null;
    if (!modObj || typeof modObj !== 'object') return false;
    const sKey = Object.keys(modObj).find(k => k.toLowerCase() === subId.toLowerCase());
    const subObj = sKey ? modObj[sKey] : modObj._root;
    if (!subObj || typeof subObj !== 'object') return false;
    return subObj.create === true || subObj.update === true || subObj.approvals === true;
  });
}

function assertWriteAccess(ctx, checks, message = 'Forbidden: insufficient permissions for this action') {
  if (!ctx?.reqUser && !ctx?.permCtx) return;
  if (!canMutate(ctx.permCtx, checks)) {
    const err = new Error(message);
    err.statusCode = 403;
    throw err;
  }
}

function buildSelectedFilters(entries) {
  return entries
    .filter(([, value]) => value !== undefined && value !== null && value !== '' && value !== 'ALL' && value !== 'all')
    .map(([key, value, label]) => ({ key, label: label || key, value: String(value) }));
}

function extractId(val) {
  if (!val) return '';
  if (typeof val === 'object') return String(val._id || val.id || '');
  return String(val);
}

function applyStudentSessionProgramFilter(baseFilter, sessionId, programId, classId = null) {
  const filter = withActiveStudentFilter(baseFilter);
  if (sessionId && sessionId !== 'all' && sessionId !== '*' && mongoose.Types.ObjectId.isValid(sessionId)) {
    const sObjId = new mongoose.Types.ObjectId(sessionId);
    const sessionCond = {
      $or: [
        { sessionId: sObjId },
        { 'academicRecords.sessionId': sObjId },
        { 'installments.sessionId': sObjId },
      ],
    };
    filter.$and = Array.isArray(filter.$and) ? [...filter.$and, sessionCond] : [sessionCond];
  }
  applyMultiIdFilter(filter, 'programId', programId);
  if (classId) applyMultiIdFilter(filter, 'classId', classId);
  return filter;
}

// ---------------------------------------------------------------------------
// Page 38 — Front Office Visitor & Inquiry Register
// ---------------------------------------------------------------------------

async function buildFrontOfficeVisitorInquiry(query = {}) {
  const { start, end, startStr, endStr } = safeDateRange(query.dateFrom, query.dateTo, 90);

  const [visitors, inquiries] = await Promise.all([
    FrontOfficeVisitor.find({
      $or: [
        { visitDate: { $gte: startStr, $lte: endStr } },
        { date: { $gte: startStr, $lte: endStr } },
        { createdAt: { $gte: start, $lte: end } },
      ],
    })
      .populate('interestedProgramId', 'name')
      .populate('assignedOfficerId', 'name')
      .sort({ createdAt: -1 })
      .lean(),
    FrontOfficeInquiry.find({
      createdAt: { $gte: start, $lte: end },
    })
      .populate('programInterest', 'name')
      .populate('assignedOfficerId', 'name')
      .sort({ createdAt: -1 })
      .lean(),
  ]);

  const inqIds = inquiries.map(i => i._id);
  const enrolledStudents = inqIds.length
    ? await Student.find({ inquiryId: { $in: inqIds } }).select('inquiryId _id').lean()
    : [];
  const enrolledByInq = new Set(enrolledStudents.map(s => String(s.inquiryId)));

  const now = new Date();
  const unified = [];

  visitors.forEach(v => {
    const dateVal = v.visitDate || v.date || toLocalDateStr(v.createdAt);
    const officer = v.assignedOfficerName || v.assignedOfficerId?.name || 'Reception';
    const hasFollowUpDue = Boolean(v.followUpDate && new Date(v.followUpDate) <= now && !/completed|closed|converted/i.test(v.outcome || ''));
    const outcome = v.outcome || (v.outTime ? 'Visited / Checked Out' : 'Walk-in Visit');

    unified.push({
      _rowId: `vis_${v._id}`,
      _type: 'VISITOR',
      _rawDate: String(dateVal).slice(0, 10),
      _inquiryType: 'VISITOR',
      _status: hasFollowUpDue ? 'FOLLOW_UP_DUE' : 'VISITED',
      _followUpDue: hasFollowUpDue,
      _converted: false,
      date: formatDate(dateVal),
      visitorCaller: v.visitorName || 'Visitor',
      purpose: v.purpose || 'Walk-in Visit',
      interestedProgram: v.interestedProgramId?.name || '—',
      officer,
      outcome,
    });
  });

  inquiries.forEach(inq => {
    const dateVal = toLocalDateStr(inq.createdAt);
    const officer = inq.assignedOfficerName || inq.assignedOfficerId?.name || 'Admissions Desk';
    const inqSt = String(inq.status || 'NEW').toUpperCase();
    const isConverted =
      enrolledByInq.has(String(inq._id)) ||
      inqSt === 'APPROVED' ||
      inqSt === 'CONVERTED' ||
      ['SUBMITTED', 'UNDER_REVIEW', 'APPROVED'].includes(String(inq.applicationStatus || '').toUpperCase()) ||
      Boolean(inq.applicationId);
    const isOpenInq = !['APPROVED', 'CONVERTED', 'REJECTED', 'CLOSED', 'DROPPED'].includes(inqSt);
    const hasPendingFollowUp =
      (Array.isArray(inq.followUps) && inq.followUps.some(f => f.status === 'PENDING')) ||
      Boolean(inq.followUpDate && new Date(inq.followUpDate) <= now && isOpenInq);

    const outcome = enrolledByInq.has(String(inq._id))
      ? 'Enrolled'
      : (isConverted ? `Application (${inq.applicationStatus || inq.status})` : (inq.status || 'NEW'));

    unified.push({
      _rowId: `inq_${inq._id}`,
      _type: 'INQUIRY',
      _rawDate: dateVal,
      _inquiryType: inq.inquiryType || 'Walk-in',
      _status: String(inq.status || 'NEW').toUpperCase(),
      _followUpDue: !isConverted && hasPendingFollowUp,
      _converted: isConverted,
      date: formatDate(inq.createdAt),
      visitorCaller: inq.studentName || 'Applicant',
      purpose: inq.inquiryType ? `Inquiry (${inq.inquiryType})` : 'Admission Inquiry',
      interestedProgram: inq.programInterest?.name || '—',
      officer,
      outcome,
    });
  });

  let rows = unified;
  const inqTypes = parseMulti(query.inquiryType).filter(v => !/^all$/i.test(v)).map(v => v.toLowerCase());
  if (inqTypes.length > 0) {
    rows = rows.filter(r => inqTypes.some(t => r._inquiryType.toLowerCase() === t || r.purpose.toLowerCase().includes(t)));
  }
  if (query.officerName && String(query.officerName).trim()) {
    const target = String(query.officerName).trim().toLowerCase();
    rows = rows.filter(r => r.officer.toLowerCase().includes(target));
  }
  const stValues = parseMulti(query.status).filter(v => !/^all$/i.test(v)).map(v => v.trim().toUpperCase());
  if (stValues.length > 0) {
    rows = rows.filter(r =>
      stValues.some(st => (st === 'FOLLOW_UP_DUE' ? r._followUpDue : st === 'CONVERTED' ? r._converted : r._status === st))
    );
  }

  rows.sort((a, b) => (b._rawDate || '').localeCompare(a._rawDate || ''));

  const visitorCount = rows.filter(r => r._type === 'VISITOR').length;
  const inquiryCount = rows.filter(r => r._type === 'INQUIRY').length;
  const followUpDueCount = rows.filter(r => r._followUpDue).length;
  const convertedCount = rows.filter(r => r._converted).length;

  return {
    selectedFilters: buildSelectedFilters([
      ['dateFrom', startStr, 'From'],
      ['dateTo', endStr, 'To'],
      ['inquiryType', query.inquiryType, 'Inquiry type'],
      ['officerName', query.officerName, 'Officer'],
      ['status', query.status, 'Status'],
    ]),
    kpis: [
      { label: 'Visitors', value: formatNum(visitorCount), tone: 'info' },
      { label: 'Admission inquiries', value: formatNum(inquiryCount), tone: 'default' },
      { label: 'Follow-ups due', value: formatNum(followUpDueCount), tone: followUpDueCount > 0 ? 'warning' : 'default' },
      { label: 'Converted to applications', value: formatNum(convertedCount), tone: 'success' },
    ],
    columns: [
      { key: 'date', label: 'Date', align: 'left' },
      { key: 'visitorCaller', label: 'Visitor / caller', align: 'left' },
      { key: 'purpose', label: 'Purpose', align: 'left' },
      { key: 'interestedProgram', label: 'Interested program', align: 'left' },
      { key: 'officer', label: 'Officer', align: 'left' },
      { key: 'outcome', label: 'Outcome', align: 'left' },
    ],
    rows,
    totalsRow: rows.length
      ? {
          date: 'Total',
          visitorCaller: `${rows.length} reception interaction(s)`,
          purpose: `${visitorCount} visitor(s) / ${inquiryCount} inquiry(s)`,
          interestedProgram: '—',
          officer: '—',
          outcome: `${convertedCount} converted`,
        }
      : null,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: followUpDueCount > 0 ? 'warning' : 'info',
      message: `${startStr} to ${endStr}: ${visitorCount} visitor(s) and ${inquiryCount} admission inquiry(s); ${followUpDueCount} follow-up(s) due and ${convertedCount} converted to applications.`,
    },
  };
}

// ---------------------------------------------------------------------------
// Page 39 — Complaints & Grievance Resolution Tracker
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Shared by the three complaint reports (#39, #54, #55)
// ---------------------------------------------------------------------------

const COMPLAINT_CLOSED = ['resolved', 'dismissed', 'rejected'];
// Mongo expression: true when the complaint's status is closed (case-insensitive)
const COMPLAINT_CLOSED_EXPR = { $in: [{ $toLower: { $ifNull: ['$status', ''] } }, COMPLAINT_CLOSED] };

function hasComplaintDetailAccess(permCtx) {
  return permCtx.isSuper ||
    permCtx.permissions?.all === true ||
    canViewPrivateData(permCtx, 'Complaints', '_root') ||
    canViewPrivateData(permCtx, 'Front Office', 'complaint');
}

/** Received-date range (empty = this month, same as the filters' month-start / month-end defaults), sessions and status. */
function complaintBaseFilter(query = {}) {
  const range = query.dateFrom || query.dateTo
    ? safeDateRange(query.dateFrom, query.dateTo, 30)
    : monthBounds();
  const filter = { createdAt: { $gte: range.start, $lte: range.end } };
  const sessionIds = applyMultiIdFilter(filter, 'sessionId', query.sessionId);
  const statuses = parseMulti(query.status);
  if (statuses.length > 0) {
    const regexes = statuses.map(s => new RegExp(`^${escapeRegex(s).replace(/[ _]/g, '[ _]')}$`, 'i'));
    filter.status = regexes.length === 1 ? regexes[0] : { $in: regexes };
  }
  return { filter, range, sessionIds };
}

/** Filter chips show names, not ids: [key, label, ids, Model, toName] */
async function namedFilterChips(query, range, idChips, plain = []) {
  const chips = [['dateFrom', range.startStr, 'From'], ['dateTo', range.endStr, 'To']];
  const named = await Promise.all(idChips.map(async ([key, label, ids, Model, toName]) => {
    if (!ids.length) return null;
    const docs = await Model.find({ _id: { $in: ids } }).select('name fName lName rollNumber staffId').lean();
    return [key, docs.map(toName).join(', ') || `${ids.length} selected`, label];
  }));
  chips.push(...named.filter(Boolean), ...plain.map(([key, label]) => [key, query[key], label]));
  return buildSelectedFilters(chips);
}

const sessionChip = (ids) => ['sessionId', 'Session', ids, AcademicSession, (d) => d.name];

// Fields kept per complaint for the row dialogs of #54 / #55 (pushed inside the same aggregation)
const COMPLAINT_ITEM_FIELDS = {
  caseId: 1, createdAt: 1, subject: 1, status: 1, priority: 1, type: 1, complainantName: 1, category: 1,
  slaDueDate: 1, escalated: 1, escalatedAt: 1, resolvedAt: 1, history: 1, remarks: 1,
};
const COMPLAINT_ITEM_PUSH = Object.fromEntries(Object.keys(COMPLAINT_ITEM_FIELDS).map(k => [k, '$' + k]));

const pad2 = (n) => String(n).padStart(2, '0');
const formatDateTime = (d) => {
  const dt = d ? new Date(d) : null;
  return dt && !Number.isNaN(dt.getTime()) ? `${formatDate(dt)} ${pad2(dt.getHours())}:${pad2(dt.getMinutes())}` : '—';
};
const dayCount = (from, to) => Math.max(0, Math.floor((new Date(to) - new Date(from)) / 86400000));

/**
 * Every step a complaint went through, oldest first: its recorded history (created, status / priority /
 * escalation / target date / assignment changes) plus the remarks. Complaints saved before step history existed
 * only show what is stored for them (created, escalated, resolved dates) and say so.
 */
function complaintTimeline(item, detailAccess) {
  const history = Array.isArray(item.history) ? item.history : [];
  const steps = history.map(h => ({
    at: h.at,
    step: h.action,
    detail: h.action === 'Created' ? `Registered as ${h.to}` : `${h.from} → ${h.to}`,
    by: h.byName || '—',
  }));
  // Saved before step history existed: add what the stored dates prove, marked as such
  const derivedNote = ' (from stored dates; not recorded at the time)';
  (complaintStatusSteps(item) || []).filter(st => st.derived).forEach(st => steps.push({
    at: st.at,
    step: st.created ? 'Created' : 'Status',
    detail: (st.created ? 'Registered as Pending' : `${st.from} → ${st.to}`) + derivedNote,
    by: '—',
  }));
  if (!steps.some(st => st.step === 'Created')) {
    steps.push({ at: item.createdAt, step: 'Created', detail: `Registered${derivedNote}`, by: '—' });
  }
  if (item.escalatedAt && !history.some(h => h.action === 'Escalation')) {
    steps.push({ at: item.escalatedAt, step: 'Escalation', detail: `Escalated${derivedNote}`, by: '—' });
  }
  (item.remarks || []).forEach(r => steps.push({
    at: r.createdAt || r.date,
    step: 'Remark',
    detail: detailAccess ? (r.text || r.remark || '') : 'Restricted',
    by: r.authorName || '—',
  }));
  return steps
    .sort((a, b) => new Date(a.at) - new Date(b.at))
    .map(st => ({ ...st, day: `Day ${dayCount(item.createdAt, st.at) + 1}`, at: formatDateTime(st.at) }));
}

/** Row dialog listing the complaints behind a staff / student row (already limited by the report's filters). */
function complaintListDialog(who, items, detailAccess, involvementLabel = '') {
  const now = new Date();
  return {
    kind: 'complaints',
    title: `${who} — ${items.length} complaint(s)`,
    emptyText: 'No complaints for the selected filters.',
    columns: [
      { key: 'caseId', label: 'Case ID' },
      { key: 'date', label: 'Received' },
      ...(involvementLabel ? [{ key: 'involvement', label: involvementLabel }] : []),
      { key: 'type', label: 'Type' },
      { key: 'complainant', label: 'Complainant' },
      { key: 'subject', label: 'Subject' },
      { key: 'priority', label: 'Priority' },
      { key: 'status', label: 'Status' },
      { key: 'lifespan', label: 'Lifespan' },
    ],
    rows: [...items]
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .map(i => {
        const status = complaintStatusLabel(i.status);
        const closed = COMPLAINT_CLOSED_STATUSES.includes(status);
        return {
          caseId: i.caseId || '—',
          date: formatDate(i.createdAt),
          involvement: i.involvement,
          type: i.type || '—',
          complainant: detailAccess ? (i.complainantName || '—') : maskValue(i.complainantName, 2),
          subject: detailAccess ? (i.subject || '—') : 'Restricted',
          priority: i.priority || 'Medium',
          status,
          lifespan: closed
            ? (i.resolvedAt ? `Closed in ${dayCount(i.createdAt, i.resolvedAt)}d` : 'Closed (date not recorded)')
            : `Open ${dayCount(i.createdAt, now)}d`,
          escalated: Boolean(i.escalated),
          targetDate: i.slaDueDate ? formatDate(i.slaDueDate) : '',
          timeline: complaintTimeline(i, detailAccess),
        };
      }),
  };
}

async function buildComplaintsResolutionTracker(query = {}, ctxOrUser = null) {
  const { permCtx } = await resolveContext(ctxOrUser);
  const detailAccess = hasComplaintDetailAccess(permCtx);
  const { filter, range, sessionIds } = complaintBaseFilter(query);
  const { startStr, endStr } = range;
  applyMultiStringFilter(filter, 'category', query.category, { caseInsensitive: true });
  applyMultiStringFilter(filter, 'priority', query.priority, { caseInsensitive: true });
  const assignedIds = applyMultiIdFilter(filter, 'assignedToIds', query.assignedTo);

  const complaints = await FrontOfficeComplaint.find(filter)
    .select('caseId status createdAt resolvedAt slaDueDate escalated complainantNotified category priority assignedToIds complainantName details')
    .populate('assignedToIds', 'name staffId')
    .sort({ createdAt: -1 })
    .lean();

  const now = new Date();
  let openCount = 0;
  let resolvedCount = 0;
  let overdueCount = 0;

  const rows = complaints.map(c => {
    const stRaw = String(c.status || 'Pending');
    const isResolved = ['resolved', 'dismissed', 'rejected'].includes(stRaw.toLowerCase());
    if (isResolved) resolvedCount += 1;
    else openCount += 1;

    const ageDays = isResolved && c.resolvedAt
      ? daysBetween(c.createdAt, c.resolvedAt)
      : daysBetween(c.createdAt, now);
    const slaDue = c.slaDueDate ? new Date(c.slaDueDate) : null;
    const isOverdue = !isResolved && (slaDue ? slaDue < now : ageDays > 7);
    if (isOverdue) overdueCount += 1;

    const assignedNames = Array.isArray(c.assignedToIds) && c.assignedToIds.length > 0
      ? c.assignedToIds.map(a => a?.name).filter(Boolean).join(', ')
      : 'Unassigned';

    const slaParts = [];
    if (isOverdue) slaParts.push('OVERDUE');
    else if (isResolved) slaParts.push('Closed');
    else slaParts.push('On Track');
    if (c.escalated) slaParts.push('Escalated');
    if (c.complainantNotified) slaParts.push('Notified');

    return {
      _rowId: String(c._id),
      caseId: c.caseId || '—',
      receivedDate: formatDate(c.createdAt),
      category: c.category || 'General',
      priority: c.priority || 'Medium',
      assignedTo: assignedNames,
      status: stRaw,
      ageDays,
      slaStatus: slaParts.join(' · '),
      slaDueDate: slaDue ? formatDate(slaDue) : '—',
      isOverdue,
      escalated: Boolean(c.escalated),
      complainantNotified: Boolean(c.complainantNotified),
      actionContext: {
        complaintId: String(c._id),
        status: stRaw,
        priority: c.priority || 'Medium',
        escalated: c.escalated ? 'true' : 'false',
        slaDueDate: c.slaDueDate ? toLocalDateStr(c.slaDueDate) : '',
      },
      // Redact sensitive grievance narratives / complainant identity if user lacks Complaints/Front Office read/update
      complainantName: detailAccess ? (c.complainantName || '—') : maskValue(c.complainantName, 2),
      details: detailAccess ? (c.details || '—') : 'Restricted',
    };
  });

  return {
    selectedFilters: await namedFilterChips(query, { startStr, endStr }, [
      sessionChip(sessionIds),
      ['assignedTo', 'Assigned staff', assignedIds, Staff, (d) => d.name],
    ], [['category', 'Category'], ['priority', 'Priority'], ['status', 'Status']]),
    kpis: [
      { label: 'Total cases', value: formatNum(rows.length), tone: 'info' },
      { label: 'Open', value: formatNum(openCount), tone: openCount > 0 ? 'warning' : 'default' },
      { label: 'Resolved', value: formatNum(resolvedCount), tone: 'success' },
      { label: 'Overdue', value: formatNum(overdueCount), tone: overdueCount > 0 ? 'danger' : 'default' },
    ],
    columns: [
      { key: 'caseId', label: 'Case ID', align: 'left' },
      { key: 'receivedDate', label: 'Received', align: 'left' },
      { key: 'category', label: 'Category', align: 'left' },
      { key: 'priority', label: 'Priority', align: 'center' },
      { key: 'assignedTo', label: 'Assigned to', align: 'left' },
      { key: 'status', label: 'Status', align: 'center' },
      { key: 'ageDays', label: 'Age', align: 'right' },
      { key: 'slaStatus', label: 'SLA / Escalation', align: 'left' },
    ],
    rows,
    totalsRow: rows.length
      ? {
          caseId: 'Total',
          receivedDate: `${rows.length} case(s)`,
          category: '—',
          priority: '—',
          assignedTo: '—',
          status: `${openCount} Open / ${resolvedCount} Resolved`,
          ageDays: Math.round(rows.reduce((s, r) => s + r.ageDays, 0) / rows.length),
          slaStatus: `${overdueCount} overdue`,
        }
      : null,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: overdueCount > 0 ? 'warning' : 'info',
      message: detailAccess
        ? `${rows.length} complaint case(s): ${openCount} open, ${resolvedCount} resolved, ${overdueCount} SLA-overdue.`
        : `${rows.length} complaint case(s) (${overdueCount} overdue). Sensitive complaint narratives and complainant identities are restricted.`,
    },
  };
}

// ---------------------------------------------------------------------------
// Page 54 — Staff Complaint Report: per staff member, complaints they made (type Staff → staffId)
// and complaints assigned to them (assignedToIds). Counting happens in Mongo; only names are read after.
// ---------------------------------------------------------------------------

async function buildStaffComplaintReport(query = {}, ctxOrUser = null) {
  const { permCtx } = await resolveContext(ctxOrUser);
  const detailAccess = hasComplaintDetailAccess(permCtx);
  const { filter, range, sessionIds } = complaintBaseFilter(query);
  const staffIds = toObjectIds(query.staffId);
  const involvement = String(query.involvement || 'ALL').toUpperCase();
  const wantMade = involvement !== 'ASSIGNED';
  const wantAssigned = involvement !== 'MADE';
  const onlyStaff = (field) => (staffIds.length ? [{ $match: { [field]: { $in: staffIds } } }] : []);

  const [agg = {}] = await FrontOfficeComplaint.aggregate([ // $facet returns one document
    { $match: filter },
    { $sort: { createdAt: -1 } },
    { $project: { ...COMPLAINT_ITEM_FIELDS, staffId: 1, assignedToIds: 1, assignees: '$assignedToIds', resolvedAt: 1, closed: COMPLAINT_CLOSED_EXPR } },
    {
      $facet: {
        made: wantMade ? [
          { $match: { type: 'Staff', staffId: { $ne: null } } },
          ...onlyStaff('staffId'),
          { $group: { _id: '$staffId', made: { $sum: 1 }, items: { $push: { ...COMPLAINT_ITEM_PUSH, assignees: '$assignees' } } } },
        ] : [{ $match: { _id: null } }],
        assigned: wantAssigned ? [
          { $unwind: '$assignedToIds' },
          ...onlyStaff('assignedToIds'),
          {
            $group: {
              _id: '$assignedToIds',
              assigned: { $sum: 1 },
              closed: { $sum: { $cond: ['$closed', 1, 0] } },
              timed: { $sum: { $cond: [{ $and: ['$closed', { $ne: ['$resolvedAt', null] }] }, 1, 0] } },
              timedMs: { $sum: { $cond: [{ $and: ['$closed', { $ne: ['$resolvedAt', null] }] }, { $subtract: ['$resolvedAt', '$createdAt'] }, 0] } },
              items: { $push: { ...COMPLAINT_ITEM_PUSH, assignees: '$assignees' } },
            },
          },
        ] : [{ $match: { _id: null } }],
        unlinked: [{ $match: { type: 'Staff', staffId: null } }, { $count: 'n' }],
      },
    },
  ]);

  const byStaff = new Map();
  const entry = (id) => {
    const key = String(id);
    if (!byStaff.has(key)) byStaff.set(key, { id, made: 0, assigned: 0, closed: 0, timed: 0, timedMs: 0, items: [] });
    return byStaff.get(key);
  };
  (agg.made || []).forEach(g => {
    const e = entry(g._id);
    e.made = g.made;
    e.items.push(...(g.items || []).map(i => ({ ...i, involvement: 'Made' })));
  });
  (agg.assigned || []).forEach(g => {
    const e = entry(g._id);
    Object.assign(e, { assigned: g.assigned, closed: g.closed, timed: g.timed, timedMs: g.timedMs });
    e.items.push(...(g.items || []).map(i => ({ ...i, involvement: 'Assigned' })));
  });

  // one lookup for the listed staff and everyone assigned to their complaints (for the dialog's Involvement column)
  const assigneeIds = [...byStaff.values()].flatMap(e => e.items.flatMap(i => i.assignees || []));
  const staffDocs = await Staff.find({ _id: { $in: [...byStaff.values()].map(e => e.id).concat(assigneeIds) } })
    .select('name staffId empDepartment').lean();
  const staffById = new Map(staffDocs.map(d => [String(d._id), d]));

  const rows = [...byStaff.values()].map(e => {
    const st = staffById.get(String(e.id));
    const staffName = st ? `${st.name} (${st.staffId})` : 'Deleted staff record';
    return {
      _rowId: String(e.id),
      staffName,
      dialog: complaintListDialog(staffName, e.items.map(i => {
        const names = (i.assignees || []).map(id => staffById.get(String(id))?.name || 'Deleted staff record').join(', ');
        return { ...i, involvement: names || 'Unassigned' };
      }), detailAccess, 'Involvement'),
      department: st?.empDepartment || '—',
      madeCount: e.made,
      assignedCount: e.assigned,
      assignedOpen: e.assigned - e.closed,
      assignedClosed: e.closed,
      avgResolutionDays: e.timed ? Math.round((e.timedMs / e.timed / 86400000) * 10) / 10 : '—',
    };
  }).sort((a, b) => a.staffName.localeCompare(b.staffName));

  const sum = (k) => rows.reduce((t, r) => t + r[k], 0);
  const unlinked = agg.unlinked?.[0]?.n || 0;
  return {
    selectedFilters: await namedFilterChips(query, range, [
      sessionChip(sessionIds),
      ['staffId', 'Staff', staffIds, Staff, (d) => d.name],
    ], [['involvement', 'Involvement'], ['status', 'Status']]),
    kpis: [
      { label: 'Staff listed', value: formatNum(rows.length), tone: 'info' },
      { label: 'Complaints made', value: formatNum(sum('madeCount')), tone: 'default' },
      { label: 'Assignments', value: formatNum(sum('assignedCount')), tone: 'default' },
      { label: 'Assigned — open', value: formatNum(sum('assignedOpen')), tone: sum('assignedOpen') > 0 ? 'warning' : 'default' },
    ],
    columns: [
      { key: 'staffName', label: 'Staff', align: 'left' },
      { key: 'department', label: 'Department', align: 'left' },
      { key: 'madeCount', label: 'Complaints made', align: 'right' },
      { key: 'assignedCount', label: 'Complaints assigned', align: 'right' },
      { key: 'assignedOpen', label: 'Assigned — open', align: 'right' },
      { key: 'assignedClosed', label: 'Assigned — closed', align: 'right' },
      { key: 'avgResolutionDays', label: 'Avg resolution (days)', align: 'right' },
    ],
    rows,
    totalsRow: rows.length
      ? {
          staffName: 'Total', department: `${rows.length} staff`,
          madeCount: sum('madeCount'), assignedCount: sum('assignedCount'),
          assignedOpen: sum('assignedOpen'), assignedClosed: sum('assignedClosed'), avgResolutionDays: '—',
        }
      : null,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: unlinked > 0 ? 'warning' : 'info',
      message: `${rows.length} staff member(s) with complaints from ${range.startStr} to ${range.endStr}. Closed = resolved, dismissed or rejected; average resolution counts only closed complaints with a resolved date.`
        + (unlinked > 0 ? ` ${unlinked} staff complaint(s) in this range are not linked to a staff record and are not counted as "made".` : ''),
    },
  };
}

// ---------------------------------------------------------------------------
// Page 55 — Student Complaint Report: per student, complaints made by the student or their parent (studentId).
// ---------------------------------------------------------------------------

async function buildStudentComplaintReport(query = {}, ctxOrUser = null) {
  const { permCtx } = await resolveContext(ctxOrUser);
  const detailAccess = hasComplaintDetailAccess(permCtx);
  const { filter, range, sessionIds } = complaintBaseFilter(query);
  const classIds = toObjectIds(query.classId);
  let studentIds = toObjectIds(query.studentId);
  if (classIds.length) {
    const inClass = await Student.find({ classId: { $in: classIds }, ...(studentIds.length ? { _id: { $in: studentIds } } : {}) })
      .select('_id').lean();
    studentIds = inClass.map(s => s._id);
  }
  const studentMatch = classIds.length || toObjectIds(query.studentId).length
    ? { studentId: { $in: studentIds } }
    : { studentId: { $ne: null } };

  const [agg = {}] = await FrontOfficeComplaint.aggregate([ // $facet returns one document
    { $match: { ...filter, type: { $in: ['Student', 'Parent'] } } },
    { $sort: { createdAt: -1 } },
    {
      $facet: {
        perStudent: [
          { $match: studentMatch },
          {
            $group: {
              _id: '$studentId',
              byStudent: { $sum: { $cond: [{ $eq: ['$type', 'Student'] }, 1, 0] } },
              byParent: { $sum: { $cond: [{ $eq: ['$type', 'Parent'] }, 1, 0] } },
              total: { $sum: 1 },
              closed: { $sum: { $cond: [COMPLAINT_CLOSED_EXPR, 1, 0] } },
              items: { $push: COMPLAINT_ITEM_PUSH },
            },
          },
        ],
        unlinked: [{ $match: { studentId: null } }, { $count: 'n' }],
      },
    },
  ]);

  const students = await Student.find({ _id: { $in: (agg.perStudent || []).map(g => g._id) } })
    .select('fName lName rollNumber classId').populate('classId', 'name').lean();
  const studentById = new Map(students.map(st => [String(st._id), st]));

  const rows = (agg.perStudent || []).map(g => {
    const st = studentById.get(String(g._id));
    const name = st ? fullName(st) : 'Deleted student record';
    return {
      _rowId: String(g._id),
      dialog: complaintListDialog(detailAccess ? `${name} (${st?.rollNumber || '—'})` : maskValue(name, 2), g.items || [], detailAccess),
      rollNumber: st?.rollNumber || '—',
      studentName: detailAccess ? name : maskValue(name, 2),
      className: st?.classId?.name || '—',
      byStudent: g.byStudent,
      byParent: g.byParent,
      total: g.total,
      open: g.total - g.closed,
      closed: g.closed,
    };
  }).sort((a, b) => b.total - a.total || String(a.rollNumber).localeCompare(String(b.rollNumber)));

  const sum = (k) => rows.reduce((t, r) => t + r[k], 0);
  const unlinked = agg.unlinked?.[0]?.n || 0;
  return {
    selectedFilters: await namedFilterChips(query, range, [
      sessionChip(sessionIds),
      ['classId', 'Class', classIds, Class, (d) => d.name],
      ['studentId', 'Student', toObjectIds(query.studentId), Student, (d) => `${fullName(d)} (${d.rollNumber})`],
    ], [['status', 'Status']]),
    kpis: [
      { label: 'Students', value: formatNum(rows.length), tone: 'info' },
      { label: 'Complaints', value: formatNum(sum('total')), tone: 'default' },
      { label: 'Open', value: formatNum(sum('open')), tone: sum('open') > 0 ? 'warning' : 'default' },
      { label: 'Closed', value: formatNum(sum('closed')), tone: 'success' },
    ],
    columns: [
      { key: 'rollNumber', label: 'Roll No', align: 'left' },
      { key: 'studentName', label: 'Student', align: 'left' },
      { key: 'className', label: 'Class', align: 'left' },
      { key: 'byStudent', label: 'By student', align: 'right' },
      { key: 'byParent', label: 'By parent', align: 'right' },
      { key: 'total', label: 'Total', align: 'right' },
      { key: 'open', label: 'Open', align: 'right' },
      { key: 'closed', label: 'Closed', align: 'right' },
    ],
    rows,
    totalsRow: rows.length
      ? {
          rollNumber: 'Total', studentName: `${rows.length} student(s)`, className: '—',
          byStudent: sum('byStudent'), byParent: sum('byParent'), total: sum('total'), open: sum('open'), closed: sum('closed'),
        }
      : null,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: unlinked > 0 ? 'warning' : 'info',
      message: `${sum('total')} complaint(s) from ${rows.length} student(s) / parent(s) from ${range.startStr} to ${range.endStr}. Closed = resolved, dismissed or rejected.`
        + (unlinked > 0 ? ` ${unlinked} student/parent complaint(s) in this range are not linked to a student and are not listed.` : ''),
    },
  };
}

// ---------------------------------------------------------------------------
// Page 56 — Complaint Resolution Rate: status of every complaint at the end of each day / week / month,
// rebuilt from its step history (Created + Status steps), with what was received and closed in each period.
// Resolution rate = closed in the period ÷ (open at the period start + received in the period).
// ---------------------------------------------------------------------------

function complaintPeriods(start, end, groupBy) {
  const periods = [];
  let cur = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  while (cur <= end) {
    let next;
    if (groupBy === 'month') next = new Date(cur.getFullYear(), cur.getMonth() + 1, 1);
    else if (groupBy === 'week') next = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + (8 - (cur.getDay() || 7))); // next Monday
    else next = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1);
    const pEnd = new Date(Math.min(next.getTime() - 1, end.getTime()));
    const label = groupBy === 'month'
      ? cur.toLocaleString('en-GB', { month: 'short', year: 'numeric' })
      : groupBy === 'week' ? `${formatDate(cur)} – ${formatDate(pEnd)}` : formatDate(cur);
    periods.push({ start: cur, end: pEnd, label });
    cur = next;
  }
  return periods;
}

async function buildComplaintResolutionRate(query = {}, ctxOrUser = null) {
  const { permCtx } = await resolveContext(ctxOrUser);
  const detailAccess = hasComplaintDetailAccess(permCtx);
  const range = query.dateFrom || query.dateTo ? safeDateRange(query.dateFrom, query.dateTo, 30) : monthBounds();
  const groupBy = ['week', 'month'].includes(String(query.groupBy || '').toLowerCase()) ? String(query.groupBy).toLowerCase() : 'day';

  // Complaints that existed during the range and were not already closed before it
  const match = {
    createdAt: { $lte: range.end },
    $or: [{ resolvedAt: null }, { resolvedAt: { $gte: range.start } }],
  };
  const sessionIds = applyMultiIdFilter(match, 'sessionId', query.sessionId);
  const assignedIds = applyMultiIdFilter(match, 'assignedToIds', query.assignedTo);
  const staffIds = applyMultiIdFilter(match, 'staffId', query.staffId);
  const studentIds = applyMultiIdFilter(match, 'studentId', query.studentId);
  applyMultiStringFilter(match, 'type', query.complainantType, { caseInsensitive: true });
  applyMultiStringFilter(match, 'category', query.category, { caseInsensitive: true });
  applyMultiStringFilter(match, 'priority', query.priority, { caseInsensitive: true });

  // ponytail: one query, then every period re-walks the complaints in memory (fine at school volume; each row also
  // carries its complaints for the row dialog). For very large ranges, bucket the steps in Mongo instead.
  const complaints = await FrontOfficeComplaint.aggregate([
    { $match: match },
    { $sort: { createdAt: -1 } },
    { $project: COMPLAINT_ITEM_FIELDS },
  ]);

  // Each complaint as its status changes over time; ones whose path cannot be rebuilt are left out (and counted)
  const tracks = [];
  let noHistory = 0;
  for (const c of complaints) {
    const steps = complaintStatusSteps(c);
    if (!steps) { noHistory += 1; continue; }
    tracks.push({ item: c, steps });
  }
  const statusAt = (steps, t) => {
    let st = null;
    for (const s2 of steps) { if (s2.at <= t) st = s2.to; else break; }
    return st;
  };
  const isOpen = (st) => st && !COMPLAINT_CLOSED_STATUSES.includes(st);

  const rows = complaintPeriods(range.start, range.end, groupBy).map(p => {
    const before = new Date(p.start.getTime() - 1);
    let received = 0; let started = 0; let resolved = 0; let rejected = 0;
    let openAtStart = 0; let pending = 0; let inProgress = 0;
    const counted = []; // complaints behind this row's numbers, with what each did in the period
    for (const { item, steps } of tracks) {
      const tags = [];
      if (isOpen(statusAt(steps, before))) { openAtStart += 1; tags.push('Open at start'); }
      for (const st of steps) {
        if (st.at < p.start || st.at > p.end) continue;
        if (st.created) { received += 1; tags.push('Received'); }
        else if (st.to === 'In Progress') { started += 1; tags.push('Moved to In Progress'); }
        else if (st.to === 'Resolved') { resolved += 1; tags.push('Resolved'); }
        else if (COMPLAINT_CLOSED_STATUSES.includes(st.to)) { rejected += 1; tags.push(st.to); }
        else tags.push(`Back to ${st.to}`);
      }
      const end = statusAt(steps, p.end);
      if (end === 'Pending') { pending += 1; tags.push('Pending at end'); }
      else if (end === 'In Progress') { inProgress += 1; tags.push('In Progress at end'); }
      if (tags.length) counted.push({ ...item, involvement: tags.join(' · ') });
    }
    const base = openAtStart + received;
    return {
      _rowId: p.label,
      dialog: complaintListDialog(p.label, counted, detailAccess, 'In this period'),
      period: p.label,
      openAtStart,
      received,
      started,
      resolved,
      rejected,
      pending,
      inProgress,
      openAtEnd: pending + inProgress,
      resolutionRate: base ? formatPct(resolved + rejected, base) : '—',
      _rate: base ? pctValue(resolved + rejected, base) : 0,
    };
  });

  const sum = (k) => rows.reduce((t, r) => t + r[k], 0);
  const last = rows[rows.length - 1] || { pending: 0, inProgress: 0, openAtEnd: 0 };
  const openAtRangeStart = rows[0]?.openAtStart || 0;
  const closures = sum('resolved') + sum('rejected');
  const overallBase = openAtRangeStart + sum('received');
  const overallRate = overallBase ? formatPct(closures, overallBase) : '—';

  return {
    selectedFilters: await namedFilterChips(query, range, [
      sessionChip(sessionIds),
      ['assignedTo', 'Assigned staff', assignedIds, Staff, (d) => d.name],
      ['staffId', 'Complainant staff', staffIds, Staff, (d) => d.name],
      ['studentId', 'Student', studentIds, Student, (d) => `${fullName(d)} (${d.rollNumber})`],
    ], [['groupBy', 'Group by'], ['complainantType', 'Complainant'], ['category', 'Category'], ['priority', 'Priority']]),
    kpis: [
      { label: 'Received', value: formatNum(sum('received')), tone: 'info' },
      { label: 'Closed', value: formatNum(closures), tone: 'success' },
      { label: 'Open at end', value: formatNum(last.openAtEnd), tone: last.openAtEnd > 0 ? 'warning' : 'default' },
      { label: 'Resolution rate', value: overallRate, tone: 'default' },
    ],
    columns: [
      { key: 'period', label: groupBy === 'month' ? 'Month' : groupBy === 'week' ? 'Week' : 'Day', align: 'left' },
      { key: 'openAtStart', label: 'Open at start', align: 'right' },
      { key: 'received', label: 'Received', align: 'right' },
      { key: 'started', label: 'Moved to In Progress', align: 'right' },
      { key: 'resolved', label: 'Resolved', align: 'right' },
      { key: 'rejected', label: 'Rejected / Dismissed', align: 'right' },
      { key: 'pending', label: 'Pending at end', align: 'right' },
      { key: 'inProgress', label: 'In Progress at end', align: 'right' },
      { key: 'openAtEnd', label: 'Open at end', align: 'right' },
      { key: 'resolutionRate', label: 'Resolution rate', align: 'right' },
    ],
    rows,
    totalsRow: rows.length
      ? {
          period: 'Total', openAtStart: openAtRangeStart, received: sum('received'), started: sum('started'),
          resolved: sum('resolved'), rejected: sum('rejected'), pending: last.pending, inProgress: last.inProgress,
          openAtEnd: last.openAtEnd, resolutionRate: overallRate,
        }
      : null,
    charts: rows.length
      ? [{
          type: 'line',
          title: 'Complaint status over time',
          xKey: 'period',
          data: rows,
          series: [
            { dataKey: 'pending', label: 'Pending at end' },
            { dataKey: 'inProgress', label: 'In Progress at end' },
            { dataKey: 'received', label: 'Received' },
            { dataKey: 'resolved', label: 'Resolved' },
          ],
        }]
      : [],
    secondaryTables: [],
    insight: {
      severity: noHistory > 0 ? 'warning' : 'info',
      message: `${tracks.length} complaint(s) tracked from ${range.startStr} to ${range.endStr}, grouped by ${groupBy}. `
        + `Resolution rate = resolved + rejected/dismissed in the period ÷ (open at its start + received in it). Click a row to see the complaints behind it.`
        + (noHistory > 0 ? ` ${noHistory} complaint(s) changed status before step history was recorded and the date of that change is unknown, so they are not counted.` : ''),
    },
  };
}

async function updateComplaintSlaAction(payload = {}, ctx = {}) {
  assertWriteAccess(
    ctx,
    [['Complaints', '_root'], ['Front Office', 'complaint']],
    'Forbidden: Complaints or Front Office update permission required'
  );
  const id = payload.complaintId || payload.id;
  if (!id || !mongoose.Types.ObjectId.isValid(id)) {
    const err = new Error('Valid complaintId is required');
    err.statusCode = 400;
    throw err;
  }
  const complaint = await FrontOfficeComplaint.findById(id);
  if (!complaint) {
    const err = new Error('Complaint not found');
    err.statusCode = 404;
    throw err;
  }

  const next = {};
  if (payload.slaDueDate !== undefined && payload.slaDueDate !== '') {
    next.slaDueDate = payload.slaDueDate ? new Date(payload.slaDueDate) : null;
  }
  if (payload.escalated !== undefined && payload.escalated !== '') {
    next.escalated = parseBooleanFlag(payload.escalated, false);
  }
  if (payload.complainantNotified !== undefined && payload.complainantNotified !== '') {
    complaint.complainantNotified = parseBooleanFlag(payload.complainantNotified, false);
  }
  if (payload.priority) next.priority = payload.priority;
  if (payload.status) next.status = payload.status;
  // same lifecycle dates + step history as the complaint form (compared against the stored values first)
  const { set, history } = await require('../frontOffice.service')._trackChanges(
    complaint, next, { id: ctx.reqUser?.id, name: ctx.reqUser?.name || ctx.reqUser?.email || 'Staff' }
  );
  Object.assign(complaint, next, set);
  if (history.length) complaint.history = [...(complaint.history || []), ...history];
  // The note goes into the complaint's remarks history (the same list the complaint screens show)
  const remarkText = String(payload.remark || '').trim();
  if (remarkText) {
    const now = new Date();
    complaint.remarks = complaint.remarks || [];
    complaint.remarks.push({
      text: remarkText,
      remark: remarkText,
      authorName: ctx.reqUser?.name || ctx.reqUser?.email || 'Staff',
      authorId: mongoose.Types.ObjectId.isValid(ctx.reqUser?.id) ? ctx.reqUser.id : null,
      date: now,
      createdAt: now,
    });
  }

  await complaint.save();

  ActivityLog.create({
    userId: ctx.reqUser?.id || null,
    userName: ctx.reqUser?.name || ctx.reqUser?.email || 'Administrator',
    module: 'Complaints',
    subModule: 'SLA Tracker',
    action: 'UPDATE_COMPLAINT_SLA',
    actionType: 'UPDATE',
    description: `Updated complaint ${complaint.caseId || complaint._id} SLA/escalation${remarkText ? ' with a remark' : ''}`,
    endpoint: '/api/reports/complaints-resolution-tracker/action',
    status: 'SUCCESS',
  }).catch(() => {});

  return { success: true, message: `Updated complaint ${complaint.status || 'case'}.`, complaint };
}

// ---------------------------------------------------------------------------
// Page 40 — Hostel & Boarding Occupancy
// ---------------------------------------------------------------------------

async function buildBoardingHostelOccupancy(query = {}) {
  const [rooms, allocations, registrations, activeStudents] = await Promise.all([
    HostelRoom.find().sort({ hostelName: 1, roomNumber: 1 }).lean(),
    HostelAllocation.find({ status: 'active' }).lean(),
    HostelRegistration.find()
      .populate({
        path: 'studentId',
        select: 'fName lName rollNumber programId status passedOut',
        populate: { path: 'programId', select: 'name' },
      })
      .populate('roomId')
      .sort({ registrationDate: -1 })
      .lean(),
    Student.find(ACTIVE_STUDENT_FILTER).select('_id').lean(),
  ]);

  const activeStudentSet = new Set(activeStudents.map(s => String(s._id)));
  const activeAllocations = allocations.filter(a => !a.studentId || activeStudentSet.has(String(a.studentId)));

  const occByRoom = new Map();
  const allocByRegOrStudent = new Map();
  activeAllocations.forEach(a => {
    const rId = a.roomId ? String(a.roomId) : '';
    if (rId) occByRoom.set(rId, (occByRoom.get(rId) || 0) + 1);
    if (a.registrationId) allocByRegOrStudent.set(String(a.registrationId), a);
    if (a.studentId) allocByRegOrStudent.set(`stu_${String(a.studentId)}`, a);
  });

  // Fallback to registration room counts when HostelAllocation rows aren't created yet
  const activeRegOccByRoom = new Map();
  registrations.forEach(reg => {
    if (String(reg.status || '').toLowerCase() !== 'active') return;
    if (reg.studentId && !activeStudentSet.has(String(reg.studentId._id || reg.studentId))) return;
    const rId = reg.roomId ? String(reg.roomId._id || reg.roomId) : '';
    if (rId) activeRegOccByRoom.set(rId, (activeRegOccByRoom.get(rId) || 0) + 1);
  });

  let filteredRooms = rooms;
  if (query.hostelName && query.hostelName !== 'ALL' && query.hostelName !== 'all') {
    const target = String(query.hostelName).trim().toLowerCase();
    filteredRooms = filteredRooms.filter(r => String(r.hostelName || 'Main Hostel').toLowerCase() === target);
  }
  if (query.blockFloor && query.blockFloor !== 'ALL' && query.blockFloor !== 'all') {
    const target = String(query.blockFloor).trim().toLowerCase();
    filteredRooms = filteredRooms.filter(r => String(r.blockFloor || '').toLowerCase().includes(target));
  }

  let totalBeds = 0;
  let occupiedBeds = 0;
  const matchedRoomIds = new Set();

  const roomStatusValues = parseMulti(query.roomStatus).filter(v => !/^all$/i.test(v)).map(v => v.toLowerCase());
  const roomStats = filteredRooms.map(room => {
    const rId = String(room._id);
    const cap = Number(room.capacity || 0);
    const occ = occByRoom.has(rId)
      ? occByRoom.get(rId)
      : Math.max(Number(room.currentOccupancy || 0), activeRegOccByRoom.get(rId) || 0);
    const rStatus = occ >= cap && cap > 0 ? 'occupied' : 'vacant';
    return { room, rId, cap, occ: Math.min(cap || occ, occ), rStatus };
  }).filter(item => {
    if (roomStatusValues.length > 0) {
      return roomStatusValues.includes(item.rStatus);
    }
    return true;
  });

  roomStats.forEach(item => {
    matchedRoomIds.add(item.rId);
    totalBeds += item.cap;
    occupiedBeds += item.occ;
  });
  const vacantBeds = Math.max(0, totalBeds - occupiedBeds);

  const residentStatusValues = query.residentStatus
    ? parseMulti(query.residentStatus).map(v => v.toLowerCase())
    : ['active'];
  const includeAllResidentStatus = residentStatusValues.length === 0 || residentStatusValues.includes('all');
  const rows = registrations
    .filter(reg => {
      const regStatus = String(reg.status || 'active').toLowerCase();
      if (!includeAllResidentStatus && !residentStatusValues.includes(regStatus)) return false;
      // Only include active internal students when filtering active residents
      if (regStatus === 'active' && reg.studentId && !activeStudentSet.has(String(reg.studentId._id || reg.studentId))) {
        return false;
      }
      if (query.hostelName || query.blockFloor || roomStatusValues.length > 0) {
        const rId = reg.roomId ? String(reg.roomId._id || reg.roomId) : '';
        return matchedRoomIds.has(rId);
      }
      return true;
    })
    .map(reg => {
      const stu = reg.studentId && typeof reg.studentId === 'object' ? reg.studentId : null;
      const room = reg.roomId && typeof reg.roomId === 'object' ? reg.roomId : null;
      const alloc = allocByRegOrStudent.get(String(reg._id)) || (stu ? allocByRegOrStudent.get(`stu_${stu._id}`) : null);
      const roomLabel = room?.roomNumber || 'Unassigned';
      const bedLabel = alloc?.bedNumber ? ` / Bed ${alloc.bedNumber}` : '';

      return {
        _rowId: String(reg._id),
        residentId: stu?.rollNumber || `EXT-${String(reg._id).slice(-5).toUpperCase()}`,
        studentName: stu ? fullName(stu) : (reg.externalName || 'External Resident'),
        programName: stu?.programId?.name || reg.externalInstitute || 'External',
        roomBed: `${roomLabel}${bedLabel}`,
        checkIn: formatDate(alloc?.allocationDate || reg.registrationDate),
        status: String(reg.status || 'active').toUpperCase(),
      };
    });

  return {
    selectedFilters: buildSelectedFilters([
      ['hostelName', query.hostelName, 'Hostel'],
      ['blockFloor', query.blockFloor, 'Block / floor'],
      ['roomStatus', query.roomStatus, 'Room status'],
      ['residentStatus', residentStatusValues.join(', ') || 'active', 'Resident status'],
    ]),
    kpis: [
      { label: 'Total beds', value: formatNum(totalBeds), tone: 'info' },
      { label: 'Occupied', value: formatNum(occupiedBeds), tone: 'success' },
      { label: 'Vacant', value: formatNum(vacantBeds), tone: vacantBeds > 0 ? 'warning' : 'default' },
      { label: 'Occupancy %', value: formatPct(occupiedBeds, totalBeds), tone: 'info' },
    ],
    columns: [
      { key: 'residentId', label: 'Resident ID', align: 'left' },
      { key: 'studentName', label: 'Student', align: 'left' },
      { key: 'programName', label: 'Program', align: 'left' },
      { key: 'roomBed', label: 'Room / bed', align: 'left' },
      { key: 'checkIn', label: 'Check-in', align: 'left' },
      { key: 'status', label: 'Status', align: 'center' },
    ],
    rows,
    totalsRow: rows.length
      ? {
          residentId: 'Total',
          studentName: `${rows.length} resident(s)`,
          programName: `${roomStats.length} room(s)`,
          roomBed: `${occupiedBeds} / ${totalBeds} beds occupied`,
          checkIn: '—',
          status: formatPct(occupiedBeds, totalBeds),
        }
      : null,
    charts: occupiedBeds + vacantBeds > 0
      ? [{
          id: 'hostel-occupancy-pie',
          title: 'Bed Occupancy Distribution',
          type: 'pie',
          nameKey: 'name',
          dataKey: 'value',
          series: [{ dataKey: 'value', label: 'Beds' }],
          data: [
            { name: 'Occupied', value: occupiedBeds },
            { name: 'Vacant', value: vacantBeds },
          ].filter(d => d.value > 0),
        }]
      : [{
          id: 'hostel-occupancy-pie',
          title: 'Bed Occupancy Distribution',
          type: 'pie',
          nameKey: 'name',
          dataKey: 'value',
          series: [{ dataKey: 'value', label: 'Beds' }],
          data: [],
        }],
    secondaryTables: [],
    insight: {
      severity: vacantBeds === 0 && totalBeds > 0 ? 'warning' : 'info',
      message: `${occupiedBeds} of ${totalBeds} bed(s) occupied (${formatPct(occupiedBeds, totalBeds)}) across ${roomStats.length} room(s); ${rows.length} resident record(s) listed.`,
    },
  };
}

// ---------------------------------------------------------------------------
// Page 41 — Inventory Stock-on-Hand & Reorder Alerts
// ---------------------------------------------------------------------------

async function buildInventoryStockOnHand(query = {}) {
  const asOfDateStr = query.asOfDate && /^\d{4}-\d{2}-\d{2}/.test(String(query.asOfDate))
    ? String(query.asOfDate).slice(0, 10)
    : toLocalDateStr(new Date());

  const itemFilter = {};
  if (query.storeName && query.storeName !== 'ALL' && query.storeName !== 'all') {
    itemFilter.storeName = new RegExp(`^${escapeRegex(query.storeName)}$`, 'i');
  }
  if (query.category && query.category !== 'ALL' && query.category !== 'all') {
    itemFilter.category = new RegExp(`^${escapeRegex(query.category)}$`, 'i');
  }

  const items = await InventoryItem.find(itemFilter).sort({ itemName: 1 }).lean();
  const itemIds = items.map(i => i._id);
  const movements = itemIds.length
    ? await StockMovement.find({ itemId: { $in: itemIds } }).lean()
    : [];

  const movByItem = new Map();
  movements.forEach(m => {
    const key = String(m.itemId);
    if (!movByItem.has(key)) movByItem.set(key, []);
    movByItem.get(key).push(m);
  });

  let totalStockValue = 0;
  let lowCount = 0;
  let outCount = 0;

  let rows = items.map(item => {
    const itemMovs = movByItem.get(String(item._id)) || [];
    const allNonOpening = itemMovs.filter(m => m.type !== 'OPENING');
    const movsUpToDate = itemMovs.filter(m => String(m.date || '').slice(0, 10) <= asOfDateStr);
    const nonOpeningUpToDate = movsUpToDate.filter(m => m.type !== 'OPENING');

    let onHand;
    if (allNonOpening.length === 0) {
      // Legacy inventory items without movements show item.quantity directly
      onHand = Number(item.quantity ?? item.openingStock ?? 0);
    } else {
      const openingMov = movsUpToDate.find(m => m.type === 'OPENING');
      const base = item.openingStock !== null && item.openingStock !== undefined
        ? Number(item.openingStock)
        : (openingMov ? Number(openingMov.quantity || 0) : Number(item.quantity || 0));
      const additions = nonOpeningUpToDate
        .filter(m => m.type === 'RECEIPT' || m.type === 'ADJUSTMENT')
        .reduce((s, m) => s + Number(m.quantity || 0), 0);
      const issues = nonOpeningUpToDate
        .filter(m => m.type === 'ISSUE')
        .reduce((s, m) => s + Number(m.quantity || 0), 0);
      onHand = base + additions - issues;
    }

    const reorderLevel = Number(item.reorderLevel ?? 5);
    const status = onHand <= 0 ? 'OUT' : (onHand <= reorderLevel ? 'LOW' : 'OK');
    const unitPrice = Number(item.unitPrice || 0) ||
      (Number(item.quantity || 0) > 0 && Number(item.totalValue || 0) > 0
        ? Number(item.totalValue) / Number(item.quantity)
        : 0);
    const value = Math.max(0, onHand) * unitPrice;

    return {
      _rowId: String(item._id),
      sku: item.sku || `SKU-${String(item._id).slice(-5).toUpperCase()}`,
      itemName: item.itemName,
      category: item.category || 'General',
      onHand,
      reorderLevel,
      unit: item.unit || 'Unit',
      status,
      storeName: item.storeName || 'Main store',
      stockValue: value,
      actionContext: {
        itemId: String(item._id),
        storeName: item.storeName || 'Main store',
        type: 'RECEIPT',
        quantity: 1,
      },
    };
  });

  const stockStatusValues = parseMulti(query.stockStatus)
    .filter(v => !/^all$/i.test(v))
    .map(v => v.trim().toUpperCase());
  if (stockStatusValues.length > 0) {
    rows = rows.filter(r => stockStatusValues.includes(r.status));
  }

  rows.forEach(r => {
    totalStockValue += r.stockValue;
    if (r.status === 'OUT') outCount += 1;
    else if (r.status === 'LOW') lowCount += 1;
  });

  const totalsRow = rows.length
    ? {
        sku: 'Total',
        itemName: `${rows.length} SKU(s)`,
        category: formatRs(totalStockValue),
        onHand: rows.reduce((s, r) => s + r.onHand, 0),
        reorderLevel: '—',
        unit: 'All',
        status: `${lowCount} Low / ${outCount} Out`,
      }
    : null;

  return {
    selectedFilters: buildSelectedFilters([
      ['asOfDate', asOfDateStr, 'As of'],
      ['storeName', query.storeName, 'Store'],
      ['category', query.category, 'Category'],
      ['stockStatus', query.stockStatus, 'Stock status'],
    ]),
    kpis: [
      { label: 'Active SKUs', value: formatNum(rows.length), tone: 'info' },
      { label: 'Stock value', value: formatRs(totalStockValue), tone: 'success' },
      { label: 'Below reorder level', value: formatNum(lowCount), tone: lowCount > 0 ? 'warning' : 'default' },
      { label: 'Out of stock', value: formatNum(outCount), tone: outCount > 0 ? 'danger' : 'default' },
    ],
    columns: [
      { key: 'sku', label: 'SKU', align: 'left' },
      { key: 'itemName', label: 'Item', align: 'left' },
      { key: 'category', label: 'Category', align: 'left' },
      { key: 'onHand', label: 'On hand', align: 'right' },
      { key: 'reorderLevel', label: 'Reorder level', align: 'right' },
      { key: 'unit', label: 'Unit', align: 'center' },
      { key: 'status', label: 'Status', align: 'center' },
    ],
    rows,
    totalsRow,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: outCount > 0 || lowCount > 0 ? 'warning' : 'info',
      message: `As of ${asOfDateStr}: ${rows.length} SKU(s) valued at ${formatRs(totalStockValue)}; ${lowCount} below reorder level and ${outCount} out of stock.`,
    },
  };
}

async function recordStockMovementAction(payload = {}, ctx = {}) {
  assertWriteAccess(
    ctx,
    [['Inventory', 'inventory'], ['Inventory', '_root']],
    'Forbidden: Inventory create/update permission required'
  );
  const { itemId, type, quantity, referenceType, referenceNo, storeName, remarks, date } = payload;
  const moveType = String(type || '').toUpperCase();
  const qty = Number(quantity);

  if (!itemId || !mongoose.Types.ObjectId.isValid(itemId)) {
    const err = new Error('Valid itemId is required');
    err.statusCode = 400;
    throw err;
  }
  if (!['OPENING', 'RECEIPT', 'ISSUE', 'ADJUSTMENT'].includes(moveType)) {
    const err = new Error('Invalid movement type');
    err.statusCode = 400;
    throw err;
  }
  if (!Number.isFinite(qty) || qty === 0) {
    const err = new Error('Non-zero numeric quantity is required');
    err.statusCode = 400;
    throw err;
  }

  const item = await InventoryItem.findById(itemId);
  if (!item) {
    const err = new Error('Inventory item not found');
    err.statusCode = 404;
    throw err;
  }

  if (moveType !== 'OPENING' && (item.openingStock === null || item.openingStock === undefined)) {
    item.openingStock = Number(item.quantity || 0);
  }

  const movement = await StockMovement.create({
    itemId: item._id,
    type: moveType,
    quantity: qty,
    referenceType: String(referenceType || ''),
    referenceNo: String(referenceNo || ''),
    storeName: storeName || item.storeName || 'Main store',
    remarks: String(remarks || ''),
    performedBy: ctx.reqUser?.id || null,
    performedByName: ctx.reqUser?.name || ctx.reqUser?.email || 'Administrator',
    date: date ? String(date).slice(0, 10) : toLocalDateStr(new Date()),
  });

  if (moveType === 'OPENING') {
    item.openingStock = qty;
    item.quantity = qty;
  } else if (moveType === 'ISSUE') {
    item.quantity = Number(item.quantity || 0) - qty;
  } else {
    item.quantity = Number(item.quantity || 0) + qty;
  }
  item.totalValue = Math.max(0, Number(item.quantity || 0)) * Number(item.unitPrice || 0);
  await item.save();

  ActivityLog.create({
    userId: ctx.reqUser?.id || null,
    userName: ctx.reqUser?.name || 'Administrator',
    module: 'Inventory',
    subModule: 'Stock Movements',
    action: `STOCK_${moveType}`,
    actionType: 'CREATE',
    description: `${moveType} ${qty} of "${item.itemName}"`,
    endpoint: '/api/reports/inventory-stock-on-hand/action',
    status: 'SUCCESS',
  }).catch(() => {});

  return { success: true, message: `Updated stock for "${item.itemName}" (${moveType} ${qty}).`, movement, item };
}

// ---------------------------------------------------------------------------
// Page 42 — Purchase Orders & GRN Tracker
// ---------------------------------------------------------------------------

async function buildInventoryPurchaseGrn(query = {}) {
  const { startStr, endStr } = safeDateRange(query.dateFrom, query.dateTo, 180);

  const poFilter = {};
  if (query.dateFrom || query.dateTo) {
    poFilter.poDate = { $gte: startStr, $lte: endStr };
  }
  if (query.supplierName && String(query.supplierName).trim()) {
    poFilter.supplierName = new RegExp(escapeRegex(String(query.supplierName).trim()), 'i');
  }
  applyMultiStringFilter(poFilter, 'approvalStatus', query.approvalStatus, { uppercase: true });
  applyMultiStringFilter(poFilter, 'grnStatus', query.grnStatus, { uppercase: true });

  const pos = await PurchaseOrder.find(poFilter).sort({ poDate: -1, createdAt: -1 }).lean();

  let rows = [];
  let usingLegacyFallback = false;

  if (pos.length > 0) {
    rows = pos.map(po => {
      const val = Number(po.totalValue || 0) ||
        (Array.isArray(po.items) ? po.items.reduce((s, it) => s + Number(it.totalPrice || (it.quantity * it.unitPrice) || 0), 0) : 0);
      const grn = String(po.grnStatus || 'PENDING').toUpperCase();
      return {
        _rowId: String(po._id),
        poNumber: po.poNumber,
        poDate: formatDate(po.poDate),
        supplierName: po.supplierName || '—',
        itemCategory: po.itemCategory || po.items?.[0]?.category || 'General',
        totalValue: formatRs(val),
        received: grn === 'RECEIVED' && po.grnDate ? `RECEIVED (${po.grnDate})` : grn,
        status: `${po.approvalStatus || 'PENDING'} / ${po.status || 'OPEN'}`,
        rawValue: val,
        _grnStatus: grn,
        _approvalStatus: String(po.approvalStatus || 'PENDING').toUpperCase(),
        actionContext: {
          poId: String(po._id),
          approvalStatus: String(po.approvalStatus || 'PENDING').toUpperCase(),
          grnStatus: grn,
        },
      };
    });
  } else {
    const anyPoCount = await PurchaseOrder.countDocuments();
    if (anyPoCount === 0) {
      // Surface legacy InventoryExpense records cleanly when no POs exist yet
      usingLegacyFallback = true;
      const expFilter = {};
      if (query.dateFrom || query.dateTo) expFilter.date = { $gte: startStr, $lte: endStr };
      if (query.supplierName && String(query.supplierName).trim()) {
        expFilter.vendor = new RegExp(escapeRegex(String(query.supplierName).trim()), 'i');
      }
      const legacyExpenses = await InventoryExpense.find(expFilter)
        .populate('inventoryItemId', 'itemName category supplier')
        .sort({ date: -1 })
        .lean();

      rows = legacyExpenses.map(exp => ({
        _rowId: String(exp._id),
        poNumber: `EXP-${String(exp._id).slice(-6).toUpperCase()}`,
        poDate: formatDate(exp.date),
        supplierName: exp.vendor || exp.inventoryItemId?.supplier || 'Vendor',
        itemCategory: exp.inventoryItemId?.category || exp.expenseType || 'Inventory',
        totalValue: formatRs(exp.amount || 0),
        received: 'RECEIVED',
        status: 'LEGACY_EXPENSE',
        rawValue: Number(exp.amount || 0),
        _grnStatus: 'RECEIVED',
        _approvalStatus: 'APPROVED',
        disabledActions: ['update-po-grn'],
      }));
    }
  }

  const totalPoValue = rows.reduce((s, r) => s + r.rawValue, 0);
  const receivedCount = rows.filter(r => r._grnStatus === 'RECEIVED').length;
  const pendingReceiptCount = rows.filter(r => r._grnStatus !== 'RECEIVED' && r._approvalStatus !== 'REJECTED').length;

  return {
    selectedFilters: buildSelectedFilters([
      ['dateFrom', query.dateFrom, 'From'],
      ['dateTo', query.dateTo, 'To'],
      ['supplierName', query.supplierName, 'Supplier'],
      ['approvalStatus', query.approvalStatus, 'Approval status'],
      ['grnStatus', query.grnStatus, 'GRN status'],
    ]),
    kpis: [
      { label: 'Purchase orders', value: formatNum(rows.length), tone: 'info' },
      { label: 'PO value', value: formatRs(totalPoValue), tone: 'success' },
      { label: 'Received', value: formatNum(receivedCount), tone: 'success' },
      { label: 'Pending receipt', value: formatNum(pendingReceiptCount), tone: pendingReceiptCount > 0 ? 'warning' : 'default' },
    ],
    columns: [
      { key: 'poNumber', label: 'PO no.', align: 'left' },
      { key: 'poDate', label: 'Date', align: 'left' },
      { key: 'supplierName', label: 'Supplier', align: 'left' },
      { key: 'itemCategory', label: 'Item category', align: 'left' },
      { key: 'totalValue', label: 'PO value', align: 'right' },
      { key: 'received', label: 'Received', align: 'center' },
      { key: 'status', label: 'Status', align: 'center' },
    ],
    rows,
    totalsRow: rows.length
      ? {
          poNumber: 'Total',
          poDate: `${rows.length} order(s)`,
          supplierName: '—',
          itemCategory: '—',
          totalValue: formatRs(totalPoValue),
          received: `${receivedCount} Received`,
          status: `${pendingReceiptCount} Pending`,
        }
      : null,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: usingLegacyFallback ? 'info' : (pendingReceiptCount > 0 ? 'warning' : 'info'),
      message: usingLegacyFallback
        ? `No Purchase Orders recorded yet; surfacing ${rows.length} legacy InventoryExpense purchase record(s) totaling ${formatRs(totalPoValue)}.`
        : `${rows.length} purchase order(s) totaling ${formatRs(totalPoValue)}; ${receivedCount} received and ${pendingReceiptCount} awaiting GRN.`,
    },
  };
}

async function createPurchaseOrderAction(payload = {}, ctx = {}) {
  assertWriteAccess(
    ctx,
    [['Inventory', 'expenses'], ['Inventory', 'inventory'], ['Inventory', '_root']],
    'Forbidden: Inventory procurement permission required'
  );
  const supplierName = String(payload.supplierName || '').trim();
  if (!supplierName) {
    const err = new Error('supplierName is required');
    err.statusCode = 400;
    throw err;
  }
  const rawItems = Array.isArray(payload.items) && payload.items.length > 0
    ? payload.items
    : (payload.itemName || payload.itemCategory
        ? [{
            itemName: payload.itemName || payload.itemCategory || 'Purchase Item',
            category: payload.itemCategory || '',
            quantity: Number(payload.quantity || 1),
            unitPrice: Number(payload.unitPrice || 0),
          }]
        : []);
  if (rawItems.length === 0) {
    const err = new Error('Please enter an item name or category');
    err.statusCode = 400;
    throw err;
  }
  const items = rawItems.map(it => {
    const q = Number(it.quantity || 1);
    const up = Number(it.unitPrice || 0);
    return {
      itemName: String(it.itemName || 'Item').trim(),
      category: String(it.category || payload.itemCategory || ''),
      quantity: q,
      unitPrice: up,
      totalPrice: Number(it.totalPrice ?? q * up),
    };
  });
  const computedTotal = items.reduce((s, it) => s + it.totalPrice, 0);
  const poNumber = String(payload.poNumber || `PO-${Date.now().toString().slice(-6)}`).trim();

  const po = await PurchaseOrder.create({
    poNumber,
    poDate: payload.poDate ? String(payload.poDate).slice(0, 10) : toLocalDateStr(new Date()),
    supplierName,
    itemCategory: String(payload.itemCategory || items[0]?.category || ''),
    items,
    totalValue: Number(payload.totalValue ?? computedTotal),
    approvalStatus: payload.approvalStatus || 'PENDING',
    grnStatus: 'PENDING',
    status: 'OPEN',
    invoiceNo: String(payload.invoiceNo || ''),
    createdBy: ctx.reqUser?.id || null,
    createdByName: ctx.reqUser?.name || ctx.reqUser?.email || 'Administrator',
  });

  ActivityLog.create({
    userId: ctx.reqUser?.id || null,
    userName: ctx.reqUser?.name || 'Administrator',
    module: 'Inventory',
    subModule: 'Purchase Orders',
    action: 'CREATE_PURCHASE_ORDER',
    actionType: 'CREATE',
    description: `Created PO ${po.poNumber} for ${po.supplierName}`,
    endpoint: '/api/reports/inventory-purchase-grn/action',
    status: 'SUCCESS',
  }).catch(() => {});

  return { success: true, message: `Created purchase order ${po.poNumber}.`, purchaseOrder: po };
}

async function updatePoGrnAction(payload = {}, ctx = {}) {
  assertWriteAccess(
    ctx,
    [['Inventory', 'expenses'], ['Inventory', 'inventory'], ['Inventory', '_root']],
    'Forbidden: Inventory GRN update permission required'
  );
  const id = payload.poId || payload.purchaseOrderId || payload.id;
  if (!id || !mongoose.Types.ObjectId.isValid(id)) {
    const err = new Error('Valid poId is required');
    err.statusCode = 400;
    throw err;
  }
  const po = await PurchaseOrder.findById(id);
  if (!po) {
    const err = new Error('Purchase order not found');
    err.statusCode = 404;
    throw err;
  }

  const wasReceived = String(po.grnStatus || '').toUpperCase() === 'RECEIVED';
  if (payload.approvalStatus) po.approvalStatus = String(payload.approvalStatus).toUpperCase();
  if (payload.grnStatus) po.grnStatus = String(payload.grnStatus).toUpperCase();
  if (payload.grnDate !== undefined) po.grnDate = String(payload.grnDate || '').slice(0, 10);
  if (payload.grnRemarks !== undefined) po.grnRemarks = String(payload.grnRemarks);
  if (payload.status) po.status = String(payload.status).toUpperCase();

  const movementsCreated = [];
  const isNowReceived = po.grnStatus === 'RECEIVED';
  if (isNowReceived && !wasReceived) {
    const grnDate = po.grnDate || toLocalDateStr(new Date());
    po.grnDate = grnDate;
    if (po.status === 'OPEN') po.status = 'CLOSED';

    const poItems = Array.isArray(po.items) && po.items.length > 0
      ? po.items
      : (payload.itemId ? [{ itemName: '', quantity: Number(payload.quantity || 1), unitPrice: 0, category: po.itemCategory }] : []);

    for (const line of poItems) {
      const qty = Number(line.quantity ?? line.orderedQty ?? 0);
      if (qty <= 0) continue;

      let invItem = null;
      const lineItemId = line.itemId || (poItems.length === 1 ? payload.itemId : null);
      if (lineItemId && mongoose.Types.ObjectId.isValid(lineItemId)) {
        invItem = await InventoryItem.findById(lineItemId);
      }
      if (!invItem && line.itemName) {
        invItem = await InventoryItem.findOne({
          itemName: new RegExp(`^${escapeRegex(line.itemName)}$`, 'i'),
        });
      }
      if (!invItem && line.itemName) {
        invItem = await InventoryItem.create({
          itemName: line.itemName,
          category: line.category || po.itemCategory || 'General',
          quantity: 0,
          openingStock: 0,
          unitPrice: Number(line.unitPrice || 0),
          totalValue: 0,
          supplier: po.supplierName || 'Vendor',
          location: payload.storeName || 'Main store',
          storeName: payload.storeName || 'Main store',
        });
      }
      if (!invItem) continue;

      if (invItem.openingStock === null || invItem.openingStock === undefined) {
        invItem.openingStock = Number(invItem.quantity || 0);
      }
      const mov = await StockMovement.create({
        itemId: invItem._id,
        type: 'RECEIPT',
        quantity: qty,
        referenceType: 'PURCHASE_ORDER',
        referenceNo: po.poNumber,
        storeName: payload.storeName || invItem.storeName || 'Main store',
        remarks: po.grnRemarks || `GRN received for ${po.poNumber}`,
        performedBy: ctx.reqUser?.id || null,
        performedByName: ctx.reqUser?.name || 'Administrator',
        date: grnDate,
      });
      movementsCreated.push(mov);

      invItem.quantity = Number(invItem.quantity || 0) + qty;
      if (line.unitPrice && !invItem.unitPrice) invItem.unitPrice = Number(line.unitPrice);
      invItem.totalValue = invItem.quantity * Number(invItem.unitPrice || 0);
      await invItem.save();
    }
  }

  await po.save();

  ActivityLog.create({
    userId: ctx.reqUser?.id || null,
    userName: ctx.reqUser?.name || 'Administrator',
    module: 'Inventory',
    subModule: 'GRN',
    action: 'UPDATE_PO_GRN',
    actionType: 'UPDATE',
    description: `Updated PO ${po.poNumber} GRN status to ${po.grnStatus}`,
    endpoint: '/api/reports/inventory-purchase-grn/action',
    status: 'SUCCESS',
  }).catch(() => {});

  return { success: true, purchaseOrder: po, movementsCreated };
}

// ---------------------------------------------------------------------------
// Page 43 — Executive Monthly Institutional Overview
// ---------------------------------------------------------------------------

async function buildExecutiveMonthlyOverview(query = {}) {
  const {
    month, startStr, endStr, start, end,
    prevMonth, prevStartStr, prevEndStr, prevStart, prevEnd,
  } = monthBounds(query.month);

  const studentFilter = applyStudentSessionProgramFilter({}, query.sessionId, query.programId);
  const activeStudents = await Student.find(studentFilter).select('_id admissionDate programId').lean();
  const activeStudentIds = activeStudents.map(s => s._id);

  const curAdmissions = activeStudents.filter(s => s.admissionDate && new Date(s.admissionDate) >= start && new Date(s.admissionDate) <= end).length;
  const prevAdmissions = activeStudents.filter(s => s.admissionDate && new Date(s.admissionDate) >= prevStart && new Date(s.admissionDate) <= prevEnd).length;

  const receiptScope = activeStudentIds.length ? { studentId: { $in: activeStudentIds } } : { _id: null };
  const examFilter = {};
  if (query.sessionId && query.sessionId !== 'all' && query.sessionId !== '*' && mongoose.Types.ObjectId.isValid(query.sessionId)) {
    examFilter.sessionId = new mongoose.Types.ObjectId(query.sessionId);
  }
  applyMultiIdFilter(examFilter, 'programId', query.programId);

  const [
    curReceipts,
    prevReceipts,
    unpaidChallans,
    curAttendance,
    prevAttendance,
    matchingExams,
    openComplaints,
    prevComplaints,
  ] = await Promise.all([
    FeePaymentReceipt.find({ ...receiptScope, status: { $ne: 'VOID' }, paidDate: { $gte: start, $lte: end } }).lean(),
    FeePaymentReceipt.find({ ...receiptScope, status: { $ne: 'VOID' }, paidDate: { $gte: prevStart, $lte: prevEnd } }).lean(),
    activeStudentIds.length
      ? FeeChallan.find({
          studentId: { $in: activeStudentIds },
          status: { $nin: ['PAID', 'SETTLED', 'VOID', 'SUPERSEDED'] },
        }).select('netPayable totalAmount amount paidAmount status dueDate').lean()
      : [],
    activeStudentIds.length
      ? Attendance.find({
          studentId: { $in: activeStudentIds },
          role: { $in: ['STUDENT', 'student'] },
          date: { $regex: `^${escapeRegex(month)}` },
        }).select('status').lean()
      : [],
    activeStudentIds.length
      ? Attendance.find({
          studentId: { $in: activeStudentIds },
          role: { $in: ['STUDENT', 'student'] },
          date: { $regex: `^${escapeRegex(prevMonth)}` },
        }).select('status').lean()
      : [],
    Exam.find(examFilter).select('_id startDate passPercentage').sort({ startDate: -1 }).lean(),
    FrontOfficeComplaint.find({
      status: { $nin: ['Resolved', 'Dismissed', 'Rejected', 'resolved', 'rejected'] },
    }).select('slaDueDate createdAt priority').lean(),
    FrontOfficeComplaint.countDocuments({
      createdAt: { $gte: prevStart, $lte: prevEnd },
      status: { $nin: ['Resolved', 'Dismissed', 'Rejected', 'resolved', 'rejected'] },
    }),
  ]);

  const curFees = curReceipts.reduce((s, r) => s + Number(r.amountPaid || 0), 0);
  const prevFees = prevReceipts.reduce((s, r) => s + Number(r.amountPaid || 0), 0);

  let totalOutstanding = 0;
  let overdueReceivableCount = 0;
  const now = new Date();
  unpaidChallans.forEach(c => {
    const total = Number(c.netPayable ?? c.totalAmount ?? c.amount ?? 0);
    const bal = Math.max(0, total - Number(c.paidAmount || 0));
    totalOutstanding += bal;
    if (bal > 0 && (c.status === 'OVERDUE' || (c.dueDate && new Date(c.dueDate) < now))) {
      overdueReceivableCount += 1;
    }
  });

  const calcAttPct = (list) => {
    let pres = 0;
    let tot = 0;
    list.forEach(a => {
      const kind = classify(a.status);
      if (!COUNTED.has(kind)) return;
      tot += 1;
      if (kind === 'present') pres += 1;
    });
    return { pct: pctValue(pres, tot), total: tot };
  };
  const curAtt = calcAttPct(curAttendance);
  const prevAtt = calcAttPct(prevAttendance);

  const examMap = new Map(matchingExams.map(e => [String(e._id), e]));
  const examIds = matchingExams.map(e => e._id);
  const examResults = activeStudentIds.length && examIds.length
    ? await ExamResult.find({ studentId: { $in: activeStudentIds }, examId: { $in: examIds } }).lean()
    : [];

  let curPass = 0;
  let curExamTotal = 0;
  let prevPass = 0;
  let prevExamTotal = 0;
  examResults.forEach(r => {
    const ex = examMap.get(String(r.examId));
    const passThreshold = Number(ex?.passPercentage ?? 50);
    const passed = Number(r.percentage || 0) >= passThreshold;
    const exDate = String(ex?.startDate || toLocalDateStr(r.createdAt || '')).slice(0, 7);
    curExamTotal += 1;
    if (passed) curPass += 1;
    if (exDate === prevMonth) {
      prevExamTotal += 1;
      if (passed) prevPass += 1;
    }
  });
  const examPassRate = pctValue(curPass, curExamTotal);
  const prevExamPassRate = pctValue(prevPass, prevExamTotal);

  const overdueComplaints = openComplaints.filter(c =>
    (c.slaDueDate && new Date(c.slaDueDate) < now) || daysBetween(c.createdAt, now) > 7
  ).length;

  const baseDrill = {
    ...(query.sessionId ? { sessionId: query.sessionId } : {}),
    ...(query.programId ? { programId: query.programId } : {}),
  };

  let rows = [
    {
      area: 'Admissions',
      currentValue: `${curAdmissions} new (${activeStudents.length} active)`,
      comparison: `${prevAdmissions} in ${prevMonth}`,
      attention: curAdmissions < prevAdmissions ? 'Monitor intake pace' : 'On track',
      _needsAttention: curAdmissions < prevAdmissions,
      drilldownKey: 'admission-funnel',
      drilldownFilters: { ...baseDrill, dateFrom: startStr, dateTo: endStr },
    },
    {
      area: 'Fees collected',
      currentValue: formatRs(curFees),
      comparison: `${formatRs(prevFees)} in ${prevMonth}`,
      attention: curFees < prevFees ? 'Below prior month' : 'Healthy collection',
      _needsAttention: curFees < prevFees,
      drilldownKey: 'fee-collection-summary',
      drilldownFilters: { ...baseDrill, month },
    },
    {
      area: 'Outstanding receivables',
      currentValue: formatRs(totalOutstanding),
      comparison: `${overdueReceivableCount} overdue challan(s)`,
      attention: overdueReceivableCount > 0 ? 'Action required' : 'Clear',
      _needsAttention: overdueReceivableCount > 0 || totalOutstanding > 0,
      drilldownKey: 'fee-defaulters-aging',
      drilldownFilters: { ...baseDrill },
    },
    {
      area: 'Attendance %',
      currentValue: `${curAtt.pct.toFixed(1)}%`,
      comparison: `${prevAtt.pct.toFixed(1)}% in ${prevMonth}`,
      attention: curAtt.total > 0 && curAtt.pct < 75 ? 'Below 75% threshold' : 'Normal',
      _needsAttention: curAtt.total > 0 && curAtt.pct < 75,
      drilldownKey: 'attendance-monthly-summary',
      drilldownFilters: { ...baseDrill, month },
    },
    {
      area: 'Examination pass %',
      currentValue: `${examPassRate.toFixed(1)}%`,
      comparison: prevExamTotal > 0 ? `${prevExamPassRate.toFixed(1)}% in ${prevMonth}` : `${curPass}/${curExamTotal} passed`,
      attention: curExamTotal > 0 && examPassRate < 60 ? 'Academic review needed' : 'Satisfactory',
      _needsAttention: curExamTotal > 0 && examPassRate < 60,
      drilldownKey: 'exam-institutional-analysis',
      drilldownFilters: { ...baseDrill },
    },
    {
      area: 'Open complaints',
      currentValue: formatNum(openComplaints.length),
      comparison: `${prevComplaints} opened in ${prevMonth}`,
      attention: overdueComplaints > 0 ? `${overdueComplaints} SLA overdue` : (openComplaints.length > 0 ? 'In progress' : 'Clear'),
      _needsAttention: openComplaints.length > 0 || overdueComplaints > 0,
      drilldownKey: 'complaints-resolution-tracker',
      drilldownFilters: { status: 'Pending' },
    },
  ];

  if (String(query.dataStatus || '').toUpperCase() === 'ATTENTION_ONLY') {
    rows = rows.filter(r => r._needsAttention);
  }

  return {
    selectedFilters: buildSelectedFilters([
      ['month', month, 'Month'],
      ['sessionId', query.sessionId, 'Session'],
      ['programId', query.programId, 'Program'],
      ['dataStatus', query.dataStatus, 'View mode'],
    ]),
    kpis: [
      { label: 'Active students', value: formatNum(activeStudents.length), tone: 'info' },
      { label: 'Admissions this session', value: formatNum(activeStudents.length), tone: 'default' },
      { label: 'Fee collections', value: formatRs(curFees), tone: 'success' },
      { label: 'Exam pass rate', value: `${examPassRate.toFixed(1)}%`, tone: examPassRate >= 70 ? 'success' : 'warning' },
    ],
    columns: [
      { key: 'area', label: 'Area', align: 'left' },
      { key: 'currentValue', label: 'Current month / session', align: 'right' },
      { key: 'comparison', label: 'Comparison', align: 'right' },
      { key: 'attention', label: 'Status / attention', align: 'left' },
    ],
    rows,
    totalsRow: null,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: overdueReceivableCount > 0 || overdueComplaints > 0 ? 'warning' : 'info',
      message: `Executive scorecard for ${month} vs ${prevMonth}: ${activeStudents.length} active student(s), ${formatRs(curFees)} collected, ${formatRs(totalOutstanding)} receivable, ${openComplaints.length} open complaint(s).`,
    },
  };
}

// ---------------------------------------------------------------------------
// Page 44 — Student Early-Warning & Risk Watchlist (Zero Duplicates)
// ---------------------------------------------------------------------------

async function buildStudentRiskWatchlist(query = {}) {
  const attThreshold = Number(query.attendanceBelow ?? 75);
  const feeThreshold = Number(query.feeBalanceAbove ?? 10000);
  const examThreshold = Number(query.examPctBelow ?? 50);

  const studentFilter = applyStudentSessionProgramFilter({}, query.sessionId, query.programId);
  const students = await Student.find(studentFilter)
    .populate('programId', 'name')
    .select('fName lName rollNumber programId')
    .lean();

  const studentIds = students.map(s => s._id);

  // Aggregate attendance %, unpaid fee balance, and latest exam % per unique studentId in parallel Maps FIRST
  const [attRecords, unpaidChallans, examResults] = studentIds.length
    ? await Promise.all([
        Attendance.find({
          studentId: { $in: studentIds },
          role: { $in: ['STUDENT', 'student'] },
        }).select('studentId status').lean(),
        FeeChallan.find({
          studentId: { $in: studentIds },
          status: { $nin: ['PAID', 'SETTLED', 'VOID', 'SUPERSEDED'] },
        }).select('studentId netPayable totalAmount amount paidAmount').lean(),
        ExamResult.find({ studentId: { $in: studentIds } })
          .populate('examId', 'startDate examName')
          .sort({ createdAt: -1 })
          .lean(),
      ])
    : [[], [], []];

  const attMap = new Map();
  attRecords.forEach(a => {
    const sid = String(a.studentId);
    const kind = classify(a.status);
    if (!COUNTED.has(kind)) return;
    if (!attMap.has(sid)) attMap.set(sid, { present: 0, total: 0 });
    const entry = attMap.get(sid);
    entry.total += 1;
    if (kind === 'present') entry.present += 1;
  });

  const feeMap = new Map();
  unpaidChallans.forEach(c => {
    const sid = String(c.studentId);
    const total = Number(c.netPayable ?? c.totalAmount ?? c.amount ?? 0);
    const bal = Math.max(0, total - Number(c.paidAmount || 0));
    feeMap.set(sid, (feeMap.get(sid) || 0) + bal);
  });

  const latestExamMap = new Map();
  examResults.forEach(r => {
    const sid = String(r.studentId);
    const rDate = String(r.examId?.startDate || toLocalDateStr(r.createdAt || ''));
    const pct = (r.percentage !== undefined && r.percentage !== null)
      ? Number(r.percentage)
      : (Number(r.totalMarks) > 0 ? pctValue(r.obtainedMarks || 0, r.totalMarks) : 0);
    const existing = latestExamMap.get(sid);
    if (!existing || rDate > existing._date) {
      latestExamMap.set(sid, { percentage: pct, _date: rDate });
    }
  });

  let lowAttCount = 0;
  let feeRiskCount = 0;
  let academicRiskCount = 0;
  const rows = [];

  for (const stu of students) {
    const sid = String(stu._id);
    const attStats = attMap.get(sid);
    const attPct = attStats && attStats.total > 0 ? pctValue(attStats.present, attStats.total) : null;
    const feeBal = feeMap.get(sid) || 0;
    const examEntry = latestExamMap.get(sid);
    const examPct = examEntry ? examEntry.percentage : null;

    const attRisk = attPct !== null && attPct < attThreshold;
    const feeRisk = feeBal > feeThreshold;
    const examRisk = examPct !== null && examPct < examThreshold;

    if (!attRisk && !feeRisk && !examRisk) continue;

    if (attRisk) lowAttCount += 1;
    if (feeRisk) feeRiskCount += 1;
    if (examRisk) academicRiskCount += 1;

    const flags = [];
    const actions = [];
    if (attRisk) {
      flags.push('Low Attendance');
      actions.push('Attendance warning');
    }
    if (feeRisk) {
      flags.push('Fee Balance');
      actions.push('Fee follow-up');
    }
    if (examRisk) {
      flags.push('Low Exam');
      actions.push('Academic counseling');
    }

    rows.push({
      _rowId: sid,
      studentId: sid,
      studentName: `${fullName(stu)}${stu.rollNumber ? ` (${stu.rollNumber})` : ''}`,
      programName: stu.programId?.name || 'General',
      attendancePct: attPct !== null ? `${attPct.toFixed(1)}%` : 'N/A',
      feeBalance: formatRs(feeBal),
      latestExamPct: examPct !== null ? `${examPct.toFixed(1)}%` : 'N/A',
      riskFlags: flags.join(', '),
      suggestedAction: actions.join(' + '),
      _riskCount: flags.length,
      _rawFeeBalance: feeBal,
    });
  }

  rows.sort((a, b) => (b._riskCount - a._riskCount) || (b._rawFeeBalance - a._rawFeeBalance));

  return {
    selectedFilters: buildSelectedFilters([
      ['sessionId', query.sessionId, 'Session'],
      ['programId', query.programId, 'Program'],
      ['attendanceBelow', attThreshold, 'Attendance < %'],
      ['feeBalanceAbove', feeThreshold, 'Fee balance > Rs'],
      ['examPctBelow', examThreshold, 'Exam < %'],
    ]),
    kpis: [
      { label: 'Students flagged', value: formatNum(rows.length), tone: rows.length > 0 ? 'warning' : 'success' },
      { label: 'Low attendance', value: formatNum(lowAttCount), tone: lowAttCount > 0 ? 'warning' : 'default' },
      { label: 'Fee balance risk', value: formatNum(feeRiskCount), tone: feeRiskCount > 0 ? 'danger' : 'default' },
      { label: 'Academic risk', value: formatNum(academicRiskCount), tone: academicRiskCount > 0 ? 'danger' : 'default' },
    ],
    columns: [
      { key: 'studentName', label: 'Student', align: 'left' },
      { key: 'programName', label: 'Program', align: 'left' },
      { key: 'attendancePct', label: 'Attendance', align: 'right' },
      { key: 'feeBalance', label: 'Fee balance', align: 'right' },
      { key: 'latestExamPct', label: 'Latest exam', align: 'right' },
      { key: 'riskFlags', label: 'Risk flags', align: 'left' },
      { key: 'suggestedAction', label: 'Suggested action', align: 'left' },
    ],
    rows,
    totalsRow: rows.length
      ? {
          studentName: 'Total Flagged',
          programName: `${rows.length} unique student(s)`,
          attendancePct: `${lowAttCount} flagged`,
          feeBalance: formatRs(rows.reduce((s, r) => s + r._rawFeeBalance, 0)),
          latestExamPct: `${academicRiskCount} flagged`,
          riskFlags: '—',
          suggestedAction: '—',
        }
      : null,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: rows.length > 0 ? 'warning' : 'success',
      message: `${rows.length} unique active student(s) flagged (Attendance < ${attThreshold}%, Fee balance > ${formatRs(feeThreshold)}, or Latest exam < ${examThreshold}%).`,
    },
  };
}

// ---------------------------------------------------------------------------
// Page 45 — Program & Class Cohort Health Matrix
// ---------------------------------------------------------------------------

/**
 * One row per class: strength, attendance, exam results and unpaid fee challans of the selected session.
 * Every figure comes straight from stored records, and each one counts for the class it belongs to:
 *  - Strength: active students now in the class (and in the session).
 *  - Attendance: records of active students marked in the class, linked to the session, inside the session dates
 *    (or the chosen month). Holidays and class holidays beat any marking. Rate = Present ÷ (Present + Absent + Leave).
 *  - Exams: stored results of active students in the session's exams of that class (stored % and pass / fail,
 *    so the subject pass rules count). Unlocked exams count too.
 *  - Fee outstanding: what active students now in the class still owe on the session's fee challans (a debt belongs
 *    to the student, so it follows them when they change class; same as the Class-wise Fee report). Each challan's
 *    own unpaid items (the same item engine as the fee reports; arrears stay on the challan that billed them).
 */
async function buildCombinedClassHealth(query = {}, ctx = {}) {
  const sessionCtx = ctx.sessionCtx || (await resolveSession(query.sessionId));
  const session = sessionCtx.sessionDoc;
  if (!session || toObjectIds(sessionCtx.sessionId).length !== 1) {
    const err = new Error('Select one academic session.');
    err.statusCode = 400;
    throw err;
  }
  const sessionId = session._id;
  const today = toLocalDateStr(new Date());
  const isoDay = (d) => (d instanceof Date ? d.toISOString() : String(d || '')).slice(0, 10);

  // Period: the session's dates up to today, narrowed to the month when one is chosen
  let from = isoDay(session.startDate);
  let to = [isoDay(session.endDate), today].filter(Boolean).sort()[0];
  const month = String(query.month || '').trim();
  if (/^\d{4}-\d{2}$/.test(month)) {
    const [y, m] = month.split('-').map(Number);
    const monthEnd = `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
    if (`${month}-01` > from) from = `${month}-01`;
    if (monthEnd < to) to = monthEnd;
  }

  const classFilter = {};
  applyMultiIdFilter(classFilter, 'programId', query.programId);
  applyMultiIdFilter(classFilter, '_id', query.classId);
  const classes = await Class.find(classFilter).populate('programId', 'name').lean();
  const classIds = classes.map(c => c._id);
  const activeInSession = { ...ACTIVE_STUDENT_FILTER, $or: [{ sessionId }, { 'academicRecords.sessionId': sessionId }] };
  const activeStudents = await Student.find(activeInSession).select('classId').lean();
  const activeIds = activeStudents.map(st => st._id);
  const classIdSet = new Set(classIds.map(String));
  const currentClass = new Map(activeStudents.map(st => [String(st._id), String(st.classId)]));
  const studentsInScope = activeStudents.filter(st => classIdSet.has(String(st.classId))).map(st => st._id);

  const periodOk = from && to && from <= to;
  const [strengthRows, attRecords, exams, challans, cal, unplacedAtt] = await Promise.all([
    Student.aggregate([{ $match: { ...activeInSession, classId: { $in: classIds } } }, { $group: { _id: '$classId', n: { $sum: 1 } } }]),
    periodOk
      ? Attendance.find({ role: 'STUDENT', sessionId, classId: { $in: classIds }, studentId: { $in: activeIds }, date: { $gte: from, $lte: to } })
          .select('classId sectionId status date').lean()
      : [],
    Exam.find({ sessionId, classId: { $in: classIds } }).select('classId').lean(),
    FeeChallan.find({ sessionId, studentId: { $in: studentsInScope }, status: { $ne: 'VOID' } }).lean(),
    periodOk ? loadCalendar(from, to) : null,
    // Records without a class cannot be placed in a row; they are reported, not guessed
    periodOk ? Attendance.countDocuments({ role: 'STUDENT', sessionId, classId: null, studentId: { $in: activeIds }, date: { $gte: from, $lte: to } }) : 0,
  ]);
  const [results, feeLines] = await Promise.all([
    exams.length ? ExamResult.find({ examId: { $in: exams.map(e => e._id) }, studentId: { $in: activeIds } }).select('examId percentage isPass').lean() : [],
    loadChallanLines(challans, { FeeChallanLine, FeeHead }),
  ]);

  const rowsById = new Map(classes.map(c => [String(c._id), { cls: c, strength: 0, statuses: [], examCount: 0, examSum: 0, examPassed: 0, fee: 0 }]));
  const rowOf = (classId) => rowsById.get(String(classId));
  strengthRows.forEach(s => { rowOf(s._id).strength = s.n; });

  let offDays = 0;
  attRecords.forEach(r => {
    if (cal.offDay(r.date, String(r.classId), r.sectionId ? String(r.sectionId) : null)) { offDays += 1; return; }
    rowOf(r.classId).statuses.push(r.status);
  });

  const examClass = new Map(exams.map(e => [String(e._id), String(e.classId)]));
  results.forEach(r => {
    const row = rowOf(examClass.get(String(r.examId)));
    row.examCount += 1;
    row.examSum += Number(r.percentage);
    if (r.isPass === true) row.examPassed += 1;
  });

  const unreadable = [];
  challans.forEach(c => {
    const entry = feeLines.get(String(c._id));
    if (!entry || entry.origin === 'error') { unreadable.push(c.challanNo || String(c._id)); return; }
    if (FEE_CLOSED.has(String(c.status || '').toUpperCase())) return;
    rowOf(currentClass.get(String(c.studentId))).fee += entry.lines.reduce((sum, l) => sum + Math.max(0, (Number(l.billed) || 0) - (Number(l.discount) || 0) - (Number(l.paid) || 0)), 0);
  });

  const pct = (n, d) => (d > 0 ? `${((n / d) * 100).toFixed(1)}%` : '—');
  const rate = (t) => (t.rate === null ? '—' : `${t.rate.toFixed(1)}%`);
  const used = [...rowsById.values()]
    .filter(r => r.strength > 0 || r.statuses.length > 0 || r.examCount > 0 || r.fee > 0)
    .sort((a, b) => String(a.cls.programId?.name || '').localeCompare(String(b.cls.programId?.name || ''))
      || String(a.cls.name).localeCompare(String(b.cls.name), undefined, { numeric: true }));

  const all = { strength: 0, statuses: [], examCount: 0, examSum: 0, examPassed: 0, fee: 0 };
  const rows = used.map(r => {
    const t = tally(r.statuses);
    all.strength += r.strength;
    all.statuses.push(...r.statuses);
    all.examCount += r.examCount;
    all.examSum += r.examSum;
    all.examPassed += r.examPassed;
    all.fee += r.fee;
    const passRate = r.examCount > 0 ? (r.examPassed / r.examCount) * 100 : null;
    const actions = [];
    if (t.rate !== null && t.rate < 75) actions.push('Attendance intervention');
    if (passRate !== null && passRate < 60) actions.push('Academic review');
    if (r.fee > 0) actions.push('Fee collection drive');
    return {
      programName: `${r.cls.programId?.name || '—'} — ${r.cls.name}`,
      strength: r.strength,
      daysCounted: t.present + t.absent + t.leave,
      attendancePct: rate(t),
      examResults: r.examCount,
      examAvgPct: r.examCount > 0 ? `${(r.examSum / r.examCount).toFixed(1)}%` : '—',
      passPct: pct(r.examPassed, r.examCount),
      feeOutstanding: formatRs(r.fee),
      action: actions.length ? actions.join(' · ') : 'Healthy',
    };
  });
  const allT = tally(all.statuses);

  const notes = [
    `Session ${session.name}, attendance ${periodOk ? `${formatDate(from)} to ${formatDate(to)}` : 'not in range (the month is outside the session)'}`,
    'active students only; each figure counts for the class it was recorded in',
    `holidays and class holidays are not counted${offDays ? ` (${offDays} marked day(s) fell on one)` : ''}`,
    'exam figures use the stored result % and pass / fail of every exam in the session',
    'fee outstanding = what students now in the class owe on this session\'s fee challans (it follows a student who changes class)',
  ];
  if (unplacedAtt) notes.push(`${unplacedAtt} attendance record(s) have no class and are left out`);
  if (unreadable.length) notes.push(`${unreadable.length} challan(s) could not be read and are left out: ${unreadable.slice(0, 10).join(', ')}`);

  return {
    selectedFilters: buildSelectedFilters([
      ['sessionId', String(sessionId), 'Session'],
      ['programId', query.programId, 'Program'],
      ['classId', query.classId, 'Class'],
      ['month', query.month, 'Month'],
    ]),
    kpis: [
      { label: 'Students', value: formatNum(all.strength), tone: 'info' },
      { label: 'Attendance %', value: rate(allT), tone: 'success' },
      { label: 'Exam pass rate %', value: pct(all.examPassed, all.examCount), tone: 'success' },
      { label: 'Outstanding fees', value: formatRs(all.fee), tone: all.fee > 0 ? 'warning' : 'default' },
    ],
    columns: [
      { key: 'programName', label: 'Program — Class', align: 'left' },
      { key: 'strength', label: 'Strength', align: 'right' },
      { key: 'daysCounted', label: 'Days counted', align: 'right' },
      { key: 'attendancePct', label: 'Attendance %', align: 'right' },
      { key: 'examResults', label: 'Exam results', align: 'right' },
      { key: 'examAvgPct', label: 'Exam average %', align: 'right' },
      { key: 'passPct', label: 'Pass %', align: 'right' },
      { key: 'feeOutstanding', label: 'Fee outstanding', align: 'right' },
      { key: 'action', label: 'Action', align: 'left' },
    ],
    rows,
    totalsRow: rows.length
      ? {
          programName: 'Institutional Total',
          strength: all.strength,
          daysCounted: allT.present + allT.absent + allT.leave,
          attendancePct: rate(allT),
          examResults: all.examCount,
          examAvgPct: all.examCount > 0 ? `${(all.examSum / all.examCount).toFixed(1)}%` : '—',
          passPct: pct(all.examPassed, all.examCount),
          feeOutstanding: formatRs(all.fee),
          action: `${rows.length} class(es)`,
        }
      : null,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: unreadable.length || unplacedAtt ? 'warning' : all.fee > 0 ? 'info' : 'success',
      message: `${notes.join('; ')}. Attendance % = Present ÷ (Present + Absent + Leave); — means nothing to measure.`,
    },
  };
}

// ---------------------------------------------------------------------------
// Page 46 — Admission-to-First-Fee Conversion Tracker
// ---------------------------------------------------------------------------

async function buildAdmissionFirstFee(query = {}) {
  const { start, end, startStr, endStr } = safeDateRange(query.dateFrom, query.dateTo, 180);

  const inqFilter = {};
  if (query.dateFrom || query.dateTo) {
    inqFilter.createdAt = { $gte: start, $lte: end };
  }
  applyMultiIdFilter(inqFilter, 'programInterest', query.programId);
  if (query.source && query.source !== 'ALL' && query.source !== 'all') {
    const re = new RegExp(escapeRegex(String(query.source).trim()), 'i');
    inqFilter.$or = [{ inquiryType: re }, { referenceBody: re }];
  }

  const inquiries = await FrontOfficeInquiry.find(inqFilter)
    .populate('programInterest', 'name')
    .sort({ createdAt: -1 })
    .lean();

  const inqIds = inquiries.map(i => i._id);
  const students = inqIds.length
    ? await Student.find({ inquiryId: { $in: inqIds } })
        .populate('programId', 'name')
        .select('fName lName rollNumber inquiryId admissionDate programId installments status')
        .lean()
    : [];

  const studentByInq = new Map(students.map(s => [String(s.inquiryId), s]));
  const studentIds = students.map(s => s._id);

  const [challans, receipts] = studentIds.length
    ? await Promise.all([
        FeeChallan.find({
          studentId: { $in: studentIds },
          status: { $nin: ['VOID', 'SUPERSEDED'] },
        }).sort({ installmentNumber: 1, dueDate: 1, createdAt: 1 }).lean(),
        FeePaymentReceipt.find({
          studentId: { $in: studentIds },
          challanType: 'FeeChallan',
          status: { $ne: 'VOID' },
        }).sort({ paidDate: 1, createdAt: 1 }).lean(),
      ])
    : [[], []];

  const firstChallanByStudent = new Map();
  challans.forEach(c => {
    const sid = String(c.studentId);
    const existing = firstChallanByStudent.get(sid);
    if (!existing || (Number(c.installmentNumber) === 1 && Number(existing.installmentNumber) !== 1)) {
      firstChallanByStudent.set(sid, c);
    }
  });

  const receiptsByChallan = new Map();
  const firstReceiptByStudent = new Map();
  receipts.forEach(r => {
    const sid = String(r.studentId);
    const cid = r.challanId ? String(r.challanId) : '';
    if (cid && !receiptsByChallan.has(cid)) receiptsByChallan.set(cid, r);
    if (!firstReceiptByStudent.has(sid)) firstReceiptByStudent.set(sid, r);
  });

  let rows = inquiries.map(inq => {
    const stu = studentByInq.get(String(inq._id));
    const sid = stu ? String(stu._id) : '';
    const firstInst = stu && Array.isArray(stu.installments)
      ? (stu.installments.find(i => Number(i.installmentNumber) === 1) || stu.installments[0] || null)
      : null;
    const firstChallan = sid ? firstChallanByStudent.get(sid) : null;
    const firstReceipt = firstChallan
      ? (receiptsByChallan.get(String(firstChallan._id)) || null)
      : (sid ? firstReceiptByStudent.get(sid) : null);

    let firstInstStatus = 'PENDING';
    let firstPaymentDate = '—';
    if (!stu) {
      firstInstStatus = 'NOT_ENROLLED';
    } else if (
      firstReceipt ||
      ['PAID', 'SETTLED'].includes(String(firstChallan?.status || '').toUpperCase()) ||
      String(firstInst?.status || '').toUpperCase() === 'PAID'
    ) {
      firstInstStatus = 'PAID';
      firstPaymentDate = formatDate(firstReceipt?.paidDate || firstChallan?.paidDate);
    }

    const conversion = !stu
      ? 'Not Enrolled'
      : (firstInstStatus === 'PAID' ? 'Enrolled & Paid' : 'Enrolled (Fee Pending)');

    const firstFeeDue = Number(firstChallan?.netPayable ?? firstChallan?.totalAmount ?? firstChallan?.amount ?? firstInst?.amount ?? 0);
    const firstPaidAmt = Number(firstReceipt?.amountPaid ?? firstChallan?.paidAmount ?? (firstInstStatus === 'PAID' ? firstFeeDue : 0));
    const firstBal = Math.max(0, firstFeeDue - firstPaidAmt);

    return {
      _rowId: String(inq._id),
      _enrolled: Boolean(stu),
      _firstPaid: firstInstStatus === 'PAID',
      studentName: stu ? fullName(stu) : (inq.studentName || 'Applicant'),
      programName: stu?.programId?.name || inq.programInterest?.name || '—',
      appStatus: stu ? `Enrolled (${stu.status})` : (inq.applicationStatus || inq.status || 'NEW'),
      admissionDate: stu ? formatDate(stu.admissionDate) : '—',
      firstInstStatus,
      firstPaymentDate,
      conversion,
      firstFeeDue: formatRs(firstFeeDue),
      paid: formatRs(firstPaidAmt),
      balance: formatRs(firstBal),
    };
  });

  if (query.firstInstStatus && query.firstInstStatus !== 'ALL' && query.firstInstStatus !== 'all') {
    const target = String(query.firstInstStatus).toUpperCase();
    if (target === 'PAID') rows = rows.filter(r => r._firstPaid);
    else if (target === 'PENDING') rows = rows.filter(r => !r._firstPaid);
  }

  const enrolledCount = rows.filter(r => r._enrolled).length;
  const firstPaidCount = rows.filter(r => r._firstPaid).length;
  const convPct = formatPct(firstPaidCount, enrolledCount);

  return {
    selectedFilters: buildSelectedFilters([
      ['dateFrom', query.dateFrom ? startStr : null, 'From'],
      ['dateTo', query.dateTo ? endStr : null, 'To'],
      ['programId', query.programId, 'Program'],
      ['source', query.source, 'Source'],
      ['firstInstStatus', query.firstInstStatus, '1st installment'],
    ]),
    kpis: [
      { label: 'Applications', value: formatNum(rows.length), tone: 'info' },
      { label: 'Enrolled', value: formatNum(enrolledCount), tone: 'success' },
      { label: 'First payment made', value: formatNum(firstPaidCount), tone: 'success' },
      { label: 'Enrolled-to-paid %', value: convPct, tone: 'info' },
    ],
    columns: [
      { key: 'studentName', label: 'Applicant / student', align: 'left' },
      { key: 'programName', label: 'Program', align: 'left' },
      { key: 'appStatus', label: 'Application status', align: 'center' },
      { key: 'admissionDate', label: 'Admission date', align: 'left' },
      { key: 'firstInstStatus', label: 'First installment', align: 'center' },
      { key: 'firstPaymentDate', label: 'First payment date', align: 'left' },
      { key: 'conversion', label: 'Conversion', align: 'left' },
    ],
    rows,
    totalsRow: rows.length
      ? {
          studentName: 'Total',
          programName: `${rows.length} inquiry(s)`,
          appStatus: `${enrolledCount} enrolled`,
          admissionDate: '—',
          firstInstStatus: `${firstPaidCount} paid`,
          firstPaymentDate: '—',
          conversion: `${convPct} enrolled-to-paid`,
        }
      : null,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: enrolledCount > firstPaidCount ? 'warning' : 'info',
      message: `${rows.length} inquiry/application(s) tracked: ${enrolledCount} enrolled and ${firstPaidCount} settled installment #1 (${convPct}).`,
    },
  };
}

// ---------------------------------------------------------------------------
// Page 47 — Management Exceptions & Action Queue (Non-Sensitive Refs)
// ---------------------------------------------------------------------------

async function buildManagementExceptions(query = {}) {
  const hasRange = Boolean(query.dateFrom || query.dateTo);
  const { start, end, startStr, endStr } = safeDateRange(query.dateFrom, query.dateTo, 180);
  const now = new Date();

  const studentFilter = applyStudentSessionProgramFilter({}, null, query.programId);
  const activeStudents = await Student.find(studentFilter)
    .select('rollNumber programId admissionFormNumber documents')
    .lean();
  const activeStudentMap = new Map(activeStudents.map(s => [String(s._id), s]));
  const activeIds = activeStudents.map(s => s._id);

  const inqQuery = { 'missingDocuments.0': { $exists: true }, status: { $ne: 'REJECTED' } };
  applyMultiIdFilter(inqQuery, 'programInterest', query.programId);
  if (hasRange) inqQuery.createdAt = { $gte: start, $lte: end };

  const compQuery = {
    status: { $nin: ['Resolved', 'Dismissed', 'Rejected', 'resolved', 'rejected'] },
  };
  if (hasRange) compQuery.createdAt = { $gte: start, $lte: end };

  const [challans, attRecords, docInquiries, openComplaints] = await Promise.all([
    activeIds.length
      ? FeeChallan.find({
          studentId: { $in: activeIds },
          status: { $nin: ['PAID', 'SETTLED', 'VOID', 'SUPERSEDED'] },
        }).select('studentId challanNo dueDate netPayable totalAmount amount paidAmount status').lean()
      : [],
    activeIds.length
      ? Attendance.find({
          studentId: { $in: activeIds },
          role: { $in: ['STUDENT', 'student'] },
          ...(hasRange ? { date: { $gte: startStr, $lte: endStr } } : {}),
        }).select('studentId status').lean()
      : [],
    FrontOfficeInquiry.find(inqQuery)
      .select('applicationId assignedOfficerName missingDocuments')
      .lean(),
    FrontOfficeComplaint.find(compQuery)
      .populate('assignedToIds', 'name')
      .select('caseId priority slaDueDate escalated createdAt assignedToIds')
      .lean(),
  ]);

  const exceptions = [];

  // 1. Overdue fee challans
  challans.forEach(c => {
    const due = c.dueDate ? new Date(c.dueDate) : null;
    const isOverdue = c.status === 'OVERDUE' || (due && due < now);
    if (!isOverdue) return;
    const total = Number(c.netPayable ?? c.totalAmount ?? c.amount ?? 0);
    const bal = Math.max(0, total - Number(c.paidAmount || 0));
    if (bal <= 0) return;
    const overdueDays = due ? daysBetween(due, now) : 0;
    const ref = c.challanNo && String(c.challanNo).startsWith('CC-')
      ? c.challanNo
      : (c.challanNo || `CC-${String(c._id).slice(-6).toUpperCase()}`);

    exceptions.push({
      _domain: 'FEE',
      _severity: overdueDays > 30 ? 'HIGH' : 'OVERDUE',
      module: 'Fee Management',
      recordRef: ref,
      exception: 'Overdue fee challan',
      ageOrValue: `${overdueDays}d overdue · ${formatRs(bal)}`,
      owner: 'Fee Desk',
      nextAction: 'Send payment reminder',
      drilldownKey: 'fee-defaulters-aging',
      drilldownFilters: query.programId ? { programId: query.programId } : {},
    });
  });

  // 2. Students <75% attendance
  const attAgg = new Map();
  attRecords.forEach(a => {
    const kind = classify(a.status);
    if (!COUNTED.has(kind)) return;
    const sid = String(a.studentId);
    if (!attAgg.has(sid)) attAgg.set(sid, { present: 0, total: 0 });
    const entry = attAgg.get(sid);
    entry.total += 1;
    if (kind === 'present') entry.present += 1;
  });

  attAgg.forEach((stats, sid) => {
    if (stats.total === 0) return;
    const pct = pctValue(stats.present, stats.total);
    if (pct >= 75) return;
    const stu = activeStudentMap.get(sid);
    exceptions.push({
      _domain: 'ATTENDANCE',
      _severity: pct < 60 ? 'HIGH' : 'UNRESOLVED',
      module: 'Attendance',
      recordRef: stu?.rollNumber || `STU-${sid.slice(-6).toUpperCase()}`,
      exception: 'Student attendance < 75%',
      ageOrValue: `${pct.toFixed(1)}% (${stats.present}/${stats.total})`,
      owner: 'Class Coordinator',
      nextAction: 'Parent notice & counseling',
      drilldownKey: 'combined-student-risk-watchlist',
      drilldownFilters: { attendanceBelow: 75, ...(query.programId ? { programId: query.programId } : {}) },
    });
  });

  // 3. Incomplete admission documents
  const seenDocRefs = new Set();
  docInquiries.forEach(inq => {
    const pendingDocs = (inq.missingDocuments || []).filter(d => d.status !== 'COMPLETE');
    if (pendingDocs.length === 0) return;
    const appRef = inq.applicationId || `APP-${String(inq._id).slice(-6).toUpperCase()}`;
    seenDocRefs.add(appRef);
    exceptions.push({
      _domain: 'DOCS',
      _severity: 'UNRESOLVED',
      module: 'Admissions',
      recordRef: appRef,
      exception: `Incomplete documents (${pendingDocs.length})`,
      ageOrValue: pendingDocs.map(d => d.label || d.docKey).filter(Boolean).slice(0, 2).join(', ') || 'Missing file',
      owner: pendingDocs[0]?.assignedOfficerName || inq.assignedOfficerName || 'Admissions Officer',
      nextAction: pendingDocs[0]?.nextAction || 'Collect pending documents',
      drilldownKey: 'combined-admission-first-fee',
      drilldownFilters: query.programId ? { programId: query.programId } : {},
    });
  });
  activeStudents.forEach(s => {
    if (!s.documents) return;
    const entries = s.documents instanceof Map ? Array.from(s.documents.entries()) : Object.entries(s.documents);
    const missingKeys = entries.filter(([, val]) => val === false).map(([k]) => k);
    if (missingKeys.length === 0) return;
    const ref = s.admissionFormNumber || s.rollNumber || `APP-${String(s._id).slice(-6).toUpperCase()}`;
    if (seenDocRefs.has(ref)) return;
    exceptions.push({
      _domain: 'DOCS',
      _severity: 'UNRESOLVED',
      module: 'Admissions',
      recordRef: ref,
      exception: `Incomplete documents (${missingKeys.length})`,
      ageOrValue: missingKeys.slice(0, 2).join(', '),
      owner: 'Admissions Officer',
      nextAction: 'Collect pending documents',
      drilldownKey: 'combined-admission-first-fee',
      drilldownFilters: query.programId ? { programId: query.programId } : {},
    });
  });

  // 4. High / overdue open complaints
  openComplaints.forEach(c => {
    const ageDays = daysBetween(c.createdAt, now);
    const isOverdue = (c.slaDueDate && new Date(c.slaDueDate) < now) || ageDays > 7;
    const isHigh = ['High', 'Critical'].includes(c.priority);
    if (!isOverdue && !isHigh && !c.escalated) return;

    const ownerNames = Array.isArray(c.assignedToIds) && c.assignedToIds.length > 0
      ? c.assignedToIds.map(a => a?.name).filter(Boolean).join(', ')
      : 'Grievance Officer';

    exceptions.push({
      _domain: 'COMPLAINT',
      _severity: isOverdue ? 'OVERDUE' : 'HIGH',
      module: 'Complaints',
      recordRef: c.caseId || '—',
      exception: `${c.priority || 'Medium'} priority complaint${isOverdue ? ' (SLA overdue)' : ''}`,
      ageOrValue: `${ageDays}d open`,
      owner: ownerNames,
      nextAction: 'Escalate & resolve SLA',
      drilldownKey: 'complaints-resolution-tracker',
      drilldownFilters: { status: 'Pending' },
    });
  });

  let rows = exceptions;
  const sevValues = parseMulti(query.severity)
    .filter(v => !/^all$/i.test(v))
    .map(v => v.trim().toUpperCase());
  if (sevValues.length > 0) {
    rows = rows.filter(r => sevValues.includes(r._severity));
  }
  if (query.owner && String(query.owner).trim()) {
    const target = String(query.owner).trim().toLowerCase();
    rows = rows.filter(r => r.owner.toLowerCase().includes(target));
  }

  const feeOverdueCount = rows.filter(r => r._domain === 'FEE').length;
  const lowAttCount = rows.filter(r => r._domain === 'ATTENDANCE').length;
  const pendingDocsCount = rows.filter(r => r._domain === 'DOCS').length;

  return {
    selectedFilters: buildSelectedFilters([
      ['dateFrom', query.dateFrom, 'From'],
      ['dateTo', query.dateTo, 'To'],
      ['programId', query.programId, 'Program'],
      ['severity', query.severity, 'Severity'],
      ['owner', query.owner, 'Owner'],
    ]),
    kpis: [
      { label: 'Open exceptions', value: formatNum(rows.length), tone: rows.length > 0 ? 'warning' : 'success' },
      { label: 'Fee overdue', value: formatNum(feeOverdueCount), tone: feeOverdueCount > 0 ? 'danger' : 'default' },
      { label: 'Low attendance', value: formatNum(lowAttCount), tone: lowAttCount > 0 ? 'warning' : 'default' },
      { label: 'Pending admission documents', value: formatNum(pendingDocsCount), tone: pendingDocsCount > 0 ? 'info' : 'default' },
    ],
    columns: [
      { key: 'module', label: 'Module', align: 'left' },
      { key: 'recordRef', label: 'Record', align: 'left' },
      { key: 'exception', label: 'Exception', align: 'left' },
      { key: 'ageOrValue', label: 'Age / value', align: 'right' },
      { key: 'owner', label: 'Assigned owner', align: 'left' },
      { key: 'nextAction', label: 'Next action', align: 'left' },
    ],
    rows,
    totalsRow: rows.length
      ? {
          module: 'Total',
          recordRef: `${rows.length} exception(s)`,
          exception: `${feeOverdueCount} fee · ${lowAttCount} att · ${pendingDocsCount} docs`,
          ageOrValue: '—',
          owner: '—',
          nextAction: '—',
        }
      : null,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: rows.length > 0 ? 'warning' : 'success',
      message: `${rows.length} non-sensitive management exception(s) queued across Fees, Attendance, Admissions, and Complaints.`,
    },
  };
}

// ---------------------------------------------------------------------------
// Page 48 — Report Centre Audit & Export Log
// ---------------------------------------------------------------------------

async function buildReportCentreAuditLog(query = {}) {
  const { start, end, startStr, endStr } = safeDateRange(query.dateFrom, query.dateTo, 90);

  const logFilter = { timestamp: { $gte: start, $lte: end } };
  if (query.userName && String(query.userName).trim()) {
    logFilter.userName = new RegExp(escapeRegex(String(query.userName).trim()), 'i');
  }
  applyMultiStringFilter(logFilter, 'module', query.reportModule, { caseInsensitive: true });
  applyMultiStringFilter(logFilter, 'format', query.format, { uppercase: true });

  const logs = await ReportExportLog.find(logFilter)
    .select('timestamp userName reportName module filtersSummary format status recordCount')
    .sort({ timestamp: -1 })
    .lean();

  let pdfCount = 0;
  let excelCount = 0;
  let printViewCount = 0;
  const uniqueUsers = new Set();

  // Never expose sensitive data payloads — audit metadata only
  const rows = logs.map(log => {
    const fmt = String(log.format || 'VIEW').toUpperCase();
    if (fmt === 'PDF') pdfCount += 1;
    else if (fmt === 'EXCEL') excelCount += 1;
    else printViewCount += 1;
    if (log.userName) uniqueUsers.add(log.userName);
    return {
      _rowId: String(log._id),
      timestamp: log.timestamp ? new Date(log.timestamp).toISOString().replace('T', ' ').slice(0, 16) : '—',
      userName: log.userName || 'System',
      reportName: log.reportName || 'Report',
      filtersSummary: log.filtersSummary || 'Default filters',
      format: fmt,
      status: log.status || 'SUCCESS',
    };
  });

  return {
    selectedFilters: buildSelectedFilters([
      ['dateFrom', startStr, 'From'],
      ['dateTo', endStr, 'To'],
      ['userName', query.userName, 'User'],
      ['reportModule', query.reportModule, 'Module'],
      ['format', query.format, 'Format'],
    ]),
    kpis: [
      { label: 'Reports generated', value: formatNum(rows.length), tone: 'info' },
      { label: 'PDF exports', value: formatNum(pdfCount), tone: 'default' },
      { label: 'Excel exports', value: formatNum(excelCount), tone: 'default' },
      { label: 'Print / views', value: formatNum(printViewCount), tone: 'success' },
    ],
    columns: [
      { key: 'timestamp', label: 'Date/time', align: 'left' },
      { key: 'userName', label: 'User', align: 'left' },
      { key: 'reportName', label: 'Report name', align: 'left' },
      { key: 'filtersSummary', label: 'Filters applied', align: 'left' },
      { key: 'format', label: 'Format', align: 'center' },
      { key: 'status', label: 'Result', align: 'center' },
    ],
    rows,
    totalsRow: rows.length
      ? {
          timestamp: 'Total',
          userName: `${rows.length} export/view event(s)`,
          reportName: `${pdfCount} PDF · ${excelCount} Excel`,
          filtersSummary: `${uniqueUsers.size} unique user(s)`,
          format: '—',
          status: '—',
        }
      : null,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: 'info',
      message: `${rows.length} report audit event(s) logged between ${startStr} and ${endStr} by ${uniqueUsers.size} user(s). Metadata only — no sensitive payloads stored.`,
    },
  };
}

// ---------------------------------------------------------------------------
// Catalog, Handlers & Inline Actions
// ---------------------------------------------------------------------------

const CATALOG = [
  {
    key: 'front-office-visitor-inquiry',
    pageNumber: 38,
    module: 'Front Office',
    category: 'Front Office',
    categoryKey: 'Front Office',
    rbacModule: 'Front Office',
    rbacSubModule: 'reports',
    title: 'Front Office Visitor & Inquiry Register',
    purpose: 'Unified reception activity register combining visitors and admission inquiries.',
    filterSchema: [
      { key: 'dateFrom', label: 'From Date', type: 'date' },
      { key: 'dateTo', label: 'To Date', type: 'date' },
      { key: 'inquiryType', label: 'Inquiry / Visit Type', type: 'text' },
      { key: 'officerName', label: 'Officer', type: 'text' },
      {
        key: 'status',
        label: 'Outcome / Status',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All' },
          { value: 'NEW', label: 'New Inquiry' },
          { value: 'APPROVED', label: 'Approved' },
          { value: 'REJECTED', label: 'Rejected' },
          { value: 'FOLLOW_UP_DUE', label: 'Follow-up Due' },
          { value: 'CONVERTED', label: 'Converted' },
        ],
      },
    ],
  },
  {
    key: 'complaints-resolution-tracker',
    pageNumber: 39,
    module: 'Complaints',
    category: 'Complaints',
    categoryKey: 'Complaints',
    rbacModule: 'Complaints',
    rbacSubModule: 'reports',
    altRbacModule: 'Front Office',
    altRbacSubModule: 'complaint',
    title: 'Complaints & Grievance Resolution Tracker',
    purpose: 'Track grievance aging, SLA overdue breaches, escalations, and complainant notifications.',
    inlineActions: [
      {
        name: 'update-complaint-sla',
        key: 'update-complaint-sla',
        label: 'Update Case',
        scope: 'row',
        fields: [
          {
            key: 'status',
            label: 'Case Status',
            type: 'select',
            defaultValue: 'In Progress',
            options: [
              { value: 'Pending', label: 'Pending' },
              { value: 'In Progress', label: 'In Progress' },
              { value: 'Resolved', label: 'Resolved' },
              { value: 'Dismissed', label: 'Dismissed' },
            ],
          },
          {
            key: 'priority',
            label: 'Priority',
            type: 'select',
            defaultValue: 'Medium',
            options: [
              { value: 'Low', label: 'Low' },
              { value: 'Medium', label: 'Medium' },
              { value: 'High', label: 'High' },
              { value: 'Critical', label: 'Critical' },
            ],
          },
          {
            key: 'escalated',
            label: 'Escalate Case',
            type: 'select',
            defaultValue: 'false',
            options: [
              { value: 'false', label: 'Normal Handling' },
              { value: 'true', label: 'Escalate Case' },
            ],
          },
          { key: 'slaDueDate', label: 'Target Date', type: 'date' },
          { key: 'remark', label: 'Remark', type: 'text', placeholder: 'Added to the complaint remarks history' },
        ],
      },
    ],
    filterSchema: [
      { key: 'dateFrom', label: 'From Date', type: 'date', defaultValue: 'month-start' },
      { key: 'dateTo', label: 'To Date', type: 'date', defaultValue: 'month-end' },
      { key: 'sessionId', label: 'Academic Session', type: 'select', optionsSource: 'sessions' },
      { key: 'assignedTo', label: 'Assigned Staff', type: 'select', optionsSource: 'staff' },
      { key: 'category', label: 'Category', type: 'select', options: COMPLAINT_CATEGORIES },
      {
        key: 'priority',
        label: 'Priority',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All' },
          { value: 'Low', label: 'Low' },
          { value: 'Medium', label: 'Medium' },
          { value: 'High', label: 'High' },
          { value: 'Critical', label: 'Critical' },
        ],
      },
      {
        key: 'status',
        label: 'Status',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All' },
          { value: 'Pending', label: 'Pending' },
          { value: 'In Progress', label: 'In Progress' },
          { value: 'Resolved', label: 'Resolved' },
        ],
      },
    ],
  },
  {
    key: 'complaints-staff-report',
    pageNumber: 54,
    module: 'Complaints',
    category: 'Complaints',
    categoryKey: 'Complaints',
    rbacModule: 'Complaints',
    rbacSubModule: 'reports',
    altRbacModule: 'Front Office',
    altRbacSubModule: 'complaint',
    title: 'Staff Complaint Report',
    purpose: 'Per staff member: complaints they made and complaints assigned to them, with resolution status.',
    filterSchema: [
      { key: 'sessionId', label: 'Academic Session', type: 'select', optionsSource: 'sessions' },
      { key: 'dateFrom', label: 'From Date', type: 'date', defaultValue: 'month-start' },
      { key: 'dateTo', label: 'To Date', type: 'date', defaultValue: 'month-end' },
      { key: 'staffId', label: 'Staff', type: 'select', optionsSource: 'staff' },
      {
        key: 'involvement',
        label: 'Involvement',
        type: 'select',
        multi: false,
        options: [
          { value: 'ALL', label: 'Made or assigned' },
          { value: 'MADE', label: 'Made by staff' },
          { value: 'ASSIGNED', label: 'Assigned to staff' },
        ],
      },
      {
        key: 'status',
        label: 'Status',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All' },
          { value: 'Pending', label: 'Pending' },
          { value: 'In Progress', label: 'In Progress' },
          { value: 'Resolved', label: 'Resolved' },
          { value: 'Rejected', label: 'Rejected' },
        ],
      },
    ],
  },
  {
    key: 'complaints-student-report',
    pageNumber: 55,
    module: 'Complaints',
    category: 'Complaints',
    categoryKey: 'Complaints',
    rbacModule: 'Complaints',
    rbacSubModule: 'reports',
    altRbacModule: 'Front Office',
    altRbacSubModule: 'complaint',
    title: 'Student Complaint Report',
    purpose: 'Per student: complaints made by the student or their parent, with resolution status.',
    filterSchema: [
      { key: 'sessionId', label: 'Academic Session', type: 'select', optionsSource: 'sessions' },
      { key: 'dateFrom', label: 'From Date', type: 'date', defaultValue: 'month-start' },
      { key: 'dateTo', label: 'To Date', type: 'date', defaultValue: 'month-end' },
      { key: 'classId', label: 'Class', type: 'select', optionsSource: 'classes' },
      { key: 'studentId', label: 'Student', type: 'select', optionsSource: 'students', searchable: true },
      {
        key: 'status',
        label: 'Status',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All' },
          { value: 'Pending', label: 'Pending' },
          { value: 'In Progress', label: 'In Progress' },
          { value: 'Resolved', label: 'Resolved' },
          { value: 'Rejected', label: 'Rejected' },
        ],
      },
    ],
  },
  {
    key: 'complaints-resolution-rate',
    pageNumber: 56,
    module: 'Complaints',
    category: 'Complaints',
    categoryKey: 'Complaints',
    rbacModule: 'Complaints',
    rbacSubModule: 'reports',
    altRbacModule: 'Front Office',
    altRbacSubModule: 'complaint',
    title: 'Complaint Resolution Rate',
    purpose: 'How many complaints were pending, in progress and closed over time, and the share closed in each period.',
    filterSchema: [
      { key: 'dateFrom', label: 'From Date', type: 'date', defaultValue: 'month-start' },
      { key: 'dateTo', label: 'To Date', type: 'date', defaultValue: 'month-end' },
      {
        key: 'groupBy',
        label: 'Group By',
        type: 'select',
        multi: false,
        defaultValue: 'day',
        options: [
          { value: 'day', label: 'Day' },
          { value: 'week', label: 'Week' },
          { value: 'month', label: 'Month' },
        ],
      },
      { key: 'sessionId', label: 'Academic Session', type: 'select', optionsSource: 'sessions' },
      { key: 'assignedTo', label: 'Assigned Staff', type: 'select', optionsSource: 'staff' },
      { key: 'staffId', label: 'Complainant Staff', type: 'select', optionsSource: 'staff' },
      { key: 'studentId', label: 'Student', type: 'select', optionsSource: 'students', searchable: true },
      {
        key: 'complainantType',
        label: 'Complainant',
        type: 'select',
        options: [
          { value: 'Student', label: 'Student' },
          { value: 'Parent', label: 'Parent' },
          { value: 'Staff', label: 'Staff' },
        ],
      },
      { key: 'category', label: 'Category', type: 'select', options: COMPLAINT_CATEGORIES },
      {
        key: 'priority',
        label: 'Priority',
        type: 'select',
        options: [
          { value: 'Low', label: 'Low' },
          { value: 'Medium', label: 'Medium' },
          { value: 'High', label: 'High' },
          { value: 'Critical', label: 'Critical' },
        ],
      },
    ],
  },
  {
    key: 'boarding-hostel-occupancy',
    pageNumber: 40,
    module: 'Boarding',
    category: 'Boarding',
    categoryKey: 'Boarding',
    rbacModule: 'Boarding',
    rbacSubModule: 'revenue',
    title: 'Hostel & Boarding Occupancy',
    purpose: 'Bed capacity, room vacancy split, and active/past boarding resident roster.',
    filterSchema: [
      { key: 'hostelName', label: 'Hostel Name', type: 'text' },
      { key: 'blockFloor', label: 'Block / Floor', type: 'text' },
      {
        key: 'roomStatus',
        label: 'Room Status',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All Rooms' },
          { value: 'vacant', label: 'Vacant' },
          { value: 'occupied', label: 'Occupied' },
        ],
      },
      {
        key: 'residentStatus',
        label: 'Resident Status',
        type: 'select',
        options: [
          { value: 'active', label: 'Active' },
          { value: 'terminated', label: 'Terminated' },
          { value: 'withdrawn', label: 'Withdrawn' },
          { value: 'ALL', label: 'All' },
        ],
      },
    ],
  },
  {
    key: 'inventory-stock-on-hand',
    pageNumber: 41,
    module: 'Inventory',
    category: 'Inventory',
    categoryKey: 'Inventory',
    rbacModule: 'Inventory',
    rbacSubModule: 'reports',
    title: 'Inventory Stock-on-Hand',
    purpose: 'Reconstruct stock balances from opening stock and ledger movements up to as-of date.',
    inlineActions: [
      {
        name: 'record-stock-movement',
        key: 'record-stock-movement',
        label: 'Update Stock',
        scope: 'row',
        fields: [
          {
            key: 'type',
            label: 'Change Type',
            type: 'select',
            defaultValue: 'RECEIPT',
            options: [
              { value: 'RECEIPT', label: 'Stock In (Add)' },
              { value: 'ISSUE', label: 'Stock Out (Issue)' },
              { value: 'ADJUSTMENT', label: 'Stock Adjustment (+/-)' },
              { value: 'OPENING', label: 'Set Opening Balance' },
            ],
          },
          { key: 'quantity', label: 'Quantity', type: 'number', defaultValue: 1, placeholder: 'Enter quantity' },
          { key: 'referenceNo', label: 'Slip / Ref No.', type: 'text', placeholder: 'Optional reference' },
          { key: 'remarks', label: 'Note', type: 'text', placeholder: 'Reason or remarks' },
        ],
      },
    ],
    filterSchema: [
      { key: 'asOfDate', label: 'As-of Date', type: 'date' },
      { key: 'storeName', label: 'Store', type: 'text' },
      { key: 'category', label: 'Category', type: 'text' },
      {
        key: 'stockStatus',
        label: 'Stock Status',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All' },
          { value: 'OK', label: 'OK' },
          { value: 'LOW', label: 'Below Reorder' },
          { value: 'OUT', label: 'Out of Stock' },
        ],
      },
    ],
  },
  {
    key: 'inventory-purchase-grn',
    pageNumber: 42,
    module: 'Inventory',
    category: 'Inventory',
    categoryKey: 'Inventory',
    rbacModule: 'Inventory',
    rbacSubModule: 'reports',
    title: 'Purchase Orders & GRN Tracker',
    purpose: 'Procurement tracking for purchase orders, approvals, goods receipt notes, and stock intake.',
    inlineActions: [
      {
        name: 'create-purchase-order',
        key: 'create-purchase-order',
        label: 'New Purchase',
        scope: 'report',
        fields: [
          { key: 'supplierName', label: 'Supplier Name', type: 'text', placeholder: 'e.g. Allied Stationers' },
          { key: 'itemCategory', label: 'Category', type: 'text', placeholder: 'e.g. Stationery, IT, Lab' },
          { key: 'itemName', label: 'Item Name', type: 'text', placeholder: 'e.g. A4 Paper Reams' },
          { key: 'quantity', label: 'Quantity', type: 'number', defaultValue: 1 },
          { key: 'unitPrice', label: 'Unit Price (Rs)', type: 'number', defaultValue: 0 },
          { key: 'poDate', label: 'Order Date', type: 'date' },
          { key: 'invoiceNo', label: 'Invoice / Ref No.', type: 'text', placeholder: 'Optional' },
        ],
      },
      {
        name: 'update-po-grn',
        key: 'update-po-grn',
        label: 'Receive / Update',
        scope: 'row',
        fields: [
          {
            key: 'approvalStatus',
            label: 'Approval Status',
            type: 'select',
            defaultValue: 'APPROVED',
            options: [
              { value: 'PENDING', label: 'Pending' },
              { value: 'APPROVED', label: 'Approved' },
              { value: 'REJECTED', label: 'Rejected' },
            ],
          },
          {
            key: 'grnStatus',
            label: 'Delivery Status',
            type: 'select',
            defaultValue: 'RECEIVED',
            options: [
              { value: 'PENDING', label: 'Pending' },
              { value: 'PARTIAL', label: 'Partially Received' },
              { value: 'RECEIVED', label: 'Received' },
            ],
          },
          { key: 'grnDate', label: 'Received Date', type: 'date' },
          { key: 'grnRemarks', label: 'Delivery Note', type: 'text', placeholder: 'Optional remarks' },
        ],
      },
    ],
    filterSchema: [
      { key: 'dateFrom', label: 'From Date', type: 'date' },
      { key: 'dateTo', label: 'To Date', type: 'date' },
      { key: 'supplierName', label: 'Supplier', type: 'text' },
      {
        key: 'approvalStatus',
        label: 'Approval Status',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All' },
          { value: 'PENDING', label: 'Pending' },
          { value: 'APPROVED', label: 'Approved' },
          { value: 'REJECTED', label: 'Rejected' },
        ],
      },
      {
        key: 'grnStatus',
        label: 'GRN Status',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All' },
          { value: 'PENDING', label: 'Pending' },
          { value: 'PARTIAL', label: 'Partial' },
          { value: 'RECEIVED', label: 'Received' },
        ],
      },
    ],
  },
  {
    key: 'executive-monthly-overview',
    pageNumber: 43,
    module: 'Executive Dashboard',
    category: 'Executive',
    categoryKey: 'Executive Dashboard',
    rbacModule: 'Executive Dashboard',
    rbacSubModule: '_root',
    title: 'Executive Monthly Overview',
    purpose: 'Management scorecard comparing admissions, fee collections, receivables, attendance, exams, and complaints.',
    filterSchema: [
      { key: 'month', label: 'Month (YYYY-MM)', type: 'month' },
      { key: 'sessionId', label: 'Academic Session', type: 'select', optionsSource: 'sessions' },
      { key: 'programId', label: 'Program', type: 'select', optionsSource: 'programs' },
      {
        key: 'dataStatus',
        label: 'Data Status',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All Areas' },
          { value: 'ATTENTION_ONLY', label: 'Attention Needed Only' },
        ],
      },
    ],
  },
  {
    key: 'combined-student-risk-watchlist',
    pageNumber: 44,
    module: 'Combined',
    category: 'Executive',
    categoryKey: 'Executive',
    rbacModule: 'Executive Dashboard',
    rbacSubModule: '_root',
    altRbacModule: 'Students',
    altRbacSubModule: 'reports',
    title: 'Student Early-Warning Risk Watchlist',
    purpose: 'Deduplicated cross-module student risk watchlist across attendance, fee arrears, and latest exam performance.',
    filterSchema: [
      { key: 'sessionId', label: 'Academic Session', type: 'select', optionsSource: 'sessions' },
      { key: 'programId', label: 'Program', type: 'select', optionsSource: 'programs' },
      { key: 'attendanceBelow', label: 'Attendance Below %', type: 'number' },
      { key: 'feeBalanceAbove', label: 'Fee Balance Above (Rs)', type: 'number' },
      { key: 'examPctBelow', label: 'Exam % Below', type: 'number' },
    ],
  },
  {
    key: 'combined-class-health',
    pageNumber: 45,
    module: 'Combined',
    category: 'Executive',
    categoryKey: 'Executive',
    rbacModule: 'Executive Dashboard',
    rbacSubModule: '_root',
    altRbacModule: 'Academics',
    altRbacSubModule: 'reports',
    title: 'Program & Class Cohort Health',
    purpose: 'Cohort health scorecard combining student strength, attendance %, exam pass %, and fee receivables.',
    filterSchema: [
      { key: 'sessionId', label: 'Academic Session', type: 'select', optionsSource: 'sessions' },
      { key: 'programId', label: 'Program', type: 'select', optionsSource: 'programs' },
      { key: 'classId', label: 'Class', type: 'select', optionsSource: 'classes' },
      { key: 'month', label: 'Attendance Month (YYYY-MM)', type: 'month' },
    ],
  },
  {
    key: 'combined-admission-first-fee',
    pageNumber: 46,
    module: 'Combined',
    category: 'Executive',
    categoryKey: 'Executive',
    rbacModule: 'Students',
    rbacSubModule: 'reports',
    altRbacModule: 'Fee Management',
    altRbacSubModule: 'reports',
    title: 'Admission-to-First-Fee Conversion',
    purpose: 'Track inquiries through enrollment and first installment payment completion.',
    filterSchema: [
      { key: 'dateFrom', label: 'From Date', type: 'date' },
      { key: 'dateTo', label: 'To Date', type: 'date' },
      { key: 'programId', label: 'Program', type: 'select', optionsSource: 'programs' },
      { key: 'source', label: 'Inquiry Source', type: 'text' },
      {
        key: 'firstInstStatus',
        label: 'First Installment',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All' },
          { value: 'PAID', label: 'Paid' },
          { value: 'PENDING', label: 'Pending' },
        ],
      },
    ],
  },
  {
    key: 'combined-management-exceptions',
    pageNumber: 47,
    module: 'Combined',
    category: 'Executive',
    categoryKey: 'Executive',
    rbacModule: 'Executive Dashboard',
    rbacSubModule: '_root',
    title: 'Management Exceptions Queue',
    purpose: 'Actionable cross-module exception queue using non-sensitive record identifiers and report drill-downs.',
    filterSchema: [
      { key: 'dateFrom', label: 'From Date', type: 'date' },
      { key: 'dateTo', label: 'To Date', type: 'date' },
      { key: 'programId', label: 'Program', type: 'select', optionsSource: 'programs' },
      {
        key: 'severity',
        label: 'Severity',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All' },
          { value: 'HIGH', label: 'High' },
          { value: 'OVERDUE', label: 'Overdue' },
          { value: 'UNRESOLVED', label: 'Unresolved' },
        ],
      },
      { key: 'owner', label: 'Assigned Owner', type: 'text' },
    ],
  },
  {
    key: 'report-centre-audit-log',
    pageNumber: 48,
    module: 'Report Centre',
    category: 'Report Centre',
    categoryKey: 'Report Centre',
    rbacModule: 'Report Centre',
    rbacSubModule: 'audit-log',
    altRbacModule: 'Configuration',
    altRbacSubModule: 'logs',
    title: 'Report Centre Audit & Export Log',
    purpose: 'Track report views and PDF/Excel/Print exports without storing sensitive payloads.',
    filterSchema: [
      { key: 'dateFrom', label: 'From Date', type: 'date' },
      { key: 'dateTo', label: 'To Date', type: 'date' },
      { key: 'userName', label: 'User', type: 'text' },
      { key: 'reportModule', label: 'Report Module', type: 'text' },
      {
        key: 'format',
        label: 'Format',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All' },
          { value: 'PDF', label: 'PDF' },
          { value: 'EXCEL', label: 'Excel' },
          { value: 'PRINT', label: 'Print' },
          { value: 'VIEW', label: 'View' },
        ],
      },
    ],
  },
];

const HANDLERS = {
  'front-office-visitor-inquiry': buildFrontOfficeVisitorInquiry,
  'complaints-resolution-tracker': buildComplaintsResolutionTracker,
  'complaints-staff-report': buildStaffComplaintReport,
  'complaints-student-report': buildStudentComplaintReport,
  'complaints-resolution-rate': buildComplaintResolutionRate,
  'boarding-hostel-occupancy': buildBoardingHostelOccupancy,
  'inventory-stock-on-hand': buildInventoryStockOnHand,
  'inventory-purchase-grn': buildInventoryPurchaseGrn,
  'executive-monthly-overview': buildExecutiveMonthlyOverview,
  'combined-student-risk-watchlist': buildStudentRiskWatchlist,
  'combined-class-health': buildCombinedClassHealth,
  'combined-admission-first-fee': buildAdmissionFirstFee,
  'combined-management-exceptions': buildManagementExceptions,
  'report-centre-audit-log': buildReportCentreAuditLog,
};

const ACTIONS = {
  'update-complaint-sla': updateComplaintSlaAction,
  'record-stock-movement': recordStockMovementAction,
  'create-purchase-order': createPurchaseOrderAction,
  'update-po-grn': updatePoGrnAction,
};

module.exports = {
  CATALOG,
  HANDLERS,
  ACTIONS,
  buildFrontOfficeVisitorInquiry,
  buildComplaintsResolutionTracker,
  buildStaffComplaintReport,
  buildStudentComplaintReport,
  buildComplaintResolutionRate,
  buildBoardingHostelOccupancy,
  buildInventoryStockOnHand,
  buildInventoryPurchaseGrn,
  buildExecutiveMonthlyOverview,
  buildStudentRiskWatchlist,
  buildCombinedClassHealth,
  buildAdmissionFirstFee,
  buildManagementExceptions,
  buildReportCentreAuditLog,
};
