#!/usr/bin/env bash
# Run deployed LocalQA tests on 66 or 34 without using the running services.
# DEPLOY_HOST and DEPLOY_PROXY have the same meaning as in deploy.sh.
set -euo pipefail

usage() {
  printf '%s\n' 'Usage: deploy/66/test.sh [--stack test|next|34] [--suite unit|chromium|pg|all] [--sha <short-sha>]'
}

bad_args() {
  printf '%s\n' "$*" >&2
  usage >&2
  exit 2
}

stack=${LQA66_STACK:-test}
suite=all
sha=current
while [ "$#" -gt 0 ]; do
  case "$1" in
    --stack)
      [ "$#" -ge 2 ] || bad_args '--stack requires a value (test|next|34)'
      stack=$2
      shift 2
      ;;
    --stack=*)
      stack=${1#--stack=}
      shift
      ;;
    --suite)
      [ "$#" -ge 2 ] || bad_args '--suite requires a value'
      case "$2" in
        unit|chromium|pg|all) suite=$2 ;;
        *) bad_args "unknown suite: $2" ;;
      esac
      shift 2
      ;;
    --suite=*)
      suite=${1#--suite=}
      case "$suite" in
        unit|chromium|pg|all) ;;
        *) bad_args "unknown suite: $suite" ;;
      esac
      shift
      ;;
    --sha)
      [ "$#" -ge 2 ] || bad_args '--sha requires a value'
      [[ $2 =~ ^[0-9a-f]{7,40}$ ]] || bad_args '--sha must be 7–40 lowercase hexadecimal digits'
      sha=$2
      shift 2
      ;;
    --sha=*)
      sha=${1#--sha=}
      [[ $sha =~ ^[0-9a-f]{7,40}$ ]] || bad_args '--sha must be 7–40 lowercase hexadecimal digits'
      shift
      ;;
    -h|--help) usage; exit 0 ;;
    *) bad_args "unknown option: $1" ;;
  esac
done

case "$stack" in
  test|next)
    default_host=root@192.168.111.66
    ;;
  34)
    default_host=root@192.168.110.34
    ;;
  *)
    bad_args "invalid LQA66_STACK '$stack': expected 'test', 'next' or '34'"
    ;;
esac
export LQA66_STACK=$stack

