'use strict';
// 移動與複製對話時的內容改寫。
//
// 只改「定位用」的欄位，不改對話內容：
//   - 頂層 cwd 與 relocatedCwd（用 /cd 換過的工作目錄）：舊資料夾 → 新資料夾
//   - 指向對話附屬檔案（tool-results 等）的 projects/<專案>/<session> 路徑
//   - 複製時的 sessionId
//   - 檔案檢查點記錄的實際位置，僅限原始檔案確實跟著搬到新資料夾時（例如資料夾改名）
// 對話內容裡提到的舊路徑保持原樣：原始檔案並沒有跟著搬家，而且 Claude Code 接續對話時
// 會自行告訴模型工作目錄已經改變。

const fsp = require('fs').promises;
const path = require('path');
const { rewriteLines, mapLimit } = require('../../fsx');

// Claude Code 記錄的原始 API 請求（以雜湊值索引）。內容不可改動；fork 對話時 CLI 也會捨棄它們
const isRequestCache = (type) => typeof type === 'string' && type.startsWith('api-request');
const REQUEST_ROWS = new Set(['api-request', 'api-request-shape', 'api-request-blob']);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * @param {{ oldCwd: string|null, newCwd: string, oldProject: string, newProject: string, oldId: string, newId: string, filesMoved?: boolean }} m
 *   filesMoved 代表原始檔案已經在新資料夾中，/rewind 的檢查點也要指向那裡
 */
function makeRewriter(m) {
  const copying = m.newId !== m.oldId;
  const moving = m.oldCwd !== null && m.oldCwd !== m.newCwd;
  const cwdJson = moving ? JSON.stringify(m.oldCwd) : null;
  const oldPrefix = moving && m.filesMoved ? cwdJson.slice(1, -1) : null;
  let relocated = null; // 最後一次用 /cd 換到的工作目錄
  // 分隔符號在 JSON 字串中可能是 / 或多層跳脫的反斜線。\2 要用群組隔開，否則會和 id 開頭的數字連成 \21
  const ref = new RegExp(`(projects)([\\\\/]{1,8})${escapeRe(m.oldProject)}(?:\\2)${escapeRe(m.oldId)}(?![A-Za-z0-9-])`, 'g');
  const refTo = (_, p, sep) => `${p}${sep}${m.newProject}${sep}${m.newId}`;
  const refHint = `${m.oldProject}`;

  const text = (s) => s.replace(ref, refTo);

  const line = (buf, terminated) => {
    const hasId = buf.includes(m.oldId);
    const hasCwd = cwdJson !== null && (buf.includes(`"cwd":${cwdJson}`) || buf.includes(`"relocatedCwd":${cwdJson}`));
    const isRelocated = moving && buf.includes('"type":"relocated"');
    const hasBackup = oldPrefix !== null && buf.includes('"type":"file-history-') && buf.includes(oldPrefix);
    if (!hasCwd && !isRelocated && !hasBackup && !(hasId && (copying || buf.includes(refHint)))) return buf;
    let raw = buf.toString('utf8');
    let o;
    try {
      o = JSON.parse(raw);
    } catch {
      // 複製正在使用中的對話時，最後一行可能只寫到一半
      return copying && !terminated ? null : buf;
    }
    if (!o || typeof o !== 'object') return buf;
    if (copying && REQUEST_ROWS.has(o.type)) return null;
    let changed = false;
    if (hasCwd) for (const k of ['cwd', 'relocatedCwd']) if (o[k] === m.oldCwd) { o[k] = m.newCwd; changed = true; }
    if (o.type === 'relocated') relocated = o.relocatedCwd;
    if (hasBackup && moveBackups(o, m.oldCwd, m.newCwd)) changed = true;
    if (copying) {
      for (const k of ['sessionId', 'session_id']) if (o[k] === m.oldId) { o[k] = m.newId; changed = true; }
    }
    if (changed) raw = JSON.stringify(o);
    if (isRequestCache(o.type)) return changed ? raw : buf;
    const next = text(raw);
    return changed || next !== raw ? next : buf;
  };
  /** Claude Code 接續時會切換到最後一次 /cd 的位置；移動後要讓它停在新資料夾。 */
  const tail = () => (relocated && relocated !== m.newCwd ? [JSON.stringify({ type: 'relocated', relocatedCwd: m.newCwd, sessionId: m.newId })] : []);
  return { line, text, tail };
}

/** 檔案檢查點：把舊資料夾底下的路徑換到新資料夾。回傳是否有變更。 */
function moveBackups(o, from, to) {
  const map = (p) => (typeof p === 'string' && (p === from || (p.startsWith(from) && /[\\/]/.test(p[from.length]))) ? to + p.slice(from.length) : p);
  let changed = false;
  const set = (obj, key) => { const v = map(obj[key]); if (v !== obj[key]) { obj[key] = v; changed = true; } };
  if (o.type === 'file-history-delta') {
    set(o, 'trackingPath');
    if (o.backup) set(o.backup, 'realParentDir');
  } else if (o.snapshot && o.snapshot.trackedFileBackups) {
    const tracked = o.snapshot.trackedFileBackups;
    for (const b of Object.values(tracked)) if (b) set(b, 'realParentDir');
    if (Object.keys(tracked).some((k) => map(k) !== k)) {
      o.snapshot.trackedFileBackups = Object.fromEntries(Object.entries(tracked).map(([k, b]) => [map(k), b]));
      changed = true;
    }
  }
  return changed;
}

/** 複製對話的附屬資料夾（subagents、tool-results、workflows…），並改寫其中的紀錄。 */
async function copyTree(src, dest, rw) {
  await fsp.mkdir(dest, { recursive: true, mode: 0o700 });
  const entries = await fsp.readdir(src, { withFileTypes: true });
  await mapLimit(entries, 4, (e) => copyOne(e).catch((err) => { if (err.code !== 'ENOENT') throw err; })); // 途中消失的檔案略過

  async function copyOne(e) {
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isDirectory()) return copyTree(s, d, rw);
    if (e.isSymbolicLink()) return fsp.symlink(await fsp.readlink(s), d);
    if (/\.(jsonl|record)$/.test(e.name)) return void (await rewriteLines(s, d, rw.line));
    const st = await fsp.stat(s);
    if (e.name.endsWith('.json')) {
      const buf = await fsp.readFile(s);
      const before = buf.toString('utf8');
      const after = rw.text(before);
      await fsp.writeFile(d, after === before ? buf : after, { flag: 'wx', mode: st.mode & 0o777 });
    } else {
      await fsp.copyFile(s, d);
    }
    return fsp.utimes(d, st.atime, st.mtime);
  }
}

module.exports = { makeRewriter, copyTree };
