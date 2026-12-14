// Albireo Workspace client (/app.html): chat-first cloud coding agent — Fusion streaming, live steering,
// subagent trace, VM terminal, diffs + PRs, and a collapsible inspector that becomes a slide-over on phones.

const api = async (path, opts = {}) => {
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  return { ok: res.ok, status: res.status, data };
};

const esc = (s) => String(s || '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const relTime = (iso) => {
  if (!iso) return '';
  const diff = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
};
// Compact age for the Home feed: 2m, 3h, 2d, 1mo, 1y.
const shortAgo = (iso) => {
  if (!iso) return '';
  const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d`;
  if (s < 86400 * 365) return `${Math.floor(s / (86400 * 30))}mo`;
  return `${Math.floor(s / (86400 * 365))}y`;
};

// Pairs use the Fusion tier icons from /brand (lab logos are for single models only).
const tierIconHtml = (name) => {
  const el = document.querySelector(`[data-ws-tier-icons] [data-tier="${name}"]`);
  return el ? el.innerHTML.trim() : '';
};
const pairIconHtml = (pairId, leadModel) => {
  const key = String(pairId || '').replace(/^albireo\//, '').split('/')[0];
  return tierIconHtml(key.startsWith('sky') ? 'sky' : key) || modelIconHtml(leadModel, key);
};
const modelIconHtml = (id, name = '') => {
  const s = (id || '').toLowerCase();
  const img = (src, extra = '') => `<img class="lobe${extra ? ' ' + extra : ''}" src="${src}" alt="" aria-hidden="true">`;
  const mono = (ch) => `<span class="mono-ic" aria-hidden="true">${ch}</span>`;
  if (s.startsWith('anthropic/')) return img('assets/lobe/claude-color.svg');
  if (s.startsWith('openai/')) return img('assets/lobe/openai.svg');
  if (s.startsWith('google/gemini')) return img('assets/lobe/gemini-color.svg');
  if (s.startsWith('google/gemma')) return img('assets/lobe/gemma-color.svg');
  if (s.startsWith('qwen/')) return img('assets/lobe/qwen-color.svg');
  if (s.startsWith('z-ai/')) return img('assets/lobe/zai.svg');
  if (s.startsWith('deepseek/')) return img('assets/lobe/deepseek-color.svg');
  if (s.startsWith('minimax/')) return img('assets/lobe/minimax-color.svg');
  if (s.startsWith('nvidia/')) return img('assets/lobe/nvidia-color.svg');
  if (s.startsWith('thinkingmachines/')) return img('assets/lobe/thinkingmachines.png', 'lobe--img');
  if (s.startsWith('particle-ai/')) return img('assets/lobe/particle.png', 'lobe--img');
  if (s.startsWith('recursive/')) return img('assets/lobe/recursive.png', 'lobe--img');
  if (s.startsWith('stepfun/')) return mono('S');
  if (s.startsWith('inception/')) return mono('M');
  if (s.startsWith('laguna/')) return mono('L');
  if (s.startsWith('baidu/')) return mono('E');
  return mono((name || s || '?')[0].toUpperCase());
};

const CHEV_SVG = '<svg class="cselect__chev" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const CHECK_SVG = '<svg class="cselect__check" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 4.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const EFFORT_OPTIONS = [
  { value: 'low', label: 'Low', icon: '<svg class="cselect__bars" viewBox="0 0 18 18" aria-hidden="true"><rect x="2" y="11" width="3.5" height="5" rx="1"/><rect x="7.25" y="7" width="3.5" height="9" rx="1" opacity=".25"/><rect x="12.5" y="3" width="3.5" height="13" rx="1" opacity=".25"/></svg>' },
  { value: 'medium', label: 'Medium', icon: '<svg class="cselect__bars" viewBox="0 0 18 18" aria-hidden="true"><rect x="2" y="11" width="3.5" height="5" rx="1"/><rect x="7.25" y="7" width="3.5" height="9" rx="1"/><rect x="12.5" y="3" width="3.5" height="13" rx="1" opacity=".25"/></svg>' },
  { value: 'high', label: 'High', icon: '<svg class="cselect__bars" viewBox="0 0 18 18" aria-hidden="true"><rect x="2" y="11" width="3.5" height="5" rx="1"/><rect x="7.25" y="7" width="3.5" height="9" rx="1"/><rect x="12.5" y="3" width="3.5" height="13" rx="1"/></svg>' },
];

const openSelects = new Set();
const closeAllSelects = (except = null) => openSelects.forEach((c) => { if (c !== except) c.close(); });
document.addEventListener('click', (e) => { if (!e.target.closest('.cselect')) closeAllSelects(); });
// Phones: pickers open as a bottom sheet portalled to <body>, so no scrolling or clipping container can cut them off.
const sheetMQ = window.matchMedia('(max-width: 639px)');
sheetMQ.addEventListener?.('change', () => closeAllSelects());
const SELECT_TITLES = { pair: 'Model', homePair: 'Model', effort: 'Reasoning effort', homeEffort: 'Reasoning effort', policy: 'Subagents', policy2: 'Subagents', homePolicy: 'Subagents', web: 'Web search', homeWeb: 'Web search' };
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAllSelects(); });

function mountSelect(root, items, initialValue, onChange) {
  if (!root) return null;
  const name = root.dataset.cselect;
  const id = root.dataset.id || `cs-${name}`;
  const listId = `${id}-list`;
  const flatOptions = items.filter((it) => !it.group);
  let current = flatOptions.find((o) => o.value === initialValue) || flatOptions[0];
  let activeIdx = current ? flatOptions.indexOf(current) : 0;

  root.innerHTML = '';
  const input = document.createElement('input');
  input.type = 'hidden'; input.name = name; input.value = current ? current.value : '';

  const trigger = document.createElement('button');
  trigger.type = 'button'; trigger.id = id; trigger.className = 'cselect__trigger';
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-controls', listId);

  const trigIc = document.createElement('span'); trigIc.className = 'cselect__ic'; trigIc.setAttribute('aria-hidden', 'true');
  const trigVal = document.createElement('span'); trigVal.className = 'cselect__val';
  const trigLabel = document.createElement('span'); trigLabel.className = 'cselect__label';
  const trigMeta = document.createElement('span'); trigMeta.className = 'cselect__meta';
  trigVal.append(trigLabel, trigMeta);
  trigger.append(trigIc, trigVal);
  trigger.insertAdjacentHTML('beforeend', CHEV_SVG);

  const menu = document.createElement('ul');
  menu.id = listId; menu.className = 'cselect__menu'; menu.setAttribute('role', 'listbox'); menu.tabIndex = -1; menu.hidden = true;

  const optEls = [];
  items.forEach((it) => {
    if (it.group) {
      const g = document.createElement('li'); g.className = 'cselect__group'; g.setAttribute('role', 'presentation'); g.textContent = it.group;
      menu.append(g); return;
    }
    const li = document.createElement('li');
    li.className = 'cselect__opt'; li.setAttribute('role', 'option'); li.dataset.value = it.value;
    const ic = document.createElement('span'); ic.className = 'cselect__ic'; ic.setAttribute('aria-hidden', 'true'); ic.innerHTML = it.icon || '';
    const txt = document.createElement('span'); txt.className = 'cselect__val';
    const lbl = document.createElement('span'); lbl.className = 'cselect__label'; lbl.textContent = it.label;
    txt.append(lbl);
    if (it.meta) { const m = document.createElement('span'); m.className = 'cselect__meta'; m.textContent = it.meta; txt.append(m); }
    li.append(ic, txt);
    li.insertAdjacentHTML('beforeend', CHECK_SVG);
    const idx = optEls.length;
    li.addEventListener('mouseenter', () => setActive(idx));
    li.addEventListener('click', (e) => { e.stopPropagation(); select(it.value, true); ctrl.close(); trigger.focus(); });
    optEls.push(li);
    menu.append(li);
  });

  root.append(input, trigger, menu);
  const title = SELECT_TITLES[name] || 'Choose';
  let sheet = null;
  const openSheet = () => {
    sheet = document.createElement('div');
    sheet.className = 'cselect cselect--dark cselect-sheet';
    const panel = document.createElement('div');
    panel.className = 'cselect-sheet__panel';
    panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-label', title);
    const head = document.createElement('div'); head.className = 'cselect-sheet__head';
    head.innerHTML = `<span class="cselect-sheet__grip" aria-hidden="true"></span><span class="cselect-sheet__title"></span>`;
    head.querySelector('.cselect-sheet__title').textContent = title;
    panel.append(head, menu);
    sheet.append(panel);
    sheet.addEventListener('click', (e) => { if (e.target === sheet) { e.stopPropagation(); ctrl.close(); } });
    document.body.append(sheet);
    document.documentElement.classList.add('has-cselect-sheet');
  };
  const closeSheet = () => {
    if (!sheet) return;
    root.append(menu);
    sheet.remove(); sheet = null;
    document.documentElement.classList.remove('has-cselect-sheet');
  };

  const syncTrigger = () => {
    if (!current) return;
    input.value = current.value;
    trigIc.innerHTML = current.icon || '';
    trigLabel.textContent = current.label;
    trigMeta.textContent = current.meta || '';
    trigMeta.hidden = !current.meta;
    trigger.setAttribute('aria-label', `${title}: ${current.label}`);
    trigger.title = `${title}: ${current.label}`;
    optEls.forEach((el, i) => el.setAttribute('aria-selected', String(flatOptions[i].value === current.value)));
  };
  const setActive = (idx) => {
    if (!optEls.length) return;
    activeIdx = (idx + optEls.length) % optEls.length;
    optEls.forEach((el, i) => el.classList.toggle('is-active', i === activeIdx));
    optEls[activeIdx].scrollIntoView({ block: 'nearest' });
  };
  const select = (val, fire = false) => {
    const next = flatOptions.find((o) => o.value === val);
    if (!next) return;
    const changed = !current || current.value !== next.value;
    current = next; activeIdx = flatOptions.indexOf(next);
    syncTrigger();
    if (fire && changed && onChange) onChange(current.value);
  };
  const ctrl = {
    get value() { return input.value; },
    set value(v) { select(v, false); },
    open() {
      closeAllSelects(ctrl);
      if (sheetMQ.matches) openSheet();
      else {
        const rect = trigger.getBoundingClientRect();
        root.classList.toggle('cselect--up', (window.innerHeight - rect.bottom) < 260 && rect.top > 200);
      }
      root.classList.add('is-open'); menu.hidden = false; trigger.setAttribute('aria-expanded', 'true');
      openSelects.add(ctrl); setActive(current ? flatOptions.indexOf(current) : 0);
    },
    close() {
      if (!root.classList.contains('is-open')) return;
      root.classList.remove('is-open', 'cselect--up'); menu.hidden = true; trigger.setAttribute('aria-expanded', 'false');
      closeSheet();
      openSelects.delete(ctrl);
    },
    toggle() { root.classList.contains('is-open') ? ctrl.close() : ctrl.open(); },
  };
  trigger.addEventListener('click', (e) => { e.stopPropagation(); ctrl.toggle(); });
  trigger.addEventListener('keydown', (e) => {
    const isOpen = root.classList.contains('is-open');
    if (e.key === 'ArrowDown') { e.preventDefault(); isOpen ? setActive(activeIdx + 1) : ctrl.open(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); isOpen ? setActive(activeIdx - 1) : ctrl.open(); }
    else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (isOpen && flatOptions[activeIdx]) { select(flatOptions[activeIdx].value, true); ctrl.close(); }
      else ctrl.open();
    } else if (e.key === 'Escape' && isOpen) { e.preventDefault(); ctrl.close(); }
  });
  syncTrigger();
  return ctrl;
}

/* ---------- Markdown renderer ---------- */
function renderMarkdown(text) {
  const blocks = [];
  const raw = String(text || '');
  const parts = raw.split(/(```[\s\S]*?```)/g);
  for (const part of parts) {
    if (part.startsWith('```') && part.endsWith('```')) {
      const inner = part.slice(3, -3).replace(/^[a-z0-9_-]*\n/i, '');
      blocks.push(`<pre class="ide-code"><code>${esc(inner)}</code></pre>`);
    } else if (part.trim()) {
      const lines = part.split('\n');
      let inList = false;
      let html = '';
      for (const line of lines) {
        const trimmed = line.trim();
        const fmt = (s) => esc(s)
          .replace(/`([^`]+)`/g, '<code>$1</code>')
          .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, t, u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${t}</a>`)
          .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
        const listTag = /^[-*]\s+/.test(trimmed) ? 'ul' : /^\d+[.)]\s+/.test(trimmed) ? 'ol' : null;
        if (listTag) {
          if (inList && inList !== listTag) { html += `</${inList}>`; inList = false; }
          if (!inList) { html += `<${listTag}>`; inList = listTag; }
          html += `<li>${fmt(trimmed.replace(/^([-*]|\d+[.)])\s+/, ''))}</li>`;
        } else {
          if (inList) { html += `</${inList}>`; inList = false; }
          const h = trimmed.match(/^(#{1,4})\s+(.*)$/);
          if (h) html += `<h${Math.min(4, h[1].length + 2)} class="ide-md-h">${fmt(h[2])}</h${Math.min(4, h[1].length + 2)}>`;
          else if (trimmed) html += `<p>${fmt(line)}</p>`;
        }
      }
      if (inList) html += `</${inList}>`;
      blocks.push(html);
    }
  }
  return blocks.join('');
}

/* ---------- Diff helper ---------- */
function lineDiff(before, after) {
  const a = before ? before.split('\n') : [];
  const b = after ? after.split('\n') : [];
  const out = [];
  let i = 0; let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push({ t: ' ', s: a[i] }); i++; j++;
    } else if (j < b.length && (i >= a.length || (a.indexOf(b[j], i) === -1 && b.indexOf(a[i], j) !== -1))) {
      out.push({ t: '+', s: b[j] }); j++;
    } else if (i < a.length && (j >= b.length || b.indexOf(a[i], j) === -1)) {
      out.push({ t: '-', s: a[i] }); i++;
    } else {
      out.push({ t: '-', s: a[i] });
      out.push({ t: '+', s: b[j] });
      i++; j++;
    }
  }
  return out;
}

function fileDiffCount(f) {
  if (f.content === f.originalContent) return null;
  const d = lineDiff(f.originalContent, f.content);
  let added = 0; let removed = 0;
  for (const x of d) { if (x.t === '+') added++; else if (x.t === '-') removed++; }
  return { added, removed };
}


const POLICY_OPTIONS = [
  { value: 'auto', label: 'Auto', meta: 'subagents when useful', icon: '<svg class="cselect__svg" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="3.8" r="1.8"/><circle cx="3.8" cy="12.2" r="1.8"/><circle cx="12.2" cy="12.2" r="1.8"/><path d="M8 5.6v2.6M8 8.2 4.6 10.6M8 8.2l3.4 2.4"/></svg>' },
  { value: 'single', label: 'Single', meta: 'one agent, no subagents', icon: '<svg class="cselect__svg" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="2.6"/></svg>' },
  { value: 'parallel', label: 'Parallel', meta: 'fan out to subagents', icon: '<svg class="cselect__svg" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4h10M3 8h10M3 12h10"/></svg>' },
];

const GLOBE_SVG = '<svg class="cselect__svg" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.6"/><path d="M2.4 8h11.2M8 2.4c1.6 1.6 2.4 3.5 2.4 5.6S9.6 12 8 13.6M8 2.4C6.4 4 5.6 5.9 5.6 8s.8 4 2.4 5.6"/></svg>';
const GLOBE_OFF_SVG = '<svg class="cselect__svg" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.6" opacity=".45"/><path d="M2.4 8h11.2" opacity=".45"/><path d="M3 3l10 10"/></svg>';
const WEB_OPTIONS = [
  { value: 'auto', label: 'Auto search', meta: 'searches when it helps', icon: GLOBE_SVG },
  { value: 'always', label: 'Always search', meta: 'every answer grounded on the web', icon: GLOBE_SVG },
  { value: 'off', label: 'Search off', meta: 'model knowledge only', icon: GLOBE_OFF_SVG },
];
const WEB_LABEL = { auto: 'Auto search', always: 'Always search', off: 'Search off' };
const KIND_ICON = {
  chat: '<svg class="ide-kind" viewBox="0 0 16 16" aria-label="Chat" role="img"><path d="M3 4.2A1.7 1.7 0 0 1 4.7 2.5h6.6A1.7 1.7 0 0 1 13 4.2v4.6a1.7 1.7 0 0 1-1.7 1.7H7.2L4.4 13v-2.5A1.7 1.7 0 0 1 3 8.8z"/></svg>',
  code: '<svg class="ide-kind" viewBox="0 0 16 16" aria-label="Code" role="img"><path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5"/></svg>',
};
const isChatTask = (t) => t?.mode === 'chat';
const isChat = () => isChatTask(state.activeTask);
const WEB_TOOLS = new Set(['web_search', 'web_fetch']);

const RUNTIME_LABEL = { virtual: 'Instant Sandbox', e2b: 'E2B microVM', daytona: 'Daytona', orbit: 'Orbit VM', auto: 'Auto' };
const ACTIVE_SUB = new Set(['queued', 'running', 'paused']);

/* ---------- State & DOM ---------- */
const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};
const state = {
  user: null,
  tasks: [],
  activeTask: null,
  files: [],          // instant sandbox: full rows with content
  tree: null,         // VM: list of paths (lazy)
  messages: [],
  stats: null,
  subagents: [],
  runtime: null,      // RuntimeInfo from the last run / runtime event
  predicted: null,    // { preference, kind, presence }
  changes: null,      // GET /changes payload
  activeFilePath: null,
  viewer: { path: null, content: '', editing: false },
  activeTab: 'diff',
  fileFilter: '',
  running: false,
  live: null,         // { step, role, model, reason, effort, text, reasoning }
  liveEl: null,
  termRunning: null,  // { command, role, subagentId }
  paused: null,       // { reason, spentUsd, capUsd }
  abortCtrl: null,
  lastSeq: 0,
  durable: false,
  runtimes: {},
  pairCtrl: null, effortCtrl: null, policyCtrl: null, policyCtrl2: null,
  homePairCtrl: null, homeEffortCtrl: null, homePolicyCtrl: null,
  webCtrl: null, homeWebCtrl: null,
  homeMode: 'code',
  searching: null,    // chat: queries of the web search in flight
  homeTemplate: 'web',
  providers: {},
  ghRepos: null,
  openAgents: new Set(),
  pollTimer: null,
  runToken: 0,        // bumped on session switch / new run; stale stream handlers check it and bail
  runningByTask: {},  // taskId -> locally-known running (recomputed per task on select)
  threadIn: null,     // persistent .ide-thread__in host for incremental rendering
  threadForTask: null,
  doneRefresh: null,  // pending refetch after a slim `done` event
};

const gate = $('[data-ws-gate]');
const appEl = $('[data-ws-app]');
const sideEl = $('[data-ws-side]');
const rightEl = $('[data-ws-right]');
const rightScrim = $('[data-ws-right-scrim]');
const homeEl = $('[data-ws-home]');
const sessionEl = $('[data-ws-session]');
const tasksUl = $('[data-ws-tasks]');
const filesUl = $('[data-ws-files]');
const threadEl = $('[data-ws-thread]');
const promptEl = $('#ws-prompt');
const homePromptEl = $('#ws-home-prompt');
const sendBtn = $('[data-ws-send]');
const errEl = $('[data-ws-err]');
const edPath = $('[data-ed-path]');
const edText = $('[data-ed-text]');
const edGutter = $('[data-ed-gutter]');
const edEdit = $('[data-ed-edit]');
const edCancel = $('[data-ed-cancel]');
const edSave = $('[data-ed-save]');
const edDel = $('[data-ed-del]');
const edStatus = $('[data-ed-status]');
const diffEl = $('[data-ws-diff]');
const diffCountEl = $('[data-diff-count]');
const agentsEl = $('[data-ws-agents]');
const agentsCountEl = $('[data-agents-count]');
const termEl = $('[data-ws-term]');
const previewIframe = $('[data-ws-preview]');
const steerBar = $('[data-ws-steer]');
const spendBar = $('[data-ws-spendbar]');
const modal = $('[data-ws-modal]');
const modalForm = $('[data-ws-modal-form]');
const modalErr = $('[data-ws-modal-err]');
const envModal = $('[data-ws-env-modal]');
const envStatusEl = $('[data-ws-env-status]');
const palette = $('[data-ws-palette]');

const taskUrl = (sub = '') => `/api/workspace/tasks/${state.activeTask.id}${sub ? `/${sub}` : ''}`;
const parseMeta = (m) => { try { return m.metaJson ? JSON.parse(m.metaJson) : {}; } catch { return {}; } };
const shortModel = (id) => String(id || '').split('/').pop() || '';
const money = (n, d = 4) => `$${(Number(n) || 0).toFixed(d)}`;
const isMobile = () => window.matchMedia('(max-width: 1023px)').matches;
const shortPair = (id) => String(id || '').replace(/^albireo\//, '');
const shortRepo = (r) => String(r || '').replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '');
const stat = (dc) => (dc ? `<em class="ide-diffstat"><b>+${dc.added}</b>${dc.removed ? ` <s>−${dc.removed}</s>` : ''}</em>` : '');

function showError(msg) {
  errEl.hidden = !msg;
  errEl.textContent = msg || '';
}

function runtimeKind() {
  return state.runtime?.kind || state.activeTask?.runtimeKind || state.predicted?.kind || 'virtual';
}
function hasShell() {
  if (state.runtime?.capabilities) return Boolean(state.runtime.capabilities.shell);
  return runtimeKind() !== 'virtual';
}
const isVirtual = () => runtimeKind() === 'virtual';

/* ---------- Layout: views, drawer, inspector ---------- */
function setView(mode) {
  const isHome = mode === 'home';
  homeEl.hidden = !isHome;
  sessionEl.hidden = isHome;
  appEl.dataset.view = isHome ? 'home' : 'session';
  syncMode();
  if (isHome) {
    stopPolling();
    state.activeTask = null;
    $('[data-ws-crumb]').textContent = 'New session';
    $('[data-ws-repo]').hidden = true;
    setInspector(false);
    renderTasks();
    syncRuntimeChip();
    syncStatPill();
    // Phones: do not pop the keyboard over the feed on every visit to Home.
    if (!window.matchMedia('(pointer: coarse)').matches) homePromptEl?.focus();
  }
}

/* ---------- Chat vs Code mode ---------- */
// One attribute drives which controls show: [data-chat-only] / [data-code-only] in site.css.
function syncMode() {
  const onHome = appEl.dataset.view === 'home' || !state.activeTask;
  const mode = onHome ? state.homeMode : (isChat() ? 'chat' : 'code');
  appEl.dataset.mode = mode;
  $$('[data-home-mode]').forEach((b) => {
    const on = b.dataset.homeMode === state.homeMode;
    b.setAttribute('aria-checked', String(on));
    b.classList.toggle('is-on', on);
  });
  if (homePromptEl) homePromptEl.placeholder = state.homeMode === 'chat' ? PLACEHOLDER.chat : PLACEHOLDER.home;
  if (!state.running) promptEl.placeholder = mode === 'chat' ? PLACEHOLDER.chat : PLACEHOLDER.dock;
  const send = $('[data-ws-home-send]');
  if (send) { send.title = state.homeMode === 'chat' ? 'Send (⌘↵)' : 'Start session (⌘↵)'; send.setAttribute('aria-label', state.homeMode === 'chat' ? 'Send' : 'Start session'); }
  if (mode === 'chat' && state.activeTab !== 'telemetry') { state.activeTab = 'telemetry'; $$('[data-ws-pane]').forEach((p) => { p.hidden = p.dataset.wsPane !== 'telemetry'; }); $$('[data-ws-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.wsTab === 'telemetry'))); }
}
function setHomeMode(mode) {
  state.homeMode = mode === 'chat' ? 'chat' : 'code';
  store.set('ws.homeMode', state.homeMode);
  syncMode();
  if (!window.matchMedia('(pointer: coarse)').matches) homePromptEl?.focus();
}
$$('[data-home-mode]').forEach((b) => b.addEventListener('click', () => setHomeMode(b.dataset.homeMode)));
$('[data-ws-modeseg]')?.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  e.preventDefault();
  setHomeMode(state.homeMode === 'chat' ? 'code' : 'chat');
  $(`[data-home-mode="${state.homeMode}"]`)?.focus();
});

function setInspector(open) {
  rightEl.classList.toggle('is-collapsed', !open);
  $$('[data-ws-toggle-right]').forEach((b) => {
    b.setAttribute('aria-expanded', String(open));
    b.classList.toggle('is-on', open);
  });
  if (rightScrim) rightScrim.hidden = !(open && isMobile());
  document.body.classList.toggle('ide-lock', open && isMobile());
  if (open) refreshTab(state.activeTab);
}
const inspectorOpen = () => !rightEl.classList.contains('is-collapsed');

function setTab(name, open = true) {
  state.activeTab = name;
  $$('[data-ws-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.wsTab === name)));
  $$('[data-ws-pane]').forEach((p) => { p.hidden = p.dataset.wsPane !== name; });
  if (open && !inspectorOpen()) setInspector(true);
  else refreshTab(name);
}
function refreshTab(name) {
  if (!state.activeTask || !inspectorOpen()) return;
  if (isChat() && name !== 'telemetry') { setTab('telemetry'); return; }
  if (name === 'diff') loadChanges();
  else if (name === 'agents') renderAgents();
  else if (name === 'terminal') renderTerminal();
  else if (name === 'files') loadTree();
  else if (name === 'preview') renderPreview();
  else if (name === 'telemetry') renderStats();
}
$$('[data-ws-tab]').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.wsTab)));
$$('[data-ws-open-tab]').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.wsOpenTab)));
$$('[data-ws-toggle-right]').forEach((b) => b.addEventListener('click', () => { setDrawer(false); setInspector(!inspectorOpen()); }));
$('[data-ws-close-right]')?.addEventListener('click', () => setInspector(false));
rightScrim?.addEventListener('click', () => setInspector(false));

// Tab keyboard navigation (←/→ between tabs)
$('.ide-right__tabs')?.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
  const tabs = [...$$('[data-ws-tab]')];
  const i = tabs.findIndex((t) => t.dataset.wsTab === state.activeTab);
  const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
  e.preventDefault();
  setTab(next.dataset.wsTab);
  next.focus();
});

// Resizable inspector (desktop): drag or arrow keys on the handle; width remembered per browser.
(() => {
  const handle = $('[data-ws-resizer]');
  if (!handle) return;
  const apply = (w) => {
    const max = Math.max(380, Math.min(window.innerWidth * 0.7, window.innerWidth - 420));
    const px = Math.round(Math.min(max, Math.max(340, w)));
    rightEl.style.setProperty('--ide-right-w', `${px}px`);
    return px;
  };
  const saved = Number(store.get('ws.inspectorWidth'));
  if (saved) apply(saved);
  let startX = 0; let startW = 0;
  const move = (e) => apply(startW + (startX - e.clientX));
  const up = () => {
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', up);
    document.body.classList.remove('ide-resizing');
    store.set('ws.inspectorWidth', String(rightEl.getBoundingClientRect().width));
  };
  handle.addEventListener('pointerdown', (e) => {
    if (isMobile()) return;
    e.preventDefault();
    startX = e.clientX; startW = rightEl.getBoundingClientRect().width;
    document.body.classList.add('ide-resizing');
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
  });
  handle.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const w = apply(rightEl.getBoundingClientRect().width + (e.key === 'ArrowLeft' ? 32 : -32));
    store.set('ws.inspectorWidth', String(w));
  });
})();

$('[data-ws-toggle-side]')?.addEventListener('click', (e) => {
  const collapsed = sideEl.classList.toggle('is-collapsed');
  e.currentTarget.classList.toggle('is-on', !collapsed);
});
$$('[data-ws-go-home], [data-ws-new]').forEach((b) => b.addEventListener('click', () => setDrawer(false)));
$$('[data-ws-go-home]').forEach((b) => b.addEventListener('click', () => setView('home')));

// Phone layout: sessions are an off-canvas drawer, the inspector a slide-over sheet.
function setDrawer(open) {
  const scrimEl = $('[data-ws-scrim]');
  const on = open && isMobile();
  sideEl.classList.toggle('is-open', on);
  if (scrimEl) scrimEl.hidden = !on;
  $('[data-ws-menu]')?.setAttribute('aria-expanded', String(on));
  document.body.classList.toggle('ide-lock', on);
}
$('[data-ws-menu]')?.addEventListener('click', () => setDrawer(!sideEl.classList.contains('is-open')));
$('[data-ws-scrim]')?.addEventListener('click', () => setDrawer(false));
window.matchMedia('(max-width: 1023px)').addEventListener('change', (e) => {
  if (!e.matches) setDrawer(false);
  if (rightScrim) rightScrim.hidden = !(e.matches && inspectorOpen());
});

/* ---------- Sessions list ---------- */
const taskDotCls = (t) => {
  const running = (state.running && state.activeTask?.id === t.id) || t.status === 'running';
  return running ? 'ide-dot ide-dot--run' : t.status === 'paused' ? 'ide-dot ide-dot--lead' : 'ide-dot';
};

// Home feed (Cursor-style "Recent"): status dot, title, repo/pair + diff stats, compact age.
function renderFeed() {
  const ul = $('[data-ws-feed]');
  const wrap = $('[data-ws-feed-wrap]');
  if (!ul || !wrap) return;
  homeEl.classList.toggle('has-sessions', state.tasks.length > 0);
  wrap.hidden = !state.tasks.length;
  ul.innerHTML = '';
  state.tasks.slice(0, 30).forEach((t) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ide-feed__row';
    const ds = t.diffStat || t.diff || (typeof t.added === 'number' ? { added: t.added, removed: t.removed || 0 } : null);
    const stats = ds && (ds.added || ds.removed)
      ? `<span class="ide-feed__add">+${Number(ds.added) || 0}</span><span class="ide-feed__del">-${Number(ds.removed) || 0}</span>`
      : '';
    const chat = isChatTask(t);
    const rt = !chat && t.runtimeKind && t.runtimeKind !== 'virtual' ? RUNTIME_LABEL[t.runtimeKind] || t.runtimeKind : '';
    const where = t.repo ? shortRepo(t.repo) : [shortPair(t.pair), chat ? 'Chat' : rt].filter(Boolean).join(' · ');
    btn.innerHTML = `
      <span class="${taskDotCls(t)}" aria-hidden="true"></span>
      <span class="ide-feed__main">
        <b>${KIND_ICON[chat ? 'chat' : 'code']}<span>${esc(t.title || 'Untitled session')}</span></b>
        ${stats || where ? `<em>${stats}${where ? `<span>${esc(where)}</span>` : ''}</em>` : ''}
      </span>
      <time datetime="${esc(t.updatedAt || '')}" title="${esc(relTime(t.updatedAt))}">${esc(shortAgo(t.updatedAt))}</time>`;
    btn.addEventListener('click', () => selectTask(t.id));
    li.append(btn);
    ul.append(li);
  });
}

function renderTasks() {
  renderFeed();
  tasksUl.innerHTML = '';
  if (!state.tasks.length) {
    tasksUl.innerHTML = '<li class="ide-sessions__empty">No sessions yet</li>';
    return;
  }
  state.tasks.forEach((t) => {
    const li = document.createElement('li');
    li.className = 'ide-sess' + (state.activeTask?.id === t.id ? ' is-on' : '');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ide-sess__btn';
    const dotCls = taskDotCls(t);
    const chat = isChatTask(t);
    const rt = chat ? ' · chat' : t.runtimeKind && t.runtimeKind !== 'virtual' ? ` · ${RUNTIME_LABEL[t.runtimeKind] || t.runtimeKind}` : '';
    btn.innerHTML = `
      <span class="${dotCls}"></span>
      <span class="ide-sess__info">
        <b>${KIND_ICON[chat ? 'chat' : 'code']}<span>${esc(t.title)}</span></b>
        <em>${esc(relTime(t.updatedAt))} · ${esc(String(t.pair || '').replace('albireo/', ''))}${esc(rt)}</em>
      </span>`;
    btn.addEventListener('click', () => selectTask(t.id));
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'ide-sess__del';
    del.title = 'Delete session';
    del.setAttribute('aria-label', `Delete session ${t.title}`);
    del.textContent = '×';
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete session "${t.title}"?`)) return;
      await api(`/api/workspace/tasks/${t.id}`, { method: 'DELETE' });
      state.tasks = state.tasks.filter((x) => x.id !== t.id);
      if (state.activeTask?.id === t.id) {
        if (state.tasks.length) await selectTask(state.tasks[0].id);
        else setView('home');
      } else renderTasks();
    });
    li.append(btn, del);
    tasksUl.append(li);
  });
}

