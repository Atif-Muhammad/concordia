const mongoose = require('mongoose');
const {
  Attendance,
  Leave,
  Holiday,
  AttendanceSkip,
  Student,
  Staff,
  User,
  Class,
  Section,
  Subject,
  SubjectClassMapping,
  TeacherMapping,
  Program,
  AcademicSession
} = require('../models');
const academicsService = require('./academics.service');
const {
  ACTIVE_STUDENT_FILTER,
  isStudentActive,
} = require('../utils/studentStatus');
const { attendanceMarkError, attendanceDateError } = require('../utils/attendanceWindow');
const { canMarkAttendance, forbidden } = require('../utils/teacherScope');
const { isValidDate, datesBetween, holidayCovers, loadCalendar, loadSessions } = require('./workingDays');
const { STATUS, STUDENT_STATUSES, STAFF_STATUSES, tally } = require('../utils/attendanceStatus');
const { loadStudentsAndRecords, placedNames, recordsByStudentDate } = require('./attendanceReportData');
const studentLeaves = require('./studentLeaves');

const httpError = (status, message) => Object.assign(new Error(message), { status, statusCode: status });
const sameId = (a, b) => String(a?._id || a) === String(b?._id || b);
const studentLabel = (st) => `${[st.fName, st.lName].filter(Boolean).join(' ')} (${st.rollNumber || 'no roll'})`;
// One record per student per day; if old duplicates exist, the latest marking is the one that counts
const latestByStudent = (records) => {
  const map = new Map();
  for (const r of records) {
    const k = String(r.studentId);
    const prev = map.get(k);
    if (!prev || new Date(r.markedAt || 0) > new Date(prev.markedAt || 0)) map.set(k, r);
  }
  return map;
};

const getDateRangeStrings = (startStr, endStr) => {
  const dates = [];
  if (!startStr) return dates;
  const sPart = String(startStr).split('T')[0];
  const ePart = String(endStr || startStr).split('T')[0];
  const [sY, sM, sD] = sPart.split('-').map(Number);
  const [eY, eM, eD] = ePart.split('-').map(Number);
  if (!sY || !sM || !sD) return dates;
  const cur = new Date(sY, sM - 1, sD, 12, 0, 0);
  const last = new Date(eY || sY, (eM || sM) - 1, eD || sD, 12, 0, 0);
  while (cur <= last) {
    const y = cur.getFullYear();
    const m = String(cur.getMonth() + 1).padStart(2, '0');
    const d = String(cur.getDate()).padStart(2, '0');
    dates.push(`${y}-${m}-${d}`);
    cur.setDate(cur.getDate() + 1);
  }
  return dates;
};

class AttendanceService {
  // Student Attendance
  // scope: req.teacherScope (null = no limit); a teacher only reaches their class-teacher classes / sections
  async fetchStudentAttendance({ classId, sectionId, subjectId, date, sessionId }, scope = null) {
    let effectiveSessionId = sessionId && sessionId !== '*' && sessionId !== 'all' ? sessionId : null;
    if (!effectiveSessionId) {
      const activeSession = await AcademicSession.findOne({
        $or: [{ isActive: true }, { isActive: 'true' }]
      }).lean();
      if (activeSession) {
        effectiveSessionId = activeSession._id;
      }
    }
    if (!canMarkAttendance(scope, classId, sectionId && sectionId !== '*' && sectionId !== 'all' ? sectionId : null, effectiveSessionId)) {
      throw forbidden('You can only open attendance for the classes and sections you are class teacher of in this session.');
    }

    let classDoc = null;
    if (classId) {
      classDoc = await Class.findById(classId);
    }
    const allowSections = classDoc ? classDoc.allowSections !== false : true;

    const filter = { classId, ...ACTIVE_STUDENT_FILTER };
    if (effectiveSessionId) filter.sessionId = effectiveSessionId;
    // If class does NOT allow sections, ignore sectionId completely (direct link to class and student)
    if (allowSections && sectionId && sectionId !== '*' && sectionId !== 'all') {
      filter.sectionId = sectionId;
    }

    const students = await Student.find(filter)
      .populate('classId')
      .populate('sectionId')
      .sort({ rollNumber: 1 });

    // By student and date: a record saved under another section / class filter still shows (no duplicate marking)
    const studentIds = students.map(s => s._id);
    const attendanceMap = latestByStudent(await Attendance.find({ studentId: { $in: studentIds }, date, role: 'STUDENT' }));

    // Approved leaves are saved as LEAVE days (leaveId); a pending request only shows as a tag
    const pendingLeaves = await Leave.find({
      studentId: { $in: studentIds },
      applicantType: 'STUDENT',
      status: 'PENDING',
      fromDate: { $lte: date },
      toDate: { $gte: date }
    }).lean();
    const pendingMap = new Map(pendingLeaves.map(l => [String(l.studentId), l]));
    const cal = await loadCalendar(date, date);

    const studentRows = students.map(s => {
      const sId = String(s._id || s.id);
      const rec = attendanceMap.get(sId);
      const off = cal.offDay(date, s.classId?._id || s.classId, s.sectionId?._id || s.sectionId);
      const pending = pendingMap.get(sId);

      const attRecord = rec ? {
        id: rec.id || rec._id,
        status: rec.status,
        leaveType: rec.leaveType || null,
        notes: rec.notes || '',
        markedAt: rec.markedAt,
        generatedAt: rec.createdAt,
        leaveId: rec.leaveId || null,
        isApprovedLeave: !!rec.leaveId,
        isHoliday: !!off,
        holidayTitle: off?.title
      } : (off ? {
        status: null,
        notes: off.title,
        isHoliday: true,
        holidayTitle: off.title
      } : null);

      return {
        id: sId,
        _id: s._id,
        rollNumber: s.rollNumber,
        fName: s.fName,
        lName: s.lName,
        fatherOrguardian: s.fatherOrguardian,
        gender: s.gender,
        class: s.classId ? { id: s.classId._id || s.classId.id, name: s.classId.name } : null,
        section: s.sectionId ? { id: s.sectionId._id || s.sectionId.id, name: s.sectionId.name } : null,
        classId: s.classId?._id || s.classId?.id || s.classId,
        sectionId: s.sectionId?._id || s.sectionId?.id || s.sectionId,
        programId: s.programId,
        status: s.status,
        pendingLeave: pending ? { id: String(pending._id), fromDate: pending.fromDate, toDate: pending.toDate, reason: pending.reason, leaveType: pending.leaveType } : null,
        attendance: attRecord ? [attRecord] : []
      };
    });

    // lockReason: why nothing can be marked on this date; savedLockReason: why saved days cannot be changed or
    // undone (unsaved students can still be marked). '' = open; the server enforces both.
    return { attendance: studentRows, lockReason: attendanceMarkError(date), savedLockReason: attendanceDateError(date) };
  }

