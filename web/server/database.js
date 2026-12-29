'use strict';

/**
 * 数据库层。
 *
 * 全新 schema：作品 / 章节 / 人物卡 / 世界观设定 / 素材库 / 灵感速记 / AI 会话。
 * 旧表（reports / documents / categories / citations / keywords / translation_history）
 * 已确认无保留价值，直接删除不迁移。
 */

const sqlite3 = require('sqlite3').verbose();
const config = require('./config');

// 连接句柄是模块级变量而不是 const 常量：恢复备份要换掉整个库文件，
// 这时必须先关掉旧连接再开新的，否则旧连接会继续往被替换掉的文件上写。
let db = new sqlite3.Database(config.dbPath);

/**
 * Schema 版本。用 SQLite 的 user_version 记录。
 *
 * 版本升级只做**增量迁移**：绝不 DROP 已有的业务表。
 * 小说是作者长期积累的资产，一次误删就是不可挽回的事故，
 * 所以这里没有"版本不匹配就重建"的兜底路径。
 *
 * 版本 1 → 2：多用户（users / login_codes），业务表补 user_id。
 * 版本 2 → 3：长期记忆台账（memory_chunks / memory_index_meta）。
 * 版本 3 → 4：文风规则卡（style_cards）。
 * 版本 4 → 5：用户反馈（feedbacks）。
 * 版本 5 → 6：范文编排锚点（reference_anchors）。
 * 版本 6 → 7：卡片提案（card_proposals）与卡片来源列。
 * 版本 7 → 8：历史悬疑模板开关（works.template）与锚点三表。
 * 版本 8 → 9：人物卡正史/立场/底线/弱点，秘密/事实/知情矩阵/证据四表。
 * 版本 9 → 10：知情扫描待确认表（knowledge_pending）。
 * 版本 10 → 11：素材出处/置信/来源/状态列（agent 整理素材的机械约束）。
 * 版本 11 → 12：锚点记录来源素材 id（素材显式升格用，不建外键、不双向同步）。
 * 版本 12 → 13：故事事实增加 fact_type（secret/background），背景事实用于 mustReveal；
 *              知情待确认增加 source（candidate/model_only/rule），区分来路与低可信条目。
 * 版本 13 → 14：消息增加 status（complete/interrupted）。客户端断开时保留的半截正文
 *              按 interrupted 落库，与正常完成区分；老消息一律视为 complete。
 * 版本 14 → 15：卡片提案增加 origin_ref（来源采纳）。撤销采纳时据此作废本轮
 *              pending 提案，避免已撤销正文里的人物/设定被确认成卡。
 * 版本 15 → 16：一致性检查问题增加持久化生命周期（open/adopted/dismissed）。
 *              跨章总检不再只活在内存任务里，忽略过的结论重跑不再冒出来。
 * 版本 16 → 17：卡片提案支持第四种「灵感」（kind='inspiration'）。
 *              SQLite 不能改 CHECK 约束，只能重建 card_proposals 并原样搬运数据；
 *              两个索引在重建后补建，老库的提案与状态一条不动。
 * 版本 17 → 18：章节摘要（chapters.summary 存 JSON，另记生成时的字数与时间）。
 *              摘要只加空列，老章保持 NULL，正文与既有字段一条不动；
 *              查询走既有的 idx_chapters_work，不需要新建索引。
 * 版本 18 → 19：设定压力测试风险清单（setting_risks）。新表只增不改，
 *              老库建空表即可；索引放在 ensureColumn 之后统一补建。
 * 版本 19 → 20：章节拍表落库（chapter_plans）。plan 存节拍表 JSON，
 *              outline_hash / body_hash 记规划时的大纲与正文指纹，用于判断
 *              计划是否过期；老库建空表，不碰任何已有业务表。
 * 版本 20 → 21：形态后台修补（shape_repairs）。形态不合格、重写又被 85% 守卫
 *              回滚时，正文先交付，后台再按不砍字策略修一版供作者对照替换。
 *              新表只增不改：老库启动时建空表即可。
 *              回滚方式：旧代码不读这张表，但旧代码会拒绝启动更高的 user_version，
 *              所以要么恢复升级前备份，要么执行
 *              `DROP TABLE shape_repairs; PRAGMA user_version = 20;`
 *              再把服务端退回上一版。消息 payload 里多出的 shapeRepair
 *              字段旧前端会忽略，不影响正文。
 * 版本 21 → 22：写手开写前向资料员取材（research_items）。只存通过实体接地
 *              校验的专名及其出处，按作品复用；新表只增不改，老库建空表即可。
 *              回滚方式：旧代码不读这张表，但会拒绝启动更高的 user_version，
 *              需恢复升级前备份，或 `DROP TABLE research_items; PRAGMA user_version = 21;`
 *              后再退回上一版。
 * 版本 22 → 23：质量自审配置（works.quality_config）。只加空列，老作品回落到
 *              默认配置，不改变现有行为。
 * 版本 23 → 24：写法配置（works.writing_config）。只加空列，老作品回落到
 *              默认写法配置，不改变现有行为。
 *              回滚方式：旧代码不读这一列，但旧代码会拒绝启动更高的 user_version，
 *              所以要么恢复升级前备份，要么执行
 *              `ALTER TABLE works DROP COLUMN writing_config; PRAGMA user_version = 23;`
 *              再把服务端退回上一版。
 * 版本 26 内增量（不提高 user_version）：建章卡的视角（chapters.perspective）。
 *              只加空列，老章保持空串；生成逻辑在没有视角时行为不变。
 *              由 ensureColumn 每次启动补齐，旧代码不读这一列，
 *              与 card_fill_proposals 同一先例，不必靠抬版本逼旧进程停服。
 * 版本 26 内增量（不提高 user_version）：AI 改动账本（ai_changes 表 +
 *              chapters.ai_baseline_version_id）。表只增不改，老库启动建空表；
 *              基线列只加空列，老章保持空串。旧代码不读这一列，也不查这张表，
 *              与上一条同一先例。
 * 版本 26 内增量（不提高 user_version）：审稿意见的忽略/申诉记录（finding_reviews 表）。
 *              新表只增不改，老库启动建空表；意见本体与 handled 仍留在
 *              messages.payload.findings 里，旧代码不查这张表，行为不变。
 * 版本 26 内增量（不提高 user_version）：人物卡三组变量（生理/社会/心理），
 *              共 10 列，只加空列。老卡保持 NULL，上下文与 OOC 判定在没有填写时
 *              行为不变；旧代码不读这些列，与四列（正史/立场/底线/弱点）同一先例。
 * 版本 26 内增量（不提高 user_version）：长期记忆台账（memories /
 *              memory_tombstones）与情节卡待同步标记（plot_cards.stale）。
 *              新表只增不改，老库启动建空表；stale 只加空列（默认 0），
 *              老卡行为不变。旧代码不读这些表/列。
 * 版本 26 内增量（不提高 user_version）：召回块排除台账（memory_exclusions）
 *              与记忆来源（memory_provenance）。两张新表只增不改，老库启动
 *              建空表；旧代码不读它们，回退时保留即可，不需要迁移或删除。
 * 版本 26 内增量（不提高 user_version）：审稿意见的处理状态扩容
 *              （finding_reviews.verdict 增加 rejected / resolved）。
 *              SQLite 改不了 CHECK，只能重建 finding_reviews 并原样搬运数据，
 *              唯一索引 (message_id, finding_id) 与 (chapter_id, created_at)
 *              在重建后补建（漏建唯一索引会让 ON CONFLICT 直接 500）。
 *              user_version 仍为 26：旧代码读这张表只会看到 ignored/appealed，
 *              其余状态在旧前端按「未处理」显示，行为不变。
 *              彻底回退：`DROP TABLE finding_reviews;` 后由旧版启动时按旧结构重建空表
 *              （只丢作者的处理记录，正文与意见本体不受影响）。
 */
const SCHEMA_VERSION = 26;

/**
 * 版本号之前的老库遗留表。
 *
 * 只在 user_version = 0（从未跑过本模块的库）时清掉：
 * 'settings' 在旧 schema 里是键值对配置表，与新 schema 的世界观设定表同名不同结构，
 * 必须先删掉才能按新结构建表。这类老库没有任何版本号，
 * 也就没有用户数据可保，清掉是安全的。
 */
const LEGACY_TABLES = [
  'reports',
  'documents',
  'categories',
  'report_documents',
  'citations',
  'keywords',
  'translation_history',
  'agent_memory',
  'settings',
];

