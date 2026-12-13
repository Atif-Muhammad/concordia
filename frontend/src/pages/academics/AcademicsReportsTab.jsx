import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import ReportEngineView from "@/components/reports/ReportEngineView";
import { ReportBackButton, ReportCardsMenu, REPORT_CARD_COLORS } from "@/components/reports/ReportCardsMenu";
import { MODULE_REPORT_LISTS } from "@/components/reports/moduleReportConfigs";

const REPORTS = (MODULE_REPORT_LISTS.Academics || []).map((rep, idx) => ({
  ...rep,
  iconBg: rep.iconBg || REPORT_CARD_COLORS[idx % REPORT_CARD_COLORS.length],
}));

/**
 * Academics > Reports. Step 1: a menu of report cards (same layout as the other report hubs).
 * Step 2: the chosen report. The open report is kept in the URL (?report=key), so browser back and links work.
 * The route already checks the Academics "reports" permission.
 */
export default function AcademicsReportsTab() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [drillFilters, setDrillFilters] = useState({});
  // Reports opened by clicking a row: back returns to the report (and filters) the click came from
  const [trail, setTrail] = useState([]);
  const selected = searchParams.get("report") || "";

  const open = (key, filters = {}) => {
    setDrillFilters(filters);
    setSearchParams(key ? { report: key } : {});
  };
  const goBack = () => {
    const prev = trail[trail.length - 1];
    setTrail((t) => t.slice(0, -1));
    open(prev?.key || "", prev?.filters || {});
  };

  const active = REPORTS.find((r) => r.key === selected);
  if (active) {
    const prevTitle = trail.length ? REPORTS.find((r) => r.key === trail[trail.length - 1].key)?.title : null;
    return (
      <div className="space-y-4 max-w-full">
        <ReportBackButton label={prevTitle ? `Back to ${prevTitle}` : "Back to Reports"} onClick={goBack} />
        <ReportEngineView
          key={active.key}
          reportKey={active.key}
          initialFilters={drillFilters}
          onDrillDown={(targetKey, nextFilters) => {
            if (!REPORTS.some((r) => r.key === targetKey)) return;
            setTrail((t) => [...t, { key: selected, filters: drillFilters }]);
            open(targetKey, nextFilters || {});
          }}
        />
      </div>
    );
  }

  return (
    <ReportCardsMenu
      eyebrow="ACADEMICS • REPORTS"
      title="Academics Reports"
      description="Select a report to review syllabus coverage, lesson progress and overall class health."
      reports={REPORTS}
      onOpen={(key) => { setTrail([]); open(key); }}
      backLabel="Back to Academics"
      onBack={() => navigate("/academics")}
      searchPlaceholder="Search academics reports..."
    />
  );
}
