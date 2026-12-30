'use strict';
// 效能優化與快取邊界回歸測試。
const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('perf_hooks');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const Module = require('module');
const { id, put, temp, machine, encode } = require('./helpers');
const { findOnDisk } = require('../src/providers/claude/paths');
const { escapeTags } = require('../src/markdown');
const { Trash } = require('../src/trash');
const tar = require('../src/tar');
const { setLanguage } = require('../src/i18n');

setLanguage('zh-TW');

const WIN = process.platform === 'win32';
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

test('同名編碼資料夾：整數毫秒時間戳下連續來回移動，掃描快取都會即時更新', async (t) => {
  const m = machine(temp(t));
  const one = m.chat('作業一', 1, '問題');
  const twoDir = path.join(m.root, '作業二');
  fs.mkdirSync(twoDir, { recursive: true });
  // 模擬解開或 utimes 後沒有次毫秒小數的檔案時間
  const fixed = new Date(1700000000000);
  fs.utimesSync(one.file, fixed, fixed);

  assert.equal(path.basename((await m.list())[0].folder), '作業一');
  await m.provider.move((await m.list())[0], twoDir);
  assert.equal(path.basename((await m.list())[0].folder), '作業二');
  await m.provider.move((await m.list())[0], one.folder);
  assert.equal(path.basename((await m.list())[0].folder), '作業一');
});

test('findOnDisk：中文目錄樹不會因尾端連字號被削去而全樹走訪', async (t) => {
  const base = temp(t);
  const root = path.join(base, '根');
  fs.mkdirSync(root);
  const mk = (dir, depth) => {
    if (!depth) return;
    for (const n of ['資料一', '資料二', '備份三', '測試四']) {
      const sub = path.join(dir, n);
      fs.mkdirSync(sub);
      mk(sub, depth - 1);
    }
  };
  mk(root, 4); // 共 341 個資料夾
  const target = path.join(root, '資料二', '獨特五字名');
  fs.mkdirSync(target);

  let calls = 0;
  const orig = fsp.readdir;
  t.after(() => { fsp.readdir = orig; });
  fsp.readdir = async (...args) => { calls++; return orig(...args); };

  // 已刪除的淺層目標（只有 2 個中文字，比第一層子目錄的 3 個字還短）：只讀根目錄就應剪枝停止
  assert.equal(await findOnDisk(root, encode(path.join(root, '已刪'))), null);
  assert.equal(calls, 1);

  // 實際存在的第二層中文目錄（+10 個連字號）：第 3、4 層（+12、+16）全部剪枝，遠少於全樹 341 次
  calls = 0;
  assert.equal(await findOnDisk(root, encode(target)), target);
  assert.ok(calls <= 25, `readdir 次數過多：${calls}`);
});

test('escapeTags：大量未閉合反引號維持線性時間，且不跨越圍欄程式碼區塊', () => {
  let noisy = '';
  for (let i = 1; i <= 200; i++) noisy += `${'`'.repeat(i)} text <sig${i}> `;
  noisy += 'x'.repeat(20000);
  const t0 = performance.now();
  const escaped = escapeTags(noisy);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 100, `escapeTags 耗時過久：${elapsed.toFixed(1)}ms`);
  assert.ok(escaped.includes('&lt;sig1>') && escaped.includes('&lt;sig200>'));

  // 圍欄前的未閉合反引號不可吞掉標籤與圍欄內的反引號
  const mixed = '前 ` 未閉合 <port>\n```\n` 圍欄內 <raw>\n```\n後 <out> 與 `<in>`';
  assert.equal(escapeTags(mixed), '前 ` 未閉合 &lt;port>\n```\n` 圍欄內 <raw>\n```\n後 &lt;out> 與 `<in>`');
});

test('Trash.list：已快取項目不再重複遞迴 lstat，刪除後自動清除快取', async (t) => {
  const base = temp(t);
  const dir = path.join(base, 'src');
  for (let i = 0; i < 10; i++) put(path.join(dir, `f${i}.txt`), 'hello');
  const trash = new Trash(path.join(base, 'trash'));
  const entry = await trash.put({ title: '測試' }, [dir]);

  const first = await trash.list();
  assert.equal(first.length, 1);
  assert.equal(first[0].bytes, 50);

  let stats = 0;
  const origLstat = fsp.lstat;
  t.after(() => { fsp.lstat = origLstat; });
  fsp.lstat = async (...args) => { stats++; return origLstat(...args); };

  const second = await trash.list();
  assert.equal(second[0].bytes, 50);
  assert.equal(stats, 0, '快取命中時不應再呼叫 lstat');

  await trash.purge(entry);
  assert.deepEqual(await trash.list(), []);
});

