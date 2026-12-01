import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@nexis/types";
import { computePayrollRun, executeTool } from "@nexis/agent-tools";
import { buildAnnualTaxConfig } from "@nexis/payroll";
import {
  buildWorkerBulkEarnings,
  computeWorkerEmployeeItem,
  inferRunType,
  resolveWorkerPayrollConfig,
} from "./compute";

const COMPANY_ID = "93b4e957-339d-4665-9f05-221619d32c2d";

const BPJS_ROWS = [
  { key: "kes_employee", rate_bps: 100, amount: null, effective_from: "2024-01-01", effective_to: null },
  { key: "kes_employer", rate_bps: 400, amount: null, effective_from: "2024-01-01", effective_to: null },
  { key: "jht_employee", rate_bps: 200, amount: null, effective_from: "2024-01-01", effective_to: null },
  { key: "jht_employer", rate_bps: 370, amount: null, effective_from: "2024-01-01", effective_to: null },
  { key: "jp_employee", rate_bps: 100, amount: null, effective_from: "2024-01-01", effective_to: null },
  { key: "jp_employer", rate_bps: 200, amount: null, effective_from: "2024-01-01", effective_to: null },
  { key: "jkm_employer", rate_bps: 30, amount: null, effective_from: "2024-01-01", effective_to: null },
  { key: "kes_cap", rate_bps: null, amount: 12_000_000, effective_from: "2024-01-01", effective_to: null },
  { key: "jp_cap", rate_bps: null, amount: 10_547_400, effective_from: "2024-01-01", effective_to: null },
  { key: "jkk_very_low", rate_bps: 24, amount: null, effective_from: "2024-01-01", effective_to: null },
  { key: "jkk_low", rate_bps: 54, amount: null, effective_from: "2024-01-01", effective_to: null },
  { key: "jkk_medium", rate_bps: 89, amount: null, effective_from: "2024-01-01", effective_to: null },
  { key: "jkk_high", rate_bps: 127, amount: null, effective_from: "2024-01-01", effective_to: null },
  { key: "jkk_very_high", rate_bps: 174, amount: null, effective_from: "2024-01-01", effective_to: null },
];

const TER_ROWS = [
  { category: "A", income_lower: 0, rate_bps: 0, effective_from: "2024-01-01", effective_to: null },
  { category: "A", income_lower: 5_400_001, rate_bps: 25, effective_from: "2024-01-01", effective_to: null },
  { category: "A", income_lower: 9_650_001, rate_bps: 200, effective_from: "2024-01-01", effective_to: null },
  { category: "A", income_lower: 11_600_001, rate_bps: 400, effective_from: "2024-01-01", effective_to: null },
  { category: "B", income_lower: 0, rate_bps: 0, effective_from: "2024-01-01", effective_to: null },
  { category: "B", income_lower: 12_500_001, rate_bps: 300, effective_from: "2024-01-01", effective_to: null },
  { category: "C", income_lower: 0, rate_bps: 0, effective_from: "2024-01-01", effective_to: null },
];

function minimalFakeSupabase(tables: Record<string, Record<string, unknown>[]>) {
  return {
    from(table: string) {
      const makeQuery = () => {
        let rows = [...(tables[table] ?? [])];
        const q = {
          select: () => q,
          eq: (col: string, val: unknown) => {
            rows = rows.filter((r) => r[col] === val);
            return q;
          },
          in: (col: string, vals: readonly unknown[]) => {
            rows = rows.filter((r) => vals.includes(r[col]));
            return q;
          },
          is: (col: string, val: unknown) => {
            rows = rows.filter((r) => (val === null ? r[col] == null : r[col] === val));
            return q;
          },
          gte: (col: string, val: string | number) => {
            rows = rows.filter((r) =>
              typeof val === "number" ? Number(r[col]) >= val : String(r[col]) >= val,
            );
            return q;
          },
          lte: (col: string, val: string | number) => {
            rows = rows.filter((r) =>
              typeof val === "number" ? Number(r[col]) <= val : String(r[col]) <= val,
            );
            return q;
          },
          order: (col: string, opts?: { ascending?: boolean }) => {
            const asc = opts?.ascending ?? true;
            rows.sort((a, b) =>
              asc
                ? String(a[col]).localeCompare(String(b[col]))
                : String(b[col]).localeCompare(String(a[col])),
            );
            return q;
          },
          limit: (n: number) => {
            rows = rows.slice(0, n);
            return q;
          },
          maybeSingle: () => Promise.resolve({ data: rows[0] ?? null, error: null }),
          then: (resolve: (v: unknown) => unknown) =>
            Promise.resolve({ data: rows, error: null }).then(resolve),
        };
        return q;
      };
      return {
        select: () => makeQuery(),
        insert: () => Promise.resolve({ error: null }),
      };
    },
  } as unknown as SupabaseClient<Database>;
}

