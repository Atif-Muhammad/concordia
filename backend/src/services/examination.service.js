const mongoose = require('mongoose');
const { Exam, ExamMarks, ExamResult, Student, Subject, Class, GradeScheme, Program, Attendance, AcademicSession } = require('../models');
const { ACTIVE_STUDENT_FILTER, isStudentActive, getActiveStudentIds } = require('../utils/studentStatus');
const { applyMultiIdFilter } = require('../utils/filterHelpers');
const { enrolledSet, onlyEnrolled, subjectsForClass, studentLabel, badRequest } = require('./studentSubjects');
const { canEnterMarks, canSeeMarks, canMarkAttendance, forbidden } = require('../utils/teacherScope');
const { buildStudentSearchCondition, escapeRegex } = require('../utils/studentSearch');

// Fields the examination screens read from linked records (the full student record is ~20 KB per row)
const STUDENT_FIELDS = 'fName lName rollNumber fatherOrguardian classId sectionId programId status passedOut classSubjects';
const STUDENT_POPULATE = {
  path: 'studentId',
  select: STUDENT_FIELDS,
  populate: [
    { path: 'classId', select: 'name allowSections programId' },
    { path: 'sectionId', select: 'name classId' },
    { path: 'programId', select: 'name level' },
  ],
};
const EXAM_FIELDS = 'examName classId programId sessionId session startDate endDate type resultLocked passPercentage gradeSchemeId schedule';

// Marks can be written only while the exam is unlocked (Marks Entry & Verification > Lock)
const canQuery = (model, method) => mongoose.connection.readyState === 1 || Object.prototype.hasOwnProperty.call(model, method);
async function assertMarksOpen(examIds) {
  const ids = [...new Set((examIds || []).filter(Boolean).map(String))].filter(id => mongoose.Types.ObjectId.isValid(id));
  if (ids.length === 0 || !canQuery(Exam, 'find')) return;
  const locked = await Exam.find({ _id: { $in: ids }, resultLocked: true }).select('examName').lean();
  if (locked.length > 0) {
    const err = new Error(`Marks for "${locked.map(e => e.examName).join('", "')}" are locked. Ask the examination in-charge to unlock them first.`);
    err.status = 423;
    err.statusCode = 423;
    throw err;
  }
}
/** Marks are only taken for subjects the student takes in the exam's class; anything else is refused (400). */
async function assertEnrolledMarks(records) {
  if (records.length === 0 || !canQuery(Exam, 'find') || !canQuery(Student, 'find')) return;
  const [exams, students] = await Promise.all([
    Exam.find({ _id: { $in: [...new Set(records.map(r => String(r.examId)))] } }).select('classId').lean(),
    Student.find({ _id: { $in: [...new Set(records.map(r => String(r.studentId)))] } }).select('fName lName rollNumber classSubjects').lean(),
  ]);
  const classOf = new Map(exams.map(e => [String(e._id), String(e.classId?._id || e.classId)]));
  const studentOf = new Map(students.map(st => [String(st._id), st]));
  for (const r of records) {
    const st = studentOf.get(String(r.studentId));
    if (!classOf.has(String(r.examId))) throw badRequest('Exam not found.');
    if (!st) throw badRequest('Student not found.');
    if (!enrolledSet(st, classOf.get(String(r.examId))).has(String(r.subjectId))) {
      const sub = await Subject.findById(r.subjectId).select('name').lean();
      throw badRequest(`${studentLabel(st)} does not take ${sub?.name || 'this subject'}. Change the student's subjects first.`);
    }
  }
}

/** A teacher (scope = req.teacherScope; null = no limit) only writes marks for the subjects they teach in that class / section. */
async function assertMarksScope(records, scope) {
  if (!scope || records.length === 0) return;
  const [exams, students] = await Promise.all([
    Exam.find({ _id: { $in: [...new Set(records.map(r => String(r.examId)))] } }).select('classId').lean(),
    Student.find({ _id: { $in: [...new Set(records.map(r => String(r.studentId)))] } }).select('fName lName rollNumber sectionId').lean(),
  ]);
  const classOf = new Map(exams.map(e => [String(e._id), e.classId]));
  const studentOf = new Map(students.map(st => [String(st._id), st]));
  for (const r of records) {
    const st = studentOf.get(String(r.studentId));
    if (!canEnterMarks(scope, classOf.get(String(r.examId)), st?.sectionId, r.subjectId)) {
      const sub = await Subject.findById(r.subjectId).select('name').lean();
      throw forbidden(`You do not teach ${sub?.name || 'this subject'} to ${st ? studentLabel(st) : 'this student'}.`);
    }
  }
}

const userName = (user) => user?.name || user?.email || 'Staff';
const sameMarks = (a, b) => Number(a?.obtainedMarks || 0) === Number(b?.obtainedMarks || 0) && Boolean(a?.isAbsent) === Boolean(b?.isAbsent);

/**
 * Official position order: passed before failed, then higher percentage, then higher marks, then fewer absences,
 * then student id. Used by generateResults and the Position Holders report.
 */
function compareForPosition(a, b) {
  if (a.isPass !== b.isPass) return a.isPass ? -1 : 1;
  if (Math.abs(b.percentage - a.percentage) > 1e-6) return b.percentage - a.percentage;
  if (Math.abs(b.obtainedMarks - a.obtainedMarks) > 1e-6) return b.obtainedMarks - a.obtainedMarks;
  if (a.absenteesCount !== b.absenteesCount) return a.absenteesCount - b.absenteesCount;
  return String(a.studentId).localeCompare(String(b.studentId));
}

// A remark staff typed (kept across result regeneration), as opposed to one the grading rules wrote
const isCustomRemark = (remarks) =>
  typeof remarks === 'string' && remarks.trim() !== '' &&
  !remarks.startsWith('Failed in ') && remarks !== 'Needs Improvement' && remarks !== 'Passed';

class ExaminationService {
  // Exams
  /**
   * Exams, newest first. Filters: sessionId, programId, classId (one or comma-separated ids), date (YYYY-MM-DD: the
   * start date or a paper on that day), search (exam name, type, session, program or class name).
   * With page (1-based) it returns { items, total, page, limit, hasMore } instead of the whole list.
   */
  async getExams(filters = {}) {
    const query = {};
    const and = [];
    applyMultiIdFilter(query, 'programId', filters.programId);
    applyMultiIdFilter(query, 'classId', filters.classId);
    const sessionIds = String(filters.sessionId || '').split(',').filter(id => mongoose.Types.ObjectId.isValid(id));
    if (sessionIds.length) {
      // Older exams may carry only the session name
      const names = (await AcademicSession.find({ _id: { $in: sessionIds } }).select('name').lean()).map(x => x.name);
      and.push({ $or: [{ sessionId: { $in: sessionIds } }, { sessionId: null, session: { $in: names } }] });
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(filters.date || ''))) {
      and.push({ $or: [{ startDate: { $regex: `^${filters.date}` } }, { 'schedule.date': filters.date }] });
    }
    const search = String(filters.search || '').trim();
    if (search) {
      const re = new RegExp(escapeRegex(search), 'i');
      const [programIds, classIds] = await Promise.all([
        Program.find({ name: re }).distinct('_id'),
        Class.find({ name: re }).distinct('_id'),
      ]);
      and.push({ $or: [{ examName: re }, { type: re }, { session: re }, { programId: { $in: programIds } }, { classId: { $in: classIds } }] });
    }
    if (and.length) query.$and = and;

    const page = Math.max(0, parseInt(filters.page, 10) || 0);
    const limit = Math.min(100, Math.max(1, parseInt(filters.limit, 10) || 20));
    let find = Exam.find(query)
      .populate('programId', 'name level')
      .populate('classId', 'name allowSections programId')
      .populate('sessionId', 'name isActive')
      .populate('schedule.subjectId', 'name code')
      .populate('gradeSchemeId')
      .sort({ startDate: -1, _id: -1 });
    if (page) find = find.skip((page - 1) * limit).limit(limit);
    const [exams, total] = await Promise.all([find, page ? Exam.countDocuments(query) : null]);

