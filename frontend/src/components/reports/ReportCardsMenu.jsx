import React, { useMemo, useState } from "react";
import { ArrowLeft, ArrowRight, FileSpreadsheet, Search, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

/** Colours for report card icons (the same set the Fee reports use). */
export const REPORT_CARD_COLORS = [
  "bg-[#2e694d]",
  "bg-[#c85a17]",
  "bg-[#4f46e5]",
  "bg-[#0369a1]",
  "bg-[#d97706]",
  "bg-[#dc2626]",
  "bg-[#7c3aed]",
  "bg-[#ea580c]",
  "bg-[#0891b2]",
  "bg-[#0d9488]",
];

/** "Back to ..." link shown at the top of every reports step. */
export const ReportBackButton = ({ label, onClick }) => (
  <Button
    variant="ghost"
    size="sm"
    onClick={onClick}
    className="gap-2 text-xs font-semibold text-muted-foreground hover:text-foreground -ml-1 h-8"
  >
    <ArrowLeft className="w-4 h-4" />
    {label}
  </Button>
);

/**
 * The reports menu: a header with search and a grid of report cards (the Fee reports layout).
 * @param {Array<{key, title, description, icon, iconBg}>} reports
 */
export const ReportCardsMenu = ({
  eyebrow,
  title,
  description,
  reports = [],
  onOpen,
  backLabel,
  onBack,
  searchPlaceholder = "Search reports...",
  emptyMessage = "You do not have permission to view any of these reports.",
}) => {
  const [search, setSearch] = useState("");
  const filtered = useMemo(() => {
    const q = search.toLowerCase().trim();
    if (!q) return reports;
    return reports.filter(
      (r) => r.title.toLowerCase().includes(q) || (r.description && r.description.toLowerCase().includes(q))
    );
  }, [reports, search]);

  return (
    <div className="space-y-4 max-w-full">
      {onBack && <ReportBackButton label={backLabel || "Back"} onClick={onBack} />}

      <div className="relative overflow-hidden rounded-2xl bg-[#fdfcf8] dark:bg-card border border-[#eae8df] dark:border-border p-5 sm:p-6 shadow-xs">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="min-w-0 max-w-2xl">
            {eyebrow && (
              <p className="text-[10.5px] font-bold tracking-[0.2em] text-[#8c887b] dark:text-muted-foreground uppercase mb-1">
                {eyebrow}
              </p>
            )}
            <h1 className="text-xl sm:text-2xl font-extrabold tracking-tight text-[#22211f] dark:text-foreground">
              {title}
            </h1>
            {description && (
              <p className="text-xs sm:text-[13px] text-[#66645d] dark:text-muted-foreground mt-1.5 leading-relaxed">
                {description}
              </p>
            )}
            <div className="w-10 h-1 bg-[#d97c38] rounded-full mt-2.5" />
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Badge variant="outline" className="font-mono text-xs bg-white dark:bg-card px-3 py-1 border-[#eae8df]">
              {reports.length} Report Modules Available
            </Badge>
          </div>
        </div>

        <div className="mt-4 pt-3 border-t border-[#f0eee6] dark:border-border/60 flex items-center justify-between gap-3">
          <div className="relative w-full max-w-sm">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
            <Input
              type="text"
              placeholder={searchPlaceholder}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-8 pr-8 h-8 text-xs bg-white dark:bg-background border-[#eae8df] dark:border-border rounded-xl"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>
      </div>

      {reports.length === 0 ? (
        <Card className="border-dashed">
          <CardContent className="p-10 text-center text-sm text-muted-foreground">{emptyMessage}</CardContent>
        </Card>
      ) : filtered.length === 0 ? (
        <Card className="border-dashed">
          <CardContent className="p-10 text-center text-sm text-muted-foreground">
            No reports found matching "{search}".
          </CardContent>
        </Card>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {filtered.map((rep) => {
            const Icon = rep.icon || FileSpreadsheet;
            return (
              <div
                key={rep.key}
                role="button"
                tabIndex={0}
                onClick={() => onOpen(rep.key)}
                onKeyDown={(e) => { if (e.key === "Enter") onOpen(rep.key); }}
                className="group relative overflow-hidden rounded-2xl bg-[#fdfcf8] dark:bg-card border border-[#eae8df] dark:border-border p-4 sm:p-5 flex flex-col justify-between shadow-xs hover:border-primary/80 hover:shadow-md transition-all duration-200 cursor-pointer"
              >
                <div>
                  <div className={`w-10 h-10 rounded-xl ${rep.iconBg || "bg-primary"} flex items-center justify-center text-white shadow-xs shrink-0 mb-3.5`}>
                    <Icon className="w-5 h-5 text-white" strokeWidth={2.2} />
                  </div>
                  <h3 className="font-bold text-sm sm:text-base text-[#22211f] dark:text-foreground tracking-tight group-hover:text-primary transition-colors leading-snug">
                    {rep.title}
                  </h3>
                  <p className="mt-2 text-xs text-[#6e6b62] dark:text-muted-foreground leading-relaxed line-clamp-3">
                    {rep.description}
                  </p>
                </div>
                <div className="mt-5 pt-3 border-t border-[#f0eee6] dark:border-border/60">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpen(rep.key);
                    }}
                    className="w-full justify-between text-xs font-semibold shadow-2xs bg-white dark:bg-background hover:bg-primary/5 text-slate-800 dark:text-foreground border-slate-200 dark:border-border group-hover:border-primary/40 h-8"
                  >
                    <span className="flex items-center gap-1.5 truncate">Open Report</span>
                    <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform text-muted-foreground group-hover:text-primary" />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default ReportCardsMenu;
