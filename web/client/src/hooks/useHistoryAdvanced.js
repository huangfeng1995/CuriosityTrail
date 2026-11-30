import { useCallback, useEffect, useState } from 'react';

/**
 * 「历史悬疑」高级入口的显示偏好。
 *
 * 这套能力的默认产出依赖前置数据：没有素材→没有锚点，
 * 没有背景事实→知情扫描与知识矩阵为空。直接摆在外面会让作者
 * 误以为模板自带完整能力，所以入口默认收起，由设置页显式开启。
 *
 * 偏好只存 localStorage：这是界面暴露层级，不是作品数据，不进库。
 */

const KEY = 'ct:history:advanced';
const EVENT = 'ct:history-advanced-change';

/** 默认关闭：不开就不在素材库、写作页显示高级入口。 */
export function getHistoryAdvanced() {
  try {
    return localStorage.getItem(KEY) === 'true';
  } catch (e) {
    return false;
  }
}

export function setHistoryAdvanced(enabled) {
  try {
    localStorage.setItem(KEY, enabled ? 'true' : 'false');
  } catch (e) {
    // 隐私模式下写不了就算了，本次会话内仍然生效
  }
  window.dispatchEvent(new CustomEvent(EVENT, { detail: { enabled } }));
}

export function subscribeHistoryAdvanced(fn) {
  const onChange = (e) => {
    fn(e.detail ? e.detail.enabled : getHistoryAdvanced());
  };
  window.addEventListener(EVENT, onChange);
  window.addEventListener('storage', onChange);
  return () => {
    window.removeEventListener(EVENT, onChange);
    window.removeEventListener('storage', onChange);
  };
}

/**
 * React 侧读写。
 * @returns {[boolean, (enabled: boolean) => void]}
 */
export function useHistoryAdvanced() {
  const [enabled, setEnabled] = useState(getHistoryAdvanced);

  useEffect(() => subscribeHistoryAdvanced(setEnabled), []);

  const toggle = useCallback((next) => {
    setHistoryAdvanced(next);
    setEnabled(next);
  }, []);

  return [enabled, toggle];
}
