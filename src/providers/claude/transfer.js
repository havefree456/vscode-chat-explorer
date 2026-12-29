'use strict';
// 移動與複製對話時的內容改寫。
//
// 只改「定位用」的欄位，不改對話內容：
//   - 頂層 cwd：舊資料夾 → 新資料夾
//   - 指向對話附屬檔案（tool-results 等）的 projects/<專案>/<session> 路徑
//   - 複製時的 sessionId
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
 * @param {{ oldCwd: string|null, newCwd: string, oldProject: string, newProject: string, oldId: string, newId: string }} m
 */
function makeRewriter(m) {
  const copying = m.newId !== m.oldId;
  const cwdJson = m.oldCwd !== null && m.oldCwd !== m.newCwd ? `"cwd":${JSON.stringify(m.oldCwd)}` : null;
  // 分隔符號在 JSON 字串中可能是 / 或多層跳脫的反斜線。\2 要用群組隔開，否則會和 id 開頭的數字連成 \21
  const ref = new RegExp(`(projects)([\\\\/]{1,8})${escapeRe(m.oldProject)}(?:\\2)${escapeRe(m.oldId)}(?![A-Za-z0-9-])`, 'g');
  const refTo = (_, p, sep) => `${p}${sep}${m.newProject}${sep}${m.newId}`;
  const refHint = `${m.oldProject}`;

  const text = (s) => s.replace(ref, refTo);

  const line = (buf, terminated) => {
    const hasId = buf.includes(m.oldId);
    const hasCwd = cwdJson !== null && buf.includes(cwdJson);
    if (!hasCwd && !(hasId && (copying || buf.includes(refHint)))) return buf;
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
    if (hasCwd && o.cwd === m.oldCwd) { o.cwd = m.newCwd; changed = true; }
    if (copying) {
      for (const k of ['sessionId', 'session_id']) if (o[k] === m.oldId) { o[k] = m.newId; changed = true; }
    }
    if (changed) raw = JSON.stringify(o);
    if (isRequestCache(o.type)) return changed ? raw : buf;
    const next = text(raw);
    return changed || next !== raw ? next : buf;
  };
  return { line, text };
}

/** 複製對話的附屬資料夾（subagents、tool-results、workflows…），並改寫其中的紀錄。 */
async function copyTree(src, dest, rw) {
  await fsp.mkdir(dest, { recursive: true, mode: 0o700 });
  const entries = await fsp.readdir(src, { withFileTypes: true });
  await mapLimit(entries, 4, async (e) => {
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
    await fsp.utimes(d, st.atime, st.mtime);
  });
}

module.exports = { makeRewriter, copyTree };
