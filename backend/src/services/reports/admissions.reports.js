const mongoose = require('mongoose');
const {
  FrontOfficeInquiry,
  Student,
  Program,
  AcademicSession,
  ActivityLog,
} = require('../../models');
const studentService = require('../student.service');
const { ACTIVE_STUDENT_FILTER, isStudentActive, buildStudentStatusCondition } = require('../../utils/studentStatus');
const { buildStudentSearchCondition, escapeRegex } = require('../../utils/studentSearch');
const {
  parseMulti,
  applyMultiIdFilter,
  applyMultiStringFilter,
  toObjectIds,
  formatNum,
  formatPct,
  pctValue,
  formatDate,
  daysBetween,
  fullName,
  loadUserPermissions,
  resolveSession,
} = require('./reportHelpers');

const STANDARD_DOC_LABELS = {
  photograph: 'Passport Photograph',
  cnicCopy: 'CNIC / Form B Copy',
  matricDmc: 'Matric DMC',
  guardianContact: 'Guardian Contact / CNIC',
  characterCertificate: 'Character Certificate',
};
const STANDARD_DOC_KEYS = Object.keys(STANDARD_DOC_LABELS);

const EXTRA_DOC_LABELS = {
  pictures: 'Passport Photograph',
  photos: 'Passport Photograph',
  formB: 'Form B / CNIC Copy',
  dmcMatric: 'Matric DMC',
  dmcIntermediate: 'Intermediate DMC',
  fatherCnic: 'Father / Guardian CNIC',
  migration: 'Migration Certificate',
  affidavit: 'Affidavit / Character Certificate',
  admissionForm: 'Admission Form',
};

const DOC_ALIAS_GROUPS = {
  photograph: ['photograph', 'pictures', 'photos', 'photo'],
  cnicCopy: ['cniccopy', 'formb', 'bform', 'fathercnic'],
  matricDmc: ['matricdmc', 'dmcmatric', 'matric'],
  guardianContact: ['guardiancontact', 'fathercnic', 'guardiancnic'],
  characterCertificate: ['charactercertificate', 'affidavit'],
};

function normalizeProgramLevel(level, programName = '') {
  const normLevel = String(level || '').trim().toUpperCase();
  if (normLevel === 'UNDERGRADUATE' || normLevel.includes('UNDERGRAD') || normLevel === 'BS') {
    return 'UNDERGRADUATE';
  }
  if (
    normLevel === 'INTERMEDIATE' ||
    normLevel.includes('INTER') ||
    normLevel === 'HSSC' ||
    normLevel === 'FSC' ||
    normLevel === 'FA' ||
    normLevel === 'ICS' ||
    normLevel === 'ICOM'
  ) {
    return 'INTERMEDIATE';
  }
  const normName = String(programName || '').trim().toUpperCase();
  if (
    normName.includes('BS ') ||
    normName.startsWith('BS') ||
    normName.includes('UNDERGRADUATE') ||
    normName.includes('BACHELOR')
  ) {
    return 'UNDERGRADUATE';
  }
  if (
    normName.includes('FSC') ||
    normName.includes('F.SC') ||
    normName.includes('FA ') ||
    normName.includes('F.A') ||
    normName.includes('ICS') ||
    normName.includes('I.C.S') ||
    normName.includes('ICOM') ||
    normName.includes('I.COM') ||
    normName.includes('INTERMEDIATE') ||
    normName.includes('HSSC')
  ) {
    return 'INTERMEDIATE';
  }
  return normLevel || 'OTHER';
}

const INTERMEDIATE_DOC_DEFS = [
  { key: 'formB', label: 'Student CNIC / Form-B', mandatory: true, aliases: ['formB', 'studentCnic', 'cnic', 'form-B', 'bForm', 'b_form', 'B Form', 'Form B', 'Form B / Domicile', 'form_b', 'student_cnic'] },
  { key: 'fatherCnic', label: 'Father / Guardian CNIC', mandatory: true, aliases: ['fatherCnic', 'father_cnic', 'guardianCnic', 'Father CNIC', 'Father / Guardian CNIC Copy', 'fatherOrGuardianCnic', 'guardian_cnic', 'parentCNIC'] },
  { key: 'dmcMatric', label: '10th DMC', mandatory: true, aliases: ['dmcMatric', 'matricDmc', 'matric', 'DMC Matric', 'Matric DMC', '10th dmc', '10th DMC', 'dmc_matric'] },
  { key: 'pictures', label: '4 Passport Size Pictures', mandatory: true, aliases: ['pictures', 'photos', 'photo', '4 Photos', '4 Passport Size Pictures', '4 Passport Size Photographs'] },
  { key: 'affidavit', label: 'Affidavit', mandatory: false, aliases: ['affidavit', 'Affidavit', 'characterCertificate', 'Character Certificate / Affidavit'] },
  { key: 'migration', label: 'Migration', mandatory: false, aliases: ['migration', 'migrationCertificate', 'Migration', 'Migration (if from other board)', 'Migration / NOC Certificate'] },
];

const UNDERGRADUATE_DOC_DEFS = [
  { key: 'formB', label: 'Student CNIC / Form-B', mandatory: true, aliases: ['formB', 'studentCnic', 'cnic', 'form-B', 'bForm', 'b_form', 'B Form', 'Form B', 'Form B / Domicile', 'form_b', 'student_cnic'] },
  { key: 'fatherCnic', label: 'Father / Guardian CNIC', mandatory: true, aliases: ['fatherCnic', 'father_cnic', 'guardianCnic', 'Father CNIC', 'Father / Guardian CNIC Copy', 'fatherOrGuardianCnic', 'guardian_cnic', 'parentCNIC'] },
  { key: 'dmcMatric', label: '10th DMC', mandatory: true, aliases: ['dmcMatric', 'matricDmc', 'matric', 'DMC Matric', 'Matric DMC', '10th dmc', '10th DMC', 'dmc_matric'] },
  { key: 'dmcIntermediate', label: 'FSC DMC', mandatory: true, aliases: ['dmcIntermediate', 'interDmc', 'intermediate', 'DMC Intermediate', 'Inter DMC', 'fscDmc', 'fsc_dmc', 'FSC DMC'] },
  { key: 'pictures', label: '4 Passport Size Pictures', mandatory: true, aliases: ['pictures', 'photos', 'photo', '4 Photos', '4 Passport Size Pictures', '4 Passport Size Photographs'] },
  { key: 'affidavit', label: 'Affidavit', mandatory: false, aliases: ['affidavit', 'Affidavit', 'characterCertificate', 'Character Certificate / Affidavit'] },
  { key: 'migration', label: 'Migration', mandatory: false, aliases: ['migration', 'migrationCertificate', 'Migration', 'Migration (if from other board)', 'Migration / NOC Certificate'] },
];

const OTHER_DOC_DEFS = [
  { key: 'formB', label: 'Student CNIC / Form-B', mandatory: true, aliases: ['formB', 'studentCnic', 'cnic', 'form-B', 'bForm', 'b_form', 'B Form', 'Form B', 'Form B / Domicile', 'form_b', 'student_cnic'] },
  { key: 'fatherCnic', label: 'Father / Guardian CNIC', mandatory: true, aliases: ['fatherCnic', 'father_cnic', 'guardianCnic', 'Father CNIC', 'Father / Guardian CNIC Copy', 'fatherOrGuardianCnic', 'guardian_cnic', 'parentCNIC'] },
  { key: 'pictures', label: '4 Passport Size Pictures', mandatory: true, aliases: ['pictures', 'photos', 'photo', '4 Photos', '4 Passport Size Pictures', '4 Passport Size Photographs'] },
];

function getDocDefsForProgram(level, programName = '') {
  const norm = normalizeProgramLevel(level, programName);
  if (norm === 'UNDERGRADUATE') return UNDERGRADUATE_DOC_DEFS;
  if (norm === 'INTERMEDIATE') return INTERMEDIATE_DOC_DEFS;
  return OTHER_DOC_DEFS;
}

function checkDocSubmitted(docDef, rawDocs = {}) {
  let parsed = rawDocs;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { parsed = {}; }
  }
  if (!parsed || typeof parsed !== 'object') return false;
  const aliases = docDef.aliases || [docDef.key];
  for (const alias of aliases) {
    if (parsed[alias] === true || parsed[alias] === 'true' || parsed[alias] === 1) {
      return true;
    }
  }
  return false;
}

