'use strict';
// 解開對話打包檔（本工具或 claude_chat_migrate.py 產生的 .tar.gz）。
//
// 分三步：open 解到暫存資料夾並檢查完整性 → plan 比對這台機器上已有的對話 → apply 寫入。
// 打包檔視為不可信任的輸入：只接受已知類別的檔案，不會寫入 settings.json 等設定。

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { isUtf8 } = require('buffer');
const { pipeline } = require('stream/promises');
const { exists, isDir, realPath, readLines, rewriteLines, placeFile, randomId } = require('../../fsx');
const { readTar } = require('../../tar');
const { UUID, MAX_NAME, encode } = require('./paths');
const { loadLive } = require('./live');
const { readMeta, titleOf } = require('./scan');
const { makeRewriter } = require('./transfer');
const { TOP } = require('./pack');
const { t } = require('../../i18n');

const STAGING = '.chat-explorer-import-';
const DAY = 24 * 60 * 60 * 1000;
// 超過這個大小的非對話檔不做路徑改寫（避免超過字串長度上限）
const MAX_TEXT = 100 * 1024 * 1024;

const isLog = (rel) => /\.(jsonl|record)$/.test(rel);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const trimSep = (p) => p.replace(/[\\/]+$/, '');

function assertSafe(rel) {
  if (/[\\\0]/.test(rel) || rel.split('/').some((p) => p === '' || p === '.' || p === '..')) {
    throw new Error(t('errUnsafeArchivePath', { p: rel }));
  }
}

