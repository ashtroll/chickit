#!/usr/bin/env bash
# Set settings in the server's .env without it showing on screen:
#   npm run set-secret -- RAZORPAY_KEY_ID RAZORPAY_KEY_SECRET RAZORPAY_WEBHOOK_SECRET
#
# Each value is typed (or pasted) here, hidden, and sent over SSH. On the
# server: the .env is backed up, the lines are replaced (or added), the app is
# restarted once and /health checked. If the app does not come up with the new
# values, the old .env is put back and the app restarted.
#
# Uses the same settings as deploy.sh: DEPLOY_HOST, DEPLOY_USER, DEPLOY_KEY.
set -euo pipefail

if [ $# -eq 0 ]; then
  echo "Give the setting names, e.g.  npm run set-secret -- RAZORPAY_KEY_ID RAZORPAY_KEY_SECRET" >&2
  exit 1
fi
for NAME in "$@"; do
  if ! [[ "$NAME" =~ ^[A-Z][A-Z0-9_]*$ ]]; then echo "Not a setting name: $NAME" >&2; exit 1; fi
done

HOST="${DEPLOY_HOST:-chickit.app}"
USER_NAME="${DEPLOY_USER:-ubuntu}"
KEY="${DEPLOY_KEY:-$HOME/.ssh/chickit-key.pem}"

PAIRS=""
for NAME in "$@"; do
  read -rsp "Paste the value for $NAME (it stays hidden), then press Enter: " VALUE
  echo
  VALUE="${VALUE%$'\r'}"
  if [ -z "$VALUE" ]; then echo "Nothing entered for $NAME. Nothing changed." >&2; exit 1; fi
  PAIRS="$PAIRS$NAME=$(printf '%s' "$VALUE" | base64 | tr -d '\n') "
  unset VALUE
done

echo "== Saving $* on $HOST"
{
  printf 'PAIRS=%q\n' "$PAIRS"
  cat <<'REMOTE'
set -euo pipefail
ENV=/home/chickit/app/.env
BACKUP="$ENV.bak-$(date +%Y%m%d-%H%M%S)"
cp -p "$ENV" "$BACKUP"
PAIRS="$PAIRS" python3 - "$ENV" <<'PY'
import base64, os, sys
path = sys.argv[1]
lines = open(path, encoding='utf-8').read().splitlines()
for pair in os.environ['PAIRS'].split():
    name, b64 = pair.split('=', 1)
    value = base64.b64decode(b64).decode()
    out, found = [], False
    for line in lines:
        if line.split('=', 1)[0].strip() == name and not line.lstrip().startswith('#'):
            if not found:
                out.append(f'{name}={value}')
            found = True
        else:
            out.append(line)
    if not found:
        out.append(f'{name}={value}')
    lines = out
    print(f'   {name}: ' + ('replaced the old value.' if found else 'added (it was not set before).'))
open(path, 'w', encoding='utf-8').write('\n'.join(lines) + '\n')
PY
healthy() {
  for _ in $(seq 1 20); do
    curl -fs http://127.0.0.1:3000/health >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}
sudo -iu chickit pm2 restart chickit --update-env >/dev/null
if healthy; then
  echo "   App restarted with the new value. (Old settings saved as $(basename "$BACKUP").)"
else
  echo "   The app did not start with this value. Putting the old settings back." >&2
  sudo -iu chickit pm2 logs chickit --lines 15 --nostream 2>&1 | grep -iE "error|must|required" >&2 || true
  cp -p "$BACKUP" "$ENV"
  sudo -iu chickit pm2 restart chickit --update-env >/dev/null
  healthy && echo "   Old settings are running again." >&2
  exit 1
fi
REMOTE
} | ssh -i "$KEY" -o BatchMode=yes "$USER_NAME@$HOST" "sudo bash -s"
