#!/usr/bin/env bash
set -euo pipefail

# Default values
GCP_PROJECT_ID=${GCP_PROJECT_ID:-"nexis-499908"}
GCP_REGION=${GCP_REGION:-"asia-southeast1"}
SERVICE_NAME="nexis-payroll-worker"
QUEUE_NAME="nexis-payroll"
MODE=${MODE:-"beta"} # "beta" or "prod"
MEMORY=${MEMORY:-"512Mi"}
TIMEOUT=${TIMEOUT:-"300"}

# Supabase & auth details (can be pre-configured or passed in env)
SUPABASE_URL=${SUPABASE_URL:-""}
SUPABASE_SERVICE_ROLE_KEY=${SUPABASE_SERVICE_ROLE_KEY:-""}
PAYROLL_WORKER_TOKEN=${PAYROLL_WORKER_TOKEN:-""}
GENERATED_TOKEN="false"

echo "=========================================================="
echo " Nexis Payroll Worker Deployment Script ($MODE mode)"
echo "=========================================================="

# Check prerequisites
if ! command -v docker &> /dev/null; then
    echo "❌ Error: docker is not installed or not in PATH."
    exit 1
fi

if ! command -v gcloud &> /dev/null; then
    echo "❌ Error: gcloud CLI is not installed or not in PATH."
    echo "Please install Google Cloud SDK: https://cloud.google.com/sdk/docs/install"
    exit 1
fi

if [ "$MODE" != "beta" ] && [ "$MODE" != "prod" ]; then
    echo "❌ Error: MODE must be 'beta' or 'prod' (got '$MODE')."
    exit 1
fi

# Ensure Supabase URL is set
if [ -z "$SUPABASE_URL" ]; then
    echo "❓ Enter your NEXT_PUBLIC_SUPABASE_URL:"
    read -r SUPABASE_URL
fi

# Ensure Supabase Service Role Key is set
if [ -z "$SUPABASE_SERVICE_ROLE_KEY" ]; then
    echo "❓ Enter your SUPABASE_SERVICE_ROLE_KEY:"
    read -r -s SUPABASE_SERVICE_ROLE_KEY
    echo ""
fi

# In beta mode (--allow-unauthenticated), ALWAYS enforce a bearer token so
# /process and /process-report are never exposed publicly without auth.
if [ "$MODE" = "beta" ] && [ -z "$PAYROLL_WORKER_TOKEN" ]; then
    if command -v openssl &> /dev/null; then
        PAYROLL_WORKER_TOKEN="$(openssl rand -hex 32)"
        GENERATED_TOKEN="true"
        echo "🔐 Generated a new 32-byte PAYROLL_WORKER_TOKEN for beta mode."
    else
        echo "❓ Enter your PAYROLL_WORKER_TOKEN (required for beta mode):"
        read -r -s PAYROLL_WORKER_TOKEN
        echo ""
    fi
fi

# Validate credentials
echo "🔑 Checking Google Cloud authentication..."
CURRENT_PROJECT=$(gcloud config get-value project 2>/dev/null || echo "")
if [ "$CURRENT_PROJECT" != "$GCP_PROJECT_ID" ]; then
    echo "⚠️ Current gcloud project is '$CURRENT_PROJECT', switching to '$GCP_PROJECT_ID'..."
    gcloud config set project "$GCP_PROJECT_ID"
fi

PROJECT_NUMBER=$(gcloud projects describe "$GCP_PROJECT_ID" --format="value(projectNumber)")
RUN_SA="$PROJECT_NUMBER-compute@developer.gserviceaccount.com"

upsert_secret() {
    local secret_name="$1"
    local secret_value="$2"
    echo "🤫 Configuring Secret Manager secret '$secret_name'..."
    if ! gcloud secrets describe "$secret_name" &>/dev/null; then
        gcloud secrets create "$secret_name" --replication-policy="automatic"
    fi
    printf '%s' "$secret_value" | gcloud secrets versions add "$secret_name" --data-file=- --quiet
    gcloud secrets add-iam-policy-binding "$secret_name" \
      --member="serviceAccount:$RUN_SA" \
      --role="roles/secretmanager.secretAccessor" \
      --quiet >/dev/null
}

