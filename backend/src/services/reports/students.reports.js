const mongoose = require('mongoose');
const {
  Student,
  Program,
  Class,
  Section,
  AcademicSession,
  Attendance,
  FeeChallan,
  ExtraChallan,
  Exam,
  ExamMarks,
  FeeStructure,
  ExamResult,
  FrontOfficeInquiry,
  HostelRegistration,
  HostelChallan,
  Staff,
  User,
  FeeHead,
  FeeChallanLine,
  ExtraChallanLine,
  HostelChallanLine,
  StudentCreditLedger,
} = require('../../models');
const { loadChallanLines } = require('./feeCalculations');
const { loadExtraChallanLines } = require('../extra.payment.service');
const { loadHostelChallanLines } = require('../hostel.payment.service');
const { computeInstallmentMoney, installmentForChallan } = require('../fee.installments.sync');
const {
  ACTIVE_STUDENT_FILTER,
  buildStudentStatusCondition,
  isStudentActive,
} = require('../../utils/studentStatus');
const { buildStudentSearchCondition, escapeRegex } = require('../../utils/studentSearch');
const { tally } = require('../../utils/attendanceStatus');
const { loadCalendar, loadSessions } = require('../workingDays');
const {
  parseMulti,
  toObjectIds,
  applyMultiIdFilter,
  applyMultiStringFilter,
  formatRs,
  formatNum,
  formatPct,
  formatDate,
  fullName,
  maskValue,
  loadUserPermissions,
  canViewPrivateData,
  resolveSession,
} = require('./reportHelpers');

const STANDARD_DOC_LABELS = {
  photograph: 'Passport Photograph',
  cnicCopy: 'CNIC / Form B Copy',
  matricDmc: 'Matric DMC',
  guardianContact: 'Guardian Contact / CNIC',
  characterCertificate: 'Character Certificate',
  pictures: 'Passport Photograph',
  formB: 'Form B / CNIC Copy',
  dmcMatric: 'Matric DMC',
  dmcIntermediate: 'Intermediate DMC',
  fatherCnic: 'Father / Guardian CNIC',
  migration: 'Migration Certificate',
  affidavit: 'Affidavit / Character Certificate',
  admissionForm: 'Admission Form',
};
const STANDARD_DOC_KEYS = [
  'photograph',
  'cnicCopy',
  'matricDmc',
  'guardianContact',
  'characterCertificate',
];

// ponytail: support both reportEngine ctx ({ reqUser, permCtx, sessionCtx }) and direct (query, user) calls
async function resolveCtx(query = {}, ctxOrUser = null) {
  if (ctxOrUser && (ctxOrUser.permCtx || ctxOrUser.sessionCtx || ctxOrUser.reqUser !== undefined)) {
    return {
      reqUser: ctxOrUser.reqUser || null,
      permCtx: ctxOrUser.permCtx || await loadUserPermissions(ctxOrUser.reqUser || null),
      sessionCtx: ctxOrUser.sessionCtx || await resolveSession(query.sessionId),
    };
  }
  const [permCtx, sessionCtx] = await Promise.all([
    loadUserPermissions(ctxOrUser),
    resolveSession(query.sessionId),
  ]);
  return { reqUser: ctxOrUser, permCtx, sessionCtx };
}

function buildSessionCondition(sessionId) {
  const sIds = toObjectIds(sessionId);
  if (sIds.length === 0) return null;
  const val = sIds.length === 1 ? sIds[0] : { $in: sIds };
  return { $or: [{ sessionId: val }, { 'academicRecords.sessionId': val }] };
}

function resolveStatusFilter(rawStatus, defaultActive = true) {
  const values = parseMulti(rawStatus)
    .map((v) => v.trim().toUpperCase())
    .filter(Boolean);
  if (values.length === 0) {
    return { cond: defaultActive ? ACTIVE_STUDENT_FILTER : null, label: defaultActive ? 'ACTIVE (Default)' : 'All Statuses', isDefaultActive: defaultActive };
  }
  if (values.includes('ALL')) return { cond: null, label: 'All Statuses', isDefaultActive: false };
  if (values.length === 1 && values[0] === 'ACTIVE') return { cond: ACTIVE_STUDENT_FILTER, label: 'ACTIVE', isDefaultActive: false };
  const statusOr = [];
  if (values.includes('ACTIVE')) statusOr.push(ACTIVE_STUDENT_FILTER);
  const other = values.filter((v) => v !== 'ACTIVE');
  if (other.length > 0) statusOr.push(buildStudentStatusCondition(other.join(',')));
  return {
    cond: statusOr.length === 1 ? statusOr[0] : { $or: statusOr },
    label: values.join(', '),
    isDefaultActive: false,
  };
}

function parseClassSectionFilter(query = {}) {
  let programId = query.programId;
  let classId = query.classId;
  let sectionId = query.sectionId;
  const raw = query.classSection || query.programClassSection;
  if (raw && typeof raw === 'string' && raw !== 'all') {
    const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
    for (const part of parts) {
      if (part.startsWith('sec:')) {
        sectionId = sectionId ? `${sectionId},${part.slice(4)}` : part.slice(4);
      } else if (part.startsWith('cls:')) {
        classId = classId ? `${classId},${part.slice(4)}` : part.slice(4);
      } else if (part.startsWith('prg:')) {
        programId = programId ? `${programId},${part.slice(4)}` : part.slice(4);
      } else if (mongoose.Types.ObjectId.isValid(part)) {
        sectionId = sectionId ? `${sectionId},${part}` : part;
      }
    }
  }
  return { programId, classId, sectionId };
}

async function resolveSelectedStudentFilters(query = {}, extra = {}) {
  const out = [];

  if (query.classSection && query.classSection !== 'all') {
    const raw = String(query.classSection).trim();
    if (raw.startsWith('sec:')) {
      const sId = raw.slice(4);
      if (mongoose.Types.ObjectId.isValid(sId)) {
        const secDoc = await Section.findById(sId).populate({ path: 'classId', populate: { path: 'programId', select: 'name' } }).lean();
        if (secDoc) {
          const clsDoc = secDoc.classId;
          const prgDoc = clsDoc?.programId;
          out.push({
            label: 'Program / Class / Section',
            value: `${prgDoc?.name || 'Program'} - ${clsDoc?.name || 'Class'} - ${secDoc.name}`,
          });
        }
      }
    } else if (raw.startsWith('cls:')) {
      const cId = raw.slice(4);
      if (mongoose.Types.ObjectId.isValid(cId)) {
        const clsDoc = await Class.findById(cId).populate('programId', 'name').lean();
        if (clsDoc) {
          out.push({
            label: 'Program / Class / Section',
            value: `${clsDoc.programId?.name || 'Program'} - ${clsDoc.name} (All Sections)`,
          });
        }
      }
    } else if (raw.startsWith('prg:')) {
      const pId = raw.slice(4);
      if (mongoose.Types.ObjectId.isValid(pId)) {
        const prgDoc = await Program.findById(pId).select('name').lean();
        if (prgDoc) {
          out.push({
            label: 'Program / Class / Section',
            value: `${prgDoc.name} (All Classes)`,
          });
        }
      }
    }
  }

  const lookups = [
    ['sessionId', AcademicSession, 'Session'],
    ...(!query.classSection ? [
      ['programId', Program, 'Program'],
      ['classId', Class, 'Class'],
      ['sectionId', Section, 'Section'],
    ] : []),
  ];
  await Promise.all(
    lookups.map(async ([key, Model, label]) => {
      if (!query[key] || query[key] === 'all') return;
      const ids = toObjectIds(query[key]);
      if (ids.length === 0) return;
      const docs = await Model.find({ _id: { $in: ids } }).select('name').lean();
      out.push({ label, value: docs.map((d) => d.name).join(', ') || String(query[key]) });
    })
  );

  if (query.staffId && query.staffId !== 'all' && mongoose.Types.ObjectId.isValid(query.staffId)) {
    const stDoc = await Staff.findById(query.staffId).select('name').lean();
    if (stDoc) {
      out.push({ label: 'Staff / Actor', value: stDoc.name });
    }
  }

  if (query.dateFrom || query.dateTo) {
    out.push({
      label: 'Date Range',
      value: `${query.dateFrom ? formatDate(query.dateFrom) : 'Start'} – ${query.dateTo ? formatDate(query.dateTo) : 'Today'}`,
    });
  }
  Object.entries(extra).forEach(([k, lbl]) => {
    if (query[k] && query[k] !== 'all') out.push({ label: lbl, value: String(query[k]) });
  });
  return out;
}

