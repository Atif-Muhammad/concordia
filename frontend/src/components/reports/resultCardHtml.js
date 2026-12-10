/**
 * Student result card (the design that was printed from Examination > Results), built from the
 * "exam-student-result-card" report's resultCards. Used for the on-screen card, Print / PDF (one card per page)
 * and the Excel sheet, so all three show the same thing.
 */

const esc = (v) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

export const RESULT_CARD_STYLES = `
  @page { size: A4 portrait; margin: 12mm 10mm; }
  * { box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
  body { font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; margin: 0; padding: 10px; color: #0f172a; background: #fff; font-size: 11px; line-height: 1.4; }
  .result-card + .result-card { page-break-before: always; break-before: page; }
  .header-container { display: flex; align-items: center; gap: 16px; border-bottom: 2px solid #0f172a; padding-bottom: 12px; margin-bottom: 14px; }
  .logo-box { width: 72px; height: 72px; flex-shrink: 0; display: flex; align-items: center; justify-content: center; }
  .logo-box img { max-width: 100%; max-height: 100%; object-fit: contain; }
  .college-title { font-size: 20px; font-weight: 800; letter-spacing: 0.8px; text-transform: uppercase; line-height: 1.2; }
  .report-subtitle { font-family: 'Alex Brush', cursive; font-size: 32px; color: #334155; margin-top: 2px; line-height: 1.1; }
  .student-form-table { width: 100%; border-collapse: collapse; margin-bottom: 16px; }
  .student-form-table td { border: none; border-bottom: 1px solid #cbd5e1; padding: 5px 8px; font-size: 11px; vertical-align: middle; }
  .student-form-table .form-label { width: 110px; font-weight: 600; color: #64748b; white-space: nowrap; }
  .student-form-table .form-value { font-weight: 600; color: #0f172a; }
  .student-form-table .photo-cell { width: 75px; padding: 0 0 0 10px; border-bottom: none !important; text-align: right; vertical-align: top; }
  .student-photo { width: 70px; height: 80px; border: 1px solid #cbd5e1; border-radius: 2px; overflow: hidden; background: #f8fafc; display: flex; align-items: center; justify-content: center; font-size: 9px; color: #94a3b8; margin-left: auto; }
  .student-photo img { width: 100%; height: 100%; object-fit: cover; }
  .marks-table { width: 100%; border-collapse: collapse; margin-bottom: 14px; font-size: 11px; }
  .marks-table th { background-color: #f1f5f9; font-weight: 700; text-transform: uppercase; font-size: 10px; letter-spacing: 0.3px; border: 1px solid #cbd5e1; padding: 6px 8px; }
  .marks-table td { border: 1px solid #cbd5e1; padding: 6px 8px; }
  .marks-table tr.absent td { background-color: #fef2f2; }
  .c { text-align: center; }
  .fail { color: #dc2626; font-weight: 700; }
  .pass { color: #047857; font-weight: 700; }
  .result-summary-text { display: flex; flex-wrap: wrap; gap: 8px; justify-content: space-between; align-items: center; padding: 8px 14px; border-top: 1.5px solid #0f172a; border-bottom: 1.5px solid #0f172a; font-size: 11px; margin: 6px 0 24px; background: #f8fafc; }
  .result-summary-text span { color: #475569; }
  .result-summary-text strong { color: #0f172a; margin-left: 4px; font-size: 12px; }
  .signatures { display: flex; justify-content: space-between; margin-top: 36px; padding-top: 10px; }
  .sign-col { text-align: center; width: 180px; }
  .sign-line { border-top: 1px dashed #64748b; margin-bottom: 6px; }
  .sign-title { font-size: 10px; font-weight: 600; color: #475569; text-transform: uppercase; }
`;

