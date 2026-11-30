import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@nexis/types";
import { executeTool, type ToolContext } from "../tool";
import { computePayrollRun } from "./compute-payroll-run";
import { fakeSupabase } from "../testing/fake-supabase";
import { baseTables, COMPANY_ID, EMP_BUDI, EMP_SITI } from "./fixtures";

function makeCtx(tables = baseTables()): ToolContext {
  return {
    supabase: fakeSupabase(tables) as unknown as SupabaseClient<Database>,
    companyId: COMPANY_ID,
    actorId: "user-1",
  };
}

const PERIOD = { year: 2026, month: 7 };

/** Complete Siti's data so the whole active roster (Budi + Siti) computes. */
function completedTables() {
  const tables = baseTables();
  tables.compensation.push({
    company_id: COMPANY_ID,
    employee_id: EMP_SITI,
    base_salary: 5_000_000,
    pay_frequency: "monthly",
    fixed_allowances: 0,
    bpjs_kes_enrolled: true,
    jht_enrolled: true,
    jp_enrolled: true,
    effective_from: "2025-02-01",
  });
  tables.tax_profile.push({
    company_id: COMPANY_ID,
    employee_id: EMP_SITI,
    ptkp_status: "TK/0",
    has_npwp: true,
  });
  return tables;
}

