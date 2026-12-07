import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, sep } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const testShPath = join(repoRoot, 'deploy/66/test.sh');
const deployShPath = join(repoRoot, 'deploy/66/deploy.sh');
const remoteShPath = join(repoRoot, 'deploy/66/remote.sh');
const initNextShPath = join(repoRoot, 'deploy/66/init-next.sh');

const gitBaseEnv = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'LocalQA Test',
  GIT_AUTHOR_EMAIL: 'test@localqa.invalid',
  GIT_COMMITTER_NAME: 'LocalQA Test',
  GIT_COMMITTER_EMAIL: 'test@localqa.invalid',
};

function runGit(cwd, args) {
  const res = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    env: { ...process.env, ...gitBaseEnv },
    encoding: 'utf8',
  });
  if (res.error) throw res.error;
  assert.equal(
    res.status,
    0,
    `git ${args.join(' ')} failed: ${res.stderr || res.stdout}`,
  );
  return res.stdout.trim();
}

function writeRepoFile(root, relPath, content, mode = 0o644) {
  const abs = join(root, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, { mode });
  chmodSync(abs, mode);
}

const sharedBinScratch = realpathSync(
  mkdtempSync(join(tmpdir(), 'lqa-test66-mockbin-')),
);
createMockBinaries(sharedBinScratch);
after(() => {
  rmSync(sharedBinScratch, { recursive: true, force: true });
});

function createMockBinaries(binDir) {
  mkdirSync(binDir, { recursive: true });

  const sshScript = `#!/usr/bin/env bash
set -euo pipefail
state_dir=\${LQA_MOCK_STATE_DIR:?}
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--" ]; then
    shift
    break
  fi
  shift
done
host=\${1:-}
shift || true
remote_cmd="$*"
printf '%s\\n' "$host" >> "$state_dir/ssh-calls.log"
exec bash -c "$remote_cmd"
`;
  const sshPath = join(binDir, 'ssh');
  writeFileSync(sshPath, sshScript, { mode: 0o755 });
  chmodSync(sshPath, 0o755);

  const timeoutScript = `#!/usr/bin/env bash
while [ "$#" -gt 0 ]; do
  case "$1" in
    -k|-s) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift || true
exec "$@"
`;
  const timeoutPath = join(binDir, 'timeout');
  writeFileSync(timeoutPath, timeoutScript, { mode: 0o755 });
  chmodSync(timeoutPath, 0o755);

  const snapshotHelper = join(binDir, 'snapshot-release.mjs');
  writeFileSync(
    snapshotHelper,
    `import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
const [releaseSrc, outFile] = process.argv.slice(2);
function walkFiles(dir) {
  const out = {};
  const visit = (cur) => {
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, ent.name);
      const rel = relative(dir, full).split(sep).join('/');
      if (ent.isDirectory()) visit(full);
      else if (ent.isFile()) out[rel] = readFileSync(full, 'utf8');
    }
  };
  visit(dir);
  return out;
}
if (releaseSrc && existsSync(releaseSrc) && statSync(releaseSrc).isDirectory()) {
  writeFileSync(outFile, JSON.stringify({ releaseSrc, files: walkFiles(releaseSrc) }));
}
`,
  );

  const dockerScript = `#!/usr/bin/env bash
set -euo pipefail
state_dir=\${LQA_MOCK_STATE_DIR:?}
node_bin=${JSON.stringify(process.execPath)}
snap_helper=${JSON.stringify(snapshotHelper)}
sub=\${1:-}

if [ "$sub" = "image" ] && [ "\${2:-}" = "inspect" ]; then
  printf 'sha256:1111111111111111111111111111111111111111111111111111111111111111\\n'
  exit 0
fi

if [ "$sub" = "create" ]; then
  shift
  entrypoint=""
  release_src=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --entrypoint)
        entrypoint=$2
        shift 2
        ;;
      --mount)
        case "$2" in
          *,dst=/release,*)
            part=\${2#*src=}
            release_src=\${part%%,*}
            ;;
        esac
        shift 2
        ;;
      *)
        shift
        ;;
    esac
  done
  seq_file="$state_dir/cid.seq"
  n=0
  if [ -f "$seq_file" ]; then n=$(<"$seq_file"); fi
  n=$((n + 1))
  printf '%s' "$n" > "$seq_file"
  cid=$(printf '%064x' "$n")
  printf '%s\\n%s\\n' "$entrypoint" "$release_src" > "$state_dir/containers/$cid"
  printf '%s\\n' "$cid"
  exit 0
fi

if [ "$sub" = "start" ]; then
  cid=\${!#}
  {
    IFS= read -r entrypoint || true
    IFS= read -r release_src || true
  } < "$state_dir/containers/$cid"
  if [ "$entrypoint" = "tar" ]; then
    printf 'mock-api-dist-tar-bytes'
    exit 0
  fi
  if [ -n "$release_src" ]; then
    "$node_bin" "$snap_helper" "$release_src" "$state_dir/release-snapshot.json"
  fi
  if [ "\${MOCK_DOCKER_SUITE_FAIL:-0}" = "1" ]; then
    printf '✖ boom\\nℹ tests 2\\nℹ pass 1\\nℹ fail 1\\nℹ cancelled 0\\nℹ skipped 0\\nℹ todo 0\\n✖ failing tests:\\ntest at fake.test.mjs:1:1\\n✖ boom\\n'
    exit 1
  fi
  printf '✔ ok\\nℹ tests 4\\nℹ pass 4\\nℹ fail 0\\nℹ cancelled 0\\nℹ skipped 0\\nℹ todo 0\\n'
  exit 0
fi

case "$sub" in
  ps|rm|network|volume) exit 0 ;;
esac

printf 'unexpected mock docker invocation: %s\\n' "$*" >&2
exit 1
`;
  const dockerPath = join(binDir, 'docker');
  writeFileSync(dockerPath, dockerScript, { mode: 0o755 });
  chmodSync(dockerPath, 0o755);
}

