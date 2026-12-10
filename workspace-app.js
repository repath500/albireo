// Albireo Live Coding Workspace client (/app.html) — Devin / T3 Code / Cursor inspired dark IDE.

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

  const syncTrigger = () => {
    if (!current) return;
    input.value = current.value;
    trigIc.innerHTML = current.icon || '';
    trigLabel.textContent = current.label;
    trigMeta.textContent = current.meta || '';
    trigMeta.hidden = !current.meta;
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
      const rect = trigger.getBoundingClientRect();
      root.classList.toggle('cselect--up', (window.innerHeight - rect.bottom) < 260 && rect.top > 200);
      root.classList.add('is-open'); menu.hidden = false; trigger.setAttribute('aria-expanded', 'true');
      openSelects.add(ctrl); setActive(current ? flatOptions.indexOf(current) : 0);
    },
    close() {
      if (!root.classList.contains('is-open')) return;
      root.classList.remove('is-open', 'cselect--up'); menu.hidden = true; trigger.setAttribute('aria-expanded', 'false');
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
          .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
        if (/^[-*]\s+/.test(trimmed)) {
          if (!inList) { html += '<ul>'; inList = true; }
          html += `<li>${fmt(trimmed.replace(/^[-*]\s+/, ''))}</li>`;
        } else {
          if (inList) { html += '</ul>'; inList = false; }
          if (trimmed) html += `<p>${fmt(line)}</p>`;
        }
      }
      if (inList) html += '</ul>';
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

/* ---------- State & DOM ---------- */
const $ = (s) => document.querySelector(s);
const state = {
  user: null,
  tasks: [],
  activeTask: null,
  files: [],
  messages: [],
  stats: null,
  activeFilePath: null,
  activeTab: 'files',
  fileFilter: '',
  running: false,
  liveStep: null,
  abortCtrl: null,
  pairCtrl: null,
  effortCtrl: null,
  homePairCtrl: null,
  homeEffortCtrl: null,
  homeTemplate: 'web',
  dirty: false,
  providers: {},
  ghRepos: null,
};

const gate = $('[data-ws-gate]');
const appEl = $('[data-ws-app]');
const sideEl = $('[data-ws-side]');
const rightEl = $('[data-ws-right]');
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
const edSave = $('[data-ed-save]');
const edDel = $('[data-ed-del]');
const edStatus = $('[data-ed-status]');
const diffEl = $('[data-ws-diff]');
const diffCountEl = $('[data-diff-count]');
const previewIframe = $('[data-ws-preview]');
const modal = $('[data-ws-modal]');
const modalForm = $('[data-ws-modal-form]');
const modalErr = $('[data-ws-modal-err]');
const envModal = $('[data-ws-env-modal]');
const envStatusEl = $('[data-ws-env-status]');

function showError(msg) {
  errEl.hidden = !msg;
  errEl.textContent = msg || '';
}

function updateGutter() {
  const n = Math.max(1, (edText.value || '').split('\n').length);
  const nums = [];
  for (let i = 1; i <= n; i++) nums.push(i);
  edGutter.textContent = nums.join('\n');
}
edText.addEventListener('scroll', () => { edGutter.scrollTop = edText.scrollTop; });

function setView(mode) {
  const isHome = mode === 'home';
  homeEl.hidden = !isHome;
  sessionEl.hidden = isHome;
  $('[data-ws-stat-pill]').hidden = isHome;
  if (isHome) {
    state.activeTask = null;
    $('[data-ws-crumb]').textContent = 'New session';
    $('[data-ws-repo]').hidden = true;
    rightEl.classList.add('is-collapsed');
    renderTasks();
    homePromptEl?.focus();
  } else if (!isMobile()) {
    rightEl.classList.remove('is-collapsed');
  } else {
    rightEl.classList.add('is-collapsed');
  }
}

function setTab(name) {
  state.activeTab = name;
  rightEl.classList.remove('is-collapsed');
  document.querySelectorAll('[data-ws-tab]').forEach((b) => {
    b.setAttribute('aria-selected', String(b.dataset.wsTab === name));
  });
  document.querySelectorAll('[data-ws-pane]').forEach((p) => {
    p.hidden = p.dataset.wsPane !== name;
  });
  if (name === 'diff') renderDiff();
  if (name === 'preview') renderPreview();
  if (name === 'telemetry') renderStats();
}
document.querySelectorAll('[data-ws-tab]').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.wsTab)));