function toPlainDocsMap(rawDocs) {
  if (!rawDocs) return {};
  if (rawDocs instanceof Map) return Object.fromEntries(rawDocs.entries());
  if (typeof rawDocs === 'string') {
    try {
      const parsed = JSON.parse(rawDocs);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof rawDocs === 'object' ? rawDocs : {};
}

// =============================================================================
// Page 7: Student admission and withdrawl register
// =============================================================================
async function runMasterRegister(query = {}, ctxOrUser = null) {
  const { permCtx } = await resolveCtx(query, ctxOrUser);
  const andConds = [];

  const sessCond = buildSessionCondition(query.sessionId);
  if (sessCond) andConds.push(sessCond);

  const { programId, classId, sectionId } = parseClassSectionFilter(query);
  const idFilter = {};
  applyMultiIdFilter(idFilter, 'programId', programId);
  applyMultiIdFilter(idFilter, 'classId', classId);
  applyMultiIdFilter(idFilter, 'sectionId', sectionId);
  if (Object.keys(idFilter).length > 0) andConds.push(idFilter);

  const genderCond = {};
  applyMultiStringFilter(genderCond, 'gender', query.gender, { caseInsensitive: true });
  if (Object.keys(genderCond).length > 0) {
    andConds.push(genderCond);
  }

  const { cond: statusCond, label: statusLabel, isDefaultActive } = resolveStatusFilter(query.status, false);
  if (statusCond) andConds.push(statusCond);

  const canReadPrivate = canViewPrivateData(permCtx, 'Students', 'records', 'read');
  let searchCond = null;
  if (query.search && String(query.search).trim()) {
    const extraFields = canReadPrivate
      ? ['parentOrGuardianPhone', 'studentCnic', 'admissionFormNumber']
      : ['admissionFormNumber'];
    searchCond = buildStudentSearchCondition(query.search, { extraFields });
    if (searchCond) andConds.push(searchCond);
  }

  const mongoQuery = andConds.length > 0 ? { $and: andConds } : {};

  // Compute status counts across cohort (matching non-status filters)
  const baseConds = [];
  if (sessCond) baseConds.push(sessCond);
  if (Object.keys(idFilter).length > 0) baseConds.push(idFilter);
  if (Object.keys(genderCond).length > 0) baseConds.push(genderCond);
  if (searchCond) baseConds.push(searchCond);
  const baseMatch = baseConds.length > 0 ? { $match: { $and: baseConds } } : null;

  const queries = [
    Student.find(mongoQuery)
      .populate('programId', 'name')
      .populate('classId', 'name')
      .populate('sectionId', 'name')
      .populate('scholarshipStaffId', 'name staffId')
      .sort({ rollNumber: 1, fName: 1 })
      .lean(),
    resolveSelectedStudentFilters(query, {
      gender: 'Gender',
      search: 'Search',
    }),
  ];

  if (mongoose.connection.readyState === 1 && typeof Student.aggregate === 'function') {
    queries.push(
      Student.aggregate([
        ...(baseMatch ? [baseMatch] : []),
        { $group: { _id: { $toUpper: '$status' }, count: { $sum: 1 } } },
      ]).catch(() => [])
    );
  } else {
    queries.push(Promise.resolve([]));
  }

  const [students, selectedFilters, statusAgg] = await Promise.all(queries);
  selectedFilters.push({ label: 'Status', value: statusLabel });

  const statusCounts = {};
  (statusAgg || []).forEach((item) => {
    const k = String(item._id || '').toUpperCase();
    if (k) statusCounts[k] = (statusCounts[k] || 0) + (item.count || 0);
  });
  if (Object.keys(statusCounts).length === 0 && students.length > 0) {
    students.forEach((s) => {
      const k = String(s.status || 'ACTIVE').toUpperCase();
      statusCounts[k] = (statusCounts[k] || 0) + 1;
    });
  }

  let femaleCount = 0;
  let maleCount = 0;
  const programSet = new Set();

  const rows = students.map((s) => {
    const g = String(s.gender || '').trim();
    if (/^female$/i.test(g)) femaleCount += 1;
    else if (/^male$/i.test(g)) maleCount += 1;
    if (s.programId?._id || s.programId) programSet.add(String(s.programId?._id || s.programId));

    const sName = fullName(s) || '—';
    const roll = s.rollNumber || '—';
    const father = s.fatherOrguardian || '—';
    const pName = s.programId?.name || '—';
    const cName = s.classId?.name || '—';
    const secName = s.sectionId?.name || 'Unassigned';
    const comboProgClassSec = [pName, cName, secName].filter((v) => v && v !== '—').join(' - ') || '—';

    const authVal = s.scholarshipAuthority === 'Others' && s.scholarshipAuthorityOther
      ? s.scholarshipAuthorityOther
      : (s.scholarshipAuthority || '');
    const staffVal = s.scholarshipStaffName || (s.scholarshipStaffId?.name ? `${s.scholarshipStaffId.name}${s.scholarshipStaffId.staffId ? ` (${s.scholarshipStaffId.staffId})` : ''}` : '');

    const referralParts = [];
    if (staffVal) referralParts.push(`Staff: ${staffVal}`);
    if (authVal) referralParts.push(`Auth: ${authVal}`);
    const referral = referralParts.length > 0 ? referralParts.join('\n') : '—';

    return {
      id: String(s._id),
      studentInfo: `${sName}\nRoll #: ${roll} • S/O: ${father}`,
      rollNumber: roll,
      studentName: sName,
      fatherOrguardian: father,
      programClassSection: comboProgClassSec,
      programName: pName,
      className: cName,
      sectionName: secName,
      decidedPackage: formatRs(s.tuitionFee || 0),
      tuitionFee: s.tuitionFee || 0,
      referral,
      gender: g || '—',
      guardianPhone: canReadPrivate
        ? (s.parentOrGuardianPhone || '—')
        : maskValue(s.parentOrGuardianPhone),
      status: s.status || 'ACTIVE',
      drilldownKey: 'students-profile-360',
      drilldownFilters: { studentId: String(s._id) },
    };
  });

  const firstKpiLabel = statusLabel === 'ALL' || statusLabel === 'All Statuses' ? 'All students' : isDefaultActive || statusLabel === 'ACTIVE' ? 'Active students' : 'Matching students';
  const activeCount = isDefaultActive || statusLabel === 'ACTIVE'
    ? rows.length
    : (statusCounts.ACTIVE || statusCounts.Active || 0);

  const statusSubtitle = [
    `Active: ${formatNum(statusCounts.ACTIVE || activeCount || 0)}`,
    statusCounts.EXPELLED ? `Expelled: ${formatNum(statusCounts.EXPELLED)}` : null,
    statusCounts.STRUCK_OFF ? `Struck Off: ${formatNum(statusCounts.STRUCK_OFF)}` : null,
    statusCounts.GRADUATED ? `Graduated: ${formatNum(statusCounts.GRADUATED)}` : null,
    statusCounts.TRANSFERRED ? `Transferred: ${formatNum(statusCounts.TRANSFERRED)}` : null,
    statusCounts.PENDING ? `Pending: ${formatNum(statusCounts.PENDING)}` : null,
  ].filter(Boolean).join(' • ') || `Active: ${formatNum(rows.length)}`;

  return {
    selectedFilters,
    kpis: [
      {
        label: firstKpiLabel,
        value: formatNum(rows.length),
        subtitle: statusSubtitle,
        subtext: statusSubtitle,
      },
      { label: 'Female', value: formatNum(femaleCount) },
      { label: 'Male', value: formatNum(maleCount) },
      { label: 'Programs', value: formatNum(programSet.size) },
    ],
    columns: [
      { key: 'studentInfo', label: 'Student / Roll # / Father' },
      { key: 'programClassSection', label: 'Program / Class / Section' },
      { key: 'decidedPackage', label: 'Decided package', align: 'right' },
      { key: 'referral', label: 'Referral' },
      { key: 'gender', label: 'Gender' },
      { key: 'guardianPhone', label: 'Guardian phone' },
      { key: 'status', label: 'Status' },
    ],
    rows,
    totalsRow: null,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: !canReadPrivate ? 'warning' : 'info',
      message: !canReadPrivate
        ? `Showing ${rows.length} students. Guardian contact numbers are masked based on your Students records permissions.`
        : `Showing ${rows.length} student records across ${programSet.size} program(s) (${maleCount} male, ${femaleCount} female).`,
    },
  };
}

// =============================================================================
// Page 8: Students — Class & Section Strength
// =============================================================================
async function runClassStrength(query = {}, ctxOrUser = null) {
  await resolveCtx(query, ctxOrUser);
  const andConds = [];

  const sessCond = buildSessionCondition(query.sessionId);
  if (sessCond) andConds.push(sessCond);

  const { programId, classId, sectionId } = parseClassSectionFilter(query);
  const idFilter = {};
  applyMultiIdFilter(idFilter, 'programId', programId);
  applyMultiIdFilter(idFilter, 'classId', classId);
  applyMultiIdFilter(idFilter, 'sectionId', sectionId);
  if (Object.keys(idFilter).length > 0) andConds.push(idFilter);

  const { cond: statusCond, label: statusLabel } = resolveStatusFilter(query.status, true);
  if (statusCond) andConds.push(statusCond);

  const mongoQuery = andConds.length > 0 ? { $and: andConds } : {};

  const [rawStudents, programs, classes, sections, selectedFilters] = await Promise.all([
    Student.find(mongoQuery).select('_id programId classId sectionId gender').lean(),
    Program.find().select('name').lean(),
    Class.find().select('name programId').lean(),
    Section.find().select('name classId capacity').lean(),
    resolveSelectedStudentFilters(query),
  ]);
  selectedFilters.push({ label: 'Status', value: statusLabel });

  const progMap = new Map(programs.map((p) => [String(p._id), p]));
  const classMap = new Map(classes.map((c) => [String(c._id), c]));
  const secMap = new Map(sections.map((s) => [String(s._id), s]));

  // Deduplicate distinct student _id and group by (programId, classId, sectionId)
  const seenStudents = new Set();
  const groups = new Map();
  const distinctPrograms = new Set();

  for (const s of rawStudents) {
    const sid = String(s._id);
    if (seenStudents.has(sid)) continue;
    seenStudents.add(sid);

    const pId = String(s.programId || '');
    const cId = String(s.classId || '');
    const secId = s.sectionId ? String(s.sectionId) : 'UNASSIGNED';
    if (pId) distinctPrograms.add(pId);

    const key = `${pId}::${cId}::${secId}`;
    let bucket = groups.get(key);
    if (!bucket) {
      const pDoc = progMap.get(pId);
      const cDoc = classMap.get(cId);
      const secDoc = secId !== 'UNASSIGNED' ? secMap.get(secId) : null;
      bucket = {
        programId: pId,
        classId: cId,
        sectionId: secId === 'UNASSIGNED' ? '' : secId,
        programName: pDoc?.name || 'Unassigned',
        className: cDoc?.name || 'Unassigned',
        sectionName: secDoc?.name || 'Unassigned',
        male: 0,
        female: 0,
        total: 0,
        capacityNum: secDoc && secDoc.capacity !== undefined && secDoc.capacity !== null ? Number(secDoc.capacity) : null,
      };
      groups.set(key, bucket);
    }

    const g = String(s.gender || '').trim();
    if (/^male$/i.test(g)) bucket.male += 1;
    else if (/^female$/i.test(g)) bucket.female += 1;
    bucket.total += 1;
  }

  const rows = Array.from(groups.values())
    .sort(
      (a, b) =>
        a.programName.localeCompare(b.programName) ||
        a.className.localeCompare(b.className) ||
        a.sectionName.localeCompare(b.sectionName)
    )
    .map((b) => {
      const cap = b.capacityNum;
      const combo = `${b.programName} - ${b.className} - ${b.sectionName}`;
      return {
        id: `${b.programId}-${b.classId}-${b.sectionId || 'none'}`,
        programClassSection: combo,
        programName: b.programName,
        className: b.className,
        sectionName: b.sectionName,
        male: b.male,
        female: b.female,
        total: b.total,
        capacity: cap !== null ? cap : '—',
        occupancyPct: cap && cap > 0 ? formatPct(b.total, cap) : '—',
        _capNum: cap || 0,
        drilldownKey: 'students-master-register',
        drilldownFilters: {
          programId: b.programId || undefined,
          classId: b.classId || undefined,
          sectionId: b.sectionId || undefined,
        },
      };
    });

  const totalStrength = rows.reduce((sum, r) => sum + r.total, 0);
  const totalMale = rows.reduce((sum, r) => sum + r.male, 0);
  const totalFemale = rows.reduce((sum, r) => sum + r.female, 0);
  const totalCap = rows.reduce((sum, r) => sum + r._capNum, 0);
  const avgPerSection = rows.length > 0 ? (totalStrength / rows.length).toFixed(1) : '0';

  const overcrowded = rows.filter((r) => r._capNum > 0 && r.total > r._capNum);

  return {
    selectedFilters,
    kpis: [
      { label: 'Total strength', value: formatNum(totalStrength) },
      { label: 'Programs', value: formatNum(distinctPrograms.size) },
      { label: 'Sections', value: formatNum(rows.length) },
      { label: 'Average per section', value: avgPerSection },
    ],
    columns: [
      { key: 'programClassSection', label: 'Program / Class / Section' },
      { key: 'male', label: 'Male', align: 'right' },
      { key: 'female', label: 'Female', align: 'right' },
      { key: 'total', label: 'Total', align: 'right' },
      { key: 'capacity', label: 'Capacity', align: 'right' },
      { key: 'occupancyPct', label: 'Occupancy %', align: 'right' },
    ],
    rows,
    totalsRow: rows.length > 0
      ? {
          programClassSection: `Total (${rows.length} sections)`,
          programName: 'Total',
          className: '',
          sectionName: `${rows.length} section(s)`,
          male: totalMale,
          female: totalFemale,
          total: totalStrength,
          capacity: totalCap > 0 ? totalCap : '—',
          occupancyPct: totalCap > 0 ? formatPct(totalStrength, totalCap) : '—',
        }
      : null,
    charts: rows.length > 0
      ? [{
          type: 'bar',
          title: 'Section Strength Distribution',
          xKey: 'label',
          height: 330,
          compact: true,
          data: rows.slice(0, 30).map((r) => ({
            label: r.programClassSection,
            male: r.male,
            female: r.female,
          })),
          series: [
            { dataKey: 'male', label: 'Male' },
            { dataKey: 'female', label: 'Female' },
          ],
        }]
      : [],
    secondaryTables: [],
    insight: {
      severity: overcrowded.length > 0 ? 'warning' : 'info',
      message:
        overcrowded.length > 0
          ? `${overcrowded.length} section(s) exceed configured capacity (${overcrowded.map((r) => `${r.className} - ${r.sectionName}`).join(', ')}).`
          : `Total headcount is ${totalStrength} across ${rows.length} section(s) (average ${avgPerSection} students/section).`,
    },
  };
}

// =============================================================================
// Page 9: Students — Student 360° Profile
// =============================================================================
async function runStudentProfile360(query = {}, ctxOrUser = null) {
  const { permCtx } = await resolveCtx(query, ctxOrUser);
  const selectedFilters = await resolveSelectedStudentFilters(query);

  let student = null;
  if (query.studentId && mongoose.Types.ObjectId.isValid(query.studentId)) {
    student = await Student.findById(query.studentId)
      .populate('programId', 'name')
      .populate('classId', 'name')
      .populate('sectionId', 'name')
      .populate('sessionId', 'name')
      .lean();
  }

  if (!student) {
    return {
      selectedFilters,
      kpis: [
        { label: 'Attendance %', value: '—' },
        { label: 'Fee paid', value: formatRs(0) },
        { label: 'Fee balance', value: formatRs(0) },
        { label: 'Latest exam %', value: '—' },
      ],
      columns: [
        { key: 'area', label: 'Area' },
        { key: 'details', label: 'Details' },
        { key: 'statusUpdate', label: 'Status / latest update' },
      ],
      rows: [],
      totalsRow: null,
      charts: [],
      secondaryTables: [],
      insight: {
        severity: 'info',
        message: 'Please search and select a student above to generate the Student 360° Profile.',
      },
    };
  }

  const progName = student.programId?.name || '';
  const clsName = student.classId?.name || '';
  const secName = student.sectionId?.name || '';
  const acadPath = progName && clsName && secName
    ? `${progName}--${clsName}-${secName}`
    : progName && clsName
    ? `${progName}--${clsName}`
    : [progName, clsName, secName].filter(Boolean).join('-');
  const fatherName = student.fatherOrguardian || student.fatherName || '';
  const studentName = fullName(student);
  const nameWithFather = fatherName ? `${studentName}/${fatherName}` : studentName;
  const rollPrefix = student.rollNumber ? `${student.rollNumber} -- ` : '';

  selectedFilters.unshift({
    label: 'Student',
    value: `${rollPrefix}${nameWithFather}${acadPath ? ` (${acadPath})` : ''}`,
  });

  const [attendanceRecs, feeChallans, extraChallans, examResults, linkedInquiry] = await Promise.all([
    Attendance.find({ studentId: student._id, role: 'STUDENT' })
      .sort({ date: 1 })
      .lean(),
    FeeChallan.find({ studentId: student._id, status: { $ne: 'VOID' } })
      .sort({ dueDate: 1 })
      .lean(),
    ExtraChallan.find({ studentId: student._id, status: { $ne: 'VOID' } })
      .sort({ dueDate: 1 })
      .lean(),
    ExamResult.find({ studentId: student._id })
      .populate('examId', 'examName type startDate')
      .sort({ createdAt: -1 })
      .lean(),
    student.inquiryId ? FrontOfficeInquiry.findById(student.inquiryId).lean() : Promise.resolve(null),
  ]);

  let hostelChallans = [];
  if (mongoose.connection.readyState === 1) {
    try {
      const regDocs = await HostelRegistration.find({ studentId: student._id }).select('_id').lean();
      const regIds = (regDocs || []).map((r) => r._id);
      if (regIds.length > 0) {
        hostelChallans = await HostelChallan.find({ registrationId: { $in: regIds }, status: { $ne: 'VOID' } })
          .sort({ dueDate: 1 })
          .lean();
      }
    } catch (e) {
      hostelChallans = [];
    }
  }

  const showPrivate = canViewPrivateData(permCtx, 'Students', 'records');

  // Attendance: shared rules (utils/attendanceStatus.js); days the calendar has off are not counted
  const attDates = attendanceRecs.map(a => String(a.date || '').slice(0, 10)).filter(Boolean).sort();
  const attCal = attDates.length ? await loadCalendar(attDates[0], attDates[attDates.length - 1]) : null;
  const countedRecs = attendanceRecs.filter(a => a.date && !attCal.offDay(String(a.date).slice(0, 10), a.classId, a.sectionId));
  const attTotal = tally(countedRecs);
  const presentDays = attTotal.present;
  const absentDays = attTotal.absent;
  const leaveDays = attTotal.leave;
  const shortLeaveDays = attTotal.shortLeave;
  const markedDays = presentDays + absentDays + leaveDays;
  const attPctStr = attTotal.rate === null ? '—' : `${attTotal.rate.toFixed(1)}%`;
  const latestAttDate = attDates[attDates.length - 1] || '';

  const byMonth = new Map();
  for (const a of countedRecs) {
    const key = String(a.date).slice(0, 7);
    if (!byMonth.has(key)) byMonth.set(key, []);
    byMonth.get(key).push(a);
  }
  const monthlyAttendance = [...byMonth.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, recs]) => {
      const t = tally(recs);
      const [y, mo] = key.split('-').map(Number);
      return {
        key,
        label: new Date(y, mo - 1, 1).toLocaleString('en-US', { month: 'short', year: 'numeric' }),
        workingDays: t.present + t.absent + t.leave,
        presents: t.present,
        absents: t.absent,
        leaves: t.leave,
        shortLeaves: t.shortLeave,
        attendancePct: t.rate,
        pctStr: t.rate === null ? '—' : `${t.rate.toFixed(1)}%`,
      };
    });

  // Fee: every amount comes from the challan items (the same numbers as the fee reports and the dashboard).
  // Each challan shows its OWN charges only; arrears carried to a newer challan stay on the older challan they
  // belong to, so carried-forward challans are listed too and every rupee is counted once.
  const [feeLines, extraLines, hostelLines, creditRows] = await Promise.all([
    loadChallanLines(feeChallans, { FeeChallanLine, FeeHead }),
    loadExtraChallanLines(extraChallans, { ExtraChallanLine, FeeHead }),
    loadHostelChallanLines(hostelChallans, { HostelChallanLine, FeeHead }),
    mongoose.connection.readyState === 1
      ? StudentCreditLedger.aggregate([
          { $match: { studentId: student._id, status: 'AVAILABLE', remainingAmount: { $gt: 0 } } },
          { $group: { _id: null, total: { $sum: '$remainingAmount' } } },
        ]).catch(() => [])
      : Promise.resolve([]),
  ]);
  const advanceCreditHeld = Number(creditRows?.[0]?.total || 0);
  const CLOSED_FEE = new Set(['PAID', 'SETTLED']);
  const today = new Date();
  let feePaid = 0;
  let feeBalance = 0;
  let overdueCount = 0;
  const unreadable = [];

  const challanRow = (c, type, linesById, isBase) => {
    const entry = linesById.get(String(c._id));
    if (!entry || entry.origin === 'error') {
      unreadable.push(c.challanNo || c.challanNumber || String(c._id));
      return null;
    }
    const st = String(c.status || 'PENDING').toUpperCase();
    const closed = CLOSED_FEE.has(st);
    let base = 0;
    let extra = 0;
    let disc = 0;
    let paid = 0;
    let owed = 0;
    for (const l of entry.lines) {
      const billed = Number(l.billed) || 0;
      if (isBase(l)) base += billed; else extra += billed;
      disc += Number(l.discount) || 0;
      paid += Number(l.paid) || 0;
      if (!closed) owed += Math.max(0, billed - (Number(l.discount) || 0) - (Number(l.paid) || 0));
    }
    const total = Math.max(0, base + extra - disc);
    feePaid += paid;
    feeBalance += owed;
    if (owed > 0 && st !== 'SUPERSEDED' && (st === 'OVERDUE' || (c.dueDate && new Date(c.dueDate) < today))) overdueCount += 1;
    const dueStr = c.dueDate ? formatDate(c.dueDate) : '';
    const mStr = c.month || '';
    return {
      _date: c.dueDate ? new Date(c.dueDate).getTime() : 0,
      type,
      challanNo: c.challanNo || c.challanNumber || '—',
      monthDueDate: mStr && dueStr ? `${mStr} (${dueStr})` : mStr || dueStr || '—',
      baseAmountNum: base,
      extraAmountNum: extra,
      discountAmountNum: disc,
      totalAmountNum: total,
      paidAmountNum: paid,
      remainingNum: owed,
      baseAmount: formatRs(base),
      extraAmount: formatRs(extra),
      discountAmount: formatRs(disc),
      totalAmount: formatRs(total),
      paidAmount: formatRs(paid),
      remaining: formatRs(owed),
      remainingAmount: formatRs(owed),
      status: st === 'SUPERSEDED' ? 'CARRIED FORWARD' : st,
    };
  };
  const byDue = (a, b) => a._date - b._date;
  // Base = the challan's main charge (tuition / hostel fee; an extra challan's own heads); Extra = heads, fines, late fee
  const feeChallanRows = feeChallans.map(c => challanRow(c, 'Fee Challan', feeLines, l => l.kind === 'TUITION')).filter(Boolean).sort(byDue);
  const extraChallanRows = extraChallans.map(c => challanRow(c, 'Extra Challan', extraLines, l => l.kind !== 'LATE_FEE')).filter(Boolean).sort(byDue);
  const boardingChallanRows = hostelChallans.map(c => challanRow(c, 'Boarding Challan', hostelLines, l => l.kind === 'HOSTEL_FEE')).filter(Boolean).sort(byDue);

  const combinedFeeRows = [...feeChallanRows, ...extraChallanRows, ...boardingChallanRows];
  const totalBase = combinedFeeRows.reduce((sum, r) => sum + r.baseAmountNum, 0);
  const totalExtra = combinedFeeRows.reduce((sum, r) => sum + r.extraAmountNum, 0);
  const totalDiscount = combinedFeeRows.reduce((sum, r) => sum + r.discountAmountNum, 0);
  const totalFeeAmount = combinedFeeRows.reduce((sum, r) => sum + r.totalAmountNum, 0);
  const totalPaid = combinedFeeRows.reduce((sum, r) => sum + r.paidAmountNum, 0);
  const totalRemaining = combinedFeeRows.reduce((sum, r) => sum + r.remainingNum, 0);

  // Student Installment Report rows: the decided plan, with each generated instalment's own challan money
  // (from the items, so arrears are never counted twice)
  const instMoney = computeInstallmentMoney(student.installments || [], feeChallans, feeLines);
  let rawInstallments = Array.isArray(student.installments) && student.installments.length > 0 ? student.installments : [];
  if (rawInstallments.length === 0 && feeChallanRows.length > 0) {
    // No plan stored: one row per fee challan
    rawInstallments = feeChallans
      .filter(c => feeLines.get(String(c._id))?.origin !== 'error')
      .map((c, idx) => {
        const row = feeChallanRows.find(r => r.challanNo === (c.challanNo || '—'));
        return {
          installmentNumber: c.installmentNumber || (idx + 1),
          month: c.month || '—',
          dueDate: c.dueDate,
          amount: Number(row?.baseAmountNum || 0),
          _money: row ? { totalAmount: row.totalAmountNum, discount: row.discountAmountNum, paidAmount: row.paidAmountNum, pendingAmount: row.remainingNum, status: String(c.status || 'PENDING').toUpperCase() } : null,
          _challanNo: c.challanNo,
        };
      });
  } else if (rawInstallments.length === 0 && Number(student.tuitionFee || 0) > 0) {
    rawInstallments = [{
      installmentNumber: 1,
      month: 'Admission Term',
      dueDate: student.admissionDate || student.createdAt,
      amount: Number(student.tuitionFee),
    }];
  }

  const installmentRows = rawInstallments.map((inst, idx) => {
    const instNoNum = inst.installmentNumber || (idx + 1);
    const tuitionFeeNum = Number(inst.amount ?? inst.basePayable ?? 0);
    const money = inst._money || (inst._id ? instMoney.get(String(inst._id)) : null);
    const matchedChallan = inst._challanNo
      ? { challanNo: inst._challanNo }
      : feeChallans.find(c => inst._id && installmentForChallan(student.installments || [], c)?._id && String(installmentForChallan(student.installments || [], c)._id) === String(inst._id) && String(c.status).toUpperCase() !== 'VOID');
    const isGen = Boolean(money || matchedChallan || inst.challanGenerated === true || inst.challanGenerated === 'true');
    const challanStatus = matchedChallan?.challanNo
      ? `Generated (#${matchedChallan.challanNo})`
      : isGen ? 'Generated' : 'Ungenerated';

    let discountNum;
    let paidNum;
    let remainingNum;
    let st;
    if (money) {
      discountNum = Number(money.discount || 0);
      paidNum = Number(money.paidAmount || 0);
      remainingNum = Number(money.pendingAmount || 0);
      st = money.status === 'SUPERSEDED' ? 'CARRIED FORWARD' : money.status;
    } else {
      // Not generated yet: the planned amount is still to come
      const scholarship = Boolean(student.isScholarship100 || inst.isScholarship100);
      discountNum = scholarship ? tuitionFeeNum : 0;
      paidNum = 0;
      remainingNum = Math.max(0, tuitionFeeNum - discountNum);
      st = scholarship ? 'PAID' : 'PENDING';
    }

    return {
      installmentNo: `Inst #${instNoNum}`,
      month: inst.month || '—',
      dueDate: inst.dueDate ? formatDate(inst.dueDate) : '—',
      tuitionFee: formatRs(tuitionFeeNum),
      decidedFee: formatRs(tuitionFeeNum),
      tuitionFeeNum,
      discountAmount: formatRs(discountNum),
      discount: formatRs(discountNum),
      discountNum,
      paidAmount: formatRs(paidNum),
      paidAmountNum: paidNum,
      remaining: formatRs(remainingNum),
      remainingAmount: formatRs(remainingNum),
      remainingNum,
      status: st,
      challanStatus,
    };
  });

  const totalInstallmentTuition = installmentRows.reduce((sum, r) => sum + r.tuitionFeeNum, 0);
  const totalInstallmentDiscount = installmentRows.reduce((sum, r) => sum + r.discountNum, 0);
  const totalInstallmentPaid = installmentRows.reduce((sum, r) => sum + r.paidAmountNum, 0);
  const totalInstallmentRemaining = installmentRows.reduce((sum, r) => sum + r.remainingNum, 0);
  const generatedCount = installmentRows.filter((r) => r.challanStatus.startsWith('Generated')).length;
  const ungeneratedCount = installmentRows.length - generatedCount;

  const installmentTotalsRow = {
    installmentNo: 'Decided Fee Total',
    month: `${installmentRows.length} installment(s)`,
    dueDate: '—',
    tuitionFee: formatRs(totalInstallmentTuition),
    decidedFee: formatRs(totalInstallmentTuition),
    discountAmount: formatRs(totalInstallmentDiscount),
    discount: formatRs(totalInstallmentDiscount),
    paidAmount: formatRs(totalInstallmentPaid),
    remaining: formatRs(totalInstallmentRemaining),
    status: totalInstallmentRemaining === 0 && (totalInstallmentTuition > 0 || totalInstallmentPaid > 0 || totalInstallmentDiscount > 0) ? 'CLEARED' : 'OUTSTANDING',
    challanStatus: `${generatedCount} gen / ${ungeneratedCount} ungen`,
  };

  // Documents breakdown
  const rawDocs = toPlainDocsMap(student.documents);
  const docKeys = Object.keys(rawDocs);
  const submittedDocs = [];
  const missingDocs = [];
  if (docKeys.length > 0) {
    for (const k of docKeys) {
      const lbl = STANDARD_DOC_LABELS[k] || k;
      if (rawDocs[k] === true || rawDocs[k] === 'true' || rawDocs[k] === 1) submittedDocs.push(lbl);
      else missingDocs.push(lbl);
    }
  } else {
    for (const k of STANDARD_DOC_KEYS) missingDocs.push(STANDARD_DOC_LABELS[k]);
  }

  const latestExam = examResults[0] || null;
  const latestExamPct = latestExam ? `${Number(latestExam.percentage || 0).toFixed(1)}%` : '—';

  const rows = [
    {
      id: 'personal',
      area: 'Personal',
      details: `${fullName(student)} • Roll #: ${student.rollNumber || '—'} • S/O: ${student.fatherOrguardian || '—'} • Gender: ${student.gender || '—'} • DOB: ${formatDate(student.dob)}${showPrivate && student.studentCnic ? ` • CNIC: ${student.studentCnic}` : ''}`,
      statusUpdate: `Status: ${student.status || 'ACTIVE'}`,
    },
    {
      id: 'guardian',
      area: 'Guardian',
      details: `Guardian: ${student.fatherOrguardian || '—'} • Phone: ${showPrivate ? (student.parentOrGuardianPhone || '—') : maskValue(student.parentOrGuardianPhone)}${showPrivate && student.parentOrGuardianEmail ? ` • Email: ${student.parentOrGuardianEmail}` : ''}`,
      statusUpdate: showPrivate ? (student.address || 'Guardian contact verified') : 'Private details masked',
    },
    {
      id: 'admission',
      area: 'Admission',
      details: `Program: ${student.programId?.name || '—'} • Class: ${student.classId?.name || '—'} • Section: ${student.sectionId?.name || 'Unassigned'} • Session: ${student.sessionId?.name || student.session || '—'}${student.admissionFormNumber ? ` • Form #: ${student.admissionFormNumber}` : ''}`,
      statusUpdate: `Admitted ${formatDate(student.admissionDate || student.createdAt)}${linkedInquiry ? ` (Inquiry INQ-${String(linkedInquiry._id).slice(-6).toUpperCase()})` : ''}`,
    },
    {
      id: 'documents',
      area: 'Documents',
      details: `${submittedDocs.length} submitted${missingDocs.length ? ` • Pending: ${missingDocs.join(', ')}` : ' • All checked documents complete'}`,
      statusUpdate: missingDocs.length > 0 ? `Incomplete (${missingDocs.length} pending)` : 'Complete',
    },
    {
      id: 'fee',
      area: 'Fee',
      details: `Paid: ${formatRs(feePaid)} • Balance: ${formatRs(feeBalance)}${advanceCreditHeld > 0 ? ` • Advance credit (unused): ${formatRs(advanceCreditHeld)}` : ''}${unreadable.length > 0 ? ` • ${unreadable.length} challan(s) could not be read: ${unreadable.slice(0, 3).join(', ')}` : ''}${student.isScholarship100 ? ' • 100% Scholarship' : ''}`,
      statusUpdate: feeBalance > 0 ? (overdueCount > 0 ? `${overdueCount} overdue challan(s)` : 'Balance pending') : 'Cleared',
    },
    {
      id: 'attendance',
      area: 'Attendance',
      details: `Present: ${presentDays} / ${markedDays} working days • Absent: ${absentDays} • Leave: ${leaveDays} • Short leave: ${shortLeaveDays}`,
      statusUpdate: markedDays > 0 ? `${attPctStr} overall${latestAttDate ? ` (Last: ${formatDate(latestAttDate)})` : ''}` : 'No attendance records',
    },
    {
      id: 'exams',
      area: 'Exams',
      details: latestExam
        ? `${latestExam.examId?.examName || 'Exam'}: ${latestExam.obtainedMarks}/${latestExam.totalMarks} (${latestExamPct})${latestExam.grade ? ` • Grade ${latestExam.grade}` : ''}${latestExam.position ? ` • Position #${latestExam.position}` : ''}`
        : 'No published examination results',
      statusUpdate:
        examResults.length > 0
          ? `${examResults.length} exam result(s)${showPrivate && latestExam?.remarks ? ` • ${latestExam.remarks}` : ''}`
          : 'Awaiting results',
    },
  ];

  const secondaryTables = [];

  // 1. Installment Report (before Fee History)
  if (installmentRows.length > 0) {
    secondaryTables.push({
      title: 'Installment Report',
      columns: [
        { key: 'installmentNo', label: 'Inst #' },
        { key: 'month', label: 'Month' },
        { key: 'dueDate', label: 'Due Date' },
        { key: 'tuitionFee', label: 'Tuition Fee (Rs)', align: 'right' },
        { key: 'discountAmount', label: 'Discount (Rs)', align: 'right' },
        { key: 'paidAmount', label: 'Paid (Rs)', align: 'right' },
        { key: 'remaining', label: 'Remaining (Rs)', align: 'right' },
        { key: 'status', label: 'Status' },
        { key: 'challanStatus', label: 'Challan Status' },
      ],
      rows: installmentRows,
      totalsRow: installmentTotalsRow,
    });
  }

  // 2. Fee History (Fee first, then Extra, then Boarding)
  if (combinedFeeRows.length > 0) {
    secondaryTables.push({
      title: 'Fee History',
      columns: [
        { key: 'type', label: 'Type' },
        { key: 'challanNo', label: 'Challan #' },
        { key: 'monthDueDate', label: 'Month / Due Date' },
        { key: 'baseAmount', label: 'Base Amount (Rs)', align: 'right' },
        { key: 'extraAmount', label: 'Extra Amount (Rs)', align: 'right' },
        { key: 'discountAmount', label: 'Discount (Rs)', align: 'right' },
        { key: 'totalAmount', label: 'Total (Rs)', align: 'right' },
        { key: 'paidAmount', label: 'Paid (Rs)', align: 'right' },
        { key: 'remaining', label: 'Remaining (Rs)', align: 'right' },
        { key: 'status', label: 'Status' },
      ],
      rows: combinedFeeRows,
      totalsRow: {
        type: 'Total',
        challanNo: `${combinedFeeRows.length} challan(s)`,
        monthDueDate: '—',
        baseAmount: formatRs(totalBase),
        extraAmount: formatRs(totalExtra),
        discountAmount: formatRs(totalDiscount),
        totalAmount: formatRs(totalFeeAmount),
        paidAmount: formatRs(totalPaid),
        remaining: formatRs(totalRemaining),
        remainingAmount: formatRs(totalRemaining),
        status: '—',
      },
    });
  }

  // 2. Monthly Attendance Summary (before Examination History)
  if (monthlyAttendance.length > 0) {
    secondaryTables.push({
      title: 'Monthly Attendance Summary',
      columns: [
        { key: 'label', label: 'Month' },
        { key: 'workingDays', label: 'Working Days', align: 'right' },
        { key: 'presents', label: 'Presents', align: 'right' },
        { key: 'absents', label: 'Absents', align: 'right' },
        { key: 'leaves', label: 'Leaves', align: 'right' },
        { key: 'shortLeaves', label: 'Short leaves', align: 'right' },
        { key: 'pctStr', label: 'Attendance %', align: 'right' },
      ],
      rows: monthlyAttendance,
      totalsRow: {
        label: 'Overall Total',
        workingDays: markedDays,
        presents: presentDays,
        absents: absentDays,
        leaves: leaveDays,
        shortLeaves: shortLeaveDays,
        pctStr: attPctStr,
      },
    });
  }

  // 3. Examination History
  if (examResults.length > 0) {
    secondaryTables.push({
      title: 'Examination History',
      columns: [
        { key: 'examName', label: 'Exam' },
        { key: 'obtained', label: 'Obtained', align: 'right' },
        { key: 'total', label: 'Total', align: 'right' },
        { key: 'percentage', label: 'Percentage', align: 'right' },
        { key: 'grade', label: 'Grade' },
      ],
      rows: examResults.map((er) => ({
        examName: er.examId?.examName || 'Exam',
        obtained: er.obtainedMarks,
        total: er.totalMarks,
        percentage: `${Number(er.percentage || 0).toFixed(1)}%`,
        grade: er.grade || '—',
      })),
    });
  }

  const alerts = [];
  if (attTotal.rate !== null && attTotal.rate < 75) alerts.push(`low attendance (${attPctStr})`);
  if (feeBalance > 0) alerts.push(`outstanding balance of ${formatRs(feeBalance)}`);
  if (missingDocs.length > 0) alerts.push(`${missingDocs.length} pending document(s)`);

  const charts = [];
  if (monthlyAttendance.length > 0) {
    charts.push({
      type: 'line',
      title: 'Monthly Attendance Trend',
      xKey: 'month',
      height: 200,
      data: monthlyAttendance.map((m) => ({
        month: m.label,
        'Attendance %': m.attendancePct,
        Presents: m.presents,
        'Working Days': m.workingDays,
      })),
      series: [
        { dataKey: 'Attendance %', label: 'Attendance %', color: '#16a34a' },
      ],
    });
  }

  return {
    selectedFilters,
    kpis: [
      { label: 'Attendance %', value: attPctStr },
      { label: 'Fee paid (Rs)', value: formatRs(feePaid) },
      { label: 'Fee balance (Rs)', value: formatRs(feeBalance) },
      { label: 'Latest exam %', value: latestExamPct },
    ],
    columns: [
      { key: 'area', label: 'Area' },
      { key: 'details', label: 'Details' },
      { key: 'statusUpdate', label: 'Status / latest update' },
    ],
    rows,
    totalsRow: null,
    charts,
    secondaryTables,
    insight: {
      severity: alerts.length > 0 ? 'warning' : 'info',
      message:
        alerts.length > 0
          ? `Action items for ${fullName(student)}: ${alerts.join('; ')}.`
          : `${fullName(student)} is in good standing across attendance, fees, documents, and academics.`,
    },
  };
}
// =============================================================================
// Page 10: Students — Status Movement & Withdrawals
// =============================================================================
function classifyMovementType(newStatus = '', action = '') {
  const s = String(newStatus || '').trim().toUpperCase().replace(/\s+/g, '_');
  const a = String(action || '').trim().toUpperCase();
  if (a === 'REJOIN' || s === 'REJOINED') return 'REJOIN';
  if (a === 'PROMOTE' || a === 'DEMOTE' || s === 'PROMOTED' || s === 'DEMOTED') return 'PROMOTED';
  if (s === 'STRUCK_OFF' || a === 'STRUCK_OFF' || s === 'WITHDRAWN') return 'STRUCK_OFF';
  if (s === 'EXPELLED' || a === 'EXPEL' || s === 'SUSPENDED') return 'EXPELLED';
  if (s === 'GRADUATED' || s === 'PASSED_OUT' || a === 'PASSOUT') return 'GRADUATED';
  if (s === 'TRANSFERRED' || a === 'TRANSFER') return 'TRANSFERRED';
  if (s === 'CANCELLED' || a === 'CANCEL') return 'CANCELLED';
  if (s === 'PENDING') return 'PENDING';
  if (a === 'JOINED' || a === 'ADMIT' || s === 'ACTIVE') return 'JOINED';
  return s || a || 'OTHER';
}

