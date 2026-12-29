import { GitBranch } from 'lucide-react';

/** 评审维度的中文名：气泡上只显示这几个字，不显示内部 id。 */
const DIMENSION_LABELS = {
  conflict: '冲突',
  cost: '代价',
  motivation: '动机',
  infoPacing: '信息节奏',
  hook: '章末钩子',
  premise: '主旨',
  lead: '主角意图',
  objective: '本章目标',
  escalation: '冲突升级',
  knockout: '结局分量',
};

/**
 * 关键抉择暂停面板（HP12）+ 计划评审未过提示。
 *
 * 拍表已经生成、正文还没开写：作者在这里看一眼要写什么，再决定方向。
 * 三件事必须齐全，少一件就等于把决定权又推回给模型：
 *   - 这一拍的目标（作者要知道自己选的是什么）
 *   - 每个选项的后果（不给后果就是让作者掷骰子）
 *   - 放行与放弃（看完不改也得能往下走）
 *
 * 计划评审没过时（pause.review.pass === false），同一张卡片先列阻断问题：
 * 这一版不建议直接开写，但作者仍可改事件链、补充材料，或明确「已知风险」放行。
 */
export default function PlanPauseCard({
  pause,
  chosenLabel = '',
  abandoned = false,
  disabled = false,
  onChoose,
  onAbandon,
  onEditChain,
  onBackToTask,
}) {
  if (!pause) {
    if (!chosenLabel && !abandoned) return null;
    return (
      <div className="ct-plan-pause">
        <div className="ct-plan-pause-head">
          <GitBranch size={13} />
          <span>{abandoned ? '已放弃这次规划' : `已选：${chosenLabel}`}</span>
        </div>
        <div className="ct-plan-pause-note">
          {abandoned
            ? '计划已留档但不再使用；再发一次写作指令会重新规划。'
            : '正在按这个选择继续写，不会重新规划。'}
        </div>
      </div>
    );
  }

  const options = Array.isArray(pause.options) ? pause.options : [];
  // 只展示有目标的拍，最多 8 条：作者要的是「一眼看清写什么」，不是读完整份 JSON。
  const beats = (Array.isArray(pause.beats) ? pause.beats : [])
    .filter((beat) => beat && beat.id)
    .slice(0, 8);

  const review = pause.review || null;
  const reviewFailed = Boolean(review && review.pass === false);
  const findings = Array.isArray(review && review.findings) ? review.findings : [];
  const blocking = findings.filter((finding) => finding && finding.severity === 'block');
  const warnings = findings.filter((finding) => finding && finding.severity === 'warn');
  // 没有 planId 时计划行没落库，选/放弃都无处可写，只能改事件链后重来。
  const canDecide = Boolean(pause.planId);

  return (
    <div className="ct-plan-pause">
      <div className="ct-plan-pause-head">
        <GitBranch size={13} />
        <span>{reviewFailed ? '计划评审未过，还没开写' : '开写前看一眼事件链'}</span>
        <span
          className={
            reviewFailed
              ? 'ct-plan-pause-ai-tag ct-plan-pause-ai-tag-warn'
              : 'ct-plan-pause-ai-tag'
          }
        >
          {reviewFailed ? '计划评审' : '事件链可改'}
        </span>
      </div>

      {reviewFailed && (
        <div className="ct-plan-pause-review">
          <div className="ct-plan-pause-review-head">
            {review.summary || '这一版计划没有通过评审'}
            {review.stats && review.stats.model === 'failed'
              ? '（语义评审没跑成，只做了确定性检查）'
              : ''}
          </div>
          <ul className="ct-plan-pause-review-list">
            {blocking.slice(0, 6).map((finding, index) => (
              <li key={`${finding.dimension || 'x'}-${finding.beatId || ''}-${index}`}>
                <span className="ct-plan-pause-review-where">
                  {DIMENSION_LABELS[finding.dimension] || finding.dimension}
                  {finding.beatId ? ` · ${finding.beatId}` : ''}
                </span>
                <span className="ct-plan-pause-review-detail">{finding.detail}</span>
                {finding.suggestion ? (
                  <span className="ct-plan-pause-review-fix">改法：{finding.suggestion}</span>
                ) : null}
              </li>
            ))}
          </ul>
          {warnings.length > 0 && (
            <div className="ct-plan-pause-note">
              另有 {warnings.length} 条提醒（不拦写作）。
            </div>
          )}
        </div>
      )}

      {pause.goal && <div className="ct-plan-pause-goal">本节抉择：{pause.goal}</div>}

      {beats.length > 0 && (
        <ol className="ct-plan-pause-beats">
          {beats.map((beat) => (
            <li key={beat.id} className={beat.id === pause.beatId ? 'is-pause' : ''}>
              <span className="ct-plan-pause-beat-id">{beat.id}</span>
              <span className="ct-plan-pause-beat-type">{beat.type || ''}</span>
              <span className="ct-plan-pause-beat-goal">{beat.goal || ''}</span>
            </li>
          ))}
        </ol>
      )}

      <div className="ct-plan-pause-options">
        {options.map((option) => (
          <button
            key={option.id}
            type="button"
            className="ct-plan-pause-option"
            disabled={disabled || !canDecide}
            onClick={() => onChoose?.(option.id)}
          >
            <span className="ct-plan-pause-option-label">{option.label}</span>
            <span className="ct-plan-pause-option-consequence">后果：{option.consequence}</span>
          </button>
        ))}
      </div>

      <div className="ct-plan-pause-actions">
        <button
          type="button"
          className="ct-plan-pause-edit"
          disabled={disabled}
          onClick={() => onEditChain?.(pause)}
        >
          {reviewFailed ? '改这一拍' : '改事件链'}
        </button>
        {/* 计划没过时，作者最自然的下一步是回去改要求（任务书），
            而不是被逼着去输入区找「更多要求」。只在未过时出现。 */}
        {reviewFailed && (
          <button
            type="button"
            className="ct-plan-pause-task"
            disabled={disabled}
            onClick={() => onBackToTask?.(pause)}
          >
            回任务书
          </button>
        )}
        <button
          type="button"
          className="ct-plan-pause-pass"
          disabled={disabled || !canDecide}
          onClick={() => onChoose?.('')}
        >
          {reviewFailed ? '已知风险，仍按这版写' : '按原计划写'}
        </button>
        <button
          type="button"
          className="ct-plan-pause-abandon"
          disabled={disabled || !canDecide}
          onClick={() => onAbandon?.()}
        >
          放弃这次规划
        </button>
      </div>
      {reviewFailed && (
        <div className="ct-plan-pause-note">
          改事件链或补充材料后再发一次，会按新计划重新评审。
        </div>
      )}
    </div>
  );
}