$('[data-ws-toggle-side]')?.addEventListener('click', (e) => {
  const collapsed = sideEl.classList.toggle('is-collapsed');
  e.currentTarget.classList.toggle('is-on', !collapsed);
});
document.querySelectorAll('[data-ws-toggle-right]').forEach((b) => {
  b.addEventListener('click', () => {
    rightEl.classList.toggle('is-collapsed');
    if (isMobile()) setDrawer(false);
  });
});
$('[data-ws-close-right]')?.addEventListener('click', () => rightEl.classList.add('is-collapsed'));
document.querySelectorAll('[data-ws-go-home], [data-ws-new]').forEach((b) => {
  b.addEventListener('click', () => setDrawer(false));
});
document.querySelectorAll('[data-ws-go-home]').forEach((b) => {
  b.addEventListener('click', () => setView('home'));
});

// Phone layout: the sessions list is an off-canvas drawer and the inspector a full-screen sheet.

const mobileMq = window.matchMedia('(max-width: 1023px)');
function isMobile() { return window.matchMedia('(max-width: 1023px)').matches; }
function setDrawer(open) {
  const scrimEl = $('[data-ws-scrim]');
  const menuBtn = $('[data-ws-menu]');
  const on = open && isMobile();
  sideEl.classList.toggle('is-open', on);
  if (scrimEl) scrimEl.hidden = !on;
  menuBtn?.setAttribute('aria-expanded', String(on));
  document.body.classList.toggle('ide-lock', on);
}
$('[data-ws-menu]')?.addEventListener('click', () => setDrawer(!sideEl.classList.contains('is-open')));
$('[data-ws-scrim]')?.addEventListener('click', () => setDrawer(false));
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !isMobile()) return;
  if (sideEl.classList.contains('is-open')) setDrawer(false);
  else if (!rightEl.classList.contains('is-collapsed')) rightEl.classList.add('is-collapsed');
});
mobileMq.addEventListener('change', (e) => {
  if (!e.matches) setDrawer(false);
  else if (!homeEl.hidden) rightEl.classList.add('is-collapsed');
});

function renderTasks() {
  tasksUl.innerHTML = '';
  if (!state.tasks.length) {
    const li = document.createElement('li');
    li.className = 'ide-sessions__empty';
    li.textContent = 'No sessions yet';
    tasksUl.append(li);
    return;
  }
  state.tasks.forEach((t) => {
    const li = document.createElement('li');
    li.className = 'ide-sess' + (state.activeTask?.id === t.id ? ' is-on' : '');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ide-sess__btn';
    const dotCls = state.running && state.activeTask?.id === t.id ? 'ide-dot ide-dot--run' : 'ide-dot';
    btn.innerHTML = `
      <span class="${dotCls}"></span>
      <span class="ide-sess__info">
        <b>${esc(t.title)}</b>
        <em>${esc(relTime(t.updatedAt))} · ${esc(t.pair.replace('albireo/', ''))}</em>
      </span>
    `;
    btn.addEventListener('click', () => selectTask(t.id));

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'ide-sess__del';
    del.title = 'Delete session';
    del.textContent = '×';
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete session "${t.title}"?`)) return;
      await api(`/api/workspace/tasks/${t.id}`, { method: 'DELETE' });
      state.tasks = state.tasks.filter((x) => x.id !== t.id);
      if (state.activeTask?.id === t.id) {
        if (state.tasks.length) await selectTask(state.tasks[0].id);
        else setView('home');
      } else {
        renderTasks();
      }
    });
    li.append(btn, del);
    tasksUl.append(li);
  });
}

function renderFiles() {
  filesUl.innerHTML = '';
  const q = state.fileFilter.trim().toLowerCase();
  let changedFiles = 0;
  state.files.forEach((f) => {
    const dc = fileDiffCount(f);
    if (dc) changedFiles++;
    if (q && !f.path.toLowerCase().includes(q)) return;
    const li = document.createElement('li');
    li.className = 'ide-file' + (state.activeFilePath === f.path ? ' is-on' : '');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ide-file__btn';
    const statHtml = dc ? `<em class="ide-diffstat"><b>+${dc.added}</b>${dc.removed ? ` <s>−${dc.removed}</s>` : ''}</em>` : '';
    btn.innerHTML = `<svg class="ide-file__ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2h5l3 3v9H4V2z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg><span class="ide-file__name">${esc(f.path)}</span>${statHtml}`;
    btn.addEventListener('click', () => openFile(f.path, true));
    li.append(btn);
    filesUl.append(li);
  });
  diffCountEl.textContent = String(changedFiles);
  diffCountEl.hidden = changedFiles === 0;
}

