import React from "react";
import { Check } from "lucide-react";

/** Numbered steps of a multi-step form: active, completed (green) or upcoming; click a circle to jump. */
export default function StepIndicator({ currentStep, completedSteps, onStepClick, stepLabels }) {
    return (
        <div className="flex items-center w-full mb-6 px-2">
            {stepLabels.map((label, i) => {
                const step = i + 1;
                const isActive = step === currentStep;
                const isCompleted = completedSteps.has(step);

                let circleClass = "flex items-center justify-center w-8 h-8 rounded-full text-sm font-semibold border-2 cursor-pointer select-none transition-colors duration-200 ";
                if (isActive) {
                    circleClass += "bg-primary text-primary-foreground border-primary";
                } else if (isCompleted) {
                    circleClass += "bg-green-500 text-white border-green-500";
                } else {
                    circleClass += "bg-muted text-muted-foreground border-muted";
                }

                return (
                    <React.Fragment key={step}>
                        <div className="flex flex-col items-center gap-1">
                            <div
                                className={circleClass}
                                onClick={() => onStepClick(step)}
                                data-step={step}
                                data-state={isActive ? "active" : isCompleted ? "completed" : "upcoming"}
                            >
                                {step}
                            </div>
                            <span className="text-xs text-muted-foreground whitespace-nowrap">{label}</span>
                        </div>
                        {i < stepLabels.length - 1 && (
                            <div className="flex-1 h-0.5 mx-1 mb-4 bg-muted overflow-hidden rounded">
                                <div
                                    className="h-full bg-green-500 transition-all duration-300"
                                    style={{ width: isCompleted ? "100%" : "0%" }}
                                />
                            </div>
                        )}
                    </React.Fragment>
                );
            })}
        </div>
    );
}

/**
 * Side stepper: label and caption on the left of a vertical line, a circle per step (completed = tick,
 * active = filled, upcoming = number). steps = [{ label, caption }]; click a circle or label to jump.
 */
export function VerticalStepIndicator({ currentStep, completedSteps, onStepClick, steps }) {
    return (
        <ol className="relative flex h-full min-h-[360px] max-h-[560px] flex-col justify-between py-2">
            <span aria-hidden className="absolute right-[19px] top-0 bottom-0 w-px bg-border" />
            {steps.map(({ label, caption }, i) => {
                const step = i + 1;
                const isActive = step === currentStep;
                const isCompleted = !isActive && completedSteps.has(step);
                const circle = isActive
                    ? "bg-primary text-primary-foreground border-primary"
                    : isCompleted
                        ? "bg-background text-green-600 border-green-500"
                        : "bg-background text-muted-foreground border-muted-foreground/40";
                return (
                    <li key={step}>
                        <button
                            type="button"
                            onClick={() => onStepClick(step)}
                            data-step={step}
                            data-state={isActive ? "active" : isCompleted ? "completed" : "upcoming"}
                            className="relative flex w-full items-center justify-end gap-4 text-right"
                        >
                            <span className="min-w-0">
                                <span className={`block text-[15px] leading-tight ${isActive ? "font-semibold text-foreground" : "font-medium text-muted-foreground"}`}>{label}</span>
                                {caption && <span className="mt-1 block text-[12.5px] leading-snug text-muted-foreground/80">{caption}</span>}
                            </span>
                            <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full border-2 text-[15px] font-semibold transition-colors ${circle}`}>
                                {isCompleted ? <Check className="h-5 w-5" /> : step}
                            </span>
                        </button>
                    </li>
                );
            })}
        </ol>
    );
}
