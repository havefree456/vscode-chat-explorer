'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { ClaudeProvider } = require('../src/providers/claude');
const { encode } = require('../src/providers/claude/paths');
const { setLanguage } = require('../src/i18n');

setLanguage('zh-TW');

const id = (n) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

function put(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}

function lab(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-pack-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const cfg = path.join(base, 'cfg');
  const root = path.join(base, 'work');
  const chat = (folder, sid, extra = {}, tail = '') => put(path.join(cfg, 'projects', encode(folder), `${sid}.jsonl`),
    `${JSON.stringify({ type: 'user', cwd: folder, sessionId: sid, timestamp: '2026-12-01T00:00:00Z', message: { role: 'user', content: '問題' }, ...extra })}\n${tail}`);
  return { base, cfg, root, chat, provider: new ClaudeProvider({ configDir: cfg }) };
}

/** 用系統的 tar 解開，確認格式符合標準。 */
function extract(base, file) {
  const out = path.join(base, `out-${path.basename(file)}`);
  fs.mkdirSync(out);
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, ['-xzf', file, '-C', out]);
  const top = path.join(out, 'claude-chat-migrate');
  const read = (f) => fs.readFileSync(path.join(top, f));
  return { read, manifest: JSON.parse(read('manifest.json')), history: read('history.jsonl').toString() };
}

test('打包（保留結構）：根目錄下所有對話與相關資料', async (t) => {
  const l = lab(t);
  const a = path.join(l.root, 'a_1');
  // 讓 slug 剛好跨越 1 MB 的讀取區塊
  l.chat(a, id(1), { pad: 'x'.repeat((1 << 20) - 330), slug: 'calm-plan-one' });
  l.chat(l.root, id(2));
  l.chat(`${l.root}-other`, id(3), { slug: 'other-plan' });
  const p1 = path.join(l.cfg, 'projects', encode(a));
  const deep = `${id(1)}/tool-results/${'long'.repeat(40)}-中文.txt`;
  put(path.join(p1, deep), 'raw');
  put(path.join(p1, 'memory', 'MEMORY.md'), '記憶');
  put(path.join(l.cfg, 'file-history', id(1), 'x@v1'), 'backup');
  put(path.join(l.cfg, 'file-history', id(3), 'x@v1'), 'no');
  put(path.join(l.cfg, 'todos', `${id(2)}-agent.json`), '[]');
  for (const n of ['calm-plan-one.md', 'calm-plan-one-agent-7.md', 'other-plan.md']) put(path.join(l.cfg, 'plans', n), n);
  put(path.join(l.cfg, 'paste-cache', 'abcd1234.txt'), 'pasted');
  put(path.join(l.cfg, 'paste-cache', 'ffff0000.txt'), 'no');
  put(path.join(l.cfg, '.claude.json'), '{"projects":{"x":{"mcpServers":{"s":{"env":{"TOKEN":"secret"}}}}}}');
  put(path.join(l.cfg, 'history.jsonl'), [
    { display: '甲', project: a, pastedContents: { 1: { contentHash: 'abcd1234' } } },
    { display: '乙', project: `${l.root}-other`, pastedContents: { 1: { contentHash: 'ffff0000' } } },
  ].map((o) => JSON.stringify(o)).join('\n'));

  const dest = path.join(l.base, 'all.tar.gz');
  const ratios = [];
  const r = await l.provider.pack([l.root], dest, { keepFolders: true, onProgress: (x) => ratios.push(x) });
  assert.equal(r.conversations, 2);
  assert.equal(ratios.at(-1), 1);
  const { read, manifest, history } = extract(l.base, dest);
  assert.deepEqual(Object.keys(manifest.files).sort(), [
    `file-history/${id(1)}/x@v1`, 'paste-cache/abcd1234.txt', 'plans/calm-plan-one-agent-7.md', 'plans/calm-plan-one.md',
    `projects/${encode(a)}/${deep}`, `projects/${encode(a)}/${id(1)}.jsonl`, `projects/${encode(a)}/memory/MEMORY.md`,
    `projects/${encode(l.root)}/${id(2)}.jsonl`, `todos/${id(2)}-agent.json`,
  ].sort());
  for (const [f, m] of Object.entries(manifest.files)) assert.equal(sha(read(`data/${f}`)), m.sha256, f);
  assert.equal(sha(history), manifest.history_sha256);
  assert.match(manifest.created_at, /^\d{4}-\d\d-\d\dT[\d:]{8}[+-]\d\d:\d\d$/);
  assert.ok(Math.abs(Date.parse(manifest.created_at) - Date.now()) < 60000);
  assert.match(history, /甲/);
  assert.doesNotMatch(history, /乙/);
  assert.equal(read('global-projects.json').toString(), '{}');
  assert.deepEqual(manifest.projects.map((p) => [p.status, p.rel, p.sessions]), [['exact', '', 1], ['exact', 'a_1', 1]]);
  if (process.platform !== 'win32') assert.equal(fs.statSync(dest).mode & 0o777, 0o600);
});

