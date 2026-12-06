#!/usr/bin/env bash
# Idempotent first-time bootstrap for an isolated secondary LocalQA stack:
#   - next (default): root@192.168.111.66:/data/localqa-next, port 8490, BROWSER_SLOTS=15
#   - 34   (host 34): root@192.168.110.34:/data/localqa-34,   port 8490, BROWSER_SLOTS=6
#
# Never touches any other stack or tenant on the target host, never hardcodes or
# prints passwords/keys, and never overwrites existing config or secret files.
# Once bootstrapped, routine releases use:
#   deploy/66/deploy.sh --stack next   (or --stack 34)
set -euo pipefail
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
cd "$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel)"

usage() {
  cat <<'EOF'
Usage: deploy/66/init-next.sh [--stack next|34] [--dry-run] [--port <port>] [--slots <n>]
  Env: LQA66_STACK=next|34 (default: next), DEPLOY_HOST, DEPLOY_PROXY, ADMIN_INITIAL_EMAIL
EOF
}

STACK=${LQA66_STACK:-next}
DRY=0
USER_PORT=""
USER_SLOTS=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1; shift ;;
    --stack)
      [ "$#" -ge 2 ] || { echo "--stack requires a value (next|34)" >&2; usage >&2; exit 2; }
      STACK=$2
      shift 2
      ;;
    --stack=*)
      STACK=${1#--stack=}
      shift
      ;;
    --port)
      [ "$#" -ge 2 ] || { echo "--port requires an integer" >&2; exit 2; }
      USER_PORT=$2
      shift 2
      ;;
    --port=*)
      USER_PORT=${1#--port=}
      shift
      ;;
    --slots)
      [ "$#" -ge 2 ] || { echo "--slots requires an integer" >&2; exit 2; }
      USER_SLOTS=$2
      shift 2
      ;;
    --slots=*)
      USER_SLOTS=${1#--slots=}
      shift
      ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$STACK" in
  next)
    DEFAULT_HOST=root@192.168.111.66
    STACK_PROJECT=localqa-next
    PEER_PROJECT=localqa-test
    DEFAULT_PORT=8490
    DEFAULT_SLOTS=15
    ;;
  34)
    DEFAULT_HOST=root@192.168.110.34
    STACK_PROJECT=localqa-34
    PEER_PROJECT=""
    DEFAULT_PORT=8490
    DEFAULT_SLOTS=6
    ;;
  *)
    echo "invalid stack '$STACK' for init-next.sh: expected 'next' or '34'" >&2
    exit 2
    ;;
esac
export LQA66_STACK=$STACK

GATEWAY_PORT=${USER_PORT:-$DEFAULT_PORT}
BROWSER_SLOTS=${USER_SLOTS:-$DEFAULT_SLOTS}

[[ $GATEWAY_PORT =~ ^[0-9]+$ ]] && [ "$GATEWAY_PORT" -ge 1024 ] && [ "$GATEWAY_PORT" -le 65535 ] || {
  echo "invalid --port '$GATEWAY_PORT' (expected 1024..65535, not 8390)" >&2
  exit 2
}
if [ "$GATEWAY_PORT" -eq 8390 ]; then
  echo "refusing --port 8390 (reserved for the test stack)" >&2
  exit 2
fi
[[ $BROWSER_SLOTS =~ ^[0-9]+$ ]] && [ "$BROWSER_SLOTS" -ge 1 ] || {
  echo "invalid --slots '$BROWSER_SLOTS' (expected integer >= 1)" >&2
  exit 2
}

DATA_ROOT=${LQA_DATA_ROOT:-/data}
ROOT=$DATA_ROOT/$STACK_PROJECT
PEER_ROOT=""
if [ -n "$PEER_PROJECT" ]; then
  PEER_ROOT=$DATA_ROOT/$PEER_PROJECT
