# 历史悬疑创作流水线（项目级可选模板）

> 日期：2026-11-03
> 性质：**只读设计**。本文只描述实现，不改业务代码、不提交 git。
> 范围：历史悬疑题材的七步创作方法如何在现有产品里落地；锚点库、章末断言、知情矩阵、证据台账、设定压力测试、关键抉择暂停点。
> 关系：不推翻 `docs/superpowers/specs/2026-10-31-writing-quality-diagnosis-design.md`（下称「10-31 文档」）。本文复用其 J 节节拍规划、H 节验收习惯、E0 卡片闭环、B.3 范文锚点、I 节档位，只做**增量**。
> **编号约定**：本文节号用 `P.x`，任务号用 `HP1–HP14`，验收号用 `PV1–PV12`，避免与 10-31 文档的 `A–J`、`T0–T8`、`H.2 A/B/C` 冲突。

---

## 结论先行

1. **这是项目级模板，不是平台流程。** 开关落在 `works.template`，只有一个判定点 `isPipelineEnabled(work)`。关闭时 `assembleContext` 不产生任何额外查询、不注入任何新段落，行为与今天逐字节一致（PV1 可断言）。
2. **阶段一只做两件事：锚点库 + 章末断言、知情矩阵 + 证据台账。** 前者解决「写崩正史」，后者解决「模型忘了此人此刻不知情」。这两件是全部七步里唯一能给出机器可复现结论的部分，其余三步（压力测试、暂停点、主观自查）留到阶段二/三。
3. **不新造一套世界状态。** 静态人设（立场、底线、弱点、正史/虚构）扩展进 `characters`；跨章变化的「谁知道什么」用事件式的 `knowledge_matrix` 增量行；证据挂在事实单元上。长期记忆只做召回，不做权威源——权威源永远是结构化表。

**最容易被做歪的两点**（详见 P.3、P.6）：

- 把锚点当自由文本存，章末再让模型读一遍判断「有没有违锚点」。那样既不可复现、又慢、还会把「模型没看出来」当成「没写崩」。锚点必须带**可执行断言投影**（`rule_type + params`），断言器是本地纯函数。
- 知情矩阵按「角色 × 事实 × 每一章」全量落行。那是 O(人数×秘密数×章数) 的表，永远写不全，还会让「第二章不该知道」因为漏行而失效。必须**只记状态变化点**，读第 N 章时取 `chapter_seq <= N - 1` 的最后一条（`chapter_seq = N` 表示该章写完后才生效）。

---

## P.0 术语

| 术语 | 含义 | 与现有概念的区分 |
|---|---|---|
| **锚点** | 一条可核对的史实断言（人物生卒、事件结局、官职年号、地理行政），带出处与置信档 | 与 `reference_anchors`（范文文风锚点）**不是一回事**，后者是「怎么写」，前者是「不能写错什么」 |
| **空白区** | 正史无载、可合法虚构的区间 | 单独成表，不混进锚点库；它是原创暗线的许可范围 |
| **断言投影** | 锚点在本章可机器执行的检查规则（`rule_type + params`） | 锚点正文（`claim`）给人读、给模型看；投影给代码跑 |
| **事实单元** | 一条秘密被拆出的最小可被告知单位（`story_facts`） | 「秘密」是叙事概念，事实单元是矩阵的行 |
| **知情矩阵** | 角色 × 事实 × 章末状态的增量记录 | 不是人物卡的性格描述，是**信息边界** |
| **证据台账** | 某个事实的物证/人证：在谁手上、被谁见过、何时暴露 | 与 `plot_cards` 的伏笔卡互补，不替代 |
| **知情边界** | 写第 N 章时注入的那段「谁已知/谁未知/本章允许揭示什么」 | 只在模板启用时注入 |

---

## P.1 七步方法论 → 六个可交付模块

| 用户步骤 | 产品化后的形态 | 阶段 | 复用的现有能力 |
|---|---|---|---|
| 1 选时代 + 锁锚点 | **锚点库**（三档置信、必须有出处）+ **空白区表** | 一 | `settings` 卡片、`consistency` 规则层 |
| 2 设计核心诡计 | **设定压力测试**（不生成诡计，只穷举破绽 + 最早穿帮章 + 修补方案） | 二 | 审稿人角色、`card_proposals` 的「提案不直写事实」原则 |
| 3 人物表 + 知情层级 | **人物卡扩展字段**（正史/虚构、立场、底线、弱点）+ **知情矩阵** | 一 | `characters` 表与卡片编辑 UI |
| 4 时间线对照 | **断言投影 + 章末机器比对**，命中报原句 | 一 | `consistency.runRuleChecks` |
| 5 分卷大纲 + 单章悬念 | 复用 J 节节拍表；新增节拍类型 `险露`（每章差点暴露） | 三（类型扩展） | `beatPlan.js` 的 `BEAT_TYPES` |
| 6 人机分工写正文 | **关键抉择暂停点**：规划识别到 `决定` 型关键拍 → 给 2–3 个选项 → 选定再写 | 三 | J.3 规划步、`chapter_plans` |
| 7 写后自查 | 拆**可断言类**（本地规则）+ **主观类**（模型判断但必须附证据句） | 一（可断言）/ 二（主观） | `checkConsistency` 技能、`beatPlan.checkBeatCoverage` 的证据句规则 |

阶段划分与用户给定一致：**一 = 锚点库 + 章末断言 + 知情矩阵 + 证据台账；二 = 压力测试；三 = 暂停点（含 `险露` 节拍类型）**。

### P.1.1 明确不做的事

- 不让模型构思核心诡计。压力测试的产物是**风险清单**，不是剧情方案；模型给出修补方向后，由作者定稿。
- 不做「自动改写正文」来修复违锚点。命中只报原句 + 建议，改不改由作者决定（与 E0 的「提案不直写」一致）。
- 不把锚点/知情矩阵塞进 `memory_chunks`。该表 `source_type` 是 CHECK 约束，扩展要重建表并触发全量重建索引，代价与收益不成比例（见 P.4.4）。
- 不在阶段一改正文输出协议（沿用 10-31 文档决策 5）。

---

## P.2 现状盘点：复用 / 扩展 / 新增