  /**
   * Saves student statuses for one class and date. One record per student per day, stored with the student's own
   * class / section / session. Rejected: a locked or future date, a holiday or class skip, an unknown status, a
   * student outside the class. Inactive students are skipped. An unchanged status is not rewritten (keeps who
   * marked it and when); a changed one is logged in correctionAudit.
   */
  async updateStudentAttendance(data, user, scope = null) {
    const { rows, students, date, classId } = data;
    const studentList = students || rows || [];

    const dateError = attendanceMarkError(date);
    if (dateError) throw httpError(400, dateError);
    if (!classId) throw httpError(400, 'Select a class before saving attendance.');
    if (studentList.length === 0) throw httpError(400, 'No students to save.');
    const badStatus = studentList.find(item => !STUDENT_STATUSES.includes(String(item.status || '').toUpperCase()));
    if (badStatus) throw httpError(400, `Invalid attendance status "${badStatus.status ?? ''}".`);
    // Teachers mark Present / Absent only: leave comes from approved leave requests, short leave from admin staff
    if (scope !== null && studentList.some(item => ![STATUS.PRESENT, STATUS.ABSENT].includes(String(item.status).toUpperCase()))) {
      throw forbidden('Teachers can mark Present or Absent only. Leave and short leave are entered by the admin office.');
    }

    const requestedIds = studentList.map(item => item.studentId || item.id).filter(Boolean);
    const docs = await Student.find({ _id: { $in: requestedIds }, ...ACTIVE_STUDENT_FILTER })
      .select('fName lName rollNumber classId sectionId sessionId').lean();
    const docById = new Map(docs.map(d => [String(d._id), d]));
    const outside = docs.filter(d => String(d.classId) !== String(classId));
    if (outside.length > 0) {
      throw httpError(400, `${outside.map(studentLabel).join(', ')} ${outside.length === 1 ? 'is' : 'are'} not in this class. Reload the students.`);
    }
    const notMine = docs.filter(d => !canMarkAttendance(scope, classId, d.sectionId, d.sessionId));
    if (notMine.length > 0) {
      throw forbidden(`You are not the class teacher of ${notMine.map(studentLabel).join(', ')}.`);
    }
    // Inactive (struck off, passed out…) students are skipped
    const targetList = studentList.filter(item => docById.has(String(item.studentId || item.id)));
    if (targetList.length === 0) return [];

    const cal = await loadCalendar(date, date);
    const globalHoliday = cal.holidayOn(date);
    if (globalHoliday) throw httpError(400, `${date} is a holiday (${globalHoliday.title || 'Holiday'}). Attendance is not marked on holidays.`);
    const skipped = targetList.map(item => docById.get(String(item.studentId || item.id))).filter(doc => cal.offDay(date, doc.classId, doc.sectionId));
    if (skipped.length > 0) {
      const off = cal.offDay(date, skipped[0].classId, skipped[0].sectionId);
      throw httpError(400, `${date} is a class holiday (${off.title}) for ${skipped.map(studentLabel).join(', ')}.`);
    }

    const markedBy = user?.id || user?._id || null;
    const markedByStaffId = user?.refId || user?.staffDbId || null;
    const sessionId = (await loadSessions()).sessionOn(date);
    const priorMap = latestByStudent(await Attendance.find({
      studentId: { $in: targetList.map(i => i.studentId || i.id) }, date, role: 'STUDENT',
    }).lean());
    const onLeave = targetList
      .filter(item => {
        const prior = priorMap.get(String(item.studentId || item.id));
        return prior?.leaveId && String(item.status).toUpperCase() !== prior.status;
      })
      .map(item => docById.get(String(item.studentId || item.id)));
    if (onLeave.length > 0) {
      throw httpError(400, `${onLeave.map(studentLabel).join(', ')} ${onLeave.length === 1 ? 'has' : 'have'} an approved leave on ${date}. Cancel the leave in Leave Management to change it.`);
    }
    // Past the edit window only students with no saved day can still be marked
    const savedLock = attendanceDateError(date);
    const alreadySaved = savedLock
      ? targetList.filter(item => priorMap.has(String(item.studentId || item.id))).map(item => docById.get(String(item.studentId || item.id)))
      : [];
    if (alreadySaved.length > 0) {
      throw httpError(400, `${savedLock} Already saved: ${alreadySaved.map(studentLabel).join(', ')}.`);
    }

    const ops = targetList.map(item => {
      const studentId = item.studentId || item.id;
      const doc = docById.get(String(studentId));
      const status = String(item.status).toUpperCase();
      const notes = item.notes || '';
      const prior = priorMap.get(String(studentId));
      if (prior && prior.status === status && (prior.notes || '') === notes) return Promise.resolve(prior);

      const key = { studentId, date, role: 'STUDENT' };
      const update = {
        $set: {
          ...key,
          classId: doc.classId,
          sectionId: doc.sectionId || null,
          sessionId,
          status,
          leaveType: status === STATUS.LEAVE && studentLeaves.LEAVE_TYPES.includes(item.leaveType) ? item.leaveType : null,
          notes,
          correctionPending: Boolean(item.correctionPending),
          markedBy,
          markedByStaffId,
          markedAt: new Date(),
        },
      };
      if (prior && prior.status && prior.status !== status) {
        update.$push = {
          correctionAudit: {
            previousStatus: prior.status,
            newStatus: status,
            reason: item.correctionReason || notes || 'Status updated',
            correctedBy: markedBy,
            correctedByName: user?.name || user?.email || '',
            correctedAt: new Date(),
          },
        };
      }
      return Attendance.findOneAndUpdate(prior ? { _id: prior._id } : key, update, { upsert: true, returnDocument: 'after' });
    });
    const results = await Promise.all(ops);

    // Auto-sync open collectable challans for affected students
    try {
      const studentIds = targetList.map(item => item.studentId || item.id);
      const feeService = require('./fee.service');
      feeService.syncStudentAbsenteeFineForMonth(studentIds, date).catch(err => {
        console.error('Error auto-syncing student absentee fine for month:', err);
      });
    } catch (e) {
      console.error('Error triggering absentee fine sync in updateStudentAttendance:', e);
    }

    return results;
  }

  /**
   * Undo: the student's day goes back to Not Marked (every record for that student and date, so old duplicates go
   * too). Only within the edit window; classId, when given, must be the record's class (the route checked it).
   */
  async deleteStudentRecord({ studentId, classId, date, attendanceId }, scope = null) {
    const rec = attendanceId
      ? await Attendance.findById(attendanceId).lean()
      : await Attendance.findOne({ studentId, date, role: 'STUDENT' }).lean();
    if (!rec) throw httpError(404, 'Attendance record not found. Reload the students.');
    if (classId && String(rec.classId) !== String(classId)) throw httpError(400, 'This attendance record belongs to another class.');
    // Same session rule as fetch / save: the student's session (the record's sessionId follows the date)
    const studentSessionId = scope === null ? null : (await Student.findById(rec.studentId).select('sessionId').lean())?.sessionId;
    if (!canMarkAttendance(scope, rec.classId, rec.sectionId, studentSessionId)) throw forbidden('You are not the class teacher of this student.');
    if (rec.leaveId) throw httpError(400, 'This day comes from an approved leave and cannot be undone. Cancel the leave in Leave Management to change it.');
    const dateError = attendanceDateError(rec.date);
    if (dateError) throw httpError(400, dateError);

    const { deletedCount } = await Attendance.deleteMany({ studentId: rec.studentId, date: rec.date, role: rec.role });

    try {
      const feeService = require('./fee.service');
      feeService.syncStudentAbsenteeFineForMonth([rec.studentId], rec.date).catch(err => {
        console.error('Error auto-syncing student absentee fine on deleteStudentRecord:', err);
      });
    } catch (e) {
      console.error('Error triggering absentee fine sync in deleteStudentRecord:', e);
    }
    return { deletedCount };
  }

