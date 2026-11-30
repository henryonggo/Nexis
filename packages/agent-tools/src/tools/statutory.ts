import type { Rupiah } from "@nexis/money";
import {
  computeDecemberReconciliation,
  computeMonthlyPayroll,
  computeThr,
  ptkpCategory,
  PTKP_STATUSES,
  JKK_RISK_CLASSES,
  periodStart,
  periodEnd,
  effectiveOn,
  sumFixedAllowances,
  normalizeWorkDays,
  hireProrationFactor,
  prorateByFactor,
  type AnnualTaxConfig,
  type HireProrationFactor,
  type JkkRiskClass,
  type PayrollConfig,
  type PayrollResult,
  type PtkpStatus,
  type TerCategory,
} from "@nexis/payroll";
import type { HaltReason } from "../result";
import type { YtdTotals } from "./load-inputs";

/**
 * Shared per-employee statutory computation over PRELOADED rows — the pure
 * core of compute_pph21_for_employee (one employee) and compute_payroll_run
 * (whole roster). Loading is the tools' job; this module never touches the
 * client, so both tools provably apply identical rules.
 *
 * Never estimates (pivot ground rule 1): any missing/ambiguous input returns
 * halt reasons instead of a number.
 *
 * PTKP_STATUSES / JKK_RISK_CLASSES / periodStart / periodEnd / effectiveOn /
 * sumFixedAllowances live in @nexis/payroll (NEXT-1: one statutory source,
 * shared with apps/web/lib/payroll.ts) — re-exported here so existing
 * imports from "./statutory" keep working.
 */
export { PTKP_STATUSES, JKK_RISK_CLASSES, periodStart, periodEnd, effectiveOn, sumFixedAllowances };

// Row shapes matching the columns the tools select (subset of generated Rows).
export interface CompRow {
  employee_id: string;
  base_salary: number;
  pay_frequency: string;
  fixed_allowances: unknown;
  bpjs_kes_enrolled: boolean;
  jht_enrolled: boolean;
  jp_enrolled: boolean;
  effective_from: string;
  /** Per-employee weekly schedule override (ISO weekdays); falls back to the company default. */
  work_days?: number[] | null;
  currency?: string | null;
  pph21_enrolled?: boolean | null;
}

export interface TaxRow {
  ptkp_status: string;
  has_npwp: boolean;
}

export interface EarningTypeRow {
  id: string;
  name: string;
  calc: string;
  amount: number | null;
  rate_bps: number | null;
  base: string | null;
  taxable: boolean;
  active: boolean;
}

export interface ManualEarningRow {
  custom_type_id: string | null;
  amount_override: number | null;
  enabled: boolean;
}

/** One resolved configurable earning, echoed for the approval queue. */
export interface EarningLineOut {
  label: string;
  amount: Rupiah;
  taxable: boolean;
}

/** Mid-month-hire proration detail, present only when a new hire's pay was prorated (ADR 0006). */
export interface ProrationOut {
  /** The date proration counted from — employee.join_date, else the compensation's effective_from. */
  hireDate: string;
  /** Expected working days from hireDate through the period end. */
  workedDays: number;
  /** Expected working days in the whole period month. */
  totalDays: number;
}

/** December Art. 17 annual PPh 21 reconciliation breakdown (UU HPP). */
export interface ReconciliationOut {
  annualGross: Rupiah;
  annualPensionJhtEmployee: Rupiah;
  ytdPph21Withheld: Rupiah;
  biayaJabatan: Rupiah;
  annualNet: Rupiah;
  pkp: Rupiah;
  annualTax: Rupiah;
  /** annualTax − ytdPph21Withheld. Negative indicates over-withholding (refund). */
  decemberWithholding: Rupiah;
}

/** THR (PP 36/2021) entitlement breakdown, present only for `runType: "thr"`. */
export interface ThrOut {
  monthsWorked: number;
  thrAmount: Rupiah;
}

