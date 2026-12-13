import * as React from "react";
import { Calendar as CalendarIcon, ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

/**
 * Year picker with the same trigger look as MonthPicker: a grid of 12 years, paged with the arrows.
 * value / onChange use numbers. min / max limit the selectable years.
 */
export const YearPicker = ({ value, onChange, min = 2000, max = 2100, placeholder = "Select year", className, disabled = false }) => {
  const [open, setOpen] = React.useState(false);
  const year = Number(value) || new Date().getFullYear();
  const [pageStart, setPageStart] = React.useState(year - (year % 12));

  React.useEffect(() => {
    if (open) setPageStart(year - (year % 12));
  }, [open, year]);

  const thisYear = new Date().getFullYear();
  const years = Array.from({ length: 12 }, (_, i) => pageStart + i);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          className={cn(
            "flex h-9 w-full items-center justify-between rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm ring-offset-background focus:outline-none focus:ring-1 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
            !value && "text-muted-foreground",
            className
          )}
        >
          <span className="truncate">{value ? String(value) : placeholder}</span>
          <CalendarIcon className="h-4 w-4 opacity-50 shrink-0 ml-2" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-60 p-3" align="start">
        <div className="flex items-center justify-between pb-2 border-b mb-2">
          <Button type="button" variant="ghost" size="icon" className="h-7 w-7" disabled={pageStart <= min} onClick={() => setPageStart((p) => p - 12)}>
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <span className="text-xs font-semibold">{years[0]} – {years[11]}</span>
          <Button type="button" variant="ghost" size="icon" className="h-7 w-7" disabled={pageStart + 11 >= max} onClick={() => setPageStart((p) => p + 12)}>
            <ChevronRight className="h-4 w-4" />
          </Button>
        </div>
        <div className="grid grid-cols-3 gap-1.5">
          {years.map((y) => {
            const isSelected = Number(value) === y;
            return (
              <Button
                key={y}
                type="button"
                variant={isSelected ? "default" : "outline"}
                size="sm"
                disabled={y < min || y > max}
                className={cn("h-8 text-xs font-normal", isSelected && "font-semibold", !isSelected && y === thisYear && "border-primary text-primary font-medium")}
                onClick={() => {
                  onChange?.(y);
                  setOpen(false);
                }}
              >
                {y}
              </Button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
};

export default YearPicker;
