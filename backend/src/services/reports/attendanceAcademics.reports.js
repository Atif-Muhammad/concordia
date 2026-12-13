const mongoose = require('mongoose');
const {
  Attendance,
  Student,
  Program,
  Class,
  Section,
  Subject,
  SubjectClassMapping,
  TeacherMapping,
  SyllabusPlan,
  Staff,
  ActivityLog,
  User,
  GuardianContact,
} = require('../../models');
const { ACTIVE_STUDENT_FILTER, isStudentActive } = require('../../utils/studentStatus');
const { loadCalendar, sessionForDate } = require('../workingDays');
const { httpError, resyncFines } = require('../studentLeaves');
const { STATUS, STUDENT_STATUSES, tally } = require('../../utils/attendanceStatus');
const { hasPermission } = require('../../middlewares/rbac');
const { loadStudentsAndRecords: loadForReport, placedNames, recordsByStudentDate, loadClassTeachers, loadMarkerNames } = require('../attendanceReportData');

// The template reports filter by program / class / section (records are not limited by session)
// The template reports filter by program / class / section, and by session when the report has a session filter
const loadStudentsAndRecords = (query, from, to) => loadForReport({
  programId: query.programId,
  classId: query.classId,
  sectionId: query.sectionId,
  sessionId: query.sessionId && !['all', '*'].includes(query.sessionId) ? query.sessionId : undefined,
}, from, to);
const {
  parseMulti,
  applyMultiIdFilter,
  applyMultiStringFilter,
  matchesMultiValue,
  parseBooleanFlag,
  toObjectIds,
  resolveSession,
  formatNum,
  formatPct,
  pctValue,
  formatDate,
  fullName,
} = require('./reportHelpers');

// ---------------------------------------------------------------------------
// Shared Date, Calendar & Attendance Helpers (ponytail: single calendar helper)
// ---------------------------------------------------------------------------

function extractId(val) {
  if (!val) return '';
  if (typeof val === 'object') return String(val._id || val.id || '');
  return String(val);
}

function getReqUser(ctx) {
  if (!ctx) return null;
  if (ctx.reqUser !== undefined) return ctx.reqUser;
  return ctx.id || ctx._id ? ctx : null;
}

// Dates and times are Pakistan time (the school's), whatever the server's time zone
const PKT_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' });
const PKT_TIME = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Karachi', hour: 'numeric', minute: '2-digit', hour12: true });
function todayYmd() {
  return PKT_DATE.format(new Date());
}
const timePkt = (d) => PKT_TIME.format(new Date(d));

function normalizeYmd(input, fallback = todayYmd()) {
  if (!input) return fallback;
  const str = String(input).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(str) ? str : fallback;
}

/** Status counts for a cell, one per line: "P = 12\nA = 3" (zero counts left out), or '—' when nothing was counted. */
const countsCell = (t) => {
  const parts = [['P', t.present], ['A', t.absent], ['LV', t.leave], ['SL', t.shortLeave]].filter(([, n]) => n > 0);
  return parts.length ? parts.map(([c, n]) => `${c} = ${n}`).join('\n') : '—';
};
const countsLine = (t) => `P = ${t.present}, A = ${t.absent}, LV = ${t.leave}, SL = ${t.shortLeave}`;

const DAY_CODE = { PRESENT: 'P', LATE: 'L', HALF_DAY: 'HF', ABSENT: 'A', LEAVE: 'LV', SHORT_LEAVE: 'SL' };
const CODES_TEXT = 'P=Present, L=Late, A=Absent, LV=Leave, SL=Short leave, H=Holiday, S=Class holiday, —=Not marked';
const RATE_TEXT = 'Attendance % = Present ÷ (Present + Absent + Leave); short leave, holidays and unmarked days are not counted';
const pctText = (rate) => (rate === null ? '—' : `${rate.toFixed(1)}%`);

// ---------------------------------------------------------------------------
// 10. Page 28 — Daily Student Attendance
// ---------------------------------------------------------------------------

async function buildDailyStudentAttendance(query = {}) {
  const targetDate = normalizeYmd(query.asOfDate, todayYmd());
  const [{ students, records }, cal] = await Promise.all([
    loadStudentsAndRecords(query, targetDate, targetDate),
    loadCalendar(targetDate, targetDate),
  ]);
  const recMap = recordsByStudentDate(records);
  const [names, classTeacherOf, markedByName] = await Promise.all([
    placedNames(students),
    loadClassTeachers(students.map(s => s.reportClassId)),
    loadMarkerNames(records),
  ]);

  const counted = [];
  let offCount = 0;
  const allRows = students.map(s => {
    const sId = String(s._id);
    const off = cal.offDay(targetDate, s.reportClassId, s.reportSectionId); // a holiday beats any marking
    const rec = off ? null : recMap.get(sId)?.get(targetDate);
    let status = 'UNMARKED';
    if (off) { status = off.kind === 'holiday' ? 'HOLIDAY' : 'SKIP'; offCount += 1; }
    else if (rec?.status) { status = rec.status; counted.push(rec.status); }
    else counted.push(null);

    const className = names.className(s) || s.classId?.name || '—';
    const sectionName = s.movedOut ? names.sectionName(s) : s.sectionId?.name;
    return {
      student: [`${s.rollNumber || '—'}${s.movedOut ? ' (moved)' : ''}`, fullName(s) || 'Student', `S/D of ${s.fatherOrguardian || s.parentOrGuardianName || '—'}`].join('\n'),
      placement: [s.programId?.name || '—', [className, sectionName].filter(Boolean).join(' · ')].join('\n'),
      status,
      note: off ? off.title : rec?.leaveId ? 'Approved leave' : (rec?.notes || ''),
      markedBy: rec ? (markedByName(rec) || 'Not recorded') : '—',
      markedAt: rec?.markedAt ? timePkt(rec.markedAt) : '—',
      classTeacher: classTeacherOf(s.reportClassId, s.reportSectionId) || 'Not assigned',
      actionContext: {
        studentId: sId,
        classId: s.reportClassId,
        sectionId: s.reportSectionId,
        date: targetDate,
        newStatus: STUDENT_STATUSES.includes(status) ? status : 'PRESENT',
      },
      _meta: {
        studentId: sId,
        date: targetDate,
        attendanceId: rec ? String(rec._id) : null,
        correctionPending: Boolean(rec?.correctionPending),
        correctionCount: Array.isArray(rec?.correctionAudit) ? rec.correctionAudit.length : 0,
      },
      // An off day, or a day from an approved leave (change it by editing / cancelling the leave), is not edited here
      ...(off || rec?.leaveId ? { disabledActions: ['correct-attendance'] } : {}),
    };
  });
  const t = tally(counted);

  const statusValues = parseMulti(query.status).map(s => s.trim().toUpperCase()).filter(s => s && s !== 'ALL');
  const rows = statusValues.length === 0 ? allRows : allRows.filter(r => statusValues.includes(r.status) || (statusValues.includes('HOLIDAY') && r.status === 'SKIP'));

  return {
    selectedFilters: [
      { label: 'Date', value: formatDate(targetDate) },
      ...(statusValues.length > 0 ? [{ label: 'Status', value: statusValues.join(', ') }] : []),
    ],
    kpis: [
      { label: 'Students', value: formatNum(students.length) },
      { label: 'Present', value: formatNum(t.present), tone: 'success' },
      { label: 'Absent', value: formatNum(t.absent), tone: t.absent > 0 ? 'danger' : 'default' },
      { label: 'Leave', value: formatNum(t.leave) },
      { label: 'Short leave', value: formatNum(t.shortLeave) },
      { label: 'Not marked', value: formatNum(t.unmarked), tone: t.unmarked > 0 ? 'warning' : 'default' },
      { label: 'On holiday', value: formatNum(offCount) },
      { label: 'Attendance %', value: pctText(t.rate), tone: 'info' },
    ],
    columns: [
      { key: 'student', label: 'Student (Roll no. / Name / Father)', align: 'left' },
      { key: 'placement', label: 'Program / Class / Section', align: 'left' },
      { key: 'status', label: 'Status', align: 'center' },
      { key: 'note', label: 'Note', align: 'left' },
      { key: 'markedBy', label: 'Marked by', align: 'left' },
      { key: 'markedAt', label: 'Marked at', align: 'left' },
      { key: 'classTeacher', label: 'Class teacher', align: 'left' },
    ],
    rows,
    totalsRow: null,
    insight: {
      severity: t.unmarked > 0 || t.absent > 0 ? 'warning' : 'success',
      message: `${formatDate(targetDate)}: ${t.present} present, ${t.absent} absent, ${t.leave} on leave, ${t.shortLeave} short leave, ${t.unmarked} not marked, ${offCount} on holiday (${students.length} students). ${RATE_TEXT}.`,
    },
  };
}

