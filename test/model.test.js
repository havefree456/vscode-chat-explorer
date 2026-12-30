'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { buildTree, sortedFolders, walkFolders, relativeTime, spanText, dayHeading, modelText } = require('../src/model');
const { toMarkdown, fence } = require('../src/markdown');
const { setLanguage } = require('../src/i18n');

setLanguage('zh-TW');

const root = path.resolve('/r');
const real = path.resolve('/real/r');
const conv = (id, folder, updatedAt) => ({ provider: 'claude', id, file: `/f/${id}`, folder, updatedAt, createdAt: 0, title: id });

test('依資料夾建樹：兩種根目錄寫法合併、計數、排序', () => {
  const { top, index } = buildTree(root, [root, real], [
    conv('1', path.join(real, 'b10', 'x'), 5), conv('2', path.join(root, 'b2'), 1), conv('3', path.join(real, 'b2'), 9),
    conv('4', root, 3), conv('5', path.resolve('/other'), 3),
  ]);
  assert.equal(top.count, 4);
  assert.deepEqual(sortedFolders(top).map((f) => f.name), ['b2', 'b10']);
  assert.deepEqual(top.folders.get('b2').convs.map((c) => c.conv.id), ['3', '2']);
  assert.deepEqual(top.convs.map((c) => c.conv.id), ['4']);
  assert.equal(index.size, 4);
  assert.deepEqual([...walkFolders(top)].map((f) => f.path), [root, path.join(root, 'b2'), path.join(root, 'b10'), path.join(root, 'b10', 'x')]);
});

test('相對時間', () => {
  const now = Date.now();
  assert.equal(relativeTime(now - 5000, now), '剛剛');
  assert.equal(relativeTime(now - 7200e3, now), '2 小時前');
  assert.match(relativeTime(now - 100 * 864e5, now), /^\d{4}\/\d+\/\d+$/);
});

test('易讀的日期與模型名稱', () => {
  const at = (...a) => new Date(...a).getTime();
  const now = at(2026, 11, 30, 16);
  assert.equal(spanText(at(2026, 11, 30, 9, 5), at(2026, 11, 30, 10), now), '今天 09:05–10:00');
  assert.equal(spanText(at(2026, 11, 28), at(2026, 11, 29, 9), now), '12 月 28 日（一） – 昨天');
  assert.equal(dayHeading(at(2026, 11, 29, 9), now), '昨天，12 月 29 日（二）');
  assert.equal(dayHeading(at(2025, 9, 1), now), '2025 年 10 月 1 日（三）');
  assert.deepEqual(['claude-opus-5-6', 'claude-sonnet-4-20250514', 'gpt-x'].map(modelText), ['Opus 5.6', 'Sonnet 4', 'gpt-x']);
});

test('匯出 Markdown：圍欄長度避開內容中的反引號', () => {
  assert.equal(fence('a ```` b').split('\n')[0], '`````');
  const md = toMarkdown(conv('t', '/r', 0), {
    models: ['m'],
    entries: [
      { role: 'user', kind: 'prompt', text: '問題', ts: 0 },
      { role: 'assistant', ts: 0, parts: [{ type: 'text', text: '回答' }, { type: 'tool', name: 'Bash', summary: 's', input: 'ls', output: 'x', error: false }] },
      { role: 'divider', text: '對話在此壓縮', ts: 0 },
    ],
  });
  assert.match(md, /## 使用者\n\n問題/);
  assert.match(md, /\*\*工具：Bash\*\* — s\n\n```\nls\n```\n\n輸出：\n\n```\nx\n```/);
});
