import React, { useState, useEffect, useMemo, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  recordFeePayment,
  updateFeeChallan,
  getWallets,
  getStudentCreditBalance,
  payFeeChallanV2,
  getChallanPaymentsV2,
  payExtraChallanV2,
  getExtraChallanPaymentsV2,
} from "@/services/api";
import usePermissions from "@/hooks/usePermissions";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { Layers, AlertCircle, DollarSign, Wallet, Loader2, Clock, Info } from "lucide-react";
import { format } from "date-fns";
import {
  buildPaidTimestamp,
  getCurrentPaidTime,
  getTotalArrears,
  getSelectedHeadsTotal,
  calculateLateFee,
} from "./feeFinancialUtils";

// Whole days since 1970 for a "yyyy-MM-dd" string (calendar days, no time-zone drift)
const dayNumber = (d) => {
  const [y, m, dd] = String(d).slice(0, 10).split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, dd) / 86400000);
};

/**
 * Payment flow v2 late fee for a fee challan, as the server will charge it: days from the due date to the
 * paid date x rate per day; fixed at the stored amount once the challan has a real payment.
 */
const v2LateFeeFor = ({ challan, paidDate, payments, settingsRate }) => {
  const stored = Number(challan.lateFeeAmount ?? challan.snapshotLateFee ?? challan.lateFeeFine ?? 0);
  const rate = Number(challan.lateFeeRatePerDay || settingsRate || 0);
  const dueDay = challan.dueDate ? dayNumber(format(new Date(challan.dueDate), "yyyy-MM-dd")) : null;
  const paidDay = paidDate ? dayNumber(paidDate) : null;
  const daysLate = dueDay !== null && paidDay !== null ? Math.max(0, paidDay - dueDay) : 0;
  const frozen = Number(challan.paidAmount || 0) > 0 ||
    (payments || []).some(p => p.status === 'POSTED' && p.onThisChallan && p.source !== 'GENERATION_ADVANCE');
  return { stored, rate, daysLate, frozen, paidDay, lateFee: frozen ? stored : daysLate * rate };
};

