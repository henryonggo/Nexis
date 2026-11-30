import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@nexis/types";
import { executeTool, type ToolContext } from "../tool";
import { computePph21ForEmployee } from "./compute-pph21";
import { fakeSupabase } from "../testing/fake-supabase";
import { baseTables, COMPANY_ID, EMP_BUDI } from "./fixtures";

function makeCtx(tables = baseTables()): ToolContext {
  return {
    supabase: fakeSupabase(tables) as unknown as SupabaseClient<Database>,
    companyId: COMPANY_ID,
    actorId: "user-1",
  };
}

const PERIOD = { employeeId: EMP_BUDI, year: 2026, month: 7 };

function haltCodes(result: Awaited<ReturnType<typeof executeTool>>): string[] {
  return result.status === "halt" ? result.reasons.map((r) => r.code) : [];
}

describe("compute_pph21_for_employee", () => {
  it("computes the statutory breakdown for a monthly-paid employee", async () => {
    const result = await executeTool(computePph21ForEmployee, PERIOD, makeCtx());
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;

    // Base 10,000,000, TK/0 → TER category A, top band 75 bps → 75,000.
    // BPJS employee side: kes 1% (100,000) + jht 2% (200,000) + jp 1% of the
    // capped 10,000,000 (100,000). Net = 10,000,000 − 475,000.
    expect(result.data.inputs).toMatchObject({
      baseSalary: 10_000_000,
      fixedAllowances: 0,
      gross: 10_000_000,
      ptkpStatus: "TK/0",
      terCategory: "A",
      hasNpwp: true,
      jkkRiskClass: "low",
    });
    expect(result.data.result.terRateBps).toBe(75);
    expect(result.data.result.pph21).toBe(75_000);
    expect(result.data.result.bpjsKesEmployee).toBe(100_000);
    expect(result.data.result.jhtEmployee).toBe(200_000);
    expect(result.data.result.jpEmployee).toBe(100_000);
    expect(result.data.result.netPay).toBe(9_525_000);
    // Integer rupiah, all the way through.
    for (const value of Object.values(result.data.result)) {
      expect(Number.isInteger(value)).toBe(true);
    }
  });

  it("applies the 120% no-NPWP surcharge", async () => {
    const tables = baseTables();
    tables.tax_profile[0]!.has_npwp = false;
    const result = await executeTool(computePph21ForEmployee, PERIOD, makeCtx(tables));
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.data.result.pph21).toBe(90_000);
  });

  it("halts when the employee has no tax profile — never defaults to TK/0", async () => {
    const tables = baseTables();
    tables.tax_profile = [];
    const result = await executeTool(computePph21ForEmployee, PERIOD, makeCtx(tables));
    expect(result.status).toBe("halt");
    expect(haltCodes(result)).toContain("missing_tax_profile");
  });

  it("halts when no compensation row is in force on the period end", async () => {
    const tables = baseTables();
    tables.compensation[0]!.effective_from = "2026-08-01"; // future contract
    const result = await executeTool(computePph21ForEmployee, PERIOD, makeCtx(tables));
    expect(result.status).toBe("halt");
    expect(haltCodes(result)).toContain("missing_compensation");
  });

  // ADR 0006: a compensation row effective mid-period is EITHER a genuine new
  // hire (prorate — deterministic, not an estimate) or a mid-month
  // compensation CHANGE / raise for an existing employee (a split-rate month
  // — still an unmade decision, still halts). Budi's fixture join_date
  // (2024-03-01) predates the period, so mutating only `effective_from` to
  // mid-period represents a backdated/changed comp row for an EXISTING
  // employee, not a new hire — join_date must still block proration.
  it("halts when compensation starts mid-period but join_date doesn't confirm a new hire", async () => {
    const tables = baseTables();
    tables.compensation[0]!.effective_from = "2026-07-17"; // mid-month, but Budi joined 2024-03-01
    const result = await executeTool(computePph21ForEmployee, PERIOD, makeCtx(tables));
    expect(result.status).toBe("halt");
    expect(haltCodes(result)).toEqual(["mid_period_compensation"]);
    if (result.status !== "halt") return;
    expect(result.reasons[0]!.message).toContain("Budi Santoso");
    expect(result.reasons[0]!.message).toContain("2026-07-17");
    expect(result.reasons[0]!.message).toContain("2024-03-01");
    expect(result.reasons[0]!.needs).toBe(
      "a join_date after the period start and on/before the compensation's effective_from, confirming a genuine new hire",
    );
  });

  it("halts on a genuine mid-month compensation CHANGE (an earlier comp row exists) — no proration, split-rate month unsupported", async () => {
    const tables = baseTables();
    // Budi's original row (effective 2025-01-01) stays in force at the period
    // start; a second row models a raise effective mid-period. Two comp rows
    // for the same employee means the strict new-hire trigger's "no earlier
    // comp row" condition fails — this must halt, never prorate.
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
    const result = await executeTool(computePph21ForEmployee, PERIOD, makeCtx(tables));
    expect(result.status).toBe("halt");
    expect(haltCodes(result)).toEqual(["mid_period_compensation"]);
    if (result.status !== "halt") return;
    expect(result.reasons[0]!.message).toContain("Budi Santoso");
    expect(result.reasons[0]!.message).toContain("2026-07-17");
    expect(result.reasons[0]!.message).toContain("split-rate month");
    expect(result.reasons[0]!.needs).toBe(
      "compensation effective on/before the period start, or split-rate-month support (not built)",
    );
  });

  // The frozen method (ADR 0006, docs/pivot/ROADMAP.md NEXT-5): proration
  // factor = expected working days from the hire date through the period end
  // ÷ expected working days in the whole month, on the employee's Mon–Fri
  // schedule (company default here — no work_days override). Numbers below
  // are hand-computed, not asserted against the implementation.
  //   July 2026 has 23 Mon–Fri working days; 2026-07-17 (Fri) through
  //   2026-07-31 is 11 of them → factor 11/23.
  //   baseSalary  10,000,000 * 11/23 = 4,782,608.69… -> 4,782,609
  //   allowances     300,000 * 11/23 =   143,478.26… ->   143,478
  //   gross = 4,782,609 + 143,478 = 4,926,087 (< 5,400,001 -> TER A 0 bps)
  //   kes 1% = 47,826 (round(47,826.09)); jht 2% = 95,652; jp 1% = 47,826
  //   net = 4,926,087 − (47,826+95,652+47,826) = 4,734,783
  it("prorates base salary + fixed allowances for a genuine new hire (staging E-7 shape, hand-computed)", async () => {
    const tables = baseTables();
    tables.employees[0]!.join_date = "2026-07-17";
    tables.compensation[0]!.effective_from = "2026-07-17";
    tables.compensation[0]!.fixed_allowances = 300_000;
    const result = await executeTool(computePph21ForEmployee, PERIOD, makeCtx(tables));
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.data.inputs.baseSalary).toBe(4_782_609);
    expect(result.data.inputs.fixedAllowances).toBe(143_478);
    expect(result.data.inputs.gross).toBe(4_926_087);
    expect(result.data.result.terRateBps).toBe(0);
    expect(result.data.result.pph21).toBe(0);
    expect(result.data.result.bpjsKesEmployee).toBe(47_826);
    expect(result.data.result.jhtEmployee).toBe(95_652);
    expect(result.data.result.jpEmployee).toBe(47_826);
    expect(result.data.result.netPay).toBe(4_734_783);
  });

  it("halts for non-monthly pay frequencies in v0", async () => {
    const tables = baseTables();
    tables.compensation[0]!.pay_frequency = "daily";
    const result = await executeTool(computePph21ForEmployee, PERIOD, makeCtx(tables));
    expect(result.status).toBe("halt");
    expect(haltCodes(result)).toContain("unsupported_pay_frequency");
  });

  it("halts when approved overtime exists in the period (v0 would understate gross)", async () => {
    const tables = baseTables();
    tables.overtime_entries.push({
      id: "ot-1",
      company_id: COMPANY_ID,
      employee_id: EMP_BUDI,
      is_approved: true,
      date: "2026-07-10",
    });
    const result = await executeTool(computePph21ForEmployee, PERIOD, makeCtx(tables));
    expect(result.status).toBe("halt");
    expect(haltCodes(result)).toContain("overtime_not_supported");
  });

  it("adds taxable fixed earnings (with override) to gross — staging case E-4", async () => {
    const tables = baseTables();
    tables.custom_earning_types.push(
      {
        id: "type-lunch",
        company_id: COMPANY_ID,
        name: "Lunch Accomodation",
        calc: "fixed",
        amount: 500_000,
        rate_bps: null,
        base: null,
        taxable: true,
        active: true,
      },
      {
        id: "type-transport",
        company_id: COMPANY_ID,
        name: "Transport Allowance",
        calc: "fixed",
        amount: 500_000,
        rate_bps: null,
        base: null,
        taxable: true,
        active: true,
      },
    );
    tables.employee_earning.push(
      {
        company_id: COMPANY_ID,
        employee_id: EMP_BUDI,
        custom_type_id: "type-lunch",
        amount_override: null,
        enabled: true,
      },
      {
        company_id: COMPANY_ID,
        employee_id: EMP_BUDI,
        custom_type_id: "type-transport",
        amount_override: 100_000,
        enabled: true,
      },
    );
    const result = await executeTool(computePph21ForEmployee, PERIOD, makeCtx(tables));
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    // Gross 10,000,000 + 500,000 + 100,000 = 10,600,000, still in the 75 bps
    // TER band → PPh 21 = 79,500. BPJS bases stay on base salary.
    expect(result.data.inputs.gross).toBe(10_600_000);
    expect(result.data.result.pph21).toBe(79_500);
    expect(result.data.result.netPay).toBe(10_120_500);
    expect(result.data.earnings).toEqual([
      { label: "Lunch Accomodation", amount: 500_000, taxable: true },
      { label: "Transport Allowance", amount: 100_000, taxable: true },
    ]);
    expect(result.data.nonTaxableEarnings).toBe(0);
  });

  it("keeps non-taxable earnings out of gross but reports them", async () => {
    const tables = baseTables();
    tables.custom_earning_types.push({
      id: "type-reimb",
      company_id: COMPANY_ID,
      name: "Pulsa Reimbursement",
      calc: "fixed",
      amount: 200_000,
      rate_bps: null,
      base: null,
      taxable: false,
      active: true,
    });
    tables.employee_earning.push({
      company_id: COMPANY_ID,
      employee_id: EMP_BUDI,
      custom_type_id: "type-reimb",
      amount_override: null,
      enabled: true,
    });
    const result = await executeTool(computePph21ForEmployee, PERIOD, makeCtx(tables));
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.data.inputs.gross).toBe(10_000_000);
    expect(result.data.result.pph21).toBe(75_000);
    expect(result.data.nonTaxableEarnings).toBe(200_000);
  });

  it("ignores disabled rows and inactive earning types", async () => {
    const tables = baseTables();
    tables.custom_earning_types.push(
      {
        id: "type-old",
        company_id: COMPANY_ID,
        name: "Old Allowance",
        calc: "fixed",
        amount: 1_000_000,
        rate_bps: null,
        base: null,
        taxable: true,
        active: false, // inactive type
      },
      {
        id: "type-off",
        company_id: COMPANY_ID,
        name: "Disabled Allowance",
        calc: "fixed",
        amount: 1_000_000,
        rate_bps: null,
        base: null,
        taxable: true,
        active: true,
      },
    );
    tables.employee_earning.push(
      {
        company_id: COMPANY_ID,
        employee_id: EMP_BUDI,
        custom_type_id: "type-old",
        amount_override: null,
        enabled: true,
      },
      {
        company_id: COMPANY_ID,
        employee_id: EMP_BUDI,
        custom_type_id: "type-off",
        amount_override: null,
        enabled: false, // disabled row
      },
    );
    const result = await executeTool(computePph21ForEmployee, PERIOD, makeCtx(tables));
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.data.inputs.gross).toBe(10_000_000);
    expect(result.data.earnings).toEqual([]);
  });

  it("halts on percentage-based earnings in v0", async () => {
    const tables = baseTables();
    tables.custom_earning_types.push({
      id: "type-pct",
      company_id: COMPANY_ID,
      name: "Bonus Persen",
      calc: "percent",
      amount: null,
      rate_bps: 1_000,
      base: "base_salary",
      taxable: true,
      active: true,
    });
    tables.employee_earning.push({
      company_id: COMPANY_ID,
      employee_id: EMP_BUDI,
      custom_type_id: "type-pct",
      amount_override: null,
      enabled: true,
    });
    const result = await executeTool(computePph21ForEmployee, PERIOD, makeCtx(tables));
    expect(result.status).toBe("halt");
    expect(haltCodes(result)).toContain("percent_earnings_not_supported");
  });

  it("halts on an earning-group assignment in v0", async () => {
    const tables = baseTables();
    tables.employee_earning_group.push({
      company_id: COMPANY_ID,
      employee_id: EMP_BUDI,
      group_id: "group-1",
    });
    const result = await executeTool(computePph21ForEmployee, PERIOD, makeCtx(tables));
    expect(result.status).toBe("halt");
    expect(haltCodes(result)).toContain("earning_groups_not_supported");
  });

  it("halts when rate reference tables have no rows in force", async () => {
    const tables = baseTables();
    tables.ter_rates = [];
    const result = await executeTool(computePph21ForEmployee, PERIOD, makeCtx(tables));
    expect(result.status).toBe("halt");
    expect(haltCodes(result)).toContain("missing_rate_config");
  });

  it("halts on an unknown employee id", async () => {
    const result = await executeTool(
      computePph21ForEmployee,
      { ...PERIOD, employeeId: "99999999-0000-0000-0000-000000000009" },
      makeCtx(),
    );
    expect(result.status).toBe("halt");
    expect(haltCodes(result)).toContain("employee_not_found");
  });

  it("collects multiple halt reasons in one pass", async () => {
    const tables = baseTables();
    tables.tax_profile = [];
    tables.company_settings = [];
    const result = await executeTool(computePph21ForEmployee, PERIOD, makeCtx(tables));
    expect(result.status).toBe("halt");
    const codes = haltCodes(result);
    expect(codes).toContain("missing_tax_profile");
    expect(codes).toContain("missing_jkk_risk_class");
  });

  // NEXT-2 (docs/pivot/ROADMAP.md): fixtures previously only exercised TER
  // B/C in the 0% band. Bands below mirror the first nonzero rows of the
  // real ter_rates seed (supabase/seed.sql) — numbers are derived from the
  // fixture bands, never invented.
  const EMP_CITRA = "20000000-0000-0000-0000-000000000004";
  const EMP_DEWI = "20000000-0000-0000-0000-000000000005";

  it("computes a TER category B employee in a nonzero band (TK/2)", async () => {
    const tables = baseTables();
    tables.employees.push({
      id: EMP_CITRA,
      company_id: COMPANY_ID,
      employee_no: "BW-004",
      full_name: "Citra Lestari",
      status: "active",
      join_date: "2025-03-01",
    });
    tables.compensation.push({
      company_id: COMPANY_ID,
      employee_id: EMP_CITRA,
      base_salary: 6_300_000,
      pay_frequency: "monthly",
      fixed_allowances: 0,
      bpjs_kes_enrolled: true,
      jht_enrolled: true,
      jp_enrolled: true,
      effective_from: "2025-03-01",
    });
    tables.tax_profile.push({
      company_id: COMPANY_ID,
      employee_id: EMP_CITRA,
      ptkp_status: "TK/2",
      has_npwp: true,
    });
    const result = await executeTool(
      computePph21ForEmployee,
      { employeeId: EMP_CITRA, year: 2026, month: 7 },
      makeCtx(tables),
    );
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    // TER category B, band 6,200,001–6,500,000 -> 25 bps (supabase/seed.sql).
    expect(result.data.inputs.terCategory).toBe("B");
    expect(result.data.result.terRateBps).toBe(25);
    expect(result.data.result.pph21).toBe(15_750); // 6,300,000 * 25 bps
    expect(result.data.result.bpjsKesEmployee).toBe(63_000);
    expect(result.data.result.jhtEmployee).toBe(126_000);
    expect(result.data.result.jpEmployee).toBe(63_000);
    expect(result.data.result.netPay).toBe(6_032_250);
  });

  it("computes a TER category C employee in a nonzero band (K/3)", async () => {
    const tables = baseTables();
    tables.employees.push({
      id: EMP_DEWI,
      company_id: COMPANY_ID,
      employee_no: "BW-005",
      full_name: "Dewi Anggraini",
      status: "active",
      join_date: "2024-11-01",
    });
    tables.compensation.push({
      company_id: COMPANY_ID,
      employee_id: EMP_DEWI,
      base_salary: 6_700_000,
      pay_frequency: "monthly",
      fixed_allowances: 0,
      bpjs_kes_enrolled: true,
      jht_enrolled: true,
      jp_enrolled: true,
      effective_from: "2024-11-01",
    });
    tables.tax_profile.push({
      company_id: COMPANY_ID,
      employee_id: EMP_DEWI,
      ptkp_status: "K/3",
      has_npwp: true,
    });
    const result = await executeTool(
      computePph21ForEmployee,
      { employeeId: EMP_DEWI, year: 2026, month: 7 },
      makeCtx(tables),
    );
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    // TER category C, band 6,600,001–6,950,000 -> 25 bps (supabase/seed.sql).
    expect(result.data.inputs.terCategory).toBe("C");
    expect(result.data.result.terRateBps).toBe(25);
    expect(result.data.result.pph21).toBe(16_750); // 6,700,000 * 25 bps
    expect(result.data.result.bpjsKesEmployee).toBe(67_000);
    expect(result.data.result.jhtEmployee).toBe(134_000);
    expect(result.data.result.jpEmployee).toBe(67_000);
    expect(result.data.result.netPay).toBe(6_415_250);
  });

  it("computes December Art. 17 annual reconciliation for a single employee with finalized YTD history", async () => {
    const tables = baseTables();
    for (let m = 1; m <= 11; m++) {
      const runId = `run-2026-${m}`;
      tables.payroll_runs.push({
        id: runId,
        company_id: COMPANY_ID,
        period_year: 2026,
        period_month: m,
        status: "completed",
      });
      tables.payroll_items.push({
        payroll_run_id: runId,
        company_id: COMPANY_ID,
        employee_id: EMP_BUDI,
        gross_pay: 10_000_000,
        jht_employee: 200_000,
        jp_employee: 100_000,
        pph21: 75_000,
      });
    }

    const result = await executeTool(
      computePph21ForEmployee,
      { employeeId: EMP_BUDI, year: 2026, month: 12 },
      makeCtx(tables),
    );
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;

    expect(result.data.reconciliation).toMatchObject({
      annualGross: 120_000_000,
      annualPensionJhtEmployee: 3_600_000,
      ytdPph21Withheld: 825_000,
      annualTax: 2_820_000,
      decemberWithholding: 1_995_000,
    });
    expect(result.data.result.pph21).toBe(1_995_000);
    expect(result.data.result.netPay).toBe(7_605_000);
  });
});
