'use strict';
// 對話樹與垃圾桶的 TreeDataProvider。

const vscode = require('vscode');
const fsp = require('fs').promises;
const { buildTree, childFolder, sortedFolders, sumBytes, relativeTime, dateTime, fileSize } = require('./model');

const MIME = 'application/vnd.code.tree.chatexplorer.tree';
const STATE_TEXT = { live: '使用中', maybe: '可能使用中' };

const { TreeItemCollapsibleState: Collapse, ThemeIcon, ThemeColor } = vscode;

const plain = (s) => new vscode.MarkdownString().appendText(s).value;

function convItem(node, cut) {
  const c = node.conv;
  const item = new vscode.TreeItem(c.title, Collapse.None);
  item.id = `c:${node.key}`;
  item.contextValue = `conv.${c.state}`;
  item.description = [relativeTime(c.updatedAt), fileSize(c.bytes), STATE_TEXT[c.state], cut && '已剪下'].filter(Boolean).join(' · ');
  item.iconPath = c.state === 'live'
    ? new ThemeIcon('comment-discussion', new ThemeColor('charts.green'))
    : new ThemeIcon(c.headless ? 'terminal' : 'comment-discussion');
  const tip = new vscode.MarkdownString();
  tip.appendMarkdown(`**${plain(c.title)}**\n\n`);
  if (c.firstPrompt && c.firstPrompt !== c.title) tip.appendMarkdown(`${plain(c.firstPrompt.slice(0, 300))}\n\n`);
  tip.appendMarkdown([
    `- 最後更新：${dateTime(c.updatedAt)}`,
    `- 建立時間：${dateTime(c.createdAt)}`,
    `- 占用容量：${fileSize(c.bytes)}${c.bytes > c.size ? `（對話 ${fileSize(c.size)}，附屬檔案 ${fileSize(c.bytes - c.size)}）` : ''}`,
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
    // 標示已不存在的資料夾；上層不存在時，下層也不必再查
    const check = async (node, parentMissing) => {
      node.missing = parentMissing || !(await fsp.stat(node.path).then((s) => s.isDirectory(), () => false));
      await Promise.all([...node.folders.values()].map((c) => check(c, node.missing)));
    };
    await check(top, false);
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
    return node.type === 'conv' ? convItem(node, this.cutKeys.has(node.key)) : folderItem(node, this.allFolders);
  }

  getParent(node) {
    return node.parent;
  }

  async getChildren(node) {
    if (!node) return this.top ? [this.top] : [];
    if (node.type === 'conv') return [];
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
    const folder = !target ? this.top : target.type === 'conv' ? target.parent : target;
    if (nodes.length) this.onDrop(nodes, folder);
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

module.exports = { ChatTree, TrashTree };