test('measure：多個對話共用一次 todos 目錄讀取', async (t) => {
  const m = machine(temp(t));
  for (let i = 1; i <= 8; i++) {
    m.chat(`p${i}`, i, `對話 ${i}`);
    put(path.join(m.cfg, 'todos', `${id(i)}-agent.json`), '[]');
  }
  const convs = await m.provider.scan([m.root]);
  let todosReads = 0;
  const orig = fsp.readdir;
  t.after(() => { fsp.readdir = orig; });
  fsp.readdir = async (p, ...rest) => {
    if (path.basename(String(p)) === 'todos') todosReads++;
    return orig(p, ...rest);
  };
  const sizes = await Promise.all(convs.map((c) => m.provider.measure(c)));
  assert.equal(todosReads, 1);
  assert.ok(sizes.every((bytes, i) => bytes > convs[i].size));
});

test('搜尋：中小型檔案單趟讀取、忽略 Base64 圖片雜訊並支援 AbortSignal', async (t) => {
  const m = machine(temp(t));
  const fakeBase64 = `${'A'.repeat(40000)}UVM_MAGIC_TOKEN${'B'.repeat(40000)}`;
  const imgMsg = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: fakeBase64 } }, { type: 'text', text: '請看截圖 FMA_TARGET' }];
  const c = m.chat('', 1, '首問', [m.row('user', imgMsg, m.root)]);
  const [conv] = await m.list();

  let streams = 0;
  const origStream = fs.createReadStream;
  t.after(() => { fs.createReadStream = origStream; });
  fs.createReadStream = (...args) => {
    if (args[0] === c.file) streams++;
    return origStream(...args);
  };

  // Base64 內容中的字串不應觸發第二次解析或誤判
  assert.equal(await m.provider.search(conv, ['UVM_MAGIC_TOKEN']), null);
  assert.equal(streams, 1);

  // 真實命中的中小型檔案只開檔讀取一次
  streams = 0;
  const hit = await m.provider.search(conv, ['FMA_TARGET']);
  assert.equal(hit.total, 1);
  assert.equal(streams, 1);

  // 已取消的 signal 立即中止
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(m.provider.search(conv, ['FMA_TARGET'], { signal: abort.signal }), { name: 'AbortError' });
});

