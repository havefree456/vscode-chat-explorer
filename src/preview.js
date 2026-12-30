'use strict';
// 對話預覽面板。內容以資料傳給 webview，由 media/preview.js 產生畫面。

const vscode = require('vscode');
const crypto = require('crypto');
const { WIN, mapLimit } = require('./fsx');
const { dayHeading, timeText, dateTime, spanText, modelText, fileSize, keyOf } = require('./model');
const { escapeTags } = require('./markdown');
const { isZh, t, webStrings } = require('./i18n');
const { FONT_PRESETS, normalizeSettings, portableCli } = require('./settings');

const PAGE = 100;
// 單一工具的輸入或輸出最多先顯示這麼多字，避免畫面過重；搜尋結果指到的會完整顯示
const CLIP = 20000;

const clip = (s) => (s && s.length > CLIP ? `${s.slice(0, CLIP)}\n${t('charsOmitted', { n: s.length - CLIP })}` : s);
const isQuestion = (e) => e.role === 'user' && (e.kind === 'prompt' || e.kind === 'command');
const oneLine = (s) => s.replace(/\s+/g, ' ').trim();
const clipEdits = (edits) => edits && edits.map((e) => ({ before: clip(e.before), after: clip(e.after) }));

/** 背景工作等系統通知只留一句摘要當標題，原文收合起來；無摘要時回傳 null 讓前端套用目前語言。 */
function noticeTitle(text) {
  const m = /<summary>([\s\S]*?)<\/summary>/.exec(text);
  return m ? oneLine(m[1]).slice(0, 160) : null;
}

const tabTitle = (s) => (s.length > 40 ? `${s.slice(0, 40)}…` : s);

/** 用 VSCode 內建的 Markdown 轉譯器；不可用時退回純文字。 */
async function renderMarkdown(text) {
  try {
    const html = await vscode.commands.executeCommand('markdown.api.render', escapeTags(text));
    if (typeof html === 'string') return html;
  } catch { /* 內建 Markdown 擴充套件被停用 */ }
  return null;
}

class Preview {
  /**
   * @param {vscode.Uri} extensionUri
   * @param {(action: string, conv: any) => void} onAction
   * @param {(key: string, value: any) => void} [onUpdateSetting]
   */
  constructor(extensionUri, onAction, onUpdateSetting = () => {}) {
    this.media = vscode.Uri.joinPath(extensionUri, 'media');
    this.onAction = onAction;
    this.onUpdateSetting = onUpdateSetting;
    this.settings = normalizeSettings();
    this.panel = null;
    this.conv = null;
    this.provider = null;
    this.load = 0;
    this.pending = Promise.resolve();
  }

  /** 套用最新外觀、語言與指令範本設定；若對話已開啟且語言變更，同步更新標頭、日期分隔與已載入段落。 */
  applySettings(settings, langChanged = false) {
    this.settings = settings;
    if (!this.panel) return;
    const strings = webStrings(this.settings.language);
    if (!this.conv) this.panel.title = strings.tabDefault;
    else this.panel.title = tabTitle(this.conv.title);
    const days = {};
    if (langChanged && this.entries) {
      for (let i = this.start; i < this.entries.length; i++) {
        if (this.entries[i].ts) days[i] = dayHeading(this.entries[i].ts);
      }
    }
    this.post({ type: 'settings', settings: this.settings, strings, presets: FONT_PRESETS, days: langChanged ? days : null });
    if (langChanged && this.conv && this.entries) {
      this.header();
      this.refreshLoadedLanguage().catch(() => {});
    }
  }

  /** 重新以新語言解析對話（更新［圖片］、省略字數等內嵌文字）並替換已載入範圍。 */
  async refreshLoadedLanguage() {
    const load = this.load;
    if (!this.conv || !this.provider || !this.entries) return;
    const data = await this.provider.read(this.conv, { limit: Infinity });
    if (load !== this.load || !this.panel || !this.entries) return;
    this.entries = data.entries;
    this.questions = data.entries.flatMap((e, index) => (isQuestion(e) ? [{ index, text: oneLine(e.text).slice(0, 160), time: e.ts ? timeText(e.ts) : '' }] : []));
    this.numbers = new Map(this.questions.map((q, i) => [q.index, i + 1]));
    this.header();
    const from = Math.min(this.start, this.entries.length);
    const items = await this.formatSlice(from, this.entries.length);
    if (load !== this.load || !this.panel) return;
    this.post({ type: 'replaceEntries', items, remaining: from });
  }

