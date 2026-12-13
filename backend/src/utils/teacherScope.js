// What a teacher may see and change, from their teacher mappings. A scope of null means "no limit" (the user
// holds the module permission); otherwise it is the list of the teacher's mappings:
//   class teacher   { mappingType: 'CLASS', isClassTeacher: true, classId, sectionId? }
//   subject teacher { mappingType: 'SUBJECT', classId, sectionId?, subjectId }
// A mapping without a section covers the whole class.
const idOf = (v) => (v == null ? null : String(v._id || v));
const same = (a, b) => idOf(a) !== null && idOf(a) === idOf(b);

const coversSection = (m, classId, sectionId) =>
  same(m.classId, classId) && (!m.sectionId || same(m.sectionId, sectionId));

/** Attendance: class teacher of the class (or of that section). */
const canMarkAttendance = (scope, classId, sectionId) =>
  scope === null || scope.some(m => m.isClassTeacher && coversSection(m, classId, sectionId));

/** Marks entry: teaches this subject in the class (or in that section). */
const canEnterMarks = (scope, classId, sectionId, subjectId) =>
  scope === null || scope.some(m => m.mappingType === 'SUBJECT' && same(m.subjectId, subjectId) && coversSection(m, classId, sectionId));

/** Reading marks: the subject teacher, or the class teacher of that class / section. */
const canSeeMarks = (scope, classId, sectionId, subjectId) =>
  canEnterMarks(scope, classId, sectionId, subjectId) || canMarkAttendance(scope, classId, sectionId);

/** Mongo condition for the students a teacher may list (any mapping of theirs), or null for no limit. */
const studentFilter = (scope) => {
  if (scope === null) return null;
  if (scope.length === 0) return { _id: { $in: [] } };
  return { $or: scope.map(m => (m.sectionId ? { classId: m.classId, sectionId: m.sectionId } : { classId: m.classId })) };
};

const forbidden = (message) => Object.assign(new Error(message), { status: 403, statusCode: 403 });

module.exports = { coversSection, canMarkAttendance, canEnterMarks, canSeeMarks, studentFilter, forbidden };