const SCHEMA = `
-- 用户。手机号即账号，首次验证码登录时自动创建。
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  phone         TEXT NOT NULL UNIQUE,
  nickname      TEXT,
  role          TEXT DEFAULT 'user',
  created_at    TEXT NOT NULL,
  last_login_at TEXT
);

-- 短信验证码。
-- 只存哈希，不存明文：库文件泄露时验证码不能直接被拿来登录。
CREATE TABLE IF NOT EXISTS login_codes (
  id         TEXT PRIMARY KEY,
  phone      TEXT NOT NULL,
  code_hash  TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts   INTEGER DEFAULT 0,
  consumed   INTEGER DEFAULT 0,
  ip         TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_codes_phone ON login_codes(phone, created_at);

-- 作品
CREATE TABLE IF NOT EXISTS works (
  id           TEXT PRIMARY KEY,
  user_id      TEXT REFERENCES users(id) ON DELETE CASCADE,
  title        TEXT NOT NULL,
  genre        TEXT,
  synopsis     TEXT,
  outline      TEXT,
  target_words INTEGER DEFAULT 0,
  -- 项目级创作模板。'' 表示未启用；白名单见 services/pipeline/gate.js。
  template     TEXT NOT NULL DEFAULT '',
  -- 按作品的质量自审配置（JSON）。'' 表示未配置，读取时回落默认配置。
  quality_config TEXT NOT NULL DEFAULT '',
  -- 按作品的写法配置（JSON）。'' 表示未配置，读取时回落默认配置。
  writing_config TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL,
  modified_at  TEXT NOT NULL
);

-- 章节
CREATE TABLE IF NOT EXISTS chapters (
  id           TEXT PRIMARY KEY,
  work_id      TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  title        TEXT NOT NULL,
  seq          INTEGER NOT NULL,
  volume       TEXT,
  status       TEXT DEFAULT 'draft',
  content      TEXT,
  blocks       TEXT,
  outline      TEXT,
  -- 本章视角（建章卡填写）。'' 表示未指定，生成时按老口径推断。
  perspective  TEXT NOT NULL DEFAULT '',
  -- 章节摘要（v18）。JSON：{progress, open_threads, setting, characters}。
  -- 只给后续章节的上下文用；作者直接写的正文才是权威数据。
  summary      TEXT,
  -- 生成摘要时的章节字数快照：正文变化超过阈值才重算，避免每次保存都调模型。
  summary_words INTEGER DEFAULT 0,
  summary_updated_at TEXT,
  word_count   INTEGER DEFAULT 0,
  created_at   TEXT NOT NULL,
  modified_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chapters_work ON chapters(work_id, seq);

-- 章节版本历史。
--
-- 撤销栈只存在浏览器内存里，关掉页面就没了——写小说最怕改坏了找不回来。
-- 每次保存前的旧内容在这里留一份快照，作者可以随时回滚到任意一个历史版本。
-- blocks 存完整块结构（权威数据），content 只是便于检索的纯文本快照。
CREATE TABLE IF NOT EXISTS chapter_versions (
  id           TEXT PRIMARY KEY,
  chapter_id   TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  work_id      TEXT NOT NULL,
  title        TEXT,
  blocks       TEXT,
  content      TEXT,
  label        TEXT,
  manual       INTEGER DEFAULT 0,
  word_count   INTEGER DEFAULT 0,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chapter_versions_chapter
  ON chapter_versions(chapter_id, created_at);

-- AI 改动账本。
--
-- 每次 AI 改正文（行内改写、整章写入、质量修订）在这里记一条：
-- 改前、改后、理由、段落位置。作者回头能看清 AI 到底动过哪儿，
-- 能单条还原，也能整章退回第一次 AI 改动前。
--
-- 不存整章正文：改前/改后只存被改动的那一段，账本是「哪一段变了」，
-- 不是又一份版本链——整章退回靠 chapters.ai_baseline_version_id 指向的
-- chapter_versions 快照。
CREATE TABLE IF NOT EXISTS ai_changes (
  id           TEXT PRIMARY KEY,
  work_id      TEXT NOT NULL,
  chapter_id   TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  -- 来路：inline 行内改写 / chapter 整章写入 / quality 质量修订
  source       TEXT NOT NULL,
  action       TEXT DEFAULT 'replace',
  -- 段落位置：块 id 与记录时的块序号（块可能之后被删，id 是主线索）
  block_id     TEXT DEFAULT '',
  block_index  INTEGER DEFAULT 0,
  before_text  TEXT DEFAULT '',
  after_text   TEXT DEFAULT '',
  reason       TEXT DEFAULT '',
  instruction  TEXT DEFAULT '',
  -- active 有效 / restored 已单条还原 / superseded 已被后续改动覆盖 /
  -- rolled_back 整章退回
  status       TEXT NOT NULL DEFAULT 'active',
  restored_at  TEXT,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_changes_chapter
  ON ai_changes(chapter_id, created_at);

-- 情节卡。作者在动笔前把关键节点、伏笔、冲突先列成卡片挂在章节上。
CREATE TABLE IF NOT EXISTS plot_cards (
  id           TEXT PRIMARY KEY,
  work_id      TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  chapter_id   TEXT REFERENCES chapters(id) ON DELETE CASCADE,
  title        TEXT NOT NULL,
  kind         TEXT DEFAULT 'plot',
  content      TEXT,
  seq          INTEGER DEFAULT 0,
  status       TEXT DEFAULT 'todo',
  source_block_id TEXT,
  -- 正文被删/清空后，由这段正文派生出来的卡标成「待同步」，默认不再注入。
  -- 作者可以手动重新同步（把 stale 清回 0）。
  stale        INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL,
  modified_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plot_cards_work ON plot_cards(work_id, seq);
CREATE INDEX IF NOT EXISTS idx_plot_cards_chapter ON plot_cards(chapter_id);

-- 每日写作量。按天累计新增字数，用于"写作进度"曲线。
-- 不从版本历史反推：那是保存时刻，粒度太粗也包含回滚产生的负增量。
CREATE TABLE IF NOT EXISTS writing_events (
  id           TEXT PRIMARY KEY,
  work_id      TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  chapter_id   TEXT REFERENCES chapters(id) ON DELETE CASCADE,
  day          TEXT NOT NULL,
  words_added  INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_writing_events_work_day ON writing_events(work_id, day);

-- 人物卡
--
-- source_chapter_id / source_block_id：这张卡是从哪段正文里沉淀出来的。
-- 作者手动建卡时为空；由卡片提案确认生成的卡会带上来源，
-- 上下文装配据此把「当前章确认过的卡」无条件纳入。
CREATE TABLE IF NOT EXISTS characters (
  id           TEXT PRIMARY KEY,
  work_id      TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  aliases      TEXT,
  role         TEXT,
  identity     TEXT,
  personality  TEXT,
  speech       TEXT,
  goal         TEXT,
  arc          TEXT,
  relations    TEXT,
  notes        TEXT,
  -- 历史悬疑模板的四列。默认 NULL：未启用模板的作品与老库不产生任何新文案。
  canon        TEXT,   -- 正史 / 虚构
  stance       TEXT,   -- 立场
  bottom_line  TEXT,   -- 底线
  weakness     TEXT,   -- 弱点
  -- 三组变量：人物行为能不能被解释，就看这三组。
  -- 生理（年龄/外貌/习惯动作）、社会（出身/职业/阶层/关系）、心理（最想要/最怕/坚信什么）。
  physio_age   TEXT,
  physio_looks TEXT,
  physio_habit TEXT,
  social_origin TEXT,
  social_job    TEXT,
  social_class  TEXT,
  social_relations TEXT,
  psych_want    TEXT,
  psych_fear    TEXT,
  psych_belief  TEXT,
  source_chapter_id TEXT,
  source_block_id   TEXT,
  created_at   TEXT NOT NULL,
  modified_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_characters_work ON characters(work_id);

-- 世界观设定
CREATE TABLE IF NOT EXISTS settings (
  id           TEXT PRIMARY KEY,
  work_id      TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  category     TEXT NOT NULL,
  name         TEXT NOT NULL,
  content      TEXT NOT NULL,
  importance   INTEGER DEFAULT 3,
  source_chapter_id TEXT,
  source_block_id   TEXT,
  created_at   TEXT NOT NULL,
  modified_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_settings_work ON settings(work_id, category);

-- 卡片提案。
--
-- 从正文里识别出来的「这里出现了新人物 / 新设定 / 新情节节点」先落在这里，
-- 作者确认后才写进 characters / settings / plot_cards。
-- 单独建表而不是直接写卡片表：未确认的提案不能被上下文装配当事实注入，
-- 也不能在人物/设定列表里出现——那等于模型替作者定了稿。
--
-- status 状态机：
--   pending   → confirmed（card_id 指向新建的卡片，终态）
--   pending   → dismissed（终态）
-- 已处理的提案不会被重新扫描复活：去重只针对同 kind + 同标题的 pending 行。
CREATE TABLE IF NOT EXISTS card_proposals (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  work_id      TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  chapter_id   TEXT REFERENCES chapters(id) ON DELETE CASCADE,
  block_id     TEXT,
  -- 哪一次「采纳」产生了这批提案（目前是消息 id）。
  -- 作者撤销那段正文时按它把这一轮 pending 提案一并作废；
  -- 已经确认成卡的不回滚——作者是看着原句点的确认，撤稿不代表那条设定不成立。
  origin_ref   TEXT NOT NULL DEFAULT '',
  kind         TEXT NOT NULL CHECK (kind IN ('character','setting','plot','inspiration')),
  title        TEXT NOT NULL,
  content      TEXT,
  payload      TEXT,
  source_quote TEXT,
  status       TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending','confirmed','dismissed')),
  card_id      TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_card_proposals_work
  ON card_proposals(work_id, status, created_at);

-- 回填建议。
--
-- 素材补齐时，agent 可能发现「人物卡的动机是空的」「伏笔卡没写内容」这类
-- 卡片本身的空缺。它可以提建议，但不许直接改作者亲手写的卡片：
--   · 只填空字段：目标字段已有内容时，建议作废，绝不覆盖；
--   · 未确认的建议不写卡片表，上下文装配拿不到它；
--   · 作者点确认才落库，点丢弃就结束。
--
-- 这张表由 SCHEMA 每次启动时 CREATE IF NOT EXISTS 建出来，
-- 老库不需要额外的迁移步骤，所以 SCHEMA_VERSION 不用跟着动。
CREATE TABLE IF NOT EXISTS card_fill_proposals (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  work_id      TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  chapter_id   TEXT REFERENCES chapters(id) ON DELETE CASCADE,
  -- 回填目标：character（人物卡）/ setting（设定）/ foreshadow（伏笔卡）
  target_kind  TEXT NOT NULL CHECK (target_kind IN ('character','setting','foreshadow')),
  -- 已有卡片 id；新建设定时为空串
  target_id    TEXT NOT NULL DEFAULT '',
  -- 回填哪个字段：goal / identity / content；新建设定时为空串
  field        TEXT NOT NULL DEFAULT '',
  -- 目标名：人物名 / 设定名 / 伏笔卡标题
  title        TEXT NOT NULL,
  -- 建议写入的内容
  value        TEXT NOT NULL,
  -- 新建设定时的分类
  category     TEXT NOT NULL DEFAULT '',
  confidence   TEXT NOT NULL DEFAULT 'inferable',
  provenance   TEXT NOT NULL DEFAULT '',
  source_url   TEXT NOT NULL DEFAULT '',
  evidence     TEXT NOT NULL DEFAULT '',
  -- 对应体检里的哪条缺口
  gap          TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending','confirmed','dismissed')),
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_card_fill_proposals_work
  ON card_fill_proposals(work_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_card_fill_proposals_user
  ON card_fill_proposals(user_id, work_id, status);

-- 整章起稿的中断进度：一章最多一行。
--
-- 只在整章分段起稿期间存在：每写完一组就更新一次（已完成拍、部分正文、
-- 时间戳）；正常交付或作者选择丢弃时删掉这一行。刷新页面或断线之后，
-- 作者能读到「上次生成中断」并选择继续（只补未完成的拍）或丢弃。
-- 与 card_fill_proposals 一样由 SCHEMA 建表，老库不需要额外迁移。
CREATE TABLE IF NOT EXISTS chapter_generation_progress (
  chapter_id      TEXT PRIMARY KEY REFERENCES chapters(id) ON DELETE CASCADE,
  work_id         TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  -- running：这一轮正在写；interrupted：客户端断开或进程结束，停在半路
  status          TEXT NOT NULL DEFAULT 'running'
                    CHECK (status IN ('running','interrupted')),
  -- 这一轮用的拍表 id（继续时按它取回同一份计划）
  plan_id         TEXT NOT NULL DEFAULT '',
  -- 已完成的拍（JSON 数组）与该章总拍数
  completed_beats TEXT NOT NULL DEFAULT '[]',
  total_beats     INTEGER NOT NULL DEFAULT 0,
  -- 已完成组数 / 总组数：给作者看「写到哪了」
  groups_done     INTEGER NOT NULL DEFAULT 0,
  groups_total    INTEGER NOT NULL DEFAULT 0,
  -- 已生成的部分正文
  partial_text    TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chapter_generation_progress_work
  ON chapter_generation_progress(work_id, updated_at);

-- 写后自审记录：每次自动自审一行。
--
-- 只存「结果快照」，不存正文：规则状态、问题条数、改了几轮、是否通过。
-- 用途是让作者看见趋势（最近通过没有、哪类问题反复出现），
-- 以及把某条意见的反馈挂到具体记录上。
CREATE TABLE IF NOT EXISTS quality_runs (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  work_id         TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  chapter_id      TEXT REFERENCES chapters(id) ON DELETE CASCADE,
  message_id      TEXT NOT NULL DEFAULT '',
  chapter_seq     INTEGER NOT NULL DEFAULT 0,
  chapter_title   TEXT NOT NULL DEFAULT '',
  passed          INTEGER NOT NULL DEFAULT 0,
  rounds          INTEGER NOT NULL DEFAULT 0,
  total_findings  INTEGER NOT NULL DEFAULT 0,
  unresolved      INTEGER NOT NULL DEFAULT 0,
  fixed           INTEGER NOT NULL DEFAULT 0,
  -- [{ruleId, ruleName, status}]
  rules_json      TEXT NOT NULL DEFAULT '[]',
  -- 只留可反馈的问题：[{key, ruleId, ruleName, paragraphIndex, evidence, suggestion, severity}]
  findings_json   TEXT NOT NULL DEFAULT '[]',
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_quality_runs_work
  ON quality_runs(work_id, created_at);
CREATE INDEX IF NOT EXISTS idx_quality_runs_chapter
  ON quality_runs(chapter_id, created_at);

-- 作者对某条自审意见的反馈。
--
-- useful    ：这条说得对（正面样本，用于判断哪些规则真有用）
-- irrelevant：别再报这类（按作品沉淀成评审偏好，可在设置里撤回）
--
-- scope='rule' 表示同类问题整体免报（同作品 + 同规则），
-- scope='finding' 只免报这一条（同作品 + 同规则 + 同摘句指纹）。
CREATE TABLE IF NOT EXISTS quality_feedback (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  work_id      TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  run_id       TEXT NOT NULL DEFAULT '',
  rule_id      TEXT NOT NULL,
  rule_name    TEXT NOT NULL DEFAULT '',
  finding_key  TEXT NOT NULL DEFAULT '',
  evidence     TEXT NOT NULL DEFAULT '',
  verdict      TEXT NOT NULL CHECK (verdict IN ('useful','irrelevant')),
  scope        TEXT NOT NULL DEFAULT 'finding' CHECK (scope IN ('finding','rule')),
  -- 1=在生效；作者在设置里撤回后置 0，历史反馈仍保留
  active       INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_quality_feedback_work
  ON quality_feedback(work_id, active, created_at);
CREATE INDEX IF NOT EXISTS idx_quality_feedback_rule
  ON quality_feedback(work_id, rule_id, active);

-- Agent 决策记录（P0）。
--
-- 只解决「事后可查」：自审为什么又改一轮、严重度为什么调整、单章字数
-- 为什么这样分。它不驱动任何写作判断；写入失败必须被吞掉，不能挡住交付。
CREATE TABLE IF NOT EXISTS work_decisions (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  work_id       TEXT NOT NULL DEFAULT '',
  chapter_id    TEXT NOT NULL DEFAULT '',
  stage         TEXT NOT NULL,
  actor         TEXT NOT NULL,
  step          TEXT NOT NULL,
  basis_json    TEXT NOT NULL DEFAULT 'null',
  decision_json TEXT NOT NULL DEFAULT 'null',
  reason        TEXT NOT NULL DEFAULT '',
  model         TEXT NOT NULL DEFAULT '',
  thinking      TEXT NOT NULL DEFAULT '',
  tokens_in     INTEGER NOT NULL DEFAULT 0,
  tokens_out    INTEGER NOT NULL DEFAULT 0,
  latency_ms    INTEGER NOT NULL DEFAULT 0,
  -- 稳定去重 key：同一工作/章节/步骤/决定只留一条；空串表示每次都记。
  dedupe_key    TEXT NOT NULL DEFAULT '',
  -- 作者对这条判断的反馈：只记「不同意」，不反过来改历史判断。
  disputed_at   TEXT NOT NULL DEFAULT '',
  dispute_note  TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_work_decisions_work
  ON work_decisions(work_id, created_at);
CREATE INDEX IF NOT EXISTS idx_work_decisions_chapter
  ON work_decisions(chapter_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_work_decisions_dedupe
  ON work_decisions(dedupe_key) WHERE dedupe_key != '';

-- 从作者满意章节自动提炼的编排骨架（P5）。
-- 替代原来需要作者手动开启的内置范文锚点；按作品缓存，来源章节没了就重选。
CREATE TABLE IF NOT EXISTS work_anchor_skeletons (
  work_id            TEXT PRIMARY KEY REFERENCES works(id) ON DELETE CASCADE,
  source_chapter_id  TEXT NOT NULL DEFAULT '',
  source_title       TEXT NOT NULL DEFAULT '',
  content            TEXT NOT NULL DEFAULT '',
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

-- 一致性检查结论（规则层 + 跨章总检）。
--
-- 为什么要落库：检查是重复动作，作者忽略过的问题每次重跑又冒出来，
-- 等于逼他反复做同一个决定。这里用 fingerprint 认同一问题，状态一旦
-- adopted/dismissed 就保持住，重跑只更新快照、不把结论翻回 open。
--
-- source 区分产物来源：
--   rule          规则层（免费、确定）
--   cross_chapter 跨章总检（模型）
CREATE TABLE IF NOT EXISTS consistency_findings (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  work_id       TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  -- 稳定指纹：同一问题跨多次检查保持不变（见 services/consistencyFindings.js）
  fingerprint   TEXT NOT NULL,
  source        TEXT NOT NULL DEFAULT 'rule'
                  CHECK (source IN ('rule','cross_chapter')),
  type          TEXT NOT NULL DEFAULT '',
  severity      TEXT NOT NULL DEFAULT 'medium',
  title         TEXT NOT NULL,
  detail        TEXT DEFAULT '',
  target        TEXT DEFAULT '',
  chapter_id    TEXT,
  chapter_seq   INTEGER DEFAULT 0,
  chapter_title TEXT DEFAULT '',
  block_id      TEXT DEFAULT '',
  quote         TEXT DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'open'
                  CHECK (status IN ('open','adopted','dismissed')),
  first_seen_at TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  UNIQUE (user_id, work_id, fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_consistency_findings_work
  ON consistency_findings (user_id, work_id, status, source);

-- 素材库（每个用户一份）
CREATE TABLE IF NOT EXISTS materials (
  rid          INTEGER PRIMARY KEY AUTOINCREMENT,
  id           TEXT NOT NULL UNIQUE,
  user_id      TEXT REFERENCES users(id) ON DELETE CASCADE,
  title        TEXT NOT NULL,
  body         TEXT,
  source       TEXT,
  source_url   TEXT,
  file_path    TEXT,
  tags         TEXT,
  -- 素材归到哪部作品。空串 = 全库通用，不绑作品。
  work_id      TEXT,
  -- 出处（书名/篇目/网页标题）。标 sourced 时非空，missing 时必须为空。
  provenance   TEXT NOT NULL DEFAULT '',
  -- sourced / inferable / missing。老数据迁移后一律 inferable，绝不冒充有出处。
  confidence   TEXT NOT NULL DEFAULT 'inferable',
  -- web / model / internal / user。web 必须有可核的 search_log。
  origin       TEXT NOT NULL DEFAULT 'user',
  -- active / pending / retracted。pending 需用户批量确认后才进检索。
  status       TEXT NOT NULL DEFAULT 'active',
  -- user / agent。
  created_by   TEXT NOT NULL DEFAULT 'user',
  -- 联网检索记录（JSON）：query、返回条数、命中 URL、抓取成败。
  search_log   TEXT NOT NULL DEFAULT '',
  char_count   INTEGER DEFAULT 0,
  page_count   INTEGER DEFAULT 0,
  created_at   TEXT NOT NULL,
  modified_at  TEXT NOT NULL
);

-- 素材全文索引。存的是 bigram 化后的文本（见 services/search/local.js），
-- 所以用普通 FTS5 表而非 external content 表——external content 模式下
-- 索引内容必须与 materials 原文一致，bigram 化后就不再一致了。
-- rowid 对齐 materials.rid，业务 id 另存一列供回查。
CREATE VIRTUAL TABLE IF NOT EXISTS materials_fts USING fts5(
  title, body, tags,
  material_id UNINDEXED,
  tokenize='unicode61'
);

-- 素材删除时清掉索引残留。
-- 写入/更新不在这里做触发器：bigram 转换只能由应用层完成（设计文档 §3.3 方案 B）。
CREATE TRIGGER IF NOT EXISTS materials_ad AFTER DELETE ON materials BEGIN
  DELETE FROM materials_fts WHERE rowid = old.rid;
END;

-- 灵感速记（每个用户一份）
--
-- work_id / chapter_id 决定它归哪部作品、哪一章：灵感的上下文注入与列表都按这两个
-- 字段隔离，绝不跨作品或跨章串用。pinned 用于置顶；content_hash 用于同一作品同一章
-- 去重（同一条内容不会被反复收进来）。
CREATE TABLE IF NOT EXISTS inspirations (
  id           TEXT PRIMARY KEY,
  user_id      TEXT REFERENCES users(id) ON DELETE CASCADE,
  work_id      TEXT,
  chapter_id   TEXT,
  text         TEXT NOT NULL,
  tags         TEXT,
  consumed     INTEGER DEFAULT 0,
  pinned       INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL
);

-- 被作者忽略的灵感方向。按作品 / 章节 / 内容指纹去重，重开面板时按它过滤，
-- 全部忽略就显示空态，不会又冒出来。
CREATE TABLE IF NOT EXISTS inspiration_ignores (
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  work_id      TEXT NOT NULL,
  chapter_id   TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL,
  text         TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (user_id, work_id, chapter_id, content_hash)
);
CREATE INDEX IF NOT EXISTS idx_inspiration_ignores_work
  ON inspiration_ignores (user_id, work_id, chapter_id);

-- AI 会话（每个用户一份；work_id 可为空表示不挂作品的通用对话）
CREATE TABLE IF NOT EXISTS conversations (
  id           TEXT PRIMARY KEY,
  user_id      TEXT REFERENCES users(id) ON DELETE CASCADE,
  work_id      TEXT REFERENCES works(id) ON DELETE CASCADE,
  title        TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role            TEXT NOT NULL,
  content         TEXT NOT NULL,
  role_key        TEXT,
  action          TEXT,
  payload         TEXT,
  citations       TEXT,
  created_at      TEXT NOT NULL,
  -- complete：正常完成；interrupted：客户端断开，只留下了已流出的半截正文。
  -- 半截消息只在历史里给作者看，不参与写作上下文与字数/段落校验。
  status          TEXT NOT NULL DEFAULT 'complete'
                    CHECK (status IN ('complete','interrupted'))
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);

-- 审稿意见的处理记录（忽略 / 申诉）。
--
-- 意见本体仍存在 messages.payload.findings 里（与 handled 同处），
-- 这里只记作者对某一条意见的动作与理由：忽略必须写一句原因（忽略后不复活），
-- 申诉要把理由和 AI 的回应一起留下来。按 (message_id, finding_id) 唯一，
-- 重复提交只更新状态，不会堆出第二条。
--
-- 单独建表而不是塞进 quality_feedback：后者是「质量自审规则」维度的反馈，
-- verdict 的 CHECK 只有 useful/irrelevant，且以 rule_id 为主键线索；
-- 审稿意见没有 rule_id，也不能把 ignore/appeal 混进规则免报里。
CREATE TABLE IF NOT EXISTS finding_reviews (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  work_id      TEXT NOT NULL DEFAULT '',
  chapter_id   TEXT NOT NULL DEFAULT '',
  message_id   TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  finding_id   TEXT NOT NULL,
  -- ignored：不再作为待办出现；appealed：作者有异议，等 AI 回应
  -- rejected：作者否掉这条改法方向；resolved：作者按这条意见改完了
  verdict      TEXT NOT NULL CHECK (verdict IN ('ignored','appealed','rejected','resolved')),
  reason       TEXT NOT NULL DEFAULT '',
  reply        TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_finding_reviews_unique
  ON finding_reviews(message_id, finding_id);
CREATE INDEX IF NOT EXISTS idx_finding_reviews_chapter
  ON finding_reviews(chapter_id, created_at);

-- 提示词覆盖（每个用户一份）。
-- 主键是 (user_id, id)：同一个角色在不同用户下各有一份覆盖。
CREATE TABLE IF NOT EXISTS prompt_overrides (
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id             TEXT NOT NULL,
  system_prompt  TEXT NOT NULL,
  temperature    REAL,
  model          TEXT,
  thinking       INTEGER,
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (user_id, id)
);

-- 长期记忆台账。每一条记录对应 viking 里的一个记忆块。
--
-- SQLite 始终是唯一事实来源：这块内容是什么、该放在哪个 URI、索引成功没有，
-- 都记在这里。viking 只是可重建的向量存储，删了索引能重建，数据不会丢。
--
-- content 存切块正文，约等于原稿一份。代价是磁盘，
-- 换来的是召回结果不必回查源表就能展示预览。
CREATE TABLE IF NOT EXISTS memory_chunks (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  work_id       TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  source_type   TEXT NOT NULL CHECK (source_type IN
                  ('chapter','character','setting','conv_raw','conv_fact','conv_manual')),
  source_id     TEXT NOT NULL,
  chunk_no      INTEGER NOT NULL DEFAULT 0,
  content       TEXT NOT NULL,
  content_hash  TEXT NOT NULL,
  viking_uri    TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','indexing','indexed','failed')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  indexed_at    TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

-- 同一来源的同号块只能有一条：重建时按这个唯一键覆盖。
CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_source_chunk
  ON memory_chunks (source_type, source_id, chunk_no);
CREATE INDEX IF NOT EXISTS idx_memory_work
  ON memory_chunks (user_id, work_id, source_type);
CREATE INDEX IF NOT EXISTS idx_memory_status
  ON memory_chunks (status, updated_at);

-- 记忆索引的元信息。
--
-- embedding_model / embedding_dim 记的是建索引时用的模型与维度。
-- 换模型后旧向量维度对不上，混用会得到静默的错误结果——
-- 启动时拿它跟 sidecar /health 报的当前模型比对，不一致就拒绝召回并要求重建。
CREATE TABLE IF NOT EXISTS memory_index_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 长期记忆台账（作者可见、可清理）。
--
-- 与 memory_chunks（向量召回台账）分工不同：
--   - 通用型（scope='general'）：跨作品长期偏好（冷峻白描、不要现代词、每章 5000 字），
--     work_id 为空，每次生成常驻注入；
--   - 专用型（scope=work/chapter/character/plot）：必须记录来源，
--     只在来源相关时注入；来源删除后标成 invalid，检索与注入都不再使用。
--
-- 通用记忆的 source_type/source_id 都是空串；专用记忆不允许空来源（由写入层校验）。
CREATE TABLE IF NOT EXISTS memories (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  work_id        TEXT REFERENCES works(id) ON DELETE CASCADE,
  scope          TEXT NOT NULL CHECK (scope IN ('general','work','chapter','character','plot')),
  source_type    TEXT NOT NULL DEFAULT '' CHECK (source_type IN ('','work','chapter','character','plot')),
  source_id      TEXT NOT NULL DEFAULT '',
  text           TEXT NOT NULL,
  content_hash   TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','invalid')),
  invalid_reason TEXT NOT NULL DEFAULT '',
  origin         TEXT NOT NULL DEFAULT 'manual',
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

-- 同一条内容在同一来源下只留一行；通用记忆按 (用户, scope, 内容) 去重。
CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_dedupe
  ON memories (user_id, IFNULL(work_id, ''), scope, source_type, source_id, content_hash);
CREATE INDEX IF NOT EXISTS idx_memories_work
  ON memories (user_id, work_id, status, scope);
CREATE INDEX IF NOT EXISTS idx_memories_source
  ON memories (source_type, source_id);

-- 删除墓碑：作者删掉的记忆不能被下一次抽取原样写回来。
CREATE TABLE IF NOT EXISTS memory_tombstones (
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content_hash TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (user_id, content_hash)
);

-- 召回块排除台账。与 memory_tombstones 分工不同：
--   墓碑 = 作者删除台账条目，禁止下一次抽取把同一内容写回（跨作品、按内容 hash）；
--   排除 = 作者剔除 AI 召回块，禁止再次召回（按作品、按块 hash 或整来源，可撤销）。
--
-- 剔除**不删块、不删向量、不写墓碑**：原块还在台账里，作者能看见也能撤销。
-- 排除键优先用 content_hash（重切块后块号会漂移，hash 不会）；
-- chunk_no 只存下来做展示。唯一索引用 partial index 分别约束两种粒度。
CREATE TABLE IF NOT EXISTS memory_exclusions (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  work_id      TEXT NOT NULL,
  scope        TEXT NOT NULL DEFAULT 'chunk' CHECK (scope IN ('chunk','source')),
  source_type  TEXT NOT NULL,
  source_id    TEXT NOT NULL,
  chunk_no     INTEGER NOT NULL DEFAULT -1,
  content_hash TEXT NOT NULL DEFAULT '',
  reason       TEXT NOT NULL DEFAULT '',
  origin       TEXT NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual','cascade')),
  created_at   TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_mem_excl_chunk
  ON memory_exclusions(user_id, source_type, source_id, content_hash)
  WHERE scope = 'chunk';
CREATE UNIQUE INDEX IF NOT EXISTS idx_mem_excl_source
  ON memory_exclusions(user_id, source_type, source_id)
  WHERE scope = 'source';
CREATE INDEX IF NOT EXISTS idx_mem_excl_work
  ON memory_exclusions(user_id, work_id);

-- 记忆来源。一条记忆可挂多个来源；重新生成/删除消息时据此回收。
-- 不建外键：升级库上 PRAGMA foreign_keys 不总开，清理由代码显式完成。
CREATE TABLE IF NOT EXISTS memory_provenance (
  memory_id   TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  work_id     TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('message','chapter','manual')),
  source_id   TEXT NOT NULL,
  origin      TEXT NOT NULL CHECK (origin IN ('extract','manual')),
  created_at  TEXT NOT NULL,
  PRIMARY KEY (memory_id, source_kind, source_id, origin)
);

CREATE INDEX IF NOT EXISTS idx_memory_prov_source
  ON memory_provenance(user_id, source_kind, source_id);
CREATE INDEX IF NOT EXISTS idx_memory_prov_work
  ON memory_provenance(user_id, work_id);

-- 文风规则卡。
--
-- 作者存下「我心中的好文章」「我讨厌的文章」，系统把它蒸馏成可执行的规则
-- （句长区间、对白占比、比喻密度、禁用词表），规则常驻注入 AI 上下文。
--
-- **原文不入库**。这张表只存蒸馏后的规则、来源标注与摘要。
-- 理由：坏样例最可能来自别人的作品，原文入库等于长期持有他人版权内容；
-- 而且规则才是 AI 真正要用的东西，原文留着只会让人误以为它会被喂给模型。
-- 摘要只给「从自己章节选的样例」留（≤100 字），粘贴的样例不留——
-- 粘贴的原文很可能来自别人，留片段也是替对方保管。
--
-- work_id 为 NULL 表示全局规则卡；作品级卡片整类替换同 kind 的全局卡片
-- （叠加会产生「既要 A 又要非 A」的矛盾要求）。
CREATE TABLE IF NOT EXISTS style_cards (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  work_id      TEXT REFERENCES works(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('good','bad')),
  title        TEXT NOT NULL,
  source       TEXT NOT NULL DEFAULT 'paste' CHECK (source IN ('paste','chapter')),
  chapter_id   TEXT,
  excerpt      TEXT,
  rules        TEXT NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL,
  modified_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_style_cards_user
  ON style_cards (user_id, work_id, kind);

-- 用户反馈。作者提的问题、想要的功能、遇到的故障，都落在这里。
--
-- status 由运营侧改（new / triaged / resolved），
-- 目前没有后台页面，改库即可，先把通道建起来。
CREATE TABLE IF NOT EXISTS feedbacks (
  id         TEXT PRIMARY KEY,
  user_id    TEXT REFERENCES users(id) ON DELETE CASCADE,
  category   TEXT NOT NULL DEFAULT 'other',
  content    TEXT NOT NULL,
  contact    TEXT,
  status     TEXT NOT NULL DEFAULT 'new'
             CHECK (status IN ('new','triaged','resolved')),
  reply      TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feedbacks_user
  ON feedbacks (user_id, created_at);

-- 范文编排锚点。
--
-- 作者授权后，把一段从基线范文里精选的编排示范注入写手 system，
-- 紧挨节拍表。user_id 就是主键：一个作者只允许存在一张锚点，
-- 重复开启是覆盖同一行，不会出现第二张。
--
-- 撤回时 content 必须真的置空。只把 enabled 关掉而留着正文，
-- 一旦后续代码忽略开关就会静默复活；withdrawn_at 用来在设置页
-- 显示「这张锚点撤回过」，与「从未开启」区分开。
CREATE TABLE IF NOT EXISTS reference_anchors (
  user_id      TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled      INTEGER NOT NULL DEFAULT 0,
  content      TEXT,
  source       TEXT,
  confirmed_at TEXT,
  withdrawn_at TEXT,
  updated_at   TEXT NOT NULL
);

-- 历史锚点库。
--
-- 一条锚点是「不能写错什么」的史实断言，与 reference_anchors（怎么写）
-- 是两回事。confidence 分三档，其中两条 CHECK 是数据层的硬约束：
--   * sourced 必须给书名 + 卷次/条目，无出处不得入库；
--   * blank 天然不可作为不可变校验器，强制 immutable = 0。
-- 只有 status = 'active' 的锚点参与注入与章末断言。
CREATE TABLE IF NOT EXISTS work_anchors (
  id             TEXT PRIMARY KEY,
  work_id        TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL CHECK (kind IN ('event','person','time','place','office','custom')),
  subject        TEXT NOT NULL,
  claim          TEXT NOT NULL,
  confidence     TEXT NOT NULL CHECK (confidence IN ('sourced','inferable','blank')),
  source_title   TEXT,
  source_locator TEXT,
  source_quote   TEXT,
  rules          TEXT NOT NULL DEFAULT '[]',
  immutable      INTEGER NOT NULL DEFAULT 1,
  -- 来源素材 id。只做溯源与幂等判断，**不是外键**：
  -- 素材改了不会自动改锚点，也不做双向同步。
  source_material_id TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending','active','rejected')),
  created_at     TEXT NOT NULL,
  modified_at    TEXT NOT NULL,
  CHECK (confidence <> 'sourced'
         OR (source_title IS NOT NULL AND source_title <> ''
             AND source_locator IS NOT NULL AND source_locator <> '')),
  CHECK (confidence <> 'blank' OR immutable = 0)
);
CREATE INDEX IF NOT EXISTS idx_work_anchors
  ON work_anchors (work_id, status, kind);

-- 史料空白区。正史无载、可合法虚构的区间，单独成表，不混进锚点库。
CREATE TABLE IF NOT EXISTS work_blank_areas (
  id          TEXT PRIMARY KEY,
  work_id     TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  topic       TEXT NOT NULL,
  why_blank   TEXT,
  usable_for  TEXT,
  status      TEXT NOT NULL DEFAULT 'active'
              CHECK (status IN ('active','closed')),
  created_at  TEXT NOT NULL,
  modified_at TEXT NOT NULL
);

-- 章末断言命中记录。作者确认「有意改写」后标记 dismissed，
-- 同规则同锚点不再重复报；block 级不允许 dismiss。
CREATE TABLE IF NOT EXISTS anchor_violations (
  id           TEXT PRIMARY KEY,
  work_id      TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  chapter_id   TEXT REFERENCES chapters(id) ON DELETE CASCADE,
  anchor_id    TEXT REFERENCES work_anchors(id) ON DELETE CASCADE,
  rule_type    TEXT NOT NULL,
  severity     TEXT NOT NULL CHECK (severity IN ('block','warn')),
  quote        TEXT NOT NULL,
  offset_start INTEGER,
  detail       TEXT,
  dismissed    INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL
);

-- 秘密的叙事容器。作者先写整条秘密，再拆成事实单元。
CREATE TABLE IF NOT EXISTS story_secrets (
  id          TEXT PRIMARY KEY,
  work_id     TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  content     TEXT NOT NULL,
  reveal_seq  INTEGER,
  status      TEXT NOT NULL DEFAULT 'active'
              CHECK (status IN ('active','revealed','dropped')),
  created_at  TEXT NOT NULL,
  modified_at TEXT NOT NULL
);

-- 事实单元：秘密被拆成的最小可被告知单位。
CREATE TABLE IF NOT EXISTS story_facts (
  id          TEXT PRIMARY KEY,
  work_id     TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  secret_id   TEXT REFERENCES story_secrets(id) ON DELETE CASCADE,
  part_no     INTEGER NOT NULL DEFAULT 1,
  content     TEXT NOT NULL,
  keywords    TEXT,
  -- secret：需要 withhold 的秘密；background：主角首次出场必须交代的背景事实
  -- （年龄/籍贯/寄养原因），对应分场 brief 的 mustReveal。
  fact_type   TEXT NOT NULL DEFAULT 'secret',
  created_at  TEXT NOT NULL,
  modified_at TEXT NOT NULL
);

-- 知情矩阵：只记状态变化点。
--
-- chapter_seq = N 表示「第 N 章写完后生效」，所以生成第 N 章时只能读到
-- chapter_seq <= N - 1 的行。这条语义由 services/pipeline/knowledge.js
-- 的 knowledgeAt() 统一收口，调用方不要自己拼条件。
CREATE TABLE IF NOT EXISTS knowledge_matrix (
  id            TEXT PRIMARY KEY,
  work_id       TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  character_id  TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  fact_id       TEXT NOT NULL REFERENCES story_facts(id) ON DELETE CASCADE,
  chapter_seq   INTEGER NOT NULL,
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

-- 证据台账：物证/人证在谁手上、被谁见过、何时暴露。
CREATE TABLE IF NOT EXISTS evidence_items (
  id            TEXT PRIMARY KEY,
  work_id       TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  fact_id       TEXT REFERENCES story_facts(id) ON DELETE SET NULL,
  title         TEXT NOT NULL,
  description   TEXT,
  holder_character_id TEXT REFERENCES characters(id) ON DELETE SET NULL,
  holder_kind   TEXT NOT NULL DEFAULT 'character'
                CHECK (holder_kind IN ('character','place','none')),
  seen_by       TEXT NOT NULL DEFAULT '[]',
  acquired_seq  INTEGER,
  exposed_seq   INTEGER,
  destroyed_seq INTEGER,
  status        TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active','destroyed','exposed')),
  created_at    TEXT NOT NULL,
  modified_at   TEXT NOT NULL
);

-- 待确认的知情变化：扫描没有全过的条目先落在这里，作者确认后才写 knowledge_matrix。
-- 实体可能没解析出来（角色不存在/事实不存在），所以 character_id、fact_id 允许 NULL，
-- 同时保留模型给的原始名字/编号，作者才能判断它到底想说什么。
CREATE TABLE IF NOT EXISTS knowledge_pending (
  id            TEXT PRIMARY KEY,
  work_id       TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  chapter_id    TEXT REFERENCES chapters(id) ON DELETE SET NULL,
  chapter_seq   INTEGER NOT NULL,
  character_id  TEXT REFERENCES characters(id) ON DELETE SET NULL,
  character_name TEXT NOT NULL,
  fact_id       TEXT REFERENCES story_facts(id) ON DELETE SET NULL,
  fact_label    TEXT NOT NULL,
  from_state    TEXT NOT NULL,
  to_state      TEXT NOT NULL,
  evidence      TEXT NOT NULL,
  reason        TEXT NOT NULL,
  -- 来路：candidate=规则层候选命中；model_only=模型自报（低可信，必须人工确认）
  source        TEXT NOT NULL DEFAULT 'candidate'
                CHECK (source IN ('candidate','model_only','rule')),
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','confirmed','dismissed')),
  created_at    TEXT NOT NULL,
  modified_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_knowledge_pending_work
  ON knowledge_pending (work_id, status, created_at);

-- 设定压力测试的风险清单（HP9 / P.7）。
--
-- 只存「可能穿帮」的提案，不改任何设定；作者在风险清单页逐条采纳或忽略。
-- earliest_break_chapter 必须是整数：模型写「第十章左右」这类文本时，
-- 该条在服务层就被丢弃，不落库。
CREATE TABLE IF NOT EXISTS setting_risks (
  id            TEXT PRIMARY KEY,
  work_id       TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  category      TEXT NOT NULL CHECK (category IN ('institution','evidence','time','human')),
  title         TEXT NOT NULL,
  detail        TEXT NOT NULL,
  earliest_break_chapter INTEGER,
  fix           TEXT,
  severity      TEXT NOT NULL DEFAULT 'warn' CHECK (severity IN ('block','warn')),
  anchor_id     TEXT REFERENCES work_anchors(id) ON DELETE SET NULL,
  status        TEXT NOT NULL DEFAULT 'open'
                CHECK (status IN ('open','accepted','dismissed')),
  created_at    TEXT NOT NULL,
  modified_at   TEXT NOT NULL
);

-- 章节拍表落库（HP11 / P.8.2）。
--
-- 同一章只保留最近一次规划：重进同一章或重开写时直接复用，
-- 只有大纲或正文指纹变化（计划已过期）才重新规划。
-- HP11 只落 plan 与 brief；options/chosen 留给 HP12 的暂停点使用。
CREATE TABLE IF NOT EXISTS chapter_plans (
  id           TEXT PRIMARY KEY,
  work_id      TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  chapter_id   TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  plan         TEXT NOT NULL,
  brief        TEXT,
  status       TEXT NOT NULL DEFAULT 'draft'
               CHECK (status IN ('draft','awaiting_choice','confirmed','abandoned')),
  options      TEXT NOT NULL DEFAULT '[]',
  chosen       TEXT,
  outline_hash TEXT NOT NULL DEFAULT '',
  body_hash    TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

-- 形态后台修补（v21）。
--
-- 形态不合格、重写又被 85% 守卫回滚时，正文先交付并落库；这里记一条修补任务，
-- 后台按「不砍字」策略修一版，作者在消息里对照后自己决定是否替换。
-- 原文始终以 messages.content / chapters 为准，本表只存修订结果与状态，
-- 不自动改写正文。
--
-- 一个章同一时间只允许一个 pending/running 任务：由下面的部分唯一索引强制，
-- 服务端注册表再做一层内存去重（防重复启动）。
CREATE TABLE IF NOT EXISTS shape_repairs (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  work_id         TEXT NOT NULL,
  chapter_id      TEXT NOT NULL,
  message_id      TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','running','done','failed','cancelled')),
  -- 交付时的不达标项 JSON：[{kind,label,text,ratio,perKilo,limit,deficitChars}]
  shortfall       TEXT NOT NULL DEFAULT '',
  original_chars  INTEGER NOT NULL DEFAULT 0,
  before_json     TEXT NOT NULL DEFAULT '',
  after_json      TEXT NOT NULL DEFAULT '',
  revised_content TEXT,
  applied         INTEGER NOT NULL DEFAULT 0,
  dismissed       INTEGER NOT NULL DEFAULT 0,
  rounds          INTEGER NOT NULL DEFAULT 0,
  calls           INTEGER NOT NULL DEFAULT 0,
  duration_ms     INTEGER NOT NULL DEFAULT 0,
  note            TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_shape_repairs_active
  ON shape_repairs(chapter_id) WHERE status IN ('pending','running');
CREATE INDEX IF NOT EXISTS idx_shape_repairs_message
  ON shape_repairs(message_id);

-- 资料员取材：写手开写前要到的具名素材。
--
-- 只存通过实体接地校验的专名（人物卡/设定/素材/情节卡/大纲里逐字出现），
-- 每条带出处与原文摘句。按 (user_id, work_id, name) 去重：
-- 同一部作品里同一个专名只留一条，后续章节直接复用，不重复问资料员。
CREATE TABLE IF NOT EXISTS research_items (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  work_id     TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  chapter_id  TEXT NOT NULL DEFAULT '',
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL,
  source      TEXT NOT NULL DEFAULT '',
  evidence    TEXT NOT NULL DEFAULT '',
  use_for     TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_research_items_unique
  ON research_items(user_id, work_id, name);
CREATE INDEX IF NOT EXISTS idx_research_items_chapter
  ON research_items(chapter_id);

`;

