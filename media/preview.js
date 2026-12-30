(() => {
  'use strict';
  const vscode = acquireVsCodeApi();
  const header = document.getElementById('header');
  const settingsPanel = document.getElementById('settings');
  const main = document.getElementById('main');
  const outline = document.getElementById('outline');
  const customVars = document.getElementById('custom-vars');

  const bootEl = document.getElementById('boot');
  const boot = bootEl ? JSON.parse(bootEl.textContent) : {};
  const restoredState = (typeof vscode.getState === 'function' && vscode.getState()) || null;

  let cfg = {
    language: 'en',
    copyCommandTemplate: 'cd {path} && claude --resume {resume-number}',
    fontSize: 14,
    fontFamily: '',
    colorTheme: 'vscode',
    layoutStyle: 'editorial',
    contentWidth: 920,
    outlineWidth: 264,
    ...(boot.settings || {}),
    ...(restoredState || {}),
  };
  let S = boot.strings || {};
  const PRESETS = boot.presets || {
    default: '',
    sans: "system-ui, -apple-system, 'Segoe UI', 'PingFang TC', 'Noto Sans TC', 'Microsoft JhengHei', sans-serif",
    serif: "Georgia, 'Iowan Old Style', 'Noto Serif TC', 'PMingLiU', 'Times New Roman', serif",
    mono: 'var(--vscode-editor-font-family), ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  };

  let headerMeta = null;
  let loadingTitle = null;
  let loadedItems = []; // 已載入的段落（由舊到新），供切換語言時原地重繪
  let remainingCount = 0;
  let settingsOpen = false;
  let renderedLang = (boot.settings && boot.settings.language) || cfg.language || 'en';

  const persistWebviewState = () => {
    if (typeof vscode.setState === 'function') vscode.setState(cfg);
  };

  // ---- 套用外觀設定 ----

  function sanitizeCssFont(v) {
    return String(v || '').replace(/[;{}<>\\\r\n\0]/g, '').replace(/url\s*\(/gi, '').trim().slice(0, 240);
  }

  function applyAppearance() {
    const root = document.documentElement;
    root.lang = cfg.language === 'zh-TW' ? 'zh-Hant' : 'en';
    root.dataset.theme = cfg.colorTheme || 'vscode';
    root.dataset.layout = cfg.layoutStyle || 'editorial';
    const size = Math.min(24, Math.max(11, Number(cfg.fontSize) || 14));
    const widthNum = Number(cfg.contentWidth);
    const maxWidth = Number.isFinite(widthNum) && widthNum <= 0 ? 'none' : `${Math.min(2400, Math.max(500, widthNum || 920))}px`;
    const outlineW = Math.min(640, Math.max(160, Math.round(Number(cfg.outlineWidth) || 264)));
    const font = sanitizeCssFont(cfg.fontFamily);
    const rules = [
      `--font-size: ${size}px;`,
      `--max-width: ${maxWidth};`,
      `--outline-width: ${outlineW}px;`,
      font ? `--content-font: ${font};` : '--content-font: var(--vscode-font-family, system-ui, sans-serif);',
    ];
    if (customVars) customVars.textContent = `:root { ${rules.join(' ')} }`;
  }

  applyAppearance();

  // ---- 指令範本預覽 ----

  function quotePath(p, quote, win) {
    const str = String(p || '');
    if (quote === '"') return win ? str.replace(/"/g, '""') : str.replace(/(["\\$`])/g, '\\$1');
    if (quote === "'") return win ? str.replace(/'/g, "''") : str.replace(/'/g, "'\\''");
    if (!str || /[\s"'`$;&|<>()*?[\]{}!#^]/.test(str)) {
      return win ? `"${str.replace(/"/g, '""')}"` : `"${str.replace(/(["\\$`])/g, '\\$1')}"`;
    }
    return str;
  }

  function previewCommand() {
    const tpl = (cfg.copyCommandTemplate || '').trim() || 'cd {path} && claude --resume {resume-number}';
    if (!headerMeta) return tpl;
    const win = !!headerMeta.win;
    const cli = headerMeta.claudeCmd || 'claude';
    const fullCmd = `${cli} --resume ${headerMeta.id || ''}`;
    const usedClaude = /\{(claude|command)\}/i.test(tpl);
    let out = tpl.replace(/(["']?)\{([A-Za-z0-9_-]+)\}\1/g, (full, q, raw) => {
      const k = raw.toLowerCase();
      if (k === 'path' || k === 'cwd' || k === 'folder') return `${q}${quotePath(headerMeta.folder, q, win)}${q}`;
      if (k === 'resume-number' || k === 'id' || k === 'session-id' || k === 'sessionid') return `${q}${headerMeta.id || ''}${q}`;
      if (k === 'claude') return `${q}${cli}${q}`;
      if (k === 'command') return `${q}${fullCmd}${q}`;
      if (k === 'title') return q ? `${q}${quotePath(headerMeta.title, q, win)}${q}` : quotePath(headerMeta.title, '', win);
      if (k === 'branch') return `${q}${headerMeta.branch || ''}${q}`;
      return full;
    });
    if (!usedClaude && cli !== 'claude' && !out.includes('CLAUDE_CONFIG_DIR')) {
      out = out.replace(/(^|&&\s*|;\s*|\(\s*)claude(?=\s|$)/, (_, p) => `${p}${cli}`);
    }
    return out;
  }

  // ---- 設定同步與防遺失佇列 ----

  const timers = new Map();
  const pendingValues = new Map();

  function saveSetting(key, value, delay = 0) {
    persistWebviewState();
    if (timers.has(key)) clearTimeout(timers.get(key));
    if (!delay) {
      timers.delete(key);
      pendingValues.delete(key);
      vscode.postMessage({ type: 'updateSetting', key, value });
      return;
    }
    pendingValues.set(key, value);
    timers.set(key, setTimeout(() => {
      timers.delete(key);
      pendingValues.delete(key);
      vscode.postMessage({ type: 'updateSetting', key, value });
    }, delay));
  }

  function flushSettings() {
    for (const [key, timer] of timers) {
      clearTimeout(timer);
      vscode.postMessage({ type: 'updateSetting', key, value: pendingValues.get(key) });
    }
    timers.clear();
    pendingValues.clear();
  }

  function mergeIncomingSettings(incoming) {
    if (!incoming) return;
    const next = { ...cfg, ...incoming };
    for (const [k, v] of pendingValues) {
      if (k !== 'reset') next[k] = v;
    }
    cfg = next;
    persistWebviewState();
  }

  // ---- 產生元素 ----

  const el = (tag, cls, ...children) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    n.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
    return n;
  };

  // 16×16 的線條圖示；folder 為實心，與左側清單的資料夾一致
  const PATHS = {
    folder: 'M1.5 4A1.5 1.5 0 0 1 3 2.5h2.9l1.7 1.8H13A1.5 1.5 0 0 1 14.5 5.8V12A1.5 1.5 0 0 1 13 13.5H3A1.5 1.5 0 0 1 1.5 12z',
    play: 'M5 3.2v9.6l7.6-4.8z',
    copy: 'M5.8 5.8h7.7v7.7H5.8zM10.2 5.8V2.5H2.5v7.7h3.3',
    check: 'M3 8.5l3.2 3.2L13 4.8',
    rename: 'M3 13l.6-3L10.8 2.8l2.4 2.4L6 12.4zM9.2 4.4l2.4 2.4',
    export: 'M8 2v8M4.8 7 8 10.2 11.2 7M3 13.5h10',
    delete: 'M3 4.5h10M6.5 4.5v-2h3v2M4.3 4.5l.6 9h6.2l.6-9M6.8 7v4M9.2 7v4',
    settings: 'M2.5 4.5h11M2.5 8h11M2.5 11.5h11M5.5 3v3M10.5 6.5v3M6.8 10v3',
    up: 'M4 10l4-4 4 4',
    down: 'M4 6l4 4 4-4',
    close: 'M4 4l8 8M12 4l-8 8',
    list: 'M2.5 4h1M2.5 8h1M2.5 12h1M6 4h7.5M6 8h7.5M6 12h7.5',
    terminal: 'M3 4.5 6.5 8 3 11.5M8.5 12H13',
    file: 'M4 2h5l3 3v9H4zM9 2v3h3',
    search: 'M7 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM10 10l3.5 3.5',
    web: 'M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2zM2 8h12M8 2c2 1.8 2.6 3.8 2.6 6S10 12.2 8 14M8 2C6 3.8 5.4 5.8 5.4 8S6 12.2 8 14',
    agent: 'M8 2.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM3 13.5c.4-2.7 2.4-4 5-4s4.6 1.3 5 4',
    tasks: 'M2.5 4.5 4 6l2.5-3M2.5 11 4 12.5l2.5-3M9 4.5h4.5M9 11h4.5',
    think: 'M8 2.2a4 4 0 0 0-2.3 7.3V11h4.6V9.5A4 4 0 0 0 8 2.2zM6.3 13.5h3.4',
    tool: 'M13.3 4.7l-2.1 2.1-2-2 2.1-2.1a3.7 3.7 0 0 0-4.7 4.7L2.5 11.5l2 2 4.1-4.1a3.7 3.7 0 0 0 4.7-4.7z',
  };
  const SVG = 'http://www.w3.org/2000/svg';
  const icon = (name) => {
    const s = document.createElementNS(SVG, 'svg');
    s.setAttribute('viewBox', '0 0 16 16');
    s.setAttribute('aria-hidden', 'true');
    s.classList.add('icon', `icon-${name}`);
    const p = document.createElementNS(SVG, 'path');
    p.setAttribute('d', PATHS[name]);
    s.append(p);
    return s;
  };

  const button = (cls, label, iconName, onClick, text) => {
    const b = el('button', cls, iconName && icon(iconName), text && el('span', 'label', text));
    b.type = 'button';
    b.title = label;
    b.setAttribute('aria-label', label);
    b.addEventListener('click', onClick);
    return b;
  };

  const copyButton = (label, getText) => {
    const b = button('ghost copy', label, 'copy', () => {
      vscode.postMessage({ type: 'copy', text: getText() });
      b.classList.add('done');
      b.title = S.copied || 'Copied';
      setTimeout(() => { b.classList.remove('done'); b.title = label; }, 1500);
    });
    return b;
  };

  // html 由 VSCode 的 Markdown 轉譯器產生；CSP 已擋下腳本、行內樣式與外部資源
  const prose = (text, html) => {
    const n = el('div', html ? 'prose' : 'prose plain');
    if (!html) {
      n.textContent = text;
      return n;
    }
    n.innerHTML = html;
    for (const pre of n.querySelectorAll('pre')) {
      const box = el('div', 'code');
      pre.replaceWith(box);
      box.append(pre, copyButton(S.copyCode || 'Copy code', () => pre.textContent.replace(/\n$/, '')));
    }
    for (const table of n.querySelectorAll('table')) {
      const box = el('div', 'table');
      table.replaceWith(box);
      box.append(table);
    }
    return n;
  };

  // ---- 工具紀錄 ----

  const TOOL_RULES = [
    [/^(Bash|PowerShell|BashOutput)$/, 'terminal', 'terminal'],
    [/^(Read|NotebookRead)$/, 'read', 'file'],
    [/^Write$/, 'write', 'rename'],
    [/^(Edit|MultiEdit|NotebookEdit)$/, 'edit', 'rename'],
    [/^(Grep|Glob|LS)$/, 'search', 'search'],
    [/^WebSearch$/i, 'webSearch', 'web'],
    [/^WebFetch$/i, 'webFetch', 'web'],
    [/^(Agent|Task)$/, 'agent', 'agent'],
    [/^(TodoWrite|Task[A-Z])/, 'tasks', 'tasks'],
    [/^Skill$/, 'skill', 'tool'],
    [/^AskUserQuestion$/, 'ask', 'agent'],
  ];
  const describe = (name) => {
    const tRule = TOOL_RULES.find(([re]) => re.test(name));
    const tools = S.tools || {};
    return tRule
      ? { label: tools[tRule[1]] || tRule[1], icon: tRule[2] }
      : { label: name.replace(/^mcp__.+?__/, ''), icon: 'tool' };
  };

  const block = (caption, cls, text) => el(
    'div',
    'io',
    el('div', 'caption', caption),
    el('div', 'code', el('pre', cls, text), copyButton(`${S.copyPrefix || 'Copy '}${caption}`, () => text)),
  );

  /** 以增刪兩段顯示修改，前後相同的行只留最近的三行。 */
  function diff({ before, after }) {
    const a = before ? before.split('\n') : [];
    const b = after ? after.split('\n') : [];
    let head = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) head++;
    let tail = 0;
    while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
    const pre = el('pre', 'diff');
    const add = (cls, sign, rows) => rows.forEach((r) => pre.append(el('span', cls, `${sign} ${r}\n`)));
    add('same', ' ', a.slice(Math.max(0, head - 3), head));
    add('gone', '-', a.slice(head, a.length - tail));
    add('new', '+', b.slice(head, b.length - tail));
    add('same', ' ', a.slice(a.length - tail, a.length - tail + 3));
    return pre;
  }

  function toolBody(p) {
    const body = el('div', 'detail');
    if (p.edits) {
      body.append(el('div', 'io', p.file !== p.summary && el('div', 'caption', p.file), ...p.edits.map(diff)));
      if (p.error && p.output) body.append(block(S.errCaption || 'Error', 'output', p.output));
      return body;
    }
    const inCap = describe(p.name).icon === 'terminal' ? (S.cmdCaption || 'Command') : (S.argsCaption || 'Arguments');
    body.append(block(inCap, 'input', p.input || (S.noArgs || '(no arguments)')));
    if (p.output) body.append(block(p.error ? (S.errCaption || 'Error') : (S.outCaption || 'Output'), 'output', p.output));
    return body;
  }

  function step(p, i) {
    const d = el('details', 'step');
    d.dataset.part = i;
    if (p.type === 'thinking') {
      d.classList.add('thinking');
      d.append(el('summary', '', icon('think'), el('span', 'what', S.thinking || 'Thinking')), prose(p.text));
      return d;
    }
    const tInfo = describe(p.name);
    const s = el('summary', '', icon(tInfo.icon), el('span', 'what', tInfo.label), p.summary && el('span', 'hint', p.summary), p.error && el('span', 'failed', S.failed || 'Failed'));
    s.title = p.name;
    d.append(s, toolBody(p));
    return d;
  }

  /** 連續的工具與思考收成一行，不打斷閱讀。 */
  function steps(group) {
    const rows = group.map(([p, i]) => step(p, i));
    if (rows.length === 1) return rows[0];
    const counts = new Map();
    let failed = 0;
    for (const [p] of group) {
      if (p.type !== 'tool') continue;
      const { label } = describe(p.name);
      counts.set(label, (counts.get(label) || 0) + 1);
      if (p.error) failed++;
    }
    const kinds = [...counts].sort((a, b) => b[1] - a[1]);
    const sep = S.stepSep || ', ';
    const timesTpl = S.stepTimes || '{label} ×{n}';
    const text = kinds.slice(0, 4).map(([k, n]) => (n > 1 ? timesTpl.replace('{label}', k).replace('{n}', n) : k)).join(sep) + (kinds.length > 4 ? '…' : '');
    const stepsText = (S.stepsCount || '{n} steps').replace('{n}', rows.length);
    const failedText = (S.failedCount || '{n} failed').replace('{n}', failed);
    return el('details', 'steps',
      el('summary', '', el('span', 'what', stepsText), el('span', 'hint', text), failed > 0 && el('span', 'failed', failedText)),
      el('div', 'list', ...rows));
  }

  // ---- 對話段落 ----

  function question(e) {
    const text = prose(e.text);
    const tag = e.queued ? (S.queuedTag || 'Sent while busy') : e.kind === 'command' ? (S.commandTag || 'Command') : '';
    const meta = el('div', 'meta', el('span', 'qnum', `#${e.number}`), e.time && el('time', '', e.time), tag && el('span', '', tag));
    return el('section', `ask ${e.kind}`, el('div', 'gutter', String(e.number)), el('div', 'body', text, meta), copyButton(S.copyPrompt || 'Copy prompt', () => e.text));
  }

  function answer(e) {
    const body = el('div', 'body');
    let group = [];
    const flush = () => { if (group.length) body.append(steps(group)); group = []; };
    e.parts.forEach((p, i) => {
      if (p.type !== 'text') { group.push([p, i]); return; }
      flush();
      const n = prose(p.text, p.html);
      n.dataset.part = i;
      if (p.error) n.classList.add('error');
      body.append(n);
    });
    flush();
    const texts = e.parts.filter((p) => p.type === 'text').map((p) => p.text);
    return el('section', 'answer', el('div', 'gutter', texts.length > 0 && copyButton(S.copyAnswer || 'Copy answer', () => texts.join('\n\n'))), body);
  }

  function entry(e) {
    let n;
    if (e.role === 'divider') n = el('section', 'break', el('span', '', S.compactedDivider || 'Earlier messages were compacted into a summary here'));
    else if (e.role === 'assistant') n = answer(e);
    else if (e.number) n = question(e);
    else {
      const body = e.kind === 'output' ? el('div', 'code', el('pre', 'output', e.text)) : prose(e.text, e.html);
      const title = e.kind === 'output'
        ? (S.commandOutput || 'Command Output')
        : e.kind === 'summary'
          ? (S.priorSummary || 'Summary of Earlier Conversation')
          : (e.title || S.systemNotice || 'System Notice');
      n = el('section', 'aside', el('div', 'gutter'), el('div', 'body', el('details', 'step', el('summary', '', el('span', 'what', title)), el('div', 'detail', body))));
    }
    n.id = `e${e.index}`;
    if (e.day) n.dataset.day = e.day;
    return n;
  }

  /** 太長的提問先收合，避免一則貼上的紀錄佔滿畫面。 */
  function clamp(section) {
    const text = section.querySelector('.prose');
    if (text.scrollHeight <= text.clientHeight + 40) { text.classList.add('open'); return; }
    text.classList.add('long');
    const lbl = S.showAll || 'Show all';
    const b = button('more', lbl, null, () => { text.classList.add('open'); b.remove(); }, lbl);
    text.after(b);
  }

  const open = (node) => {
    for (let p = node; p && p !== main; p = p.parentElement) {
      if (p.tagName === 'DETAILS') p.open = true;
      if (p.matches('.ask .prose:not(.open)')) { p.classList.add('open'); const b = p.parentElement.querySelector('.more'); if (b) b.remove(); }
    }
  };

  // ---- 設定面板 ----

  let settingsBtn = null;
  let cmdPreviewNode = null;
  let syncOutlineWidthControl = null;

  function updateCmdPreview() {
    if (cmdPreviewNode) cmdPreviewNode.textContent = previewCommand();
    if (copyCmdBtn && !copyCmdBtn.classList.contains('done')) {
      copyCmdBtn.title = `${S.copyCommandTip || 'Copy resume command'}\n${previewCommand()}`;
    }
  }

  function showSettings(on, restoreFocus = false) {
    if (!on) flushSettings();
    settingsOpen = on;
    settingsPanel.hidden = !on;
    if (settingsBtn) settingsBtn.setAttribute('aria-expanded', String(on));
    if (on) {
      showOutline(false);
      renderSettingsPanel();
    } else if (restoreFocus && settingsBtn) {
      settingsBtn.focus();
    }
  }

  function detectFontPreset(val) {
    const v = (val || '').trim();
    if (!v) return 'default';
    for (const [k, preset] of Object.entries(PRESETS)) {
      if (k !== 'default' && preset === v) return k;
    }
    return 'custom';
  }

  function renderSettingsPanel() {
    settingsPanel.setAttribute('aria-label', S.settingsTitle || 'Settings');
    const topBar = el(
      'div',
      'sp-head',
      el('strong', '', S.settingsTitle || 'Display & Command Settings'),
      button('ghost', S.closeSettings || 'Close', 'close', () => showSettings(false, true)),
    );

    const makeSection = (title, rightEl, ...content) => el(
      'div',
      'sp-sec',
      el('div', 'sp-label', el('span', '', title), rightEl),
      ...content,
    );

    const pillRadio = (name, options, activeVal, onChange) => {
      const wrap = el('div', 'sp-pills');
      for (const opt of options) {
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = name;
        input.value = opt.value;
        input.checked = opt.value === activeVal;
        input.addEventListener('change', () => { if (input.checked) onChange(opt.value); });
        const lbl = el('label', 'sp-pill', input, opt.swatch && el('span', `swatch swatch-${opt.swatch}`), el('span', 'sp-pill-text', opt.label));
        wrap.append(lbl);
      }
      return wrap;
    };

    // 1. Language
    const langSec = makeSection(
      S.secLanguage || 'Language',
      null,
      pillRadio('language', [
        { value: 'en', label: S.langEn || 'English' },
        { value: 'zh-TW', label: S.langZh || '繁體中文' },
      ], cfg.language, (val) => {
        if (val === cfg.language) return;
        cfg.language = val;
        applyAppearance();
        saveSetting('language', val);
      }),
    );

    // 2. Color Theme
    const themeLabels = S.themes || {};
    const themeGrid = pillRadio('colorTheme', [
      'vscode', 'claude-light', 'claude-dark', 'github-light',
      'github-dark', 'nord', 'solarized-light', 'terminal',
    ].map((id) => ({ value: id, swatch: id, label: themeLabels[id] || id })), cfg.colorTheme, (val) => {
      cfg.colorTheme = val;
      applyAppearance();
      saveSetting('colorTheme', val);
    });
    themeGrid.classList.add('sp-theme-grid');
    const themeSec = makeSection(S.secTheme || 'Color Theme', null, themeGrid);

    // 3. Layout Style
    const layoutLabels = S.layouts || {};
    const layoutSec = makeSection(
      S.secLayout || 'Layout Style',
      null,
      pillRadio('layoutStyle', ['editorial', 'bubbles', 'compact'].map((id) => ({
        value: id,
        label: layoutLabels[id] || id,
      })), cfg.layoutStyle, (val) => {
        cfg.layoutStyle = val;
        applyAppearance();
        saveSetting('layoutStyle', val);
      }),
    );

    // 4. Font Size
    const sizeVal = el('span', 'sp-val', `${cfg.fontSize} px`);
    const sizeRange = document.createElement('input');
    Object.assign(sizeRange, { type: 'range', min: '11', max: '24', step: '1', value: String(cfg.fontSize), className: 'sp-range' });
    sizeRange.setAttribute('aria-label', S.secFontSize || 'Font Size');
    const setSize = (next, debounce = 0) => {
      const clamped = Math.min(24, Math.max(11, Math.round(next)));
      cfg.fontSize = clamped;
      sizeRange.value = String(clamped);
      sizeVal.textContent = `${clamped} px`;
      applyAppearance();
      saveSetting('fontSize', clamped, debounce);
    };
    sizeRange.addEventListener('input', () => setSize(Number(sizeRange.value), 80));
    sizeRange.addEventListener('change', flushSettings);
    const sizeRow = el(
      'div',
      'sp-slider-row',
      button('sp-step', '-1px', null, () => setSize(cfg.fontSize - 1, 0), '−'),
      sizeRange,
      button('sp-step', '+1px', null, () => setSize(cfg.fontSize + 1, 0), '+'),
    );
    const fontSec = makeSection(S.secFontSize || 'Font Size', sizeVal, sizeRow);

    // 5. Font Family
    const fontLabels = S.fonts || {};
    const fontSelect = document.createElement('select');
    fontSelect.className = 'sp-select';
    fontSelect.setAttribute('aria-label', S.secFontFamily || 'Font Family');
    const activePreset = detectFontPreset(cfg.fontFamily);
    for (const k of ['default', 'sans', 'serif', 'mono', 'custom']) {
      const opt = document.createElement('option');
      opt.value = k;
      opt.textContent = fontLabels[k] || k;
      opt.selected = k === activePreset;
      fontSelect.append(opt);
    }
    const customFontInput = document.createElement('input');
    Object.assign(customFontInput, {
      type: 'text',
      className: 'sp-input',
      placeholder: S.customFontPlaceholder || 'e.g. Inter, "Noto Sans TC", sans-serif',
      value: activePreset === 'custom' ? cfg.fontFamily : '',
      hidden: activePreset !== 'custom',
      spellcheck: false,
    });
    fontSelect.addEventListener('change', () => {
      const pick = fontSelect.value;
      if (pick === 'custom') {
        customFontInput.hidden = false;
        customFontInput.focus();
      } else {
        customFontInput.hidden = true;
        cfg.fontFamily = PRESETS[pick] || '';
        applyAppearance();
        saveSetting('fontFamily', cfg.fontFamily);
      }
    });
    customFontInput.addEventListener('input', () => {
      cfg.fontFamily = customFontInput.value;
      applyAppearance();
      saveSetting('fontFamily', cfg.fontFamily, 120);
    });
    customFontInput.addEventListener('change', flushSettings);
    customFontInput.addEventListener('blur', flushSettings);
    const familySec = makeSection(S.secFontFamily || 'Font Family', null, fontSelect, customFontInput);

    // 6. Conversation Width
    const formatWidth = (w) => (w <= 0 ? (S.fullWidthLabel || '100%') : `${w} px`);
    const widthVal = el('span', 'sp-val', formatWidth(cfg.contentWidth));
    const widthRange = document.createElement('input');
    Object.assign(widthRange, {
      type: 'range',
      min: '600',
      max: '1600',
      step: '20',
      value: String(cfg.contentWidth > 0 ? cfg.contentWidth : 1600),
      className: 'sp-range',
    });
    widthRange.setAttribute('aria-label', S.secWidth || 'Conversation Width');
    const widthPresets = el('div', 'sp-chips');
    const wLabels = S.widths || {};
    const wDefs = [
      [720, wLabels.narrow || 'Narrow'],
      [920, wLabels.medium || 'Default'],
      [1200, wLabels.wide || 'Wide'],
      [0, wLabels.full || 'Full'],
    ];
    const refreshWidthChips = () => {
      widthPresets.querySelectorAll('button').forEach((b) => {
        b.classList.toggle('active', Number(b.dataset.w) === cfg.contentWidth);
      });
    };
    const setWidth = (w, debounce = 0) => {
      cfg.contentWidth = w;
      widthVal.textContent = formatWidth(w);
      if (w > 0) widthRange.value = String(Math.min(1600, Math.max(600, w)));
      refreshWidthChips();
      applyAppearance();
      saveSetting('contentWidth', w, debounce);
    };
    for (const [w, lbl] of wDefs) {
      const chip = button('sp-chip', `${lbl} (${formatWidth(w)})`, null, () => setWidth(w, 0), lbl);
      chip.dataset.w = String(w);
      widthPresets.append(chip);
    }
    refreshWidthChips();
    widthRange.addEventListener('input', () => setWidth(Number(widthRange.value), 80));
    widthRange.addEventListener('change', flushSettings);
    const widthSec = makeSection(S.secWidth || 'Conversation Width', widthVal, widthPresets, widthRange);

    // 7. Prompts Panel Width (右側提問欄寬度)
    const curOutlineW = Math.min(640, Math.max(160, Math.round(Number(cfg.outlineWidth) || 264)));
    const outlineVal = el('span', 'sp-val', `${curOutlineW} px`);
    const outlineRange = document.createElement('input');
    Object.assign(outlineRange, {
      type: 'range',
      min: '160',
      max: '640',
      step: '8',
      value: String(curOutlineW),
      className: 'sp-range',
    });
    outlineRange.setAttribute('aria-label', S.secOutlineWidth || 'Prompts Panel Width');
    const outlinePresets = el('div', 'sp-chips');
    const oDefs = [
      [200, wLabels.narrow || 'Narrow'],
      [264, wLabels.medium || 'Default'],
      [360, wLabels.wide || 'Wide'],
      [480, '480 px'],
    ];
    const refreshOutlineChips = () => {
      outlinePresets.querySelectorAll('button').forEach((b) => {
        b.classList.toggle('active', Number(b.dataset.ow) === cfg.outlineWidth);
      });
    };
    const setOutlineWidth = (ow, debounce = 0) => {
      const clamped = Math.min(640, Math.max(160, Math.round(ow)));
      cfg.outlineWidth = clamped;
      outlineVal.textContent = `${clamped} px`;
      outlineRange.value = String(clamped);
      refreshOutlineChips();
      applyAppearance();
      saveSetting('outlineWidth', clamped, debounce);
    };
    syncOutlineWidthControl = (clamped) => {
      outlineVal.textContent = `${clamped} px`;
      outlineRange.value = String(clamped);
      refreshOutlineChips();
    };
    for (const [ow, lbl] of oDefs) {
      const chip = button('sp-chip', `${lbl} (${ow} px)`, null, () => setOutlineWidth(ow, 0), lbl);
      chip.dataset.ow = String(ow);
      outlinePresets.append(chip);
    }
    refreshOutlineChips();
    outlineRange.addEventListener('input', () => setOutlineWidth(Number(outlineRange.value), 80));
    outlineRange.addEventListener('change', flushSettings);
    const outlineWidthSec = makeSection(S.secOutlineWidth || 'Prompts Panel Width', outlineVal, outlinePresets, outlineRange);

    // 8. Copy Command Template
    const cmdInput = document.createElement('input');
    Object.assign(cmdInput, {
      type: 'text',
      className: 'sp-input mono',
      value: cfg.copyCommandTemplate || '',
      spellcheck: false,
    });
    cmdInput.setAttribute('aria-label', S.secCopyCmd || 'Resume Command Template');
    cmdPreviewNode = el('code', 'sp-cmd-preview', previewCommand());
    cmdInput.addEventListener('input', () => {
      cfg.copyCommandTemplate = cmdInput.value;
      updateCmdPreview();
      saveSetting('copyCommandTemplate', cmdInput.value, 120);
    });
    cmdInput.addEventListener('change', flushSettings);
    cmdInput.addEventListener('blur', flushSettings);
    const varRow = el('div', 'sp-vars', el('span', 'sp-hint', S.copyCmdHint || 'Variables:'));
    for (const v of ['{path}', '{resume-number}', '{claude}', '{branch}', '{title}']) {
      const chip = button('sp-var', v, null, () => {
        const start = cmdInput.selectionStart ?? cmdInput.value.length;
        const end = cmdInput.selectionEnd ?? cmdInput.value.length;
        cmdInput.value = `${cmdInput.value.slice(0, start)}${v}${cmdInput.value.slice(end)}`;
        cfg.copyCommandTemplate = cmdInput.value;
        cmdInput.focus();
        const pos = start + v.length;
        cmdInput.setSelectionRange(pos, pos);
        updateCmdPreview();
        saveSetting('copyCommandTemplate', cmdInput.value, 0);
      }, v);
      varRow.append(chip);
    }
    const cmdPreviewBox = el('div', 'sp-preview-box', el('span', 'sp-hint', S.copyCmdPreview || 'Preview:'), cmdPreviewNode);
    const cmdSec = makeSection(S.secCopyCmd || 'Resume Command Template', null, cmdInput, varRow, cmdPreviewBox);

    // Footer reset
    const footer = el(
      'div',
      'sp-foot',
      button('quiet sp-reset', S.resetDefaults || 'Reset to Defaults', null, () => {
        flushSettings();
        Object.assign(cfg, {
          copyCommandTemplate: 'cd {path} && claude --resume {resume-number}',
          fontSize: 14,
          fontFamily: '',
          colorTheme: 'vscode',
          layoutStyle: 'editorial',
          contentWidth: 920,
          outlineWidth: 264,
        });
        applyAppearance();
        renderSettingsPanel();
        updateCmdPreview();
        saveSetting('reset', true, 0);
      }, S.resetDefaults || 'Reset to Defaults'),
    );

    settingsPanel.replaceChildren(
      topBar,
      el('div', 'sp-body', langSec, themeSec, layoutSec, fontSec, familySec, widthSec, outlineWidthSec, cmdSec),
      footer,
    );
  }

  // ---- 標頭與提問導覽 ----

  let questions = [];
  let current = 0; // 目前閱讀位置所屬的提問序號，從 1 開始
  let copyCmdBtn = null;

  const shortPath = (p) => {
    const parts = p.split(/[\\/]/).filter(Boolean);
    return parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : p;
  };

  const position = el('span', 'position');
  let toggle = null;
  const showOutline = (on) => {
    document.body.classList.toggle('show-outline', on);
    if (toggle) toggle.setAttribute('aria-expanded', String(on));
    if (on && settingsOpen) showSettings(false);
  };

  function renderHeader(m) {
    headerMeta = m;
    header.hidden = false;
    const act = (action, label, name, cls) => button(cls || 'quiet', label, name || action, () => vscode.postMessage({ type: 'action', action }), label);
    const where = el('span', 'where', icon('folder'), el('span', '', shortPath(m.folder)));
    where.title = m.folder;
    const span = el('span', '', m.span);
    span.title = m.spanDetail;
    const title = el('h1', '', m.title);
    title.title = m.title;

    const cmdLabel = S.copyCommand || 'Copy Command';
    copyCmdBtn = button('quiet copy-cmd', `${S.copyCommandTip || cmdLabel}\n${previewCommand()}`, 'terminal', () => {
      vscode.postMessage({ type: 'action', action: 'copyCommand' });
      copyCmdBtn.classList.add('done');
      const iconEl = copyCmdBtn.querySelector('svg');
      if (iconEl) iconEl.replaceWith(icon('check'));
      const labelEl = copyCmdBtn.querySelector('.label');
      if (labelEl) labelEl.textContent = S.copied || 'Copied';
      copyCmdBtn.title = S.copied || 'Copied';
      setTimeout(() => {
        if (!copyCmdBtn) return;
        copyCmdBtn.classList.remove('done');
        const curIcon = copyCmdBtn.querySelector('svg');
        if (curIcon) curIcon.replaceWith(icon('terminal'));
        const curLabel = copyCmdBtn.querySelector('.label');
        if (curLabel) curLabel.textContent = S.copyCommand || 'Copy Command';
        copyCmdBtn.title = `${S.copyCommandTip || cmdLabel}\n${previewCommand()}`;
      }, 1500);
    }, cmdLabel);

    settingsBtn = button('quiet settings-btn', S.settingsTip || S.settings || 'Settings', 'settings', () => showSettings(!settingsOpen), S.settings || 'Settings');
    settingsBtn.setAttribute('aria-haspopup', 'dialog');
    settingsBtn.setAttribute('aria-expanded', String(settingsOpen));

    // 上方導覽列移除複製（copyTo）與移動（moveTo），保留繼續對話、複製執行指令、改名、匯出、刪除與設定
    header.replaceChildren(
      el('div', 'ident', title, el('div', 'facts', where, span, ...m.info.map((i) => el('span', '', i)))),
      el(
        'div',
        'actions',
        act('resume', S.resume || 'Resume', 'play', 'primary'),
        copyCmdBtn,
        act('rename', S.rename || 'Rename'),
        act('export', S.export || 'Export'),
        act('delete', S.delete || 'Delete', 'delete', 'quiet danger'),
        settingsBtn,
      ),
    );
    questions = m.questions;
    renderOutline();
    updateCmdPreview();
  }

  function makeOutlineResizer() {
    const handle = el('div', 'outline-resizer');
    handle.title = S.resizePromptsAria || 'Drag to resize prompts panel';
    handle.setAttribute('role', 'separator');
    handle.setAttribute('aria-orientation', 'vertical');
    handle.setAttribute('aria-label', S.resizePromptsAria || 'Drag to resize prompts panel');
    let startX = 0;
    let startW = 0;
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      startX = e.clientX;
      startW = outline.getBoundingClientRect().width || Number(cfg.outlineWidth) || 264;
      handle.classList.add('dragging');
      handle.setPointerCapture(e.pointerId);
    });
    handle.addEventListener('pointermove', (e) => {
      if (!handle.classList.contains('dragging')) return;
      // 往左拖拉（clientX 變小）代表右側 Prompts 欄位變寬
      const next = Math.min(640, Math.max(160, Math.round(startW + (startX - e.clientX))));
      cfg.outlineWidth = next;
      applyAppearance();
      if (settingsOpen && syncOutlineWidthControl) syncOutlineWidthControl(next);
    });
    const finish = (e) => {
      if (!handle.classList.contains('dragging')) return;
      handle.classList.remove('dragging');
      if (handle.hasPointerCapture && handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
      saveSetting('outlineWidth', cfg.outlineWidth, 0);
    };
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
    return handle;
  }

  function renderOutline() {
    const useful = questions.length > 1;
    outline.hidden = !useful;
    outline.setAttribute('aria-label', S.promptsOutlineAria || 'Prompt navigation');
    if (toggle) toggle.remove();
    if (!useful) return;
    toggle = button('quiet toggle', S.promptsOutlineAria || 'Prompt navigation', 'list', () => showOutline(!document.body.classList.contains('show-outline')), S.prompts || 'Prompts');
    toggle.setAttribute('aria-expanded', String(document.body.classList.contains('show-outline')));
    header.append(toggle);
    const items = questions.map((q, i) => {
      const b = el('button', '', el('span', 'number', String(i + 1)), el('span', 'text', q.text));
      b.type = 'button';
      b.title = q.time ? `${q.time}　${q.text}` : q.text;
      b.addEventListener('click', () => { showOutline(false); jump(q.index); });
      return el('li', '', b);
    });
    outline.replaceChildren(
      makeOutlineResizer(),
      el(
        'div',
        'top',
        el('strong', '', S.prompts || 'Prompts'),
        position,
        button('ghost', S.prevPrompt || 'Previous prompt', 'up', () => move(-1)),
        button('ghost', S.nextPrompt || 'Next prompt', 'down', () => move(1)),
      ),
      el('ol', '', ...items),
    );
    mark();
  }

  const topOf = (n) => n.getBoundingClientRect().top - header.offsetHeight;

  function scrollToSection(n) {
    window.scrollBy({ top: topOf(n) - 16 });
    n.classList.remove('arrive');
    void n.offsetWidth; // 重新觸發提示動畫
    n.classList.add('arrive');
  }

  function jump(index) {
    const n = document.getElementById(`e${index}`);
    if (n) scrollToSection(n);
    else vscode.postMessage({ type: 'jump', index });
  }

  function move(stepDir) {
    const here = questions[current - 1] && document.getElementById(`e${questions[current - 1].index}`);
    // 正在讀回答時，「上一個」先回到這個提問的開頭
    const next = stepDir < 0 && here && topOf(here) < 0 ? current : current + stepDir;
    const q = questions[Math.min(questions.length, Math.max(1, next)) - 1];
    if (q) jump(q.index);
  }

  /** 依捲動位置標示目前的提問。 */
  function mark() {
    if (!questions.length) return;
    const asks = [...main.querySelectorAll('.ask')];
    const atEnd = window.innerHeight + window.scrollY >= document.body.scrollHeight - 4;
    const seen = atEnd ? asks : asks.filter((n) => topOf(n) < 80);
    const last = seen[seen.length - 1] || asks[0];
    const atIdx = last ? questions.findIndex((q) => `e${q.index}` === last.id) + 1 : 0;
    position.textContent = `${atIdx || 1} / ${questions.length}`;
    if (atIdx === current) return;
    current = atIdx;
    outline.querySelectorAll('li').forEach((li, i) => {
      li.classList.toggle('current', i + 1 === atIdx);
      if (i + 1 === atIdx) li.scrollIntoView({ block: 'nearest' });
    });
  }

  // ---- 載入內容 ----

  const early = new IntersectionObserver((seen) => { for (const s of seen) if (s.isIntersecting) s.target.click(); }, { rootMargin: '400px 0px 0px' });

  function makeEarlierButton() {
    const lbl = S.loadEarlier || 'Load earlier messages';
    const b = button('earlier', lbl, null, () => { b.disabled = true; vscode.postMessage({ type: 'more' }); }, lbl);
    b.id = 'earlier';
    return b;
  }

  function renderEntries(m) {
    const old = document.getElementById('earlier');
    if (old) { early.unobserve(old); old.remove(); }
    const height = document.body.scrollHeight;
    if (m.first) loadedItems = [...m.items];
    else loadedItems = [...m.items, ...loadedItems];
    remainingCount = m.remaining || 0;

    const list = [];
    let day = null;
    for (const e of m.items) {
      if (e.day && e.day !== day) { list.push(el('div', 'day', el('span', '', e.day))); day = e.day; }
      list.push(entry(e));
    }
    if (m.first) main.replaceChildren();
    if (m.first && !m.items.length) list.push(el('p', 'status', S.emptyConversation || 'This conversation has no displayable content.'));
    const next = main.firstElementChild;
    if (next && next.matches('.day') && next.textContent === day) next.remove();
    if (m.remaining) list.unshift(makeEarlierButton());
    main.prepend(...list);
    dirty = true;
    for (const n of list) if (n.matches('.ask')) clamp(n);
    main.classList.toggle('one-day', new Set([...main.querySelectorAll('.day')].map((d) => d.textContent)).size < 2);
    if (terms.length) highlight();
    // 首次顯示捲到最新內容；載入較早的內容時維持原本的閱讀位置
    if (m.first) window.scrollTo(0, document.body.scrollHeight);
    else window.scrollBy(0, document.body.scrollHeight - height);
    const more = document.getElementById('earlier');
    if (more) requestAnimationFrame(() => early.observe(more));
    mark();
  }

  /** 切換語言時原地重繪已載入內容，保留捲動位置與已展開的步驟。 */
  function rerenderAll(daysMap) {
    const scrollY = window.scrollY;
    const openDetails = new Set();
    main.querySelectorAll('details[open]').forEach((d) => {
      const sec = d.closest('section');
      if (!sec) return;
      openDetails.add(`${sec.id}:${d.dataset.part ?? 'group'}`);
    });
    const openPrompts = new Set([...main.querySelectorAll('section.ask')].filter((s) => s.querySelector('.prose.open')).map((s) => s.id));

    if (daysMap) {
      for (const item of loadedItems) {
        if (daysMap[item.index]) item.day = daysMap[item.index];
      }
    }
    if (headerMeta) renderHeader(headerMeta);
    if (settingsOpen) renderSettingsPanel();
    renderFinderControls();

    const old = document.getElementById('earlier');
    if (old) early.unobserve(old);

    if (loadedItems.length || headerMeta) {
      const list = [];
      let day = null;
      if (remainingCount) list.push(makeEarlierButton());
      for (const e of loadedItems) {
        if (e.day && e.day !== day) { list.push(el('div', 'day', el('span', '', e.day))); day = e.day; }
        list.push(entry(e));
      }
      if (!loadedItems.length && headerMeta) {
        list.push(el('p', 'status', S.emptyConversation || 'This conversation has no displayable content.'));
      }
      main.replaceChildren(...list);
      for (const n of list) {
        if (n.matches && n.matches('.ask')) {
          if (openPrompts.has(n.id)) n.querySelector('.prose').classList.add('open');
          else clamp(n);
        }
      }
      main.querySelectorAll('details').forEach((d) => {
        const sec = d.closest('section');
        if (sec && openDetails.has(`${sec.id}:${d.dataset.part ?? 'group'}`)) d.open = true;
      });
      main.classList.toggle('one-day', new Set([...main.querySelectorAll('.day')].map((d) => d.textContent)).size < 2);
      const more = document.getElementById('earlier');
      if (more) requestAnimationFrame(() => early.observe(more));
    } else if (loadingTitle !== null) {
      main.replaceChildren(el('p', 'status', (S.loading || 'Loading "{title}"…').replace('{title}', loadingTitle)));
    }

    dirty = true;
    if (terms.length) highlight();
    window.scrollTo(0, scrollY);
    mark();
  }

  // ---- 搜尋結果 ----

  let terms = [];
  let termsKey = '';
  let dirty = true;
  let ranges = [];
  let at = -1;
  const count = el('span', 'count');
  const finder = el('div', '');
  finder.id = 'finder';
  finder.hidden = true;
  document.body.append(finder);

  function renderFinderControls() {
    finder.replaceChildren(
      count,
      button('ghost', S.prevMatch || 'Previous match', 'up', () => visit(at - 1)),
      button('ghost', S.nextMatch || 'Next match', 'down', () => visit(at + 1)),
      button('ghost', S.clearHighlights || 'Clear highlights', 'close', () => { terms = []; termsKey = ''; highlight(); }),
    );
    updateMatchCount();
  }

  function updateMatchCount() {
    if (at !== -1 && ranges.length) {
      count.textContent = (S.matchPos || '{at} / {total}').replace('{at}', at + 1).replace('{total}', ranges.length);
    } else {
      count.textContent = ranges.length ? (S.matchTotal || '{total} matches').replace('{total}', ranges.length) : '';
    }
  }

  renderFinderControls();

  /** 找出 root 底下所有符合的文字範圍。 */
  function find(root) {
    const found = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode() && found.length < 5000) {
      const text = walker.currentNode.data.toLowerCase();
      for (const tTerm of terms) {
        for (let i = text.indexOf(tTerm); i !== -1; i = text.indexOf(tTerm, i + tTerm.length)) {
          const r = new Range();
          r.setStart(walker.currentNode, i);
          r.setEnd(walker.currentNode, Math.min(i + tTerm.length, walker.currentNode.length));
          found.push(r);
        }
      }
    }
    return found;
  }

  function setHighlight(name, ...list) {
    if (typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight !== 'undefined') {
      if (list.length) CSS.highlights.set(name, new Highlight(...list));
      else CSS.highlights.delete(name);
    }
  }

  function highlight() {
    dirty = false;
    const prev = ranges[at];
    ranges = terms.length ? find(main) : [];
    finder.hidden = !ranges.length;
    setHighlight('match', ...ranges);
    at = prev ? ranges.findIndex((r) => r.startContainer === prev.startContainer && r.startOffset === prev.startOffset) : -1;
    if (at !== -1) setHighlight('current', ranges[at]);
    else setHighlight('current');
    updateMatchCount();
  }

  function visit(i) {
    if (!ranges.length) return;
    at = (i + ranges.length) % ranges.length;
    const r = ranges[at];
    const node = r.startContainer.parentElement;
    open(node);
    setHighlight('current', r);
    updateMatchCount();
    const pre = node.closest('pre');
    if (pre) pre.scrollTop += r.getBoundingClientRect().top - pre.getBoundingClientRect().top - 60;
    window.scrollBy(0, r.getBoundingClientRect().top - header.offsetHeight - 90);
  }

  function focus(m) {
    const next = m.terms.map((tTerm) => tTerm.toLowerCase());
    const key = next.join('\0');
    if (key !== termsKey || dirty) {
      terms = next;
      termsKey = key;
      highlight();
    }
    const section = document.getElementById(`e${m.index}`);
    if (!section) return;
    const target = (m.part !== undefined && section.querySelector(`[data-part="${m.part}"]`)) || section;
    let first = ranges.findIndex((r) => target.contains(r.startContainer));
    // 前面段落的符合處已達 5000 上限時，另外針對目標段落補齊標示
    if (first === -1 && terms.length) {
      const extra = find(target);
      if (extra.length) {
        first = ranges.length;
        ranges.push(...extra);
        finder.hidden = false;
        setHighlight('match', ...ranges);
      }
    }
    if (first !== -1) { visit(first); return; }
    open(target);
    scrollToSection(target);
  }

  /** 顯示先前省略的完整工具輸入與輸出。 */
  function expand(m) {
    const item = loadedItems.find((x) => x.index === m.index);
    if (item && item.parts && item.parts[m.part]) item.parts[m.part] = m.tool;
    const target = document.querySelector(`#e${m.index} [data-part="${m.part}"]`);
    const body = target && target.querySelector('.detail');
    if (body) { body.replaceWith(toolBody(m.tool)); dirty = true; }
  }

  // ---- 事件 ----

  let queued = false;
  window.addEventListener('scroll', () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; mark(); });
  }, { passive: true });
  window.addEventListener('resize', mark);
  window.addEventListener('pagehide', flushSettings);
  document.addEventListener('visibilitychange', () => { if (document.hidden) flushSettings(); });
  document.addEventListener('click', (e) => {
    if (toggle && !outline.contains(e.target) && !toggle.contains(e.target)) showOutline(false);
    if (settingsOpen && !settingsPanel.contains(e.target) && (!settingsBtn || !settingsBtn.contains(e.target))) showSettings(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (settingsOpen) showSettings(false, true);
      else showOutline(false);
    }
  });

  window.addEventListener('message', ({ data: m }) => {
    if (m.type === 'loading') {
      flushSettings();
      terms = [];
      termsKey = '';
      highlight();
      questions = [];
      loadedItems = [];
      remainingCount = 0;
      headerMeta = null;
      loadingTitle = m.title;
      current = 0;
      showSettings(false);
      outline.hidden = true;
      header.hidden = true;
      main.replaceChildren(el('p', 'status', (S.loading || 'Loading "{title}"…').replace('{title}', m.title)));
    } else if (m.type === 'error') {
      loadingTitle = null;
      main.replaceChildren(el('p', 'status error', m.text));
    } else if (m.type === 'settings') {
      mergeIncomingSettings(m.settings);
      if (m.strings) S = m.strings;
      const langChanged = cfg.language !== renderedLang || Boolean(m.days);
      applyAppearance();
      updateCmdPreview();
      if (langChanged) {
        renderedLang = cfg.language;
        rerenderAll(m.days || null);
      } else if (settingsOpen && !settingsPanel.contains(document.activeElement)) {
        renderSettingsPanel();
      }
    } else if (m.type === 'header') {
      loadingTitle = null;
      if (m.settings) {
        mergeIncomingSettings(m.settings);
        applyAppearance();
      }
      if (m.strings) {
        S = m.strings;
        renderedLang = cfg.language;
      }
      renderHeader(m);
      if (settingsOpen) renderSettingsPanel();
    } else if (m.type === 'entries') {
      renderEntries(m);
    } else if (m.type === 'replaceEntries') {
      loadedItems = [...m.items];
      remainingCount = m.remaining || 0;
      rerenderAll(null);
    } else if (m.type === 'expand') {
      expand(m);
    } else if (m.type === 'focus') {
      focus(m);
    } else if (m.type === 'scroll') {
      jump(m.index);
    }
  });
  vscode.postMessage({ type: 'ready' });
})();