export interface StatutoryLine {
  employeeId: string;
  fullName: string;
  inputs: {
    baseSalary: Rupiah;
    /** compensation.fixed_allowances + taxable configurable earnings (both prorated if `proration` is set). */
    fixedAllowances: Rupiah;
    gross: Rupiah;
    ptkpStatus: PtkpStatus;
    terCategory: TerCategory;
    hasNpwp: boolean;
    jkkRiskClass: JkkRiskClass;
  };
  /** Resolved configurable earnings (all fixed-amount in v0). NOT prorated — see ADR 0006. */
  earnings: EarningLineOut[];
  /**
   * Total of non-taxable earning lines. NOT part of gross and NOT included in
   * result.netPay (statutory net); the payslip take-home adds it post-tax.
   */
  nonTaxableEarnings: Rupiah;
  /** Full statutory breakdown from @nexis/payroll — all integer rupiah. */
  result: PayrollResult;
  /** Set only for a genuine new hire whose base_salary + fixed_allowances were working-day-prorated. */
  proration?: ProrationOut;
  /** Set only for December monthly runs reconciled under Art. 17 progressive rates. */
  reconciliation?: ReconciliationOut;
  /** Set only for THR runs (`runType: "thr"`). */
  thr?: ThrOut;
}

export interface StatutoryInput {
  employee: { id: string; full_name: string; join_date?: string | null };
  /** ALL compensation rows for this employee (latest in-force row is picked here). */
  comps: CompRow[];
  tax: TaxRow | null;
  /** company_settings.jkk_risk_class, unvalidated. */
  jkkRiskClassRaw: string | null | undefined;
  /** company_settings.work_days, unvalidated — the mid-month-hire proration schedule fallback. */
  companyWorkDaysRaw?: unknown;
  earningTypesById: Map<string, EarningTypeRow>;
  /** This employee's employee_earning rows. */
  manualEarnings: ManualEarningRow[];
  hasGroupAssignment: boolean;
  hasApprovedOvertime: boolean;
  hasApprovedClaims?: boolean;
  hasScheduledLoans?: boolean;
  hasManualDeductions?: boolean;
  config: PayrollConfig;
  /** Present for December runs: triggers Art. 17 annual reconciliation. */
  annualConfig?: AnnualTaxConfig;
  /** Finalized Jan–Nov YTD totals for this employee (December only). */
  ytd?: YtdTotals;
  /** YYYY-MM-DD start of the run period. */
  periodStart: string;
  /** YYYY-MM-DD end of the run period. */
  periodEnd: string;
}

export type StatutoryOutcome = { line: StatutoryLine } | { halts: HaltReason[] };

