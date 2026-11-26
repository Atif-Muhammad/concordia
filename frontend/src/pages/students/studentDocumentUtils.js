/**
 * Single source of truth for student required documents by program academic level.
 *
 * Rules:
 * - Intermediate Level (INTERMEDIATE):
 *     1. Student CNIC / Form-B (formB)
 *     2. Father / Guardian CNIC (fatherCnic)
 *     3. 10th DMC (dmcMatric)
 *     4. 4 Passport Size Pictures (pictures)
 *     5. Affidavit (affidavit)
 *     6. Migration (if from other board) (migration)
 *
 * - Undergraduate Level (UNDERGRADUATE):
 *     Same as intermediate level with addition of FSC DMC (dmcIntermediate):
 *     1. Student CNIC / Form-B (formB)
 *     2. Father / Guardian CNIC (fatherCnic)
 *     3. 10th DMC (dmcMatric)
 *     4. FSC DMC (dmcIntermediate)
 *     5. 4 Passport Size Pictures (pictures)
 *     6. Affidavit (affidavit)
 *     7. Migration (if from other board) (migration)
 *
 * - Other Levels (DIPLOMA, COACHING, SHORT_COURSE, or default):
 *     1. Student CNIC / Form-B (formB)
 *     2. Father / Guardian CNIC (fatherCnic)
 *     3. 4 Passport Size Pictures (pictures)
 */

export const normalizeProgramLevel = (level, programName = "") => {
  const normLevel = String(level || "").trim().toUpperCase();
  if (normLevel === "UNDERGRADUATE" || normLevel.includes("UNDERGRAD") || normLevel === "BS") {
    return "UNDERGRADUATE";
  }
  if (
    normLevel === "INTERMEDIATE" ||
    normLevel.includes("INTER") ||
    normLevel === "HSSC" ||
    normLevel === "FSC" ||
    normLevel === "FA" ||
    normLevel === "ICS" ||
    normLevel === "ICOM"
  ) {
    return "INTERMEDIATE";
  }

  // Fallback to inspecting program name if level is not set explicitly
  const normName = String(programName || "").trim().toUpperCase();
  if (
    normName.includes("BS ") ||
    normName.startsWith("BS") ||
    normName.includes("UNDERGRADUATE") ||
    normName.includes("BACHELOR")
  ) {
    return "UNDERGRADUATE";
  }
  if (
    normName.includes("FSC") ||
    normName.includes("F.SC") ||
    normName.includes("FA ") ||
    normName.includes("F.A") ||
    normName.includes("ICS") ||
    normName.includes("I.C.S") ||
    normName.includes("ICOM") ||
    normName.includes("I.COM") ||
    normName.includes("INTERMEDIATE") ||
    normName.includes("HSSC")
  ) {
    return "INTERMEDIATE";
  }

  return normLevel || "OTHER";
};

export const INTERMEDIATE_DOCUMENTS = [
  {
    key: "formB",
    label: "Student CNIC / Form-B",
    requirement: "Mandatory",
    aliases: ["formB", "studentCnic", "cnic", "form-B", "bForm", "b_form", "B Form", "Form B", "Form B / Domicile", "form_b", "student_cnic"],
  },
  {
    key: "fatherCnic",
    label: "Father / Guardian CNIC",
    requirement: "Mandatory",
    aliases: ["fatherCnic", "father_cnic", "guardianCnic", "Father CNIC", "Father / Guardian CNIC Copy", "fatherOrGuardianCnic", "guardian_cnic", "parentCNIC"],
  },
  {
    key: "dmcMatric",
    label: "10th DMC",
    requirement: "Mandatory",
    aliases: ["dmcMatric", "matricDmc", "matric", "DMC Matric", "Matric DMC", "10th dmc", "10th DMC", "dmc_matric"],
  },
  {
    key: "pictures",
    label: "4 Passport Size Pictures",
    requirement: "Mandatory",
    aliases: ["pictures", "photos", "photo", "4 Photos", "4 Passport Size Pictures", "4 Passport Size Photographs"],
  },
  {
    key: "affidavit",
    label: "Affidavit",
    requirement: "Optional",
    aliases: ["affidavit", "Affidavit", "characterCertificate", "Character Certificate / Affidavit"],
  },
  {
    key: "migration",
    label: "Migration (if from other board)",
    requirement: "Optional",
    aliases: ["migration", "migrationCertificate", "Migration", "Migration (if from other board)", "Migration / NOC Certificate"],
  },
];