$('[data-file-filter]')?.addEventListener('input', (e) => {
  state.fileFilter = e.target.value || '';
  renderFiles();
});

function openFile(path, switchToFiles = true) {
  const f = state.files.find((x) => x.path === path);
  state.activeFilePath = f ? f.path : null;
  state.dirty = false;
  edPath.textContent = f ? f.path : 'Select a file';
  edText.value = f ? f.content : '';
  edText.disabled = !f;
  edSave.disabled = !f;
  edDel.disabled = !f;
  edStatus.textContent = '';
  updateGutter();
  renderFiles();
  if (switchToFiles && state.activeTab !== 'files') setTab('files');
}

function renderStats() {
  const st = state.stats || { costUsd: 0, turns: 0, leadTurns: 0, sidekickTurns: 0, cacheHitPct: 0 };
  const sidePct = st.turns ? Math.round((st.sidekickTurns / st.turns) * 100) : 0;
  $('[data-st-cost]').textContent = `$${st.costUsd.toFixed(4)}`;
  $('[data-st-cache]').textContent = st.turns ? `${st.cacheHitPct}% cache` : '0 turns';
  $('[data-m-cost]').textContent = `$${st.costUsd.toFixed(4)}`;
  $('[data-m-turns]').textContent = String(st.turns);
  $('[data-m-side]').textContent = st.turns ? `${sidePct}%` : '—';
  $('[data-m-cache]').textContent = st.turns ? `${st.cacheHitPct}%` : '—';
  $('[data-m-split]').textContent = `${st.leadTurns} Lead · ${st.sidekickTurns} Sidekick`;
  $('[data-m-side-bar]').style.width = `${sidePct}%`;

  const mf = $('[data-m-files]');
  if (mf) {
    mf.innerHTML = '';
    const changed = state.files.map((f) => ({ f, dc: fileDiffCount(f) })).filter((x) => x.dc);
    if (!changed.length) {
      mf.innerHTML = '<li class="ide-mfiles__empty">No modified files yet</li>';
    } else {
      changed.forEach(({ f, dc }) => {
        const li = document.createElement('li');
        li.innerHTML = `<code>${esc(f.path)}</code><em class="ide-diffstat"><b>+${dc.added}</b>${dc.removed ? ` <s>−${dc.removed}</s>` : ''}</em>`;
        li.addEventListener('click', () => { openFile(f.path, false); setTab('diff'); });
        mf.append(li);
      });
    }
  }
}

