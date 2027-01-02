#!/usr/bin/env bash
# One-time cloud setup for the monthly refresh. Safe to re-run.
# Secrets are read from ./.env and piped straight into Secret Manager.
set -euo pipefail
cd "$(dirname "$0")/../.."
source services/refresh/env.sh

gcloud services enable run.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com iam.googleapis.com

# --- private bucket: backups (user data), reports, lock ---------------------
gcloud storage buckets describe "gs://$BUCKET" >/dev/null 2>&1 ||
  gcloud storage buckets create "gs://$BUCKET" --location="$REGION" \
    --uniform-bucket-level-access --public-access-prevention
gcloud storage buckets update "gs://$BUCKET" --lifecycle-file=services/refresh/lifecycle.json

# --- image registry: keep only the two newest images --------------------------
gcloud artifacts repositories describe "$REPO" --location="$REGION" >/dev/null 2>&1 ||
  gcloud artifacts repositories create "$REPO" --location="$REGION" --repository-format=docker
gcloud artifacts repositories set-cleanup-policies "$REPO" --location="$REGION" \
  --policy=services/refresh/image-cleanup.json --no-dry-run

# --- identities ---------------------------------------------------------------
for sa in "$RUN_SA" "$SCHEDULER_SA"; do
  gcloud iam service-accounts describe "$sa@$SA_DOMAIN" >/dev/null 2>&1 ||
    gcloud iam service-accounts create "$sa"
done
sleep 10 # new accounts take a moment to be usable in policies
# backups/: may add, cannot read, overwrite or delete.
grant() {
  gcloud storage buckets add-iam-policy-binding "gs://$BUCKET" --member="serviceAccount:$RUN_SA@$SA_DOMAIN" \
    --role="$1" --condition="title=$2,expression=$3" >/dev/null
}
O="projects/_/buckets/$BUCKET/objects"
grant roles/storage.objectCreator backups-create "resource.name.startsWith('$O/backups/')"
grant roles/storage.objectUser state-and-reports \
  "resource.name.startsWith('$O/state/') || resource.name.startsWith('$O/reports/')"

# --- secrets ------------------------------------------------------------------
put_secret() { # name, .env key
  gcloud secrets describe "$1" >/dev/null 2>&1 || {
    gcloud secrets create "$1" --replication-policy=automatic
    grep "^$2=" .env | cut -d= -f2- | tr -d '"\r\n' | gcloud secrets versions add "$1" --data-file=-
  }
  gcloud secrets add-iam-policy-binding "$1" --member="serviceAccount:$RUN_SA@$SA_DOMAIN" \
    --role=roles/secretmanager.secretAccessor >/dev/null
}
put_secret supabase-service-role-key SUPABASE_SERVICE_ROLE_KEY
put_secret google-places-api-key GOOGLE_PLACES_API_KEY

# --- job (created by deploy.sh) → schedule ------------------------------------
services/refresh/deploy.sh
gcloud run jobs add-iam-policy-binding "$JOB" --region="$REGION" \
  --member="serviceAccount:$SCHEDULER_SA@$SA_DOMAIN" --role=roles/run.invoker >/dev/null
gcloud scheduler jobs describe "$JOB" --location="$REGION" >/dev/null 2>&1 ||
  gcloud scheduler jobs create http "$JOB" --location="$REGION" --schedule="$SCHEDULE" --time-zone=Asia/Taipei \
    --description="每月更新咖啡廳資料，啟動 Cloud Run Job $JOB" \
    --uri="https://run.googleapis.com/v2/projects/$CLOUDSDK_CORE_PROJECT/locations/$REGION/jobs/$JOB:run" \
    --http-method=POST --oauth-service-account-email="$SCHEDULER_SA@$SA_DOMAIN" \
    --max-retry-attempts=2 --min-backoff=60s --attempt-deadline=60s
