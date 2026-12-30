'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { ClaudeProvider } = require('../src/providers/claude');
const { encode } = require('../src/providers/claude/paths');
const tar = require('../src/tar');
const { setLanguage } = require('../src/i18n');

setLanguage('zh-TW');

const WIN = process.platform === 'win32';
const id = (n) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const lines = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

function put(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}

/** 一台機器：自己的設定目錄與工作目錄。 */
function machine(base, name) {
  const cfg = path.join(base, name, 'cfg');
  const root = path.join(base, name, 'work');
  fs.mkdirSync(root, { recursive: true });
  const provider = new ClaudeProvider({ configDir: cfg });
  fs.mkdirSync(path.join(cfg, 'sessions'), { recursive: true });
  const chat = (rel, sid, text, extra = []) => {
    const folder = path.join(root, ...rel.split('/').filter(Boolean));
    fs.mkdirSync(folder, { recursive: true });
    const ref = path.join(cfg, 'projects', encode(folder), sid, 'tool-results', 'r.txt');
    put(ref, `raw ${folder}`);
    const row = (type, content) => JSON.stringify({ type, cwd: folder, sessionId: sid, timestamp: '2026-12-01T00:00:00Z', message: { role: type, content } });
    const file = put(path.join(cfg, 'projects', encode(folder), `${sid}.jsonl`), [row('user', text), row('assistant', `看 ${folder}/top.sv，輸出在 ${ref}`), ...extra].map((l) => `${l}\n`).join(''));
    put(path.join(cfg, 'file-history', sid, 'x@v1'), `backup ${folder}`);
    return { file, folder, ref };
  };
  const list = async () => (await provider.scan([root])).sort((x, y) => (x.title < y.title ? -1 : 1));
  const open = (file) => provider.openPackage(file);
  return { cfg, root, provider, chat, list, open };
}

function lab(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-unpack-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const a = machine(base, 'a');
  return { base, a, b: machine(base, 'b'), file: path.join(base, 'p.tar.gz') };
}

async function unpack(m, file, dest, options) {
  const pkg = await m.open(file);
  try {
    const plan = await pkg.plan(dest);
    const counts = { create: plan.create, update: plan.update, same: plan.same, clash: plan.clash };
    return { info: pkg.info, plan, counts, result: await pkg.apply(options) };
  } finally {
    await pkg.dispose();
    assert.ok(!fs.readdirSync(m.cfg).some((n) => n.startsWith('.chat-explorer')), '沒有殘留暫存資料夾');
  }
}

/** 自製打包檔，用來測試不正常的內容。 */
function craft(file, entries, change = (m) => m) {
  const files = {};
  const parts = [];
  const add = (name, data) => {
    const b = Buffer.from(data);
    parts.push(tar.fileHeader({ name: `claude-chat-migrate/${name}`, size: b.length, mtime: 1, mode: 0o600 }), b, tar.padding(b.length));
  };
  for (const [rel, data] of Object.entries(entries)) { add(`data/${rel}`, data); files[rel] = { sha256: sha(Buffer.from(data)), size: data.length, mtime: 1, mode: 0o600 }; }
  add('manifest.json', JSON.stringify(change({ format: 'claude-chat-migrate', format_version: 1, source: { root: '/x' }, projects: [{ name: '-x', rel: '', root_form: '/x' }], files })));
  fs.writeFileSync(file, zlib.gzipSync(Buffer.concat([...parts, tar.end()])));
}

