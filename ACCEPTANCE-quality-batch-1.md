# 验收报告：质量专项（第一批）release/quality-batch-1

- 验收对象：`release/quality-batch-1`，HEAD = `9527223`，基线 `release/assistant-ux-v1.4` = `1d0a5c8`
- 验收方式：独立复验（拉取 bundle、跑真实测试与门禁、逐条查代码/测试），不采用开发自述
- 验收环境：Node **v22.23.4**（仓库/CI 口径为 Node 20，见“限制”）、npm 10.9.9
- 拉取结果：`git bundle list-heads` 得到真实 ref `refs/heads/release/quality-batch-1` → `9527223`，与预期一致；bundle 可用，未使用 patch
- 本报告文件未 `git add`、未提交、未推送；未改任何被测代码

## 一、结论

**有条件通过。**

代码层 7 条标准均有真实实现与回归测试支撑，两次全量测试与两关门禁结果稳定一致；但两项依赖外部条件的内容无法在本沙箱内验证（真实模型改写/评审、1 号基准正文），需补齐后复验。

## 二、基座 / 提交 / 产物核对

| 核对项 | 期望 | 实际 | 判定 |
|---|---|---|---|
| 基座是 HEAD 祖先 | `1d0a5c8` 为祖先 | `merge-base --is-ancestor` 通过 | 通过 |
| HEAD | `9527223` | `9527223` | 通过 |
| 提交数 | 7 | 7 | 通过 |
| 改动文件数 | 21 | 21 | 通过 |
| 提交/整树含验收产物 | 0 命中 | `docs/screenshots`/`docs/acceptance`/`patches`/`smoke-evidence`/`verify-screenshots` 在提交范围与 HEAD 整树均 0 命中 | 通过 |

## 三、后端单测（`cd web/server && npm ci && npm test`）

| 轮次 | tests | pass | fail | skipped | cancelled | exit |
|---|---|---|---|---|---|---|
| 第 1 次 | 1125 | 1122 | 0 | 3 | 0 | 0 |
| 第 2 次 | 1125 | 1122 | 0 | 3 | 0 | 0 |

两次计数完全一致，与开发自报 1125/1122/0/3 一致。3 个跳过均为既有条件缺失：`需要 docs/superpowers/baseline/sample.md（版权原因不入库）`，与本批改动无关。

## 四、质量门禁两关（仓库现有脚本 `scripts/quality-gate.js`）

| 样本 | 命令要点 | exit | status | reasons | 两次 JSON |
|---|---|---|---|---|---|
| 干净样本 `test/fixtures/baseline/sample.md` | `--chapter-words 924`（按样本自身字数） | 0 | pass | **0 条** | 两次一致 |
| 硬伤样本 `test/fixtures/quality/failing.md` | 默认口径 | 1 | draft | **4 条**（字数 block、黑名单 block、重复 warn、数字 block） | 两次一致 |

说明：干净样本用默认 5047 字口径会仅因“字数区间”判 draft（924 字），这是样本长度与目标字数不一致所致，非逻辑缺陷；按其自身字数口径跑即 exit 0、0 条原因。硬伤样本的重复项正确降级为 `warn`，不参与拦交付。

## 五、7 条验收标准逐条证据

