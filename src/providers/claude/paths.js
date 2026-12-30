'use strict';
// Claude Code 的存放規則：~/.claude/projects/<編碼後的工作目錄>/<session id>.jsonl

const fsp = require('fs').promises;
const os = require('os');
const path = require('path');
const { WIN } = require('../../fsx');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// 編碼後超過這個長度時，Claude Code 會截斷並加上雜湊值
const MAX_NAME = 200;

function resolveClaudeDir(configured) {
  const p = (configured || '').trim() || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.resolve(p.replace(/^~(?=$|[\\/])/, os.homedir()));
}

/** 工作目錄 → 專案資料夾名稱：非英數字元一律換成 '-'。 */
const encode = (folder) => folder.replace(/[^a-zA-Z0-9]/g, '-');

const foldName = (s) => (WIN ? s.toLowerCase() : s);
const trimSep = (p) => p.replace(/[\\/]+$/, '');

/** 這個工作目錄是否對應到這個專案資料夾名稱（含過長被截斷的情況）。 */
function matchesName(folder, name) {
  const e = foldName(encode(trimSep(folder) || folder));
  const n = foldName(name);
  return e === n || (e.length > MAX_NAME && n.startsWith(e.slice(0, MAX_NAME) + '-'));
}

/** 專案資料夾是否「可能」屬於 root 底下；false 代表一定不是。 */
function mayBeUnder(root, name) {
  // 舊版 Claude Code 會保留底線、句點等字元，無法用名稱排除
  if (!/^[A-Za-z0-9-]+$/.test(name)) return true;
  const e = foldName(encode(trimSep(root)));
  const n = foldName(name);
  if (e.length > MAX_NAME) return n.startsWith(e.slice(0, MAX_NAME));
  return n === (e || '-') || n.startsWith(e + '-');
}

/** 沒有任何對話記錄到相符的路徑時，從 root 往下找出編碼後等於 name 的實際資料夾。 */
async function findOnDisk(root, name) {
  if (matchesName(root, name)) return root;
  const target = foldName(name);
  const base = foldName(encode(trimSep(root)));
  const prefix = base.length >= MAX_NAME ? base.slice(0, MAX_NAME) + '-' : base + '-';
  if (!target.startsWith(prefix)) return null;
  let entries;
  try { entries = await fsp.readdir(root, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const found = await findOnDisk(path.join(root, e.name), name);
    if (found) return found;
  }
  return null;
}

module.exports = { UUID, MAX_NAME, resolveClaudeDir, encode, matchesName, mayBeUnder, findOnDisk };