test('解開多專案打包檔：路徑改寫正確且在百個子專案下維持高速', { skip: WIN && '只處理 POSIX 路徑' }, async (t) => {
  const base = temp(t);
  const b = machine(base, 'b');
  const projects = Array.from({ length: 120 }, (_, i) => ({
    name: `-src-work-sub-${i}`,
    rel: `sub_${i}`,
    root_form: '/src/work',
  }));
  projects.push({ name: 'legacy_proj.1', rel: 'legacy', root_form: '/src/work' });

  const files = {};
  const parts = [];
  const add = (name, data) => {
    const buf = Buffer.from(data);
    parts.push(tar.fileHeader({ name: `claude-chat-migrate/${name}`, size: buf.length, mtime: 1, mode: 0o600 }), buf, tar.padding(buf.length));
  };
  const body = [
    JSON.stringify({ type: 'user', cwd: '/src/work/sub_42', sessionId: id(1), message: { role: 'user', content: '查 /src/work/sub_42/top.sv' } }),
    JSON.stringify({ type: 'assistant', cwd: '/src/work/sub_42', sessionId: id(1), message: { role: 'assistant', content: '輸出於 /src/cfg/projects/-src-work-sub-42/r.txt 與 /src/cfg/projects/legacy_proj.1/m.txt，保留 /src/cfg/projects/-src-work-sub-999/keep.txt' } }),
    ...Array.from({ length: 20000 }, (_, i) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: `一般文字段落 ${i} 不含任何待改寫路徑 abcdefghijklmnopqrstuvwxyz` } })),
  ].join('\n') + '\n';
  const rel = `projects/-src-work-sub-42/${id(1)}.jsonl`;
  add(`data/${rel}`, body);
  files[rel] = { sha256: sha(Buffer.from(body)), size: Buffer.byteLength(body), mtime: 1, mode: 0o600 };
  add('manifest.json', JSON.stringify({
    format: 'claude-chat-migrate',
    format_version: 1,
    source: { root: '/src/work', claude_dir: '/src/cfg', home: '/src' },
    projects,
    files,
  }));
  const archive = path.join(base, 'many.tar.gz');
  fs.writeFileSync(archive, zlib.gzipSync(Buffer.concat([...parts, tar.end()])));

  const t0 = performance.now();
  const pkg = await b.provider.openPackage(archive);
  try {
    await pkg.plan(b.root);
    const r = await pkg.apply();
    assert.equal(r.created, 1);
  } finally {
    await pkg.dispose();
  }
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 1500, `解開 120 專案耗時過久：${elapsed.toFixed(1)}ms`);

  const targetDir = path.join(b.root, 'sub_42');
  const out = fs.readFileSync(path.join(b.cfg, 'projects', encode(targetDir), `${id(1)}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(out[0].cwd, targetDir);
  assert.ok(out[0].message.content.includes(`${targetDir}/top.sv`));
  assert.ok(out[1].message.content.includes(`${b.cfg}/projects/${encode(targetDir)}/r.txt`));
  assert.ok(out[1].message.content.includes(`${b.cfg}/projects/${encode(path.join(b.root, 'legacy'))}/m.txt`));
  assert.ok(out[1].message.content.includes(`${b.cfg}/projects/-src-work-sub-999/keep.txt`), '未列在清單中的專案名稱保持原樣');
});

test('介面：搜尋結果批次重繪，且預覽跳轉早期段落採分頁載入', async (t) => {
  let fires = 0;
  const posted = [];
  const event = () => ({ dispose() {} });
  class EventEmitter { constructor() { this.event = event; } fire() { fires++; } }
  const fake = {
    TreeItemCollapsibleState: {}, ViewColumn: {}, ProgressLocation: {},
    ThemeIcon: class {}, ThemeColor: class {}, TreeItem: class {}, DataTransferItem: class {}, EventEmitter,
    MarkdownString: class { appendText() { return this; } appendMarkdown() { return this; } },
    Uri: { file: (f) => ({ fsPath: f }), joinPath: (b, ...p) => ({ fsPath: path.join(b.fsPath, ...p) }) },
    commands: { executeCommand: async (n, a) => (n === 'markdown.api.render' ? `<p>${a}</p>` : undefined) },
    window: {
      createWebviewPanel: () => ({
        webview: { cspSource: 'x', asWebviewUri: (u) => u, postMessage: (m) => posted.push(m), onDidReceiveMessage: (fn) => { setImmediate(() => fn({ type: 'ready' })); } },
        onDidDispose: event, reveal() {}, dispose() {},
      }),
    },
  };
  const load = Module._load;
  Module._load = (name, ...a) => (name === 'vscode' ? fake : load(name, ...a));
  t.after(() => { Module._load = load; });
  for (const k of Object.keys(require.cache)) if (/[\\/]src[\\/](tree|preview)\.js$/.test(k)) delete require.cache[k];

  const { SearchTree } = require('../src/tree');
  const { Preview } = require('../src/preview');

  const st = new SearchTree();
  fires = 0;
  for (let i = 0; i < 50; i++) {
    st.add({ provider: 'claude', id: id(1), file: `/f/${i}`, updatedAt: i, title: `${i}` }, '/w', { total: 1, matches: [] });
  }
  assert.equal(fires, 0, '連續新增時應等待批次合併');
  assert.equal(st.getChildren()[0].conv.updatedAt, 49, '讀取子節點時保證已排序');
  st.flush();
  assert.equal(fires, 1, 'flush 時只觸發一次重繪');

  const m = machine(temp(t));
  const many = Array.from({ length: 340 }, (_, i) => m.row('user', `訊息 ${i}`));
  m.chat('', 1, '起點', many);
  const [conv] = await m.list();
  const preview = new Preview({ fsPath: '/ext' }, () => {});
  await preview.show(conv, m.provider, { index: 5, terms: ['起點'] });
  await new Promise((r) => setTimeout(r, 20));
  const batches = posted.filter((p) => p.type === 'entries').map((p) => p.items.length);
  assert.ok(batches.length >= 4 && batches.every((n) => n <= 100), `每批載入不應超過 100 段：${batches}`);
});
