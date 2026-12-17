# 设置页收编方案：把执行细节交给 agent

> 日期：2026-12-11
> 性质：产品方案，不改代码
> 范围：`web/client/src/pages/SettingsPage.jsx` 的全部设置项，以及写前规划、写后自审、素材准备、灵感、长期记忆、范文锚点
> 结论口径：作者意图留给人，执行细节交给 agent；可删的开关直接删，不换成另一种形式的开关

---

## 0. 结论先行

1. **设置页从 7 个分区收成 2 个作者分区 + 1 个管理员分区**：`作品`、`工作记录`、`数据与备份`。文风偏好继续留在独立的「文风」页，不搬进设置。
2. **删掉 20 多个开关和数字输入**。保留的唯一写作数字是**全书目标字数**；单章字数、段落长度、对白比例、短句比例、各类密度全部由编排 agent 从「目标字数 + 题材 + 文风卡 + 已通过章节实测值」推导。
3. **新增 2 个内部 agent，不占角色 Tab**：
   - **编排 agent**：开写前决定本章篇幅、拍数、对白目标、形态严格度、是否触发关键抉择暂停；章节通过后提炼可复用的编排骨架。
   - **守门 agent**：写后决定要不要自审、改几轮、哪些问题必须改、数量/日期冲突怎么处理。
   现有**资料员**承接素材缺口，现有**灵感师**承接灵感方向，不新增用户可见角色。
4. **模型分工：日常全走 `deepseek-flash`，只在三类情况升级 `deepseek-v4-pro`**：跨段事实矛盾、数量/日期仲裁、两轮后仍未解决。这样保住质量上限，又不让每章都付 Pro 的成本。
5. **决定以「一行话」出现在现有结果卡，不弹窗、不打断**；作者不同意时只提供「这条判断不对」反馈，不恢复开关。所有决定写入「工作记录」。
6. **范文锚点：撤掉入口**。现状并不是「需要用户维护范文」——它内置一份 `sample.md`，作者只能开/关，既不能换成自己的范文，也没有可度量收益。目标态改为从作者自己通过自审、改动小的章节里自动提炼编排骨架（P5，可先关闭）。

---

## 1. 判断标准：什么留给人，什么交给 agent

| 类型 | 定义 | 典型项 | 判断依据 |
|---|---|---|---|
| 必须由作者定 | 无法从文本或数据推断、误判代价高的价值判断 | 写什么（题材、简介、大纲）、给谁看（目标读者/调性）、写多长（全书目标字数）、什么味道（文风卡） | 这些是作者的创作意图，模型只能猜；猜错会让整部作品方向跑偏，且作者无法用一句话纠正 |
| 该由 agent 自动定 | 可从已有数据推导、可回滚、可通过结果反馈校正的参数 | 改几轮、判定严格度、规则开关、数量/日期冲突处理、是否自审、单章字数、段落/对白阈值 | 作者感知的是结果，不是阈值；这些参数有明确的安全默认值，且可以通过「这条判断不对」快速纠正 |
| 可以直接删掉 | 开关的两个状态没有信息增益，或其中一态本就不该存在 | 「改不到合格也照常交付」「允许修改我自己写的段落」、逐条规则开关、所有数字输入 | 恒真的东西不需要开关；恒假的东西也不该给入口；逐条规则是内部实现，不是作者概念 |

补充两条硬标准：

- **可逆性**：agent 误判后，作者能否用一句话纠正？能，才交给 agent。
- **观测性**：这个决定能不能写进结果卡或工作记录？不能，就不做自动决策。

---

## 2. 现状盘点：设置页全部设置项

以下按设置页 Tab 顺序逐项列出。默认值以代码为准，不按文案猜。

### 2.1 作品

| # | 设置项 | 现在控制什么 | 默认 | 代码位置 |
|---|---|---|---|---|
| 1 | 书名 | 作品标题，进入上下文 | 必填 | `SettingsPage.jsx:246-260`、`WorkInfoPanel.jsx:88-124` |
| 2 | 题材 | 给 AI 的方向词，自由文本 | 空 | `WorkInfoPanel.jsx:92-94` |
| 3 | 简介 | 每次写作都会看到的软约束 | 空 | `WorkInfoPanel.jsx:95-100` |
| 4 | 大纲 | 章节规划依据；超 4000 字截断 | 空 | `WorkInfoPanel.jsx:101-106`、`context.js` 的 `OUTLINE_LIMIT` |
| 5 | 目标字数 | 进度完成度；**目前不参与写作链路** | 0 | `WorkInfoPanel.jsx:107-113`、`bookProgress.js:171` |
| 6 | 进度 | 只读的完成度展示 | — | `ProgressPanel.jsx` |

### 2.2 写作质量

| # | 设置项 | 现在控制什么 | 默认 | 代码位置 |
|---|---|---|---|---|
| 7 | 写完自动自审并修改 | 写手产出正文后是否跑自审 | 开 | `qualityConfig.js:17`、`ai.js:3758-3785` |
| 8 | 最多改几轮 | 自审返工上限 1–3 轮 | 2 轮 | `qualityConfig.js:18`、`ai.js:3791` |
| 9 | 判定严格度 | `warn` 级问题是否也触发改写 | 标准 | `qualityConfig.js:19`、`ai.js:3792-3795` |
| 10 | 数量和日期对不上也必须改 | 把 `quantityDate` 的提醒提升为必须改 | 关 | `qualityConfig.js:37`、`ai.js:3860-3868` |
| 11–22 | 12 条规则开关 | 关掉哪类问题不再报告 | 全开 | `qualityConfig.js:20-33`、`SettingsPage.jsx:454-467` |
| 23 | 允许修改我自己写的段落 | 自审改写是否能动作者旧正文 | 关 | `qualityConfig.js:34`、`ai.js:3963-4053` |
| 24 | 改不到合格也照常交付 | 自审未通过时是否仍然交付正文 | 开 | `qualityConfig.js:35`、`ai.js` 的交付分支 |
| 25 | 质量趋势 | 通过率、累计次数、高频问题、最近各章 | 只读 | `qualityTrends.js`、`SettingsPage.jsx:511-676` |
| 26 | 不再报告 / 恢复报告 | 按规则或单条免报，随时撤回 | — | `quality_feedback` 表、`SettingsPage.jsx:631-672` |

12 条规则分别是：`singleEvent`、`beatDelta`、`infoEscalation`、`evidenceCarry`、`emotionAction`、`dialogueDelta`、`concreteness`、`chapterHook`、`setupPayoff`、`factContinuity`、`quantityDate`、`factAnchor`（`qualityConfig.js:40-53`）。

### 2.3 写法