// ---------------------------------------------------------------------------
// 11. Page 29 — Monthly Student Attendance Register
// ---------------------------------------------------------------------------

async function buildMonthlyRegister(query = {}) {
  const today = todayYmd();
  const targetMonth = /^\d{4}-\d{2}$/.test(String(query.month || '')) ? String(query.month) : today.slice(0, 7);
  const [year, monthNum] = targetMonth.split('-').map(Number);
  const daysInMonth = new Date(year, monthNum, 0).getDate();
  const startStr = `${targetMonth}-01`;
  const endStr = `${targetMonth}-${String(daysInMonth).padStart(2, '0')}`;
  const belowRaw = query.belowPct === undefined || query.belowPct === '' ? null : Number(query.belowPct);
  const belowPct = Number.isFinite(belowRaw) ? Math.max(0, Math.min(100, belowRaw)) : null;

  const [{ students, records }, cal] = await Promise.all([
    loadStudentsAndRecords(query, startStr, endStr),
    loadCalendar(startStr, endStr),
  ]);
  const recMap = recordsByStudentDate(records);

  const days = [];
  for (let d = 1; d <= daysInMonth; d++) days.push({ d, dStr: `${targetMonth}-${String(d).padStart(2, '0')}` });
  // A working day: on or before today, and not off for at least one student of the register
  const workingDays = days.filter(({ dStr }) =>
    dStr <= today && students.some(s => !cal.offDay(dStr, s.reportClassId, s.reportSectionId))).length;

  const allRows = students.map(s => {
    const sRecs = recMap.get(String(s._id)) || new Map();
    const statuses = [];
    const dayStatus = {};
    const row = { rollNumber: s.rollNumber || '—', studentName: `${fullName(s) || 'Student'}${s.movedOut ? ' (moved)' : ''}` };
    days.forEach(({ d, dStr }) => {
      const off = cal.offDay(dStr, s.reportClassId, s.reportSectionId); // a holiday beats any marking
      const st = off ? null : sRecs.get(dStr)?.status;
      if (off) row[`day_${d}`] = off.kind === 'holiday' ? 'H' : 'S';
      else if (st && DAY_CODE[st]) { row[`day_${d}`] = DAY_CODE[st]; statuses.push(st); dayStatus[d] = st; }
      else row[`day_${d}`] = '—';
    });
    const t = tally(statuses);
    return {
      ...row,
      presentCount: t.present,
      absentCount: t.absent,
      leaveCount: t.leave,
      shortLeaveCount: t.shortLeave,
      attendancePct: pctText(t.rate),
      _rate: t.rate,
      _dayStatus: dayStatus,
      ...(belowPct !== null && t.rate !== null && t.rate < belowPct ? { _tone: 'danger' } : {}),
    };
  });
  // "Below X%": students whose % this month is under X (students with no counted day have no % and are left out)
  const rows = belowPct === null ? allRows : allRows.filter(r => r._rate !== null && r._rate < belowPct);
  const noRate = allRows.filter(r => r._rate === null).length;

  // Totals of the students shown: per day (P / A / LV / SL) and for the month
  const total = tally(rows.flatMap(r => Object.values(r._dayStatus)));
  const totalsRow = rows.length ? { rollNumber: 'Total', studentName: `${rows.length} student(s)` } : null;
  if (totalsRow) {
    days.forEach(({ d }) => {
      totalsRow[`day_${d}`] = countsCell(tally(rows.map(r => r._dayStatus[d]).filter(Boolean)));
    });
    Object.assign(totalsRow, {
      presentCount: total.present,
      absentCount: total.absent,
      leaveCount: total.leave,
      shortLeaveCount: total.shortLeave,
      attendancePct: pctText(total.rate),
    });
  }
  const below75 = allRows.filter(r => r._rate !== null && r._rate < 75).length;
  const classRate = tally(allRows.flatMap(r => Object.values(r._dayStatus))).rate;

  return {
    selectedFilters: [
      { label: 'Month', value: targetMonth },
      ...(belowPct !== null ? [{ label: 'Attendance below', value: `${belowPct}%` }] : []),
    ],
    kpis: [
      { label: 'Students', value: belowPct === null ? formatNum(allRows.length) : `${formatNum(rows.length)} of ${formatNum(allRows.length)}` },
      { label: 'Working days', value: formatNum(workingDays), tone: 'info' },
      { label: 'Class average %', value: pctText(classRate), tone: 'success' },
      { label: 'Below 75%', value: formatNum(below75), tone: below75 > 0 ? 'warning' : 'default' },
      { label: 'Status counts', value: countsLine(total) },
    ],
    columns: [
      { key: 'rollNumber', label: 'Roll no.', align: 'left' },
      { key: 'studentName', label: 'Student', align: 'left' },
      ...days.map(({ d }) => ({ key: `day_${d}`, label: String(d), align: 'center', totalsAlign: 'right' })),
      { key: 'presentCount', label: 'P', align: 'right' },
      { key: 'absentCount', label: 'A', align: 'right' },
      { key: 'leaveCount', label: 'LV', align: 'right' },
      { key: 'shortLeaveCount', label: 'SL', align: 'right' },
      { key: 'attendancePct', label: '%', align: 'right' },
    ],
    rows: rows.map(({ _rate, _dayStatus, ...r }) => r),
    totalsRow,
    insight: {
      severity: below75 > 0 ? 'warning' : 'info',
      message: `Register for ${targetMonth}: ${workingDays} working day(s) up to today (holidays and class holidays are off; no weekday is off by itself). Codes: ${CODES_TEXT}. ${RATE_TEXT}.${belowPct !== null ? ` Showing ${rows.length} student(s) below ${belowPct}%${noRate ? `; ${noRate} with no counted day this month are not included` : ''}.` : ''}`,
    },
  };
}

// ---------------------------------------------------------------------------
// Institute-wide yearly attendance: every student, one cell per month (Jan–Dec) with their status counts
// ---------------------------------------------------------------------------

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

