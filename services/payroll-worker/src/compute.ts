import { percentBps, type Rupiah } from "@nexis/money";
import {
  buildAnnualTaxConfig,
  buildPayrollConfig,
  buildTerLookup,
  computeDecemberReconciliation,
  computeEarnedBase,
  computeMonthlyPayroll,
  computeOvertimePayFromEntries,
  computeThr,
  effectiveOn,
  expectedWorkdaysInMonth,
  hireProrationFactor,
  JKK_RISK_CLASSES,
  normalizeWorkDays,
  periodEnd as getPeriodEnd,
  periodStart as getPeriodStart,
  prorateByFactor,
  PTKP_STATUSES,
  ptkpCategory,
  sumFixedAllowances,
  toTerRateRows,
  type AnnualTaxConfig,
  type BpjsConfigRow,
  type EmployeePayrollInput,
  type HireProrationFactor,
  type JkkRiskClass,
  type PayFrequency,
  type PayrollConfig,
  type PayrollConfigSnapshot,
  type PtkpRateRow,
  type PtkpStatus,
  type TaxBracketRow,
  type TerCategory,
  type TerRateDbRow,
} from "@nexis/payroll";

export interface CurrencyRow {
  code: string;
  decimals: number;
}

export interface ExchangeRateRow {
  base: string;
  quote: string;
  rate: number | string;
  effective_from: string;
}

export interface WorkerCustomEarningType {
  id: string;
  name: string;
  calc: string;
  amount: number | null;
  rate_bps: number | null;
  base: string | null;
  taxable: boolean;
  active: boolean;
}

export interface WorkerBulkEarnings {
  customById: Map<string, WorkerCustomEarningType>;
  groupItemIds: Map<string, string[]>;
  assignment: Map<string, string>;
  manual: Map<string, { customTypeId: string; amountOverride: number | null }[]>;
}

export interface WorkerEarningLine {
  typeId: string;
  label: string;
  amount: Rupiah;
  taxable: boolean;
}

export interface WorkerEmployeeRow {
  id: string;
  full_name: string;
  join_date: string | null;
}

export interface WorkerCompRow {
  employee_id: string;
  base_salary: number | string;
  pay_frequency: string;
  daily_rate?: number | string | null;
  daily_calc_mode?: string | null;
  work_days?: number[] | null;
  fixed_allowances: unknown;
  currency?: string | null;
  bpjs_kes_enrolled: boolean;
  jht_enrolled: boolean;
  jp_enrolled: boolean;
  effective_from: string;
}

export interface WorkerTaxRow {
  employee_id: string;
  ptkp_status: string;
  has_npwp: boolean;
  npwp?: string | null;
  ktp?: string | null;
}

export interface WorkerEmployeeResult {
  gross: Rupiah;
  bpjsKesEmployee: Rupiah;
  bpjsKesEmployer: Rupiah;
  jhtEmployee: Rupiah;
  jhtEmployer: Rupiah;
  jpEmployee: Rupiah;
  jpEmployer: Rupiah;
  jkkEmployer: Rupiah;
  jkmEmployer: Rupiah;
  pph21: Rupiah;
  terRateBps: number;
  netPay: Rupiah;
  baseSalary: Rupiah;
  allowances: Rupiah;
  overtimePay: Rupiah;
  variableEarnings: Rupiah;
  reimbursementNonTaxable: Rupiah;
  nonTaxableEarnings: Rupiah;
  configurableEarnings: WorkerEarningLine[];
  loanDeduction: Rupiah;
  manualDeduction: Rupiah;
  terCategory: TerCategory | null;
  daysWorked: number | null;
  monthsWorked?: number;
  proration?: (HireProrationFactor & { hireDate: string }) | null;
  payCurrency: string;
  payCurrencyExchangeRate: number;
  payCurrencyBaseSalary: number;
  payCurrencyAllowances: number;
  payCurrencyNetPay: number;
}

/** Narrow untyped `payroll_runs.config_snapshot` JSONB to the frozen snapshot shape. */
export function asPayrollConfigSnapshot(value: unknown): PayrollConfigSnapshot | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (
    typeof v.effectiveDate !== "string" ||
    (v.runType !== "monthly" && v.runType !== "thr") ||
    typeof v.config !== "object" ||
    v.config === null
  ) {
    return null;
  }
  return v as unknown as PayrollConfigSnapshot;
}

/**
 * Determine runType without the operator-precedence bug where a monthly run
 * with 0 BPJS and 0% TER was misclassified as THR.
 */