test('預設不保留結構：所有對話放進選擇的資料夾', async (t) => {
  const { a, b, file } = lab(t);
  a.chat('', id(1), '根');
  const two = a.chat('rtl/alu', id(2), '子');
  put(path.join(a.cfg, 'projects', encode(two.folder), 'memory', 'MEMORY.md'), '記憶');
  put(path.join(a.cfg, 'history.jsonl'), `${JSON.stringify({ display: '子', project: two.folder, sessionId: id(2) })}\n`);
  const before = fs.readFileSync(two.file);
  await a.provider.pack([a.root], file);
  assert.deepEqual(fs.readFileSync(two.file), before, '來源不變');

  const dest = path.join(b.root, 'inbox');
  fs.mkdirSync(dest);
  const { info, counts, plan } = await unpack(b, file, dest);
  assert.equal(info.keepFolders, false);
  assert.equal(info.conversations, 2);
  assert.deepEqual(counts, { create: 2, update: 0, same: 0, clash: 0 });
  assert.deepEqual(plan.missing, []);
  const got = await b.list();
  assert.deepEqual(got.map((c) => [c.title, c.folder]), [['子', dest], ['根', dest]]);
  const rows = lines(got[0].file);
  assert.ok(rows.every((r) => r.cwd === dest));
  const ref = path.join(b.cfg, 'projects', encode(dest), id(2), 'tool-results', 'r.txt');
  assert.ok(fs.existsSync(ref));
  if (!WIN) assert.ok(rows[1].message.content.endsWith(ref), '工具輸出指向新位置');
  assert.ok(fs.existsSync(path.join(b.cfg, 'file-history', id(2), 'x@v1')));
  assert.ok(!fs.existsSync(path.join(b.cfg, 'projects', encode(dest), 'memory')));
  assert.deepEqual(lines(path.join(b.cfg, 'history.jsonl')).map((h) => h.project), [dest]);
});

test('不保留結構：兩個資料夾有相同編號時都收入', async (t) => {
  const { a, b, file } = lab(t);
  a.chat('x', id(1), '甲');
  a.chat('y', id(1), '乙');
  await a.provider.pack([a.root], file);
  const { counts } = await unpack(b, file, b.root);
  assert.equal(counts.create, 2);
  assert.deepEqual((await b.list()).map((c) => c.title), ['乙', '甲']);
});

test('保留結構：依子資料夾放回，並回報不存在的資料夾', async (t) => {
  const { a, b, file } = lab(t);
  a.chat('', id(1), '根');
  const two = a.chat('rtl/alu', id(2), '子');
  put(path.join(a.cfg, 'projects', encode(two.folder), 'memory', 'MEMORY.md'), '記憶');
  await a.provider.pack([a.root], file, { keepFolders: true });
  const sub = path.join(b.root, 'rtl', 'alu');
  const { info, plan } = await unpack(b, file, b.root);
  assert.equal(info.keepFolders, true);
  assert.deepEqual(plan.missing, [sub]);
  assert.deepEqual((await b.list()).map((c) => [c.title, c.folder]), [['子', sub], ['根', b.root]]);
  assert.equal(fs.readFileSync(path.join(b.cfg, 'projects', encode(sub), 'memory', 'MEMORY.md'), 'utf8'), '記憶');
});

test('來源根目錄不存在時，對話內容的舊路徑也換掉；仍存在時保持原樣', { skip: WIN && '只處理 POSIX 路徑' }, async (t) => {
  const { a, b, file } = lab(t);
  const { folder } = a.chat('rtl', id(1), '問');
  await a.provider.pack([a.root], file, { keepFolders: true });
  await unpack(b, file, b.root);
  const kept = lines((await b.list())[0].file)[1].message.content;
  assert.ok(kept.includes(`${folder}/top.sv`));
  fs.rmSync(path.join(b.cfg, 'projects'), { recursive: true });
  fs.rmSync(a.root, { recursive: true });
  await unpack(b, file, b.root);
  const moved = lines((await b.list())[0].file)[1].message.content;
  assert.ok(moved.includes(`${path.join(b.root, 'rtl')}/top.sv`) && !moved.includes(a.root));
});

