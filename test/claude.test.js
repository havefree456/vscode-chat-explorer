'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { ClaudeProvider } = require('../src/providers/claude');
const { encode, matchesName, mayBeUnder } = require('../src/providers/claude/paths');
const { readLines } = require('../src/fsx');
const { setLanguage } = require('../src/i18n');

setLanguage('zh-TW');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const LINUX = process.platform === 'linux';

const parse = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

function row(type, sid, cwd, content, extra = {}) {
  return {
    parentUuid: null, isSidechain: false, type, message: { role: type, content }, uuid: `${type}-${Math.random()}`,
    timestamp: '2026-12-01T10:00:00.000Z', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.355', gitBranch: 'main', ...extra,
  };
}

/** 建立隔離的設定目錄與工作目錄。 */
async function lab(t) {
  const base = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'chat-explorer-')));
  t.after(() => fsp.rm(base, { recursive: true, force: true }));
  const work = path.join(base, 'work');
  const a = path.join(work, 'proj_a');
  const b = path.join(work, 'proj_b', 'rtl');
  await fsp.mkdir(a, { recursive: true });
  await fsp.mkdir(b, { recursive: true });
  const cfg = path.join(base, 'cfg');
  const provider = new ClaudeProvider({ configDir: cfg });
  await fsp.mkdir(path.join(cfg, 'sessions'), { recursive: true });

  const write = async (folder, sid, rows, { project = encode(folder), raw = '' } = {}) => {
    const dir = path.join(cfg, 'projects', project);
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${sid}.jsonl`);
    await fsp.writeFile(file, rows.map((r) => `${JSON.stringify(r)}\n`).join('') + raw);
    const old = new Date('2026-12-20T00:00:00Z');
    await fsp.utimes(file, old, old);
    return file;
  };
  const one = async (sid = A) => (await provider.scan([work])).find((c) => c.id === sid);
  return { base, work, a, b, cfg, provider, write, one };
}

async function fullConversation(l) {
  const ref = path.join(l.cfg, 'projects', encode(l.a), A, 'tool-results', 'big.txt');
  const file = await l.write(l.a, A, [
    { type: 'api-request-blob', sessionId: A, hash: 'h1', message: { role: 'user', content: `see ${ref}` } },
    row('user', A, l.a, `請讀 ${path.join(l.a, 'top.sv')}，行分隔\u2028字元`),
    row('assistant', A, l.a, [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'seq 1 9', description: '列數字' } }], { session_id: A }),
    row('user', A, l.a, [{ type: 'tool_result', tool_use_id: 't1', content: `saved to: ${ref}` }], { toolUseResult: { cwd: l.a, persistedOutputPath: ref } }),
    row('assistant', A, path.join(l.a, 'sub'), [{ type: 'text', text: '完成' }], { timestamp: '2026-12-01T11:00:00.000Z' }),
    { type: 'ai-title', aiTitle: '閱讀 top.sv', sessionId: A },
  ]);
  const side = file.slice(0, -6);
  await fsp.mkdir(path.join(side, 'tool-results'), { recursive: true });
  await fsp.mkdir(path.join(side, 'subagents'));
  await fsp.writeFile(path.join(side, 'tool-results', 'big.txt'), `raw ${ref}`);
  await fsp.writeFile(path.join(side, 'subagents', 'agent-x.jsonl'), `${JSON.stringify(row('user', A, l.a, 'sub', { isSidechain: true }))}\n`);
  await fsp.mkdir(path.join(l.cfg, 'file-history', A), { recursive: true });
  await fsp.writeFile(path.join(l.cfg, 'file-history', A, 'abc@v1'), 'backup');
  return { file, side, ref };
}

test('路徑編碼與比對', () => {
  assert.equal(encode('/home/a.b/my_proj 中'), '-home-a-b-my-proj--');
  assert.ok(matchesName('/x/y_z', '-x-y-z'));
  assert.ok(matchesName(`/${'a'.repeat(250)}`, `-${'a'.repeat(199)}-h4sh`));
  assert.ok(mayBeUnder('/proj', '-proj-a'));
  assert.ok(!mayBeUnder('/proj', '-project'));
  assert.ok(mayBeUnder('/', '-anything'));
});

test('readLines 只以 \\n 斷行，並處理跨區塊的長行', async (t) => {
  const l = await lab(t);
  const f = path.join(l.base, 'x');
  const long = '長'.repeat(900000);
  await fsp.writeFile(f, `a\u2028b\n${long}\n\nend`);
  const got = [];
  for await (const { buf, terminated } of readLines(f)) got.push([buf.toString(), terminated]);
  assert.deepEqual(got.map((g) => g[1]), [true, true, true, false]);
  assert.equal(got[0][0], 'a\u2028b');
  assert.equal(got[1][0], long);
  assert.equal(got[3][0], 'end');
});

test('掃描：標題、時間、資料夾，略過根目錄外與沒有內容的對話', async (t) => {
  const l = await lab(t);
  await fullConversation(l);
  await l.write(l.b, B, [row('user', B, l.b, '<command-name>/init</command-name>'), row('user', B, l.b, '第二個問題')]);
  await l.write(l.a, '33333333-3333-4333-8333-333333333333', [{ type: 'mode', mode: 'normal' }]);
  await l.write(`${l.work}-other`, '44444444-4444-4444-8444-444444444444', [row('user', 'x', `${l.work}-other`, 'no')]);
  const convs = await l.provider.scan([l.work]);
  assert.deepEqual(convs.map((c) => c.id).sort(), [A, B]);
  const a = convs.find((c) => c.id === A);
  assert.equal(a.title, '閱讀 top.sv');
  assert.equal(a.folder, l.a);
  assert.equal(a.updatedAt, Date.parse('2026-12-01T11:00:00Z'));
  assert.equal(a.state, 'idle');
  assert.equal(convs.find((c) => c.id === B).title, '第二個問題');
});

test('掃描：大型檔案從結尾取得標題與最後時間', async (t) => {
  const l = await lab(t);
  const filler = Array.from({ length: 60 }, () => row('assistant', A, l.a, [{ type: 'text', text: 'x'.repeat(20000) }]));
  await l.write(l.a, A, [row('user', A, l.a, '開頭'), ...filler,
    row('assistant', A, l.a, [{ type: 'text', text: 'end' }], { timestamp: '2026-12-05T00:00:00.000Z' }),
    { type: 'custom-title', customTitle: '自訂', sessionId: A }]);
  const c = await l.one();
  assert.equal(c.title, '自訂');
  assert.equal(c.updatedAt, Date.parse('2026-12-05T00:00:00Z'));
});

test('掃描：檔案中的 cwd 與專案資料夾不符時，以專案資料夾為準', async (t) => {
  const l = await lab(t);
  await l.write(l.b, A, [row('user', A, '/somewhere/else', 'hi')]);
  const c = await l.one();
  assert.equal(c.folder, l.b);
  assert.equal(c.cwd, '/somewhere/else');
  const m = await l.provider.move(c, l.a);
  assert.equal(parse(m.file)[0].cwd, l.a);
});

test('移動：改 cwd 與附屬檔路徑，不動對話內容與請求快取', async (t) => {
  const l = await lab(t);
  const { file, side, ref } = await fullConversation(l);
  const before = parse(file);
  const mtime = fs.statSync(file).mtimeMs;
  const moved = await l.provider.move(await l.one(), l.b);
  assert.ok(!fs.existsSync(file) && !fs.existsSync(side));
  assert.equal(moved.file, path.join(l.cfg, 'projects', encode(l.b), `${A}.jsonl`));
  assert.equal(fs.statSync(moved.file).mtimeMs, mtime);
  const after = parse(moved.file);
  const newRef = ref.replace(encode(l.a), encode(l.b));
  assert.deepEqual(after[0], before[0], '請求快取保持原樣');
  assert.equal(after[1].cwd, l.b);
  assert.deepEqual(after[1].message, before[1].message, '使用者輸入保持原樣');
  assert.equal(after[3].message.content[0].content, `saved to: ${newRef}`);
  assert.equal(after[3].toolUseResult.persistedOutputPath, newRef);
  assert.equal(after[3].toolUseResult.cwd, l.a);
  assert.equal(after[4].cwd, path.join(l.a, 'sub'), '曾切換到的子資料夾是歷史紀錄');
  assert.ok(fs.existsSync(newRef));
  assert.equal(parse(path.join(moved.file.slice(0, -6), 'subagents', 'agent-x.jsonl'))[0].cwd, l.b);
  assert.deepEqual(fs.readdirSync(path.dirname(moved.file)).sort(), [A, `${A}.jsonl`], '沒有殘留暫存檔');
  const again = await l.one();
  assert.equal(again.folder, l.b);

  const back = await l.provider.move(again, l.a);
  assert.deepEqual(parse(back.file), before, '搬回來後與原本完全相同');
});

test('移動：目的地已有相同對話、同一資料夾、檔案不存在時拒絕', async (t) => {
  const l = await lab(t);
  const { file } = await fullConversation(l);
  const c = await l.one();
  await assert.rejects(l.provider.move(c, l.a), /已經在這個資料夾/);
  await l.write(l.b, A, [row('user', A, l.b, 'dup')]);
  await assert.rejects(l.provider.move(c, l.b), /相同編號/);
  assert.ok(fs.existsSync(file));
  await fsp.unlink(file);
  await assert.rejects(l.provider.move(c, l.b), /已不存在/);
});

test('複製：新編號、獨立內容、捨棄請求快取，來源不變', async (t) => {
  const l = await lab(t);
  const { file } = await fullConversation(l);
  const src = fs.readFileSync(file);
  const c = await l.one();
  const dup = await l.provider.copy(c, l.b);
  assert.notEqual(dup.id, A);
  assert.deepEqual(fs.readFileSync(file), src);
  const rows = parse(dup.file);
  assert.ok(!rows.some((r) => r.type === 'api-request-blob'));
  assert.ok(rows.every((r) => r.sessionId === dup.id));
  assert.equal(rows[1].session_id, dup.id);
  assert.ok(!fs.readFileSync(dup.file, 'utf8').includes(A));
  assert.equal(parse(path.join(dup.file.slice(0, -6), 'subagents', 'agent-x.jsonl'))[0].sessionId, dup.id);
  assert.ok(fs.existsSync(path.join(l.cfg, 'file-history', dup.id, 'abc@v1')));
  assert.equal((await l.one(dup.id)).title, '閱讀 top.sv');

  const same = await l.provider.copy(c, l.a);
  assert.equal((await l.one(same.id)).title, '閱讀 top.sv（副本）');
});

test('複製：丟棄寫到一半的最後一行', async (t) => {
  const l = await lab(t);
  await l.write(l.a, A, [row('user', A, l.a, 'q')], { raw: `{"type":"user","sessionId":"${A}","mess` });
  const dup = await l.provider.copy(await l.one(), l.a);
  assert.deepEqual(parse(dup.file).map((r) => r.type), ['user', 'custom-title']);
});