async function buildInstituteYearlyAttendance(query = {}) {
  const thisYear = todayYmd().slice(0, 4);
  const year = /^\d{4}$/.test(String(query.year || '')) ? String(query.year) : thisYear;
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;

  const [{ students, records }, cal] = await Promise.all([
    loadStudentsAndRecords(query, from, to),
    loadCalendar(from, to),
  ]);
  const recMap = recordsByStudentDate(records);
  const names = await placedNames(students);

  const placementOf = (s) => {
    const className = names.className(s) || s.classId?.name || '—';
    const sectionName = s.movedOut ? names.sectionName(s) : s.sectionId?.name;
    return { program: s.programId?.name || '—', classLine: [className, sectionName].filter(Boolean).join(' · ') };
  };
  const ordered = [...students].sort((a, b) => {
    const pa = placementOf(a);
    const pb = placementOf(b);
    return pa.program.localeCompare(pb.program) || pa.classLine.localeCompare(pb.classLine)
      || String(a.rollNumber || '').localeCompare(String(b.rollNumber || ''), undefined, { numeric: true });
  });

  const monthStatuses = Array.from({ length: 12 }, () => []); // for the totals row
  const yearStatuses = [];
  const rows = ordered.map(s => {
    const byMonth = Array.from({ length: 12 }, () => []);
    (recMap.get(String(s._id)) || new Map()).forEach((rec, dStr) => {
      if (cal.offDay(dStr, s.reportClassId, s.reportSectionId)) return; // a holiday beats any marking
      byMonth[Number(dStr.slice(5, 7)) - 1].push(rec.status);
    });
    const p = placementOf(s);
    const row = {
      placement: `${p.program}\n${p.classLine}`,
      student: [`${s.rollNumber || '—'}${s.movedOut ? ' (moved)' : ''}`, fullName(s) || 'Student', `S/D of ${s.fatherOrguardian || s.parentOrGuardianName || '—'}`].join('\n'),
    };
    byMonth.forEach((list, i) => {
      row[`m_${i + 1}`] = countsCell(tally(list));
      monthStatuses[i].push(...list);
    });
    const all = byMonth.flat();
    yearStatuses.push(...all);
    const t = tally(all);
    row.total = countsCell(t);
    row.attendancePct = pctText(t.rate);
    if (t.rate !== null && t.rate < 75) row._tone = 'danger';
    return row;
  });

  const yearTotal = tally(yearStatuses);
  const totalsRow = rows.length
    ? {
        placement: 'Total',
        student: `${rows.length} student(s)`,
        ...Object.fromEntries(monthStatuses.map((list, i) => [`m_${i + 1}`, countsCell(tally(list))])),
        total: countsCell(yearTotal),
        attendancePct: pctText(yearTotal.rate),
      }
    : null;
  const below75 = rows.filter(r => r._tone === 'danger').length;

  return {
    selectedFilters: [{ label: 'Year', value: year }],
    kpis: [
      { label: 'Students', value: formatNum(rows.length) },
      { label: 'Present', value: formatNum(yearTotal.present), tone: 'success' },
      { label: 'Absent', value: formatNum(yearTotal.absent), tone: 'danger' },
      { label: 'Leave', value: formatNum(yearTotal.leave) },
      { label: 'Short leave', value: formatNum(yearTotal.shortLeave) },
      { label: 'Institute %', value: pctText(yearTotal.rate), tone: 'info' },
      { label: 'Below 75%', value: formatNum(below75), tone: below75 > 0 ? 'warning' : 'default' },
    ],
    columns: [
      { key: 'placement', label: 'Program / Class', align: 'left' },
      { key: 'student', label: 'Student (Roll no. / Name / Father)', align: 'left' },
      ...MONTH_LABELS.map((label, i) => ({ key: `m_${i + 1}`, label, align: 'right' })),
      { key: 'total', label: 'Year', align: 'right' },
      { key: 'attendancePct', label: '%', align: 'right' },
    ],
    rows,
    totalsRow,
    insight: {
      severity: below75 > 0 ? 'warning' : 'info',
      message: `Attendance for ${year}, all students in the filter. Each month shows that student's counts: P = Present (incl. late / half day), A = Absent, LV = Leave, SL = Short leave; a month with nothing counted shows —. Holidays and class holidays are not counted. ${RATE_TEXT}.`,
    },
  };
}

// ---------------------------------------------------------------------------
// 12. Page 30 — Low Attendance & Shortage List
// ---------------------------------------------------------------------------

const LEAVE_MODES = {
  COUNT_AS_ABSENT: 'Leave lowers the % (standard): Present ÷ (Present + Absent + Leave)',
  EXCLUDE_LEAVE: 'Leave not counted: Present ÷ (Present + Absent)',
  COUNT_AS_PRESENT: 'Leave counted as attended: (Present + Leave) ÷ (Present + Absent + Leave)',
};

const CONTACT_LABEL = { CONTACTED: 'Contacted', NO_RESPONSE: 'No response', RESOLVED: 'Resolved' };