export function computeEmployeeStatutory(input: StatutoryInput): StatutoryOutcome {
  const { employee } = input;
  const halts: HaltReason[] = [];

  // Latest compensation effective on/before the period end. Unlike the run
  // preview, there is NO fallback to a future-effective row — that would be
  // paying from a contract that isn't in force yet.
  let comp: CompRow | null = null;
  for (const row of input.comps) {
    if (row.effective_from <= input.periodEnd && (!comp || row.effective_from > comp.effective_from)) {
      comp = row;
    }
  }

  // Mid-month-hire proration (ADR 0006, dry-run pre-flight 2026-07-19, staging
  // E-7 effective 2026-07-17). Populated only when the strict new-hire trigger
  // below holds; otherwise the mid_period_compensation halt fires unchanged.
  let proration: HireProrationFactor & { hireDate: string } | null = null;

  if (!comp) {
    halts.push({
      code: "missing_compensation",
      message: `${employee.full_name} has no compensation row in force on ${input.periodEnd}.`,
      needs: "compensation row (base_salary, pay_frequency) effective on/before the period end",
    });
  } else {
    if (comp.currency && comp.currency !== "IDR") {
      halts.push({
        code: "unsupported_currency",
        message: `${employee.full_name} has compensation in "${comp.currency}"; v0 computes IDR-denominated compensation only.`,
      });
    }
    if (comp.pph21_enrolled === false) {
      halts.push({
        code: "pph21_not_enrolled",
        message: `${employee.full_name} has pph21_enrolled disabled; v0 requires statutory PPh 21 withholding.`,
      });
    }
    if (comp.pay_frequency !== "monthly") {
      halts.push({
        code: "unsupported_pay_frequency",
        message: `${employee.full_name} is paid "${comp.pay_frequency}"; v0 computes monthly-paid employees only (daily/mixed needs attendance-derived earned base).`,
      });
    } else if (!Number.isFinite(comp.base_salary) || comp.base_salary <= 0) {
      halts.push({
        code: "invalid_compensation",
        message: `${employee.full_name} has non-positive base_salary (${comp.base_salary}).`,
        needs: "positive integer rupiah base_salary in compensation",
      });
    } else if (comp.effective_from > input.periodStart) {
      // The selected row is not in force for the whole period. This is EITHER a
      // genuine new hire this period (prorate — deterministic, not an estimate)
      // OR a mid-month compensation CHANGE / raise (a split-rate month — still
      // an unmade decision, still halts).
      const hasEarlierComp = input.comps.some((row) => row.effective_from <= input.periodStart);
      const joinDate = employee.join_date ?? null;
      const joinDateConfirmsNewHire =
        !joinDate || (joinDate > input.periodStart && joinDate <= comp.effective_from);

      if (!hasEarlierComp && joinDateConfirmsNewHire) {
        const hireDate = joinDate ?? comp.effective_from;
        const [year, month] = input.periodStart.split("-").map(Number) as [number, number];
        const schedule =
          comp.work_days && comp.work_days.length > 0
            ? normalizeWorkDays(comp.work_days)
            : normalizeWorkDays(input.companyWorkDaysRaw);
        proration = { ...hireProrationFactor(schedule, hireDate, year, month), hireDate };
      } else {
        halts.push({
          code: "mid_period_compensation",
          message: hasEarlierComp
            ? `${employee.full_name}'s compensation changed to a row effective ${comp.effective_from}, after the period start ${input.periodStart} — mid-period compensation changes (a split-rate month) are not supported yet.`
            : `${employee.full_name}'s compensation is effective ${comp.effective_from}, after the period start ${input.periodStart}, but join_date (${joinDate ?? "unset"}) does not confirm a new hire this period — a full month would be estimated.`,
          needs: hasEarlierComp
            ? "compensation effective on/before the period start, or split-rate-month support (not built)"
            : "a join_date after the period start and on/before the compensation's effective_from, confirming a genuine new hire",
        });
      }
    }
  }

  if (!input.tax) {
    halts.push({
      code: "missing_tax_profile",
      message: `${employee.full_name} has no tax profile (PTKP status, NPWP).`,
      needs: "tax_profile row (ptkp_status, has_npwp)",
    });
  } else if (!PTKP_STATUSES.has(input.tax.ptkp_status as PtkpStatus)) {
    halts.push({
      code: "invalid_ptkp_status",
      message: `Unknown PTKP status "${input.tax.ptkp_status}" for ${employee.full_name}.`,
      needs: "one of TK/0..TK/3, K/0..K/3",
    });
  }

  const rawRisk = input.jkkRiskClassRaw;
  if (!rawRisk || !JKK_RISK_CLASSES.has(rawRisk as JkkRiskClass)) {
    halts.push({
      code: "missing_jkk_risk_class",
      message: `Company JKK risk class is ${rawRisk ? `unknown ("${rawRisk}")` : "not set"} in company_settings.`,
      needs: "company_settings.jkk_risk_class ∈ very_low..very_high",
    });
  }

  if (input.hasApprovedOvertime) {
    halts.push({
      code: "overtime_not_supported",
      message: `${employee.full_name} has approved overtime in the period; v0 gross excludes overtime, which would understate PPh 21.`,
    });
  }

  if (input.hasApprovedClaims) {
    halts.push({
      code: "reimbursement_claims_not_supported",
      message: `${employee.full_name} has approved reimbursement claims pending payout; v0 statutory compute does not include claims yet.`,
    });
  }

  if (input.hasScheduledLoans) {
    halts.push({
      code: "loan_installments_not_supported",
      message: `${employee.full_name} has scheduled loan installments due this period; v0 statutory compute does not deduct loans yet.`,
    });
  }

  if (input.hasManualDeductions) {
    halts.push({
      code: "manual_deductions_not_supported",
      message: `${employee.full_name} has manual deductions dated in this period; v0 statutory compute does not apply manual deductions yet.`,
    });
  }

  // Configurable earnings — same resolution rule as apps/web/lib/earnings.ts
  // (group assignment wins, else manual enabled rows; inactive types drop
  // out). v0 computes fixed-amount earnings exactly and halts on anything it
  // can't: a group assignment (shared template semantics not ported yet) or
  // a percentage earning (its base definition follows earned-base logic that
  // lands with the full-cycle tool set).
  const earnings: EarningLineOut[] = [];
  if (input.hasGroupAssignment) {
    halts.push({
      code: "earning_groups_not_supported",
      message: `${employee.full_name} is assigned to an earning group; v0 resolves manual earnings only.`,
    });
  } else {
    for (const row of input.manualEarnings) {
      if (!row.enabled || !row.custom_type_id) continue;
      const type = input.earningTypesById.get(row.custom_type_id);
      if (!type || !type.active) continue;
      if (type.calc !== "fixed") {
        halts.push({
          code: "percent_earnings_not_supported",
          message: `Earning "${type.name}" for ${employee.full_name} is percentage-based; v0 computes fixed-amount earnings only.`,
        });
        continue;
      }
      earnings.push({
        label: type.name,
        amount: Math.round(row.amount_override ?? type.amount ?? 0),
        taxable: type.taxable,
      });
    }
  }

  if (halts.length > 0 || !comp || !input.tax) return { halts };

  const ptkpStatus = input.tax.ptkp_status as PtkpStatus;
  const jkkRiskClass = rawRisk as JkkRiskClass;
  const baseSalaryFull = Math.round(comp.base_salary);
  // Taxable earning lines flow into gross via fixedAllowances — the same
  // path computeRunPreview uses — so PPh 21 sees the full taxable gross.
  // NOT prorated (ADR 0006): the frozen method prorates base_salary and
  // compensation.fixed_allowances only; per-employee configurable earnings are
  // a separate, later decision left as-is.
  const taxableEarnings = earnings.reduce((acc, l) => acc + (l.taxable ? l.amount : 0), 0);
  const nonTaxableEarnings = earnings.reduce((acc, l) => acc + (l.taxable ? 0 : l.amount), 0);
  const compFixedAllowancesFull = sumFixedAllowances(comp.fixed_allowances);

  // Working-day-basis mid-month-hire proration (ADR 0006): both base_salary
  // and compensation.fixed_allowances scale by the SAME workedDays/totalDays
  // fraction; BPJS + PPh 21 TER below then compute on the prorated numbers
  // exactly as they would for a full-month employee — no separate rules.
  const baseSalary = proration ? prorateByFactor(baseSalaryFull, proration) : baseSalaryFull;
  const compFixedAllowances = proration
    ? prorateByFactor(compFixedAllowancesFull, proration)
    : compFixedAllowancesFull;
  const fixedAllowances = compFixedAllowances + taxableEarnings;

  const result = computeMonthlyPayroll(
    {
      baseSalary,
      fixedAllowances,
      overtimePay: 0,
      ptkpStatus,
      hasNpwp: input.tax.has_npwp,
      jkkRiskClass,
      bpjsKesEnrolled: comp.bpjs_kes_enrolled,
      jhtEnrolled: comp.jht_enrolled,
      jpEnrolled: comp.jp_enrolled,
    },
    input.config,
  );

  let reconciliation: ReconciliationOut | undefined;
  if (input.annualConfig) {
    const ytd = input.ytd ?? { annualGross: 0, annualPensionJht: 0, ytdPph21Withheld: 0 };
    const annualGross = ytd.annualGross + result.gross;
    const annualPensionJhtEmployee =
      ytd.annualPensionJht + result.jhtEmployee + result.jpEmployee;
    const dec = computeDecemberReconciliation(
      {
        annualGross,
        ptkpStatus,
        hasNpwp: input.tax.has_npwp,
        annualPensionJhtEmployee,
        ytdPph21Withheld: ytd.ytdPph21Withheld,
      },
      input.annualConfig,
    );
    result.pph21 = Math.max(0, dec.decemberWithholding);
    const statutoryDeductions =
      result.bpjsKesEmployee + result.jhtEmployee + result.jpEmployee + result.pph21;
    result.netPay = Math.max(0, result.gross - statutoryDeductions);
    reconciliation = {
      annualGross,
      annualPensionJhtEmployee,
      ytdPph21Withheld: ytd.ytdPph21Withheld,
      biayaJabatan: dec.biayaJabatan,
      annualNet: dec.annualNet,
      pkp: dec.pkp,
      annualTax: dec.annualTax,
      decemberWithholding: dec.decemberWithholding,
    };
  }

  return {
    line: {
      employeeId: employee.id,
      fullName: employee.full_name,
      inputs: {
        baseSalary,
        fixedAllowances,
        gross: result.gross,
        ptkpStatus,
        terCategory: ptkpCategory(ptkpStatus),
        hasNpwp: input.tax.has_npwp,
        jkkRiskClass,
      },
      earnings,
      nonTaxableEarnings,
      result,
      ...(proration ? { proration } : {}),
      ...(reconciliation ? { reconciliation } : {}),
    },
  };
}