test('改名：附加標題並保留修改時間', async (t) => {
  const l = await lab(t);
  const file = await l.write(l.a, A, [row('user', A, l.a, 'q')], { raw: '{"type":"mode"}' });
  const mtime = fs.statSync(file).mtimeMs;
  await fsp.mkdir(file.slice(0, -6));
  await fsp.writeFile(path.join(file.slice(0, -6), 'custom-title.json'), '{"customTitle":"舊"}');
  await l.provider.rename(await l.one(), '新標題 "引號"');
  assert.equal(parse(file).at(-1).customTitle, '新標題 "引號"');
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  assert.equal((await l.one()).title, '新標題 "引號"');
});

test('刪除與還原：附屬資料一併處理', async (t) => {
  const l = await lab(t);
  const { file, side } = await fullConversation(l);
  const src = fs.readFileSync(file);
  await l.provider.trash(await l.one());
  assert.ok(!fs.existsSync(file) && !fs.existsSync(side) && !fs.existsSync(path.join(l.cfg, 'file-history', A)));
  assert.equal(await l.one(), undefined);
  const [entry] = await l.provider.listTrash();
  assert.equal(entry.title, '閱讀 top.sv');
  await l.provider.restore(entry);
  assert.deepEqual(fs.readFileSync(file), src);
  assert.ok(fs.existsSync(path.join(side, 'tool-results', 'big.txt')));
  assert.ok(fs.existsSync(path.join(l.cfg, 'file-history', A, 'abc@v1')));
  assert.deepEqual(await l.provider.listTrash(), []);
});

