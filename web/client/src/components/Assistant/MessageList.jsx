import React, { useState } from 'react';
import { Button, Spin } from 'antd';
import { Bookmark, BookmarkCheck } from 'lucide-react';
import ActionCard from './ActionCard';
import CitationBadge from './CitationBadge';
import { draftStats } from './draftParagraphs';
import { isChapterReplyDiscarded } from './useChapterDraft';
import MemoryPanel from './MemoryPanel';
import { panelVisible, regenerateEnabled } from './memoryView';
import PlanPauseCard from './PlanPauseCard';
import ToolPanel from './ToolPanel';
import HandoffCard from './HandoffCard';
import { handoffContext, handoffFor } from './handoff';
import EmptyState from '../EmptyState';

/**
 * 这条回复是不是「一整章」级别。
 *
 * 不只看字数：整章续写（append）与不带目标的整章改写（replace）本身就是整章，
 * 哪怕模型这次只写了百来字，也不该把全文铺回右栏。
 * 行内改写（replace 带 target）仍按短回复处理，正文就在原处。
 */
function isChapterScaleReply(msg) {
  const action = (msg && msg.action) || '';
  const content = String((msg && msg.content) || '').trim();
  if (!content) return false;
  if (action === 'append') return true;
  if (action === 'replace' && !(msg && msg.target)) return true;
  return content.length >= 300;
}

/**
 * 「记入记忆」按钮。
 *
 * 手动层是作者明确划的线：这条要记住。
 * AI 自己判断的是"哪些值得记"，作者划的是"必须记"——
 * 两者不能互相替代，所以这个按钮必须显眼、必须在每条消息上都有。
 *
 * 没有服务端 id 的消息（还在流式输出、或失败的那条）不给按钮：
 * 点了也没用，不如不给。
 */
function RememberButton({ msg, onRemember }) {
  if (!onRemember || !msg.serverMessageId) return null;

  if (msg.remembered) {
    return (
      <span className="ct-msg-remember is-on">
        <BookmarkCheck size={12} />
        已记入记忆
      </span>
    );
  }

  return (
    <button
      type="button"
      className="ct-msg-remember"
      disabled={msg.remembering}
      onClick={() => onRemember(msg)}
      title="把这条记入长期记忆，之后 AI 每次都会想起它"
    >
      <Bookmark size={12} />
      {msg.remembering ? '记入中…' : '记入记忆'}
    </button>
  );
}

/**
 * 消息流。
 */
