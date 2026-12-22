import { describe, it, expect } from "vitest";
import { searchSecondaryRows } from "../ReportEngineView";

const columns = [{ key: "receiptNo" }, { key: "student" }];
const rows = [
  { _tone: "group", receiptNo: "Ms. Iqra", student: "Cash Rs 500" },
  { receiptNo: "R-1", student: "Ali Raza" },
  { receiptNo: "R-2", student: "Sara Khan" },
  { _tone: "group", receiptNo: "Mr. Bilal", student: "Cash Rs 300" },
  { receiptNo: "R-3", student: "Ali Khan" },
];

describe("searchSecondaryRows", () => {
  it("keeps the staff heading of a matching receipt; a matching heading keeps all its receipts", () => {
    expect(searchSecondaryRows(rows, columns, "")).toBe(rows);
    expect(searchSecondaryRows(rows, columns, "sara").map((r) => r.receiptNo)).toEqual(["Ms. Iqra", "R-2"]);
    expect(searchSecondaryRows(rows, columns, "ali").map((r) => r.receiptNo)).toEqual(["Ms. Iqra", "R-1", "Mr. Bilal", "R-3"]);
    expect(searchSecondaryRows(rows, columns, "bilal").map((r) => r.receiptNo)).toEqual(["Mr. Bilal", "R-3"]);
    expect(searchSecondaryRows(rows, columns, "zzz")).toEqual([]);
  });
});
