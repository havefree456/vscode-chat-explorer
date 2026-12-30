'use strict';
// 以模擬的 VSCode API 執行真正的 extension.js，檢查介面流程。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const fs = require('fs');
const path = require('path');
const { id, age, put, temp, machine, encode } = require('./helpers');

/** 模擬 VSCode。answers 依序回答各種對話框，log 記錄顯示過的內容。 */
function fakeVscode(config, root) {
  const log = [];
  const answers = [];
  const commands = new Map();
  const terminals = [];
  const posted = [];
  const event = () => ({ dispose() {} });
  const ask = (kind) => async (text, ...rest) => {
    const modal = rest[0] && rest[0].modal;
    log.push({ kind, text, detail: modal ? rest[0].detail : undefined, buttons: rest.filter((x) => typeof x === 'string') });
    return modal || kind === 'pick' || kind === 'input' || kind === 'open' || kind === 'save' ? answers.shift() : undefined;
  };
  class EventEmitter { constructor() { this.event = event; } fire() {} }
  const store = (init) => ({ get: (k, d) => (k in init ? init[k] : d), update: async (k, v) => { init[k] = v; } });
  let receive;
  const panel = {
    webview: { cspSource: 'x', asWebviewUri: (u) => u, postMessage: (m) => posted.push(m), onDidReceiveMessage: (fn) => { receive = fn; } },
    onDidDispose: event, reveal() {}, dispose() {},
  };
  const api = {
    TreeItemCollapsibleState: {}, ViewColumn: {}, ProgressLocation: {},
    ThemeIcon: class {}, ThemeColor: class {}, TreeItem: class {}, DataTransferItem: class {}, EventEmitter,
    MarkdownString: class { appendText() { return this; } appendMarkdown() { return this; } },
    Uri: { file: (f) => ({ fsPath: f }), joinPath: (b, ...p) => ({ fsPath: path.join(b.fsPath, ...p) }) },
    env: { clipboard: { writeText: async (t) => { log.push({ kind: 'clipboard', text: t }); } } },
    commands: {
      registerCommand: (n, fn) => { commands.set(n, fn); return { dispose() {} }; },
      executeCommand: async (n, ...a) => (n === 'markdown.api.render' ? `<p>${a[0]}</p>` : commands.has(n) ? commands.get(n)(...a) : undefined),
    },
    window: {
      createTreeView: () => ({ visible: true, selection: [], reveal: async () => {}, onDidChangeVisibility: event, dispose() {} }),
      createWebviewPanel: () => panel,
      createTerminal: (o) => { const x = { ...o, sent: [], shown: 0, show() { this.shown++; }, sendText(s) { this.sent.push(s); } }; terminals.push(x); return x; },
      withProgress: (_, fn) => fn({ report() {} }, { onCancellationRequested: event }),
      onDidChangeWindowState: event, onDidCloseTerminal: event, setStatusBarMessage() {},
      showWarningMessage: ask('warning'), showInformationMessage: ask('info'), showErrorMessage: ask('error'),
      showQuickPick: ask('pick'), showInputBox: ask('input'), showOpenDialog: ask('open'), showSaveDialog: ask('save'),
    },
    workspace: { getConfiguration: () => ({ get: (k) => config[k] }), onDidChangeConfiguration: event, workspaceFolders: [] },
  };
  const context = { subscriptions: [], extensionUri: { fsPath: '/ext' }, workspaceState: store({ root }), globalState: store({}) };
  return { api, context, log, answers, commands, terminals, posted, send: (m) => receive(m) };
}

/** 啟動擴充套件，等第一次掃描完成。 */
async function start(t, m) {
  const v = fakeVscode({ language: 'zh-TW', 'claude.configDir': m.cfg, 'claude.command': 'claude' }, m.root);
  const load = Module._load;
  Module._load = (name, ...a) => (name === 'vscode' ? v.api : load(name, ...a));
  t.after(() => { Module._load = load; });
  for (const k of Object.keys(require.cache)) if (/[\\/]src[\\/](extension|tree|preview)\.js$/.test(k)) delete require.cache[k];
  require('../src/extension').activate(v.context);
  const run = (name, ...a) => v.commands.get(`chatExplorer.${name}`)(...a);
  await run('refresh');
  const node = async (n) => ({ type: 'conv', conv: (await m.provider.scan([m.root])).find((c) => c.id === id(n)) });
  return { ...v, run, node };
}

