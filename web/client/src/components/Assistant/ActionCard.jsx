import React, { useEffect, useMemo, useState } from 'react';
import { Button, Popover, Dropdown } from 'antd';
import { CheckOutlined, DownOutlined, RollbackOutlined } from '@ant-design/icons';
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
  // 右栏只留一行「本轮 N 条批注在正文」+ 跳转；逐条处理在正文气泡里。
  noteSummary = null,
  onOpenNotes,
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

  // 右栏不再铺意见卡列表：批注已经写进正文，这里只留一行计数与跳转。
  const summarySource = Array.isArray(noteSummary) ? noteSummary : findings;
  const openNotes = summarySource.filter(
    (note) =>
      note &&
      !note.draftHint &&
      (note.status === 'open' ||
        note.status === 'failed' ||
        note.status === 'rewriting' ||
        (!note.status && !note.handled && note.review?.verdict !== 'ignored'))
  );
  const findingList =
    summarySource.length > 0 ? (
      <div className="ct-notes-line">
        <span className="ct-notes-line-text">
          本轮 {openNotes.length} 条批注在正文
        </span>
        {openNotes.length > 0 && (
          <button
            type="button"
            className="ct-notes-line-jump"
            onClick={() => onOpenNotes?.(openNotes[0])}
          >
            去看
          </button>
        )}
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
