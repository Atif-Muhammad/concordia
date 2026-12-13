import React, { useState, useMemo, useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import { useToast } from "@/hooks/use-toast";
import usePermissions from "@/hooks/usePermissions";
import {
  Calendar as CalendarIcon,
  Plus,
  XCircle,
} from "lucide-react";
import {
  getHolidays,
  createHoliday,
  deleteHoliday,
  getProgramNames,
  getAttendanceSkips,
  createAttendanceSkip,
  deleteAttendanceSkip,
} from "@/services/api";
import { entriesForMonth, holidayRangeLabel, inclusiveDays } from "./holidayCalendar";

const ymd = (d) => (d ? format(d, "yyyy-MM-dd") : "");
const emptyForm = () => ({
  title: "",
  date: undefined, // nothing picked: the first click picks one day, a second click makes a range
  type: "National",
  repeatYearly: false,
  description: "",
  scope: "all",
  classId: "",
  sectionId: "all",
});

export const HolidaysTab = () => {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { canCreate, canDelete } = usePermissions("HR & Payroll", "holidays");

  const [holidayFilter, setHolidayFilter] = useState({
    year: new Date().getFullYear(),
    month: new Date().getMonth() + 1,
  });
  const [holidayOpen, setHolidayOpen] = useState(false);
  const [dayDialog, setDayDialog] = useState(null); // { date, entries }
  const [lastRemoved, setLastRemoved] = useState(null);
  const [clearConfirm, setClearConfirm] = useState(null); // { message, kind, payload }
  const [holidayFormData, setHolidayFormData] = useState(emptyForm);

  const [calendarClassId, setCalendarClassId] = useState("all");
  const [calendarSectionId, setCalendarSectionId] = useState("all");

  const { data: holidays = [] } = useQuery({
    queryKey: ["holidays"],
    queryFn: getHolidays,
  });

  const { data: programs = [] } = useQuery({
    queryKey: ["programs"],
    queryFn: getProgramNames,
  });

  const allCalendarClasses = useMemo(() =>
    programs.flatMap((p) => (p.classes || []).map((c) => ({ ...c, programName: p.name }))),
    [programs]
  );
  const sectionsOf = (classId) => allCalendarClasses.find((c) => String(c.id) === String(classId))?.sections || [];
  const calendarSections = calendarClassId && calendarClassId !== "all" ? sectionsOf(calendarClassId) : [];

  const handleCalendarClassChange = (val) => {
    setCalendarClassId(val);
    setCalendarSectionId("all");
  };

  // A section view also shows the class-wide class holidays (the server returns both)
  const { data: classSkips = [] } = useQuery({
    queryKey: ["attendanceSkips", calendarClassId, calendarSectionId],
    queryFn: () => getAttendanceSkips(calendarClassId, calendarSectionId !== "all" ? calendarSectionId : undefined),
    enabled: !!calendarClassId && calendarClassId !== "all",
  });

  const monthEntries = useMemo(
    () => entriesForMonth(holidays, calendarClassId !== "all" ? classSkips : [], holidayFilter.year, holidayFilter.month),
    [holidays, classSkips, calendarClassId, holidayFilter]
  );
  const firstDay = new Date(holidayFilter.year, holidayFilter.month - 1, 1).getDay();
  const daysInMonth = new Date(holidayFilter.year, holidayFilter.month, 0).getDate();

  // The undo bar hides itself after 10 seconds
  useEffect(() => {
    if (!lastRemoved) return undefined;
    const t = setTimeout(() => setLastRemoved(null), 10000);
    return () => clearTimeout(t);
  }, [lastRemoved]);

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["holidays"] });
    queryClient.invalidateQueries({ queryKey: ["attendanceSkips"] });
    queryClient.invalidateQueries({ queryKey: ["studentAttendance"] });
  };
  const showWarning = (res) => {
    if (res?.warning) toast({ title: "Check absentee fines", description: res.warning, variant: "destructive" });
  };

  // kind: "global" → holiday for everyone; "skip" → class holiday. A 409 means attendance is already marked on
  // those days: ask, then send again with confirmClear.
  const saveMutation = useMutation({
    mutationFn: ({ kind, payload }) => (kind === "skip" ? createAttendanceSkip(payload) : createHoliday(payload)),
    onSuccess: (res, { restoring }) => {
      refresh();
      showWarning(res);
      toast({
        title: restoring ? "Holiday restored" : "Holiday added",
        description: res?.cleared ? `${res.cleared} marked attendance record(s) on those days were removed.` : undefined,
      });
      setHolidayOpen(false);
      setClearConfirm(null);
      setHolidayFormData(emptyForm());
    },
    onError: (err, vars) => {
      if (err.status === 409) {
        setClearConfirm({ message: err.message, kind: vars.kind, payload: vars.payload, restoring: vars.restoring });
        return;
      }
      toast({ title: err.message, variant: "destructive" });
    },
  });

  const removeMutation = useMutation({
    mutationFn: (entry) => (entry._type === "skip" ? deleteAttendanceSkip(entry.id) : deleteHoliday(entry.id)),
    onSuccess: (res, entry) => {
      refresh();
      showWarning(res);
      setLastRemoved(entry);
      setDayDialog(null);
    },
    onError: (err) => toast({ title: err.message, variant: "destructive" }),
  });

  const handleCreateHoliday = (e) => {
    e.preventDefault();
    const f = holidayFormData;
    if (!f.date?.from) {
      toast({ title: "Please select a date", variant: "destructive" });
      return;
    }
    const date = ymd(f.date.from);
    const endDate = ymd(f.date.to || f.date.from);
    if (f.scope === "class") {
      if (!f.classId) {
        toast({ title: "Select the class", variant: "destructive" });
        return;
      }
      saveMutation.mutate({
        kind: "skip",
        payload: { classId: f.classId, sectionId: f.sectionId !== "all" ? f.sectionId : null, date, endDate, reason: f.title },
      });
      return;
    }
    saveMutation.mutate({
      kind: "global",
      payload: { title: f.title, date, endDate, type: f.type, repeatYearly: f.repeatYearly, description: f.description },
    });
  };

  // Undo puts back exactly what was removed, through the same kind of record
  const handleUndo = () => {
    const r = lastRemoved;
    setLastRemoved(null);
    if (r._type === "skip") {
      saveMutation.mutate({
        kind: "skip",
        restoring: true,
        payload: { classId: r.classId?._id || r.classId, sectionId: r.sectionId?._id || r.sectionId || null, date: r.date, reason: r.reason },
      });
    } else {
      saveMutation.mutate({
        kind: "global",
        restoring: true,
        payload: { title: r.title, date: r.date, endDate: r.endDate || r.date, type: r.type, repeatYearly: !!r.repeatYearly, description: r.description || "" },
      });
    }
  };

  const fmt = (d) => format(d, "d MMM yyyy");
  const formSections = holidayFormData.classId ? sectionsOf(holidayFormData.classId) : [];

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="p-3 sm:p-6 pb-2 sm:pb-4">
          <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-2 sm:gap-3">
            <CardTitle className="text-base sm:text-lg">Holiday Calendar</CardTitle>
            <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap w-full sm:w-auto">
              <Select
                value={String(holidayFilter.month)}
                onValueChange={(v) => setHolidayFilter((f) => ({ ...f, month: Number(v) }))}
              >
                <SelectTrigger className="w-28 sm:w-36 h-8 sm:h-9 text-xs sm:text-sm"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                    <SelectItem key={m} value={String(m)}>{format(new Date(2000, m - 1), "MMM")}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Input
                type="number"
                className="w-20 sm:w-24 h-8 sm:h-9 text-xs sm:text-sm"
                value={holidayFilter.year}
                onChange={(e) => setHolidayFilter((f) => ({ ...f, year: Number(e.target.value) }))}
              />
              <Select value={calendarClassId} onValueChange={handleCalendarClassChange}>
                <SelectTrigger className="w-32 sm:w-44 h-8 sm:h-9 text-xs sm:text-sm"><SelectValue placeholder="All Classes" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Classes</SelectItem>
                  {allCalendarClasses.map((c) => (
                    <SelectItem key={c.id} value={String(c.id)}>{c.programName} - {c.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {calendarSections.length > 0 && (
                <Select value={calendarSectionId} onValueChange={setCalendarSectionId}>
                  <SelectTrigger className="w-28 sm:w-36 h-8 sm:h-9 text-xs sm:text-sm"><SelectValue placeholder="All Sections" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All Sections</SelectItem>
                    {calendarSections.map((s) => (
                      <SelectItem key={s.id} value={String(s.id)}>{s.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
              {canCreate && (
                <Button
                  size="sm"
                  className="h-8 sm:h-9 text-xs sm:text-sm px-2.5 sm:px-3"
                  onClick={() => {
                    setHolidayFormData({
                      ...emptyForm(),
                      scope: calendarClassId !== "all" ? "class" : "all",
                      classId: calendarClassId !== "all" ? calendarClassId : "",
                      sectionId: calendarSectionId,
                    });
                    setHolidayOpen(true);
                  }}
                >
                  <Plus className="mr-1 sm:mr-2 h-3.5 w-3.5 sm:h-4 sm:w-4" />
                  Add Holiday
                </Button>
              )}
            </div>
          </div>
        </CardHeader>
        <CardContent className="p-2 sm:p-6 pt-0">
          <div className="grid grid-cols-7 gap-1 mb-1">
            {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((d) => (
              <div key={d} className="text-center text-[11px] sm:text-xs font-semibold text-muted-foreground py-1">{d}</div>
            ))}
          </div>
          <div className="grid grid-cols-7 gap-1">
            {Array.from({ length: firstDay }).map((_, i) => (
              <div key={`empty-${i}`} />
            ))}
            {Array.from({ length: daysInMonth }, (_, i) => i + 1).map((day) => {
              const entries = monthEntries[day] || [];
              const isHoliday = entries.length > 0;
              const isSkip = isHoliday && entries.every((e) => e._type === "skip");
              const label = entries.map((e) => e.title).join(", ");
              return (
                <div
                  key={day}
                  onClick={() => isHoliday && setDayDialog({ day, entries })}
                  className={`relative rounded-md sm:rounded-lg border text-center py-1 sm:py-2 px-0.5 sm:px-1 text-xs sm:text-sm transition-colors select-none
                    ${isSkip
                      ? "bg-orange-100 border-orange-300 text-orange-700 cursor-pointer hover:bg-orange-200 font-semibold"
                      : isHoliday
                      ? "bg-red-100 border-red-300 text-red-700 cursor-pointer hover:bg-red-200 font-semibold"
                      : "border-muted text-foreground"
                    }`}
                  title={isHoliday ? label : undefined}
                >
                  <span>{day}</span>
                  {isHoliday && (
                    <span className={`block text-[8px] sm:text-[9px] leading-tight truncate mt-0.5 ${isSkip ? "text-orange-600" : "text-red-600"}`}>
                      {entries.length > 1 ? `${entries[0].title} +${entries.length - 1}` : entries[0].title}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
          <div className="flex items-center gap-4 mt-4 text-xs text-muted-foreground flex-wrap">
            <span className="flex items-center gap-1.5">
              <span className="inline-block w-3 h-3 rounded bg-red-200 border border-red-300" />
              Holiday (everyone)
            </span>
            {calendarClassId && calendarClassId !== "all" && (
              <span className="flex items-center gap-1.5">
                <span className="inline-block w-3 h-3 rounded bg-orange-200 border border-orange-300" />
                Class holiday
              </span>
            )}
            <span className="text-muted-foreground/60">Any day, Sunday included, is a working day unless a holiday is added. Click a highlighted day for details.</span>
          </div>
        </CardContent>
      </Card>

      <Dialog open={holidayOpen} onOpenChange={setHolidayOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add Holiday</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleCreateHoliday} className="space-y-4">
            <div>
              <Label>Applies to</Label>
              <Select
                value={holidayFormData.scope}
                onValueChange={(scope) => setHolidayFormData({ ...holidayFormData, scope })}
              >
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Everyone (all classes and staff)</SelectItem>
                  <SelectItem value="class">One class or section</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {holidayFormData.scope === "class" && (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label>Class *</Label>
                  <Select
                    value={holidayFormData.classId}
                    onValueChange={(classId) => setHolidayFormData({ ...holidayFormData, classId, sectionId: "all" })}
                  >
                    <SelectTrigger><SelectValue placeholder="Select class" /></SelectTrigger>
                    <SelectContent>
                      {allCalendarClasses.map((c) => (
                        <SelectItem key={c.id} value={String(c.id)}>{c.programName} - {c.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label>Section</Label>
                  <Select
                    value={holidayFormData.sectionId}
                    onValueChange={(sectionId) => setHolidayFormData({ ...holidayFormData, sectionId })}
                    disabled={formSections.length === 0}
                  >
                    <SelectTrigger><SelectValue placeholder="All Sections" /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All Sections</SelectItem>
                      {formSections.map((s) => (
                        <SelectItem key={s.id} value={String(s.id)}>{s.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            )}
            <div>
              <Label>Title *</Label>
              <Input
                required
                value={holidayFormData.title}
                onChange={(e) => setHolidayFormData({ ...holidayFormData, title: e.target.value })}
                placeholder="e.g., Independence Day"
              />
            </div>
            <div>
              <Label>Date *</Label>
              <Popover>
                <PopoverTrigger asChild>
                  <Button variant="outline" className="w-full justify-start text-left font-normal">
                    <CalendarIcon className="mr-2 h-4 w-4" />
                    {holidayFormData.date?.from ? (
                      holidayFormData.date.to ? (
                        <>
                          {format(holidayFormData.date.from, "PPP")} -{" "}
                          {format(holidayFormData.date.to, "PPP")}
                        </>
                      ) : (
                        format(holidayFormData.date.from, "PPP")
                      )
                    ) : (
                      <span>Pick a date range</span>
                    )}
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-auto p-0">
                  <Calendar
                    mode="range"
                    selected={holidayFormData.date}
                    onSelect={(date) => setHolidayFormData({ ...holidayFormData, date })}
                    initialFocus
                  />
                </PopoverContent>
              </Popover>
              {holidayFormData.date?.from && (
                <p className="text-xs text-muted-foreground mt-1">
                  {(() => {
                    const n = inclusiveDays(ymd(holidayFormData.date.from), ymd(holidayFormData.date.to || holidayFormData.date.from));
                    return `${n} ${n === 1 ? "day" : "days"}, first and last day included.`;
                  })()}
                </p>
              )}
            </div>
            {holidayFormData.scope === "all" && (
              <>
                <div>
                  <Label>Type</Label>
                  <Select
                    value={holidayFormData.type}
                    onValueChange={(value) => setHolidayFormData({ ...holidayFormData, type: value })}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="National">National</SelectItem>
                      <SelectItem value="Religious">Religious</SelectItem>
                      <SelectItem value="Public">Public</SelectItem>
                      <SelectItem value="Other">Other</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex items-center space-x-2">
                  <input
                    type="checkbox"
                    id="repeatYearly"
                    className="h-4 w-4 rounded border-gray-300"
                    checked={holidayFormData.repeatYearly}
                    onChange={(e) => setHolidayFormData({ ...holidayFormData, repeatYearly: e.target.checked })}
                  />
                  <Label htmlFor="repeatYearly">Repeat every year on the same date(s)</Label>
                </div>
                <div>
                  <Label>Description</Label>
                  <Textarea
                    value={holidayFormData.description}
                    onChange={(e) => setHolidayFormData({ ...holidayFormData, description: e.target.value })}
                  />
                </div>
              </>
            )}
            <Button type="submit" className="w-full" disabled={saveMutation.isPending}>
              {saveMutation.isPending ? "Saving..." : "Add Holiday"}
            </Button>
          </form>
        </DialogContent>
      </Dialog>

      {dayDialog && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50" onClick={() => setDayDialog(null)}>
          <div className="bg-popover border rounded-2xl shadow-xl p-6 max-w-md w-full mx-4 space-y-4" onClick={(e) => e.stopPropagation()}>
            <p className="text-sm font-semibold">
              {format(new Date(holidayFilter.year, holidayFilter.month - 1, dayDialog.day), "PPP")}
            </p>
            <div className="space-y-3">
              {dayDialog.entries.map((entry) => (
                <div key={`${entry._type}-${entry.id}`} className="flex items-start justify-between gap-3 border rounded-lg p-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium truncate">{entry.title}</p>
                    <p className="text-xs text-muted-foreground">
                      {entry._type === "skip" ? `Class holiday${entry.sectionId ? " (one section)" : ""}` : holidayRangeLabel(entry, fmt)}
                    </p>
                    {entry._type === "global" && entry.endDate && entry.endDate !== entry.date && (
                      <p className="text-xs text-muted-foreground mt-1">Removing it removes every day of the range.</p>
                    )}
                  </div>
                  {canDelete && (
                    <Button
                      size="sm"
                      variant="destructive"
                      className="shrink-0"
                      onClick={() => removeMutation.mutate(entry)}
                      disabled={removeMutation.isPending}
                    >
                      Remove
                    </Button>
                  )}
                </div>
              ))}
            </div>
            <div className="flex justify-end">
              <Button variant="outline" onClick={() => setDayDialog(null)}>Close</Button>
            </div>
          </div>
        </div>
      )}

      {clearConfirm && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-popover border rounded-2xl shadow-xl p-6 max-w-md w-full mx-4 space-y-4">
            <p className="text-sm font-semibold">Attendance is already marked</p>
            <p className="text-sm text-muted-foreground">{clearConfirm.message}</p>
            <p className="text-sm text-muted-foreground">Absentee fines are updated after the records are removed.</p>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setClearConfirm(null)}>Cancel</Button>
              <Button
                variant="destructive"
                disabled={saveMutation.isPending}
                onClick={() => saveMutation.mutate({
                  kind: clearConfirm.kind,
                  restoring: clearConfirm.restoring,
                  payload: { ...clearConfirm.payload, confirmClear: true },
                })}
              >
                Remove records and add holiday
              </Button>
            </div>
          </div>
        </div>
      )}

      {lastRemoved && (
        <div className="fixed bottom-6 left-0 right-0 flex justify-center pointer-events-none z-50 px-4">
          <div className="pointer-events-auto flex items-center gap-3 bg-popover border shadow-lg rounded-2xl px-4 py-3 text-sm max-w-full">
            <span className="text-foreground font-medium truncate">"{lastRemoved.title}" removed</span>
            <Button size="sm" variant="secondary" className="h-7 px-3 text-xs shrink-0" onClick={handleUndo} disabled={saveMutation.isPending}>
              Undo
            </Button>
            <button onClick={() => setLastRemoved(null)} className="text-muted-foreground hover:text-foreground shrink-0">
              <XCircle className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
