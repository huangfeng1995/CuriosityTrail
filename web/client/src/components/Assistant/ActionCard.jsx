import React, { useEffect, useMemo, useState } from 'react';
import { Button, Checkbox, Popover, Dropdown } from 'antd';
import { CheckOutlined, DownOutlined, RollbackOutlined } from '@ant-design/icons';
import { REASON_LABEL } from './findings';
import {
  defaultExpanded,
  isAppealed,
  isIgnored,
  reviewOf,
  severityLabel,
  severityOf,
  validateReason,
} from './findingReview';
import { buildQualityView } from './qualityReviewView';
import { submitQualityFeedback } from './qualityFeedback';
import { diffInline, renderDiff } from '../Editor/inlineDiff';
import api from '../../api/client';

const ACTION_LABEL = {
  replace: '改写',
  append: '续写',
  insert: '插入',
  comment: '建议',
  none: '回复',
};

const PLAN_DEGRADED_LABEL = {
  invalid: '格式不合格',
  failed: '规划失败',
  timeout: '规划超时',
  error: '规划出错',
};

const ANCHOR_RULE_LABEL = {
  presence_forbidden: '人物出场禁区',
  event_forbidden: '事件禁区',
  term_forbidden: '称谓禁区',
  chronology: '时间线',
  blank_guard: '空白区护栏',
  manual_only: '需人工核对',
};

/** 形态缺口里每项对应的 before/after 字段与单位。 */
const SHAPE_METRIC = {
  short_sentence: ['shortSentenceRatio', '%'],
  dialogue_ratio: ['dialogueRatio', '%'],
  dialogue_low: ['dialogueRatio', '%'],
  quote_density: ['quotePerKilo', ' 处/千字'],
  imagery_density: ['imageryPerKilo', ' 处/千字'],
  generic_reference: ['genericPerKilo', ' 处/千字'],
};

function formatMetric(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '—';
  return String(Math.round(num * 10) / 10);
}

/**
 * 单条自审意见的反馈。
 *
 * 平时只占两个很轻的文字按钮：「有用」和「别再报」。
 * 「别再报」点开有两个范围：只这一条 / 这类都别报。
 * 反馈成功后在原地留一句状态，不弹 toast、不打断改稿。
 */
function QualityFindingFeedback({ item, runId, workId }) {
  const [state, setState] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (!workId) return null;

  const submit = async (verdict, scope) => {
    if (busy) return;
    if (verdict === 'irrelevant' && scope === 'finding' && !item.key) {
      setError('这条是旧记录，只能选择「这类都别报」');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await submitQualityFeedback(api, {
        workId,
        runId,
        ruleId: item.ruleId,
        ruleName: item.ruleName,
        findingKey: item.key,
        evidence: item.evidence,
        verdict,
        scope,
      });
      setState(
        verdict === 'useful'
          ? '已记下：这条有用'
          : scope === 'rule'
            ? '已记下：这类以后不再报，可在设置里撤回'
            : '已记下：这条不再报，可在设置里撤回'
      );
      if (!result || result.ok === false) setError('没记下来，稍后再试');
    } catch (e) {
      setError(e.response?.data?.error || '没记下来，稍后再试');
    } finally {
      setBusy(false);
    }
  };

  if (state) {
    return <div className="ct-quality-feedback is-done">{state}</div>;
  }

  return (
    <div className="ct-quality-feedback">
      <button
        type="button"
        disabled={busy}
        onClick={() => submit('useful', 'finding')}
      >
        说得对
      </button>
      <Dropdown
        trigger={['click']}
        menu={{
          items: [
            { key: 'finding', label: '别再报这一条', disabled: !item.key },
            { key: 'rule', label: `「${item.ruleName || '这类问题'}」都别再报` },
          ],
          onClick: ({ key }) => submit('irrelevant', key),
        }}
      >
        <button type="button" disabled={busy}>
          别再报 <DownOutlined style={{ fontSize: 9 }} />
        </button>
      </Dropdown>
      {error && <span className="ct-quality-feedback-error">{error}</span>}
    </div>
  );
}

