import React from 'react';
import type { ModelProfile } from '@localqa/contracts';
import { AppIcon } from '../ui/AppIcon.tsx';

export interface ProjectModelPickerProps {
  models: readonly ModelProfile[];
  value: string;
  onChange: (modelProfileId: string) => void;
  defaultModelProfileId?: string | null;
  defaultOptionLabel?: string;
  label?: string;
  ariaLabel?: string;
  testId?: string;
  disabled?: boolean;
}

/** Shared selector for project-authorized model profiles (the session composer
 * and one-off finding retests use the same choices and disabled filtering). */
export const ProjectModelPicker: React.FC<ProjectModelPickerProps> = ({
  models,
  value,
  onChange,
  defaultModelProfileId,
  defaultOptionLabel,
  label = '模型',
  ariaLabel = '模型',
  testId = 'select-model-profile',
  disabled = false,
}) => {
  const defaultModel = models.find(
    (model) => model.id === defaultModelProfileId,
  );
  const available = models.filter((model) => model.status !== 'disabled');

  return (
    <label className="mo-setting-row">
      <span>
        <AppIcon name="cpu" size={15} /> {label}
      </span>
      <select
        aria-label={ariaLabel}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        data-testid={testId}
      >
        <option value="">
          {defaultOptionLabel ??
            (defaultModel
              ? `默认：${defaultModel.name}`
              : '项目默认或授权模型')}
        </option>
        {available.map((model) => (
          <option key={model.id} value={model.id}>
            {model.name}（{model.dataBoundary === 'external' ? '外部' : '内部'}
            ）
          </option>
        ))}
      </select>
    </label>
  );
};
