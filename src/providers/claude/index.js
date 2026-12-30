'use strict';
// Claude Code CLI 的供應者。介面說明見 docs/PROVIDER.md。

const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { WIN, exists, isDir, realPath, samePath, readLines, rewriteLines, mapLimit, diskSize, randomId } = require('../../fsx');
const { Trash } = require('../../trash');
const { UUID, MAX_NAME, resolveClaudeDir, encode, matchesName } = require('./paths');
const { Scanner } = require('./scan');
const { loadLive } = require('./live');
const { readTranscript, mayContain } = require('./transcript');
const { readRetention, writeRetention } = require('./retention');
const { searchEntries } = require('../../search');
const { makeRewriter, copyTree } = require('./transfer');
const { pack, archiveName } = require('./pack');
const { Package } = require('./unpack');
const { t } = require('../../i18n');

const DAY = 24 * 60 * 60 * 1000;

class ClaudeProvider {
  /** @param {{ configDir?: string, command?: string, managedDir?: string }} options managedDir 供測試使用 */
  constructor(options = {}) {
    this.id = 'claude';
    this.label = 'Claude Code';
    this.dir = resolveClaudeDir(options.configDir);
    // 有指定設定目錄時，從這裡啟動的 claude 也必須使用同一個，否則會找不到對話
    this.env = (options.configDir || '').trim() ? { CLAUDE_CONFIG_DIR: this.dir } : {};
    this.command = (options.command || '').trim() || 'claude';
    this.projects = path.join(this.dir, 'projects');
    this.scanner = new Scanner(this.dir);
    this.managedDir = options.managedDir;
    this.sizes = new Map();
    this.todoIndex = null;
    this.trashBin = new Trash(path.join(this.dir, 'chat-explorer-trash'));
  }

  async available() {
    return isDir(this.projects);
  }

  async scan(roots) {
    this.todoIndex = null;
    const [rows, live, keep] = await Promise.all([this.scanner.scan(roots), loadLive(this.dir), this.retention()]);
    return rows.map((r) => {
      const c = this.sizes.get(r.file);
      const measured = !!c && c.size === r.size && c.mtimeMs === r.mtimeMs;
      return { ...r, provider: this.id, state: live(r.id, r.mtimeMs), bytes: measured ? c.bytes : r.size, measured, expiresAt: keep.source === 'invalid' ? null : r.mtimeMs + keep.days * DAY };
    });
  }

  /** 建立 todos/ 底下依 session id（前 36 字元）分組的檔案索引，避免逐筆對話重複 readdir。 */
  todoMap() {
    if (!this.todoIndex) {
      const todos = path.join(this.dir, 'todos');
      this.todoIndex = fsp.readdir(todos).catch(() => []).then((names) => {
        const map = new Map();
        for (const n of names) {
          const key = n.slice(0, 36);
          if (!map.has(key)) map.set(key, []);
          map.get(key).push(path.join(todos, n));
        }
        return map;
      });
    }
    return this.todoIndex;
  }

  /** 依對話編號存放、與所在資料夾無關的附屬資料（不一定都存在）。 */
  async sharedPaths(id) {
    const names = (await this.todoMap()).get(id) || [];
    return [...['file-history', 'tasks', 'session-env'].map((d) => path.join(this.dir, d, id)), ...names];
  }

  /** 對話占用的所有檔案與資料夾（不一定都存在）。 */
  async pathsOf(conv) {
    return [conv.file, conv.file.slice(0, -6), ...await this.sharedPaths(conv.id)];
  }

  /** 其他資料夾是否也有相同編號的對話（例如手動複製過檔案）。 */
  async hasTwin(conv) {
    const found = await mapLimit(await this.scanner.names(), 8, async (n) => {
      const file = path.join(this.projects, n, `${conv.id}.jsonl`);
      return !samePath(file, conv.file) && exists(file);
    });
    return found.includes(true);
  }

  /** 對話實際占用的容量，含 subagent 紀錄、工具輸出與檔案檢查點。結果會快取到對話有新內容為止。 */
  async measure(conv) {
    const sizes = await Promise.all((await this.pathsOf(conv)).map(diskSize));
    const bytes = sizes.reduce((a, b) => a + b, 0);
    this.sizes.set(conv.file, { size: conv.size, mtimeMs: conv.mtimeMs, bytes });
    return bytes;
  }

  read(conv, options) {
    return readTranscript(conv.file, options);
  }