async function buildLowAttendanceShortage(query = {}, ctx = {}) {
  const sessionCtx = ctx?.sessionCtx || (await resolveSession(query.sessionId));
  const endDate = normalizeYmd(query.asOfDate, todayYmd());
  const sessionStart = sessionCtx?.sessionDoc?.startDate
    ? normalizeYmd(
        sessionCtx.sessionDoc.startDate instanceof Date
          ? sessionCtx.sessionDoc.startDate.toISOString()
          : sessionCtx.sessionDoc.startDate,
        `${endDate.slice(0, 4)}-01-01`
      )
    : `${endDate.slice(0, 4)}-01-01`;
  const startDate = sessionStart <= endDate ? sessionStart : `${endDate.slice(0, 4)}-01-01`;

  const parsedThreshold = Number(query.threshold ?? 75);
  const threshold = Number.isFinite(parsedThreshold) ? Math.max(0, Math.min(100, parsedThreshold)) : 75;
  const requestedMode = String(query.leaveMode || '').toUpperCase();
  const leaveMode = LEAVE_MODES[requestedMode] ? requestedMode : 'COUNT_AS_ABSENT';

  const [{ students, records }, cal] = await Promise.all([
    loadStudentsAndRecords(query, startDate, endDate),
    loadCalendar(startDate, endDate),
  ]);
  const recMap = recordsByStudentDate(records);
  const correctionsPendingCount = records.filter(r => r.correctionPending).length;

  const shortageRows = [];
  students.forEach(s => {
    const counted = [];
    (recMap.get(String(s._id)) || new Map()).forEach((rec, dStr) => {
      if (cal.offDay(dStr, s.reportClassId, s.reportSectionId)) return; // a holiday beats any marking
      counted.push(rec.status);
    });
    const t = tally(counted);

    const num = leaveMode === 'COUNT_AS_PRESENT' ? t.present + t.leave : t.present;
    const den = leaveMode === 'EXCLUDE_LEAVE' ? t.present + t.absent : t.present + t.absent + t.leave;
    if (den <= 0) return;
    const pct = (num / den) * 100;
    if (pct >= threshold) return;

    shortageRows.push({
      studentName: [`${s.rollNumber || '—'}${s.movedOut ? ' (moved)' : ''}`, fullName(s) || 'Student'].join('\n'),
      guardian: [s.fatherOrguardian || s.parentOrGuardianName || '—', s.parentOrGuardianPhone || 'No phone'].join('\n'),
      programName: s.programId?.name || '—',
      workingDays: den,
      present: t.present,
      absent: t.absent,
      leave: t.leave,
      shortLeave: t.shortLeave,
      attendancePct: `${pct.toFixed(1)}%`,
      alert: pct < Math.max(0, threshold - 25) ? 'Critical Shortage' : pct < Math.max(0, threshold - 10) ? 'High Risk' : 'Below Threshold',
      _tone: 'danger',
      _pct: pct,
      _studentId: s._id,
      actionContext: { studentId: String(s._id), attendancePct: Math.round(pct * 10) / 10, status: 'CONTACTED' },
    });
  });
  shortageRows.sort((a, b) => a._pct - b._pct);

  // Guardian contact log (newest first): the latest one on the row, the full history in the row's dialog
  const contacts = shortageRows.length
    ? await GuardianContact.find({ studentId: { $in: shortageRows.map(r => r._studentId) } }).sort({ createdAt: -1 }).lean()
    : [];
  const byStudent = new Map();
  contacts.forEach(c => {
    const k = String(c.studentId);
    if (!byStudent.has(k)) byStudent.set(k, []);
    byStudent.get(k).push(c);
  });
  const contactCounts = { none: 0, CONTACTED: 0, NO_RESPONSE: 0, RESOLVED: 0 };
  shortageRows.forEach(r => {
    const list = byStudent.get(String(r._studentId)) || [];
    const last = list[0];
    contactCounts[last ? last.status : 'none'] += 1;
    r.lastContact = last
      ? [CONTACT_LABEL[last.status], `${formatDate(PKT_DATE.format(new Date(last.createdAt)))} ${timePkt(last.createdAt)}`, last.contactedByName || ''].filter(Boolean).join('\n')
      : 'Not contacted';
    r.dialog = {
      title: `Guardian contact log — ${r.studentName.split('\n')[1]}`,
      columns: [
        { key: 'when', label: 'When' },
        { key: 'status', label: 'Status' },
        { key: 'pct', label: 'Attendance % then', align: 'right' },
        { key: 'note', label: 'Note' },
        { key: 'by', label: 'Logged by' },
      ],
      rows: list.map(c => ({
        when: `${formatDate(PKT_DATE.format(new Date(c.createdAt)))} ${timePkt(c.createdAt)}`,
        status: CONTACT_LABEL[c.status],
        pct: c.attendancePct === null ? '—' : `${c.attendancePct}%`,
        note: c.note || '—',
        by: c.contactedByName || '—',
      })),
    };
    delete r._studentId;
  });

  return {
    selectedFilters: [
      { label: 'As of Date', value: formatDate(endDate) },
      { label: 'Threshold', value: `${threshold}%` },
      { label: 'Leave Rule', value: leaveMode },
    ],
    kpis: [
      { label: 'Students below threshold', value: formatNum(shortageRows.length), tone: shortageRows.length > 0 ? 'danger' : 'success' },
      { label: 'Configured threshold', value: `${threshold}%` },
      { label: 'Guardian not contacted', value: formatNum(contactCounts.none), tone: contactCounts.none > 0 ? 'warning' : 'default' },
      { label: 'Guardian contact results', value: `Contacted = ${contactCounts.CONTACTED}, No response = ${contactCounts.NO_RESPONSE}, Resolved = ${contactCounts.RESOLVED}` },
      { label: 'Attendance corrections pending', value: formatNum(correctionsPendingCount), tone: correctionsPendingCount > 0 ? 'warning' : 'default' },
    ],
    columns: [
      { key: 'studentName', label: 'Student (Roll no. / Name)', align: 'left' },
      { key: 'guardian', label: 'Guardian / Phone', align: 'left' },
      { key: 'programName', label: 'Program', align: 'left' },
      { key: 'workingDays', label: 'Days counted', align: 'right' },
      { key: 'present', label: 'Present', align: 'right' },
      { key: 'absent', label: 'Absent', align: 'right' },
      { key: 'leave', label: 'Leave', align: 'right' },
      { key: 'shortLeave', label: 'Short leave', align: 'right' },
      { key: 'attendancePct', label: 'Attendance %', align: 'right' },
      { key: 'alert', label: 'Alert', align: 'center' },
      { key: 'lastContact', label: 'Last guardian contact', align: 'left' },
    ],
    rows: shortageRows,
    totalsRow: null,
    insight: {
      severity: shortageRows.length > 0 ? 'warning' : 'success',
      message: `Evaluated attendance from ${formatDate(startDate)} to ${formatDate(endDate)}; holidays, class holidays, short leave and unmarked days are not counted. Rule applied — ${LEAVE_MODES[leaveMode]}.`,
    },
  };
}

// ---------------------------------------------------------------------------
// 13. Page 31 — Syllabus Coverage & Lesson Progress
// ---------------------------------------------------------------------------

