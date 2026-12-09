// Albireo Live Coding Workspace client (/app.html).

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

// Fusion tier icons (img/tiers/); pairs without one fall back to the Lead's lab logo.
const TIERS = ['free', 'mira', 'altair', 'vega', 'deneb', 'rigel', 'sirius', 'sky'];
const pairTier = (id = '') => {
  const s = String(id).toLowerCase();
  if (s.startsWith('sky/') || s === 'albireo/sky') return 'sky';
  const k = s.replace('albireo/', '');
  return k.startsWith('free') ? 'free' : k;
};
const tierIconHtml = (pairId) => {
  const tier = pairTier(pairId);
  return TIERS.includes(tier) ? `<img class="tier-ic" src="img/tiers/${tier}.svg" alt="" aria-hidden="true">` : '';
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

/* ---------- Markdown renderer (safe, lightweight) ---------- */
function renderMarkdown(text) {
  const blocks = [];
  const raw = String(text || '');
  const parts = raw.split(/(```[\s\S]*?```)/g);
  for (const part of parts) {
    if (part.startsWith('```') && part.endsWith('```')) {
      const inner = part.slice(3, -3).replace(/^[a-z0-9_-]*\n/i, '');
      blocks.push(`<pre class="ws-code"><code>${esc(inner)}</code></pre>`);
    } else if (part.trim()) {
      const html = esc(part)
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
        .replace(/\n\n+/g, '</p><p>')
        .replace(/\n/g, '<br>');
      blocks.push(`<p>${html}</p>`);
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

/* ---------- Workspace State & DOM ---------- */
const $ = (s) => document.querySelector(s);
const state = {
  tasks: [],
  activeTask: null,
  files: [],
  messages: [],
  stats: null,
  activeFilePath: null,
  activeTab: 'code',
  running: false,
  pairCtrl: null,
  effortCtrl: null,
  dirty: false,
  providers: {},
  ghRepos: null,
};

const gate = $('[data-ws-gate]');
const appEl = $('[data-ws-app]');
const tasksUl = $('[data-ws-tasks]');
const filesUl = $('[data-ws-files]');
const threadEl = $('[data-ws-thread]');
const promptEl = $('#ws-prompt');
const sendBtn = $('[data-ws-send]');
const errEl = $('[data-ws-err]');
const edPath = $('[data-ed-path]');
const edText = $('[data-ed-text]');
const edSave = $('[data-ed-save]');
const edDel = $('[data-ed-del]');
const edStatus = $('[data-ed-status]');
const diffEl = $('[data-ws-diff]');
const diffCountEl = $('[data-diff-count]');
const previewIframe = $('[data-ws-preview]');
const modal = $('[data-ws-modal]');
const modalForm = $('[data-ws-modal-form]');
const modalErr = $('[data-ws-modal-err]');

function showError(msg) {
  errEl.hidden = !msg;
  errEl.textContent = msg || '';
}

function setTab(name) {
  state.activeTab = name;
  document.querySelectorAll('[data-ws-tab]').forEach((b) => {
    b.setAttribute('aria-selected', String(b.dataset.wsTab === name));
  });
  document.querySelectorAll('[data-ws-pane]').forEach((p) => {
    p.hidden = p.dataset.wsPane !== name;
  });
  if (name === 'diff') renderDiff();
  if (name === 'preview') renderPreview();
}
document.querySelectorAll('[data-ws-tab]').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.wsTab)));

function renderTasks() {
  tasksUl.innerHTML = '';
  state.tasks.forEach((t) => {
    const li = document.createElement('li');
    li.className = 'ws-task' + (state.activeTask?.id === t.id ? ' is-on' : '');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ws-task__btn';
    const dotClass = state.running && state.activeTask?.id === t.id ? 'ws-dot ws-dot--run' : 'ws-dot';
    btn.innerHTML = `<span class="${dotClass}"></span><span class="ws-task__info"><b>${esc(t.title)}</b><em>${tierIconHtml(t.pair)}${esc(t.pair.replace('albireo/', ''))}</em></span>`;
    btn.addEventListener('click', () => selectTask(t.id));

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'ws-task__del';
    del.title = 'Delete task';
    del.textContent = '×';
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete task "${t.title}"?`)) return;
      await api(`/api/workspace/tasks/${t.id}`, { method: 'DELETE' });
      state.tasks = state.tasks.filter((x) => x.id !== t.id);
      if (state.activeTask?.id === t.id) {
        if (state.tasks.length) await selectTask(state.tasks[0].id);
        else await createStarterTask();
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
  let changedFiles = 0;
  state.files.forEach((f) => {
    const dc = fileDiffCount(f);
    if (dc) changedFiles++;
    const li = document.createElement('li');
    li.className = 'ws-file' + (state.activeFilePath === f.path ? ' is-on' : '');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ws-file__btn';
    const statHtml = dc ? `<em class="ws-diffstat"><b>+${dc.added}</b>${dc.removed ? ` <s>−${dc.removed}</s>` : ''}</em>` : '';
    btn.innerHTML = `<svg class="ws-file__ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2h5l3 3v9H4V2z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg><span class="ws-file__name">${esc(f.path)}</span>${statHtml}`;
    btn.addEventListener('click', () => openFile(f.path));
    li.append(btn);
    filesUl.append(li);
  });
  diffCountEl.textContent = String(changedFiles);
  diffCountEl.hidden = changedFiles === 0;
}

function openFile(path, switchToCode = true) {
  const f = state.files.find((x) => x.path === path);
  state.activeFilePath = f ? f.path : null;
  state.dirty = false;
  edPath.textContent = f ? f.path : 'Select a file';
  edText.value = f ? f.content : '';
  edText.disabled = !f;
  edSave.disabled = !f;
  edDel.disabled = !f;
  edStatus.textContent = '';
  renderFiles();
  if (switchToCode && state.activeTab !== 'code') setTab('code');
}

function renderStats() {
  const st = state.stats || { costUsd: 0, turns: 0, leadTurns: 0, sidekickTurns: 0, cacheHitPct: 0 };
  $('[data-st-cost]').textContent = `$${st.costUsd.toFixed(4)}`;
  $('[data-st-turns]').textContent = st.leadTurns ? `${st.turns} (${st.leadTurns}L)` : String(st.turns);
  $('[data-st-side]').textContent = st.turns ? `${Math.round((st.sidekickTurns / st.turns) * 100)}%` : '—';
  $('[data-st-cache]').textContent = st.turns ? `${st.cacheHitPct}%` : '—';
}

function renderThread() {
  threadEl.innerHTML = '';
  if (!state.messages.length) {
    const empty = document.createElement('div');
    empty.className = 'ws-empty';
    empty.innerHTML = `
      <p class="eyebrow"><span class="eyebrow__mark" aria-hidden="true"></span>paired coding sandbox</p>
      <h2>Ready to code with Lead + Sidekick</h2>
      <p class="muted">The Sidekick reads and edits workspace files fast; the Lead plans, debugs, and reviews. Try a prompt below:</p>
      <div class="ws-chips">
        <button type="button" class="ws-chip" data-quick="Add a dark/light theme toggle and reset button to the web app, with smooth transitions.">Add dark mode &amp; reset button</button>
        <button type="button" class="ws-chip" data-quick="Inspect all files in the workspace, summarize the architecture, and suggest improvements.">Inspect &amp; explain codebase</button>
        <button type="button" class="ws-chip" data-quick="Turn index.html into a sleek interactive Pomodoro timer with audio chime and session history.">Build a Pomodoro timer</button>
      </div>
    `;
    empty.querySelectorAll('[data-quick]').forEach((b) => {
      b.addEventListener('click', () => { promptEl.value = b.dataset.quick; promptEl.focus(); });
    });
    threadEl.append(empty);
    return;
  }

  state.messages.forEach((m) => {
    let meta = {};
    try { meta = m.metaJson ? JSON.parse(m.metaJson) : {}; } catch { /* ignore */ }

    if (m.kind === 'user') {
      const div = document.createElement('div');
      div.className = 'ws-msg ws-msg--you';
      div.innerHTML = `<div class="ws-msg__head"><b>You</b></div><div class="ws-msg__body">${renderMarkdown(m.content)}</div>`;
      threadEl.append(div);
    } else if (m.kind === 'tool') {
      const div = document.createElement('div');
      div.className = 'ws-tool' + (meta.path ? ' is-clickable' : '');
      const dot = m.role === 'lead' ? 'dot dot--lead' : 'dot dot--side';
      const who = m.role === 'lead' ? 'Lead' : 'Sidekick';
      const stat = meta.diff ? `<em class="ws-diffstat"><b>+${meta.diff.added}</b>${meta.diff.removed ? ` <s>−${meta.diff.removed}</s>` : ''}</em>` : `<em class="muted">${esc((m.model || '').split('/')[1] || '')}</em>`;
      div.innerHTML = `<i class="${dot}"></i><span class="ws-tool__txt"><b>${who}</b> ${esc(m.content)}</span>${stat}`;
      if (meta.path) {
        div.addEventListener('click', () => {
          if (state.files.some((f) => f.path === meta.path)) openFile(meta.path, true);
        });
      }
      threadEl.append(div);
    } else {
      const div = document.createElement('div');
      div.className = `ws-msg ${m.role === 'lead' ? 'ws-msg--lead' : 'ws-msg--side'}`;
      const shortModel = (m.model || '').split('/')[1] || m.model || '';
      const roleLabel = m.role === 'lead' ? 'Lead' : 'Sidekick';
      const dot = m.role === 'lead' ? 'dot dot--lead' : 'dot dot--side';
      const reason = m.reason ? `<span class="ws-reason">${esc(m.reason.replace(/_/g, ' '))}</span>` : '';
      const ms = meta.latencyMs ? `${(meta.latencyMs / 1000).toFixed(1)}s` : '';
      const cost = typeof meta.costUsd === 'number' && meta.costUsd > 0 ? `$${meta.costUsd.toFixed(4)}` : '';
      const foot = [ms, cost].filter(Boolean).join(' · ');
      div.innerHTML = `
        <div class="ws-msg__head">
          <span class="ws-who">${modelIconHtml(m.model, shortModel)}<i class="${dot}"></i><b>${roleLabel}</b> · ${esc(shortModel)}</span>
          ${reason}
          ${foot ? `<span class="ws-msg__meta">${esc(foot)}</span>` : ''}
        </div>
        <div class="ws-msg__body">${renderMarkdown(m.content)}</div>
      `;
      threadEl.append(div);
    }
  });

  if (state.running) {
    const spin = document.createElement('div');
    spin.className = 'ws-thinking';
    spin.innerHTML = `<span class="ws-dot ws-dot--run"></span><span>Lead + Sidekick working on your files…</span>`;
    threadEl.append(spin);
  }
  threadEl.scrollTop = threadEl.scrollHeight;
}

function renderDiff() {
  diffEl.innerHTML = '';
  const modified = state.files.filter((f) => f.content !== f.originalContent);
  if (!modified.length) {
    diffEl.innerHTML = '<p class="ws-diff__empty muted">No file changes in this task yet.</p>';
    return;
  }
  modified.forEach((f) => {
    const dc = fileDiffCount(f);
    const card = document.createElement('div');
    card.className = 'ws-diff__file';
    const lines = lineDiff(f.originalContent, f.content)
      .map((l) => `<div class="ws-dl ws-dl--${l.t === '+' ? 'add' : l.t === '-' ? 'del' : 'ctx'}"><span>${l.t}</span><code>${esc(l.s)}</code></div>`)
      .join('');
    card.innerHTML = `
      <div class="ws-diff__head"><code>${esc(f.path)}</code><em class="ws-diffstat"><b>+${dc.added}</b> <s>−${dc.removed}</s></em></div>
      <div class="ws-diff__lines">${lines}</div>
    `;
    diffEl.append(card);
  });
}

function renderPreview() {
  const htmlFile = state.files.find((f) => f.path === 'index.html') || state.files.find((f) => f.path.endsWith('.html'));
  if (!htmlFile) {
    previewIframe.srcdoc = '<!doctype html><body style="font-family:system-ui;padding:32px;color:#565d6d;background:#f4efe6">No <code>index.html</code> file in this workspace yet. Ask the agent to create one, or switch to the Code tab.</body>';
    return;
  }
  let doc = htmlFile.content;
  // Inline local <link rel="stylesheet" href="..."> and <script src="..."> from workspace files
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
  const r = await api(`/api/workspace/tasks/${taskId}`);
  if (!r.ok || !r.data) return;
  state.activeTask = r.data.task;
  state.files = r.data.files || [];
  state.messages = r.data.messages || [];
  state.stats = r.data.stats;
  $('[data-ws-crumb]').textContent = state.activeTask.repo
    ? `${state.activeTask.repo} · ${state.activeTask.title}`
    : state.activeTask.title;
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

async function createStarterTask() {
  const r = await api('/api/workspace/tasks', {
    method: 'POST',
    body: { title: 'Interactive web app', template: 'web', pair: 'albireo/vega', effort: 'medium' },
  });
  if (r.ok && r.data?.task) {
    state.tasks.unshift(r.data.task);
    await selectTask(r.data.task.id);
  }
}

/* ---------- Events ---------- */
edText.addEventListener('input', () => {
  state.dirty = true;
  edStatus.textContent = 'Unsaved';
});
edText.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault();
    const s = edText.selectionStart; const end = edText.selectionEnd;
    edText.value = edText.value.slice(0, s) + '  ' + edText.value.slice(end);
    edText.selectionStart = edText.selectionEnd = s + 2;
    state.dirty = true; edStatus.textContent = 'Unsaved';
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

$('[data-ws-newfile]').addEventListener('click', async () => {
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

$('[data-prev-reload]').addEventListener('click', renderPreview);

// New task modal
const ghPicker = $('[data-gh-picker]');
async function loadGhPicker() {
  if (!ghPicker) return;
  if (!state.providers.github) { ghPicker.hidden = true; return; }
  ghPicker.hidden = false;
  if (!state.ghRepos) {
    ghPicker.innerHTML = '<span class="t-small muted">Loading your GitHub repos…</span>';
    const r = await api('/api/workspace/github-repos');
    state.ghRepos = r.ok && Array.isArray(r.data?.repos) ? r.data.repos : [];
  }
  if (!state.ghRepos.length) {
    ghPicker.innerHTML = '<span class="t-small muted">No repos returned — enter owner/repo above.</span>';
    return;
  }
  ghPicker.innerHTML = '';
  state.ghRepos.slice(0, 8).forEach((repo) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ws-gh-chip';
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

// Environment & Runtimes modal
const envModal = $('[data-ws-env-modal]');
const envStatusEl = $('[data-ws-env-status]');
function syncEnvBadges() {
  ['github', 'e2b', 'daytona', 'vm_url', 'openrouter'].forEach((prov) => {
    const info = state.providers[prov];
    const badge = $(`[data-env-badge="${prov}"]`);
    const remBtn = $(`[data-env-remove="${prov}"]`);
    if (badge) {
      if (info) {
        badge.textContent = `Connected (••••${info.last4})`;
        badge.classList.add('sky-badge--ok');
      } else {
        badge.textContent = prov === 'github' ? 'Not connected' : 'Optional';
        badge.classList.remove('sky-badge--ok');
      }
    }
    if (remBtn) remBtn.hidden = !info;
  });
}

$('[data-ws-env]')?.addEventListener('click', () => {
  syncEnvBadges();
  if (envStatusEl) envStatusEl.textContent = '';
  envModal?.showModal();
});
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
      if (envStatusEl) envStatusEl.textContent = r.data?.message || `Could not save ${prov} key (must be at least 12 characters).`;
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
      pair: state.pairCtrl?.value || 'albireo/vega',
      effort: state.effortCtrl?.value || 'medium',
    },
  });
  submitBtn.disabled = false; submitBtn.textContent = 'Create task →';
  if (!r.ok || !r.data?.task) {
    modalErr.hidden = false;
    modalErr.textContent = r.data?.message || 'Could not create task.';
    return;
  }
  modal.close();
  state.tasks.unshift(r.data.task);
  await selectTask(r.data.task.id);
});

// Send prompt to Lead + Sidekick
async function runPrompt() {
  if (state.running || !state.activeTask) return;
  const text = promptEl.value.trim();
  if (!text) return;
  showError('');
  if (state.dirty) await saveActiveFile();

  state.running = true;
  sendBtn.disabled = true; sendBtn.textContent = 'Running…';
  promptEl.value = '';
  state.messages.push({ id: 'tmp', kind: 'user', role: null, model: null, reason: null, content: text, metaJson: null });
  renderTasks();
  renderThread();

  const pair = state.pairCtrl?.value || state.activeTask.pair;
  const effort = state.effortCtrl?.value || state.activeTask.effort;
  const r = await api(`/api/workspace/tasks/${state.activeTask.id}/run`, {
    method: 'POST',
    body: { prompt: text, pair, effort },
  });

  state.running = false;
  sendBtn.disabled = false; sendBtn.textContent = 'Run →';

  if (r.data?.task) {
    state.activeTask = r.data.task;
    const idx = state.tasks.findIndex((t) => t.id === r.data.task.id);
    if (idx >= 0) state.tasks[idx] = r.data.task;
    state.files = r.data.files || state.files;
    state.messages = r.data.messages || state.messages;
    state.stats = r.data.stats || state.stats;
    renderTasks();
    renderFiles();
    renderStats();
    renderThread();
    // Refresh active file contents in editor if the agent modified it
    if (state.activeFilePath) {
      const updated = state.files.find((f) => f.path === state.activeFilePath);
      if (updated) { edText.value = updated.content; state.dirty = false; edStatus.textContent = ''; }
    } else if (state.files.length) {
      openFile(state.files[0].path, false);
    }
    if (state.activeTab === 'diff') renderDiff();
    if (state.activeTab === 'preview') renderPreview();
  }
  if (!r.ok) {
    showError(r.data?.message || `Request failed (${r.status}).`);
  }
}

$('[data-ws-form]').addEventListener('submit', (e) => { e.preventDefault(); runPrompt(); });
promptEl.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); runPrompt(); }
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

  const { tasks, pairs, skyPairs, plan, providers } = r.data;
  state.providers = providers || {};
  syncEnvBadges();
  if (plan && plan.tier && plan.tier !== 'free') {
    const badge = $('[data-ws-plan]');
    badge.hidden = false;
    badge.textContent = `${plan.tier.charAt(0).toUpperCase() + plan.tier.slice(1)} tier`;
  }

  // Build custom icon dropdown for Pairs
  const pairItems = [];
  if (pairs?.length) {
    pairItems.push({ group: 'Albireo pairs' });
    pairs.forEach((p) => {
      pairItems.push({
        value: p.id,
        label: p.id.replace('albireo/', ''),
        meta: p.label,
        icon: tierIconHtml(p.id) || modelIconHtml(p.lead, p.id),
      });
    });
  }
  if (skyPairs?.length) {
    pairItems.push({ group: 'Your Sky pairs' });
    skyPairs.forEach((s) => {
      pairItems.push({
        value: `sky/${s.slug}`,
        label: `sky/${s.slug}`,
        meta: s.dial,
        icon: tierIconHtml('sky'),
      });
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

  state.tasks = Array.isArray(tasks) ? tasks : [];
  gate.hidden = true;
  appEl.hidden = false;

  if (state.tasks.length) {
    await selectTask(state.tasks[0].id);
  } else {
    await createStarterTask();
  }
}

$('[data-ws-retry]').addEventListener('click', () => boot());
boot();