export const PaymentDialog = ({
  open,
  onOpenChange,
  challan,
  feeHeads = [],
  lateFeeRatePerDay = 0,
  extraChallanLateFee = 0,
  onPaymentSuccess,
}) => {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  // Fetch wallets for deposit selection
  const { data: walletsData } = useQuery({
    queryKey: ['wallets'],
    queryFn: getWallets,
  });

  const wallets = useMemo(() => {
    if (Array.isArray(walletsData?.wallets)) return walletsData.wallets;
    if (Array.isArray(walletsData)) return walletsData;
    return [];
  }, [walletsData]);

  const activeWallets = useMemo(() => {
    return wallets.filter(w => w.status === 'ACTIVE' || !w.status);
  }, [wallets]);

  const { data: currentUser } = useQuery({
    queryKey: ['currentUser'],
  });
  const currentUserName = currentUser?.name || currentUser?.username || 'Super Admin';

  // Payment flow v2: switch from fee settings; challans already on v2 always use it
  const { hasAction } = usePermissions("Fee Management", "challans");
  const canDiscount = hasAction("discount");
  const [discountInput, setDiscountInput] = useState("");
  const [discountReason, setDiscountReason] = useState("");
  const [requestKey, setRequestKey] = useState("");

  const [paymentAmount, setPaymentAmount] = useState("");
  // Late fee included in the receiving amount; when the late fee changes (paid date edited), receiving follows
  const receivingLateFeeRef = useRef(null);
  const [selectedWalletId, setSelectedWalletId] = useState("");
  const [isPaymentLoading, setIsPaymentLoading] = useState(false);
  const [challanForm, setChallanForm] = useState({
    paidDate: format(new Date(), "yyyy-MM-dd"),
    paidTime: getCurrentPaidTime(),
    paymentMode: "Cash",
    paidBy: "Cash",
    receivedByName: "",
    remarks: "",
  });

  const studentId = challan?.studentId?._id || challan?.studentId || challan?.student?.id || challan?.student?._id;
  const { data: studentCreditData } = useQuery({
    queryKey: ['studentCredit', studentId],
    queryFn: () => getStudentCreditBalance(studentId),
    enabled: !!studentId && open,
  });

  // Payments already on this challan: after the first real payment the late fee no longer changes
  const challanKey = challan?.id || challan?._id;
  const isExtraChallan = challan?.isExtra === true || challan?.challanType === 'FEE_HEADS_ONLY';
  const { data: challanPayments = [] } = useQuery({
    queryKey: ['challanPaymentsV2', isExtraChallan ? 'extra' : 'fee', challanKey],
    queryFn: () => (isExtraChallan ? getExtraChallanPaymentsV2(challanKey) : getChallanPaymentsV2(challanKey)),
    enabled: open && Boolean(challanKey),
  });

  const availableCredit = Number(studentCreditData?.availableCredit || 0);
  const [useCredit, setUseCredit] = useState(false);
  const [creditToApply, setCreditToApply] = useState(0);

  useEffect(() => {
    if (challan && open) {
      setUseCredit(false);
      setCreditToApply(0);
      setDiscountInput("");
      setDiscountReason("");
      // One key per opened dialog: a double click or retry can never record the payment twice
      setRequestKey(
        (typeof crypto !== "undefined" && crypto.randomUUID)
          ? crypto.randomUUID()
          : `pay-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`
      );

      const isExtra = challan.isExtra === true || challan.challanType === 'FEE_HEADS_ONLY';
      const isClosed = ['PAID', 'VOID', 'SUPERSEDED', 'SETTLED'].includes(challan.status);
      const rate = isExtra
        ? Number(extraChallanLateFee || 0)
        : Number(lateFeeRatePerDay || challan.installment?.lateFeeRatePerDay || 0);

      const autoFee = (!isClosed && challan.dueDate && rate > 0)
        ? calculateLateFee(challan.dueDate, rate)
        : 0;

      const storedFee = isExtra
        ? Number(challan.lateFeeFine || 0)
        : Number(challan.lateFeeAmount ?? challan.snapshotLateFee ?? challan.lateFeeFine ?? 0);

      const addFee = Math.max(0, autoFee - storedFee);

      const baseAmount = Number(challan.basePayable ?? challan.snapshotBaseAmount ?? challan.amount ?? 0);
      const arrearsAmount = Number(challan.arrearsAmount ?? challan.snapshotArrearsAmount ?? 0);
      const headsAmount = Number(challan.headsAmount ?? getSelectedHeadsTotal(challan) ?? 0);
      const discount = Number(challan.discountAmount ?? challan.discount ?? 0);
      const advanceApplied = Number(challan.advanceApplied || 0);
      const directPaid = Number(
        challan.directPaidAmount != null
          ? challan.directPaidAmount
          : (challan.paidAmount != null && Number(challan.paidAmount) !== advanceApplied
              ? challan.paidAmount
              : 0)
      );
      const alreadyPaid = directPaid + advanceApplied;

      const baseTotal = isExtra
        ? Number(challan.totalAmount ?? 0)
        : Number(
            challan.grossAmount != null
              ? (Number(challan.grossAmount) - discount)
              : (baseAmount + arrearsAmount + headsAmount + storedFee - discount)
          );

      const effectiveTotal = baseTotal + addFee;
      const outstanding = Math.max(0, effectiveTotal - alreadyPaid);

      setPaymentAmount(outstanding.toString());
      receivingLateFeeRef.current = storedFee + addFee;
      setChallanForm(prev => ({
        paidDate: format(new Date(), "yyyy-MM-dd"),
        paidTime: getCurrentPaidTime(),
        paymentMode: "Cash",
        paidBy: "Cash",
        receivedByName: prev.receivedByName || currentUserName,
        remarks: challan.remarks || "",
      }));
    }
  }, [challan, open, lateFeeRatePerDay, extraChallanLateFee, currentUserName]);

  // Default wallet selection based on payment mode or United Bank Limited / main account
  useEffect(() => {
    if (activeWallets.length === 0) return;
    if (!selectedWalletId) {
      const ubl = activeWallets.find(w => /United Bank Limited/i.test(w.name));
      if (challanForm.paidBy === "Cash") {
        const cashWallet = activeWallets.find(w => w.type === "CASH");
        setSelectedWalletId(cashWallet ? (cashWallet._id || cashWallet.id).toString() : (ubl ? (ubl._id || ubl.id).toString() : (activeWallets[0]._id || activeWallets[0].id).toString()));
      } else if (challanForm.paidBy === "Bank Account") {
        const bankWallet = ubl || activeWallets.find(w => w.type === "BANK");
        setSelectedWalletId(bankWallet ? (bankWallet._id || bankWallet.id).toString() : (activeWallets[0]._id || activeWallets[0].id).toString());
      } else if (challanForm.paidBy === "Card") {
        const cardWallet = activeWallets.find(w => w.type === "CARD") || activeWallets.find(w => /card/i.test(w.name)) || ubl || activeWallets.find(w => w.type === "BANK");
        setSelectedWalletId(cardWallet ? (cardWallet._id || cardWallet.id).toString() : (activeWallets[0]._id || activeWallets[0].id).toString());
      } else {
        setSelectedWalletId(ubl ? (ubl._id || ubl.id).toString() : (activeWallets[0]._id || activeWallets[0].id).toString());
      }
    }
  }, [activeWallets, challanForm.paidBy, selectedWalletId]);

  const liveV2LateFee = challan
    ? v2LateFeeFor({
      challan,
      paidDate: challanForm.paidDate,
      payments: challanPayments,
      settingsRate: isExtraChallan ? extraChallanLateFee : (lateFeeRatePerDay || challan.installment?.lateFeeRatePerDay),
    }).lateFee
    : null;
  useEffect(() => {
    if (!open || liveV2LateFee === null || receivingLateFeeRef.current === null) return;
    const delta = liveV2LateFee - receivingLateFeeRef.current;
    if (delta === 0) return;
    receivingLateFeeRef.current = liveV2LateFee;
    setPaymentAmount(prev => String(Math.max(0, (parseFloat(prev) || 0) + delta)));
  }, [liveV2LateFee, open]);

  if (!challan) return null;

  const isExtraC = challan.isExtra === true || challan.challanType === 'FEE_HEADS_ONLY';
  const isClosed = ['PAID', 'VOID', 'SUPERSEDED', 'SETTLED'].includes(challan.status);
  const rate = isExtraC
    ? Number(extraChallanLateFee || 0)
    : Number(lateFeeRatePerDay || challan.installment?.lateFeeRatePerDay || 0);

  const autoLateFee = (!isClosed && challan.dueDate && rate > 0)
    ? calculateLateFee(challan.dueDate, rate)
    : 0;

  const storedLateFee = isExtraC
    ? Number(challan.lateFeeFine || 0)
    : Number(challan.lateFeeAmount ?? challan.snapshotLateFee ?? challan.lateFeeFine ?? 0);

  // Item-level flow (fee and extra challans): the late fee is counted from the due date to the paid date,
  // and is fixed after the first real payment
  const isFlowV2 = true;
  const v2 = v2LateFeeFor({ challan, paidDate: challanForm.paidDate, payments: challanPayments, settingsRate: rate });
  const { rate: v2Rate, daysLate, frozen: lateFeeFrozen, paidDay, lateFee: v2LateFee } = v2;
  const todayDay = dayNumber(format(new Date(), "yyyy-MM-dd"));
  const createdDay = challan.createdAt ? dayNumber(format(new Date(challan.createdAt), "yyyy-MM-dd")) : null;
  const paidDateProblem = paidDay === null ? "Pick the paid date."
    : paidDay > todayDay ? "The paid date cannot be in the future."
    : (createdDay !== null && paidDay < createdDay) ? "The paid date cannot be before the challan was made."
    : null;

  const lateFee = isFlowV2 ? v2LateFee : Math.max(storedLateFee, autoLateFee);
  const additionalLateFee = isFlowV2 ? v2LateFee - storedLateFee : Math.max(0, autoLateFee - storedLateFee);

  const base = isExtraC
    ? Number(challan.headsAmount ?? getSelectedHeadsTotal(challan) ?? (challan.amount || 0))
    : Number(challan.basePayable ?? challan.snapshotBaseAmount ?? challan.amount ?? 0);
  const arrears = Number(challan.arrearsAmount ?? challan.snapshotArrearsAmount ?? 0);
  const heads = Number(challan.headsAmount ?? getSelectedHeadsTotal(challan) ?? 0);
  const discount = Number(challan.discountAmount ?? challan.discount ?? 0);
  const advanceApplied = isExtraC ? 0 : Number(challan.advanceApplied || 0);
  const directPaid = Number(
    challan.directPaidAmount != null
      ? challan.directPaidAmount
      : (challan.paidAmount != null && (isExtraC || Number(challan.paidAmount) !== advanceApplied)
          ? challan.paidAmount
          : 0)
  );
  const alreadyPaid = directPaid + advanceApplied;

  const baseTotalDue = isExtraC
    ? Math.max(0, base + arrears + storedLateFee - discount)
    : Number(
        challan.grossAmount != null
          ? (Number(challan.grossAmount) - discount)
          : (base + arrears + heads + storedLateFee - discount)
      );

  const totalDue = baseTotalDue + additionalLateFee;
  const receiving = parseFloat(paymentAmount) || 0;
  const appliedCreditNum = useCredit ? (parseFloat(creditToApply) || 0) : 0;
  // Discount and advance credit apply to fee challans only (extra challans have neither)
  const useV2 = !isExtraC;
  const discountNum = useV2 ? (parseFloat(discountInput) || 0) : 0;
  const remaining = totalDue - alreadyPaid - discountNum - receiving - appliedCreditNum;
  const student = challan.student;
  const studentClass = challan.studentClass?.name || student?.class?.name || 'N/A';
  const selectedWallet = activeWallets.find(w => (w._id || w.id).toString() === selectedWalletId);

  const confirmPayment = async () => {
    if (!challan) return;
    if (isFlowV2 && paidDateProblem) {
      toast({ title: paidDateProblem, variant: "destructive" });
      return;
    }
    if (receiving <= 0 && appliedCreditNum <= 0 && discountNum <= 0) {
      toast({ title: "Please enter receiving amount or apply credit", variant: "destructive" });
      return;
    }

    const submissionDate = buildPaidTimestamp(challanForm.paidDate, challanForm.paidTime);
    const resolvedStaffOrAdmin = (challanForm.receivedByName || currentUserName || 'Super Admin').trim();
    const resolvedMode = challanForm.paymentMode || challanForm.paidBy || 'Cash';

    if (isExtraC) {
      if (receiving > (totalDue - alreadyPaid)) {
        toast({ title: "Overpayment not allowed", description: "Payment cannot exceed remaining challan amount.", variant: "destructive" });
        return;
      }
      if (!Number.isInteger(receiving) || receiving <= 0) {
        toast({ title: "Enter a whole rupee amount", variant: "destructive" });
        return;
      }
      if (!selectedWalletId) {
        toast({ title: "Select the wallet the cash was received into", variant: "destructive" });
        return;
      }
      setIsPaymentLoading(true);
      try {
        const result = await payExtraChallanV2(challan.id || challan._id, {
          requestKey,
          cash: receiving,
          paidDate: submissionDate,
          paymentMode: resolvedMode,
          walletId: selectedWalletId,
          remarks: challanForm.remarks || undefined,
        });
        queryClient.invalidateQueries({ queryKey: ['feeChallans'] });
        queryClient.invalidateQueries({ queryKey: ['extraChallans'] });
        queryClient.invalidateQueries({ queryKey: ['studentFeeHistory'] });
        queryClient.invalidateQueries({ queryKey: ['wallets'] });
        queryClient.invalidateQueries({ queryKey: ['walletHistory'] });
        queryClient.invalidateQueries({ queryKey: ['walletTuitionLogs'] });
        queryClient.invalidateQueries({ queryKey: ['walletStats'] });
        queryClient.invalidateQueries({ queryKey: ['challanPaymentsV2'] });
        toast({
          title: result?.duplicate ? "This payment was already recorded" : "Payment recorded successfully",
          description: result?.payment?.paymentNo ? `Payment ${result.payment.paymentNo}` : undefined,
        });
        onOpenChange(false);
        onPaymentSuccess?.();
      } catch (err) {
        toast({
          title: err.code === "CONFLICT" ? "Someone else changed this challan" : "Payment not recorded",
          description: err.message || "Failed to record payment",
          variant: "destructive",
        });
      } finally {
        setIsPaymentLoading(false);
      }
      return;
    }

    if (useV2) {
      const isWhole = (n) => Number.isInteger(n) && n >= 0;
      if (![receiving, appliedCreditNum, discountNum].every(isWhole)) {
        toast({ title: "Amounts must be whole rupees", variant: "destructive" });
        return;
      }
      if (discountNum > 0 && !discountReason.trim()) {
        toast({ title: "Enter a reason for the discount", variant: "destructive" });
        return;
      }
      if (receiving > 0 && !selectedWalletId) {
        toast({ title: "Select the wallet the cash was received into", variant: "destructive" });
        return;
      }
      setIsPaymentLoading(true);
      try {
        const result = await payFeeChallanV2(challan.id || challan._id, {
          requestKey,
          cash: receiving,
          advanceToUse: appliedCreditNum,
          discountAmount: discountNum,
          discountReason: discountReason.trim(),
          paidDate: submissionDate,
          paymentMode: resolvedMode,
          walletId: receiving > 0 ? selectedWalletId : undefined,
          remarks: challanForm.remarks || undefined,
        });
        ['feeChallans', 'extraChallans', 'studentFeeHistory', 'studentFees', 'students', 'studentCredit', 'wallets', 'walletHistory', 'walletTuitionLogs', 'walletStats']
          .forEach((key) => queryClient.invalidateQueries({ queryKey: [key] }));
        toast({
          title: result?.duplicate ? "This payment was already recorded" : "Payment recorded successfully",
          description: result?.payment?.paymentNo ? `Payment ${result.payment.paymentNo}${result?.overpayment > 0 ? ` · PKR ${Number(result.overpayment).toLocaleString()} moved to advance credit` : ''}` : undefined,
        });
        onOpenChange(false);
        onPaymentSuccess?.();
      } catch (err) {
        toast({
          title: err.code === "CONFLICT" ? "Someone else changed this challan" : "Payment not recorded",
          description: err.message || "Failed to record payment",
          variant: "destructive",
        });
      } finally {
        setIsPaymentLoading(false);
      }
      return;
    }

    // Regular installment challan payment
    setIsPaymentLoading(true);
    try {
      await recordFeePayment({
        challanId: challan.id,
        amount: receiving,
        useAdvanceCredit: appliedCreditNum,
        paymentMode: resolvedMode,
        paidBy: resolvedStaffOrAdmin,
        receivedByName: resolvedStaffOrAdmin,
        paidDate: submissionDate,
        remarks: challanForm.remarks || undefined,
        walletId: selectedWalletId || undefined,
      });
      queryClient.invalidateQueries({ queryKey: ['feeChallans'] });
      queryClient.invalidateQueries({ queryKey: ['extraChallans'] });
      queryClient.invalidateQueries({ queryKey: ['studentFeeHistory'] });
      queryClient.invalidateQueries({ queryKey: ['studentFees'] });
      queryClient.invalidateQueries({ queryKey: ['students'] });
      queryClient.invalidateQueries({ queryKey: ['studentCredit'] });
      queryClient.invalidateQueries({ queryKey: ['wallets'] });
      queryClient.invalidateQueries({ queryKey: ['walletHistory'] });
      queryClient.invalidateQueries({ queryKey: ['walletTuitionLogs'] });
      queryClient.invalidateQueries({ queryKey: ['walletStats'] });
      toast({ title: "Payment recorded successfully" });
      onOpenChange(false);
      onPaymentSuccess?.();
    } catch (err) {
      toast({ title: err.message || "Failed to record payment", variant: "destructive" });
    } finally {
      setIsPaymentLoading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="p-0 border-none" bodyClassName="p-0 gap-0">
        <DialogHeader className="px-3 py-2 border-b border-border flex flex-row items-center justify-between space-y-0 shrink-0">
          <div className="flex items-center gap-2">
            <div className="p-1.5 rounded-lg bg-primary/10 text-primary">
              <DollarSign className="w-4 h-4" />
            </div>
            <DialogTitle className="text-base font-bold text-foreground">
              {challan?.challanType === 'FEE_HEADS_ONLY' ? 'Pay Extra Challan' : 'Pay Student Fee'}
            </DialogTitle>
            <Badge variant="outline" className="text-xs font-mono font-semibold text-primary border-primary/30 bg-primary/5">
              #{challan.challanNumber || challan.challanNo}
            </Badge>
          </div>
        </DialogHeader>

        <div className="w-full p-3 space-y-2.5">
          {challan.status === 'VOID' && (
            <div className="bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/50 p-2 rounded-md flex items-center gap-2 text-amber-800 dark:text-amber-300 text-xs font-medium">
              <AlertCircle className="w-4 h-4 flex-shrink-0" />
              <div>
                This challan has been <span className="font-bold underline uppercase">Superseded</span>. Payment is disabled on this record.
              </div>
            </div>
          )}

          {/* Student Advance Credit Available Banner */}
          {availableCredit > 0 && !isExtraC && (
            <div className="p-2 rounded-md border border-emerald-200 bg-emerald-50/80 dark:bg-emerald-950/30 flex items-center justify-between text-xs">
              <div className="flex items-center gap-2">
                <Badge variant="outline" className="border-emerald-300 text-emerald-800 bg-emerald-100 font-bold text-[10px]">
                  Credit Available
                </Badge>
                <span className="text-emerald-900 dark:text-emerald-200 font-medium">
                  Student has <strong>PKR {availableCredit.toLocaleString()}</strong> in advance credit balance.
                </span>
              </div>
              <div className="flex items-center gap-2">
                <label htmlFor="apply-advance-credit-toggle" className="flex items-center gap-1.5 cursor-pointer font-semibold text-emerald-800 dark:text-emerald-300">
                  <input
                    type="checkbox"
                    id="apply-advance-credit-toggle"
                    className="accent-emerald-600 h-4 w-4 rounded"
                    checked={useCredit}
                    onChange={(e) => {
                      const isChecked = e.target.checked;
                      setUseCredit(isChecked);
                      const fullDue = Math.max(0, totalDue - alreadyPaid - discountNum);
                      if (isChecked) {
                        const maxApply = Math.min(availableCredit, fullDue);
                        setCreditToApply(maxApply);
                        setPaymentAmount(Math.max(0, fullDue - maxApply).toString());
                      } else {
                        setCreditToApply(0);
                        setPaymentAmount(fullDue.toString());
                      }
                    }}
                  />
                  <span>Apply Credit</span>
                </label>
                {useCredit && (
                  <Input
                    type="number"
                    className="h-6 w-24 text-xs font-bold text-center bg-white border-emerald-400"
                    value={creditToApply}
                    max={availableCredit}
                    onChange={(e) => {
                      const val = Math.min(availableCredit, Math.max(0, parseFloat(e.target.value) || 0));
                      setCreditToApply(val);
                      const fullDue = Math.max(0, totalDue - alreadyPaid - discountNum);
                      setPaymentAmount(Math.max(0, fullDue - val).toString());
                    }}
                  />
                )}
              </div>
            </div>
          )}

          <div className="w-full border border-border/80 rounded-lg overflow-x-auto shadow-xs bg-card">
            <table className="w-full border-collapse">
              <thead>
                <tr className="bg-muted/60 text-muted-foreground text-[11px] font-semibold text-center border-b border-border">
                  <th className="border-r border-border/50 py-1 px-1.5">Roll No</th>
                  <th className="border-r border-border/50 py-1 px-1.5">Student</th>
                  <th className="border-r border-border/50 py-1 px-1.5">Class</th>
                  <th className="border-r border-border/50 py-1 px-1.5">{challan.challanType === 'FEE_HEADS_ONLY' ? 'Type' : 'Month'}</th>
                  <th className="border-r border-border/50 py-1 px-1.5 min-w-[75px]">{challan.challanType === 'FEE_HEADS_ONLY' ? 'Total' : 'Base Fee'}</th>
                  <th className="border-r border-border/50 py-1 px-1.5 min-w-[70px]">Arrears</th>
                  <th className="border-r border-border/50 py-1 px-1.5 min-w-[70px]">Late Fee</th>
                  <th className="border-r border-border/50 py-1 px-1.5 min-w-[80px]">Total Due</th>
                  <th className="border-r border-border/50 py-1 px-1.5 min-w-[65px]">Paid</th>
                  {useV2 && (
                    <th className="border-r border-border/50 py-1 px-1.5 min-w-[90px]" title="Reduces the tuition still payable on this challan">Discount</th>
                  )}
                  <th className="border-r border-border/50 py-1 px-1.5 min-w-[110px]">
                    <div className="flex items-center justify-center gap-1">
                      <span>Receiving</span>
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-4 px-1.5 text-[9px] text-primary border-primary/30 hover:bg-primary/10 font-bold"
                        onClick={() => {
                          const full = Math.max(0, totalDue - alreadyPaid - discountNum - appliedCreditNum);
                          setPaymentAmount(full.toString());
                        }}
                      >
                        Fill All
                      </Button>
                    </div>
                  </th>
                  <th className="py-1 px-1.5 min-w-[80px]">Remaining</th>
                </tr>
              </thead>
              <tbody>
                <tr className="text-xs text-center bg-card hover:bg-muted/20 transition-colors">
                  <td className="border-r border-border/50 py-1 px-1.5 font-mono text-[11px]">{student?.rollNumber || '—'}</td>
                  <td className="border-r border-border/50 py-1 px-2 text-left">
                    <div className="font-semibold text-foreground text-xs">{student?.fName} {student?.lName}</div>
                    <div className="text-[10px] text-muted-foreground">{student?.fatherOrguardian || ''}</div>
                  </td>
                  <td className="border-r border-border/50 py-1 px-1.5 text-xs">{studentClass}</td>
                  <td className="border-r border-border/50 py-1 px-1.5 font-semibold text-foreground">
                    {challan.challanType === 'FEE_HEADS_ONLY' ? (
                      <Badge variant="outline" className="text-[10px] border-purple-400 text-purple-700 bg-purple-50">EXTRA CHALLAN</Badge>
                    ) : (
                      challan.month || (challan.installmentNo ? `Inst #${challan.installmentNo}` : 'N/A')
                    )}
                  </td>
                  <td className="border-r border-border/50 py-1 px-1.5 font-medium">
                    <div>{base.toLocaleString()}</div>
                    {heads > 0 && !isExtraC && (
                      <div className="text-[9px] text-purple-600 font-normal">+{heads.toLocaleString()} heads</div>
                    )}
                    {discount > 0 && (
                      <div className="text-[9px] text-emerald-600 font-normal">-{discount.toLocaleString()} disc</div>
                    )}
                  </td>
                  <td className="border-r border-border/50 py-1 px-1.5 text-orange-600 font-semibold">
                    {arrears > 0 ? (
                      <div>
                        <div>{arrears.toLocaleString()}</div>
                        {Array.isArray(challan.arrearAllocations) && challan.arrearAllocations.length > 0 && (
                          <div className="text-[9px] text-muted-foreground font-normal">
                            {challan.arrearAllocations.map(a => a.sourceMonth ? a.sourceMonth.slice(0, 3) : (a.sourceChallanNo ? `#${a.sourceChallanNo}` : (a.sourceInstallmentNumber ? `Inst #${a.sourceInstallmentNumber}` : 'Prior'))).join(', ')}
                          </div>
                        )}
                      </div>
                    ) : <span className="text-muted-foreground/60">0</span>}
                  </td>
                  <td className="border-r border-border/50 py-1 px-1.5 text-red-600 font-semibold">
                    {lateFee > 0 ? (
                      <div>
                        <div>{lateFee.toLocaleString()}</div>
                        {isFlowV2 ? (
                          <div className="text-[9px] text-red-500 font-normal italic">{lateFeeFrozen ? "Fixed" : "To paid date"}</div>
                        ) : autoLateFee > 0 && storedLateFee === 0 && (
                          <div className="text-[9px] text-red-500 font-normal italic">Auto accrued</div>
                        )}
                      </div>
                    ) : <span className="text-muted-foreground/60">0</span>}
                  </td>
                  <td className="border-r border-border/50 py-1 px-1.5 font-bold text-foreground">{totalDue.toLocaleString()}</td>
                  <td className="border-r border-border/50 py-1 px-1.5 text-emerald-600 font-semibold">
                    <div>{alreadyPaid.toLocaleString()}</div>
                    {advanceApplied > 0 && directPaid > 0 && (
                      <div className="text-[9px] text-muted-foreground font-normal">
                        Cash: {directPaid.toLocaleString()}, Adv: {advanceApplied.toLocaleString()}
                      </div>
                    )}
                    {advanceApplied > 0 && directPaid === 0 && (
                      <div className="text-[9px] text-blue-600 dark:text-blue-400 font-normal">
                        (Advance)
                      </div>
                    )}
                  </td>
                  {useV2 && (
                    <td className="border-r border-border/50 py-1 px-1.5">
                      <Input
                        type="number"
                        min={0}
                        step={1}
                        disabled={!canDiscount}
                        title={canDiscount ? "Discount on tuition (needs a reason)" : "You do not have permission to give discounts"}
                        placeholder="0"
                        className="h-7 text-center text-xs font-bold border-emerald-400/60 focus-visible:ring-emerald-500 text-emerald-700 disabled:opacity-60"
                        value={discountInput}
                        onChange={(e) => {
                          const val = e.target.value;
                          setDiscountInput(val);
                          const disc = parseFloat(val) || 0;
                          const fullDue = Math.max(0, totalDue - alreadyPaid - disc - appliedCreditNum);
                          setPaymentAmount(fullDue.toString());
                        }}
                      />
                    </td>
                  )}
                  <td className="border-r border-border/50 py-1 px-1.5">
                    <Input
                      type="number"
                      autoFocus
                      className="h-7 text-center text-xs font-bold border-primary/50 focus-visible:ring-primary text-foreground"
                      value={paymentAmount}
                      max={isExtraC ? Math.max(0, totalDue - alreadyPaid) : undefined}
                      onChange={(e) => {
                        let val = e.target.value;
                        if (isExtraC && val !== "") {
                          const maxPay = Math.max(0, totalDue - alreadyPaid);
                          if (parseFloat(val) > maxPay) {
                            val = maxPay.toString();
                          }
                        }
                        setPaymentAmount(val);
                      }}
                    />
                  </td>
                  <td className="py-1 px-1.5">
                    {remaining < 0 && !isExtraC ? (
                      <div className="bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 font-bold text-[11px] py-1 px-1.5 rounded text-center">
                        {Math.abs(remaining).toLocaleString()} Advance
                        <div className="text-[8px] font-normal opacity-80">Credit Ledger</div>
                      </div>
                    ) : remaining <= 0 ? (
                      <div className="text-emerald-600 font-bold text-xs">0 (Settled)</div>
                    ) : (
                      <div className="text-red-600 font-bold text-xs">{remaining.toLocaleString()}</div>
                    )}
                  </td>
                </tr>

                {/* Grand Total Row */}
                <tr className="bg-primary/5 text-foreground font-bold text-xs text-center border-t-2 border-primary/25">
                  <td colSpan={4} className="text-left px-3 py-1.5 border-r border-border/50 uppercase tracking-wider text-[11px] text-primary">
                    Grand Total {appliedCreditNum > 0 && <span className="text-emerald-600 text-[10px] normal-case">(incl. PKR {appliedCreditNum.toLocaleString()} credit)</span>}
                  </td>
                  <td className="border-r border-border/50 py-1.5 px-1">{base.toLocaleString()}</td>
                  <td className="border-r border-border/50 py-1.5 px-1 text-orange-600">{arrears.toLocaleString()}</td>
                  <td className="border-r border-border/50 py-1.5 px-1 text-red-600">{lateFee.toLocaleString()}</td>
                  <td className="border-r border-border/50 py-1.5 px-1 text-foreground font-extrabold">{totalDue.toLocaleString()}</td>
                  <td className="border-r border-border/50 py-1.5 px-1 text-emerald-600">{alreadyPaid.toLocaleString()}</td>
                  {useV2 && (
                    <td className="border-r border-border/50 py-1.5 px-1 text-emerald-700">{discountNum > 0 ? `-${discountNum.toLocaleString()}` : "0"}</td>
                  )}
                  <td className="border-r border-border/50 py-1.5 px-1 text-primary font-black">
                    {(parseFloat(paymentAmount) || 0).toLocaleString()}
                  </td>
                  <td className="py-1.5 px-1 font-bold">
                    {remaining < 0 && !isExtraC ? (
                      <span className="text-blue-600 text-[11px]">{Math.abs(remaining).toLocaleString()} (Adv)</span>
                    ) : remaining <= 0 ? (
                      <span className="text-emerald-600 text-xs">0</span>
                    ) : (
                      <span className="text-red-600 text-xs">{remaining.toLocaleString()}</span>
                    )}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          {useV2 && discountNum > 0 && (
            <div className="space-y-1">
              <Label className="text-xs font-semibold text-foreground">
                Discount Reason <span className="text-destructive">*</span>
              </Label>
              <Input
                value={discountReason}
                onChange={(e) => setDiscountReason(e.target.value)}
                placeholder="e.g. Sibling concession approved by Principal"
                className="h-8 text-xs"
              />
            </div>
          )}

          {challan?.challanType === 'FEE_HEADS_ONLY' && (challan?.heads?.length ?? 0) > 0 && (
            <div className="border border-purple-200 dark:border-purple-900/50 rounded-lg overflow-hidden">
              <div className="bg-purple-50/70 dark:bg-purple-950/30 px-3 py-1.5 border-b border-purple-200 dark:border-purple-900/50 flex items-center gap-2">
                <Layers className="w-3.5 h-3.5 text-purple-600" />
                <span className="text-xs font-semibold text-purple-800 dark:text-purple-300">Fee Heads Breakdown</span>
              </div>
              <div className="divide-y divide-purple-100 dark:divide-purple-900/30">
                {challan.heads.map((h, i) => (
                  <div key={i} className="flex justify-between items-center px-3 py-1.5 text-xs">
                    <span className="text-foreground">{h.headName || h.name || (typeof h.headId === 'object' ? h.headId?.name : null) || (feeHeads?.find?.(fh => (fh.id || fh._id) === (h.headId?._id || h.headId))?.name) || 'Fee Head'}</span>
                    <span className="font-medium text-foreground">PKR {Number(h.amount).toLocaleString()}</span>
                  </div>
                ))}
                {Number(challan.discount ?? 0) > 0 && (
                  <div className="flex justify-between items-center px-3 py-1.5 text-xs text-green-600">
                    <span>Discount</span>
                    <span className="font-medium">- PKR {Number(challan.discount).toLocaleString()}</span>
                  </div>
                )}
                {Number(challan.lateFeeFine ?? 0) > 0 && (
                  <div className="flex justify-between items-center px-3 py-1.5 text-xs text-red-600">
                    <span>Late Fee Fine</span>
                    <span className="font-medium">PKR {Number(challan.lateFeeFine).toLocaleString()}</span>
                  </div>
                )}
                <div className="flex justify-between items-center px-3 py-1.5 text-xs font-bold bg-purple-50/40 dark:bg-purple-950/20">
                  <span className="text-purple-900 dark:text-purple-200">Total Due</span>
                  <span className="text-purple-900 dark:text-purple-200">PKR {Number(challan.totalAmount ?? 0).toLocaleString()}</span>
                </div>
              </div>
            </div>
          )}

          <div className="space-y-2">
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-5 gap-2">
              <div className="space-y-1">
                <Label className="text-xs font-semibold text-foreground">Paid Date</Label>
                <Input
                  type="date"
                  value={challanForm.paidDate}
                  onChange={(e) => setChallanForm({ ...challanForm, paidDate: e.target.value })}
                  className="h-8 text-xs"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs font-semibold text-foreground">Paid Time</Label>
                <Input
                  type="time"
                  value={challanForm.paidTime}
                  onChange={(e) => setChallanForm({ ...challanForm, paidTime: e.target.value })}
                  className="h-8 text-xs"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs font-semibold text-foreground">Payment Mode</Label>
                <Select
                  value={challanForm.paymentMode || challanForm.paidBy || "Cash"}
                  onValueChange={(val) => {
                    setChallanForm({ ...challanForm, paymentMode: val, paidBy: val });
                    if (val === "Cash") {
                      const cashWallet = activeWallets.find(w => w.type === "CASH");
                      if (cashWallet) setSelectedWalletId((cashWallet._id || cashWallet.id).toString());
                    } else if (val === "Bank Account") {
                      const bankWallet = activeWallets.find(w => /United Bank Limited/i.test(w.name)) || activeWallets.find(w => w.type === "BANK");
                      if (bankWallet) setSelectedWalletId((bankWallet._id || bankWallet.id).toString());
                    } else if (val === "Card") {
                      const cardWallet = activeWallets.find(w => w.type === "CARD") || activeWallets.find(w => /card/i.test(w.name)) || activeWallets.find(w => /United Bank Limited/i.test(w.name)) || activeWallets.find(w => w.type === "BANK");
                      if (cardWallet) setSelectedWalletId((cardWallet._id || cardWallet.id).toString());
                    }
                  }}
                >
                  <SelectTrigger className="h-8 text-xs">
                    <SelectValue placeholder="Select payment mode" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="Cash">Cash</SelectItem>
                    <SelectItem value="Bank Account">Bank Account</SelectItem>
                    <SelectItem value="Card">Card</SelectItem>
                    <SelectItem value="JazzCash">JazzCash</SelectItem>
                    <SelectItem value="Easypaisa">Easypaisa</SelectItem>
                    <SelectItem value="Cheque">Cheque</SelectItem>
                    <SelectItem value="Other">Other</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label className="text-xs font-semibold text-foreground">Paid By / Received By</Label>
                <Input
                  type="text"
                  placeholder="Staff or Admin name"
                  value={challanForm.receivedByName !== undefined && challanForm.receivedByName !== "" ? challanForm.receivedByName : currentUserName}
                  readOnly
                  disabled
                  className="h-8 text-xs bg-muted cursor-not-allowed text-muted-foreground opacity-90 select-none"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs font-semibold text-foreground flex items-center gap-1">
                  <Wallet className="w-3 h-3 text-primary" />
                  Deposit to Wallet
                </Label>
                <Select value={selectedWalletId} onValueChange={setSelectedWalletId}>
                  <SelectTrigger className="h-8 text-xs">
                    <SelectValue placeholder={activeWallets.length === 0 ? "No active wallets" : "Select wallet"} />
                  </SelectTrigger>
                  <SelectContent>
                    {activeWallets.map(w => (
                      <SelectItem key={w._id || w.id} value={(w._id || w.id).toString()} className="text-xs">
                        {w.name} ({w.type})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            {isFlowV2 && (
              <div className="rounded-md border border-border bg-muted/30 text-xs">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2">
                  <span className="flex items-center gap-1.5 font-semibold text-foreground">
                    <Clock className="w-3.5 h-3.5 text-red-600" /> Late Fee Fine
                  </span>
                  <span className="text-muted-foreground">
                    Due <span className="text-foreground font-medium">{challan.dueDate ? format(new Date(challan.dueDate), "dd MMM yyyy") : "—"}</span>
                  </span>
                  <span className="text-muted-foreground">
                    Paid <span className="text-foreground font-medium">{challanForm.paidDate ? format(new Date(`${challanForm.paidDate}T00:00:00`), "dd MMM yyyy") : "—"}</span>
                  </span>
                  {lateFeeFrozen ? (
                    <span className="text-muted-foreground">Fixed after the first payment</span>
                  ) : (
                    <span className="text-muted-foreground">
                      {daysLate} {daysLate === 1 ? "day" : "days"} late × PKR {v2Rate.toLocaleString()}
                    </span>
                  )}
                  <span className="ml-auto font-bold text-red-600">PKR {lateFee.toLocaleString()}</span>
                </div>
                {paidDateProblem && (
                  <div className="flex items-center gap-1.5 px-3 py-1.5 border-t border-border text-destructive">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" /> {paidDateProblem}
                  </div>
                )}
                <div className="flex gap-2 px-3 py-2 border-t border-border text-[11px] text-muted-foreground leading-relaxed">
                  <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-primary" />
                  <ul className="space-y-0.5 list-disc pl-3.5">
                    <li>Set the paid date to the day the money was actually received.</li>
                    <li>The fine counts each day from the due date to the paid date. Paid on or before the due date: no fine.</li>
                    <li>The first payment fixes the fine. Later payments on this challan do not change it.</li>
                    <li>The paid date cannot be in the future or before the challan was made.</li>
                  </ul>
                </div>
              </div>
            )}

            <div className="space-y-1">
              <Label className="text-xs font-semibold text-foreground">Remarks</Label>
              <Textarea
                value={challanForm.remarks}
                onChange={(e) => setChallanForm({ ...challanForm, remarks: e.target.value })}
                rows={2}
                className="min-h-[46px] text-xs resize-none"
                placeholder="Optional payment remarks..."
              />
            </div>

            <div className="flex justify-end items-center gap-2 pt-1.5 border-t border-border">
              <Button
                variant="outline"
                size="sm"
                onClick={() => onOpenChange(false)}
                className="h-8 px-5 text-xs"
              >
                Close
              </Button>
              <Button
                size="sm"
                onClick={confirmPayment}
                disabled={isPaymentLoading || challan.status === 'VOID'}
                className="h-8 px-6 text-xs font-semibold bg-primary hover:bg-primary/90 text-primary-foreground shadow-xs"
              >
                {isPaymentLoading ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />
                    Processing...
                  </>
                ) : challan.status === 'VOID' ? (
                  "Superseded"
                ) : (
                  "Pay Fee"
                )}
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};
