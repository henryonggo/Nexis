# Nexis Roadmap

**Status: ACTIVE** (updated 2026-10-31). Supersedes `docs/04-roadmap.md`.
Operating loop: run the agent → every halt/error lands in
`docs/pivot/failure-log.md` → the log picks the next items here. Companion:
`CODE-REVIEW-2026-07.md`.

**Where we are (2026-10-29):** the Week 3 dry run started 2026-07-31 and
stopped at approve→process on a Cloud Run worker 500 (failure log). Phase 1 is
**blocked on infrastructure, not code**: the staging Supabase project is paused,
the worker's crash needs its Cloud Run logs, and `dev` (ADR 0005/0006,
proration) has not been promoted to `main`. In parallel the owner asked for
**Nexis Lite** (ADR 0007): the pre-pivot web surface is cut so a new company
sees one short nav and a "what do I do next" dashboard.

North star (Phase 1): **Beras Wortel's payroll runs itself; the owner only
approves.** The durable purpose behind it: Nexis is an **agentic operations
layer** — any recurring SME back-office workflow becomes agent-executed,
human-approved. Payroll is **workflow zero**, the template every later
workflow reuses: typed tools → structured halts → approval gate → failure
log. No second workflow starts until workflow zero has run live.

## The loop (re-run every orchestrator session)

1. **SENSE** — read `failure-log.md`, this roadmap, open PRs.
2. **PICK** — highest-ranked unblocked item; a fresh failure-log entry
   outranks any provisional ranking below.
3. **BRIEF** — orchestrator freezes the contract (names, types, lane
   boundaries) and delegates to lane owners; cross-lane work runs in
   parallel against the frozen contract.
4. **GATE** — orchestrator reviews every diff; `pnpm typecheck` + `pnpm
   test` green across the workspace, web builds, both locales, e2e intact.
5. **SHIP** — push the branch, open a draft PR **into `dev`** (owner rule
   2026-07-19: never straight to `main`; the owner promotes dev → main).
6. **LOG** — tick items here, append halts/misbehavior to the failure log,
   write an ADR for any architecture change. Go to 1.

The loop is re-enterable from a cold session: state lives entirely in this
file, the failure log, and git — never in a chat transcript.

## NOW — finish Phase 1 (dry run → live run; the July dates slipped — re-date once staging is back)

