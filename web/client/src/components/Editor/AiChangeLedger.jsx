import { useMemo } from 'react';
import { Button, Drawer, Empty, Popconfirm, Tag, Tooltip } from 'antd';
import { CornerUpLeft, Undo2 } from 'lucide-react';
import { diffInline, renderDiff } from './inlineDiff';
import {
  formatChangeTime,
  ledgerSummary,
  sourceLabel,
  statusLabel,
} from './aiLedger';

/** 状态标签配色：有效=可还原，已还原/已覆盖=不用再管，整章退回=作废。 */
const STATUS_COLORS = {
  active: 'blue',
  restored: 'green',
  superseded: 'orange',
  rolled_back: 'default',
};

/** 一条改动的改前/改后对照。太长或改动太大时退回并排原文，不做逐字标色。 */
function ChangeDiff({ change }) {
  const diff = useMemo(
    () => diffInline(change.before || '', change.after || ''),
    [change.before, change.after]
  );

  if (!diff) {
    return (
      <div className="ct-ledger-plain">
        <div className="ct-ledger-plain-row">
          <em>改前</em>
          <span>{change.before || '（空段）'}</span>
        </div>
        <div className="ct-ledger-plain-row is-after">
          <em>改后</em>
          <span>{change.after || '（清空）'}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="ct-ledger-diff">
      <div className="ct-ledger-diff-row">
        <em>改前</em>
        <span>{renderDiff(diff.beforeSegs, 'del')}</span>
      </div>
      <div className="ct-ledger-diff-row is-after">
        <em>改后</em>
        <span>{renderDiff(diff.afterSegs, 'add')}</span>
      </div>
    </div>
  );
}

/**
 * AI 改动账本抽屉。
 *
 * 章节头点「改动 N 处」打开。每条能定位回正文、能看改前/改后与理由，
 * 能单条还原；整章退回单独放在顶部——它是这一章的最后一道保险。
 *
 * 数据由章节编辑器统一拉（章节头要显示条数），这里只负责展示与回调，
 * 免得同一份账本在两处各存一份、条数对不上。
 */
export default function AiChangeLedger({
  open,
  changes = [],
  chapterTitle = '',
  busy = false,
  onClose,
  onLocate,
  onRestore,
  onRollback,
}) {
  const summary = ledgerSummary(changes);

  return (
    <Drawer
      title={
        <span className="ct-ledger-title">
          AI 改动账本
          {chapterTitle ? <em>{chapterTitle}</em> : null}
        </span>
      }
      placement="right"
      width={560}
      open={open}
      onClose={onClose}
      className="ct-ledger-drawer"
    >
      <div className="ct-ledger-top">
        <span className="ct-ledger-count">
          共 {summary.total} 处 · 可还原 {summary.restorable}
          {summary.superseded ? ` · 已被覆盖 ${summary.superseded}` : ''}
        </span>
        <Popconfirm
          title="整章退回"
          description="把这一章退回第一次 AI 改动之前，本次所有改动记录一并作废。"
          okText="整章退回"
          cancelText="再想想"
          okButtonProps={{ danger: true }}
          disabled={!summary.total || summary.rolledBack === summary.total}
          onConfirm={() => onRollback?.()}
        >
          <Button
            size="small"
            danger
            icon={<Undo2 size={13} />}
            disabled={!summary.total || summary.rolledBack === summary.total || busy}
          >
            整章退回
          </Button>
        </Popconfirm>
      </div>

      {!changes.length ? (
        <Empty
          className="ct-ledger-empty"
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description="这一章还没有 AI 改过正文"
        />
      ) : (
        <ul className="ct-ledger-list">
          {changes.map((change) => {
            const status = change.superseded ? 'superseded' : change.status;
            return (
              <li key={change.id} className={`ct-ledger-item is-${status}`}>
                <div className="ct-ledger-head">
                  <span className="ct-ledger-source">{sourceLabel(change.source)}</span>
                  <span className="ct-ledger-time">{formatChangeTime(change.createdAt)}</span>
                  <Tag color={STATUS_COLORS[status] || 'default'} className="ct-ledger-status">
                    {statusLabel(status)}
                  </Tag>
                </div>

                <ChangeDiff change={change} />

                {change.reason ? (
                  <div className="ct-ledger-reason">理由：{change.reason}</div>
                ) : null}

                <div className="ct-ledger-foot">
                  <Button
                    size="small"
                    type="text"
                    icon={<CornerUpLeft size={13} />}
                    onClick={() => onLocate?.(change)}
                  >
                    定位
                  </Button>
                  {status === 'superseded' ? (
                    <Tooltip title="这一段之后又被改过，改后的原文已经对不上；用顶部「整章退回」回到第一次 AI 改动前">
                      <span className="ct-ledger-covered">已被后续改动覆盖</span>
                    </Tooltip>
                  ) : (
                    <Button
                      size="small"
                      type="text"
                      disabled={!change.restorable || busy}
                      onClick={() => onRestore?.(change)}
                    >
                      还原这一段
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Drawer>
  );
}