/** 证据只留一眼能读完的长度；超出部分用省略号收掉。 */
function truncateEvidence(text) {
  const str = String(text || '');
  return str.length > 80 ? `${str.slice(0, 80)}…` : str;
}

/** 后台修订的状态文案：先看作者是否已处理，再看任务状态。 */
function repairStateOf(repair) {
  if (!repair) return null;
  if (repair.applied) return { key: 'applied', label: '已替换正文' };
  if (repair.dismissed) return { key: 'dismissed', label: '已保留原稿' };
  const map = {
    pending: '后台修订中…',
    running: '后台修订中…',
    done: '修订完成',
    failed: '修补未达标',
    cancelled: '已停止修补',
  };
  return { key: repair.status || '', label: map[repair.status] || repair.status || '' };
}

/**
 * 冲突徽标点开后的明细：每条都给原句与定位。
 * 定位优先用块 ID；生成稿还没落到块上时，用本章正文的字符偏移。
 */
function AnchorViolationList({ violations, chapterSeq }) {
  return (
    <div className="ct-violation-list">
      {violations.map((violation, index) => (
        <div
          className="ct-violation-item"
          key={`${violation.anchorId || 'a'}-${violation.offset}-${index}`}
        >
          <div className="ct-violation-quote">原句：{violation.quote || '（未记录原句）'}</div>
          <div className="ct-violation-loc">
            定位：{violation.blockId ? `块 ${violation.blockId}` : '本章正文'}
            {Number.isFinite(violation.offset) ? ` · 字符偏移 ${violation.offset}` : ''}
            {chapterSeq ? ` · 第 ${chapterSeq} 章` : ''}
          </div>
          <div className="ct-violation-rule">
            {ANCHOR_RULE_LABEL[violation.ruleType] || violation.ruleType || '规则冲突'}
            {violation.severity === 'block' ? ' · 必须处理' : ' · 可标记有意改写'}
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * 结构化输出卡片。
 *
 * AI 的输出分两种：
 * - comment/none：只是讨论，展开看内容，不动稿
 * - replace/append/insert：确实是正文，需要用户确认后写回
 *
 * 审稿人的 comment 若带 findings，就在正文下面列出每条意见：
 * 每条都可以勾选（未定位的全章建议同样可以），底部一次交给写手改，
 * 不用一条一条点、让写手来回改几轮。
 */
export default function ActionCard({
  action,
  content,
  reason,
  applied,
  onApply,
  onRevert,
  // 已进入「整章待定稿」的回复：落笔入口交给 DraftReviewCard，
  // 这里不再提供「应用到正文」，避免同一份正文被写两次。
  staged = false,
  findings = [],
  qualityReview = null,
  beatCheck = null,
  planDegraded = '',
  anchorViolations = [],
  chapterSeq,
  activeFindingKey = '',
  adoptedFindingKeys,
  // 筛选与清除由面板层统一持有：卡片不再自带一排筛选，
  // 条数与面板固定栏共用同一份数据。
  findingFilter = 'open',
  clearedFindingKeys,
  onClearFinding,
  onAdoptFindings,
  onJumpToFinding,
  // 单条意见的处理入口：去改（打开行内改写并预填指令）、忽略、申诉。
  onFixFinding,
  onReviewFinding,
  shapeRepair = null,
  shapeShortfall = [],
  onApplyRepair,
  onKeepRepair,
  onCancelRepair,
  workId = '',
}) {
  const isTextAction = ['replace', 'append', 'insert'].includes(action);
  // 空正文不渲染占位文案：卡片的 reason / findings 已经说明了情况，
  // 「（本次没有返回内容）」对作者没有信息量。
  const body = (content || '').trim();

  const repair = shapeRepair && shapeRepair.id ? shapeRepair : null;
  const shortfalls =
    Array.isArray(shapeShortfall) && shapeShortfall.length
      ? shapeShortfall
      : (repair && Array.isArray(repair.shortfall) ? repair.shortfall : []);
  const repairState = repairStateOf(repair);
  const repairBusy = repair && ['pending', 'running'].includes(repair.status);
  const repairDone =
    repair &&
    repair.status === 'done' &&
    !repair.applied &&
    !repair.dismissed &&
    Boolean(repair.revisedContent);
  const [repairOpen, setRepairOpen] = useState(false);
  const repairDiff = useMemo(() => {
    if (!repair || repair.status !== 'done' || !repair.revisedContent) return null;
    return diffInline(content || '', repair.revisedContent);
  }, [repair, content]);

  // 同一类指标只显示一次：短句/对白/引号/比喻/泛称各自一行。
  const repairMetrics = useMemo(() => {
    const seen = new Set();
    const rows = [];
    for (const item of shortfalls) {
      const metric = SHAPE_METRIC[item.kind];
      if (!metric || seen.has(item.kind)) continue;
      seen.add(item.kind);
      const [field, unit] = metric;
      const before = repair && repair.before ? repair.before[field] : undefined;
      const after = repair && repair.after ? repair.after[field] : undefined;
      rows.push({
        kind: item.kind,
        label: item.label || item.kind,
        before: formatMetric(before),
        after: formatMetric(after),
        unit,
      });
    }
    return rows;
  }, [shortfalls, repair]);

  // 节拍与章末检查的结构化结果。徽标只占卡片内的一行元信息，
  // 不进入正文、不参与正文 34px 格线，也不改变正文列宽。
  const missingBeats = Array.isArray(beatCheck?.missing) ? beatCheck.missing : [];
  const coveredBeats = Array.isArray(beatCheck?.covered) ? beatCheck.covered.length : 0;
  const totalBeats = coveredBeats + missingBeats.length;
  const hasMeta = Boolean(planDegraded) || totalBeats > 0 || anchorViolations.length > 0;

  // 质量自检：默认只露一行结论，展开才看逐条证据与改法。
  // 折叠状态只活在这个组件里，刷新/切章不持久化。
  const qualityView = useMemo(() => buildQualityView(qualityReview), [qualityReview]);
  const [qualityOpen, setQualityOpen] = useState(false);

  // 勾选顺序就是发给写手的顺序：用数组保存，Set 会丢掉顺序。
  const [selectedKeys, setSelectedKeys] = useState([]);
  const [adopting, setAdopting] = useState(false);

  const cleared = useMemo(() => {
    if (clearedFindingKeys instanceof Set) return clearedFindingKeys;
    return new Set(Array.isArray(clearedFindingKeys) ? clearedFindingKeys : []);
  }, [clearedFindingKeys]);

  const clearFinding = (key) => {
    onClearFinding?.(key);
    setSelectedKeys((prev) => prev.filter((k) => k !== key));
  };

  const adopted = useMemo(() => {
    if (adoptedFindingKeys instanceof Set) return adoptedFindingKeys;
    return new Set(Array.isArray(adoptedFindingKeys) ? adoptedFindingKeys : []);
  }, [adoptedFindingKeys]);

  // 已清除的不再参与对账、勾选与采纳。
  // 已处理（handled）的同样退出列表：采纳成功、写手改完正文后，
  // 这些意见的原文多半已对不上，继续按「失效」挂着会让作者以为还没处理。
  const visibleFindings = findings.filter(
    (finding) => !cleared.has(finding.key) && !finding.handled
  );
  const handledCount = findings.filter((finding) => finding.handled).length;

  const scopedFindings = visibleFindings.filter((finding) => {
    if (findingFilter === 'open') {
      // 忽略过的不再回到待办：作者已经明确不要这一条了。
      return finding.status !== 'stale' && !adopted.has(finding.key) && !isIgnored(finding);
    }
    if (findingFilter === 'adopted') return adopted.has(finding.key);
    if (findingFilter === 'stale') return finding.status === 'stale';
    if (findingFilter === 'ignored') return isIgnored(finding);
    return true;
  });
  const locatedFindings = scopedFindings.filter((finding) => finding.status === 'located');
  const otherFindings = scopedFindings.filter((finding) => finding.status !== 'located');

  const toggle = (key) => {
    setSelectedKeys((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
    );
  };

  // 正文改动会把已勾选的意见变成失效（引文找不到了）。
  // 失效条目不能再被采纳，所以状态一变就把它们从勾选里剔除——
  // 否则行上已经没有勾选框，底部还显示「采纳选中（1）」，一点就把
  // 一条不存在的原文发给写手。
  const staleSignature = findings
    .filter((finding) => finding.status === 'stale')
    .map((finding) => finding.key)
    .join('|');

  useEffect(() => {
    if (!staleSignature) return;
    const staleKeys = new Set(staleSignature.split('|'));
    setSelectedKeys((prev) => {
      const next = prev.filter((key) => !staleKeys.has(key));
      return next.length === prev.length ? prev : next;
    });
  }, [staleSignature]);

  // 采纳只算仍然可定位、且未被采纳的条目。
  const selected = visibleFindings.filter(
    (f) =>
      f.status !== 'stale' && selectedKeys.includes(f.key) && !adopted.has(f.key)
  );

  const adoptSelected = async () => {
    if (!selected.length || adopting) return;
    setAdopting(true);
    const result = await onAdoptFindings?.(selected);
    setAdopting(false);
    // 只有整批成功才清空选择；失败时保留勾选，作者可以直接重试。
    if (result?.ok) setSelectedKeys([]);
  };

  // 一键回写手：不等作者逐条勾选，把所有还能改的意见一次交过去。
  const allAdoptable = visibleFindings.filter(
    (finding) =>
      finding.status !== 'stale' && !adopted.has(finding.key) && !isIgnored(finding)
  );

  const adoptAll = async () => {
    if (!allAdoptable.length || adopting) return;
    setAdopting(true);
    const result = await onAdoptFindings?.(allAdoptable);
    setAdopting(false);
    if (result?.ok) setSelectedKeys([]);
  };

  // 展开状态：默认硬伤展开、建议折叠；作者手动点过之后以手动为准。
  // 只活在这个卡片里，刷新/切章不持久化——展开与否不是数据。
  const [expandedKeys, setExpandedKeys] = useState({});
  // 忽略/申诉的理由表单：同一时间只开一条。
  const [reviewForm, setReviewForm] = useState({ key: '', verdict: '', reason: '', error: '' });
  const [reviewBusy, setReviewBusy] = useState(false);

  const expandedOf = (finding) =>
    Object.prototype.hasOwnProperty.call(expandedKeys, finding.key)
      ? expandedKeys[finding.key]
      : defaultExpanded(finding);

  const toggleExpanded = (finding) => {
    const next = !expandedOf(finding);
    setExpandedKeys((prev) => ({ ...prev, [finding.key]: next }));
  };

  const openReviewForm = (finding, verdict) => {
    setReviewForm({ key: finding.key, verdict, reason: '', error: '' });
  };

  const submitReview = async (finding, verdict) => {
    if (reviewBusy) return;
    const error = validateReason(reviewForm.reason, verdict);
    if (error) {
      setReviewForm((prev) => ({ ...prev, error }));
      return;
    }
    setReviewBusy(true);
    const result = await onReviewFinding?.(finding, verdict, reviewForm.reason.trim());
    setReviewBusy(false);
    if (result?.ok) {
      setReviewForm({ key: '', verdict: '', reason: '', error: '' });
      // 申诉的回应就在正文下面，处理完直接摊开给作者看。
      if (verdict === 'appealed') {
        setExpandedKeys((prev) => ({ ...prev, [finding.key]: true }));
      }
    } else {
      setReviewForm((prev) => ({ ...prev, error: result?.error || '没记下来，稍后再试' }));
    }
  };

  const renderFinding = (finding) => {
    const located = finding.status === 'located';
    const stale = finding.status === 'stale';
    const isAdopted = adopted.has(finding.key);
    const isSelected = selectedKeys.includes(finding.key);
    const isBlockLevel = located && finding.precision === 'block';
    const hard = severityOf(finding) === 'hard';
    const ignored = isIgnored(finding);
    const appealed = isAppealed(finding);
    const review = reviewOf(finding);
    const expanded = expandedOf(finding);
    const formOpen = reviewForm.key === finding.key;

    return (
      <div
        key={finding.key}
        data-finding-key={finding.key}
        className={`ct-finding is-${hard ? 'hard' : 'advice'}${located ? '' : ' is-unlocated'}${
          stale ? ' is-stale' : ''
        }${isBlockLevel ? ' is-block-level' : ''}${
          finding.key === activeFindingKey ? ' is-active' : ''
        }${isAdopted ? ' is-adopted' : ''}${isSelected ? ' is-selected' : ''}${
          ignored ? ' is-ignored' : ''
        }${appealed ? ' is-appealed' : ''}`}
        onClick={located ? () => onJumpToFinding?.(finding) : undefined}
        onMouseEnter={
          located
            ? () =>
                window.dispatchEvent(
                  new CustomEvent('ct:highlight-finding', {
                    detail: { findingKey: finding.key },
                  })
                )
            : undefined
        }
        onMouseLeave={
          located
            ? () =>
                window.dispatchEvent(
                  new CustomEvent('ct:highlight-finding', {
                    detail: { findingKey: '' },
                  })
                )
            : undefined
        }
        title={
          located
            ? isBlockLevel
              ? '跳到正文对应段落'
              : '跳到正文对应原句'
            : undefined
        }
      >
        <span
          className={`ct-finding-dot${stale ? ' is-stale' : ''}`}
          aria-hidden="true"
        />
        <div className="ct-finding-main">
          <div className="ct-finding-line">
            <span className={`ct-finding-sev is-${hard ? 'hard' : 'advice'}`}>
              {severityLabel(finding)}
            </span>
            <span className={`ct-finding-text${expanded ? '' : ' is-clip'}`}>{finding.text}</span>
            <button
              type="button"
              className="ct-finding-more"
              onClick={(e) => {
                e.stopPropagation();
                toggleExpanded(finding);
              }}
              aria-expanded={expanded}
            >
              {expanded ? '收起' : '展开'}
            </button>
          </div>
          {expanded && finding.quote && (
            <div className="ct-finding-quote" title={finding.quote}>
              原文：{finding.quote}
            </div>
          )}
          {expanded && located && (
            <span className="ct-finding-tag is-located">
              {isBlockLevel
                ? '针对整段'
                : finding.paragraphLabel
                  ? `第 ${finding.paragraphLabel} 段`
                  : '正文'}
            </span>
          )}
          {stale && (
            <span className="ct-finding-tag is-stale">
              这条对不上：{REASON_LABEL[finding.reason] || '正文已经改过'}
            </span>
          )}
          {!located && !stale && expanded && (
            <span className="ct-finding-tag">
              不属于某一段：{REASON_LABEL[finding.reason] || '只能按整章参考'}
            </span>
          )}

          {ignored && (
            <div className="ct-finding-review is-ignored">
              已忽略：{review?.reason || '（没有填写理由）'}
            </div>
          )}
          {appealed && (
            <div className="ct-finding-review is-appealed">
              <div>申诉：{review?.reason || ''}</div>
              {review?.reply ? (
                <div className="ct-finding-reply">AI 回应：{review.reply}</div>
              ) : (
                <div className="ct-finding-reply is-empty">AI 这次没有回应</div>
              )}
            </div>
          )}

          {!ignored && (
            <div className="ct-finding-acts" onClick={(e) => e.stopPropagation()}>
              {located && (
                <button
                  type="button"
                  className="ct-finding-act"
                  onClick={() => onJumpToFinding?.(finding)}
                >
                  定位
                </button>
              )}
              {located && (
                <button
                  type="button"
                  className="ct-finding-act is-primary"
                  onClick={() => onFixFinding?.(finding)}
                >
                  去改
                </button>
              )}
              <button
                type="button"
                className="ct-finding-act"
                onClick={() => openReviewForm(finding, 'ignored')}
              >
                忽略
              </button>
              <button
                type="button"
                className="ct-finding-act"
                onClick={() => openReviewForm(finding, 'appealed')}
              >
                申诉
              </button>
            </div>
          )}

          {formOpen && (
            <div className="ct-finding-form" onClick={(e) => e.stopPropagation()}>
              <textarea
                value={reviewForm.reason}
                rows={2}
                placeholder={
                  reviewForm.verdict === 'appealed'
                    ? '写下你的申诉理由，审稿人会回应'
                    : '写一句为什么忽略这一条（必填）'
                }
                onChange={(e) =>
                  setReviewForm((prev) => ({ ...prev, reason: e.target.value, error: '' }))
                }
              />
              {reviewForm.error && (
                <div className="ct-finding-form-error">{reviewForm.error}</div>
              )}
              <div className="ct-finding-form-acts">
                <button
                  type="button"
                  className="ct-finding-act is-primary"
                  disabled={reviewBusy}
                  onClick={() => submitReview(finding, reviewForm.verdict)}
                >
                  {reviewBusy
                    ? '提交中…'
                    : reviewForm.verdict === 'appealed'
                      ? '提交申诉'
                      : '确认忽略'}
                </button>
                <button
                  type="button"
                  className="ct-finding-act"
                  disabled={reviewBusy}
                  onClick={() => setReviewForm({ key: '', verdict: '', reason: '', error: '' })}
                >
                  取消
                </button>
              </div>
            </div>
          )}
        </div>
        <span className="ct-finding-check" onClick={(e) => e.stopPropagation()}>
          {ignored ? (
            <span className="ct-finding-tag">已忽略</span>
          ) : stale ? (
            <button
              type="button"
              className="ct-finding-clear"
              onClick={() => clearFinding(finding.key)}
              title="从面板移除这条对不上的意见，正文不受影响"
            >
              清除
            </button>
          ) : isAdopted ? (
            <span className="ct-finding-tag">已采纳</span>
          ) : (
            <Checkbox
              checked={isSelected}
              onChange={() => toggle(finding.key)}
              aria-label={`选择这条意见：${finding.text.slice(0, 12)}`}
            />
          )}
        </span>
      </div>
    );
  };

  const findingList =
    visibleFindings.length > 0 ? (
      <div className="ct-finding-list">
        <div className="ct-finding-head">
          <span className="ct-finding-head-title">审稿意见</span>
          <span className="ct-finding-head-count">{visibleFindings.length} 条</span>
          {visibleFindings.some((finding) => !isIgnored(finding)) && (
            <span className="ct-finding-head-mix">
              硬伤 {visibleFindings.filter((f) => !isIgnored(f) && severityOf(f) === 'hard').length}
              {' · '}
              建议 {visibleFindings.filter((f) => !isIgnored(f) && severityOf(f) === 'advice').length}
            </span>
          )}
          <span style={{ flex: 1 }} />
          <span className="ct-finding-head-hint">点一条，跳到正文</span>
        </div>
        <div className="ct-finding-scroll">
          {locatedFindings.map((finding) => renderFinding(finding))}
          {otherFindings.length > 0 && (
            <div className="ct-finding-group">
              <span className="ct-finding-group-title">其他建议</span>
              <span className="ct-finding-group-count">{otherFindings.length} 条</span>
            </div>
          )}
          {otherFindings.map((finding) => renderFinding(finding))}
          {scopedFindings.length === 0 && (
            <p className="ct-finding-empty">没有符合条件的意见。</p>
          )}
        </div>
        <div className="ct-finding-batch">
          {/* 一键回写手：全部意见一起交过去，不用先逐条勾选。 */}
          <Button
            size="small"
            disabled={!allAdoptable.length || adopting}
            onClick={adoptAll}
            title="把所有还能改的意见一次交给写手"
          >
            全部交写手（{allAdoptable.length}）
          </Button>
          <Button
            size="small"
            type="primary"
            disabled={!selected.length}
            loading={adopting}
            onClick={adoptSelected}
          >
            采纳选中（{selected.length}）
          </Button>
        </div>
      </div>
    ) : handledCount > 0 ? (
      <div className="ct-finding-done" role="status">
        本轮审稿意见已处理 {handledCount} 条
      </div>
    ) : null;

  return (
    <div className={`ct-action-card${applied ? ' is-applied' : ''}`}>
      <div className="ct-action-head">
        <span className="ct-action-label">{ACTION_LABEL[action] || '回复'}</span>
        {reason && <span className="ct-action-reason">{reason}</span>}
        <span style={{ flex: 1 }} />
        {isTextAction && !applied && !staged && (
          <Button size="small" type="primary" icon={<CheckOutlined />} onClick={onApply}>
            应用到正文
          </Button>
        )}
        {isTextAction && applied && (
          <>
            <span className="ct-action-applied">已写入</span>
            <Button size="small" icon={<RollbackOutlined />} onClick={onRevert}>
              撤销
            </Button>
          </>
        )}
      </div>

      {hasMeta && (
        <div className="ct-action-meta">
          {/* 规划降级 / 节拍覆盖 / 史实冲突都是核对用的元信息，
              平时不该占卡片一行；收进「详情」，颜色保留原来的警示级别。 */}
          <Popover
            trigger="click"
            placement="topRight"
            title="生成详情"
            content={
              <div className="ct-action-detail">
                {planDegraded && (
                  <div>
                    规划降级：{PLAN_DEGRADED_LABEL[planDegraded] || planDegraded}
                  </div>
                )}
                {totalBeats > 0 && (
                  <div>
                    节拍覆盖：{coveredBeats}/{totalBeats}
                    {missingBeats.length > 0 && `（缺拍 ${missingBeats.join('、')}）`}
                  </div>
                )}
                {anchorViolations.length > 0 && (
                  <div>
                    <div>史实冲突 {anchorViolations.length} 条</div>
                    <AnchorViolationList
                      violations={anchorViolations}
                      chapterSeq={chapterSeq}
                    />
                  </div>
                )}
              </div>
            }
          >
            <button
              type="button"
              className={`ct-badge${
                anchorViolations.length
                  ? ' is-bad'
                  : missingBeats.length || planDegraded
                    ? ' is-warn'
                    : ' is-ok'
              }`}
            >
              详情
            </button>
          </Popover>
        </div>
      )}

      {qualityView.visible && (
        <div className={`ct-quality is-${qualityView.tone}`}>
          <button
            type="button"
            className="ct-quality-head"
            onClick={() => setQualityOpen((open) => !open)}
            aria-expanded={qualityOpen}
          >
            <span className="ct-quality-dot" aria-hidden="true" />
            <span className="ct-quality-headline">{qualityView.headline}</span>
            <span style={{ flex: 1 }} />
            <DownOutlined
              className={`ct-quality-arrow${qualityOpen ? ' is-open' : ''}`}
            />
          </button>
          {qualityView.note && (
            <div className="ct-quality-decision">{qualityView.note}</div>
          )}
          {qualityOpen && (
            <div className="ct-quality-body">
              {qualityView.appliedLabel && (
                <div className="ct-quality-applied">{qualityView.appliedLabel}</div>
              )}
              {qualityView.detail && (
                <div className="ct-quality-detail">{qualityView.detail}</div>
              )}
              {qualityView.items.length > 0 && (
                <ul className="ct-quality-items">
                  {qualityView.items.map((item, index) => (
                    <li
                      className={`ct-quality-item is-${item.severity}`}
                      key={`${item.ruleName || 'rule'}-${item.paragraphLabel || ''}-${index}`}
                    >
                      <div className="ct-quality-item-head">
                        <span className="ct-quality-rule">{item.ruleName}</span>
                        {item.paragraphLabel && (
                          <span className="ct-quality-para">· {item.paragraphLabel}</span>
                        )}
                      </div>
                      {item.evidence && (
                        <div className="ct-quality-evidence">
                          “{truncateEvidence(item.evidence)}”
                        </div>
                      )}
                      {item.suggestion && (
                        <div className="ct-quality-suggestion">{item.suggestion}</div>
                      )}
                      <QualityFindingFeedback
                        item={item}
                        runId={qualityReview?.runId || ''}
                        workId={workId}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}

      {findingList}

      {/* 整章草稿已经在中间编辑器的待定稿预览层：右栏不再重复整章正文，
          否则同一段文字在右栏被挤成一条窄列，作者还得来回比对。 */}
      {body && !staged && <div className="ct-action-body">{body}</div>}

      {/* 形态自检 / 后台修订：正文已经交付，这里只给缺口与可选修订版。
          修订版不自动替换，作者点「用修订版」才写回正文。 */}
      {(shortfalls.length > 0 || repair) && (
        <div className="ct-shape-repair">
          <div className="ct-shape-repair-head">
            <span className="ct-shape-repair-title">形态自检</span>
            {repairState && (
              <span className={`ct-shape-repair-state is-${repairState.key}`}>
                {repairState.label}
              </span>
            )}
            <span style={{ flex: 1 }} />
            {repairBusy && (
              <Button size="small" onClick={onCancelRepair}>
                停止修补
              </Button>
            )}
          </div>

          {shortfalls.length > 0 && (
            <ul className="ct-shape-repair-list">
              {shortfalls.map((item) => (
                <li key={`${item.kind}-${item.text || item.label}`}>
                  {item.text || item.label || item.kind}
                </li>
              ))}
            </ul>
          )}

          {repairDone && repairMetrics.length > 0 && (
            <div className="ct-shape-repair-metrics">
              {repairMetrics.map((row) => (
                <span key={row.kind} className="ct-shape-repair-metric">
                  <span className="ct-shape-repair-metric-name">{row.label}</span>
                  {row.before}
                  {row.unit} → {row.after}
                  {row.unit}
                </span>
              ))}
            </div>
          )}

          {repair && repair.note && (
            <div className="ct-shape-repair-note">{repair.note}</div>
          )}

          {repairDone && (
            <div className="ct-compare ct-shape-repair-compare">
              <div className="ct-compare-body">
                <div className="ct-compare-row">
                  <span className="ct-compare-tag">原文</span>
                  <span className={`ct-compare-text${repairOpen ? ' is-open' : ''}`}>
                    {repairDiff ? renderDiff(repairDiff.beforeSegs, 'del') : content}
                  </span>
                </div>
                <div className="ct-compare-row">
                  <span className="ct-compare-tag is-new">修订版</span>
                  <span className={`ct-compare-text${repairOpen ? ' is-open' : ''}`}>
                    {repairDiff
                      ? renderDiff(repairDiff.afterSegs, 'add')
                      : repair.revisedContent}
                  </span>
                </div>
              </div>
              <div className="ct-compare-acts">
                <button
                  type="button"
                  className="ct-inline-btn is-quiet"
                  onClick={() => setRepairOpen((v) => !v)}
                >
                  {repairOpen ? '收起' : '展开对照'}
                </button>
                <button type="button" className="ct-inline-btn" onClick={onApplyRepair}>
                  用修订版
                </button>
                <button
                  type="button"
                  className="ct-inline-btn is-quiet"
                  onClick={onKeepRepair}
                >
                  保持原样
                </button>
              </div>
              <div className="ct-shape-repair-cost">
                修补 {repair.rounds || 0} 轮 · 调用 {repair.calls || 0} 次 · 耗时{' '}
                {((repair.durationMs || 0) / 1000).toFixed(1)}s
              </div>
            </div>
          )}

          {repair && repair.applied && (
            <div className="ct-shape-repair-done">
              已用修订版替换正文；原稿已存入历史版本，可随时回滚。
            </div>
          )}
          {repair && repair.dismissed && (
            <div className="ct-shape-repair-done">已保留原稿，修订版已丢弃。</div>
          )}
        </div>
      )}

    </div>
  );
}
