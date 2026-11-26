import React, { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import DashboardLayout from "@/components/DashboardLayout";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  FileBarChart2, History, Loader2, Search, ArrowLeft, ArrowRight,
  UserPlus, Users, DollarSign, GraduationCap, CalendarCheck, BookOpen,
  BriefcaseBusiness, Wallet, TrendingUp, PhoneCall, AlertCircle, Bed,
  Boxes, Crown, Layers, ChevronRight, X, Sparkles, FolderOpen
} from "lucide-react";
import ReportEngineView from "@/components/reports/ReportEngineView";
import { getReportCatalog } from "../../config/apis";
import { cn } from "@/lib/utils";

// Rotating earthy squircle colors matching Concordia ERP ModuleHub style
const SQUIRCLE_BG_CLASSES = [
  "bg-[#c85a17]", // Burnt orange
  "bg-[#3d5a45]", // Deep sage / forest green
  "bg-[#b88628]", // Ochre / amber mustard
  "bg-[#2d4d3a]", // Pine green
  "bg-[#3b5943]", // Forest green
  "bg-[#9e4317]", // Rust terracotta
  "bg-[#335c4b]", // Spruce green
  "bg-[#ab7022]", // Rich amber
];

// Pastel watercolor SVG blobs for card top-right corners
const CORNER_BLOBS = [
  (
    <svg viewBox="0 0 100 100" fill="none" className="absolute -top-3 -right-3 w-28 h-28 pointer-events-none opacity-80 dark:opacity-20 z-0">
      <path d="M40 0 C65 5 95 25 100 60 C100 80 85 95 65 90 C40 85 15 65 10 40 C5 15 20 -5 40 0 Z" fill="#fbeee3" />
    </svg>
  ),
  (
    <svg viewBox="0 0 100 100" fill="none" className="absolute -top-3 -right-3 w-28 h-28 pointer-events-none opacity-80 dark:opacity-20 z-0">
      <path d="M30 0 C60 10 90 20 100 50 C105 75 80 100 55 95 C30 90 10 70 5 45 C0 20 10 -5 30 0 Z" fill="#e8f0ea" />
    </svg>
  ),
  (
    <svg viewBox="0 0 100 100" fill="none" className="absolute -top-3 -right-3 w-28 h-28 pointer-events-none opacity-80 dark:opacity-20 z-0">
      <path d="M50 0 C75 10 95 35 100 65 C95 85 70 95 45 90 C25 85 5 60 0 35 C-5 10 25 -5 50 0 Z" fill="#fbf4e6" />
    </svg>
  ),
  (
    <svg viewBox="0 0 100 100" fill="none" className="absolute -top-3 -right-3 w-28 h-28 pointer-events-none opacity-80 dark:opacity-20 z-0">
      <path d="M35 0 C65 5 90 30 100 55 C100 80 75 90 50 85 C25 80 5 65 0 40 C-5 15 15 -5 35 0 Z" fill="#eaf2ec" />
    </svg>
  ),
  (
    <svg viewBox="0 0 100 100" fill="none" className="absolute -top-3 -right-3 w-28 h-28 pointer-events-none opacity-80 dark:opacity-20 z-0">
      <path d="M45 0 C70 15 95 30 100 60 C90 85 65 95 40 85 C15 75 5 50 0 25 C-5 5 20 -10 45 0 Z" fill="#f8efe6" />
    </svg>
  ),
  (
    <svg viewBox="0 0 100 100" fill="none" className="absolute -top-3 -right-3 w-28 h-28 pointer-events-none opacity-80 dark:opacity-20 z-0">
      <path d="M25 0 C55 10 85 25 100 55 C95 80 75 95 50 90 C25 85 10 65 5 35 C0 10 5 -5 25 0 Z" fill="#ebf1ec" />
    </svg>
  ),
];

// Rich metadata, icons and descriptions for each category
const getReportNumber = (rep, index) => {
  if (typeof rep?.pageNumber === "number" && rep.pageNumber >= 2) {
    return rep.pageNumber - 1;
  }
  if (rep?.pageNumber) return rep.pageNumber;
  return (index ?? 0) + 1;
};

