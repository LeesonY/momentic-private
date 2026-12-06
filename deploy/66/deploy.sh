#!/usr/bin/env bash
# Deploy the pushed HEAD of this checkout to a LocalQA stack:
#   - test (default): root@192.168.111.66:/data/localqa-test, http://192.168.111.66:8390
#   - next (canary):  root@192.168.111.66:/data/localqa-next, http://192.168.111.66:8490
#   - 34   (host 34): root@192.168.110.34:/data/localqa-34,   http://192.168.110.34:8490
#
# Recommended rollout flow for every new commit:
#   LQA66_STACK=next deploy/66/deploy.sh    # 1) canary on localqa-next (:8490)
#   deploy/66/deploy.sh                     # 2) promote to localqa-test (:8390)
#   deploy/66/deploy.sh --stack 34          # 3) roll out to localqa-34 (110.34:8490)
#
# Only the services whose code changed since the release running on the target
# stack are rebuilt (in parallel when memory permits, serially on low-memory
# hosts such as 34). The host side (deploy/66/remote.sh) refuses to swap while
# jobs are running, backs up the database, keeps the old images as :before-<tag>,
# waits for the new containers to be healthy and rolls back on any failure.
#
#   deploy/66/deploy.sh                     rebuild what changed, deploy to test
#   deploy/66/deploy.sh --stack next        rebuild what changed, deploy to next
#   deploy/66/deploy.sh --stack 34          rebuild what changed, deploy to 34
#   deploy/66/deploy.sh --dry-run           print the plan only
#   deploy/66/deploy.sh --all               rebuild all four services
#   deploy/66/deploy.sh --force             swap even while jobs run (interrupted)
#
# Env: LQA66_STACK (test|next|34, default test); DEPLOY_HOST (defaults to
# root@192.168.111.66 for test/next and root@192.168.110.34 for 34);
# DEPLOY_PROXY, an ssh ProxyCommand such as
# '/usr/bin/nc -X 5 -x 127.0.0.1:6790 %h %p' when the LAN is only reachable
# through a SOCKS proxy.
set -euo pipefail
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
cd "$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel)"

usage() {
  cat <<'EOF'
Usage: deploy/66/deploy.sh [--stack test|next|34] [--dry-run] [--all] [--force]
  Env: LQA66_STACK=test|next|34 (default: test), DEPLOY_HOST, DEPLOY_PROXY
EOF
}

STACK=${LQA66_STACK:-test}
ALL=0 DRY=0 FORCE=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --all) ALL=1; shift ;;
    --dry-run) DRY=1; shift ;;
    --force) FORCE=1; shift ;;
    --stack)
      [ "$#" -ge 2 ] || { echo "--stack requires a value (test|next|34)" >&2; usage >&2; exit 2; }
      STACK=$2
      shift 2
      ;;
    --stack=*)
      STACK=${1#--stack=}
      shift
      ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$STACK" in
  test)
    DEFAULT_HOST=root@192.168.111.66
    STACK_PROJECT=localqa-test
    PEER_PROJECT=localqa-next
    GATEWAY_PORT=8390
    ;;
  next)
    DEFAULT_HOST=root@192.168.111.66
    STACK_PROJECT=localqa-next
    PEER_PROJECT=localqa-test
    GATEWAY_PORT=8490
    ;;
  34)
    DEFAULT_HOST=root@192.168.110.34
    STACK_PROJECT=localqa-34
    PEER_PROJECT=""
    GATEWAY_PORT=8490
    ;;
  *)
    echo "invalid LQA66_STACK '$STACK': expected 'test', 'next' or '34'" >&2
    exit 2
    ;;
esac
export LQA66_STACK=$STACK

HOST=${DEPLOY_HOST:-$DEFAULT_HOST}
HOST_LABEL=${HOST#*@}
DATA_ROOT=${LQA_DATA_ROOT:-/data}
ROOT=$DATA_ROOT/$STACK_PROJECT
PEER_ROOT=""
if [ -n "$PEER_PROJECT" ]; then
  PEER_ROOT=$DATA_ROOT/$PEER_PROJECT
fi
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=40)
if [ -n "${DEPLOY_PROXY:-}" ]; then SSH+=(-o "ProxyCommand=$DEPLOY_PROXY"); fi
remote() { "${SSH[@]}" "$HOST" "$@"; }
PNPM=(npx --yes pnpm@10.34.0)
ALL_SERVICES="api orchestrator worker web"

# Only committed and pushed code goes to the target host, so local, GitHub and remote match.
if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "tracked files have uncommitted changes; commit them first" >&2
  [ $DRY = 1 ] || exit 1
fi
git fetch --quiet origin
if ! upstream=$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null); then
  echo "HEAD has no upstream branch; check out a pushed branch first" >&2
  [ $DRY = 1 ] || exit 1
elif [ "$(git rev-parse HEAD)" != "$(git rev-parse "$upstream")" ]; then
  echo "HEAD differs from $upstream; push first" >&2
  [ $DRY = 1 ] || exit 1
fi
SHA=$(git rev-parse HEAD)
TAG=mo-next-$(git rev-parse --short=7 HEAD)