remote_env="LQA66_STACK=$stack"
if [ -n "${LQA_DATA_ROOT:-}" ]; then
  [[ $LQA_DATA_ROOT == /* ]] || bad_args 'LQA_DATA_ROOT must be an absolute path'
  quoted_data_root=${LQA_DATA_ROOT//\'/\'\\\'\'}
  remote_env+=" LQA_DATA_ROOT='$quoted_data_root'"
fi

HOST=${DEPLOY_HOST:-$default_host}
SSH=(ssh -T -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=40)
if [ -n "${DEPLOY_PROXY:-}" ]; then SSH+=(-o "ProxyCommand=$DEPLOY_PROXY"); fi
# Send the script as the SSH command, leaving stdin open for connection checks.
remote_script=$(cat <<'REMOTE'
set -euo pipefail
if [ -d /usr/local/docker ] && [[ ":${PATH:-}:" != *":/usr/local/docker:"* ]]; then
  export PATH="/usr/local/docker:${PATH:-}"
fi
suite=$1
sha=$2
stack=${3:-${LQA66_STACK:-test}}
if [ "$stack" = test ]; then
  STACK_PROJECT=localqa-test
  scratch_prefix=localqa-test66
  host_tag=66
elif [ "$stack" = next ]; then
  STACK_PROJECT=localqa-next
  scratch_prefix=localqa-next-test66
  host_tag=66
elif [ "$stack" = 34 ]; then
  STACK_PROJECT=localqa-34
  scratch_prefix=localqa-34-test
  host_tag=34
else
  printf 'test66: invalid stack: %s\n' "$stack" >&2
  exit 2
fi
ROOT=${LQA_DATA_ROOT:-/data}/$STACK_PROJECT

fail() { printf 'test66: %s\n' "$*" >&2; exit 1; }
release=
load_release() {
  local candidate=$1 prefix=$2 candidate_tag tag_sha revision
  candidate_tag=${candidate##*/}
  tag_sha=${candidate_tag#mo-next-}
  [[ $candidate_tag == mo-next-* && $tag_sha =~ ^[0-9a-f]{7,40}$ ]] || return 1
  [ -r "$candidate/.deployment-revision" ] || return 1
  revision=$(<"$candidate/.deployment-revision")
  [[ $revision =~ ^[0-9a-f]{40}$ && $revision == "$prefix"* && $revision == "$tag_sha"* ]] || return 1
  [ -z "$release" ] || fail "ambiguous revision $sha: $tag or $candidate_tag; use an exact release tag SHA"
  release=$candidate
  release_sha=$revision
  tag=$candidate_tag
}

if [ "$sha" = current ]; then
  # Read the marker through the resolved src target, even if another tag points
  # to the same commit (or a deployment swaps src while we are running).
  target=$(readlink -f -- "$ROOT/src") || fail "cannot resolve $ROOT/src"
  [ "${target%/*}" = "$ROOT/releases" ] && load_release "$target" '' ||
    fail "deployed source is not a valid release: $target"
elif [ -d "$ROOT/releases/mo-next-$sha" ]; then
  load_release "$ROOT/releases/mo-next-$sha" "$sha" || fail "invalid release mo-next-$sha"
else
  for candidate in "$ROOT"/releases/mo-next-*; do
    load_release "$candidate" "$sha" || continue
  done
fi
[ -n "$release" ] || fail "no release on $host_tag for revision $sha (under $ROOT/releases)"

image_id() {
  docker image inspect --format '{{.Id}}' "$1" || fail "missing/unreadable image on $host_tag: $1"
}
worker_image=$(image_id "${STACK_PROJECT}-worker:$tag")
if [ "$suite" = unit ] || [ "$suite" = all ]; then
  [ -r "$release/scripts/test-unit.mjs" ] || fail "missing $release/scripts/test-unit.mjs"
fi
if [ "$suite" = pg ] || [ "$suite" = all ]; then
  [ -r "$release/scripts/test-pg.mjs" ] || fail "missing $release/scripts/test-pg.mjs"
  pg_image=$(image_id postgres:18-alpine)
fi
if [ "$suite" != chromium ]; then
  # The worker build does not compile @localqa/api or its @localqa/report dependency.
  api_image=$(image_id "${STACK_PROJECT}-api:$tag")
fi

scratch=$(mktemp -d "/tmp/${scratch_prefix}.XXXXXXXX")
run_id=${scratch##*/}
label=io.localqa.test66=$run_id
pid=
watchdog=
creating=0
pending_signal=
api_dist_ready=0
cleanup() {
  local status=$? containers networks volumes id remaining
  trap - EXIT
  trap '' HUP INT TERM PIPE
  if [ -n "$watchdog" ]; then
    kill "$watchdog" 2>/dev/null || true
    wait "$watchdog" 2>/dev/null || true
  fi
  # Stop the Docker CLI, not the container via forwarded TERM (which could
  # hang waiting for the tests). Reap only resources labelled for this run.
  if [ -n "$pid" ]; then
    kill -KILL "$pid" 2>/dev/null || true
  fi
  if containers=$(timeout -k 2s 15s docker ps -aq --filter "label=$label"); then
    if [ -n "$containers" ]; then
      while IFS= read -r id; do
        if ! timeout -k 2s 20s docker rm -fv "$id" >/dev/null 2>&1; then
          # --rm may have removed it between the list and the remove.
          if ! remaining=$(timeout -k 2s 15s docker ps -aq --filter "id=$id") || [ -n "$remaining" ]; then
            printf 'test66: could not remove container %s\n' "$id" >&2 || true
            status=1
          fi
        fi
      done <<<"$containers"
    fi
  else
    printf 'test66: could not list containers for %s\n' "$run_id" >&2 || true
    status=1
  fi
  if networks=$(timeout -k 2s 15s docker network ls -q --filter "label=$label"); then
    if [ -n "$networks" ]; then
      while IFS= read -r id; do
        if ! timeout -k 2s 15s docker network rm "$id" >/dev/null 2>&1; then
          if ! remaining=$(timeout -k 2s 15s docker network ls -q --filter "id=$id") || [ -n "$remaining" ]; then
            printf 'test66: could not remove network %s\n' "$id" >&2 || true
            status=1
          fi
        fi
      done <<<"$networks"
    fi
  else
    printf 'test66: could not list networks for %s\n' "$run_id" >&2 || true
    status=1
  fi
  if volumes=$(timeout -k 2s 15s docker volume ls -q --filter "label=$label"); then
    if [ -n "$volumes" ]; then
      while IFS= read -r id; do
        if ! timeout -k 2s 15s docker volume rm "$id" >/dev/null 2>&1; then
          if ! remaining=$(timeout -k 2s 15s docker volume ls -q --filter "name=^${id}$") || [ -n "$remaining" ]; then
            printf 'test66: could not remove volume %s\n' "$id" >&2 || true
            status=1
          fi
        fi
      done <<<"$volumes"
    fi
  else
    printf 'test66: could not list volumes for %s\n' "$run_id" >&2 || true
    status=1
  fi
  rm -rf -- "$scratch" || status=1
  exit "$status"
}
handle_signal() {
  # Do not interrupt the Docker create request and race the daemon registering
  # our container/network. Labelled resources are removable once create returns.
  if [ "$creating" = 1 ]; then pending_signal=$1; else exit "$1"; fi
}
trap cleanup EXIT
trap 'handle_signal 129' HUP
trap 'handle_signal 130' INT
trap 'handle_signal 143' TERM

# EOF on disconnect (or a timed-out heartbeat on a half-open connection) must
# enter cleanup even while the test output is redirected to its temporary log.
parent=$$
exec 3<&0
(
  while IFS= read -r -t 45 -u 3 _; do :; done
  kill -HUP "$parent" 2>/dev/null || true
) </dev/null &
watchdog=$!
exec 3<&-

printf '%s [%s] release: %s (%s)\nRun: %s; suite: %s\n' "$host_tag" "$stack" "$release_sha" "$tag" "$run_id" "$suite"
printf 'worker image: %s\n' "$worker_image"
common=(--rm --pull=never --init --user 1001:1001 --label "$label")

# Use the mounted release for the test files, scripts, src and test data, not
# potentially older copies in a re-tagged worker image. Keep pnpm links and
# compiled artifacts from the image; the merged workspace is disposable.
entry=$(cat <<'CONTAINER'
set -euo pipefail
work=$(mktemp -d /tmp/localqa-workspace.XXXXXXXX)
cp -a --no-preserve=ownership /release/. "$work/"
if [ "$1" = unit ] || [ "$1" = pg ]; then
  # Place these artifacts in /app too, where pnpm workspace symlinks resolve.
  tar -xf /unit-dist.tar -C /app
  for package in apps/api packages/report; do
    cp "$work/$package/package.json" "/app/$package/package.json"
  done
fi
for package in apps/* packages/*; do
  if [ -d "$work/$package/dist" ] && [ -d "/app/$package" ]; then
    rm -rf "/app/$package/dist"
    cp -a "$work/$package/dist" "/app/$package/dist"
    if [ -f "$work/$package/package.json" ]; then
      cp "$work/$package/package.json" "/app/$package/package.json"
    fi
  fi
done
cd "$work"
for package in . apps/* packages/*; do
  [ -d "$package" ] || continue
  for part in dist node_modules; do
    built=/app/$package/$part
    if [ -d "$built" ] && [ ! -e "$package/$part" ] && [ ! -L "$package/$part" ]; then
      ln -sT "$built" "$package/$part"
    fi
  done
done

if [ "$1" = unit ]; then
  exec node scripts/test-unit.mjs
fi
if [ "$1" = pg ]; then
  exec node scripts/test-pg.mjs
fi
find . -type f -name '*-chromium.test.mjs' -print0 | LC_ALL=C sort -z > "$work/.chromium-tests"
mapfile -d '' -t files < "$work/.chromium-tests"
if [ "${#files[@]}" -eq 0 ]; then
  echo 'No *-chromium.test.mjs in this release' >&2
  exit 1
fi
printf 'Chromium test files: %s\n' "${#files[@]}"
exec node --test --test-concurrency=1 "${files[@]}"
CONTAINER
)

run_container() {
  local name=$1 container rc=0
  shift
  creating=1
  container=$(
    trap '' HUP INT TERM
    exec docker create "${common[@]}" --name "$name" "$@"
  ) || rc=$?
  creating=0
  if [ -n "$pending_signal" ]; then exit "$pending_signal"; fi
  [ "$rc" -eq 0 ] || return "$rc"
  [[ $container =~ ^[0-9a-f]{64}$ ]] || { echo 'test66: no container ID from docker create' >&2; return 1; }

  docker start --attach "$container" &
  pid=$!
  wait "$pid" || rc=$?
  pid=
  return "$rc"
}

prepare_api_dist() {
  local group=$1 log=$2 rc=0
  if [ "$api_dist_ready" = 1 ]; then
    return 0
  fi
  # Only compiled files are copied out of the isolated API image. The tar is
  # read-only in the test container; neither image is modified on the host.
  printf 'api image (%s artifacts): %s\n' "$group" "$api_image"
  rm -f -- "$scratch/unit-dist.tar"
  run_container "$run_id-api-dist" --network none --entrypoint tar \
    "$api_image" -C /app -cf - apps/api/dist packages/report/dist \
    > "$scratch/unit-dist.tar" 2> "$log" || rc=$?
  if [ "$rc" -ne 0 ] || ! chmod 644 "$scratch/unit-dist.tar"; then
    cat "$log" >&2
    printf '[%s] tests=n/a pass=n/a fail=n/a (could not prepare build artifacts)\n' "$group" >&2
    return 1
  fi
  api_dist_ready=1
}

start_pg_infra() {
  local pg_net="$run_id-pg-net" pg_container="$run_id-postgres"
  local pg_net_id= pg_cid= pg_password master_key rc=0 ready=0 i running
  pg_password=$(od -An -tx1 -N24 /dev/urandom | tr -d ' \n')
  master_key=$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')
  if [ "${#pg_password}" -ne 48 ] || [ "${#master_key}" -ne 64 ]; then
    echo 'test66: failed to generate ephemeral PostgreSQL credentials' >&2
    return 1
  fi
  (
    umask 077
    printf 'POSTGRES_USER=localqa\nPOSTGRES_DB=localqa\nPOSTGRES_PASSWORD=%s\n' "$pg_password" > "$scratch/pg.env"
    printf 'DATABASE_URL=postgresql://localqa:%s@postgres:5432/localqa\nLQA_MASTER_KEY=%s\n' "$pg_password" "$master_key" > "$scratch/pg-runner.env"
  )

  creating=1
  pg_net_id=$(
    trap '' HUP INT TERM
    exec docker network create --internal --label "$label" "$pg_net"
  ) || rc=$?
  creating=0
  if [ -n "$pending_signal" ]; then exit "$pending_signal"; fi
  if [ "$rc" -ne 0 ] || [ -z "$pg_net_id" ]; then
    echo "test66: could not create internal network $pg_net" >&2
    return 1
  fi

  printf 'postgres image: %s\n' "$pg_image"
  creating=1
  pg_cid=$(
    trap '' HUP INT TERM
    exec docker create --pull=never --init \
      --name "$pg_container" \
      --network "$pg_net" \
      --network-alias postgres \
      --network-alias localqa-t55-pg \
      --label "$label" \
      --env-file "$scratch/pg.env" \
      --tmpfs /var/lib/postgresql:rw,nosuid,size=512m \
      --tmpfs /tmp:rw,nosuid,size=64m \
      --tmpfs /run/postgresql:rw,nosuid,size=16m \
      "$pg_image" \
      -c fsync=off -c synchronous_commit=off -c full_page_writes=off
  ) || rc=$?
  creating=0
  if [ -n "$pending_signal" ]; then exit "$pending_signal"; fi
  if [ "$rc" -ne 0 ] || [[ ! $pg_cid =~ ^[0-9a-f]{64}$ ]]; then
    echo "test66: could not create PostgreSQL container $pg_container" >&2
    return 1
  fi

  if ! docker start "$pg_cid" >/dev/null; then
    echo "test66: could not start PostgreSQL container $pg_container" >&2
    docker logs "$pg_cid" >&2 || true
    return 1
  fi

  for ((i = 0; i < 60; i++)); do
    running=$(docker inspect --format '{{.State.Running}}' "$pg_cid" 2>/dev/null || echo false)
    if [ "$running" != true ]; then
      break
    fi
    if docker exec -e PGPASSWORD="$pg_password" "$pg_cid" \
      psql -h 127.0.0.1 -U localqa -d localqa -Atqc 'SELECT 1' >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 0.5
  done

  if [ "$ready" -ne 1 ]; then
    echo 'test66: disposable PostgreSQL 18 failed readiness check' >&2
    docker logs "$pg_cid" >&2 || true
    return 1
  fi
}

stop_pg_infra() {
  timeout -k 2s 20s docker rm -fv "$run_id-postgres" >/dev/null 2>&1 || true
  timeout -k 2s 15s docker network rm "$run_id-pg-net" >/dev/null 2>&1 || true
  rm -f -- "$scratch/pg.env" "$scratch/pg-runner.env"
}

run_suite() {
  local group=$1 log=$scratch/$1.log rc=0
  local -a options
  printf '\n=== %s ===\n' "$group"
  options=(--mount "type=bind,src=$release,dst=/release,readonly"
    -e TZ=Asia/Shanghai -e NO_COLOR=1 -e NODE_OPTIONS=--test-reporter=spec)
  if [ "$group" = unit ]; then
    prepare_api_dist unit "$log" || return 1
    options+=(--network none
      --mount "type=bind,src=$scratch/unit-dist.tar,dst=/unit-dist.tar,readonly")
  elif [ "$group" = pg ]; then
    prepare_api_dist pg "$log" || return 1
    if ! start_pg_infra; then
      stop_pg_infra
      printf '[pg] tests=n/a pass=n/a fail=n/a (could not start disposable PostgreSQL)\n' >&2
      return 1
    fi
    options+=(--network "$run_id-pg-net"
      --env-file "$scratch/pg-runner.env"
      --mount "type=bind,src=$scratch/unit-dist.tar,dst=/unit-dist.tar,readonly")
  else
    options+=(--network none --cap-add SYS_ADMIN --shm-size 256m)
  fi

  run_container "$run_id-$group" "${options[@]}" \
    --entrypoint bash "$worker_image" -c "$entry" bash "$group" > "$log" 2>&1 || rc=$?
  if [ "$group" = pg ]; then
    stop_pg_infra
  fi

  if ! awk -v group="$group" -v rc="$rc" '
    /^(Chromium|PG) test files: / { print }
    /^ℹ (tests|pass|fail|cancelled|skipped|todo) [0-9]+$/ { counts[$2] = $3 }
    END {
      if (!("tests" in counts && "pass" in counts && "fail" in counts)) exit 1
      printf "[%s] tests=%d pass=%d fail=%d cancelled=%d skipped=%d todo=%d (exit=%d)\n",
        group, counts["tests"], counts["pass"], counts["fail"], counts["cancelled"], counts["skipped"], counts["todo"], rc
    }
  ' "$log"; then
    printf '[%s] tests=n/a pass=n/a fail=n/a (no Node test summary; exit=%d)\n' "$group" "$rc" >&2
    tail -n 80 "$log" >&2
    return 1
  fi
  if [ "$rc" -ne 0 ]; then
    # Node's spec footer includes the failing test names, source locations and assertions.
    awk '/^✖ failing tests:$/ { show = 1 } show { print } END { if (!show) exit 1 }' "$log" || tail -n 80 "$log"
  fi
  return "$rc"
}

failed=0
if [ "$suite" = unit ] || [ "$suite" = all ]; then run_suite unit || failed=1; fi
if [ "$suite" = pg ] || [ "$suite" = all ]; then run_suite pg || failed=1; fi
if [ "$suite" = chromium ] || [ "$suite" = all ]; then run_suite chromium || failed=1; fi
exit "$failed"
REMOTE
)

# Quote the script for the remote login shell; suite and sha are validated above.
quoted=${remote_script//\'/\'\\\'\'}
heartbeat() {
  while printf 'heartbeat\n'; do sleep 5; done
}

ssh_pid=
trap 'if [ -n "$ssh_pid" ]; then kill "$ssh_pid" 2>/dev/null || true; fi' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
"${SSH[@]}" -- "$HOST" "$remote_env bash -c '$quoted' bash $suite $sha $stack" < <(heartbeat) &
ssh_pid=$!
rc=0
wait "$ssh_pid" || rc=$?
ssh_pid=
exit "$rc"
