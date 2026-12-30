'use strict';
// 可還原的垃圾桶。每次刪除是一個資料夾：<dir>/<id>/manifest.json 加上 <dir>/<id>/data/<編號>。
// 與供應者無關：供應者決定要收哪些檔案，這裡只負責搬移、列出、還原與清除。

const fsp = require('fs').promises;
const path = require('path');
const { exists, moveEntry, mapLimit, diskSize, randomId } = require('./fsx');
const { t } = require('./i18n');

class Trash {
  constructor(dir) {
    this.dir = dir;
    this.cache = new Map();
  }

  /** 把 paths（絕對路徑，不存在的會略過）移進垃圾桶；中途失敗會全部搬回原位。 */
  async put(meta, paths) {
    const id = `${Date.now()}-${randomId()}`;
    const base = path.join(this.dir, id);
    const items = [];
    for (const p of paths) if (await exists(p)) items.push({ from: p, data: String(items.length) });
    if (!items.length) throw new Error(t('errTrashNoFiles'));
    await fsp.mkdir(path.join(base, 'data'), { recursive: true, mode: 0o700 });
    const entry = { ...meta, id, deletedAt: Date.now(), items };
    // 先寫清單再搬檔案：就算中途當機，也查得到每個檔案原本的位置
    await fsp.writeFile(path.join(base, 'manifest.json'), JSON.stringify(entry, null, 2), { mode: 0o600 });
    const done = [];
    try {
      for (const it of items) {
        await moveEntry(it.from, path.join(base, 'data', it.data));
        done.push(it);
      }
    } catch (e) {
      for (const it of done.reverse()) await moveEntry(path.join(base, 'data', it.data), it.from);
      if (!e.keep) await fsp.rm(base, { recursive: true, force: true });
      throw e;
    }
    return entry;
  }

  async list() {
    let names;
    try { names = await fsp.readdir(this.dir); } catch { return []; }
    const live = new Set(names);
    for (const k of this.cache.keys()) if (!live.has(k)) this.cache.delete(k);
    const out = await mapLimit(names, 8, async (n) => {
      if (this.cache.has(n)) return this.cache.get(n);
      try {
        const e = JSON.parse(await fsp.readFile(path.join(this.dir, n, 'manifest.json'), 'utf8'));
        if (e.id !== n || !Array.isArray(e.items)) return null;
        const item = { ...e, bytes: await diskSize(path.join(this.dir, n, 'data')) };
        this.cache.set(n, item);
        return item;
      } catch { return null; /* 不是垃圾桶項目 */ }
    });
    return out.filter(Boolean).sort((a, b) => b.deletedAt - a.deletedAt);
  }

  async restore(entry) {
    const data = path.join(this.dir, entry.id, 'data');
    const items = [];
    for (const it of entry.items) if (await exists(path.join(data, it.data))) items.push(it);
    if (!items.length) throw new Error(t('errTrashEmpty'));
    for (const it of items) {
      if (await exists(it.from)) throw new Error(t('errTrashTargetExists', { p: it.from }));
    }
    const done = [];
    try {
      for (const it of items) {
        await fsp.mkdir(path.dirname(it.from), { recursive: true });
        await moveEntry(path.join(data, it.data), it.from);
        done.push(it);
      }
    } catch (e) {
      for (const it of done.reverse()) await moveEntry(it.from, path.join(data, it.data));
      throw e;
    }
    this.cache.delete(entry.id);
    await fsp.rm(path.join(this.dir, entry.id), { recursive: true, force: true });
  }

  /** 永久刪除。 */
  async purge(entry) {
    if (!/^\d+-[0-9a-f]+$/.test(entry.id)) throw new Error(t('errTrashBadId'));
    this.cache.delete(entry.id);
    await fsp.rm(path.join(this.dir, entry.id), { recursive: true, force: true });
  }
}

module.exports = { Trash };
