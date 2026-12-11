#!/usr/bin/env bash
# External trigger for civireview's watch-core.yml.
#
# Reads the newest comments of the watched repository from a cron and dispatches
# civico-de/civireview's watch-core.yml when one of them carries the trigger. After
# each mention it re-dispatches every five minutes for RECHECK_MINUTES (default 90).
# After that it continues only while the last completed watcher reports waiting CI.
# While idle it checks every five minutes whether a watcher run dispatched elsewhere,
# such as an operator retry, reports waiting CI, and then resumes the rechecks.
# After a gap of more than ten minutes between two polls it dispatches once,
# since comments of the gap may lie beyond the 100 it reads.
#
# Config (~/.config/civireview-dispatch.env, chmod 600):
#   GH_DISPATCH_TOKEN="github_pat_..." # Fine-grained PAT: civico-de/civireview -> Actions: Read & write
#   # Optional:
#   # GH_READ_TOKEN="..."             # reads the watched repository; default GH_DISPATCH_TOKEN
#   # WATCH_REPO="civicrm/civicrm-core"
#   # TRIGGER="@civireview"
#   # BOT_LOGIN="civireview"          # its own comments never trigger
#   # WORKFLOW_REPO="civico-de/civireview"
#   # WORKFLOW_FILE="watch-core.yml"
#   # WORKFLOW_REF="main"
#   # RECHECK_MINUTES="90"
#
# Setup (once, on the cron host, creates the state dir before the first cron run):
#   mkdir -p ~/bin ~/.cache/civireview-cron
#   $HOME/bin/trigger-civireview.sh        # cold start
#
# Crontab (runs every minute, zero Actions runs when idle):
#   * * * * * $HOME/bin/trigger-civireview.sh 2>>"$HOME/.cache/civireview-cron/cron.log" >/dev/null

set -euo pipefail

ENV_FILE="${CIVIREVIEW_ENV_FILE:-$HOME/.config/civireview-dispatch.env}"
if [ -f "$ENV_FILE" ]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
fi

if [ -z "${GH_DISPATCH_TOKEN:-}" ]; then
  echo "Missing GH_DISPATCH_TOKEN in $ENV_FILE" >&2
  exit 1
fi

GH_READ_TOKEN="${GH_READ_TOKEN:-$GH_DISPATCH_TOKEN}"
WATCH_REPO="${WATCH_REPO:-civicrm/civicrm-core}"
TRIGGER="${TRIGGER:-@civireview}"
BOT_LOGIN="${BOT_LOGIN:-civireview}"
WORKFLOW_REPO="${WORKFLOW_REPO:-civico-de/civireview}"
WORKFLOW_FILE="${WORKFLOW_FILE:-watch-core.yml}"
WORKFLOW_REF="${WORKFLOW_REF:-main}"
RECHECK_MINUTES="${RECHECK_MINUTES:-90}"
GITHUB_API="${GITHUB_API:-https://api.github.com}"

STATE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/civireview-cron"
mkdir -p "$STATE_DIR"
exec 9>"$STATE_DIR/lock"
# Best-effort overlap guard; the in-progress-run check covers hosts without flock.
if command -v flock >/dev/null 2>&1; then
  flock -n 9 || exit 0
fi

NOW="${NOW_EPOCH:-$(date +%s)}" # test seam for deterministic window tests
LAST_POLL_FILE="$STATE_DIR/last-poll"
SEEN_FILE="$STATE_DIR/seen-comments"
ACTIVE_UNTIL_FILE="$STATE_DIR/active-until"
ENDED_RUN_FILE="$STATE_DIR/ended-run"

log() { echo "[$(date -u +%FT%TZ)] $*" >&2; }

