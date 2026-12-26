import test from 'node:test';
import assert from 'node:assert/strict';
import { pickDraftMessage } from '../src/components/Assistant/draftSelection.js';

function stagedMessage(id, chapterId, paragraphs = [{ id: 'p1', text: '正文', accepted: true }]) {
  return { id, chapterId, staged: { paragraphs } };
}

test('取本章最后一份待定稿', () => {
  const messages = [
    stagedMessage('m1', 'c1', [{ id: 'p1', text: '上一版', accepted: true }]),
    { id: 'm2', role: 'user', content: '再写一版' },
    stagedMessage('m3', 'c1', [{ id: 'p1', text: '新一版', accepted: true }]),
  ];
  const hit = pickDraftMessage(messages, 'c1');
  assert.equal(hit.id, 'm3');
});

test('别的章的待定稿不串到当前章', () => {
  const messages = [stagedMessage('m1', 'c2')];
  assert.equal(pickDraftMessage(messages, 'c1'), null);
});

test('没有段落或没有 staged 的消息跳过', () => {
  const messages = [
    { id: 'm1', chapterId: 'c1', staged: { paragraphs: [] } },
    { id: 'm2', chapterId: 'c1', content: '普通回复' },
  ];
  assert.equal(pickDraftMessage(messages, 'c1'), null);
});

test('旧消息没有 chapterId 时按当前章处理', () => {
  const messages = [{ id: 'm1', staged: { paragraphs: [{ id: 'p1', text: '正文' }] } }];
  assert.equal(pickDraftMessage(messages, 'c1').id, 'm1');
});