describe("payroll-worker parity with @nexis/agent-tools (Customer Zero shape)", () => {
  it("matches computePayrollRun to the single rupiah across standard, configurable-earning (E-4), and mid-month-hire (E-7) employees", async () => {
    const employees = [
      { id: "e0000000-0000-0000-0000-000000000001", company_id: COMPANY_ID, full_name: "Andi Wijaya", status: "active", join_date: "2024-03-01" },
      { id: "e0000000-0000-0000-0000-000000000004", company_id: COMPANY_ID, full_name: "Dewi Lestari (E-4)", status: "active", join_date: "2024-06-01" },
      { id: "e0000000-0000-0000-0000-000000000007", company_id: COMPANY_ID, full_name: "Rina Marlina (E-7)", status: "active", join_date: "2026-07-17" },
    ];
    const comps = [
      {
        company_id: COMPANY_ID,
        employee_id: employees[0]!.id,
        base_salary: 13_000_000,
        pay_frequency: "monthly",
        fixed_allowances: 0,
        bpjs_kes_enrolled: true,
        jht_enrolled: true,
        jp_enrolled: true,
        effective_from: "2025-01-01",
        work_days: null,
      },
      {
        company_id: COMPANY_ID,
        employee_id: employees[1]!.id,
        base_salary: 10_000_000,
        pay_frequency: "monthly",
        fixed_allowances: 500_000,
        bpjs_kes_enrolled: true,
        jht_enrolled: true,
        jp_enrolled: true,
        effective_from: "2025-01-01",
        work_days: null,
      },
      {
        company_id: COMPANY_ID,
        employee_id: employees[2]!.id,
        base_salary: 5_000_000,
        pay_frequency: "monthly",
        fixed_allowances: 460_000,
        bpjs_kes_enrolled: true,
        jht_enrolled: true,
        jp_enrolled: true,
        effective_from: "2026-07-17",
        work_days: null,
      },
    ];
    const taxes = [
      { company_id: COMPANY_ID, employee_id: employees[0]!.id, ptkp_status: "K/1", has_npwp: true },
      { company_id: COMPANY_ID, employee_id: employees[1]!.id, ptkp_status: "TK/0", has_npwp: true },
      { company_id: COMPANY_ID, employee_id: employees[2]!.id, ptkp_status: "TK/0", has_npwp: false },
    ];
    const earningTypes = [
      { id: "et-1", company_id: COMPANY_ID, name: "Tunjangan Transport", calc: "fixed", amount: 1_000_000, rate_bps: null, base: null, taxable: true, active: true },
      { id: "et-2", company_id: COMPANY_ID, name: "Tunjangan Jabatan", calc: "fixed", amount: 500_000, rate_bps: null, base: null, taxable: true, active: true },
    ];
    const manualEarnings = [
      { company_id: COMPANY_ID, employee_id: employees[1]!.id, custom_type_id: "et-1", amount_override: 1_200_000, enabled: true },
      { company_id: COMPANY_ID, employee_id: employees[1]!.id, custom_type_id: "et-2", amount_override: null, enabled: true },
    ];

    const agentRes = await executeTool(
      computePayrollRun,
      { year: 2026, month: 7 },
      {
        supabase: minimalFakeSupabase({
          employees,
          compensation: comps,
          tax_profile: taxes,
          company_settings: [{ company_id: COMPANY_ID, jkk_risk_class: "very_low", work_days: [1, 2, 3, 4, 5] }],
          bpjs_config: BPJS_ROWS,
          ter_rates: TER_ROWS,
          custom_earning_types: earningTypes,
          employee_earning: manualEarnings,
          employee_earning_group: [],
          overtime_entries: [],
        }),
        companyId: COMPANY_ID,
        actorId: "owner-1",
      },
    );

    expect(agentRes.status).toBe("ok");
    if (agentRes.status !== "ok") return;

    const config = resolveWorkerPayrollConfig(null, BPJS_ROWS, TER_ROWS, "2026-07-01");
    const bulkEarnings = buildWorkerBulkEarnings({
      types: earningTypes,
      groupItems: [],
      assignments: [],
      manualRows: manualEarnings,
    });

    const workerItems = employees.map((emp) =>
      computeWorkerEmployeeItem({
        employee: emp,
        empComps: comps.filter((c) => c.employee_id === emp.id),
        tax: taxes.find((t) => t.employee_id === emp.id),
        year: 2026,
        month: 7,
        runType: "monthly",
        jkkRiskClassRaw: "very_low",
        workweekDays: 5,
        companyWorkDaysRaw: [1, 2, 3, 4, 5],
        config,
        overtimeEntries: [],
        holidayDates: new Set(),
        attendedDatesCount: 0,
        bulkEarnings,
        claims: { taxableAmount: 0, nonTaxableAmount: 0 },
        loanDeduction: 0,
        manualDeduction: 0,
        currencies: [],
        exchangeRates: [],
      }),
    );

    for (let i = 0; i < employees.length; i++) {
      const agentLine = agentRes.data.lines[i]!;
      const workerItem = workerItems[i]!;
      expect(workerItem.baseSalary).toBe(agentLine.inputs.baseSalary);
      expect(workerItem.allowances).toBe(agentLine.inputs.fixedAllowances);
      expect(workerItem.gross).toBe(agentLine.result.gross);
      expect(workerItem.pph21).toBe(agentLine.result.pph21);
      expect(workerItem.bpjsKesEmployee).toBe(agentLine.result.bpjsKesEmployee);
      expect(workerItem.jhtEmployee).toBe(agentLine.result.jhtEmployee);
      expect(workerItem.jpEmployee).toBe(agentLine.result.jpEmployee);
      expect(workerItem.netPay).toBe(agentLine.result.netPay);
    }

    const workerTotals = workerItems.reduce(
      (acc, r) => ({
        gross: acc.gross + r.gross,
        bpjsEmployee: acc.bpjsEmployee + r.bpjsKesEmployee + r.jhtEmployee + r.jpEmployee,
        bpjsEmployer:
          acc.bpjsEmployer +
          r.bpjsKesEmployer +
          r.jhtEmployer +
          r.jpEmployer +
          r.jkkEmployer +
          r.jkmEmployer,
        pph21: acc.pph21 + r.pph21,
        net: acc.net + r.netPay,
      }),
      { gross: 0, bpjsEmployee: 0, bpjsEmployer: 0, pph21: 0, net: 0 },
    );

    expect(workerTotals).toEqual({
      gross: agentRes.data.totals.gross,
      bpjsEmployee: agentRes.data.totals.bpjsEmployee,
      bpjsEmployer: agentRes.data.totals.bpjsEmployer,
      pph21: agentRes.data.totals.pph21,
      net: agentRes.data.totals.net,
    });
  });

  it("does not misclassify a monthly run with 0 BPJS and 0% TER as THR when snapshot says monthly", () => {
    expect(
      inferRunType(
        {
          effectiveDate: "2026-07-01",
          runType: "monthly",
          config: {
            bpjsKesEmployeeBps: 100,
            bpjsKesEmployerBps: 400,
            jhtEmployeeBps: 200,
            jhtEmployerBps: 370,
            jpEmployeeBps: 100,
            jpEmployerBps: 200,
            jkmEmployerBps: 30,
            jkkEmployerBpsByRisk: { very_low: 24, low: 54, medium: 89, high: 127, very_high: 174 },
            bpjsKesCap: 12_000_000,
            jpCap: 10_547_400,
          },
        },
        { total_bpjs_employee: 0, total_pph21: 0, total_gross: 5_000_000 },
      ),
    ).toBe("monthly");
  });

  it("matches computePayrollRun to the single rupiah for December Art. 17 annual reconciliation", async () => {
    const PTKP_ROWS = [
      { status: "TK/0", annual_amount: 54_000_000, effective_from: "2024-01-01", effective_to: null },
      { status: "TK/1", annual_amount: 58_500_000, effective_from: "2024-01-01", effective_to: null },
      { status: "TK/2", annual_amount: 63_000_000, effective_from: "2024-01-01", effective_to: null },
      { status: "TK/3", annual_amount: 67_500_000, effective_from: "2024-01-01", effective_to: null },
      { status: "K/0", annual_amount: 58_500_000, effective_from: "2024-01-01", effective_to: null },
      { status: "K/1", annual_amount: 63_000_000, effective_from: "2024-01-01", effective_to: null },
      { status: "K/2", annual_amount: 67_500_000, effective_from: "2024-01-01", effective_to: null },
      { status: "K/3", annual_amount: 72_000_000, effective_from: "2024-01-01", effective_to: null },
    ];
    const TAX_BRACKET_ROWS = [
      { lower_bound: 0, upper_bound: 60_000_000, rate_bps: 500, effective_from: "2024-01-01", effective_to: null },
      { lower_bound: 60_000_000, upper_bound: 250_000_000, rate_bps: 1_500, effective_from: "2024-01-01", effective_to: null },
      { lower_bound: 250_000_000, upper_bound: 500_000_000, rate_bps: 2_500, effective_from: "2024-01-01", effective_to: null },
      { lower_bound: 500_000_000, upper_bound: 5_000_000_000, rate_bps: 3_000, effective_from: "2024-01-01", effective_to: null },
      { lower_bound: 5_000_000_000, upper_bound: null, rate_bps: 3_500, effective_from: "2024-01-01", effective_to: null },
    ];

    const employees = [
      { id: "e0000000-0000-0000-0000-000000000011", company_id: COMPANY_ID, full_name: "Andi Wijaya", status: "active", join_date: "2024-03-01" },
      { id: "e0000000-0000-0000-0000-000000000012", company_id: COMPANY_ID, full_name: "Siti Rahayu", status: "active", join_date: "2025-01-01" },
    ];
    const comps = [
      {
        company_id: COMPANY_ID,
        employee_id: employees[0]!.id,
        base_salary: 13_000_000,
        pay_frequency: "monthly",
        fixed_allowances: 0,
        bpjs_kes_enrolled: true,
        jht_enrolled: true,
        jp_enrolled: true,
        effective_from: "2025-01-01",
        work_days: null,
      },
      {
        company_id: COMPANY_ID,
        employee_id: employees[1]!.id,
        base_salary: 5_000_000,
        pay_frequency: "monthly",
        fixed_allowances: 0,
        bpjs_kes_enrolled: true,
        jht_enrolled: true,
        jp_enrolled: true,
        effective_from: "2025-01-01",
        work_days: null,
      },
    ];
    const taxes = [
      { company_id: COMPANY_ID, employee_id: employees[0]!.id, ptkp_status: "K/1", has_npwp: true },
      { company_id: COMPANY_ID, employee_id: employees[1]!.id, ptkp_status: "TK/0", has_npwp: true },
    ];
    const payrollRuns = Array.from({ length: 11 }, (_, idx) => ({
      id: `run-2026-${idx + 1}`,
      company_id: COMPANY_ID,
      period_year: 2026,
      period_month: idx + 1,
      status: "paid",
    }));
    const payrollItems = payrollRuns.flatMap((run) => [
      {
        payroll_run_id: run.id,
        company_id: COMPANY_ID,
        employee_id: employees[0]!.id,
        gross_pay: 13_000_000,
        jht_employee: 260_000,
        jp_employee: 105_474,
        pph21: 390_000,
      },
      {
        payroll_run_id: run.id,
        company_id: COMPANY_ID,
        employee_id: employees[1]!.id,
        gross_pay: 5_000_000,
        jht_employee: 100_000,
        jp_employee: 50_000,
        pph21: run.period_month === 6 ? 400_000 : 0,
      },
    ]);

    const agentRes = await executeTool(
      computePayrollRun,
      { year: 2026, month: 12 },
      {
        supabase: minimalFakeSupabase({
          employees,
          compensation: comps,
          tax_profile: taxes,
          company_settings: [{ company_id: COMPANY_ID, jkk_risk_class: "low", work_days: [1, 2, 3, 4, 5] }],
          bpjs_config: BPJS_ROWS,
          ter_rates: TER_ROWS,
          ptkp_rates: PTKP_ROWS,
          tax_brackets: TAX_BRACKET_ROWS,
          payroll_runs: payrollRuns,
          payroll_items: payrollItems,
          custom_earning_types: [],
          employee_earning: [],
          employee_earning_group: [],
          overtime_entries: [],
        }),
        companyId: COMPANY_ID,
        actorId: "owner-1",
      },
    );
    expect(agentRes.status).toBe("ok");
    if (agentRes.status !== "ok") return;

    const config = resolveWorkerPayrollConfig(null, BPJS_ROWS, TER_ROWS, "2026-12-01");
    const annualConfig = buildAnnualTaxConfig(PTKP_ROWS, TAX_BRACKET_ROWS);
    const bulkEarnings = buildWorkerBulkEarnings({
      types: [],
      groupItems: [],
      assignments: [],
      manualRows: [],
    });
    const ytdByEmp = new Map([
      [employees[0]!.id, { annualGross: 11 * 13_000_000, annualPensionJht: 11 * (260_000 + 105_474), ytdPph21Withheld: 11 * 390_000 }],
      [employees[1]!.id, { annualGross: 11 * 5_000_000, annualPensionJht: 11 * 150_000, ytdPph21Withheld: 400_000 }],
    ]);

    for (let i = 0; i < employees.length; i++) {
      const emp = employees[i]!;
      const workerItem = computeWorkerEmployeeItem({
        employee: emp,
        empComps: comps.filter((c) => c.employee_id === emp.id),
        tax: taxes.find((t) => t.employee_id === emp.id),
        year: 2026,
        month: 12,
        runType: "monthly",
        jkkRiskClassRaw: "low",
        workweekDays: 5,
        companyWorkDaysRaw: [1, 2, 3, 4, 5],
        config,
        annualConfig,
        ytd: ytdByEmp.get(emp.id),
        overtimeEntries: [],
        holidayDates: new Set(),
        attendedDatesCount: 0,
        bulkEarnings,
        claims: { taxableAmount: 0, nonTaxableAmount: 0 },
        loanDeduction: 0,
        manualDeduction: 0,
        currencies: [],
        exchangeRates: [],
      });
      const agentLine = agentRes.data.lines[i]!;
      expect(workerItem.gross).toBe(agentLine.result.gross);
      expect(workerItem.pph21).toBe(agentLine.result.pph21);
      expect(workerItem.bpjsKesEmployee).toBe(agentLine.result.bpjsKesEmployee);
      expect(workerItem.jhtEmployee).toBe(agentLine.result.jhtEmployee);
      expect(workerItem.jpEmployee).toBe(agentLine.result.jpEmployee);
      expect(workerItem.netPay).toBe(agentLine.result.netPay);
    }
  });

  it("matches computePayrollRun to the single rupiah for THR runs across full-year and prorated tenure", async () => {
    const employees = [
      { id: "e0000000-0000-0000-0000-000000000021", company_id: COMPANY_ID, full_name: "Andi Wijaya", status: "active", join_date: "2024-03-01" },
      { id: "e0000000-0000-0000-0000-000000000022", company_id: COMPANY_ID, full_name: "Dina Kartika", status: "active", join_date: "2026-10-01" },
    ];
    const comps = [
      {
        company_id: COMPANY_ID,
        employee_id: employees[0]!.id,
        base_salary: 10_000_000,
        pay_frequency: "monthly",
        fixed_allowances: 0,
        bpjs_kes_enrolled: true,
        jht_enrolled: true,
        jp_enrolled: true,
        effective_from: "2025-01-01",
        work_days: null,
      },
      {
        company_id: COMPANY_ID,
        employee_id: employees[1]!.id,
        base_salary: 6_000_000,
        pay_frequency: "monthly",
        fixed_allowances: 0,
        bpjs_kes_enrolled: true,
        jht_enrolled: true,
        jp_enrolled: true,
        effective_from: "2026-10-01",
        work_days: null,
      },
    ];
    const taxes = [
      { company_id: COMPANY_ID, employee_id: employees[0]!.id, ptkp_status: "K/1", has_npwp: true },
      { company_id: COMPANY_ID, employee_id: employees[1]!.id, ptkp_status: "TK/0", has_npwp: true },
    ];

    const agentRes = await executeTool(
      computePayrollRun,
      { year: 2027, month: 3, runType: "thr" },
      {
        supabase: minimalFakeSupabase({
          employees,
          compensation: comps,
          tax_profile: taxes,
          company_settings: [{ company_id: COMPANY_ID, jkk_risk_class: "low", work_days: [1, 2, 3, 4, 5] }],
          bpjs_config: BPJS_ROWS,
          ter_rates: TER_ROWS,
          custom_earning_types: [],
          employee_earning: [],
          employee_earning_group: [],
          overtime_entries: [],
        }),
        companyId: COMPANY_ID,
        actorId: "owner-1",
      },
    );
    expect(agentRes.status).toBe("ok");
    if (agentRes.status !== "ok") return;

    const config = resolveWorkerPayrollConfig(null, BPJS_ROWS, TER_ROWS, "2027-03-01");
    const bulkEarnings = buildWorkerBulkEarnings({
      types: [],
      groupItems: [],
      assignments: [],
      manualRows: [],
    });

    for (let i = 0; i < employees.length; i++) {
      const emp = employees[i]!;
      const workerItem = computeWorkerEmployeeItem({
        employee: emp,
        empComps: comps.filter((c) => c.employee_id === emp.id),
        tax: taxes.find((t) => t.employee_id === emp.id),
        year: 2027,
        month: 3,
        runType: "thr",
        jkkRiskClassRaw: "low",
        workweekDays: 5,
        companyWorkDaysRaw: [1, 2, 3, 4, 5],
        config,
        overtimeEntries: [],
        holidayDates: new Set(),
        attendedDatesCount: 0,
        bulkEarnings,
        claims: { taxableAmount: 0, nonTaxableAmount: 0 },
        loanDeduction: 0,
        manualDeduction: 0,
        currencies: [],
        exchangeRates: [],
      });
      const agentLine = agentRes.data.lines[i]!;
      expect(workerItem.gross).toBe(agentLine.result.gross);
      expect(workerItem.pph21).toBe(agentLine.result.pph21);
      expect(workerItem.bpjsKesEmployee).toBe(agentLine.result.bpjsKesEmployee);
      expect(workerItem.jhtEmployee).toBe(agentLine.result.jhtEmployee);
      expect(workerItem.jpEmployee).toBe(agentLine.result.jpEmployee);
      expect(workerItem.netPay).toBe(agentLine.result.netPay);
    }
  });

  it("converts IDR configurable earnings into payCurrency without mixing units and guards invalid FX rates", () => {
    const config = resolveWorkerPayrollConfig(null, BPJS_ROWS, TER_ROWS, "2026-07-01");
    const earningTypes = [
      { id: "et-1", company_id: COMPANY_ID, name: "Transport", calc: "fixed", amount: 1_600_000, rate_bps: null, base: null, taxable: true, active: true },
    ];
    const empId = "e0000000-0000-0000-0000-000000000099";
    const bulkEarnings = buildWorkerBulkEarnings({
      types: earningTypes,
      groupItems: [],
      assignments: [],
      manualRows: [{ employee_id: empId, custom_type_id: "et-1", amount_override: null, enabled: true }],
    });
    const currencies = [{ code: "USD", decimals: 2 }];
    const exchangeRates = [{ base: "IDR", quote: "USD", rate: 16_000, effective_from: "2026-01-01" }];

    const item = computeWorkerEmployeeItem({
      employee: { id: empId, full_name: "Expat USD", join_date: "2025-01-01" },
      empComps: [
        {
          employee_id: empId,
          base_salary: 100_000, // $1,000.00 in USD cents -> Rp 16,000,000
          pay_frequency: "monthly",
          fixed_allowances: 5_000, // $50.00 in USD cents -> Rp 800,000
          currency: "USD",
          bpjs_kes_enrolled: true,
          jht_enrolled: true,
          jp_enrolled: true,
          effective_from: "2025-01-01",
          work_days: null,
        },
      ],
      tax: { employee_id: empId, ptkp_status: "TK/0", has_npwp: true },
      year: 2026,
      month: 7,
      runType: "monthly",
      jkkRiskClassRaw: "low",
      workweekDays: 5,
      companyWorkDaysRaw: [1, 2, 3, 4, 5],
      config,
      overtimeEntries: [],
      holidayDates: new Set(),
      attendedDatesCount: 0,
      bulkEarnings,
      claims: { taxableAmount: 0, nonTaxableAmount: 0 },
      loanDeduction: 0,
      manualDeduction: 0,
      currencies,
      exchangeRates,
    });

    // Rp 800,000 (USD $50) + Rp 1,600,000 (IDR transport = USD $100) = Rp 2,400,000 / 15,000 USD cents ($150.00)
    expect(item.baseSalary).toBe(16_000_000);
    expect(item.allowances).toBe(2_400_000);
    expect(item.payCurrency).toBe("USD");
    expect(item.payCurrencyAllowances).toBe(15_000); // $50.00 + $100.00 = $150.00 in cents

    // Invalid (zero/negative) exchange rate must throw instead of producing NaN/Infinity
    expect(() =>
      computeWorkerEmployeeItem({
        employee: { id: empId, full_name: "Expat USD", join_date: "2025-01-01" },
        empComps: [
          {
            employee_id: empId,
            base_salary: 100_000,
            pay_frequency: "monthly",
            fixed_allowances: 0,
            currency: "USD",
            bpjs_kes_enrolled: true,
            jht_enrolled: true,
            jp_enrolled: true,
            effective_from: "2025-01-01",
            work_days: null,
          },
        ],
        tax: { employee_id: empId, ptkp_status: "TK/0", has_npwp: true },
        year: 2026,
        month: 7,
        runType: "monthly",
        jkkRiskClassRaw: "low",
        workweekDays: 5,
        companyWorkDaysRaw: [1, 2, 3, 4, 5],
        config,
        overtimeEntries: [],
        holidayDates: new Set(),
        attendedDatesCount: 0,
        bulkEarnings: buildWorkerBulkEarnings({ types: [], groupItems: [], assignments: [], manualRows: [] }),
        claims: { taxableAmount: 0, nonTaxableAmount: 0 },
        loanDeduction: 0,
        manualDeduction: 0,
        currencies,
        exchangeRates: [{ base: "IDR", quote: "USD", rate: 0, effective_from: "2026-01-01" }],
      }),
    ).toThrow(/Invalid exchange rate/);
  });

  it("selects the versioned BPJS JP wage cap across the 2026-03-01 cutover (SE B/1226/022026)", () => {
    const versionedBpjs = [
      ...BPJS_ROWS.filter((r) => r.key !== "jp_cap"),
      { key: "jp_cap", rate_bps: null, amount: 10_547_400, effective_from: "2024-01-01", effective_to: "2026-02-28" },
      { key: "jp_cap", rate_bps: null, amount: 11_086_300, effective_from: "2026-03-01", effective_to: null },
    ];

    const febConfig = resolveWorkerPayrollConfig(null, versionedBpjs, TER_ROWS, "2026-02-01");
    const marConfig = resolveWorkerPayrollConfig(null, versionedBpjs, TER_ROWS, "2026-03-01");
    const julConfig = resolveWorkerPayrollConfig(null, versionedBpjs, TER_ROWS, "2026-07-01");

    expect(febConfig.jpCap).toBe(10_547_400);
    expect(marConfig.jpCap).toBe(11_086_300);
    expect(julConfig.jpCap).toBe(11_086_300);
  });
});