IMAGE_TAG="$GCP_REGION-docker.pkg.dev/$GCP_PROJECT_ID/nexis-repo/payroll-worker:latest"

# 1. Build the Docker container (must run from monorepo root)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

# Ensure Artifact Registry repository exists
echo "📦 Ensuring Artifact Registry repository 'nexis-repo' exists in '$GCP_REGION'..."
gcloud artifacts repositories create nexis-repo \
  --repository-format=docker \
  --location="$GCP_REGION" \
  --description="Nexis Container Repository" \
  --quiet 2>/dev/null || echo "ℹ️ Repository 'nexis-repo' already exists or creation skipped."

echo "📦 Building Docker image from monorepo root: $ROOT_DIR"
docker build -t "$SERVICE_NAME:latest" -f "$ROOT_DIR/Dockerfile" "$ROOT_DIR"

echo "🏷️ Tagging image as $IMAGE_TAG..."
docker tag "$SERVICE_NAME:latest" "$IMAGE_TAG"

# Configure docker credential helper for Artifact Registry
echo "🐳 Authenticating Docker with Artifact Registry..."
gcloud auth configure-docker "$GCP_REGION-docker.pkg.dev" --quiet

echo "🚀 Pushing image to Artifact Registry..."
docker push "$IMAGE_TAG"

# Always store SUPABASE_SERVICE_ROLE_KEY in Secret Manager (never plaintext env vars)
upsert_secret "SUPABASE_SERVICE_ROLE_KEY" "$SUPABASE_SERVICE_ROLE_KEY"
SECRETS_ARG="SUPABASE_SERVICE_ROLE_KEY=SUPABASE_SERVICE_ROLE_KEY:latest"

if [ -n "$PAYROLL_WORKER_TOKEN" ]; then
    upsert_secret "PAYROLL_WORKER_TOKEN" "$PAYROLL_WORKER_TOKEN"
    SECRETS_ARG="${SECRETS_ARG},PAYROLL_WORKER_TOKEN=PAYROLL_WORKER_TOKEN:latest"
fi

if [ "$MODE" = "beta" ]; then
    echo "🌐 Deploying to Cloud Run in BETA mode (Direct POST + Bearer Token)..."
    gcloud run deploy "$SERVICE_NAME" \
      --image="$IMAGE_TAG" \
      --platform="managed" \
      --region="$GCP_REGION" \
      --memory="$MEMORY" \
      --timeout="$TIMEOUT" \
      --set-env-vars="NEXT_PUBLIC_SUPABASE_URL=$SUPABASE_URL" \
      --set-secrets="$SECRETS_ARG" \
      --allow-unauthenticated

    RUN_URL=$(gcloud run services describe "$SERVICE_NAME" --platform="managed" --region="$GCP_REGION" --format="value(status.url)")

    echo "🩺 Verifying /healthz on $RUN_URL..."
    if ! curl -fsS "$RUN_URL/healthz" >/dev/null; then
        echo "❌ Health check failed! Inspect Cloud Run logs:"
        echo "   gcloud run services logs read $SERVICE_NAME --region=$GCP_REGION --limit=50"
        exit 1
    fi
    echo "✅ /healthz returned 200 OK."

    echo "=========================================================="
    echo " ✅ Deployment Completed Successfully!"
    echo " Mode: BETA (Direct POST + Bearer Token)"
    echo " Cloud Run URL: $RUN_URL"
    echo "=========================================================="
    echo "👉 Action Required on Vercel:"
    echo "1. Set the following environment variables on Vercel:"
    echo "   PAYROLL_WORKER_URL   = $RUN_URL"
    if [ "$GENERATED_TOKEN" = "true" ]; then
        echo "   PAYROLL_WORKER_TOKEN = $PAYROLL_WORKER_TOKEN"
        echo "   (Save this token now — it was auto-generated and stored in Secret Manager.)"
    else
        echo "   PAYROLL_WORKER_TOKEN = <the matching token you supplied>"
    fi
    echo "2. Ensure the other 4 Cloud Tasks vars are UNSET (direct-POST fallback):"
    echo "   GCP_PROJECT_ID, GCP_REGION, CLOUD_TASKS_QUEUE, PAYROLL_WORKER_INVOKER_SA"
    echo "=========================================================="

