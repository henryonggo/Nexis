import { describe, expect, it } from "vitest";
import {
  collectRunSettlements,
  type EmployeeClaimsBucket,
  type EmployeeLoansBucket,
} from "./settlement";

describe("collectRunSettlements", () => {
  const claimsByEmployee = new Map<string, EmployeeClaimsBucket>([
    [
      "emp-1",
      {
        taxableAmount: 100_000,
        nonTaxableAmount: 250_000,
        claimIds: ["claim-1", "claim-2", "claim-1"],
      },
    ],
    [
      "emp-2",
      {
        taxableAmount: 0,
        nonTaxableAmount: 50_000,
        claimIds: ["claim-3"],
      },
    ],
    [
      "emp-unprocessed",
      {
        taxableAmount: 0,
        nonTaxableAmount: 99_000,
        claimIds: ["claim-other"],
      },
    ],
  ]);

  const loansByEmployee = new Map<string, EmployeeLoansBucket>([
    ["emp-1", { amount: 500_000, installmentIds: ["inst-1"] }],
    ["emp-2", { amount: 250_000, installmentIds: ["inst-2", "inst-2"] }],
    ["emp-unprocessed", { amount: 100_000, installmentIds: ["inst-other"] }],
  ]);

  it("never settles reimbursement claims or loan installments during a THR run", () => {
    const result = collectRunSettlements({
      runType: "thr",
      processedEmployeeIds: ["emp-1", "emp-2"],
      claimsByEmployee,
      loansByEmployee,
    });

    expect(result.claimIds).toEqual([]);
    expect(result.installmentIds).toEqual([]);
  });

  it("collects deduplicated claim and installment IDs strictly for processed employees on monthly runs", () => {
    const result = collectRunSettlements({
      runType: "monthly",
      processedEmployeeIds: ["emp-1", "emp-2"],
      claimsByEmployee,
      loansByEmployee,
    });

    expect(result.claimIds).toEqual(["claim-1", "claim-2", "claim-3"]);
    expect(result.installmentIds).toEqual(["inst-1", "inst-2"]);
    expect(result.claimIds).not.toContain("claim-other");
    expect(result.installmentIds).not.toContain("inst-other");
  });

  it("returns empty arrays when processed employees have no claims or loans", () => {
    const result = collectRunSettlements({
      runType: "monthly",
      processedEmployeeIds: ["emp-clean"],
      claimsByEmployee,
      loansByEmployee,
    });

    expect(result).toEqual({ claimIds: [], installmentIds: [] });
  });
});
