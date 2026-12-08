/* ============================================================
   NeoPad — front-end
   ============================================================ */
'use strict';

const $  = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const SKEY = 'neopad.session.v1';
const SETTINGS_KEY = 'neopad.settings.v1';
const DEFAULT_SETTINGS = { uiScale: 1, editorFont: 15, terminalFont: 13 };

const state = {
  files: [],
  dirs: [],
  tree: null,
  buffers: new Map(),
  active: null,
  expanded: new Set(['']),
  loading: false,
  relativeNumbers: true,
  vim: true,
  info: null,
  problems: [],
  renamePath: null,
  openToken: 0,
  sidebarW: 304,
  panelH: 238,
  projects: [],
  project: null,
  git: null,
  popupAnchor: null,
  browser: {
    open: false,
    mode: 'file',
    cwd: '',
    selected: null,
    entries: [],
    roots: [],
    filter: '',
    showHidden: false,
    loading: false,
    onPick: null,
  },
  palette: { mode: 'files', items: [], index: 0, query: '' },
  settings: { ...DEFAULT_SETTINGS },
};

let cm = null;
let lastLine = -1;
let running = false;

window.NEOPAD_DEBUG = state;

/* ============================================================
   settings
   ============================================================ */
function uiScale() {
  return (state.settings && state.settings.uiScale) || 1;
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function loadSettings() {
  let raw = null;
  try { raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null'); } catch { raw = null; }
  const s = { ...DEFAULT_SETTINGS };
  if (raw && typeof raw === 'object') {
    s.uiScale = clampNumber(raw.uiScale, 0.8, 1.3, DEFAULT_SETTINGS.uiScale);
    s.editorFont = Math.round(clampNumber(raw.editorFont, 11, 24, DEFAULT_SETTINGS.editorFont));
    s.terminalFont = Math.round(clampNumber(raw.terminalFont, 10, 22, DEFAULT_SETTINGS.terminalFont));
  }
  s.uiScale = Math.round(s.uiScale * 20) / 20;
  state.settings = s;
}

function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings)); } catch { /* ignore */ }
}

function applyUiZoom(scale) {
  const body = document.body;
  if (Math.abs(scale - 1) < 0.001) {
    body.style.zoom = '';
  } else {
    body.style.zoom = String(scale);
  }
  requestAnimationFrame(() => { if (cm) cm.refresh(); });
}

function applySettings() {
  const s = state.settings;
  const root = document.documentElement;
  root.style.setProperty('--ui-scale', String(s.uiScale));
  root.style.setProperty('--editor-font-size', s.editorFont + 'px');
  root.style.setProperty('--terminal-font-size', s.terminalFont + 'px');
  applyUiZoom(s.uiScale);
}

function paintRange(input) {
  if (!input) return;
  const min = Number(input.min);
  const max = Number(input.max);
  const val = Number(input.value);
  const pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
  input.style.setProperty('--fill', pct + '%');
}

function syncSettingsUI() {
  const s = state.settings;
  const ui = Math.round(s.uiScale * 100);
  const uiEl = $('#set-ui-scale');
  const edEl = $('#set-editor-font');
  const termEl = $('#set-terminal-font');
  if (uiEl) { uiEl.value = String(ui); paintRange(uiEl); }
  if (edEl) { edEl.value = String(s.editorFont); paintRange(edEl); }
  if (termEl) { termEl.value = String(s.terminalFont); paintRange(termEl); }
  const uiVal = $('#set-ui-value');
  const edVal = $('#set-editor-value');
  const termVal = $('#set-terminal-value');
  if (uiVal) uiVal.textContent = ui + '%';
  if (edVal) edVal.textContent = s.editorFont + ' px';
  if (termVal) termVal.textContent = s.terminalFont + ' px';
  const preview = $('#preview-size');
  if (preview) preview.textContent = s.editorFont + ' px';
}

function openSettings() {
  syncSettingsUI();
  $('#settings-modal').classList.remove('hidden');
  setTimeout(() => {
    const el = $('#set-ui-scale');
    if (el) el.focus();
  }, 30);
}

function closeSettings() {
  $('#settings-modal').classList.add('hidden');
  if (cm) cm.focus();
}

function resetSettings() {
  state.settings = { ...DEFAULT_SETTINGS };
  applySettings();
  syncSettingsUI();
  saveSettings();
}

function setupSettings() {
  $('#btn-settings').addEventListener('click', openSettings);
  $('#settings-close').addEventListener('click', closeSettings);
  $('#settings-done').addEventListener('click', closeSettings);
  $('#settings-reset').addEventListener('click', resetSettings);
  $('#settings-modal').addEventListener('mousedown', (e) => {
    if (e.target === e.currentTarget) closeSettings();
  });

  $('#set-ui-scale').addEventListener('input', (e) => {
    state.settings.uiScale = Number(e.target.value) / 100;
    applySettings();
    syncSettingsUI();
    saveSettings();
  });
  $('#set-editor-font').addEventListener('input', (e) => {
    state.settings.editorFont = Number(e.target.value);
    applySettings();
    syncSettingsUI();
    saveSettings();
  });
  $('#set-terminal-font').addEventListener('input', (e) => {
    state.settings.terminalFont = Number(e.target.value);
    applySettings();
    syncSettingsUI();
    saveSettings();
  });
}

/* ============================================================
   helpers
   ============================================================ */
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
const basename = (p) => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || String(p || '');
const dirname  = (p) => {
  const s = String(p || '').replace(/[\\/]+$/, '');
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i <= 0 ? '' : s.slice(0, i);
};
const extOf    = (p) => { const b = basename(p); const i = b.lastIndexOf('.'); return i < 0 ? '' : b.slice(i + 1).toLowerCase(); };
const isAbsPath = (p) => /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(String(p || ''));

const FOLDER_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4l2 2h9A1.5 1.5 0 0 1 21 9.5v8A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5v-10Z"/></svg>';

const LANGS = {
  py:   { mode: 'python',          label: 'Python',     short: 'PY',  color: '#e0af68' },
  pyw:  { mode: 'python',          label: 'Python',     short: 'PY',  color: '#e0af68' },
  cpp:  { mode: 'text/x-c++src',   label: 'C++',        short: 'C++', color: '#7aa2f7' },
  cc:   { mode: 'text/x-c++src',   label: 'C++',        short: 'C++', color: '#7aa2f7' },
  cxx:  { mode: 'text/x-c++src',   label: 'C++',        short: 'C++', color: '#7aa2f7' },
  'c++':{ mode: 'text/x-c++src',   label: 'C++',        short: 'C++', color: '#7aa2f7' },
  h:    { mode: 'text/x-c++src',   label: 'Header',     short: 'H',   color: '#89ddff' },
  hpp:  { mode: 'text/x-c++src',   label: 'Header',     short: 'H',   color: '#89ddff' },
  hh:   { mode: 'text/x-c++src',   label: 'Header',     short: 'H',   color: '#89ddff' },
  c:    { mode: 'text/x-csrc',     label: 'C',          short: 'C',   color: '#82aaff' },
  md:   { mode: 'markdown',        label: 'Markdown',   short: 'MD',  color: '#9ece6a' },
  markdown: { mode: 'markdown',    label: 'Markdown',   short: 'MD',  color: '#9ece6a' },
  json: { mode: 'application/json',label: 'JSON',       short: '{}',  color: '#e0af68' },
  js:   { mode: 'javascript',      label: 'JavaScript', short: 'JS',  color: '#e0af68' },
  mjs:  { mode: 'javascript',      label: 'JavaScript', short: 'JS',  color: '#e0af68' },
  cjs:  { mode: 'javascript',      label: 'JavaScript', short: 'JS',  color: '#e0af68' },
  ts:   { mode: 'javascript',      label: 'TypeScript', short: 'TS',  color: '#7dcfff' },
  tsx:  { mode: 'javascript',      label: 'TypeScript', short: 'TS',  color: '#7dcfff' },
  jsx:  { mode: 'javascript',      label: 'JavaScript', short: 'JSX', color: '#7dcfff' },
  rs:   { mode: 'rust',            label: 'Rust',       short: 'RS',  color: '#ff9e64' },
  cs:   { mode: 'text/x-csharp',   label: 'C#',         short: 'C#',  color: '#bb9af7' },
  csx:  { mode: 'text/x-csharp',   label: 'C#',         short: 'C#',  color: '#bb9af7' },
  html: { mode: 'htmlmixed',       label: 'HTML',       short: '<>',  color: '#f7768e' },
  htm:  { mode: 'htmlmixed',       label: 'HTML',       short: '<>',  color: '#f7768e' },
  css:  { mode: 'css',             label: 'CSS',        short: '#',   color: '#7dcfff' },
  scss: { mode: 'css',             label: 'SCSS',       short: 'SC',  color: '#ff75a0' },
  sass: { mode: 'css',             label: 'Sass',       short: 'SA',  color: '#ff75a0' },
  less: { mode: 'css',             label: 'Less',       short: 'LE',  color: '#7dcfff' },
  xml:  { mode: 'xml',             label: 'XML',        short: '<>',  color: '#ff9e64' },
  svg:  { mode: 'xml',             label: 'SVG',        short: 'SVG', color: '#ff9e64' },
  yml:  { mode: 'yaml',            label: 'YAML',       short: 'YML', color: '#bb9af7' },
  yaml: { mode: 'yaml',            label: 'YAML',       short: 'YML', color: '#bb9af7' },
  sh:   { mode: 'shell',           label: 'Shell',      short: 'SH',  color: '#9ece6a' },
  bash: { mode: 'shell',           label: 'Shell',      short: 'SH',  color: '#9ece6a' },
  bat:  { mode: 'shell',           label: 'Batch',      short: 'BAT', color: '#9ece6a' },
  cmd:  { mode: 'shell',           label: 'Batch',      short: 'BAT', color: '#9ece6a' },
  ps1:  { mode: 'shell',           label: 'PowerShell', short: 'PS',  color: '#7dcfff' },
  toml: { mode: 'text/plain',      label: 'TOML',       short: 'TML', color: '#bb9af7' },
  ini:  { mode: 'text/plain',      label: 'INI',        short: 'INI', color: '#bb9af7' },
  txt:  { mode: 'text/plain',      label: 'Text',       short: 'TXT', color: '#8b93bd' },
  log:  { mode: 'text/plain',      label: 'Log',        short: 'LOG', color: '#8b93bd' },
  csv:  { mode: 'text/plain',      label: 'CSV',        short: 'CSV', color: '#9ece6a' },
  sql:  { mode: 'text/x-sql',      label: 'SQL',        short: 'SQL', color: '#ff9e64' },
};

const FALLBACK_LANG = { mode: 'text/plain', label: 'Text', short: 'TXT', color: '#8b93bd' };
const langFor = (p) => LANGS[extOf(p)] || FALLBACK_LANG;