  /** @param {{ index: number, part?: number, terms: string[] }} [target] 開啟後要捲到的段落與要標示的字詞 */
  async show(conv, provider, target) {
    const old = this.conv;
    this.conv = conv;
    this.provider = provider;
    // 在同一份對話的搜尋結果之間切換時，不重新讀取
    if (target && this.panel && this.entries && old && keyOf(old) === keyOf(conv) && old.mtimeMs === conv.mtimeMs) {
      this.panel.reveal(undefined, true);
      await this.focus(target);
      return;
    }
    const load = ++this.load;
    this.entries = null;
    if (!this.panel) this.create();
    this.panel.title = tabTitle(conv.title);
    this.panel.reveal(undefined, true);
    const strings = webStrings(this.settings.language);
    this.post({ type: 'loading', title: conv.title });
    let data;
    try {
      data = await provider.read(conv, { limit: Infinity });
    } catch (e) {
      if (load === this.load) this.post({ type: 'error', text: strings.loadError.replace('{msg}', e.message) });
      return;
    }
    if (load !== this.load || !this.panel) return;
    this.entries = data.entries;
    this.start = data.entries.length;
    // 每個提問的序號，用在內容、導覽與「第幾個提問」
    this.questions = data.entries.flatMap((e, index) => (isQuestion(e) ? [{ index, text: oneLine(e.text).slice(0, 160), time: e.ts ? timeText(e.ts) : '' }] : []));
    this.numbers = new Map(this.questions.map((q, i) => [q.index, i + 1]));
    this.models = data.models;
    this.header();
    if (target) await this.focus(target);
    else await this.more(load);
  }

  /** 捲到指定的段落；還沒載入時先往前載入到那裡。 */
  async focus(target) {
    const load = this.load;
    if (target.index < this.start) await this.more(load, Math.max(0, target.index - 5));
    if (load !== this.load) return;
    const part = ((this.entries[target.index] || {}).parts || [])[target.part];
    if (part && part.type === 'tool' && (part.input.length > CLIP || (part.output || '').length > CLIP)) {
      this.post({ type: 'expand', index: target.index, part: target.part, tool: part });
    }
    this.post({ type: 'focus', ...target });
  }

  /** 從導覽跳到某個提問。 */
  async jump(index) {
    const load = this.load;
    if (!this.entries || !(index >= 0 && index < this.entries.length)) return;
    if (index < this.start) await this.more(load, Math.max(0, index - 2));
    if (load === this.load) this.post({ type: 'scroll', index });
  }

  /** 對話搬移或改名後更新標頭，不重新載入內容。 */
  update(conv) {
    this.conv = conv;
    if (!this.panel) return;
    this.panel.title = tabTitle(conv.title);
    this.header();
  }

  header() {
    const c = this.conv;
    const rangeSep = isZh(this.settings.language) ? ' ～ ' : ' – ';
    this.post({
      type: 'header',
      title: c.title,
      folder: c.folder,
      id: c.id,
      branch: c.branch || '',
      claudeCmd: portableCli(this.provider),
      win: WIN,
      span: spanText(c.createdAt, c.updatedAt),
      spanDetail: `${dateTime(c.createdAt)}${rangeSep}${dateTime(c.updatedAt)}`,
      info: [...(this.models || []).map(modelText), fileSize(c.bytes || c.size)],
      questions: this.questions || [],
      settings: this.settings,
      strings: webStrings(this.settings.language),
    });
  }

  /** 往前載入較早的內容，預設一頁；指定 target 時分頁載入到該位置，避免一次轉譯整份長對話。 */
  more(load = this.load, target) {
    const run = async () => {
      if (target === undefined) return this.loadEarlier(load);
      while (load === this.load && this.entries && this.start > target) {
        const prev = this.start;
        await this.loadEarlier(load);
        if (this.start === prev) break;
      }
    };
    this.pending = this.pending.then(run, run);
    return this.pending;
  }