const CATEGORY_CONFIGS = {
  "Admissions": {
    icon: UserPlus,
    description: "Inquiry pipeline, application registers, conversion funnel, and missing documents.",
  },
  "Students": {
    icon: Users,
    description: "Student admission and withdrawl register, class & section strength, 360° student profiles, and status changes.",
  },
  "Fee Management": {
    icon: DollarSign,
    description: "Daily collections, fee heads, installment plans, overdue defaulters, ageing & reconciliation.",
  },
  "Examination": {
    icon: GraduationCap,
    description: "Institutional analysis, class gazettes, student transcripts, subject performance & position holders.",
  },
  "Attendance": {
    icon: CalendarCheck,
    description: "Daily class sheets, monthly registers, absenteeism trends, and student leave summaries.",
  },
  "Academics": {
    icon: BookOpen,
    description: "Department & program directories, subject allocations, and master timetable schedules.",
  },
  "Staff": {
    icon: BriefcaseBusiness,
    description: "Employee master directory, department allocations, and staff leave tracking.",
  },
  "HR & Payroll": {
    icon: Wallet,
    description: "Monthly salary registers, payment status, staff compensation breakdown, and payroll slips.",
  },
  "Finance": {
    icon: TrendingUp,
    description: "Income vs expense statements, cash & bank ledgers, fee income reconciliation, and profit & loss.",
  },
  "Front Office": {
    icon: PhoneCall,
    description: "Visitor logs, reception register, parent-student inquiries, and front-desk tracking.",
  },
  "Complaints": {
    icon: AlertCircle,
    description: "Grievance tracking, resolution time, priority escalations, and satisfaction logs.",
  },
  "Boarding": {
    icon: Bed,
    description: "Hostel room occupancy, bed availability, boarding fee ledger, and resident registers.",
  },
  "Inventory": {
    icon: Boxes,
    description: "Stock on hand, purchase orders, goods received notes (GRN), and inventory movements.",
  },
  "Executive Dashboard": {
    icon: Crown,
    description: "High-level institutional overview, multi-module KPIs, and executive summaries.",
  },
  "Combined": {
    icon: Layers,
    description: "Cross-module analytics joining attendance, fee defaults, academic results, and student risk watchlist.",
  },
  "Report Centre": {
    icon: History,
    description: "System export logs, audit trail of generated reports, and activity history.",
  },
};

const CATEGORY_ORDER = [
  "Admissions",
  "Students",
  "Fee Management",
  "Examination",
  "Attendance",
  "Academics",
  "Staff",
  "HR & Payroll",
  "Finance",
  "Front Office",
  "Complaints",
  "Boarding",
  "Inventory",
  "Executive Dashboard",
  "Combined",
  "Report Centre",
];

