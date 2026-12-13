import React, { useState, useMemo } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Calendar } from "@/components/ui/calendar";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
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
  DialogTrigger,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { SearchableSelect } from "@/components/ui/SearchableSelect";
import { CheckboxMultiSelect } from "@/components/ui/CheckboxMultiSelect";
import { DatePicker } from "@/components/ui/date-picker";
import { formatLocalDate } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Badge } from "@/components/ui/badge";
import {
  MessageSquare,
  User,
  Edit,
  Trash2,
  Eye,
  Search,
  Plus,
  SlidersHorizontal,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import usePermissions from "@/hooks/usePermissions";
import {
  getComplaints,
  createComplaint as createComplaintApi,
  updateComplaint as updateComplaintApi,
  delComplaint as delComplaintApi,
  getEmployeesByDept,
  getAcademicSessions,
  searchStudents,
  addComplaintRemark as addComplaintRemarkApi,
} from "../../../config/apis";

const idOf = (v) => (v && typeof v === "object" ? v.id || v._id : v) || "";
const studentName = (s) => [s?.fName, s?.lName].filter(Boolean).join(" ");
const emptyComplaintForm = (sessionId = "") => ({
  type: "Student",
  complainantName: "",
  contact: "",
  details: "",
  subject: "",
  status: "Pending",
  assignedToIds: [],
  studentId: "",
  staffId: "",
  sessionId,
  priority: "Medium",
  escalated: "false",
  slaDueDate: "",
  category: "General",
});

export const PRIORITIES = ["Low", "Medium", "High", "Critical"];
// Same values as the backend's COMPLAINT_CATEGORIES (models/FrontOffice.js)
export const COMPLAINT_CATEGORIES = [
  { value: "General", label: "General Issue" },
  { value: "Academic", label: "Academic / Curriculum" },
  { value: "Maintenance", label: "Maintenance & Facilities" },
  { value: "Discipline", label: "Student Discipline" },
  { value: "Administrative", label: "Administrative / HR" },
  { value: "Technical", label: "IT / Computer Lab / Equipment" },
  { value: "Other", label: "Other" },
];
const categoryLabel = (v) => COMPLAINT_CATEGORIES.find((c) => c.value === v)?.label || v || "General Issue";

export const EMPTY_COMPLAINT_FILTERS = { sessionIds: [], assignedTo: "", priority: [], escalated: "", targetBy: "" };
export const countComplaintFilters = (f) =>
  [f.sessionIds.length, f.assignedTo, f.priority.length, f.escalated, f.targetBy].filter(Boolean).length;

/** "Filters" button that shows / hides the filter panel, with the number of filters in use */
export function FiltersToggle({ open, onToggle, count }) {
  return (
    <Button
      type="button"
      variant={open ? "secondary" : "outline"}
      size="sm"
      className="h-8 sm:h-9 text-xs gap-1.5"
      onClick={onToggle}
      aria-expanded={open}
    >
      <SlidersHorizontal className="w-3.5 h-3.5" />
      Filters
      {count > 0 && (
        <span className="ml-0.5 rounded-full bg-primary text-primary-foreground px-1.5 text-[10px] leading-4">{count}</span>
      )}
    </Button>
  );
}

/** Filter bar shared by Front Office → Complaints and My Assigned Complaints (values go to getComplaints / getMyComplaints). */
export function ComplaintFilters({ value, onChange, sessionOptions, staffOptions }) {
  const set = (key) => (v) => onChange({ ...value, [key]: v });
  const active = value.sessionIds.length || value.assignedTo || value.priority.length || value.escalated || value.targetBy;
  return (
    <>
      <CheckboxMultiSelect
        title="Sessions"
        placeholder="All sessions"
        options={sessionOptions}
        selected={value.sessionIds}
        onChange={set("sessionIds")}
        className="w-[150px] h-8 sm:h-9"
      />
      <SearchableSelect
        options={staffOptions}
        value={value.assignedTo}
        onChange={set("assignedTo")}
        placeholder="Assigned staff"
        allLabel="All assigned staff"
        searchPlaceholder="Search staff..."
        className="w-[160px] h-8 sm:h-9"
      />
      <CheckboxMultiSelect
        title="Priorities"
        placeholder="All priorities"
        options={PRIORITIES.map((p) => ({ value: p, label: p }))}
        selected={value.priority}
        onChange={set("priority")}
        className="w-[140px] h-8 sm:h-9"
      />
      <Select value={value.escalated || "all"} onValueChange={(v) => set("escalated")(v === "all" ? "" : v)}>
        <SelectTrigger className="w-[145px] h-8 sm:h-9 text-xs">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">All escalation levels</SelectItem>
          <SelectItem value="true">Escalated</SelectItem>
          <SelectItem value="false">Normal handling</SelectItem>
        </SelectContent>
      </Select>
      <DatePicker
        value={value.targetBy}
        onChange={(v) => set("targetBy")(v || "")}
        placeholder="Target date by"
        className="w-[150px] h-8 sm:h-9"
      />
      {active ? (
        <Button
          variant="ghost"
          size="sm"
          className="h-8 sm:h-9 px-2 text-xs text-muted-foreground hover:text-foreground"
          onClick={() => onChange(EMPTY_COMPLAINT_FILTERS)}
        >
          Reset
        </Button>
      ) : null}
    </>
  );
}
const priorityColor = (p) =>
  ({
    Low: "bg-slate-50 text-slate-700 border-slate-200",
    High: "bg-orange-50 text-orange-700 border-orange-200",
    Critical: "bg-red-50 text-red-700 border-red-200",
  })[p] || "bg-sky-50 text-sky-700 border-sky-200";

export const getStatusColor = (status) => {
  switch (status?.toLowerCase()) {
    case "pending":
      return "bg-yellow-50 text-yellow-700 border-yellow-200";
    case "in_progress":
    case "in progress":
      return "bg-blue-50 text-blue-700 border-blue-200";
    case "resolved":
      return "bg-green-50 text-green-700 border-green-200";
    case "rejected":
      return "bg-red-50 text-red-700 border-red-200";
    default:
      return "bg-gray-50 text-gray-700 border-gray-200";
  }
};

export default function ComplaintTab() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { canCreate, canUpdate, canDelete } = usePermissions("Front Office", "complaint");

  const [complaintDialog, setComplaintDialog] = useState(false);
  const [editingComplaint, setEditingComplaint] = useState(null);
  const [dateFilter, setDateFilter] = useState();
  const [complaintNameSearch, setComplaintNameSearch] = useState("");
  const [listFilters, setListFilters] = useState(EMPTY_COMPLAINT_FILTERS);
  const [showFilters, setShowFilters] = useState(false);

  const [deleteDialog, setDeleteDialog] = useState({ open: false, id: "", name: "" });
  const [viewDetailsDialog, setViewDetailsDialog] = useState({
    open: false,
    data: null,
  });

  const [complaintForm, setComplaintForm] = useState(emptyComplaintForm);

  const { data: employees = [] } = useQuery({
    queryKey: ["employees", ""],
    queryFn: () => getEmployeesByDept("", ""),
  });
  const { data: sessions = [] } = useQuery({
    queryKey: ["academicSessions"],
    queryFn: getAcademicSessions,
  });
  // same key/query as the report engine's searchable student list, so the cache is shared
  const { data: students = [], isLoading: studentsLoading } = useQuery({
    queryKey: ["ref-students-all"],
    queryFn: () => searchStudents("", { status: "all", limit: 5000 }).then((r) => (Array.isArray(r) ? r : r?.students || [])),
    enabled: complaintDialog,
    staleTime: 5 * 60_000,
  });
  const activeSessionId = idOf(sessions.find((s) => s.isActive));

  const sessionOptions = useMemo(() => sessions.map((s) => ({ value: idOf(s), label: s.name })), [sessions]);
  const staffOptions = useMemo(
    () => employees.map((e) => ({ value: idOf(e), label: e.name, amount: e.empDepartment, keywords: e.staffId })),
    [employees]
  );
  const studentOptions = useMemo(
    () => students.map((st) => ({
      value: idOf(st),
      label: `${studentName(st)} (${st.rollNumber})`,
      keywords: `${st.fatherOrguardian || ""} ${st.parentOrGuardianPhone || ""}`,
    })),
    [students]
  );

  const { data: complaints = [] } = useQuery({
    queryKey: ["complaints", dateFilter?.toDateString(), listFilters],
    queryFn: () => getComplaints(dateFilter, listFilters),
  });

  const createComplaintMutation = useMutation({
    mutationFn: createComplaintApi,
    onSuccess: () => {
      toast({ title: "Complaint registered successfully" });
      queryClient.invalidateQueries({ queryKey: ["complaints"] });
      closeComplaintDialog();
    },
    onError: (err) => {
      toast({
        title: err.message || "Complaint registration failed",
        variant: "destructive",
      });
    },
  });

  const updateComplaintMutation = useMutation({
    mutationFn: ({ id, payload }) => updateComplaintApi(id, payload),
    onSuccess: () => {
      toast({ title: "Complaint updated successfully" });
      queryClient.invalidateQueries({ queryKey: ["complaints"] });
      closeComplaintDialog();
    },
    onError: (err) => {
      toast({
        title: err.message || "Complaint registration failed",
        variant: "destructive",
      });
    },
  });

  const deleteComplaintMutation = useMutation({
    mutationFn: delComplaintApi,
    onSuccess: () => {
      toast({ title: "Complaint deleted" });
      queryClient.invalidateQueries({ queryKey: ["complaints"] });
      setDeleteDialog({ open: false, id: "", name: "" });
    },
    onError: (err) => {
      toast({
        title: err.message || "Failed to delete complaint",
        variant: "destructive",
      });
    },
  });

  const [newRemarkText, setNewRemarkText] = useState("");

  const addRemarkMutation = useMutation({
    mutationFn: ({ id, remark }) => addComplaintRemarkApi(id, { remark }),
    onSuccess: (updatedComplaint) => {
      toast({ title: "Remark added successfully" });
      setNewRemarkText("");
      queryClient.invalidateQueries({ queryKey: ["complaints"] });
      queryClient.invalidateQueries({ queryKey: ["teacherAssignedComplaints"] });
      queryClient.invalidateQueries({ queryKey: ["teacherComplaints"] });
      if (updatedComplaint) {
        setViewDetailsDialog((prev) => ({
          ...prev,
          data: updatedComplaint,
        }));
      }
    },
    onError: (err) => {
      toast({
        title: err.message || "Failed to add remark",
        variant: "destructive",
      });
    },
  });

  const handleAddRemark = (e) => {
    e.preventDefault();
    if (!newRemarkText.trim() || !viewDetailsDialog.data) return;
    addRemarkMutation.mutate({
      id: viewDetailsDialog.data.id || viewDetailsDialog.data._id,
      remark: newRemarkText.trim(),
    });
  };

  const closeComplaintDialog = () => {
    setComplaintForm(emptyComplaintForm());
    setEditingComplaint(null);
    setComplaintDialog(false);
  };

  // Picking the linked student/staff fills name + contact (still editable)
  const pickStudent = (id) => {
    const st = students.find((x) => idOf(x) === id);
    setComplaintForm((f) => ({
      ...f,
      studentId: id,
      complainantName: st ? (f.type === "Parent" ? st.fatherOrguardian : studentName(st)) || f.complainantName : f.complainantName,
      contact: st?.parentOrGuardianPhone || f.contact,
    }));
  };
  const pickStaff = (id) => {
    const emp = employees.find((x) => idOf(x) === id);
    setComplaintForm((f) => ({
      ...f,
      staffId: id,
      complainantName: emp?.name || f.complainantName,
      contact: emp?.phone || f.contact,
    }));
  };

  const handleComplaintSubmit = () => {
    if (!complaintForm.complainantName || !complaintForm.details) {
      toast({ title: "Please fill required fields", variant: "destructive" });
      return;
    }
    if (complaintForm.type === "Staff" ? !complaintForm.staffId : !complaintForm.studentId) {
      toast({ title: `Select the ${complaintForm.type === "Staff" ? "staff member" : "student"}`, variant: "destructive" });
      return;
    }

    if (editingComplaint) {
      updateComplaintMutation.mutate({
        id: editingComplaint.id || editingComplaint._id,
        payload: complaintForm,
      });
    } else {
      createComplaintMutation.mutate({
        ...complaintForm,
        status: "Pending",
      });
    }
  };

  const handleEditComplaint = (complaint) => {
    const rawAssignees = complaint.assignedToIds || complaint.assignedTo || [];
    const ids = Array.isArray(rawAssignees)
      ? rawAssignees.map((a) => (typeof a === "object" ? a.id || a._id : a)).filter(Boolean)
      : [];

    setComplaintForm({
      type: complaint.type || "Student",
      complainantName: complaint.complainantName || "",
      contact: complaint.contact || "",
      details: complaint.details || complaint.description || "",
      subject: complaint.subject || "",
      status: complaint.status || "Pending",
      assignedToIds: ids,
      studentId: idOf(complaint.studentId),
      staffId: idOf(complaint.staffId),
      sessionId: idOf(complaint.sessionId),
      priority: complaint.priority || "Medium",
      escalated: complaint.escalated ? "true" : "false",
      slaDueDate: complaint.slaDueDate ? formatLocalDate(new Date(complaint.slaDueDate)) : "",
      category: complaint.category || "General",
    });
    setEditingComplaint(complaint);
    setComplaintDialog(true);
  };

  const filteredComplaints = useMemo(
    () =>
      (complaints || []).filter((complaint) =>
        !complaintNameSearch.trim() ||
        `${complaint.complainantName || ""} ${complaint.caseId || ""}`
          .toLowerCase()
          .includes(complaintNameSearch.trim().toLowerCase())
      ),
    [complaints, complaintNameSearch]
  );

  return (
    <Card>
      <CardHeader className="p-3 sm:p-6 pb-2 sm:pb-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 sm:gap-4">
        <CardTitle className="text-base sm:text-lg flex items-center gap-2 whitespace-nowrap">
          <MessageSquare className="w-4 h-4 sm:w-5 sm:h-5 text-primary" />
          All Complaints
        </CardTitle>
        <Dialog open={complaintDialog} onOpenChange={setComplaintDialog}>
          <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto justify-between sm:justify-end">
            <div className="relative flex-1 sm:flex-initial">
              <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={complaintNameSearch}
                onChange={(e) => setComplaintNameSearch(e.target.value)}
                placeholder="Search name or case ID"
                className="w-full sm:w-[180px] lg:w-[220px] pl-8 h-8 sm:h-9 text-xs sm:text-sm"
              />
            </div>
            <FiltersToggle
              open={showFilters}
              onToggle={() => setShowFilters((v) => !v)}
              count={countComplaintFilters(listFilters) + (dateFilter ? 1 : 0)}
            />

            {canCreate && (
              <DialogTrigger asChild>
                <Button
                  size="sm"
                  className="h-8 sm:h-9 text-xs sm:text-sm"
                  onClick={() => {
                    setEditingComplaint(null);
                    setComplaintForm(emptyComplaintForm(activeSessionId));
                  }}
                >
                  <Plus className="w-3.5 h-3.5 sm:w-4 sm:h-4 mr-1 sm:mr-2" />
                  Register
                </Button>
              </DialogTrigger>
            )}
          </div>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{editingComplaint ? "Edit" : "Register"} Complaint</DialogTitle>
            </DialogHeader>
            <div className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <Label>Complainant Type *</Label>
                  <Select
                    value={complaintForm.type}
                    onValueChange={(v) =>
                      setComplaintForm({ ...complaintForm, type: v, studentId: "", staffId: "" })
                    }
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="Student">Student</SelectItem>
                      <SelectItem value="Parent">Parent</SelectItem>
                      <SelectItem value="Staff">Staff</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div>
                  <Label>{complaintForm.type === "Staff" ? "Staff Member *" : "Student *"}</Label>
                  {complaintForm.type === "Staff" ? (
                    <SearchableSelect
                      options={staffOptions}
                      value={complaintForm.staffId}
                      onChange={pickStaff}
                      allowAll={false}
                      placeholder="Search staff"
                      searchPlaceholder="Name, department or staff ID..."
                      className="mt-1 h-10"
                    />
                  ) : (
                    <SearchableSelect
                      options={studentOptions}
                      value={complaintForm.studentId}
                      onChange={pickStudent}
                      allowAll={false}
                      isLoading={studentsLoading}
                      placeholder="Search student"
                      searchPlaceholder="Name, roll no, father name or phone..."
                      className="mt-1 h-10"
                    />
                  )}
                </div>

                <div>
                  <Label>Academic Session</Label>
                  <Select
                    value={complaintForm.sessionId || undefined}
                    onValueChange={(v) => setComplaintForm({ ...complaintForm, sessionId: v })}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Select session" />
                    </SelectTrigger>
                    <SelectContent>
                      {sessionOptions.map((o) => (
                        <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div>
                  <Label>{complaintForm.type === "Parent" ? "Parent Name *" : "Name *"}</Label>
                  <Input
                    value={complaintForm.complainantName}
                    onChange={(e) =>
                      setComplaintForm({
                        ...complaintForm,
                        complainantName: e.target.value,
                      })
                    }
                  />
                </div>

                <div>
                  <Label>Contact *</Label>
                  <Input
                    value={complaintForm.contact}
                    onChange={(e) =>
                      setComplaintForm({
                        ...complaintForm,
                        contact: e.target.value,
                      })
                    }
                    placeholder="0300-1234567"
                  />
                </div>

                <div>
                  <Label>Category</Label>
                  <Select
                    value={complaintForm.category}
                    onValueChange={(v) => setComplaintForm({ ...complaintForm, category: v })}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {COMPLAINT_CATEGORIES.map((c) => (
                        <SelectItem key={c.value} value={c.value}>{c.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div>
                  <Label>Subject *</Label>
                  <Input
                    value={complaintForm.subject}
                    onChange={(e) =>
                      setComplaintForm({ ...complaintForm, subject: e.target.value })
                    }
                  />
                </div>

                <div>
                  <Label>Assign to Staff</Label>
                  <CheckboxMultiSelect
                    title="Staff"
                    placeholder="Select staff"
                    options={staffOptions}
                    selected={complaintForm.assignedToIds || []}
                    onChange={(ids) => setComplaintForm({ ...complaintForm, assignedToIds: ids })}
                    className="mt-1 h-10"
                  />
                </div>

                <div>
                  <Label>Priority</Label>
                  <Select
                    value={complaintForm.priority}
                    onValueChange={(v) => setComplaintForm({ ...complaintForm, priority: v })}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {PRIORITIES.map((p) => (
                        <SelectItem key={p} value={p}>{p}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div>
                  <Label>Escalate Case</Label>
                  <Select
                    value={complaintForm.escalated}
                    onValueChange={(v) => setComplaintForm({ ...complaintForm, escalated: v })}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="false">Normal Handling</SelectItem>
                      <SelectItem value="true">Escalate Case</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div>
                  <Label>Target Date</Label>
                  <DatePicker
                    value={complaintForm.slaDueDate}
                    onChange={(v) => setComplaintForm({ ...complaintForm, slaDueDate: v || "" })}
                    placeholder="Resolve by"
                    className="mt-1 w-full h-10"
                  />
                </div>
              </div>

              <div>
                <Label>Detail *</Label>
                <Textarea
                  value={complaintForm.details}
                  onChange={(e) =>
                    setComplaintForm({ ...complaintForm, details: e.target.value })
                  }
                />
              </div>
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={closeComplaintDialog}>
                Cancel
              </Button>
              <Button onClick={handleComplaintSubmit}>
                {editingComplaint ? "Update" : "Submit"} Complaint
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </CardHeader>
      {showFilters && (
        <div className="mx-3 sm:mx-6 mb-3 p-3 rounded-md border bg-muted/30 flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5">
              <Popover>
                <PopoverTrigger asChild>
                  <Button variant="outline" className="text-xs h-8 sm:h-9 px-2.5">
                    {dateFilter ? dateFilter.toDateString() : "Date"}
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-auto p-0" align="end">
                  <Calendar
                    mode="single"
                    selected={dateFilter}
                    onSelect={setDateFilter}
                    initialFocus
                  />
                </PopoverContent>
              </Popover>
              {dateFilter && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-8 sm:h-9 px-2 text-xs text-muted-foreground hover:text-foreground"
                  onClick={() => setDateFilter(undefined)}
                  title="Clear date filter (Show all)"
                >
                  All
                </Button>
              )}
            </div>
          <ComplaintFilters
            value={listFilters}
            onChange={setListFilters}
            sessionOptions={sessionOptions}
            staffOptions={staffOptions}
          />
        </div>
      )}
      <CardContent className="p-2 sm:p-6 pt-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="hidden sm:table-cell py-2 px-3 text-sm">Case ID</TableHead>
              <TableHead className="hidden sm:table-cell py-2 px-3 text-sm">Date</TableHead>
              <TableHead className="hidden md:table-cell py-2 px-3 text-sm">Type</TableHead>
              <TableHead className="py-2 px-2 sm:px-3 text-xs sm:text-sm">Complainant / Subject</TableHead>
              <TableHead className="hidden lg:table-cell py-2 px-3 text-sm">Subject</TableHead>
              <TableHead className="hidden xl:table-cell py-2 px-3 text-sm">Assigned To</TableHead>
              <TableHead className="hidden md:table-cell py-2 px-3 text-sm">Priority</TableHead>
              <TableHead className="py-2 px-2 sm:px-3 text-xs sm:text-sm">Status</TableHead>
              <TableHead className="hidden sm:table-cell py-2 px-3 text-sm text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filteredComplaints?.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={9}
                  className="py-6 px-3 text-xs sm:text-sm text-center text-muted-foreground"
                >
                  No complaints recorded yet.
                </TableCell>
              </TableRow>
            ) : (
              filteredComplaints?.map((complaint) => (
                <TableRow
                  key={complaint.id || complaint._id}
                  className="cursor-pointer hover:bg-muted/40 transition-colors"
                  onClick={() =>
                    setViewDetailsDialog({
                      open: true,
                      data: complaint,
                    })
                  }
                >
                  <TableCell className="hidden sm:table-cell py-2 px-3 text-sm font-mono text-xs whitespace-nowrap">
                    {complaint.caseId || "—"}
                  </TableCell>
                  <TableCell className="hidden sm:table-cell py-2 px-3 text-sm">
                    {complaint.createdAt?.split("T")[0]}
                  </TableCell>
                  <TableCell className="hidden md:table-cell py-2 px-3 text-sm">{complaint.type}</TableCell>
                  <TableCell className="py-2 px-2 sm:px-3 text-xs sm:text-sm font-medium">
                    <div className="font-semibold text-foreground">{complaint.complainantName}</div>
                    {complaint.type === "Parent" && complaint.studentId?.fName && (
                      <div className="text-[11px] text-muted-foreground">
                        re: {studentName(complaint.studentId)} ({complaint.studentId.rollNumber})
                      </div>
                    )}
                    <div className="text-[11px] text-muted-foreground sm:hidden mt-0.5 line-clamp-1">
                      {complaint.caseId || "—"} · {complaint.type} · {complaint.subject || "No subject"}
                    </div>
                    <div className="text-[10px] text-muted-foreground sm:hidden mt-0.5">
                      {complaint.createdAt?.split("T")[0]}
                    </div>
                  </TableCell>
                  <TableCell className="hidden lg:table-cell py-2 px-3 text-sm font-medium italic">
                    {complaint.subject || "—"}
                  </TableCell>
                  <TableCell className="hidden xl:table-cell py-2 px-3 text-sm">
                    <div className="flex flex-wrap gap-1 max-w-[200px]">
                      {(complaint.assignedTo || complaint.assignedToIds)?.length > 0 ? (
                        (complaint.assignedTo || complaint.assignedToIds).map((emp, idx) => {
                          const empName = typeof emp === "object" ? emp.name : (employees.find((e) => e.id === emp)?.name || emp);
                          const empKey = typeof emp === "object" ? (emp.id || emp._id || idx) : emp;
                          return (
                            <Badge
                              key={empKey}
                              variant="secondary"
                              className="text-[10px] h-5"
                            >
                              {empName}
                            </Badge>
                          );
                        })
                      ) : (
                        <span className="text-muted-foreground italic text-xs">
                          Unassigned
                        </span>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="hidden md:table-cell py-2 px-3 text-sm">
                    <span className={`inline-block px-2 py-0.5 rounded-full text-[11px] font-semibold border ${priorityColor(complaint.priority)}`}>
                      {complaint.priority || "Medium"}
                    </span>
                    {complaint.escalated && (
                      <span className="ml-1 inline-block px-1.5 py-0.5 rounded-full text-[10px] font-semibold border bg-red-50 text-red-700 border-red-200">
                        Escalated
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="py-2 px-2 sm:px-3 text-xs sm:text-sm">
                    {canUpdate ? (
                      <div onClick={(e) => e.stopPropagation()}>
                        <Select
                          value={complaint.status}
                          onValueChange={(v) =>
                            updateComplaintMutation.mutate({
                              id: complaint.id || complaint._id,
                              payload: { status: v },
                            })
                          }
                        >
                          <SelectTrigger
                            className={`w-[100px] sm:w-[130px] h-7 sm:h-8 text-[11px] sm:text-xs ${getStatusColor(complaint.status)}`}
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="Pending">Pending</SelectItem>
                            <SelectItem value="In_Progress">In Progress</SelectItem>
                            <SelectItem value="Resolved">Resolved</SelectItem>
                            <SelectItem value="Rejected">Rejected</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    ) : (
                      <span
                        className={`inline-block px-2 py-0.5 rounded-full text-[11px] font-semibold border ${getStatusColor(
                          complaint.status
                        )}`}
                      >
                        {complaint.status || "Pending"}
                      </span>
                    )}
                  </TableCell>

                  <TableCell className="hidden sm:table-cell py-2 px-3 text-sm text-right">
                    <div className="flex items-center justify-end gap-1.5" onClick={(e) => e.stopPropagation()}>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              setViewDetailsDialog({
                                open: true,
                                data: complaint,
                              })
                            }
                          >
                            <Eye className="w-4 h-4" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>View Details</TooltipContent>
                      </Tooltip>
                      {canUpdate && (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => handleEditComplaint(complaint)}
                            >
                              <Edit className="w-4 h-4" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>Edit Complaint</TooltipContent>
                        </Tooltip>
                      )}
                      {canDelete && (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() =>
                                setDeleteDialog({
                                  open: true,
                                  id: complaint.id || complaint._id,
                                  name: complaint.subject
                                    ? `"${complaint.subject}" (${complaint.complainantName})`
                                    : complaint.complainantName,
                                })
                              }
                            >
                              <Trash2 className="w-4 h-4 text-destructive" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>Delete Complaint</TooltipContent>
                        </Tooltip>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </CardContent>

      {/* Delete Confirmation Alert */}
      <AlertDialog
        open={deleteDialog.open}
        onOpenChange={(open) => setDeleteDialog((prev) => ({ ...prev, open }))}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Complaint?</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete the complaint{" "}
              <strong className="text-foreground">{deleteDialog.name || "this record"}</strong>? This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteComplaintMutation.isPending}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={deleteComplaintMutation.isPending}
              onClick={() => deleteComplaintMutation.mutate(deleteDialog.id)}
            >
              {deleteComplaintMutation.isPending ? "Deleting..." : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* View Details Dialog */}
      <Dialog
        open={viewDetailsDialog.open}
        onOpenChange={(open) => setViewDetailsDialog((prev) => ({ ...prev, open }))}
      >
        <DialogContent className="max-h-[90vh] md:max-w-[680px] overflow-y-auto overflow-x-hidden">
          <DialogHeader>
            <DialogTitle className="text-xl font-semibold border-b pb-4">
              Complaint Details
              {viewDetailsDialog.data?.caseId && (
                <span className="ml-2 font-mono text-sm text-muted-foreground">{viewDetailsDialog.data.caseId}</span>
              )}
            </DialogTitle>
          </DialogHeader>
          {viewDetailsDialog.data && (
            <div className="space-y-6 mt-4 min-w-0">
              <div className="grid grid-cols-2 gap-4 [&>div]:min-w-0 [overflow-wrap:anywhere]">
                <div className="space-y-1">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Type
                  </h4>
                  <div className="text-sm font-medium">
                    {viewDetailsDialog.data.type}
                  </div>
                </div>
                <div className="space-y-1">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Complainant Name
                  </h4>
                  <div className="text-sm font-medium">
                    {viewDetailsDialog.data.complainantName}
                  </div>
                </div>
                <div className="space-y-1">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Subject
                  </h4>
                  <div className="text-sm font-medium">
                    {viewDetailsDialog.data.subject}
                  </div>
                </div>
                <div className="space-y-1">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Status
                  </h4>
                  <div className="text-sm font-medium">
                    <span
                      className={`px-2 py-0.5 rounded text-sm font-medium border ${getStatusColor(
                        viewDetailsDialog.data.status
                      )}`}
                    >
                      {viewDetailsDialog.data.status}
                    </span>
                  </div>
                </div>
                <div className="space-y-1">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {viewDetailsDialog.data.type === "Staff" ? "Linked Staff" : "Linked Student"}
                  </h4>
                  <div className="text-sm font-medium">
                    {viewDetailsDialog.data.type === "Staff"
                      ? viewDetailsDialog.data.staffId?.name
                        ? `${viewDetailsDialog.data.staffId.name} (${viewDetailsDialog.data.staffId.staffId})`
                        : "Not linked"
                      : viewDetailsDialog.data.studentId?.fName
                        ? `${studentName(viewDetailsDialog.data.studentId)} (${viewDetailsDialog.data.studentId.rollNumber})`
                        : "Not linked"}
                  </div>
                </div>
                <div className="space-y-1">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Category
                  </h4>
                  <div className="text-sm font-medium">{categoryLabel(viewDetailsDialog.data.category)}</div>
                </div>
                <div className="space-y-1">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Case ID
                  </h4>
                  <div className="text-sm font-medium font-mono">
                    {viewDetailsDialog.data.caseId || "—"}
                  </div>
                </div>
                <div className="space-y-1">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Priority
                  </h4>
                  <div className="text-sm font-medium">
                    <span className={`px-2 py-0.5 rounded text-sm font-medium border ${priorityColor(viewDetailsDialog.data.priority)}`}>
                      {viewDetailsDialog.data.priority || "Medium"}
                    </span>
                  </div>
                </div>
                <div className="space-y-1">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Escalation
                  </h4>
                  <div className="text-sm font-medium">
                    {viewDetailsDialog.data.escalated
                      ? `Escalated${viewDetailsDialog.data.escalatedAt ? ` on ${new Date(viewDetailsDialog.data.escalatedAt).toLocaleDateString()}` : ""}`
                      : "Normal handling"}
                  </div>
                </div>
                <div className="space-y-1">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Target Date
                  </h4>
                  <div className="text-sm font-medium">
                    {viewDetailsDialog.data.slaDueDate
                      ? new Date(viewDetailsDialog.data.slaDueDate).toLocaleDateString()
                      : "Not set"}
                  </div>
                </div>
                <div className="space-y-1">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Session
                  </h4>
                  <div className="text-sm font-medium">
                    {viewDetailsDialog.data.sessionId?.name || "Not set"}
                  </div>
                </div>
                <div className="space-y-1">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Contact
                  </h4>
                  <div className="text-sm font-medium">
                    {viewDetailsDialog.data.contact || "—"}
                  </div>
                </div>
                <div className="space-y-1">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Date
                  </h4>
                  <div className="text-sm font-medium">
                    {viewDetailsDialog.data.createdAt
                      ? new Date(viewDetailsDialog.data.createdAt).toLocaleDateString()
                      : "—"}
                  </div>
                </div>
              </div>

              {(viewDetailsDialog.data.description || viewDetailsDialog.data.details) && (
                <div className="space-y-2 pt-4 border-t">
                  <h4 className="text-sm font-semibold">Details / Description</h4>
                  <div className="bg-muted/30 p-4 rounded-md text-sm leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                    {viewDetailsDialog.data.description ||
                      viewDetailsDialog.data.details}
                  </div>
                </div>
              )}

              {viewDetailsDialog.data.assignedTo?.length > 0 && (
                <div className="space-y-3 pt-4 border-t">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Assigned Staff
                  </h4>
                  <div className="flex flex-wrap gap-4">
                    {viewDetailsDialog.data.assignedTo.map((emp) => (
                      <div
                        key={emp.id}
                        className="flex items-center gap-2 bg-muted/50 p-2 rounded-lg"
                      >
                        <div className="h-8 w-8 rounded-full bg-primary/10 flex items-center justify-center text-primary font-bold text-xs">
                          {emp.name?.charAt(0)}
                        </div>
                        <div>
                          <p className="text-sm font-medium">{emp.name}</p>
                          <p className="text-xs text-muted-foreground">
                            {emp.empDepartment}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {viewDetailsDialog.data.remarks?.length > 0 && (
                <div className="space-y-3 pt-4 border-t">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Remarks History ({viewDetailsDialog.data.remarks.length})
                  </h4>
                  <div className="space-y-3">
                    {viewDetailsDialog.data.remarks.map((remark, idx) => {
                      const author =
                        remark.authorName ||
                        (typeof remark.author === "string" ? remark.author : remark.author?.name) ||
                        remark.userName ||
                        remark.name ||
                        "Staff";
                      const remarkDate = remark.createdAt || remark.date;
                      let formattedDate = "—";
                      if (remarkDate) {
                        try {
                          formattedDate = new Date(remarkDate).toLocaleString();
                        } catch {
                          formattedDate = String(remarkDate);
                        }
                      }
                      return (
                        <div
                          key={remark.id || remark._id || idx}
                          className="bg-muted/30 p-3 rounded-md text-sm space-y-1"
                        >
                          <div className="flex justify-between items-start mb-1">
                            <span className="font-semibold text-primary flex items-center gap-1.5">
                              <User className="h-3.5 w-3.5 text-primary" />
                              {author}
                            </span>
                            <span className="text-[10px] text-muted-foreground italic">
                              {formattedDate}
                            </span>
                          </div>
                          <p className="text-muted-foreground leading-snug whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                            {remark.remark || remark.text || ""}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {canUpdate && (
                <form onSubmit={handleAddRemark} className="space-y-2 pt-4 border-t">
                  <Label htmlFor="adminReplyText" className="text-xs font-medium">
                    Add Follow-up Remark / Action Note
                  </Label>
                  <Textarea
                    id="adminReplyText"
                    placeholder="Type remark or action note..."
                    value={newRemarkText}
                    onChange={(e) => setNewRemarkText(e.target.value)}
                    className="text-sm min-h-[90px]"
                  />
                  <div className="flex justify-end">
                    <Button
                      type="submit"
                      size="sm"
                      disabled={addRemarkMutation.isPending || !newRemarkText.trim()}
                      className="h-9 text-xs bg-primary hover:bg-primary/90 text-primary-foreground font-medium"
                    >
                      {addRemarkMutation.isPending ? "Posting..." : "Post Remark"}
                    </Button>
                  </div>
                </form>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </Card>
  );
}
