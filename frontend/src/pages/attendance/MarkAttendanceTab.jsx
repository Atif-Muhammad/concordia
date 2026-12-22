import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import {
  CheckCircle2,
  XCircle,
  Clock,
  UserCheck,
  Timer,
  LockKeyhole,
  SlidersHorizontal,
  AlertCircle,
  Undo2,
  Printer,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import usePermissions from "@/hooks/usePermissions";
import {
  getProgramNames,
  getClasses,
  getSections,
  fetchStudentAttendance,
  updateStudentAttendance,
  deleteStudentAttendanceRecord,
  getTeacherClasses,
  getAcademicSessions,
  getHolidays,
  getAttendanceSkips,
} from "../../../config/apis";
import { STATUS, STATUS_LABEL, tally, formatRate } from "@/lib/attendanceStatus";
import { holidayCoversDate } from "@/pages/hr-payroll/holidayCalendar";
import { openManagedPrintWindow } from "@/lib/managedPrint";
import { buildBlankAttendanceSheetHtml } from "./attendanceSheet";

const extractId = (val) => {
  if (!val) return "";
  if (typeof val === "object") return String(val._id || val.id || "");
  return String(val);
};

// Statuses are the upper-case names everywhere (lib/attendanceStatus.js); a day with no marking has none
const normalizeAttendanceStatus = (status) => status || "";
// Local YYYY-MM-DD (toISOString gives the UTC date: yesterday before 5 AM in Pakistan)
const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export default function MarkAttendanceTab() {
  const { toast } = useToast();
  const [searchParams] = useSearchParams();
  const initialClassId = searchParams.get("classId") || "";
  const initialSectionId = searchParams.get("sectionId") || "";
  const initialDate = searchParams.get("date") || "";

  // Same rule as the server (teacherScope with teachersByMapping): a teaching-only staff member always works on
  // their class-teacher classes; dual-role and non-teaching staff reach every class with the Attendance > Mark
  // permission, and only their class-teacher classes without it. The server checks every load / save / undo.
  const { canRead, canCreate, canUpdate, canDelete, isSuperAdmin, currentUser } = usePermissions("Attendance", "mark");
  const isTeachingOnly = !isSuperAdmin && !currentUser?.isNonTeaching
    && Boolean(currentUser?.isTeaching || ["TEACHER", "Teacher"].includes(currentUser?.role));
  const isTeacherScoped = isTeachingOnly || !(isSuperAdmin || canRead || canCreate || canUpdate);
  const canMarkAttendance = isTeacherScoped || isSuperAdmin || canCreate || canUpdate;
  const canUndoAttendance = isTeacherScoped || isSuperAdmin || canDelete;

  const [markDate, setMarkDate] = useState(initialDate || localToday());
  const [selectedProgramId, setSelectedProgramId] = useState("");
  const [selectedClassId, setSelectedClassId] = useState(initialClassId || "");
  const [selectedSectionId, setSelectedSectionId] = useState(initialSectionId || "");
  const [fetchedStudents, setFetchedStudents] = useState([]);
  const [hasLoadedStudents, setHasLoadedStudents] = useState(false);
  const [attendanceChanges, setAttendanceChanges] = useState({});
  // From the server, which enforces both ('' = open): why nothing can be marked on the loaded date, and why its
  // saved days cannot be changed / undone (students not marked yet can still be marked)
  const [lockReason, setLockReason] = useState("");
  const [savedLockReason, setSavedLockReason] = useState("");
  const [undoingId, setUndoingId] = useState(null);
  const [showMarkFilters, setShowMarkFilters] = useState(true);

  // Undo confirmation dialog state
  // Transient status alert
  const [statusAlert, setStatusAlert] = useState(null);
  const statusAlertTimerRef = useRef(null);

  const showStatusAlert = useCallback((message, icon = STATUS.PRESENT) => {
    if (statusAlertTimerRef.current) clearTimeout(statusAlertTimerRef.current);
    setStatusAlert({ message, icon });
    statusAlertTimerRef.current = setTimeout(() => setStatusAlert(null), 1800);
  }, []);

  // Teachers pick only from their own class-teacher classes (below), so the full lists are not fetched for them
  const { data: programs = [] } = useQuery({
    queryKey: ["programs"],
    queryFn: getProgramNames,
    enabled: !isTeacherScoped,
  });

  const { data: classesData = [] } = useQuery({
    queryKey: ["classes"],
    queryFn: getClasses,
    enabled: !isTeacherScoped,
  });

  const { data: sectionsData = [] } = useQuery({
    queryKey: ["sections"],
    queryFn: getSections,
    enabled: !isTeacherScoped,
  });

  const { data: academicSessions = [] } = useQuery({
    queryKey: ["academicSessions"],
    queryFn: getAcademicSessions,
  });
  const activeSession = academicSessions.find(s => s.isActive === true);
  const activeSessionId = activeSession?.id;

  const { data: holidays = [] } = useQuery({
    queryKey: ["holidays"],
    queryFn: getHolidays,
  });

  const { data: classSkips = [], refetch: refetchSkips } = useQuery({
    queryKey: ["attendanceSkips", selectedClassId, selectedSectionId],
    queryFn: () => {
      const sid = selectedSectionId && selectedSectionId !== "*" ? selectedSectionId : undefined;
      return getAttendanceSkips(selectedClassId, sid);
    },
    enabled: !!selectedClassId,
  });

  const toLocalDateStr = (d) => {
    if (!d) return "";
    const dt = typeof d === "string" ? new Date(d) : d;
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, "0");
    const day = String(dt.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  };

  const isGlobalHoliday = useMemo(() => {
    if (!markDate || !holidays.length) return false;
    return holidays.some(h => holidayCoversDate(h, markDate));
  }, [markDate, holidays]);

  const isClassHoliday = useMemo(() => {
    if (!markDate || !classSkips.length) return false;
    return classSkips.some(s => toLocalDateStr(s.date) === markDate);
  }, [markDate, classSkips]);

  const isDateHoliday = useMemo(() => {
    // The whole page is off only on a holiday, or when every listed student has a class holiday
    // (with "All Sections" one section may be off while the others are not: see each row)
    return isGlobalHoliday || (fetchedStudents.length > 0 && fetchedStudents.every(s => s.attendance?.[0]?.isHoliday));
  }, [isGlobalHoliday, fetchedStudents]);

  const activeHolidayTitle = useMemo(() => {
    if (isGlobalHoliday) {
      const h = holidays.find(h => holidayCoversDate(h, markDate));
      if (h) return h.title || "Holiday";
    }
    if (isClassHoliday) {
      const s = classSkips.find(s => toLocalDateStr(s.date) === markDate);
      if (s) return s.reason || "Class Holiday";
    }
    const st = fetchedStudents.find(s => s.isHoliday || s.attendance?.[0]?.isHoliday);
    if (st) return st.holidayTitle || st.attendance?.[0]?.notes || "Holiday";
    return null;
  }, [isGlobalHoliday, isClassHoliday, holidays, classSkips, markDate, fetchedStudents]);

  const teacherStaffId = currentUser?.refId || currentUser?.staffDbId || currentUser?.id;
  // Server returns only the classes / sections this teacher is class teacher of in the active session,
  // the same rule the attendance endpoints enforce
  const { data: rawTeacherClassMappings = [], isLoading: isClassesLoading } = useQuery({
    queryKey: ["teacherClasses", teacherStaffId, "classTeacher", activeSessionId],
    queryFn: () => getTeacherClasses(teacherStaffId, { sessionId: activeSessionId, classTeacherOnly: true }),
    enabled: isTeacherScoped && !!teacherStaffId
  });

  const teacherClassMappings = useMemo(
    () => (Array.isArray(rawTeacherClassMappings) ? rawTeacherClassMappings : rawTeacherClassMappings?.data || []),
    [rawTeacherClassMappings]
  );

  // Selected class object to inspect allowSections
  const selectedClass = useMemo(() => {
    const list = isTeacherScoped
      ? teacherClassMappings.map(m => m.classId || m.class).filter(Boolean)
      : classesData;
    return list.find(c => extractId(c) === selectedClassId) || null;
  }, [isTeacherScoped, teacherClassMappings, classesData, selectedClassId]);

  const isSectionApplicable = selectedClass ? selectedClass.allowSections !== false : true;

  const { data: attendanceData, refetch: refetchAttendance, isFetching, error: attendanceError } = useQuery({
    queryKey: ["studentAttendance", selectedClassId, selectedSectionId, markDate, activeSessionId],
    queryFn: () => {
      const sectionParam = isSectionApplicable && selectedSectionId && selectedSectionId !== "*" ? selectedSectionId : "";
      return fetchStudentAttendance(selectedClassId, sectionParam, markDate, activeSessionId);
    },
    enabled: false
  });

  // Programs for selection
  const availablePrograms = useMemo(() => {
    if (!isTeacherScoped) return programs;
    const teacherProgMap = new Map();
    teacherClassMappings.forEach(m => {
      const cls = m.classId || m.class;
      const prog = cls?.programId || cls?.program || m.programId || m.program;
      const pId = extractId(prog);
      if (pId) {
        teacherProgMap.set(pId, prog?.name ? prog : (programs.find(p => extractId(p) === pId) || { _id: pId, id: pId, name: pId }));
      }
    });
    return Array.from(teacherProgMap.values());
  }, [programs, isTeacherScoped, teacherClassMappings]);

  // Unique classes for teachers
  const teacherClasses = useMemo(() => {
    if (!isTeacherScoped) return [];
    const mapped = teacherClassMappings.map(mapping => {
      const cls = mapping.classId || mapping.class;
      if (!cls) return null;
      const prog = cls.programId || cls.program || mapping.programId || mapping.program;
      return {
        ...cls,
        id: extractId(cls),
        _id: extractId(cls),
        programId: prog,
        program: prog,
        programName: prog?.name || 'N/A'
      };
    }).filter(Boolean);
    return mapped.filter((c, idx, arr) => arr.findIndex(x => extractId(x) === extractId(c)) === idx);
  }, [isTeacherScoped, teacherClassMappings]);

  // Classes filtered by selected program
  const availableClasses = useMemo(() => {
    const baseList = isTeacherScoped ? teacherClasses : classesData;
    if (!selectedProgramId) return [];
    return baseList.filter(c => extractId(c.programId || c.program) === selectedProgramId);
  }, [isTeacherScoped, teacherClasses, classesData, selectedProgramId]);

  // Sections filtered by selected class
  const availableSections = useMemo(() => {
    if (!selectedClassId || !isSectionApplicable) return [];
    if (isTeacherScoped) {
      const matchingMappings = teacherClassMappings.filter(
        mapping => extractId(mapping.classId || mapping.class) === selectedClassId
      );
      const secs = matchingMappings
        .map(mapping => mapping.sectionId || mapping.section)
        .filter(Boolean);
      const uniqueSecs = secs.filter((section, idx, arr) => arr.findIndex(s => extractId(s) === extractId(section)) === idx);
      if (uniqueSecs.length > 0) return uniqueSecs;
      if (matchingMappings.some(m => !(m.sectionId || m.section)) && selectedClass?.sections?.length) {
        return selectedClass.sections;
      }
      return [];
    }
    if (selectedClass?.sections?.length) {
      return selectedClass.sections;
    }
    return sectionsData.filter(s => extractId(s.classId || s.class) === selectedClassId);
  }, [selectedClassId, isSectionApplicable, isTeacherScoped, teacherClassMappings, selectedClass, sectionsData]);

  // Synchronize URL search params and auto-select single options for teacher
  // Only when the link's date changes (it used to undo every date the user picked)
  useEffect(() => {
    if (initialDate) setMarkDate(initialDate);
  }, [initialDate]);

  useEffect(() => {
    if (initialClassId && !selectedClassId) {
      const clsList = isTeacherScoped ? teacherClasses : classesData;
      const match = clsList.find((c) => extractId(c) === initialClassId);
      if (match) {
        setSelectedClassId(initialClassId);
        const pId = extractId(match.programId || match.program);
        if (pId) setSelectedProgramId(pId);
      }
    }
  }, [initialClassId, selectedClassId, isTeacherScoped, teacherClasses, classesData]);

  useEffect(() => {
    if (initialSectionId && selectedClassId && !selectedSectionId) {
      setSelectedSectionId(initialSectionId);
    }
  }, [initialSectionId, selectedClassId, selectedSectionId]);

  // Auto-select program if only one available in teacher mode
  useEffect(() => {
    if (isTeacherScoped && availablePrograms.length === 1 && !selectedProgramId) {
      setSelectedProgramId(extractId(availablePrograms[0]));
    }
  }, [isTeacherScoped, availablePrograms, selectedProgramId]);

  // Auto-select class if only one available in selected program for teacher
  useEffect(() => {
    if (isTeacherScoped && availableClasses.length === 1 && !selectedClassId) {
      const singleClass = availableClasses[0];
      const singleClassId = extractId(singleClass);
      setSelectedClassId(singleClassId);
      const allowSec = singleClass ? singleClass.allowSections !== false : true;
      setSelectedSectionId(allowSec ? "*" : "");
    }
  }, [isTeacherScoped, availableClasses, selectedClassId]);

  const handleProgramChange = (val) => {
    setSelectedProgramId(val);
    setSelectedClassId("");
    setSelectedSectionId("");
    setFetchedStudents([]);
    setHasLoadedStudents(false);
    setAttendanceChanges({});
  };

  const handleClassChange = (val) => {
    setSelectedClassId(val);
    const cls = classesData.find(c => extractId(c) === val) || teacherClasses.find(c => extractId(c) === val);
    const allowSec = cls ? cls.allowSections !== false : true;
    setSelectedSectionId(allowSec ? "*" : "");
    setFetchedStudents([]);
    setHasLoadedStudents(false);
    setAttendanceChanges({});
  };

  const handleSectionChange = (val) => {
    setSelectedSectionId(val);
    setFetchedStudents([]);
    setHasLoadedStudents(false);
    setAttendanceChanges({});
  };

  useEffect(() => {
    if (selectedClassId) {
      setFetchedStudents([]);
      setHasLoadedStudents(false);
      setAttendanceChanges({});
      refetchSkips();
    }
  }, [selectedClassId, selectedSectionId, activeSessionId]);

  const selectedClassHasWideTeacherMapping = useMemo(() => {
    return isTeacherScoped && teacherClassMappings.some(
      mapping => extractId(mapping.classId || mapping.class) === selectedClassId && !(mapping.sectionId || mapping.section)
    );
  }, [isTeacherScoped, teacherClassMappings, selectedClassId]);

  useEffect(() => {
    if (!isTeacherScoped || !selectedClassId || selectedClassHasWideTeacherMapping || !isSectionApplicable) return;
    const allowedIds = availableSections.map(s => extractId(s));
    if (allowedIds.length > 0 && (!selectedSectionId || selectedSectionId === "*" || !allowedIds.includes(selectedSectionId))) {
      setSelectedSectionId(allowedIds[0]);
    }
  }, [isTeacherScoped, selectedClassId, selectedSectionId, selectedClassHasWideTeacherMapping, isSectionApplicable, availableSections]);

  const handleStatusChange = async (student, status) => {
    if (isDateHoliday) {
      toast({
        title: "Holiday date",
        description: "Attendance actions are blocked on a holiday.",
        variant: "destructive",
      });
      return;
    }
    const studentId = extractId(student?.id || student?._id);
    const att = student?.attendance?.[0];
    if (lockReason || att?.id || att?.isHoliday) return;
    const dbStatus = normalizeAttendanceStatus(att?.status);
    const draftStatus = normalizeAttendanceStatus(attendanceChanges[studentId]);
    const currentStatus = draftStatus || dbStatus;

    // Clicking the picked status again clears the pick (saved days are undone with the Undo button)
    if (currentStatus === status) {
      setAttendanceChanges(prev => {
        const next = { ...prev };
        delete next[studentId];
        return next;
      });
      return;
    }

    setAttendanceChanges(prev => ({ ...prev, [studentId]: status }));
    showStatusAlert(STATUS_LABEL[status] || status, status);
  };

  const applyFetched = (result) => {
    const data = result?.data;
    setFetchedStudents(data?.attendance || (Array.isArray(data) ? data : []));
    setLockReason(data?.lockReason || "");
    setSavedLockReason(data?.savedLockReason || "");
    setHasLoadedStudents(true);
  };

  const handleUndo = async (student) => {
    const studentId = extractId(student.id || student._id);
    const att = student.attendance?.[0];
    if (!att?.id) return;
    setUndoingId(studentId);
    try {
      await deleteStudentAttendanceRecord({ studentId, classId: selectedClassId, date: markDate, attendanceId: att.id });
      applyFetched(await refetchAttendance({ throwOnError: true }));
      toast({ title: "Attendance undone", description: `${getFullName(student)} is Not Marked again.`, variant: "success" });
    } catch (error) {
      toast({ title: "Could not undo attendance", description: error?.message, variant: "destructive" });
    } finally {
      setUndoingId(null);
    }
  };

  const handleLoadStudents = async () => {
    const missing = [];
    if (!selectedProgramId) missing.push("Program");
    if (!selectedClassId) missing.push("Class");
    if (!markDate) missing.push("Date");
    if (missing.length > 0) {
      toast({ title: `Select ${missing.join(", ")} before loading students`, variant: "destructive" });
      return;
    }
    try {
      setFetchedStudents([]);
      setHasLoadedStudents(false);
      setAttendanceChanges({});
      applyFetched(await refetchAttendance({ throwOnError: true }));
    } catch (error) {
      toast({ title: error?.message || "Failed to fetch students", variant: "destructive" });
    }
  };

  const handleSaveAttendance = async () => {
    if (!fetchedStudents.length) {
      toast({ title: "Load students before saving attendance", variant: "destructive" });
      return;
    }

    if (lockReason) {
      toast({ title: "Attendance locked", description: lockReason, variant: "destructive" });
      return;
    }

    // Only what this screen changes. Saved days are not re-sent (that rewrote who marked them and when);
    // approved leaves are saved when the leave is approved.
    const studentsToSave = fetchedStudents
      .map((student) => {
        const studentId = String(extractId(student.id || student._id));
        const att = student.attendance?.[0];
        if (att?.id) return null;
        const status = attendanceChanges[studentId];
        if (!status || att?.isHoliday) return null;
        return { studentId, status, notes: "" };
      })
      .filter(Boolean);

    if (studentsToSave.length === 0) {
      toast({ title: "Nothing new to save", description: "Mark students first. Saved days are changed with Undo.", variant: "default" });
      return;
    }

    const sectionParam = isSectionApplicable && selectedSectionId && selectedSectionId !== "*" ? selectedSectionId : null;

    const payload = {
      classId: selectedClassId,
      sectionId: sectionParam,
      sessionId: activeSessionId,
      date: markDate,
      students: studentsToSave,
    };

    try {
      await updateStudentAttendance(payload);
      toast({ title: "Attendance saved", description: `${studentsToSave.length} student(s) recorded.`, variant: "success" });
      setAttendanceChanges({});
      applyFetched(await refetchAttendance({ throwOnError: true }));
    } catch (error) {
      toast({ title: "Failed to save attendance", description: error?.message, variant: "destructive" });
    }
  };

  const handlePrintBlankSheet = async () => {
    if (!fetchedStudents.length) {
      toast({ title: "Load students first", description: "The sheet lists the loaded students.", variant: "destructive" });
      return;
    }
    const program = availablePrograms.find(p => extractId(p) === selectedProgramId);
    const section = selectedSectionId && selectedSectionId !== "*" ? availableSections.find(s => extractId(s) === selectedSectionId) : null;
    const origin = typeof window !== "undefined" ? window.location.origin : "";
    await openManagedPrintWindow({
      report: true,
      title: "Attendance Sheet",
      toast,
      html: buildBlankAttendanceSheetHtml({
        students: fetchedStudents,
        programName: program?.name,
        className: selectedClass?.name,
        sectionName: !isSectionApplicable ? "Not applicable" : section?.name || "All sections",
        date: markDate,
        logoUrl: `${origin}/logo.png`,
      }),
    });
  };

  const getFullName = (student) => {
    return `${student.fName} ${student.lName || ""}`.trim();
  };

  // Shared rules (lib/attendanceStatus.js): unmarked students and holidays are not in the rate
  const calculateStats = () => {
    const t = tally(fetchedStudents
      .filter(student => !student.attendance?.[0]?.isHoliday)
      .map(student => attendanceChanges[extractId(student.id || student._id)] || student.attendance?.[0]?.status || null));
    return { present: t.present, absent: t.absent, leave: t.leave, shortLeave: t.shortLeave, notMarked: t.unmarked, rate: t.rate };
  };

  const stats = calculateStats();

  if (isTeacherScoped && isClassesLoading) {
    return <p className="py-12 text-center text-sm text-muted-foreground">Loading your classes...</p>;
  }

  return (
    <div className="space-y-6">
      {/* Teacher notice if not assigned as Class Teacher for any class; nothing else is shown */}
      {isTeacherScoped && teacherClassMappings.length === 0 ? (
        <Card className="border border-amber-200 bg-amber-50/60 dark:bg-amber-950/20 shadow-xs">
          <CardContent className="p-4 flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="text-sm font-semibold text-amber-900 dark:text-amber-200">
                Not Assigned as Class Teacher
              </p>
              <p className="text-xs text-amber-800/90 dark:text-amber-300/80 leading-relaxed">
                Attendance marking in the teacher portal is available for designated Class Teachers. You are currently not assigned as a Class Teacher for any class in the active session. Please contact your administrator to assign you as Class Teacher under <strong>Academics &gt; Teacher-Class Assignments</strong>.
              </p>
            </div>
          </CardContent>
        </Card>
      ) : (<>

      {/* Filters Card */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between pb-3">
          <CardTitle>Attendance Controls</CardTitle>
          <Button variant="outline" size="sm" className="gap-2" onClick={() => setShowMarkFilters((s) => !s)}>
            <SlidersHorizontal className="w-4 h-4" />
            {showMarkFilters ? "Hide Filters" : "Filters"}
          </Button>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className={`transition-all duration-300 ease-out overflow-hidden ${showMarkFilters ? "max-h-[360px] opacity-100" : "max-h-0 opacity-0 -translate-y-1 pointer-events-none"}`}>
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-4 pb-4">
              <div className="space-y-2">
                <Label>Date</Label>
                <Input
                  type="date"
                  max={localToday()}
                  value={markDate}
                  onChange={e => {
                    setMarkDate(e.target.value);
                    setLockReason("");
                    setFetchedStudents([]);
                    setHasLoadedStudents(false);
                    setAttendanceChanges({});
                  }}
                />
              </div>

              <div className="space-y-2">
                <Label>Program</Label>
                <Select value={selectedProgramId} onValueChange={handleProgramChange}>
                  <SelectTrigger><SelectValue placeholder="Select program" /></SelectTrigger>
                  <SelectContent>
                    {availablePrograms.map(p => (
                      <SelectItem key={extractId(p)} value={extractId(p)}>
                        {p.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <Label>Class</Label>
                <Select value={selectedClassId} onValueChange={handleClassChange} disabled={!selectedProgramId}>
                  <SelectTrigger><SelectValue placeholder={!selectedProgramId ? "Select program first" : "Select class"} /></SelectTrigger>
                  <SelectContent>
                    {availableClasses.map(c => (
                      <SelectItem key={extractId(c)} value={extractId(c)}>
                        {c.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <Label>Section</Label>
                <Select
                  value={selectedSectionId}
                  onValueChange={handleSectionChange}
                  disabled={!selectedClassId || !isSectionApplicable}
                >
                  <SelectTrigger>
                    <SelectValue
                      placeholder={
                        !selectedClassId
                           ? "Select class first"
                          : !isSectionApplicable
                          ? "Not Applicable"
                          : "Select section"
                      }
                    />
                  </SelectTrigger>
                  <SelectContent>
                    {isSectionApplicable && (
                      <>
                        {(!isTeacherScoped || selectedClassHasWideTeacherMapping) && <SelectItem value="*">All Sections</SelectItem>}
                        {availableSections.map(s => (
                          <SelectItem key={extractId(s)} value={extractId(s)}>{s.name}</SelectItem>
                        ))}
                      </>
                    )}
                  </SelectContent>
                </Select>
              </div>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-t pt-4">
            <Button
              onClick={handleLoadStudents}
              disabled={isFetching || !selectedProgramId || !selectedClassId}
              className="w-full sm:w-auto"
            >
              {isFetching ? "Loading Students..." : "Load Students"}
            </Button>

            <Button
              variant="outline"
              onClick={handlePrintBlankSheet}
              disabled={!hasLoadedStudents || fetchedStudents.length === 0}
              className="w-full sm:w-auto gap-2"
              title="Print or save as PDF an empty sheet (P / A boxes) for the loaded students"
            >
              <Printer className="w-4 h-4" /> Print blank sheet
            </Button>

            {canMarkAttendance && (
              <Button onClick={handleSaveAttendance} disabled={!fetchedStudents.length || !!lockReason || isDateHoliday} className="w-full sm:w-auto">
                Save Attendance
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Attendance Stats Cards */}
      {hasLoadedStudents && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 sm:gap-4">
          <Card>
            <CardContent className="p-2.5 sm:pt-6 sm:p-6">
              <div className="text-base sm:text-2xl font-bold">{fetchedStudents.length}</div>
              <p className="text-[10px] sm:text-xs text-muted-foreground">Total Students</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-2.5 sm:pt-6 sm:p-6">
              <div className="text-base sm:text-2xl font-bold text-green-600">{stats.present}</div>
              <p className="text-[10px] sm:text-xs text-muted-foreground">Present</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-2.5 sm:pt-6 sm:p-6">
              <div className="text-base sm:text-2xl font-bold text-red-600">{stats.absent}</div>
              <p className="text-[10px] sm:text-xs text-muted-foreground">Absent</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-2.5 sm:pt-6 sm:p-6">
              <div className="text-base sm:text-2xl font-bold text-amber-600">{formatRate(stats.rate)}</div>
              <p className="text-[10px] sm:text-xs text-muted-foreground">Attendance Rate</p>
            </CardContent>
          </Card>
        </div>
      )}

      {/* Quick Mark Buttons */}
      {hasLoadedStudents && canMarkAttendance && (
        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
          <Button
            size="sm"
            variant="outline"
            className="text-xs h-7 sm:h-8 px-2 sm:px-3 text-green-600 hover:text-green-700 hover:bg-green-50"
            disabled={isDateHoliday || !!lockReason}
            onClick={() => {
              if (isDateHoliday || lockReason) return;
              const newChanges = {};
              fetchedStudents.forEach(s => { if (!s.attendance?.[0]?.id && !s.attendance?.[0]?.isHoliday) newChanges[extractId(s.id || s._id)] = STATUS.PRESENT; });
              setAttendanceChanges(newChanges);
              showStatusAlert("All Present", STATUS.PRESENT);
            }}
          >
            Mark All Present
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="text-xs h-7 sm:h-8 px-2 sm:px-3 text-red-600 hover:text-red-700 hover:bg-red-50"
            disabled={isDateHoliday || !!lockReason}
            onClick={() => {
              if (isDateHoliday || lockReason) return;
              const newChanges = {};
              fetchedStudents.forEach(s => { if (!s.attendance?.[0]?.id && !s.attendance?.[0]?.isHoliday) newChanges[extractId(s.id || s._id)] = STATUS.ABSENT; });
              setAttendanceChanges(newChanges);
              showStatusAlert("All Absent", STATUS.ABSENT);
            }}
          >
            Mark All Absent
          </Button>
          {!isTeacherScoped && <Button
            size="sm"
            variant="outline"
            className="text-xs h-7 sm:h-8 px-2 sm:px-3 text-amber-600 hover:text-amber-700 hover:bg-amber-50"
            disabled={isDateHoliday || !!lockReason}
            onClick={() => {
              if (isDateHoliday || lockReason) return;
              const newChanges = {};
              fetchedStudents.forEach(s => { if (!s.attendance?.[0]?.id && !s.attendance?.[0]?.isHoliday) newChanges[extractId(s.id || s._id)] = STATUS.LEAVE; });
              setAttendanceChanges(newChanges);
              showStatusAlert("All Leave", STATUS.LEAVE);
            }}
          >
            Mark All Leave
          </Button>}
          {isDateHoliday && (
            <Badge
              variant="outline"
              className="text-xs bg-purple-50 text-purple-700 border-purple-300 dark:bg-purple-950 dark:text-purple-300"
            >
              {activeHolidayTitle || "Holiday"} · Actions Blocked
            </Badge>
          )}
          {(lockReason || savedLockReason) && (
            <Badge variant="outline" className="text-xs bg-amber-50 text-amber-800 border-amber-300 gap-1">
              <LockKeyhole className="w-3 h-3" /> {lockReason || `${savedLockReason} Students not marked yet can still be marked.`}
            </Badge>
          )}
        </div>
      )}

      {/* Attendance Students Table */}
      <Card>
        <CardHeader>
          <CardTitle>Students Attendance Table</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="rounded-md border">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/50 hover:bg-muted/50">
                  <TableHead className="py-2 px-2 sm:px-3 text-xs font-semibold sm:w-[320px]">Student</TableHead>
                  <TableHead className="py-2 px-2 sm:px-3 text-xs font-semibold hidden md:table-cell">Class / Section</TableHead>
                  <TableHead className="py-2 px-2 sm:px-3 text-xs font-semibold hidden sm:table-cell">Current Status</TableHead>
                  <TableHead className="py-2 px-2 sm:px-3 text-xs font-semibold text-right sm:text-left">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {!hasLoadedStudents ? (
                  <TableRow>
                    <TableCell colSpan={4} className="py-6 px-3 text-xs sm:text-sm text-center text-muted-foreground">
                      Select filters and click "Load Students" to view attendance
                    </TableCell>
                  </TableRow>
                ) : fetchedStudents.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={4} className="py-6 px-3 text-xs sm:text-sm text-center text-muted-foreground">
                      No students found for this class and section
                    </TableCell>
                  </TableRow>
                ) : (
                  fetchedStudents.map(student => {
                    const studentId = extractId(student.id || student._id);
                    const att = student.attendance?.[0];
                    const isSaved = Boolean(att?.id);
                    const rowLock = lockReason || (isSaved ? savedLockReason : "");
                    const fatherName = student.fatherOrguardian || "—";
                    const effectiveStatus = attendanceChanges[studentId] || normalizeAttendanceStatus(att?.status) || "not_marked";

                    return (
                      <TableRow key={studentId} className="hover:bg-muted/40 transition-colors">
                        {/* Name on top; full roll number and father below (only names are cut with …, full text on hover) */}
                        <TableCell className="py-1.5 sm:py-2 px-2 sm:px-3 max-w-[190px] sm:max-w-[320px]">
                          <div className="min-w-0 leading-tight space-y-0.5">
                            <div className="truncate text-xs sm:text-[13px] font-medium text-foreground" title={getFullName(student)}>
                              {getFullName(student)}
                            </div>
                            <div className="flex items-center gap-1.5 min-w-0 text-[10px] sm:text-[11px] text-muted-foreground">
                              <span className="shrink-0 whitespace-nowrap rounded bg-muted px-1 py-px font-mono text-foreground/80">
                                {student.rollNumber || "—"}
                              </span>
                              <span className="truncate" title={`Father: ${fatherName}`}>Father: {fatherName}</span>
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className="py-2 px-2 sm:px-3 text-xs sm:text-sm hidden md:table-cell">
                          {student.class?.name} {student.section?.name ? `(${student.section.name})` : ""}
                        </TableCell>
                        <TableCell className="py-2 px-2 sm:px-3 text-xs sm:text-sm hidden sm:table-cell">
                          {effectiveStatus === STATUS.PRESENT && <Badge className="bg-green-500 text-xs">Present</Badge>}
                          {effectiveStatus === STATUS.ABSENT && <Badge className="bg-red-500 text-xs">Absent</Badge>}
                          {effectiveStatus === STATUS.LEAVE && (
                            <Badge className="bg-amber-500 text-xs">
                              Leave {att?.isApprovedLeave ? "(Approved)" : ""}
                            </Badge>
                          )}
                          {effectiveStatus === STATUS.SHORT_LEAVE && <Badge className="bg-blue-500 text-xs">Short Leave</Badge>}
                          {effectiveStatus === "not_marked" && <Badge variant="outline" className="text-xs">Not Marked</Badge>}
                          {student.pendingLeave && (
                            <Badge
                              variant="outline"
                              className="ml-1 text-[10px] bg-amber-50 text-amber-700 border-amber-200"
                              title={`Leave requested ${student.pendingLeave.fromDate} to ${student.pendingLeave.toDate}: ${student.pendingLeave.reason || ""}. It counts only after approval.`}
                            >
                              Leave requested
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell className="py-2 px-2 sm:px-3 text-xs sm:text-sm">
                          {isSaved && att?.leaveId ? (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span className="flex justify-end sm:justify-start cursor-help">
                                  <Badge variant="outline" className="text-[10px] sm:text-xs bg-amber-50 text-amber-700 border-amber-200">
                                    On leave
                                  </Badge>
                                </span>
                              </TooltipTrigger>
                              <TooltipContent>This day comes from an approved leave. Cancel the leave in Leave Management to change it.</TooltipContent>
                            </Tooltip>
                          ) : rowLock ? (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span className="flex items-center gap-1 text-xs text-muted-foreground cursor-help justify-end sm:justify-start">
                                  <LockKeyhole className="w-3.5 h-3.5 text-amber-500" /> Locked
                                </span>
                              </TooltipTrigger>
                              <TooltipContent>{rowLock}</TooltipContent>
                            </Tooltip>
                          ) : isDateHoliday || att?.isHoliday ? (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span className="flex items-center gap-1 text-xs text-purple-600 cursor-not-allowed font-medium justify-end sm:justify-start">
                                  <Badge variant="outline" className="text-[10px] sm:text-xs bg-purple-50 text-purple-700 border-purple-200">
                                    Holiday
                                  </Badge>
                                </span>
                              </TooltipTrigger>
                              <TooltipContent>Attendance actions are blocked on holidays</TooltipContent>
                            </Tooltip>
                          ) : isSaved ? (
                            <div className="flex justify-end sm:justify-start">
                              {canUndoAttendance ? (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-8 gap-1.5 px-3 text-xs"
                                  disabled={undoingId !== null}
                                  onClick={() => handleUndo(student)}
                                >
                                  <Undo2 className="w-3.5 h-3.5" />
                                  {undoingId === studentId ? "Undoing…" : "Undo"}
                                </Button>
                              ) : (
                                <span className="text-xs text-muted-foreground">Saved</span>
                              )}
                            </div>
                          ) : !canMarkAttendance ? (
                            <div className="flex justify-end sm:justify-start">
                              <Badge
                                variant="outline"
                                className={`text-[10px] sm:text-xs capitalize font-medium ${
                                  effectiveStatus === STATUS.PRESENT ? "bg-green-50 text-green-700 border-green-200" :
                                  effectiveStatus === STATUS.ABSENT ? "bg-red-50 text-red-700 border-red-200" :
                                  effectiveStatus === STATUS.LEAVE ? "bg-amber-50 text-amber-700 border-amber-200" :
                                  effectiveStatus === STATUS.SHORT_LEAVE ? "bg-blue-50 text-blue-700 border-blue-200" :
                                  "bg-muted text-muted-foreground"
                                }`}
                              >
                                {effectiveStatus ? effectiveStatus.replace("_", " ") : "Not Marked"}
                              </Badge>
                            </div>
                          ) : (
                            <div className="flex gap-1 justify-end sm:justify-start">
                              <Button
                                size="sm"
                                variant={effectiveStatus === STATUS.PRESENT ? "default" : "outline"}
                                className={`h-7 w-7 sm:h-8 sm:w-8 p-0 text-xs font-bold ${effectiveStatus === STATUS.PRESENT ? "bg-green-600 hover:bg-green-700 text-white" : ""}`}
                                onClick={() => handleStatusChange(student, STATUS.PRESENT)}
                              >
                                P
                              </Button>
                              <Button
                                size="sm"
                                variant={effectiveStatus === STATUS.ABSENT ? "default" : "outline"}
                                className={`h-7 w-7 sm:h-8 sm:w-8 p-0 text-xs font-bold ${effectiveStatus === STATUS.ABSENT ? "bg-red-600 hover:bg-red-700 text-white" : ""}`}
                                onClick={() => handleStatusChange(student, STATUS.ABSENT)}
                              >
                                A
                              </Button>
                              {!isTeacherScoped && (<>
                              <Button
                                size="sm"
                                variant={effectiveStatus === STATUS.LEAVE ? "default" : "outline"}
                                className={`h-7 w-7 sm:h-8 sm:w-8 p-0 text-xs font-bold ${effectiveStatus === STATUS.LEAVE ? "bg-amber-600 hover:bg-amber-700 text-white" : ""}`}
                                onClick={() => handleStatusChange(student, STATUS.LEAVE)}
                              >
                                L
                              </Button>
                              <Button
                                size="sm"
                                variant={effectiveStatus === STATUS.SHORT_LEAVE ? "default" : "outline"}
                                className={`h-7 w-7 sm:h-8 sm:w-8 p-0 text-xs font-bold ${effectiveStatus === STATUS.SHORT_LEAVE ? "bg-blue-600 hover:bg-blue-700 text-white" : ""}`}
                                onClick={() => handleStatusChange(student, STATUS.SHORT_LEAVE)}
                              >
                                SL
                              </Button>
                              </>)}
                            </div>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      </>)}

      {/* Transient Status Alert */}
      {statusAlert && (
        <div className="fixed inset-0 pointer-events-none flex items-center justify-center z-50">
          <div className={`flex items-center gap-2 px-5 py-3 rounded-2xl shadow-lg text-white text-sm font-semibold transition-all duration-300 ${
            statusAlert.icon === STATUS.PRESENT ? "bg-green-600/90" :
            statusAlert.icon === STATUS.ABSENT ? "bg-red-600/90" :
            statusAlert.icon === STATUS.SHORT_LEAVE ? "bg-blue-600/90" :
            "bg-amber-600/90"
          }`}>
            {statusAlert.icon === STATUS.PRESENT && <CheckCircle2 className="w-5 h-5" />}
            {statusAlert.icon === STATUS.ABSENT && <XCircle className="w-5 h-5" />}
            {statusAlert.icon === STATUS.LEAVE && <Clock className="w-5 h-5" />}
            {statusAlert.icon === STATUS.SHORT_LEAVE && <Timer className="w-5 h-5" />}
            {statusAlert.message}
          </div>
        </div>
      )}

    </div>
  );
}