# Revision of the release running on the target host (full or short SHA).
BASE=$(remote "cat $ROOT/src/.deployment-revision 2>/dev/null || basename \"\$(readlink $ROOT/src 2>/dev/null)\" 2>/dev/null || true" | tr -d '[:space:]')
BASE=${BASE#mo-next-}

pick() {
  local base=$1 out="" f rel
  add() { case " $out " in *" $1 "*) ;; *) out="$out $1" ;; esac; }
  if [ $ALL = 1 ] || ! git cat-file -e "$base^{commit}" 2>/dev/null; then
    echo $ALL_SERVICES
    return
  fi
  while IFS= read -r f; do
    case $f in
      package.json | pnpm-lock.yaml | pnpm-workspace.yaml | tsconfig.base.json | .npmrc)
        for s in $ALL_SERVICES; do add "$s"; done ;;
      deploy/images/web*) add web ;;
      deploy/images/api*) add api ;;
      deploy/images/orchestrator*) add orchestrator ;;
      deploy/images/worker*) add worker ;;
      deploy/images/* | deploy/scripts/*) add api; add orchestrator; add worker ;;
      deploy/config/*) echo "note: $f changed; $HOST_LABEL keeps its own gateway nginx.conf" >&2 ;;
    esac
  done < <(git diff --name-only "$base" HEAD)
  # Changed workspace packages plus every package depending on them.
  while IFS= read -r f; do
    rel=${f#"$PWD"/}
    case $rel in
      apps/api) add api ;;
      packages/orchestrator) add orchestrator ;;
      apps/worker) add worker ;;
      apps/web) add web ;;
    esac
  done < <("${PNPM[@]}" ls -r --depth -1 --parseable --filter "...[$base]" \
    --changed-files-ignore-pattern '**/test/**' \
    --changed-files-ignore-pattern '**/*.test.*')
  echo $out
}
SERVICES=$(pick "$BASE")

echo "target:   $STACK ($HOST:$ROOT, port $GATEWAY_PORT)"
echo "running:  ${BASE:-(none)} ($HOST_LABEL [$STACK])"
echo "deploy:   $SHA ($TAG)"
if [ -n "$BASE" ]; then
  { git --no-pager log --oneline --no-decorate "$BASE..HEAD" 2>/dev/null || true; } | head -20 | sed 's/^/          /'
fi
echo "rebuild:  ${SERVICES:-(nothing)}"
[ $DRY = 1 ] && exit 0
if [ -z "$SERVICES" ]; then
  echo "no service changed since $BASE on $HOST_LABEL [$STACK]; nothing to deploy"
  exit 0
fi

# Prepare releases/<tag>:
#   1) reuse if already in target stack;
#   2) copy locally on the same host (read-only from a valid sibling stack on
#      that host, e.g. promoting next -> test on 66 in ~0.1s; disabled when no
#      same-host sibling stack exists, such as stack 34);
#   3) otherwise stream a compressed git archive over SSH with keepalives so slow
#      SOCKS links do not hit Broken pipe timeouts.
changes=""
if [ -n "$BASE" ]; then
  changes=$({ git --no-pager log --format='%h %s' --no-decorate "$BASE..HEAD" 2>/dev/null || true; } | head -20)
fi
if remote "test -f $ROOT/releases/$TAG/.deployment-revision"; then
  echo "releases/$TAG already on $HOST_LABEL [$STACK]; reusing it"
elif [ -n "$PEER_ROOT" ] && [ "$PEER_ROOT" != "$ROOT" ] && remote "test -d $PEER_ROOT && (test -x $PEER_ROOT/dc.sh || test -f $PEER_ROOT/compose.yml) && test -f $PEER_ROOT/releases/$TAG/.deployment-revision && [ \"\$(tr -d '[:space:]' < $PEER_ROOT/releases/$TAG/.deployment-revision)\" = '$SHA' ]"; then
  remote "set -e
    mkdir -p $ROOT/releases
    d=$ROOT/releases/$TAG
    rm -rf \$d.part
    cp -a $PEER_ROOT/releases/$TAG \$d.part
    chmod u+w \$d.part \$d.part/.deployment-revision \$d.part/.deployment-changes 2>/dev/null || true
    echo $SHA > \$d.part/.deployment-revision
    cat > \$d.part/.deployment-changes <<'CHANGES'
$changes
CHANGES
    mv \$d.part \$d"
  echo "copied releases/$TAG from $PEER_ROOT to $ROOT on $HOST_LABEL (same revision $SHA)"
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
    mkdir -p $ROOT/releases
    d=$ROOT/releases/$TAG
    rm -rf \$d.part && mkdir -p \$d.part && $decompress_cmd | tar -x -m -C \$d.part
    echo $SHA > \$d.part/.deployment-revision
    cat > \$d.part/.deployment-changes <<'CHANGES'
$changes
CHANGES
    mv \$d.part \$d"
  echo "uploaded releases/$TAG to $HOST_LABEL:$ROOT ($codec)"
fi

# Stage the local stack-aware remote.sh into deploy-logs/remote-<tag>.sh before
# detaching. Even if releases/<tag> comes from an older commit whose archived
# deploy/66/remote.sh hardcoded /data/localqa-test, the runner executed remotely
# is guaranteed to honor LQA66_STACK and never touch another stack.
log=$ROOT/deploy-logs/$TAG.log
runner=$ROOT/deploy-logs/remote-$TAG.sh
pid=$(remote "set -e
  mkdir -p $ROOT/deploy-logs
  cat > $runner
  chmod 755 $runner
  grep -q 'LQA66_STACK' $runner
  if [ '$STACK' = 34 ]; then grep -q 'localqa-34' $runner; fi
  cd $ROOT
  LQA66_STACK=$STACK setsid nohup bash $runner $TAG '$SERVICES' $FORCE > $log 2>&1 < /dev/null &
  echo \$!" < "$SCRIPT_DIR/remote.sh")
echo "running on $HOST_LABEL [$STACK] (pid $pid); log: $log"
remote "tail -n +1 -f --pid=$pid $log" || true
last=$(remote "tail -n 1 $log" || true)
case $last in
  DEPLOY-DONE*) exit 0 ;;
  DEPLOY-FAILED*) exit 1 ;;
  *)
    echo "lost the log stream or the deploy stopped without a result; check: ssh $HOST tail -f $log" >&2
    exit 1
    ;;
esac
