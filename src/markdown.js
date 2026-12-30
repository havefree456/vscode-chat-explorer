'use strict';
// 把對話匯出成 Markdown，以及預覽前的文字處理。

const { dateTime } = require('./model');

/** 圍欄要比內容中最長的一串反引號更長，才不會提早結束。 */
function fence(text, lang = '') {
  const longest = Math.max(2, ...(text.match(/`+/g) || []).map((s) => s.length));
  const f = '`'.repeat(longest + 1);
  return `${f}${lang}\n${text}\n${f}`;
}

const HAS_TAG = /<(?=[a-zA-Z/!?])(?!(?:https?|mailto):|br\s*\/?>)/;
const TAG_LIKE = /<(?=[a-zA-Z/!?])(?!(?:https?|mailto):|br\s*\/?>)/g;
const FENCE = /(?:^|\n)[ \t>*+-]*(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?(?:\n[ \t>]*\1[^\n]*|$)|$)/g;

/** 在不含圍欄程式碼區塊的段落內，以線性查表略過行內程式碼並跳脫標籤。 */
function escapeInline(seg) {
  if (!HAS_TAG.test(seg)) return seg;
  const plain = (s) => s.replace(TAG_LIKE, '&lt;');
  const byLen = new Map();
  for (const m of seg.matchAll(/`+/g)) {
    const len = m[0].length;
    if (!byLen.has(len)) byLen.set(len, { pos: [], ptr: 0 });
    byLen.get(len).pos.push(m.index);
  }
  if (!byLen.size) return plain(seg);
  const re = /`+/g;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(seg))) {
    const len = m[0].length;
    const entry = byLen.get(len);
    while (entry.ptr < entry.pos.length && entry.pos[entry.ptr] <= m.index) entry.ptr++;
    if (entry.ptr >= entry.pos.length) continue;
    const end = entry.pos[entry.ptr++] + len;
    out += plain(seg.slice(last, m.index)) + seg.slice(m.index, end);
    last = re.lastIndex = end;
  }
  return out + plain(seg.slice(last));
}

/**
 * 讓程式碼以外的 <標籤> 顯示成文字。Markdown 會把它們當成 HTML，畫面上就看不到，
 * 例如「把 <signal> 接到 <port>」。保留自動連結與表格常用的 <br>。
 */
function escapeTags(text) {
  if (!text.includes('<') || !HAS_TAG.test(text)) return text;
  let out = '';
  let last = 0;
  for (const m of text.matchAll(FENCE)) {
    out += escapeInline(text.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  return out + escapeInline(text.slice(last));
}

const USER_HEADING = { prompt: '使用者', command: '指令', output: '指令輸出', notice: '系統通知', summary: '壓縮摘要' };

function toMarkdown(conv, { entries, models }) {
  const out = [
    `# ${conv.title}`, '',
    `- 資料夾：\`${conv.folder}\``,
    `- 對話編號：\`${conv.id}\``,
    `- 時間：${dateTime(conv.createdAt)} ～ ${dateTime(conv.updatedAt)}`,
  ];
  if (models.length) out.push(`- 模型：${models.join('、')}`);
  for (const e of entries) {
    out.push('');
    if (e.role === 'divider') { out.push('---', '', `*${e.text}*`); continue; }
    const when = e.ts ? `（${dateTime(e.ts)}）` : '';
    if (e.role === 'user') {
      out.push(`## ${USER_HEADING[e.kind]}${when}`, '', e.kind === 'output' ? fence(e.text) : e.text);
      continue;
    }
    out.push(`## 助理${when}`);
    for (const p of e.parts) {
      out.push('');
      if (p.type === 'text') out.push(p.text);
      else if (p.type === 'thinking') out.push('<details><summary>思考過程</summary>', '', p.text, '', '</details>');
      else {
        out.push(`**工具：${p.name}**${p.summary ? ` — ${p.summary}` : ''}`, '', fence(p.input));
        if (p.output) out.push('', p.error ? '錯誤：' : '輸出：', '', fence(p.output));
      }
    }
  }
  return `${out.join('\n')}\n`;
}

module.exports = { toMarkdown, fence, escapeTags };
