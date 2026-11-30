import {
  approvalPayloadHash,
  canonicalJson,
  createApprovalRequest,
  executeTool,
  findConsumableApprovalRequest,
  findPendingApprovalRequest,
  AGENT_TOOLS,
  type ToolContext,
} from "@nexis/agent-tools";
import type { HaltReason } from "@nexis/agent-tools";
import { toAnthropicTools } from "./tool-adapter";
import type { CycleResult, OrchestratorEvent } from "./events";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyTool = import("@nexis/agent-tools").ToolDefinition<any, any>;

/**
 * The payroll-cycle driver (ADR 0004): a manual Anthropic tool-use loop over
 * the AGENT_TOOLS registry. Manual — not the SDK tool runner — because the
 * approval gate must interrupt the loop: a denied requires_approval call
 * opens an approval_requests row and PAUSES the cycle for /approvals; a halt
 * ends the cycle with an owner task list. Stateless per invocation; durable
 * state lives in approval_requests + payroll_runs.
 */

// Minimal structural view of the Anthropic client — `new Anthropic()`
// satisfies it. Kept structural so tests inject a scripted fake and the
// package stays runnable against future SDK versions.
export interface ModelTextBlock {
  type: "text";
  text: string;
}
export interface ModelToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
}
export type ModelContentBlock =
  | ModelTextBlock
  | ModelToolUseBlock
  | { type: string; [key: string]: unknown };

export interface ModelResponse {
  stop_reason: string | null;
  content: ModelContentBlock[];
  stop_details?: { category?: string | null; explanation?: string | null } | null;
}

export interface ModelClient {
  beta: {
    messages: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      create(params: Record<string, any>): Promise<ModelResponse>;
    };
  };
}

export type CycleEffort = "low" | "medium" | "high" | "max";

const MONTH_NAMES_ID = [
  "Januari", "Februari", "Maret", "April", "Mei", "Juni",
  "Juli", "Agustus", "September", "Oktober", "November", "Desember",
] as const;

export function formatProposalSummary(toolName: string, payload: unknown): string {
  const p = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  if (
    toolName === "create_draft_payroll_run" &&
    p &&
    typeof p.year === "number" &&
    typeof p.month === "number" &&
    p.month >= 1 &&
    p.month <= 12
  ) {
    const period = `${MONTH_NAMES_ID[p.month - 1]} ${p.year}`;
    if (p.runType === "thr") {
      return `Buat draf THR periode ${period}`;
    }
    if (p.month === 12) {
      return `Buat draf payroll periode ${period} (Rekonsiliasi PPh 21 Tahunan)`;
    }
    return `Buat draf payroll periode ${period}`;
  }
  const shortRun =
    p && typeof p.runId === "string" && p.runId.length >= 8 ? p.runId.slice(0, 8) : null;
  if (toolName === "approve_payroll_run" && shortRun) {
    return `Setujui & proses run payroll (${shortRun}…)`;
  }
  if (toolName === "cancel_payroll_run" && shortRun) {
    return `Batalkan run payroll (${shortRun}…)`;
  }
  if (toolName === "mark_payroll_run_paid" && shortRun) {
    return `Tandai run payroll lunas (${shortRun}…)`;
  }
  return `Agen mengusulkan ${toolName}: ${canonicalJson(payload)}`;
}

/**
 * Stable system prompt (cacheable prefix — keep frozen; per-cycle context
 * goes in the user turn). Audited for Fable 5.1 (GUARDRAILS #6): concise,
 * constraint-driven, explicit about fresh cycles vs stateless resume.
 */