fi
HOST=${DEPLOY_HOST:-$DEFAULT_HOST}
HOST_ADDR=${HOST#*@}
PUBLIC_ORIGIN=${PUBLIC_ORIGIN:-http://$HOST_ADDR:$GATEWAY_PORT}
ADMIN_EMAIL=${ADMIN_INITIAL_EMAIL:-admin@localqa.internal}

SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=40)
if [ -n "${DEPLOY_PROXY:-}" ]; then SSH+=(-o "ProxyCommand=$DEPLOY_PROXY"); fi
remote() { "${SSH[@]}" "$HOST" "$@"; }

if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "tracked files have uncommitted changes; commit them first" >&2
  [ "$DRY" = 1 ] || exit 1
fi
git fetch --quiet origin
if ! upstream=$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null); then
  echo "HEAD has no upstream branch; check out a pushed branch first" >&2
  [ "$DRY" = 1 ] || exit 1
elif [ "$(git rev-parse HEAD)" != "$(git rev-parse "$upstream")" ]; then
  echo "HEAD differs from $upstream; push first" >&2
  [ "$DRY" = 1 ] || exit 1
fi

SHA=$(git rev-parse HEAD)
TAG=mo-next-$(git rev-parse --short=7 HEAD)

echo "bootstrap: $STACK_PROJECT ($HOST:$ROOT)"
echo "origin:    $PUBLIC_ORIGIN (BROWSER_SLOTS=$BROWSER_SLOTS)"
echo "release:   $SHA ($TAG)"
echo "volumes:   ${STACK_PROJECT}-pgdata, ${STACK_PROJECT}-data, ${STACK_PROJECT}-secrets"
if [ "$DRY" = 1 ]; then
  state=$(remote "if [ -d $ROOT ]; then echo existing; else echo uninitialized; fi" 2>/dev/null || echo unreachable)
  echo "state:     $state ($HOST_ADDR)"
  exit 0
fi

# 1. Ensure release archive exists under $ROOT/releases/<tag>:
#    reuse existing -> read-only local copy from same-host sibling stack -> compressed SSH stream.
if remote "test -f $ROOT/releases/$TAG/.deployment-revision"; then
  echo "releases/$TAG already present in $HOST_ADDR:$ROOT; reusing it"
elif [ -n "$PEER_ROOT" ] && [ "$PEER_ROOT" != "$ROOT" ] && remote "test -d $PEER_ROOT && (test -x $PEER_ROOT/dc.sh || test -f $PEER_ROOT/compose.yml) && test -f $PEER_ROOT/releases/$TAG/.deployment-revision && [ \"\$(tr -d '[:space:]' < $PEER_ROOT/releases/$TAG/.deployment-revision)\" = '$SHA' ]"; then
  remote "set -e
    mkdir -p $ROOT/releases $ROOT/deploy-logs
    chmod 755 $ROOT
    d=$ROOT/releases/$TAG
    rm -rf \$d.part
    cp -a $PEER_ROOT/releases/$TAG \$d.part
    chmod u+w \$d.part \$d.part/.deployment-revision \$d.part/.deployment-changes 2>/dev/null || true
    echo $SHA > \$d.part/.deployment-revision
    echo '${SHA:0:7} initial $STACK_PROJECT bootstrap' > \$d.part/.deployment-changes
    mv \$d.part \$d"
  echo "copied $ROOT/releases/$TAG from $PEER_ROOT on $HOST_ADDR (same revision $SHA)"
else
  if command -v xz >/dev/null 2>&1; then
    compress_cmd=(xz -6)
    decompress_cmd="xz -dc"
    codec="xz"
  else
    compress_cmd=(gzip -9)
    decompress_cmd="gzip -dc"
    codec="gzip"
  fi
  git archive --format=tar HEAD | "${compress_cmd[@]}" | remote "set -e
    mkdir -p $ROOT/releases $ROOT/deploy-logs
    chmod 755 $ROOT
    d=$ROOT/releases/$TAG
    rm -rf \$d.part && mkdir -p \$d.part && $decompress_cmd | tar -x -m -C \$d.part
    echo $SHA > \$d.part/.deployment-revision
    echo '${SHA:0:7} initial $STACK_PROJECT bootstrap' > \$d.part/.deployment-changes
    mv \$d.part \$d"
  echo "uploaded $HOST_ADDR:$ROOT/releases/$TAG ($codec)"
fi

