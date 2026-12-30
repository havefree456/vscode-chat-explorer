'use strict';
// Settings normalization, CSS sanitization, and customizable resume command formatter.
// Pure Node module with zero VS Code dependency.

const { WIN } = require('./fsx');
const { normalizeLanguage } = require('./i18n');

const DEFAULT_COPY_TEMPLATE = 'cd {path} && claude --resume {resume-number}';

const THEMES = ['vscode', 'claude-light', 'claude-dark', 'github-light', 'github-dark', 'nord', 'solarized-light', 'terminal'];
const LAYOUTS = ['editorial', 'bubbles', 'compact'];

const FONT_PRESETS = {
  default: '',
  sans: "system-ui, -apple-system, 'Segoe UI', 'PingFang TC', 'Noto Sans TC', 'Microsoft JhengHei', sans-serif",
  serif: "Georgia, 'Iowan Old Style', 'Noto Serif TC', 'PMingLiU', 'Times New Roman', serif",
  mono: 'var(--vscode-editor-font-family), ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
};

const DEFAULTS = {
  language: 'en',
  copyCommandTemplate: DEFAULT_COPY_TEMPLATE,
  fontSize: 14,
  fontFamily: '',
  colorTheme: 'vscode',
  layoutStyle: 'editorial',
  contentWidth: 920,
  outlineWidth: 264,
};

/** Strip characters that could break out of a CSS property declaration. */
function sanitizeFontFamily(value) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[;{}<>\\\r\n\0]/g, '').replace(/url\s*\(/gi, '').trim();
  return cleaned.slice(0, 240);
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Read and validate all appearance, language, and command settings from a config getter `(key) => any`. */
function normalizeSettings(get = () => undefined) {
  const rawWidth = get('preview.contentWidth');
  const numWidth = Number(rawWidth);
  let contentWidth = DEFAULTS.contentWidth;
  if (rawWidth !== undefined && rawWidth !== null && rawWidth !== '' && Number.isFinite(numWidth)) {
    contentWidth = numWidth <= 0 ? 0 : clampInt(numWidth, 500, 2400, DEFAULTS.contentWidth);
  }
  const theme = get('preview.colorTheme');
  const layout = get('preview.layoutStyle');
  const rawTemplate = get('copyCommandTemplate');
  return {
    language: normalizeLanguage(get('language')),
    copyCommandTemplate: typeof rawTemplate === 'string' && rawTemplate.trim() ? rawTemplate.trim() : DEFAULT_COPY_TEMPLATE,
    fontSize: clampInt(get('preview.fontSize'), 11, 24, DEFAULTS.fontSize),
    fontFamily: sanitizeFontFamily(get('preview.fontFamily') ?? ''),
    colorTheme: THEMES.includes(theme) ? theme : DEFAULTS.colorTheme,
    layoutStyle: LAYOUTS.includes(layout) ? layout : DEFAULTS.layoutStyle,
    contentWidth,
    outlineWidth: clampInt(get('preview.outlineWidth'), 160, 640, DEFAULTS.outlineWidth),
  };
}

/** Map setting keys sent from the webview to `chatExplorer.*` configuration keys. */
const SETTING_KEYS = {
  language: 'language',
  copyCommandTemplate: 'copyCommandTemplate',
  fontSize: 'preview.fontSize',
  fontFamily: 'preview.fontFamily',
  colorTheme: 'preview.colorTheme',
  layoutStyle: 'preview.layoutStyle',
  contentWidth: 'preview.contentWidth',
  outlineWidth: 'preview.outlineWidth',
};

/** Quote a path for shell execution only when it contains whitespace or shell metacharacters. */
function quoteShellPath(p, surroundingQuote = '') {
  const str = String(p || '');
  if (surroundingQuote === '"') {
    return WIN ? str.replace(/"/g, '""') : str.replace(/(["\\$`])/g, '\\$1');
  }
  if (surroundingQuote === "'") {
    return WIN ? str.replace(/'/g, "''") : str.replace(/'/g, "'\\''");
  }
  if (!str || /[\s"'`$;&|<>()*?[\]{}!#^]/.test(str)) {
    return WIN ? `"${str.replace(/"/g, '""')}"` : `"${str.replace(/(["\\$`])/g, '\\$1')}"`;
  }
  return str;
}

/** Build the portable CLI executable prefix (including custom `CLAUDE_CONFIG_DIR` when configured). */
function portableCli(provider) {
  if (!provider) return 'claude';
  const base = typeof provider.newCommand === 'function' ? provider.newCommand() : (provider.command || 'claude');
  const dir = provider.env && provider.env.CLAUDE_CONFIG_DIR;
  if (!dir) return base;
  return WIN
    ? `$env:CLAUDE_CONFIG_DIR = '${dir.replace(/'/g, "''")}'; ${base}`
    : `env CLAUDE_CONFIG_DIR='${dir.replace(/'/g, "'\\''")}' ${base}`;
}

/**
 * Expand user-configured copy command template with conversation variables:
 *   {path} / {cwd} / {folder}              -> conversation working directory (auto-quoted)
 *   {resume-number} / {id} / {session-id}  -> session ID
 *   {claude}                               -> configured CLI command (+ CLAUDE_CONFIG_DIR if set)
 *   {command}                              -> full provider portableCommand(conv)
 *   {title}                                -> conversation title
 *   {branch}                               -> git branch name
 */
function formatCopyCommand(template, conv, provider) {
  const tpl = typeof template === 'string' && template.trim() ? template.trim() : DEFAULT_COPY_TEMPLATE;
  const cli = portableCli(provider);
  const fullCmd = provider && typeof provider.portableCommand === 'function'
    ? provider.portableCommand(conv)
    : `${cli} --resume ${conv.id || ''}`;
  const usedClaudeVar = /\{(claude|command)\}/i.test(tpl);

  let out = tpl.replace(/(["']?)\{([A-Za-z0-9_-]+)\}\1/g, (full, quote, rawName) => {
    const name = rawName.toLowerCase();
    if (name === 'path' || name === 'cwd' || name === 'folder') {
      return `${quote}${quoteShellPath(conv.folder || '', quote)}${quote}`;
    }
    if (name === 'resume-number' || name === 'id' || name === 'session-id' || name === 'sessionid') {
      return `${quote}${conv.id || ''}${quote}`;
    }
    if (name === 'claude') return `${quote}${cli}${quote}`;
    if (name === 'command') return `${quote}${fullCmd}${quote}`;
    if (name === 'title') {
      return quote ? `${quote}${quoteShellPath(conv.title || '', quote)}${quote}` : quoteShellPath(conv.title || '');
    }
    if (name === 'branch') return `${quote}${conv.branch || ''}${quote}`;
    return full;
  });

  // If the user configured a custom claude command or CLAUDE_CONFIG_DIR and wrote literal `claude` in template, honor it.
  if (!usedClaudeVar && cli !== 'claude' && !out.includes('CLAUDE_CONFIG_DIR')) {
    out = out.replace(/(^|&&\s*|;\s*|\(\s*)claude(?=\s|$)/, (_, prefix) => `${prefix}${cli}`);
  }
  return out;
}

module.exports = {
  DEFAULT_COPY_TEMPLATE,
  THEMES,
  LAYOUTS,
  FONT_PRESETS,
  DEFAULTS,
  SETTING_KEYS,
  sanitizeFontFamily,
  normalizeSettings,
  quoteShellPath,
  portableCli,
  formatCopyCommand,
};
