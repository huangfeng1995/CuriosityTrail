import React, { useMemo } from 'react';
import { Button, Input } from 'antd';
import { ArrowLeft, PenLine, MessagesSquare, Sparkles } from 'lucide-react';
import {
  buildKickoffTask,
  characterFlaw,
  defaultSentence,
  kickoffCard,
  kickoffQuestions,
} from './kickoffQuestions';

/**
 * 空章第一屏：先写，还是让写手问四个问题。
 *
 * 四问一次只问一题（带 1/4 进度），每题都有具体默认答案，
 * 「你定/跳过」就能一路走到开工卡；开工卡再并进现有 chapterTask 开写。
 *
 * 状态由父级持有（state + onStateChange）：作者从后续环节
 * 「回开工卡」时答案还在，不会因为组件卸载而丢。
 *
 * @param {Object} props
 * @param {Object} props.chapter 当前章节
 * @param {Object} [props.previous] 上一章（取未解线索）
 * @param {Array} [props.characters] 作品的人物卡
 * @param {Object} props.task 当前任务书（取目标字数）
 * @param {Object} props.state { phase, index, answers, draft, sentenceDraft }
 * @param {Function} props.onStateChange
 * @param {Function} props.onWriteMyself 「我先写」
 * @param {Function} props.onStart 就按这个写：接收补好的任务书
 */
