import React, { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { getChallanPaymentsV2, reverseFeePaymentV2, getExtraChallanPaymentsV2, reverseExtraPaymentV2, getHostelChallanPaymentsV2, reverseHostelPaymentV2 } from "@/services/api";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { Loader2, RotateCcw, AlertCircle } from "lucide-react";

const pkr = (n) => `PKR ${Math.round(Number(n || 0)).toLocaleString()}`;
const when = (d) => (d ? format(new Date(d), "dd MMM yyyy, hh:mm a") : "—");

/**
 * Side pane listing a challan's payments (payment flow v2) with a Reverse action.
 * Reversal undoes one payment completely (items, challan, wallet, advance credit, receipts) and keeps it as REVERSED.
 */
const FLOWS = {
  fee: { list: getChallanPaymentsV2, reverse: reverseFeePaymentV2, tuitionLabel: "Tuition" },
  extra: { list: getExtraChallanPaymentsV2, reverse: reverseExtraPaymentV2, tuitionLabel: "Tuition" },
  hostel: { list: getHostelChallanPaymentsV2, reverse: reverseHostelPaymentV2, tuitionLabel: "Hostel fee" },
};

export const ReversePaymentsPane = ({ open, onOpenChange, challan, onReversed, kind }) => {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const challanId = challan?.id || challan?._id;
  const isExtra = challan?.isExtra === true || challan?.challanType === "FEE_HEADS_ONLY";
  const flowKind = kind || (isExtra ? "extra" : "fee");
  const flow = FLOWS[flowKind];
  const [confirmingId, setConfirmingId] = useState(null);
  const [reason, setReason] = useState("");
  const [busyId, setBusyId] = useState(null);

  const { data: payments = [], isLoading, error } = useQuery({
    queryKey: ["challanPaymentsV2", flowKind, challanId],
    queryFn: () => flow.list(challanId),
    enabled: open && Boolean(challanId),
  });

  const startConfirm = (id) => {
    setConfirmingId(id);
    setReason("");
  };

  const reverse = async (payment) => {
    if (!reason.trim()) {
      toast({ title: "Enter a reason for the reversal", variant: "destructive" });
      return;
    }
    setBusyId(payment.id);
    try {
      await flow.reverse(payment.id, reason.trim());
      ["challanPaymentsV2", "feeChallans", "extraChallans", "studentFeeHistory", "studentFees", "students", "studentCredit", "wallets", "walletHistory", "walletTuitionLogs", "walletStats",
        "hostelChallans", "hostelChallansAll", "hostelRegistrationsAllList", "walletHostelLogs"]
        .forEach((key) => queryClient.invalidateQueries({ queryKey: [key] }));
      toast({ title: `Payment ${payment.paymentNo} reversed` });
      setConfirmingId(null);
      onReversed?.();
    } catch (err) {
      toast({ title: "Payment not reversed", description: err.message, variant: "destructive" });
    } finally {
      setBusyId(null);
    }
  };

  const student = challan?.student || challan?.studentId || challan?.hostelRegistration?.student;
  const studentName = student && typeof student === "object"
    ? `${student.fName || ""} ${student.lName || ""}`.trim()
    : (challan?.hostelRegistration?.externalName || "");

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full sm:max-w-md p-0 flex flex-col">
        <SheetHeader className="px-4 py-3 border-b text-left">
          <SheetTitle className="text-base">Payments · Challan #{challan?.challanNumber || challan?.challanNo}</SheetTitle>
          <SheetDescription className="text-xs">
            {studentName ? `${studentName} · ` : ""}Newest first. Reverse the newest payment first.
          </SheetDescription>
        </SheetHeader>

        <div className="flex-1 overflow-y-auto p-3 space-y-2">
          {isLoading && (
            <div className="flex items-center justify-center py-10 text-muted-foreground text-xs gap-2">
              <Loader2 className="w-4 h-4 animate-spin" /> Loading payments...
            </div>
          )}
          {error && (
            <div className="flex items-center gap-2 text-xs text-destructive p-2 border border-destructive/30 rounded-md">
              <AlertCircle className="w-4 h-4" /> {error.message || "Could not load payments"}
            </div>
          )}
          {!isLoading && !error && payments.length === 0 && (
            <p className="text-xs text-muted-foreground text-center py-10">No payments recorded on this challan through the new payment flow.</p>
          )}

          {payments.map((p) => {
            const reversed = p.status === "REVERSED";
            const confirming = confirmingId === p.id;
            const isLegacy = p.source === "LEGACY" || p.migratedFromLegacy;
            const parts = p.breakdown ? [
              ["Arrears", p.breakdown.arrears], [flow.tuitionLabel, p.breakdown.tuition],
              [flowKind === "hostel" ? "Late fee & fine" : "Late fee", p.breakdown.lateFee], ["Heads", p.breakdown.heads],
            ].filter(([, v]) => v > 0) : [];
            return (
              <div key={p.id} className={`rounded-md border p-2.5 text-xs space-y-1.5 ${reversed ? "bg-muted/40 opacity-75" : "bg-card"}`}>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-mono font-semibold">{p.paymentNo}</span>
                    <Badge variant="outline" className={`text-[10px] h-4 px-1 ${reversed ? "border-rose-300 text-rose-700 bg-rose-50" : "border-emerald-300 text-emerald-700 bg-emerald-50"}`}>
                      {reversed ? "Reversed" : "Posted"}
                    </Badge>
                    {p.source === "GENERATION_ADVANCE" && (
                      <Badge variant="outline" className="text-[10px] h-4 px-1 border-blue-300 text-blue-700 bg-blue-50">Advance at generation</Badge>
                    )}
                  </div>
                  <span className="text-muted-foreground">{when(p.paidDate)}</span>
                </div>

                <div className="grid grid-cols-2 gap-x-3 gap-y-0.5">
                  {p.cashAmount > 0 && <div>Cash: <span className="font-semibold">{pkr(p.cashAmount)}</span></div>}
                  {p.advanceUsed > 0 && <div>Advance credit: <span className="font-semibold">{pkr(p.advanceUsed)}</span></div>}
                  {p.discount?.amount > 0 && <div>Discount: <span className="font-semibold text-emerald-700">{pkr(p.discount.amount)}</span></div>}
                  {p.overpayment > 0 && <div>To advance credit: <span className="font-semibold text-blue-700">{pkr(p.overpayment)}</span></div>}
                </div>
                {parts.length > 0 && (
                  <div className="text-muted-foreground">Paid into: {parts.map(([k, v]) => `${k} ${pkr(v)}`).join(" · ")}</div>
                )}
                {p.discount?.amount > 0 && p.discount.reason && (
                  <div className="text-muted-foreground">Discount reason: {p.discount.reason}</div>
                )}
                <div className="text-muted-foreground">
                  {p.paymentMode}{p.walletName ? ` · ${p.walletName}` : ""} · by {p.recordedByName || "—"}
                </div>

                {isLegacy && (
                  <div className="text-[11px] text-muted-foreground bg-muted/50 border rounded px-2 py-1">
                    Recorded before item-level payments; shown for reference and cannot be reversed here.
                  </div>
                )}

                {!p.onThisChallan && (
                  <div className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1">
                    Paid {pkr(p.breakdown?.toThisChallan)} of this challan through newer challan #{p.challanNo}. Reverse it from that challan.
                  </div>
                )}

                {reversed && p.reversal && (
                  <div className="text-[11px] text-rose-700">
                    Reversed {when(p.reversal.reversedAt)} by {p.reversal.reversedByName || "—"}: {p.reversal.reason}
                  </div>
                )}

                {p.onThisChallan && !reversed && !isLegacy && (
                  confirming ? (
                    <div className="space-y-1.5 pt-1 border-t">
                      <Input
                        autoFocus
                        value={reason}
                        onChange={(e) => setReason(e.target.value)}
                        placeholder="Reason for reversal (required)"
                        className="h-7 text-xs"
                      />
                      <div className="flex justify-end gap-1.5">
                        <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setConfirmingId(null)} disabled={busyId === p.id}>
                          Cancel
                        </Button>
                        <Button size="sm" variant="destructive" className="h-7 text-xs" onClick={() => reverse(p)} disabled={busyId === p.id}>
                          {busyId === p.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "Confirm reversal"}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex justify-end pt-1">
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 text-xs gap-1 text-rose-700 border-rose-200 hover:bg-rose-50"
                        disabled={!p.canReverse}
                        title={p.canReverse ? "Undo this payment completely" : "Reverse the newer payment on this challan first"}
                        onClick={() => startConfirm(p.id)}
                      >
                        <RotateCcw className="w-3.5 h-3.5" /> Reverse
                      </Button>
                    </div>
                  )
                )}
              </div>
            );
          })}
        </div>
      </SheetContent>
    </Sheet>
  );
};

export default ReversePaymentsPane;
