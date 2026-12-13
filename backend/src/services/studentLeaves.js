// Student leaves and the attendance they write. An approved leave puts LEAVE on each working day of its range
// (holidays and class holidays are skipped), tagged with leaveId so it can be told apart and taken back.
const mongoose = require('mongoose');
const { Attendance, Leave, Student } = require('../models');
const { isStudentActive } = require('../utils/studentStatus');
const { isValidDate, datesBetween, loadCalendar, loadSessions } = require('./workingDays');

const LEAVE_TYPES = ['CASUAL', 'SICK', 'ANNUAL'];
const APPROVED_REASON = 'Leave approved';
const httpError = (status, message) => Object.assign(new Error(message), { status, statusCode: status });
const studentLabel = (st) => `${[st.fName, st.lName].filter(Boolean).join(' ')} (${st.rollNumber || 'no roll'})`;

/** Runs fn(session) in one transaction. Without a live connection (unit tests with stubbed models) fn(null). */
async function inTransaction(fn) {
  if (mongoose.connection.readyState !== 1) return fn(null);
  const session = await mongoose.startSession();
  try {
    let out;
    await session.withTransaction(async () => { out = await fn(session); });
    return out;
  } finally {
    await session.endSession();
  }
}

/** Absentee fines for every month the days fall in. Errors are returned so the caller can show them. */
async function resyncFines(studentIds, dates) {
  const months = [...new Set(dates.map(d => d.slice(0, 7)))];
  const ids = [...new Set(studentIds.map(String))];
  if (months.length === 0 || ids.length === 0) return '';
  const feeService = require('./fee.service');
  try {
    for (const month of months) await feeService.syncStudentAbsenteeFineForMonth(ids, `${month}-01`);
    return '';
  } catch (err) {
    console.error('Absentee fine re-sync failed:', err);
    return `Attendance is saved, but absentee fines could not be updated (${err.message}). Open the fee challan to check it.`;
  }
}

/** Working days of the range for this student (holidays and their class holidays left out). */
async function workingDaysFor(student, fromDate, toDate, session = null) {
  const cal = await loadCalendar(fromDate, toDate, { session });
  return datesBetween(fromDate, toDate).filter(d => !cal.offDay(d, student.classId, student.sectionId));
}

/** Checks a new or edited student leave; returns the fields to save. */
async function validateStudentLeave(input, { excludeId = null } = {}) {
  const { studentId, fromDate, toDate } = input;
  const reason = String(input.reason || '').trim();
  const leaveType = String(input.leaveType || 'CASUAL').toUpperCase();
  if (!studentId || !mongoose.Types.ObjectId.isValid(String(studentId))) throw httpError(400, 'Select a student.');
  if (!isValidDate(fromDate) || !isValidDate(toDate)) throw httpError(400, 'Select valid From and To dates.');
  if (fromDate > toDate) throw httpError(400, 'The To date is before the From date.');
  if (!reason) throw httpError(400, 'Enter the reason for the leave.');
  if (!LEAVE_TYPES.includes(leaveType)) throw httpError(400, `Leave type must be one of: ${LEAVE_TYPES.join(', ')}.`);

  const student = await Student.findById(studentId).select('fName lName rollNumber classId sectionId sessionId status passedOut').lean();
  if (!student) throw httpError(404, 'Student not found.');
  if (!isStudentActive(student)) throw httpError(400, `${studentLabel(student)} is not an active student (${student.status || 'inactive'}).`);

  const overlap = await Leave.findOne({
    applicantType: 'STUDENT',
    studentId,
    status: { $in: ['PENDING', 'APPROVED'] },
    fromDate: { $lte: toDate },
    toDate: { $gte: fromDate },
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
  }).lean();
  if (overlap) {
    throw httpError(400, `${studentLabel(student)} already has a ${overlap.status.toLowerCase()} leave from ${overlap.fromDate} to ${overlap.toDate}.`);
  }

  const days = (await workingDaysFor(student, fromDate, toDate)).length;
  if (days === 0) throw httpError(400, 'Every day in this range is a holiday. No leave is needed.');
  return { applicantType: 'STUDENT', studentId, fromDate, toDate, reason, leaveType, days, month: fromDate.slice(0, 7), student };
}

const latestFirst = (a, b) => new Date(b.markedAt || 0) - new Date(a.markedAt || 0);