/* ============================================================
   api
   ============================================================ */
async function api(path, body, method) {
  const opts = { method: method || (body ? 'POST' : 'GET'), headers: {} };
  if (body) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(path, opts);
      let data = {};
      try { data = await res.json(); } catch { data = {}; }
      if (!res.ok || data.error) throw new Error(data.error || ('HTTP ' + res.status));
      return data;
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 60 * attempt));
    }
  }
  throw lastErr;
}

/* ============================================================
   toasts
   ============================================================ */
const TOAST_ICONS = { info: '◈', success: '✓', error: '✕', warn: '!' };
const TOAST_TITLES = { info: 'NeoPad', success: 'Готово', error: 'Ошибка', warn: 'Внимание' };

function toast(msg, type = 'info', title) {
  const host = $('#toasts');
  const el = document.createElement('div');
  el.className = 'toast toast-' + type;
  el.innerHTML =
    '<div class="toast-ico">' + TOAST_ICONS[type] + '</div>' +
    '<div class="toast-body"><div class="toast-title">' + escapeHtml(title || TOAST_TITLES[type]) + '</div>' +
    '<div class="toast-msg">' + escapeHtml(msg) + '</div></div>';
  host.append(el);
  requestAnimationFrame(() => el.classList.add('show'));
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 260);
  }, 3000);
}

/* ============================================================
   editor
   ============================================================ */
function buildEditor() {
  const relNumbers = (line) => {
    if (!cm) return String(line + 1);
    const cur = cm.getCursor().line;
    return String(line === cur ? line + 1 : Math.abs(line - cur));
  };

  cm = CodeMirror.fromTextArea($('#editor'), {
    mode: 'python',
    theme: 'neopad',
    keyMap: state.vim ? 'vim' : 'default',
    lineNumbers: relNumbers,
    indentUnit: 4,
    tabSize: 4,
    smartIndent: true,
    indentWithTabs: false,
    electricChars: true,
    styleActiveLine: true,
    matchBrackets: true,
    autoCloseBrackets: true,
    lineWrapping: false,
    cursorBlinkRate: 520,
    scrollbarStyle: 'native',
    viewportMargin: 30,
    autofocus: false,
    extraKeys: {
      'Ctrl-S': () => saveBuffer(),
      'F5': () => runCurrent(),
      'Ctrl-Enter': () => runCurrent(),
      'Ctrl-P': () => openPalette('files'),
      'Ctrl-Shift-P': () => openPalette('commands'),
      'Ctrl-O': () => openFileBrowser(),
      'Ctrl-B': () => toggleSidebar(),
      'Ctrl-J': () => togglePanel(),
      'Tab': (editor) => {
        const mode = editor.state.vim && editor.state.vim.mode;
        if (!mode || mode === 'insert') {
          const unit = editor.getOption('indentUnit');
          const ch = editor.getCursor().ch;
          editor.replaceSelection(' '.repeat(unit - (ch % unit)));
        } else {
          editor.execCommand('indentMore');
        }
      },
      'Shift-Tab': (editor) => editor.execCommand('indentLess'),
    },
  });

  cm.on('change', () => {
    if (state.loading) return;
    const buf = state.buffers.get(state.active);
    if (!buf) return;
    if (!buf.dirty) {
      buf.dirty = true;
      renderBufferline();
      updateStatus();
    }
  });

  cm.on('cursorActivity', () => {
    updateStatus();
    const ln = cm.getCursor().line;
    if (state.relativeNumbers && ln !== lastLine) {
      lastLine = ln;
      requestAnimationFrame(() => { if (cm) cm.refresh(); });
    }
  });

  cm.on('blur', () => updateStatus());

  CodeMirror.on(cm, 'vim-mode-change', (e) => setMode(e.mode));

  setupExCommands();
  setMode('normal');
}

function setupExCommands() {
  const Vim = CodeMirror.Vim;
  if (!Vim) return;

  Vim.defineEx('write', 'w', () => saveBuffer());
  Vim.defineEx('quit', 'q', () => closeActive());
  Vim.defineEx('wq', 'wq', async () => {
    const ok = await saveBuffer(state.active, { silent: true });
    if (ok) closeActive();
  });
  Vim.defineEx('run', 'run', () => runCurrent());
  Vim.defineEx('new', 'new', (editor, params) => {
    const name = (params && params.args && params.args[0]) || null;
    createFile('', undefined, name);
  });
  Vim.defineEx('edit', 'e', (editor, params) => {
    const target = (params && params.args && params.args[0]) || '';
    if (target) openFile(target.replace(/^\.\//, ''));
  });
}

function relativeLineNumbers() {
  return (line) => {
    if (!cm) return String(line + 1);
    const cur = cm.getCursor().line;
    return String(line === cur ? line + 1 : Math.abs(line - cur));
  };
}

function setMode(mode) {
  const el = $('#mode-badge');
  if (!el) return;
  if (!state.vim) {
    el.textContent = 'EDIT';
    el.className = 'mode-badge mode-normal';
    return;
  }
  let m = String(mode || 'normal').split(/\s+/)[0];
  if (m.startsWith('visual')) m = 'visual';
  const labels = { normal: 'NORMAL', insert: 'INSERT', visual: 'VISUAL', replace: 'REPLACE' };
  el.textContent = labels[m] || m.toUpperCase();
  el.className = 'mode-badge mode-' + (labels[m] ? m : 'normal');
}

/* ============================================================
   buffers / files
   ============================================================ */
function makeBuffer(path, content) {
  return {
    path,
    content: content ?? '',
    dirty: false,
    cursor: { line: 0, ch: 0 },
    scroll: 0,
    lang: langFor(path),
  };
}

function stashActive() {
  if (!state.active) return;
  const buf = state.buffers.get(state.active);
  if (!buf) return;
  buf.content = cm.getValue();
  buf.cursor = cm.getCursor();
  buf.scroll = cm.getScrollInfo().top;
}

async function openFile(path) {
  if (!path) return;
  if (state.active === path) { cm.focus(); return; }

  const token = ++state.openToken;
  stashActive();

  if (!state.buffers.has(path)) {
    try {
      const data = await api('/api/read?path=' + encodeURIComponent(path));
      if (token !== state.openToken) return;
      state.buffers.set(path, makeBuffer(path, data.content));
    } catch (err) {
      toast(err.message, 'error', 'Не удалось открыть файл');
      return;
    }
  }
  if (token !== state.openToken) return;

  state.active = path;
  const buf = state.buffers.get(path);

  state.loading = true;
  cm.setValue(buf.content);
  cm.clearHistory();
  cm.setOption('mode', buf.lang.mode);
  cm.setCursor(buf.cursor || { line: 0, ch: 0 });
  state.loading = false;
  lastLine = -1;

  requestAnimationFrame(() => {
    cm.refresh();
    if (buf.scroll) cm.scrollTo(0, buf.scroll);
  });

  showWelcome(false);
  renderBufferline();
  renderTree();
  updateStatus();
  saveSession();
  cm.focus();
}

async function saveBuffer(path = state.active, opts = {}) {
  const silent = !!opts.silent;
  if (!path) {
    if (!silent) toast('Нет открытого файла', 'warn');
    return false;
  }
  const buf = state.buffers.get(path);
  if (!buf) return false;

  if (path === state.active) buf.content = cm.getValue();
  const sent = buf.content;

  try {
    await api('/api/write', { path, content: sent });
    if (path === state.active) {
      buf.content = cm.getValue();
      buf.dirty = buf.content !== sent;
    } else {
      buf.dirty = false;
    }
    renderBufferline();
    updateStatus();
    saveSession();
    if (!silent) toast('Сохранено · ' + path, 'success', 'Сохранено');
    return true;
  } catch (err) {
    toast(err.message, 'error', 'Не удалось сохранить');
    return false;
  }
}

async function saveAll() {
  let count = 0;
  for (const [path, buf] of state.buffers) {
    if (buf.dirty) {
      const ok = await saveBuffer(path, { silent: true });
      if (ok) count++;
    }
  }
  if (count) toast('Сохранено файлов: ' + count, 'success');
  else toast('Нет несохранённых файлов', 'info');
}

async function closeBuffer(path = state.active) {
  const buf = state.buffers.get(path);
  if (!buf) return;
  if (buf.dirty && !confirm('«' + basename(path) + '» изменён. Закрыть без сохранения?')) return;

  const keys = Array.from(state.buffers.keys());
  const idx = keys.indexOf(path);
  let next = null;
  if (state.active === path) next = keys[idx - 1] || keys[idx + 1] || null;

  state.buffers.delete(path);

  if (state.active === path) {
    state.active = null;
    if (next) {
      await openFile(next);
    } else {
      state.loading = true;
      cm.setValue('');
      state.loading = false;
      showWelcome(true);
      renderBufferline();
      updateStatus();
    }
  } else {
    renderBufferline();
  }
  renderTree();
  saveSession();
}

function closeActive() {
  if (state.active) closeBuffer(state.active);
}

function rebaseBuffers(oldPath, newPath) {
  const changes = [];
  for (const [p, buf] of state.buffers) {
    if (p === oldPath) changes.push([p, newPath, buf]);
    else if (p.startsWith(oldPath + '/')) changes.push([p, newPath + p.slice(oldPath.length), buf]);
  }
  for (const [oldP, newP, buf] of changes) {
    state.buffers.delete(oldP);
    buf.path = newP;
    buf.lang = langFor(newP);
    state.buffers.set(newP, buf);
  }
  if (state.active) {
    if (state.active === oldPath) state.active = newPath;
    else if (state.active.startsWith(oldPath + '/')) state.active = newPath + state.active.slice(oldPath.length);
  }
  renderBufferline();
  if (state.active && state.buffers.has(state.active)) {
    cm.setOption('mode', state.buffers.get(state.active).lang.mode);
    updateStatus();
  }
}

/* ============================================================
   tree
   ============================================================ */
function buildTree() {
  const root = { type: 'dir', name: 'workspace', path: '', children: new Map() };
  const dirs = new Map([['', root]]);

  const ensureDir = (path) => {
    if (dirs.has(path)) return dirs.get(path);
    const i = path.lastIndexOf('/');
    const parentPath = i < 0 ? '' : path.slice(0, i);
    const parent = ensureDir(parentPath);
    const node = { type: 'dir', name: path.slice(i + 1), path, children: new Map() };
    parent.children.set(node.name, node);
    dirs.set(path, node);
    return node;
  };

  for (const d of state.dirs) ensureDir(d);
  for (const f of state.files) {
    const i = f.lastIndexOf('/');
    const parent = ensureDir(i < 0 ? '' : f.slice(0, i));
    const name = f.slice(i + 1);
    parent.children.set(name, { type: 'file', name, path: f });
  }

  const sortNode = (node) => {
    if (node.type !== 'dir') return;
    const entries = Array.from(node.children.entries()).sort((a, b) => {
      const A = a[1], B = b[1];
      if (A.type !== B.type) return A.type === 'dir' ? -1 : 1;
      return A.name.localeCompare(B.name, 'ru', { sensitivity: 'base' });
    });
    node.children = new Map(entries);
    node.children.forEach(sortNode);
  };
  sortNode(root);
  return root;
}

function renderTree() {
  const host = $('#file-tree');
  if (!host || !state.tree) return;
  const scroll = host.scrollTop;
  host.innerHTML = '';

  const walk = (node, depth) => {
    for (const child of node.children.values()) {
      const row = document.createElement('div');
      row.dataset.path = child.path;
      row.style.paddingLeft = (6 + depth * 13) + 'px';

      if (child.type === 'dir') {
        const open = state.expanded.has(child.path);
        row.className = 'tree-row dir' + (open ? ' open' : '');
        row.title = child.path || 'workspace';
        row.innerHTML =
          '<span class="chev">▸</span>' +
          '<span class="tdir-icon">' + FOLDER_SVG + '</span>';
        const name = document.createElement('span');
        name.className = 'tname';
        name.textContent = child.name;
        row.append(name);

        if (state.renamePath === child.path) {
          row.append(makeRenameInput(child.path, child.name));
        }

        row.addEventListener('click', (e) => {
          if (e.target.classList.contains('rename-input')) return;
          if (state.renamePath === child.path) return;
          toggleDir(child.path);
        });
        row.addEventListener('contextmenu', (e) => openCtx(e, child));
        host.append(row);

        if (open) walk(child, depth + 1);
      } else {
        const lang = langFor(child.path);
        row.className = 'tree-row file' + (child.path === state.active ? ' active' : '');
        row.title = child.path;
        row.innerHTML = '<span class="chev"></span>';
        const badge = document.createElement('span');
        badge.className = 'fbadge' + (lang.short === '{}' ? ' tbadge-json' : '');
        badge.style.background = lang.color;
        badge.textContent = lang.short;
        row.append(badge);

        if (state.renamePath === child.path) {
          row.append(makeRenameInput(child.path, child.name));
        } else {
          const name = document.createElement('span');
          name.className = 'tname';
          name.textContent = child.name;
          row.append(name);
          row.addEventListener('click', () => openFile(child.path));
          row.addEventListener('dblclick', (e) => { e.preventDefault(); startRename(child.path); });
        }
        row.addEventListener('contextmenu', (e) => openCtx(e, child));
        host.append(row);
      }
    }
  };

  walk(state.tree, 0);
  host.scrollTop = scroll;
  updateSideCount();
}

function makeRenameInput(path, value) {
  const input = document.createElement('input');
  input.className = 'rename-input';
  input.value = value;
  input.spellcheck = false;
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('dblclick', (e) => e.stopPropagation());
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      commitRename(path, input.value);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      state.renamePath = null;
      renderTree();
    }
  });
  input.addEventListener('blur', () => {
    if (state.renamePath === path) commitRename(path, input.value);
  });
  return input;
}