# Cold start: begin watching from now, never from historical comments.
if [ ! -f "$LAST_POLL_FILE" ]; then
  echo "$NOW" > "$LAST_POLL_FILE"
  : > "$SEEN_FILE"
  echo 0 > "$ACTIVE_UNTIL_FILE"
  log "cold start: watching $WATCH_REPO from $(date -u -d "@$NOW" +%FT%TZ 2>/dev/null || echo "$NOW")"
  exit 0
fi

# Re-poll a 5-minute overlap and deduplicate by (comment, updated_at) pairs, so
# clock skew between this host and GitHub can never hide a mention.
OVERLAP=300
LAST_POLL="$(cat "$LAST_POLL_FILE")"
touch "$SEEN_FILE"
SINCE_ISO="$(python3 -c 'import sys,time;print(time.strftime("%Y-%m-%dT%H:%M:%SZ",time.gmtime(int(sys.argv[1]))))' \
  "$((LAST_POLL - OVERLAP))")"

# Conversation comments and inline review comments are two lists.
for kind in issues pulls; do
  curl -fsSg --max-time 30 \
    -H "Authorization: Bearer $GH_READ_TOKEN" \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    -o "$STATE_DIR/comments-$kind.json" \
    "$GITHUB_API/repos/$WATCH_REPO/$kind/comments?since=$SINCE_ISO&sort=created&direction=desc&per_page=100"
done

NEW="$(python3 - "$SEEN_FILE" "$TRIGGER" "$BOT_LOGIN" "$STATE_DIR/comments-issues.json" "$STATE_DIR/comments-pulls.json" <<'PY'
import json, sys
seen_path, trigger, bot = sys.argv[1], sys.argv[2].lower(), sys.argv[3].lower()
with open(seen_path) as f:
    seen = {tuple(l.split()) for l in f if l.strip()}
new = 0
for path in sys.argv[4:]:
    with open(path) as f:
        items = json.load(f)
    for it in items:
        if trigger not in (it.get("body") or "").lower():
            continue
        # Only pull requests are reviewed, and reviews from the bot quote the trigger.
        if "/pull/" not in it.get("html_url", ""):
            continue
        if ((it.get("user") or {}).get("login") or "").lower() == bot:
            continue
        pair = (str(it["id"]), it["updated_at"])
        if pair not in seen:
            new = 1
        seen.add(pair)
with open(seen_path, "w") as f:
    for pair in sorted(seen, key=lambda p: p[1])[-500:]:
        f.write("%s %s\n" % pair)
print(new)
PY
)"
echo "$NOW" > "$LAST_POLL_FILE"

ACTIVE_UNTIL="$(cat "$ACTIVE_UNTIL_FILE" 2>/dev/null || echo 0)"
should_dispatch=0
check_queue=0
if [ "$NEW" = "1" ]; then
  ACTIVE_UNTIL=$((NOW + RECHECK_MINUTES * 60))
  echo "$ACTIVE_UNTIL" > "$ACTIVE_UNTIL_FILE"
  should_dispatch=1
  log "new mention detected"
elif [ $((NOW - LAST_POLL)) -gt 600 ]; then
  should_dispatch=1
  log "poll gap of $((NOW - LAST_POLL))s, dispatching once"
elif [ $(( (NOW / 60) % 5 )) -eq 0 ]; then
  should_dispatch=1
  if [ "$ACTIVE_UNTIL" -eq 0 ]; then
    check_queue=1
  else
    if [ "$NOW" -ge "$ACTIVE_UNTIL" ]; then
      check_queue=1
    fi
    log "wait-for-ci recheck slot"
  fi
fi

if [ "$should_dispatch" -ne 1 ]; then
  exit 0
fi

API="$GITHUB_API/repos/$WORKFLOW_REPO/actions/workflows/$WORKFLOW_FILE"
DISPATCH_HDR=(
  -H "Authorization: Bearer $GH_DISPATCH_TOKEN"
  -H "Accept: application/vnd.github+json"
  -H "X-GitHub-Api-Version: 2022-11-28"
)