/* ---------- Devin / T3 Code style Thread Renderer ---------- */
function renderThread() {
  threadEl.innerHTML = '';
  const inner = document.createElement('div');
  inner.className = 'ide-thread__in';

  if (!state.messages.length && !state.running) {
    const empty = document.createElement('div');
    empty.className = 'ide-empty';
    empty.innerHTML = `
      <img src="img/albireo-mark.svg" alt="" width="24" height="24">
      <h2>Session ready</h2>
      <p>Your files are loaded in the right pane. Ask Lead + Sidekick to inspect, edit, or build.</p>
    `;
    inner.append(empty);
  }

  // Group consecutive tool steps into Devin-style collapsible "Worked for Xs · N steps" accordions
  let i = 0;
  while (i < state.messages.length) {
    const m = state.messages[i];
    let meta = {};
    try { meta = m.metaJson ? JSON.parse(m.metaJson) : {}; } catch { /* ignore */ }

    if (m.kind === 'user') {
      const div = document.createElement('div');
      div.className = 'ide-msg ide-msg--you';
      const initial = (state.user?.email || 'Y')[0].toUpperCase();
      div.innerHTML = `
        <span class="ide-msg__av">${esc(initial)}</span>
        <div class="ide-msg__col">
          <div class="ide-msg__head"><b>You</b><span class="ide-msg__time">${esc(relTime(m.createdAt))}</span></div>
          <div class="ide-msg__bubble">${renderMarkdown(m.content)}</div>
        </div>
      `;
      inner.append(div);
      i++;
      continue;
    }

    if (m.kind === 'tool' || (m.kind === 'assistant' && meta.interim)) {
      const group = [];
      let totalMs = 0;
      while (i < state.messages.length) {
        const cur = state.messages[i];
        let cm = {};
        try { cm = cur.metaJson ? JSON.parse(cur.metaJson) : {}; } catch { /* ignore */ }
        if (cur.kind === 'tool' || (cur.kind === 'assistant' && cm.interim)) {
          if (typeof cm.latencyMs === 'number') totalMs += cm.latencyMs;
          group.push({ msg: cur, meta: cm });
          i++;
        } else break;
      }
      const toolCount = group.filter((x) => x.msg.kind === 'tool').length;
      const secLabel = totalMs >= 1000 ? `Worked for ${(totalMs / 1000).toFixed(1)}s` : 'Worked';
      const det = document.createElement('details');
      det.className = 'ide-work';
      if (state.running && i >= state.messages.length) det.open = true;
      const sum = document.createElement('summary');
      sum.innerHTML = `<svg class="ide-work__chev" viewBox="0 0 12 12"><path d="M4.5 3l3 3-3 3"/></svg><span>${secLabel} · ${toolCount || group.length} step${(toolCount || group.length) === 1 ? '' : 's'}</span>`;
      det.append(sum);

      const rail = document.createElement('div');
      rail.className = 'ide-work__rail';
      group.forEach(({ msg, meta: cm }) => {
        if (msg.kind === 'assistant') {
          const note = document.createElement('div');
          note.className = 'ide-work__note';
          note.textContent = msg.content;
          rail.append(note);
        } else {
          const row = document.createElement('div');
          row.className = 'ide-step' + (cm.path ? ' is-clickable' : '') + (cm.ok === false ? ' is-fail' : '');
          const dot = msg.role === 'lead' ? 'ide-dot ide-dot--lead' : 'ide-dot ide-dot--side';
          const shortModel = (msg.model || '').split('/')[1] || '';
          const stat = cm.diff ? `<em class="ide-diffstat"><b>+${cm.diff.added}</b>${cm.diff.removed ? ` <s>−${cm.diff.removed}</s>` : ''}</em>` : `<span class="ide-step__model">${esc(shortModel)}</span>`;
          row.innerHTML = `<span class="${dot}"></span><span class="ide-step__txt">${esc(msg.content)}</span>${stat}`;
          if (cm.path) {
            row.addEventListener('click', () => {
              if (state.files.some((f) => f.path === cm.path)) openFile(cm.path, true);
            });
          }
          rail.append(row);
        }
      });
      det.append(rail);
      inner.append(det);
      continue;
    }

    if (m.kind === 'error') {
      const div = document.createElement('div');
      div.className = 'ide-err';
      div.textContent = m.content;
      inner.append(div);
      i++;
      continue;
    }

    // Final assistant message
    const div = document.createElement('div');
    div.className = 'ide-msg ide-msg--ai';
    const shortModel = (m.model || '').split('/')[1] || m.model || '';
    const isLead = m.role === 'lead';
    const roleTag = isLead ? 'Lead' : 'Sidekick';
    const reason = m.reason ? `<span class="ide-reason">${esc(m.reason.replace(/_/g, ' '))}</span>` : '';
    const ms = meta.latencyMs ? `${(meta.latencyMs / 1000).toFixed(1)}s` : '';
    const cost = typeof meta.costUsd === 'number' && meta.costUsd > 0 ? `$${meta.costUsd.toFixed(4)}` : '';
    const foot = [ms, cost].filter(Boolean).join(' · ');
    div.innerHTML = `
      <span class="ide-msg__ic">${modelIconHtml(m.model, shortModel)}</span>
      <div class="ide-msg__col">
        <div class="ide-msg__head">
          <span class="ide-role ${isLead ? 'ide-role--lead' : 'ide-role--side'}">${roleTag}</span>
          <b>${esc(shortModel)}</b>
          ${reason}
          ${foot ? `<span class="ide-msg__time">${esc(foot)}</span>` : ''}
        </div>
        <div class="ide-msg__body">${renderMarkdown(m.content)}</div>
      </div>
    `;
    inner.append(div);
    i++;
  }

  if (state.running) {
    const live = document.createElement('div');
    live.className = 'ide-live';
    const ls = state.liveStep;
    const label = ls
      ? `${ls.role === 'lead' ? 'Lead' : 'Sidekick'} · ${(ls.model || '').split('/')[1] || ls.model} (${(ls.reason || '').replace(/_/g, ' ')})`
      : 'Routing to Lead + Sidekick…';
    live.innerHTML = `<span class="ide-dot ide-dot--run"></span><span>${esc(label)}</span>`;
    inner.append(live);
  }

  threadEl.append(inner);
  threadEl.scrollTop = threadEl.scrollHeight;
}

