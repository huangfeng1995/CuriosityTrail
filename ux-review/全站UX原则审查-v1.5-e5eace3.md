# 全站用户体验原则审查（v1.5 候选版）

**审查人**：产品经理（黄德正的团队）
**审查对象**：CuriosityTrail（寻迹）Web 端
**基线**：`main` @ `e5eace3`（"fix(copy): 清掉引用已撤功能的界面文案"）
**审查日期**：2027-01-01
**方式**：只读审查。不改代码、不部署、不碰 `data/`（实跑用的数据放在 `/tmp/ct-data`，与仓库 `data/` 无关）。

---

## 0. 基线与方法说明（先交代清楚，免得结论悬空）

**基线分支**：指定的 `release/assistant-entry-v1.5` 在本仓库不存在（本地只有 `main`、`trae/agent-75da1b4fd3e85fb0`，远端只有 `origin/main`）。按你的要求改用 `main`，其 HEAD 恰好就是 `e5eace3`——和你给的 v1.5 候选版提交号一致，所以基线没有偏差。

**怎么取证的**（两路交叉，不靠猜）：

1. **源码定位**：每条现象都给了文件与行号，可逐条复核。
2. **本地实跑**：`web/server`（Node，`DATA_DIR=/tmp/ct-data`，端口 3001）+ `web/client`（Vite，端口 3000），造了 1 部作品、3 章、1 张人物卡、1 张设定卡、2 条记忆，用无头 Chromium 登录后逐页截图。截图在 `ux-review/shots/`。

**明确未验证的**（报告里不据此下结论）：

- **AI 生成链路**：本机没有 DeepSeek key、没有记忆 sidecar（openviking），所以"生成整章"、"记忆召回事件（SSE `memory`）"、"事实抽取"没有跑通，相关判断只基于源码契约。
- **移动端抽屉布局**：只做了代码审查，没有真机/窄屏截图。
- **导出的真实下载**：弹窗已验证，实际文件没下载。
- **告警文案的线上可达性**：顶栏「手册」指向外部站点，未验证其可访问性。

---

## A. 对照表（原则 → 现象 → 判定 → 优先级 → 改动范围）

优先级口径：**P0** = 用户每次写作都会撞上、且违背原则最明显；**P1** = 明显增加理解成本或有误操作风险；**P2** = 打磨项。

### 原则 1：系统能判断的，不留给用户

