#!/usr/bin/env bash
# Manage the Fenix systemd service on a VPS over SSH.
# Usage: scripts/vps.sh <status|restart|stop|logs|logs:follow|deploy|harden|backup <file>|mcp-client ...>
# Connection details come from .env.deploy (see .env.deploy.sample).
set -euo pipefail

cd "$(dirname "$0")/.."

if [[ ! -f .env.deploy ]]; then
  echo "Missing .env.deploy - copy .env.deploy.sample and fill in your VPS details." >&2
  exit 1
fi
# shellcheck disable=SC1091
source .env.deploy

: "${VPS_HOST:?VPS_HOST is required}"
VPS_USER="${VPS_USER:-root}"
VPS_PORT="${VPS_PORT:-22}"
VPS_KEY="${VPS_KEY:-$HOME/.ssh/id_ed25519}"
VPS_PATH="${VPS_PATH:-/opt/fenix-bot}"
SERVICE="${VPS_SERVICE:-fenix-bot}"
SERVICE_USER="${VPS_SERVICE_USER:-fenix-bot}"

SSH_OPTS=(-p "$VPS_PORT" -i "$VPS_KEY")
TARGET="$VPS_USER@$VPS_HOST"
# The code, its packages and .env belong to root, so the service cannot change what it runs; it owns data/ only
OWN="chown -R root:$SERVICE_USER $VPS_PATH && chmod -R g+rX,g-w,o-rwx $VPS_PATH && chown root:root $VPS_PATH/.env && chmod 600 $VPS_PATH/.env && mkdir -p $VPS_PATH/data/agent && chown -R $SERVICE_USER:$SERVICE_USER $VPS_PATH/data && chmod -R u+rwX,go-rwx $VPS_PATH/data"
remote() { ssh "${SSH_OPTS[@]}" "$TARGET" "$1"; }

case "${1:-}" in
  status) remote "systemctl status $SERVICE" ;;
  restart) remote "systemctl restart $SERVICE && sleep 2 && systemctl status $SERVICE" ;;
  stop) remote "systemctl stop $SERVICE && echo stopped" ;;
  logs) remote "journalctl -u $SERVICE --no-pager -n 50" ;;
  logs:follow) remote "journalctl -u $SERVICE -f" ;;
  mcp-client)
    # Runs as the service user so data/mcp-clients.json keeps its owner. The token from
    # `create` goes to stdout only: npm run -s vps:mcp-client -- create grok > ~/.fenix_mcp_token_grok
    shift
    remote "cd $VPS_PATH && sudo -u $SERVICE_USER node scripts/mcp-client.js $(printf '%q ' "$@")"
    ;;
  deploy)
    # What is committed is what runs: the files of HEAD, plus the two git-ignored ones of this deployment
    if [[ -n "$(git status --porcelain)" ]]; then
      echo "Uncommitted changes; commit or stash them, then deploy." >&2
      git status --short >&2
      exit 1
    fi
    {
      git ls-files -- ':!tests' ':!.claude' ':!.slack'
      for f in fenix.config.json prompts/context.local.md; do [[ -f $f ]] && echo "$f"; done
    } | rsync -avz --files-from=- -e "ssh -p $VPS_PORT -i $VPS_KEY" ./ "$TARGET:$VPS_PATH/"
    # No package needs an install script, so none runs (as root)
    remote "cd $VPS_PATH && npm ci --omit=dev --ignore-scripts && $OWN && systemctl restart $SERVICE && sleep 2 && systemctl status $SERVICE"
    ;;
  harden)
    # Install deploy/hardening.conf, check it, restart; if the service does not stay up, take it out again
    DROPIN="/etc/systemd/system/$SERVICE.service.d"
    sed "s|@PATH@|$VPS_PATH|g" deploy/hardening.conf | remote "mkdir -p $DROPIN && cat > $DROPIN/hardening.conf"
    remote "$OWN && systemctl daemon-reload && systemctl restart $SERVICE && sleep 15 && if systemctl is-active --quiet $SERVICE && [ \$(systemctl show -p NRestarts --value $SERVICE) -eq 0 ]; then systemd-analyze security $SERVICE --no-pager | tail -1; else rm $DROPIN/hardening.conf && systemctl daemon-reload && systemctl restart $SERVICE && echo 'The service did not stay up; the limits were removed again.' >&2 && exit 1; fi"
    ;;
  backup)
    # data/ as a tar, only readable by you. Saved passwords in it are encrypted; keep FENIX_PASSWORD_KEY somewhere else
    FILE="${2:?Usage: $0 backup <file.tgz>}"
    [[ ! -e $FILE ]] || { echo "$FILE exists already." >&2; exit 1; }
    # The database is copied through SQLite (scripts/db-snapshot.js) and the live file left out, so the copy is whole
    SNAPSHOT=data/database-backup.sqlite
    (umask 077 && remote "cd $VPS_PATH && sudo -u $SERVICE_USER node scripts/db-snapshot.js $SNAPSHOT && tar -cz --exclude=data/agent --exclude=data/uploads --exclude='data/*.db' --exclude='data/*.db-wal' --exclude='data/*.db-shm' data; rc=\$?; rm -f $SNAPSHOT; exit \$rc" > "$FILE")
    tar -tzf "$FILE" > /dev/null && echo "Saved $FILE"
    ;;
  *)
    echo "Usage: $0 <status|restart|stop|logs|logs:follow|deploy|harden|backup <file>|mcp-client ...>" >&2
    exit 1
    ;;
esac