function renderDiff() {
  diffEl.innerHTML = '';
  const modified = state.files.filter((f) => f.content !== f.originalContent);
  if (!modified.length) {
    diffEl.innerHTML = '<p class="ide-diff__empty">No file changes in this session yet.</p>';
    return;
  }
  modified.forEach((f) => {
    const dc = fileDiffCount(f);
    const card = document.createElement('div');
    card.className = 'ide-diffcard';
    const lines = lineDiff(f.originalContent, f.content)
      .map((l) => `<div class="ide-dl ide-dl--${l.t === '+' ? 'add' : l.t === '-' ? 'del' : 'ctx'}"><span>${l.t}</span><code>${esc(l.s)}</code></div>`)
      .join('');
    card.innerHTML = `
      <div class="ide-diffcard__head"><code>${esc(f.path)}</code><em class="ide-diffstat"><b>+${dc.added}</b>${dc.removed ? ` <s>−${dc.removed}</s>` : ''}</em></div>
      <div class="ide-diffcard__lines">${lines}</div>
    `;
    diffEl.append(card);
  });
}

function renderPreview() {
  const htmlFile = state.files.find((f) => f.path === 'index.html') || state.files.find((f) => f.path.endsWith('.html'));
  if (!htmlFile) {
    previewIframe.srcdoc = '<!doctype html><body style="font-family:system-ui;padding:32px;color:#8b909a;background:#111214">No <code>index.html</code> in this session yet. Ask Albireo to create one, or switch to Files.</body>';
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

async function selectTask(taskId) {
  setDrawer(false);
  const r = await api(`/api/workspace/tasks/${taskId}`);
  if (!r.ok || !r.data) return;
  state.activeTask = r.data.task;
  state.files = r.data.files || [];
  state.messages = r.data.messages || [];
  state.stats = r.data.stats;
  setView('session');
  $('[data-ws-crumb]').textContent = state.activeTask.title;
  const repoBadge = $('[data-ws-repo]');
  if (state.activeTask.repo) { repoBadge.textContent = state.activeTask.repo; repoBadge.hidden = false; }
  else repoBadge.hidden = true;
  if (state.pairCtrl) state.pairCtrl.value = state.activeTask.pair;
  if (state.effortCtrl) state.effortCtrl.value = state.activeTask.effort;
  renderTasks();
  if (state.files.length) openFile(state.files[0].path, false);
  else openFile(null, false);
  renderStats();
  renderThread();
  if (state.activeTab === 'diff') renderDiff();
  if (state.activeTab === 'preview') renderPreview();
}

/* ---------- Editor Events ---------- */
edText.addEventListener('input', () => {
  state.dirty = true;
  edStatus.textContent = 'Unsaved';
  updateGutter();
});
edText.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault();
    const s = edText.selectionStart; const end = edText.selectionEnd;
    edText.value = edText.value.slice(0, s) + '  ' + edText.value.slice(end);
    edText.selectionStart = edText.selectionEnd = s + 2;
    state.dirty = true; edStatus.textContent = 'Unsaved';
    updateGutter();
  } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
    e.preventDefault(); saveActiveFile();
  }
});

