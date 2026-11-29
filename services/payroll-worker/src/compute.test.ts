import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@nexis/types";
import { computePayrollRun, executeTool } from "@nexis/agent-tools";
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
          is: (col: string, val: unknown) => {
            rows = rows.filter((r) => (val === null ? r[col] == null : r[col] === val));
            return q;
          },
          gte: (col: string, val: string) => {
            rows = rows.filter((r) => String(r[col]) >= val);
            return q;
          },
          lte: (col: string, val: string) => {
            rows = rows.filter((r) => String(r[col]) <= val);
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
});
