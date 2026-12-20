import { useState, useEffect, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { SearchableSelect } from "@/components/ui/SearchableSelect";
import { Users, AlertCircle } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import usePermissions from "@/hooks/usePermissions";
import {
  getTeacherNames,
  getClasses,
  getPrograms,
  getSections,
  getAcademicSessions,
  getClassTeachers,
  saveClassTeachers,
  getTeacherClassMappings,
} from "../../../config/apis";

const idOf = (item) => (item && typeof item === "object" ? String(item.id || item._id || "") : String(item || ""));
const NONE = "none";

/** Teacher Classes: an overview of every teacher's classes, and the class-wise setup form. */
export default function TeacherClassMappingTab() {
  return (
    <Tabs defaultValue="overview" className="space-y-4">
      <TabsList>
        <TabsTrigger value="overview">Teacher Overview</TabsTrigger>
        <TabsTrigger value="setup">Class Setup</TabsTrigger>
      </TabsList>
      <TabsContent value="overview"><TeacherOverview /></TabsContent>
      <TabsContent value="setup"><ClassSetup /></TabsContent>
    </Tabs>
  );
}

/** Every teacher (or one) with the classes / sections they teach in a session and their subjects there. */
function TeacherOverview() {
  const [sessionId, setSessionId] = useState("");
  const [teacherId, setTeacherId] = useState("");

  const { data: teachers = [] } = useQuery({ queryKey: ["teachers"], queryFn: getTeacherNames, retry: 1 });
  const { data: sessions = [] } = useQuery({ queryKey: ["academicSessions"], queryFn: getAcademicSessions, retry: 1 });
  useEffect(() => {
    if (!sessionId && sessions.length) setSessionId(idOf(sessions.find((s) => s.isActive) || sessions[0]));
  }, [sessions, sessionId]);

  // Filtered by session and teacher on the server
  const { data: mappings = [], isLoading } = useQuery({
    queryKey: ["teacherClassMappings", sessionId, teacherId],
    queryFn: () => getTeacherClassMappings(sessionId, teacherId),
    enabled: Boolean(sessionId),
    retry: 1,
  });

  const rows = useMemo(
    () => [...mappings]
      .filter((m) => m.teacherId && m.classId)
      .sort((a, b) => (a.teacherId.name || "").localeCompare(b.teacherId.name || "")
        || (a.classId.name || "").localeCompare(b.classId.name || "")
        || (a.sectionId?.name || "").localeCompare(b.sectionId?.name || "")),
    [mappings]
  );
  const teacherOptions = useMemo(
    () => teachers.map((t) => ({ value: idOf(t), label: t.name, amount: t.staffId, keywords: t.staffId })),
    [teachers]
  );

  return (
    <Card className="shadow-sm">
      <CardHeader className="pb-4 border-b">
        <CardTitle className="flex items-center gap-2 text-xl">
          <Users className="w-5 h-5 text-primary" /> Teacher Overview
        </CardTitle>
        <CardDescription className="text-xs text-muted-foreground mt-1">
          Each teacher's classes, sections and subjects in the selected session.
        </CardDescription>
      </CardHeader>

      <CardContent className="pt-6 space-y-6">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 p-4 bg-muted/40 rounded-lg border">
          <div className="space-y-1.5">
            <Label>Academic Session</Label>
            <Select value={sessionId} onValueChange={setSessionId}>
              <SelectTrigger className="bg-background"><SelectValue placeholder="Select session" /></SelectTrigger>
              <SelectContent>
                {sessions.map((s) => (
                  <SelectItem key={idOf(s)} value={idOf(s)}>
                    {s.name}{s.isActive ? " (Active)" : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>Teacher</Label>
            <SearchableSelect
              options={teacherOptions}
              value={teacherId}
              onChange={setTeacherId}
              placeholder="All teachers"
              allLabel="All teachers"
              searchPlaceholder="Search name or staff ID..."
            />
          </div>
        </div>

        {isLoading ? (
          <p className="text-center py-12 text-sm text-muted-foreground">Loading assignments...</p>
        ) : rows.length === 0 ? (
          <p className="text-center py-12 text-sm text-muted-foreground">No classes are assigned in this session.</p>
        ) : (
          <div className="border rounded-md overflow-hidden bg-background">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/50">
                  <TableHead className="py-3 px-4 text-xs uppercase">Teacher</TableHead>
                  <TableHead className="py-3 px-4 text-xs uppercase">Class</TableHead>
                  <TableHead className="py-3 px-4 text-xs uppercase">Section</TableHead>
                  <TableHead className="py-3 px-4 text-xs uppercase">Subjects</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((m, i) => {
                  const firstOfTeacher = i === 0 || idOf(rows[i - 1].teacherId) !== idOf(m.teacherId);
                  return (
                    <TableRow key={idOf(m)} className={firstOfTeacher && i > 0 ? "border-t-2" : ""}>
                      <TableCell className="py-2.5 px-4 text-sm font-medium align-top">
                        {firstOfTeacher ? (
                          <>
                            {m.teacherId.name}
                            {m.teacherId.staffId ? <span className="block text-xs text-muted-foreground">{m.teacherId.staffId}</span> : null}
                          </>
                        ) : null}
                      </TableCell>
                      <TableCell className="py-2.5 px-4 text-sm align-top">
                        {m.classId.name}
                        {m.classId.programId?.name ? <span className="text-xs text-muted-foreground ml-1">({m.classId.programId.name})</span> : null}
                        {m.isClassTeacher ? <Badge className="ml-2 text-[10px]">Class Teacher</Badge> : null}
                      </TableCell>
                      <TableCell className="py-2.5 px-4 text-sm align-top">{m.sectionId?.name || "Whole class"}</TableCell>
                      <TableCell className="py-2.5 px-4">
                        <div className="flex flex-wrap gap-1">
                          {m.subjects.length
                            ? m.subjects.map((s) => <Badge key={idOf(s)} variant="outline" className="text-[11px]">{s.name}</Badge>)
                            : <span className="text-sm text-muted-foreground">—</span>}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * Class Setup: pick a session, class and section, give each class subject a teacher, and pick the class
 * teacher from those subject teachers. One save writes the whole class setup.
 */
function ClassSetup() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { canCreate, canUpdate } = usePermissions("Academics", "classMapping");
  const canEdit = canCreate || canUpdate;

  const [sessionId, setSessionId] = useState("");
  const [programId, setProgramId] = useState("all");
  const [classId, setClassId] = useState("");
  const [sectionId, setSectionId] = useState("");
  // Draft of the class setup: subjectId -> teacherId ("" = none), plus the class teacher
  const [draft, setDraft] = useState({});
  const [classTeacherId, setClassTeacherId] = useState(NONE);
  const [saving, setSaving] = useState(false);

  const { data: teachers = [] } = useQuery({ queryKey: ["teachers"], queryFn: getTeacherNames, retry: 1 });
  const { data: programs = [] } = useQuery({ queryKey: ["programs"], queryFn: getPrograms, retry: 1 });
  const { data: classes = [] } = useQuery({ queryKey: ["classes"], queryFn: getClasses, retry: 1 });
  const { data: sections = [] } = useQuery({ queryKey: ["sections"], queryFn: getSections, retry: 1 });
  const { data: sessions = [] } = useQuery({ queryKey: ["academicSessions"], queryFn: getAcademicSessions, retry: 1 });

  // Start on the active session
  useEffect(() => {
    if (!sessionId && sessions.length) setSessionId(idOf(sessions.find((s) => s.isActive) || sessions[0]));
  }, [sessions, sessionId]);

  const programClasses = useMemo(
    () => (programId === "all" ? classes : classes.filter((c) => idOf(c.programId) === programId)),
    [classes, programId]
  );
  const selectedClass = classes.find((c) => idOf(c) === classId) || null;
  const classSections = useMemo(
    () => (selectedClass && selectedClass.allowSections !== false ? sections.filter((s) => idOf(s.classId) === classId) : []),
    [sections, selectedClass, classId]
  );
  // A class with sections is set up per section; a class without them as a whole
  const needsSection = classSections.length > 0;
  const ready = Boolean(sessionId && classId && (!needsSection || sectionId));

  const scope = { classId, sessionId, sectionId: needsSection ? sectionId : null };
  const { data: setup } = useQuery({
    queryKey: ["classTeachers", scope.classId, scope.sectionId, scope.sessionId],
    queryFn: () => getClassTeachers(scope),
    enabled: ready,
    retry: 1,
  });

  // Load the saved setup into the draft whenever a different class / section / session is shown
  useEffect(() => {
    if (!setup) return;
    setDraft(Object.fromEntries(setup.subjects.map((s) => [s.subjectId, s.teacher?.id || ""])));
    setClassTeacherId(setup.classTeacherId || NONE);
  }, [setup]);

  // Teacher list for the pickers; keeps a saved teacher who is no longer marked as teaching
  const teacherOptions = useMemo(() => {
    const byId = new Map(teachers.map((t) => [idOf(t), { value: idOf(t), label: t.name, amount: t.staffId, keywords: t.staffId }]));
    (setup?.subjects || []).forEach((s) => {
      if (s.teacher && !byId.has(s.teacher.id)) {
        byId.set(s.teacher.id, { value: s.teacher.id, label: s.teacher.name, amount: s.teacher.staffId, keywords: s.teacher.staffId });
      }
    });
    return [...byId.values()];
  }, [teachers, setup]);
  const teacherName = (id) => teacherOptions.find((o) => o.value === id)?.label || "—";

  // Class teacher choices: the teachers given a subject above
  const subjectTeacherIds = useMemo(() => [...new Set(Object.values(draft).filter(Boolean))], [draft]);
  const effectiveClassTeacher = subjectTeacherIds.includes(classTeacherId) ? classTeacherId : NONE;

  const dirty = Boolean(setup) && (
    setup.subjects.some((s) => (s.teacher?.id || "") !== (draft[s.subjectId] || "")) ||
    (setup.classTeacherId || NONE) !== effectiveClassTeacher
  );

  const handleSave = async () => {
    setSaving(true);
    try {
      await saveClassTeachers({
        ...scope,
        subjects: setup.subjects
          .filter((s) => draft[s.subjectId])
          .map((s) => ({ subjectId: s.subjectId, teacherId: draft[s.subjectId] })),
        classTeacherId: effectiveClassTeacher === NONE ? null : effectiveClassTeacher,
      });
      ["classTeachers", "teacherClassMappings", "teacherSubjectMappings", "classSubjects", "teacherClasses"].forEach((key) =>
        queryClient.invalidateQueries({ queryKey: [key] })
      );
      toast({ title: "Class teachers saved" });
    } catch (err) {
      toast({ title: "Error", description: err?.message || "Something went wrong", variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="shadow-sm">
      <CardHeader className="pb-4 border-b">
        <CardTitle className="flex items-center gap-2 text-xl">
          <Users className="w-5 h-5 text-primary" /> Teacher-Class Assignments
        </CardTitle>
        <CardDescription className="text-xs text-muted-foreground mt-1">
          Pick a class, give each subject a teacher, then choose the class teacher from those teachers.
        </CardDescription>
      </CardHeader>

      <CardContent className="pt-6 space-y-6">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5 p-4 bg-muted/40 rounded-lg border">
          <div className="space-y-1.5">
            <Label>Academic Session</Label>
            <Select value={sessionId} onValueChange={setSessionId}>
              <SelectTrigger className="bg-background"><SelectValue placeholder="Select session" /></SelectTrigger>
              <SelectContent>
                {sessions.map((s) => (
                  <SelectItem key={idOf(s)} value={idOf(s)}>
                    {s.name}{s.isActive ? " (Active)" : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label>Program</Label>
            <Select value={programId} onValueChange={(v) => { setProgramId(v); setClassId(""); setSectionId(""); }}>
              <SelectTrigger className="bg-background"><SelectValue placeholder="All Programs" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Programs</SelectItem>
                {programs.map((p) => <SelectItem key={idOf(p)} value={idOf(p)}>{p.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label>Class</Label>
            <Select value={classId} onValueChange={(v) => { setClassId(v); setSectionId(""); }}>
              <SelectTrigger className="bg-background"><SelectValue placeholder="Select class" /></SelectTrigger>
              <SelectContent>
                {programClasses.map((c) => {
                  const prog = programs.find((p) => idOf(p) === idOf(c.programId));
                  return (
                    <SelectItem key={idOf(c)} value={idOf(c)}>
                      {c.name}{programId === "all" && prog ? ` (${prog.name})` : ""}
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label>Section</Label>
            <Select value={sectionId} onValueChange={setSectionId} disabled={!needsSection}>
              <SelectTrigger className="bg-background">
                <SelectValue placeholder={!classId ? "Select class first" : needsSection ? "Select section" : "Whole class"} />
              </SelectTrigger>
              <SelectContent>
                {classSections.map((s) => <SelectItem key={idOf(s)} value={idOf(s)}>{s.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        </div>

        {!ready ? (
          <p className="text-center py-12 text-sm text-muted-foreground">
            {!classId ? "Select a class to set up its teachers." : "Select a section to set up its teachers."}
          </p>
        ) : !setup ? (
          <p className="text-center py-12 text-sm text-muted-foreground">Loading class subjects...</p>
        ) : setup.subjects.length === 0 ? (
          <p className="text-center py-12 text-sm text-muted-foreground flex items-center justify-center gap-2">
            <AlertCircle className="w-4 h-4 text-amber-600" />
            No subjects are mapped to this class. Map them in the Subject Classes tab first.
          </p>
        ) : (
          <div className="space-y-4">
            <div className="border rounded-md overflow-hidden bg-background">
              <Table>
                <TableHeader>
                  <TableRow className="bg-muted/50">
                    <TableHead className="py-3 px-4 text-xs uppercase">Subject</TableHead>
                    <TableHead className="py-3 px-4 text-xs uppercase w-[45%]">Teacher</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {setup.subjects.map((s) => (
                    <TableRow key={s.subjectId}>
                      <TableCell className="py-2.5 px-4 text-sm font-medium">
                        {s.name}
                        {s.code ? <span className="text-xs text-muted-foreground ml-1">({s.code})</span> : null}
                        {s.isOptional ? <Badge variant="outline" className="ml-2 text-[10px]">Optional</Badge> : null}
                      </TableCell>
                      <TableCell className="py-2.5 px-4">
                        {canEdit ? (
                          <SearchableSelect
                            options={teacherOptions}
                            value={draft[s.subjectId] || ""}
                            onChange={(v) => setDraft((d) => ({ ...d, [s.subjectId]: v }))}
                            placeholder="No teacher"
                            allLabel="No teacher"
                            searchPlaceholder="Search name or staff ID..."
                          />
                        ) : (
                          <span className="text-sm">{draft[s.subjectId] ? teacherName(draft[s.subjectId]) : "—"}</span>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-end gap-4">
              <div className="space-y-1.5 sm:w-72">
                <Label>Class Teacher</Label>
                <Select value={effectiveClassTeacher} onValueChange={setClassTeacherId} disabled={!canEdit}>
                  <SelectTrigger className="bg-background"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>No class teacher</SelectItem>
                    {subjectTeacherIds.map((id) => <SelectItem key={id} value={id}>{teacherName(id)}</SelectItem>)}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  Marks daily attendance from the Teacher Portal. Only teachers given a subject above can be chosen.
                </p>
              </div>
              {canEdit && (
                <Button className="sm:ml-auto" onClick={handleSave} disabled={!dirty || saving}>
                  {saving ? "Saving..." : "Save Class Teachers"}
                </Button>
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
