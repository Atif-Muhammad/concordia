import React, { useState } from "react";
import DashboardLayout from "@/components/DashboardLayout";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  MessageSquare,
  UserPlus,
  PhoneCall,
  ArrowRight,
  ArrowLeft,
  FileCheck2,
  TrendingUp,
  Users,
  ExternalLink,
  AlertCircle,
} from "lucide-react";
import { useLocation, Link } from "react-router-dom";
import { getRouteSubmoduleId, NAV_MODULES } from "@/lib/navigation.jsx";
import { cn } from "@/lib/utils";
import {
  InquiryTab,
  VisitorTab,
  ComplaintTab,
  ContactsTab,
} from "./front-office/index.js";
import ReportEngineView from "@/components/reports/ReportEngineView";
import { MODULE_REPORT_LISTS } from "@/components/reports/moduleReportConfigs";

const SQUIRCLE_BG_MAP = {
  "admissions-enrollment-summary": "bg-[#c85a17]",
  "admissions-missing-documents": "bg-[#b88628]",
  "admissions-source-conversion": "bg-[#4338ca]",
  "admissions-inquiry-register": "bg-[#3d5a45]",
  "front-office-visitor-inquiry": "bg-[#2d4d3a]",
  "complaints-resolution-tracker": "bg-[#9f1239]",
  "complaints-staff-report": "bg-[#7c3aed]",
  "complaints-student-report": "bg-[#0369a1]",
  "complaints-resolution-rate": "bg-[#0f766e]",
};

// Report categories shown on the Reports tab; each opens its own card grid
const REPORT_SECTIONS = {
  admissions: {
    listKey: "Admissions",
    label: "Admissions",
    icon: UserPlus,
    bg: "bg-[#c85a17]",
    title: "Admissions Register & Analysis Reports",
    description: "Review enrolled admission summaries, verify missing document submissions, and analyze recruitment channel conversions.",
  },
  inquiry: {
    listKey: "Inquiry",
    label: "Inquiry",
    icon: PhoneCall,
    bg: "bg-[#3d5a45]",
    title: "Front Desk & Inquiry Pipeline Reports",
    description: "Track prospective student inquiries, assigned follow-up officers, reception visitor traffic, and conversion ratios.",
  },
  complaints: {
    listKey: "Complaints",
    label: "Complaint",
    icon: AlertCircle,
    bg: "bg-[#9f1239]",
    title: "Complaint Reports",
    description: "Resolution tracking, complaints made by and assigned to staff, and complaints raised per student.",
  },
};