const initialFiles = {
  'README.md': '# Base Repo\n',
  'package.json': '{"name":"localqa","private":true}\n',
  'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
  'tsconfig.base.json': '{"compilerOptions":{}}\n',
  'deploy/66/test.sh': '#!/usr/bin/env bash\necho base\n',
  'deploy/66/deploy.sh': '#!/usr/bin/env bash\necho deploy\n',
  'deploy/images/worker-entry.mjs': 'export const entry = 1;\n',
  'deploy/scripts/migrate.mjs': 'export const migrate = 1;\n',
  'docs/contracts/domain.schema.json': '{"type":"object"}\n',
  'packages/orchestrator/package.json': '{"name":"@localqa/orchestrator"}\n',
  'packages/orchestrator/src/core.ts': 'export const coreVersion = 1;\n',
  'packages/orchestrator/test/existing.test.mjs':
    'export const existing = "v1";\n',
  'packages/orchestrator/test/obsolete.test.mjs':
    'export const obsolete = true;\n',
  'packages/storage/migrations/001_init.sql': 'SELECT 1;\n',
  'scripts/test-unit.mjs': 'console.log("unit v1");\n',
  'scripts/test-pg.mjs': 'console.log("pg v1");\n',
};

const templateScratch = realpathSync(
  mkdtempSync(join(tmpdir(), 'lqa-test66-tpl-')),
);
const templateOrigin = join(templateScratch, 'origin.git');
const templateRepo = join(templateScratch, 'repo');
mkdirSync(templateOrigin, { recursive: true });
runGit(templateOrigin, ['init', '--bare']);
mkdirSync(templateRepo, { recursive: true });
runGit(templateRepo, ['init']);
runGit(templateRepo, ['checkout', '-b', 'main']);
runGit(templateRepo, ['remote', 'add', 'origin', templateOrigin]);
for (const [rel, content] of Object.entries(initialFiles)) {
  writeRepoFile(
    templateRepo,
    rel,
    content,
    rel.endsWith('.sh') ? 0o755 : 0o644,
  );
}
runGit(templateRepo, ['add', '.']);
runGit(templateRepo, ['commit', '-m', 'base deployed release']);
runGit(templateRepo, ['push', '-u', 'origin', 'main']);
const templateBaseSha = runGit(templateRepo, ['rev-parse', 'HEAD']);
after(() => {
  rmSync(templateScratch, { recursive: true, force: true });
});

