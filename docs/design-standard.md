# Curiosity Trail 设计标准

> 适用范围：`web/client` 全部页面与组件。
> 目标：新增页面不再各写一套尺寸和颜色，同类元素在全站长得一样；窄屏不横向滚动。
> 状态：2026-12-10 第一版，随「全站界面规范统一」落地。

---

## 1. 设计原则

1. **纸与墨**：页面是宣纸，文字是墨。先靠留白、字号和分隔线分层，再考虑加边框。
2. **一个强调色**：朱砂只用于主操作、焦点环和危险确认；普通选中态用墨色或抬起的纸面，不铺红。
3. **卡片只在需要包住一组内容时使用**：能用分节标题 + 分隔线说清的地方，不加卡片。
4. **状态色只走一条边**：提示块用左侧 2px 状态色 + 纸底，不用整圈彩色边框。
5. **控件只有两档圆角**：标准 6px、迷你 4px；卡片 10px，浮层 12px。
6. **说明永远比标题轻**：标题 13/500/主文字，说明 12/三级灰，例子 12/四级灰；不许用加粗说明。

---

## 2. 快速上手

设置页、素材页这类内容页的标准骨架：

```jsx
<div className="ct-page">
  <div className="ct-page-head">
    <div>
      <h2 className="ct-page-title font-serif">页面标题</h2>
      <p className="ct-page-sub">一句说明这个页面能做什么</p>
    </div>
    <Button type="primary">主操作</Button>
  </div>

  <div className="ct-stack-lg">
    <div className="ct-toolbar">
      <span className="ct-toolbar-label">作品</span>
      <Select style={{ minWidth: 220 }} />
      <span className="ct-field-hint">说明文字</span>
    </div>

    <Card size="small" title="分区标题">
      <div className="ct-stack">
        <div className="ct-field">
          <div className="ct-field-title">字段名</div>
          <Switch />
          <div className="ct-field-hint">
            一句说明。<span className="ct-field-example">例：一个具体例子。</span>
          </div>
        </div>

        <div className="ct-list">
          <div className="ct-list-row">
            <div className="ct-list-main">
              <div className="ct-list-title">列表标题</div>
              <div className="ct-list-desc">列表说明</div>
            </div>
            <Switch />
          </div>
        </div>
      </div>
    </Card>
  </div>
</div>
```

---

## 3. Token

全部定义在 `web/client/src/styles/theme.css` 的 `:root` 与 `html[data-theme='dark']`。新增页面只允许引用 token，不允许写裸色值、裸圆角、裸字号。

### 3.1 颜色语义

| Token | 用途 | 备注 |
| --- | --- | --- |
| `--bg-base` / `--bg-layout` | 页面底色 | 宣纸最底层 |
| `--bg-container` | 卡片、弹窗内容底色 | 比页面亮一档 |
| `--bg-elevated` | 浮层、选中项、书封面 | 全站最亮 |
| `--bg-sunken` | 侧栏、Tab 容器、提示块、表头 | 比页面深一档 |
| `--bg-hover` | 悬停底色 | 不用于选中 |
| `--text-primary` | 标题、正文 | 墨 0 |
| `--text-secondary` | 次级正文、按钮字 | 墨 1 |
| `--text-tertiary` | 说明、注释 | 墨 2 |
| `--text-quaternary` | 例子、占位、极弱信息 | 墨 3 |
| `--border` | 常规描边、分隔线 | 1px |
| `--border-strong` | 输入框、按钮描边 | 1px |
| `--border-faint` | 列表行内分隔 | 1px |
| `--accent` / `--accent-bright` / `--accent-dim` | 主操作、焦点、危险确认 | 朱砂；不用于普通开关 |
| `--gold` / `--gold-dim` | 信息提示、引用标记 | 泥金 |
| `--bamboo` / `--bamboo-dim` | 成功、已备好 | 竹青 |
| `--amber` / `--amber-dim` | 警示、待处理 | 琥珀 |
| `--cinnabar` / `--cinnabar-dim` | 错误、危险、未通过 | 朱砂 |
| `--mark-bg` / `--mark-text` | 正文命中高亮 | 泥金 |
| `--selection-bg` | 文本选区 | 冷蓝灰，避免与朱砂/泥金撞色 |

