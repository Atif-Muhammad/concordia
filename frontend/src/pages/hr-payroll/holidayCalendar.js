// Holiday dates are YYYY-MM-DD strings (no time zone). Same rules as backend/src/services/workingDays.js.

/** True when the holiday covers the date; a yearly holiday covers the same month-days every year from its first year. */
export function holidayCoversDate(h, date) {
  if (!h?.date || !date) return false;
  const from = h.date;
  const to = h.endDate || h.date;
  if (from <= date && date <= to) return true;
  if (!h.repeatYearly || date.slice(0, 4) < from.slice(0, 4)) return false;
  const md = date.slice(5);
  const fromMd = from.slice(5);
  const toMd = to.slice(5);
  return fromMd <= toMd ? fromMd <= md && md <= toMd : md >= fromMd || md <= toMd;
}

export const dayStr = (year, month, day) =>
  `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

/** { [day]: [{ ...holiday, _type: "global" } | { ...skip, title, _type: "skip" }] } for one month. */
export function entriesForMonth(holidays, skips, year, month) {
  const daysInMonth = new Date(year, month, 0).getDate();
  const out = {};
  for (let d = 1; d <= daysInMonth; d++) {
    const date = dayStr(year, month, d);
    const list = [
      ...holidays.filter((h) => holidayCoversDate(h, date)).map((h) => ({ ...h, _type: "global" })),
      ...skips.filter((s) => s.date === date).map((s) => ({ ...s, title: s.reason || "Class holiday", _type: "skip" })),
    ];
    if (list.length) out[d] = list;
  }
  return out;
}

/** "25 Dec 2026" or "25 Dec 2026 – 27 Dec 2026", plus "every year". */
export function holidayRangeLabel(h, fmt) {
  const one = (s) => fmt(new Date(`${s}T12:00:00`));
  const range = !h.endDate || h.endDate === h.date ? one(h.date) : `${one(h.date)} – ${one(h.endDate)}`;
  return h.repeatYearly ? `${range} (every year)` : range;
}

const atNoon = (s) => new Date(`${s}T12:00:00`);
/** Days from..to with both ends included (9 Dec – 10 Dec = 2). */
export const inclusiveDays = (from, to) =>
  from && to && to >= from ? Math.round((atNoon(to) - atNoon(from)) / 86400000) + 1 : 0;

/** Every holiday day inside from..to (both included): [{ date, title }]. */
export function holidaysInRange(holidays, from, to) {
  const out = [];
  if (!from || !to || to < from) return out;
  for (const d = atNoon(from); ; d.setDate(d.getDate() + 1)) {
    const date = dayStr(d.getFullYear(), d.getMonth() + 1, d.getDate());
    if (date > to) break;
    const h = holidays.find((x) => holidayCoversDate(x, date));
    if (h) out.push({ date, title: h.title || "Holiday" });
  }
  return out;
}
