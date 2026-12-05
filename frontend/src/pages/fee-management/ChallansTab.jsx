import React, { useState, useEffect, useRef, useMemo } from "react";
import { format } from "date-fns";
import { useQuery, useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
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
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Textarea } from "@/components/ui/textarea";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import { MonthPicker } from "@/components/ui/month-picker";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import {
  SlidersHorizontal,
  X,
  Plus,
  Eye,
  Edit,
  Lock,
  Printer,
  History,
  Trash2,
  CheckCircle2,
  ArrowRight,
  AlertCircle,
  Calendar as CalendarIcon,
  Minus,
  Layers,
  MoreVertical,
  DollarSign,
  Loader2,
  RotateCcw,
} from "lucide-react";
import { isStudentActive } from "@/lib/studentStatus";
import {
  getFeeChallans,
  getBulkChallans,
  editFeeChallanV2,
  deleteFeeChallan,
  getInstallmentPlans,
  bulkGenerateChallans,
  getNewFeeReportSummary,
  getDefaultFeeChallanTemplate,
  getSections,
  getFeeHeads,
  getChallanReceipts,
} from "@/services/api";

const extractId = (val) => {
  if (!val) return "";
  if (typeof val === "object") return (val._id || val.id || "").toString();
  return val.toString();
};

export const formatUserFriendlyErrorMessage = (reason) => {
  if (!reason || typeof reason !== "string") return "";
  if (reason.includes("arrearAllocations") || reason.includes("sourceChallan")) {
    return "Unable to resolve prior arrear records for this student. Please check previous challan statuses.";
  }
  if (reason.includes("duplicate key") || reason.includes("E11000")) {
    return "A challan for this month or with this challan number already exists.";
  }
  if (reason.includes("validation failed")) {
    return "Challan data validation failed. Please check student installment plan and fee settings.";
  }
  return reason;
};
import {
  formatAmount,
  toWholePkrAmount,
  calculateLateFee,
  normalizeChallan,
  getSelectedHeadsTotal,
  getTotalArrears,
  getRecursiveArrears,
  getChallanTotal,
  getChallanGrossTotal,
  getChallanNetPayable,
  generateChallanHtml,
  applyPaidChallanPrintTreatment,
  htmlIncludesChallanNumber,
  setCachedTemplate,
  getCachedTemplate,
  format12HourDateTime,
} from "./feeFinancialUtils";
import { openManagedPrintWindow, renderAndPrintChallans } from "@/lib/managedPrint";
import { PaymentDialog } from "./PaymentDialog";
import { ReversePaymentsPane } from "./ReversePaymentsPane";
import { ChallanDetailsDialog } from "./ChallanDetailsDialog";
import usePermissions from "@/hooks/usePermissions";

const ChallanSkeletonRows = ({ count = 6 }) => (
  <>
    {Array.from({ length: count }).map((_, i) => (
      <TableRow key={`challan-skeleton-${i}`} className="hover:bg-transparent">
        <TableCell className="py-2.5 px-2 sm:px-3 text-center w-10">
          <Skeleton className="h-4 w-4 mx-auto rounded" />
        </TableCell>
        <TableCell className="py-2.5 px-2 sm:px-3 hidden sm:table-cell">
          <Skeleton className="h-4 w-20" />
        </TableCell>
        <TableCell className="py-2.5 px-2 sm:px-3">
          <div className="space-y-1.5">
            <Skeleton className="h-4 w-28 sm:w-36" />
            <Skeleton className="h-3 w-20" />
          </div>
        </TableCell>
        <TableCell className="py-2.5 px-2 sm:px-3 hidden md:table-cell">
          <Skeleton className="h-4 w-16" />
        </TableCell>
        <TableCell className="py-2.5 px-2 sm:px-3 hidden lg:table-cell">
          <Skeleton className="h-4 w-14" />
        </TableCell>
        <TableCell className="py-2.5 px-2 sm:px-3 hidden lg:table-cell">
          <Skeleton className="h-4 w-12" />
        </TableCell>
        <TableCell className="py-2.5 px-2 sm:px-3 hidden xl:table-cell">
          <Skeleton className="h-4 w-14" />
        </TableCell>
        <TableCell className="py-2.5 px-2 sm:px-3 hidden xl:table-cell">
          <Skeleton className="h-4 w-14" />
        </TableCell>
        <TableCell className="py-2.5 px-2 sm:px-3 bg-slate-50/50">
          <Skeleton className="h-4 w-16" />
        </TableCell>
        <TableCell className="py-2.5 px-2 sm:px-3 hidden lg:table-cell">
          <Skeleton className="h-4 w-16" />
        </TableCell>
        <TableCell className="py-2.5 px-2 sm:px-3 hidden md:table-cell">
          <Skeleton className="h-4 w-16" />
        </TableCell>
        <TableCell className="py-2.5 px-2 sm:px-3">
          <Skeleton className="h-5 w-16 rounded-full" />
        </TableCell>
        <TableCell className="py-2.5 px-2 sm:px-3 hidden md:table-cell text-right">
          <Skeleton className="h-8 w-8 rounded-md ml-auto" />
        </TableCell>
      </TableRow>
    ))}
  </>
);

