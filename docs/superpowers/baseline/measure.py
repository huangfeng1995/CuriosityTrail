#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
范文基线度量（只读）。

用法：
    python3 docs/superpowers/baseline/measure.py [sample.md]

口径说明：
  - 总字数：与线上 `web/server/services/wordCount.js` 的 `countWords` 同口径
    （CJK 逐字 + 非空白标点逐字 + 英文/数字按词），即编辑器里作者看到的字数。
    同时单独输出 `wordsCjk`（纯汉字数），避免和「汉字数」混淆。
  - 对白占比：复刻 `metrics.js:measureDialogueRatio` 的纯文本路径——统计
    “…”内字数 / 总字数；另给 `dialogueOnlyRatio`（排除“大汉朝廷”这类术语引用）。
  - 句长：按 [。！？；!?;…] 切句，句内用 countWords 同口径；短句 = ≤12 字。
  - 比喻密度：复刻 `metrics.js:measureImageryDensity` 的标记词口径。
  - 专名：按最长匹配、不重叠计数，分人物/地名/官职/年号四类；给出现次数
    密度与去重词种数。
  - 节拍数：脚本内嵌人工标注的场景边界（BEATS），只做统计、不自动推断。

本脚本不写文件、不联网、不依赖第三方库。
"""

import json
import re
import sys
from pathlib import Path

CJK_RE = re.compile(r'[\u4e00-\u9fff]')
CJK_CHAR = re.compile(r'[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]')
WORD_RE = re.compile(r"[A-Za-z0-9]+(?:['’\-][A-Za-z0-9]+)*")
IMAGERY_MARKERS = ["像", "如同", "仿佛", "宛如", "好似", "犹如"]

# 人工标注的节拍边界（段号从 1 开始，闭区间）。
# 段号对应 sample.md 的自然段；划分依据是「场景/事件单元发生变化」。
BEATS = [
    {"id": "B1", "label": "雪林瞄鹿", "paras": (1, 3)},
    {"id": "B2", "label": "故意失手", "paras": (4, 5)},
    {"id": "B3", "label": "同伴嗔怪与和解", "paras": (6, 12)},
    {"id": "B4", "label": "回城途中", "paras": (13, 24)},
    {"id": "B5", "label": "父亲突至入府", "paras": (25, 42)},
    {"id": "B6", "label": "司空征辟、即刻赴许都", "paras": (43, 45)},
]

PERSON = [
    "杨平", "司马懿", "司马防", "杨俊", "司马朗", "仲达", "义和",
    "曹操", "曹孟德", "董仲颖", "袁本初", "吕奉先", "袁公路", "宋襄公",
]
PLACE = ["温县", "许都", "河内", "获嘉", "西凉", "河北", "荆州", "山东", "中原", "司马府"]
OFFICE = [
    "司空", "征辟", "符传", "传诏", "掾属", "曹掾", "京兆尹", "县令",
    "郡丞", "令史", "孝廉", "茂才", "署郎", "九卿", "列侯", "曲梁长", "传车",
]
ERA = ["光和四年", "建安四年", "光和", "建安"]

SPEECH_CUES = ("道", "说", "喊", "问", "答", "催促", "喃喃", "冷笑", "吼")


def count_words(text):
    """复刻 wordCount.js:countWords。"""
    count = 0
    for ch in text:
        if CJK_CHAR.match(ch):
            count += 1
    for ch in text:
        if ch.isspace():
            continue
        if CJK_CHAR.match(ch):
            continue
        if re.match(r'[A-Za-z0-9]', ch):
            continue
        count += 1
    count += len(WORD_RE.findall(text))
    return count


def cjk_len(text):
    return len(CJK_RE.findall(text))


def split_paragraphs(text):
    return [p.strip() for p in re.split(r'\n+', text) if p.strip()]


def quote_spans(text):
    return [(m.start(), m.group(1)) for m in re.finditer(r'“([^“”]*)”', text)]


def is_dialogue(text, start, inner):
    if any(ch in inner for ch in "。！？…"):
        return True
    if cjk_len(inner) >= 10:
        return True
    before = text[max(0, start - 8):start]
    return any(cue in before for cue in SPEECH_CUES)


def measure_dialogue(text):
    total = count_words(text)
    spans = quote_spans(text)
    all_quoted = sum(count_words(inner) for _, inner in spans)
    dialogue = [inner for start, inner in spans if is_dialogue(text, start, inner)]
    return {
        "chars": sum(count_words(s) for s in dialogue),
        "ratio": round(all_quoted / total * 100, 2) if total else 0,
        "dialogueOnlyRatio": round(sum(count_words(s) for s in dialogue) / total * 100, 2) if total else 0,
        "spans": len(spans),
        "dialogueSpans": len(dialogue),
        "paragraphsWithDialogue": sum(
            1 for p in split_paragraphs(text)
            if any(is_dialogue(p, m.start(), m.group(1)) for m in re.finditer(r'“([^“”]*)”', p))
        ),
    }


def measure_sentences(text):
    # 与 metrics.js 完全一致：逐字符扫描，每遇到一个句末标点就切一句，
    # 连续标点（如“……”“？！”）会产生独立的单标点句，不做合并。
    parts = []
    buf = ""
    for ch in text:
        buf += ch
        if ch in "。！？；!?;…":
            if buf.strip():
                parts.append(buf.strip())
            buf = ""
    if buf.strip():
        parts.append(buf.strip())
    lengths = [count_words(p) for p in parts]
    lengths = [n for n in lengths if n > 0]
    short = [n for n in lengths if n <= 12]
    lt12 = [n for n in lengths if n < 12]
    return {
        "count": len(lengths),
        "avg": round(sum(lengths) / len(lengths), 2) if lengths else 0,
        "max": max(lengths) if lengths else 0,
        "shortRatio": round(len(short) / len(lengths) * 100, 2) if lengths else 0,
        "shortCount": len(short),
        "shortRatioLt12": round(len(lt12) / len(lengths) * 100, 2) if lengths else 0,
    }


def measure_imagery(text):
    words = count_words(text)
    hits = 0
    for marker in IMAGERY_MARKERS:
        start = 0
        while True:
            idx = text.find(marker, start)
            if idx < 0:
                break
            hits += 1
            start = idx + len(marker)
    return {"hits": hits, "perKilo": round(hits / words * 1000, 2) if words else 0}


def measure_proper_nouns(text, words):
    terms = {}
    for t in PERSON:
        terms[t] = "person"
    for t in PLACE:
        terms[t] = "place"
    for t in OFFICE:
        terms[t] = "office"
    for t in ERA:
        terms[t] = "era"
    max_len = max(len(t) for t in terms)

    counts = {"person": 0, "place": 0, "office": 0, "era": 0}
    hits = {k: {} for k in counts}
    i = 0
    while i < len(text):
        matched = None
        for size in range(min(max_len, len(text) - i), 0, -1):
            candidate = text[i:i + size]
            if candidate in terms:
                matched = candidate
                break
        if matched:
            cat = terms[matched]
            counts[cat] += 1
            hits[cat][matched] = hits[cat].get(matched, 0) + 1
            i += len(matched)
        else:
            i += 1

    total = sum(counts.values())
    return {
        "counts": counts,
        "total": total,
        "distinct": sum(len(v) for v in hits.values()),
        "perKilo": {k: round(v / words * 1000, 2) if words else 0 for k, v in counts.items()},
        "totalPerKilo": round(total / words * 1000, 2) if words else 0,
        "distinctPerKilo": round(sum(len(v) for v in hits.values()) / words * 1000, 2) if words else 0,
        "hits": {k: v for k, v in hits.items() if v},
    }


def main():
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).with_name("sample.md")
    text = path.read_text(encoding="utf-8").strip()

    paras = split_paragraphs(text)
    words = count_words(text)
    words_cjk = cjk_len(text)
    sentence = measure_sentences(text)
    dialogue = measure_dialogue(text)
    nouns = measure_proper_nouns(text, words)
    imagery = measure_imagery(text)

    beat_rows = []
    for b in BEATS:
        start, end = b["paras"]
        body = "".join(paras[start - 1:end])
        beat_rows.append({
            "id": b["id"],
            "label": b["label"],
            "paras": f"{start}-{end}",
            "words": count_words(body),
            "share": round(count_words(body) / words * 100, 1) if words else 0,
        })

    result = {
        "file": str(path),
        "words": words,
        "wordsCjk": words_cjk,
        "paragraphs": len(paras),
        "avgParagraphWords": round(words / len(paras), 2) if paras else 0,
        "paragraphMin": min(count_words(p) for p in paras),
        "paragraphMax": max(count_words(p) for p in paras),
        "paragraphFunctionDistribution": None,
        "paragraphFunctionNote": "需人工逐段标注，脚本不自动判定",
        "beats": {"count": len(BEATS), "source": "人工标注场景边界，脚本统计", "rows": beat_rows},
        "dialogue": dialogue,
        "sentence": sentence,
        "imagery": imagery,
        "properNoun": nouns,
    }

    print(json.dumps(result, ensure_ascii=False, indent=2))

    print("\n--- 摘要（平台口径）---")
    print(f"总字数: {words}（其中纯汉字 {words_cjk}）")
    print(f"段落数: {len(paras)}，平均 {result['avgParagraphWords']} 字/段，最长 {result['paragraphMax']}")
    print(f"对白占比: {dialogue['ratio']}%（仅对白口径 {dialogue['dialogueOnlyRatio']}%）")
    print(f"句长: 均值 {sentence['avg']}，最长 {sentence['max']}，短句(≤12字) {sentence['shortRatio']}%")
    print(f"比喻密度: {imagery['perKilo']} 处/千字（标记词近似）")
    print(
        "专名密度: "
        f"人名 {nouns['perKilo']['person']}、地名 {nouns['perKilo']['place']}、"
        f"官职 {nouns['perKilo']['office']}、年号 {nouns['perKilo']['era']}、"
        f"合计 {nouns['totalPerKilo']} 个/千字（去重 {nouns['distinct']} 个）"
    )
    print(f"节拍数: {len(BEATS)}")


if __name__ == "__main__":
    main()
