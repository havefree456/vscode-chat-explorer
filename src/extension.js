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

const STARTING_MS = 10000;

const setContext = (key, value) => vscode.commands.executeCommand('setContext', `chatExplorer.${key}`, value);
const short = (s) => (s.length > 40 ? `${s.slice(0, 40)}…` : s);
const describe = (convs) => (convs.length === 1 ? `「${short(convs[0].title)}」` : ` ${convs.length} 個對話`);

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

    this.tree = new ChatTree((nodes, folder) => this.dropped(nodes, folder));
    this.trash = new TrashTree();
    this.results = new SearchTree();
    this.view = vscode.window.createTreeView('chatExplorer.tree', {
      treeDataProvider: this.tree, dragAndDropController: this.tree, canSelectMany: true, showCollapseAll: true,
    });
    this.trashView = vscode.window.createTreeView('chatExplorer.trash', { treeDataProvider: this.trash, canSelectMany: true });
    this.searchView = vscode.window.createTreeView('chatExplorer.search', { treeDataProvider: this.results, canSelectMany: true, showCollapseAll: true });
    this.preview = new Preview(context.extensionUri, (action, conv) => this.previewAction(action, conv));
    this.loadProviders();
    setContext('hasRoot', !!this.root);

    const auto = () => { if (this.view.visible && Date.now() - this.lastRefresh > 3000) this.refresh(); };
    context.subscriptions.push(
      this.view, this.trashView, this.searchView,
      this.view.onDidChangeVisibility(auto),
      this.trashView.onDidChangeVisibility(() => { if (this.trashView.visible) this.refreshTrash(); }),
      vscode.window.onDidChangeWindowState((s) => { if (s.focused) auto(); }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('chatExplorer')) { this.loadProviders(); this.refresh(); }
      }),
      vscode.window.onDidCloseTerminal((t) => { for (const [k, v] of this.terminals) if (v.terminal === t) this.terminals.delete(k); }),
    );
    this.registerCommands();
    this.refresh();
  }

  loadProviders() {
    const config = vscode.workspace.getConfiguration('chatExplorer');
    this.providers = new Map(createProviders((k) => config.get(k)).map((p) => [p.id, p]));
    this.trashLoaded = false;
  }

  provider(x) {
    return this.providers.get(x.provider);
  }

  registerCommands() {
    const on = (name, fn) => this.context.subscriptions.push(vscode.commands.registerCommand(`chatExplorer.${name}`, async (...args) => {
      try {
        return await fn(...args);
      } catch (e) {
        vscode.window.showErrorMessage(e.message);
      }
    }));
    // 從選單觸發時會收到（點選的節點, 全部選取的節點）；從快捷鍵觸發時沒有參數，改用目前選取
    const nodes = (node, all) => (Array.isArray(all) && all.length ? all : node ? [node] : this.view.selection);
    const convs = (node, all) => nodes(node, all).filter((n) => n.type === 'conv').map((n) => n.conv);
    const each = (name, fn) => on(name, (node, all) => { const c = convs(node, all); return c.length ? fn(c) : undefined; });
    const single = (name, fn) => on(name, (node) => { const c = convs(node); return c.length ? fn(c[0]) : undefined; });
    const folderOf = (node) => { const n = node || this.view.selection[0]; return !n || n.type === 'notice' ? this.tree.top : n.type === 'conv' ? n.parent : n; };
    const entries = (node, all) => (Array.isArray(all) && all.length ? all : node ? [node] : this.trashView.selection);

    on('selectRoot', () => this.selectRoot());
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
      await vscode.env.clipboard.writeText(this.provider(c).portableCommand(c));
      vscode.window.setStatusBarMessage('已複製接續指令', 3000);
    });
    single('openRaw', (c) => vscode.commands.executeCommand('vscode.open', vscode.Uri.file(c.file)));
    on('restore', (node, all) => this.restore(entries(node, all)));
    on('purge', (node, all) => this.purge(entries(node, all)));
    on('emptyTrash', () => this.purge(this.trash.entries));
  }

  previewAction(action, conv) {
    if (!['resume', 'moveTo', 'copyTo', 'rename', 'export', 'delete'].includes(action)) return;
    // 對話狀態可能在預覽開啟後改變，優先使用樹上最新的資料
    const node = this.tree.index.get(keyOf(conv)) || { type: 'conv', key: keyOf(conv), conv };
    vscode.commands.executeCommand(`chatExplorer.${action}`, node);
  }

  // ---- 根目錄與重新整理 ----------------------------------------------------

  async selectRoot() {
    const known = [
      ...(vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === 'file').map((f) => ({ path: f.uri.fsPath, note: '目前的工作區' })),
      ...this.context.globalState.get('recentRoots', []).map((p) => ({ path: p, note: '最近使用' })),
    ];
    const root = await this.pickFolder('選擇根目錄', '選擇或輸入資料夾路徑，會列出它底下所有的對話', known, this.root);
    if (root) await this.setRoot(root);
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
    })().catch((e) => { vscode.window.showErrorMessage(`無法讀取對話清單：${e.message}`); }).finally(() => {
      this.refreshing = null;
      this.lastRefresh = Date.now();
    });
    return this.refreshing;
  }

  async scan() {
    const trashJob = this.trashView.visible || !this.trashLoaded ? this.refreshTrash() : null;
    const root = this.root;
    if (!root) {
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
    this.view.message = !available.length
      ? `找不到對話資料夾：${[...this.providers.values()].map((p) => p.projects).join('、')}。如果 Claude Code 使用其他設定目錄，請在設定 chatExplorer.claude.configDir 中指定。`
      : convs.length ? undefined : '這個根目錄底下沒有對話。';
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
    this.trashView.description = entries.length ? `${entries.length} 個 · ${fileSize(entries.reduce((a, e) => a + e.bytes, 0))}` : '';
    this.trashLoaded = true;
  }

  // ---- 選擇資料夾 ----------------------------------------------------------

  /** 從清單挑選、直接輸入路徑，或用系統對話框瀏覽。回傳存在的資料夾路徑。 */
  async pickFolder(title, placeholder, known, start) {
    const seen = new Set();
    const items = known.filter((k) => !seen.has(k.path) && seen.add(k.path))
      .map((k) => ({ label: k.label || path.basename(k.path) || k.path, description: k.note, detail: k.path, path: k.path }));
    const browse = { label: '$(folder-opened) 瀏覽…', alwaysShow: true, browse: true };
    const picked = await new Promise((resolve) => {
      const qp = vscode.window.createQuickPick();
      Object.assign(qp, { title, placeholder, matchOnDetail: true, matchOnDescription: true, items: [browse, ...items] });
      qp.onDidChangeValue((v) => {
        const p = v.trim().replace(/^~(?=$|[\\/])/, os.homedir());
        const typed = path.isAbsolute(p) ? [{ label: `$(arrow-right) ${p}`, description: '使用輸入的路徑', alwaysShow: true, path: p }] : [];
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
        title, canSelectFolders: true, canSelectFiles: false, openLabel: '選擇',
        defaultUri: start ? vscode.Uri.file(start) : undefined,
      });
      if (!uris || !uris.length) return undefined;
      result = uris[0].fsPath;
    }
    result = path.resolve(result);
    if (!(await isDir(result))) throw new Error(`找不到資料夾：${result}`);
    return result;
  }

  // ---- 移動與複製 ----------------------------------------------------------

  async pickAndTransfer(convs, move) {
    const folders = this.tree.top
      ? [...walkFolders(this.tree.top)].filter((f) => !f.missing).map((f) => ({
        path: f.path,
        label: f.parent ? path.relative(this.tree.top.path, f.path) : f.name,
        note: f.count ? `${f.count} 個對話` : '',
      }))
      : [];
    const verb = move ? '移動' : '複製';
    const folder = await this.pickFolder(`${verb}${describe(convs)}到…`, '選擇或輸入目的地資料夾', folders, this.root);
    if (folder) await this.transfer(convs, folder, move);
  }

  async dropped(nodes, folder) {
    const convs = nodes.filter((n) => n.parent !== folder).map((n) => n.conv);
    if (!convs.length) return;
    if (folder.missing) {
      vscode.window.showErrorMessage(`資料夾已不存在：${folder.path}`);
      return;
    }
    const yes = '移動';
    const answer = await vscode.window.showWarningMessage(`要將${describe(convs)}移動到「${folder.name}」嗎？`, { modal: true, detail: folder.path }, yes);
    if (answer === yes) await this.transfer(convs, folder.path, true);
  }

  setClipboard(value) {
    this.clipboard = value;
    this.tree.cutKeys = new Set(value && value.cut ? value.convs.map(keyOf) : []);
    this.tree.redraw();
    setContext('canPaste', !!value);
    if (value) vscode.window.setStatusBarMessage(`已${value.cut ? '剪下' : '複製'}${describe(value.convs)}，選擇資料夾後貼上`, 4000);
  }

  async paste(folder) {
    if (!this.clipboard || !folder) return;
    if (folder.missing) throw new Error(`資料夾已不存在：${folder.path}`);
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
    const run = async (list, force) => {
      const unsure = [];
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `正在${verb}${describe(convs)}` }, async (progress) => {
        for (const conv of list) {
          if (list.length > 1) progress.report({ message: short(conv.title), increment: 100 / list.length });
          try {
            done.push({ conv, result: await fn(this.provider(conv), conv, force) });
          } catch (e) {
            if (e.code === 'MAYBE_LIVE') unsure.push(conv);
            else failed.push(`${short(conv.title)}」：${e.message}`);
          }
        }
      });
      return unsure;
    };
    const unsure = await run(convs, false);
    if (unsure.length) {
      const yes = `仍要${verb}`;
      const answer = await vscode.window.showWarningMessage(`無法確定${describe(unsure)}是否正在使用`, {
        modal: true,
        detail: `可能正在其他終端機或另一台主機上開啟，也可能是上次沒有正常結束。請先確認已經關閉，否則${verb}後可能遺失之後的內容。`,
      }, yes);
      if (answer === yes) await run(unsure, true);
    }
    if (failed.length === 1) vscode.window.showErrorMessage(`無法${verb}「${failed[0]}`);
    else if (failed.length) vscode.window.showErrorMessage(`${failed.length} 個對話無法${verb}：「${failed.slice(0, 3).join('；「')}${failed.length > 3 ? '…' : ''}`);
    return done;
  }

  async transfer(convs, folder, move) {
    const verb = move ? '移動' : '複製';
    const done = await this.runEach(convs, verb, (p, c, force) => (move ? p.move(c, folder, { force }) : p.copy(c, folder)));
    if (!done.length) return;
    if (move) for (const { conv, result } of done) this.followPreview(conv, result);
    await this.refresh();
    this.revealConv(done[0].result);
    const outside = this.root && relUnder(await realPath(this.root), await realPath(folder)) === null;
    const text = `已${verb}${describe(done.map((d) => d.conv))}到 ${folder}${outside ? '（在目前的根目錄之外，清單中不會顯示）' : ''}`;
    if (!move) {
      vscode.window.showInformationMessage(text);
      return;
    }
    // 不等待訊息，否則指令會一直停在執行中
    vscode.window.showInformationMessage(text, '復原').then(async (a) => {
      if (!a) return;
      const back = await this.runEach(done.map((d) => d.result), '移回', (p, c, force) =>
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
    const content = (query) => ({ label: '$(search) 搜尋對話內容', description: query, alwaysShow: true, query });
    const pick = await new Promise((resolve) => {
      const qp = vscode.window.createQuickPick();
      Object.assign(qp, {
        title: '尋找對話', placeholder: '輸入標題、資料夾或第一個問題；選最後一項可搜尋整份內容', matchOnDescription: true, matchOnDetail: true, items: [...items, content('')],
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
      title: '搜尋對話內容', value: this.query || '', placeHolder: '例如 FMA 捨入', prompt: '以空白分隔的字詞都要出現；用雙引號括住可搜尋完整片語',
    });
    const terms = parseQuery(text || '');
    if (!terms.length) return;
    if (this.searching) this.searching.abort();
    const abort = new AbortController();
    this.searching = abort;
    this.query = text;
    this.terms = terms;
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
        this.searchView.message = `正在搜尋… ${done}/${nodes.length}`;
      }
    }));
    if (abort.signal.aborted) return;
    this.results.flush();
    const found = this.results.nodes.length;
    this.searchView.message = [
      found ? `${found} 個對話符合` : `找不到包含「${terms.join('」與「')}」的對話`,
      failed && `${failed} 個對話無法讀取`,
    ].filter(Boolean).join('，');
  }

  clearSearch() {
    if (this.searching) this.searching.abort();
    this.results.clear();
    return setContext('hasSearch', false);
  }

  /** 調整 Claude Code 自動清除對話的期限。 */
  async setRetention() {
    const p = await this.pickProvider([...this.providers.values()], '要設定哪個工具的保留期限？');
    if (!p) return;
    const now = await p.retention();
    if (now.source === 'managed') {
      vscode.window.showWarningMessage(`保留期限由系統管理者設定為 ${now.days} 天（${now.file}），無法在這裡更改。要保留的對話可以先打包備份。`);
      return;
    }
    const custom = { label: '自訂天數…', days: 0 };
    const pick = await vscode.window.showQuickPick([
      { label: '90 天', days: 90 }, { label: '1 年', description: '365 天', days: 365 }, { label: '10 年', description: '3650 天，幾乎等於不清除', days: 3650 }, custom,
    ], {
      title: '設定對話保留期限',
      placeHolder: now.source === 'invalid' ? '目前的設定無效，Claude Code 已暫停清除；設定後會恢復' : `目前超過 ${now.days} 天沒有更新的對話會被自動刪除`,
    });
    if (!pick) return;
    let { days } = pick;
    if (pick === custom) {
      const v = await vscode.window.showInputBox({
        title: '保留天數', value: String(now.days), validateInput: (x) => (/^[1-9]\d{0,5}$/.test(x.trim()) ? undefined : '請輸入 1 以上的整數'),
      });
      if (v === undefined) return;
      days = Number(v);
    }
    // 期限適用於所有資料夾，所以要計算全部的對話，不能只看目前的根目錄。
    // 縮短期限，或讓暫停中的清除恢復，都會刪掉原本留得住的對話，先說明影響
    const expired = await p.countOlderThan(days);
    if (expired && (now.source === 'invalid' || days < now.days)) {
      const yes = '仍要設定';
      const a = await vscode.window.showWarningMessage(`設為 ${days} 天後，${expired} 個對話會被刪除`, {
        modal: true,
        detail: `${now.source === 'invalid' ? '目前的設定無效，Claude Code 已暫停清除，設定後會恢復。' : ''}所有資料夾中超過 ${days} 天沒有更新的對話，會在 Claude Code 下次清理時直接刪除，無法從垃圾桶還原。`,
      }, yes);
      if (a !== yes) return;
    }
    await p.setRetention(days);
    await this.refresh();
    vscode.window.showInformationMessage(`保留期限已設為 ${days} 天，適用於所有資料夾的對話。${expired ? `有 ${expired} 個對話已超過這個期限，仍會被清除。` : ''}已經開著的 Claude Code 請重新啟動，以確保套用。`);
  }

  async rename(conv) {
    const title = await vscode.window.showInputBox({
      title: '重新命名對話', value: conv.title, validateInput: (v) => (v.trim() ? undefined : '請輸入標題'),
    });
    if (title === undefined || title.trim() === conv.title) return;
    const done = await this.runEach([conv], '重新命名', (p, c, force) => p.rename(c, title.trim(), { force }));
    if (!done.length) return;
    this.followPreview(conv, { ...conv, title: title.trim() });
    await this.refresh();
  }

  async remove(convs) {
    const yes = '移到垃圾桶';
    const detail = convs.length > 1 ? `${convs.slice(0, 5).map((c) => short(c.title)).join('\n')}${convs.length > 5 ? '\n…' : ''}\n\n可以從垃圾桶還原。` : '可以從垃圾桶還原。';
    if (await vscode.window.showWarningMessage(`要刪除${describe(convs)}嗎？`, { modal: true, detail }, yes) !== yes) return;
    const done = await this.runEach(convs, '刪除', (p, c, force) => p.trash(c, { force }));
    if (!done.length) return;
    for (const { conv } of done) this.preview.close(conv);
    this.trashLoaded = false;
    await this.refresh();
    vscode.window.showInformationMessage(`已將${describe(done.map((d) => d.conv))}移到垃圾桶`, '復原').then((a) => {
      if (a) return this.restore(done.map((d) => d.result));
    });
  }

  async restore(entries) {
    if (!entries.length) return;
    const done = await this.runEach(entries, '還原', (p, e) => p.restore(e));
    this.trashLoaded = false;
    await this.refresh();
    if (done.length) vscode.window.showInformationMessage(`已還原${describe(done.map((d) => d.conv))}`);
  }

  async purge(entries) {
    if (!entries.length) return;
    const yes = '永久刪除';
    if (await vscode.window.showWarningMessage(`要永久刪除${describe(entries)}嗎？`, { modal: true, detail: '刪除後無法復原。' }, yes) !== yes) return;
    await this.runEach(entries, '永久刪除', (p, e) => p.purge(e));
    await this.refreshTrash();
  }

  async resume(conv) {
    if (!(await isDir(conv.folder))) {
      const pick = '移動到…';
      const a = await vscode.window.showErrorMessage(`資料夾已不存在，無法繼續對話：${conv.folder}。請先把對話移動到現有的資料夾。`, pick);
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
      const show = '切換到終端機';
      const again = '重新開啟';
      const a = await vscode.window.showInformationMessage('這個對話先前開啟的終端機還在', { modal: true, detail: 'Claude Code 還在裡面執行時請切換過去；已經結束的話可以重新開啟。' }, show, again);
      if (a === show) return own.terminal.show();
      if (a !== again) return;
    }
    if (state !== 'idle') {
      const yes = '仍要開啟';
      const show = '切換到終端機';
      const a = await vscode.window.showWarningMessage(state === 'live' ? '這個對話已在另一個終端機中開啟' : '無法確定這個對話是否正在使用', {
        modal: true,
        detail: `${state === 'live' ? '' : '可能正在其他終端機或另一台主機上開啟，也可能是上次沒有正常結束。'}同時接續同一個對話，兩邊的內容會分岔，之後只接得到其中一邊。`,
      }, ...(own ? [show] : []), yes);
      if (a === show) return own.terminal.show();
      if (a !== yes) return;
    }
    this.terminals.set(conv.id, { terminal: this.terminal(p, short(conv.title), conv.folder, p.resumeCommand(conv)), since: Date.now() });
  }

  async newChat(folder) {
    if (!folder) return;
    if (!(await isDir(folder.path))) throw new Error(`資料夾已不存在：${folder.path}`);
    const p = await this.pickProvider([...this.providers.values()], '使用哪個工具開新對話？');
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
    if (!convs.length) throw new Error('沒有對話可以打包。');
    const p = await this.pickProvider([...this.providers.values()].filter((x) => convs.some((c) => c.provider === x.id)), '要打包哪個工具的對話？');
    if (!p) return;
    const mine = convs.filter((c) => c.provider === p.id);
    let keepFolders = false;
    if (chosen && new Set(mine.map((c) => c.folder)).size === 1) {
      // 選取的對話都在同一個資料夾：沒有結構可言，不必詢問，並以該資料夾作為根目錄
      forms = [mine[0].folder];
    } else {
      const memory = chosen ? '' : '包含專案記憶。';
      const layout = await vscode.window.showQuickPick([
        { label: '不保留資料夾結構', description: '預設', detail: `解開時，所有對話放進同一個資料夾。${memory && '不含專案記憶。'}`, keepFolders: false },
        { label: '保留資料夾結構', detail: `解開時，對話依原本的子資料夾放回。${memory}`, keepFolders: true },
      ], { title: `打包${describe(mine)}`, placeHolder: '是否保留資料夾結構？' });
      if (!layout) return;
      ({ keepFolders } = layout);
    }
    const dir = (await isDir(this.root)) ? this.root : os.homedir();
    const uri = await vscode.window.showSaveDialog({
      title: `打包${describe(mine)}`, saveLabel: '打包', defaultUri: vscode.Uri.file(path.join(dir, p.archiveName())), filters: { 打包檔: ['gz'] },
    });
    if (!uri) return;
    const abort = new AbortController();
    let result;
    try {
      result = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification, cancellable: true, title: `正在打包${describe(mine)}`,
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
      throw new Error(`打包失敗：${e.message}`);
    }
    const live = mine.filter((c) => c.state === 'live').length;
    vscode.window.showInformationMessage(
      `已打包 ${result.conversations} 個對話（${fileSize(result.size)}）到 ${uri.fsPath}。${live ? `其中 ${live} 個正在使用，只包含到目前為止的內容。` : ''}檔案含有完整的對話內容，請妥善保管。${result.memoryOnly ? `另外收入了 ${result.memoryOnly} 個已沒有對話的資料夾的專案記憶。` : ''}`,
    );
  }

  /** 解開打包檔，把裡面的對話放進選擇的資料夾。 */
  async unpack() {
    const p = await this.pickProvider([...this.providers.values()], '這是哪個工具的打包檔？');
    if (!p) return;
    const uris = await vscode.window.showOpenDialog({
      title: '解開對話打包檔', openLabel: '解開', canSelectMany: false, filters: { 打包檔: ['gz', 'tgz'] },
      defaultUri: this.root ? vscode.Uri.file(this.root) : undefined,
    });
    if (!uris || !uris.length) return;
    const abort = new AbortController();
    let pkg;
    try {
      pkg = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification, cancellable: true, title: '正在讀取並檢查打包檔',
      }, (progress, token) => {
        token.onCancellationRequested(() => abort.abort());
        return p.openPackage(uris[0].fsPath, { signal: abort.signal, onProgress: percentTo(progress) });
      });
    } catch (e) {
      if (abort.signal.aborted) return;
      throw new Error(`無法解開：${e.message}`);
    }
    try {
      await this.importPackage(pkg);
    } finally {
      await pkg.dispose();
    }
  }

  async importPackage(pkg) {
    const { info } = pkg;
    const count = ` ${info.conversations} 個對話`;
    const known = [];
    if (this.root) known.push({ path: this.root, note: '目前的根目錄' });
    if (info.root && await isDir(info.root)) known.push({ path: info.root, note: '打包時的根目錄' });
    if (this.tree.top) for (const f of walkFolders(this.tree.top)) if (f.parent && !f.missing) known.push({ path: f.path, label: path.relative(this.tree.top.path, f.path) });
    const folder = await this.pickFolder(`把${count}解開到…`, info.keepFolders ? '選擇對應原本根目錄的資料夾，對話會依原本的子資料夾放回' : '所有對話都會放進選擇的資料夾', known, this.root);
    if (!folder) return;

    const plan = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: '正在比對現有的對話' }, () => pkg.plan(folder));
    if (plan.same === info.conversations && !plan.fill) {
      vscode.window.showInformationMessage(`這${count}都已經在 ${folder}，不需要解開。`);
      return;
    }
    if (plan.blocked.length === info.conversations) throw new Error(`無法解開到 ${plan.blocked[0].folder}：${plan.blocked[0].reason}`);
    const lines = [
      `來源：${[info.user, info.host].filter(Boolean).join('@')} 的 ${info.root}${info.createdAt ? `，${dateTime(info.createdAt)} 打包` : ''}`,
      `解開後約 ${fileSize(info.bytes)}`,
      '',
      plan.create && `新增 ${plan.create} 個`,
      plan.update && `更新 ${plan.update} 個（打包檔的內容比較新）`,
      plan.same && `已是最新 ${plan.same} 個，不會變更`,
      plan.same && plan.fill && `補上缺少的附屬資料 ${plan.fill} 項（工具輸出、專案記憶、輸入歷史等）`,
      plan.clash && `重複 ${plan.clash} 個：這台機器上已有相同的對話，但內容不同、位於其他資料夾或正在使用`,
      plan.blocked.length && `\n有 ${plan.blocked.length} 個無法解開，因為路徑太長：${plan.blocked[0].folder}\n請先在該資料夾用 claude 送出一則訊息，再解開一次`,
      plan.missing.length && `\n有 ${plan.missing.length} 個子資料夾不存在，其中的對話要等資料夾建立後才能繼續，例如 ${plan.missing[0]}`,
    ].filter((l) => l !== 0 && l !== false && l !== undefined);
    const go = '解開';
    const skip = '略過重複的';
    const both = '重複的另存副本';
    const fresh = plan.create + plan.update + (plan.same ? plan.fill : 0);
    const buttons = plan.clash ? [...(fresh ? [skip] : []), both] : [go];
    const answer = await vscode.window.showInformationMessage(`要把${count}解開到「${path.basename(folder) || folder}」嗎？`, { modal: true, detail: lines.join('\n') }, ...buttons);
    if (!answer) return;

    let r;
    try {
      r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: '正在解開對話' }, (progress) =>
        pkg.apply({ copyClashes: answer === both, onProgress: percentTo(progress) }));
    } catch (e) {
      throw new Error(`解開到一半失敗：${e.message}。已經解開的對話會保留，排除問題後可以重新執行。`);
    } finally {
      if (this.root) await this.refresh();
    }
    if (!this.root) await this.setRoot(folder);
    const node = r.files.map((f) => this.tree.index.get(keyOf({ provider: pkg.provider.id, file: f }))).find(Boolean);
    if (node) this.revealConv(node.conv);
    const parts = [r.created && `新增 ${r.created} 個`, r.updated && `更新 ${r.updated} 個`, r.copied && `另存副本 ${r.copied} 個`, r.skipped && `略過 ${r.skipped} 個`, r.same && r.filled && `補上附屬資料 ${r.filled} 項`].filter(Boolean);
    const notes = [
      r.changed && `有 ${r.changed} 個對話在確認期間有新內容或正在使用，沒有覆寫，已改為${answer === both ? '另存副本' : '略過'}。`,
      r.blocked && `${r.blocked} 個對話因路徑太長而沒有解開。`,
      r.keptMemory && `${r.keptMemory} 個專案記憶檔與現有的不同，已保留現有的。`,
      r.refreshed && `其中 ${r.refreshed} 個很久沒更新，已更新時間以免被 Claude Code 自動清除。`,
    ].filter(Boolean);
    vscode.window.showInformationMessage(`已解開到 ${folder}：${parts.join('、') || '沒有需要寫入的內容'}。${notes.join('')}`);
  }

  terminal(provider, name, cwd, command) {
    const t = vscode.window.createTerminal({ name, cwd, env: provider.env, iconPath: new vscode.ThemeIcon('comment-discussion') });
    t.show();
    t.sendText(command);
    return t;
  }

  async export(conv) {
    const name = `${conv.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 80).trim() || conv.id}.md`;
    const uri = await vscode.window.showSaveDialog({
      title: '匯出對話', defaultUri: vscode.Uri.file(path.join((await isDir(conv.folder)) ? conv.folder : os.homedir(), name)), filters: { Markdown: ['md'] },
    });
    if (!uri) return;
    const data = await this.provider(conv).read(conv, { limit: Infinity });
    await vscode.workspace.fs.writeFile(uri, Buffer.from(toMarkdown(conv, data), 'utf8'));
    vscode.window.showInformationMessage(`已匯出到 ${uri.fsPath}`, '開啟').then((a) => {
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
