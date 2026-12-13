import { describe, it, expect } from "vitest";
import { buildBlankAttendanceSheetHtml } from "../attendanceSheet";

describe("blank attendance sheet", () => {
  const html = buildBlankAttendanceSheetHtml({
    students: [
      { rollNumber: "R-1", fName: "Ali", lName: "Khan", fatherOrguardian: "Akbar <Khan>" },
      { rollNumber: "R-2", fName: "Sara", fatherOrguardian: "Riaz", attendance: [{ isHoliday: true }] },
    ],
    programName: "FSc",
    className: "1st Year",
    sectionName: "A",
    date: "2026-12-14",
  });

  it("lists every loaded student with empty P and A boxes", () => {
    expect(html).toContain("R-1");
    expect(html).toContain("Ali Khan");
    expect(html.match(/class="box"/g)).toHaveLength(2); // only the first student; the second is on holiday
    expect(html).toContain(">Holiday<");
    expect(html).toContain("Total students: 2");
  });

  it("shows class, section and date, and escapes names", () => {
    expect(html).toContain("1st Year");
    expect(html).toContain("<b>Section:</b> A");
    expect(html).toContain("14 Dec 2026");
    expect(html).toContain("Akbar &lt;Khan&gt;");
  });
});
