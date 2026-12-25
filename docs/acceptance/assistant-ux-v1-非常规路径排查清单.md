# 写作助手「非常规路径」排查清单

- 审计对象：CuriosityTrail 助手交互版 `release/assistant-ux-v1`（commit `9247294`，基于 main `2941e83`）
- 审计方式：按 commit 静态走查前后端代码，逐条定位到文件与行号
- 约束：本轮未修改代码、未提交、未写团队知识、未部署
- 说明：以下结论均为代码级证据，未启动服务做浏览器点击验证；凡涉及页面实际观感的描述，均能由对应 JSX/服务端返回字段直接推出。第 5 节列出需要实机复核的边界项。

## 0. 结论概览

| 级别 | 数量 | 判定口径 |
| --- | --- | --- |
| P0 阻断 | 0 | 未发现「核心流程完全不可用」或「数据不可恢复」的问题 |
| P1 明显影响 | 14 | 会写坏正文、发错对象、旧数据继续生效、关键上下文丢失 |
| P2 体验 | 18 | 文案、空状态、状态回显、级联清理、可理解性 |

最接近 P0 的两条：`P1-03`（开写入口不看角色，主按钮可能把任务发给审稿人/资料员）与 `P1-05`（整章二次生成会追加一份或只替换首段）。建议按 P0 的排期优先级处理。

### 线索映射（用户本轮 10 条 → 本清单条目）

| 用户线索 | 对应条目 |
| --- | --- |
| 1 首章三问像章节填表 | P1-01、P2-10 |
| 2 没有上一步/改答案/回到任务书 | P1-02 |
| 3 示例人名「阳平」外露 | P2-02 |
| 4 第一章空章仍显示前情 | P2-01 |
| 5 灵感按章、可主动、不硬凑 | P1-11 |
| 6 删除后旧记忆仍被参考 | P1-08、P1-09、P1-10 |
| 7 中断只能丢弃/继续，看不到版本 | P1-04、P1-05、P2-17 |
| 8 记忆通用/专用分层 | P1-10、P1-09 |
| 9 审稿意见是否进入写手上下文 | P1-07、P1-03、P2-09 |
| 10 空章仍可空审/审旧内容 | P1-06 |

---

## 1. P1 明显影响（14 条）

### P1-01 首章三问把「第 1 章」当剧情，还把写作手法写成硬约束

- **用户会看到**：开工卡显示「本章一句话：第 1 章（推进）」「章末记忆点：收在一个具体物件上，不解释它」。点「就按这个写」后，写手收到的本章任务书就是这两句，正文会围绕「第 1 章」这个标题展开。
- **触发/复现**：新建作品 → 新建第一章（标题预填「第 1 章」，不填大纲）→ 空章三题全部点「你定/跳过」→ 看开工卡 → 就按这个写。
- **代码证据**：
  - `web/client/src/components/Assistant/kickoffQuestions.js:73-75`：没有大纲时 `defaultSentence` 退回章节标题。
  - `web/client/src/components/Assistant/kickoffQuestions.js:28-32`：记忆点建议是「收在一个具体物件上，不解释它」这类写作指令。
  - `web/client/src/components/Assistant/kickoffQuestions.js:152-158`：直接把 `「标题」（本章作用：推进）` 拼进 `what`，把写作指令拼进 `mustKeep`。
  - `web/client/src/components/Assistant/ChapterKickoff.jsx:224-257`：开工卡原样展示，唯一可改的是「改一句」。
  - `web/client/src/components/ChapterCreateModal.jsx:14-15,103`：新章标题预填「第 N 章」。
- **同类线索**：1；与 10（首章降级）同源。
- **建议修复方向**：三问的「本章一句话」不得用标题兜底；没有大纲时应先问「这一章发生什么」，或明确标注「未填写」。`本章作用` 单独存字段，不拼进 `what`。记忆点建议改为中性提示并允许留空；首章默认作用用「开场」而不是「推进」。

### P1-02 三问只能前进，不能回退；生成后回不到三问

- **用户会看到**：答到第 2 题发现第 1 题选错，只能继续往下；开工卡只能「改一句」，不能改「作用 / 谁 / 记忆点」；点「就按这个写」后三问整块消失，无法回到三问改答案，只能去任务书里手工拆字符串。
- **触发/复现**：任意空章走三问，在第 2/3 或 3/3 想返回上一题；或已点「就按这个写」后想改答案。
- **代码证据**：
  - `web/client/src/components/Assistant/ChapterKickoff.jsx:36-61`：状态机只有 `intro → question → card`，没有后退分支。
  - `web/client/src/components/Assistant/ChapterKickoff.jsx:166-184`：操作只有「你定/跳过」和「下一题」。
  - `web/client/src/components/Assistant/ChapterKickoff.jsx:189-215`：`edit` 只能改「这一章一句话」。
  - `web/client/src/components/Assistant/ChapterKickoff.jsx:245-257`：开工卡只有「改一句」「就按这个写」。
  - `web/client/src/components/Assistant/Sidebar.jsx:2225-2230,2376-2380`：点开始即写 `kickoffOffFor`，且一旦有消息 `showKickoff` 就为 false，没有恢复入口。
