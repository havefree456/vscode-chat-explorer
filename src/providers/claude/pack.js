'use strict';
// 把根目錄底下所有對話打包成一個 .tar.gz。
//
// 格式與 claude_chat_migrate.py（https://github.com/havefree456/claude-chat-migrate）的 pack 相同，
// 可直接用它的 unpack 在另一台機器還原。差別是不收 ~/.claude.json 的專案設定：
// 那不是對話內容，而且可能含有 MCP 伺服器的金鑰。

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { relUnder, randomId } = require('../../fsx');
const { UUID, MAX_NAME, encode, matchesName } = require('./paths');
const tar = require('../../tar');

const TOP = 'claude-chat-migrate';
const SLUG = /"slug":"([A-Za-z0-9_-]{1,200})"/g;
const PASTE = /"contentHash":"([A-Za-z0-9]{4,128})"/g;
const OVERLAP = 256;

const pad = (n) => String(n).padStart(2, '0');

function archiveName(now = new Date()) {
  const host = os.hostname().split('.')[0].replace(/[^A-Za-z0-9_-]/g, '_') || 'host';
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  return `${TOP}-${host}-${date}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.tar.gz`;
}

/** 含時區的本地時間，例如 2026-12-30T10:00:00+08:00。 */
function localIso(d) {
  const off = -d.getTimezoneOffset();
  const abs = Math.abs(off);
  const local = new Date(d.getTime() + off * 60000).toISOString().slice(0, 19);
  return `${local}${off < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** 列出資料夾中的一般檔案，回傳以 / 分隔的相對路徑。 */
async function walk(dir, prefix = '') {
  const out = [];
  const entries = await fsp.readdir(path.join(dir, prefix), { withFileTypes: true }).catch(() => []);
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (!e.name.startsWith('.chat-explorer-')) out.push(...await walk(dir, rel));
    } else if (e.isFile()) out.push(rel);
  }
  return out;
}

/** 使用中的對話，最後一行可能只寫到一半；回傳到最後一個完整行為止的長度。 */
async function completeSize(fh, size) {
  let tail = Buffer.alloc(0);
  let pos = size;
  while (pos > 0) {
    const buf = Buffer.alloc(Math.min(1 << 16, pos));
    pos -= buf.length;
    await fh.read(buf, 0, buf.length, pos);
    tail = Buffer.concat([buf, tail]);
    const nl = tail.lastIndexOf(10);
    if (nl === tail.length - 1) return size;
    if (nl === -1 && pos > 0) continue;
    try {
      JSON.parse(tail.toString('utf8', nl + 1));
      return size;
    } catch {
      return pos + nl + 1;
    }
  }
  return size;
}

/**
 * @param {{ dir: string, scanner: import('./scan').Scanner }} provider
 * @param {string[]} forms 根目錄的不同寫法（原路徑、解析符號連結後的路徑）
 * @param {string} dest 輸出檔案
 */
async function pack(provider, forms, dest, { onProgress = () => {}, signal } = {}) {
  const { dir, scanner } = provider;
  const convs = await scanner.scan(forms);
  if (!convs.length) throw new Error('這個根目錄底下沒有對話可以打包。');

  // ---- 收集檔案 ----
  const entries = []; // [封存內的相對路徑, 實際路徑]
  const projects = [];
  const ids = new Set();
  const byProject = new Map();
  for (const c of convs) {
    if (!byProject.has(c.project)) byProject.set(c.project, []);
    byProject.get(c.project).push(c);
  }
  for (const [name, list] of [...byProject].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const pdir = path.join(scanner.projects, name);
    // 同一個專案資料夾中，若有對話屬於根目錄以外的資料夾，就不收
    const selected = new Set(list.map((c) => c.id));
    const outside = new Set((await scanner.project(name)).map((r) => r.id).filter((id) => !selected.has(id)));
    const files = (await walk(pdir)).filter((rel) => !outside.has(rel.split('/')[0].replace(/\.jsonl$/, '')));
    const own = new Set();
    let bytes = 0;
    for (const rel of files) {
      const full = path.join(pdir, rel);
      entries.push([`projects/${name}/${rel}`, full]);
      bytes += (await fsp.stat(full).catch(() => ({ size: 0 }))).size;
      const id = rel.split('/')[0].replace(/\.jsonl$/, '');
      if (UUID.test(id)) own.add(id);
    }
    const { folder } = list[0];
    const form = forms.find((f) => relUnder(f, folder) !== null);
    projects.push({
      name,
      status: !matchesName(folder, name) ? 'renamed' : encode(folder).length > MAX_NAME ? 'long' : 'exact',
      root_form: form,
      path: folder,
      rel: relUnder(form, folder).split(path.sep).join('/'),
      sessions: files.filter((f) => f.endsWith('.jsonl') && UUID.test(f.slice(0, -6))).length,
      session_ids: [...own].sort(),
      files: files.length,
      bytes,
    });
    for (const id of own) ids.add(id);
  }
  const total = projects.reduce((a, p) => a + p.bytes, 0);

  const extras = { 'file-history': 0, tasks: 0, todos: 0, plans: 0, 'paste-cache': 0 };
  for (const id of [...ids].sort()) {
    for (const cat of ['file-history', 'tasks']) {
      const files = await walk(path.join(dir, cat, id));
      for (const rel of files) entries.push([`${cat}/${id}/${rel}`, path.join(dir, cat, id, rel)]);
      if (files.length) extras[cat]++;
    }
  }
  for (const n of await walk(path.join(dir, 'todos'))) {
    if (n.includes('/') || !ids.has(n.slice(0, 36))) continue;
    entries.push([`todos/${n}`, path.join(dir, 'todos', n)]);
    extras.todos++;
  }

  const slugs = new Set();
  const pastes = new Set();
  const collect = (text) => {
    for (const m of text.matchAll(SLUG)) slugs.add(m[1]);
    for (const m of text.matchAll(PASTE)) pastes.add(m[1]);
  };
  const history = [];
  const historyText = await fsp.readFile(path.join(dir, 'history.jsonl'), 'utf8').catch(() => '');
  for (const line of historyText.split('\n')) {
    let project;
    try { ({ project } = JSON.parse(line)); } catch { continue; }
    if (typeof project !== 'string' || !forms.some((f) => relUnder(f, project) !== null)) continue;
    history.push(line);
    collect(line);
  }

  // ---- 寫出 ----
  const files = {};
  let done = 0;

  async function* addFile(rel, src) {
    let fh;
    try {
      fh = await fsp.open(src, 'r');
    } catch (e) {
      if (e.code === 'ENOENT') return; // 收集之後才被刪除
      throw e;
    }
    try {
      const st = await fh.stat();
      const isLog = rel.endsWith('.jsonl');
      const size = isLog ? await completeSize(fh, st.size) : st.size;
      const mode = st.mode & 0o777;
      yield tar.fileHeader({ name: `${TOP}/data/${rel}`, size, mtime: st.mtimeMs / 1000, mode });
      const sha = crypto.createHash('sha256');
      let carry = '';
      for (let pos = 0; pos < size;) {
        const buf = Buffer.allocUnsafe(Math.min(1 << 20, size - pos));
        const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
        if (!bytesRead) throw new Error(`檔案在打包途中變短，請重試：${src}`);
        const chunk = buf.subarray(0, bytesRead);
        pos += bytesRead;
        done += bytesRead;
        sha.update(chunk);
        if (isLog) {
          const text = carry + chunk.toString('latin1');
          collect(text);
          carry = text.slice(-OVERLAP); // 避免比對目標剛好跨越兩個區塊
        }
        yield chunk;
        onProgress(Math.min(1, done / (total || 1)));
      }
      yield tar.padding(size);
      files[rel] = { sha256: sha.digest('hex'), size, mtime: st.mtimeMs / 1000, mode };
    } finally {
      await fh.close();
    }
  }

  function* addData(name, text) {
    const data = Buffer.from(text, 'utf8');
    yield tar.fileHeader({ name: `${TOP}/${name}`, size: data.length, mtime: Date.now() / 1000, mode: 0o600 });
    yield data;
    yield tar.padding(data.length);
    return crypto.createHash('sha256').update(data).digest('hex');
  }

  async function* archive() {
    for (const [rel, src] of entries) yield* addFile(rel, src);
    // 計畫與貼上內容要看過所有對話，才知道哪些有被引用
    for (const n of await walk(path.join(dir, 'plans'))) {
      const stem = n.slice(0, -3);
      if (n.includes('/') || !n.endsWith('.md') || !(slugs.has(stem) || slugs.has(stem.split('-agent-')[0]))) continue;
      yield* addFile(`plans/${n}`, path.join(dir, 'plans', n));
      extras.plans++;
    }
    for (const n of await walk(path.join(dir, 'paste-cache'))) {
      if (n.includes('/') || !pastes.has(n.split('.')[0])) continue;
      yield* addFile(`paste-cache/${n}`, path.join(dir, 'paste-cache', n));
      extras['paste-cache']++;
    }
    const historySha = yield* addData('history.jsonl', history.map((l) => `${l}\n`).join(''));
    const globalSha = yield* addData('global-projects.json', '{}');
    const [logical, real = logical] = forms;
    const newest = convs.reduce((a, b) => (b.updatedAt > a.updatedAt ? b : a));
    yield* addData('manifest.json', JSON.stringify({
      format: TOP,
      format_version: 1,
      tool_version: 'chat-explorer',
      created_at: localIso(new Date()),
      source: {
        host: os.hostname(),
        user: os.userInfo().username,
        root: real,
        root_logical: logical,
        root_forms: forms,
        used_logical_root: logical !== real && projects.some((p) => p.root_form === logical),
        home: os.homedir(),
        claude_dir: dir,
        claude_version: newest.version || null,
        cleanup_period_days: await provider.cleanupSetting(),
      },
      projects,
      extras,
      history_entries: history.length,
      global_projects: [],
      files,
      history_sha256: historySha,
      global_projects_sha256: globalSha,
    }, null, 1));
    yield tar.end();
  }

  // 先寫到暫存檔，完成後才改成正式檔名，失敗或取消都不會留下不完整的打包檔
  const tmp = `${dest}.${randomId()}.partial`;
  try {
    await pipeline(archive, zlib.createGzip({ level: 6 }), fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 }), { signal });
    await fsp.rename(tmp, dest);
  } catch (e) {
    await fsp.rm(tmp, { force: true });
    throw e;
  }
  return { conversations: convs.length, folders: projects.length, size: (await fsp.stat(dest)).size };
}

module.exports = { pack, archiveName };