export function inferRunType(
  configSnapshot: PayrollConfigSnapshot | null,
  run: { total_bpjs_employee: number; total_pph21: number; total_gross: number },
): "monthly" | "thr" {
  if (configSnapshot) return configSnapshot.runType;
  return run.total_bpjs_employee === 0 && run.total_pph21 === 0 && run.total_gross > 0
    ? "thr"
    : "monthly";
}

/**
 * Rebuild PayrollConfig from the persisted snapshot when present (reproducing
 * the exact BPJS rates/caps frozen at draft time), otherwise from live rows on
 * `startDateStr`.
 */
export function resolveWorkerPayrollConfig(
  configSnapshot: PayrollConfigSnapshot | null,
  bpjsRows: (BpjsConfigRow & { effective_from: string; effective_to: string | null })[],
  terRows: (TerRateDbRow & { effective_from: string; effective_to: string | null })[],
  startDateStr: string,
): PayrollConfig {
  const effectiveDate = configSnapshot?.effectiveDate ?? startDateStr;
  const activeTer = effectiveOn(terRows, effectiveDate);
  if (configSnapshot) {
    return {
      ...configSnapshot.config,
      terRateBps: buildTerLookup(toTerRateRows(activeTer)),
    };
  }
  const activeBpjs = effectiveOn(bpjsRows, startDateStr);
  return buildPayrollConfig(activeBpjs, activeTer);
}

export function resolveAnnualConfig(
  ptkpRows: (PtkpRateRow & { effective_from: string; effective_to: string | null })[],
  bracketRows: (TaxBracketRow & { effective_from: string; effective_to: string | null })[],
  startDateStr: string,
): AnnualTaxConfig {
  return buildAnnualTaxConfig(
    effectiveOn(ptkpRows, startDateStr),
    effectiveOn(bracketRows, startDateStr),
  );
}

export function convertToIdr(
  amountMinor: number,
  currencyCode: string,
  currencies: CurrencyRow[],
  exchangeRates: ExchangeRateRow[],
  effectiveDateStr: string,
): Rupiah {
  if (currencyCode === "IDR") return Math.round(amountMinor);
  const currency = currencies.find((c) => c.code === currencyCode);
  const decimals = currency ? currency.decimals : 2;
  const activeRates = exchangeRates
    .filter((r) => r.quote === currencyCode && r.base === "IDR" && r.effective_from <= effectiveDateStr)
    .sort((a, b) => b.effective_from.localeCompare(a.effective_from));
  const exRate = activeRates[0];
  if (!exRate) {
    throw new Error(`Missing exchange rate for ${currencyCode} -> IDR on or before ${effectiveDateStr}`);
  }
  const rate = Number(exRate.rate);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error(`Invalid exchange rate (${exRate.rate}) for ${currencyCode} -> IDR`);
  }
  const amountMajor = amountMinor / Math.pow(10, decimals);
  return Math.round(amountMajor * rate);
}

export function convertFromIdr(
  amountIdr: Rupiah,
  currencyCode: string,
  currencies: CurrencyRow[],
  exchangeRates: ExchangeRateRow[],
  effectiveDateStr: string,
): number {
  if (currencyCode === "IDR") return amountIdr;
  const currency = currencies.find((c) => c.code === currencyCode);
  const decimals = currency ? currency.decimals : 2;
  const activeRates = exchangeRates
    .filter((r) => r.quote === currencyCode && r.base === "IDR" && r.effective_from <= effectiveDateStr)
    .sort((a, b) => b.effective_from.localeCompare(a.effective_from));
  const exRate = activeRates[0];
  if (!exRate) {
    throw new Error(`Missing exchange rate for ${currencyCode} -> IDR on or before ${effectiveDateStr}`);
  }
  const rate = Number(exRate.rate);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error(`Invalid exchange rate (${exRate.rate}) for ${currencyCode} -> IDR`);
  }
  const amountMajor = amountIdr / rate;
  return Math.round(amountMajor * Math.pow(10, decimals));
}

