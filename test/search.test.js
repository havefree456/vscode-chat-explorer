'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ClaudeProvider } = require('../src/providers/claude');
const { mayContain } = require('../src/providers/claude/transcript');
const { encode } = require('../src/providers/claude/paths');
const { parseQuery, searchEntries } = require('../src/search');
const { setLanguage } = require('../src/i18n');

setLanguage('zh-TW');

const user = (text) => ({ role: 'user', kind: 'prompt', text, ts: 1 });
const reply = (...parts) => ({ role: 'assistant', ts: 2, parts });
const say = (text) => ({ type: 'text', text });

test('解析搜尋字詞', () => {
  assert.deepEqual(parseQuery('  FMA 捨入  fma "round up" '), ['FMA', '捨入', 'round up']);
  assert.deepEqual(parseQuery(' "" '), ['""']);
  assert.deepEqual(parseQuery('   '), []);
});

test('所有字詞都要出現；優先列出同時包含全部字詞的段落', () => {
  const entries = [user('FMA 的問題'), reply(say('捨入模式'), { type: 'tool', name: 'Bash', input: 'grep fma', output: '捨入 ok' }), { role: 'divider', text: 'FMA 捨入', ts: 0 }];
  const both = searchEntries(entries, ['FMA', '捨入']);
  assert.deepEqual(both.matches.map((m) => [m.index, m.part, m.label]), [[1, 1, 'Bash']]);
  const spread = searchEntries(entries.slice(0, 1).concat(reply(say('捨入模式'))), ['FMA', '捨入']);
  assert.deepEqual(spread.matches.map((m) => [m.index, m.part]), [[0, undefined], [1, 0]]);
  assert.equal(searchEntries(entries, ['FMA', '沒有']), null);
});

test('摘錄標出符合的位置，並限制筆數', () => {
  const { matches: [m] } = searchEntries([user(`${'前'.repeat(200)}\n\n  Round  round ${'後'.repeat(300)}`)], ['round']);
  assert.ok(m.text.startsWith('…') && m.text.length <= 141);
  assert.deepEqual(m.marks.map(([a, b]) => m.text.slice(a, b)), ['Round', 'round']);
  const many = searchEntries(Array.from({ length: 80 }, () => user('x')), ['x']);
  assert.deepEqual([many.total, many.matches.length], [80, 50]);
});

test('從對話檔搜尋：大小寫、跳脫字元、不相關的列', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-search-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, 'projects', encode(base));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '11111111-1111-4111-8111-111111111111.jsonl');
  const row = (type, content) => ({ type, cwd: base, message: { role: type, content } });
  fs.writeFileSync(file, [
    { type: 'api-request-blob', message: { content: 'only-in-cache' } },
    row('user', '說 "Hello\\World" 與 ÉCOLE'),
    row('assistant', [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'ls' } }]),
    row('user', [{ type: 'tool_result', tool_use_id: 't', content: `${'z'.repeat(30000)} UVM_ERROR 尾端` }]),
  ].map((o) => JSON.stringify(o)).join('\n'));
  const p = new ClaudeProvider({ configDir: base, managedDir: path.join(base, 'none') });
  const [conv] = await p.scan([base]);
  const labels = async (...terms) => { const r = await p.search(conv, terms); return r && r.matches.map((m) => m.label); };
  assert.deepEqual(await labels('"hello\\world"'), ['你']);
  assert.deepEqual(await labels('école'), ['你']);
  assert.deepEqual(await labels('uvm_error'), ['Bash'], '超過預覽長度上限的輸出也找得到');
  assert.equal(await labels('only-in-cache'), null);
  assert.equal(await labels(), null);
  assert.equal(await mayContain(file, ['nothing-here']), false);
});
