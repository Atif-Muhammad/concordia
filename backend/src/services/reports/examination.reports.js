const mongoose = require('mongoose');
const {
  Exam,
  ExamMarks,
  ExamResult,
  GradeScheme,
  Student,
  Subject,
  Program,
  Class,
  Section,
  Staff,
  TeacherMapping,
  User,
  ActivityLog,
} = require('../../models');
const { ACTIVE_STUDENT_FILTER } = require('../../utils/studentStatus');
const {
  parseMulti,
  toObjectIds,
  applyMultiIdFilter,
  matchesMultiValue,
  parseBooleanFlag,
  resolveSession,
  formatNum,
  formatPct,
  pctValue,
  formatDate,
  fullName,
} = require('./reportHelpers');
const examinationService = require('../examination.service');
const { enrolledSet } = require('../studentSubjects');
const { hasPermission } = require('../../middlewares/rbac');

// ---------------------------------------------------------------------------
// Shared Grade Scheme Helpers (ponytail: single canonical boundary resolver)
// ---------------------------------------------------------------------------

function buildDefaultGradeScheme(passPct = 50) {
  const pass = Number.isFinite(Number(passPct)) ? Math.max(0, Math.min(100, Number(passPct))) : 50;
  const bands = [
    { grade: 'A+', minPct: 90, maxPct: 100, gpa: 4.0, interpretation: 'Outstanding' },
    { grade: 'A', minPct: 80, maxPct: 89.99, gpa: 3.7, interpretation: 'Excellent' },
    { grade: 'B', minPct: 70, maxPct: 79.99, gpa: 3.0, interpretation: 'Very Good' },
    { grade: 'C', minPct: 60, maxPct: 69.99, gpa: 2.5, interpretation: 'Good' },
  ];
  if (pass < 60) {
    bands.push({ grade: 'D', minPct: pass, maxPct: 59.99, gpa: 2.0, interpretation: 'Pass' });
  }
  if (pass > 0) {
    bands.push({
      grade: 'Fail',
      minPct: 0,
      maxPct: Number(Math.max(0, pass - 0.01).toFixed(2)),
      gpa: 0.0,
      interpretation: 'Below pass threshold',
    });
  }
  return {
    id: 'default',
    name: 'Standard Default Grade Scheme',
    isDefault: true,
    passPercentage: pass,
    tieBreakRule: 'HIGHEST_PERCENTAGE',
    bands,
  };
}

async function resolveGradeScheme(gradeSchemeId, exam = null, level = null) {
  if (gradeSchemeId && gradeSchemeId !== 'all' && gradeSchemeId !== 'default' && mongoose.Types.ObjectId.isValid(gradeSchemeId)) {
    const chosen = await GradeScheme.findById(gradeSchemeId).lean();
    if (chosen && Array.isArray(chosen.bands) && chosen.bands.length > 0) {
      return { ...chosen, id: String(chosen._id) };
    }
  }
  if (exam?.gradeSchemeId) {
    if (typeof exam.gradeSchemeId === 'object' && Array.isArray(exam.gradeSchemeId.bands) && exam.gradeSchemeId.bands.length > 0) {
      return { ...exam.gradeSchemeId, id: String(exam.gradeSchemeId._id || exam.gradeSchemeId.id) };
    }
    const refId = exam.gradeSchemeId?._id || exam.gradeSchemeId;
    if (mongoose.Types.ObjectId.isValid(refId)) {
      const linked = await GradeScheme.findById(refId).lean();
      if (linked && Array.isArray(linked.bands) && linked.bands.length > 0) {
        return { ...linked, id: String(linked._id) };
      }
    }
  }

  let targetLevel = level;
  if (!targetLevel && exam?.programId) {
    if (typeof exam.programId === 'object' && exam.programId.level) {
      targetLevel = exam.programId.level;
    } else if (mongoose.Types.ObjectId.isValid(exam.programId)) {
      const prog = await Program.findById(exam.programId).select('level').lean();
      targetLevel = prog?.level || null;
    }
  }

  if (targetLevel) {
    const levelDefault = await GradeScheme.findOne({ level: targetLevel, isDefault: true }).lean();
    if (levelDefault && Array.isArray(levelDefault.bands) && levelDefault.bands.length > 0) {
      return { ...levelDefault, id: String(levelDefault._id) };
    }
    const anyLevelScheme = await GradeScheme.findOne({ level: targetLevel }).lean();
    if (anyLevelScheme && Array.isArray(anyLevelScheme.bands) && anyLevelScheme.bands.length > 0) {
      return { ...anyLevelScheme, id: String(anyLevelScheme._id) };
    }
  }

  const dbDefault = await GradeScheme.findOne({ isDefault: true }).sort({ updatedAt: -1 }).lean();
  if (dbDefault && Array.isArray(dbDefault.bands) && dbDefault.bands.length > 0) {
    return { ...dbDefault, id: String(dbDefault._id) };
  }
  return buildDefaultGradeScheme(exam?.passPercentage ?? 50);
}

function computeGradeWithScheme(pct, scheme, level = null) {
  const numPct = Number(pct || 0);
  if (!scheme || !Array.isArray(scheme.bands) || scheme.bands.length === 0) {
    return {
      grade: 'N/A',
      gpa: null,
      interpretation: '',
      isPass: false,
    };
  }

  const isUg = (level === 'UNDERGRADUATE') || (scheme.level === 'UNDERGRADUATE');
  const passPct = Number(scheme.passPercentage ?? 50);
  const sortedBands = [...scheme.bands].sort((a, b) => Number(b.minPct) - Number(a.minPct));
  const matched =
    sortedBands.find(b => numPct >= Number(b.minPct) && numPct <= Number(b.maxPct ?? 100)) ||
    sortedBands.find(b => numPct >= Number(b.minPct)) ||
    sortedBands[sortedBands.length - 1];

  const grade = matched?.grade || (numPct >= passPct ? 'Pass' : 'Fail');
  const gpa = isUg && matched?.gpa !== null && matched?.gpa !== undefined ? Number(matched.gpa) : null;

  return {
    grade,
    gpa,
    interpretation: matched?.interpretation || '',
    isPass: numPct >= passPct,
  };
}

// ---------------------------------------------------------------------------
// Internal Query & Cohort Helpers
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

function getEffectivePassPct(exam, scheme) {
  return Number(exam?.passPercentage ?? scheme?.passPercentage ?? 50);
}

async function fetchMatchingExams(query = {}) {
  const examFilter = {};
  if (query.examId && query.examId !== 'all' && query.examId !== '*') {
    applyMultiIdFilter(examFilter, '_id', query.examId);
  } else {
    if (query.sessionId && query.sessionId !== 'all' && query.sessionId !== '*' && mongoose.Types.ObjectId.isValid(query.sessionId)) {
      examFilter.sessionId = new mongoose.Types.ObjectId(query.sessionId);
    }
    applyMultiIdFilter(examFilter, 'programId', query.programId);
    applyMultiIdFilter(examFilter, 'classId', query.classId);
  }
  return Exam.find(examFilter)
    .populate('programId', 'name code')
    .populate('classId', 'name allowSections')
    .populate('sessionId', 'name')
    .populate('schedule.subjectId', 'name code')
    .sort({ startDate: -1, createdAt: -1 })
    .lean();
}

async function fetchExamMarks(examIds, { subjectIds = [], studentIds = [] } = {}) {
  if (!examIds || examIds.length === 0) return [];
  const filter = { examId: { $in: examIds } };
  if (subjectIds.length > 0) filter.subjectId = { $in: subjectIds };
  if (studentIds.length > 0) filter.studentId = { $in: studentIds };

  const marks = await ExamMarks.find(filter)
    .populate('subjectId', 'name code')
    .lean();

  // Resolve any unpopulated subject names cleanly from Subject model
  const missingSubIds = [...new Set(
    marks
      .filter(m => !m.subjectId?.name && mongoose.Types.ObjectId.isValid(m.subjectId))
      .map(m => String(m.subjectId))
  )];
  const subjectNameMap = new Map();
  if (missingSubIds.length > 0) {
    const subs = await Subject.find({ _id: { $in: missingSubIds } }).select('name code').lean();
    subs.forEach(s => subjectNameMap.set(String(s._id), s));
  }

  return marks.map(m => {
    const sId = extractId(m.subjectId);
    const subDoc = m.subjectId?.name ? m.subjectId : subjectNameMap.get(sId);
    return {
      ...m,
      subjectIdStr: sId,
      subjectName: subDoc?.name || 'Subject',
      subjectCode: subDoc?.code || '',
      studentIdStr: extractId(m.studentId),
      examIdStr: extractId(m.examId),
    };
  });
}

function buildSelectedFilters({ exam, query = {}, scheme = null, extra = [] }) {
  const filters = [];
  if (exam) {
    const progName = exam.programId?.name || exam.programName || '';
    const clsName = exam.classId?.name || exam.className || '';
    const ctx = [progName, clsName].filter(Boolean).join(' — ');
    filters.push({ label: 'Exam & Program', value: ctx ? `${exam.examName} (${ctx})` : exam.examName });
  } else if (query.examId) filters.push({ label: 'Exam & Program', value: 'Selected Exam(s)' });
  if (query.programId && query.programId !== 'all') filters.push({ label: 'Program', value: 'Filtered' });
  if (query.classId && query.classId !== 'all') filters.push({ label: 'Class', value: 'Filtered' });
  if (query.sectionId && query.sectionId !== 'all') filters.push({ label: 'Section', value: 'Filtered' });
  if (scheme) filters.push({ label: 'Grade Scheme', value: scheme.name });
  extra.forEach(item => {
    if (item?.value) filters.push(item);
  });
  return filters;
}

// ---------------------------------------------------------------------------
// Exam outcomes shared by Institutional Analysis and the Class Result Gazette.
// Every pass / fail, grade and percentage comes from examinationService.evaluateStudentMarks with the exam's
// grade scheme from Grading Setup (resolveGradeSchemeForExam) — the same rules official results use. There is
// no fallback scheme: an exam whose program level has no scheme stops the report with a clear message.
// ---------------------------------------------------------------------------

const isAllValue = (v) => !v || /^(all|\*|__all__)$/i.test(String(v).trim());

/** The exam's grade scheme from Grading Setup; stops the report when its level has none (no fallback). */
async function requireGradeScheme(exam) {
  const scheme = await examinationService.resolveGradeSchemeForExam(exam);
  if (scheme) return scheme;
  const err = new Error(`No grading scheme is set up for the ${exam.programId?.level || exam.programId?.name || 'this'} level. Add it in Examination > Grading Setup.`);
  err.statusCode = 400;
  throw err;
}

/** Exams matching session / exam name(s) / program(s) / class(es) / exam id(s). */
async function findExamsForQuery(query = {}) {
  const filter = {};
  if (!isAllValue(query.examId)) applyMultiIdFilter(filter, '_id', query.examId);
  if (!isAllValue(query.sessionId) && mongoose.Types.ObjectId.isValid(query.sessionId)) {
    filter.sessionId = new mongoose.Types.ObjectId(query.sessionId);
  }
  // "Exam & Program" choice: "<exam name>||<programId>" (all classes of that program that sat the exam)
  const [pickedName, pickedProgram] = isAllValue(query.examProgram) ? [] : String(query.examProgram).split('||');
  const names = [pickedName, ...parseMulti(query.examName)].filter(n => !isAllValue(n));
  if (names.length > 0) filter.examName = { $in: names };
  applyMultiIdFilter(filter, 'programId', pickedProgram || query.programId);
  applyMultiIdFilter(filter, 'classId', query.classId);
  return Exam.find(filter)
    .populate('programId', 'name code level')
    .populate('classId', 'name')
    .populate('sessionId', 'name')
    .populate('schedule.subjectId', 'name code')
    .sort({ startDate: -1, createdAt: -1 })
    .lean();
}

/**
 * One entry per student per exam, for the same students official results cover: active students of the exam's
 * program and class, plus active students who have marks in the exam (e.g. promoted since). Inactive students
 * (struck off, expelled, passed out...) are left out, as in official results.
 * status: NOT_ENTERED (no marks yet) | ABSENT (absent in every subject) | PASS | FAIL
 */