function createFixture() {
  const scratch = realpathSync(
    mkdtempSync(join(tmpdir(), 'lqa-test66-overlay-')),
  );
  const stateDir = join(scratch, 'state');
  const dataRoot = join(scratch, 'data');
  const bareOrigin = join(scratch, 'origin.git');
  const workRepo = join(scratch, 'repo');

  mkdirSync(join(stateDir, 'containers'), { recursive: true });
  cpSync(templateOrigin, bareOrigin, { recursive: true });
  cpSync(templateRepo, workRepo, { recursive: true });
  runGit(workRepo, ['remote', 'set-url', 'origin', bareOrigin]);
  const baseSha = templateBaseSha;
  const shortBase = baseSha.slice(0, 7);

  for (const stackProject of ['localqa-test', 'localqa-next']) {
    const curStackRoot = join(dataRoot, stackProject);
    const curReleaseDir = join(
      curStackRoot,
      'releases',
      `mo-next-${shortBase}`,
    );
    mkdirSync(curReleaseDir, { recursive: true });
    for (const [rel, content] of Object.entries(initialFiles)) {
      writeRepoFile(
        curReleaseDir,
        rel,
        content,
        rel.endsWith('.sh') ? 0o755 : 0o644,
      );
    }
    writeRepoFile(curReleaseDir, '.deployment-revision', `${baseSha}\n`);
    symlinkSync(curReleaseDir, join(curStackRoot, 'src'));
  }
  const stackRoot = join(dataRoot, 'localqa-next');
  const releaseDir = join(stackRoot, 'releases', `mo-next-${shortBase}`);

  const runScript = (scriptPath, args, extraEnv = {}, cwd = workRepo) => {
    const env = {
      ...process.env,
      ...gitBaseEnv,
      PATH: `${sharedBinScratch}:${process.env.PATH ?? ''}`,
      LQA_MOCK_STATE_DIR: stateDir,
      LQA_DATA_ROOT: dataRoot,
      DEPLOY_HOST: 'mock@127.0.0.1',
      ...extraEnv,
    };
    delete env.LQA66_STACK;
    if (Object.hasOwn(extraEnv, 'LQA66_STACK')) {
      if (extraEnv.LQA66_STACK !== undefined) {
        env.LQA66_STACK = extraEnv.LQA66_STACK;
      }
    }
    const res = spawnSync('bash', [scriptPath, ...args], {
      cwd,
      encoding: 'utf8',
      env,
    });
    if (res.error) throw res.error;
    return res;
  };

  const runTestSh = (args, extraEnv = {}, cwd = workRepo) =>
    runScript(testShPath, args, extraEnv, cwd);

  const readSshCalls = () => {
    const logPath = join(stateDir, 'ssh-calls.log');
    if (!existsSync(logPath)) return [];
    return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
  };

  const cleanup = () => {
    const snapPath = join(stateDir, 'release-snapshot.json');
    if (existsSync(snapPath)) {
      try {
        const snap = JSON.parse(readFileSync(snapPath, 'utf8'));
        if (snap.releaseSrc?.startsWith('/tmp/localqa-')) {
          rmSync(dirname(snap.releaseSrc), { recursive: true, force: true });
        }
      } catch {
        // ignore best-effort fallback cleanup
      }
    }
    rmSync(scratch, { recursive: true, force: true });
  };

  return {
    scratch,
    stateDir,
    dataRoot,
    bareOrigin,
    workRepo,
    baseSha,
    shortBase,
    releaseDir,
    runScript,
    runTestSh,
    readSshCalls,
    cleanup,
  };
}

test('CLI flags validate usage, --sha/--commit mutual exclusion, and missing release hint', (t) => {
  const fx = createFixture();
  t.after(() => fx.cleanup());

  const help = fx.runTestSh(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /\[--stack test\|next\]/);
  assert.doesNotMatch(help.stdout, /\b34\b/);
  assert.match(help.stdout, /--commit \[<rev>\]/);
  assert.match(help.stdout, /--head/);

  for (const badArgs of [
    ['--sha', fx.shortBase, '--commit'],
    ['--commit', 'HEAD', '--sha', fx.shortBase],
    ['--sha', fx.shortBase, '--head'],
    ['--commit='],
    ['--commit=-bad-flag'],
  ]) {
    const res = fx.runTestSh(badArgs);
    assert.equal(res.status, 2, `expected exit 2 for ${badArgs.join(' ')}`);
  }
  assert.equal(fx.readSshCalls().length, 0);

  const missingSha = fx.runTestSh(['--stack', 'next', '--sha', 'deadbee']);
  assert.equal(missingSha.status, 1);
  assert.match(
    missingSha.stderr,
    /no release on 66 for revision deadbee.*retry with --commit deadbee/,
  );
});

