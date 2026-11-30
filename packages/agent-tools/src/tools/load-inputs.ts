import {
  buildAnnualTaxConfig,
  effectiveOn,
  type AnnualTaxConfig,
} from "@nexis/payroll";
import type { HaltReason } from "../result";
import type { ToolContext } from "../tool";
import type { CompRow, EarningTypeRow, ManualEarningRow, TaxRow } from "./statutory";

/**
 * ONE parameterized loader for the multi-table Supabase read that both
 * compute_payroll_run (whole roster) and compute_pph21_for_employee (one
 * employee) need before they can call computeEmployeeStatutory. Same tables,
 * same column lists, same error handling as before this was extracted — this
 * is a refactor, not a redesign (NEXT-2, docs/pivot/ROADMAP.md).
 *
 * Pass `employeeId` for the single-employee shape (filtered rows, no
 * redundant employee_id column, .maybeSingle()/.limit(1) where the caller
 * already knows there is at most one row); omit it for the whole-roster
 * shape (active employees only, employee_id kept on every table so the
 * caller can index rows per employee).
 */

interface LoadResult<T> {
  data: T | null;
  error: { message: string } | null;
}

export interface EmployeeRow {
  id: string;
  full_name: string;
  status: string;
  /** Mid-month-hire proration input (ADR 0006) — confirms a comp row's effective_from is a genuine hire. */
  join_date: string | null;
}

export interface CompanySettingsRow {
  jkk_risk_class: string | null;
  /** Company default weekly schedule (ISO weekdays); mid-month-hire proration fallback (ADR 0006). */
  work_days: number[] | null;
}

export interface BpjsConfigRow {
  key: string;
  rate_bps: number | null;
  amount: number | null;
  effective_from: string;
  effective_to: string | null;
}

export interface TerRateRow {
  category: string;
  income_lower: number;
  rate_bps: number;
  effective_from: string;
  effective_to: string | null;
}

export interface RosterInputs {
  empRes: LoadResult<EmployeeRow[]>;
  compRes: LoadResult<CompRow[]>;
  taxRes: LoadResult<(TaxRow & { employee_id: string })[]>;
  settingsRes: LoadResult<CompanySettingsRow>;
  bpjsRes: LoadResult<BpjsConfigRow[]>;
  terRes: LoadResult<TerRateRow[]>;
  otRes: LoadResult<{ employee_id: string }[]>;
  earnTypesRes: LoadResult<EarningTypeRow[]>;
  earnRes: LoadResult<(ManualEarningRow & { employee_id: string })[]>;
  earnGroupRes: LoadResult<{ employee_id: string; group_id: string }[]>;
  claimsRes: LoadResult<{ employee_id: string }[]>;
  loansRes: LoadResult<{ employee_id: string }[]>;
  manualDeductRes: LoadResult<{ employee_id: string }[]>;
}

export interface EmployeeInputs {
  empRes: LoadResult<EmployeeRow>;
  compRes: LoadResult<CompRow[]>;
  taxRes: LoadResult<TaxRow>;
  settingsRes: LoadResult<CompanySettingsRow>;
  bpjsRes: LoadResult<BpjsConfigRow[]>;
  terRes: LoadResult<TerRateRow[]>;
  otRes: LoadResult<{ id: string }[]>;
  earnTypesRes: LoadResult<EarningTypeRow[]>;
  earnRes: LoadResult<ManualEarningRow[]>;
  earnGroupRes: LoadResult<{ group_id: string } | null>;
  claimsRes: LoadResult<{ id: string }[]>;
  loansRes: LoadResult<{ id: string }[]>;
  manualDeductRes: LoadResult<{ id: string }[]>;
}

function assertNoLoadErrors(
  results: readonly (readonly [string, { error: { message: string } | null }])[],
): void {
  for (const [label, res] of results) {
    if (res.error) throw new Error(`${label}: ${res.error.message}`);
  }
}