| # | Item | Owner |
|---|---|---|
| 1 | ✔ Pre-dry-run fixes (error handling, rollback wording, /approvals polish, roles helper) — PR #69 | orchestrator |
| 2 | ✔ Delete `packages/leave` (dead) — PR #69 | orchestrator |
| 3 | `ANTHROPIC_API_KEY` into Vercel env (Pro plan for 300s actions). Sole hard blocker for the live run; the **dry run must not wait on it** — fall back to running `/approvals` from local dev against staging | **Boss** |
| 4 | ✔ Staging has `20260704020000_agent_approvals` applied (verified via Supabase migration list, 2026-07-14) | db-engineer |
| 5 | ✔ **Dry-run pre-flight** done 2026-07-19 → `dry-run-preflight-2026-07.md`. Rates/profiles/policy all green, **but roster is now 7 employees** — a hire with compensation effective **2026-07-17** would have been paid a silent full month (engine had no proration and no halt). Fixed same day: new `mid_period_compensation` halt. **Update 2026-07-31:** that halt is now *resolved* by working-day proration for genuine new hires (ADR 0006, PR #91 merged) — dry run should expect **7/7 clean** (E-7 prorated), no designed halt | orchestrator |
| 6 | **Week 3 dry run (by Jul 24)** — step-by-step in `dry-run-runbook.md`: `/approvals` → Jalankan agen → verify numbers → approve → resume → draft created; log every discrepancy vs manual calc + every halt into the failure log (E-7 now prorates rather than halts — verify its partial-month line; first entry already logged: the 2026-07-31 worker-500 at approve→process); check `audit.recorded` + `agent_cycles` gaps. **Surface is ready** (NEXT 1–4, 7 merged); this now needs Boss to drive | Boss + orchestrator |
| 7 | **Week 4 live run (by Jul 31)**: July payroll executed via agent with owner approval; review failure log; scope Phase 2 from it | Boss + orchestrator |
| 8 | ✔ (2026-10-31) **Un-pause the staging Supabase project** (`Nexis`, ap-southeast-1 — INACTIVE as of 2026-10-29). Nothing in rows 6–7 can run until it's back | **Boss** |
| 9 | **Fix the payroll-worker 500** (failure log 2026-07-31). Code side ✔ — retries 429/5xx cold starts, enforces 1-Rp `@nexis/payroll` parity (configurable earnings + ADR 0006 mid-month proration + `configSnapshot`), `/healthz`, `PAYROLL_WORKER_TOKEN` + Secret Manager in `deploy.sh`, strict claim idempotency, WIB/WITA/WIT attendance bounds, and `/maintenance/expire-approvals` (PRs #100–#102). Infra side open: push migrations (`20261128120000` + `20261201040000` March 2026 JP cap Rp 11.086.300) and run `./services/payroll-worker/deploy.sh` | **Boss** + db-engineer |
| 10 | ✔ (PR #103) **Promote `dev` → `main`** — Hardening & Workflow Zero Phases 1–4 + worker/Edge Function hardening (#98–#102) merged to `main` | **Boss** |
| 12 | **Supabase Auth URL config** (2026-10-31, owner-reported: the sign-up confirmation landed on a bare home page). Dashboard → Authentication → URL Configuration: Site URL `https://nexishr.vercel.app`; Redirect URLs `https://nexishr.vercel.app/**` and `https://*-henry-onggo-s-projects.vercel.app/**`. The app now copes either way (stray `?code` / error params are forwarded to the callback, with clear sign-in/onboarding notices), but without the allow-list the `next` target is lost | **Boss** |
| 11 | **Delete the merged branches** listed in the branch map (this session can only push its own branch) | **Boss** |

## NEXT — Phase 2 candidates (order by failure log; provisional ranking)

Re-ranked 2026-07-18 on the evidence available before the dry run: Beras
Wortel's roster has **zero** percentage earnings / earning groups
(`week1-staging-readiness.md`), so widening gross serves future rosters,
not customer zero — demoted. Hardening the run/resume path the dry run
will exercise is promoted; it is pure tests + dedupe (no behavior change)
and is the **only** NEXT item eligible to start before the dry run. Every
other item waits for the dry run's failure-log entries to re-rank this
list — do not burn the week the log was meant to steer.

1. ✔ **One statutory source** — `effectiveOn`/`sumFixedAllowances`/PTKP-JKK
   sets/period helpers moved into `@nexis/payroll`; preview and agent engines
   now import the same module. (domain-engineer)
2. ✔ **Tool-loader dedupe + `transitionRun` helper + TER B/C tool fixtures +
   resume driver test** — one `loadStatutoryInputs` shared by both compute
   tools, lifecycle tools share `transitionRun`, nonzero-band B/C tests with
   seed-derived numbers, plus (from the pre-flight) the new
   `mid_period_compensation` halt. (domain-engineer, 2026-07-19)
3. ✔ **Approval-token resolution fix** — driver now resolves approvals by
   `(tool_name, payload_hash)` discovery against `approval_requests`
   (oldest approved row wins; pending rows are reused, never duplicated);
   the tool-name-keyed `approvalTokens` param is deprecated to a fallback
   hint. ADR 0002 amended. (domain-engineer, 2026-07-19)
4. ✔ **`agent_cycles` table + approval expiry sweep + shared
   `PayrollConfigSnapshot` type** — append-only per-cycle log (driver now
   records every cycle, `CycleResult.recorded` mirrors the audit pattern);
   expired requests can no longer be approved (trigger) and a
   `expire_stale_approval_requests()` sweep exists (scheduling =
   deploy-time decision, no pg_cron precedent); snapshot type shared
   writer↔worker via `@nexis/payroll` (`terRateBps` correctly omitted —
   functions don't serialize). Worker tightening to `queued|processing`
   **deferred**: `draft` stays until the legacy manual path is retired
   (post-dry-run decision). Migration `20260720143000` needs staging
   apply. (db-engineer + domain-engineer, 2026-07-20)
5. **Widen the agent's gross** — percentage earnings + earning groups, then
   daily/mixed pay and approved overtime, so fewer rosters halt. Each halts
   until built — never estimates. Not needed by customer zero's current
   roster; rises the day a roster (or the failure log) demands it.
   ✔ **Mid-period proration sub-item** (from the pre-flight): a genuine new
   hire (E-7 shape — no earlier comp row, `join_date` confirms the hire) now
   resolves the `mid_period_compensation` halt via a working-day-basis
   proration of base salary + fixed allowances, instead of requiring a
   backdated compensation row; a mid-month comp CHANGE (an earlier comp row
   exists) still halts — split-rate months are a separate, unmade decision.
   ADR 0006 (owner to confirm working-day vs. calendar-day basis).
   (domain-engineer, 2026-07-31)
6. ✔ **`requireAdmin` sweep** — duplicated owner/admin checks replaced with
   `lib/roles.ts` across apps/web. (app-engineer)
7. ✔ **Approval queue niceties** — approval cards lead with a human-readable
   line (period via `formatPeriod`, or a compact run id) with raw JSON kept
   collapsed; new **Riwayat agen** history section reads `agent_cycles`.
   Scope correction: the "money as Rp" framing didn't apply — every
   approval-gated tool takes `{year,month}` or `{runId}`, so no payload
   carries money; `formatRupiah` stays a fallback for a future money field.
   (app-engineer, 2026-07-20)
8. ✔ **WhatsApp/email approval digest** — the pivot's v0 alternative surface
   (**ADR 0005 Option A** implemented): `send-notification` handles DB-verified
   `event: "approval_requested"` (email + opt-in WhatsApp + push) with deep link
   `/approvals?request=<id>` (authenticated owner still decides on-web);
   orchestrator fires `notifyApprovalRequested` best-effort on newly opened
   approval requests (never double-notifies, never gates cycles, surfaces
   `notificationGaps`), with a per-cycle opt-out checkbox under `/approvals`
   "Opsi lanjutan". (orchestrator + domain + app)

9. ◐ **Nexis Lite schema cut** (ADR 0007) — owner approved 2026-10-29.
   ✔ Migration `20261029120000_nexis_lite_schema_cut` (with a data-loss guard
   that aborts if any dropped table has rows), Edge Functions
   `public-api`/`dispatch-webhook`/`scim` and their pgTAP tests removed,
   mobile Performance screen removed. Verified on a stand-in Postgres + pgTAP
   (no Supabase images here). ✔ Types regenerated (GUARDRAILS 3). ✔ Applied to staging 2026-10-31
   after an owner-approved full reset (all data + logins wiped; rate tables
   kept, identical to `seed.sql`). Staging is now empty: re-onboard Beras
   Wortel before the next dry run.
   (db-engineer)
11. ✔ **Fix fresh `supabase db reset`** — `20260622150000` re-created six
   tables `20260622120000` already makes; it now has idempotency-only guards
   (`if not exists`, guarded constraints/policies/publication), so the full
   44-migration chain applies from zero with `ON_ERROR_STOP=1`. Already-applied
   environments never re-run it. (db-engineer, 2026-10-31)
10. **Retire the legacy manual payroll trigger** — once the agent path is
   the only way a run starts, tighten the worker to `queued|processing`
   (deferred from NEXT-4) and drop the manual "run" button from `/payroll`.
   (domain + app + db)

## GUARDRAILS — from the 2026-10-31 reflection

The reflection found the gate was weaker than CLAUDE.md claims: CI never ran
`pnpm test` (the PPh 21/BPJS engine), had no lint and no database job, and a
fresh `db reset` was broken — so a red migration or a payroll-math regression
could merge silently.

1. ✔ **CI gates on lint, unit tests and the database** — `pnpm lint` + `pnpm
   test` in the build job; a `database` job applies every migration from zero,
   runs pgTAP, and fails on `packages/types` drift (uploading the regenerated
   file). ESLint (`next/core-web-vitals`) configured for apps/web. (orchestrator
   + app-engineer)
2. ✔ **Getting-started checklist uses the payroll readiness gate**
   (`get_payroll_readiness`: salary + tax profile + bank account), so it can't
   say "done" while the agent would halt. (app-engineer)
3. ✔ **Regenerate `packages/types`** — produced by the CI database job on a
   real stack (CLI 2.104.0) and applied verbatim from its RCS patch; the
   drift check now guards it. (orchestrator, 2026-10-31)
4. ✔ **App default theme → light** (`nexis-mode` fallback → `light`, `data-density`
   wiring fixed, `.dark` token set completed, and WCAG AA badge/alert/approvals
   contrast audited across light & dark). (app-engineer)
5. ✔ **Authenticated Playwright in CI** — `e2e` job boots local Supabase API
   stack, seeds owner + linked employee + 3 ready monthly employees via
   `scripts/seed-e2e.mjs`, and runs both admin and non-admin Playwright suites
   end-to-end. (app-engineer + db-engineer)
6. ✔ **Prompt-audit the orchestrator `SYSTEM_PROMPT` for Fable 5.1** — explicit
   `output_config.effort`, fresh-vs-stateless-resume rules with payload binding,
   `list_payroll_runs` read tool, Indonesian `formatProposalSummary`, and
   `halted > awaiting_approval` precedence. (domain-engineer)
7. **Archive pre-pivot docs** (`docs/0[0-4]*`, `stages/`, `handoff/`,
   `DEVELOPMENT.md`) to `docs/archive/` — deferred pending owner sign-off since
   moving `docs/00..04` updates links inside protected `AGENTS.md`. (orchestrator)
8. **Process** — parallel workers run in separate worktrees; promote
   `dev` → `main` weekly. (orchestrator + Boss)
9. ✔ **Pre-re-onboarding statutory & security audit (`20261128120000`)** —
   repaired 3 PMK 168/2023 `ter_rates` `income_lower` typos + added monotonicity
   constraints + `Sumatera Selatan` 2026 UMP; unified `payroll-worker` with
   `@nexis/payroll`; fixed `createEmployee` `tax_profile` + `join_date` /
   `effective_from` / `ktp` + `/settings` UMP region & JKK risk class; hardened
   `billing-webhook` signatures, `send-notification` auth, and Next.js `14.2.35`.

## LATER — workflow N (each reuses the workflow-zero template)

A workflow ships when it has: typed tools with structured halts, the
approval gate, an ADR if it changes architecture, and a failure-log feed.

- ✔ December reconciliation as an agent tool (strict `unfinalized_ytd_runs` / `missing_annual_tax_config` halts, 1-Rp parity with payroll-worker).
- ✔ THR run via agent (`runType: "thr"`, strict `missing_join_date` halt, PP 36/2021 tenure proration, 1-Rp worker parity). BPJS submission-prep tool still open.
- Second customer → multi-company orchestration, per-company scheduling
  (cron'd cycles proposing drafts automatically).
- Un-freeze decisions: each frozen surface is revived only when a paying
  workflow demands it — otherwise it eventually gets deleted, not maintained.

## Frozen surfaces (bugfix-only; list = CODE-REVIEW-2026-07.md)

**Deleted from the web app 2026-10-29 (ADR 0007):** performance, analytics,
developer, glance, multi-company `/portal`, the pillar nav and
command palette. Restore from git only if a paying workflow asks.

Still frozen — web: everything else under `app/(app)` except `dashboard`,
`payroll` + `approvals` (+ the `_landing` site). Schema/functions:
recruitment, performance, billing, SSO/SCIM, public API/webhooks (the first
four minus billing are queued for removal, NEXT-9). `infra/gcp`.
Feeding-payroll tables (claims, loans, overtime/attendance, currencies) are
**not** frozen.

Bugfix-only in action: PRs #72–#75 (2026-07 auth flow — token_hash callback
shape, reset-password error copy, id-ID success copy) were maintenance on a
frozen-adjacent surface, correctly scoped to fixes with no new features.

## Branch map (scanned 2026-10-29)

Rule: work branches PR into `dev`; the owner promotes `dev` → `main`. A
branch with zero commits outside `dev` is finished and gets deleted.

| Branch | State | Action |
|---|---|---|
| `main` | production; 6 commits behind `dev` | keep — promote `dev` (NOW-10) |
| `dev` | integration; ADR 0005/0006 + proration not yet on `main` | keep |
| `claude/payroll-ux-fixes` | **1 unmerged commit, critical** — worker retry + error sanitizing for the 2026-07-31 failure | ported into the Nexis Lite PR; delete after it merges |
| `claude/roadmap-updates-88395k` | fully merged (PRs #81–#92) | delete |
| `claude/nexis-phase-1-setup-7rjrme` | fully merged (NEXT-1/NEXT-6) | delete |
| `fix/auth-copy-id` | fully merged (PRs #72–#75) | delete |
| `feat/ui-v3` | fully merged (June UI v3) | delete |
| `feat/multi-company-portal` | fully merged; the portal itself is now removed | delete |
| `claude/friendly-goodall-mvn1jp` | fully merged (worker isolation, June) | delete |
| `claude/pensive-hopper-vp10yb` | fully merged (salary components schema) | delete |
| `claude/salary-deduction-config-y5uv9e` | fully merged (deduction groups) | delete |
| `claude/optimistic-archimedes-ifcqcn` | fully merged; Glance view is now removed | delete |

## Team (ADR 0001)

Orchestrator (Fable 5.1) plans, reviews, gates. Workers (Sonnet 5.5): `db-engineer`
(schema/RLS/worker), `domain-engineer` (engine + agent packages),
`app-engineer` (web/mobile + its e2e). Every architecture change lands as an
ADR before code; every agent misbehavior lands in the failure log.