| # | 设置项 | 现在控制什么 | 默认 | 代码位置 |
|---|---|---|---|---|
| 27 | 按这些写法标准检查正文 `enforceShape` | 形态检查与形态驱动重写的总开关 | 开 | `writingConfig.js:49`、`shapeProfile.js:157` |
| 28 | 章节字数上限按验收标准卡 `strictLengthCap` | 交付上限用验收线的 1.2 倍，还是旧的 7000 兜底 | 开 | `writingConfig.js:50`、`deriveTargets` |
| 29 | 全章大概写多少字 `chapterWords` | 单章目标；拍目标、扩写、验收共用 | 5047 | `writingConfig.js:51` |
| 30 | 一段大概多长 `paragraphMean` | 段均字数，并等比缩放所有段落长度边界 | 112.16 | `writingConfig.js:52` |
| 31 | 单段最长多少字 `paragraphHardMax` | 超长段拆分阈值 | 320 | `writingConfig.js:53` |
| 32 | 对白至少占多少 `dialogueRatioMin` | 全章直接引语占比下限 | 14.4% | `writingConfig.js:54` |
| 33 | 对白最多占多少 `dialogueRatioMax` | 对白占比上限 | 27% | `writingConfig.js:55` |
| 34 | 短句最多占多少 `shortSentenceRatioMax` | 12 字以内句子占比上限 | 18.4% | `writingConfig.js:56` |
| 35 | 引号片段最多每千字几处 `quoteSpansPerKiloMax` | 对话式引号密度 | 12.2 | `writingConfig.js:57` |
| 36 | 比喻最多每千字几处 `imageryPerKiloMax` | 比喻密度 | 2.1 | `writingConfig.js:58` |
| 37 | 不给名字的称呼最多每千字几处 `genericRefPerKiloMax` | 泛称密度 | 1 | `writingConfig.js:59` |
| 38 | 写法标准与文风卡冲突提示 | 只提示，不自动改 | — | `findStyleConflicts`、`works.js:253-260` |

### 2.4 素材准备

严格说它不是「设置」，是一组诊断与手动动作。

| # | 项目 | 现在做什么 | 代码位置 |
|---|---|---|---|
| 39 | 作品 / 章节选择 | 选择要体检的章节 | `SettingsPage.jsx:1543-1562` |
| 40 | 素材体检 | 只读判断人物动机、设定事实、伏笔台账、上一章结束状态是否齐备 | `materials/readiness.js`、`chapters.js:239` |
| 41 | 让 agent 去补 | 手动触发缺口补齐 | `SettingsPage.jsx:1516-1529`、`chapters.js:261` |
| 42 | 回填建议确认 / 丢弃 | agent 建议写入卡片空字段，确认前不写 | `materials/fills.js` |
| 43 | 分类缺口明细 | 每条缺口的补法与状态 | `readiness.js` |

### 2.5 灵感提示

| # | 设置项 | 现在控制什么 | 默认 | 代码位置 |
|---|---|---|---|---|
| 44 | 在灵感面板显示方向提示 | 是否显示面板顶部提示块 | 开 | `inspirationPromptModel.js:20` |
| 45 | 启用维度 | 勾选哪些灵感方向 | 全部 | `inspirationPromptModel.js:21` |
| 46 | 每次最多给几条 | 所有维度合计 1–5 条 | 3 | `inspirationPromptModel.js:22` |
| 47 | 打开面板自动生成一组 | 打开即生成，不用点「换一批」 | 开 | `inspirationPromptModel.js:24` |

偏好存在 `localStorage`（`useInspirationPromptPrefs.js`），不进数据库。

### 2.6 长期记忆

| # | 设置项 | 现在控制什么 | 默认 | 代码位置 |
|---|---|---|---|---|
| 48 | 在对话中使用长期记忆 | 是否自动召回前情 | 开 | `useMemoryPref.js:14-68` |
| 49 | 服务状态 | 只读：运行中 / 未运行 | — | `routes/memory.js` |
| 50 | 索引统计 | 只读：来源数、已建索引、待处理、失败 | — | `routes/memory.js` |
| 51 | 重建索引 | 手动重建 | — | `routes/memory.js` |

偏好存在 `localStorage`，不是账号级设置。

### 2.7 范文锚点

| # | 设置项 | 现在控制什么 | 默认 | 代码位置 |
|---|---|---|---|---|
| 52 | 注入范文锚点 | 是否把内置 `sample.md` 的编排示范注入写手 | 关 | `referenceAnchor.js:98-117`、`ai.js:2067-2081` |
| 53 | 锚点状态 | 来源、篇幅、字数、确认时间、撤回时间 | — | `referenceAnchor.js:78-90` |

### 2.8 备份（管理员）

| # | 项目 | 现在做什么 | 代码位置 |
|---|---|---|---|
| 54 | 立即备份 | 手动整库备份 | `routes/export.js` |
| 55 | 下载完整备份 | 下载备份文件 | `routes/export.js` |
| 56 | 备份列表 | 只读 | `routes/export.js` |

### 2.9 不在设置页、但影响写作的配置

- 五个角色提示词、温度、模型、思考开关：`services/roles/*.js`，用户级覆盖存 `prompt_overrides` 表（`roles/index.js:16-22、31-48、121-148`）。设置页已不暴露编辑入口，但后端仍保留覆盖能力。
- 全局 provider、模型、温度、思考：`services/aiConfig.js:14-50`；设置页同样不暴露，属于部署期配置。

---

## 3. 处置结论：三类

### 3.1 必须由作者定（保留）

| 设置项 | 处置 | 依据 |
|---|---|---|
| 书名 | 保留在「作品」 | 作品的唯一标识，无法推导 |
| 题材 | 保留在「作品」 | 创作方向，误判代价高 |
| 简介 | 保留在「作品」 | 作者意图的浓缩，模型每次都要看 |
| 大纲 | 保留在「作品」 | 章节规划的依据；没有它，规划器只能猜 |
| 目标字数 | 保留，作为**唯一写作数字** | 作者对「写多长」的意图；单章字数由它推导 |
| 文风偏好 | 保留在「文风」页，不搬进设置 | 作者对「什么味道」的意图；文风卡是定性偏好，不是阈值 |
| 目标读者 | 现状没有独立字段；**本轮不新增表单项**，建议在简介里表达 | 若产品确需，只加一个自由文本，不加开关、不做校验 |
| 备份 | 保留，但只对管理员 | 运维能力，不是作者写作决策 |

### 3.2 该由 agent 自动定（删掉作者入口，内部保留）

| 设置项 | 谁来决定 | 处置 | 依据 |
|---|---|---|---|
| 是否自审 `enabled` | 守门 agent | 删掉开关，正文达到阈值就自审 | 「要不要检查」不需要作者决定；不检查才是异常 |
| 改几轮 `maxRounds` | 守门 agent | 删掉 1/2/3 选择，由问题严重度决定 0–2 轮 | 轮次是成本与质量的平衡，模型比作者更清楚这轮还剩多少问题 |
| 判定严格度 `strictness` | 守门 agent | 删掉宽松/标准/严格，改为逐条严重度策略 | 严格度是一个抽象档位，作者无法预判它对应哪些具体问题 |
| 12 条规则开关 | 守门 agent | 删掉逐条开关；规则全开，靠「不同意」反馈做作品级抑制 | 逐条规则是内部实现；作者关心的是「这条意见对不对」 |
| 数量/日期必须改 `quantityDateMustFix` | 守门 agent | 删掉开关；能证明是同一对象且互斥就改，不能证明就不改并说明 | 这是判断问题，不是偏好问题；强行统一会毁掉作者的数字 |
| 单章字数 `chapterWords` | 编排 agent | 删掉输入框，从目标字数推导 | 作者已经用目标字数表达了「写多长」；单章是分配问题 |
| 段均、单段上限 | 编排 agent | 删掉输入框，按题材/文风卡/历史章节推导 | 112.16 这类数字来自一篇范文，作者无法判断调到多少合适 |
| 对白上下限 | 编排 agent | 删掉输入框，取文风卡区间与安全默认值的交集 | 文风卡已经表达了作者的对白偏好；两套数字打架时已有「冲突让路」逻辑 |
| 短句、引号、比喻、泛称密度 | 编排 agent | 删掉输入框，保留安全默认值，按历史章节微调 | 这些是文字质感指标，作者感知的是「读起来顺不顺」，不是「每千字几处」 |
| `enforceShape`、`strictLengthCap` | 编排 agent | 删掉开关，恒定开启 | 形态检查与验收对齐是质量底线；关掉只会让交付与验收用两把尺子 |
| 灵感开关、维度、条数、自动生成 | 灵感师 | 删掉四个控件；打开面板即按当前章状态选 2–3 个维度、给 3 条 | 灵感是即时的；让作者预先配置维度，等于让他先做一次策划 |
| 长期记忆开关 | 记忆服务 | 删掉开关；服务可用即开，不可用静默降级 | 「是否回忆前情」是执行细节；但**清空记忆**作为数据控制保留 |
| 素材补齐触发 | 素材管家 | 删掉「让 agent 去补」按钮；开写前自动体检、自动补 `fix=agent` 的缺口 | 缺口就在那里，不需要作者再点一次 |
| 范文锚点开关 | 编排 agent | 删掉入口；改为从作者满意章节自动提炼骨架 | 见第 8 节 |