export const UNDERGRADUATE_DOCUMENTS = [
  {
    key: "formB",
    label: "Student CNIC / Form-B",
    requirement: "Mandatory",
    aliases: ["formB", "studentCnic", "cnic", "form-B", "bForm", "b_form", "B Form", "Form B", "Form B / Domicile", "form_b", "student_cnic"],
  },
  {
    key: "fatherCnic",
    label: "Father / Guardian CNIC",
    requirement: "Mandatory",
    aliases: ["fatherCnic", "father_cnic", "guardianCnic", "Father CNIC", "Father / Guardian CNIC Copy", "fatherOrGuardianCnic", "guardian_cnic", "parentCNIC"],
  },
  {
    key: "dmcMatric",
    label: "10th DMC",
    requirement: "Mandatory",
    aliases: ["dmcMatric", "matricDmc", "matric", "DMC Matric", "Matric DMC", "10th dmc", "10th DMC", "dmc_matric"],
  },
  {
    key: "dmcIntermediate",
    label: "FSC DMC",
    requirement: "Mandatory",
    aliases: ["dmcIntermediate", "interDmc", "intermediate", "DMC Intermediate", "Inter DMC", "fscDmc", "fsc_dmc", "FSC DMC"],
  },
  {
    key: "pictures",
    label: "4 Passport Size Pictures",
    requirement: "Mandatory",
    aliases: ["pictures", "photos", "photo", "4 Photos", "4 Passport Size Pictures", "4 Passport Size Photographs"],
  },
  {
    key: "affidavit",
    label: "Affidavit",
    requirement: "Optional",
    aliases: ["affidavit", "Affidavit", "characterCertificate", "Character Certificate / Affidavit"],
  },
  {
    key: "migration",
    label: "Migration (if from other board)",
    requirement: "Optional",
    aliases: ["migration", "migrationCertificate", "Migration", "Migration (if from other board)", "Migration / NOC Certificate"],
  },
];

export const OTHER_LEVEL_DOCUMENTS = [
  {
    key: "formB",
    label: "Student CNIC / Form-B",
    requirement: "Mandatory",
    aliases: ["formB", "studentCnic", "cnic", "form-B", "bForm", "b_form", "B Form", "Form B", "Form B / Domicile", "form_b", "student_cnic"],
  },
  {
    key: "fatherCnic",
    label: "Father / Guardian CNIC",
    requirement: "Mandatory",
    aliases: ["fatherCnic", "father_cnic", "guardianCnic", "Father CNIC", "Father / Guardian CNIC Copy", "fatherOrGuardianCnic", "guardian_cnic", "parentCNIC"],
  },
  {
    key: "pictures",
    label: "4 Passport Size Pictures",
    requirement: "Mandatory",
    aliases: ["pictures", "photos", "photo", "4 Photos", "4 Passport Size Pictures", "4 Passport Size Photographs"],
  },
];

/**
 * Returns the array of required documents for a given program level and/or program name.
 */
export const getRequiredDocumentsForLevel = (level, programName = "") => {
  const norm = normalizeProgramLevel(level, programName);
  if (norm === "UNDERGRADUATE") {
    return UNDERGRADUATE_DOCUMENTS;
  }
  if (norm === "INTERMEDIATE") {
    return INTERMEDIATE_DOCUMENTS;
  }
  return OTHER_LEVEL_DOCUMENTS;
};

/**
 * Checks whether a document definition is submitted in the student's raw documents object/string.
 */
export const isDocumentSubmitted = (docDef, rawDocs = {}) => {
  if (!docDef) return false;
  let parsed = rawDocs;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      parsed = {};
    }
  }
  if (!parsed || typeof parsed !== "object") return false;

  const aliases = docDef.aliases || [docDef.key];
  for (const alias of aliases) {
    if (parsed[alias] === true || parsed[alias] === "true" || parsed[alias] === 1) {
      return true;
    }
  }
  return false;
};