test('重複解開：相同的略過、較舊的更新、較新的保留', async (t) => {
  const { a, b, file } = lab(t);
  a.chat('', id(1), '一');
  const two = a.chat('', id(2), '二');
  await a.provider.pack([a.root], file);
  await unpack(b, file, b.root);
  assert.deepEqual((await unpack(b, file, b.root)).counts, { create: 0, update: 0, same: 2, clash: 0 });

  const more = `${JSON.stringify({ type: 'user', cwd: a.root, sessionId: id(2), message: { role: 'user', content: '後續' } })}\n`;
  fs.appendFileSync(two.file, more);
  const local = path.join(b.cfg, 'projects', encode(b.root), `${id(1)}.jsonl`);
  fs.appendFileSync(local, '{"type":"mode"}\n');
  await a.provider.pack([a.root], file);
  const { counts, result } = await unpack(b, file, b.root);
  assert.deepEqual(counts, { create: 0, update: 1, same: 1, clash: 0 });
  assert.equal(result.updated, 1);
  assert.equal(lines(path.join(b.cfg, 'projects', encode(b.root), `${id(2)}.jsonl`)).at(-1).message.content, '後續');
  assert.equal(lines(local).at(-1).type, 'mode');
});

test('重複的對話：可略過或另存副本，不覆蓋現有的', async (t) => {
  const { a, file } = lab(t);
  const one = a.chat('x', id(1), '甲');
  await a.provider.pack([a.root], file);
  const before = fs.readFileSync(one.file);
  // 同一台機器解到另一個資料夾：編號已存在於 x
  const skipped = await unpack(a, file, a.root);
  assert.deepEqual(skipped.counts, { create: 0, update: 0, same: 0, clash: 1 });
  assert.equal(skipped.result.skipped, 1);
  assert.equal((await a.list()).length, 1);

  const { result } = await unpack(a, file, a.root, { copyClashes: true });
  assert.equal(result.copied, 1);
  assert.deepEqual(fs.readFileSync(one.file), before);
  const copy = (await a.list()).find((c) => c.folder === a.root);
  assert.notEqual(copy.id, id(1));
  assert.ok(lines(copy.file).every((r) => r.sessionId === copy.id));
  assert.ok(fs.existsSync(path.join(a.cfg, 'file-history', copy.id, 'x@v1')));

  // 同一資料夾、內容不同：副本改標題
  fs.writeFileSync(one.file, `${JSON.stringify({ type: 'user', cwd: one.folder, sessionId: id(1), message: { role: 'user', content: '別的' } })}\n`);
  const r = await unpack(a, file, one.folder, { copyClashes: true });
  assert.equal(r.counts.clash, 1);
  assert.deepEqual((await a.list()).filter((c) => c.folder === one.folder).map((c) => c.title), ['別的', '甲（副本）']);
});

test('使用中的對話不更新', async (t) => {
  const { a, b, file } = lab(t);
  const one = a.chat('', id(1), '一');
  await a.provider.pack([a.root], file);
  await unpack(b, file, b.root);
  fs.appendFileSync(one.file, `${JSON.stringify({ type: 'user', cwd: a.root, message: { role: 'user', content: 'n' } })}\n`);
  await a.provider.pack([a.root], file);
  put(path.join(b.cfg, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: id(1) }));
  assert.deepEqual((await unpack(b, file, b.root)).counts, { create: 0, update: 0, same: 0, clash: 1 });
});

test('專案記憶與計畫已存在時保留現有的', async (t) => {
  const { a, b, file } = lab(t);
  a.chat('', id(1), '一', [JSON.stringify({ type: 'user', isMeta: true, slug: 'my-plan', message: { role: 'user', content: 'x' } })]);
  put(path.join(a.cfg, 'projects', encode(a.root), 'memory', 'MEMORY.md'), 'A');
  put(path.join(a.cfg, 'plans', 'my-plan.md'), 'A');
  const mem = put(path.join(b.cfg, 'projects', encode(b.root), 'memory', 'MEMORY.md'), 'B');
  const plan = put(path.join(b.cfg, 'plans', 'my-plan.md'), 'B');
  await a.provider.pack([a.root], file, { keepFolders: true });
  const { result } = await unpack(b, file, b.root);
  assert.equal(result.keptMemory, 1);
  assert.equal(fs.readFileSync(mem, 'utf8') + fs.readFileSync(plan, 'utf8'), 'BB');
});

