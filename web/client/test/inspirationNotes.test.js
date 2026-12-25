/**
 * 灵感便签分组：按章归档、置顶优先、不跨章串用。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { groupNotes, sortNotes } from '../src/components/Sidebar/inspirationNotes.js';

const CHAPTERS = [
  { id: 'c1', seq: 1, title: '雨夜' },
  { id: 'c2', seq: 2, title: '旧案' },
];

test('置顶优先，其次按创建时间倒序', () => {
  const notes = sortNotes([
    { id: 'a', created_at: '2026-01-01', pinned: 0 },
    { id: 'b', created_at: '2026-02-01', pinned: 0 },
    { id: 'c', created_at: '2025-12-01', pinned: 1 },
  ]);
  assert.deepStrictEqual(
    notes.map((note) => note.id),
    ['c', 'b', 'a']
  );
});

test('按章归档：章节按顺序、未分章单独一组', () => {
  const groups = groupNotes(
    [
      { id: 'n1', chapter_id: 'c2', created_at: '2026-01-01' },
      { id: 'n2', chapter_id: 'c1', created_at: '2026-01-02' },
      { id: 'n3', chapter_id: null, created_at: '2026-01-03' },
    ],
    CHAPTERS
  );
  assert.deepStrictEqual(
    groups.map((group) => group.key),
    ['c1', 'c2', '__work__']
  );
  assert.strictEqual(groups[0].title, '第 1 章·雨夜');
  assert.strictEqual(groups[2].notes[0].id, 'n3');
});

test('已删章节的便签不串到别的章里', () => {
  const groups = groupNotes(
    [
      { id: 'gone', chapter_id: 'deleted-chapter', created_at: '2026-01-01' },
      { id: 'ok', chapter_id: 'c1', created_at: '2026-01-02' },
    ],
    CHAPTERS
  );
  assert.strictEqual(groups.length, 1);
  assert.strictEqual(groups[0].key, 'c1');
  assert.deepStrictEqual(
    groups[0].notes.map((note) => note.id),
    ['ok']
  );
});

test('空列表不产生空分组', () => {
  assert.deepStrictEqual(groupNotes([], CHAPTERS), []);
});