function expandAncestors(path) {
  const parts = path.split('/');
  parts.pop();
  let cur = '';
  for (const p of parts) {
    cur = cur ? cur + '/' + p : p;
    state.expanded.add(cur);
  }
  state.expanded.add('');
}

function startRename(path) {
  if (isAbsPath(path)) {
    const next = prompt('Новое имя файла:', basename(path));
    if (next && next.trim() && next.trim() !== basename(path)) {
      state.renamePath = path;
      commitRename(path, next.trim());
    }
    return;
  }
  expandAncestors(path);
  state.renamePath = path;
  renderTree();
  setTimeout(() => {
    const input = $('#file-tree .rename-input');
    if (!input) return;
    input.focus();
    const v = input.value;
    const dot = v.lastIndexOf('.');
    input.setSelectionRange(0, dot > 0 ? dot : v.length);
  }, 40);
}

async function commitRename(path, newName) {
  if (state.renamePath !== path) return;
  state.renamePath = null;
  const clean = (newName || '').trim();
  const current = basename(path);

  if (!clean || clean === current) {
    renderTree();
    return;
  }

  renderTree();
  try {
    const res = await api('/api/rename', { path, name: clean });
    rebaseBuffers(path, res.path);
    await refreshTree();
    renderTree();
    toast('Переименовано → ' + res.path, 'success', 'Rename');
    saveSession();
  } catch (err) {
    toast(err.message, 'error', 'Не удалось переименовать');
    renderTree();
  }
}

function toggleDir(path) {
  if (state.expanded.has(path)) state.expanded.delete(path);
  else state.expanded.add(path);
  renderTree();
  saveSession();
}

function updateSideCount() {
  const el = $('#side-count');
  if (el) el.textContent = state.files.length + ' files';
}

async function refreshTree() {
  try {
    const data = await api('/api/tree');
    state.files = data.files || [];
    state.dirs = data.dirs || [];
    state.tree = buildTree();
    renderTree();
  } catch (err) {
    toast(err.message, 'error', 'Не удалось обновить explorer');
  }
}

async function newFolder(dir = '') {
  const name = prompt('Имя новой папки:', 'new-folder');
  if (!name) return;
  try {
    const res = await api('/api/folder', { dir, name });
    state.expanded.add(res.path);
    await refreshTree();
    renderTree();
    toast('Папка создана · ' + res.path, 'success', 'Новая папка');
    saveSession();
  } catch (err) {
    toast(err.message, 'error', 'Не удалось создать папку');
  }
}

async function deletePath(path) {
  if (isAbsPath(path)) {
    toast('Файлы вне проекта можно открывать и сохранять, но удаление отключено', 'warn', 'Безопасность');
    return;
  }
  if (!confirm('Удалить «' + path + '»?')) return;
  try {
    await api('/api/delete', { path });
    const affected = Array.from(state.buffers.keys()).filter((p) => p === path || p.startsWith(path + '/'));
    for (const p of affected) state.buffers.delete(p);

    if (affected.includes(state.active)) {
      state.active = null;
      const rest = Array.from(state.buffers.keys());
      if (rest.length) {
        await openFile(rest[rest.length - 1]);
      } else {
        state.loading = true;
        cm.setValue('');
        state.loading = false;
        showWelcome(true);
        renderBufferline();
        updateStatus();
      }
    }

    await refreshTree();
    renderTree();
    renderBufferline();
    toast('Удалено · ' + path, 'success', 'Delete');
    saveSession();
  } catch (err) {
    toast(err.message, 'error', 'Не удалось удалить');
  }
}

function defaultExt() {
  if (!state.active) return '.py';
  const ext = extOf(state.active);
  if (['cpp', 'cc', 'cxx', 'c++', 'h', 'hpp'].includes(ext)) return '.cpp';
  if (ext === 'c') return '.c';
  const known = ['py', 'rs', 'cs', 'js', 'mjs', 'cjs', 'html', 'htm', 'css', 'md', 'json'];
  return known.includes(ext) ? '.' + ext : '.py';
}

function extToDot(ext) {
  return ext ? '.' + String(ext).replace(/^\./, '') : '';
}

function templateForExt(ext) {
  ext = String(ext || '').replace(/^\./, '').toLowerCase();
  if (ext === 'py') return 'def main():\n    print("Hello, NeoPad!")\n\n\nif __name__ == "__main__":\n    main()\n';
  if (ext === 'rs') return 'fn main() {\n    println!("Hello, NeoPad!");\n}\n';
  if (ext === 'cs') return 'using System;\n\nclass Program\n{\n    static void Main()\n    {\n        Console.WriteLine("Hello, NeoPad!");\n    }\n}\n';
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs') return 'console.log("Hello, NeoPad!");\n';
  if (ext === 'html' || ext === 'htm') return '<!DOCTYPE html>\n<html lang="ru">\n<head>\n  <meta charset="UTF-8">\n  <meta name="viewport" content="width=device-width, initial-scale=1.0">\n  <title>NeoPad</title>\n</head>\n<body>\n  <h1>Hello, NeoPad!</h1>\n</body>\n</html>\n';
  if (ext === 'css') return 'body {\n  margin: 0;\n  font-family: system-ui, sans-serif;\n}\n';
  return '';
}

function nextName(dir, ext) {
  const base = 'untitled';
  let i = 0;
  while (true) {
    const name = i ? base + '-' + i + ext : base + ext;
    const full = dir ? dir + '/' + name : name;
    if (!state.files.includes(full)) return name;
    i++;
  }
}

async function createFile(dir = '', ext = null, customName = null) {
  ext = ext || defaultExt();
  let name;
  if (customName) {
    const hasDot = basename(customName).includes('.');
    name = hasDot ? basename(customName) : basename(customName) + ext;
  } else {
    name = nextName(dir, ext);
  }

  const template = customName ? '' : templateForExt(extToDot(ext));
  try {
    const res = await api('/api/new', { dir, name, content: template });
    await refreshTree();
    expandAncestors(res.path);
    await openFile(res.path);
    renderTree();
    if (!customName) {
      startRename(res.path);
      toast('Введите имя файла и нажмите Enter', 'info', 'Новый файл');
    }
  } catch (err) {
    toast(err.message, 'error', 'Не удалось создать файл');
  }
}

function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(
      () => toast('Скопировано: ' + text, 'success', 'Clipboard'),
      () => toast('Не удалось скопировать', 'error')
    );
  } else {
    toast(text, 'info', 'Путь');
  }
}