# 2. Stage and execute the remote bootstrap script from file (with stdin closed)
#    so child docker / docker-compose processes can never consume script lines.
init_runner=$ROOT/deploy-logs/init-$STACK-$TAG.sh
remote "mkdir -p $ROOT/deploy-logs && cat > $init_runner && chmod 755 $init_runner" <<'REMOTE_INIT'
set -euo pipefail
case ":${PATH:-}:" in
  *:/usr/local/docker:*) ;;
  *) [ -d /usr/local/docker ] && export PATH="/usr/local/docker:${PATH:-}" ;;
esac
TAG=$1
SHA=$2
GATEWAY_PORT=$3
BROWSER_SLOTS=$4
PUBLIC_ORIGIN=$5
ADMIN_EMAIL=$6
STACK=$7
STACK_PROJECT=$8
ROOT=$9

REL=releases/$TAG
export COMPOSE_PROJECT_NAME=$STACK_PROJECT

mkdir -p "$ROOT/deploy-logs"
cd "$ROOT"
say() { echo "$(date +%T) [init-$STACK] $*"; }

# Check port availability unless ${STACK_PROJECT}-gateway-1 already owns it.
if ss -ltn | awk '{print $4}' | grep -Eq "(^|:)${GATEWAY_PORT}\$"; then
  if ! docker ps --format '{{.Names}} {{.Ports}}' | grep -Eq "^${STACK_PROJECT}-gateway-1 .*:${GATEWAY_PORT}->"; then
    echo "port $GATEWAY_PORT is already in use by another process; choose another --port" >&2
    exit 1
  fi
fi

mem_available_mb() {
  [ -r /proc/meminfo ] || return 0
  awk '/^MemAvailable:/{print int($2/1024); exit}' /proc/meminfo
}

build_batch() {
  local pids=() s watcher failed=0 p avail n lowmem_flag
  avail=$(mem_available_mb)
  if [ -n "$avail" ] && [ "$avail" -lt 1500 ]; then
    say "LOW MEMORY (${avail}M available < 1500M); refusing to start builds"
    exit 1
  fi
  for s in "$@"; do
    if docker image inspect "${STACK_PROJECT}-$s:$TAG" >/dev/null 2>&1; then
      say "image ${STACK_PROJECT}-$s:$TAG already exists; reusing"
      continue
    fi
    say "building ${STACK_PROJECT}-$s:$TAG"
    (cd "$REL" && DOCKER_BUILDKIT=0 docker build -f "deploy/images/$s.Dockerfile" \
      --build-arg NPM_REGISTRY=https://registry.npmmirror.com \
      -t "${STACK_PROJECT}-$s:$TAG" .) > "deploy-logs/$TAG-$s.build.log" 2>&1 &
    pids+=("$!:$s")
  done
  [ -n "${pids[0]+x}" ] || return 0
  lowmem_flag="deploy-logs/.lowmem-init-$TAG.$$"
  rm -f "$lowmem_flag"
  (
    n=0
    while sleep 3; do
      avail=$(mem_available_mb)
      [ -n "$avail" ] || continue
      n=$((n + 1))
      [ $((n % 10)) = 0 ] && say "memory available ${avail}M"
      if [ "$avail" -lt 1500 ]; then
        : > "$lowmem_flag"
        say "LOW MEMORY (${avail}M available < 1500M); stopping ${STACK_PROJECT} builds"
        pkill -f "[-]t ${STACK_PROJECT}-[a-z]*:$TAG" || true
        exit 0
      fi
    done
  ) &
  watcher=$!
  for p in ${pids[@]+"${pids[@]}"}; do
    if wait "${p%%:*}" && [ ! -f "$lowmem_flag" ]; then
      say "built ${p#*:}"
    else
      say "BUILD FAILED ${p#*:}; tail of deploy-logs/$TAG-${p#*:}.build.log:"
      tail -n 25 "deploy-logs/$TAG-${p#*:}.build.log" || true
      failed=1
    fi
  done
  { kill "$watcher" && wait "$watcher"; } 2>/dev/null || true
  rm -f "$lowmem_flag"
  [ "$failed" = 0 ] || exit 1
}

