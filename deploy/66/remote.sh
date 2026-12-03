#!/bin/bash
# Host side of deploy/66/deploy.sh; runs on 66 from releases/<tag>.
#   remote.sh <tag> "<services>" <force 0|1>
# Builds the services for releases/<tag> in parallel (images :<tag>), then swaps
# them in: refuse while jobs run, pg_dump backup, keep :before-<tag>, migrate,
# restart, wait until healthy, roll back on failure, record it in README.txt.
set -euo pipefail
TAG=$1
read -r -a SVCS <<< "$2"
FORCE=${3:-0}
ROOT=/data/localqa-test
REL=releases/$TAG
cd "$ROOT"
say() { echo "$(date +%T) $*"; }
fail() { say "$*"; echo "DEPLOY-FAILED $(date +%T)"; exit 1; }
[ -f "$REL/.deployment-revision" ] || fail "missing $REL"
PREV=$(readlink src)
psql_() { docker exec localqa-test-postgres-1 psql -U localqa -d localqa -Atc "$1" | tr -d '[:space:]'; }
say "release $REL, services: ${SVCS[*]}"

# 1. Build in parallel. Stop our builds if the host runs low on memory.
pids=()
for s in "${SVCS[@]}"; do
  if docker image inspect "localqa-test-$s:$TAG" >/dev/null 2>&1; then
    say "image $s:$TAG exists; reusing it"
    continue
  fi
  say "build $s"
  (cd "$REL" && DOCKER_BUILDKIT=0 docker build -f "deploy/images/$s.Dockerfile" \
    --build-arg NPM_REGISTRY=https://registry.npmmirror.com \
    -t "localqa-test-$s:$TAG" .) > "deploy-logs/$TAG-$s.build.log" 2>&1 &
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
      pkill -f -- "-t localqa-test-[a-z]*:$TAG" || true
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
  docker image inspect "localqa-test-$s:$TAG" >/dev/null 2>&1 ||
    docker tag "localqa-test-$s:latest" "localqa-test-$s:$TAG"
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
docker exec localqa-test-postgres-1 pg_dump -U localqa -Fc localqa > "backups-$TAG/database-before.dump"
say "database backup $(du -h "backups-$TAG/database-before.dump" | cut -f1)"
for s in "${SVCS[@]}"; do docker tag "localqa-test-$s:latest" "localqa-test-$s:before-$TAG"; done
rollback() {
  trap - ERR
  say "ROLLBACK to the previous images"
  for s in "${SVCS[@]}"; do docker tag "localqa-test-$s:before-$TAG" "localqa-test-$s:latest"; done
  ./dc.sh up -d --no-deps "${SVCS[@]}" || true
  docker exec localqa-test-gateway-1 nginx -s reload || true
  ln -sfn "$PREV" src
  say "migrations are not reverted; restore backups-$TAG/database-before.dump if needed"
  echo "DEPLOY-FAILED $(date +%T)"
  exit 1
}
trap rollback ERR
for s in "${SVCS[@]}"; do docker tag "localqa-test-$s:$TAG" "localqa-test-$s:latest"; done
./dc.sh run --rm --no-deps --entrypoint node api /app/deploy/scripts/migrate.mjs
./dc.sh up -d --no-deps "${SVCS[@]}"
docker exec localqa-test-gateway-1 nginx -s reload
for s in "${SVCS[@]}"; do
  state=unknown
  for _ in $(seq 1 90); do
    state=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "localqa-test-$s-1" 2>/dev/null || echo missing)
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

# 4. Record it in the shared runbook (newest first, under the versions heading).
NOTE="【$(date '+%F %H:%M')，deploy/66】$(IFS=/; echo "${SVCS[*]}") = $REL（镜像 :$TAG，提交 $(cat "$REL/.deployment-revision")），其余服务镜像未变；src 已指向它。备份 backups-$TAG/。
  改动：$(sed ':a;N;$!ba;s/\n/；/g' "$REL/.deployment-changes" 2>/dev/null || true)
  回滚：for s in ${SVCS[*]}; do docker tag localqa-test-\$s:before-$TAG localqa-test-\$s:latest; done && ./dc.sh up -d --no-deps ${SVCS[*]} && docker exec localqa-test-gateway-1 nginx -s reload && ln -sfn $PREV src" \
  python3 - <<'PY'
import os
path = '/data/localqa-test/README.txt'
lines = open(path, encoding='utf-8').read().split('\n')
at = next((i + 1 for i, line in enumerate(lines) if line.startswith('== 版本与回滚')), len(lines))
lines[at:at] = os.environ['NOTE'].split('\n')
open(path, 'w', encoding='utf-8').write('\n'.join(lines))
PY
echo "DEPLOY-DONE $(date +%T)"
