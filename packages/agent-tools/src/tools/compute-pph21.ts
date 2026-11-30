import { z } from "zod";
import { buildPayrollConfig } from "@nexis/payroll";
import { defineTool } from "../tool";
import type { HaltReason } from "../result";
import { loadDecemberReconciliationInputs, loadStatutoryInputs } from "./load-inputs";
import {
  computeEmployeeStatutory,
  effectiveOn,
  periodEnd,
  periodStart,
  type EarningLineOut,
  type StatutoryLine,
} from "./statutory";

export type { EarningLineOut };

export interface Pph21Output {
  employee: { id: string; fullName: string };
  period: { year: number; month: number };
  inputs: StatutoryLine["inputs"];
  earnings: EarningLineOut[];
  /** Total of non-taxable earning lines — reported, never folded into gross. */
  nonTaxableEarnings: number;
  result: StatutoryLine["result"];
  proration?: StatutoryLine["proration"];
  reconciliation?: StatutoryLine["reconciliation"];
}

const inputSchema = z.object({
  employeeId: z.string().uuid(),
  year: z.number().int().min(2020).max(2100),
  month: z.number().int().min(1).max(12),
});

export const computePph21ForEmployee = defineTool<z.infer<typeof inputSchema>, Pph21Output>({
  name: "compute_pph21_for_employee",
  description:
    "Compute one monthly-paid employee's statutory payroll breakdown (gross, BPJS, PPh 21 TER for Jan–Nov or Art. 17 annual reconciliation for Dec, net). Read-only; halts on any missing/unmodeled input instead of estimating.",
  requiresApproval: false,
  input: inputSchema,
  async run(input, ctx) {
    const start = periodStart(input.year, input.month);
    const end = periodEnd(input.year, input.month);

    const [inputs, decOutcome] = await Promise.all([
      loadStatutoryInputs(ctx, { start, end }, input.employeeId),
      input.month === 12
        ? loadDecemberReconciliationInputs(ctx, input.year, start, input.employeeId)
        : Promise.resolve(null),
    ]);

    const {
      empRes,
      compRes,
      taxRes,
      settingsRes,
      bpjsRes,
      terRes,
      otRes,
      earnTypesRes,
      earnRes,
      earnGroupRes,
      claimsRes,
      loansRes,
      manualDeductRes,
    } = inputs;

    const employee = empRes.data;
    if (!employee) {
      return {
        halt: [
          {
            code: "employee_not_found",
            message: `No employee ${input.employeeId} visible in company ${ctx.companyId}.`,
            needs: "A valid employee id from fetch_employee_roster.",
          },
        ],
      };
    }

    const halts: HaltReason[] = [];
    if (employee.status !== "active") {
      halts.push({
        code: "employee_not_active",
        message: `${employee.full_name} has status "${employee.status}" — not part of an active payroll run.`,
      });
    }
    if (decOutcome && "halt" in decOutcome) {
      halts.push(...decOutcome.halt);
    }

    const bpjsRows = effectiveOn(bpjsRes.data ?? [], start);
    const terRows = effectiveOn(terRes.data ?? [], start);
    if (bpjsRows.length === 0 || terRows.length === 0) {
      halts.push({
        code: "missing_rate_config",
        message: `No ${bpjsRows.length === 0 ? "bpjs_config" : "ter_rates"} reference rows in force on ${start}.`,
        needs: "seeded bpjs_config + ter_rates covering the period",
      });
      return { halt: halts };
    }
    if (halts.length > 0) return { halt: halts };

    const annualConfig = decOutcome && "annualConfig" in decOutcome ? decOutcome.annualConfig : undefined;
    const ytd = decOutcome && "ytdByEmployee" in decOutcome ? decOutcome.ytdByEmployee.get(employee.id) : undefined;

    const outcome = computeEmployeeStatutory({
      employee,
      comps: compRes.data ?? [],
      tax: taxRes.data,
      jkkRiskClassRaw: settingsRes.data?.jkk_risk_class,
      companyWorkDaysRaw: settingsRes.data?.work_days,
      earningTypesById: new Map((earnTypesRes.data ?? []).map((t) => [t.id, t] as const)),
      manualEarnings: earnRes.data ?? [],
      hasGroupAssignment: Boolean(earnGroupRes.data?.group_id),
      hasApprovedOvertime: (otRes.data ?? []).length > 0,
      hasApprovedClaims: (claimsRes.data ?? []).length > 0,
      hasScheduledLoans: (loansRes.data ?? []).length > 0,
      hasManualDeductions: (manualDeductRes.data ?? []).length > 0,
      config: buildPayrollConfig(bpjsRows, terRows),
      annualConfig,
      ytd,
      periodStart: start,
      periodEnd: end,
    });

    if ("halts" in outcome) return { halt: [...halts, ...outcome.halts] };

    const { line } = outcome;
    return {
      data: {
        employee: { id: line.employeeId, fullName: line.fullName },
        period: { year: input.year, month: input.month },
        inputs: line.inputs,
        earnings: line.earnings,
        nonTaxableEarnings: line.nonTaxableEarnings,
        result: line.result,
        ...(line.proration ? { proration: line.proration } : {}),
        ...(line.reconciliation ? { reconciliation: line.reconciliation } : {}),
      },
    };
  },
});