function mergeTask(t) {
  if (!t) return;
  state.activeTask = { ...(state.activeTask || {}), ...t };
  const idx = state.tasks.findIndex((x) => x.id === t.id);
  if (idx >= 0) state.tasks[idx] = { ...state.tasks[idx], ...t };
  syncSessionControls();
}

/* ---------- Files: tree + read-only viewer with Quick Edit ---------- */
function filePaths() {
  if (isVirtual()) return state.files.map((f) => f.path);
  return state.tree || [];
}
function changedMap() {
  const m = new Map();
  if (state.changes?.files) state.changes.files.forEach((f) => m.set(f.path, f));
  else state.files.forEach((f) => { const dc = fileDiffCount(f); if (dc) m.set(f.path, { ...dc, status: f.originalContent === '' ? 'added' : 'modified' }); });
  return m;
}

async function loadTree(force = false) {
  if (!state.activeTask) return;
  if (!isVirtual() && (force || !state.tree)) {
    filesUl.innerHTML = '<li class="ide-sessions__empty">Loading files…</li>';
    const r = await api(taskUrl('tree'));
    if (r.ok) {
      state.tree = r.data.files || [];
      if (r.data.runtime) setRuntime(r.data.runtime);
    } else {
      state.tree = [];
      filesUl.innerHTML = `<li class="ide-sessions__empty">${esc(r.data?.message || 'Could not list files.')}</li>`;
      return;
    }
  }
  renderFiles();
}

