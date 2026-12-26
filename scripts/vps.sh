#!/usr/bin/env bash
# Manage the Fenix systemd service on a VPS over SSH.
# Usage: scripts/vps.sh <status|restart|stop|logs|logs:follow|deploy|harden|backup <file>|mcp-client ...|gitlab-webhook|user-token>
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
# Put a secret from stdin in the server's .env, in place of the old one, and restart Fenix: save_secret <NAME> <prefix it must have>
save_secret() {
  remote "umask 077 && cd $VPS_PATH && read -r value && case \"\$value\" in $2?*) ;; *) exit 1 ;; esac && awk '!/^$1=/' .env > .env.new && printf '$1=%s\n' \"\$value\" >> .env.new && mv .env.new .env && systemctl restart $SERVICE && sleep 5 && systemctl is-active $SERVICE"
}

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
  gitlab-webhook)
    # Give GitLab's webhook and Fenix a new signing token, creating the webhook if there is none; run again to replace
    # the token. It goes from here to both through pipes: never shown, saved here, or put in a command line.
    # Needs glab, signed in to that GitLab as a maintainer of the project.
    read -r GITLAB_HOST PROJECT HOOK_URL < <(node --input-type=module -e '
      const { config } = await import("./config.js");
      const { url, project } = config.gitlab;
      if (!url || !project || !config.mcp.publicUrl) throw new Error("gitlab.url, gitlab.project and mcp.publicUrl must be set");
      console.log(new URL(url).host, encodeURIComponent(project), new URL("/webhooks/gitlab", config.mcp.publicUrl).href);')
    : "${HOOK_URL:?Could not read the config}"
    export GITLAB_HOST
    HOOKS="projects/$PROJECT/hooks"
    api() { glab api "$@" -H "Content-Type: application/json" --input -; }
    hook_id() { HOOK_URL="$HOOK_URL" node -e '
      const all = [JSON.parse(require("fs").readFileSync(0, "utf8"))].flat();
      console.log(all.find((h) => h.url === process.env.HOOK_URL)?.id ?? "")'; }
    ID="$(glab api "$HOOKS?per_page=100" | hook_id)"
    # No events until Fenix has the token: GitLab pauses a webhook whose deliveries keep being refused
    [[ -n $ID ]] || ID="$(printf '{"url":"%s","name":"Fenix","push_events":false}' "$HOOK_URL" | api -X POST "$HOOKS" | hook_id)"
    : "${ID:?GitLab did not create the webhook}"
    TOKEN="whsec_$(openssl rand -base64 32)"
    echo "1/3 Saving the token on the server and restarting $SERVICE"
    printf '%s\n' "$TOKEN" | save_secret GITLAB_WEBHOOK_TOKEN whsec_
    echo "2/3 Giving webhook $ID the token and turning pipeline events on"
    printf '{"url":"%s","signing_token":"%s","pipeline_events":true,"push_events":false,"enable_ssl_verification":true}' "$HOOK_URL" "$TOKEN" |
      api -X PUT "$HOOKS/$ID" > /dev/null
    echo "3/3 Asking GitLab for a test delivery"
    glab api -X POST "$HOOKS/$ID/test/pipeline_events" > /dev/null
    STATUS="$(glab api "$HOOKS/$ID/events?per_page=1" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8"))[0]?.response_status')"
    echo "Fenix answered $STATUS (200: it works, 401: the tokens differ, 404: Fenix has no token)"
    [[ $STATUS == 200 ]]
    ;;
  user-token)
    # Give Fenix an owner's Slack user token. It is typed or pasted unseen, checked with Slack, and goes to the server
    # through a pipe: never shown, saved here, or put in a command line.
    read -rsp "Paste the User OAuth Token (xoxp-...), it stays hidden, and press Enter: " TOKEN
    echo
    [[ $TOKEN == xoxp-* ]] || { echo "That is not a user token: it starts with xoxp-. Nothing was changed." >&2; exit 1; }
    REPLY="$(printf 'Authorization: Bearer %s' "$TOKEN" | curl -sS -m 20 -D - -H @- https://slack.com/api/auth.test)"
    grep -q '"ok":true' <<< "$REPLY" || { echo "Slack does not accept that token. Nothing was changed." >&2; exit 1; }
    grep -qiE '^x-oauth-scopes:.*users\.profile:write' <<< "$REPLY" ||
      { echo "The token lacks users.profile:write: add it under User Token Scopes, reinstall the app, and copy the token again. Nothing was changed." >&2; exit 1; }
    echo "Slack accepts the token. Saving it on the server and restarting $SERVICE"
    printf '%s\n' "$TOKEN" | save_secret SLACK_USER_TOKEN xoxp-
    ;;
  deploy)
    # What is committed is what runs: the files of HEAD, plus the two git-ignored ones of this deployment
    if [[ -n "$(git status --porcelain)" ]]; then
      echo "Uncommitted changes; commit or stash them, then deploy." >&2
      git status --short >&2
      exit 1
    fi
    # Nothing goes out that fails the checks, or with settings Fenix would refuse to start with
    npm run verify
    node --input-type=module -e 'await import("./config.js")'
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
    echo "Usage: $0 <status|restart|stop|logs|logs:follow|deploy|harden|backup <file>|mcp-client ...|gitlab-webhook|user-token>" >&2
    exit 1
    ;;
esac