export default function ChapterKickoff({
  chapter,
  previous,
  characters,
  task,
  state,
  onStateChange,
  onWriteMyself,
  onStart,
}) {
  const questions = useMemo(
    () => kickoffQuestions({ characters, chapter, previous }),
    [characters, chapter, previous]
  );

  const phase = state?.phase || 'intro';
  const index = Math.min(Math.max(0, Number(state?.index) || 0), questions.length - 1);
  const answers = state?.answers || {};
  const draft = state?.draft || '';
  const question = questions[index];
  const card = kickoffCard({ answers, chapter, previous, characters, task });

  const patch = (next) => onStateChange?.({ ...state, ...next });

  /** 一题答完：存答案，进入下一题或开工卡。 */
  const next = () => {
    const value = String(draft || '').trim() || question.defaultAnswer || '';
    const nextAnswers = { ...answers, [question.key]: value };
    if (index < questions.length - 1) {
      patch({ phase: 'question', index: index + 1, answers: nextAnswers, draft: '' });
    } else {
      patch({ phase: 'card', index, answers: nextAnswers, draft: '' });
    }
  };

  /** 你定/跳过：采用这一题的默认答案，不要求作者打字。 */
  const skip = () => {
    const nextAnswers = { ...answers, [question.key]: question.defaultAnswer || '' };
    if (index < questions.length - 1) {
      patch({ phase: 'question', index: index + 1, answers: nextAnswers, draft: '' });
    } else {
      patch({ phase: 'card', index, answers: nextAnswers, draft: '' });
    }
  };

  /** 上一步：回到上一题并把已答内容填回输入框；第一题退回开头。 */
  const back = () => {
    if (index <= 0) {
      patch({ phase: 'intro', index: 0, draft: '' });
      return;
    }
    const prev = questions[index - 1];
    patch({
      phase: 'question',
      index: index - 1,
      draft: answers[prev.key] !== undefined ? answers[prev.key] : prev.defaultAnswer || '',
    });
  };

  /** 改答案：从开工卡直接跳回某一题，已答内容不丢。 */
  const editAnswer = (key) => {
    if (key === 'sentence') {
      patch({ phase: 'edit', sentenceDraft: card.sentence });
      return;
    }
    const at = questions.findIndex((item) => item.key === key);
    if (at < 0) return;
    const target = questions[at];
    patch({
      phase: 'question',
      index: at,
      draft: answers[key] !== undefined ? answers[key] : target.defaultAnswer || '',
    });
  };

  const start = () => {
    onStart?.(
      buildKickoffTask({
        answers,
        chapter,
        previous,
        characters,
        baseTask: task,
      })
    );
  };

  if (phase === 'intro') {
    const hasAnswers = questions.some((item) => String(answers[item.key] || '').trim());
    return (
      <div className="ct-kickoff">
        <div className="ct-kickoff-intro">
          <span className="ct-kickoff-badge">空章</span>
          <h3 className="ct-kickoff-title">{chapter?.title || '这一章'}还没动笔</h3>
          <p className="ct-kickoff-desc">
            可以直接写，也可以先答四个问题——写手会照着你的答案起笔，不用再填一整张任务书。
          </p>
        </div>
        <div className="ct-kickoff-actions">
          <Button type="primary" icon={<PenLine size={14} />} onClick={onWriteMyself}>
            我先写
          </Button>
          {hasAnswers ? (
            <Button
              onClick={() =>
                patch({ phase: 'card', index: questions.length - 1, draft: '' })
              }
            >
              回到开工卡
            </Button>
          ) : (
            <Button
              icon={<MessagesSquare size={14} />}
              onClick={() => patch({ phase: 'question', index: 0, draft: '' })}
            >
              让写手问我四个问题
            </Button>
          )}
        </div>
      </div>
    );
  }

  if (phase === 'question') {
    const current = String(draft || '');
    return (
      <div className="ct-kickoff">
        <div className="ct-kickoff-progress">
          <span className="ct-kickoff-step">
            问题 {question.step}/{question.total}
          </span>
          <span className="ct-kickoff-dots" aria-hidden="true">
            {questions.map((item) => (
              <i key={item.key} className={item.step <= question.step ? 'is-done' : ''} />
            ))}
          </span>
        </div>
        <h3 className="ct-kickoff-title">{question.title}</h3>

        {question.kind === 'character' && (
          <div className="ct-kickoff-chips">
            {question.options.length
              ? question.options.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    className={`ct-kickoff-chip${current === option.value ? ' is-active' : ''}`}
                    onClick={() => patch({ draft: option.value })}
                    title={option.hint || ''}
                  >
                    <b>{option.label}</b>
                    {option.hint ? <span>{option.hint}</span> : null}
                  </button>
                ))
              : null}
          </div>
        )}

        {question.kind === 'character' && !question.options.length && (
          <p className="ct-kickoff-hint">
            这本书还没有人物卡，直接写名字或一句描述就行。
          </p>
        )}

        {question.kind === 'character' && (
          <Input
            className="ct-kickoff-input"
            value={current}
            onChange={(e) => patch({ draft: e.target.value })}
            placeholder={question.placeholder || '也可以直接写一句'}
          />
        )}

        {question.kind === 'text' && (
          <>
            <div className="ct-kickoff-chips is-column">
              {question.suggestions.map((item) => (
                <button
                  key={item}
                  type="button"
                  className={`ct-kickoff-chip${current === item ? ' is-active' : ''}`}
                  onClick={() => patch({ draft: item })}
                >
                  <b>{item}</b>
                </button>
              ))}
            </div>
            <Input
              className="ct-kickoff-input"
              value={current}
              onChange={(e) => patch({ draft: e.target.value })}
              placeholder={question.placeholder || '也可以自己写一句'}
            />
          </>
        )}

        <p className="ct-kickoff-hint">
          默认：{question.defaultAnswer}
          {question.key === 'protagonist' && characterFlaw(characters, question.defaultAnswer)
            ? `（缺：${characterFlaw(characters, question.defaultAnswer)}）`
            : ''}
        </p>

        <div className="ct-kickoff-actions">
          <Button
            type="text"
            icon={<ArrowLeft size={13} />}
            onClick={back}
          >
            上一步
          </Button>
          <span className="ct-kickoff-spacer" />
          <Button type="text" onClick={skip}>
            你定/跳过
          </Button>
          <Button type="primary" icon={<Sparkles size={14} />} onClick={next}>
            {index < questions.length - 1 ? '下一题' : '看开工卡'}
          </Button>
        </div>
      </div>
    );
  }

  if (phase === 'edit') {
    return (
      <div className="ct-kickoff">
        <h3 className="ct-kickoff-title">改一句</h3>
        <Input.TextArea
          className="ct-kickoff-input"
          value={state?.sentenceDraft || ''}
          onChange={(e) => patch({ sentenceDraft: e.target.value })}
          autoSize={{ minRows: 2, maxRows: 4 }}
          placeholder="这一章一句话"
        />
        <div className="ct-kickoff-actions">
          <Button type="text" onClick={() => patch({ phase: 'card' })}>
            取消
          </Button>
          <Button
            type="primary"
            onClick={() =>
              patch({
                phase: 'card',
                answers: {
                  ...answers,
                  sentence:
                    String(state?.sentenceDraft || '').trim() ||
                    defaultSentence(chapter),
                },
              })
            }
          >
            好了
          </Button>
        </div>
      </div>
    );
  }

  // 开工卡
  return (
    <div className="ct-kickoff">
      <div className="ct-kickoff-progress">
        <span className="ct-kickoff-step">开工卡</span>
        <span className="ct-kickoff-hint">
          {card.stage === 'first' ? '首章：从人和他缺的东西起笔' : '这一章接着上一章往前推'}
        </span>
      </div>
      <dl className="ct-kickoff-card">
        {card.rows.map((row) => (
          <div key={row.key}>
            <dt>{row.label}</dt>
            <dd>
              {row.value}
              {row.key !== 'targetWords' && (
                <button
                  type="button"
                  className="ct-kickoff-edit"
                  onClick={() => editAnswer(row.key)}
                >
                  改
                </button>
              )}
            </dd>
          </div>
        ))}
      </dl>
      <div className="ct-kickoff-actions">
        <Button
          type="text"
          icon={<ArrowLeft size={13} />}
          onClick={() => {
            const first = questions[0];
            patch({
              phase: 'question',
              index: 0,
              draft: answers[first.key] !== undefined ? answers[first.key] : first.defaultAnswer || '',
            });
          }}
        >
          回到四问
        </Button>
        <span className="ct-kickoff-spacer" />
        <Button
          type="text"
          onClick={() => patch({ phase: 'edit', sentenceDraft: card.sentence })}
        >
          改一句
        </Button>
        <Button type="primary" icon={<Sparkles size={14} />} onClick={start}>
          就按这个写
        </Button>
      </div>
    </div>
  );
}
