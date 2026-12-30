'use strict';
// 最小的 tar 讀寫（POSIX pax 格式），讓擴充套件不必依賴外部套件或系統的 tar 指令。

const { t } = require('./i18n');

const BLOCK = 512;

function header(name, size, mtime, mode, type) {
  const h = Buffer.alloc(BLOCK);
  const octal = (v, len) => `${Math.floor(v).toString(8).padStart(len - 1, '0')}\0`;
  h.write(name, 0, 100, 'latin1');
  h.write(octal(mode, 8), 100);
  h.write(octal(0, 8), 108);
  h.write(octal(0, 8), 116);
  h.write(octal(size, 12), 124);
  h.write(octal(mtime, 12), 136);
  h.write('        ', 148); // 計算檢查碼時，檢查碼欄位以空白代入
  h.write(type, 156);
  h.write('ustar\x0000', 257, 'latin1');
  h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return h;
}

/** pax 紀錄的長度欄位包含自己的位數。 */
function paxRecord(key, value) {
  const body = Buffer.byteLength(` ${key}=${value}\n`);
  let len = body;
  while (body + String(len).length !== len) len = body + String(len).length;
  return `${len} ${key}=${value}\n`;
}

const padding = (size) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

/** 一個檔案的標頭。名稱太長、含非 ASCII 字元或檔案過大時，以 pax 擴充標頭記錄。 */
function fileHeader({ name, size, mtime, mode }) {
  const records = [];
  if (name.length > 100 || /[^\x20-\x7e]/.test(name)) records.push(paxRecord('path', name));
  const huge = size >= 8 ** 11;
  if (huge) records.push(paxRecord('size', size));
  const main = header(records.length ? name.replace(/[^\x20-\x7e]/g, '_').slice(0, 100) : name, huge ? 0 : size, mtime, mode & 0o777, '0');
  if (!records.length) return main;
  const body = Buffer.from(records.join(''), 'utf8');
  return Buffer.concat([header('PaxHeader', body.length, mtime, 0o600, 'x'), body, padding(body.length), main]);
}

const end = () => Buffer.alloc(BLOCK * 2);

const text = (h, from, len) => {
  const s = h.toString('utf8', from, from + len);
  const nul = s.indexOf('\0');
  return nul === -1 ? s : s.slice(0, nul);
};

function parsePax(buf) {
  const out = {};
  for (let pos = 0; pos < buf.length;) {
    const sp = buf.indexOf(32, pos);
    const len = Number(buf.toString('latin1', pos, sp));
    if (sp === -1 || !(len > 0)) break;
    const rec = buf.toString('utf8', sp + 1, pos + len - 1);
    const eq = rec.indexOf('=');
    out[rec.slice(0, eq)] = rec.slice(eq + 1);
    pos += len;
  }
  return out;
}

/**
 * 逐一讀出 tar 中的一般檔案，產生 { name, size, body }；body 是內容的 async iterable，
 * 沒讀完的部分會自動略過。連結、資料夾等其他類型一律不產生。
 */
async function* readTar(source) {
  const it = source[Symbol.asyncIterator]();
  let buf = Buffer.alloc(0);
  const more = async () => {
    const r = await it.next();
    if (r.done) throw new Error(t('errTarIncomplete'));
    buf = buf.length ? Buffer.concat([buf, r.value]) : r.value;
  };
  const read = async (n) => {
    while (buf.length < n) await more();
    const out = buf.subarray(0, n);
    buf = buf.subarray(n);
    return out;
  };
  let pax = {};
  for (;;) {
    const h = await read(BLOCK);
    if (h.every((b) => b === 0)) return;
    const sum = h.reduce((a, b, i) => a + (i >= 148 && i < 156 ? 32 : b), 0);
    if (parseInt(text(h, 148, 8), 8) !== sum) throw new Error(t('errTarInvalid'));
    const type = String.fromCharCode(h[156]);
    const size = pax.size !== undefined ? Number(pax.size) : parseInt(text(h, 124, 12), 8) || 0;
    const pad = (BLOCK - (size % BLOCK)) % BLOCK;
    if (type === 'x') {
      pax = parsePax(await read(size));
      await read(pad);
      continue;
    }
    let left = size;
    const next = async () => {
      if (!buf.length) await more();
      const chunk = buf.subarray(0, Math.min(left, buf.length));
      buf = buf.subarray(chunk.length);
      left -= chunk.length;
      return chunk;
    };
    const body = (async function* () { while (left > 0) yield await next(); })();
    const prefix = text(h, 345, 155);
    const name = pax.path !== undefined ? pax.path : (prefix ? `${prefix}/` : '') + text(h, 0, 100);
    if (type === '0' || type === '\0') yield { name, size, body };
    while (left > 0) await next();
    await read(pad);
    if (type !== 'g') pax = {};
  }
}

module.exports = { fileHeader, padding, end, readTar };