  /** 搜尋對話內容，回傳 { total, matches }，不符合時為 null。 */
  async search(conv, terms, { signal } = {}) {
    if (!terms.length) return null;
    const hit = await mayContain(conv.file, terms, { signal, keepRows: conv.size <= 8 * 1024 * 1024 });
    if (!hit) return null;
    const source = Array.isArray(hit) ? hit : conv.file;
    return searchEntries((await readTranscript(source, { limit: Infinity, signal })).entries, terms);
  }

  /** 自動清除的保留期限，見 retention.js。 */
  retention() {
    return readRetention(this.dir, this.managedDir);
  }

  setRetention(days) {
    return writeRetention(this.dir, days);
  }

  /** 所有資料夾中，超過指定天數沒有更新的對話個數。 */
  async countOlderThan(days) {
    const limit = Date.now() - days * DAY;
    const rows = await mapLimit(await this.scanner.names(), 4, (n) => this.scanner.project(n));
    return rows.flat().filter((r) => r.mtimeMs < limit).length;
  }

  /** 對話目前的使用狀態（即時查詢，不用上次掃描的結果）。 */
  async state(conv) {
    const st = await fsp.stat(conv.file).catch(() => null);
    if (!st) throw new Error(t('errSessionMissing'));
    return (await loadLive(this.dir))(conv.id, st.mtimeMs);
  }

  resumeCommand(conv) {
    return `${this.command} --resume ${conv.id}`;
  }

  newCommand() {
    return this.command;
  }

  /** 可以貼到任何終端機執行的接續指令，包含必要的環境變數。 */
  portableCommand(conv) {
    const dir = this.env.CLAUDE_CONFIG_DIR;
    if (!dir) return this.resumeCommand(conv);
    // env 指令在 bash 與 tcsh 都能用；單引號內的單引號要另外跳脫
    return WIN
      ? `$env:CLAUDE_CONFIG_DIR = '${dir.replace(/'/g, "''")}'; ${this.resumeCommand(conv)}`
      : `env CLAUDE_CONFIG_DIR='${dir.replace(/'/g, "'\\''")}' ${this.resumeCommand(conv)}`;
  }

  /** 操作前重新確認對話沒有在使用中。force 代表使用者已確認過「無法判斷」的情況。 */
  async assertIdle(conv, force) {
    const state = await this.state(conv);
    if (state === 'live') throw new Error(t('errSessionLive'));
    if (state === 'maybe' && !force) {
      const e = new Error(t('errSessionMaybeLive'));
      e.code = 'MAYBE_LIVE';
      throw e;
    }
  }

  /** 目的地工作目錄對應的專案資料夾。Claude Code 會先解析符號連結再編碼。 */
  async destination(folder) {
    const cwd = await realPath(folder);
    let name = encode(cwd);
    if (name.length > MAX_NAME) {
      // 名稱會被截斷並加上雜湊值，無法自行算出，只能沿用 Claude Code 已建立的資料夾
      const names = await fsp.readdir(this.projects).catch(() => []);
      name = null;
      for (const n of names.filter((x) => matchesName(cwd, x))) {
        const rows = await this.scanner.project(n);
        if (rows.some((r) => r.meta.cwds.some((c) => samePath(c, cwd)))) { name = n; break; }
      }
      if (!name) {
        throw new Error(t('errPathTooLong'));
      }
    }
    return { cwd, project: name };
  }

  /** 把對話改屬 dest 的改寫器。 */
  async rewriter(conv, dest, newId) {
    // 原資料夾已不存在而目的地存在，代表資料夾改名或搬家，原始檔案也在目的地
    const filesMoved = !!conv.cwd && !(await isDir(conv.cwd)) && await isDir(dest.cwd);
    return makeRewriter({
      oldCwd: conv.cwd, newCwd: dest.cwd, oldProject: conv.project, newProject: dest.project, oldId: conv.id, newId, filesMoved,
    });
  }

