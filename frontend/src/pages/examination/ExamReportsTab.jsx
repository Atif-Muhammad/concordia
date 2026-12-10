import React, { useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Award, Trophy } from "lucide-react";
import { userWho } from "../../../config/apis";
import { hasSubmoduleAccess } from "@/lib/navigation.jsx";
import ReportEngineView from "@/components/reports/ReportEngineView";
import { ReportBackButton, ReportCardsMenu, REPORT_CARD_COLORS } from "@/components/reports/ReportCardsMenu";
import { MODULE_REPORT_LISTS } from "@/components/reports/moduleReportConfigs";
import { ResultsTab } from "./ResultsTab";
import { PositionsTab } from "./PositionsTab";

/**
 * Examination > Reports. Step 1: a menu of report cards (same layout as the Fee reports).
 * Step 2: the chosen report, opened from its card. The open report is kept in the URL (?report=key), so the
 * browser back button and links work. Results and Positions live here as cards; they keep their own permissions.
 */
export const ExamReportsTab = () => {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const selected = searchParams.get("report") || "";
  const [drillFilters, setDrillFilters] = useState({});
  // Reports opened by clicking a row: back returns to the report (and filters) the click came from
  const [trail, setTrail] = useState([]);

  const { data: currentUser, isLoading } = useQuery({ queryKey: ["currentUser"], queryFn: userWho, staleTime: 60000, retry: false });

  const reports = useMemo(() => {
    const can = (sub) => hasSubmoduleAccess(currentUser, "Examination", sub);
    const list = [];
    if (can("results")) {
      list.push({
        key: "results",
        title: "Results",
        description: "Compute and publish exam results, grade sheets and student result cards.",
        icon: Award,
        render: () => <ResultsTab />,
      });
    }
    if (can("positions")) {
      list.push({
        key: "positions",
        title: "Positions",
        description: "Position holders and merit ranking lists by exam and section.",
        icon: Trophy,
        render: () => <PositionsTab />,
      });
    }
    if (can("reports")) {
      list.push(...(MODULE_REPORT_LISTS.Examination || []));
    }
    return list.map((rep, idx) => ({ ...rep, iconBg: rep.iconBg || REPORT_CARD_COLORS[idx % REPORT_CARD_COLORS.length] }));
  }, [currentUser]);

  const open = (key, filters = {}) => {
    setDrillFilters(filters);
    setSearchParams(key ? { report: key } : {});
  };
  const drillTo = (key, filters) => {
    setTrail((t) => [...t, { key: selected, filters: drillFilters }]);
    open(key, filters);
  };
  const goBack = () => {
    const prev = trail[trail.length - 1];
    setTrail((t) => t.slice(0, -1));
    open(prev?.key || "", prev?.filters || {});
  };

  const active = reports.find((r) => r.key === selected);
  if (isLoading) return <p className="text-center py-8 text-sm text-muted-foreground">Loading reports...</p>;

  // Step 2: one report
  if (active) {
    return (
      <div className="space-y-4 max-w-full">
        <ReportBackButton
          label={trail.length ? `Back to ${reports.find((r) => r.key === trail[trail.length - 1].key)?.title || "previous report"}` : "Back to Reports"}
          onClick={goBack}
        />
        {active.render ? (
          active.render()
        ) : (
          <ReportEngineView
            key={active.key}
            reportKey={active.key}
            initialFilters={drillFilters}
            onDrillDown={(targetKey, nextFilters) => {
              if (reports.some((r) => r.key === targetKey)) drillTo(targetKey, nextFilters || {});
            }}
          />
        )}
      </div>
    );
  }

  // Step 1: the report cards
  return (
    <ReportCardsMenu
      eyebrow="EXAMINATION • REPORTS & RESULTS"
      title="Examination Reports & Results"
      description="Select a report to view results, positions, gazettes and performance analysis across programs, classes and exams."
      reports={reports}
      onOpen={(key) => { setTrail([]); open(key); }}
      backLabel="Back to Examination"
      onBack={() => navigate("/examination")}
      searchPlaceholder="Search examination reports..."
    />
  );
};

export default ExamReportsTab;
