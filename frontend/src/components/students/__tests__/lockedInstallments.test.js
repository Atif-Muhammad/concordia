import { describe, it, expect } from "vitest";
import { isLockedInstallment, lockedInstallmentsTotal } from "../studentFormSteps";

// The fee form never changes an installment that is already billed.
describe("locked installments", () => {
  it("locks generated, carried, or paid installments only", () => {
    expect(isLockedInstallment({ hasChallan: true, status: "PENDING" })).toBe(true);
    expect(isLockedInstallment({ challanGenerated: true })).toBe(true);
    expect(isLockedInstallment({ status: "SUPERSEDED" })).toBe(true);
    expect(isLockedInstallment({ paidAmount: 100 })).toBe(true);
    expect(isLockedInstallment({ status: "PAID", discount: 5000, paidAmount: 0 })).toBe(false); // scholarship mark only
    expect(isLockedInstallment({ status: "PENDING" })).toBe(false);
  });

  it("totals the planned tuition fixed on billed installments", () => {
    expect(lockedInstallmentsTotal([{ hasChallan: true, amount: 6000 }, { amount: 4000 }, { paidAmount: 1, amount: 3000 }])).toBe(9000);
  });
});