  /** 在目的地建立改寫後的對話。先寫到暫存資料夾，全部成功才放到正式位置。 */
  async place(conv, dest, newId, extra) {
    const rw = await this.rewriter(conv, dest, newId);
    const destDir = path.join(this.projects, dest.project);
    const file = path.join(destDir, `${newId}.jsonl`);
    const side = path.join(destDir, newId);
    if (await exists(file) || await exists(side)) throw new Error(t('errDuplicateIdInDest'));
    await fsp.mkdir(destDir, { recursive: true, mode: 0o700 });
    const tmp = path.join(destDir, `.chat-explorer-${randomId()}`);
    await fsp.mkdir(tmp, { mode: 0o700 });
    const srcSide = conv.file.slice(0, -6);
    try {
      const before = await rewriteLines(conv.file, path.join(tmp, 'main'), rw.line, () => [...rw.tail(), ...extra]);
      const hasSide = await isDir(srcSide);
      if (hasSide) await copyTree(srcSide, path.join(tmp, 'side'), rw);
      const after = await fsp.stat(conv.file);
      const changed = after.size !== before.size || after.mtimeMs !== before.mtimeMs;
      if (hasSide) await fsp.rename(path.join(tmp, 'side'), side);
      try {
        await fsp.rename(path.join(tmp, 'main'), file);
      } catch (e) {
        await fsp.rm(side, { recursive: true, force: true });
        throw e;
      }
      return { file, side, changed };
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  }

  /** 讓對話改屬於另一個工作目錄。 */
  async move(conv, folder, { force = false } = {}) {
    await this.assertIdle(conv, force);
    const dest = await this.destination(folder);
    if (samePath(dest.cwd, conv.folder)) throw new Error(t('errAlreadyInFolder'));
    if (dest.project === conv.project) return this.reassign(conv, dest);
    const placed = await this.place(conv, dest, conv.id, []);
    const undo = async () => {
      await fsp.rm(placed.file, { force: true });
      await fsp.rm(placed.side, { recursive: true, force: true });
    };
    if (placed.changed) {
      await undo();
      throw new Error(t('errChangedDuringMove'));
    }
    try {
      await fsp.unlink(conv.file);
    } catch (e) {
      await undo();
      throw e;
    }
    // 主檔已移走，附屬資料夾清除失敗只會留下沒有作用的檔案
    await fsp.rm(conv.file.slice(0, -6), { recursive: true, force: true }).catch(() => {});
    return { ...conv, file: placed.file, project: dest.project, folder: dest.cwd, cwd: dest.cwd };
  }

  /**
   * 移動到編碼後同名的資料夾（例如「作業一」與「作業二」）：檔案位置不變，只改寫其中的工作目錄。
   */
  async reassign(conv, dest) {
    if (!conv.cwd) throw new Error(t('errNoCwdSameProject'));
    const rw = await this.rewriter(conv, dest, conv.id);
    const side = conv.file.slice(0, -6);
    const tmp = path.join(path.dirname(conv.file), `.chat-explorer-${randomId()}`);
    await fsp.mkdir(tmp, { mode: 0o700 });
    try {
      const before = await rewriteLines(conv.file, path.join(tmp, 'main'), rw.line, rw.tail);
      const hasSide = await isDir(side);
      if (hasSide) await copyTree(side, path.join(tmp, 'side'), rw);
      const after = await fsp.stat(conv.file);
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error(t('errChangedDuringMove'));
      if (hasSide) {
        await fsp.rename(side, path.join(tmp, 'old'));
        await fsp.rename(path.join(tmp, 'side'), side);
      }
      try {
        await fsp.rename(path.join(tmp, 'main'), conv.file);
      } catch (e) {
        if (hasSide) {
          await fsp.rename(side, path.join(tmp, 'side'));
          await fsp.rename(path.join(tmp, 'old'), side);
        }
        throw e;
      }
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
    this.scanner.cache.delete(conv.file);
    this.sizes.delete(conv.file);
    return { ...conv, folder: dest.cwd, cwd: dest.cwd };
  }

  /** 複製成獨立的新對話（新的 session id），之後接續其中一份不會影響另一份。 */
  async copy(conv, folder) {
    const dest = await this.destination(folder);
    const id = crypto.randomUUID();
    const same = samePath(dest.cwd, conv.folder);
    const title = t('copyTitle', { title: conv.title });
    // 複製到同一個資料夾時改標題，否則清單上會有兩個一模一樣的項目
    const extra = same ? [JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: id })] : [];
    const placed = await this.place(conv, dest, id, extra);
    if (same) await this.writeTitleFile(placed.file, title);
    // /rewind 用的檔案檢查點與任務清單以 session id 分開存放，也要各複製一份
    for (const d of ['file-history', 'tasks']) {
      const src = path.join(this.dir, d, conv.id);
      if (await isDir(src)) await fsp.cp(src, path.join(this.dir, d, id), { recursive: true, preserveTimestamps: true });
    }
    return { ...conv, id, file: placed.file, project: dest.project, folder: dest.cwd, cwd: dest.cwd, title: same ? title : conv.title, state: 'idle' };
  }

