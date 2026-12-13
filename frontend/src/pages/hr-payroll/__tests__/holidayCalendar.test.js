import { describe, it, expect } from "vitest";
import { holidayCoversDate, entriesForMonth, inclusiveDays, holidaysInRange } from "../holidayCalendar";

describe("holiday calendar", () => {
  it("shows every day of a range, yearly holidays in later years, and several entries on one day", () => {
    const holidays = [
      { id: "h1", title: "Winter break", date: "2026-12-24", endDate: "2026-12-26" },
      { id: "h2", title: "Quaid Day", date: "2025-12-25", endDate: "2025-12-25", repeatYearly: true },
    ];
    const skips = [{ id: "s1", date: "2026-12-28", reason: "Trip" }];
    const days = entriesForMonth(holidays, skips, 2026, 12);
    expect(Object.keys(days).map(Number)).toEqual([24, 25, 26, 28]);
    expect(days[25].map((e) => e.title)).toEqual(["Winter break", "Quaid Day"]);
    expect(days[28][0]).toMatchObject({ _type: "skip", title: "Trip" });
  });

  it("a yearly range over the new year; not before its first year", () => {
    const h = { date: "2026-12-31", endDate: "2027-01-01", repeatYearly: true };
    expect(holidayCoversDate(h, "2029-01-01")).toBe(true);
    expect(holidayCoversDate(h, "2025-12-31")).toBe(false);
  });

  it("counts both ends: 9–10 Dec is 2 days; a holiday on the 9th is listed", () => {
    expect(inclusiveDays("2026-12-09", "2026-12-10")).toBe(2);
    expect(inclusiveDays("2026-12-09", "2026-12-09")).toBe(1);
    expect(inclusiveDays("2026-12-10", "2026-12-09")).toBe(0);
    expect(holidaysInRange([{ date: "2026-12-09", title: "test" }], "2026-12-09", "2026-12-10")).toEqual([{ date: "2026-12-09", title: "test" }]);
  });
});
