import React, { useMemo, useState } from "react";
import DashboardLayout from "@/components/DashboardLayout";
import { useQuery, useMutation, useQueryClient, keepPreviousData } from "@tanstack/react-query";
import { getMyComplaints, addComplaintRemark, updateComplaint as updateComplaintApi, getAcademicSessions, getEmployeesByDept } from "../../config/apis";
import { useToast } from "@/hooks/use-toast";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { MessageSquare, AlertCircle, User } from "lucide-react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { format } from "date-fns";
import usePermissions from "@/hooks/usePermissions";
import { getStatusColor, ComplaintFilters, EMPTY_COMPLAINT_FILTERS, FiltersToggle, countComplaintFilters } from "./front-office/ComplaintTab";

const STATUS_OPTIONS = ["Pending", "In_Progress", "Resolved", "Rejected"];

const Complaints = () => {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { canUpdate } = usePermissions("Complaints");
  const [selectedComplaintId, setSelectedComplaintId] = useState(null);
  const [remarkText, setRemarkText] = useState("");
  const [filters, setFilters] = useState(EMPTY_COMPLAINT_FILTERS);
  const [showFilters, setShowFilters] = useState(false);

  const { data: sessions = [] } = useQuery({ queryKey: ["academicSessions"], queryFn: getAcademicSessions });
  const { data: staff = [] } = useQuery({ queryKey: ["employees", ""], queryFn: () => getEmployeesByDept("", "") });
  const sessionOptions = useMemo(() => sessions.map((s) => ({ value: s.id || s._id, label: s.name })), [sessions]);
  const staffOptions = useMemo(
    () => staff.map((e) => ({ value: e.id || e._id, label: e.name, amount: e.empDepartment, keywords: e.staffId })),
    [staff]
  );

  const { data: complaints = [], isLoading } = useQuery({
    queryKey: ["myComplaints", filters],
    queryFn: () => getMyComplaints(filters),
    placeholderData: keepPreviousData,
  });

  const selectedComplaint = complaints.find((c) => c.id === selectedComplaintId);

  const { mutate: addRemark, isPending: isAddingRemark } = useMutation({
    mutationFn: ({ id, remark }) => addComplaintRemark(id, { remark }),
    onSuccess: () => {
      toast({ title: "Remark added successfully" });
      setRemarkText("");
      queryClient.invalidateQueries({ queryKey: ["myComplaints"] });
    },
    onError: (err) => toast({ title: err.message || "Failed to add remark", variant: "destructive" }),
  });

  const { mutate: updateStatus, isPending: isUpdatingStatus } = useMutation({
    mutationFn: ({ id, status }) => updateComplaintApi(id, { status }),
    onSuccess: () => {
      toast({ title: "Status updated successfully" });
      queryClient.invalidateQueries({ queryKey: ["myComplaints"] });
    },
    onError: (err) => toast({ title: err.message || "Failed to update status", variant: "destructive" }),
  });

  const handleAddRemark = (e) => {
    e.preventDefault();
    if (!remarkText.trim() || !selectedComplaint) return;
    addRemark({ id: selectedComplaint.id, remark: remarkText.trim() });
  };

  const statusSelect = (complaint, triggerClass) => (
    <Select
      value={complaint.status}
      onValueChange={(status) => updateStatus({ id: complaint.id, status })}
      disabled={isUpdatingStatus}
    >
      <SelectTrigger className={`${triggerClass} ${getStatusColor(complaint.status)}`}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {STATUS_OPTIONS.map((opt) => (
          <SelectItem key={opt} value={opt}>{opt.replace("_", " ")}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  const statusPill = (status) => (
    <span className={`inline-block px-2 py-0.5 rounded-full text-[11px] font-semibold border ${getStatusColor(status)}`}>
      {(status || "Pending").replace("_", " ")}
    </span>
  );

  return (
    <DashboardLayout>
      <div className="space-y-6 max-w-full overflow-x-hidden">
        <div className="flex justify-between items-center mb-4">
          <div>
            <h1 className="text-xl font-semibold flex items-center gap-2">
              <AlertCircle className="w-8 h-8 text-primary" />
              My Assigned Complaints
            </h1>
            <p className="text-muted-foreground mt-1">
              Track complaints assigned to you and record progress with remarks
            </p>
          </div>
        </div>

        <Card>
          <CardHeader className="p-3 sm:p-6 pb-2 sm:pb-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 sm:gap-4">
            <CardTitle className="text-base sm:text-lg flex items-center gap-2">
              <MessageSquare className="w-4 h-4 sm:w-5 sm:h-5 text-primary" />
              Assigned Cases
            </CardTitle>
            <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto sm:justify-end">
              <FiltersToggle
                open={showFilters}
                onToggle={() => setShowFilters((v) => !v)}
                count={countComplaintFilters(filters)}
              />
            </div>
          </CardHeader>
          {showFilters && (
            <div className="mx-3 sm:mx-6 mb-3 p-3 rounded-md border bg-muted/30 flex flex-wrap items-center gap-2">
              <ComplaintFilters
                value={filters}
                onChange={setFilters}
                sessionOptions={sessionOptions}
                staffOptions={staffOptions}
              />
            </div>
          )}
          <CardContent className="p-2 sm:p-6 pt-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="hidden sm:table-cell py-2 px-3 text-sm">Date</TableHead>
                  <TableHead className="py-2 px-2 sm:px-3 text-xs sm:text-sm">Subject / Complainant</TableHead>
                  <TableHead className="hidden md:table-cell py-2 px-3 text-sm">Type</TableHead>
                  <TableHead className="py-2 px-2 sm:px-3 text-xs sm:text-sm">Status</TableHead>
                  <TableHead className="hidden sm:table-cell py-2 px-3 text-sm text-right">Remarks</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading || complaints.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={5} className="py-6 px-3 text-xs sm:text-sm text-center text-muted-foreground">
                      {isLoading ? "Loading complaints..." : "No complaints assigned to you."}
                    </TableCell>
                  </TableRow>
                ) : (
                  complaints.map((complaint) => (
                    <TableRow
                      key={complaint.id}
                      className="cursor-pointer hover:bg-muted/40 transition-colors"
                      onClick={() => setSelectedComplaintId(complaint.id)}
                    >
                      <TableCell className="hidden sm:table-cell py-2 px-3 text-sm">
                        {format(new Date(complaint.createdAt), "MMM dd, yyyy")}
                      </TableCell>
                      <TableCell className="py-2 px-2 sm:px-3 text-xs sm:text-sm">
                        <div className="font-semibold text-foreground line-clamp-1">{complaint.subject || "No subject"}</div>
                        <div className="text-[11px] text-muted-foreground mt-0.5 line-clamp-1">
                          <span className="font-mono">{complaint.caseId || "—"}</span> · {complaint.complainantName}
                          <span className="md:hidden"> · {complaint.type}</span>
                        </div>
                      </TableCell>
                      <TableCell className="hidden md:table-cell py-2 px-3 text-sm">{complaint.type}</TableCell>
                      <TableCell className="py-2 px-2 sm:px-3 text-xs sm:text-sm">
                        {canUpdate ? (
                          <div onClick={(e) => e.stopPropagation()}>
                            {statusSelect(complaint, "w-[100px] sm:w-[130px] h-7 sm:h-8 text-[11px] sm:text-xs")}
                          </div>
                        ) : (
                          statusPill(complaint.status)
                        )}
                      </TableCell>
                      <TableCell className="hidden sm:table-cell py-2 px-3 text-sm text-right">
                        <Button size="sm" variant="ghost" className="h-8 text-xs gap-1.5">
                          <MessageSquare className="w-4 h-4" />
                          {complaint.remarks?.length || 0}
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        {/* Complaint details + remarks */}
        <Dialog open={Boolean(selectedComplaint)} onOpenChange={(open) => !open && setSelectedComplaintId(null)}>
          <DialogContent className="max-h-[90vh] md:max-w-[680px] overflow-y-auto overflow-x-hidden">
            <DialogHeader>
              <DialogTitle className="text-xl font-semibold border-b pb-4">Complaint Details</DialogTitle>
            </DialogHeader>
            {selectedComplaint && (
              <div className="space-y-6 mt-4 min-w-0">
                <div className="grid grid-cols-2 gap-4 [&>div]:min-w-0 [overflow-wrap:anywhere]">
                  {[
                    ["Case ID", selectedComplaint.caseId || "—"],
                    ["Subject", selectedComplaint.subject || "—"],
                    ["Complainant", selectedComplaint.complainantName],
                    ["Type", selectedComplaint.type],
                    ["Date", format(new Date(selectedComplaint.createdAt), "MMM dd, yyyy")],
                  ].map(([label, value]) => (
                    <div key={label} className="space-y-1">
                      <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{label}</h4>
                      <div className="text-sm font-medium">{value}</div>
                    </div>
                  ))}
                  <div className="space-y-1">
                    <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Status</h4>
                    {canUpdate
                      ? statusSelect(selectedComplaint, "w-[140px] h-8 text-xs")
                      : statusPill(selectedComplaint.status)}
                  </div>
                </div>

                {(selectedComplaint.details || selectedComplaint.description) && (
                  <div className="space-y-2 pt-4 border-t">
                    <h4 className="text-sm font-semibold">Details / Description</h4>
                    <div className="bg-muted/30 p-4 rounded-md text-sm leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                      {selectedComplaint.details || selectedComplaint.description}
                    </div>
                  </div>
                )}

                <div className="space-y-3 pt-4 border-t">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Remarks History ({selectedComplaint.remarks?.length || 0})
                  </h4>
                  {!selectedComplaint.remarks?.length ? (
                    <p className="text-sm text-muted-foreground">No remarks yet.</p>
                  ) : (
                    <div className="space-y-3">
                      {[...selectedComplaint.remarks]
                        .sort((a, b) => new Date(b.createdAt || b.date) - new Date(a.createdAt || a.date))
                        .map((remark, idx) => (
                          <div key={remark._id || remark.id || idx} className="bg-muted/30 p-3 rounded-md text-sm space-y-1">
                            <div className="flex justify-between items-start mb-1 gap-2">
                              <span className="font-semibold text-primary flex items-center gap-1.5">
                                <User className="h-3.5 w-3.5 text-primary" />
                                {remark.authorName || "Staff"}
                              </span>
                              <span className="text-[10px] text-muted-foreground italic shrink-0">
                                {new Date(remark.createdAt || remark.date).toLocaleString()}
                              </span>
                            </div>
                            <p className="text-muted-foreground leading-snug whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                              {remark.remark || remark.text}
                            </p>
                          </div>
                        ))}
                    </div>
                  )}
                </div>

                {canUpdate && (
                  <form onSubmit={handleAddRemark} className="space-y-2 pt-4 border-t">
                    <Label htmlFor="assignedRemarkText" className="text-xs font-medium">
                      Add Follow-up Remark / Action Note
                    </Label>
                    <Textarea
                      id="assignedRemarkText"
                      placeholder="Type remark or action note..."
                      value={remarkText}
                      onChange={(e) => setRemarkText(e.target.value)}
                      className="text-sm min-h-[90px]"
                    />
                    <div className="flex justify-end">
                      <Button
                        type="submit"
                        size="sm"
                        disabled={isAddingRemark || !remarkText.trim()}
                        className="h-9 text-xs"
                      >
                        {isAddingRemark ? "Posting..." : "Post Remark"}
                      </Button>
                    </div>
                  </form>
                )}
              </div>
            )}
          </DialogContent>
        </Dialog>
      </div>
    </DashboardLayout>
  );
};

export default Complaints;