init_avail=$(mem_available_mb)
if [ "$STACK" = 34 ] || { [ -n "$init_avail" ] && [ "$init_avail" -lt 6000 ]; }; then
  say "serial build mode (MemAvailable=${init_avail:-unknown}M, stack=$STACK)"
  for s in api orchestrator worker web; do
    build_batch "$s"
  done
else
  build_batch api orchestrator
  build_batch worker web
fi
for s in api orchestrator worker web; do
  if ! docker image inspect "${STACK_PROJECT}-$s:latest" >/dev/null 2>&1; then
    docker tag "${STACK_PROJECT}-$s:$TAG" "${STACK_PROJECT}-$s:latest"
  fi
done

# Create isolated external volumes (idempotent) and initialize secrets without
# emitting or persisting any credential to stdout, logs, or disk outside the volume.
for vol in pgdata data secrets; do
  docker volume create "${STACK_PROJECT}-${vol}" >/dev/null
done
docker run --rm --network none --user 0:0 \
  -v "${STACK_PROJECT}-data:/data" \
  --entrypoint chown "${STACK_PROJECT}-api:$TAG" 1001:1001 /data < /dev/null
docker run --rm --network none --user 0:0 \
  -v "${STACK_PROJECT}-secrets:/secrets" \
  -v "$ROOT/$REL/deploy/scripts:/scripts:ro" \
  --entrypoint node "${STACK_PROJECT}-api:$TAG" /scripts/init-dev-secrets.mjs < /dev/null

if [ ! -e "$ROOT/dc.sh" ]; then
  cat > "$ROOT/dc.sh" <<EOF
#!/bin/bash
case ":\${PATH:-}:" in
  *:/usr/local/docker:*) ;;
  *) [ -d /usr/local/docker ] && export PATH="/usr/local/docker:\${PATH:-}" ;;
esac
export COMPOSE_PROJECT_NAME=${STACK_PROJECT}
exec docker-compose -p ${STACK_PROJECT} -f ${ROOT}/compose.yml "\$@"
EOF
  chmod 755 "$ROOT/dc.sh"
fi

if [ ! -e "$ROOT/nginx.conf" ]; then
  cat > "$ROOT/nginx.conf" <<'EOF'
events {
  worker_connections 1024;
}

http {
  include /etc/nginx/mime.types;
  default_type application/octet-stream;

  sendfile on;
  tcp_nopush on;
  tcp_nodelay on;
  keepalive_timeout 65;
  client_max_body_size 35M;

  add_header X-Content-Type-Options nosniff always;
  add_header X-Frame-Options SAMEORIGIN always;
  add_header Referrer-Policy strict-origin-when-cross-origin always;

  map $uri $cache_control {
    default "no-cache, no-store, must-revalidate";
    ~^/api/ "";
    ~^/internal/ "";
    ~^/assets/ "public, max-age=31536000, immutable";
    /healthz "";
    /readyz "";
  }
  add_header Cache-Control $cache_control always;

  server {
    listen 80;
    server_name _;

    location ^~ /internal/ {
      access_log off;
      return 404;
    }

    location /healthz {
      access_log off;
      default_type text/plain;
      return 200 "healthy\n";
    }

    location /readyz {
      proxy_pass http://api:3000/readyz;
      proxy_set_header Host $http_host;
      proxy_set_header X-Real-IP $remote_addr;
      proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
      proxy_set_header X-Forwarded-Proto $scheme;
    }

    location ~ ^/api/v1/runs/[^/]+/events$ {
      proxy_pass http://api:3000;
      proxy_http_version 1.1;
      proxy_set_header Connection '';
      proxy_set_header Host $http_host;
      proxy_set_header X-Real-IP $remote_addr;
      proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
      proxy_set_header X-Forwarded-Proto $scheme;
      proxy_buffering off;
      proxy_cache off;
      chunked_transfer_encoding off;
      proxy_read_timeout 24h;
    }

    location /api/ {
      proxy_pass http://api:3000;
      proxy_http_version 1.1;
      proxy_set_header Host $http_host;
      proxy_set_header X-Real-IP $remote_addr;
      proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
      proxy_set_header X-Forwarded-Proto $scheme;
      proxy_read_timeout 150s;
    }

    location / {
      proxy_pass http://web:8080;
      proxy_http_version 1.1;
      proxy_set_header Host $http_host;
      proxy_set_header X-Real-IP $remote_addr;
      proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
      proxy_set_header X-Forwarded-Proto $scheme;
    }
  }
}
EOF
fi