  async getLeaves(type = 'ALL', month = null) {
    const filter = type && type !== 'ALL' ? { applicantType: type } : {};
    if (month && month !== 'ALL' && month !== 'all') {
      const parts = month.split('-');
      if (parts.length >= 2) {
        const y = Number(parts[0]);
        const m = Number(parts[1]);
        const startOfMonth = `${month}-01`;
        const lastDay = new Date(y, m, 0).getDate();
        const endOfMonth = `${month}-${String(lastDay).padStart(2, '0')}`;
        filter.$or = [
          { month },
          { fromDate: { $lte: endOfMonth }, toDate: { $gte: startOfMonth } },
          { fromDate: { $regex: `^${month}` } },
          { toDate: { $regex: `^${month}` } }
        ];
      } else {
        filter.$or = [
          { month },
          { fromDate: { $regex: `^${month}` } },
          { toDate: { $regex: `^${month}` } }
        ];
      }
    }
    const leaves = await Leave.find(filter)
      .populate({
        path: 'studentId',
        populate: { path: 'classId' }
      })
      .populate({
        path: 'staffId',
        populate: { path: 'departmentId' }
      })
      .sort({ fromDate: -1 });

    const formatted = leaves
      .filter(l => {
        const applicantType = l.applicantType || (l.studentId ? 'STUDENT' : 'STAFF');
        if (applicantType !== 'STUDENT') return true;
        const stud = l.studentId;
        if (!stud || typeof stud !== 'object') return false;
        return isStudentActive(stud);
      })
      .map(l => {
        const stud = l.studentId;
        const stf = l.staffId;
        const baseObj = l.toObject ? l.toObject() : l;
        return {
          ...baseObj,
          id: l._id ? l._id.toHexString() : l.id,
          applicantType: l.applicantType || (stud ? 'STUDENT' : 'STAFF'),
          student: stud && typeof stud === 'object' ? {
            id: stud._id ? stud._id.toHexString() : stud.id,
            fName: stud.fName,
            lName: stud.lName,
            rollNumber: stud.rollNumber,
            status: stud.status,
            passedOut: Boolean(stud.passedOut),
            class: stud.classId ? { name: stud.classId.name } : null
          } : null,
          staff: stf && typeof stf === 'object' ? {
            id: stf._id ? stf._id.toHexString() : stf.id,
            name: stf.name,
            employeeId: stf.employeeId,
            role: stf.role,
            designation: stf.designation,
            department: stf.departmentId?.name || stf.empDepartment || '',
            isTeaching: !!stf.isTeaching,
            isNonTeaching: !!stf.isNonTeaching
          } : null
        };
      });

    return { data: formatted, total: formatted.length };
  }

  // Student leaves follow studentLeaves.js; staff leaves sent here keep the old behaviour (HR has its own flow)
  async createLeave(data, user = null) {
    const applicantType = data.applicantType || (data.studentId ? 'STUDENT' : 'STAFF');
    if (applicantType === 'STUDENT') {
      const { student, ...fields } = await studentLeaves.validateStudentLeave(data);
      return Leave.create({
        ...fields,
        status: 'PENDING',
        actionAudit: [{ action: 'APPLIED', byName: user?.name || '', at: new Date(), notes: '' }],
      });
    }
    const payload = { ...data, applicantType };
    if (!payload.days && payload.fromDate && payload.toDate) {
      const f = new Date(payload.fromDate);
      const t = new Date(payload.toDate);
      payload.days = Math.max(1, Math.round(Math.abs(t - f) / (1000 * 60 * 60 * 24)) + 1);
    }
    if (!payload.month && payload.fromDate) payload.month = payload.fromDate.slice(0, 7);
    return Leave.create(payload);
  }

  /**
   * Student leave changes:
   *   PENDING → APPROVED   LEAVE written on its working days (one transaction), fines re-synced
   *   PENDING → REJECTED
   *   APPROVED → CANCELLED (or REJECTED)  its days taken back, fines re-synced; stored as CANCELLED
   *   PENDING or APPROVED, same status  dates / reason / type edited and checked again (approved: days re-written)
   */
  async updateLeave(id, data, user = null) {
    const current = await Leave.findById(id).lean();
    if (!current) throw httpError(404, 'Leave not found.');
    if ((current.applicantType || (current.studentId ? 'STUDENT' : 'STAFF')) !== 'STUDENT') return this.updateStaffLeave(id, data);

    const from = String(current.status || 'PENDING').toUpperCase();
    const to = data.status ? String(data.status).toUpperCase() : from;
    const audit = (action) => ({ action, byName: user?.name || '', at: new Date(), notes: String(data.notes || '') });
    // Only moves on if nobody changed the status meanwhile (two people pressing Approve)
    const move = async (set, action, session = null) => {
      const leave = await Leave.findOneAndUpdate(
        { _id: id, status: current.status },
        { $set: set, $push: { actionAudit: audit(action) } },
        { returnDocument: 'after', session }
      );
      if (!leave) throw httpError(409, 'This leave was changed by someone else. Reload the list.');
      return leave;
    };

    if (to === from) {
      if (from !== 'PENDING' && from !== 'APPROVED') {
        throw httpError(400, `This leave is ${from.toLowerCase()}. Only a pending or approved leave can be edited.`);
      }
      const edits = {};
      for (const k of ['fromDate', 'toDate', 'reason', 'leaveType']) if (data[k] !== undefined) edits[k] = data[k];
      const { student, ...fields } = await studentLeaves.validateStudentLeave({ ...current, ...edits }, { excludeId: current._id });
      if (from === 'PENDING') return move(fields, 'EDITED');
      // Approved: the old days are taken back and the new ones written, in one transaction
      const { leave, dates } = await studentLeaves.inTransaction(async (session) => {
        const leave = await move(fields, 'EDITED', session);
        const removed = await studentLeaves.removeLeaveDays(current, user, { session });
        const written = await studentLeaves.writeLeaveDays(leave, student, user, { session });
        return { leave, dates: [...removed, ...written] };
      });
      const warning = await studentLeaves.resyncFines([student._id], dates);
      return warning ? { ...leave.toObject(), warning } : leave;
    }
    if (from === 'PENDING' && to === 'REJECTED') return move({ status: 'REJECTED' }, 'REJECTED');
    if (from === 'PENDING' && to === 'APPROVED') {
      const student = await Student.findById(current.studentId).select('fName lName rollNumber classId sectionId sessionId status passedOut').lean();
      if (!student || !isStudentActive(student)) {
        throw httpError(400, `Cannot approve leave for inactive student (${student?.status || 'not found'})`);
      }
      const { leave, dates } = await studentLeaves.inTransaction(async (session) => {
        const leave = await move({ status: 'APPROVED', approvedBy: user?.id || null }, 'APPROVED', session);
        return { leave, dates: await studentLeaves.writeLeaveDays(leave, student, user, { session }) };
      });
      const warning = await studentLeaves.resyncFines([student._id], dates);
      return warning ? { ...leave.toObject(), warning } : leave;
    }
    if (from === 'APPROVED' && (to === 'CANCELLED' || to === 'REJECTED')) {
      const { leave, dates } = await studentLeaves.inTransaction(async (session) => {
        const leave = await move({ status: 'CANCELLED' }, 'CANCELLED', session);
        return { leave, dates: await studentLeaves.removeLeaveDays(leave, user, { session }) };
      });
      const warning = await studentLeaves.resyncFines([current.studentId], dates);
      return warning ? { ...leave.toObject(), warning } : leave;
    }
    throw httpError(400, `A ${from.toLowerCase()} leave cannot be changed to ${to.toLowerCase()}.`);
  }

  async updateStaffLeave(id, data) {
    const leave = await Leave.findByIdAndUpdate(id, data, { new: true });
    if (!leave) return null;

    // If a staff leave is approved, sync attendance for those dates
    if (String(leave.status || '').toUpperCase() === 'APPROVED' && leave.staffId) {
      try {
        const { sessionOn } = await loadSessions();
        for (const dStr of datesBetween(leave.fromDate, leave.toDate || leave.fromDate)) {
          await Attendance.findOneAndUpdate(
            { staffId: leave.staffId, date: dStr, role: 'STAFF' },
            {
              staffId: leave.staffId,
              date: dStr,
              role: 'STAFF',
              sessionId: sessionOn(dStr),
              status: 'LEAVE',
              leaveType: leave.leaveType || 'CASUAL',
              notes: leave.reason || 'Approved Staff Leave',
              markedAt: new Date()
            },
            { upsert: true, returnDocument: 'after' }
          );
        }
      } catch (syncErr) {
        console.error('Error syncing approved staff leave to attendance:', syncErr);
      }
    }
    return leave;
  }

