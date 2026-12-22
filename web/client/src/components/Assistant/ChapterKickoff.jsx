import React, { useMemo, useState } from 'react';
import { Button, Input } from 'antd';
import { PenLine, MessagesSquare, Sparkles } from 'lucide-react';
import {
  buildKickoffTask,
  defaultSentence,
  kickoffCard,
  kickoffQuestions,
} from './kickoffQuestions';

/**
 * 空章第一屏：先写，还是让写手问三个问题。
 *
 * 三问一次只问一题（带 1/3 进度），每题都有默认答案，
 * 「你定/跳过」就能一路走到开工卡；开工卡再并进现有 chapterTask 开写。
 *
 * @param {Object} props
 * @param {Object} props.chapter 当前章节
 * @param {Array} [props.characters] 作品的人物卡
 * @param {Object} props.task 当前任务书（取目标字数）
 * @param {Function} props.onWriteMyself 「我先写」
 * @param {Function} props.onStart 就按这个写：接收补好的任务书
 */
export default function ChapterKickoff({
  chapter,
  characters,
  task,
  onWriteMyself,
  onStart,
}) {
  const questions = useMemo(
    () => kickoffQuestions({ characters, chapter }),
    [characters, chapter]
  );

  // intro → question（三题依次）→ card（可进入 edit 改一句）
  const [phase, setPhase] = useState('intro');
  const [index, setIndex] = useState(0);
  const [draft, setDraft] = useState('');
  const [answers, setAnswers] = useState(() => ({
    sentence: defaultSentence(chapter),
  }));
  const [sentenceDraft, setSentenceDraft] = useState('');

  const question = questions[index];
  const card = kickoffCard({ answers, chapter, task });

  /** 一题答完：存答案，进入下一题或开工卡。 */
  const next = () => {
    const value = draft !== '' ? draft : question.defaultAnswer || '';
    setAnswers((prev) => ({ ...prev, [question.key]: value }));
    setDraft('');
    if (index < questions.length - 1) {
      setIndex(index + 1);
    } else {
      setPhase('card');
    }
  };

  const start = () => {
    onStart?.(buildKickoffTask({ answers, chapter, baseTask: task }));
  };

  if (phase === 'intro') {
    return (
      <div className="ct-kickoff">
        <div className="ct-kickoff-intro">
          <span className="ct-kickoff-badge">空章</span>
          <h3 className="ct-kickoff-title">{chapter?.title || '这一章'}还没动笔</h3>
          <p className="ct-kickoff-desc">
            可以直接写，也可以先答三个问题——写手会照着你的答案起笔，不用再填一整张任务书。
          </p>
        </div>
        <div className="ct-kickoff-actions">
          <Button type="primary" icon={<PenLine size={14} />} onClick={onWriteMyself}>
            我先写
          </Button>
          <Button
            icon={<MessagesSquare size={14} />}
            onClick={() => {
              setPhase('question');
              setIndex(0);
            }}
          >
            让写手问我三个问题
          </Button>
        </div>
      </div>
    );
  }

  if (phase === 'question') {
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

        {(question.kind === 'choice' || question.kind === 'character') && (
          <div className="ct-kickoff-chips">
            {question.options.length
              ? question.options.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    className={`ct-kickoff-chip${
                      (draft || question.defaultAnswer) === option.value ? ' is-active' : ''
                    }`}
                    onClick={() => setDraft(option.value)}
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
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="也可以直接写：杨平——他想要查清父亲的旧案"
          />
        )}

        {question.kind === 'text' && (
          <>
            <div className="ct-kickoff-chips is-column">
              {question.suggestions.map((item) => (
                <button
                  key={item}
                  type="button"
                  className={`ct-kickoff-chip${draft === item ? ' is-active' : ''}`}
                  onClick={() => setDraft(item)}
                >
                  <b>{item}</b>
                </button>
              ))}
            </div>
            <Input
              className="ct-kickoff-input"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="或者自己写一句：章末要留下什么"
            />
          </>
        )}

        <div className="ct-kickoff-actions">
          <Button
            type="text"
            onClick={() => {
              setAnswers((prev) => ({
                ...prev,
                [question.key]: question.defaultAnswer || '',
              }));
              setDraft('');
              if (index < questions.length - 1) setIndex(index + 1);
              else setPhase('card');
            }}
          >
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
          value={sentenceDraft}
          onChange={(e) => setSentenceDraft(e.target.value)}
          autoSize={{ minRows: 2, maxRows: 4 }}
          placeholder="这一章一句话"
        />
        <div className="ct-kickoff-actions">
          <Button type="text" onClick={() => setPhase('card')}>
            取消
          </Button>
          <Button
            type="primary"
            onClick={() => {
              setAnswers((prev) => ({ ...prev, sentence: sentenceDraft }));
              setPhase('card');
            }}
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
      </div>
      <dl className="ct-kickoff-card">
        <div>
          <dt>本章一句话</dt>
          <dd>
            {card.sentence}
            <span className="ct-kickoff-role">（{card.role}）</span>
          </dd>
        </div>
        <div>
          <dt>在场人 / 视角</dt>
          <dd>{card.cast || '未指定'}</dd>
        </div>
        <div>
          <dt>章末记忆点</dt>
          <dd>{card.memory || '未指定'}</dd>
        </div>
        <div>
          <dt>目标字数</dt>
          <dd>{card.targetWords} 字</dd>
        </div>
      </dl>
      <div className="ct-kickoff-actions">
        <Button
          type="text"
          onClick={() => {
            setSentenceDraft(card.sentence);
            setPhase('edit');
          }}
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
