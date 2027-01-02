#!/usr/bin/env bash
# Build the job image from the current checkout and point the job at it.
set -euo pipefail
cd "$(dirname "$0")/../.."
source services/refresh/env.sh
[ -f data/doorplate/tainan.csv ] || { echo "缺 data/doorplate/tainan.csv，見 docs/data-pipeline.md"; exit 1; }

IMAGE="$REGION-docker.pkg.dev/$CLOUDSDK_CORE_PROJECT/$REPO/$JOB:$(git rev-parse --short HEAD)"
DOCKER_HOST="$(docker context inspect --format '{{.Endpoints.docker.Host}}')"; export DOCKER_HOST
DOCKER_CONFIG="$(mktemp -d)"; export DOCKER_CONFIG # don't touch the user's docker login
trap 'rm -rf "$DOCKER_CONFIG"' EXIT
ln -s "$HOME/.docker/cli-plugins" "$DOCKER_CONFIG/cli-plugins" 2>/dev/null || true
gcloud auth print-access-token | docker login -u oauth2accesstoken --password-stdin "https://$REGION-docker.pkg.dev" >/dev/null
docker build --platform linux/amd64 --provenance=false -f services/refresh/Dockerfile -t "$IMAGE" .
docker push -q "$IMAGE"

gcloud run jobs deploy "$JOB" --region="$REGION" --image="$IMAGE" --args=--apply \
  --service-account="$RUN_SA@$SA_DOMAIN" --tasks=1 --parallelism=1 --max-retries=0 \
  --task-timeout=20m --cpu=1 --memory=2Gi \
  --set-env-vars="SUPABASE_URL=$SUPABASE_URL,REFRESH_BUCKET=$BUCKET" \
  --set-secrets="SUPABASE_SERVICE_ROLE_KEY=supabase-service-role-key:latest,GOOGLE_PLACES_API_KEY=google-places-api-key:latest"