async function loadExamOutcomes(exams, { sectionIds = [] } = {}) {
  if (exams.length === 0) return [];
  const schemes = new Map();
  for (const ex of exams) schemes.set(String(ex._id), await requireGradeScheme(ex));

  const examIds = exams.map(e => e._id);
  const marks = await ExamMarks.find({ examId: { $in: examIds } }).lean();
  const marksByExamStudent = new Map();
  for (const m of marks) {
    const key = `${extractId(m.examId)}_${extractId(m.studentId)}`;
    if (!marksByExamStudent.has(key)) marksByExamStudent.set(key, []);
    marksByExamStudent.get(key).push(m);
  }
  const markStudentIds = [...new Set(marks.map(m => extractId(m.studentId)))];
  const students = await Student.find({
    $and: [
      ACTIVE_STUDENT_FILTER,
      {
        $or: [
          ...exams.map(ex => ({ programId: extractId(ex.programId), classId: extractId(ex.classId) })),
          { _id: { $in: markStudentIds } },
        ],
      },
    ],
  })
    .populate('programId', 'name code')
    .populate('classId', 'name')
    .populate('sectionId', 'name')
    .sort({ rollNumber: 1 })
    .lean();

  const wantedSections = new Set(sectionIds.map(String));
  const out = [];
  for (const ex of exams) {
    const exId = String(ex._id);
    const scheme = schemes.get(exId);
    const level = ex.programId?.level || scheme?.level || null;
    for (const st of students) {
      const sId = String(st._id);
      const inClass = extractId(st.programId) === extractId(ex.programId) && extractId(st.classId) === extractId(ex.classId);
      const rawMarks = marksByExamStudent.get(`${exId}_${sId}`) || [];
      if (!inClass && rawMarks.length === 0) continue;
      // Only the subjects the student takes in this class count (no list for the class stops the report)
      const taken = enrolledSet(st, ex.classId);
      const stMarks = rawMarks.filter(m => taken.has(extractId(m.subjectId)));
      if (!inClass && stMarks.length === 0) continue;
      // The section the student sat the exam in (from the marks), else their current section
      const sectionId = extractId(stMarks.find(m => m.sectionId)?.sectionId) || extractId(st.sectionId);
      if (wantedSections.size > 0 && !wantedSections.has(sectionId)) continue;
      let status = 'NOT_ENTERED';
      let result = null;
      if (stMarks.length > 0 && stMarks.every(m => m.isAbsent)) status = 'ABSENT';
      else if (stMarks.length > 0) {
        result = examinationService.evaluateStudentMarks(stMarks, ex, scheme, level);
        status = result.isPass ? 'PASS' : 'FAIL';
      }
      out.push({ exam: ex, scheme, student: st, sectionId, marks: stMarks, taken, status, result });
    }
  }
  return out;
}

// Absent students fail (official results grade them F), so "Failed" includes them
const RESULT_STATUS_MAP = { PASSED: ['PASS'], FAILED: ['FAIL', 'ABSENT'], ABSENT: ['ABSENT'] };
function filterByResultStatus(entries, query) {
  const wanted = parseMulti(query.resultStatus)
    .flatMap(s => RESULT_STATUS_MAP[String(s).trim().toUpperCase()] || []);
  return wanted.length > 0 ? entries.filter(e => wanted.includes(e.status)) : entries;
}

/**
 * Counts used by every summary: total = present + absent + not entered; failed = present failed + absent
 * (absent students fail, as in official results); pass rate = passed / (passed + failed).
 */
function tallyOutcomes(entries) {
  const t = { total: 0, present: 0, absent: 0, notEntered: 0, passed: 0, failed: 0, obtained: 0, max: 0 };
  for (const e of entries) {
    t.total += 1;
    if (e.status === 'ABSENT') { t.absent += 1; t.failed += 1; }
    else if (e.status === 'NOT_ENTERED') t.notEntered += 1;
    else {
      t.present += 1;
      if (e.status === 'PASS') t.passed += 1; else t.failed += 1;
      t.obtained += e.result.obtainedMarks;
      t.max += e.result.totalMarks;
    }
  }
  return t;
}

function outcomeKpis(t) {
  return [
    { label: 'Present', value: formatNum(t.present), tone: 'info' },
    { label: 'Absent', value: formatNum(t.absent), tone: t.absent > 0 ? 'warning' : 'default' },
    { label: 'Passed', value: formatNum(t.passed), tone: 'success' },
    { label: 'Failed', value: formatNum(t.failed), tone: t.failed > 0 ? 'danger' : 'default' },
    { label: 'Pass rate (%)', value: formatPct(t.passed, t.passed + t.failed), tone: 'success' },
  ];
}

const studentCell = (st) => [st.rollNumber || '—', fullName(st) || 'Student', st.fatherOrguardian ? `S/D/O ${st.fatherOrguardian}` : '']
  .filter(Boolean)
  .join('\n');
const STATUS_LABEL = { PASS: 'Pass', FAIL: 'Fail', ABSENT: 'Fail (Absent)', NOT_ENTERED: 'Not entered' };

/**
 * Grade, result and remarks of one student's exam, as official results give them. Grading Setup has no "absent"
 * grade: an absent student fails with grade F. Remarks are the scheme band's interpretation for the grade.
 */
function officialGrade(e) {
  if (e.status === 'NOT_ENTERED') return { grade: '—', result: STATUS_LABEL.NOT_ENTERED, remarks: '', failed: false };
  const grade = e.status === 'ABSENT' ? 'F' : e.result.grade;
  const band = (e.scheme?.bands || []).find(b => String(b.grade) === grade);
  return { grade, result: STATUS_LABEL[e.status], remarks: band?.interpretation || '', failed: e.status !== 'PASS' };
}

// One searchable "Exam & Program" filter; class needs it first
const examProgramFilter = () => ({
  key: 'examProgram', label: 'Exam & Program', type: 'select', optionsSource: 'examPrograms', searchable: true, multi: false,
});
const examOutcomeFilters = () => [
  { key: 'sessionId', label: 'Academic Session', type: 'select', optionsSource: 'sessions' },
  examProgramFilter(),
  { key: 'classId', label: 'Class', type: 'select', optionsSource: 'classes', requires: ['examProgram'] },
  {
    key: 'resultStatus',
    label: 'Result Status',
    type: 'select',
    options: [
      { value: 'ALL', label: 'All' },
      { value: 'PASSED', label: 'Passed' },
      { value: 'FAILED', label: 'Failed' },
      { value: 'ABSENT', label: 'Absent' },
    ],
  },
];

const pickFilters = (query, keys) => Object.fromEntries(keys.filter(k => !isAllValue(query[k])).map(k => [k, query[k]]));

async function outcomeSelectedFilters(query, exams) {
  const names = [...new Set(exams.map(e => e.examName))];
  const programs = [...new Set(exams.map(e => e.programId?.name).filter(Boolean))];
  const classes = [...new Set(exams.map(e => e.classId?.name).filter(Boolean))];
  const session = exams[0]?.sessionId?.name;
  return [
    ...(session ? [{ label: 'Session', value: session }] : []),
    { label: 'Exam', value: isAllValue(query.examProgram) && isAllValue(query.examName) && isAllValue(query.examId) ? 'All exams' : names.join(', ') || '—' },
    { label: 'Program', value: isAllValue(query.examProgram) && isAllValue(query.programId) ? 'All programs' : programs.join(', ') || '—' },
    ...(!isAllValue(query.classId) ? [{ label: 'Class', value: classes.join(', ') || '—' }] : []),
    ...(!isAllValue(query.resultStatus) ? [{ label: 'Result Status', value: String(query.resultStatus) }] : []),
  ];
}

/**
 * Filters for opening the gazette from a program row: the "Exam & Program" choice when there is one exam name
 * (picked, or the only one the program sat); with several exam names, just the program (all its exams).
 */
function programDrill(pickedName, entries, programId) {
  const names = [...new Set(entries.map(e => e.exam.examName))];
  const name = pickedName || (names.length === 1 ? names[0] : '');
  return name ? { examProgram: `${name}||${programId}` } : { programId };
}

// ---------------------------------------------------------------------------
// 1. Page 19 — Institutional Examination Analysis (one row per program)
// ---------------------------------------------------------------------------