test('還原：原位置已被佔用時不覆蓋；超過保留期限的更新時間', async (t) => {
  const l = await lab(t);
  const file = await l.write(l.a, A, [row('user', A, l.a, 'q')]);
  const old = new Date(Date.now() - 90 * 864e5);
  await fsp.utimes(file, old, old);
  await l.provider.trash(await l.one());
  const [entry] = await l.provider.listTrash();
  await fsp.writeFile(file, 'other');
  await assert.rejects(l.provider.restore(entry), /無法還原/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'other');
  await fsp.unlink(file);
  await l.provider.restore(entry);
  assert.ok(Date.now() - fs.statSync(file).mtimeMs < 60000);
  await l.provider.trash(await l.one());
  await l.provider.purge((await l.provider.listTrash())[0]);
  assert.deepEqual(await l.provider.listTrash(), []);
});

test('使用中的對話不可移動或刪除；無法判斷時需要確認', async (t) => {
  const l = await lab(t);
  const file = await l.write(l.a, A, [row('user', A, l.a, 'q')]);
  const reg = path.join(l.cfg, 'sessions', `${process.pid}.json`);
  await fsp.writeFile(reg, JSON.stringify({ pid: process.pid, sessionId: A }));
  const c = await l.one();
  assert.equal(c.state, 'live');
  await assert.rejects(l.provider.move(c, l.b, { force: true }), /正在 Claude Code 中使用/);
  await assert.rejects(l.provider.trash(c, { force: true }), /正在 Claude Code 中使用/);
  assert.ok(fs.existsSync(file));
  await l.provider.copy(c, l.b);
  if (LINUX) {
    // 程序編號相同但啟動時間不同，代表登記檔是別的程序留下的
    await fsp.writeFile(reg, JSON.stringify({ pid: process.pid, procStart: '1', sessionId: A }));
    assert.equal((await l.one()).state, 'maybe');
    await assert.rejects(l.provider.move(c, l.b), { code: 'MAYBE_LIVE' });
    await l.provider.move(c, l.b, { force: true });
  }
});