/** One result card's HTML (no <html> wrapper). branding: the college header, for Print / PDF only. */
export function resultCardHtml(card, { logoUrl = "/logo.png", branding = true } = {}) {
  const s = card.student || {};
  const sum = card.summary || {};
  const failed = sum.result !== "Pass";
  const rows = (card.subjects || [])
    .map(
      (sub, i) => `
      <tr class="${sub.isAbsent ? "absent" : ""}">
        <td class="c">${i + 1}</td>
        <td style="font-weight: 500;">${esc(sub.name)}</td>
        <td class="c">${esc(sub.totalMarks)}</td>
        <td class="c ${sub.isAbsent ? "fail" : ""}" style="font-weight: 700;">${esc(sub.obtainedMarks)}</td>
        <td class="c">${esc(sub.percentage)}</td>
        <td class="c" style="color: #64748b; font-weight: 600;">${esc(sub.passingMarks)}</td>
        <td class="c ${String(sub.status).startsWith("F") ? "fail" : "pass"}">${esc(sub.status)}</td>
      </tr>`
    )
    .join("");
  return `
  <div class="result-card">
    ${branding ? `<div class="header-container">
      <div class="logo-box"><img src="${esc(logoUrl)}" alt="Concordia College Peshawar" onerror="this.style.display='none'" /></div>
      <div>
        <div class="college-title">Concordia College Peshawar</div>
        <div class="report-subtitle">Student Examination Report Card</div>
      </div>
    </div>` : ""}
    <table class="student-form-table"><tbody>
      <tr>
        <td class="form-label">Student Name:</td><td class="form-value">${esc(s.name)}</td>
        <td class="form-label">Class &amp; Program:</td><td class="form-value">${esc(card.className)}${card.programName ? ` (${esc(card.programName)})` : ""}</td>
        <td rowspan="3" class="photo-cell"><div class="student-photo">${s.photoUrl ? `<img src="${esc(s.photoUrl)}" alt="Photo" />` : "No Photo"}</div></td>
      </tr>
      <tr>
        <td class="form-label">Father Name:</td><td class="form-value">${esc(s.fatherName || "—")}</td>
        <td class="form-label">Section:</td><td class="form-value">${esc(card.sectionName || "N/A")}</td>
      </tr>
      <tr>
        <td class="form-label">Roll Number:</td><td class="form-value" style="font-family: monospace;">${esc(s.rollNumber || "—")}</td>
        <td class="form-label">Exam &amp; Session:</td><td class="form-value">${esc(card.examName)} (${esc(card.session || "—")})</td>
      </tr>
    </tbody></table>
    <table class="marks-table">
      <thead><tr>
        <th class="c" style="width: 40px;">#</th>
        <th style="text-align: left;">Subject</th>
        <th class="c" style="width: 85px;">Total Marks</th>
        <th class="c" style="width: 95px;">Obtained Marks</th>
        <th class="c" style="width: 70px;">%age</th>
        <th class="c" style="width: 90px;">Passing Marks</th>
        <th class="c" style="width: 75px;">Status</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <div class="result-summary-text">
      <span>Total Marks: <strong>${esc(sum.totalMarks)}</strong></span>
      <span>Obtained Marks: <strong>${esc(sum.obtainedMarks)}</strong></span>
      <span>Percentage: <strong>${esc(sum.percentage)}</strong></span>
      <span>Grade: <strong class="${failed ? "fail" : "pass"}">${esc(sum.grade)}</strong></span>
      ${sum.gpa != null ? `<span>GPA: <strong>${esc(sum.gpa)}</strong></span>` : ""}
      <span>Result: <strong class="${failed ? "fail" : "pass"}">${esc(sum.result)}</strong></span>
      <span>Position: <strong>${esc(sum.position || "—")}</strong></span>
    </div>
    <div class="signatures">
      <div class="sign-col"><div class="sign-line"></div><div class="sign-title">Class Incharge</div></div>
      <div class="sign-col"><div class="sign-line"></div><div class="sign-title">Controller of Examinations</div></div>
      <div class="sign-col"><div class="sign-line"></div><div class="sign-title">Principal</div></div>
    </div>
  </div>`;
}

/** Full document with every card; each card starts on a new page when printed. */
export function resultCardsDocument(cards, options = {}) {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${esc(cards[0]?.student?.name || "Student")} - Result Card</title>
  <link href="https://fonts.googleapis.com/css2?family=Alex+Brush&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
  <style>${RESULT_CARD_STYLES}</style>
</head>
<body>${cards.map((c) => resultCardHtml(c, options)).join("")}</body>
</html>`;
}

/** Excel rows: each card as a block (details, subjects, summary) with two blank rows between cards. */
export function resultCardsAoa(cards) {
  const aoa = [];
  cards.forEach((card, idx) => {
    const s = card.student || {};
    const sum = card.summary || {};
    if (idx > 0) aoa.push([], []);
    aoa.push(
      [`${card.examName} (${card.session || "—"})`],
      ["Student", s.name, "Father Name", s.fatherName || "—"],
      ["Roll Number", s.rollNumber || "—", "Class & Program", `${card.className}${card.programName ? ` (${card.programName})` : ""}`],
      ["Section", card.sectionName || "N/A"],
      ["#", "Subject", "Total Marks", "Obtained Marks", "%age", "Passing Marks", "Status"],
      ...(card.subjects || []).map((sub, i) => [i + 1, sub.name, sub.totalMarks, sub.obtainedMarks, sub.percentage, sub.passingMarks, sub.status]),
      ["", "Total", sum.totalMarks, sum.obtainedMarks, sum.percentage, "", sum.result],
      ["Grade", sum.grade, ...(sum.gpa != null ? ["GPA", sum.gpa] : []), "Position", sum.position || "—"]
    );
  });
  return aoa;
}
