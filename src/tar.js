'use strict';
// 最小的 tar 寫入器（POSIX pax 格式），讓擴充套件不必依賴外部套件或系統的 tar 指令。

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

module.exports = { fileHeader, padding, end };
