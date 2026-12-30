'use strict';
// 判斷對話是否正被執行中的 claude 使用。
//   live  確定正在使用（不可移動、刪除）
//   maybe 無法確定，例如家目錄由多台主機共用、對話開在另一台主機上（操作前要詢問）
//   idle  沒有在使用

const fsp = require('fs').promises;
const os = require('os');
const path = require('path');

// 舊版 Claude Code 沒有登記執行中的對話，只能看檔案是不是剛寫入過
const RECENT_MS = 5 * 60 * 1000;

async function processState(rec) {
  if (process.platform === 'linux') {
    const ns = /pid:\[\d+\]/.exec(rec.pidDomain || '');
    if (ns) {
      const own = await fsp.readlink('/proc/self/ns/pid').catch(() => '');
      if (own && own !== ns[0]) return 'maybe';
    }
    try {
      const stat = await fsp.readFile(`/proc/${rec.pid}/stat`, 'utf8');
      // 第 22 欄是啟動時間；程序名稱可能含空白，所以從最後一個 ')' 之後開始數
      const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      if (!rec.procStart || String(rec.procStart) === start) return 'live';
    } catch { /* 程序不在這台主機上 */ }
    // 正常結束時 claude 會清掉登記檔；還留著代表異常結束，或是在另一台主機上執行
    return 'maybe';
  }
  // 開機前登記的程序一定不在了；程序編號可能已被其他程式重用
  if (rec.startedAt && rec.startedAt < Date.now() - os.uptime() * 1000 - 60000) return 'idle';
  try {
    process.kill(rec.pid, 0);
    return 'live';
  } catch (e) {
    return e.code === 'EPERM' ? 'live' : 'idle';
  }
}

/** 讀取執行中對話的登記，回傳查詢函式 (sessionId, mtimeMs) => 'live' | 'maybe' | 'idle'。 */
async function loadLive(claudeDir) {
  const dir = path.join(claudeDir, 'sessions');
  let names = null;
  try { names = await fsp.readdir(dir); } catch { /* 舊版沒有這個資料夾 */ }
  const states = new Map();
  for (const n of names || []) {
    if (!n.endsWith('.json')) continue;
    let rec;
    try { rec = JSON.parse(await fsp.readFile(path.join(dir, n), 'utf8')); } catch { continue; }
    if (!rec || !rec.sessionId || !Number.isInteger(rec.pid)) continue;
    const s = await processState(rec);
    if (s !== 'idle' && states.get(rec.sessionId) !== 'live') states.set(rec.sessionId, s);
  }
  return (sid, mtimeMs) =>
    states.get(sid) || (!names && Date.now() - mtimeMs < RECENT_MS ? 'maybe' : 'idle');
}

module.exports = { loadLive };
