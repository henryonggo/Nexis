/**
 * @nexis/agent-tools — typed, auditable tool layer for the Nexis agent runtime.
 *
 * Every tool wraps an existing domain operation behind the Supabase seam:
 * input validated by schema, execution RLS-scoped via an injected tenant
 * client (never service-role), structured ok/halt/denied/error result, and an
 * audit_logs entry per call. Mutating tools are flagged `requiresApproval`
 * and refuse to run without an approval token.
 *
 * See docs/pivot/PIVOT-PHASE-1.md and docs/adr/0001-agent-architecture-phase-1.md.
 */

export type {
  HaltReason,
  ToolAudit,
  ToolDenied,
  ToolError,
  ToolHalt,
  ToolOk,
  ToolResult,
  ToolStatus,
} from "./result";
export {
  defineTool,
  executeTool,
  type ToolContext,
  type ToolDefinition,
  type ToolOutcome,
} from "./tool";
export { approvalPayloadHash, canonicalJson } from "./approval";
export {
  createApprovalRequest,
  findConsumableApprovalRequest,
  findPendingApprovalRequest,
} from "./approval-request";

export {
  fetchEmployeeRoster,
  type RosterLine,
  type RosterOutput,
} from "./tools/fetch-employee-roster";
export {
  computePph21ForEmployee,
  type EarningLineOut,
  type Pph21Output,
} from "./tools/compute-pph21";
export { computePayrollRun, type PayrollRunOutput } from "./tools/compute-payroll-run";
export {
  createDraftPayrollRun,
  type CreateDraftRunOutput,
} from "./tools/create-draft-payroll-run";
export {
  approvePayrollRun,
  cancelPayrollRun,
  markPayrollRunPaid,
  type RunTransitionOutput,
} from "./tools/run-lifecycle";
export {
  listPayrollRuns,
  type ListPayrollRunsOutput,
  type PayrollRunSummary,
} from "./tools/list-payroll-runs";
export {
  type ProrationOut,
  type ReconciliationOut,
  type StatutoryLine,
  type ThrOut,
} from "./tools/statutory";
export { type YtdTotals } from "./tools/load-inputs";

import { fetchEmployeeRoster } from "./tools/fetch-employee-roster";
import { computePph21ForEmployee } from "./tools/compute-pph21";
import { computePayrollRun } from "./tools/compute-payroll-run";
import { createDraftPayrollRun } from "./tools/create-draft-payroll-run";
import { listPayrollRuns } from "./tools/list-payroll-runs";
import {
  approvePayrollRun,
  cancelPayrollRun,
  markPayrollRunPaid,
} from "./tools/run-lifecycle";
import type { ToolDefinition } from "./tool";

/** Registry the orchestrator exposes to the model. Names are unique. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const AGENT_TOOLS: readonly ToolDefinition<any, any>[] = [
  fetchEmployeeRoster,
  listPayrollRuns,
  computePph21ForEmployee,
  computePayrollRun,
  createDraftPayrollRun,
  approvePayrollRun,
  cancelPayrollRun,
  markPayrollRunPaid,
];