### 3.3 可以直接删掉（不设替代开关）

| 设置项 | 处置 | 依据 |
|---|---|---|
| 允许修改我自己写的段落 `allowEditUserText` | 删除，恒定 `false` | 作者手写/已确认的段落不应被自审静默改写；作者想改某段，用选中文字的行内改写，是显式动作 |
| 改不到合格也照常交付 `deliverOnFail` | 删除，恒定 `true` | 质量检查不能变成交付的失败点；未通过就交付并说明，是唯一合理行为 |
| 12 条规则逐条开关 | 删除（规则内部全开） | 见 3.2 |
| 写法区全部数字输入（第 29–37 项） | 删除 | 见 3.2 |
| 灵感区四个控件（第 44–47 项） | 删除 | 见 3.2 |
| 长期记忆开关（第 48 项） | 删除 | 见 3.2；保留「清空记忆」 |
| 范文锚点整个 Tab（第 52–53 项） | 删除 | 见第 8 节 |
| 素材准备整个 Tab（第 39–43 项） | 从设置页删除，入口移到章节头 | 它是某一章开写前的诊断，不是全站设置 |
| 质量趋势的指标区（第 25 项） | 作为「设置」删除；内容并入「工作记录」只读展示 | 通过率是结果，不是可调项；作者需要的是「这章怎么处理的」 |
| 备份 Tab（第 54–56 项） | 从作者设置移到管理员「数据与备份」 | 整库备份是运维动作，不是写作决策 |

### 3.4 只读、反馈与运维项

这些不是「开关」，但也要有明确归属，避免盘点漏项。

| 设置项 | 处置 | 归属 | 依据 |
|---|---|---|---|
| 进度（第 6 项） | 保留 | 「作品」页只读 | 结果展示，不是可调项 |
| 质量趋势指标（第 25 项） | 作为设置删除 | 「工作记录」只读 | 通过率是结果，不是可调项 |
| 不再报告 / 恢复报告（第 26 项） | 保留 | 结果卡「这条判断不对」+ 工作记录可撤回 | 反馈机制，不是设置开关；保留撤回是数据控制 |
| 写法与文风冲突提示（第 38 项） | 删除提示 | 由策略自动让路，必要时在结果卡说明 | 作者不需要先理解两套阈值为什么冲突 |
| 记忆服务状态（第 49 项） | 保留只读 | 「工作记录」 | 诊断信息，不是行为开关 |
| 索引统计（第 50 项） | 保留只读 | 「工作记录」 | 同上 |
| 重建索引（第 51 项） | 保留 | 「工作记录」或「数据与备份」 | 数据修复动作，不是写作偏好 |
| 立即备份 / 下载 / 列表（第 54–56 项） | 保留 | 管理员「数据与备份」 | 运维能力 |

---

## 4. 自动决策设计

### 4.1 决策总表

| 决策 | 何时 | 谁 | 模型 / 参数 | 兜底 | 作者看到什么 |
|---|---|---|---|---|---|
| D1 本章策略：单章字数、拍数、段均、对白目标、形态严格度、是否暂停 | 写手 + 具体章节，规划前读缓存；目标字数/文风卡/大纲变化时重算 | 编排 agent | `deepseek-flash`，非思考，温度 0.2，maxTokens 约 1200，1M 上下文 | 失败回落 `DEFAULT_PROFILE`，不阻塞写作 | 结果卡一行：「这章按 5,000 字排 6 拍；对白目标 18%，在你的文风卡区间内。」 |
| D2 自审轮次与是否继续改 | 写手产出正文后 | 守门 agent | 第一层 `deepseek-flash` 非思考 0.1；升级层 `deepseek-v4-pro` 思考 high 0.4 | 模型失败只跳过模型层，本地确定性结论保留 | 「第 1 轮改了 2 处，复查通过。」或「两轮后仍有 1 处，已交付，建议看第 7 段。」 |
| D3 数量/日期冲突 | 判定层发现 `quantityDate` | 守门 agent | 初判 `deepseek-flash`；只有「同一对象/同一场景」歧义时升 `deepseek-v4-pro` | 判不出就不改，只提醒 | 「前文四十人、后文四十七人，我判断不是同一队人，没有改。」 |
| D4 素材缺口与回填 | 打开章节 / 首次写作前 | 素材管家（复用资料员） | `deepseek-flash` 非思考 0.2 + 联网检索；仅「设定事实」类联网，最多 3 次 | 检索失败退回「只从作品材料整理」 | 章节头徽标：「已自动补 2 项 / 需你补 1 项」 |
| D5 灵感方向与条数 | 打开灵感面板 | 灵感师 | `deepseek-flash` 非思考 0.95 | 失败显示空态，不阻塞 | 面板内 3 条方向；不出现设置项 |
| D6 长期记忆 | 保存章节/卡片后异步 | 记忆服务 | 记忆服务的 embedding 模型，不是聊天模型 | 服务不可用静默降级 | 工作记录一行「记忆服务正常 / 未运行」 |
| D7 编排骨架 | 章节通过自审且作者保存后稳定一段时间 | 编排 agent | `deepseek-flash` 非思考 0.2 | 失败不生成，不影响下一章 | 「本章参照你第 3、5 章的编排骨架（目标—阻碍—代价）。」 |

### 4.2 模型选择理由

当前 DeepSeek 只有两个模型（`providers/deepseek.js:9-12`）：

| 模型 | 上下文 | 推理 | 成本/延迟 | 适合 | 不适合 |
|---|---|---|---|---|---|
| `deepseek-flash`（V4.1-Flash-1017） | 1M | 中 | 低 / 快 | 结构化推导、素材抽取、灵感发散、例行判定 | 跨段事实矛盾、复杂仲裁 |
| `deepseek-v4-pro`（V4-Pro-0813） | 1M | 强 | 高 / 慢 | 跨段矛盾、数量/日期仲裁、两轮未解决 | 日常每章都跑 |

四个判断点：

1. **上下文长度不是选 Pro 的理由**：两者都是 1M，整部长篇都放得下。选 Pro 的唯一理由是**推理强度**。
2. **日常用 Flash**：D1 是在一组有安全默认值的参数里做选择，不需要长链推理；D4 是照着材料摘录，忠实比聪明重要；D5 要的是发散，Flash 的高温更合适。
3. **Pro 只在守门升级层**：`factContinuity`、`factAnchor`、`quantityDate` 涉及跨段对照与「两个数字是不是同一件事」，这是 Flash 容易误判的地方。升级条件写死，不让模型自己决定要不要升级。
4. **思考模式会吃掉温度**：`deepseek.js:53-60` 明确，思考模式下 `temperature` 不生效。所以灵感师必须非思考，编排/守门升级层用思考时也不指望温度调参。

逐项理由：