test('舊版沒有登記檔時，剛寫入過的對話視為無法判斷', async (t) => {
  const l = await lab(t);
  await fsp.rm(path.join(l.cfg, 'sessions'), { recursive: true });
  const file = await l.write(l.a, A, [row('user', A, l.a, 'q')]);
  assert.equal((await l.one()).state, 'idle');
  await fsp.utimes(file, new Date(), new Date());
  assert.equal((await l.one()).state, 'maybe');
});

test('符號連結的目的地會解析成真實路徑', { skip: !LINUX && '需要 Linux' }, async (t) => {
  const l = await lab(t);
  await l.write(l.a, A, [row('user', A, l.a, 'q')]);
  const link = path.join(l.work, 'link');
  await fsp.symlink(l.b, link);
  const moved = await l.provider.move(await l.one(), link);
  assert.equal(moved.folder, l.b);
  assert.equal(moved.project, encode(l.b));
});

test('路徑過長：沿用 Claude Code 已建立的資料夾，否則說明原因', async (t) => {
  const l = await lab(t);
  await l.write(l.a, A, [row('user', A, l.a, 'q')]);
  const long = path.join(l.work, ...Array.from({ length: 5 }, () => 'd'.repeat(50)));
  await assert.rejects(l.provider.move(await l.one(), long), /路徑太長/);
  const project = `${encode(long).slice(0, 200)}-abc123`;
  await l.write(long, B, [row('user', B, long, 'x')], { project });
  const moved = await l.provider.move(await l.one(), long);
  assert.equal(moved.project, project);
  assert.equal((await l.one()).folder, long);
});

test('讀取對話內容', async (t) => {
  const l = await lab(t);
  await fullConversation(l);
  const c = await l.one();
  const { entries } = await l.provider.read(c);
  assert.deepEqual(entries.map((e) => e.role), ['user', 'assistant']);
  assert.deepEqual(entries[1].parts.map((p) => p.type), ['tool', 'text']);
  assert.equal(entries[1].parts[0].summary, '列數字');
  assert.match(entries[1].parts[0].output, /^saved to/);
  const short = await l.provider.read(c, { limit: 5 });
  assert.match(short.entries[1].parts[0].output, /省略/);
});