test('打包：略過寫到一半的最後一行，不改動來源', async (t) => {
  const l = lab(t);
  const file = l.chat(l.root, id(1), {}, '{"type":"assistant","mess');
  const before = fs.readFileSync(file);
  await l.provider.pack([l.root], path.join(l.base, 'x.tar.gz'));
  const { read } = extract(l.base, path.join(l.base, 'x.tar.gz'));
  const got = read(`data/projects/${encode(l.root)}/${id(1)}.jsonl`).toString();
  assert.equal(got, before.subarray(0, before.lastIndexOf(10) + 1).toString());
  assert.deepEqual(fs.readFileSync(file), before);
});

test('打包：同一專案資料夾中不屬於根目錄的對話不收', async (t) => {
  const l = lab(t);
  const project = 'legacy_name';
  for (const [sid, cwd] of [[id(1), path.join(l.root, 'in')], [id(2), path.join(l.base, 'out')]]) {
    put(path.join(l.cfg, 'projects', project, `${sid}.jsonl`), `${JSON.stringify({ type: 'user', cwd, message: { role: 'user', content: 'q' } })}\n`);
    put(path.join(l.cfg, 'projects', project, sid, 'tool-results', 'r.txt'), sid);
  }
  await l.provider.pack([l.root], path.join(l.base, 'y.tar.gz'), { keepFolders: true });
  const { manifest } = extract(l.base, path.join(l.base, 'y.tar.gz'));
  assert.deepEqual(Object.keys(manifest.files), [`projects/${project}/${id(1)}/tool-results/r.txt`, `projects/${project}/${id(1)}.jsonl`]);
  assert.equal(manifest.projects[0].status, 'renamed');
});

test('打包：沒有對話、取消或失敗時不留下檔案，也不破壞既有檔案', async (t) => {
  const l = lab(t);
  const dest = put(path.join(l.base, 'out', 'z.tar.gz'), 'old');
  await assert.rejects(l.provider.pack([l.root], dest), /沒有對話/);
  l.chat(l.root, id(1), { pad: 'y'.repeat(3 << 20) });
  const abort = new AbortController();
  await assert.rejects(l.provider.pack([l.root], dest, { signal: abort.signal, onProgress: () => abort.abort() }), { name: 'AbortError' });
  assert.deepEqual(fs.readdirSync(path.dirname(dest)), ['z.tar.gz']);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'old');
});

test('只打包選取的對話：不含記憶與其他對話的輸入歷史', async (t) => {
  const l = lab(t);
  const a = path.join(l.root, 'a');
  const one = l.chat(a, id(1));
  l.chat(a, id(2));
  const three = l.chat(l.root, id(3));
  put(path.join(l.cfg, 'projects', encode(a), 'memory', 'MEMORY.md'), 'm');
  put(path.join(l.cfg, 'projects', encode(a), id(1), 'tool-results', 'r.txt'), 'r');
  put(path.join(l.cfg, 'file-history', id(2), 'x@v1'), 'no');
  put(path.join(l.cfg, 'history.jsonl'), [1, 2].map((n) => `${JSON.stringify({ display: `第${n}`, project: a, sessionId: id(n) })}\n`).join(''));
  for (const keepFolders of [true, false]) {
    const dest = path.join(l.base, `s${keepFolders}.tar.gz`);
    const r = await l.provider.pack([l.root], dest, { keepFolders, only: new Set([one, three]) });
    assert.equal(r.conversations, 2);
    const { manifest, history } = extract(l.base, dest);
    const at = encode(keepFolders ? a : l.root);
    assert.deepEqual(Object.keys(manifest.files).sort(), [`projects/${at}/${id(1)}.jsonl`, `projects/${at}/${id(1)}/tool-results/r.txt`, `projects/${encode(l.root)}/${id(3)}.jsonl`].sort());
    assert.match(history, /第1/);
    assert.doesNotMatch(history, /第2/);
  }
  await assert.rejects(l.provider.pack([l.root], path.join(l.base, 'none.tar.gz'), { only: new Set() }), /沒有對話/);
});
