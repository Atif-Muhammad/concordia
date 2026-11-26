import { describe, it, expect } from "vitest";
import {
  resolveStudentDocumentData,
  generateStudentDocumentReportPrintHtml,
  generateStudentDocumentReportBodyHtml,
  STUDENT_FORM_DOCUMENTS,
} from "../students/StudentDocumentReportTemplate";

describe("StudentDocumentReportTemplate", () => {
  const mockPrograms = [
    { _id: "prog-1", name: "F.Sc Pre-Medical" },
    { _id: "prog-2", name: "ICS Computer Science" },
  ];
  const mockClasses = [
    { _id: "class-1", name: "1st Year (11th)", programId: "prog-1" },
    { _id: "class-2", name: "2nd Year (12th)", programId: "prog-1" },
  ];
  const mockSections = [
    { _id: "sec-1", name: "Section A", classId: "class-1" },
  ];
  const mockSessions = [
    { _id: "sess-1", name: "2025-2027", isActive: true },
  ];

  describe("STUDENT_FORM_DOCUMENTS", () => {
    it("matches the 6 intermediate document names from student create/edit forms", () => {
      const labels = STUDENT_FORM_DOCUMENTS.map((d) => d.label);
      expect(labels).toEqual([
        "Student CNIC / Form-B",
        "Father / Guardian CNIC",
        "10th DMC",
        "4 Passport Size Pictures",
        "Affidavit",
        "Migration (if from other board)",
      ]);
    });
  });

  describe("resolveStudentDocumentData", () => {
    it("correctly resolves student name, father name, roll number, academic path, and document checklist with aliases for intermediate student", () => {
      const student = {
        _id: "stu-1",
        fName: "Bilal",
        lName: "Ahmed",
        fatherOrguardian: "Ahmed Nawaz",
        rollNumber: "2026-ICS-042",
        programId: "prog-2",
        classId: "class-1",
        sectionId: "sec-1",
        sessionId: "sess-1",
        documents: JSON.stringify({
          admissionForm: true,
          "B Form": true, // alias for formB
          pictures: true,
          dmcMatric: true,
          fatherCnic: true,
          dmcIntermediate: false,
          migration: false,
          affidavit: false,
        }),
      };

      const resolved = resolveStudentDocumentData(student, {
        programData: mockPrograms,
        classesData: mockClasses,
        sectionsData: mockSections,
        academicSessions: mockSessions,
      });

      expect(resolved.studentName).toBe("Bilal Ahmed");
      expect(resolved.fatherName).toBe("Ahmed Nawaz");
      expect(resolved.rollNumber).toBe("2026-ICS-042");
      expect(resolved.programName).toBe("ICS Computer Science");
      expect(resolved.className).toBe("1st Year (11th)");
      expect(resolved.sectionName).toBe("Section A");
      expect(resolved.sessionName).toBe("2025-2027");

      // B Form alias resolved to formB
      const formBDoc = resolved.docsList.find((d) => d.key === "formB");
      expect(formBDoc?.isSubmitted).toBe(true);

      // Intermediate student: 4 submitted (formB, fatherCnic, dmcMatric, pictures), 2 missing (affidavit, migration)
      expect(resolved.submittedCount).toBe(4);
      expect(resolved.missingCount).toBe(2);
      expect(resolved.totalCount).toBe(6);
      expect(resolved.isComplete).toBe(false);

      const migrationDoc = resolved.docsList.find((d) => d.key === "migration");
      expect(migrationDoc?.isSubmitted).toBe(false);
    });

    it("marks isComplete as true when all required intermediate documents are submitted", () => {
      const student = {
        _id: "stu-complete",
        fName: "Zainab",
        lName: "Bibi",
        fatherOrguardian: "Muhammad Tariq",
        rollNumber: "2026-FSC-100",
        program: { name: "F.Sc Pre-Medical", level: "INTERMEDIATE" },
        documents: {
          formB: true,
          pictures: true,
          dmcMatric: true,
          fatherCnic: true,
          migration: true,
          affidavit: true,
        },
      };

      const resolved = resolveStudentDocumentData(student);
      expect(resolved.submittedCount).toBe(6);
      expect(resolved.missingCount).toBe(0);
      expect(resolved.isComplete).toBe(true);
    });

    it("correctly includes FSC DMC for undergraduate student (7 documents)", () => {
      const student = {
        _id: "stu-ug",
        fName: "Hamza",
        lName: "Tariq",
        program: { name: "BS Computer Science", level: "UNDERGRADUATE" },
        documents: {
          formB: true,
          fatherCnic: true,
          dmcMatric: true,
          dmcIntermediate: true,
          pictures: true,
          affidavit: true,
          migration: true,
        },
      };

      const resolved = resolveStudentDocumentData(student);
      expect(resolved.totalCount).toBe(7);
      expect(resolved.submittedCount).toBe(7);
      expect(resolved.missingCount).toBe(0);
      expect(resolved.isComplete).toBe(true);
      expect(resolved.docsList.some((d) => d.key === "dmcIntermediate")).toBe(true);
    });

    it("correctly restricts to 3 documents for other levels (e.g. DIPLOMA / SHORT_COURSE)", () => {
      const student = {
        _id: "stu-diploma",
        fName: "Saad",
        program: { name: "Diploma in Information Technology", level: "DIPLOMA" },
        documents: {
          formB: true,
          fatherCnic: true,
          pictures: true,
        },
      };

      const resolved = resolveStudentDocumentData(student);
      expect(resolved.totalCount).toBe(3);
      expect(resolved.submittedCount).toBe(3);
      expect(resolved.missingCount).toBe(0);
      expect(resolved.isComplete).toBe(true);
      expect(resolved.docsList.map((d) => d.key)).toEqual(["formB", "fatherCnic", "pictures"]);
    });
  });

  describe("generateStudentDocumentReportPrintHtml", () => {
    it("renders document report with logo, single-cell student info, 4 columns (no status column), and only pending students", () => {
      const students = [
        {
          _id: "stu-1",
          fName: "Usman",
          lName: "Ali",
          fatherOrguardian: "Ali Raza",
          rollNumber: "2026-MED-007",
          programName: "F.Sc Pre-Medical",
          className: "1st Year (11th)",
          sectionName: "Section B",
          sessionName: "2026-2027",
          documents: {
            admissionForm: true,
            formB: true,
            pictures: true,
            dmcMatric: true,
            fatherCnic: true,
          },
        },
        {
          _id: "stu-completed-all",
          fName: "Hassan",
          lName: "Raza",
          fatherOrguardian: "Raza Ali",
          rollNumber: "2026-MED-008",
          programName: "F.Sc Pre-Medical",
          className: "1st Year (11th)",
          sessionName: "2026-2027",
          documents: {
            admissionForm: true,
            formB: true,
            pictures: true,
            dmcMatric: true,
            dmcIntermediate: true,
            fatherCnic: true,
            migration: true,
            affidavit: true,
          },
        },
      ];

      const html = generateStudentDocumentReportPrintHtml({
        students,
        programData: mockPrograms,
        classesData: mockClasses,
        sectionsData: mockSections,
        academicSessions: mockSessions,
      });

      // Brand logo
      expect(html).toContain("/logo.png");

      // Title
      expect(html).toContain("Student Document Report");

      // Brand Name
      expect(html).toContain("Concordia College Peshawar");

      // Single cell student information
      expect(html).toContain("class=\"student-cell\"");
      expect(html).toContain("Usman Ali");
      expect(html).toContain("Ali Raza");
      expect(html).toContain("2026-MED-007");

      // Academic path
      expect(html).toContain("F.Sc Pre-Medical");

      // Exact form document labels
      expect(html).toContain("[✓] Student CNIC / Form-B");
      expect(html).toContain("[ ] Affidavit");
      expect(html).toContain("Submissions: <strong>4 / 6</strong>");

      // Only pending students should appear: Usman is included, Hassan (all completed) is omitted
      expect(html).toContain("Usman Ali");
      expect(html).not.toContain("Hassan Raza");

      // Meta strip contains ONLY session and total count
      expect(html).toContain("Session:");
      expect(html).toContain("Total Students:");
      expect(html).not.toContain("Verified Complete:");
      expect(html).not.toContain("Pending Documents:");
      expect(html).not.toContain("Status: ACTIVE");

      // Status column is removed
      expect(html).not.toContain(">Status<");
      expect(html).not.toContain("status-cell-badge");

      // No bright green or purple colors
      expect(html).not.toMatch(/color:\s*(#22c55e|#16a34a|green|#a855f7|purple)/i);
      expect(html).not.toMatch(/background:\s*(#22c55e|#16a34a|green|#a855f7|purple)/i);
    });

    it("generates responsive layout for both portrait and landscape cases", () => {
      const portraitHtml = generateStudentDocumentReportPrintHtml({
        students: [],
        orientation: "portrait",
      });
      expect(portraitHtml).toContain("size: A4 portrait");
      expect(portraitHtml).toContain("portrait-mode");

      const landscapeHtml = generateStudentDocumentReportPrintHtml({
        students: [],
        orientation: "landscape",
      });
      expect(landscapeHtml).toContain("size: A4 landscape");
      expect(landscapeHtml).toContain("landscape-mode");
    });
  });
});
