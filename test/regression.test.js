'use strict';
// v0.4.0 程式審查找出的問題。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { id, lines, age, put, temp, machine, encode } = require('./helpers');
const { mapLimit, moveEntry } = require('../src/fsx');
const { Trash } = require('../src/trash');
const { escapeTags } = require('../src/markdown');
const { ClaudeProvider } = require('../src/providers/claude');
const { setLanguage } = require('../src/i18n');

setLanguage('zh-TW');

const WIN = process.platform === 'win32';

async function unpack(m, file, dest, options, between = () => {}) {
  const pkg = await m.provider.openPackage(file);
  try {
    const plan = await pkg.plan(dest);
    await between();
    return { plan, result: await pkg.apply(options) };
  } finally {
    await pkg.dispose();
  }
}

test('計算會被清除的對話時，涵蓋所有資料夾', async (t) => {
  const m = machine(temp(t));
  age(m.chat('a', 1).file, 100);
  age(m.chat('b', 2).file, 40);
  put(path.join(m.cfg, 'projects', '-elsewhere', `${id(3)}.jsonl`), '{"type":"user","cwd":"/elsewhere","message":{"role":"user","content":"q"}}\n');
  age(path.join(m.cfg, 'projects', '-elsewhere', `${id(3)}.jsonl`), 50);
  assert.deepEqual([await m.provider.countOlderThan(30), await m.provider.countOlderThan(45), await m.provider.countOlderThan(200)], [3, 2, 0]);
});

test('解開時，確認期間又有新內容或正在使用的對話不會被覆寫', async (t) => {
  const base = temp(t);
  const [a, b] = [machine(base, 'a'), machine(base, 'b')];
  const src = a.chat('', 1);
  const file = path.join(base, 'p.tgz');
  await a.provider.pack([a.root], file);
  await unpack(b, file, b.root);
  fs.appendFileSync(src.file, `${JSON.stringify(a.row('user', '來源後續', a.root))}\n`);
  await a.provider.pack([a.root], file);
  const dest = path.join(b.cfg, 'projects', encode(b.root), `${id(1)}.jsonl`);
  const fresh = `${JSON.stringify(b.row('user', '剛寫的新訊息', b.root))}\n`;

  const first = await unpack(b, file, b.root, {}, () => fs.appendFileSync(dest, fresh));
  assert.equal(first.plan.update, 1);
  assert.deepEqual([first.result.updated, first.result.changed, first.result.skipped], [0, 1, 1]);
  assert.match(fs.readFileSync(dest, 'utf8'), /剛寫的新訊息/);

  const text = fs.readFileSync(dest, 'utf8').replace(fresh, '');
  fs.writeFileSync(dest, text);
  const reg = path.join(b.cfg, 'sessions', '1.json');
  const second = await unpack(b, file, b.root, { copyClashes: true }, () => put(reg, JSON.stringify({ pid: process.pid, sessionId: id(1) })));
  assert.deepEqual([second.result.updated, second.result.copied], [0, 1]);
  assert.equal(fs.readFileSync(dest, 'utf8'), text);
});

test('還原與解開的舊對話，附屬檔案也不會馬上到期', async (t) => {
  const base = temp(t);
  const m = machine(base);
  const c = m.chat('', 1);
  const files = [c.file, put(path.join(c.side, 'tool-results', 'r.txt'), 'r'), put(path.join(m.cfg, 'file-history', id(1), 'x@v1'), 'x'), put(path.join(m.cfg, 'tasks', id(1), '1.json'), '{}')];
  for (const f of [...files, path.join(m.cfg, 'file-history', id(1))]) age(f, 60);
  const days = (f) => Math.round((Date.now() - fs.statSync(f).mtimeMs) / 864e5);
  await m.provider.restore(await m.provider.trash((await m.list())[0]));
  assert.deepEqual(files.map(days), [0, 0, 0, 0]);
  assert.equal(days(path.join(m.cfg, 'file-history', id(1))), 0);

  for (const f of files) age(f, 60);
  await m.provider.pack([m.root], path.join(base, 'p.tgz'));
  const b = machine(base, 'b');
  await unpack(b, path.join(base, 'p.tgz'), b.root);
  const at = path.join(b.cfg, 'projects', encode(b.root), id(1));
  assert.deepEqual([`${at}.jsonl`, path.join(at, 'tool-results', 'r.txt'), path.join(b.cfg, 'file-history', id(1), 'x@v1')].map(days), [0, 0, 0]);
});

