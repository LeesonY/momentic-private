import React, { useEffect, useState } from 'react';
import type { Finding, TriagePreview } from '@localqa/contracts';
import { defaultApiClient } from '../../api/index.ts';
import { useApp } from '../../state/AppContext.tsx';
import { Modal } from '../ui/Modal.tsx';
import { Field } from '../ui/Field.tsx';
import { Alert } from '../ui/Alert.tsx';
import { AppIcon } from '../ui/AppIcon.tsx';

interface TriageModalProps {
  finding: Finding;
  isOpen: boolean;
  onClose: () => void;
  onSuccess: (updatedFinding: Finding) => void;
}

type TriageDisposition =
  | 'accepted'
  | 'duplicate'
  | 'works_as_intended'
  | 'cannot_reproduce'
  | 'closed';

const WORKS_AS_INTENDED_HINT =
  '提交后会生成一条待批准的知识草稿；批准后，之后的测试不会再把这个行为当问题报告。';

const TRIAGE_COMMIT_NOTICE =
  '确认提交后会写入权威审计日志并更新问题状态。如判错，可再次审查改回；在审核队列中提交的判定可按 Z 撤销。';

export const TriageModal: React.FC<TriageModalProps> = ({
  finding,
  isOpen,
  onClose,
  onSuccess,
}) => {
  const { setRoute } = useApp();
  const [disposition, setDisposition] = useState<TriageDisposition>('accepted');
  const [reason, setReason] = useState<string>('');
  const [preview, setPreview] = useState<TriagePreview | null>(null);
  const [completedWithDraft, setCompletedWithDraft] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDisposition('accepted');
    setReason('');
    setPreview(null);
    setCompletedWithDraft(false);
    setLoading(false);
    setError(null);
  }, [finding.id, isOpen]);

  if (!isOpen) return null;

  const handleRequestPreview = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reason.trim()) {
      setError('请输入具体的审查判定理由');
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const p = await defaultApiClient.previewTriage(
        finding.id,
        disposition,
        reason,
        finding.version,
      );
      setPreview(p);
    } catch (err) {
      setError(err instanceof Error ? err.message : '生成审查预览失败');
    } finally {
      setLoading(false);
    }
  };

  const handleCommit = async () => {
    if (!preview) return;
    setLoading(true);
    setError(null);
    try {
      const updated = await defaultApiClient.commitTriage(finding.id, {
        expectedVersion: finding.version,
        confirmationToken: preview.confirmationToken,
        disposition: preview.disposition,
        reason: preview.reason,
      });
      onSuccess(updated);
      if (preview.disposition === 'works_as_intended') {
        setCompletedWithDraft(true);
      } else {
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '确认提交审查决议失败');
    } finally {
      setLoading(false);
    }
  };

  const handleGoToKnowledge = () => {
    onClose();
    setRoute('knowledge');
  };

  const dispositionLabels: Record<string, string> = {
    accepted: '接受为有效缺陷',
    duplicate: '标记为重复缺陷',
    works_as_intended: '符合预期，无需修复',
    cannot_reproduce: '无法复现',
    closed: '直接关闭',
  };

  const modalTitle = completedWithDraft
    ? '审查决议已提交'
    : preview
      ? '确认审查决议'
      : '人工审查缺陷';

  return (
    <Modal
      title={modalTitle}
      description={finding.title}
      onClose={onClose}
      overlayTestId="triage-modal-overlay"
      testId="triage-modal-content"
      footer={
        completedWithDraft ? (
          <>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={onClose}
              data-testid="btn-close-triage-complete"
            >
              关闭
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleGoToKnowledge}
              data-testid="btn-go-to-knowledge"
            >
              <AppIcon name="book" size={14} />
              前往知识库
            </button>
          </>
        ) : !preview ? (
          <>
            <button type="button" className="btn btn-ghost" onClick={onClose}>
              取消
            </button>
            <button
              type="submit"
              form="triage-form"
              className="btn btn-primary"
              disabled={loading}
              data-testid="btn-request-triage-preview"
            >
              {loading ? '生成预览中...' : '生成决议预览'}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="btn btn-ghost modal-footer-start"
              onClick={() => setPreview(null)}
            >
              <AppIcon name="chevron-left" size={14} />
              返回修改
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleCommit}
              disabled={loading}
              data-testid="btn-commit-triage-confirm"
            >
              {loading ? '提交中...' : '确认提交决议'}
            </button>
          </>
        )
      }
    >
      {error && (
        <Alert tone="danger" className="lqa-modal-alert">
          {error}
        </Alert>
      )}

      {completedWithDraft ? (
        <div className="stack" data-testid="triage-knowledge-draft-complete">
          <Alert tone="success" testId="triage-knowledge-draft-success">
            审查决议已提交，并已生成一条待批准的知识草稿；前往项目知识库批准后，之后的测试不会再把这个行为当问题报告。
          </Alert>
        </div>
      ) : !preview ? (
        <form id="triage-form" onSubmit={handleRequestPreview}>
          <Field label="审查决议" htmlFor="triage-disposition">
            <select
              id="triage-disposition"
              className="form-select"
              value={disposition}
              onChange={(e) =>
                setDisposition(e.target.value as TriageDisposition)
              }
              data-testid="triage-disposition-select"
            >
              <option value="accepted">接受为有效缺陷</option>
              <option value="duplicate">标记为重复缺陷</option>
              <option value="works_as_intended">符合预期，无需修复</option>
              <option value="cannot_reproduce">无法复现</option>
              <option value="closed">直接关闭</option>
            </select>
          </Field>

          {disposition === 'works_as_intended' && (
            <Alert
              tone="info"
              className="lqa-modal-alert"
              testId="triage-works-as-intended-hint"
            >
              {WORKS_AS_INTENDED_HINT}
            </Alert>
          )}

          <Field label="判定依据与说明" htmlFor="triage-reason">
            <textarea
              id="triage-reason"
              className="form-textarea"
              rows={4}
              placeholder="记录审查理由、业务预期来源或修复交接备注…"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              data-testid="triage-reason-textarea"
            />
          </Field>
        </form>
      ) : (
        <div className="stack">
          <dl className="kv panel" data-testid="triage-preview-card">
            <dt>变更后状态</dt>
            <dd className="strong" title={preview.disposition}>
              {dispositionLabels[preview.disposition] ?? preview.disposition}
            </dd>
            <dt>判定依据</dt>
            <dd>{preview.reason}</dd>
            <dt>确认令牌</dt>
            <dd>
              <code className="break-all">{preview.confirmationToken}</code>
            </dd>
            <dt>有效期至</dt>
            <dd>
              {new Date(preview.expiresAt).toLocaleTimeString()}（300 秒内有效）
            </dd>
          </dl>
          {preview.disposition === 'works_as_intended' && (
            <Alert tone="info" testId="triage-works-as-intended-hint">
              {WORKS_AS_INTENDED_HINT}
            </Alert>
          )}
          <Alert tone="warning" testId="triage-commit-notice">
            {TRIAGE_COMMIT_NOTICE}
          </Alert>
        </div>
      )}
    </Modal>
  );
};
