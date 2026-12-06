#!/bin/bash
# Host side of deploy/66/deploy.sh; runs on 66 for a target LocalQA stack.
#   LQA66_STACK=test|next remote.sh [--stack test|next] <tag> "<services>" <force 0|1>
# Builds the services for releases/<tag> in parallel (images :<tag>), then swaps
# them in: refuse while jobs run, pg_dump backup, keep :before-<tag>, migrate,
# restart, wait until healthy, roll back on failure, record it in README.txt.
set -euo pipefail
say() { echo "$(date +%T) $*"; }
fail() { say "$*"; echo "DEPLOY-FAILED $(date +%T)"; exit "${2:-1}"; }

STACK=${LQA66_STACK:-}
while [ "$#" -gt 0 ]; do
  case "$1" in
    --stack)
      [ "$#" -ge 2 ] || fail "--stack requires a value (test|next)" 2
      STACK=$2
      shift 2
      ;;
    --stack=*)
      STACK=${1#--stack=}
      shift
      ;;
    *) break ;;
  esac
done

if [ -z "$STACK" ]; then
  case "$PWD/" in
    /data/localqa-next/*)
      fail "LQA66_STACK is unset inside $PWD; set LQA66_STACK=next explicitly" 2
      ;;
  esac
  STACK=test
fi

case "$STACK" in
  test)
    STACK_PROJECT=localqa-test
    GATEWAY_PORT=8390
    ;;
  next)
    STACK_PROJECT=localqa-next
    GATEWAY_PORT=8490
    ;;
  *)
    fail "invalid LQA66_STACK '$STACK': expected 'test' or 'next'" 2
    ;;
esac
export LQA66_STACK="$STACK"
# Defend against /etc/profile.d/docker.sh exporting COMPOSE_PROJECT_NAME=sscra.
export COMPOSE_PROJECT_NAME="$STACK_PROJECT"

[ "$#" -ge 2 ] || fail "usage: remote.sh [--stack test|next] <tag> \"<services>\" [force 0|1]" 2
TAG=$1
read -r -a SVCS <<< "$2"
FORCE=${3:-0}
[ -n "${SVCS[0]+x}" ] || fail "no services specified" 2
for s in "${SVCS[@]}"; do
  case "$s" in
    api|orchestrator|worker|web) ;;
    *) fail "unknown service: $s" 2 ;;
  esac
done

ROOT=/data/$STACK_PROJECT
REL=releases/$TAG
cd "$ROOT"
[ -f "$REL/.deployment-revision" ] || fail "missing $REL in $ROOT"
PREV=$(readlink src || true)
psql_() { docker exec "${STACK_PROJECT}-postgres-1" psql -U localqa -d localqa -Atc "$1" | tr -d '[:space:]'; }
say "stack $STACK ($STACK_PROJECT, port $GATEWAY_PORT), release $REL, services: ${SVCS[*]}"

# 1. Build in parallel. Stop our builds if the host runs low on memory.
pids=()
for s in "${SVCS[@]}"; do
  if docker image inspect "${STACK_PROJECT}-$s:$TAG" >/dev/null 2>&1; then
    say "image ${STACK_PROJECT}-$s:$TAG exists; reusing it"
    continue
  fi
  say "build $s (${STACK_PROJECT}-$s:$TAG)"
  (cd "$REL" && DOCKER_BUILDKIT=0 docker build -f "deploy/images/$s.Dockerfile" \
    --build-arg NPM_REGISTRY=https://registry.npmmirror.com \
    -t "${STACK_PROJECT}-$s:$TAG" .) > "deploy-logs/$TAG-$s.build.log" 2>&1 &
  pids+=("$!:$s")
done
(
  n=0
  while sleep 3; do
    avail=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
    n=$((n + 1))
    [ $((n % 10)) = 0 ] && say "memory available ${avail}M"
    if [ "$avail" -lt 1500 ]; then
      say "LOW MEMORY (${avail}M available); stopping the builds"
      pkill -f -- "-t ${STACK_PROJECT}-[a-z]*:$TAG" || true
      exit 0
    fi
  done
) &
watcher=$!
failed=0
# ${a[@]+...}: bash 4.2 on this host treats an empty array as unset under -u.
for p in ${pids[@]+"${pids[@]}"}; do
  if wait "${p%%:*}"; then
    say "built ${p#*:}"
  else
    say "BUILD FAILED ${p#*:}; last lines of deploy-logs/$TAG-${p#*:}.build.log:"
    tail -n 25 "deploy-logs/$TAG-${p#*:}.build.log" || true
    failed=1
  fi
done
{ kill "$watcher" && wait "$watcher"; } 2>/dev/null || true
[ $failed = 0 ] || fail "build failed; nothing was deployed"
# Unchanged services keep their image; tag it so the release names all four.
for s in api orchestrator worker web; do
  docker image inspect "${STACK_PROJECT}-$s:$TAG" >/dev/null 2>&1 ||
    docker tag "${STACK_PROJECT}-$s:latest" "${STACK_PROJECT}-$s:$TAG"
done

# 2. Do not interrupt running work unless forced.
active=$(psql_ "SELECT count(*) FROM jobs WHERE status IN ('running','queued','waiting')")
if [ "$active" != 0 ]; then
  if [ "$FORCE" = 1 ]; then
    say "$active job(s) active; --force given, they will be interrupted"
  else
    fail "REFUSED: $active job(s) running or queued. Images are built; rerun the deploy when idle (or pass --force)."
  fi
fi

# 3. Back up, swap, migrate, restart.
mkdir -p "backups-$TAG"
docker exec "${STACK_PROJECT}-postgres-1" pg_dump -U localqa -Fc localqa > "backups-$TAG/database-before.dump"
say "database backup $(du -h "backups-$TAG/database-before.dump" | cut -f1)"
for s in "${SVCS[@]}"; do docker tag "${STACK_PROJECT}-$s:latest" "${STACK_PROJECT}-$s:before-$TAG"; done
rollback() {
  trap - ERR
  say "ROLLBACK to the previous images"
  for s in "${SVCS[@]}"; do docker tag "${STACK_PROJECT}-$s:before-$TAG" "${STACK_PROJECT}-$s:latest"; done
  ./dc.sh up -d --no-deps "${SVCS[@]}" || true
  docker exec "${STACK_PROJECT}-gateway-1" nginx -s reload || true
  [ -n "$PREV" ] && ln -sfn "$PREV" src
  say "migrations are not reverted; restore backups-$TAG/database-before.dump if needed"
  echo "DEPLOY-FAILED $(date +%T)"
  exit 1
}
trap rollback ERR
for s in "${SVCS[@]}"; do docker tag "${STACK_PROJECT}-$s:$TAG" "${STACK_PROJECT}-$s:latest"; done
./dc.sh run -T --rm --no-deps --entrypoint node api /app/deploy/scripts/migrate.mjs < /dev/null
./dc.sh up -d --no-deps "${SVCS[@]}"
docker exec "${STACK_PROJECT}-gateway-1" nginx -s reload
for s in "${SVCS[@]}"; do
  state=unknown
  for _ in $(seq 1 90); do
    state=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "${STACK_PROJECT}-$s-1" 2>/dev/null || echo missing)
    [ "$state" = healthy ] && break
    sleep 2
  done
  if [ "$state" != healthy ]; then
    say "$s is $state after 180s"
    rollback
  fi
  say "$s healthy"
done
trap - ERR
ln -sfn "$REL" src

# 4. Record it in the stack's runbook (newest first, under the versions heading).
RUNBOOK_LABEL="deploy/66"
[ "$STACK" = test ] || RUNBOOK_LABEL="deploy/66 [$STACK]"
README_PATH="$ROOT/README.txt" \
STACK_PROJECT="$STACK_PROJECT" \
NOTE="【$(date '+%F %H:%M')，${RUNBOOK_LABEL}】$(IFS=/; echo "${SVCS[*]}") = ${REL}（镜像 :${TAG}，提交 $(cat "$REL/.deployment-revision")），其余服务镜像未变；src 已指向它。备份 backups-${TAG}/。
  改动：$(awk 'NR>1{printf "；"}{printf "%s",$0}' "$REL/.deployment-changes" 2>/dev/null || true)
  回滚：for s in ${SVCS[*]}; do docker tag ${STACK_PROJECT}-\$s:before-${TAG} ${STACK_PROJECT}-\$s:latest; done && ./dc.sh up -d --no-deps ${SVCS[*]} && docker exec ${STACK_PROJECT}-gateway-1 nginx -s reload && ln -sfn ${PREV:-$REL} src" \
  python3 - <<'PY'
import os

path = os.environ['README_PATH']
note_lines = os.environ['NOTE'].split('\n')
if os.path.exists(path):
    with open(path, 'r', encoding='utf-8') as f:
        lines = f.read().split('\n')
else:
    lines = ['# ' + os.environ['STACK_PROJECT'], '', '== 版本与回滚 ==', '']

at = next((i + 1 for i, line in enumerate(lines) if line.startswith('== 版本与回滚')), None)
if at is None:
    if lines and lines[-1] != '':
        lines.append('')
    lines.append('== 版本与回滚 ==')
    at = len(lines)

lines[at:at] = note_lines
with open(path, 'w', encoding='utf-8') as f:
    f.write('\n'.join(lines))
PY
echo "DEPLOY-DONE $(date +%T)"
