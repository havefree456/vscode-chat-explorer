'use strict';
// 掃描對話清單。對話檔可能有上百 MB，所以只讀開頭與結尾，並依大小與修改時間快取。

const fsp = require('fs').promises;
const path = require('path');
const { mapLimit, relUnder } = require('../../fsx');
const { UUID, matchesName, mayBeUnder, findOnDisk } = require('./paths');
const { userText } = require('./transcript');

const CHUNK = 128 * 1024;
const MAX_HEAD = 4 * 1024 * 1024;

const oneLine = (s) => s.replace(/\s+/g, ' ').trim();

function absorb(meta, line, fromTail) {
  let o;
  try { o = JSON.parse(line); } catch { return; }
  if (!o || typeof o !== 'object') return;
  switch (o.type) {
    case 'custom-title': if (o.customTitle) meta.customTitle = o.customTitle; return;
    case 'ai-title': if (o.aiTitle) meta.aiTitle = o.aiTitle; return;
    case 'summary': if (o.summary) meta.summary = o.summary; return;
    case 'last-prompt': if (o.lastPrompt) meta.lastPrompt = o.lastPrompt; return;
    default:
  }
  if (typeof o.cwd === 'string' && o.cwd && !meta.cwds.includes(o.cwd)) meta.cwds.push(o.cwd);
  if (o.version) meta.version = o.version;
  if (o.gitBranch && o.gitBranch !== 'HEAD') meta.branch = o.gitBranch;
  if (o.type !== 'user' && o.type !== 'assistant') return;
  meta.hasMessages = true;
  if (o.entrypoint) meta.entrypoint = o.entrypoint;
  const ts = Date.parse(o.timestamp);
  if (ts) {
    if (!meta.createdAt && !fromTail) meta.createdAt = ts;
    meta.updatedAt = Math.max(meta.updatedAt || 0, ts);
  }
  if (!meta.firstPrompt && !fromTail && o.type === 'user' && !o.isMeta && !o.isSidechain && !o.isCompactSummary) {
    const u = userText(o.message);
    if (u && u.kind === 'prompt') meta.firstPrompt = u.text;
    else if (u && u.kind === 'command' && !meta.firstCommand) meta.firstCommand = u.text;
  }
}

async function readMeta(file, st) {
  const meta = { cwds: [], hasMessages: false };
  const fh = await fsp.open(file, 'r');
  try {
    let pos = 0;
    let rest = Buffer.alloc(0);
    // 開頭：讀到找到工作目錄與第一個問題為止
    while (pos < st.size && pos < MAX_HEAD && !(pos && meta.cwds.length && meta.firstPrompt)) {
      const buf = Buffer.alloc(Math.min(CHUNK, st.size - pos));
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (!bytesRead) break;
      pos += bytesRead;
      const data = Buffer.concat([rest, buf.subarray(0, bytesRead)]);
      const nl = pos >= st.size ? data.length : data.lastIndexOf(10);
      if (nl === -1) { rest = data; continue; }
      for (const l of data.toString('utf8', 0, nl).split('\n')) if (l) absorb(meta, l, false);
      rest = data.subarray(nl + 1);
    }
    // 結尾：標題與最後時間。從開頭沒讀完的那一行接續，避免漏行
    const from = Math.max(pos - rest.length, st.size - CHUNK);
    if (pos < st.size && from < st.size) {
      const buf = Buffer.alloc(st.size - from);
      const { bytesRead } = await fh.read(buf, 0, buf.length, from);
      const lines = buf.toString('utf8', 0, bytesRead).split('\n');
      if (from > pos - rest.length) lines.shift();
      for (const l of lines) if (l) absorb(meta, l, true);
    }
  } finally {
    await fh.close();
  }
  try {
    const t = JSON.parse(await fsp.readFile(path.join(file.slice(0, -6), 'custom-title.json'), 'utf8')).customTitle;
    if (t) meta.customTitle = t;
  } catch { /* 沒有自訂標題檔 */ }
  return meta;
}

const titleOf = (m) =>
  oneLine(m.customTitle || m.aiTitle || m.summary || m.firstPrompt || m.lastPrompt || m.firstCommand || '').slice(0, 200) ||
  '（無標題）';

class Scanner {
  constructor(claudeDir) {
    this.projects = path.join(claudeDir, 'projects');
    this.cache = new Map();
  }

  async meta(file) {
    const st = await fsp.stat(file);
    const c = this.cache.get(file);
    if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) return c;
    const entry = { size: st.size, mtimeMs: st.mtimeMs, meta: await readMeta(file, st) };
    this.cache.set(file, entry);
    return entry;
  }

  /** 列出專案資料夾中有內容的對話。 */
  async project(name) {
    const dir = path.join(this.projects, name);
    let names;
    try { names = await fsp.readdir(dir); } catch { return []; }
    const files = names.filter((n) => n.endsWith('.jsonl') && UUID.test(n.slice(0, -6)));
    const rows = await mapLimit(files, 8, async (n) => {
      const file = path.join(dir, n);
      try { return { id: n.slice(0, -6), file, ...(await this.meta(file)) }; } catch { return null; }
    });
    return rows.filter((r) => r && (r.meta.hasMessages || r.meta.lastPrompt));
  }

  /**
   * 找出工作目錄在 roots（同一個根目錄的不同寫法：原路徑、解析符號連結後的路徑）底下的對話。
   * 專案資料夾名稱決定 `claude --resume` 在哪裡找得到對話，所以以名稱相符的 cwd 為準。
   */
  async scan(roots) {
    let names;
    try {
      names = (await fsp.readdir(this.projects, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
    names = names.filter((n) => roots.some((r) => mayBeUnder(r, n)));
    const lists = await mapLimit(names, 8, async (name) => {
      const rows = await this.project(name);
      let folder = rows.flatMap((r) => r.meta.cwds).find((c) => matchesName(c, name)) || null;
      if (!folder && rows.length) {
        for (const r of roots) if ((folder = await findOnDisk(r, name))) break;
      }
      return rows.map((r) => ({ ...r, project: name, folder: folder || r.meta.cwds[0] }));
    });
    return lists.flat()
      .filter((r) => r.folder && roots.some((root) => relUnder(root, r.folder) !== null))
      .map((r) => ({
        id: r.id,
        file: r.file,
        project: r.project,
        folder: r.folder,
        // 移動時要改寫的 cwd：一般等於 folder；若檔案沒記錄到相符路徑，則為最初的 cwd
        cwd: r.meta.cwds.includes(r.folder) ? r.folder : r.meta.cwds[0] || null,
        title: titleOf(r.meta),
        firstPrompt: r.meta.firstPrompt || r.meta.firstCommand || '',
        createdAt: r.meta.createdAt || r.mtimeMs,
        updatedAt: r.meta.updatedAt || r.mtimeMs,
        mtimeMs: r.mtimeMs,
        size: r.size,
        branch: r.meta.branch || '',
        version: r.meta.version || '',
        headless: /^sdk/.test(r.meta.entrypoint || ''),
      }));
  }
}

module.exports = { Scanner, readMeta, titleOf };