async function runStatusMovement(query = {}, ctxOrUser = null) {
  await resolveCtx(query, ctxOrUser);
  const { programId, classId, sectionId } = parseClassSectionFilter(query);
  const stuQuery = {};
  applyMultiIdFilter(stuQuery, 'programId', programId);
  applyMultiIdFilter(stuQuery, 'classId', classId);
  applyMultiIdFilter(stuQuery, 'sectionId', sectionId);

  const [students, selectedFilters] = await Promise.all([
    Student.find(stuQuery)
      .populate('programId', 'name')
      .populate('statusHistory.changedBy', 'name username email')
      .populate('assignedOfficerId', 'name')
      .lean(),
    resolveSelectedStudentFilters(query, {
      movementType: 'Movement Type',
      reason: 'Reason',
    }),
  ]);

  // Batch query unsettled challans to determine clearance (yes = no pending/unsettled challans, no = has pending)
  const studentIds = students.map((s) => s._id);
  let unclearedStudentSet = new Set();
  if (mongoose.connection.readyState === 1 && studentIds.length > 0) {
    try {
      const [unsettledFee, unsettledExtra] = await Promise.all([
        FeeChallan.find({
          studentId: { $in: studentIds },
          status: { $nin: ['PAID', 'SETTLED', 'VOID', 'SUPERSEDED'] },
        }).select('studentId').lean(),
        ExtraChallan.find({
          studentId: { $in: studentIds },
          status: { $nin: ['PAID', 'SETTLED', 'VOID', 'SUPERSEDED'] },
        }).select('studentId').lean(),
      ]);
      unclearedStudentSet = new Set([
        ...(unsettledFee || []).map((c) => String(c.studentId)),
        ...(unsettledExtra || []).map((c) => String(c.studentId)),
      ]);
    } catch (e) {
      unclearedStudentSet = new Set();
    }
  }

  let dateStart = null;
  let dateEnd = null;
  if (query.dateFrom) {
    const d = new Date(query.dateFrom);
    if (!Number.isNaN(d.getTime())) {
      d.setHours(0, 0, 0, 0);
      dateStart = d;
    }
  }
  if (query.dateTo) {
    const d = new Date(query.dateTo);
    if (!Number.isNaN(d.getTime())) {
      d.setHours(23, 59, 59, 999);
      dateEnd = d;
    }
  }

  const movementValues = parseMulti(query.movementType)
    .filter((v) => !/^all$/i.test(v))
    .map((v) => v.trim().toUpperCase());
  const reasonFilter = String(query.reason || '').trim().toLowerCase();

  let currentActive = 0;
  let withdrawnStruckExpelled = 0;
  let transferredGraduated = 0;

  const events = [];

  for (const s of students) {
    const upperCurStatus = String(s.status || 'ACTIVE').trim().toUpperCase().replace(/\s+/g, '_');
    if (isStudentActive(s)) {
      currentActive += 1;
    } else if (['STRUCK_OFF', 'EXPELLED', 'CANCELLED'].includes(upperCurStatus)) {
      withdrawnStruckExpelled += 1;
    } else if (['TRANSFERRED', 'GRADUATED', 'PASSED_OUT'].includes(upperCurStatus) || s.passedOut === true) {
      transferredGraduated += 1;
    }

    const sName = fullName(s) || '—';
    const roll = s.rollNumber || '—';
    const father = s.fatherOrguardian || '—';
    const isCleared = !unclearedStudentSet.has(String(s._id));
    const clearance = isCleared ? 'Yes' : 'No';

    const baseInfo = {
      studentId: String(s._id),
      studentInfo: `${sName}\nRoll #: ${roll} • S/O: ${father}`,
      rollNumber: roll,
      studentName: sName,
      fatherOrguardian: father,
      programName: s.programId?.name || '—',
      clearance,
    };

    const history = Array.isArray(s.statusHistory) ? s.statusHistory : [];
    const academicRecs = Array.isArray(s.academicRecords) ? s.academicRecords : [];

    for (const h of history) {
      const effectiveRaw = h.date || h.createdAt || s.statusDate || s.updatedAt;
      const newStatus = String(h.newStatus || s.status || 'ACTIVE').toUpperCase();
      const actorName =
        h.changedByName ||
        h.changedBy?.name ||
        h.changedBy?.username ||
        s.assignedOfficerName ||
        s.assignedOfficerId?.name ||
        'Administration';
      const actorId = String(h.changedBy?._id || h.changedBy || s.assignedOfficerId?._id || s.assignedOfficerId || '');

      events.push({
        ...baseInfo,
        id: `${s._id}-sh-${h._id || effectiveRaw}`,
        previousStatus: h.previousStatus || 'NEW',
        newStatus,
        effectiveDateRaw: effectiveRaw,
        effectiveDate: formatDate(effectiveRaw),
        reason: h.reason || s.statusReason || h.action || 'Status updated',
        movementCategory: classifyMovementType(newStatus, h.action),
        actor: actorName,
        actorId,
      });
    }

    for (let i = 0; i < academicRecs.length; i += 1) {
      const ar = academicRecs[i];
      const arStatus = String(ar.status || '').toUpperCase();
      if (!['PROMOTED', 'DEMOTED', 'REJOINED', 'TRANSFERRED', 'COMPLETED'].includes(arStatus)) continue;
      const effectiveRaw = ar.endDate || ar.startDate || ar.createdAt;
      const tMs = effectiveRaw ? new Date(effectiveRaw).getTime() : 0;
      const dupInHistory = history.some(
        (h) => h.date && Math.abs(new Date(h.date).getTime() - tMs) < 60000
      );
      if (dupInHistory) continue;

      const actorName = ar.changedByName || s.assignedOfficerName || s.assignedOfficerId?.name || 'Administration';
      const actorId = String(s.assignedOfficerId?._id || s.assignedOfficerId || '');

      events.push({
        ...baseInfo,
        id: `${s._id}-ar-${ar._id || i}`,
        previousStatus: i > 0 ? String(academicRecs[i - 1].status || 'ACTIVE').toUpperCase() : 'ACTIVE',
        newStatus: arStatus,
        effectiveDateRaw: effectiveRaw,
        effectiveDate: formatDate(effectiveRaw),
        reason: ar.reason || `Academic transition (${arStatus})`,
        movementCategory: classifyMovementType(arStatus, arStatus),
        actor: actorName,
        actorId,
      });
    }

    if (history.length === 0) {
      // Fallback for non-active students without statusHistory
      if (!isStudentActive(s)) {
        const effectiveNewStatus =
          s.passedOut && upperCurStatus === 'ACTIVE' ? 'GRADUATED' : upperCurStatus;
        const effectiveRaw = s.graduationDate || s.statusDate || s.updatedAt || s.createdAt;
        const defaultReason =
          effectiveNewStatus === 'GRADUATED'
            ? 'Passed out / Graduated'
            : effectiveNewStatus === 'PENDING'
              ? 'Pending admission decision'
              : 'Status changed';
        const actorName = s.assignedOfficerName || s.assignedOfficerId?.name || 'Administration';
        const actorId = String(s.assignedOfficerId?._id || s.assignedOfficerId || '');

        events.push({
          ...baseInfo,
          id: `${s._id}-fallback-status`,
          previousStatus: effectiveNewStatus === 'PENDING' ? 'NEW' : 'ACTIVE',
          newStatus: effectiveNewStatus,
          effectiveDateRaw: effectiveRaw,
          effectiveDate: formatDate(effectiveRaw),
          reason: s.statusReason || defaultReason,
          movementCategory: classifyMovementType(effectiveNewStatus, ''),
          actor: actorName,
          actorId,
        });
      }

      // Emit initial admission / joined event for active students (or when specifically filtering JOINED)
      if ((isStudentActive(s) || movementValues.includes('JOINED')) && (s.admissionDate || s.createdAt)) {
        const joinRaw = s.admissionDate || s.createdAt;
        const actorName = s.assignedOfficerName || s.assignedOfficerId?.name || 'Admission Officer';
        const actorId = String(s.assignedOfficerId?._id || s.assignedOfficerId || '');

        events.push({
          ...baseInfo,
          id: `${s._id}-joined`,
          previousStatus: 'NEW',
          newStatus: 'ACTIVE',
          effectiveDateRaw: joinRaw,
          effectiveDate: formatDate(joinRaw),
          reason: 'Admitted / Joined',
          movementCategory: 'JOINED',
          actor: actorName,
          actorId,
        });
      }
    }
  }

  // Resolve staff filtering if provided
  let targetStaffId = null;
  let targetStaffUserId = null;
  let targetStaffNameLower = null;
  if (query.staffId && query.staffId !== 'all') {
    targetStaffId = String(query.staffId);
    if (mongoose.Types.ObjectId.isValid(query.staffId)) {
      const stDoc = await Staff.findById(query.staffId).select('name userId').lean().catch(() => null);
      if (stDoc) {
        targetStaffUserId = stDoc.userId ? String(stDoc.userId) : null;
        targetStaffNameLower = stDoc.name?.toLowerCase();
      }
    }
  }

  const filteredEvents = events
    .filter((ev) => {
      if (dateStart || dateEnd) {
        const dt = ev.effectiveDateRaw ? new Date(ev.effectiveDateRaw) : null;
        if (!dt || Number.isNaN(dt.getTime())) return false;
        if (dateStart && dt < dateStart) return false;
        if (dateEnd && dt > dateEnd) return false;
      }
      if (movementValues.length > 0 && !movementValues.includes(ev.movementCategory)) {
        return false;
      }
      if (reasonFilter && !String(ev.reason || '').toLowerCase().includes(reasonFilter)) {
        return false;
      }
      if (targetStaffId) {
        const matchId = ev.actorId === targetStaffId || (targetStaffUserId && ev.actorId === targetStaffUserId);
        const matchName = targetStaffNameLower && String(ev.actor || '').toLowerCase().includes(targetStaffNameLower);
        if (!matchId && !matchName) return false;
      }
      return true;
    })
    .sort((a, b) => new Date(b.effectiveDateRaw || 0) - new Date(a.effectiveDateRaw || 0))
    .map((ev) => ({
      id: ev.id,
      studentInfo: ev.studentInfo,
      rollNumber: ev.rollNumber,
      studentName: ev.studentName,
      programName: ev.programName,
      previousStatus: ev.previousStatus,
      newStatus: ev.newStatus,
      actor: ev.actor,
      effectiveDate: ev.effectiveDate,
      clearance: ev.clearance,
      reason: ev.reason,
      drilldownKey: 'students-profile-360',
      drilldownFilters: { studentId: ev.studentId },
    }));

  return {
    selectedFilters,
    kpis: [
      { label: 'Current active', value: formatNum(currentActive) },
      { label: 'Withdrawn/Struck Off/Expelled', value: formatNum(withdrawnStruckExpelled) },
      { label: 'Transferred/Graduated', value: formatNum(transferredGraduated) },
    ],
    columns: [
      { key: 'studentInfo', label: 'Student / Roll # / Father' },
      { key: 'programName', label: 'Program' },
      { key: 'previousStatus', label: 'Previous status' },
      { key: 'newStatus', label: 'New status' },
      { key: 'actor', label: 'Actor' },
      { key: 'effectiveDate', label: 'Effective date' },
      { key: 'clearance', label: 'Clearance' },
      { key: 'reason', label: 'Reason' },
    ],
    rows: filteredEvents,
    totalsRow: null,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: withdrawnStruckExpelled > 0 ? 'warning' : 'info',
      message: `${filteredEvents.length} movement event(s) matched. Current population: ${currentActive} active, ${withdrawnStruckExpelled} withdrawn/struck off/expelled, ${transferredGraduated} transferred/graduated.`,
    },
  };
}