  /**
   * Student attendance already marked on days that become a holiday. Without confirm: 409 with the count, so the
   * screen can ask. With confirm: removed inside the caller's transaction; returns the removed (studentId, date).
   */
  async clearMarkedStudentDays({ dates, classId = null, sectionId = null, confirm = false, session = null }) {
    const query = { role: 'STUDENT', date: { $in: dates } };
    if (classId) {
      const studentFilter = { classId };
      if (sectionId) studentFilter.sectionId = sectionId;
      query.studentId = { $in: await Student.find(studentFilter, null, { session }).distinct('_id') };
    }
    const records = await Attendance.find(query, null, { session }).select('studentId date').lean();
    if (records.length === 0) return [];
    if (!confirm) {
      throw httpError(409, `${records.length} attendance record(s) are already marked on these days (approved leave days included). Making them a holiday removes them.`);
    }
    await Attendance.deleteMany({ _id: { $in: records.map(r => r._id) } }, { session });
    return records;
  }

  async finesAfterClearing(records) {
    if (records.length === 0) return '';
    return studentLeaves.resyncFines(records.map(r => r.studentId), records.map(r => r.date));
  }

  // Holidays: one record per holiday, date..endDate (YYYY-MM-DD), optionally every year
  async getHolidays() {
    return Holiday.find().sort({ date: 1 });
  }

  async createHoliday(data) {
    const date = data.date;
    const endDate = data.endDate || data.date;
    const title = String(data.title || '').trim();
    if (!isValidDate(date) || !isValidDate(endDate)) throw httpError(400, 'Dates must be YYYY-MM-DD.');
    if (date > endDate) throw httpError(400, 'The end date is before the start date.');
    if (!title) throw httpError(400, 'Enter a title for the holiday.');
    const dates = datesBetween(date, endDate);
    const existing = await Holiday.find().lean();
    for (const d of dates) {
      const clash = existing.find(h => holidayCovers(h, d));
      if (clash) throw httpError(400, `${d} is already a holiday (${clash.title}).`);
    }
    const { holiday, cleared } = await studentLeaves.inTransaction(async (session) => {
      const cleared = await this.clearMarkedStudentDays({ dates, confirm: !!data.confirmClear, session });
      const [holiday] = await Holiday.create([{
        title, date, endDate,
        type: data.type || 'National',
        description: String(data.description || ''),
        repeatYearly: !!data.repeatYearly,
      }], { session });
      return { holiday, cleared };
    });
    const warning = await this.finesAfterClearing(cleared);
    return { holiday, cleared: cleared.length, ...(warning ? { warning } : {}) };
  }

  async deleteHoliday(id, user = null) {
    const holiday = await Holiday.findByIdAndDelete(id);
    if (!holiday) throw httpError(404, 'Holiday not found.');
    const touched = await studentLeaves.reapplyApprovedLeaves({
      fromDate: holiday.date,
      toDate: holiday.repeatYearly ? '9999-12-31' : (holiday.endDate || holiday.date),
    }, user);
    const warning = await studentLeaves.resyncFines(touched.map(t => t.studentId), touched.flatMap(t => t.dates));
    return { holiday, ...(warning ? { warning } : {}) };
  }

  // Class holidays: one record per class (or section) and day. A section view includes the class-wide ones.
  async getSkips(classId, sectionId) {
    const filter = { classId };
    if (sectionId) filter.$or = [{ sectionId }, { sectionId: null }];
    return AttendanceSkip.find(filter).sort({ date: 1 });
  }

  async createSkip(data) {
    const { classId } = data;
    const sectionId = data.sectionId || null;
    const date = data.date;
    const endDate = data.endDate || data.date;
    if (!classId || !mongoose.Types.ObjectId.isValid(String(classId))) throw httpError(400, 'Select a class.');
    if (!isValidDate(date) || !isValidDate(endDate)) throw httpError(400, 'Dates must be YYYY-MM-DD.');
    if (date > endDate) throw httpError(400, 'The end date is before the start date.');
    const dates = datesBetween(date, endDate);
    const cal = await loadCalendar(date, endDate);
    for (const d of dates) {
      if (cal.holidayOn(d)) throw httpError(400, `${d} is already a holiday (${cal.holidayOn(d).title}).`);
      const clash = cal.skips.find(sk => sk.date === d && sameId(sk.classId, classId) && (!sk.sectionId || !sectionId || sameId(sk.sectionId, sectionId)));
      if (clash) throw httpError(400, `${d} is already a class holiday (${clash.reason || 'Class holiday'}) for this class.`);
    }
    const reason = String(data.reason || '').trim() || 'Class holiday';
    const { created, cleared } = await studentLeaves.inTransaction(async (session) => {
      const cleared = await this.clearMarkedStudentDays({ dates, classId, sectionId, confirm: !!data.confirmClear, session });
      const created = await AttendanceSkip.create(dates.map(d => ({ classId, sectionId, date: d, reason })), { session, ordered: true });
      return { created, cleared };
    });
    const warning = await this.finesAfterClearing(cleared);
    return { skips: created, cleared: cleared.length, ...(warning ? { warning } : {}) };
  }

  async deleteSkip(id, user = null) {
    const skip = await AttendanceSkip.findByIdAndDelete(id);
    if (!skip) throw httpError(404, 'Class holiday not found.');
    const touched = await studentLeaves.reapplyApprovedLeaves({
      fromDate: skip.date, toDate: skip.date, classId: skip.classId, sectionId: skip.sectionId,
    }, user);
    const warning = await studentLeaves.resyncFines(touched.map(t => t.studentId), touched.flatMap(t => t.dates));
    return { skip, ...(warning ? { warning } : {}) };
  }