const ReportCentre = () => {
  const [searchParams, setSearchParams] = useSearchParams();

  const urlKey = searchParams.get("key") || "";
  const urlCat = searchParams.get("category") || "";

  const [selectedKey, setSelectedKey] = useState(urlKey);
  const [selectedCategory, setSelectedCategory] = useState(urlCat === "All" ? "" : urlCat);
  const [searchText, setSearchText] = useState("");
  const [categorySearchText, setCategorySearchText] = useState("");
  const [initialFilters, setInitialFilters] = useState({});

  const { data: catalogData, isLoading: catalogLoading } = useQuery({
    queryKey: ["report-catalog"],
    queryFn: getReportCatalog,
    staleTime: 60_000,
  });

  // Sanitize catalog reports matching business requirements
  const reports = useMemo(() => {
    return (catalogData?.reports || [])
      .filter((r) => r.key !== "exam-marks-verification" && r.title?.toLowerCase() !== "marks entry & verification status")
      .map((r) => {
        if (r.inlineActions) {
          return {
            ...r,
            inlineActions: r.inlineActions.filter(
              (a) => a.key !== "save-grade-scheme" && a.label?.toLowerCase() !== "grading setup"
            ),
          };
        }
        return r;
      });
  }, [catalogData]);

  // Group reports by module category
  const reportsByCategory = useMemo(() => {
    const map = new Map();
    reports.forEach((rep) => {
      const cat = rep.module || "General";
      if (!map.has(cat)) map.set(cat, []);
      map.get(cat).push(rep);
    });
    return map;
  }, [reports]);

  // Ordered list of available categories with reports
  const categories = useMemo(() => {
    const presentCats = new Set(reportsByCategory.keys());
    const ordered = CATEGORY_ORDER.filter((c) => presentCats.has(c));
    // Append any extra category from DB not in predefined order
    presentCats.forEach((c) => {
      if (!ordered.includes(c)) ordered.push(c);
    });
    return ordered;
  }, [reportsByCategory]);

  // Sync state with URL changes (e.g. browser back/forward or external navigation)
  useEffect(() => {
    if (urlKey) {
      setSelectedKey(urlKey);
      // Auto-detect category if not set in URL
      if (!urlCat) {
        const matching = reports.find((r) => r.key === urlKey);
        if (matching?.module) {
          setSelectedCategory(matching.module);
        }
      } else {
        setSelectedCategory(urlCat === "All" ? "" : urlCat);
      }
    } else {
      setSelectedKey("");
      setSelectedCategory(urlCat === "All" ? "" : urlCat);
    }
  }, [urlKey, urlCat, reports]);

  // Handle global search across all reports
  const globalSearchResults = useMemo(() => {
    if (!searchText.trim()) return [];
    const q = searchText.trim().toLowerCase();
    return reports.filter((r) => {
      const repNum = getReportNumber(r);
      return (
        r.title.toLowerCase().includes(q) ||
        (r.purpose && r.purpose.toLowerCase().includes(q)) ||
        (r.module && r.module.toLowerCase().includes(q)) ||
        String(repNum).includes(q) ||
        String(r.pageNumber).includes(q)
      );
    });
  }, [reports, searchText]);

  // Reports within the selected category (with optional in-category filter)
  const categoryReports = useMemo(() => {
    if (!selectedCategory) return [];
    const list = reportsByCategory.get(selectedCategory) || [];
    if (!categorySearchText.trim()) return list;
    const q = categorySearchText.trim().toLowerCase();
    return list.filter((r) => {
      const repNum = getReportNumber(r);
      return (
        r.title.toLowerCase().includes(q) ||
        (r.purpose && r.purpose.toLowerCase().includes(q)) ||
        String(repNum).includes(q) ||
        String(r.pageNumber).includes(q)
      );
    });
  }, [reportsByCategory, selectedCategory, categorySearchText]);

  // Navigation handlers
  const handleSelectCategory = (categoryName) => {
    setCategorySearchText("");
    setSelectedCategory(categoryName);
    setSelectedKey("");
    if (categoryName) {
      setSearchParams({ category: categoryName });
    } else {
      setSearchParams({});
    }
  };

  const handleOpenReport = (key, filters = {}) => {
    setInitialFilters(filters);
    setSelectedKey(key);
    const targetRep = reports.find((r) => r.key === key);
    const cat = targetRep?.module || selectedCategory;
    if (cat) {
      setSelectedCategory(cat);
      setSearchParams({ category: cat, key });
    } else {
      setSearchParams({ key });
    }
  };

  const handleBackToCategories = () => {
    setSelectedCategory("");
    setSelectedKey("");
    setSearchText("");
    setCategorySearchText("");
    setSearchParams({});
  };

  const handleBackToCategoryReports = () => {
    setSelectedKey("");
    setCategorySearchText("");
    if (selectedCategory) {
      setSearchParams({ category: selectedCategory });
    } else {
      setSearchParams({});
    }
  };

  const activeReportMeta = reports.find((r) => r.key === selectedKey);

  return (
    <DashboardLayout>
      <div className="space-y-5 max-w-full overflow-x-hidden">
      
        {/* Breadcrumb strip for drilldown clarity */}
        {(selectedCategory || selectedKey) && (
          <div className="flex items-center flex-wrap gap-1.5 text-xs text-slate-500 bg-primary/5 border border-primary/20 rounded-lg px-3 py-1.5">
            <button
              type="button"
              onClick={handleBackToCategories}
              className="text-primary hover:underline font-medium flex items-center gap-1 cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5" /> Report Centre
            </button>
            {selectedCategory && (
              <>
                <span className="text-slate-400">/</span>
                {selectedKey ? (
                  <button
                    type="button"
                    onClick={handleBackToCategoryReports}
                    className="text-primary hover:underline font-medium cursor-pointer"
                  >
                    {selectedCategory}
                  </button>
                ) : (
                  <span className="font-semibold text-slate-800">{selectedCategory}</span>
                )}
              </>
            )}
            {selectedKey && (
              <>
                <span className="text-slate-400">/</span>
                <span className="font-semibold text-slate-800 truncate max-w-[240px] sm:max-w-md">
                  {activeReportMeta?.title || selectedKey}
                </span>
              </>
            )}
          </div>
        )}

        {/* VIEW 1: ACTIVE REPORT VIEWER */}
        {selectedKey ? (
          <div className="mt-2">
            <ReportEngineView
              reportKey={selectedKey}
              initialFilters={initialFilters}
              onDrillDown={(targetKey, nextFilters) => handleOpenReport(targetKey, nextFilters)}
              onBack={handleBackToCategoryReports}
            />
          </div>
        ) : selectedCategory ? (
          /* VIEW 2: CATEGORY REPORTS GRID */
          <div className="space-y-4">
            {/* Category Banner */}
            <div className="relative overflow-hidden rounded-2xl bg-[#fdfcf8] dark:bg-card border border-[#eae8df] dark:border-border p-4 sm:p-5 shadow-xs">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="flex items-start gap-3.5">
                  {(() => {
                    const cfg = CATEGORY_CONFIGS[selectedCategory] || {};
                    const CatIcon = cfg.icon || FileBarChart2;
                    return (
                      <div className="w-11 h-11 rounded-xl bg-[#c85a17] text-white flex items-center justify-center shrink-0 shadow-sm">
                        <CatIcon className="w-5 h-5 text-white" />
                      </div>
                    );
                  })()}
                  <div>
                    <div className="flex items-center gap-2">
                      <h2 className="text-xl font-bold text-slate-900 dark:text-foreground tracking-tight">
                        {selectedCategory}
                      </h2>
                      <Badge className="bg-orange-100 text-orange-800 hover:bg-orange-100 text-xs">
                        {categoryReports.length} {categoryReports.length === 1 ? "Report" : "Reports"}
                      </Badge>
                    </div>
                    <p className="text-xs text-slate-600 dark:text-muted-foreground mt-1 max-w-2xl leading-relaxed">
                      {CATEGORY_CONFIGS[selectedCategory]?.description ||
                        `Explore all official reporting templates and registers under the ${selectedCategory} module.`}
                    </p>
                  </div>
                </div>

                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleBackToCategories}
                  className="self-start sm:self-auto gap-1 text-xs border-[#eae8df] hover:bg-orange-50"
                >
                  <ArrowLeft className="w-3.5 h-3.5" /> Back to Categories
                </Button>
              </div>

              {/* In-category search filter */}
              {(reportsByCategory.get(selectedCategory) || []).length > 3 && (
                <div className="mt-4 pt-3 border-t border-[#f0eee6] dark:border-border/60 flex items-center justify-between gap-3">
                  <div className="relative w-full sm:w-72">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
                    <Input
                      type="text"
                      placeholder={`Search in ${selectedCategory}...`}
                      value={categorySearchText}
                      onChange={(e) => setCategorySearchText(e.target.value)}
                      className="pl-8 pr-8 h-8 text-xs bg-white dark:bg-background border-[#eae8df] dark:border-border rounded-xl"
                    />
                    {categorySearchText && (
                      <button
                        type="button"
                        onClick={() => setCategorySearchText("")}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Reports Cards Grid */}
            {categoryReports.length === 0 ? (
              <Card className="border-dashed">
                <CardContent className="p-10 text-center text-sm text-muted-foreground">
                  No reports found matching "{categorySearchText}".
                </CardContent>
              </Card>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {categoryReports.map((rep, idx) => {
                  const cfg = CATEGORY_CONFIGS[rep.module] || {};
                  const SubIcon = cfg.icon || FileBarChart2;
                  const CornerBlob = CORNER_BLOBS[idx % CORNER_BLOBS.length];
                  const repNumber = getReportNumber(rep, idx);
                  return (
                    <Card
                      key={rep.key}
                      onClick={() => handleOpenReport(rep.key)}
                      className="group relative overflow-hidden rounded-2xl bg-[#fdfcf8] dark:bg-card border border-[#eae8df] dark:border-border hover:border-primary hover:shadow-md transition-all duration-200 cursor-pointer flex flex-col justify-between"
                    >
                      {CornerBlob}
                      {/* Watermark icon */}
                      <div className="absolute -right-3 -bottom-3 w-24 h-24 pointer-events-none opacity-[0.04] dark:opacity-[0.06] text-foreground group-hover:opacity-[0.08] transition-opacity select-none z-0">
                        <SubIcon className="w-full h-full" />
                      </div>

                      <CardContent className="p-4 relative z-10 flex flex-col justify-between h-full gap-3">
                        <div>
                          <div className="flex items-center justify-between gap-2 mb-2">
                            <Badge className="bg-orange-100 text-orange-800 hover:bg-orange-100 text-[10px] font-semibold">
                              {rep.module}
                            </Badge>
                            <span className="text-[11px] font-mono text-slate-500 font-semibold bg-slate-100 px-1.5 py-0.5 rounded">
                              #{repNumber}
                            </span>
                          </div>
                          <h3 className="font-bold text-sm sm:text-base text-slate-900 dark:text-foreground group-hover:text-primary transition-colors">
                            {rep.title}
                          </h3>
                          <p className="text-xs text-slate-600 dark:text-muted-foreground mt-1.5 line-clamp-2 leading-relaxed">
                            {rep.purpose}
                          </p>
                        </div>

                        <div className="pt-3 border-t border-[#f0eee6] dark:border-border/60 flex items-center justify-end text-xs">
                          <span className="font-semibold text-primary dark:text-amber-400 flex items-center gap-1 group-hover:translate-x-0.5 transition-transform">
                            Open Report &rarr;
                          </span>
                        </div>
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          /* VIEW 3: TOP-LEVEL CATEGORIES HUB */
          <div className="space-y-5">
            {/* Module Welcome Banner (Image 2 / ModuleHub style) */}
            <div className="relative overflow-hidden rounded-2xl bg-[#fdfcf8] dark:bg-card border border-[#eae8df] dark:border-border p-4 sm:p-6 shadow-xs">
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div className="min-w-0 max-w-2xl">
                  <p className="text-[10px] sm:text-[10.5px] font-bold tracking-[0.2em] text-[#8c887b] dark:text-muted-foreground uppercase mb-1 flex items-center gap-1.5">
                    <Sparkles className="w-3 h-3 text-primary" /> INSTITUTIONAL REPORTING ENGINE
                  </p>
                  <h2 className="text-xl sm:text-2xl font-extrabold tracking-tight text-[#22211f] dark:text-foreground">
                    Select a Module Category
                  </h2>
                  <p className="text-xs sm:text-[13px] text-[#66645d] dark:text-muted-foreground mt-1.5 leading-relaxed">
                    Browse all 47 unified Concordia ERP reporting templates organized by operational department. Click any category card to view its dedicated report templates.
                  </p>
                  <div className="w-12 h-1 bg-primary rounded-full mt-2.5" />
                </div>

                {/* Right side stats pill */}
                <div className="flex sm:flex-col items-center sm:items-end justify-between sm:justify-center gap-1 bg-white/80 dark:bg-muted/30 border border-[#eae8df] dark:border-border p-3.5 rounded-xl shrink-0">
                  <div className="text-2xl font-black text-primary">
                    {reports.length}
                  </div>
                  <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wider">
                    Total Reports
                  </div>
                  <div className="text-[10px] text-slate-400">
                    Across {categories.length} Modules
                  </div>
                </div>
              </div>

              {/* Global search bar */}
              <div className="mt-5 pt-4 border-t border-[#f0eee6] dark:border-border/60">
                <div className="relative w-full max-w-md">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                  <Input
                    type="text"
                    placeholder="Search any report title, module, or template #..."
                    value={searchText}
                    onChange={(e) => setSearchText(e.target.value)}
                    className="pl-9 pr-9 h-9 text-xs bg-white dark:bg-background border-[#eae8df] dark:border-border rounded-xl shadow-xs"
                  />
                  {searchText && (
                    <button
                      type="button"
                      onClick={() => setSearchText("")}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* If searching globally, show matching reports directly */}
            {searchText.trim() ? (
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div className="text-sm font-semibold text-slate-800">
                    Search Results for "{searchText}" ({globalSearchResults.length} found)
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setSearchText("")}
                    className="text-xs h-7 gap-1 text-primary hover:text-primary"
                  >
                    Clear Search
                  </Button>
                </div>

                {globalSearchResults.length === 0 ? (
                  <Card>
                    <CardContent className="p-8 text-center text-sm text-muted-foreground">
                      No reports match your search query. Try searching by module name or template number.
                    </CardContent>
                  </Card>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                    {globalSearchResults.map((rep) => {
                      const repNumber = getReportNumber(rep);
                      return (
                        <Card
                          key={rep.key}
                          onClick={() => handleOpenReport(rep.key)}
                          className="cursor-pointer hover:border-primary hover:shadow-md transition border-slate-200"
                        >
                          <CardContent className="p-4 flex flex-col justify-between h-full gap-2">
                            <div>
                              <div className="flex items-center justify-between gap-2 mb-1.5">
                                <Badge className="bg-orange-100 text-orange-800 hover:bg-orange-100 text-[10px]">
                                  {rep.module}
                                </Badge>
                                <span className="text-[11px] font-mono text-slate-400">
                                  #{repNumber}
                                </span>
                              </div>
                              <h3 className="font-semibold text-sm text-slate-900">
                                {rep.title}
                              </h3>
                              <p className="text-xs text-slate-500 mt-1 line-clamp-2">
                                {rep.purpose}
                              </p>
                            </div>
                            <div className="flex items-center justify-end pt-2 border-t border-slate-100 text-[11px] text-primary font-medium">
                              <span>Open Report &rarr;</span>
                            </div>
                          </CardContent>
                        </Card>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : catalogLoading ? (
              <div className="py-20 flex items-center justify-center text-muted-foreground gap-2">
                <Loader2 className="w-5 h-5 animate-spin text-primary" /> Loading categories...
              </div>
            ) : (
              /* Category Cards Grid */
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                {categories.map((catName, index) => {
                  const cfg = CATEGORY_CONFIGS[catName] || {};
                  const CatIcon = cfg.icon || FileBarChart2;
                  const CornerBlob = CORNER_BLOBS[index % CORNER_BLOBS.length];
                  const squircleBg = SQUIRCLE_BG_CLASSES[index % SQUIRCLE_BG_CLASSES.length];
                  const repCount = reportsByCategory.get(catName)?.length || 0;
                  const isFirst = index === 0;

                  return (
                    <div
                      key={catName}
                      onClick={() => handleSelectCategory(catName)}
                      className={cn(
                        "group relative overflow-hidden rounded-2xl bg-[#fdfcf8] dark:bg-card border p-4 sm:p-5 flex flex-col justify-between min-h-[190px] shadow-xs hover:shadow-md transition-all duration-200 cursor-pointer select-none",
                        isFirst
                          ? "border-amber-500/80 hover:border-amber-600"
                          : "border-[#eae8df] dark:border-border hover:border-amber-400/80"
                      )}
                    >
                      {/* Pastel background corner blob */}
                      {CornerBlob}

                      {/* Faint background watermark icon */}
                      <div className="absolute -right-3 -bottom-3 w-28 h-28 pointer-events-none opacity-[0.05] dark:opacity-[0.08] text-foreground group-hover:opacity-[0.10] transition-opacity select-none z-0">
                        <CatIcon className="w-full h-full" strokeWidth={1.5} />
                      </div>

                      {/* Card Content */}
                      <div className="relative z-10">
                        <div className="flex items-center justify-between gap-2 mb-3">
                          <div
                            className={cn(
                              "w-10 h-10 rounded-xl flex items-center justify-center text-white shadow-sm shrink-0",
                              squircleBg
                            )}
                          >
                            <CatIcon className="w-5 h-5 text-white" strokeWidth={2.2} />
                          </div>
                          <Badge
                            variant="secondary"
                            className="bg-amber-100/70 text-[#7a4214] hover:bg-amber-100 font-semibold text-[10px] px-2 py-0.5"
                          >
                            {repCount} {repCount === 1 ? "Report" : "Reports"}
                          </Badge>
                        </div>

                        <h3 className="font-bold text-sm sm:text-base text-[#22211f] dark:text-foreground tracking-tight group-hover:text-amber-700 dark:group-hover:text-amber-400 transition-colors">
                          {catName}
                        </h3>

                        <p className="mt-1.5 text-xs text-[#6e6b62] dark:text-muted-foreground line-clamp-2 leading-relaxed">
                          {cfg.description || `Browse and export reports for ${catName}.`}
                        </p>
                      </div>

                      {/* Card Footer */}
                      <div className="relative z-10 mt-4 pt-2.5 border-t border-[#f0eee6] dark:border-border/60 flex items-center justify-between">
                        <span className="text-xs font-semibold text-[#8c531b] dark:text-amber-400 flex items-center gap-1 group-hover:gap-1.5 transition-all">
                          View Reports &rarr;
                        </span>
                        <div className="w-7 h-7 rounded-full bg-[#f6eee4] dark:bg-amber-950/40 text-[#7a4214] dark:text-amber-300 flex items-center justify-center shrink-0 group-hover:bg-[#eddccb] dark:group-hover:bg-amber-900/50 transition-colors">
                          <ArrowRight className="w-3.5 h-3.5" />
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </DashboardLayout>
  );
};

export default ReportCentre;
