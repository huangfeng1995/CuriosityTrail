import React, { useEffect, useRef, useCallback, useState } from 'react';
import { Upload, Button, Dropdown, Modal, Popover, message } from 'antd';
import {
  DeleteOutlined,
  ArrowUpOutlined,
  ArrowDownOutlined,
  PictureOutlined,
  SwapOutlined,
} from '@ant-design/icons';
import { BLOCK_TYPES, BLOCK_TYPE_MAP } from './blocks';
import { useIsMobile } from '../../hooks/useMediaQuery';

/**
 * 单个块。
 *
 * 编辑用 textarea 而非 contentEditable：选区位置（selectionStart/selectionEnd）
 * 拿得到，行内 AI 工具条才好定位；contentEditable 拿不到稳定的字符偏移。
 */

/**
 * textarea 随内容自动增高。
 *
 * 缩小高度必须先把高度归零再量 scrollHeight：高度留在原处时，
 * scrollHeight 至少等于当前高度，量不出"变小"的那部分。
 *
 * 但**光标在框里时绝不能归零**。元素瞬间变成 0 高，光标被裁掉，
 * 浏览器为了让光标可见会把可滚动祖先滚到底部——用户看到的就是
 * 「一打字就跳到最下面一行」。所以聚焦时只增不减：用 scrollHeight
 * 判断内容有没有超出当前高度，超出就长；收缩留到失焦后再做。
 *
 * 另外，换行数会随宽度和字体变化（拉分隔条、字体晚到），
 * 只在 value 变化时量一次的话，框会一直停留在旧高度。
 * 所以宽度一变也重量一次。
 */
function useAutoHeight(value) {
  const ref = useRef(null);

  const resize = useCallback(() => {
    const el = ref.current;
    if (!el) return;

    if (el === document.activeElement) {
      // 只增不减：不归零，就不会惊动浏览器的"滚动到光标"。
      const needed = el.scrollHeight;
      if (needed > el.clientHeight) el.style.height = `${needed}px`;
      return;
    }

    el.style.height = '0px';
    el.style.height = `${el.scrollHeight}px`;
  }, []);

  useEffect(() => {
    resize();
  }, [value, resize]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    let lastWidth = el.clientWidth;
    const onWidthChange = () => {
      if (el.clientWidth === lastWidth) return;
      lastWidth = el.clientWidth;
      resize();
    };

    // 观察自身宽度：分栏拖动、窗口缩放都会走到这里。
    // 高度变化不算——那是我们自己设的，不算"内容变了"。
    const ro = new ResizeObserver(onWidthChange);
    ro.observe(el);
    window.addEventListener('resize', onWidthChange);

    // 失焦时做一次完整测量，把聚焦期间"只增不减"留下的多余高度收掉。
    el.addEventListener('blur', resize);

    // 字体加载完成后换行数会变，重算一次
    document.fonts?.ready?.then(resize).catch(() => {});

    return () => {
      ro.disconnect();
      window.removeEventListener('resize', onWidthChange);
      el.removeEventListener('blur', resize);
    };
  }, [resize]);

  return ref;
}

/**
 * 带句级高亮的文本域。
 *
 * textarea 本身没法只给一段字符上色，所以在它下面垫一层完全同版式的
 * 镜像文本：镜像里的文字透明，只有命中的那一句有底色。镜像绝对定位，
 * 不占文档流，块高、34px 格线与 rows={1} 都不受影响。
 */
function HighlightTextarea({ textRef, className, value, highlightRange, ...props }) {
  const start = highlightRange?.start;
  const end = highlightRange?.end;
  const hasRange =
    Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start;

  return (
    <div className="ct-block-text-wrap">
      {hasRange && (
        <div className={`ct-block-highlight ${className}`} aria-hidden="true">
          {value.slice(0, start)}
          <mark>{value.slice(start, end)}</mark>
          {value.slice(end)}
        </div>
      )}
      <textarea ref={textRef} value={value} className={className} {...props} />
    </div>
  );
}

