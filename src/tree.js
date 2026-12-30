'use strict';
// 對話樹與垃圾桶的 TreeDataProvider。

const vscode = require('vscode');
const fsp = require('fs').promises;
const { mapLimit } = require('./fsx');
const { SOON_DAYS, daysLeft, expiresSoon, keyOf, buildTree, childFolder, sortedFolders, sumBytes, relativeTime, dateTime, fileSize } = require('./model');
const { isZh, t } = require('./i18n');

const MIME = 'application/vnd.code.tree.chatexplorer.tree';
const stateText = (state) => (state === 'live' ? t('stateLive') : state === 'maybe' ? t('stateMaybe') : '');

const { TreeItemCollapsibleState: Collapse, ThemeIcon, ThemeColor } = vscode;

const expiryText = (days) => t('expiresInDays', { n: days });

const plain = (s) => new vscode.MarkdownString().appendText(s).value;

function convItem(node, cut) {
  const c = node.conv;
  const item = new vscode.TreeItem(c.title, Collapse.None);
  item.id = `c:${node.key}`;
  item.contextValue = `conv.${c.state}`;
  const soon = expiresSoon(c);
  item.description = [soon && expiryText(daysLeft(c)), relativeTime(c.updatedAt), fileSize(c.bytes), stateText(c.state), cut && t('cutBadge')].filter(Boolean).join(' · ');
  item.iconPath = c.state === 'live'
    ? new ThemeIcon('comment-discussion', new ThemeColor('charts.green'))
    : new ThemeIcon(c.headless ? 'terminal' : 'comment-discussion', soon ? new ThemeColor('list.errorForeground') : undefined);
  const tip = new vscode.MarkdownString();
  tip.appendMarkdown(`**${plain(c.title)}**\n\n`);
  if (c.firstPrompt && c.firstPrompt !== c.title) tip.appendMarkdown(`${plain(c.firstPrompt.slice(0, 300))}\n\n`);
  const sizeDetail = c.bytes > c.size ? t('tipSizeBreakdown', { main: fileSize(c.size), side: fileSize(c.bytes - c.size) }) : '';
  tip.appendMarkdown([
    t('tipUpdated', { t: dateTime(c.updatedAt) }),
    t('tipCreated', { t: dateTime(c.createdAt) }),
    t('tipSize', { total: fileSize(c.bytes), detail: sizeDetail }),
    c.expiresAt && t('tipCleanup', { when: dateTime(c.expiresAt), left: expiryText(daysLeft(c)) }),
    c.branch && t('tipBranch', { b: plain(c.branch) }),
    c.headless && t('tipHeadless'),
    c.state === 'maybe' && t('tipMaybeLive'),
    t('tipId', { id: c.id }),
  ].filter(Boolean).join('\n'));
  item.tooltip = tip;
  item.command = { command: 'chatExplorer.open', title: t('cmdPreviewTitle'), arguments: [node] };
  return item;
}

function folderItem(node, allFolders, icons) {
  const root = !node.parent;
  const hasChildren = root || node.count > 0 || (allFolders && !node.missing);
  const item = new vscode.TreeItem(node.name, root ? Collapse.Expanded : hasChildren ? Collapse.Collapsed : Collapse.None);
  item.id = `f:${node.path}`;
  item.contextValue = node.missing ? 'folderMissing' : root ? 'folderRoot' : 'folder';
  item.description = [node.count ? t('folderCount', { n: node.count }) : '', node.count ? fileSize(node.bytes) : '', node.missing && t('folderMissing')].filter(Boolean).join(' · ');
  item.iconPath = icons(node.missing ? 'folder-missing' : root ? 'folder-root' : 'folder');
  item.tooltip = node.missing ? t('folderMissingTip', { p: node.path }) : node.path;
  return item;
}

/** 樹最上方的提醒：有對話快要被 Claude Code 自動清除。 */
function noticeItem(node) {
  const item = new vscode.TreeItem(t('noticeExpiring', { count: node.count, days: SOON_DAYS }), Collapse.None);
  item.id = 'notice';
  item.contextValue = 'notice';
  item.description = t('noticeClickExtend');
  item.iconPath = new ThemeIcon('warning', new ThemeColor('list.errorForeground'));
  item.tooltip = t('noticeTooltip');
  item.command = { command: 'chatExplorer.retention', title: t('cmdExtendTitle') };
  return item;
}

class ChatTree {
  /** @param {vscode.Uri} extensionUri @param {(nodes: any[], target: any) => void} onDrop */
  constructor(extensionUri, onDrop) {
    // 資料夾用實心的琥珀色圖示，和線條樣式的對話圖示一眼就能分開
    this.icons = (name) => ({
      light: vscode.Uri.joinPath(extensionUri, 'media', `${name}-light.svg`),
      dark: vscode.Uri.joinPath(extensionUri, 'media', `${name}-dark.svg`),
    });
    this.onDrop = onDrop;
    this.emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.emitter.event;
    this.dropMimeTypes = [MIME];
    this.dragMimeTypes = [];
    this.top = null;
    this.index = new Map();
    this.allFolders = false;
    this.cutKeys = new Set();
  }

  clear() {
    this.top = null;
    this.index = new Map();
    this.emitter.fire();
  }

  async setData(root, forms, convs) {
    const { top, index } = buildTree(root, forms, convs);
    // 標示已不存在的資料夾；上層不存在時，下層也不必再查，並限制同時查詢的數量
    let level = [[top, false]];
    while (level.length) {
      const next = [];
      await mapLimit(level, 16, async ([node, parentMissing]) => {
        node.missing = parentMissing || !(await fsp.stat(node.path).then((s) => s.isDirectory(), () => false));
        for (const c of node.folders.values()) next.push([c, node.missing]);
      });
      level = next;
    }
    this.top = top;
    this.index = index;
    this.emitter.fire();
  }

