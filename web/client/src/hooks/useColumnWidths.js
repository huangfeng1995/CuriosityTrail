import { useCallback, useEffect, useState } from 'react';

// 2026-11-03 栏宽默认值下调（左 288→240、右 352→288），
// 2026-11-13 右栏改回按视口算（作者反馈「内容挤在一条窄列」）。
// 2026-12-26（v1.3）右栏回归窄栏：正文回中间后，右栏只放对话与操作，
// 默认再收一档。键名跟着升到 v4：v3 里存的可能是上一代的宽默认值，
// 只迁移「作者确实手动拖过」的值。
const STORAGE_KEY = 'ct.workspace.columns.v4';
const PREV_STORAGE_KEY = 'ct.workspace.columns.v3';
const LEGACY_STORAGE_KEY = 'ct.workspace.columns.v2';
const COLLAPSE_KEY = 'ct.workspace.collapsed';

/**
 * 各栏宽度上下限。
 *
 * 左栏装目录树与资料面板：宽度固定，不再做拖拽——拖窄了面板里的按钮会换行，
 * 拖宽了正文被挤，作者每次进工作区还得先调一次。只保留显示 / 隐藏。
 * 右栏装 AI 对话与输入框，继续可拖，并给出明确的上下限。
 */
export const LIMITS = {
  left: { min: 240, max: 240 },
  right: { min: 280, max: 620 },
};

/** 固定左栏宽度。折叠成图标栏时另算（见 Workspace）。 */
export const LEFT_WIDTH = 240;

/**
 * 右栏松手吸附的位置。
 *
 * 作者拖到接近某个常用宽度时自动对齐，免得每次停在 387 这种数字上。
 * 吸附阈值只有 24px：再大就会「拖不动」，手感变粘。
 */
const RIGHT_STOPS = [336, 380, 420, 480, 560];
const SNAP_THRESHOLD = 24;

const DEFAULTS = { left: LEFT_WIDTH, right: 304 };
/** v1 时代的默认宽度。用来判断旧值到底是"没动过"还是"手动拖过"。 */
const LEGACY_DEFAULTS = { left: 288, right: 352 };
/** v2 时代的右栏默认宽度，迁移时用来识别「没拖过」。 */
const PREV_RIGHT_DEFAULT = 288;
const COLLAPSED_DEFAULTS = { left: false, right: false };

/**
 * 右栏默认宽度：正文回到中间后，右栏只承载对话与操作，
 * 按视口比例走并夹在 304–368：大屏不抢正文，窄屏也放得下角色标签。
 */
function defaultRightWidth() {
  const vw = typeof window === 'undefined' ? 1440 : window.innerWidth;
  return Math.min(Math.max(Math.round(vw * 0.2), 304), 368);
}

/** v3 时代的默认宽度：迁移时用来判断作者有没有手动拖过右栏。 */
function prevDefaultRightWidth() {
  const vw = typeof window === 'undefined' ? 1440 : window.innerWidth;
  return Math.min(Math.max(Math.round(vw * 0.23), 336), 420);
}

/** 中间编辑区的最小宽度。左右两栏加起来不能把正文挤没。 */
const CENTER_MIN = 420;

const clamp = (v, { min, max }) => Math.min(Math.max(v, min), max);

/**
 * 读初始宽度。
 *
 * 先读 v4；没有 v4 依次看 v3、v2 旧键做一次性迁移：
 * - 旧值和那一代的默认值完全一样 → 用户没拖过，换成当前默认；
 * - 任何一栏和旧默认不同 → 视为手动拖过，保留手动值。
 * 旧键在挂载后即删除，迁移只发生一次。
 */
function readStoredWidths() {
  const fallback = { left: DEFAULTS.left, right: defaultRightWidth() };

  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const saved = JSON.parse(raw);
      return {
        // 左栏宽度固定：旧值不再沿用，避免老用户停在 288/520 上。
        left: LEFT_WIDTH,
        right: clamp(Number(saved.right) || fallback.right, LIMITS.right),
      };
    }
  } catch {
    // 存储不可用（隐私模式）就往下走默认值
  }

  // v3 → v4：右栏还停在上一代默认宽度的，说明作者没拖过，
  // 换成更窄的新默认；拖过的值一律原样保留。
  try {
    const prevRaw = localStorage.getItem(PREV_STORAGE_KEY);
    if (prevRaw) {
      const prev = JSON.parse(prevRaw);
      const right = clamp(Number(prev.right) || PREV_RIGHT_DEFAULT, LIMITS.right);
      return {
        left: LEFT_WIDTH,
        right: right === prevDefaultRightWidth() ? fallback.right : right,
      };
    }
  } catch {
    // 旧值坏了就当没有
  }

  try {
    const legacyRaw = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (legacyRaw) {
      const old = JSON.parse(legacyRaw);
      const right = clamp(Number(old.right) || LEGACY_DEFAULTS.right, LIMITS.right);
      if (right !== LEGACY_DEFAULTS.right) {
        return { left: LEFT_WIDTH, right };
      }
    }
  } catch {
    // 旧值坏了就当没有
  }

  return fallback;
}

