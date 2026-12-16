// Bulk marks grid rules: a student gets cells only for the subjects they take in the exam's class
// (student.classSubjects). Nothing is seeded: a cell is saved only when it has a value or is marked absent.
import { extractId } from "@/lib/utils.jsx";
import { savedSubjectsFor } from "@/components/students/studentFormSteps";

/** Set of subject ids the student takes in the class, or null when their subjects are not set. */
export const takenSubjects = (student, classId) => {
  const ids = savedSubjectsFor(student, classId);
  return ids ? new Set(ids) : null;
};

/**
 * Records to save. A cell counts when it is marked absent, has a typed value, or already has a saved mark
 * (re-sent unchanged). Students without a subject list and subjects they do not take are skipped.
 * existingMarkFor(studentId, subjectId) returns the saved mark or undefined.
 */
export const buildBulkMarksRecords = ({ students, examSubjects, classId, marksData, absentees, existingMarkFor, base }) => {
  const records = [];
  students.forEach((student) => {
    const studentId = extractId(student.id || student._id || student);
    const taken = takenSubjects(student, classId);
    if (!studentId || !taken) return;
    examSubjects.forEach((subj) => {
      const subjectId = String(subj.id);
      if (!taken.has(subjectId)) return;
      const existing = existingMarkFor(studentId, subjectId);
      const typedAbsent = absentees[studentId]?.[subjectId];
      const isAbsent = typedAbsent !== undefined ? !!typedAbsent : !!existing?.isAbsent;
      const typed = marksData[studentId]?.[subjectId];
      const hasTyped = typed !== undefined && typed !== "";
      // A saved "absent" turned off with no mark typed is left as it was (it must not become a present 0)
      if (!isAbsent && !hasTyped && existing?.isAbsent) return;
      const value = hasTyped ? typed : existing?.obtainedMarks;
      if (!isAbsent && (value === undefined || value === null || value === "")) return;
      records.push({
        ...base,
        // Each mark keeps its student's own section ("All Sections" used to save every mark with no section)
        sectionId: extractId(student.sectionId) || base?.sectionId || null,
        studentId,
        subjectId,
        subject: subj.name,
        totalMarks: Number(subj.totalMarks) || 100,
        passingMarks: subj.passingMarks !== undefined && subj.passingMarks !== null ? Number(subj.passingMarks) : 0,
        obtainedMarks: isAbsent ? 0 : Number(value) || 0,
        isAbsent,
      });
    });
  });
  return records;
};
