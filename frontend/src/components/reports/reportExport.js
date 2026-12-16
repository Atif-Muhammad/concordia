import * as XLSX from "xlsx";
import { openManagedPrintWindow } from "@/lib/managedPrint";
import { logReportExport } from "../../../config/apis";
import { resultCardsAoa, resultCardsDocument } from "./resultCardHtml";

const esc = (v) =>
  String(v ?? "—")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

export const buildFiltersSummary = (selectedFilters = []) =>
  selectedFilters.length
    ? selectedFilters.map((f) => `${f.label}: ${f.value}`).join("; ")
    : "Default filters";

export function buildReportPrintHtml(payload, options = {}) {
  const {
    meta = {},
    report = {},
    kpis = [],
    columns = [],
    rows = [],
    totalsRow = null,
    secondaryTables = [],
    insight = {},
  } = payload || {};

  const instName = meta.brandTitle || "CONCORDIA COLLEGE PESHAWAR";
  const genDate = meta.generatedAt
    ? new Date(meta.generatedAt).toLocaleString("en-GB", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : new Date().toLocaleString();

  const origin = typeof window !== "undefined" && window.location?.origin ? window.location.origin : "";
  const logoUrl = options?.logoUrl || meta.logoUrl || (origin ? `${origin}/logo.png` : "/logo.png");

  // Student personal info (e.g. Fees — Individual Student Fee Ledger & Student Profile)
  const studentProfile = payload?.studentProfile || payload?.rawExtra?.studentProfile || null;
  const getFilterVal = (labelRegex) => {
    const item = (payload?.report?.selectedFilters || []).find((f) => labelRegex.test(f.label));
    return item?.value && item.value !== "—" ? item.value : "";
  };

  const studentName = studentProfile?.name || getFilterVal(/^student$/i) || "";
  const fatherName = studentProfile?.fatherName || getFilterVal(/father/i) || "";
  const rollNumber = studentProfile?.rollNumber || getFilterVal(/roll/i) || "";
  const programClassSection = studentProfile?.programClassSection
    || [studentProfile?.program, studentProfile?.class, studentProfile?.section].filter(Boolean).join(" / ")
    || getFilterVal(/program|class|section/i)
    || "";

  const isStudentLedger = payload?.report?.key === "fees-student-ledger" || /student\s*fee\s*ledger/i.test(payload?.report?.title || "");
  const hasStudentInfo = isStudentLedger || Boolean(studentProfile) || (Boolean(studentName) && (Boolean(rollNumber) || Boolean(fatherName)));

  const studentInfoHtml = hasStudentInfo && (studentName || rollNumber || fatherName || programClassSection)
    ? `
    <div class="student-info-panel">
      <div class="student-info-title">Student Personal Information</div>
      <div class="student-info-grid">
        <div class="student-info-item">
          <span class="student-info-lbl">Student Name</span>
          <span class="student-info-val">${esc(studentName || "—")}</span>
        </div>
        <div class="student-info-item">
          <span class="student-info-lbl">Father's Name</span>
          <span class="student-info-val">${esc(fatherName || "—")}</span>
        </div>
        <div class="student-info-item">
          <span class="student-info-lbl">Roll Number</span>
          <span class="student-info-val">${esc(rollNumber || "—")}</span>
        </div>
        <div class="student-info-item">
          <span class="student-info-lbl">Program / Class / Section</span>
          <span class="student-info-val">${esc(programClassSection || "—")}</span>
        </div>
      </div>
    </div>`
    : "";

  // Counts & numbers rendered as small clean text at top (no bulky cards, no 'AT-A-GLANCE SUMMARY:' label)
  const summaryMetricsHtml = (kpis || [])
    .slice(0, 4)
    .map(
      (k) => `
      <span class="metric-item">
        <span class="metric-lbl">${esc(k.label)}:</span>
        <strong class="metric-val">${esc(k.value)}</strong>
        ${k.subtitle || k.subtext ? `<span style="font-size:8pt;color:#64748b;font-weight:normal;margin-left:3px">(${esc(k.subtitle || k.subtext)})</span>` : ""}
      </span>
    `
    )
    .join('<span class="metric-sep">&bull;</span>');

  const renderTable = (cols, dataRows, tRow, emptyMsg = "No records found") => {
    const ths = cols
      .map(
        (c) =>
          `<th style="text-align:${c.align || "left"}">${esc(c.label)}</th>`
      )
      .join("");
    const body = dataRows.length
      ? dataRows
          .map(
            (r, rIdx) =>
              `<tr class="${r._tone === "group" ? "group-row" : r._tone === "danger" ? "danger-row" : rIdx % 2 === 1 ? "even-row" : "odd-row"}">${cols
                .map(
                  (c) =>
                    `<td style="text-align:${c.align || "left"}">${esc(
                      r[c.key] ?? "—"
                    ).replace(/\n/g, "<br/>")}</td>`
                )
                .join("")}</tr>`
          )
          .join("")
      : `<tr><td colspan="${Math.max(1, cols.length)}" class="empty-cell">${esc(emptyMsg)}</td></tr>`;

    const totHtml = tRow
      ? `<tr class="total-row">${cols
          .map(
            (c) =>
              `<td style="text-align:${c.totalsAlign || c.align || "left"}"><strong>${esc(
                tRow[c.key] ?? ""
              ).replace(/\n/g, "<br/>")}</strong></td>`
          )
          .join("")}</tr>`
      : "";

    return `<table class="report-table"><thead><tr>${ths}</tr></thead><tbody>${body}${totHtml}</tbody></table>`;
  };

  const secondaryHtml = (secondaryTables || [])
    .map(
      (st) => `
      <div class="sec-title">${esc(st.title)}</div>
      ${renderTable(st.columns || [], st.rows || [], st.totalsRow || null)}
    `
    )
    .join("");

  const rawSignatures = Array.isArray(report.signatures) && report.signatures.length
    ? report.signatures
    : (Array.isArray(payload?.signatures) && payload.signatures.length ? payload.signatures : []);
  const normalizedSignatures = rawSignatures.map((sig) => {
    const s = String(sig || "").trim();
    if (/fee\s*clerk/i.test(s)) return "Admin & Accounts Manager";
    if (/^principal$/i.test(s)) return "Principal / Director";
    return s;
  });
  const signaturesHtml = normalizedSignatures.length
    ? `<div class="sigs">${normalizedSignatures
        .map(
          (sig) =>
            `<div class="sig-box"><div class="sig-line"></div><div class="sig-lbl">${esc(sig)}</div></div>`
        )
        .join("")}</div>`
    : "";

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <base href="${esc(origin)}/" />
  <title>${esc(report.title || "Concordia College Report")}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Alex+Brush&family=Great+Vibes&family=Playfair+Display:ital,wght@0,600;0,700;1,600&display=swap" rel="stylesheet">
  <style>
    @page { size: A4 landscape; margin: 10mm; }
    * { box-sizing: border-box; }
    body {
      font-family: Arial, Helvetica, sans-serif;
      color: #1e293b;
      margin: 0;
      font-size: 10px;
      background: #fff;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }

    /* Top Institutional Header Banner */
    .banner {
      border-bottom: 2px solid #F7941E;
      padding-bottom: 8px;
      margin-bottom: 10px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .banner-left {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .report-logo {
      height: 48px;
      width: auto;
      max-width: 140px;
      object-fit: contain;
      flex-shrink: 0;
    }
    .brand-block {
      display: flex;
      flex-direction: column;
    }
    .brand {
      font-size: 9.5px;
      font-weight: 700;
      letter-spacing: 0.08em;
      color: #c2410c;
      text-transform: uppercase;
      margin-bottom: 1px;
    }
    .title {
      font-family: 'Great Vibes', 'Alex Brush', 'Playfair Display', 'Brush Script MT', 'Lucida Calligraphy', 'Apple Chancery', cursive, serif;
      font-size: 28px;
      font-weight: 500;
      color: #0f172a;
      margin: 1px 0 2px;
      line-height: 1.15;
      letter-spacing: 0.02em;
    }
    .subtitle {
      font-size: 10px;
      color: #475569;
    }
    .banner-right {
      text-align: right;
      font-size: 9px;
      color: #64748b;
      display: flex;
      flex-direction: column;
      gap: 2px;
      align-items: flex-end;
    }
    .meta-item {
      white-space: nowrap;
    }
    .meta-k {
      font-weight: 600;
      color: #475569;
    }
    .report-badge {
      display: inline-block;
      margin-top: 2px;
      padding: 1px 6px;
      background: #fff7ed;
      border: 1px solid #fed7aa;
      border-radius: 3px;
      font-size: 8.5px;
      font-weight: 700;
      color: #c2410c;
    }

    /* Purpose / Narrative */
    .purpose {
      margin: 6px 0 10px;
      padding: 6px 10px;
      background: #fff7ed;
      border-left: 3px solid #F7941E;
      border-radius: 3px;
      font-size: 10px;
      color: #7c2d12;
    }

    /* Student Personal Information Section (Top of Student Ledger & Profile Print) */
    .student-info-panel {
      margin-bottom: 10px;
      padding: 6px 12px 7px;
      background: #f8fafc;
      border: 1px solid #cbd5e1;
      border-left: 3.5px solid #F7941E;
      border-radius: 4px;
      page-break-inside: avoid;
    }
    .student-info-title {
      font-size: 8.5px;
      font-weight: 700;
      letter-spacing: 0.06em;
      color: #c2410c;
      text-transform: uppercase;
      margin-bottom: 5px;
    }
    .student-info-grid {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 6px 14px;
    }
    .student-info-item {
      display: flex;
      flex-direction: column;
      gap: 1.5px;
    }
    .student-info-lbl {
      font-size: 8px;
      font-weight: 600;
      color: #64748b;
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }
    .student-info-val {
      font-size: 10.5px;
      font-weight: 700;
      color: #0f172a;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    /* Small texts at top for counts and numbers (no bulky cards) */
    .summary-line {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px 14px;
      padding: 5px 10px;
      background: #fffbf5;
      border: 1px solid #fed7aa;
      border-left: 3px solid #F7941E;
      border-radius: 4px;
      margin-bottom: 10px;
      font-size: 9.5px;
      color: #334155;
    }
    .summary-lbl-prefix {
      font-size: 9px;
      font-weight: 700;
      letter-spacing: 0.05em;
      color: #c2410c;
      text-transform: uppercase;
    }
    .summary-items {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px 10px;
    }
    .metric-item {
      display: inline-flex;
      align-items: baseline;
      gap: 3px;
    }
    .metric-lbl {
      color: #64748b;
      font-size: 9px;
    }
    .metric-val {
      color: #0f172a;
      font-size: 10px;
      font-weight: 700;
    }
    .metric-sep {
      color: #fdba74;
      font-size: 10px;
    }

    /* Filter Table */
    .filter-table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 10px;
    }
    .filter-table th {
      background: #f8fafc;
      color: #475569;
      text-align: left;
      padding: 4px 8px;
      font-size: 9px;
      font-weight: 700;
      border: 1px solid #e2e8f0;
      border-bottom: 2px solid #F7941E;
      letter-spacing: 0.04em;
      text-transform: uppercase;
    }
    .filter-table td {
      border: 1px solid #e2e8f0;
      padding: 3.5px 8px;
      font-size: 9.5px;
    }
    .filter-table .fk {
      width: 25%;
      font-weight: 600;
      color: #475569;
      background: #fafafa;
    }
    .filter-table .fv {
      color: #0f172a;
      font-weight: 500;
    }

    /* Section Headings */
    .sec-title {
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.06em;
      color: #c2410c;
      text-transform: uppercase;
      margin: 10px 0 5px;
    }

    /* Proper Printable Table Design */
    table.report-table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 10px;
      page-break-inside: auto;
    }
    table.report-table thead {
      display: table-header-group;
    }
    table.report-table tr {
      page-break-inside: avoid;
      page-break-after: auto;
    }
    table.report-table th {
      background: #f8fafc;
      color: #0f172a;
      padding: 6px 8px;
      font-size: 9px;
      font-weight: 700;
      border: 1px solid #cbd5e1;
      border-bottom: 2px solid #F7941E;
      letter-spacing: 0.03em;
      text-transform: uppercase;
    }
    table.report-table td {
      padding: 4.5px 8px;
      border: 1px solid #e2e8f0;
      font-size: 9.5px;
      color: #1e293b;
      line-height: 1.35;
    }
    table.report-table tbody tr.even-row {
      background: #f8fafc;
    }
    table.report-table tbody tr.danger-row td {
      background: #fee2e2 !important;
    }
    table.report-table tbody tr.odd-row {
      background: #ffffff;
    }
    table.report-table tbody tr:hover {
      background: #fff7ed;
    }
    table.report-table .empty-cell {
      text-align: center;
      padding: 16px 10px;
      color: #64748b;
      font-style: italic;
    }
    table.report-table .total-row td {
      background: #ffedd5;
      font-weight: 700;
      border-top: 2px solid #F7941E;
      border-bottom: 2px solid #F7941E;
      color: #9a3412;
    }

    /* Management Insight / Exceptions */
    .insight {
      margin-top: 10px;
      padding: 7px 10px;
      border: 1px solid #fed7aa;
      border-left: 3px solid #F7941E;
      background: #fff7ed;
      border-radius: 4px;
      font-size: 9.5px;
      color: #7c2d12;
    }
    .insight-lbl {
      font-weight: 700;
      font-size: 9px;
      letter-spacing: 0.05em;
      margin-bottom: 2px;
      color: #c2410c;
    }

    /* Institutional Signatures */
    .sigs {
      display: flex;
      justify-content: space-between;
      gap: 20px;
      margin-top: 24px;
      page-break-inside: avoid;
    }
    .sig-box {
      flex: 1;
      text-align: center;
    }
    .sig-line {
      border-top: 1px solid #334155;
      margin-bottom: 4px;
      height: 20px;
    }
    .sig-lbl {
      font-size: 9px;
      font-weight: 600;
      color: #334155;
    }

    .group-row td {
      background: #e2e8f0 !important;
      font-weight: 700;
      border-top: 1.5px solid #64748b;
    }

    /* Footer */
    .footer {
      margin-top: 12px;
      padding-top: 6px;
      border-top: 1px solid #e2e8f0;
      font-size: 8.5px;
      color: #64748b;
      display: flex;
      justify-content: space-between;
    }
  </style>
</head>
<body>
  <div class="banner">
    <div class="banner-left">
      <img src="${esc(logoUrl)}" alt="Concordia College" class="report-logo" onerror="this.style.display='none'" />
      <div class="brand-block">
        <div class="brand">${esc(instName)}</div>
        <h1 class="title">${esc(report.title || "Report")}</h1>
        <div class="subtitle">${esc(report.module || "")}${meta.sessionLabel ? ` &bull; ${esc(meta.sessionLabel)}` : ""}</div>
      </div>
    </div>
    <div class="banner-right">
      <div class="meta-item"><span class="meta-k">Date:</span> ${esc(genDate)}</div>
      ${meta.generatedBy ? `<div class="meta-item"><span class="meta-k">Generated By:</span> ${esc(meta.generatedBy)}</div>` : ""}
    </div>
  </div>

  ${studentInfoHtml}

  ${
    summaryMetricsHtml
      ? `<div class="summary-line">
           <span class="summary-items">${summaryMetricsHtml}</span>
         </div>`
      : ""
  }

  ${renderTable(columns, rows, totalsRow)}
  ${secondaryHtml}

  ${signaturesHtml}

  <div class="footer">
    <span>Generated on ${esc(genDate)} | Generated by: ${esc(meta.generatedBy || "Administrator")}</span>
    <span>${esc(meta.disclaimer || "Confidential — for authorized institutional use only")}</span>
  </div>
</body>
</html>`;
}

/**
 * Blank marks sheet: the same students and columns with the marks / result cells (payload.blankSheetKeys) left
 * empty for hand entry (except subjects the student does not take, row._notTaken), and no counts.
 */
export function blankMarksSheet(payload) {
  const keys = payload?.blankSheetKeys || [];
  return {
    ...payload,
    report: { ...(payload?.report || {}), title: `${payload?.report?.title || "Report"} — Blank Marks Sheet` },
    kpis: [],
    insight: undefined,
    totalsRow: null,
    secondaryTables: [],
    charts: [],
    rows: (payload?.rows || []).map((r) => {
      const next = { ...r, _tone: undefined, cellNotes: undefined };
      // A subject the student does not take keeps its "—", so the sheet has no box to fill there
      keys.forEach((k) => { next[k] = r._notTaken?.includes(k) ? "—" : " "; });
      return next;
    }),
  };
}

/**
 * Copy of the report with each row's cell notes (row.cellNotes, e.g. teacher names) written into the cells as
 * "value (note)", or left out.
 */
export function applyCellNotes(payload, include) {
  if (!include || !payload) return payload;
  return {
    ...payload,
    rows: (payload.rows || []).map((r) => {
      if (!r.cellNotes) return r;
      const next = { ...r };
      for (const [key, note] of Object.entries(r.cellNotes)) {
        if (note) next[key] = `${r[key] ?? ""} (${note})`;
      }
      return next;
    }),
  };
}

export async function printOrExportPdfReport(payload, { format = "PRINT", toast } = {}) {
  // A result-card report with no cards has nothing to print (it used to print empty sheets)
  if (Array.isArray(payload?.resultCards) && payload.resultCards.length === 0) {
    toast?.({ title: "Nothing to print", description: payload?.insight?.message || "No result card to print.", variant: "destructive" });
    return false;
  }
  const origin = typeof window !== "undefined" && window.location?.origin ? window.location.origin : "";
  const logoUrl = origin ? `${origin}/logo.png` : "/logo.png";
  // Student result cards print as the card design, one card per page
  const html = payload?.resultCards?.length
    ? resultCardsDocument(payload.resultCards, { logoUrl })
    : buildReportPrintHtml(payload, { logoUrl });
  const ok = await openManagedPrintWindow({ report: true,
    html,
    title: payload?.report?.title || "Concordia College Report",
    toast,
  });
  if (payload?.report?.key) {
    logReportExport(payload.report.key, {
      format: format === "PDF" ? "PDF" : "PRINT",
      filtersSummary: buildFiltersSummary(payload.report.selectedFilters),
      recordCount: payload.rows?.length || 0,
      status: ok ? "SUCCESS" : "FAILED",
      failureReason: ok ? "" : "Print pop-up blocked",
    });
  }
  return ok;
}

export async function exportReportWorkbook(payload, { extraSheets = [], toast } = {}) {
  try {
    const wb = XLSX.utils.book_new();
    const report = payload?.report || {};
    const meta = payload?.meta || {};
    const kpis = payload?.kpis || [];
    const cols = payload?.columns || [];
    const rows = payload?.rows || [];

    // Helper to calculate column widths so Excel columns fit data without truncation
    const computeColWidths = (headerRow = [], dataRows = []) => {
      return headerRow.map((h, colIdx) => {
        let maxLen = String(h ?? "").length;
        for (const row of dataRows) {
          const cellVal = String(row[colIdx] ?? "");
          if (cellVal.length > maxLen) maxLen = cellVal.length;
        }
        return { wch: Math.min(Math.max(maxLen + 3, 10), 45) };
      });
    };

    // Sanitize cell values for spreadsheet export. Amounts shown as "Rs 1,234" (or "1,234") become real numbers so
    // Excel can sum / sort them; other text (roll numbers, phone numbers, percentages) stays text.
    const MONEY_RE = /^(-)?\s*Rs\.?\s*(-)?\s*(\d[\d,]*(?:\.\d+)?)$/i;
    const GROUPED_RE = /^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;
    const sanitizeValue = (val) => {
      if (val === null || val === undefined) return "";
      if (typeof val === "boolean") return val ? "Yes" : "No";
      if (typeof val === "string") {
        const text = val.replace(/<[^>]+>/g, "").trim();
        const money = text.match(MONEY_RE);
        if (money) {
          const n = Number(money[3].replace(/,/g, ""));
          return money[1] || money[2] ? -n : n;
        }
        if (GROUPED_RE.test(text)) return Number(text.replace(/,/g, ""));
        return text;
      }
      return val;
    };

    // Sheet 1: Report Details (clean structured table)
    const detailHeader = cols.map((c) => c.label);
    const detailRows = rows.map((r) => cols.map((c) => sanitizeValue(r[c.key])));
    if (payload?.totalsRow) {
      detailRows.push(cols.map((c) => sanitizeValue(payload.totalsRow[c.key])));
    }
    // Student result cards: one block per card, separated by blank rows
    const detailAoa = payload?.resultCards?.length ? resultCardsAoa(payload.resultCards) : [detailHeader, ...detailRows];
    const detailSheet = XLSX.utils.aoa_to_sheet(detailAoa);
    detailSheet["!cols"] = computeColWidths(
      detailAoa.reduce((wide, r) => (r.length > wide.length ? r : wide), []),
      detailAoa
    );
    XLSX.utils.book_append_sheet(wb, detailSheet, "Report Details");

    // Sheet 2: Summary & Filters (structured metadata & audit trail)
    const summaryAoa = [
      [meta.brandTitle || "CONCORDIA COLLEGE PESHAWAR"],
      [report.title || "Report"],
      ["Purpose", report.purpose || ""],
      ["Session", meta.sessionLabel || ""],
      ["Generated By", meta.generatedBy || ""],
      ["Generated On", meta.generatedAt || new Date().toISOString()],
      [],
      ["FILTER", "SELECTED VALUE"],
      ...(report.selectedFilters || []).map((f) => [f.label, sanitizeValue(f.value)]),
      [],
      ["AT-A-GLANCE KPI", "VALUE"],
      ...kpis.map((k) => [k.label, sanitizeValue(k.value)]),
    ];
    const summarySheet = XLSX.utils.aoa_to_sheet(summaryAoa);
    summarySheet["!cols"] = [{ wch: 28 }, { wch: 50 }];
    XLSX.utils.book_append_sheet(wb, summarySheet, "Summary & Filters");

    // Optional secondary tables & breakdown sheets
    (payload?.secondaryTables || []).forEach((st, idx) => {
      const sCols = st.columns || [];
      const sHeader = sCols.map((c) => c.label);
      const sRows = (st.rows || []).map((r) => sCols.map((c) => sanitizeValue(r[c.key])));
      if (st.totalsRow) {
        sRows.push(sCols.map((c) => sanitizeValue(st.totalsRow[c.key])));
      }
      const ws = XLSX.utils.aoa_to_sheet([sHeader, ...sRows]);
      ws["!cols"] = computeColWidths(sHeader, sRows);
      const safeName = String(st.title || `SubTable ${idx + 1}`).replace(/[\\/?*[\]:]/g, "").slice(0, 28);
      XLSX.utils.book_append_sheet(wb, ws, safeName || `Breakdown ${idx + 1}`);
    });

    (extraSheets || []).forEach((es) => {
      if (es?.name && Array.isArray(es.aoa)) {
        const ws = XLSX.utils.aoa_to_sheet(es.aoa);
        if (es.aoa.length > 0 && Array.isArray(es.aoa[0])) {
          ws["!cols"] = computeColWidths(es.aoa[0], es.aoa.slice(1));
        }
        const safeName = String(es.name).replace(/[\\/?*[\]:]/g, "").slice(0, 28);
        XLSX.utils.book_append_sheet(wb, ws, safeName);
      }
    });

    const slug = (report.key || "concordia-report").replace(/[^a-z0-9-_]/gi, "_");
    const stamp = new Date().toISOString().slice(0, 10);
    XLSX.writeFile(wb, `${slug}_${stamp}.xlsx`);

    if (report.key) {
      await logReportExport(report.key, {
        format: "EXCEL",
        filtersSummary: buildFiltersSummary(report.selectedFilters),
        recordCount: rows.length,
        status: "SUCCESS",
      });
    }
    return true;
  } catch (err) {
    toast?.({
      title: "Excel export failed",
      description: err?.message || "Unable to build spreadsheet",
      variant: "destructive",
    });
    if (payload?.report?.key) {
      logReportExport(payload.report.key, {
        format: "EXCEL",
        filtersSummary: buildFiltersSummary(payload.report.selectedFilters),
        recordCount: 0,
        status: "FAILED",
        failureReason: err?.message || "Export error",
      });
    }
    return false;
  }
}

