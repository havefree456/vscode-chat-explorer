'use strict';
// 把對話檔轉成預覽用的項目清單。

const { readLines } = require('../../fsx');
const { t } = require('../../i18n');

const tag = (s, name) => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(s);
  return m ? m[1].trim() : null;
};

const blocksOf = (content) =>
  typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];

/**
 * 解析 user 訊息的文字。kind：
 *   prompt  使用者輸入    command 斜線指令    output 指令輸出    notice 系統插入的內容
 */
function userText(message) {
  const blocks = blocksOf(message && message.content);
  if (blocks.some((b) => b && b.type === 'tool_result')) return null;
  const parts = [];
  for (const b of blocks) {
    if (!b) continue;
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    else if (b.type === 'image') parts.push(t('imgPlaceholder'));
    else if (b.type === 'document') parts.push(t('docPlaceholder'));
  }
  let text = parts.join('\n\n');
  const cmd = tag(text, 'command-name');
  if (cmd) return { kind: 'command', text: `${cmd} ${tag(text, 'command-args') || ''}`.trim() };
  const out = tag(text, 'local-command-stdout') ?? tag(text, 'local-command-stderr') ?? tag(text, 'bash-stdout');
  if (out !== null) return { kind: 'output', text: out };
  const bash = tag(text, 'bash-input');
  if (bash) return { kind: 'command', text: `! ${bash}` };
  text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  if (!text) return null;
  if (/^(<local-command-caveat>|Caveat: The messages below|<task-notification>)/.test(text)) return { kind: 'notice', text };
  return { kind: 'prompt', text };
}

/** 修改檔案的工具：取出修改前後的內容，預覽時以差異顯示。 */
function toolEdits(name, input) {
  if (!input || typeof input !== 'object') return null;
  const list = Array.isArray(input.edits) ? input.edits : [input];
  const edits = list.filter((e) => e && typeof e.old_string === 'string' && typeof e.new_string === 'string').map((e) => ({ before: e.old_string, after: e.new_string }));
  if (edits.length) return edits;
  return name === 'Write' && typeof input.content === 'string' ? [{ before: '', after: input.content }] : null;
}

/** Claude 工作途中使用者輸入的訊息，會存成附件列而不是一般的 user 列。 */
function queuedText(o) {
  const a = o.type === 'attachment' && o.attachment;
  if (!a || a.type !== 'queued_command' || a.isMeta || o.isMeta) return null;
  const human = a.origin ? a.origin.kind === 'human' : a.commandMode === 'prompt';
  return human ? userText({ content: a.prompt }) : null;
}

const resultText = (content) =>
  blocksOf(content).map((b) => (b && b.type === 'text' ? b.text : b && b.type === 'image' ? t('imgPlaceholder') : '')).filter(Boolean).join('\n');

function toolSummary(name, input) {
  const i = input && typeof input === 'object' ? input : {};
  const v = i.description || i.command || i.file_path || i.notebook_path || i.pattern || i.query || i.url || i.skill || i.prompt || '';
  return `${v}`.split('\n')[0].slice(0, 160);
}

function toolInput(name, input) {
  if (!input || typeof input !== 'object') return '';
  if (name === 'Bash' && input.command) return input.command;
  return Object.entries(input)
    .map(([k, v]) => {
      const s = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
      return s.includes('\n') ? `${k}:\n${s}` : `${k}: ${s}`;
    })
    .join('\n');
}

// 會產生內容的列（不含只用來標示分隔的 system）
const SHOWN = ['"type":"user"', '"type":"assistant"', '"type":"queued_command"'].map((s) => Buffer.from(s, 'utf8'));
const SYSTEM = Buffer.from('"type":"system"', 'utf8');
const BASE64_MARKER = Buffer.from('"type":"base64"', 'utf8');

async function* rowsOf(source, signal) {
  if (Array.isArray(source)) {
    for (const buf of source) yield { buf };
    return;
  }
  yield* readLines(source, { signal });
}

/**
 * 讀取整份對話。source 可以是檔案路徑，或 mayContain 已篩出的 Buffer 陣列。回傳 { entries, models }，entries 依檔案順序排列：
 *   { role: 'user', kind, text, ts, queued }（queued 代表在 Claude 工作途中輸入）
 *   { role: 'assistant', parts: [{ type: 'text'|'thinking', text } | { type: 'tool', name, summary, input, output, error, file, edits }], ts }
 *   { role: 'divider', text, ts }
 * limit 是單一工具輸入／輸出保留的字數上限。
 */
