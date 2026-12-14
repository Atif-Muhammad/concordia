// Student form steps and the subject-selection rules shared by the student form and the promote / rejoin dialog.

export const STUDENT_FORM_STEPS = ["Personal", "Academic", "Fee", "Documents"];

// Captions under each step in the side stepper
export const STUDENT_FORM_STEP_META = [
  { label: "Personal", caption: "Name, family and contact" },
  { label: "Academic", caption: "Class and subjects" },
  { label: "Fee", caption: "Instalment plan" },
  { label: "Documents", caption: "Check and confirm" },
];

// Which step shows each validated field (feePlan is reported under the Class field)
const STEP_FIELDS = {
  1: ["photo", "fName", "lName", "fatherOrguardian", "parentOrGuardianEmail", "parentOrGuardianPhone", "parentCNIC", "studentCnic", "gender", "religion", "dob", "address"],
  2: ["sessionId", "programId", "classId", "sectionId", "rollNumber", "admissionDate", "feePlan", "previousBoardName", "previousBoardRollNumber", "obtainedMarks", "totalMarks", "subjectIds"],
  3: ["tuitionFee", "numberOfInstallments", "lateFeeFine", "installments"],
};

export const FIELD_STEP = Object.fromEntries(
  Object.entries(STEP_FIELDS).flatMap(([step, fields]) => fields.map((f) => [f, Number(step)]))
);

/** The errors shown on one step (Next checks only these). */
export const errorsForStep = (errors, step) =>
  Object.fromEntries(Object.entries(errors).filter(([field]) => FIELD_STEP[field] === step));

/** The first step that has an error (Submit jumps there). */
export const firstErrorStep = (errors) => Math.min(...Object.keys(errors).map((field) => FIELD_STEP[field]));

/** New selection for a class: every compulsory subject; optional ones are left for the user to pick. */
export const defaultSubjectSelection = (subjects) =>
  subjects.filter((s) => !s.isOptional).map((s) => String(s.id));

/** The student's saved subject ids for a class, or null when none are saved. */
export const savedSubjectsFor = (student, classId) => {
  const entry = (student?.classSubjects || []).find((e) => String(e.classId?._id || e.classId) === String(classId));
  return entry ? (entry.subjectIds || []).map((id) => String(id?._id || id)) : null;
};

/** Toggles an optional subject; compulsory subjects cannot be removed. */
export const toggleSubject = (selected, subject) => {
  const id = String(subject.id);
  if (!subject.isOptional) return selected.includes(id) ? selected : [...selected, id];
  return selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id];
};

/** Error for a selection, or "" when valid. */
export const subjectSelectionError = (subjects, selected) => {
  if (subjects.length === 0) return "This class has no subjects mapped. Map them in Academics > S-Class first.";
  if (!selected || selected.length === 0) return "Select at least one subject.";
  const missing = subjects.filter((s) => !s.isOptional && !selected.includes(String(s.id)));
  return missing.length ? `Compulsory subjects missing: ${missing.map((s) => s.name).join(", ")}.` : "";
};

/**
 * An installment that is already billed (its challan exists, it was carried as arrears, or money is on it).
 * A fee or scholarship change never touches it: only the not-generated installments change.
 * Mirrors backend services/studentInstallmentPlan.js (hasChallan comes from there).
 */
export const isLockedInstallment = (inst) => Boolean(
    inst?.hasChallan ||
    inst?.challanGenerated ||
    (Number(inst?.paidAmount) || 0) > 0 ||
    ["PARTIAL", "SETTLED", "SUPERSEDED"].includes(String(inst?.status || "").toUpperCase())
);

/** Planned tuition already fixed on billed installments. */
export const lockedInstallmentsTotal = (installments) =>
    (installments || []).reduce((sum, inst) => sum + (isLockedInstallment(inst) ? Number(inst.amount) || 0 : 0), 0);
