'use strict';
// 檔案系統小工具：不依賴 VSCode，可單獨測試。

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { t } = require('./i18n');

const WIN = process.platform === 'win32';

async function exists(p) {
  try { await fsp.lstat(p); return true; } catch { return false; }
}

async function isDir(p) {
  try { return (await fsp.stat(p)).isDirectory(); } catch { return false; }
}

/** 解析符號連結後的真實路徑；路徑不存在時回傳正規化後的原路徑。 */
async function realPath(p) {
  const abs = path.resolve(p);
  try {
    return await new Promise((res, rej) => fs.realpath.native(abs, (e, r) => (e ? rej(e) : res(r))));
  } catch {
    return WIN ? abs.replace(/^[a-z]:/, (m) => m.toUpperCase()) : abs;
  }
}

const fold = (s) => (WIN ? s.toLowerCase() : s);
const samePath = (a, b) => fold(a) === fold(b);

/** p 位於 root 底下（含本身）時回傳相對路徑（本身為 ''），否則回傳 null。 */
function relUnder(root, p) {
  if (samePath(root, p)) return '';
  const base = root.endsWith(path.sep) ? root : root + path.sep;
  return fold(p).startsWith(fold(base)) ? p.slice(base.length) : null;
}

/** 限制同時執行數量的 map。有一項失敗就不再開始新的，並等進行中的都結束才丟出錯誤，呼叫端才能安全清理。 */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  let failure = null;
  const worker = async () => {
    while (next < items.length && !failure) {
      const i = next++;
      try { out[i] = await fn(items[i], i); } catch (e) { failure = failure || { error: e }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw failure.error;
  return out;
}

/**
 * 逐行讀取，只以 \n 斷行，產生 { buf, terminated }。
 * 不能用 readline：它會把 U+2028／U+2029 也當成換行，而 JSON 字串中可能直接含有這些字元。
 */
async function* readLines(file, { signal } = {}) {
  let pending = [];
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1 << 20, signal })) {
    let start = 0;
    let nl;
    while ((nl = chunk.indexOf(10, start)) !== -1) {
      const piece = chunk.subarray(start, nl);
      const buf = pending.length ? Buffer.concat([...pending, piece]) : piece;
      pending = [];
      yield { buf, terminated: true };
      start = nl + 1;
    }
    if (start < chunk.length) pending.push(chunk.subarray(start));
  }
  if (pending.length) yield { buf: Buffer.concat(pending), terminated: false };
}

/**
 * 逐行轉換檔案。transform(buf, terminated) 回傳 Buffer／字串（寫入）或 null（丟棄該行）。
 * extra 是要附加在最後的行，可以是讀完全部內容後才呼叫的函式。寫完會 fsync，並沿用來源的權限與修改時間。
 */
async function rewriteLines(src, dest, transform, extra = []) {
  const st = await fsp.stat(src);
  const fh = await fsp.open(dest, 'wx', st.mode & 0o777);
  try {
    let batch = [];
    let size = 0;
    const flush = async () => {
      if (batch.length) await fh.writeFile(Buffer.concat(batch));
      batch = [];
      size = 0;
    };
    let endedWithNewline = true;
    for await (const { buf, terminated } of readLines(src)) {
      const r = transform(buf, terminated);
      if (r === null) continue;
      const b = typeof r === 'string' ? Buffer.from(r, 'utf8') : r;
      batch.push(b);
      if (terminated) batch.push(Buffer.from('\n'));
      endedWithNewline = terminated;
      size += b.length + 1;
      if (size > 4 << 20) await flush();
    }
    const tail = typeof extra === 'function' ? extra() : extra;
    if (tail.length) batch.push(Buffer.from((endedWithNewline ? '' : '\n') + tail.join('\n') + '\n', 'utf8'));
    await flush();
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fsp.utimes(dest, st.atime, st.mtime);
  return st;
}

/**
 * 改名搬移；跨檔案系統時改用複製後刪除。來源刪不乾淨時會補回已刪除的部分再回報失敗，
 * 不會兩邊都不完整；連補回都失敗時，錯誤的 keep 為真，代表 dest 是唯一完整的一份。
 */
async function moveEntry(src, dest) {
  try {
    await fsp.rename(src, dest);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    try {
      await fsp.cp(src, dest, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false });
    } catch (e2) {
      await fsp.rm(dest, { recursive: true, force: true });
      throw e2;
    }
    try {
      await fsp.rm(src, { recursive: true, force: true });
    } catch (e3) {
      try {
        await fsp.cp(dest, src, { recursive: true, preserveTimestamps: true, force: false, errorOnExist: false });
      } catch {
        throw Object.assign(new Error(t('errMoveKeepAt', { msg: e3.message, dest })), { keep: true });
      }
      await fsp.rm(dest, { recursive: true, force: true });
      throw e3;
    }
  }
}

/** 把暫存檔放到正式位置（取代既有檔案）。跨檔案系統時先複製到同一個資料夾再改名，不會留下半份。 */
async function placeFile(tmp, dest) {
  try {
    await fsp.rename(tmp, dest);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    const near = `${dest}.${randomId()}.tmp`;
    try {
      await fsp.cp(tmp, near, { preserveTimestamps: true });
      await fsp.rename(near, dest);
    } finally {
      await fsp.rm(near, { force: true });
    }
    await fsp.rm(tmp, { force: true });
  }
}

/** 檔案或整個資料夾的大小；不存在時為 0，不跟隨符號連結。 */
async function diskSize(p) {
  const st = await fsp.lstat(p).catch(() => null);
  if (!st) return 0;
  if (!st.isDirectory()) return st.size;
  const names = await fsp.readdir(p).catch(() => []);
  return (await mapLimit(names, 8, (n) => diskSize(path.join(p, n)))).reduce((a, b) => a + b, 0);
}

const randomId = () => crypto.randomBytes(6).toString('hex');

module.exports = { WIN, exists, isDir, realPath, samePath, relUnder, mapLimit, readLines, rewriteLines, moveEntry, placeFile, diskSize, randomId };
