import React, { useEffect, useMemo, useRef, useState } from "react";
import { DatePicker } from "@/components/ui/date-picker";
import { MonthPicker } from "@/components/ui/month-picker";
import { useNavigate } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  BarChart, Bar, LineChart, Line, PieChart, Pie, Cell, LabelList,
  XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend,
} from "recharts";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  AlertTriangle, ArrowLeft, ArrowUpDown, ExternalLink, FileDown, FileSpreadsheet,
  Info, Loader2, Play, Printer, RefreshCw, Wrench,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import CheckboxMultiSelect from "@/components/ui/CheckboxMultiSelect";
import SearchableSelect from "@/components/ui/SearchableSelect";
import { ModernChartCard, MODERN_CHART_COLORS } from "@/components/ui/modern-charts";
import {
  extractReadableApiError,
  runReportQuery,
  runReportInlineAction,
  getAcademicSessions,
  getPrograms,
  getClasses,
  getSections,
  getSubjects,
  getExams,
  getDepartments,
  getTeachers,
  getAllStaff,
  getFeeHeads,
  getWallets,
  getFinanceCategories,
  getGradeSchemes,
  searchStudents,
  getStudentExamIds,
  userWho,
} from "../../../config/apis";
import { hasPermission } from "@/lib/navigation.jsx";
import ResultCardsView, { ResultCardSkeleton } from "./ResultCardsView";
import ComplaintListDialog from "./ComplaintListDialog";
import {
  applyCellNotes,
  blankMarksSheet,
  exportReportWorkbook,
  printOrExportPdfReport,
} from "./reportExport";

const CHART_PALETTE = [
  MODERN_CHART_COLORS.primary || "hsl(28 100% 48%)",
  MODERN_CHART_COLORS.success,
  MODERN_CHART_COLORS.secondary,
  MODERN_CHART_COLORS.teal,
  MODERN_CHART_COLORS.danger,
];

// Compact money ticks (Rs 1.2Cr / 4.5L / 45K) and full amounts for labels and tooltips
const compactMoney = (v) => {
  const n = Number(v) || 0;
  const a = Math.abs(n);
  if (a >= 1e7) return `Rs ${(n / 1e7).toFixed(a >= 1e8 ? 0 : 1)}Cr`;
  if (a >= 1e5) return `Rs ${(n / 1e5).toFixed(a >= 1e6 ? 0 : 1)}L`;
  if (a >= 1e3) return `Rs ${(n / 1e3).toFixed(a >= 1e4 ? 0 : 1)}K`;
  return `Rs ${Math.round(n)}`;
};
const fullMoney = (v) => `Rs ${Math.round(Number(v) || 0).toLocaleString()}`;

const toChartNumber = (val) => {
  const num = Number(val);
  return Number.isFinite(num) ? num : 0;
};

export function normalizeChartSpec(ch) {
  if (!ch || typeof ch !== "object") {
    return { type: "bar", title: "", subtitle: "", xKey: "name", nameKey: "name", dataKey: "value", series: [], data: [], isEmpty: true };
  }
  const type = String(ch.type || "bar").toLowerCase();
  const xKey = ch.xKey || ch.nameKey || "name";
  const nameKey = ch.nameKey || ch.xKey || "name";
  const fallbackKey = ch.dataKey || ch.yKey || "value";
  const rawSeries = Array.isArray(ch.series) && ch.series.length > 0
    ? ch.series
    : [{ dataKey: fallbackKey, label: ch.yLabel || ch.title || fallbackKey }];

  const series = rawSeries
    .map((s, idx) => {
      const key = s?.dataKey || s?.key || fallbackKey;
      if (!key) return null;
      return {
        dataKey: key,
        label: s?.label || s?.name || key,
        color: s?.color || CHART_PALETTE[idx % CHART_PALETTE.length],
      };
    })
    .filter(Boolean);

  const primaryDataKey = ch.dataKey || ch.yKey || series[0]?.dataKey || "value";
  const rawData = Array.isArray(ch.data) ? ch.data : [];

  const coercedData = rawData.map((row) => {
    if (!row || typeof row !== "object") return row;
    const next = { ...row };
    if (type === "pie") {
      next[primaryDataKey] = toChartNumber(row[primaryDataKey]);
    } else {
      for (const s of series) {
        next[s.dataKey] = toChartNumber(row[s.dataKey]);
      }
    }
    return next;
  });

  if (type === "pie") {
    const positiveSlices = coercedData.filter((d) => toChartNumber(d?.[primaryDataKey]) > 0);
    return {
      ...ch,
      type: "pie",
      xKey,
      nameKey,
      dataKey: primaryDataKey,
      series,
      data: positiveSlices,
      isEmpty: positiveSlices.length === 0,
    };
  }

  return {
    ...ch,
    type: type === "line" ? "line" : "bar",
    xKey,
    nameKey,
    dataKey: primaryDataKey,
    series,
    data: coercedData,
    isEmpty: coercedData.length === 0 || series.length === 0,
  };
}

const toArray = (res, nestedKey) => {
  if (Array.isArray(res)) return res;
  if (nestedKey && Array.isArray(res?.[nestedKey])) return res[nestedKey];
  if (Array.isArray(res?.data)) return res.data;
  if (Array.isArray(res?.rows)) return res.rows;
  return [];
};

const getId = (item) => String(item?._id || item?.id || "");

export function formatStudentOptionLabel(s) {
  if (!s) return "";
  const roll = s.rollNumber || s.rollNo || "";
  const name =
    [s.fName, s.lName].map((p) => String(p || "").trim()).filter(Boolean).join(" ") ||
    s.name ||
    s.studentName ||
    "Student";
  const father = s.fatherName || s.fatherOrguardian || s.parentOrGuardianName || "";
  const prog = s.program?.name || s.programId?.name || s.programName || "";
  const cls = s.class?.name || s.classId?.name || s.className || "";
  const sec = s.section?.name || s.sectionId?.name || s.sectionName || "";
  const acad =
    prog && cls && sec
      ? `${prog}--${cls}-${sec}`
      : prog && cls
      ? `${prog}--${cls}`
      : [prog, cls, sec].filter(Boolean).join("-");
  const nameFather = father ? `${name}/${father}` : name;
  return `${roll ? `${roll} -- ` : ""}${nameFather}${acad ? ` (${acad})` : ""}`;
}

export const OPTIONS_SOURCE_MAP = {
  sessions: "session",
  session: "session",
  programs: "program",
  program: "program",
  classes: "class",
  class: "class",
  sections: "section",
  section: "section",
  subjects: "subject",
  subject: "subject",
  exams: "exam",
  exam: "exam",
  examNames: "examName",
  examPrograms: "examProgram",
  studentExams: "studentExam",
  departments: "department",
  department: "department",
  teachers: "teacher",
  teacher: "teacher",
  staff: "staff",
  cashiers: "cashier",
  cashier: "cashier",
  feeHeads: "feeHead",
  feeHead: "feeHead",
  wallets: "wallet",
  wallet: "wallet",
  financeCategories: "financeCategory",
  students: "student",
  student: "student",
  gradeSchemes: "gradeScheme",
  gradeScheme: "gradeScheme",
};

const SINGLE_SELECT_KEYS = new Set([
  "basis",
  "dueWindowDays",
  "leaveMode",
  "dataStatus",
  "firstInstStatus",
  "receiptStatus",
  "gradeSchemeId",
  "studentId",
  "examId",
  "examProgram",
]);

const CASCADE_DOWNSTREAM = {
  departmentId: ["programId", "classId", "sectionId", "subjectId", "examId", "teacherId", "staffId"],
  sessionId: ["examId", "examName", "examProgram"],
  examName: ["classId"],
  // A program passed in from a drilldown is replaced by the program of the picked exam
  examProgram: ["programId", "classId", "sectionId"],
  studentId: ["examIds"],
  programId: ["classId", "sectionId", "subjectId", "examId"],
  classId: ["sectionId", "subjectId", "examId"],
};

export function formatExamOptionLabel(exam) {
  if (!exam) return "";
  const name = exam.examName || exam.name || "Untitled Exam";
  const progName = exam.programId?.name || exam.program?.name || exam.programName || "";
  const className = exam.classId?.name || exam.class?.name || exam.className || "";
  const sessionName = exam.sessionId?.name || exam.session || "";
  const scope = [progName, className].filter(Boolean).join(" — ");
  const sessionSuffix = sessionName ? ` [${sessionName}]` : "";
  return scope ? `${name} — ${scope}${sessionSuffix}` : `${name}${sessionSuffix}`;
}

export function buildExamOption(exam) {
  const keywords = [
    exam?.examName || exam?.name,
    exam?.programId?.name || exam?.program?.name || exam?.programName,
    exam?.programId?.code || exam?.program?.code,
    exam?.classId?.name || exam?.class?.name || exam?.className,
    exam?.sessionId?.name || exam?.session,
    exam?.type,
  ]
    .filter(Boolean)
    .join(" ");
  return {
    value: getId(exam),
    label: formatExamOptionLabel(exam),
    keywords,
  };
}

export function resolveFilterKind(filter) {
  if (!filter) return "text";
  if (filter.type && !["select", "multiselect"].includes(filter.type)) {
    return filter.type;
  }
  if (filter.optionsSource && OPTIONS_SOURCE_MAP[filter.optionsSource]) {
    return OPTIONS_SOURCE_MAP[filter.optionsSource];
  }
  return filter.type || "text";
}

export function isMultiSelectFilter(filter) {
  if (!filter) return false;
  const kind = resolveFilterKind(filter);
  if (["date", "month", "number", "text", "student", "gradeScheme"].includes(kind)) {
    return false;
  }
  if (SINGLE_SELECT_KEYS.has(filter.key)) return false;
  if (filter.multi === false || filter.multiple === false) return false;
  return true;
}

export function parseFilterValues(raw) {
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v ?? "").trim()).filter((v) => v && !/^(all|\*)$/i.test(v));
  }
  if (!raw) return [];
  return String(raw)
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v && !/^(all|\*)$/i.test(v));
}

export function formatFilterValues(selected = []) {
  const clean = (Array.isArray(selected) ? selected : [])
    .map((v) => String(v ?? "").trim())
    .filter((v) => v && !/^(all|\*)$/i.test(v));
  return clean.join(",");
}

export function stripAllSentinelOptions(options = []) {
  return (Array.isArray(options) ? options : []).filter(
    (opt) => opt && !/^(all|\*)$/i.test(String(opt.value ?? "").trim())
  );
}

export function resolveActionKey(actionDef) {
  return actionDef?.name || actionDef?.key || "";
}

export function buildActionInitialForm(actionDef, row = null) {
  const initialForm = {};
  (actionDef?.fields || []).forEach((fld) => {
    const fieldTarget = fld.rowKey || fld.key;
    const rowVal =
      row?.[fieldTarget] ??
      row?.actionContext?.[fieldTarget] ??
      row?._meta?.[fieldTarget];
    initialForm[fld.key] = rowVal ?? fld.defaultValue ?? "";
  });
  return initialForm;
}

