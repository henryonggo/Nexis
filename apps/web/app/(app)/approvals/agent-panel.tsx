"use client";

import { useState } from "react";
import Link from "next/link";
import { useFormState, useFormStatus } from "react-dom";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input, fieldClasses } from "@/components/ui/input";
import { Alert } from "@/components/ui/alert";
import { runAgentCycle, type AgentCycleState } from "./actions";

/**
 * The "run the agent" panel on the approval gate. Simple by default (pick
 * workflow + period → 1 click), with progressive disclosure ("Opsi lanjutan")
 * for full user control: custom instruction, reasoning effort, and direct link
 * to the manual draft flow (/payroll/new).
 */

export type AgentPreset = "monthly" | "thr" | "readiness" | "custom";

export interface AgentPanelLabels {
  title: string;
  description: string;
  actionLabel: string;
  monthLabel: string;
  yearLabel: string;
  presets: {
    monthly: string;
    thr: string;
    readiness: string;
    custom: string;
  };
  advancedSummary: string;
  instructionLabel: string;
  effortLabel: string;
  efforts: {
    low: string;
    medium: string;
    high: string;
  };
  manualFallback: string;
  run: string;
  running: string;
  resume: string;
  statusLabel: string;
  status: Record<string, string>;
  haltsHeading: string;
  approvalsHeading: string;
  auditGapsHeading: string;
  auditGapsDescription: string;
  notifyApproversLabel: string;
  notificationGapsHeading: string;
  notificationGapsDescription: string;
}

export interface ApprovedRequestProp {
  id: string;
  toolName: string;
  summary: string | null;
  payload: unknown;
}

const MONTH_NAMES_ID = [
  "Januari",
  "Februari",
  "Maret",
  "April",
  "Mei",
  "Juni",
  "Juli",
  "Agustus",
  "September",
  "Oktober",
  "November",
  "Desember",
] as const;

function buildPresetInstruction(preset: AgentPreset, year: number, month: number): string {
  const period = `${MONTH_NAMES_ID[month - 1] ?? `Bulan ${month}`} ${year}`;
  switch (preset) {
    case "monthly":
      return `Jalankan siklus payroll bulanan ${period} (year=${year}, month=${month}): hitung seluruh karyawan aktif dengan compute_payroll_run, lalu usulkan pembuatan draf payroll.`;
    case "thr":
      return `Jalankan siklus THR ${period} (year=${year}, month=${month}, runType="thr"): hitung THR seluruh karyawan aktif, lalu usulkan pembuatan draf THR.`;
    case "readiness":
      return `Periksa kesiapan roster dan daftar run payroll untuk ${period} (year=${year}, month=${month}) menggunakan fetch_employee_roster dan compute_payroll_run tanpa membuat mutasi.`;
    case "custom":
      return `Jalankan siklus payroll ${period}: hitung seluruh karyawan, lalu usulkan pembuatan draf payroll.`;
  }
}

function SubmitButton({
  label,
  pendingLabel,
  variant,
  size,
}: {
  label: string;
  pendingLabel: string;
  variant?: "outline";
  size?: "sm";
}) {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" disabled={pending} variant={variant} size={size}>
      {pending ? pendingLabel : label}
    </Button>
  );
}