async function buildInstitutionalAnalysis(query = {}) {
  const exams = await findExamsForQuery(query);
  const entries = filterByResultStatus(await loadExamOutcomes(exams), query);

  const byProgram = new Map();
  for (const e of entries) {
    const pid = extractId(e.exam.programId);
    if (!byProgram.has(pid)) byProgram.set(pid, { programId: pid, programName: e.exam.programId?.name || 'Program', entries: [] });
    byProgram.get(pid).entries.push(e);
  }
  const drillBase = pickFilters(query, ['sessionId', 'classId', 'resultStatus']);
  const pickedName = isAllValue(query.examProgram) ? '' : String(query.examProgram).split('||')[0];
  const programRows = [...byProgram.values()]
    .sort((a, b) => a.programName.localeCompare(b.programName))
    .map(p => ({ ...p, t: tallyOutcomes(p.entries) }));
  const rows = programRows.map(({ programId, programName, t }) => ({
    programId,
    programName,
    total: t.total,
    present: t.present,
    absent: t.absent,
    notEntered: t.notEntered,
    passed: t.passed,
    failed: t.failed,
    passPct: formatPct(t.passed, t.passed + t.failed),
    avgPct: formatPct(t.obtained, t.max),
    // Class Result Gazette for the program's classes
    drilldownKey: 'exam-class-gazette',
    drilldownFilters: { ...drillBase, ...programDrill(pickedName, byProgram.get(programId).entries, programId) },
  }));
  // Weighted institution totals (never an average of program percentages)
  const t = tallyOutcomes(entries);
  const totalsRow = rows.length
    ? {
        programName: 'Institution total',
        total: t.total,
        present: t.present,
        absent: t.absent,
        notEntered: t.notEntered,
        passed: t.passed,
        failed: t.failed,
        passPct: formatPct(t.passed, t.passed + t.failed),
        avgPct: formatPct(t.obtained, t.max),
      }
    : null;

  return {
    selectedFilters: await outcomeSelectedFilters(query, exams),
    kpis: outcomeKpis(t),
    kpiLimit: 6,
    columns: [
      { key: 'programName', label: 'Program', align: 'left' },
      { key: 'total', label: 'Students', align: 'right' },
      { key: 'present', label: 'Present', align: 'right' },
      { key: 'absent', label: 'Absent', align: 'right' },
      { key: 'notEntered', label: 'Marks not entered', align: 'right' },
      { key: 'passed', label: 'Passed', align: 'right' },
      { key: 'failed', label: 'Failed', align: 'right' },
      { key: 'passPct', label: 'Pass %', align: 'right' },
      { key: 'avgPct', label: 'Average %', align: 'right' },
    ],
    rows,
    totalsRow,
    charts: rows.length
      ? [{
          id: 'institutional-pass-rate',
          title: 'Program Pass % Comparison',
          type: 'bar',
          xKey: 'programName',
          yKey: 'passRate',
          dataKey: 'passRate',
          series: [
            { dataKey: 'passRate', label: 'Pass %', color: '#F7941E' },
            { dataKey: 'avgRate', label: 'Avg Marks %', color: '#2563eb' },
          ],
          data: programRows.map(p => ({
            programName: p.programName,
            passRate: pctValue(p.t.passed, p.t.passed + p.t.failed),
            avgRate: pctValue(p.t.obtained, p.t.max),
          })),
        }]
      : [],
    insight: {
      severity: t.failed > t.passed ? 'warning' : 'info',
      message: rows.length === 0
        ? 'No examination records match the selected filters.'
        : `Pass rate ${formatPct(t.passed, t.passed + t.failed)}: ${t.passed} passed, ${t.failed} failed (${t.absent} of them absent; absent students fail) of ${t.total} students${t.notEntered ? `, ${t.notEntered} with marks not entered` : ''}. A student is counted once per exam. Click a program to open the Class Result Gazette for its classes.`,
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Page 20 — Class Result Gazette (one row per student; subject columns by subject name)
// ---------------------------------------------------------------------------

/** Subject teachers: "classId_sectionId_subjectId" -> teacher name (same-session mapping wins). */
async function loadSubjectTeachers(exams) {
  const classIds = [...new Set(exams.map(e => extractId(e.classId)))];
  const maps = await TeacherMapping.find({ mappingType: 'SUBJECT', classId: { $in: classIds } })
    .populate('teacherId', 'name')
    .lean();
  const sessionIds = new Set(exams.map(e => extractId(e.sessionId)));
  const out = new Map();
  for (const m of maps) {
    const key = `${extractId(m.classId)}_${extractId(m.sectionId)}_${extractId(m.subjectId)}`;
    const name = m.teacherId?.name;
    if (!name) continue;
    if (!out.has(key) || sessionIds.has(extractId(m.sessionId))) out.set(key, name);
  }
  return out;
}

/** Breaks a long label into short lines at spaces (report cells show line breaks), so a name column stays narrow. */
function wrapWords(text, width = 16) {
  const lines = [];
  for (const word of String(text || '').split(/\s+/).filter(Boolean)) {
    const last = lines[lines.length - 1];
    if (last !== undefined && (last + ' ' + word).length <= width) lines[lines.length - 1] = last + ' ' + word;
    else lines.push(word);
  }
  return lines.join('\n') || '—';
}

async function buildClassGazette(query = {}) {
  const exams = await findExamsForQuery(query);
  const entries = filterByResultStatus(
    await loadExamOutcomes(exams, { sectionIds: toObjectIds(query.sectionId).map(String) }),
    query
  );
  const teachers = exams.length ? await loadSubjectTeachers(exams) : new Map();

  // Subject columns by subject name, so the classes of a program line up in one sheet
  const subjects = new Map();
  const subjectKey = (name) => `sub_${String(name || 'Subject').toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
  for (const ex of exams) {
    for (const item of ex.schedule || []) {
      const name = item.subjectId?.name || 'Subject';
      if (!subjects.has(subjectKey(name))) subjects.set(subjectKey(name), name);
    }
  }
  const subjectNames = new Map(); // subjectId -> name (marks for subjects not on the schedule)
  const missingIds = [...new Set(entries.flatMap(e => e.marks.map(m => extractId(m.subjectId))))]
    .filter(id => !exams.some(ex => (ex.schedule || []).some(i => extractId(i.subjectId) === id)));
  if (missingIds.length > 0) {
    (await Subject.find({ _id: { $in: missingIds } }).select('name').lean()).forEach(s => subjectNames.set(String(s._id), s.name));
  }
  const nameOfSubject = (ex, sid) =>
    (ex.schedule || []).find(i => extractId(i.subjectId) === sid)?.subjectId?.name || subjectNames.get(sid) || 'Subject';
  for (const e of entries) {
    for (const m of e.marks) {
      const name = nameOfSubject(e.exam, extractId(m.subjectId));
      if (!subjects.has(subjectKey(name))) subjects.set(subjectKey(name), name);
    }
  }

  // Several exams: newest created first, then class, then roll number
  const examOrder = new Map([...exams]
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0) || String(b._id).localeCompare(String(a._id)))
    .map((ex, i) => [String(ex._id), i]));
  const rows = entries
    .sort((a, b) =>
      (examOrder.get(String(a.exam._id)) ?? 0) - (examOrder.get(String(b.exam._id)) ?? 0) ||
      String(a.exam.classId?.name || '').localeCompare(String(b.exam.classId?.name || '')) ||
      String(a.student.rollNumber || '').localeCompare(String(b.student.rollNumber || ''), undefined, { numeric: true }))
    .map(e => {
      const ex = e.exam;
      const row = {
        id: `${ex._id}_${e.student._id}`,
        student: studentCell(e.student),
        exam: wrapWords(ex.examName),
        classSection: [ex.classId?.name, e.student.sectionId?.name].filter(Boolean).join(' - ') || '—',
        cellNotes: {},
      };
      // "—": the student does not take the subject (or it is not on this exam); "Pending": marks not entered yet
      const takenKeys = new Set((ex.schedule || [])
        .filter(i => e.taken.has(extractId(i.subjectId)))
        .map(i => subjectKey(nameOfSubject(ex, extractId(i.subjectId)))));
      for (const key of subjects.keys()) row[key] = takenKeys.has(key) ? 'Pending' : '—';
      row._notTaken = [...subjects.keys()].filter(key => !takenKeys.has(key));
      for (const m of e.marks) {
        const sid = extractId(m.subjectId);
        const key = subjectKey(nameOfSubject(ex, sid));
        const total = Number(m.totalMarks || (ex.schedule || []).find(i => extractId(i.subjectId) === sid)?.totalMarks || 100);
        row[key] = m.isAbsent ? `AB/${total}` : `${Number(m.obtainedMarks || 0)}/${total}`;
        const teacher = teachers.get(`${extractId(ex.classId)}_${e.sectionId}_${sid}`);
        if (teacher) row.cellNotes[key] = teacher;
      }
      const r = e.result;
      const g = officialGrade(e);
      row.total = r ? `${r.obtainedMarks}/${r.totalMarks}` : (e.status === 'ABSENT' ? 'Absent' : '—');
      row.percentage = r ? `${r.percentage.toFixed(1)}%` : (e.status === 'ABSENT' ? '0.0%' : '—');
      row.grade = g.grade;
      row.result = g.result;
      row.remarks = g.remarks || '—';
      if (g.failed) row._tone = 'danger';
      row.drilldownKey = 'exam-student-result-card';
      row.drilldownFilters = { studentId: String(e.student._id), examIds: String(ex._id) };
      return row;
    });

  const t = tallyOutcomes(entries);
  const schemeNames = [...new Set(entries.map(e => e.scheme?.name).filter(Boolean))];
  const passPcts = [...new Set(entries.map(e => e.scheme?.passPercentage).filter(v => v !== undefined && v !== null))];
  return {
    selectedFilters: [
      ...(await outcomeSelectedFilters(query, exams)),
      ...(schemeNames.length ? [{ label: 'Grade Scheme', value: schemeNames.join(', ') }] : []),
    ],
    kpis: [{ label: 'Students', value: formatNum(t.total) }, ...outcomeKpis(t)],
    kpiLimit: 6,
    columns: [
      { key: 'student', label: 'Student', align: 'left' },
      { key: 'exam', label: 'Exam', align: 'left' },
      { key: 'classSection', label: 'Class / Section', align: 'left' },
      ...[...subjects.entries()].map(([key, label]) => ({ key, label, align: 'center' })),
      { key: 'total', label: 'Total', align: 'right' },
      { key: 'percentage', label: '%', align: 'right' },
      { key: 'grade', label: 'Grade', align: 'center' },
      { key: 'result', label: 'Result', align: 'center' },
      { key: 'remarks', label: 'Remarks', align: 'left' },
    ],
    rows,
    totalsRow: rows.length
      ? {
          student: 'Summary',
          classSection: `${t.present} present / ${t.total}`,
          total: `${t.obtained}/${t.max}`,
          percentage: formatPct(t.obtained, t.max),
          grade: `${formatPct(t.passed, t.passed + t.failed)} pass`,
          result: `${t.passed} pass / ${t.failed} fail`,
        }
      : null,
    cellNotesLabel: 'teacher names',
    // Blank marks sheet (print / PDF): these cells are left empty for hand entry, except subjects a student does
    // not take (row._notTaken stay "—")
    blankSheetKeys: [...subjects.keys(), 'total', 'percentage', 'grade', 'result', 'remarks'],
    insight: {
      severity: exams.length === 0 ? 'warning' : 'info',
      message: exams.length === 0
        ? 'No examination found for the selected filters.'
        : `${exams.map(e => `${e.examName} (${e.programId?.name || ''} - ${e.classId?.name || ''})`).join('; ')}. Graded with "${schemeNames.join(', ')}" (pass ${passPcts.join(', ')}%) from Grading Setup. Failed students, including absent ones, are highlighted.`,
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Page 21 — Individual Student Result Card
// ---------------------------------------------------------------------------

async function buildStudentResultCard(query = {}) {
  const student = query.studentId && mongoose.Types.ObjectId.isValid(query.studentId)
    ? await Student.findById(query.studentId)
      .populate('programId', 'name code level')
      .populate('classId', 'name')
      .populate('sectionId', 'name')
      .lean()
    : null;
  const empty = (message) => ({
    selectedFilters: student ? [{ label: 'Student', value: `${fullName(student)} (${student.rollNumber || 'N/A'})` }] : [],
    kpis: [],
    columns: [],
    rows: [],
    totalsRow: null,
    resultCards: [],
    insight: { severity: 'warning', message },
  });
  if (!student) return empty('Select a student to see their result cards.');

  // Selected exams (checkboxes; examId kept for older links), else every exam the student has marks in
  const picked = [...parseMulti(query.examIds), ...parseMulti(query.examId)]
    .filter(id => mongoose.Types.ObjectId.isValid(id));
  const examIds = picked.length > 0 ? picked : await ExamMarks.find({ studentId: student._id }).distinct('examId');
  const exams = await Exam.find({ _id: { $in: examIds } })
    .populate('programId', 'name code level')
    .populate('classId', 'name')
    .populate('sessionId', 'name')
    .populate('schedule.subjectId', 'name code')
    .sort({ startDate: 1, createdAt: 1 })
    .lean();
  if (exams.length === 0) return empty(`${fullName(student)} has no exam marks yet.`);

  const resultCards = [];
  const skipped = [];
  for (const exam of exams) {
    // Same scheme and rules as official results and the Class Result Gazette
    const taken = enrolledSet(student, exam.classId);
    const marks = (await fetchExamMarks([exam._id], { studentIds: [student._id] })).filter(m => taken.has(m.subjectIdStr));
    // No marks entered for this student in this exam: no card (it would print as an empty sheet)
    if (marks.length === 0) { skipped.push(exam.examName); continue; }
    const scheme = await requireGradeScheme(exam);
    const level = exam.programId?.level || null;
    const isUg = level === 'UNDERGRADUATE' || scheme.level === 'UNDERGRADUATE';
    const allAbsent = marks.length > 0 && marks.every(m => m.isAbsent);
    const official = marks.length > 0 && !allAbsent ? examinationService.evaluateStudentMarks(marks, exam, scheme, level) : null;
    const failed = new Set(official?.failedSubjectIds || []);
    const [stored, resultCount] = await Promise.all([
      ExamResult.findOne({ examId: exam._id, studentId: student._id }).select('position').lean(),
      ExamResult.countDocuments({ examId: exam._id, position: { $ne: null } }),
    ]);

    const schedule = new Map((exam.schedule || []).map(s => [extractId(s.subjectId), s]));
    const subjects = marks.map(m => {
      const sched = schedule.get(m.subjectIdStr);
      const total = Number(m.totalMarks || sched?.totalMarks || 100);
      const obtained = m.isAbsent ? 0 : Number(m.obtainedMarks || 0);
      const passing = sched?.passingMarks ?? m.passingMarks ?? 0;
      return {
        name: sched?.subjectId?.name || m.subjectName || 'Subject',
        totalMarks: total,
        obtainedMarks: m.isAbsent ? 'ABSENT' : obtained,
        passingMarks: Number(passing),
        percentage: total > 0 ? `${((obtained / total) * 100).toFixed(1)}%` : '—',
        status: m.isAbsent ? 'F (Absent)' : (failed.has(m.subjectIdStr) || allAbsent ? 'F' : 'P'),
        isAbsent: Boolean(m.isAbsent),
      };
    });

    resultCards.push({
      examId: String(exam._id),
      examName: exam.examName,
      session: exam.sessionId?.name || exam.session || '',
      programName: exam.programId?.name || '',
      className: exam.classId?.name || '',
      sectionName: student.sectionId?.name || '',
      student: {
        name: fullName(student),
        fatherName: student.fatherOrguardian || '',
        rollNumber: student.rollNumber || '',
        photoUrl: student.photo_url || '',
      },
      subjects,
      summary: {
        totalMarks: official ? official.totalMarks : subjects.reduce((s, r) => s + r.totalMarks, 0),
        obtainedMarks: official ? official.obtainedMarks : 0,
        percentage: official ? `${official.percentage.toFixed(2)}%` : '—',
        grade: allAbsent ? 'F' : official ? official.grade : '—',
        gpa: isUg && official?.gpa != null ? Number(official.gpa).toFixed(2) : null,
        result: allAbsent ? STATUS_LABEL.ABSENT : official ? (official.isPass ? 'Pass' : 'Fail') : 'Marks not entered',
        position: stored?.position ? `${stored.position} / ${resultCount}` : '—',
      },
    });
  }

  if (resultCards.length === 0) {
    return empty(`No marks have been entered for ${fullName(student)} in ${skipped.length === 1 ? `"${skipped[0]}"` : 'the selected exams'} yet.`);
  }
  const passed = resultCards.filter(c => c.summary.result === 'Pass').length;
  return {
    selectedFilters: [
      { label: 'Student', value: `${fullName(student)} (${student.rollNumber || 'N/A'})` },
      { label: 'Exam(s)', value: resultCards.map(c => c.examName).join(', ') },
    ],
    kpis: [],
    columns: [],
    rows: [],
    totalsRow: null,
    resultCards,
    insight: {
      severity: passed === resultCards.length ? 'success' : 'warning',
      message: `${resultCards.length} result card(s) for ${fullName(student)}: passed ${passed}, not passed ${resultCards.length - passed}. Graded with the Grading Setup scheme, same as official results.${skipped.length ? ` No marks entered yet for: ${skipped.join(', ')}.` : ''}`,
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Page 22 — Subject-wise Performance
// ---------------------------------------------------------------------------

async function buildSubjectPerformance(query = {}) {
  const exams = await fetchMatchingExams(query);
  const subjectFilter = new Set(toObjectIds(query.subjectId).map(String));

  // Teacher filter: only the class + subject pairs the teacher is mapped to
  let allowedClassSubjectKeys = null;
  const reqTeacherIds = toObjectIds(query.teacherId);
  if (reqTeacherIds.length > 0) {
    const tmFilter = { teacherId: { $in: reqTeacherIds }, subjectId: { $ne: null } };
    applyMultiIdFilter(tmFilter, 'classId', query.classId);
    const tMappings = await TeacherMapping.find(tmFilter).select('classId subjectId').lean();
    allowedClassSubjectKeys = new Set(tMappings.map(tm => `${tm.classId ? String(tm.classId) : '*'}_${String(tm.subjectId)}`));
  }
  const allowed = (classId, subjectId) => !allowedClassSubjectKeys ||
    allowedClassSubjectKeys.has(`${classId}_${subjectId}`) || allowedClassSubjectKeys.has(`*_${subjectId}`);

  // Same students as official results; subject pass / fail by the official rule (absent, or below the subject's
  // passing marks on the exam schedule)
  const entries = await loadExamOutcomes(exams);
  const subjectNames = new Map();
  exams.forEach(ex => (ex.schedule || []).forEach(i => {
    if (i.subjectId?.name) subjectNames.set(extractId(i.subjectId), i.subjectId.name);
  }));
  const missing = [...new Set(entries.flatMap(e => e.marks.map(m => extractId(m.subjectId))))].filter(id => !subjectNames.has(id));
  if (missing.length > 0) {
    (await Subject.find({ _id: { $in: missing } }).select('name').lean()).forEach(s => subjectNames.set(String(s._id), s.name));
  }

  const buckets = new Map();
  for (const e of entries) {
    const classId = extractId(e.exam.classId);
    const schedule = new Map((e.exam.schedule || []).map(i => [extractId(i.subjectId), i]));
    const marksBySubject = new Map(e.marks.map(m => [extractId(m.subjectId), m]));
    for (const sid of new Set([...schedule.keys(), ...marksBySubject.keys()])) {
      if (!e.taken.has(sid)) continue; // Students column = students who take the subject
      if (subjectFilter.size > 0 && !subjectFilter.has(sid)) continue;
      if (!allowed(classId, sid)) continue;
      const m = marksBySubject.get(sid);
      if (m?.isExempt) continue;
      if (!buckets.has(sid)) {
        buckets.set(sid, { subjectId: sid, subjectName: subjectNames.get(sid) || 'Subject', students: 0, present: 0, absent: 0, notEntered: 0, passed: 0, failed: 0, obtained: 0, max: 0, highestPct: 0 });
      }
      const b = buckets.get(sid);
      b.students += 1;
      if (!m) { b.notEntered += 1; continue; }
      if (m.isAbsent) { b.absent += 1; continue; }
      const total = Number(m.totalMarks || schedule.get(sid)?.totalMarks || 100);
      const obtained = Number(m.obtainedMarks || 0);
      const passMarks = Number(schedule.get(sid)?.passingMarks ?? m.passingMarks ?? 0);
      b.present += 1;
      b.obtained += obtained;
      b.max += total;
      b.highestPct = Math.max(b.highestPct, total > 0 ? (obtained / total) * 100 : 0);
      if (obtained >= passMarks) b.passed += 1; else b.failed += 1;
    }
  }

  const list = [...buckets.values()].sort((a, b) => a.subjectName.localeCompare(b.subjectName));
  const rows = list.map(b => ({
    subjectId: b.subjectId,
    subjectName: b.subjectName,
    students: b.students,
    present: b.present,
    absent: b.absent,
    notEntered: b.notEntered,
    passed: b.passed,
    failed: b.failed,
    passPct: formatPct(b.passed, b.present),
    avgPct: formatPct(b.obtained, b.max),
    highestPct: b.present ? `${b.highestPct.toFixed(1)}%` : '—',
    _avgNum: pctValue(b.obtained, b.max),
    _passNum: pctValue(b.passed, b.present),
  }));
  const sum = (k) => list.reduce((s, b) => s + b[k], 0);
  const g = { students: sum('students'), present: sum('present'), absent: sum('absent'), notEntered: sum('notEntered'), passed: sum('passed'), failed: sum('failed'), obtained: sum('obtained'), max: sum('max') };
  const bestPass = rows.length ? [...rows].sort((a, b) => b._passNum - a._passNum)[0] : null;
  const lowestAvg = rows.length ? [...rows].sort((a, b) => a._avgNum - b._avgNum)[0] : null;
  const noPassMarks = exams.some(ex => (ex.schedule || []).some(i => !(Number(i.passingMarks) > 0)));

  return {
    selectedFilters: buildSelectedFilters({ exam: exams.length === 1 ? exams[0] : null, query }),
    kpis: [
      { label: 'Subjects', value: formatNum(rows.length) },
      { label: 'Overall average', value: formatPct(g.obtained, g.max), tone: 'info' },
      { label: 'Highest subject pass rate', value: bestPass ? `${bestPass.subjectName} (${bestPass.passPct})` : '—', tone: 'success' },
      { label: 'Lowest subject average', value: lowestAvg ? `${lowestAvg.subjectName} (${lowestAvg.avgPct})` : '—', tone: 'warning' },
    ],
    columns: [
      { key: 'subjectName', label: 'Subject', align: 'left' },
      { key: 'students', label: 'Students', align: 'right' },
      { key: 'present', label: 'Present', align: 'right' },
      { key: 'absent', label: 'Absent', align: 'right' },
      { key: 'notEntered', label: 'Marks not entered', align: 'right' },
      { key: 'passed', label: 'Passed', align: 'right' },
      { key: 'failed', label: 'Failed', align: 'right' },
      { key: 'passPct', label: 'Pass %', align: 'right' },
      { key: 'avgPct', label: 'Average %', align: 'right' },
      { key: 'highestPct', label: 'Highest %', align: 'right' },
    ],
    rows,
    totalsRow: rows.length
      ? {
          subjectName: 'All subjects',
          students: g.students,
          present: g.present,
          absent: g.absent,
          notEntered: g.notEntered,
          passed: g.passed,
          failed: g.failed,
          passPct: formatPct(g.passed, g.present),
          avgPct: formatPct(g.obtained, g.max),
          highestPct: `${Math.max(...list.map(b => b.highestPct), 0).toFixed(1)}%`,
        }
      : null,
    insight: {
      severity: noPassMarks ? 'warning' : 'info',
      message: rows.length
        ? `${rows.length} subject(s): ${g.present} papers sat, ${g.absent} absent${g.notEntered ? `, ${g.notEntered} not entered` : ''}. A paper passes at or above the subject's passing marks on the exam schedule (the official result rule).${noPassMarks ? ' Some exam subjects have no passing marks set, so every paper sat in them counts as passed; set Passing Marks on the exam schedule for meaningful subject pass rates.' : ''}`
        : 'No subject examination marks found for the selected filters.',
    },
  };
}

// ---------------------------------------------------------------------------
// 5. Page 23 — Position Holders & Merit List
// ---------------------------------------------------------------------------

async function buildPositionHolders(query = {}) {
  const exam = !isAllValue(query.examId) && mongoose.Types.ObjectId.isValid(query.examId)
    ? (await findExamsForQuery({ examId: query.examId }))[0] || null
    : null;
  const columns = [
    { key: 'position', label: 'Position', align: 'center' },
    { key: 'student', label: 'Student', align: 'left' },
    { key: 'classSection', label: 'Class / Section', align: 'left' },
    { key: 'total', label: 'Total', align: 'right' },
    { key: 'percentage', label: '%', align: 'right' },
    { key: 'grade', label: 'Grade', align: 'center' },
    { key: 'result', label: 'Result', align: 'center' },
    { key: 'remarks', label: 'Remarks', align: 'left' },
  ];
  if (!exam) {
    return {
      selectedFilters: [],
      kpis: [],
      columns,
      rows: [],
      totalsRow: null,
      insight: { severity: 'warning', message: 'Select an exam to see its position holders and merit list.' },
    };
  }

  // Positions are worked out over the whole class (all sections), exactly as official results do; the section and
  // gender filters only choose which students are listed.
  // Only students with marks entered are ranked, as in the official results; with no marks there are no positions
  const entries = (await loadExamOutcomes([exam])).filter(e => e.status !== 'NOT_ENTERED');
  if (entries.length === 0) {
    return {
      selectedFilters: [{ label: 'Exam', value: `${exam.examName} (${exam.programId?.name || ''} - ${exam.classId?.name || ''})` }],
      kpis: [],
      columns,
      rows: [],
      totalsRow: null,
      insight: { severity: 'warning', message: 'No marks have been entered for this exam yet, so there are no positions. Enter marks in Examination → Marks Entry first.' },
    };
  }
  const absentees = await examinationService.getStudentAbsenteesMap(
    entries.map(e => e.student._id),
    ...Object.values(await examinationService.getExamAttendanceWindow(exam))
  );
  const ranked = entries
    .map(e => {
      // Absent in every paper: graded like official results (0 of the scheduled total, fail)
      const r = e.result || examinationService.evaluateStudentMarks(e.marks, exam, e.scheme, exam.programId?.level || null);
      return { e, studentId: e.student._id, isPass: e.status === 'PASS', percentage: r.percentage, obtainedMarks: r.obtainedMarks, totalMarks: r.totalMarks, absenteesCount: absentees.get(String(e.student._id)) || 0 };
    })
    .sort((a, b) => examinationService.compareForPosition(a, b));
  ranked.forEach((r, i) => { r.position = i + 1; });

  const sections = new Set(toObjectIds(query.sectionId).map(String));
  const gender = isAllValue(query.gender) ? '' : String(query.gender).toLowerCase();
  const shown = ranked.filter(({ e }) => (sections.size === 0 || sections.has(e.sectionId)) &&
    (!gender || String(e.student.gender || '').toLowerCase() === gender));

  const rows = shown.map(({ e, position, obtainedMarks, totalMarks, percentage }) => {
    const g = officialGrade(e);
    return {
      id: String(e.student._id),
      position,
      student: studentCell(e.student),
      classSection: [exam.classId?.name, e.student.sectionId?.name].filter(Boolean).join(' - ') || '—',
      total: `${obtainedMarks}/${totalMarks}`,
      percentage: `${percentage.toFixed(1)}%`,
      grade: g.grade,
      result: g.result,
      remarks: g.remarks || '—',
      ...(g.failed ? { _tone: 'danger' } : {}),
      drilldownKey: 'exam-student-result-card',
      drilldownFilters: { studentId: String(e.student._id), examIds: String(exam._id) },
    };
  });
  const t = tallyOutcomes(shown.map(s => s.e));
  const top = shown[0];

  return {
    selectedFilters: [
      { label: 'Exam', value: `${exam.examName} (${exam.programId?.name || ''} - ${exam.classId?.name || ''})` },
      ...(gender ? [{ label: 'Gender', value: query.gender }] : []),
    ],
    kpis: [
      { label: 'Students', value: formatNum(t.total) },
      { label: 'Passed', value: formatNum(t.passed), tone: 'success' },
      { label: 'Failed', value: formatNum(t.failed), tone: t.failed > 0 ? 'danger' : 'default' },
      { label: 'Top position', value: top ? `${fullName(top.e.student)} (${top.percentage.toFixed(1)}%)` : '—' },
    ],
    columns,
    rows,
    totalsRow: null,
    insight: {
      severity: 'info',
      message: 'Positions are the official result positions for the whole class: passed students first, then by percentage, then marks, then fewer absences (class attendance). Students with no marks entered are not ranked; students absent in every paper fail with 0%. Click a student to open their result card.',
    },
  };
}

// ---------------------------------------------------------------------------
// 6. Page 24 — Failures & Supplementary Candidates
// ---------------------------------------------------------------------------

async function buildFailuresSupplementary(query = {}) {
  const exams = await findExamsForQuery(pickFilters(query, ['examId', 'classId', 'sessionId']));
  const entries = await loadExamOutcomes(exams);
  const subjectFilter = new Set(toObjectIds(query.subjectId).map(String));
  const search = String(query.search || '').trim().toLowerCase();
  const eligibility = parseMulti(query.eligibility).map(s => s.trim().toUpperCase()).filter(s => s && s !== 'ALL');

  const subjectNames = new Map();
  exams.forEach(ex => (ex.schedule || []).forEach(i => i.subjectId?.name && subjectNames.set(extractId(i.subjectId), i.subjectId.name)));
  const missing = [...new Set(entries.flatMap(e => e.marks.map(m => extractId(m.subjectId))))].filter(id => !subjectNames.has(id));
  if (missing.length) (await Subject.find({ _id: { $in: missing } }).select('name').lean()).forEach(s => subjectNames.set(String(s._id), s.name));

  const rows = [];
  let single = 0;
  let repeat = 0;
  let absentStudents = 0;
  for (const e of entries) {
    // Failed = official result failed, absent students included (Grading Setup has no absent grade)
    if (e.status !== 'FAIL' && e.status !== 'ABSENT') continue;
    const ex = e.exam;
    const schedule = new Map((ex.schedule || []).map(i => [extractId(i.subjectId), i]));
    const failed = e.marks
      .filter(m => m.isAbsent || (e.result?.failedSubjectIds || []).includes(extractId(m.subjectId)))
      .map(m => {
        const sid = extractId(m.subjectId);
        const total = Number(m.totalMarks || schedule.get(sid)?.totalMarks || 100);
        const pass = Number(schedule.get(sid)?.passingMarks ?? m.passingMarks ?? 0);
        return { sid, name: subjectNames.get(sid) || 'Subject', marks: m.isAbsent ? `AB/${total}` : `${Number(m.obtainedMarks || 0)}/${total}`, pass: `${pass}/${total}`, absent: Boolean(m.isAbsent) };
      });
    if (subjectFilter.size > 0 && !failed.some(f => subjectFilter.has(f.sid))) continue;
    const st = e.student;
    if (search && ![st.rollNumber, fullName(st), st.fatherOrguardian].some(v => String(v || '').toLowerCase().includes(search))) continue;

    const anyAbsent = failed.some(f => f.absent);
    const overallOnly = failed.length === 0;
    const passPct = Number(e.scheme?.passPercentage ?? 0);
    let category = 'REPEAT';
    let action;
    if (ex.supplEligibility === 'PER_EXAM') action = 'Repeat full exam (per-exam rule)';
    else if (e.status === 'ABSENT') action = 'Repeat — absent in every paper';
    else if (overallOnly) action = `Repeat — overall ${e.result.percentage.toFixed(1)}% below the ${passPct}% pass mark`;
    else if (failed.length === 1) { category = 'SUPPLEMENTARY'; action = 'Supplementary eligible (1 subject)'; }
    else action = `Repeat — failed ${failed.length} subjects`;
    if (eligibility.length > 0 && !eligibility.some(el => el === category || (el === 'ABSENT' && anyAbsent))) continue;

    if (category === 'SUPPLEMENTARY') single += 1; else repeat += 1;
    if (anyAbsent || e.status === 'ABSENT') absentStudents += 1;
    rows.push({
      id: `${ex._id}_${st._id}`,
      student: studentCell(st),
      programClass: [ex.programId?.name, [ex.classId?.name, st.sectionId?.name].filter(Boolean).join(' - ')].filter(Boolean).join('\n'),
      examName: ex.examName,
      failedSubjects: overallOnly ? `Overall % below pass (${passPct}%)` : failed.map(f => f.name).join(', '),
      marks: overallOnly ? `${e.result.obtainedMarks}/${e.result.totalMarks} (${e.result.percentage.toFixed(1)}%)` : failed.map(f => f.marks).join(', '),
      passMark: overallOnly ? `${passPct}%` : failed.map(f => f.pass).join(', '),
      action,
      _tone: 'danger',
      drilldownKey: 'exam-student-result-card',
      drilldownFilters: { studentId: String(st._id), examIds: String(ex._id) },
    });
  }
  rows.sort((a, b) => a.examName.localeCompare(b.examName) || a.student.localeCompare(b.student, undefined, { numeric: true }));

  return {
    selectedFilters: [
      ...buildSelectedFilters({ exam: exams.length === 1 ? exams[0] : null, query }),
      ...(search ? [{ label: 'Search', value: query.search }] : []),
      ...(eligibility.length ? [{ label: 'Eligibility', value: eligibility.join(', ') }] : []),
    ],
    kpis: [
      { label: 'Students failed', value: formatNum(rows.length), tone: rows.length > 0 ? 'danger' : 'success' },
      { label: 'Supplementary (1 subject)', value: formatNum(single), tone: 'info' },
      { label: 'Repeat', value: formatNum(repeat), tone: 'warning' },
      { label: 'Absent in a paper', value: formatNum(absentStudents), tone: absentStudents > 0 ? 'warning' : 'default' },
    ],
    columns: [
      { key: 'student', label: 'Student', align: 'left' },
      { key: 'programClass', label: 'Program / Class', align: 'left' },
      { key: 'examName', label: 'Exam', align: 'left' },
      { key: 'failedSubjects', label: 'Failed subject(s)', align: 'left', className: 'whitespace-normal max-w-[220px]' },
      { key: 'marks', label: 'Marks', align: 'right', className: 'whitespace-normal max-w-[200px]' },
      { key: 'passMark', label: 'Pass mark', align: 'right', className: 'whitespace-normal max-w-[200px]' },
      { key: 'action', label: 'Action', align: 'left', className: 'whitespace-normal max-w-[220px]' },
    ],
    rows,
    totalsRow: null,
    insight: {
      severity: rows.length > 0 ? 'warning' : 'success',
      message: `${rows.length} failed student-exam result(s), graded like official results: a subject is failed when absent (AB) or below its passing marks; absent students fail. Click a student to open their result card.`,
    },
  };
}

// ---------------------------------------------------------------------------
// 7. Page 25 — Grade Distribution
// ---------------------------------------------------------------------------

async function buildGradeDistribution(query = {}) {
  const exams = await findExamsForQuery(pickFilters(query, ['examId', 'classId', 'sessionId']));
  const entries = (await loadExamOutcomes(exams)).filter(e => e.status !== 'NOT_ENTERED');

  // Bands from the Grading Setup scheme(s) of these exams, highest first
  const bands = new Map();
  for (const e of entries) {
    for (const b of e.scheme?.bands || []) {
      if (!bands.has(String(b.grade))) bands.set(String(b.grade), b);
    }
  }
  const sorted = [...bands.values()].sort((a, b) => Number(b.minPct) - Number(a.minPct));
  const byGrade = new Map(sorted.map(b => [String(b.grade), []]));
  for (const e of entries) {
    // Official grade: absent students get F (Grading Setup has no absent grade)
    const g = officialGrade(e).grade;
    if (!byGrade.has(g)) byGrade.set(g, []);
    byGrade.get(g).push(e);
  }
  const total = entries.length;
  const t = tallyOutcomes(entries);

  const studentColumns = [
    { key: 'student', label: 'Student', align: 'left' },
    { key: 'programClass', label: 'Program / Class', align: 'left' },
    { key: 'examName', label: 'Exam', align: 'left' },
    { key: 'marks', label: 'Marks', align: 'right' },
    { key: 'percentage', label: '%', align: 'right' },
    { key: 'result', label: 'Result', align: 'center' },
  ];
  const rows = [...byGrade.entries()].map(([grade, list]) => {
    const band = bands.get(grade);
    return {
      id: grade,
      grade,
      bandRange: band ? `${band.minPct}% – ${band.maxPct ?? 100}%` : '—',
      students: list.length,
      share: formatPct(list.length, total),
      interpretation: band?.interpretation || '—',
      _sharePct: pctValue(list.length, total),
      dialog: {
        title: `Grade ${grade} — ${list.length} student(s)`,
        columns: studentColumns,
        rows: list
          .sort((a, b) => String(a.student.rollNumber || '').localeCompare(String(b.student.rollNumber || ''), undefined, { numeric: true }))
          .map(e => ({
            student: studentCell(e.student),
            programClass: [e.exam.programId?.name, [e.exam.classId?.name, e.student.sectionId?.name].filter(Boolean).join(' - ')].filter(Boolean).join('\n'),
            examName: e.exam.examName,
            marks: e.result ? `${e.result.obtainedMarks}/${e.result.totalMarks}` : 'Absent',
            percentage: e.result ? `${e.result.percentage.toFixed(1)}%` : '0.0%',
            result: officialGrade(e).result,
          })),
      },
    };
  });
  const schemeNames = [...new Set(entries.map(e => e.scheme?.name).filter(Boolean))];

  return {
    selectedFilters: [
      ...buildSelectedFilters({ exam: exams.length === 1 ? exams[0] : null, query }),
      ...(schemeNames.length ? [{ label: 'Grade Scheme', value: schemeNames.join(', ') }] : []),
    ],
    kpis: [
      { label: 'Graded students', value: formatNum(total), tone: 'info' },
      { label: 'Passed', value: formatNum(t.passed), tone: 'success' },
      { label: 'Failed', value: formatNum(t.failed), tone: t.failed > 0 ? 'danger' : 'default' },
      { label: 'Pass rate (%)', value: formatPct(t.passed, t.passed + t.failed), tone: 'success' },
    ],
    columns: [
      { key: 'grade', label: 'Grade', align: 'center' },
      { key: 'bandRange', label: 'Percentage band', align: 'center' },
      { key: 'students', label: 'Students', align: 'right' },
      { key: 'share', label: 'Share', align: 'right' },
      { key: 'interpretation', label: 'Interpretation', align: 'left' },
    ],
    rows,
    totalsRow: total > 0
      ? { grade: 'Total', bandRange: '', students: total, share: '100.0%', interpretation: `${t.passed} passed / ${t.failed} failed` }
      : null,
    charts: [
      {
        id: 'grade-distribution-bar',
        title: 'Grade Distribution',
        type: 'bar',
        xKey: 'grade',
        yKey: 'students',
        dataKey: 'students',
        series: [{ dataKey: 'students', label: 'Students', color: '#F7941E' }],
        data: rows.map(r => ({ grade: r.grade, students: r.students, sharePct: r._sharePct })),
      },
    ],
    insight: {
      severity: 'info',
      message: `${total} graded result(s) using ${schemeNames.map(n => `"${n}"`).join(', ') || 'the Grading Setup scheme'}, the same grades as official results (failed and absent students are F). Students with no marks are left out. Click a grade to see its students.`,
    },
  };
}

// ---------------------------------------------------------------------------
// 8. Page 26 — Marks Entry & Verification Status
// ---------------------------------------------------------------------------

async function buildMarksVerification(query = {}) {
  const exams = await findExamsForQuery(pickFilters(query, ['examId', 'classId', 'sessionId']));
  const entries = await loadExamOutcomes(exams, { sectionIds: toObjectIds(query.sectionId).map(String) });
  const studentFilter = !isAllValue(query.studentId) ? String(query.studentId) : '';
  const subjectFilter = new Set(toObjectIds(query.subjectId).map(String));
  const statusFilter = parseMulti(query.status).map(s => s.trim().toUpperCase()).filter(s => s && s !== 'ALL');

  // Teacher filter: classes / sections / subjects the teacher is mapped to
  const teacherIds = toObjectIds(query.teacherId);
  let teacherPairs = null;
  if (teacherIds.length > 0) {
    const maps = await TeacherMapping.find({ mappingType: 'SUBJECT', teacherId: { $in: teacherIds } }).select('classId sectionId subjectId').lean();
    teacherPairs = new Set(maps.map(m => `${extractId(m.classId)}_${extractId(m.sectionId)}_${extractId(m.subjectId)}`));
  }
  const sectionIds = [...new Set(entries.map(e => e.sectionId).filter(Boolean))];
  const sectionNames = new Map(sectionIds.length ? (await Section.find({ _id: { $in: sectionIds } }).select('name').lean()).map(s => [String(s._id), s.name]) : []);
  const userIds = [...new Set(entries.flatMap(e => e.marks.map(m => extractId(m.enteredBy))).filter(Boolean))];
  const userNames = new Map(userIds.length ? (await User.find({ _id: { $in: userIds } }).select('name email').lean()).map(u => [String(u._id), u.name || u.email]) : []);
  const subjectNames = new Map();
  exams.forEach(ex => (ex.schedule || []).forEach(i => i.subjectId?.name && subjectNames.set(extractId(i.subjectId), i.subjectId.name)));
  const missingNames = [...new Set(entries.flatMap(e => e.marks.map(m => extractId(m.subjectId))))].filter(id => !subjectNames.has(id));
  if (missingNames.length) (await Subject.find({ _id: { $in: missingNames } }).select('name').lean()).forEach(s => subjectNames.set(String(s._id), s.name));

  // One row per class exam (all its sections together); behind it, the students x subjects marks sheet
  const groups = new Map();
  for (const e of entries) {
    if (studentFilter && String(e.student._id) !== studentFilter) continue;
    const ex = e.exam;
    const key = String(ex._id);
    if (!groups.has(key)) {
      const scheduled = (ex.schedule || []).map(i => extractId(i.subjectId));
      groups.set(key, { ex, subjects: [...new Set(scheduled)], entries: [] });
    }
    const g = groups.get(key);
    e.marks.forEach(m => { const sid = extractId(m.subjectId); if (!g.subjects.includes(sid)) g.subjects.push(sid); });
    g.entries.push(e);
  }

  const list = [];
  for (const g of groups.values()) {
    const classId = extractId(g.ex.classId);
    // Teacher filter: subjects the teacher has in any section of this class
    const subjects = g.subjects.filter(sid =>
      (subjectFilter.size === 0 || subjectFilter.has(sid)) &&
      (!teacherPairs || g.entries.some(e => teacherPairs.has(`${classId}_${e.sectionId}_${sid}`))));
    if (subjects.length === 0) continue;
    const schedule = new Map((g.ex.schedule || []).map(i => [extractId(i.subjectId), i]));
    const c = { students: g.entries.length, expected: 0, entered: 0, verified: 0, markIds: [] };
    const sheet = g.entries
      .sort((a, b) =>
        String(sectionNames.get(a.sectionId) || '').localeCompare(String(sectionNames.get(b.sectionId) || '')) ||
        String(a.student.rollNumber || '').localeCompare(String(b.student.rollNumber || ''), undefined, { numeric: true }))
      .map(e => {
        const bySubject = new Map(e.marks.map(m => [extractId(m.subjectId), m]));
        // Cell: marks (✓ = verified); small note below: who entered them and when
        const row = { student: studentCell(e.student), section: sectionNames.get(e.sectionId) || '—', cellNotes: {} };
        for (const sid of subjects) {
          const m = bySubject.get(sid);
          if (!e.taken.has(sid)) { row[`sub_${sid}`] = '—'; continue; } // subject not taken: no mark expected
          c.expected += 1;
          if (!m) { row[`sub_${sid}`] = 'Missing'; continue; }
          c.entered += 1;
          if (m.verified) c.verified += 1;
          c.markIds.push(String(m._id));
          const total = Number(m.totalMarks || schedule.get(sid)?.totalMarks || 100);
          row[`sub_${sid}`] = `${m.isAbsent ? `AB/${total}` : `${Number(m.obtainedMarks || 0)}/${total}`}${m.verified ? ' ✓' : ''}`;
          row.cellNotes[`sub_${sid}`] = [userNames.get(extractId(m.enteredBy)), m.createdAt ? formatDate(m.createdAt) : ''].filter(Boolean).join(' · ');
        }
        return row;
      });
    const status = c.entered < c.expected ? 'MISSING' : c.verified < c.entered ? 'PENDING_VERIFICATION' : 'VERIFIED';
    if (statusFilter.length && !statusFilter.includes(status)) continue;
    list.push({ g, subjects, c, status, sheet });
  }
  list.sort((a, b) =>
    String(a.g.ex.examName).localeCompare(String(b.g.ex.examName)) ||
    String(a.g.ex.programId?.name || '').localeCompare(String(b.g.ex.programId?.name || '')) ||
    String(a.g.ex.classId?.name || '').localeCompare(String(b.g.ex.classId?.name || '')));

  const sum = (k) => list.reduce((s, x) => s + x.c[k], 0);
  const t = { students: sum('students'), expected: sum('expected'), entered: sum('entered'), verified: sum('verified') };
  const statusText = { MISSING: 'Marks missing', PENDING_VERIFICATION: 'Pending verification', VERIFIED: 'Verified' };
  const rows = list.map(({ g, subjects, c, status, sheet }) => {
    const classSection = [g.ex.programId?.name, g.ex.classId?.name].filter(Boolean).join(' - ');
    return {
      id: String(g.ex._id),
      examName: g.ex.examName,
      classSection,
      subjects: subjects.length,
      students: c.students,
      expected: c.expected,
      entered: c.entered,
      missing: c.expected - c.entered,
      verified: c.verified,
      pending: c.entered - c.verified,
      status: `${statusText[status]} • ${g.ex.resultLocked ? 'Locked' : 'Open'}`,
      ...(status === 'MISSING' ? { _tone: 'danger' } : {}),
      actionContext: {
        examId: String(g.ex._id),
        markIds: c.markIds.join(','),
        verified: c.entered > c.verified ? 'true' : 'false',
        resultLocked: g.ex.resultLocked ? 'false' : 'true',
      },
      childScreen: {
        title: `${g.ex.examName} — ${classSection}`,
        subtitle: `✓ = verified · small text = who entered the marks and when · Missing = not entered · — = subject not taken. ${g.ex.resultLocked ? 'Locked: marks entry is closed.' : 'Open for marks entry.'}`,
        kpis: [
          { label: 'Students', value: formatNum(c.students) },
          { label: 'Entered', value: `${formatNum(c.entered)} / ${formatNum(c.expected)}`, tone: 'info' },
          { label: 'Verified', value: formatNum(c.verified), tone: 'success' },
          { label: 'Missing', value: formatNum(c.expected - c.entered), tone: c.expected > c.entered ? 'danger' : 'default' },
        ],
        columns: [
          { key: 'student', label: 'Student', align: 'left' },
          { key: 'section', label: 'Section', align: 'left' },
          ...subjects.map(sid => ({ key: `sub_${sid}`, label: subjectNames.get(sid) || 'Subject', align: 'center' })),
        ],
        rows: sheet,
      },
    };
  });

  return {
    selectedFilters: [
      ...buildSelectedFilters({ exam: exams.length === 1 ? exams[0] : null, query }),
      ...(statusFilter.length ? [{ label: 'Status', value: statusFilter.join(', ') }] : []),
    ],
    kpis: [
      { label: 'Students', value: formatNum(t.students) },
      { label: 'Expected entries', value: formatNum(t.expected) },
      { label: 'Entered', value: formatNum(t.entered), tone: 'info' },
      { label: 'Missing', value: formatNum(t.expected - t.entered), tone: t.expected > t.entered ? 'danger' : 'success' },
      { label: 'Verified', value: formatNum(t.verified), tone: 'success' },
      { label: 'Pending verification', value: formatNum(t.entered - t.verified), tone: t.entered > t.verified ? 'warning' : 'default' },
    ],
    kpiLimit: 6,
    columns: [
      { key: 'examName', label: 'Exam', align: 'left' },
      { key: 'classSection', label: 'Program / Class', align: 'left' },
      { key: 'subjects', label: 'Subjects', align: 'right' },
      { key: 'students', label: 'Students', align: 'right' },
      { key: 'expected', label: 'Expected', align: 'right' },
      { key: 'entered', label: 'Entered', align: 'right' },
      { key: 'missing', label: 'Missing', align: 'right' },
      { key: 'verified', label: 'Verified', align: 'right' },
      { key: 'pending', label: 'Pending', align: 'right' },
      { key: 'status', label: 'Status', align: 'left' },
    ],
    rows,
    totalsRow: rows.length
      ? { examName: `${rows.length} class sheet(s)`, students: t.students, expected: t.expected, entered: t.entered, missing: t.expected - t.entered, verified: t.verified, pending: t.entered - t.verified }
      : null,
    insight: {
      severity: t.expected > t.entered || t.entered > t.verified ? 'warning' : 'success',
      message: `${t.entered} of ${t.expected} expected marks entered, ${t.verified} verified. Each row is one class, all sections together (the Section filter narrows it). Click a class for its marks sheet. Verify Marks verifies that class's entered marks; Lock closes marks entry for the exam for everyone.`,
    },
  };
}

// ---------------------------------------------------------------------------
// 9. Page 27 — Exam Attendance & Absenteeism
// ---------------------------------------------------------------------------

async function buildExamAttendanceAbsenteeism(query = {}) {
  const exams = await findExamsForQuery(query);
  const entries = await loadExamOutcomes(exams);
  const subjectFilter = new Set(toObjectIds(query.subjectId).map(String));
  const subjectNames = new Map();
  exams.forEach(ex => (ex.schedule || []).forEach(i => i.subjectId?.name && subjectNames.set(extractId(i.subjectId), i.subjectId.name)));
  const missing = [...new Set(entries.flatMap(e => e.marks.map(m => extractId(m.subjectId))))].filter(id => !subjectNames.has(id));
  if (missing.length) (await Subject.find({ _id: { $in: missing } }).select('name').lean()).forEach(s => subjectNames.set(String(s._id), s.name));

  // One row per paper (exam + subject): the exam's students, who sat it, who was absent, whose marks are missing
  const papers = new Map();
  for (const e of entries) {
    const ex = e.exam;
    const schedule = new Map((ex.schedule || []).map(i => [extractId(i.subjectId), i]));
    const marksBySubject = new Map(e.marks.map(m => [extractId(m.subjectId), m]));
    for (const sid of new Set([...schedule.keys(), ...marksBySubject.keys()])) {
      if (!e.taken.has(sid)) continue; // a paper counts only the students who take the subject
      if (subjectFilter.size > 0 && !subjectFilter.has(sid)) continue;
      const m = marksBySubject.get(sid);
      if (m?.isExempt) continue;
      const key = `${ex._id}_${sid}`;
      if (!papers.has(key)) {
        papers.set(key, {
          date: String(schedule.get(sid)?.date || ex.startDate || '').slice(0, 10),
          examName: ex.examName,
          programClass: [ex.programId?.name, ex.classId?.name].filter(Boolean).join(' — '),
          subjectName: subjectNames.get(sid) || 'Subject',
          students: 0, present: 0, absent: 0, notEntered: 0,
        });
      }
      const p = papers.get(key);
      p.students += 1;
      if (!m) p.notEntered += 1;
      else if (m.isAbsent) p.absent += 1;
      else p.present += 1;
    }
  }
  const list = [...papers.values()].sort((a, b) =>
    a.date.localeCompare(b.date) || a.programClass.localeCompare(b.programClass) || a.subjectName.localeCompare(b.subjectName));
  const sum = (k) => list.reduce((s, p) => s + p[k], 0);
  const g = { students: sum('students'), present: sum('present'), absent: sum('absent'), notEntered: sum('notEntered') };
  const row = (p) => ({
    students: p.students,
    present: p.present,
    absent: p.absent,
    notEntered: p.notEntered,
    attendancePct: formatPct(p.present, p.present + p.absent),
  });

  return {
    selectedFilters: await outcomeSelectedFilters(query, exams),
    kpis: [
      { label: 'Students (all papers)', value: formatNum(g.students) },
      { label: 'Present', value: formatNum(g.present), tone: 'info' },
      { label: 'Absent', value: formatNum(g.absent), tone: g.absent > 0 ? 'warning' : 'default' },
      { label: 'Attendance %', value: formatPct(g.present, g.present + g.absent), tone: 'success' },
    ],
    columns: [
      { key: 'date', label: 'Date', align: 'left' },
      { key: 'examName', label: 'Exam', align: 'left' },
      { key: 'programClass', label: 'Program / Class', align: 'left' },
      { key: 'subjectName', label: 'Subject', align: 'left' },
      { key: 'students', label: 'Students', align: 'right' },
      { key: 'present', label: 'Present', align: 'right' },
      { key: 'absent', label: 'Absent', align: 'right' },
      { key: 'notEntered', label: 'Marks not entered', align: 'right' },
      { key: 'attendancePct', label: 'Attendance %', align: 'right' },
    ],
    rows: list.map(p => ({ date: p.date ? formatDate(p.date) : '—', examName: p.examName, programClass: p.programClass, subjectName: p.subjectName, ...row(p) })),
    totalsRow: list.length ? { date: 'Total', examName: '', programClass: '', subjectName: `${list.length} paper(s)`, ...row(g) } : null,
    insight: {
      severity: g.absent > 0 ? 'warning' : 'info',
      message: `${list.length} paper(s): ${g.present} present, ${g.absent} absent${g.notEntered ? `, ${g.notEntered} with marks not entered` : ''}, from exam marks for the same students as official results (daily class attendance is not used). Attendance % = present / (present + absent).`,
    },
  };
}

// ---------------------------------------------------------------------------
// Inline Actions
// ---------------------------------------------------------------------------

function parseCustomBandsText(rawText) {
  if (!rawText || typeof rawText !== 'string') return [];
  const entries = rawText.split(/[,\n;]+/).map(s => s.trim()).filter(Boolean);
  const parsed = [];
  for (const item of entries) {
    const m = item.match(/^([A-Za-z0-9+\-]+)\s*[:=]\s*(\d+(?:\.\d+)?)(?:\s*-\s*(\d+(?:\.\d+)?))?(?:\s*[:|]\s*(\d+(?:\.\d+)?))?$/);
    if (!m) continue;
    const minPct = Number(m[2]);
    const maxPct = m[3] !== undefined ? Number(m[3]) : 100;
    const gpa = m[4] !== undefined ? Number(m[4]) : null;
    if (Number.isFinite(minPct) && Number.isFinite(maxPct)) {
      parsed.push({ grade: m[1].trim(), minPct, maxPct, gpa, interpretation: '' });
    }
  }
  return parsed;
}

function buildPresetGradeBands(preset = 'STANDARD', passPct = 50) {
  const key = String(preset || 'STANDARD').toUpperCase();
  if (key === 'LENIENT') {
    return [
      { grade: 'A+', minPct: 85, maxPct: 100, gpa: 4.0, interpretation: 'Outstanding' },
      { grade: 'A', minPct: 75, maxPct: 84.99, gpa: 3.7, interpretation: 'Excellent' },
      { grade: 'B', minPct: 65, maxPct: 74.99, gpa: 3.0, interpretation: 'Very Good' },
      { grade: 'C', minPct: 55, maxPct: 64.99, gpa: 2.5, interpretation: 'Good' },
      { grade: 'D', minPct: Math.min(Number(passPct || 40), 54), maxPct: 54.99, gpa: 2.0, interpretation: 'Pass' },
      { grade: 'Fail', minPct: 0, maxPct: Number(Math.max(0, Math.min(Number(passPct || 40), 54) - 0.01).toFixed(2)), gpa: 0.0, interpretation: 'Below pass' },
    ];
  }
  if (key === 'STRICT') {
    return [
      { grade: 'A+', minPct: 92, maxPct: 100, gpa: 4.0, interpretation: 'Outstanding' },
      { grade: 'A', minPct: 85, maxPct: 91.99, gpa: 3.7, interpretation: 'Excellent' },
      { grade: 'B', minPct: 75, maxPct: 84.99, gpa: 3.0, interpretation: 'Very Good' },
      { grade: 'C', minPct: 65, maxPct: 74.99, gpa: 2.5, interpretation: 'Good' },
      { grade: 'D', minPct: Math.max(Number(passPct || 55), 50), maxPct: 64.99, gpa: 2.0, interpretation: 'Pass' },
      { grade: 'Fail', minPct: 0, maxPct: Number(Math.max(0, Math.max(Number(passPct || 55), 50) - 0.01).toFixed(2)), gpa: 0.0, interpretation: 'Below pass' },
    ];
  }
  return buildDefaultGradeScheme(passPct).bands;
}

async function saveGradeSchemeAction(payload = {}, ctx = {}) {
  const reqUser = getReqUser(ctx);
  const name = String(payload.name || '').trim();
  const passPercentage = Number(payload.passPercentage ?? 50);

  let bands;
  if (Array.isArray(payload.bands)) {
    bands = payload.bands;
  } else {
    const customBands = parseCustomBandsText(payload.bandsText);
    bands = customBands.length > 0 ? customBands : buildPresetGradeBands(payload.preset, passPercentage);
  }

  if (!name || bands.length === 0) {
    const err = new Error('Scheme name and at least one grade range are required');
    err.statusCode = 400;
    throw err;
  }
  const cleanBands = bands.map(b => ({
    grade: String(b.grade || '').trim(),
    minPct: Number(b.minPct ?? 0),
    maxPct: Number(b.maxPct ?? 100),
    gpa: b.gpa !== undefined && b.gpa !== null && b.gpa !== '' ? Number(b.gpa) : null,
    interpretation: String(b.interpretation || ''),
  }));
  const isDefault = parseBooleanFlag(payload.isDefault, false);
  const schemeData = {
    name,
    passPercentage,
    tieBreakRule: ['HIGHEST_PERCENTAGE', 'HIGHER_CORE_MARKS', 'EARLIER_ROLL'].includes(payload.tieBreakRule)
      ? payload.tieBreakRule
      : 'HIGHEST_PERCENTAGE',
    isDefault,
    bands: cleanBands,
  };
  if (payload.sessionId && mongoose.Types.ObjectId.isValid(payload.sessionId)) {
    schemeData.sessionId = payload.sessionId;
  }

  const targetId = payload.id || payload.gradeSchemeId;
  let saved;
  if (targetId && targetId !== 'default' && mongoose.Types.ObjectId.isValid(targetId)) {
    if (isDefault) await GradeScheme.updateMany({ _id: { $ne: targetId } }, { $set: { isDefault: false } });
    saved = await GradeScheme.findByIdAndUpdate(targetId, { $set: schemeData }, { new: true }).lean();
  } else {
    if (isDefault) await GradeScheme.updateMany({}, { $set: { isDefault: false } });
    saved = (await GradeScheme.create(schemeData)).toObject();
  }

  await ActivityLog.create({
    userId: reqUser?.id || null,
    userName: reqUser?.name || reqUser?.email || 'Administrator',
    userEmail: reqUser?.email || '',
    userRole: reqUser?.role || 'ADMIN',
    module: 'Examination',
    subModule: 'Results',
    action: 'SAVE_GRADE_SCHEME',
    actionType: targetId && targetId !== 'default' ? 'UPDATE' : 'CREATE',
    description: `Saved grade scheme "${saved.name}" (pass ${saved.passPercentage}%, tie-break ${saved.tieBreakRule})`,
    endpoint: '/api/reports/exam-grade-distribution/action',
    status: 'SUCCESS',
  }).catch(() => {});

  return { saved: true, message: `Saved grading rules "${saved.name}".`, gradeScheme: saved };
}

/** Verifying and locking marks need Examination > Marks Entry > "Verify & Lock Marks" (staff permissions). */
async function requireVerifyPermission(reqUser) {
  if (reqUser && !(await hasPermission(reqUser, 'Examination', 'marks', 'verify'))) {
    const err = new Error('You do not have permission to verify or lock exam marks. Ask an administrator to allow "Verify & Lock Marks" for you.');
    err.statusCode = 403;
    throw err;
  }
}

async function verifySubjectMarksAction(payload = {}, ctx = {}) {
  const reqUser = getReqUser(ctx);
  await requireVerifyPermission(reqUser);
  const { examId, subjectId } = payload;
  // markIds: the entries of one class sheet (report row); otherwise a whole exam paper (exam + subject)
  const markIds = String(payload.markIds || '').split(',').filter(id => mongoose.Types.ObjectId.isValid(id));
  if (!mongoose.Types.ObjectId.isValid(examId) || (markIds.length === 0 && !mongoose.Types.ObjectId.isValid(subjectId))) {
    const err = new Error('Please choose a valid exam row before verifying marks');
    err.statusCode = 400;
    throw err;
  }
  const verified = payload.verified !== undefined ? parseBooleanFlag(payload.verified, true) : true;
  const update = {
    verified,
    verifiedBy: verified ? (reqUser?.id || null) : null,
    verifiedAt: verified ? new Date() : null,
  };
  const res = await ExamMarks.updateMany(
    markIds.length ? { examId, _id: { $in: markIds } } : { examId, subjectId },
    { $set: update }
  );

  await ActivityLog.create({
    userId: reqUser?.id || null,
    userName: reqUser?.name || reqUser?.email || 'Administrator',
    userEmail: reqUser?.email || '',
    userRole: reqUser?.role || 'ADMIN',
    module: 'Examination',
    subModule: 'Marks Entry',
    action: verified ? 'VERIFY_SUBJECT_MARKS' : 'UNVERIFY_SUBJECT_MARKS',
    actionType: 'UPDATE',
    description: `${verified ? 'Verified' : 'Unverified'} ${res.modifiedCount || 0} marks entries for exam ${examId}${subjectId ? `, subject ${subjectId}` : ''}`,
    endpoint: '/api/reports/exam-marks-verification/action',
    targetEntity: { entityType: 'ExamMarks', entityId: `${examId}_${subjectId}` },
    status: 'SUCCESS',
  }).catch(() => {});

  return { verified, examId, subjectId: subjectId || null, modifiedCount: res.modifiedCount || 0, message: `${res.modifiedCount || 0} marks ${verified ? 'verified' : 'reopened for review'}.` };
}

async function toggleExamLockAction(payload = {}, ctx = {}) {
  const reqUser = getReqUser(ctx);
  await requireVerifyPermission(reqUser);
  const { examId } = payload;
  if (!mongoose.Types.ObjectId.isValid(examId)) {
    const err = new Error('Please select a valid exam row to lock or unlock');
    err.statusCode = 400;
    throw err;
  }
  const exam = await Exam.findById(examId);
  if (!exam) {
    const err = new Error('Exam not found');
    err.statusCode = 404;
    throw err;
  }
  const nextLocked = payload.resultLocked !== undefined && payload.resultLocked !== ''
    ? parseBooleanFlag(payload.resultLocked, !Boolean(exam.resultLocked))
    : !Boolean(exam.resultLocked);
  exam.resultLocked = nextLocked;
  if (nextLocked && !exam.publishedAt) {
    exam.publishedAt = new Date();
    exam.publishedByName = reqUser?.name || reqUser?.email || 'Administrator';
  }
  await exam.save();

  await ActivityLog.create({
    userId: reqUser?.id || null,
    userName: reqUser?.name || reqUser?.email || 'Administrator',
    userEmail: reqUser?.email || '',
    userRole: reqUser?.role || 'ADMIN',
    module: 'Examination',
    subModule: 'Results',
    action: nextLocked ? 'LOCK_EXAM_RESULTS' : 'UNLOCK_EXAM_RESULTS',
    actionType: 'STATUS',
    description: `${nextLocked ? 'Locked' : 'Unlocked'} exam "${exam.examName}" results`,
    endpoint: '/api/reports/exam-marks-verification/action',
    targetEntity: { entityType: 'Exam', entityId: String(exam._id), name: exam.examName },
    status: 'SUCCESS',
  }).catch(() => {});

  return { examId: String(exam._id), resultLocked: exam.resultLocked };
}

// ---------------------------------------------------------------------------
// Catalog & Exports
// ---------------------------------------------------------------------------

const makeExamProgramFilter = () => ({
  key: 'examId',
  label: 'Exam & Program',
  type: 'select',
  optionsSource: 'exams',
  multi: false,
  searchable: true,
});

const CATALOG = [
  {
    key: 'exam-institutional-analysis',
    pageNumber: 19,
    module: 'Examination',
    category: 'Examination',
    categoryKey: 'examination',
    rbacModule: 'Examination',
    rbacSubModule: 'results',
    title: 'Institutional Examination Analysis',
    purpose: 'Pass, fail and attendance counts per program, graded with the Grading Setup schemes. Click a program to open the Class Result Gazette for its classes.',
    filterSchema: examOutcomeFilters(),
  },
  {
    key: 'exam-class-gazette',
    pageNumber: 20,
    module: 'Examination',
    category: 'Examination',
    categoryKey: 'examination',
    rbacModule: 'Examination',
    rbacSubModule: 'results',
    title: 'Class Result Gazette',
    purpose: 'Official subject-by-subject class result sheet with totals, percentages, grades, and approval signatures.',
    signatures: ['Class Teacher', 'Examination In-Charge', 'Principal'],
    filterSchema: [
      { key: 'sessionId', label: 'Academic Session', type: 'select', optionsSource: 'sessions' },
      examProgramFilter(),
      { key: 'classId', label: 'Class', type: 'select', optionsSource: 'classes', requires: ['examProgram'] },
      { key: 'sectionId', label: 'Section', type: 'select', optionsSource: 'sections' },
      examOutcomeFilters().find(f => f.key === 'resultStatus'),
    ],
  },
  {
    key: 'exam-student-result-card',
    pageNumber: 21,
    module: 'Examination',
    category: 'Examination',
    categoryKey: 'examination',
    rbacModule: 'Examination',
    rbacSubModule: 'results',
    title: 'Individual Student Result Card',
    purpose: 'Result card of a student for each selected exam, one after another (graded like official results).',
    filterSchema: [
      { key: 'studentId', label: 'Student', type: 'select', optionsSource: 'students', searchable: true },
      { key: 'examIds', label: 'Exam(s)', type: 'select', optionsSource: 'studentExams', requires: ['studentId'] },
    ],
  },
  {
    key: 'exam-subject-performance',
    pageNumber: 22,
    module: 'Examination',
    category: 'Examination',
    categoryKey: 'examination',
    rbacModule: 'Examination',
    rbacSubModule: 'results',
    title: 'Subject-wise Performance',
    purpose: 'Evaluate pass rates, average percentages, and top scores per subject across cohorts and teachers.',
    filterSchema: [
      makeExamProgramFilter(),
      { key: 'classId', label: 'Class', type: 'select', optionsSource: 'classes' },
      { key: 'subjectId', label: 'Subject', type: 'select', optionsSource: 'subjects' },
      { key: 'teacherId', label: 'Teacher', type: 'select', optionsSource: 'teachers' },
    ],
  },
  {
    key: 'exam-position-holders',
    pageNumber: 23,
    module: 'Examination',
    category: 'Examination',
    categoryKey: 'examination',
    rbacModule: 'Examination',
    rbacSubModule: 'results',
    title: 'Position Holders & Merit List',
    purpose: 'Official result positions for a class exam (same order as Results), with grade, result and remarks. Click a student to open their result card.',
    filterSchema: [
      makeExamProgramFilter(),
      { key: 'sectionId', label: 'Section', type: 'select', optionsSource: 'sections', requires: ['examId'] },
      {
        key: 'gender',
        label: 'Gender',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All' },
          { value: 'Male', label: 'Male' },
          { value: 'Female', label: 'Female' },
          { value: 'Other', label: 'Other' },
        ],
      },
    ],
  },
  {
    key: 'exam-failures-supplementary',
    pageNumber: 24,
    module: 'Examination',
    category: 'Examination',
    categoryKey: 'examination',
    rbacModule: 'Examination',
    rbacSubModule: 'results',
    title: 'Failures & Supplementary Candidates',
    purpose: 'Every failed student (absent ones included) with the failed subjects, marks against pass marks, and supplementary / repeat eligibility.',
    filterSchema: [
      makeExamProgramFilter(),
      { key: 'classId', label: 'Class', type: 'select', optionsSource: 'classes' },
      { key: 'subjectId', label: 'Subject', type: 'select', optionsSource: 'subjects' },
      {
        key: 'eligibility',
        label: 'Eligibility',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All failed students' },
          { value: 'SUPPLEMENTARY', label: 'Supplementary eligible (1 subject)' },
          { value: 'REPEAT', label: 'Repeat' },
          { value: 'ABSENT', label: 'Absent in a paper' },
        ],
      },
      { key: 'search', label: 'Search student', type: 'text', placeholder: 'Name, father name or roll no...' },
    ],
  },
  {
    key: 'exam-grade-distribution',
    pageNumber: 25,
    module: 'Examination',
    category: 'Examination',
    categoryKey: 'examination',
    rbacModule: 'Examination',
    rbacSubModule: 'results',
    title: 'Grade Distribution',
    purpose: 'Students per grade of the Grading Setup scheme, graded like official results. Click a grade to see its students.',
    inlineActions: [
      {
        name: 'save-grade-scheme',
        key: 'save-grade-scheme',
        label: 'Grading Setup',
        scope: 'report',
        fields: [
          { key: 'name', label: 'Scheme Name', type: 'text', defaultValue: 'Standard Grading', placeholder: 'e.g. Standard 2026' },
          { key: 'passPercentage', label: 'Pass Percentage (%)', type: 'number', defaultValue: 50, placeholder: '50' },
          {
            key: 'preset',
            label: 'Grade Scale',
            type: 'select',
            defaultValue: 'STANDARD',
            options: [
              { value: 'STANDARD', label: 'Standard (A+ 90, A 80, B 70, C 60, D 50)' },
              { value: 'LENIENT', label: 'Relaxed (A+ 85, A 75, B 65, C 55, D 40)' },
              { value: 'STRICT', label: 'Strict (A+ 92, A 85, B 75, C 65, D 55)' },
            ],
          },
          {
            key: 'tieBreakRule',
            label: 'Position Tie-Break',
            type: 'select',
            defaultValue: 'HIGHEST_PERCENTAGE',
            options: [
              { value: 'HIGHEST_PERCENTAGE', label: 'Higher Total % First' },
              { value: 'HIGHER_CORE_MARKS', label: 'Highest Subject Mark First' },
              { value: 'EARLIER_ROLL', label: 'Earlier Roll Number' },
            ],
          },
          { key: 'bandsText', label: 'Custom Ranges (Optional)', type: 'text', placeholder: 'Optional: A+:90-100, A:80-89, B:70-79, C:60-69, D:50-59, F:0-49' },
          {
            key: 'isDefault',
            label: 'Set as Default',
            type: 'select',
            defaultValue: 'true',
            options: [
              { value: 'true', label: 'Yes — Set as Default' },
              { value: 'false', label: 'No — Keep Additional' },
            ],
          },
        ],
      },
    ],
    filterSchema: [
      makeExamProgramFilter(),
      { key: 'classId', label: 'Class', type: 'select', optionsSource: 'classes' },
    ],
  },
  {
    key: 'exam-marks-verification',
    pageNumber: 26,
    module: 'Examination',
    category: 'Examination',
    categoryKey: 'examination',
    rbacModule: 'Examination',
    rbacSubModule: 'marks',
    altRbacModule: 'Examination',
    altRbacSubModule: 'results',
    title: 'Marks Entry & Verification',
    purpose: 'Marks entry across the institution, one row per class sheet; click a class for its students x subjects marks sheet with who entered each mark and when. Verifying and locking need the "Verify & Lock Marks" permission.',
    inlineActions: [
      {
        name: 'verify-subject-marks',
        requires: { module: 'Examination', subModule: 'marks', action: 'verify' },
        key: 'verify-subject-marks',
        label: 'Verify Marks',
        scope: 'row',
        fields: [
          {
            key: 'verified',
            label: 'Verification Status',
            type: 'select',
            defaultValue: 'true',
            options: [
              { value: 'true', label: 'Verify & Approve Marks' },
              { value: 'false', label: 'Mark Pending Review' },
            ],
          },
        ],
      },
      {
        name: 'toggle-exam-lock',
        requires: { module: 'Examination', subModule: 'marks', action: 'verify' },
        key: 'toggle-exam-lock',
        label: 'Lock / Unlock',
        scope: 'row',
        fields: [
          {
            key: 'resultLocked',
            label: 'Result Lock',
            type: 'select',
            defaultValue: 'true',
            options: [
              { value: 'true', label: 'Lock Exam Results' },
              { value: 'false', label: 'Unlock Exam Results' },
            ],
          },
        ],
      },
    ],
    filterSchema: [
      makeExamProgramFilter(),
      { key: 'classId', label: 'Class', type: 'select', optionsSource: 'classes' },
      { key: 'sectionId', label: 'Section', type: 'select', optionsSource: 'sections' },
      { key: 'studentId', label: 'Student', type: 'select', optionsSource: 'students', searchable: true },
      { key: 'subjectId', label: 'Subject', type: 'select', optionsSource: 'subjects' },
      { key: 'teacherId', label: 'Teacher', type: 'select', optionsSource: 'teachers' },
      {
        key: 'status',
        label: 'Status',
        type: 'select',
        options: [
          { value: 'ALL', label: 'All' },
          { value: 'PENDING_VERIFICATION', label: 'Pending Verification' },
          { value: 'VERIFIED', label: 'Verified' },
          { value: 'MISSING', label: 'Missing Marks' },
        ],
      },
    ],
  },
  {
    key: 'exam-attendance-absenteeism',
    pageNumber: 27,
    module: 'Examination',
    category: 'Examination',
    categoryKey: 'examination',
    rbacModule: 'Examination',
    rbacSubModule: 'exams',
    altRbacModule: 'Examination',
    altRbacSubModule: 'results',
    title: 'Exam Attendance & Absenteeism',
    purpose: 'Monitor paper-by-paper examination attendance and absenteeism from scheduled papers and exam marks.',
    filterSchema: [
      { key: 'sessionId', label: 'Academic Session', type: 'select', optionsSource: 'sessions' },
      examProgramFilter(),
      { key: 'classId', label: 'Class', type: 'select', optionsSource: 'classes', requires: ['examProgram'] },
      { key: 'subjectId', label: 'Subject', type: 'select', optionsSource: 'subjects' },
    ],
  },
];

const HANDLERS = {
  'exam-institutional-analysis': buildInstitutionalAnalysis,
  'exam-class-gazette': buildClassGazette,
  'exam-student-result-card': buildStudentResultCard,
  'exam-subject-performance': buildSubjectPerformance,
  'exam-position-holders': buildPositionHolders,
  'exam-failures-supplementary': buildFailuresSupplementary,
  'exam-grade-distribution': buildGradeDistribution,
  'exam-marks-verification': buildMarksVerification,
  'exam-attendance-absenteeism': buildExamAttendanceAbsenteeism,
};

const ACTIONS = {
  'save-grade-scheme': saveGradeSchemeAction,
  'verify-subject-marks': verifySubjectMarksAction,
  'toggle-exam-lock': toggleExamLockAction,
};

module.exports = {
  CATALOG,
  HANDLERS,
  ACTIONS,
  resolveGradeScheme,
  computeGradeWithScheme,
};
