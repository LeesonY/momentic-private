import React, { useSyncExternalStore } from 'react';
import { Alert } from '../ui/Alert.tsx';
import { AppIcon } from '../ui/AppIcon.tsx';
import {
  describeRunWaitingDetail,
  dismissRunStartupNotice,
  resolveActiveRunStartupNotice,
  subscribeRunStartupNotices,
  type RunLikeForWaiting,
} from '../sessions/runWaiting.ts';

export function useActiveRunStartupNotice(
  runId: string | null | undefined,
  run: RunLikeForWaiting | null | undefined,
): string | null {
  return useSyncExternalStore(
    subscribeRunStartupNotices,
    () => resolveActiveRunStartupNotice(runId, run),
    () => resolveActiveRunStartupNotice(runId, run),
  );
}

export const RunStartupNoticeBanner: React.FC<{
  notice: string | null;
  onDismiss?: () => void;
}> = ({ notice, onDismiss }) => {
  if (!notice) return null;
  return (
    <Alert
      tone="warning"
      role="status"
      testId="run-startup-notice"
      className="mo-startup-notice"
      action={
        onDismiss ? (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onDismiss}
            data-testid="btn-dismiss-startup-notice"
          >
            知道了
          </button>
        ) : undefined
      }
    >
      <strong className="mo-startup-notice-text">{notice}</strong>
    </Alert>
  );
};

export const ConnectedRunStartupNoticeBanner: React.FC<{
  runId: string | null | undefined;
  run: RunLikeForWaiting | null | undefined;
}> = ({ runId, run }) => {
  const notice = useActiveRunStartupNotice(runId, run);
  if (!notice) return null;
  const targetId = runId || run?.id;
  return (
    <RunStartupNoticeBanner
      notice={notice}
      onDismiss={targetId ? () => dismissRunStartupNotice(targetId) : undefined}
    />
  );
};

export const RunWaitingBanner: React.FC<{
  run: RunLikeForWaiting | null | undefined;
  now?: Date;
}> = ({ run, now }) => {
  const detail = describeRunWaitingDetail(run, now);
  if (!detail) return null;

  return (
    <div
      className={`alert alert-${detail.tone} mo-waiting-banner`}
      role="status"
      data-testid="run-waiting-banner"
      data-waiting-reason={detail.reason}
    >
      <AppIcon
        name={detail.tone === 'warning' ? 'alert-triangle' : 'clock'}
        size={16}
      />
      <div className="alert-body">
        <div className="alert-title" data-testid="run-waiting-headline">
          {detail.headline}
        </div>
        <p className="mo-waiting-detail" data-testid="run-waiting-description">
          {detail.description}
        </p>
        {detail.metrics.length > 0 && (
          <dl className="mo-waiting-metrics" data-testid="run-waiting-metrics">
            {detail.metrics.map((metric) => (
              <div className="mo-waiting-metric" key={metric.label}>
                <dt>{metric.label}</dt>
                <dd>{metric.value}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </div>
  );
};