test('default HEAD and explicit HEAD reject dirty or untracked working trees before SSH', (t) => {
  const fx = createFixture();
  t.after(() => fx.cleanup());

  // 1) Unstaged tracked modification
  writeRepoFile(
    fx.workRepo,
    'packages/orchestrator/test/existing.test.mjs',
    'export const existing = "dirty-unstaged";\n',
  );
  const unstaged = fx.runTestSh([
    '--stack',
    'next',
    '--suite',
    'unit',
    '--commit',
  ]);
  assert.equal(unstaged.status, 1);
  assert.match(unstaged.stderr, /uncommitted or untracked changes/i);
  assert.equal(fx.readSshCalls().length, 0);

  // 2) Staged uncommitted change
  runGit(fx.workRepo, ['add', 'packages/orchestrator/test/existing.test.mjs']);
  const staged = fx.runTestSh(['--head', '--stack', 'next', '--suite', 'unit']);
  assert.equal(staged.status, 1);
  assert.match(staged.stderr, /uncommitted or untracked changes/i);
  assert.equal(fx.readSshCalls().length, 0);

  // Reset tracked state, then create an untracked test file
  runGit(fx.workRepo, ['reset', '--hard', 'HEAD']);
  writeRepoFile(
    fx.workRepo,
    'packages/orchestrator/test/forgotten-new.test.mjs',
    'export const forgotten = true;\n',
  );
  const untracked = fx.runTestSh([
    '--stack',
    'next',
    '--commit',
    fx.baseSha,
    '--suite',
    'unit',
  ]);
  assert.equal(untracked.status, 1);
  assert.match(untracked.stderr, /uncommitted or untracked changes/i);
  assert.equal(fx.readSshCalls().length, 0);
});

test('non-HEAD commit requires pushed remote branch when working tree is dirty, and allows pushed historical commit', (t) => {
  const fx = createFixture();
  t.after(() => fx.cleanup());

  // Commit C1 (test-only) and push it to origin
  writeRepoFile(
    fx.workRepo,
    'packages/orchestrator/test/pushed-only.test.mjs',
    'export const pushed = 1;\n',
  );
  runGit(fx.workRepo, ['add', '.']);
  runGit(fx.workRepo, ['commit', '-m', 'pushed test commit']);
  const pushedCommit = runGit(fx.workRepo, ['rev-parse', 'HEAD']);
  runGit(fx.workRepo, ['push', 'origin', 'main']);

  // Commit C2 (unpushed) and C3 (HEAD, plus dirty working tree)
  writeRepoFile(
    fx.workRepo,
    'packages/orchestrator/test/unpushed-mid.test.mjs',
    'export const unpushed = 1;\n',
  );
  runGit(fx.workRepo, ['add', '.']);
  runGit(fx.workRepo, ['commit', '-m', 'unpushed mid commit']);
  const unpushedMidCommit = runGit(fx.workRepo, ['rev-parse', 'HEAD']);

  writeRepoFile(
    fx.workRepo,
    'packages/orchestrator/test/head.test.mjs',
    'export const head = 1;\n',
  );
  runGit(fx.workRepo, ['add', '.']);
  runGit(fx.workRepo, ['commit', '-m', 'unpushed head commit']);
  // Dirty the working tree on HEAD
  writeRepoFile(
    fx.workRepo,
    'packages/orchestrator/test/head.test.mjs',
    'export const head = "dirty";\n',
  );

  // Unpushed non-HEAD commit while dirty -> rejected locally before SSH
  const unpushedRes = fx.runTestSh([
    '--stack',
    'next',
    '--suite',
    'unit',
    `--commit=${unpushedMidCommit}`,
  ]);
  assert.equal(unpushedRes.status, 1);
  assert.match(unpushedRes.stderr, /not pushed to any remote branch/i);
  assert.equal(fx.readSshCalls().length, 0);

  // Pushed non-HEAD commit while dirty -> allowed!
  const pushedRes = fx.runTestSh([
    '--stack',
    'next',
    '--suite',
    'unit',
    '--commit',
    pushedCommit,
  ]);
  assert.equal(pushedRes.status, 0, pushedRes.stderr);
  assert.match(pushedRes.stdout, /\[unit\] tests=4 pass=4 fail=0/);
});

test('rejects unknown revision and missing local deployed base commit', (t) => {
  const fx = createFixture();
  t.after(() => fx.cleanup());

  const badRev = fx.runTestSh([
    '--stack',
    'next',
    '--commit',
    '0123456789abcdef0123456789abcdef01234567',
  ]);
  assert.equal(badRev.status, 1);
  assert.match(badRev.stderr, /cannot resolve commit/);
  assert.equal(fx.readSshCalls().length, 0);

  // Overwrite remote .deployment-revision with a valid-shaped SHA unknown to local git
  const unknownBase = 'f'.repeat(40);
  const unknownRelease = join(
    fx.dataRoot,
    'localqa-next',
    'releases',
    `mo-next-${unknownBase.slice(0, 7)}`,
  );
  mkdirSync(unknownRelease, { recursive: true });
  writeRepoFile(unknownRelease, '.deployment-revision', `${unknownBase}\n`);
  rmSync(join(fx.dataRoot, 'localqa-next', 'src'), { force: true });
  symlinkSync(unknownRelease, join(fx.dataRoot, 'localqa-next', 'src'));

  const missingBase = fx.runTestSh(['--stack', 'next', '--commit']);
  assert.equal(missingBase.status, 1);
  assert.match(
    missingBase.stderr,
    /missing from local git repository.*git fetch/i,
  );
  // Only the read-only probe SSH ran; no container execution SSH ran.
  assert.equal(fx.readSshCalls().length, 1);
});

