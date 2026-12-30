'use strict';
// 測試共用：建立隔離的設定目錄與工作目錄。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ClaudeProvider } = require('../src/providers/claude');
const { encode } = require('../src/providers/claude/paths');

const id = (n) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const lines = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const age = (f, days) => { const d = new Date(Date.now() - days * 864e5); fs.utimesSync(f, d, d); };

function put(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}

function temp(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-test-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return base;
}

/** 一台機器：自己的設定目錄與工作目錄。 */
function machine(base, name = 'm') {
  const cfg = path.join(base, name, 'cfg');
  const root = path.join(base, name, 'work');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.join(cfg, 'sessions'), { recursive: true });
  const provider = new ClaudeProvider({ configDir: cfg, managedDir: path.join(base, 'no-managed') });
  const row = (type, content, cwd, extra) => ({ type, cwd, timestamp: '2026-12-01T00:00:00Z', message: { role: type, content }, ...extra });
  /** 在 rel 資料夾建立一個對話，extra 是附加的列。 */
  const chat = (rel, n, text = '問題', extra = []) => {
    const folder = path.join(root, ...rel.split('/').filter(Boolean));
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(cfg, 'projects', encode(folder), `${id(n)}.jsonl`);
    put(file, [row('user', text, folder, { sessionId: id(n) }), ...extra].map((o) => `${JSON.stringify(o)}\n`).join(''));
    return { file, folder, side: file.slice(0, -6) };
  };
  const list = async (dir = root) => (await provider.scan([dir])).sort((x, y) => (x.title < y.title ? -1 : 1));
  return { cfg, root, provider, chat, list, row };
}

module.exports = { id, lines, age, put, temp, machine, encode };