async function readTranscript(source, { limit = 20000, signal } = {}) {
  const cut = (s) => (s.length > limit ? `${s.slice(0, limit)}\n${t('charsOmitted', { n: s.length - limit })}` : s);
  const entries = [];
  const tools = new Map();
  const models = new Set();
  const seen = new Set();
  let current = null; // 正在累積的 assistant 回合

  for await (const { buf } of rowsOf(source, signal)) {
    // 只有這幾種列會顯示；先用位元組比對，避免解析龐大的快取列
    if (!Array.isArray(source) && !SHOWN.some((t) => buf.includes(t)) && !buf.includes(SYSTEM)) continue;
    let o;
    try { o = JSON.parse(buf.toString('utf8')); } catch { continue; }
    if (!o || o.isSidechain) continue;
    if (o.uuid) {
      if (seen.has(o.uuid)) continue;
      seen.add(o.uuid);
    }
    const ts = Date.parse(o.timestamp) || 0;

    if (o.type === 'system') {
      if (o.subtype === 'compact_boundary') {
        entries.push({ role: 'divider', text: t('compactedHere'), ts });
        current = null;
      }
      continue;
    }

    if (o.type === 'assistant') {
      const m = o.message || {};
      if (m.model && m.model !== '<synthetic>') models.add(m.model);
      const parts = [];
      for (const b of blocksOf(m.content)) {
        if (!b) continue;
        if (b.type === 'text' && b.text && b.text.trim()) parts.push({ type: 'text', text: b.text, error: !!o.isApiErrorMessage });
        else if (b.type === 'thinking' && b.thinking && b.thinking.trim()) parts.push({ type: 'thinking', text: b.thinking });
        else if (b.type === 'tool_use' || b.type === 'server_tool_use') {
          const t = { type: 'tool', name: b.name, summary: toolSummary(b.name, b.input), input: cut(toolInput(b.name, b.input)), output: null, error: false };
          const edits = toolEdits(b.name, b.input);
          if (edits) Object.assign(t, { file: b.input.file_path || '', edits });
          tools.set(b.id, t);
          parts.push(t);
        }
      }
      if (!parts.length) continue;
      if (!current) entries.push((current = { role: 'assistant', parts: [], ts }));
      current.parts.push(...parts);
      continue;
    }

    const queued = queuedText(o);
    if (queued) {
      entries.push({ role: 'user', kind: queued.kind, text: queued.text, ts, queued: true });
      current = null;
      continue;
    }
    if (o.type !== 'user') continue;
    const results = blocksOf(o.message && o.message.content).filter((b) => b && b.type === 'tool_result');
    if (results.length) {
      for (const r of results) {
        const t = tools.get(r.tool_use_id);
        if (!t) continue;
        t.output = cut(resultText(r.content));
        t.error = !!r.is_error;
      }
      continue;
    }
    if (o.isMeta) continue;
    const u = userText(o.message);
    if (!u) continue;
    entries.push({ role: 'user', kind: o.isCompactSummary ? 'summary' : u.kind, text: u.text, ts });
    current = null;
  }
  return { entries, models: [...models] };
}

const CASED = /(?=[^\x00-\x7f])\p{L}/u;

/**
 * 快速判斷對話是否可能包含所有字詞，避免完整解析不相關的大檔案。
 * 可能誤判為有（例如字詞只出現在欄位名稱中），但不會漏掉。
 * keepRows 為真且全部字詞都命中時，直接回傳已篩出的列 Buffer[]，省去第二次讀檔。
 */
async function mayContain(file, terms, { signal, keepRows = false } = {}) {
  // 逐位元組比對只能忽略 ASCII 的大小寫；字詞含其他有大小寫之分的字母（例如 É）時不做篩選
  if (terms.some((t) => [...t].some((c) => CASED.test(c) && c.toLowerCase() !== c.toUpperCase()))) return true;
  const fold = (buf) => {
    const raw = buf.toString('latin1');
    const stripped = buf.length > 65536 && buf.includes(BASE64_MARKER) ? raw.replace(/"data":"[A-Za-z0-9+/=]{1024,}"/g, '"data":""') : raw;
    return stripped.toLowerCase();
  };
  // 顯示的文字會重新排版（例如工具參數的「key: value」），所以片語拆成單字比對，不受空白與標點影響
  const words = terms.flatMap((t) => t.split(/[\s:,{}[\]"]+/)).filter((w) => /[\p{L}\p{N}]/u.test(w));
  let left = words.map((t) => fold(Buffer.from(JSON.stringify(t).slice(1, -1), 'utf8')));
  if (!left.length) return true;
  const rows = keepRows ? [] : null;
  for await (const { buf } of readLines(file, { signal })) {
    const isShown = SHOWN.some((t) => buf.includes(t));
    if (rows && (isShown || buf.includes(SYSTEM))) rows.push(Buffer.from(buf));
    if (!isShown) continue;
    if (left.length) {
      const row = fold(buf);
      left = left.filter((t) => !row.includes(t));
      if (!left.length && !rows) return true;
    }
  }
  return !left.length ? (rows || true) : false;
}

module.exports = { userText, readTranscript, mayContain };