export function loadStatutoryInputs(
  ctx: ToolContext,
  period: { start: string; end: string },
): Promise<RosterInputs>;
export function loadStatutoryInputs(
  ctx: ToolContext,
  period: { start: string; end: string },
  employeeId: string,
): Promise<EmployeeInputs>;
export async function loadStatutoryInputs(
  ctx: ToolContext,
  period: { start: string; end: string },
  employeeId?: string,
): Promise<RosterInputs | EmployeeInputs> {
  const [periodYear, periodMonth] = period.start.split("-").map(Number) as [number, number];

  if (employeeId !== undefined) {
    const [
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
    ] = await Promise.all([
      ctx.supabase
        .from("employees")
        .select("id, full_name, status, join_date")
        .eq("company_id", ctx.companyId)
        .eq("id", employeeId)
        .maybeSingle(),
      ctx.supabase
        .from("compensation")
        .select(
          "employee_id, base_salary, pay_frequency, fixed_allowances, bpjs_kes_enrolled, jht_enrolled, jp_enrolled, effective_from, work_days, currency, pph21_enrolled",
        )
        .eq("company_id", ctx.companyId)
        .eq("employee_id", employeeId),
      ctx.supabase
        .from("tax_profile")
        .select("ptkp_status, has_npwp")
        .eq("company_id", ctx.companyId)
        .eq("employee_id", employeeId)
        .maybeSingle(),
      ctx.supabase
        .from("company_settings")
        .select("jkk_risk_class, work_days")
        .eq("company_id", ctx.companyId)
        .maybeSingle(),
      ctx.supabase.from("bpjs_config").select("key, rate_bps, amount, effective_from, effective_to"),
      ctx.supabase
        .from("ter_rates")
        .select("category, income_lower, rate_bps, effective_from, effective_to"),
      ctx.supabase
        .from("overtime_entries")
        .select("id")
        .eq("company_id", ctx.companyId)
        .eq("employee_id", employeeId)
        .eq("is_approved", true)
        .gte("date", period.start)
        .lte("date", period.end)
        .limit(1),
      ctx.supabase
        .from("custom_earning_types")
        .select("id, name, calc, amount, rate_bps, base, taxable, active")
        .eq("company_id", ctx.companyId),
      ctx.supabase
        .from("employee_earning")
        .select("custom_type_id, amount_override, enabled")
        .eq("company_id", ctx.companyId)
        .eq("employee_id", employeeId),
      ctx.supabase
        .from("employee_earning_group")
        .select("group_id")
        .eq("company_id", ctx.companyId)
        .eq("employee_id", employeeId)
        .maybeSingle(),
      ctx.supabase
        .from("reimbursement_claims")
        .select("id")
        .eq("company_id", ctx.companyId)
        .eq("employee_id", employeeId)
        .eq("status", "approved")
        .is("payroll_run_id", null)
        .limit(1),
      ctx.supabase
        .from("loan_installments")
        .select("id")
        .eq("company_id", ctx.companyId)
        .eq("employee_id", employeeId)
        .eq("status", "scheduled")
        .eq("due_year", periodYear)
        .eq("due_month", periodMonth)
        .limit(1),
      ctx.supabase
        .from("employee_manual_deduction")
        .select("id")
        .eq("company_id", ctx.companyId)
        .eq("employee_id", employeeId)
        .gte("date", period.start)
        .lte("date", period.end)
        .limit(1),
    ]);

    assertNoLoadErrors([
      ["employees", empRes],
      ["compensation", compRes],
      ["tax_profile", taxRes],
      ["company_settings", settingsRes],
      ["bpjs_config", bpjsRes],
      ["ter_rates", terRes],
      ["overtime_entries", otRes],
      ["custom_earning_types", earnTypesRes],
      ["employee_earning", earnRes],
      ["employee_earning_group", earnGroupRes],
      ["reimbursement_claims", claimsRes],
      ["loan_installments", loansRes],
      ["employee_manual_deduction", manualDeductRes],
    ]);

    return {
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
    };
  }

  const [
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
  ] = await Promise.all([
    ctx.supabase
      .from("employees")
      .select("id, full_name, status, join_date")
      .eq("company_id", ctx.companyId)
      .eq("status", "active")
      .order("full_name", { ascending: true }),
    ctx.supabase
      .from("compensation")
      .select(
        "employee_id, base_salary, pay_frequency, fixed_allowances, bpjs_kes_enrolled, jht_enrolled, jp_enrolled, effective_from, work_days, currency, pph21_enrolled",
      )
      .eq("company_id", ctx.companyId),
    ctx.supabase
      .from("tax_profile")
      .select("employee_id, ptkp_status, has_npwp")
      .eq("company_id", ctx.companyId),
    ctx.supabase
      .from("company_settings")
      .select("jkk_risk_class, work_days")
      .eq("company_id", ctx.companyId)
      .maybeSingle(),
    ctx.supabase.from("bpjs_config").select("key, rate_bps, amount, effective_from, effective_to"),
    ctx.supabase
      .from("ter_rates")
      .select("category, income_lower, rate_bps, effective_from, effective_to"),
    ctx.supabase
      .from("overtime_entries")
      .select("employee_id")
      .eq("company_id", ctx.companyId)
      .eq("is_approved", true)
      .gte("date", period.start)
      .lte("date", period.end),
    ctx.supabase
      .from("custom_earning_types")
      .select("id, name, calc, amount, rate_bps, base, taxable, active")
      .eq("company_id", ctx.companyId),
    ctx.supabase
      .from("employee_earning")
      .select("employee_id, custom_type_id, amount_override, enabled")
      .eq("company_id", ctx.companyId),
    ctx.supabase
      .from("employee_earning_group")
      .select("employee_id, group_id")
      .eq("company_id", ctx.companyId),
    ctx.supabase
      .from("reimbursement_claims")
      .select("employee_id")
      .eq("company_id", ctx.companyId)
      .eq("status", "approved")
      .is("payroll_run_id", null),
    ctx.supabase
      .from("loan_installments")
      .select("employee_id")
      .eq("company_id", ctx.companyId)
      .eq("status", "scheduled")
      .eq("due_year", periodYear)
      .eq("due_month", periodMonth),
    ctx.supabase
      .from("employee_manual_deduction")
      .select("employee_id")
      .eq("company_id", ctx.companyId)
      .gte("date", period.start)
      .lte("date", period.end),
  ]);

  assertNoLoadErrors([
    ["employees", empRes],
    ["compensation", compRes],
    ["tax_profile", taxRes],
    ["company_settings", settingsRes],
    ["bpjs_config", bpjsRes],
    ["ter_rates", terRes],
    ["overtime_entries", otRes],
    ["custom_earning_types", earnTypesRes],
    ["employee_earning", earnRes],
    ["employee_earning_group", earnGroupRes],
    ["reimbursement_claims", claimsRes],
    ["loan_installments", loansRes],
    ["employee_manual_deduction", manualDeductRes],
  ]);

  return {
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
  };
}