- **同类线索**：2。
- **建议修复方向**：加「上一步」并回显已选答案；开工卡四个字段都可点回对应题修改；生成后在任务书提供「从三问重来」；给 `kickoffOffFor` 一个显式清除入口。

### P1-03 开写入口不校验当前角色，可能把「写这一章」发给审稿人或资料员

- **用户会看到**：刚点过「查资料」或「审这段」后，角色停留在资料员/审稿人；此时在任务书点「按任务书开写」，或在空章点「就按这个写」，AI 回的是资料/审稿，不是正文。页面没有提示「当前不是写手」。
- **触发/复现**：正文里选中一段 → 查资料（或审这段）→ 角色变为资料员（或审稿人）→ 不切回写手，直接点任务书「按任务书开写」/空章「就按这个写」。
- **代码证据**：
  - `web/client/src/components/Assistant/Sidebar.jsx:939,977`：审稿/查资料会把角色切成 `critic`/`researcher` 并保持。
  - `web/client/src/components/Assistant/Sidebar.jsx:1184-1201`：`startFromTask` 调 `send(...)` 时未传 `roleKey`。
  - `web/client/src/components/Assistant/Sidebar.jsx:508-542`：`send` 的 `roleKey` 默认取当前角色。
  - `web/client/src/components/Assistant/Sidebar.jsx:2366-2380`：空章三问不判断角色。
  - `web/client/src/components/Assistant/Sidebar.jsx:2437-2440`：任务书在所有角色下都渲染。
- **同类线索**：角色与交接；与 9 的交接路径同类。
- **建议修复方向**：开写入口强制 `roleKey: 'writer'`；非写手角色下把按钮改为「切回写手后开写」或直接隐藏；发送前在按钮上显示当前角色。

### P1-04 中断后看不到已生成内容：停止即覆盖，恢复条只有字数

- **用户会看到**：长章生成中点「停止」，已经出现在屏幕上的文字瞬间变成「已停止生成。」；刷新后才会重新出现半截稿，且没有「已中断」标记。中断恢复条只显示「已写 3/8 拍 · 约 1200 字」，没有任何正文预览，只能「丢弃」或「继续生成」。
- **触发/复现**：生成中途点停止；或生成中刷新/断网后回到该章。
- **代码证据**：
  - `web/client/src/components/Assistant/Sidebar.jsx:840-847`：`AbortError` 时把消息内容整体覆盖为「已停止生成。」。
  - `web/client/src/components/Assistant/Sidebar.jsx:858-870`：`finally` 清空流式缓冲。
  - `web/server/routes/chapters.js:67-85`：`GET /chapters/:id/generation` 只返回拍数与字数，注释明确「只看进度不需要正文」。
  - `web/client/src/components/Assistant/GenerationResumeCard.jsx:47-57,76,85`：只展示拍数/字数与「丢弃」「继续生成」。
  - `web/server/services/agent/generationProgress.js:19,126`：半截正文其实保存在 `partialText`，但没有任何读取接口给界面预览。
- **同类线索**：7。
- **建议修复方向**：中断时保留已流出文本，只加「已中断」状态标记，不覆盖正文；为恢复条提供只读预览（新增 preview 字段/接口），让作者先看再决定保留/继续/丢弃；「丢弃」前二次确认。

### P1-05 整章二次生成会写重或只替换首段；刷新后草稿状态丢失

- **用户会看到**：让写手「重写这一章」时，如果模型返回 `replace`，只有第一段被整章内容替换，后面旧段落还在；如果返回 `append`，整章又追加一遍。生成后刷新，待定稿变成普通消息，再点「写入正文」会把整章挤成一段追加到末尾；已经写入过的卡片刷新后又显示「写入正文」。
- **触发/复现**：同一章生成两次；或对已有正文的章让写手重写；或生成后刷新/切章再点写入。
- **代码证据**：
  - `web/client/src/components/Assistant/draftParagraphs.js:146-172`：`action !== 'insert'` 时插入点固定为 `base.length`，即整章追加。
  - `web/client/src/components/Assistant/applyPlan.js:241-270`：`replace` 只替换命中的单个块，`isFullRewrite` 只看「新内容 / 该块长度」的比例，无法识别「整章替换」。
  - `web/client/src/components/Assistant/Sidebar.jsx:637-641`：只有 `append/insert` 且当前是写手才进入「待定稿」；`replace` 直接走单块写入。
  - `web/client/src/components/Assistant/Sidebar.jsx:1390-1425`：写入后 `applied/draftApplied` 只存在前端内存。
  - `web/client/src/components/Assistant/conversationStore.js:107-156`：历史映射不包含 `staged / applied / snapshot / draftApplied`。
- **同类线索**：7；重试覆盖、版本对比。
- **建议修复方向**：整章生成统一进「待定稿」，显式区分「替换整章 / 追加新章」；`replace` 内容长度远超单段时拒绝单块写入并提示改用整章替换；`applied/staged` 落到消息 payload，刷新后保持状态；写入前给出「当前章 N 段 / 新稿 M 段」对照。

