import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildChapterAnnotations,
  paragraphQuality,
} from '../src/components/Sidebar/chapterAnnotations.js';

/** 一段待定稿里的段落。 */
function para(id, text, extra = {}) {
  return { id, type: 'paragraph', text, accepted: true, ...extra };
}

test('质量提示：段落过长只报一条，短句不报', () => {
  const long = '字'.repeat(240);
  const issue = paragraphQuality(para('p1', long));
  assert.equal(issue.kindLabel, '段落过长');

  const fine = paragraphQuality(para('p2', '他推门进来，没说话。'));
  assert.equal(fine, null);
});

test('质量提示：引号没闭合 / 连续标点 / 段末没落点', () => {
  assert.equal(paragraphQuality(para('p1', '他低声说：「走吧。')).kindLabel, '引号没闭合');
  assert.equal(paragraphQuality(para('p2', '他愣住了，，好一会儿才开口。')).kindLabel, '标点重复');
  assert.equal(paragraphQuality(para('p3', '他站在原地看着那扇门没有动')).kindLabel, '段末没落点');
});

test('按段落分组：审稿意见按原文片段落到对应段落', () => {
  const draft = {
    paragraphs: [
      para('p1', '他推门进来，屋里只有一盏灯。'),
      para('p2', '「你终于来了。」老人说。'),
    ],
  };
  const model = buildChapterAnnotations({
    draft,
    findings: [
      { key: 'a', text: '这句太直白', quote: '他推门进来', severity: 'hard', index: 0 },
      { key: 'b', text: '对白缺潜台词', quote: '你终于来了', severity: 'advice', index: 1 },
    ],
    changes: [],
  });

  assert.equal(model.source, 'draft');
  // 第一条是「整章草稿待定稿」的标记，其余按段落归位。
  assert.equal(model.total, 3);
  assert.equal(model.groups.length, 2);
  assert.equal(model.groups[0].id, 'p1');
  const firstP1 = model.groups[0].items.find((item) => item.kind === 'question');
  assert.ok(firstP1);
  assert.match(firstP1.detail, /硬伤/);
  assert.equal(model.groups[1].id, 'p2');
});

test('没有待定稿时按正文块分组，AI 改动按 blockId 归位', () => {
  const blocks = [
    { id: 'b1', type: 'paragraph', content: '夜里起了风。' },
    { id: 'b2', type: 'paragraph', content: '他关掉灯，躺下。' },
  ];
  const model = buildChapterAnnotations({
    blocks,
    findings: [],
    changes: [
      { id: 'c1', blockId: 'b2', before: '他关灯。', after: '他关掉灯，躺下。', status: 'active' },
      { id: 'c2', blockId: 'b1', before: 'a', after: 'b', status: 'restored' },
    ],
  });

  assert.equal(model.source, 'blocks');
  assert.equal(model.total, 1);
  assert.equal(model.groups[0].id, 'b2');
  assert.equal(model.groups[0].items[0].kind, 'change');
});

test('匹配不到段落的意见放进「整章」，已处理/失效/忽略的意见不出现', () => {
  const model = buildChapterAnnotations({
    blocks: [{ id: 'b1', type: 'paragraph', content: '他说完就走了。' }],
    findings: [
      { key: 'loose', text: '全章节奏偏慢', quote: '', status: 'unlocated' },
      { key: 'old', text: '已处理', quote: '走了', handled: true },
      { key: 'stale', text: '失效', quote: '走了', status: 'stale' },
      { key: 'ignored', text: '被忽略', quote: '走了', review: { verdict: 'ignored' } },
    ],
    changes: [],
  });

  assert.equal(model.total, 1);
  assert.equal(model.loose.length, 1);
  assert.equal(model.loose[0].title, '全章节奏偏慢');
});

test('待定稿优先于正文：两份同时在时按待定稿分组', () => {
  const model = buildChapterAnnotations({
    draft: { paragraphs: [para('p1', '新的开头。')] },
    blocks: [{ id: 'b1', type: 'paragraph', content: '旧的正文。' }],
    findings: [{ key: 'a', text: '开头可以更狠', quote: '新的开头', severity: 'advice' }],
    changes: [],
  });
  assert.equal(model.source, 'draft');
  assert.equal(model.groups[0].id, 'p1');
});
