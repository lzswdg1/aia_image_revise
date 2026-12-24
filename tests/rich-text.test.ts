import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRichText } from '../web/src/lib/rich-text.ts';

test('assistant rich text: safe inline bold + newlines, no HTML injection', () => {
  const tokens = parseRichText('**待采纳预览**\n这是第二行 **加粗** 与普通文本');
  assert.deepEqual(tokens, [
    { type: 'bold', text: '待采纳预览' },
    { type: 'break' },
    { type: 'text', text: '这是第二行 ' },
    { type: 'bold', text: '加粗' },
    { type: 'text', text: ' 与普通文本' },
  ]);

  const htmlLike = parseRichText('<img src=x onerror=alert(1)> **<script>alert(1)</script>**');
  assert.deepEqual(htmlLike, [
    { type: 'text', text: '<img src=x onerror=alert(1)> ' },
    { type: 'bold', text: '<script>alert(1)</script>' },
  ]);

  // Unmatched markdown stays literal text.
  assert.deepEqual(parseRichText('**unclosed text'), [{ type: 'text', text: '**unclosed text' }]);
  assert.deepEqual(parseRichText('a\r\nb'), [
    { type: 'text', text: 'a' },
    { type: 'break' },
    { type: 'text', text: 'b' },
  ]);
});
