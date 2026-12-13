// The frontend status rules must match backend/src/utils/attendanceStatus.js.
import { describe, it, expect } from "vitest";
import { classify, tally, formatRate, STATUS_CODE } from "../attendanceStatus";
import backend from "../../../../backend/src/utils/attendanceStatus.js";

describe("attendance status rules", () => {
  it("match the backend for every status", () => {
    for (const s of ["PRESENT", "LATE", "HALF_DAY", "ABSENT", "LEAVE", "SHORT_LEAVE", "HOLIDAY", "present", "HD", null]) {
      expect(classify(s)).toBe(backend.classify(s));
    }
    const list = ["PRESENT", "LATE", "ABSENT", "LEAVE", "SHORT_LEAVE", "HOLIDAY", null];
    expect(tally(list)).toEqual(backend.tally(list));
  });

  it("short leave is not in the rate; nothing to measure shows a dash", () => {
    expect(tally(["PRESENT", "SHORT_LEAVE"]).rate).toBe(100);
    expect(formatRate(tally(["SHORT_LEAVE"]).rate)).toBe("—");
    expect(STATUS_CODE.SHORT_LEAVE).toBe("SL");
  });
});
