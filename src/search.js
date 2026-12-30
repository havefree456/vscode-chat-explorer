'use strict';
// 對話內容搜尋。只處理預覽用的項目清單，與對話的儲存格式無關。

const { t } = require('./i18n');

const MAX_MATCHES = 50;
const BEFORE = 24;
const LENGTH = 140;
const USER_KEY = { prompt: 'searchYou', command: 'searchCommand', output: 'searchOutput', notice: 'searchNotice', summary: 'searchSummary' };

/** 以空白分隔的字詞都要出現；用雙引號括住的視為一個詞。 */
function parseQuery(query) {
  const terms = [];
  for (const m of query.matchAll(/"([^"]+)"|(\S+)/g)) {
    const t = (m[1] || m[2]).trim();
    if (t && !terms.some((x) => x.toLowerCase() === t.toLowerCase())) terms.push(t);
  }
  return terms;
}

function* segments(entries) {
  for (const [index, e] of entries.entries()) {
    if (e.role === 'user') yield { index, ts: e.ts, label: t(USER_KEY[e.kind] || 'searchYou'), text: e.text };
    if (e.role !== 'assistant') continue;
    for (const [part, p] of e.parts.entries()) {
      if (p.type === 'tool') yield { index, part, ts: e.ts, label: p.name, text: `${p.input}\n${p.output || ''}` };
      else yield { index, part, ts: e.ts, label: p.type === 'text' ? t('searchAssistant') : t('searchThinking'), text: p.text };
    }
  }
}

/** 取出第一個符合處前後的文字，並標出要強調的範圍。 */
function snippet(text, at, lower) {
  const from = Math.max(0, at - BEFORE);
  const body = text.slice(from, from + LENGTH * 2).replace(/\s+/g, ' ').trim().slice(0, LENGTH);
  const s = `${from ? '…' : ''}${body}`;
  const low = s.toLowerCase();
  const marks = [];
  for (const t of lower) for (let i = low.indexOf(t); i !== -1; i = low.indexOf(t, i + t.length)) marks.push([i, i + t.length]);
  marks.sort((a, b) => a[0] - b[0]);
  return { text: s, marks: marks.filter((m, i) => !i || m[0] >= marks[i - 1][1]) };
}

/**
 * 回傳 { total, matches }；所有字詞都出現在這份對話中才算符合，否則回傳 null。
 * 若有段落同時包含全部字詞，就只列出那些段落，否則列出包含任一字詞的段落。
 */
function searchEntries(entries, terms) {
  const lower = terms.map((t) => t.toLowerCase());
  if (!lower.length) return null;
  const seen = new Set();
  const all = [];
  const any = [];
  let allTotal = 0;
  let anyTotal = 0;
  for (const s of segments(entries)) {
    const text = s.text.toLowerCase();
    const at = lower.map((t) => text.indexOf(t));
    const hits = at.filter((i) => i !== -1);
    if (!hits.length) continue;
    at.forEach((i, k) => { if (i !== -1) seen.add(k); });
    const first = Math.min(...hits);
    if (hits.length === lower.length) {
      allTotal++;
      if (all.length < MAX_MATCHES) all.push({ index: s.index, part: s.part, ts: s.ts, label: s.label, ...snippet(s.text, first, lower) });
    } else {
      anyTotal++;
      if (!allTotal && any.length < MAX_MATCHES) any.push({ index: s.index, part: s.part, ts: s.ts, label: s.label, ...snippet(s.text, first, lower) });
    }
  }
  if (seen.size < lower.length) return null;
  return {
    total: allTotal || anyTotal,
    matches: allTotal ? all : any,
  };
}

module.exports = { parseQuery, searchEntries };
