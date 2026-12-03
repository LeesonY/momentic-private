import React from 'react';
import type { ModelReasoningEffort } from '@localqa/contracts';
import { Field } from '../ui/Field.tsx';
import { MODEL_REASONING_EFFORTS, reasoningEffortLabels } from './modelForm.ts';

/** '' keeps the provider default: no reasoning_effort is sent. */
export function ReasoningEffortField({
  id,
  value,
  onChange,
  disabled = false,
}: {
  id: string;
  value: ModelReasoningEffort | '';
  onChange: (value: ModelReasoningEffort | '') => void;
  disabled?: boolean;
}) {
  return (
    <Field
      label="思考强度"
      optional
      htmlFor={id}
      hint="以 reasoning_effort 发给模型；越高越慢、消耗的输出 token 越多。各模型支持的档位不同（如 GPT-6.2 不支持 none），不支持的档位会让调用失败，改完建议重新探测"
    >
      <select
        id={id}
        className="form-select"
        value={value}
        disabled={disabled}
        data-testid={id}
        onChange={(event) =>
          onChange(event.target.value as ModelReasoningEffort | '')
        }
      >
        <option value="">默认（不指定，由服务决定）</option>
        {MODEL_REASONING_EFFORTS.map((effort) => (
          <option key={effort} value={effort}>
            {reasoningEffortLabels[effort]}
          </option>
        ))}
      </select>
    </Field>
  );
}
