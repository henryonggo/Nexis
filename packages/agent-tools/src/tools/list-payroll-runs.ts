import { z } from "zod";
import type { Rupiah } from "@nexis/money";
import { defineTool } from "../tool";

/**
 * Read-only inspection of existing payroll_runs for the active company.
 * Needed by the stateless orchestrator on resume / follow-up cycles so it can
 * discover runId, period, and current lifecycle status (`draft`, `queued`,
 * `processing`, `completed`, `paid`, `failed`, `cancelled`) directly through
 * RLS without guessing UUIDs.
 */

export interface PayrollRunSummary {
  id: string;
  periodYear: number;
  periodMonth: number;
  status: string;
  totals: {
    gross: Rupiah;
    bpjsEmployee: Rupiah;
    bpjsEmployer: Rupiah;
    pph21: Rupiah;
    net: Rupiah;
  };
  createdAt: string;
  completedAt: string | null;
}

export interface ListPayrollRunsOutput {
  companyId: string;
  runs: PayrollRunSummary[];
}

const inputSchema = z.object({
  year: z.number().int().min(2020).max(2100).optional(),
  month: z.number().int().min(1).max(12).optional(),
  status: z
    .enum(["draft", "queued", "processing", "completed", "paid", "failed", "cancelled"])
    .optional(),
});

export const listPayrollRuns = defineTool<z.infer<typeof inputSchema>, ListPayrollRunsOutput>({
  name: "list_payroll_runs",
  description:
    "List payroll runs for the active company (optionally filtered by year, month, or status) to inspect runId, status, and totals. Read-only.",
  requiresApproval: false,
  input: inputSchema,
  async run(input, ctx) {
    let query = ctx.supabase
      .from("payroll_runs")
      .select(
        "id, period_year, period_month, status, total_gross, total_bpjs_employee, total_bpjs_employer, total_pph21, total_net, created_at, completed_at",
      )
      .eq("company_id", ctx.companyId);

    if (input.year !== undefined) query = query.eq("period_year", input.year);
    if (input.month !== undefined) query = query.eq("period_month", input.month);
    if (input.status !== undefined) query = query.eq("status", input.status);

    const { data, error } = await query.order("created_at", { ascending: false }).limit(24);
    if (error) throw new Error(`payroll_runs: ${error.message}`);

    const runs: PayrollRunSummary[] = (data ?? []).map((row) => ({
      id: row.id,
      periodYear: row.period_year,
      periodMonth: row.period_month,
      status: row.status,
      totals: {
        gross: Math.round(row.total_gross),
        bpjsEmployee: Math.round(row.total_bpjs_employee),
        bpjsEmployer: Math.round(row.total_bpjs_employer),
        pph21: Math.round(row.total_pph21),
        net: Math.round(row.total_net),
      },
      createdAt: row.created_at,
      completedAt: row.completed_at,
    }));

    return {
      data: {
        companyId: ctx.companyId,
        runs,
      },
    };
  },
});