export interface YtdTotals {
  annualGross: number;
  annualPensionJht: number;
  ytdPph21Withheld: number;
}

export type DecemberInputsOutcome =
  | { annualConfig: AnnualTaxConfig; ytdByEmployee: Map<string, YtdTotals> }
  | { halt: HaltReason[] };

/**
 * Load annual progressive PPh 21 config (`ptkp_rates`, `tax_brackets`) and
 * finalized Jan–Nov YTD totals for December reconciliation (UU HPP Article 17).
 * Halts if any Jan–Nov run in the same year is still unfinalized (`draft`,
 * `queued`, or `processing`) so annual totals are never incomplete.
 */
export async function loadDecemberReconciliationInputs(
  ctx: ToolContext,
  year: number,
  effectiveDate: string,
  employeeId?: string,
): Promise<DecemberInputsOutcome> {
  const [ptkpRes, bracketsRes, runsRes] = await Promise.all([
    ctx.supabase
      .from("ptkp_rates")
      .select("status, annual_amount, effective_from, effective_to"),
    ctx.supabase
      .from("tax_brackets")
      .select("lower_bound, upper_bound, rate_bps, effective_from, effective_to"),
    ctx.supabase
      .from("payroll_runs")
      .select("id, period_month, status")
      .eq("company_id", ctx.companyId)
      .eq("period_year", year)
      .lte("period_month", 11),
  ]);

  assertNoLoadErrors([
    ["ptkp_rates", ptkpRes],
    ["tax_brackets", bracketsRes],
    ["payroll_runs", runsRes],
  ]);

  const halts: HaltReason[] = [];
  const ptkpRows = effectiveOn(ptkpRes.data ?? [], effectiveDate);
  const bracketRows = effectiveOn(bracketsRes.data ?? [], effectiveDate);
  if (ptkpRows.length === 0 || bracketRows.length === 0) {
    halts.push({
      code: "missing_annual_tax_config",
      message: `No ${ptkpRows.length === 0 ? "ptkp_rates" : "tax_brackets"} reference rows in force on ${effectiveDate}.`,
      needs: "seeded ptkp_rates + tax_brackets covering the December period",
    });
  }

  const runs = runsRes.data ?? [];
  const unfinalized = runs.filter(
    (r) => r.status === "draft" || r.status === "queued" || r.status === "processing",
  );
  if (unfinalized.length > 0) {
    const months = unfinalized
      .map((r) => `${year}-${String(r.period_month).padStart(2, "0")} (${r.status})`)
      .join(", ");
    halts.push({
      code: "unfinalized_ytd_runs",
      message: `Cannot reconcile December ${year} PPh 21 while earlier payroll runs are still unfinalized: ${months}.`,
      needs: "complete, pay, or cancel all earlier Jan–Nov runs before December reconciliation",
    });
  }

  if (halts.length > 0) return { halt: halts };

  const finalizedRunIds = runs
    .filter((r) => r.status === "completed" || r.status === "paid")
    .map((r) => r.id);

  const ytdByEmployee = new Map<string, YtdTotals>();
  if (finalizedRunIds.length > 0) {
    let query = ctx.supabase
      .from("payroll_items")
      .select("employee_id, gross_pay, jht_employee, jp_employee, pph21")
      .eq("company_id", ctx.companyId)
      .in("payroll_run_id", finalizedRunIds);
    if (employeeId !== undefined) {
      query = query.eq("employee_id", employeeId);
    }
    const itemsRes = await query;
    if (itemsRes.error) throw new Error(`payroll_items: ${itemsRes.error.message}`);

    for (const item of itemsRes.data ?? []) {
      const cur = ytdByEmployee.get(item.employee_id) ?? {
        annualGross: 0,
        annualPensionJht: 0,
        ytdPph21Withheld: 0,
      };
      ytdByEmployee.set(item.employee_id, {
        annualGross: cur.annualGross + Number(item.gross_pay),
        annualPensionJht:
          cur.annualPensionJht + Number(item.jht_employee) + Number(item.jp_employee),
        ytdPph21Withheld: cur.ytdPph21Withheld + Number(item.pph21),
      });
    }
  }

  const annualConfig = buildAnnualTaxConfig(ptkpRows, bracketRows);
  return { annualConfig, ytdByEmployee };
}