| # | 标准 | 真实证据（文件:行 / 测试） | 判定 |
|---|---|---|---|
| 1 | 重复不设次数阈值、只出“疑似重复对”、不拦交付；`repetitionMeaning` 逐次判含义 | 门禁 [gate.js](file:///workspace/CuriosityTrail-b1man6tz/web/server/services/quality/gate.js#L418-L434)（`severity:'warn'`、`blocking:false`、逐对 question“含义一样吗”）；规则 [qualityReview.js](file:///workspace/CuriosityTrail-b1man6tz/web/server/services/agent/qualityReview.js#L154-L162)（含“锁扣第一次不严=掩饰、第三次不严=知道自己在掩饰”原文）；测试 [qualityBatch1.test.js](file:///workspace/CuriosityTrail-b1man6tz/web/server/test/qualityBatch1.test.js#L59-L100) | 通过（确定性部分）；`repetitionMeaning` 为 model 规则，真实模型判定未验证 |
| 2 | `causalChain`：关键动作有触发/前置 + 确定性候选 | 规则 [qualityReview.js](file:///workspace/CuriosityTrail-b1man6tz/web/server/services/agent/qualityReview.js#L163-L170)；候选动作/触发词与检测 [同文件 L366-L432](file:///workspace/CuriosityTrail-b1man6tz/web/server/services/agent/qualityReview.js#L366-L432)；测试 [L161-L190](file:///workspace/CuriosityTrail-b1man6tz/web/server/test/qualityBatch1.test.js#L161-L190) | 通过 |
| 3 | `characterIntro`：首次出场可感知 + 首现段候选 | 规则 [L171-L178](file:///workspace/CuriosityTrail-b1man6tz/web/server/services/agent/qualityReview.js#L171-L178)；候选检测 [L434-L454](file:///workspace/CuriosityTrail-b1man6tz/web/server/services/agent/qualityReview.js#L434-L454)；测试 [L170-L179](file:///workspace/CuriosityTrail-b1man6tz/web/server/test/qualityBatch1.test.js#L170-L179) | 通过 |
| 4 | `term_outside_card` 命中/拦截 + `allow_near` 放行正确称谓 | [anchorCheck.js L182-L190](file:///workspace/CuriosityTrail-b1man6tz/web/server/services/pipeline/anchorCheck.js#L182-L190)（同句含 `allow_near` 即不报）；[anchors.js L69-L78](file:///workspace/CuriosityTrail-b1man6tz/web/server/services/pipeline/anchors.js#L69-L78)（缺词表降级 manual_only）；block 严重度 [qualityReview.js L706-L707](file:///workspace/CuriosityTrail-b1man6tz/web/server/services/agent/qualityReview.js#L706-L707)；测试 [L124-L155](file:///workspace/CuriosityTrail-b1man6tz/web/server/test/qualityBatch1.test.js#L124-L155) | 通过 |
| 5 | 结构：每章至少一场当面戏且局面变化；brief `onstage`、拍表 `delta.from→to`、起稿全章要求、`onstageOpponent`/`sceneDelta` 规则 | brief `onstage`/硬覆盖 [planBrief.js L16,L121,L503-L516,L979-L988](file:///workspace/CuriosityTrail-b1man6tz/web/server/services/agent/planBrief.js#L121)；拍表 requirement+校验 [beatPlan.js L405-L406,L985-L988](file:///workspace/CuriosityTrail-b1man6tz/web/server/services/agent/beatPlan.js#L985-L988)；起稿全章契约 [segmentWriter.js L161-L168,L1441,L1797](file:///workspace/CuriosityTrail-b1man6tz/web/server/services/agent/segmentWriter.js#L161-L168)；规则 [qualityReview.js L180-L194](file:///workspace/CuriosityTrail-b1man6tz/web/server/services/agent/qualityReview.js#L180-L194)；测试 [L276-L310](file:///workspace/CuriosityTrail-b1man6tz/web/server/test/qualityBatch1.test.js#L276-L310) | 通过 |
| 6 | 基线判分：减分项 + 加分项 C1–C3 | [judge.js L110-L136](file:///workspace/CuriosityTrail-b1man6tz/web/server/services/baseline/judge.js#L110-L136)（BONUS_ITEMS）、[L357-L414](file:///workspace/CuriosityTrail-b1man6tz/web/server/services/baseline/judge.js#L357-L414)（bonusScore，独立于 overall）；测试 [L246-L270](file:///workspace/CuriosityTrail-b1man6tz/web/server/test/qualityBatch1.test.js#L246-L270) | 通过 |
| 7 | 基准标注：1 号只覆盖内耗型；2 号仅指标/结构/少量锚点、无全文 | [cases.js BASELINE_SAMPLES](file:///workspace/CuriosityTrail-b1man6tz/web/server/services/baseline/cases.js#L399-L500)；1/2 号正文均为纯占位注释，`loadBaseline()` 返回 `available:false`（实跑确认 reason=“只有占位注释，正文待提供”）；2 号 metrics=45/112/29.5/12.3、anchors=`杨平/雪/鹿/射`，无全文；测试 [L316-L347](file:///workspace/CuriosityTrail-b1man6tz/web/server/test/qualityBatch1.test.js#L316-L347) | 元数据/占位通过；1 号正文未落，需补后复验（见未完成项） |

关键实跑结论（独立脚本）：`RULE_DEFS=24`；5 条新规则 `RULE_SEVERITY_CAP` 均为 `warn`；`checkDuplicate` 返回 `blocking=false / severity=warn / status=fail` 且逐对给出“含义一样吗”问题；两个 baseline 均 `available=false`。

## 六、前端（未改动）

`git diff 1d0a5c8..HEAD` 中 `web/client` 改动数为 0，故前端单测/E2E 不属于本次被测范围变更；另跑一次构建作回归：`npm ci` + `npm run build` **成功**（5875 modules，exit 0，仅有既有的 chunk>500kB 提示）。前端单测/E2E 未专门运行（与本批无关，如需全量回归可另行安排）。

## 七、发现的问题（退回开发）

1. **[P3｜格式]** `web/server/services/agent/segmentWriter.js:168` 注释与声明挤在同一行：
   `/** 整段去重时只处理够长的段落…… */const MIN_DEDUPE_PARAGRAPH_CHARS = 12;`
   由本批插入 `ONSTAGE_CONTRACT` 时拼接产生。功能与测试均不受影响，建议开发顺手拆行（机械性格式问题，未擅自修改）。
   - 复现：`git diff 1d0a5c8..HEAD -- web/server/services/agent/segmentWriter.js`，看 `MIN_DEDUPE_PARAGRAPH_CHARS` 定义行。

未发现逻辑性缺陷；未发现改动越界（仅 21 个 server 文件，未触碰 `data/`、未引入多实例）。

## 八、未完成项与限制

| 项 | 说明 | 状态 |
|---|---|---|
| 真实模型重写/评审 | 沙箱无 `DEEPSEEK_API_KEY`，未调用也未伪造；`repetitionMeaning`/`causalChain`/`characterIntro`/`onstageOpponent`/`sceneDelta` 的 model 判定效果待真实模型验证 | **未验证** |
| 1 号基准正文 | 目前仅占位 + 批注要点，`available:false`；需正文补齐后才能做真实跑分与 C1–C3 打分 | **未完成，正文补齐后需复验** |
| Node 版本 | 本机 Node 22 跑通；CI 为 Node 20，建议在 Node 20 复跑一次确认计数一致 | 建议补跑 |

## 九、提交中是否含验收产物

**否。** 7 个提交、21 个文件均为代码/测试/基准占位，未包含 `docs/screenshots`、`docs/acceptance`、`patches`、`smoke-evidence`、`verify-screenshots` 等验收产物；本报告文件为工作区未跟踪文件，未提交。
