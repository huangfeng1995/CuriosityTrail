/**
 * 批注透传与对话块引文定位：
 *   - payload.suggestion 必须原样带到前端，缺省为空串；
 *   - 引文带「说话人：」前缀时，去掉前缀重试一次能定位。
 */

import test from 'node:test';
import assert from 'node:assert';

import {
  locateFindings,
  findQuoteRangeUnique,
  stripSpeakerPrefix,
} from '../src/components/Assistant/findings.js';

const DIALOGUE_BLOCKS = [
  {
    id: 'b1',
    type: 'dialogue',
    speaker: '老吏',
    content: '「谁在里头？」声音从门外传进来。',
  },
];

test('suggestion：服务端有就透传，没有就是空串', () => {
  const [withSuggestion, without] = locateFindings(
    [{ id: 'b1', type: 'paragraph', content: '雨落在青砖上，一层薄白。' }],
    [
      {
        id: 'f1',
        blockId: 'b1',
        quote: '雨落在青砖上',
        text: '太静。',
        suggestion: '加一点雨声。',
      },
      { id: 'f2', blockId: 'b1', quote: '一层薄白', text: '可以更具体。' },
    ]
  );
  assert.equal(withSuggestion.suggestion, '加一点雨声。');
  assert.equal(without.suggestion, '');
});

test('对话块：引文含「说话人：」前缀时去前缀重试一次', () => {
  const [found] = locateFindings(DIALOGUE_BLOCKS, [
    {
      id: 'f1',
      blockId: 'b1',
      quote: '老吏：「谁在里头？」',
      text: '这句太书面。',
    },
  ]);
  assert.equal(found.status, 'located');
  assert.equal(found.precision, 'quote');
  assert.ok(found.range.start >= 0);
});

test('stripSpeakerPrefix：只去自己名字的前缀，别的话原样返回', () => {
  assert.equal(stripSpeakerPrefix('老吏：「谁」', '老吏'), '「谁」');
  assert.equal(stripSpeakerPrefix('陈默：「谁」', '老吏'), '陈默：「谁」');
});

test('findQuoteRangeUnique：多处命中给出 ambiguous', () => {
  const hit = findQuoteRangeUnique('他走了。他走了。', '他走了。');
  assert.equal(hit.ambiguous, true);
  assert.equal(hit.count, 2);
});