test('編碼後同名的資料夾：分開顯示，並可互相移動', async (t) => {
  const m = machine(temp(t));
  const one = m.chat('作業一', 1, '一');
  const two = m.chat('作業二', 2, '二', [{ type: 'mode' }]);
  put(path.join(two.side, 'subagents', 'agent-x.jsonl'), `${JSON.stringify(m.row('user', 's', two.folder))}\n`);
  assert.equal(path.dirname(one.file), path.dirname(two.file));
  const folders = async () => Object.fromEntries((await m.list()).map((c) => [c.title, path.basename(c.folder)]));
  assert.deepEqual(await folders(), { 一: '作業一', 二: '作業二' });
  assert.deepEqual((await m.list(two.folder)).map((c) => c.title), ['二']);

  const conv = (await m.list(two.folder))[0];
  await assert.rejects(m.provider.move(conv, two.folder), /已經在這個資料夾/);
  const before = fs.readFileSync(two.file);
  const moved = await m.provider.move(conv, one.folder);
  assert.equal(moved.file, two.file);
  assert.deepEqual(await folders(), { 一: '作業一', 二: '作業一' });
  assert.equal(lines(path.join(two.side, 'subagents', 'agent-x.jsonl'))[0].cwd, one.folder);
  await m.provider.move((await m.list()).find((c) => c.title === '二'), two.folder);
  assert.deepEqual(fs.readFileSync(two.file), before);
  assert.deepEqual(fs.readdirSync(path.dirname(two.file)).filter((n) => n.startsWith('.')), []);

  // 改名後在新資料夾繼續聊，以最後的紀錄為準
  fs.appendFileSync(one.file, `${JSON.stringify(m.row('user', '後續', path.join(m.root, '作業三')))}\n`);
  assert.equal((await folders())['一'], '作業三');
});

test('途中輸入的訊息會出現在內容與搜尋中，系統通知不會', async (t) => {
  const m = machine(temp(t));
  const queued = (prompt, attachment) => ({ type: 'attachment', timestamp: '2026-12-01T00:01:00Z', attachment: { type: 'queued_command', prompt, commandMode: 'prompt', ...attachment } });
  m.chat('', 1, '開始', [
    m.row('assistant', [{ type: 'text', text: '進行中' }]),
    queued('停，先不要改 FMA', { origin: { kind: 'human' } }),
    queued([{ type: 'text', text: '舊版插話' }]),
    queued('<task-notification>x</task-notification>', { origin: { kind: 'task-notification' }, commandMode: 'task-notification' }),
    queued('子代理回報', { origin: { kind: 'peer' }, isMeta: true }),
    m.row('assistant', [{ type: 'text', text: '好' }]),
  ]);
  const [c] = await m.list();
  const { entries } = await m.provider.read(c);
  assert.deepEqual(entries.map((e) => e.text || e.parts[0].text), ['開始', '進行中', '停，先不要改 FMA', '舊版插話', '好']);
  assert.equal((await m.provider.search(c, ['先不要改'])).total, 1);
  assert.equal(await m.provider.search(c, ['子代理回報']), null);
});

test('保留結構打包時，收入只剩記憶的資料夾，但不收根目錄以外的', async (t) => {
  const base = temp(t);
  const m = machine(base);
  m.chat('', 1);
  const memory = (folder) => put(path.join(m.cfg, 'projects', encode(folder), 'memory', 'MEMORY.md'), folder);
  const rtl = path.join(m.root, 'rtl');
  fs.mkdirSync(rtl);
  const gone = path.join(m.root, 'gone');
  const outside = `${m.root}-other`;
  fs.mkdirSync(outside);
  for (const f of [rtl, gone, outside]) memory(f);
  const file = path.join(base, 'p.tgz');
  assert.equal((await m.provider.pack([m.root], file, { keepFolders: true })).memoryOnly, 2);
  const b = machine(base, 'b');
  await unpack(b, file, b.root);
  const has = (folder) => fs.existsSync(path.join(b.cfg, 'projects', encode(folder), 'memory', 'MEMORY.md'));
  assert.deepEqual(['rtl', 'gone'].map((n) => has(path.join(b.root, n))), [true, true]);
  assert.ok(!has(`${b.root}-other`));
  assert.equal((await m.provider.pack([m.root], file)).memoryOnly, 0);
});