### P1-06 空章仍可点审稿，上下文给的是「写手起稿」指令，意见全部失效

- **用户会看到**：本章一个字没有，点审稿人仍会跑；回答要么泛泛而谈，要么按「第一段该怎么写」给建议；意见卡全部显示「失效」，一条也不能采纳。作者会以为审稿坏了。
- **触发/复现**：空章选中审稿人 / 点审稿建议 / 选中空段点「审这段」。
- **代码证据**：
  - `web/server/services/context.js:1053-1066`：空章统一注入「你要写的正文会作为本章的第一段插入，action 填 insert/append」——这是写手指令，审稿人也会收到。
  - `web/server/services/roles/critic.js:59,68`：`quote` 必须逐字来自当前正文，至少 6 个字。
  - `web/client/src/components/Assistant/Sidebar.jsx:1087-1109`：提交不检查本章是否有正文；角色页签始终可点。
  - `web/client/src/components/Assistant/findings.js:272-273`：空正文零命中 → `not_found` → `stale`。
  - `web/client/src/components/Assistant/ActionCard.jsx:322,359`：失效意见不参与勾选与采纳。
- **同类线索**：10。
- **建议修复方向**：正文为空时服务端直接返回「本章还没有正文，先写一段再审」，不调模型；空章上下文里的「起稿」指令只对 writer 生效；前端在空章禁用审稿入口并给出提示。

### P1-07 审稿→写手交接只带 80 字引文，不带问题与建议

- **用户会看到**：审稿后点「交给写手」，输入框只有「承接第 2 章的这条意见：「原句」。」；审稿人说的哪里有问题、怎么改、是硬伤还是建议都没带过去。发给写手后是否真按意见改，取决于模型能否从长对话里翻到那条审稿；对话一长会被历史预算截断。
- **触发/复现**：审稿人回复后点交接卡 → 直接发送。
- **代码证据**：
  - `web/client/src/components/Assistant/handoff.js:108-123`：只拼章节标签 + `quote.slice(0, 80)`。
  - `web/client/src/components/Assistant/Sidebar.jsx:1060-1075`：`applyHandoff` 只切角色、把草稿放进输入框。
  - `web/client/src/components/Assistant/findings.js:449,506`：对照路径「采纳」反而强制 `roleKey: 'writer'` 并带完整修改指令。
  - `web/server/routes/ai.js:1086` + `web/server/services/context.js:64,208`：历史预算 12000 字，超出即裁剪。
- **同类线索**：9。
- **建议修复方向**：交接时把 finding 的原文、问题、建议、严重度作为结构化字段或固定文案带上；明确「这条是硬伤/建议」；不要只依赖对话历史；给写手一个显式的「按这条意见改」任务。

### P1-08 删章节/人物卡/设定卡后，记忆不保证失效

- **用户会看到**：删掉章节或人物卡后，AI 仍可能引用已删除的内容；记忆面板里出现一条标签只剩「章节」「人物卡」的旧记录。
- **触发/复现**：删除章节/人物卡/设定卡后立即（或在服务重启后）让 AI 续写，记忆召回可能带回旧内容；删除后马上重启服务，失效任务会丢失。
- **代码证据**：
  - `web/server/services/memory/indexer.js:188-191`：删除任务进内存队列，进程重启即丢。
  - `web/server/services/memory/indexer.js:338-341`：`scheduleRemove` 只是入队，不等待完成。
  - `web/server/services/memory/indexer.js:587-611`：向量删除失败只打日志，台账行照删，没有重试。
  - `web/server/services/memory/retriever.js:194-263,446`：召回只按向量结果贴标签，来源行不存在时标签退化为「章节/人物卡」，不校验台账。
  - `web/server/routes/chapters.js:492-497`、`web/server/routes/characters.js:202-211`、`web/server/routes/settings.js:138-147`：删除后都只异步 `scheduleRemove`。
- **同类线索**：6。
- **建议修复方向**：删除改为「先标记失效、可重试的持久任务」；向量删除失败保留台账并重试；召回前校验来源是否存在（或按内容 hash 校验）；盘点/修复任务覆盖历史孤儿向量。

### P1-09 消息没有章节归属：删章后旧对话还能继续，旧内容会进新章上下文

- **用户会看到**：删掉某一章后，那一章的讨论仍出现在「历史对话」里；点开继续聊，旧章的内容会作为当前章的对话历史进入写手上下文。输入区的「清空当前对话」只清空当前屏幕，服务端会话与记忆仍在。
- **触发/复现**：写完第 2 章并聊过多轮 → 删除第 2 章 → 在第 3 章打开历史对话里的旧会话 → 继续发消息；或在第 3 章点「清空当前对话」后重新进历史。
- **代码证据**：
  - `web/server/database.js:618-633`：`messages` 只有 `conversation_id`，没有 `chapter_id`。
  - `web/server/database.js:609-616`：`conversations` 只挂 `work_id`。
  - `web/server/routes/ai.js:5924-5960`：历史对话列表按作品筛选，不区分章节。
  - `web/server/routes/ai.js:1086`：每轮把该会话历史整体送入上下文。
  - `web/client/src/components/Assistant/Sidebar.jsx:2135-2138`：`clearChat` 只清本地并写「已清空」指针，没有删除服务端会话的请求。
  - `web/server/routes/ai.js` 只有会话列表与消息读取，没有删除会话的接口。
