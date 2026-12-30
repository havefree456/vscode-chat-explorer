'use strict';

const vscode = require('vscode');
const os = require('os');
const path = require('path');
const { isDir, realPath, relUnder, samePath, mapLimit } = require('./fsx');
const { keyOf, walkFolders, relativeTime, dateTime, fileSize } = require('./model');
const { createProviders } = require('./providers');
const { parseQuery } = require('./search');
const { ChatTree, SearchTree, TrashTree } = require('./tree');
const { Preview } = require('./preview');
const { toMarkdown } = require('./markdown');
const { setLanguage, t } = require('./i18n');
const { SETTING_KEYS, normalizeSettings, formatCopyCommand } = require('./settings');

const STARTING_MS = 10000;

const setContext = (key, value) => vscode.commands.executeCommand('setContext', `chatExplorer.${key}`, value);
const short = (s) => (s.length > 40 ? `${s.slice(0, 40)}…` : s);
const describe = (convs) => (convs.length === 1 ? t('quoteTitle', { s: short(convs[0].title) }) : t('countConvs', { n: convs.length }));

/** 把 0～1 的進度轉成 VSCode 的進度回報。 */
function percentTo(progress) {
  let shown = 0;
  return (ratio) => {
    const percent = Math.floor(ratio * 100);
    if (percent > shown) { progress.report({ increment: percent - shown, message: `${percent}%` }); shown = percent; }
  };
}