    const items = exams.map(exam => {
      const obj = exam.toObject();
      return {
        ...obj,
        id: exam._id.toString(),
        program: exam.programId,
        class: exam.classId,
        schedules: exam.schedule,
      };
    });
    return page ? { items, total, page, limit, hasMore: page * limit < total } : items;
  }

  async getExamById(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const exam = await Exam.findById(id)
      .populate('programId')
      .populate('classId')
      .populate('schedule.subjectId');
    if (!exam) return null;
    const obj = exam.toObject();
    return {
      ...obj,
      id: exam._id.toString(),
      program: exam.programId,
      class: exam.classId,
      schedules: exam.schedule,
    };
  }

  async createExam(data) {
    const cleanData = { ...data };
    if (cleanData.programId) cleanData.programId = (cleanData.programId._id || cleanData.programId.id || cleanData.programId).toString();
    if (cleanData.classId) cleanData.classId = (cleanData.classId._id || cleanData.classId.id || cleanData.classId).toString();
    if (!cleanData.sessionId || cleanData.sessionId === 'null' || cleanData.sessionId === 'undefined' || cleanData.sessionId === '') {
      delete cleanData.sessionId;
    } else {
      cleanData.sessionId = (cleanData.sessionId._id || cleanData.sessionId.id || cleanData.sessionId).toString();
    }
    if (Array.isArray(cleanData.schedule)) {
      cleanData.schedule = cleanData.schedule
        .filter((s) => s && (s.subjectId || s.subject) && s.date && s.startTime && s.endTime)
        .map((s) => {
          const tot = Number(s.totalMarks) || 100;
          return {
            subjectId: (s.subjectId?._id || s.subjectId?.id || s.subjectId || s.subject).toString(),
            date: s.date.includes('T') ? s.date.split('T')[0] : s.date,
            startTime: s.startTime,
            endTime: s.endTime,
            totalMarks: tot,
            passingMarks: s.passingMarks !== undefined && s.passingMarks !== null && s.passingMarks !== ''
              ? Number(s.passingMarks)
              : 0,
          };
        });
    } else {
      cleanData.schedule = [];
    }
    return Exam.create(cleanData);
  }

  async updateExam(id, data) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const cleanData = { ...data };
    if (cleanData.programId) cleanData.programId = (cleanData.programId._id || cleanData.programId.id || cleanData.programId).toString();
    if (cleanData.classId) cleanData.classId = (cleanData.classId._id || cleanData.classId.id || cleanData.classId).toString();
    if (!cleanData.sessionId || cleanData.sessionId === 'null' || cleanData.sessionId === 'undefined' || cleanData.sessionId === '') {
      cleanData.sessionId = null;
    } else {
      cleanData.sessionId = (cleanData.sessionId._id || cleanData.sessionId.id || cleanData.sessionId).toString();
    }
    if (Array.isArray(cleanData.schedule)) {
      cleanData.schedule = cleanData.schedule
        .filter((s) => s && (s.subjectId || s.subject) && s.date && s.startTime && s.endTime)
        .map((s) => {
          const tot = Number(s.totalMarks) || 100;
          return {
            subjectId: (s.subjectId?._id || s.subjectId?.id || s.subjectId || s.subject).toString(),
            date: s.date.includes('T') ? s.date.split('T')[0] : s.date,
            startTime: s.startTime,
            endTime: s.endTime,
            totalMarks: tot,
            passingMarks: s.passingMarks !== undefined && s.passingMarks !== null && s.passingMarks !== ''
              ? Number(s.passingMarks)
              : 0,
          };
        });
    }
    return Exam.findByIdAndUpdate(id, cleanData, { returnDocument: 'after' });
  }

  /** What deleting an exam also deletes: its marks and results, and how many students they belong to. */
  async getExamDeleteImpact(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const exam = await Exam.findById(id).select('examName').lean();
    if (!exam) return null;
    const [marks, results, markStudents, resultStudents] = await Promise.all([
      ExamMarks.countDocuments({ examId: id }),
      ExamResult.countDocuments({ examId: id }),
      ExamMarks.distinct('studentId', { examId: id }),
      ExamResult.distinct('studentId', { examId: id }),
    ]);
    const students = new Set([...markStudents, ...resultStudents].map(String)).size;
    return { examName: exam.examName, marks, results, students };
  }

  /**
   * Deletes an exam with its marks and results (left behind, they showed up in student profiles as a nameless
   * "Exam"). The exam goes last, so a failure part way leaves it in the list to delete again.
   */
  async deleteExam(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const impact = await this.getExamDeleteImpact(id);
    if (!impact) return null;
    await ExamMarks.deleteMany({ examId: id });
    await ExamResult.deleteMany({ examId: id });
    await Exam.findByIdAndDelete(id);
    return impact;
  }

  // Marks
  /**
   * Marks with their student, exam and subject. Filters: examId, studentId, subjectId, sectionId, and sessionId /
   * programId / classId (by the exam's class, program and session), search (student name, father, roll number).
   * With page (1-based) the marks come grouped per student and exam, sorted by exam then roll number:
   * { items: [{ examId, student, marks }], total, page, limit, hasMore }.
   * ponytail: the filters run in memory after one query, so a page still reads every matching mark (fine for one
   * session's exams); move them into an aggregation if a filter ever covers many sessions.
   */
  async getMarks(filters = {}, scope = null) {
    const query = {};
    if (filters.examId && mongoose.Types.ObjectId.isValid(filters.examId)) query.examId = filters.examId;
    if (filters.studentId && mongoose.Types.ObjectId.isValid(filters.studentId)) query.studentId = filters.studentId;
    if (filters.sectionId && filters.sectionId !== '*' && mongoose.Types.ObjectId.isValid(filters.sectionId)) {
      query.$or = [
        { sectionId: filters.sectionId },
        { sectionId: null },
        { sectionId: { $exists: false } }
      ];
    }
    if (filters.subjectId && mongoose.Types.ObjectId.isValid(filters.subjectId)) query.subjectId = filters.subjectId;
    // Session, program and class narrow the exams (a mark belongs to its exam's class)
    const examFilter = {};
    if (filters.sessionId && mongoose.Types.ObjectId.isValid(filters.sessionId)) examFilter.sessionId = filters.sessionId;
    applyMultiIdFilter(examFilter, 'programId', filters.programId);
    applyMultiIdFilter(examFilter, 'classId', filters.classId);
    if (Object.keys(examFilter).length) {
      const examIds = (await Exam.find(examFilter).distinct('_id')).map(String);
      query.examId = query.examId
        ? (examIds.includes(String(query.examId)) ? query.examId : { $in: [] })
        : { $in: examIds };
    }
    const searchCond = buildStudentSearchCondition(filters.search || '');
    if (searchCond) {
      const ids = await Student.find(searchCond).distinct('_id');
      query.studentId = query.studentId ? (ids.map(String).includes(String(query.studentId)) ? query.studentId : { $in: [] }) : { $in: ids };
    }

    let list = await ExamMarks.find(query)
      .select('-editHistory')
      .populate(STUDENT_POPULATE)
      .populate('examId', 'examName classId programId sessionId session resultLocked startDate')
      .populate('subjectId', 'name code');

    if (filters.includeInactive !== true && filters.includeInactive !== 'true') {
      list = list.filter(m => !m.studentId || typeof m.studentId !== 'object' || isStudentActive(m.studentId));
    }

    // Only subjects the student takes in the exam's class (a student with no list yet keeps raw rows: marks
    // entry shows them as "Subjects not set")
    list = list.filter(m => {
      const taken = m.studentId?.classSubjects && m.examId?.classId ? subjectsForClass(m.studentId, m.examId.classId) : null;
      return !taken || taken.has(String(m.subjectId?._id || m.subjectId));
    });

    // A teacher sees the marks of the subjects they teach, and all marks of their class-teacher class / section
    if (scope) {
      list = list.filter(m => canSeeMarks(scope, m.examId?.classId, m.studentId?.sectionId, m.subjectId));
    }

    if (filters.sectionId && filters.sectionId !== '*' && mongoose.Types.ObjectId.isValid(filters.sectionId)) {
      const targetSec = filters.sectionId.toString();
      list = list.filter(m => {
        const markSec = (m.sectionId?._id || m.sectionId)?.toString();
        if (markSec) {
          return markSec === targetSec;
        }
        const studentSec = (m.studentId?.sectionId?._id || m.studentId?.sectionId)?.toString();
        return !studentSec || studentSec === targetSec;
      });
    }

    const unpopulatedSubjectIds = [];
    list.forEach(m => {
      if (!m.subjectId?.name) {
        const sid = m.subjectId?._id || m.subjectId;
        if (sid && mongoose.Types.ObjectId.isValid(sid)) {
          unpopulatedSubjectIds.push(sid);
        }
      }
    });

    const subjectMap = new Map();
    if (unpopulatedSubjectIds.length > 0) {
      const foundSubs = await Subject.find({ _id: { $in: unpopulatedSubjectIds } }).select('name code');
      foundSubs.forEach(s => subjectMap.set(s._id.toString(), s.name));
    }

    const rows = list.map(m => {
      const obj = m.toObject();
      const sId = (m.subjectId?._id || m.subjectId)?.toString();
      const resolvedSubjectName =
        m.subjectId?.name ||
        subjectMap.get(sId) ||
        (typeof m.subjectId === 'string' && !mongoose.Types.ObjectId.isValid(m.subjectId) ? m.subjectId : null) ||
        'Subject';

      return {
        ...obj,
        id: m._id.toString(),
        student: m.studentId ? {
          ...m.studentId.toObject(),
          id: m.studentId._id.toString(),
          class: m.studentId.classId,
          section: m.studentId.sectionId,
          program: m.studentId.programId,
        } : null,
        exam: m.examId,
        subject: resolvedSubjectName,
        subjectId: sId || m.subjectId,
      };
    });

    const page = Math.max(0, parseInt(filters.page, 10) || 0);
    if (!page) return rows;
    const limit = Math.min(100, Math.max(1, parseInt(filters.limit, 10) || 10));
    const groups = new Map();
    for (const row of rows) {
      const examId = String(row.examId?._id || row.examId);
      const key = `${examId}_${row.student?.id || row.studentId}`;
      if (!groups.has(key)) groups.set(key, { examId, exam: row.exam, student: row.student, marks: [] });
      // The group carries the student and exam; each mark keeps its own fields and the ids
      const { student, exam, ...mark } = row; // eslint-disable-line no-unused-vars
      groups.get(key).marks.push({ ...mark, studentId: student?.id || row.studentId, examId });
    }
    const sorted = [...groups.values()].sort((a, b) =>
      String(b.exam?.startDate || '').localeCompare(String(a.exam?.startDate || ''))
      || String(a.exam?.examName || '').localeCompare(String(b.exam?.examName || ''))
      || String(a.student?.rollNumber || '').localeCompare(String(b.student?.rollNumber || ''), undefined, { numeric: true }));
    const items = sorted.slice((page - 1) * limit, page * limit);
    return { items, total: sorted.length, page, limit, hasMore: page * limit < sorted.length };
  }

  async createMarks(data, user = null, scope = null, out = null) {
    if (data && typeof data === 'object') {
      const extractCleanId = (val) => {
        if (!val) return null;
        if (val instanceof mongoose.Types.ObjectId) return val.toString();
        if (typeof val === 'object') {
          const raw = val._id || val.id;
          if (raw) {
            if (raw instanceof mongoose.Types.ObjectId) return raw.toString();
            const str = String(raw).trim();
            if (str && str !== '[object Object]' && mongoose.Types.ObjectId.isValid(str)) return str;
          }
        }
        const str = String(val).trim();
        if (!str || str === '[object Object]' || str === 'undefined' || str === 'null') return null;
        return mongoose.Types.ObjectId.isValid(str) ? str : null;
      };
      const cleanStudent = extractCleanId(data.studentId || data.student);
      if (cleanStudent) {
        data.studentId = cleanStudent;
        if (mongoose.connection.readyState === 1 || Object.prototype.hasOwnProperty.call(Student, 'findById')) {
          const targetStudent = await Student.findById(cleanStudent).select('status passedOut').lean();
          if (targetStudent && !isStudentActive(targetStudent)) {
            const err = new Error(`Cannot record marks for inactive student (${targetStudent.status || 'INACTIVE'})`);
            err.status = 400;
            throw err;
          }
        }
      }
      const cleanExam = extractCleanId(data.examId || data.exam);
      if (cleanExam) data.examId = cleanExam;
      const cleanSubject = extractCleanId(data.subjectId);
      if (cleanSubject) data.subjectId = cleanSubject;
      if (data.totalMarks !== undefined) data.totalMarks = Math.max(0, Number(data.totalMarks) || 100);
      if (data.obtainedMarks !== undefined) {
        let obt = data.isAbsent ? 0 : (Number(data.obtainedMarks) || 0);
        if (obt < 0) obt = 0;
        if (data.totalMarks && obt > data.totalMarks) obt = data.totalMarks;
        data.obtainedMarks = obt;
      }
      if (data.classId) {
        data.classId = extractCleanId(data.classId || data.class);
      }
      if (data.sectionId) {
        data.sectionId = extractCleanId(data.sectionId || data.section);
      }
    }
    await assertMarksOpen([data.examId]);
    await assertEnrolledMarks([data]);
    await assertMarksScope([data], scope);
    if (user?.id) data.enteredBy = user.id;
    data.verified = false;
    const created = await ExamMarks.create(data);
    if (data.examId && (mongoose.connection.readyState === 1 || Object.prototype.hasOwnProperty.call(Exam, 'findById') || Object.prototype.hasOwnProperty.call(ExamResult, 'findOneAndUpdate'))) {
      let cId = data.classId;
      if (!cId && typeof Exam.findById === 'function') {
        const ex = await Exam.findById(data.examId).select('classId').catch(() => null);
        cId = ex?.classId;
      }
      const resultsError = await this.refreshResults(data.examId, cId);
      if (resultsError && out) out.resultsError = resultsError;
    }
    return created;
  }

  async bulkCreateMarks(records, studentRemarks = null, user = null, scope = null) {
    const list = Array.isArray(records)
      ? records
      : records?.records || records?.marks || [];
    const remarksMap = studentRemarks || (typeof records === 'object' ? (records?.studentRemarks || records?.remarks) : null);

    if (!list || list.length === 0) {
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
    }

    const extractCleanId = (val) => {
      if (!val) return null;
      if (val instanceof mongoose.Types.ObjectId) return val.toString();
      if (typeof val === 'object') {
        const raw = val._id || val.id;
        if (raw) {
          if (raw instanceof mongoose.Types.ObjectId) return raw.toString();
          const str = String(raw).trim();
          if (str && str !== '[object Object]' && mongoose.Types.ObjectId.isValid(str)) return str;
        }
      }
      const str = String(val).trim();
      if (!str || str === '[object Object]' || str === 'undefined' || str === 'null') return null;
      return mongoose.Types.ObjectId.isValid(str) ? str : null;
    };

    const subjectCache = {};
    for (const r of list) {
      r.examId = extractCleanId(r.examId || r.exam);
      r.studentId = extractCleanId(r.studentId || r.student);
      r.subjectId = extractCleanId(r.subjectId);

      if (!r.subjectId && r.subject) {
        if (!subjectCache[r.subject]) {
          const sDoc = await Subject.findOne({ name: r.subject });
          if (sDoc) subjectCache[r.subject] = sDoc._id.toString();
        }
        if (subjectCache[r.subject]) {
          r.subjectId = subjectCache[r.subject];
        }
      }
      if (r.classId) r.classId = extractCleanId(r.classId || r.class);
      if (r.sectionId) r.sectionId = extractCleanId(r.sectionId || r.section);
      if (r.totalMarks !== undefined) r.totalMarks = Math.max(0, Number(r.totalMarks) || 100);
      if (r.obtainedMarks !== undefined) {
        let obt = r.isAbsent ? 0 : (Number(r.obtainedMarks) || 0);
        if (obt < 0) obt = 0;
        if (r.totalMarks && obt > r.totalMarks) obt = r.totalMarks;
        r.obtainedMarks = obt;
      }
    }

    let validRecords = list.filter(r => r.examId && r.studentId && r.subjectId);
    if (validRecords.length === 0) {
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
    }

    if (mongoose.connection.readyState === 1 || Object.prototype.hasOwnProperty.call(Student, 'find')) {
      const candidateStudentIds = [...new Set(validRecords.map(r => r.studentId))];
      const activeIds = await getActiveStudentIds(Student, { _id: { $in: candidateStudentIds } });
      const activeSet = new Set(activeIds.map(id => String(id)));
      validRecords = validRecords.filter(r => activeSet.has(String(r.studentId)));
      if (validRecords.length === 0) {
        return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
      }
    }

    await assertMarksOpen(validRecords.map(r => r.examId));
    await assertEnrolledMarks(validRecords);
    await assertMarksScope(validRecords, scope);
    // Audit: who entered a mark first; every later change of the marks goes into editHistory and needs
    // verifying again
    const existing = canQuery(ExamMarks, 'find')
      ? await ExamMarks.find({ $or: validRecords.map(r => ({ examId: r.examId, studentId: r.studentId, subjectId: r.subjectId })) })
        .select('examId studentId subjectId obtainedMarks isAbsent').lean().catch(() => [])
      : [];
    const existingByKey = new Map((existing || []).map(m => [`${m.examId}_${m.studentId}_${m.subjectId}`, m]));
    const ops = validRecords.map(r => {
      const old = existingByKey.get(`${r.examId}_${r.studentId}_${r.subjectId}`);
      const update = { $set: { ...r } };
      if (!old) {
        update.$set.verified = false;
        if (user?.id) update.$set.enteredBy = user.id;
      } else if ((r.obtainedMarks !== undefined || r.isAbsent !== undefined) && !sameMarks(old, { ...old, ...r })) {
        Object.assign(update.$set, { verified: false, verifiedBy: null, verifiedAt: null });
        update.$push = { editHistory: { editedByName: userName(user), oldMarks: old.isAbsent ? 0 : Number(old.obtainedMarks || 0), newMarks: r.isAbsent ? 0 : Number(r.obtainedMarks || 0), at: new Date() } };
      }
      return {
        updateOne: {
          filter: { examId: r.examId, studentId: r.studentId, subjectId: r.subjectId },
          update,
          upsert: true
        }
      };
    });
    const writeResult = await ExamMarks.bulkWrite(ops);

    // Results are rebuilt for every affected exam / class; a failure is reported back (the marks stay saved)
    const resultsErrors = [];
    if (mongoose.connection.readyState === 1 || Object.prototype.hasOwnProperty.call(ExamMarks, 'bulkWrite') || this.generateResults !== ExaminationService.prototype.generateResults) {
      try {
        const examClassMap = new Map();
        for (const r of validRecords) {
          if (!r.examId) continue;
          const eId = String(r.examId);
          const cId = r.classId ? String(r.classId) : null;
          if (!examClassMap.has(eId)) examClassMap.set(eId, new Set());
          if (cId) examClassMap.get(eId).add(cId);
        }
        for (const [eId, classSet] of examClassMap.entries()) {
          if (classSet.size === 0) {
            let cId = null;
            if (typeof Exam.findById === 'function') {
              const ex = await Exam.findById(eId).select('classId').catch(() => null);
              cId = ex?.classId;
            }
            const e = await this.refreshResults(eId, cId, remarksMap, scope);
            if (e) resultsErrors.push(e);
          } else {
            for (const cId of classSet) {
              const e = await this.refreshResults(eId, cId, remarksMap, scope);
              if (e) resultsErrors.push(e);
            }
          }
        }
      } catch (err) {
        resultsErrors.push(err?.message || 'Results could not be updated.');
      }
    }

    if (resultsErrors.length === 0) return writeResult;
    const { matchedCount, modifiedCount, upsertedCount, insertedCount } = writeResult || {};
    return { matchedCount, modifiedCount, upsertedCount, insertedCount, resultsError: [...new Set(resultsErrors)].join(' ') };
  }

  /** Rebuilds an exam's results after its marks changed. Returns why it failed, or null when it worked. */
  async refreshResults(examId, classId, remarks = null, scope = null) {
    try {
      await this.generateResults(examId, classId, remarks, scope);
      return null;
    } catch (err) {
      return err?.message || 'Results could not be updated.';
    }
  }

  async updateMarks(id, data, user = null, scope = null, out = null) {
    const found = await ExamMarks.findById(id);
    const old = found?.toObject ? found.toObject() : found;
    if (!old) return null;
    await assertMarksOpen([old.examId]);
    await assertEnrolledMarks([{ ...old, ...data }]);
    await assertMarksScope([{ ...old, ...data }], scope);
    const update = { $set: { ...data } };
    if ((data.obtainedMarks !== undefined || data.isAbsent !== undefined) && !sameMarks(old, { ...old, ...data })) {
      Object.assign(update.$set, { verified: false, verifiedBy: null, verifiedAt: null });
      update.$push = { editHistory: { editedByName: userName(user), oldMarks: old.isAbsent ? 0 : Number(old.obtainedMarks || 0), newMarks: data.isAbsent ? 0 : Number(data.obtainedMarks || 0), at: new Date() } };
    }
    const updated = await ExamMarks.findByIdAndUpdate(id, update, { returnDocument: 'after' });
    if (updated?.examId) {
      let cId = updated.classId;
      if (!cId && typeof Exam.findById === 'function') {
        const ex = await Exam.findById(updated.examId).select('classId').catch(() => null);
        cId = ex?.classId;
      }
      const resultsError = await this.refreshResults(updated.examId, cId);
      if (resultsError && out) out.resultsError = resultsError;
    }
    return updated;
  }

  async deleteMarks(id, user = null, scope = null, out = null) {
    const mark = await ExamMarks.findById(id);
    if (!mark) return null;
    await assertMarksOpen([mark.examId]);
    await assertMarksScope([mark], scope);
    const deleted = await ExamMarks.findByIdAndDelete(id);
    if (mark.examId) {
      let cId = mark.classId;
      if (!cId && typeof Exam.findById === 'function') {
        const ex = await Exam.findById(mark.examId).select('classId').catch(() => null);
        cId = ex?.classId;
      }
      const resultsError = await this.refreshResults(mark.examId, cId);
      if (resultsError && out) out.resultsError = resultsError;
    }
    return deleted;
  }

  async getStudentAbsenteesMap(studentIds, sessionStartDate, examStartDate) {
    const absenteesMap = new Map();
    if (!Array.isArray(studentIds) || studentIds.length === 0) return absenteesMap;

    const cleanIds = studentIds
      .map(id => (id?._id || id?.id || id)?.toString())
      .filter(id => id && mongoose.Types.ObjectId.isValid(id));

    cleanIds.forEach(id => absenteesMap.set(id, 0));
    if (cleanIds.length === 0) return absenteesMap;

    const objectIds = cleanIds.map(id => new mongoose.Types.ObjectId(id));

    const attQuery = {
      role: { $regex: /^student$/i },
      status: { $regex: /^absent$/i },
      studentId: { $in: objectIds },
    };

    const dateFilter = {};
    if (sessionStartDate) dateFilter.$gte = String(sessionStartDate).slice(0, 10);
    if (examStartDate) dateFilter.$lte = String(examStartDate).slice(0, 10);
    if (Object.keys(dateFilter).length > 0) {
      attQuery.date = dateFilter;
    }

    try {
      const isConnected = mongoose.connection.readyState === 1;
      if (typeof Attendance?.aggregate === 'function' && (isConnected || Attendance.aggregate !== mongoose.Model.aggregate)) {
        const rows = await Attendance.aggregate([
          { $match: attQuery },
          { $group: { _id: '$studentId', count: { $sum: 1 } } }
        ]).catch(() => []);
        if (Array.isArray(rows)) {
          rows.forEach(r => {
            const sid = String(r._id);
            if (absenteesMap.has(sid)) absenteesMap.set(sid, Number(r.count || 0));
          });
        }
      } else if (typeof Attendance?.find === 'function' && (isConnected || Attendance.find !== mongoose.Model.find)) {
        const docs = await Attendance.find(attQuery).select('studentId').lean().catch(() => []);
        if (Array.isArray(docs)) {
          docs.forEach(doc => {
            const sid = String(doc.studentId?._id || doc.studentId);
            if (absenteesMap.has(sid)) {
              absenteesMap.set(sid, (absenteesMap.get(sid) || 0) + 1);
            }
          });
        }
      }
    } catch {
      // Non-fatal safety fallback
    }

    return absenteesMap;
  }

  async syncResultsIfStale(examId, classId = null) {
    if (!examId) return false;
    try {
      const cleanExamId = String(examId);
      if (!mongoose.Types.ObjectId.isValid(cleanExamId)) return false;

      // In unit test mock runners without an active MongoDB connection:
      // only proceed if model methods are mocked or connection is ready
      const isConnected = mongoose.connection.readyState === 1;

      // 1. Check if results exist
      let resultsCount = null;
      if (typeof ExamResult.countDocuments === 'function' && (isConnected || ExamResult.countDocuments !== mongoose.Model.countDocuments)) {
        resultsCount = await ExamResult.countDocuments({ examId: cleanExamId }).catch(() => null);
      } else if (typeof ExamResult.count === 'function' && (isConnected || ExamResult.count !== mongoose.Model.count)) {
        resultsCount = await ExamResult.count({ examId: cleanExamId }).catch(() => null);
      }

      if (resultsCount === 0) {
        await this.generateResults(cleanExamId, classId).catch(() => null);
        return true;
      }

      // 2. Check for legacy records lacking fields in DB storage
      if (typeof ExamResult.findOne === 'function' && (isConnected || ExamResult.findOne !== mongoose.Model.findOne)) {
        const legacyQuery = ExamResult.findOne({
          examId: cleanExamId,
          $or: [
            { failedSubjectsCount: { $exists: false } },
            { isPass: { $exists: false } },
          ],
        });
        const legacy = typeof legacyQuery?.select === 'function'
          ? await legacyQuery.select('_id').catch(() => null)
          : await legacyQuery?.catch(() => null);

        if (legacy) {
          await this.generateResults(cleanExamId, classId).catch(() => null);
          return true;
        }

        // 3. Check for stale results (marks or exam updated after results were generated)
        let latestResult = null;
        if (typeof ExamResult.findOne === 'function' && (isConnected || ExamResult.findOne !== mongoose.Model.findOne)) {
          const latestResultQuery = ExamResult.findOne({ examId: cleanExamId });
          if (typeof latestResultQuery?.sort === 'function') {
            latestResultQuery.sort({ updatedAt: -1 });
          }
          latestResult = typeof latestResultQuery?.select === 'function'
            ? await latestResultQuery.select('updatedAt').catch(() => null)
            : await latestResultQuery?.catch(() => null);
        }

        if (latestResult && latestResult.updatedAt) {
          let latestMark = null;
          if (typeof ExamMarks.findOne === 'function' && (isConnected || ExamMarks.findOne !== mongoose.Model.findOne)) {
            const latestMarkQuery = ExamMarks.findOne({ examId: cleanExamId });
            if (typeof latestMarkQuery?.sort === 'function') {
              latestMarkQuery.sort({ updatedAt: -1 });
            }
            latestMark = typeof latestMarkQuery?.select === 'function'
              ? await latestMarkQuery.select('updatedAt').catch(() => null)
              : await latestMarkQuery?.catch(() => null);
          }

          if (latestMark && latestMark.updatedAt && new Date(latestMark.updatedAt) > new Date(latestResult.updatedAt)) {
            await this.generateResults(cleanExamId, classId).catch(() => null);
            return true;
          }

          if (typeof Exam.findById === 'function' && (isConnected || Exam.findById !== mongoose.Model.findById)) {
            const examDocQuery = Exam.findById(cleanExamId);
            const examDoc = typeof examDocQuery?.select === 'function'
              ? await examDocQuery.select('updatedAt').catch(() => null)
              : await examDocQuery?.catch(() => null);

            if (examDoc && examDoc.updatedAt && new Date(examDoc.updatedAt) > new Date(latestResult.updatedAt)) {
              await this.generateResults(cleanExamId, classId).catch(() => null);
              return true;
            }
          }
        }
      }
    } catch {
      // Non-fatal safety guard
    }
    return false;
  }

  // Results
  async getResults(filters = {}) {
    const parseIds = (input) => {
      if (!input || input === '*' || input === 'all' || input === '__all__') return [];
      if (Array.isArray(input)) {
        return input
          .map(s => (s && s._id ? String(s._id) : (s && s.id ? String(s.id) : String(s))))
          .filter(s => mongoose.Types.ObjectId.isValid(s));
      }
      if (typeof input === 'string') {
        return input
          .split(',')
          .map(s => s.trim())
          .filter(s => mongoose.Types.ObjectId.isValid(s));
      }
      if (mongoose.Types.ObjectId.isValid(input)) return [String(input)];
      return [];
    };

    const query = {};

    const examIds = parseIds(filters.examId);
    if (examIds.length === 1) {
      query.examId = examIds[0];
      await this.syncResultsIfStale(examIds[0], filters.classId).catch(() => null);
    } else if (examIds.length > 1) {
      query.examId = { $in: examIds };
      for (const eId of examIds) {
        await this.syncResultsIfStale(eId, filters.classId).catch(() => null);
      }
    }

    const studentIds = parseIds(filters.studentId);
    if (studentIds.length === 1) {
      query.studentId = studentIds[0];
    } else if (studentIds.length > 1) {
      query.studentId = { $in: studentIds };
    }

    if (
      filters.sessionId &&
      filters.sessionId !== '*' &&
      filters.sessionId !== 'all' &&
      filters.sessionId !== '__all__' &&
      mongoose.Types.ObjectId.isValid(filters.sessionId)
    ) {
      const exams = await Exam.find({ sessionId: filters.sessionId }).select('_id');
      const sessionExamIds = exams.map(e => e._id.toString());
      for (const sExamId of sessionExamIds) {
        await this.syncResultsIfStale(sExamId, filters.classId).catch(() => null);
      }
      if (query.examId) {
        if (query.examId.$in) {
          query.examId.$in = query.examId.$in.filter(id => sessionExamIds.includes(String(id)));
        } else {
          if (!sessionExamIds.includes(String(query.examId))) {
            query.examId = { $in: [] };
          }
        }
      } else {
        query.examId = { $in: sessionExamIds };
      }
    }

    const progIds = parseIds(filters.programId);
    const clsIds = parseIds(filters.classId);
    const secIds = parseIds(filters.sectionId);

    if (progIds.length > 0 || clsIds.length > 0 || secIds.length > 0) {
      const studentFilter = filters.includeInactive ? {} : { ...ACTIVE_STUDENT_FILTER };
      if (progIds.length === 1) studentFilter.programId = progIds[0];
      else if (progIds.length > 1) studentFilter.programId = { $in: progIds };

      if (clsIds.length === 1) studentFilter.classId = clsIds[0];
      else if (clsIds.length > 1) studentFilter.classId = { $in: clsIds };

      if (secIds.length === 1) studentFilter.sectionId = secIds[0];
      else if (secIds.length > 1) studentFilter.sectionId = { $in: secIds };

      if (query.studentId) {
        if (query.studentId.$in) {
          studentFilter._id = { $in: query.studentId.$in };
        } else {
          studentFilter._id = query.studentId;
        }
      }

      const matchingStudents = await Student.find(studentFilter).select('_id');
      const matchingStudentIds = matchingStudents.map(s => s._id);
      query.studentId = { $in: matchingStudentIds };
    }

    let results = await ExamResult.find(query)
      .populate(STUDENT_POPULATE)
      .populate({
        path: 'examId',
        select: EXAM_FIELDS,
        populate: [{ path: 'classId', select: 'name allowSections programId' }, { path: 'programId', select: 'name level' }, { path: 'gradeSchemeId' }]
      })
      .sort({ position: 1 });

    if (results.length === 0 && filters.examId && mongoose.Types.ObjectId.isValid(String(filters.examId))) {
      try {
        await this.generateResults(String(filters.examId), filters.classId ? String(filters.classId) : null);
        results = await ExamResult.find(query)
          .populate(STUDENT_POPULATE)
          .populate({
            path: 'examId',
            select: EXAM_FIELDS,
            populate: [{ path: 'classId', select: 'name allowSections programId' }, { path: 'programId', select: 'name level' }, { path: 'gradeSchemeId' }]
          })
          .sort({ position: 1 });
      } catch {
        // Non-fatal if no marks or mock environment
      }
    }

    if (filters.includeInactive !== true && filters.includeInactive !== 'true') {
      results = results.filter(r => !r.studentId || typeof r.studentId !== 'object' || isStudentActive(r.studentId));
    }

    const schemeCache = new Map();
    const formatted = [];

    for (const r of results) {
      const studentDoc = r.studentId;
      const examDoc = r.examId;
      const examKey = examDoc ? String(examDoc._id || examDoc.id || examDoc) : null;

      let scheme = null;
      if (examKey) {
        if (!schemeCache.has(examKey)) {
          const resolved = await this.resolveGradeSchemeForExam(examDoc);
          schemeCache.set(examKey, resolved);
        }
        scheme = schemeCache.get(examKey);
      }

      const academicLevel = examDoc?.programId?.level || studentDoc?.programId?.level || scheme?.level || null;
      const isUg = (academicLevel === 'UNDERGRADUATE') || (scheme?.level === 'UNDERGRADUATE');
      const totalMarks = Number(r.totalMarks || 0);
      const obtainedMarks = Number(r.obtainedMarks || 0);
      const percentage = totalMarks > 0 ? Math.round(((obtainedMarks / totalMarks) * 100) * 100) / 100 : (Number(r.percentage) || 0);

      const schemePassPct = scheme && scheme.passPercentage !== undefined && scheme.passPercentage !== null
        ? Number(scheme.passPercentage)
        : null;

      let grade, gpa, remarks, isPass;
      const failedSubjectsCount = Number(r.failedSubjectsCount || 0);
      const hasCustomRemark = r.remarks && !r.remarks.startsWith('Failed in ') && r.remarks !== 'Needs Improvement' && r.remarks !== 'Passed';

      if (r.isPass === false || failedSubjectsCount > 0) {
        isPass = false;
        grade = 'F';
        gpa = isUg ? 0.0 : null;
        remarks = hasCustomRemark ? r.remarks : (r.remarks || (failedSubjectsCount > 0 ? (failedSubjectsCount === 1 ? 'Failed in 1 subject' : `Failed in ${failedSubjectsCount} subjects`) : 'Failed'));
      } else if (schemePassPct !== null && percentage < schemePassPct) {
        isPass = false;
        grade = 'F';
        gpa = isUg ? 0.0 : null;
        remarks = hasCustomRemark ? r.remarks : 'Needs Improvement';
      } else {
        isPass = true;
        const evaluated = this.evaluateGradeWithScheme(percentage, scheme, academicLevel);
        grade = evaluated.grade !== 'N/A' ? evaluated.grade : (r.grade || 'N/A');
        gpa = evaluated.gpa !== null ? evaluated.gpa : (r.gpa ?? null);
        remarks = hasCustomRemark ? r.remarks : (evaluated.remarks || r.remarks || '');
      }

      const obj = r.toObject ? r.toObject() : r;
      formatted.push({
        ...obj,
        id: (r._id || obj.id || '').toString(),
        totalMarks,
        obtainedMarks,
        percentage,
        grade,
        gpa,
        failedSubjectsCount,
        isPass,
        absenteesCount: Number(r.absenteesCount || 0),
        remarks,
        position: r.position,
        // The student and exam are sent once (as student / exam); studentId / examId carry only the ids
        studentId: studentDoc?._id || r.studentId,
        examId: examDoc?._id || r.examId,
        student: studentDoc ? (() => {
          const { classSubjects, ...st } = studentDoc.toObject ? studentDoc.toObject() : studentDoc; // eslint-disable-line no-unused-vars
          return { ...st, id: (studentDoc._id || studentDoc.id || '').toString(), class: st.classId, section: st.sectionId, program: st.programId };
        })() : null,
        exam: examDoc ? (() => {
          const { schedule, schedules, ...ex } = examDoc.toObject ? examDoc.toObject() : examDoc; // eslint-disable-line no-unused-vars
          const schemeId = ex.gradeSchemeId?._id || ex.gradeSchemeId || null;
          return { ...ex, gradeSchemeId: schemeId, id: (examDoc._id || examDoc.id || '').toString(), class: ex.classId, program: ex.programId };
        })() : null,
      });
    }

    return formatted;
  }

  async createResult(data) {
    return ExamResult.create(data);
  }

  async resolveGradeSchemeForExam(exam) {
    if (!exam) return null;

    if (exam.gradeSchemeId) {
      if (typeof exam.gradeSchemeId === 'object' && Array.isArray(exam.gradeSchemeId.bands) && exam.gradeSchemeId.bands.length > 0) {
        return exam.gradeSchemeId;
      }
      const refId = exam.gradeSchemeId._id || exam.gradeSchemeId;
      if (mongoose.Types.ObjectId.isValid(refId)) {
        const linked = await GradeScheme.findById(refId).lean();
        if (linked && Array.isArray(linked.bands) && linked.bands.length > 0) {
          return linked;
        }
      }
    }

    let academicLevel = null;
    if (exam.programId) {
      const programRef = exam.programId._id || exam.programId;
      if (typeof exam.programId === 'object' && exam.programId.level) {
        academicLevel = exam.programId.level;
      } else if (mongoose.Types.ObjectId.isValid(programRef)) {
        // Populated without its level, or a bare id: read the level
        const prog = await Program.findById(programRef).select('level').lean();
        academicLevel = prog?.level || null;
      }
    }

    if (academicLevel) {
      const defaultScheme = await GradeScheme.findOne({ level: academicLevel, isDefault: true }).lean();
      if (defaultScheme && Array.isArray(defaultScheme.bands) && defaultScheme.bands.length > 0) {
        return defaultScheme;
      }
      const anyLevelScheme = await GradeScheme.findOne({ level: academicLevel }).lean();
      if (anyLevelScheme && Array.isArray(anyLevelScheme.bands) && anyLevelScheme.bands.length > 0) {
        return anyLevelScheme;
      }
    }

    return null;
  }

  evaluateGradeWithScheme(pct, scheme, academicLevel = null) {
    const numPct = Number(pct || 0);
    if (!scheme || !Array.isArray(scheme.bands) || scheme.bands.length === 0) {
      return {
        grade: 'N/A',
        gpa: null,
        remarks: '',
      };
    }

    const isUg = (academicLevel === 'UNDERGRADUATE') || (scheme.level === 'UNDERGRADUATE');
    const sortedBands = [...scheme.bands].sort((a, b) => Number(b.minPct) - Number(a.minPct));
    const matched =
      sortedBands.find(b => numPct >= Number(b.minPct) && numPct <= Number(b.maxPct ?? 100)) ||
      sortedBands.find(b => numPct >= Number(b.minPct)) ||
      sortedBands[sortedBands.length - 1];

    const grade = matched?.grade || 'F';
    const gpa = isUg && matched?.gpa !== null && matched?.gpa !== undefined ? Number(matched.gpa) : null;
    const remarks = matched?.interpretation || (grade === 'F' ? 'Needs Improvement' : 'Passed');

    return { grade, gpa, remarks };
  }

  /**
   * One student's result for one exam, from their marks. The single rule set used by official results
   * (generateResults) and the examination reports, so both always agree.
   *  - A subject is failed when the student was absent or scored below that subject's passing marks
   *    (exam schedule, else the mark's own passingMarks, else 0).
   *  - Any failed subject fails the exam (grade F).
   *  - Otherwise the percentage is graded with the scheme; band F or below the scheme's pass % fails.
   * @param {Array} marks the student's ExamMarks for this exam
   * @param {Object} exam exam with schedule
   * @param {Object|null} scheme grade scheme (resolveGradeSchemeForExam)
   * @param {string|null} academicLevel program level (GPA only for UNDERGRADUATE)
   */
  evaluateStudentMarks(marks, exam, scheme, academicLevel = null) {
    const idOf = (v) => (v?._id ? v._id.toString() : (v ? v.toString() : null));
    const scheduleMap = new Map((exam?.schedule || []).map((item) => [idOf(item.subjectId), item]));
    const isUg = academicLevel === 'UNDERGRADUATE' || scheme?.level === 'UNDERGRADUATE';
    const schemePassPct = scheme?.passPercentage !== undefined && scheme?.passPercentage !== null ? Number(scheme.passPercentage) : null;

    let totalMarks = 0;
    let obtainedMarks = 0;
    let failedSubjectsCount = 0;
    const failedSubjectIds = [];
    if (marks.length > 0) {
      for (const sm of marks) {
        const sid = idOf(sm.subjectId);
        const schedItem = sid ? scheduleMap.get(sid) : null;
        const smTotal = Number(sm.totalMarks || schedItem?.totalMarks || 100);
        const smObt = sm.isAbsent ? 0 : Number(sm.obtainedMarks || 0);
        totalMarks += smTotal;
        obtainedMarks += smObt;
        const passMarks = (schedItem && schedItem.passingMarks !== undefined && schedItem.passingMarks !== null)
          ? Number(schedItem.passingMarks)
          : (sm.passingMarks !== undefined && sm.passingMarks !== null ? Number(sm.passingMarks) : 0);
        if (sm.isAbsent || smObt < passMarks) {
          failedSubjectsCount++;
          failedSubjectIds.push(sid);
        }
      }
    } else if (exam?.schedule && exam.schedule.length > 0) {
      for (const item of exam.schedule) totalMarks += (item.totalMarks || 100);
    } else {
      totalMarks = 100;
    }

    totalMarks = Math.round(totalMarks * 10000) / 10000;
    obtainedMarks = Math.round(obtainedMarks * 10000) / 10000;
    const percentage = totalMarks > 0 ? (obtainedMarks / totalMarks) * 100 : 0;

    if (failedSubjectsCount > 0) {
      return {
        totalMarks, obtainedMarks, percentage, failedSubjectsCount, failedSubjectIds,
        isPass: false,
        grade: 'F',
        gpa: isUg ? 0.0 : null,
        remarks: failedSubjectsCount === 1 ? 'Failed in 1 subject' : `Failed in ${failedSubjectsCount} subjects`,
      };
    }
    const evaluated = this.evaluateGradeWithScheme(percentage, scheme, academicLevel);
    const bandGrade = evaluated.grade || 'F';
    const isPass = !(bandGrade === 'F' || (schemePassPct !== null && percentage < schemePassPct));
    return {
      totalMarks, obtainedMarks, percentage, failedSubjectsCount, failedSubjectIds,
      isPass,
      grade: isPass ? bandGrade : 'F',
      gpa: isPass ? evaluated.gpa : (isUg ? 0.0 : null),
      remarks: evaluated.remarks || (isPass ? 'Passed' : 'Needs Improvement'),
    };
  }

  /**
   * Dates for the absentee tie-break: from the exam session's start (else the active session's) to the exam start.
   */
  async getExamAttendanceWindow(exam) {
    let sessionStartDate = null;
    if (exam.sessionId?.startDate) {
      sessionStartDate = new Date(exam.sessionId.startDate).toISOString().slice(0, 10);
    } else if (exam.sessionId && mongoose.Types.ObjectId.isValid(String(exam.sessionId._id || exam.sessionId))) {
      const sessDoc = await AcademicSession.findById(exam.sessionId._id || exam.sessionId).select('startDate').lean().catch(() => null);
      if (sessDoc?.startDate) {
        sessionStartDate = new Date(sessDoc.startDate).toISOString().slice(0, 10);
      }
    }
    if (!sessionStartDate && typeof AcademicSession?.findOne === 'function') {
      const activeSess = await AcademicSession.findOne({ isActive: true }).select('startDate').lean().catch(() => null);
      if (activeSess?.startDate) {
        sessionStartDate = new Date(activeSess.startDate).toISOString().slice(0, 10);
      }
    }
    const examStartDate = exam.startDate ? String(exam.startDate).slice(0, 10) : null;
    return { sessionStartDate, examStartDate };
  }

  compareForPosition(a, b) {
    return compareForPosition(a, b);
  }

  async generateResults(examId, classId, customRemarks = null, scope = null) {
    if (!examId) throw new Error('examId is required');

    const exam = await Exam.findById(examId)
      .populate('schedule.subjectId')
      .populate('programId')
      .populate('sessionId')
      .populate('gradeSchemeId');
    if (!exam) throw new Error('Exam not found');
    // A teacher (scope = their mappings; null = holds the permission) only for exams of a class they teach in
    const examClassId = String(exam.classId?._id || exam.classId);
    if (scope && !scope.some(m => String(m.classId?._id || m.classId) === examClassId)) {
      throw forbidden('You can only generate results for the classes you teach.');
    }

    const existingRemarksMap = new Map();
    if (mongoose.connection.readyState === 1 || typeof ExamResult.find === 'function') {
      try {
        const queryRes = ExamResult.find({ examId: exam._id });
        const existingResults = typeof queryRes?.select === 'function'
          ? (typeof queryRes.select('studentId remarks')?.lean === 'function'
              ? await queryRes.select('studentId remarks').lean().catch(() => [])
              : await queryRes.select('studentId remarks').catch(() => []))
          : await Promise.resolve(queryRes).catch(() => []);
        if (Array.isArray(existingResults)) {
          existingResults.forEach((er) => {
            const sid = String(er.studentId?._id || er.studentId || '');
            if (sid && isCustomRemark(er.remarks)) {
              existingRemarksMap.set(sid, er.remarks);
            }
          });
        }
      } catch {
        // Safe fallback
      }
    }

    const { sessionStartDate, examStartDate } = await this.getExamAttendanceWindow(exam);

    const targetClassId = classId || exam.classId;

    const studentQuery = { ...ACTIVE_STUDENT_FILTER };
    if (targetClassId) studentQuery.classId = targetClassId;
    if (exam.programId) studentQuery.programId = exam.programId._id || exam.programId;
    const students = await Student.find(studentQuery);

    // Clean up any stale ExamResult rows for students in this class/exam who are no longer active
    const inactiveQuery = {
      $or: [
        { passedOut: true },
        { status: { $not: { $regex: /^active$/i } } },
      ],
    };
    if (targetClassId) inactiveQuery.classId = targetClassId;
    if (exam.programId) inactiveQuery.programId = exam.programId._id || exam.programId;
    const inactiveQueryRes = Student.find(inactiveQuery);
    const inactiveStudents = typeof inactiveQueryRes?.distinct === 'function' ? await inactiveQueryRes.distinct('_id').catch(() => []) : [];
    if (inactiveStudents.length > 0 && typeof ExamResult.deleteMany === 'function' && (mongoose.connection.readyState === 1 || ExamResult.deleteMany !== mongoose.Model.deleteMany)) {
      await ExamResult.deleteMany({ examId: exam._id, studentId: { $in: inactiveStudents } }).catch(() => null);
    }

    const existingStudentIds = new Set(students.map((s) => s._id.toString()));
    const markQueryRes = ExamMarks.find({ examId });
    const markStudentIds = typeof markQueryRes?.distinct === 'function' ? await markQueryRes.distinct('studentId').catch(() => []) : [];
    const missingStudentIds = markStudentIds.filter((id) => id && !existingStudentIds.has(String(id)));
    if (missingStudentIds.length > 0 && typeof Student.find === 'function') {
      const extraActive = await Student.find({
        _id: { $in: missingStudentIds },
        ...ACTIVE_STUDENT_FILTER,
      }).catch(() => []);
      if (Array.isArray(extraActive) && extraActive.length > 0) {
        students.push(...extraActive);
      }
    }

    if (students.length === 0) {
      return [];
    }

    const resolvedScheme = await this.resolveGradeSchemeForExam(exam);
    const academicLevel = exam.programId?.level || resolvedScheme?.level || null;

    const studentIds = students.map((s) => s._id);
    const absenteesMap = await this.getStudentAbsenteesMap(studentIds, sessionStartDate, examStartDate);
    const marksQuery = {
      examId,
      studentId: { $in: studentIds },
    };
    if (targetClassId && typeof ExamMarks.updateMany === 'function' && (mongoose.connection.readyState === 1 || ExamMarks.updateMany !== mongoose.Model.updateMany)) {
      await ExamMarks.updateMany(
        { examId, studentId: { $in: studentIds }, classId: null },
        { $set: { classId: targetClassId } }
      ).catch(() => null);
    }
    const allMarks = await ExamMarks.find(marksQuery).populate('subjectId');

    const marksByStudent = {};
    for (const m of allMarks) {
      const sId = m.studentId.toString();
      if (!marksByStudent[sId]) marksByStudent[sId] = [];
      marksByStudent[sId].push(m);
    }

    const calculatedResults = [];
    for (const student of students) {
      const sId = student._id.toString();
      const studentMarks = onlyEnrolled(marksByStudent[sId] || [], student, exam.classId);
      const { totalMarks, obtainedMarks, percentage, failedSubjectsCount, isPass, grade, gpa, remarks: defaultRemarks } =
        this.evaluateStudentMarks(studentMarks, exam, resolvedScheme, academicLevel);
      let remarks = defaultRemarks;

      let userRemark = null;
      // Custom remarks: only from the class teacher of the student's class / section when a teacher saves them
      if (customRemarks && (!scope || canMarkAttendance(scope, exam.classId, student.sectionId))) {
        if (customRemarks instanceof Map) userRemark = customRemarks.get(sId);
        else if (typeof customRemarks === 'object') userRemark = customRemarks[sId];
      }
      if (userRemark === undefined || userRemark === null) {
        userRemark = existingRemarksMap.get(sId);
      }
      if (typeof userRemark === 'string' && userRemark.trim().length > 0) {
        remarks = userRemark.trim();
      }

      const absenteesCount = absenteesMap.get(sId) || 0;

      calculatedResults.push({
        studentId: student._id,
        examId: exam._id,
        totalMarks,
        obtainedMarks,
        percentage,
        gpa,
        grade,
        failedSubjectsCount,
        isPass,
        absenteesCount,
        remarks,
        hasMarks: studentMarks.length > 0, // not stored: decides who gets a position
      });
    }

    // Only students with marks entered get a position (no marks = all zeros: ranking them would order by attendance)
    calculatedResults.sort(compareForPosition);
    let rank = 0;
    calculatedResults.forEach((r) => {
      r.position = r.hasMarks ? ++rank : null;
    });

    const savedResults = [];
    for (const { hasMarks, ...resData } of calculatedResults) { // eslint-disable-line no-unused-vars
      const saved = await ExamResult.findOneAndUpdate(
        { examId: resData.examId, studentId: resData.studentId },
        { $set: resData },
        { upsert: true, returnDocument: 'after' }
      ).populate({
        path: 'studentId',
        populate: [{ path: 'classId' }, { path: 'sectionId' }, { path: 'programId' }]
      }).populate('examId');

      const obj = (typeof saved?.toObject === 'function') ? saved.toObject() : (saved || {});
      const studentObj = (saved?.studentId && typeof saved.studentId.toObject === 'function')
        ? saved.studentId.toObject()
        : (typeof saved?.studentId === 'object' && saved.studentId !== null ? saved.studentId : {});
      savedResults.push({
        ...obj,
        id: (saved?._id || saved?.id || '').toString(),
        student: saved?.studentId ? {
          ...studentObj,
          id: (saved.studentId._id || saved.studentId.id || saved.studentId || '').toString(),
          class: saved.studentId.classId,
          section: saved.studentId.sectionId,
          program: saved.studentId.programId,
        } : null,
        exam: saved?.examId,
      });
    }

    return savedResults;
  }

  async getStudentResult(studentId, examId) {
    if (!studentId || !examId) throw new Error('studentId and examId are required');

    const student = await Student.findById(studentId)
      .populate('classId')
      .populate('sectionId')
      .populate('programId');
    if (!student) throw new Error('Student not found');

    const exam = await Exam.findById(examId)
      .populate('classId')
      .populate('programId')
      .populate('gradeSchemeId')
      .populate('schedule.subjectId');
    if (!exam) throw new Error('Exam not found');

    const resolvedScheme = await this.resolveGradeSchemeForExam(exam);
    const academicLevel = exam.programId?.level || student.programId?.level || resolvedScheme?.level || null;

    const marks = onlyEnrolled(await ExamMarks.find({ studentId, examId }).populate('subjectId'), student, exam.classId);

    const unpopulatedSubjectIds = [];
    marks.forEach(m => {
      if (!m.subjectId?.name) {
        const sid = m.subjectId?._id || m.subjectId;
        if (sid && mongoose.Types.ObjectId.isValid(sid)) {
          unpopulatedSubjectIds.push(sid);
        }
      }
    });

    const subjectMap = new Map();
    if (unpopulatedSubjectIds.length > 0) {
      const foundSubs = await Subject.find({ _id: { $in: unpopulatedSubjectIds } }).select('name code');
      foundSubs.forEach(s => subjectMap.set(s._id.toString(), s.name));
    }

    if (exam.schedule && Array.isArray(exam.schedule)) {
      exam.schedule.forEach(s => {
        const sId = (s.subjectId?._id || s.subjectId)?.toString();
        const sName = s.subjectId?.name || s.name || s.subjectName;
        if (sId && sName && !sName.startsWith('Subject #')) {
          if (!subjectMap.has(sId)) subjectMap.set(sId, sName);
        }
      });
    }

    const scheduleMap = new Map();
    if (exam.schedule && Array.isArray(exam.schedule)) {
      exam.schedule.forEach(s => {
        const sid = (s.subjectId?._id || s.subjectId)?.toString();
        if (sid) scheduleMap.set(sid, s);
      });
    }

    // Same rules as the stored results (generateResults) and the reports
    const evaluated = this.evaluateStudentMarks(marks, exam, resolvedScheme, academicLevel);
    const failedIds = new Set(evaluated.failedSubjectIds);

    const formattedMarks = marks.map(m => {
      const sId = (m.subjectId?._id || m.subjectId)?.toString();
      const resolvedName =
        m.subjectId?.name ||
        subjectMap.get(sId) ||
        (typeof m.subjectId === 'string' && !mongoose.Types.ObjectId.isValid(m.subjectId) ? m.subjectId : null) ||
        'Subject';

      const schedItem = sId ? scheduleMap.get(sId) : null;
      const total = m.totalMarks || schedItem?.totalMarks || 100;
      const obt = m.isAbsent ? 0 : (m.obtainedMarks || 0);

      const passMarks = (schedItem && schedItem.passingMarks !== undefined && schedItem.passingMarks !== null)
        ? Number(schedItem.passingMarks)
        : (m.passingMarks !== undefined && m.passingMarks !== null ? Number(m.passingMarks) : 0);

      const isPassed = !failedIds.has(sId);

      return {
        id: m._id.toString(),
        _id: m._id,
        subjectId: sId || m.subjectId,
        subject: resolvedName,
        totalMarks: total,
        obtainedMarks: obt,
        passingMarks: passMarks,
        isPassed,
        status: isPassed ? 'P' : 'F',
        isAbsent: !!m.isAbsent,
      };
    });

    let result = await ExamResult.findOne({ studentId, examId });
    if (!result || formattedMarks.length > 0) {
      const { totalMarks, obtainedMarks, percentage, gpa, grade, failedSubjectsCount, isPass } = evaluated;
      const remarks = isCustomRemark(result?.remarks) ? result.remarks : evaluated.remarks;

      if (!result) {
        result = {
          studentId: student._id,
          examId: exam._id,
          totalMarks,
          obtainedMarks,
          percentage,
          gpa,
          grade,
          failedSubjectsCount,
          isPass,
          position: 1,
          remarks,
        };
      } else {
        const obj = result.toObject ? result.toObject() : result;
        result = {
          ...obj,
          totalMarks,
          obtainedMarks,
          percentage,
          gpa,
          grade,
          failedSubjectsCount,
          isPass,
          remarks,
        };
      }
    }

    return {
      student: {
        ...(student.toObject ? student.toObject() : student),
        id: (student._id || '').toString(),
        class: student.classId,
        section: student.sectionId,
        program: student.programId
      },
      exam: {
        ...(exam.toObject ? exam.toObject() : exam),
        id: (exam._id || '').toString(),
        class: exam.classId,
        program: exam.programId
      },
      marks: formattedMarks,
      result: {
        ...((result.toObject && result.toObject()) || result),
        id: (result._id || '').toString(),
      },
      position: result.position || 1
    };
  }

  async getPositions(filters = {}) {
    const query = {};
    if (filters.examId) {
      query.examId = filters.examId;
      await this.syncResultsIfStale(filters.examId, filters.classId).catch(() => null);
    }
    if (filters.studentId) query.studentId = filters.studentId;

    let results = await ExamResult.find(query)
      .populate(STUDENT_POPULATE)
      .populate({
        path: 'examId',
        select: EXAM_FIELDS,
        populate: [{ path: 'classId', select: 'name allowSections programId' }, { path: 'programId', select: 'name level' }, { path: 'gradeSchemeId' }]
      })
      .sort({ position: 1 });

    if (results.length === 0 && filters.examId && mongoose.Types.ObjectId.isValid(String(filters.examId))) {
      try {
        await this.generateResults(String(filters.examId), filters.classId ? String(filters.classId) : null);
        results = await ExamResult.find(query)
          .populate(STUDENT_POPULATE)
          .populate({
            path: 'examId',
            select: EXAM_FIELDS,
            populate: [{ path: 'classId', select: 'name allowSections programId' }, { path: 'programId', select: 'name level' }, { path: 'gradeSchemeId' }]
          })
          .sort({ position: 1 });
      } catch {
        // Non-fatal if no marks or mock environment
      }
    }

    if (filters.includeInactive !== true && filters.includeInactive !== 'true') {
      results = results.filter(r => !r.studentId || typeof r.studentId !== 'object' || isStudentActive(r.studentId));
    }

    // Only students with marks entered are ranked (a result with no marks is all zeros of the scheduled total; ranking it would order
    // students by attendance alone). With no marks entered for the exam there are no positions at all.
    if (mongoose.connection.readyState === 1) { // mock-only unit tests have no database
      const examIdsOf = [...new Set(results.map(r => String(r.examId?._id || r.examId)))];
      const marked = new Set((await ExamMarks.find({ examId: { $in: examIdsOf } }).select('examId studentId').lean())
        .map(m => `${m.examId}_${m.studentId}`));
      results = results.filter(r => marked.has(`${r.examId?._id || r.examId}_${r.studentId?._id || r.studentId}`));
    }

    if (filters.classId) {
      results = results.filter(r => {
        const studentClsId = r.studentId?.classId?._id?.toString() || r.studentId?.classId?.toString();
        const examClsId = r.examId?.classId?._id?.toString() || r.examId?.classId?.toString();
        return studentClsId === filters.classId.toString() || examClsId === filters.classId.toString();
      });
    }

    if (filters.sectionId && filters.sectionId !== '*' && filters.sectionId !== 'all') {
      results = results.filter(r => {
        const studentSecId = r.studentId?.sectionId?._id?.toString() || r.studentId?.sectionId?.toString();
        return studentSecId === filters.sectionId.toString();
      });
    }

    const firstExamDoc = results[0]?.examId;
    let missingAbsenteesMap = null;
    if (results.some(r => r.absenteesCount === undefined || r.absenteesCount === null) && firstExamDoc) {
      let sessionStartDate = null;
      if (firstExamDoc.sessionId?.startDate) {
        sessionStartDate = new Date(firstExamDoc.sessionId.startDate).toISOString().slice(0, 10);
      }
      const examStartDate = firstExamDoc.startDate ? String(firstExamDoc.startDate).slice(0, 10) : null;
      missingAbsenteesMap = await this.getStudentAbsenteesMap(
        results.map(r => r.studentId?._id || r.studentId),
        sessionStartDate,
        examStartDate
      );
    }

    const schemeCache = new Map();
    const evaluated = [];

    for (const r of results) {
      const studentDoc = r.studentId;
      const examDoc = r.examId;
      const examKey = examDoc ? String(examDoc._id || examDoc.id || examDoc) : null;

      let scheme = null;
      if (examKey) {
        if (!schemeCache.has(examKey)) {
          const resolved = await this.resolveGradeSchemeForExam(examDoc);
          schemeCache.set(examKey, resolved);
        }
        scheme = schemeCache.get(examKey);
      }

      const academicLevel = examDoc?.programId?.level || studentDoc?.programId?.level || scheme?.level || null;
      const isUg = (academicLevel === 'UNDERGRADUATE') || (scheme?.level === 'UNDERGRADUATE');
      const totalMarks = Number(r.totalMarks || 0);
      const obtainedMarks = Number(r.obtainedMarks || 0);
      const percentage = totalMarks > 0 ? Math.round(((obtainedMarks / totalMarks) * 100) * 100) / 100 : (Number(r.percentage) || 0);

      const schemePassPct = scheme && scheme.passPercentage !== undefined && scheme.passPercentage !== null
        ? Number(scheme.passPercentage)
        : null;

      let grade, gpa, remarks, isPass;
      const failedSubjectsCount = Number(r.failedSubjectsCount || 0);
      const hasCustomRemark = r.remarks && !r.remarks.startsWith('Failed in ') && r.remarks !== 'Needs Improvement' && r.remarks !== 'Passed';

      if (r.isPass === false || failedSubjectsCount > 0) {
        isPass = false;
        grade = 'F';
        gpa = isUg ? 0.0 : null;
        remarks = hasCustomRemark ? r.remarks : (r.remarks || (failedSubjectsCount > 0 ? (failedSubjectsCount === 1 ? 'Failed in 1 subject' : `Failed in ${failedSubjectsCount} subjects`) : 'Failed'));
      } else if (schemePassPct !== null && percentage < schemePassPct) {
        isPass = false;
        grade = 'F';
        gpa = isUg ? 0.0 : null;
        remarks = hasCustomRemark ? r.remarks : 'Needs Improvement';
      } else {
        isPass = true;
        const evaluated = this.evaluateGradeWithScheme(percentage, scheme, academicLevel);
        grade = evaluated.grade !== 'N/A' ? evaluated.grade : (r.grade || 'N/A');
        gpa = evaluated.gpa !== null ? evaluated.gpa : (r.gpa ?? null);
        remarks = hasCustomRemark ? r.remarks : (evaluated.remarks || r.remarks || '');
      }

      const absenteesCount = r.absenteesCount !== undefined && r.absenteesCount !== null
        ? Number(r.absenteesCount)
        : (missingAbsenteesMap?.get(String(studentDoc?._id || studentDoc)) || 0);

      evaluated.push({
        r,
        student: studentDoc,
        exam: examDoc,
        totalMarks,
        obtainedMarks,
        percentage,
        grade,
        gpa,
        failedSubjectsCount,
        isPass,
        absenteesCount,
        remarks,
      });
    }

    evaluated.sort((a, b) => {
      if (a.isPass !== b.isPass) return a.isPass ? -1 : 1;
      if (Math.abs((b.percentage || 0) - (a.percentage || 0)) > 1e-6) {
        return (b.percentage || 0) - (a.percentage || 0);
      }
      if (Math.abs((b.obtainedMarks || 0) - (a.obtainedMarks || 0)) > 1e-6) {
        return (b.obtainedMarks || 0) - (a.obtainedMarks || 0);
      }
      if (a.absenteesCount !== b.absenteesCount) {
        return a.absenteesCount - b.absenteesCount;
      }
      const rollA = String(a.student?.rollNumber || '');
      const rollB = String(b.student?.rollNumber || '');
      if (rollA && rollB && rollA !== rollB) {
        return rollA.localeCompare(rollB, undefined, { numeric: true, sensitivity: 'base' });
      }
      return String(a.student?._id || a.student?.id || '').localeCompare(String(b.student?._id || b.student?.id || ''));
    });

    return evaluated.map((item, idx) => {
      const student = item.student;
      const exam = item.exam;
      const cls = (student && student.classId) || (exam && exam.classId) || {};
      const sec = (student && student.sectionId) || {};
      const obj = item.r.toObject ? item.r.toObject() : item.r;
      return {
        id: (item.r._id || obj.id || '').toString(),
        _id: item.r._id || obj._id,
        position: idx + 1,
        totalMarks: item.totalMarks,
        obtainedMarks: item.obtainedMarks,
        percentage: item.percentage,
        gpa: item.gpa,
        grade: item.grade,
        failedSubjectsCount: item.failedSubjectsCount,
        isPass: item.isPass,
        absenteesCount: item.absenteesCount,
        remarks: item.remarks,
        student: student ? {
          ...(student.toObject ? student.toObject() : student),
          id: (student._id || student.id || '').toString(),
          class: cls,
          section: sec,
        } : null,
        exam: exam ? {
          ...(exam.toObject ? exam.toObject() : exam),
          id: (exam._id || exam.id || '').toString(),
          class: cls,
        } : null,
        class: cls,
        section: sec,
      };
    });
  }

  async updateResult(id, data) {
    const cleanData = { ...data };
    if (cleanData.failedSubjectsCount !== undefined && Number(cleanData.failedSubjectsCount) > 0) {
      cleanData.isPass = false;
      cleanData.grade = 'F';
      if (cleanData.gpa !== undefined && cleanData.gpa !== null) {
        cleanData.gpa = 0.0;
      }
    } else if (cleanData.isPass === false) {
      cleanData.grade = 'F';
      if (cleanData.gpa !== undefined && cleanData.gpa !== null) {
        cleanData.gpa = 0.0;
      }
    }
    return ExamResult.findByIdAndUpdate(id, cleanData, { returnDocument: 'after' });
  }

  async deleteResult(id) {
    return ExamResult.findByIdAndDelete(id);
  }

  // Grade Schemes
  async getGradeSchemes(filters = {}) {
    const query = {};
    if (filters.level) query.level = filters.level;
    return GradeScheme.find(query).sort({ isDefault: -1, createdAt: -1 });
  }

  async getGradeSchemeById(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    return GradeScheme.findById(id);
  }

  async createGradeScheme(data) {
    const cleanData = { ...data };
    if (!cleanData.level) {
      const err = new Error('Academic level is required');
      err.statusCode = 400;
      throw err;
    }

    const existingScheme = await GradeScheme.findOne({ level: cleanData.level });
    if (existingScheme) {
      const err = new Error(
        `A grading scheme already exists for the "${cleanData.level}" academic level. Only one grading scheme is allowed per academic level.`
      );
      err.statusCode = 400;
      throw err;
    }

    cleanData.isDefault = true;
    return GradeScheme.create(cleanData);
  }

  async updateGradeScheme(id, data) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      const err = new Error('Invalid grade scheme ID');
      err.statusCode = 400;
      throw err;
    }
    const existing = await GradeScheme.findById(id);
    if (!existing) {
      const err = new Error('Grading scheme not found');
      err.statusCode = 404;
      throw err;
    }

    const cleanData = { ...data };
    if (cleanData.level && cleanData.level !== existing.level) {
      const existingOther = await GradeScheme.findOne({ level: cleanData.level, _id: { $ne: id } });
      if (existingOther) {
        const err = new Error(
          `A grading scheme already exists for the "${cleanData.level}" academic level. Only one grading scheme is allowed per academic level.`
        );
        err.statusCode = 400;
        throw err;
      }
    }

    cleanData.isDefault = true;
    return GradeScheme.findByIdAndUpdate(id, cleanData, { returnDocument: 'after' });
  }

  async deleteGradeScheme(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      const err = new Error('Invalid grade scheme ID');
      err.statusCode = 400;
      throw err;
    }

    const scheme = await GradeScheme.findById(id);
    if (!scheme) {
      const err = new Error('Grading scheme not found');
      err.statusCode = 404;
      throw err;
    }

    // Check for associated examinations to overcome orphan records
    const directCount = await Exam.countDocuments({ gradeSchemeId: scheme._id }).catch(() => 0);

    let matchingProgramIds = [];
    if (typeof Program?.find === 'function') {
      try {
        matchingProgramIds = await Program.find({ level: scheme.level }).distinct('_id').catch(() => []);
      } catch {
        matchingProgramIds = [];
      }
    }

    const levelOrphanCount = matchingProgramIds.length > 0
      ? await Exam.countDocuments({
          $and: [
            { $or: [{ gradeSchemeId: null }, { gradeSchemeId: { $exists: false } }] },
            { programId: { $in: matchingProgramIds } }
          ]
        }).catch(() => 0)
      : 0;

    const totalAssociated = directCount + levelOrphanCount;
    if (totalAssociated > 0) {
      const err = new Error(
        `Cannot delete grading scheme "${scheme.name}" because it is associated with ${totalAssociated} examination(s). Delete or reassign those examinations first to prevent orphan records.`
      );
      err.statusCode = 400;
      throw err;
    }

    return GradeScheme.findByIdAndDelete(id);
  }
}

module.exports = new ExaminationService();