/** existing 與 incoming 的關係：same 相同、prefix existing 是 incoming 的前段、longer 反過來、diff 不同。 */
async function compareFiles(existing, incoming) {
  const [a, b] = await Promise.all([fsp.open(existing, 'r'), fsp.open(incoming, 'r')]);
  try {
    const [sa, sb] = [(await a.stat()).size, (await b.stat()).size];
    const n = Math.min(sa, sb);
    const [x, y] = [Buffer.alloc(1 << 20), Buffer.alloc(1 << 20)];
    for (let pos = 0; pos < n;) {
      const len = Math.min(x.length, n - pos);
      await Promise.all([a.read(x, 0, len, pos), b.read(y, 0, len, pos)]);
      if (x.compare(y, 0, len, 0, len)) return 'diff';
      pos += len;
    }
    return sa === sb ? 'same' : sa < sb ? 'prefix' : 'longer';
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
}

const isUnder = (p, base) => p === base || p.startsWith(`${base}/`);

/** 整理路徑對應：去掉無效、重複，以及可由較短規則推導出來的項目，並由長到短排序。 */
function normalizeMaps(pairs) {
  const seen = new Set();
  let maps = [];
  for (const [from, to] of pairs) {
    if (!from || !to || from === '/' || from === to || seen.has(from)) continue;
    if (!from.startsWith('/') || !to.startsWith('/') || /["\\\n\r\t]/.test(from + to)) continue;
    seen.add(from);
    maps.push([from, to]);
  }
  maps = maps.filter(([f, t]) => !maps.some(([f2, t2]) => f2 !== f && isUnder(f, f2) && t2 + f.slice(f2.length) === t));
  return maps.sort((a, b) => b[0].length - a[0].length);
}

/**
 * 路徑改寫，規則與 claude_chat_migrate.py 相同，兩個工具解開的結果才會一致。
 *   paths：絕對路徑前綴    names：projects/ 底下的專案資料夾名稱
 */
function pathRewriter(paths, names) {
  const pairs = names.filter(([from, to]) => from !== to).sort((a, b) => b[0].length - a[0].length);
  const nameMap = new Map(pairs);
  // 前面不能接路徑字元（但允許 JSON 跳脫的 \n、\t 等），後面不能接路徑名稱字元
  const parts = paths.map(([from, to]) => [to, `(?:(?<![A-Za-z0-9_.\\-])|(?<=\\\\[nrtbf]))${escapeRe(from)}(?![A-Za-z0-9_.\\-])`]);
  // projects/ 底下的專案名稱合併成單一分支並以 Map 查表，避免上百個變動長度 lookbehind 分支逐字元回溯
  const special = pairs.filter(([from]) => /[^A-Za-z0-9-]/.test(from));
  const nameAlts = [
    ...(special.length ? [special.map(([f]) => escapeRe(f)).join('|')] : []),
    ...(pairs.length > special.length ? ['[A-Za-z0-9-]+'] : []),
  ];
  const nameIdx = nameAlts.length ? parts.push([null, `(?<=projects[\\\\/]{1,8})(?:${nameAlts.join('|')})(?![A-Za-z0-9\\-])`]) - 1 : -1;
  if (!parts.length) return null;
  const needles = [...paths.map(([from]) => from), ...(nameIdx !== -1 ? ['projects'] : [])];
  const bufNeedles = needles.map((n) => Buffer.from(n, 'utf8'));
  const re = new RegExp(parts.map(([, p]) => `(${p})`).join('|'), 'g');
  const fn = (s) => {
    if (!needles.some((n) => s.includes(n))) return s;
    return s.replace(re, (match, ...args) => {
      const idx = args.slice(0, parts.length).findIndex((g) => g !== undefined);
      return idx === nameIdx ? (nameMap.get(match) ?? match) : parts[idx][0];
    });
  };
  fn.mayMatch = (buf) => bufNeedles.some((n) => buf.includes(n));
  return fn;
}

/** 依對應表換算路徑；不在任何一項底下時回傳 null。 */
function mapPath(maps, p) {
  for (const [from, to] of maps) {
    if (p === from) return to;
    if (p.startsWith(from) && /[\\/]/.test(p[from.length])) return path.join(to, ...p.slice(from.length + 1).split(/[\\/]/));
  }
  return null;
}

class Package {
  /** 解到暫存資料夾並檢查每個檔案的 SHA-256。用完要呼叫 dispose()。 */
  static async open(provider, file, { onProgress = () => {}, signal } = {}) {
    await fsp.mkdir(provider.dir, { recursive: true, mode: 0o700 });
    await Package.cleanLeftovers(provider.dir);
    const pkg = new Package(provider, path.join(provider.dir, STAGING + randomId()));
    await fsp.mkdir(path.join(pkg.staging, 'raw'), { recursive: true, mode: 0o700 });
    try {
      await pkg.extract(file, onProgress, signal);
      await pkg.inspect();
      return pkg;
    } catch (e) {
      await pkg.dispose();
      if (e.code === 'Z_DATA_ERROR' || e.code === 'Z_BUF_ERROR') throw new Error(t('errCorruptArchive'));
      throw e;
    }
  }

  /** 清掉上次異常結束留下的暫存資料夾；一天內的可能還在使用，不處理。 */
  static async cleanLeftovers(dir) {
    for (const n of (await fsp.readdir(dir)).filter((x) => x.startsWith(STAGING))) {
      const st = await fsp.stat(path.join(dir, n)).catch(() => null);
      if (st && Date.now() - st.mtimeMs > DAY) await fsp.rm(path.join(dir, n), { recursive: true, force: true });
    }
  }

  constructor(provider, staging) {
    this.provider = provider;
    this.staging = staging;
    this.files = new Map(); // 封存內的相對路徑 → { raw, sha256, mtime, mode, size }
  }

  dispose() {
    return fsp.rm(this.staging, { recursive: true, force: true });
  }

  async extract(file, onProgress, signal) {
    const { size: total } = await fsp.stat(file);
    const input = fs.createReadStream(file, { highWaterMark: 1 << 20 });
    const found = new Map();
    let n = 0;
    await pipeline(input, zlib.createGunzip({ chunkSize: 1 << 20 }), async (source) => {
      for await (const { name, size, body } of readTar(source)) {
        if (!name.startsWith(`${TOP}/`)) continue;
        const rel = name.slice(TOP.length + 1);
        assertSafe(rel);
        // 以編號命名，不受原檔名的長度或字元限制
        const raw = path.join(this.staging, 'raw', String(n++));
        const sha = crypto.createHash('sha256');
        const fh = await fsp.open(raw, 'wx', 0o600);
        try {
          for await (const chunk of body) {
            sha.update(chunk);
            await fh.writeFile(chunk);
            onProgress(input.bytesRead / total);
          }
        } finally {
          await fh.close();
        }
        found.set(rel, { raw, size, sha256: sha.digest('hex') });
      }
    }, { signal });
    this.found = found;
  }

  async inspect() {
    const entry = this.found.get('manifest.json');
    let m = null;
    try { m = JSON.parse(await fsp.readFile(entry.raw, 'utf8')); } catch { /* 下面會回報 */ }
    if (!m || m.format !== TOP || !m.source || !Array.isArray(m.projects)) throw new Error(t('errNotChatArchive'));
    if (m.format_version > 1) throw new Error(t('errNewerArchiveFormat'));
    const bad = [];
    for (const [rel, meta] of Object.entries(m.files || {})) {
      const f = this.found.get(`data/${rel}`);
      if (!f || f.sha256 !== meta.sha256) bad.push(rel);
      else this.files.set(rel, { ...f, mtime: Number(meta.mtime) || 0, mode: (Number(meta.mode) & 0o700) | 0o600 }); // 對話內容只給自己讀取
    }
    const history = this.found.get('history.jsonl');
    if (m.history_sha256 && (!history || history.sha256 !== m.history_sha256)) bad.push('history.jsonl');
    if (bad.length) throw new Error(t('errChecksumMismatch', { n: bad.length }));
    this.manifest = m;

    this.projects = new Map();
    for (const p of m.projects) {
      if (typeof p.name !== 'string') throw new Error(t('errNotChatArchive'));
      assertSafe(p.name);
      if (p.rel) assertSafe(p.rel);
      this.projects.set(p.name, p);
    }
    this.sessions = [];
    for (const rel of this.files.keys()) {
      const [cat, project, name, ...rest] = rel.split('/');
      if (cat !== 'projects' || rest.length || !name || !name.endsWith('.jsonl') || !UUID.test(name.slice(0, -6)) || !this.projects.has(project)) continue;
      // 沒有任何訊息的對話不會出現在清單上，也不必還原
      const { raw, size } = this.files.get(rel);
      const meta = await readMeta(raw, { size });
      if (!meta.hasMessages && !meta.lastPrompt) continue;
      const id = name.slice(0, -6);
      const origin = m.origins && m.origins[id];
      this.sessions.push({ id, project, rel, origin: typeof origin === 'string' ? trimSep(origin) : null });
    }
    if (!this.sessions.length) throw new Error(t('errEmptyArchive'));
    const s = m.source;
    this.info = {
      conversations: this.sessions.length,
      bytes: [...this.files.values()].reduce((a, f) => a + f.size, 0),
      host: s.host || '',
      user: s.user || '',
      root: s.root || '',
      createdAt: Date.parse(m.created_at) || 0,
      keepFolders: m.projects.some((p) => p.rel || p.rel === null),
    };
  }

  /**
   * 比對目的地，回傳 { create, update, same, clash, blocked, fill, missing }。
   *   clash   這台機器上已有相同編號、但內容不同或位於其他資料夾的對話
   *   blocked 路徑太長而無法放置的對話所屬的資料夾
   *   fill    已有的對話中缺少、可以補上的附屬資料個數
   *   missing 目的地底下不存在的子資料夾
   */
  async plan(folder) {
    const { provider } = this;
    const source = this.manifest.source;
    this.roots = (Array.isArray(source.root_forms) && source.root_forms.length ? source.root_forms : [source.root])
      .filter((f) => typeof f === 'string' && f).map((f) => trimSep(f) || f);
    this.dst = await realPath(folder);
    this.names = new Map();
    const missing = [];
    const blocked = new Map(); // 專案名稱 → { folder, reason }
    for (const p of this.projects.values()) {
      if (typeof p.rel !== 'string') {
        // 只有記憶、沒有對話，而且資料夾已不存在的專案，只能依名稱換算
        this.names.set(p.name, encode(trimSep(this.dst)) + p.name.slice(encode(trimSep(p.root_form || source.root)).length));
        continue;
      }
      const target = path.join(this.dst, ...p.rel.split('/'));
      try {
        this.names.set(p.name, encode(target).length > MAX_NAME ? (await provider.destination(target)).project : encode(target));
      } catch (e) {
        blocked.set(p.name, { folder: target, reason: e.message });
        continue;
      }
      if (p.rel && !(await isDir(target))) missing.push(target);
    }

    // 來源根目錄在這台機器上不存在，代表換了機器：對話內容中的舊路徑也一併換掉。
    // 仍存在時，內容提到的檔案都還在原處，只改定位用的欄位
    this.here = false;
    for (const f of this.roots) this.here = this.here || await isDir(f);
    this.contexts = new Map();
    this.base = await this.context(null);
    this.group();

    const located = new Set();
    for (const p of await provider.scanner.names()) {
      for (const n of await fsp.readdir(path.join(provider.projects, p)).catch(() => [])) if (n.endsWith('.jsonl')) located.add(n.slice(0, -6));
    }
    const counts = { create: 0, update: 0, same: 0, clash: 0, blocked: [], fill: 0, missing };
    for (const s of this.sessions) {
      if (blocked.has(s.project)) {
        s.status = 'blocked';
        counts.blocked.push(blocked.get(s.project));
        continue;
      }
      s.context = await this.context(s.origin);
      s.file = path.join(provider.projects, this.names.get(s.project), `${s.id}.jsonl`);
      s.sameFolder = await exists(s.file);
      if (s.sameFolder) {
        const tmp = path.join(this.staging, 'compare');
        await this.write(s.rel, tmp, { context: s.context });
        const c = await compareFiles(s.file, tmp);
        await fsp.rm(tmp);
        // 這裡的內容比較新或相同就不必動；只是打包檔的前段時可以安全更新，除非正在使用
        s.status = c === 'same' || c === 'longer' ? 'same' : c === 'prefix' && await this.idle(s) ? 'update' : 'clash';
      } else {
        s.status = located.has(s.id) ? 'clash' : 'create';
      }
      located.add(s.id);
      counts[s.status]++;
    }

    const ids = new Map(this.sessions.map((s) => [s.id, s.status === 'same' ? s.id : null]));
    const wanted = [...this.shared, ...this.sessions.filter((s) => s.status === 'same').flatMap((s) => this.attachments(s, s.id))];
    for (const [, dest] of wanted) if (!(await exists(dest))) counts.fill++;
    counts.fill += (await this.historyLines(ids)).length;
    return counts;
  }

  /**
   * 路徑換算規則 { sub, cwds, hints }。origin 是不保留結構的打包檔中，對話原本的資料夾：
   * 它對應目的地本身，其他路徑則依目的地與原根目錄的關係推算。
   */
  async context(origin) {
    if (this.contexts.has(origin)) return this.contexts.get(origin);
    const { dst, roots, here } = this;
    const source = this.manifest.source;
    let root = dst; // 原根目錄對應的位置；無法得知時為 null
    const rel = origin === null ? null : roots.map((f) => mapPath([[f, '.']], origin)).find((x) => x !== null);
    if (rel && rel !== '.') {
      if (dst.endsWith(path.sep + rel)) root = dst.slice(0, -rel.length - 1) || path.sep;
      else if (!(await isDir(path.join(dst, rel)))) root = null;
    }
    const maps = [[source.claude_dir, this.provider.dir]];
    if (!here) {
      maps.unshift(...(root ? roots.map((f) => [f, root]) : [[origin, dst]]));
      maps.push([source.home, os.homedir()]);
    }
    const cwds = origin === null ? roots.map((f) => [f, dst]) : [[origin, dst], ...(root && !here ? roots.map((f) => [f, root]) : [])];
    cwds.sort((a, b) => b[0].length - a[0].length);
    const context = {
      sub: pathRewriter(normalizeMaps(maps), [...this.names]),
      cwds,
      hints: cwds.flatMap(([f]) => ['cwd', 'relocatedCwd'].map((k) => Buffer.from(`"${k}":${JSON.stringify(f).slice(0, -1)}`, 'utf8'))),
    };
    this.contexts.set(origin, context);
    return context;
  }

  /** 依對話分組附屬檔案；shared 是與個別對話無關的 [封存內的相對路徑, 目的地]。 */
  group() {
    const { provider } = this;
    this.extras = new Map();
    this.shared = [];
    for (const rel of this.files.keys()) {
      const parts = rel.split('/');
      let id = null;
      if (parts[0] === 'projects' && parts.length > 3 && UUID.test(parts[2])) id = `${parts[1]}/${parts[2]}`;
      else if (/^(file-history|tasks)$/.test(parts[0]) && parts.length > 2) id = parts[1];
      else if (parts[0] === 'todos' && parts.length === 2) id = parts[1].slice(0, 36);
      else if (/^(plans|paste-cache)$/.test(parts[0]) && parts.length === 2) this.shared.push([rel, path.join(provider.dir, ...parts)]);
      else if (parts[0] === 'projects' && parts[2] === 'memory' && parts.length > 3 && this.names.has(parts[1])) {
        this.shared.push([rel, path.join(provider.projects, this.names.get(parts[1]), ...parts.slice(2))]);
      }
      if (!id) continue;
      if (!this.extras.has(id)) this.extras.set(id, []);
      this.extras.get(id).push(rel);
    }
  }

  /** 對話的附屬檔案 [封存內的相對路徑, 目的地]；id 是寫入後的編號。 */
  attachments(s, id) {
    const { provider } = this;
    const side = (this.extras.get(`${s.project}/${s.id}`) || [])
      .map((rel) => [rel, path.join(provider.projects, this.names.get(s.project), id, ...rel.split('/').slice(3))]);
    return side.concat((this.extras.get(s.id) || []).map((rel) => {
      const [cat, , ...rest] = rel.split('/');
      return [rel, cat === 'todos' ? path.join(provider.dir, cat, rel.slice(6).split(s.id).join(id)) : path.join(provider.dir, cat, id, ...rest)];
    }));
  }

  /** 目的地的對話目前確定沒有在使用。 */
  async idle(s) {
    const st = await fsp.stat(s.file).catch(() => null);
    return !!st && (await loadLive(this.provider.dir))(s.id, st.mtimeMs) === 'idle';
  }

  line(buf, { sub, cwds, hints }) {
    const hitSub = sub && (!sub.mayMatch || sub.mayMatch(buf));
    const hitHint = hints.some((h) => buf.includes(h));
    if (!hitSub && !hitHint) return buf;
    const before = buf.toString('utf8');
    let after = hitSub ? sub(before) : before;
    if (hitHint) {
      try {
        const old = JSON.parse(before);
        const o = JSON.parse(after);
        let changed = false;
        for (const k of ['cwd', 'relocatedCwd']) {
          const want = typeof old[k] === 'string' ? mapPath(cwds, old[k]) : null;
          if (want !== null && o[k] !== want) { o[k] = want; changed = true; }
        }
        if (changed) after = JSON.stringify(o);
      } catch { /* 不完整的行保持原樣 */ }
    }
    return after === before ? buf : Buffer.from(after, 'utf8');
  }

  /** 把打包檔中的一個檔案改寫後寫到 out。copy 是換新編號用的改寫器。 */
  async write(rel, out, { context = this.base, copy = null } = {}) {
    const f = this.files.get(rel);
    const verbatim = /^(file-history|paste-cache)\//.test(rel) || (!isLog(rel) && f.size > MAX_TEXT);
    if (!verbatim && isLog(rel)) {
      await rewriteLines(f.raw, out, (buf, terminated) => (copy ? copy.line(this.line(buf, context), terminated) : this.line(buf, context)));
    } else {
      let data = verbatim ? null : await fsp.readFile(f.raw);
      if (data && (context.sub || copy) && isUtf8(data)) {
        const before = data.toString('utf8');
        let after = context.sub ? context.sub(before) : before;
        if (copy && rel.endsWith('.json')) after = copy.text(after);
        if (after !== before) data = after;
      }
      if (data) await fsp.writeFile(out, data, { flag: 'wx' });
      else await fsp.copyFile(f.raw, out);
    }
    await fsp.chmod(out, f.mode);
    await fsp.utimes(out, f.mtime, f.mtime);
  }

  /**
   * 寫入 plan() 的結果。copyClashes 為真時，把 clash 的對話另存成新編號的副本，否則略過。
   * 可以重複執行：已經寫入的下次會視為相同，只補上缺少的附屬資料。
   */
  async apply({ copyClashes = false, onProgress = () => {} } = {}) {
    const { provider } = this;
    const result = { created: 0, updated: 0, copied: 0, skipped: 0, same: 0, changed: 0, blocked: 0, filled: 0, keptMemory: 0, refreshed: 0, files: [] };
    const stage = path.join(this.staging, 'stage');
    await fsp.mkdir(stage, { recursive: true, mode: 0o700 });
    const installed = [];
    /** 改寫後放到正式位置；已存在時依 overwrite 決定，回傳是否有寫入。 */
    const install = async ([rel, dest], { overwrite = false, ...options } = {}) => {
      if (!overwrite && await exists(dest)) return false;
      const tmp = path.join(stage, randomId());
      await this.write(rel, tmp, options);
      await fsp.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
      await placeFile(tmp, dest);
      installed.push(dest);
      return true;
    };

    /** 新增或另存副本。主檔最後才放：中途失敗時清單上不會出現不完整的對話。 */
    const create = async (s, id) => {
      const project = this.names.get(s.project);
      const copy = id === s.id ? null : makeRewriter({ oldCwd: null, newCwd: '', oldProject: project, newProject: project, oldId: s.id, newId: id });
      const main = path.join(provider.projects, project, `${id}.jsonl`);
      for (const a of this.attachments(s, id)) await install(a, { context: s.context, copy });
      const tmp = path.join(stage, randomId());
      await this.write(s.rel, tmp, { context: s.context, copy });
      await fsp.mkdir(path.dirname(main), { recursive: true, mode: 0o700 });
      await placeFile(tmp, main);
      if (copy && s.sameFolder) await this.markCopy(main, id);
      result.files.push(main);
    };

    /** 更新成較新的版本。確認視窗開著時對話可能又有新內容，所以覆寫前重新檢查；不能更新時回傳 false。 */
    const update = async (s) => {
      const tmp = path.join(stage, randomId());
      await this.write(s.rel, tmp, { context: s.context });
      const safe = async () => await exists(s.file) && await compareFiles(s.file, tmp) === 'prefix' && await this.idle(s);
      if (await safe()) {
        for (const a of this.attachments(s, s.id)) await install(a, { context: s.context, overwrite: !a[0].startsWith('file-history/') });
        if (await safe()) {
          await placeFile(tmp, s.file);
          result.files.push(s.file);
          return true;
        }
      }
      await fsp.rm(tmp, { force: true });
      return false;
    };

    const ids = new Map(); // 原編號 → 寫入後的編號；略過的為 null
    let n = 0;
    for (const s of this.sessions) {
      let action = s.status;
      if (action === 'update' && !(await update(s))) action = 'changed';
      if (action === 'create' && await exists(s.file)) action = 'changed';
      if (action === 'changed') {
        result.changed++;
        s.sameFolder = true;
        action = 'clash';
      }
      if (action === 'clash') action = copyClashes ? 'copy' : 'skip';
      const id = action === 'copy' ? crypto.randomUUID() : s.id;
      if (action === 'create' || action === 'copy') await create(s, id);
      if (action === 'same') for (const a of this.attachments(s, id)) if (await install(a, { context: s.context })) result.filled++;
      if (action === 'skip' || action === 'blocked') {
        if (!ids.has(s.id)) ids.set(s.id, null);
      } else {
        ids.set(s.id, id);
      }
      result[{ create: 'created', update: 'updated', copy: 'copied', skip: 'skipped', same: 'same', blocked: 'blocked' }[action]]++;
      onProgress(++n / this.sessions.length);
    }

    for (const a of this.shared) {
      if (await install(a)) { result.filled++; continue; }
      if (!a[0].startsWith('projects/')) continue;
      const tmp = path.join(stage, randomId());
      await this.write(a[0], tmp);
      if (await compareFiles(a[1], tmp) !== 'same') result.keptMemory++;
    }
    result.filled += await this.addHistory(ids);
    result.refreshed = await provider.keepAlive(result.files, installed);
    return result;
  }

  /** 與原本的對話在同一個資料夾時改標題，否則清單上會有兩個一模一樣的項目。 */
  async markCopy(file, id) {
    const st = await fsp.stat(file); // 附加標題後沿用原本的時間
    const customTitle = t('copyTitle', { title: titleOf(await readMeta(file, st)) });
    await fsp.appendFile(file, `${JSON.stringify({ type: 'custom-title', customTitle, sessionId: id })}\n`);
    await this.provider.writeTitleFile(file, customTitle);
    await fsp.utimes(file, st.atime, st.mtime);
  }

  /** 打包檔中還沒有寫入的輸入歷史。ids 是原編號 → 寫入後的編號，null 代表不寫入。 */
  async historyLines(ids) {
    const entry = this.found.get('history.jsonl');
    if (!entry || !entry.size) return [];
    const seen = new Set();
    try {
      for await (const { buf } of readLines(path.join(this.provider.dir, 'history.jsonl'))) {
        if (buf.length) seen.add(buf.toString('utf8'));
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    if (!this.archiveHistory) {
      this.archiveHistory = [];
      for await (const { buf } of readLines(entry.raw)) {
        if (buf.length) this.archiveHistory.push(buf.toString('utf8'));
      }
    }
    const { sub, cwds } = this.base;
    const add = [];
    for (const line of this.archiveHistory) {
      let old;
      let o;
      let text = sub ? sub(line) : line;
      try { old = JSON.parse(line); o = JSON.parse(text); } catch { continue; }
      if (!o || typeof o !== 'object') continue;
      const id = ids.get(o.sessionId);
      if (id === null) continue;
      const project = typeof old.project === 'string' ? mapPath(cwds, old.project) : null;
      if ((project && project !== o.project) || (id && id !== o.sessionId)) text = JSON.stringify({ ...o, ...(project && { project }), ...(id && { sessionId: id }) });
      if (!seen.has(text)) { seen.add(text); add.push(text); }
    }
    return add;
  }

  /** 補上輸入歷史。只在檔尾附加，不重寫檔案，執行中的 claude 同時寫入也不會遺失。回傳新增的筆數。 */
  async addHistory(ids) {
    const add = await this.historyLines(ids);
    if (!add.length) return 0;
    const file = path.join(this.provider.dir, 'history.jsonl');
    const st = await fsp.stat(file).catch(() => null);
    let gap = '';
    if (st && st.size) {
      const fh = await fsp.open(file, 'r');
      const last = Buffer.alloc(1);
      try { await fh.read(last, 0, 1, st.size - 1); } finally { await fh.close(); }
      if (last[0] !== 10) gap = '\n';
    }
    await fsp.appendFile(file, `${gap}${add.join('\n')}\n`, { mode: 0o600 });
    return add.length;
  }
}

module.exports = { Package };