const INQUIRY_TYPE_OPTIONS = [
  { value: 'PHYSICAL', label: 'Physical' },
  { value: 'HEAD_OFFICE', label: 'Head Office (HO)' },
  { value: 'REGIONAL_OFFICE', label: 'Regional Office (RO)' },
  { value: 'SOCIAL_MEDIA', label: 'Social Media' },
  { value: 'TELEPHONE', label: 'Telephone' },
  { value: 'REFERENCE', label: 'Reference' },
];

const SOURCE_OPTIONS = INQUIRY_TYPE_OPTIONS;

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

function buildDateBounds(dateFrom, dateTo) {
  if (!dateFrom && !dateTo) return null;
  const bounds = {};
  if (dateFrom) {
    const start = new Date(dateFrom);
    if (!Number.isNaN(start.getTime())) {
      start.setHours(0, 0, 0, 0);
      bounds.$gte = start;
    }
  }
  if (dateTo) {
    const end = new Date(dateTo);
    if (!Number.isNaN(end.getTime())) {
      end.setHours(23, 59, 59, 999);
      bounds.$lte = end;
    }
  }
  return Object.keys(bounds).length > 0 ? bounds : null;
}

function normalizeSource(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'Physical';
  const up = s.toUpperCase().replace(/\s+/g, '_');
  if (up === 'PHYSICAL' || up === 'WALK-IN' || up === 'WALK_IN' || up === 'WALKIN') return 'Physical';
  if (up === 'HEAD_OFFICE' || up === 'HEAD_OFFICE_(HO)' || up === 'HO') return 'Head Office (HO)';
  if (up === 'REGIONAL_OFFICE' || up === 'REGIONAL_OFFICE_(RO)' || up === 'RO') return 'Regional Office (RO)';
  if (up === 'SOCIAL_MEDIA' || up === 'FACEBOOK' || up === 'WEBSITE') return 'Social Media';
  if (up === 'TELEPHONE' || up === 'PHONE') return 'Telephone';
  if (up === 'REFERENCE' || up === 'REFERRAL') return 'Reference';
  return s.charAt(0).toUpperCase() + s.slice(1);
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

function getMissingStudentDocs(student) {
  const rawDocs = toPlainDocsMap(student?.documents);
  const keys = Object.keys(rawDocs);
  if (keys.length > 0) {
    return keys
      .filter((k) => rawDocs[k] === false || rawDocs[k] === 'false' || rawDocs[k] === 0)
      .map((k) => ({ docKey: k, label: STANDARD_DOC_LABELS[k] || EXTRA_DOC_LABELS[k] || formatDocKeyLabel(k) }));
  }
  return STANDARD_DOC_KEYS.map((k) => ({ docKey: k, label: STANDARD_DOC_LABELS[k] }));
}

function formatDocKeyLabel(key) {
  return String(key || '')
    .replace(/([A-Z])/g, ' $1')
    .replace(/[_-]+/g, ' ')
    .trim()
    .replace(/^./, (c) => c.toUpperCase()) || 'Document';
}

function makeInquiryCode(inq) {
  return inq?.inquiryCode || `INQ-${String(inq?._id || '').slice(-6).toUpperCase()}`;
}

function resolveOfficerName(inq) {
  if (inq?.assignedOfficerName) return inq.assignedOfficerName;
  if (inq?.assignedOfficerId && typeof inq.assignedOfficerId === 'object' && inq.assignedOfficerId.name) {
    return inq.assignedOfficerId.name;
  }
  return 'Unassigned';
}

function isNonCancelledStudent(student) {
  return Boolean(student) && !/^cancelled$/i.test(String(student.status || '').trim());
}

/**
 * Cross-match inquiries to admitted Student documents (primary: Student.inquiryId,
 * fallback: phone/CNIC for APPROVED inquiries without linked inquiryId).
 */
async function matchStudentsForInquiries(inquiries = []) {
  if (!inquiries.length) return new Map();
  const inqIds = inquiries.map((i) => i._id);
  const linked = await Student.find({ inquiryId: { $in: inqIds } })
    .populate('programId', 'name')
    .populate('classId', 'name')
    .populate('sectionId', 'name')
    .populate('sessionId', 'name')
    .lean();

  const studentMap = new Map();
  for (const s of linked) {
    if (s.inquiryId && isNonCancelledStudent(s)) {
      studentMap.set(String(s.inquiryId), s);
    }
  }

  const unlinkedApproved = inquiries.filter(
    (i) => !studentMap.has(String(i._id)) && (i.status === 'APPROVED' || i.applicationStatus === 'APPROVED')
  );
  if (unlinkedApproved.length > 0) {
    const phones = unlinkedApproved.map((i) => i.contactNumber).filter(Boolean);
    const cnics = unlinkedApproved.map((i) => i.studentCnic).filter(Boolean);
    if (phones.length > 0 || cnics.length > 0) {
      const orConds = [];
      if (phones.length > 0) orConds.push({ parentOrGuardianPhone: { $in: phones } });
      if (cnics.length > 0) orConds.push({ studentCnic: { $in: cnics } });
      const fallback = await Student.find({ $or: orConds })
        .populate('programId', 'name')
        .populate('classId', 'name')
        .populate('sectionId', 'name')
        .populate('sessionId', 'name')
        .lean();

      for (const fs of fallback) {
        if (!isNonCancelledStudent(fs)) continue;
        const match = unlinkedApproved.find(
          (i) =>
            (i.studentCnic && fs.studentCnic && i.studentCnic === fs.studentCnic) ||
            (i.contactNumber && fs.parentOrGuardianPhone && i.contactNumber === fs.parentOrGuardianPhone)
        );
        if (match && !studentMap.has(String(match._id))) {
          studentMap.set(String(match._id), fs);
        }
      }
    }
  }
  return studentMap;
}

async function resolveSelectedFilters(query = {}, labels = {}) {
  const out = [];
  if (query.sessionId && query.sessionId !== 'all') {
    const ids = toObjectIds(query.sessionId);
    if (ids.length > 0) {
      const docs = await AcademicSession.find({ _id: { $in: ids } }).select('name').lean();
      out.push({ label: 'Session', value: docs.map((d) => d.name).join(', ') || String(query.sessionId) });
    }
  }
  if (query.programId && query.programId !== 'all') {
    const ids = toObjectIds(query.programId);
    if (ids.length > 0) {
      const docs = await Program.find({ _id: { $in: ids } }).select('name').lean();
      out.push({ label: 'Program', value: docs.map((d) => d.name).join(', ') || String(query.programId) });
    }
  }
  if (query.dateFrom || query.dateTo) {
    out.push({
      label: 'Date Range',
      value: `${query.dateFrom ? formatDate(query.dateFrom) : 'Start'} – ${query.dateTo ? formatDate(query.dateTo) : 'Today'}`,
    });
  }
  Object.entries(labels).forEach(([k, lbl]) => {
    if (query[k] && query[k] !== 'all') {
      out.push({ label: lbl, value: String(query[k]) });
    }
  });
  return out;
}

function getNextFollowUpDate(inq) {
  const followUps = Array.isArray(inq?.followUps) ? inq.followUps : [];
  const pending = followUps
    .filter((f) => String(f.status || 'PENDING').toUpperCase() === 'PENDING' && f.date)
    .sort((a, b) => new Date(a.date) - new Date(b.date));
  if (pending.length > 0) return pending[0].date;
  return inq?.followUpDate || null;
}

// =============================================================================
// Page 2: Admissions — Inquiry & Lead Register
// =============================================================================
async function runInquiryRegister(query = {}, ctxOrUser = null) {
  const { sessionCtx } = await resolveCtx(query, ctxOrUser);
  const mongoQuery = {};

  // 1. Session Filter (preselects active session by default)
  if (query.sessionId && query.sessionId !== 'all') {
    applyMultiIdFilter(mongoQuery, 'sessionId', query.sessionId);
  } else if (!query.sessionId && sessionCtx?.sessionObjId) {
    mongoQuery.sessionId = sessionCtx.sessionObjId;
  }

  // 2. Program Interest Filter
  applyMultiIdFilter(mongoQuery, 'programInterest', query.programId);

  // 3. Inquiry Type Filter
  const rawInqType = query.inquiryType || query.source;
  if (rawInqType && rawInqType !== 'all') {
    const types = parseMulti(rawInqType).filter((t) => !/^all$/i.test(t));
    if (types.length > 0) {
      mongoQuery.inquiryType = types.length === 1 ? types[0] : { $in: types };
    }
  }

  // 4. Staff / Officer Filter
  const rawOfficer = query.officerId || query.assignedOfficerId || query.staffId;
  if (rawOfficer && rawOfficer !== 'all') {
    applyMultiIdFilter(mongoQuery, 'assignedOfficerId', rawOfficer);
  }

  // 5. Date Range Filter
  const dateBounds = buildDateBounds(query.dateFrom, query.dateTo);
  if (dateBounds) mongoQuery.createdAt = dateBounds;

  const [inquiries, selectedFilters] = await Promise.all([
    FrontOfficeInquiry.find(mongoQuery)
      .populate('programInterest', 'name')
      .populate('assignedOfficerId', 'name staffId')
      .populate('sessionId', 'name')
      .sort({ createdAt: -1 })
      .lean(),
    resolveSelectedFilters(query, { inquiryType: 'Inquiry Type', status: 'Status', search: 'Search' }),
  ]);

  const studentMap = await matchStudentsForInquiries(inquiries);
  const now = new Date();
  const statusValues = parseMulti(query.status)
    .filter((s) => !/^all$/i.test(s))
    .map((s) => s.trim().toUpperCase());
  const searchLower = String(query.search || '').trim().toLowerCase();

  const enriched = [];
  for (const inq of inquiries) {
    const student = studentMap.get(String(inq._id)) || null;
    const isEnrolled = Boolean(student);
    const followUps = Array.isArray(inq.followUps) ? inq.followUps : [];
    const inqStatus = String(inq.status || 'NEW').toUpperCase();
    const appStatus = String(inq.applicationStatus || '').toUpperCase();
    const isContacted = followUps.length > 0 || inqStatus !== 'NEW';

    let statusLabel = 'New';
    if (isEnrolled) statusLabel = 'Enrolled';
    else if (inqStatus === 'REJECTED' || appStatus === 'REJECTED') statusLabel = 'Rejected';
    else if (inqStatus === 'APPROVED' || appStatus === 'APPROVED') statusLabel = 'Approved';
    else if (inqStatus === 'UNDER_REVIEW' || ['SUBMITTED', 'UNDER_REVIEW'].includes(appStatus) || inq.appliedAt) statusLabel = 'Under Review';
    else if (followUps.length > 0) statusLabel = 'Follow-up';

    if (statusValues.length > 0) {
      const matchStatus = statusValues.some((sv) =>
        (sv === 'ENROLLED' && isEnrolled) ||
        ((sv === 'UNDER_REVIEW' || sv === 'APPLIED') && (inqStatus === 'UNDER_REVIEW' || ['SUBMITTED', 'UNDER_REVIEW', 'APPROVED'].includes(appStatus) || Boolean(inq.appliedAt)) && !isEnrolled) ||
        (sv === 'FOLLOW-UP' && statusLabel === 'Follow-up') ||
        (sv === 'APPROVED' && (inqStatus === 'APPROVED' || appStatus === 'APPROVED')) ||
        (sv === 'REJECTED' && (inqStatus === 'REJECTED' || appStatus === 'REJECTED')) ||
        (sv === 'NEW' && statusLabel === 'New')
      );
      if (!matchStatus) continue;
    }

    const inquiryCode = makeInquiryCode(inq);
    const officerName = resolveOfficerName(inq);
    const programName = inq.programInterest?.name || 'General';
    const inqTypeLabel = normalizeSource(inq.inquiryType);

    if (searchLower) {
      const hay = [
        inquiryCode,
        inq.studentName,
        inq.fatherName,
        inq.contactNumber,
        inq.studentCnic,
        programName,
        officerName,
        inqTypeLabel,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(searchLower)) continue;
    }

    const nextFollowUpRaw = getNextFollowUpDate(inq);
    const followUpOverdueDays =
      !isEnrolled && inqStatus !== 'REJECTED' && nextFollowUpRaw && new Date(nextFollowUpRaw) < now
        ? daysBetween(nextFollowUpRaw, now)
        : 0;

    enriched.push({
      id: String(inq._id),
      inquiryCode,
      studentName: inq.studentName || '—',
      programName,
      inquiryType: inqTypeLabel,
      officerName,
      statusLabel,
      followUpOverdueDays,
      nextFollowUpDate: nextFollowUpRaw ? formatDate(nextFollowUpRaw) : '—',
      isContacted,
      isEnrolled,
      isRejected: inqStatus === 'REJECTED' || appStatus === 'REJECTED',
      actionContext: {
        inquiryId: String(inq._id),
        studentName: inq.studentName,
        navigatePath: `/front-office/inquiry?inquiryId=${inq._id}&search=${encodeURIComponent(inq.studentName || '')}`,
        applicationStatus: inq.applicationStatus || 'INQUIRY',
        assignedOfficerName: officerName === 'Unassigned' ? '' : officerName,
      },
    });
  }

  const totalCount = enriched.length;
  const contactedCount = enriched.filter((r) => r.isContacted).length;
  const enrolledCount = enriched.filter((r) => r.isEnrolled).length;
  const overdueFollowUps = enriched.filter((r) => r.followUpOverdueDays > 0 || r.statusLabel === 'Follow-up').length;
  const uncontactedPending = enriched.filter((r) => !r.isContacted && !r.isEnrolled && !r.isRejected).length;

  return {
    selectedFilters,
    kpis: [
      { label: 'Total Inquiries', value: formatNum(totalCount) },
      { label: 'Contacted', value: formatNum(contactedCount) },
      { label: 'Follow-up Due', value: formatNum(overdueFollowUps) },
      { label: 'Enrolled', value: formatNum(enrolledCount) },
    ],
    columns: [
      { key: 'inquiryCode', label: 'Inquiry ID' },
      { key: 'studentName', label: 'Applicant' },
      { key: 'programName', label: 'Program' },
      { key: 'inquiryType', label: 'Inquiry Type' },
      { key: 'officerName', label: 'Officer / Staff' },
      { key: 'statusLabel', label: 'Status' },
    ],
    rows: enriched,
    totalsRow: null,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: overdueFollowUps > 0 ? 'warning' : 'info',
      message:
        overdueFollowUps > 0
          ? `${overdueFollowUps} inquiries currently require follow-up attention (${uncontactedPending} uncontacted).`
          : 'All active admission inquiries have been contacted and are on track.',
    },
  };
}