export function AgentPanel({
  labels,
  defaultYear,
  defaultMonth,
  months,
  approvedRequests,
}: {
  labels: AgentPanelLabels;
  defaultYear: number;
  defaultMonth: number;
  months: string[];
  approvedRequests: ApprovedRequestProp[];
}) {
  const [state, formAction] = useFormState<AgentCycleState, FormData>(runAgentCycle, {});
  const [preset, setPreset] = useState<AgentPreset>("monthly");
  const [month, setMonth] = useState<number>(defaultMonth);
  const [year, setYear] = useState<number>(defaultYear);
  const [effort, setEffort] = useState<"low" | "medium" | "high">("medium");
  const [notifyApprovers, setNotifyApprovers] = useState<boolean>(true);
  const [customInstruction, setCustomInstruction] = useState<string>(() =>
    buildPresetInstruction("monthly", defaultYear, defaultMonth),
  );
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const years = [defaultYear + 1, defaultYear, defaultYear - 1];
  const instructionValue =
    preset === "custom" ? customInstruction : buildPresetInstruction(preset, year, month);

  const handlePresetChange = (next: AgentPreset) => {
    setPreset(next);
    if (next === "custom") {
      setCustomInstruction(buildPresetInstruction(preset === "custom" ? "monthly" : preset, year, month));
      setAdvancedOpen(true);
    }
  };

  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-ink">{labels.title}</h2>
          <p className="mt-1 text-sm text-muted">{labels.description}</p>
        </div>
        <Link
          href="/payroll/new"
          className="text-xs font-medium text-brand hover:underline"
        >
          {labels.manualFallback}
        </Link>
      </div>

      <form action={formAction} className="mt-4 space-y-3">
        <input type="hidden" name="notifyApprovers" value={notifyApprovers ? "true" : "false"} />
        <div className="flex flex-wrap items-end gap-3">
          <label className="min-w-44 flex-1">
            <span className="text-xs text-muted">{labels.actionLabel}</span>
            <select
              id="agent-preset"
              value={preset}
              onChange={(e) => handlePresetChange(e.target.value as AgentPreset)}
              className={`${fieldClasses} mt-1`}
            >
              <option value="monthly">{labels.presets.monthly}</option>
              <option value="thr">{labels.presets.thr}</option>
              <option value="readiness">{labels.presets.readiness}</option>
              <option value="custom">{labels.presets.custom}</option>
            </select>
          </label>

          {preset !== "custom" && (
            <>
              <label className="w-40">
                <span className="text-xs text-muted">{labels.monthLabel}</span>
                <select
                  id="agent-month"
                  value={month}
                  onChange={(e) => setMonth(Number(e.target.value))}
                  className={`${fieldClasses} mt-1`}
                >
                  {months.map((label, idx) => (
                    <option key={label} value={idx + 1}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="w-28">
                <span className="text-xs text-muted">{labels.yearLabel}</span>
                <select
                  id="agent-year"
                  value={year}
                  onChange={(e) => setYear(Number(e.target.value))}
                  className={`${fieldClasses} mt-1`}
                >
                  {years.map((y) => (
                    <option key={y} value={y}>
                      {y}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}

          <SubmitButton label={labels.run} pendingLabel={labels.running} />
        </div>

        <details
          open={advancedOpen}
          onToggle={(e) => setAdvancedOpen((e.target as HTMLDetailsElement).open)}
          className="rounded-md border border-border bg-surface-2/60 px-3 py-2"
        >
          <summary className="cursor-pointer text-xs font-medium text-muted hover:text-ink">
            {labels.advancedSummary}
          </summary>
          <div className="mt-3 grid gap-3 sm:grid-cols-3">
            <label className="sm:col-span-2">
              <span className="text-xs text-muted">{labels.instructionLabel}</span>
              <Input
                name="instruction"
                value={instructionValue}
                onChange={(e) => {
                  setPreset("custom");
                  setCustomInstruction(e.target.value);
                }}
                className="mt-1"
                maxLength={1000}
              />
            </label>
            <label>
              <span className="text-xs text-muted">{labels.effortLabel}</span>
              <select
                name="effort"
                value={effort}
                onChange={(e) => setEffort(e.target.value as "low" | "medium" | "high")}
                className={`${fieldClasses} mt-1`}
              >
                <option value="low">{labels.efforts.low}</option>
                <option value="medium">{labels.efforts.medium}</option>
                <option value="high">{labels.efforts.high}</option>
              </select>
            </label>
            <label className="flex items-center gap-2 sm:col-span-3">
              <input
                type="checkbox"
                id="agent-notify-approvers"
                checked={notifyApprovers}
                onChange={(e) => setNotifyApprovers(e.target.checked)}
                className="h-4 w-4 rounded border-border accent-brand"
              />
              <span className="text-xs text-ink">{labels.notifyApproversLabel}</span>
            </label>
          </div>
        </details>
      </form>

      {approvedRequests.length > 0 && (
        <div className="mt-4 space-y-2">
          {approvedRequests.map((req) => {
            const payloadJson = JSON.stringify(req.payload ?? {}).slice(0, 350);
            return (
              <form
                key={req.id}
                action={formAction}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-success/30 bg-success/10 p-3"
              >
                <div className="min-w-0">
                  <span className="font-mono text-xs text-muted">{req.toolName}</span>
                  <p className="truncate text-sm text-ink">{req.summary}</p>
                </div>
                <input type="hidden" name="resumeRequestId" value={req.id} />
                <input type="hidden" name="resumeTool" value={req.toolName} />
                <input type="hidden" name="effort" value={effort} />
                <input
                  type="hidden"
                  name="notifyApprovers"
                  value={notifyApprovers ? "true" : "false"}
                />
                <input
                  type="hidden"
                  name="instruction"
                  value={`Lanjutkan siklus payroll: jalankan ${req.toolName} yang sudah disetujui dengan parameter ${payloadJson}.`}
                />
                <SubmitButton
                  label={labels.resume}
                  pendingLabel={labels.running}
                  variant="outline"
                  size="sm"
                />
              </form>
            );
          })}
        </div>
      )}

      {state.error && (
        <Alert variant="destructive" className="mt-3">
          {state.error}
        </Alert>
      )}
      {state.result && (
        <div className="mt-3 space-y-2 rounded border border-border bg-surface-2 p-3">
          <p className="text-xs text-muted">
            {labels.statusLabel}:{" "}
            <span className="font-medium text-ink">
              {labels.status[state.result.status] ?? state.result.status}
            </span>
          </p>
          {state.result.finalText && (
            <p className="whitespace-pre-wrap text-sm text-ink">{state.result.finalText}</p>
          )}
          {state.result.halts.length > 0 && (
            <div>
              <p className="text-xs font-semibold text-ink">{labels.haltsHeading}</p>
              <ul className="mt-1 list-disc pl-5 text-xs text-muted">
                {state.result.halts.map((h, i) => (
                  <li key={`${h.code}-${i}`}>
                    {h.message}
                    {h.needs ? ` (${h.needs})` : ""}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {state.result.pendingApprovals.length > 0 && (
            <div>
              <p className="text-xs font-semibold text-ink">{labels.approvalsHeading}</p>
              <ul className="mt-1 list-disc pl-5 text-xs text-muted">
                {state.result.pendingApprovals.map((p) => (
                  <li key={p.requestId}>{p.summary}</li>
                ))}
              </ul>
            </div>
          )}
          {state.result.auditGaps.length > 0 && (
            <Alert variant="warning">
              <p className="font-semibold">{labels.auditGapsHeading}</p>
              <p className="mt-1 text-xs">{labels.auditGapsDescription}</p>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-xs">
                {state.result.auditGaps.map((g, i) => (
                  <li key={`${g.tool}-${i}`}>
                    <span className="font-mono">{g.tool}</span>: {g.error}
                  </li>
                ))}
              </ul>
            </Alert>
          )}
          {state.result.notificationGaps.length > 0 && (
            <Alert variant="warning">
              <p className="font-semibold">{labels.notificationGapsHeading}</p>
              <p className="mt-1 text-xs">{labels.notificationGapsDescription}</p>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-xs">
                {state.result.notificationGaps.map((g, i) => (
                  <li key={`${g.requestId}-${i}`}>
                    <span className="font-mono">{g.requestId.slice(0, 8)}…</span>: {g.error}
                  </li>
                ))}
              </ul>
            </Alert>
          )}
        </div>
      )}
    </Card>
  );
}
