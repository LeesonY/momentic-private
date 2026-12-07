#!/usr/bin/env bash
# Run deployed LocalQA tests on 66 without using the running services.
# DEPLOY_HOST and DEPLOY_PROXY have the same meaning as in deploy.sh.
set -euo pipefail

usage() {
  printf '%s\n' 'Usage: deploy/66/test.sh [--stack test|next] [--suite unit|chromium|pg|all] [--sha <short-sha> | --commit [<rev>] | --head]'
}

bad_args() {
  printf '%s\n' "$*" >&2
  usage >&2
  exit 2
}

local_fail() {
  printf 'test66: %s\n' "$*" >&2
  exit 1
}

# Files a --commit overlay may add, change or delete: tests, test runners,
# their data, deploy/66/test.sh itself, docs/** and Markdown. No image build
# compiles them (every tsconfig compiles only src/**/*.ts), so the deployed
# artifacts still match. Everything else (sources, migrations, manifests,
# non-test scripts, deploy scripts and images) needs a deploy first.
# The REMOTE script below repeats this function verbatim; keep them equal.
is_overlay_path() {
  local p=$1
  local re_pkg_test='^(apps|packages)/[^/]+/(test|tests)/.+'
  local re_pkg_script_test='^(apps|packages)/[^/]+/scripts/(test-[^/]+|test[A-Z][^/]*|.+\.(test|spec|integration))\.(mjs|cjs|js)$'
  local re_pkg_root_test='^(apps|packages)/[^/]+/[^/]+\.(test|spec|integration)\.(mjs|cjs|js)$'
  local re_root_scripts='^scripts/(test-[^/]+|test/.+|[^/]+\.(test|spec|integration)\.(mjs|cjs|js))$'

  [ -n "$p" ] || return 1
  case "/$p/" in
    (//*|*/../*|*/./*|*//*) return 1 ;;
  esac
  case "$p" in
    (/*|*/) return 1 ;;
    (*.ts|*.tsx|*.mts|*.cts) return 1 ;;
    (package.json|*/package.json|package-lock.json|*/package-lock.json|pnpm-lock.yaml|pnpm-workspace.yaml|.npmrc) return 1 ;;
    (tsconfig.json|tsconfig.*.json|*/tsconfig.json|*/tsconfig.*.json) return 1 ;;
    (apps/*/src/*|packages/*/src/*|packages/storage/migrations/*) return 1 ;;
    (node_modules/*|*/node_modules/*|dist/*|*/dist/*) return 1 ;;
    (docs/*|*.md) return 0 ;;
    (deploy/images/*|deploy/scripts/*|deploy/config/*) return 1 ;;
  esac
  if [ "$p" = "deploy/66/test.sh" ]; then
    return 0
  fi
  if [[ $p =~ $re_pkg_test ]] ||
     [[ $p =~ $re_pkg_script_test ]] ||
     [[ $p =~ $re_pkg_root_test ]] ||
     [[ $p =~ $re_root_scripts ]]; then
    return 0
  fi
  return 1
}

stack=${LQA66_STACK:-test}
suite=all
sha=current
sha_explicit=0
commit_mode=0
commit_rev=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --stack)
      [ "$#" -ge 2 ] || bad_args '--stack requires a value (test|next)'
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
      sha_explicit=1
      shift 2
      ;;
    --sha=*)
      sha=${1#--sha=}
      [[ $sha =~ ^[0-9a-f]{7,40}$ ]] || bad_args '--sha must be 7–40 lowercase hexadecimal digits'
      sha_explicit=1
      shift
      ;;
    --commit)
      commit_mode=1
      if [ "$#" -ge 2 ] && [[ $2 != -* ]]; then
        [ -n "$2" ] || bad_args '--commit requires a non-empty revision'
        commit_rev=$2
        shift 2
      else
        commit_rev=HEAD
        shift
      fi
      ;;
    --commit=*)
      commit_mode=1
      commit_rev=${1#--commit=}
      [ -n "$commit_rev" ] || bad_args '--commit requires a non-empty revision'
      [[ $commit_rev != -* ]] || bad_args "--commit revision must not start with '-': $commit_rev"
      shift
      ;;
    --head)
      commit_mode=1
      commit_rev=HEAD
      shift
      ;;
    -h|--help) usage; exit 0 ;;
    *) bad_args "unknown option: $1" ;;
  esac
done

if [ "$sha_explicit" = 1 ] && [ "$commit_mode" = 1 ]; then
  bad_args '--sha and --commit cannot be used together'
fi

case "$stack" in
  test|next)
    default_host=root@192.168.111.66
    ;;
  *)
    bad_args "invalid LQA66_STACK '$stack': expected 'test' or 'next'"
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

commit_sha=
base_sha=
payload_file=
ssh_pid=
cleanup_local() {
  if [ -n "$ssh_pid" ]; then
    kill "$ssh_pid" 2>/dev/null || true
  fi
  if [ -n "$payload_file" ]; then
    rm -f -- "$payload_file" 2>/dev/null || true
  fi
}
trap cleanup_local EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

if [ "$commit_mode" = 1 ]; then
  if [ -n "${LQA_GIT_REPO:-}" ]; then
    repo_root=$(git -C "$LQA_GIT_REPO" rev-parse --show-toplevel 2>/dev/null) ||
      local_fail "LQA_GIT_REPO is not a git repository: $LQA_GIT_REPO"
  elif repo_root=$(git rev-parse --show-toplevel 2>/dev/null); then
    :
  else
    script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
    repo_root=$(git -C "$script_dir" rev-parse --show-toplevel 2>/dev/null) ||
      local_fail '--commit requires running inside a git repository'
  fi

  commit_sha=$(git -C "$repo_root" rev-parse --verify "${commit_rev}^{commit}" 2>/dev/null) ||
    local_fail "cannot resolve commit '$commit_rev' in $repo_root"
  head_sha=$(git -C "$repo_root" rev-parse --verify 'HEAD^{commit}' 2>/dev/null || true)

  has_tracked_dirty=0
  if ! git -C "$repo_root" diff --quiet --ignore-submodules -- ||
     ! git -C "$repo_root" diff --cached --quiet --ignore-submodules --; then
    has_tracked_dirty=1
  fi
  untracked_files=$(git -C "$repo_root" ls-files --others --exclude-standard)
  is_clean=1
  if [ "$has_tracked_dirty" = 1 ] || [ -n "$untracked_files" ]; then
    is_clean=0
  fi

  if [ "$commit_rev" = HEAD ] || [ "$commit_sha" = "$head_sha" ]; then
    if [ "$is_clean" != 1 ]; then
      local_fail "working tree in $repo_root has uncommitted or untracked changes; commit or clean them before testing HEAD ($commit_sha) with --commit"
    fi
  fi

  remote_branches=$(git -C "$repo_root" branch -r --contains "$commit_sha" 2>/dev/null || true)
  if [ -z "${remote_branches//[[:space:]]/}" ] && [ "$is_clean" != 1 ]; then
    local_fail "commit $commit_sha ($commit_rev) is not pushed to any remote branch and the working tree is dirty; push the commit or clean the working tree first"
  fi

  probe_script=$(cat <<'PROBE'
set -euo pipefail
stack=${1:-${LQA66_STACK:-test}}
if [ "$stack" = test ]; then
  STACK_PROJECT=localqa-test
elif [ "$stack" = next ]; then
  STACK_PROJECT=localqa-next
else
  printf 'test66: invalid stack: %s\n' "$stack" >&2
  exit 2
fi
ROOT=${LQA_DATA_ROOT:-/data}/$STACK_PROJECT
target=$(readlink -f -- "$ROOT/src") || {
  printf 'test66: cannot resolve %s/src on 66\n' "$ROOT" >&2
  exit 1
}
[ "${target%/*}" = "$ROOT/releases" ] && [ -r "$target/.deployment-revision" ] || {
  printf 'test66: deployed source on 66 is not a valid release: %s\n' "$target" >&2
  exit 1
}
tr -d '[:space:]' < "$target/.deployment-revision"
printf '\n'
PROBE
  )
  quoted_probe=${probe_script//\'/\'\\\'\'}
  base_sha=$("${SSH[@]}" -- "$HOST" "$remote_env bash -c '$quoted_probe' bash $stack" </dev/null | tr -d '[:space:]')
  [[ $base_sha =~ ^[0-9a-f]{40}$ ]] ||
    local_fail "invalid deployed revision '$base_sha' reported by $HOST [$stack]"

  if ! git -C "$repo_root" cat-file -e "${base_sha}^{commit}" 2>/dev/null; then
    local_fail "deployed base commit $base_sha ($stack on $HOST) is missing from local git repository $repo_root; run 'git fetch' first"
  fi

  overlay_paths=()
  deleted_paths=()
  rejected_changes=()
  while IFS= read -r -d '' meta && IFS= read -r -d '' path; do
    meta_body=${meta#:}
    read -r old_mode new_mode _ _ status_code _ <<<"$meta_body"
    status_letter=${status_code:0:1}
    if is_overlay_path "$path"; then
      case "$status_letter" in
        D)
          if [ "$old_mode" = 100644 ] || [ "$old_mode" = 100755 ]; then
            deleted_paths+=("$path")
          else
            rejected_changes+=("$status_letter $path (unsupported git mode $old_mode)")
          fi
          ;;
        A|M)
          if [ "$new_mode" = 100644 ] || [ "$new_mode" = 100755 ]; then
            overlay_paths+=("$path")
          else
            rejected_changes+=("$status_letter $path (unsupported git mode $new_mode)")
          fi
          ;;
        *)
          rejected_changes+=("$status_letter $path")
          ;;
      esac
    else
      rejected_changes+=("$status_letter $path")
    fi
  done < <(git -C "$repo_root" diff --raw -z --no-renames "$base_sha" "$commit_sha")

  if [ "${#rejected_changes[@]}" -gt 0 ]; then
    {
      printf 'test66: commit %s changes files other than tests, test runners and docs relative to deployed %s release %s:\n' \
        "$commit_sha" "$stack" "$base_sha"
      for item in "${rejected_changes[@]}"; do
        printf '  %s\n' "$item"
      done
      printf 'test66: compiled artifacts in the deployed %s images would be inconsistent with these source changes; deploy first with: deploy/66/deploy.sh --stack %s\n' \
        "$stack" "$stack"
    } >&2
    exit 1
  fi

  payload_file=$(mktemp "${TMPDIR:-/tmp}/localqa-test66-payload.XXXXXXXX")
  {
    printf 'LQA66-OVERLAY-V1 gzip\n'
    if [ "${#deleted_paths[@]}" -gt 0 ]; then
      for p in "${deleted_paths[@]}"; do
        printf 'DEL %s\n' "$(printf '%s' "$p" | base64 | tr -d '\r\n')"
      done
    fi
    if [ "${#overlay_paths[@]}" -gt 0 ]; then
      for p in "${overlay_paths[@]}"; do
        printf 'ADD %s\n' "$(printf '%s' "$p" | base64 | tr -d '\r\n')"
      done
    fi
    printf 'ARCHIVE-BEGIN\n'
    if [ "${#overlay_paths[@]}" -gt 0 ]; then
      git -C "$repo_root" archive --format=tar "$commit_sha" -- "${overlay_paths[@]}" |
        gzip -9 | base64 | tr -d '\r\n' | fold -w 4096 | awk '{ print }'
    fi
    printf 'ARCHIVE-END\n'
  } > "$payload_file"
fi

# Send the script as the SSH command, leaving stdin open for connection checks.
remote_script=$(cat <<'REMOTE'
set -euo pipefail
if [ -d /usr/local/docker ] && [[ ":${PATH:-}:" != *":/usr/local/docker:"* ]]; then
  export PATH="/usr/local/docker:${PATH:-}"
fi
suite=$1
sha=$2
stack=${3:-${LQA66_STACK:-test}}
commit_sha=${4:-}
expected_base_sha=${5:-}
if [ "$stack" = test ]; then
  STACK_PROJECT=localqa-test
  scratch_prefix=localqa-test66
elif [ "$stack" = next ]; then
  STACK_PROJECT=localqa-next
  scratch_prefix=localqa-next-test66
else
  printf 'test66: invalid stack: %s\n' "$stack" >&2
  exit 2
fi
ROOT=${LQA_DATA_ROOT:-/data}/$STACK_PROJECT

fail() { printf 'test66: %s\n' "$*" >&2; exit 1; }
# Files a --commit overlay may add, change or delete: tests, test runners,
# their data, deploy/66/test.sh itself, docs/** and Markdown. No image build
# compiles them (every tsconfig compiles only src/**/*.ts), so the deployed
# artifacts still match. Everything else (sources, migrations, manifests,
# non-test scripts, deploy scripts and images) needs a deploy first.
# The REMOTE script below repeats this function verbatim; keep them equal.
is_overlay_path() {
  local p=$1
  local re_pkg_test='^(apps|packages)/[^/]+/(test|tests)/.+'
  local re_pkg_script_test='^(apps|packages)/[^/]+/scripts/(test-[^/]+|test[A-Z][^/]*|.+\.(test|spec|integration))\.(mjs|cjs|js)$'
  local re_pkg_root_test='^(apps|packages)/[^/]+/[^/]+\.(test|spec|integration)\.(mjs|cjs|js)$'
  local re_root_scripts='^scripts/(test-[^/]+|test/.+|[^/]+\.(test|spec|integration)\.(mjs|cjs|js))$'

  [ -n "$p" ] || return 1
  case "/$p/" in
    (//*|*/../*|*/./*|*//*) return 1 ;;
  esac
  case "$p" in
    (/*|*/) return 1 ;;
    (*.ts|*.tsx|*.mts|*.cts) return 1 ;;
    (package.json|*/package.json|package-lock.json|*/package-lock.json|pnpm-lock.yaml|pnpm-workspace.yaml|.npmrc) return 1 ;;
    (tsconfig.json|tsconfig.*.json|*/tsconfig.json|*/tsconfig.*.json) return 1 ;;
    (apps/*/src/*|packages/*/src/*|packages/storage/migrations/*) return 1 ;;
    (node_modules/*|*/node_modules/*|dist/*|*/dist/*) return 1 ;;
    (docs/*|*.md) return 0 ;;
    (deploy/images/*|deploy/scripts/*|deploy/config/*) return 1 ;;
  esac
  if [ "$p" = "deploy/66/test.sh" ]; then
    return 0
  fi
  if [[ $p =~ $re_pkg_test ]] ||
     [[ $p =~ $re_pkg_script_test ]] ||
     [[ $p =~ $re_pkg_root_test ]] ||
     [[ $p =~ $re_root_scripts ]]; then
    return 0
  fi
  return 1
}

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
[ -n "$release" ] || fail "no release on 66 for revision $sha (under $ROOT/releases); if this is an undeployed test-only commit, retry with --commit $sha"

if [ -n "$commit_sha" ]; then
  [[ $commit_sha =~ ^[0-9a-f]{40}$ && $expected_base_sha =~ ^[0-9a-f]{40}$ ]] ||
    fail 'invalid commit overlay parameters'
  [ "$release_sha" = "$expected_base_sha" ] ||
    fail "deployed revision on 66 [$stack] changed from $expected_base_sha to $release_sha; retry test.sh"
fi

image_id() {
  docker image inspect --format '{{.Id}}' "$1" || fail "missing/unreadable image on 66: $1"
}
worker_image=$(image_id "${STACK_PROJECT}-worker:$tag")
if [ "$suite" = pg ] || [ "$suite" = all ]; then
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

overlay_summary=
if [ -n "$commit_sha" ]; then
  IFS= read -r -t 45 header_line || fail 'timed out or disconnected reading overlay header'
  [ "$header_line" = 'LQA66-OVERLAY-V1 gzip' ] || fail "unexpected overlay header: $header_line"
  remote_del_paths=()
  remote_add_paths=()
  while :; do
    IFS= read -r -t 45 meta_line || fail 'timed out or disconnected reading overlay manifest'
    if [ "$meta_line" = 'ARCHIVE-BEGIN' ]; then
      break
    fi
    case "$meta_line" in
      ('DEL '*)
        decoded=$(printf '%s\n' "${meta_line#DEL }" | base64 -d) || fail 'invalid base64 in DEL entry'
        is_overlay_path "$decoded" || fail "refusing delete outside the overlay allowlist: $decoded"
        remote_del_paths+=("$decoded")
        ;;
      ('ADD '*)
        decoded=$(printf '%s\n' "${meta_line#ADD }" | base64 -d) || fail 'invalid base64 in ADD entry'
        is_overlay_path "$decoded" || fail "refusing path outside the overlay allowlist: $decoded"
        remote_add_paths+=("$decoded")
        ;;
      (*)
        fail "unexpected overlay manifest entry: $meta_line"
        ;;
    esac
  done
  : > "$scratch/overlay.b64"
  while :; do
    IFS= read -r -t 45 b64_line || fail 'timed out or disconnected reading overlay archive'
    if [ "$b64_line" = 'ARCHIVE-END' ]; then
      break
    fi
    printf '%s\n' "$b64_line" >> "$scratch/overlay.b64"
  done

  base_release=$release
  mkdir -p "$scratch/release"
  cp -a "$base_release/." "$scratch/release/"
  if [ "${#remote_del_paths[@]}" -gt 0 ]; then
    for rel_path in "${remote_del_paths[@]}"; do
      [ ! -d "$scratch/release/$rel_path" ] || fail "refusing to delete directory: $rel_path"
      rm -f -- "$scratch/release/$rel_path"
    done
  fi
  if [ "${#remote_add_paths[@]}" -gt 0 ]; then
    for rel_path in "${remote_add_paths[@]}"; do
      [ ! -d "$scratch/release/$rel_path" ] || fail "refusing to overwrite directory with file: $rel_path"
      rm -f -- "$scratch/release/$rel_path"
    done
    base64 -d < "$scratch/overlay.b64" | gzip -dc > "$scratch/overlay.tar" ||
      fail 'failed to decode/decompress commit overlay archive'
    while IFS= read -r tv_line; do
      case "$tv_line" in
        ([lhcbps]*) fail "refusing unsafe tar entry in commit overlay: $tv_line" ;;
      esac
    done < <(tar -tvf "$scratch/overlay.tar")
    while IFS= read -r tf_entry; do
      case "/$tf_entry/" in
        (//*|*/../*|*/./*) fail "refusing unsafe tar path in commit overlay: $tf_entry" ;;
      esac
      case "$tf_entry" in
        (/*) fail "refusing absolute tar path in commit overlay: $tf_entry" ;;
        (*/) ;;
        (*)
          is_overlay_path "$tf_entry" || fail "refusing tar entry outside the overlay allowlist: $tf_entry"
          ;;
      esac
    done < <(tar -tf "$scratch/overlay.tar")
    tar -xf "$scratch/overlay.tar" -m -C "$scratch/release" -- "${remote_add_paths[@]}"
    for rel_path in "${remote_add_paths[@]}"; do
      [ -f "$scratch/release/$rel_path" ] && [ ! -L "$scratch/release/$rel_path" ] ||
        fail "overlay path missing or not a regular file after extraction: $rel_path"
    done
  fi
  rm -f -- "$scratch/overlay.b64" "$scratch/overlay.tar"
  chmod -R a+rX "$scratch/release"
  release="$scratch/release"
  overlay_summary=$(printf 'commit overlay: %s (on base %s; +%d overlay, -%d deleted) -> %s' \
    "$commit_sha" "$release_sha" "${#remote_add_paths[@]}" "${#remote_del_paths[@]}" "$release")
fi

if [ "$suite" = unit ] || [ "$suite" = all ]; then
  [ -r "$release/scripts/test-unit.mjs" ] || fail "missing $release/scripts/test-unit.mjs"
fi
if [ "$suite" = pg ] || [ "$suite" = all ]; then
  [ -r "$release/scripts/test-pg.mjs" ] || fail "missing $release/scripts/test-pg.mjs"
fi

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

printf '66 [%s] release: %s (%s)\n' "$stack" "$release_sha" "$tag"
if [ -n "$overlay_summary" ]; then
  printf '%s\n' "$overlay_summary"
fi
printf 'Run: %s; suite: %s\n' "$run_id" "$suite"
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

# Quote the script for the remote login shell; arguments are validated above.
quoted=${remote_script//\'/\'\\\'\'}
heartbeat() {
  while printf 'heartbeat\n'; do sleep 5; done
}
stream_remote_stdin() {
  exec 2>/dev/null
  if [ -n "$payload_file" ]; then
    cat "$payload_file"
    rm -f -- "$payload_file" 2>/dev/null || true
  fi
  heartbeat
}

remote_cmd="$remote_env bash -c '$quoted' bash $suite $sha $stack"
if [ "$commit_mode" = 1 ]; then
  remote_cmd="$remote_env bash -c '$quoted' bash $suite current $stack $commit_sha $base_sha"
fi

"${SSH[@]}" -- "$HOST" "$remote_cmd" < <(stream_remote_stdin) &
ssh_pid=$!
rc=0
wait "$ssh_pid" || rc=$?
ssh_pid=
exit "$rc"
