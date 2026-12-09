export function createCapacityProbeScheduler(
  probe,
  {
    intervalMs = 15_000,
    maxBackoffMs = 60_000,
    now = Date.now,
    onError = console.warn,
  } = {},
) {
  let nextAt = 0;
  let failureCount = 0;
  let inFlight = null;

  function startIfDue() {
    if (inFlight || now() < nextAt) return null;

    const flight = Promise.resolve()
      .then(probe)
      .then(() => {
        failureCount = 0;
        nextAt = now() + intervalMs;
      })
      .catch((error) => {
        failureCount += 1;
        const retryInMs = Math.min(
          intervalMs * 2 ** Math.min(failureCount - 1, 10),
          maxBackoffMs,
        );
        nextAt = now() + retryInMs;
        try {
          onError(error, { failureCount, retryInMs });
        } catch {
          // Probe logging must not turn a fail-open health check into a loop error.
        }
      })
      .finally(() => {
        inFlight = null;
      });
    inFlight = flight;
    return flight;
  }

  return {
    startIfDue,
    get state() {
      return { failureCount, inFlight: inFlight !== null, nextAt };
    },
  };
}
