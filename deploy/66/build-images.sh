#!/usr/bin/env bash
# Build orchestration shared by remote.sh and the local fake-docker tests.
# Caller supplies ROOT/REL/STACK_PROJECT/TAG and validated service names.

build_say() {
  if declare -F say >/dev/null 2>&1; then
    say "$*"
  else
    printf '%s %s\n' "$(date +%T)" "$*"
  fi
}

build_mem_available_mb() {
  local file=${LQA_MEMINFO_FILE:-${MEMINFO_FILE:-/proc/meminfo}}
  [ -r "$file" ] || return 0
  awk '
    /^MemAvailable:/ { avail = int($2 / 1024); has = 1; exit }
    /^MemFree:/      { free = $2 }
    /^Buffers:/      { buf = $2 }
    /^Cached:/       { cached = $2 }
    END {
      if (has) print avail
      else if (free != "") print int((free + buf + cached) / 1024)
    }
  ' "$file"
}

build_docker() {
  "${LQA_DOCKER_BIN:-docker}" "$@"
}

build_image_exists() {
  build_docker image inspect "${STACK_PROJECT}-$1:$TAG" >/dev/null 2>&1
}

build_start_one() {
  local service=$1 status_file=$2 log_file=$3
  (
    set +e
    cd "$REL" || exit 125
    DOCKER_BUILDKIT=0 "${LQA_DOCKER_BIN:-docker}" build \
      -f "deploy/images/$service.Dockerfile" \
      --build-arg NPM_REGISTRY=https://registry.npmmirror.com \
      -t "${STACK_PROJECT}-$service:$TAG" . >"$log_file" 2>&1
    local rc=$?
    printf '%s\n' "$rc" > "$status_file"
    exit "$rc"
  ) &
  BUILD_PID=$!
}

build_stop_parallel() {
  local service pid status_file pattern
  for service in "$@"; do
    status_file="$BUILD_STATUS_DIR/$service.status"
    [ -f "$status_file" ] && continue
    pattern="[-]t ${STACK_PROJECT}-${service}:${TAG}"
    build_say "stopping in-flight build ${STACK_PROJECT}-${service}:$TAG after low-memory signal"
    "${LQA_PKILL_BIN:-pkill}" -f -- "$pattern" >/dev/null 2>&1 || true
  done
}

build_wait_for_batch() {
  local service status_file pid avail all_done rc index=0
  local -a services=("$@") pids=()
  BUILD_FAILED_SERVICES=()
  BUILD_LOW_MEMORY=0
  for service in "${services[@]}"; do
    status_file="$BUILD_STATUS_DIR/$service.status"
    build_say "build $service (${STACK_PROJECT}-$service:$TAG) [parallel]"
    build_start_one "$service" "$status_file" "$ROOT/deploy-logs/$TAG-$service.build.log"
    pids+=("$BUILD_PID")
  done

  while :; do
    all_done=1;
    for service in "${services[@]}"; do
      [ -f "$BUILD_STATUS_DIR/$service.status" ] || all_done=0
    done
    [ "$all_done" = 1 ] && break

    avail=$(build_mem_available_mb || true)
    if [ -n "$avail" ] && [ "$avail" -lt "$LOW_MEM_LIMIT_MB" ]; then
      BUILD_LOW_MEMORY=1
      build_say "LOW MEMORY (${avail}M available < ${LOW_MEM_LIMIT_MB}M); stopping parallel builds"
      build_stop_parallel "${services[@]}"
      break
    fi
    sleep "$WATCH_INTERVAL"
  done

  for service in "${services[@]}"; do
    status_file="$BUILD_STATUS_DIR/$service.status"
    pid=${pids[$index]}
    index=$((index + 1))
    if wait "$pid"; then rc=0; else rc=$?; fi
    if [ -f "$status_file" ]; then rc=$(<"$status_file"); fi
    if [ "$rc" = 0 ] && build_image_exists "$service"; then
      build_say "built ${STACK_PROJECT}-$service:$TAG"
    elif [ "$rc" != 0 ] && [ "$BUILD_LOW_MEMORY" = 1 ]; then
      build_say "parallel build $service stopped for low-memory recovery"
    else
      build_say "BUILD FAILED $service; last lines of deploy-logs/$TAG-$service.build.log:"
      tail -n 25 "$ROOT/deploy-logs/$TAG-$service.build.log" || true
      BUILD_FAILED_SERVICES+=("$service")
    fi
  done
}