  // Staff Attendance
  async getStaffAttendance(date, role = 'all') {
    const staffFilter = { status: 'ACTIVE' };
    if (role === 'teaching') {
      staffFilter.isTeaching = true;
      staffFilter.isNonTeaching = false;
    } else if (role === 'non-teaching') {
      staffFilter.isTeaching = false;
      staffFilter.isNonTeaching = true;
    }

    const allStaff = await Staff.find(staffFilter).sort({ name: 1 });
    const records = await Attendance.find({ date, role: { $in: ['STAFF', 'TEACHER'] } }).populate('markedBy', 'name');
    const map = new Map();
    records.forEach(r => map.set(String(r.staffId), r));

    // Find all approved staff leaves covering this date
    const staffIds = allStaff.map(s => s._id);
    const approvedLeaves = await Leave.find({
      staffId: { $in: staffIds },
      applicantType: 'STAFF',
      status: { $regex: /^approved$/i },
      fromDate: { $lte: date },
      toDate: { $gte: date }
    });

    const leaveMap = new Map();
    approvedLeaves.forEach(l => leaveMap.set(String(l.staffId), l));

    // Check if the date is a holiday in Holiday collection
    const holiday = (await loadCalendar(date, date)).holidayOn(date);
    const holidayTitle = holiday?.title || 'Holiday';

    return allStaff.map(st => {
      const staffIdStr = String(st._id || st.id);
      const rec = map.get(staffIdStr);
      const leave = leaveMap.get(staffIdStr);

      let effectiveStatus = rec ? rec.status : (leave ? 'LEAVE' : (holiday ? STATUS.HOLIDAY : null));
      let effectiveLeaveType = rec ? rec.leaveType : (leave ? (leave.leaveType || 'CASUAL').toUpperCase() : null);
      let effectiveNotes = rec ? rec.notes : (leave ? (leave.reason || 'Approved Leave') : (holiday ? holidayTitle : ''));

      if (leave) {
        effectiveStatus = 'LEAVE';
        effectiveLeaveType = (leave.leaveType || rec?.leaveType || 'CASUAL').toUpperCase();
        effectiveNotes = leave.reason || rec?.notes || 'Approved Leave';
      } else if (holiday && (!rec || rec.status === STATUS.HOLIDAY || !rec.status)) {
        effectiveStatus = STATUS.HOLIDAY;
        effectiveNotes = holidayTitle || rec?.notes || 'Holiday';
      }

      return {
        staff: st,
        staffId: staffIdStr,
        status: effectiveStatus,
        leaveType: effectiveLeaveType,
        checkInTime: rec?.checkInTime || '',
        checkOutTime: rec?.checkOutTime || '',
        notes: effectiveNotes,
        id: rec ? (rec.id || rec._id) : undefined,
        markedAt: rec ? rec.markedAt : undefined,
        markedBy: rec?.markedBy?._id || rec?.markedBy?.id || (typeof rec?.markedBy === 'string' ? rec.markedBy : undefined),
        admin: rec?.markedBy ? { name: rec.markedBy.name } : undefined,
        isApprovedLeave: !!leave,
        leaveReason: leave?.reason || '',
        leaveStartDate: leave?.fromDate,
        leaveEndDate: leave?.toDate,
        isHoliday: !!holiday,
        holidayTitle: holiday ? holidayTitle : undefined
      };
    });
  }

  async bulkMarkStaffAttendance(data, user) {
    let { date, role, autoGenerate } = data || {};
    let rows = data?.rows || data?.records || data?.attendanceRecords;
    if (!rows && data?.staffId) {
      rows = [data];
      date = date || data.date;
    }

    if (autoGenerate && (!rows || rows.length === 0)) {
      const staffFilter = { status: 'ACTIVE' };
      if (role === 'teaching') {
        staffFilter.isTeaching = true;
        staffFilter.isNonTeaching = false;
      } else if (role === 'non-teaching') {
        staffFilter.isTeaching = false;
        staffFilter.isNonTeaching = true;
      }

      const allStaff = await Staff.find(staffFilter);
      const staffIds = allStaff.map(s => s._id);

      const approvedLeaves = await Leave.find({
        staffId: { $in: staffIds },
        applicantType: 'STAFF',
        status: { $regex: /^approved$/i },
        fromDate: { $lte: date },
        toDate: { $gte: date }
      });
      const leaveMap = new Map();
      approvedLeaves.forEach(l => leaveMap.set(String(l.staffId), l));

      const holiday = (await loadCalendar(date, date)).holidayOn(date);
      const holidayTitle = holiday?.title || 'Holiday';

      rows = allStaff.map(st => {
        const staffIdStr = String(st._id || st.id);
        const leave = leaveMap.get(staffIdStr);
        let status = 'PRESENT';
        let leaveType = undefined;
        let notes = '';

        if (leave) {
          status = 'LEAVE';
          leaveType = (leave.leaveType || 'CASUAL').toUpperCase();
          notes = leave.reason || 'Approved Leave';
        } else if (holiday) {
          status = STATUS.HOLIDAY;
          notes = holidayTitle;
        }

        return {
          staffId: staffIdStr,
          status,
          leaveType,
          notes
        };
      });
    }

    if (!isValidDate(date)) throw httpError(400, 'Select a valid date.');
    const badRow = (rows || []).find(row => !STAFF_STATUSES.includes(String(row.status || '').toUpperCase()));
    if (badRow) throw httpError(400, `Invalid attendance status "${badRow.status ?? ''}".`);
    const sessionId = (await loadSessions()).sessionOn(date);

    const ops = (rows || []).map(row => {
      const status = String(row.status).toUpperCase();
      const rawStaffId = row.staffId || row.staff?._id || row.staff?.id;
      const staffId = mongoose.Types.ObjectId.isValid(rawStaffId)
        ? new mongoose.Types.ObjectId(rawStaffId)
        : rawStaffId;
      const query = {
        staffId,
        date
      };
      const updateData = {
        staffId,
        date,
        role: 'STAFF',
        sessionId,
        status,
        leaveType: status === STATUS.LEAVE && row.leaveType ? String(row.leaveType).toUpperCase() : null,
        checkInTime: row.checkInTime || '',
        checkOutTime: row.checkOutTime || '',
        notes: row.notes || '',
        markedAt: new Date()
      };
      if (user?._id || user?.id) {
        updateData.markedBy = user._id || user.id;
      }
      return Attendance.findOneAndUpdate(
        query,
        updateData,
        { upsert: true, returnDocument: 'after' }
      );
    });
    const results = await Promise.all(ops);
    return { count: results.length, message: 'Attendance saved' };
  }

  async deleteStaffAttendanceRecord({ staffId, date, attendanceId }) {
    if (attendanceId) {
      return Attendance.findByIdAndDelete(attendanceId);
    }
    const query = { date };
    if (staffId) {
      query.staffId = mongoose.Types.ObjectId.isValid(staffId)
        ? new mongoose.Types.ObjectId(staffId)
        : staffId;
    }
    return Attendance.findOneAndDelete(query);
  }

  async deleteStaffAttendanceByDate(date, role = 'all') {
    if (role === 'teaching' || role === 'non-teaching') {
      const staffFilter = { status: 'ACTIVE' };
      if (role === 'teaching') {
        staffFilter.isTeaching = true;
        staffFilter.isNonTeaching = false;
      } else {
        staffFilter.isTeaching = false;
        staffFilter.isNonTeaching = true;
      }
      const staffList = await Staff.find(staffFilter).select('_id');
      const staffIds = staffList.map(s => s._id);
      return Attendance.deleteMany({ date, staffId: { $in: staffIds }, role: { $in: ['STAFF', 'TEACHER'] } });
    }
    return Attendance.deleteMany({ date, role: { $in: ['STAFF', 'TEACHER'] } });
  }

