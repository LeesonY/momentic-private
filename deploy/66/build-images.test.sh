#!/usr/bin/env bash
# Local, isolated tests for build-images.sh. No Docker daemon or 66 host used.
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
source "$SCRIPT_DIR/build-images.sh"

TMP=$(mktemp -d "${TMPDIR:-/tmp}/deploy-build-test.XXXXXX")
trap 'rm -rf "$TMP"' EXIT

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
pass() { printf 'PASS: %s\n' "$*"; }
say() { printf '%s\n' "$*"; }
write_mem() { printf 'MemTotal: 16000000 kB\nMemAvailable: %s kB\n' "$1" > "$LQA_MEMINFO_FILE"; }

make_fixture() {
  local name=$1
  ROOT="$TMP/$name/root"
  REL="$TMP/$name/release"
  STACK_PROJECT=localqa-test
  TAG=$name
  mkdir -p "$ROOT/deploy-logs" "$REL/deploy/images" "$TMP/$name/images"
  LQA_MEMINFO_FILE="$TMP/$name/meminfo"
  LQA_DOCKER_BIN="$TMP/fake-docker"
  LQA_PKILL_BIN=$(command -v pkill)
  LOW_MEM_LIMIT_MB=1500
  SERIAL_MEM_THRESHOLD_MB=6000
  WATCH_INTERVAL=${TEST_WATCH_INTERVAL:-0.02}
  LQA_BUILD_RECOVERY_POLL_SECONDS=${TEST_RECOVERY_POLL:-1}
  LQA_BUILD_RECOVERY_TIMEOUT_SECONDS=${TEST_RECOVERY_TIMEOUT:-3}
  FAKE_IMAGE_DIR="$TMP/$name/images"
  FAKE_BUILD_LOG="$TMP/$name/build.log"
  FAKE_SCENARIO=normal
  export STACK_PROJECT TAG ROOT REL LQA_MEMINFO_FILE LQA_DOCKER_BIN LQA_PKILL_BIN
  export LOW_MEM_LIMIT_MB SERIAL_MEM_THRESHOLD_MB WATCH_INTERVAL
  export LQA_BUILD_RECOVERY_POLL_SECONDS LQA_BUILD_RECOVERY_TIMEOUT_SECONDS
  export FAKE_IMAGE_DIR FAKE_BUILD_LOG
  : > "$FAKE_BUILD_LOG"
}

