const {
  AcademicSession,
  Program,
  Class,
  Section,
  Subject,
  SubjectClassMapping,
  TeacherMapping,
  Timetable,
  Staff,
  Exam,
} = require('../models');
const { toObjectIds, applyMultiIdFilter } = require('../utils/filterHelpers');
const { getClassSubjects } = require('./studentSubjects');
const mongoose = require('mongoose');

class AcademicsService {
  // Sessions
  async getSessions() {
    return AcademicSession.find().sort({ startDate: -1 });
  }

  /**
   * A session's dates must be valid (start on or before end) and must not overlap another session's dates:
   * fee, finance and hostel figures pick records by session dates, so overlapping sessions would count the
   * same record in both. Days are compared by calendar date (an end of 30 Jun and a start of 1 Jul are fine).
   */
  async assertSessionDates({ startDate, endDate }, excludeId = null) {
    const fail = (message) => {
      const err = new Error(message);
      err.status = 400;
      throw err;
    };
    if (!startDate && !endDate) return;
    if (!startDate || !endDate) fail('A session needs both a start date and an end date.');
    const start = new Date(startDate);
    const end = new Date(endDate);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) fail('Session start or end date is not a valid date.');
    const day = (d) => d.toISOString().slice(0, 10);
    if (day(start) > day(end)) fail('Session start date must be on or before its end date.');