| 决策 | 模型 | 推理强度需求 | 成本/延迟 | 上下文需求 | 结论 |
|---|---|---|---|---|---|
| D1 本章策略 | Flash | 低–中：在安全默认值内做选择 | 低 / 快，且按作品缓存 | 需要整部作品信息与最近章节 | Flash 足够，不升级 |
| D2 例行判定 | Flash | 低：多数规则是本地/词面判断 | 高频、必须便宜 | 单章正文 | Flash 足够 |
| D2 升级仲裁 | Pro | 高：跨段对照、因果与指代 | 低频、可接受慢 | 单章 + 设定/锚点 | 只在条件触发时用 |
| D3 数量/日期 | Flash 初判，Pro 仲裁 | 中–高：判断是否同一对象 | 低频 | 同场景上下文 | 先 Flash，歧义才 Pro |
| D4 素材 | Flash | 低：摘录与对齐，不需要推理 | 中频、可控 | 全部作品材料 + 检索摘要 | Flash + 检索足够 |
| D5 灵感 | Flash | 低：要发散不要收敛 | 低频、要快 | 单章 + 灵感速记 | Flash 高温最合适 |
| D7 骨架 | Flash | 低–中：归纳结构 | 低频、异步 | 单章正文 | Flash 足够 |

D6 不在此表：它走记忆服务的 embedding 模型，不产生生成式 token 成本。

### 4.3 各决策点的具体规则

#### D1 本章策略（编排 agent）

- **输入**：作品信息（书名、题材、简介、大纲、目标字数）、文风卡、最近 3 章的自审结果与实测形态指标、本章大纲、素材体检摘要。
- **输出**：`{ chapterWords, beatCount, paragraphMean, dialogueTarget, strictness, pauseLikely, reason }`。
- **缓存**：策略按作品缓存在 `works.policy_config`；每章规划前只读缓存，不重复调用模型。目标字数、文风卡、大纲变化，或每 5 章复评时，才重算一次。
- **推导规则**：
  - 有目标字数：`chapterWords = 目标字数 / 预估章数`，夹在 3000–8000；预估章数从大纲估算，估不出用题材常规值。
  - 无目标字数：回落到 5047（现有默认）。
  - `paragraphMean` 夹在 95–130；没有文风卡时用 112.16。
  - 对白目标取文风卡区间与 14–27 的交集；冲突时沿用现有 `relaxConfigForStyle` 的让路逻辑（`writingConfig.js:431-476`）。
  - `strictness` 不再是一个作者档位，而是逐条严重度：影响理解的连续性/事实问题为 block，文字质感类为 warn。
- **失败兜底**：任何异常都用 `DEFAULT_PROFILE`，不阻塞本轮写作。
- **不做什么**：不改作者的大纲，不改文风卡，不替作者决定剧情。

#### D2 自审轮次（守门 agent）

- **第一层**：本地确定性规则 + `deepseek-flash` 非思考判定。只把 `block` 级问题送进改写；`warn` 只展示。
- **改写**：沿用现有 `buildRevisionInstruction` 与 `applyRevisions`，每轮只动问题段落 ±30%。
- **复查**：改写后重跑判定；模型复查失败时，旧问题继续算未解决，不能假装修好。
- **升级条件**（满足任一）：
  1. 出现 `factContinuity`、`factAnchor`、`quantityDate`；
  2. 模型 findings 自相矛盾或无法定位到段落；
  3. 第 1 轮后仍有 block。
- **升级动作**：用 `deepseek-v4-pro` + thinking high 重新判定一次；只判定，不改写。
- **停止条件**：无 block、或已改 2 轮、或升级判定仍无法确认。停止后照常交付，并写一行说明。
- **删掉的作者控制**：`enabled`、`maxRounds`、`strictness`、逐条规则开关、`quantityDateMustFix`。

#### D3 数量/日期冲突（守门 agent）

- 先由确定性规则找出同一章内互斥的数字/日期。
- Flash 初判「是否同一对象、同一场景、同一计量口径」。
- 只有初判为「疑似同一对象但不确定」时，升级 Pro 仲裁。
- 能确认同一对象且互斥：改掉与上下文更不一致的一处，并在结果卡说明改了什么。
- 不能确认：**不改**，只保留 warn，并用一句话说明「我判断不是同一件事，没有改」。
- 禁止：为了「看起来一致」强行统一两个不相干的数字。

#### D4 素材缺口（素材管家）

- 开写前自动跑一次 `readiness`；只补 `fix=agent` 的缺口，`fix=author` 的只提示。
- 人物动机、伏笔台账是故事内部的事，不联网；只有「设定事实」允许联网，最多 3 个查询。
- 有出处的条目必须逐字对得上检索摘要，否则降级为「推断」或「待补」。
- 卡片空字段只提回填建议，作者确认后才写入；只填空字段，不覆盖作者写过的内容。
- 已备好的条目全部可撤；撤回后体检立刻回到缺口。

#### D5 灵感方向（灵感师）

- 根据当前章状态选维度：
  - 没有大纲 → 剧情走向；
  - 人物动机缺失 → 人物动机；
  - 连续多段没有推进 → 转折/冲突；
  - 已有素材 → 意象与细节。
- 每次给 3 条，最多 5 条；打开面板自动生成一次，不重复刷。
- 仍保留「换一批」，这是即时动作，不是设置。

#### D6 长期记忆

- 服务可用即开；召回失败静默降级，不向作者报错。
- 设置页不再有开关；「清空我的记忆索引」「重建索引」作为数据控制保留在「工作记录」或「数据与备份」。
- 不做跨设备偏好同步：记忆是数据，不是手感。

#### D7 编排骨架（替代范文锚点）

- 触发：章节通过自审，且作者保存后 7 天改动小于 10%，或作者显式标记「这章可以当范本」。
- 输入：该章正文、自审结果、作者改动量。
- 输出：3–5 条「编排动作」，每条不超过 120 字，只写「目标—阻碍—代价」「变量变化」「信息增量」「章末钩子」这类结构，不存原句。
- 注入：下一章规划时，从 2–3 个最相似的章节骨架里选 1 个，总长不超过 800 字。
- 展示：结果卡一行「本章参照你第 3、5 章的编排骨架」；作者可以「这次不用」。
- 回滚：部署期开关 `orchestrationSkeleton`，不出现在作者设置页。

### 4.4 怎么让作者看见，但不打断

**原则：决定出现在结果里，不出现在弹窗里；纠正出现在反馈里，不出现在开关里。**

1. **结果卡一行**：在现有 `qualityReview` 载荷里增加 `decision` 字段：

```js
qualityReview: {
  // ...现有字段
  decision: {
    line: '第 1 轮发现 2 处，已自动改；复查通过。',
    code: 'quality_round_1',
    model: 'deepseek-flash',
    at: '2026-12-11T10:00:00.000Z',
  },
}
```

前端在 `buildQualityView` 的 headline 下渲染这一行 12px 三级灰文字（`qualityReviewView.js:75-114`），不新增卡片、不弹窗。

2. **工作记录**：把「质量趋势」改名为「工作记录」，每行一条决定：

| 时间 | 章节 | 判断 | 结果 | 操作 |
|---|---|---|---|---|
| 12-11 10:00 | 第 7 章 | 两轮后仍有 1 处事实冲突，已交付 | 未解决 1 | 这条判断不对 |
| 12-11 09:58 | 第 7 章 | 按 5,000 字排 6 拍，对白目标 18% | 通过 | 这条判断不对 |
| 12-10 21:30 | 第 6 章 | 开写前自动补了 2 项素材 | 已备好 | 去素材库撤回 |