async function buildSyllabusCoverage(query = {}, ctx = {}) {
  const sessionCtx = ctx?.sessionCtx || (await resolveSession(query.sessionId));
  const isAllSessions = query.sessionId === 'all' || query.sessionId === '*';
  const explicitSession = !isAllSessions && query.sessionId && mongoose.Types.ObjectId.isValid(query.sessionId)
    ? new mongoose.Types.ObjectId(query.sessionId)
    : null;
  const effectiveSessionObjId = isAllSessions ? null : (explicitSession || sessionCtx?.sessionObjId || null);

  const planFilter = {};
  if (effectiveSessionObjId) planFilter.sessionId = effectiveSessionObjId;
  applyMultiIdFilter(planFilter, 'programId', query.programId);
  applyMultiIdFilter(planFilter, 'classId', query.classId);
  applyMultiIdFilter(planFilter, 'subjectId', query.subjectId);
  applyMultiIdFilter(planFilter, 'teacherId', query.teacherId);
  applyMultiStringFilter(planFilter, 'term', query.term);

  const plans = await SyllabusPlan.find(planFilter)
    .populate('programId', 'name code')
    .populate('classId', 'name programId')
    .populate('subjectId', 'name code')
    .populate('teacherId', 'name staffId')
    .lean();

  // Build fallback list from SubjectClassMapping + TeacherMapping for unconfigured subjects
  const classFilter = {};
  applyMultiIdFilter(classFilter, '_id', query.classId);
  applyMultiIdFilter(classFilter, 'programId', query.programId);
  const classes = await Class.find(classFilter).populate('programId', 'name code').lean();
  const classMap = new Map(classes.map(c => [String(c._id), c]));
  const classIds = classes.map(c => c._id);

  const sessionOrNull = effectiveSessionObjId
    ? { $or: [{ sessionId: effectiveSessionObjId }, { sessionId: null }, { sessionId: { $exists: false } }] }
    : {};

  const scmFilter = { classId: { $in: classIds }, ...sessionOrNull };
  const tmFilter = { classId: { $in: classIds }, mappingType: 'SUBJECT', subjectId: { $ne: null }, ...sessionOrNull };

  const [scms, tMappings] = classIds.length
    ? await Promise.all([
        SubjectClassMapping.find(scmFilter).populate('subjects.subjectId', 'name code').populate('subjectIds', 'name code').lean(),
        TeacherMapping.find(tmFilter).populate('teacherId', 'name staffId').populate('subjectId', 'name code').lean(),
      ])
    : [[], []];

  const teacherByClassSub = new Map();
  tMappings.forEach(tm => {
    const cId = extractId(tm.classId);
    const sId = extractId(tm.subjectId);
    if (!cId || !sId || !tm.teacherId) return;
    const key = `${cId}_${sId}`;
    if (!teacherByClassSub.has(key)) teacherByClassSub.set(key, []);
    teacherByClassSub.get(key).push({
      id: extractId(tm.teacherId),
      name: tm.teacherId.name || 'Teacher',
    });
  });

  const today = todayYmd();
  const configuredKeys = new Set();
  const rows = [];
  let totalPlanned = 0;
  let totalCompleted = 0;
  let onTrackCount = 0;
  let behindCount = 0;
  let lessonsPendingCount = 0;
  let unconfiguredCount = 0;

  plans.forEach(plan => {
    const cId = extractId(plan.classId);
    const sId = extractId(plan.subjectId);
    configuredKeys.add(`${cId}_${sId}`);
    const topics = Array.isArray(plan.topics) ? plan.topics : [];
    const plannedTopics = topics.length;
    const completedTopics = topics.filter(t => t.completed).length;
    const coverageNum = plannedTopics > 0 ? (completedTopics / plannedTopics) * 100 : 0;
    const pendingInPlan = topics.filter(t => !t.completed && (!t.plannedDate || t.plannedDate <= today)).length;
    lessonsPendingCount += pendingInPlan;

    let status = '0 topics configured';
    if (plannedTopics === 0) {
      unconfiguredCount += 1;
      behindCount += 1;
    } else if (coverageNum >= 70) {
      status = 'On Track';
      onTrackCount += 1;
    } else {
      status = 'Behind Plan';
      behindCount += 1;
    }

    totalPlanned += plannedTopics;
    totalCompleted += completedTopics;

    const mappedTeachers = teacherByClassSub.get(`${cId}_${sId}`) || [];
    const teacherName = plan.teacherId?.name || mappedTeachers[0]?.name || 'Unassigned';
    const nextTopic = topics.find(t => !t.completed) || topics[0] || null;

    rows.push({
      programName: plan.programId?.name || 'Program',
      className: plan.classId?.name || 'Class',
      subjectName: plan.subjectId?.name || 'Subject',
      teacherName,
      plannedTopics,
      completedTopics,
      coveragePct: `${coverageNum.toFixed(1)}%`,
      status,
      _coverageNum: coverageNum,
      actionContext: {
        planId: String(plan._id),
        sessionId: extractId(plan.sessionId),
        programId: extractId(plan.programId),
        classId: cId,
        subjectId: sId,
        teacherId: extractId(plan.teacherId) || mappedTeachers[0]?.id || '',
        term: plan.term || 'Full Year',
        nextTopicId: nextTopic?._id ? String(nextTopic._id) : '',
        completed: nextTopic ? String(!nextTopic.completed) : 'true',
      },
      disabledActions: topics.length === 0 ? ['toggle-topic-status'] : [],
      _meta: {
        planId: String(plan._id),
        sessionId: extractId(plan.sessionId),
        programId: extractId(plan.programId),
        classId: cId,
        subjectId: sId,
        teacherId: extractId(plan.teacherId) || mappedTeachers[0]?.id || '',
        term: plan.term || 'Full Year',
        topics,
      },
    });
  });

  // Fallback for SubjectClassMapping / TeacherMapping subjects with no SyllabusPlan yet
  const termValues = parseMulti(query.term).filter(t => !/^all$/i.test(t));
  const shouldIncludeFallbacks = termValues.length === 0 || termValues.some(t => /^full\s*year$/i.test(t));
  if (shouldIncludeFallbacks) {
    const subFilterSet = new Set(toObjectIds(query.subjectId).map(String));
    const teacherFilterSet = new Set(toObjectIds(query.teacherId).map(String));

    const candidatePairs = new Map();
    scms.forEach(scm => {
      const cId = extractId(scm.classId);
      const list = Array.isArray(scm.subjects) && scm.subjects.length
        ? scm.subjects.map(x => x.subjectId).filter(Boolean)
        : (scm.subjectIds || []);
      list.forEach(sub => {
        const sId = extractId(sub);
        if (cId && sId) candidatePairs.set(`${cId}_${sId}`, { cId, sId, subName: sub?.name || 'Subject' });
      });
    });
    tMappings.forEach(tm => {
      const cId = extractId(tm.classId);
      const sId = extractId(tm.subjectId);
      if (cId && sId && !candidatePairs.has(`${cId}_${sId}`)) {
        candidatePairs.set(`${cId}_${sId}`, { cId, sId, subName: tm.subjectId?.name || 'Subject' });
      }
    });

    candidatePairs.forEach(({ cId, sId, subName }, key) => {
      if (configuredKeys.has(key)) return;
      if (subFilterSet.size > 0 && !subFilterSet.has(sId)) return;
      const mappedTeachers = teacherByClassSub.get(key) || [];
      if (teacherFilterSet.size > 0 && !mappedTeachers.some(t => teacherFilterSet.has(t.id))) return;

      const cls = classMap.get(cId);
      unconfiguredCount += 1;
      behindCount += 1;

      rows.push({
        programName: cls?.programId?.name || 'Program',
        className: cls?.name || 'Class',
        subjectName: subName,
        teacherName: mappedTeachers.map(t => t.name).join(', ') || 'Unassigned',
        plannedTopics: 0,
        completedTopics: 0,
        coveragePct: '0.0%',
        status: '0 topics configured',
        _coverageNum: 0,
        actionContext: {
          planId: '',
          sessionId: effectiveSessionObjId ? String(effectiveSessionObjId) : '',
          programId: extractId(cls?.programId),
          classId: cId,
          subjectId: sId,
          teacherId: mappedTeachers[0]?.id || '',
          term: termValues.length ? termValues[0] : 'Full Year',
        },
        disabledActions: ['toggle-topic-status'],
        _meta: {
          planId: null,
          sessionId: effectiveSessionObjId ? String(effectiveSessionObjId) : '',
          programId: extractId(cls?.programId),
          classId: cId,
          subjectId: sId,
          teacherId: mappedTeachers[0]?.id || '',
          term: query.term && query.term !== 'ALL' ? query.term : 'Full Year',
          topics: [],
        },
      });
    });
  }

  rows.sort((a, b) =>
    `${a.programName}_${a.className}_${a.subjectName}`.localeCompare(`${b.programName}_${b.className}_${b.subjectName}`)
  );

  return {
    selectedFilters: [
      ...(effectiveSessionObjId && sessionCtx?.sessionLabel ? [{ label: 'Session', value: sessionCtx.sessionLabel }] : []),
      ...(query.term && query.term !== 'ALL' ? [{ label: 'Term', value: query.term }] : []),
    ],
    kpis: [
      { label: 'Average coverage %', value: formatPct(totalCompleted, totalPlanned), tone: 'info' },
      { label: 'Subjects on track (>= 70%)', value: formatNum(onTrackCount), tone: 'success' },
      { label: 'Behind plan (< 70%)', value: formatNum(behindCount), tone: behindCount > 0 ? 'warning' : 'default' },
      { label: 'Lessons pending update', value: formatNum(lessonsPendingCount), tone: lessonsPendingCount > 0 ? 'warning' : 'default' },
    ],
    columns: [
      { key: 'programName', label: 'Program', align: 'left' },
      { key: 'className', label: 'Class', align: 'left' },
      { key: 'subjectName', label: 'Subject', align: 'left' },
      { key: 'teacherName', label: 'Teacher', align: 'left' },
      { key: 'plannedTopics', label: 'Planned topics', align: 'right' },
      { key: 'completedTopics', label: 'Completed', align: 'right' },
      { key: 'coveragePct', label: 'Coverage', align: 'right' },
      { key: 'status', label: 'Status', align: 'center' },
    ],
    rows,
    totalsRow: rows.length
      ? {
          programName: 'Total',
          className: `${rows.length} subject(s)`,
          subjectName: '—',
          teacherName: '—',
          plannedTopics: totalPlanned,
          completedTopics: totalCompleted,
          coveragePct: formatPct(totalCompleted, totalPlanned),
          status: `${onTrackCount} On Track / ${behindCount} Behind`,
        }
      : null,
    insight: {
      severity: behindCount > 0 ? 'warning' : 'success',
      message: `${onTrackCount} subject(s) are on track (>= 70%), ${behindCount} below target${unconfiguredCount ? ` (including ${unconfiguredCount} with "0 topics configured" from subject/teacher mappings)` : ''}, and ${lessonsPendingCount} lesson(s) pending update.`,
    },
  };
}

