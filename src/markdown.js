'use strict';
// 把對話匯出成 Markdown。

const { dateTime } = require('./model');

/** 圍欄要比內容中最長的一串反引號更長，才不會提早結束。 */
function fence(text, lang = '') {
  const longest = Math.max(2, ...(text.match(/`+/g) || []).map((s) => s.length));
  const f = '`'.repeat(longest + 1);
  return `${f}${lang}\n${text}\n${f}`;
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

module.exports = { toMarkdown, fence };