else
    echo "🔒 Deploying to Cloud Run in PRODUCTION mode (Private OIDC)..."

    gcloud run deploy "$SERVICE_NAME" \
      --image="$IMAGE_TAG" \
      --platform="managed" \
      --region="$GCP_REGION" \
      --memory="$MEMORY" \
      --timeout="$TIMEOUT" \
      --set-env-vars="NEXT_PUBLIC_SUPABASE_URL=$SUPABASE_URL" \
      --set-secrets="$SECRETS_ARG" \
      --no-allow-unauthenticated

    RUN_URL=$(gcloud run services describe "$SERVICE_NAME" --platform="managed" --region="$GCP_REGION" --format="value(status.url)")

    # Create the invoker SA if it doesn't exist
    INVOKER_SA_NAME="payroll-enqueuer"
    INVOKER_SA_EMAIL="$INVOKER_SA_NAME@$GCP_PROJECT_ID.iam.gserviceaccount.com"
    echo "👥 Setting up invoker service account: $INVOKER_SA_EMAIL..."
    if ! gcloud iam service-accounts describe "$INVOKER_SA_EMAIL" &>/dev/null; then
        gcloud iam service-accounts create "$INVOKER_SA_NAME" \
          --display-name="Nexis Payroll Worker Invoker SA"
    fi

    # Bind run.invoker to the invoker SA
    echo "🔗 Binding run.invoker permission on $SERVICE_NAME..."
    gcloud run services add-iam-policy-binding "$SERVICE_NAME" \
      --platform="managed" \
      --region="$GCP_REGION" \
      --member="serviceAccount:$INVOKER_SA_EMAIL" \
      --role="roles/run.invoker" \
      --quiet

    # Create the Cloud Tasks Queue
    echo "📬 Creating Cloud Tasks queue '$QUEUE_NAME' in '$GCP_REGION'..."
    if ! gcloud tasks queues describe "$QUEUE_NAME" --location="$GCP_REGION" &>/dev/null; then
        gcloud tasks queues create "$QUEUE_NAME" --location="$GCP_REGION"
    fi

    echo "🩺 Verifying /healthz on $RUN_URL (via identity token)..."
    ID_TOKEN="$(gcloud auth print-identity-token 2>/dev/null || true)"
    if [ -n "$ID_TOKEN" ] && curl -fsS -H "Authorization: Bearer $ID_TOKEN" "$RUN_URL/healthz" >/dev/null; then
        echo "✅ /healthz returned 200 OK."
    else
        echo "⚠️ Skipped or failed authenticated /healthz probe (verify caller has roles/run.invoker or check logs):"
        echo "   gcloud run services logs read $SERVICE_NAME --region=$GCP_REGION --limit=50"
    fi

    echo "=========================================================="
    echo " ✅ Deployment Completed Successfully!"
    echo " Mode: PRODUCTION (Private OIDC)"
    echo " Cloud Run URL: $RUN_URL"
    echo " Invoker SA: $INVOKER_SA_EMAIL"
    echo " Cloud Tasks Queue: $QUEUE_NAME"
    echo "=========================================================="
    echo "👉 Action Required on Vercel:"
    echo "Set all 5 environment variables on Vercel:"
    echo "1. GCP_PROJECT_ID = $GCP_PROJECT_ID"
    echo "2. GCP_REGION = $GCP_REGION"
    echo "3. CLOUD_TASKS_QUEUE = $QUEUE_NAME"
    echo "4. PAYROLL_WORKER_URL = $RUN_URL"
    echo "5. PAYROLL_WORKER_INVOKER_SA = $INVOKER_SA_EMAIL"
    echo ""
    echo "⚠️ Note: Ensure your Vercel deployment credentials have permissions to:"
    echo " - cloudtasks.tasks.create (on queue $QUEUE_NAME)"
    echo " - iam.serviceAccounts.actAs (on service account $INVOKER_SA_EMAIL)"
    echo "=========================================================="
fi
