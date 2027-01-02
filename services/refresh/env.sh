# Shared by setup.sh and deploy.sh. No secrets here.
export CLOUDSDK_CORE_PROJECT=coffee-pocket-496808 CLOUDSDK_CORE_DISABLE_PROMPTS=1
REGION=asia-northeast1
JOB=cafe-refresh
REPO=jobs
BUCKET=coffee-pocket-496808-cafe-refresh
RUN_SA=cafe-refresh
SCHEDULER_SA=cafe-refresh-scheduler
SA_DOMAIN=$CLOUDSDK_CORE_PROJECT.iam.gserviceaccount.com
# 2nd, not 1st: Google resets the free Places quota at midnight Pacific time.
SCHEDULE="30 4 2 * *"
SUPABASE_URL=https://ztxehfpzmxzzhruitwso.supabase.co