「这条判断不对」只写入 `quality_feedback` 或决策反馈，不恢复任何开关。连续多次不同意同类判断时，守门 agent 可以在该作品下降低该类规则的权重，但要在工作记录里说明。

3. **章节头徽标**：素材体检结果继续在章节头显示一行（`ChapterEditor.jsx:867-878`）。设置页不再重复展示。

4. **关键抉择暂停**：只在「决定」拍且 agent 判断为 critical 时出现，沿用现有 `PlanPauseCard`，给 2–3 个选项和各自后果。这是作者意图问题，必须在写前问，但不做成设置。

5. **不做的事**：
   - 不弹「AI 已自动调整设置」的 toast；
   - 不在设置页展示当前阈值；
   - 不要求作者先配置再写作。

### 4.5 决策记录

新增一张轻表，或扩展 `quality_runs`：

```sql
CREATE TABLE work_decisions (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  work_id       TEXT NOT NULL,
  chapter_id    TEXT,
  stage         TEXT NOT NULL, -- plan | quality | materials | inspiration | skeleton
  decision_json TEXT NOT NULL, -- 具体决定
  reason        TEXT NOT NULL, -- 一句话理由
  model         TEXT NOT NULL,
  thinking      TEXT NOT NULL, -- enabled | disabled
  tokens_in     INTEGER DEFAULT 0,
  tokens_out    INTEGER DEFAULT 0,
  latency_ms    INTEGER DEFAULT 0,
  created_at    TEXT NOT NULL
);
```

用途：工作记录展示、成本核算、A/B、回滚依据。只存决定与统计，不存正文。

---

## 5. 可行性：代码现状与改造点

### 5.1 现有角色与模型

| 项 | 现状 | 代码位置 |
|---|---|---|
| 角色注册 | 五个角色：写手、编辑、审稿人、灵感师、资料员 | `roles/index.js:16-22` |
| 角色覆盖 | 提示词、温度、模型、思考可覆盖，存 `prompt_overrides` | `roles/index.js:31-48、121-148` |
| 写手 | 温度 0.85，模型跟随全局 | `roles/writer.js:28` |
| 编辑 | 温度 0.6，模型跟随全局 | `roles/editor.js:18` |
| 审稿人 | `deepseek-v4-pro`，思考开，温度 0.4 | `roles/critic.js:19-21` |
| 灵感师 | 温度 0.95，模型跟随全局 | `roles/inspiler.js:20` |
| 资料员 | 温度 0.3，模型跟随全局 | `roles/researcher.js:19` |
| 全局模型 | 默认 `deepseek-flash`，温度 0.8，思考默认关 | `aiConfig.js:21-29` |
| 模型清单 | `deepseek-flash`、`deepseek-v4-pro`，均 1M 上下文 | `providers/deepseek.js:9-12` |

**关键现状**：写后自审的判定与改写都走 `runChat`，而 `qualityProse` 只在 `roleKey === 'writer'` 时触发（`ai.js:3758-3762`），所以自审实际使用的是**写手角色 → 全局 Flash、非思考**（`ai.js:2087-2105、3881-3918`）。审稿人的 `deepseek-v4-pro` **没有参与写后自审**，只在作者选择「审稿人」Tab 对话时生效。这正好说明本方案不是把现有能力换个说法，而是要把「升级到 Pro」真正接到守门环节。守门 agent 的日常层固定用 Flash，不读审稿人配置；升级层才复用 `critic` 的模型/思考配置。

### 5.2 Prompt 覆盖

- 角色提示词在 `roles/*.js`；覆盖在 `prompt_overrides` 表；设置页没有编辑入口。
- 本方案不新增用户可编辑提示词。编排、守门、素材管家的提示词放在 `services/agent/policy/prompts.js`，代码维护，部署期可通过环境变量覆盖。
- 这样避免把「提示词编辑」变成新的设置负担，也避免作者改坏内部契约。

### 5.3 质量自审流程

| 环节 | 现状 | 代码位置 |
|---|---|---|
| 触发条件 | 写手 + 正文类 action + ≥200 字 + 有作品 | `ai.js:3758-3762` |
| 读配置 | 读 `works.quality_config`，归一化 | `ai.js:3769-3785`、`qualityConfig.js` |
| 规则激活 | 按配置筛 12 条规则 | `ai.js:3787-3791` |
| 严格度 | `warn` 只在 strict 下触发改写 | `ai.js:3792-3795` |
| 判定 | 确定性 + 模型；模型调用温度 0.2、非思考 | `ai.js:3881-3901、3921-3961` |
| 改写 | 温度 0.4、非思考；只动问题段落 | `ai.js:3903-3918、4003-4180` |
| 总结 | `summarize` 产出前端结构 | `qualityReview.js:1024-1115` |
| 趋势与免报 | `quality_runs`、`quality_feedback` | `database.js:343-393`、`qualityTrends.js` |
| 前端展示 | 结果卡 headline / detail / items | `qualityReviewView.js:75-114`、`ActionCard.jsx:274、610` |

**改造点**：

- 新建 `services/agent/policy/qualityPolicy.js`：输入当前问题、轮次、严格度策略，输出「继续改 / 停止 / 升级 Pro」。
- 把 `ai.js:3787-3795` 的配置读取改为策略输出；保留 `quality_config` 作为旧版回落，不再由 UI 写入。
- 把 `judgeOnce` 拆成两层：Flash 例行判定、Pro 升级判定；升级条件写死在策略模块。
- 在 `summarize` 输出里加 `decision`；前端 `buildQualityView` 渲染一行。
- 删除 `SettingsPage` 的 `QualityConfig` 控件，保留「工作记录」与「这条判断不对」。

### 5.4 写法形态

| 环节 | 现状 | 代码位置 |
|---|---|---|
| 默认值 | 5047 字、段均 112.16、对白 14.4–27% 等 | `writingConfig.js:48-60` |
| 字段元数据 | 11 个字段的 label/hint/min/max/step | `writingConfig.js:74-185` |
| 读取 | 每轮写作读一次 `works.writing_config`，转成 profile | `ai.js:1152-1195` |
| 形态档案 | 段落长度按段均等比缩放 | `shapeProfile.js:63-102、123-186` |
| 冲突让路 | 文风卡与写法冲突时放宽检查阈值 | `writingConfig.js:364-476` |
| 验收共用 | 验收与写作共用 ±20% 容忍度 | `baseline/judge.js:29-35` |

**关键现状**：`works.target_words` 只用于进度和统计（`bookProgress.js:171`、`insights.js:87-106`），**没有进入写作链路**；`writing_config.chapterWords` 默认 5047 与目标字数无关。这是「作者填了 20 万字，AI 仍按 5000 字一章写」的直接原因。

**改造点**：

- 新建 `services/agent/policy/writingPolicy.js`：从 `target_words` + 大纲预估章数 + 题材 + 文风卡 + 最近章节实测值推导 `chapterWords`、`paragraphMean`、`dialogueTarget` 等。
- 保留 `writingConfig.normalizeConfig` 作为输入校验与旧数据回落，但不再由设置页写入。
- `shapeProfile.resolveShapeProfile` 改为接收策略输出，而不是直接读 `writing_config`；默认值不变，确保未启用策略的作品行为与现在完全一致。
- 删除 `SettingsPage` 的 `WritingConfig` 控件与 `works.js` 的 PUT 写入入口（可先保留接口，标记 deprecated，避免旧客户端 500）。

### 5.5 素材准备

