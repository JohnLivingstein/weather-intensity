#!/usr/bin/env bash
# Copies MDOT Mi Drive to the `data` branch again and again (.github/workflows/roads.yml).
#   LOOP_MINUTES      how long to keep going; empty = 330 from November to April, else one copy
#   INTERVAL_SECONDS  time between the starts of two copies (default 600)
#   PUSH_URL          git remote to push to
# One failed copy doesn't stop the loop. The exit code is 1 only if every copy failed.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
interval=${INTERVAL_SECONDS:-600}
minutes=${LOOP_MINUTES:-}
if [ -z "$minutes" ]; then
  case $(TZ=America/Detroit date +%m) in 11|12|01|02|03|04) minutes=330 ;; *) minutes=0 ;; esac
fi

copy() (
  set -e
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  cd "$dir"
  timeout 90 node "$here/fetch-roads.mjs" roads.json
  # A fresh one-commit repository each time, so the data branch's history never grows.
  git init -q -b data
  git config user.name "github-actions[bot]"
  git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
  git add roads.json
  git commit -q -m "Road data $(date -u +%Y-%m-%dT%H:%MZ)"
  timeout 60 git push -q -f "$PUSH_URL" data
)

end=$((SECONDS + minutes * 60)); next=$SECONDS; good=0; bad=0
while :; do
  copy; status=$?   # not "if copy": that would switch off set -e inside it
  if [ $status -eq 0 ]; then good=$((good + 1)); else bad=$((bad + 1)); echo "::warning::Road copy failed at $(date -u +%H:%MZ)"; fi
  next=$((next + interval))
  [ $next -ge $end ] && break
  if [ $next -gt $SECONDS ]; then sleep $((next - SECONDS)); else next=$SECONDS; fi
done
echo "$good copies published, $bad failed"
# Hold the last interval too, so the next run's first copy comes on time.
if [ "$minutes" -gt 0 ] && [ $end -gt $SECONDS ]; then sleep $((end - SECONDS)); fi
[ $good -gt 0 ]
