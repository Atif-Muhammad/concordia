import React, { useState, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import * as XLSX from "xlsx";
import { format } from "date-fns";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { MultiSelectFilter } from "@/components/ui/multi-select-filter";
import {
  ArrowLeft,
  FileSpreadsheet,
  Printer,
  RotateCcw,
  Layers,
  TrendingUp,
  DollarSign,
  AlertCircle,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { openManagedPrintWindow } from "@/lib/managedPrint";
import { getMonthWiseFeeSummary } from "@/services/api";

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"
];

const extractId = (val) => {
  if (!val) return "";
  if (typeof val === "object") return (val._id || val.id || "").toString();
  return val.toString();
};

const num = (n) => Math.round(Number(n || 0)).toLocaleString();
const pkr = (n) => `PKR ${num(n)}`;
const pct = (a, b) => (b > 0 ? ((a / b) * 100).toFixed(1) : "0.0");
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));

/**
 * Fee Summary Report (Month-Wise).
 * Every amount comes from the challans' items (tuition, each fee head, custom heads, late fee, absentee fine):
 * billed, discount, paid and pending per item, so paid + pending always equals the net billed.
 */
export const FeeSummaryReport = ({
  academicSessions = [],
  programs = [],
  classes = [],
  sections = [],
  onBack,
}) => {
  const { toast } = useToast();

  const currentMonthName = useMemo(() => MONTH_NAMES[new Date().getMonth()], []);
  const defaultSessionId = useMemo(() => {
    const active = academicSessions.find(s => s.isActive || s.status === "ACTIVE");
    return active ? extractId(active) : "all";
  }, [academicSessions]);

  // Filters
  const [selectedSession, setSelectedSession] = useState(defaultSessionId);
  const [selectedMonths, setSelectedMonths] = useState([currentMonthName]);
  const [selectedPrograms, setSelectedPrograms] = useState([]);
  const [selectedClasses, setSelectedClasses] = useState([]);
  const [selectedStatus, setSelectedStatus] = useState("all");

  const availableClasses = useMemo(() => {
    if (selectedPrograms.length === 0) return classes;
    return classes.filter(c => selectedPrograms.includes(extractId(c.programId || c.program)));
  }, [classes, selectedPrograms]);

  const handleProgramsChange = (vals) => {
    setSelectedPrograms(vals);
    if (vals.length > 0) {
      const validClassIds = classes
        .filter(c => vals.includes(extractId(c.programId || c.program)))
        .map(c => extractId(c));
      setSelectedClasses(prev => prev.filter(id => validClassIds.includes(id)));
    }
  };

  // Months in calendar order; none selected means all months
  const orderedMonths = MONTH_NAMES.filter(m => selectedMonths.includes(m));
  const monthParam = orderedMonths.length > 0 && orderedMonths.length < 12 ? orderedMonths.join(",") : undefined;
  const monthLabel = !monthParam ? "All Months" : orderedMonths.join(", ");
  const programParam = selectedPrograms.length > 0 ? selectedPrograms.join(",") : undefined;
  const classParam = selectedClasses.length > 0 ? selectedClasses.join(",") : undefined;

  const { data, isLoading, isFetching } = useQuery({
    queryKey: ["feeMonthSummaryReport", selectedSession, monthParam, programParam, classParam, selectedStatus],
    queryFn: () => getMonthWiseFeeSummary({
      sessionId: selectedSession,
      month: monthParam,
      programId: programParam,
      classId: classParam,
      status: selectedStatus,
      groupBy: "class",
    }),
  });

  const components = data?.components || [];
  const totals = data?.totals || { challanCount: 0, billed: 0, discount: 0, net: 0, paid: 0, pending: 0, unrecorded: 0, inactivePending: 0 };
  const groups = data?.groups || [];
  const problems = data?.problems || [];
  const recoveryRate = pct(totals.paid, totals.net);
  const hasData = totals.challanCount > 0;
  const sessionObj = academicSessions.find(s => extractId(s) === selectedSession);
  const sessionName = selectedSession === "all" ? "All Sessions" : (sessionObj?.name || sessionObj?.sessionName || selectedSession);

  // Columns of the Program & Class table: every component (billed), then discount, net, paid, pending
  const groupCell = (g, key) => Number(g.components?.[key]?.billed || 0);

  const handleExportExcel = () => {
    if (!hasData) {
      toast({ title: "No Data to Export", description: "No fee records match the selected months and filters.", variant: "destructive" });
      return;
    }
    try {
      const wb = XLSX.utils.book_new();
      const summaryRows = components.map(c => ({
        "Fee Component": c.label,
        "Billed (PKR)": c.billed,
        "Discount (PKR)": c.discount,
        "Paid (PKR)": c.paid,
        "Pending (PKR)": c.pending,
      }));
      summaryRows.push({
        "Fee Component": "TOTAL",
        "Billed (PKR)": totals.billed,
        "Discount (PKR)": totals.discount,
        "Paid (PKR)": totals.paid,
        "Pending (PKR)": totals.pending,
      });
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summaryRows), "Fee Summary");

      const classRows = groups.map((g, idx) => ({
        "S.No": idx + 1,
        "Program / Class": `${g.programName} – ${g.className}`,
        "Challans": g.challanCount,
        ...Object.fromEntries(components.map(c => [`${c.label} (PKR)`, groupCell(g, c.key)])),
        "Discount (PKR)": g.discount,
        "Net (PKR)": g.net,
        "Paid (PKR)": g.paid,
        "Pending (PKR)": g.pending,
      }));
      classRows.push({
        "S.No": "TOTAL",
        "Program / Class": "-",
        "Challans": totals.challanCount,
        ...Object.fromEntries(components.map(c => [`${c.label} (PKR)`, c.billed])),
        "Discount (PKR)": totals.discount,
        "Net (PKR)": totals.net,
        "Paid (PKR)": totals.paid,
        "Pending (PKR)": totals.pending,
      });
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(classRows), "Program & Class");

      const fileName = `Fee_Summary_Report_${orderedMonths.length ? orderedMonths.join("-") : "All_Months"}_${new Date().toISOString().slice(0, 10)}.xlsx`;
      XLSX.writeFile(wb, fileName);
      toast({ title: "Export Successful", description: `Exported ${fileName} successfully.` });
    } catch (err) {
      toast({ title: "Export Failed", description: err.message || "Failed to generate Excel file", variant: "destructive" });
    }
  };

  const handlePrint = async () => {
    if (!hasData) {
      toast({ title: "No Data to Print", description: "No fee records match the selected months and filters.", variant: "destructive" });
      return;
    }
    let logoDataUrl = "/logo.png";
    try {
      const res = await fetch("/logo.png");
      if (res.ok) {
        const blob = await res.blob();
        logoDataUrl = await new Promise((resolve) => {
          const reader = new FileReader();
          reader.onloadend = () => resolve(reader.result);
          reader.onerror = () => resolve(`${window.location.origin}/logo.png`);
          reader.readAsDataURL(blob);
        });
      }
    } catch {
      logoDataUrl = (typeof window !== "undefined" ? window.location.origin : "") + "/logo.png";
    }
    const currentDateStr = format(new Date(), "dd MMM yyyy, hh:mm a");

    const html = `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="utf-8" />
          <title>Fee Summary Report - ${esc(monthLabel)}</title>
          <link rel="preconnect" href="https://fonts.googleapis.com">
          <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
          <link href="https://fonts.googleapis.com/css2?family=Alex+Brush&family=Dancing+Script:wght@600;700&family=Great+Vibes&display=swap" rel="stylesheet">
          <style>
            @media print {
              @page { size: A4 landscape; margin: 8mm 10mm; }
              body { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
              .no-break { page-break-inside: avoid; }
            }
            * { box-sizing: border-box; }
            body {
              font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
              color: #0f172a;
              background: #fff;
              margin: 0;
              padding: 12px;
              font-size: 10px;
              line-height: 1.35;
            }
            .report-container {
              width: 100%;
              border: 1.5px solid #0f172a;
              padding: 12px 14px;
            }
            .form-header {
              display: flex;
              align-items: center;
              justify-content: space-between;
              border-bottom: 2px solid #0f172a;
              padding-bottom: 8px;
              margin-bottom: 6px;
              gap: 12px;
            }
            .header-logo-area {
              display: flex;
              align-items: center;
              gap: 12px;
              flex: 1;
            }
            .brand-logo {
              height: 52px;
              width: auto;
              max-width: 120px;
              object-fit: contain;
              display: block;
            }
            .header-title-block h1 {
              font-size: 18px;
              font-weight: 700;
              margin: 0;
              letter-spacing: 0.5px;
              text-transform: uppercase;
              color: #0f172a;
            }
            .header-title-block .tagline {
              font-size: 9.5px;
              font-weight: 600;
              text-transform: uppercase;
              color: #475569;
              letter-spacing: 0.5px;
              margin-top: 2px;
            }
            .meta-box {
              font-size: 10px;
              color: #64748b;
              line-height: 1.4;
              text-align: right;
            }
            .meta-box strong {
              color: #0f172a;
            }
            /* CENTERED CALLIGRAPHY TITLE FOR REPORT NAME */
            .center-calligraphy-title {
              text-align: center;
              font-family: 'Alex Brush', 'Great Vibes', 'Dancing Script', 'Brush Script MT', 'Lucida Calligraphy', 'Segoe Script', cursive, serif;
              font-size: 26px;
              font-weight: 500;
              color: #0f172a;
              margin: 4px 0 8px 0;
              padding: 2px 0 6px 0;
              border-bottom: 1px dashed #cbd5e1;
              letter-spacing: 0.5px;
            }
            .filters-bar {
              background: #f8fafc;
              border: 1px solid #cbd5e1;
              border-radius: 4px;
              padding: 5px 12px;
              margin-bottom: 10px;
              display: flex;
              flex-wrap: wrap;
              gap: 16px;
              font-size: 10px;
            }
            .summary-cards-bar {
              display: grid;
              grid-template-columns: repeat(6, 1fr);
              gap: 8px;
              margin-bottom: 12px;
            }
            .stat-card {
              background: #f8fafc;
              border: 1px solid #cbd5e1;
              border-radius: 4px;
              padding: 6px 8px;
              text-align: center;
            }
            .stat-label {
              font-size: 8.5px;
              font-weight: 700;
              text-transform: uppercase;
              color: #475569;
            }
            .stat-value {
              font-size: 13px;
              font-weight: 800;
              color: #0f172a;
              margin-top: 2px;
            }
            table {
              width: 100%;
              border-collapse: collapse;
              margin-bottom: 14px;
            }
            thead th {
              background: #f1f5f9;
              color: #0f172a;
              font-size: 9.5px;
              font-weight: 700;
              text-transform: uppercase;
              padding: 6px 8px;
              border: 1px solid #cbd5e1;
              text-align: left;
            }
            td {
              padding: 5px 8px;
              font-size: 10px;
              border: 1px solid #e2e8f0;
            }
            .text-right { text-align: right; }
            .font-bold { font-weight: 700; }
            .bg-total { background: #f8fafc; font-weight: 800; }
            .head-indent { padding-left: 18px; color: #475569; font-size: 9.5px; }
            .footer-sign {
              margin-top: 24px;
              padding-top: 10px;
              display: flex;
              justify-content: space-between;
              font-size: 10px;
              border-top: 1px dashed #cbd5e1;
            }
          </style>
        </head>
        <body>
          <div class="report-container">
            <div class="form-header">
              <div class="header-logo-area">
                <img src="${logoDataUrl}" class="brand-logo" alt="Concordia College Peshawar Logo" />
                <div class="header-title-block"><h1>Concordia College Peshawar</h1></div>
              </div>
              <div class="meta-box">
                <div><strong>Printed Date:</strong> ${currentDateStr}</div>
                <div><strong>Challans:</strong> ${totals.challanCount}</div>
              </div>
            </div>

            <div class="center-calligraphy-title">Fee Summary Report - ${esc(monthLabel)}</div>

            <div class="filters-bar">
              <div><strong>Months:</strong> <span>${esc(monthLabel)}</span></div>
              <div><strong>Academic Session:</strong> <span>${esc(sessionName)}</span></div>
              <div><strong>Status Filter:</strong> <span>${esc(selectedStatus.toUpperCase())}</span></div>
              <div><strong>Recovery Rate:</strong> <span>${recoveryRate}%</span></div>
            </div>

            <div class="summary-cards-bar">
              <div class="stat-card"><div class="stat-label">Billed</div><div class="stat-value">${pkr(totals.billed)}</div></div>
              <div class="stat-card"><div class="stat-label">Discount</div><div class="stat-value" style="color:#059669;">${pkr(totals.discount)}</div></div>
              <div class="stat-card"><div class="stat-label">Net Payable</div><div class="stat-value">${pkr(totals.net)}</div></div>
              <div class="stat-card"><div class="stat-label">Paid</div><div class="stat-value" style="color:#1d4ed8;">${pkr(totals.paid)}</div></div>
              <div class="stat-card"><div class="stat-label">Pending</div><div class="stat-value" style="color:#b91c1c;">${pkr(totals.pending)}</div></div>
              <div class="stat-card"><div class="stat-label">Recovery</div><div class="stat-value">${recoveryRate}%</div></div>
            </div>

            <h3 style="font-size: 11px; margin: 8px 0 4px 0; text-transform: uppercase;">1. Fee Component Summary</h3>
            <table>
              <thead>
                <tr>
                  <th style="width: 40%;">Fee Component</th>
                  <th class="text-right">Billed</th>
                  <th class="text-right">Discount</th>
                  <th class="text-right">Paid</th>
                  <th class="text-right">Pending</th>
                </tr>
              </thead>
              <tbody>
                ${components.map(c => `
                  <tr>
                    <td class="font-bold">${esc(c.label)}</td>
                    <td class="text-right">${num(c.billed)}</td>
                    <td class="text-right" style="color:#059669;">${c.discount ? `- ${num(c.discount)}` : "0"}</td>
                    <td class="text-right">${num(c.paid)}</td>
                    <td class="text-right">${num(c.pending)}</td>
                  </tr>`).join("")}
              </tbody>
              <tfoot>
                <tr class="bg-total">
                  <td class="font-bold">TOTAL</td>
                  <td class="text-right font-bold">${pkr(totals.billed)}</td>
                  <td class="text-right font-bold" style="color:#059669;">- ${pkr(totals.discount)}</td>
                  <td class="text-right font-bold" style="color:#1d4ed8;">${pkr(totals.paid)}</td>
                  <td class="text-right font-bold" style="color:#b91c1c;">${pkr(totals.pending)}</td>
                </tr>
              </tfoot>
            </table>

            <h3 style="font-size: 11px; margin: 12px 0 4px 0; text-transform: uppercase;">2. Program & Class Breakdown</h3>
            <table>
              <thead>
                <tr>
                  <th style="width: 24px;">#</th>
                  <th>Program / Class</th>
                  <th class="text-right">Challans</th>
                  ${components.map(c => `<th class="text-right">${esc(c.label)}</th>`).join("")}
                  <th class="text-right">Discount</th>
                  <th class="text-right">Net</th>
                  <th class="text-right">Paid</th>
                  <th class="text-right">Pending</th>
                </tr>
              </thead>
              <tbody>
                ${groups.map((g, idx) => `
                  <tr>
                    <td>${idx + 1}</td>
                    <td class="font-bold" style="white-space: nowrap;">${esc(g.programName)} – ${esc(g.className)}</td>
                    <td class="text-right">${g.challanCount}</td>
                    ${components.map(c => `<td class="text-right">${num(groupCell(g, c.key))}</td>`).join("")}
                    <td class="text-right" style="color:#059669;">${num(g.discount)}</td>
                    <td class="text-right font-bold">${num(g.net)}</td>
                    <td class="text-right" style="color:#1d4ed8;">${num(g.paid)}</td>
                    <td class="text-right" style="color:#b91c1c;">${num(g.pending)}</td>
                  </tr>`).join("")}
              </tbody>
              <tfoot>
                <tr class="bg-total">
                  <td colspan="2" class="text-right font-bold">TOTAL</td>
                  <td class="text-right font-bold">${totals.challanCount}</td>
                  ${components.map(c => `<td class="text-right font-bold">${pkr(c.billed)}</td>`).join("")}
                  <td class="text-right font-bold" style="color:#059669;">${pkr(totals.discount)}</td>
                  <td class="text-right font-bold">${pkr(totals.net)}</td>
                  <td class="text-right font-bold" style="color:#1d4ed8;">${pkr(totals.paid)}</td>
                  <td class="text-right font-bold" style="color:#b91c1c;">${pkr(totals.pending)}</td>
                </tr>
              </tfoot>
            </table>

            <div class="footer-sign no-break">
              <div><strong>Prepared By:</strong> _____________________</div>
              <div><strong>Accounts Officer:</strong> _____________________</div>
              <div><strong>Audited By:</strong> _____________________</div>
              <div><strong>Principal / Director:</strong> _____________________</div>
            </div>
          </div>
        </body>
      </html>
    `;

    await openManagedPrintWindow({ report: true, html, title: `Fee Summary Report - ${monthLabel}`, toast });
  };

  const th = "py-2.5 px-3 font-semibold text-muted-foreground whitespace-nowrap";
  const td = "py-2 px-3 whitespace-nowrap text-right font-mono";
  const tf = "py-2.5 px-3 whitespace-nowrap text-right font-mono";

  return (
    <div className="space-y-4 max-w-full">
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
        <Button variant="ghost" size="sm" onClick={onBack} className="gap-2 text-xs font-semibold text-muted-foreground hover:text-foreground -ml-1 h-8">
          <ArrowLeft className="w-4 h-4" />
          Back to Reports
        </Button>

        <div className="flex flex-wrap items-center gap-2">
          {hasData && (
            <>
              <Button variant="outline" size="sm" onClick={handleExportExcel} className="gap-1.5 h-8 text-xs font-medium text-emerald-700 hover:text-emerald-800 border-emerald-300 hover:bg-emerald-50 dark:text-emerald-400 dark:border-emerald-800">
                <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
                Export to Excel
              </Button>
              <Button variant="outline" size="sm" onClick={handlePrint} className="gap-1.5 h-8 text-xs font-medium">
                <Printer className="w-3.5 h-3.5" />
                Print / Save as PDF
              </Button>
            </>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setSelectedSession(defaultSessionId);
              setSelectedMonths([currentMonthName]);
              setSelectedPrograms([]);
              setSelectedClasses([]);
              setSelectedStatus("all");
            }}
            className="h-8 px-2.5 text-xs text-muted-foreground gap-1"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Reset
          </Button>
        </div>
      </div>

      <Card className="border border-border/70 shadow-sm">
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="text-lg font-semibold flex items-center gap-2">
                <Layers className="w-5 h-5 text-emerald-600" />
                Fee Summary Report (Month-Wise)
              </CardTitle>
              <CardDescription>
                Tuition fee, every fee head, late fee and absentee fines billed in the selected months, with what is paid and what is still pending on each.
              </CardDescription>
            </div>
            {isFetching && (
              <Badge variant="outline" className="text-xs text-muted-foreground gap-1 animate-pulse">Refreshing...</Badge>
            )}
          </div>
        </CardHeader>

        <CardContent className="space-y-4">
          {/* Filters */}
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3 items-end bg-muted/20 p-3 rounded-lg border border-border/50">
            <div className="space-y-1">
              <Label className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">Months</Label>
              <MultiSelectFilter
                options={MONTH_NAMES.map(m => ({ value: m, label: m }))}
                selected={selectedMonths}
                onChange={(vals) => setSelectedMonths(MONTH_NAMES.filter(m => vals.includes(m)))}
                placeholder="Months"
                allLabel="All Months"
                triggerClassName="h-9 text-xs"
              />
            </div>

            <div className="space-y-1">
              <Label className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">Session</Label>
              <Select value={selectedSession} onValueChange={setSelectedSession}>
                <SelectTrigger className="h-9 text-xs"><SelectValue placeholder="All Sessions" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Sessions</SelectItem>
                  {academicSessions.map(s => {
                    const val = extractId(s);
                    return (
                      <SelectItem key={val} value={val}>
                        {s.name || s.sessionName || "Session"} {s.isActive ? "(Active)" : ""}
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1">
              <Label className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">Program</Label>
              <MultiSelectFilter
                options={programs.map(p => ({ value: extractId(p), label: p.name || p.programName || p.title }))}
                selected={selectedPrograms}
                onChange={handleProgramsChange}
                placeholder="Programs"
                allLabel="All Programs"
                defaultSelectedAll={false}
                triggerClassName="h-9 text-xs"
              />
            </div>

            <div className="space-y-1">
              <Label className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">Class</Label>
              <MultiSelectFilter
                options={availableClasses.map(c => ({ value: extractId(c), label: c.name || c.className }))}
                selected={selectedClasses}
                onChange={setSelectedClasses}
                placeholder="Classes"
                allLabel="All Classes"
                triggerClassName="h-9 text-xs"
              />
            </div>

            <div className="space-y-1">
              <Label className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">Challan Status</Label>
              <Select value={selectedStatus} onValueChange={setSelectedStatus}>
                <SelectTrigger className="h-9 text-xs"><SelectValue placeholder="All Statuses" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Statuses</SelectItem>
                  <SelectItem value="PAID">Paid Only</SelectItem>
                  <SelectItem value="PARTIAL">Partial Paid</SelectItem>
                  <SelectItem value="PENDING">Pending / Unpaid</SelectItem>
                  <SelectItem value="OVERDUE">Overdue</SelectItem>
                  <SelectItem value="SUPERSEDED">Carried Forward</SelectItem>
                  <SelectItem value="SETTLED">Settled</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {/* KPIs */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            {[
              { label: "Billed", value: totals.billed, sub: `${totals.challanCount} challans`, cls: "text-foreground" },
              { label: "Discount", value: totals.discount, sub: "On tuition fee", cls: "text-teal-700 dark:text-teal-400" },
              { label: "Net Payable", value: totals.net, sub: "Billed − discount", cls: "text-foreground" },
              { label: "Paid", value: totals.paid, sub: `${recoveryRate}% of net payable`, cls: "text-emerald-700 dark:text-emerald-400" },
              { label: "Pending", value: totals.pending, sub: totals.inactivePending > 0 ? `${pkr(totals.inactivePending)} from inactive students` : "Still owed", cls: "text-destructive" },
            ].map(k => (
              <Card key={k.label} className="p-3 border-border/60 bg-card/60 shadow-none">
                <div className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wide">{k.label}</div>
                <div className={`text-base font-bold mt-1 ${k.cls}`}>{pkr(k.value)}</div>
                <div className="text-[10px] text-muted-foreground mt-0.5">{k.sub}</div>
              </Card>
            ))}
          </div>

          {(totals.unrecorded > 0 || problems.length > 0) && (
            <div className="flex items-start gap-2 text-xs rounded-md border border-amber-200 bg-amber-50 text-amber-800 px-3 py-2 dark:bg-amber-950/30 dark:border-amber-900 dark:text-amber-300">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                {totals.unrecorded > 0 && (
                  <div>{pkr(totals.unrecorded)} is missing on older challans marked Paid / Settled (recorded before the new payment flow). It is not counted as paid or pending.</div>
                )}
                {problems.length > 0 && (
                  <div>{problems.length} challan(s) could not be read and are left out: {problems.slice(0, 5).map(p => p.challanNo).join(", ")}{problems.length > 5 ? "…" : ""}</div>
                )}
              </div>
            </div>
          )}

          {isLoading ? (
            <div className="flex flex-col items-center justify-center py-16 text-muted-foreground space-y-2">
              <div className="w-6 h-6 border-2 border-primary border-t-transparent rounded-full animate-spin" />
              <p className="text-xs">Computing fee summary...</p>
            </div>
          ) : !hasData ? (
            <div className="flex flex-col items-center justify-center p-10 text-center border border-dashed rounded-lg bg-muted/10 my-4 space-y-2">
              <AlertCircle className="w-8 h-8 text-muted-foreground" />
              <h3 className="font-semibold text-sm">No Challans Found for {monthLabel}</h3>
              <p className="text-xs text-muted-foreground">No fee records match the selected months and filters.</p>
            </div>
          ) : (
            <div className="space-y-6">
              {/* 1. Fee component summary */}
              <div className="space-y-2">
                <h4 className="text-xs font-bold text-foreground uppercase tracking-wider flex items-center gap-1.5">
                  <DollarSign className="w-4 h-4 text-primary" />
                  1. Fee Component Summary
                </h4>
                <div className="rounded-lg border border-border overflow-hidden">
                  <Table className="text-xs">
                    <TableHeader className="bg-muted/50">
                      <TableRow>
                        <TableHead className={th}>Fee Component</TableHead>
                        <TableHead className={`${th} text-right`}>Billed</TableHead>
                        <TableHead className={`${th} text-right`}>Discount</TableHead>
                        <TableHead className={`${th} text-right`}>Paid</TableHead>
                        <TableHead className={`${th} text-right`}>Pending</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {components.map(c => (
                        <TableRow key={c.key} className="hover:bg-muted/30">
                          <TableCell className="py-2 px-3 font-semibold">{c.label}</TableCell>
                          <TableCell className={td}>{num(c.billed)}</TableCell>
                          <TableCell className={`${td} text-teal-700 dark:text-teal-400`}>{c.discount ? `- ${num(c.discount)}` : "0"}</TableCell>
                          <TableCell className={`${td} text-emerald-700 dark:text-emerald-400`}>{num(c.paid)}</TableCell>
                          <TableCell className={`${td} text-destructive`}>{num(c.pending)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                    <tfoot>
                      <TableRow className="bg-muted/70 font-bold border-t-2">
                        <TableCell className="py-2.5 px-3 uppercase tracking-wider">Total</TableCell>
                        <TableCell className={tf}>{pkr(totals.billed)}</TableCell>
                        <TableCell className={`${tf} text-teal-700 dark:text-teal-400`}>- {pkr(totals.discount)}</TableCell>
                        <TableCell className={`${tf} text-emerald-700 dark:text-emerald-400`}>{pkr(totals.paid)}</TableCell>
                        <TableCell className={`${tf} text-destructive`}>{pkr(totals.pending)}</TableCell>
                      </TableRow>
                    </tfoot>
                  </Table>
                </div>
              </div>

              {/* 2. Program & Class breakdown */}
              <div className="space-y-2">
                <h4 className="text-xs font-bold text-foreground uppercase tracking-wider flex items-center gap-1.5">
                  <TrendingUp className="w-4 h-4 text-primary" />
                  2. Program &amp; Class Breakdown ({groups.length} Classes)
                </h4>
                <div className="rounded-lg border border-border overflow-hidden">
                  <div className="overflow-x-auto max-h-[50vh] overflow-y-auto">
                    <Table className="text-xs">
                      <TableHeader className="sticky top-0 bg-background z-10 shadow-xs">
                        <TableRow className="bg-muted/50 border-b">
                          <TableHead className={`${th} w-10`}>#</TableHead>
                          <TableHead className={th}>Program / Class</TableHead>
                          <TableHead className={`${th} text-right`}>Challans</TableHead>
                          {components.map(c => (
                            <TableHead key={c.key} className={`${th} text-right`}>{c.label}</TableHead>
                          ))}
                          <TableHead className={`${th} text-right`}>Discount</TableHead>
                          <TableHead className={`${th} text-right`}>Net</TableHead>
                          <TableHead className={`${th} text-right`}>Paid</TableHead>
                          <TableHead className={`${th} text-right`}>Pending</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {groups.map((g, idx) => (
                          <TableRow key={`${g.programId}_${g.classId}_${idx}`} className="hover:bg-muted/30">
                            <TableCell className="py-2 px-3 text-muted-foreground">{idx + 1}</TableCell>
                            <TableCell className="py-2 px-3 font-medium whitespace-nowrap">{g.programName} – {g.className}</TableCell>
                            <TableCell className="py-2 px-3 whitespace-nowrap text-right">{g.challanCount}</TableCell>
                            {components.map(c => (
                              <TableCell key={c.key} className={td}>{num(groupCell(g, c.key))}</TableCell>
                            ))}
                            <TableCell className={`${td} text-teal-700 dark:text-teal-400`}>{num(g.discount)}</TableCell>
                            <TableCell className={`${td} font-semibold`}>{num(g.net)}</TableCell>
                            <TableCell className={`${td} text-emerald-700 dark:text-emerald-300 font-medium`}>{num(g.paid)}</TableCell>
                            <TableCell className={`${td} text-destructive font-medium`}>{num(g.pending)}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                      <tfoot>
                        <TableRow className="bg-muted/70 font-bold border-t-2">
                          <TableCell colSpan={2} className="py-2.5 px-3 whitespace-nowrap text-right uppercase tracking-wider text-xs">Total</TableCell>
                          <TableCell className="py-2.5 px-3 whitespace-nowrap text-right">{totals.challanCount}</TableCell>
                          {components.map(c => (
                            <TableCell key={c.key} className={tf}>{pkr(c.billed)}</TableCell>
                          ))}
                          <TableCell className={`${tf} text-teal-700 dark:text-teal-400`}>{pkr(totals.discount)}</TableCell>
                          <TableCell className={tf}>{pkr(totals.net)}</TableCell>
                          <TableCell className={`${tf} text-emerald-700 dark:text-emerald-300`}>{pkr(totals.paid)}</TableCell>
                          <TableCell className={`${tf} text-destructive`}>{pkr(totals.pending)}</TableCell>
                        </TableRow>
                      </tfoot>
                    </Table>
                  </div>
                </div>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
};