- **同类线索**：6、8。
- **建议修复方向**：给消息补 `chapter_id`（或会话按章绑定）；删章时可选择「一并作废该章对话与记忆」；「清空当前对话」要么明确是「仅隐藏」，要么提供真正删除；历史对话打开时提示「来自另一章」并限制继续。

### P1-10 记忆没有「通用 / 专用」分层，也没有列表与批量清理入口

- **用户会看到**：作者说过的长期写作要求、禁忌、偏好，只能作为对话事实被语义偶然召回，不能保证每章生效；想看/删掉记忆时，只有「本次参考了 N 条」里的单条剔除，没有记忆总览、没有批量删除。
- **触发/复现**：在对话里说「以后每章都不要写内心独白」→ 新开一章写作，未必生效；想清理旧记忆时，设置页只有「重建索引」。
- **代码证据**：
  - `web/server/services/memory/conversation.js:6-12`：三层（raw / fact / manual）全部挂在作品下，没有「作者级通用记忆」。
  - `web/server/database.js` 的 `memory_chunks` 只有 `source_type`（章节/人物/设定/对话三类），没有「通用/专用」「生效范围」「失效时间」字段。
  - `web/server/routes/memory.js:6-7,25,51,86`：只有状态、重建、检索三个接口，没有列表/删除。
  - `web/client/src/components/Assistant/MemoryPanel.jsx:12-13`：只能对单条「剔除后重新生成」，不持久。
  - `web/client/src/pages/SettingsPage.jsx:411-462`：长期记忆区域只有状态与「重建索引」。
- **同类线索**：8、6。
- **建议修复方向**：补「通用记忆（作者级：长期要求/偏好/禁忌）」与「专用记忆（本书/本章，随删除失效）」两层；提供记忆列表、来源、批量删除/停用；通用层在每轮写作硬注入，专用层按章节有效性过滤。

### P1-11 灵感速记是全用户一份、不挂作品/章节，却注入每一部作品；打开面板即自动生成

- **用户会看到**：在 A 作品里记的灵感，写 B 作品时也会被 AI 参考；灵感面板列出的内容不区分作品/章节；打开灵感面板就自动跑一次模型生成方向，即使作者没点「生成」。
- **触发/复现**：作品 A 记一条灵感 → 切到作品 B → 写作时 AI 引用；打开灵感面板即触发一次建议生成。
- **代码证据**：
  - `web/server/database.js:599-606`：`inspirations` 只有 `user_id`，没有 `work_id/chapter_id`。
  - `web/server/routes/inspirations.js:26-36`：列表按 `user_id` 全量返回。
  - `web/server/routes/inspirations.js:38-50`：新增只写 `user_id/text/tags`。
  - `web/server/services/context.js:946-965`：把该用户所有未消费灵感注入**当前作品**上下文。
  - `web/client/src/components/Sidebar/InspirationSuggestions.jsx:126-155`：无缓存时自动 `generateRef.current?.('')`，没有「手动生成」开关。
  - `web/client/src/components/Sidebar/InspirationPanel.jsx:46-53`：列表加载不使用 `workId`。
- **同类线索**：5；跨作品污染。
- **建议修复方向**：灵感补 `work_id`（可选 `chapter_id`），列表与上下文按作品隔离；自动生成改为用户主动触发或明确的「自动建议」开关；跨作品引用需显式选择。

### P1-12 首章人物卡不注入：即使填了大纲，写手也拿不到人物设定；三问选了人只传一个名字

- **用户会看到**：第一章正文为空时，作者明明有人物卡、也填了本章大纲，写手仍拿不到人物设定，只能凭空造人；三问里选了「谁最想要」，写手只知道名字，不知道人物卡里的目标、弱点、关系。
- **触发/复现**：新建第一章（没有上一章），不写正文，只填大纲、人物卡已有 3 张 → 三问选其中一人 → 就按这个写；查看这一轮上下文（或从生成结果反推）。
- **代码证据**：
  - `web/server/services/context.js:794-819`：空章改用「大纲 + 上一章正文」做相关性信号，但这段只在 `previousChapter` 存在时生效；首章没有上一章，相关性文本只有标题 + 空正文，本章大纲不参与命中。
  - `web/server/services/context.js:283-292`：人物卡按名字命中筛选，未命中且非本章新建的卡全部过滤。
  - `web/server/services/context.js:716-723`：`previousChapter` 只对 writer 且 `seq > 1` 生效，首章没有这个信号。
  - `web/server/services/agent/chapterTask.js:23,74-87`：任务书里 `cast` 只写名字，不带人物卡内容。