test('設定保留期限：會讓對話被刪除時先確認，取消就不寫入', async (t) => {
  const base = temp(t);
  const m = machine(base);
  m.chat('', 1);
  put(path.join(m.cfg, 'projects', '-elsewhere', `${id(3)}.jsonl`), '{"type":"user","cwd":"/elsewhere","message":{"role":"user","content":"q"}}\n');
  age(path.join(m.cfg, 'projects', '-elsewhere', `${id(3)}.jsonl`), 200);
  const settings = put(path.join(m.cfg, 'settings.json'), '{"cleanupPeriodDays":0}');
  const v = await start(t, m);
  v.answers.push({ days: 90 }, undefined);
  await v.run('retention');
  const asked = v.log.find((x) => x.kind === 'warning');
  assert.match(asked.text, /90 天後，1 個對話會被刪除/);
  assert.match(asked.detail, /已暫停清除/);
  assert.equal(fs.readFileSync(settings, 'utf8'), '{"cleanupPeriodDays":0}');

  v.log.length = 0;
  v.answers.push({ days: 365 });
  await v.run('retention');
  assert.equal(v.log.filter((x) => x.kind === 'warning').length, 0);
  assert.equal(JSON.parse(fs.readFileSync(settings, 'utf8')).cleanupPeriodDays, 365);

  v.log.length = 0;
  v.answers.push({ days: 90 }, '仍要設定');
  await v.run('retention');
  assert.equal(v.log.filter((x) => x.kind === 'warning').length, 1);
  assert.equal(JSON.parse(fs.readFileSync(settings, 'utf8')).cleanupPeriodDays, 90);
});

test('繼續對話：連按不會開兩個，使用中或無法確定時先詢問', async (t) => {
  const m = machine(temp(t));
  m.chat('', 1);
  const v = await start(t, m);
  const n = await v.node(1);
  await v.run('resume', n);
  await v.run('resume', n);
  assert.equal(v.terminals.length, 1);
  assert.equal(v.terminals[0].shown, 2);
  assert.deepEqual(v.terminals[0].env, { CLAUDE_CONFIG_DIR: m.cfg });

  m.chat('', 2);
  const reg = put(path.join(m.cfg, 'sessions', '1.json'), JSON.stringify({ pid: process.pid, sessionId: id(2) }));
  const two = await v.node(2);
  two.conv.state = 'idle'; // 清單上是過時的狀態
  v.answers.push(undefined);
  await v.run('resume', two);
  assert.match(v.log.at(-1).text, /已在另一個終端機/);
  assert.equal(v.terminals.length, 1);
  if (process.platform === 'linux') {
    fs.writeFileSync(reg, JSON.stringify({ pid: process.pid, procStart: '1', sessionId: id(2) }));
    v.answers.push('仍要開啟');
    await v.run('resume', two);
    assert.match(v.log.at(-1).text, /無法確定/);
    assert.equal(v.terminals.length, 2);
  }
});

test('繼續對話：終端機還開著但沒有登記使用中時，先詢問', async (t) => {
  const m = machine(temp(t));
  m.chat('', 1);
  const v = await start(t, m);
  const n = await v.node(1);
  const now = Date.now;
  t.after(() => { Date.now = now; });
  await v.run('resume', n);
  Date.now = () => now() + 60000;
  v.answers.push('切換到終端機');
  await v.run('resume', n);
  assert.match(v.log.at(-1).text, /終端機還在/);
  assert.deepEqual([v.terminals.length, v.terminals[0].shown], [1, 2]);
  v.answers.push('重新開啟');
  await v.run('resume', n);
  assert.equal(v.terminals.length, 2);
});

test('重新解開同一個打包檔時，缺少記憶仍會補上', async (t) => {
  const base = temp(t);
  const [a, b] = [machine(base, 'a'), machine(base, 'b')];
  a.chat('', 1);
  put(path.join(a.cfg, 'projects', encode(a.root), 'memory', 'MEMORY.md'), '記憶');
  const file = path.join(base, 'p.tar.gz');
  await a.provider.pack([a.root], file, { keepFolders: true });
  const v = await start(t, b);
  // 用真正的流程，只略過選擇資料夾的快速選單
  const pick = { label: 'x', path: b.root };
  v.api.window.createQuickPick = () => {
    const q = { selectedItems: [pick], activeItems: [], onDidChangeValue() {}, onDidAccept(fn) { this.accept = fn; }, onDidHide(fn) { this.hidden = fn; }, show() { setImmediate(() => this.accept()); }, hide() { this.hidden(); }, dispose() {} };
    return q;
  };
  const memory = path.join(b.cfg, 'projects', encode(b.root), 'memory', 'MEMORY.md');
  v.answers.push([{ fsPath: file }], '解開');
  await v.run('unpack');
  assert.ok(fs.existsSync(memory));
  fs.rmSync(memory);
  v.log.length = 0;
  v.answers.push([{ fsPath: file }], '解開');
  await v.run('unpack');
  assert.ok(fs.existsSync(memory));
  assert.match(v.log.find((x) => x.detail).detail, /補上缺少的附屬資料 1 項/);
  v.log.length = 0;
  v.answers.push([{ fsPath: file }]);
  await v.run('unpack');
  assert.match(v.log.at(-1).text, /不需要解開/);
});

