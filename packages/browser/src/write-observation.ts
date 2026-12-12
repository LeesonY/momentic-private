import type { Frame, Page, Request } from 'playwright';

/** Everything in this module is opt-in, for a grant classified as a business write. */
export interface DomSettleResult {
  stable: boolean;
  waitedMs: number;
  /** The compatibility observation can proceed even if no probe survived. */
  observationFailed?: true;
}

type ReplacementDocument = { request: Request; confirmed: boolean };

export interface WriteNetworkWatch {
  /** Wait for dispatch-time writes to receive requestfinished/requestfailed. */
  settle(signal?: AbortSignal, deadline?: number): Promise<number | undefined>;
  isConfirmed(checkpoint: number | undefined): boolean;
  /** Whether the relevant document/redirect observation is ready; GET polling is ignored. */
  isObservationReady(checkpoint: number | undefined): boolean;
  replacementDocument(): ReplacementDocument | undefined;
  stop(): void;
}

export interface WriteDomSettle {
  settle(signal?: AbortSignal): Promise<DomSettleResult>;
  /** Check the *same* probe in the current main document after snapshot capture. */
  verify(): Promise<boolean>;
  deadline(): number;
  stop(): Promise<void>;
}

export interface WriteDomOptions {
  quietMs?: number;
  maxMs?: number;
  signal?: AbortSignal | undefined;
  replacementDocument: () => ReplacementDocument | undefined;
}

/** Playwright handle RPCs do not accept an action timeout or AbortSignal. */
export async function beforeWriteDeadline<T>(
  work: Promise<T>,
  deadline: number,
  signal?: AbortSignal,
): Promise<T | undefined> {
  if (signal?.aborted || performance.now() >= deadline) {
    // The RPC may already have started; do not leak a late rejection.
    void work.catch(() => {});
    return undefined;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort!: () => void;
  try {
    const result = await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        abort = () => resolve(undefined);
        signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(abort, Math.max(0, deadline - performance.now()));
      }),
    ]);
    return signal?.aborted || performance.now() >= deadline
      ? undefined
      : result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

function pause(deadline: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || performance.now() >= deadline)
    return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.min(50, deadline - performance.now()));
    signal?.addEventListener('abort', done, { once: true });
  });
}

const isReadRequest = (request: Request) =>
  ['GET', 'HEAD', 'OPTIONS'].includes(request.method().toUpperCase());

/**
 * Observe from before the first input command until its final observation.
 * Context-level request events include the initial navigation of new tabs,
 * which may not even have a Frame yet. A new/unknown page is deliberately
 * unconfirmed; the old page's healthy snapshot cannot prove its outcome.
 */