function renderFiles() {
  filesUl.innerHTML = '';
  const q = state.fileFilter.trim().toLowerCase();
  const changed = changedMap();
  const paths = filePaths().filter((p) => !q || p.toLowerCase().includes(q));
  if (!paths.length) {
    filesUl.innerHTML = `<li class="ide-sessions__empty">${q ? 'No matching files' : 'No files yet'}</li>`;
  }
  paths.slice(0, 1500).forEach((p) => {
    const li = document.createElement('li');
    li.className = 'ide-file' + (state.activeFilePath === p ? ' is-on' : '');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ide-file__btn';
    btn.innerHTML = `<svg class="ide-file__ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2h5l3 3v9H4V2z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg><span class="ide-file__name">${esc(p)}</span>${stat(changed.get(p))}`;
    btn.addEventListener('click', () => openFile(p));
    li.append(btn);
    filesUl.append(li);
  });
  syncDiffCount();
}
$('[data-file-filter]')?.addEventListener('input', (e) => { state.fileFilter = e.target.value || ''; renderFiles(); });

function updateGutter() {
  const n = Math.max(1, (edText.value || '').split('\n').length);
  edGutter.textContent = Array.from({ length: Math.min(n, 20000) }, (_, i) => i + 1).join('\n');
}
edText.addEventListener('scroll', () => { edGutter.scrollTop = edText.scrollTop; });

function setEditing(on) {
  state.viewer.editing = on;
  edText.readOnly = !on;
  edEdit.hidden = on;
  edCancel.hidden = !on;
  edSave.hidden = !on;
  edText.classList.toggle('is-editing', on);
  if (on) { edText.focus(); edStatus.textContent = 'Editing'; }
}

async function openFile(path, switchTab = true) {
  if (state.viewer.editing && state.viewer.dirty && !confirm('Discard unsaved edits?')) return;
  state.activeFilePath = path || null;
  state.viewer = { path: path || null, content: '', editing: false, dirty: false };
  setEditing(false);
  edPath.textContent = path || 'Select a file';
  edStatus.textContent = '';
  edEdit.disabled = !path;
  edDel.disabled = !path;
  edText.value = '';
  if (path) {
    if (isVirtual()) {
      state.viewer.content = state.files.find((f) => f.path === path)?.content ?? '';
    } else {
      edStatus.textContent = 'Loading…';
      const r = await api(`${taskUrl('file')}?path=${encodeURIComponent(path)}`);
      if (state.activeFilePath !== path) return;
      state.viewer.content = r.ok ? r.data.content : '';
      edStatus.textContent = r.ok ? '' : (r.data?.message || 'Could not open file');
    }
    edText.value = state.viewer.content;
  }
  updateGutter();
  renderFiles();
  if (switchTab && state.activeTab !== 'files') setTab('files');
}

edEdit.addEventListener('click', () => setEditing(true));
edCancel.addEventListener('click', () => { edText.value = state.viewer.content; state.viewer.dirty = false; setEditing(false); edStatus.textContent = ''; updateGutter(); });
edText.addEventListener('input', () => { state.viewer.dirty = true; edStatus.textContent = 'Unsaved'; updateGutter(); });
edText.addEventListener('keydown', (e) => {
  if (!state.viewer.editing) return;
  if (e.key === 'Tab') {
    e.preventDefault();
    const s = edText.selectionStart; const end = edText.selectionEnd;
    edText.value = edText.value.slice(0, s) + '  ' + edText.value.slice(end);
    edText.selectionStart = edText.selectionEnd = s + 2;
    state.viewer.dirty = true; edStatus.textContent = 'Unsaved'; updateGutter();
  } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
    e.preventDefault(); saveActiveFile();
  } else if (e.key === 'Escape') {
    e.stopPropagation(); edCancel.click();
  }
});

async function saveActiveFile() {
  if (!state.activeTask || !state.activeFilePath) return;
  edSave.disabled = true; edStatus.textContent = 'Saving…';
  const content = edText.value;
  const r = isVirtual()
    ? await api(taskUrl('files'), { method: 'PUT', body: { path: state.activeFilePath, content } })
    : await api(taskUrl('file'), { method: 'PUT', body: { path: state.activeFilePath, content } });
  edSave.disabled = false;
  if (!r.ok) { edStatus.textContent = r.data?.message || 'Save failed'; return; }
  if (r.data?.files) state.files = r.data.files;
  state.viewer.content = content;
  state.viewer.dirty = false;
  setEditing(false);
  edStatus.textContent = 'Saved';
  state.changes = null;
  renderFiles();
  if (state.activeTab === 'preview') renderPreview();
}
edSave.addEventListener('click', saveActiveFile);

edDel.addEventListener('click', async () => {
  if (!state.activeTask || !state.activeFilePath) return;
  if (!confirm(`Delete ${state.activeFilePath}?`)) return;
  if (!isVirtual()) { edStatus.textContent = 'Ask the agent to delete files in a VM, or use the Terminal.'; return; }
  const r = await api(`${taskUrl('files')}?path=${encodeURIComponent(state.activeFilePath)}`, { method: 'DELETE' });
  if (r.ok && r.data?.files) {
    state.files = r.data.files;
    state.changes = null;
    openFile(state.files[0]?.path || null, false);
  }
});

$$('[data-ws-newfile]').forEach((btn) => btn.addEventListener('click', async () => {
  if (!state.activeTask) return;
  const p = prompt('New file path (e.g. src/utils.ts or styles.css):');
  if (!p || !p.trim()) return;
  const path = p.trim().replace(/^\/+/, '');
  const r = isVirtual()
    ? await api(taskUrl('files'), { method: 'PUT', body: { path, content: '' } })
    : await api(taskUrl('file'), { method: 'PUT', body: { path, content: '' } });
  if (!r.ok) { showError(r.data?.message || 'Could not create the file.'); return; }
  if (r.data?.files) state.files = r.data.files;
  if (state.tree && !state.tree.includes(path)) state.tree = [...state.tree, path].sort();
  await openFile(path, true);
  setEditing(true);
}));

/* ---------- Changes: diff cards, per-file revert, push / PR ---------- */
let changesSeq = 0;
async function loadChanges() {
  if (!state.activeTask) return;
  const seq = ++changesSeq;
  if (!state.changes) diffEl.innerHTML = '<p class="ide-diff__empty">Loading changes…</p>';
  const r = await api(taskUrl('changes'));
  if (seq !== changesSeq) return;
  if (!r.ok) {
    diffEl.innerHTML = `<p class="ide-diff__empty">${esc(r.data?.message || 'Could not load changes.')}</p>`;
    return;
  }
  state.changes = r.data;
  if (r.data.runtime) setRuntime(r.data.runtime);
  renderDiff();
}
let changesTimer = null;
function scheduleChanges() {
  state.changes = null;
  syncDiffCount();
  if (state.activeTab !== 'diff' || !inspectorOpen()) return;
  clearTimeout(changesTimer);
  changesTimer = setTimeout(loadChanges, 350);
}

function syncDiffCount() {
  const n = changedMap().size;
  diffCountEl.textContent = String(n);
  diffCountEl.hidden = n === 0;
}

function renderDiff() {
  const files = state.changes?.files || [];
  const added = files.reduce((n, f) => n + (f.added || 0), 0);
  const removed = files.reduce((n, f) => n + (f.removed || 0), 0);
  $('[data-diff-summary]').innerHTML = files.length
    ? `${files.length} file${files.length === 1 ? '' : 's'} changed ${stat({ added, removed })}`
    : 'No changes yet';
  const repo = state.activeTask?.repo;
  const gh = Boolean(state.providers.github);
  const prUrl = state.changes?.prUrl || state.activeTask?.prUrl;
  const prBtn = $('[data-ws-pr]');
  const pushBtn = $('[data-ws-push]');
  prBtn.disabled = pushBtn.disabled = !files.length || !repo || !gh;
  const note = $('[data-diff-note]');
  note.hidden = Boolean(repo && gh) || !files.length;
  note.innerHTML = !repo
    ? 'Import a GitHub repo to push branches and open pull requests from these changes.'
    : 'Connect GitHub in <button type="button" class="ide-linkbtn" data-ws-env>Environment</button> to push and open pull requests.';
  note.querySelector('[data-ws-env]')?.addEventListener('click', openEnvModal);
  const prLink = $('[data-ws-pr-link]');
  prLink.hidden = !prUrl;
  if (prUrl) prLink.href = prUrl;

  diffEl.innerHTML = '';
  syncDiffCount();
  if (!files.length) {
    diffEl.innerHTML = '<p class="ide-diff__empty">No file changes in this session yet.</p>';
    return;
  }
  files.forEach((f) => {
    const card = document.createElement('details');
    card.className = 'ide-diffcard';
    card.open = files.length <= 6;
    const lines = lineDiff(f.originalContent || '', f.content ?? '');
    const body = lines.length > 1500 ? lines.slice(0, 1500) : lines;
    const rows = body.map((l) => `<div class="ide-dl ide-dl--${l.t === '+' ? 'add' : l.t === '-' ? 'del' : 'ctx'}"><span>${l.t}</span><code>${esc(l.s)}</code></div>`).join('');
    const badge = f.status === 'added' ? '<span class="ide-fstat ide-fstat--add">A</span>' : f.status === 'deleted' ? '<span class="ide-fstat ide-fstat--del">D</span>' : '<span class="ide-fstat">M</span>';
    card.innerHTML = `
      <summary class="ide-diffcard__head">
        <span class="ide-diffcard__name">${badge}<code>${esc(f.path)}</code></span>
        <span class="ide-diffcard__acts">${stat(f)}<button class="ide-smbtn" type="button" data-revert>Revert</button></span>
      </summary>
      <div class="ide-diffcard__lines">${rows}${lines.length > body.length ? `<div class="ide-dl ide-dl--ctx"><span></span><code>… ${lines.length - body.length} more lines</code></div>` : ''}</div>`;
    card.querySelector('[data-revert]').addEventListener('click', async (e) => {
      e.preventDefault(); e.stopPropagation();
      if (!confirm(`Revert ${f.path} to the session start?`)) return;
      const r = await api(taskUrl('revert'), { method: 'POST', body: { path: f.path } });
      if (!r.ok) { showError(r.data?.message || 'Revert failed.'); return; }
      if (r.data?.files) state.files = r.data.files;
      if (state.activeFilePath === f.path) openFile(f.path, false);
      await loadChanges();
      renderFiles();
    });
    diffEl.append(card);
  });
}

async function shipChanges(kind) {
  const btn = kind === 'pr' ? $('[data-ws-pr]') : $('[data-ws-push]');
  const title = prompt(kind === 'pr' ? 'Pull request title:' : 'Commit message:', `Albireo: ${state.activeTask.title}`);
  if (title === null) return;
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = kind === 'pr' ? 'Opening…' : 'Pushing…';
  const r = await api(taskUrl(kind), { method: 'POST', body: { title: title.trim() || undefined } });
  btn.textContent = label;
  btn.disabled = false;
  if (!r.ok) { showError(r.data?.message || 'GitHub request failed.'); return; }
  if (kind === 'pr') {
    mergeTask({ ...state.activeTask, prUrl: r.data.url });
    window.open(r.data.url, '_blank', 'noopener');
  }
  await refreshTask();
  if (state.changes) state.changes.prUrl = state.activeTask.prUrl;
  renderDiff();
}
$('[data-ws-pr]')?.addEventListener('click', () => shipChanges('pr'));
$('[data-ws-push]')?.addEventListener('click', () => shipChanges('push'));

/* ---------- Subagents: trace tree with per-agent controls ---------- */
function normSub(s) {
  return {
    ...s,
    lead: s.lead || s.leadModel,
    sidekick: s.sidekick || s.sidekickModel,
    pairId: s.pairId,
  };
}
function upsertSub(rec) {
  const s = normSub(rec);
  const i = state.subagents.findIndex((x) => x.id === s.id);
  if (i >= 0) state.subagents[i] = { ...state.subagents[i], ...s };
  else state.subagents.push(s);
}