async function revealWorkspace() {
  try {
    await api('/api/reveal');
    toast('Открыл папку проекта в файловом менеджере', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* ============================================================
   projects
   ============================================================ */
function applyProjects(payload) {
  if (!payload) return;
  if (Array.isArray(payload.projects)) state.projects = payload.projects;
  if (payload.active) state.project = payload.active;
  updateProjectUI();
}

function updateProjectUI() {
  const active = state.projects.find((p) => p.active) || null;
  const name = (active && active.name) || basename(state.project || 'workspace') || 'workspace';
  const nameEl = $('#project-name');
  const sideEl = $('#side-root-name');
  if (nameEl) nameEl.textContent = name;
  if (sideEl) sideEl.textContent = name;
  const btn = $('#btn-project');
  if (btn) btn.title = 'Проект: ' + (state.project || name);
}

async function loadProjects() {
  try {
    const data = await api('/api/projects');
    applyProjects(data);
  } catch { /* ignore */ }
}

function openProjectMenu(anchor) {
  const active = state.projects.find((p) => p.active) || null;
  showPopup(anchor, (menu) => {
    menu.append(popupHead('ПРОЕКТЫ', 'M3 7.5A1.5 1.5 0 0 1 4.5 6h4l2 2h9A1.5 1.5 0 0 1 21 9.5v8A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5v-10Z'));
    const sub = document.createElement('div');
    sub.className = 'popup-sub';
    sub.textContent = state.project || '';
    sub.title = state.project || '';
    menu.append(sub);

    (state.projects.length ? state.projects : []).forEach((p) => {
      const row = document.createElement('div');
      row.className = 'popup-row' + (p.active ? ' active' : '');
      row.innerHTML =
        '<span class="pico">' + (p.active ? '●' : '○') + '</span>' +
        '<span class="pname">' + escapeHtml(p.name) + '</span>' +
        (p.active ? '<span class="pcheck">✓</span>' : '');
      row.title = p.path;
      row.addEventListener('click', () => { closePopup(); if (!p.active) switchProject(p.path); });
      menu.append(row);
    });

    menu.append(popupSep());
    const openRow = popupAction('↗', 'Открыть папку как проект…', () => {
      closePopup();
      openFolderBrowser(state.info && state.info.home ? state.info.home : state.project, (p) => switchProject(p));
    });
    const newRow = popupAction('＋', 'Создать новый проект…', () => { closePopup(); openProjectModal(); });
    const refreshRow = popupAction('⟳', 'Обновить список проектов', async () => {
      closePopup();
      await loadProjects();
      await refreshTree();
      await refreshGit();
      toast('Проекты обновлены', 'success');
    });
    menu.append(openRow, newRow, refreshRow);
  });
}

async function switchProject(path) {
  if (!path) return;
  const dirty = Array.from(state.buffers.values()).some((b) => b.dirty);
  if (dirty && !confirm('В проекте есть несохранённые файлы. Переключить проект и закрыть их?')) return;
  try {
    const payload = await api('/api/projects/open', { path });
    applyProjects(payload);
    await resetWorkspaceView();
    toast('Проект открыт · ' + basename(path), 'success', 'Проекты');
  } catch (err) {
    toast(err.message, 'error', 'Не удалось открыть проект');
  }
}

function openProjectModal() {
  const home = (state.info && state.info.home) || state.project || '';
  $('#project-parent').value = home;
  $('#project-name-input').value = '';
  const hasGit = Boolean(state.info && state.info.git);
  const gitBox = $('#project-git');
  gitBox.checked = hasGit;
  gitBox.disabled = !hasGit;
  gitBox.title = hasGit ? '' : 'git не найден — репозиторий не будет создан';
  $('#project-modal').classList.remove('hidden');
  setTimeout(() => $('#project-name-input').focus(), 30);
}

function closeProjectModal() {
  $('#project-modal').classList.add('hidden');
  cm.focus();
}

async function createProject() {
  const name = $('#project-name-input').value.trim();
  const parent = $('#project-parent').value.trim();
  const git = $('#project-git').checked;
  if (!name) { toast('Введите имя проекта', 'warn'); return; }
  if (!parent) { toast('Выберите папку для проекта', 'warn'); return; }
  const btn = $('#project-create-btn');
  btn.disabled = true;
  try {
    const payload = await api('/api/projects/create', { name, parent, git });
    applyProjects(payload);
    closeProjectModal();
    await resetWorkspaceView();
    toast('Проект «' + name + '» создан', 'success', 'Новый проект');
  } catch (err) {
    toast(err.message, 'error', 'Не удалось создать проект');
  } finally {
    btn.disabled = false;
  }
}

async function resetWorkspaceView() {
  state.buffers.clear();
  state.active = null;
  state.renamePath = null;
  state.expanded = new Set(['']);
  state.loading = true;
  cm.setValue('');
  cm.clearHistory();
  state.loading = false;
  showWelcome(true);
  renderBufferline();
  updateStatus();
  await loadInfo();
  await refreshTree();
  await refreshGit();
  saveSession();
  cm.refresh();
}

/* ============================================================
   popup helpers
   ============================================================ */
function showPopup(anchor, build) {
  const menu = $('#popup-menu');
  menu.innerHTML = '';
  menu.classList.remove('hidden');
  build(menu);
  const z = uiScale();
  const rect = menu.getBoundingClientRect();
  const a = anchor.getBoundingClientRect();
  let left = a.left;
  let top = a.bottom + 9;
  if (left + rect.width > window.innerWidth - 12) left = window.innerWidth - rect.width - 12;
  if (top + rect.height > window.innerHeight - 12) top = Math.max(12, a.top - rect.height - 9);
  menu.style.left = Math.max(12, left) / z + 'px';
  menu.style.top = Math.max(12, top) / z + 'px';
  state.popupAnchor = anchor;
}

function closePopup() {
  $('#popup-menu').classList.add('hidden');
  state.popupAnchor = null;
}

function popupHead(text, iconPath) {
  const el = document.createElement('div');
  el.className = 'popup-head';
  el.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="' + iconPath + '" stroke-linejoin="round"/></svg>' +
    '<span>' + escapeHtml(text) + '</span>';
  return el;
}

function popupSep() {
  const el = document.createElement('div');
  el.className = 'popup-sep';
  return el;
}

function popupAction(icon, label, fn, danger = false) {
  const row = document.createElement('div');
  row.className = 'popup-row' + (danger ? ' danger' : '');
  row.innerHTML = '<span class="pico">' + icon + '</span><span class="pname">' + escapeHtml(label) + '</span>';
  row.addEventListener('click', fn);
  return row;
}

/* ============================================================
   file browser (whole PC)
   ============================================================ */
function openFileBrowser(startPath) {
  const start = startPath
    || (state.active && isAbsPath(state.active) ? dirname(state.active) : null)
    || state.project
    || (state.info && state.info.home)
    || '';
  showFileBrowser({ mode: 'file', startPath: start, title: 'Открыть файл', subtitle: 'выберите файл на всём компьютере' });
}

function openFolderBrowser(startPath, onPick) {
  const start = startPath || state.project || (state.info && state.info.home) || '';
  showFileBrowser({
    mode: 'dir',
    startPath: start,
    title: 'Выбрать папку',
    subtitle: 'станет активным проектом',
    onPick: onPick || ((p) => switchProject(p)),
  });
}

async function showFileBrowser(opts) {
  state.browser = {
    open: true,
    mode: opts.mode || 'file',
    cwd: '',
    parent: null,
    selected: null,
    entries: [],
    roots: [],
    filter: '',
    showHidden: false,
    loading: true,
    onPick: opts.onPick || null,
  };
  $('#browser-title').textContent = opts.title || (opts.mode === 'dir' ? 'Выбрать папку' : 'Открыть файл');
  $('#browser-subtitle').textContent = opts.subtitle || (opts.mode === 'dir' ? 'выберите папку' : 'по всему компьютеру');
  $('#browser-pick').textContent = opts.mode === 'dir' ? 'Выбрать папку' : 'Открыть';
  $('#browser-filter').value = '';
  $('#browser-path').value = opts.startPath || '';
  $('#browser-selected').textContent = 'Загрузка…';
  $('#browser').classList.remove('hidden');
  renderBrowser();

  try {
    const roots = await api('/api/fs/roots');
    state.browser.roots = roots.roots || [];
    if (!state.browser.open) return;
    renderBrowserPlaces();
  } catch (err) {
    toast(err.message, 'error', 'Не удалось получить список дисков');
  }
  await browserNavigate(opts.startPath || (state.info && state.info.home) || state.project || '/');
  setTimeout(() => $('#browser-filter').focus(), 30);
}

function closeBrowser() {
  state.browser.open = false;
  state.browser.onPick = null;
  $('#browser').classList.add('hidden');
  cm.focus();
}

async function browserNavigate(path) {
  if (!path) return;
  state.browser.loading = true;
  state.browser.selected = null;
  renderBrowser();
  try {
    const data = await api('/api/fs/list?path=' + encodeURIComponent(path));
    if (!state.browser.open) return;
    state.browser.cwd = data.path || path;
    state.browser.parent = data.parent || null;
    state.browser.entries = data.entries || [];
    state.browser.loading = false;
    $('#browser-path').value = state.browser.cwd;
    renderBrowser();
    renderBrowserPlaces();
  } catch (err) {
    state.browser.loading = false;
    renderBrowser();
    toast(err.message, 'error', 'Не удалось открыть папку');
  }
}

function renderBrowserPlaces() {
  const host = $('#browser-places');
  if (!host) return;
  host.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'place-head';
  head.textContent = 'Быстрый доступ';
  host.append(head);

  for (const root of state.browser.roots) {
    const row = document.createElement('div');
    const current = state.browser.cwd && (
      state.browser.cwd.toLowerCase() === String(root.path).toLowerCase()
      || state.browser.cwd.toLowerCase().startsWith(String(root.path).replace(/[\\/]+$/, '').toLowerCase() + '/')
    );
    row.className = 'place-row' + (current ? ' active' : '');
    const icon = root.kind === 'home' ? '⌂' : root.kind === 'drive' ? '▣' : root.kind === 'mount' ? '⛃' : '🗀';
    row.innerHTML = '<span class="pico">' + icon + '</span><span class="pname">' + escapeHtml(root.name) + '</span>';
    row.title = root.path;
    row.addEventListener('click', () => browserNavigate(root.path));
    host.append(row);
  }

  const sep = document.createElement('div');
  sep.className = 'popup-sep';
  host.append(sep);
  const hint = document.createElement('div');
  hint.className = 'place-head';
  hint.textContent = 'Совет';
  host.append(hint);
  const tip = document.createElement('div');
  tip.className = 'place-row';
  tip.style.cursor = 'default';
  tip.innerHTML = '<span class="pico">⌨</span><span class="pname">Enter — открыть, Esc — закрыть</span>';
  host.append(tip);
}

function browserVisibleEntries() {
  const b = state.browser;
  const q = b.filter.trim().toLowerCase();
  return b.entries.filter((e) => {
    if (e.hidden && !b.showHidden) return false;
    if (q && !e.name.toLowerCase().includes(q)) return false;
    return true;
  });
}

function formatSize(n) {
  if (n == null || n < 0) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
  return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

function renderBrowser() {
  const host = $('#browser-list');
  if (!host) return;
  host.innerHTML = '';
  const b = state.browser;

  if (b.loading) {
    const el = document.createElement('div');
    el.className = 'browser-loading';
    el.textContent = 'Открываю папку…';
    host.append(el);
    return;
  }

  const entries = browserVisibleEntries();
  if (!entries.length) {
    const el = document.createElement('div');
    el.className = 'browser-empty';
    el.innerHTML = '<div class="big">🗂</div><div>' + (b.filter ? 'Ничего не найдено' : 'Папка пуста') + '</div>';
    host.append(el);
    return;
  }

  for (const entry of entries) {
    const row = document.createElement('div');
    const selected = b.selected && b.selected.path === entry.path;
    row.className = 'browser-entry' + (entry.type === 'dir' ? ' dir' : '') +
      (entry.hidden ? ' hidden-file' : '') + (selected ? ' selected' : '');

    const lang = entry.type === 'file' ? langFor(entry.name) : null;
    const icon = entry.type === 'dir'
      ? '▸'
      : '<span class="fbadge" style="background:' + lang.color + '">' + escapeHtml(lang.short) + '</span>';
    row.innerHTML =
      '<span class="eicon">' + icon + '</span>' +
      '<span class="ename">' + escapeHtml(entry.name) + '</span>' +
      '<span class="emeta">' + (entry.type === 'dir' ? 'папка' : formatSize(entry.size)) + '</span>';

    row.addEventListener('click', () => {
      b.selected = entry;
      renderBrowser();
    });
    row.addEventListener('dblclick', () => {
      if (entry.type === 'dir') browserNavigate(entry.path);
      else { b.selected = entry; browserPick(); }
    });
    host.append(row);
  }

  if (b.selected) {
    $('#browser-selected').innerHTML = '<strong>' + escapeHtml(basename(b.selected.path)) + '</strong> · ' + escapeHtml(b.selected.path);
  } else {
    $('#browser-selected').textContent = b.mode === 'dir' ? 'Текущая папка: ' + b.cwd : 'Выберите файл или папку';
  }
}

function browserMove(delta) {
  const entries = browserVisibleEntries();
  if (!entries.length) return;
  const cur = state.browser.selected ? entries.findIndex((e) => e.path === state.browser.selected.path) : -1;
  const next = cur < 0 ? (delta > 0 ? 0 : entries.length - 1) : (cur + delta + entries.length) % entries.length;
  state.browser.selected = entries[next];
  renderBrowser();
  const selected = $('#browser-list .browser-entry.selected');
  if (selected) selected.scrollIntoView({ block: 'nearest' });
}

function browserPick() {
  const b = state.browser;
  if (!b.open) return;
  if (b.mode === 'dir') {
    const target = b.selected && b.selected.type === 'dir' ? b.selected.path : b.cwd;
    if (!target) return;
    const cb = b.onPick;
    closeBrowser();
    if (cb) cb(target);
    return;
  }
  if (!b.selected) { toast('Выберите файл', 'warn'); return; }
  if (b.selected.type === 'dir') { browserNavigate(b.selected.path); return; }
  if (!b.selected.text) {
    toast('Этот файл выглядит бинарным — редактор не откроет его', 'warn', 'Бинарный файл');
    return;
  }
  const target = b.selected.path;
  const cb = b.onPick;
  closeBrowser();
  if (cb) cb(target);
  else openFile(target);
}

/* ============================================================
   git branches
   ============================================================ */
async function refreshGit() {
  try {
    state.git = await api('/api/git');
  } catch {
    state.git = null;
  }
  updateBranchUI();
}

function updateBranchUI() {
  const el = $('#btn-branch');
  const nameEl = $('#branch-name');
  if (!el || !nameEl) return;
  el.classList.remove('no-git', 'dirty');
  const g = state.git;
  if (!g || !g.available) {
    nameEl.textContent = 'no git';
    el.classList.add('no-git');
    el.title = 'git не найден — установите git';
    return;
  }
  if (!g.isRepo) {
    nameEl.textContent = 'git init';
    el.classList.add('no-git');
    el.title = 'Инициализировать git-репозиторий в проекте';
    return;
  }
  nameEl.textContent = g.branch || 'detached';
  if (g.dirty) el.classList.add('dirty');
  el.title = 'Ветка: ' + (g.branch || 'detached') +
    (g.branches && g.branches.length ? ' · всего веток: ' + g.branches.length : '');
}

function openBranchMenu(anchor) {
  const g = state.git;
  if (!g || !g.available) {
    toast('git не найден. Установите git и перезапустите NeoPad.', 'warn', 'Git');
    return;
  }

  showPopup(anchor, (menu) => {
    menu.append(popupHead(g.isRepo ? 'GIT-ВЕТКИ' : 'GIT', 'M6 5a2 2 0 1 0 0 .01M6 19a2 2 0 1 0 0 .01M18 9a2 2 0 1 0 0 .01M6 7v10M8 6c3.4 0 7.8 1.1 7.8 4.6M18 11v1.2a4 4 0 0 1-4 4H8'));
    const sub = document.createElement('div');
    sub.className = 'popup-sub';
    sub.textContent = g.isRepo
      ? (g.branch || 'detached') + ' · ' + (g.root || '') + (g.dirty ? ' · есть изменения' : '')
      : 'Репозиторий ещё не создан';
    sub.title = g.root || '';
    menu.append(sub);

    if (!g.isRepo) {
      const init = popupAction('⎇', 'Инициализировать git-репозиторий', async () => {
        closePopup();
        try {
          state.git = await api('/api/git/init', {});
          updateBranchUI();
          toast('Git-репозиторий создан', 'success', 'Git');
        } catch (err) {
          toast(err.message, 'error', 'Не удалось выполнить git init');
        }
      });
      menu.append(init);
      return;
    }

    for (const name of g.branches || []) {
      const row = document.createElement('div');
      const current = name === g.branch;
      row.className = 'popup-row' + (current ? ' active' : '');
      row.innerHTML =
        '<span class="pico">' + (current ? '●' : '○') + '</span>' +
        '<span class="pname">' + escapeHtml(name) + '</span>' +
        (current ? '<span class="pcheck">✓</span>' : '');
      row.addEventListener('click', () => {
        closePopup();
        if (!current) checkoutBranch(name);
      });
      menu.append(row);
    }

    menu.append(popupSep());
    const form = document.createElement('div');
    form.className = 'popup-form';
    const input = document.createElement('input');
    input.placeholder = 'новая-ветка';
    input.spellcheck = false;
    const btn = document.createElement('button');
    btn.className = 'btn-primary';
    btn.textContent = 'Создать';
    btn.style.height = '34px';
    btn.style.padding = '0 12px';
    const submit = () => {
      const name = input.value.trim();
      if (!name) { input.focus(); return; }
      closePopup();
      createBranch(name);
    };
    btn.addEventListener('click', submit);
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); submit(); }
    });
    form.append(input, btn);
    menu.append(form);
    setTimeout(() => input.focus(), 20);
  });
}

