import { getTranslations } from "next-intl/server";
import { createClient } from "@/lib/supabase/server";
import { getActiveCompany } from "@/lib/company";
import { isAdminRole } from "@/lib/roles";
import { ICONS } from "@/lib/nav";
import { PageHeader } from "@/components/page-header";
import { Card } from "@/components/ui/card";
import { Alert } from "@/components/ui/alert";
import { SubmitButton } from "@/components/submit-button";
import { EmptyState } from "@/components/empty-state";
import { ClipboardCheck, Bot } from "lucide-react";
import { decideApprovalRequest } from "./actions";
import { AgentPanel } from "./agent-panel";
import { ApprovalStatusBadge } from "./status-badge";
import { AgentCycleStatusBadge } from "./cycle-status-badge";
import { describePayload, isRunIdPayload } from "./describe-payload";

// Orchestrator cycles make several model calls; give the server action room
// beyond the default serverless duration (Vercel caps by plan).
export const maxDuration = 300;

interface HaltItem {
  code?: string;
  message?: string;
  needs?: string;
}

/**
 * The approval gate (PIVOT-PHASE-1: "agent proposes → owner confirms →
 * system executes") — Phase 1's only new UI surface. Lists agent-proposed
 * mutations from `approval_requests`; owner/admin approves or rejects. The
 * agent runtime consumes an approved request (single-use, payload-hash
 * bound) via packages/agent-tools when it re-runs the tool.
 */

