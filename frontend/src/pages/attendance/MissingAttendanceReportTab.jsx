import React, { useState, useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import {
  AlertCircle,
  CheckCircle2,
  ArrowLeft,
  ArrowRight,
  Search,
  Filter,
  Calendar,
  RotateCcw,
  User,
  Users,
  GraduationCap,
  BookOpen,
  FileSpreadsheet,
  Clock,
  Layers,
  ChevronRight,
  Printer,
  FileDown,
  Loader2,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { openManagedPrintWindow } from "@/lib/managedPrint";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  getProgramNames,
  getAcademicSessions,
  getMissingAttendanceClassesSummary,
  getMissingAttendanceStudentsSummary,
  getMissingAttendanceExportReport,
} from "../../../config/apis";

const extractId = (val) => {
  if (!val) return "";
  if (typeof val === "object") return String(val._id || val.id || "");
  return String(val);
};

// Generate branded official PDF / Print HTML for Missing Attendance Report
const generateMissingAttendancePdfHtml = ({
  reportData,
  date,
  programLabel,
  sessionLabel,
  scopeLabel = "All Classes & Sections",
  logoDataUrl = "/logo.png",
  beaconhouseLogoUrl = "/beaconhouse_logo.png",
}) => {
  const rows = reportData?.rows || [];
  const totals = reportData?.totals || {};

  const printedAt = new Date().toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });

  return `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <title>Missing_Attendance_Report_${date}</title>
      <style>
        @page {
          size: A4 landscape;
          margin: 10mm 12mm;
        }
        * {
          box-sizing: border-box;
          margin: 0;
          padding: 0;
        }
        body {
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
          color: #1e293b;
          background: #ffffff;
          font-size: 10.5px;
          line-height: 1.35;
          -webkit-print-color-adjust: exact !important;
          print-color-adjust: exact !important;
        }
        .header-container {
          display: flex;
          align-items: center;
          justify-content: space-between;
          border-bottom: 2.5px solid #ea580c;
          padding-bottom: 10px;
          margin-bottom: 12px;
        }
        .brand-section {
          display: flex;
          align-items: center;
          gap: 14px;
        }
        .brand-logo {
          height: 52px;
          width: auto;
          max-width: 110px;
          object-fit: contain;
        }
        .beaconhouse-logo {
          height: 38px;
          width: auto;
          max-width: 100px;
          object-fit: contain;
          opacity: 0.9;
        }
        .brand-text h1 {
          font-size: 17px;
          font-weight: 800;
          color: #ea580c;
          letter-spacing: 0.5px;
          text-transform: uppercase;
        }
        .brand-text p {
          font-size: 10px;
          color: #64748b;
          font-weight: 600;
          text-transform: uppercase;
          letter-spacing: 0.5px;
        }
        .report-meta {
          text-align: right;
        }
        .report-badge {
          display: inline-block;
          background: #fff1f2;
          color: #be123c;
          border: 1px solid #fecdd3;
          font-size: 9.5px;
          font-weight: 700;
          padding: 2px 8px;
          border-radius: 9999px;
          text-transform: uppercase;
          margin-bottom: 3px;
        }
        .report-meta h2 {
          font-size: 14px;
          font-weight: 700;
          color: #0f172a;
        }
        .report-meta p {
          font-size: 9.5px;
          color: #64748b;
          margin-top: 2px;
        }

        /* Filter Meta Strip */
        .meta-strip {
          display: grid;
          grid-template-columns: repeat(5, 1fr);
          gap: 8px;
          background: #f8fafc;
          border: 1px solid #e2e8f0;
          border-radius: 6px;
          padding: 6px 10px;
          margin-bottom: 12px;
        }
        .meta-item {
          display: flex;
          flex-direction: column;
        }
        .meta-label {
          font-size: 8.5px;
          text-transform: uppercase;
          font-weight: 700;
          color: #64748b;
          letter-spacing: 0.3px;
        }
        .meta-val {
          font-size: 10.5px;
          font-weight: 600;
          color: #0f172a;
          margin-top: 1px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }

        /* Stats Ribbon */
        .stats-strip {
          display: grid;
          grid-template-columns: repeat(6, 1fr);
          gap: 8px;
          margin-bottom: 12px;
        }
        .stat-card {
          border-radius: 6px;
          padding: 6px 8px;
          text-align: center;
          border: 1px solid #e2e8f0;
          background: #ffffff;
        }
        .stat-card.unmarked {
          background: #fff1f2;
          border-color: #fecdd3;
        }
        .stat-card.present {
          background: #f0fdf4;
          border-color: #bbf7d0;
        }
        .stat-card.leave {
          background: #eff6ff;
          border-color: #bfdbfe;
        }
        .stat-card.absent {
          background: #fef2f2;
          border-color: #fecaca;
        }
        .stat-label {
          font-size: 8.5px;
          text-transform: uppercase;
          font-weight: 700;
          color: #64748b;
        }
        .stat-val {
          font-size: 15px;
          font-weight: 800;
          margin-top: 1px;
        }

        /* Table */
        table {
          width: 100%;
          border-collapse: collapse;
          margin-bottom: 12px;
        }
        thead {
          display: table-header-group;
        }
        thead th {
          background: #0f172a;
          color: #ffffff;
          font-size: 9px;
          font-weight: 700;
          text-transform: uppercase;
          letter-spacing: 0.4px;
          padding: 6px 8px;
          border: 1px solid #0f172a;
          text-align: left;
        }
        thead th.center, tbody td.center, tfoot td.center {
          text-align: center;
        }
        tbody tr {
          page-break-inside: avoid;
        }
        tbody td {
          padding: 5px 8px;
          font-size: 9.5px;
          border: 1px solid #e2e8f0;
          color: #334155;
        }
        tbody tr:nth-child(even) {
          background-color: #f8fafc;
        }
        tbody tr.has-missing {
          background-color: #fff1f2 !important;
        }
        .unmarked-pill {
          display: inline-block;
          font-weight: 700;
          color: #be123c;
          background: #ffe4e6;
          border: 1px solid #fecdd3;
          border-radius: 4px;
          padding: 1px 6px;
          min-width: 24px;
          text-align: center;
        }
        .unmarked-zero {
          color: #15803d;
          font-weight: 600;
        }
        .present-val {
          color: #166534;
          font-weight: 700;
        }
        .leave-val {
          color: #1d4ed8;
          font-weight: 700;
        }
        .absent-val {
          color: #dc2626;
          font-weight: 700;
        }
        tfoot td {
          background: #f1f5f9;
          font-weight: 800;
          font-size: 10px;
          color: #0f172a;
          border: 1.5px solid #cbd5e1;
          padding: 6px 8px;
        }
        .footer {
          margin-top: 16px;
          display: flex;
          align-items: flex-end;
          justify-content: space-between;
          padding-top: 14px;
          border-top: 1px dashed #cbd5e1;
          font-size: 8.5px;
          color: #64748b;
          page-break-inside: avoid;
        }
        .sig-block {
          text-align: center;
          width: 140px;
        }
        .sig-line {
          border-top: 1px solid #94a3b8;
          margin-bottom: 4px;
        }
        .sig-label {
          font-weight: 700;
          text-transform: uppercase;
          font-size: 8px;
          color: #475569;
        }
      </style>
    </head>
    <body>
      <div class="header-container">
        <div class="brand-section">
          <img src="${logoDataUrl}" alt="Concordia Logo" class="brand-logo" />
          <div class="brand-text">
            <h1>CONCORDIA COLLEGE PESHAWAR</h1>
          </div>
        </div>
        <div class="report-meta">
          <div class="report-badge">Attendance Audit</div>
          <h2>Missing Attendance Report</h2>
          <p>Official Verification Document</p>
        </div>
      </div>

      <div class="meta-strip">
        <div class="meta-item">
          <span class="meta-label">Audit Date</span>
          <span class="meta-val">${date}</span>
        </div>
        <div class="meta-item">
          <span class="meta-label">Academic Session</span>
          <span class="meta-val">${sessionLabel}</span>
        </div>
        <div class="meta-item">
          <span class="meta-label">Program</span>
          <span class="meta-val">${programLabel}</span>
        </div>
        <div class="meta-item">
          <span class="meta-label">Class Scope</span>
          <span class="meta-val">${scopeLabel}</span>
        </div>
        <div class="meta-item">
          <span class="meta-label">Printed On</span>
          <span class="meta-val">${printedAt}</span>
        </div>
      </div>

      <div class="stats-strip">
        <div class="stat-card">
          <div class="stat-label">Total Classes / Sections</div>
          <div class="stat-val" style="color: #0f172a;">${totals.totalUnits || totals.totalClasses || rows.length}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Total Students</div>
          <div class="stat-val" style="color: #0f172a;">${totals.totalStudents}</div>
        </div>
        <div class="stat-card unmarked">
          <div class="stat-label" style="color: #be123c;">Unmarked Attendance</div>
          <div class="stat-val" style="color: #be123c;">${totals.unmarkedCount}</div>
        </div>
        <div class="stat-card present">
          <div class="stat-label" style="color: #166534;">Present Count</div>
          <div class="stat-val" style="color: #166534;">${totals.presentCount}</div>
        </div>
        <div class="stat-card leave">
          <div class="stat-label" style="color: #1d4ed8;">Leave Count</div>
          <div class="stat-val" style="color: #1d4ed8;">${totals.leaveCount}</div>
        </div>
        <div class="stat-card absent">
          <div class="stat-label" style="color: #dc2626;">Absent Count</div>
          <div class="stat-val" style="color: #dc2626;">${totals.absentCount}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label" style="color: #0284c7;">Short Leave</div>
          <div class="stat-val" style="color: #0284c7;">${totals.shortLeaveCount ?? 0}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label" style="color: #7c3aed;">On Holiday (sections)</div>
          <div class="stat-val" style="color: #7c3aed;">${totals.holidayUnits ?? 0}</div>
        </div>
      </div>

      <table>
        <thead>
          <tr>
            <th style="width: 28px;" class="center">#</th>
            <th style="width: 140px;">Program Name</th>
            <th style="width: 110px;">Class Name</th>
            <th style="width: 85px;">Section</th>
            <th style="width: 80px;" class="center">Enrolled</th>
            <th style="width: 80px;" class="center">Status</th>
            <th style="width: 75px;" class="center">Unmarked</th>
            <th style="width: 60px;" class="center">Present</th>
            <th style="width: 60px;" class="center">Leave</th>
            <th style="width: 60px;" class="center">Absent</th>
            <th style="width: 60px;" class="center">Short Leave</th>
          </tr>
        </thead>
        <tbody>
          ${rows.length === 0 ? `
            <tr>
              <td colspan="11" class="center" style="padding: 24px; color: #64748b;">
                No class or section records found matching the active filters for ${date}.
              </td>
            </tr>
          ` : rows.map((r, idx) => {
            const hasMissing = Number(r.unmarkedCount) > 0;
            const isHoliday = r.status === 'HOLIDAY';
            const statusText = isHoliday ? `Holiday${r.holidayTitle ? ` (${r.holidayTitle})` : ''}` : r.status === 'NO_STUDENTS' ? 'No students' : hasMissing ? 'Missing' : 'Marked';
            const statusColor = isHoliday ? '#7c3aed' : hasMissing ? '#be123c' : '#166534';
            return `
              <tr class="${hasMissing ? 'has-missing' : ''}">
                <td class="center font-mono" style="color: #64748b;">${idx + 1}</td>
                <td style="font-weight: 600; color: #0f172a;">${r.programName || '—'}</td>
                <td style="font-weight: 600;">${r.className || '—'}</td>
                <td>${r.sectionName ? r.sectionName : '—'}</td>
                <td class="center font-semibold">${r.totalStudents || 0}</td>
                <td class="center" style="font-weight: 700; color: ${statusColor};">
                  ${statusText}
                </td>
                <td class="center">
                  ${hasMissing ? `<span class="unmarked-pill">${r.unmarkedCount}</span>` : `<span class="unmarked-zero">0</span>`}
                </td>
                <td class="center present-val">${r.presentCount || 0}</td>
                <td class="center leave-val">${r.leaveCount || 0}</td>
                <td class="center absent-val">${r.absentCount || 0}</td>
                <td class="center" style="color: #0284c7;">${r.shortLeaveCount || 0}</td>
              </tr>
            `;
          }).join('')}
        </tbody>
        <tfoot>
          <tr>
            <td colspan="6" style="text-align: right; padding-right: 12px; font-weight: 700;">Total Summary (${rows.length} Classes / Sections)</td>
            <td class="center" style="color: #be123c; font-weight: 700;">${totals.unmarkedCount}</td>
            <td class="center" style="color: #166534; font-weight: 700;">${totals.presentCount}</td>
            <td class="center" style="color: #1d4ed8; font-weight: 700;">${totals.leaveCount}</td>
            <td class="center" style="color: #dc2626; font-weight: 700;">${totals.absentCount}</td>
            <td class="center" style="color: #0284c7; font-weight: 700;">${totals.shortLeaveCount ?? 0}</td>
          </tr>
        </tfoot>
      </table>

      <div class="footer">
        <div>
          <div>Generated by <strong>Concordia College Management System</strong></div>
          <div style="margin-top: 2px;">This is an electronically generated attendance audit report for official institutional administration.</div>
        </div>
        <div style="display: flex; gap: 40px;">
          <div class="sig-block">
            <div class="sig-line"></div>
            <div class="sig-label">Attendance Officer</div>
          </div>
          <div class="sig-block">
            <div class="sig-line"></div>
            <div class="sig-label">Principal / Academic Head</div>
          </div>
        </div>
      </div>
    </body>
    </html>
  `;
};