async function saveActiveFile() {
  if (!state.activeTask || !state.activeFilePath) return;
  edSave.disabled = true; edStatus.textContent = 'Saving…';
  const r = await api(`/api/workspace/tasks/${state.activeTask.id}/files`, {
    method: 'PUT',
    body: { path: state.activeFilePath, content: edText.value },
  });
  edSave.disabled = false;
  if (r.ok && r.data?.files) {
    state.files = r.data.files;
    state.dirty = false;
    edStatus.textContent = 'Saved';
    renderFiles();
    if (state.activeTab === 'preview') renderPreview();
    if (state.activeTab === 'diff') renderDiff();
  } else {
    edStatus.textContent = 'Save failed';
  }
}
edSave.addEventListener('click', saveActiveFile);

edDel.addEventListener('click', async () => {
  if (!state.activeTask || !state.activeFilePath) return;
  if (!confirm(`Delete ${state.activeFilePath}?`)) return;
  const r = await api(`/api/workspace/tasks/${state.activeTask.id}/files?path=${encodeURIComponent(state.activeFilePath)}`, { method: 'DELETE' });
  if (r.ok && r.data?.files) {
    state.files = r.data.files;
    openFile(state.files[0]?.path || null, false);
  }
});

document.querySelectorAll('[data-ws-newfile]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    if (!state.activeTask) return;
    const p = prompt('New file path (e.g. src/utils.ts or styles.css):');
    if (!p || !p.trim()) return;
    const r = await api(`/api/workspace/tasks/${state.activeTask.id}/files`, {
      method: 'PUT',
      body: { path: p.trim(), content: '' },
    });
    if (r.ok && r.data?.files) {
      state.files = r.data.files;
      openFile(p.trim().replace(/^\/+/, ''), true);
      edText.focus();
    }
  });
});

$('[data-prev-reload]')?.addEventListener('click', renderPreview);

// Keyboard shortcut ⌘P to filter files
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'p') {
    const filter = $('[data-file-filter]');
    if (filter && state.activeTask) {
      e.preventDefault();
      setTab('files');
      filter.focus();
      filter.select();
    }
  }
});

/* ---------- New Session Modal & GitHub Picker ---------- */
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
    b.textContent = repo.fullName + (repo.private ? ' 🔒' : '');
    b.addEventListener('click', () => {
      const inp = $('#nt-repo');
      if (inp) inp.value = repo.fullName;
    });
    ghPicker.append(b);
  });
}

document.querySelectorAll('[data-ws-new]').forEach((b) => b.addEventListener('click', () => {
  modalErr.hidden = true;
  modalForm.reset();
  modal.showModal();
  loadGhPicker();
}));
document.querySelectorAll('[data-ws-modal-close]').forEach((b) => b.addEventListener('click', () => modal.close()));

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
      pair: state.pairCtrl?.value || state.homePairCtrl?.value || 'albireo/vega',
      effort: state.effortCtrl?.value || state.homeEffortCtrl?.value || 'medium',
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
});

/* ---------- Environment & Runtimes Modal ---------- */
function syncEnvBadges() {
  ['github', 'e2b', 'daytona', 'vm_url', 'openrouter'].forEach((prov) => {
    const info = state.providers[prov];
    const badge = $(`[data-env-badge="${prov}"]`);
    const remBtn = $(`[data-env-remove="${prov}"]`);
    if (badge) {
      if (info) {
        badge.textContent = `Connected (••••${info.last4})`;
        badge.classList.add('ide-badge--ok');
      } else {
        badge.textContent = prov === 'github' ? 'Not connected' : 'Optional';
        badge.classList.remove('ide-badge--ok');
      }
    }
    if (remBtn) remBtn.hidden = !info;
  });
  const activeRuntime = state.providers.vm_url ? 'Dedicated VM'
    : state.providers.daytona ? 'Daytona Sandbox'
    : state.providers.e2b ? 'E2B microVM'
    : 'Cloud Sandbox';
  $('[data-ws-env-label]').textContent = activeRuntime;
  const pill = $('[data-ws-env-pill]');
  if (pill) pill.textContent = `${activeRuntime} · Ready`;
}

document.querySelectorAll('[data-ws-env]').forEach((b) => b.addEventListener('click', () => {
  syncEnvBadges();
  if (envStatusEl) envStatusEl.textContent = '';
  envModal?.showModal();
}));
document.querySelectorAll('[data-ws-env-close]').forEach((b) => b.addEventListener('click', () => envModal?.close()));