  async getStaffLeaveBalance(staffId, month = null) {
    const staff = await Staff.findById(staffId);
    if (!staff) return null;
    const settings = staff.leaveSettings || {};

    // Reconcile: Purge any attendance records marked 'LEAVE' on dates where staff has a non-approved leave request
    try {
      const nonApprovedLeaves = await Leave.find({
        staffId,
        applicantType: 'STAFF',
        status: { $ne: 'APPROVED' }
      });
      for (const l of nonApprovedLeaves) {
        const dates = getDateRangeStrings(l.fromDate, l.toDate);
        if (dates.length > 0) {
          await Attendance.deleteMany({
            staffId,
            date: { $in: dates },
            status: 'LEAVE'
          });
        }
      }
    } catch (err) {
      console.error('Error reconciling non-approved staff leaves in getStaffLeaveBalance:', err);
    }

    const targetMonth = month && month !== 'all' ? month : new Date().toISOString().slice(0, 7);
    const dateFilter = { date: { $regex: `^${targetMonth}` } };

    const usedCasual = await Attendance.countDocuments({
      staffId,
      status: { $regex: /^leave$/i },
      $or: [
        { leaveType: { $regex: /^(casual|cl)$/i } },
        { leaveType: null },
        { leaveType: '' },
        { leaveType: { $exists: false } }
      ],
      ...dateFilter
    });
    const usedSick = await Attendance.countDocuments({
      staffId,
      status: { $regex: /^leave$/i },
      leaveType: { $regex: /^(sick|sk)$/i },
      ...dateFilter
    });
    const usedAnnual = await Attendance.countDocuments({
      staffId,
      status: { $regex: /^leave$/i },
      leaveType: { $regex: /^(annual|al)$/i },
      ...dateFilter
    });

    const casualAllowed = Number(settings.casualAllowed) || 0;
    const sickAllowed = Number(settings.sickAllowed) || 0;
    const annualAllowed = Number(settings.annualAllowed) || 0;

    const casualObj = {
      allowed: casualAllowed,
      used: usedCasual,
      taken: usedCasual,
      balance: Math.max(0, casualAllowed - usedCasual),
      remaining: Math.max(0, casualAllowed - usedCasual)
    };
    const sickObj = {
      allowed: sickAllowed,
      used: usedSick,
      taken: usedSick,
      balance: Math.max(0, sickAllowed - usedSick),
      remaining: Math.max(0, sickAllowed - usedSick)
    };
    const annualObj = {
      allowed: annualAllowed,
      used: usedAnnual,
      taken: usedAnnual,
      balance: Math.max(0, annualAllowed - usedAnnual),
      remaining: Math.max(0, annualAllowed - usedAnnual)
    };

    return {
      month: targetMonth,
      casual: casualObj,
      sick: sickObj,
      annual: annualObj,
      CASUAL: casualObj,
      SICK: sickObj,
      ANNUAL: annualObj,
      absentDeduction: Number(staff.absentDeduction || settings.absentDeduction || (staff.basicPay ? Math.round(Number(staff.basicPay) / 30) : 0)),
      maxLateMinutes: Number(settings.maxLateMinutes ?? staff.maxLateMinutes ?? 0),
    };
  }

  async getStaffAttendanceHistory(staffId, month = null) {
    const targetMonth = month && month !== 'all' ? month : new Date().toISOString().slice(0, 7);
    const [yearStr, monthStr] = targetMonth.split('-');
    const year = parseInt(yearStr, 10);
    const m = parseInt(monthStr, 10);
    const daysInMonth = new Date(year, m, 0).getDate();

    // Fetch all attendance records for this staff in this month
    const records = await Attendance.find({
      staffId,
      date: { $regex: `^${targetMonth}` }
    }).populate('markedBy', 'name');

    const recordMap = new Map();
    records.forEach(r => recordMap.set(r.date, r));

    // Fetch approved leaves covering any dates in this month
    const approvedLeaves = await Leave.find({
      staffId,
      applicantType: 'STAFF',
      status: { $regex: /^approved$/i },
      $or: [
        { fromDate: { $regex: `^${targetMonth}` } },
        { toDate: { $regex: `^${targetMonth}` } },
        {
          fromDate: { $lte: `${targetMonth}-${String(daysInMonth).padStart(2, '0')}` },
          toDate: { $gte: `${targetMonth}-01` }
        }
      ]
    });

    const leaveDateMap = new Map();
    approvedLeaves.forEach(l => {
      const dates = getDateRangeStrings(l.fromDate, l.toDate || l.fromDate);
      dates.forEach(d => {
        if (d.startsWith(targetMonth)) {
          leaveDateMap.set(d, l);
        }
      });
    });

    // Fetch holidays covering this month
    const holidays = await Holiday.find({
      $or: [
        { date: { $regex: `^${targetMonth}` } },
        { endDate: { $regex: `^${targetMonth}` } },
        {
          date: { $lte: `${targetMonth}-${String(daysInMonth).padStart(2, '0')}` },
          endDate: { $gte: `${targetMonth}-01` }
        }
      ]
    });

    const holidayDateMap = new Map();
    holidays.forEach(h => {
      const s = typeof h.date === 'string' ? h.date.slice(0, 10) : new Date(h.date).toISOString().slice(0, 10);
      const e = h.endDate ? (typeof h.endDate === 'string' ? h.endDate.slice(0, 10) : new Date(h.endDate).toISOString().slice(0, 10)) : s;
      const dates = getDateRangeStrings(s, e);
      dates.forEach(d => {
        if (d.startsWith(targetMonth)) {
          holidayDateMap.set(d, h.title || 'Holiday');
        }
      });
    });

    const dayRows = [];
    let presentCount = 0;
    let absentCount = 0;
    let halfDayCount = 0;
    let leaveCount = 0;
    let holidayCount = 0;
    let notMarkedCount = 0;
    const leaveBreakdown = { casual: 0, sick: 0, annual: 0 };

    const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

    for (let day = 1; day <= daysInMonth; day++) {
      const dayStr = String(day).padStart(2, '0');
      const dateStr = `${targetMonth}-${dayStr}`;
      const dObj = new Date(year, m - 1, day);
      const dayOfWeek = dayNames[dObj.getDay()];

      const attRec = recordMap.get(dateStr);
      const leaveRec = leaveDateMap.get(dateStr);
      const holidayTitle = holidayDateMap.get(dateStr);

      let status = 'NOT_MARKED';
      let leaveType = null;
      let checkInTime = '';
      let checkOutTime = '';
      let notes = '';
      let markedBy = '';
      let markedAt = null;

      if (attRec) {
        status = String(attRec.status || 'NOT_MARKED').toUpperCase();
        leaveType = attRec.leaveType;
        checkInTime = attRec.checkInTime || '';
        checkOutTime = attRec.checkOutTime || '';
        notes = attRec.notes || '';
        markedBy = attRec.markedBy?.name || '';
        markedAt = attRec.markedAt || null;
      } else if (leaveRec) {
        status = 'LEAVE';
        leaveType = leaveRec.leaveType || 'CASUAL';
        notes = leaveRec.reason || 'Approved Leave';
      } else if (holidayTitle) {
        status = 'HOLIDAY';
        notes = holidayTitle;
      }

      const normStatus = status.toUpperCase();
      if (normStatus === 'PRESENT') presentCount++;
      else if (normStatus === 'ABSENT') absentCount++;
      else if (normStatus === 'HALF_DAY' || normStatus === 'HALF DAY') halfDayCount++;
      else if (normStatus === 'LEAVE') {
        leaveCount++;
        const lt = String(leaveType || 'CASUAL').toUpperCase();
        if (lt === 'SICK' || lt === 'SK') leaveBreakdown.sick++;
        else if (lt === 'ANNUAL' || lt === 'AL') leaveBreakdown.annual++;
        else leaveBreakdown.casual++;
      } else if (normStatus === STATUS.HOLIDAY) holidayCount++;
      else notMarkedCount++;

      dayRows.push({
        date: dateStr,
        day: day,
        dayOfWeek,
        status: normStatus,
        leaveType,
        checkInTime,
        checkOutTime,
        notes,
        markedBy,
        markedAt,
      });
    }

    const workingDaysTracked = presentCount + absentCount + halfDayCount + leaveCount;
    const attendanceRate = workingDaysTracked > 0
      ? Math.round(((presentCount + (halfDayCount * 0.5)) / workingDaysTracked) * 100)
      : 100;

    return {
      month: targetMonth,
      daysInMonth,
      stats: {
        totalDays: daysInMonth,
        present: presentCount,
        absent: absentCount,
        halfDay: halfDayCount,
        leave: leaveCount,
        holiday: holidayCount,
        notMarked: notMarkedCount,
        workingDaysTracked,
        attendanceRate,
        leaveBreakdown,
      },
      records: dayRows,
    };
  }

