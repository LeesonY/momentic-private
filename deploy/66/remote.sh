#!/bin/bash
# Host side of deploy/66/deploy.sh; runs on 66 for a target LocalQA stack.
#   LQA66_STACK=test|next DEPLOY_BUILD_MODE=auto|serial|parallel remote.sh [--stack test|next] <tag> "<services>" <force 0|1>
# Builds in parallel when memory permits, with a serial fallback after an
# interrupted low-memory parallel batch; then swaps services in:
# refuse while jobs run, pg_dump backup, keep :before-<tag>, quiesce the old
# orchestrator and worker around migrations, restart them, health-check and
# roll back on any failure; record the result in README.txt.
set -euo pipefail
case ":${PATH:-}:" in
  *:/usr/local/docker:*) ;;
  *) [ -d /usr/local/docker ] && export PATH="/usr/local/docker:${PATH:-}" ;;
esac
say() { echo "$(date +%T) $*"; }
fail() { say "$1"; echo "DEPLOY-FAILED $(date +%T)"; exit "${2:-1}"; }

DEPLOY_BUILD_MODE=${DEPLOY_BUILD_MODE:-auto}
case "$DEPLOY_BUILD_MODE" in
  auto|serial|parallel) ;;
  *) fail "invalid DEPLOY_BUILD_MODE '$DEPLOY_BUILD_MODE'; expected auto|serial|parallel" 2 ;;
esac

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
    /data/localqa-next/*|*/localqa-next/*)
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

ROOT=${LQA_DATA_ROOT:-/data}/$STACK_PROJECT
REL=releases/$TAG
cd "$ROOT"
mkdir -p deploy-logs
[ -f "$REL/.deployment-revision" ] || fail "missing $REL in $ROOT"
PREV=$(readlink src || true)
psql_() { docker exec "${STACK_PROJECT}-postgres-1" psql -U localqa -d localqa -Atc "$1" | tr -d '[:space:]'; }
say "stack $STACK ($STACK_PROJECT, port $GATEWAY_PORT), release $REL, services: ${SVCS[*]}"
# Migrations may need AccessExclusiveLock on run_budgets and write audit_log.
# Always quiesce the old lock-producing services around migration; --force is
# already required when jobs are active, so this does not introduce a new loss
# mode. These two services are resumed even when only an unrelated image changed.
DEPLOY_SERVICES=("${SVCS[@]}")
for core_service in orchestrator worker; do
  found=0
  for service in "${DEPLOY_SERVICES[@]}"; do
    [ "$service" = "$core_service" ] && found=1
  done
  [ "$found" = 1 ] || DEPLOY_SERVICES+=("$core_service")
done

LOW_MEM_LIMIT_MB=1500
SERIAL_MEM_THRESHOLD_MB=6000
WATCH_INTERVAL=${LQA_MEM_WATCH_INTERVAL:-3}
BUILD_HELPER="$REL/deploy/66/build-images.sh"
[ -r "$BUILD_HELPER" ] || fail "missing build helper $BUILD_HELPER in release"
# shellcheck source=deploy/66/build-images.sh
source "$BUILD_HELPER"

# 1. Build needed images; auto preserves the original startup threshold and
#    adds a bounded serial fallback when a parallel batch is interrupted.
to_build=()
for s in "${SVCS[@]}"; do
  if docker image inspect "${STACK_PROJECT}-$s:$TAG" >/dev/null 2>&1; then
    say "image ${STACK_PROJECT}-$s:$TAG exists; reusing it"
    continue
  fi
  to_build+=("$s")
done

if [ -n "${to_build[0]+x}" ]; then
  deploy_build_images "${to_build[@]}" || fail "build failed; nothing was deployed"
fi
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

# 3. Back up, quiesce legacy lock writers, migrate, then restart and health-check.
mkdir -p "backups-$TAG"
docker exec "${STACK_PROJECT}-postgres-1" pg_dump -U localqa -Fc localqa > "backups-$TAG/database-before.dump"
say "database backup $(du -h "backups-$TAG/database-before.dump" | cut -f1)"
for s in "${SVCS[@]}"; do docker tag "${STACK_PROJECT}-$s:latest" "${STACK_PROJECT}-$s:before-$TAG"; done
rollback() {
  trap - ERR
  say "ROLLBACK to the previous images"
  for s in "${SVCS[@]}"; do docker tag "${STACK_PROJECT}-$s:before-$TAG" "${STACK_PROJECT}-$s:latest"; done
  ./dc.sh up -d --no-deps "${DEPLOY_SERVICES[@]}" || true
  docker exec "${STACK_PROJECT}-gateway-1" nginx -s reload || true
  [ -n "$PREV" ] && ln -sfn "$PREV" src
  say "migrations are not reverted; restore backups-$TAG/database-before.dump if needed"
  echo "DEPLOY-FAILED $(date +%T)"
  exit 1
}
trap rollback ERR
for s in "${SVCS[@]}"; do docker tag "${STACK_PROJECT}-$s:$TAG" "${STACK_PROJECT}-$s:latest"; done
say "stop orchestrator and worker before migrations to release legacy writer locks"
./dc.sh stop orchestrator worker
say "old orchestrator and worker stopped; running migrations without concurrent run_budgets/audit_log writers"
./dc.sh run -T --rm --no-deps --entrypoint node api /app/deploy/scripts/migrate.mjs < /dev/null
say "migrations complete; restarting deployed services plus orchestrator and worker"
./dc.sh up -d --no-deps "${DEPLOY_SERVICES[@]}"
docker exec "${STACK_PROJECT}-gateway-1" nginx -s reload
for s in "${DEPLOY_SERVICES[@]}"; do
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
  回滚：for s in ${SVCS[*]}; do docker tag ${STACK_PROJECT}-\$s:before-${TAG} ${STACK_PROJECT}-\$s:latest; done && ./dc.sh up -d --no-deps ${DEPLOY_SERVICES[*]} && docker exec ${STACK_PROJECT}-gateway-1 nginx -s reload && ln -sfn ${PREV:-$REL} src" \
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
