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
const { relUnder, isDir, mapLimit, readLines, rewriteLines, randomId } = require('../../fsx');
const { UUID, MAX_NAME, encode, matchesName, mayBeUnder, findOnDisk } = require('./paths');
const { makeRewriter, copyTree } = require('./transfer');
const tar = require('../../tar');
const { t } = require('../../i18n');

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
 * 保留資料夾結構：每個專案資料夾原樣收入，連同專案記憶。partial 代表只打包選取的對話，
 * 這時只收對話本身。
 * 回傳 { projects, ids, total, steps }；steps 依序執行，各回傳要收入的 [封存內的相對路徑, 實際路徑]。
 */
async function keepLayout({ scanner }, forms, convs, partial) {
  const projects = [];
  const ids = new Set();
  const entries = [];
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
    const files = (await walk(pdir)).filter((rel) => {
      const id = rel.split('/')[0].replace(/\.jsonl$/, '');
      return partial ? selected.has(id) : !outside.has(id);
    });
    const own = new Set();
    const sizes = await mapLimit(files, 16, (rel) => fsp.stat(path.join(pdir, rel)).then((s) => s.size, () => 0));
    let bytes = 0;
    for (const [i, rel] of files.entries()) {
      entries.push([`projects/${name}/${rel}`, path.join(pdir, rel)]);
      bytes += sizes[i];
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
  const memoryOnly = partial ? [] : await memoryProjects(scanner, forms, new Set(byProject.keys()));
  for (const { name, form, folder } of memoryOnly) {
    const pdir = path.join(scanner.projects, name);
    const files = await walk(pdir, 'memory');
    let bytes = 0;
    for (const rel of files) {
      entries.push([`projects/${name}/${rel}`, path.join(pdir, rel)]);
      bytes += (await fsp.stat(path.join(pdir, rel)).catch(() => ({ size: 0 }))).size;
    }
    projects.push({
      name, status: folder ? 'exact' : 'unverified', root_form: form, path: folder, rel: folder && relUnder(form, folder).split(path.sep).join('/'),
      sessions: 0, session_ids: [], files: files.length, bytes,
    });
  }
  return { projects, ids, memoryOnly: memoryOnly.length, total: projects.reduce((a, p) => a + p.bytes, 0), steps: [async () => entries] };
}

/** 根目錄底下已經沒有對話、只剩專案記憶的資料夾。資料夾還在時附上實際路徑。 */
async function memoryProjects(scanner, forms, known) {
  const out = [];
  for (const name of (await scanner.names()).sort()) {
    const form = forms.find((f) => mayBeUnder(f, name));
    if (known.has(name) || !form || !/^[A-Za-z0-9-]+$/.test(name)) continue;
    if (!(await walk(path.join(scanner.projects, name), 'memory')).length) continue;
    if ((await scanner.project(name)).length) continue; // 對話屬於根目錄以外的資料夾
    const folder = await findOnDisk(form, name);
    // 名稱中的 - 可能是任何符號，例如 /proj-b 與 /proj/b；確定位於根目錄以外的不收
    if (!folder && await findOnDisk(path.parse(form).root, name)) continue;
    out.push({ name, form, folder });
  }
  return out;
}

/**
 * 不保留資料夾結構：所有對話都改屬根目錄本身，還原時就會全部放進同一個資料夾。
 * 專案記憶屬於資料夾而不是對話，合在一起會互相覆蓋，所以不收。
 * 對話中的工作目錄保持原樣，另外在 origins 記錄每個對話原本的資料夾，解開時才能正確換算路徑。
 */
async function flatLayout({ scanner }, forms, convs) {
  const root = forms[forms.length - 1]; // 解析符號連結後的路徑，與 Claude Code 的記錄方式一致
  const name = encode(root);
  const project = { name, status: 'exact', root_form: root, path: root, rel: '', sessions: convs.length, session_ids: [], files: 0, bytes: 0 };
  const ids = new Set();
  const steps = [];
  const origins = {};
  let total = 0;
  for (const c of convs) {
    const src = c.file.slice(0, -6);
    // 手動複製過的檔案可能讓同一個編號出現在兩個資料夾，合在一起時要換新編號
    const id = ids.has(c.id) ? crypto.randomUUID() : c.id;
    ids.add(id);
    project.session_ids.push(id);
    origins[id] = c.folder;
    total += c.size;
    steps.push(async (work) => {
      let main = c.file;
      let side = src;
      if (c.project !== name || id !== c.id) {
        const rw = makeRewriter({ oldCwd: null, newCwd: root, oldProject: c.project, newProject: name, oldId: c.id, newId: id });
        main = path.join(work, 'main.jsonl');
        side = path.join(work, 'side');
        await fsp.mkdir(work, { mode: 0o700 });
        try {
          await rewriteLines(c.file, main, rw.line);
        } catch (e) {
          if (e.code !== 'ENOENT') throw e;
          project.sessions--; // 打包途中被刪除
          return [];
        }
        if (await isDir(src)) await copyTree(src, side, rw);
      }
      const entries = [[`projects/${name}/${id}.jsonl`, main]];
      for (const rel of await walk(side)) entries.push([`projects/${name}/${id}/${rel}`, path.join(side, rel)]);
      project.files += entries.length;
      return entries;
    });
  }
  return { projects: [project], ids, origins, memoryOnly: 0, total, steps };
}

/**
 * @param {{ dir: string, scanner: import('./scan').Scanner }} provider
 * @param {string[]} forms 根目錄的不同寫法（原路徑、解析符號連結後的路徑）
 * @param {string} dest 輸出檔案
 * @param {{ keepFolders?: boolean, only?: Set<string> }} options only 是要打包的對話檔路徑，省略時打包全部
 */
async function pack(provider, forms, dest, { keepFolders = false, only, onProgress = () => {}, signal } = {}) {
  const { dir, scanner } = provider;
  const convs = (await scanner.scan(forms)).filter((c) => !only || only.has(c.file));
  if (!convs.length) throw new Error(t('errNothingToPack'));
  const { projects, ids, origins, memoryOnly, total, steps } = await (keepFolders ? keepLayout : flatLayout)(provider, forms, convs, !!only);

  // ---- 其他相關資料 ----
  const entries = [];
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
  try {
    for await (const { buf } of readLines(path.join(dir, 'history.jsonl'), { signal })) {
      if (!buf.length) continue;
      const line = buf.toString('utf8');
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (!o || typeof o.project !== 'string' || !forms.some((f) => relUnder(f, o.project) !== null)) continue;
      if (only && !ids.has(o.sessionId)) continue;
      collect(line);
      history.push(keepFolders || o.project === projects[0].path ? line : JSON.stringify({ ...o, project: projects[0].path }));
    }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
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
        if (!bytesRead) throw new Error(t('errFileShrunk', { p: src }));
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
    const work = path.join(tmp, 'work');
    for (const step of steps) {
      for (const [rel, src] of await step(work)) yield* addFile(rel, src);
      await fsp.rm(work, { recursive: true, force: true });
    }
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
    const retention = await provider.retention();
    const newest = convs.reduce((a, b) => (b.updatedAt > a.updatedAt ? b : a));
    yield* addData('manifest.json', JSON.stringify({
      format: TOP,
      format_version: 1,
      tool_version: 'chat-explorer',
      keep_folders: keepFolders,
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
        cleanup_period_days: retention.source === 'default' ? null : retention.days,
      },
      projects,
      origins,
      extras,
      history_entries: history.length,
      global_projects: [],
      files,
      history_sha256: historySha,
      global_projects_sha256: globalSha,
    }, null, 1));
    yield tar.end();
  }

  // 先寫到旁邊的暫存資料夾，完成後才改成正式檔名，失敗或取消都不會留下不完整的打包檔
  const tmp = `${dest}.${randomId()}.partial`;
  const out = path.join(tmp, 'archive');
  await fsp.mkdir(tmp, { mode: 0o700 });
  try {
    await pipeline(archive, zlib.createGzip({ level: 6, chunkSize: 1 << 20 }), fs.createWriteStream(out, { flags: 'wx', mode: 0o600 }), { signal });
    await fsp.rename(out, dest);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
  return { conversations: keepFolders ? convs.length : projects[0].sessions, folders: projects.length, memoryOnly, size: (await fsp.stat(dest)).size };
}

module.exports = { TOP, pack, archiveName };
