import React, { useEffect, useState } from 'react';
import { Input, Spin } from 'antd';
import { X } from 'lucide-react';

/**
 * 章节头的固定动作栏。
 *
 * 以前它跟着选区浮在光标正下方，会压住下面几行正文，点一下就发 AI，容易误触。
 * 现在固定在章节头里，不参与正文排版：滚动、缩放、改选区都不会盖住正文。
 *
 * 只在选中文字后才渲染（由 ChapterEditor 决定），因此这里不再处理
 * "未选中时置灰并解释怎么用"的形态：没有内容就不占位。
 * 动作名本身就是说明（改写 / 扩写 / 缩写…），不再额外挂一遍解释文案。
 *
 * 段落类型入口不在这里：正文块自己的类型标识已经能点开切换，
 * 同一件事放两处只会让人猜哪个才作数。
 */

export const ACTIONS = [
  { key: 'rewrite', label: '改写' },
  { key: 'expand', label: '扩写' },
  { key: 'shorten', label: '缩写' },
  { key: 'tone', label: '换语气' },
  { key: 'continue', label: '续写' },
  { key: 'critique', label: '找茬' },
  { key: 'research', label: '查资料' },
  { key: 'colloquialize', label: '口语化' },
];

export default function BlockToolbar({
  selectedChars = 0,
  // 审稿意见「去改」带过来的指令：预填在输入框里，作者可改、确认后才发。
  seedInstruction = '',
  onRun,
  onClose,
}) {
  const [busy, setBusy] = useState('');
  const [toneOpen, setToneOpen] = useState(false);
  const [seed, setSeed] = useState(seedInstruction);

  // 换了一条意见（或取消了选区）就跟着换指令，不把上一条留在输入框里。
  useEffect(() => {
    setSeed(seedInstruction);
  }, [seedInstruction]);

  const disabled = !!busy;

  const run = async (action, instruction) => {
    setBusy(action);
    try {
      await onRun(action, instruction);
    } finally {
      setBusy('');
      setToneOpen(false);
    }
  };

  /* 生成中不换掉按钮内容：动作名留在原位撑住宽度，加载态叠在它上面。
     否则按钮一窄一宽，整排动作会左右跳，作者刚看清的位置就跑了。 */
  const label = (a) => (
    <React.Fragment key={a.key}>
      <button
        onClick={() => run(a.key)}
        disabled={disabled}
        className={`ct-inline-btn${busy === a.key ? ' is-busy' : ''}`}
      >
        <span className="ct-inline-label">{a.label}</span>
        {busy === a.key && (
          <span className="ct-inline-loading" aria-hidden="true">
            <Spin size="small" />
          </span>
        )}
      </button>
    </React.Fragment>
  );

  return (
    <div
      className="ct-inline-toolbar is-active"
      // 点按钮时别让 textarea 失焦：失焦会清掉选区，按钮就不知道改哪一段了。
      // 输入框例外——点进去要能打字。
      onMouseDown={(e) => {
        if (e.target.closest?.('.ct-inline-seed-input')) return;
        e.preventDefault();
      }}
    >
      <span className="ct-scope-chip">已选 {selectedChars} 字</span>

      {seedInstruction && (
        <span className="ct-inline-seed">
          <span className="ct-inline-seed-tag">按意见改</span>
          <Input
            size="small"
            value={seed}
            className="ct-inline-seed-input"
            onChange={(e) => setSeed(e.target.value)}
            onPressEnter={() => {
              const text = seed.trim();
              if (text && !disabled) run('rewrite', text);
            }}
          />
          <button
            type="button"
            className="ct-inline-btn is-primary"
            disabled={disabled || !seed.trim()}
            onClick={() => run('rewrite', seed.trim())}
          >
            <span className="ct-inline-label">改写这段</span>
          </button>
        </span>
      )}

      {ACTIONS.map((a) => {
        if (a.key === 'tone') {
          return (
            <div key={a.key} style={{ position: 'relative' }}>
              <button
                onClick={() => {
                  setToneOpen((v) => !v);
                }}
                disabled={disabled}
                className="ct-inline-btn"
              >
                <span className="ct-inline-label">{a.label}</span>
                {busy === 'tone' && (
                  <span className="ct-inline-loading" aria-hidden="true">
                    <Spin size="small" />
                  </span>
                )}
              </button>
              {toneOpen && (
                <div className="ct-tone-menu">
                  {['正式', '口语', '冷峻', '温暖', '悬疑'].map((tone) => (
                    <button
                      key={tone}
                      onClick={() => run('tone', `改成${tone}的语气`)}
                      className="ct-inline-btn"
                    >
                      {tone}
                    </button>
                  ))}
                </div>
              )}
            </div>
          );
        }

        return label(a);
      })}

      <button onClick={onClose} className="ct-inline-btn is-close" title="关闭">
        <X size={13} />
      </button>
    </div>
  );
}