// ---------------------------------------------------------------------------
// Student Performance & Scholarship Standing
// ---------------------------------------------------------------------------

// Combined health = average of attendance % and exam average %; standing bands by combined health
const PERFORMANCE_STANDINGS = [
  { min: 85, label: 'Scholarship candidate' },
  { min: 70, label: 'Good' },
  { min: 50, label: 'Needs support' },
  { min: 0, label: 'At risk' },
];
const NO_DATA = 'Not enough data';
// Number filters: each compares one figure (at least / at most / exactly) with a 0–100 value
const PCT_CRITERIA = [
  { value: 'gte', label: 'At least' },
  { value: 'lte', label: 'At most' },
  { value: 'eq', label: 'Exactly' },
];
const PERFORMANCE_PCT_FILTERS = [
  { key: 'attendance', label: 'Attendance', valueOf: (x) => x.p.attendanceRate },
  { key: 'exam', label: 'Exam result', valueOf: (x) => x.p.examAvg },
  { key: 'combined', label: 'Combined health', valueOf: (x) => x.p.combined },
  { key: 'scholarship', label: 'Scholarship', valueOf: (x) => x.sch.pct },
];
const round1 = (n) => Math.round(n * 10) / 10;
const PKT_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' });

/**
 * One student's figures. Pure.
 * daily: the student's days from the attendance report ({ date, status, isHoliday }); only days from firstDay
 * to lastDay count, holidays never count. results: the student's stored exam results ({ percentage, isPass }).
 * Combined health needs both figures (no guessing when one is missing).
 */