export function transformCollectionRegisterPayload(rawPayload, appliedFilters = {}) {
  if (!rawPayload || !Array.isArray(rawPayload.rows)) return rawPayload;

  const parseAmt = (val) => {
    if (typeof val === "number") return val;
    if (!val) return 0;
    const num = String(val).replace(/[^0-9.-]+/g, "");
    return Number(num) || 0;
  };

  const formatRs = (n) => `Rs ${Math.round(Number(n) || 0).toLocaleString()}`;

  let tuitionCollected = 0;
  let arrearsCollected = 0;
  let absenteeCollected = 0;
  let absenteeCount = 0;
  const otherRowsMap = new Map();

  rawPayload.rows.forEach((row) => {
    const name = String(row.headName || "").trim();
    const amt = parseAmt(row._raw?.collected ?? row.collected);
    const count = Number((row._raw?.receipts ?? parseAmt(row.receipts)) || 1);

    if (/tuition/i.test(name)) {
      tuitionCollected += amt;
    } else if (/arrear/i.test(name)) {
      arrearsCollected += amt;
    } else if (/absent/i.test(name)) {
      absenteeCollected += amt;
      absenteeCount += count;
    } else {
      const existing = otherRowsMap.get(name) || { name, collected: 0, receipts: 0 };
      existing.collected += amt;
      existing.receipts += count;
      otherRowsMap.set(name, existing);
    }
  });

  const totalTuition = tuitionCollected + arrearsCollected;

  const rowsList = [];
  if (totalTuition > 0 || !rawPayload.rows.some((r) => !/tuition|arrear/i.test(r.headName))) {
    rowsList.push({
      headName: "Tuition Fee",
      collected: totalTuition,
      receipts: 0,
    });
  }

  otherRowsMap.forEach((v) => {
    rowsList.push({
      headName: v.name,
      collected: v.collected,
      receipts: v.receipts,
    });
  });

  if (absenteeCollected > 0) {
    rowsList.push({
      headName: "Absentee Fine",
      collected: absenteeCollected,
      receipts: absenteeCount,
    });
  }

  const selectedHeads = parseFilterValues(appliedFilters?.feeHeadId);
  let filteredRowsList = rowsList;
  if (selectedHeads.length > 0) {
    const isTuitionSelected = selectedHeads.some((v) => /tuition/i.test(v));
    const isAbsenteeSelected = selectedHeads.some((v) => /absent/i.test(v));
    filteredRowsList = rowsList.filter((r) => {
      const lower = r.headName.toLowerCase();
      if (/tuition/i.test(lower)) return isTuitionSelected;
      if (/absent/i.test(lower)) return isAbsenteeSelected;
      return selectedHeads.some((sh) => {
        const shLower = String(sh).toLowerCase();
        return lower === shLower || lower.includes(shLower) || shLower.includes(lower);
      });
    });
  }

  filteredRowsList.sort((a, b) => {
    if (a.headName === "Tuition Fee") return -1;
    if (b.headName === "Tuition Fee") return 1;
    return b.collected - a.collected;
  });

  const totalCollected = filteredRowsList.reduce((s, r) => s + r.collected, 0);

  const formattedRows = filteredRowsList.map((r, idx) => {
    const pct = totalCollected > 0 ? ((r.collected / totalCollected) * 100).toFixed(1) : "0.0";
    return {
      id: `head-${idx}`,
      headName: r.headName,
      collected: formatRs(r.collected),
      receipts: r.receipts ? r.receipts.toLocaleString() : undefined,
      pct: `${pct}%`,
      _raw: {
        headName: r.headName,
        collected: r.collected,
        receipts: r.receipts,
      },
    };
  });

  const chartData = filteredRowsList.map((r) => ({
    name: r.headName,
    value: r.collected,
  }));
  const charts = chartData.length > 0 ? [{
    type: "bar",
    title: "Collection by Fee Head",
    xKey: "name",
    dataKey: "value",
    data: chartData,
    height: 260,
  }] : [];

  const totalsRow = {
    headName: "TOTAL",
    collected: formatRs(totalCollected),
    pct: "100%",
  };

  const rawOpts = rawPayload.rawExtra?.filterOptions?.feeHeadId || [];
  const processedOpts = [
    { value: "all", label: "All Fee Heads" },
    { value: "tuition", label: "Tuition Fee" },
  ];

  const seenLabels = new Set(["tuition fee", "all fee heads", "arrears settled"]);

  rowsList.forEach((r) => {
    const lower = r.headName.toLowerCase();
    if (seenLabels.has(lower)) return;
    seenLabels.add(lower);
    const isAbsentee = /absent/i.test(r.headName);
    const origOpt = rawOpts.find((o) => {
      const ol = String(o.label || "").trim().toLowerCase();
      return isAbsentee ? /absent/i.test(ol) : ol === lower;
    });
    const val = origOpt ? origOpt.value : (isAbsentee ? "absentee" : r.headName);
    processedOpts.push({
      value: String(val),
      label: r.headName,
      amount: origOpt?.amount,
    });
  });

  rawOpts.forEach((opt) => {
    const l = String(opt.label || "").toLowerCase();
    if (seenLabels.has(l) || /arrear/i.test(l)) return;
    if (/absent/i.test(l)) {
      if (!seenLabels.has("absentee fine")) {
        seenLabels.add("absentee fine");
        processedOpts.push({
          value: "absentee",
          label: "Absentee Fine",
          amount: opt.amount,
        });
      }
      return;
    }
    seenLabels.add(l);
    processedOpts.push({
      value: String(opt.value),
      label: opt.label,
      amount: opt.amount,
    });
  });

  const tuitionOnlyCollected = filteredRowsList.find((r) => /tuition/i.test(r.headName))?.collected || 0;
  const lateFeeTotal = filteredRowsList.find((r) => /late/i.test(r.headName))?.collected || 0;
  const headsTotal = totalCollected - tuitionOnlyCollected - lateFeeTotal;

  const kpis = (rawPayload.kpis || []).map((k) => {
    if (k.key === "tuitionCollected") {
      return { ...k, value: formatRs(tuitionOnlyCollected), rawValue: tuitionOnlyCollected };
    }
    if (k.key === "headsCollected") {
      return { ...k, value: formatRs(headsTotal), rawValue: headsTotal };
    }
    if (k.key === "lateFeeCollected") {
      return { ...k, value: formatRs(lateFeeTotal), rawValue: lateFeeTotal };
    }
    if (k.key === "collected") {
      return { ...k, value: formatRs(totalCollected), rawValue: totalCollected };
    }
    return k;
  });

  return {
    ...rawPayload,
    secondaryTables: [],
    rows: formattedRows,
    charts,
    totalsRow,
    kpis,
    rawExtra: {
      ...rawPayload.rawExtra,
      filterOptions: {
        ...(rawPayload.rawExtra?.filterOptions || {}),
        feeHeadId: processedOpts,
      },
    },
  };
}

/**
 * Unified Concordia ERP Report Engine view reproducing the sample report book layout:
 * - Primary Theme & White header with Concordia branding & report purpose
 * - Interactive filter controls + FILTER / SELECTED VALUE table
 * - AT-A-GLANCE SUMMARY (4 KPI cards)
 * - Optional Recharts visualizations + custom extra slot
 * - Sortable REPORT DETAILS table with totals, drill-down, & inline actions
 * - Export PDF | Export Excel | Print toolbar & Confidential footer
 */
/**
 * Quick search for a secondary table. A "group" heading row (_tone: "group") stays when it or any row under it
 * matches; a matching heading keeps all its rows.
 */
export const searchSecondaryRows = (rows = [], columns = [], query = "") => {
  const q = query.trim().toLowerCase();
  if (!q) return rows;
  const hit = (r) => columns.some((c) => String(r[c.key] ?? "").toLowerCase().includes(q));
  const out = [];
  let group = null;
  let groupHit = false;
  let groupAdded = false;
  for (const r of rows) {
    if (r._tone === "group") {
      group = r;
      groupHit = hit(r);
      groupAdded = groupHit;
      if (groupHit) out.push(r);
      continue;
    }
    if (groupHit || hit(r)) {
      if (group && !groupAdded) {
        out.push(group);
        groupAdded = true;
      }
      out.push(r);
    }
  }
  return out;
};

