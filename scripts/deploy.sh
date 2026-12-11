#!/usr/bin/env bash
# Put the current branch live on the server: npm run deploy
#
# 1. Refuses if there are uncommitted changes (only committed work goes live).
# 2. Runs the tests; stops if any fail.
# 3. Pushes the branch to GitHub.
# 4. On the server: backs up the database, fetches the branch, installs packages only if they changed,
#    restarts the app and checks /health. If the new version does not come up,
#    it switches back to the previous version and restarts that.
#
# Settings (environment variables, all optional):
#   DEPLOY_HOST  server address            default chickit.app
#   DEPLOY_USER  SSH user with sudo        default ubuntu
#   DEPLOY_KEY   SSH private key           default ~/.ssh/chickit-key.pem
#   SKIP_TESTS=1 skip step 2 (not recommended)
set -euo pipefail

HOST="${DEPLOY_HOST:-chickit.app}"
USER_NAME="${DEPLOY_USER:-ubuntu}"
KEY="${DEPLOY_KEY:-$HOME/.ssh/chickit-key.pem}"

cd "$(dirname "$0")/.."

if [ -n "$(git status --porcelain)" ]; then
  echo "Uncommitted changes. Commit them first, then deploy." >&2
  git status --short >&2
  exit 1
fi

BRANCH="$(git rev-parse --abbrev-ref HEAD)"
COMMIT="$(git rev-parse --short HEAD)"
case "$BRANCH" in *[!A-Za-z0-9._/-]*|HEAD) echo "Unexpected branch name: $BRANCH" >&2; exit 1;; esac

if [ "${SKIP_TESTS:-0}" != 1 ]; then
  echo "== Running tests"
  npm test --silent >/dev/null 2>&1 || { echo "Tests failed. Run npm test to see why. Nothing was deployed." >&2; exit 1; }
fi

echo "== Pushing $BRANCH ($COMMIT) to GitHub"
git push -q origin "HEAD:refs/heads/$BRANCH"

echo "== Updating the server"
ssh -i "$KEY" -o BatchMode=yes "$USER_NAME@$HOST" "sudo bash -s -- '$BRANCH'" <<'REMOTE'
set -euo pipefail
BRANCH="$1"
APP=/home/chickit/app
as_app() { sudo -u chickit -H "$@"; }
cd "$APP"

echo "   Backing up the database first"
sudo -iu chickit bash -c "cd $APP && npm run backup --silent" >/dev/null

OLD="$(as_app git rev-parse HEAD)"
as_app git fetch -q origin "$BRANCH"
as_app git checkout -q -B "$BRANCH" "origin/$BRANCH"
NEW="$(as_app git rev-parse HEAD)"
echo "   $(as_app git log --oneline -1)"

install_if_changed() {
  if ! as_app git diff --quiet "$1" "$2" -- package.json package-lock.json; then
    echo "   Packages changed: installing"
    as_app npm ci --omit=dev --silent
  fi
}
healthy() {
  for _ in $(seq 1 20); do
    curl -fs http://127.0.0.1:3000/health >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}

install_if_changed "$OLD" "$NEW"
sudo -iu chickit pm2 restart chickit --update-env >/dev/null

if healthy; then
  sudo -iu chickit pm2 save >/dev/null
  echo "   App is up."
else
  echo "   New version did not start. Going back to ${OLD:0:7}." >&2
  sudo -iu chickit pm2 logs chickit --lines 20 --nostream >&2 || true
  as_app git checkout -q --detach "$OLD"
  install_if_changed "$NEW" "$OLD"
  sudo -iu chickit pm2 restart chickit --update-env >/dev/null
  healthy && echo "   Previous version is running again." >&2
  exit 1
fi
REMOTE

if curl -fs "https://$HOST/health" >/dev/null; then
  echo "== Live: https://$HOST ($BRANCH, $COMMIT)"
else
  echo "Server updated, but https://$HOST/health did not answer. Check Nginx." >&2
  exit 1
fi