cat > "$TMP/fake-docker" <<'FAKE'
#!/usr/bin/env bash
set -euo pipefail
if [ "${1:-}" = image ] && [ "${2:-}" = inspect ]; then
  service=${3#localqa-test-}
  service=${service%%:*}
  [ -f "$FAKE_IMAGE_DIR/$service" ]
  exit
fi
[ "${1:-}" = build ] || exit 0
service=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = -t ]; then
    target=$2
    service=${target#localqa-test-}
    service=${service%%:*}
    break
  fi
  shift
done
[ -n "$service" ] || exit 2
printf 'start %s %s\n' "$service" "$$" >> "$FAKE_BUILD_LOG"
scenario=${FAKE_SCENARIO:-normal}
if [ "$scenario" = fallback ] || [ "$scenario" = no-recovery ]; then
  if [ "$service" = api ]; then
    sleep 0.15
    : > "$FAKE_IMAGE_DIR/$service"
    printf 'MemTotal: 16000000 kB\nMemAvailable: 1000000 kB\n' > "$LQA_MEMINFO_FILE"
    if [ "$scenario" = fallback ]; then
      (
        sleep 0.4
        printf 'MemTotal: 16000000 kB\nMemAvailable: 4096000 kB\n' > "$LQA_MEMINFO_FILE"
      ) >/dev/null 2>&1 &
    fi
    printf 'done %s\n' "$service" >> "$FAKE_BUILD_LOG"
    exit 0
  fi
  sleep 0.3
  avail=$(awk '/^MemAvailable:/ { print int($2 / 1024); exit }' "$LQA_MEMINFO_FILE")
  if [ "$avail" -lt 1500 ]; then exit 143; fi
  : > "$FAKE_IMAGE_DIR/$service"
  printf 'done %s\n' "$service" >> "$FAKE_BUILD_LOG"
  exit 0
fi
sleep 0.06
: > "$FAKE_IMAGE_DIR/$service"
printf 'done %s\n' "$service" >> "$FAKE_BUILD_LOG"
FAKE
chmod +x "$TMP/fake-docker"

# auto retains the original serial choice below 6000 MiB.
make_fixture auto-serial
write_mem 4096000
DEPLOY_BUILD_MODE=auto deploy_build_images api worker > "$TMP/auto-serial.out"
grep -q 'build mode: serial' "$TMP/auto-serial.out" || fail 'auto did not choose serial below 6000 MiB'
[ -f "$FAKE_IMAGE_DIR/api" ] && [ -f "$FAKE_IMAGE_DIR/worker" ] || fail 'auto serial did not build all images'
pass 'auto selects serial below the existing startup threshold'

# Explicit parallel overrides the startup preference while retaining the
# emergency low-memory guard.
make_fixture forced-parallel
write_mem 4096000
DEPLOY_BUILD_MODE=parallel deploy_build_images api worker > "$TMP/forced-parallel.out"
grep -q 'build mode: parallel (requested=parallel' "$TMP/forced-parallel.out" || fail 'parallel mode did not override startup preference'
[ -f "$FAKE_IMAGE_DIR/api" ] && [ -f "$FAKE_IMAGE_DIR/worker" ] || fail 'forced parallel did not build all images'
starts_before_done=$(awk '/^done / { exit } /^start / { n++ } END { print n+0 }' "$FAKE_BUILD_LOG")
[ "$starts_before_done" -eq 2 ] || fail 'forced parallel did not start both services before completion'
pass 'parallel mode explicitly forces concurrent builds and still completes'

# A forced parallel batch interrupted by low memory keeps the completed image,
# waits for recovery, then retries only images whose tags are still missing.
make_fixture recover
write_mem 8192000
FAKE_SCENARIO=fallback
export FAKE_SCENARIO
DEPLOY_BUILD_MODE=auto deploy_build_images api worker web > "$TMP/recover.out"
grep -q 'keeping completed image localqa-test-api:recover' "$TMP/recover.out" || fail 'completed parallel image was not retained'
grep -q 'memory recovered' "$TMP/recover.out" || fail 'did not wait for memory recovery'
grep -q 'serial build' "$TMP/recover.out" || fail 'remaining services were not retried serially'
[ -f "$FAKE_IMAGE_DIR/api" ] && [ -f "$FAKE_IMAGE_DIR/worker" ] && [ -f "$FAKE_IMAGE_DIR/web" ] || fail 'fallback did not produce all images'
api_starts=$(grep -c '^start api ' "$FAKE_BUILD_LOG")
[ "$api_starts" -eq 1 ] || fail "completed api image was rebuilt ($api_starts builds)"
pass 'low-memory parallel interruption preserves completed images and serially retries only missing ones'

# If memory does not recover within the bounded window, fail before deployment.
make_fixture timeout
write_mem 8192000
FAKE_SCENARIO=no-recovery
export FAKE_SCENARIO
LQA_BUILD_RECOVERY_TIMEOUT_SECONDS=1
LQA_BUILD_RECOVERY_POLL_SECONDS=1
export LQA_BUILD_RECOVERY_TIMEOUT_SECONDS LQA_BUILD_RECOVERY_POLL_SECONDS
if DEPLOY_BUILD_MODE=auto deploy_build_images api worker > "$TMP/timeout.out"; then
  fail 'build unexpectedly succeeded while memory stayed below threshold'
fi
grep -q 'memory recovery timed out' "$TMP/timeout.out" || fail 'timeout failure was not logged'
[ -f "$FAKE_IMAGE_DIR/api" ] || fail 'completed api image was not preserved on recovery timeout'
pass 'recovery timeout fails safely while preserving completed images'

# Forced serial mode refuses to start under the emergency threshold; invalid
# mode values are rejected before invoking Docker.
make_fixture low-serial
write_mem 1024000
if DEPLOY_BUILD_MODE=serial deploy_build_images api > "$TMP/low.out"; then
  fail 'serial mode unexpectedly started below the emergency threshold'
fi
[ ! -s "$FAKE_BUILD_LOG" ] || fail 'low-memory serial mode started a build'
pass 'serial mode fails before build when MemAvailable is below 1500 MiB'

make_fixture invalid
write_mem 8192000
if DEPLOY_BUILD_MODE=parallel-ish deploy_build_images api > "$TMP/invalid.out" 2>&1; then
  fail 'invalid build mode was accepted'
fi
pass 'invalid build mode is rejected'