function renderAgents() {
  const active = state.subagents.filter((s) => ACTIVE_SUB.has(s.status)).length;
  agentsCountEl.textContent = String(active);
  agentsCountEl.hidden = active === 0;
  if (state.activeTab !== 'agents' || !inspectorOpen()) return;
  agentsEl.innerHTML = '';
  if (!state.subagents.length) {
    agentsEl.innerHTML = `<div class="ide-diff__empty"><p>No subagents yet.</p><p class="ide-envhint">With policy <b>Auto</b> or <b>Parallel</b> the Lead can spawn explorers, builders (in git worktrees), verifiers and reviewers. Their work streams here.</p></div>`;
    return;
  }
  const byParent = new Map();
  const ids = new Set(state.subagents.map((s) => s.id));
  state.subagents.forEach((s) => {
    const k = s.parentId && ids.has(s.parentId) ? s.parentId : 'root';
    if (!byParent.has(k)) byParent.set(k, []);
    byParent.get(k).push(s);
  });
  const tree = document.createElement('ul');
  tree.className = 'ide-trace';
  const build = (parentKey, ul) => {
    (byParent.get(parentKey) || []).forEach((s) => {
      const li = document.createElement('li');
      li.className = `ide-agent ide-agent--${s.status}`;
      const live = ACTIVE_SUB.has(s.status);
      const r = s.receipt;
      const brief = s.brief || {};
      const transcript = state.messages.filter((m) => m.subagentId === s.id);
      const open = state.openAgents.has(s.id);
      const routing = s.routing === 'sidekick_only' ? 'Sidekick only' : s.routing === 'lead_fresh' ? 'Fresh Lead' : 'Fusion';
      li.innerHTML = `
        <div class="ide-agent__head">
          <span class="ide-agent__role ide-agent__role--${esc(s.role)}">${esc(s.role)}</span>
          <span class="ide-agent__st"><span class="ide-dot ${live ? (s.status === 'paused' ? 'ide-dot--lead' : 'ide-dot--run') : s.status === 'completed' ? 'ide-dot--ok' : ''}"></span>${esc(s.status)}</span>
          <span class="ide-agent__meta">${esc(routing)} · ${esc(shortModel(s.routing === 'sidekick_only' ? s.sidekick : s.lead))}${s.worktree ? ` · <code>${esc(s.branch || s.worktree)}</code>` : ''}</span>
          <span class="ide-agent__cost">${money(s.costUsd)} · ${s.steps || 0} steps</span>
        </div>
        <p class="ide-agent__goal">${esc(brief.goal || '')}</p>
        ${s.liveLabel && live ? `<p class="ide-agent__live"><span class="ide-dot ide-dot--run"></span>${esc(s.liveLabel)}</p>` : ''}
        ${r ? `<div class="ide-agent__receipt"><b>${esc(r.status)}</b> ${esc(r.summary || '')}${r.diff_stat?.files ? ` ${stat(r.diff_stat)}` : ''}${r.test_summary ? `<em>${esc(r.test_summary)}</em>` : ''}</div>` : ''}
        ${s.merge && !s.merge.ok ? `<p class="ide-agent__warn">Merge conflicts: ${esc((s.merge.conflicts || []).join(', '))}</p>` : ''}
        ${s.error ? `<p class="ide-agent__warn">${esc(s.error)}</p>` : ''}
        <div class="ide-agent__acts"></div>
        <details class="ide-agent__log"${open ? ' open' : ''}><summary>Transcript · ${transcript.length}</summary><div class="ide-agent__steps"></div></details>`;
      const acts = li.querySelector('.ide-agent__acts');
      const btn = (label, fn, cls = '') => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = `ide-smbtn ${cls}`; b.textContent = label;
        b.addEventListener('click', fn);
        acts.append(b);
      };
      if (live) {
        if (s.status === 'paused') btn('Resume', () => control('resume', { subagentId: s.id }));
        else btn('Pause', () => control('pause', { subagentId: s.id }));
        btn('Steer', () => {
          const text = prompt(`Steer the ${s.role}:`);
          if (text && text.trim()) control('steer', { subagentId: s.id, text: text.trim() });
        });
        if (s.routing === 'fusion') btn('Promote', () => control('promote', { subagentId: s.id }));
        btn('Kill', () => { if (confirm(`Stop this ${s.role}? Its worktree is discarded.`)) control('kill', { subagentId: s.id }); }, 'ide-smbtn--danger');
      }
      const log = li.querySelector('.ide-agent__log');
      log.addEventListener('toggle', () => { if (log.open) state.openAgents.add(s.id); else state.openAgents.delete(s.id); });
      const steps = li.querySelector('.ide-agent__steps');
      transcript.slice(-60).forEach((m) => {
        const meta = parseMeta(m);
        const row = document.createElement('div');
        row.className = `ide-step${meta.ok === false ? ' is-fail' : ''}`;
        row.innerHTML = `<span class="ide-dot ${m.role === 'lead' ? 'ide-dot--lead' : 'ide-dot--side'}"></span><span class="ide-step__txt">${esc(m.kind === 'assistant' ? m.content.slice(0, 280) : m.content)}</span>`;
        steps.append(row);
      });
      const kids = byParent.get(s.id);
      if (kids?.length) {
        const sub = document.createElement('ul');
        sub.className = 'ide-trace';
        build(s.id, sub);
        li.append(sub);
      }
      ul.append(li);
    });
  };
  build('root', tree);
  agentsEl.append(tree);
}

$('[data-ws-conc]')?.addEventListener('change', (e) => {
  if (!state.activeTask) return;
  control('set_concurrency', { maxConcurrency: Number(e.target.value) });
});

/* ---------- Terminal ---------- */
function terminalEntries() {
  return state.messages
    .map((m) => ({ m, meta: parseMeta(m) }))
    .filter(({ m, meta }) => typeof meta.command === 'string' && (m.kind === 'tool' || m.kind === 'terminal'));
}
function renderTerminal() {
  const input = $('#ws-term-input');
  const shell = hasShell();
  input.disabled = !shell || !state.activeTask;
  $('[data-ws-term-run]').disabled = !shell || !state.activeTask;
  input.placeholder = shell ? 'Run a command in the VM…' : 'Connect a VM runtime to run commands';
  if (state.activeTab !== 'terminal' || !inspectorOpen()) return;
  const atBottom = termEl.scrollHeight - termEl.scrollTop - termEl.clientHeight < 40;
  termEl.innerHTML = '';
  const entries = terminalEntries();
  if (!shell) {
    termEl.innerHTML = `<div class="ide-term__note">The Instant Sandbox has no shell. <button type="button" class="ide-linkbtn" data-ws-env>Connect E2B, Daytona or an Orbit VM</button> to run commands, tests and git — the agent's commands then stream here.</div>`;
    termEl.querySelector('[data-ws-env]')?.addEventListener('click', openEnvModal);
  }
  entries.slice(-80).forEach(({ m, meta }) => {
    const block = document.createElement('div');
    block.className = 'ide-term__blk';
    const who = m.kind === 'terminal' ? 'you' : m.subagentId ? 'subagent' : m.role === 'lead' ? 'lead' : 'sidekick';
    const code = typeof meta.exitCode === 'number' ? meta.exitCode : null;
    const v = meta.verification?.outcome ? `<span class="ide-vchip ide-vchip--${esc(meta.verification.outcome)}">${esc(meta.verification.outcome.replace(/_/g, ' '))}</span>` : '';
    block.innerHTML = `
      <div class="ide-term__cmd"><span class="ide-term__who ide-term__who--${who}">${who}</span><code>$ ${esc(meta.command)}</code>${v}<span class="ide-term__code ${code === 0 ? 'is-ok' : 'is-bad'}">${code === null ? '' : `exit ${code}`}${meta.durationMs ? ` · ${(meta.durationMs / 1000).toFixed(1)}s` : ''}</span></div>
      <pre class="ide-term__out">${esc([meta.stdoutTail, meta.stderrTail].filter(Boolean).join('\n') || '(no output)')}</pre>`;
    termEl.append(block);
  });
  if (state.termRunning) {
    const run = document.createElement('div');
    run.className = 'ide-term__blk is-running';
    run.innerHTML = `<div class="ide-term__cmd"><span class="ide-dot ide-dot--run"></span><code>$ ${esc(state.termRunning.command)}</code><span class="ide-term__code">running…</span></div>`;
    termEl.append(run);
  }
  if (!entries.length && !state.termRunning && shell) termEl.innerHTML = '<div class="ide-term__note">No commands yet. Run one below, or ask the agent to run the tests.</div>';
  if (atBottom || state.termRunning) termEl.scrollTop = termEl.scrollHeight;
}

$('[data-ws-term-form]')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('#ws-term-input');
  const command = input.value.trim();
  if (!command || !state.activeTask) return;
  input.value = '';
  state.termRunning = { command, role: 'you' };
  renderTerminal();
  const r = await api(taskUrl('exec'), { method: 'POST', body: { command } });
  state.termRunning = null;
  if (r.data?.message && typeof r.data.message === 'object') { state.messages.push(r.data.message); renderThread(); }
  else if (!r.ok) showError(r.data?.message || 'Command failed to start.');
  renderTerminal();
  scheduleChanges();
});