function studentPerformance({ daily = [], firstDay = null, lastDay, results = [] }) {
  const statuses = daily
    .filter(d => d.status && !d.isHoliday && (!firstDay || d.date >= firstDay) && d.date <= lastDay)
    .map(d => d.status);
  const t = tally(statuses);
  const examMean = results.length ? results.reduce((sum, r) => sum + Number(r.percentage || 0), 0) / results.length : null;
  const examAvg = examMean === null ? null : round1(examMean);
  const combined = t.rate !== null && examMean !== null ? round1((t.rate + examMean) / 2) : null;
  return {
    present: t.present,
    absent: t.absent,
    leave: t.leave,
    daysCounted: t.present + t.absent + t.leave,
    attendanceRate: t.rate,
    exams: results.length,
    examsPassed: results.filter(r => r.isPass === true).length,
    examAvg,
    combined,
    standing: combined === null ? NO_DATA : PERFORMANCE_STANDINGS.find(b => combined >= b.min).label,
  };
}

async function runStudentPerformance(query = {}, ctxOrUser = null) {
  const { sessionCtx } = await resolveCtx(query, ctxOrUser);
  const session = sessionCtx.sessionDoc;
  const { programId, classId, sectionId } = parseClassSectionFilter(query);
  const selectedFilters = await resolveSelectedStudentFilters(query);

  const empty = (message) => ({ selectedFilters, kpis: [], columns: [], rows: [], totalsRow: null, charts: [], secondaryTables: [], insight: { severity: 'info', message } });
  if (!session) return empty('No academic session found.');

  const range = (await loadSessions()).ranges.find(r => String(r.id) === String(session._id));
  if (!range) return empty(`Session ${session.name} has no start / end dates, so attendance cannot be measured.`);
  const today = PKT_DAY.format(new Date());
  const lastDay = range.to < today ? range.to : today;

  // Active students of the session, in their current program / class / section
  const studentFilter = { ...ACTIVE_STUDENT_FILTER, ...buildSessionCondition(String(session._id)) };
  applyMultiIdFilter(studentFilter, 'programId', programId);
  applyMultiIdFilter(studentFilter, 'classId', classId);
  applyMultiIdFilter(studentFilter, 'sectionId', sectionId);
  const students = await Student.find(studentFilter)
    .select('fName lName rollNumber fatherOrguardian admissionDate sessionId programId classId sectionId isScholarship100 tuitionFee')
    .populate('programId', 'name').populate('classId', 'name').populate('sectionId', 'name')
    .lean();
  if (students.length === 0) return empty('No active students match these filters.');
  const ids = students.map(s => s._id);

  // Attendance: every record of these students in the session (whatever class it was marked in)
  const attendanceService = require('../attendance.service');
  const [attRows, exams, structures] = await Promise.all([
    range.from <= lastDay
      ? attendanceService.getAttendanceReport({ start: range.from, end: lastDay, sessionId: String(session._id), studentId: ids.map(String).join(',') })
      : [],
    Exam.find({ sessionId: session._id }).select('_id').lean(),
    FeeStructure.find({}).select('programId classId totalAmount').lean(),
  ]);
  // Scholarship = the class's standard tuition (Fee Structures) less the student's agreed tuition fee
  const standardFee = new Map(structures.map(f => [`${f.programId}:${f.classId}`, Number(f.totalAmount) || 0]));
  const scholarshipOf = (s) => {
    const std = standardFee.get(`${s.programId?._id || s.programId}:${s.classId?._id || s.classId}`);
    if (std === undefined) return { pct: null, text: 'No fee structure' };
    const agreed = s.isScholarship100 ? 0 : Number(s.tuitionFee) || 0;
    const amount = Math.max(0, std - agreed);
    const pct = std > 0 ? round1((amount / std) * 100) : null;
    return { pct, text: `${formatRs(amount)} / ${formatRs(std)}${pct !== null ? `\n${pct}% of tuition` : ''}` };
  };
  const examIds = exams.map(e => e._id);
  const [storedResults, markPairs] = exams.length
    ? await Promise.all([
        ExamResult.find({ examId: { $in: examIds }, studentId: { $in: ids } }).select('studentId examId percentage isPass').lean(),
        ExamMarks.aggregate([{ $match: { examId: { $in: examIds }, studentId: { $in: ids } } }, { $group: { _id: { s: '$studentId', e: '$examId' } } }]),
      ])
    : [[], []];
  // A result counts only when the student has marks entered for that exam (results are created before marking)
  const marked = new Set(markPairs.map(m => `${m._id.s}:${m._id.e}`));
  const results = storedResults.filter(r => marked.has(`${r.studentId}:${r.examId}`));
  const unmarkedResults = storedResults.length - results.length;
  const dailyOf = new Map(attRows.map(r => [String(r._id), r.attendance || []]));
  const resultsOf = new Map();
  results.forEach(r => { const k = String(r.studentId); if (!resultsOf.has(k)) resultsOf.set(k, []); resultsOf.get(k).push(r); });

  const pctText = (v) => (v === null ? '—' : `${v.toFixed(1)}%`);
  let all = students.map(s => {
    // From start: the admission date, or the session start when admitted before the session began
    const admissionDay = s.admissionDate ? new Date(s.admissionDate).toISOString().slice(0, 10) : null;
    const firstDay = [admissionDay, range.from].filter(Boolean).sort().pop();
    const p = studentPerformance({ daily: dailyOf.get(String(s._id)) || [], firstDay, lastDay, results: resultsOf.get(String(s._id)) || [] });
    return { s, firstDay, p, sch: scholarshipOf(s) };
  });
  // % filters: criteria All (the default) shows everyone; otherwise a student with no figure (no attendance,
  // no marked exam, no fee structure) drops out of that filter
  for (const f of PERFORMANCE_PCT_FILTERS) {
    const criteria = String(query[`${f.key}Criteria`] || 'all').split(',')[0];
    if (criteria === 'all') continue;
    const raw = String(query[`${f.key}Pct`] ?? '').trim();
    if (raw === '') return empty(`Enter the ${f.label.toLowerCase()} % to compare with (0–100), or set its criteria to All.`);
    const target = Number(raw);
    if (!Number.isFinite(target) || target < 0 || target > 100) return empty(`${f.label} % must be a number from 0 to 100.`);
    const test = { gte: (v) => v >= target, lte: (v) => v <= target, eq: (v) => Math.abs(v - target) < 0.05 }[criteria];
    if (!test) return empty(`${f.label} criteria must be at least, at most or exactly.`);
    all = all.filter(x => f.valueOf(x) !== null && test(f.valueOf(x)));
    selectedFilters.push({ label: `${f.label} %`, value: `${PCT_CRITERIA.find(c => c.value === criteria).label.toLowerCase()} ${target}%` });
  }

  all.sort((a, b) => ((b.p.combined ?? -1) - (a.p.combined ?? -1))
    || ((b.p.attendanceRate ?? -1) - (a.p.attendanceRate ?? -1))
    || String(a.s.rollNumber || '').localeCompare(String(b.s.rollNumber || ''), undefined, { numeric: true }));

  const rows = all.map(({ s, firstDay, p, sch }, i) => ({
    rank: p.combined === null ? '—' : i + 1,
    studentInfo: `${fullName(s)}\nRoll #: ${s.rollNumber || '—'} • S/O: ${s.fatherOrguardian || '—'}`,
    classLabel: [s.programId?.name, s.classId?.name, s.sectionId?.name].filter(Boolean).join(' — ') || '—',
    countedFrom: formatDate(firstDay),
    daysCounted: p.daysCounted,
    present: p.present,
    absent: p.absent,
    leave: p.leave,
    attendancePct: pctText(p.attendanceRate),
    exams: p.exams,
    examsPassed: p.exams ? `${p.examsPassed} / ${p.exams}` : '—',
    examAvgPct: pctText(p.examAvg),
    combinedPct: pctText(p.combined),
    standing: p.standing,
    scholarship: sch.text,
    _tone: p.standing === 'At risk' ? 'danger' : undefined,
    _raw: { attendanceRate: p.attendanceRate, examAvg: p.examAvg, combined: p.combined },
  }));

  const avg = (vals) => { const v = vals.filter(x => x !== null); return v.length ? round1(v.reduce((a, b) => a + b, 0) / v.length) : null; };
  const count = (label) => all.filter(x => x.p.standing === label).length;
  const noAttendance = all.filter(x => x.p.attendanceRate === null).length;
  const noExams = all.filter(x => x.p.examAvg === null).length;
  const notes = [
    `Session ${session.name}; attendance from each student's start (admission date, or the session start when admitted earlier) to ${formatDate(lastDay)}`,
    'Attendance % = Present ÷ (Present + Absent + Leave); holidays and unmarked days are not counted; records count whatever class they were marked in',
    'Exam average % = average of the stored result % of every exam in the session that has marks entered for the student',
    'Combined health = (Attendance % + Exam average %) ÷ 2, shown only when the student has both',
    'Standing (KPIs): 85%+ Scholarship candidate, 70%+ Good, 50%+ Needs support, below 50% At risk',
    'Scholarship = standard tuition of the class (Fee Structures) less the student\'s agreed tuition fee'
  ];
  if (noAttendance) notes.push(`${noAttendance} student(s) have no attendance counted yet`);
  if (unmarkedResults) notes.push(`${unmarkedResults} stored exam result(s) have no marks entered yet and are left out`);
  if (noExams) notes.push(`${noExams} student(s) have no marked exam result in this session`);

  return {
    selectedFilters,
    kpis: [
      { label: 'Students', value: formatNum(all.length), tone: 'info' },
      { label: 'Average attendance', value: pctText(avg(all.map(x => x.p.attendanceRate))), tone: 'success' },
      { label: 'Average exam result', value: pctText(avg(all.map(x => x.p.examAvg))), tone: 'success' },
      { label: 'Average combined health', value: pctText(avg(all.map(x => x.p.combined))), tone: 'info' },
      { label: 'Scholarship candidates', value: formatNum(count('Scholarship candidate')), tone: 'success' },
      { label: 'At risk', value: formatNum(count('At risk')), tone: count('At risk') ? 'warning' : 'default' },
    ],
    columns: [
      { key: 'rank', label: 'Rank', align: 'right' },
      { key: 'studentInfo', label: 'Student / Roll # / Father', align: 'left' },
      { key: 'classLabel', label: 'Program — Class — Section', align: 'left' },
      { key: 'countedFrom', label: 'Counted from', align: 'left' },
      { key: 'daysCounted', label: 'Days counted', align: 'right' },
      { key: 'present', label: 'Present', align: 'right' },
      { key: 'absent', label: 'Absent', align: 'right' },
      { key: 'leave', label: 'Leave', align: 'right' },
      { key: 'attendancePct', label: 'Attendance %', align: 'right' },
      { key: 'examsPassed', label: 'Exams passed', align: 'right' },
      { key: 'examAvgPct', label: 'Exam average %', align: 'right' },
      { key: 'combinedPct', label: 'Combined health %', align: 'right' },
      { key: 'scholarship', label: 'Scholarship / Tuition fee', align: 'right', className: '!text-[10px] whitespace-pre-line leading-tight' },
    ],
    rows,
    totalsRow: null,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: noAttendance || noExams ? 'warning' : 'info',
      message: `${notes.join('. ')}.`,
    },
  };
}