class App {
  constructor(context) {
    this.context = context;
    this.root = context.workspaceState.get('root') || context.globalState.get('lastRoot') || null;
    this.clipboard = null; // { cut: boolean, convs }
    this.terminals = new Map();
    this.lastRefresh = 0;
    this.trashLoaded = false;
    this.scanStatus = null; // { missingDirs: string[] | null, empty: boolean }
    this.searchStatus = null; // { found: number, terms: string[], failed: number }
    this.uiSettings = { ...context.globalState.get('uiSettings', {}) };
    this.syncedConfig = { ...context.globalState.get('syncedConfig', {}) };
    this.savingCount = 0;
    this.saveChain = Promise.resolve();

    this.tree = new ChatTree(context.extensionUri, (nodes, folder) => this.dropped(nodes, folder));
    this.trash = new TrashTree();
    this.results = new SearchTree();
    this.view = vscode.window.createTreeView('chatExplorer.tree', {
      treeDataProvider: this.tree, dragAndDropController: this.tree, canSelectMany: true, showCollapseAll: true,
    });
    this.trashView = vscode.window.createTreeView('chatExplorer.trash', { treeDataProvider: this.trash, canSelectMany: true });
    this.searchView = vscode.window.createTreeView('chatExplorer.search', { treeDataProvider: this.results, canSelectMany: true, showCollapseAll: true });
    this.preview = new Preview(
      context.extensionUri,
      (action, conv) => this.previewAction(action, conv),
      (key, value) => this.updateSetting(key, value),
    );
    this.loadSettings(true);
    setContext('hasRoot', !!this.root);

    const auto = () => { if (this.view.visible && Date.now() - this.lastRefresh > 3000) this.refresh(); };
    context.subscriptions.push(
      this.view, this.trashView, this.searchView,
      this.view.onDidChangeVisibility(auto),
      this.trashView.onDidChangeVisibility(() => { if (this.trashView.visible) this.refreshTrash(); }),
      vscode.window.onDidChangeWindowState((s) => { if (s.focused) auto(); }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration('chatExplorer')) return;
        const claudeChanged = typeof e.affectsConfiguration === 'function' && e.affectsConfiguration('chatExplorer.claude');
        if (!claudeChanged && this.savingCount > 0) return;
        this.loadSettings(claudeChanged, true);
        if (claudeChanged) this.refresh();
      }),
      vscode.window.onDidCloseTerminal((tInstance) => {
        for (const [k, v] of this.terminals) if (v.terminal === tInstance) this.terminals.delete(k);
      }),
    );
    this.registerCommands();
    this.refresh();
  }

  /**
   * 合併 VS Code settings.json 與 globalState 持久化設定：
   * - 即使剛安裝 VSIX 尚未重新載入視窗（schema 尚未註冊）或 settings.json 唯讀導致 config.update 失敗，設定仍能保存在 globalState。
   * - 若使用者直接手動編輯 settings.json，則自動採納新的外部設定並同步更新 globalState。
   */
  readEffectiveSettings(config, fromExternal = false) {
    let dirty = false;
    const hasInspect = typeof config.inspect === 'function';
    for (const cfgKey of Object.values(SETTING_KEYS)) {
      const info = hasInspect ? config.inspect(cfgKey) : null;
      const explicit = hasInspect
        ? (info && (info.workspaceFolderValue ?? info.workspaceValue ?? info.globalValue))
        : config.get(cfgKey);
      if (explicit !== undefined && (fromExternal || explicit !== this.syncedConfig[cfgKey])) {
        this.uiSettings[cfgKey] = explicit;
        this.syncedConfig[cfgKey] = explicit;
        dirty = true;
      } else if (fromExternal && explicit === undefined && this.syncedConfig[cfgKey] !== undefined) {
        delete this.uiSettings[cfgKey];
        delete this.syncedConfig[cfgKey];
        dirty = true;
      }
    }
    if (dirty) {
      this.context.globalState.update('uiSettings', { ...this.uiSettings });
      this.context.globalState.update('syncedConfig', { ...this.syncedConfig });
    }
    return normalizeSettings((k) => (this.uiSettings[k] !== undefined ? this.uiSettings[k] : config.get(k)));
  }

  loadSettings(reloadProviders = false, fromExternal = false) {
    const config = vscode.workspace.getConfiguration('chatExplorer');
    const prevLang = this.settings && this.settings.language;
    this.settings = this.readEffectiveSettings(config, fromExternal);
    setLanguage(this.settings.language);
    setContext('lang', this.settings.language);
    this.view.title = t('viewTreeTitle');
    this.searchView.title = t('viewSearchTitle');
    this.trashView.title = t('viewTrashTitle');
    if (reloadProviders || !this.providers) {
      this.providers = new Map(createProviders((k) => config.get(k)).map((p) => [p.id, p]));
      this.trashLoaded = false;
    }
    const langChanged = !!prevLang && prevLang !== this.settings.language;
    if (langChanged) {
      for (const node of this.tree.index.values()) {
        if (node.conv.untitled) node.conv.title = t('untitled');
      }
      if (this.preview.conv && this.preview.conv.untitled) {
        this.preview.conv = { ...this.preview.conv, title: t('untitled') };
      }
      this.tree.redraw();
      this.results.sync(this.tree.index);
      this.results.flush();
      if (this.trashLoaded) {
        this.trash.setData(this.trash.entries);
        this.updateTrashDescription();
      }
      this.updateTreeMessage();
      this.updateSearchMessage();
    }
    this.preview.applySettings(this.settings, langChanged);
    if (reloadProviders) this.syncSavedToConfig();
  }

  async syncConfigKey(config, cfgKey, value) {
    if (typeof config.update !== 'function') return false;
    const info = typeof config.inspect === 'function' ? config.inspect(cfgKey) : null;
    const targets = [];
    if (vscode.ConfigurationTarget) {
      if (info && info.workspaceFolderValue !== undefined) targets.push(vscode.ConfigurationTarget.WorkspaceFolder);
      if (info && info.workspaceValue !== undefined) targets.push(vscode.ConfigurationTarget.Workspace);
      targets.push(vscode.ConfigurationTarget.Global);
    } else {
      targets.push(true);
    }
    let wrote = false;
    for (const target of targets) {
      try {
        await config.update(cfgKey, value, target);
        wrote = true;
      } catch { /* schema 尚未於視窗註冊或設定檔唯讀時略過，由 globalState 確保保存 */ }
    }
    return wrote;
  }

  /** 啟動時若 globalState 有先前未寫入 settings.json 的設定，嘗試補同步至設定檔。 */
  syncSavedToConfig() {
    const entries = Object.entries(this.uiSettings).filter(([k, v]) => v !== undefined && this.syncedConfig[k] !== v);
    if (!entries.length) return;
    this.enqueueSave(async () => {
      const config = vscode.workspace.getConfiguration('chatExplorer');
      let changed = false;
      for (const [cfgKey, val] of entries) {
        if (await this.syncConfigKey(config, cfgKey, val)) {
          this.syncedConfig[cfgKey] = val;
          changed = true;
        }
      }
      if (changed) await this.context.globalState.update('syncedConfig', { ...this.syncedConfig });
    });
  }

  enqueueSave(task) {
    const run = async () => {
      this.savingCount++;
      try {
        await task();
      } finally {
        this.savingCount--;
      }
    };
    this.saveChain = this.saveChain.then(run, run);
    return this.saveChain;
  }

  updateSetting(key, value) {
    const updates = [];
    if (key === 'reset') {
      for (const [name, cfgKey] of Object.entries(SETTING_KEYS)) {
        if (name === 'language') continue;
        delete this.uiSettings[cfgKey];
        updates.push([cfgKey, undefined]);
      }
    } else if (SETTING_KEYS[key]) {
      const cfgKey = SETTING_KEYS[key];
      if (value === undefined) delete this.uiSettings[cfgKey];
      else this.uiSettings[cfgKey] = value;
      updates.push([cfgKey, value]);
    } else {
      return Promise.resolve();
    }

    // 立即於記憶體生效並更新介面，不等待磁碟寫入，也不因 config.update 失敗而中斷
    this.loadSettings(false, false);

    const snapshot = { ...this.uiSettings };
    return this.enqueueSave(async () => {
      await this.context.globalState.update('uiSettings', snapshot);
      const config = vscode.workspace.getConfiguration('chatExplorer');
      for (const [cfgKey, val] of updates) {
        if (await this.syncConfigKey(config, cfgKey, val)) {
          if (val === undefined) delete this.syncedConfig[cfgKey];
          else this.syncedConfig[cfgKey] = val;
        }
      }
      await this.context.globalState.update('syncedConfig', { ...this.syncedConfig });
    });
  }

  provider(x) {
    return this.providers.get(x.provider);
  }

  registerCommands() {
    const on = (name, fn) => {
      const handler = async (...args) => {
        try {
          return await fn(...args);
        } catch (e) {
          vscode.window.showErrorMessage(e.message);
        }
      };
      this.context.subscriptions.push(
        vscode.commands.registerCommand(`chatExplorer.${name}`, handler),
        vscode.commands.registerCommand(`chatExplorer.zh.${name}`, handler),
      );
    };
    // 從選單觸發時會收到（點選的節點, 全部選取的節點）；從快捷鍵觸發時沒有參數，改用目前選取
    const nodes = (node, all) => (Array.isArray(all) && all.length ? all : node ? [node] : this.view.selection);
    const convs = (node, all) => nodes(node, all).filter((n) => n.type === 'conv').map((n) => n.conv);
    const each = (name, fn) => on(name, (node, all) => { const c = convs(node, all); return c.length ? fn(c) : undefined; });
    const single = (name, fn) => on(name, (node) => { const c = convs(node); return c.length ? fn(c[0]) : undefined; });
    const folderOf = (node) => { const n = node || this.view.selection[0]; return !n || n.type === 'notice' ? this.tree.top : n.type === 'conv' ? n.parent : n; };
    const entries = (node, all) => (Array.isArray(all) && all.length ? all : node ? [node] : this.trashView.selection);

    on('selectRoot', () => this.selectRoot());
    on('selectLanguage', () => this.selectLanguage());
    on('refresh', () => this.refresh());
    on('find', () => this.find());
    on('search', () => this.search());
    on('clearSearch', () => this.clearSearch());
    on('openMatch', ({ match, parent }) => this.preview.show(parent.conv, this.provider(parent.conv), { index: match.index, part: match.part, terms: this.terms }));
    on('retention', () => this.setRetention());
    on('pack', () => this.pack());
    each('packSelected', (c) => this.pack({ convs: c }));
    on('packFolder', (node) => this.pack({ folder: folderOf(node) }));
    on('unpack', () => this.unpack());
    on('showAllFolders', () => this.setAllFolders(true));
    on('showChatFolders', () => this.setAllFolders(false));
    single('open', (c) => this.preview.show(c, this.provider(c)));
    single('resume', (c) => this.resume(c));
    on('newChat', (node) => this.newChat(folderOf(node)));
    each('moveTo', (c) => this.pickAndTransfer(c, true));
    each('copyTo', (c) => this.pickAndTransfer(c, false));
    each('cut', (c) => this.setClipboard({ cut: true, convs: c }));
    each('copy', (c) => this.setClipboard({ cut: false, convs: c }));
    on('paste', (node) => this.paste(folderOf(node)));
    single('rename', (c) => this.rename(c));
    each('delete', (c) => this.remove(c));
    single('export', (c) => this.export(c));
    single('copyResumeCommand', async (c) => {
      const cmd = formatCopyCommand(this.settings.copyCommandTemplate, c, this.provider(c));
      await vscode.env.clipboard.writeText(cmd);
      vscode.window.setStatusBarMessage(t('copiedResumeCmd'), 3000);
    });
    single('openRaw', (c) => vscode.commands.executeCommand('vscode.open', vscode.Uri.file(c.file)));
    on('restore', (node, all) => this.restore(entries(node, all)));
    on('purge', (node, all) => this.purge(entries(node, all)));
    on('emptyTrash', () => this.purge(this.trash.entries));
  }

  previewAction(action, conv) {
    // 對話狀態可能在預覽開啟後改變，優先使用樹上最新的資料
    const node = this.tree.index.get(keyOf(conv)) || { type: 'conv', key: keyOf(conv), conv };
    if (action === 'copyCommand') {
      vscode.commands.executeCommand('chatExplorer.copyResumeCommand', node);
      return;
    }
    if (!['resume', 'rename', 'export', 'delete'].includes(action)) return;
    vscode.commands.executeCommand(`chatExplorer.${action}`, node);
  }

  // ---- 根目錄與重新整理 ----------------------------------------------------

  async selectRoot() {
    const known = [
      ...(vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === 'file').map((f) => ({ path: f.uri.fsPath, note: t('noteCurrentWorkspace') })),
      ...this.context.globalState.get('recentRoots', []).map((p) => ({ path: p, note: t('noteRecent') })),
    ];
    const root = await this.pickFolder(t('selectRootTitle'), t('selectRootPlaceholder'), known, this.root);
    if (root) await this.setRoot(root);
  }

  async selectLanguage() {
    const pick = await vscode.window.showQuickPick([
      { label: 'English', description: this.settings.language === 'en' ? '✓' : '', lang: 'en' },
      { label: '繁體中文', description: this.settings.language === 'zh-TW' ? '✓' : '', lang: 'zh-TW' },
    ], { title: t('pickLanguageTitle') });
    if (pick && pick.lang !== this.settings.language) {
      await this.updateSetting('language', pick.lang);
    }
  }

  async setRoot(root) {
    this.root = root;
    const recent = [root, ...this.context.globalState.get('recentRoots', []).filter((p) => !samePath(p, root))].slice(0, 8);
    await this.context.workspaceState.update('root', root);
    await this.context.globalState.update('lastRoot', root);
    await this.context.globalState.update('recentRoots', recent);
    setContext('hasRoot', true);
    await this.refresh();
  }

  setAllFolders(value) {
    this.tree.allFolders = value;
    setContext('allFolders', value);
    return this.refresh();
  }

  /** 重新掃描。執行中再次呼叫時，會在這一輪結束後再掃一次，確保結果是最新的。 */
  refresh() {
    if (this.refreshing) {
      this.again = true;
      return this.refreshing;
    }
    this.refreshing = (async () => {
      do {
        this.again = false;
        await vscode.window.withProgress({ location: { viewId: 'chatExplorer.tree' } }, () => this.scan());
      } while (this.again);
    })().catch((e) => { vscode.window.showErrorMessage(t('errReadList', { msg: e.message })); }).finally(() => {
      this.refreshing = null;
      this.lastRefresh = Date.now();
    });
    return this.refreshing;
  }

  updateTreeMessage() {
    if (!this.scanStatus) return;
    if (this.scanStatus.missingDirs) {
      const sep = this.settings.language === 'zh-TW' ? '、' : ', ';
      this.view.message = t('missingProjectsMsg', { dirs: this.scanStatus.missingDirs.join(sep) });
    } else {
      this.view.message = this.scanStatus.empty ? t('noConvsInRoot') : undefined;
    }
  }

  updateTrashDescription() {
    const entries = this.trash.entries;
    this.trashView.description = entries.length
      ? t('trashSummary', { count: entries.length, size: fileSize(entries.reduce((a, e) => a + e.bytes, 0)) })
      : '';
  }

  updateSearchMessage() {
    if (!this.searchStatus) return;
    const { found, terms, failed } = this.searchStatus;
    this.searchView.message = [
      found ? t('searchFoundCount', { n: found }) : t('searchNotFound', { terms }),
      failed && t('searchReadFailed', { n: failed }),
    ].filter(Boolean).join(t('searchJoin'));
  }

  async scan() {
    const trashJob = this.trashView.visible || !this.trashLoaded ? this.refreshTrash() : null;
    const root = this.root;
    if (!root) {
      this.scanStatus = null;
      this.tree.clear();
      await trashJob;
      return;
    }
    const forms = await this.rootForms();
    const available = [];
    for (const p of this.providers.values()) if (await p.available()) available.push(p);
    const convs = (await Promise.all(available.map((p) => p.scan(forms)))).flat();
    if (root !== this.root) { await trashJob; return; } // 掃描期間換了根目錄，下一輪會重掃
    await this.tree.setData(root, forms, convs);
    this.results.sync(this.tree.index);
    this.view.description = root;
    this.scanStatus = {
      missingDirs: !available.length ? [...this.providers.values()].map((p) => p.projects) : null,
      empty: !convs.length,
    };
    this.updateTreeMessage();
    await trashJob;
    this.measure().catch(() => {}); // 只影響顯示的容量，失敗時沿用對話檔本身的大小
  }

  /** 在背景計算每個對話連同附屬檔案的容量，不拖慢清單顯示。 */
  async measure() {
    const top = this.tree.top;
    const convs = [...this.tree.index.values()].map((n) => n.conv).filter((c) => !c.measured);
    if (!convs.length) return;
    await mapLimit(convs, 4, async (c) => { c.bytes = await this.provider(c).measure(c); c.measured = true; });
    if (this.tree.top === top) this.tree.updateSizes();
  }

  /** 根目錄的不同寫法：使用者選的路徑，以及解析符號連結後的路徑。 */
  async rootForms() {
    return [...new Set([path.resolve(this.root), await realPath(this.root)])];
  }

  async refreshTrash() {
    const lists = await Promise.all([...this.providers.values()].map((p) => p.listTrash()));
    const entries = lists.flat().sort((a, b) => b.deletedAt - a.deletedAt);
    this.trash.setData(entries);
    this.updateTrashDescription();
    this.trashLoaded = true;
  }

  // ---- 選擇資料夾 ----------------------------------------------------------

  /** 從清單挑選、直接輸入路徑，或用系統對話框瀏覽。回傳存在的資料夾路徑。 */
  async pickFolder(title, placeholder, known, start) {
    const seen = new Set();
    const items = known.filter((k) => !seen.has(k.path) && seen.add(k.path))
      .map((k) => ({ label: k.label || path.basename(k.path) || k.path, description: k.note, detail: k.path, path: k.path }));
    const browse = { label: t('browseFolder'), alwaysShow: true, browse: true };
    const picked = await new Promise((resolve) => {
      const qp = vscode.window.createQuickPick();
      Object.assign(qp, { title, placeholder, matchOnDetail: true, matchOnDescription: true, items: [browse, ...items] });
      qp.onDidChangeValue((v) => {
        const p = v.trim().replace(/^~(?=$|[\\/])/, os.homedir());
        const typed = path.isAbsolute(p) ? [{ label: `$(arrow-right) ${p}`, description: t('useTypedPath'), alwaysShow: true, path: p }] : [];
        qp.items = [...typed, browse, ...items];
      });
      qp.onDidAccept(() => { resolve(qp.selectedItems[0] || qp.activeItems[0]); qp.hide(); });
      qp.onDidHide(() => { resolve(undefined); qp.dispose(); });
      qp.show();
    });
    if (!picked) return undefined;
    let result = picked.path;
    if (picked.browse) {
      const uris = await vscode.window.showOpenDialog({
        title, canSelectFolders: true, canSelectFiles: false, openLabel: t('openDialogSelect'),
        defaultUri: start ? vscode.Uri.file(start) : undefined,
      });
      if (!uris || !uris.length) return undefined;
      result = uris[0].fsPath;
    }
    result = path.resolve(result);
    if (!(await isDir(result))) throw new Error(t('errFolderNotFound', { p: result }));
    return result;
  }

  // ---- 移動與複製 ----------------------------------------------------------

  async pickAndTransfer(convs, move) {
    const folders = this.tree.top
      ? [...walkFolders(this.tree.top)].filter((f) => !f.missing).map((f) => ({
        path: f.path,
        label: f.parent ? path.relative(this.tree.top.path, f.path) : f.name,
        note: f.count ? t('folderCount', { n: f.count }) : '',
      }))
      : [];
    const verb = move ? t('verbMove') : t('verbCopy');
    const folder = await this.pickFolder(t('transferToTitle', { verb, target: describe(convs) }), t('transferPlaceholder'), folders, this.root);
    if (folder) await this.transfer(convs, folder, move);
  }

  async dropped(nodes, folder) {
    const convs = nodes.filter((n) => n.parent !== folder).map((n) => n.conv);
    if (!convs.length) return;
    if (folder.missing) {
      vscode.window.showErrorMessage(t('errFolderGone', { p: folder.path }));
      return;
    }
    const yes = t('verbMove');
    const answer = await vscode.window.showWarningMessage(
      t('confirmDropMove', { target: describe(convs), folder: folder.name }),
      { modal: true, detail: folder.path },
      yes,
    );
    if (answer === yes) await this.transfer(convs, folder.path, true);
  }

  setClipboard(value) {
    this.clipboard = value;
    this.tree.cutKeys = new Set(value && value.cut ? value.convs.map(keyOf) : []);
    this.tree.redraw();
    setContext('canPaste', !!value);
    if (value) vscode.window.setStatusBarMessage(t('clipboardStatus', { cut: value.cut, target: describe(value.convs) }), 4000);
  }

  async paste(folder) {
    if (!this.clipboard || !folder) return;
    if (folder.missing) throw new Error(t('errFolderGone', { p: folder.path }));
    const { cut, convs } = this.clipboard;
    if (cut) this.setClipboard(null);
    await this.transfer(convs, folder.path, cut);
  }

  /**
   * 逐一處理對話。無法判斷是否使用中的會集中詢問一次，失敗的彙整成一則訊息。
   * 回傳成功的 { conv, result }。
   */
  async runEach(convs, verb, fn) {
    const done = [];
    const failed = [];
    const isChinese = this.settings.language === 'zh-TW';
    const qEnd = isChinese ? '」：' : '": ';
    const joinSep = isChinese ? '；「' : '; "';
    const run = async (list, force) => {
      const unsure = [];
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('progressRunning', { verb, target: describe(convs) }) }, async (progress) => {
        for (const conv of list) {
          if (list.length > 1) progress.report({ message: short(conv.title), increment: 100 / list.length });
          try {
            done.push({ conv, result: await fn(this.provider(conv), conv, force) });
          } catch (e) {
            if (e.code === 'MAYBE_LIVE') unsure.push(conv);
            else failed.push(`${short(conv.title)}${qEnd}${e.message}`);
          }
        }
      });
      return unsure;
    };
    const unsure = await run(convs, false);
    if (unsure.length) {
      const yes = t('btnProceedAnyway', { verb });
      const answer = await vscode.window.showWarningMessage(t('warnMaybeLiveTitle', { target: describe(unsure) }), {
        modal: true,
        detail: t('warnMaybeLiveDetail', { verb }),
      }, yes);
      if (answer === yes) await run(unsure, true);
    }
    if (failed.length === 1) vscode.window.showErrorMessage(t('errSingleFailed', { verb, item: failed[0] }));
    else if (failed.length) {
      vscode.window.showErrorMessage(t('errMultiFailed', {
        count: failed.length,
        verb,
        list: failed.slice(0, 3).join(joinSep),
        more: failed.length > 3,
      }));
    }
    return done;
  }

  async transfer(convs, folder, move) {
    const verb = move ? t('verbMove') : t('verbCopy');
    const done = await this.runEach(convs, verb, (p, c, force) => (move ? p.move(c, folder, { force }) : p.copy(c, folder)));
    if (!done.length) return;
    if (move) for (const { conv, result } of done) this.followPreview(conv, result);
    await this.refresh();
    this.revealConv(done[0].result);
    const outside = this.root && relUnder(await realPath(this.root), await realPath(folder)) === null;
    const text = t('transferredInfo', {
      verb,
      target: describe(done.map((d) => d.conv)),
      folder,
      outside: outside ? t('outsideRootNote') : '',
    });
    if (!move) {
      vscode.window.showInformationMessage(text);
      return;
    }
    // 不等待訊息，否則指令會一直停在執行中
    vscode.window.showInformationMessage(text, t('btnUndo')).then(async (a) => {
      if (!a) return;
      const back = await this.runEach(done.map((d) => d.result), t('verbMoveBack'), (p, c, force) =>
        p.move(c, done.find((d) => d.result === c).conv.folder, { force }));
      for (const { conv, result } of back) this.followPreview(conv, result);
      await this.refresh();
    });
  }

  followPreview(before, after) {
    const c = this.preview.conv;
    if (c && keyOf(c) === keyOf(before)) this.preview.update(after);
  }

  revealConv(conv) {
    const node = this.tree.index.get(keyOf(conv));
    if (node && this.view.visible) this.view.reveal(node, { select: true, focus: false }).then(undefined, () => {});
  }

  // ---- 其他操作 ------------------------------------------------------------

  /** 依標題尋找對話；也可以直接轉為搜尋內容。樹狀檢視內建的篩選找不到收合資料夾裡的項目。 */
  async find() {
    const nodes = [...this.tree.index.values()].sort((a, b) => b.conv.updatedAt - a.conv.updatedAt);
    const items = nodes.map((node) => {
      const { title, firstPrompt, updatedAt } = node.conv;
      const folder = path.relative(this.tree.top.path, node.parent.path) || node.parent.name;
      const prompt = firstPrompt.replace(/\s+/g, ' ').trim().slice(0, 200);
      return { label: title, description: `${folder} · ${relativeTime(updatedAt)}`, detail: prompt === title ? undefined : prompt, node };
    });
    const content = (query) => ({ label: t('findSearchContent'), description: query, alwaysShow: true, query });
    const pick = await new Promise((resolve) => {
      const qp = vscode.window.createQuickPick();
      Object.assign(qp, {
        title: t('findTitle'), placeholder: t('findPlaceholder'), matchOnDescription: true, matchOnDetail: true, items: [...items, content('')],
      });
      qp.onDidChangeValue((v) => { qp.items = [...items, content(v.trim())]; });
      qp.onDidAccept(() => { resolve(qp.selectedItems[0] || qp.activeItems[0]); qp.hide(); });
      qp.onDidHide(() => { resolve(undefined); qp.dispose(); });
      qp.show();
    });
    if (!pick) return;
    if (!pick.node) {
      await this.search(pick.query);
      return;
    }
    this.revealConv(pick.node.conv);
    await this.preview.show(pick.node.conv, this.provider(pick.node.conv));
  }

  /** 搜尋根目錄底下所有對話的內容，結果顯示在「搜尋結果」檢視。 */
  async search(query) {
    if (!this.root) return;
    const text = query || await vscode.window.showInputBox({
      title: t('searchTitle'), value: this.query || '', placeHolder: t('searchPlaceholder'), prompt: t('searchPrompt'),
    });
    const terms = parseQuery(text || '');
    if (!terms.length) return;
    if (this.searching) this.searching.abort();
    const abort = new AbortController();
    this.searching = abort;
    this.query = text;
    this.terms = terms;
    this.searchStatus = null;
    this.results.clear();
    await setContext('hasSearch', true);
    await vscode.commands.executeCommand('chatExplorer.search.focus');
    this.searchView.description = text;
    const nodes = [...this.tree.index.values()].sort((a, b) => b.conv.updatedAt - a.conv.updatedAt);
    let done = 0;
    let failed = 0;
    let lastMsg = 0;
    await vscode.window.withProgress({ location: { viewId: 'chatExplorer.search' } }, () => mapLimit(nodes, 4, async (n) => {
      if (abort.signal.aborted) return;
      const hit = await this.provider(n.conv).search(n.conv, terms, { signal: abort.signal }).catch((e) => {
        if (!abort.signal.aborted && e.name !== 'AbortError') failed++;
        return null;
      });
      if (abort.signal.aborted) return;
      if (hit) this.results.add(n.conv, n.parent.path, hit);
      done++;
      const now = Date.now();
      if (now - lastMsg >= 80 || done === nodes.length) {
        lastMsg = now;
        this.searchView.message = t('searchingProgress', { done, total: nodes.length });
      }
    }));
    if (abort.signal.aborted) return;
    this.results.flush();
    this.searchStatus = { found: this.results.nodes.length, terms, failed };
    this.updateSearchMessage();
  }

  clearSearch() {
    if (this.searching) this.searching.abort();
    this.searchStatus = null;
    this.results.clear();
    return setContext('hasSearch', false);
  }

  /** 調整 Claude Code 自動清除對話的期限。 */
  async setRetention() {
    const p = await this.pickProvider([...this.providers.values()], t('pickRetentionProvider'));
    if (!p) return;
    const now = await p.retention();
    if (now.source === 'managed') {
      vscode.window.showWarningMessage(t('managedRetentionWarn', { days: now.days, file: now.file }));
      return;
    }
    const custom = { label: t('retCustom'), days: 0 };
    const pick = await vscode.window.showQuickPick([
      { label: t('ret90'), days: 90 },
      { label: t('ret1y'), description: t('ret1yDesc'), days: 365 },
      { label: t('ret10y'), description: t('ret10yDesc'), days: 3650 },
      custom,
    ], {
      title: t('retTitle'),
      placeHolder: now.source === 'invalid' ? t('retInvalidPlaceholder') : t('retCurrentPlaceholder', { days: now.days }),
    });
    if (!pick) return;
    let { days } = pick;
    if (pick === custom) {
      const v = await vscode.window.showInputBox({
        title: t('retInputTitle'), value: String(now.days), validateInput: (x) => (/^[1-9]\d{0,5}$/.test(x.trim()) ? undefined : t('retInputInvalid')),
      });
      if (v === undefined) return;
      days = Number(v);
    }
    // 期限適用於所有資料夾，所以要計算全部的對話，不能只看目前的根目錄。
    // 縮短期限，或讓暫停中的清除恢復，都會刪掉原本留得住的對話，先說明影響
    const expired = await p.countOlderThan(days);
    if (expired && (now.source === 'invalid' || days < now.days)) {
      const yes = t('btnSetAnyway');
      const a = await vscode.window.showWarningMessage(t('warnRetentionDeleteTitle', { days, expired }), {
        modal: true,
        detail: t('warnRetentionDeleteDetail', { prefix: now.source === 'invalid' ? t('warnRetentionInvalidPrefix') : '', days }),
      }, yes);
      if (a !== yes) return;
    }
    await p.setRetention(days);
    await this.refresh();
    vscode.window.showInformationMessage(t('infoRetentionSaved', { days, expired }));
  }

  async rename(conv) {
    const title = await vscode.window.showInputBox({
      title: t('renameTitle'), value: conv.title, validateInput: (v) => (v.trim() ? undefined : t('renameEmpty')),
    });
    if (title === undefined || title.trim() === conv.title) return;
    const done = await this.runEach([conv], t('verbRename'), (p, c, force) => p.rename(c, title.trim(), { force }));
    if (!done.length) return;
    this.followPreview(conv, { ...conv, title: title.trim() });
    await this.refresh();
  }

  async remove(convs) {
    const yes = t('btnMoveToTrash');
    const note = t('canRestoreFromTrash');
    const detail = convs.length > 1 ? `${convs.slice(0, 5).map((c) => short(c.title)).join('\n')}${convs.length > 5 ? '\n…' : ''}\n\n${note}` : note;
    if (await vscode.window.showWarningMessage(t('confirmDeleteTitle', { target: describe(convs) }), { modal: true, detail }, yes) !== yes) return;
    const done = await this.runEach(convs, t('verbDelete'), (p, c, force) => p.trash(c, { force }));
    if (!done.length) return;
    for (const { conv } of done) this.preview.close(conv);
    this.trashLoaded = false;
    await this.refresh();
    vscode.window.showInformationMessage(t('infoMovedToTrash', { target: describe(done.map((d) => d.conv)) }), t('btnUndo')).then((a) => {
      if (a) return this.restore(done.map((d) => d.result));
    });
  }

  async restore(entries) {
    if (!entries.length) return;
    const done = await this.runEach(entries, t('verbRestore'), (p, e) => p.restore(e));
    this.trashLoaded = false;
    await this.refresh();
    if (done.length) vscode.window.showInformationMessage(t('infoRestored', { target: describe(done.map((d) => d.conv)) }));
  }

  async purge(entries) {
    if (!entries.length) return;
    const yes = t('btnPurge');
    if (await vscode.window.showWarningMessage(t('confirmPurgeTitle', { target: describe(entries) }), { modal: true, detail: t('confirmPurgeDetail') }, yes) !== yes) return;
    await this.runEach(entries, t('verbPurge'), (p, e) => p.purge(e));
    await this.refreshTrash();
  }

  async resume(conv) {
    if (!(await isDir(conv.folder))) {
      const pick = t('btnMoveTo');
      const a = await vscode.window.showErrorMessage(t('errResumeMissingFolder', { p: conv.folder }), pick);
      if (a) await this.pickAndTransfer([conv], true);
      return;
    }
    const p = this.provider(conv);
    const own = this.terminals.get(conv.id);
    // 剛開啟的終端機可能還沒登記為使用中
    if (own && Date.now() - own.since < STARTING_MS) return own.terminal.show();
    // 清單上的狀態是上次掃描的結果，開啟前要重新查詢
    const state = await p.state(conv);
    if (state === 'live' && own) return own.terminal.show();
    if (state === 'idle' && own) {
      // Claude Code 停在登入或信任資料夾等畫面時，還不會登記為使用中
      const show = t('btnSwitchTerminal');
      const again = t('btnReopen');
      const a = await vscode.window.showInformationMessage(t('infoTerminalOpenTitle'), { modal: true, detail: t('infoTerminalOpenDetail') }, show, again);
      if (a === show) return own.terminal.show();
      if (a !== again) return;
    }
    if (state !== 'idle') {
      const yes = t('btnOpenAnyway');
      const show = t('btnSwitchTerminal');
      const a = await vscode.window.showWarningMessage(state === 'live' ? t('warnAlreadyOpenTitle') : t('warnUnsureOpenTitle'), {
        modal: true,
        detail: t('warnOpenDetail', { unsure: state !== 'live' }),
      }, ...(own ? [show] : []), yes);
      if (a === show) return own.terminal.show();
      if (a !== yes) return;
    }
    this.terminals.set(conv.id, { terminal: this.terminal(p, short(conv.title), conv.folder, p.resumeCommand(conv)), since: Date.now() });
  }

  async newChat(folder) {
    if (!folder) return;
    if (!(await isDir(folder.path))) throw new Error(t('errFolderGone', { p: folder.path }));
    const p = await this.pickProvider([...this.providers.values()], t('pickNewChatProvider'));
    if (p) this.terminal(p, folder.name, folder.path, p.newCommand());
  }

  /** 只有一個供應者時直接使用，不必詢問。 */
  async pickProvider(list, title) {
    if (list.length < 2) return list[0];
    const pick = await vscode.window.showQuickPick(list.map((provider) => ({ label: provider.label, provider })), { title });
    return pick && pick.provider;
  }

  /**
   * 打包成一個檔案。省略參數時打包整個根目錄；folder 只打包某個資料夾（含子資料夾），
   * convs 只打包指定的對話。
   */
  async pack({ folder, convs: chosen } = {}) {
    if (!this.root) return;
    let convs = chosen;
    let forms = await this.rootForms();
    if (!convs) {
      await this.refresh();
      const rel = folder ? path.relative(this.tree.top.path, folder.path) : '';
      forms = [...new Set(forms.map((f) => path.join(f, rel)))];
      convs = [...this.tree.index.values()].map((n) => n.conv).filter((c) => forms.some((f) => relUnder(f, c.folder) !== null));
    }
    if (!convs.length) throw new Error(t('errNothingToPack'));
    const p = await this.pickProvider([...this.providers.values()].filter((x) => convs.some((c) => c.provider === x.id)), t('pickPackProvider'));
    if (!p) return;
    const mine = convs.filter((c) => c.provider === p.id);
    let keepFolders = false;
    if (chosen && new Set(mine.map((c) => c.folder)).size === 1) {
      // 選取的對話都在同一個資料夾：沒有結構可言，不必詢問，並以該資料夾作為根目錄
      forms = [mine[0].folder];
    } else {
      const memInc = chosen ? '' : t('packMemoryIncluded');
      const memExc = chosen ? '' : t('packMemoryExcluded');
      const layout = await vscode.window.showQuickPick([
        { label: t('packFlatLabel'), description: t('packFlatDesc'), detail: t('packFlatDetail', { mem: memExc }), keepFolders: false },
        { label: t('packKeepLabel'), detail: t('packKeepDetail', { mem: memInc }), keepFolders: true },
      ], { title: t('packTitle', { target: describe(mine) }), placeHolder: t('packLayoutPlaceholder') });
      if (!layout) return;
      ({ keepFolders } = layout);
    }
    const dir = (await isDir(this.root)) ? this.root : os.homedir();
    const uri = await vscode.window.showSaveDialog({
      title: t('packTitle', { target: describe(mine) }),
      saveLabel: t('packSaveLabel'),
      defaultUri: vscode.Uri.file(path.join(dir, p.archiveName())),
      filters: { [t('archiveFilterName')]: ['gz'] },
    });
    if (!uri) return;
    const abort = new AbortController();
    let result;
    try {
      result = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification, cancellable: true, title: t('packingProgress', { target: describe(mine) }),
      }, (progress, token) => {
        token.onCancellationRequested(() => abort.abort());
        return p.pack(forms, uri.fsPath, {
          keepFolders,
          only: chosen && new Set(mine.map((c) => c.file)),
          signal: abort.signal,
          onProgress: percentTo(progress),
        });
      });
    } catch (e) {
      if (abort.signal.aborted) return;
      throw new Error(t('errPackFailed', { msg: e.message }));
    }
    const live = mine.filter((c) => c.state === 'live').length;
    vscode.window.showInformationMessage(t('infoPacked', {
      count: result.conversations,
      size: fileSize(result.size),
      dest: uri.fsPath,
      live,
      memoryOnly: result.memoryOnly,
    }));
  }

  /** 解開打包檔，把裡面的對話放進選擇的資料夾。 */
  async unpack() {
    const p = await this.pickProvider([...this.providers.values()], t('pickUnpackProvider'));
    if (!p) return;
    const uris = await vscode.window.showOpenDialog({
      title: t('unpackDialogTitle'),
      openLabel: t('unpackOpenLabel'),
      canSelectMany: false,
      filters: { [t('archiveFilterName')]: ['gz', 'tgz'] },
      defaultUri: this.root ? vscode.Uri.file(this.root) : undefined,
    });
    if (!uris || !uris.length) return;
    const abort = new AbortController();
    let pkg;
    try {
      pkg = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification, cancellable: true, title: t('unpackInspectProgress'),
      }, (progress, token) => {
        token.onCancellationRequested(() => abort.abort());
        return p.openPackage(uris[0].fsPath, { signal: abort.signal, onProgress: percentTo(progress) });
      });
    } catch (e) {
      if (abort.signal.aborted) return;
      throw new Error(t('errUnpackFailed', { msg: e.message }));
    }
    try {
      await this.importPackage(pkg);
    } finally {
      await pkg.dispose();
    }
  }

  async importPackage(pkg) {
    const { info } = pkg;
    const known = [];
    if (this.root) known.push({ path: this.root, note: t('noteCurrentRoot') });
    if (info.root && await isDir(info.root)) known.push({ path: info.root, note: t('noteArchiveRoot') });
    if (this.tree.top) for (const f of walkFolders(this.tree.top)) if (f.parent && !f.missing) known.push({ path: f.path, label: path.relative(this.tree.top.path, f.path) });
    const folder = await this.pickFolder(
      t('unpackToTitle', { count: info.conversations }),
      info.keepFolders ? t('unpackKeepPlaceholder') : t('unpackFlatPlaceholder'),
      known,
      this.root,
    );
    if (!folder) return;

    const plan = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('unpackCompareProgress') }, () => pkg.plan(folder));
    if (plan.same === info.conversations && !plan.fill) {
      vscode.window.showInformationMessage(t('infoAlreadyUnpacked', { count: info.conversations, folder }));
      return;
    }
    if (plan.blocked.length === info.conversations) throw new Error(t('errAllBlocked', { folder: plan.blocked[0].folder, reason: plan.blocked[0].reason }));
    const who = [info.user, info.host].filter(Boolean).join('@');
    const lines = [
      t('planSource', { who, root: info.root, when: info.createdAt ? dateTime(info.createdAt) : '' }),
      t('planSize', { size: fileSize(info.bytes) }),
      '',
      plan.create && t('planCreate', { n: plan.create }),
      plan.update && t('planUpdate', { n: plan.update }),
      plan.same && t('planSame', { n: plan.same }),
      plan.same && plan.fill && t('planFill', { n: plan.fill }),
      plan.clash && t('planClash', { n: plan.clash }),
      plan.blocked.length && t('planBlocked', { n: plan.blocked.length, folder: plan.blocked[0].folder }),
      plan.missing.length && t('planMissing', { n: plan.missing.length, folder: plan.missing[0] }),
    ].filter((l) => l !== 0 && l !== false && l !== undefined);
    const go = t('btnUnpack');
    const skip = t('btnSkipClashes');
    const both = t('btnCopyClashes');
    const fresh = plan.create + plan.update + (plan.same ? plan.fill : 0);
    const buttons = plan.clash ? [...(fresh ? [skip] : []), both] : [go];
    const answer = await vscode.window.showInformationMessage(
      t('confirmUnpackTitle', { count: info.conversations, folder: path.basename(folder) || folder }),
      { modal: true, detail: lines.join('\n') },
      ...buttons,
    );
    if (!answer) return;

    let r;
    try {
      r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('unpackApplyProgress') }, (progress) =>
        pkg.apply({ copyClashes: answer === both, onProgress: percentTo(progress) }));
    } catch (e) {
      throw new Error(t('errUnpackMidway', { msg: e.message }));
    } finally {
      if (this.root) await this.refresh();
    }
    if (!this.root) await this.setRoot(folder);
    const node = r.files.map((f) => this.tree.index.get(keyOf({ provider: pkg.provider.id, file: f }))).find(Boolean);
    if (node) this.revealConv(node.conv);
    const parts = [
      r.created && t('resCreated', { n: r.created }),
      r.updated && t('resUpdated', { n: r.updated }),
      r.copied && t('resCopied', { n: r.copied }),
      r.skipped && t('resSkipped', { n: r.skipped }),
      r.same && r.filled && t('resFilled', { n: r.filled }),
    ].filter(Boolean);
    const notes = [
      r.changed && t('noteChangedDuringConfirm', { n: r.changed, copied: answer === both }),
      r.blocked && t('noteBlocked', { n: r.blocked }),
      r.keptMemory && t('noteKeptMemory', { n: r.keptMemory }),
      r.refreshed && t('noteRefreshed', { n: r.refreshed }),
    ].filter(Boolean);
    vscode.window.showInformationMessage(t('infoUnpacked', {
      folder,
      summary: parts.join(t('resJoin')) || t('resNothing'),
      notes: notes.join(''),
    }));
  }

  terminal(provider, name, cwd, command) {
    const tInstance = vscode.window.createTerminal({ name, cwd, env: provider.env, iconPath: new vscode.ThemeIcon('comment-discussion') });
    tInstance.show();
    tInstance.sendText(command);
    return tInstance;
  }

  async export(conv) {
    const name = `${conv.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 80).trim() || conv.id}.md`;
    const uri = await vscode.window.showSaveDialog({
      title: t('exportTitle'),
      defaultUri: vscode.Uri.file(path.join((await isDir(conv.folder)) ? conv.folder : os.homedir(), name)),
      filters: { Markdown: ['md'] },
    });
    if (!uri) return;
    const data = await this.provider(conv).read(conv, { limit: Infinity });
    await vscode.workspace.fs.writeFile(uri, Buffer.from(toMarkdown(conv, data), 'utf8'));
    vscode.window.showInformationMessage(t('infoExported', { dest: uri.fsPath }), t('btnOpenFile')).then((a) => {
      if (a) vscode.window.showTextDocument(uri);
    });
  }
}

let app;
module.exports = {
  activate(context) {
    app = new App(context);
  },
  deactivate() {
    app = undefined;
  },
};
