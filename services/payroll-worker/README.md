# Payroll Worker Service

This is the background payroll calculation worker. It runs as a stateless Express HTTP service deployed on Google Cloud Run and triggered via GCP Cloud Tasks (or direct bearer-authenticated POST during beta/local development).

## Features

- Enforced idempotency checking: processes `queued` (or legacy `draft`) runs only; duplicate triggers return `409`.
- Connects to Supabase with the service role key to bypass Row-Level Security (RLS) for processing, with explicit `company_id` tenant scoping on every query.
- Computes gross, BPJS, PPh 21 (PMK 168/2023 TER & December Article 17 reconciliation), THR, daily/mixed pay, configurable earnings, ADR 0006 mid-month proration, and overtime using the pure `@nexis/payroll` engine (1-Rp parity with `@nexis/agent-tools`).
- Generates downloadable PDF payslips (`payslips` Storage bucket) and Excel compliance exports (`reports` Storage bucket).
- Exposes `GET /healthz` for liveness/readiness checks and `Authorization: Bearer <PAYROLL_WORKER_TOKEN>` protection for `/process` and `/process-report`.

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Yes | Supabase project URL (defaults to `http://127.0.0.1:54321` locally) |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | Supabase service role key; worker exits immediately at startup if missing |
| `PAYROLL_WORKER_TOKEN` | Recommended (mandatory in beta/public mode) | Shared bearer token verified via constant-time SHA-256 comparison (`Authorization: Bearer <token>`). Must match `PAYROLL_WORKER_TOKEN` on Vercel when using direct POST. |
| `PORT` | No | Listening port (defaults to `3001`; Cloud Run sets `8080`) |

## Setup and Running Locally

1. Make sure Node.js (>=20) and `pnpm` are installed.
2. Ensure `SUPABASE_SERVICE_ROLE_KEY` and `NEXT_PUBLIC_SUPABASE_URL` are defined in `.env` (or `apps/web/.env.local`).
3. Install dependencies and run tests:
   ```bash
   pnpm install
   pnpm --filter @nexis/payroll-worker test
   ```
4. Start the worker in development mode (hot-reloading):
   ```bash
   pnpm --filter @nexis/payroll-worker dev
   ```
   The server will start listening on port `3001` (by default).

## API Endpoints

### 1. Health Check

```bash
curl http://localhost:3001/healthz
# -> {"ok":true}
```

### 2. Payroll Run Processing

Processes a queued monthly, December reconciliation, or THR payroll run:

```bash
curl -X POST http://localhost:3001/process \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $PAYROLL_WORKER_TOKEN" \
  -d '{"runId": "your-payroll-run-uuid"}'
```

### 3. Report Job Export Processing

Asynchronously generates Excel exports (`payroll_summary`, `bpjs_contribution`, `pph21_ebupot`, `bpjs_sipp`) scoped strictly to `job.company_id` and writes them to the private `reports` Storage bucket:

```bash
curl -X POST http://localhost:3001/process-report \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $PAYROLL_WORKER_TOKEN" \
  -d '{"jobId": "your-report-job-uuid"}'
```

### 4. Approval Request Expiry Sweep (Cloud Scheduler)

Flips stale `pending` / `approved` rows past `expires_at` to `expired` via `public.expire_stale_approval_requests()` (see migration `20260720143000_agent_cycles_and_approval_expiry.sql`):

```bash
curl -X POST http://localhost:3001/maintenance/expire-approvals \
  -H "Authorization: Bearer $PAYROLL_WORKER_TOKEN"
# -> {"success":true,"expiredCount":0}
```

Example hourly GCP Cloud Scheduler job (Production / OIDC):

```bash
gcloud scheduler jobs create http nexis-expire-approvals \
  --location=asia-southeast1 \
  --schedule="0 * * * *" \
  --uri="$PAYROLL_WORKER_URL/maintenance/expire-approvals" \
  --http-method=POST \
  --oidc-service-account-email="$PAYROLL_WORKER_INVOKER_SA"
```

*Trigger Seam*: In beta/local development, these are triggered via direct POST requests from Next.js server actions (`apps/web/lib/payroll-worker.ts` and `apps/web/lib/report-worker.ts`) with `Authorization: Bearer $PAYROLL_WORKER_TOKEN`. In production, requests are queued via GCP Cloud Tasks using OIDC-authorized invocation.

## Cloud Run Deployment

To deploy this worker to Google Cloud Run, use [deploy.sh](./deploy.sh) or the Terraform configuration in [infra/gcp/](../../infra/gcp/).

### Method A: Using the Deployment Script

Both modes store `SUPABASE_SERVICE_ROLE_KEY` (and `PAYROLL_WORKER_TOKEN`, when set) in **GCP Secret Manager** and verify `GET /healthz` after deployment.

#### Option 1: Beta Mode (Public Cloud Run + Bearer Token)

In Beta mode, Cloud Run allows unauthenticated HTTP ingress (`--allow-unauthenticated`), so `deploy.sh` **requires** `PAYROLL_WORKER_TOKEN` (auto-generating a 32-byte hex token if omitted) to protect `/process` and `/process-report`.

```bash
export SUPABASE_URL="https://your-project.supabase.co"
export SUPABASE_SERVICE_ROLE_KEY="your-service-role-key"
export PAYROLL_WORKER_TOKEN="your-shared-bearer-token" # optional: auto-generated if unset
export MODE="beta"

./services/payroll-worker/deploy.sh
```

*Action on Vercel:* Configure `PAYROLL_WORKER_URL` and the matching `PAYROLL_WORKER_TOKEN`, and ensure the 4 Cloud Tasks vars (`GCP_PROJECT_ID`, `GCP_REGION`, `CLOUD_TASKS_QUEUE`, `PAYROLL_WORKER_INVOKER_SA`) are unset.

#### Option 2: Production Mode (Private Cloud Run / Cloud Tasks OIDC)

In Production mode, Cloud Run is private (`--no-allow-unauthenticated`) and requests are routed through Cloud Tasks using IAM OIDC authentication.

```bash
export SUPABASE_URL="https://your-project.supabase.co"
export SUPABASE_SERVICE_ROLE_KEY="your-service-role-key"
export MODE="prod"

./services/payroll-worker/deploy.sh
```

*Action on Vercel:* Configure all 5 environment variables printed by the script.

### Method B: Using Terraform (Production Mode)

Terraform configurations are located in [infra/gcp/](../../infra/gcp/):

```bash
cd infra/gcp
terraform init
terraform apply \
  -var="supabase_url=https://your-project.supabase.co" \
  -var="supabase_service_role_key=your-service-role-key"
```

## Troubleshooting Cloud Run 500 Errors

If `apps/web` reports `Worker responded 500` (with an HTML Cloud Run error page), the container likely exited at startup before Express bound to `$PORT`:

1. Read recent Cloud Run logs:
   ```bash
   gcloud run services logs read nexis-payroll-worker --region=asia-southeast1 --limit=50
   ```
2. Look for `CRITICAL: SUPABASE_SERVICE_ROLE_KEY is missing in env.` — if present, verify Secret Manager secret `SUPABASE_SERVICE_ROLE_KEY` exists, has a valid version, and the Cloud Run runtime service account holds `roles/secretmanager.secretAccessor`, then re-run `./services/payroll-worker/deploy.sh`.
3. Verify liveness directly via `curl -i "$PAYROLL_WORKER_URL/healthz"` (expected `200 {"ok":true}`).