**颜色规则**

- 纸感底色只用 `--bg-base / --bg-container / --bg-elevated / --bg-sunken`，不要在 JSX 里写 `#fff`、`rgba(...)`。
- 状态色只用于：左侧提示边、图标、文字、细描边的徽标。
- **整圈彩色边框只允许出现在**：输入框/按钮的焦点环（`--accent`）、危险确认弹窗的主按钮。提示块、卡片、列表行一律不允许整圈彩色边框。
- 普通开关、复选框的选中态用 `--ink-1`，不用朱砂；一屏十几个开关时朱砂会盖过正文。

### 3.2 字号与行高

| Token | 值 | 用途 |
| --- | --- | --- |
| `--fs-title-page` | 24px | 页面主标题 |
| `--fs-title-section` | 18px | 区块/弹窗标题 |
| `--fs-body` | 14px | 正文、卡片标题 |
| `--fs-ui` | 13px | 控件、字段标题、按钮 |
| `--fs-ui-sm` | 12.5px | 紧凑控件、列表标题、Tab |
| `--fs-mini` | 12px | 说明、徽标、辅助信息 |
| `--fs-micro` | 11px | 例子、极弱注脚 |
| `--lh-body` | 1.7 | 正文、说明 |
| `--lh-ui` | 1.5 | 控件、字段标题 |
| `--lh-tight` | 1.3 | 卡片标题、按钮 |

**不要**：

- 不要写 13.5 / 11.5 / 12.8 这类中间字号；需要区分层级时用颜色或字重，不加半档字号。
- 不要把说明写成 600 粗体；说明只允许 400/500。
- 页面标题 24、区块标题 18、卡片标题 14、控件 13；统计数字与页面标题同档 24px。

### 3.3 间距节奏

| Token | 值 | 用途 |
| --- | --- | --- |
| `--ct-space-1` | 4px | 标题与说明 |
| `--ct-space-2` | 8px | 控件之间、图标与文字 |
| `--ct-space-3` | 12px | 列表行内、卡片内小组 |
| `--ct-space-4` | 16px | 字段之间、卡片内主间距 |
| `--ct-space-5` | 20px | 大分组 |
| `--ct-space-6` | 24px | 页面区块 |
| `--ct-space-8` | 32px | 页面上下留白 |

- 字段纵向默认 `4px`；字段与字段之间 `16px`（`.ct-stack`）。
- 列表行上下 `10px`（`--ct-row-gap`），行内左右 `16px` 由卡片内边距提供。
- 不再出现 10 / 18 / 28 这类散值；需要更大间距时用 24 或 32。

### 3.4 圆角与描边

| Token | 值 | 用途 |
| --- | --- | --- |
| `--btn-r` / `--ctl-r` | 6px | 按钮、输入框、下拉、标准分段 |
| `--btn-r-xs` | 4px | 迷你按钮、分段内部、复选框 |
| `--ct-r-card` | 10px | 卡片、提示块、空状态容器 |
| `--ct-r-inner` | 8px | 卡片内的嵌套面板、记忆/工具块、Markdown 预览 |
| `--ct-r-float` | 12px | 弹窗、抽屉、下拉、Popover |
| `--ct-r-pill` | 999px | 徽标、计数、状态胶囊 |
| `--ct-card-line` | `1px solid var(--border)` | 卡片、提示块、浮层 |
| `--ct-row-line` | `1px solid var(--border-faint)` | 列表行之间的分隔 |

**不要**：