test('不保留結構：依對話原本的資料夾換算路徑', { skip: WIN && '只處理 POSIX 路徑' }, async (t) => {
  const base = temp(t);
  const a = machine(base, 'a');
  const alu = path.join(a.root, 'alu');
  a.chat('alu', 1, `看 ${alu}/rtl/top.sv 與 ${a.root}/lib/x.sv`, [a.row('user', '子資料夾', path.join(alu, 'rtl')), { type: 'relocated', relocatedCwd: path.join(alu, 'rtl') }]);
  const original = fs.readFileSync((await a.list())[0].file);
  const file = path.join(base, 'p.tgz');
  await a.provider.pack([a.root], file);

  // 同一台機器解回原資料夾：完全相同
  const same = await unpack(a, file, alu);
  assert.deepEqual([same.plan.same, same.plan.clash], [1, 0]);
  assert.deepEqual(fs.readFileSync((await a.list())[0].file), original);

  fs.rmSync(a.root, { recursive: true });
  const read = async (m, dest) => {
    fs.rmSync(path.join(m.cfg, 'projects'), { recursive: true, force: true });
    fs.mkdirSync(dest, { recursive: true });
    await unpack(m, file, dest);
    const rows = lines(path.join(m.cfg, 'projects', encode(dest), `${id(1)}.jsonl`));
    return { text: rows[0].message.content, cwds: [rows[0].cwd, rows[1].cwd, rows[2].relocatedCwd] };
  };
  const b = machine(base, 'b');
  const dest = path.join(b.root, 'alu');
  // 目的地就是同名的資料夾
  assert.deepEqual(await read(b, dest), { text: `看 ${dest}/rtl/top.sv 與 ${b.root}/lib/x.sv`, cwds: [dest, `${dest}/rtl`, `${dest}/rtl`] });
  // 目的地對應原本的根目錄，程式碼在它底下
  assert.deepEqual(await read(b, b.root), { text: `看 ${b.root}/alu/rtl/top.sv 與 ${b.root}/lib/x.sv`, cwds: [b.root, `${b.root}/rtl`, `${b.root}/rtl`] });
  // 目的地與原結構無關：只換算對話自己的資料夾
  const inbox = path.join(b.root, 'inbox');
  assert.deepEqual((await read(b, inbox)).text, `看 ${inbox}/rtl/top.sv 與 ${a.root}/lib/x.sv`);
});

test('移動用 /cd 換過目錄的對話，接續時停在新資料夾', async (t) => {
  const m = machine(temp(t));
  const a = m.chat('a', 1, 'q', [{ type: 'relocated', relocatedCwd: path.join(m.root, 'a'), sessionId: id(1) }]);
  const b = path.join(m.root, 'b');
  fs.mkdirSync(b);
  const last = (f) => lines(f).filter((o) => o.type === 'relocated').at(-1).relocatedCwd;
  const moved = await m.provider.move((await m.list())[0], b);
  assert.equal(last(moved.file), b);
  assert.equal(lines(moved.file).length, 2, '原本就在來源資料夾時只改寫，不附加');
  fs.appendFileSync(moved.file, `${JSON.stringify({ type: 'relocated', relocatedCwd: path.join(m.root, 'c'), sessionId: id(1) })}\n`);
  const again = await m.provider.move((await m.list())[0], a.folder);
  assert.equal(last(again.file), a.folder);
});

test('資料夾改名後移動對話，檢查點指向新位置；原資料夾還在時不改', async (t) => {
  const m = machine(temp(t));
  const src = path.join(m.root, 'old');
  const rows = [
    { type: 'file-history-delta', trackingPath: 'rtl/top.sv', backup: { backupFileName: 'x@v1', realParentDir: path.join(src, 'rtl') } },
    { type: 'file-history-snapshot', snapshot: { trackedFileBackups: { 'rtl/top.sv': { realParentDir: path.join(src, 'rtl') }, [path.join(src, 'abs.sv')]: { realParentDir: src }, '/etc/x': { realParentDir: `${src}-other` } } } },
  ];
  m.chat('old', 1, 'q', rows);
  const other = path.join(m.root, 'other');
  fs.mkdirSync(other);
  const kept = await m.provider.copy((await m.list())[0], other);
  assert.equal(lines(kept.file)[1].backup.realParentDir, path.join(src, 'rtl'));

  const dest = path.join(m.root, 'new');
  fs.renameSync(src, dest);
  const moved = await m.provider.move((await m.list()).find((c) => c.id === id(1)), dest);
  const [, delta, snap] = lines(moved.file);
  assert.equal(delta.backup.realParentDir, path.join(dest, 'rtl'));
  assert.deepEqual(snap.snapshot.trackedFileBackups, {
    'rtl/top.sv': { realParentDir: path.join(dest, 'rtl') }, [path.join(dest, 'abs.sv')]: { realParentDir: dest }, '/etc/x': { realParentDir: `${src}-other` },
  });
});