/* ---------- Preview ---------- */
async function renderPreview() {
  const urlPill = $('[data-prev-url]');
  const openLink = $('[data-prev-open]');
  const portWrap = $('[data-prev-port-wrap]');
  if (!isVirtual()) {
    portWrap.hidden = false;
    const port = Number($('[data-prev-port]').value) || 3000;
    urlPill.textContent = `Resolving port ${port}…`;
    const r = await api(`${taskUrl('preview')}?port=${port}`);
    if (r.ok && r.data?.url) {
      urlPill.textContent = r.data.url;
      openLink.hidden = false; openLink.href = r.data.url;
      previewIframe.removeAttribute('srcdoc');
      previewIframe.src = r.data.url;
    } else {
      urlPill.textContent = 'No preview URL';
      openLink.hidden = true;
      previewIframe.removeAttribute('src');
      previewIframe.srcdoc = `<!doctype html><body style="font-family:system-ui;padding:32px;color:#8b909a;background:#111214">Start a dev server in the VM (Terminal tab, e.g. <code>npm run dev -- --port ${port} --host</code>) and reload.</body>`;
    }
    return;
  }
  portWrap.hidden = true;
  openLink.hidden = true;
  urlPill.textContent = 'sandbox://index.html';
  previewIframe.removeAttribute('src');
  const htmlFile = state.files.find((f) => f.path === 'index.html') || state.files.find((f) => f.path.endsWith('.html'));
  if (!htmlFile) {
    previewIframe.srcdoc = '<!doctype html><body style="font-family:system-ui;padding:32px;color:#8b909a;background:#111214">No <code>index.html</code> in this session yet. Ask Albireo to create one.</body>';
    return;
  }
  let doc = htmlFile.content;
  const byPath = new Map(state.files.map((f) => [f.path.replace(/^\.\//, ''), f.content]));
  doc = doc.replace(/<link[^>]+href=["']([^"']+)["'][^>]*>/gi, (m, href) => {
    const key = href.replace(/^\.?\//, '');
    return byPath.has(key) ? `<style>\n${byPath.get(key)}\n</style>` : m;
  });
  doc = doc.replace(/<script[^>]+src=["']([^"']+)["'][^>]*><\/script>/gi, (m, src) => {
    const key = src.replace(/^\.?\//, '');
    return byPath.has(key) ? `<script>\n${byPath.get(key)}\n</script>` : m;
  });
  previewIframe.srcdoc = doc;
}
$('[data-prev-reload]')?.addEventListener('click', renderPreview);
$('[data-prev-port]')?.addEventListener('change', renderPreview);

/* ---------- Metrics, spend cap, sign-off, runtime ---------- */
function renderStats() {
  const st = state.stats || { costUsd: 0, turns: 0, leadTurns: 0, sidekickTurns: 0, cacheHitPct: 0 };
  const sidePct = st.turns ? Math.round((st.sidekickTurns / st.turns) * 100) : 0;
  $('[data-st-cost]').textContent = money(st.costUsd);
  syncStatPill();
  $('[data-st-cache]').textContent = typeof st.savedUsd === 'number' && st.savedUsd > 0
    ? `saved ${money(st.savedUsd, 3)}`
    : st.turns ? `${st.cacheHitPct}% cache` : '0 turns';
  if (!inspectorOpen() || state.activeTab !== 'telemetry') return;
  $('[data-m-cost]').textContent = money(st.costUsd);
  $('[data-m-turns]').textContent = String(st.turns);
  $('[data-m-side]').textContent = st.turns ? `${sidePct}%` : '—';
  $('[data-m-cache]').textContent = st.turns ? `${st.cacheHitPct}%` : '—';
  $('[data-m-split]').textContent = `${st.leadTurns} Lead · ${st.sidekickTurns} Sidekick`;
  $('[data-m-side-bar]').style.width = `${sidePct}%`;
  $('[data-m-lead-cost]').textContent = money(st.leadCostUsd);
  $('[data-m-side-cost]').textContent = money(st.sidekickCostUsd);
  $('[data-m-tokens]').textContent = st.promptTokens ? `${Math.round(st.promptTokens / 1000)}k in · ${Math.round((st.completionTokens || 0) / 1000)}k out` : '';
  const saved = $('[data-m-saved]');
  if (typeof st.savedUsd === 'number' && st.baselineUsd) {
    saved.textContent = `${money(st.savedUsd)} (${st.savedPct}%)`;
    $('[data-m-saved-sub]').textContent = `Lead-only would have cost ${money(st.baselineUsd)} at list price.`;
  } else {
    saved.textContent = '—';
    $('[data-m-saved-sub]').textContent = 'Runs are priced against the pair\'s Lead model at list price.';
  }
  const cap = state.activeTask?.spendCapUsd;
  $('[data-m-cap-state]').textContent = cap ? `${money(cap, 2)} cap` : 'No cap';
  const capIn = $('#ws-cap');
  if (document.activeElement !== capIn) capIn.value = cap ? String(cap) : '';
  $('[data-ws-signoff]').checked = state.activeTask?.signOff !== false;
  $('[data-m-runtime]').textContent = runtimeLabel();
  $('[data-ws-pause-vm]').hidden = !(state.runtime?.capabilities?.pause || ['e2b', 'daytona'].includes(runtimeKind()));

  const ms = $('[data-m-sources]');
  if (ms && isChat()) {
    const all = [];
    state.messages.forEach((m) => (parseMeta(m).sources || []).forEach((x) => { if (x.url && !all.some((y) => y.url === x.url)) all.push(x); }));
    ms.innerHTML = all.length ? all.slice(0, 40).map((x) => `<li>${sourceLinkHtml(x)}</li>`).join('') : '<li class="ide-mfiles__empty">No web sources yet</li>';
    return;
  }
  const mf = $('[data-m-files]');
  mf.innerHTML = '';
  const changed = [...changedMap().entries()];
  if (!changed.length) mf.innerHTML = '<li class="ide-mfiles__empty">No modified files yet</li>';
  changed.forEach(([path, dc]) => {
    const li = document.createElement('li');
    li.tabIndex = 0;
    li.innerHTML = `<code>${esc(path)}</code>${stat(dc)}`;
    const go = () => setTab('diff');
    li.addEventListener('click', go);
    li.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    mf.append(li);
  });
}

$('[data-ws-cap-form]')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const v = Number($('#ws-cap').value);
  await control('set_spend_cap', { usd: v > 0 ? v : null });
  renderStats();
});
$('[data-ws-cap-clear]')?.addEventListener('click', async () => {
  await control('set_spend_cap', { usd: null });
  renderStats();
});
$('[data-ws-signoff]')?.addEventListener('change', async (e) => {
  if (!state.activeTask) return;
  const r = await api(taskUrl(), { method: 'PATCH', body: { signOff: e.target.checked } });
  if (r.ok) mergeTask(r.data.task);
});
$('[data-ws-pause-vm]')?.addEventListener('click', async (e) => {
  const b = e.currentTarget;
  b.disabled = true; b.textContent = 'Pausing…';
  const r = await api(taskUrl('pause-vm'), { method: 'POST' });
  b.disabled = false; b.textContent = r.ok ? 'Paused · resumes on next run' : 'Pause VM';
  if (!r.ok) showError(r.data?.message || 'Could not pause the VM.');
});

// The live cost pill only appears in a session once it has actually spent something.
function syncStatPill() {
  const pill = $('[data-ws-stat-pill]');
  if (pill) pill.hidden = !state.activeTask || !((Number(state.stats?.costUsd) || 0) > 0 || (isChat() && (Number(state.stats?.turns) || 0) > 0));
  if (pill) pill.title = isChat() ? 'Sources, cost and cache' : 'Cost, savings and cache (Metrics)';
}

function runtimeLabel() {
  const k = runtimeKind();
  const base = state.runtime?.label || RUNTIME_LABEL[k] || k;
  return state.runtime?.fallbackFrom ? `${base} (fallback from ${RUNTIME_LABEL[state.runtime.fallbackFrom] || state.runtime.fallbackFrom})` : base;
}
function setRuntime(info) {
  if (!info) return;
  state.runtime = info;
  if (state.activeTask && info.kind) state.activeTask.runtimeKind = info.kind;
  syncRuntimeChip();
}
function syncRuntimeChip() {
  const label = state.activeTask ? runtimeLabel() : homeRuntimeLabel();
  $('[data-ws-env-label]').textContent = label;
  // A dot only when a VM is actually in play: green when connected, gold on a fallback.
  const dot = $('[data-ws-env-dot]');
  if (dot) {
    dot.className = `ide-dot ${state.runtime?.fallbackFrom ? 'ide-dot--lead' : 'ide-dot--ok'}`;
    dot.hidden = !(state.runtime?.fallbackFrom || (state.activeTask ? !isVirtual() : homeRuntimeLabel() !== 'Instant Sandbox'));
  }
  const pill = $('[data-ws-env-pill]');
  if (pill) pill.textContent = homeRuntimeLabel();
  const pillDot = $('[data-ws-env-pill-dot]');
  if (pillDot) pillDot.hidden = homeRuntimeLabel() === 'Instant Sandbox';
  syncSubtitle();
}
function syncSubtitle() {
  const sub = $('[data-ws-sub]');
  const t = state.activeTask;
  if (!sub) return;
  if (t && isChatTask(t)) { sub.textContent = [shortPair(t.pair), WEB_LABEL[t.webSearch] || WEB_LABEL.auto].join(' · '); return; }
  sub.textContent = t ? [t.repo ? shortRepo(t.repo) : shortPair(t.pair), runtimeLabel()].filter(Boolean).join(' · ') : '';
}
function homeRuntimeLabel() {
  const p = state.runtimes || {};
  return p.orbit || p.vm_url ? 'Orbit VM' : p.daytona ? 'Daytona' : p.e2b ? 'E2B microVM' : 'Instant Sandbox';
}

/* ---------- Session controls: pair / effort / policy chips ---------- */
function syncSessionControls() {
  const t = state.activeTask;
  if (!t) return;
  if (state.pairCtrl && t.pair) state.pairCtrl.value = t.pair;
  if (state.effortCtrl && t.effort) state.effortCtrl.value = t.effort;
  if (state.policyCtrl && t.subagentPolicy) state.policyCtrl.value = t.subagentPolicy;
  if (state.policyCtrl2 && t.subagentPolicy) state.policyCtrl2.value = t.subagentPolicy;
  if (state.webCtrl && t.webSearch) state.webCtrl.value = t.webSearch;
  const conc = $('[data-ws-conc]');
  if (conc && t.maxConcurrency) conc.value = String(t.maxConcurrency);
  const repoBadge = $('[data-ws-repo]');
  if (t.repo) { repoBadge.textContent = t.repo; repoBadge.hidden = false; } else repoBadge.hidden = true;
  $('[data-ws-crumb]').textContent = t.title || 'Session';
  syncSubtitle();
  syncPausedUI();
  syncMode();
}

/* ---------- Thread: chat timeline, artifact cards, live streaming ---------- */
const nearBottom = () => threadEl.scrollHeight - threadEl.scrollTop - threadEl.clientHeight < 120;

function workGroupHtml(group) {
  let totalMs = 0;
  group.forEach(({ meta }) => { if (typeof meta.latencyMs === 'number') totalMs += meta.latencyMs; });
  const toolCount = group.filter((x) => x.msg.kind === 'tool').length || group.length;
  return { totalMs, toolCount };
}

function artifactCard(m, meta) {
  const div = document.createElement('div');
  if (m.kind === 'handoff' && meta.direction === 'lead_to_sidekick') {
    const b = meta.brief || {};
    div.className = 'ide-card ide-card--brief';
    div.innerHTML = `
      <div class="ide-card__head"><span class="ide-role ide-role--lead">Lead</span><span class="ide-card__arrow">→</span><span class="ide-role ide-role--side">Sidekick</span><b>Delegation brief</b></div>
      <p class="ide-card__goal">${esc(b.goal || m.content)}</p>
      ${b.acceptance_criteria?.length ? `<ul class="ide-card__list">${b.acceptance_criteria.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>` : ''}
      ${b.target_files?.length ? `<p class="ide-card__files">${b.target_files.map((f) => `<code data-open-file="${esc(f)}">${esc(f)}</code>`).join(' ')}</p>` : ''}
      ${b.verify_command ? `<p class="ide-card__meta">Verify with <code>${esc(b.verify_command)}</code></p>` : ''}`;
  } else if (m.kind === 'handoff') {
    const r = meta.receipt || {};
    const ok = r.status === 'completed';
    div.className = `ide-card ide-card--receipt${ok ? '' : ' is-warn'}`;
    div.innerHTML = `
      <div class="ide-card__head"><span class="ide-role ide-role--side">Sidekick</span><span class="ide-card__arrow">→</span><span class="ide-role ide-role--lead">Lead</span><b>Handoff receipt</b><span class="ide-card__status">${esc(String(r.status || m.reason || '').replace(/_/g, ' '))}${m.reason && m.reason !== r.status ? ` · ${esc(m.reason.replace(/_/g, ' '))}` : ''}</span></div>
      <p class="ide-card__goal">${esc(r.summary || m.content)}</p>
      <p class="ide-card__meta">${r.diff_stat?.files ? `${r.diff_stat.files} file${r.diff_stat.files === 1 ? '' : 's'} ${stat(r.diff_stat)}` : 'No file changes'}${r.test_summary ? ` · ${esc(r.test_summary)}` : ''}${r.attempts ? ` · ${r.attempts} verification run${r.attempts === 1 ? '' : 's'}` : ''}</p>
      ${r.failing_tail ? `<pre class="ide-code ide-code--sm">${esc(r.failing_tail)}</pre>` : ''}`;
  } else if (m.kind === 'pr') {
    const url = meta.pr?.url || meta.url;
    div.className = 'ide-card ide-card--pr';
    div.innerHTML = `<div class="ide-card__head"><svg class="ide-card__ic" viewBox="0 0 16 16" aria-hidden="true"><circle cx="4" cy="3.5" r="1.6"/><circle cx="4" cy="12.5" r="1.6"/><circle cx="12" cy="12.5" r="1.6"/><path d="M4 5.1v5.8M12 10.9V7a2.5 2.5 0 0 0-2.5-2.5H7"/></svg><b>${m.reason === 'push' ? 'Branch pushed' : 'Pull request opened'}</b>${meta.files ? `<span class="ide-card__status">${meta.files} files</span>` : ''}</div>
      <p class="ide-card__goal">${esc(m.content)}</p>${url ? `<a class="ide-card__link" href="${esc(url)}" target="_blank" rel="noopener">${esc(url.replace('https://github.com/', ''))} ↗</a>` : ''}`;
  } else if (m.kind === 'steer') {
    div.className = 'ide-steernote';
    div.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h8M8 4.5 11.5 8 8 11.5"/></svg><span>You steered the ${esc(meta.target || m.role || 'agent')}: <q>${esc(m.content)}</q></span>`;
  } else if (m.kind === 'terminal') {
    div.className = 'ide-card ide-card--term';
    div.innerHTML = `<div class="ide-card__head"><span class="ide-term__who ide-term__who--you">you</span><code>$ ${esc(meta.command || m.content)}</code><span class="ide-term__code ${meta.exitCode === 0 ? 'is-ok' : 'is-bad'}">exit ${esc(meta.exitCode)}</span></div>`;
    div.addEventListener('click', () => setTab('terminal'));
  } else {
    // notice
    div.className = `ide-notice${m.reason === 'spend_cap' || m.reason === 'paused' ? ' ide-notice--warn' : ''}`;
    div.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 5v3.5M8 11h.01"/></svg><span>${esc(m.content)}</span>`;
  }
  div.querySelectorAll('[data-open-file]').forEach((c) => c.addEventListener('click', () => openFile(c.dataset.openFile)));
  return div;
}

function subagentSpawnCard(meta) {
  const s = state.subagents.find((x) => x.id === meta.subagentId);
  const div = document.createElement('button');
  div.type = 'button';
  div.className = 'ide-card ide-card--agent';
  div.innerHTML = `<span class="ide-agent__role ide-agent__role--${esc(s?.role || 'agent')}">${esc(s?.role || 'subagent')}</span><span class="ide-card__goal">${esc(s?.brief?.goal || 'Subagent')}</span><span class="ide-agent__st"><span class="ide-dot ${ACTIVE_SUB.has(s?.status) ? 'ide-dot--run' : s?.status === 'completed' ? 'ide-dot--ok' : ''}"></span>${esc(s?.status || '')}</span>`;
  div.addEventListener('click', () => { if (s) state.openAgents.add(s.id); setTab('agents'); });
  return div;
}

function threadMsgSig(m) {
  return `${m.id}|${m.kind}|${m.role || ''}|${(m.content || '').length}|${(m.metaJson || '').length}`;
}
function threadGroupSig(group) {
  return group.map((x) => threadMsgSig(x.msg)).join(',');
}

/**
 * Incremental transcript rendering: top-level nodes are keyed by message/group id and reused across
 * renders (content-signature checked), so polls and streamed messages only build/replace the units
 * that changed. Reused <details> keep their open state; replaced ones inherit it. The streaming
 * tail (livewrap) is a persistent node updated by paintLive.
 */
function renderThread() {
  const stick = nearBottom();
  const taskKey = state.activeTask?.id || '__none';
  if (state.threadForTask !== taskKey || !state.threadIn || state.threadIn.parentNode !== threadEl) {
    threadEl.innerHTML = '';
    const host0 = document.createElement('div');
    host0.className = 'ide-thread__in';
    threadEl.append(host0);
    state.threadIn = host0;
    state.threadForTask = taskKey;
    state.liveEl = null;
  }
  const inner = state.threadIn;
  const existing = new Map();
  for (const child of inner.children) if (child.dataset.threadKey) existing.set(child.dataset.threadKey, child);
  let cursor = inner.firstElementChild;
  const place = (node) => {
    if (cursor === node) { cursor = node.nextElementSibling; return; }
    inner.insertBefore(node, cursor);
    cursor = node.nextElementSibling;
  };
  const emitNode = (key, sig, build) => {
    const old = existing.get(key);
    if (old && old.dataset.threadSig === sig) {
      existing.delete(key);
      place(old);
      return old;
    }
    const fresh = build();
    fresh.dataset.threadKey = key;
    fresh.dataset.threadSig = sig;
    if (old) {
      if (old.tagName === 'DETAILS' && old.open) fresh.open = true;
      old.remove();
      existing.delete(key);
    }
    place(fresh);
    return fresh;
  };
  state.liveEl = null;
  const msgs = state.messages.filter((m) => !m.subagentId);

  if (!msgs.length && !state.running) {
    emitNode('empty', isChat() ? 'chat' : 'code', () => {
      const empty = document.createElement('div');
      empty.className = 'ide-empty';
      empty.innerHTML = isChat()
        ? `
      <img src="img/albireo-mark.svg" alt="" width="24" height="24">
      <h2>Ask anything</h2>
      <p>Albireo answers directly and searches the web when a question needs fresh facts, with sources you can open.</p>`
        : `
      <img src="img/albireo-mark.svg" alt="" width="24" height="24">
      <h2>Session ready</h2>
      <p>Describe what to build or fix. The Sidekick handles routine steps, the Lead plans and reviews, and you can steer at any time.</p>`;
      return empty;
    });
  }

  let i = 0;
  while (i < msgs.length) {
    const m = msgs[i];
    const meta = parseMeta(m);

    if (m.kind === 'user') {
      emitNode(`m:${m.id}`, threadMsgSig(m), () => {
        const div = document.createElement('div');
        div.className = 'ide-msg ide-msg--you';
        div.innerHTML = `<div class="ide-msg__bubble" title="${esc(relTime(m.createdAt))}">${renderMarkdown(m.content)}</div>`;
        return div;
      });
      i++;
      continue;
    }

    if (m.kind === 'tool' || (m.kind === 'assistant' && meta.interim)) {
      const group = [];
      while (i < msgs.length) {
        const cur = msgs[i];
        const cm = parseMeta(cur);
        if (cur.kind === 'tool' || (cur.kind === 'assistant' && cm.interim)) { group.push({ msg: cur, meta: cm }); i++; } else break;
      }
      const groupLive = state.running && i >= msgs.length;
      const groupKey = `g:${group[0].msg.id}`;
      const groupSig = threadGroupSig(group);
      if (group.some(({ msg, meta: cm }) => msg.kind === 'tool' && WEB_TOOLS.has(cm.tool))) {
        emitNode(groupKey, groupSig, () => searchGroupEl(group, groupLive));
        continue;
      }
      emitNode(groupKey, groupSig, () => {
        const { totalMs, toolCount } = workGroupHtml(group);
        const det = document.createElement('details');
        det.className = 'ide-work';
        if (groupLive) det.open = true;
        const sum = document.createElement('summary');
        sum.innerHTML = `<span>${totalMs >= 1000 ? `Worked for ${(totalMs / 1000).toFixed(1)}s` : 'Worked'} · ${toolCount} step${toolCount === 1 ? '' : 's'}</span><svg class="ide-work__chev" viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 3l3 3-3 3"/></svg>`;
        det.append(sum);
        const rail = document.createElement('div');
        rail.className = 'ide-work__rail';
        group.forEach(({ msg, meta: cm }) => {
          if (msg.kind === 'assistant') {
            const note = document.createElement('div');
            note.className = 'ide-work__note';
            note.innerHTML = renderMarkdown(msg.content);
            rail.append(note);
            return;
          }
          if (cm.tool === 'spawn_subagent' && cm.subagentId) { rail.append(subagentSpawnCard(cm)); return; }
          const row = document.createElement('div');
          const clickable = cm.path || cm.command;
          row.className = 'ide-step' + (clickable ? ' is-clickable' : '') + (cm.ok === false ? ' is-fail' : '');
          const dot = msg.role === 'lead' ? 'ide-dot ide-dot--lead' : 'ide-dot ide-dot--side';
          const v = cm.verification?.outcome ? `<span class="ide-vchip ide-vchip--${esc(cm.verification.outcome)}">${esc(cm.verification.outcome.replace(/_/g, ' '))}</span>` : '';
          const right = cm.diff ? stat(cm.diff) : typeof cm.exitCode === 'number' ? `<span class="ide-term__code ${cm.exitCode === 0 ? 'is-ok' : 'is-bad'}">exit ${cm.exitCode}</span>` : `<span class="ide-step__model">${esc(shortModel(msg.model))}</span>`;
          row.innerHTML = `<span class="${dot}"></span><span class="ide-step__txt">${esc(msg.content)}</span>${v}${right}`;
          if (clickable) {
            row.tabIndex = 0;
            const go = () => (cm.command ? setTab('terminal') : openFile(cm.path));
            row.addEventListener('click', go);
            row.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
          }
          rail.append(row);
        });
        det.append(rail);
        return det;
      });
      continue;
    }

    if (m.kind === 'error') {
      emitNode(`m:${m.id}`, threadMsgSig(m), () => {
        const div = document.createElement('div');
        div.className = 'ide-err';
        div.textContent = m.content;
        return div;
      });
      i++;
      continue;
    }

    if (['handoff', 'pr', 'steer', 'notice', 'terminal'].includes(m.kind)) {
      emitNode(`m:${m.id}`, threadMsgSig(m), () => artifactCard(m, meta));
      i++;
      continue;
    }

    emitNode(`m:${m.id}`, threadMsgSig(m), () => assistantEl(m, meta));
    i++;
  }

  if (state.running) {
    let live = existing.get('live');
    if (!live) {
      live = document.createElement('div');
      live.className = 'ide-livewrap';
      live.dataset.threadKey = 'live';
    }
    existing.delete('live');
    place(live);
    state.liveEl = live;
    paintLive();
  }

  for (const stray of existing.values()) stray.remove();
  if (stick || state.running) threadEl.scrollTop = threadEl.scrollHeight;
}

// Chat web activity: one quiet hairline — Searched "query" · 5 sources › — expandable to queries and links.
function sourceLinkHtml(src) {
  const domain = src.domain || (() => { try { return new URL(src.url).hostname.replace(/^www\./, ''); } catch { return ''; } })();
  return `<a class="ide-srcrow" href="${esc(src.url)}" target="_blank" rel="noopener noreferrer">${GLOBE_SVG.replace('cselect__svg', 'ide-srcrow__ic')}<span class="ide-srcrow__t">${esc(src.title || domain)}</span><em>${esc(domain)}</em></a>`;
}
function searchGroupEl(group, live) {
  const queries = [];
  const srcs = [];
  group.forEach(({ msg, meta }) => {
    if (msg.kind !== 'tool') return;
    if (meta.tool === 'web_search' && meta.query) queries.push(meta.query);
    if (meta.tool === 'web_fetch' && meta.url) queries.push(meta.url.replace(/^https?:\/\//, ''));
    (meta.sources || []).forEach((s) => { if (s.url && !srcs.some((x) => x.url === s.url)) srcs.push(s); });
  });
  const det = document.createElement('details');
  det.className = 'ide-work ide-search';
  if (live) det.open = true;
  const first = queries[0] || '';
  const label = queries.length ? `${group.some(({ meta }) => meta.tool === 'web_search') ? 'Searched' : 'Read'} “${first.length > 60 ? `${first.slice(0, 60)}…` : first}”${queries.length > 1 ? ` +${queries.length - 1}` : ''}` : 'Searched the web';
  det.innerHTML = `<summary>${GLOBE_SVG.replace('cselect__svg', 'ide-search__ic')}<span>${esc(label)}${srcs.length ? ` · ${srcs.length} source${srcs.length === 1 ? '' : 's'}` : ''}</span><svg class="ide-work__chev" viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 3l3 3-3 3"/></svg></summary>`;
  const rail = document.createElement('div');
  rail.className = 'ide-work__rail ide-search__rail';
  group.forEach(({ msg, meta }) => {
    if (msg.kind === 'assistant') { const n = document.createElement('div'); n.className = 'ide-work__note'; n.innerHTML = renderMarkdown(msg.content); rail.append(n); return; }
    const q = document.createElement('div');
    q.className = 'ide-search__q' + (meta.ok === false ? ' is-fail' : '');
    q.textContent = msg.content;
    rail.append(q);
    (meta.sources || []).slice(0, 8).forEach((s) => rail.insertAdjacentHTML('beforeend', sourceLinkHtml(s)));
  });
  det.append(rail);
  return det;
}
function sourcePillsHtml(sources) {
  if (!Array.isArray(sources) || !sources.length) return '';
  return `<div class="ide-srcpills">${sources.slice(0, 8).map((s) => {
    const domain = s.domain || '';
    return `<a class="ide-srcpill" href="${esc(s.url)}" target="_blank" rel="noopener noreferrer" title="${esc(s.title || s.url)}">${GLOBE_SVG.replace('cselect__svg', 'ide-srcpill__ic')}<span>${esc(domain.replace(/^www\./, ''))}</span></a>`;
  }).join('')}</div>`;
}

function assistantEl(m, meta, streaming = false) {
  const div = document.createElement('div');
  div.className = `ide-msg ide-msg--ai${streaming ? ' is-streaming' : ''}`;
  const isLead = m.role === 'lead';
  const reason = m.reason ? `<span class="ide-reason">${esc(String(m.reason).replace(/_/g, ' '))}</span>` : '';
  const parts = [];
  if (meta.effort) parts.push(meta.effort);
  if (meta.latencyMs) parts.push(`${(meta.latencyMs / 1000).toFixed(1)}s`);
  if (typeof meta.costUsd === 'number' && meta.costUsd > 0) parts.push(money(meta.costUsd));
  if (typeof meta.savedUsd === 'number' && meta.savedUsd > 0) parts.push(`saved ${money(meta.savedUsd)}`);
  const model = shortModel(m.model);
  // Full-width prose first; who answered, timing and cost sit in a quiet footer underneath.
  div.innerHTML = `
    <div class="ide-msg__body">${renderMarkdown(m.content)}${streaming ? '<span class="ide-caret" aria-hidden="true"></span>' : ''}</div>
    ${streaming ? '' : sourcePillsHtml(meta.sources)}
    <div class="ide-msg__foot">
      <span class="ide-msg__who"><span class="ide-dot ${isLead ? 'ide-dot--lead' : 'ide-dot--side'}" aria-hidden="true"></span>${isLead ? 'Lead' : 'Sidekick'}${model ? ` · ${esc(model)}` : ''}</span>
      ${reason}
      ${parts.length ? `<span class="ide-msg__time">${esc(parts.join(' · '))}</span>` : ''}
      ${streaming ? '' : '<button class="ide-msg__copy" type="button" title="Copy" aria-label="Copy message"><svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.8"/><path d="M10.5 3.5v-.2a1 1 0 0 0-1-1H3.8a1 1 0 0 0-1 1v5.7a1 1 0 0 0 1 1h.2"/></svg></button>'}
    </div>`;
  const copyBtn = div.querySelector('.ide-msg__copy');
  copyBtn?.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(String(m.content || '')); copyBtn.classList.add('is-done'); setTimeout(() => copyBtn.classList.remove('is-done'), 1200); } catch { /* clipboard blocked */ }
  });
  return div;
}

let livePending = false;
function scheduleLive() {
  if (livePending) return;
  livePending = true;
  requestAnimationFrame(() => { livePending = false; paintLive(); });
}
function paintLive() {
  const el = state.liveEl;
  if (!el) return;
  const stick = nearBottom();
  const l = state.live;
  // Streaming tail only: reuse the bubble node across deltas, updating just its body.
  const bubbleKey = l ? `${l.step}|${l.role}|${l.model}|${l.text ? 'text' : 'reasoning'}` : '';
  const existingBubble = el.children.length === 1 ? el.firstElementChild : null;
  if (l && (l.text || l.reasoning) && existingBubble?.dataset.liveKey === bubbleKey) {
    const body = existingBubble.querySelector('.ide-msg__body');
    if (body) {
      body.innerHTML = l.text
        ? `${renderMarkdown(l.text)}<span class="ide-caret" aria-hidden="true"></span>`
        : `<p class="ide-thinking">${esc(l.reasoning.slice(-400))}</p><span class="ide-caret" aria-hidden="true"></span>`;
      updateSteerLabel();
      if (stick) threadEl.scrollTop = threadEl.scrollHeight;
      return;
    }
  }
  el.innerHTML = '';
  if (l && (l.text || l.reasoning)) {
    const node = assistantEl({ role: l.role, model: l.model, reason: l.reason, content: l.text || '' }, { effort: l.effort }, true);
    node.dataset.liveKey = bubbleKey;
    if (!l.text && l.reasoning) {
      node.querySelector('.ide-msg__body').innerHTML = `<p class="ide-thinking">${esc(l.reasoning.slice(-400))}</p><span class="ide-caret" aria-hidden="true"></span>`;
    }
    el.append(node);
  } else {
    const status = document.createElement('div');
    status.className = 'ide-live';
    const label = state.paused
      ? (state.paused.reason === 'spend_cap' ? 'Paused at the spend cap' : 'Paused — Resume to continue')
      : state.searching
        ? `Searching ${state.searching.length ? `“${String(state.searching[0]).slice(0, 70)}”` : 'the web'}…`
      : state.termRunning
        ? `Running ${state.termRunning.command.slice(0, 80)}`
        : l ? `${l.role === 'lead' ? 'Lead' : 'Sidekick'} · ${shortModel(l.model)} · ${String(l.reason || '').replace(/_/g, ' ')}` : isChat() ? 'Thinking…' : 'Routing to Lead + Sidekick…';
    const dotCls = state.paused ? 'ide-dot ide-dot--lead' : state.searching ? 'ide-dot ide-dot--ok ide-dot--pulse' : l?.role === 'lead' ? 'ide-dot ide-dot--lead ide-dot--pulse' : 'ide-dot ide-dot--run';
    status.innerHTML = `<span class="${dotCls}"></span><span>${esc(label)}</span>`;
    el.append(status);
  }
  updateSteerLabel();
  if (stick) threadEl.scrollTop = threadEl.scrollHeight;
}

/* ---------- Steering bar & spend cap banner ---------- */
function updateSteerLabel() {
  const label = $('[data-ws-steer-label]');
  if (!label) return;
  const l = state.live;
  const active = state.subagents.filter((s) => ACTIVE_SUB.has(s.status)).length;
  const who = l ? `${l.role === 'lead' ? 'Lead' : 'Sidekick'} · ${shortModel(l.model)}` : 'Starting';
  label.textContent = state.paused ? 'Paused' : `${who}${active ? ` · ${active} subagent${active === 1 ? '' : 's'}` : ''}`;
  const dot = $('[data-ws-steer-dot]');
  if (dot) dot.className = `ide-dot ${state.paused ? 'ide-dot--lead' : l?.role === 'lead' ? 'ide-dot--lead ide-dot--pulse' : 'ide-dot--run'}`;
  const pauseBtn = $('[data-ws-pause]');
  pauseBtn.querySelector('span').textContent = state.paused ? 'Resume' : 'Pause';
  pauseBtn.classList.toggle('is-on', Boolean(state.paused));
  $('[data-ws-promote]').disabled = !l || l.role === 'lead' || Boolean(state.paused);
}

function syncPausedUI() {
  const t = state.activeTask;
  const capPaused = state.paused?.reason === 'spend_cap' || (!state.running && t?.status === 'paused' && t?.pausedReason === 'spend_cap');
  spendBar.hidden = !capPaused;
  if (capPaused) {
    const cap = state.paused?.capUsd ?? t?.spendCapUsd ?? 0;
    const spent = state.paused?.spentUsd;
    const add = Math.max(Number(cap) || 0, 0.5);
    $('[data-ws-spend-text]').textContent = `Paused at the ${money(cap, 2)} spend cap${typeof spent === 'number' ? ` (${money(spent)} spent)` : ''}.`;
    const btn = $('[data-ws-approve]');
    btn.textContent = `Approve +${money(add, 2)} & continue`;
    btn.dataset.add = String(add);
  }
}

$('[data-ws-approve]')?.addEventListener('click', async (e) => {
  const add = Number(e.currentTarget.dataset.add) || 1;
  const r = await control('approve_spend', { usd: add });
  if (!r?.ok && !r?.data) return;
  if (!state.running) {
    state.paused = null;
    syncPausedUI();
    runPrompt('Continue where you left off.');
  }
});
$('[data-ws-pause]')?.addEventListener('click', () => control(state.paused ? 'resume' : 'pause'));
$('[data-ws-promote]')?.addEventListener('click', () => control('promote'));
$('[data-ws-stop]')?.addEventListener('click', stopRun);

async function control(action, extra = {}) {
  if (!state.activeTask) return null;
  const r = await api(taskUrl('control'), { method: 'POST', body: { action, ...extra } });
  if (!r.ok) { showError(r.data?.message || `Could not ${action.replace(/_/g, ' ')}.`); return r; }
  if (r.data?.task) mergeTask(r.data.task);
  if (!r.data?.live && ['pause', 'resume', 'steer', 'promote', 'kill', 'cancel'].includes(action) && state.running) {
    showError('The run is not reachable right now; your action will apply on its next step.');
  }
  if (action === 'pause' && r.data?.live && !extra.subagentId) { state.paused = state.paused || { reason: 'user' }; updateSteerLabel(); }
  if (action === 'resume' && !extra.subagentId) { state.paused = null; updateSteerLabel(); syncPausedUI(); }
  renderStats();
  return r;
}

async function stopRun() {
  if (!state.running) return;
  const token = state.runToken;
  const ctrl = state.abortCtrl;
  await control('cancel');
  // Direct (non-durable) runs also stop when the stream closes.
  if (!state.durable) setTimeout(() => { if (token === state.runToken && state.running) ctrl?.abort(); }, 2500);
}

/* ---------- Streaming events ---------- */
function applyFilePatch(change) {
  if (!change || !change.path) return;
  if (isVirtual()) {
    if (change.content === null) {
      state.files = state.files.filter((f) => f.path !== change.path);
    } else {
      const idx = state.files.findIndex((f) => f.path === change.path);
      const prev = idx >= 0 ? state.files[idx] : null;
      const updated = { id: prev?.id || change.path, path: change.path, content: change.content, originalContent: prev ? prev.originalContent : (change.originalContent ?? '') };
      if (idx >= 0) state.files[idx] = updated;
      else { state.files.push(updated); state.files.sort((a, b) => a.path.localeCompare(b.path)); }
    }
  } else if (state.tree) {
    if (change.content === null) state.tree = state.tree.filter((p) => p !== change.path);
    else if (!state.tree.includes(change.path)) state.tree = [...state.tree, change.path].sort();
  }
  if (state.activeFilePath === change.path && !state.viewer.editing) {
    state.viewer.content = change.content ?? '';
    edText.value = state.viewer.content;
    updateGutter();
  }
  scheduleChanges();
  if (state.activeTab === 'files' && inspectorOpen()) renderFiles();
  if (state.activeTab === 'preview' && inspectorOpen() && isVirtual()) renderPreview();
}

function handleEvent(ev) {
  // Drop events belonging to a session the user has switched away from.
  if (ev.taskId && state.activeTask && ev.taskId !== state.activeTask.id) return;
  if (typeof ev.seq === 'number') state.lastSeq = Math.max(state.lastSeq, ev.seq);
  const sid = ev.subagentId || null;
  switch (ev.type) {
    case 'run':
      state.lastRunId = ev.runId;
      break;
    case 'runtime':
      setRuntime(ev.runtime);
      renderTerminal();
      break;
    case 'step':
      if (sid) {
        const s = state.subagents.find((x) => x.id === sid);
        if (s) { s.liveLabel = `${ev.role === 'lead' ? 'Lead' : 'Sidekick'} · ${shortModel(ev.model)} · ${String(ev.reason || '').replace(/_/g, ' ')}`; renderAgents(); }
      } else {
        state.live = { step: ev.step, role: ev.role, model: ev.model, reason: ev.reason, effort: ev.effort, text: '', reasoning: '' };
        scheduleLive();
      }
      break;
    case 'delta':
      if (sid || !state.live || ev.step !== state.live.step) break;
      if (ev.kind === 'reasoning') state.live.reasoning += ev.text || '';
      else if (ev.kind === 'text') state.live.text += ev.text || '';
      scheduleLive();
      break;
    case 'message': {
      const m = ev.message;
      if (!m || state.messages.some((x) => x.id === m.id)) break;
      state.messages.push(m);
      if (ev.file) applyFilePatch(ev.file);
      if (m.subagentId) { if (state.activeTab === 'agents') renderAgents(); }
      else {
        // The streamed text is now a stored message: clear the live bubble (the step label stays until the next step).
        if (m.kind === 'assistant' && state.live) state.live = { ...state.live, text: '', reasoning: '' };
        renderThread();
      }
      if (parseMeta(m).command) renderTerminal();
      break;
    }
    case 'handoff':
      state.live = null;
      scheduleLive();
      break;
    case 'terminal':
      state.termRunning = ev.phase === 'start' ? { command: ev.command, role: ev.role, subagentId: sid } : null;
      renderTerminal();
      if (!sid) scheduleLive();
      if (ev.phase === 'end') scheduleChanges();
      break;
    case 'subagent':
      if (ev.subagent) upsertSub(ev.subagent);
      renderAgents();
      updateSteerLabel();
      break;
    case 'paused':
      if (!sid) { state.paused = { reason: ev.reason, spentUsd: ev.spentUsd, capUsd: ev.capUsd }; syncPausedUI(); scheduleLive(); }
      break;
    case 'resumed':
      if (!sid) { state.paused = null; syncPausedUI(); scheduleLive(); }
      break;
    case 'search':
      if (sid) break;
      state.searching = ev.phase === 'start' ? (ev.queries || []) : null;
      scheduleLive();
      break;
    case 'title':
      if (ev.title && state.activeTask) { mergeTask({ id: state.activeTask.id, title: ev.title }); renderTasks(); }
      break;
    case 'pr':
      mergeTask({ ...state.activeTask, prUrl: ev.url });
      scheduleChanges();
      break;
    case 'error':
      showError(ev.message || 'Run failed.');
      break;
    case 'done':
      if (ev.task) mergeTask(ev.task);
      if (ev.files) state.files = ev.files;
      if (ev.messages) state.messages = ev.messages;
      if (ev.stats) state.stats = ev.stats;
      if (ev.subagents) state.subagents = ev.subagents.map(normSub);
      if (ev.runtime) setRuntime(ev.runtime);
      if (!ev.ok && ev.message) showError(ev.message);
      state.paused = null;
      state.sawDone = true;
      if (!ev.messages) {
        // Slim done (ids/stats/changed paths only): refetch the authoritative task state.
        const forTask = state.activeTask?.id;
        state.doneRefresh = refreshTask()
          .then((d) => {
            if (state.activeTask?.id !== forTask) return null;
            if (d) { renderThread(); renderAgents(); renderStats(); renderTasks(); }
            return d;
          })
          .catch(() => null);
      }
      break;
    default:
      break;
  }
}

async function consumeStream(res, token = state.runToken) {
  if (token !== state.runToken) return false;
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  state.sawDone = false;
  while (true) {
    if (token !== state.runToken) {
      try { await reader.cancel(); } catch { /* gone */ }
      return false;
    }
    const { value, done } = await reader.read();
    if (done) break;
    if (token !== state.runToken) {
      try { await reader.cancel(); } catch { /* gone */ }
      return false;
    }
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (token !== state.runToken) return false;
      if (ev.type === 'attached' && !ev.live) state.sawDone = true;
      handleEvent(ev);
    }
  }
  return token === state.runToken ? state.sawDone : false;
}

/** Reattach to a durable run (after a dropped connection or when opening a running session). */
async function reattach(token = state.runToken) {
  for (let attempt = 0; attempt < 6 && state.activeTask; attempt++) {
    if (token !== state.runToken || !state.activeTask) return false;
    const forId = state.activeTask.id;
    try {
      const res = await fetch(`/api/workspace/tasks/${forId}/events?after=${state.lastSeq}`, {
        credentials: 'same-origin',
        headers: { accept: 'application/x-ndjson' },
        signal: state.abortCtrl?.signal,
      });
      const ct = res.headers.get('content-type') || '';
      if (!res.ok || !ct.includes('ndjson') || !res.body) return false;
      if (await consumeStream(res, token)) return true;
      if (token !== state.runToken) return false;
    } catch {
      if (token !== state.runToken) return false;
    }
    await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
  }
  return false;
}

// Touch keyboards have no ⌘↵: drop the shortcut hint from the placeholders there.
const PLACEHOLDER = window.matchMedia('(pointer: coarse)').matches
  ? { home: 'What should Albireo build?', dock: 'Ask for changes or a follow-up…', steer: 'Steer the agent…' }
  : { home: 'Plan, build, or fix code… (⌘↵)', dock: 'Ask for changes, fixes or a follow-up… (⌘↵)', steer: 'Steer the agent — guidance applies at its next step… (⌘↵)' };
PLACEHOLDER.chat = window.matchMedia('(pointer: coarse)').matches ? 'Ask anything…' : 'Ask anything… (⌘↵)';

function setRunningUI(on) {
  state.running = on;
  if (state.activeTask) state.runningByTask[state.activeTask.id] = on;
  sendBtn.querySelector('.ic-up').hidden = on;
  sendBtn.querySelector('.ic-steer').hidden = !on;
  sendBtn.title = on ? 'Steer the running agent (⌘↵)' : 'Send (⌘↵)';
  sendBtn.setAttribute('aria-label', on ? 'Steer' : 'Send');
  promptEl.placeholder = on ? PLACEHOLDER.steer : isChat() ? PLACEHOLDER.chat : PLACEHOLDER.dock;
  steerBar.hidden = !on;
  sessionEl.classList.toggle('is-running', on);
  if (!on) { state.live = null; state.termRunning = null; state.searching = null; }
  updateSteerLabel();
  syncPausedUI();
}

async function finishRun(token = state.runToken) {
  if (token !== state.runToken) return;
  if (state.doneRefresh) {
    const pending = state.doneRefresh;
    state.doneRefresh = null;
    await pending.catch(() => null);
    if (token !== state.runToken) return;
  }
  state.abortCtrl = null;
  setRunningUI(false);
  renderTasks();
  renderStats();
  renderThread();
  renderAgents();
  state.changes = null;
  state.tree = null;
  syncDiffCount();
  if (inspectorOpen()) refreshTab(state.activeTab);
  if (state.activeFilePath && isVirtual() && !state.viewer.editing) {
    const f = state.files.find((x) => x.path === state.activeFilePath);
    if (f) { state.viewer.content = f.content; edText.value = f.content; updateGutter(); }
  }
}

async function runPrompt(promptOverride = null) {
  if (!state.activeTask) return;
  if (state.running) {
    const steer = promptEl.value.trim();
    if (!steer) return;
    promptEl.value = '';
    autoGrow();
    await control('steer', { text: steer });
    return;
  }
  const text = (promptOverride !== null ? promptOverride : promptEl.value).trim();
  if (!text) return;
  showError('');
  if (state.viewer.editing && state.viewer.dirty) await saveActiveFile();
  if (promptOverride === null) { promptEl.value = ''; autoGrow(); }
  const token = ++state.runToken;
  state.live = null;
  state.paused = null;
  state.lastSeq = 0;
  state.abortCtrl = new AbortController();
  const myAbort = state.abortCtrl;
  setRunningUI(true);
  renderTasks();
  renderThread();

  const pair = state.pairCtrl?.value || state.activeTask.pair;
  const effort = state.effortCtrl?.value || state.activeTask.effort;
  let completed = false;
  let netError = null;
  try {
    const res = await fetch(taskUrl('run'), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
      body: JSON.stringify(isChat() ? { prompt: text, pair, effort, webSearch: state.webCtrl?.value || state.activeTask.webSearch || 'auto' } : { prompt: text, pair, effort }),
      signal: myAbort.signal,
    });
    if (token !== state.runToken) return; // switched away mid-send: the run continues server-side, UI is someone else's now
    if (res.status === 409) {
      // A run is already in progress for this session (another tab, or a stream we lost):
      // attach to it and replay instead of showing an error.
      try { res.body?.cancel(); } catch { /* ignore */ }
      completed = await reattach(token);
      if (token !== state.runToken) return;
    } else if (!res.ok) {
      let msg = `Request failed (${res.status})`;
      try { const j = await res.json(); if (j?.message) msg = j.message; } catch { /* ignore */ }
      showError(msg);
      completed = true;
    } else if ((res.headers.get('content-type') || '').includes('ndjson') && res.body) {
      completed = await consumeStream(res, token);
    } else {
      const data = await res.json();
      if (token !== state.runToken) return;
      handleEvent({ type: 'done', ok: !data.error, message: data.message, ...data });
      completed = true;
    }
  } catch (err) {
    if (token !== state.runToken) return;
    if (err?.name !== 'AbortError') netError = err?.message || 'Connection interrupted.';
  }
  if (token !== state.runToken) return;
  if (!completed && state.durable && !myAbort.signal.aborted) {
    // Mobile backgrounding or a network blip: the durable run kept going — reattach and replay.
    completed = await reattach(token);
    if (token !== state.runToken) return;
  }
  if (!completed) {
    // Stopped, or the stream dropped without a final payload: load the stored transcript.
    await refreshTask();
    if (token !== state.runToken) return;
    if (state.activeTask?.status === 'running') { await finishRun(token); startPolling(); return; }
    if (netError) showError(`${netError} The session was reloaded.`);
  }
  await finishRun(token);
}

function autoGrow() {
  promptEl.style.height = 'auto';
  promptEl.style.height = `${Math.min(promptEl.scrollHeight, Math.round(window.innerHeight * 0.4))}px`;
}
promptEl.addEventListener('input', autoGrow);
promptEl.placeholder = PLACEHOLDER.dock;
if (homePromptEl) homePromptEl.placeholder = PLACEHOLDER.home;
$('[data-ws-form]').addEventListener('submit', (e) => { e.preventDefault(); runPrompt(); });
promptEl.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); runPrompt(); }
});

