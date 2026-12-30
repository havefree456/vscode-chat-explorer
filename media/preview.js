(() => {
  'use strict';
  const vscode = acquireVsCodeApi();
  const header = document.getElementById('header');
  const main = document.getElementById('main');

  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };

  // html 由 VSCode 的 Markdown 轉譯器產生；CSP 已擋下腳本、行內樣式與外部資源
  const prose = (text, html) => {
    const n = el('div', html ? 'prose' : 'prose plain');
    if (html) n.innerHTML = html;
    else n.textContent = text;
    return n;
  };

  const fold = (cls, label, ...body) => {
    const d = el('details', cls);
    const s = el('summary');
    s.append(...label);
    d.append(s, ...body);
    return d;
  };

  const USER = { prompt: '你', command: '指令', output: '指令輸出', notice: '系統通知', summary: '壓縮摘要' };

  // ---- 標示搜尋字詞 ----

  let terms = [];

  /** 找出 root 底下所有符合的文字範圍。 */
  function find(root) {
    const ranges = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode() && ranges.length < 5000) {
      const text = walker.currentNode.data.toLowerCase();
      for (const t of terms) {
        for (let i = text.indexOf(t); i !== -1; i = text.indexOf(t, i + t.length)) {
          const r = new Range();
          r.setStart(walker.currentNode, i);
          r.setEnd(walker.currentNode, Math.min(i + t.length, walker.currentNode.length));
          ranges.push(r);
        }
      }
    }
    return ranges;
  }

  function highlight() {
    if (terms.length) CSS.highlights.set('match', new Highlight(...find(main)));
    else CSS.highlights.delete('match');
  }

  function focus(m) {
    terms = m.terms.map((t) => t.toLowerCase());
    highlight();
    const section = document.getElementById(`e${m.index}`);
    if (!section) return;
    const target = (m.part !== undefined && section.children[m.part + 1]) || section;
    for (const d of [target, ...target.querySelectorAll('details')]) if (d.tagName === 'DETAILS') d.open = true;
    const [first] = find(target);
    const pre = first && first.startContainer.parentElement.closest('pre');
    if (pre) pre.scrollTop += first.getBoundingClientRect().top - pre.getBoundingClientRect().top - 60;
    const top = (first || target).getBoundingClientRect().top;
    window.scrollBy(0, top - header.offsetHeight - 80);
  }

  /** 顯示先前省略的完整工具輸入與輸出。 */
  function expand(m) {
    const section = document.getElementById(`e${m.index}`);
    const target = section && section.children[m.part + 1];
    if (!target) return;
    for (const k of ['input', 'output']) {
      const pre = target.querySelector(`pre.${k}`);
      if (pre && m[k]) pre.textContent = m[k];
    }
  }

  function part(p) {
    if (p.type === 'text') {
      const n = prose(p.text, p.html);
      if (p.error) n.classList.add('error');
      return n;
    }
    if (p.type === 'thinking') return fold('thinking', [el('span', 'name', '思考過程')], prose(p.text));
    const label = [el('span', 'name', p.name)];
    if (p.summary) label.push(el('span', 'hint', p.summary));
    if (p.error) label.push(el('span', 'failed', '失敗'));
    const body = [el('pre', 'input', p.input || '（無參數）')];
    if (p.output) body.push(el('pre', 'output', p.output));
    return fold('tool', label, ...body);
  }

  function entry(e) {
    if (e.role === 'divider') return el('div', 'divider', e.text);
    const n = el('section', e.role === 'user' ? `user ${e.kind}` : 'assistant');
    n.id = `e${e.index}`;
    const head = el('div', 'who');
    head.append(el('span', 'name', e.role === 'user' ? USER[e.kind] : '助理'), el('time', '', e.time));
    n.append(head);
    if (e.role === 'assistant') n.append(...e.parts.map(part));
    else if (e.kind === 'output') n.append(el('pre', 'output', e.text));
    else if (e.kind === 'summary' || e.kind === 'notice') n.append(fold('thinking', [el('span', 'name', '展開內容')], prose(e.text, e.html)));
    else n.append(prose(e.text, e.html));
    return n;
  }

  function renderHeader(m) {
    header.hidden = false;
    header.replaceChildren();
    const actions = el('div', 'actions');
    for (const [action, label] of [['resume', '在終端機繼續'], ['moveTo', '移動到…'], ['copyTo', '複製到…'], ['rename', '重新命名…'], ['export', '匯出…'], ['delete', '刪除']]) {
      const b = el('button', action === 'resume' ? 'primary' : '', label);
      b.addEventListener('click', () => vscode.postMessage({ type: 'action', action }));
      actions.append(b);
    }
    const info = el('ul', 'info');
    for (const i of m.info) info.append(el('li', '', i));
    header.append(el('h1', '', m.title), el('div', 'folder', m.folder), info, actions);
  }

  function renderEntries(m) {
    const old = document.getElementById('more');
    if (old) old.remove();
    const height = document.body.scrollHeight;
    const frag = document.createDocumentFragment();
    if (m.remaining) {
      const b = el('button', '', `載入較早的內容（還有 ${m.remaining} 段）`);
      b.id = 'more';
      b.addEventListener('click', () => { b.disabled = true; vscode.postMessage({ type: 'more' }); });
      frag.append(b);
    }
    if (m.first) main.replaceChildren();
    if (m.first && !m.items.length) frag.append(el('p', 'status', '這個對話沒有可顯示的內容。'));
    for (const e of m.items) frag.append(entry(e));
    main.prepend(frag);
    if (terms.length) highlight();
    // 首次顯示捲到最新內容；載入較早的內容時維持原本的閱讀位置
    if (m.first) window.scrollTo(0, document.body.scrollHeight);
    else window.scrollBy(0, document.body.scrollHeight - height);
  }

  window.addEventListener('message', ({ data: m }) => {
    if (m.type === 'loading') {
      header.hidden = true;
      terms = [];
      highlight();
      main.replaceChildren(el('p', 'status', `正在讀取「${m.title}」…`));
    } else if (m.type === 'error') main.replaceChildren(el('p', 'status error', m.text));
    else if (m.type === 'header') renderHeader(m);
    else if (m.type === 'entries') renderEntries(m);
    else if (m.type === 'expand') expand(m);
    else if (m.type === 'focus') focus(m);
  });
  vscode.postMessage({ type: 'ready' });
})();