- 不要写 7px / 8px / 9px 等自定圆角；嵌套面板固定用 `--ct-r-inner`（8px），浮层固定用 `--ct-r-float`（12px）。
- 卡片头分割线要内缩到与正文左缘对齐（`.ant-card-head` 已处理），不要顶到卡片两头。
- 列表分隔线只出现在行与行之间：第一行不加，最后一行不加。
- 嵌套关系最多两层：卡片（10）→ 嵌套面板（8）→ 控件（6/4），不要出现第三层圆角。

### 3.5 阴影与浮层

| Token | 用途 |
| --- | --- |
| `--shadow-lift` | 选中项、Tab、分段控件抬起 |
| `--shadow-card` | 极少数需要脱离纸面的卡片 |
| `--shadow-float` | 弹窗、抽屉、下拉、Popover、消息 |
| `--overlay-scrim` | 抽屉/弹窗背后的遮罩 |
| `--overlay-hover` | 深墨色浮层内的悬停底色 |
| `--text-on-accent` | 朱砂/泥金实底上的白字 |

- 常规卡片默认**无阴影**，只靠描边与底色分层。
- 浮层统一 `--ct-r-float` + `--ct-card-line` + `--shadow-float`。
- 遮罩只做轻微模糊（`blur(2px)`），不要加暗角或渐变。

### 3.6 控件尺寸

| Token | 值 | 用途 |
| --- | --- | --- |
| `--btn-h` / `--ctl-h` | 32px | 标准按钮、输入框、下拉 |
| `--btn-h-sm` / `--ctl-h-sm` | 28px | 紧凑按钮、面板内控件 |
| `--btn-h-xs` | 24px | 迷你按钮 |
| `--ct-tab-h` | 30px | 内容级 Tab |
| `--ct-switch-w` / `--ct-switch-h` | 36 / 20px | 全站唯一开关尺寸 |
| `--ct-switch-thumb` | 16px | 开关滑块 |
| `--ct-switch-on` | `--ink-1` | 开关打开 |
| `--ct-switch-off` | `--paper-4` | 开关关闭 |

---

## 4. 组件清单

### 4.1 页面容器与页头

- **怎么用**：`.ct-page` 负责居中与 32/28px 留白；`.ct-page-head` + `.ct-page-title` + `.ct-page-sub` 组成页头。
- **不要**：不要在页面里再套一层 `maxWidth` 内联容器；不要在页头里堆第二个主按钮。

### 4.2 Tab

- **内容级 Tab**（设置、统计、历史设置）：直接用 antd `Tabs`。全局样式已把它做成「纸底容器 + 抬起选中项」。
- **侧栏面板导航**：用 `.ct-panel-nav` + `.ct-panel-tab`，选中项同样抬起为 `--bg-elevated` + 主文字。
- **角色切换**：用 `RoleTabs`，保持图标 + 名字，选中态只改字重与底色。

**怎么用**

- Tab 容器背景 `--bg-sunken`，选中项 `--bg-elevated` + `--shadow-lift`，选中文字 `--text-primary`。
- 窄屏允许 Tab 条内部横向滚动，页面本身不横向滚动。

**不要**

- 不要用「细下划线 + 朱砂字」作为唯一选中提示。
- 不要给每个 Tab 单独加边框或圆角卡片。
- 不要用 antd 默认蓝色 ink bar。

对应 token：`--ct-tab-h`、`--ct-tab-r`、`--ct-tab-pad-x`、`--ct-tab-gap`、`--ct-tab-wrap-pad`、`--ct-r-card`。

### 4.3 卡片壳

- **怎么用**：antd `Card size="small"`，全局样式已统一：10px 圆角、`--border` 描边、无阴影、卡片头 44px、头部分割线内缩 16px、正文 16px。
- **不要**：不要在卡片上再叠 `boxShadow`；不要给卡片头单独加底色；不要用卡片拼仪表盘。

对应 token：`--ct-r-card`、`--ct-card-pad-x`、`--ct-card-line`。

### 4.4 分节标题 + 说明