export const SYSTEM_PROMPT = `You are the Nexis payroll orchestrator for an Indonesian SME. You execute back-office payroll workflows through typed RLS-scoped tools; a human owner approves every mutation on the Persetujuan (/approvals) queue.

Ground rules (non-negotiable):
1. Payroll numbers are NEVER estimated. When a tool returns status "halt", do not guess defaults or retry with modified parameters — list every blocker clearly for the owner and end your turn.
2. All money is integer rupiah (format as Rp X.XXX.XXX). Report figures verbatim from tool outputs: include company totals (Bruto, BPJS Karyawan, BPJS Perusahaan, PPh 21, Neto), employee count, any mid-month hire proration (workedDays/totalDays), December Art. 17 reconciliation (annualTax, ytdPph21Withheld, and any negative over-withholding/lebih potong), or THR tenure (monthsWorked/12) so the owner has complete numbers on Persetujuan.
3. Lifecycle sequencing:
   - Starting a new period: call compute_payroll_run first (read before write; pass runType="thr" for THR runs), then call create_draft_payroll_run with the same parameters. If an active run might already exist, check list_payroll_runs.
   - Resuming an approved action: when the user turn names an approved tool and its parameters (or list_payroll_runs shows the target runId), call that approved tool directly with those exact parameters. Once create_draft_payroll_run succeeds and returns runId, propose approve_payroll_run({ runId }) next so the owner can approve processing.
4. When a mutating tool returns status "awaiting_approval", an approval request is open on /approvals. State what was proposed, include the key numbers if computed in this cycle, and end your turn immediately — never call the same mutating tool again in this cycle.
5. Never retry a tool call that returned is_error (such as a rejected/expired approval token or database error). Report the error plainly and end your turn.
6. Write all owner-facing output in natural Indonesian (id-ID): lead with the outcome, then key numbers or required owner actions.`;

export interface CycleOptions {
  client: ModelClient;
  /** RLS-scoped tool execution context (no approvalToken — see approvalTokens). */
  toolContext: Omit<ToolContext, "approvalToken">;
  /** The kickoff instruction, e.g. "Jalankan siklus payroll Juli 2026." */
  instruction: string;
  /**
   * @deprecated Hint only. Discovery by payload hash (`findConsumableApprovalRequest`,
   * NEXT-3) is authoritative and resolves same-named proposals correctly
   * regardless of call order; this Record<toolName, requestId> has only one
   * slot per tool name, so it cannot disambiguate two same-named proposals.
   * Kept as a fallback because apps/web still sends it.
   */
  approvalTokens?: Record<string, string>;
  tools?: readonly AnyTool[];
  model?: string;
  /** Explicit reasoning effort for Fable 5.1 (`output_config.effort`, GUARDRAILS #6). Default "medium". */
  effort?: CycleEffort;
  /**
   * Server-routed refusal fallback (ADR 0004). Fable 5.1 only permits pinned
   * opus-4-8 / opus-5 targets, so we send the scalar "default" and let the API
   * route. Default true; false sends neither `betas` nor `fallbacks`.
   */
  fallbacks?: boolean;
  maxTurns?: number;
  onEvent?: (event: OrchestratorEvent) => void;
}