export default function Block({
  block,
  index,
  total,
  isActive,
  highlightWords = null,
  findings = [],
  activeFindingKey = '',
  highlightFindingKey = '',
  focusSeq = 0,
  onFindingClick,
  onUndoNote,
  onChange,
  onFocus,
  onSelect,
  onDelete,
  onMove,
  onConvert,
}) {
  const textRef = useAutoHeight(block.content);
  const blockRef = useRef(null);
  const [uploading, setUploading] = useState(false);
  const isMobile = useIsMobile();

  // 当前激活的意见：只有「句级定位」才画段内高亮；
  // 原文对不上、退化成整段的，才整块标黄并在 UI 上写明。
  const activeFinding = findings.find((finding) => finding.key === activeFindingKey);
  // 悬停只负责点亮，不参与下面的滚动 effect。
  const hoverFinding = findings.find((finding) => finding.key === highlightFindingKey);
  const displayFinding = hoverFinding || activeFinding;
  const activeRange =
    displayFinding && displayFinding.precision === 'quote' ? displayFinding.range : null;
  const ownsActiveFinding = Boolean(activeFinding);
  const activeIsBlockLevel = Boolean(displayFinding) && !activeRange;

  // 侧栏点意见后滚到那一句，而不是滚到块的中间。
  // 同一块很长时，滚块中心会让被引用的句子停在视口外。
  //
  // 依赖只放稳定值：正文每敲一个字都会重算 findings，若把对象放进
  // 依赖里，光标所在块会被反复滚回句中。
  useEffect(() => {
    // 只有承载当前意见的那一块才滚动；否则每个块都会抢着
    // scrollIntoView，最后滚到哪一块全看渲染顺序。
    if (!ownsActiveFinding || !activeFindingKey) return;
    const root = blockRef.current;
    if (!root) return;
    const target = root.querySelector('.ct-block-highlight mark') || root;
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [ownsActiveFinding, activeFindingKey, focusSeq]);

  const handleSelect = (e) => {
    const el = e.target;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    // 光标落回原处（点一下、按方向键）就没有选区了：报一次空选区，
    // 章节头的动作栏才能及时回到不可用状态。
    if (start === end) {
      onSelect?.(null);
      return;
    }
    onSelect({
      blockId: block.id,
      start,
      end,
      text: el.value.slice(start, end),
    });
  };

  // 焦点移走即选区失效：把空选区报上去，免得动作栏挂旧字数还能点。
  // 例外是焦点移到章节头的动作栏（键盘 Tab 过去），那一步选区仍然有效。
  const handleBlur = (e) => {
    if (e.relatedTarget?.closest?.('.ct-inline-toolbar')) return;
    onSelect?.(null);
  };

  /**
   * 插图上传。图片落在服务器 data/uploads 下，块里只存相对 URL。
   */
  const uploadImage = async (file) => {
    setUploading(true);
    try {
      const formData = new FormData();
      formData.append('image', file);
      const res = await fetch('/api/upload/image', {
        method: 'POST',
        body: formData,
        credentials: 'include',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '上传失败');
      onChange({ url: data.url, fileName: data.filename });
      message.success('插图已插入');
    } catch (e) {
      message.error(e.message || '上传失败');
    } finally {
      setUploading(false);
    }
  };

  const renderBody = () => {
    switch (block.type) {
      case 'scene_break':
        return (
          <div className="ct-scene-break">
            <span className="ct-scene-break-line" />
            <span className="ct-scene-break-mark">※　※　※</span>
            <span className="ct-scene-break-line" />
          </div>
        );

      case 'dialogue':
        return (
          <div className="ct-dialogue">
            <input
              value={block.speaker || ''}
              placeholder="说话人"
              onChange={(e) => onChange({ speaker: e.target.value })}
              onFocus={onFocus}
              className="ct-speaker"
            />
            <HighlightTextarea
              textRef={textRef}
              rows={1}
              value={block.content}
              highlightRange={activeRange}
              onChange={(e) => onChange({ content: e.target.value })}
              onFocus={onFocus}
              onSelect={handleSelect}
              onBlur={handleBlur}
              placeholder="台词…"
              className="ct-block-text ct-block-dialogue"
            />
          </div>
        );

      case 'inner':
        return (
          <HighlightTextarea
            textRef={textRef}
            rows={1}
            value={block.content}
            highlightRange={activeRange}
            onChange={(e) => onChange({ content: e.target.value })}
            onFocus={onFocus}
            onSelect={handleSelect}
            onBlur={handleBlur}
            placeholder="心理描写…"
            className="ct-block-text ct-block-inner"
          />
        );

      case 'image':
        return (
          <div>
            {block.url ? (
              <div className="ct-figure">
                <img src={block.url} alt={block.content || block.fileName || '插图'} className="ct-figure-img" />
                <div className="ct-figure-actions">
                  <Upload
                    accept="image/*"
                    showUploadList={false}
                    withCredentials
                    customRequest={async ({ file, onSuccess, onError }) => {
                      try {
                        await uploadImage(file);
                        onSuccess?.();
                      } catch (e) {
                        onError?.(e);
                      }
                    }}
                  >
                    <Button size="small" icon={<SwapOutlined />} loading={uploading}>
                      换图
                    </Button>
                  </Upload>
                  <Button
                    size="small"
                    icon={<DeleteOutlined />}
                    onClick={() => onChange({ url: '', fileName: '' })}
                  >
                    移除
                  </Button>
                </div>
              </div>
            ) : (
              <Upload.Dragger
                accept="image/*"
                showUploadList={false}
                withCredentials
                disabled={uploading}
                customRequest={async ({ file, onSuccess, onError }) => {
                  try {
                    await uploadImage(file);
                    onSuccess?.();
                  } catch (e) {
                    onError?.(e);
                  }
                }}
                className="ct-upload-dragger"
              >
                <PictureOutlined style={{ fontSize: 22, opacity: 0.45 }} />
                <div style={{ fontSize: 13, opacity: 0.7, marginTop: 6 }}>
                  点击或拖拽图片到此处插入插图
                </div>
              </Upload.Dragger>
            )}
            <HighlightTextarea
              textRef={textRef}
              rows={1}
              value={block.content}
              highlightRange={activeRange}
              onChange={(e) => onChange({ content: e.target.value })}
              onFocus={onFocus}
              placeholder="图注…"
              className="ct-block-text ct-block-caption"
            />
          </div>
        );

      case 'setting_ref':
        return (
          <div className="ct-setting-ref">
            <span className="ct-setting-ref-tag">设定</span>
            <input
              value={block.content}
              onChange={(e) => onChange({ content: e.target.value })}
              onFocus={onFocus}
              placeholder="引用的设定名"
              className="ct-setting-ref-input"
            />
          </div>
        );

      case 'citation':
        return (
          <div className="ct-citation">
            <span className="ct-citation-tag">引用</span>
            <div className="ct-citation-body">
              <HighlightTextarea
                textRef={textRef}
                rows={1}
                value={block.content}
                highlightRange={activeRange}
                onChange={(e) => onChange({ content: e.target.value })}
                onFocus={onFocus}
                onSelect={handleSelect}
                onBlur={handleBlur}
                placeholder="引用的原文…"
                className="ct-block-text ct-citation-text"
              />
              <input
                value={block.source || ''}
                onChange={(e) => onChange({ source: e.target.value })}
                onFocus={onFocus}
                placeholder="来源（书名 / 网页 / 链接）"
                className="ct-citation-source"
              />
            </div>
          </div>
        );

      default:
        return (
          <HighlightTextarea
            textRef={textRef}
            rows={1}
            value={block.content}
            highlightRange={activeRange}
            onChange={(e) => onChange({ content: e.target.value })}
            onFocus={onFocus}
            onSelect={handleSelect}
            onBlur={handleBlur}
            placeholder="正文…"
            className="ct-block-text ct-block-paragraph"
          />
        );
    }
  };

  const requestConvert = (type) => {
    const label = BLOCK_TYPE_MAP.get(type)?.label || type;
    const hasText = (block.content || '').trim().length > 0;
    // 分场没有正文、插图只显示图，转过去之后这段文字在编辑器里就看不到了。
    // 分场还会把 content 清空——先问一句，别让"改类型"变成删稿。
    if (hasText && (type === 'scene_break' || type === 'image')) {
      Modal.confirm({
        title: `转成${label}后，这段正文不再显示`,
        content:
          type === 'scene_break'
            ? '分场块没有正文，转换会清空这段文字。撤销（⌘Z）可以退回。'
            : '插图块只显示图片与图注，正文会先留着，转回来还能看到。',
        okText: '仍要转换',
        cancelText: '取消',
        onOk: () => onConvert?.(block.id, type),
      });
      return;
    }
    onConvert?.(block.id, type);
  };

  const actions = (
    <>
      <Dropdown
        trigger={['click']}
        menu={{
          items: BLOCK_TYPES.map((t) => ({
            key: t.type,
            label: t.label,
            disabled: t.type === block.type,
            onClick: () => requestConvert(t.type),
          })),
        }}
      >
        <button title="转为其他块类型" className="ct-block-btn" style={{ width: 32 }}>
          {BLOCK_TYPE_MAP.get(block.type)?.label || '?'}
        </button>
      </Dropdown>
      <button
        title="上移"
        disabled={index === 0}
        onClick={() => onMove(-1)}
        className="ct-block-btn"
      >
        <ArrowUpOutlined style={{ fontSize: 12 }} />
      </button>
      <button
        title="下移"
        disabled={index === total - 1}
        onClick={() => onMove(1)}
        className="ct-block-btn"
      >
        <ArrowDownOutlined style={{ fontSize: 12 }} />
      </button>
      <button title="删除" onClick={onDelete} className="ct-block-btn is-danger">
        <DeleteOutlined style={{ fontSize: 12 }} />
      </button>
    </>
  );

  const hasFindings = findings.length > 0;
  // 全部采纳过的段落不再整块标黄：改完就该回到纸面，
  // 只留一个淡下去的序号，证明这条意见来过、已经处理。
  const hasOpenFindings = findings.some((finding) => !finding.adopted);

  // 侧栏选中某张人物卡/设定卡时，命中词所在的块整块标黄。
  // 只做到块级：正文是 textarea，字符级高亮没有稳定的渲染落点。
  const isCardHit =
    !!highlightWords?.length &&
    [block.content, block.speaker].some(
      (text) => typeof text === 'string' && highlightWords.some((w) => w && text.includes(w))
    );

  return (
    <div
      ref={blockRef}
      data-block-id={block.id}
      className={`ct-block${isActive ? ' is-active' : ''}${hasFindings ? ' has-findings' : ''}${
        hasFindings && !hasOpenFindings ? ' is-findings-resolved' : ''
      }${activeIsBlockLevel ? ' is-finding-active' : ''}${
        isCardHit ? ' is-card-hit' : ''
      }`}
      style={hasFindings ? { '--ct-finding-count': findings.length } : undefined}
    >
      {renderBody()}

      {/* 审稿意见标记。绝对定位在左侧预留的 44px 沟槽里，
          不参与文档流，块高与 34px 格线不受影响；窄屏交给侧栏。
          不再显示全局号码：改稿后号码会重排，改成「圆点 + 条数」，
          悬停展开本段意见，点击直接定位。 */}
      {hasFindings && (
        <div
          className="ct-block-finding"
          role="group"
          aria-label={`本段审稿意见 ${findings.length} 条`}
        >
          <Popover
            trigger="hover"
            placement="right"
            content={
              <div className="ct-block-finding-pop">
                {findings.map((finding) =>
                  finding.status === 'accepted' ? (
                    <div
                      key={finding.key}
                      data-note-id={finding.noteId || finding.key}
                      className="ct-block-finding-pop-item is-accepted"
                    >
                      <span className="ct-block-finding-pop-text">
                        已按这处改过 · {finding.text}
                      </span>
                      <button
                        type="button"
                        className="ct-block-finding-undo"
                        onClick={(e) => {
                          e.stopPropagation();
                          onUndoNote?.(finding);
                        }}
                        title="还原这一处替换，可撤销"
                      >
                        撤销替换
                      </button>
                    </div>
                  ) : (
                    <button
                      key={finding.key}
                      type="button"
                      data-note-id={finding.noteId || finding.key}
                      className={`ct-block-finding-pop-item${
                        finding.key === activeFindingKey ||
                        finding.key === highlightFindingKey
                          ? ' is-active'
                          : ''
                      }${finding.adopted ? ' is-adopted' : ''}`}
                      onClick={() => onFindingClick?.(finding)}
                    >
                      <span className="ct-block-finding-pop-text">
                        {finding.text}
                      </span>
                      <span className="ct-block-finding-pop-loc">
                        {finding.precision === 'block'
                          ? '整段级意见'
                          : finding.paragraphLabel
                            ? `第 ${finding.paragraphLabel} 段`
                            : '正文'}
                      </span>
                    </button>
                  )
                )}
              </div>
            }
          >
            <button
              type="button"
              data-note-id={findings[0]?.noteId || findings[0]?.key || ''}
              className={`ct-block-finding-trigger${
                findings.some(
                  (finding) =>
                    finding.key === activeFindingKey ||
                    finding.key === highlightFindingKey
                )
                  ? ' is-active'
                  : ''
              }${findings.every((finding) => finding.adopted) ? ' is-adopted' : ''}`}
              title={
                findings.every((finding) => finding.adopted)
                  ? `本段有 ${findings.length} 条已处理的批注，点开可撤销替换`
                  : `本段有 ${findings.length} 条审稿意见，点击定位`
              }
              onClick={(e) => {
                e.stopPropagation();
                onFindingClick?.(findings[0]);
              }}
            >
              <span className="ct-block-finding-dot" aria-hidden="true" />
              {findings.length > 1 && (
                <span className="ct-block-finding-count">{findings.length}</span>
              )}
            </button>
          </Popover>
        </div>
      )}

      {/* 块操作按钮。
          之前浮在正文右侧（right: -76px），会压到字、也会溢出到右栏。
          现在固定在正文栏左侧的预留沟里：hover 整块才出现，不占正文宽度。 */}
      {isMobile ? (
        <div className="ct-block-actions is-inline">{actions}</div>
      ) : (
        <div className="ct-block-actions">{actions}</div>
      )}
    </div>
  );
}