/**
 * user_id 相关索引必须在补列之后建。
 *
 * 老库（schema 版本 1）没有 user_id，先跑 SCHEMA 里的 CREATE INDEX 会直接报错，
 * 所以这部分从 SCHEMA 里拆出来，等 ensureColumn 完成后再执行。
 */
const USER_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_works_user ON works(user_id, modified_at);
CREATE INDEX IF NOT EXISTS idx_materials_user ON materials(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_materials_user_status ON materials(user_id, status, modified_at);
CREATE INDEX IF NOT EXISTS idx_inspirations_user ON inspirations(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_conversations_user ON conversations(user_id, updated_at);
`;

/**
 * 依赖 ensureColumn 新列的索引。
 *
 * 老库的表可能已存在但还没有这一列（线上 v11 的 work_anchors 就没有
 * source_material_id）。这类索引必须等补列之后再建，否则整次迁移会在
 * CREATE INDEX 处中止。以后新增「索引引用后补列」时一律放这里。
 */
const LATE_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_work_anchors_material
  ON work_anchors (work_id, source_material_id);
-- v15：按来源采纳作废提案。老库这一列由 ensureColumn 补，索引必须在其后建。
CREATE INDEX IF NOT EXISTS idx_card_proposals_origin
  ON card_proposals (user_id, origin_ref, status);
-- v19：设定风险清单。新表本身由 SCHEMA 建好，索引按约定统一放在补列之后。
CREATE INDEX IF NOT EXISTS idx_setting_risks_work
  ON setting_risks (work_id, status, created_at);
-- v20：章节拍表。按章取最近一次规划，索引同样放在补列之后。
CREATE INDEX IF NOT EXISTS idx_chapter_plans_chapter
  ON chapter_plans (chapter_id, updated_at);
-- 26 内增量：灵感按作品 / 章节归档。老库这几列由 ensureColumn 补，索引必须在其后建。
CREATE INDEX IF NOT EXISTS idx_inspirations_work
  ON inspirations (user_id, work_id, chapter_id);
`;

/** 需要 user_id 的业务表。 */
const USER_SCOPED_TABLES = [
  'works',
  'materials',
  'inspirations',
  'conversations',
  'prompt_overrides',
  'style_cards',
];

/**
 * 给已存在的表补一列。
 *
 * SQLite 的 CREATE TABLE IF NOT EXISTS 不会给老表加新列，
 * 而 SCHEMA_VERSION 保持 1（老数据不重建），所以新列要单独补。
 */
function ensureColumn(table, column, definition) {
  return new Promise((resolve, reject) => {
    db.all(`PRAGMA table_info(${table})`, (err, rows) => {
      if (err) {
        reject(err);
        return;
      }
      if (rows.some((r) => r.name === column)) {
        resolve(false);
        return;
      }
      db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`, (alterErr) => {
        if (alterErr) reject(alterErr);
        else resolve(true);
      });
    });
  });
}

/** 执行多条 SQL（无参数），出错即拒绝。 */
function exec(sql) {
  return new Promise((resolve, reject) => {
    db.exec(sql, (err) => (err ? reject(err) : resolve()));
  });
}

/**
 * prompt_overrides 老结构是 id 单列主键（全站一份覆盖），
 * 多用户后必须是 (user_id, id)。SQLite 不能直接改主键，只能重建表，
 * 重建时把老数据整体搬过去（user_id 先留空串，由迁移脚本认领）。
 */
async function ensurePromptOverridesPk() {
  const columns = await all('PRAGMA table_info(prompt_overrides)');
  const pkColumns = columns.filter((c) => c.pk > 0);
  if (pkColumns.length >= 2) return;

  // 事务由 migrate() 统一开启：这里只做重建，失败交给外层 ROLLBACK，
  // 保证重建到一半失败时整次迁移零写入。
  await run(`
    CREATE TABLE prompt_overrides_v2 (
      user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id             TEXT NOT NULL,
      system_prompt  TEXT NOT NULL,
      temperature    REAL,
      model          TEXT,
      thinking       INTEGER,
      updated_at     TEXT NOT NULL,
      PRIMARY KEY (user_id, id)
    )
  `);
  await run(`
    INSERT INTO prompt_overrides_v2
      (user_id, id, system_prompt, temperature, model, thinking, updated_at)
    SELECT COALESCE(user_id, ''), id, system_prompt, temperature, model, thinking, updated_at
    FROM prompt_overrides
  `);
  await run('DROP TABLE prompt_overrides');
  await run('ALTER TABLE prompt_overrides_v2 RENAME TO prompt_overrides');
}

/**
 * v17：card_proposals.kind 增加 'inspiration'。
 *
 * SQLite 不支持修改 CHECK 约束，只能重建表：
 *   1. 建带新 CHECK 的 card_proposals_v17；
 *   2. 按列名原样搬运老数据（id/状态/card_id/来源/时间全部保留）；
 *   3. 删除老表、改名；
 *   4. 两个索引在重建后补建（DROP TABLE 会把旧索引一起带走）。
 *
 * 事务由 migrate() 的 BEGIN IMMEDIATE 统一包裹：任何一步失败都会 ROLLBACK，
 * 老表与 user_version 保持原样，不会出现「表删了数据没搬完」的中间态。
 * 回滚方式：迁移失败自动回滚；若已升级后要退回旧版本，需先从备份恢复数据库，
 * 不能直接把 user_version 改回 16（新表 CHECK 已放宽，旧代码仍可读写，数据不丢）。
 */
async function ensureCardProposalsKinds() {
  const row = await get(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'card_proposals'"
  );
  const sql = String((row && row.sql) || '');
  // 新库/已升级过的库：CHECK 里已经有 inspiration，直接跳过。
  if (!sql || sql.includes("'inspiration'")) return;

  await run(`
    CREATE TABLE card_proposals_v17 (
      id           TEXT PRIMARY KEY,
      user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      work_id      TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
      chapter_id   TEXT REFERENCES chapters(id) ON DELETE CASCADE,
      block_id     TEXT,
      origin_ref   TEXT NOT NULL DEFAULT '',
      kind         TEXT NOT NULL CHECK (kind IN ('character','setting','plot','inspiration')),
      title        TEXT NOT NULL,
      content      TEXT,
      payload      TEXT,
      source_quote TEXT,
      status       TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','confirmed','dismissed')),
      card_id      TEXT,
      created_at   TEXT NOT NULL,
      updated_at   TEXT NOT NULL
    )
  `);
  await run(`
    INSERT INTO card_proposals_v17
      (id, user_id, work_id, chapter_id, block_id, origin_ref, kind, title, content,
       payload, source_quote, status, card_id, created_at, updated_at)
    SELECT id, user_id, work_id, chapter_id, block_id, origin_ref, kind, title, content,
           payload, source_quote, status, card_id, created_at, updated_at
    FROM card_proposals
  `);
  await run('DROP TABLE card_proposals');
  await run('ALTER TABLE card_proposals_v17 RENAME TO card_proposals');
  // DROP TABLE 会带走旧索引，重建后必须补回来；放在 ensureColumn 之后也符合
  // 「依赖补列的索引后建」的约定。
  await run(`
    CREATE INDEX IF NOT EXISTS idx_card_proposals_work
      ON card_proposals(work_id, status, created_at)
  `);
  await run(`
    CREATE INDEX IF NOT EXISTS idx_card_proposals_origin
      ON card_proposals(user_id, origin_ref, status)
  `);
}

/**
 * 26 内增量：finding_reviews.verdict 增加 rejected / resolved。
 *
 * 与 ensureCardProposalsKinds 同一套做法（SQLite 改不了 CHECK，只能重建表）：
 *   1. 建带新 CHECK 的 finding_reviews_v2；
 *   2. 按列名原样搬运老数据（作者的处理记录一条不丢）；
 *   3. 删除老表、改名；
 *   4. 两个索引在重建后补建——DROP TABLE 会把旧索引一起带走，
 *      其中 (message_id, finding_id) 的唯一索引是 ON CONFLICT 的前提，
 *      漏建会让「重复处理同一条意见」直接 500。
 *
 * 事务由 migrate() 的 BEGIN IMMEDIATE 统一包裹：任何一步失败都会 ROLLBACK，
 * 老表与 user_version 保持原样。
 * 回滚方式：迁移失败自动回滚；已升级后要退回旧版，旧代码可以直接跑
 * （user_version 没变，读到的 ignored/appealed 语义不变，其余状态在旧前端
 * 视为未处理）；要彻底回到旧结构则 `DROP TABLE finding_reviews;`，
 * 由旧版启动时按旧 CHECK 重建空表（只丢处理记录）。
 */
async function ensureFindingReviewsVerdicts() {
  const row = await get(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'finding_reviews'"
  );
  const sql = String((row && row.sql) || '');
  // 新库 / 已升级过的库：CHECK 里已经有 rejected，直接跳过。
  if (!sql || sql.includes("'rejected'")) return;

  await run(`
    CREATE TABLE finding_reviews_v2 (
      id           TEXT PRIMARY KEY,
      user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      work_id      TEXT NOT NULL DEFAULT '',
      chapter_id   TEXT NOT NULL DEFAULT '',
      message_id   TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      finding_id   TEXT NOT NULL,
      verdict      TEXT NOT NULL CHECK (verdict IN ('ignored','appealed','rejected','resolved')),
      reason       TEXT NOT NULL DEFAULT '',
      reply        TEXT NOT NULL DEFAULT '',
      created_at   TEXT NOT NULL,
      updated_at   TEXT NOT NULL
    )
  `);
  await run(`
    INSERT INTO finding_reviews_v2
      (id, user_id, work_id, chapter_id, message_id, finding_id,
       verdict, reason, reply, created_at, updated_at)
    SELECT id, user_id, work_id, chapter_id, message_id, finding_id,
           verdict, reason, reply, created_at, updated_at
    FROM finding_reviews
  `);
  await run('DROP TABLE finding_reviews');
  await run('ALTER TABLE finding_reviews_v2 RENAME TO finding_reviews');
  // ON CONFLICT(message_id, finding_id) 依赖这条唯一索引，必须补回来。
  await run(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_finding_reviews_unique
      ON finding_reviews(message_id, finding_id)
  `);
  await run(`
    CREATE INDEX IF NOT EXISTS idx_finding_reviews_chapter
      ON finding_reviews(chapter_id, created_at)
  `);
}

/**
 * 增量迁移。只加表、加列、加索引，不删任何已有业务表。
 * @param {number} fromVersion 当前库的 schema 版本
 */
async function migrate(fromVersion) {
  if (fromVersion === 0) {
    // 首次运行（或版本号之前的老库）：清掉没有保留价值的老表
    console.log('数据库首次初始化');
    await exec('PRAGMA foreign_keys = OFF');
  } else if (fromVersion < SCHEMA_VERSION) {
    console.log(
      `数据库 schema 版本 ${fromVersion} → ${SCHEMA_VERSION}，执行增量迁移（保留全部数据）`
    );
  }

  // 整次迁移放进一个事务：任一步失败就 ROLLBACK，
  // user_version 与所有 ALTER 都不会落地，老库保持原样。
  await run('BEGIN IMMEDIATE');
  try {
    if (fromVersion === 0) {
      for (const table of LEGACY_TABLES) {
        await run(`DROP TABLE IF EXISTS ${table}`);
      }
    }

    // 建缺失的表（IF NOT EXISTS，不会动已有表的数据）
    await exec(SCHEMA);

    // 老表补新列
    for (const table of USER_SCOPED_TABLES) {
      await ensureColumn(table, 'user_id', 'TEXT REFERENCES users(id) ON DELETE CASCADE');
    }
    await ensureColumn('users', 'role', "TEXT DEFAULT 'user'");
    await ensureColumn('materials', 'page_count', 'INTEGER DEFAULT 0');
    // 10 → 11：素材的出处/置信/来源/状态。老行没有可核出处，
    // confidence 默认 inferable（可推定），绝不默认成 sourced。
    await ensureColumn('materials', 'work_id', 'TEXT');
    await ensureColumn('materials', 'provenance', "TEXT NOT NULL DEFAULT ''");
    await ensureColumn('materials', 'confidence', "TEXT NOT NULL DEFAULT 'inferable'");
    await ensureColumn('materials', 'origin', "TEXT NOT NULL DEFAULT 'user'");
    await ensureColumn('materials', 'status', "TEXT NOT NULL DEFAULT 'active'");
    await ensureColumn('materials', 'created_by', "TEXT NOT NULL DEFAULT 'user'");
    await ensureColumn('materials', 'search_log', "TEXT NOT NULL DEFAULT ''");
    // 11 → 12：锚点记录来源素材 id。老锚点留空串，仍按原状态工作。
    await ensureColumn('work_anchors', 'source_material_id', "TEXT NOT NULL DEFAULT ''");
    // 12 → 13：事实类型。老事实都是秘密，默认 secret，不会误当背景事实。
    await ensureColumn('story_facts', 'fact_type', "TEXT NOT NULL DEFAULT 'secret'");
    // 13：知情待确认的来路。老行都来自候选/规则层，默认 candidate。
    await ensureColumn('knowledge_pending', 'source', "TEXT NOT NULL DEFAULT 'candidate'");
    // 13 → 14：消息状态。老消息都是正常完成的，默认 complete；
    // 不建新索引：历史查询仍按 (conversation_id, created_at) 走 idx_messages_conv，
    // status 只在这个小范围里做过滤，单独建索引没有收益。
    await ensureColumn(
      'messages',
      'status',
      "TEXT NOT NULL DEFAULT 'complete' CHECK (status IN ('complete','interrupted'))"
    );
    await ensureColumn('prompt_overrides', 'model', 'TEXT');
    await ensureColumn('prompt_overrides', 'thinking', 'INTEGER');
    await ensureColumn('chapters', 'outline', 'TEXT');
    await ensureColumn('chapters', 'word_count', 'INTEGER DEFAULT 0');
    // 26 内增量：建章卡的视角。只加空列，老章保持空串。
    await ensureColumn('chapters', 'perspective', "TEXT NOT NULL DEFAULT ''");
    // 26 内增量：AI 改动账本的整章退回基线（chapter_versions 的版本 id）。
    // 只加空列，老章为空即「没有基线」，第一次 AI 改动时才建。
    await ensureColumn('chapters', 'ai_baseline_version_id', "TEXT NOT NULL DEFAULT ''");
    // 26 内增量：跨章前情里作者改的那一句。只加空列，老章为空即「没改」。
    await ensureColumn('chapters', 'recap_note', "TEXT NOT NULL DEFAULT ''");
    // 17 → 18：章节摘要。只加空列，老章不回填、正文不动；
    // 依赖的查询走既有 idx_chapters_work，不需要补建索引。
    await ensureColumn('chapters', 'summary', 'TEXT');
    await ensureColumn('chapters', 'summary_words', 'INTEGER DEFAULT 0');
    await ensureColumn('chapters', 'summary_updated_at', 'TEXT');
    await ensureColumn('works', 'target_words', 'INTEGER DEFAULT 0');
    // 6 → 7：卡片来源。老库不会因为 SCHEMA 里的新列自动补上，必须单独 ALTER。
    await ensureColumn('characters', 'source_chapter_id', 'TEXT');
    await ensureColumn('characters', 'source_block_id', 'TEXT');
    await ensureColumn('settings', 'source_chapter_id', 'TEXT');
    await ensureColumn('settings', 'source_block_id', 'TEXT');
    await ensureColumn('plot_cards', 'source_block_id', 'TEXT');
    // 14 → 15：提案记录来源采纳。老库补列后再建依赖它的索引（LATE_INDEXES）。
    await ensureColumn('card_proposals', 'origin_ref', "TEXT NOT NULL DEFAULT ''");
    // 7 → 8：模板开关。SCHEMA 已含该列，老库必须单独补。
    await ensureColumn('works', 'template', "TEXT NOT NULL DEFAULT ''");
    // 22 → 23：质量自审配置。只加空列，老作品回落到默认配置，不改变现有行为。
    await ensureColumn('works', 'quality_config', "TEXT NOT NULL DEFAULT ''");
    // 23 → 24：写法配置。只加空列，老作品回落到默认写法配置，不改变现有行为。
    await ensureColumn('works', 'writing_config', "TEXT NOT NULL DEFAULT ''");
    // 24 → 25：Agent 决策记录。SCHEMA 里是 CREATE TABLE IF NOT EXISTS，
    // 老库启动时会自动补建，不需要额外 ALTER；也不改动任何老数据。
    // 25 → 26：决策反馈两列 + 自动编排骨架表。老库补空列、建空表，不改老数据。
    await ensureColumn('work_decisions', 'disputed_at', "TEXT NOT NULL DEFAULT ''");
    await ensureColumn('work_decisions', 'dispute_note', "TEXT NOT NULL DEFAULT ''");
    // 8 → 9：人物卡四列。老行保持 NULL，formatCharacter 不会输出空标签。
    await ensureColumn('characters', 'canon', 'TEXT');
    await ensureColumn('characters', 'stance', 'TEXT');
    await ensureColumn('characters', 'bottom_line', 'TEXT');
    await ensureColumn('characters', 'weakness', 'TEXT');
    // 26 内增量：人物卡三组变量。老卡保持 NULL，上下文与 OOC 判定行为不变。
    await ensureColumn('characters', 'physio_age', 'TEXT');
    await ensureColumn('characters', 'physio_looks', 'TEXT');
    await ensureColumn('characters', 'physio_habit', 'TEXT');
    await ensureColumn('characters', 'social_origin', 'TEXT');
    await ensureColumn('characters', 'social_job', 'TEXT');
    await ensureColumn('characters', 'social_class', 'TEXT');
    await ensureColumn('characters', 'social_relations', 'TEXT');
    await ensureColumn('characters', 'psych_want', 'TEXT');
    await ensureColumn('characters', 'psych_fear', 'TEXT');
    await ensureColumn('characters', 'psych_belief', 'TEXT');
    // 26 内增量：情节卡待同步标记。只加空列，老卡默认 0（正常）。
    await ensureColumn('plot_cards', 'stale', 'INTEGER NOT NULL DEFAULT 0');
    // 26 内增量：灵感归属与置顶。老便签没有归属，下面统一回填到作者最近改过的作品，
    // 避免旧数据在新列表里消失，也避免它跨作品出现。
    await ensureColumn('inspirations', 'work_id', 'TEXT');
    await ensureColumn('inspirations', 'chapter_id', 'TEXT');
    await ensureColumn('inspirations', 'pinned', 'INTEGER NOT NULL DEFAULT 0');
    await ensureColumn('inspirations', 'content_hash', "TEXT NOT NULL DEFAULT ''");
    await run(
      `UPDATE inspirations
       SET work_id = (
         SELECT w.id FROM works w
         WHERE w.user_id = inspirations.user_id
         ORDER BY w.modified_at DESC LIMIT 1
       )
       WHERE work_id IS NULL`
    );

    // prompt_overrides 需要复合主键，老库要重建一次（数据整体保留）
    await ensurePromptOverridesPk();

    // 16 → 17：card_proposals 的 CHECK 增加 inspiration（重建表，数据原样搬运）
    await ensureCardProposalsKinds();

    // 26 内增量：finding_reviews 的 CHECK 增加 rejected / resolved（同一套重建）
    await ensureFindingReviewsVerdicts();

    // 依赖补列的索引必须放在 ensureColumn 之后：
    // 老库的 work_anchors 可能已有表、没有 source_material_id。
    await exec(LATE_INDEXES);

    // 依赖 user_id 的索引要等补列完成
    await exec(USER_INDEXES);

    await run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    await run('COMMIT');
  } catch (err) {
    await run('ROLLBACK').catch(() => {});
    throw err;
  }

  // 老库重建时外键曾被关掉，建完新表再开启，否则 ON DELETE CASCADE 不生效
  if (fromVersion === 0) {
    await exec('PRAGMA foreign_keys = ON');
  }
}

/**
 * 初始化数据库：按版本号做增量迁移。
 * @returns {Promise<void>}
 */
function initDatabase() {
  return new Promise((resolve, reject) => {
    db.get('PRAGMA user_version', (err, row) => {
      if (err) {
        reject(err);
        return;
      }

      const currentVersion = row ? row.user_version : 0;

      if (currentVersion > SCHEMA_VERSION) {
        reject(
          new Error(
            `数据库 schema 版本 ${currentVersion} 高于当前服务端支持的 ${SCHEMA_VERSION}，请勿降级运行`
          )
        );
        return;
      }

      migrate(currentVersion).then(resolve).catch(reject);
    });
  });
}

// ---------------------------------------------------------------------------
// 查询封装
// ---------------------------------------------------------------------------
function all(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });
}

function get(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
  });
}

function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

/**
 * 在事务中执行一组语句。任一语句失败则整体回滚。
 * @param {Array<{sql: string, params?: any[]}>} statements
 */
async function transaction(statements) {
  await run('BEGIN');
  try {
    for (const stmt of statements) {
      await run(stmt.sql, stmt.params || []);
    }
    await run('COMMIT');
  } catch (err) {
    await run('ROLLBACK').catch(() => {});
    throw err;
  }
}

const ready = initDatabase();

/**
 * 关闭数据库连接。
 *
 * 恢复备份时用：备份 zip 里的 curiosity.db 会整个替换掉当前的库文件。
 * 连接开着的时候换文件，运行中的连接句柄仍指向旧 inode，继续读写会写进
 * 没人看的文件，内存里的页缓存也可能把恢复出来的数据覆盖掉。
 */
function close() {
  return new Promise((resolve, reject) => {
    db.close((err) => (err ? reject(err) : resolve()));
  });
}

/**
 * 重新打开库文件并跑一遍建表与迁移。
 *
 * 和 close() 配对使用：close() → 换文件 → reopen()。
 */
function reopen() {
  db = new sqlite3.Database(config.dbPath);
  return initDatabase();
}

module.exports = { db, all, get, run, transaction, ready, close, reopen };