/**
 * Writes LEAVE on the leave's working days. A different saved marking is replaced and the change is logged in
 * correctionAudit; old duplicates of the day are removed. fillOnly: only days with no record (used when a holiday
 * is removed). Returns the dates written.
 */
async function writeLeaveDays(leave, student, user, { session = null, fillOnly = false } = {}) {
  const days = await workingDaysFor(student, leave.fromDate, leave.toDate, session);
  if (days.length === 0) return [];
  const existing = await Attendance.find({ studentId: student._id, date: { $in: days }, role: 'STUDENT' }, null, { session }).lean();
  const { sessionOn } = await loadSessions({ session });
  const byDate = new Map();
  for (const r of existing.sort(latestFirst)) {
    if (!byDate.has(r.date)) byDate.set(r.date, []);
    byDate.get(r.date).push(r);
  }

  const written = [];
  for (const date of days) {
    const [prior, ...dupes] = byDate.get(date) || [];
    if (prior && fillOnly) continue;
    if (dupes.length > 0) await Attendance.deleteMany({ _id: { $in: dupes.map(d => d._id) } }, { session });
    if (prior && prior.status === 'LEAVE' && String(prior.leaveId) === String(leave._id)) continue;

    const update = {
      $set: {
        studentId: student._id, date, role: 'STUDENT',
        classId: student.classId || null, sectionId: student.sectionId || null, sessionId: sessionOn(date),
        status: 'LEAVE', leaveType: leave.leaveType || 'CASUAL', notes: leave.reason || 'Approved leave',
        leaveId: leave._id, markedBy: user?.id || null, markedAt: new Date(),
      },
    };
    if (prior) {
      update.$push = {
        correctionAudit: {
          previousStatus: prior.status || '', newStatus: 'LEAVE', reason: APPROVED_REASON,
          correctedBy: user?.id || null, correctedByName: user?.name || '', correctedAt: new Date(),
        },
      };
    }
    await Attendance.updateOne(prior ? { _id: prior._id } : { studentId: student._id, date, role: 'STUDENT' }, update, { upsert: true, session });
    written.push(date);
  }
  return written;
}

/**
 * Takes back a leave's days: a day that had a marking before the approval gets that marking back, the rest are
 * removed (the day is unmarked again). Returns the dates changed.
 */
async function removeLeaveDays(leave, user, { session = null } = {}) {
  const records = await Attendance.find({ leaveId: leave._id, role: 'STUDENT' }, null, { session }).lean();
  for (const r of records) {
    const approval = [...(r.correctionAudit || [])].reverse().find(a => a.reason === APPROVED_REASON);
    if (approval?.previousStatus) {
      await Attendance.updateOne({ _id: r._id }, {
        $set: { status: approval.previousStatus, leaveType: null, notes: '', leaveId: null, markedAt: new Date() },
        $push: {
          correctionAudit: {
            previousStatus: 'LEAVE', newStatus: approval.previousStatus, reason: 'Leave cancelled',
            correctedBy: user?.id || null, correctedByName: user?.name || '', correctedAt: new Date(),
          },
        },
      }, { session });
    } else {
      await Attendance.deleteOne({ _id: r._id }, { session });
    }
  }
  return records.map(r => r.date);
}

/** After a holiday or class holiday is removed: approved leaves get their LEAVE back on the days now open. */
async function reapplyApprovedLeaves({ fromDate, toDate, classId = null, sectionId = null }, user) {
  const leaves = await Leave.find({ applicantType: 'STUDENT', status: 'APPROVED', fromDate: { $lte: toDate }, toDate: { $gte: fromDate } }).lean();
  const touched = [];
  for (const leave of leaves) {
    const student = await Student.findById(leave.studentId).select('classId sectionId sessionId status passedOut').lean();
    if (!student || !isStudentActive(student)) continue;
    if (classId && String(student.classId) !== String(classId)) continue;
    if (sectionId && String(student.sectionId) !== String(sectionId)) continue;
    const dates = await inTransaction(session => writeLeaveDays(leave, student, user, { session, fillOnly: true }));
    if (dates.length) touched.push({ studentId: student._id, dates });
  }
  return touched;
}

module.exports = {
  LEAVE_TYPES, httpError, inTransaction, resyncFines, workingDaysFor, validateStudentLeave,
  writeLeaveDays, removeLeaveDays, reapplyApprovedLeaves,
};
