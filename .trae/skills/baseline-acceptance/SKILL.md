---
name: baseline-acceptance
description: Run the CuriosityTrail baseline acceptance loop — same-case generation, auto scoring, manual review. Use when asked to 跑分、判分、验收、同题重跑 or check a chapter against 范文. Not for writing chapters.
---

# 范文验收（跑分 → 判分 → 人工复核）

本技能只做一件事：用固定考题让写作链路生成一章，再按验收口径判分并留下人工结论。
不改代码、不写正文、不提交 git。

## 边界与纪律

- 所有命令都在 `web/server` 目录下执行。
- 跑分会起一个临时数据库和本地服务，跑完自动删除，不碰开发库和线上库。除非要排查，否则不加 `--keep-data`。
- 一次真实跑分要几分钟，必须用后台命令运行，等完成通知；不要轮询、不要 sleep 重试。
- 产物（正文、meta、log、人工评审）一律放 `/tmp`，不要放进工作区。
- 如实记录：未交付就是未交付，不合格就是不合格，不许把「没跑出来」写成达标。
- 不打印、不复制 API 密钥内容。

## 第 1 步 选考题

```bash
node scripts/baseline-check.js --list-cases
node scripts/baseline-check.js --show-case <考题 id>
```

`--show-case` 里的六拍参考答案（目标/阻碍/代价/信息增量/钩子）和专名清单只给阅卷用，不要贴给写手——`services/baseline/cases.js` 的 `toWriterBrief` 已经屏蔽了这部分。

## 第 2 步 跑分

```bash
node scripts/baseline-run.js --case <考题 id> --label <轮次名> \
  --out /tmp/ct-baseline-<轮次名>.md \
  --meta /tmp/ct-baseline-<轮次名>.json \
  > /tmp/ct-baseline-<轮次名>.log 2>&1
```

- **一定要留 `.log`**：自审、拦截、压缩这些判断只能从日志里看出来。
- 模型通道默认沿用 `web/.env` 的 `DEEPSEEK_API_KEY`（`config.js` 会自动加载），默认 deepseek-flash。只有要换通道或模型时才写一份临时 ai-config（权限 0600、内含密钥、不要打印内容），用 `--ai-config <路径>` 传入。
- 脚本已经自动做了这些事，不要手工补：建历史悬疑模板作品、把考题史实写成「已确认」锚点、开启质量自审、把篇幅口径设成 `chapterWords 5000 + strictLengthCap`、遇到 `plan_ready` 暂停时自动选推荐项续跑（最多 3 轮）。
- `--dry-run` 只建数据不调模型，用来确认题面是否正确。
- 没产出 `.md` 时先读 log 尾部找原因，不要原样重跑同一轮。

## 第 3 步 自动判分

```bash
node scripts/baseline-check.js /tmp/ct-baseline-<轮次名>.md \
  --case <考题 id> --label <轮次名> \
  --review /tmp/ct-review-<轮次名>.json \
  --chapter-words 5000 --json
```

- `--chapter-words` 必须和跑分时写入的 `chapterWords` 一致（脚本固定 5000），否则字数区间不是同一口径。
- 门禁只有两项：总字数、黑名单词。段落数、句长、对白、比喻、专名等 8 项默认只对照、不否决；除非用户明确要求严格 H.2，否则不要加 `--h2`。
- 退出码：0 达标，1 不合格，2 人工项没填完。
- 正文文件里只放正文，不要放标题、JSON 或日志。

## 第 4 步 人工复核

必须逐条读完正文再给结论，共 10 项：A1、A2、A3、A6、B1、B2、B3、B4、B5、B6。
判据与阈值以 `services/baseline/judge.js` 的 `MANUAL_ITEMS` 为准。

评审文件格式（外层 `manual` 可省略）：

```json
{
  "manual": {
    "A1": { "status": "pass", "note": "一句话证据" },
    "B5": { "status": "fail", "note": "第 12 段与第 20 段矛盾：……" }
  }
}
```

- `status` 只能是 `pass` 或 `fail`；`note` 必须写清依据（哪一段、哪个情节），不能只写「没问题」。
- B3 对照考题的史实锚点，B4 对照人物卡，B5 重点看时间线与道具持有关系是否接得上。
- 拿不准就判 `fail` 并写清矛盾点，不要为了让某轮通过而放水；脚本刻意没有「一键全过」的参数。
- 不要用 `--manual A1=pass,...` 一次性全填 pass。

## 第 5 步 汇报

用产品语言，每轮一行结论：

- 是否交付（没交付写拦截原因）
- 字数与门禁是否通过
- 未达标的自动项
- 人工项里判 `fail` 的编号与原因
- 与上一轮同题结果的对比

把正文、meta、log、评审文件的路径列出来，方便复查。

## 排障速查（实测踩过的坑）

| 现象 | 去哪看 |
|---|---|
| 没有 `.md` 产出 | log 里的 `ai_chapter_continuity`（整段重演、复读对白会在保存前被拦截）；`ai_plan_paused` 说明历史模板在等作者选择，超过 3 轮续跑就会退出 |
| 字数超标或被删段 | log 里的 `ai_length_trim`：`compressionApplied`（压缩了几段）、`hardTrimmed`（是否硬删）、`keptLast`（章末段是否保住） |
| 自审发现了却没改掉 | log 里的 `ai_quality_review`：每轮的 applied / rejected / unresolved；正文里仍矛盾的，按人工项判 `fail` |
| 想看过程指标 | `--meta` 落盘的 json：`beatCheck`、`segmentInfo`、`qualityReview`、`lengthTrim`、`stopReason`、`planDegraded` |

## 不要做的事

- 不要为了让某一轮通过去改阈值：容忍度集中在 `services/agent/writingConfig.js` 的 `QUANTITY_TOLERANCE` 与 `services/baseline/judge.js` 的 `TOLERANCE`。
- 不要把六拍答案或专名清单贴给写手。
- 不要把跑分产物提交进仓库。