// =============================================================================
// Page 3: Admissions — Application Register
// =============================================================================
async function runApplicationRegister(query = {}, ctxOrUser = null) {
  await resolveCtx(query, ctxOrUser);
  const sessionIds = toObjectIds(query.sessionId);
  const programIds = toObjectIds(query.programId);

  const inqFilter = {
    $or: [
      { applicationStatus: { $in: ['SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'REJECTED'] } },
      { appliedAt: { $ne: null } },
      { status: { $in: ['APPROVED', 'REJECTED'] } },
    ],
  };
  if (sessionIds.length > 0) inqFilter.sessionId = sessionIds.length === 1 ? sessionIds[0] : { $in: sessionIds };
  if (programIds.length > 0) inqFilter.programInterest = programIds.length === 1 ? programIds[0] : { $in: programIds };

  const studentFilter = {
    $or: [
      { inquiryId: { $ne: null } },
      { admissionFormNumber: { $nin: ['', null] } },
      { status: { $regex: /^pending$/i } },
    ],
  };
  if (sessionIds.length > 0) {
    studentFilter.$and = [
      {
        $or: [
          { sessionId: sessionIds.length === 1 ? sessionIds[0] : { $in: sessionIds } },
          { 'academicRecords.sessionId': sessionIds.length === 1 ? sessionIds[0] : { $in: sessionIds } },
        ],
      },
    ];
  }
  if (programIds.length > 0) {
    studentFilter.programId = programIds.length === 1 ? programIds[0] : { $in: programIds };
  }

  const [inquiries, candidateStudents, selectedFilters] = await Promise.all([
    FrontOfficeInquiry.find(inqFilter)
      .populate('programInterest', 'name')
      .sort({ appliedAt: -1, createdAt: -1 })
      .lean(),
    Student.find(studentFilter)
      .populate('programId', 'name')
      .sort({ admissionDate: -1, createdAt: -1 })
      .lean(),
    resolveSelectedFilters(query, { applicationStatus: 'Application Status', search: 'Search' }),
  ]);

  const linkedMap = await matchStudentsForInquiries(inquiries);
  const consumedStudentIds = new Set();
  for (const s of linkedMap.values()) consumedStudentIds.add(String(s._id));

  // Also include inquiries referenced directly via Student.inquiryId even if inquiry status was NEW
  const extraInqIds = candidateStudents
    .map((s) => s.inquiryId)
    .filter((id) => id && !inquiries.some((i) => String(i._id) === String(id)));
  if (extraInqIds.length > 0) {
    const extraInqs = await FrontOfficeInquiry.find({ _id: { $in: extraInqIds } })
      .populate('programInterest', 'name')
      .lean();
    for (const ei of extraInqs) {
      if (sessionIds.length > 0 && ei.sessionId && !sessionIds.some((id) => String(id) === String(ei.sessionId))) {
        continue;
      }
      if (programIds.length > 0 && ei.programInterest && !programIds.some((id) => String(id) === String(ei.programInterest._id || ei.programInterest))) {
        continue;
      }
      inquiries.push(ei);
      const matchStu = candidateStudents.find((s) => String(s.inquiryId) === String(ei._id));
      if (matchStu && isNonCancelledStudent(matchStu)) {
        linkedMap.set(String(ei._id), matchStu);
        consumedStudentIds.add(String(matchStu._id));
      }
    }
  }

  const dateBounds = buildDateBounds(query.dateFrom, query.dateTo);
  const appStatusValues = parseMulti(query.applicationStatus)
    .filter((s) => !/^all$/i.test(s))
    .map((s) => s.trim().toUpperCase());
  const searchLower = String(query.search || '').trim().toLowerCase();

  const records = [];

  const pushRecord = ({ inq = null, student = null }) => {
    const appliedRaw = inq?.appliedAt || inq?.createdAt || student?.admissionDate || student?.createdAt;
    if (dateBounds && appliedRaw) {
      const dt = new Date(appliedRaw);
      if (dateBounds.$gte && dt < dateBounds.$gte) return;
      if (dateBounds.$lte && dt > dateBounds.$lte) return;
    }

    const inqStatus = String(inq?.status || '').toUpperCase();
    const rawAppStatus = String(inq?.applicationStatus || '').toUpperCase();
    const stuStatus = String(student?.status || '').toUpperCase();

    let normStatus = 'SUBMITTED';
    if (student && !['CANCELLED', 'PENDING'].includes(stuStatus)) {
      normStatus = 'APPROVED';
    } else if (['SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'REJECTED'].includes(rawAppStatus)) {
      normStatus = rawAppStatus;
    } else if (inqStatus === 'APPROVED') {
      normStatus = 'APPROVED';
    } else if (inqStatus === 'REJECTED' || stuStatus === 'CANCELLED') {
      normStatus = 'REJECTED';
    } else if (stuStatus === 'PENDING') {
      normStatus = 'PENDING';
    }

    if (appStatusValues.length > 0) {
      const matchedAppStatus = appStatusValues.some((sv) =>
        sv === 'PENDING' ? ['PENDING', 'SUBMITTED', 'UNDER_REVIEW'].includes(normStatus) : normStatus === sv
      );
      if (!matchedAppStatus) return;
    }

    const missingInqDocs = (inq?.missingDocuments || []).filter((d) => d.status !== 'COMPLETE');
    const missingStuDocs = student ? getMissingStudentDocs(student) : [];
    const seenDocKeys = new Set(missingInqDocs.map((d) => d.docKey).filter(Boolean));
    const combinedMissingCount =
      missingInqDocs.length + missingStuDocs.filter((d) => !seenDocKeys.has(d.docKey)).length;

    const isIncomplete = combinedMissingCount > 0;
    const applicationId =
      inq?.applicationId ||
      student?.admissionFormNumber ||
      (inq ? `APP-${String(inq._id).slice(-6).toUpperCase()}` : `APP-${String(student._id).slice(-6).toUpperCase()}`);
    const applicant = inq?.studentName || fullName(student) || '—';
    const programName = inq?.programInterest?.name || student?.programId?.name || 'General';

    if (searchLower) {
      const hay = [applicationId, applicant, programName, student?.rollNumber, inq?.contactNumber]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(searchLower)) return;
    }

    const decisionMap = {
      SUBMITTED: 'Submitted',
      UNDER_REVIEW: 'Under Review',
      APPROVED: student && !['CANCELLED', 'PENDING'].includes(stuStatus) ? 'Approved (Enrolled)' : 'Approved',
      REJECTED: stuStatus === 'CANCELLED' ? 'Rejected / Cancelled' : 'Rejected',
      PENDING: 'Pending Decision',
    };

    records.push({
      id: String(inq?._id || student?._id),
      applicationId,
      applicant,
      programName,
      appliedOn: formatDate(appliedRaw),
      documentsStatus: isIncomplete ? `Incomplete (${combinedMissingCount})` : 'Complete',
      decision: decisionMap[normStatus] || normStatus,
      isComplete: !isIncomplete,
      isIncomplete,
      isUnderReview: normStatus === 'UNDER_REVIEW',
      drilldownKey: student ? 'students-profile-360' : isIncomplete ? 'admissions-missing-documents' : undefined,
      drilldownFilters: student ? { studentId: String(student._id) } : undefined,
    });
  };

  for (const inq of inquiries) {
    pushRecord({ inq, student: linkedMap.get(String(inq._id)) || null });
  }
  for (const stu of candidateStudents) {
    if (consumedStudentIds.has(String(stu._id))) continue;
    pushRecord({ inq: null, student: stu });
  }

  const completeCount = records.filter((r) => r.isComplete).length;
  const incompleteCount = records.filter((r) => r.isIncomplete).length;
  const underReviewCount = records.filter((r) => r.isUnderReview).length;

  return {
    selectedFilters,
    kpis: [
      { label: 'Applications', value: formatNum(records.length) },
      { label: 'Complete', value: formatNum(completeCount) },
      { label: 'Incomplete', value: formatNum(incompleteCount), drilldownKey: 'admissions-missing-documents' },
      { label: 'Under review', value: formatNum(underReviewCount) },
    ],
    columns: [
      { key: 'applicationId', label: 'Application ID' },
      { key: 'applicant', label: 'Applicant' },
      { key: 'programName', label: 'Program' },
      { key: 'appliedOn', label: 'Applied on' },
      { key: 'documentsStatus', label: 'Documents' },
      { key: 'decision', label: 'Decision' },
    ],
    rows: records,
    totalsRow: null,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: incompleteCount > 0 ? 'warning' : 'info',
      message:
        incompleteCount > 0
          ? `${incompleteCount} applications have incomplete documents and ${underReviewCount} are awaiting review decision.`
          : `${records.length} applications reviewed; all submitted files have complete documentation.`,
    },
  };
}

// =============================================================================
// Page 4: Admissions — Enrollment & Admission Summary
// =============================================================================
async function runEnrollmentSummary(query = {}, ctxOrUser = null) {
  const { sessionCtx } = await resolveCtx(query, ctxOrUser);
  const andConds = [];

  // 1. Session Filter (preselect active session by default)
  const sessionIds = toObjectIds(query.sessionId);
  if (sessionIds.length > 0) {
    andConds.push({
      $or: [
        { sessionId: sessionIds.length === 1 ? sessionIds[0] : { $in: sessionIds } },
        { 'academicRecords.sessionId': sessionIds.length === 1 ? sessionIds[0] : { $in: sessionIds } },
      ],
    });
  } else if (!query.sessionId && sessionCtx?.sessionObjId) {
    andConds.push({
      $or: [
        { sessionId: sessionCtx.sessionObjId },
        { 'academicRecords.sessionId': sessionCtx.sessionObjId },
      ],
    });
  }

  // 2. Program Filter
  const programIds = toObjectIds(query.programId);
  if (programIds.length > 0) {
    andConds.push({ programId: programIds.length === 1 ? programIds[0] : { $in: programIds } });
  }

  // 3. Staff / Officer Filter
  const rawOfficer = query.officerId || query.assignedOfficerId || query.staffId;
  if (rawOfficer && rawOfficer !== 'all') {
    const oIds = toObjectIds(rawOfficer);
    if (oIds.length > 0) {
      andConds.push({ assignedOfficerId: { $in: oIds } });
    }
  }

  // 4. Date Range Filter
  const dateBounds = buildDateBounds(query.dateFrom, query.dateTo);
  if (dateBounds) {
    andConds.push({ admissionDate: dateBounds });
  }

  // 5. Gender Filter
  const genderCond = {};
  applyMultiStringFilter(genderCond, 'gender', query.gender, { caseInsensitive: true });
  if (Object.keys(genderCond).length > 0) {
    andConds.push(genderCond);
  }

  // 6. Search Filter
  const searchCond = buildStudentSearchCondition(query.search);
  if (searchCond) {
    andConds.push(searchCond);
  }

  const rawStatuses = parseMulti(query.status).filter((s) => !/^all$/i.test(s));
  const hasExplicitStatus = rawStatuses.length > 0;
  if (hasExplicitStatus) {
    const statusOr = [];
    let needsActive = false;
    const otherStatuses = [];
    for (const s of rawStatuses) {
      const up = s.toUpperCase();
      if (up === 'ENROLLED' || up === 'ACTIVE') needsActive = true;
      else otherStatuses.push(up);
    }
    if (needsActive) statusOr.push(ACTIVE_STUDENT_FILTER);
    if (otherStatuses.length > 0) statusOr.push(buildStudentStatusCondition(otherStatuses.join(',')));
    if (statusOr.length === 1) andConds.push(statusOr[0]);
    else if (statusOr.length > 1) andConds.push({ $or: statusOr });
  }

  const mongoQuery = andConds.length > 0 ? { $and: andConds } : {};
  const [rawStudents, allPrograms, selectedFilters] = await Promise.all([
    Student.find(mongoQuery)
      .populate('programId', 'name')
      .populate('classId', 'name')
      .populate('assignedOfficerId', 'name staffId')
      .sort({ admissionDate: -1, rollNumber: 1 })
      .lean(),
    Program.find().select('name').lean(),
    resolveSelectedFilters(query, { status: 'Status', gender: 'Gender', search: 'Search' }),
  ]);

  // Strict deduplication by unique Student._id
  const uniqueMap = new Map();
  for (const s of rawStudents) {
    const id = String(s._id);
    if (!uniqueMap.has(id)) uniqueMap.set(id, s);
  }
  const uniqueStudents = Array.from(uniqueMap.values());

  // Exclude CANCELLED / non-active from Active enrollment KPI unless explicitly filtered
  const activePool = hasExplicitStatus ? uniqueStudents : uniqueStudents.filter(isStudentActive);

  const progCounts = new Map();
  for (const s of activePool) {
    const pId = String(s.programId?._id || s.programId || '');
    const pName = s.programId?.name || 'Unassigned';
    const cur = progCounts.get(pName) || { programId: pId, programName: pName, count: 0 };
    cur.count += 1;
    progCounts.set(pName, cur);
  }
  for (const p of allPrograms) {
    if (progCounts.size < 3 && !progCounts.has(p.name)) {
      progCounts.set(p.name, { programId: String(p._id), programName: p.name, count: 0 });
    }
  }
  const topPrograms = Array.from(progCounts.values())
    .sort((a, b) => b.count - a.count || a.programName.localeCompare(b.programName))
    .slice(0, 3);

  const kpis = [
    { label: 'Total Enrolled', value: formatNum(activePool.length) },
    ...topPrograms.map((tp) => ({
      label: tp.programName,
      value: formatNum(tp.count),
    })),
  ];

  const rows = uniqueStudents.map((s) => {
    const sName = fullName(s) || '—';
    const roll = s.rollNumber || '—';
    const father = s.fatherOrguardian || s.fatherName || '—';
    return {
      id: String(s._id),
      rollNumber: roll,
      studentName: sName,
      fatherName: father,
      studentInfo: `${sName}\nRoll #: ${roll} • S/O: ${father}`,
      programName: s.programId?.name || '—',
      className: s.classId?.name || '—',
      gender: s.gender || '—',
      officerName: s.assignedOfficerId?.name || s.assignedOfficerName || '—',
      admissionDate: formatDate(s.admissionDate || s.createdAt),
      status: s.status || 'ACTIVE',
    };
  });

  const cancelledOrInactive = uniqueStudents.length - activePool.length;
  const chartData = Array.from(progCounts.values()).map((p) => ({
    program: p.programName,
    enrolled: p.count,
  }));

  return {
    selectedFilters,
    kpis,
    columns: [
      { key: 'studentInfo', label: 'Student / Roll # / Father' },
      { key: 'programName', label: 'Program' },
      { key: 'className', label: 'Class' },
      { key: 'gender', label: 'Gender' },
      { key: 'officerName', label: 'Officer / Staff' },
      { key: 'admissionDate', label: 'Admission date' },
      { key: 'status', label: 'Status' },
    ],
    rows,
    totalsRow: null,
    charts: chartData.length > 0
      ? [{
          type: 'bar',
          title: 'Confirmed Enrollment by Program',
          xKey: 'program',
          data: chartData,
          series: [{ dataKey: 'enrolled', label: 'Enrolled Students' }],
        }]
      : [],
    secondaryTables: [],
    insight: {
      severity: cancelledOrInactive > 0 ? 'warning' : 'info',
      message: hasExplicitStatus
        ? `Showing ${uniqueStudents.length} unique students matching status "${rawStatuses.join(', ')}".`
        : `${activePool.length} active enrolled students confirmed (${cancelledOrInactive} cancelled / non-active records excluded from active KPI).`,
    },
  };
}

// =============================================================================
// Page 5: Admissions — Source & Conversion Analysis
// =============================================================================
async function runSourceConversion(query = {}, ctxOrUser = null) {
  const { sessionCtx } = await resolveCtx(query, ctxOrUser);
  const activeSessionId = sessionCtx?.sessionObjId ? String(sessionCtx.sessionObjId) : undefined;

  const result = await studentService.getAdmissionConversionReport({
    sessionId: query.sessionId || activeSessionId,
    from: query.dateFrom || query.from,
    to: query.dateTo || query.to,
    inquiryType: query.inquiryType || query.source,
    officerId: query.officerId || query.assignedOfficerId || query.staffId,
    gender: query.gender,
    prospectusSold: query.prospectusSold,
    programId: query.programId,
    conversionStatus: query.conversionStatus || query.status,
    search: query.search,
  });

  const records = result?.records || [];
  const summary = result?.summary || {};
  const selectedFilters = await resolveSelectedFilters(query, {
    inquiryType: 'Inquiry Type',
    conversionStatus: 'Status',
    search: 'Search',
  });

  const channelMap = new Map();
  const rows = [];

  for (const r of records) {
    const ch = r.inquiryType || 'General';
    const cur = channelMap.get(ch) || { channel: ch, inquiries: 0, converted: 0, prospectusSold: 0 };
    cur.inquiries += 1;
    if (r.isConverted) cur.converted += 1;
    if (r.prospectusSold) cur.prospectusSold += 1;
    channelMap.set(ch, cur);

    const sName = r.studentName || '—';
    const fName = r.fatherName || '—';
    const roll = r.studentDetails?.rollNumber;
    const rollLine = roll ? `Roll #: ${roll}` : 'No Roll #';
    const fatherLine = fName && fName !== '—' ? `S/O: ${fName}` : 'S/O: —';
    const studentInfo = `${sName}\n${rollLine} • ${fatherLine}`;

    rows.push({
      id: r.inquiryId,
      inquiryDate: formatDate(r.inquiryDate),
      studentName: sName,
      fatherName: fName,
      rollNumber: roll || '—',
      studentInfo,
      contactNumber: r.contactNumber || '—',
      programInterest: r.programInterest || '—',
      inquiryType: r.inquiryType || '—',
      officerName: r.assignedOfficerName || '—',
      prospectusLabel: r.prospectusSold ? `Sold (PKR ${r.prospectusFee || 0})` : 'Not Sold',
      conversionStatus: r.conversionStatus === 'CONVERTED' ? 'Converted (Enrolled)' : r.conversionStatus === 'REJECTED' ? 'Rejected' : 'Pending',
      admissionDate: r.studentDetails?.admissionDate ? formatDate(r.studentDetails.admissionDate) : '—',
    });
  }

  const chartData = Array.from(channelMap.values()).map((c) => ({
    source: c.channel,
    inquiries: c.inquiries,
    converted: c.converted,
    prospectusSold: c.prospectusSold,
  }));

  const totalInquiries = summary.totalInquiries ?? records.length;
  const convertedCount = summary.convertedCount ?? records.filter((r) => r.isConverted).length;
  const prospectusSoldCount = summary.prospectusSoldCount ?? records.filter((r) => r.prospectusSold).length;
  const conversionRate = summary.conversionRate !== undefined ? `${summary.conversionRate}%` : formatPct(convertedCount, totalInquiries);

  return {
    selectedFilters,
    kpis: [
      { label: 'Total Inquiries', value: formatNum(totalInquiries) },
      { label: 'Prospectus Sold', value: formatNum(prospectusSoldCount) },
      { label: 'Converted (Admissions)', value: formatNum(convertedCount) },
      { label: 'Conversion Rate', value: conversionRate },
    ],
    columns: [
      { key: 'inquiryDate', label: 'Inquiry Date' },
      { key: 'studentInfo', label: 'Applicant / Roll # / Father' },
      { key: 'contactNumber', label: 'Phone' },
      { key: 'programInterest', label: 'Program' },
      { key: 'inquiryType', label: 'Inquiry Type' },
      { key: 'officerName', label: 'Officer / Staff' },
      { key: 'prospectusLabel', label: 'Prospectus' },
      { key: 'conversionStatus', label: 'Status' },
      { key: 'admissionDate', label: 'Admission Date' },
    ],
    rows,
    totalsRow: null,
    charts: chartData.length > 0
      ? [{
          type: 'bar',
          title: 'Lead Conversion by Inquiry Type',
          xKey: 'source',
          data: chartData,
          series: [
            { dataKey: 'inquiries', label: 'Inquiries' },
            { dataKey: 'converted', label: 'Converted' },
            { dataKey: 'prospectusSold', label: 'Prospectus Sold' },
          ],
        }]
      : [],
    secondaryTables: [],
    insight: {
      severity: convertedCount === 0 && totalInquiries > 0 ? 'warning' : 'info',
      message:
        totalInquiries > 0
          ? `${convertedCount} out of ${totalInquiries} inquiries converted to completed admissions (${conversionRate} conversion rate).`
          : 'No inquiry records match the selected filters.',
    },
  };
}

// =============================================================================
// Page 6: Admissions — Missing Documents & Pending Actions
// =============================================================================
async function runMissingDocuments(query = {}, ctxOrUser = null) {
  const { sessionCtx } = await resolveCtx(query, ctxOrUser);
  const andConds = [];

  // Session
  const sessionIds = toObjectIds(query.sessionId);
  if (sessionIds.length > 0) {
    andConds.push({
      $or: [
        { sessionId: sessionIds.length === 1 ? sessionIds[0] : { $in: sessionIds } },
        { 'academicRecords.sessionId': sessionIds.length === 1 ? sessionIds[0] : { $in: sessionIds } },
      ],
    });
  } else if (!query.sessionId && sessionCtx?.sessionObjId) {
    andConds.push({
      $or: [
        { sessionId: sessionCtx.sessionObjId },
        { 'academicRecords.sessionId': sessionCtx.sessionObjId },
      ],
    });
  }

  // Program
  const programIds = toObjectIds(query.programId);
  if (programIds.length > 0) {
    andConds.push({ programId: programIds.length === 1 ? programIds[0] : { $in: programIds } });
  }

  // Class
  const classIds = toObjectIds(query.classId);
  if (classIds.length > 0) {
    andConds.push({ classId: classIds.length === 1 ? classIds[0] : { $in: classIds } });
  }

  // Section
  const sectionIds = toObjectIds(query.sectionId);
  if (sectionIds.length > 0) {
    andConds.push({ sectionId: sectionIds.length === 1 ? sectionIds[0] : { $in: sectionIds } });
  }

  // Search
  const searchCond = buildStudentSearchCondition(query.search);
  if (searchCond) andConds.push(searchCond);

  // Active / enrolled students
  andConds.push({
    $or: [ACTIVE_STUDENT_FILTER, { status: { $regex: /^pending$/i }, passedOut: { $ne: true } }],
  });

  const mongoQuery = andConds.length > 0 ? { $and: andConds } : {};

  const [students, selectedFilters] = await Promise.all([
    Student.find(mongoQuery)
      .populate('programId', 'name level code')
      .populate('classId', 'name')
      .populate('sectionId', 'name')
      .populate('assignedOfficerId', 'name staffId')
      .populate('inquiryId', 'assignedOfficerName assignedOfficerId')
      .sort({ rollNumber: 1, createdAt: -1 })
      .lean(),
    resolveSelectedFilters(query, { status: 'Status', missingItem: 'Missing Item' }),
  ]);

  const rawOfficer = query.officerId || query.assignedOfficerId || query.staffId;
  const officerFilterIds = rawOfficer && rawOfficer !== 'all' ? toObjectIds(rawOfficer) : [];

  const missingItemFilter = query.missingItem && query.missingItem !== 'all' ? String(query.missingItem).trim().toLowerCase() : null;
  const statusFilter = query.status && query.status !== 'all' ? String(query.status).trim().toUpperCase() : null;

  const rows = [];
  let completeCount = 0;
  let incompleteCount = 0;
  let totalMissingItems = 0;

  for (const s of students) {
    // Resolve officer
    const officerId = s.assignedOfficerId?._id || s.assignedOfficerId || s.inquiryId?.assignedOfficerId?._id || s.inquiryId?.assignedOfficerId || null;
    const officerName = s.assignedOfficerId?.name || s.assignedOfficerName || s.inquiryId?.assignedOfficerName || '—';

    if (officerFilterIds.length > 0) {
      if (!officerId || !officerFilterIds.some((id) => String(id) === String(officerId))) {
        continue;
      }
    }

    const progLevel = s.programId?.level;
    const progName = s.programId?.name || '';
    const docDefs = getDocDefsForProgram(progLevel, progName);

    const rawDocs = s.documents;
    const missingDefs = docDefs.filter((d) => d.mandatory && !checkDocSubmitted(d, rawDocs));

    const isComplete = missingDefs.length === 0;
    const isMatchedByItem = missingItemFilter ? missingDefs.some((d) => d.key.toLowerCase() === missingItemFilter || (d.aliases && d.aliases.some(a => a.toLowerCase() === missingItemFilter))) : true;

    if (missingItemFilter && !isMatchedByItem) {
      continue;
    }

    if (statusFilter === 'COMPLETE' && !isComplete) continue;
    if (statusFilter === 'INCOMPLETE' && isComplete) continue;

    if (isComplete) {
      completeCount += 1;
    } else {
      incompleteCount += 1;
      totalMissingItems += missingDefs.length;
    }

    const missingLabels = missingDefs.map((d) => d.label).join(', ') || 'All Complete';
    const sName = fullName(s) || '—';
    const fName = s.fatherOrguardian || s.fatherName || '—';
    const classSec = [s.classId?.name, s.sectionId?.name].filter(Boolean).join(' - ') || '—';

    rows.push({
      id: String(s._id),
      rollNumber: s.rollNumber || '—',
      studentName: sName,
      fatherName: fName,
      studentInfo: `${sName}\nRoll #: ${s.rollNumber || '—'} • S/O: ${fName}`,
      programName: progName || '—',
      className: classSec,
      missingDocuments: missingLabels,
      officerName,
      status: isComplete ? 'Complete' : 'Incomplete',
    });
  }

  return {
    selectedFilters,
    kpis: [
      { label: 'Total Students', value: formatNum(students.length) },
      { label: 'Complete Files', value: formatNum(completeCount) },
      { label: 'Incomplete Files', value: formatNum(incompleteCount) },
      { label: 'Missing Documents', value: formatNum(totalMissingItems) },
    ],
    columns: [
      { key: 'studentInfo', label: 'Student / Roll # / Father' },
      { key: 'programName', label: 'Program' },
      { key: 'className', label: 'Class & Section' },
      { key: 'missingDocuments', label: 'Missing Documents' },
      { key: 'officerName', label: 'Officer / Handled By' },
      { key: 'status', label: 'Status' },
    ],
    rows,
    totalsRow: null,
    charts: [],
    secondaryTables: [],
    insight: {
      severity: incompleteCount > 0 ? 'warning' : 'info',
      message:
        incompleteCount > 0
          ? `${incompleteCount} student files are currently incomplete with ${totalMissingItems} total missing document items.`
          : 'All filtered student admission files are complete with verified documentation.',
    },
  };
}

// =============================================================================
// Inline Operational Actions
// =============================================================================
async function updateInquiryStageAction(payload = {}, { reqUser } = {}) {
  let inquiryId = payload.inquiryId || (payload.sourceType === 'inquiry' ? payload.id : null);
  if (!inquiryId && payload.studentId && mongoose.Types.ObjectId.isValid(payload.studentId)) {
    const stu = await Student.findById(payload.studentId).select('inquiryId').lean();
    if (stu?.inquiryId) inquiryId = String(stu.inquiryId);
  }
  if (!inquiryId || !mongoose.Types.ObjectId.isValid(inquiryId)) {
    const err = new Error('Valid inquiryId is required to update inquiry stage');
    err.statusCode = 400;
    throw err;
  }

  const inquiry = await FrontOfficeInquiry.findById(inquiryId);
  if (!inquiry) {
    const err = new Error('Inquiry not found');
    err.statusCode = 404;
    throw err;
  }

  const validAppStatuses = ['INQUIRY', 'SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'REJECTED', ''];
  if (payload.applicationStatus !== undefined && validAppStatuses.includes(String(payload.applicationStatus))) {
    inquiry.applicationStatus = String(payload.applicationStatus);
    if (['SUBMITTED', 'UNDER_REVIEW', 'APPROVED'].includes(inquiry.applicationStatus) && !inquiry.appliedAt) {
      inquiry.appliedAt = new Date();
    }
    if (inquiry.applicationStatus === 'APPROVED' && inquiry.status === 'NEW') inquiry.status = 'APPROVED';
    if (inquiry.applicationStatus === 'REJECTED') inquiry.status = 'REJECTED';
  }

  if (payload.status && ['NEW', 'UNDER_REVIEW', 'APPROVED', 'REJECTED'].includes(String(payload.status).toUpperCase())) {
    inquiry.status = String(payload.status).toUpperCase();
  }

  if (payload.assignedOfficerName !== undefined) {
    inquiry.assignedOfficerName = String(payload.assignedOfficerName).trim();
  }
  if (payload.assignedOfficerId && mongoose.Types.ObjectId.isValid(payload.assignedOfficerId)) {
    inquiry.assignedOfficerId = payload.assignedOfficerId;
  }

  if (payload.followUpRemarks || payload.nextFollowUpDate) {
    const nextDt = payload.nextFollowUpDate ? new Date(payload.nextFollowUpDate) : new Date();
    inquiry.followUps.push({
      date: nextDt,
      remarks: String(payload.followUpRemarks || 'Updated from report').trim(),
      status: payload.nextFollowUpDate ? 'PENDING' : 'COMPLETED',
    });
    if (payload.nextFollowUpDate && !Number.isNaN(nextDt.getTime())) {
      inquiry.followUpDate = nextDt;
    }
  }

  await inquiry.save();

  ActivityLog.create({
    userId: reqUser?.id || null,
    userName: reqUser?.name || reqUser?.email || 'Administrator',
    userRole: reqUser?.role || 'ADMIN',
    module: 'Front Office',
    subModule: 'inquiry',
    action: 'REPORT_UPDATE_INQUIRY_STAGE',
    description: `Updated inquiry stage for ${inquiry.studentName} (${inquiry.applicationStatus || inquiry.status})`,
  }).catch(() => {});

  return { ok: true, message: `Updated inquiry stage for ${inquiry.studentName}`, inquiry };
}

async function verifyMissingDocAction(payload = {}, { reqUser } = {}) {
  const targetStatus = ['COMPLETE', 'AWAITING_APPLICANT', 'AWAITING_VERIFICATION'].includes(
    String(payload.status || '').toUpperCase()
  )
    ? String(payload.status).toUpperCase()
    : 'COMPLETE';
  const docKey = String(payload.docKey || '').trim();
  const nextAction = payload.nextAction !== undefined ? String(payload.nextAction).trim() : undefined;

  let touched = false;

  if (payload.inquiryId && mongoose.Types.ObjectId.isValid(payload.inquiryId)) {
    const inquiry = await FrontOfficeInquiry.findById(payload.inquiryId);
    if (inquiry) {
      const idx = (inquiry.missingDocuments || []).findIndex(
        (d) =>
          (payload.missingDocId && String(d._id) === String(payload.missingDocId)) ||
          (docKey && d.docKey === docKey)
      );
      if (idx >= 0) {
        inquiry.missingDocuments[idx].status = targetStatus;
        if (nextAction !== undefined) inquiry.missingDocuments[idx].nextAction = nextAction;
        await inquiry.save();
        touched = true;
      }
    }
  }

  let student = null;
  if (payload.studentId && mongoose.Types.ObjectId.isValid(payload.studentId)) {
    student = await Student.findById(payload.studentId);
  } else if (payload.inquiryId && mongoose.Types.ObjectId.isValid(payload.inquiryId)) {
    student = await Student.findOne({ inquiryId: payload.inquiryId });
  }

  if (student && docKey) {
    if (!student.documents) student.documents = new Map();
    if (student.documents instanceof Map) {
      // ponytail: if Student.documents map was empty, seed standard checklist as false first so verifying 1 doc doesn't hide the other 4
      if (student.documents.size === 0) {
        for (const k of STANDARD_DOC_KEYS) student.documents.set(k, false);
      }
      student.documents.set(docKey, targetStatus === 'COMPLETE');
    } else {
      if (Object.keys(student.documents).length === 0) {
        for (const k of STANDARD_DOC_KEYS) student.documents[k] = false;
      }
      student.documents[docKey] = targetStatus === 'COMPLETE';
    }
    await student.save();
    touched = true;
  }

  if (!touched) {
    const err = new Error('Target inquiry or student document record not found');
    err.statusCode = 404;
    throw err;
  }

  ActivityLog.create({
    userId: reqUser?.id || null,
    userName: reqUser?.name || reqUser?.email || 'Administrator',
    userRole: reqUser?.role || 'ADMIN',
    module: 'Students',
    subModule: 'document-reports',
    action: 'REPORT_VERIFY_MISSING_DOC',
    description: `Marked document "${docKey}" as ${targetStatus}`,
  }).catch(() => {});

  return { ok: true, message: `Document "${docKey || 'item'}" marked as ${targetStatus}` };
}

const NAVIGATE_TO_INQUIRY_DEF = {
  name: 'navigate-to-inquiry',
  label: 'View / Edit',
  scope: 'row',
  type: 'navigate',
  path: '/front-office/inquiry',
  fields: [
    { key: 'inquiryId', label: 'Inquiry ID', type: 'hidden' },
  ],
};

const UPDATE_INQUIRY_STAGE_DEF = {
  name: 'admissions-update-inquiry-stage',
  label: 'Update Status',
  scope: 'row',
  fields: [
    {
      key: 'applicationStatus',
      label: 'Status',
      type: 'select',
      defaultValue: 'UNDER_REVIEW',
      options: [
        { value: 'INQUIRY', label: 'Inquiry' },
        { value: 'SUBMITTED', label: 'Submitted' },
        { value: 'UNDER_REVIEW', label: 'Under Review' },
        { value: 'APPROVED', label: 'Approved' },
        { value: 'REJECTED', label: 'Rejected' },
      ],
    },
    { key: 'assignedOfficerName', label: 'Assigned To', type: 'text', placeholder: 'Officer name' },
    { key: 'followUpRemarks', label: 'Note', type: 'text', placeholder: 'Notes from follow-up call' },
    { key: 'nextFollowUpDate', label: 'Next Follow-up', type: 'date' },
  ],
};

const VERIFY_MISSING_DOC_DEF = {
  name: 'admissions-verify-missing-doc',
  label: 'Update Document',
  scope: 'row',
  fields: [
    {
      key: 'status',
      label: 'Document Status',
      type: 'select',
      defaultValue: 'COMPLETE',
      options: [
        { value: 'COMPLETE', label: 'Verified / Complete' },
        { value: 'AWAITING_VERIFICATION', label: 'Needs Check' },
        { value: 'AWAITING_APPLICANT', label: 'Waiting for Student' },
      ],
    },
    { key: 'nextAction', label: 'Remarks', type: 'text', placeholder: 'e.g. Verified original document' },
  ],
};

const CATALOG = [
  {
    key: 'admissions-inquiry-register',
    pageNumber: 2,
    module: 'Admissions',
    categoryKey: 'Admissions',
    rbacModule: 'Front Office',
    rbacSubModule: 'inquiry',
    title: 'Admissions — Inquiry & Lead Register',
    purpose: 'Track every admission inquiry and its follow-up status.',
    filterSchema: [
      { key: 'sessionId', label: 'Academic Session', type: 'session' },
      { key: 'programId', label: 'Program', type: 'program' },
      { key: 'inquiryType', label: 'Inquiry Type', type: 'select', options: INQUIRY_TYPE_OPTIONS },
      { key: 'assignedOfficerId', label: 'Assigned Officer', type: 'staff' },
      {
        key: 'status',
        label: 'Status',
        type: 'select',
        options: [
          { value: 'NEW', label: 'New' },
          { value: 'UNDER_REVIEW', label: 'Under Review' },
          { value: 'Follow-up', label: 'Follow-up' },
          { value: 'APPROVED', label: 'Approved' },
          { value: 'Enrolled', label: 'Enrolled' },
          { value: 'REJECTED', label: 'Rejected' },
        ],
      },
      { key: 'dateFrom', label: 'Date From', type: 'date' },
      { key: 'dateTo', label: 'Date To', type: 'date' },
      { key: 'search', label: 'Search', type: 'text', placeholder: 'Applicant, phone, ID...' },
    ],
    inlineActions: [NAVIGATE_TO_INQUIRY_DEF],
  },
  /*
  {
    key: 'admissions-application-register',
    pageNumber: 3,
    module: 'Admissions',
    categoryKey: 'Admissions',
    rbacModule: 'Front Office',
    rbacSubModule: 'inquiry',
    title: 'Admissions — Application Register',
    purpose: 'Review submitted applications and their admission decision.',
    filterSchema: [
      { key: 'sessionId', label: 'Academic Session', type: 'session' },
      { key: 'programId', label: 'Program', type: 'program' },
      {
        key: 'applicationStatus',
        label: 'Application Status',
        type: 'select',
        options: [
          { value: 'SUBMITTED', label: 'SUBMITTED' },
          { value: 'UNDER_REVIEW', label: 'UNDER_REVIEW' },
          { value: 'APPROVED', label: 'APPROVED' },
          { value: 'REJECTED', label: 'REJECTED' },
          { value: 'PENDING', label: 'PENDING' },
        ],
      },
      { key: 'dateFrom', label: 'Date From', type: 'date' },
      { key: 'dateTo', label: 'Date To', type: 'date' },
      { key: 'search', label: 'Search', type: 'text', placeholder: 'Application ID, applicant...' },
    ],
  },
  */
  {
    key: 'admissions-enrollment-summary',
    pageNumber: 3,
    module: 'Admissions',
    categoryKey: 'Admissions',
    rbacModule: 'Students',
    rbacSubModule: 'reports',
    title: 'Admissions — Enrollment & Admission Summary',
    purpose: 'Confirm the number of students who completed admission.',
    filterSchema: [
      { key: 'sessionId', label: 'Academic Session', type: 'session' },
      { key: 'programId', label: 'Program', type: 'program' },
      { key: 'assignedOfficerId', label: 'Officer / Staff', type: 'staff' },
      { key: 'dateFrom', label: 'Admission From', type: 'date' },
      { key: 'dateTo', label: 'Admission To', type: 'date' },
      {
        key: 'status',
        label: 'Status',
        type: 'select',
        options: [
          { value: 'ACTIVE', label: 'Active' },
          { value: 'CANCELLED', label: 'Cancelled' },
          { value: 'STRUCK_OFF', label: 'Struck Off' },
          { value: 'EXPELLED', label: 'Expelled' },
          { value: 'GRADUATED', label: 'Graduated' },
        ],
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
      { key: 'search', label: 'Search', type: 'text', placeholder: 'Roll number, student name...' },
    ],
  },
  {
    key: 'admissions-source-conversion',
    pageNumber: 4,
    module: 'Admissions',
    categoryKey: 'Admissions',
    rbacModule: 'Students',
    rbacSubModule: 'conversion-report',
    altRbacModule: 'Front Office',
    altRbacSubModule: 'inquiry',
    title: 'Admissions — Source & Conversion Analysis',
    purpose: 'Compare which inquiry channels produce completed admissions.',
    filterSchema: [
      { key: 'sessionId', label: 'Academic Session', type: 'session' },
      { key: 'programId', label: 'Program', type: 'program' },
      { key: 'inquiryType', label: 'Inquiry Type', type: 'select', options: INQUIRY_TYPE_OPTIONS },
      { key: 'assignedOfficerId', label: 'Officer / Staff', type: 'staff' },
      {
        key: 'conversionStatus',
        label: 'Conversion Status',
        type: 'select',
        options: [
          { value: 'CONVERTED', label: 'Converted (Admitted Student)' },
          { value: 'PENDING', label: 'Pending (Inquiry Only)' },
          { value: 'REJECTED', label: 'Rejected' },
        ],
      },
      {
        key: 'prospectusSold',
        label: 'Prospectus Sold',
        type: 'select',
        options: [
          { value: 'true', label: 'Prospectus Sold' },
          { value: 'false', label: 'Prospectus Not Sold' },
        ],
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
      { key: 'dateFrom', label: 'Date From', type: 'date' },
      { key: 'dateTo', label: 'Date To', type: 'date' },
      { key: 'search', label: 'Search', type: 'text', placeholder: 'Applicant, phone, ID...' },
    ],
  },
  {
    key: 'admissions-missing-documents',
    pageNumber: 5,
    module: 'Admissions',
    categoryKey: 'Admissions',
    rbacModule: 'Students',
    rbacSubModule: 'document-reports',
    title: 'Admissions — Missing Documents & Pending Actions',
    purpose: 'Identify applications that cannot proceed because information or documents are missing.',
    filterSchema: [
      { key: 'sessionId', label: 'Academic Session', type: 'session' },
      { key: 'programId', label: 'Program', type: 'program' },
      { key: 'classId', label: 'Class', type: 'class' },
      { key: 'sectionId', label: 'Section', type: 'section' },
      { key: 'assignedOfficerId', label: 'Officer / Staff', type: 'staff' },
      {
        key: 'status',
        label: 'File Status',
        type: 'select',
        options: [
          { value: 'INCOMPLETE', label: 'Incomplete Files' },
          { value: 'COMPLETE', label: 'Complete Files' },
        ],
      },
      {
        key: 'missingItem',
        label: 'Missing Document',
        type: 'select',
        options: [
          { value: 'formB', label: 'Student CNIC / Form-B' },
          { value: 'fatherCnic', label: 'Father / Guardian CNIC' },
          { value: 'dmcMatric', label: '10th DMC' },
          { value: 'dmcIntermediate', label: 'FSC DMC' },
          { value: 'pictures', label: '4 Passport Size Pictures' },
          { value: 'affidavit', label: 'Affidavit' },
          { value: 'migration', label: 'Migration Certificate' },
        ],
      },
      { key: 'search', label: 'Search', type: 'text', placeholder: 'Roll number, student name...' },
    ],
  },
];

const HANDLERS = {
  'admissions-inquiry-register': runInquiryRegister,
  // 'admissions-application-register': runApplicationRegister,
  'admissions-enrollment-summary': runEnrollmentSummary,
  'admissions-source-conversion': runSourceConversion,
  'admissions-missing-documents': runMissingDocuments,
};

const ACTIONS = {
  'admissions-update-inquiry-stage': updateInquiryStageAction,
  'admissions-verify-missing-doc': verifyMissingDocAction,
  'navigate-to-inquiry': async (payload) => ({
    ok: true,
    navigatePath: `/front-office/inquiry?inquiryId=${payload?.inquiryId || ''}`,
  }),
};

module.exports = { CATALOG, HANDLERS, ACTIONS };