  async formatSlice(from, to) {
    const slice = this.entries.slice(from, to);
    return mapLimit(slice, 16, async (entry, i) => {
      const e = { ...entry, index: from + i, number: this.numbers.get(from + i) };
      const time = e.ts ? timeText(e.ts) : '';
      if (e.ts) e.day = dayHeading(e.ts);
      if (e.kind === 'notice') e.title = noticeTitle(e.text);
      // 使用者輸入的內容照原樣顯示（保留換行與符號）；只有系統產生的長文用 Markdown
      if (e.role === 'user' && (e.kind === 'summary' || e.kind === 'notice')) return { ...e, time, html: await renderMarkdown(e.text) };
      if (e.role !== 'assistant') return { ...e, time };
      const parts = await Promise.all(e.parts.map(async (p) => {
        if (p.type === 'tool') return { ...p, input: clip(p.input), output: clip(p.output), edits: clipEdits(p.edits) };
        return p.type === 'text' ? { ...p, html: await renderMarkdown(p.text) } : p;
      }));
      return { ...e, time, parts };
    });
  }

  async loadEarlier(load) {
    if (load !== this.load || !this.entries) return;
    const first = this.start === this.entries.length;
    if (!first && this.start === 0) return;
    const from = Math.max(0, this.start - PAGE);
    const items = await this.formatSlice(from, this.start);
    if (load !== this.load) return;
    this.start = from;
    this.post({ type: 'entries', items, first, remaining: from });
  }

  close(conv) {
    if (this.panel && this.conv && (!conv || keyOf(this.conv) === keyOf(conv))) this.panel.dispose();
  }

  post(msg) {
    if (!this.panel) return;
    // webview 尚未載入完成前的訊息會遺失，先排隊
    if (this.ready) this.panel.webview.postMessage(msg);
    else this.queue.push(msg);
  }

  create() {
    this.ready = false;
    this.queue = [];
    const strings = webStrings(this.settings.language);
    const panel = vscode.window.createWebviewPanel('chatExplorer.preview', strings.tabDefault, { viewColumn: vscode.ViewColumn.Active, preserveFocus: true }, {
      enableScripts: true, enableFindWidget: true, retainContextWhenHidden: true, localResourceRoots: [this.media],
    });
    panel.iconPath = new vscode.ThemeIcon('comment-discussion');
    panel.onDidDispose(() => {
      if (this.panel === panel) { this.panel = null; this.conv = null; this.provider = null; this.entries = null; this.load++; }
    });
    panel.webview.onDidReceiveMessage((m) => {
      if (m.type === 'ready') {
        const reloaded = this.ready;
        this.ready = true;
        for (const q of this.queue.splice(0)) panel.webview.postMessage(q);
        // 面板移到新視窗時網頁會重新載入，要把內容再送一次
        if (reloaded && this.entries) {
          this.load++;
          this.start = this.entries.length;
          this.header();
          this.more();
        }
      } else if (m.type === 'more') {
        if (this.entries && this.start > 0) this.more();
      } else if (m.type === 'jump') {
        this.jump(m.index);
      } else if (m.type === 'copy' && typeof m.text === 'string') {
        vscode.env.clipboard.writeText(m.text);
      } else if (m.type === 'action' && this.conv) {
        this.onAction(m.action, this.conv);
      } else if (m.type === 'updateSetting' && typeof m.key === 'string') {
        this.onUpdateSetting(m.key, m.value);
      }
    });
    const nonce = crypto.randomBytes(16).toString('hex');
    const uri = (f) => panel.webview.asWebviewUri(vscode.Uri.joinPath(this.media, f));
    const boot = JSON.stringify({
      settings: this.settings,
      strings,
      presets: FONT_PRESETS,
    }).replace(/</g, '\\u003c');
    const langAttr = this.settings.language === 'zh-TW' ? 'zh-Hant' : 'en';
    // 對話內容可能含有任意 HTML：禁止行內樣式與腳本、外部資源及表單送出；動態字級與寬度僅寫入帶 nonce 的 <style>
    panel.webview.html = `<!DOCTYPE html>
<html lang="${langAttr}" data-theme="${this.settings.colorTheme}" data-layout="${this.settings.layoutStyle}"><head><meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}'; form-action 'none'; base-uri 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${uri('preview.css')}">
<style id="custom-vars" nonce="${nonce}"></style></head>
<body><header id="header" hidden></header><aside id="settings" role="dialog" hidden></aside><div id="layout"><main id="main"></main><nav id="outline" hidden></nav></div>
<script id="boot" type="application/json" nonce="${nonce}">${boot}</script>
<script nonce="${nonce}" src="${uri('preview.js')}"></script></body></html>`;
    this.panel = panel;
  }
}

module.exports = { Preview };