test('不能貼到已不存在的資料夾；選取同資料夾的對話時以它為根目錄打包', async (t) => {
  const base = temp(t);
  const m = machine(base);
  const c = m.chat('rtl/alu', 1);
  const v = await start(t, m);
  await v.run('cut', await v.node(1));
  await v.run('paste', { type: 'folder', path: path.join(m.root, 'gone'), missing: true });
  assert.match(v.log.at(-1).text, /資料夾已不存在/);
  assert.ok(fs.existsSync(c.file));

  const file = path.join(base, 's.tar.gz');
  v.answers.push({ fsPath: file });
  await v.run('packSelected', await v.node(1));
  const pkg = await m.provider.openPackage(file);
  assert.equal(pkg.info.root, c.folder);
  await pkg.dispose();
});

test('預覽：提問編號、導覽跳轉與複製', async (t) => {
  const m = machine(temp(t));
  const rows = Array.from({ length: 150 }, (_, i) => [m.row('user', `第 ${i + 2} 題`), m.row('assistant', [{ type: 'text', text: '答' }])]).flat();
  const edit = { type: 'tool_use', id: 'e', name: 'Edit', input: { file_path: '/a.sv', old_string: 'x', new_string: 'y' } };
  m.chat('', 1, '第 1 題', [...rows, m.row('assistant', [edit]), { type: 'attachment', timestamp: '2026-12-01T00:00:00Z', attachment: { type: 'queued_command', prompt: '插話', commandMode: 'prompt' } }]);
  const v = await start(t, m);
  await v.run('open', await v.node(1));
  v.send({ type: 'ready' });
  const header = v.posted.find((p) => p.type === 'header');
  assert.deepEqual([header.questions.length, header.questions[0].text, header.questions.at(-1).text], [152, '第 1 題', '插話']);
  const items = () => v.posted.flatMap((p) => p.items || []);
  assert.deepEqual([items().at(-1).number, items().at(-1).queued], [152, true]);
  assert.deepEqual(items().find((e) => e.role === 'assistant' && e.parts.some((p) => p.edits)).parts.at(-1).edits, [{ before: 'x', after: 'y' }]);
  assert.ok(!items().some((e) => e.number === 3));
  v.send({ type: 'jump', index: header.questions[2].index });
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(items().some((e) => e.number === 3));
  assert.deepEqual(v.posted.at(-1), { type: 'scroll', index: header.questions[2].index });
  v.send({ type: 'copy', text: '內容' });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(v.log.at(-1), { kind: 'clipboard', text: '內容' });
});

test('預覽：連續點搜尋結果不重複內容，移到新視窗會重送，長輸出可完整顯示', async (t) => {
  const m = machine(temp(t));
  const many = Array.from({ length: 300 }, (_, i) => m.row('user', `第 ${i} 個 <signal>\n下一行`));
  const long = `${'z'.repeat(30000)}目標`;
  m.chat('', 1, '頭', [...many, m.row('assistant', [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'ls' } }]), m.row('user', [{ type: 'tool_result', tool_use_id: 't', content: long }])]);
  const v = await start(t, m);
  const parent = await v.node(1);
  const match = (index, part) => ({ match: { index, part }, parent });
  await v.run('open', parent);
  v.send({ type: 'ready' });
  await Promise.all([v.run('openMatch', match(50)), v.run('openMatch', match(20))]);
  const sent = () => v.posted.filter((p) => p.type === 'entries').flatMap((p) => p.items.map((e) => e.index));
  assert.equal(new Set(sent()).size, sent().length);
  assert.ok(sent().includes(20) && sent().includes(301));
  const item = v.posted.flatMap((p) => p.items || []).find((e) => e.index === 20);
  assert.deepEqual([item.text, item.html], ['第 19 個 <signal>\n下一行', undefined]);

  await v.run('openMatch', match(301, 0));
  assert.ok(v.posted.find((p) => p.type === 'expand').tool.output.endsWith('目標'));
  v.posted.length = 0;
  v.send({ type: 'ready' });
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(v.posted.map((p) => p.type), ['header', 'entries']);
});