export default function MissingAttendanceReportTab({ onBack }) {
  // Navigation drilldown state
  // viewLevel: "classes" | "students"
  const [viewLevel, setViewLevel] = useState("classes");
  const [selectedClassSection, setSelectedClassSection] = useState(null);

  // Global report filters
  const [selectedProgramId, setSelectedProgramId] = useState("*");
  const [selectedDate, setSelectedDate] = useState(format(new Date(), "yyyy-MM-dd"));
  const [selectedSessionId, setSelectedSessionId] = useState("all");

  // Students table filters
  const [studentSearchQuery, setStudentSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("ALL");

  // Query programs
  const { data: programs = [], isLoading: isLoadingPrograms } = useQuery({
    queryKey: ["programs"],
    queryFn: getProgramNames,
  });

  // Query academic sessions
  const { data: academicSessions = [], isLoading: isLoadingSessions } = useQuery({
    queryKey: ["academicSessions"],
    queryFn: getAcademicSessions,
  });

  const activeSession = React.useMemo(() => {
    return (
      academicSessions.find(
        (s) => s.isActive === true || s.isActive === "true" || s.isCurrent || s.status === "ACTIVE"
      ) ||
      academicSessions[0] ||
      null
    );
  }, [academicSessions]);
  const activeSessionId = activeSession ? String(activeSession.id || activeSession._id || "") : "";

  // Pre-select active academic session
  useEffect(() => {
    if (activeSessionId && (selectedSessionId === "all" || !selectedSessionId)) {
      setSelectedSessionId(activeSessionId);
    }
  }, [activeSessionId, selectedSessionId]);

  const effectiveSessionId =
    selectedSessionId && selectedSessionId !== "all"
      ? selectedSessionId
      : (activeSessionId || undefined);

  // Level 1: Classes & Sections Summary Query
  const {
    data: classesSummaryData,
    isLoading: isLoadingClasses,
    isFetching: isFetchingClasses,
    refetch: refetchClasses,
  } = useQuery({
    queryKey: [
      "missingAttendanceClassesSummary",
      selectedProgramId,
      selectedDate,
      effectiveSessionId,
    ],
    queryFn: () =>
      getMissingAttendanceClassesSummary({
        programId: selectedProgramId !== "*" ? selectedProgramId : undefined,
        date: selectedDate,
        sessionId: effectiveSessionId,
      }),
    enabled: viewLevel === "classes" && (!isLoadingSessions || !!effectiveSessionId),
  });

  // Level 2: Students Summary Query (Direct drilldown from class)
  const {
    data: studentsSummaryData,
    isLoading: isLoadingStudents,
    isFetching: isFetchingStudents,
    refetch: refetchStudents,
  } = useQuery({
    queryKey: [
      "missingAttendanceStudentsSummary",
      selectedClassSection?.classId,
      selectedClassSection?.sectionId,
      selectedDate,
      effectiveSessionId,
    ],
    queryFn: () =>
      getMissingAttendanceStudentsSummary({
        classId: selectedClassSection?.classId,
        sectionId: selectedClassSection?.sectionId || undefined,
        date: selectedDate,
        sessionId: effectiveSessionId,
      }),
    enabled:
      viewLevel === "students" &&
      !!selectedClassSection?.classId,
  });

  // Transition from classes overview to students detail
  const handleSelectClassSection = (unit) => {
    setSelectedClassSection(unit);
    setViewLevel("students");
  };

  // Back Navigation Handlers
  const handleBackToClasses = () => {
    setViewLevel("classes");
    setSelectedClassSection(null);
  };

  const { toast } = useToast();
  const [isExportingPdf, setIsExportingPdf] = useState(false);

  // PDF Export / Print Handler
  const handleExportPdf = async (targetUnit = null) => {
    setIsExportingPdf(true);
    // Open print window immediately inside user action to circumvent browser popup blockers
    const printWindow = window.open("", "_blank");

    try {
      let logoDataUrl = "/logo.png";
      try {
        const res = await fetch("/logo.png");
        if (res.ok) {
          const blob = await res.blob();
          logoDataUrl = await new Promise((resolve) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result);
            reader.readAsDataURL(blob);
          });
        }
      } catch (err) {
        logoDataUrl = window.location.origin + "/logo.png";
      }

      let beaconhouseLogoUrl = "/beaconhouse_logo.png";
      try {
        const res2 = await fetch("/beaconhouse_logo.png");
        if (res2.ok) {
          const blob2 = await res2.blob();
          beaconhouseLogoUrl = await new Promise((resolve) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result);
            reader.readAsDataURL(blob2);
          });
        }
      } catch (err) {
        beaconhouseLogoUrl = window.location.origin + "/beaconhouse_logo.png";
      }

      const activeSession = academicSessions.find(
        (s) => String(s._id || s.id) === String(selectedSessionId)
      );
      const sessionLabel = activeSession?.name || activeSession?.sessionName || "All Sessions";

      const activeProgram = programs.find(
        (p) => String(extractId(p)) === String(selectedProgramId)
      );
      const programLabel = activeProgram?.name || activeProgram?.programName || (selectedProgramId === "*" ? "All Programs" : "Program");

      const classId = targetUnit?.classId || undefined;
      const sectionId = targetUnit?.sectionId || undefined;
      const scopeLabel = targetUnit
        ? `${targetUnit.className}${targetUnit.sectionName ? ` — Section ${targetUnit.sectionName}` : ""}`
        : (selectedProgramId !== "*" ? `${programLabel} (All Classes)` : "All Programs & Classes");

      const reportData = await getMissingAttendanceExportReport({
        programId: selectedProgramId !== "*" ? selectedProgramId : undefined,
        classId,
        sectionId,
        date: selectedDate,
        sessionId: selectedSessionId !== "all" ? selectedSessionId : undefined,
      });

      if (!reportData?.rows || reportData.rows.length === 0) {
        toast({
          title: "No Data Available",
          description: `No attendance records or classes found for ${selectedDate}.`,
          variant: "destructive",
        });
        printWindow?.close?.();
        return;
      }

      const htmlContent = generateMissingAttendancePdfHtml({
        reportData,
        date: selectedDate,
        programLabel,
        sessionLabel,
        scopeLabel,
        logoDataUrl,
        beaconhouseLogoUrl,
      });

      await openManagedPrintWindow({ report: true,
        html: htmlContent,
        title: `Missing_Attendance_Report_${selectedDate}`,
        toast,
        printWindow,
      });
    } catch (error) {
      console.error("Missing Attendance Export error:", error);
      toast({
        title: "Export Failed",
        description: error.message || "Failed to generate missing attendance PDF report.",
        variant: "destructive",
      });
      printWindow?.close?.();
    } finally {
      setIsExportingPdf(false);
    }
  };

  // Filtered students for Level 3 table
  const filteredStudents = (studentsSummaryData?.students || []).filter((s) => {
    if (statusFilter !== "ALL") {
      if (statusFilter === "MISSING" && !s.isMissing) return false;
      if (statusFilter !== "MISSING") {
        if (s.isMissing) return false;
        if (String(s.status).toUpperCase() !== statusFilter) return false;
      }
    }

    if (studentSearchQuery.trim()) {
      const q = studentSearchQuery.toLowerCase();
      const matchRoll = (s.rollNumber || "").toLowerCase().includes(q);
      const matchName = (s.studentName || "").toLowerCase().includes(q);
      const matchFather = (s.fatherName || "").toLowerCase().includes(q);
      return matchRoll || matchName || matchFather;
    }

    return true;
  });

  return (
    <div className="space-y-6 max-w-full">
      {/* Top Header & Breadcrumb Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-2 border-b border-border/60">
        <div className="flex items-center gap-2 flex-wrap">
          {viewLevel === "classes" && onBack && (
            <Button
              variant="outline"
              size="sm"
              onClick={onBack}
              className="gap-1.5 text-xs font-semibold shadow-xs hover:bg-muted"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Back to Reports
            </Button>
          )}

          {viewLevel === "students" && (
            <Button
              variant="outline"
              size="sm"
              onClick={handleBackToClasses}
              className="gap-1.5 text-xs font-semibold shadow-xs hover:bg-muted"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Back to Classes
            </Button>
          )}

          {/* Breadcrumb Trail */}
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground ml-1">
            <span
              onClick={handleBackToClasses}
              className={`hover:text-foreground cursor-pointer ${
                viewLevel === "classes" ? "font-bold text-foreground" : ""
              }`}
            >
              Classes Overview
            </span>

            {selectedClassSection && (
              <>
                <ChevronRight className="w-3.5 h-3.5 text-muted-foreground/60" />
                <span className="font-bold text-foreground">
                  {selectedClassSection.displayName || `${selectedClassSection.className}${selectedClassSection.sectionName ? ` — ${selectedClassSection.sectionName}` : ""}`}
                </span>
              </>
            )}
          </div>
        </div>

        {/* Global Filter Bar (Only active when in Level 1 or read-only badge in Level 2/3) */}
        {viewLevel === "classes" ? (
          <div className="flex items-center gap-2 flex-wrap">
            {/* Program Filter */}
            <div className="w-48 sm:w-56">
              <Select
                value={selectedProgramId}
                onValueChange={setSelectedProgramId}
                disabled={isLoadingPrograms}
              >
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue placeholder="All Programs" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="*">All Programs</SelectItem>
                  {programs.map((p) => {
                    const id = extractId(p);
                    const name = p.name || p.programName || "Program";
                    return (
                      <SelectItem key={id} value={id}>
                        {name}
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
            </div>

            {/* Date Filter */}
            <div className="relative">
              <Input
                type="date"
                value={selectedDate}
                onChange={(e) => setSelectedDate(e.target.value)}
                className="h-8 text-xs w-36"
              />
            </div>

            {/* Session Filter */}
            {academicSessions.length > 0 && (
              <div className="w-36">
                <Select
                  value={selectedSessionId}
                  onValueChange={setSelectedSessionId}
                >
                  <SelectTrigger className="h-8 text-xs">
                    <SelectValue placeholder="Session" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All Sessions</SelectItem>
                    {academicSessions.map((s) => (
                      <SelectItem key={s._id || s.id} value={s._id || s.id}>
                        {s.name || s.sessionName || "Session"}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            <Button
              variant="outline"
              size="sm"
              onClick={() => refetchClasses()}
              className="h-8 px-2 text-xs"
              title="Refresh Attendance Summary"
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </Button>

            <Button
              variant="outline"
              size="sm"
              onClick={() => handleExportPdf(null)}
              disabled={isExportingPdf || isLoadingClasses}
              className="h-8 gap-1.5 text-xs font-semibold shadow-2xs hover:bg-muted"
              title="Print or Export Missing Attendance Audit Report to PDF"
            >
              {isExportingPdf ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />
              ) : (
                <Printer className="w-3.5 h-3.5 text-primary" />
              )}
              <span>Export PDF / Print</span>
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-2 text-xs text-muted-foreground flex-wrap">
            <Badge variant="outline" className="font-mono text-xs gap-1.5 py-1">
              <Calendar className="w-3.5 h-3.5 text-primary" />
              Date: {selectedDate}
            </Badge>

            <Button
              variant="outline"
              size="sm"
              onClick={() => handleExportPdf(selectedClassSection)}
              disabled={isExportingPdf}
              className="h-8 gap-1.5 text-xs font-semibold shadow-2xs hover:bg-muted"
              title="Print or Export Attendance Audit Report to PDF"
            >
              {isExportingPdf ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />
              ) : (
                <Printer className="w-3.5 h-3.5 text-primary" />
              )}
              <span>Export PDF / Print</span>
            </Button>
          </div>
        )}
      </div>

      {/* =========================================================================
          LEVEL 1: CLASSES & SECTIONS GRID VIEW
          ========================================================================= */}
      {viewLevel === "classes" && (
        <div className="space-y-5">
          {/* Summary Metric Ribbon */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3.5">
            <Card className="shadow-2xs border-border/80 bg-card rounded-2xl">
              <CardContent className="p-5 flex items-center justify-between">
                <div>
                  <p className="text-xs font-medium text-muted-foreground">
                    Total Classes / Sections
                  </p>
                  <h3 className="text-2xl font-bold mt-1 text-foreground">
                    {isLoadingClasses ? (
                      <Skeleton className="h-8 w-14" />
                    ) : (
                      classesSummaryData?.summary?.totalUnits || 0
                    )}
                  </h3>
                </div>
                <div className="p-2.5 rounded-xl bg-primary/10 text-primary">
                  <Layers className="w-5 h-5" />
                </div>
              </CardContent>
            </Card>

            <Card className="shadow-2xs border-emerald-200 dark:border-emerald-950 bg-emerald-50/30 dark:bg-emerald-950/20 rounded-2xl">
              <CardContent className="p-5 flex items-center justify-between">
                <div>
                  <p className="text-xs font-semibold text-emerald-800 dark:text-emerald-400">
                    Attendance Complete
                  </p>
                  <h3 className="text-2xl font-bold mt-1 text-emerald-700 dark:text-emerald-300">
                    {isLoadingClasses ? (
                      <Skeleton className="h-8 w-14" />
                    ) : (
                      classesSummaryData?.summary?.completeUnits || 0
                    )}
                  </h3>
                </div>
                <div className="p-2.5 rounded-xl bg-emerald-600/10 text-emerald-600 dark:text-emerald-400">
                  <CheckCircle2 className="w-5 h-5" />
                </div>
              </CardContent>
            </Card>

            <Card className="shadow-2xs border-rose-200 dark:border-rose-950 bg-rose-50/30 dark:bg-rose-950/20 rounded-2xl">
              <CardContent className="p-5 flex items-center justify-between">
                <div>
                  <p className="text-xs font-semibold text-rose-800 dark:text-rose-400">
                    Missing Attendance
                  </p>
                  <h3 className="text-2xl font-bold mt-1 text-rose-700 dark:text-rose-300">
                    {isLoadingClasses ? (
                      <Skeleton className="h-8 w-14" />
                    ) : (
                      classesSummaryData?.summary?.missingUnits || 0
                    )}
                  </h3>
                </div>
                <div className="p-2.5 rounded-xl bg-rose-600/10 text-rose-600 dark:text-rose-400">
                  <AlertCircle className="w-5 h-5" />
                </div>
              </CardContent>
            </Card>

            <Card className="shadow-2xs border-violet-200 dark:border-violet-950 bg-violet-50/30 dark:bg-violet-950/20 rounded-2xl">
              <CardContent className="p-5 flex items-center justify-between">
                <div>
                  <p className="text-xs font-semibold text-violet-800 dark:text-violet-400">
                    On Holiday
                  </p>
                  <h3 className="text-2xl font-bold mt-1 text-violet-700 dark:text-violet-300">
                    {isLoadingClasses ? (
                      <Skeleton className="h-8 w-14" />
                    ) : (
                      classesSummaryData?.summary?.holidayUnits || 0
                    )}
                  </h3>
                </div>
                <div className="p-2.5 rounded-xl bg-violet-600/10 text-violet-600 dark:text-violet-400">
                  <CheckCircle2 className="w-5 h-5" />
                </div>
              </CardContent>
            </Card>

            <Card className="shadow-2xs border-slate-200 dark:border-border bg-slate-50/50 dark:bg-card/50 rounded-2xl">
              <CardContent className="p-5 flex items-center justify-between">
                <div>
                  <p className="text-xs font-medium text-muted-foreground">
                    No Students Enrolled
                  </p>
                  <h3 className="text-2xl font-bold mt-1 text-muted-foreground">
                    {isLoadingClasses ? (
                      <Skeleton className="h-8 w-14" />
                    ) : (
                      classesSummaryData?.summary?.noStudentsUnits || 0
                    )}
                  </h3>
                </div>
                <div className="p-2.5 rounded-xl bg-muted text-muted-foreground">
                  <Users className="w-5 h-5" />
                </div>
              </CardContent>
            </Card>
          </div>

          {/* Cards Grid Skeleton Loader */}
          {isLoadingClasses && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
              {Array.from({ length: 8 }).map((_, i) => (
                <Card key={i} className="rounded-2xl p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <Skeleton className="h-5 w-28 rounded-md" />
                    <Skeleton className="h-5 w-20 rounded-full" />
                  </div>
                  <Skeleton className="h-4 w-full" />
                  <Skeleton className="h-4 w-3/4" />
                  <div className="pt-2 border-t border-border/60">
                    <Skeleton className="h-8 w-full rounded-lg" />
                  </div>
                </Card>
              ))}
            </div>
          )}

          {/* Empty State */}
          {!isLoadingClasses && (!classesSummaryData?.units || classesSummaryData.units.length === 0) && (
            <div className="rounded-2xl border border-dashed border-border p-12 text-center bg-card">
              <Layers className="w-10 h-10 text-muted-foreground/60 mx-auto mb-3" />
              <h3 className="text-base font-bold text-foreground">No Classes Found</h3>
              <p className="text-xs text-muted-foreground mt-1 max-w-sm mx-auto">
                No classes or sections match the selected program filter. Try selecting "All Programs" or a different date.
              </p>
            </div>
          )}

          {/* Classes & Sections Grid */}
          {!isLoadingClasses && classesSummaryData?.units?.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
              {classesSummaryData.units.map((unit, idx) => {
                const isNoStudents = unit.isNoStudents || unit.status === "NO_STUDENTS" || unit.totalStudents === 0;
                const isHoliday = !isNoStudents && unit.status === "HOLIDAY";
                const isGreen = !isNoStudents && unit.isComplete;
                // Holiday (purple) > complete (green) > missing (red)
                const tone = isHoliday
                  ? { card: "bg-violet-50/30 dark:bg-violet-950/10 border-violet-300 dark:border-violet-800/60 hover:border-violet-500", text: "text-violet-700 dark:text-violet-400", badge: "bg-violet-100/60 dark:bg-violet-950 text-violet-800 dark:text-violet-300 border-violet-300" }
                  : isGreen
                    ? { card: "bg-emerald-50/20 dark:bg-emerald-950/10 border-emerald-300 dark:border-emerald-800/60 hover:border-emerald-500", text: "text-emerald-700 dark:text-emerald-400", badge: "bg-emerald-100/60 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 border-emerald-300" }
                    : { card: "bg-rose-50/20 dark:bg-rose-950/10 border-rose-300 dark:border-rose-800/60 hover:border-rose-500", text: "text-rose-700 dark:text-rose-400", badge: "bg-rose-100/60 dark:bg-rose-950 text-rose-800 dark:text-rose-300 border-rose-300" };
                const statusText = isHoliday ? `Holiday${unit.holidayTitle ? ` · ${unit.holidayTitle}` : ""}` : isGreen ? "Complete" : "Missing Attendance";

                if (isNoStudents) {
                  return (
                    <div
                      key={`${unit.classId}-${unit.sectionId || 'nosec'}-${idx}`}
                      onClick={() => handleSelectClassSection(unit)}
                      className="group relative overflow-hidden rounded-2xl border border-slate-200 dark:border-border bg-slate-50/70 dark:bg-card/50 p-5 flex flex-col justify-between transition-all duration-200 cursor-pointer shadow-2xs hover:border-slate-400 dark:hover:border-slate-600"
                    >
                      <div>
                        {/* Status Header Badge (Gray / Neutral) */}
                        <div className="flex items-center justify-between gap-2 mb-3.5">
                          <div className="flex items-center gap-1.5">
                            <AlertCircle className="w-4 h-4 text-slate-400 shrink-0" />
                            <span className="text-[11px] font-bold tracking-tight text-slate-500 dark:text-slate-400">
                              No Students Enrolled
                            </span>
                          </div>

                          <Badge
                            variant="outline"
                            className="text-[10px] font-mono px-2 py-0.5 border bg-slate-100 dark:bg-muted text-slate-500 dark:text-slate-400 border-slate-200 dark:border-border"
                          >
                            0 Enrolled
                          </Badge>
                        </div>

                        {/* Program Name */}
                        <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-500 dark:text-slate-400 mb-1 truncate">
                          <GraduationCap className="w-3.5 h-3.5 shrink-0" />
                          <span className="truncate">{unit.programName || "General Program"}</span>
                        </div>

                        {/* Class Title */}
                        <h4 className="font-bold text-base text-slate-700 dark:text-slate-300 tracking-tight">
                          {unit.className}
                        </h4>
                        {unit.sectionName && (
                          <p className="text-xs font-medium text-slate-400 mt-0.5">
                            Section: <span className="text-slate-600 dark:text-slate-300 font-semibold">{unit.sectionName}</span>
                          </p>
                        )}

                        {/* Informative Disabled Message */}
                        <div className="mt-4 p-3 rounded-xl bg-slate-100/80 dark:bg-muted/40 border border-slate-200/60 dark:border-border text-xs text-slate-500 font-medium leading-relaxed">
                          No active students enrolled. Attendance is not applicable.
                        </div>
                      </div>

                      {/* Bottom Action Footer: Small Circle Arrow */}
                      <div className="mt-4 pt-3 border-t border-slate-200/60 dark:border-border/60 flex items-center justify-end">
                        <div
                          className="w-7 h-7 rounded-full flex items-center justify-center bg-slate-100 dark:bg-muted text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-border group-hover:bg-slate-200 dark:group-hover:bg-muted/80 transition-colors shadow-2xs"
                        >
                          <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
                        </div>
                      </div>
                    </div>
                  );
                }

                return (
                  <div
                    key={`${unit.classId}-${unit.sectionId || 'nosec'}-${idx}`}
                    onClick={() => handleSelectClassSection(unit)}
                    className={`group relative overflow-hidden rounded-2xl border p-5 flex flex-col justify-between transition-all duration-200 cursor-pointer shadow-2xs hover:shadow-md ${tone.card}`}
                  >
                    <div>
                      {/* Status Header Badge */}
                      <div className="flex items-center justify-between gap-2 mb-3.5">
                        <div className="flex items-center gap-1.5">
                          {isGreen || isHoliday ? (
                            <CheckCircle2 className={`w-4 h-4 shrink-0 ${tone.text}`} />
                          ) : (
                            <AlertCircle className={`w-4 h-4 shrink-0 ${tone.text}`} />
                          )}
                          <span className={`text-[11px] font-bold tracking-tight truncate ${tone.text}`}>{statusText}</span>
                        </div>

                        <Badge
                          variant="outline"
                          className={`text-[10px] font-mono px-2 py-0.5 border ${tone.badge}`}
                        >
                          {isHoliday ? "Holiday" : isGreen ? "Marked" : `${unit.missingStudents} missing`}
                        </Badge>
                      </div>

                      {/* Program Name */}
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-primary/80 dark:text-primary mb-1 truncate">
                        <GraduationCap className="w-3.5 h-3.5 shrink-0" />
                        <span className="truncate">{unit.programName || "General Program"}</span>
                      </div>

                      {/* Class Title */}
                      <h4 className="font-bold text-base text-foreground tracking-tight group-hover:text-primary transition-colors">
                        {unit.className}
                      </h4>
                      {unit.sectionName && (
                        <p className="text-xs font-medium text-muted-foreground mt-0.5">
                          Section: <span className="text-foreground font-semibold">{unit.sectionName}</span>
                        </p>
                      )}

                      {/* Enrolled Students & Status */}
                      <div className="mt-4 space-y-2 text-xs">
                        <div className="flex items-center justify-between text-muted-foreground">
                          <span>Active Students:</span>
                          <span className="font-semibold text-foreground">
                            {unit.totalStudents} enrolled
                          </span>
                        </div>

                        <div className="flex items-center justify-between text-muted-foreground">
                          <span>Daily Attendance:</span>
                          <span className={`font-semibold ${tone.text}`}>
                            {isHoliday ? "Not needed (holiday)" : `${unit.markedStudents} / ${unit.totalStudents} marked`}
                          </span>
                        </div>
                        {!isHoliday && unit.markedStudents > 0 && (
                          <div className="flex items-center justify-between text-muted-foreground">
                            <span>Counts:</span>
                            <span className="font-mono font-semibold text-foreground text-right">
                              P = {unit.presentCount}, A = {unit.absentCount}, LV = {unit.leaveCount}, SL = {unit.shortLeaveCount}
                            </span>
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Bottom Action Footer: Small Circle Arrow */}
                    <div className="mt-4 pt-3 border-t border-border/50 flex items-center justify-end">
                      <div
                        className={`w-7 h-7 rounded-full flex items-center justify-center transition-all duration-200 shadow-2xs ${
                          isGreen
                            ? "bg-emerald-50 text-emerald-800 border border-emerald-200 group-hover:bg-emerald-600 group-hover:text-white dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800 dark:group-hover:bg-emerald-600 dark:group-hover:text-white"
                            : "bg-rose-50 text-rose-800 border border-rose-200 group-hover:bg-rose-600 group-hover:text-white dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800 dark:group-hover:bg-rose-600 dark:group-hover:text-white"
                        }`}
                      >
                        <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* =========================================================================
          LEVEL 2: STUDENT ATTENDANCE TABLE VIEW
          ========================================================================= */}
      {viewLevel === "students" && (
        <div className="space-y-4">
          {/* Header Banner */}
          <div className="p-4 rounded-2xl bg-card border border-border shadow-2xs space-y-3">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <GraduationCap className="w-5 h-5 text-primary shrink-0" />
                  <span className="text-xs font-semibold px-2.5 py-0.5 rounded-full bg-primary/10 text-primary border border-primary/20">
                    {selectedClassSection?.programName || studentsSummaryData?.program?.name || "General Program"}
                  </span>
                  <h3 className="font-bold text-lg text-foreground">
                    {selectedClassSection?.className}
                    {selectedClassSection?.sectionName ? ` — Section ${selectedClassSection.sectionName}` : ""}
                  </h3>
                </div>
                <p className="text-xs text-muted-foreground mt-1">
                  Daily Attendance Audit for <span className="font-semibold text-foreground">{selectedDate}</span>
                </p>
              </div>

              {/* Status Breakdown Badges */}
              <div className="flex items-center gap-2 flex-wrap">
                <Badge variant="outline" className="text-xs py-1">
                  Total: {studentsSummaryData?.summary?.totalStudents ?? 0}
                </Badge>
                <Badge className="bg-emerald-600 hover:bg-emerald-600 text-white text-xs py-1">
                  Present: {studentsSummaryData?.summary?.presentCount ?? 0}
                </Badge>
                <Badge className="bg-rose-600 hover:bg-rose-600 text-white text-xs py-1">
                  Absent: {studentsSummaryData?.summary?.absentCount ?? 0}
                </Badge>
                <Badge className="bg-blue-600 hover:bg-blue-600 text-white text-xs py-1">
                  Leave: {studentsSummaryData?.summary?.leaveCount ?? 0}
                </Badge>
                <Badge className="bg-sky-600 hover:bg-sky-600 text-white text-xs py-1">
                  Short Leave: {studentsSummaryData?.summary?.shortLeaveCount ?? 0}
                </Badge>
                {studentsSummaryData?.holidayTitle && (
                  <Badge className="bg-violet-600 hover:bg-violet-600 text-white text-xs py-1">
                    Holiday: {studentsSummaryData.holidayTitle}
                  </Badge>
                )}
                {(studentsSummaryData?.summary?.missingCount ?? 0) > 0 && (
                  <Badge variant="destructive" className="bg-red-600 text-white font-bold text-xs py-1 animate-pulse">
                    Missing: {studentsSummaryData?.summary?.missingCount}
                  </Badge>
                )}
              </div>
            </div>

            {/* In-Table Filter & Search Toolbar */}
            <div className="pt-2 border-t border-border/50 flex flex-col sm:flex-row items-center justify-between gap-3">
              <div className="relative w-full sm:w-72">
                <Search className="w-3.5 h-3.5 text-muted-foreground absolute left-2.5 top-2.5" />
                <Input
                  placeholder="Search student name or roll..."
                  value={studentSearchQuery}
                  onChange={(e) => setStudentSearchQuery(e.target.value)}
                  className="pl-8 h-8 text-xs"
                />
              </div>

              <div className="flex items-center gap-2 w-full sm:w-auto">
                <span className="text-xs text-muted-foreground shrink-0">Filter Status:</span>
                <Select value={statusFilter} onValueChange={setStatusFilter}>
                  <SelectTrigger className="h-8 text-xs w-36">
                    <SelectValue placeholder="All Statuses" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ALL">All Students</SelectItem>
                    <SelectItem value="MISSING">Missing Only</SelectItem>
                    <SelectItem value="PRESENT">Present</SelectItem>
                    <SelectItem value="ABSENT">Absent</SelectItem>
                    <SelectItem value="LEAVE">Leave</SelectItem>
                    <SelectItem value="SHORT_LEAVE">Short Leave</SelectItem>
                    <SelectItem value="HOLIDAY">Holiday</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
          </div>

          {/* Students Table */}
          <div className="rounded-2xl border border-border bg-card overflow-hidden shadow-2xs">
            <Table>
              <TableHeader className="bg-muted/50">
                <TableRow>
                  <TableHead className="w-16 font-bold text-xs">#</TableHead>
                  <TableHead className="font-bold text-xs min-w-[190px]">Student Info</TableHead>
                  <TableHead className="font-bold text-xs">Status</TableHead>
                  <TableHead className="font-bold text-xs">Recorded At</TableHead>
                  <TableHead className="font-bold text-xs">Marked By</TableHead>
                  <TableHead className="font-bold text-xs">Notes</TableHead>
                </TableRow>
              </TableHeader>

              <TableBody>
                {isLoadingStudents && (
                  Array.from({ length: 6 }).map((_, i) => (
                    <TableRow key={i}>
                      <TableCell><Skeleton className="h-4 w-6" /></TableCell>
                      <TableCell><Skeleton className="h-5 w-40" /></TableCell>
                      <TableCell><Skeleton className="h-6 w-20 rounded-full" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-20" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-24" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-16" /></TableCell>
                    </TableRow>
                  ))
                )}

                {!isLoadingStudents && filteredStudents.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} className="text-center py-10 text-muted-foreground text-xs">
                      No student records match the active search or status filter.
                    </TableCell>
                  </TableRow>
                )}

                {!isLoadingStudents && filteredStudents.map((st, idx) => {
                  const isMissing = st.isMissing;
                  const statusUpper = String(st.status || "").toUpperCase();

                  return (
                    <TableRow
                      key={st.studentId || idx}
                      className={isMissing ? "bg-rose-50/30 dark:bg-rose-950/20" : ""}
                    >
                      <TableCell className="font-mono text-xs text-muted-foreground">
                        {idx + 1}
                      </TableCell>
                      <TableCell className="min-w-[190px]">
                        <div className="flex flex-col min-w-0">
                          <span className="font-semibold text-xs text-foreground leading-tight truncate">
                            {st.studentName}
                          </span>
                          <div className="text-[10px] text-muted-foreground leading-tight truncate mt-0.5 flex items-center gap-1.5">
                            <span className="font-mono font-bold text-foreground/80 bg-muted px-1.5 py-0.5 rounded border border-border/50 text-[9px] shrink-0">
                              #{st.rollNumber || "—"}
                            </span>
                            <span className="truncate">
                              S/D of {st.fatherName || "—"}
                            </span>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell>
                        {isMissing ? (
                          <Badge
                            variant="destructive"
                            className="bg-red-600 hover:bg-red-600 text-white font-bold text-[10px] uppercase gap-1"
                          >
                            <AlertCircle className="w-3 h-3" />
                            Unmarked / Missing
                          </Badge>
                        ) : statusUpper === "PRESENT" ? (
                          <Badge className="bg-emerald-600 hover:bg-emerald-600 text-white font-semibold text-[10px]">
                            Present
                          </Badge>
                        ) : statusUpper === "ABSENT" ? (
                          <Badge className="bg-rose-600 hover:bg-rose-600 text-white font-semibold text-[10px]">
                            Absent
                          </Badge>
                        ) : statusUpper === "LEAVE" ? (
                          <Badge className="bg-blue-600 hover:bg-blue-600 text-white font-semibold text-[10px]">
                            Leave
                          </Badge>
                        ) : statusUpper === "SHORT_LEAVE" ? (
                          <Badge className="bg-sky-600 hover:bg-sky-600 text-white font-semibold text-[10px]">
                            Short Leave
                          </Badge>
                        ) : statusUpper === "HOLIDAY" ? (
                          <Badge className="bg-violet-600 hover:bg-violet-600 text-white font-semibold text-[10px]">
                            Holiday
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="text-[10px] font-semibold">
                            {statusUpper || "Unknown"}
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground font-mono">
                        {st.markedAt
                          ? format(new Date(st.markedAt), "hh:mm a")
                          : isMissing
                          ? "—"
                          : "—"}
                      </TableCell>
                      <TableCell className="text-xs font-medium text-foreground">
                        {st.markedByName && st.markedByName !== "—" ? (
                          <span className="inline-flex items-center gap-1.5 text-foreground">
                            <User className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                            <span>{st.markedByName}</span>
                          </span>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground max-w-xs truncate">
                        {st.notes || "—"}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </div>
      )}
    </div>
  );
}