| 现有物 | 位置 | 结论 | 说明 |
|---|---|---|---|
| `characters` | [database.js](file:///Users/openclaw/Documents/trae_projects/CuriosityTrail/web/server/database.js#L163-L181) | **扩展 4 列** | `canon / stance / bottom_line / weakness`；不改主键、不改现有列 |
| `settings` | [database.js](file:///Users/openclaw/Documents/trae_projects/CuriosityTrail/web/server/database.js#L184-L196) | **复用** | 年号、地理、官职、制度作为设定卡；锚点库不替代它 |
| `plot_cards` | [database.js](file:///Users/openclaw/Documents/trae_projects/CuriosityTrail/web/server/database.js#L130-L144) | **复用** | 伏笔/节点卡照旧；证据台账是另一维度（证据在哪、谁见过） |
| `card_proposals` | [database.js](file:///Users/openclaw/Documents/trae_projects/CuriosityTrail/web/server/database.js#L209-L227) | **复用原则，不扩 kind** | `kind` 是 CHECK 三值，加值要重建表；知情更新走独立表 + 独立路由 |
| `reference_anchors` | [database.js](file:///Users/openclaw/Documents/trae_projects/CuriosityTrail/web/server/database.js#L410-L418) | **复用** | 文风范文锚点，与史实锚点并存、互不干扰 |
| `memory_chunks` | [database.js](file:///Users/openclaw/Documents/trae_projects/CuriosityTrail/web/server/database.js#L315-L341) | **不改** | 只做召回；权威状态在结构化表 |
| `assembleContext` | [context.js](file:///Users/openclaw/Documents/trae_projects/CuriosityTrail/web/server/services/context.js#L340-L718) | **新增两个固定分区** | 在人物层之后插入「历史锚点」「本章知情边界」 |
| `beatPlan.js` | [beatPlan.js](file:///Users/openclaw/Documents/trae_projects/CuriosityTrail/web/server/services/agent/beatPlan.js#L19-L56) | **阶段三扩展** | 加 `险露` 类型与可选 `options[]`；阶段一/二不动 |
| `consistency.runRuleChecks` | [consistency.js](file:///Users/openclaw/Documents/trae_projects/CuriosityTrail/web/server/services/consistency.js#L79-L183) | **注册新规则** | 锚点检查作为其第 6 类规则，不另起报告接口 |
| `works` | [database.js](file:///Users/openclaw/Documents/trae_projects/CuriosityTrail/web/server/database.js#L80-L90) | **新增 1 列** | `template TEXT DEFAULT ''` |
| `chapter_plans` | **不存在** | **阶段三新增** | 10-31 文档提到过它，但代码里没有这张表；不要在实现时假设它已存在 |

---

## P.3 启用与关闭

### P.3.1 开关

```sql
ALTER TABLE works ADD COLUMN template TEXT NOT NULL DEFAULT '';
```

取值只允许两种：`''`（未启用）/ `'history_thriller'`。用**白名单常量**而不是布尔，是为了之后加「推理」「武侠」模板时不需要再改列。

```js
// web/server/services/pipeline/gate.js
const TEMPLATES = new Set(['history_thriller']);
function isPipelineEnabled(work) {
  return Boolean(work && TEMPLATES.has(work.template));
}
```

### P.3.2 唯一判定点

`assembleContext` 已经在第 1 层取过 `works` 行（[context.js](file:///Users/openclaw/Documents/trae_projects/CuriosityTrail/web/server/services/context.js#L392-L396)）。模板判定**只用这一行**，不新增查询：

```js
const pipelineOn = isPipelineEnabled(work);
if (pipelineOn) {
   // 取锚点（1 次 SELECT）、取知情边界（2 次 SELECT）
}   // 未启用时这一段整块跳过
```

写入侧（章末断言、知情抽取、暂停点）同样先读 `works.template`，未启用直接 return。

### P.3.3 关闭后的行为必须「完全不变」

关闭定义：`template = ''`。要求：

1. `assembleContext` 返回的 `messages[0].content` 与启用前**字符串完全相同**（不是「差不多」）。用同一份数据、同一轮请求做 shadow 对比即可断言（PV1）。
2. `meta` 只多一个 `pipeline: false` 字段；前端不读它就不受影响。
3. 章末不跑断言、不跑知情抽取、不发 `anchor_violation` 事件、不加徽标；`/api/ai/chat` 的 SSE 事件序列不变。
4. 三张新表存在但为空；`characters` 新增 4 列全为 NULL，`formatCharacter` 不输出空字段（现有实现只 `if (value)`，天然兼容）。

### P.3.4 启用入口

- 后端：`PUT /api/works/:id` 增加可选字段 `template`，白名单校验，非法值 400。
- 前端：作品设置页加一栏「创作模板」，默认「无」。选「历史悬疑」时二次确认文案：**「启用后会额外注入史实锚点与知情边界，并启用章末断言。可随时关闭，关闭后恢复到当前行为。」**
- 新建作品时也可以用 `POST /api/works` 的 `template` 直接带上。

---

## P.4 数据模型

### P.4.1 迁移原则

- `SCHEMA_VERSION` 从 **7 → 8**（[database.js](file:///Users/openclaw/Documents/trae_projects/CuriosityTrail/web/server/database.js#L32-L32)）。
- 新表全部写进 `SCHEMA` 常量，`CREATE TABLE IF NOT EXISTS`，**不删任何表**。
- 新列用 `ensureColumn` 补（沿用 [database.js](file:///Users/openclaw/Documents/trae_projects/CuriosityTrail/web/server/database.js#L450-L467) 的既有机制）。
- 三张核心表都对 `works(id)` 做 `ON DELETE CASCADE`：删作品即清空，不需要额外的清理钩子。

### P.4.2 锚点库与空白区

```sql
CREATE TABLE IF NOT EXISTS work_anchors (
  id            TEXT PRIMARY KEY,
  work_id       TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL CHECK (kind IN ('event','person','time','place','office','custom')),
  subject       TEXT NOT NULL,              -- 主实体：曹操 / 建安四年 / 司空
  claim         TEXT NOT NULL,              -- 供人读、供模型读的一句断言
  confidence    TEXT NOT NULL CHECK (confidence IN ('sourced','inferable','blank')),
  source_title  TEXT,                       -- 书名 / 篇名
  source_locator TEXT,                      -- 卷次 / 条目
  source_quote  TEXT,                       -- 原文摘录，≤200 字
  rules         TEXT NOT NULL DEFAULT '[]', -- 断言投影 JSON 数组，见 P.5.4
  immutable     INTEGER NOT NULL DEFAULT 1,
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','active','rejected')),
  created_at    TEXT NOT NULL,
  modified_at   TEXT NOT NULL,
  CHECK (confidence <> 'sourced'
         OR (source_title IS NOT NULL AND source_title <> ''
             AND source_locator IS NOT NULL AND source_locator <> '')),
  CHECK (confidence <> 'blank' OR immutable = 0)
);
CREATE INDEX IF NOT EXISTS idx_work_anchors
  ON work_anchors (work_id, status, kind);

CREATE TABLE IF NOT EXISTS work_blank_areas (
  id          TEXT PRIMARY KEY,
  work_id     TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  topic       TEXT NOT NULL,       -- 哪一段史料空白
  why_blank   TEXT,                -- 为什么无载（亡佚/未记/争议）
  usable_for  TEXT,                -- 作者可在此虚构什么
  status      TEXT NOT NULL DEFAULT 'active'
              CHECK (status IN ('active','closed')),
  created_at  TEXT NOT NULL,
  modified_at TEXT NOT NULL
);
```

**两条 CHECK 是设计的一部分，不是装饰**：

- `sourced` 没有书名+条目，数据库直接拒绝——「无出处不得入锚点库为事实」不靠代码自觉。
- `blank` 强制 `immutable = 0`——空白区天然不可作为「不可变校验器」，从数据层杜绝误用。

`rules` 存 JSON 数组，元素形状见 P.5.4。锚点若只有 `claim` 而无 `rules`，落库时补 `[{"rule_type":"manual_only"}]`，并在 UI 标「仅人工核对」，不计入可断言验收。

### P.4.3 知情矩阵与证据台账

```sql
-- 秘密的叙事容器
CREATE TABLE IF NOT EXISTS story_secrets (
  id          TEXT PRIMARY KEY,
  work_id     TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  content     TEXT NOT NULL,
  reveal_seq  INTEGER,             -- 计划揭示的章序，可空
  status      TEXT NOT NULL DEFAULT 'active'
              CHECK (status IN ('active','revealed','dropped')),
  created_at  TEXT NOT NULL,
  modified_at TEXT NOT NULL
);

-- 事实单元：秘密被拆成的最小可被告知单位
CREATE TABLE IF NOT EXISTS story_facts (
  id          TEXT PRIMARY KEY,
  work_id     TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  secret_id   TEXT REFERENCES story_secrets(id) ON DELETE CASCADE,
  part_no     INTEGER NOT NULL DEFAULT 1,
  content     TEXT NOT NULL,       -- 「杨俊此行是替司空来押人，不是升迁」
  keywords    TEXT,                -- 供注入后自检用的 2–4 个关键词，逗号分隔
  created_at  TEXT NOT NULL,
  modified_at TEXT NOT NULL
);

-- 知情矩阵：只记变化点
CREATE TABLE IF NOT EXISTS knowledge_matrix (
  id            TEXT PRIMARY KEY,
  work_id       TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  character_id  TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  fact_id       TEXT NOT NULL REFERENCES story_facts(id) ON DELETE CASCADE,
  chapter_seq   INTEGER NOT NULL,   -- 该状态在这一章「结束时」生效
  state         TEXT NOT NULL CHECK (state IN
                  ('suspects','partial','knows','exposed')),
  evidence_id   TEXT,
  source_chapter_id TEXT,
  note          TEXT,
  created_at    TEXT NOT NULL,
  UNIQUE (character_id, fact_id, chapter_seq)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_lookup
  ON knowledge_matrix (work_id, character_id, chapter_seq);

-- 证据台账
CREATE TABLE IF NOT EXISTS evidence_items (
  id            TEXT PRIMARY KEY,
  work_id       TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  fact_id       TEXT REFERENCES story_facts(id) ON DELETE SET NULL,
  title         TEXT NOT NULL,
  description   TEXT,
  holder_character_id TEXT REFERENCES characters(id) ON DELETE SET NULL,
  holder_kind   TEXT NOT NULL DEFAULT 'character'
                CHECK (holder_kind IN ('character','place','none')),
  seen_by       TEXT NOT NULL DEFAULT '[]',  -- 角色 id 的 JSON 数组
  acquired_seq  INTEGER,
  exposed_seq   INTEGER,                    -- 何时被不应知情者看到
  destroyed_seq INTEGER,
  status        TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active','destroyed','exposed')),
  created_at    TEXT NOT NULL,
  modified_at   TEXT NOT NULL
);
```

**为什么不全量落行**：`state` 的基线是 `unknown`（隐含，不落行）。只有发生 `unknown → suspects/partial/knows/exposed` 或后续升级时才写一行。第 N 章读到的状态 = 该角色该事实 `chapter_seq <= N - 1` 的**最后一行**（`chapter_seq = N` 的行要到第 N+1 章才可见）；无行即 `unknown`。这样表的大小与「实际发生的认知变化次数」同阶，而不是与「人数 × 事实数 × 章数」同阶。

**语义边界（必须写死，否则测试无法判定）**：`chapter_seq = N` 表示「这一章写完后，该角色知道了」。因此生成第 N 章时只能读到 `chapter_seq <= N - 1` 的行。同一章内的「当场得知」由本章节拍表授权（见 P.6.4），不预先落库。

### P.4.4 刻意不做的扩展

| 候选 | 不做的理由 |
|---|---|
| 给 `memory_chunks.source_type` 加 `anchor` / `knowledge` | CHECK 约束改动需要重建表，且重建会触发全量重索引；锚点与知情是**权威状态**，本就不该依赖召回 |
| 给 `card_proposals.kind` 加 `risk` / `knowledge` | 同样是 CHECK 重建；且这两类不是「待确认卡片」，语义不同（一个是提案，一个是风险/状态） |
| 另建 `pipeline_state` 总表存「世界状态」 | 会与 `characters` / `settings` 双写，必然漂移；权威数据分散在各自的领域表里 |
| 用 `chapter_plans` 存阶段一/二的数据 | 它只为阶段三的暂停点服务，存节拍表 JSON 与选项状态 |

### P.4.5 回滚

1. 功能回滚：把所有作品的 `template` 置空 → 所有注入与检查整块跳过（代码里的 gate 是唯一入口）。
2. 代码回滚：新路由未挂载、新模块无人引用，旧代码不认识新表；`characters` 多出的 4 列对 `formatCharacter` 无影响（空值不输出）。
3. 数据回滚：三张表可以就地保留为空表，不必删。真要删，按依赖顺序 `knowledge_matrix → evidence_items → story_facts → story_secrets`；`work_anchors / work_blank_areas` 直接删。
4. `works.template` 列不删：SQLite 删列有版本要求，且留一个空列无副作用。

---

## P.5 阶段一 A：锚点库 + 章末断言

### P.5.1 三档置信与入库规则

| 档 | 判定 | 落库要求 | 注入标记 | 可断言 |
|---|---|---|---|---|
| `sourced`（有出处） | 能在书名+卷次/条目指到原句 | 必须有 `source_title` + `source_locator`；建议带 `source_quote` | `[有出处]` | 是（须有 rules） |
| `inferable`（可推定） | 由两条以上有出处事实可推出，或学界通行说法 | 必须写 `source_title`（可只到书名） | `[可推定]` | 是（须有 rules），命中按「提示」级 |
| `blank`（纯空白） | 史料无载 | 强制 `immutable = 0`，并同步写一条 `work_blank_areas` | `[空白·可虚构]` | 否（只做 blank_guard） |

**入库状态机**：`pending → active`（作者确认）/ `pending → rejected`（丢弃）/ `active → rejected`（撤下）。只有 `active` 参与注入与断言。

### P.5.2 AI 整理的导入流程（人是闸门）

```
POST /api/pipeline/:workId/anchors/draft
  body: { topic, era, hint }
  → 模型只输出候选（不落库）
  → 返回 [{kind, subject, claim, confidence, source_title, source_locator, source_quote, rules}]
  → 前端逐条显示；一条 sourced 缺书名/条目时置灰、不可勾选
POST /api/pipeline/:workId/anchors/import
  body: { candidates: [...] }   // 最多 20 条
  → 服务端再校验一遍（不信前端）
  → 写 pending（不直接 active）
POST /api/pipeline/:workId/anchors/:id/activate | /reject
```

整理提示词三条硬要求，写进 prompt 且由服务端复核：

1. 每条必须给 `confidence`，且 `sourced` 必须同时给书名与卷次/条目；
2. 不许把「常见说法」写成 `sourced`；拿不准就 `inferable` 并在 `claim` 里写「一般认为」；
3. 输出末尾必须单列 `blankAreas: [{topic, why_blank, usable_for}]`，与锚点分开。

调用参数：一次调用，`jsonOutput: true`，`maxTokens: 2400`，`temperature: 0.2`，超时 60s；失败返回空数组 + notice，不阻塞作者手动录入（手工录入表单是兜底路径）。

### P.5.3 断言投影：`claim` 不能直接跑

`claim` 是自然语言，代码不能判断「曹操死于建安二十五年」与正文「建安二十六年，曹操屯兵河上」是否矛盾。所以每条锚点必须挂 `rules`。加载时按章序做一次投影：

```js
// web/server/services/pipeline/anchorCheck.js
function projectAnchors(anchors, chapterSeq) {
  // 1. 丢掉非 active / manual_only
  // 2. 按 kind 生成该章需要的检查项
  //    - person 且带 death 参数、chapterSeq 超过死亡章序 → 生成 presence_forbidden
  //    - event 且 chapterSeq < 事件章序 → 生成 event_forbidden
  //    - time / office / place → 生成 term_forbidden 或 chronology
  // 3. 返回 [{ anchorId, rule_type, params, severity }]
}
```

生卒锚点是本设计里最容易过火的地方：不要试图让代码判断「这个人物这一章该不该活着」。代码只做**投影后的在场禁令**——如果锚点声明「曹操卒于建安二十五年正月」，且本章时间线已过该点，则正文里出现曹操作为在场角色即命中。时间线的「本章处于何时」来自章节大纲/节拍表的人工字段（`timeline_seq`），没有就不投影（`manual_only`）。这一点必须写进 UI 提示，否则作者会以为系统能自动读心。

### P.5.4 断言规则类型

| `rule_type` | `params` | 命中判定 | 报出内容 |
|---|---|---|---|
| `presence_forbidden` | `{persons:["曹操"], from_seq: 40}` | 本章任何句子里出现该人名/别名 | 整句 + offset + 锚点 id |
| `event_forbidden` | `{triggers:["称魏王","九锡"], before_seq: 55}` | 关键词命中 | 整句 |
| `term_forbidden` | `{terms:["大人","老爷","皇上"], allow_near:[]}` | 词表命中（现代词/时代错位称谓） | 整句 |
| `chronology` | `{not_before:"建安四年", not_after:"建安五年"}` | 正文出现范围外年号 | 整句 |
| `blank_guard` | `{phrases:["据《魏书》载","史书记载"]}` | 空白区被写成确凿史实 | 整句 |
| `manual_only` | `{}` | 永不自动命中 | 仅出现在「待人工核对」清单 |

实现要求：

- 纯本地、纯函数、无 provider、无网络。5000 字正文 + 50 条规则 < 10ms。
- 切句复用 `metrics.splitSentences`（已导出），不另写一套；命中后取**包含触发词的整句**作为 `quote`，并给 `offset`（`text.indexOf(sentence)`），满足「命中即报出原句」。
- 同一句命中多条规则时全部保留（不同锚点可指向同一句），前端按句聚合显示。

### P.5.5 写前注入

在 `assembleContext` 人物层之后插入（固定分区，预扣长度）：

```
## 历史锚点（本章硬约束）
[有出处] 曹操卒于建安二十五年正月（《三国志·武帝纪》卷…）
[可推定] 司空府征辟属吏需符传（《后汉书·百官志》一般认为）
[空白·可虚构] 杨俊赴许都的具体日期无载——可在此安排密会

本章不可改动：上列 [有出处]/[可推定] 条目。空白区可虚构，但不得写成确凿史实。
```

- 选取规则：`subject` 命中「章节标题 + 章节大纲 + 节拍表 + 上一章结尾 500 字」的锚点，加所有 `immutable = 1` 且 `kind in ('time','office')` 的通用锚点；上限 **12 条 / 800 字**，超出按「有出处 > 可推定 > 空白」截断。
- 未启用模板时不生成该段。

### P.5.6 章末断言：执行位置与事件

复用 `ai.js` 写后段（`beatPlan` 覆盖自检之前，[ai.js](file:///Users/openclaw/Documents/trae_projects/CuriosityTrail/web/server/routes/ai.js#L1245-L1290)），顺序：

1. 正文产出 → 本地跑 `checkAnchors({ workId, chapterSeq, text })`（0 token，同步）；
2. 有命中 → 写 `anchor_violations`，发 SSE `anchor_violation`（数组：`{anchorId, ruleType, quote, severity}`），并在 `done` 的 payload 里带 `anchorViolations`；
3. 无命中 → 什么都不发（不加噪音徽标）；
4. 断言**永不阻塞正文交付**，也不触发自动重写。理由：正史冲突的修法可能是「改设定」而不是「改这一句」，自动重写会把作者带偏。

另设手动入口，复用现有报告接口而不是新造一个：

```js
// consistency.runRuleChecks 里追加第 6 类规则
if (isPipelineEnabled(work)) {
  issues.push(...await anchorIssues(workId)); // 按章扫描全稿，quote 定位原句
}
```

这样作者在「一致性检查」页就能看到违锚点，与人物未登场、设定未落地混在同一份报告里。

`anchor_violations` 表：

```sql
CREATE TABLE IF NOT EXISTS anchor_violations (
  id          TEXT PRIMARY KEY,
  work_id     TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  chapter_id  TEXT REFERENCES chapters(id) ON DELETE CASCADE,
  anchor_id   TEXT REFERENCES work_anchors(id) ON DELETE CASCADE,
  rule_type   TEXT NOT NULL,
  severity    TEXT NOT NULL CHECK (severity IN ('block','warn')),
  quote       TEXT NOT NULL,
  offset_start INTEGER,
  detail      TEXT,
  dismissed   INTEGER NOT NULL DEFAULT 0,   -- 作者确认「这是有意的改写」
  created_at  TEXT NOT NULL
);
```

`dismissed = 1` 的意义：作者可以**有意**违反一条可推定锚点（例如剧情需要），但必须留下记录。下一次同规则命中同一锚点不再报，避免刷屏；`block` 级（`sourced` + `immutable`）不允许 dismiss，前端置灰。

### P.5.7 失败与降级

| 失败 | 行为 | 作者可见 |
|---|---|---|
| 取锚点超时/DB 错 | 跳过该分区，继续写作 | notice「历史锚点未加载，本轮按无锚点处理」 |
| 断言抛异常 | 跳过断言，正文照常交付 | 徽标「未校验（异常）」 |
| `rules` JSON 坏了 | 该锚点降级为 `manual_only` | 锚点列表里标「规则无效」 |
| 命中数 > 20 | 只报前 20 条 + 「另有 N 条」 | 事件里带 `truncated: true` |

### P.5.8 验收

- **PV2**：不带 `source_title/source_locator` 的 `sourced` 候选 → `POST import` 返回 422，库里零新增。
- **PV3**：把一条 `blank` 强行设 `immutable=1` → DB CHECK 拒绝（SQL 层断言）。
- **PV4**：造锚点「曹操卒于建安二十五年正月（有出处，presence_forbidden from_seq=40）」，在 `chapterSeq=45` 的正文里写「曹操端坐堂上」→ 断言 `anchorViolations` 长度 = 1，`quote` 逐字包含该句，`offset` 能在原文 `slice` 回来。
- **PV5**：同一句写「曹操」但 `chapterSeq=39` → 断言零命中（投影边界正确）。
- **PV6**：关闭模板后重放同一请求 → `messages[0].content` 与关闭前完全相等，且无 `## 历史锚点` 段。

---

## P.6 阶段一 B：知情矩阵 + 证据台账

这一节是整套流水线的引擎。写作崩坏的最高频原因不是「人物性格不对」，而是**模型忘了这个人此刻不该知道**——于是角色说出了只有读者和作者才知道的秘密。

### P.6.1 秘密 → 事实单元

- 作者先在「秘密」里写整条秘密（`story_secrets`）；
- 系统按「谁在什么节点会得知哪一块」拆成 1–n 个事实单元（`story_facts`），拆解可由 AI 建议、作者确认；
- 事实单元的 `content` 必须是**一句可判定的话**，不写「关于身世的秘密」这种抽象描述；
- `keywords` 是注入后自检用的锚词（2–4 个），不是给模型看的正文。

### P.6.2 状态机

```
             ┌──────────────┐
   (基线)    │   unknown    │  不落行
             └──────┬───────┘
                    │ 起疑（听到半句/看到痕迹）
             ┌──────▼───────┐
             │   suspects   │
             └──────┬───────┘
                    │ 拿到部分证据
             ┌──────▼───────┐
             │   partial    │
             └──────┬───────┘
                    │ 确认
             ┌──────▼───────┐
             │    knows     │
             └──────┬───────┘
                    │ 公开/对质
             ┌──────▼───────┐
             │   exposed    │
             └──────────────┘
```

- 只允许沿箭头升级；**降级只能由作者手动操作**（`POST .../knowledge/:id/revoke`），模型不能把已知改回未知。
- 同一 `(character, fact, chapter_seq)` 唯一；同章重复写入按「后写覆盖」处理并记 `note`。
- `exposed` 之后，其他角色的 `suspects` 可自动升级为 `knows`——由**作者勾选**触发，不自动扩散（自动扩散会把「秘密」在一章内传遍全城）。

### P.6.3 读取语义

```js
async function knowledgeAt(workId, chapterSeq) {
  // chapterSeq = 当前正在写的章序（第 N 章传 N）
  // 只取 chapter_seq <= chapterSeq - 1：一行在那一章「写完后」才生效，
  // 第 N 章开写前看不到 chapter_seq = N 的行
  // 在可见行里按 (character, fact) 分组，取 chapter_seq 最大的一条
}
```

必须只取 `<= chapterSeq - 1`：第 N 章写完才知道的事，不能在第 N 章开写前注入。这条是本模块唯一的硬边界。

### P.6.4 知情边界注入块

在 `assembleContext` 人物层之后、历史锚点之后插入（固定分区，上限 **700 字**）：

```
## 本章知情边界（硬约束）
【杨平】已知：F1（父亲此行是替司空押人）｜未知：F2（司马懿曾向曹操举荐他）、F3（母亲死因）
【司马懿】已知：F2 ｜半知：F1 ｜未知：F3、F4
【司马防】已知：F1、F4 ｜怀疑：F3

本章允许揭示（来自节拍表）：F2（B4 揭示）
证据：E1（杨平持有，司马懿未见过）｜E2（司马防书房，仅司马防与老管家见过）

规则：
1. 角色只能说/用其「已知」与「本章允许揭示」的事实；
2. 「未知」的事实不得被该角色说出、暗示或当作行动依据；
3. 未见过某证据的角色，不得引用该证据的内容或细节。
```

- 选取：按本章大纲/节拍表里出现的人名取角色；若为空则取全部 `active` 角色，上限 8 人。
- **读取边界**：注入的「已知/半知/怀疑」严格来自 `knowledgeAt(workId, N)`，即 `chapter_seq <= N - 1`；本章内发生的「当场得知」只能通过「本章允许揭示」授权，不得提前写进矩阵。
- 「本章允许揭示」从 `beatPlan.plan.beats` 的 `infoGain` 与 `delta.variable='信息'` 中抽取事实 id；**没有节拍表就为空**，意味着这一章模型只能写「已知范围内」的对话——这是刻意的保守设定，作者可手动解锁单条（`POST .../knowledge/unlock`，仅本章生效）。
- `suspects` 与 `partial` 必须分开标注：半知者可以说出**错的部分**，这正是悬疑的张力来源。

### P.6.5 写后更新：抽取 + 证据句闸门

触发点：与卡片提案同一钩子（应用正文后异步，`POST /api/card-proposals/scan` 的同级调用），不阻塞交付。

```
POST /api/pipeline/:workId/knowledge/scan
  body: { chapterId, chapterSeq, text }
  → 模型输出 { transitions: [{character, factId, toState, evidence}] }
  → 每条必须满足：
       1) character / factId 在库中存在；
       2) evidence 逐字出现在正文中（同 beatPlan 的证据句规则）；
       3) toState 合法且为升级；
       4) chapterSeq 与请求一致。
  → 全过的自动落库（chapter_seq = 本章）；
  → 任一不满足的进 pending 列表，作者确认后才落库。
```

调用参数：1 次，`jsonOutput: true`，`maxTokens: 600`，`temperature: 0.2`，超时 20s。失败 → 本章不更新，记录 `knowledge_scan_failed` 日志，下一章继续用旧边界（保守方向，不会让「不该知道的人」突然知道）。

**为什么不直接让模型写库**：与 E0.2 同理——模型判断「杨平这一章知道了吗」很容易过度解读一句表情描写。证据句闸门把「模型觉得」变成「正文里确实写了」。

### P.6.6 证据台账的作用

- 写前：随知情边界注入（谁持有、谁见过、是否已暴露）。
- 写后：`scan` 可同时提出证据状态变化（`acquired / exposed / destroyed`），同样要证据句。
- 与伏笔卡的区别：`plot_cards` 记「要埋/要收的伏笔」，证据台账记「这个物证现在在哪、谁见过」。一个伏笔回收时，用证据台账判断「回收是否合法」——如果角色从没见过证据，它不可能凭证据推出秘密。

### P.6.7 与卡片体系、长期记忆的关系

| 数据 | 权威源 | 记忆的作用 |
|---|---|---|
| 人物静态属性（立场/底线/弱点/正史或虚构） | `characters` 新列（作者在人物卡里编辑） | 可被召回，但不作为权威 |
| 秘密/事实 | `story_secrets` / `story_facts` | 不索引（避免召回把未揭示事实提前漏给模型） |
| 谁知道什么 | `knowledge_matrix` | 不索引；**必须**直接注入，召回不可靠 |
| 证据位置 | `evidence_items` | 不索引 |

**「故事事实不进长期记忆」是硬规则**：`memory_chunks` 的召回是「相关即返回」，而秘密的整个价值在于「不相关的人不该拿到」。让秘密进召回池，等于给模型开了一个后门。

### P.6.8 验收

- **PV7（用户指定场景）**：造事实 F2 + 一行 `knowledge_matrix(司马懿, F2, chapter_seq=3, knows)`；生成第 2 章 → 断言注入块里 **不含** F2 的 `content` 与 `keywords`；生成第 4 章 → 断言**含** F2；生成第 3 章 → 断言**不含**（因为第 3 章结束时才知道）。
- **PV8**：把 F2 设为「杨平未知」，正文写「杨平道：我知道司马懿举荐过我」→ `scan` 的 evidence 闸门通过（句子确实在），但因 `toState` 需要 `unknown→knows` 的跳级而被拒，进 pending；作者不确认则第 4 章仍注入「未知」。
- **PV9**：`evidence_items(E1)` 的 `seen_by=[]`，正文让司马懿引用 E1 的细节 → 人工自查清单里出现该条（主观类，需证据句），不自动判死。
- **PV10**：关闭模板 → 注入块不出现，`scan` 路由 404/不挂载，行为回到现状。

---

## P.7 阶段二：设定压力测试

### P.7.1 输入与产物

输入：核心设定（`works.synopsis` + 作者在「核心设定」里写的一段）、active 锚点、人物卡、章节大纲。

产物 `setting_risks`：

```sql
CREATE TABLE IF NOT EXISTS setting_risks (
  id            TEXT PRIMARY KEY,
  work_id       TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  category      TEXT NOT NULL CHECK (category IN ('institution','evidence','time','human')),
  title         TEXT NOT NULL,
  detail        TEXT NOT NULL,
  earliest_break_chapter INTEGER,   -- 「最早可能在第几章穿帮」，必须给整数
  fix           TEXT,               -- 修补方案（1–3 条）
  severity      TEXT NOT NULL DEFAULT 'warn' CHECK (severity IN ('block','warn')),
  anchor_id     TEXT REFERENCES work_anchors(id) ON DELETE SET NULL,
  status        TEXT NOT NULL DEFAULT 'open'
                CHECK (status IN ('open','accepted','dismissed')),
  created_at    TEXT NOT NULL,
  modified_at   TEXT NOT NULL
);
```

### P.7.2 判定与闸门

- 四类必须齐全（每类至少 1 条）；`earliest_break_chapter` 必须是 `1..章节总数+5` 的整数，否则整条作废（模型最常犯的错是写「第十章左右」）。
- 每条 `detail` 必须指出**具体机制**，不能是「可能有制度问题」；不合格条目直接丢弃，不返回半成品。
- 只提案，不改设定；作者点「采纳」才把它写成 `settings` 卡片或 `plot_cards`（复用现有确认流程）。

### P.7.3 调用预算与降级

1 次调用，`jsonOutput: true`，`maxTokens: 2000`，`temperature: 0.4`（穷举需要一点发散），超时 60s。失败 → 空清单 + notice，不阻塞任何写作。产物进「风险清单」页，与正文写作解耦。

### P.7.4 验收

- **PV11**：给一个含「密诏藏在司空府」的设定 → 断言返回四类各 ≥1，且每条 `earliest_break_chapter` 为整数；把某条改成 `"第十章"` → 该条被丢弃，接口仍返回其余条目（不整体失败）。

---

## P.8 阶段三：关键抉择暂停点 + `险露` 节拍类型

### P.8.1 新节拍类型

`BEAT_TYPES` 从 6 个扩到 7 个，新增 `险露`（「每章差点暴露」）：

```js
const BEAT_TYPES = ['行动','转折','冲突','揭示','决定','过渡','险露'];
```

约束：每章**至多 1 拍** `险露`；相邻两章不得同为 `险露`（沿用 J.4 的 `avoidRepeat` 机制，把上一章 `mainType` 带进规划）。类型只在模板启用时可用——非历史悬疑作品规划出 `险露` 视为非法（`validateBeatPlan` 增加可选的 `allowedTypes` 参数）。

同时给单拍增加两个可选字段，落实「少大场面、多心理博弈」：

| 字段 | 取值 | 校验 |
|---|---|---|
| `scale` | `small` / `medium` / `large` | 默认 `small`；一章 `large` 不得超过 1 拍 |
| `pressure` | `心理` / `对峙` / `误导` / `动作` | 一章 `动作` 不得超过 1 拍 |

### P.8.2 暂停点状态机

```
plan(pending) ──有 options──> awaiting_choice ──作者选定──> confirmed ──> 写正文
      │                              │
      └──无 options──> confirmed      └──放弃──> abandoned（不写）
```

- 触发条件：某拍 `type = '决定'` 且 `critical = true`，规划器必须给 `options[{id,label,consequence}]` 2–3 项。
- 规划返回后**不调用写手**；SSE 发 `plan_ready`（含 `planId`、`beats`、`options`），前端弹选择面板。
- 作者选择 → `POST /api/chapters/:chapterId/plans/:planId/choose {optionId}` → 把该项作为硬约束追加到写手 system（`本节拍已定：{label}；后果：{consequence}`），再进入原有写作流程。
- 10 分钟无人选择：保持 `awaiting_choice`，**不自动降级**。这是「决定」，不是可降级的增强；自动选一个等于替作者做决定。
- 断流/取消：plan 行保留，作者回来可以继续选。

`chapter_plans`：

```sql
CREATE TABLE IF NOT EXISTS chapter_plans (
  id          TEXT PRIMARY KEY,
  work_id     TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  chapter_id  TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  plan        TEXT NOT NULL,          -- 节拍表 JSON
  status      TEXT NOT NULL DEFAULT 'draft'
              CHECK (status IN ('draft','awaiting_choice','confirmed','abandoned')),
  options     TEXT NOT NULL DEFAULT '[]',
  chosen      TEXT,                   -- 选定的 optionId
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
```

### P.8.3 验收

- **PV12**：构造含 `type=决定, critical=true, options=3` 的规划 → 断言规划完成后**没有**调用写手（provider 调用次数 = 1，仅规划）；选定后断言正文包含所选 `label` 的关键词与 `consequence` 的语义落点。
- 相邻章 `险露`：第 1 章 `mainType=险露` 时，第 2 章规划若再出 `险露` → `validateBeatPlan` 报错并重试一次；仍非法则丢弃 `mainType` 但保留节拍（不让整份规划失败）。

---

## P.9 注入位置总表

| 顺序 | 分区 | 位置 | 预算 | fixed | 启用条件 |
|---|---|---|---|---|---|
| 0 | 角色提示词 | 不变 | — | 是 | — |
| 0.5 | 文风要求 | 不变 | 预扣 | 是 | — |
| 1 | 作品 / 章节 | 不变 | — | 否 | — |
| 3 | 人物卡 | 不变（新增 4 字段按空值跳过） | FACT | 否 | — |
| **3.5** | **历史锚点** | 人物层之后 | **≤800 字** | **是** | 模板启用 + 有 active 锚点 |
| **3.6** | **本章知情边界** | 锚点之后 | **≤700 字** | **是** | 模板启用 |
| 4 | 设定 | 不变 | FACT | 否 | — |
| 6 | 正文 | 不变 | CONTENT | 否 | — |
| 末尾 | 节拍表 | 不变（`formatBeatPlan`） | — | 否 | writer + chapterId |
| 末尾 | 范文锚点 | 不变 | — | 是 | 作者授权 |
| 末尾 | 技能清单 | 不变 | 预扣 | 是 | 非 inline |

**为什么锚点与知情边界标 fixed**：它们被裁掉，模型就会拿「常识」补位，而历史悬疑的常识补位几乎必然是错的。代价是 1500 字预扣，占 `CONTEXT_BUDGET = 24000` 的 6.25%，可接受。

执行顺序在 `ai.js`：`assembleContext` → 节拍规划 → 写手 → 覆盖自检 → 锚点断言（本地，放在自检之前，因为它更便宜）→ 交付 → 异步知情抽取。

---

## P.10 校验规则总表

| 检查 | 类型 | 触发 | 失败行为 | 是否可断言 |
|---|---|---|---|---|
| 锚点违例 | 可断言（本地规则） | 每次写后 + 一致性页 | 报原句；`block` 不可 dismiss | 是（PV4/PV5） |
| 时代词汇 | 可断言（`term_forbidden` 词表） | 同上 | 报原句 | 是 |
| 人名一致性 | 可断言（复用 `consistency` 重名/别名规则） | 一致性页 | 报冲突 | 是 |
| 知情一致性 | 可断言（注入边界 vs 正文说话人） | 写后（规则 + 证据句） | 进 pending 或报原句 | 是（PV7/PV8） |
| 证据未见过 | 半可断言（规则给候选，语义靠人） | 写后 | 进人工清单，需证据句 | 部分 |
| OOC / 动机 | 主观（模型） | 作者点「自查」 | **必须附证据句**，不接受「通过」 | 否（但证据句可校验） |
| 秘密暴露风险 | 主观（模型）+ 矩阵交叉 | 写后 | 输出「谁可能从这句推出什么」 | 部分 |

主观类的硬规则（沿用 `beatPlan.validateCoverage` 的做法）：

```json
{ "pass": true, "issues": [], "evidence": [{ "claim": "司马懿此处克制", "quote": "..." }] }
```

`quote` 必须能在正文逐字找到，否则该条判为「未给证据」，整份自查视为不合格（不是「通过」）。

---

## P.11 时间与成本

| 动作 | 调用次数 | 输入 | 输出 | 超时 | 用户可感延迟 |
|---|---|---|---|---|---|
| 锚点导入（AI 整理） | 1 | 主题+时代 | ≤20 条候选 | 60s | 是（编辑期，非写作期） |
| 锚点注入 | 0 | — | ≤800 字 | — | 0 |
| 章末断言 | 0（本地） | 正文 | 违例数组 | — | <10ms |
| 知情边界注入 | 0（2 次 SELECT） | — | ≤700 字 | — | 0 |
| 知情抽取 | 1 | 正文 | ≤8 条状态变化 | 20s | **0（异步）** |
| 设定压力测试 | 1 | 设定+锚点+人物 | ≤12 条风险 | 60s | 是（独立页面） |
| 暂停点 | 0（复用规划调用） | — | 2–3 选项 | 作者决定 | 是（等作者） |

阶段一对写作主链路的净增成本：**1 次异步调用（≤600 tokens）+ 1500 字固定上下文**。主链路延迟不变。

---

## P.12 可断言验收清单（汇总）

| 编号 | 断言 | 构造方式 |
|---|---|---|
| PV1 | 关闭模板后注入内容逐字节不变 | 同数据两跑，字符串相等 + 无新分区 |
| PV2 | 无出处的 `sourced` 不入库 | 缺 `source_locator` → 422，表计数不变 |
| PV3 | `blank` 不能 immutable | 直接 UPDATE，期望 CHECK 拒绝 |
| PV4 | 生卒锚点命中报原句 | 造锚点 + 越界正文 → 1 条，`quote` 可 slice 回 |
| PV5 | 投影边界正确 | 同一正文、章序在界内 → 0 条 |
| PV6 | 关闭后不注入 | 断言无 `## 历史锚点` |
| PV7 | 三章后才知道 | 第 2 章不含、第 3 章不含、第 4 章含 |
| PV8 | 证据句闸门 + 跳级拒绝 | 正文确有此句但状态跳级 → pending |
| PV9 | 未见过证据 | 人工清单出现，不自动判死 |
| PV10 | 关闭后无知情块 | 断言字符串不存在 |
| PV11 | 压力测试四类齐全、章序为整数 | 非法章序条目被丢弃，其余保留 |
| PV12 | 暂停点不提前写作 | provider 调用计数 = 1；选定后正文含选项关键词 |

自动化方式：`web/server/test/pipeline*.test.js`，与现有 `aiChat.test.js` / `beatPlan.test.js` 同风格（node:test + 假 provider）。PV1/PV6/PV10 是纯字符串断言，不需要假 provider。

---

## P.13 任务拆分（HP 系列，按依赖排序）

| 任务 | 阶段 | 改动点 | 验收 | 依赖 |
|---|---|---|---|---|
| **HP1** 模板开关与迁移 | 一 | `database.js`（`SCHEMA_VERSION 8`、`works.template`、锚点 3 张表：`work_anchors` / `work_blank_areas` / `anchor_violations`）、`works.js` PUT/POST 白名单、`pipeline/gate.js` | PV1；关闭时全站无新增查询 | — |
| **HP2** 锚点库 CRUD + 导入草稿 | 一 | 新路由 `pipeline.js`（draft/import/activate/reject/list）、`services/pipeline/anchors.js` | PV2、PV3 | HP1 |
| **HP3** 锚点注入 | 一 | `context.js` 第 3.5 层、`PRIORITY` 预扣、`meta.pipeline` | 注入 ≤800 字；关闭无段落 | HP1、HP2 |
| **HP4** 断言投影与章末检查 | 一 | `services/pipeline/anchorCheck.js`、`ai.js` 写后段、`consistency.js` 注册第 6 类规则、`anchor_violations` | PV4、PV5；命中 <10ms | HP3 |
| **HP5** 人物卡 4 字段 + 秘密/事实/矩阵/证据表 | 一 | `database.js` 补列、`characters.js` 字段透传、前端卡片表单 | 空值不改现有输出 | HP1 |
| **HP6** 知情边界注入 | 一 | `context.js` 第 3.6 层、`knowledgeAt()` | PV7、PV10 | HP5 |
| **HP7** 知情抽取（异步 + 证据句闸门） | 一 | `services/pipeline/knowledgeScan.js`、`POST /api/pipeline/.../knowledge/scan`、pending 列表 | PV8、PV9 | HP5、HP6 |
| **HP8** 阶段一端到端 | 一 | 集成测试 + 前端徽标 | PV1–PV10 | HP1–HP7 |
| **HP9** 设定压力测试 | 二 | `setting_risks`、`services/pipeline/pressureTest.js`、独立页面 | PV11 | HP2（要锚点） |
| **HP10** `险露` 类型 + `scale/pressure` 校验 | 三 | `beatPlan.js`（`BEAT_TYPES`、`allowedTypes`、可选字段） | 每章 ≤1 `险露`；相邻章不重复 | — |
| **HP11** `chapter_plans` 表与规划落库 | 三 | 新表、规划后写 `plan` 行 | 无选项时行为与原流程一致 | HP10 |
| **HP12** 暂停点 API 与 SSE `plan_ready` | 三 | `ai.js` 规划后分流、`POST .../choose`、超时不降级 | PV12 | HP11 |
| **HP13** 前端选择面板 | 三 | 侧边栏计划卡（2–3 选项 + 后果说明） | 端到端点击 ≤3 次完成选择 | HP12 |
| **HP14** 阶段三验收 | 三 | 集成测试 | PV12 + 相邻章断言 | HP10–HP13 |

阶段一 = HP1–HP8（可三批独立提交：HP1–HP2 数据与导入、HP3–HP4 注入与断言、HP5–HP7 矩阵与抽取 + HP8 收口）。

---

## P.14 与 10-31 文档的映射（不推翻已有设计）

| 本文 | 10-31 文档中的对应 | 关系 |
|---|---|---|
| P.5 章末断言 | H.2 B3「史实/设定自洽，冲突数 = 0」 | 把人工比对升级为机器比对；`B3` 在模板启用时由断言器承担，人工只复核 `manual_only` |
| P.6 知情矩阵 | G.2 剧本 3「查前文设定」、E0 卡片闭环 | 补上「信息边界」这一维度；抽取沿用 E0.2 的「证据句必中正文」 |
| P.8 `险露` | J.2 编排契约、J.4「相邻两章不得重复节拍类型」 | 只扩类型与两个可选字段，不改 J.3 的规划/自检主流程 |
| P.9 注入位置 | A.3 分层表 | 新增 3.5 / 3.6 两层，其余不动 |
| P.12 验收 | H.3 盲评流程 | PV 组是**模板启用时的附加必过项**；未启用则整组跳过，不改 H.2 的 A/B/C 判定 |

**合并规则**：模板启用时，J.5.1 必过项 + PV1–PV10 同时必过；模板未启用时，PV 组不参与，验收与今天完全一致。

---

## 决策记录（2026-11-03）

| # | 决策 | 依据 | 方案变化 |
|---|---|---|---|
| 1 | 锚点必须带出处，分三档置信；无出处不入库 | 用户方法论第 1 步 + 取舍 | 两张表 + 两条 CHECK；`sourced` 缺书名/条目直接 422 |
| 2 | 不让 AI 构思核心诡计，改为设定压力测试 | 用户取舍 | 阶段二独立模块，产物是风险清单，不改设定 |
| 3 | 人设崩坏按「模型忘了此人此刻不知情」处理 | 用户取舍 | 新增知情矩阵 + 知情边界注入，而非加强性格描述 |
| 4 | 正史行是不可变校验器，命中报原句 | 用户取舍 | 锚点必须挂 `rule_type + params`；断言是本地纯函数 |
| 5 | 只出大纲骨架，不写细节 | 用户取舍 | 复用 J 节节拍表；新增 `险露` 类型与 `scale/pressure` |
| 6 | 关键抉择暂停点：先给 2–3 选项再生成 | 用户取舍 | 阶段三；新增 `chapter_plans`；超时不自动降级 |
| 7 | 自查拆可断言 / 主观两类，主观必须附证据句 | 用户取舍 | 证据句必须逐字命中正文，否则视为未给证据 |
| 8 | 项目级可选模板，关闭后行为完全不变 | 用户边界 | `works.template` + 单一 gate；PV1/PV6/PV10 守住 |
| 9 | 不新造平行世界状态，复用车牌体系 | 用户核心要求 | 静态属性进 `characters`；跨章变化进矩阵；秘密不进长期记忆 |

---

## 附：被明确排除的做法

1. **用模型判断违锚点**。不可复现、成本高、还会把「模型漏看」当成「没写崩」。只有 `manual_only` 锚点例外（明确标注）。
2. **全量落知情矩阵**。见 P.4.3。
3. **把秘密写进长期记忆**。召回是「相关即给」，秘密的价值恰恰是「不相关的人拿不到」。
4. **自动重写修正违锚点**。修法可能在设定层，自动改句子会把作者带偏。
5. **暂停点超时自动选**。决定不能替作者做。
6. **给 `card_proposals.kind` / `memory_chunks.source_type` 加值**。CHECK 约束改动需重建表，收益不成比例。
