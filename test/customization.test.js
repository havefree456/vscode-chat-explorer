'use strict';
// 外觀設定、雙語切換（預設英文）、自訂複製執行指令與多語系清單完整性測試。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { id, temp, machine } = require('./helpers');
const { getLanguage, setLanguage, webStrings } = require('../src/i18n');
const { DEFAULTS, normalizeSettings, sanitizeFontFamily, formatCopyCommand } = require('../src/settings');
const { relativeTime, spanText, dayHeading } = require('../src/model');
const { toMarkdown } = require('../src/markdown');
const { searchEntries } = require('../src/search');
const { ClaudeProvider } = require('../src/providers/claude');

const WIN = process.platform === 'win32';

test('預設語言為英文（en），並可動態切換中英文', () => {
  // 載入時未手動呼叫 setLanguage，預設必須是 en
  assert.equal(getLanguage(), 'en');
  assert.equal(DEFAULTS.language, 'en');
  assert.equal(normalizeSettings().language, 'en');

  const now = new Date(2026, 11, 30, 16, 0).getTime();
  assert.equal(relativeTime(now - 5000, now), 'Just now');
  assert.equal(relativeTime(now - 7200e3, now), '2h ago');
  assert.equal(spanText(new Date(2026, 11, 30, 9, 5).getTime(), new Date(2026, 11, 30, 10, 0).getTime(), now), 'Today 09:05–10:00');
  assert.equal(dayHeading(new Date(2026, 11, 29, 9, 0).getTime(), now), 'Yesterday, Dec 29 (Tue)');

  const mdEn = toMarkdown({ title: 'Demo', folder: '/proj', id: id(1), createdAt: 0, updatedAt: 0 }, {
    models: ['claude-opus-4'],
    entries: [
      { role: 'user', kind: 'prompt', text: 'Hello', ts: 0 },
      { role: 'assistant', ts: 0, parts: [{ type: 'thinking', text: 'plan' }, { type: 'tool', name: 'Bash', summary: 'list', input: 'ls', output: 'a.sv', error: false }] },
    ],
  });
  assert.match(mdEn, /- Folder: `\/proj`/);
  assert.match(mdEn, /## User\n\nHello/);
  assert.match(mdEn, /\*\*Tool: Bash\*\* — list/);
  assert.match(mdEn, /Output:\n\n```\na\.sv\n```/);

  const hitEn = searchEntries([{ role: 'user', kind: 'prompt', text: 'FMA target', ts: 1 }], ['fma']);
  assert.equal(hitEn.matches[0].label, 'You');

  // 切換至繁體中文再切回英文
  setLanguage('zh-TW');
  assert.equal(relativeTime(now - 5000, now), '剛剛');
  assert.equal(searchEntries([{ role: 'user', kind: 'prompt', text: 'FMA target', ts: 1 }], ['fma']).matches[0].label, '你');
  setLanguage('en');
  assert.equal(relativeTime(now - 5000, now), 'Just now');
});

test('自訂複製執行指令範本：支援 {path}、{resume-number}、引號處理與設定目錄', (t) => {
  const plain = new ClaudeProvider({});
  const conv = { id: id(1), folder: '/proj/chip/alu', title: 'ALU Debug', branch: 'feat/fma' };

  // 預設範本
  assert.equal(
    formatCopyCommand(undefined, conv, plain),
    `cd /proj/chip/alu && claude --resume ${id(1)}`,
  );

  // 使用者自訂模型與參數
  assert.equal(
    formatCopyCommand('cd {path} && claude --model Opus5.5 --effort high --resume {resume-number}', conv, plain),
    `cd /proj/chip/alu && claude --model Opus5.5 --effort high --resume ${id(1)}`,
  );

  // subshell 寫法與其他變數
  assert.equal(
    formatCopyCommand('(cd {path} && {claude} --resume {resume-number}) # {branch}', conv, plain),
    `(cd /proj/chip/alu && claude --resume ${id(1)}) # feat/fma`,
  );

  // 含空白的路徑自動加雙引號；若使用者已在範本內加引號則不重複包裹
  const spaced = { ...conv, folder: '/proj/my chip/alu' };
  assert.equal(
    formatCopyCommand('cd {path} && claude --resume {resume-number}', spaced, plain),
    `cd "/proj/my chip/alu" && claude --resume ${id(1)}`,
  );
  assert.equal(
    formatCopyCommand('cd "{path}" && claude --resume {resume-number}', spaced, plain),
    `cd "/proj/my chip/alu" && claude --resume ${id(1)}`,
  );
  assert.equal(
    formatCopyCommand("cd '{path}' && claude --resume {resume-number}", spaced, plain),
    `cd '/proj/my chip/alu' && claude --resume ${id(1)}`,
  );

  // 指定 configDir 與自訂 claude 指令時，即使範本寫字面上的 claude 也會套用
  const cfgDir = path.join(temp(t), 'custom-cfg');
  const custom = new ClaudeProvider({ configDir: cfgDir, command: '/opt/bin/claude' });
  const expanded = formatCopyCommand('cd {path} && claude --model Opus5.5 --resume {resume-number}', conv, custom);
  assert.ok(expanded.includes('/opt/bin/claude --model Opus5.5'));
  assert.ok(expanded.includes('CLAUDE_CONFIG_DIR'));
  assert.ok(expanded.endsWith(id(1)));
});

test('外觀設定正規化與字型 CSS 安全過濾', () => {
  const s = normalizeSettings((k) => ({
    language: 'zh-Hant',
    'preview.fontSize': 99,
    'preview.contentWidth': 0,
    'preview.outlineWidth': 900,
    'preview.colorTheme': 'claude-dark',
    'preview.layoutStyle': 'bubbles',
    'preview.fontFamily': 'Inter, sans-serif; } body { background: url(javascript:1) }',
  }[k]));
  assert.equal(s.language, 'zh-TW');
  assert.equal(s.fontSize, 24);
  assert.equal(s.contentWidth, 0);
  assert.equal(s.outlineWidth, 640);
  assert.equal(s.colorTheme, 'claude-dark');
  assert.equal(s.layoutStyle, 'bubbles');
  assert.ok(!/[;{}]/.test(s.fontFamily) && !/url\(/i.test(s.fontFamily));
  assert.equal(sanitizeFontFamily('JetBrains Mono, "Noto Sans TC"'), 'JetBrains Mono, "Noto Sans TC"');

  const fallback = normalizeSettings((k) => ({
    language: 'fr',
    'preview.fontSize': 4,
    'preview.contentWidth': 120,
    'preview.outlineWidth': 50,
    'preview.colorTheme': 'unknown',
    'preview.layoutStyle': 'unknown',
  }[k]));
  assert.equal(fallback.language, 'en');
  assert.equal(fallback.fontSize, 11);
  assert.equal(fallback.contentWidth, 500);
  assert.equal(fallback.outlineWidth, 160);
  assert.equal(fallback.colorTheme, 'vscode');
  assert.equal(fallback.layoutStyle, 'editorial');
});

test('預覽與擴充套件整合：預設英文、導覽列複製執行指令（移除 copyTo）、雙向設定同步', async (t) => {
  setLanguage('en');
  const m = machine(temp(t));
  m.chat('rtl/alu', 1, 'Check timing');

  const prevEnv = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = m.cfg;
  const configStore = { 'claude.configDir': '', 'claude.command': 'claude' };
  const log = [];
  const contexts = {};
  const commands = new Map();
  const posted = [];
  let webHtml = '';
  let receive;
  let onConfigChange;
  const event = () => ({ dispose() {} });
  class EventEmitter { constructor() { this.event = event; } fire() {} }
  const statusMsgs = [];
  const treeViews = {};

  const api = {
    ConfigurationTarget: { Global: 1 },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ViewColumn: { Active: 1 },
    ProgressLocation: { Notification: 15 },
    ThemeIcon: class {},
    ThemeColor: class {},
    TreeItem: class { constructor(label) { this.label = label; } },
    DataTransferItem: class {},
    EventEmitter,
    MarkdownString: class { constructor() { this.text = ''; } appendText(s) { this.text += s; return this; } appendMarkdown(s) { this.text += s; return this; } get value() { return this.text; } },
    Uri: { file: (f) => ({ fsPath: f }), joinPath: (b, ...p) => ({ fsPath: path.join(b.fsPath, ...p) }) },
    env: { clipboard: { writeText: async (text) => { log.push({ kind: 'clipboard', text }); } } },
    commands: {
      registerCommand: (n, fn) => { commands.set(n, fn); return { dispose() {} }; },
      executeCommand: async (n, ...a) => {
        if (n === 'setContext') { contexts[a[0]] = a[1]; return undefined; }
        return n === 'markdown.api.render' ? `<p>${a[0]}</p>` : commands.has(n) ? commands.get(n)(...a) : undefined;
      },
    },
    window: {
      createTreeView: (viewId, opts) => {
        const tv = { visible: true, selection: [], provider: opts.treeDataProvider, reveal: async () => {}, onDidChangeVisibility: event, dispose() {} };
        treeViews[viewId] = tv;
        return tv;
      },
      createWebviewPanel: () => ({
        title: '',
        webview: {
          cspSource: 'vscode-resource:',
          asWebviewUri: (u) => u.fsPath,
          postMessage: (msg) => posted.push(msg),
          onDidReceiveMessage: (fn) => { receive = fn; },
          set html(v) { webHtml = v; },
          get html() { return webHtml; },
        },
        onDidDispose: event,
        reveal() {},
        dispose() {},
      }),
      createTerminal: () => ({ show() {}, sendText() {} }),
      withProgress: (_, fn) => fn({ report() {} }, { onCancellationRequested: event }),
      onDidChangeWindowState: event,
      onDidCloseTerminal: event,
      setStatusBarMessage: (msg) => statusMsgs.push(msg),
      showWarningMessage: async (text) => { log.push({ kind: 'warn', text }); return undefined; },
      showInformationMessage: async (text) => { log.push({ kind: 'info', text }); return undefined; },
      showErrorMessage: async (text) => { log.push({ kind: 'error', text }); return undefined; },
      showQuickPick: async () => { log.push({ kind: 'pick' }); return undefined; },
      showInputBox: async () => undefined,
      showOpenDialog: async () => undefined,
      showSaveDialog: async () => undefined,
    },
    workspace: {
      getConfiguration: () => ({
        get: (k) => configStore[k],
        update: async (k, v) => {
          if (v === undefined) delete configStore[k];
          else configStore[k] = v;
        },
      }),
      onDidChangeConfiguration: (fn) => { onConfigChange = fn; return { dispose() {} }; },
      workspaceFolders: [],
    },
  };

  const store = (init) => ({ get: (k, d) => (k in init ? init[k] : d), update: async (k, v) => { init[k] = v; } });
  const context = { subscriptions: [], extensionUri: { fsPath: '/ext' }, workspaceState: store({ root: m.root }), globalState: store({}) };

  const origLoad = Module._load;
  Module._load = (name, ...a) => (name === 'vscode' ? api : origLoad(name, ...a));
  t.after(() => {
    Module._load = origLoad;
    if (prevEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevEnv;
    setLanguage('en');
  });
  for (const k of Object.keys(require.cache)) if (/[\\/]src[\\/](extension|tree|preview)\.js$/.test(k)) delete require.cache[k];

  require('../src/extension').activate(context);
  await commands.get('chatExplorer.refresh')();

  // 1. 預設未設定 language 時，對話樹標題、context key 與預覽皆為英文
  assert.equal(contexts['chatExplorer.lang'], 'en');
  assert.equal(treeViews['chatExplorer.tree'].title, 'Conversations');
  assert.equal(treeViews['chatExplorer.search'].title, 'Search Results');
  assert.equal(treeViews['chatExplorer.trash'].title, 'Trash');
  const treeProvider = treeViews['chatExplorer.tree'].provider;
  const [rootNode] = await treeProvider.getChildren();
  const rootItem = treeProvider.getTreeItem(rootNode);
  assert.match(rootItem.description, /1 chat/);

  const [conv] = await m.provider.scan([m.root]);
  await commands.get('chatExplorer.open')({ type: 'conv', conv });
  receive({ type: 'ready' });
  await new Promise((r) => setTimeout(r, 20));

  assert.match(webHtml, /<html lang="en" data-theme="vscode" data-layout="editorial">/);
  const headerMsg = posted.find((p) => p.type === 'header');
  assert.equal(headerMsg.strings.copyCommand, 'Copy Command');
  assert.equal(headerMsg.settings.language, 'en');

  // 2. 預覽上方導覽列：copyTo 與 moveTo 已移除（不觸發選單），改由 copyCommand 複製執行指令
  log.length = 0;
  receive({ type: 'action', action: 'copyTo' });
  receive({ type: 'action', action: 'moveTo' });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(log.length, 0, '預覽導覽列不應再觸發 copyTo 或 moveTo');

  receive({ type: 'action', action: 'copyCommand' });
  await new Promise((r) => setTimeout(r, 20));
  const expectedFolder = WIN && /[\s"'`$;&|<>()*?[\]{}!#^]/.test(conv.folder) ? `"${conv.folder}"` : conv.folder;
  assert.equal(log.at(-1).kind, 'clipboard');
  assert.equal(log.at(-1).text, `cd ${expectedFolder} && claude --resume ${conv.id}`);
  assert.equal(statusMsgs.at(-1), 'Copied resume command');

  // 3. 從預覽設定面板調整指令範本、外觀與語言，應寫回設定並即時同步中文化
  receive({ type: 'updateSetting', key: 'copyCommandTemplate', value: 'cd {path} && claude --model Opus5.5 --effort high --resume {resume-number}' });
  receive({ type: 'updateSetting', key: 'fontSize', value: 17 });
  receive({ type: 'updateSetting', key: 'colorTheme', value: 'nord' });
  receive({ type: 'updateSetting', key: 'layoutStyle', value: 'compact' });
  receive({ type: 'updateSetting', key: 'contentWidth', value: 1200 });
  receive({ type: 'updateSetting', key: 'outlineWidth', value: 360 });
  receive({ type: 'updateSetting', key: 'language', value: 'zh-TW' });
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(configStore['preview.fontSize'], 17);
  assert.equal(configStore['preview.colorTheme'], 'nord');
  assert.equal(configStore['preview.layoutStyle'], 'compact');
  assert.equal(configStore['preview.contentWidth'], 1200);
  assert.equal(configStore['preview.outlineWidth'], 360);
  assert.equal(configStore.language, 'zh-TW');
  assert.equal(contexts['chatExplorer.lang'], 'zh-TW');
  assert.equal(treeViews['chatExplorer.tree'].title, '對話');
  assert.equal(treeViews['chatExplorer.search'].title, '搜尋結果');
  assert.equal(treeViews['chatExplorer.trash'].title, '垃圾桶');
  assert.equal(treeProvider.getTreeItem(rootNode).description.startsWith('1 個'), true);

  const latestSettingsMsg = [...posted].reverse().find((p) => p.type === 'settings');
  assert.equal(latestSettingsMsg.strings.copyCommand, '複製執行指令');
  assert.equal(latestSettingsMsg.settings.colorTheme, 'nord');
  assert.ok(posted.some((p) => p.type === 'replaceEntries'), '切換語言後應重新推送已翻譯的對話段落');

  // 再次點擊複製執行指令，應套用新的自訂範本與中文狀態列訊息
  receive({ type: 'action', action: 'copyCommand' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(log.at(-1).text, `cd ${expectedFolder} && claude --model Opus5.5 --effort high --resume ${conv.id}`);
  assert.equal(statusMsgs.at(-1), '已複製執行指令');

  // 4. 重設為預設值時保留使用者已選的語言，其餘外觀與指令還原預設
  receive({ type: 'updateSetting', key: 'reset', value: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(configStore.language, 'zh-TW');
  assert.equal(configStore['preview.fontSize'], undefined);
  assert.equal(configStore.copyCommandTemplate, undefined);

  // 5. 從 VS Code 設定檔直接變更也能推送到預覽
  configStore.language = 'en';
  onConfigChange({ affectsConfiguration: (s) => s === 'chatExplorer' || s === 'chatExplorer.language' });
  assert.equal(getLanguage(), 'en');
});

test('設定持久化：即使 config.update 拋錯（如剛裝 VSIX 未重載或設定檔唯讀），設定仍能保存並在重啟後還原', async (t) => {
  setLanguage('en');
  const m = machine(temp(t));
  m.chat('', 1, 'Persist check');

  const prevEnv = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = m.cfg;
  const globalStoreData = {};
  const store = (init) => ({ get: (k, d) => (k in init ? init[k] : d), update: async (k, v) => { init[k] = v; } });

  let canWriteConfig = false;
  const configValues = {};
  const commands = new Map();
  let webHtml = '';
  let receive;
  const posted = [];
  const event = () => ({ dispose() {} });
  class EventEmitter { constructor() { this.event = event; } fire() {} }

  const api = {
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ViewColumn: { Active: 1 },
    ProgressLocation: { Notification: 15 },
    ThemeIcon: class {},
    ThemeColor: class {},
    TreeItem: class { constructor(label) { this.label = label; } },
    DataTransferItem: class {},
    EventEmitter,
    MarkdownString: class { appendText() { return this; } appendMarkdown() { return this; } get value() { return ''; } },
    Uri: { file: (f) => ({ fsPath: f }), joinPath: (b, ...p) => ({ fsPath: path.join(b.fsPath, ...p) }) },
    env: { clipboard: { writeText: async () => {} } },
    commands: {
      registerCommand: (n, fn) => { commands.set(n, fn); return { dispose() {} }; },
      executeCommand: async (n, ...a) => (n === 'markdown.api.render' ? `<p>${a[0]}</p>` : commands.has(n) ? commands.get(n)(...a) : undefined),
    },
    window: {
      createTreeView: () => ({ visible: true, selection: [], reveal: async () => {}, onDidChangeVisibility: event, dispose() {} }),
      createWebviewPanel: () => ({
        title: '',
        webview: {
          cspSource: 'vscode-resource:',
          asWebviewUri: (u) => u.fsPath,
          postMessage: (msg) => posted.push(msg),
          onDidReceiveMessage: (fn) => { receive = fn; },
          set html(v) { webHtml = v; },
          get html() { return webHtml; },
        },
        onDidDispose: event,
        reveal() {},
        dispose() {},
      }),
      createTerminal: () => ({ show() {}, sendText() {} }),
      withProgress: (_, fn) => fn({ report() {} }, { onCancellationRequested: event }),
      onDidChangeWindowState: event,
      onDidCloseTerminal: event,
      setStatusBarMessage() {},
      showWarningMessage: async () => undefined,
      showInformationMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
      showOpenDialog: async () => undefined,
      showSaveDialog: async () => undefined,
    },
    workspace: {
      getConfiguration: () => ({
        get: (k) => configValues[k],
        inspect: (k) => ({ defaultValue: undefined, globalValue: configValues[k], workspaceValue: undefined, workspaceFolderValue: undefined }),
        update: async (k, v) => {
          if (!canWriteConfig) throw new Error(`Unable to write to User Settings because chatExplorer.${k} is not a registered configuration.`);
          if (v === undefined) delete configValues[k];
          else configValues[k] = v;
        },
      }),
      onDidChangeConfiguration: () => ({ dispose() {} }),
      workspaceFolders: [],
    },
  };

  const origLoad = Module._load;
  Module._load = (name, ...a) => (name === 'vscode' ? api : origLoad(name, ...a));
  t.after(() => {
    Module._load = origLoad;
    if (prevEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevEnv;
    setLanguage('en');
  });

  const boot = async () => {
    for (const k of Object.keys(require.cache)) if (/[\\/]src[\\/](extension|tree|preview)\.js$/.test(k)) delete require.cache[k];
    const ext = require('../src/extension');
    const ctx = { subscriptions: [], extensionUri: { fsPath: '/ext' }, workspaceState: store({ root: m.root }), globalState: store(globalStoreData) };
    ext.activate(ctx);
    await commands.get('chatExplorer.refresh')();
    return ext;
  };

  // 第一次啟動：config.update 全部拋錯
  const ext1 = await boot();
  const [conv] = await m.provider.scan([m.root]);
  await commands.get('chatExplorer.open')({ type: 'conv', conv });
  receive({ type: 'ready' });
  await new Promise((r) => setTimeout(r, 20));

  receive({ type: 'updateSetting', key: 'colorTheme', value: 'claude-dark' });
  receive({ type: 'updateSetting', key: 'fontSize', value: 19 });
  receive({ type: 'updateSetting', key: 'outlineWidth', value: 400 });
  receive({ type: 'updateSetting', key: 'language', value: 'zh-TW' });
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(getLanguage(), 'zh-TW');
  assert.equal(globalStoreData.uiSettings['preview.colorTheme'], 'claude-dark');
  assert.equal(globalStoreData.uiSettings['preview.fontSize'], 19);
  assert.equal(globalStoreData.uiSettings['preview.outlineWidth'], 400);
  ext1.deactivate();

  // 第二次啟動（模擬重開視窗後 schema 已註冊）：先前保存的設定應完整還原，並自動補寫入 settings.json
  canWriteConfig = true;
  posted.length = 0;
  const ext2 = await boot();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(getLanguage(), 'zh-TW');
  assert.equal(configValues['preview.colorTheme'], 'claude-dark');
  assert.equal(configValues['preview.fontSize'], 19);
  assert.equal(configValues['preview.outlineWidth'], 400);
  assert.equal(configValues.language, 'zh-TW');

  await commands.get('chatExplorer.open')({ type: 'conv', conv });
  assert.match(webHtml, /<html lang="zh-Hant" data-theme="claude-dark"/);
  ext2.deactivate();
});

test('package.json 多語系鍵值與動態雙語指令／選單皆成對完整存在', () => {
  const root = path.join(__dirname, '..');
  const pkgText = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
  const pkg = JSON.parse(pkgText);
  const nlsEn = JSON.parse(fs.readFileSync(path.join(root, 'package.nls.json'), 'utf8'));
  const nlsTw = JSON.parse(fs.readFileSync(path.join(root, 'package.nls.zh-tw.json'), 'utf8'));
  const nlsCn = JSON.parse(fs.readFileSync(path.join(root, 'package.nls.zh-cn.json'), 'utf8'));

  const keys = [...pkgText.matchAll(/"%([^%]+)%"/g)].map((m) => m[1]);
  assert.ok(keys.length >= 25);
  for (const k of keys) {
    assert.ok(typeof nlsEn[k] === 'string' && nlsEn[k].length > 0, `package.nls.json 缺少 ${k}`);
    assert.ok(typeof nlsTw[k] === 'string' && nlsTw[k].length > 0, `package.nls.zh-tw.json 缺少 ${k}`);
    assert.ok(typeof nlsCn[k] === 'string' && nlsCn[k].length > 0, `package.nls.zh-cn.json 缺少 ${k}`);
  }

  // 每個英文指令都有對應的 chatExplorer.zh.* 中文指令，且所有選單皆成對切換
  const cmdIds = new Set(pkg.contributes.commands.map((c) => c.command));
  const enCmds = [...cmdIds].filter((c) => !c.startsWith('chatExplorer.zh.'));
  assert.equal(enCmds.length, 29);
  for (const c of enCmds) {
    const zh = c.replace('chatExplorer.', 'chatExplorer.zh.');
    assert.ok(cmdIds.has(zh), `缺少中文指令 ${zh}`);
  }
  for (const section of ['commandPalette', 'view/title', 'view/item/context']) {
    const items = pkg.contributes.menus[section];
    const enItems = items.filter((i) => !i.command.startsWith('chatExplorer.zh.'));
    const zhItems = items.filter((i) => i.command.startsWith('chatExplorer.zh.'));
    assert.equal(enItems.length, zhItems.length, `${section} 中英文選單數量不一致`);
  }

  // webStrings 中英文結構鍵值一致
  assert.deepEqual(Object.keys(webStrings('en')).sort(), Object.keys(webStrings('zh-TW')).sort());
});