const CATALOG = [
  {
    key: 'students-master-register',
    pageNumber: 7,
    module: 'Students',
    categoryKey: 'Students',
    rbacModule: 'Students',
    rbacSubModule: 'reports',
    title: 'Student admission and withdrawl register',
    purpose: 'Search and export the complete student list using combined filters.',
    filterSchema: [
      { key: 'sessionId', label: 'Academic Session', type: 'session' },
      {
        key: 'classSection',
        label: 'Program / Class / Section',
        type: 'classSection',
        searchable: true,
        multi: false,
      },
      {
        key: 'gender',
        label: 'Gender',
        type: 'select',
        options: [
          { value: 'Male', label: 'Male' },
          { value: 'Female', label: 'Female' },
          { value: 'Other', label: 'Other' },
        ],
      },
      {
        key: 'status',
        label: 'Status',
        type: 'select',
        defaultValue: 'all',
        options: [
          { value: 'all', label: 'All Statuses' },
          { value: 'ACTIVE', label: 'Active' },
          { value: 'GRADUATED', label: 'Graduated' },
          { value: 'EXPELLED', label: 'Expelled' },
          { value: 'STRUCK_OFF', label: 'Struck Off' },
          { value: 'PENDING', label: 'Pending' },
          { value: 'TRANSFERRED', label: 'Transferred' },
          { value: 'CANCELLED', label: 'Cancelled' },
        ],
      },
      { key: 'search', label: 'Search', type: 'text', placeholder: 'Name, ID, guardian, phone...' },
    ],
  },
  {
    key: 'students-class-strength',
    pageNumber: 8,
    module: 'Students',
    categoryKey: 'Students',
    rbacModule: 'Students',
    rbacSubModule: 'reports',
    title: 'Students — Class & Section Strength',
    purpose: 'Show enrollment count and gender distribution by program, class and section.',
    filterSchema: [
      { key: 'sessionId', label: 'Academic Session', type: 'session' },
      {
        key: 'classSection',
        label: 'Program / Class / Section',
        type: 'classSection',
        searchable: true,
        multi: false,
      },
      {
        key: 'status',
        label: 'Status',
        type: 'select',
        options: [
          { value: 'ACTIVE', label: 'ACTIVE' },
          { value: 'GRADUATED', label: 'GRADUATED' },
          { value: 'EXPELLED', label: 'EXPELLED' },
          { value: 'STRUCK_OFF', label: 'STRUCK_OFF' },
          { value: 'ALL', label: 'ALL' },
        ],
      },
    ],
  },
  {
    key: 'students-profile-360',
    pageNumber: 9,
    module: 'Students',
    categoryKey: 'Students',
    rbacModule: 'Students',
    rbacSubModule: 'individual-student-report',
    title: 'Students — Student 360° Profile',
    purpose: 'One printable profile bringing together admission, contact, attendance, fee and examination information.',
    filterSchema: [
      { key: 'studentId', label: 'Search Student', type: 'student', searchable: true },
    ],
    signatures: ['Class Advisor', 'Guardian', 'Principal'],
  },
  {
    key: 'students-status-movement',
    pageNumber: 10,
    module: 'Students',
    categoryKey: 'Students',
    rbacModule: 'Students',
    rbacSubModule: 'reports',
    title: 'Students — Status Movement & Withdrawals',
    purpose: 'Track students who joined, transferred, graduated, suspended or withdrew.',
    filterSchema: [
      { key: 'dateFrom', label: 'Date From', type: 'date' },
      { key: 'dateTo', label: 'Date To', type: 'date' },
      {
        key: 'classSection',
        label: 'Program / Class / Section',
        type: 'classSection',
        searchable: true,
        multi: false,
      },
      {
        key: 'staffId',
        label: 'Staff / Actor',
        type: 'staff',
        searchable: true,
        multi: false,
      },
      {
        key: 'movementType',
        label: 'Movement Type',
        type: 'select',
        options: [
          { value: 'JOINED', label: 'Joined / Admitted' },
          { value: 'PROMOTED', label: 'Promoted / Demoted' },
          { value: 'REJOIN', label: 'Re-joined' },
          { value: 'GRADUATED', label: 'Graduated' },
          { value: 'TRANSFERRED', label: 'Transferred' },
          { value: 'STRUCK_OFF', label: 'Struck Off / Withdrawn' },
          { value: 'EXPELLED', label: 'Expelled / Suspended' },
          { value: 'CANCELLED', label: 'Cancelled' },
          { value: 'PENDING', label: 'Pending' },
        ],
      },
      { key: 'reason', label: 'Reason', type: 'text', placeholder: 'Filter by reason...' },
    ],
  },
  {
    key: 'students-performance',
    pageNumber: 57,
    module: 'Students',
    categoryKey: 'Students',
    rbacModule: 'Students',
    rbacSubModule: 'reports',
    title: 'Students — Performance & Scholarship Standing',
    purpose: 'Rank students by attendance since they started, exam results and combined health, to decide continuity and scholarships.',
    filterSchema: [
      { key: 'sessionId', label: 'Academic Session', type: 'session' },
      {
        key: 'classSection',
        label: 'Program / Class / Section',
        type: 'classSection',
        searchable: true,
        multi: false,
      },
      ...PERFORMANCE_PCT_FILTERS.flatMap(f => [
        { key: `${f.key}Criteria`, label: `${f.label} criteria`, type: 'select', multi: false, defaultValue: 'all', options: [{ value: 'all', label: 'All' }, ...PCT_CRITERIA] },
        { key: `${f.key}Pct`, label: `${f.label} % (0–100)`, type: 'number', placeholder: 'e.g. 50' },
      ]),
    ],
    signatures: ['Class Advisor', 'Principal'],
  },
];

const HANDLERS = {
  'students-performance': runStudentPerformance,
  'students-master-register': runMasterRegister,
  'students-class-strength': runClassStrength,
  'students-profile-360': runStudentProfile360,
  'students-status-movement': runStatusMovement,
};

const ACTIONS = {};

module.exports = { CATALOG, HANDLERS, ACTIONS, studentPerformance };