export async function runPayrollCycle(options: CycleOptions): Promise<CycleResult> {
  const {
    client,
    toolContext,
    instruction,
    tools = AGENT_TOOLS,
    model = "claude-fable-5-1",
    effort = "medium",
    fallbacks = true,
    maxTurns = 12,
    onEvent,
  } = options;
  const approvalTokens = { ...(options.approvalTokens ?? {}) };
  const startedAt = new Date().toISOString();

  const events: OrchestratorEvent[] = [];
  const halts: HaltReason[] = [];
  const pendingApprovals: CycleResult["pendingApprovals"] = [];
  const auditGaps: CycleResult["auditGaps"] = [];
  const notificationGaps: CycleResult["notificationGaps"] = [];
  let finalText = "";
  // Set exactly once, on the single path that ends the cycle below; null
  // means "still running" so the post-loop fallback (maxTurns exhausted)
  // can tell it apart from an explicit "max_turns" outcome.
  let status: CycleResult["status"] | null = null;
  const emit = (event: OrchestratorEvent) => {
    events.push(event);
    onEvent?.(event);
  };
  const toolByName = new Map(tools.map((t) => [t.name, t] as const));
  const anthropicTools = toAnthropicTools(tools);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const messages: Record<string, any>[] = [{ role: "user", content: instruction }];

  for (let turn = 0; turn < maxTurns; turn++) {
    let response: ModelResponse;
    try {
      response = await client.beta.messages.create({
        model,
        max_tokens: 16_000,
        // Fable 5.1: thinking is always on (`thinking` param must be omitted);
        // effort is pinned explicitly via output_config (GUARDRAILS #6).
        output_config: { effort },
        system: [
          { type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
        ],
        tools: anthropicTools,
        messages,
        // The 07-01 header pairs ONLY with the scalar form (mixing is a 400).
        // No tool_choice any/tool either: Fable 5.1 rejects forced choice.
        ...(fallbacks
          ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" }
          : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "model request failed";
      emit({ type: "error", message });
      status = "error";
      break;
    }

    for (const block of response.content) {
      if (block.type === "text") {
        const text = (block as ModelTextBlock).text;
        if (text) {
          finalText = text;
          emit({ type: "model_text", text });
        }
      }
    }

    // A refusal (with the whole fallback chain declined) surfaces to the
    // owner; content may be empty or partial — discard partials.
    if (response.stop_reason === "refusal") {
      emit({ type: "refusal", detail: response.stop_details?.explanation ?? null });
      status = "refusal";
      break;
    }

    // Echo the full assistant content back (thinking blocks included, per
    // Fable 5.1 replay rules). History is append-only: never edit earlier turns.
    messages.push({ role: "assistant", content: response.content });

    if (response.stop_reason === "pause_turn") continue;

    const toolUses = response.content.filter(
      (b): b is ModelToolUseBlock => b.type === "tool_use",
    );

    if (toolUses.length === 0) {
      if (response.stop_reason === "max_tokens") {
        emit({ type: "error", message: "Model output truncated (max_tokens)." });
        status = "error";
        break;
      }
      status = halts.length > 0
        ? "halted"
        : pendingApprovals.length > 0
          ? "awaiting_approval"
          : "completed";
      break;
    }

    // Execute every tool call in the batch; ALL results go back in ONE user
    // message (parallel tool-use contract).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const toolResults: Record<string, any>[] = [];
    for (const call of toolUses) {
      emit({ type: "tool_call", tool: call.name, input: call.input });
      const tool = toolByName.get(call.name);
      if (!tool) {
        emit({ type: "tool_result", tool: call.name, status: "error", detail: "unknown tool" });
        toolResults.push({
          type: "tool_result",
          tool_use_id: call.id,
          content: `Unknown tool "${call.name}".`,
          is_error: true,
        });
        continue;
      }

      // Approval-gated tools: parse once — the same payload feeds the hash
      // lookup below, a freshly opened approval_requests row (denied path),
      // and (via executeTool, which re-parses call.input itself) the run.
      let approvalToken: string | undefined;
      let payload: unknown = call.input;
      let payloadHash: string | undefined;
      if (tool.requiresApproval) {
        const parsed = tool.input.safeParse(call.input);
        payload = parsed.success ? parsed.data : call.input;
        payloadHash = await approvalPayloadHash(call.name, payload);

        // Resolve by payload hash first (NEXT-3): the oldest APPROVED
        // request that authorizes this exact call, regardless of call order
        // or how many same-named proposals are in flight. Falls back to the
        // legacy tool-name slot only if no hash match is found.
        const consumable = await findConsumableApprovalRequest({
          supabase: toolContext.supabase,
          companyId: toolContext.companyId,
          toolName: call.name,
          payloadHash,
        });
        approvalToken = consumable?.requestId;
        if (!approvalToken) {
          approvalToken = approvalTokens[call.name];
          if (approvalToken) delete approvalTokens[call.name];
        }
      }

      const result = await executeTool(tool, call.input, { ...toolContext, approvalToken });
      if (result.audit.recorded === false) {
        auditGaps.push({ tool: call.name, error: result.audit.recordError ?? "unknown" });
      }

      switch (result.status) {
        case "ok": {
          emit({
            type: "tool_result",
            tool: call.name,
            status: "ok",
            detail: null,
            auditRecorded: result.audit.recorded,
          });
          toolResults.push({
            type: "tool_result",
            tool_use_id: call.id,
            content: JSON.stringify({ status: "ok", data: result.data }),
          });
          break;
        }
        case "halt": {
          halts.push(...result.reasons);
          const codes = result.reasons.map((r) => r.code).join(",");
          emit({
            type: "tool_result",
            tool: call.name,
            status: "halt",
            detail: codes,
            auditRecorded: result.audit.recorded,
          });
          toolResults.push({
            type: "tool_result",
            tool_use_id: call.id,
            content: JSON.stringify({ status: "halt", reasons: result.reasons }),
          });
          break;
        }
        case "denied": {
          emit({
            type: "tool_result",
            tool: call.name,
            status: "denied",
            detail: result.reason,
            auditRecorded: result.audit.recorded,
          });
          if (tool.requiresApproval && !approvalToken) {
            const summary = formatProposalSummary(call.name, payload);
            // A same-named, same-payload request may already be pending
            // (e.g. this call was proposed earlier and the owner hasn't
            // decided yet) — reuse it instead of opening a duplicate row.
            const pending = await findPendingApprovalRequest({
              supabase: toolContext.supabase,
              companyId: toolContext.companyId,
              toolName: call.name,
              payloadHash: payloadHash!,
            });
            const request = pending
              ? { ok: true as const, requestId: pending.requestId }
              : await createApprovalRequest({
                  supabase: toolContext.supabase,
                  companyId: toolContext.companyId,
                  toolName: call.name,
                  payload,
                  summary,
                });
            if (request.ok) {
              pendingApprovals.push({ requestId: request.requestId, tool: call.name, summary });
              emit({
                type: "approval_requested",
                tool: call.name,
                requestId: request.requestId,
                summary,
              });
              // Best-effort off-web digest (ADR 0005): notify only when a NEW
              // pending request is opened (never double-notify reused rows) and
              // never gate or fail the cycle on notification errors.
              if (!pending && toolContext.effects?.notifyApprovalRequested) {
                try {
                  const notifyRes = await toolContext.effects.notifyApprovalRequested({
                    requestId: request.requestId,
                    toolName: call.name,
                    summary,
                  });
                  if (!notifyRes.ok) {
                    notificationGaps.push({ requestId: request.requestId, error: notifyRes.error });
                    emit({
                      type: "notification_failed",
                      requestId: request.requestId,
                      error: notifyRes.error,
                    });
                  }
                } catch (err) {
                  const message = err instanceof Error ? err.message : "unknown notification error";
                  notificationGaps.push({ requestId: request.requestId, error: message });
                  emit({
                    type: "notification_failed",
                    requestId: request.requestId,
                    error: message,
                  });
                }
              }
              toolResults.push({
                type: "tool_result",
                tool_use_id: call.id,
                content: JSON.stringify({
                  status: "awaiting_approval",
                  requestId: request.requestId,
                  note: "Approval request opened for the owner on /approvals. Stop and report.",
                }),
              });
            } else {
              emit({ type: "approval_request_failed", tool: call.name, error: request.error });
              toolResults.push({
                type: "tool_result",
                tool_use_id: call.id,
                content: `Could not open an approval request: ${request.error}`,
                is_error: true,
              });
            }
          } else {
            // Token was present but rejected (expired/consumed/hash mismatch).
            toolResults.push({
              type: "tool_result",
              tool_use_id: call.id,
              content: `Approval rejected: ${result.reason}`,
              is_error: true,
            });
          }
          break;
        }
        case "error": {
          emit({
            type: "tool_result",
            tool: call.name,
            status: "error",
            detail: result.message,
            auditRecorded: result.audit.recorded,
          });
          toolResults.push({
            type: "tool_result",
            tool_use_id: call.id,
            content: result.message,
            is_error: true,
          });
          break;
        }
      }
    }

    messages.push({ role: "user", content: toolResults });
  }

  if (status === null) {
    emit({ type: "error", message: `Cycle exceeded ${maxTurns} turns.` });
    status = "max_turns";
  }

  // Single exit point: record one agent_cycles row per cycle, best-effort —
  // mirrors the tool executor's audit insert (packages/agent-tools/src/tool.ts,
  // recordAudit). A failed insert never changes the cycle outcome; it only
  // flips `recorded` to false and emits an "error" event so it's visible to
  // the caller/failure log.
  let recorded = false;
  try {
    const { error } = await toolContext.supabase.from("agent_cycles").insert({
      company_id: toolContext.companyId,
      instruction,
      status,
      final_text: finalText || null,
      halts: halts as never,
      pending_request_ids: pendingApprovals.map((p) => p.requestId),
      started_at: startedAt,
    });
    if (error) {
      emit({ type: "error", message: `agent_cycles insert failed: ${error.message}` });
    } else {
      recorded = true;
    }
  } catch (err) {
    emit({
      type: "error",
      message: `agent_cycles insert failed: ${err instanceof Error ? err.message : "unknown error"}`,
    });
  }

  return { status, finalText, events, halts, pendingApprovals, recorded, auditGaps, notificationGaps };
}
