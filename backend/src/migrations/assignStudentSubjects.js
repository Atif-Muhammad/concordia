/**
 * Gives every student the list of subjects they take, one entry per class (student.classSubjects), and removes
 * exam marks for subjects they do not take.
 *
 * Before this change every class subject applied to every student, and the bulk marks grid saved a 0 for every
 * student in every scheduled subject — so students have marks in both Islamiyat and Ethics, which lowers their
 * percentage.
 *
 * 1. Subject-Class Mapping: Islamiyat and Ethics become Optional subjects (name match, case-insensitive).
 * 2. Each student gets a list for their current class and for every class they have exam marks in (an existing
 *    list is kept): the class's compulsory subjects, plus Islamiyat when religion is Islam or blank, else Ethics.
 *    Any other optional subject is not picked (listed so staff can set it by hand).
 * 3. Exam marks for subjects outside the student's list for the exam's class are deleted.
 * 4. Results are regenerated for every exam with marks.
 *
 * Dry run by default (prints what would change); --apply writes. --uri <mongo uri> overrides MONGO_URI.
 *   node src/migrations/assignStudentSubjects.js
 *   node src/migrations/assignStudentSubjects.js --apply
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env'), quiet: true });
const mongoose = require('mongoose');

const OPTIONAL_NAMES = ['islamiyat', 'ethics'];
const norm = (v) => String(v || '').trim().toLowerCase();
const idOf = (v) => (v?._id ? String(v._id) : (v ? String(v) : ''));

async function main() {
  const apply = process.argv.includes('--apply');
  const uriIdx = process.argv.indexOf('--uri');
  const uri = uriIdx > -1 ? process.argv[uriIdx + 1] : (process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/concordia_erp');
  await mongoose.connect(uri);
  const { Student, SubjectClassMapping, Subject, Exam, ExamMarks, Class, Program } = require('../models');
  console.log(`Database: ${mongoose.connection.db.databaseName}${apply ? '' : ' (dry run)'}`);

  const [subjects, scms, classes, exams, students, marks, programs] = await Promise.all([
    Subject.find().select('name').lean(),
    SubjectClassMapping.find().lean(),
    Class.find().select('name programId').lean(),
    Exam.find().select('examName classId sessionId').lean(),
    Student.find().select('fName lName rollNumber religion classId sessionId classSubjects').lean(),
    ExamMarks.find().select('examId studentId subjectId').lean(),
    Program.find().select('name').lean(),
  ]);
  const subjectName = new Map(subjects.map(s => [String(s._id), s.name]));
  const programName = new Map(programs.map(p => [String(p._id), p.name]));
  const className = new Map(classes.map(c => [String(c._id), [programName.get(idOf(c.programId)), c.name].filter(Boolean).join(' ')]));
  const isOptionalName = (sid) => OPTIONAL_NAMES.includes(norm(subjectName.get(sid)));

  // 1. Optional flag on the mapping (entries from subjects[], or subjectIds[] on old mappings)
  const scmUpdates = [];
  for (const scm of scms) {
    const entries = (scm.subjects && scm.subjects.length > 0)
      ? scm.subjects.map(e => ({ subjectId: idOf(e.subjectId), creditHours: e.creditHours ?? null, isOptional: Boolean(e.isOptional) }))
      : (scm.subjectIds || []).map(id => ({ subjectId: idOf(id), creditHours: null, isOptional: false }));
    const next = entries.map(e => ({ ...e, isOptional: e.isOptional || isOptionalName(e.subjectId) }));
    scm.resolved = next;
    const changed = next.filter((e, i) => e.isOptional !== entries[i].isOptional || !(scm.subjects && scm.subjects.length));
    if (changed.length > 0) {
      scmUpdates.push({ updateOne: { filter: { _id: scm._id }, update: { $set: { subjects: next, subjectIds: next.map(e => e.subjectId) } }, timestamps: false } });
      console.log(`  Mapping ${className.get(idOf(scm.classId)) || idOf(scm.classId)}: optional -> ${next.filter(e => e.isOptional).map(e => subjectName.get(e.subjectId)).join(', ') || 'none'}`);
    }
  }
  console.log(`Subject-Class Mappings: ${scms.length}; to change: ${scmUpdates.length}`);

  // The class's mapping, same choice as getClassSubjects: exact session first, else the class's first mapping
  const mappingFor = (classId, sessionId) => {
    const list = scms.filter(s => idOf(s.classId) === classId && (!s.sessionId || !sessionId || idOf(s.sessionId) === sessionId));
    return (sessionId && list.find(s => s.sessionId && idOf(s.sessionId) === sessionId)) || list[0] || null;
  };

  // 2. Student lists
  const examById = new Map(exams.map(e => [String(e._id), e]));
  const classesWithMarks = new Map(); // studentId -> Map(classId -> sessionId)
  for (const m of marks) {
    const ex = examById.get(idOf(m.examId));
    if (!ex) continue;
    const sId = idOf(m.studentId);
    if (!classesWithMarks.has(sId)) classesWithMarks.set(sId, new Map());
    classesWithMarks.get(sId).set(idOf(ex.classId), idOf(ex.sessionId));
  }

  const studentUpdates = [];
  const listsByStudent = new Map();
  const noMapping = [];
  const otherOptional = new Map();
  const perClass = new Map();
  for (const st of students) {
    const lists = new Map((st.classSubjects || []).map(e => [idOf(e.classId), new Set((e.subjectIds || []).map(idOf))]));
    const wanted = new Map(classesWithMarks.get(String(st._id)) || []);
    if (st.classId) wanted.set(idOf(st.classId), idOf(st.sessionId));
    let added = false;
    const muslim = ['', 'islam'].includes(norm(st.religion));
    for (const [classId, sessionId] of wanted) {
      if (lists.has(classId)) continue;
      const scm = mappingFor(classId, sessionId);
      if (!scm || scm.resolved.length === 0) { noMapping.push(`${st.rollNumber} (${className.get(classId) || classId})`); continue; }
      const picked = scm.resolved.filter(e => {
        if (!e.isOptional) return true;
        const n = norm(subjectName.get(e.subjectId));
        if (n === 'islamiyat') return muslim;
        if (n === 'ethics') return !muslim;
        otherOptional.set(subjectName.get(e.subjectId), (otherOptional.get(subjectName.get(e.subjectId)) || 0) + 1);
        return false;
      }).map(e => e.subjectId);
      lists.set(classId, new Set(picked));
      added = true;
      const label = className.get(classId) || classId;
      perClass.set(label, (perClass.get(label) || 0) + 1);
    }
    listsByStudent.set(String(st._id), lists);
    if (added) {
      const classSubjects = [...lists.entries()].map(([classId, set]) => ({ classId, subjectIds: [...set] }));
      studentUpdates.push({ updateOne: { filter: { _id: st._id }, update: { $set: { classSubjects } }, timestamps: false } });
    }
  }
  console.log(`Students: ${students.length}; to get subject lists: ${studentUpdates.length}`);
  [...perClass.entries()].sort().forEach(([c, n]) => console.log(`  ${c}: ${n} list(s)`));
  if (otherOptional.size) console.log(`  Other optional subjects not picked (set by hand): ${[...otherOptional.entries()].map(([n, c]) => `${n} x${c}`).join(', ')}`);
  if (noMapping.length) console.log(`  No subjects mapped for the class, so no list (map the class, then rerun): ${noMapping.slice(0, 10).join(', ')}${noMapping.length > 10 ? ` +${noMapping.length - 10} more` : ''}`);

  // 3. Marks for subjects the student does not take
  const stray = [];
  const strayBy = new Map();
  const unknown = [];
  for (const m of marks) {
    const ex = examById.get(idOf(m.examId));
    if (!ex) continue;
    const list = listsByStudent.get(idOf(m.studentId))?.get(idOf(ex.classId));
    if (!list) { unknown.push(m._id); continue; }
    if (list.has(idOf(m.subjectId))) continue;
    stray.push(m._id);
    const key = `${className.get(idOf(ex.classId)) || idOf(ex.classId)} / ${subjectName.get(idOf(m.subjectId)) || idOf(m.subjectId)}`;
    strayBy.set(key, (strayBy.get(key) || 0) + 1);
  }
  console.log(`Exam marks: ${marks.length}; for subjects not taken (to delete): ${stray.length}`);
  [...strayBy.entries()].sort().forEach(([k, n]) => console.log(`  ${k}: ${n}`));
  if (unknown.length) console.log(`  Marks of students without a list for that class (kept): ${unknown.length}`);

  if (!apply) {
    console.log('Dry run — nothing written. Run again with --apply to make these changes.');
    await mongoose.disconnect();
    return;
  }

  if (scmUpdates.length) await SubjectClassMapping.bulkWrite(scmUpdates);
  if (studentUpdates.length) await Student.bulkWrite(studentUpdates);
  if (stray.length) await ExamMarks.deleteMany({ _id: { $in: stray } });
  console.log(`Applied: ${scmUpdates.length} mapping(s), ${studentUpdates.length} student(s), ${stray.length} mark(s) deleted.`);

  // 4. Results again, from the remaining marks
  const examinationService = require('../services/examination.service');
  const examIds = [...new Set(marks.map(m => idOf(m.examId)))].filter(id => examById.has(id));
  for (const id of examIds) await examinationService.generateResults(id, idOf(examById.get(id).classId));
  console.log(`Results regenerated for ${examIds.length} exam(s).`);
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