/**
 * 工作区栏宽 + 折叠状态。
 *
 * 宽度写进 localStorage：下次进来还是上次的样子。
 * 折叠状态也持久化：收起的栏下次进来仍是收起的。
 * 拖动时左右两栏互相让位，中间永远留够正文的位置。
 */
export default function useColumnWidths() {
  const [widths, setWidths] = useState(readStoredWidths);

  const [collapsed, setCollapsed] = useState(() => {
    try {
      const raw = localStorage.getItem(COLLAPSE_KEY);
      if (raw) {
        const saved = JSON.parse(raw);
        return { left: !!saved.left, right: !!saved.right };
      }
    } catch {
      // 存储不可用就用默认值
    }
    return COLLAPSED_DEFAULTS;
  });

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(widths));
    } catch {
      // 存不下就算了，本次会话内仍然生效
    }
  }, [widths]);

  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSE_KEY, JSON.stringify(collapsed));
    } catch {
      // 存不下就算了
    }
  }, [collapsed]);

  // 旧键读完就删：迁移只做一次，之后改默认值不会再被老数据盖住。
  // 新宽度由上面的 effect 写进 v3；用户手拖的值也记在 v3，不受影响。
  useEffect(() => {
    try {
      localStorage.removeItem(LEGACY_STORAGE_KEY);
      localStorage.removeItem(PREV_STORAGE_KEY);
    } catch {
      // 存储不可用就算了
    }
  }, []);

  /**
   * 改某栏宽度。
   *
   * 另一栏宽度固定，本栏最多能长到「窗口宽度 − 另一栏 − 正文最小宽」。
   */
  const setWidth = useCallback((side, value) => {
    setWidths((prev) => {
      const other = side === 'left' ? prev.right : prev.left;
      const room = window.innerWidth - other - CENTER_MIN;
      const limit = { min: LIMITS[side].min, max: Math.max(LIMITS[side].min, room) };
      return { ...prev, [side]: clamp(value, limit) };
    });
  }, []);

  const setRight = useCallback((v) => setWidth('right', v), [setWidth]);

  /**
   * 右栏松手吸附。
   *
   * 拖动过程不吸附（跟手），松手时如果离常用宽度不到 24px，就贴过去；
   * 贴到最窄时正好是右栏下限——「拖到最窄」是作者常用的一个停点。
   */
  const snapRight = useCallback((value) => {
    setWidths((prev) => {
      const room = window.innerWidth - LEFT_WIDTH - CENTER_MIN;
      const limit = {
        min: LIMITS.right.min,
        max: Math.max(LIMITS.right.min, Math.min(LIMITS.right.max, room)),
      };
      const clamped = clamp(value, limit);
      let best = clamped;
      let bestDistance = SNAP_THRESHOLD;
      for (const stop of [limit.min, ...RIGHT_STOPS]) {
        if (stop > limit.max) continue;
        const distance = Math.abs(clamped - stop);
        if (distance < bestDistance) {
          best = stop;
          bestDistance = distance;
        }
      }
      return { ...prev, right: best };
    });
  }, []);

  /** 双击把手：回到默认宽度。右栏的默认值按当前视口算。 */
  const reset = useCallback((side) => {
    setWidths((prev) => ({
      ...prev,
      [side]: side === 'right' ? defaultRightWidth() : DEFAULTS[side],
    }));
  }, []);

  /** 折叠 / 展开某栏。折叠时栏宽不丢，展开后恢复上次的宽度。 */
  const toggleCollapse = useCallback((side) => {
    setCollapsed((prev) => ({ ...prev, [side]: !prev[side] }));
  }, []);

  const toggleLeft = useCallback(() => toggleCollapse('left'), [toggleCollapse]);
  const toggleRight = useCallback(() => toggleCollapse('right'), [toggleCollapse]);

  // 窗口缩小后重新收敛右栏宽度，避免正文被挤没（左栏固定，不再参与缩放）
  useEffect(() => {
    const onResize = () => {
      setWidths((prev) => {
        const maxRight = window.innerWidth - LEFT_WIDTH - CENTER_MIN;
        const nextRight = clamp(
          Math.min(prev.right, maxRight),
          { min: LIMITS.right.min, max: Math.max(LIMITS.right.min, Math.min(LIMITS.right.max, maxRight)) }
        );
        if (nextRight === prev.right) return prev;
        return { ...prev, right: nextRight };
      });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  return { widths, collapsed, setRight, snapRight, reset, toggleLeft, toggleRight };
}