- **同类线索**：首章降级；与 1 同源。
- **建议修复方向**：首章也要把本章大纲、作品大纲、三问选中的人物作为相关性信号；至少把作者选中的角色卡完整注入「人物设定」（目标/弱点/关系）；三问选人时把卡 id 传下去，而不只是名字。

### P1-13 资料员「只取事实」不校验章节；研究结果不进上下文，交接却说「资料齐了」

- **用户会看到**：在 A 章查完资料，切到 B 章后资料面板还开着；点「只取事实」会把 A 章的事实写进 B 章任务书。另一方面，资料员面板的结果不进对话上下文，只有点「只取事实」才进任务书；若直接点「交给写手」，交接文案说「资料齐了」，但事实并没有随请求带上。
- **触发/复现**：A 章选中文字查资料 → 不关面板，切到 B 章 → 点「只取事实」；或查完资料直接点资料员的交接卡 → 发送。
- **代码证据**：
  - `web/client/src/components/Assistant/Sidebar.jsx:1027-1037`：`useResearchFact` 没有章节校验；对照 `insertResearchCitation` 在 `1013-1019` 有校验。
  - `web/client/src/components/Assistant/Sidebar.jsx:120-122`：注释称「切章或关闭即丢弃」，但全文件只有关闭时 `setResearch(null)`。
  - `web/client/src/components/Assistant/handoff.js:68-72`：资料员交接理由写「资料齐了」。
  - `web/client/src/components/Assistant/Sidebar.jsx:1199-1201`：只有「按任务书开写」会提交 `chapterTask`。
- **同类线索**：角色与交接；与 5、9 相关。
- **建议修复方向**：`useResearchFact` 加章节校验（与插引用一致）；切章时清空或标记过期；交接时把已取事实/研究结论显式带上，或把文案改为「资料在面板里，先取事实」。

### P1-14 任务书只在「按任务书开写」时提交；交接、追问、重新生成都会丢

- **用户会看到**：任务书里填了「必须保留 / 禁止 / 目标字数」，但作者在输入框直接说「继续写」「再润色一下」，或从交接卡发出去，或点「重新生成」，这些硬约束全部不生效。重新生成「按任务书写这一章」那一轮时，只剩 `what` 一句话，`cast/mustKeep/taboo/字数` 都丢了。
- **触发/复现**：填好任务书 → 按任务书开写 → 点该条回答的「重新生成」；或填好任务书后在输入框直接发一句写作指令。
- **代码证据**：
  - `web/client/src/components/Assistant/Sidebar.jsx:551`：只有 `chapterTask` 存在时才随请求提交。
  - `web/client/src/components/Assistant/Sidebar.jsx:1201`：唯一提交 `chapterTask` 的入口是 `startFromTask`。
  - `web/client/src/components/Assistant/Sidebar.jsx:1252-1260`：`regenerate` 只发 `prompt + replaceMessageId`，不带 `chapterTask`。
  - `web/client/src/components/Assistant/chapterTaskForm.js:165-168`：`taskToMessage` 只把 `what` 变成一句话。
- **同类线索**：2、9；任务书连续性。
- **建议修复方向**：任务书作为「本章生效的上下文」而不是「一次性 payload」，在任务书非空时每轮都带上（或服务端落库按章读取）；重新生成/继续生成沿用同一份任务书；交接时也带。

---

## 2. P2 体验（18 条）

### P2-01 第一章仍显示「前情 / 暂无前情」和「上一章还没有摘要」

- **用户会看到**：第一章正文上方有「前情」模块，显示「暂无前情」，提示「上一章还没有摘要。写完上一章会自动生成」——但第一章没有上一章。
- **触发/复现**：打开任意作品第一章。
- **代码证据**：`web/client/src/components/Editor/ChapterEditor.jsx:1177` 无条件渲染；`web/client/src/components/Editor/ChapterRecap.jsx:83-105`；`web/server/services/agent/chapterRecap.js:86-96` 首章 `previous` 为 null；右侧 `web/client/src/components/Assistant/RecapReference.jsx:37-39` 在 0 条时隐藏，左右不一致。
- **同类线索**：4。
- **建议修复方向**：首章隐藏前情模块，或改成「本章开头要承接什么」的说明；文案区分「没有上一章」与「上一章还没摘要」。

### P2-02 示例人名/地名残留在正式界面

- **用户会看到**：新建章节的提示里出现「杨平随父亲离开温县」「司马府」「建安四年」「犀角弓」（用户口述为「阳平」，代码里是「杨平」）；空章三问的输入提示出现「杨平——他想要查清父亲的旧案」。
- **触发/复现**：新建章节弹窗、任务书「更多要求」、空章三问第 2 题。
- **代码证据**：`web/client/src/components/ChapterCreateModal.jsx:117`；`web/client/src/components/Assistant/chapterTaskForm.js:15,20,31,36,41`；`web/client/src/components/Assistant/ChapterKickoff.jsx:139`。
- **同类线索**：3。
- **建议修复方向**：占位改成中性描述（如「一句话写清这一章发生什么」），不出现具体人名/地名/年代；或在示例前标注「示例」。