  /** 容量在背景算好之後更新每個資料夾的合計。 */
  updateSizes() {
    if (this.top) sumBytes(this.top);
    this.emitter.fire();
  }

  redraw() {
    this.emitter.fire();
  }

  getTreeItem(node) {
    if (node.type === 'notice') return noticeItem(node);
    return node.type === 'conv' ? convItem(node, this.cutKeys.has(node.key)) : folderItem(node, this.allFolders, this.icons);
  }

  getParent(node) {
    return node.parent;
  }

  async getChildren(node) {
    if (!node) {
      if (!this.top) return [];
      const count = [...this.index.values()].filter((n) => expiresSoon(n.conv)).length;
      return count ? [{ type: 'notice', count }, this.top] : [this.top];
    }
    if (node.type !== 'folder') return [];
    if (this.allFolders && !node.missing) {
      // 展開時才讀取，避免一次走訪龐大的目錄；不跟隨符號連結，以免循環
      const entries = await fsp.readdir(node.path, { withFileTypes: true }).catch(() => []);
      for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') childFolder(node, e.name);
    }
    return [...sortedFolders(node), ...node.convs];
  }

  handleDrag(nodes, data) {
    const keys = nodes.filter((n) => n.type === 'conv').map((n) => n.key);
    if (keys.length) data.set(MIME, new vscode.DataTransferItem(keys));
  }

  async handleDrop(target, data) {
    const item = data.get(MIME);
    if (!item || !this.top) return;
    const keys = Array.isArray(item.value) ? item.value : [];
    const nodes = keys.map((k) => this.index.get(k)).filter(Boolean);
    const folder = !target || target.type === 'notice' ? this.top : target.type === 'conv' ? target.parent : target;
    if (nodes.length) this.onDrop(nodes, folder);
  }
}

/** 搜尋結果：對話底下列出符合的段落。 */
class SearchTree {
  constructor() {
    this.emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.emitter.event;
    this.nodes = [];
    this.timer = null;
  }

  clear() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.nodes = [];
    this.emitter.fire();
  }

  add(conv, folder, { total, matches }) {
    const node = { type: 'conv', key: keyOf(conv), conv, folder, total };
    node.matches = matches.map((match) => ({ type: 'match', match, parent: node }));
    this.nodes.push(node);
    // 批次合併短時間內的連續命中，避免大量對話符合時產生 O(M^2) 次重繪
    if (!this.timer) this.timer = setTimeout(() => this.flush(), 80);
  }

  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.nodes.sort((a, b) => b.conv.updatedAt - a.conv.updatedAt);
    this.emitter.fire();
  }

  /** 對話移動、改名或刪除後，讓結果跟著更新；已不在清單上的就移除。 */
  sync(index) {
    if (!this.nodes.length) return;
    // 不同資料夾可能有相同編號的對話，所以先用檔案路徑配對；找不到代表檔案搬移過，才用編號
    const byId = new Map();
    for (const n of index.values()) {
      const id = `${n.conv.provider}:${n.conv.id}`;
      byId.set(id, byId.has(id) ? null : n);
    }
    this.nodes = this.nodes.filter((node) => {
      const now = index.get(node.key) || byId.get(`${node.conv.provider}:${node.conv.id}`);
      if (now) Object.assign(node, { conv: now.conv, key: now.key, folder: now.parent.path });
      return !!now;
    });
    this.emitter.fire();
  }

  getParent(node) {
    return node.parent;
  }

  getChildren(node) {
    if (!node) {
      if (this.timer) this.nodes.sort((a, b) => b.conv.updatedAt - a.conv.updatedAt);
      return this.nodes;
    }
    return node.type === 'conv' ? node.matches : [];
  }

  getTreeItem(node) {
    if (node.type === 'conv') {
      const item = convItem(node, false);
      item.id = `s:${node.key}`;
      item.collapsibleState = this.nodes.length > 10 ? Collapse.Collapsed : Collapse.Expanded;
      item.description = t('searchMatchesInFolder', { total: node.total, folder: node.folder });
      return item;
    }
    const { match } = node;
    const item = new vscode.TreeItem({ label: match.text, highlights: match.marks }, Collapse.None);
    item.id = `s:${node.parent.key}:${match.index}:${match.part}`;
    item.description = match.label;
    item.tooltip = `${match.label}${match.ts ? `${isZh() ? '，' : ', '}${dateTime(match.ts)}` : ''}\n${match.text}`;
    item.command = { command: 'chatExplorer.openMatch', title: t('cmdPreviewTitle'), arguments: [node] };
    return item;
  }
}

class TrashTree {
  constructor() {
    this.emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.emitter.event;
    this.entries = [];
  }

  setData(entries) {
    this.entries = entries;
    this.emitter.fire();
  }

  getChildren(node) {
    return node ? [] : this.entries;
  }

  getTreeItem(e) {
    const item = new vscode.TreeItem(e.title, Collapse.None);
    item.id = e.id;
    item.contextValue = 'trashed';
    item.iconPath = new ThemeIcon('trash');
    item.description = t('trashDeletedDesc', { rel: relativeTime(e.deletedAt), size: fileSize(e.bytes) });
    item.tooltip = t('trashTip', { title: e.title, folder: e.folder, when: dateTime(e.deletedAt), size: fileSize(e.bytes) });
    return item;
  }
}

module.exports = { ChatTree, SearchTree, TrashTree };
