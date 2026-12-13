import React from "react";
import { AlertTriangle, ArrowLeft, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

// Shown instead of figures when a report request fails: a report never shows zeros it did not load
export default function ReportError({ title, error, onRetry, onBack }) {
  return (
    <Card>
      <CardContent className="p-6 flex flex-col items-center text-center gap-3">
        <AlertTriangle className="w-8 h-8 text-destructive" />
        <div className="font-semibold">{title} could not be loaded</div>
        <div className="text-sm text-muted-foreground">{error?.message || "The server did not return the report."}</div>
        <div className="flex gap-2">
          {onBack && (
            <Button variant="outline" size="sm" onClick={onBack} className="gap-1.5">
              <ArrowLeft className="w-4 h-4" /> Back
            </Button>
          )}
          <Button size="sm" onClick={() => onRetry?.()} className="gap-1.5">
            <RefreshCw className="w-4 h-4" /> Retry
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
