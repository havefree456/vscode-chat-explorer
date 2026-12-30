'use strict';
// Claude Code 的自動清除：超過 cleanupPeriodDays 天沒有更新（以檔案修改時間計）的對話會被刪除。
// 實測 2.1.355：啟動約 10 分鐘後在背景執行；值不是 1 以上的整數時視為設定錯誤，暫停清除。

const fsp = require('fs').promises;
const path = require('path');
const { randomId } = require('../../fsx');
const { t } = require('../../i18n');

const DEFAULT_DAYS = 30;
const MANAGED_DIR = { linux: '/etc/claude-code', darwin: '/Library/Application Support/ClaudeCode', win32: 'C:\\Program Files\\ClaudeCode' };

const BOM = /^\uFEFF/;
const isValid = (v) => Number.isInteger(v) && v >= 1;

async function readJson(file) {
  let text;
  try { text = await fsp.readFile(file, 'utf8'); } catch { return undefined; }
  try { return JSON.parse(text.replace(BOM, '')); } catch { return null; }
}

/** 系統管理者的設定優先於使用者設定；managed-settings.d 中的檔案依名稱順序覆蓋。 */
async function managedDays(dir) {
  const extra = (await fsp.readdir(path.join(dir, 'managed-settings.d')).catch(() => []))
    .filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort().map((n) => path.join('managed-settings.d', n));
  let found = null;
  for (const n of ['managed-settings.json', ...extra]) {
    const o = await readJson(path.join(dir, n));
    if (o && isValid(o.cleanupPeriodDays)) found = { days: o.cleanupPeriodDays, file: path.join(dir, n) };
  }
  return found;
}

/**
 * 目前的保留期限。source：
 *   managed 系統管理者設定，使用者無法更改    user 使用者設定    default 沒有設定，採用預設值
 *   invalid 設定檔有錯。Claude Code 會暫停清除，直到修正為止
 */
async function readRetention(claudeDir, managedDir = MANAGED_DIR[process.platform] || MANAGED_DIR.linux) {
  const managed = await managedDays(managedDir);
  if (managed) return { ...managed, source: 'managed' };
  const file = path.join(claudeDir, 'settings.json');
  const o = await readJson(file);
  if (o === undefined) return { days: DEFAULT_DAYS, source: 'default', file };
  if (o === null || typeof o !== 'object') return { days: DEFAULT_DAYS, source: 'invalid', file };
  if (o.cleanupPeriodDays === undefined) return { days: DEFAULT_DAYS, source: 'default', file };
  return isValid(o.cleanupPeriodDays) ? { days: o.cleanupPeriodDays, source: 'user', file } : { days: DEFAULT_DAYS, source: 'invalid', file };
}

/** 把期限寫進使用者設定，其他設定保持原樣。 */
async function writeRetention(claudeDir, days) {
  if (!isValid(days)) throw new Error(t('errInvalidRetentionDays'));
  const link = path.join(claudeDir, 'settings.json');
  const file = await fsp.realpath(link).catch(() => link); // 設定檔可能是指向 dotfiles 的符號連結
  const text = await fsp.readFile(file, 'utf8').catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
  let o = {};
  if (text !== null && text.trim()) {
    try { o = JSON.parse(text.replace(BOM, '')); } catch { o = null; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error(t('errInvalidSettingsJson', { p: link }));
  }
  const indent = (/^[ \t]+(?=")/m.exec(text || '') || ['  '])[0];
  const mode = text === null ? 0o600 : (await fsp.stat(file)).mode & 0o777;
  const tmp = `${file}.${randomId()}.tmp`;
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fsp.writeFile(tmp, `${BOM.test(text || '') ? '\uFEFF' : ''}${JSON.stringify({ ...o, cleanupPeriodDays: days }, null, indent)}\n`, { mode, flag: 'wx' });
    await fsp.rename(tmp, file);
  } finally {
    await fsp.rm(tmp, { force: true });
  }
}

module.exports = { readRetention, writeRetention };
