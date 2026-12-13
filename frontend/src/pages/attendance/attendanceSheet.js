// Printable attendance sheets for the marking screen.

const escHtml = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** Empty attendance sheet for the loaded students: tick boxes for P and A, filled in by hand. */
export const buildBlankAttendanceSheetHtml = ({ students, programName, className, sectionName, date, logoUrl = "/logo.png" }) => {
  const day = date ? new Date(`${date}T00:00:00`).toLocaleDateString("en-GB", { weekday: "long", day: "2-digit", month: "short", year: "numeric" }) : "";
  const box = '<span class="box"></span>';
  const rows = students.map((st, i) => {
    const name = `${st.fName || ""} ${st.lName || ""}`.trim() || "—";
    const off = st.attendance?.[0]?.isHoliday;
    return `<tr>
      <td class="c">${i + 1}</td>
      <td class="mono">${escHtml(st.rollNumber || "—")}</td>
      <td>${escHtml(name)}</td>
      <td>${escHtml(st.fatherOrguardian || "—")}</td>
      ${off ? `<td class="c off" colspan="2">Holiday</td>` : `<td class="c">${box}</td><td class="c">${box}</td>`}
    </tr>`;
  }).join("");
  return `<!DOCTYPE html><html><head><meta charset="utf-8" /><title>Attendance Sheet</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: Arial, Helvetica, sans-serif; color: #0f172a; margin: 0; font-size: 11px; }
    .head { display: flex; align-items: center; gap: 10px; border-bottom: 2px solid #0f172a; padding-bottom: 6px; margin-bottom: 8px; }
    .head img { height: 44px; }
    .brand { font-size: 15px; font-weight: 800; letter-spacing: .3px; }
    .title { font-size: 13px; font-weight: 700; margin-top: 2px; }
    .meta { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px 12px; margin-bottom: 8px; }
    .meta b { color: #475569; font-weight: 600; }
    table { width: 100%; border-collapse: collapse; }
    th, td { border: 1px solid #94a3b8; padding: 5px 6px; text-align: left; }
    th { background: #f1f5f9; font-size: 10.5px; }
    .c { text-align: center; }
    .mono { font-family: monospace; }
    .box { display: inline-block; width: 14px; height: 14px; border: 1.5px solid #0f172a; border-radius: 2px; }
    .off { color: #7c3aed; font-weight: 700; }
    .sign { display: flex; justify-content: space-between; margin-top: 36px; }
    .sign div { border-top: 1px solid #0f172a; width: 32%; text-align: center; padding-top: 3px; font-weight: 600; }
    tr { page-break-inside: avoid; }
  </style></head><body>
    <div class="head">
      <img src="${escHtml(logoUrl)}" alt="" onerror="this.style.display='none'" />
      <div><div class="brand">CONCORDIA COLLEGE PESHAWAR</div><div class="title">Student Attendance Sheet</div></div>
    </div>
    <div class="meta">
      <div><b>Program:</b> ${escHtml(programName || "—")}</div>
      <div><b>Class:</b> ${escHtml(className || "—")}</div>
      <div><b>Section:</b> ${escHtml(sectionName || "—")}</div>
      <div><b>Date:</b> ${escHtml(day || "____________")}</div>
    </div>
    <table>
      <thead><tr><th class="c" style="width:34px">#</th><th style="width:120px">Roll No.</th><th>Student Name</th><th>Father / Guardian</th><th class="c" style="width:44px">P</th><th class="c" style="width:44px">A</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="6" class="c">No students</td></tr>'}</tbody>
    </table>
    <p style="margin-top:6px;color:#475569">Total students: ${students.length} &nbsp;&nbsp; Present: ______ &nbsp;&nbsp; Absent: ______</p>
    <div class="sign"><div>Class Teacher</div><div>Checked By</div><div>Date</div></div>
  </body></html>`;
};