async function createBranch(name) {
  const dirty = Array.from(state.buffers.values()).some((b) => b.dirty);
  if (dirty && !confirm('Есть несохранённые файлы. Создать ветку и перезагрузить проект?')) return;
  try {
    state.git = await api('/api/git/branch', { name, checkout: true });
    updateBranchUI();
    await resetWorkspaceView();
    toast('Ветка «' + name + '» создана и активна', 'success', 'Git');
  } catch (err) {
    toast(err.message, 'error', 'Не удалось создать ветку');
  }
}

async function checkoutBranch(name) {
  const dirty = Array.from(state.buffers.values()).some((b) => b.dirty);
  if (dirty && !confirm('Есть несохранённые файлы. Переключить ветку и перезагрузить проект?')) return;
  try {
    state.git = await api('/api/git/checkout', { name });
    updateBranchUI();
    await resetWorkspaceView();
    toast('Переключились на ветку «' + name + '»', 'success', 'Git');
  } catch (err) {
    toast(err.message, 'error', 'Не удалось переключить ветку');
  }
}

/* ============================================================
   bufferline + welcome + statusline
   ============================================================ */
function renderBufferline() {
  const host = $('#bufferline');
  if (!host) return;
  host.innerHTML = '';

  for (const [path, buf] of state.buffers) {
    const tab = document.createElement('div');
    tab.className = 'tab' + (path === state.active ? ' active' : '');
    tab.title = path;
    tab.innerHTML =
      '<span class="fbadge" style="background:' + buf.lang.color + '">' + escapeHtml(buf.lang.short) + '</span>' +
      '<span class="tab-name">' + escapeHtml(basename(path)) + '</span>' +
      (buf.dirty ? '<span class="tab-dirty" title="Unsaved"></span>' : '') +
      '<span class="tab-close" title="Close tab">×</span>';

    tab.addEventListener('click', (e) => {
      if (e.target.closest('.tab-close')) return;
      openFile(path);
    });
    tab.querySelector('.tab-close').addEventListener('click', (e) => {
      e.stopPropagation();
      closeBuffer(path);
    });
    tab.addEventListener('auxclick', (e) => {
      if (e.button === 1) { e.preventDefault(); closeBuffer(path); }
    });
    host.append(tab);
  }

  const active = host.querySelector('.tab.active');
  if (active) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function showWelcome(show) {
  $('#welcome').classList.toggle('hidden', !show);
}

function updateStatus() {
  const pos = cm.getCursor();
  $('#sl-pos').textContent = 'Ln ' + (pos.line + 1) + ', Col ' + (pos.ch + 1);

  const sel = cm.getSelection();
  $('#sl-sel').textContent = sel ? sel.length + ' sel' : '';

  const buf = state.buffers.get(state.active);
  $('#sl-file').textContent = state.active || 'no file';
  $('#sl-dirty').classList.toggle('hidden', !(buf && buf.dirty));
  $('#sl-lang').textContent = buf ? buf.lang.label : '—';

  document.title = (state.active ? basename(state.active) + (buf && buf.dirty ? ' •' : '') + ' — ' : '') + 'NeoPad';
}

/* ============================================================
   run
   ============================================================ */
function clearTerminal() {
  $('#panel-output').innerHTML = '';
}

function termLine(text, cls = '') {
  const line = document.createElement('span');
  line.className = 'pline ' + cls;
  line.textContent = text;
  const out = $('#panel-output');
  out.append(line);
  out.scrollTop = out.scrollHeight;
}

function setRunUI(kind, ms) {
  const btn = $('#btn-run');
  const status = $('#run-status');
  btn.classList.toggle('running', kind === 'running');
  status.className = 'run-status ' + kind;
  status.textContent = kind === 'idle' ? 'idle' : kind;
  $('#run-time').textContent = ms != null ? ms + ' ms' : '';
}

function showPanelTab(name) {
  $$('.panel-tab').forEach((b) => b.classList.toggle('active', b.dataset.panel === name));
  $('#panel-output').classList.toggle('hidden', name !== 'output');
  $('#panel-problems').classList.toggle('hidden', name !== 'problems');
}

function setProblems(list) {
  state.problems = list || [];
  const badge = $('#problem-count');
  if (state.problems.length) {
    badge.textContent = String(state.problems.length);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }

  const host = $('#panel-problems');
  host.innerHTML = '';
  if (!state.problems.length) {
    const empty = document.createElement('div');
    empty.className = 'problems-empty';
    empty.textContent = 'Проблем не найдено · Nice.';
    host.append(empty);
    return;
  }
  for (const p of state.problems) {
    const row = document.createElement('div');
    row.className = 'problem-row';
    row.innerHTML =
      '<span class="sev ' + p.sev + '">' + (p.sev === 'warn' ? '▲' : '✖') + '</span>' +
      '<span class="ploc">' + escapeHtml(basename(p.path)) + ':' + p.line + (p.col ? ':' + p.col : '') + '</span>' +
      '<span class="pmsg">' + escapeHtml(p.msg) + '</span>';
    row.title = p.path + ':' + p.line + '\n' + p.msg;
    row.addEventListener('click', () => gotoProblem(p));
    host.append(row);
  }
}

function parseProblems(text) {
  const root = ((state.info && state.info.workspace) || '').replace(/\\/g, '/');
  const normalize = (p) => {
    let s = String(p).replace(/\\/g, '/');
    if (root && s.toLowerCase().startsWith(root.toLowerCase() + '/')) s = s.slice(root.length + 1);
    return s;
  };

  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^(.+?):(\d+):(?:(\d+):)?\s*(?:(fatal error|error|warning|note):)?\s*(.*)$/i);
    if (!m) continue;
    const kind = (m[4] || '').toLowerCase();
    if (kind === 'note') continue;
    if (!kind && !/(error|warning)/i.test(line)) continue;
    out.push({
      path: normalize(m[1]),
      line: Number(m[2]),
      col: Number(m[3] || 0),
      sev: kind === 'warning' ? 'warn' : 'error',
      msg: (m[5] || line).trim(),
    });
    if (out.length >= 200) break;
  }
  return out;
}