document.querySelectorAll('[data-env-form]').forEach((form) => {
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
    } else {
      if (envStatusEl) envStatusEl.textContent = r.data?.message || `Could not save ${prov}.`;
    }
  });
});

document.querySelectorAll('[data-env-remove]').forEach((btn) => {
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

/* ---------- Streaming Agent Run + Stop ---------- */
function setRunningUI(on) {
  state.running = on;
  const icUp = sendBtn.querySelector('.ic-up');
  const icStop = sendBtn.querySelector('.ic-stop');
  if (icUp) icUp.hidden = on;
  if (icStop) icStop.hidden = !on;
  sendBtn.classList.toggle('is-stop', on);
  sendBtn.title = on ? 'Stop run' : 'Send (⌘↵)';
  sendBtn.setAttribute('aria-label', on ? 'Stop run' : 'Send');
}

function applyFilePatch(change) {
  if (!change || !change.path) return;
  if (change.content === null) {
    state.files = state.files.filter((f) => f.path !== change.path);
    if (state.activeFilePath === change.path) openFile(state.files[0]?.path || null, false);
  } else {
    const idx = state.files.findIndex((f) => f.path === change.path);
    const updated = { id: idx >= 0 ? state.files[idx].id : change.path, path: change.path, content: change.content, originalContent: change.originalContent ?? '' };
    if (idx >= 0) state.files[idx] = updated;
    else { state.files.push(updated); state.files.sort((a, b) => a.path.localeCompare(b.path)); }
    if (state.activeFilePath === change.path) {
      edText.value = change.content;
      state.dirty = false;
      edStatus.textContent = '';
      updateGutter();
    }
  }
  renderFiles();
  if (state.activeTab === 'diff') renderDiff();
  if (state.activeTab === 'preview') renderPreview();
}

async function runPrompt(promptOverride = null) {
  if (state.running) {
    state.abortCtrl?.abort();
    return;
  }
  if (!state.activeTask) return;
  const text = (promptOverride !== null ? promptOverride : promptEl.value).trim();
  if (!text) return;
  showError('');
  if (state.dirty) await saveActiveFile();

  if (promptOverride === null) promptEl.value = '';
  state.liveStep = null;
  state.abortCtrl = new AbortController();
  setRunningUI(true);
  renderTasks();
  renderThread();

  const pair = state.pairCtrl?.value || state.activeTask.pair;
  const effort = state.effortCtrl?.value || state.activeTask.effort;

  try {
    const res = await fetch(`/api/workspace/tasks/${state.activeTask.id}/run`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
      body: JSON.stringify({ prompt: text, pair, effort }),
      signal: state.abortCtrl.signal,
    });

    if (!res.ok) {
      let msg = `Request failed (${res.status})`;
      try { const j = await res.json(); if (j?.message) msg = j.message; } catch { /* ignore */ }
      showError(msg);
      return;
    }

    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/x-ndjson') && res.body) {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let ev;
          try { ev = JSON.parse(line); } catch { continue; }
          if (ev.type === 'step') {
            state.liveStep = ev;
            renderThread();
          } else if (ev.type === 'message' && ev.message) {
            state.messages.push(ev.message);
            if (ev.file) applyFilePatch(ev.file);
            renderThread();
          } else if (ev.type === 'done') {
            if (ev.task) {
              state.activeTask = ev.task;
              const idx = state.tasks.findIndex((t) => t.id === ev.task.id);
              if (idx >= 0) state.tasks[idx] = ev.task;
            }
            if (ev.files) state.files = ev.files;
            if (ev.messages) state.messages = ev.messages;
            if (ev.stats) state.stats = ev.stats;
            if (!ev.ok && ev.message) showError(ev.message);
          }
        }
      }
    } else {
      const data = await res.json();
      if (data.task) state.activeTask = data.task;
      if (data.files) state.files = data.files;
      if (data.messages) state.messages = data.messages;
      if (data.stats) state.stats = data.stats;
    }
  } catch (err) {
    if (err?.name !== 'AbortError') showError(err?.message || 'Connection interrupted.');
  } finally {
    state.abortCtrl = null;
    state.liveStep = null;
    setRunningUI(false);
    renderTasks();
    renderFiles();
    renderStats();
    renderThread();
    if (state.activeFilePath) {
      const updated = state.files.find((f) => f.path === state.activeFilePath);
      if (updated) { edText.value = updated.content; state.dirty = false; edStatus.textContent = ''; updateGutter(); }
    } else if (state.files.length) {
      openFile(state.files[0].path, false);
    }
    if (state.activeTab === 'diff') renderDiff();
    if (state.activeTab === 'preview') renderPreview();
  }
}