/* ---------- Opening sessions, live reattach, polling ---------- */
async function refreshTask() {
  if (!state.activeTask) return null;
  const forId = state.activeTask.id;
  const r = await api(`/api/workspace/tasks/${forId}`);
  if (!r.ok || !r.data) return null;
  if (state.activeTask?.id !== forId) return null; // switched mid-fetch: don't clobber the new session
  mergeTask(r.data.task);
  state.files = r.data.files || [];
  state.messages = r.data.messages || [];
  state.stats = r.data.stats;
  state.subagents = (r.data.subagents || []).map(normSub);
  state.predicted = r.data.runtime || state.predicted;
  return r.data;
}

function stopPolling() { clearInterval(state.pollTimer); state.pollTimer = null; }
function startPolling() {
  stopPolling();
  const id = state.activeTask?.id;
  state.pollTimer = setInterval(async () => {
    if (!state.activeTask || state.activeTask.id !== id || state.running) { stopPolling(); return; }
    const d = await refreshTask();
    renderThread(); renderAgents(); renderStats(); renderTasks();
    if (!d || d.task.status !== 'running') { stopPolling(); state.changes = null; if (inspectorOpen()) refreshTab(state.activeTab); }
  }, 3000);
}

async function selectTask(taskId) {
  setDrawer(false);
  // Detach from the previous task's stream: its durable run keeps going server-side and can be
  // reattached later; token + taskId guards drop any late events for it in this view.
  if (state.running && state.activeTask) state.runningByTask[state.activeTask.id] = true;
  state.runToken++;
  const token = state.runToken;
  state.abortCtrl?.abort();
  state.abortCtrl = null;
  state.running = false;
  stopPolling();
  const r = await api(`/api/workspace/tasks/${taskId}`);
  if (token !== state.runToken) return; // a newer selectTask superseded this one
  if (!r.ok || !r.data) return;
  state.activeTask = r.data.task;
  state.running = Boolean(state.runningByTask[taskId]);
  if (!r.data.live) { state.running = false; state.runningByTask[taskId] = false; }
  state.files = r.data.files || [];
  state.messages = r.data.messages || [];
  state.stats = r.data.stats;
  state.subagents = (r.data.subagents || []).map(normSub);
  state.predicted = r.data.runtime || null;
  state.runtime = null;
  state.changes = null;
  state.tree = null;
  state.paused = null;
  state.activeFilePath = null;
  state.viewer = { path: null, content: '', editing: false };
  state.lastSeq = 0;
  setView('session');
  syncSessionControls();
  syncRuntimeChip();
  renderTasks();
  renderStats();
  renderThread();
  renderAgents();
  if (!isChatTask(state.activeTask)) {
    renderTerminal();
    syncDiffCount();
    openFile(null, false);
  } else if (inspectorOpen() && state.activeTab !== 'telemetry') setInspector(false);
  if (inspectorOpen()) refreshTab(state.activeTab);
  if (r.data.live) {
    state.runningByTask[taskId] = true;
    if (state.durable) {
      state.abortCtrl = new AbortController();
      setRunningUI(true);
      renderThread();
      // Messages are already loaded; replay only re-applies live state (deduped by id).
      await reattach(token);
      await finishRun(token);
    } else {
      state.running = false;
      startPolling();
    }
  }
}