| 环节 | 现状 | 代码位置 |
|---|---|---|
| 体检 | 只读、确定性判断四类素材 | `materials/readiness.js` |
| 补齐 | 只补 `fix=agent`，有出处要逐字，空字段只提回填 | `materials/prepare.js:1-88` |
| 模型调用 | `provider.chat` 温度 0.2、非思考，`maxTokens` 控制在整理规模 | `prepare.js:463-469、548-554` |
| 路由 | `GET /chapters/:id/materials/readiness`、`POST /chapters/:id/materials/prepare` | `routes/chapters.js:239、261` |
| 章节头 | 已有只读徽标 | `ChapterEditor.jsx:867-878` |

**改造点**：

- 在章节打开或首次写作前自动调 `readiness`；有 `fix=agent` 缺口时自动调 `prepare`，不必作者点按钮。
- 加去重与预算：同一章只自动跑一次；联网查询最多 3 次；失败不阻塞写作。
- 设置页删除 `MaterialsPrep`；章节头徽标点开显示明细与回填建议。
- `prepare.js` 的提示词与逐字校验保持不变，这是「不编造出处」的底线。

### 5.6 灵感与长期记忆

| 环节 | 现状 | 代码位置 |
|---|---|---|
| 灵感生成 | `provider.chat` 温度 0.95、非思考 | `inspirationPrompts.js:596-600` |
| 灵感偏好 | `localStorage`，四个字段 | `inspirationPromptModel.js:19-25` |
| 自动生成 | 打开面板时按 `prefs.auto` 触发 | `InspirationSuggestions.jsx:136-156` |
| 记忆偏好 | `localStorage`，默认开 | `useMemoryPref.js:14-68` |
| 记忆服务 | 状态、统计、重建 | `routes/memory.js` |

**改造点**：

- 灵感：删除设置分区；`InspirationSuggestions` 不再读 `prefs.dimensions/count/auto`，改由灵感师按当前章状态决定；保留「换一批」。
- 记忆：删除开关；`useMemoryPref` 不再参与请求，服务可用即召回；「清空记忆」「重建索引」作为数据控制保留。
- 兼容：旧 `localStorage` 值不再读取，不迁移、不报错。

### 5.7 范文锚点

| 环节 | 现状 | 代码位置 |
|---|---|---|
| 内容 | 内置 `sample.md` 精选，5 段示范，≤1500 字 | `referenceAnchor.js:20-61` |
| 存储 | 按 `user_id` 一人一行，不是按作品 | `database.js:632`、`referenceAnchor.js:70-117` |
| 启用 | 必须 `confirmed: true` | `referenceAnchor.js:98-117` |
| 撤回 | 清空内容，留 `withdrawn_at` | `referenceAnchor.js:126-136` |
| 注入 | 写手 system 紧挨节拍表 | `ai.js:2067-2081` |
| 入口 | 设置页「范文锚点」 | `SettingsPage.jsx:1025-1140` |

**改造点**：见第 8 节。短期先停止调用 `buildInjection`、删除入口；中期用 `services/agent/skeleton.js` 从作者满意章节提炼骨架。

### 5.8 改造模块清单

**新建**

| 文件 | 作用 |
|---|---|
| `web/server/services/agent/policy/index.js` | 编排、守门、素材、灵感的策略入口 |
| `web/server/services/agent/policy/writingPolicy.js` | 从目标字数/题材/文风卡/历史章节推导形态参数 |
| `web/server/services/agent/policy/qualityPolicy.js` | 自审轮次、严重度、Pro 升级条件 |
| `web/server/services/agent/policy/modelPolicy.js` | 阶段 → 模型/思考/温度/预算的映射 |
| `web/server/services/agent/policy/prompts.js` | 内部 agent 的提示词 |
| `web/server/services/agent/skeleton.js` | 从满意章节提炼编排骨架 |
| 数据库迁移 | `works.policy_config` 列（策略缓存）；`work_decisions` 表（决策日志）；可选给 `quality_runs` 加 `decision_json` |

**修改**

| 文件 | 改动 |
|---|---|
| `web/server/routes/ai.js` | 规划前调用编排策略；自审改用守门策略；结果加 `decision`；骨架注入；移除锚点注入 |
| `web/server/services/agent/qualityReview.js` | 判定分层；`summarize` 增加决定说明 |
| `web/server/services/agent/qualityTrends.js` | 记录决定与反馈；「工作记录」查询 |
| `web/server/services/agent/writingConfig.js` | 保留归一化；默认值不变；新增策略输入适配 |
| `web/server/services/agent/shapeProfile.js` | 支持从策略对象解析 profile |
| `web/server/services/materials/prepare.js` | 自动触发、去重、预算 |
| `web/server/routes/works.js` | 配置接口标记 deprecated / 只读 |
| `web/client/src/pages/SettingsPage.jsx` | 删除 5 个分区，改为「作品 / 工作记录 / 数据与备份」 |
| `web/client/src/components/Assistant/qualityReviewView.js` | 渲染 `decision.line` |
| `web/client/src/components/Editor/ChapterEditor.jsx` | 素材徽标点开明细；自动补齐提示 |
| `web/client/src/components/Sidebar/InspirationSuggestions.jsx` | 不再读设置偏好 |
| `web/client/src/hooks/useMemoryPref.js` | 停用或恒定 true |

**删除 / 退役**

| 文件/组件 | 处置 |
|---|---|
| `SettingsPage` 的 `QualityConfig`、`WritingConfig`、`MaterialsPrep`、`MemoryConfig`、`InspirationPromptConfig`、`AnchorConfig` | 删除入口 |
| `components/Pipeline/AnchorLibrary.jsx`、`HistorySettings.jsx` | 确认无引用后退役（当前未挂载） |
| `routes/anchor.js` | 停止挂载或删除 |
| `services/agent/referenceAnchor.js` | 停止调用；P5 后删除 |
| `hooks/useInspirationPromptPrefs.js` | 退役 |
| `hooks/useMemoryPref.js` | 退役 |

### 5.9 回归测试面

| 区域 | 现有测试 |
|---|---|
| 质量配置与自审 | `qualityConfig.test.js`、`qualityReview.test.js`、`qualityTrends.test.js`、`qualityChat.test.js` |
| 写法与形态 | `writingConfig.test.js`、`shapeProfile.test.js`、`shapeRepair.test.js`、`segmentWriter.test.js` |
| 验收基线 | `baselineJudge.test.js`、`docs/superpowers/baseline` 同题重跑 |
| 素材 | `materialsReadiness.test.js`、`materialsPrepare.test.js`、`cardFills.test.js`、`materialSkills.test.js` |
| 灵感 | `inspirationPrompts.test.js`、`inspirationSuggestionsRoute.test.js` |
| 锚点 | `referenceAnchor.test.js`、`anchorUpgrade.test.js`、`pipelineAnchor*.test.js` |
| Agent 主链路 | `agentLoop.test.js`、`aiChat.test.js`、`aiChatInterrupted.test.js` |

### 5.10 数据与兼容

- `works.quality_config`、`works.writing_config` 不删，保留一个版本；`policyMode='legacy'` 时按旧字段工作，便于回滚。
- 新策略写入 `works.policy_config`（缓存）与 `work_decisions`（日志），默认空值，不做破坏性迁移。
- 旧 `localStorage` 的灵感/记忆偏好不再读取，不迁移、不报错。
- `reference_anchors` 表先保留一个版本；确认不再回滚后再删。

---

## 6. 渐进实施路径

原则：先观测、再收权；每一步都能回滚；不一次性删完。

