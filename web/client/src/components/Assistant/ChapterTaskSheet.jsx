import { useState } from 'react';
import { Input, InputNumber, Button } from 'antd';
import { ChevronDown, ChevronUp, ClipboardList, Play } from 'lucide-react';
import { TASK_FIELDS, isTaskReady, summarizeTask } from './chapterTaskForm';

/** 常驻显示的三项：这一章要发生什么 / 谁在场与视角 / 目标字数。 */
const CORE_KEYS = ['what', 'cast', 'targetWords'];

function Field({ field, value, onChange, disabled }) {
  const common = {
    id: `ct-task-${field.key}`,
    value: field.type === 'number' ? (Number(value) || null) : value || '',
    placeholder: field.placeholder,
    disabled,
    className: 'ct-task-input',
  };

  return (
    <div className="ct-task-field">
      <label htmlFor={common.id} className="ct-task-label">
        {field.label}
        {field.required && <span className="ct-task-required">必填</span>}
      </label>
      {field.type === 'number' ? (
        <InputNumber
          {...common}
          min={800}
          max={12000}
          step={100}
          onChange={(next) => onChange(field.key, next)}
        />
      ) : field.multiline ? (
        <Input.TextArea
          {...common}
          autoSize={{ minRows: 3, maxRows: 6 }}
          onChange={(e) => onChange(field.key, e.target.value)}
        />
      ) : (
        <Input {...common} onChange={(e) => onChange(field.key, e.target.value)} />
      )}
    </div>
  );
}

/**
 * 本章任务书（写作台开写入口）。
 *
 * 作者不再只靠一句自由提问：这一章要发生什么、谁在场、写多少字是三项必答，
 * 其余（时间地点/必须保留/禁止/调性/参考样例）折叠在「更多要求」里。
 *
 * 表单状态由父级持有：切章、排队、重新生成都要用同一份任务书。
 */
export default function ChapterTaskSheet({
  task,
  onChange,
  onStart,
  disabled,
  sending,
  open: openProp,
  onOpenChange,
  // 放进弹层时用：不画折叠头，直接把字段摊开。
  // 右栏从此只留一个紧凑入口，不再常驻一张大表单。
  embedded = false,
}) {
  const [innerOpen, setInnerOpen] = useState(false);
  // 给 open 就受控（建章后由侧栏摊开），不给就保持原来的折叠记忆。
  const open = openProp === undefined ? innerOpen : openProp;
  const setOpen = (next) => {
    const value = typeof next === 'function' ? next(open) : next;
    onOpenChange?.(value);
    setInnerOpen(value);
  };
  const [showMore, setShowMore] = useState(false);
  const ready = isTaskReady(task);

  const setField = (key, value) => onChange?.({ ...task, [key]: value });

  const body = (
    <div className="ct-task-body">
      {TASK_FIELDS.filter((field) => CORE_KEYS.includes(field.key)).map((field) => (
        <Field
          key={field.key}
          field={field}
          value={task?.[field.key]}
          onChange={setField}
          disabled={sending}
        />
      ))}

      <button
        type="button"
        className="ct-task-more"
        onClick={() => setShowMore((v) => !v)}
      >
        {showMore ? '收起更多要求' : '更多要求（可选）'}
      </button>

      {showMore &&
        TASK_FIELDS.filter((field) => !CORE_KEYS.includes(field.key)).map((field) => (
          <Field
            key={field.key}
            field={field}
            value={task?.[field.key]}
            onChange={setField}
            disabled={sending}
          />
        ))}

      <div className="ct-task-actions">
        {!ready && <span className="ct-task-hint">填上「这一章要发生什么」才能开写</span>}
        <Button
          type="primary"
          size="small"
          icon={<Play size={13} />}
          disabled={!ready || disabled}
          onClick={() => onStart?.()}
        >
          {sending ? '生成中…' : '按任务书开写'}
        </Button>
      </div>
    </div>
  );

  if (embedded) {
    return <div className="ct-task is-open is-embedded">{body}</div>;
  }

  return (
    <div className={`ct-task${open ? ' is-open' : ''}`}>
      <button
        type="button"
        className="ct-task-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <ClipboardList size={13} />
        <span className="ct-task-title">本章任务书</span>
        <span className="ct-task-summary">{summarizeTask(task)}</span>
        {open ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
      </button>

      {open && body}
    </div>
  );
}