/* ---------- New session modal & GitHub picker ---------- */
const ghPicker = $('[data-gh-picker]');
async function loadGhPicker() {
  if (!ghPicker) return;
  if (!state.providers.github) { ghPicker.hidden = true; return; }
  ghPicker.hidden = false;
  if (!state.ghRepos) {
    ghPicker.innerHTML = '<span class="ide-envhint">Loading your GitHub repos…</span>';
    const r = await api('/api/workspace/github-repos');
    state.ghRepos = r.ok && Array.isArray(r.data?.repos) ? r.data.repos : [];
  }
  if (!state.ghRepos.length) {
    ghPicker.innerHTML = '<span class="ide-envhint">No repos returned — enter owner/repo above.</span>';
    return;
  }
  ghPicker.innerHTML = '';
  state.ghRepos.slice(0, 10).forEach((repo) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ide-gh-chip';
    b.textContent = repo.fullName + (repo.private ? ' · private' : '');
    b.addEventListener('click', () => { const inp = $('#nt-repo'); if (inp) inp.value = repo.fullName; });
    ghPicker.append(b);
  });
}

function openNewModal() {
  modalErr.hidden = true;
  modalForm.reset();
  modal.showModal();
  loadGhPicker();
}
$$('[data-ws-new]').forEach((b) => b.addEventListener('click', openNewModal));
$$('[data-ws-modal-close]').forEach((b) => b.addEventListener('click', () => modal.close()));

modalForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  modalErr.hidden = true;
  const fd = Object.fromEntries(new FormData(modalForm));
  const submitBtn = $('[data-ws-modal-submit]');
  submitBtn.disabled = true; submitBtn.textContent = fd.repo ? 'Importing…' : 'Creating…';
  const r = await api('/api/workspace/tasks', {
    method: 'POST',
    body: {
      title: fd.title || '',
      template: fd.template || 'web',
      repo: fd.repo || '',
      pair: state.pairCtrl?.value || state.homePairCtrl?.value || 'albireo/mira',
      effort: state.effortCtrl?.value || state.homeEffortCtrl?.value || 'medium',
      runtime: 'auto',
    },
  });
  submitBtn.disabled = false; submitBtn.textContent = 'Create session';
  if (!r.ok || !r.data?.task) {
    modalErr.hidden = false;
    modalErr.textContent = r.data?.message || 'Could not create session.';
    return;
  }
  modal.close();
  state.tasks.unshift(r.data.task);
  await selectTask(r.data.task.id);
  if (r.data.import && r.data.import.total > r.data.import.imported) {
    showError(`Imported ${r.data.import.imported} of ${r.data.import.total} files from ${fd.repo || 'the repository'} (large or generated files were skipped).`);
  }
});