### P2-03 空作品时助手只说「先在左侧选一个章节」，没有新建入口

- **用户会看到**：作品一章都没有时，编辑区有「新建第一章」，右侧助手却显示「先在左侧选一个章节」；左侧也没有可选的章节。
- **触发/复现**：新建作品后直接进入写作台，不建章节。
- **代码证据**：`web/client/src/components/Assistant/Sidebar.jsx:2238-2242`；对照 `web/client/src/components/Editor/ChapterEditor.jsx:910-925` 有「新建第一章」CTA。
- **同类线索**：空状态。
- **建议修复方向**：助手空状态区分「作品无章节」与「未选章节」，前者给「新建第一章」按钮并派发与编辑区相同的建章事件。

### P2-04 删作品/删章节级联不完整，孤儿行与错位分组

- **用户会看到**：删除章节后，挂在该章上的情节卡在「全书」分组里出现；删除作品后，部分记录仍留在库里（界面大多看不到，但备份体积不减）。
- **触发/复现**：给第 2 章建一张情节卡 → 删除第 2 章 → 打开情节卡面板切到「全书」。
- **代码证据**：
  - `web/server/database.js:1232-1235,1347-1349`：只有首次建库才 `PRAGMA foreign_keys = ON`，升级库级联实际不生效。
  - `web/server/routes/chapters.js:484-499`：删章只 `DELETE FROM chapters` + 异步记忆删除，其余子表靠（不生效的）级联。
  - `web/server/routes/works.js:64-91`：`WORK_CHILD_TABLES` 声明「列全所有带 work_id 的表」，但缺 `ai_changes`、`chapter_generation_progress`、`work_decisions`、`work_anchor_skeletons`、`finding_reviews`、`research_items`。
  - `web/client/src/components/Sidebar/PlotCardPanel.jsx:204-207`：找不到章节时标题退化为「全书」。
  - `web/server/test/deleteWork.test.js` 未覆盖上述 6 张表；`web/server/test` 中没有删章节测试。
- **同类线索**：删除/失效。
- **建议修复方向**：删章也走显式子表清理（版本、拍表、进度、账本、质量记录、情节卡/提案、修订、参考意见）；补齐 `WORK_CHILD_TABLES` 并加自动化测试；情节卡面板对 `chapter_id` 失效的卡显示「原章节已删除」。

### P2-05 删素材后，由它抽取的「史实锚点」仍作为硬约束生效

- **用户会看到**：删除一篇素材后，从它提取的史实锚点仍留在锚点库并参与生成；界面不提示来源已删除。
- **触发/复现**：素材提取锚点 → 删除素材 → 继续写作/查看锚点。
- **代码证据**：`web/server/routes/materials.js:403-411` 只删素材本身；`web/server/database.js:796-810` 的 `work_anchors.source_material_id` 注释明确「只做溯源与幂等判断，不是外键」。
- **同类线索**：删除/失效；线索 6。
- **建议修复方向**：这可能是设计取舍（锚点是作者确认过的事实），但删除素材时应提示「有 N 条锚点来自这篇素材，是否一并删除/停用」，并提供入口。

### P2-06 中断的半截消息刷新后被当成正常回答

- **用户会看到**：生成中断后刷新，半截稿以普通 AI 气泡出现，没有「已中断」标记，可能被误认为完整回答。
- **触发/复现**：生成中断 → 刷新/切章回来。
- **代码证据**：服务端明确返回 `status`（`web/server/routes/ai.js:6061-6063`，注释要求前端标记「已中断」），但 `web/client/src/components/Assistant/conversationStore.js:107-156` 没有映射 `status`。
- **同类线索**：7。
- **建议修复方向**：映射 `status` 并在气泡上加「已中断」标记，禁用/弱化「写入正文」「采纳」。

### P2-07 生成失败后刷新，提问和错误一起消失；重生成失败旧回答不回来

- **用户会看到**：一轮生成失败后，界面显示「调用失败：…」；刷新后提问和错误都不见了（服务端删了这条 user 消息）。对旧回答点「重新生成」失败时，屏幕上的旧回答被「调用失败」覆盖，服务端虽已恢复旧回答，但界面要切章/刷新才回来。
- **触发/复现**：断网/模型报错时发送；或对已有回答重新生成时失败。
- **代码证据**：`web/server/routes/ai.js:5603-5612`（失败删用户消息、恢复旧回答）；`web/client/src/components/Assistant/Sidebar.jsx:848-857`（本地覆盖为失败文案）；前端没有在失败后重新拉取会话。
- **同类线索**：生成与中断。
- **建议修复方向**：失败也保留提问（标成失败状态）供重试；重生成失败后前端重新拉取/恢复旧回答，而不是只显示失败文案。

### P2-08 跨章排队消息在删章后永久卡住，只能清空