test('strictly rejects source edits, migrations, package manifests, non-test scripts, deploy scripts and images, and .test.ts', (t) => {
  const fx = createFixture();
  t.after(() => fx.cleanup());

  const forbiddenCases = [
    {
      label: 'TypeScript source modification',
      mutate: () =>
        writeRepoFile(
          fx.workRepo,
          'packages/orchestrator/src/core.ts',
          'export const coreVersion = 2;\n',
        ),
      expectedPath: 'packages/orchestrator/src/core.ts',
    },
    {
      label: 'SQL migration addition',
      mutate: () =>
        writeRepoFile(
          fx.workRepo,
          'packages/storage/migrations/002_new.sql',
          'SELECT 2;\n',
        ),
      expectedPath: 'packages/storage/migrations/002_new.sql',
    },
    {
      label: 'package.json change',
      mutate: () =>
        writeRepoFile(
          fx.workRepo,
          'packages/orchestrator/package.json',
          '{"name":"@localqa/orchestrator","version":"0.0.1"}\n',
        ),
      expectedPath: 'packages/orchestrator/package.json',
    },
    {
      label: 'non-test root script',
      mutate: () =>
        writeRepoFile(
          fx.workRepo,
          'scripts/lib-helper.mjs',
          'export const helper = 1;\n',
        ),
      expectedPath: 'scripts/lib-helper.mjs',
    },
    {
      label: 'deploy script change',
      mutate: () =>
        writeRepoFile(
          fx.workRepo,
          'deploy/66/deploy.sh',
          '#!/usr/bin/env bash\necho deploy v2\n',
          0o755,
        ),
      expectedPath: 'deploy/66/deploy.sh',
    },
    {
      label: 'deploy image runtime script change',
      mutate: () =>
        writeRepoFile(
          fx.workRepo,
          'deploy/images/worker-entry.mjs',
          'export const entry = 2;\n',
        ),
      expectedPath: 'deploy/images/worker-entry.mjs',
    },
    {
      label: '.test.ts requiring compilation',
      mutate: () =>
        writeRepoFile(
          fx.workRepo,
          'packages/orchestrator/test/typed.test.ts',
          'export const x: number = 1;\n',
        ),
      expectedPath: 'packages/orchestrator/test/typed.test.ts',
    },
    {
      label: 'non-test source deletion',
      mutate: () =>
        rmSync(join(fx.workRepo, 'packages/orchestrator/src/core.ts')),
      expectedPath: 'packages/orchestrator/src/core.ts',
    },
  ];

  for (const item of forbiddenCases) {
    runGit(fx.workRepo, ['checkout', '-B', 'case-branch', fx.baseSha]);
    // Mix in a valid test change too so we verify mixed commits are also rejected.
    writeRepoFile(
      fx.workRepo,
      'packages/orchestrator/test/ok.test.mjs',
      'export const ok = true;\n',
    );
    item.mutate();
    runGit(fx.workRepo, ['add', '-A']);
    runGit(fx.workRepo, ['commit', '-m', item.label]);

    const beforeCalls = fx.readSshCalls().length;
    const res = fx.runTestSh([
      '--stack',
      'next',
      '--suite',
      'unit',
      '--commit',
    ]);
    assert.equal(res.status, 1, `expected rejection for ${item.label}`);
    assert(
      res.stderr.includes(item.expectedPath),
      `stderr should list ${item.expectedPath} for ${item.label}: ${res.stderr}`,
    );
    assert.match(res.stderr, /deploy\/66\/deploy\.sh --stack next/);
    // Only the 1 read-only probe call occurred; no remote test run started.
    assert.equal(fx.readSshCalls().length - beforeCalls, 1);
    assert.equal(
      existsSync(join(fx.stateDir, 'release-snapshot.json')),
      false,
      'no container should have been started for rejected commit',
    );
  }
});

