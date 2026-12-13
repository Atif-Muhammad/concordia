import React, { Fragment, useState } from "react";
import { ChevronDown, ChevronRight, FileDown, MessageSquare, Printer, User } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { getStatusColor } from "@/pages/front-office/ComplaintTab";
import { printOrExportPdfReport } from "./reportExport";

const TIMELINE_COLUMNS = [
  { key: "day", label: "Day" },
  { key: "at", label: "When" },
  { key: "step", label: "Step" },
  { key: "detail", label: "Details" },
  { key: "by", label: "By" },
];

const STEP_DOT = {
  Created: "bg-[#F7941E]",
  Status: "bg-blue-500",
  Escalation: "bg-red-500",
  Priority: "bg-amber-500",
  "Target date": "bg-violet-500",
  Assigned: "bg-emerald-500",
  Remark: "bg-slate-400",
};

/**
 * Complaints behind a staff / student row of the complaint reports (#54 / #55).
 * Each complaint opens beneath to show its lifespan: every recorded step and remark, oldest first.
 */
export default function ComplaintListDialog({ dialog, onClose }) {
  const { toast } = useToast();
  const [openCase, setOpenCase] = useState(null);
  const columns = dialog?.columns || [];
  const rows = dialog?.rows || [];

  const print = (format) =>
    printOrExportPdfReport(
      {
        meta: {},
        report: { title: dialog.title },
        columns,
        rows,
        secondaryTables: rows.map((r) => ({
          title: `${r.caseId} — ${r.subject} · ${r.status} · ${r.lifespan}`,
          columns: TIMELINE_COLUMNS,
          rows: r.timeline || [],
        })),
      },
      { format, toast }
    );

  return (
    <Dialog open={Boolean(dialog)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-5xl max-h-[85vh] overflow-y-auto p-0 gap-0">
        <DialogHeader className="px-5 py-4 bg-[#F7941E]/10 border-b border-[#F7941E]/30 space-y-0">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pr-6">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 rounded-xl bg-[#F7941E] flex items-center justify-center text-white shadow-sm shrink-0">
                <MessageSquare className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <DialogTitle className="text-base font-bold text-[#22211f] dark:text-foreground truncate">
                  {dialog?.title}
                </DialogTitle>
                <DialogDescription className="text-xs">
                  Click a complaint to see every step it went through.
                </DialogDescription>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <Button
                variant="outline"
                size="sm"
                className="h-8 text-xs gap-1.5 bg-white border-[#F7941E]/50 text-[#c26a0a] hover:bg-[#F7941E]/10"
                onClick={() => print("PRINT")}
                disabled={!rows.length}
              >
                <Printer className="w-3.5 h-3.5" />
                Print
              </Button>
              <Button
                size="sm"
                className="h-8 text-xs gap-1.5 bg-[#F7941E] hover:bg-[#e08212] text-white"
                onClick={() => print("PDF")}
                disabled={!rows.length}
              >
                <FileDown className="w-3.5 h-3.5" />
                PDF
              </Button>
            </div>
          </div>
        </DialogHeader>

        <div className="p-4">
          <div className="rounded-lg border border-[#F7941E]/30 overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="bg-[#F7941E]/15 text-[#7a4106] dark:text-orange-200">
                  <th className="w-8" />
                  {columns.map((c) => (
                    <th key={c.key} className="text-left font-semibold px-3 py-2 whitespace-nowrap">{c.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={columns.length + 1} className="text-center text-muted-foreground py-6">
                      {dialog?.emptyText || "No complaints."}
                    </td>
                  </tr>
                ) : (
                  rows.map((r, idx) => {
                    const key = `${r.caseId}-${r.involvement || ""}-${idx}`;
                    const isOpen = openCase === key;
                    return (
                      <Fragment key={key}>
                        <tr
                          className={`border-t cursor-pointer transition-colors ${isOpen ? "bg-[#F7941E]/10" : "hover:bg-[#F7941E]/5"}`}
                          onClick={() => setOpenCase(isOpen ? null : key)}
                        >
                          <td className="pl-3 text-[#F7941E]">
                            {isOpen ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                          </td>
                          {columns.map((c) => (
                            <td key={c.key} className="px-3 py-2 align-top">
                              {c.key === "status" ? (
                                <span className={`inline-block px-2 py-0.5 rounded-full text-[11px] font-semibold border whitespace-nowrap ${getStatusColor(r.status)}`}>
                                  {r.status}
                                </span>
                              ) : c.key === "caseId" ? (
                                <span className="font-mono whitespace-nowrap">{r.caseId}</span>
                              ) : (
                                <span className="[overflow-wrap:anywhere]">
                                  {r[c.key] ?? "—"}
                                  {c.key === "priority" && r.escalated && (
                                    <span className="ml-1 inline-block px-1.5 rounded-full text-[10px] font-semibold border bg-red-50 text-red-700 border-red-200">
                                      Escalated
                                    </span>
                                  )}
                                </span>
                              )}
                            </td>
                          ))}
                        </tr>
                        {isOpen && (
                          <tr className="bg-[#fdfcf8] dark:bg-muted/20">
                            <td />
                            <td colSpan={columns.length} className="px-3 pb-4 pt-2">
                              <div className="text-[11px] font-semibold uppercase tracking-wider text-[#8c887b] mb-2">
                                Lifespan{r.targetDate ? ` · target ${r.targetDate}` : ""}
                              </div>
                              <ol className="relative border-l-2 border-[#F7941E]/30 ml-1.5 space-y-3">
                                {(r.timeline || []).map((t, i) => (
                                  <li key={i} className="pl-4 relative">
                                    <span className={`absolute -left-[7px] top-1 w-3 h-3 rounded-full ring-2 ring-white ${STEP_DOT[t.step] || "bg-slate-400"}`} />
                                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                                      <span className="font-semibold text-[#c26a0a]">{t.day}</span>
                                      <span>{t.at}</span>
                                      <span className="px-1.5 py-0 rounded bg-muted text-foreground font-medium">{t.step}</span>
                                      <span className="flex items-center gap-1">
                                        <User className="w-3 h-3" />
                                        {t.by}
                                      </span>
                                    </div>
                                    <p className="text-xs text-foreground mt-0.5 whitespace-pre-wrap [overflow-wrap:anywhere]">{t.detail}</p>
                                  </li>
                                ))}
                              </ol>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