  async getAttendanceReport({ start, end, classId, sectionId, sessionId, programId, studentId }) {
    if (!isValidDate(start) || !isValidDate(end) || start > end) return [];

    // No session given: the active one. 'all' / '*': every session (no filter).
    const allSessions = sessionId === 'all' || sessionId === '*';
    let effectiveSessionId = sessionId && !allSessions ? sessionId : null;
    if (!sessionId && !studentId) {
      const activeSession = await AcademicSession.findOne({ $or: [{ isActive: true }, { isActive: 'true' }] }).lean();
      if (activeSession) effectiveSessionId = activeSession._id;
    }

    const [{ students, records }, cal, sessions] = await Promise.all([
      loadStudentsAndRecords({ studentId, programId, classId, sectionId, sessionId: studentId ? null : effectiveSessionId }, start, end),
      loadCalendar(start, end),
      loadSessions(),
    ]);
    if (students.length === 0) return [];
    const recMap = recordsByStudentDate(records);
    const names = await placedNames(students);
    const today = new Date().toISOString().slice(0, 10);
    const days = datesBetween(start, end);
    const ref = (doc, name) => (doc ? { id: String(doc._id), _id: doc._id, name: name ?? doc.name } : null);

    return students.map(s => {
      const sId = String(s._id);
      const sRecs = recMap.get(sId) || new Map();
      const daily = [];
      const counted = [];
      let holiday = 0;
      let notMarked = 0;
      for (const date of days) {
        const off = cal.offDay(date, s.reportClassId, s.reportSectionId);
        const rec = sRecs.get(date);
        if (off) {
          holiday += 1;
          daily.push({ date, status: null, isHoliday: true, notes: off.title });
        } else if (rec?.status) {
          counted.push(rec.status);
          daily.push({ date, status: rec.status, notes: rec.notes || '', leaveId: rec.leaveId || null });
        } else if (date <= today) {
          notMarked += 1;
        }
      }
      const t = tally(counted);
      const stats = {
        totalDays: t.present + t.absent + t.leave,
        present: t.present,
        absent: t.absent,
        leave: t.leave,
        shortLeave: t.shortLeave,
        late: t.late,
        holiday,
        notMarked,
        attendanceRate: t.rate,
      };

      // First day of the student's attendance ("From start"): the admission date, or the session start when the
      // student was admitted before their session began
      const admissionDay = s.admissionDate ? new Date(s.admissionDate).toISOString().slice(0, 10) : null;
      const sessionStart = sessions.ranges.find(r => String(r.id) === String(s.sessionId))?.from || null;
      const firstDay = [admissionDay, sessionStart].filter(Boolean).sort().pop() || null;

      return {
        id: sId,
        _id: s._id,
        rollNumber: s.rollNumber || '',
        admissionDate: admissionDay,
        sessionStart,
        firstDay,
        name: `${s.fName || ''} ${s.lName || ''}`.trim(),
        fName: s.fName || '',
        lName: s.lName || '',
        fatherName: s.fatherOrguardian || s.parentOrGuardianName || s.fatherName || '',
        movedOut: Boolean(s.movedOut),
        class: s.movedOut ? (s.reportClassId ? { id: s.reportClassId, _id: s.reportClassId, name: names.className(s) } : null) : ref(s.classId),
        section: s.movedOut ? (s.reportSectionId ? { id: s.reportSectionId, _id: s.reportSectionId, name: names.sectionName(s) } : null) : ref(s.sectionId),
        program: ref(s.programId),
        attendance: daily,
        stats,
        subjects: [{ subjectId: 'daily', subjectName: 'Daily Attendance', code: 'DAILY', attendance: daily }],
      };
    });
  }

  /**
   * Missing attendance for one date, per class / section unit. Shared by the grid, the student table and the export.
   * - A unit's students are the active students currently in it (session filter as given).
   * - A student is marked when they have a record that day (one record per student per day), whichever screen saved it.
   * - A unit whose day is off (holiday, or a class holiday for the class / that section) is HOLIDAY, never missing.
   *   Holiday beats leave and any other marking.
   * - A sectioned class with students who have no section gets an extra "No section" unit, so nobody is left out.
   */
  async _missingAttendance({ programId, classId, sectionId, date, sessionId }) {
    const targetDate = isValidDate(String(date || '').slice(0, 10)) ? String(date).slice(0, 10) : new Date().toISOString().slice(0, 10);
    const pick = (v) => v && v !== '*' && v !== 'all' && v !== 'none' && v !== 'undefined';

    const classQuery = {};
    if (pick(classId)) classQuery._id = classId;
    else if (pick(programId)) classQuery.programId = programId;
    const classes = await Class.find(classQuery).populate('programId', 'name code').sort({ name: 1 }).lean();
    const classIds = classes.map(c => c._id);

    const sectionQuery = { classId: { $in: classIds } };
    if (pick(sectionId)) sectionQuery._id = sectionId;
    const sections = await Section.find(sectionQuery).sort({ name: 1 }).lean();

    const studentQuery = { classId: { $in: classIds }, ...ACTIVE_STUDENT_FILTER };
    if (pick(sessionId)) studentQuery.$or = [{ sessionId }, { 'academicRecords.sessionId': sessionId }];
    if (pick(sectionId)) studentQuery.sectionId = sectionId;
    const students = await Student.find(studentQuery).select('_id fName lName rollNumber fatherOrguardian parentOrGuardianName gender classId sectionId')
      .sort({ rollNumber: 1 }).lean();

    const [records, cal] = await Promise.all([
      students.length
        ? Attendance.find({ role: 'STUDENT', date: targetDate, studentId: { $in: students.map(s => s._id) } })
          .populate('markedBy', 'name').populate('markedByStaffId', 'name').lean()
        : [],
      loadCalendar(targetDate, targetDate),
    ]);
    const recByStudent = latestByStudent(records);

    const units = [];
    for (const c of classes) {
      const cId = String(c._id);
      const classStudents = students.filter(s => String(s.classId) === cId);
      const classSections = sections.filter(s => String(s.classId) === cId);
      const unitDefs = [];
      if (c.allowSections !== false && classSections.length > 0) {
        classSections.forEach(sec => unitDefs.push({ section: sec, members: classStudents.filter(s => sameId(s.sectionId, sec._id)) }));
        const noSection = classStudents.filter(s => !s.sectionId || !classSections.some(sec => sameId(sec._id, s.sectionId)));
        if (noSection.length && !pick(sectionId)) unitDefs.push({ section: null, noSection: true, members: noSection });
      } else {
        unitDefs.push({ section: null, members: classStudents });
      }

      for (const def of unitDefs) {
        const off = cal.offDay(targetDate, c._id, def.section?._id || null);
        const rows = def.members.map(s => {
          const rec = off ? null : recByStudent.get(String(s._id));
          return {
            studentId: s._id,
            rollNumber: s.rollNumber || '',
            studentName: `${s.fName || ''} ${s.lName || ''}`.trim(),
            fatherName: s.fatherOrguardian || s.parentOrGuardianName || '',
            gender: s.gender,
            status: off ? STATUS.HOLIDAY : (rec?.status || 'MISSING'),
            isMissing: !off && !rec,
            isHoliday: Boolean(off),
            markedAt: rec ? (rec.markedAt || rec.createdAt) : null,
            markedByName: rec ? (rec.markedByStaffId?.name || rec.markedBy?.name || '—') : '—',
            notes: off ? off.title : (rec ? rec.notes || '' : 'Attendance not recorded'),
          };
        });
        const t = tally(rows.filter(r => !r.isHoliday && !r.isMissing).map(r => r.status));
        const total = rows.length;
        const marked = off ? 0 : rows.filter(r => !r.isMissing).length;
        const status = total === 0 ? 'NO_STUDENTS' : off ? 'HOLIDAY' : marked >= total ? 'COMPLETE' : 'MISSING';
        const pName = c.programId?.name || '';
        const secName = def.section?.name || (def.noSection ? 'No section' : null);
        units.push({
          classId: c._id,
          className: c.name,
          sectionId: def.section?._id || null,
          sectionName: secName,
          programId: c.programId?._id || c.programId || null,
          programName: pName,
          programCode: c.programId?.code || '',
          displayName: [pName, c.name, secName].filter(Boolean).join(' - '),
          totalStudents: total,
          markedStudents: marked,
          missingStudents: status === 'MISSING' ? total - marked : 0,
          presentCount: t.present,
          absentCount: t.absent,
          leaveCount: t.leave,
          shortLeaveCount: t.shortLeave,
          holidayTitle: off?.title || null,
          status,
          isComplete: status === 'COMPLETE',
          isMissing: status === 'MISSING',
          isHoliday: status === 'HOLIDAY',
          isNoStudents: status === 'NO_STUDENTS',
          students: rows,
        });
      }
    }
    return { targetDate, units };
  }