describe("compute_payroll_run", () => {
  it("computes every active employee and sums integer-rupiah totals", async () => {
    const result = await executeTool(computePayrollRun, PERIOD, makeCtx(completedTables()));
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;

    expect(result.data.lines.map((l) => l.employeeId)).toEqual([EMP_BUDI, EMP_SITI]);

    // Budi: gross 10,000,000 → pph21 75,000, net 9,525,000 (see pph21 tests).
    // Siti: gross 5,000,000 → TER band A/0 bps → pph21 0; kes 50,000 +
    // jht 100,000 + jp 50,000 → net 4,800,000.
    const siti = result.data.lines[1]!;
    expect(siti.result.pph21).toBe(0);
    expect(siti.result.netPay).toBe(4_800_000);

    expect(result.data.totals).toEqual({
      gross: 15_000_000,
      bpjsEmployee: 400_000 + 200_000, // Budi 400k, Siti 200k (kes+jht+jp)
      bpjsEmployer:
        // Budi: kes 400k + jht 370k + jp 200k + jkk(low 54bps) 54k + jkm 30k
        // Siti: kes 200k + jht 185k + jp 100k + jkk 27k + jkm 15k
        1_054_000 + 527_000,
      pph21: 75_000,
      net: 9_525_000 + 4_800_000,
      nonTaxableEarnings: 0,
    });
    for (const value of Object.values(result.data.totals)) {
      expect(Number.isInteger(value)).toBe(true);
    }
  });

  it("halts with ALL reasons when any employee is incomplete — no partial totals", async () => {
    // Default fixtures: Siti has no compensation and no tax profile.
    const result = await executeTool(computePayrollRun, PERIOD, makeCtx());
    expect(result.status).toBe("halt");
    if (result.status !== "halt") return;
    const codes = result.reasons.map((r) => r.code);
    expect(codes).toContain("missing_compensation");
    expect(codes).toContain("missing_tax_profile");
    // Budi's clean line must NOT leak out as a partial answer.
    expect("data" in result).toBe(false);
  });

  it("halts on an empty active roster", async () => {
    const tables = baseTables();
    tables.employees = tables.employees.map((e) => ({ ...e, status: "inactive" }));
    const result = await executeTool(computePayrollRun, PERIOD, makeCtx(tables));
    expect(result.status).toBe("halt");
    if (result.status !== "halt") return;
    expect(result.reasons[0]!.code).toBe("empty_roster");
  });

  it("halts when rate reference tables have no rows in force", async () => {
    const tables = completedTables();
    tables.bpjs_config = [];
    const result = await executeTool(computePayrollRun, PERIOD, makeCtx(tables));
    expect(result.status).toBe("halt");
    if (result.status !== "halt") return;
    expect(result.reasons[0]!.code).toBe("missing_rate_config");
  });

  // ADR 0006 (dry-run pre-flight 2026-07-19, docs/pivot/dry-run-preflight-2026-07.md):
  // staging's 7th active employee (Rina Marlina) is a GENUINE new hire — her
  // only compensation row is effective 2026-07-17, matching her join_date.
  // The strict trigger (no earlier comp row + join_date confirms the hire)
  // resolves the halt into a working-day-prorated line instead of stopping
  // the run. Numbers hand-computed, matching the pure work-schedule tests:
  //   July 2026: 23 Mon–Fri working days; 2026-07-17 through 2026-07-31 = 11.
  //   base 5,000,000 * 11/23 = 2,391,304.34… -> 2,391,304 (no allowances).
  //   TER A on 2,391,304 (< 5,400,001) = 0 bps -> pph21 0.
  //   kes 1% = 23,913; jht 2% = 47,826; jp 1% = 23,913; net = 2,295,652.
  it("prorates base salary for a genuine new hire — resolves the mid_period_compensation halt (staging E-7)", async () => {
    const tables = completedTables();
    const EMP_HIRE = "20000000-0000-0000-0000-000000000007";
    tables.employees.push({
      id: EMP_HIRE,
      company_id: COMPANY_ID,
      employee_no: "BW-007",
      full_name: "Rina Marlina",
      status: "active",
      join_date: "2026-07-17",
    });
    tables.compensation.push({
      company_id: COMPANY_ID,
      employee_id: EMP_HIRE,
      base_salary: 5_000_000,
      pay_frequency: "monthly",
      fixed_allowances: 0,
      bpjs_kes_enrolled: true,
      jht_enrolled: true,
      jp_enrolled: true,
      effective_from: "2026-07-17",
    });
    tables.tax_profile.push({
      company_id: COMPANY_ID,
      employee_id: EMP_HIRE,
      ptkp_status: "TK/0",
      has_npwp: true,
    });
    const result = await executeTool(computePayrollRun, PERIOD, makeCtx(tables));
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    const rina = result.data.lines.find((l) => l.employeeId === EMP_HIRE);
    expect(rina).toBeDefined();
    expect(rina!.proration).toEqual({ hireDate: "2026-07-17", workedDays: 11, totalDays: 23 });
    expect(rina!.inputs.baseSalary).toBe(2_391_304);
    expect(rina!.inputs.fixedAllowances).toBe(0);
    expect(rina!.inputs.gross).toBe(2_391_304);
    expect(rina!.result.pph21).toBe(0);
    expect(rina!.result.bpjsKesEmployee).toBe(23_913);
    expect(rina!.result.jhtEmployee).toBe(47_826);
    expect(rina!.result.jpEmployee).toBe(23_913);
    expect(rina!.result.netPay).toBe(2_295_652);
    // Budi + Siti's lines are unaffected by Rina's proration. Ordered by
    // full_name ascending (Budi Santoso, Rina Marlina, Siti Rahayu).
    expect(result.data.lines.map((l) => l.employeeId)).toEqual([EMP_BUDI, EMP_HIRE, EMP_SITI]);
    for (const value of Object.values(result.data.totals)) {
      expect(Number.isInteger(value)).toBe(true);
    }
  });

  // A mid-month RAISE for an EXISTING employee — an earlier comp row is in
  // force at the period start, so the strict new-hire trigger's "no earlier
  // comp row" condition fails. This is a split-rate month (an unmade
  // decision, docs/adr/0006) and must still halt, never prorate.
  it("halts on a genuine mid-month compensation CHANGE (an earlier comp row exists) — no proration, no line leaks out", async () => {
    const tables = completedTables();
    // Budi's original row (2025-01-01, in COMPENSATION fixture) stays in
    // force at the period start; this second row models a raise mid-period.
    tables.compensation.push({
      company_id: COMPANY_ID,
      employee_id: EMP_BUDI,
      base_salary: 12_000_000,
      pay_frequency: "monthly",
      fixed_allowances: 0,
      bpjs_kes_enrolled: true,
      jht_enrolled: true,
      jp_enrolled: true,
      effective_from: "2026-07-17",
    });
    const result = await executeTool(computePayrollRun, PERIOD, makeCtx(tables));
    expect(result.status).toBe("halt");
    if (result.status !== "halt") return;
    expect(result.reasons.map((r) => r.code)).toEqual(["mid_period_compensation"]);
    expect(result.reasons[0]!.message).toContain("Budi Santoso");
    expect(result.reasons[0]!.message).toContain("2026-07-17");
    expect(result.reasons[0]!.message).toContain("split-rate month");
    // Siti's clean line must NOT leak out as a partial answer.
    expect("data" in result).toBe(false);
  });

  it("computes December Art. 17 annual reconciliation from finalized Jan–Nov YTD runs (including negative refund visibility)", async () => {
    const tables = completedTables();
    // 11 finalized Jan–Nov runs for 2026.
    for (let m = 1; m <= 11; m++) {
      const runId = `run-2026-${m}`;
      tables.payroll_runs.push({
        id: runId,
        company_id: COMPANY_ID,
        period_year: 2026,
        period_month: m,
        status: "paid",
      });
      tables.payroll_items.push(
        {
          payroll_run_id: runId,
          company_id: COMPANY_ID,
          employee_id: EMP_BUDI,
          gross_pay: 10_000_000,
          jht_employee: 200_000,
          jp_employee: 100_000,
          pph21: 75_000,
        },
        {
          payroll_run_id: runId,
          company_id: COMPANY_ID,
          employee_id: EMP_SITI,
          gross_pay: 5_000_000,
          jht_employee: 100_000,
          jp_employee: 50_000,
          // Simulate over-withholding earlier in the year (e.g. a mid-year bonus month)
          pph21: m === 6 ? 500_000 : 0,
        },
      );
    }

    const result = await executeTool(computePayrollRun, { year: 2026, month: 12 }, makeCtx(tables));
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;

    expect(result.data.runType).toBe("monthly");
    const budi = result.data.lines.find((l) => l.employeeId === EMP_BUDI)!;
    // Budi: annualGross 120M, biayaJabatan 6M, JHT+JP 3.6M -> annualNet 110.4M;
    // PTKP TK/0 54M -> PKP 56.4M -> annualTax 2,820,000; YTD withheld 825,000 -> Dec 1,995,000.
    expect(budi.reconciliation).toEqual({
      annualGross: 120_000_000,
      annualPensionJhtEmployee: 3_600_000,
      ytdPph21Withheld: 825_000,
      biayaJabatan: 6_000_000,
      annualNet: 110_400_000,
      pkp: 56_400_000,
      annualTax: 2_820_000,
      decemberWithholding: 1_995_000,
    });
    expect(budi.result.pph21).toBe(1_995_000);
    expect(budi.result.netPay).toBe(7_605_000);

    const siti = result.data.lines.find((l) => l.employeeId === EMP_SITI)!;
    // Siti: annualGross 60M, biayaJabatan 3M, JHT+JP 1.8M -> annualNet 55.2M;
    // PKP 1.2M -> annualTax 60,000; YTD withheld 500,000 -> raw -440,000 (refund), pph21 floored at 0.
    expect(siti.reconciliation).toEqual({
      annualGross: 60_000_000,
      annualPensionJhtEmployee: 1_800_000,
      ytdPph21Withheld: 500_000,
      biayaJabatan: 3_000_000,
      annualNet: 55_200_000,
      pkp: 1_200_000,
      annualTax: 60_000,
      decemberWithholding: -440_000,
    });
    expect(siti.result.pph21).toBe(0);
    expect(siti.result.netPay).toBe(4_800_000);
    expect(result.data.totals.pph21).toBe(1_995_000);
  });

  it("halts December reconciliation when an earlier Jan–Nov run is still unfinalized or annual tax config is missing", async () => {
    const tables = completedTables();
    tables.payroll_runs.push({
      id: "run-nov-draft",
      company_id: COMPANY_ID,
      period_year: 2026,
      period_month: 11,
      status: "draft",
    });
    const resUnfinalized = await executeTool(computePayrollRun, { year: 2026, month: 12 }, makeCtx(tables));
    expect(resUnfinalized.status).toBe("halt");
    if (resUnfinalized.status === "halt") {
      expect(resUnfinalized.reasons.map((r) => r.code)).toEqual(["unfinalized_ytd_runs"]);
    }

    const tablesNoConfig = completedTables();
    tablesNoConfig.tax_brackets = [];
    const resNoConfig = await executeTool(computePayrollRun, { year: 2026, month: 12 }, makeCtx(tablesNoConfig));
    expect(resNoConfig.status).toBe("halt");
    if (resNoConfig.status === "halt") {
      expect(resNoConfig.reasons.map((r) => r.code)).toEqual(["missing_annual_tax_config"]);
    }
  });

  it("computes THR (runType='thr') per PP 36/2021 tenure proration with 0 BPJS and 0 PPh 21", async () => {
    const tables = completedTables();
    const EMP_PRORATED = "20000000-0000-0000-0000-000000000008";
    tables.employees.push({
      id: EMP_PRORATED,
      company_id: COMPANY_ID,
      employee_no: "BW-008",
      full_name: "Dina Kartika",
      status: "active",
      join_date: "2026-10-01", // 6 months of service by 2027-03-31
    });
    tables.compensation.push({
      company_id: COMPANY_ID,
      employee_id: EMP_PRORATED,
      base_salary: 6_000_000,
      pay_frequency: "monthly",
      fixed_allowances: 0,
      bpjs_kes_enrolled: true,
      jht_enrolled: true,
      jp_enrolled: true,
      effective_from: "2026-10-01",
    });
    tables.tax_profile.push({
      company_id: COMPANY_ID,
      employee_id: EMP_PRORATED,
      ptkp_status: "TK/0",
      has_npwp: true,
    });

    const result = await executeTool(
      computePayrollRun,
      { year: 2027, month: 3, runType: "thr" },
      makeCtx(tables),
    );
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;

    expect(result.data.runType).toBe("thr");
    const budi = result.data.lines.find((l) => l.employeeId === EMP_BUDI)!;
    const dina = result.data.lines.find((l) => l.employeeId === EMP_PRORATED)!;
    const siti = result.data.lines.find((l) => l.employeeId === EMP_SITI)!;

    expect(budi.thr).toEqual({ monthsWorked: 37, thrAmount: 10_000_000 });
    expect(dina.thr).toEqual({ monthsWorked: 6, thrAmount: 3_000_000 });
    expect(siti.thr).toEqual({ monthsWorked: 27, thrAmount: 5_000_000 });
    expect(result.data.totals).toEqual({
      gross: 18_000_000,
      bpjsEmployee: 0,
      bpjsEmployer: 0,
      pph21: 0,
      net: 18_000_000,
      nonTaxableEarnings: 0,
    });
  });

  it("halts THR when any active employee has no join_date (never estimates tenure)", async () => {
    const tables = completedTables();
    (tables.employees[0] as Record<string, unknown>).join_date = null;
    const result = await executeTool(
      computePayrollRun,
      { year: 2027, month: 3, runType: "thr" },
      makeCtx(tables),
    );
    expect(result.status).toBe("halt");
    if (result.status !== "halt") return;
    expect(result.reasons.map((r) => r.code)).toEqual(["missing_join_date"]);
  });

  it("halts rather than miscomputing when foreign currency, claims, loans, or manual deductions exist", async () => {
    const tables = completedTables() as Record<string, Record<string, unknown>[]>;
    tables.compensation![0]!.currency = "USD";
    tables.reimbursement_claims = [
      { id: "c-1", company_id: COMPANY_ID, employee_id: EMP_SITI, status: "approved", payroll_run_id: null },
    ];
    tables.loan_installments = [
      { id: "l-1", company_id: COMPANY_ID, employee_id: EMP_SITI, status: "scheduled", due_year: 2026, due_month: 7 },
    ];
    tables.employee_manual_deduction = [
      { id: "d-1", company_id: COMPANY_ID, employee_id: EMP_BUDI, date: "2026-07-10", amount: 100_000 },
    ];

    const result = await executeTool(computePayrollRun, PERIOD, makeCtx(tables as ReturnType<typeof baseTables>));
    expect(result.status).toBe("halt");
    if (result.status !== "halt") return;
    const codes = result.reasons.map((r) => r.code);
    expect(codes).toContain("unsupported_currency");
    expect(codes).toContain("reimbursement_claims_not_supported");
    expect(codes).toContain("loan_installments_not_supported");
    expect(codes).toContain("manual_deductions_not_supported");
  });
});
