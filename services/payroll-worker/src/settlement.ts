export interface EmployeeClaimsBucket {
  taxableAmount: number;
  nonTaxableAmount: number;
  claimIds: string[];
}

export interface EmployeeLoansBucket {
  amount: number;
  installmentIds: string[];
}

export interface RunSettlementIds {
  claimIds: string[];
  installmentIds: string[];
}

/**
 * Collect reimbursement claim IDs and loan installment IDs that were actually
 * applied to the processed employees in a payroll run.
 *
 * THR runs (`runType === "thr"`) compute PP 36/2021 holiday bonus only — they
 * never pay out reimbursement claims or deduct loan installments. Settling
 * claims or loan installments during a THR run would silently mark unpaid
 * claims as `paid` and undeducted installments as `deducted` (potentially even
 * prematurely settling the parent loan via `tr_update_employee_loan_next_due`).
 * Always returns empty arrays for THR runs.
 */
export function collectRunSettlements(args: {
  runType: "monthly" | "thr";
  processedEmployeeIds: readonly string[];
  claimsByEmployee: ReadonlyMap<string, EmployeeClaimsBucket>;
  loansByEmployee: ReadonlyMap<string, EmployeeLoansBucket>;
}): RunSettlementIds {
  if (args.runType === "thr") {
    return { claimIds: [], installmentIds: [] };
  }

  const claimSet = new Set<string>();
  const installmentSet = new Set<string>();

  for (const empId of args.processedEmployeeIds) {
    const empClaims = args.claimsByEmployee.get(empId);
    if (empClaims) {
      for (const id of empClaims.claimIds) {
        if (id) claimSet.add(id);
      }
    }

    const empLoans = args.loansByEmployee.get(empId);
    if (empLoans) {
      for (const id of empLoans.installmentIds) {
        if (id) installmentSet.add(id);
      }
    }
  }

  return {
    claimIds: Array.from(claimSet),
    installmentIds: Array.from(installmentSet),
  };
}