// ---------------------------------------------------------------------------
// Inline Actions
// ---------------------------------------------------------------------------

async function correctAttendanceAction(payload = {}, ctx = {}) {
  const reqUser = getReqUser(ctx);
  const { studentId, newStatus, reason } = payload;
  const targetDate = normalizeYmd(payload.date, '');
  const normalizedStatus = String(newStatus || '').trim().toUpperCase();
  // Same statuses as the marking screen
  const allowedStatuses = STUDENT_STATUSES;

  if (!mongoose.Types.ObjectId.isValid(studentId) || !targetDate || !allowedStatuses.includes(normalizedStatus)) {
    const err = new Error('Valid studentId, date (YYYY-MM-DD), and newStatus are required');
    err.statusCode = 400;
    throw err;
  }

  // Changing attendance needs the marking permission, not only access to the report
  if (!reqUser || !(await hasPermission(reqUser, 'Attendance', 'mark', 'update'))) {
    throw httpError(403, 'You do not have permission to change attendance.');
  }

  const student = await Student.findById(studentId).lean();
  if (!student || !isStudentActive(student)) {
    const err = new Error('Active student not found');
    err.statusCode = 404;
    throw err;
  }

  // One record per student per day: always resolve by student + date, never by a client-sent id
  let doc = await Attendance.findOne({ studentId, date: targetDate, role: 'STUDENT' });
  if (doc?.leaveId) throw httpError(409, 'This day comes from an approved leave. Edit or cancel the leave instead.');
  const off = (await loadCalendar(targetDate, targetDate)).offDay(targetDate, student.classId, student.sectionId);
  if (off) throw httpError(400, `${targetDate} is a holiday (${off.title}). Attendance is not marked on holidays.`);

  // Who marks it: the user account and, for staff, their staff record (shown as "Marked by")
  const markerUser = reqUser?.id && mongoose.Types.ObjectId.isValid(reqUser.id) ? await User.findById(reqUser.id).select('name refId').lean() : null;
  const markedByStaffId = markerUser?.refId || null;
  const previousStatus = doc?.status || 'UNMARKED';
  const auditEntry = {
    previousStatus,
    newStatus: normalizedStatus,
    reason: String(reason || 'Corrected via Daily Attendance Report').trim(),
    correctedBy: reqUser?.id || null,
    correctedByName: reqUser?.name || reqUser?.email || 'Administrator',
    correctedAt: new Date(),
  };

  if (doc) {
    doc.status = normalizedStatus;
    doc.correctionPending = parseBooleanFlag(payload.correctionPending, false);
    doc.markedAt = new Date();
    doc.markedBy = reqUser?.id || null;
    doc.markedByStaffId = markedByStaffId;
    if (reason) doc.notes = String(reason).trim();
    doc.correctionAudit = [...(doc.correctionAudit || []), auditEntry];
    await doc.save();
  } else {
    doc = await Attendance.create({
      role: 'STUDENT',
      studentId: student._id,
      date: targetDate,
      status: normalizedStatus,
      leaveType: null,
      classId: payload.classId || student.classId,
      sectionId: payload.sectionId !== undefined ? payload.sectionId : (student.sectionId || null),
      sessionId: await sessionForDate(targetDate),
      notes: String(reason || '').trim(),
      markedBy: reqUser?.id || null,
      markedByStaffId,
      markedAt: new Date(),
      correctionPending: parseBooleanFlag(payload.correctionPending, false),
      correctionAudit: [auditEntry],
    });
  }

  await ActivityLog.create({
    userId: reqUser?.id || null,
    userName: auditEntry.correctedByName,
    userEmail: reqUser?.email || '',
    userRole: reqUser?.role || 'ADMIN',
    module: 'Attendance',
    subModule: 'Reports',
    action: 'CORRECT_ATTENDANCE',
    actionType: 'UPDATE',
    description: `Corrected attendance for ${fullName(student)} on ${targetDate}: ${previousStatus} -> ${normalizedStatus}`,
    endpoint: '/api/reports/attendance-daily-student/action',
    targetEntity: { entityType: 'Attendance', entityId: String(doc._id), name: fullName(student) },
    status: 'SUCCESS',
  }).catch(() => {});

  const warning = await resyncFines([student._id], [targetDate]);
  return { corrected: true, attendance: doc.toObject(), ...(warning ? { warning } : {}) };
}

/** Logs one contact with a student's parent / guardian about low attendance (with the time and who logged it). */
async function logGuardianContactAction(payload = {}, ctx = {}) {
  const reqUser = getReqUser(ctx);
  const { studentId } = payload;
  const status = String(payload.status || '').toUpperCase();
  if (!mongoose.Types.ObjectId.isValid(studentId)) throw httpError(400, 'Select a student.');
  if (!CONTACT_LABEL[status]) throw httpError(400, `Status must be one of: ${Object.values(CONTACT_LABEL).join(', ')}.`);
  const student = await Student.findById(studentId).select('_id').lean();
  if (!student) throw httpError(404, 'Student not found');
  const pct = Number(payload.attendancePct);
  const user = reqUser?.id && mongoose.Types.ObjectId.isValid(reqUser.id) ? await User.findById(reqUser.id).select('name').lean() : null;
  const doc = await GuardianContact.create({
    studentId,
    status,
    note: String(payload.note || '').trim(),
    attendancePct: Number.isFinite(pct) ? pct : null,
    contactedBy: user?._id || null,
    contactedByName: user?.name || reqUser?.name || '',
  });
  return { logged: true, contact: doc.toObject() };
}