- **用户会看到**：在 A 章排队了消息，A 章被删除后，队列永远发不出去；切到其他章只看到「有 N 条排队消息属于《A》」和「清空」。
- **触发/复现**：生成中点发送排入队列 → 删除发起章节 → 回到任一章节。
- **代码证据**：`web/client/src/components/Assistant/pendingQueue.js:39-42` 只允许队首属于当前章才发；`web/client/src/components/Assistant/Sidebar.jsx:2447-2470` 跨章时只有「清空」。
- **同类线索**：删除/失效、队列。
- **建议修复方向**：删章时清理该章的排队消息并提示；跨章队列提供「查看/跳到该章/删除该条」。

### P2-09 没有任何审稿意见，仍建议「交给写手按意见润色」

- **用户会看到**：审稿人回复「这章没发现问题」或意见列表为空，交接卡仍显示「意见都是建议级，交给写手按意见润色一版」。
- **触发/复现**：空意见的审稿回复（或审稿人只给了一段总评、没有结构化 findings）。
- **代码证据**：`web/client/src/components/Assistant/handoff.js:21-31`：`hard.length === 0` 时无条件给 writer 这条理由，没有判断 `list.length === 0`。
- **同类线索**：9。
- **建议修复方向**：`findings` 为空时不建议交接，或改为「本章没有待改意见，可以继续写下一段」。

### P2-10 任务书自动用作品大纲当本章任务；删章后取不到上一章

- **用户会看到**：某章没填大纲时，「这一章要发生什么」自动变成整本书的大纲，作者不注意就会按全书大纲写一章；三问的默认值却只用章节标题，两处不一致。删掉中间某章后，后一章的自动填充找不到上一章的角色。
- **触发/复现**：新建章节不填大纲 → 打开任务书；或删除第 2 章后看第 3 章任务书。
- **代码证据**：`web/client/src/components/Assistant/chapterTaskForm.js:121-124`（退到 `work.outline`）、`:128`（用 `seq - 1` 精确找上一章）；与 `kickoffQuestions.js:73-75` 的默认值不一致。
- **同类线索**：1、首章/后续章降级。
- **建议修复方向**：没有章节大纲时不要静默用全书大纲，改为占位提示或让作者确认；找上一章改为「前一个存在的章节」（与 `chapterRecap` 的 `seq <` 查询一致）。

### P2-11 手动切角色不带选中文本，也不提示

- **用户会看到**：正文里选中一段后，直接点「审稿人」或「资料员」页签，AI 不知道你选了什么；只有点段落浮出的「审这段/查资料」才会带上选中文本。
- **触发/复现**：选中正文 → 点顶部角色页签 → 输入「看看这段」。
- **代码证据**：`web/client/src/components/Assistant/Sidebar.jsx:2290` 角色页签只 `role/set`；选中文本只通过 `ct:review-selection` / `ct:research-selection` 进入（`ChapterEditor.jsx:584,597`，`Sidebar.jsx:931-947,955-1005`）。
- **同类线索**：角色与交接。
- **建议修复方向**：切到审稿/资料员时，若编辑器有选中文本，在输入框上方提示「已选中 N 字，发送时会带上」并随请求提交。

### P2-12 记忆降级与「0 条记忆」在界面上不可见

- **用户会看到**：记忆服务没开、超时或本轮没命中时，AI 回答上方完全不显示记忆面板；作者分不清「没有参考」还是「记忆坏了」。
- **触发/复现**：关闭记忆服务或让它超时，再让 AI 续写。
- **代码证据**：`web/client/src/components/Assistant/MemoryPanel.jsx:18-22` 明确「降级不显示任何提示」，`!refs.length` 直接返回 null；`web/client/src/components/Assistant/Sidebar.jsx:578-579` 已保存 `memoryDegraded/memoryReason`，但全文件无渲染。
- **同类线索**：6、8。
- **建议修复方向**：至少区分「本轮没参考记忆」与「记忆服务不可用」；降级用一行轻提示，不打断写作。

### P2-13 没有 AI 配置入口，错误文案却让「去设置页配置 DeepSeek key」

- **用户会看到**：没有模型 key 时提示「没有可用的 AI provider，请到设置页配置 DeepSeek key 或本地 Ollama」，但设置页只有「作品 / 工作记录 / 数据与备份」三个页签，没有模型配置。
- **触发/复现**：未配置 key / key 失效时发送任意消息。
- **代码证据**：`web/server/services/providers/index.js:72`；`web/client/src/pages/SettingsPage.jsx:42-46`。
- **同类线索**：权限/边界。
- **建议修复方向**：要么提供模型配置页（管理员），要么把文案改为「请联系管理员配置模型服务」，并给出当前实际状态。

### P2-14 SSE 401 不触发登录跳转

- **用户会看到**：登录过期后发送消息，右栏显示「调用失败：请求失败（401）」，页面不跳登录；下一次普通请求才触发跳转。
- **触发/复现**：登录态过期后直接发送消息。
- **代码证据**：`web/client/src/api/sse.js:23-32` 只抛普通 Error；`web/client/src/api/client.js:14-22` 的 401 广播只覆盖 axios。
- **同类线索**：未登录/边界。
- **建议修复方向**：`streamPost` 在 401 时同样派发 `auth:unauthorized`，并提示「登录已过期，请重新登录」。

