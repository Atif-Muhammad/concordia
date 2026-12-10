import React, { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { FieldError } from "@/components/ui/field-error";
import { getSubjectsForClassWithAssignments } from "../../../config/apis";
import { defaultSubjectSelection, toggleSubject } from "./studentFormSteps";

/**
 * The class's mapped subjects (Academics > S-Class). selected = picked subject ids; null = not chosen yet, which
 * fills in the compulsory subjects once the class's subjects load.
 */
export function useClassSubjects(classId, sessionId, selected, onChange) {
  const { data, isLoading, isError } = useQuery({
    queryKey: ["class-subjects", classId, sessionId || ""],
    queryFn: () => getSubjectsForClassWithAssignments(classId, sessionId),
    enabled: !!classId,
  });
  const subjects = Array.isArray(data) ? data : [];
  const ready = !!classId && !isLoading && !isError;
  useEffect(() => {
    if (ready && selected === null) onChange(defaultSubjectSelection(subjects));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, data, selected]);
  return { subjects, isLoading: !!classId && isLoading, isError, ready };
}

/** Checkboxes: compulsory subjects ticked and locked; optional ones (e.g. Islamiyat / Ethics) picked. */
export default function SubjectPicker({ classId, subjects, isLoading, isError, selected, onChange, error }) {
  const picked = selected || [];
  return (
    <div className="space-y-2">
      <Label>Subjects *</Label>
      {!classId ? (
        <p className="text-xs text-muted-foreground">Select a class first.</p>
      ) : isLoading ? (
        <p className="text-xs text-muted-foreground flex items-center gap-1"><Loader2 className="w-3 h-3 animate-spin" /> Loading subjects…</p>
      ) : isError ? (
        <p className="text-xs text-destructive">Could not load the class subjects.</p>
      ) : subjects.length === 0 ? (
        <p className="text-xs text-amber-600">This class has no subjects mapped. Map them in Academics &gt; S-Class first.</p>
      ) : (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
          {subjects.map((s) => {
            const id = String(s.id);
            return (
              <label
                key={id}
                className={`flex items-center gap-2 rounded-md border px-2.5 py-2 text-sm ${s.isOptional ? "cursor-pointer hover:bg-muted/50" : "bg-muted/40 cursor-not-allowed"}`}
              >
                <Checkbox
                  checked={picked.includes(id)}
                  disabled={!s.isOptional}
                  onCheckedChange={() => onChange(toggleSubject(picked, s))}
                />
                <span className="truncate">{s.name}</span>
                <span className="ml-auto text-[10px] text-muted-foreground">{s.isOptional ? "Optional" : "Compulsory"}</span>
              </label>
            );
          })}
        </div>
      )}
      <FieldError message={error} />
    </div>
  );
}