  /** 新版 Claude Code 另有 custom-title.json；存在時要一起更新。 */
  async writeTitleFile(file, title) {
    const f = path.join(file.slice(0, -6), 'custom-title.json');
    if (await exists(f)) await fsp.writeFile(f, JSON.stringify({ customTitle: title }));
  }

  async rename(conv, title, { force = false } = {}) {
    await this.assertIdle(conv, force);
    const st = await fsp.stat(conv.file);
    const fh = await fsp.open(conv.file, 'r+');
    try {
      const last = Buffer.alloc(1);
      if (st.size) await fh.read(last, 0, 1, st.size - 1);
      const rows = [{ type: 'custom-title', customTitle: title, sessionId: conv.id }];
      // 用 /rename 或 --name 命名過的對話另外記錄顯示名稱，要一起更新，否則接續時仍顯示舊名
      if (await this.hasAgentName(conv.file)) rows.push({ type: 'agent-name', agentName: title, sessionId: conv.id });
      await fh.write(`${st.size && last[0] !== 10 ? '\n' : ''}${rows.map((o) => `${JSON.stringify(o)}\n`).join('')}`, st.size);
    } finally {
      await fh.close();
    }
    await this.writeTitleFile(conv.file, title);
    // 改名不算新的對話活動，保留原本的修改時間（影響 /resume 排序與自動清除）
    await fsp.utimes(conv.file, st.atime, st.mtime);
  }

  async hasAgentName(file) {
    for await (const { buf } of readLines(file)) if (buf.includes('"type":"agent-name"')) return true;
    return false;
  }

  /** 移到垃圾桶。 */
  async trash(conv, { force = false } = {}) {
    await this.assertIdle(conv, force);
    this.todoIndex = null;
    const { id, title, folder, updatedAt } = conv;
    // 還有其他相同編號的對話時，依編號存放的檢查點與任務是共用的，要留下
    const paths = await this.hasTwin(conv) ? [conv.file, conv.file.slice(0, -6)] : await this.pathsOf(conv);
    return this.trashBin.put({ provider: this.id, sessionId: id, title, folder, updatedAt }, paths);
  }

  async listTrash() {
    return (await this.trashBin.list()).filter((e) => UUID.test(e.sessionId || ''));
  }

  async restore(entry) {
    await this.trashBin.restore(entry);
    this.todoIndex = null;
    const paths = entry.items.map((i) => i.from);
    await this.keepAlive(paths.filter((p) => p.endsWith('.jsonl')), paths.filter((p) => !p.endsWith('.jsonl')));
  }

  /**
   * Claude Code 會刪除太久沒更新的對話，附屬檔案（工具輸出、檢查點…）也各自依修改時間清除。
   * 剛還原的若已超過期限，就更新修改時間，否則馬上又會被清掉；對話彼此的先後順序不變。
   * 回傳更新的對話個數。
   */
  async keepAlive(files, attachments = []) {
    const limit = Date.now() - ((await this.retention()).days - 1) * DAY;
    const old = [];
    for (const file of files) {
      const st = await fsp.stat(file).catch(() => null);
      if (st && st.mtimeMs < limit) old.push({ file, mtimeMs: st.mtimeMs });
    }
    old.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const now = Date.now() / 1000;
    for (const [i, { file }] of old.entries()) await fsp.utimes(file, now - i, now - i);
    const touch = async (p) => {
      const st = await fsp.lstat(p).catch(() => null);
      if (!st || st.isSymbolicLink()) return;
      if (st.isDirectory()) await mapLimit(await fsp.readdir(p), 8, (n) => touch(path.join(p, n)));
      if (st.mtimeMs < limit) await fsp.utimes(p, now, now);
    };
    await mapLimit(attachments, 4, touch);
    return old.length;
  }

  purge(entry) {
    return this.trashBin.purge(entry);
  }

  archiveName() {
    return archiveName();
  }

  /** 把根目錄底下所有對話打包成一個檔案，回傳 { conversations, folders, size }。 */
  pack(forms, dest, options) {
    return pack(this, forms, dest, options);
  }

  /** 讀取並檢查打包檔。回傳的物件用完要呼叫 dispose()，介面見 docs/PROVIDER.md。 */
  openPackage(file, options) {
    return Package.open(this, file, options);
  }
}

module.exports = { ClaudeProvider };