    const others = await AcademicSession.find({
      ...(excludeId ? { _id: { $ne: excludeId } } : {}),
      startDate: { $ne: null },
      endDate: { $ne: null },
    }).select('name startDate endDate').lean();
    const clash = others.find(o => day(new Date(o.startDate)) <= day(end) && day(new Date(o.endDate)) >= day(start));
    if (clash) {
      fail(`These dates overlap session "${clash.name}" (${day(new Date(clash.startDate))} to ${day(new Date(clash.endDate))}). Sessions cannot share any day.`);
    }
  }

  async createSession(data) {
    await this.assertSessionDates(data);
    if (data.isActive) {
      await AcademicSession.updateMany({}, { isActive: false });
    }
    return AcademicSession.create(data);
  }

  async updateSession(id, data) {
    // Check the dates the session will have after this update (a partial update keeps its other date)
    if ('startDate' in data || 'endDate' in data) {
      const current = await AcademicSession.findById(id).select('startDate endDate').lean();
      if (current) {
        await this.assertSessionDates({
          startDate: 'startDate' in data ? data.startDate : current.startDate,
          endDate: 'endDate' in data ? data.endDate : current.endDate,
        }, id);
      }
    }
    if (data.isActive) {
      await AcademicSession.updateMany({ _id: { $ne: id } }, { isActive: false });
    }
    return AcademicSession.findByIdAndUpdate(id, data, { returnDocument: 'after' });
  }

  async deleteSession(id) {
    return AcademicSession.findByIdAndDelete(id);
  }

  // Programs
  async getPrograms(filters = {}) {
    const query = {};
    applyMultiIdFilter(query, 'departmentId', filters.departmentId);
    return Program.find(query)
      .populate({
        path: 'departmentId',
        populate: { path: 'hod', select: 'name designation phone email' },
      })
      .sort({ name: 1 });
  }

  async getProgramNames() {
    return Program.find().select('name code rollPrefix departmentId level').sort({ name: 1 });
  }

  async createProgram(data) {
    return Program.create(data);
  }

  async updateProgram(id, data) {
    return Program.findByIdAndUpdate(id, data, { returnDocument: 'after' });
  }

  async deleteProgram(id) {
    return Program.findByIdAndDelete(id);
  }

  // Classes
  async getClasses(filters = {}) {
    const query = {};
    const progIds = applyMultiIdFilter(query, 'programId', filters.programId);
    if (progIds.length === 0 && filters.departmentId) {
      const deptIds = toObjectIds(filters.departmentId);
      if (deptIds.length > 0) {
        const progs = await Program.find({ departmentId: { $in: deptIds } }).select('_id').lean();
        if (progs.length === 0) return [];
        query.programId = { $in: progs.map((p) => p._id) };
      }
    }
    return Class.find(query).populate('programId').populate('feeStructures').sort({ name: 1 });
  }

  async getClassNames() {
    return Class.find().select('name rollPrefix programId allowSections').sort({ name: 1 });
  }

  async createClass(data) {
    return Class.create(data);
  }

  async updateClass(id, data) {
    return Class.findByIdAndUpdate(id, data, { returnDocument: 'after' });
  }

  async deleteClass(id) {
    return Class.findByIdAndDelete(id);
  }

  // Sections
  async getSections(filters = {}) {
    const query = {};
    const clsIds = applyMultiIdFilter(query, 'classId', filters.classId);
    if (clsIds.length === 0 && filters.programId) {
      const progIds = toObjectIds(filters.programId);
      if (progIds.length > 0) {
        const classes = await Class.find({ programId: { $in: progIds } }).select('_id').lean();
        if (classes.length === 0) return [];
        query.classId = { $in: classes.map((c) => c._id) };
      }
    }
    return Section.find(query).populate('classId').sort({ name: 1 });
  }

  async getSectionNames() {
    return Section.find().select('name classId capacity').sort({ name: 1 });
  }

  async createSection(data) {
    return Section.create(data);
  }

  async updateSection(id, data) {
    return Section.findByIdAndUpdate(id, data, { returnDocument: 'after' });
  }

  async deleteSection(id) {
    return Section.findByIdAndDelete(id);
  }

  // Subjects
  async getSubjects(filters = {}) {
    const classIds = toObjectIds(filters.classId);
    const programIds = toObjectIds(filters.programId);
    const sessionIds = toObjectIds(filters.sessionId);

    if (classIds.length > 0 || programIds.length > 0) {
      let targetClassIds = classIds;
      if (targetClassIds.length === 0 && programIds.length > 0) {
        const classes = await Class.find({ programId: { $in: programIds } }).select('_id').lean();
        targetClassIds = classes.map((c) => c._id);
      }
      if (targetClassIds.length === 0) return [];

      const scmFilter = { classId: { $in: targetClassIds } };
      if (sessionIds.length > 0) {
        scmFilter.$or = [
          { sessionId: { $in: sessionIds } },
          { sessionId: null },
          { sessionId: { $exists: false } },
        ];
      }

      const [scms, exams] = await Promise.all([
        SubjectClassMapping.find(scmFilter).select('subjectIds subjects.subjectId').lean(),
        Exam
          ? Exam.find({ classId: { $in: targetClassIds } }).select('schedule.subjectId').lean()
          : Promise.resolve([]),
      ]);

      const subIdSet = new Set();
      scms.forEach((scm) => {
        (scm.subjectIds || []).forEach((id) => id && subIdSet.add(String(id)));
        (scm.subjects || []).forEach((s) => s?.subjectId && subIdSet.add(String(s.subjectId)));
      });
      exams.forEach((ex) => {
        (ex.schedule || []).forEach((item) => item?.subjectId && subIdSet.add(String(item.subjectId)));
      });

      if (subIdSet.size === 0) return [];
      return Subject.find({ _id: { $in: [...subIdSet] } }).sort({ name: 1 });
    }

    return Subject.find().sort({ name: 1 });
  }

  async createSubject(data) {
    return Subject.create(data);
  }

  async updateSubject(id, data) {
    return Subject.findByIdAndUpdate(id, data, { returnDocument: 'after' });
  }

  async deleteSubject(id) {
    return Subject.findByIdAndDelete(id);
  }

  // SCM
  async getSCMs(sessionId) {
    const filter = {};
    if (sessionId && sessionId !== 'all' && sessionId !== 'undefined' && sessionId !== 'null') {
      filter.sessionId = sessionId;
    }
    return SubjectClassMapping.find(filter)
      .populate({ path: 'classId', populate: { path: 'programId' } })
      .populate('subjectIds')
      .populate('subjects.subjectId')
      .populate('sessionId');
  }

  async createSCM(data) {
    if (data.subjects && Array.isArray(data.subjects)) {
      data.subjects = data.subjects.map((s) => {
        const sId = typeof s === 'object' && s ? (s.subjectId || s._id || s.id) : s;
        const cr = s.creditHours != null && s.creditHours !== '' && Number(s.creditHours) > 0
          ? Number(s.creditHours)
          : null;
        return { subjectId: sId, creditHours: cr, isOptional: s?.isOptional === true || s?.isOptional === 'true' };
      });
      data.subjectIds = data.subjects.map((s) => s.subjectId);
    } else if (data.subjectIds && Array.isArray(data.subjectIds)) {
      data.subjects = data.subjectIds.map((s) => ({
        subjectId: typeof s === 'object' && s ? (s._id || s.id) : s,
        creditHours: null,
      }));
    } else if (data.subjectId) {
      data.subjectIds = [data.subjectId];
      data.subjects = [{ subjectId: data.subjectId, creditHours: null }];
    }

    if (!data.sessionId || data.sessionId === 'none' || data.sessionId === 'all' || data.sessionId === 'null') {
      delete data.sessionId;
    }
    const existingFilter = { classId: data.classId };
    if (data.sessionId) {
      existingFilter.sessionId = data.sessionId;
    } else {
      existingFilter.$or = [{ sessionId: { $exists: false } }, { sessionId: null }];
    }
    const existing = await SubjectClassMapping.findOne(existingFilter);
    let savedDoc;
    if (existing) {
      existing.subjectIds = data.subjectIds || [];
      existing.subjects = data.subjects || [];
      savedDoc = await existing.save();
    } else {
      savedDoc = await SubjectClassMapping.create(data);
    }
    return SubjectClassMapping.findById(savedDoc._id)
      .populate({ path: 'classId', populate: { path: 'programId' } })
      .populate('subjectIds')
      .populate('subjects.subjectId')
      .populate('sessionId');
  }

  async updateSCM(id, data) {
    if (data.subjects && Array.isArray(data.subjects)) {
      data.subjects = data.subjects.map((s) => {
        const sId = typeof s === 'object' && s ? (s.subjectId || s._id || s.id) : s;
        const cr = s.creditHours != null && s.creditHours !== '' && Number(s.creditHours) > 0
          ? Number(s.creditHours)
          : null;
        return { subjectId: sId, creditHours: cr, isOptional: s?.isOptional === true || s?.isOptional === 'true' };
      });
      data.subjectIds = data.subjects.map((s) => s.subjectId);
    } else if (data.subjectIds && Array.isArray(data.subjectIds)) {
      data.subjects = data.subjectIds.map((s) => ({
        subjectId: typeof s === 'object' && s ? (s._id || s.id) : s,
        creditHours: null,
      }));
    } else if (data.subjectId) {
      data.subjectIds = [data.subjectId];
      data.subjects = [{ subjectId: data.subjectId, creditHours: null }];
    }

    if (!data.sessionId || data.sessionId === 'none' || data.sessionId === 'all' || data.sessionId === 'null') {
      data.sessionId = null;
    }
    return SubjectClassMapping.findByIdAndUpdate(id, data, { returnDocument: 'after' })
      .populate({ path: 'classId', populate: { path: 'programId' } })
      .populate('subjectIds')
      .populate('subjects.subjectId')
      .populate('sessionId');
  }

  async deleteSCM(id) {
    return SubjectClassMapping.findByIdAndDelete(id);
  }

  // Get subjects for class along with teacher assignments
  async getSubjectsForClassWithAssignments(classId, sessionId, sectionId) {
    if (!classId) return [];

    const subjectsList = (await getClassSubjects(classId, sessionId))
      .map((s) => ({ id: s.subjectId, name: s.name, code: s.code, creditHours: s.creditHours, isOptional: s.isOptional }));
    if (subjectsList.length === 0) return [];

    // Find teacher assignments for this class/section/session
    const conditions = [{ classId, mappingType: 'SUBJECT' }];
    if (sessionId && sessionId !== 'all' && sessionId !== 'none') {
      conditions.push({ $or: [{ sessionId }, { sessionId: null }, { sessionId: { $exists: false } }] });
    }
    if (sectionId && sectionId !== 'all' && sectionId !== 'none') {
      conditions.push({ $or: [{ sectionId }, { sectionId: null }, { sectionId: { $exists: false } }] });
    }

    const teacherMappings = await TeacherMapping.find({ $and: conditions }).populate('teacherId');

    return subjectsList.map((item) => {
      const subjectSpecificTeachers = teacherMappings
        .filter((tm) => {
          const tmSubId = (tm.subjectId?._id || tm.subjectId?.id || tm.subjectId)?.toString();
          return tmSubId === item.id;
        })
        .map((tm) => {
          const staff = tm.teacherId;
          const staffId = (staff?._id || staff?.id || staff)?.toString();
          return {
            teacherId: staffId,
            teacher: staff
              ? {
                  id: staffId,
                  name: staff.name || 'Unknown',
                }
              : null,
          };
        })
        .filter(t => t.teacher && t.teacher.name);

      return {
        id: item.id,
        name: item.name,
        code: item.code,
        creditHours: item.creditHours,
        isOptional: item.isOptional,
        matchingTeachers: subjectSpecificTeachers,
        teachers: subjectSpecificTeachers,
        isClassTeacherFallback: false,
        subject: {
          id: item.id,
          name: item.name,
          code: item.code,
          teachers: subjectSpecificTeachers,
        },
      };
    });
  }

  // TCM / TSM
  async getTeacherMappings(sessionId) {
    const filter = {};
    if (sessionId && sessionId !== 'all') filter.sessionId = sessionId;
    return TeacherMapping.find(filter)
      .populate('teacherId')
      .populate('classId')
      .populate('sectionId')
      .populate('subjectId')
      .populate('sessionId');
  }

  // teacherId (optional): only that teacher's classes, for the Teacher Classes overview
  async getTeacherClassMappings(sessionId, teacherId) {
    const filter = { mappingType: { $ne: 'SUBJECT' } };
    if (sessionId && sessionId !== 'all') filter.sessionId = sessionId;
    if (mongoose.Types.ObjectId.isValid(String(teacherId || ''))) filter.teacherId = teacherId;
    const classMappings = await TeacherMapping.find(filter)
      .populate('teacherId')
      .populate({ path: 'classId', populate: { path: 'programId' } })
      .populate('sectionId')
      .populate('sessionId')
      .sort({ createdAt: -1 });

    const subjectFilter = { mappingType: 'SUBJECT' };
    if (sessionId && sessionId !== 'all') subjectFilter.sessionId = sessionId;
    if (filter.teacherId) subjectFilter.teacherId = filter.teacherId;
    const subjectMappings = await TeacherMapping.find(subjectFilter).populate('subjectId');

    const subjectMap = new Map();
    for (const sm of subjectMappings) {
      if (!sm.subjectId) continue;
      const tId = String(sm.teacherId?._id || sm.teacherId || '');
      const cId = String(sm.classId?._id || sm.classId || '');
      const sId = sm.sectionId ? String(sm.sectionId?._id || sm.sectionId) : 'none';
      const sessId = sm.sessionId ? String(sm.sessionId?._id || sm.sessionId) : 'none';
      const key = `${tId}_${cId}_${sId}_${sessId}`;

      if (!subjectMap.has(key)) subjectMap.set(key, []);
      subjectMap.get(key).push({
        _id: sm.subjectId._id,
        id: sm.subjectId._id,
        name: sm.subjectId.name,
        code: sm.subjectId.code,
        creditHours: sm.subjectId.creditHours,
      });
    }

    return classMappings.map((cm) => {
      const cmObj = cm.toObject ? cm.toObject() : { ...cm };
      const tId = String(cm.teacherId?._id || cm.teacherId || '');
      const cId = String(cm.classId?._id || cm.classId || '');
      const sId = cm.sectionId ? String(cm.sectionId?._id || cm.sectionId) : 'none';
      const sessId = cm.sessionId ? String(cm.sessionId?._id || cm.sessionId) : 'none';
      const exactKey = `${tId}_${cId}_${sId}_${sessId}`;
      const fallbackKey = `${tId}_${cId}_${sId}_none`;
      cmObj.isClassTeacher = Boolean(cm.isClassTeacher);
      cmObj.subjects = subjectMap.get(exactKey) || subjectMap.get(fallbackKey) || [];
      return cmObj;
    });
  }

  /**
   * Class-wise teacher setup for one class / section / session: each class subject with its teacher, and the
   * class teacher. Reads only mappings of exactly this scope, the same scope saveClassTeachers writes.
   */
  async getClassTeachers({ classId, sectionId, sessionId }) {
    const scope = this.classTeacherScope({ classId, sectionId, sessionId });
    const [subjects, mappings] = await Promise.all([
      getClassSubjects(scope.classId, scope.sessionId),
      TeacherMapping.find(scope).populate('teacherId', 'name staffId').lean(),
    ]);
    const teacherOf = (m) => (m.teacherId?._id ? { id: String(m.teacherId._id), name: m.teacherId.name, staffId: m.teacherId.staffId } : null);
    const bySubject = new Map(
      mappings.filter((m) => m.mappingType === 'SUBJECT' && m.subjectId).map((m) => [String(m.subjectId), teacherOf(m)])
    );
    const classTeacher = mappings.find((m) => m.mappingType === 'CLASS' && m.isClassTeacher);
    return {
      subjects: subjects.map((s) => ({ ...s, teacher: bySubject.get(s.subjectId) || null })),
      classTeacherId: classTeacher ? String(classTeacher.teacherId?._id || classTeacher.teacherId) : null,
    };
  }

  /**
   * Saves the whole class setup at once: one teacher per subject, and a class teacher picked from those subject
   * teachers (or none). Mappings of this class / section / session that are no longer wanted are removed, so the
   * class has at most one class teacher.
   * ponytail: no transaction (production runs standalone Mongo); a failure midway leaves a partial save that the
   * next save corrects. Wrap in a session once production is a replica set.
   */
  async saveClassTeachers(data) {
    const scope = this.classTeacherScope(data);
    const fail = (message) => { throw Object.assign(new Error(message), { status: 400, statusCode: 400 }); };
    const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || ''));

    const classSubjectIds = new Set((await getClassSubjects(scope.classId, scope.sessionId)).map((s) => s.subjectId));
    const wanted = new Map(); // subjectId -> teacherId
    for (const row of Array.isArray(data.subjects) ? data.subjects : []) {
      const subjectId = String(row?.subjectId || '');
      const teacherId = String(row?.teacherId || '');
      if (!teacherId) continue;
      if (!classSubjectIds.has(subjectId)) fail('A subject is not mapped to this class.');
      if (!isId(teacherId)) fail('A teacher id is not valid.');
      if (wanted.has(subjectId)) fail('A subject can have only one teacher.');
      wanted.set(subjectId, teacherId);
    }
    const teacherIds = [...new Set(wanted.values())];
    if ((await Staff.countDocuments({ _id: { $in: teacherIds } })) !== teacherIds.length) fail('A selected teacher was not found.');
    const classTeacherId = data.classTeacherId ? String(data.classTeacherId) : null;
    if (classTeacherId && !teacherIds.includes(classTeacherId)) fail('The class teacher must teach a subject in this class.');

    const current = await TeacherMapping.find(scope).lean();
    const keep = (m) => (m.mappingType === 'SUBJECT'
      ? wanted.get(String(m.subjectId)) === String(m.teacherId)
      : teacherIds.includes(String(m.teacherId)));
    const removeIds = current.filter((m) => !keep(m)).map((m) => m._id);
    if (removeIds.length) await TeacherMapping.deleteMany({ _id: { $in: removeIds } });

    const ops = [];
    for (const [subjectId, teacherId] of wanted) {
      const filter = { ...scope, mappingType: 'SUBJECT', subjectId, teacherId };
      ops.push({ updateOne: { filter, update: { $setOnInsert: filter }, upsert: true } });
    }
    for (const teacherId of teacherIds) {
      const filter = { ...scope, mappingType: 'CLASS', teacherId };
      ops.push({ updateOne: { filter, update: { $set: { isClassTeacher: teacherId === classTeacherId } }, upsert: true } });
    }
    if (ops.length) await TeacherMapping.bulkWrite(ops);
    return this.getClassTeachers(scope);
  }

  /** The exact mapping scope of a class setup. A session and a class are required; no section means the whole class. */
  classTeacherScope({ classId, sectionId, sessionId }) {
    const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || ''));
    const blank = (v) => !v || ['none', 'all', 'null'].includes(String(v));
    if (!isId(classId)) throw Object.assign(new Error('Select a class.'), { status: 400, statusCode: 400 });
    if (!isId(sessionId)) throw Object.assign(new Error('Select an academic session.'), { status: 400, statusCode: 400 });
    if (!blank(sectionId) && !isId(sectionId)) throw Object.assign(new Error('Section id is not valid.'), { status: 400, statusCode: 400 });
    return {
      classId: new mongoose.Types.ObjectId(String(classId)),
      sessionId: new mongoose.Types.ObjectId(String(sessionId)),
      sectionId: blank(sectionId) ? null : new mongoose.Types.ObjectId(String(sectionId)),
    };
  }

  // Timetables
  async getTimetables(sessionId, classId) {
    const filter = {};
    if (sessionId && sessionId !== 'all' && sessionId !== 'none') filter.sessionId = sessionId;
    if (classId && classId !== 'all') filter.classId = classId;
    return Timetable.find(filter)
      .populate({ path: 'classId', populate: { path: 'programId' } })
      .populate('sectionId')
      .populate('sessionId')
      .populate('slots.subjectId')
      .populate('slots.teacherId')
      .sort({ createdAt: -1 });
  }

  async upsertTimetable(data) {
    let { id, classId, sectionId, sessionId, slots } = data;
    if (!sessionId || sessionId === 'none' || sessionId === 'all' || sessionId === 'null') sessionId = null;
    if (!sectionId || sectionId === 'none' || sectionId === 'all' || sectionId === 'null') sectionId = null;

    const cleanSlots = (slots || []).map((s) => ({
      dayOfWeek: s.dayOfWeek,
      startTime: s.startTime,
      endTime: s.endTime,
      subjectId: s.subjectId,
      teacherId: s.teacherId || null,
    }));

    if (id) {
      return Timetable.findByIdAndUpdate(
        id,
        { classId, sectionId, sessionId, slots: cleanSlots },
        { returnDocument: 'after' }
      )
        .populate({ path: 'classId', populate: { path: 'programId' } })
        .populate('sectionId')
        .populate('sessionId')
        .populate('slots.subjectId')
        .populate('slots.teacherId');
    }

    const query = {
      classId,
      sectionId: sectionId || null,
      sessionId: sessionId || null,
    };
    return Timetable.findOneAndUpdate(
      query,
      { ...query, slots: cleanSlots },
      { upsert: true, returnDocument: 'after' }
    )
      .populate({ path: 'classId', populate: { path: 'programId' } })
      .populate('sectionId')
      .populate('sessionId')
      .populate('slots.subjectId')
      .populate('slots.teacherId');
  }

  async deleteTimetable(id) {
    return Timetable.findByIdAndDelete(id);
  }

  // Search Staff
  async searchStaff(query) {
    // Escape the text: raw input like "(" would throw, and a crafted pattern could hang the regex engine
    const re = new RegExp(String(query || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    return Staff.find({
      $or: [{ name: re }, { staffId: re }]
    }).select('name staffId isTeaching isNonTeaching designation');
  }
}

module.exports = new AcademicsService();