curl -fsSg --max-time 30 "${DISPATCH_HDR[@]}" \
  -o "$STATE_DIR/runs.json" \
  "$API/runs?per_page=5"

ACTIVE_RUN="$(python3 - "$STATE_DIR/runs.json" <<'PY'
import json, sys
with open(sys.argv[1]) as f:
    data = json.load(f)
active = any(
    r.get("status") in ("in_progress", "queued", "waiting", "pending", "requested")
    for r in data.get("workflow_runs", [])
)
print("1" if active else "0")
PY
)"
if [ "$ACTIVE_RUN" = "1" ]; then
  log "workflow already queued or running, skipping dispatch"
  exit 0
fi

if [ "$check_queue" = "1" ]; then
  # The scheduled workflow can be disabled. Inspect the dispatched watcher on this branch.
  curl -fsSg --max-time 30 "${DISPATCH_HDR[@]}" --get \
    --data-urlencode "branch=$WORKFLOW_REF" --data-urlencode "event=workflow_dispatch" \
    --data-urlencode "per_page=1" -o "$STATE_DIR/latest.json" "$API/runs"
  latest_id="$(python3 -c 'import json,sys;r=json.load(open(sys.argv[1]))["workflow_runs"];print(r[0]["id"] if r else "")' "$STATE_DIR/latest.json")"
  if [ "$ACTIVE_UNTIL" -eq 0 ] && [ "$latest_id" = "$(cat "$ENDED_RUN_FILE" 2>/dev/null)" ]; then
    exit 0
  fi
  run_id="$(python3 - "$STATE_DIR/latest.json" "$((ACTIVE_UNTIL - RECHECK_MINUTES * 60))" <<'PYRUN'
import datetime, json, sys
with open(sys.argv[1]) as f:
    runs = json.load(f)["workflow_runs"]
if runs:
    run = runs[0]
    if run["status"] != "completed":
        print("active")
    elif run["conclusion"] == "success" and datetime.datetime.fromisoformat(
        run["created_at"].replace("Z", "+00:00")
    ).timestamp() >= int(sys.argv[2]):
        print(int(run["id"]))
PYRUN
)"
  if [ "$run_id" = "active" ]; then exit 0; fi
  waiting=0
  if [ -n "$run_id" ]; then
    curl -fsSg --max-time 30 "${DISPATCH_HDR[@]}" -o "$STATE_DIR/jobs.json" \
      "$GITHUB_API/repos/$WORKFLOW_REPO/actions/runs/$run_id/jobs?per_page=100"
    waiting="$(python3 - "$STATE_DIR/jobs.json" <<'PYJOBS'
import json, sys
with open(sys.argv[1]) as f:
    jobs = json.load(f)["jobs"]
markers = [s["name"] for job in jobs if job["conclusion"] == "success"
           for s in job.get("steps", []) if s["conclusion"] == "success"
           and s["name"] in ("Waiting for CI", "CI queue drained")]
print(int(markers == ["Waiting for CI"]))
PYJOBS
)"
  fi
  if [ "$waiting" = "0" ]; then
    echo 0 > "$ACTIVE_UNTIL_FILE"
    echo "$latest_id" > "$ENDED_RUN_FILE"
    if [ "$ACTIVE_UNTIL" -gt 0 ]; then log "watcher has no confirmed waiting CI, ending rechecks"; fi
    exit 0
  fi
  if [ "$ACTIVE_UNTIL" -eq 0 ]; then log "watcher run $run_id reports waiting CI, resuming rechecks"; fi
fi

curl -fsSg --max-time 30 -o /dev/null -X POST "${DISPATCH_HDR[@]}" "$API/dispatches" \
  -d "{\"ref\":\"$WORKFLOW_REF\",\"inputs\":{\"dry_run\":false}}"
log "dispatched $WORKFLOW_REPO/$WORKFLOW_FILE@$WORKFLOW_REF"
