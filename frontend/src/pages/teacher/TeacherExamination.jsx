import React from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { GraduationCap } from 'lucide-react';
import { MarksEntryTab } from '../examination/MarksEntryTab';

export default function TeacherExamination() {
  return (
    <DashboardLayout>
      <div className="space-y-6 max-w-full overflow-x-hidden">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-foreground flex items-center gap-2">
              <GraduationCap className="w-7 h-7 sm:w-8 sm:h-8 text-primary" />
              Teacher Examination & Marks Entry
            </h1>
            <p className="text-xs sm:text-sm text-muted-foreground mt-1">
              Enter and manage examination marks strictly for your assigned classes and curriculum subjects.
            </p>
          </div>
        </div>

        {/* Authorization Scope Notice */}
        <Alert className="border-primary/20 bg-primary/5 text-foreground py-3">
          <GraduationCap className="h-4 w-4 text-primary" />
          <AlertTitle className="text-sm font-semibold text-primary">Authorized Grading Portal</AlertTitle>
          <AlertDescription className="text-xs text-muted-foreground">
            You are authorized to enter and submit marks strictly for your assigned curriculum subjects. Saving marks automatically updates examination records.
          </AlertDescription>
        </Alert>

        {/* Modernized Marks Entry Component */}
        <MarksEntryTab isTeacherPortal={true} />
      </div>
    </DashboardLayout>
  );
}
