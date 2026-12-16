import React, { useRef, useState } from "react";
import { FileX, Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { resultCardsDocument } from "./resultCardHtml";

/**
 * Student result cards on screen, one after another, in the same design as Print / PDF minus the college header
 * (each card in its own frame so the card styles stay separate from the app's). Each card can be printed on its own;
 * the report's Print / Export PDF prints them all.
 */
const CardFrame = ({ card }) => {
  const ref = useRef(null);
  const [loaded, setLoaded] = useState(false);
  const fit = () => {
    const doc = ref.current?.contentDocument;
    if (doc?.body) ref.current.style.height = `${doc.documentElement.scrollHeight + 4}px`;
    setLoaded(true);
  };
  return (
    <div className="relative">
      {!loaded && <ResultCardSkeleton className="absolute inset-0 border-0 shadow-none" />}
      <iframe
        ref={ref}
        title={`${card.examName} result card`}
        srcDoc={resultCardsDocument([card], { branding: false })}
        onLoad={fit}
        className="w-full border-0 bg-white"
        style={{ height: 720 }}
      />
    </div>
  );
};

/** Card-shaped placeholder while a result card loads. */
export const ResultCardSkeleton = ({ className = "" }) => (
  <div className={`rounded-lg border bg-white p-6 space-y-5 shadow-sm ${className}`}>
    <div className="flex items-center gap-4">
      <Skeleton className="h-16 w-16 rounded-md" />
      <div className="space-y-2 flex-1">
        <Skeleton className="h-5 w-1/3" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    </div>
    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
      {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-10" />)}
    </div>
    <div className="space-y-2">
      {Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-7 w-full" />)}
    </div>
    <div className="flex justify-between pt-6">
      {Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-4 w-28" />)}
    </div>
  </div>
);

const ResultCardsView = ({ cards = [], emptyMessage, onPrintCard }) => {
  if (cards.length === 0) {
    return (
      <div className="min-h-[50vh] rounded-lg border border-dashed flex flex-col items-center justify-center gap-3 p-10 text-center">
        <FileX className="w-12 h-12 text-muted-foreground/50" />
        <p className="text-base font-medium text-muted-foreground">No result card to show</p>
        <p className="text-sm text-muted-foreground max-w-md">
          {emptyMessage || "Select a student (and exams) to see the result cards."}
        </p>
      </div>
    );
  }
  return (
    <div className="space-y-4">
      {cards.map((card) => (
        <div key={card.examId} className="rounded-lg border shadow-sm overflow-hidden bg-white">
          {onPrintCard && (
            <div className="flex items-center justify-between gap-2 px-3 py-2 border-b bg-muted/30">
              <span className="text-xs font-semibold text-foreground truncate">{card.examName}</span>
              <Button variant="outline" size="sm" className="h-7 text-xs gap-1.5 shrink-0" onClick={() => onPrintCard(card)}>
                <Printer className="w-3.5 h-3.5" />
                Print / PDF this card
              </Button>
            </div>
          )}
          <CardFrame card={card} />
        </div>
      ))}
    </div>
  );
};

export default ResultCardsView;