build_serial_services() {
  local service avail status_file pid rc
  for service in "$@"; do
    avail=$(build_mem_available_mb || true)
    if [ -n "$avail" ] && [ "$avail" -lt "$LOW_MEM_LIMIT_MB" ]; then
      build_say "LOW MEMORY (${avail}M available < ${LOW_MEM_LIMIT_MB}M); serial build cannot start $service"
      return 1
    fi
    status_file="$BUILD_STATUS_DIR/$service.serial.status"
    rm -f "$status_file"
    build_say "build $service (${STACK_PROJECT}-$service:$TAG) [serial, MemAvailable=${avail:-unknown}M]"
    build_start_one "$service" "$status_file" "$ROOT/deploy-logs/$TAG-$service.build.log"
    pid=$BUILD_PID
    while [ ! -f "$status_file" ]; do
      avail=$(build_mem_available_mb || true)
      if [ -n "$avail" ] && [ "$avail" -lt "$LOW_MEM_LIMIT_MB" ]; then
        build_say "LOW MEMORY (${avail}M available < ${LOW_MEM_LIMIT_MB}M); stopping serial build $service"
        "${LQA_PKILL_BIN:-pkill}" -f -- "[-]t ${STACK_PROJECT}-${service}:${TAG}" >/dev/null 2>&1 || true
        break
      fi
      sleep "$WATCH_INTERVAL"
    done
    if wait "$pid"; then rc=0; else rc=$?; fi
    if [ -f "$status_file" ]; then rc=$(<"$status_file"); fi
    if [ "$rc" != 0 ] || ! build_image_exists "$service"; then
      build_say "BUILD FAILED $service; last lines of deploy-logs/$TAG-$service.build.log:"
      tail -n 25 "$ROOT/deploy-logs/$TAG-$service.build.log" || true
      return 1
    fi
    build_say "built $service"
  done
  return 0
}

build_wait_for_memory_recovery() {
  local waited=0 avail timeout=${LQA_BUILD_RECOVERY_TIMEOUT_SECONDS:-300}
  local poll=${LQA_BUILD_RECOVERY_POLL_SECONDS:-5}
  while [ "$waited" -lt "$timeout" ]; do
    avail=$(build_mem_available_mb || true)
    if [ -n "$avail" ] && [ "$avail" -ge "$LOW_MEM_LIMIT_MB" ]; then
      build_say "memory recovered to ${avail}M after ${waited}s; continuing with serial builds"
      return 0
    fi
    if [ $((waited % 15)) -eq 0 ]; then
      build_say "waiting for memory recovery (${avail:-unknown}M; need ${LOW_MEM_LIMIT_MB}M, waited ${waited}/${timeout}s)"
    fi
    sleep "$poll"
    waited=$((waited + poll))
  done
  avail=$(build_mem_available_mb || true)
  build_say "memory recovery timed out after ${timeout}s (MemAvailable=${avail:-unknown}M)"
  return 1
}

deploy_build_images() {
  local mode=${DEPLOY_BUILD_MODE:-auto}
  local init_avail service
  local -a services=("$@") pending=()
  local build_mode=parallel
  local id="${TAG}-$$-$RANDOM"
  BUILD_STATUS_DIR="$ROOT/deploy-logs/.build-$id"
  BUILD_LOW_MEMORY=0
  BUILD_FAILED_SERVICES=()

  case "$mode" in
    serial|parallel|auto) ;;
    *) build_say "invalid DEPLOY_BUILD_MODE '$mode'; expected auto|serial|parallel"; return 2 ;;
  esac
  [ "${#services[@]}" -gt 0 ] || { build_say 'no images require a build'; return 0; }
  mkdir -p "$BUILD_STATUS_DIR"

  init_avail=$(build_mem_available_mb || true)
  if [ -n "$init_avail" ] && [ "$init_avail" -lt "$LOW_MEM_LIMIT_MB" ]; then
    build_say "LOW MEMORY (${init_avail}M available < ${LOW_MEM_LIMIT_MB}M); refusing to start builds"
    rm -rf "$BUILD_STATUS_DIR"
    return 1
  fi
  if [ "$mode" = serial ]; then
    build_mode=serial
  elif [ "$mode" = auto ] && [ -n "$init_avail" ] && [ "$init_avail" -lt "$SERIAL_MEM_THRESHOLD_MB" ]; then
    build_mode=serial
  fi
  build_say "build mode: $build_mode (requested=$mode, MemAvailable=${init_avail:-unknown}M, serial_below=${SERIAL_MEM_THRESHOLD_MB}M, abort_below=${LOW_MEM_LIMIT_MB}M)"

  if [ "$build_mode" = serial ]; then
    if ! build_serial_services "${services[@]}"; then
      rm -rf "$BUILD_STATUS_DIR"
      return 1
    fi
    rm -rf "$BUILD_STATUS_DIR"
    return 0
  fi

  build_wait_for_batch "${services[@]}"
  if [ "$BUILD_LOW_MEMORY" = 1 ]; then
    # A docker image is committed only after its build completes; inspect each
    # tag after stopping the rest so completed images remain available.
    pending=()
    for service in "${services[@]}"; do
      if build_image_exists "$service"; then
        build_say "keeping completed image ${STACK_PROJECT}-$service:$TAG"
      else
        pending+=("$service")
      fi
    done
    if [ -n "${pending[0]+x}" ]; then
      if ! build_wait_for_memory_recovery; then
        rm -rf "$BUILD_STATUS_DIR"
        return 1
      fi
      if ! build_serial_services "${pending[@]}"; then
        rm -rf "$BUILD_STATUS_DIR"
        return 1
      fi
    fi
  elif [ -n "${BUILD_FAILED_SERVICES[0]+x}" ]; then
    rm -rf "$BUILD_STATUS_DIR"
    return 1
  fi
  rm -rf "$BUILD_STATUS_DIR"
  return 0
}
