import React, { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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
import { useToast } from "@/hooks/use-toast";
import {
  Sliders,
  Plus,
  Edit,
  Trash2,
  Star,
  Award,
  Layers,
  GraduationCap,
  AlertTriangle,
} from "lucide-react";
import {
  getGradeSchemes,
  createGradeScheme,
  updateGradeScheme,
  deleteGradeScheme,
  getExams,
  getProgramNames,
} from "../../../config/apis";
import { extractId } from "@/lib/utils.jsx";

export const PROGRAM_LEVELS = [
  { value: "INTERMEDIATE", label: "Intermediate (2 Years)" },
  { value: "UNDERGRADUATE", label: "Undergraduate" },
  { value: "DIPLOMA", label: "Diploma (1–2 Years)" },
  { value: "COACHING", label: "Coaching Classes" },
  { value: "SHORT_COURSE", label: "Short Course" },
];

export const STANDARD_GRADE_SYMBOLS = [
  "A+", "A", "A-",
  "B+", "B", "B-",
  "C+", "C", "C-",
  "D+", "D",
  "E",
  "F"
];

const INITIAL_EMPTY_BAND = {
  grade: "F",
  minPct: 0,
  maxPct: 32,
  gpa: 0,
  interpretation: "Failed",
};

const GradingSetupTab = () => {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingScheme, setEditingScheme] = useState(null);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [schemeToDelete, setSchemeToDelete] = useState(null);
  const [associatedExamsCount, setAssociatedExamsCount] = useState(0);

  const [activeFilterLevel, setActiveFilterLevel] = useState("ALL");
  const [formName, setFormName] = useState("");
  const [formLevel, setFormLevel] = useState("INTERMEDIATE");
  const [formPassPercentage, setFormPassPercentage] = useState(33);
  const [formBands, setFormBands] = useState([INITIAL_EMPTY_BAND]);

  const { data: rawSchemes = [], isLoading } = useQuery({
    queryKey: ["grade-schemes", activeFilterLevel],
    queryFn: () => getGradeSchemes(activeFilterLevel !== "ALL" ? { level: activeFilterLevel } : {}),
  });

  const schemes = Array.isArray(rawSchemes) ? rawSchemes : [];

  const { data: rawExams = [] } = useQuery({
    queryKey: ["exams"],
    queryFn: () => getExams(),
  });
  const exams = Array.isArray(rawExams) ? rawExams : rawExams?.exams || [];

  const { data: rawPrograms = [] } = useQuery({
    queryKey: ["programs"],
    queryFn: () => getProgramNames(),
  });
  const programs = Array.isArray(rawPrograms) ? rawPrograms : [];

  const createMutation = useMutation({
    mutationFn: createGradeScheme,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["grade-schemes"] });
      toast({ title: "Grading Scheme created successfully" });
      setDialogOpen(false);
      resetForm();
    },
    onError: (err) => {
      toast({
        title: "Failed to create scheme",
        description: err.message || "An error occurred",
        variant: "destructive",
      });
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, payload }) => updateGradeScheme(id, payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["grade-schemes"] });
      toast({ title: "Grading Scheme updated successfully" });
      setDialogOpen(false);
      resetForm();
    },
    onError: (err) => {
      toast({
        title: "Failed to update scheme",
        description: err.message || "An error occurred",
        variant: "destructive",
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: deleteGradeScheme,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["grade-schemes"] });
      toast({ title: "Grading Scheme deleted successfully" });
      setDeleteDialogOpen(false);
      setSchemeToDelete(null);
    },
    onError: (err) => {
      toast({
        title: "Failed to delete scheme",
        description: err.message || "An error occurred",
        variant: "destructive",
      });
    },
  });

  const getAssociatedExamsForScheme = (scheme) => {
    if (!scheme || !Array.isArray(exams)) return [];
    const sId = extractId(scheme.id || scheme._id);
    return exams.filter((exam) => {
      const examSchemeId = extractId(exam.gradeSchemeId?._id || exam.gradeSchemeId);
      if (examSchemeId && examSchemeId === sId) return true;
      if (!examSchemeId) {
        const progId = extractId(exam.programId?._id || exam.programId || exam.program?._id || exam.program);
        const prog = programs.find((p) => extractId(p.id || p._id) === progId);
        if (prog && prog.level === scheme.level) return true;
      }
      return false;
    });
  };

  const existingLevels = new Set(schemes.map((s) => s.level));
  const availableLevels = PROGRAM_LEVELS.filter((l) => !existingLevels.has(l.value));

  const resetForm = () => {
    setEditingScheme(null);
    setFormName("");
    setFormLevel("INTERMEDIATE");
    setFormPassPercentage(33);
    setFormBands([INITIAL_EMPTY_BAND]);
  };

  const handleOpenCreate = () => {
    resetForm();
    if (availableLevels.length === 0) {
      toast({
        title: "All Levels Configured",
        description: "All academic levels already have a grading scheme configured. Only one scheme is allowed per academic level.",
        variant: "destructive",
      });
      return;
    }
    if (activeFilterLevel !== "ALL" && !existingLevels.has(activeFilterLevel)) {
      setFormLevel(activeFilterLevel);
    } else {
      setFormLevel(availableLevels[0].value);
    }
    setDialogOpen(true);
  };

  const handleOpenEdit = (scheme) => {
    setEditingScheme(scheme);
    setFormName(scheme.name || "");
    setFormLevel(scheme.level || "INTERMEDIATE");
    setFormPassPercentage(scheme.passPercentage ?? 33);
    setFormBands(
      Array.isArray(scheme.bands) && scheme.bands.length > 0
        ? scheme.bands.map((b) => ({
            grade: b.grade || "",
            minPct: Number(b.minPct) || 0,
            maxPct: Number(b.maxPct) || 0,
            gpa: b.gpa !== undefined && b.gpa !== null ? Number(b.gpa) : 0,
            interpretation: b.interpretation || "",
          }))
        : [INITIAL_EMPTY_BAND]
    );
    setDialogOpen(true);
  };

  const handleBandChange = (index, field, value) => {
    setFormBands((prev) => {
      const updated = [...prev];
      let formattedVal = value;
      if (field === "minPct" || field === "maxPct" || field === "gpa") {
        if (value === "") {
          formattedVal = "";
        } else {
          const num = Number(value);
          formattedVal = isNaN(num) ? 0 : Math.max(0, num);
        }
      }
      updated[index] = {
        ...updated[index],
        [field]: formattedVal,
      };

      // Auto-configure defaults when 'F' grade is selected
      if (field === "grade" && value === "F") {
        const passNum = Number(formPassPercentage) || 33;
        updated[index].minPct = 0;
        updated[index].maxPct = Math.max(0, passNum - 1);
        if (!updated[index].interpretation) {
          updated[index].interpretation = "Failed";
        }
      }

      // Auto-sync Pass % when Band 'F' maxPct changes
      if (updated[index].grade === "F" && field === "maxPct" && formattedVal !== "") {
        const nextPass = Math.min(100, Math.max(0, Number(formattedVal) + 1));
        setFormPassPercentage(nextPass);
      }

      return updated;
    });
  };

  const handlePassPercentageChange = (val) => {
    if (val === "") {
      setFormPassPercentage("");
      return;
    }
    const num = Math.min(100, Math.max(0, Number(val)));
    setFormPassPercentage(num);
    // Auto-sync Band 'F' maxPct to (passPercentage - 1)
    setFormBands((prev) =>
      prev.map((b) => {
        if (b.grade === "F") {
          return { ...b, minPct: 0, maxPct: Math.max(0, num - 1) };
        }
        return b;
      })
    );
  };

  const handleAddBand = () => {
    setFormBands((prev) => [
      ...prev,
      { grade: "", minPct: 0, maxPct: 100, gpa: 0, interpretation: "" },
    ]);
  };

  const handleRemoveBand = (index) => {
    setFormBands((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    if (!formName.trim()) {
      toast({
        title: "Validation Error",
        description: "Please enter a Scheme Name.",
        variant: "destructive",
      });
      return;
    }
    if (!formLevel) {
      toast({
        title: "Validation Error",
        description: "Please select an Academic Level.",
        variant: "destructive",
      });
      return;
    }

    const isDuplicateLevel = schemes.some(
      (s) =>
        s.level === formLevel &&
        (!editingScheme || extractId(s.id || s._id) !== extractId(editingScheme.id || editingScheme._id))
    );
    if (isDuplicateLevel) {
      toast({
        title: "Duplicate Academic Level",
        description: `A grading scheme already exists for the "${PROGRAM_LEVELS.find((l) => l.value === formLevel)?.label || formLevel}" academic level. Only one scheme is allowed per academic level.`,
        variant: "destructive",
      });
      return;
    }

    if (!formBands || formBands.length === 0) {
      toast({
        title: "Validation Error",
        description: "Please add at least one grade band.",
        variant: "destructive",
      });
      return;
    }

    // Validate that each band has a selected grade symbol and no duplicates
    const seenGrades = new Set();
    for (const b of formBands) {
      const g = String(b.grade || "").trim();
      if (!g) {
        toast({
          title: "Validation Error",
          description: "Please select a grade symbol for every band.",
          variant: "destructive",
        });
        return;
      }
      if (seenGrades.has(g)) {
        toast({
          title: "Duplicate Grade Symbol",
          description: `Grade symbol "${g}" is used multiple times. Each band must have a unique grade.`,
          variant: "destructive",
        });
        return;
      }
      seenGrades.add(g);
    }

    // Validate that Band 'F' exists to define the failing range
    const bandF = formBands.find((b) => b.grade === "F");
    if (!bandF) {
      toast({
        title: "Missing Failing Band ('F')",
        description: "A grading scheme must include an 'F' grade band starting at 0% to represent the failing threshold.",
        variant: "destructive",
      });
      return;
    }

    // Auto-derive passing percentage from Band 'F' maxPct + 1
    const derivedPassPercentage =
      bandF.maxPct !== undefined && bandF.maxPct !== ""
        ? Math.min(100, Math.max(0, Number(bandF.maxPct) + 1))
        : Math.max(0, Number(formPassPercentage) || 33);

    const isUndergraduate = formLevel === "UNDERGRADUATE";
    const payload = {
      name: formName.trim(),
      level: formLevel,
      passPercentage: derivedPassPercentage,
      isDefault: true,
      bands: formBands.map((b) => ({
        grade: String(b.grade || "").trim(),
        minPct: Math.max(0, Number(b.minPct) || 0),
        maxPct: Math.max(0, Number(b.maxPct) || 0),
        gpa: isUndergraduate && b.gpa !== undefined && b.gpa !== null && b.gpa !== ""
          ? Math.max(0, Number(b.gpa))
          : null,
        interpretation: String(b.interpretation || "").trim(),
      })),
    };

    if (editingScheme) {
      const sId = editingScheme.id || editingScheme._id;
      updateMutation.mutate({ id: sId, payload });
    } else {
      createMutation.mutate(payload);
    }
  };

  const isFormUndergraduate = formLevel === "UNDERGRADUATE";
  const selectedLevelMeta = PROGRAM_LEVELS.find((l) => l.value === formLevel);

  return (
    <div className="space-y-6">
      {/* Top Header Card */}
      <Card>
        <CardHeader className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 pb-4">
          <div>
            <CardTitle className="text-xl flex items-center gap-2">
              <Sliders className="w-5 h-5 text-primary" />
              Grading Scheme Setup
            </CardTitle>
            <CardDescription className="mt-1">
              Configure level-specific grading scales, mark thresholds, GPA metrics, and remarks for student results.
            </CardDescription>
          </div>
          <Button
            onClick={handleOpenCreate}
            className="gap-2"
            disabled={availableLevels.length === 0}
            title={availableLevels.length === 0 ? "All academic levels already have a grading scheme configured" : undefined}
          >
            <Plus className="w-4 h-4" />
            Add Grading Scheme
          </Button>
        </CardHeader>
      </Card>

      {/* Level Filters */}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant={activeFilterLevel === "ALL" ? "default" : "outline"}
          className="h-8 text-xs"
          onClick={() => setActiveFilterLevel("ALL")}
        >
          All Levels
        </Button>
        {PROGRAM_LEVELS.map((lvl) => (
          <Button
            key={lvl.value}
            size="sm"
            variant={activeFilterLevel === lvl.value ? "default" : "outline"}
            className="h-8 text-xs"
            onClick={() => setActiveFilterLevel(lvl.value)}
          >
            {lvl.label}
          </Button>
        ))}
      </div>

      {/* Schemes List */}
      {isLoading ? (
        <Card>
          <CardContent className="p-8 text-center text-muted-foreground">
            Loading grading schemes...
          </CardContent>
        </Card>
      ) : schemes.length === 0 ? (
        <Card>
          <CardContent className="p-12 text-center space-y-4">
            <Award className="w-12 h-12 mx-auto text-muted-foreground/60" />
            <div className="space-y-1">
              <p className="text-lg font-semibold">No Grading Schemes Found</p>
              <p className="text-sm text-muted-foreground">
                Create a grading scheme for {activeFilterLevel !== "ALL" ? PROGRAM_LEVELS.find((l) => l.value === activeFilterLevel)?.label || activeFilterLevel : "academic programs"} to define marks thresholds and remarks.
              </p>
            </div>
            <Button onClick={handleOpenCreate} variant="outline" className="gap-2">
              <Plus className="w-4 h-4" />
              Add Grading Scheme
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-6">
          {schemes.map((scheme) => {
            const sId = scheme.id || scheme._id;
            const isSchemeUndergraduate = scheme.level === "UNDERGRADUATE";
            const levelLabel = PROGRAM_LEVELS.find((l) => l.value === scheme.level)?.label || scheme.level;
            const sortedBands = [...(scheme.bands || [])].sort(
              (a, b) => (b.minPct ?? 0) - (a.minPct ?? 0)
            );

            return (
              <Card key={sId} className="border-border shadow-xs overflow-hidden">
                <CardHeader className="bg-muted/30 border-b border-border/60 py-3.5 px-5">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <Layers className="w-5 h-5 text-primary" />
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="font-semibold text-base">{scheme.name}</h3>
                          <Badge variant="outline" className="text-[11px] font-medium flex items-center gap-1">
                            <GraduationCap className="w-3 h-3 text-muted-foreground" />
                            {levelLabel}
                          </Badge>
                          <Badge className="bg-emerald-600 hover:bg-emerald-600 text-white gap-1 text-[11px] py-0">
                            <Star className="w-3 h-3 fill-current" /> Active Scheme ({levelLabel})
                          </Badge>
                        </div>
                        <p className="text-xs text-muted-foreground mt-0.5">
                          Pass Threshold: <strong>{scheme.passPercentage ?? 33}%</strong> • Total Bands: <strong>{scheme.bands?.length || 0}</strong>
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-8 text-xs gap-1.5"
                        onClick={() => handleOpenEdit(scheme)}
                      >
                        <Edit className="w-3.5 h-3.5" />
                        Edit
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 text-xs text-destructive hover:bg-destructive/10"
                        onClick={() => {
                          const associated = getAssociatedExamsForScheme(scheme);
                          setSchemeToDelete(scheme);
                          setAssociatedExamsCount(associated.length);
                          setDeleteDialogOpen(true);
                        }}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </Button>
                    </div>
                  </div>
                </CardHeader>

                <CardContent className="p-0">
                  <Table>
                    <TableHeader>
                      <TableRow className="bg-muted/10 text-xs">
                        <TableHead className="w-24 text-center font-bold">Grade</TableHead>
                        <TableHead className="w-32 text-center">Marks Range (%)</TableHead>
                        {isSchemeUndergraduate && (
                          <TableHead className="w-24 text-center">GPA</TableHead>
                        )}
                        <TableHead>Remarks / Performance Interpretation</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {sortedBands.map((band, bIdx) => (
                        <TableRow key={bIdx} className="text-sm">
                          <TableCell className="text-center font-bold text-base">
                            <span className={band.grade === "F" ? "text-red-600" : "text-primary"}>
                              {band.grade}
                            </span>
                          </TableCell>
                          <TableCell className="text-center font-mono text-xs">
                            {band.minPct}% — {band.maxPct}%
                          </TableCell>
                          {isSchemeUndergraduate && (
                            <TableCell className="text-center font-mono font-medium">
                              {band.gpa !== undefined && band.gpa !== null ? Number(band.gpa).toFixed(1) : "—"}
                            </TableCell>
                          )}
                          <TableCell className="text-muted-foreground font-medium">
                            {band.interpretation || "—"}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {/* Create / Edit Dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-w-2xl max-h-[90vh] flex flex-col p-0">
          <DialogHeader className="px-4 py-2.5 border-b border-border">
            <DialogTitle className="flex items-center gap-2 text-base">
              <Sliders className="w-4 h-4 text-primary" />
              {editingScheme ? "Edit Grading Scheme" : "Create New Grading Scheme"}
            </DialogTitle>
            <DialogDescription className="text-xs">
              Define academic level, grade letters, min/max mark percentages, and student remarks.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSubmit} className="flex flex-col flex-1 overflow-hidden">
            <div className="px-4 py-3 space-y-3 overflow-y-auto flex-1">
              {/* Scheme Basic Info */}
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5">
                <div className="sm:col-span-2 space-y-1">
                  <label className="text-xs font-semibold text-slate-700">Scheme Name *</label>
                  <Input
                    placeholder="e.g. Intermediate Standard Grading"
                    value={formName}
                    onChange={(e) => setFormName(e.target.value)}
                    className="h-8 text-xs"
                    required
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">Academic Level *</label>
                  <Select
                    value={formLevel}
                    onValueChange={(val) => setFormLevel(val)}
                  >
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue placeholder="Select level" />
                    </SelectTrigger>
                    <SelectContent>
                      {PROGRAM_LEVELS.map((lvl) => {
                        const isTaken =
                          existingLevels.has(lvl.value) &&
                          (!editingScheme || editingScheme.level !== lvl.value);
                        return (
                          <SelectItem key={lvl.value} value={lvl.value} disabled={isTaken}>
                            {lvl.label} {isTaken ? "(Scheme exists)" : ""}
                          </SelectItem>
                        );
                      })}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-semibold text-slate-700">Pass %</label>
                    <span className="text-[10px] text-muted-foreground font-medium">Auto-derived from Band 'F'</span>
                  </div>
                  <Input
                    type="number"
                    min="0"
                    max="100"
                    value={formPassPercentage}
                    onChange={(e) => handlePassPercentageChange(e.target.value)}
                    className="h-8 text-xs font-semibold no-spinners [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                  />
                </div>
              </div>

              {/* Bands Table Editor */}
              <div className="space-y-1.5 pt-1">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-700">
                    Grade Bands &amp; Remarks {isFormUndergraduate ? "(with GPA)" : "(Percentage Only)"}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleAddBand}
                    className="h-6 text-xs px-2 gap-1"
                  >
                    <Plus className="w-3 h-3" /> Add Band
                  </Button>
                </div>

                <div className="border rounded-md overflow-x-auto">
                  <Table className="min-w-[540px]">
                    <TableHeader>
                      <TableRow className="bg-muted/40 text-xs">
                        <TableHead className="w-20 py-1 px-2">Grade *</TableHead>
                        <TableHead className="w-20 py-1 px-2">Min %</TableHead>
                        <TableHead className="w-20 py-1 px-2">Max %</TableHead>
                        {isFormUndergraduate && (
                          <TableHead className="w-16 py-1 px-2">GPA</TableHead>
                        )}
                        <TableHead className="py-1 px-2">Remarks / Remarks for Student</TableHead>
                        <TableHead className="w-10 py-1 px-2 text-center"></TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {formBands.map((band, idx) => (
                        <TableRow key={idx}>
                          <TableCell className="p-1 px-2">
                            <Select
                              value={band.grade}
                              onValueChange={(val) => handleBandChange(idx, "grade", val)}
                            >
                              <SelectTrigger className="h-7 text-xs font-bold w-[78px]">
                                <SelectValue placeholder="Grade" />
                              </SelectTrigger>
                              <SelectContent>
                                {STANDARD_GRADE_SYMBOLS.map((sym) => (
                                  <SelectItem key={sym} value={sym} className="font-bold text-xs">
                                    {sym}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </TableCell>
                          <TableCell className="p-1 px-2">
                            <Input
                              type="number"
                              min="0"
                              step="any"
                              value={band.minPct}
                              onChange={(e) => handleBandChange(idx, "minPct", e.target.value)}
                              placeholder="0"
                              className="h-7 text-xs no-spinners [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                            />
                          </TableCell>
                          <TableCell className="p-1 px-2">
                            <Input
                              type="number"
                              min="0"
                              step="any"
                              value={band.maxPct}
                              onChange={(e) => handleBandChange(idx, "maxPct", e.target.value)}
                              placeholder="100"
                              className="h-7 text-xs no-spinners [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                            />
                          </TableCell>
                          {isFormUndergraduate && (
                            <TableCell className="p-1 px-2">
                              <Input
                                type="number"
                                min="0"
                                step="any"
                                value={band.gpa ?? ""}
                                onChange={(e) => handleBandChange(idx, "gpa", e.target.value)}
                                placeholder="4.0"
                                className="h-7 text-xs no-spinners [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                              />
                            </TableCell>
                          )}
                          <TableCell className="p-1 px-2">
                            <Input
                              value={band.interpretation}
                              onChange={(e) => handleBandChange(idx, "interpretation", e.target.value)}
                              placeholder="e.g. Outstanding / Passed"
                              className="h-7 text-xs"
                            />
                          </TableCell>
                          <TableCell className="p-1 px-2 text-center">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-7 w-7 p-0 text-destructive hover:bg-destructive/10"
                              onClick={() => handleRemoveBand(idx)}
                              disabled={formBands.length <= 1}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </div>
            </div>

            <DialogFooter className="px-4 py-2.5 border-t border-border bg-muted/10 gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 text-xs"
                onClick={() => setDialogOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                size="sm"
                className="h-8 text-xs"
                disabled={createMutation.isPending || updateMutation.isPending}
              >
                {editingScheme ? "Save Changes" : "Create Scheme"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Alert */}
      <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <AlertDialogContent>
          {associatedExamsCount > 0 ? (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle className="flex items-center gap-2 text-destructive">
                  <AlertTriangle className="w-5 h-5 text-amber-500 shrink-0" />
                  Cannot Delete Grading Scheme
                </AlertDialogTitle>
                <AlertDialogDescription className="space-y-2 text-sm text-foreground/80">
                  <p>
                    <strong>{schemeToDelete?.name}</strong> is currently associated with{" "}
                    <span className="font-semibold text-destructive">{associatedExamsCount} examination(s)</span> in the Examination module.
                  </p>
                  <p className="text-muted-foreground text-xs">
                    Deleting this scheme is not allowed to prevent orphan records and corrupted result calculations. Please delete or reassign the associated examinations first.
                  </p>
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel onClick={() => setSchemeToDelete(null)}>Understood</AlertDialogCancel>
              </AlertDialogFooter>
            </>
          ) : (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>Delete Grading Scheme?</AlertDialogTitle>
                <AlertDialogDescription>
                  Are you sure you want to delete <strong>{schemeToDelete?.name}</strong>? This action cannot be undone.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel onClick={() => setSchemeToDelete(null)}>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  className="bg-destructive hover:bg-destructive/90 text-white"
                  onClick={() => {
                    if (schemeToDelete) {
                      deleteMutation.mutate(schemeToDelete.id || schemeToDelete._id);
                    }
                  }}
                >
                  Delete
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};

export default GradingSetupTab;