### P2-15 恢复卡不区分「正在写」与「已中断」

- **用户会看到**：另一个标签页正在写这一章时，本页也显示「上次生成中断」，可点「继续生成」再开一轮，可能写出两份。
- **触发/复现**：同一章在两个标签页/两台设备打开，A 标签生成中，B 标签打开该章。
- **代码证据**：`web/client/src/components/Assistant/GenerationResumeCard.jsx:47-57` 不读 `progress.status`；`web/server/services/agent/generationProgress.js:18-19` 有 `running/interrupted` 状态。
- **同类线索**：7、多轮生成。
- **建议修复方向**：`running` 时显示「这一章正在另一个窗口生成」并禁用「继续生成」；给进度加心跳/租约，过期再视为中断。

### P2-16 离开写作页/切换作品不会中止正在跑的生成

- **用户会看到**：生成中切到「我的作品」或别的作品，后台仍继续跑；回到原章可能已生成完，也可能白烧 tokens。
- **触发/复现**：生成中点击左侧作品/返回作品列表。
- **代码证据**：`web/client/src/components/Assistant/Sidebar.jsx:2208-2215` 卸载时只清两个定时器，没有 `abortRef.current.abort()`。
- **同类线索**：生成与中断。
- **建议修复方向**：卸载时中止请求（或明确转为后台任务并在回来时接上进度）；若保留后台生成，要有可见入口。

### P2-17 版本历史只能看单版本纯文本，没有版本对比

- **用户会看到**：版本抽屉能预览某一版，但看不到「这一版和当前/上一版差在哪」；中断的半截稿也没有对照。
- **触发/复现**：打开版本历史 → 预览任意版本。
- **代码证据**：`web/client/src/components/Editor/VersionHistoryPanel.jsx:120-132` 拉单版本内容，`:258-272` 只渲染纯文本。
- **同类线索**：7。
- **建议修复方向**：提供「与当前版本对比」的差异视图（段落级增删）；生成待定稿也复用同一套对比。

### P2-18 「节拍覆盖 / 规划降级」等内部术语直接显示给作者

- **用户会看到**：生成卡片上出现「规划降级：…」「节拍覆盖：3/8」等词，作者不知道「拍」「降级」是什么。
- **触发/复现**：规划降级或节拍未覆盖的生成结果。
- **代码证据**：`web/client/src/components/Assistant/ActionCard.jsx:704-719`；`PLAN_DEGRADED_LABEL` 在同文件顶部。
- **同类线索**：提示文案。
- **建议修复方向**：改成作者语言（「这一段少写了 2 个计划中的情节」「这次没按大纲排，直接写了」），把细节放到展开说明。

---

## 3. 已核对、当前没有发现问题的路径（避免误伤）

- 待定稿逐段取舍、写入前快照、撤销一次写入：`Sidebar.jsx:1390-1425,1582-1600` 设计完整。
- 失效审稿意见不可采纳、勾选自动剔除：`ActionCard.jsx:322,338-359`。
- 交接跨章有拦截：`Sidebar.jsx:1067-1069`。
- 删除作品会显式清理 25 张子表（但缺 P2-04 列的 6 张）：`routes/works.js:64-91,314-318`。
- 删版本导致 AI 基线丢失时服务端有明确 409 文案：`services/aiChanges.js:295-308`。
- 单实例/数据目录保护：`web/server/index.js` 启动检查。

## 4. 建议固化成自动化检查（同一问题第二次出现时）

1. 空章 → 三问 → 开工卡：断言 `what` 不包含章节标题、`mustKeep` 不是写作指令；无大纲时走「先问发生什么」。
2. 空章点审稿：断言服务端返回「先写正文」且不调用模型。
3. 中断：断言已流出文本仍在消息里，`GET /generation` 能返回可预览文本（新增字段后）。
4. 二次整章生成：断言 `replace` 不会只替换单块、`append` 不会追加第二份整章。
5. 删除章节/人物/设定：断言记忆召回不再包含已删来源（含重启后）。
6. 删除作品：断言 `ai_changes/chapter_generation_progress/work_decisions/work_anchor_skeletons/finding_reviews/research_items` 均为 0。
7. 任务书连续性：重新生成/交接/继续生成后，断言 `mustKeep/cast/taboo/targetWords` 仍进入请求。
8. 灵感隔离：作品 A 的灵感不出现在作品 B 的上下文。

## 5. 本轮未做 / 需要实机复核

- 未启动服务、未登录、未在浏览器逐条点击；页面观感描述来自 JSX 与服务端返回字段。
- 记忆 sidecar（openviking）真实故障下的向量残留、重启丢失，需在联调环境复现 P1-08。
- 生成中断的真实时序（客户端断开、服务端 `markInterrupted`、刷新恢复）建议录屏复核 P1-04、P2-06。
- 同一账号多标签页并发生成（P2-15）需要实机双开验证。
