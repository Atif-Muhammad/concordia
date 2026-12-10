import React, { useRef } from "react";
import { resultCardsDocument } from "./resultCardHtml";

/**
 * Student result cards on screen, one after another, in the same design as Print / PDF minus the college header
 * (each card in its own
 * frame so the card styles stay separate from the app's).
 */
const CardFrame = ({ card }) => {
  const ref = useRef(null);
  const fit = () => {
    const doc = ref.current?.contentDocument;
    if (doc?.body) ref.current.style.height = `${doc.documentElement.scrollHeight + 4}px`;
  };
  return (
    <iframe
      ref={ref}
      title={`${card.examName} result card`}
      srcDoc={resultCardsDocument([card], { branding: false })}
      onLoad={fit}
      className="w-full border-0 bg-white"
      style={{ height: 720 }}
    />
  );
};

const ResultCardsView = ({ cards = [] }) => {
  if (cards.length === 0) {
    return (
      <div className="rounded-lg border border-dashed p-10 text-center text-sm text-muted-foreground">
        Select a student (and exams) to see the result cards.
      </div>
    );
  }
  return (
    <div className="space-y-4">
      {cards.map((card) => (
        <div key={card.examId} className="rounded-lg border shadow-sm overflow-hidden bg-white">
          <CardFrame card={card} />
        </div>
      ))}
    </div>
  );
};

export default ResultCardsView;