| 阶段 | 内容 | 风险 | 回归面 | 成本变化 | 回滚 |
|---|---|---|---|---|---|
| P0 观测先行 | 加 `work_decisions` 与结果卡 `decision`；保留全部现有设置；记录默认值下的通过率、轮次、作者改动量 | 极低 | 质量结果结构、结果卡渲染 | +0~1 次 Flash/章，约 0~3% | 删字段即可 |
| P1 质量收编 | 删 `maxRounds`、`strictness`、规则开关、`quantityDateMustFix`、`allowEditUserText`、`deliverOnFail`；守门 agent 接管 | 中：作者失去显式控制；质量可能波动 | 质量自审全部测试、验收基线 | 例行 Flash + 升级 Pro；预计 +5%~15% | `policyMode='legacy'` 读旧 `quality_config` |
| P2 写法收编 | 删 11 个写法输入；编排 agent 从目标字数推导；`target_words` 接入写作链路 | 中：形态门禁误判；单章字数变化 | `writingConfig`、`shapeProfile`、`segmentWriter`、验收 | 策略按作品缓存，约 +1%；每章 +0~1 次 Flash | 回落 `DEFAULT_PROFILE` |
| P3 灵感 + 记忆 | 删灵感和记忆分区；灵感师按章状态选维度；记忆默认开 | 低：偏好不再可控 | 灵感测试、记忆测试 | 不变或略降 | 旧 `localStorage` 偏好仍可读一版 |
| P4 素材收编 | 开写前自动体检/自动补；设置页移出；章节头承接 | 中：重复补齐、检索成本 | 素材全部测试、章节头 UI | 有缺口的章 +1 次 + ≤3 检索，约 +3%~8% | 保留 `?debug=1` 手动按钮一版 |
| P5 锚点 → 骨架 | 停用锚点入口；从满意章节提炼骨架；默认关闭 | 中：自我同质化；收益不确定 | 锚点测试、验收基线 | 每个通过章 +1 次 Flash，约 +3%；每章少 1500 字注入 | `orchestrationSkeleton=false` |
| P6 设置页收口 | 最终 IA：作品 / 工作记录 / 数据与备份 | 低 | e2e 设置页 | 0 | 前端回滚 |

### 6.1 成本估算

以一章 5000 字为例：

- **现状**：brief 1 次 + 规划 1 次 + 分段写作 4–8 次 + 素材/查证 0–2 次 + 自审判定 1–2 次 + 改写 1–2 次 + 复查 1–2 次 + 摘要 1 次，约 12–16 次调用，绝大多数是 Flash。
- **P1 后**：+1 次 Flash 例行判定；升级 Pro 的概率按 10% 估，约 +0.1–0.2 次 Pro。若轮次从平均 1.6 降到 1.2，可省 0.8 次判定/改写。净变化预计 **-5%~+10%**；最坏情况（升级率高）**+15%**。
- **P2 后**：策略每作品缓存一次，按章几乎不增加调用；预计 **+1%**。
- **P4 后**：只在有缺口且首次开写时触发；预计 **+3%~8%**。
- **P5 后**：每个通过章 +1 次 Flash；每章少 1500 字注入；预计 **+2%~4%**。
- **合计**：正常路径 **+5%~+15%**；如果轮次下降明显，可能持平或略降。需要 P0 的实测数据来校准，不用估算代替观测。

### 6.2 风险与缓解

| 风险 | 缓解 |
|---|---|
| 作者觉得「我失去了控制」 | 不删「不同意」；工作记录里每条判断都可反馈；连续反馈会改变该作品的策略 |
| 质量回退 | P0 先积累基线；P1/P2 用 `policyMode` 双跑对比；不达标就回滚 |
| Pro 成本失控 | 升级条件写死；记录升级率；超过 15% 就收紧条件 |
| 单章字数推导过激 | 夹在 3000–8000；与 5047 偏离超过 40% 时只作为建议，不直接生效 |
| 素材自动补齐打扰作者 | 只补 `fix=agent`；有出处必须确认；全部可撤 |
| 骨架导致章节同质化 | 只注入 1 个骨架、≤800 字、只写结构不写句子；多章轮换；监控相似度 |

---

## 7. 最小用户控制面：最后的设置页

```
设置
├─ 作品
│  ├─ 作品选择
│  ├─ 作品信息：书名 / 题材 / 简介 / 大纲 / 目标字数
│  └─ 进度（只读）
├─ 工作记录
│  ├─ 最近判断（时间 / 章节 / 一句话 / 结果）
│  ├─ 我不认同的判断（反馈，不恢复开关）
│  └─ 记忆与索引状态（只读，含清空 / 重建）
└─ 数据与备份（仅管理员）
   ├─ 立即备份
   ├─ 下载完整备份
   └─ 备份列表
```

设置页顶部只放一句话：

> AI 按你的作品信息与文风自己决定怎么写、改几轮；你只需要告诉它写什么、给谁看、多长。

**不再出现在设置页**：写作质量、写法、素材准备、灵感提示、长期记忆、范文锚点。

**仍在设置页之外**：

- 文风：独立「文风」页，作者意图，保留。
- 素材库：独立页面，作者的资料，保留。
- 章节头素材徽标：写作现场提示，保留。
- 审稿意见卡里的「这条判断不对」：反馈，保留。
- 关键抉择暂停卡：写前问一次，保留。

**唯一保留的数字**：全书目标字数。其他数字都不再由作者输入。

**唯一保留的开关类动作**：没有。所有「开/关」都变成 agent 的内部策略；作者能做的只有「这条判断不对」和「这次不用」。

---

## 8. 范文锚点单独评估

### 8.1 先把现状说准

用户的前提是「默认关闭、需要用户维护范文、收益不明显」。代码现状是：

- **内置一份范文**：`docs/superpowers/baseline/sample.md`，45 段 / 5047 字 / 6 拍，锚点正文精选 ≤1500 字（`referenceAnchor.js:20-61`）。
- **作者不维护范文**：没有上传、编辑、替换入口；作者只能开/关（`SettingsPage.jsx:1085-1139`）。
- **默认关闭**：必须带 `confirmed: true` 才能启用；撤回会清空内容（`referenceAnchor.js:98-136`）。
- **按用户存，不按作品存**：`reference_anchors` 以 `user_id` 为主键，一人一行（`database.js:632`）。
- **注入位置**：写手 system，紧挨节拍表（`ai.js:2067-2081`）。

所以真正的问题不是「作者要维护」，而是：

1. 作者**不能换成自己的范文**；
2. 一份历史悬疑范文被注入所有题材；
3. 默认关闭导致绝大多数作者从未使用；
4. 没有任何对照数据能证明它有效；
5. 它与节拍表、写手提示词、12 条质量规则高度重叠。

### 8.2 为什么收益不明显

- **约束重叠**：节拍表已经在要求「目标—阻碍—代价、变量变化、信息增量、章末钩子」（`beatPlan.js` 的拍类型与校验）；写手提示词也有叙事推进契约；质量规则里还有 `singleEvent`、`beatDelta`、`infoEscalation`、`chapterHook`。锚点只是把同一件事再讲一遍。
- **题材错配**：一份范文的骨架不是所有题材的最优解。都市日常、言情、玄幻对「章末钩子」的形态要求不同。
- **不可度量**：`quality_runs` 不记录本轮是否注入了锚点，无法做开/关对照。
- **成本**：每章多约 1500 字 system，换来的约束与已有规则重复。

### 8.3 三个选项