test('overlays added/modified tests, test runners, docs/** and *.md, deletes removed test files in isolated scratch, then cleans up on success and failure', (t) => {
  const fx = createFixture();
  t.after(() => fx.cleanup());

  // Create a local unpushed test-only commit in a clean working tree
  writeRepoFile(
    fx.workRepo,
    'packages/orchestrator/test/existing.test.mjs',
    'export const existing = "v2-overlaid";\n',
  );
  writeRepoFile(
    fx.workRepo,
    'packages/orchestrator/test/new-p13.test.mjs',
    'export const addedUnit = true;\n',
  );
  writeRepoFile(
    fx.workRepo,
    'apps/web/scripts/newWebOverlay.test.mjs',
    'export const webTest = true;\n',
  );
  writeRepoFile(
    fx.workRepo,
    'scripts/test/sub-overlay.test.mjs',
    'export const scriptTest = true;\n',
  );
  writeRepoFile(
    fx.workRepo,
    'scripts/test-unit.mjs',
    'console.log("unit v2 overlaid");\n',
  );
  writeRepoFile(fx.workRepo, 'README.md', '# Updated README in test commit\n');
  writeRepoFile(
    fx.workRepo,
    'docs/contracts/domain.schema.json',
    '{"type":"object","additionalProperties":false}\n',
  );
  writeRepoFile(
    fx.workRepo,
    'packages/orchestrator/NOTES.md',
    '# Orchestrator notes\n',
  );
  rmSync(join(fx.workRepo, 'packages/orchestrator/test/obsolete.test.mjs'));

  runGit(fx.workRepo, ['add', '-A']);
  runGit(fx.workRepo, ['commit', '-m', 'pure test overlay commit']);
  const testCommitSha = runGit(fx.workRepo, ['rev-parse', 'HEAD']);

  // Run with --commit before --suite to verify optional <rev> parsing doesn't eat --suite
  const ok = fx.runTestSh(['--commit', '--stack', 'next', '--suite', 'unit']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, new RegExp(`commit overlay: ${testCommitSha}`));
  assert.match(ok.stdout, /\[unit\] tests=4 pass=4 fail=0/);

  const snap = JSON.parse(
    readFileSync(join(fx.stateDir, 'release-snapshot.json'), 'utf8'),
  );
  assert.notEqual(snap.releaseSrc, fx.releaseDir);
  assert.match(
    posix.basename(dirname(snap.releaseSrc)),
    /^localqa-next-test66\./,
  );

  // Overlaid and added test files/scripts reflect the commit
  assert.equal(
    snap.files['packages/orchestrator/test/existing.test.mjs'],
    'export const existing = "v2-overlaid";\n',
  );
  assert.equal(
    snap.files['packages/orchestrator/test/new-p13.test.mjs'],
    'export const addedUnit = true;\n',
  );
  assert.equal(
    snap.files['apps/web/scripts/newWebOverlay.test.mjs'],
    'export const webTest = true;\n',
  );
  assert.equal(
    snap.files['scripts/test/sub-overlay.test.mjs'],
    'export const scriptTest = true;\n',
  );
  assert.equal(
    snap.files['scripts/test-unit.mjs'],
    'console.log("unit v2 overlaid");\n',
  );
  // Deleted test file was removed from overlaid release
  assert.equal(
    Object.hasOwn(snap.files, 'packages/orchestrator/test/obsolete.test.mjs'),
    false,
  );
  // docs/** and Markdown are overlaid as well (no image compiles them)
  assert.equal(snap.files['README.md'], '# Updated README in test commit\n');
  assert.equal(
    snap.files['docs/contracts/domain.schema.json'],
    '{"type":"object","additionalProperties":false}\n',
  );
  assert.equal(
    snap.files['packages/orchestrator/NOTES.md'],
    '# Orchestrator notes\n',
  );
  // Base source files remain intact in overlaid release
  assert.equal(
    snap.files['packages/orchestrator/src/core.ts'],
    'export const coreVersion = 1;\n',
  );

  // Deployed $ROOT/releases/<tag> on remote host was NEVER mutated
  assert.equal(
    existsSync(
      join(fx.releaseDir, 'packages/orchestrator/test/obsolete.test.mjs'),
    ),
    true,
  );
  assert.equal(
    existsSync(
      join(fx.releaseDir, 'packages/orchestrator/test/new-p13.test.mjs'),
    ),
    false,
  );
  assert.equal(
    readFileSync(join(fx.releaseDir, 'scripts/test-unit.mjs'), 'utf8'),
    'console.log("unit v1");\n',
  );

  // Remote temporary scratch directory was removed after completion
  const firstScratchDir = dirname(snap.releaseSrc);
  assert.equal(
    existsSync(firstScratchDir),
    false,
    `scratch directory ${firstScratchDir} must be deleted after success`,
  );

  // Also verify scratch cleanup when the test suite itself fails (exit 1)
  const failed = fx.runTestSh(
    ['--stack', 'next', '--suite', 'unit', '--commit', testCommitSha],
    { MOCK_DOCKER_SUITE_FAIL: '1' },
  );
  assert.equal(failed.status, 1);
  const failedSnap = JSON.parse(
    readFileSync(join(fx.stateDir, 'release-snapshot.json'), 'utf8'),
  );
  const secondScratchDir = dirname(failedSnap.releaseSrc);
  assert.equal(
    existsSync(secondScratchDir),
    false,
    `scratch directory ${secondScratchDir} must be deleted after suite failure`,
  );

  // Ensure relative helper imports stayed unused-clean
  assert.equal(
    relative(fx.dataRoot, fx.releaseDir).split(sep).includes('localqa-next'),
    true,
  );
});