test('重新解開時補上缺少的記憶、輸入歷史與附屬檔案', async (t) => {
  const base = temp(t);
  const [a, b] = [machine(base, 'a'), machine(base, 'b')];
  const c = a.chat('', 1);
  put(path.join(c.side, 'tool-results', 'r.txt'), 'r');
  put(path.join(a.cfg, 'projects', encode(a.root), 'memory', 'MEMORY.md'), '記憶');
  put(path.join(a.cfg, 'history.jsonl'), `${JSON.stringify({ display: '甲', project: a.root, sessionId: id(1) })}\n`);
  const file = path.join(base, 'p.tgz');
  await a.provider.pack([a.root], file, { keepFolders: true });
  await unpack(b, file, b.root);
  const at = path.join(b.cfg, 'projects', encode(b.root));
  assert.equal((await unpack(b, file, b.root)).plan.fill, 0);
  const lost = [path.join(at, 'memory', 'MEMORY.md'), path.join(at, id(1), 'tool-results', 'r.txt'), path.join(b.cfg, 'history.jsonl')];
  for (const f of lost) fs.rmSync(f);
  const { plan, result } = await unpack(b, file, b.root);
  assert.deepEqual([plan.same, plan.fill, result.filled], [1, 3, 3]);
  assert.ok(lost.every((f) => fs.existsSync(f)));
});

test('相同編號的對話：刪除其中一個不帶走共用的檢查點', async (t) => {
  const m = machine(temp(t));
  m.chat('x', 1, '甲');
  m.chat('y', 1, '乙');
  const shared = put(path.join(m.cfg, 'file-history', id(1), 'x@v1'), 'x');
  const [y] = (await m.list()).filter((c) => c.title === '乙');
  await m.provider.purge(await m.provider.trash(y));
  assert.ok(fs.existsSync(shared));
  await m.provider.trash((await m.list())[0]);
  assert.ok(!fs.existsSync(shared));
});

test('跨檔案系統搬移時，來源刪不乾淨會完整復原', async (t) => {
  const base = temp(t);
  const src = path.join(base, 'src');
  put(path.join(src, 'a.txt'), 'a');
  put(path.join(src, 'b.txt'), 'b');
  const { rename, rm } = fsp;
  t.after(() => Object.assign(fsp, { rename, rm }));
  fsp.rename = async () => { throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); };
  fsp.rm = async (p, o) => {
    if (p !== src) return rm(p, o);
    fs.unlinkSync(path.join(src, 'a.txt'));
    throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
  };
  await assert.rejects(new Trash(path.join(base, 'trash')).put({}, [src]), /EBUSY/);
  assert.deepEqual(fs.readdirSync(src), ['a.txt', 'b.txt']);
  assert.deepEqual(fs.readdirSync(path.join(base, 'trash')), []);
  fsp.rm = rm;
  await moveEntry(src, path.join(base, 'dest'));
  assert.ok(!fs.existsSync(src) && fs.existsSync(path.join(base, 'dest', 'b.txt')));
});

test('一個資料夾路徑太長，不影響其他對話解開', async (t) => {
  const base = temp(t);
  const [a, b] = [machine(base, 'a'), machine(base, 'b')];
  a.chat('ok', 1, '好');
  const deep = Array.from({ length: 5 }, () => 'd'.repeat(50)).join('/');
  const folder = path.join(a.root, ...deep.split('/'));
  put(path.join(a.cfg, 'projects', `${encode(folder).slice(0, 200)}-abc`, `${id(2)}.jsonl`), `${JSON.stringify(a.row('user', '深', folder))}\n`);
  const file = path.join(base, 'p.tgz');
  await a.provider.pack([a.root], file, { keepFolders: true });
  const { plan, result } = await unpack(b, file, b.root);
  assert.equal(plan.create, 1);
  assert.deepEqual(plan.blocked.map((x) => x.folder), [path.join(b.root, ...deep.split('/'))]);
  assert.deepEqual([result.created, result.blocked], [1, 1]);
  assert.deepEqual((await b.list()).map((c) => c.title), ['好']);
});

