// The students of an attendance report and their records, shared by the class reports and the report templates.
const { Attendance, Student, Class, Section, TeacherMapping, Staff, User } = require('../models');
const { ACTIVE_STUDENT_FILTER } = require('../utils/studentStatus');
const { applyMultiIdFilter, toObjectIds } = require('../utils/filterHelpers');

const idOf = (v) => (v && typeof v === 'object' ? String(v._id || v.id || '') : String(v || ''));
const populateStudent = (q) => q
  .populate('programId', 'name code')
  .populate('classId', 'name allowSections')
  .populate('sectionId', 'name');
const byRoll = (a, b) => String(a.rollNumber || '').localeCompare(String(b.rollNumber || ''), undefined, { numeric: true });

/**
 * filters: { studentId, programId, classId, sectionId, sessionId } — each one id or comma-separated ids, all optional.
 *
 * A record counts for the class it was marked in (its own classId / sectionId). With a class or section filter, a
 * student who moved shows their old days under the old class (flagged movedOut) and only their new days under the new
 * class. Each student gets reportClassId / reportSectionId: the class the report places them in, used for off days.
 * With a session filter, only records linked to that session count.
 */
async function loadStudentsAndRecords(filters, from, to) {
  const studentFilter = { ...ACTIVE_STUDENT_FILTER };
  applyMultiIdFilter(studentFilter, '_id', filters.studentId);
  applyMultiIdFilter(studentFilter, 'programId', filters.programId);
  applyMultiIdFilter(studentFilter, 'classId', filters.classId);
  applyMultiIdFilter(studentFilter, 'sectionId', filters.sectionId);
  // In the session now, or was in it before (promoted students keep it in academicRecords)
  const sessionIds = toObjectIds(filters.sessionId);
  const inSession = sessionIds.length ? { $or: [{ sessionId: { $in: sessionIds } }, { 'academicRecords.sessionId': { $in: sessionIds } }] } : {};
  Object.assign(studentFilter, inSession);
  const current = (await populateStudent(Student.find(studentFilter)).lean()).sort(byRoll);

  const recFilter = { role: 'STUDENT', date: { $gte: from, $lte: to } };
  applyMultiIdFilter(recFilter, 'sessionId', filters.sessionId);
  const classIds = applyMultiIdFilter(recFilter, 'classId', filters.classId);
  const sectionIds = applyMultiIdFilter(recFilter, 'sectionId', filters.sectionId);
  const place = (s, classId, sectionId) => ({ ...s, reportClassId: idOf(classId), reportSectionId: idOf(sectionId) || null });

  if (classIds.length === 0 && sectionIds.length === 0) {
    if (current.length === 0) return { students: [], records: [] };
    recFilter.studentId = { $in: current.map(s => s._id) };
    const records = await Attendance.find(recFilter).lean();
    return { students: current.map(s => place(s, s.classId, s.sectionId)), records };
  }

  const records = await Attendance.find(recFilter).lean();
  const known = new Set(current.map(s => String(s._id)));
  const movedIds = [...new Set(records.map(r => String(r.studentId)))].filter(id => !known.has(id));
  let moved = [];
  if (movedIds.length) {
    const movedFilter = { _id: { $in: toObjectIds(movedIds) }, ...ACTIVE_STUDENT_FILTER };
    applyMultiIdFilter(movedFilter, 'programId', filters.programId);
    Object.assign(movedFilter, inSession);
    moved = await populateStudent(Student.find(movedFilter)).lean();
  }
  const latest = new Map();
  for (const r of records) {
    const k = String(r.studentId);
    if (!latest.has(k) || r.date > latest.get(k).date) latest.set(k, r);
  }
  const students = [
    ...current.map(s => place(s, s.classId, s.sectionId)),
    ...moved.map(s => ({ ...place(s, latest.get(String(s._id)).classId, latest.get(String(s._id)).sectionId), movedOut: true })),
  ].sort(byRoll);
  const ids = new Set(students.map(s => String(s._id)));
  return { students, records: records.filter(r => ids.has(String(r.studentId))) };
}

/** Class / section names for students placed by their records (movedOut). */
async function placedNames(students) {
  const moved = students.filter(s => s.movedOut);
  if (moved.length === 0) return { className: () => null, sectionName: () => null };
  const [classes, sections] = await Promise.all([
    Class.find({ _id: { $in: toObjectIds(moved.map(s => s.reportClassId)) } }).select('name').lean(),
    Section.find({ _id: { $in: toObjectIds(moved.map(s => s.reportSectionId).filter(Boolean)) } }).select('name').lean(),
  ]);
  const cn = new Map(classes.map(c => [String(c._id), c.name]));
  const sn = new Map(sections.map(c => [String(c._id), c.name]));
  return { className: (s) => cn.get(s.reportClassId) || null, sectionName: (s) => sn.get(s.reportSectionId) || null };
}

/** studentId -> date -> record (one record per student per day; the latest marking if an old duplicate remains). */
function recordsByStudentDate(records) {
  const map = new Map();
  for (const r of records) {
    const sId = idOf(r.studentId);
    const dStr = String(r.date || '').slice(0, 10);
    if (!dStr) continue;
    if (!map.has(sId)) map.set(sId, new Map());
    const prev = map.get(sId).get(dStr);
    if (!prev || new Date(r.markedAt || 0) > new Date(prev.markedAt || 0)) map.get(sId).set(dStr, r);
  }
  return map;
}

/**
 * Class teachers by class / section: classTeacherOf(classId, sectionId) gives the names of the class teachers mapped
 * to that section, or to the whole class (mapping with no section). Empty string when none is mapped.
 */
async function loadClassTeachers(classIds) {
  const ids = toObjectIds([...new Set(classIds.filter(Boolean).map(String))]);
  if (ids.length === 0) return () => '';
  const maps = await TeacherMapping.find({ classId: { $in: ids }, mappingType: 'CLASS', isClassTeacher: true })
    .populate('teacherId', 'name').lean();
  return (classId, sectionId) => [...new Set(maps
    .filter(m => String(m.classId) === String(classId) && (!m.sectionId || (sectionId && String(m.sectionId) === String(sectionId))))
    .map(m => m.teacherId?.name)
    .filter(Boolean))].join(', ');
}

/** markedByName(record): the staff member who marked the day, else the user account; '' when not recorded. */
async function loadMarkerNames(records) {
  const staffIds = toObjectIds([...new Set(records.map(r => r.markedByStaffId).filter(Boolean).map(String))]);
  const userIds = toObjectIds([...new Set(records.map(r => r.markedBy).filter(Boolean).map(String))]);
  const [staff, users] = await Promise.all([
    staffIds.length ? Staff.find({ _id: { $in: staffIds } }).select('name').lean() : [],
    userIds.length ? User.find({ _id: { $in: userIds } }).select('name').lean() : [],
  ]);
  const sn = new Map(staff.map(x => [String(x._id), x.name]));
  const un = new Map(users.map(x => [String(x._id), x.name]));
  return (r) => sn.get(String(r.markedByStaffId)) || un.get(String(r.markedBy)) || '';
}

module.exports = { loadStudentsAndRecords, placedNames, recordsByStudentDate, loadClassTeachers, loadMarkerNames };