async function gotoProblem(p) {
  if (!p.path) return;
  if (!state.files.includes(p.path)) {
    toast('Файл вне workspace: ' + p.path, 'warn');
    return;
  }
  await openFile(p.path);
  cm.setCursor({ line: Math.max(0, p.line - 1), ch: Math.max(0, (p.col || 1) - 1) });
  cm.scrollIntoView(null, 50);
  cm.focus();
}

function printRun(res, file) {
  termLine('❯ NeoPad · ' + file, 'p-head');
  if (res.command) termLine('$ ' + res.command, 'p-cmd');

  const stdout = (res.stdout || '').replace(/\s+$/, '');
  const stderr = (res.stderr || '').replace(/\s+$/, '');
  const ok = res.code === 0 && !res.timedOut;

  if (res.preview) {
    termLine('▶ Открыл HTML-предпросмотр в браузере', 'p-ok');
    if (res.url) termLine(res.url, 'p-dim');
    return;
  }

  if (res.interactive) {
    if (stderr) termLine(stderr, 'p-warn');
    termLine('▶ Открыл программу в отдельном терминале', 'p-ok');
    termLine('Вводите данные там — панель Run ввод не принимает.', 'p-dim');
    return;
  }

  if (stdout) termLine(stdout, '');
  if (stderr) termLine(stderr, ok ? 'p-warn' : 'p-err');
  if (!stdout && !stderr) termLine('(no output)', 'p-dim');
  if (res.timedOut) termLine('⏱ превышено время ожидания (15 с) — процесс остановлен', 'p-warn');

  const extra = res.stage === 'compile' && ok ? ' · compiled' : '';
  termLine((ok ? '✓' : '✗') + ' exit ' + res.code + ' · ' + res.duration + ' ms' + extra, ok ? 'p-ok' : 'p-err');
}

async function runCurrent() {
  if (running) return;
  if (!state.active) {
    toast('Сначала откройте файл', 'warn', 'Нечего запускать');
    return;
  }
  const ext = extOf(state.active);
  if (!['py', 'pyw', 'cpp', 'cc', 'cxx', 'c++', 'c', 'rs', 'cs', 'csx', 'js', 'mjs', 'cjs', 'html', 'htm'].includes(ext)) {
    toast('Запуск: Python, C/C++, Rust, C#, JavaScript. Для HTML — предпросмотр в браузере.', 'warn', 'Формат не поддерживается');
    return;
  }

  running = true;
  setRunUI('running');
  setPanelVisible(true);
  showPanelTab('output');
  clearTerminal();

  const file = state.active;
  const saved = await saveBuffer(file, { silent: true });
  if (!saved) {
    running = false;
    setRunUI('idle');
    return;
  }

  try {
    const res = await api('/api/run', { path: file });
    printRun(res, file);
    if (res.preview) {
      setProblems([]);
      setRunUI('ok', res.duration);
      toast('HTML открыт в браузере', 'success', 'Предпросмотр');
      return;
    }
    if (res.interactive) {
      setProblems([]);
      setRunUI('ok', res.duration);
      toast('Открыто в терминале — вводите данные там', 'success', 'Запуск');
      return;
    }
    const ok = res.code === 0 && !res.timedOut;
    setRunUI(ok ? 'ok' : 'fail', res.duration);

    if (res.stage === 'compile' && !ok) {
      const problems = parseProblems(res.stderr);
      setProblems(problems);
      toast(
        problems.length ? 'Ошибок компиляции: ' + problems.length + ' — вкладка PROBLEMS' : 'Компиляция не удалась',
        'error',
        'C++'
      );
    } else if (!ok) {
      setProblems([]);
      toast('Процесс завершился с кодом ' + res.code, 'error', 'Ошибка выполнения');
    } else {
      setProblems([]);
      toast('Готово за ' + res.duration + ' мс', 'success', 'Выполнено');
    }
  } catch (err) {
    termLine(String(err.message || err), 'p-err');
    setRunUI('fail');
    toast(err.message, 'error', 'Не удалось запустить');
  } finally {
    running = false;
  }
}

async function quitApp() {
  if (!confirm('Закрыть NeoPad? Несохранённые изменения будут потеряны.')) return;
  try {
    await api('/api/shutdown', {});
  } catch { /* server may close the socket */ }
  toast('NeoPad остановлен — можно закрыть окно', 'info', 'До встречи');
  setTimeout(() => { try { window.close(); } catch { /* ignore */ } }, 300);
}

function startHeartbeat() {
  const ping = () => fetch('/api/ping', { method: 'POST', body: '{}' }).catch(() => { /* ignore */ });
  ping();
  setInterval(ping, 15000);
  window.addEventListener('pagehide', () => {
    try {
      navigator.sendBeacon('/api/bye', new Blob(['{}'], { type: 'application/json' }));
    } catch { /* ignore */ }
  });
}

function helloTerminal() {
  clearTerminal();
  termLine('NeoPad terminal · v2', 'p-ok');
  termLine('F5 / ▶ Run — Python, C/C++, Rust, C#, JavaScript. HTML откроется в браузере.', 'p-dim');
  termLine('Ctrl+O — открыть файл на всём ПК · Ctrl+P — файлы проекта · Ctrl+Shift+P — команды.', 'p-dim');
  termLine('Проект и git-ветку можно сменить кнопками в шапке приложения.', 'p-dim');
  if (state.info && !state.info.gpp) {
    const linux = String(state.info.platform || '').startsWith('linux');
    termLine(linux
      ? '⚠ g++ не найден — установите GCC: sudo pacman -S gcc (Arch) / sudo apt install g++ (Debian/Ubuntu).'
      : '⚠ g++ не найден — C++ не запустится. См. README.md (w64devkit → tools/).', 'p-warn');
  }
  if (state.info && !state.info.rustc) {
    termLine('⚠ rustc не найден — Rust-файлы будут редактироваться, но не запустятся.', 'p-warn');
  }
}

/* ============================================================
   palette
   ============================================================ */
const COMMANDS = [
  { id: 'open-any',    label: 'Открыть файл на всём ПК',       hint: 'Ctrl+O',    run: () => openFileBrowser() },
  { id: 'settings',    label: 'Настройки: размеры интерфейса и шрифта', hint: 'Ctrl+,', run: openSettings },
  { id: 'open-folder', label: 'Открыть папку как проект',      hint: '🗀',        run: () => openFolderBrowser() },
  { id: 'new-project', label: 'Создать новый проект',          hint: '＋',        run: openProjectModal },
  { id: 'new-branch',  label: 'Создать git-ветку',             hint: '⎇',        run: () => openBranchMenu($('#btn-branch')) },
  { id: 'new-py',      label: 'Новый файл Python',             hint: '.py',       run: () => createFile('', '.py') },
  { id: 'new-cpp',     label: 'Новый файл C++',                hint: '.cpp',      run: () => createFile('', '.cpp') },
  { id: 'new-rs',      label: 'Новый файл Rust',               hint: '.rs',       run: () => createFile('', '.rs') },
  { id: 'new-cs',      label: 'Новый файл C#',                 hint: '.cs',       run: () => createFile('', '.cs') },
  { id: 'new-html',    label: 'Новый файл HTML',               hint: '.html',     run: () => createFile('', '.html') },
  { id: 'new-js',      label: 'Новый файл JavaScript',         hint: '.js',       run: () => createFile('', '.js') },
  { id: 'new-css',     label: 'Новый файл CSS',                hint: '.css',      run: () => createFile('', '.css') },
  { id: 'new-file',    label: 'Новый файл (тип текущего)',     hint: '＋',        run: () => createFile('') },
  { id: 'new-folder',  label: 'Новая папка',                   hint: '🗀',        run: () => newFolder('') },
  { id: 'save',        label: 'Сохранить файл',                hint: 'Ctrl+S',    run: () => saveBuffer() },
  { id: 'save-all',    label: 'Сохранить все файлы',           hint: '',          run: saveAll },
  { id: 'run',         label: 'Запустить текущий файл',        hint: 'F5',        run: runCurrent },
  { id: 'close-tab',   label: 'Закрыть текущую вкладку',       hint: ':q',        run: closeActive },
  { id: 'rename',      label: 'Переименовать текущий файл',    hint: 'F2',        run: () => state.active && startRename(state.active) },
  { id: 'toggle-side', label: 'Показать/скрыть explorer',      hint: 'Ctrl+B',    run: toggleSidebar },
  { id: 'toggle-panel',label: 'Показать/скрыть терминал',      hint: 'Ctrl+J',    run: togglePanel },
  { id: 'relnum',      label: 'Относительные номера строк',    hint: '',          run: toggleRelative },
  { id: 'vim',         label: 'Vim keybindings',               hint: '',          run: toggleVim },
  { id: 'refresh',     label: 'Обновить explorer',             hint: '',          run: refreshTree },
  { id: 'git',         label: 'Git-ветки и репозиторий',       hint: '⎇',        run: () => openBranchMenu($('#btn-branch')) },
  { id: 'reveal',      label: 'Открыть папку проекта в проводнике', hint: '',     run: revealWorkspace },
  { id: 'clear',       label: 'Очистить терминал',             hint: '',          run: clearTerminal },
  { id: 'quit',        label: 'Выйти из NeoPad',               hint: '',          run: quitApp },
];

function fuzzyScore(query, text) {
  if (!query) return 0;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const direct = t.indexOf(q);
  let score = 0;

  if (direct >= 0) {
    score = 900 - direct * 2 - Math.max(0, t.length - q.length) * 0.4;
    if (direct === 0) score += 120;
    const base = t.slice(t.lastIndexOf('/') + 1);
    if (base.startsWith(q)) score += 260;
    return score;
  }

  let qi = 0, streak = 0;
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] === q[qi]) {
      qi++;
      score += 8;
      if (streak > 0) score += streak * 6;
      streak++;
    } else {
      streak = 0;
    }
  }
  if (qi < q.length) return -1;
  score += Math.max(0, 30 - t.length * 0.3);
  return score;
}