| 选项 | 做法 | 结论 |
|---|---|---|
| A. 保留入口，改成按作品、可编辑 | 让作者上传/维护范文 | 不推荐：把维护成本推给作者，收益仍未证实；且「可编辑范文」会变成新的设置负担 |
| B. 撤掉入口，代码保留但停止注入 | 设置页删除「范文锚点」；`buildInjection` 不再调用 | 推荐作为过渡：立刻减负，零风险，随时可恢复 |
| C. 撤掉入口，改为自动提炼作者自己的骨架 | 从通过自审、改动小的章节提炼编排动作，下一章按需注入 | 推荐作为目标态：把「外部范文」换成「作者自己的成功样本」 |

**建议：先做 B，再做 C；不保留手动锚点。**

### 8.4 C 的设计

**什么算「满意章节」**

- 通过质量自审；
- 作者保存后 7 天改动小于 10%，或作者显式标记「这章可以当范本」；
- 字数 ≥ 3000，避免用短章提炼出错误节奏。

**提炼什么**

只提炼结构，不提炼句子：

- 目标—阻碍—代价怎么落地；
- 哪一拍改变了关系/处境/信息/决心；
- 新信息如何逼近代价；
- 章末钩子收在动作还是情绪。

每条 ≤120 字，3–5 条，带段落指针，不存原句。

**怎么存、怎么注入**

- 存 `work_orchestration`：`work_id`、`chapter_id`、`moves_json`、`confidence`、`created_at`。
- 下一章规划时，从 2–3 个最相似的章节骨架里选 1 个，总长 ≤800 字，放在节拍表之后。
- 只在该作品有 ≥2 章骨架时启用；没有就完全不注入。

**怎么让作者看见**

结果卡一行：「本章参照你第 3、5 章的编排骨架（目标—阻碍—代价）。」
提供「这次不用」，只影响本章，不写回设置。

**成本与风险**

- 成本：每个通过章 +1 次 Flash（约 3k tokens），预计 +2%~4%；相比静态锚点每章少 1500 字注入。
- 风险：自我同质化——越用越像自己。缓解：多章轮换、只注入结构、限制 800 字、监控章节间相似度与作者改动率。
- 回滚：`orchestrationSkeleton=false`，立即回到「不注入」，不影响正文。

**成功指标**

- 作者对 AI 稿的改动率下降；
- 质量一次通过率不降；
- 「这条判断不对」中与结构相关的比例下降；
- 章节间句式/意象相似度不显著上升。

**如果 C 不达标**

不恢复手动锚点；直接删除 `referenceAnchor` 相关代码与表，承认这是一个失败的实验。不要用「再加一个开关」来收场。

---

## 9. 验收指标

| 维度 | 指标 | 目标 |
|---|---|---|
| 质量 | 一次通过率 | 不低于 P0 基线 |
| 质量 | 每章未解决数 | 不高于 P0 基线 |
| 效率 | 平均自审轮次 | 从约 1.6 降到 ≤1.3 |
| 作者体验 | AI 交付后作者改动率 | 下降 |
| 作者体验 | 设置页停留时间 / 设置修改次数 | 下降，目标接近 0 |
| 成本 | 每章 token 成本 | 不超过 P0 的 +15% |
| 成本 | Pro 升级率 | ≤10%，最高不超过 15% |
| 延迟 | 写章 p95 延迟 | 不超过 P0 的 +10% |
| 安全 | 静默改作者段落次数 | 0 |
| 安全 | 因自审失败阻塞交付次数 | 0 |
| 可观测 | 决策记录覆盖率 | 100% |

---

## 10. 非目标

- 不做模型、温度、供应商设置 UI；这些是部署期配置。
- 不做角色提示词编辑入口。
- 不自动改作者手写/已确认段落；`allowEditUserText` 恒定 false。
- 不静默改数量/日期；不确定就不改。
- 不新增用户可见的角色 Tab。
- 不删除备份与数据控制能力。
- 不把「工作记录」做成新的仪表盘；它只回答「这章 AI 怎么处理的」。

---

## 附录 A：决策文案示例

| 场景 | 文案 |
|---|---|
| 开写前 | 「这章按 5,000 字排 6 拍；对白目标 18%，与你文风卡的 15–25% 一致。」 |
| 自审通过 | 「自审 1 轮通过：2 处已改，0 处未解决。」 |
| 自审未过 | 「自审 2 轮后仍有 1 处事实冲突；已照常交付，建议看第 7 段。」 |
| 数量冲突 | 「前文『四十人』、后文『四十七人』，我判断不是同一队人，没有改。」 |
| 素材补齐 | 「开写前我补了 2 项素材（人物动机、伏笔台账），都可在素材库撤回。」 |
| 素材待补 | 「这一章还需要你补 1 项：上一章的结束状态；补完我再开写。」 |
| 灵感 | 「这次按『人物动机』给了 3 条方向。」 |
| 记忆 | 「长期记忆已自动带上：上一章他丢了钥匙。」 |
| 骨架 | 「本章参照你第 3、5 章的编排骨架（目标—阻碍—代价）。」 |

## 附录 B：默认值与推导规则

| 参数 | 来源 | 规则 |
|---|---|---|
| 全书目标字数 | 作者 | 唯一保留的写作数字；0 表示未设定 |
| 单章字数 `chapterWords` | 目标字数 / 预估章数 | 夹在 3000–8000；无目标字数回落 5047 |
| 段均 `paragraphMean` | 题材 + 文风卡 | 夹在 95–130；无依据回落 112.16 |
| 单段硬上限 | 段均 | `max(320, 段均 × 1.5)`，沿用现有规则 |
| 对白下限/上限 | 文风卡区间 ∩ 14–27 | 冲突时沿用 `relaxConfigForStyle` 让路 |
| 短句比例 | 默认 18.4 | 连续 3 章实测偏离 >20% 才微调 |
| 引号/比喻/泛称密度 | 默认 12.2 / 2.1 / 1 | 同上，夹在默认值 ±20% |
| 形态检查 `enforceShape` | 恒定开 | 与验收同一把尺子 |
| 长度上限 `strictLengthCap` | 恒定开 | 交付上限 = 目标 ×1.2 |
| 自审轮次 | 问题严重度 | 0–2 轮；两轮后停止并交付 |
| 自审严格度 | 逐条严重度 | 影响理解的连续性问题 block；文字质感 warn |
| 数量/日期 | 仲裁结果 | 能确认同一对象才改；否则只提醒 |

## 附录 C：关键文件索引

| 主题 | 文件 |
|---|---|
| 设置页 | `web/client/src/pages/SettingsPage.jsx` |
| 作品信息 | `web/client/src/components/Sidebar/WorkInfoPanel.jsx` |
| 质量配置 | `web/server/services/agent/qualityConfig.js` |
| 质量自审 | `web/server/services/agent/qualityReview.js` |
| 质量趋势 | `web/server/services/agent/qualityTrends.js` |
| 写后自审接线 | `web/server/routes/ai.js:3758-4180` |
| 写法配置 | `web/server/services/agent/writingConfig.js` |
| 形态档案 | `web/server/services/agent/shapeProfile.js` |
| 节拍规划 | `web/server/services/agent/beatPlan.js`、`planBrief.js` |
| 素材体检 | `web/server/services/materials/readiness.js` |
| 素材补齐 | `web/server/services/materials/prepare.js` |
| 灵感生成 | `web/server/services/inspirationPrompts.js` |
| 角色注册 | `web/server/services/roles/index.js` |
| 模型配置 | `web/server/services/aiConfig.js`、`providers/deepseek.js` |
| 范文锚点 | `web/server/services/agent/referenceAnchor.js`、`routes/anchor.js` |
| 结果卡渲染 | `web/client/src/components/Assistant/qualityReviewView.js`、`ActionCard.jsx` |
| 素材徽标 | `web/client/src/components/Editor/ChapterEditor.jsx` |