$('[data-ws-form]').addEventListener('submit', (e) => { e.preventDefault(); runPrompt(); });
promptEl.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); runPrompt(); }
});

// Home launcher form: creates a new session and immediately runs the first prompt!
async function launchFromHome(promptText, tplOverride = null) {
  const text = (promptText || homePromptEl.value || '').trim();
  if (!text) return;
  const tpl = tplOverride || state.homeTemplate || 'web';
  const title = text.length > 52 ? `${text.slice(0, 52).trim()}…` : text;
  const pair = state.homePairCtrl?.value || 'albireo/vega';
  const effort = state.homeEffortCtrl?.value || 'medium';
  homePromptEl.value = '';
  const r = await api('/api/workspace/tasks', {
    method: 'POST',
    body: { title, template: tpl, pair, effort },
  });
  if (!r.ok || !r.data?.task) return;
  state.tasks.unshift(r.data.task);
  await selectTask(r.data.task.id);
  runPrompt(text);
}

$('[data-ws-home-form]')?.addEventListener('submit', (e) => { e.preventDefault(); launchFromHome(); });
homePromptEl?.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); launchFromHome(); }
});
document.querySelectorAll('[data-home-quick]').forEach((b) => {
  b.addEventListener('click', () => launchFromHome(b.dataset.homeQuick, b.dataset.homeTpl || 'web'));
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

  const { user, tasks, pairs, skyPairs, plan, providers } = r.data;
  state.user = user || { name: '', email: '' };
  state.providers = providers || {};
  syncEnvBadges();

  if (state.user.email) {
    $('[data-ws-email]').textContent = state.user.email;
    $('[data-ws-avatar]').textContent = (state.user.name || state.user.email)[0].toUpperCase();
  }
  if (plan && plan.tier && plan.tier !== 'free') {
    const label = plan.tier.charAt(0).toUpperCase() + plan.tier.slice(1);
    const pill = $('[data-ws-plan]');
    pill.hidden = false;
    pill.textContent = label;
    $('[data-ws-plan-sub]').textContent = plan.comped ? `${label} · complimentary` : `${label} tier`;
  }

  const pairItems = [];
  if (pairs?.length) {
    pairItems.push({ group: 'Albireo pairs' });
    pairs.forEach((p) => {
      pairItems.push({ value: p.id, label: p.id.replace('albireo/', ''), meta: p.label, icon: pairIconHtml(p.id, p.lead) });
    });
  }
  if (skyPairs?.length) {
    pairItems.push({ group: 'Your Sky pairs' });
    skyPairs.forEach((s) => {
      pairItems.push({ value: `sky/${s.slug}`, label: `sky/${s.slug}`, meta: s.dial, icon: tierIconHtml('sky') || modelIconHtml(s.leadModel, s.slug) });
    });
  }

  const onSettingChange = async () => {
    if (!state.activeTask) return;
    await api(`/api/workspace/tasks/${state.activeTask.id}`, {
      method: 'PATCH',
      body: { pair: state.pairCtrl?.value, effort: state.effortCtrl?.value },
    });
  };
  state.pairCtrl = mountSelect($('[data-cselect="pair"]'), pairItems, 'albireo/vega', onSettingChange);
  state.effortCtrl = mountSelect($('[data-cselect="effort"]'), EFFORT_OPTIONS, 'medium', onSettingChange);
  state.homePairCtrl = mountSelect($('[data-cselect="homePair"]'), pairItems, 'albireo/vega');
  state.homeEffortCtrl = mountSelect($('[data-cselect="homeEffort"]'), EFFORT_OPTIONS, 'medium');

  state.tasks = Array.isArray(tasks) ? tasks : [];
  gate.hidden = true;
  appEl.hidden = false;

  if (state.tasks.length) {
    await selectTask(state.tasks[0].id);
  } else {
    setView('home');
  }
}

$('[data-ws-retry]').addEventListener('click', () => boot());
boot();
