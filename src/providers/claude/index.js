'use strict';
// Claude Code CLI 的供應者。介面說明見 docs/PROVIDER.md。

const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { exists, isDir, realPath, samePath, rewriteLines, randomId } = require('../../fsx');
const { Trash } = require('../../trash');
const { UUID, MAX_NAME, resolveClaudeDir, encode, matchesName } = require('./paths');
const { Scanner } = require('./scan');
const { loadLive } = require('./live');
const { readTranscript } = require('./transcript');
const { makeRewriter, copyTree } = require('./transfer');
const { pack, archiveName } = require('./pack');

const DAY = 24 * 60 * 60 * 1000;

class ClaudeProvider {
  /** @param {{ configDir?: string, command?: string }} options */
  constructor(options = {}) {
    this.id = 'claude';
    this.label = 'Claude Code';
    this.dir = resolveClaudeDir(options.configDir);
    this.command = (options.command || '').trim() || 'claude';
    this.projects = path.join(this.dir, 'projects');
    this.scanner = new Scanner(this.dir);
    this.trashBin = new Trash(path.join(this.dir, 'chat-explorer-trash'));
  }

  async available() {
    return isDir(this.projects);
  }

  async scan(roots) {
    const [rows, live] = await Promise.all([this.scanner.scan(roots), loadLive(this.dir)]);
    return rows.map((r) => ({ ...r, provider: this.id, state: live(r.id, r.mtimeMs) }));
  }

  read(conv, options) {
    return readTranscript(conv.file, options);
  }

  resumeCommand(conv) {
    return `${this.command} --resume ${conv.id}`;
  }

  newCommand() {
    return this.command;
  }

  /** 操作前重新確認對話沒有在使用中。force 代表使用者已確認過「無法判斷」的情況。 */
  async assertIdle(conv, force) {
    const st = await fsp.stat(conv.file).catch(() => null);
    if (!st) throw new Error('對話檔案已不存在，請重新整理。');
    const state = (await loadLive(this.dir))(conv.id, st.mtimeMs);
    if (state === 'live') throw new Error('這個對話正在 Claude Code 中使用，請先結束它再操作。');
    if (state === 'maybe' && !force) {
      const e = new Error('無法確定這個對話是否正在使用。');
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
        throw new Error('目的地的路徑太長，無法得知 Claude Code 使用的資料夾名稱。請先在該資料夾執行一次 claude 並送出一則訊息，再重試。');
      }
    }
    return { cwd, project: name };
  }

  /** 在目的地建立改寫後的對話。先寫到暫存資料夾，全部成功才放到正式位置。 */
  async place(conv, dest, newId, extra) {
    const rw = makeRewriter({
      oldCwd: conv.cwd, newCwd: dest.cwd, oldProject: conv.project, newProject: dest.project, oldId: conv.id, newId,
    });
    const destDir = path.join(this.projects, dest.project);
    const file = path.join(destDir, `${newId}.jsonl`);
    const side = path.join(destDir, newId);
    if (await exists(file) || await exists(side)) throw new Error('目的地已經有相同編號的對話。');
    await fsp.mkdir(destDir, { recursive: true, mode: 0o700 });
    const tmp = path.join(destDir, `.chat-explorer-${randomId()}`);
    await fsp.mkdir(tmp, { mode: 0o700 });
    const srcSide = conv.file.slice(0, -6);
    try {
      const before = await rewriteLines(conv.file, path.join(tmp, 'main'), rw.line, extra);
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
    if (dest.project === conv.project) throw new Error('對話已經在這個資料夾中。');
    const placed = await this.place(conv, dest, conv.id, []);
    const undo = async () => {
      await fsp.rm(placed.file, { force: true });
      await fsp.rm(placed.side, { recursive: true, force: true });
    };
    if (placed.changed) {
      await undo();
      throw new Error('對話在移動途中有新內容寫入，已取消移動。');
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

  /** 複製成獨立的新對話（新的 session id），之後接續其中一份不會影響另一份。 */
  async copy(conv, folder) {
    const dest = await this.destination(folder);
    const id = crypto.randomUUID();
    const same = dest.project === conv.project;
    const title = `${conv.title}（副本）`;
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
      const row = JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: conv.id });
      await fh.write(`${st.size && last[0] !== 10 ? '\n' : ''}${row}\n`, st.size);
    } finally {
      await fh.close();
    }
    await this.writeTitleFile(conv.file, title);
    // 改名不算新的對話活動，保留原本的修改時間（影響 /resume 排序與自動清除）
    await fsp.utimes(conv.file, st.atime, st.mtime);
  }

  /** 移到垃圾桶。 */
  async trash(conv, { force = false } = {}) {
    await this.assertIdle(conv, force);
    const todos = path.join(this.dir, 'todos');
    const todoFiles = (await fsp.readdir(todos).catch(() => [])).filter((n) => n.startsWith(conv.id)).map((n) => path.join(todos, n));
    const paths = [
      conv.file,
      conv.file.slice(0, -6),
      ...['file-history', 'tasks', 'session-env'].map((d) => path.join(this.dir, d, conv.id)),
      ...todoFiles,
    ];
    const { id, title, folder, updatedAt } = conv;
    return this.trashBin.put({ provider: this.id, sessionId: id, title, folder, updatedAt }, paths);
  }

  async listTrash() {
    return (await this.trashBin.list()).filter((e) => UUID.test(e.sessionId || ''));
  }

  async restore(entry) {
    await this.trashBin.restore(entry);
    // Claude Code 啟動時會刪除太久沒更新的對話；已超過期限的要更新時間，否則一還原又會被清掉
    const main = entry.items.map((i) => i.from).find((p) => p.endsWith('.jsonl'));
    const st = main && (await fsp.stat(main).catch(() => null));
    if (st && Date.now() - st.mtimeMs > ((await this.cleanupDays()) - 1) * DAY) {
      const now = new Date();
      await fsp.utimes(main, now, now);
    }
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

  restoreHelp(file) {
    return `1. 把 ${file} 和 claude_chat_migrate.py 複製到另一台機器的工作目錄。\n2. 在那個工作目錄執行：\nsh claude_chat_migrate.py unpack ${file}\n\n兩邊的工作目錄路徑不同也沒關係，工具會自動轉換。`;
  }

  /** settings.json 中的 cleanupPeriodDays；沒有設定時為 null。 */
  async cleanupSetting() {
    try {
      const v = JSON.parse(await fsp.readFile(path.join(this.dir, 'settings.json'), 'utf8')).cleanupPeriodDays;
      return typeof v === 'number' ? v : null;
    } catch {
      return null;
    }
  }

  async cleanupDays() {
    return (await this.cleanupSetting()) ?? 30;
  }
}

module.exports = { ClaudeProvider };