function monthsOfService(joinDate: string, year: number, month: number): number {
  const join = new Date(joinDate);
  const end = new Date(Date.UTC(year, month, 0));
  const months =
    (end.getUTCFullYear() - join.getUTCFullYear()) * 12 +
    (end.getUTCMonth() - join.getUTCMonth()) +
    1;
  return Math.max(0, months);
}

/**
 * Pure per-employee THR computation (PP 36/2021) — mirrors
 * `services/payroll-worker/src/compute.ts` and `apps/web/lib/payroll.ts` to the
 * single rupiah, while halting strictly whenever `join_date`, compensation, or
 * tax profile is missing (agents never estimate tenure).
 */
export function computeEmployeeThr(input: {
  employee: { id: string; full_name: string; join_date?: string | null };
  comps: CompRow[];
  tax: TaxRow | null;
  jkkRiskClassRaw: string | null | undefined;
  year: number;
  month: number;
  periodEnd: string;
}): StatutoryOutcome {
  const { employee } = input;
  const halts: HaltReason[] = [];

  let comp: CompRow | null = null;
  for (const row of input.comps) {
    if (row.effective_from <= input.periodEnd && (!comp || row.effective_from > comp.effective_from)) {
      comp = row;
    }
  }

  if (!comp) {
    halts.push({
      code: "missing_compensation",
      message: `${employee.full_name} has no compensation row in force on ${input.periodEnd}.`,
      needs: "compensation row (base_salary, pay_frequency) effective on/before the period end",
    });
  } else {
    if (comp.currency && comp.currency !== "IDR") {
      halts.push({
        code: "unsupported_currency",
        message: `${employee.full_name} has compensation in "${comp.currency}"; THR agent tools compute IDR-denominated compensation only.`,
      });
    }
    if (comp.pay_frequency !== "monthly") {
      halts.push({
        code: "unsupported_pay_frequency",
        message: `${employee.full_name} is paid "${comp.pay_frequency}"; THR agent tools compute monthly-paid employees only.`,
      });
    } else if (!Number.isFinite(comp.base_salary) || comp.base_salary <= 0) {
      halts.push({
        code: "invalid_compensation",
        message: `${employee.full_name} has non-positive base_salary (${comp.base_salary}).`,
        needs: "positive integer rupiah base_salary in compensation",
      });
    }
  }

  if (!employee.join_date || Number.isNaN(new Date(employee.join_date).getTime())) {
    halts.push({
      code: "missing_join_date",
      message: `${employee.full_name} has no valid join_date; THR tenure cannot be estimated.`,
      needs: "employees.join_date (YYYY-MM-DD) for PP 36/2021 tenure proration",
    });
  }

  if (!input.tax) {
    halts.push({
      code: "missing_tax_profile",
      message: `${employee.full_name} has no tax profile (PTKP status, NPWP).`,
      needs: "tax_profile row (ptkp_status, has_npwp)",
    });
  } else if (!PTKP_STATUSES.has(input.tax.ptkp_status as PtkpStatus)) {
    halts.push({
      code: "invalid_ptkp_status",
      message: `Unknown PTKP status "${input.tax.ptkp_status}" for ${employee.full_name}.`,
      needs: "one of TK/0..TK/3, K/0..K/3",
    });
  }

  const rawRisk = input.jkkRiskClassRaw;
  const jkkRiskClass: JkkRiskClass =
    rawRisk && JKK_RISK_CLASSES.has(rawRisk as JkkRiskClass)
      ? (rawRisk as JkkRiskClass)
      : "low";

  if (halts.length > 0 || !comp || !input.tax || !employee.join_date) return { halts };

  const ptkpStatus = input.tax.ptkp_status as PtkpStatus;
  const baseSalary = Math.round(comp.base_salary);
  const monthsWorked = monthsOfService(employee.join_date, input.year, input.month);
  const thrAmount = computeThr(baseSalary, monthsWorked);

  return {
    line: {
      employeeId: employee.id,
      fullName: employee.full_name,
      inputs: {
        baseSalary,
        fixedAllowances: 0,
        gross: thrAmount,
        ptkpStatus,
        terCategory: ptkpCategory(ptkpStatus),
        hasNpwp: input.tax.has_npwp,
        jkkRiskClass,
      },
      earnings: [],
      nonTaxableEarnings: 0,
      result: {
        gross: thrAmount,
        bpjsKesEmployee: 0,
        bpjsKesEmployer: 0,
        jhtEmployee: 0,
        jhtEmployer: 0,
        jpEmployee: 0,
        jpEmployer: 0,
        jkkEmployer: 0,
        jkmEmployer: 0,
        pph21: 0,
        terRateBps: 0,
        netPay: thrAmount,
      },
      thr: { monthsWorked, thrAmount },
    },
  };
}
