#!/usr/bin/env bash
# Nightly backup for the Ubuntu VPS (PM2 setup, README section 7, step 10).
#
#  1. Integrity-checked copy of the database and photos on the server
#     (scripts/backup.js, newest 14 kept in /var/lib/chickit-backups).
#  2. Product photos copied to the S3 bucket under chickit-uploads/.
#     Litestream already streams the database itself; photos are plain files.
#
# Run from the chickit user's crontab:
#   30 2 * * * /home/chickit/app/deploy/backup-offsite.sh >> /home/chickit/backup.log 2>&1
# Needs the AWS CLI (sudo snap install aws-cli --classic) and LITESTREAM_BUCKET
# in .env. Uses the LITESTREAM_* keys if set, otherwise the EC2 instance role.
set -euo pipefail

APP_DIR="${APP_DIR:-/home/chickit/app}"
BACKUP_DIR="${BACKUP_DIR:-/var/lib/chickit-backups}"
ENV_FILE="$APP_DIR/.env"

# Read one value from .env without executing it (values may contain spaces).
env_value() {
  grep -E "^$1=" "$ENV_FILE" | tail -n 1 | cut -d= -f2- | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"
}

echo "$(date -Is) backup started"
cd "$APP_DIR"
/usr/bin/node --env-file="$ENV_FILE" scripts/backup.js "$BACKUP_DIR"

BUCKET="$(env_value LITESTREAM_BUCKET)"
DATA_DIR="$(env_value DATA_DIR)"
DATA_DIR="${DATA_DIR:-/var/lib/chickit}"
if [ -z "$BUCKET" ]; then
  echo "$(date -Is) LITESTREAM_BUCKET is empty in .env: photos NOT copied off the server" >&2
  exit 1
fi

KEY_ID="$(env_value LITESTREAM_ACCESS_KEY_ID)"
SECRET="$(env_value LITESTREAM_SECRET_ACCESS_KEY)"
REGION="$(env_value LITESTREAM_REGION)"
ENDPOINT="$(env_value LITESTREAM_ENDPOINT)"
if [ -n "$KEY_ID" ]; then
  export AWS_ACCESS_KEY_ID="$KEY_ID" AWS_SECRET_ACCESS_KEY="$SECRET"
fi
if [ -n "$REGION" ] && [ "$REGION" != "auto" ]; then
  export AWS_DEFAULT_REGION="$REGION"
fi
EXTRA=()
if [ -n "$ENDPOINT" ]; then EXTRA+=(--endpoint-url "$ENDPOINT"); fi

# No --delete: a photo removed in the admin panel stays in the bucket, so a
# mistake can be undone. Photos are small; this costs a few paise a month.
aws s3 sync "$DATA_DIR/uploads" "s3://$BUCKET/chickit-uploads" --only-show-errors "${EXTRA[@]}"
echo "$(date -Is) backup finished: database copy in $BACKUP_DIR, photos in s3://$BUCKET/chickit-uploads"