export function buildWorkerBulkEarnings(args: {
  types: WorkerCustomEarningType[];
  groupItems: { group_id: string; custom_type_id: string | null }[];
  assignments: { employee_id: string; group_id: string }[];
  manualRows: { employee_id: string; custom_type_id: string | null; amount_override: number | null; enabled: boolean }[];
}): WorkerBulkEarnings {
  const customById = new Map<string, WorkerCustomEarningType>(
    args.types.map((t) => [t.id, t]),
  );
  const groupItemIds = new Map<string, string[]>();
  for (const it of args.groupItems) {
    if (!it.custom_type_id) continue;
    const list = groupItemIds.get(it.group_id) ?? [];
    list.push(it.custom_type_id);
    groupItemIds.set(it.group_id, list);
  }
  const assignment = new Map<string, string>();
  for (const a of args.assignments) {
    if (a.employee_id && a.group_id) assignment.set(a.employee_id, a.group_id);
  }
  const manual = new Map<string, { customTypeId: string; amountOverride: number | null }[]>();
  for (const m of args.manualRows) {
    if (!m.enabled || !m.custom_type_id) continue;
    const list = manual.get(m.employee_id) ?? [];
    list.push({ customTypeId: m.custom_type_id, amountOverride: m.amount_override ?? null });
    manual.set(m.employee_id, list);
  }
  return { customById, groupItemIds, assignment, manual };
}

export function resolveWorkerEarningLines(
  bulk: WorkerBulkEarnings,
  employeeId: string,
  bases: { gross: Rupiah; baseSalary: Rupiah },
): WorkerEarningLine[] {
  const resolved: { type: WorkerCustomEarningType; amountOverride: number | null }[] = [];
  const groupId = bulk.assignment.get(employeeId);
  if (groupId) {
    for (const id of bulk.groupItemIds.get(groupId) ?? []) {
      const type = bulk.customById.get(id);
      if (type?.active) resolved.push({ type, amountOverride: null });
    }
  } else {
    for (const r of bulk.manual.get(employeeId) ?? []) {
      const type = bulk.customById.get(r.customTypeId);
      if (type?.active) resolved.push({ type, amountOverride: r.amountOverride });
    }
  }

  return resolved.map(({ type, amountOverride }) => {
    let amount: Rupiah;
    if (type.calc === "fixed") {
      amount = Math.round(amountOverride ?? type.amount ?? 0);
    } else {
      const base = type.base === "base_salary" ? bases.baseSalary : bases.gross;
      amount = percentBps(base, type.rate_bps ?? 0);
    }
    return { typeId: type.id, label: type.name, amount, taxable: type.taxable };
  });
}

function monthsOfService(joinDate: string | null, year: number, month: number): number {
  if (!joinDate) return 12;
  const join = new Date(joinDate);
  const end = new Date(Date.UTC(year, month, 0));
  if (Number.isNaN(join.getTime())) return 12;
  const months =
    (end.getUTCFullYear() - join.getUTCFullYear()) * 12 +
    (end.getUTCMonth() - join.getUTCMonth()) +
    1;
  return Math.max(0, months);
}

/**
 * Pure per-employee worker calculation — shares `@nexis/payroll` primitives and
 * ADR 0006 mid-month new-hire proration rules with `@nexis/agent-tools` so an
 * approved agent run processes to the exact same rupiah figures.
 */