if [ ! -e "$ROOT/compose.yml" ]; then
  cat > "$ROOT/compose.yml" <<EOF
name: ${STACK_PROJECT}

x-app-env: &app_env
  DATABASE_URL_FILE: /run/secrets/database_url
  MASTER_KEY_FILE: /run/secrets/kek.json
  WORKER_IDENTITY_FILE: /run/secrets/worker_identity.json
  SERVICE_IDENTITY_FILE: /run/secrets/service_identity.json
  DATA_DIR: /var/localqa/data
  PUBLIC_ORIGIN: ${PUBLIC_ORIGIN}
  BROWSER_SLOTS: '${BROWSER_SLOTS}'
  EVENT_RETENTION_DAYS: '30'
  REPORT_RETENTION_DAYS: '90'
  ARTIFACT_RETENTION_DAYS: '30'
  AUDIT_RETENTION_DAYS: '180'

services:
  postgres:
    image: postgres:18-alpine
    container_name: ${STACK_PROJECT}-postgres-1
    restart: unless-stopped
    environment:
      POSTGRES_USER: localqa
      POSTGRES_DB: localqa
      POSTGRES_PASSWORD_FILE: /run/secrets/postgres_password
    volumes:
      - pgdata:/var/lib/postgresql
      - secrets:/run/secrets:ro
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U localqa -d localqa']
      interval: 5s
      timeout: 3s
      retries: 15
      start_period: 5s

  api:
    image: ${STACK_PROJECT}-api:latest
    container_name: ${STACK_PROJECT}-api-1
    restart: unless-stopped
    read_only: true
    user: '1001:1001'
    tmpfs:
      - /tmp:rw,nosuid,size=64m
      - /home/localqa:rw,nosuid,size=64m,mode=1777
    environment: *app_env
    volumes:
      - data:/var/localqa/data:rw
      - secrets:/run/secrets:ro
    healthcheck:
      test: ['CMD', 'node', '/app/deploy/images/check.mjs', 'api', 'ready']
      interval: 10s
      timeout: 5s
      retries: 6
      start_period: 15s
    depends_on:
      postgres:
        condition: service_healthy

  orchestrator:
    image: ${STACK_PROJECT}-orchestrator:latest
    container_name: ${STACK_PROJECT}-orchestrator-1
    restart: unless-stopped
    read_only: true
    user: '1001:1001'
    tmpfs:
      - /tmp:rw,nosuid,size=64m
      - /home/localqa:rw,nosuid,size=64m,mode=1777
    environment: *app_env
    volumes:
      - data:/var/localqa/data:rw
      - secrets:/run/secrets:ro
    healthcheck:
      test: ['CMD', 'node', '/app/deploy/images/check.mjs', 'orchestrator', 'ready']
      interval: 15s
      timeout: 5s
      retries: 5
      start_period: 10s
    depends_on:
      postgres:
        condition: service_healthy
      api:
        condition: service_healthy

  worker:
    image: ${STACK_PROJECT}-worker:latest
    container_name: ${STACK_PROJECT}-worker-1
    init: true
    restart: unless-stopped
    read_only: true
    user: '1001:1001'
    cap_add:
      - SYS_ADMIN
    shm_size: '256m'
    tmpfs:
      - /tmp:rw,noexec,nosuid,size=512m
      - /var/localqa/scratch:rw,nosuid,size=512m,mode=1777
    environment:
      <<: *app_env
      HOME: /var/localqa/scratch
      TMPDIR: /tmp
      PLAYWRIGHT_BROWSERS_PATH: /ms-playwright
    volumes:
      - data:/var/localqa/data:rw
      - secrets:/run/secrets:ro
    healthcheck:
      test: ['CMD', 'node', '/app/deploy/images/check.mjs', 'worker', 'ready']
      interval: 15s
      timeout: 5s
      retries: 5
      start_period: 15s
    depends_on:
      api:
        condition: service_healthy

  web:
    image: ${STACK_PROJECT}-web:latest
    container_name: ${STACK_PROJECT}-web-1
    restart: unless-stopped
    read_only: true
    user: '1001:1001'
    tmpfs:
      - /tmp:rw,nosuid,size=64m
      - /home/localqa:rw,nosuid,size=64m,mode=1777
    healthcheck:
      test: ['CMD', 'node', '/app/web-entry.mjs', '--check']
      interval: 10s
      timeout: 5s
      retries: 5
      start_period: 5s

  gateway:
    image: nginx:1.27-alpine
    container_name: ${STACK_PROJECT}-gateway-1
    restart: unless-stopped
    ports:
      - '${GATEWAY_PORT}:80'
    volumes:
      - ./nginx.conf:/etc/nginx/nginx.conf:ro
    healthcheck:
      test: ['CMD-SHELL', 'wget -q --spider http://127.0.0.1:80/healthz || exit 1']
      interval: 10s
      timeout: 5s
      retries: 5
      start_period: 5s
    depends_on:
      web:
        condition: service_healthy
      api:
        condition: service_healthy