/* ---------- Environment, runtimes & keys ---------- */
function syncEnvBadges() {
  ['github', 'e2b', 'daytona', 'vm_url', 'openrouter'].forEach((prov) => {
    const info = state.providers[prov];
    const badge = $(`[data-env-badge="${prov}"]`);
    const remBtn = $(`[data-env-remove="${prov}"]`);
    if (badge) {
      badge.textContent = info ? `Connected (••••${info.last4})` : prov === 'github' ? 'Not connected' : 'Optional';
      badge.classList.toggle('ide-badge--ok', Boolean(info));
    }
    if (remBtn) remBtn.hidden = !info;
  });
  state.runtimes = { ...state.runtimes, e2b: Boolean(state.providers.e2b) || Boolean(state.runtimes.platformE2b), daytona: Boolean(state.providers.daytona), vm_url: Boolean(state.providers.vm_url) };
  syncRuntimeChip();
  const card = $('[data-ws-runtime-card]');
  if (card) {
    card.hidden = !state.activeTask;
    const pref = state.activeTask?.runtime || 'auto';
    $$('[data-ws-runtime-pick] input').forEach((inp) => {
      inp.checked = inp.value === pref;
      const ok = inp.value === 'auto' || inp.value === 'virtual'
        || (inp.value === 'e2b' && state.runtimes.e2b)
        || (inp.value === 'daytona' && state.runtimes.daytona)
        || (inp.value === 'orbit' && (state.runtimes.vm_url || state.runtimes.orbit));
      inp.disabled = !ok;
      inp.closest('label').classList.toggle('is-off', !ok);
    });
    const sub = $('[data-ws-runtime-sub]');
    if (sub) sub.textContent = state.activeTask ? `Now: ${runtimeLabel()}` : '';
  }
}
function openEnvModal() {
  syncEnvBadges();
  if (envStatusEl) envStatusEl.textContent = '';
  if (!envModal.open) envModal.showModal();
}
$$('[data-ws-env]').forEach((b) => b.addEventListener('click', openEnvModal));
$$('[data-ws-env-close]').forEach((b) => b.addEventListener('click', () => envModal?.close()));

$$('[data-ws-runtime-pick] input').forEach((inp) => inp.addEventListener('change', async () => {
  if (!state.activeTask || !inp.checked) return;
  const r = await api(taskUrl(), { method: 'PATCH', body: { runtime: inp.value } });
  if (!r.ok) { if (envStatusEl) envStatusEl.textContent = r.data?.message || 'Could not change runtime.'; return; }
  mergeTask(r.data.task);
  state.predicted = r.data.runtime || state.predicted;
  state.runtime = null;
  state.activeTask.runtimeKind = r.data.runtime?.kind || state.activeTask.runtimeKind;
  state.tree = null;
  state.changes = null;
  syncEnvBadges();
  renderTerminal();
  if (envStatusEl) envStatusEl.textContent = `Next run uses ${RUNTIME_LABEL[r.data.runtime?.kind] || inp.value}.`;
}));

$$('[data-env-form]').forEach((form) => {
  const prov = form.dataset.envForm;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const key = form.key.value.trim();
    if (!key) return;
    if (envStatusEl) envStatusEl.textContent = `Saving ${prov}…`;
    const r = await api(`/api/provider-keys/${prov}`, { method: 'PUT', body: { key } });
    if (r.ok) {
      state.providers[prov] = { last4: r.data.last4, updatedAt: new Date().toISOString() };
      if (prov === 'github') state.ghRepos = null;
      form.reset();
      syncEnvBadges();
      if (envStatusEl) envStatusEl.textContent = `Connected ${prov} (••••${r.data.last4}).`;
    } else if (envStatusEl) envStatusEl.textContent = r.data?.message || `Could not save ${prov}.`;
  });
});
$$('[data-env-remove]').forEach((btn) => {
  const prov = btn.dataset.envRemove;
  btn.addEventListener('click', async () => {
    const r = await api(`/api/provider-keys/${prov}`, { method: 'DELETE' });
    if (r.ok) {
      delete state.providers[prov];
      if (prov === 'github') state.ghRepos = null;
      syncEnvBadges();
      if (envStatusEl) envStatusEl.textContent = `Disconnected ${prov}.`;
    }
  });
});

// Session composer "+": add a file to the workspace (opens Files with the new-file prompt).
$('[data-ws-attach]')?.addEventListener('click', () => {
  if (!state.activeTask) return;
  setTab('files');
  $('[data-ws-newfile]')?.click();
});

// The session header and composer float (frosted) over the thread: keep its padding in sync with their size.
(() => {
  const center = $('.ide-center');
  const top = $('[data-ws-top]');
  const dock = $('.ide-dock');
  if (!center || !top || !dock || !('ResizeObserver' in window)) return;
  const ro = new ResizeObserver(() => {
    const stick = nearBottom();
    center.style.setProperty('--ide-top-h', `${top.offsetHeight}px`);
    center.style.setProperty('--ide-dock-h', `${dock.offsetHeight}px`);
    if (stick) threadEl.scrollTop = threadEl.scrollHeight;
  });
  ro.observe(top);
  ro.observe(dock);
})();

/* ---------- Home launcher ---------- */
async function launchFromHome(promptText, tplOverride = null) {
  const text = (promptText || homePromptEl.value || '').trim();
  if (!text) return;
  const tpl = tplOverride || state.homeTemplate || 'web';
  const title = text.length > 52 ? `${text.slice(0, 52).trim()}…` : text;
  homePromptEl.value = '';
  if (state.homeMode === 'chat') {
    // Chat: no files, no VM — the server titles the chat from the prompt.
    const webSearch = state.homeWebCtrl?.value || 'auto';
    const rc = await api('/api/workspace/tasks', {
      method: 'POST',
      body: { mode: 'chat', prompt: text, webSearch, pair: state.homePairCtrl?.value || 'albireo/mira', effort: state.homeEffortCtrl?.value || 'medium' },
    });
    if (!rc.ok || !rc.data?.task) { homePromptEl.value = text; return; }
    state.tasks.unshift(rc.data.task);
    await selectTask(rc.data.task.id);
    runPrompt(text);
    return;
  }
  const r = await api('/api/workspace/tasks', {
    method: 'POST',
    body: { title, template: tpl, pair: state.homePairCtrl?.value || 'albireo/mira', effort: state.homeEffortCtrl?.value || 'medium', subagentPolicy: state.homePolicyCtrl?.value || 'auto', runtime: 'auto' },
  });
  if (!r.ok || !r.data?.task) { homePromptEl.value = text; return; }
  state.tasks.unshift(r.data.task);
  await selectTask(r.data.task.id);
  runPrompt(text);
}
$('[data-ws-home-form]')?.addEventListener('submit', (e) => { e.preventDefault(); launchFromHome(); });
homePromptEl?.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); launchFromHome(); }
});
$$('[data-home-quick]').forEach((b) => b.addEventListener('click', () => launchFromHome(b.dataset.homeQuick, b.dataset.homeTpl || null)));

/* ---------- Command palette (⌘K) ---------- */
let palItems = [];
let palIdx = 0;
function paletteSource() {
  const items = [
    { label: 'New session', hint: 'Start from a template or GitHub repo', run: () => openNewModal() },
    { label: 'Toggle inspector', hint: '⌘\\', run: () => setInspector(!inspectorOpen()) },
    { label: 'Environment & runtimes', hint: 'VMs, GitHub, keys', run: openEnvModal },
  ];
  items.push({ label: state.homeMode === 'chat' ? 'New code session' : 'New chat', hint: 'Home', run: () => { setView('home'); setHomeMode(state.homeMode === 'chat' ? 'code' : 'chat'); } });
  if (state.activeTask && isChat()) items.push({ label: 'Open Sources & Metrics', hint: 'Chat', run: () => setTab('telemetry') });
  if (state.activeTask && !isChat()) {
    [['diff', 'Changes'], ['agents', 'Subagents'], ['terminal', 'Terminal'], ['files', 'Files'], ['preview', 'Preview'], ['telemetry', 'Metrics']]
      .forEach(([tab, name]) => items.push({ label: `Open ${name}`, hint: 'Inspector', run: () => setTab(tab) }));
    if (state.running) {
      items.push({ label: state.paused ? 'Resume run' : 'Pause run', hint: 'Run control', run: () => control(state.paused ? 'resume' : 'pause') });
      items.push({ label: 'Promote to Lead', hint: 'Run control', run: () => control('promote') });
      items.push({ label: 'Stop run', hint: 'Run control', run: stopRun });
    }
    filePaths().slice(0, 400).forEach((p) => items.push({ label: p, hint: 'File', run: () => openFile(p) }));
  }
  state.tasks.forEach((t) => items.push({ label: t.title, hint: `${isChatTask(t) ? 'Chat' : 'Session'} · ${relTime(t.updatedAt)}`, run: () => selectTask(t.id) }));
  return items;
}
function renderPalette() {
  const q = $('[data-ws-palette-q]').value.trim().toLowerCase();
  const list = $('[data-ws-palette-list]');
  const all = paletteSource();
  palItems = (q ? all.filter((it) => `${it.label} ${it.hint}`.toLowerCase().includes(q)) : all).slice(0, 60);
  palIdx = Math.min(palIdx, Math.max(0, palItems.length - 1));
  list.innerHTML = '';
  palItems.forEach((it, i) => {
    const li = document.createElement('li');
    li.className = 'ide-palette__item' + (i === palIdx ? ' is-active' : '');
    li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', String(i === palIdx));
    li.innerHTML = `<span>${esc(it.label)}</span><em>${esc(it.hint)}</em>`;
    li.addEventListener('click', () => runPaletteItem(i));
    list.append(li);
  });
  if (!palItems.length) list.innerHTML = '<li class="ide-palette__empty">No matches</li>';
  list.children[palIdx]?.scrollIntoView({ block: 'nearest' });
}
function runPaletteItem(i) {
  const it = palItems[i];
  palette.close();
  it?.run();
}
function openPalette(prefill = '') {
  if (!palette || palette.open) return;
  palIdx = 0;
  $('[data-ws-palette-q]').value = prefill;
  palette.showModal();
  renderPalette();
  $('[data-ws-palette-q]').focus();
}
$('[data-ws-palette-q]')?.addEventListener('input', () => { palIdx = 0; renderPalette(); });
$('[data-ws-palette-q]')?.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { e.preventDefault(); palIdx = Math.min(palItems.length - 1, palIdx + 1); renderPalette(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); palIdx = Math.max(0, palIdx - 1); renderPalette(); }
  else if (e.key === 'Enter') { e.preventDefault(); runPaletteItem(palIdx); }
});
palette?.addEventListener('click', (e) => { if (e.target === palette) palette.close(); });
$$('[data-ws-palette-open]').forEach((b) => b.addEventListener('click', () => openPalette()));

/* ---------- Global shortcuts: ⌘K palette, ⌘P files, ⌘\ inspector, Esc ---------- */
document.addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey;
  const k = e.key.toLowerCase();
  if (mod && k === 'k') { e.preventDefault(); openPalette(); return; }
  if (mod && k === 'p' && state.activeTask && !isChat()) {
    e.preventDefault();
    setTab('files');
    const filter = $('[data-file-filter]');
    filter?.focus(); filter?.select();
    return;
  }
  if (mod && e.key === '\\') { e.preventDefault(); if (isChat() && !inspectorOpen()) setTab('telemetry'); else setInspector(!inspectorOpen()); return; }
  if (e.key === 'Escape') {
    if (document.querySelector('dialog[open]')) return; // dialogs close themselves
    if (openSelects.size) return;
    if (sideEl.classList.contains('is-open')) { setDrawer(false); return; }
    if (inspectorOpen() && (isMobile() || !state.viewer.editing)) { setInspector(false); promptEl?.focus(); }
  }
});

/* ---------- Bootstrap ---------- */
async function boot() {
  let r;
  try { r = await api('/api/workspace/bootstrap'); } catch { r = { ok: false, status: 0, data: null }; }
  if (r.status === 401) { location.replace('signin.html'); return; }
  if (!r.ok || !r.data) {
    $('[data-ws-gate-title]').textContent = 'Could not open workspace';
    $('[data-ws-gate-text]').textContent = 'Check your connection or sign in again.';
    $('[data-ws-gate-actions]').hidden = false;
    return;
  }

  const { user, tasks, pairs, skyPairs, plan, providers, runtimes, durable } = r.data;
  state.user = user || { name: '', email: '' };
  state.providers = providers || {};
  state.runtimes = runtimes || {};
  state.durable = Boolean(durable);
  syncEnvBadges();

  if (state.user.email) {
    $('[data-ws-email]').textContent = state.user.email;
    $('[data-ws-avatar]').textContent = (state.user.name || state.user.email)[0].toUpperCase();
  }
  if (plan && plan.tier && plan.tier !== 'free') {
    const label = ({ pro: 'Go', ultra: 'Max', power: 'Power', starter: 'Starter' })[plan.tier] || (plan.tier.charAt(0).toUpperCase() + plan.tier.slice(1));
    const pill = $('[data-ws-plan]');
    pill.hidden = false;
    pill.textContent = label;
    $('[data-ws-plan-sub]').textContent = plan.comped ? `${label} · complimentary` : `${label} tier`;
  }

  const pairItems = [];
  if (pairs?.length) {
    pairItems.push({ group: 'Albireo pairs' });
    pairs.forEach((p) => pairItems.push({ value: p.id, label: p.id.replace('albireo/', ''), meta: p.label, icon: pairIconHtml(p.id, p.lead) }));
  }
  if (skyPairs?.length) {
    pairItems.push({ group: 'Your Sky pairs' });
    skyPairs.forEach((s) => pairItems.push({ value: `sky/${s.slug}`, label: `sky/${s.slug}`, meta: s.dial, icon: tierIconHtml('sky') || modelIconHtml(s.leadModel, s.slug) }));
  }

  const patchTask = async (body) => {
    if (!state.activeTask) return;
    const res = await api(taskUrl(), { method: 'PATCH', body });
    if (res.ok) mergeTask(res.data.task);
  };
  state.pairCtrl = mountSelect($('[data-cselect="pair"]'), pairItems, 'albireo/mira', (v) => patchTask({ pair: v }));
  state.effortCtrl = mountSelect($('[data-cselect="effort"]'), EFFORT_OPTIONS, 'medium', (v) => patchTask({ effort: v }));
  state.policyCtrl = mountSelect($('[data-cselect="policy"]'), POLICY_OPTIONS, 'auto', (v) => patchTask({ subagentPolicy: v }));
  state.policyCtrl2 = mountSelect($('[data-cselect="policy2"]'), POLICY_OPTIONS, 'auto', (v) => patchTask({ subagentPolicy: v }));
  state.homePairCtrl = mountSelect($('[data-cselect="homePair"]'), pairItems, 'albireo/mira');
  state.homeEffortCtrl = mountSelect($('[data-cselect="homeEffort"]'), EFFORT_OPTIONS, 'medium');
  state.homePolicyCtrl = mountSelect($('[data-cselect="homePolicy"]'), POLICY_OPTIONS, 'auto');
  state.webCtrl = mountSelect($('[data-cselect="web"]'), WEB_OPTIONS, 'auto', async (v) => { await patchTask({ webSearch: v }); syncSubtitle(); });
  state.homeWebCtrl = mountSelect($('[data-cselect="homeWeb"]'), WEB_OPTIONS, store.get('ws.homeWeb') || 'auto', (v) => store.set('ws.homeWeb', v));
  state.homeMode = store.get('ws.homeMode') === 'chat' ? 'chat' : 'code';

  state.tasks = Array.isArray(tasks) ? tasks : [];
  gate.hidden = true;
  appEl.hidden = false;

  // Land on Home (composer + Recent feed); jump straight back in only when the latest run is still live.
  if (state.tasks[0]?.status === 'running') await selectTask(state.tasks[0].id);
  else setView('home');
}

// Returning to a backgrounded tab (phones suspend streams): pick the live run back up.
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !state.activeTask || state.running) return;
  if (state.activeTask.status === 'running') await selectTask(state.activeTask.id);
});

$('[data-ws-retry]').addEventListener('click', () => boot());
boot();