export const ChallansTab = ({
  feeHeads: propFeeHeads = [],
  programs = [],
  classes = [],
  departments = [],
  academicSessions = [],
  activeSessionId = "all",
  feeStructures = [],
  lateFeeFine = 0,
  lateFeeRatePerDay = 0,
  defaultDueDays = 10,
}) => {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { canCreate, canUpdate, canDelete, canPayFee, hasAction } = usePermissions("Fee Management", "challans");
  const canReversePayment = hasAction("reversePayment");
  const canGiveDiscount = hasAction("discount");
  // Challans on payment flow v2 are corrected by reversing payments, not by editing or deleting
  const isV2Challan = (c) => Number(c?.paymentFlowVersion) === 2;
  // Open challans can be edited (heads, due date, remarks); paid, settled, superseded and void ones are locked
  const isEditableChallan = (c) => ['PENDING', 'PARTIAL', 'OVERDUE'].includes(String(c?.status || '').toUpperCase());
  // A v2 challan can be deleted only while it holds no money (the server also checks its payments)
  const isDeletableV2Challan = (c) => isEditableChallan(c) && Number(c?.paidAmount || 0) === 0 && Number(c?.advanceApplied || 0) === 0;
  const [reverseChallan, setReverseChallan] = useState(null);

  // Search & Filters
  const [challanSearch, setChallanSearch] = useState("");
  const [challanFilter, setChallanFilter] = useState([]);
  const [challanSessionFilter, setChallanSessionFilter] = useState(activeSessionId);
  const [selectedProgram, setSelectedProgram] = useState("all");
  const [selectedClass, setSelectedClass] = useState("all");
  const [selectedSection, setSelectedSection] = useState("all");
  const [selectedInstallment, setSelectedInstallment] = useState("all");
  const [selectedMonth, setSelectedMonth] = useState("");
  const [includeInactiveStudents, setIncludeInactiveStudents] = useState(false);
  const [limit] = useState(20);
  const setPage = () => {};

  // Sync session filter with activeSessionId when loaded
  const sessionInitRef = useRef(false);
  useEffect(() => {
    if (!sessionInitRef.current && activeSessionId !== "all") {
      setChallanSessionFilter(activeSessionId);
      sessionInitRef.current = true;
    }
  }, [activeSessionId]);

  // Dialog states
  const [generateDialogOpen, setGenerateDialogOpen] = useState(false);
  const [challanOpen, setChallanOpen] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [paymentDialogOpen, setPaymentDialogOpen] = useState(false);
  const [detailsDialogOpen, setDetailsDialogOpen] = useState(false);
  const [historyDialogOpen, setHistoryDialogOpen] = useState(false);
  const [bulkPrintOpen, setBulkPrintOpen] = useState(false);
  const [bulkPreviewOpen, setBulkPreviewOpen] = useState(false);

  // Active items
  const [selectedChallanDetails, setSelectedChallanDetails] = useState(null);
  const [selectedChallanForHistory, setSelectedChallanForHistory] = useState(null);
  const [itemToPay, setItemToPay] = useState(null);
  const [itemToDelete, setItemToDelete] = useState(null);
  const [editingChallan, setEditingChallan] = useState(null);
  const [printingChallanId, setPrintingChallanId] = useState(null);
  const [selectedChallanIds, setSelectedChallanIds] = useState([]);
  const [isBulkPrintingSelected, setIsBulkPrintingSelected] = useState(false);
  const selectAllRef = useRef(null);

  const historyChallanId = selectedChallanForHistory?.id || selectedChallanForHistory?._id;
  const { data: historyReceiptsData = [], isLoading: isHistoryReceiptsLoading } = useQuery({
    queryKey: ['challanReceipts', historyChallanId],
    queryFn: () => getChallanReceipts(historyChallanId),
    enabled: !!historyChallanId && historyDialogOpen,
  });

  const historyTransactions = useMemo(() => {
    if (!selectedChallanForHistory) return [];

    if (Array.isArray(historyReceiptsData) && historyReceiptsData.length > 0) {
      return historyReceiptsData.map((r, idx) => ({
        id: r._id || r.id || idx,
        receiptNo: r.receiptNo || '-',
        amount: Number(r.amountPaid ?? r.amount ?? 0),
        date: r.paidDate || r.createdAt || selectedChallanForHistory?.paidDate,
        time: r.paidTime || selectedChallanForHistory?.paidTime,
        receivedBy: r.recordedBy?.name || r.receivedByName || selectedChallanForHistory?.receivedByName || selectedChallanForHistory?.paidBy || 'Super Admin',
        paymentMode: r.paymentMode || selectedChallanForHistory?.paymentMode || 'Cash',
        depositAccount: r.walletId?.name || r.walletName || selectedChallanForHistory?.walletName || selectedChallanForHistory?.walletId?.name || (r.walletId?.type ? `Account (${r.walletId.type})` : '-'),
        remarks: r.remarks || '-',
      }));
    }

    const hist = typeof selectedChallanForHistory?.paymentHistory === 'string'
      ? JSON.parse(selectedChallanForHistory.paymentHistory)
      : (selectedChallanForHistory?.paymentHistory || []);

    if (Array.isArray(hist) && hist.length > 0) {
      return hist.map((entry, idx) => ({
        id: entry.id || idx,
        receiptNo: entry.receiptNo || `REC-${idx + 1}`,
        amount: Number(entry.amount || 0),
        date: entry.date || entry.paidDate || selectedChallanForHistory?.paidDate,
        time: entry.paidTime || entry.time || selectedChallanForHistory?.paidTime,
        receivedBy: entry.recordedBy?.name || entry.receivedBy || entry.paidBy || selectedChallanForHistory?.receivedByName || selectedChallanForHistory?.paidBy || 'Super Admin',
        paymentMode: entry.method || entry.paymentMode || selectedChallanForHistory?.paymentMode || 'Cash',
        depositAccount: entry.walletName || entry.depositAccount || selectedChallanForHistory?.walletName || selectedChallanForHistory?.walletId?.name || '-',
        remarks: entry.remarks || '-',
      }));
    }

    if (Number(selectedChallanForHistory?.paidAmount || 0) > 0) {
      return [{
        id: selectedChallanForHistory.id || selectedChallanForHistory._id,
        receiptNo: selectedChallanForHistory.challanNo ? `REC-${selectedChallanForHistory.challanNo}` : '-',
        amount: Number(selectedChallanForHistory.paidAmount),
        date: selectedChallanForHistory.paidDate || selectedChallanForHistory.updatedAt,
        time: selectedChallanForHistory.paidTime,
        receivedBy: selectedChallanForHistory.receivedByName || selectedChallanForHistory.paidBy || 'Super Admin',
        paymentMode: selectedChallanForHistory.paymentMode || selectedChallanForHistory.paidBy || 'Cash',
        depositAccount: selectedChallanForHistory.walletName || selectedChallanForHistory.walletId?.name || '-',
        remarks: selectedChallanForHistory.remarks || '-',
      }];
    }

    return [];
  }, [historyReceiptsData, selectedChallanForHistory]);

  // Summary query
  const { data: installmentSummary = {} } = useQuery({
    queryKey: ['installmentSummary', challanSessionFilter],
    queryFn: () => getNewFeeReportSummary(challanSessionFilter, 'installment'),
  });
  const totalReceived = installmentSummary.totalRevenue ?? installmentSummary.totalCollected ?? 0;
  const totalPending = installmentSummary.totalOutstanding ?? installmentSummary.totalPending ?? 0;

  // Main Challans Query (Infinite Scroll)
  const scrollSentinelRef = useRef(null);

  const {
    data: feeChallansData,
    isLoading: isChallansLoading,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = useInfiniteQuery({
    queryKey: [
      'feeChallans',
      challanSearch,
      challanFilter,
      challanSessionFilter,
      selectedInstallment,
      selectedMonth,
      selectedProgram,
      selectedClass,
      selectedSection,
      includeInactiveStudents,
      limit,
    ],
    queryFn: ({ pageParam = 1, signal }) => {
      let monthName = "";
      let yr = "";
      if (selectedMonth) {
        const [year, month] = selectedMonth.split('-');
        const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
        monthName = monthNames[parseInt(month) - 1];
        yr = year;
      }

      return getFeeChallans({
        search: challanSearch,
        status: challanFilter.length > 0 ? challanFilter.join(',') : undefined,
        studentStatus: includeInactiveStudents ? 'all' : 'ACTIVE',
        sessionId: challanSessionFilter !== "all" ? challanSessionFilter : undefined,
        programId: selectedProgram !== "all" ? selectedProgram : undefined,
        classId: selectedClass !== "all" ? selectedClass : undefined,
        sectionId: selectedSection !== "all" ? selectedSection : undefined,
        installmentNumber: selectedInstallment !== "all" ? selectedInstallment : undefined,
        month: monthName || undefined,
        year: yr || undefined,
        page: pageParam,
        limit,
        type: 'INSTALLMENT',
      }, { signal });
    },
    getNextPageParam: (lastPage) => {
      const currentPage = Number(lastPage?.meta?.page || 1);
      const total = Number(lastPage?.meta?.total || 0);
      const limitVal = Number(lastPage?.meta?.limit || limit || 20);
      const lastPageNum = Number(lastPage?.meta?.lastPage || (total > 0 ? Math.ceil(total / limitVal) : 1));
      return currentPage < lastPageNum ? currentPage + 1 : undefined;
    },
    initialPageParam: 1,
  });

  const rawChallansList = useMemo(() => {
    if (!feeChallansData?.pages) return [];
    return feeChallansData.pages.flatMap((p) =>
      Array.isArray(p?.data) ? p.data : (Array.isArray(p) ? p : [])
    );
  }, [feeChallansData]);

  const feeChallans = useMemo(() => {
    return rawChallansList.map(normalizeChallan);
  }, [rawChallansList]);

  const challanMeta = useMemo(() => {
    const firstPage = feeChallansData?.pages?.[0];
    const lastPage = feeChallansData?.pages?.[feeChallansData.pages.length - 1];
    return lastPage?.meta || firstPage?.meta || { total: feeChallans.length };
  }, [feeChallansData, feeChallans.length]);

  useEffect(() => {
    const el = scrollSentinelRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting && hasNextPage && !isFetchingNextPage) {
          fetchNextPage();
        }
      },
      { rootMargin: "300px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  // Visible challan IDs on current page
  const visibleChallanIds = useMemo(() => {
    return feeChallans.map((c) => extractId(c.id || c._id)).filter(Boolean);
  }, [feeChallans]);

  const isAllVisibleSelected =
    visibleChallanIds.length > 0 &&
    visibleChallanIds.every((id) => selectedChallanIds.includes(id));

  const isSomeVisibleSelected =
    visibleChallanIds.some((id) => selectedChallanIds.includes(id)) && !isAllVisibleSelected;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = isSomeVisibleSelected;
    }
  }, [isSomeVisibleSelected]);

  // Clear selection when search/filters change
  useEffect(() => {
    setSelectedChallanIds([]);
  }, [
    challanSearch,
    challanFilter,
    challanSessionFilter,
    selectedInstallment,
    selectedMonth,
    selectedProgram,
    selectedClass,
    selectedSection,
  ]);

  const handleSelectAll = (checked) => {
    if (checked) {
      setSelectedChallanIds((prev) => Array.from(new Set([...prev, ...visibleChallanIds])));
    } else {
      setSelectedChallanIds((prev) => prev.filter((id) => !visibleChallanIds.includes(id)));
    }
  };

  const handleToggleChallan = (challanId) => {
    setSelectedChallanIds((prev) =>
      prev.includes(challanId) ? prev.filter((id) => id !== challanId) : [...prev, challanId]
    );
  };

  // Generate Challans Dialog State
  const [generateForm, setGenerateForm] = useState({
    programId: "all",
    classId: "all",
    sectionId: "all",
    sessionId: activeSessionId,
    month: format(new Date(), "yyyy-MM"),
  });
  const [bulkDueDate, setBulkDueDate] = useState(null);
  const [bulkStudents, setBulkStudents] = useState([]);
  const [selectedBulkStudents, setSelectedBulkStudents] = useState([]);
  const [isFetchingBulkStudents, setIsFetchingBulkStudents] = useState(false);
  const [generationErrors, setGenerationErrors] = useState({});
  const [generateResults, setGenerateResults] = useState(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [generatedPrintingKey, setGeneratedPrintingKey] = useState("");
  const sessionManuallySet = useRef(false);

  // Fee Heads Query and Selection for Generate Monthly Challans
  const [selectedFeeHeadIds, setSelectedFeeHeadIds] = useState([]);
  const [studentsWithHeadsExcluded, setStudentsWithHeadsExcluded] = useState([]);
  const { data: rawFeeHeads = [] } = useQuery({
    queryKey: ['feeHeads'],
    queryFn: getFeeHeads,
    enabled: !propFeeHeads || propFeeHeads.length === 0,
  });
  const feeHeads = useMemo(() => {
    const list = (propFeeHeads && propFeeHeads.length > 0) ? propFeeHeads : rawFeeHeads;
    return Array.isArray(list) ? list : (Array.isArray(list?.data) ? list.data : []);
  }, [propFeeHeads, rawFeeHeads]);

  const selectedHeads = useMemo(() => {
    return feeHeads.filter(h => selectedFeeHeadIds.includes(extractId(h)));
  }, [feeHeads, selectedFeeHeadIds]);

  const totalSelectedHeadsAmount = useMemo(() => {
    return selectedHeads.reduce((sum, h) => sum + (Number(h.amount) || 0), 0);
  }, [selectedHeads]);

  // Sections Query for Class->Section cascading
  const { data: sections = [] } = useQuery({
    queryKey: ['sections'],
    queryFn: getSections,
  });

  // Standard Installment Template Query
  const { data: installmentTemplate } = useQuery({
    queryKey: ['feeChallanTemplate', 'INSTALLMENT'],
    queryFn: async () => {
      const t = await getDefaultFeeChallanTemplate("INSTALLMENT");
      if (t?.htmlContent) setCachedTemplate("INSTALLMENT", t.htmlContent);
      return t;
    },
    staleTime: 5 * 60 * 1000,
  });

  // Filtered classes based on selected program
  const availableClasses = classes.filter(c => {
    if (!generateForm.programId || generateForm.programId === "all") return true;
    return extractId(c.programId || c.program) === generateForm.programId;
  });

  // Selected class object for Generate Challans dialog
  const selectedGenClass = classes.find(c => extractId(c) === generateForm.classId);
  const isGenClassSelected = generateForm.classId && generateForm.classId !== "all";
  const allowSectionsForGenClass = isGenClassSelected ? selectedGenClass?.allowSections !== false : false;

  // Filtered sections based on selected class
  const availableSections = (isGenClassSelected && allowSectionsForGenClass)
    ? sections.filter(s => extractId(s.classId || s.class) === generateForm.classId)
    : [];

  // Filtered classes based on selected program for table filter
  const filterAvailableClasses = classes.filter(c => {
    if (!selectedProgram || selectedProgram === "all") return true;
    return extractId(c.programId || c.program) === selectedProgram;
  });

  // Selected class object for table filter
  const selectedTableClass = classes.find(c => extractId(c) === selectedClass);
  const isTableClassSelected = selectedClass && selectedClass !== "all";
  const allowSectionsForTableClass = isTableClassSelected ? selectedTableClass?.allowSections !== false : false;

  // Filtered sections based on selected class for table filter
  const filterAvailableSections = (isTableClassSelected && allowSectionsForTableClass)
    ? sections.filter(s => extractId(s.classId || s.class) === selectedClass)
    : [];

  // Set default due date to 10th of chosen month
  useEffect(() => {
    if (generateForm.month) {
      const [year, month] = generateForm.month.split('-').map(Number);
      const defaultDate = new Date(year, month - 1, 10);
      setBulkDueDate(defaultDate);
    }
  }, [generateForm.month]);

  useEffect(() => {
    if (activeSessionId !== "all" && !sessionManuallySet.current) {
      setGenerateForm(prev => ({ ...prev, sessionId: activeSessionId }));
      sessionManuallySet.current = true;
    }
  }, [generateDialogOpen, activeSessionId]);

  // Bulk Student Fetcher for Monthly Generation
  useEffect(() => {
    if (!generateDialogOpen) return;

    const controller = new AbortController();

    const fetchBulkStudentsData = async () => {
      setGenerationErrors({});
      setGenerateResults(null);
      setIsFetchingBulkStudents(true);

      try {
        const studentList = await getInstallmentPlans({
          status: "ACTIVE",
          ...(generateForm.programId && generateForm.programId !== "all" ? { programId: generateForm.programId } : {}),
          ...(generateForm.classId && generateForm.classId !== "all" ? { classId: generateForm.classId } : {}),
          ...(generateForm.sectionId && generateForm.sectionId !== "all" ? { sectionId: generateForm.sectionId } : {}),
          ...(generateForm.sessionId && generateForm.sessionId !== "all" ? { sessionId: generateForm.sessionId } : {}),
          ...(generateForm.month ? { month: generateForm.month } : {}),
        }, { signal: controller.signal });

        if (controller.signal.aborted || !studentList) return;

        const [selY, sm] = (generateForm.month || '').split('-').map(Number);
        const monthNames = ["January","February","March","April","May","June","July","August","September","October","November","December"];
        const mName = sm ? (monthNames[sm - 1] || '').toLowerCase() : '';
        const selectedSessionName = generateForm.sessionId && generateForm.sessionId !== 'all'
          ? (academicSessions.find(s => extractId(s) === generateForm.sessionId)?.name || '')
          : '';

        // Filter students who are strictly eligible for monthly challan generation:
        // 1. Must have a decided installment in their plan for the selected month/session (Bug 1: don't load if no plan exists for this month)
        // 2. Must NOT already have an active/generated challan for this installment/month (Bug 2: block regenerating the same installment/month)
        const eligibleStudents = (studentList || []).filter(s => {
          const installments = s.feeInstallments || [];
          if (installments.length === 0) return false;

          const matchingInst = installments.find(inst => {
            const nameMatch = (inst.month || '').trim().toLowerCase() === mName;
            const yearMatch = inst.dueDate ? new Date(inst.dueDate).getFullYear() === selY : true;
            if (generateForm.sessionId && generateForm.sessionId !== 'all') {
              const byId = inst.sessionId?.toString() === generateForm.sessionId;
              const byName = selectedSessionName && (inst.session || '') === selectedSessionName;
              return nameMatch && yearMatch && (byId || byName);
            }
            return nameMatch && yearMatch;
          });

          // Bug 1: If no matching installment decided for this month in the student's plan, do not load student
          if (!matchingInst) return false;

          // Check if an active non-void challan already exists for this installment/month
          const hasActiveChallan = (Array.isArray(matchingInst.challans) && matchingInst.challans.some(c => c.status !== 'VOID')) ||
            (Array.isArray(s.challans) && s.challans.some(c =>
              c.status !== 'VOID' &&
              ((c.month || '').trim().toLowerCase() === mName || (matchingInst.installmentNumber && c.installmentNumber === matchingInst.installmentNumber))
            ));

          // If an active challan exists, block regenerating the same installment/month
          if (hasActiveChallan) return false;

          return true;
        }).map(s => {
          const installments = s.feeInstallments || [];
          const matchingInst = installments.find(inst => {
            const nameMatch = (inst.month || '').trim().toLowerCase() === mName;
            const yearMatch = inst.dueDate ? new Date(inst.dueDate).getFullYear() === selY : true;
            if (generateForm.sessionId && generateForm.sessionId !== 'all') {
              const byId = inst.sessionId?.toString() === generateForm.sessionId;
              const byName = selectedSessionName && (inst.session || '') === selectedSessionName;
              return nameMatch && yearMatch && (byId || byName);
            }
            return nameMatch && yearMatch;
          });

          // Sort plan installments by installmentNumber or dueDate
          const sortedPlan = [...installments].sort((a, b) => {
            const numA = Number(a.installmentNumber || 0);
            const numB = Number(b.installmentNumber || 0);
            if (numA && numB) return numA - numB;
            return new Date(a.dueDate || 0) - new Date(b.dueDate || 0);
          });

          const matchingIndex = sortedPlan.findIndex(i =>
            (matchingInst?._id && i._id && String(i._id) === String(matchingInst._id)) ||
            (matchingInst?.installmentNumber && i.installmentNumber && Number(i.installmentNumber) === Number(matchingInst.installmentNumber)) ||
            ((i.month || '').trim().toLowerCase() === mName)
          );

          const priorPlanInsts = matchingIndex > 0
            ? sortedPlan.slice(0, matchingIndex)
            : sortedPlan.filter(inst => {
                if (matchingInst?.installmentNumber && inst.installmentNumber) {
                  return Number(inst.installmentNumber) < Number(matchingInst.installmentNumber);
                }
                return new Date(inst.dueDate || 0) < new Date(matchingInst?.dueDate || 0);
              });

          const priorChallans = Array.isArray(s.challans) ? s.challans : [];
          const missingPriorInsts = priorPlanInsts.filter(pInst => {
            const hasChallan = Boolean(
              pInst.challanGenerated ||
              (Array.isArray(pInst.challans) && pInst.challans.some(c => c && c.status !== 'VOID')) ||
              priorChallans.some(c =>
                c.status !== 'VOID' &&
                (
                  (c.installmentNumber && pInst.installmentNumber && Number(c.installmentNumber) === Number(pInst.installmentNumber)) ||
                  (c.installmentId && pInst._id && String(c.installmentId) === String(pInst._id)) ||
                  (c.month && pInst.month && c.month.trim().toLowerCase() === pInst.month.trim().toLowerCase())
                )
              )
            );
            return !hasChallan;
          });

          const isBlocked = missingPriorInsts.length > 0;
          const missingMonthName = isBlocked
            ? (missingPriorInsts[0].month || (missingPriorInsts[0].installmentNumber ? `Inst #${missingPriorInsts[0].installmentNumber}` : 'earlier installment'))
            : null;
          const blockedReason = isBlocked
            ? `Previous installment (${missingMonthName}) challan not generated yet. Please generate ${missingMonthName} challan first.`
            : null;

          return {
            ...s,
            isBlocked,
            blockedReason,
            missingPriorInsts,
          };
        });

        if (controller.signal.aborted) return;

        const activeEligibleStudents = eligibleStudents.filter(isStudentActive);
        setBulkStudents(activeEligibleStudents);
        setSelectedBulkStudents(activeEligibleStudents.filter(s => !s.isBlocked).map(s => s.id));

        if (eligibleStudents.length > 0 && generateForm.month) {
          const [selYear, selMonth] = generateForm.month.split('-').map(Number);
          const mNameMatch = new Date(selYear, selMonth - 1, 1).toLocaleString('default', { month: 'long' });
          const mSession = (selMonth >= 4) ? `${selYear}-${selYear + 1}` : `${selYear - 1}-${selYear}`;

          const firstWithInst = eligibleStudents.find(s => 
            (s.feeInstallments || []).some(inst => 
              (inst.month === mNameMatch && (inst.session === mSession || !inst.session) && (inst.dueDate ? new Date(inst.dueDate).getFullYear() === selYear : true)) || inst.month === generateForm.month
            )
          );

          if (firstWithInst) {
            const matchingInst = firstWithInst.feeInstallments.find(inst =>
              (inst.month === mNameMatch && (inst.session === mSession || !inst.session) && (inst.dueDate ? new Date(inst.dueDate).getFullYear() === selYear : true)) || inst.month === generateForm.month
            );
            if (matchingInst?.dueDate) {
              setBulkDueDate(new Date(matchingInst.dueDate));
            } else {
              const d = new Date();
              d.setDate(d.getDate() + (Number(defaultDueDays) || 10));
              setBulkDueDate(d);
            }
          } else {
            const d = new Date();
            d.setDate(d.getDate() + (Number(defaultDueDays) || 10));
            setBulkDueDate(d);
          }
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        console.error("Failed to fetch bulk students:", error);
      } finally {
        if (!controller.signal.aborted) {
          setIsFetchingBulkStudents(false);
        }
      }
    };

    fetchBulkStudentsData();

    return () => {
      controller.abort();
    };
  }, [generateDialogOpen, generateForm.month, generateForm.sessionId, generateForm.programId, generateForm.classId, generateForm.sectionId]);

  // Bulk Generate Challans Mutation
  const bulkGenerateChallansMutation = useMutation({
    mutationFn: bulkGenerateChallans,
    onSuccess: (data) => {
      setIsGenerating(false);
      queryClient.invalidateQueries({ queryKey: ['feeChallans'] });
      queryClient.invalidateQueries({ queryKey: ['extraChallans'] });
      queryClient.invalidateQueries({ queryKey: ['installmentPlans'] });
      queryClient.invalidateQueries({ queryKey: ['students'] });
      queryClient.invalidateQueries({ queryKey: ['installmentSummary'] });

      const results = Array.isArray(data) ? data : (data?.results || []);
      const createdCount = results.filter(r => r.status === 'CREATED').length;
      const blockedCount = results.filter(r => r.status === 'BLOCKED').length;
      const existsCount = results.filter(r => r.status === 'ALREADY_EXISTS').length;

      const mappedResults = results.map(r => {
        const studentInfo = bulkStudents.find(s => String(s.id || s._id) === String(r.studentId));
        const rawChallan = r.challan || {};
        const challanId = rawChallan.id || rawChallan._id;
        const challanNumber = r.challanNumber || rawChallan.challanNo || rawChallan.challanNumber || '';
        const studentObj = studentInfo || rawChallan.student || (rawChallan.studentId && typeof rawChallan.studentId === 'object' ? rawChallan.studentId : null);
        const studentFullName = r.studentName || (studentInfo ? `${studentInfo.fName || ''} ${studentInfo.lName || ''}`.trim() : rawChallan.studentName) || `Student #${r.studentId}`;
        const fatherFullName = studentInfo?.fatherOrguardian || studentInfo?.fatherName || rawChallan.fatherName || '';
        const rollNum = studentInfo?.rollNumber || studentInfo?.admissionNo || rawChallan.rollNumber || '';
        const studentClass = studentInfo?.classId || studentInfo?.class || rawChallan.studentClass || rawChallan.classId;
        const studentProgram = studentInfo?.programId || studentInfo?.program || rawChallan.studentProgram || rawChallan.programId;
        const studentSection = studentInfo?.sectionId || studentInfo?.section || rawChallan.studentSection || rawChallan.sectionId;

        const challanObj = {
          ...rawChallan,
          id: challanId,
          _id: challanId,
          challanNumber,
          challanNo: challanNumber,
          student: studentObj,
          studentId: studentObj,
          studentName: studentFullName,
          fatherName: fatherFullName,
          rollNumber: rollNum,
          rollNo: rollNum,
          studentClass,
          studentProgram,
          studentSection,
        };

        return {
          studentId: r.studentId,
          studentName: studentFullName,
          status: r.status,
          reason: formatUserFriendlyErrorMessage(r.reason || r.error || r.message || ''),
          challanNumber,
          challan: challanObj,
        };
      });

      setGenerateResults(mappedResults);

      if (blockedCount > 0) {
        toast({
          title: `${createdCount} challan(s) generated`,
          description: `${blockedCount} blocked/failed. See details below.`,
          variant: "destructive",
        });
      } else if (existsCount > 0 && createdCount === 0) {
        toast({ title: "Challans already generated", description: "Selected installments already have challans." });
      } else if (createdCount > 0) {
        toast({ title: `${createdCount} challan(s) generated successfully` });
      } else {
        toast({ title: "No new challans were generated" });
      }
    },
    onError: (error) => {
      setIsGenerating(false);
      toast({ title: formatUserFriendlyErrorMessage(error.message) || "Generation failed", variant: "destructive" });
    },
  });

  // Edit Challan Form State
  const [challanForm, setChallanForm] = useState({
    studentId: "",
    amount: "",
    dueDate: null,
    fineAmount: 0,
    remarks: "",
    installmentNumber: "",
    selectedHeads: [],
    isArrearsPayment: false,
    arrearsInstallments: 1,
    arrearsAmount: "",
    arrearsSelections: [],
    isOtherEnabled: false,
    otherAmount: "0",
    customHeads: [],
    discount: 0,
  });
  const [genStudentPlan, setGenStudentPlan] = useState([]);

  // Update Challan Mutation
  const updateChallanMutation = useMutation({
    mutationFn: ({ id, data }) => editFeeChallanV2(id, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['feeChallans'] });
      queryClient.invalidateQueries({ queryKey: ['extraChallans'] });
      queryClient.invalidateQueries({ queryKey: ['installmentPlans'] });
      queryClient.invalidateQueries({ queryKey: ['students'] });
      toast({ title: "Challan updated successfully" });
      queryClient.invalidateQueries({ queryKey: ['studentFeeHistory'] });
      queryClient.invalidateQueries({ queryKey: ['studentFees'] });
      setChallanOpen(false);
      setEditingChallan(null);
    },
    onError: (error) => toast({ title: "Challan not updated", description: error.message || "Failed to update challan", variant: "destructive" }),
  });

  // Delete Challan Mutation
  const deleteChallanMutation = useMutation({
    mutationFn: deleteFeeChallan,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['feeChallans'] });
      queryClient.invalidateQueries({ queryKey: ['extraChallans'] });
      queryClient.invalidateQueries({ queryKey: ['studentFeeHistory'] });
      queryClient.invalidateQueries({ queryKey: ['installmentSummary'] });
      queryClient.invalidateQueries({ queryKey: ['newFeeReportSummary'] });
      queryClient.invalidateQueries({ queryKey: ['feeCollectionSummary'] });
      queryClient.invalidateQueries({ queryKey: ['wallets'] });
      queryClient.invalidateQueries({ queryKey: ['walletHistory'] });
      queryClient.invalidateQueries({ queryKey: ['walletTuitionLogs'] });
      queryClient.invalidateQueries({ queryKey: ['installmentPlans'] });
      queryClient.invalidateQueries({ queryKey: ['students'] });
      toast({ title: "Challan deleted successfully" });
      setDeleteDialogOpen(false);
    },
    onError: (error) => toast({ title: error.message || "Failed to delete challan", variant: "destructive" }),
  });

  // Print Single Installment Challan
  const printInstallmentChallan = async (challanId, fallbackChallan = null) => {
    let challan = fallbackChallan || feeChallans.find(c => c.id === challanId);
    if (!challan) return;
    challan = { ...challan, lateFeeRatePerDay: challan.lateFeeRatePerDay || challan.installment?.lateFeeRatePerDay || lateFeeRatePerDay };

    setPrintingChallanId(`installment-${challanId}`);
    const printWindow = window.open('', '_blank');
    if (!printWindow) {
      toast({ title: "Pop-up blocked", description: "Please allow pop-ups to print challans.", variant: "destructive" });
      setPrintingChallanId(null);
      return;
    }

    try {
      const tpl = installmentTemplate || await getDefaultFeeChallanTemplate("INSTALLMENT");
      const baseHtml = generateChallanHtml(
        challan,
        tpl?.htmlContent || getCachedTemplate("INSTALLMENT"),
        { lateFeeRatePerDay, classes, programs, feeHeads, feeChallans, academicSessions }
      );
      const resolvedHtml = applyPaidChallanPrintTreatment(baseHtml, challan, feeChallans);

      if (!htmlIncludesChallanNumber(resolvedHtml, challan.challanNumber)) {
        toast({
          title: "Print data mismatch",
          description: "The print view did not match the selected challan. Please refresh and try again.",
          variant: "destructive",
        });
        printWindow.close?.();
        return;
      }

      await openManagedPrintWindow({
        html: resolvedHtml,
        title: "Challan #" + (challan.challanNumber || ""),
        toast,
        printWindow,
      });
    } catch (error) {
      console.error("Print failed:", error);
      toast({ title: "Print error", description: "Failed to generate print view.", variant: "destructive" });
      printWindow.close?.();
    } finally {
      setPrintingChallanId(null);
    }
  };

  // Bulk Print Selected Generated Challans
  const handleBulkPrintSelected = async () => {
    if (selectedChallanIds.length === 0) {
      toast({
        title: "No Challans Selected",
        description: "Please select at least one challan to print.",
        variant: "destructive",
      });
      return;
    }

    const challansToPrint = feeChallans.filter((c) =>
      selectedChallanIds.includes(extractId(c.id || c._id))
    );
    if (challansToPrint.length === 0) {
      toast({
        title: "No Matching Challans",
        description: "Selected challans were not found on this view.",
        variant: "destructive",
      });
      return;
    }

    setIsBulkPrintingSelected(true);
    try {
      const tpl = installmentTemplate || await getDefaultFeeChallanTemplate("INSTALLMENT");
      const tplHtml = tpl?.htmlContent || getCachedTemplate("INSTALLMENT");

      await renderAndPrintChallans({
        title: `Fee Challans (${challansToPrint.length})`,
        toast,
        renderers: challansToPrint.map((challan) => () => {
          const challanWithRate = {
            ...challan,
            lateFeeRatePerDay:
              challan.lateFeeRatePerDay ||
              challan.installment?.lateFeeRatePerDay ||
              lateFeeRatePerDay,
          };
          const normalized = normalizeChallan(challanWithRate);
          const baseHtml = generateChallanHtml(
            normalized,
            tplHtml,
            { lateFeeRatePerDay, classes, programs, feeHeads, feeChallans, academicSessions }
          );
          return applyPaidChallanPrintTreatment(baseHtml, normalized, feeChallans);
        }),
      });
    } catch (error) {
      console.error("Bulk print error:", error);
      toast({
        title: "Print error",
        description: error.message || "Failed to generate print view.",
        variant: "destructive",
      });
    } finally {
      setIsBulkPrintingSelected(false);
    }
  };

  // Print Generated Challan
  const printGeneratedChallan = async (result) => {
    const challanId = result?.challan?.id || result?.challan?._id || result?.challanNumber;
    if (!challanId) return;
    const key = result.challan?.id || result.challan?._id || result.studentId;
    const printWindow = window.open('', '_blank');
    if (!printWindow) {
      toast({ title: "Pop-up blocked", description: "Please allow pop-ups to print challans.", variant: "destructive" });
      return;
    }

    setGeneratedPrintingKey(key);
    try {
      const studentInfo = bulkStudents.find(s => String(s.id || s._id) === String(result.studentId));
      const challanWithStudent = {
        ...result.challan,
        id: challanId,
        _id: challanId,
        student: result.challan?.student || studentInfo,
        studentName: result.challan?.studentName || result.studentName || (studentInfo ? `${studentInfo.fName || ''} ${studentInfo.lName || ''}`.trim() : ''),
        fatherName: result.challan?.fatherName || studentInfo?.fatherOrguardian || '',
        rollNumber: result.challan?.rollNumber || studentInfo?.rollNumber || studentInfo?.admissionNo || '',
        studentClass: result.challan?.studentClass || studentInfo?.classId || studentInfo?.class,
        studentProgram: result.challan?.studentProgram || studentInfo?.programId || studentInfo?.program,
        studentSection: result.challan?.studentSection || studentInfo?.sectionId || studentInfo?.section,
        lateFeeRatePerDay: result.challan?.lateFeeRatePerDay || lateFeeRatePerDay,
        advanceApplied: result.challan?.advanceApplied ?? result.advanceApplied,
        advanceFromChallanNo: result.challan?.advanceFromChallanNo ?? result.advanceFromChallanNo,
        advanceFromMonth: result.challan?.advanceFromMonth ?? result.advanceFromMonth,
        advanceAllocations: result.challan?.advanceAllocations ?? result.advanceAllocations,
      };
      const normalized = normalizeChallan(challanWithStudent);
      const tpl = installmentTemplate || await getDefaultFeeChallanTemplate("INSTALLMENT");
      const baseHtml = generateChallanHtml(
        normalized,
        tpl?.htmlContent || getCachedTemplate("INSTALLMENT"),
        { lateFeeRatePerDay, classes, programs, feeHeads, feeChallans, academicSessions }
      );
      const html = applyPaidChallanPrintTreatment(baseHtml, normalized);
      await openManagedPrintWindow({ html, title: "Challan #" + (result.challanNumber || result.challan?.challanNumber || result.challan?.challanNo || ""), toast, printWindow });
    } catch (error) {
      toast({ title: "Print error", description: "Failed to generate print view.", variant: "destructive" });
      printWindow.close?.();
    } finally {
      setGeneratedPrintingKey("");
    }
  };

  const printGeneratedChallans = async (created = []) => {
    const printable = created.filter(r => r?.challan && (r.challan.id || r.challan._id || r.challanNumber));
    if (printable.length === 0) return;

    setGeneratedPrintingKey("all");
    try {
      const tpl = installmentTemplate || await getDefaultFeeChallanTemplate("INSTALLMENT");
      const tplHtml = tpl?.htmlContent || getCachedTemplate("INSTALLMENT");
      await renderAndPrintChallans({
        title: "Generated Challans",
        toast,
        renderers: printable.map(r => () => {
          const studentInfo = bulkStudents.find(s => String(s.id || s._id) === String(r.studentId));
          const challanId = r.challan.id || r.challan._id || r.challanNumber;
          const challanWithStudent = {
            ...r.challan,
            id: challanId,
            _id: challanId,
            student: r.challan?.student || studentInfo,
            studentName: r.challan?.studentName || r.studentName || (studentInfo ? `${studentInfo.fName || ''} ${studentInfo.lName || ''}`.trim() : ''),
            fatherName: r.challan?.fatherName || studentInfo?.fatherOrguardian || '',
            rollNumber: r.challan?.rollNumber || studentInfo?.rollNumber || studentInfo?.admissionNo || '',
            studentClass: r.challan?.studentClass || studentInfo?.classId || studentInfo?.class,
            studentProgram: r.challan?.studentProgram || studentInfo?.programId || studentInfo?.program,
            studentSection: r.challan?.studentSection || studentInfo?.sectionId || studentInfo?.section,
            lateFeeRatePerDay: r.challan?.lateFeeRatePerDay || lateFeeRatePerDay,
            advanceApplied: r.challan?.advanceApplied ?? r.advanceApplied,
            advanceFromChallanNo: r.challan?.advanceFromChallanNo ?? r.advanceFromChallanNo,
            advanceFromMonth: r.challan?.advanceFromMonth ?? r.advanceFromMonth,
            advanceAllocations: r.challan?.advanceAllocations ?? r.advanceAllocations,
          };
          const normalized = normalizeChallan(challanWithStudent);
          const baseHtml = generateChallanHtml(
            normalized,
            tplHtml,
            { lateFeeRatePerDay, classes, programs, feeHeads, feeChallans, academicSessions }
          );
          return applyPaidChallanPrintTreatment(baseHtml, normalized);
        }),
      });
    } catch (error) {
      toast({ title: "Print error", description: "Failed to generate print view.", variant: "destructive" });
    } finally {
      setGeneratedPrintingKey("");
    }
  };

  // Bulk Print Dialog State
  const [bulkPrintFilters, setBulkPrintFilters] = useState({
    programId: "all",
    classId: "all",
    sectionId: "all",
    sessionId: activeSessionId,
    month: format(new Date(), "yyyy-MM"),
  });
  const [bulkPrinting, setBulkPrinting] = useState(false);
  const [bulkPreviewPrinting, setBulkPreviewPrinting] = useState(false);
  const [bulkChallansList, setBulkChallansList] = useState([]);
  const [bulkPreviewContent, setBulkPreviewContent] = useState("");

  const handleBulkPrint = async () => {
    try {
      setBulkPrinting(true);
      const [year, month] = bulkPrintFilters.month.split('-');
      const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
      const targetMonth = monthNames[parseInt(month) - 1];

      const response = await getBulkChallans({
        programId: bulkPrintFilters.programId === "all" ? "" : bulkPrintFilters.programId,
        classId: bulkPrintFilters.classId === "all" ? "" : bulkPrintFilters.classId,
        sectionId: bulkPrintFilters.sectionId === "all" ? "" : bulkPrintFilters.sectionId,
        month: targetMonth,
        year: year,
      });

      const challans = response || [];
      if (challans.length === 0) {
        toast({ title: "No challans found", description: "No challans match the selected filters for this month.", variant: "destructive" });
        return;
      }

      const hasNewSchema = challans.some(c => c.snapshotTotalDue != null || c.installmentId != null);

      if (hasNewSchema) {
        const normalizedChallans = challans.map(normalizeChallan);
        await renderAndPrintChallans({
          title: "Monthly Challans",
          toast,
          renderers: normalizedChallans.map(challan => () => {
            const html = generateChallanHtml(challan, null, { lateFeeRatePerDay, classes, programs, feeHeads, feeChallans, academicSessions });
            return applyPaidChallanPrintTreatment(html, challan);
          }),
        });
        setBulkPrintOpen(false);
        return;
      }

      const template = await getDefaultFeeChallanTemplate("INSTALLMENT");
      if (!template || !template.htmlContent) {
        toast({ title: "Template Missing", description: "No default challan template found.", variant: "destructive" });
        return;
      }

      let previewHtml = "";
      const previewLimit = 5;
      const previewChallans = challans.slice(0, previewLimit);

      previewChallans.forEach((challan) => {
        const challanHtml = generateChallanHtml(challan, template.htmlContent, { lateFeeRatePerDay, classes, programs, feeHeads, feeChallans, academicSessions });
        previewHtml += `
          <div class="bulk-challan-item" style="margin-bottom: 40px; border-bottom: 2px dashed #e2e8f0; padding-bottom: 40px;">
            ${challanHtml}
          </div>
        `;
      });

      setBulkChallansList(challans);
      setBulkPreviewContent(previewHtml);
      setBulkPrintOpen(false);
      setBulkPreviewOpen(true);
    } catch (error) {
      console.error(error);
      toast({ title: "Error", description: "Failed to process bulk print request.", variant: "destructive" });
    } finally {
      setBulkPrinting(false);
    }
  };

  const finalizeBulkPrint = async () => {
    try {
      setBulkPreviewPrinting(true);
      const template = await getDefaultFeeChallanTemplate("INSTALLMENT");
      if (!template || !template.htmlContent) {
        toast({ title: "Template Missing", description: "No default challan template found.", variant: "destructive" });
        return;
      }

      await renderAndPrintChallans({
        title: "All Challans",
        toast,
        renderers: bulkChallansList.map((challan) => () => {
          const html = generateChallanHtml(challan, template.htmlContent, { lateFeeRatePerDay, classes, programs, feeHeads, feeChallans, academicSessions });
          return applyPaidChallanPrintTreatment(html, challan);
        }),
      });

      setBulkPreviewOpen(false);
    } catch (error) {
      console.error(error);
      toast({ title: "Print Failed", description: "Could not generate full print document.", variant: "destructive" });
    } finally {
      setBulkPreviewPrinting(false);
    }
  };

  const handleEditChallan = async (challan) => {
    setEditingChallan(challan);
    let fetchedPlan = [];
    const effectiveStudentId = extractId(challan.studentId || challan.student?._id || challan.student);
    try {
      if (effectiveStudentId) {
        const results = await getInstallmentPlans({ studentId: effectiveStudentId });
        fetchedPlan = results[0]?.feeInstallments || [];
        setGenStudentPlan(fetchedPlan);
      }
    } catch (error) { console.error("Failed to fetch plan for edit:", error); }

    const rawCandidateHeads = [];
    const addCandidateHeads = (arr) => {
      if (!arr) return;
      let parsed = arr;
      if (typeof arr === "string") {
        try { parsed = JSON.parse(arr); } catch (e) { parsed = []; }
      }
      if (Array.isArray(parsed)) {
        parsed.forEach(item => {
          if (item) rawCandidateHeads.push(item);
        });
      }
    };

    const candidateSource = (Array.isArray(challan.challanHeads) && challan.challanHeads.length > 0)
      ? challan.challanHeads
      : (Array.isArray(challan.heads) && challan.heads.length > 0)
        ? challan.heads
        : (Array.isArray(challan.selectedHeads) && challan.selectedHeads.length > 0)
          ? challan.selectedHeads
          : (Array.isArray(challan.installment?.challanHeads) && challan.installment.challanHeads.length > 0)
            ? challan.installment.challanHeads
            : (Array.isArray(challan.installment?.heads) && challan.installment.heads.length > 0)
              ? challan.installment.heads
              : (Array.isArray(challan.installment?.selectedHeads) && challan.installment.selectedHeads.length > 0)
                ? challan.installment.selectedHeads
                : [];
    addCandidateHeads(candidateSource);

    if (rawCandidateHeads.length === 0 && Array.isArray(fetchedPlan)) {
      const matchingInst = fetchedPlan.find(inst =>
        (challan.installmentId && extractId(inst._id || inst.id) === extractId(challan.installmentId)) ||
        (challan.installmentNumber && Number(inst.installmentNumber) === Number(challan.installmentNumber)) ||
        (challan.month && inst.month && String(challan.month).trim().toLowerCase() === String(inst.month).trim().toLowerCase())
      );
      if (matchingInst) {
        const instSource = (Array.isArray(matchingInst.challanHeads) && matchingInst.challanHeads.length > 0)
          ? matchingInst.challanHeads
          : (Array.isArray(matchingInst.heads) && matchingInst.heads.length > 0)
            ? matchingInst.heads
            : (Array.isArray(matchingInst.selectedHeads) && matchingInst.selectedHeads.length > 0)
              ? matchingInst.selectedHeads
              : [];
        addCandidateHeads(instSource);
      }
    }

    const nonTuitionCatalogHeads = (feeHeads || []).filter(h => !h.isTuition);
    const matchedHeadIds = new Set();
    const customHeadsList = [];

    rawCandidateHeads.forEach(item => {
      if (!item) return;
      const itemId = typeof item === 'object' ? extractId(item.id || item._id || item.headId) : extractId(item);
      const itemName = typeof item === 'object' ? (item.headName || item.name) : null;
      const catalogMatch = nonTuitionCatalogHeads.find(h =>
        (itemId && extractId(h.id || h._id) === itemId) ||
        (itemName && String(h.name).trim().toLowerCase() === String(itemName).trim().toLowerCase())
      );

      if (catalogMatch) {
        matchedHeadIds.add(extractId(catalogMatch.id || catalogMatch._id));
      } else if (typeof item === 'object' && item.name && item.amount) {
        const isAbsentee = /^absentee fine/i.test(item.name);
        if (!isAbsentee) {
          customHeadsList.push({ name: item.name, amount: Number(item.amount) || 0 });
        }
      }
    });

    let foundOtherHead = null;
    if (customHeadsList.length === 1) {
      foundOtherHead = {
        name: customHeadsList[0].name || 'Other',
        amount: customHeadsList[0].amount || 0
      };
    } else if (customHeadsList.length > 1) {
      const totalCustom = customHeadsList.reduce((sum, h) => sum + (Number(h.amount) || 0), 0);
      const uniqueNames = Array.from(new Set(customHeadsList.map(h => h.name?.trim()).filter(Boolean)));
      foundOtherHead = {
        name: uniqueNames.join(', ') || 'Other',
        amount: totalCustom
      };
    }

    const selectedHeadIds = Array.from(matchedHeadIds);

    setChallanForm({
      studentId: effectiveStudentId,
      amount: (challan.basePayable || challan.snapshotBaseAmount || challan.amount || 0).toString(),
      dueDate: challan.dueDate ? new Date(challan.dueDate) : null,
      remarks: challan.remarks || "",
      installmentNumber: (challan.installmentNumber || 0).toString(),
      arrearsAmount: (challan.arrearsAmount || challan.snapshotArrearsAmount || 0).toString(),
      arrearsSelections: [],
      isOtherEnabled: !!foundOtherHead,
      otherName: foundOtherHead?.name || "Other",
      otherAmount: foundOtherHead ? String(foundOtherHead.amount || 0) : "0",
      selectedHeads: selectedHeadIds,
      fineAmount: (challan.lateFeeAmount || challan.snapshotLateFee || challan.lateFeeFine || challan.fineAmount || 0).toString(),
      discount: Math.abs(challan.discountAmount || challan.discount || 0),
      originalDiscount: Math.abs(challan.discountAmount || challan.discount || 0),
      discountReason: "",
      originalOther: foundOtherHead,
      originalCustomHeads: customHeadsList,
    });
    setChallanOpen(true);
  };

  // Heads the edit form stands for. Heads already on the challan keep the amount they were billed at;
  // custom heads the form shows merged as "Other" are sent back one by one when "Other" was not changed.
  const buildEditHeads = () => {
    const selectedHeadIds = (challanForm.selectedHeads || []).map(extractId);
    const onChallan = Array.isArray(editingChallan?.challanHeads) ? editingChallan.challanHeads.filter(Boolean) : [];
    const sameName = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
    const heads = (feeHeads || [])
      .filter(h => !h.isTuition && selectedHeadIds.includes(extractId(h.id || h._id)))
      .map(h => {
        const hid = extractId(h.id || h._id);
        const byId = onChallan.find(x => x.headId && extractId(x.headId) === hid);
        const byName = !byId ? onChallan.find(x => !x.headId && sameName(x.name, h.name)) : null;
        const existing = byId || byName;
        return {
          ...(byName ? {} : { headId: hid }),
          name: h.name,
          amount: Math.round(Number(existing ? existing.amount : h.amount) || 0),
          category: byName ? 'custom' : (h.type || 'monthly'),
          isCustom: Boolean(byName),
        };
      });

    if (challanForm.isOtherEnabled && Math.round(parseFloat(challanForm.otherAmount) || 0) > 0) {
      const orig = challanForm.originalOther;
      const otherAmount = Math.round(parseFloat(challanForm.otherAmount) || 0);
      const unchanged = orig && sameName(challanForm.otherName, orig.name) && otherAmount === Math.round(Number(orig.amount) || 0);
      if (unchanged && (challanForm.originalCustomHeads || []).length > 0) {
        challanForm.originalCustomHeads.forEach(h => heads.push({ name: h.name, amount: Math.round(Number(h.amount) || 0), category: 'custom', isCustom: true }));
      } else {
        heads.push({ name: challanForm.otherName?.trim() || 'Other', amount: otherAmount, category: 'custom', isCustom: true });
      }
    }

    // The automatic absentee fine is not shown in the form; keep it
    onChallan.filter(h => /^absentee fine/i.test(h.name || '')).forEach(h => {
      heads.push({ name: h.name, amount: Math.round(Number(h.amount) || 0), category: 'custom', isCustom: true });
    });
    return heads;
  };

  const handleSubmitChallan = () => {
    if (!editingChallan) return;
    if (!isEditableChallan(editingChallan)) {
      toast({ title: "Paid, settled, superseded and void challans cannot be edited", variant: "destructive" });
      return;
    }
    if (!challanForm.dueDate) {
      toast({ title: "Pick a due date", variant: "destructive" });
      return;
    }
    const discountValue = Math.round(Number(challanForm.discount) || 0);
    const discountChanged = discountValue !== Math.round(Number(challanForm.originalDiscount) || 0);
    if (discountChanged) {
      if (discountValue < 0 || !Number.isFinite(Number(challanForm.discount))) {
        toast({ title: "Enter a valid discount", variant: "destructive" });
        return;
      }
      if (discountValue > Math.round(parseFloat(challanForm.amount) || 0)) {
        toast({ title: "Discount cannot be more than the tuition fee", variant: "destructive" });
        return;
      }
      if (!String(challanForm.discountReason || '').trim()) {
        toast({ title: "Enter a reason for the discount change", variant: "destructive" });
        return;
      }
    }
    // Amounts are checked on the server: a head cannot go below what is already paid on it,
    // and the discount cannot exceed the unpaid tuition
    updateChallanMutation.mutate({
      id: editingChallan.id || editingChallan._id,
      data: {
        challanHeads: buildEditHeads(),
        dueDate: format(challanForm.dueDate, "yyyy-MM-dd"),
        remarks: challanForm.remarks,
        updatedAt: editingChallan.updatedAt,
        ...(discountChanged ? { discountAmount: discountValue, discountReason: challanForm.discountReason.trim() } : {}),
      },
    });
  };

  return (
    <div className="space-y-6">
      <Card className="shadow-soft">
        <CardHeader>
          <div className="flex items-center justify-between">
            <CardTitle>Fee Challans</CardTitle>
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            {/* Search */}
            <Input
              placeholder="Challan #, name, father name, roll..."
              value={challanSearch}
              onChange={(e) => { setChallanSearch(e.target.value); setPage(1); }}
              className="w-full sm:w-[220px] h-9 text-xs"
            />

            {/* Program Filter */}
            <Select
              value={selectedProgram}
              onValueChange={(v) => {
                setSelectedProgram(v);
                setSelectedClass("all");
                setSelectedSection("all");
                setPage(1);
              }}
            >
              <SelectTrigger className="w-full sm:w-[140px] h-9 text-xs">
                <SelectValue placeholder="All Programs" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Programs</SelectItem>
                {programs.map((p) => (
                  <SelectItem key={extractId(p)} value={extractId(p)}>
                    {p.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {/* Class Filter */}
            <Select
              value={selectedClass}
              onValueChange={(v) => {
                setSelectedClass(v);
                setSelectedSection("all");
                setPage(1);
              }}
            >
              <SelectTrigger className="w-full sm:w-[130px] h-9 text-xs">
                <SelectValue placeholder="All Classes" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Classes</SelectItem>
                {filterAvailableClasses.map((c) => (
                  <SelectItem key={extractId(c)} value={extractId(c)}>
                    {c.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {/* Section Filter (if applicable by allowSections in class) */}
            <Select
              value={selectedSection}
              disabled={!isTableClassSelected || !allowSectionsForTableClass}
              onValueChange={(v) => {
                setSelectedSection(v);
                setPage(1);
              }}
            >
              <SelectTrigger className="w-full sm:w-[130px] h-9 text-xs disabled:opacity-50 disabled:cursor-not-allowed">
                <SelectValue
                  placeholder={
                    !isTableClassSelected
                      ? "All Sections"
                      : !allowSectionsForTableClass
                      ? "N/A for class"
                      : "All Sections"
                  }
                />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Sections</SelectItem>
                {filterAvailableSections.map((s) => (
                  <SelectItem key={extractId(s)} value={extractId(s)}>
                    {s.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {/* Filter icon popover */}
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  className={`h-9 gap-1.5 ${
                    (challanFilter.length > 0 || challanSessionFilter !== activeSessionId || selectedProgram !== "all" || selectedClass !== "all" || selectedSection !== "all" || selectedInstallment !== "all" || selectedMonth || includeInactiveStudents)
                      ? "border-primary text-primary"
                      : ""
                  }`}
                >
                  <SlidersHorizontal className="w-4 h-4" />
                  Filters
                  {(challanFilter.length > 0 || challanSessionFilter !== activeSessionId || selectedProgram !== "all" || selectedClass !== "all" || selectedSection !== "all" || selectedInstallment !== "all" || selectedMonth || includeInactiveStudents) && (
                    <span className="ml-0.5 bg-primary text-primary-foreground rounded-full text-[10px] w-4 h-4 flex items-center justify-center font-bold">
                      {[
                        challanFilter.length > 0 ? 1 : 0,
                        challanSessionFilter !== activeSessionId ? 1 : 0,
                        selectedProgram !== "all" ? 1 : 0,
                        selectedClass !== "all" ? 1 : 0,
                        selectedSection !== "all" ? 1 : 0,
                        selectedInstallment !== "all" ? 1 : 0,
                        selectedMonth ? 1 : 0,
                        includeInactiveStudents ? 1 : 0,
                      ].reduce((a, b) => a + b, 0)}
                    </span>
                  )}
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-[280px] p-4 max-h-[80vh] overflow-y-auto" align="start" side="bottom" sideOffset={4}>
                <div className="space-y-4">
                  <p className="text-sm font-semibold text-foreground">Filters</p>

                  {/* Program */}
                  <div className="space-y-1.5">
                    <Label className="text-xs text-muted-foreground uppercase tracking-wide">Program</Label>
                    <Select
                      value={selectedProgram}
                      onValueChange={(v) => {
                        setSelectedProgram(v);
                        setSelectedClass("all");
                        setSelectedSection("all");
                        setPage(1);
                      }}
                    >
                      <SelectTrigger className="h-8 text-sm">
                        <SelectValue placeholder="All Programs" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All Programs</SelectItem>
                        {programs.map((p) => (
                          <SelectItem key={extractId(p)} value={extractId(p)}>
                            {p.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  {/* Class */}
                  <div className="space-y-1.5">
                    <Label className="text-xs text-muted-foreground uppercase tracking-wide">Class</Label>
                    <Select
                      value={selectedClass}
                      onValueChange={(v) => {
                        setSelectedClass(v);
                        setSelectedSection("all");
                        setPage(1);
                      }}
                    >
                      <SelectTrigger className="h-8 text-sm">
                        <SelectValue placeholder="All Classes" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All Classes</SelectItem>
                        {filterAvailableClasses.map((c) => (
                          <SelectItem key={extractId(c)} value={extractId(c)}>
                            {c.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  {/* Section */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <Label className="text-xs text-muted-foreground uppercase tracking-wide">Section</Label>
                      {isTableClassSelected && !allowSectionsForTableClass && (
                        <span className="text-[10px] text-amber-600 font-medium">N/A for class</span>
                      )}
                    </div>
                    <Select
                      value={selectedSection}
                      disabled={!isTableClassSelected || !allowSectionsForTableClass}
                      onValueChange={(v) => {
                        setSelectedSection(v);
                        setPage(1);
                      }}
                    >
                      <SelectTrigger className="h-8 text-sm disabled:opacity-50 disabled:cursor-not-allowed">
                        <SelectValue
                          placeholder={
                            !isTableClassSelected
                              ? "All Sections"
                              : !allowSectionsForTableClass
                              ? "N/A for class"
                              : "All Sections"
                          }
                        />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All Sections</SelectItem>
                        {filterAvailableSections.map((s) => (
                          <SelectItem key={extractId(s)} value={extractId(s)}>
                            {s.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  {/* Status */}
                  <div className="space-y-1.5">
                    <Label className="text-xs text-muted-foreground uppercase tracking-wide">Status</Label>
                    <div className="grid grid-cols-2 gap-1">
                      {[
                        { value: "pending", label: "Pending" },
                        { value: "partial", label: "Partial" },
                        { value: "paid", label: "Paid" },
                        { value: "overdue", label: "Overdue" },
                        { value: "void", label: "Voided" },
                        { value: "superseded", label: "Superseded" },
                        { value: "settled", label: "Settled" },
                      ].map(({ value, label }) => (
                        <label key={value} className="flex items-center gap-2 px-2 py-1.5 rounded hover:bg-muted cursor-pointer text-sm">
                          <input
                            type="checkbox"
                            className="h-3.5 w-3.5 rounded border-input accent-primary"
                            checked={challanFilter.includes(value)}
                            onChange={(e) => {
                              setChallanFilter(prev =>
                                e.target.checked ? [...prev, value] : prev.filter(v => v !== value)
                              );
                              setPage(1);
                            }}
                          />
                          {label}
                        </label>
                      ))}
                    </div>
                  </div>

                  {/* Session */}
                  <div className="space-y-1.5">
                    <Label className="text-xs text-muted-foreground uppercase tracking-wide">Session</Label>
                    <Select value={challanSessionFilter} onValueChange={(v) => { setChallanSessionFilter(v); setPage(1); }}>
                      <SelectTrigger className="h-8 text-sm">
                        <SelectValue placeholder="All Sessions" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All Sessions</SelectItem>
                        {academicSessions.map(s => (
                          <SelectItem key={s.id} value={s.id.toString()}>
                            {s.name}{s.isActive ? " (Active)" : ""}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  {/* Installment */}
                  <div className="space-y-1.5">
                    <Label className="text-xs text-muted-foreground uppercase tracking-wide">Installment</Label>
                    <Select value={selectedInstallment} onValueChange={(v) => { setSelectedInstallment(v); setPage(1); }}>
                      <SelectTrigger className="h-8 text-sm">
                        <SelectValue placeholder="All Installments" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All Installments</SelectItem>
                        {Array.from({ length: Math.max(...feeStructures.map(s => s.installments || 0), 12) }, (_, i) => i + 1).map(num => (
                          <SelectItem key={num} value={num.toString()}>Installment #{num}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  {/* Month */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <Label className="text-xs text-muted-foreground uppercase tracking-wide">Month</Label>
                      {selectedMonth && (
                        <button
                          type="button"
                          onClick={() => { setSelectedMonth(""); setPage(1); }}
                          className="text-[10px] text-muted-foreground hover:text-foreground"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                    <MonthPicker
                      value={selectedMonth}
                      onChange={(val) => { setSelectedMonth(val); setPage(1); }}
                      className="h-8 text-xs"
                      placeholder="All Months"
                    />
                  </div>

                  {/* Inactive Students Toggle */}
                  <label className="flex items-center gap-2 px-1 py-1 rounded hover:bg-muted cursor-pointer text-xs text-foreground select-none">
                    <input
                      type="checkbox"
                      className="h-3.5 w-3.5 rounded border-input accent-primary"
                      checked={includeInactiveStudents}
                      onChange={(e) => { setIncludeInactiveStudents(e.target.checked); setPage(1); }}
                    />
                    Include inactive students (historical)
                  </label>

                  {/* Reset */}
                  <Button
                    variant="ghost"
                    size="sm"
                    className="w-full h-8 text-muted-foreground text-xs"
                    onClick={() => {
                      setChallanSearch("");
                      setChallanFilter([]);
                      setChallanSessionFilter(activeSessionId);
                      setSelectedProgram("all");
                      setSelectedClass("all");
                      setSelectedSection("all");
                      setSelectedInstallment("all");
                      setSelectedMonth("");
                      setIncludeInactiveStudents(false);
                      setPage(1);
                    }}
                  >
                    <X className="w-3 h-3 mr-1" /> Reset all filters
                  </Button>
                </div>
              </PopoverContent>
            </Popover>

            {/* Active filter chips */}
            <div className="flex flex-wrap gap-1.5 flex-1">
              {includeInactiveStudents && (
                <span key="inactive" className="inline-flex items-center gap-1 bg-primary/10 text-primary text-xs px-2 py-0.5 rounded-full">
                  Including Inactive Students
                  <button onClick={() => { setIncludeInactiveStudents(false); setPage(1); }}>
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}
              {challanFilter.map(f => (
                <span key={f} className="inline-flex items-center gap-1 bg-primary/10 text-primary text-xs px-2 py-0.5 rounded-full">
                  {f.charAt(0).toUpperCase() + f.slice(1)}
                  <button onClick={() => { setChallanFilter(prev => prev.filter(v => v !== f)); setPage(1); }}>
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
              {challanSessionFilter !== activeSessionId && challanSessionFilter !== "all" && (
                <span key="sess" className="inline-flex items-center gap-1 bg-primary/10 text-primary text-xs px-2 py-0.5 rounded-full">
                  {academicSessions.find(s => s.id.toString() === challanSessionFilter)?.name || "Session"}
                  <button onClick={() => { setChallanSessionFilter(activeSessionId); setPage(1); }}>
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}
              {selectedProgram !== "all" && (
                <span key="prog" className="inline-flex items-center gap-1 bg-primary/10 text-primary text-xs px-2 py-0.5 rounded-full">
                  {programs.find(p => extractId(p) === selectedProgram)?.name || "Program"}
                  <button onClick={() => { setSelectedProgram("all"); setSelectedClass("all"); setSelectedSection("all"); setPage(1); }}>
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}
              {selectedClass !== "all" && (
                <span key="cls" className="inline-flex items-center gap-1 bg-primary/10 text-primary text-xs px-2 py-0.5 rounded-full">
                  {classes.find(c => extractId(c) === selectedClass)?.name || "Class"}
                  <button onClick={() => { setSelectedClass("all"); setSelectedSection("all"); setPage(1); }}>
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}
              {selectedSection !== "all" && (
                <span key="sec" className="inline-flex items-center gap-1 bg-primary/10 text-primary text-xs px-2 py-0.5 rounded-full">
                  {sections.find(s => extractId(s) === selectedSection)?.name || "Section"}
                  <button onClick={() => { setSelectedSection("all"); setPage(1); }}>
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}
              {selectedInstallment !== "all" && (
                <span key="inst" className="inline-flex items-center gap-1 bg-primary/10 text-primary text-xs px-2 py-0.5 rounded-full">
                  Inst #{selectedInstallment}
                  <button onClick={() => { setSelectedInstallment("all"); setPage(1); }}>
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}
              {selectedMonth && (
                <span key="m" className="inline-flex items-center gap-1 bg-primary/10 text-primary text-xs px-2 py-0.5 rounded-full">
                  {selectedMonth}
                  <button onClick={() => { setSelectedMonth(""); setPage(1); }}>
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}
            </div>


            {/* Bulk Print button for selected challans */}
            <Button
              variant={selectedChallanIds.length > 0 ? "default" : "outline"}
              size="sm"
              onClick={handleBulkPrintSelected}
              disabled={selectedChallanIds.length === 0 || isBulkPrintingSelected}
              className={cn(
                "h-9 gap-2 shrink-0 transition-all w-full sm:w-auto",
                selectedChallanIds.length > 0 && "bg-emerald-600 hover:bg-emerald-700 text-white font-medium"
              )}
              title={
                selectedChallanIds.length === 0
                  ? "Select one or more challans to print"
                  : `Print ${selectedChallanIds.length} selected challan(s)`
              }
            >
              {isBulkPrintingSelected ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Printer className="w-4 h-4" />
              )}
              <span>Print {selectedChallanIds.length > 0 ? `(${selectedChallanIds.length})` : ""}</span>
            </Button>

            {selectedChallanIds.length > 0 && (
              <span className="inline-flex items-center gap-1.5 bg-emerald-50 text-emerald-800 border border-emerald-200 text-xs px-2.5 py-1 rounded-md font-medium shrink-0">
                <span>{selectedChallanIds.length} selected</span>
                <button
                  type="button"
                  onClick={() => setSelectedChallanIds([])}
                  className="hover:text-emerald-950 ml-0.5"
                  title="Deselect all"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </span>
            )}

            {/* Generate button */}
            {canCreate && (
              <Button
                variant="default"
                size="sm"
                onClick={() => {
                  setGenerateResults(null);
                  setGenerateDialogOpen(true);
                }}
                className="h-9 gap-2 shrink-0 w-full sm:w-auto"
              >
                <Plus className="w-4 h-4" /> Generate Challans
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent>
          <div className="border rounded-lg overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/50 hover:bg-muted/50">
                  <TableHead className="py-2 px-2 sm:px-3 w-10 text-center">
                    <input
                      type="checkbox"
                      ref={selectAllRef}
                      aria-label="Select all challans on this page"
                      checked={isAllVisibleSelected}
                      disabled={feeChallans.length === 0}
                      onChange={(e) => handleSelectAll(e.target.checked)}
                      className="h-4 w-4 rounded border-input accent-primary cursor-pointer align-middle"
                    />
                  </TableHead>
                  <TableHead className="py-2 px-2 sm:px-3 text-xs font-semibold text-muted-foreground hidden sm:table-cell">Challan No</TableHead>
                  <TableHead className="py-2 px-2 sm:px-3 text-xs font-semibold text-muted-foreground">Student</TableHead>
                  <TableHead className="py-2 px-2 sm:px-3 text-xs font-semibold text-muted-foreground hidden md:table-cell">Installment</TableHead>
                  <TableHead className="py-2 px-2 sm:px-3 text-xs font-semibold text-muted-foreground hidden lg:table-cell">Base Payable</TableHead>
                  <TableHead className="py-2 px-2 sm:px-3 text-xs font-semibold text-muted-foreground hidden lg:table-cell">Arrears</TableHead>
                  <TableHead className="py-2 px-2 sm:px-3 text-xs font-semibold text-muted-foreground hidden xl:table-cell">Extra/Heads</TableHead>
                  <TableHead className="py-2 px-2 sm:px-3 text-xs font-semibold text-muted-foreground hidden xl:table-cell">Fine (Late Fee)</TableHead>
                  <TableHead className="py-2 px-2 sm:px-3 text-xs font-semibold text-foreground bg-slate-100 whitespace-nowrap min-w-[105px]">Total</TableHead>
                  <TableHead className="py-2 px-2 sm:px-3 text-xs font-semibold text-green-700 bg-green-50 hidden lg:table-cell">Paid Amount</TableHead>
                  <TableHead className="py-2 px-2 sm:px-3 text-xs font-semibold text-muted-foreground hidden md:table-cell">Due Date</TableHead>
                  <TableHead className="py-2 px-2 sm:px-3 text-xs font-semibold text-muted-foreground">Status</TableHead>
                  <TableHead className="py-2 px-2 sm:px-3 text-xs text-right font-semibold text-muted-foreground hidden md:table-cell">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isChallansLoading ? (
                  <ChallanSkeletonRows count={8} />
                ) : feeChallans.length === 0 ? (
                  <TableRow><TableCell colSpan={13} className="text-center py-8 text-muted-foreground italic">No challans found.</TableCell></TableRow>
                ) : feeChallans.map((challan, idx) => {
                  const isScholarshipChallan = Boolean(
                    challan.isScholarship100 ||
                    challan.paidBy === '100% Scholarship' ||
                    challan.paymentMode === 'Scholarship' ||
                    challan.studentId?.isScholarship100 ||
                    challan.student?.isScholarship100
                  );
                  return (
                    <TableRow
                      key={challan.id}
                      className={cn(
                        "cursor-pointer hover:bg-muted/50 transition-colors active:bg-muted/80",
                        idx % 2 === 1 ? "bg-muted/20" : "",
                        selectedChallanIds.includes(extractId(challan.id || challan._id)) && "bg-primary/5 hover:bg-primary/10"
                      )}
                      onClick={() => {
                        setSelectedChallanDetails(challan);
                        setDetailsDialogOpen(true);
                      }}
                    >
                      <TableCell
                        className="py-2 px-2 sm:px-3 text-center w-10"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          aria-label={`Select challan ${challan.challanNumber || ""}`}
                          checked={selectedChallanIds.includes(extractId(challan.id || challan._id))}
                          onChange={(e) => {
                            e.stopPropagation();
                            handleToggleChallan(extractId(challan.id || challan._id));
                          }}
                          className="h-4 w-4 rounded border-input accent-primary cursor-pointer align-middle"
                        />
                      </TableCell>
                      <TableCell className="text-xs sm:text-sm px-2 sm:px-3 font-medium hidden sm:table-cell">{challan.challanNumber}</TableCell>
                      <TableCell className="py-2 px-2 sm:px-3 text-xs sm:text-sm">
                        {(() => {
                          const sName = challan.studentName || `${challan.student?.fName || ''} ${challan.student?.lName || ''}`.trim() || "Student";
                          const fName = challan.fatherName || challan.student?.fatherOrguardian || challan.student?.fatherName || "";
                          const roll = challan.rollNumber || challan.rollNo || challan.student?.rollNumber || "";
                          return (
                            <>
                              <div className="font-medium truncate max-w-[140px] sm:max-w-[220px] leading-tight">
                                {sName}
                              </div>
                              <div className="text-[10px] text-muted-foreground flex items-center gap-1.5 truncate leading-tight mt-0.5">
                                {roll && <span className="font-mono shrink-0">{roll}</span>}
                                {roll && fName && <span className="text-muted-foreground/40 shrink-0">·</span>}
                                {fName && (
                                  <span className="truncate text-[10px] text-muted-foreground/80 font-normal">
                                    {fName}
                                  </span>
                                )}
                                <span className="sm:hidden text-primary font-semibold shrink-0 ml-auto">#{challan.challanNumber}</span>
                              </div>
                            </>
                          );
                        })()}
                      </TableCell>
                      <TableCell className="py-2 px-2 sm:px-3 text-xs sm:text-sm hidden md:table-cell">
                        <div className="flex flex-col gap-1">
                          <div className="flex items-center gap-1 font-bold text-slate-800">
                            {challan.month || (challan.installmentNumber === 0 ? "Extra" : `Inst #${challan.installmentNumber}`)}
                            {challan.installment?.isLocked && (
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <span className="inline-flex items-center cursor-help">
                                    <Lock className="w-3 h-3 text-slate-400" />
                                  </span>
                                </TooltipTrigger>
                                <TooltipContent className="text-xs">Installment is locked (fully paid)</TooltipContent>
                              </Tooltip>
                            )}
                          </div>
                          {challan.session && (
                            <div className="text-[10px] text-muted-foreground bg-slate-100 px-1.5 py-0.5 rounded inline-block w-fit">
                              {challan.session}
                            </div>
                          )}
                          {!challan.month && (
                            <div className="flex flex-wrap gap-1 mt-1">
                              {(challan.coveredInstallments || (challan.installmentNumber === 0 ? "Extra" : `${challan.installmentNumber}`)).split(/[,|-]/).map((num, i) => (
                                <Badge key={i} variant="outline" className="text-[10px] h-4 min-w-[20px] justify-center px-1 rounded-full bg-slate-50 border-slate-200 text-slate-600 font-medium">
                                  {num.trim()}
                                </Badge>
                              ))}
                            </div>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="text-xs sm:text-sm px-2 sm:px-3 font-medium hidden lg:table-cell">
                        PKR {formatAmount(challan.snapshotBaseAmount ?? challan.amount)}
                      </TableCell>
                      <TableCell className="text-xs sm:text-sm px-2 sm:px-3 font-medium hidden lg:table-cell">
                        {(() => {
                          const arrearsVal = challan.arrearsAmount != null
                            ? Number(challan.arrearsAmount)
                            : (challan.snapshotArrearsAmount != null
                                ? Number(challan.snapshotArrearsAmount)
                                : (Array.isArray(challan.arrearAllocations) && challan.arrearAllocations.length > 0
                                    ? challan.arrearAllocations.reduce((sum, a) => sum + (Number(a.amountCarriedForward) || 0), 0)
                                    : Number(getTotalArrears(challan) || 0)
                                  )
                              );
                          return arrearsVal > 0 ? (
                            <span className="text-amber-600 font-semibold">PKR {formatAmount(arrearsVal)}</span>
                          ) : (
                            <span className="text-muted-foreground/60">PKR 0</span>
                          );
                        })()}
                      </TableCell>
                      <TableCell className="text-xs sm:text-sm px-2 sm:px-3 font-medium text-orange-600 hidden xl:table-cell">
                        {(() => {
                          const headsAmount = Number(getSelectedHeadsTotal(challan) || 0);
                          const extraFineAmount = Number(challan.snapshotExtraFine ?? challan.installment?.extraFine ?? 0);
                          const absentiesFineAmount = Number(challan.snapshotAbsentiesFine ?? challan.installment?.absentiesFine ?? 0);
                          const discountRaw = Number(challan.snapshotDiscount ?? challan.discount ?? challan.installment?.discount ?? 0);
                          const discountTerm = discountRaw > 0 ? -discountRaw : discountRaw;
                          const extraHeadsDisplay = headsAmount + extraFineAmount + absentiesFineAmount + discountTerm;
                          return (
                            <span>PKR {formatAmount(extraHeadsDisplay)}</span>
                          );
                        })()}
                      </TableCell>
                      <TableCell className="text-xs sm:text-sm px-2 sm:px-3 font-medium text-red-600 hidden xl:table-cell">
                        {(() => {
                          const hasDirectPayment = Number(challan.paidAmount || 0) > 0;
                          const isLocked = ['PAID', 'VOID', 'SETTLED', 'SUPERSEDED'].includes((challan.status || '').toUpperCase()) ||
                            Boolean(challan.paidDate) ||
                            hasDirectPayment;
                          const existingFine = Number(challan.snapshotLateFee ?? challan.lateFeeAmount ?? challan.lateFeeFine ?? 0);
                          const effectiveRate = Number(
                            challan.installment?.lateFeeRatePerDay ??
                            challan.lateFeeRatePerDay ??
                            lateFeeRatePerDay ??
                            0
                          );
                          const autoFine = (!isLocked && challan.dueDate && effectiveRate > 0)
                            ? calculateLateFee(challan.dueDate, effectiveRate)
                            : 0;
                          const effectiveFine = isLocked ? existingFine : Math.max(existingFine, autoFine);
                          return (
                            <span>
                              PKR {formatAmount(effectiveFine)}
                              {!isLocked && autoFine > 0 && effectiveFine > existingFine && (
                                <span className="ml-1 text-[10px] text-red-500 font-normal italic">(Overdue)</span>
                              )}
                              {hasDirectPayment && effectiveFine > 0 && (
                                <span className="ml-1 text-[10px] text-amber-600 font-normal italic">(Frozen)</span>
                              )}
                            </span>
                          );
                        })()}
                        {challan.status === "VOID" && ((challan.snapshotLateFee ?? challan.lateFeeFine) || 0) > 0 && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className="ml-1 inline-flex items-center cursor-help">
                                <AlertCircle className="w-3 h-3 text-amber-500" />
                              </span>
                            </TooltipTrigger>
                            <TooltipContent className="max-w-xs text-xs">
                              Late fee of PKR {formatAmount(challan.snapshotLateFee ?? challan.lateFeeFine)} is preserved for audit.
                              {challan.supersededBy ? ` Included in Challan #${challan.supersededBy.challanNumber}.` : " Rolled into superseding challan."}
                            </TooltipContent>
                          </Tooltip>
                        )}
                      </TableCell>
                      <TableCell className="text-xs sm:text-sm px-2 sm:px-3 font-bold bg-slate-50/50 whitespace-nowrap min-w-[105px]">
                        {(() => {
                          const hasDirectPayment = Number(challan.paidAmount || 0) > 0;
                          const isLocked = ['PAID', 'VOID', 'SETTLED', 'SUPERSEDED'].includes((challan.status || '').toUpperCase()) ||
                            Boolean(challan.paidDate) ||
                            hasDirectPayment;
                          const existingFine = Number(challan.snapshotLateFee ?? challan.lateFeeAmount ?? challan.lateFeeFine ?? 0);
                          const effectiveRate = Number(
                            challan.installment?.lateFeeRatePerDay ??
                            challan.lateFeeRatePerDay ??
                            lateFeeRatePerDay ??
                            0
                          );
                          const autoFine = (!isLocked && challan.dueDate && effectiveRate > 0)
                            ? calculateLateFee(challan.dueDate, effectiveRate)
                            : 0;
                          const effectiveFine = isLocked ? existingFine : Math.max(existingFine, autoFine);

                          const grossTotal = getChallanGrossTotal(challan);
                          const fineIncluded = existingFine > 0 && Number(challan.lateFeeAmount || challan.snapshotLateFee || 0) > 0;
                          const additionalFine = isLocked ? 0 : (fineIncluded ? Math.max(0, effectiveFine - existingFine) : effectiveFine);
                          const totalWithFine = grossTotal + additionalFine;

                          const advanceApplied = Number(challan.advanceApplied || challan.advanceAmount || 0);
                          const directPaid = Number(challan.directPaidAmount ?? challan.paidAmount ?? 0);
                          const netDue = Math.max(0, totalWithFine - advanceApplied - (challan.status === 'SETTLED' ? 0 : directPaid));

                          return (
                            <div className="flex flex-col gap-0.5 whitespace-nowrap">
                              <span className="font-bold text-slate-900">PKR {formatAmount(totalWithFine)}</span>
                              <div className="md:hidden text-[10px] font-normal text-muted-foreground mt-0.5 whitespace-nowrap">
                                {challan.month || (challan.installmentNumber === 0 ? "Extra" : `Inst #${challan.installmentNumber}`)}
                              </div>
                            </div>
                          );
                        })()}
                      </TableCell>
                      <TableCell className="text-xs sm:text-sm px-2 sm:px-3 bg-green-50/50 hidden lg:table-cell">
                        {(() => {
                          const directPaid = Number(challan.directPaidAmount ?? challan.paidAmount ?? 0);
                          const settledArrears = Number(challan.settledViaArrearsAmount ?? challan.settledAmount ?? 0);
                          const isSettled = challan.status === 'SETTLED';
                          const hasArrearsSettlement = settledArrears > 0 || (isSettled && directPaid < (challan.netPayable || challan.totalAmount || 0));
                          const effectiveSettledArrears = settledArrears > 0 
                            ? settledArrears 
                            : (isSettled ? Math.max(0, (challan.netPayable || challan.totalAmount || 0) - directPaid) : 0);
                          const totalEffective = Number(challan.totalSettledAmount ?? (directPaid + effectiveSettledArrears));
                          const settledInChallan = challan.settledByChallanNo || challan.settledByChallanNumber || (challan.supersededBy?.challanNumber || challan.supersededBy?.challanNo);

                          const advanceApplied = Number(challan.advanceApplied || 0);
                          const advanceFromChallanNo = challan.advanceFromChallanNo;
                          const advanceFromMonth = challan.advanceFromMonth;
                          const excessCreditGenerated = Number(challan.excessCreditGenerated || 0);
                          const creditAdjustedTo = Array.isArray(challan.creditAdjustedTo) ? challan.creditAdjustedTo : [];
                          const creditRemaining = Number(challan.creditRemaining || 0);
                          const netPayable = Number(challan.netPayable || challan.totalAmount || 0);
                          const isOverpaid = excessCreditGenerated > 0 || creditAdjustedTo.length > 0 || (directPaid > netPayable && netPayable > 0);

                          if (isScholarshipChallan) {
                            return (
                              <div className="flex flex-col gap-0.5 min-w-[130px]">
                                <div className="flex items-center gap-1.5">
                                  <span className="font-bold text-emerald-700 font-mono text-sm">
                                    PKR 0
                                  </span>
                                  <Badge variant="outline" className="text-[9px] px-1 py-0 h-4 border-emerald-300 text-emerald-700 bg-emerald-50">
                                    100% Scholarship
                                  </Badge>
                                </div>
                                <span className="text-[10px] text-muted-foreground">
                                  100% Fee Concession
                                </span>
                              </div>
                            );
                          }

                          if (hasArrearsSettlement && effectiveSettledArrears > 0) {
                            return (
                              <div className="flex flex-col gap-0.5 min-w-[130px]">
                                <div className="flex items-center gap-1.5">
                                  <span className="font-bold text-emerald-700 font-mono text-sm">
                                    PKR {formatAmount(totalEffective)}
                                  </span>
                                </div>
                                <div className="flex items-center gap-1 flex-wrap text-[10px] leading-tight mt-0.5">
                                  <span className="text-slate-600 bg-slate-100 px-1 py-0.5 rounded font-medium border border-slate-200">
                                    Direct: PKR {formatAmount(directPaid)}
                                  </span>
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <span className="text-amber-800 bg-amber-50 px-1 py-0.5 rounded font-medium cursor-help inline-flex items-center gap-0.5 border border-amber-200">
                                        <span>Settled: PKR {formatAmount(effectiveSettledArrears)}</span>
                                        {settledInChallan && <span className="font-mono font-semibold">#{settledInChallan}</span>}
                                      </span>
                                    </TooltipTrigger>
                                    <TooltipContent className="max-w-xs text-xs">
                                      <p className="font-semibold text-amber-700 mb-0.5">Settled via Arrears Roll-Forward</p>
                                      <p>PKR {formatAmount(effectiveSettledArrears)} was rolled into {settledInChallan ? `Challan #${settledInChallan}` : 'subsequent challan'} and settled when that challan was paid.</p>
                                    </TooltipContent>
                                  </Tooltip>
                                </div>
                              </div>
                            );
                          }

                          if (advanceApplied > 0 || advanceFromChallanNo) {
                            const advAmount = advanceApplied;
                            const hasDirectAndAdvance = directPaid > 0 && advAmount > 0;
                            const totalSettledWithAdvance = directPaid + advAmount;

                            if (hasDirectAndAdvance) {
                              return (
                                <div className="flex flex-col gap-0.5 min-w-[130px]">
                                  <div className="flex items-center gap-1.5">
                                    <span className="font-bold text-emerald-700 font-mono text-sm">
                                      PKR {formatAmount(totalSettledWithAdvance)}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-1 flex-wrap text-[10px] leading-tight mt-0.5">
                                    <span className="text-slate-600 bg-slate-100 px-1 py-0.5 rounded font-medium border border-slate-200">
                                      Direct: PKR {formatAmount(directPaid)}
                                    </span>
                                    <Tooltip>
                                      <TooltipTrigger asChild>
                                        <span className="text-purple-800 bg-purple-50 px-1 py-0.5 rounded font-medium cursor-help inline-flex items-center gap-1 border border-purple-200 max-w-fit">
                                          <span>Advance: PKR {formatAmount(advAmount)}</span>
                                          {advanceFromChallanNo && (
                                            <span className="font-mono font-semibold">
                                              (#{advanceFromChallanNo})
                                            </span>
                                          )}
                                        </span>
                                      </TooltipTrigger>
                                      <TooltipContent className="max-w-xs text-xs">
                                        <p className="font-semibold text-purple-700 mb-0.5">Settled via Advance Credit</p>
                                        <p>PKR {formatAmount(advAmount)} was settled using advance credit{advanceFromChallanNo ? ` from ${advanceFromMonth ? `${advanceFromMonth} ` : ''}Challan #${advanceFromChallanNo}` : ''}.</p>
                                      </TooltipContent>
                                    </Tooltip>
                                  </div>
                                </div>
                              );
                            }

                            return (
                              <div className="flex flex-col gap-0.5 min-w-[130px]">
                                <div className="flex items-center gap-1.5">
                                  <span className="font-bold text-purple-700 font-mono text-sm">
                                    PKR {formatAmount(advAmount)}
                                  </span>
                                  <Badge variant="outline" className="text-[9px] px-1 py-0 h-4 border-purple-300 text-purple-700 bg-purple-50">
                                    Advance Paid
                                  </Badge>
                                </div>
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <span className="text-purple-800 bg-purple-50 px-1 py-0.5 rounded text-[10px] font-medium cursor-help inline-flex items-center gap-1 border border-purple-200 max-w-fit">
                                      <span>Paid via Advance</span>
                                      {advanceFromChallanNo && (
                                        <span className="font-mono font-semibold">
                                          ({advanceFromMonth ? `${advanceFromMonth} ` : ''}#{advanceFromChallanNo})
                                        </span>
                                      )}
                                    </span>
                                  </TooltipTrigger>
                                  <TooltipContent className="max-w-xs text-xs">
                                    <p className="font-semibold text-purple-700 mb-0.5">Paid via Advance Overpayment</p>
                                    <p>PKR {formatAmount(advAmount)} was settled using advance credit{advanceFromChallanNo ? ` from ${advanceFromMonth ? `${advanceFromMonth} ` : ''}Challan #${advanceFromChallanNo}` : ''}.</p>
                                    {Array.isArray(challan.advanceAllocations) && challan.advanceAllocations.length > 1 && (
                                      <ul className="mt-1 space-y-0.5 text-[11px]">
                                        {challan.advanceAllocations.map((a, idx) => (
                                          <li key={idx}>• PKR {formatAmount(a.amountApplied || a.amount)} from {a.sourceMonth || ''} #{a.sourceChallanNo}</li>
                                        ))}
                                      </ul>
                                    )}
                                  </TooltipContent>
                                </Tooltip>
                              </div>
                            );
                          }

                          if (isOverpaid) {
                            const excessAmt = excessCreditGenerated || Math.max(0, directPaid - netPayable);
                            return (
                              <div className="flex flex-col gap-0.5 min-w-[130px]">
                                <div className="flex items-center gap-1.5">
                                  <span className="font-bold text-emerald-700 font-mono text-sm">
                                    PKR {formatAmount(directPaid)}
                                  </span>
                                  <Badge variant="outline" className="text-[9px] px-1 py-0 h-4 border-blue-300 text-blue-700 bg-blue-50">
                                    Overpaid
                                  </Badge>
                                </div>
                                <div className="flex flex-col gap-0.5 text-[10px] leading-tight mt-0.5">
                                  {creditAdjustedTo.length > 0 ? (
                                    creditAdjustedTo.map((adj, i) => (
                                      <Tooltip key={i}>
                                        <TooltipTrigger asChild>
                                          <span className="text-blue-800 bg-blue-50 px-1 py-0.5 rounded font-medium cursor-help inline-flex items-center gap-1 border border-blue-200">
                                            <span>↳ PKR {formatAmount(adj.amount || adj.amountApplied)} to</span>
                                            <span className="font-mono font-semibold">
                                              {adj.month || adj.targetMonth ? `${adj.month || adj.targetMonth} ` : ''}#{adj.challanNo || adj.targetChallanNo}
                                            </span>
                                          </span>
                                        </TooltipTrigger>
                                        <TooltipContent className="max-w-xs text-xs">
                                          <p className="font-semibold text-blue-700 mb-0.5">Advance Credit Transferred</p>
                                          <p>PKR {formatAmount(adj.amount || adj.amountApplied)} overpayment was adjusted to {adj.month || adj.targetMonth ? `${adj.month || adj.targetMonth} ` : ''}Challan #{adj.challanNo || adj.targetChallanNo}.</p>
                                        </TooltipContent>
                                      </Tooltip>
                                    ))
                                  ) : null}
                                  {creditRemaining > 0 ? (
                                    <Tooltip>
                                      <TooltipTrigger asChild>
                                        <span className="text-emerald-800 bg-emerald-50 px-1 py-0.5 rounded font-medium cursor-help inline-flex items-center gap-1 border border-emerald-200">
                                          <span>↳ PKR {formatAmount(creditRemaining)} in Advance Credit</span>
                                        </span>
                                      </TooltipTrigger>
                                      <TooltipContent className="max-w-xs text-xs">
                                        <p className="font-semibold text-emerald-700 mb-0.5">Remaining Advance Credit</p>
                                        <p>PKR {formatAmount(creditRemaining)} remains available in credit for upcoming installments.</p>
                                      </TooltipContent>
                                    </Tooltip>
                                  ) : null}
                                  {creditAdjustedTo.length === 0 && creditRemaining === 0 && excessAmt > 0 && (
                                    <span className="text-blue-800 bg-blue-50 px-1 py-0.5 rounded font-medium border border-blue-200">
                                      ↳ PKR {formatAmount(excessAmt)} in Advance Credit
                                    </span>
                                  )}
                                </div>
                              </div>
                            );
                          }

                          return (
                            <span className="text-success font-medium">
                              PKR {formatAmount(directPaid)}
                            </span>
                          );
                        })()}
                      </TableCell>
                      <TableCell className="py-2 px-2 sm:px-3 text-xs sm:text-sm hidden md:table-cell">
                        {challan.dueDate ? new Date(challan.dueDate).toLocaleDateString() : '—'}
                      </TableCell>
                      <TableCell className="py-2 px-2 sm:px-3 text-xs sm:text-sm">
                        <div className="flex flex-col gap-1">
                          {isScholarshipChallan ? (
                            <Badge className="bg-emerald-600 hover:bg-emerald-700 text-white font-medium">
                              100% Scholarship
                            </Badge>
                          ) : (
                            <Badge variant={challan.status === "PAID" ? "default" : challan.status === "OVERDUE" ? "destructive" : challan.status === "PARTIAL" ? "secondary" : (challan.status === "VOID" || challan.status === "SUPERSEDED" || challan.status === "SETTLED") ? "outline" : "secondary"}>
                              {challan.status === "VOID" ? "Voided" : 
                               (challan.status === "SUPERSEDED" && (challan.settledAmount || challan.settledViaArrearsAmount || 0) > 0) ? "Partially Settled" :
                               challan.status === "SUPERSEDED" ? "Superseded" : 
                               challan.status === "SETTLED" ? "Settled" : challan.status}
                            </Badge>
                          )}
                          {(() => {
                            const settledChallanNum = challan.settledByChallanNo || challan.settledByChallanNumber || (challan.supersededBy?.challanNumber || challan.supersededBy?.challanNo);
                            const advNum = challan.advanceFromChallanNo;
                            const advMonth = challan.advanceFromMonth;
                            if (advNum && (challan.status === "PAID" || challan.status === "PARTIAL")) {
                              return (
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <div className="flex items-center gap-0.5 text-[9px] text-purple-700 cursor-help">
                                      <CheckCircle2 className="w-2.5 h-2.5 text-purple-600 shrink-0" />
                                      <span className="font-semibold truncate max-w-[120px]">via Advance #{advNum}</span>
                                    </div>
                                  </TooltipTrigger>
                                  <TooltipContent className="text-xs">
                                    Paid via advance credit from {advMonth ? `${advMonth} ` : ''}Challan #{advNum}
                                  </TooltipContent>
                                </Tooltip>
                              );
                            }
                            if ((challan.status === "SUPERSEDED" || challan.status === "SETTLED" || challan.status === "PAID") && settledChallanNum) {
                              return (
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <div className="flex items-center gap-0.5 text-[9px] text-muted-foreground cursor-help">
                                      <CheckCircle2 className="w-2.5 h-2.5 text-green-500 shrink-0" />
                                      <span className="text-green-600 font-medium">via #{settledChallanNum}</span>
                                    </div>
                                  </TooltipTrigger>
                                  <TooltipContent className="text-xs">
                                    {challan.status === "PAID"
                                      ? `Paid indirectly via leading challan #${settledChallanNum}`
                                      : challan.status === "SETTLED"
                                      ? `Settled — balance was paid via leading challan #${settledChallanNum}`
                                      : `Debt absorbed into challan #${settledChallanNum}`}
                                  </TooltipContent>
                                </Tooltip>
                              );
                            }
                            return null;
                          })()}
                          {challan.status === "VOID" && challan.supersededBy && (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <div className="flex items-center gap-0.5 text-[9px] text-muted-foreground cursor-help">
                                  <span className="truncate max-w-[80px]">{challan.month || `Inst #${challan.installmentNumber}`}</span>
                                  <ArrowRight className="w-2.5 h-2.5 shrink-0" />
                                  <span className="truncate max-w-[80px] font-medium text-slate-600">#{challan.supersededBy.challanNumber}</span>
                                </div>
                              </TooltipTrigger>
                              <TooltipContent className="max-w-xs text-xs">
                                <p className="font-semibold mb-1">Superseding Chain</p>
                                <p>This installment's debt was rolled into Challan #{challan.supersededBy.challanNumber}.</p>
                              </TooltipContent>
                            </Tooltip>
                          )}
                          {Number(challan.advanceAmount || 0) > 0 && (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <div className="flex items-center gap-0.5 text-[9px] text-blue-600 font-bold cursor-help mt-0.5">
                                  <div className="bg-blue-50 px-1 py-0.5 rounded flex items-center gap-0.5 border border-blue-100">
                                    <span className="uppercase tracking-tighter opacity-70">Adv:</span>
                                    <span>PKR {formatAmount(challan.advanceAmount)}</span>
                                    {challan.advanceFromChallanNo && <span className="opacity-70 ml-0.5">via #{challan.advanceFromChallanNo}</span>}
                                  </div>
                                </div>
                              </TooltipTrigger>
                              <TooltipContent className="text-xs">
                                {`Paid in advance from Challan #${challan.advanceFromChallanNo}`}
                              </TooltipContent>
                            </Tooltip>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="py-2 px-2 sm:px-3 text-xs sm:text-sm text-right hidden md:table-cell" onClick={(e) => e.stopPropagation()}>
                        <div className="flex justify-end">
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-8 w-8 p-0 hover:bg-slate-100 data-[state=open]:bg-slate-100 rounded-md"
                                title="Actions"
                              >
                                <span className="sr-only">Open actions menu</span>
                                <MoreVertical className="w-4 h-4 text-slate-600" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-44 z-50">
                              <DropdownMenuItem
                                className="cursor-pointer gap-2"
                                onClick={() => {
                                  setSelectedChallanDetails(challan);
                                  setDetailsDialogOpen(true);
                                }}
                              >
                                <Eye className="w-4 h-4 text-slate-500" />
                                <span>View Details</span>
                              </DropdownMenuItem>

                              <DropdownMenuItem
                                className="cursor-pointer gap-2"
                                onClick={() => printInstallmentChallan(challan.id, challan)}
                                disabled={printingChallanId === `installment-${challan.id}`}
                              >
                                <Printer className="w-4 h-4 text-slate-500" />
                                <span>Print Challan</span>
                              </DropdownMenuItem>

                              {canPayFee && !['PAID', 'VOID', 'SUPERSEDED', 'SETTLED'].includes(challan.status) && (
                                <DropdownMenuItem
                                  className="cursor-pointer gap-2 text-emerald-700 focus:text-emerald-800 focus:bg-emerald-50 font-medium"
                                  onClick={() => {
                                    setItemToPay(challan);
                                    setPaymentDialogOpen(true);
                                  }}
                                >
                                  <DollarSign className="w-4 h-4 text-emerald-600" />
                                  <span>Record Payment</span>
                                </DropdownMenuItem>
                              )}

                              {canReversePayment && isV2Challan(challan) && (
                                <DropdownMenuItem
                                  className="cursor-pointer gap-2 text-rose-700 focus:text-rose-800 focus:bg-rose-50"
                                  onClick={() => setReverseChallan(challan)}
                                >
                                  <RotateCcw className="w-4 h-4 text-rose-600" />
                                  <span>Reverse Payments</span>
                                </DropdownMenuItem>
                              )}

                              {canUpdate && isEditableChallan(challan) && (
                                <DropdownMenuItem
                                  className="cursor-pointer gap-2"
                                  onClick={() => handleEditChallan(challan)}
                                >
                                  <Edit className="w-4 h-4 text-blue-500" />
                                  <span>Edit Challan</span>
                                </DropdownMenuItem>
                              )}

                              {challan.paymentHistory && (
                                <DropdownMenuItem
                                  className="cursor-pointer gap-2"
                                  onClick={() => {
                                    setSelectedChallanForHistory(challan);
                                    setHistoryDialogOpen(true);
                                  }}
                                >
                                  <History className="w-4 h-4 text-slate-500" />
                                  <span>Payment History</span>
                                </DropdownMenuItem>
                              )}

                              {canDelete && (!isV2Challan(challan) || isDeletableV2Challan(challan)) && (
                                <>
                                  <DropdownMenuSeparator />
                                  <DropdownMenuItem
                                    className="cursor-pointer gap-2 text-destructive focus:text-destructive focus:bg-destructive/10"
                                    onClick={() => {
                                      setItemToDelete({
                                        type: "challan",
                                        id: challan.id,
                                        status: challan.status,
                                        number: challan.challanNumber
                                      });
                                      setDeleteDialogOpen(true);
                                    }}
                                  >
                                    <Trash2 className="w-4 h-4 text-destructive" />
                                    <span>Delete Challan</span>
                                  </DropdownMenuItem>
                                </>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
                {isFetchingNextPage && <ChallanSkeletonRows count={3} />}
              </TableBody>
            </Table>
          </div>

          {/* Infinite Scroll Sentinel & Footer */}
          {!isChallansLoading && (
            <div ref={scrollSentinelRef} className="py-4 flex flex-col items-center justify-center gap-2 border-t mt-4">
              {isFetchingNextPage && (
                <div className="flex items-center gap-2 text-xs text-muted-foreground py-2">
                  <Loader2 className="w-4 h-4 animate-spin text-primary" />
                  <span>Loading more challans...</span>
                </div>
              )}
              <div className="text-xs text-muted-foreground">
                Showing {feeChallans.length} of {challanMeta?.total || feeChallans.length} challans
                {!hasNextPage && feeChallans.length > 0 && " • All records loaded"}
              </div>
              {hasNextPage && !isFetchingNextPage && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => fetchNextPage()}
                  className="text-xs text-muted-foreground hover:text-foreground h-7 px-3"
                >
                  Load more
                </Button>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Generate Monthly Challans Dialog */}
      <Dialog open={generateDialogOpen} onOpenChange={(open) => {
        setGenerateDialogOpen(open);
        if (!open) {
          setGenerateResults(null);
          setBulkDueDate(null);
          setBulkStudents([]);
          setSelectedBulkStudents([]);
          setSelectedFeeHeadIds([]);
          setStudentsWithHeadsExcluded([]);
          setGenerationErrors({});
        }
      }}>
        <DialogContent className="max-w-4xl px-1 py-2 sm:px-1 sm:py-3 max-h-[96vh] flex flex-col overflow-hidden">
          <DialogHeader className="pb-1 border-b mb-1.5 px-1">
            <DialogTitle className="text-base font-bold">Generate Monthly Challans</DialogTitle>
          </DialogHeader>

          <div className="mx-1 mb-2 px-1 py-1.5 bg-yellow-50 border border-yellow-200 rounded text-[11px] text-yellow-800 leading-tight">
            <strong>Hint:</strong> To generate challans for fee heads like Fine, Lab Fee, Library Fee, etc. (not tied to installments), please use the <strong>"Extra Challans"</strong> tab.
          </div>

          {!generateResults ? (
            <div className="space-y-2 py-0 overflow-y-auto overflow-x-hidden px-1 flex-1 scrollbar-thin scrollbar-thumb-gray-200 scrollbar-track-transparent">
              <div className="space-y-2">
                <div className="grid gap-2 grid-cols-1 sm:grid-cols-3 px-1">
                  <div className="space-y-1">
                    <Label className="text-[11px] font-semibold text-muted-foreground uppercase">Select Month</Label>
                    <MonthPicker
                      value={generateForm.month}
                      onChange={(val) => setGenerateForm(prev => ({ ...prev, month: val }))}
                      className="h-8 text-xs"
                      placeholder="Select Month"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-[11px] font-semibold text-muted-foreground uppercase">Due Date</Label>
                    <Popover>
                      <PopoverTrigger asChild>
                        <Button
                          variant="outline"
                          className={cn("w-full h-8 text-xs justify-start text-left font-normal px-2", !bulkDueDate && "text-muted-foreground")}
                        >
                          <CalendarIcon className="mr-2 h-3 w-3" />
                          {bulkDueDate ? format(bulkDueDate, "PP") : <span>Pick a date</span>}
                        </Button>
                      </PopoverTrigger>
                      <PopoverContent className="w-auto p-0" align="start">
                        <Calendar mode="single" selected={bulkDueDate} onSelect={setBulkDueDate} initialFocus />
                      </PopoverContent>
                    </Popover>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-[11px] font-semibold text-muted-foreground uppercase">Session</Label>
                    <Select
                      value={generateForm.sessionId}
                      onValueChange={(v) => {
                        sessionManuallySet.current = true;
                        setGenerateForm(prev => ({ ...prev, sessionId: v }));
                      }}
                    >
                      <SelectTrigger className="h-8 text-xs">
                        <SelectValue placeholder="Select Session" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All Sessions</SelectItem>
                        {academicSessions.map(s => (
                          <SelectItem key={extractId(s)} value={extractId(s)}>
                            {s.name} {s.isActive ? "(Current)" : ""}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <div className="grid gap-2 grid-cols-1 sm:grid-cols-3 px-1">
                  <div className="space-y-1">
                    <Label className="text-[11px] font-semibold text-muted-foreground uppercase">Program</Label>
                    <Select
                      value={generateForm.programId}
                      onValueChange={(v) => setGenerateForm(prev => ({ ...prev, programId: v, classId: "all", sectionId: "all" }))}
                    >
                      <SelectTrigger className="h-8 text-xs">
                        <SelectValue placeholder="All Programs" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All Programs</SelectItem>
                        {programs.map(p => <SelectItem key={extractId(p)} value={extractId(p)}>{p.name}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-[11px] font-semibold text-muted-foreground uppercase">Class</Label>
                    <Select
                      value={generateForm.classId}
                      onValueChange={(v) => setGenerateForm(prev => ({ ...prev, classId: v, sectionId: "all" }))}
                    >
                      <SelectTrigger className="h-8 text-xs">
                        <SelectValue placeholder="All Classes" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All Classes</SelectItem>
                        {availableClasses.map(c => (
                          <SelectItem key={extractId(c)} value={extractId(c)}>{c.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <div className="flex items-center justify-between">
                      <Label className="text-[11px] font-semibold text-muted-foreground uppercase">Section</Label>
                      {isGenClassSelected && !allowSectionsForGenClass && (
                        <span className="text-[9px] text-amber-600 font-medium">N/A for class</span>
                      )}
                    </div>
                    <Select
                      value={generateForm.sectionId}
                      disabled={!isGenClassSelected || !allowSectionsForGenClass}
                      onValueChange={(v) => setGenerateForm(prev => ({ ...prev, sectionId: v }))}
                    >
                      <SelectTrigger className="h-8 text-xs disabled:opacity-50 disabled:cursor-not-allowed">
                        <SelectValue
                          placeholder={
                            !isGenClassSelected
                              ? "Select class first"
                              : !allowSectionsForGenClass
                              ? "Sections Not Applicable"
                              : "All Sections"
                          }
                        />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All Sections</SelectItem>
                        {availableSections.map(s => (
                          <SelectItem key={extractId(s)} value={extractId(s)}>{s.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {/* Fee Heads Selection */}
                <div className="space-y-1 pt-1 border-t border-slate-100 px-1">
                  <div className="flex items-center justify-between flex-wrap gap-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <Label className="text-[10px] sm:text-[11px] font-bold uppercase text-muted-foreground">
                        Fee Heads
                      </Label>
                      <span className="text-[9px] sm:text-[10px] text-slate-500 font-medium">
                        ({selectedFeeHeadIds.length} of {feeHeads.length} selected{totalSelectedHeadsAmount > 0 ? ` • +PKR ${formatAmount(totalSelectedHeadsAmount)}` : ""})
                      </span>
                    </div>
                    {feeHeads.length > 0 && (
                      <div className="flex gap-1.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-5 text-[9.5px] sm:text-[10px] px-1"
                          onClick={() => setSelectedFeeHeadIds(feeHeads.map(h => extractId(h)))}
                        >
                          Select All
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-5 text-[9.5px] sm:text-[10px] px-1 text-red-500"
                          onClick={() => setSelectedFeeHeadIds([])}
                        >
                          Clear
                        </Button>
                      </div>
                    )}
                  </div>

                  {feeHeads.length === 0 ? (
                    <div className="text-[11px] text-muted-foreground italic py-0.5">No fee heads configured in Fee Heads tab.</div>
                  ) : (
                    <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto p-1 bg-slate-50/70 border border-slate-200 rounded">
                      {feeHeads.map(head => {
                        const hId = extractId(head);
                        const isSelected = selectedFeeHeadIds.includes(hId);
                        const headAmount = Number(head.amount) || 0;
                        return (
                          <label
                            key={hId}
                            className={cn(
                              "flex items-center gap-1 px-1 py-0.5 rounded border text-xs cursor-pointer select-none transition-colors",
                              isSelected
                                ? "bg-primary/10 border-primary text-primary font-medium"
                                : "bg-white border-slate-200 text-slate-700 hover:bg-slate-100"
                            )}
                          >
                            <input
                              type="checkbox"
                              className="accent-primary h-3.5 w-3.5 cursor-pointer rounded"
                              checked={isSelected}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  setSelectedFeeHeadIds(prev => [...prev, hId]);
                                } else {
                                  setSelectedFeeHeadIds(prev => prev.filter(id => id !== hId));
                                }
                              }}
                            />
                            <span className="text-[11px]">{head.name}</span>
                            <span className="text-[10px] font-semibold text-slate-500 font-mono">
                              (PKR {formatAmount(headAmount)})
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              {/* Student List */}
              <div className="space-y-1.5 pt-1 border-t border-slate-100 px-1">
                <div className="flex items-center justify-between flex-wrap gap-1">
                  <Label className="text-[10px] sm:text-[11px] font-bold uppercase text-muted-foreground">
                    Students ({selectedBulkStudents.length} of {bulkStudents.length} selected)
                    {bulkStudents.filter(s => s.isBlocked).length > 0 && (
                      <span className="text-amber-600 font-semibold ml-1.5 normal-case">
                        ({bulkStudents.filter(s => s.isBlocked).length} blocked)
                      </span>
                    )}
                  </Label>
                  <div className="flex gap-1.5">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-5 text-[9.5px] sm:text-[10px] px-1"
                      onClick={() => setSelectedBulkStudents(bulkStudents.filter(s => !s.isBlocked).map(s => s.id))}
                    >
                      Select All
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-5 text-[9.5px] sm:text-[10px] px-1 text-red-500"
                      onClick={() => setSelectedBulkStudents([])}
                    >
                      Clear
                    </Button>
                  </div>
                </div>

                <div className="border rounded-md max-h-72 overflow-y-auto p-1 bg-slate-50/50">
                  {isFetchingBulkStudents ? (
                    <div className="text-center py-8 text-xs text-muted-foreground">Fetching students...</div>
                  ) : bulkStudents.length === 0 ? (
                    <div className="text-center py-8 text-xs text-muted-foreground italic">No students match filter.</div>
                  ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5">
                      {bulkStudents.map(student => {
                        const [, sm] = (generateForm.month || '').split('-').map(Number);
                        const monthNames = ["January","February","March","April","May","June","July","August","September","October","November","December"];
                        const mName = sm ? (monthNames[sm - 1] || '').toLowerCase() : '';
                        const matchingInst = (student.feeInstallments || []).find(i => (i.month || '').trim().toLowerCase() === mName);
                        const baseAmount = matchingInst?.amount || matchingInst?.basePayable || student.tuitionFee || 0;
                        const currentInstNumber = matchingInst?.installmentNumber || 1;
                        const currentDueDate = matchingInst?.dueDate ? new Date(matchingInst.dueDate) : (bulkDueDate || new Date());

                        // Calculate carried arrears for this student from prior unpaid challans
                        const priorChallans = Array.isArray(student.challans) ? student.challans : [];
                        const unpaidPriorChallans = priorChallans.filter(c =>
                          ['PENDING', 'PARTIAL', 'OVERDUE'].includes(c.status) &&
                          (c.month || '').trim().toLowerCase() !== mName &&
                          (c.installmentNumber < currentInstNumber || (c.dueDate && new Date(c.dueDate) < currentDueDate))
                        );

                        const arrearsFromChallans = unpaidPriorChallans.reduce((sum, c) => {
                          const target = (c.netPayable != null && !isNaN(Number(c.netPayable)) && Number(c.netPayable) > 0)
                            ? Number(c.netPayable)
                            : (Number(c.totalAmount) || Number(c.amount) || Number(c.basePayable) || 0);
                          const paid = Number(c.paidAmount || 0);
                          return sum + Math.max(0, target - paid);
                        }, 0);

                        // Also check prior installments not yet generated into challans that are unpaid
                        const priorInsts = (student.feeInstallments || []).filter(inst => {
                          if (inst.installmentNumber >= currentInstNumber) return false;
                          const isPaid = ['PAID', 'SETTLED', 'SUPERSEDED'].includes(inst.status) || (Number(inst.pendingAmount ?? inst.amount ?? 0) <= Number(inst.paidAmount || 0) && Number(inst.paidAmount || 0) > 0);
                          const hasChallan = priorChallans.some(c =>
                            (c.installmentNumber && c.installmentNumber === inst.installmentNumber) ||
                            (c.installmentId && c.installmentId.toString() === inst._id?.toString()) ||
                            (c.month && inst.month && c.month.toLowerCase() === inst.month.toLowerCase())
                          );
                          return !isPaid && !hasChallan;
                        });

                        const arrearsFromInsts = priorInsts.reduce((sum, inst) => {
                          const pending = Number(inst.pendingAmount ?? inst.amount ?? 0) - Number(inst.paidAmount || 0);
                          return sum + Math.max(0, pending);
                        }, 0);

                        const arrearsAmount = arrearsFromChallans + arrearsFromInsts;
                        const absenteeFine = Number(student.absenteeFineAmount || 0);
                        const absenteeCount = Number(student.absenteeCount || 0);

                        const isChecked = selectedBulkStudents.includes(student.id);
                        const isHeadExcluded = studentsWithHeadsExcluded.includes(student.id);
                        const hasHeads = isChecked && !isHeadExcluded && selectedHeads.length > 0;
                        const headsAmount = hasHeads ? totalSelectedHeadsAmount : 0;

                        const grossAmount = baseAmount + headsAmount + arrearsAmount + absenteeFine;
                        const availableAdvance = Number(student.advanceBalance ?? student.availableAdvanceCredit ?? 0);
                        const advanceCredit = Math.min(grossAmount, availableAdvance);
                        const netAmount = Math.max(0, grossAmount - advanceCredit);

                        return (
                          <div
                            key={student.id}
                            className={cn(
                              "border rounded px-1 py-1 sm:py-1.5 bg-white transition-all text-xs flex flex-col justify-between gap-1 overflow-hidden",
                              student.isBlocked
                                ? "border-amber-300 bg-amber-50/30 opacity-90"
                                : isChecked
                                ? "border-primary/50 shadow-xs bg-primary/[0.02]"
                                : "border-slate-200 hover:border-slate-300 opacity-80"
                            )}
                          >
                            {/* Row 1: Checkbox & Student Details */}
                            <div className="flex items-center justify-between gap-1 border-b border-slate-100 pb-1 px-0.5 sm:px-1">
                              <label className={cn(
                                "flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden",
                                student.isBlocked ? "cursor-not-allowed" : "cursor-pointer"
                              )}>
                                <input
                                  type="checkbox"
                                  disabled={student.isBlocked}
                                  className={cn(
                                    "accent-primary h-3.5 w-3.5 rounded shrink-0",
                                    student.isBlocked ? "cursor-not-allowed opacity-50" : "cursor-pointer"
                                  )}
                                  checked={isChecked}
                                  onChange={(e) => {
                                    if (student.isBlocked) return;
                                    if (e.target.checked) setSelectedBulkStudents([...selectedBulkStudents, student.id]);
                                    else setSelectedBulkStudents(selectedBulkStudents.filter(id => id !== student.id));
                                  }}
                                />
                                <span className={cn(
                                  "font-semibold truncate text-[10.5px] sm:text-[11.5px] max-w-full",
                                  student.isBlocked ? "text-slate-600" : "text-slate-800"
                                )}>
                                  {student.fName} {student.lName || ""}
                                  <span className="text-[9px] sm:text-[10px] text-muted-foreground ml-1 font-mono uppercase font-normal shrink-0">
                                    ({student.rollNumber})
                                  </span>
                                </span>
                              </label>
                              <span className="text-[8.5px] sm:text-[10px] text-muted-foreground shrink-0 text-right max-w-[45%] truncate font-medium">
                                {student.class?.name || student.classId?.name || ""}
                                {(student.section?.name || student.sectionId?.name) ? ` • ${student.section?.name || student.sectionId?.name}` : ""}
                              </span>
                            </div>

                            {student.isBlocked && (
                              <div className="flex items-center gap-1.5 px-1.5 py-1 bg-amber-100/80 border border-amber-300 text-amber-900 rounded text-[10px] font-medium leading-tight">
                                <AlertCircle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                                <span className="truncate" title={student.blockedReason}>
                                  {student.blockedReason}
                                </span>
                              </div>
                            )}

                            {/* Row 2: base tuition, heads, arrears upto net amount */}
                            <div className="grid grid-cols-6 gap-0.5 sm:gap-1 px-0.5 sm:px-1 pt-0.5 items-center w-full">
                              <div className="flex flex-col items-start min-w-0 overflow-hidden" title={`Tuition: ${formatAmount(baseAmount)}`}>
                                <span className="text-[7px] sm:text-[8.5px] uppercase font-semibold tracking-tighter sm:tracking-wider text-muted-foreground truncate max-w-full text-left">
                                  Tuition
                                </span>
                                <span className="text-[8px] sm:text-[10.5px] font-semibold text-slate-700 font-mono truncate max-w-full text-left">
                                  {formatAmount(baseAmount)}
                                </span>
                              </div>
                              <div
                                className={cn(
                                  "flex flex-col items-center min-w-0 overflow-hidden",
                                  isChecked && selectedHeads.length > 0 && "cursor-pointer hover:bg-slate-100 rounded px-0.5 select-none"
                                )}
                                title={
                                  !isChecked
                                    ? "Select challan to apply fee heads"
                                    : selectedHeads.length === 0
                                    ? "No fee heads selected"
                                    : hasHeads
                                    ? `Heads: +${formatAmount(headsAmount)} (Click to exclude from this challan)`
                                    : "Fee heads excluded (Click to apply to this challan)"
                                }
                                onClick={() => {
                                  if (!isChecked || selectedHeads.length === 0) return;
                                  setStudentsWithHeadsExcluded(prev =>
                                    prev.includes(student.id) ? prev.filter(id => id !== student.id) : [...prev, student.id]
                                  );
                                }}
                              >
                                <span className="text-[7px] sm:text-[8.5px] uppercase font-semibold tracking-tighter sm:tracking-wider text-muted-foreground truncate max-w-full text-center">
                                  Heads
                                </span>
                                <span className={cn(
                                  "text-[8px] sm:text-[10.5px] font-mono truncate max-w-full text-center",
                                  hasHeads ? "text-primary font-semibold" : "text-muted-foreground/60"
                                )}>
                                  {hasHeads ? `+${formatAmount(headsAmount)}` : "—"}
                                </span>
                              </div>
                              <div className="flex flex-col items-center min-w-0 overflow-hidden" title={`Arrears: ${arrearsAmount > 0 ? `+${formatAmount(arrearsAmount)}` : '0'}`}>
                                <span className="text-[7px] sm:text-[8.5px] uppercase font-semibold tracking-tighter sm:tracking-wider text-muted-foreground truncate max-w-full text-center">
                                  Arrears
                                </span>
                                <span className={cn(
                                  "text-[8px] sm:text-[10.5px] font-mono truncate max-w-full text-center",
                                  arrearsAmount > 0 ? "text-amber-600 font-semibold" : "text-muted-foreground/60"
                                )}>
                                  {arrearsAmount > 0 ? `+${formatAmount(arrearsAmount)}` : "—"}
                                </span>
                              </div>
                              <div className="flex flex-col items-center min-w-0 overflow-hidden" title={`Absent: ${absenteeFine > 0 ? `+${formatAmount(absenteeFine)} (${absenteeCount} ${absenteeCount === 1 ? 'day' : 'days'})` : '0'}`}>
                                <span className="text-[7px] sm:text-[8.5px] uppercase font-semibold tracking-tighter sm:tracking-wider text-muted-foreground truncate max-w-full text-center">
                                  Absent
                                </span>
                                <span className={cn(
                                  "text-[8px] sm:text-[10.5px] font-mono truncate max-w-full text-center",
                                  absenteeFine > 0 ? "text-rose-600 font-semibold" : "text-muted-foreground/60"
                                )}>
                                  {absenteeFine > 0 ? `+${formatAmount(absenteeFine)}` : "—"}
                                </span>
                              </div>
                              <div className="flex flex-col items-center min-w-0 overflow-hidden" title={`Advance Adjusted: ${advanceCredit > 0 ? `-${formatAmount(advanceCredit)}` : '0'}`}>
                                <span className="text-[7px] sm:text-[8.5px] uppercase font-semibold tracking-tighter sm:tracking-wider text-muted-foreground truncate max-w-full text-center">
                                  Advance
                                </span>
                                <span className={cn(
                                  "text-[8px] sm:text-[10.5px] font-mono truncate max-w-full text-center",
                                  advanceCredit > 0 ? "text-purple-600 font-semibold" : "text-muted-foreground/60"
                                )}>
                                  {advanceCredit > 0 ? `-${formatAmount(advanceCredit)}` : "—"}
                                </span>
                              </div>
                              <div className="flex flex-col items-end min-w-0 overflow-hidden" title={`Net Payable: PKR ${formatAmount(netAmount)}`}>
                                <span className="text-[7px] sm:text-[8.5px] uppercase font-semibold tracking-tighter sm:tracking-wider text-muted-foreground truncate max-w-full text-right">
                                  Net
                                </span>
                                <span className={cn(
                                  "text-[8px] sm:text-[10.5px] font-bold font-mono truncate max-w-full text-right",
                                  netAmount === 0 ? "text-emerald-600" : "text-primary"
                                )}>
                                  <span className="hidden sm:inline text-[7.5px] font-sans mr-0.5 font-normal">PKR </span>{formatAmount(netAmount)}
                                </span>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t px-1">
                <Button variant="outline" size="sm" onClick={() => setGenerateDialogOpen(false)}>Cancel</Button>
                <Button
                  size="sm"
                  disabled={selectedBulkStudents.length === 0 || !bulkDueDate || isGenerating}
                  onClick={() => {
                    setIsGenerating(true);
                    const studentsWithHeads = selectedBulkStudents.filter(id => !studentsWithHeadsExcluded.includes(id));
                    bulkGenerateChallansMutation.mutate({
                      studentIds: selectedBulkStudents,
                      month: generateForm.month,
                      dueDate: format(bulkDueDate, "yyyy-MM-dd"),
                      sessionId: generateForm.sessionId !== "all" ? generateForm.sessionId : undefined,
                      selectedHeads: selectedHeads.map(h => ({
                        headId: extractId(h),
                        name: h.name,
                        amount: Number(h.amount) || 0,
                        category: h.type || 'monthly'
                      })),
                      studentIdsWithHeads: studentsWithHeads,
                    });
                  }}
                >
                  {isGenerating ? "Generating..." : `Generate (${selectedBulkStudents.length})`}
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-4 py-2">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <h3 className="text-sm font-bold">Generation Results</h3>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    className="gap-1.5 w-full sm:w-auto"
                    onClick={() => printGeneratedChallans(generateResults)}
                    disabled={generatedPrintingKey === "all" || !generateResults.some(r => r.challan?.id)}
                  >
                    <Printer className="w-3.5 h-3.5" /> Print All Generated
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => setGenerateResults(null)} className="w-full sm:w-auto">Back to Form</Button>
                </div>
              </div>

              <div className="border rounded-lg max-h-80 overflow-y-auto">
                <Table>
                  <TableHeader>
                    <TableRow className="bg-slate-50">
                      <TableHead className="text-xs">Student</TableHead>
                      <TableHead className="text-xs">Status</TableHead>
                      <TableHead className="text-xs">Challan #</TableHead>
                      <TableHead className="text-xs text-right">Action</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {generateResults.map((res, i) => (
                      <TableRow key={i}>
                        <TableCell className="text-xs font-medium">{res.studentName}</TableCell>
                        <TableCell>
                          <Badge className={cn("text-[10px] h-5", res.status === 'CREATED' ? "bg-green-100 text-green-700" : "bg-amber-100 text-amber-700")}>
                            {res.status}
                          </Badge>
                          {res.reason && <p className="text-[9px] text-red-500 italic mt-0.5">{res.reason}</p>}
                        </TableCell>
                        <TableCell className="text-xs font-mono">
                          {res.challanNumber || '-'}
                          {Number(res.challan?.absenteeFineAmount || 0) > 0 && (
                            <span className="block text-[9px] text-rose-600 font-sans">
                              incl. PKR {formatAmount(res.challan.absenteeFineAmount)} absent fine ({res.challan.absenteeCount} {res.challan.absenteeCount === 1 ? 'day' : 'days'})
                            </span>
                          )}
                        </TableCell>
                        <TableCell className="text-right">
                          {res.challan?.id && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-6 w-6"
                              onClick={() => printGeneratedChallan(res)}
                              disabled={generatedPrintingKey === res.challan.id}
                            >
                              <Printer className="w-3 h-3" />
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              <div className="flex justify-end pt-2">
                <Button onClick={() => setGenerateDialogOpen(false)}>Done</Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Add / Edit Challan Dialog */}
      <Dialog open={challanOpen} onOpenChange={setChallanOpen}>
        <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Edit Fee Challan</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 pt-2">
            <div className="grid grid-cols-2 gap-2 border rounded-lg p-2 bg-muted/15">
              <div className="space-y-1">
                <Label className="text-[10px] font-bold text-muted-foreground uppercase">Student</Label>
                <Input
                  value={editingChallan?.student
                    ? `${editingChallan.student.fName} ${editingChallan.student.lName || ''} (${editingChallan.student.rollNumber || ''})`.trim()
                    : (editingChallan?.studentName || "")}
                  disabled
                  className="bg-muted/50 h-8 text-sm"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-[10px] font-bold text-muted-foreground uppercase">Due Date</Label>
                <Popover>
                  <PopoverTrigger asChild>
                    <Button
                      variant="outline"
                      className={cn("w-full h-8 text-xs justify-start text-left font-normal", !challanForm.dueDate && "text-muted-foreground")}
                    >
                      <CalendarIcon className="mr-2 h-4 w-4" />
                      {challanForm.dueDate ? format(challanForm.dueDate, "PPP") : "Pick due date"}
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-auto p-0" align="start">
                    <Calendar mode="single" selected={challanForm.dueDate} onSelect={(d) => setChallanForm({ ...challanForm, dueDate: d })} initialFocus />
                  </PopoverContent>
                </Popover>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-1">
                <Label className="text-xs">Base Tuition Amount</Label>
                <Input
                  type="number"
                  value={challanForm.amount}
                  disabled
                  className="bg-muted/50 h-8 text-sm"
                />
                <p className="text-[10px] text-muted-foreground">
                  Locked: Base tuition cannot be updated
                </p>
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Discount / Scholarship</Label>
                {(() => {
                  const isScholarship = Boolean(editingChallan && (
                    editingChallan.isScholarship100 ||
                    editingChallan.paidBy === '100% Scholarship' ||
                    editingChallan.paymentMode === 'Scholarship' ||
                    editingChallan.studentId?.isScholarship100 ||
                    editingChallan.student?.isScholarship100
                  ));
                  const editable = canGiveDiscount && !isScholarship;
                  const changed = Math.round(Number(challanForm.discount) || 0) !== Math.round(Number(challanForm.originalDiscount) || 0);
                  return (
                    <>
                      <Input
                        type="number"
                        min={0}
                        value={challanForm.discount}
                        onChange={(e) => setChallanForm({ ...challanForm, discount: e.target.value })}
                        disabled={!editable}
                        className={cn("h-8 text-sm", !editable && "bg-muted/50")}
                      />
                      {isScholarship ? (
                        <p className="text-[10px] text-emerald-600 font-medium leading-tight">Locked: 100% Scholarship concession cannot be modified</p>
                      ) : !canGiveDiscount ? (
                        <p className="text-[10px] text-muted-foreground leading-tight">You do not have permission to give discounts</p>
                      ) : (
                        <p className="text-[10px] text-muted-foreground leading-tight">Tuition only; cannot exceed the unpaid tuition</p>
                      )}
                      {editable && changed && (
                        <Input
                          value={challanForm.discountReason || ""}
                          onChange={(e) => setChallanForm({ ...challanForm, discountReason: e.target.value })}
                          placeholder="Reason for discount (required)"
                          className="h-8 text-xs mt-1"
                        />
                      )}
                    </>
                  );
                })()}
              </div>
            </div>

            <div className="space-y-2">
              <Label className="text-xs font-semibold uppercase text-muted-foreground">Select Additional Fee Heads</Label>
              <div className="grid grid-cols-2 gap-2">
                {feeHeads.filter(h => !h.isTuition).map(head => {
                  const hIdStr = extractId(head.id || head._id);
                  const isChecked = (challanForm.selectedHeads || []).some(id => extractId(id) === hIdStr);
                  return (
                    <div key={hIdStr} className="flex items-center space-x-2 p-2 border rounded hover:bg-slate-50">
                      <input
                        type="checkbox"
                        id={`edit-head-${hIdStr}`}
                        className="accent-primary h-4 w-4"
                        checked={isChecked}
                        onChange={(e) => {
                          const currentIds = (challanForm.selectedHeads || []).map(extractId);
                          if (e.target.checked) {
                            setChallanForm({ ...challanForm, selectedHeads: [...currentIds, hIdStr] });
                          } else {
                            setChallanForm({ ...challanForm, selectedHeads: currentIds.filter(id => id !== hIdStr) });
                          }
                        }}
                      />
                      <label htmlFor={`edit-head-${hIdStr}`} className="text-xs cursor-pointer flex-1 flex justify-between">
                        <span>{head.name}</span>
                        <span className="text-muted-foreground font-semibold">PKR {Number(head.amount || 0).toLocaleString()}</span>
                      </label>
                    </div>
                  );
                })}
              </div>

              {/* Custom Fee Head ('Other') */}
              <div className="border rounded-md p-2.5 bg-slate-50/50 space-y-2 mt-2">
                <div className="flex items-center space-x-2">
                  <input
                    type="checkbox"
                    id="edit-custom-other"
                    className="accent-primary h-4 w-4"
                    checked={challanForm.isOtherEnabled}
                    onChange={(e) => setChallanForm({ ...challanForm, isOtherEnabled: e.target.checked })}
                  />
                  <label htmlFor="edit-custom-other" className="text-xs font-semibold cursor-pointer">
                    Custom Fee Head ('Other' - Amount)
                  </label>
                </div>
                {challanForm.isOtherEnabled && (
                  <div className="grid grid-cols-2 gap-2 pt-1">
                    <div className="space-y-1">
                      <Label className="text-[10px] text-muted-foreground uppercase font-bold">Head Title</Label>
                      <Input
                        placeholder="e.g. Fine, Lab Charges, Other"
                        value={challanForm.otherName || ""}
                        onChange={(e) => setChallanForm({ ...challanForm, otherName: e.target.value })}
                        className="h-8 text-xs bg-white"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-[10px] text-muted-foreground uppercase font-bold">Amount (PKR)</Label>
                      <Input
                        type="number"
                        placeholder="0"
                        value={challanForm.otherAmount}
                        onChange={(e) => setChallanForm({ ...challanForm, otherAmount: e.target.value })}
                        className="h-8 text-xs bg-white"
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Live Financial Calculation Summary */}
            {(() => {
              const baseVal = Math.round(parseFloat(challanForm.amount) || 0);
              const headsTotal = buildEditHeads().reduce((sum, h) => sum + (Number(h.amount) || 0), 0);
              const arrearsVal = Math.round(parseFloat(challanForm.arrearsAmount) || 0);
              const discVal = Math.round(parseFloat(challanForm.discount) || 0);
              const effectiveRate = Number(
                editingChallan?.installment?.lateFeeRatePerDay ??
                editingChallan?.lateFeeRatePerDay ??
                lateFeeRatePerDay ??
                0
              );
              const hasDirectPayment = Number(editingChallan?.paidAmount || 0) > 0;
              const existingFine = Math.round(Number(editingChallan?.lateFeeAmount ?? editingChallan?.fineAmount ?? editingChallan?.snapshotLateFee ?? challanForm.fineAmount ?? 0));
              const dueChanged = challanForm.dueDate && (!editingChallan?.dueDate ||
                format(new Date(challanForm.dueDate), "yyyy-MM-dd") !== format(new Date(editingChallan.dueDate), "yyyy-MM-dd"));
              const lateVal = (!hasDirectPayment && dueChanged)
                ? (effectiveRate > 0 ? calculateLateFee(challanForm.dueDate, effectiveRate) : 0)
                : existingFine;
              const advApplied = Number(editingChallan?.advanceApplied || 0);
              const grossVal = baseVal + headsTotal + arrearsVal + lateVal;
              const netVal = Math.max(0, grossVal - discVal - advApplied);

              return (
                <div className="bg-slate-50 border rounded-lg p-3 space-y-1.5 text-xs">
                  <div className="flex justify-between text-muted-foreground">
                    <span>Base Tuition:</span>
                    <span className="font-medium text-foreground">PKR {baseVal.toLocaleString()}</span>
                  </div>
                  {headsTotal > 0 && (
                    <div className="flex justify-between text-muted-foreground">
                      <span>Additional Heads {challanForm.isOtherEnabled && Number(challanForm.otherAmount) > 0 ? `(incl. ${challanForm.otherName || 'Other'})` : ''}:</span>
                      <span className="font-medium text-foreground">+PKR {headsTotal.toLocaleString()}</span>
                    </div>
                  )}
                  {arrearsVal > 0 && (
                    <div className="flex justify-between text-muted-foreground">
                      <span>Carried Arrears:</span>
                      <span className="font-medium text-amber-600">+PKR {arrearsVal.toLocaleString()}</span>
                    </div>
                  )}
                  {lateVal > 0 && (
                    <div className="flex justify-between text-muted-foreground">
                      <span>Late Fee Fine {hasDirectPayment ? "(Frozen)" : "(Overdue)"}:</span>
                      <span className="font-medium text-rose-600">+PKR {lateVal.toLocaleString()}</span>
                    </div>
                  )}
                  {hasDirectPayment && lateVal > 0 && (
                    <p className="text-[10px] text-amber-600 italic">
                      Late fee increment stopped due to received payment
                    </p>
                  )}
                  {discVal > 0 && (
                    <div className="flex justify-between text-muted-foreground">
                      <span>Discount:</span>
                      <span className="font-medium text-emerald-600">-PKR {discVal.toLocaleString()}</span>
                    </div>
                  )}
                  {advApplied > 0 && (
                    <div className="flex justify-between text-muted-foreground">
                      <span>Advance Adjusted:</span>
                      <span className="font-medium text-purple-600">-PKR {advApplied.toLocaleString()}</span>
                    </div>
                  )}
                  <div className="border-t pt-1.5 flex justify-between font-bold text-sm">
                    <span>Net Total Payable:</span>
                    <span className="text-primary">PKR {netVal.toLocaleString()}</span>
                  </div>
                </div>
              );
            })()}

            <div className="space-y-1">
              <Label className="text-xs">Remarks</Label>
              <Textarea
                value={challanForm.remarks}
                onChange={(e) => setChallanForm({ ...challanForm, remarks: e.target.value })}
                placeholder="Optional notes..."
                className="text-xs min-h-[50px]"
              />
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t">
              <Button variant="outline" size="sm" onClick={() => setChallanOpen(false)}>Cancel</Button>
              <Button
                size="sm"
                onClick={handleSubmitChallan}
                disabled={updateChallanMutation.isPending}
              >
                {updateChallanMutation.isPending ? "Saving..." : "Update Challan"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Bulk Print Dialog */}
      <Dialog open={bulkPrintOpen} onOpenChange={setBulkPrintOpen}>
        <DialogContent className="max-w-md max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Bulk Print Challans</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label>Program</Label>
              <Select
                value={bulkPrintFilters.programId}
                onValueChange={(val) => setBulkPrintFilters({ ...bulkPrintFilters, programId: val, classId: "all", sectionId: "all" })}
              >
                <SelectTrigger><SelectValue placeholder="Select Program" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Programs</SelectItem>
                  {programs.map(p => <SelectItem key={p.id} value={p.id.toString()}>{p.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label>Class</Label>
              <Select
                value={bulkPrintFilters.classId}
                onValueChange={(val) => setBulkPrintFilters({ ...bulkPrintFilters, classId: val, sectionId: "all" })}
                disabled={bulkPrintFilters.programId === "all" || !bulkPrintFilters.programId}
              >
                <SelectTrigger><SelectValue placeholder="Select Class" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Classes</SelectItem>
                  {classes.filter(c => !bulkPrintFilters.programId || bulkPrintFilters.programId === "all" || extractId(c.programId || c.program) === bulkPrintFilters.programId).map(c => (
                    <SelectItem key={extractId(c)} value={extractId(c)}>{c.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label>Section</Label>
              <Select
                value={bulkPrintFilters.sectionId}
                onValueChange={(val) => setBulkPrintFilters({ ...bulkPrintFilters, sectionId: val })}
                disabled={bulkPrintFilters.classId === "all" || !bulkPrintFilters.classId || classes.find(c => extractId(c) === bulkPrintFilters.classId)?.allowSections === false}
              >
                <SelectTrigger><SelectValue placeholder="Select Section" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Sections</SelectItem>
                  {sections.filter(s => extractId(s.classId || s.class) === bulkPrintFilters.classId).map(s => (
                    <SelectItem key={extractId(s)} value={extractId(s)}>{s.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label>Session</Label>
              <Select
                value={bulkPrintFilters.sessionId}
                onValueChange={(val) => setBulkPrintFilters({ ...bulkPrintFilters, sessionId: val })}
              >
                <SelectTrigger><SelectValue placeholder="Select Session" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Sessions</SelectItem>
                  {academicSessions.map(s => (
                    <SelectItem key={extractId(s)} value={extractId(s)}>
                      {s.name} {s.isActive ? "(Current)" : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label>Month</Label>
              <MonthPicker
                value={bulkPrintFilters.month}
                onChange={(val) => setBulkPrintFilters({ ...bulkPrintFilters, month: val })}
                className="h-9 text-sm"
                placeholder="Select Month"
              />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t">
            <Button variant="outline" onClick={() => setBulkPrintOpen(false)}>Cancel</Button>
            <Button onClick={handleBulkPrint} disabled={bulkPrinting}>
              {bulkPrinting ? "Preparing..." : "Print Monthly Challans"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Bulk Preview Dialog */}
      <Dialog open={bulkPreviewOpen} onOpenChange={setBulkPreviewOpen}>
        <DialogContent className="max-w-6xl max-h-[90vh] flex flex-col">
          <DialogHeader>
            <DialogTitle className="flex justify-between items-center gap-4">
              <div className="flex flex-col">
                <span>Bulk Challan Preview</span>
                <span className="text-xs font-normal text-muted-foreground mt-1">
                  Showing first {Math.min(bulkChallansList.length, 5)} of {bulkChallansList.length} challans
                </span>
              </div>
              <Button onClick={finalizeBulkPrint} className="gap-2 bg-success hover:bg-success/90" disabled={bulkPreviewPrinting}>
                <Printer className="w-4 h-4" /> {bulkPreviewPrinting ? "Preparing..." : `Print All ${bulkChallansList.length} Challans`}
              </Button>
            </DialogTitle>
          </DialogHeader>
          <div className="flex-1 overflow-y-auto p-4 bg-muted/30 rounded-lg">
            <div dangerouslySetInnerHTML={{ __html: bulkPreviewContent }} />
          </div>
        </DialogContent>
      </Dialog>

      {/* Transaction History Dialog */}
      <Dialog open={historyDialogOpen} onOpenChange={setHistoryDialogOpen}>
        <DialogContent className="max-w-4xl">
          <DialogHeader>
            <DialogTitle className="flex items-center justify-between pr-6">
              <span>Transaction History - {selectedChallanForHistory?.challanNumber || selectedChallanForHistory?.challanNo}</span>
              {historyTransactions.length > 0 && (
                <Badge variant="outline" className="bg-emerald-50 text-emerald-700 border-emerald-200 text-xs font-semibold">
                  {historyTransactions.length} Transaction{historyTransactions.length > 1 ? 's' : ''}
                </Badge>
              )}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="border rounded-lg overflow-hidden">
              {isHistoryReceiptsLoading ? (
                <div className="py-8 text-center text-xs text-muted-foreground flex items-center justify-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin text-primary" />
                  Loading payment transactions...
                </div>
              ) : historyTransactions.length === 0 ? (
                <div className="py-8 text-center text-xs text-muted-foreground italic">
                  No payment transactions recorded for this challan yet.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader className="bg-slate-50">
                      <TableRow className="h-8">
                        <TableHead className="text-xs px-3 py-2 font-bold uppercase text-[10px]">Receipt #</TableHead>
                        <TableHead className="text-xs px-3 py-2 font-bold uppercase text-[10px]">Date & Time (12h)</TableHead>
                        <TableHead className="text-xs px-3 py-2 font-bold uppercase text-[10px] text-right">Amount Paid</TableHead>
                        <TableHead className="text-xs px-3 py-2 font-bold uppercase text-[10px]">Received By</TableHead>
                        <TableHead className="text-xs px-3 py-2 font-bold uppercase text-[10px]">Payment Mode</TableHead>
                        <TableHead className="text-xs px-3 py-2 font-bold uppercase text-[10px]">Deposit Account</TableHead>
                        <TableHead className="text-xs px-3 py-2 font-bold uppercase text-[10px]">Remarks</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {historyTransactions.map((tx, idx) => (
                        <TableRow key={tx.id || idx} className="h-9 hover:bg-muted/30">
                          <TableCell className="px-3 py-2 text-xs font-mono text-slate-600 font-medium whitespace-nowrap">
                            {tx.receiptNo}
                          </TableCell>
                          <TableCell className="px-3 py-2 text-xs text-slate-700 whitespace-nowrap">
                            {format12HourDateTime(tx.date, tx.time)}
                          </TableCell>
                          <TableCell className="px-3 py-2 text-xs font-bold font-mono text-emerald-700 text-right whitespace-nowrap">
                            PKR {formatAmount(tx.amount)}
                          </TableCell>
                          <TableCell className="px-3 py-2 text-xs font-medium text-slate-800 whitespace-nowrap">
                            {tx.receivedBy}
                          </TableCell>
                          <TableCell className="px-3 py-2 text-xs whitespace-nowrap">
                            <Badge variant="outline" className="text-[10px] uppercase font-semibold bg-slate-50">
                              {tx.paymentMode}
                            </Badge>
                          </TableCell>
                          <TableCell className="px-3 py-2 text-xs text-slate-700 font-medium whitespace-nowrap">
                            {tx.depositAccount}
                          </TableCell>
                          <TableCell className="px-3 py-2 text-[11px] italic text-muted-foreground max-w-[200px] truncate" title={tx.remarks !== '-' ? tx.remarks : ''}>
                            {tx.remarks}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>
            <div className="flex justify-end pt-2">
              <Button onClick={() => setHistoryDialogOpen(false)}>Close</Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Dialog */}
      <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Are you absolutely sure?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-3">
                {itemToDelete?.status === "PAID" ? (
                  <>
                    <div className="bg-destructive/10 border border-destructive/30 rounded-lg p-3 space-y-2">
                      <p className="font-semibold text-destructive text-sm flex items-center gap-1.5">
                        ⚠️ You are deleting a PAID challan
                      </p>
                      <ul className="list-disc pl-5 space-y-1 text-sm text-destructive/80">
                        <li>All recorded payments on this challan will be <strong>permanently erased</strong>.</li>
                        <li>Any installments that were <strong>settled</strong> by this payment will be restored to unpaid state.</li>
                        <li>The student's installment plan will be reset as if this challan was never paid.</li>
                      </ul>
                    </div>
                    <p className="font-bold text-destructive text-sm">
                      ⛔ This action is irreversible. Deleted payment records cannot be recovered.
                    </p>
                  </>
                ) : (
                  <div className="space-y-2">
                    <p className="text-sm">Are you sure you want to delete challan #{itemToDelete?.number}? This action will:</p>
                    <ul className="list-disc pl-5 space-y-1 text-sm">
                      <li>Restore the original amounts in the student's installment plan.</li>
                      <li>Remove the challan record permanently.</li>
                    </ul>
                    <p className="font-bold text-destructive text-sm mt-2">This action cannot be undone.</p>
                  </div>
                )}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction 
              onClick={() => {
                if (itemToDelete?.id) {
                  deleteChallanMutation.mutate(itemToDelete.id);
                }
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deleteChallanMutation.isPending ? "Deleting..." : (itemToDelete?.status === "PAID" ? "Delete Paid Challan" : "Delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Payment Dialog */}
      <PaymentDialog
        open={paymentDialogOpen}
        onOpenChange={setPaymentDialogOpen}
        challan={itemToPay}
        feeHeads={feeHeads}
        lateFeeRatePerDay={lateFeeRatePerDay}
        onPaymentSuccess={() => {
          queryClient.invalidateQueries({ queryKey: ['feeChallans'] });
          queryClient.invalidateQueries({ queryKey: ['extraChallans'] });
          queryClient.invalidateQueries({ queryKey: ['installmentSummary'] });
          queryClient.invalidateQueries({ queryKey: ['installmentPlans'] });
          queryClient.invalidateQueries({ queryKey: ['students'] });
          queryClient.invalidateQueries({ queryKey: ['wallets'] });
          queryClient.invalidateQueries({ queryKey: ['walletHistory'] });
        }}
      />

      {/* Payment reversal pane (payment flow v2) */}
      <ReversePaymentsPane
        open={Boolean(reverseChallan)}
        onOpenChange={(o) => { if (!o) setReverseChallan(null); }}
        challan={reverseChallan}
        onReversed={() => {
          queryClient.invalidateQueries({ queryKey: ['feeChallans'] });
          queryClient.invalidateQueries({ queryKey: ['installmentSummary'] });
          queryClient.invalidateQueries({ queryKey: ['installmentPlans'] });
        }}
      />

      {/* Challan Details Dialog */}
      <ChallanDetailsDialog
        open={detailsDialogOpen}
        onOpenChange={setDetailsDialogOpen}
        challan={selectedChallanDetails}
        feeHeads={feeHeads}
        feeChallans={feeChallans}
        classes={classes}
        programs={programs}
        academicSessions={academicSessions}
        lateFeeRatePerDay={lateFeeRatePerDay}
      />
    </div>
  );
};

export default ChallansTab;
