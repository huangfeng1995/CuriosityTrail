import { useEffect, useState } from 'react';
import { Button } from 'antd';
import { AlertTriangle, ChevronDown, ChevronUp, Play, Trash2 } from 'lucide-react';
import api from '../../api/client';

/**
 * 上次整章生成中断（或多轮生成进行中）的提示。
 *
 * 只在库里有一行「写到一半」的进度时出现：显示写到第几拍、第几组、
 * 已生成多少字，并摊开已经写出来的段落——作者要能看见「现在这一版是什么样」，
 * 再决定继续生成（只补未完成的拍）还是丢弃。
 *
 * 进度由服务端落库，刷新页面、换标签页都能看到；
 * 交付成功或点丢弃后服务端会清行，这里随之消失。
 */
export default function GenerationResumeCard({ chapterId, onResume, onDiscard, sending, refreshKey }) {
  const [progress, setProgress] = useState(null);
  const [loading, setLoading] = useState(false);
  // 已写段落默认收起：中断提示条只占一行，作者想看再展开。
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    if (!chapterId) {
      setProgress(null);
      return () => {
        alive = false;
      };
    }
    setLoading(true);
    api
      .get(`/chapters/${chapterId}/generation`, { validateStatus: (s) => s === 200 || s === 204 })
      .then((res) => {
        if (!alive) return;
        setProgress(res.status === 204 ? null : res.data);
      })
      .catch(() => {
        if (alive) setProgress(null);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [chapterId, refreshKey]);

  if (!chapterId || loading || !progress) return null;

  const done = progress.completedBeats?.length || 0;
  const total = progress.totalBeats || 0;
  const percent = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
  const paragraphs = Array.isArray(progress.paragraphs) ? progress.paragraphs : [];
  const paragraphTotal = Number(progress.paragraphTotal) || paragraphs.length;
  const running = progress.status === 'running';

  return (
    <div className="ct-gen-resume" role="status">
      <div className="ct-gen-resume-head">
        <AlertTriangle size={13} />
        <span className="ct-gen-resume-title">
          {running ? '这一章正在分段生成' : '上次生成中断'}
        </span>
        <span className="ct-gen-resume-meta">
          当前版本：第 {Math.max(1, Number(progress.groupsDone) || 1)}/
          {Number(progress.groupsTotal) || 1} 组 · 已写 {paragraphTotal} 段 · 约{' '}
          {progress.chars || 0} 字
        </span>
      </div>
      <div className="ct-gen-resume-bar" aria-hidden="true">
        <span style={{ width: `${percent}%` }} />
      </div>

      {paragraphs.length > 0 && (
        <div className="ct-gen-resume-paras">
          <button
            type="button"
            className="ct-gen-resume-toggle"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            {open ? '收起已写段落' : `看已写段落（${paragraphTotal} 段）`}
          </button>
          {open && (
            <ol className="ct-gen-resume-list">
              {paragraphs.map((text, index) => (
                <li key={`p-${index}`}>{text}</li>
              ))}
              {progress.truncated && (
                <li className="ct-gen-resume-more">（还有更多段落，继续生成后一并交付）</li>
              )}
            </ol>
          )}
        </div>
      )}

      <div className="ct-gen-resume-foot">
        <span className="ct-gen-resume-hint">
          继续只补没写完的部分，不会从头重写。
        </span>
        <Button
          size="small"
          icon={<Trash2 size={12} />}
          disabled={sending}
          onClick={() => {
            setProgress(null);
            onDiscard?.();
          }}
        >
          丢弃
        </Button>
        <Button
          type="primary"
          size="small"
          icon={<Play size={12} />}
          disabled={sending}
          onClick={() => onResume?.()}
        >
          继续生成
        </Button>
      </div>
    </div>
  );
}