export default async function ApprovalsPage({
  searchParams,
}: {
  searchParams?: { request?: string };
}) {
  const active = await getActiveCompany();
  if (!active) return null;
  const [t, tPayroll] = await Promise.all([
    getTranslations("approvals"),
    getTranslations("payroll.newRun"),
  ]);
  const isAdmin = isAdminRole(active.role);

  const supabase = createClient();
  const [{ data }, { data: cycleData }] = await Promise.all([
    supabase
      .from("approval_requests")
      .select("id, tool_name, summary, payload, status, created_at, expires_at, decided_at")
      .eq("company_id", active.id)
      .order("created_at", { ascending: false })
      .limit(50),
    supabase
      .from("agent_cycles")
      .select("id, instruction, status, finished_at, halts, pending_request_ids, final_text")
      .eq("company_id", active.id)
      .order("finished_at", { ascending: false })
      .limit(20),
  ]);

  const now = new Date();
  const requests = data ?? [];
  const cycles = cycleData ?? [];

  const pending = requests.filter((r) => r.status === "pending" && new Date(r.expires_at) > now);
  const approvedUnconsumed = requests.filter(
    (r) => r.status === "approved" && new Date(r.expires_at) > now,
  );
  const expiredPending = requests
    .filter((r) => r.status === "pending" && new Date(r.expires_at) <= now)
    .map((r) => ({ ...r, status: "expired" as const }));
  const decided = [...expiredPending, ...requests.filter((r) => r.status !== "pending")];

  const focusedId = searchParams?.request?.trim() || null;
  const focusedPending = focusedId ? pending.find((r) => r.id === focusedId) : undefined;
  const focusedOther =
    focusedId && !focusedPending ? decided.find((r) => r.id === focusedId) : undefined;

  const pendingIds = new Set(pending.map((r) => r.id));
  const latestPendingCycle =
    pending.length > 0
      ? cycles.find(
          (c) =>
            Boolean(c.final_text) &&
            (c.pending_request_ids?.some((id) => pendingIds.has(id)) ||
              c.status === "awaiting_approval"),
        )
      : undefined;

  const fmt = new Intl.DateTimeFormat("id-ID", { dateStyle: "medium", timeStyle: "short" });
  const defaultYear = now.getUTCFullYear();
  const defaultMonth = now.getUTCMonth() + 1;
  const months = tPayroll.raw("months") as string[];

  const activeStep: 1 | 2 | 3 =
    approvedUnconsumed.length > 0 ? 3 : pending.length > 0 ? 2 : 1;

  return (
    <div className="space-y-6">
      <PageHeader icon={ICONS.approvals} title={t("title")} description={t("subtitle")} />

      <ol
        aria-label={t("steps.ariaLabel")}
        className="grid gap-2 sm:grid-cols-3"
      >
        {(
          [
            { step: 1, title: t("steps.computeTitle"), desc: t("steps.computeDesc") },
            { step: 2, title: t("steps.approveTitle"), desc: t("steps.approveDesc") },
            { step: 3, title: t("steps.executeTitle"), desc: t("steps.executeDesc") },
          ] as const
        ).map((item) => {
          const isCurrent = activeStep === item.step;
          const isDone = activeStep > item.step;
          return (
            <li
              key={item.step}
              className={`rounded-lg border px-3.5 py-2.5 text-xs transition-colors ${
                isCurrent
                  ? "border-brand/50 bg-brand-050 text-ink"
                  : isDone
                    ? "border-success/30 bg-success/10 text-ink"
                    : "border-border bg-surface text-muted"
              }`}
            >
              <p className="font-semibold text-ink">
                {item.step}. {item.title}
              </p>
              <p className="mt-0.5 text-muted">{item.desc}</p>
            </li>
          );
        })}
      </ol>

      {focusedPending && <Alert variant="info">{t("focusedRequest")}</Alert>}
      {focusedOther && (
        <Alert variant="warning">
          {t("focusedDecided", { status: t(`status.${focusedOther.status}`) })}
        </Alert>
      )}

      {isAdmin && (
        <AgentPanel
          defaultYear={defaultYear}
          defaultMonth={defaultMonth}
          months={months}
          approvedRequests={approvedUnconsumed.map((r) => ({
            id: r.id,
            toolName: r.tool_name,
            summary: r.summary,
            payload: r.payload,
          }))}
          labels={{
            title: t("agent.title"),
            description: t("agent.description"),
            actionLabel: t("agent.actionLabel"),
            monthLabel: t("agent.monthLabel"),
            yearLabel: t("agent.yearLabel"),
            presets: {
              monthly: t("agent.presets.monthly"),
              thr: t("agent.presets.thr"),
              readiness: t("agent.presets.readiness"),
              custom: t("agent.presets.custom"),
            },
            advancedSummary: t("agent.advancedSummary"),
            instructionLabel: t("agent.instructionLabel"),
            effortLabel: t("agent.effortLabel"),
            efforts: {
              low: t("agent.efforts.low"),
              medium: t("agent.efforts.medium"),
              high: t("agent.efforts.high"),
            },
            manualFallback: t("agent.manualFallback"),
            run: t("agent.run"),
            running: t("agent.running"),
            resume: t("agent.resume"),
            statusLabel: t("agent.statusLabel"),
            status: {
              completed: t("agent.cycleStatus.completed"),
              awaiting_approval: t("agent.cycleStatus.awaiting_approval"),
              halted: t("agent.cycleStatus.halted"),
              refusal: t("agent.cycleStatus.refusal"),
              max_turns: t("agent.cycleStatus.max_turns"),
              error: t("agent.cycleStatus.error"),
            },
            haltsHeading: t("agent.haltsHeading"),
            approvalsHeading: t("agent.approvalsHeading"),
            auditGapsHeading: t("agent.auditGapsHeading"),
            auditGapsDescription: t("agent.auditGapsDescription"),
            notifyApproversLabel: t("agent.notifyApproversLabel"),
            notificationGapsHeading: t("agent.notificationGapsHeading"),
            notificationGapsDescription: t("agent.notificationGapsDescription"),
          }}
        />
      )}

      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-ink">{t("pending")}</h2>
        {latestPendingCycle?.final_text && (
          <Card className="border-brand/25 bg-brand-050 p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-brand-dark">
              {t("latestCycleSummary")}
            </p>
            <p className="mt-1.5 whitespace-pre-wrap text-sm text-ink">
              {latestPendingCycle.final_text}
            </p>
          </Card>
        )}
        {pending.length === 0 && (
          <Card className="p-5">
            <EmptyState icon={ClipboardCheck} title={t("empty")} />
          </Card>
        )}
        {pending.map((req) => {
          const readablePayload = describePayload(req.tool_name, req.payload, t);
          const compactPayload = isRunIdPayload(req.tool_name);
          const isFocused = focusedId === req.id;
          return (
            <Card
              key={req.id}
              className={`p-5 ${isFocused ? "border-brand/50 ring-2 ring-brand" : ""}`}
            >
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs text-muted">{req.tool_name}</span>
                    <ApprovalStatusBadge status={req.status} />
                  </div>
                  <p className="mt-1 text-sm font-medium text-ink">
                    {req.summary ?? t("noSummary")}
                  </p>
                  <p className="mt-1 text-xs text-muted">
                    {t("requested")}: {fmt.format(new Date(req.created_at))} · {t("expires")}:{" "}
                    {fmt.format(new Date(req.expires_at))}
                  </p>
                  <p
                    className={
                      compactPayload ? "mt-2 font-mono text-xs text-muted" : "mt-2 text-sm text-ink"
                    }
                  >
                    {readablePayload}
                  </p>
                  <details className="mt-2">
                    <summary className="cursor-pointer text-xs text-muted">{t("payload")}</summary>
                    <pre className="mt-1 max-w-xl overflow-x-auto rounded border border-border bg-surface-2 p-2 text-xs text-ink">
                      {JSON.stringify(req.payload, null, 2)}
                    </pre>
                  </details>
                </div>
                {isAdmin ? (
                  <div className="flex shrink-0 gap-2">
                    <form action={decideApprovalRequest}>
                      <input type="hidden" name="id" value={req.id} />
                      <input type="hidden" name="decision" value="approve" />
                      <SubmitButton size="sm" className="w-auto">
                        {t("approve")}
                      </SubmitButton>
                    </form>
                    <form action={decideApprovalRequest}>
                      <input type="hidden" name="id" value={req.id} />
                      <input type="hidden" name="decision" value="reject" />
                      <SubmitButton size="sm" variant="outline" className="w-auto">
                        {t("reject")}
                      </SubmitButton>
                    </form>
                  </div>
                ) : (
                  <p className="text-xs text-muted">{t("notAdmin")}</p>
                )}
              </div>
            </Card>
          );
        })}
      </section>

      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-ink">{t("agentHistory.title")}</h2>
        {cycles.length === 0 ? (
          <Card className="p-5">
            <EmptyState icon={Bot} title={t("agentHistory.empty")} />
          </Card>
        ) : (
          <Card className="divide-y p-0">
            {cycles.map((cycle) => {
              const halts = Array.isArray(cycle.halts) ? (cycle.halts as HaltItem[]) : [];
              const haltCount = halts.length;
              const pendingCount = cycle.pending_request_ids?.length ?? 0;
              const hasDetails = Boolean(cycle.final_text) || haltCount > 0;
              return (
                <div key={cycle.id} className="space-y-2 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm text-ink">{cycle.instruction}</p>
                      {(haltCount > 0 || pendingCount > 0) && (
                        <div className="mt-1 flex flex-wrap gap-3 text-xs text-muted">
                          {haltCount > 0 && (
                            <span>{t("agentHistory.haltsCount", { count: haltCount })}</span>
                          )}
                          {pendingCount > 0 && (
                            <span>{t("agentHistory.pendingCount", { count: pendingCount })}</span>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-3">
                      <AgentCycleStatusBadge status={cycle.status} />
                      <span className="text-xs text-muted">
                        {fmt.format(new Date(cycle.finished_at))}
                      </span>
                    </div>
                  </div>
                  {hasDetails && (
                    <details className="text-xs">
                      <summary className="cursor-pointer font-medium text-brand hover:underline">
                        {t("agentHistory.details")}
                      </summary>
                      <div className="mt-2 space-y-2 rounded border border-border bg-surface-2 p-3 text-ink">
                        {cycle.final_text && (
                          <p className="whitespace-pre-wrap text-xs text-ink">{cycle.final_text}</p>
                        )}
                        {haltCount > 0 && (
                          <ul className="list-disc space-y-1 pl-5 text-xs text-muted">
                            {halts.map((h, idx) => (
                              <li key={`${h.code ?? "halt"}-${idx}`}>
                                {h.message}
                                {h.needs ? ` (${h.needs})` : ""}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </details>
                  )}
                </div>
              );
            })}
          </Card>
        )}
      </section>

      {decided.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-sm font-semibold text-ink">{t("history")}</h2>
          <Card className="divide-y p-0">
            {decided.map((req) => (
              <div key={req.id} className="flex flex-wrap items-center justify-between gap-2 p-4">
                <div className="min-w-0">
                  <span className="font-mono text-xs text-muted">{req.tool_name}</span>
                  <p className="truncate text-sm text-ink">{req.summary ?? t("noSummary")}</p>
                </div>
                <div className="flex items-center gap-3">
                  <ApprovalStatusBadge status={req.status} />
                  <span className="text-xs text-muted">
                    {fmt.format(new Date(req.decided_at ?? req.expires_at ?? req.created_at))}
                  </span>
                </div>
              </div>
            ))}
          </Card>
        </section>
      )}
    </div>
  );
}
