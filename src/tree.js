'use strict';
// 對話樹與垃圾桶的 TreeDataProvider。

const vscode = require('vscode');
const fsp = require('fs').promises;
const { mapLimit } = require('./fsx');
const { SOON_DAYS, daysLeft, expiresSoon, keyOf, buildTree, childFolder, sortedFolders, sumBytes, relativeTime, dateTime, fileSize } = require('./model');

const MIME = 'application/vnd.code.tree.chatexplorer.tree';
const STATE_TEXT = { live: '使用中', maybe: '可能使用中' };

const { TreeItemCollapsibleState: Collapse, ThemeIcon, ThemeColor } = vscode;

const expiryText = (days) => (days ? `${days} 天後清除` : '即將清除');

const plain = (s) => new vscode.MarkdownString().appendText(s).value;

function convItem(node, cut) {
  const c = node.conv;
  const item = new vscode.TreeItem(c.title, Collapse.None);
  item.id = `c:${node.key}`;
  item.contextValue = `conv.${c.state}`;
  const soon = expiresSoon(c);
  item.description = [soon && expiryText(daysLeft(c)), relativeTime(c.updatedAt), fileSize(c.bytes), STATE_TEXT[c.state], cut && '已剪下'].filter(Boolean).join(' · ');
  item.iconPath = c.state === 'live'
    ? new ThemeIcon('comment-discussion', new ThemeColor('charts.green'))
    : new ThemeIcon(c.headless ? 'terminal' : 'comment-discussion', soon ? new ThemeColor('list.warningForeground') : undefined);
  const tip = new vscode.MarkdownString();
  tip.appendMarkdown(`**${plain(c.title)}**\n\n`);
  if (c.firstPrompt && c.firstPrompt !== c.title) tip.appendMarkdown(`${plain(c.firstPrompt.slice(0, 300))}\n\n`);
  tip.appendMarkdown([
    `- 最後更新：${dateTime(c.updatedAt)}`,
    `- 建立時間：${dateTime(c.createdAt)}`,
    `- 占用容量：${fileSize(c.bytes)}${c.bytes > c.size ? `（對話 ${fileSize(c.size)}，附屬檔案 ${fileSize(c.bytes - c.size)}）` : ''}`,
    c.expiresAt && `- 自動清除：${dateTime(c.expiresAt)}（${expiryText(daysLeft(c))}；繼續對話會重新計算）`,
    c.branch && `- 分支：${plain(c.branch)}`,
    c.headless && '- 以 `claude -p` 或 SDK 執行（不會出現在 `/resume` 清單）',
    c.state === 'maybe' && '- 可能正在使用，或在另一台主機上開啟',
    `- 編號：\`${c.id}\``,
  ].filter(Boolean).join('\n'));
  item.tooltip = tip;
  item.command = { command: 'chatExplorer.open', title: '預覽對話', arguments: [node] };
  return item;
}

function folderItem(node, allFolders) {
  const root = !node.parent;
  const hasChildren = root || node.count > 0 || (allFolders && !node.missing);
  const item = new vscode.TreeItem(node.name, root ? Collapse.Expanded : hasChildren ? Collapse.Collapsed : Collapse.None);
  item.id = `f:${node.path}`;
  item.contextValue = node.missing ? 'folderMissing' : root ? 'folderRoot' : 'folder';
  item.description = [node.count ? `${node.count} 個` : '', node.count ? fileSize(node.bytes) : '', node.missing && '資料夾已不存在'].filter(Boolean).join(' · ');
  item.iconPath = node.missing
    ? new ThemeIcon('warning', new ThemeColor('list.warningForeground'))
    : new ThemeIcon(root ? 'root-folder' : 'folder');
  item.tooltip = node.missing
    ? `${node.path}\n這個資料夾已被移走或刪除。把對話移動到新的資料夾後，就能在那裡接續。`
    : node.path;
  return item;
}

/** 樹最上方的提醒：有對話快要被 Claude Code 自動清除。 */
function noticeItem(node) {
  const item = new vscode.TreeItem(`${node.count} 個對話 ${SOON_DAYS} 天內會被自動清除`, Collapse.None);
  item.id = 'notice';
  item.contextValue = 'notice';
  item.description = '點此延長';
  item.iconPath = new ThemeIcon('warning', new ThemeColor('list.warningForeground'));
  item.tooltip = 'Claude Code 會自動刪除太久沒有更新的對話。點一下可以延長保留期限。';
  item.command = { command: 'chatExplorer.retention', title: '延長保留期限' };
  return item;
}

class ChatTree {
  /** @param {(nodes: any[], target: any) => void} onDrop */
  constructor(onDrop) {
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
    return node.type === 'conv' ? convItem(node, this.cutKeys.has(node.key)) : folderItem(node, this.allFolders);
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
      item.description = `${node.total} 處 · ${node.folder}`;
      return item;
    }
    const { match } = node;
    const item = new vscode.TreeItem({ label: match.text, highlights: match.marks }, Collapse.None);
    item.id = `s:${node.parent.key}:${match.index}:${match.part}`;
    item.description = match.label;
    item.tooltip = `${match.label}${match.ts ? `，${dateTime(match.ts)}` : ''}\n${match.text}`;
    item.command = { command: 'chatExplorer.openMatch', title: '預覽', arguments: [node] };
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
    item.description = `${relativeTime(e.deletedAt)}刪除 · ${fileSize(e.bytes)}`;
    item.tooltip = `${e.title}\n原資料夾：${e.folder}\n刪除時間：${dateTime(e.deletedAt)}\n占用容量：${fileSize(e.bytes)}`;
    return item;
  }
}

module.exports = { ChatTree, SearchTree, TrashTree };
