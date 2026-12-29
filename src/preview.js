'use strict';
// 對話預覽面板。內容以資料傳給 webview，由 media/preview.js 產生畫面。

const vscode = require('vscode');
const crypto = require('crypto');
const { dateTime, fileSize } = require('./model');

const PAGE = 100;

/** 用 VSCode 內建的 Markdown 轉譯器；不可用時退回純文字。 */
async function renderMarkdown(text) {
  try {
    const html = await vscode.commands.executeCommand('markdown.api.render', text);
    if (typeof html === 'string') return html;
  } catch { /* 內建 Markdown 擴充套件被停用 */ }
  return null;
}

class Preview {
  /** @param {vscode.Uri} extensionUri @param {(action: string, conv: any) => void} onAction */
  constructor(extensionUri, onAction) {
    this.media = vscode.Uri.joinPath(extensionUri, 'media');
    this.onAction = onAction;
    this.panel = null;
    this.conv = null;
    this.load = 0;
  }

  /** @param {{ index: number, part?: number, terms: string[] }} [target] 開啟後要捲到的段落與要標示的字詞 */
  async show(conv, provider, target) {
    const old = this.conv;
    this.conv = conv;
    // 在同一份對話的搜尋結果之間切換時，不重新讀取
    if (target && this.panel && this.entries && old && old.id === conv.id && old.provider === conv.provider && old.mtimeMs === conv.mtimeMs) {
      this.panel.reveal(undefined, true);
      await this.focus(target);
      return;
    }
    const load = ++this.load;
    this.entries = null;
    if (!this.panel) this.create();
    this.panel.title = conv.title.length > 40 ? `${conv.title.slice(0, 40)}…` : conv.title;
    this.panel.reveal(undefined, true);
    this.post({ type: 'loading', title: conv.title });
    let data;
    try {
      data = await provider.read(conv);
    } catch (e) {
      if (load === this.load) this.post({ type: 'error', text: `無法讀取對話：${e.message}` });
      return;
    }
    if (load !== this.load || !this.panel) return;
    this.entries = data.entries;
    this.start = data.entries.length;
    this.models = data.models;
    this.header();
    if (target) await this.focus(target);
    else await this.more(load);
  }

  /** 捲到指定的段落；還沒載入時先往前載入到那裡。 */
  async focus(target) {
    const load = this.load;
    if (target.index < this.start) await this.more(load, Math.max(0, target.index - 5));
    if (load === this.load) this.post({ type: 'focus', ...target });
  }

  /** 對話搬移或改名後更新標頭，不重新載入內容。 */
  update(conv) {
    this.conv = conv;
    if (!this.panel) return;
    this.panel.title = conv.title;
    this.header();
  }

  header() {
    const c = this.conv;
    this.post({
      type: 'header',
      title: c.title,
      folder: c.folder,
      info: [
        `${dateTime(c.createdAt)} ～ ${dateTime(c.updatedAt)}`,
        `${(this.entries || []).filter((e) => e.role === 'user' && e.kind === 'prompt').length} 則提問`,
        ...(this.models || []),
        fileSize(c.bytes || c.size),
      ],
    });
  }

  /** 往前載入較早的內容，預設一頁。 */
  async more(load = this.load, target = this.start) {
    const from = Math.min(target, Math.max(0, this.start - PAGE));
    const slice = this.entries.slice(from, this.start);
    const items = await Promise.all(slice.map(async (entry, i) => {
      const e = { ...entry, index: from + i };
      const time = e.ts ? dateTime(e.ts) : '';
      if (e.role === 'user' && e.kind !== 'output') return { ...e, time, html: await renderMarkdown(e.text) };
      if (e.role !== 'assistant') return { ...e, time };
      const parts = await Promise.all(e.parts.map(async (p) => (p.type === 'text' ? { ...p, html: await renderMarkdown(p.text) } : p)));
      return { ...e, time, parts };
    }));
    if (load !== this.load) return;
    const first = this.start === this.entries.length;
    this.start = from;
    this.post({ type: 'entries', items, first, remaining: from });
  }

  close(conv) {
    if (this.panel && this.conv && (!conv || (this.conv.id === conv.id && this.conv.provider === conv.provider))) this.panel.dispose();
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
    const panel = vscode.window.createWebviewPanel('chatExplorer.preview', '對話', { viewColumn: vscode.ViewColumn.Active, preserveFocus: true }, {
      enableScripts: true, enableFindWidget: true, retainContextWhenHidden: true, localResourceRoots: [this.media],
    });
    panel.iconPath = new vscode.ThemeIcon('comment-discussion');
    panel.onDidDispose(() => {
      if (this.panel === panel) { this.panel = null; this.conv = null; this.entries = null; this.load++; }
    });
    panel.webview.onDidReceiveMessage((m) => {
      if (m.type === 'ready') {
        this.ready = true;
        for (const q of this.queue.splice(0)) panel.webview.postMessage(q);
      } else if (m.type === 'more') {
        if (this.entries && this.start > 0) this.more();
      } else if (m.type === 'action' && this.conv) {
        this.onAction(m.action, this.conv);
      }
    });
    const nonce = crypto.randomBytes(16).toString('hex');
    const uri = (f) => panel.webview.asWebviewUri(vscode.Uri.joinPath(this.media, f));
    // 對話內容可能含有任意 HTML：禁止行內樣式與腳本、外部資源及表單送出
    panel.webview.html = `<!DOCTYPE html>
<html lang="zh-Hant"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource}; script-src 'nonce-${nonce}'; form-action 'none'; base-uri 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${uri('preview.css')}"></head>
<body><header id="header" hidden></header><main id="main"></main>
<script nonce="${nonce}" src="${uri('preview.js')}"></script></body></html>`;
    this.panel = panel;
  }
}

module.exports = { Preview };
