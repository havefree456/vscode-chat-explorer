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
const { exists, isDir, realPath, rewriteLines, randomId } = require('../../fsx');
const { readTar } = require('../../tar');
const { UUID, MAX_NAME, encode } = require('./paths');
const { loadLive } = require('./live');
const { readMeta, titleOf } = require('./scan');
const { makeRewriter } = require('./transfer');
const { TOP } = require('./pack');

const STAGING = '.chat-explorer-import-';
const DAY = 24 * 60 * 60 * 1000;
// 超過這個大小的非對話檔不做路徑改寫（避免超過字串長度上限）
const MAX_TEXT = 100 * 1024 * 1024;

const isLog = (rel) => /\.(jsonl|record)$/.test(rel);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const trimSep = (p) => p.replace(/[\\/]+$/, '');

function assertSafe(rel) {
  if (/[\\\0]/.test(rel) || rel.split('/').some((p) => p === '' || p === '.' || p === '..')) {
    throw new Error(`打包檔含有不安全的路徑：${rel}`);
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
  const rules = [
    // 前面不能接路徑字元（但允許 JSON 跳脫的 \n、\t 等），後面不能接路徑名稱字元
    ...paths.map(([from, to]) => [from, to, `(?:(?<![A-Za-z0-9_.\\-])|(?<=\\\\[nrtbf]))${escapeRe(from)}(?![A-Za-z0-9_.\\-])`]),
    ...names.filter(([from, to]) => from !== to).map(([from, to]) => [from, to, `(?<=projects[\\\\/]{1,8})${escapeRe(from)}(?![A-Za-z0-9\\-])`]),
  ].sort((a, b) => b[0].length - a[0].length);
  if (!rules.length) return null;
  const re = new RegExp(rules.map(([, , p]) => `(${p})`).join('|'), 'g');
  return (s) => s.replace(re, (...m) => rules[m.slice(1, rules.length + 1).findIndex((g) => g !== undefined)][1]);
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
      if (e.code === 'Z_DATA_ERROR' || e.code === 'Z_BUF_ERROR') throw new Error('打包檔損毀，或不是 .tar.gz 格式。');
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
    const input = fs.createReadStream(file);
    const found = new Map();
    let n = 0;
    await pipeline(input, zlib.createGunzip(), async (source) => {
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
    if (!m || m.format !== TOP || !m.source || !Array.isArray(m.projects)) throw new Error('這不是對話打包檔。');
    if (m.format_version > 1) throw new Error('這個打包檔由較新的版本產生，請先更新對話總管。');
    const bad = [];
    for (const [rel, meta] of Object.entries(m.files || {})) {
      const f = this.found.get(`data/${rel}`);
      if (!f || f.sha256 !== meta.sha256) bad.push(rel);
      else this.files.set(rel, { ...f, mtime: Number(meta.mtime) || 0, mode: (Number(meta.mode) & 0o777) | 0o600 });
    }
    const history = this.found.get('history.jsonl');
    if (m.history_sha256 && (!history || history.sha256 !== m.history_sha256)) bad.push('history.jsonl');
    if (bad.length) throw new Error(`打包檔損毀，${bad.length} 個檔案的內容不符。請重新複製打包檔。`);
    this.manifest = m;

    this.projects = new Map();
    for (const p of m.projects) {
      if (typeof p.name !== 'string') throw new Error('這不是對話打包檔。');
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
      if (meta.hasMessages || meta.lastPrompt) this.sessions.push({ id: name.slice(0, -6), project, rel });
    }
    if (!this.sessions.length) throw new Error('這個打包檔裡沒有對話。');
    const s = m.source;
    this.info = {
      conversations: this.sessions.length,
      bytes: [...this.files.values()].reduce((a, f) => a + f.size, 0),
      host: s.host || '',
      user: s.user || '',
      root: s.root || '',
      createdAt: Date.parse(m.created_at) || 0,
      keepFolders: m.projects.some((p) => p.rel),
    };
  }

  /**
   * 比對目的地，回傳 { create, update, same, clash, missing }。
   *   clash   這台機器上已有相同編號、但內容不同或位於其他資料夾的對話
   *   missing 目的地底下不存在的子資料夾
   */
  async plan(folder) {
    const { provider, manifest } = this;
    const source = manifest.source;
    const forms = (Array.isArray(source.root_forms) && source.root_forms.length ? source.root_forms : [source.root]).filter((f) => typeof f === 'string' && f);
    const dst = await realPath(folder);
    this.dst = dst;
    this.names = new Map();
    const missing = [];
    for (const p of this.projects.values()) {
      if (typeof p.rel !== 'string') {
        // 只有記憶、沒有對話的專案，只能依名稱換算
        this.names.set(p.name, encode(trimSep(dst)) + p.name.slice(encode(trimSep(p.root_form || source.root)).length));
        continue;
      }
      const target = path.join(dst, ...p.rel.split('/'));
      this.names.set(p.name, encode(target).length > MAX_NAME ? (await provider.destination(target)).project : encode(target));
      if (p.rel && !(await isDir(target))) missing.push(target);
    }

    // 來源根目錄在這台機器上不存在，代表換了機器：對話內容中的舊路徑也一併換掉。
    // 仍存在時，內容提到的檔案都還在原處，只改定位用的欄位
    let here = false;
    for (const f of forms) here = here || await isDir(f);
    const maps = [[source.claude_dir, provider.dir]];
    if (!here) maps.unshift(...forms.map((f) => [f, dst]));
    if (!here) maps.push([source.home, os.homedir()]);
    this.sub = pathRewriter(normalizeMaps(maps), [...this.names]);
    this.forms = forms.map(trimSep).filter((f) => f !== trimSep(dst));

    const located = new Set();
    for (const p of await fsp.readdir(provider.projects).catch(() => [])) {
      for (const n of await fsp.readdir(path.join(provider.projects, p)).catch(() => [])) if (n.endsWith('.jsonl')) located.add(n.slice(0, -6));
    }
    const live = await loadLive(provider.dir);
    const counts = { create: 0, update: 0, same: 0, clash: 0, missing };
    for (const s of this.sessions) {
      const file = path.join(provider.projects, this.names.get(s.project), `${s.id}.jsonl`);
      const st = await fsp.stat(file).catch(() => null);
      s.sameFolder = !!st;
      if (st) {
        const tmp = path.join(this.staging, 'compare');
        await this.write(s.rel, tmp, null);
        const c = await compareFiles(file, tmp);
        await fsp.rm(tmp);
        // 這裡的內容比較新或相同就不必動；只是打包檔的前段時可以安全更新，除非正在使用
        s.status = c === 'same' || c === 'longer' ? 'same' : c === 'prefix' && live(s.id, st.mtimeMs) === 'idle' ? 'update' : 'clash';
      } else {
        s.status = located.has(s.id) ? 'clash' : 'create';
      }
      located.add(s.id);
      counts[s.status]++;
    }
    return counts;
  }

  /** 舊根目錄底下的 cwd 換成目的地底下的對應路徑；不在根目錄底下時回傳 null。 */
  mapCwd(cwd) {
    for (const f of this.forms) {
      if (cwd === f) return this.dst;
      if (cwd.startsWith(f) && /[\\/]/.test(cwd[f.length])) return path.join(this.dst, ...cwd.slice(f.length + 1).split(/[\\/]/));
    }
    return null;
  }

  line(buf) {
    let raw = buf;
    if (this.sub) {
      const before = buf.toString('utf8');
      const after = this.sub(before);
      if (after !== before) raw = Buffer.from(after, 'utf8');
    }
    if (this.forms.some((f) => raw.includes(`"cwd":${JSON.stringify(f).slice(0, -1)}`))) {
      try {
        const o = JSON.parse(raw.toString('utf8'));
        const cwd = typeof o.cwd === 'string' ? this.mapCwd(o.cwd) : null;
        if (cwd) return Buffer.from(JSON.stringify({ ...o, cwd }), 'utf8');
      } catch { /* 不完整的行保持原樣 */ }
    }
    return raw;
  }

  /** 把打包檔中的一個檔案改寫後寫到 out。copy 是換新編號用的改寫器。 */
  async write(rel, out, copy, extra = []) {
    const f = this.files.get(rel);
    const verbatim = /^(file-history|paste-cache)\//.test(rel) || (!isLog(rel) && f.size > MAX_TEXT);
    if (!verbatim && isLog(rel)) {
      await rewriteLines(f.raw, out, (buf, terminated) => (copy ? copy.line(this.line(buf), terminated) : this.line(buf)), extra);
    } else {
      let data = verbatim ? null : await fsp.readFile(f.raw);
      if (data && (this.sub || copy) && isUtf8(data)) {
        const before = data.toString('utf8');
        let after = this.sub ? this.sub(before) : before;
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
   * 可以重複執行：已經寫入的下次會視為相同。
   */
  async apply({ copyClashes = false, onProgress = () => {} } = {}) {
    const { provider } = this;
    const result = { created: 0, updated: 0, copied: 0, skipped: 0, same: 0, keptMemory: 0, refreshed: 0, files: [] };
    const stage = path.join(this.staging, 'stage');
    await fsp.mkdir(stage, { mode: 0o700 });
    /** 改寫後放到正式位置；已存在時依 overwrite 決定，回傳是否有寫入。 */
    const install = async (rel, dest, { overwrite = false, copy = null, extra } = {}) => {
      if (!overwrite && await exists(dest)) return false;
      const tmp = path.join(stage, randomId());
      await this.write(rel, tmp, copy, extra);
      await fsp.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
      await fsp.rename(tmp, dest);
      return true;
    };

    // 依對話分組附屬檔案，避免每個對話都走訪全部檔案
    const extras = new Map();
    const shared = [];
    for (const rel of this.files.keys()) {
      const parts = rel.split('/');
      let id = null;
      if (parts[0] === 'projects' && parts.length > 3 && UUID.test(parts[2])) id = `${parts[1]}/${parts[2]}`;
      else if (/^(file-history|tasks)$/.test(parts[0]) && parts.length > 2) id = parts[1];
      else if (parts[0] === 'todos' && parts.length === 2) id = parts[1].slice(0, 36);
      else if (/^(plans|paste-cache)$/.test(parts[0]) ? parts.length === 2 : parts[0] === 'projects' && parts[2] === 'memory' && parts.length > 3) shared.push(rel);
      if (id) extras.set(id, [...(extras.get(id) || []), rel]);
    }

    const ids = new Map(); // 原編號 → 寫入後的編號；略過的為 null
    let n = 0;
    for (const s of this.sessions) {
      const action = s.status === 'clash' ? (copyClashes ? 'copy' : 'skip') : s.status;
      if (action === 'skip') { result.skipped++; if (!ids.has(s.id)) ids.set(s.id, null); }
      if (action === 'same') { result.same++; ids.set(s.id, s.id); }
      if (action !== 'skip' && action !== 'same') {
        const project = this.names.get(s.project);
        const id = action === 'copy' ? crypto.randomUUID() : s.id;
        const copy = action === 'copy' ? makeRewriter({ oldCwd: null, newCwd: '', oldProject: project, newProject: project, oldId: s.id, newId: id }) : null;
        const overwrite = action === 'update';
        const dir = path.join(provider.projects, project);
        const main = path.join(dir, `${id}.jsonl`);
        const side = extras.get(`${s.project}/${s.id}`) || [];
        for (const rel of side) await install(rel, path.join(dir, id, ...rel.split('/').slice(3)), { overwrite, copy });
        for (const rel of extras.get(s.id) || []) {
          const [cat, , ...rest] = rel.split('/');
          const dest = cat === 'todos' ? path.join(provider.dir, cat, rel.slice(6).split(s.id).join(id)) : path.join(provider.dir, cat, id, ...rest);
          await install(rel, dest, { overwrite: overwrite && cat !== 'file-history', copy });
        }
        // 主檔最後才放：中途失敗時清單上不會出現不完整的對話
        await install(s.rel, main, { overwrite, copy });
        if (action === 'copy' && s.sameFolder) await this.markCopy(main, id);
        ids.set(s.id, id);
        result[{ create: 'created', update: 'updated', copy: 'copied' }[action]]++;
        result.files.push(main);
      }
      onProgress(++n / this.sessions.length);
    }

    for (const rel of shared) {
      const [cat, project, ...rest] = rel.split('/');
      const dest = cat === 'projects' ? path.join(provider.projects, this.names.get(project) || '', ...rest) : path.join(provider.dir, cat, project);
      if (cat === 'projects' && !this.names.has(project)) continue;
      if (await install(rel, dest) || cat !== 'projects') continue;
      const tmp = path.join(stage, randomId());
      await this.write(rel, tmp, null);
      if (await compareFiles(dest, tmp) !== 'same') result.keptMemory++;
    }
    await this.addHistory(ids);
    result.refreshed = await provider.keepAlive(result.files);
    return result;
  }

  /** 與原本的對話在同一個資料夾時改標題，否則清單上會有兩個一模一樣的項目。 */
  async markCopy(file, id) {
    const st = await fsp.stat(file);
    const customTitle = `${titleOf(await readMeta(file, st))}（副本）`;
    await fsp.appendFile(file, `${JSON.stringify({ type: 'custom-title', customTitle, sessionId: id })}\n`);
    await this.provider.writeTitleFile(file, customTitle);
    await fsp.utimes(file, st.atime, st.mtime);
  }

  /** 補上輸入歷史。只在檔尾附加，不重寫檔案，執行中的 claude 同時寫入也不會遺失。 */
  async addHistory(ids) {
    const entry = this.found.get('history.jsonl');
    if (!entry || !entry.size) return;
    const file = path.join(this.provider.dir, 'history.jsonl');
    const current = await fsp.readFile(file, 'utf8').catch(() => '');
    const seen = new Set(current.split('\n'));
    const add = [];
    for (const line of (await fsp.readFile(entry.raw, 'utf8')).split('\n')) {
      let text = this.sub ? this.sub(line) : line;
      let o;
      try { o = JSON.parse(text); } catch { continue; }
      if (!o || typeof o !== 'object') continue;
      const id = ids.get(o.sessionId);
      if (id === null) continue;
      const project = typeof o.project === 'string' ? this.mapCwd(o.project) : null;
      if (project || (id && id !== o.sessionId)) text = JSON.stringify({ ...o, ...(project && { project }), ...(id && { sessionId: id }) });
      if (!seen.has(text)) { seen.add(text); add.push(text); }
    }
    if (add.length) await fsp.appendFile(file, `${current && !current.endsWith('\n') ? '\n' : ''}${add.join('\n')}\n`, { mode: 0o600 });
  }
}

module.exports = { Package };
