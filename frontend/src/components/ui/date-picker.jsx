import * as React from "react";
import { format } from "date-fns";
import { Calendar as CalendarIcon } from "lucide-react";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn, formatLocalDate } from "@/lib/utils";

// "YYYY-MM-DD" <-> local Date (no UTC shift)
const toDate = (v) => {
  if (!v || typeof v !== "string") return undefined;
  const [y, m, d] = v.split("-").map(Number);
  return y && m && d ? new Date(y, m - 1, d) : undefined;
};

/**
 * Date picker with the same trigger look as MonthPicker. value / onChange use "YYYY-MM-DD" strings,
 * so it drops in where <Input type="date"> was used. min / max limit the selectable days.
 */
export const DatePicker = ({ value, onChange, min, max, placeholder = "Pick a date", className, disabled = false }) => {
  const [open, setOpen] = React.useState(false);
  const selected = toDate(value);
  const disabledDays = [min && { before: toDate(min) }, max && { after: toDate(max) }].filter(Boolean);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          className={cn(
            "flex h-9 w-full items-center justify-between rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm ring-offset-background focus:outline-none focus:ring-1 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
            !selected && "text-muted-foreground",
            className
          )}
        >
          <span className="truncate">{selected ? format(selected, "d MMM yyyy") : placeholder}</span>
          <CalendarIcon className="h-4 w-4 opacity-50 shrink-0 ml-2" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-auto p-0" align="start">
        <Calendar
          mode="single"
          selected={selected}
          defaultMonth={selected}
          disabled={disabledDays}
          onSelect={(day) => {
            if (!day) return;
            onChange?.(formatLocalDate(day));
            setOpen(false);
          }}
          initialFocus
        />
      </PopoverContent>
    </Popover>
  );
};

export default DatePicker;