- **怎么用**：`.ct-section-label`（13/600/主文字）+ `.ct-field-hint`（12/三级灰）。
- 说明里的例子用 `.ct-field-example`（四级灰），前缀保留「例：」。
- **不要**：不要把说明写成和标题同色同字重；不要用 13.5px 或 14px 的说明。

对应 token：`--fs-ui`、`--fs-mini`、`--text-primary`、`--text-tertiary`、`--text-quaternary`。

### 4.5 列表行

- **怎么用**：`.ct-list` > `.ct-list-row`，左侧 `.ct-list-main`（`.ct-list-title` + `.ct-list-desc` + `.ct-list-meta`），右侧控件。
- 分隔线只在行间（`:first-child` 无上边线，`:last-child` 无下边距）。
- 多行内容（回填建议、素材）可用 `.ct-list-row` + 纵向排列，但仍复用标题/说明/注脚三级字号。
- **不要**：不要每行都加 `paddingBottom` 和 `borderBottom` 各写一套；不要让行内容顶到卡片边缘。

对应 token：`--ct-row-gap`、`--ct-row-line`、`--fs-ui-sm`、`--fs-mini`、`--fs-micro`。

### 4.6 开关

- **怎么用**：antd `Switch`，全站唯一尺寸 36 × 20，打开为墨色 `--ink-1`，关闭为 `--paper-4`。
- 开关与标题同一行时用 `.ct-field-head`（`min-height: 20px` 对齐）。
- **不要**：不要写 `size="small"` 或内联改宽高；不要用朱砂做实底；不要在开关后面跟一句 14px 说明。

对应 token：`--ct-switch-w`、`--ct-switch-h`、`--ct-switch-thumb`、`--ct-switch-on`、`--ct-switch-off`。

### 4.7 分段控件

- **怎么用**：内容级互斥选项优先 antd `Segmented`；设置页标准高度加 `className="is-md"`（32px），面板内用默认 28px。
- antd `Radio.Group optionType="button"` 已统一成同一形态；新代码优先 `Segmented`。
- **不要**：不要用系统默认青蓝；不要给选中项整块朱砂底；不要用 `Radio` 实心组以外的新按钮组样式。

对应 token：`--ctl-h`、`--btn-r-xs`、`--bg-sunken`、`--bg-elevated`、`--shadow-lift`。

### 4.8 按钮

- **怎么用**：标准 32 / 紧凑 28 / 迷你 24；主按钮墨实底，次按钮纸底细线，文字按钮无底无边，危险按钮默认描边 + 朱砂字。
- 只有不可逆确认（删除）才允许朱砂实底。
- **不要**：不要给每个按钮加阴影；不要在同一个工具栏里放两个主按钮。

对应 token：`--btn-h`、`--btn-h-sm`、`--btn-h-xs`、`--btn-r`、`--btn-px`、`--btn-fs`。

### 4.9 输入框与下拉

- **怎么用**：标准 32px 高、6px 圆角、13px 字；聚焦时朱砂细环（2px 半透明）。
- 小号控件用 `.ant-input-sm / .ant-select-sm`，24–28px。
- **不要**：不要写 7px 圆角；不要在输入框内再套一层边框；不要用系统蓝色 focus。

对应 token：`--ctl-h`、`--ctl-r`、`--ctl-fs`、`--accent`、`--cinnabar-dim`。

### 4.10 提示块（Alert / Hint）

- **怎么用**：antd `Alert` 已统一为纸底 + 细线 + 左侧 2px 状态色；消息 12.5/500，说明 12/三级灰。
- 纯说明性文字优先 `.ct-field-hint`，不需要图标。
- **不要**：不要整圈橙边/红边；不要用圆形感叹号配粗体；不要把提示块做成卡片里的第二张卡片。

对应 token：`--ct-hint-pad`、`--ct-r-card`、`--ct-card-line`、状态色 token。

### 4.11 空状态

