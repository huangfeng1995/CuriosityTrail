# 寻迹 · 最终整体验收报告

- 日期：2026-12-19
- 分支：`feat/quality-gate-v1`（HEAD `47c2536`）；`main` 未改动，未 push
- 范围：只做验收与取证，不改功能。未发现需要现场修改的阻断性机械 bug
- 数据目录：后端全程 `DATA_DIR=/tmp/ct-final-data`（临时库），未使用仓库 `data/`
- 走查产物（截图 / 请求 / DB 证据）：[docs/screenshots/final-acceptance](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance)
- 代码补丁：[patches/quality-gate-v1.patch](computer:///workspace/CuriosityTrail-js94ul9n/patches/quality-gate-v1.patch)

## 一、结论

| 验收项 | 结果 | 证据 |
| --- | --- | --- |
| 1. 最少信息新建作品 → 新建章节 → 任务书自动填充并提交 | 通过 | [01-work-created](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/01-work-created.png)、[02-task-sheet-autofill](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/02-task-sheet-autofill.png)、[03-task-submitted-plan-pass](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/03-task-submitted-plan-pass.png)、[network.json](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/network.json) 第 1 条请求 |
| 2. 计划评审不通过时暂停、不调用写手；改成可过后继续 | 通过（语义层为 mock，见限制） | [04-plan-review-failed](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/04-plan-review-failed.png)、[05-plan-passed-draft-ready](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/05-plan-passed-draft-ready.png)、`checks.json` #8–#11 |
| 3. 整章生成 → 待定稿逐段接受/拒绝 → 只写接受段 → 撤销回生成前 | 通过 | [05](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/05-plan-passed-draft-ready.png)、[06-draft-review-mixed](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/06-draft-review-mixed.png)、[07-applied-only-accepted](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/07-applied-only-accepted.png)、[08-reverted-to-before](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/08-reverted-to-before.png)、`checks.json` #12–#16 |
| 4. 质量徽标：草稿与可交付各一次，原因可点开 | 通过 | [09-quality-pass-badge](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/09-quality-pass-badge.png)、[10-quality-draft-badge](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/10-quality-draft-badge.png)、[quality-seed.json](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/quality-seed.json)、[db-evidence.json](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/db-evidence.json) |
| 5. 中断 → 刷新 → 提示 → 继续只补剩余拍 → 丢弃清理 | 通过 | [11-interrupted-banner](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/11-interrupted-banner.png)、[12-resume-request](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/12-resume-request.png)、[13-after-discard](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/13-after-discard.png)、[progress-seed.txt](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/progress-seed.txt) |
| 6. 全程不碰仓库 data/ | 走查通过（测试套件有既有副作用，见第五节） | [test-summary.txt](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/test-summary.txt) |

自动化检查共 27 条，全部通过（26→27 修正的是验收脚本自身的等待写法，不是产品问题）：

- 检查明细：[checks.json](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/checks.json)

## 二、环境与做法

- 后端：`web/server`，`DATA_DIR=/tmp/ct-final-data PORT=3001 NODE_ENV=development JWT_SECRET=local-acceptance-secret SMS_DEV_CODE=246810 MEMORY_EXTRACT_ENABLED=false npm start`；启动日志明确写着「数据目录: /tmp/ct-final-data」。
- 前端：`web/client npm run dev`，端口 3000，`/api` 代理到 3001。
- 登录：`POST /api/auth/send-code` + `POST /api/auth/login`（开发固定码 246810），浏览器 cookie 会话。
- 浏览器：Playwright 驱动本机 Chrome，1600×950。
- 模型：本机没有 `DEEPSEEK_API_KEY`，Ollama 未运行。按约定，界面走查用 Playwright `page.route('**/api/ai/chat')` 回放 SSE（计划评审通过/不通过、写手整章、续跑），真实前端 + 真实后端其余接口。
- 服务端侧断言（「不调写手」「只补剩余拍」「只写接受段」）另有后端单测作为证据，见第四节。
- 走查脚本为临时文件（`/tmp/ct-final-walk.mjs`、`/tmp/ct-final-seed-quality.js`、`/tmp/ct-final-seed-progress.js`、`/tmp/ct-final-db-evidence.js`），未提交进仓库。

## 三、逐项记录

### 1. 最少信息新建作品 → 新建章节 → 任务书自动填充并提交

- 作品只填书名《验收样书》即创建；章节用空态按钮「新建第一章」创建（服务端默认标题「第 1 章」）。
- 在编辑器「本章大纲」里填入本章大纲（>40 字），保存后重新载入章节，任务书自动填充：
  - 「这一章要发生什么」= 本章大纲原文（`checks.json` #4）
  - 「目标字数」= 5000（`checks.json` #5）
- 点「按任务书开写」发出的请求带结构化 `chapterTask`（`what` / `targetWords`），见 `network.json` 第 1 条；本轮计划评审通过后停在事件链面板（截图 03）。

### 2. 计划评审不通过 → 暂停、不调用写手；改成可过后继续

- 第二次提交回放计划评审不通过：卡片标题「计划评审未过，还没开写」，列出 2 条阻断原因（动机、章末钩子）与 1 条提醒，后面是事件链 4 拍和「已知风险，仍按这版写 / 放弃这次规划」（截图 04）。
- 该轮 SSE 只有 `plan_review` / `plan_ready` / `done`，没有 `action`，页面上没有待定稿（`checks.json` #10）。
- 作者修改任务书的「这一章要发生什么」（补两条事件链约束）后再开写：计划评审通过并直接进入写手，出现待定稿（截图 05，`checks.json` #11）。
- 服务端「评审不过不调写手」由 `web/server/test/planReview.test.js`（四条路径）与 `planPause.test.js` 覆盖，本轮后端全量通过。

### 3. 整章生成 → 逐段接受/拒绝 → 只写接受段 → 撤销

- 待定稿拆成 4 段（正文/对白），默认全接受；取消第 4 段后显示「接受 3/4 段」（截图 06，`checks.json` #12–#13）。
- 点「写入正文（3 段）」：章节 `blocks` 由 1 段变为 4 段（原有 1 段 + 接受的 3 段），被拒绝的第 4 段不在正文中（截图 07，`checks.json` #14–#15）。
- 点「撤销这次写入」：`blocks` 回到 1 段，正文与字数回到生成前（截图 08，`checks.json` #16）。

### 4. 质量徽标（草稿 / 可交付）

- 用真实服务模块 `services/quality/delivery.evaluateDelivery` 对临时库跑两次真实门禁（`chapterWords=1000`）：
  - 876 字、无黑名单 → `pass`，`reasons=[]`
  - 79 字、含「嘴角勾起 / 眼底闪过」→ `draft`，原因：字数区间、黑名单词
  - 明细：[quality-seed.json](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/quality-seed.json)，库内记录见 `db-evidence.json` 的 `qualityRuns`
- 刷新后在章节标题旁看到「可交付」「草稿」徽标，点开弹层分别显示「最近一次交付检查没有硬伤」与两条具体原因（截图 09、10，`checks.json` #19–#22）。

### 5. 中断 → 刷新 → 提示 → 继续 → 丢弃

- 用真实服务模块 `services/agent/generationProgress.save` 向临时库写一条 `interrupted` 进度（2/4 拍、76 字部分正文），见 `progress-seed.txt`。
- 刷新并进入该章：输入区出现「上次生成中断 · 已写 2/4 拍 · 约 72 字」和「继续生成 / 丢弃」（截图 11，`checks.json` #24）。
- 点「继续生成」：请求带 `resumeGeneration: true`（`network.json` 第 4 条，`checks.json` #25），回放的 `resume_state` 声明已完成 2 拍、剩余 B3/B4；写手只回后半段，进入待定稿（截图 12，`checks.json` #26）。
- 点「丢弃」：提示消失，`GET /api/chapters/:id/generation` 返回 204，库中进度行数 0（截图 13，`checks.json` #27；`db-evidence.json` 的 `generationProgress: []`）。

### 6. 不碰仓库 data/

- 后端启动日志：数据目录 `/tmp/ct-final-data`；临时库证据都来自该目录（`db-evidence.json` 的 `dataDir`）。
- 仓库 `data/curiosity.db` 的 mtime：走查前 `14:18:33`，走查结束后仍为 `14:18:33`（走查期间 14:26–14:29 未变化）。
- 注意事项见第五节「发现」。

## 四、测试与构建数字

| 命令 | 结果 |
| --- | --- |
| `cd web/server && npm test` | 984 用例，981 通过，0 失败，3 跳过，92.4s，exit=0 |
| `cd web/client && npm test` | 210 用例，210 通过，0 失败，14.7s，exit=0 |
| `cd web/client && npm run build` | 成功，9.89s，exit=0 |

- 后端 3 条跳过是基线用例需要真实范文 `docs/superpowers/baseline/sample.md`，仓库没有该文件（既有行为，非本轮引入）。
- 原始记录：[test-summary.txt](computer:///workspace/CuriosityTrail-js94ul9n/docs/screenshots/final-acceptance/test-summary.txt)

## 五、发现与限制

### 发现（未修改，非阻断，避免扩范围）

- **后端单测会碰仓库 `data/`**：`test/citations.test.js` 与 `test/memoryThreshold.test.js` 没有设置 `DATA_DIR`，它们间接加载 `database.js`，所以 `npm test` 会初始化/关闭默认数据目录下的库。实测 `data/curiosity.db` mtime 从 `14:18:33` 变成 `14:31:14`（全量单测结束时）。这是既有测试隔离缺口，不影响本次走查（走查期间 mtime 未变），但违反「测试不碰仓库数据」的期望，建议后续单开一条清理：给这两个文件加 `test/helpers.js` 的临时目录。
- **任务书自动填充时机**：自动填充在「章节载入」时执行，所以本轮是「建章 → 填本章大纲 → 重新载入章节」后才看到填充结果。这是现有交互，不是本轮改动。

### 限制

- 界面走查的模型输出是浏览器内 mock SSE（无 API key）：计划评审的语义层、写手真实文风与质量未验证；计划评审的确定性规则与「评不过不调写手」由后端单测覆盖。
- 质量门禁记录由临时脚本调用真实 `evaluateDelivery` 写入临时库；线上触发点在 `routes/ai.js` 交付链路，本轮没有用真实模型跑完整交付。
- 中断进度行由真实 `generationProgress.save` 写入临时库，不是「真实模型生成到一半断网」；「继续只补剩余拍」的服务端行为由 `test/generationResume.test.js` 覆盖。
- mock 回放不会像服务端那样在交付时清进度行，所以截图 12 里提示仍在；点「丢弃」后接口 204、库中无行（截图 13）。
- 行内改写不记录中断进度；服务重启后不自动续跑；`running` 状态在崩溃后不会自动改判 `interrupted`（既有声明，本轮未改）。
- 未 push（沙箱无 GitHub 凭据）；`main` 未改动。

## 六、分支与提交

`git log --oneline main..HEAD`：

```
47c2536 feat(workspace): 整章起稿的中断续跑
da17a2e fix(quality): 复查不可信时按未知处理，不把硬伤记成已修复
bb6a5e4 fix(quality): 修掉写后自审的未定义变量与缺失的测试 helper
f4c1ec9 feat(workspace): 本章任务书与整章逐段审阅
2c3d13e feat(plan): 动笔前的计划评审，不通过不硬写
861731a feat: update workspace
acf882b feat(quality): 交付质量门禁与可运行基线样本
```

`git diff --stat main...HEAD`：`53 files changed, 6349 insertions(+), 60 deletions(-)`

## 七、补丁

- 文件：`/workspace/CuriosityTrail-js94ul9n/patches/quality-gate-v1.patch`（2.7 MB）
- 生成方式：`git diff --binary main...HEAD > patches/quality-gate-v1.patch`（相对 `main` 的完整改动，含 7 个提交的差异；带 `--binary` 以便分支里已提交的截图也能一起应用）
- 已用 `git apply --check --reverse` 校验：补丁与当前 HEAD 一致
- 链接：[quality-gate-v1.patch](computer:///workspace/CuriosityTrail-js94ul9n/patches/quality-gate-v1.patch)

## 八、复现

```bash
# 后端（临时库）
cd web/server
DATA_DIR=/tmp/ct-final-data PORT=3001 NODE_ENV=development \
JWT_SECRET=local-acceptance-secret SMS_DEV_CODE=246810 \
MEMORY_EXTRACT_ENABLED=false npm start

# 前端
cd web/client && npm run dev   # http://127.0.0.1:3000

# 走查与取证（临时脚本，不在仓库内）
node /tmp/ct-final-walk.mjs
node /tmp/ct-final-db-evidence.js

# 测试与构建
cd web/server && npm test
cd web/client && npm test && npm run build
```