volumes:
  pgdata:
    name: ${STACK_PROJECT}-pgdata
    external: true
  data:
    name: ${STACK_PROJECT}-data
    external: true
  secrets:
    name: ${STACK_PROJECT}-secrets
    external: true

networks:
  default:
    name: ${STACK_PROJECT}_default
EOF
fi

[ -L "$ROOT/src" ] || ln -sfn "$REL" "$ROOT/src"

if [ ! -e "$ROOT/README.txt" ]; then
  cat > "$ROOT/README.txt" <<EOF
LocalQA 环境 (${STACK_PROJECT})
目录：${ROOT}
入口：${PUBLIC_ORIGIN}
并发槽位：BROWSER_SLOTS=${BROWSER_SLOTS}
包装脚本：${ROOT}/dc.sh（显式锁定 COMPOSE_PROJECT_NAME=${STACK_PROJECT}）
日常部署：deploy/66/deploy.sh --stack ${STACK}

== 版本与回滚 ==
【$(date '+%F %H:%M')，init-${STACK}】初始建栈 = ${REL}（镜像 :${TAG}，提交 ${SHA}）。
EOF
fi

./dc.sh up -d postgres
for _ in $(seq 1 60); do
  state=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "${STACK_PROJECT}-postgres-1" 2>/dev/null || echo missing)
  [ "$state" = healthy ] && break
  sleep 2
done
[ "$state" = healthy ] || { say "postgres failed to become healthy ($state)"; exit 1; }

./dc.sh run -T --rm --no-deps --entrypoint node api /app/deploy/scripts/migrate.mjs < /dev/null
rc=0
./dc.sh run -T --rm --no-deps -e "ADMIN_INITIAL_EMAIL=$ADMIN_EMAIL" \
  --entrypoint node api /app/deploy/scripts/bootstrap-admin.mjs < /dev/null || rc=$?
if [ "$rc" -eq 2 ]; then
  say "admin already bootstrapped; keeping existing account"
elif [ "$rc" -ne 0 ]; then
  exit "$rc"
fi

./dc.sh up -d < /dev/null
for s in postgres api orchestrator worker web gateway; do
  state=unknown
  for _ in $(seq 1 90); do
    state=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "${STACK_PROJECT}-$s-1" 2>/dev/null || echo missing)
    [ "$state" = healthy ] && break
    sleep 2
  done
  [ "$state" = healthy ] || { say "$s failed to become healthy ($state)"; exit 1; }
  say "$s healthy"
done
say "BOOTSTRAP-DONE $PUBLIC_ORIGIN ($TAG)"
REMOTE_INIT

remote "bash '$init_runner' '$TAG' '$SHA' '$GATEWAY_PORT' '$BROWSER_SLOTS' '$PUBLIC_ORIGIN' '$ADMIN_EMAIL' '$STACK' '$STACK_PROJECT' '$ROOT' < /dev/null"