const FrontOffice = () => {
  const location = useLocation();
  const routeTab = getRouteSubmoduleId(location.pathname, "Front Office", "inquiry");
  // Module title only at /front-office itself; each sub-module shows its own name
  const frontOfficeModule = NAV_MODULES.find((m) => m.label === "Front Office");
  const isModuleRoot = location.pathname.replace(/\/+$/, "") === frontOfficeModule?.path;
  const activeSub = isModuleRoot ? null : frontOfficeModule?.subModules?.find((sm) => sm.id === routeTab);
  const HeaderIcon = activeSub?.icon || MessageSquare;

  // Multi-level report navigation states:
  // Level 1: activeSection === null && activeReportKey === null
  // Level 2: activeSection !== null && activeReportKey === null
  // Level 3: activeReportKey !== null
  const [activeReportSection, setActiveReportSection] = useState(null); // null | key of REPORT_SECTIONS
  const [activeReportKey, setActiveReportKey] = useState(null); // null | string

  const section = REPORT_SECTIONS[activeReportSection];
  const SectionIcon = section?.icon;
  const currentReportsList = section ? MODULE_REPORT_LISTS[section.listKey] || [] : [];

  return (
    <DashboardLayout>
      <div className="space-y-6 max-w-full overflow-x-hidden">
        <div className="flex justify-between items-center mb-4">
          <div>
            <h1 className="text-xl font-semibold flex items-center gap-2">
              <HeaderIcon className="w-8 h-8 text-primary" />
              {activeSub ? activeSub.label : "Front Office Management"}
            </h1>
            <p className="text-muted-foreground mt-1">
              {activeSub ? activeSub.description : "Handle inquiries, visitors, complaints, and contacts"}
            </p>
          </div>
        </div>

        <Tabs value={routeTab} className="w-full">
          <TabsList className="hidden">
            <TabsTrigger value="inquiry">Inquiry</TabsTrigger>
            <TabsTrigger value="visitor">Visitor Book</TabsTrigger>
            <TabsTrigger value="complaint">Complaints</TabsTrigger>
            <TabsTrigger value="contacts">Contacts</TabsTrigger>
            <TabsTrigger value="reports">Reports</TabsTrigger>
          </TabsList>

          <TabsContent value="inquiry" className="space-y-4">
            <InquiryTab />
          </TabsContent>

          <TabsContent value="visitor" className="space-y-4">
            <VisitorTab />
          </TabsContent>

          <TabsContent value="complaint" className="space-y-4">
            <ComplaintTab />
          </TabsContent>

          <TabsContent value="contacts" className="space-y-4">
            <ContactsTab />
          </TabsContent>

          <TabsContent value="reports" className="space-y-5">
            {/* ───────────────────────────────────────────────────────────── */}
            {/* LEVEL 3: TARGETED REPORT VIEW */}
            {/* ───────────────────────────────────────────────────────────── */}
            {activeReportKey ? (
              <div className="space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-2 border-b border-[#eae8df] dark:border-border/60">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setActiveReportKey(null)}
                    className="gap-1.5 text-xs bg-white dark:bg-card border-slate-300 dark:border-border text-slate-800 dark:text-foreground hover:bg-slate-100 hover:text-slate-900 dark:hover:bg-muted dark:hover:text-foreground font-semibold shadow-xs self-start"
                  >
                    <ArrowLeft className="w-3.5 h-3.5 text-slate-600 dark:text-slate-300" />
                    Back to {section?.label} Reports
                  </Button>

                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span>Front Office</span>
                    <span>/</span>
                    <button
                      type="button"
                      onClick={() => setActiveReportKey(null)}
                      className="hover:text-primary font-medium"
                    >
                      {section?.label} Reports
                    </button>
                    <span>/</span>
                    <span className="text-foreground font-semibold">Report Viewer</span>
                  </div>
                </div>

                <ReportEngineView reportKey={activeReportKey} />
              </div>
            ) : activeReportSection ? (
              /* ───────────────────────────────────────────────────────────── */
              /* LEVEL 2: SUB-REPORTS VIEW (TABS + CARDS) */
              /* ───────────────────────────────────────────────────────────── */
              <div className="space-y-5">
                {/* Header Banner & Breadcrumb */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-2 border-b border-[#eae8df] dark:border-border/60">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setActiveReportSection(null)}
                    className="gap-1.5 text-xs bg-white dark:bg-card border-slate-300 dark:border-border text-slate-800 dark:text-foreground hover:bg-slate-100 hover:text-slate-900 dark:hover:bg-muted dark:hover:text-foreground font-semibold shadow-xs self-start"
                  >
                    <ArrowLeft className="w-3.5 h-3.5 text-slate-600 dark:text-slate-300" />
                    Back to Categories
                  </Button>

                  {/* Sub-report switcher tabs pill */}
                  <div className="inline-flex rounded-xl bg-slate-100 dark:bg-muted p-1 border border-[#eae8df] dark:border-border self-start sm:self-auto">
                    {Object.entries(REPORT_SECTIONS).map(([key, sec]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => {
                          setActiveReportSection(key);
                          setActiveReportKey(null);
                        }}
                        className={cn(
                          "px-4 py-1.5 rounded-lg text-xs font-semibold transition-all",
                          activeReportSection === key
                            ? "bg-white dark:bg-card text-primary shadow-xs"
                            : "text-slate-600 dark:text-muted-foreground hover:text-foreground"
                        )}
                      >
                        {sec.label} Reports ({MODULE_REPORT_LISTS[sec.listKey]?.length || 0})
                      </button>
                    ))}
                  </div>
                </div>

                {/* Sub-report Cards Header */}
                <div className="relative overflow-hidden rounded-2xl bg-[#fdfcf8] dark:bg-card border border-[#eae8df] dark:border-border p-4 sm:p-4.5 shadow-xs">
                  <div className="flex items-start gap-3.5">
                    <div
                      className={cn(
                        "w-10 h-10 rounded-xl flex items-center justify-center text-white shadow-sm shrink-0",
                        section?.bg
                      )}
                    >
                      {SectionIcon && <SectionIcon className="w-5 h-5 text-white" strokeWidth={2} />}
                    </div>
                    <div>
                      <h2 className="text-base sm:text-lg font-bold text-[#22211f] dark:text-foreground">
                        {section?.title}
                      </h2>
                      <p className="text-xs text-[#6e6b62] dark:text-muted-foreground mt-0.5 leading-relaxed">
                        {section?.description}
                      </p>
                    </div>
                  </div>
                </div>

                {/* Grid of Sub Report Cards (4 per row, compact size) */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                  {currentReportsList.map((rep) => {
                    const Icon = rep.icon || FileCheck2;
                    const squircleBg = SQUIRCLE_BG_MAP[rep.key] || "bg-[#c85a17]";

                    return (
                      <div
                        key={rep.key}
                        onClick={() => setActiveReportKey(rep.key)}
                        className="group relative overflow-hidden rounded-2xl bg-[#fdfcf8] dark:bg-card border border-[#eae8df] dark:border-border p-4 flex flex-col justify-between shadow-xs hover:border-amber-400/80 transition-all duration-200 cursor-pointer"
                      >
                        <div>
                          <div
                            className={cn(
                              "w-10 h-10 rounded-xl flex items-center justify-center text-white shadow-sm shrink-0 mb-3",
                              squircleBg
                            )}
                          >
                            <Icon className="w-5 h-5 text-white" strokeWidth={2} />
                          </div>

                          <h3 className="font-bold text-sm text-[#22211f] dark:text-foreground tracking-tight group-hover:text-amber-700 transition-colors line-clamp-1 mb-1">
                            {rep.title}
                          </h3>

                          <p className="mt-1.5 text-xs text-[#6e6b62] dark:text-muted-foreground leading-relaxed line-clamp-2">
                            {rep.description}
                          </p>
                        </div>

                        <div className="mt-4 pt-2.5 border-t border-[#f0eee6] dark:border-border/60">
                          <Button
                            type="button"
                            className="w-full h-8 justify-between bg-white hover:bg-orange-50 text-slate-800 border border-slate-200 font-semibold text-xs shadow-xs"
                          >
                            <span className="flex items-center gap-1.5">
                              <Icon className="w-3.5 h-3.5 text-orange-600" />
                              Launch Report
                            </span>
                            <ArrowRight className="w-3 h-3 text-slate-400 group-hover:translate-x-0.5 transition-transform" />
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : (
              /* ───────────────────────────────────────────────────────────── */
              /* LEVEL 1: CATEGORY CARDS (Admissions & Inquiry) */
              /* ───────────────────────────────────────────────────────────── */
              <div className="space-y-6">
                {/* Header Banner */}
                <div className="relative overflow-hidden rounded-2xl bg-[#fdfcf8] dark:bg-card border border-[#eae8df] dark:border-border p-5 sm:p-6 shadow-xs">
                  <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                    <div className="min-w-0 max-w-2xl">
                      <p className="text-[10.5px] font-bold tracking-[0.2em] text-[#8c887b] dark:text-muted-foreground uppercase mb-1">
                        FRONT OFFICE • INSTITUTIONAL REPORTING
                      </p>
                      <h1 className="text-xl sm:text-2xl font-extrabold tracking-tight text-[#22211f] dark:text-foreground">
                        Front Office &amp; Admissions Reports
                      </h1>
                      <p className="text-xs sm:text-[13px] text-[#66645d] dark:text-muted-foreground mt-1.5 leading-relaxed">
                        Select a reporting category below to access confirmed admissions registries, track missing document submissions, monitor visitor reception logs, analyze inquiry lead conversions, or review complaints.
                      </p>
                      <div className="w-10 h-1 bg-[#d97c38] rounded-full mt-2.5" />
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <Badge
                        variant="outline"
                        className="font-mono text-xs bg-white dark:bg-card px-3 py-1 border-[#eae8df]"
                      >
                        {Object.keys(REPORT_SECTIONS).length} Report Categories Available
                      </Badge>
                    </div>
                  </div>
                </div>

                {/* Grid of Report Category Cards (4 per row, compact size) */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                  {/* CARD 1: Admissions Reports */}
                  <div
                    onClick={() => setActiveReportSection("admissions")}
                    className="group relative overflow-hidden rounded-2xl bg-[#fdfcf8] dark:bg-card border border-[#eae8df] dark:border-border p-4 sm:p-4.5 flex flex-col justify-between shadow-xs hover:border-amber-400/80 transition-all duration-200 cursor-pointer"
                  >
                    <div>
                      <div className="w-10 h-10 rounded-xl bg-[#c85a17] flex items-center justify-center text-white shadow-sm shrink-0 mb-3">
                        <UserPlus className="w-5 h-5 text-white" strokeWidth={2} />
                      </div>

                      <div className="flex items-center justify-between gap-1.5 mb-1">
                        <h3 className="font-bold text-sm sm:text-base text-[#22211f] dark:text-foreground tracking-tight group-hover:text-amber-700 transition-colors">
                          Admissions Reports
                        </h3>
                        <Badge
                          variant="outline"
                          className="bg-white dark:bg-card border-[#eae8df] text-[10px] font-semibold px-1.5 py-0 shrink-0"
                        >
                          {MODULE_REPORT_LISTS["Admissions"]?.length || 3} Reports
                        </Badge>
                      </div>

                      <p className="mt-1.5 text-xs text-[#6e6b62] dark:text-muted-foreground leading-relaxed line-clamp-2">
                        Confirmed enrollment summaries, itemized missing admission document checklists, and channel conversion ratios.
                      </p>
                    </div>

                    <div className="mt-4 pt-2.5 border-t border-[#f0eee6] dark:border-border/60">
                      <Button
                        type="button"
                        className="w-full h-8 justify-between bg-white hover:bg-orange-50 text-slate-800 border border-slate-200 font-semibold text-xs shadow-xs"
                      >
                        <span className="flex items-center gap-1.5">
                          <UserPlus className="w-3.5 h-3.5 text-orange-600" />
                          Explore Admissions
                        </span>
                        <ArrowRight className="w-3 h-3 text-slate-400 group-hover:translate-x-0.5 transition-transform" />
                      </Button>
                    </div>
                  </div>

                  {/* CARD 2: Inquiry Reports */}
                  <div
                    onClick={() => setActiveReportSection("inquiry")}
                    className="group relative overflow-hidden rounded-2xl bg-[#fdfcf8] dark:bg-card border border-[#eae8df] dark:border-border p-4 sm:p-4.5 flex flex-col justify-between shadow-xs hover:border-emerald-500/80 transition-all duration-200 cursor-pointer"
                  >
                    <div>
                      <div className="w-10 h-10 rounded-xl bg-[#3d5a45] flex items-center justify-center text-white shadow-sm shrink-0 mb-3">
                        <PhoneCall className="w-5 h-5 text-white" strokeWidth={2} />
                      </div>

                      <div className="flex items-center justify-between gap-1.5 mb-1">
                        <h3 className="font-bold text-sm sm:text-base text-[#22211f] dark:text-foreground tracking-tight group-hover:text-emerald-700 transition-colors">
                          Inquiry Reports
                        </h3>
                        <Badge
                          variant="outline"
                          className="bg-white dark:bg-card border-[#eae8df] text-[10px] font-semibold px-1.5 py-0 shrink-0"
                        >
                          {MODULE_REPORT_LISTS["Inquiry"]?.length || 3} Reports
                        </Badge>
                      </div>

                      <p className="mt-1.5 text-xs text-[#6e6b62] dark:text-muted-foreground leading-relaxed line-clamp-2">
                        Admission inquiry logs, assigned follow-up staff, reception visitor records, and funnel performance.
                      </p>
                    </div>

                    <div className="mt-4 pt-2.5 border-t border-[#f0eee6] dark:border-border/60">
                      <Button
                        type="button"
                        className="w-full h-8 justify-between bg-white hover:bg-emerald-50 text-slate-800 border border-slate-200 font-semibold text-xs shadow-xs"
                      >
                        <span className="flex items-center gap-1.5">
                          <PhoneCall className="w-3.5 h-3.5 text-emerald-600" />
                          Explore Inquiries
                        </span>
                        <ArrowRight className="w-3 h-3 text-slate-400 group-hover:translate-x-0.5 transition-transform" />
                      </Button>
                    </div>
                  </div>

                  {/* CARD 3: Complaint Reports */}
                  <div
                    onClick={() => setActiveReportSection("complaints")}
                    className="group relative overflow-hidden rounded-2xl bg-[#fdfcf8] dark:bg-card border border-[#eae8df] dark:border-border p-4 sm:p-4.5 flex flex-col justify-between shadow-xs hover:border-rose-500/80 transition-all duration-200 cursor-pointer"
                  >
                    <div>
                      <div className="w-10 h-10 rounded-xl bg-[#9f1239] flex items-center justify-center text-white shadow-sm shrink-0 mb-3">
                        <AlertCircle className="w-5 h-5 text-white" strokeWidth={2} />
                      </div>

                      <div className="flex items-center justify-between gap-1.5 mb-1">
                        <h3 className="font-bold text-sm sm:text-base text-[#22211f] dark:text-foreground tracking-tight group-hover:text-rose-700 transition-colors">
                          Complaint Reports
                        </h3>
                        <Badge
                          variant="outline"
                          className="bg-white dark:bg-card border-[#eae8df] text-[10px] font-semibold px-1.5 py-0 shrink-0"
                        >
                          {MODULE_REPORT_LISTS["Complaints"]?.length || 0} Reports
                        </Badge>
                      </div>

                      <p className="mt-1.5 text-xs text-[#6e6b62] dark:text-muted-foreground leading-relaxed line-clamp-2">
                        Resolution tracking, staff complaints made and assigned, and complaints per student.
                      </p>
                    </div>

                    <div className="mt-4 pt-2.5 border-t border-[#f0eee6] dark:border-border/60">
                      <Button
                        type="button"
                        className="w-full h-8 justify-between bg-white hover:bg-rose-50 text-slate-800 border border-slate-200 font-semibold text-xs shadow-xs"
                      >
                        <span className="flex items-center gap-1.5">
                          <AlertCircle className="w-3.5 h-3.5 text-rose-600" />
                          Explore Complaints
                        </span>
                        <ArrowRight className="w-3 h-3 text-slate-400 group-hover:translate-x-0.5 transition-transform" />
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </TabsContent>
        </Tabs>
      </div>
    </DashboardLayout>
  );
};

export default FrontOffice;