async function upsertSyllabusTopicAction(payload = {}, ctx = {}) {
  const reqUser = getReqUser(ctx);
  const title = String(payload.title || '').trim();
  if (!title) {
    const err = new Error('Topic title is required');
    err.statusCode = 400;
    throw err;
  }

  let plan = null;
  if (payload.planId && mongoose.Types.ObjectId.isValid(payload.planId)) {
    plan = await SyllabusPlan.findById(payload.planId);
  }

  if (!plan) {
    const { classId, subjectId } = payload;
    if (!mongoose.Types.ObjectId.isValid(classId) || !mongoose.Types.ObjectId.isValid(subjectId)) {
      const err = new Error('Valid planId or (classId and subjectId) are required');
      err.statusCode = 400;
      throw err;
    }
    const sessionCtx = await resolveSession(payload.sessionId);
    const sessionObjId = mongoose.Types.ObjectId.isValid(payload.sessionId)
      ? new mongoose.Types.ObjectId(payload.sessionId)
      : sessionCtx.sessionObjId;
    if (!sessionObjId) {
      const err = new Error('An active academic session is required to create a syllabus plan');
      err.statusCode = 400;
      throw err;
    }

    let programId = payload.programId;
    if (!mongoose.Types.ObjectId.isValid(programId)) {
      const cls = await Class.findById(classId).select('programId').lean();
      programId = cls?.programId;
    }
    const term = String(payload.term || 'Full Year').trim() || 'Full Year';

    plan = await SyllabusPlan.findOne({ sessionId: sessionObjId, classId, subjectId, term });
    if (!plan) {
      plan = new SyllabusPlan({
        sessionId: sessionObjId,
        programId,
        classId,
        subjectId,
        teacherId: mongoose.Types.ObjectId.isValid(payload.teacherId) ? payload.teacherId : undefined,
        term,
        topics: [],
      });
    }
  }

  const actorName = reqUser?.name || reqUser?.email || 'Administrator';
  const isCompleted = parseBooleanFlag(payload.completed, false);
  if (payload.topicId && plan.topics.id(payload.topicId)) {
    const topic = plan.topics.id(payload.topicId);
    topic.title = title;
    if (payload.plannedDate !== undefined) topic.plannedDate = String(payload.plannedDate || '');
    if (payload.completed !== undefined) {
      topic.completed = isCompleted;
      topic.completedDate = isCompleted ? (payload.completedDate || todayYmd()) : '';
    }
    if (payload.delayReason !== undefined) topic.delayReason = String(payload.delayReason || '');
    topic.updatedByName = actorName;
    topic.updatedAt = new Date();
  } else {
    plan.topics.push({
      title,
      plannedDate: String(payload.plannedDate || ''),
      completed: isCompleted,
      completedDate: isCompleted ? (payload.completedDate || todayYmd()) : '',
      delayReason: String(payload.delayReason || ''),
      updatedByName: actorName,
      updatedAt: new Date(),
    });
  }

  if (mongoose.Types.ObjectId.isValid(payload.teacherId)) {
    plan.teacherId = payload.teacherId;
  }
  await plan.save();

  await ActivityLog.create({
    userId: reqUser?.id || null,
    userName: actorName,
    userEmail: reqUser?.email || '',
    userRole: reqUser?.role || 'ADMIN',
    module: 'Academics',
    subModule: 'Reports',
    action: 'UPSERT_SYLLABUS_TOPIC',
    actionType: 'UPDATE',
    description: `Upserted syllabus topic "${title}" in plan ${plan._id}`,
    endpoint: '/api/reports/academics-syllabus-coverage/action',
    targetEntity: { entityType: 'SyllabusPlan', entityId: String(plan._id), name: title },
    status: 'SUCCESS',
  }).catch(() => {});

  return { saved: true, plan: plan.toObject() };
}

async function toggleTopicStatusAction(payload = {}, ctx = {}) {
  const reqUser = getReqUser(ctx);
  const planId = payload.planId;
  const topicId = payload.topicId || payload.nextTopicId;
  if (!mongoose.Types.ObjectId.isValid(planId) || !mongoose.Types.ObjectId.isValid(topicId)) {
    const err = new Error('Please add a topic first using "Add Topic", then update its completion status.');
    err.statusCode = 400;
    throw err;
  }
  const plan = await SyllabusPlan.findById(planId);
  if (!plan) {
    const err = new Error('Syllabus plan not found');
    err.statusCode = 404;
    throw err;
  }
  const topic = plan.topics.id(topicId);
  if (!topic) {
    const err = new Error('Syllabus topic not found');
    err.statusCode = 404;
    throw err;
  }

  const nextCompleted = payload.completed !== undefined && payload.completed !== ''
    ? parseBooleanFlag(payload.completed, !Boolean(topic.completed))
    : !Boolean(topic.completed);
  const actorName = reqUser?.name || reqUser?.email || 'Administrator';
  topic.completed = nextCompleted;
  topic.completedDate = nextCompleted ? (payload.completedDate || todayYmd()) : '';
  if (payload.delayReason !== undefined) topic.delayReason = String(payload.delayReason || '');
  topic.updatedByName = actorName;
  topic.updatedAt = new Date();
  await plan.save();

  await ActivityLog.create({
    userId: reqUser?.id || null,
    userName: actorName,
    userEmail: reqUser?.email || '',
    userRole: reqUser?.role || 'ADMIN',
    module: 'Academics',
    subModule: 'Reports',
    action: 'TOGGLE_SYLLABUS_TOPIC',
    actionType: 'STATUS',
    description: `Marked syllabus topic "${topic.title}" as ${nextCompleted ? 'Completed' : 'Pending'}`,
    endpoint: '/api/reports/academics-syllabus-coverage/action',
    targetEntity: { entityType: 'SyllabusPlan', entityId: String(plan._id), name: topic.title },
    status: 'SUCCESS',
  }).catch(() => {});

  return { updated: true, plan: plan.toObject(), topic: topic.toObject() };
}

// ---------------------------------------------------------------------------
// Catalog & Exports
// ---------------------------------------------------------------------------