function openPalette(mode) {
  state.palette.mode = mode;
  state.palette.query = '';
  state.palette.index = 0;
  $('#palette').classList.remove('hidden');
  const input = $('#palette-input');
  input.value = '';
  input.placeholder = mode === 'commands' ? 'Run a command…' : 'Search files…';
  $('#palette-icon').textContent = mode === 'commands' ? '›' : '⌘';
  $('#palette-hint').textContent = mode === 'commands'
    ? '↑↓ navigate · ↵ run · esc close'
    : '↑↓ navigate · ↵ open · esc close';
  renderPalette();
  setTimeout(() => input.focus(), 10);
}

function closePalette() {
  const el = $('#palette');
  if (!el.classList.contains('hidden')) {
    el.classList.add('hidden');
    cm.focus();
  }
}

function paletteResults() {
  const q = state.palette.query.trim();
  if (state.palette.mode === 'commands') {
    return COMMANDS
      .map((c) => ({ type: 'cmd', label: c.label, hint: c.hint, run: c.run, score: fuzzyScore(q, c.label) }))
      .filter((x) => x.score >= 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 60);
  }
  const all = new Set([...state.files, ...state.buffers.keys()]);
  return Array.from(all)
    .map((p) => {
      const score = fuzzyScore(q, p);
      return { type: 'file', path: p, label: basename(p), dir: dirname(p), lang: langFor(p), score, abs: isAbsPath(p) };
    })
    .filter((x) => x.score >= 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 80);
}

function markMatch(text, query) {
  if (!query) return escapeHtml(text);
  const i = text.toLowerCase().indexOf(query.toLowerCase());
  if (i < 0) return escapeHtml(text);
  return escapeHtml(text.slice(0, i)) + '<mark>' + escapeHtml(text.slice(i, i + query.length)) + '</mark>' + escapeHtml(text.slice(i + query.length));
}

function renderPalette() {
  state.palette.items = paletteResults();
  if (state.palette.index >= state.palette.items.length) state.palette.index = 0;

  const host = $('#palette-list');
  host.innerHTML = '';
  const q = state.palette.query.trim();

  $('#palette-count').textContent = state.palette.items.length + ' results';

  if (!state.palette.items.length) {
    const empty = document.createElement('div');
    empty.className = 'palette-empty';
    empty.textContent = 'Ничего не найдено';
    host.append(empty);
    return;
  }

  state.palette.items.forEach((item, i) => {
    const row = document.createElement('div');
    row.className = 'palette-item' + (i === state.palette.index ? ' selected' : '');

    let icon;
    if (item.type === 'cmd') {
      icon = '<span class="fbadge" style="background:var(--purple)">›</span>';
      row.innerHTML = icon + '<span class="plabel">' + markMatch(item.label, q) + '</span>' +
        (item.hint ? '<span class="phint">' + escapeHtml(item.hint) + '</span>' : '');
    } else {
      icon = '<span class="fbadge" style="background:' + item.lang.color + '">' + escapeHtml(item.lang.short) + '</span>';
      const dir = item.dir ? '<span class="dirpart">' + escapeHtml(item.dir) + '/</span>' : '';
      row.innerHTML = icon + '<span class="plabel">' + dir + markMatch(item.label, q) + '</span>' +
        '<span class="phint">' + escapeHtml(item.lang.label) + '</span>';
    }

    row.addEventListener('mouseenter', () => {
      if (state.palette.index !== i) {
        state.palette.index = i;
        $$('.palette-item', host).forEach((el, n) => el.classList.toggle('selected', n === i));
      }
    });
    row.addEventListener('click', () => executePaletteItem(item));
    host.append(row);
  });

  const selected = host.querySelector('.palette-item.selected');
  if (selected) selected.scrollIntoView({ block: 'nearest' });
}

function movePalette(delta) {
  if (!state.palette.items.length) return;
  const n = state.palette.items.length;
  state.palette.index = (state.palette.index + delta + n) % n;
  const host = $('#palette-list');
  $$('.palette-item', host).forEach((el, i) => el.classList.toggle('selected', i === state.palette.index));
  const selected = host.querySelector('.palette-item.selected');
  if (selected) selected.scrollIntoView({ block: 'nearest' });
}

function executePaletteItem(item) {
  if (!item) return;
  closePalette();
  if (item.type === 'cmd') item.run();
  else if (item.type === 'file') openFile(item.path);
}

/* ============================================================
   context menu
   ============================================================ */
function hideCtx() {
  $('#ctx-menu').classList.add('hidden');
}

function openCtx(e, node) {
  e.preventDefault();
  e.stopPropagation();
  hideCtx();
  const menu = $('#ctx-menu');
  menu.innerHTML = '';

  const title = document.createElement('div');
  title.className = 'ctx-title';
  title.textContent = node ? node.path : 'workspace';
  menu.append(title);

  const add = (icon, label, fn, danger = false) => {
    const row = document.createElement('div');
    row.className = 'ctx-item' + (danger ? ' danger' : '');
    row.innerHTML = '<span class="cico">' + icon + '</span><span>' + label + '</span>';
    row.addEventListener('click', () => { hideCtx(); fn(); });
    menu.append(row);
  };
  const sep = () => {
    const d = document.createElement('div');
    d.className = 'ctx-sep';
    menu.append(d);
  };

  if (!node || node.type === 'dir') {
    const dir = node ? node.path : '';
    add('＋', 'Новый файл', () => createFile(dir));
    add('🗀', 'Новая папка', () => newFolder(dir));
    add('⌘', 'Открыть файл на ПК…', () => openFileBrowser(state.project));
    sep();
    if (node) add('✎', 'Переименовать', () => startRename(node.path));
    add('⟳', 'Обновить', () => refreshTree());
    if (!node) add('◈', 'Сменить проект…', () => openProjectMenu($('#btn-project')));
    if (node) add('⌫', 'Удалить', () => deletePath(node.path), true);
  } else {
    add('↵', 'Открыть', () => openFile(node.path));
    add('✎', 'Переименовать', () => startRename(node.path));
    add('⧉', 'Копировать путь', () => copyText(node.path));
    sep();
    add('⌫', 'Удалить', () => deletePath(node.path), true);
  }

  menu.classList.remove('hidden');
  const z = uiScale();
  const rect = menu.getBoundingClientRect();
  const left = Math.max(6, Math.min(e.clientX, window.innerWidth - rect.width - 8));
  const top = Math.max(6, Math.min(e.clientY, window.innerHeight - rect.height - 8));
  menu.style.left = left / z + 'px';
  menu.style.top = top / z + 'px';
}

/* ============================================================
   layout
   ============================================================ */
function setSidebarWidth(w) {
  state.sidebarW = Math.max(180, Math.min(520, w));
  document.documentElement.style.setProperty('--sidebar-w', state.sidebarW + 'px');
}

function setPanelHeight(h) {
  const maxH = (window.innerHeight * 0.72) / uiScale();
  state.panelH = Math.max(90, Math.min(maxH, h));
  document.documentElement.style.setProperty('--panel-h', state.panelH + 'px');
}

function setPanelVisible(visible) {
  $('#bottom-panel').classList.toggle('hidden', !visible);
  $('#panel-resizer').classList.toggle('hidden', !visible);
  saveSession();
}

function togglePanel(force) {
  const visible = typeof force === 'boolean' ? force : $('#bottom-panel').classList.contains('hidden');
  setPanelVisible(visible);
  if (visible) cm.refresh();
}

function toggleSidebar(force) {
  const sidebar = $('#sidebar');
  const show = typeof force === 'boolean' ? force : sidebar.classList.contains('hidden');
  sidebar.classList.toggle('hidden', !show);
  $('#sidebar-resizer').classList.toggle('hidden', !show);
  saveSession();
  requestAnimationFrame(() => cm.refresh());
}

function toggleRelative() {
  state.relativeNumbers = !state.relativeNumbers;
  cm.setOption('lineNumbers', state.relativeNumbers ? relativeLineNumbers() : true);
  saveSession();
  toast(state.relativeNumbers ? 'Относительные номера включены' : 'Абсолютные номера', 'info', 'Line numbers');
}

function toggleVim() {
  state.vim = !state.vim;
  cm.setOption('keyMap', state.vim ? 'vim' : 'default');
  setMode('normal');
  saveSession();
  toast(state.vim ? 'Vim keybindings включены' : 'Обычные keybindings', 'info', 'Keymap');
}

function initResizers() {
  const v = $('#sidebar-resizer');
  v.addEventListener('mousedown', (e) => {
    e.preventDefault();
    document.body.classList.add('resizing');
    const startX = e.clientX;
    const startW = state.sidebarW;
    const move = (ev) => setSidebarWidth(startW + (ev.clientX - startX) / uiScale());
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      document.body.classList.remove('resizing');
      cm.refresh();
      saveSession();
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });

  const h = $('#panel-resizer');
  h.addEventListener('mousedown', (e) => {
    e.preventDefault();
    document.body.classList.add('resizing-rows');
    const startY = e.clientY;
    const startH = state.panelH;
    const move = (ev) => setPanelHeight(startH + (startY - ev.clientY) / uiScale());
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      document.body.classList.remove('resizing-rows');
      cm.refresh();
      saveSession();
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });
}

/* ============================================================
   session
   ============================================================ */
function saveSession() {
  try {
    const data = {
      open: Array.from(state.buffers.keys()),
      active: state.active,
      expanded: Array.from(state.expanded),
      rel: state.relativeNumbers,
      vim: state.vim,
      sidebar: !$('#sidebar').classList.contains('hidden'),
      panel: !$('#bottom-panel').classList.contains('hidden'),
      sidebarW: state.sidebarW,
      panelH: state.panelH,
    };
    localStorage.setItem(SKEY, JSON.stringify(data));
  } catch { /* ignore */ }
}

async function restoreSession() {
  let s = null;
  try { s = JSON.parse(localStorage.getItem(SKEY) || 'null'); } catch { s = null; }

  if (!s) {
    for (const d of state.dirs) if (!d.includes('/')) state.expanded.add(d);
    return;
  }

  if (s.rel === false) state.relativeNumbers = false;
  if (s.vim === false) state.vim = false;
  applyEditorSettings();

  if (s.sidebarW) setSidebarWidth(Number(s.sidebarW) || 304);
  if (s.panelH) setPanelHeight(Number(s.panelH) || 238);
  if (s.sidebar === false) toggleSidebar(false);
  if (s.panel === false) setPanelVisible(false);

  (s.expanded || []).forEach((p) => state.expanded.add(p));
  state.expanded.add('');
  if (!(s.expanded || []).length) {
    for (const d of state.dirs) if (!d.includes('/')) state.expanded.add(d);
  }

  const openPaths = (s.open || []).filter((p) => state.files.includes(p) || isAbsPath(p));
  for (const p of openPaths) {
    if (state.buffers.has(p)) continue;
    try {
      const data = await api('/api/read?path=' + encodeURIComponent(p));
      state.buffers.set(p, makeBuffer(p, data.content));
    } catch { /* skip */ }
  }

  const openPathsOk = openPaths.filter((p) => state.buffers.has(p));
  const active = openPathsOk.includes(s.active) ? s.active : openPathsOk[openPathsOk.length - 1];
  if (active && state.buffers.has(active)) {
    await openFile(active);
  } else {
    renderBufferline();
    renderTree();
    showWelcome(true);
    updateStatus();
  }
}

