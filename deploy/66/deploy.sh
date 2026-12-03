#!/usr/bin/env bash
# Deploy the pushed HEAD of this checkout to the 66 test host (LocalQA under
# /data/localqa-test, http://192.168.111.66:8390).
#
# Only the services whose code changed since the release running on 66 are
# rebuilt, in parallel. The host side (deploy/66/remote.sh) refuses to swap
# while jobs are running, backs up the database, keeps the old images as
# :before-<tag>, waits for the new containers to be healthy and rolls back on
# any failure.
#
#   deploy/66/deploy.sh              rebuild what changed, then deploy
#   deploy/66/deploy.sh --dry-run    print the plan only
#   deploy/66/deploy.sh --all        rebuild all four services
#   deploy/66/deploy.sh --force      swap even while jobs run (they are interrupted)
#
# Env: DEPLOY_HOST (default root@192.168.111.66); DEPLOY_PROXY, an ssh
# ProxyCommand such as '/usr/bin/nc -X 5 -x 127.0.0.1:6790 %h %p' when the LAN
# is only reachable through a SOCKS proxy.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
HOST=${DEPLOY_HOST:-root@192.168.111.66}
ROOT=/data/localqa-test
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=30)
if [ -n "${DEPLOY_PROXY:-}" ]; then SSH+=(-o "ProxyCommand=$DEPLOY_PROXY"); fi
remote() { "${SSH[@]}" "$HOST" "$@"; }
PNPM=(npx --yes pnpm@10.34.0)
ALL_SERVICES="api orchestrator worker web"

ALL=0 DRY=0 FORCE=0
for arg in "$@"; do
  case $arg in
    --all) ALL=1 ;;
    --dry-run) DRY=1 ;;
    --force) FORCE=1 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

# Only committed and pushed code goes to 66, so local, GitHub and 66 match.
if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "tracked files have uncommitted changes; commit them first" >&2
  [ $DRY = 1 ] || exit 1
fi
git fetch --quiet origin
upstream=$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}')
if [ "$(git rev-parse HEAD)" != "$(git rev-parse "$upstream")" ]; then
  echo "HEAD differs from $upstream; push first" >&2
  [ $DRY = 1 ] || exit 1
fi
SHA=$(git rev-parse HEAD)
TAG=mo-next-$(git rev-parse --short=7 HEAD)

# Revision of the release running on 66 (full or short SHA).
BASE=$(remote "cat $ROOT/src/.deployment-revision 2>/dev/null || basename \"\$(readlink $ROOT/src)\"" | tr -d '[:space:]')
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
      deploy/config/*) echo "note: $f changed; 66 keeps its own gateway nginx.conf" >&2 ;;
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

echo "66 runs:  $BASE"
echo "deploy:   $SHA ($TAG)"
git --no-pager log --oneline --no-decorate "$BASE..HEAD" 2>/dev/null | head -20 | sed 's/^/          /'
echo "rebuild:  ${SERVICES:-(nothing)}"
[ $DRY = 1 ] && exit 0
if [ -z "$SERVICES" ]; then
  echo "no service changed since $BASE; nothing to deploy"
  exit 0
fi

# Upload the commit as releases/<tag> (skipped when it is already there).
if remote "test -f $ROOT/releases/$TAG/.deployment-revision"; then
  echo "releases/$TAG already on 66; reusing it"
else
  changes=$(git --no-pager log --format='%h %s' --no-decorate "$BASE..HEAD" 2>/dev/null | head -20 || true)
  git archive --format=tar HEAD | remote "set -e
    d=$ROOT/releases/$TAG
    rm -rf \$d.part && mkdir -p \$d.part && tar -x -m -C \$d.part
    echo $SHA > \$d.part/.deployment-revision
    cat > \$d.part/.deployment-changes <<'CHANGES'
$changes
CHANGES
    mv \$d.part \$d"
  echo "uploaded releases/$TAG"
fi

# Run the host side detached, so a dropped ssh session does not stop it.
log=$ROOT/deploy-logs/$TAG.log
pid=$(remote "mkdir -p $ROOT/deploy-logs && cd $ROOT && setsid nohup bash releases/$TAG/deploy/66/remote.sh $TAG '$SERVICES' $FORCE > $log 2>&1 < /dev/null & echo \$!")
echo "running on 66 (pid $pid); log: $log"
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