export function watchWriteNetwork(
  page: Page,
  { graceMs = 250, maxMs = 2500 } = {},
): WriteNetworkWatch {
  const context = page.context();
  const knownPages = new Set([...context.pages(), page]);
  const mainFrame = page.mainFrame();
  const origin = new URL(page.url()).origin;
  const withoutHash = (url: string) => url.split('#')[0];
  const tracked = new WeakSet<Request>();
  const pending = new Set<Request>();
  const pendingWrites = new Set<Request>();
  let writeRevision = 0;
  let lastWriteActivityAt = -Infinity;
  let outcomeUnknown = false;
  let firstSettleAt: number | undefined;
  let navigationUnknown = false;
  let observationUnsettled = false;
  let navigation:
    | {
        request: Request;
        committed: boolean;
        loaded: boolean;
        finished: boolean;
      }
    | undefined;
  const writeChanged = () => {
    writeRevision++;
    lastWriteActivityAt = performance.now();
  };
  const newPage = (candidate: Page) => {
    if (!knownPages.has(candidate)) outcomeUnknown = true;
  };
  const onPageClosed = () => {
    outcomeUnknown = true;
  };
  const onRequest = (request: Request) => {
    const url = request.url();
    if (!/^https?:\/\//i.test(url)) return;
    const isNavigation = request.isNavigationRequest();
    let frame: Frame;
    try {
      frame = request.frame();
      const owner = frame.page();
      if (owner !== page) {
        // Do not attribute requests of existing sibling tabs to this action.
        newPage(owner);
        return;
      }
    } catch {
      // Initial popup navigation or a request with no provable page owner.
      if (isNavigation || !isReadRequest(request)) outcomeUnknown = true;
      return;
    }
    const from = request.redirectedFrom();
    const mainNavigation = isNavigation && frame === mainFrame;
    const writeRequest = !isReadRequest(request);
    if (writeRequest) {
      pendingWrites.add(request);
      writeChanged();
    }
    if (mainNavigation || writeRequest || (from && tracked.has(from))) {
      tracked.add(request);
      pending.add(request);
    }
    // Even a standalone GET replacing the main document must be observed:
    // a response/snapshot from the old document is not its confirmation.
    if (mainNavigation) {
      // The public navigation event has a Frame/URL, not a Request ID. An
      // unfinished independent navigation at the same URL cannot vouch for
      // this request's commit. A direct redirect of the old hop is different.
      if (
        navigation &&
        from !== navigation.request &&
        !(navigation.committed && navigation.loaded && navigation.finished)
      )
        navigationUnknown = true;
      navigation = {
        request,
        committed: false,
        loaded: false,
        finished: false,
      };
    }
  };
  const onFinished = (request: Request) => {
    if (!pending.delete(request)) return;
    if (pendingWrites.delete(request)) writeChanged();
    if (navigation?.request === request) navigation.finished = true;
  };
  const onFailed = (request: Request) => {
    const wasNavigation = navigation?.request === request;
    const wasTracked = tracked.has(request);
    const writeFailed = pendingWrites.delete(request);
    pending.delete(request);
    if (writeFailed) {
      writeRevision++;
      lastWriteActivityAt = performance.now();
      outcomeUnknown = true;
    }
    if (wasNavigation || (wasTracked && !writeFailed)) {
      observationUnsettled = true;
      if (wasNavigation) navigation = undefined;
    }
  };
  const onNavigated = (frame: Frame) => {
    if (frame !== mainFrame || !navigation) return;
    if (
      !navigation.committed &&
      withoutHash(frame.url()) === withoutHash(navigation.request.url())
    )
      navigation.committed = true;
    else {
      // A further history/hash change cannot prove which replacement was read.
      navigation = undefined;
      navigationUnknown = true;
    }
  };
  const onLoaded = () => {
    if (navigation?.committed && !navigation.loaded) navigation.loaded = true;
  };
  const navigationComplete = () =>
    !navigation ||
    (navigation.committed && navigation.loaded && navigation.finished);
  const writeComplete = (now: number, start: number) =>
    !page.isClosed() &&
    !outcomeUnknown &&
    pendingWrites.size === 0 &&
    now - start >= graceMs &&
    (lastWriteActivityAt === -Infinity || now - lastWriteActivityAt >= graceMs);
  context.on('page', newPage);
  context.on('request', onRequest);
  context.on('requestfinished', onFinished);
  context.on('requestfailed', onFailed);
  page.on('popup', newPage);
  page.on('close', onPageClosed);
  page.on('framenavigated', onNavigated);
  page.on('domcontentloaded', onLoaded);
  return {
    settle: async (signal, deadline) => {
      const start = (firstSettleAt ??= performance.now());
      const end = deadline ?? start + maxMs;
      while (!signal?.aborted && !outcomeUnknown && !page.isClosed()) {
        const now = performance.now();
        if (now <= end && writeComplete(now, start)) return writeRevision;
        if (now >= end) break;
        await pause(end, signal);
      }
      // A cap without a complete quiet interval is not cured by a body
      // eventually arriving while the DOM or snapshot is being read.
      outcomeUnknown = true;
      return undefined;
    },
    isConfirmed: (checkpoint) =>
      checkpoint !== undefined &&
      !outcomeUnknown &&
      !page.isClosed() &&
      checkpoint === writeRevision &&
      pendingWrites.size === 0,
    isObservationReady: (checkpoint) =>
      checkpoint !== undefined &&
      !page.isClosed() &&
      !observationUnsettled &&
      !navigationUnknown &&
      pending.size === 0 &&
      navigationComplete(),
    replacementDocument: () => {
      if (
        navigationUnknown ||
        outcomeUnknown ||
        !navigation ||
        page.isClosed() ||
        new URL(navigation.request.url()).origin !== origin
      )
        return undefined;
      return {
        request: navigation.request,
        confirmed: navigationComplete(),
      };
    },
    stop: () => {
      context.off('page', newPage);
      context.off('request', onRequest);
      context.off('requestfinished', onFinished);
      context.off('requestfailed', onFailed);
      page.off('popup', newPage);
      page.off('close', onPageClosed);
      page.off('framenavigated', onNavigated);
      page.off('domcontentloaded', onLoaded);
    },
  };
}

/**
 * The write probe survives settle() so the same document can be verified
 * again after capture. One bounded re-arm is possible for a proven owned
 * main-document replacement. The legacy DOM settle path is separate.
 */
export async function beginWriteDomSettle(
  page: Page,
  { quietMs = 300, maxMs = 1500, signal, replacementDocument }: WriteDomOptions,
): Promise<WriteDomSettle> {
  const install = () =>
    page.evaluateHandle(() => {
      const observedDocument = document;
      let structural = 0;
      let lastAt = performance.now();
      const changed = (records: MutationRecord[]) => {
        for (const record of records) {
          if (record.type !== 'childList') continue;
          if (!record.addedNodes.length && !record.removedNodes.length)
            continue;
          structural++;
          lastAt = performance.now();
          return;
        }
      };
      const observer = new MutationObserver(changed);
      observer.observe(observedDocument, { childList: true, subtree: true });
      return {
        state: () => {
          changed(observer.takeRecords());
          return {
            structural,
            lastAt,
            now: performance.now(),
            sameDocument: observedDocument === document,
          };
        },
        stop: () => observer.disconnect(),
      };
    });
  type Probe = Awaited<ReturnType<typeof install>>;
  // Both RPCs are attempted even on timeout/abort: waiting for the first one
  // must not prevent a best-effort handle release, or retain the session lock.
  const release = async (probe: Probe, end: number) => {
    await beforeWriteDeadline(
      probe.evaluate((value) => value.stop()).catch(() => {}),
      end,
      signal,
    );
    await beforeWriteDeadline(
      probe.dispose().catch(() => {}),
      end,
      signal,
    );
  };
  const installBefore = async (end: number) => {
    const pending = install().catch(() => null);
    const probe = await beforeWriteDeadline(pending, end, signal);
    if (!probe) void pending.then((late) => late && release(late, end));
    return probe ?? undefined;
  };
  const initialDeadline = performance.now() + maxMs;
  let installed = await installBefore(initialDeadline);
  let startedAt: number | undefined;
  let probeStartedAt = 0;
  let probeLost = false;
  let rearmAttempted = false;
  let rearmedRequest: Request | undefined;
  let proof: { probe: Probe; structural: number } | undefined;
  let stopped = false;
  const deadline = () =>
    startedAt === undefined ? initialDeadline : startedAt + maxMs;
  const readState = (probe: Probe) =>
    beforeWriteDeadline(
      // Run in the *current* main frame, with the original document's handle.
      // Playwright rejects a handle that belongs to another execution context.
      page.evaluate((value) => value.state(), probe).catch(() => null),
      deadline(),
      signal,
    );
  const replacementStillCurrent = () => {
    if (!rearmedRequest) return true;
    const current = replacementDocument();
    return current?.confirmed && current.request === rearmedRequest;
  };
  return {
    deadline,
    settle: async () => {
      if (startedAt === undefined) {
        startedAt = performance.now();
        probeStartedAt = startedAt;
      }
      const start = startedAt;
      const end = deadline();
      const waitedMs = () => performance.now() - start;
      proof = undefined;
      if (!installed)
        return { stable: true, waitedMs: 0, observationFailed: true };
      while (!signal?.aborted && performance.now() < end) {
        const state = probeLost ? null : await readState(installed);
        if (state === undefined) break;
        if (!state?.sameDocument) {
          probeLost = true;
          const replacement = !rearmAttempted && replacementDocument();
          if (!replacement) break;
          if (!replacement.confirmed) {
            await pause(end, signal);
            continue;
          }
          // Even a failed/abandoned installation consumes the single re-arm
          // allowance. A timeout timer can fire just before the precise
          // monotonic deadline; the remaining fraction is not a fresh try.
          rearmAttempted = true;
          const next = await installBefore(end);
          const current = replacementDocument();
          if (
            !next ||
            !current?.confirmed ||
            current.request !== replacement.request ||
            signal?.aborted ||
            performance.now() >= end
          ) {
            if (next) void release(next, end);
            break;
          }
          void release(installed, end);
          installed = next;
          rearmedRequest = replacement.request;
          probeStartedAt = performance.now();
          probeLost = false;
          continue;
        }
        const quietFor =
          state.structural > 0
            ? state.now - state.lastAt
            : performance.now() - probeStartedAt;
        if (quietFor >= quietMs && replacementStillCurrent()) {
          proof = { probe: installed, structural: state.structural };
          return { stable: true, waitedMs: waitedMs() };
        }
        await pause(end, signal);
      }
      return probeLost
        ? { stable: true, waitedMs: waitedMs(), observationFailed: true }
        : { stable: false, waitedMs: waitedMs() };
    },
    verify: async () => {
      const settled = proof;
      if (!settled || !replacementStillCurrent() || page.isClosed())
        return false;
      const state = await readState(settled.probe);
      return (
        state?.sameDocument === true &&
        state.structural === settled.structural &&
        replacementStillCurrent() === true &&
        !page.isClosed()
      );
    },
    stop: async () => {
      if (stopped) return;
      stopped = true;
      if (installed) await release(installed, deadline());
      installed = undefined;
      proof = undefined;
    },
  };
}