function applyEditorSettings() {
  cm.setOption('keyMap', state.vim ? 'vim' : 'default');
  cm.setOption('lineNumbers', state.relativeNumbers ? relativeLineNumbers() : true);
  setMode('normal');
}

/* ============================================================
   wiring
   ============================================================ */
function setupTreeEvents() {
  $('#file-tree').addEventListener('contextmenu', (e) => {
    if (e.target === e.currentTarget) openCtx(e, null);
  });
  $('#side-root').addEventListener('contextmenu', (e) => openCtx(e, null));
  $('#side-root').addEventListener('click', () => {
    // collapse / expand every directory
    if (state.expanded.size > 1) state.expanded.clear();
    else for (const d of state.dirs) state.expanded.add(d);
    renderTree();
    saveSession();
  });
}

function setupUI() {
  // main buttons
  $('#btn-new-file').addEventListener('click', () => createFile(''));
  $('#btn-new-folder').addEventListener('click', () => newFolder(''));
  $('#btn-refresh').addEventListener('click', refreshTree);
  $('#btn-run').addEventListener('click', runCurrent);
  $('#btn-palette').addEventListener('click', () => openPalette('commands'));
  $('#btn-sidebar').addEventListener('click', () => toggleSidebar());
  $('#btn-panel-toggle').addEventListener('click', () => togglePanel());
  $('#btn-clear').addEventListener('click', clearTerminal);
  $('#btn-close-panel').addEventListener('click', () => setPanelVisible(false));

  $('#btn-open-any').addEventListener('click', () => openFileBrowser());
  $('#btn-open-side').addEventListener('click', () => openFileBrowser());
  $('#btn-project').addEventListener('click', (e) => openProjectMenu(e.currentTarget));
  $('#btn-branch').addEventListener('click', (e) => openBranchMenu(e.currentTarget));

  $$('.panel-tab').forEach((btn) => btn.addEventListener('click', () => showPanelTab(btn.dataset.panel)));

  // welcome / dashboard
  $('#welcome-open').addEventListener('click', () => openFileBrowser());
  $('#welcome-new-project').addEventListener('click', openProjectModal);
  $('#welcome-open-folder').addEventListener('click', () => openFolderBrowser());
  $$('#lang-strip .lang-pill').forEach((btn) => {
    btn.addEventListener('click', () => createFile('', '.' + btn.dataset.ext));
  });

  // project dialog
  $('#project-close').addEventListener('click', closeProjectModal);
  $('#project-cancel').addEventListener('click', closeProjectModal);
  $('#project-create-btn').addEventListener('click', createProject);
  $('#project-parent-browse').addEventListener('click', () => {
    showFileBrowser({
      mode: 'dir',
      startPath: $('#project-parent').value || (state.info && state.info.home) || '',
      title: 'Где создать проект',
      subtitle: 'выберите родительскую папку',
      onPick: (p) => { $('#project-parent').value = p; },
    });
  });
  $('#project-name-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); createProject(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeProjectModal(); }
  });
  $('#project-modal').addEventListener('mousedown', (e) => {
    if (e.target === e.currentTarget) closeProjectModal();
  });

  // palette
  $('#palette').addEventListener('mousedown', (e) => {
    if (e.target === e.currentTarget) closePalette();
  });
  $('#palette-input').addEventListener('input', (e) => {
    state.palette.query = e.target.value;
    state.palette.index = 0;
    renderPalette();
  });
  $('#palette-input').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); movePalette(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); movePalette(-1); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      executePaletteItem(state.palette.items[state.palette.index]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closePalette();
    }
  });

  // file browser
  $('#browser-close').addEventListener('click', closeBrowser);
  $('#browser-cancel').addEventListener('click', closeBrowser);
  $('#browser-pick').addEventListener('click', browserPick);
  $('#browser-up').addEventListener('click', () => {
    const b = state.browser;
    browserNavigate(b.parent || (b.cwd ? dirname(b.cwd) : '/'));
  });
  $('#browser-go').addEventListener('click', () => browserNavigate($('#browser-path').value.trim()));
  $('#browser-path').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); browserNavigate(e.target.value.trim()); }
    else if (e.key === 'Escape') { e.preventDefault(); closeBrowser(); }
  });
  $('#browser-filter').addEventListener('input', (e) => {
    state.browser.filter = e.target.value;
    state.browser.selected = null;
    renderBrowser();
  });
  $('#browser-filter').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); browserMove(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); browserMove(-1); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      const sel = state.browser.selected;
      if (sel && sel.type === 'dir') browserNavigate(sel.path);
      else browserPick();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeBrowser();
    }
  });
  $('#browser-hidden').addEventListener('click', () => {
    state.browser.showHidden = !state.browser.showHidden;
    $('#browser-hidden').classList.toggle('on', state.browser.showHidden);
    renderBrowser();
  });
  $('#browser').addEventListener('mousedown', (e) => {
    if (!e.target.closest('.browser-dialog')) closeBrowser();
  });

  // toolchain status
  $('#sl-compiler').addEventListener('click', () => {
    if (!state.info) return;
    const parts = [];
    if (state.info.gpp) parts.push('g++: ' + state.info.gpp);
    else parts.push('g++: не найден');
    if (state.info.rustc) parts.push('rustc: ' + state.info.rustc);
    else parts.push('rustc: не найден');
    if (state.info.node) parts.push('node: ' + state.info.node);
    else parts.push('node: не найден');
    if (state.info.csc) parts.push('C#: ' + state.info.csc);
    else if (state.info.dotnet) parts.push('dotnet: ' + state.info.dotnet);
    else parts.push('C#: не найден');
    if (state.info.git) parts.push('git: ' + state.info.git);
    toast(parts.join('\n'), state.info.gpp ? 'success' : 'warn', 'Toolchain');
  });

  // popup / context dismissal
  document.addEventListener('mousedown', (e) => {
    if (!e.target.closest('#ctx-menu')) hideCtx();
    if (!e.target.closest('#popup-menu') && !e.target.closest('.tb-chip')) closePopup();
  });
  window.addEventListener('resize', () => {
    closePopup();
    setPanelHeight(state.panelH);
    cm.refresh();
  });
  window.addEventListener('scroll', () => { hideCtx(); closePopup(); }, true);

  document.addEventListener('keydown', (e) => {
    const active = document.activeElement;
    const inPalette = active && active.closest && active.closest('#palette');
    const inBrowser = active && active.closest && active.closest('#browser');
    const inProject = active && active.closest && active.closest('#project-modal');
    const inSettings = active && active.closest && active.closest('#settings-modal');
    const inRename = active && active.classList && active.classList.contains('rename-input');
    const inPopup = active && active.closest && active.closest('#popup-menu');
    if (inRename) return;

    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();

    if (e.key === 'Escape') {
      if (inSettings) { e.preventDefault(); closeSettings(); return; }
      if (inBrowser) { e.preventDefault(); closeBrowser(); return; }
      if (inProject) { e.preventDefault(); closeProjectModal(); return; }
      if (inPopup) { e.preventDefault(); closePopup(); return; }
    }

    if (inPalette || inBrowser || inProject || inPopup || inSettings) return;

    if (mod && key === 's') { e.preventDefault(); saveBuffer(); }
    else if (e.key === 'F5') { e.preventDefault(); runCurrent(); }
    else if (mod && e.key === 'Enter') { e.preventDefault(); runCurrent(); }
    else if (mod && e.shiftKey && key === 'p') { e.preventDefault(); openPalette('commands'); }
    else if (mod && !e.shiftKey && key === 'p') { e.preventDefault(); openPalette('files'); }
    else if (mod && !e.shiftKey && key === 'o') { e.preventDefault(); openFileBrowser(); }
    else if (mod && !e.shiftKey && key === 'b') { e.preventDefault(); toggleSidebar(); }
    else if (mod && !e.shiftKey && key === 'j') { e.preventDefault(); togglePanel(); }
    else if (mod && !e.shiftKey && key === ',') { e.preventDefault(); openSettings(); }
    else if (e.key === 'F2' && state.active) { e.preventDefault(); startRename(state.active); }
  }, true);

  window.addEventListener('beforeunload', (e) => {
    const dirty = Array.from(state.buffers.values()).some((b) => b.dirty);
    if (dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

async function loadInfo() {
  try {
    state.info = await api('/api/info');
    applyProjects({ active: state.info.project, projects: state.info.projects });
    const pathEl = $('#tb-path');
    if (pathEl) pathEl.textContent = state.info.workspace;

    const el = $('#sl-compiler');
    if (el) {
      const tools = [];
      if (state.info.gpp) tools.push('C++');
      if (state.info.rustc) tools.push('Rust');
      if (state.info.node) tools.push('Node');
      if (state.info.dotnet || state.info.csc) tools.push('C#');
      if (tools.length) {
        el.textContent = tools.join(' · ');
        el.className = 'sl-item ok';
        el.title = 'g++: ' + (state.info.gpp || 'нет') +
          '\nrustc: ' + (state.info.rustc || 'нет') +
          '\nnode: ' + (state.info.node || 'нет') +
          '\nC#: ' + (state.info.csc || state.info.dotnet || 'нет') +
          '\ngit: ' + (state.info.git || 'нет');
      } else {
        el.textContent = 'no toolchain';
        el.className = 'sl-item bad';
        el.title = 'Компиляторы не найдены — см. README.md';
      }
    }
  } catch {
    state.info = null;
  }
}

/* ============================================================
   boot
   ============================================================ */
async function init() {
  loadSettings();
  applySettings();
  buildEditor();
  setupUI();
  setupSettings();
  setupTreeEvents();
  initResizers();
  applyEditorSettings();

  await loadInfo();
  await loadProjects();
  await refreshTree();
  await refreshGit();
  await restoreSession();

  if (!state.active) {
    showWelcome(true);
    renderBufferline();
    updateStatus();
  }

  setPanelVisible(!$('#bottom-panel').classList.contains('hidden'));
  setRunUI('idle');
  helloTerminal();
  startHeartbeat();
  updateSideCount();
  cm.refresh();
}

window.addEventListener('DOMContentLoaded', init);