| # | 现象（页面 / 控件 / 位置） | 判定 | 优先级 | 建议改动范围 |
|---|---|---|---|---|
| A1 | 左栏「记忆」面板把系统内部记录整块交给作者：3 个筛选（全部作用域/全部状态/按章节）+ 手动新增行 + 删除选中/清理失效 + 「AI 自动记忆（本作品）」列表 + 已剔除筛选 + 建议清理弹窗。见截图 [03-memory-panel.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/03-memory-panel.png)、[MemoryManagePanel.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/MemoryManagePanel.jsx#L390-L711) | **删** | **P0** | 前端：PanelNav + Workspace 挂载 + 整个面板组件（714 行） |
| A2 | 每条消息下方都有「记入记忆」按钮（用户消息、AI 消息各一个）。见 [MessageList.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/MessageList.jsx#L31-L64) 与两处渲染 [L188](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/MessageList.jsx#L188)、[L296](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/MessageList.jsx#L296)；写入口在 [Sidebar.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/Sidebar.jsx#L2139-L2176) | **删** | **P0** | 前端两条渲染 + 一个回调 + 一个按钮组件 |
| A3 | 导出弹窗要作者自己发现"3 章未检查 → 0 章可导出"，再自己勾「包含草稿」才能导出。系统明明知道全部章节都没检查。见截图 [05-export-dialog.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/05-export-dialog.png)、[ExportDialog.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/ExportDialog.jsx#L127-L180)、[exportChecklist.js](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/exportChecklist.js#L62-L85) | **自动** | **P0** | 前端：默认值改为按可导出章节数自适应，按钮文案随状态变 |
| A4 | 情节卡的「待同步」要作者逐张点「重新同步」才知道该怎么处理。 [PlotCardPanel.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/PlotCardPanel.jsx#L427-L429) | **自动** | P1 | 前端：保存后自动 resync；失败才给按钮 |
| A5 | 素材库「待确认」靠作者批量点头（有出处的条目默认待确认）。 [Materials.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/pages/Materials.jsx#L312) | **自动**（有出处自动入库，只留高风险） | P2 | 前端交互 + 后端确认策略 |
| A6 | 章节摘要是后台自动排的（保存即排，见 [chapters.js](file:///workspace/CuriosityTrail-895s9q1v/web/server/routes/chapters.js#L315-L321)），但章节「⋯」里仍留「生成摘要 / 重新生成摘要」入口，无摘要时等于让作者手动补跑。 [WorkTree.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/WorkTree.jsx#L255) | **保留（降级）** | P2 | 前端：仅当自动失败时出现，文案改「重试生成摘要」 |

### 原则 2：此刻没用的，就不出现

| # | 现象 | 判定 | 优先级 | 范围 |
|---|---|---|---|---|
| B1 | 记忆面板在**零数据**状态下也满屏控件：3 个筛选、"1 条"计数、删除选中、清理失效、已剔除勾选、剔除选中、帮我找出明显没用的。见截图 [03-memory-panel.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/03-memory-panel.png) | **删**（随 A1 整体下线） | **P0** | 同 A1 |
| B2 | 设置页「数据与备份」里，普通作者也能看到「长期记忆：服务状态/已建索引 0 块/待处理/失败/合计 + 刷新状态 + 重建索引」。见截图 [07-settings-memory.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/07-settings-memory.png)、[SettingsPage.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/pages/SettingsPage.jsx#L411-L466) | **藏**（改为管理员/诊断可见） | P1 | 前端：包一层 `isAdmin` |
| B3 | 统计页零数据时仍显示「按日/按周/按月/按年」切换与 4 张 0 值卡片。见截图 [08-stats-empty.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/08-stats-empty.png)、[Stats.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/pages/Stats.jsx#L29-L32) | **藏** | P2 | 前端：无数据时不出切换器 |
| B4 | 素材库空态下 5 个筛选（全部/有出处/查不到/待确认/已撤回）仍在。见截图 [09-materials-empty.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/09-materials-empty.png)、[Materials.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/pages/Materials.jsx#L445-L449) | **藏** | P2 | 前端：空态只留一句话 + 一个入口 |
| B5 | 左栏 5 个面板里，「记忆」与作者要写的小说无关；收起态图标栏还会多一个数据库图标。 [PanelNav.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/PanelNav.jsx#L28-L34)、[Workspace.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/pages/Workspace.jsx#L443-L457) | **删** | **P0** | 同 A1 |

### 原则 3：能替人做的，就直接做

| # | 现象 | 判定 | 优先级 | 范围 |
|---|---|---|---|---|
| C1 | 记忆的"整理"全压在人身上：「清理失效」（[MemoryManagePanel.jsx L242-L259](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/MemoryManagePanel.jsx#L242-L259)）、「帮我找出明显没用的」（[L322-L378](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/MemoryManagePanel.jsx#L322-L378)）、逐块「剔除」 | **自动** | **P0** | 后端：把三个已有接口改为后台任务（见 C 章） |
| C2 | 卡片提案（人物/设定/情节/灵感）需要逐条确认后才写入，角标一直挂着。 [usePendingProposals.js](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/usePendingProposals.js#L13-L51) | **自动（低风险自动写入，高风险才问）** | P1 | 前端交互 + 后端提案分级 |
| C3 | 「重新同步」情节卡（同 A4） | **自动** | P1 | 同上 |
| C4 | **通过项**：写作时不再让作者调"要不要用记忆"，`useMemory = true` 写死；模型/温度/质量档也已从作者视野撤走。 [Sidebar.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/Sidebar.jsx#L146-L147)、[SettingsPage.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/pages/SettingsPage.jsx#L29-L32) | 保留 | — | 不改 |
| C5 | **通过项**：章节摘要保存即自动排（[chapters.js L315-L321](file:///workspace/CuriosityTrail-895s9q1v/web/server/routes/chapters.js#L315-L321)、[ChapterRecap.jsx L108-L112](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Editor/ChapterRecap.jsx#L108-L112) 明确告诉作者"写完上一章会自动生成"） | 保留 | — | 不改 |

### 原则 4：同一件事，处处一样

| # | 现象 | 判定 | 优先级 | 范围 |
|---|---|---|---|---|
| D1 | 「AI 记得什么」用三套说法讲三遍：正文顶部叫「前情 · 这次会参考 N 条」（[ChapterRecap.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Editor/ChapterRecap.jsx#L84-L128)）、输入框上方又叫「前情：这次会参考 N 条」（[RecapReference.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/RecapReference.jsx#L41-L57)）、每条回复抬头叫「本次参考了 N 条记忆」（[MemoryPanel.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/MemoryPanel.jsx#L31-L59)）。第 2 章起同一屏里至少出现两处 | **合并 / 统一** | P1 | 前端：只留输入框上方一条折叠线；正文顶部那处删掉或降为角标 |
| D2 | 「记忆」有 4 个入口：左栏面板、每条消息按钮、右栏参考面板、设置-数据。 | **合并** | **P0** | 同 A1/A2/B2 |
| D3 | 「待确认」有两种含义、两个位置：左栏卡片提案角标（人物/设定/情节/灵感），和 设置 → 历史悬疑 → 待确认（锚点/知情变化，[PendingQueue.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Pipeline/PendingQueue.jsx#L24-L31)）；顶栏设置红点又只统计后者（[App.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/App.jsx#L96-L110)） | **统一** | P1 | 前端：统一到设置一处，角标同源 |
| D4 | 左栏「灵感」＝作者自己存的便签，右栏「灵感师」＝AI 生成方向，同一个词两种东西。 [PanelNav.jsx L32](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/PanelNav.jsx#L32)、[InspirationPanel.jsx L16-L19](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/InspirationPanel.jsx#L16-L19)、[Sidebar.jsx L2533-L2541](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/Sidebar.jsx#L2533-L2541) | **统一（左栏改名「便签」）** | P2 | 前端文案 |
| D5 | 导出有两个入口（作品卡片按钮 [Works.jsx L102](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/pages/Works.jsx#L102)、章节「⋯ → 导出…」[ChapterEditor.jsx L1068-L1073](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Editor/ChapterEditor.jsx#L1068-L1073)），本身合理，但一处叫「导出」一处叫「导出…」 | **统一** | P2 | 前端文案 |

### 原则 5：按下去有回应，再按能收回

| # | 现象 | 判定 | 优先级 | 范围 |
|---|---|---|---|---|
| E1 | **通过项**：AI 改写「应用到正文」后有「撤销」；行内改写有「还原原文 / 再来一次 / 用新版」。 [ActionCard.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/ActionCard.jsx#L366-L379)、[ChapterEditor.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Editor/ChapterEditor.jsx#L1239-L1279) | 保留 | — | 不改 |
| E2 | **通过项**：生成中断有续跑卡，半截稿不会静默丢。 [Sidebar.jsx L2470-L2478](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/Sidebar.jsx#L2470-L2478) | 保留 | — | 不改 |
| E3 | 「剔除记忆」可撤销，且写入服务端排除表（刷新后不会回来）。 [MemoryPanel.jsx L72-L86](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/MemoryPanel.jsx#L72-L86)、[Sidebar.jsx L1349-L1433](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/Sidebar.jsx#L1349-L1433) | **保留（并升级为唯一纠错入口）** | **P0** | 见 C 章 |
| E4 | 「删除台账」不可撤销、又说"≠ AI 不再引用"，和「剔除」语义相反，作者必须读完提示才不点错。 [MemoryManagePanel.jsx L22-L32](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/MemoryManagePanel.jsx#L22-L32)、[L206-L239](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/MemoryManagePanel.jsx#L206-L239)、[L467-L469](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/MemoryManagePanel.jsx#L467-L469) | **删** | **P0** | 同 A1 |
| E5 | **通过项**：保存失败有「保存失败」状态字 + 一条可关闭提示，不弹窗打断。 [ChapterEditor.jsx L74-L80](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Editor/ChapterEditor.jsx#L74-L80)、[workspace.jsx L303-L309](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/store/workspace.jsx#L303-L309) | 保留 | — | 不改 |

### 原则 6：不打断人手上的事

| # | 现象 | 判定 | 优先级 | 范围 |
|---|---|---|---|---|
| F1 | 退出专注模式时会弹「AI 有 N 条建议还没处理 / 去看看」。 [Workspace.jsx L88-L106](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/pages/Workspace.jsx#L88-L106) | **加反馈（不弹）**：改成右栏角标 | P2 | 前端：去掉 toast，改角标 |
| F2 | **通过项**：规则检查只在章节行点一个小圆点，不铺面板、不写会话历史。 [Workspace.jsx L208-L252](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/pages/Workspace.jsx#L208-L252)、[WorkTree.jsx L233-L248](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/WorkTree.jsx#L233-L248) | 保留 | — | 不改 |
| F3 | **通过项**：整章再生成前弹「覆盖 / 接着往下写」，防丢稿。 [Sidebar.jsx L2693-L2725](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/Sidebar.jsx#L2693-L2725) | 保留 | — | 不改 |
| F4 | 手动生成章节摘要时用阻塞式 `message.loading`，作者只能等。 [WorkTree.jsx L257-L270](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/WorkTree.jsx#L257-L270) | **自动** | P2 | 前端：转后台 + 完成后再刷新 |

### 原则 7：常用的好做，会丢东西的难误碰

| # | 现象 | 判定 | 优先级 | 范围 |
|---|---|---|---|---|
| G1 | 作品行的「更多操作」菜单里**只有一项**「删除作品」，而且点开即红色 danger。这是左栏最容易误触的一处。 [WorkTree.jsx L141-L158](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/WorkTree.jsx#L141-L158)、截图 [02-workspace-core.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/02-workspace-core.png) | **藏**（移入设置/作品页；行内只留"打开"） | P1 | 前端 |
| G2 | 记忆面板一屏内并列三个删除类按钮：「删除选中」「清理失效」「剔除选中」，且删除不可撤销。 [MemoryManagePanel.jsx L443-L465](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/MemoryManagePanel.jsx#L443-L465)、[L531-L551](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/MemoryManagePanel.jsx#L531-L551) | **删** | **P0** | 同 A1 |
| G3 | **通过项**：删章节、删作品都有确认框和"无法恢复"说明。 [WorkTree.jsx L186-L213](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/WorkTree.jsx#L186-L213)、[L80-L99](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/WorkTree.jsx#L80-L99) | 保留 | — | 不改 |
| G4 | 章节「⋯」把「生成摘要 / 重命名 / 删除」平铺在同一列，删除项没有任何分隔。 [WorkTree.jsx L249-L303](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/WorkTree.jsx#L249-L303) | **藏**（加分隔线，删除单独一组） | P2 | 前端：加 divider |

### 原则 8：界面自己说明自己

| # | 现象 | 判定 | 优先级 | 范围 |
|---|---|---|---|---|
| H1 | 设置页对作者说「已建索引 0 块 / 待处理 / 失败 / 合计」「重建索引」。作者不知道"块/索引"是什么，也不知道自己该不该点。见截图 [07-settings-memory.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/07-settings-memory.png) | **藏 + 改文案** | P1 | 同 B2 |
| H2 | 记忆面板靠注释级别的解释才能用：「删台账 ≠ AI 不再引用」「作用域」「剔除 / 删除」「来源已删除」「孤儿块」。截图 [03-memory-panel.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/03-memory-panel.png)、[MemoryManagePanel.jsx L49-L65](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/MemoryManagePanel.jsx#L49-L65) | **删** | **P0** | 同 A1 |
| H3 | 记忆条目上显示「语义相似度 87%，title 是"语义相似度"」。 [MemoryPanel.jsx L67-L71](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/MemoryPanel.jsx#L67-L71) | **删**（对作者没有行动价值） | P1 | 前端一行 |
| H4 | 导出弹窗说「未检查」「已排除 3 章未检查」，但没说"检查"是什么、怎么检查。截图 [05-export-dialog.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/05-export-dialog.png) | **自动 + 加说明** | P1 | 同 A3 |
| H5 | **通过项**：多数空态能说明下一步（如「直接说需求，或点上面的建议开始」[MessageList.jsx L124](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/MessageList.jsx#L124)、「这本书还没有章节 / 新建第一章」[ChapterEditor.jsx L948-L957](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Editor/ChapterEditor.jsx#L948-L957)） | 保留 | — | 不改 |

---

## B. 三份清单

### B-1 该删的

| # | 删什么 | 位置 | 影响 |
|---|---|---|---|
| 1 | 左栏「记忆」面板入口（含收起态图标栏里的第 5 个图标） | [PanelNav.jsx L28-L34](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/PanelNav.jsx#L28-L34)、[Workspace.jsx L57](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/pages/Workspace.jsx#L57)、[L273](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/pages/Workspace.jsx#L273) | 左栏剩 4 个面板 |
| 2 | 记忆面板组件本体（筛选 / 手动新增 / 台账 / 自动记忆块 / 建议清理，共 714 行） | [MemoryManagePanel.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/MemoryManagePanel.jsx) | 少 7 个控件、4 个筛选、3 个删除类按钮 |
| 3 | 每条消息下的「记入记忆 / 已记入记忆」 | [MessageList.jsx L31-L64](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/MessageList.jsx#L31-L64)、[L188](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/MessageList.jsx#L188)、[L296](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/MessageList.jsx#L296)、[Sidebar.jsx L2139-L2176](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/Sidebar.jsx#L2139-L2176) | 每条消息少一个按钮 |
| 4 | 记忆条目上的「语义相似度 %」 | [MemoryPanel.jsx L67-L71](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/MemoryPanel.jsx#L67-L71) | 少一处内部指标 |
| 5 | 「已剔除」筛选开关（作者不需要回看剔除历史，撤销只发生在当场） | [MemoryManagePanel.jsx L523-L530](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/MemoryManagePanel.jsx#L523-L530) | 随面板删除 |
| 6 | 普通作者可见的「长期记忆」数据维护卡 | [SettingsPage.jsx L411-L466](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/pages/SettingsPage.jsx#L411-L466) | 设置页少一块内部诊断 |
| 7 | 左栏「我的作品」行内的「更多操作」菜单（只剩"删除作品"，纯误触风险） | [WorkTree.jsx L141-L158](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/WorkTree.jsx#L141-L158) | 删除入口移到作品页 |
| 8 | 退出专注模式时的「AI 有 N 条建议还没处理」toast | [Workspace.jsx L88-L106](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/pages/Workspace.jsx#L88-L106) | 改角标 |

> 说明：`POST /api/ai/messages/:id/remember` 这个后端接口先**保留一个版本周期**再评估下线，避免旧前端缓存或第三方脚本报错。

### B-2 该自动的

| # | 谁来做 | 现状 | 改成 |
|---|---|---|---|
| 1 | 对话轮次入记忆 | **已自动**：每轮写原文层 [conversation.js L211-L251](file:///workspace/CuriosityTrail-895s9q1v/web/server/services/memory/conversation.js#L211-L251) | 不动，只删手动层 |
| 2 | 从对话里抽长期偏好/事实 | **已自动**：抽取器提示词 [extractor.js L33-L55](file:///workspace/CuriosityTrail-895s9q1v/web/server/services/memory/extractor.js#L33-L55)，抽到的通用偏好自动进台账 [notes.js L365-L390](file:///workspace/CuriosityTrail-895s9q1v/web/server/services/memory/notes.js#L365-L390) | 不动 |
| 3 | 章节/人物/设定/情节卡入记忆库 | **已自动**：保存即排索引 [chapters.js L306-L313](file:///workspace/CuriosityTrail-895s9q1v/web/server/routes/chapters.js#L306-L313) | 不动 |
| 4 | 记忆整理（失效清理、孤儿块清理） | 靠人点「清理失效」 | 后台任务：作品打开时 + 每日定时，复用 [routes/memories.js L211-L282](file:///workspace/CuriosityTrail-895s9q1v/web/server/routes/memories.js#L211-L282) 与 indexer 能力 |
| 5 | 记忆"过期降权" | 无 | 后台：90 天未被召回的 `conv_raw` 块剔除（可配置、可撤销） |
| 6 | 章节摘要 | **已自动** | 删掉人工入口，只留失败重试 |
| 7 | 导出范围与草稿 | 靠人判断 | 按"可导出章节数"自适应默认值；全未检查时按钮直接写「导出全部（含未检查）」 |
| 8 | 情节卡"待同步" | 靠人点 | 保存/切换后自动 resync |
| 9 | 备份 | **已自动**（每天 3:00，7 份） | 不动 |

### B-3 该统一的

| # | 统一什么 | 现状（多处） | 统一成 |
|---|---|---|---|
| 1 | 「AI 记得什么」的呈现 | 正文顶部「前情」、输入框上方「前情」、每条回复「参考了 N 条记忆」 | 只留输入框上方一条折叠线，标题统一「前情」 |
| 2 | 「待确认」 | 左栏 4 个面板角标 + 设置→历史悬疑 | 只留设置一处，顶栏红点同源 |
| 3 | 「记忆」概念 | 记忆 / 长期记忆 / 参考 / 台账 / 记忆块 | 对作者只说「前情」，不再出现「记忆」 |
| 4 | 左栏「灵感」命名 | 左栏便签 = 灵感，右栏 AI = 灵感师 | 左栏改「便签」 |
| 5 | 删除类操作 | 有的在行内 ⋯、有的在面板按钮、有的在菜单末项 | 统一为"⋯ → 删除"，独占一组 + 确认 + 不可恢复说明 |
| 6 | 错误提示 | 大部分 `e.response?.data?.error \|\| 'xx失败'`，少数只有一句「xx获取失败」 | 统一「发生了什么 + 下一步」两段式（如「记忆状态获取失败，可点刷新重试」） |
| 7 | 导出入口文案 | 「导出」/「导出…」 | 统一「导出」 |

---

## C. 「记」专项：左栏入口去掉后，记忆怎么自己转

### C-1 先确认一件事：记忆的"记"其实已经是自动的

这一点审查里查证得很清楚，也是敢删的前提：

- **写**：每轮对话自动写原文层 + 后台抽事实（[conversation.js](file:///workspace/CuriosityTrail-895s9q1v/web/server/services/memory/conversation.js#L211-L251)）；抽到的通用偏好自动写进台账（[notes.js L365-L390](file:///workspace/CuriosityTrail-895s9q1v/web/server/services/memory/notes.js#L365-L390)）；章节/人物卡/设定卡/情节卡保存即入索引（[chapters.js L306-L313](file:///workspace/CuriosityTrail-895s9q1v/web/server/routes/chapters.js#L306-L313)）。
- **读**：通用偏好与来源记忆按作用域确定性注入（[context.js L1199-L1222](file:///workspace/CuriosityTrail-895s9q1v/web/server/services/context.js#L1199-L1222)、[notes.js L564-L611](file:///workspace/CuriosityTrail-895s9q1v/web/server/services/memory/notes.js#L564-L611)）；其余靠语义召回（[retriever.js L42-L49](file:///workspace/CuriosityTrail-895s9q1v/web/server/services/memory/retriever.js#L42-L49)）。
- **删**：剔除有排除表、删除有墓碑（[routes/memories.js L128-L168](file:///workspace/CuriosityTrail-895s9q1v/web/server/routes/memories.js#L128-L168)、[notes.js L215-L223](file:///workspace/CuriosityTrail-895s9q1v/web/server/services/memory/notes.js#L215-L223)），删掉的内容不会被抽取器再写回来。

也就是说：**现在这套「记」只多提供了一件事——让作者亲手划一条"必须记住"的线。** 而作者在对话里明确说"以后都别用现代词"时，抽取器本来就会把它落成通用偏好（提示词第 38-39 行专门交代了这类例子）。所以这层手动 UI 的收益远小于它的成本。

### C-2 去掉入口后，记忆怎么自动整理（三层，逐层落地）

**写入侧：全自动，不再有按钮**
- 沿用现有每轮抽取，不改协议。
- 新增一条规则（后端，小改动）：抽取器识别"纠正型表达"——「别再…」「不是X，是Y」「这条记错了」——落 `kind=correction`，同批写入时把被否定的旧条目置 `invalid`（复用现有 `status/invalid_reason` 字段，不新建表）。

**整理侧：新增一个轻量后台任务（这是本次唯一"新增能力"）**
- 触发点：打开作品时一次 + 每日定时一次（与现有 03:00 备份错开）。
- 动作（全部复用现成接口，不写新 SQL 逻辑）：
  1. `cleanupInvalid` —— 来源已删/正文已空的记忆自动清掉（现在要人点「清理失效」）；
  2. `cleanupOrphans` —— 来源不存在的块自动清掉（现在要人点）；
  3. 覆盖失效 —— 同一作用域下被新事实否定的旧条目置 `invalid`（依赖上面的 correction 规则）；
  4. 过期降权 —— `conv_raw` 类块超过 90 天且从未被召回，写排除表（可撤销）。这一条**可先不做**，看实际召回质量再定。
- 每次都写一条结构化日志（作品、清理条数、耗时），便于验收和排查。

**读取侧：不变，但披露方式压缩**
- 注入与召回逻辑不动。
- 右栏每条回复保留一行「本次参考了 N 条前情」，默认折叠；展开是清单 + 一个纠正按钮（见 C-3）。

### C-3 用户怎么纠正记错的记忆（最小入口，不再造一套管理界面）

三个入口，主推第一个：

1. **右栏"当场纠正"（唯一常驻入口，已有雏形）**
   每条回复上方那行「本次参考了 N 条前情」展开后，每条后面一个按钮，文案从「剔除」改成 **「这条记得不对」**（[MemoryPanel.jsx L72-L86](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/MemoryPanel.jsx#L72-L86)）。
   - 点一下：立即从本次参考里消失 + 写排除表（永久、可撤销），并给一条「已不再使用，点此撤销」。
   - 为什么选这里：记忆只有"被用到"的时候才会被发现用错，纠正动作天然属于上下文，不需要一个"记忆管理"页面。
2. **对话里直接说**
   「以后别写这种比喻」「这个设定记错了，港口冬天不封」——由 C-2 的 correction 规则接管，不产生任何 UI。
3. **什么都不做**
   记忆过期自动降权、来源失效自动清理，作者不管也不会越攒越脏。

**明确不做**：不做记忆列表页、不做记忆搜索、不做"记忆健康度"面板、不让作者选"记忆开关"。这正是本次审查要收敛的方向。

### C-4 旧数据怎么处理（已存在的 `memories` / `memory_chunks` / `memory_exclusions`）

原则：**不迁移、不删除、不重写，原样继续生效。**

- 表结构不动，注入与召回继续读同一批表，所以老账号升级后行为不变（只是少了个界面）。
- 作者当年手动记的条目 `origin='manual'` 里、作用域为 `general` 的，仍然每次生成都注入（[notes.js L568](file:///workspace/CuriosityTrail-895s9q1v/web/server/services/memory/notes.js#L568)）——那是作者明确要求记住的东西，不能因为界面下线就失效。
- 已有的墓碑/排除记录继续拦住"删了又被抽回来"（[notes.js L215-L223](file:///workspace/CuriosityTrail-895s9q1v/web/server/services/memory/notes.js#L215-L223)）。
- 旧的手动「作品级」记忆其实很难产生（接口要求必须带来源，见 [notes.js L468-L493](file:///workspace/CuriosityTrail-895s9q1v/web/server/services/memory/notes.js#L468-L493)），本次实跑也复现了：面板选「作品」再点「记住」，返回 `专用记忆必须记录来源`。**这本身是现存 bug**（面板提供的选项后端不认），删面板正好一并消失；如果面板不删，这个 bug 必须单独修。
- 可选的一次性动作（**需要你拍板，我不擅自决定**）：
  - 方案 A：什么都不做（推荐，最安全）；
  - 方案 B：上线后跑一次"清理失效来源"，等价于作者原来点一次「清理失效」，只清 `status='invalid'` 的行，不碰有效记忆，跑完记日志。
- **回滚方式**：PanelNav 加回一项、Workspace 加回一个挂载即可恢复面板，数据全程没动，所以随时可退。

### C-5 改动清单（给前端 / 后端 / 测试）

**前端（净减约 750 行）**
1. [PanelNav.jsx L28-L34](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/PanelNav.jsx#L28-L34)：删 `memories` 项（收起态图标栏自动少一个）。
2. [Workspace.jsx L57](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/pages/Workspace.jsx#L57)、[L273](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/pages/Workspace.jsx#L273)：删 `memories` key 与挂载。
3. 删 `components/Sidebar/MemoryManagePanel.jsx`；[memoryList.js](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Sidebar/memoryList.js) 里只保留 `mapError`（右栏还在用），其余面板专用函数一并删。
4. [MessageList.jsx L31-L64 / L188 / L296](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/MessageList.jsx#L31-L64)：删按钮与两处渲染；[Sidebar.jsx L2139-L2176](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/Sidebar.jsx#L2139-L2176)：删 `rememberMessage` 与传参。
5. [MemoryPanel.jsx](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/components/Assistant/MemoryPanel.jsx)：删相似度（L67-71）；「剔除」→「这条记得不对」；标题「本次参考了 N 条记忆」→「本次参考了 N 条前情」。
6. [SettingsPage.jsx L411-L466](file:///workspace/CuriosityTrail-895s9q1v/web/client/src/pages/SettingsPage.jsx#L411-L466)：整卡包 `isAdmin`。

**后端（都是复用，量不大）**
1. 新增「记忆整理」定时/触发任务，内部依次调 `notes.cleanupInvalid`、`indexer.cleanupOrphans`。
2. 抽取器加 correction 识别 + 旧条目置 `invalid`。
3. `POST /api/ai/messages/:id/remember` 暂留；前端不再调用。

**测试（必须有，否则删完没人拦）**
1. `web/client/test/memoryList.test.js`：随面板删减用例。
2. `web/e2e/specs/memory.spec.js`：左栏 4 条用例（`L225/L257/L312/L338`）删除或改写成右栏纠正用例；右栏 2 条（`L137/L197`）保留。
3. `web/e2e/specs/panels.spec.js L12`、`leftbar-layout.spec.js L12`：`PANEL_LABELS` 去掉「记忆」。
4. **新增确定性检查**（按团队规则：同一个错第二次就变成检查）：
   - E2E 断言写作页左栏恰好 4 个面板；
   - E2E 断言写作页可见文本中不出现 `台账|作用域|索引|记忆块|语义相似度` 等内部词。

### C-6 验收判据（可判定，不靠"看着差不多"）

| # | 判据 | 怎么验 |
|---|---|---|
| 1 | 写作页左栏只剩人物/设定/情节/灵感 4 个图标，DOM 内无「记忆」tab | E2E + 截图 |
| 2 | 写作页文本 grep 内部词 = 0 命中 | 自动化断言 |
| 3 | 任意消息下不存在「记入记忆」按钮 | E2E |
| 4 | 在对话里说「以后别用现代词」后，下一轮生成的上下文里出现这条偏好（`meta.memoryNotes ≥ 1`），全程零点击 | 后端单测（伪造抽取结果） |
| 5 | 右栏点「这条记得不对」→ 该条立即消失 → 刷新后仍不出现 → 可撤销 | E2E（改写现有剔除用例） |
| 6 | 老数据升级后：memories / memory_chunks 计数前后一致，注入仍生效，页面无报错 | 用本次造的库（2 条 memories）对比 SQL 计数 |

### C-7 风险与取舍（如实列出）

| 风险 | 影响 | 缓解 |
|---|---|---|
| 失去"作者划重点"的强保证 | 模型漏抽时，作者觉得重要的话没被记住 | 保留规则兜底（`classify` 已有正则）；作者当场纠正即可；把 `conv_manual` 权重（1.2，最高）让给"对话里明确说记住"的自动识别 |
| 很久以前记错的东西没有入口翻出来 | 只能靠它在某次回复里被引用时纠正 | 接受这个取舍（用户明确要求不再手动管理）；若要保险，只在设置里留一个只读计数，不列条目 |
| 删面板减少一处 E2E 覆盖 | 记忆回归风险上升 | 用 C-6 的确定性检查补，不允许只删不补 |
| 整理任务误删 | 作者觉得"AI 忘事" | 只清 `invalid` 与"来源不存在"两类，不做"低分即删"；一切剔除可撤销 |

---

## D. 一页结论：最该先改的 5 件事（按用户感知排序）

1. **左栏「记忆」整块拿掉**（P0）
   这是用户原话点名的东西，也是本次审查里最集中的一处：一屏 7 个控件、4 个筛选、2 套账本、3 个删除按钮，全都要求作者理解"台账 / 作用域 / 剔除 vs 删除"。删掉它，写作页左栏回到 4 个和小说有关的入口。

2. **每条消息的「记入记忆」也拿掉，纠正只剩一个入口**（P0）
   记忆的写入本来就自动，这个按钮只是让作者重复劳动；纠正收敛到右栏「这条记得不对」——记忆被用错的那一刻才出现，别的时候不占任何地方。

3. **导出别让人猜**（P0）
   现在全站章节都没检查时，弹窗默认给出 0 章，主按钮是灰的「没有可导出的章节」，作者得自己发现要勾「包含草稿」。改成：可导出数为 0 时默认带上未检查章节，按钮直接写「导出全部（含未检查）」，并说明"未检查"意味着什么。

4. **「AI 记得什么」三处讲一遍 → 只留一处**（P1）
   正文顶部「前情」、输入框上方「前情」、每条回复「参考了 N 条记忆」，同一屏最多出现两次。统一到输入框上方一条折叠线，标题统一叫「前情」，其余两处去掉。

5. **设置页把「索引 / 块 / 重建索引」从作者视野移走**（P1）
   作者不需要知道索引健不健康。改成仅管理员可见，或者并进开发者诊断；普通作者打开"数据与备份"只看到备份。

**这是一份只出结论的报告：没有改任何代码、没有部署、没有动 `data/`**（实跑数据在 `/tmp/ct-data`）。以上 5 件事如果要排期，建议 1+2 作为一件事做（同一处入口、同一套测试），3 独立成一个小任务，4+5 合并成一个"文案与可见性"的清理任务。

---

### 附：本次审查的产物

- 报告：[全站UX原则审查-v1.5-e5eace3.md](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/全站UX原则审查-v1.5-e5eace3.md)
- 截图（11 张，`ux-review/shots/`）：
  - [01-login.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/01-login.png) 登录页
  - [02-workspace-core.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/02-workspace-core.png) 写作核心页
  - [03-memory-panel.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/03-memory-panel.png) 左栏「记忆」面板（本次重点证据）
  - [04-characters-panel.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/04-characters-panel.png) 人物面板
  - [05-export-dialog.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/05-export-dialog.png) 导出前检查
  - [06-settings-work.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/06-settings-work.png) 设置 · 作品
  - [07-settings-memory.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/07-settings-memory.png) 设置 · 长期记忆（内部术语）
  - [08-stats-empty.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/08-stats-empty.png) 统计空态
  - [09-materials-empty.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/09-materials-empty.png) 素材库空态
  - [10-style.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/10-style.png) 文风
  - [11-works-list.png](computer:///workspace/CuriosityTrail-895s9q1v/ux-review/shots/11-works-list.png) 作品列表

> 说明：`ux-review/` 是验收产物目录，按仓库约定**不提交**（当前为未跟踪状态 `?? ux-review/`），交付后可直接删除。
