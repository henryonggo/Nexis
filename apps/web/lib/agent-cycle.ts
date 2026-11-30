import "server-only";

import Anthropic from "@anthropic-ai/sdk";
import {
  runPayrollCycle,
  type CycleEffort,
  type CycleResult,
  type ModelClient,
} from "@nexis/orchestrator";
import { createClient } from "@/lib/supabase/server";
import { getActiveCompany } from "@/lib/company";
import { enqueuePayrollRun } from "@/lib/payroll-worker";
import { isAdminRole } from "@/lib/roles";

async function dispatchApprovalDigest(args: {
  requestId: string;
  accessToken: string | null;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!supabaseUrl) return { ok: false, error: "NEXT_PUBLIC_SUPABASE_URL not configured" };
  const bearer = process.env.NOTIFICATION_SECRET || args.accessToken;
  if (!bearer) return { ok: false, error: "No auth token available for notification dispatch" };

  try {
    const res = await fetch(`${supabaseUrl.replace(/\/+$/, "")}/functions/v1/send-notification`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        event: "approval_requested",
        approvalRequestId: args.requestId,
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { ok: false, error: `HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ""}` };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "unknown notification dispatch error",
    };
  }
}

/**
 * The apps/web half of ADR 0004: construct the environment the orchestrator
 * runs in — the operator's RLS-scoped Supabase client (agents get no bypass),
 * the Cloud Tasks enqueue effect (ADR 0003), optional off-web approval digest
 * (ADR 0005), and the Anthropic client — and run one stateless cycle.
 */
export async function runAgentCycleForActiveCompany(args: {
  instruction: string;
  approvalTokens?: Record<string, string>;
  effort?: CycleEffort;
  /** Whether to send email/WhatsApp approval digests (ADR 0005). Default true. */
  notifyApprovers?: boolean;
}): Promise<{ error: string } | { result: CycleResult }> {
  const active = await getActiveCompany();
  if (!active) return { error: "Tidak ada perusahaan aktif." };
  if (!isAdminRole(active.role)) {
    return { error: "Hanya pemilik/admin yang dapat menjalankan agen payroll." };
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    return {
      error:
        "ANTHROPIC_API_KEY belum dikonfigurasi di lingkungan server. Tambahkan di pengaturan environment (Vercel) lalu coba lagi.",
    };
  }

  const supabase = createClient();
  const [
    {
      data: { user },
    },
    {
      data: { session },
    },
  ] = await Promise.all([supabase.auth.getUser(), supabase.auth.getSession()]);
  if (!user) return { error: "Sesi berakhir. Masuk kembali." };

  const shouldNotify = args.notifyApprovers !== false;
  const accessToken = session?.access_token ?? null;

  // The SDK client satisfies ModelClient structurally; the cast shields us
  // from unrelated overloads on future SDK versions.
  const anthropic = new Anthropic() as unknown as ModelClient;

  const result = await runPayrollCycle({
    client: anthropic,
    toolContext: {
      supabase,
      companyId: active.id,
      actorId: user.id,
      effects: {
        enqueuePayrollRun,
        ...(shouldNotify
          ? {
              notifyApprovalRequested: ({ requestId }) =>
                dispatchApprovalDigest({ requestId, accessToken }),
            }
          : {}),
      },
    },
    instruction: args.instruction,
    approvalTokens: args.approvalTokens,
    effort: args.effort,
  });

  return { result };
}