test('is_overlay_path is identical in the local and REMOTE parts of test.sh and accepts only tests, test runners, docs/** and *.md', () => {
  const script = readFileSync(testShPath, 'utf8');
  const bodies = [
    ...script.matchAll(/^is_overlay_path\(\) \{\n[\s\S]*?\n\}\n/gm),
  ].map((m) => m[0]);
  assert.equal(bodies.length, 2, 'expected a local and a REMOTE copy');
  assert.equal(bodies[0], bodies[1]);
  const cases = {
    'packages/orchestrator/test/a.test.mjs': true,
    'packages/orchestrator/test/fixtures/x.json': true,
    'apps/web/scripts/test-foo.mjs': true,
    'scripts/test-pg.mjs': true,
    'scripts/test/sub/a.test.mjs': true,
    'deploy/66/test.sh': true,
    'docs/contracts/domain.schema.json': true,
    'docs/examples/report.sample.json': true,
    'README.md': true,
    'deploy/README.md': true,
    'packages/orchestrator/NOTES.md': true,
    'packages/orchestrator/test/a.ts': false,
    'packages/orchestrator/src/core.ts': false,
    'packages/orchestrator/src/README.md': false,
    'docs/tool.ts': false,
    'docs/package.json': false,
    'packages/storage/migrations/050_x.sql': false,
    'packages/orchestrator/package.json': false,
    'pnpm-lock.yaml': false,
    'tsconfig.base.json': false,
    'scripts/acceptance.mjs': false,
    'scripts/lib-helper.mjs': false,
    'deploy/66/deploy.sh': false,
    'deploy/66/remote.sh': false,
    'deploy/images/worker-entry.mjs': false,
    'deploy/scripts/migrate.mjs': false,
    'eslint.config.mjs': false,
    'scripts/test/../../packages/x/src/a.js': false,
    'apps/api/test/dist/x.js': false,
  };
  const probe = spawnSync(
    'bash',
    [
      '-c',
      `${bodies[0]}\nfor p in "$@"; do if is_overlay_path "$p"; then echo "1 $p"; else echo "0 $p"; fi; done`,
      'probe',
      ...Object.keys(cases),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(probe.status, 0, probe.stderr);
  const got = Object.fromEntries(
    probe.stdout
      .trim()
      .split('\n')
      .map((line) => [line.slice(2), line[0] === '1']),
  );
  assert.deepEqual(got, cases);
});

test('P14: deploy/66 scripts remove stack 34 support, reject stack 34 with exit 2, and preserve test/next stacks', (t) => {
  const fx = createFixture();
  t.after(() => fx.cleanup());

  // 1) Zero residue of localqa-34 / 192.168.110.34 / stack 34 across all deploy/66/*.sh scripts
  const deployScripts = [
    ['deploy/66/deploy.sh', deployShPath],
    ['deploy/66/init-next.sh', initNextShPath],
    ['deploy/66/remote.sh', remoteShPath],
    ['deploy/66/test.sh', testShPath],
  ];
  const forbiddenStack34Pattern =
    /localqa-34|192\.168\.110\.34|110\.34|--stack[= ]34|test\|next\|34|next\|34|host_tag=34|stack 34|host 34|such as 34/;
  for (const [label, absPath] of deployScripts) {
    const content = readFileSync(absPath, 'utf8');
    assert.doesNotMatch(
      content,
      forbiddenStack34Pattern,
      `${label} must not retain any stack 34 reference`,
    );
  }

  // 2) deploy/66/test.sh -h & --stack 34 / LQA66_STACK=34 rejection
  const testHelp = fx.runScript(testShPath, ['-h']);
  assert.equal(testHelp.status, 0);
  assert.match(testHelp.stdout, /\[--stack test\|next\]/);
  assert.doesNotMatch(testHelp.stdout, /\b34\b/);

  for (const [args, env] of [
    [['--stack', '34'], {}],
    [['--stack=34'], {}],
    [['--suite', 'unit'], { LQA66_STACK: '34' }],
    [['--stack'], {}],
  ]) {
    const res = fx.runScript(testShPath, args, env);
    assert.equal(res.status, 2, `test.sh should exit 2 for ${args.join(' ')}`);
    assert.match(res.stderr, /test.*next/);
    assert.doesNotMatch(res.stderr, /test\|next\|34|or '34'/);
  }

  // 3) deploy/66/deploy.sh -h & --stack 34 / LQA66_STACK=34 rejection
  const deployHelp = fx.runScript(deployShPath, ['-h']);
  assert.equal(deployHelp.status, 0);
  assert.match(deployHelp.stdout, /\[--stack test\|next\]/);
  assert.match(deployHelp.stdout, /LQA66_STACK=test\|next/);
  assert.doesNotMatch(deployHelp.stdout, /\b34\b/);

  for (const [args, env] of [
    [['--stack', '34'], {}],
    [['--stack=34'], {}],
    [['--stack', '34', '--dry-run'], {}],
    [['--dry-run'], { LQA66_STACK: '34' }],
    [['--stack'], {}],
  ]) {
    const res = fx.runScript(deployShPath, args, env);
    assert.equal(
      res.status,
      2,
      `deploy.sh should exit 2 for ${args.join(' ')}`,
    );
    assert.match(res.stderr, /test.*next/);
    assert.doesNotMatch(res.stderr, /test\|next\|34|or '34'/);
  }

  // 4) deploy/66/remote.sh & deploy/66/init-next.sh reject stack 34 and invalid stacks with exit 2
  for (const [args, env] of [
    [['--stack', '34', 'mo-next-1234567', 'api'], {}],
    [['--stack=34', 'mo-next-1234567', 'api'], {}],
    [['mo-next-1234567', 'api'], { LQA66_STACK: '34' }],
    [['mo-next-1234567', 'api'], { LQA66_STACK: 'bogus' }],
    [['--stack'], {}],
  ]) {
    const res = fx.runScript(remoteShPath, args, env);
    assert.equal(
      res.status,
      2,
      `remote.sh should exit 2 for ${args.join(' ')}`,
    );
    const combined = `${res.stdout}\n${res.stderr}`;
    assert.match(combined, /test.*next/);
    assert.doesNotMatch(combined, /test\|next\|34|or '34'/);
  }

  const initHelp = fx.runScript(initNextShPath, ['-h']);
  assert.equal(initHelp.status, 0);
  assert.match(initHelp.stdout, /\[--stack next\]/);
  assert.match(initHelp.stdout, /LQA66_STACK=next/);
  assert.doesNotMatch(initHelp.stdout, /\b34\b/);

  for (const [args, env] of [
    [['--stack', '34'], {}],
    [['--stack=34', '--dry-run'], {}],
    [['--dry-run'], { LQA66_STACK: '34' }],
    [['--stack', 'bogus'], {}],
    [['--stack'], {}],
  ]) {
    const res = fx.runScript(initNextShPath, args, env);
    assert.equal(
      res.status,
      2,
      `init-next.sh should exit 2 for ${args.join(' ')}`,
    );
    assert.match(res.stderr, /next/);
    assert.doesNotMatch(res.stderr, /next\|34|or '34'/);
  }

  // Zero SSH invocations occurred during all invalid-stack / help checks above
  assert.equal(fx.readSshCalls().length, 0);

  // 5) Both 'test' (default) and 'next' stacks continue to work identically in test.sh
  const defaultTestStack = fx.runTestSh(['--suite', 'unit']);
  assert.equal(defaultTestStack.status, 0, defaultTestStack.stderr);
  assert.match(defaultTestStack.stdout, /66 \[test\] release:/);
  assert.match(defaultTestStack.stdout, /\[unit\] tests=4 pass=4 fail=0/);

  const nextStack = fx.runTestSh(['--stack', 'next', '--suite', 'unit']);
  assert.equal(nextStack.status, 0, nextStack.stderr);
  assert.match(nextStack.stdout, /66 \[next\] release:/);
  assert.match(nextStack.stdout, /\[unit\] tests=4 pass=4 fail=0/);
});