test('projects 在另一個檔案系統時也能解開', async (t) => {
  const base = temp(t);
  const [a, b] = [machine(base, 'a'), machine(base, 'b')];
  put(path.join(a.chat('', 1).side, 'tool-results', 'r.txt'), 'r');
  const file = path.join(base, 'p.tgz');
  await a.provider.pack([a.root], file);
  const { rename } = fsp;
  t.after(() => { fsp.rename = rename; });
  const projects = path.join(b.cfg, 'projects');
  fsp.rename = async (from, to) => {
    if (from.startsWith(projects) !== to.startsWith(projects)) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
    return rename(from, to);
  };
  assert.equal((await unpack(b, file, b.root)).result.created, 1);
  const all = fs.readdirSync(projects, { recursive: true }).filter((f) => fs.statSync(path.join(projects, f)).isFile());
  assert.equal(all.length, 2);
});

test('指定設定目錄時，終端機與接續指令使用同一個目錄', (t) => {
  const dir = path.join(temp(t), "it's");
  const p = new ClaudeProvider({ configDir: dir });
  assert.deepEqual(p.env, { CLAUDE_CONFIG_DIR: dir });
  const cmd = p.portableCommand({ id: id(1) });
  assert.ok(cmd.endsWith(`claude --resume ${id(1)}`));
  assert.ok(cmd.includes(WIN ? dir.replace("'", "''") : dir.replace("'", "'\\''")));
  const plain = new ClaudeProvider({});
  assert.deepEqual([plain.env, plain.portableCommand({ id: id(1) })], [{}, `claude --resume ${id(1)}`]);
});

test('最後更新時間不使用過舊的開頭時間', async (t) => {
  const m = machine(temp(t));
  const later = '2026-12-03T00:00:00Z';
  m.chat('', 1, 'q', [
    { ...m.row('assistant', [{ type: 'text', text: 'x'.repeat(200000) }]), timestamp: '2026-12-02T00:00:00Z' },
    { type: 'attachment', timestamp: later, attachment: { type: 'date', pad: 'y'.repeat(300000) } },
    { type: 'mode' },
  ]);
  assert.equal((await m.list())[0].updatedAt, Date.parse(later));
});

test('搜尋片語不受顯示格式影響', async (t) => {
  const m = machine(temp(t));
  m.chat('', 1, 'q', [m.row('assistant', [{ type: 'tool_use', id: 't', name: 'Read', input: { file_path: '/a/top.sv', limit: 5 } }])]);
  const [c] = await m.list();
  assert.equal((await m.provider.search(c, ['file_path: /a/top.sv'])).total, 1);
  assert.equal(await m.provider.search(c, ['file_path: /b']), null);
});

test('改名時一併更新 /rename 的顯示名稱', async (t) => {
  const m = machine(temp(t));
  const named = m.chat('', 1, '甲', [{ type: 'agent-name', agentName: '舊', sessionId: id(1) }]);
  const plain = m.chat('', 2, '乙');
  for (const c of await m.list()) await m.provider.rename(c, '新');
  assert.equal(lines(named.file).at(-1).agentName, '新');
  assert.ok(!lines(plain.file).some((o) => o.type === 'agent-name'));
});

test('mapLimit 失敗時等進行中的工作結束', async () => {
  let running = 0;
  await assert.rejects(mapLimit([1, 2, 3, 4, 5, 6], 3, async (n) => {
    running++;
    await new Promise((r) => setTimeout(r, n === 1 ? 1 : 20));
    running--;
    if (n === 1) throw new Error('x');
  }), /x/);
  assert.equal(running, 0);
});

test('設定檔有 BOM 時照常讀取', async (t) => {
  const m = machine(temp(t));
  const f = put(path.join(m.cfg, 'settings.json'), '\uFEFF{"cleanupPeriodDays":60,"a":1}');
  assert.deepEqual([(await m.provider.retention()).days, (await m.provider.retention()).source], [60, 'user']);
  await m.provider.setRetention(90);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8').replace('\uFEFF', '')), { cleanupPeriodDays: 90, a: 1 });
});

test('Markdown 預覽保留程式碼以外的標籤文字', () => {
  assert.equal(escapeTags('把 <signal> 接到 `<port>`'), '把 &lt;signal> 接到 `<port>`');
  assert.equal(escapeTags('```\n<a>\n```\n<b> <https://x.y> a<br>b 1 < 2'), '```\n<a>\n```\n&lt;b> <https://x.y> a<br>b 1 < 2');
});