  // Missing Attendance: Level 1 (classes / sections grid)
  async getMissingAttendanceClassesSummary({ programId, date, sessionId }) {
    const { targetDate, units } = await this._missingAttendance({ programId, date, sessionId });
    const list = units.map(({ students, ...u }) => ({ ...u, totalSubjects: 1, markedSubjects: u.isComplete ? 1 : 0, missingSubjects: u.isMissing ? 1 : 0 }));
    return {
      date: targetDate,
      summary: {
        totalUnits: list.length,
        completeUnits: list.filter(u => u.isComplete).length,
        missingUnits: list.filter(u => u.isMissing).length,
        holidayUnits: list.filter(u => u.isHoliday).length,
        noStudentsUnits: list.filter(u => u.isNoStudents).length,
      },
      units: list,
    };
  }

  // Missing Attendance: Level 2 (kept for older screens: one "Daily Attendance" row for a class / section)
  async getMissingAttendanceSubjectsSummary({ classId, sectionId, date, sessionId }) {
    const classDoc = await Class.findById(classId).populate('programId', 'name code').lean();
    if (!classDoc) throw httpError(404, 'Class not found');
    const sec = classDoc.allowSections !== false && sectionId && sectionId !== '*' && sectionId !== 'all' ? sectionId : null;
    const { targetDate, units } = await this._missingAttendance({ classId, sectionId: sec, date, sessionId });
    const total = units.reduce((n, u) => n + u.totalStudents, 0);
    const marked = units.reduce((n, u) => n + u.markedStudents, 0);
    const missing = units.reduce((n, u) => n + u.missingStudents, 0);
    const holiday = units.length > 0 && units.every(u => u.isHoliday || u.isNoStudents) && units.some(u => u.isHoliday);
    const status = total === 0 ? 'NO_STUDENTS' : holiday ? 'HOLIDAY' : missing === 0 ? 'COMPLETE' : 'MISSING';
    return {
      class: { id: classDoc._id, name: classDoc.name },
      section: sec ? { id: sec, name: units[0]?.sectionName || '' } : null,
      program: classDoc.programId ? { id: classDoc.programId._id, name: classDoc.programId.name, code: classDoc.programId.code } : null,
      date: targetDate,
      totalStudents: total,
      isNoStudents: total === 0,
      summary: { totalSubjects: 1, completeSubjects: status === 'COMPLETE' ? 1 : 0, missingSubjects: status === 'MISSING' ? 1 : 0, noStudentsSubjects: total === 0 ? 1 : 0 },
      subjects: [{
        subjectId: 'daily', id: 'daily', subjectName: 'Daily Attendance', name: 'Daily Attendance', subjectCode: 'DAILY', code: 'DAILY',
        creditHours: null, teacherName: 'Class teacher', totalStudents: total, markedStudents: marked, missingStudents: missing,
        status, isComplete: status === 'COMPLETE', isHoliday: status === 'HOLIDAY', isNoStudents: total === 0,
      }],
    };
  }

  // Missing Attendance: Level 3 (student table for one class / section)
  async getMissingAttendanceStudentsSummary({ classId, sectionId, date, sessionId }) {
    const classDoc = await Class.findById(classId).populate('programId', 'name code').lean();
    if (!classDoc) throw httpError(404, 'Class not found');
    const sec = classDoc.allowSections !== false && sectionId && sectionId !== '*' && sectionId !== 'all' ? sectionId : null;
    const { targetDate, units } = await this._missingAttendance({ classId, sectionId: sec, date, sessionId });
    const studentRows = units.flatMap(u => u.students);
    const sum = (k) => units.reduce((n, u) => n + u[k], 0);
    return {
      class: { id: classDoc._id, name: classDoc.name },
      section: sec ? { id: sec, name: units[0]?.sectionName || '' } : null,
      program: classDoc.programId ? { id: classDoc.programId._id, name: classDoc.programId.name, code: classDoc.programId.code } : null,
      subject: { id: 'daily', name: 'Daily Attendance', code: 'DAILY' },
      assignedTeacher: 'Class teacher',
      date: targetDate,
      holidayTitle: units.find(u => u.isHoliday)?.holidayTitle || null,
      summary: {
        totalStudents: studentRows.length,
        markedCount: sum('markedStudents'),
        missingCount: sum('missingStudents'),
        holidayCount: studentRows.filter(r => r.isHoliday).length,
        presentCount: sum('presentCount'),
        absentCount: sum('absentCount'),
        leaveCount: sum('leaveCount'),
        shortLeaveCount: sum('shortLeaveCount'),
      },
      students: studentRows,
    };
  }

  // Missing Attendance: export / print (one row per class / section)
  async getMissingAttendanceExportReport({ programId, classId, sectionId, date, sessionId }) {
    const pick = (v) => v && v !== '*' && v !== 'all' && v !== 'none' && v !== 'undefined';
    const [sesDoc, progDoc] = await Promise.all([
      pick(sessionId) && mongoose.Types.ObjectId.isValid(sessionId) ? AcademicSession.findById(sessionId).select('name').lean() : null,
      pick(programId) && mongoose.Types.ObjectId.isValid(programId) ? Program.findById(programId).select('name').lean() : null,
    ]);
    const { targetDate, units } = await this._missingAttendance({ programId, classId, sectionId, date, sessionId });
    const rows = units.map(u => ({
      programName: u.programName || progDoc?.name || '—',
      className: u.className,
      sectionName: u.sectionName || '',
      subjectName: 'Daily Attendance',
      subjectCode: 'DAILY',
      responsibleTeacher: 'Class teacher',
      status: u.status,
      holidayTitle: u.holidayTitle,
      unmarkedCount: u.missingStudents,
      presentCount: u.presentCount,
      absentCount: u.absentCount,
      leaveCount: u.leaveCount,
      shortLeaveCount: u.shortLeaveCount,
      totalStudents: u.totalStudents,
    }));
    const sum = (k) => rows.reduce((n, r) => n + r[k], 0);
    return {
      date: targetDate,
      programName: progDoc?.name || 'All Programs',
      sessionName: sesDoc?.name || 'All Sessions',
      rows,
      totals: {
        totalUnits: rows.length,
        totalClasses: rows.length,
        totalSubjects: rows.length,
        holidayUnits: rows.filter(r => r.status === 'HOLIDAY').length,
        totalStudents: sum('totalStudents'),
        unmarkedCount: sum('unmarkedCount'),
        presentCount: sum('presentCount'),
        absentCount: sum('absentCount'),
        leaveCount: sum('leaveCount'),
        shortLeaveCount: sum('shortLeaveCount'),
      },
    };
  }
}

module.exports = new AttendanceService();
