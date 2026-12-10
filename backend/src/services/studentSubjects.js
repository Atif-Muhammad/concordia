/**
 * The subjects each student takes. One shared rule set for the student form, promotion, marks entry, results and
 * every examination report: a mark only counts when its subject is in the student's list for the exam's class.
 * There is no fallback to "all class subjects": a student without a list for a class is an error to fix.
 */
const mongoose = require('mongoose');
const { SubjectClassMapping } = require('../models');

const idOf = (v) => (v?._id ? String(v._id) : (v ? String(v) : ''));

const badRequest = (message) => Object.assign(new Error(message), { status: 400, statusCode: 400 });

/** The class's mapped subjects (Academics > S-Class): exact session mapping first, else the class's mapping. */
async function getClassSubjects(classId, sessionId) {
  if (!classId || !mongoose.Types.ObjectId.isValid(idOf(classId))) return [];
  const filter = { classId: idOf(classId) };
  const sess = idOf(sessionId);
  const hasSession = sess && mongoose.Types.ObjectId.isValid(sess);
  if (hasSession) filter.$or = [{ sessionId: sess }, { sessionId: null }, { sessionId: { $exists: false } }];
  const scms = await SubjectClassMapping.find(filter)
    .populate('subjects.subjectId', 'name code')
    .populate('subjectIds', 'name code')
    .lean();
  if (!scms || scms.length === 0) return [];
  const scm = (hasSession && scms.find(s => s.sessionId && String(s.sessionId) === sess)) || scms[0];
  const entries = Array.isArray(scm.subjects) && scm.subjects.length > 0
    ? scm.subjects.map(e => ({ sub: e.subjectId, creditHours: e.creditHours ?? null, isOptional: Boolean(e.isOptional) }))
    : (scm.subjectIds || []).map(sub => ({ sub, creditHours: null, isOptional: false }));
  return entries
    .filter(e => e.sub)
    .map(e => ({
      subjectId: idOf(e.sub),
      name: e.sub?.name || '',
      code: e.sub?.code || '',
      creditHours: e.creditHours,
      isOptional: e.isOptional,
    }));
}

/** Checks a picked list against the class mapping; returns the cleaned ids. Throws 400 with the reason. */
async function validateSubjectSelection(classId, sessionId, subjectIds) {
  const mapped = await getClassSubjects(classId, sessionId);
  if (mapped.length === 0) throw badRequest('This class has no subjects mapped. Map them in Academics > S-Class first.');
  const picked = [...new Set((Array.isArray(subjectIds) ? subjectIds : []).map(idOf).filter(Boolean))];
  if (picked.length === 0) throw badRequest('Select at least one subject for the student.');
  const byId = new Map(mapped.map(s => [s.subjectId, s]));
  const foreign = picked.filter(id => !byId.has(id));
  if (foreign.length > 0) throw badRequest('Some selected subjects are not mapped to this class.');
  const missing = mapped.filter(s => !s.isOptional && !picked.includes(s.subjectId));
  if (missing.length > 0) {
    throw badRequest(`Compulsory subjects missing: ${missing.map(s => s.name || s.subjectId).join(', ')}.`);
  }
  return picked;
}

/** Adds or replaces the student's list for one class (works on a document or a plain object). */
function setClassSubjects(student, classId, subjectIds) {
  const cId = idOf(classId);
  const rest = (student.classSubjects || []).filter(e => idOf(e.classId) !== cId);
  student.classSubjects = [...rest, { classId: cId, subjectIds: subjectIds.map(String) }];
  return student;
}

/** The student's list for a class, or null when none is set. */
function subjectsForClass(student, classId) {
  const cId = idOf(classId);
  const entry = (student?.classSubjects || []).find(e => idOf(e.classId) === cId);
  return entry ? new Set((entry.subjectIds || []).map(idOf)) : null;
}

const studentLabel = (st) => {
  const name = [st?.fName, st?.lName].filter(Boolean).join(' ').trim();
  return [name || 'Student', st?.rollNumber ? `(${st.rollNumber})` : ''].filter(Boolean).join(' ');
};

/** The student's subjects for a class; throws 400 naming the student when none are set (no fallback). */
function enrolledSet(student, classId) {
  const set = subjectsForClass(student, classId);
  if (set) return set;
  throw badRequest(`Subjects are not set for ${studentLabel(student)} in this class. Set them in Students > Edit > Academic.`);
}

/** Only the marks of subjects the student takes in that class. */
function onlyEnrolled(marks, student, classId) {
  const set = enrolledSet(student, classId);
  return (marks || []).filter(m => set.has(idOf(m.subjectId)));
}

module.exports = {
  getClassSubjects,
  validateSubjectSelection,
  setClassSubjects,
  subjectsForClass,
  enrolledSet,
  onlyEnrolled,
  studentLabel,
  badRequest,
};