export const ReportEngineView = ({
  reportKey,
  initialFilters = {},
  onDrillDown,
  onBack,
  extraSheets = [],
  renderExtraContent,
  compact = false,
}) => {
  const { toast } = useToast();
  const navigate = useNavigate();

  const [filters, setFilters] = useState(() => ({ ...initialFilters }));
  const [appliedFilters, setAppliedFilters] = useState(() => ({ ...initialFilters }));
  const [localSearch, setLocalSearch] = useState("");
  const [sortConfig, setSortConfig] = useState({ key: null, dir: "asc" });
  const [studentQuery, setStudentQuery] = useState("");
  const [actionModal, setActionModal] = useState({ open: false, action: null, row: null, form: {} });
  // Export of a report with notes in its cells (e.g. teacher names): asks whether to include them
  const [pendingExport, setPendingExport] = useState(null);
  const { data: currentUser } = useQuery({ queryKey: ["currentUser"], queryFn: userWho, staleTime: 60_000, retry: false });
  // Row details shown in a dialog (row.dialog = { title, columns, rows })
  const [rowDialog, setRowDialog] = useState(null);
  const [childScreen, setChildScreen] = useState(null);
  const [childSearch, setChildSearch] = useState("");
  const [secondarySearch, setSecondarySearch] = useState({}); // secondary table index -> quick search text

  useEffect(() => {
    setFilters({ ...initialFilters });
    setAppliedFilters({ ...initialFilters });
    setLocalSearch("");
    setSortConfig({ key: null, dir: "asc" });
    setChildScreen(null);
    setChildSearch("");
    setSecondarySearch({});
  }, [reportKey]);

  const { data: rawPayload, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: ["report-engine", reportKey, appliedFilters],
    queryFn: () => runReportQuery(reportKey, appliedFilters),
    enabled: Boolean(reportKey),
    keepPreviousData: false,
  });

  const payload = useMemo(() => {
    if (!rawPayload) return rawPayload;
    if (reportKey === "fees-collection-register") {
      return transformCollectionRegisterPayload(rawPayload, appliedFilters);
    }
    return rawPayload;
  }, [reportKey, rawPayload, appliedFilters]);

  // "session-start" / "session-end" defaults need the active session's dates
  const usesSessionDates = (payload?.report?.filterSchema || []).some((f) => ["session-start", "session-end"].includes(f.defaultValue));
  const { data: sessionList = [], isFetched: sessionsFetched } = useQuery({
    queryKey: ["ref-sessions"],
    queryFn: () => getAcademicSessions().then((r) => toArray(r)),
    enabled: usesSessionDates,
    staleTime: 5 * 60_000,
  });
  const activeSessionDoc = sessionList.find((x) => x.isActive === true || x.isActive === "true");

  // The report's default filter values, shown in the filters (the server applies the same ones when a filter is
  // empty). "today" / "this-month" / "this-year" are this computer's local date, so the report opens on the real current day.
  const schemaDefaults = useMemo(() => {
    const now = new Date();
    const ymd = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const out = {};
    (payload?.report?.filterSchema || []).forEach((f) => {
      if (f.defaultValue === undefined || f.defaultValue === null || f.defaultValue === "") return;
      const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
      const tokens = {
        today: ymd,
        "this-month": ymd.slice(0, 7),
        "this-year": ymd.slice(0, 4),
        "month-start": `${ymd.slice(0, 7)}-01`,
        "month-end": `${ymd.slice(0, 7)}-${String(monthEnd).padStart(2, "0")}`,
        "session-start": activeSessionDoc?.startDate ? String(activeSessionDoc.startDate).slice(0, 10) : "",
        "session-end": activeSessionDoc?.endDate ? String(activeSessionDoc.endDate).slice(0, 10) : "",
      };
      const value = tokens[f.defaultValue] ?? f.defaultValue;
      if (value !== "") out[f.key] = value;
    });
    return out;
  }, [payload?.report?.filterSchema, activeSessionDoc]);
  const defaultsAppliedFor = useRef(null);
  useEffect(() => {
    if (!payload?.report?.filterSchema || defaultsAppliedFor.current === reportKey) return;
    if (usesSessionDates && !sessionsFetched) return; // wait for the session dates
    defaultsAppliedFor.current = reportKey;
    if (Object.keys(schemaDefaults).length === 0) return;
    const fill = (prev) => {
      const next = { ...prev };
      Object.entries(schemaDefaults).forEach(([k, v]) => { if (next[k] === undefined || next[k] === "") next[k] = v; });
      return next;
    };
    setFilters(fill);
    setAppliedFilters(fill);
  }, [payload?.report?.filterSchema, schemaDefaults, reportKey, usesSessionDates, sessionsFetched]);

  const schemaTypes = useMemo(() => {
    const set = new Set();
    (payload?.report?.filterSchema || []).forEach((f) => set.add(resolveFilterKind(f)));
    return set;
  }, [payload?.report?.filterSchema]);

  // Lazy server-side filtered lookup queries — only fetch reference lists required by filterSchema
  const { data: sessions = [] } = useQuery({
    queryKey: ["ref-sessions"],
    queryFn: () => getAcademicSessions().then((r) => toArray(r)),
    enabled: schemaTypes.has("session"),
    staleTime: 5 * 60_000,
  });

  // Preselect active academic session by default if not set
  useEffect(() => {
    if (schemaTypes.has("session") && sessions && sessions.length > 0 && !filters.sessionId) {
      const active = sessions.find((s) => s.isActive === true || s.isActive === "true") || sessions[0];
      if (active) {
        const activeId = getId(active);
        setFilters((prev) => (prev.sessionId ? prev : { ...prev, sessionId: activeId }));
        setAppliedFilters((prev) => (prev.sessionId ? prev : { ...prev, sessionId: activeId }));
      }
    }
  }, [schemaTypes, sessions, filters.sessionId]);
  const { data: exams = [] } = useQuery({
    queryKey: [
      "ref-exams",
      filters.sessionId || "",
      filters.programId || "",
      filters.classId || "",
    ],
    queryFn: () =>
      getExams({
        sessionId: filters.sessionId || undefined,
        programId: filters.programId || undefined,
        classId: filters.classId || undefined,
      }).then((r) => toArray(r)),
    enabled: schemaTypes.has("exam") || schemaTypes.has("examName") || schemaTypes.has("examProgram") || schemaTypes.has("studentExam"),
    staleTime: 60_000,
  });
  const selectedExam = useMemo(
    () => exams.find((e) => getId(e) === String(filters.examId || "")) || null,
    [exams, filters.examId]
  );
  // "Exam & Program" value is "<exam name>||<programId>"
  const effectiveProgramId =
    filters.programId || getId(selectedExam?.programId) || String(filters.examProgram || "").split("||")[1] || "";
  const effectiveClassId = filters.classId || getId(selectedExam?.classId);
  const effectiveSessionId = filters.sessionId || getId(selectedExam?.sessionId);

  const { data: programs = [] } = useQuery({
    queryKey: ["ref-programs", filters.departmentId || ""],
    queryFn: () =>
      getPrograms(filters.departmentId ? { departmentId: filters.departmentId } : {}).then((r) =>
        toArray(r)
      ),
    enabled: schemaTypes.has("program") || schemaTypes.has("class") || schemaTypes.has("classSection"),
    staleTime: 60_000,
  });
  const { data: classes = [] } = useQuery({
    queryKey: ["ref-classes", effectiveProgramId || "", filters.departmentId || ""],
    queryFn: () =>
      getClasses({
        programId: effectiveProgramId || undefined,
        departmentId: filters.departmentId || undefined,
      }).then((r) => toArray(r)),
    enabled: schemaTypes.has("class") || schemaTypes.has("section") || schemaTypes.has("classSection"),
    staleTime: 60_000,
  });
  const { data: sections = [] } = useQuery({
    queryKey: ["ref-sections", effectiveClassId || "", effectiveProgramId || ""],
    queryFn: () =>
      getSections({
        classId: effectiveClassId || undefined,
        programId: effectiveProgramId || undefined,
      }).then((r) => toArray(r)),
    enabled: schemaTypes.has("section") || schemaTypes.has("classSection"),
    staleTime: 60_000,
  });
  const { data: subjects = [] } = useQuery({
    queryKey: [
      "ref-subjects",
      effectiveProgramId || "",
      effectiveClassId || "",
      effectiveSessionId || "",
    ],
    queryFn: () =>
      getSubjects({
        programId: effectiveProgramId || undefined,
        classId: effectiveClassId || undefined,
        sessionId: effectiveSessionId || undefined,
      }).then((r) => toArray(r)),
    enabled: schemaTypes.has("subject"),
    staleTime: 60_000,
  });
  const { data: departments = [] } = useQuery({
    queryKey: ["ref-departments"],
    queryFn: () => getDepartments().then((r) => toArray(r)),
    enabled: schemaTypes.has("department"),
    staleTime: 5 * 60_000,
  });
  const { data: teachers = [] } = useQuery({
    queryKey: [
      "ref-teachers",
      filters.departmentId || "",
      effectiveProgramId || "",
      effectiveClassId || "",
    ],
    queryFn: () =>
      getTeachers({
        departmentId: filters.departmentId || undefined,
        programId: effectiveProgramId || undefined,
        classId: effectiveClassId || undefined,
      }).then((r) => toArray(r)),
    enabled: schemaTypes.has("teacher"),
    staleTime: 60_000,
  });
  const isAdmissionsModule = useMemo(() => {
    const cat = payload?.report?.categoryKey || payload?.report?.module || "";
    return /admissions|front office|students/i.test(cat) || String(reportKey || "").startsWith("admissions-") || String(reportKey || "").startsWith("students-");
  }, [payload?.report?.categoryKey, payload?.report?.module, reportKey]);

  const { data: staffList = [] } = useQuery({
    queryKey: ["ref-staff", filters.departmentId || "", isAdmissionsModule],
    queryFn: () =>
      getAllStaff({
        ...(filters.departmentId ? { departmentId: filters.departmentId } : {}),
        ...(isAdmissionsModule ? { isNonTeaching: true, status: "ACTIVE" } : {}),
      }).then((r) => toArray(r, "staff")),
    enabled: schemaTypes.has("staff") || schemaTypes.has("cashier"),
    staleTime: 60_000,
  });
  const { data: feeHeads = [] } = useQuery({
    queryKey: ["ref-feeHeads"],
    queryFn: () => getFeeHeads().then((r) => toArray(r)),
    enabled: schemaTypes.has("feeHead"),
    staleTime: 5 * 60_000,
  });
  const { data: wallets = [] } = useQuery({
    queryKey: ["ref-wallets"],
    queryFn: () => getWallets().then((r) => toArray(r, "wallets")), // GET /wallets answers { wallets, stats }
    enabled: schemaTypes.has("wallet"),
    staleTime: 5 * 60_000,
  });
  const { data: financeCategories = [] } = useQuery({
    queryKey: ["financeCategories", "ALL"],
    queryFn: () => getFinanceCategories().then((r) => toArray(r)),
    enabled: schemaTypes.has("financeCategory"),
    staleTime: 5 * 60_000,
  });
  const { data: gradeSchemes = [] } = useQuery({
    queryKey: ["ref-grade-schemes"],
    queryFn: () => getGradeSchemes().then((r) => toArray(r, "schemes")),
    enabled: schemaTypes.has("gradeScheme"),
    staleTime: 5 * 60_000,
  });
  const { data: studentMatches = [] } = useQuery({
    queryKey: [
      "ref-student-search",
      studentQuery,
      schemaTypes.has("session") ? (effectiveSessionId || "") : "",
      schemaTypes.has("program") ? (effectiveProgramId || "") : "",
      schemaTypes.has("class") ? (effectiveClassId || "") : "",
      schemaTypes.has("section") ? (filters.sectionId || "") : "",
    ],
    queryFn: () =>
      searchStudents(studentQuery, {
        status: "all",
        sessionId: schemaTypes.has("session") ? (effectiveSessionId || undefined) : undefined,
        programId: schemaTypes.has("program") ? (effectiveProgramId || undefined) : undefined,
        classId: schemaTypes.has("class") ? (effectiveClassId || undefined) : undefined,
        sectionId: schemaTypes.has("section") ? (filters.sectionId || undefined) : undefined,
        limit: 30,
      }).then((r) => toArray(r, "students")),
    enabled: schemaTypes.has("student"),
    staleTime: 30_000,
  });

  // Searchable student dropdown (filter.searchable): the full student list, searched in the dropdown
  const hasSearchableStudent = (payload?.report?.filterSchema || []).some((f) => resolveFilterKind(f) === "student" && f.searchable);
  const { data: allStudents = [], isLoading: allStudentsLoading } = useQuery({
    queryKey: ["ref-students-all"],
    queryFn: () => searchStudents("", { status: "all", limit: 5000 }).then((r) => toArray(r, "students")),
    enabled: hasSearchableStudent,
    staleTime: 5 * 60_000,
  });
  // Exams the chosen student has marks in (student-exams filter)
  const { data: studentExamIds = [] } = useQuery({
    queryKey: ["ref-student-exams", filters.studentId || ""],
    queryFn: () => getStudentExamIds(filters.studentId),
    enabled: schemaTypes.has("studentExam") && Boolean(filters.studentId),
    staleTime: 60_000,
  });

  const actionMutation = useMutation({
    mutationFn: ({ action, body }) => runReportInlineAction(reportKey, action, body),
    onSuccess: (res) => {
      toast({ title: "Action completed", description: res?.message || "Report data updated." });
      setActionModal({ open: false, action: null, row: null, form: {} });
      refetch();
    },
    onError: (err) => {
      toast({
        title: "Action failed",
        description: extractReadableApiError(err, "Unable to complete this action. Please review your inputs and try again."),
        variant: "destructive",
      });
    },
  });

  const visibleColumns = useMemo(() => payload?.columns || [], [payload?.columns]);

  const filteredAndSortedRows = useMemo(() => {
    const raw = payload?.rows || [];
    const q = localSearch.trim().toLowerCase();
    const searched = q
      ? raw.filter((row) =>
          visibleColumns.some((c) =>
            String(row[c.key] ?? "").toLowerCase().includes(q)
          )
        )
      : raw;

    if (!sortConfig.key) return searched;
    return [...searched].sort((a, b) => {
      const av = a[sortConfig.key];
      const bv = b[sortConfig.key];
      const na = Number(String(av ?? "").replace(/[^0-9.-]/g, ""));
      const nb = Number(String(bv ?? "").replace(/[^0-9.-]/g, ""));
      if (!Number.isNaN(na) && !Number.isNaN(nb) && String(av) !== "" && String(bv) !== "") {
        return sortConfig.dir === "asc" ? na - nb : nb - na;
      }
      return sortConfig.dir === "asc"
        ? String(av ?? "").localeCompare(String(bv ?? ""))
        : String(bv ?? "").localeCompare(String(av ?? ""));
    });
  }, [payload?.rows, visibleColumns, localSearch, sortConfig]);

  const toggleSort = (colKey) => {
    setSortConfig((prev) =>
      prev.key === colKey
        ? { key: colKey, dir: prev.dir === "asc" ? "desc" : "asc" }
        : { key: colKey, dir: "asc" }
    );
  };

  const applyFilters = () => setAppliedFilters({ ...filters });
  const resetFilters = () => {
    // Back to how the report opened (its default filters, e.g. today's date)
    setFilters({ ...schemaDefaults, ...initialFilters });
    setAppliedFilters({ ...schemaDefaults, ...initialFilters });
    setLocalSearch("");
  };

  const setFilterValue = (key, nextValue) => {
    setFilters((prev) => {
      const next = { ...prev, [key]: nextValue };
      const cleared = CASCADE_DOWNSTREAM[key];
      if (cleared) {
        cleared.forEach((childKey) => {
          if (childKey in next) delete next[childKey];
        });
      }
      // A filter that needs others first (filter.requires) is cleared while any of them is empty
      (payload?.report?.filterSchema || []).forEach((f) => {
        if (f.requires?.some((r) => !next[r])) delete next[f.key];
      });
      return next;
    });
  };

  const getDynamicOptions = (f) => {
    if (Array.isArray(f.options) && f.options.length > 0) return f.options;
    const kind = resolveFilterKind(f);

    // For fee heads filter, ALWAYS use the head's predefined amount from FeeHeadsTab.jsx (not calculated ones)
    if (kind === "feeHead") {
      const list = [];
      const seenNames = new Set();

      // 1. Tuition Fee (always first, explicitly NO amount!)
      list.push({ value: "tuition", label: "Tuition Fee" });
      seenNames.add("tuition fee");
      seenNames.add("tuition");

      // 2. Head options from FeeHeadsTab (feeHeads from getFeeHeads):
      feeHeads.forEach((h) => {
        if (!h || !h.name) return;
        const rawName = String(h.name).trim();
        const lower = rawName.toLowerCase();
        if (/tuition/i.test(lower) || /arrear/i.test(lower)) return;

        const isAbsentee = /absent/i.test(lower);
        const normalizedLabel = isAbsentee ? "Absentee Fine" : rawName;
        const normLower = normalizedLabel.toLowerCase();

        if (seenNames.has(normLower)) return;
        seenNames.add(normLower);

        // Predefined amount from FeeHeadsTab.jsx:
        const amt = Number(h.amount) || 0;
        list.push({
          value: isAbsentee ? "absentee" : getId(h),
          label: normalizedLabel,
          amount: amt > 0 ? `Rs ${amt.toLocaleString()}` : undefined,
        });
      });

      // 3. Late Fee Fine if not in feeHeads
      if (!seenNames.has("late fee fine") && !seenNames.has("late fee")) {
        list.push({ value: "late_fee", label: "Late Fee Fine" });
      }

      return list;
    }

    const extraOpts = payload?.rawExtra?.filterOptions?.[f.key];
    if (Array.isArray(extraOpts) && extraOpts.length > 0) {
      return extraOpts;
    }
    switch (kind) {
      case "classSection": {
        const list = [];
        sections.forEach((sec) => {
          const cls = classes.find((c) => getId(c) === (getId(sec.classId) || String(sec.classId)));
          const prg = programs.find((p) => getId(p) === (getId(cls?.programId) || getId(sec.programId)));
          const pName = prg?.name || "Program";
          const cName = cls?.name || "Class";
          const sName = sec.name || "Section";
          list.push({
            value: `sec:${getId(sec)}`,
            label: `${pName} - ${cName} - ${sName}`,
            keywords: `${pName} ${cName} ${sName}`,
          });
        });
        classes.forEach((cls) => {
          const prg = programs.find((p) => getId(p) === (getId(cls.programId) || String(cls.programId)));
          const pName = prg?.name || "Program";
          list.push({
            value: `cls:${getId(cls)}`,
            label: `${pName} - ${cls.name} (All Sections)`,
            keywords: `${pName} ${cls.name}`,
          });
        });
        programs.forEach((prg) => {
          list.push({
            value: `prg:${getId(prg)}`,
            label: `${prg.name} (All Classes)`,
            keywords: prg.name,
          });
        });
        return list;
      }
      case "session":
        return sessions.map((s) => ({ value: getId(s), label: s.name }));
      case "program":
        return programs.map((p) => ({ value: getId(p), label: p.name }));
      case "class":
        // "1st Year (FSc Pre-Medical)": class names repeat across programs
        return classes.map((c) => {
          const prog = c.programId?.name || c.program?.name || programs.find((p) => getId(p) === String(c.programId?._id || c.programId || ""))?.name || "";
          return { value: getId(c), label: prog ? `${c.name} (${prog})` : c.name, keywords: `${c.name} ${prog}` };
        });
      case "section":
        return sections.map((s) => ({ value: getId(s), label: s.name }));
      case "subject":
        return subjects.map((s) => ({ value: getId(s), label: s.name }));
      case "exam":
        return exams.map((e) => buildExamOption(e));
      case "studentExam": {
        // Exam name only; the class is added when the student has two exams with the same name
        const own = exams
          .filter((e) => studentExamIds.includes(getId(e)))
          .sort((a, b) => String(a.startDate || "").localeCompare(String(b.startDate || "")));
        const nameCount = own.reduce((m, e) => m.set(e.examName, (m.get(e.examName) || 0) + 1), new Map());
        return own.map((e) => ({
          value: getId(e),
          label: nameCount.get(e.examName) > 1 ? `${e.examName} (${e.classId?.name || e.class?.name || "class"})` : e.examName,
        }));
      }
      case "examProgram": {
        const seen = new Map();
        exams.forEach((e) => {
          const value = `${e.examName}||${getId(e.programId)}`;
          if (!e.examName || seen.has(value)) return;
          const prog = e.programId?.name || e.program?.name || "";
          const sess = e.sessionId?.name || e.session || "";
          seen.set(value, {
            value,
            label: `${e.examName}${prog ? ` — ${prog}` : ""}${sess ? ` [${sess}]` : ""}`,
            keywords: [e.examName, prog, e.programId?.code, sess].filter(Boolean).join(" "),
          });
        });
        return [...seen.values()].sort((a, b) => a.label.localeCompare(b.label));
      }
      case "examName":
        return [...new Set(exams.map((e) => e.examName).filter(Boolean))]
          .sort((a, b) => a.localeCompare(b))
          .map((name) => ({ value: name, label: name }));
      case "department":
        return departments.map((d) => ({ value: getId(d), label: d.name }));
      case "teacher":
        return teachers.map((t) => ({ value: getId(t), label: t.name }));
      case "staff":
        return staffList.map((s) => ({ value: getId(s), label: s.name }));
      case "cashier": {
        const filtered = staffList.filter((s) => {
          const isNT = s.isNonTeaching === true || s.isNonTeaching === "true";
          const isDual =
            (s.isTeaching === true || s.isTeaching === "true") &&
            (s.isNonTeaching === true || s.isNonTeaching === "true");
          const roleStr = String(s.role || "").toUpperCase();
          return isNT || isDual || roleStr.includes("DUAL") || roleStr.includes("NON_TEACHING") || roleStr.includes("NON-TEACHING");
        });
        const listToMap = filtered.length > 0 ? filtered : staffList;
        return listToMap.map((s) => {
          const isDual =
            ((s.isTeaching === true || s.isTeaching === "true") &&
              (s.isNonTeaching === true || s.isNonTeaching === "true")) ||
            String(s.role || "").toUpperCase().includes("DUAL");
          const roleLabel = isDual ? " (Dual Role)" : "";
          const codeLabel = s.staffId ? ` [${s.staffId}]` : "";
          return {
            value: getId(s),
            label: `${s.name || "Staff"}${codeLabel}${roleLabel}`,
          };
        });
      }
      case "feeHead": {
        const hasTuition = feeHeads.some((h) => /tuition/i.test(h.name || ""));
        let hasAbsentee = false;
        const list = [];
        feeHeads.forEach((h) => {
          if (/absent/i.test(h.name)) {
            if (!hasAbsentee) {
              list.push({
                value: "absentee",
                label: "Absentee Fine",
                amount: h.amount ? `Rs ${Number(h.amount).toLocaleString()}` : undefined,
              });
              hasAbsentee = true;
            }
            return;
          }
          list.push({
            value: getId(h),
            label: h.name,
            amount: h.amount ? `Rs ${Number(h.amount).toLocaleString()}` : undefined,
          });
        });
        if (!hasTuition) {
          list.unshift({ value: "tuition", label: "Tuition Fee" });
        }
        if (!list.some((o) => /late[-_]?fee/i.test(o.label || o.value))) {
          list.push({ value: "late_fee", label: "Late Fee Fine" });
        }
        return list;
      }
      case "wallet":
        return wallets.map((w) => ({ value: getId(w), label: `${w.name} (${w.type})` }));
      case "financeCategory": {
        // Module groups the report adds itself, then every category from Finance Settings (income and expense)
        const groups = ["Tuition & Academic Fees", "Extra Challan Fees", "Hostel / Boarding Fees", "Staff Payroll", "Hostel Expenses", "Inventory Expenses"];
        const names = [...new Set(financeCategories.map((c) => c.name))].filter((n) => !groups.includes(n)).sort();
        return [...groups, ...names].map((n) => ({ value: n, label: n }));
      }
      case "gradeScheme":
        return gradeSchemes.map((gs) => ({
          value: getId(gs),
          label: gs.name || gs.scaleName || getId(gs),
        }));
      default:
        return [];
    }
  };

  const renderFilterControl = (f) => {
    const val = filters[f.key] ?? "";
    const kind = resolveFilterKind(f);
    if (kind === "date") {
      return <DatePicker value={val} onChange={(v) => setFilterValue(f.key, v)} className="h-9" />;
    }
    if (kind === "month") {
      return <MonthPicker value={val} onChange={(v) => setFilterValue(f.key, v)} className="h-9" />;
    }
    if (kind === "number") {
      return (
        <Input
          type="number"
          value={val}
          placeholder={f.placeholder || String(f.defaultValue ?? "")}
          onChange={(e) => setFilterValue(f.key, e.target.value)}
          className="h-9"
        />
      );
    }
    if (kind === "text") {
      return (
        <Input
          type="text"
          value={val}
          placeholder={f.placeholder || `Filter ${f.label.toLowerCase()}...`}
          onChange={(e) => setFilterValue(f.key, e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && applyFilters()}
          className="h-9"
        />
      );
    }
    if (kind === "student" && f.searchable) {
      return (
        <SearchableSelect
          value={val || ""}
          onChange={(next) => setFilterValue(f.key, next)}
          options={allStudents.map((s) => ({
            value: getId(s),
            label: formatStudentOptionLabel(s),
            keywords: [s.rollNumber, s.fName, s.lName, s.fatherOrguardian].filter(Boolean).join(" "),
          }))}
          placeholder="Select student"
          allowAll={false}
          isLoading={allStudentsLoading}
          searchPlaceholder="Search roll no, name, father name..."
          className="w-full"
        />
      );
    }
    if (kind === "student") {
      const selectedInMatches = studentMatches.some((s) => getId(s) === val);
      const selectedFilterObj = (payload?.selectedFilters || []).find((sf) => sf.label === "Student" || sf.key === f.key);
      const fallbackLabel = selectedFilterObj?.value || (val ? `Student (${val})` : "");

      return (
        <div className="space-y-1">
          <Input
            type="text"
            value={studentQuery}
            placeholder="Type name, roll #, guardian..."
            onChange={(e) => setStudentQuery(e.target.value)}
            className="h-8 text-xs"
          />
          <Select
            value={val || "none"}
            onValueChange={(v) => setFilterValue(f.key, v === "none" ? "" : v)}
          >
            <SelectTrigger className="h-8 text-xs">
              <SelectValue placeholder="Select student from results">
                {val && !selectedInMatches && fallbackLabel ? fallbackLabel : undefined}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="none" disabled>
                {studentMatches.length > 0 ? "Select student..." : "Type above to search"}
              </SelectItem>
              {val && !selectedInMatches && fallbackLabel && (
                <SelectItem key={val} value={val}>
                  {fallbackLabel}
                </SelectItem>
              )}
              {studentMatches.map((s) => (
                <SelectItem key={getId(s)} value={getId(s)}>
                  {formatStudentOptionLabel(s)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      );
    }

    const opts = getDynamicOptions(f);
    if (isMultiSelectFilter(f)) {
      const multiOpts = stripAllSentinelOptions(opts).map((o) => ({
        value: String(o.value),
        label: String(o.label ?? o.value),
        amount: o.amount,
      }));
      return (
        <CheckboxMultiSelect
          title={f.label}
          placeholder={`All ${f.label}`}
          allLabel={`All ${f.label}`}
          options={multiOpts}
          selected={parseFilterValues(val)}
          onChange={(nextSelected) => setFilterValue(f.key, formatFilterValues(nextSelected))}
          className="w-full"
        />
      );
    }

    if (f.searchable || kind === "exam") {
      const searchableOpts = stripAllSentinelOptions(opts).map((o) => ({
        value: String(o.value),
        label: String(o.label ?? o.value),
        amount: o.amount,
        keywords: o.keywords || "",
      }));
      return (
        <SearchableSelect
          value={val || ""}
          onChange={(next) => setFilterValue(f.key, next)}
          options={searchableOpts}
          placeholder={`All ${f.label}`}
          allLabel={`All ${f.label}`}
          searchPlaceholder={`Search ${f.label.toLowerCase()}...`}
          className="w-full"
        />
      );
    }

    const hasAllOption = opts.some((o) => /^(all|\*)$/i.test(String(o.value ?? "")));
    return (
      <Select
        value={val || (hasAllOption ? String(opts.find((o) => /^(all|\*)$/i.test(String(o.value ?? "")))?.value) : "all")}
        onValueChange={(v) => setFilterValue(f.key, /^(all|\*)$/i.test(v) ? "" : v)}
      >
        <SelectTrigger className="h-9">
          <SelectValue placeholder={`All ${f.label}`} />
        </SelectTrigger>
        <SelectContent>
          {!hasAllOption && <SelectItem value="all">All</SelectItem>}
          {opts.map((o) => (
            <SelectItem key={o.value} value={String(o.value)}>
              <span className="flex items-center gap-1.5 justify-between w-full">
                <span>{o.label}</span>
                {o.amount ? (
                  <span className="text-[11px] text-muted-foreground font-normal ml-1">
                    ({o.amount})
                  </span>
                ) : null}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  };

  const runExport = (exportFn) => {
    const hasNotes = (payload?.rows || []).some((r) => r.cellNotes && Object.keys(r.cellNotes).length > 0);
    if (hasNotes) setPendingExport(() => exportFn);
    else exportFn(payload);
  };

  const openActionDialog = (actionDef, row = null) => {
    setActionModal({
      open: true,
      action: actionDef,
      row,
      form: buildActionInitialForm(actionDef, row),
    });
  };

  const handleRowClick = (row) => {
    if (row?.dialog) {
      setRowDialog(row.dialog);
    } else if (row?.childScreen) {
      setChildScreen(row.childScreen);
      setChildSearch("");
    } else if (row?.drilldownKey && onDrillDown) {
      onDrillDown(row.drilldownKey, row.drilldownFilters || {});
    }
  };

  const filteredChildRows = useMemo(() => {
    if (!childScreen) return [];
    const list = childScreen.rows || [];
    if (!childSearch.trim()) return list;
    const q = childSearch.toLowerCase().trim();
    return list.filter((r) =>
      (childScreen.columns || []).some((col) => {
        const v = r[col.key];
        return v != null && String(v).toLowerCase().includes(q);
      })
    );
  }, [childScreen, childSearch]);

  const studentInfo = useMemo(() => {
    const profile = payload?.studentProfile || payload?.rawExtra?.studentProfile;
    const repKey = payload?.report?.key;
    const isLedger = repKey === "fees-student-ledger";
    if (!profile && !isLedger) return null;
    const getFilterVal = (labelRegex) => {
      const item = (payload?.report?.selectedFilters || []).find((f) => labelRegex.test(f.label));
      return item?.value && item.value !== "—" ? item.value : "";
    };
    const name = profile?.name || getFilterVal(/^student$/i) || "";
    const fatherName = profile?.fatherName || getFilterVal(/father/i) || "";
    const rollNumber = profile?.rollNumber || getFilterVal(/roll/i) || "";
    const programClassSection = profile?.programClassSection
      || [profile?.program, profile?.class, profile?.section].filter(Boolean).join(" / ")
      || getFilterVal(/program|class|section/i)
      || "";

    if (!name && !rollNumber && !fatherName && !programClassSection) return null;
    return { name, fatherName, rollNumber, programClassSection };
  }, [payload]);

  if (error) {
    return (
      <Card className="border-red-200 bg-red-50/40">
        <CardContent className="p-6 text-sm text-red-700 flex items-center justify-between gap-4">
          <span>
            Unable to load report: {extractReadableApiError(error, "Please check your filters and try again.")}
          </span>
          <Button variant="outline" size="sm" onClick={() => refetch()}>Retry</Button>
        </CardContent>
      </Card>
    );
  }

  const meta = payload?.meta || {};
  const rep = payload?.report || {};
  const kpis = payload?.kpis || [];
  const insight = payload?.insight || {};
  const charts = payload?.charts || [];
  const secondaryTables = payload?.secondaryTables || [];
  // Actions that need a permission (action.requires) are shown only to staff who have it
  const reportActions = (rep.inlineActions || []).filter(
    (a) => a.key !== "save-grade-scheme" && a.label?.toLowerCase() !== "grading setup" &&
      (!a.requires || hasPermission(currentUser, a.requires.module, a.requires.subModule, a.requires.action))
  );

  if (childScreen) {
    return (
      <div className="space-y-4">
        {/* Child Screen Top Navigation Bar */}
        <div className="flex items-center justify-between pb-1">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setChildScreen(null)}
            className="h-8 text-xs gap-1.5 bg-white dark:bg-card border-slate-300 dark:border-border text-slate-800 dark:text-foreground hover:bg-slate-100 hover:text-slate-900 font-semibold shadow-xs cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5 text-slate-600 dark:text-slate-300" />
            Back to {rep.title || "Report Overview"}
          </Button>
        </div>

        {/* Child Screen Card */}
        <Card className="overflow-hidden border-border shadow-sm">
          <CardHeader className="pb-3 bg-white border-b">
            <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-3">
              <div>
                <CardTitle className="text-xl font-bold text-slate-900 mt-0.5">
                  {childScreen.title}
                </CardTitle>
                {childScreen.subtitle && (
                  <p className="text-xs text-slate-500 mt-1">{childScreen.subtitle}</p>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 text-xs gap-1.5 bg-white border-slate-300 text-slate-700 hover:bg-slate-50"
                  onClick={() =>
                    printOrExportPdfReport(
                      {
                        meta: { title: childScreen.title },
                        report: { title: childScreen.title },
                        kpis: childScreen.kpis || [],
                        columns: childScreen.columns || [],
                        rows: filteredChildRows,
                        totalsRow: childScreen.totalsRow,
                      },
                      { format: "PDF", toast }
                    )
                  }
                >
                  <FileDown className="w-3.5 h-3.5 text-primary" />
                  Export PDF
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 text-xs gap-1.5 bg-white border-slate-300 text-slate-700 hover:bg-slate-50"
                  onClick={() =>
                    exportReportWorkbook(
                      {
                        meta: { title: childScreen.title },
                        report: { title: childScreen.title },
                        kpis: childScreen.kpis || [],
                        columns: childScreen.columns || [],
                        rows: filteredChildRows,
                        totalsRow: childScreen.totalsRow,
                      },
                      { toast }
                    )
                  }
                >
                  <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
                  Export Excel
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 text-xs gap-1.5 bg-white border-slate-300 text-slate-700 hover:bg-slate-50"
                  onClick={() =>
                    printOrExportPdfReport(
                      {
                        meta: { title: childScreen.title },
                        report: { title: childScreen.title },
                        kpis: childScreen.kpis || [],
                        columns: childScreen.columns || [],
                        rows: filteredChildRows,
                        totalsRow: childScreen.totalsRow,
                      },
                      { format: "PRINT", toast }
                    )
                  }
                >
                  <Printer className="w-3.5 h-3.5" />
                  Print
                </Button>
              </div>
            </div>
          </CardHeader>

          {/* Child Student Profile Info */}
          {(childScreen.studentProfile || childScreen.rawExtra?.studentProfile) && (() => {
            const cp = childScreen.studentProfile || childScreen.rawExtra?.studentProfile;
            const progClassSec = cp.programClassSection || [cp.program, cp.class, cp.section].filter(Boolean).join(" / ") || "—";
            return (
              <div className="p-3.5 bg-slate-50/80 border-b">
                <div className="text-[10px] font-bold tracking-wider uppercase text-primary mb-1.5">
                  Student Information
                </div>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
                  <div>
                    <span className="text-muted-foreground block text-[10px] uppercase font-semibold">Student Name</span>
                    <span className="font-bold text-foreground text-sm">{cp.name || "—"}</span>
                  </div>
                  <div>
                    <span className="text-muted-foreground block text-[10px] uppercase font-semibold">Father's Name</span>
                    <span className="font-bold text-foreground text-sm">{cp.fatherName || "—"}</span>
                  </div>
                  <div>
                    <span className="text-muted-foreground block text-[10px] uppercase font-semibold">Roll Number</span>
                    <span className="font-bold text-foreground text-sm">{cp.rollNumber || "—"}</span>
                  </div>
                  <div>
                    <span className="text-muted-foreground block text-[10px] uppercase font-semibold">Program / Class / Section</span>
                    <span className="font-bold text-foreground text-sm">{progClassSec}</span>
                  </div>
                </div>
              </div>
            );
          })()}

          {/* Child KPIs */}
          {Array.isArray(childScreen.kpis) && childScreen.kpis.length > 0 && (
            <div className="p-4 bg-slate-50/60 border-b">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                {childScreen.kpis.map((kpi, i) => (
                  <div key={kpi.key || i} className="bg-white rounded-lg border border-slate-200 p-3 shadow-xs">
                    <p className="text-[11px] font-medium text-slate-500 uppercase tracking-wider">{kpi.label}</p>
                    <p className="text-lg font-bold text-slate-900 mt-1">{kpi.value}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Child Table Filter & Quick Search */}
          <div className="px-4 py-3 bg-white border-b flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div className="flex items-center gap-2">
              <Input
                placeholder="Search itemized records..."
                value={childSearch}
                onChange={(e) => setChildSearch(e.target.value)}
                className="h-8 w-64 text-xs"
              />
              {childSearch && (
                <Button variant="ghost" size="sm" onClick={() => setChildSearch("")} className="h-8 px-2 text-xs">
                  Clear
                </Button>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              Showing <strong className="text-slate-800">{filteredChildRows.length}</strong> of{" "}
              {childScreen.rows?.length || 0} records
            </p>
          </div>

          {/* Child Table Body */}
          <CardContent className="p-0 overflow-x-auto">
            <Table>
              <TableHeader className="bg-slate-50/90 border-b">
                <TableRow>
                  {(childScreen.columns || []).map((col) => (
                    <TableHead
                      key={col.key}
                      className={`text-xs font-semibold text-slate-700 py-2.5 ${
                        col.align === "right" ? "text-right" : "text-left"
                      }`}
                    >
                      {col.label}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredChildRows.length === 0 ? (
                  <TableRow>
                    <TableCell
                      colSpan={childScreen.columns?.length || 1}
                      className="h-24 text-center text-xs text-muted-foreground"
                    >
                      No records match the search.
                    </TableCell>
                  </TableRow>
                ) : (
                  <>
                    {filteredChildRows.map((r, ri) => (
                      <TableRow key={ri} className={ri % 2 === 1 ? "bg-primary/5" : ""}>
                        {(childScreen.columns || []).map((col) => {
                          const isWrapped =
                            col.className?.includes("whitespace-normal") ||
                            col.key === "reasons" ||
                            col.key === "remarks" ||
                            col.key === "reason" ||
                            col.key === "notes" ||
                            col.key === "discountDetail";
                          return (
                            <TableCell
                              key={col.key}
                              className={`text-xs py-2 ${
                                col.className
                                  ? col.className
                                  : isWrapped
                                  ? "max-w-[240px] whitespace-normal break-words leading-tight"
                                  : typeof r[col.key] === "string" && r[col.key].includes("\n")
                                  ? "whitespace-pre-line leading-snug"
                                  : "whitespace-nowrap"
                              } ${col.align === "right" ? "text-right font-medium" : "text-left"}`}
                            >
                              {r[col.key] ?? "—"}
                              {r.cellNotes?.[col.key] ? (
                                <span className="block text-[10px] leading-tight italic text-muted-foreground mt-0.5">{r.cellNotes[col.key]}</span>
                              ) : null}
                            </TableCell>
                          );
                        })}
                      </TableRow>
                    ))}
                    {childScreen.totalsRow && (
                      <TableRow className="border-t-2 border-primary/20 bg-primary/10 font-bold">
                        {(childScreen.columns || []).map((col) => (
                          <TableCell
                            key={col.key}
                            className={`text-xs py-2.5 font-bold ${
                              col.align === "right" ? "text-right" : "text-left"
                            }`}
                          >
                            {childScreen.totalsRow[col.key] ?? ""}
                          </TableCell>
                        ))}
                      </TableRow>
                    )}
                  </>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Top Back button when report is opened */}
      {onBack && (
        <div className="flex items-center justify-between pb-1">
          <Button
            variant="outline"
            size="sm"
            onClick={onBack}
            className="h-8 text-xs gap-1.5 bg-white dark:bg-card border-slate-300 dark:border-border text-slate-800 dark:text-foreground hover:bg-slate-100 hover:text-slate-900 font-semibold shadow-xs cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5 text-slate-600 dark:text-slate-300" />
            Back to Reports
          </Button>
        </div>
      )}

      {/* Report Header */}
      <Card className="overflow-hidden border-border shadow-sm">
        <CardHeader className="pb-3 bg-white">
          <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-3">
            <div>
              <CardTitle className="text-xl font-bold text-slate-900 mt-0.5">
                {rep.title || "Loading report..."}
              </CardTitle>
              <p className="text-xs text-slate-500 mt-1">
                {rep.module || ""}
                {meta.sessionLabel ? ` • ${meta.sessionLabel}` : ""}
              </p>
              {rep.purpose ? (
                <div className="mt-2.5 text-xs bg-primary/5 border-l-4 border-l-primary px-3 py-1.5 text-slate-700 rounded-r">
                  <span className="font-semibold text-slate-900">Purpose: </span>
                  {rep.purpose}
                </div>
              ) : null}
            </div>

            {/* Action Toolbar: Export PDF | Export Excel | Print */}
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Button
                variant="outline"
                size="sm"
                className="h-8 text-xs gap-1.5 border-primary/30 text-foreground hover:bg-primary/10 hover:text-primary"
                disabled={isLoading || !payload}
                onClick={() => runExport((p) => printOrExportPdfReport(p, { format: "PDF", toast }))}
              >
                <FileDown className="w-3.5 h-3.5 text-primary" />
                Export PDF
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-8 text-xs gap-1.5 border-emerald-300 text-foreground hover:bg-emerald-50 hover:text-emerald-900"
                disabled={isLoading || !payload}
                onClick={() => runExport((p) => exportReportWorkbook(p, { extraSheets, toast }))}
              >
                <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
                Export Excel
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-8 text-xs gap-1.5 border-border text-foreground hover:bg-muted/50 hover:text-foreground"
                disabled={isLoading || !payload}
                onClick={() => runExport((p) => printOrExportPdfReport(p, { format: "PRINT", toast }))}
              >
                <Printer className="w-3.5 h-3.5" />
                Print
              </Button>
              {payload?.blankSheetKeys && (
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 text-xs gap-1.5 border-border text-foreground hover:bg-muted/50 hover:text-foreground"
                  disabled={isLoading || !payload}
                  onClick={() => printOrExportPdfReport(blankMarksSheet(payload), { format: "PRINT", toast })}
                  title="Print / save as PDF with empty marks cells for hand entry"
                >
                  <Printer className="w-3.5 h-3.5" />
                  Blank Marks Sheet
                </Button>
              )}
            </div>
          </div>
        </CardHeader>

        {/* Filter Bar + Report-level Inline Action Buttons */}
        <CardContent className="pt-0 pb-4 space-y-3 bg-white">
          {((rep.filterSchema || []).length > 0 || reportActions.filter((a) => a.scope !== "row").length > 0) && (
            <div className="p-3 rounded-lg border border-primary/20 bg-primary/5 space-y-3">
              {(rep.filterSchema || []).length > 0 && (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                  {(rep.filterSchema || []).map((f) => (
                    <div
                      key={f.key}
                      className={
                        f.key === "examId" || f.searchable
                          ? "space-y-1 sm:col-span-2"
                          : "space-y-1"
                      }
                    >
                      <Label className="text-[11px] font-medium text-slate-600">{f.label}</Label>
                      {f.requires?.some((r) => !filters[r]) ? (
                        <div
                          aria-disabled="true"
                          className="h-9 px-3 flex items-center rounded-md border border-dashed bg-muted/40 text-[11px] text-muted-foreground"
                        >
                          Select {f.requires
                            .map((r) => (rep.filterSchema || []).find((x) => x.key === r)?.label || r)
                            .join(" and ")} first
                        </div>
                      ) : (
                        renderFilterControl(f)
                      )}
                    </div>
                  ))}
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                {(rep.filterSchema || []).length > 0 ? (
                  <div className="flex items-center gap-2">
                    <Button
                      size="sm"
                      onClick={applyFilters}
                      disabled={isFetching}
                      className="h-8 bg-primary hover:bg-primary/90 text-primary-foreground text-xs gap-1.5"
                    >
                      {isFetching ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
                      Apply Filters
                    </Button>
                    <Button variant="ghost" size="sm" onClick={resetFilters} className="h-8 text-xs gap-1 text-muted-foreground hover:bg-muted/50 hover:text-foreground">
                      <RefreshCw className="w-3 h-3" /> Reset
                    </Button>
                  </div>
                ) : (
                  <div />
                )}

                {reportActions.filter((a) => a.scope !== "row").length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {reportActions
                      .filter((a) => a.scope !== "row")
                      .map((act) => (
                        <Button
                          key={resolveActionKey(act) || act.label}
                          size="sm"
                          variant="outline"
                          className="h-8 text-xs gap-1 border-primary/30 text-primary hover:bg-primary/10 hover:text-primary font-medium"
                          onClick={() => openActionDialog(act, null)}
                        >
                          <Wrench className="w-3 h-3" />
                          {act.label}
                        </Button>
                      ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* FILTER | SELECTED VALUE strip matching PDF template */}
          {(rep.selectedFilters || []).length > 0 && !compact && (
            <div className="overflow-x-auto rounded border border-primary/20">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-primary text-primary-foreground">
                    <th className="text-left px-3 py-1.5 font-semibold w-1/3">FILTER</th>
                    <th className="text-left px-3 py-1.5 font-semibold">SELECTED VALUE</th>
                  </tr>
                </thead>
                <tbody>
                  {rep.selectedFilters.map((sf, i) => (
                    <tr key={`${sf.label}-${i}`} className="border-t border-primary/10 odd:bg-primary/5">
                      <td className="px-3 py-1 font-medium text-slate-700">{sf.label}</td>
                      <td className="px-3 py-1 text-slate-600">{sf.value}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {isLoading && reportKey === "exam-student-result-card" ? (
        <div className="space-y-4">
          <ResultCardSkeleton />
          <ResultCardSkeleton />
        </div>
      ) : isLoading ? (
        <Card>
          <CardContent className="py-16 flex flex-col items-center justify-center text-muted-foreground gap-2">
            <Loader2 className="w-6 h-6 animate-spin text-primary" />
            <span className="text-sm">Compiling report data...</span>
          </CardContent>
        </Card>
      ) : (
        <>
          {/* Student Personal Info Panel (Fees — Individual Student Fee Ledger & Profile) */}
          {studentInfo && (
            <Card className="border-l-4 border-l-primary shadow-xs bg-slate-50/50">
              <CardContent className="p-3.5 py-3">
                <div className="text-[10px] font-bold tracking-wider uppercase text-primary mb-1.5">
                  Student Information
                </div>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
                  <div>
                    <span className="text-muted-foreground block text-[10px] uppercase font-semibold">Student Name</span>
                    <span className="font-bold text-foreground text-sm">{studentInfo.name || "—"}</span>
                  </div>
                  <div>
                    <span className="text-muted-foreground block text-[10px] uppercase font-semibold">Father's Name</span>
                    <span className="font-bold text-foreground text-sm">{studentInfo.fatherName || "—"}</span>
                  </div>
                  <div>
                    <span className="text-muted-foreground block text-[10px] uppercase font-semibold">Roll Number</span>
                    <span className="font-bold text-foreground text-sm">{studentInfo.rollNumber || "—"}</span>
                  </div>
                  <div>
                    <span className="text-muted-foreground block text-[10px] uppercase font-semibold">Program / Class / Section</span>
                    <span className="font-bold text-foreground text-sm">{studentInfo.programClassSection || "—"}</span>
                  </div>
                </div>
              </CardContent>
            </Card>
          )}

          {/* AT-A-GLANCE SUMMARY (4 KPI Cards) */}
          {kpis.length > 0 && (
            <div>
              <div className="text-[11px] font-bold tracking-wider uppercase text-primary mb-2">
                AT-A-GLANCE SUMMARY
              </div>
              <div className={`grid grid-cols-2 gap-3 ${kpis.length > 4 ? "lg:grid-cols-3 xl:grid-cols-6" : "lg:grid-cols-4"}`}>
                {kpis.slice(0, payload?.kpiLimit || 4).map((kpi, idx) => (
                  <Card
                    key={`${kpi.label}-${idx}`}
                    className="border-t-2 border-t-primary shadow-xs"
                  >
                    <CardContent className="p-3 py-2.5">
                      <div className="text-lg sm:text-xl font-bold text-foreground">{kpi.value}</div>
                      <div className="text-xs text-muted-foreground mt-0.5">{kpi.label}</div>
                      {(kpi.subtitle || kpi.subtext) && (
                        <div className="text-[10px] text-muted-foreground mt-1 leading-snug line-clamp-2">
                          {kpi.subtitle || kpi.subtext}
                        </div>
                      )}
                    </CardContent>
                  </Card>
                ))}
              </div>
            </div>
          )}

          {/* Optional Charts Section */}
          {charts.length > 0 && (
            <div className={`grid grid-cols-1 ${charts.length > 1 ? "lg:grid-cols-2" : ""} gap-4`}>
              {charts.map((rawChart, idx) => {
                const ch = normalizeChartSpec(rawChart);
                const hasLongLabels = Array.isArray(ch.data) && ch.data.some((d) => String(d?.[ch.xKey] || "").length > 8);
                const hasManyPoints = Array.isArray(ch.data) && ch.data.length > 4;
                const shouldAngle = ch.compact || hasLongLabels || hasManyPoints;
                const chartHeight = ch.height || (shouldAngle ? 270 : 230);
                const needsHorizontalScroll = ch.orientation !== "horizontal" && Array.isArray(ch.data) && ch.data.length > 7;
                const chartMinWidth = needsHorizontalScroll ? Math.max(780, ch.data.length * 80) : "100%";

                const formatChartTick = (val) => {
                  if (typeof val !== "string") return val;
                  const shortened = val
                    .replace(/Faculty of Science/gi, "")
                    .replace(/Pre-Engineering/gi, "Pre-Eng")
                    .replace(/Pre-Medical/gi, "Pre-Med")
                    .replace(/Computer Science/gi, "CS")
                    .replace(/Humanities/gi, "Arts")
                    .replace(/1st year/gi, "1st Yr")
                    .replace(/2nd year/gi, "2nd Yr")
                    .replace(/Section\s+/gi, "Sec ")
                    .replace(/Model Class/gi, "Model")
                    .trim();
                  return shortened.length > 25 ? `${shortened.slice(0, 23)}…` : shortened;
                };

                return (
                  <ModernChartCard
                    key={`${ch.id || ch.title || "chart"}-${idx}`}
                    title={ch.title}
                    subtitle={ch.subtitle}
                    empty={ch.isEmpty}
                  >
                    <div className="w-full overflow-x-auto min-w-0 pb-1" style={{ height: chartHeight }}>
                      <div style={{ minWidth: chartMinWidth, height: "100%" }}>
                        <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                          {ch.type === "pie" ? (
                            <PieChart>
                              <Pie
                                data={ch.data}
                                dataKey={ch.dataKey}
                                nameKey={ch.nameKey}
                                outerRadius={80}
                                label
                              >
                                {ch.data.map((entry, ci) => (
                                  <Cell
                                    key={ci}
                                    fill={entry?.color || CHART_PALETTE[ci % CHART_PALETTE.length]}
                                  />
                                ))}
                              </Pie>
                              <Tooltip />
                              <Legend verticalAlign="top" align="right" height={32} />
                            </PieChart>
                          ) : ch.type === "line" ? (
                            <LineChart
                              data={ch.data}
                              margin={{ top: 12, right: 25, left: 10, bottom: shouldAngle ? 10 : 4 }}
                            >
                              <CartesianGrid strokeDasharray="3 3" />
                              <XAxis
                                dataKey={ch.xKey}
                                tick={{ fontSize: 10 }}
                                interval={0}
                                angle={shouldAngle ? -30 : 0}
                                textAnchor={shouldAngle ? "end" : "middle"}
                                height={shouldAngle ? 48 : 24}
                                dx={shouldAngle ? -3 : 0}
                                dy={shouldAngle ? 4 : 0}
                                tickFormatter={formatChartTick}
                              />
                              <YAxis tick={{ fontSize: 11 }} />
                              <Tooltip />
                              <Legend verticalAlign="top" align="right" height={32} />
                              {ch.series.map((s) => (
                                <Line
                                  key={s.dataKey}
                                  type="monotone"
                                  dataKey={s.dataKey}
                                  name={s.label || s.name || s.dataKey}
                                  stroke={s.color || s.stroke || "#6366f1"}
                                  strokeWidth={2}
                                  dot={{ r: 3 }}
                                />
                              ))}
                            </LineChart>
                          ) : ch.orientation === "horizontal" ? (
                            <BarChart
                              data={ch.data}
                              layout="vertical"
                              margin={{ top: 4, right: 84, left: 8, bottom: 4 }}
                              barCategoryGap="22%"
                            >
                              <CartesianGrid strokeDasharray="3 3" horizontal={false} />
                              <XAxis
                                type="number"
                                tick={{ fontSize: 10 }}
                                tickFormatter={ch.valueFormat === "currency" ? compactMoney : undefined}
                                axisLine={false}
                                tickLine={false}
                              />
                              <YAxis
                                type="category"
                                dataKey={ch.xKey}
                                width={Math.min(180, Math.max(90, Math.max(0, ...ch.data.map(d => String(d?.[ch.xKey] || "").length)) * 6.5))}
                                tick={{ fontSize: 11 }}
                                tickFormatter={(v) => (String(v).length > 28 ? `${String(v).slice(0, 26)}…` : v)}
                                axisLine={false}
                                tickLine={false}
                              />
                              <Tooltip
                                cursor={{ fill: "hsl(var(--muted) / 0.4)" }}
                                formatter={(v, name) => [ch.valueFormat === "currency" ? fullMoney(v) : v, name]}
                              />
                              {!ch.hideLegend && <Legend verticalAlign="top" align="right" height={28} />}
                              {ch.series.map((s, si) => (
                                <Bar key={s.dataKey} dataKey={s.dataKey} name={s.label} fill={s.color} radius={[0, 4, 4, 0]} maxBarSize={26}>
                                  {ch.colorEachBar && si === 0 && ch.data.map((_, ci) => (
                                    <Cell key={ci} fill={CHART_PALETTE[ci % CHART_PALETTE.length]} />
                                  ))}
                                  <LabelList
                                    dataKey={s.dataKey}
                                    position="right"
                                    formatter={ch.valueFormat === "currency" ? fullMoney : undefined}
                                    style={{ fontSize: 10, fill: "hsl(var(--foreground))" }}
                                  />
                                </Bar>
                              ))}
                            </BarChart>
                          ) : (
                            <BarChart
                              data={ch.data}
                              margin={{ top: 12, right: 25, left: 20, bottom: shouldAngle ? 10 : 4 }}
                            >
                              <CartesianGrid strokeDasharray="3 3" />
                              <XAxis
                                dataKey={ch.xKey}
                                tick={{ fontSize: 10 }}
                                interval={0}
                                angle={shouldAngle ? -30 : 0}
                                textAnchor={shouldAngle ? "end" : "middle"}
                                height={shouldAngle ? 48 : 24}
                                dx={shouldAngle ? -3 : 0}
                                dy={shouldAngle ? 4 : 0}
                                tickFormatter={formatChartTick}
                              />
                              <YAxis tick={{ fontSize: 11 }} />
                              <Tooltip />
                              <Legend verticalAlign="top" align="right" height={36} wrapperStyle={{ paddingBottom: 8 }} />
                              {ch.series.map((s) => (
                                <Bar
                                  key={s.dataKey}
                                  dataKey={s.dataKey}
                                  name={s.label}
                                  fill={s.color}
                                  radius={[4, 4, 0, 0]}
                                  maxBarSize={54}
                                />
                              ))}
                            </BarChart>
                          )}
                        </ResponsiveContainer>
                      </div>
                    </div>
                  </ModernChartCard>
                );
              })}
            </div>
          )}

          {/* Preserved Custom Visualizations Hook (e.g. Fee Analytics / Finance YoY / Boarding Charts) */}
          {typeof renderExtraContent === "function" ? renderExtraContent(payload) : null}

          {/* Student result cards replace the details table */}
          {payload?.resultCards ? (
            <ResultCardsView
              cards={payload.resultCards}
              emptyMessage={payload?.insight?.message}
              onPrintCard={(card) => printOrExportPdfReport({ ...payload, resultCards: [card] }, { format: "PRINT", toast })}
            />
          ) : (
          <Card className="shadow-sm">
            <CardHeader className="py-3 px-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 border-b">
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold tracking-wider uppercase text-primary">
                  {payload?.tableTitle || "REPORT DETAILS"}
                </span>
                <Badge variant="secondary" className="text-[11px]">
                  {filteredAndSortedRows.length} rows
                </Badge>
              </div>
              <Input
                value={localSearch}
                onChange={(e) => setLocalSearch(e.target.value)}
                placeholder="Quick search within results..."
                className="h-8 w-full sm:w-64 text-xs"
              />
            </CardHeader>
            <CardContent className="p-0 overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow className="bg-primary hover:bg-primary">
                    {visibleColumns.map((col) => {
                      const isWrapped =
                        col.className?.includes("whitespace-normal") ||
                        col.key === "reasons" ||
                        col.key === "remarks" ||
                        col.key === "reason" ||
                        col.key === "notes" ||
                        col.key === "discountDetail";
                      return (
                        <TableHead
                          key={col.key}
                          onClick={() => toggleSort(col.key)}
                          className={`text-primary-foreground font-semibold text-xs cursor-pointer select-none ${
                            isWrapped ? "max-w-[240px] whitespace-normal" : "whitespace-nowrap"
                          } ${
                            col.align === "right" ? "text-right" : "text-left"
                          }`}
                        >
                          <span className="inline-flex items-center gap-1">
                            {col.label}
                            <ArrowUpDown className="w-3 h-3 opacity-80" />
                          </span>
                        </TableHead>
                      );
                    })}
                    {reportActions.some((a) => a.scope === "row") && (
                      <TableHead className="text-primary-foreground font-semibold text-xs text-right">Action</TableHead>
                    )}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredAndSortedRows.length === 0 ? (
                    <TableRow>
                      <TableCell
                        colSpan={visibleColumns.length + (reportActions.some((a) => a.scope === "row") ? 1 : 0)}
                        className="h-24 text-center text-xs text-muted-foreground"
                      >
                        No records match the selected filters.
                      </TableCell>
                    </TableRow>
                  ) : (
                    filteredAndSortedRows.map((row, idx) => (
                      <React.Fragment key={row.id || row._id || idx}>
                      {payload?.groupRowsBy && idx > 0 && row[payload.groupRowsBy] !== filteredAndSortedRows[idx - 1][payload.groupRowsBy] && (
                        <TableRow className="hover:bg-transparent" aria-hidden="true">
                          <TableCell colSpan={visibleColumns.length + (reportActions.some((a) => a.scope === "row") ? 1 : 0)} className="h-5 p-0 border-0" />
                        </TableRow>
                      )}
                      <TableRow
                        onClick={() => handleRowClick(row)}
                        className={`${row._tone === "danger" ? "bg-red-50 dark:bg-red-950/30" : idx % 2 === 1 ? "bg-primary/5" : ""} ${
                          row.childScreen || row.drilldownKey || row.dialog ? "cursor-pointer hover:bg-primary/10 transition-colors" : ""
                        }`}
                      >
                        {visibleColumns.map((col) => {
                          const isWrapped =
                            col.className?.includes("whitespace-normal") ||
                            col.key === "reasons" ||
                            col.key === "remarks" ||
                            col.key === "reason" ||
                            col.key === "notes" ||
                            col.key === "discountDetail";
                          return (
                            <TableCell
                              key={col.key}
                              className={`text-xs py-2 ${
                                col.className
                                  ? col.className
                                  : isWrapped
                                  ? "max-w-[240px] whitespace-normal break-words leading-tight"
                                  : typeof row[col.key] === "string" && row[col.key].includes("\n")
                                  ? "whitespace-pre-line leading-snug"
                                  : "whitespace-nowrap"
                              } ${
                                col.align === "right" ? "text-right font-medium" : "text-left"
                              }`}
                            >
                              {row[col.key] ?? "—"}
                              {row.cellNotes?.[col.key] ? (
                                <span className="ml-1 text-[10px] italic text-muted-foreground">({row.cellNotes[col.key]})</span>
                              ) : null}
                            </TableCell>
                          );
                        })}
                        {reportActions.some((a) => a.scope === "row") && (
                          <TableCell
                            className="text-right py-1.5 whitespace-nowrap space-x-1"
                            onClick={(e) => e.stopPropagation()}
                          >
                            {reportActions
                              .filter((a) => a.scope === "row" && (!a.when || a.when(row)))
                              .map((act) => {
                                const actKey = resolveActionKey(act);
                                const isDisabled =
                                  Boolean(row.actionDisabled) ||
                                  (Array.isArray(row.disabledActions) && row.disabledActions.includes(actKey));
                                const isNavigate =
                                  act.type === "navigate" ||
                                  actKey === "navigate-to-inquiry" ||
                                  act.actionType === "navigate";
                                return (
                                  <Button
                                    key={actKey || act.label}
                                    size="sm"
                                    variant="outline"
                                    disabled={isDisabled}
                                    className="h-7 px-2 text-[11px] border-primary/30 text-primary hover:bg-primary/10 hover:text-primary font-medium disabled:opacity-40 inline-flex items-center gap-1"
                                    onClick={() => {
                                      // type "dialog": shows the row's prepared table (e.g. reminder history), nothing is saved
                                      if (act.type === "dialog") {
                                        const dlg = row?.[act.dialogKey || "dialog"];
                                        if (dlg) setRowDialog(dlg);
                                        return;
                                      }
                                      if (isNavigate) {
                                        const targetPath =
                                          row?.actionContext?.navigatePath ||
                                          (row?.actionContext?.inquiryId
                                            ? `/front-office/inquiry?inquiryId=${row.actionContext.inquiryId}&search=${encodeURIComponent(row.applicantName || row.studentName || row.actionContext.studentName || "")}`
                                            : act.path || "/front-office/inquiry");
                                        navigate(targetPath);
                                        return;
                                      }
                                      openActionDialog(act, row);
                                    }}
                                  >
                                    {isNavigate && <ExternalLink className="w-3 h-3" />}
                                    {act.label}
                                  </Button>
                                );
                              })}
                          </TableCell>
                        )}
                      </TableRow>
                      </React.Fragment>
                    ))
                  )}
                  {payload?.totalsRow && (
                    <TableRow className="bg-primary/10 font-bold border-t-2 border-primary">
                      {visibleColumns.map((col) => (
                        <TableCell
                          key={col.key}
                          className={`text-xs py-2 font-bold ${
                            (col.totalsAlign || col.align) === "right" ? "text-right" : "text-left"
                          } ${typeof payload.totalsRow[col.key] === "string" && payload.totalsRow[col.key].includes("\n") ? "whitespace-pre-line leading-snug" : ""}`}
                        >
                          {payload.totalsRow[col.key] ?? ""}
                        </TableCell>
                      ))}
                      {reportActions.some((a) => a.scope === "row") && <TableCell />}
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
          )}

          {/* Optional Secondary Audit / Breakdown Tables */}
          {secondaryTables.map((st, sIdx) => {
            const search = secondarySearch[sIdx] || "";
            const rows = searchSecondaryRows(st.rows || [], st.columns || [], search);
            return (
            <Card key={`${st.title}-${sIdx}`} className="shadow-sm">
              <CardHeader className="py-2.5 px-4 border-b bg-slate-50 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 space-y-0">
                <CardTitle className="text-xs font-bold uppercase tracking-wider text-slate-700">
                  {st.title}
                </CardTitle>
                <Input
                  value={search}
                  onChange={(e) => setSecondarySearch((prev) => ({ ...prev, [sIdx]: e.target.value }))}
                  placeholder="Quick search within results..."
                  className="h-8 w-full sm:w-64 text-xs bg-background"
                />
              </CardHeader>
              <CardContent className="p-0 overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow className="bg-slate-100">
                      {(st.columns || []).map((col) => (
                        <TableHead
                          key={col.key}
                          className={`text-xs font-semibold ${col.align === "right" ? "text-right" : "text-left"}`}
                        >
                          {col.label}
                        </TableHead>
                      ))}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rows.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={st.columns?.length || 1} className="text-center text-xs py-4 text-muted-foreground">
                          {search.trim() ? "No entries match the search." : "No entries."}
                        </TableCell>
                      </TableRow>
                    ) : (
                      <>
                        {rows.map((r, ri) => (
                          // _tone "group": a bold heading row for the rows under it (e.g. a staff member and their totals)
                          <TableRow key={ri} className={r._tone === "group" ? "bg-slate-100 font-bold border-t-2 border-slate-300 hover:bg-slate-100" : ""}>
                            {(st.columns || []).map((c) => (
                              <TableCell
                                key={c.key}
                                className={`text-xs py-1.5 ${r._tone === "group" ? "font-bold text-foreground" : ""} ${
                                  typeof r[c.key] === "string" && r[c.key].includes("\n")
                                    ? "whitespace-pre-line leading-tight"
                                    : ""
                                } ${c.align === "right" ? "text-right" : "text-left"}`}
                              >
                                {r[c.key] ?? "—"}
                              </TableCell>
                            ))}
                          </TableRow>
                        ))}
                        {/* Totals are for the whole table, so they are hidden while searching */}
                        {st.totalsRow && !search.trim() && (
                          <TableRow className="border-t-2 border-primary/20 bg-primary/5 font-bold">
                            {(st.columns || []).map((c) => (
                              <TableCell
                                key={c.key}
                                className={`text-xs py-2 font-bold ${
                                  c.align === "right" ? "text-right font-bold" : "text-left font-bold"
                                }`}
                              >
                                {st.totalsRow[c.key] ?? ""}
                              </TableCell>
                            ))}
                          </TableRow>
                        )}
                      </>
                    )}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
            );
          })}
        </>
      )}

      {rowDialog?.kind === "complaints" && (
        <ComplaintListDialog dialog={rowDialog} onClose={() => setRowDialog(null)} />
      )}

      {/* Inline Operational Action Modal */}
      <Dialog open={Boolean(rowDialog) && rowDialog?.kind !== "complaints"} onOpenChange={(open) => !open && setRowDialog(null)}>
        <DialogContent className="sm:max-w-4xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{rowDialog?.title}</DialogTitle>
          </DialogHeader>
          <div className="border rounded-md overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/50">
                  {(rowDialog?.columns || []).map((c) => (
                    <TableHead key={c.key} className={`text-xs ${c.align === "right" ? "text-right" : ""}`}>{c.label}</TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {(rowDialog?.rows || []).length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={(rowDialog?.columns || []).length || 1} className="text-center text-xs text-muted-foreground py-6">
                      {rowDialog?.emptyText || "No students."}
                    </TableCell>
                  </TableRow>
                ) : (
                  (rowDialog?.rows || []).map((r, i) => (
                    <TableRow key={i}>
                      {(rowDialog?.columns || []).map((c) => (
                        <TableCell key={c.key} className={`text-xs whitespace-pre-line ${c.align === "right" ? "text-right" : ""}`}>
                          {r[c.key] ?? "—"}
                        </TableCell>
                      ))}
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(pendingExport)} onOpenChange={(open) => !open && setPendingExport(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Include {payload?.cellNotesLabel || "cell notes"}?</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            Export the report with {payload?.cellNotesLabel || "the notes"} next to the marks, or without them.
          </p>
          <DialogFooter className="gap-2">
            <Button
              variant="outline"
              onClick={() => { pendingExport(applyCellNotes(payload, false)); setPendingExport(null); }}
            >
              Without
            </Button>
            <Button onClick={() => { pendingExport(applyCellNotes(payload, true)); setPendingExport(null); }}>
              With {payload?.cellNotesLabel || "notes"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={actionModal.open}
        onOpenChange={(open) => !open && setActionModal({ open: false, action: null, row: null, form: {} })}
      >
        <DialogContent className="sm:max-w-lg max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{actionModal.action?.label || "Update Record"}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-2">
            {(actionModal.action?.fields || []).length === 0 ? (
              <p className="text-sm text-slate-600">
                Apply "{actionModal.action?.label || "this action"}" to the selected record?
              </p>
            ) : (
              (actionModal.action?.fields || []).map((fld) => (
                <div key={fld.key} className="space-y-1">
                  <Label className="text-xs">{fld.label}</Label>
                  {fld.type === "select" ? (
                    <Select
                      value={String(actionModal.form[fld.key] ?? "")}
                      onValueChange={(v) => setActionModal((p) => ({ ...p, form: { ...p.form, [fld.key]: v } }))}
                    >
                      <SelectTrigger className="h-9">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {(fld.options || []).map((o) => (
                          <SelectItem key={o.value} value={String(o.value)}>{o.label}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <Input
                      type={fld.type || "text"}
                      value={actionModal.form[fld.key] ?? ""}
                      placeholder={fld.placeholder || ""}
                      onChange={(e) => setActionModal((p) => ({ ...p, form: { ...p.form, [fld.key]: e.target.value } }))}
                    />
                  )}
                </div>
              ))
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setActionModal({ open: false, action: null, row: null, form: {} })}>
              Cancel
            </Button>
            <Button
              className="bg-primary hover:bg-primary/90 text-primary-foreground"
              disabled={actionMutation.isPending}
              onClick={() =>
                actionMutation.mutate({
                  action: resolveActionKey(actionModal.action),
                  body: { ...actionModal.row?.actionContext, ...actionModal.form },
                })
              }
            >
              {actionMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin mr-1" /> : null}
              Submit
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};

export default ReportEngineView;
