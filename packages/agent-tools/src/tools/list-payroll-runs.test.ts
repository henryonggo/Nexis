import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@nexis/types";
import { executeTool, type ToolContext } from "../tool";
import { listPayrollRuns } from "./list-payroll-runs";
import { fakeSupabase } from "../testing/fake-supabase";
import { COMPANY_ID } from "./fixtures";

function makeCtx(rows: Record<string, unknown>[]): ToolContext {
  return {
    supabase: fakeSupabase({ payroll_runs: rows, audit_logs: [] }) as unknown as SupabaseClient<Database>,
    companyId: COMPANY_ID,
    actorId: "user-1",
  };
}

describe("list_payroll_runs", () => {
  it("lists company runs and supports period/status filters", async () => {
    const rows = [
      {
        id: "30000000-0000-0000-0000-000000000001",
        company_id: COMPANY_ID,
        period_year: 2026,
        period_month: 6,
        status: "paid",
        total_gross: 15_000_000,
        total_bpjs_employee: 600_000,
        total_bpjs_employer: 1_581_000,
        total_pph21: 75_000,
        total_net: 14_325_000,
        created_at: "2026-06-25T10:00:00Z",
        completed_at: "2026-06-25T10:05:00Z",
      },
      {
        id: "30000000-0000-0000-0000-000000000002",
        company_id: COMPANY_ID,
        period_year: 2026,
        period_month: 7,
        status: "draft",
        total_gross: 17_391_304,
        total_bpjs_employee: 695_652,
        total_bpjs_employer: 1_833_139,
        total_pph21: 75_000,
        total_net: 16_620_652,
        created_at: "2026-07-25T10:00:00Z",
        completed_at: null,
      },
    ];

    const all = await executeTool(listPayrollRuns, {}, makeCtx(rows));
    expect(all.status).toBe("ok");
    if (all.status !== "ok") return;
    expect(all.data.runs).toHaveLength(2);
    expect(all.data.runs[0]!.id).toBe("30000000-0000-0000-0000-000000000002");

    const julyDraft = await executeTool(
      listPayrollRuns,
      { year: 2026, month: 7, status: "draft" },
      makeCtx(rows),
    );
    expect(julyDraft.status).toBe("ok");
    if (julyDraft.status !== "ok") return;
    expect(julyDraft.data.runs).toHaveLength(1);
    expect(julyDraft.data.runs[0]!.totals.net).toBe(16_620_652);
  });
});