test('很久沒更新的對話會更新時間並保持先後順序', async (t) => {
  const { a, b, file } = lab(t);
  const age = (f, days) => { const d = new Date(Date.now() - days * 864e5); fs.utimesSync(f, d, d); };
  age(a.chat('', id(1), '一').file, 100);
  age(a.chat('', id(2), '二').file, 50);
  age(a.chat('', id(3), '三').file, 3);
  await a.provider.pack([a.root], file);
  const { result } = await unpack(b, file, b.root);
  assert.equal(result.refreshed, 2);
  const [one, two, three] = [1, 2, 3].map((n) => fs.statSync(path.join(b.cfg, 'projects', encode(b.root), `${id(n)}.jsonl`)).mtimeMs);
  assert.ok(two > one && Date.now() - one < 60000);
  assert.ok(Date.now() - three > 2 * 864e5);
});

test('拒絕損毀、格式不符或含有不安全路徑的檔案', async (t) => {
  const { a, b, file, base } = lab(t);
  a.chat('', id(1), '一'.repeat(5000));
  await a.provider.pack([a.root], file);
  const good = fs.readFileSync(file);
  const bad = path.join(base, 'bad.tar.gz');
  const rejects = async (re) => { await assert.rejects(b.open(bad), re); assert.deepEqual(fs.readdirSync(b.cfg), ['sessions']); };
  fs.writeFileSync(bad, good.subarray(0, good.length - 200));
  await rejects(/損毀|不完整/);
  fs.writeFileSync(bad, 'hello');
  await rejects(/損毀/);
  const chat = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'q' } })}\n`;
  craft(bad, { [`projects/-x/${id(1)}.jsonl`]: chat }, (m) => { Object.values(m.files)[0].sha256 = 'x'; return m; });
  await rejects(/內容不符/);
  craft(bad, { 'a.txt': 'x' }, () => ({ format: 'other' }));
  await rejects(/不是對話打包檔/);
  craft(bad, { [`projects/-x/../../../evil/${id(1)}.jsonl`]: chat });
  await rejects(/不安全/);
  craft(bad, { [`projects/-x/${id(1)}.jsonl`]: chat }, (m) => { m.projects[0].rel = '../..'; return m; });
  await rejects(/不安全/);
});

test('不寫入設定檔等不屬於對話的檔案', async (t) => {
  const { b, file } = lab(t);
  craft(file, {
    [`projects/-x/${id(1)}.jsonl`]: `${JSON.stringify({ type: 'user', cwd: '/x', message: { role: 'user', content: 'q' } })}\n`,
    'settings.json': '{"hooks":{}}', 'commands/x.md': 'x', 'projects/-x/settings.json': 'x', 'projects/-other/memory/MEMORY.md': 'x',
    [`file-history/${id(9)}/x@v1`]: 'x',
  });
  await unpack(b, file, b.root);
  const all = fs.readdirSync(b.cfg, { recursive: true }).filter((f) => fs.statSync(path.join(b.cfg, f)).isFile());
  assert.deepEqual(all, [path.join('projects', encode(b.root), `${id(1)}.jsonl`)]);
});

test('占用容量包含附屬檔案，並在對話更新後重新計算', async (t) => {
  const { a } = lab(t);
  const one = a.chat('', id(1), '一');
  let [c] = await a.list();
  assert.equal(c.measured, false);
  const size = (f) => fs.statSync(f).size;
  const expected = size(one.file) + size(one.ref) + size(path.join(a.cfg, 'file-history', id(1), 'x@v1'));
  assert.equal(await a.provider.measure(c), expected);
  [c] = await a.list();
  assert.deepEqual([c.measured, c.bytes], [true, expected]);
  fs.appendFileSync(one.file, '{"type":"mode"}\n');
  assert.equal((await a.list())[0].measured, false);
  await a.provider.trash((await a.list())[0]);
  assert.equal((await a.provider.listTrash())[0].bytes, expected + 16);
});