- **怎么用**：优先 `EmptyState`（一道墨线 + 一句提示 + 一个操作）。
- antd `Empty` 已全局隐藏插图，只保留文案；新页面不要再用 `PRESENTED_IMAGE_SIMPLE`。
- **不要**：不要放印章、插画或大图标；不要写两句以上说明。

对应 token：`--border-strong`、`--fs-ui`、`--text-tertiary`。

### 4.12 弹窗 / 抽屉 / 浮层

- **怎么用**：12px 圆角、`--bg-elevated`、细线、`--shadow-float`；标题宋体；底部按钮右对齐、等距、标准 32px。
- 长表单让内容区自己滚，标题与底部按钮固定。
- **不要**：不要给弹窗再加一层卡片；不要在浮层里用 28px 的控件高度（弹窗内统一升到标准 32）。

对应 token：`--ct-r-float`、`--shadow-float`、`--ct-card-line`、`--btn-h`。

### 4.13 徽标与计数

- **怎么用**：状态胶囊用 `.ct-badge`（20px 高、`--ct-r-pill`、11px）；侧栏角标用 `.ct-panel-tab-badge`（15px、朱砂底、白字）。
- 状态色只染文字/描边/极浅底；不要整块高饱和。
- **不要**：不要用两种以上徽标形状；不要给计数加阴影。

对应 token：`--ct-r-pill`、`--fs-micro`、`--cinnabar`、`--bamboo`、`--amber`。

---

## 5. 窄屏规则

- **768px**：工具栏换行；卡片内边距收到 14px；Tab 条内部横向滚动；页面不出现横向滚动。
- **390px**：设置页选作品/章节的下拉各占满一行；列表行右侧输入框收窄到 104px；Descriptions 改为单列。
- 任何页面都不允许 `overflow-x: auto` 出现在页面根容器上；需要横向滚动时只允许出现在表格/代码块内部。
- 验收：768 与 390 两档逐页滚动检查，确认没有横向滚动条、没有被裁掉的按钮。

---

## 6. 例外与待收敛清单

以下是本轮**尚未**完全 token 化的位置，后续改动应顺手收敛：

| 位置 | 现状 | 目标 |
| --- | --- | --- |
| `components/Pipeline/HistorySettings.jsx` | 仍有内联字号与旧 Tab 依赖 | 随 Tab 全局样式已改善，字号待收敛 |
| `pages/Stats.jsx` / `pages/Style.jsx` | 少量内联字号、旧 `Radio.Group` | 用新 Segmented / token 收敛 |
| `theme.css` 阴影与浮层 | 少数 `rgba(...)` 阴影值 | 已集中在 `--shadow-*`，新增不要另写 |
| 面板内 13.5px 标题 | 历史面板/卡片标题 | 统一到 13px 或 14px，二选一 |
| `components/Sidebar/MindMapModal.jsx` | 节点圆角 9px、局部 34px 尺寸 | 圆角收敛到 `--ct-r-card`，尺寸走间距 token |

本轮已收敛：设置页说明层级与列表行、Tabs/卡片/开关/分段/提示块/空状态/浮层、写作页左栏树与面板导航/右栏角色切换、素材页置信档与 Tag、素材页选中工具条。

---

## 7. 提交前检查清单

- [ ] 新增/修改的 JSX 里没有 `#` 开头的颜色，也没有 `rgba(`。
- [ ] 圆角只用了 `--btn-r` / `--btn-r-xs` / `--ct-r-card` / `--ct-r-float` / `--ct-r-pill`。
- [ ] 字号只用了 `--fs-*` 五档；没有 13.5 / 11.5。
- [ ] 开关没有单独改尺寸；分段控件没有系统蓝。
- [ ] 说明文字是三级灰，例子是四级灰，没有加粗。
- [ ] 列表分隔线只在行间，没有顶到卡片边缘。
- [ ] 768 / 390 两档没有横向滚动、没有被裁掉的控件。
- [ ] `npm test` 与 `npm run build` 通过。