export default function MessageList({
  messages,
  streaming,
  sending,
  onApply,
  onRevert,
  // 整章待定稿：勾选、全选、写入、撤销。
  onToggleDraft,
  onSetAllDraft,
  onApplyDraft,
  onRevertDraft,
  onOpenFullDraft,
  onRewriteDraftParagraph,
  onDiscardDraft,
  onOpenTaskSheet,
  onHandoffDraftWriter,
  onExcludeMemory,
  onRegenerate,
  onRemember,
  findingsByMessage,
  chapterSeq,
  currentChapterId,
  activeFindingKey,
  adoptedFindingKeys,
  findingFilter,
  clearedFindingKeys,
  onClearFinding,
  onAdoptFindings,
  onJumpToFinding,
  onFixFinding,
  onReviewFinding,
  onDismissSystem,
  onChoosePlan,
  onAbandonPlan,
  onEditChain,
  onBackToKickoff,
  onApplyRepair,
  onKeepRepair,
  onCancelRepair,
  onHandoff,
  chapterTitle,
  workId,
}) {
  // 占位提示的文案。
  //
  // 服务端进入多步循环时会先发一条 agent_thinking，说明「正在判断要不要查资料」。
  // 这个字段必须在这里真正读出来，否则服务端那段注释承诺的反馈等于没做：
  // 作者看到的还是固定的「正在思考…」，感知不到 AI 在判断。
  const last = messages.length ? messages[messages.length - 1] : null;
  const pendingLabel =
    (last && last.role === 'assistant' && last.thinking) || '正在思考…';

  // 作者关掉的交接卡：按消息 id 记，刷新后重新出现（不落库，也不打扰历史）。
  const [closedHandoffs, setClosedHandoffs] = useState(() => new Set());

  /** 这条消息是否该给交接卡：必须是完整回复，且属于当前章。 */
  const handoffOf = (msg) => {
    if (msg.chapterId && currentChapterId && msg.chapterId !== currentChapterId) return null;
    return handoffFor(msg, { findings: findingsByMessage?.get(msg.id) || msg.findings });
  };

  if (!messages.length && !streaming) {
    return (
      // 角色标签永远有一个是选中的，旧文案「选一个角色开始对话」
      // 会让作者以为还得先点一下。这里直接告诉他下一步做什么。
      <EmptyState className="ct-empty-welcome" text="直接说需求，或点上面的建议开始。" />
    );
  }

  return (
    <div className="ct-msgs">
      {messages.map((msg) => (
        <div
          key={msg.id}
          className={`ct-msg is-${msg.role}`}
          data-msg-id={msg.id}
        >
          {msg.role === 'system' ? (
            msg.kind === 'consistency' ? (
              // 规则检查的系统提示：左栏章节行的小圆点拨开后出现在这里。
              // 明确标「系统提示」，可关闭；不进会话历史，也不占面板。
              <div className="ct-msg-system">
                <div className="ct-msg-system-head">
                  <span className="ct-msg-system-tag">系统提示</span>
                  <span className="ct-msg-system-title">{msg.content}</span>
                  <button
                    type="button"
                    className="ct-msg-system-close"
                    onClick={() => onDismissSystem?.(msg)}
                    title="关闭这条提示"
                    aria-label="关闭这条提示"
                  >
                    ×
                  </button>
                </div>
                <ul className="ct-msg-system-list">
                  {msg.issues?.map((issue) => (
                    <li key={issue.id || issue.title}>
                      <div className="ct-msg-system-issue">{issue.title}</div>
                      {issue.quote && (
                        <div className="ct-msg-system-quote">原文：{issue.quote}</div>
                      )}
                      {issue.detail && (
                        <div className="ct-msg-system-detail">{issue.detail}</div>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              // 系统记录：设定改名后「哪些章被改了几处」留在这里，
              // 不随弹窗关掉而消失，也不跟章节切换走。
              <div className="ct-msg-changelog">
                <div className="ct-msg-changelog-title">{msg.content}</div>
                {msg.items?.length > 0 && (
                  <ul className="ct-msg-changelog-list">
                    {msg.items.map((it) => (
                      <li key={it.chapterId || it.chapterTitle}>
                        <span>{it.chapterTitle || '未命名章节'}</span>
                        <em>{it.count} 处</em>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )
          ) : msg.role === 'user' ? (
            <div className="ct-msg-user">
              <div className="ct-msg-bubble is-user">{msg.content}</div>
              <RememberButton msg={msg} onRemember={onRemember} />
            </div>
          ) : (
            <div className="ct-msg-body">
              {msg.roleLabel && <div className="ct-msg-role">{msg.roleLabel}</div>}

              {/* 过程条在最上方：作者先看到"这次现查了什么"，再看答案 */}
              {msg.toolTrace?.length > 0 && <ToolPanel trace={msg.toolTrace} />}

              {/* 记忆面板在正文上方：作者先看到"AI 参考了什么"，
                  再看答案——顺序反了就成了事后补注。
                  全部剔除后面板仍然保留：要显示「已剔除 N 条」，
                  「重新生成」入口也不能跟着最后一条一起消失。 */}
              {panelVisible(msg.memoryRefs, msg.excludedRefIds) && (
                <MemoryPanel
                  refs={msg.memoryRefs}
                  excludedIds={msg.excludedRefIds}
                  onExclude={onExcludeMemory ? (ref) => onExcludeMemory(msg, ref) : null}
                  onRegenerate={
                    onRegenerate && regenerateEnabled(msg)
                      ? () => onRegenerate(msg)
                      : null
                  }
                  regenerating={!!msg.regenerating}
                />
              )}

              {/* 关键抉择暂停面板（HP12）：排在正文之前，
                  作者先定方向，再看到按这个方向写出来的稿子。 */}
              {(msg.planPause || msg.chosenLabel || msg.planAbandoned) && (
                <PlanPauseCard
                  pause={msg.planPause}
                  chosenLabel={msg.chosenLabel || ''}
                  abandoned={!!msg.planAbandoned}
                  disabled={!!sending}
                  onChoose={(optionId) => onChoosePlan?.(msg, optionId)}
                  onAbandon={() => onAbandonPlan?.(msg)}
                  onEditChain={() => onEditChain?.(msg)}
                  onBackToKickoff={() => onBackToKickoff?.()}
                />
              )}

              {/* 计划评审未过但没有暂停面板（极少见的保存失败路径）：
                  至少要把结论说清楚，不能只剩一条没有正文的空白气泡。 */}
              {msg.planReview && msg.planReview.pass === false && !msg.planPause && (
                <div className="ct-plan-review-line">
                  计划评审未过：{msg.planReview.summary || '这一版计划没有通过评审'}
                </div>
              )}

              {/* 整章草稿不再铺在右栏：它已经在中间编辑器的待定稿预览层里。
                  这里只留一条紧凑操作条——去看、全接受、放弃、写入。 */}
              {msg.staged && (() => {
                const stats = draftStats(msg.staged);
                const applied = !!msg.draftApplied;
                const disabled =
                  !!sending ||
                  (msg.chapterId && currentChapterId && msg.chapterId !== currentChapterId);
                return (
                  <div className={`ct-draft-bar${applied ? ' is-applied' : ''}`}>
                    <span className="ct-draft-bar-title">
                      {applied ? '整章已写入正文' : '整章草稿在中间编辑器'}
                    </span>
                    <span className="ct-draft-bar-meta">
                      {applied
                        ? `${stats.total} 段`
                        : `接受 ${stats.accepted}/${stats.total} 段 · 约 ${stats.chars} 字`}
                    </span>
                    <div className="ct-draft-bar-actions">
                      {applied ? (
                        <button
                          type="button"
                          className="ct-draft-bar-link"
                          disabled={disabled}
                          onClick={() => onRevertDraft?.(msg)}
                        >
                          撤销这次写入
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="ct-draft-bar-link"
                            disabled={disabled}
                            onClick={() => onSetAllDraft?.(msg, true)}
                          >
                            全接受
                          </button>
                          <button
                            type="button"
                            className="ct-draft-bar-link"
                            disabled={disabled}
                            onClick={() => onDiscardDraft?.(msg)}
                          >
                            放弃
                          </button>
                          <Button
                            size="small"
                            type="primary"
                            disabled={disabled || stats.accepted === 0}
                            onClick={() => onApplyDraft?.(msg)}
                          >
                            写入正文
                          </Button>
                        </>
                      )}
                      <button
                        type="button"
                        className="ct-draft-bar-link"
                        onClick={() => onOpenTaskSheet?.()}
                      >
                        任务书
                      </button>
                    </div>
                  </div>
                );
              })()}

              {msg.action && msg.action !== 'none' ? (
                <>
                  {/* 会话跨章保留：旧章的卡片还在，但不能落进当前章。
                      不给这句提示的话，按钮点了只会弹一句警告，作者不知道原因。 */}
                  {msg.chapterId && currentChapterId && msg.chapterId !== currentChapterId && (
                    <div className="ct-msg-cross-chapter">
                      这条回复出自另一章，切回那一章才能采纳。
                    </div>
                  )}
                  <ActionCard
                    action={msg.action}
                    content={msg.content}
                    reason={msg.reason}
                    applied={msg.applied}
                    // 已进入待定稿的回复不走 ActionCard 的直接应用：
                    // 落笔入口只有一个，避免两条路径写出两份正文。
                    // 已经写入或已放弃的整章回复也不再铺回右栏：
                    // 正文在中间，右栏只留交互。
                    staged={
                      Boolean(msg.staged) ||
                      isChapterReplyDiscarded(currentChapterId, msg) ||
                      (isChapterScaleReply(msg) && Boolean(msg.applied))
                    }
                    onApply={() => onApply?.(msg)}
                    onRevert={() => onRevert?.(msg)}
                    findings={findingsByMessage?.get(msg.id) || []}
                    qualityReview={msg.qualityReview}
                    beatCheck={msg.beatCheck}
                    planDegraded={msg.planDegraded}
                    anchorViolations={msg.anchorViolations || []}
                    chapterSeq={chapterSeq}
                    activeFindingKey={activeFindingKey}
                    adoptedFindingKeys={adoptedFindingKeys}
                    findingFilter={findingFilter}
                    clearedFindingKeys={clearedFindingKeys}
                    onClearFinding={onClearFinding}
                    onAdoptFindings={onAdoptFindings}
                    onJumpToFinding={onJumpToFinding}
                    onFixFinding={onFixFinding}
                    onReviewFinding={onReviewFinding}
                    shapeRepair={msg.shapeRepair || null}
                    shapeShortfall={msg.shapeShortfall || []}
                    onApplyRepair={() => onApplyRepair?.(msg)}
                    onKeepRepair={() => onKeepRepair?.(msg)}
                    onCancelRepair={() => onCancelRepair?.(msg)}
                    workId={workId}
                  />
                </>
              ) : (
                // 只有空白字符的回复也要当成空：空回复不画气泡，
                // 「本次没有返回内容」这类占位文案不给作者看。
                (msg.content || '').trim() ? (
                  <div className="ct-msg-bubble is-ai">
                    {(msg.content || '').trim()}
                  </div>
                ) : null
              )}
              <div className="ct-msg-foot">
                <RememberButton msg={msg} onRemember={onRemember} />
                <CitationBadge citations={msg.citations} />
              </div>

              {/* 交接卡只挂在完整回复的末尾；作者关掉后这一次会话内不再出现。 */}
              {(() => {
                const suggestion = handoffOf(msg);
                if (!suggestion || closedHandoffs.has(msg.id)) return null;
                const context = handoffContext({ chapter: { seq: chapterSeq, title: chapterTitle } });
                return (
                  <HandoffCard
                    suggestion={suggestion}
                    context={context}
                    onGo={(next) => onHandoff?.(next, msg)}
                    onDismiss={() =>
                      setClosedHandoffs((prev) => {
                        const next = new Set(prev);
                        next.add(msg.id);
                        return next;
                      })
                    }
                  />
                );
              })()}
            </div>
          )}
        </div>
      ))}

      {streaming && (
        <div className="ct-msg is-assistant">
          <div className="ct-msg-body">
            <div className="ct-msg-bubble is-ai is-streaming">
              {streaming}
              <span className="ct-caret" />
            </div>
          </div>
        </div>
      )}

      {sending && !streaming && (
        <div className="ct-msg is-assistant">
          <div className="ct-msg-body">
            <div className="ct-msg-bubble is-ai is-thinking">
              <Spin size="small" />
              <span>{pendingLabel}</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
