import React, { useEffect, useRef, useState } from 'react';
import type {
  Finding,
  ZentaoBugDraft,
  ZentaoBugPreview,
} from '@localqa/contracts';
import { defaultApiClient } from '../../api/index.ts';
import { Modal } from '../ui/Modal.tsx';
import { Field } from '../ui/Field.tsx';
import { Alert } from '../ui/Alert.tsx';

export interface ZentaoBugModalProps {
  findingId: string;
  preview: ZentaoBugPreview;
  onClose: () => void;
  onSubmitted: (updated: Finding) => void;
}

const MAX_ATTACHMENTS = 10;

const BUG_TYPE_OPTIONS: ReadonlyArray<{
  value: ZentaoBugDraft['type'];
  label: string;
}> = [
  { value: 'codeerror', label: '代码错误' },
  { value: 'config', label: '配置相关' },
  { value: 'install', label: '安装部署' },
  { value: 'security', label: '安全相关' },
  { value: 'performance', label: '性能问题' },
  { value: 'standard', label: '标准规范' },
  { value: 'automation', label: '测试脚本' },
  { value: 'designdefect', label: '设计缺陷' },
  { value: 'others', label: '其他' },
];

const SEVERITY_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 1, label: '1 - 致命' },
  { value: 2, label: '2 - 严重' },
  { value: 3, label: '3 - 一般' },
  { value: 4, label: '4 - 轻微' },
];

const PRI_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 1, label: '1 - 最高' },
  { value: 2, label: '2 - 高' },
  { value: 3, label: '3 - 中' },
  { value: 4, label: '4 - 低' },
];

const isImageAttachment = (att: { name: string; kind: string }): boolean =>
  att.kind === 'screenshot' || /\.(png|jpe?g|webp|gif|svg)$/i.test(att.name);

const initialSelectedAttachmentIds = (preview: ZentaoBugPreview): string[] => {
  const raw =
    preview.draft.attachmentIds.length > 0
      ? preview.draft.attachmentIds
      : preview.attachments.map((att) => att.artifactId);
  return Array.from(new Set(raw)).slice(0, MAX_ATTACHMENTS);
};

