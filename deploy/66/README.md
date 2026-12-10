# Deploying LocalQA to 66

`deploy.sh` publishes the pushed checkout to either the `test` stack or the isolated `next` stack. It continues to select only changed services by default; `--all`, `--force`, `--dry-run`, and `--stack` retain their existing meanings.

```bash
deploy/66/deploy.sh                         # default test stack, auto build mode
DEPLOY_BUILD_MODE=serial deploy/66/deploy.sh --stack next
DEPLOY_BUILD_MODE=parallel deploy/66/deploy.sh --all --dry-run
```

## Build mode

Set `DEPLOY_BUILD_MODE` to:

- `auto` (default): use the existing memory-based choice. At startup, builds are parallel when `MemAvailable` is at least 6000 MiB; below that, services build serially. If a parallel batch later falls below 1500 MiB, the script stops the in-flight builds, retains any completed images, waits up to five minutes for `MemAvailable` to recover to at least 1500 MiB, then serially rebuilds only images that are still missing.
- `serial`: build the selected services one at a time regardless of startup memory. A build is refused/stopped if `MemAvailable` is below 1500 MiB.
- `parallel`: build the selected services together regardless of the 6000 MiB startup preference. The 1500 MiB emergency threshold still applies; after a low-memory interruption, the script waits for recovery and serially completes the remaining images.

The deployment flow after successful image builds (image reuse/tagging, running-job guard, database backup, health checks, rollback, and runbook update) is otherwise unchanged. Immediately before migrations the remote runner stops the old `orchestrator` and `worker`, ensuring legacy processes release `run_budgets` row locks and cannot write `audit_log` concurrently with migration 059. After migration it starts changed services plus both core services; rollback also restarts both core services. This is deliberate even when `orchestrator` or `worker` were not selected for rebuild. `--force` is still the only way to deploy while jobs are active and authorizes their interruption.

The deployment mode is validated locally and forwarded to the remote runner. Before migrations, the remote runner stops the old `orchestrator` and `worker` containers to release any open `run_budgets` row locks and audit-log writes; after migration it starts the selected services plus both core services. Rollback also restarts the core services, including when the migration fails. `--force` retains its existing meaning and is the explicit authorization to interrupt active jobs. For diagnosis, the remote build helper supports injected `LQA_MEMINFO_FILE`, `LQA_DOCKER_BIN`, `LQA_PKILL_BIN`, `LQA_BUILD_RECOVERY_TIMEOUT_SECONDS`, `LQA_BUILD_RECOVERY_POLL_SECONDS`, and `LQA_MEM_WATCH_INTERVAL`; normal deployments should leave these unset.

## Local build-flow tests

Run the isolated fake-Docker/fake-meminfo tests with a timeout:

```bash
timeout 120 bash deploy/66/build-images.test.sh
```

Run the isolated build and migration-order checks with timeouts:

```bash
timeout 120 bash deploy/66/build-images.test.sh
timeout 120 bash deploy/66/migration-quiesce.test.sh
```

The migration test statically verifies that the active-job/`--force` guard and backup precede stopping the old lock writers, that the stop completes before migration, and that both core services are restarted after migration and on rollback. No live Docker daemon or 66 host is needed.