const CATALOG = [
  {
    key: 'attendance-daily-student',
    pageNumber: 28,
    module: 'Attendance',
    category: 'Attendance',
    categoryKey: 'attendance',
    rbacModule: 'Attendance',
    rbacSubModule: 'reports',
    title: 'Daily Student Attendance',
    purpose: 'Track daily attendance, approved leaves, holidays, and perform audited inline attendance corrections.',
    inlineActions: [
      {
        name: 'correct-attendance',
        key: 'correct-attendance',
        label: 'Mark / Edit',
        scope: 'row',
        fields: [
          {
            key: 'newStatus',
            label: 'Attendance Status',
            type: 'select',
            defaultValue: 'PRESENT',
            options: [
              { value: 'PRESENT', label: 'Present' },
              { value: 'ABSENT', label: 'Absent' },
              { value: 'LEAVE', label: 'Leave' },
              { value: 'SHORT_LEAVE', label: 'Short Leave' },
            ],
          },
          { key: 'reason', label: 'Note / Reason', type: 'text', placeholder: 'e.g. Late arrival / Medical note' },
        ],
      },
    ],
    filterSchema: [
      { key: 'asOfDate', label: 'Date', type: 'date', defaultValue: 'today' },
      { key: 'programId', label: 'Program', type: 'select', optionsSource: 'programs' },
      { key: 'classId', label: 'Class', type: 'select', optionsSource: 'classes' },
      { key: 'sectionId', label: 'Section', type: 'select', optionsSource: 'sections' },
      {
        key: 'status',
        label: 'Status',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All' },
          { value: 'PRESENT', label: 'Present' },
          { value: 'ABSENT', label: 'Absent' },
          { value: 'LEAVE', label: 'Leave' },
          { value: 'SHORT_LEAVE', label: 'Short Leave' },
          { value: 'UNMARKED', label: 'Not marked' },
          { value: 'HOLIDAY', label: 'Holiday' },
        ],
      },
    ],
  },
  {
    key: 'attendance-monthly-register',
    pageNumber: 29,
    module: 'Attendance',
    category: 'Attendance',
    categoryKey: 'attendance',
    rbacModule: 'Attendance',
    rbacSubModule: 'class-reports',
    title: 'Monthly Student Attendance Register',
    purpose: 'Full month day-by-day attendance grid showing working days, holidays, skips, and student attendance rates.',
    filterSchema: [
      { key: 'sessionId', label: 'Academic Session', type: 'select', optionsSource: 'sessions' },
      { key: 'month', label: 'Month', type: 'month', defaultValue: 'this-month' },
      { key: 'programId', label: 'Program', type: 'select', optionsSource: 'programs' },
      { key: 'classId', label: 'Class', type: 'select', optionsSource: 'classes' },
      { key: 'sectionId', label: 'Section', type: 'select', optionsSource: 'sections' },
      { key: 'belowPct', label: 'Attendance below (%)', type: 'number', placeholder: 'e.g. 30' },
    ],
  },
  {
    key: 'attendance-institute-yearly',
    pageNumber: 52,
    module: 'Attendance',
    category: 'Attendance',
    categoryKey: 'attendance',
    rbacModule: 'Attendance',
    rbacSubModule: 'reports',
    title: 'Institute-wide Yearly Attendance',
    purpose: 'Every student with their attendance counts for each month of the year (January to December).',
    filterSchema: [
      { key: 'year', label: 'Year', type: 'number', defaultValue: 'this-year', placeholder: 'e.g. 2026' },
      { key: 'programId', label: 'Program', type: 'select', optionsSource: 'programs' },
      { key: 'classId', label: 'Class', type: 'select', optionsSource: 'classes' },
      { key: 'sectionId', label: 'Section', type: 'select', optionsSource: 'sections' },
    ],
  },
  {
    key: 'attendance-low-shortage',
    pageNumber: 30,
    module: 'Attendance',
    category: 'Attendance',
    categoryKey: 'attendance',
    rbacModule: 'Attendance',
    rbacSubModule: 'most-absent',
    title: 'Low Attendance & Shortage List',
    purpose: 'Identify students falling below minimum attendance thresholds under configurable approved-leave rules.',
    inlineActions: [
      {
        name: 'log-guardian-contact',
        key: 'log-guardian-contact',
        label: 'Log guardian contact',
        scope: 'row',
        fields: [
          {
            key: 'status',
            label: 'Result',
            type: 'select',
            defaultValue: 'CONTACTED',
            options: [
              { value: 'CONTACTED', label: 'Contacted' },
              { value: 'NO_RESPONSE', label: 'No response' },
              { value: 'RESOLVED', label: 'Resolved' },
            ],
          },
          { key: 'note', label: 'Note', type: 'text', placeholder: 'e.g. Spoke to father, will attend from Monday' },
        ],
      },
    ],
    filterSchema: [
      { key: 'asOfDate', label: 'As of Date', type: 'date', defaultValue: 'today' },
      { key: 'programId', label: 'Program', type: 'select', optionsSource: 'programs' },
      { key: 'classId', label: 'Class', type: 'select', optionsSource: 'classes' },
      { key: 'threshold', label: 'Threshold (%)', type: 'number', defaultValue: 75 },
      {
        key: 'leaveMode',
        label: 'Leave Rule',
        type: 'select',
        defaultValue: 'COUNT_AS_ABSENT',
        options: [
          { value: 'COUNT_AS_ABSENT', label: 'Leave lowers % (standard)' },
          { value: 'EXCLUDE_LEAVE', label: 'Leave not counted' },
          { value: 'COUNT_AS_PRESENT', label: 'Leave counted as attended' },
        ],
      },
    ],
  },
  {
    key: 'academics-syllabus-coverage',
    pageNumber: 31,
    module: 'Academics',
    category: 'Academics',
    categoryKey: 'academics',
    rbacModule: 'Academics',
    rbacSubModule: 'reports',
    title: 'Syllabus Coverage & Lesson Progress',
    purpose: 'Monitor planned vs completed syllabus topics across subjects and update lesson progress inline.',
    inlineActions: [
      {
        name: 'upsert-syllabus-topic',
        key: 'upsert-syllabus-topic',
        label: 'Add Topic',
        scope: 'row',
        fields: [
          { key: 'title', label: 'Topic Title', type: 'text', placeholder: 'e.g. Chapter 3: Derivatives' },
          {
            key: 'term',
            label: 'Term',
            type: 'select',
            defaultValue: 'Full Year',
            options: [
              { value: 'Full Year', label: 'Full Year' },
              { value: 'Term 1', label: 'Term 1' },
              { value: 'Term 2', label: 'Term 2' },
              { value: 'Mid Term', label: 'Mid Term' },
              { value: 'Final Term', label: 'Final Term' },
            ],
          },
          { key: 'plannedDate', label: 'Target Date', type: 'date' },
          {
            key: 'completed',
            label: 'Topic Status',
            type: 'select',
            defaultValue: 'false',
            options: [
              { value: 'false', label: 'In Progress' },
              { value: 'true', label: 'Completed' },
            ],
          },
          { key: 'delayReason', label: 'Note', type: 'text', placeholder: 'Optional note or delay reason' },
        ],
      },
      {
        name: 'toggle-topic-status',
        key: 'toggle-topic-status',
        label: 'Mark Topic Done',
        scope: 'row',
        fields: [
          {
            key: 'completed',
            label: 'Topic Status',
            type: 'select',
            defaultValue: 'true',
            options: [
              { value: 'true', label: 'Completed' },
              { value: 'false', label: 'Pending / In Progress' },
            ],
          },
          { key: 'delayReason', label: 'Note', type: 'text', placeholder: 'Optional completion note' },
        ],
      },
    ],
    filterSchema: [
      { key: 'sessionId', label: 'Academic Session', type: 'select', optionsSource: 'sessions' },
      { key: 'programId', label: 'Program', type: 'select', optionsSource: 'programs' },
      { key: 'classId', label: 'Class', type: 'select', optionsSource: 'classes' },
      { key: 'subjectId', label: 'Subject', type: 'select', optionsSource: 'subjects' },
      { key: 'teacherId', label: 'Teacher', type: 'select', optionsSource: 'teachers' },
      {
        key: 'term',
        label: 'Term',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All Terms' },
          { value: 'Full Year', label: 'Full Year' },
          { value: 'Term 1', label: 'Term 1' },
          { value: 'Term 2', label: 'Term 2' },
          { value: 'Mid Term', label: 'Mid Term' },
          { value: 'Final Term', label: 'Final Term' },
        ],
      },
    ],
  },
];

const HANDLERS = {
  'attendance-daily-student': buildDailyStudentAttendance,
  'attendance-monthly-register': buildMonthlyRegister,
  'attendance-low-shortage': buildLowAttendanceShortage,
  'attendance-institute-yearly': buildInstituteYearlyAttendance,
  'academics-syllabus-coverage': buildSyllabusCoverage,
};

const ACTIONS = {
  'correct-attendance': correctAttendanceAction,
  'log-guardian-contact': logGuardianContactAction,
  'upsert-syllabus-topic': upsertSyllabusTopicAction,
  'toggle-topic-status': toggleTopicStatusAction,
};

module.exports = {
  CATALOG,
  HANDLERS,
  ACTIONS,
};