export const ZentaoBugModal: React.FC<ZentaoBugModalProps> = ({
  findingId,
  preview,
  onClose,
  onSubmitted,
}) => {
  const [title, setTitle] = useState(preview.draft.title);
  const [steps, setSteps] = useState(preview.draft.steps);
  const [severity, setSeverity] = useState<number>(preview.draft.severity);
  const [pri, setPri] = useState<number>(preview.draft.pri);
  const [type, setType] = useState<ZentaoBugDraft['type']>(preview.draft.type);
  const [assignedTo, setAssignedTo] = useState<string>(
    preview.draft.assignedTo ?? '',
  );
  const [openedBuild, setOpenedBuild] = useState<string>(
    preview.draft.openedBuild,
  );
  const [moduleIdInput, setModuleIdInput] = useState<string>(
    preview.draft.moduleId === null ? '' : String(preview.draft.moduleId),
  );
  const [selectedAttachmentIds, setSelectedAttachmentIds] = useState<string[]>(
    () => initialSelectedAttachmentIds(preview),
  );

  const [thumbUrls, setThumbUrls] = useState<Record<string, string>>({});
  const [brokenThumbs, setBrokenThumbs] = useState<Record<string, boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setTitle(preview.draft.title);
    setSteps(preview.draft.steps);
    setSeverity(preview.draft.severity);
    setPri(preview.draft.pri);
    setType(preview.draft.type);
    setAssignedTo(preview.draft.assignedTo ?? '');
    setOpenedBuild(preview.draft.openedBuild);
    setModuleIdInput(
      preview.draft.moduleId === null ? '' : String(preview.draft.moduleId),
    );
    setSelectedAttachmentIds(initialSelectedAttachmentIds(preview));
    setError(null);
  }, [preview]);

  useEffect(() => {
    let cancelled = false;
    const createdUrls: string[] = [];
    setThumbUrls({});
    setBrokenThumbs({});

    const imageAttachments = preview.attachments.filter(isImageAttachment);
    if (
      imageAttachments.length > 0 &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function'
    ) {
      void Promise.all(
        imageAttachments.map(async (att) => {
          try {
            const blob = await defaultApiClient.downloadArtifact(
              att.artifactId,
            );
            if (!blob || blob.size === 0) return;
            const url = URL.createObjectURL(blob);
            if (cancelled) {
              URL.revokeObjectURL(url);
              return;
            }
            createdUrls.push(url);
            setThumbUrls((prev) => ({ ...prev, [att.artifactId]: url }));
          } catch {
            // Omit thumbnail gracefully when artifact download fails.
          }
        }),
      );
    }

    return () => {
      cancelled = true;
      if (
        typeof URL !== 'undefined' &&
        typeof URL.revokeObjectURL === 'function'
      ) {
        for (const url of createdUrls) {
          URL.revokeObjectURL(url);
        }
      }
    };
  }, [preview.attachments]);

  const toggleAttachment = (artifactId: string) => {
    setSelectedAttachmentIds((prev) => {
      if (prev.includes(artifactId)) {
        return prev.filter((id) => id !== artifactId);
      }
      if (prev.length >= MAX_ATTACHMENTS) {
        return prev;
      }
      return [...prev, artifactId];
    });
  };

  const handleClose = () => {
    if (submittingRef.current) return;
    onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;

    const trimmedTitle = title.trim();
    const trimmedSteps = steps.trim();
    const trimmedBuild = openedBuild.trim();
    const trimmedAssignedTo = assignedTo.trim();
    const trimmedModule = moduleIdInput.trim();

    if (!trimmedTitle) {
      setError('请填写 Bug 标题');
      return;
    }
    if (!trimmedSteps) {
      setError('请填写复现步骤与说明');
      return;
    }
    if (!trimmedBuild) {
      setError('请填写影响版本（如 trunk）');
      return;
    }

    let parsedModuleId: number | null = null;
    if (trimmedModule !== '') {
      const num = Number(trimmedModule);
      if (!Number.isInteger(num) || num < 0) {
        setError('模块 ID 需为不小于 0 的整数，或留空');
        return;
      }
      parsedModuleId = num;
    }

    const selectedSet = new Set(selectedAttachmentIds);
    const orderedAttachmentIds = [
      ...preview.attachments
        .map((att) => att.artifactId)
        .filter((id) => selectedSet.has(id)),
      ...selectedAttachmentIds.filter(
        (id) => !preview.attachments.some((att) => att.artifactId === id),
      ),
    ].slice(0, MAX_ATTACHMENTS);

    const draft: ZentaoBugDraft = {
      title: trimmedTitle.slice(0, 255),
      steps: steps.slice(0, 20000),
      severity: Math.min(4, Math.max(1, Math.trunc(severity))),
      pri: Math.min(4, Math.max(1, Math.trunc(pri))),
      type,
      assignedTo: trimmedAssignedTo ? trimmedAssignedTo.slice(0, 120) : null,
      openedBuild: trimmedBuild.slice(0, 120),
      moduleId: parsedModuleId,
      attachmentIds: orderedAttachmentIds,
    };

    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const updated = await defaultApiClient.submitZentaoBug(findingId, {
        expectedVersion: preview.expectedVersion,
        draft,
      });
      submittingRef.current = false;
      setSubmitting(false);
      onSubmitted(updated);
      onClose();
    } catch (err) {
      submittingRef.current = false;
      setSubmitting(false);
      setError(
        err instanceof Error && err.message
          ? err.message
          : '提交到禅道失败，请稍后重试',
      );
    }
  };

  const routingLabel =
    preview.routing === 'developer' ? '提给开发' : '转产品确认';
  const atAttachmentLimit = selectedAttachmentIds.length >= MAX_ATTACHMENTS;

  return (
    <Modal
      title="提交到禅道"
      description={`禅道产品 ID：${preview.productId}`}
      size="lg"
      onClose={handleClose}
      closeOnOverlay={!submitting}
      overlayTestId="zentao-bug-modal-overlay"
      testId="zentao-bug-modal"
      closeTestId="btn-close-zentao-modal"
      footer={
        <>
          <span
            className="modal-footer-note"
            data-testid="zentao-submit-notice"
          >
            确认后会在禅道创建 Bug
          </span>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={handleClose}
            disabled={submitting}
            data-testid="btn-cancel-zentao-submit"
          >
            取消
          </button>
          <button
            type="submit"
            form="zentao-bug-form"
            className="btn btn-primary"
            disabled={submitting}
            data-testid="btn-confirm-zentao-submit"
          >
            {submitting ? '确认提交到禅道（提交中…）' : '确认提交到禅道'}
          </button>
        </>
      }
    >
      <Alert
        tone={preview.routing === 'developer' ? 'info' : 'warning'}
        className="lqa-modal-alert"
        title={`建议：${routingLabel}`}
        testId="zentao-routing-banner"
      >
        {preview.routingReason}
      </Alert>

      {error && (
        <Alert
          tone="danger"
          role="alert"
          className="lqa-modal-alert"
          testId="zentao-submit-error"
        >
          {error}
        </Alert>
      )}

      <form id="zentao-bug-form" onSubmit={(e) => void handleSubmit(e)}>
        <Field label="标题" htmlFor="zentao-bug-title" required>
          <input
            id="zentao-bug-title"
            type="text"
            className="form-input"
            maxLength={255}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            disabled={submitting}
            data-testid="zentao-draft-title"
          />
        </Field>

        <div className="grid-3">
          <Field label="严重程度" htmlFor="zentao-bug-severity" required>
            <select
              id="zentao-bug-severity"
              className="form-select"
              value={String(severity)}
              onChange={(e) => setSeverity(Number(e.target.value))}
              disabled={submitting}
              data-testid="zentao-draft-severity"
            >
              {SEVERITY_OPTIONS.map((opt) => (
                <option key={opt.value} value={String(opt.value)}>
                  {opt.label}
                </option>
              ))}
            </select>
          </Field>

          <Field label="优先级" htmlFor="zentao-bug-pri" required>
            <select
              id="zentao-bug-pri"
              className="form-select"
              value={String(pri)}
              onChange={(e) => setPri(Number(e.target.value))}
              disabled={submitting}
              data-testid="zentao-draft-pri"
            >
              {PRI_OPTIONS.map((opt) => (
                <option key={opt.value} value={String(opt.value)}>
                  {opt.label}
                </option>
              ))}
            </select>
          </Field>

          <Field label="类型" htmlFor="zentao-bug-type" required>
            <select
              id="zentao-bug-type"
              className="form-select"
              value={type}
              onChange={(e) =>
                setType(e.target.value as ZentaoBugDraft['type'])
              }
              disabled={submitting}
              data-testid="zentao-draft-type"
            >
              {BUG_TYPE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </Field>
        </div>

        <div className="grid-3">
          <Field label="指派给" htmlFor="zentao-bug-assigned-to" optional>
            <input
              id="zentao-bug-assigned-to"
              type="text"
              className="form-input"
              maxLength={120}
              placeholder="留空表示不指派"
              value={assignedTo}
              onChange={(e) => setAssignedTo(e.target.value)}
              disabled={submitting}
              data-testid="zentao-draft-assigned-to"
            />
          </Field>

          <Field label="影响版本" htmlFor="zentao-bug-opened-build" required>
            <input
              id="zentao-bug-opened-build"
              type="text"
              className="form-input"
              maxLength={120}
              placeholder="trunk"
              value={openedBuild}
              onChange={(e) => setOpenedBuild(e.target.value)}
              disabled={submitting}
              data-testid="zentao-draft-opened-build"
            />
          </Field>

          <Field label="所属模块 ID" htmlFor="zentao-bug-module-id" optional>
            <input
              id="zentao-bug-module-id"
              type="number"
              min={0}
              step={1}
              className="form-input"
              placeholder="留空不指定"
              value={moduleIdInput}
              onChange={(e) => setModuleIdInput(e.target.value)}
              disabled={submitting}
              data-testid="zentao-draft-module-id"
            />
          </Field>
        </div>

        <Field label="步骤" htmlFor="zentao-bug-steps" required>
          <textarea
            id="zentao-bug-steps"
            className="form-textarea"
            rows={8}
            maxLength={20000}
            value={steps}
            onChange={(e) => setSteps(e.target.value)}
            disabled={submitting}
            data-testid="zentao-draft-steps"
          />
        </Field>

        <Field
          label={`附件（已选 ${selectedAttachmentIds.length} / ${preview.attachments.length}）`}
          hint={
            preview.attachments.length > 0
              ? atAttachmentLimit &&
                preview.attachments.length > MAX_ATTACHMENTS
                ? '已达到上限：最多只能勾选 10 个附件，如需更换请先取消其他附件。'
                : '默认勾选可上传的现场截图，最多可选择 10 个附件。'
              : undefined
          }
          className="lqa-flush-field"
        >
          {preview.attachments.length === 0 ? (
            <p className="muted text-xs" data-testid="zentao-no-attachments">
              当前问题暂无可上传的截图附件。
            </p>
          ) : (
            <div
              className="panel stack stack-sm"
              data-testid="zentao-attachments-list"
            >
              {preview.attachments.map((att) => {
                const checked = selectedAttachmentIds.includes(att.artifactId);
                const disableCheck =
                  submitting || (!checked && atAttachmentLimit);
                const thumbUrl = thumbUrls[att.artifactId];
                const showThumb =
                  Boolean(thumbUrl) && !brokenThumbs[att.artifactId];
                return (
                  <label
                    key={att.artifactId}
                    className="row spread"
                    data-testid={`zentao-attachment-item-${att.artifactId}`}
                  >
                    <span className="check grow">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={disableCheck}
                        onChange={() => toggleAttachment(att.artifactId)}
                        data-testid={`zentao-attachment-checkbox-${att.artifactId}`}
                      />
                      <span>
                        <span className="strong">{att.name}</span>
                        <span className="subtle text-xs"> · {att.kind}</span>
                      </span>
                    </span>
                    {showThumb && (
                      <img
                        src={thumbUrl}
                        alt={att.name}
                        style={{
                          width: 64,
                          height: 42,
                          objectFit: 'cover',
                          borderRadius: 'var(--radius-sm)',
                          border: '1px solid var(--color-border-subtle)',
                          flexShrink: 0,
                        }}
                        onError={() =>
                          setBrokenThumbs((prev) => ({
                            ...prev,
                            [att.artifactId]: true,
                          }))
                        }
                        data-testid={`zentao-attachment-thumb-${att.artifactId}`}
                      />
                    )}
                  </label>
                );
              })}
            </div>
          )}
        </Field>
      </form>
    </Modal>
  );
};