export function computeWorkerEmployeeItem(args: {
  employee: WorkerEmployeeRow;
  empComps: WorkerCompRow[];
  tax: WorkerTaxRow | undefined;
  year: number;
  month: number;
  runType: "monthly" | "thr";
  jkkRiskClassRaw: string | null | undefined;
  workweekDays: number;
  companyWorkDaysRaw: unknown;
  config: PayrollConfig;
  annualConfig?: AnnualTaxConfig;
  ytd?: { annualGross: number; annualPensionJht: number; ytdPph21Withheld: number };
  overtimeEntries: { date: string; durationMinutes: number }[];
  holidayDates: Set<string>;
  attendedDatesCount: number;
  manualDaysWorked?: number;
  bulkEarnings: WorkerBulkEarnings;
  claims: { taxableAmount: number; nonTaxableAmount: number };
  loanDeduction: number;
  manualDeduction: number;
  currencies: CurrencyRow[];
  exchangeRates: ExchangeRateRow[];
}): WorkerEmployeeResult {
  const { employee, year, month, runType } = args;
  const startDateStr = getPeriodStart(year, month);
  const endDateStr = getPeriodEnd(year, month);

  // Select latest compensation effective on/before period end (no future fallback).
  let comp: WorkerCompRow | null = null;
  for (const row of args.empComps) {
    if (row.effective_from <= endDateStr && (!comp || row.effective_from > comp.effective_from)) {
      comp = row;
    }
  }
  if (!comp) {
    throw new Error(`Employee ${employee.full_name} has no compensation effective on/before ${endDateStr}`);
  }

  if (!args.tax || !PTKP_STATUSES.has(args.tax.ptkp_status as PtkpStatus)) {
    throw new Error(`Employee ${employee.full_name} has missing or invalid PTKP tax profile`);
  }
  const ptkpStatus = args.tax.ptkp_status as PtkpStatus;
  const hasNpwp = args.tax.has_npwp ?? false;

  const jkkRiskClass: JkkRiskClass =
    args.jkkRiskClassRaw && JKK_RISK_CLASSES.has(args.jkkRiskClassRaw as JkkRiskClass)
      ? (args.jkkRiskClassRaw as JkkRiskClass)
      : "low";

  const empCurrency = comp.currency || "IDR";
  const baseSalaryFull = convertToIdr(
    Number(comp.base_salary),
    empCurrency,
    args.currencies,
    args.exchangeRates,
    startDateStr,
  );
  const rawAllowances = sumFixedAllowances(comp.fixed_allowances);
  const compFixedAllowancesFull = convertToIdr(
    rawAllowances,
    empCurrency,
    args.currencies,
    args.exchangeRates,
    startDateStr,
  );

  let activeRate = 1;
  if (empCurrency !== "IDR") {
    const activeRates = args.exchangeRates
      .filter((r) => r.quote === empCurrency && r.base === "IDR" && r.effective_from <= startDateStr)
      .sort((a, b) => b.effective_from.localeCompare(a.effective_from));
    activeRate = activeRates[0] ? Number(activeRates[0].rate) : 1;
  }

  if (runType === "thr") {
    const months = monthsOfService(employee.join_date, year, month);
    const thrAmount = computeThr(baseSalaryFull, months);
    const payCurrencyNetPay = convertFromIdr(
      thrAmount,
      empCurrency,
      args.currencies,
      args.exchangeRates,
      startDateStr,
    );
    return {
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
      baseSalary: baseSalaryFull,
      allowances: 0,
      overtimePay: 0,
      variableEarnings: 0,
      reimbursementNonTaxable: 0,
      nonTaxableEarnings: 0,
      configurableEarnings: [],
      loanDeduction: 0,
      manualDeduction: 0,
      terCategory: null,
      daysWorked: null,
      monthsWorked: months,
      proration: null,
      payCurrency: empCurrency,
      payCurrencyExchangeRate: activeRate,
      payCurrencyBaseSalary: Number(comp.base_salary),
      payCurrencyAllowances: rawAllowances,
      payCurrencyNetPay,
    };
  }

  const companyWorkDays = normalizeWorkDays(args.companyWorkDaysRaw);
  const schedule =
    comp.work_days && comp.work_days.length > 0
      ? normalizeWorkDays(comp.work_days)
      : companyWorkDays;

  const frequency = (["monthly", "daily", "mixed"].includes(comp.pay_frequency)
    ? comp.pay_frequency
    : "monthly") as PayFrequency;

  // Mid-month new-hire working-day proration (ADR 0006 — matches @nexis/agent-tools).
  let proration: (HireProrationFactor & { hireDate: string }) | null = null;
  if (frequency === "monthly" && comp.effective_from > startDateStr) {
    const hasEarlierComp = args.empComps.some((row) => row.effective_from <= startDateStr);
    const joinDate = employee.join_date ?? null;
    const joinDateConfirmsNewHire =
      !joinDate || (joinDate > startDateStr && joinDate <= comp.effective_from);
    if (!hasEarlierComp && joinDateConfirmsNewHire) {
      const hireDate = joinDate ?? comp.effective_from;
      proration = { ...hireProrationFactor(schedule, hireDate, year, month), hireDate };
    } else {
      throw new Error(
        `Mid-period compensation change on ${comp.effective_from} for ${employee.full_name} requires split-rate support`,
      );
    }
  }

  let baseSalaryInput = proration ? prorateByFactor(baseSalaryFull, proration) : baseSalaryFull;
  const compFixedAllowances = proration
    ? prorateByFactor(compFixedAllowancesFull, proration)
    : compFixedAllowancesFull;
  let daysWorked: number | null = null;

  if (frequency === "daily" || frequency === "mixed") {
    const expectedDays = expectedWorkdaysInMonth(schedule, year, month);
    const calcMode = comp.daily_calc_mode === "manual" ? "manual" : "attendance";
    daysWorked =
      calcMode === "manual"
        ? args.manualDaysWorked ?? 0
        : Math.min(args.attendedDatesCount, expectedDays);

    const rawDailyMinor =
      Number(comp.daily_rate) > 0 ? Number(comp.daily_rate) : Number(comp.base_salary);
    const dailyRateIdr = convertToIdr(
      rawDailyMinor,
      empCurrency,
      args.currencies,
      args.exchangeRates,
      startDateStr,
    );
    baseSalaryInput = computeEarnedBase({
      payFrequency: frequency,
      monthlyBase: frequency === "daily" ? 0 : baseSalaryFull,
      dailyRate: dailyRateIdr,
      daysWorked,
    });
  }

  // Configurable per-employee / group earnings (taxable + non-taxable).
  const configurableEarnings = resolveWorkerEarningLines(args.bulkEarnings, employee.id, {
    gross: baseSalaryInput + compFixedAllowances,
    baseSalary: baseSalaryInput,
  });
  const taxableEarnings = configurableEarnings.reduce(
    (acc, l) => acc + (l.taxable ? l.amount : 0),
    0,
  );
  const nonTaxableEarnings = configurableEarnings.reduce(
    (acc, l) => acc + (l.taxable ? 0 : l.amount),
    0,
  );
  const totalFixedAllowances = compFixedAllowances + taxableEarnings;

  const overtimePay = computeOvertimePayFromEntries({
    entries: args.overtimeEntries,
    monthlyWage: baseSalaryFull,
    holidayDates: args.holidayDates,
    workweekDays: args.workweekDays,
  });

  const input: EmployeePayrollInput = {
    baseSalary: baseSalaryInput,
    fixedAllowances: totalFixedAllowances,
    overtimePay,
    variableEarnings: args.claims.taxableAmount,
    ptkpStatus,
    hasNpwp,
    jkkRiskClass,
    bpjsKesEnrolled: comp.bpjs_kes_enrolled,
    jhtEnrolled: comp.jht_enrolled,
    jpEnrolled: comp.jp_enrolled,
  };

  const result = computeMonthlyPayroll(input, args.config);

  const loanDeduction = Math.max(0, Math.round(args.loanDeduction));
  const manualDeduction = Math.max(0, Math.round(args.manualDeduction));

  if (month === 12 && args.annualConfig) {
    const ytd = args.ytd ?? { annualGross: 0, annualPensionJht: 0, ytdPph21Withheld: 0 };
    const decRecon = computeDecemberReconciliation(
      {
        annualGross: ytd.annualGross + result.gross,
        ptkpStatus,
        hasNpwp,
        annualPensionJhtEmployee: ytd.annualPensionJht + result.jhtEmployee + result.jpEmployee,
        ytdPph21Withheld: ytd.ytdPph21Withheld,
      },
      args.annualConfig,
    );
    result.pph21 = Math.max(0, decRecon.decemberWithholding);
  }

  const statutoryDeductions =
    result.bpjsKesEmployee + result.jhtEmployee + result.jpEmployee + result.pph21;
  const postTaxAdditions = nonTaxableEarnings + args.claims.nonTaxableAmount;
  const postTaxDeductions = loanDeduction + manualDeduction;
  result.netPay = Math.max(
    0,
    Math.max(0, result.gross - statutoryDeductions) + postTaxAdditions - postTaxDeductions,
  );

  const payCurrencyNetPay = convertFromIdr(
    result.netPay,
    empCurrency,
    args.currencies,
    args.exchangeRates,
    startDateStr,
  );

  const payCurrencyTaxableEarnings =
    taxableEarnings > 0
      ? convertFromIdr(
          taxableEarnings,
          empCurrency,
          args.currencies,
          args.exchangeRates,
          startDateStr,
        )
      : 0;

  return {
    ...result,
    baseSalary: baseSalaryInput,
    allowances: totalFixedAllowances,
    overtimePay,
    variableEarnings: args.claims.taxableAmount,
    reimbursementNonTaxable: args.claims.nonTaxableAmount,
    nonTaxableEarnings,
    configurableEarnings,
    loanDeduction,
    manualDeduction,
    terCategory: ptkpCategory(ptkpStatus),
    daysWorked,
    proration,
    payCurrency: empCurrency,
    payCurrencyExchangeRate: activeRate,
    payCurrencyBaseSalary: Number(comp.base_salary),
    payCurrencyAllowances: rawAllowances + payCurrencyTaxableEarnings,
    payCurrencyNetPay,
  };
}
