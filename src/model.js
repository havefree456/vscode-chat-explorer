'use strict';
// 把對話清單整理成資料夾樹。不依賴 VSCode，可單獨測試。

const path = require('path');
const { relUnder, WIN } = require('./fsx');

const keyOf = (conv) => `${conv.provider}:${conv.file}`;
const byName = new Intl.Collator('zh-Hant', { numeric: true, sensitivity: 'base' }).compare;

function folderNode(parent, name, full) {
  return { type: 'folder', parent, name, path: full, folders: new Map(), convs: [], count: 0, bytes: 0, missing: false };
}

const childKey = (name) => (WIN ? name.toLowerCase() : name);

function childFolder(node, name) {
  const k = childKey(name);
  let c = node.folders.get(k);
  if (!c) node.folders.set(k, (c = folderNode(node, name, path.join(node.path, name))));
  return c;
}

/**
 * @param {string} root 使用者選的根目錄（顯示用）
 * @param {string[]} forms 根目錄的所有寫法（原路徑、解析符號連結後的路徑）
 */
function buildTree(root, forms, convs) {
  const top = folderNode(null, path.basename(root) || root, root);
  const index = new Map();
  for (const conv of convs) {
    const rel = forms.map((f) => relUnder(f, conv.folder)).find((r) => r !== null);
    if (rel === undefined) continue;
    let node = top;
    for (const part of rel.split(path.sep)) if (part) node = childFolder(node, part);
    const c = { type: 'conv', key: keyOf(conv), conv, parent: node };
    node.convs.push(c);
    index.set(c.key, c);
    for (let p = node; p; p = p.parent) p.count++;
  }
  const sort = (n) => {
    n.convs.sort((a, b) => b.conv.updatedAt - a.conv.updatedAt);
    for (const c of n.folders.values()) sort(c);
  };
  sort(top);
  sumBytes(top);
  return { top, index };
}

const sortedFolders = (node) => [...node.folders.values()].sort((a, b) => byName(a.name, b.name));

/** 由下往上加總每個資料夾（含子資料夾）中對話占用的容量。 */
function sumBytes(node) {
  node.bytes = node.convs.reduce((a, c) => a + (c.conv.bytes || 0), 0);
  for (const c of node.folders.values()) node.bytes += sumBytes(c);
  return node.bytes;
}

function* walkFolders(node) {
  yield node;
  for (const c of sortedFolders(node)) yield* walkFolders(c);
}

function relativeTime(ts, now = Date.now()) {
  const s = Math.max(0, (now - ts) / 1000);
  if (s < 60) return '剛剛';
  if (s < 3600) return `${Math.floor(s / 60)} 分鐘前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小時前`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} 天前`;
  const d = new Date(ts);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

const DAY = 86400e3;
const SOON_DAYS = 7;

/** 對話離自動清除還有幾天（無條件進位）；0 代表已到期，下次清理時就會刪除。沒有期限時為 null。 */
const daysLeft = (conv, now = Date.now()) => (conv.expiresAt ? Math.max(0, Math.ceil((conv.expiresAt - now) / DAY)) : null);

function expiresSoon(conv, now) {
  const d = daysLeft(conv, now);
  return d !== null && d <= SOON_DAYS;
}

const pad = (n) => String(n).padStart(2, '0');
function dateTime(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fileSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

module.exports = { SOON_DAYS, daysLeft, expiresSoon, keyOf, buildTree, childFolder, sortedFolders, sumBytes, walkFolders, relativeTime, dateTime, fileSize };
