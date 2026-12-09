// Albireo usage page: /api/usage/summary + /api/usage/calls. Add ?demo to the URL to render sample data offline.

const $ = (s, el = document) => el.querySelector(s);
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v; else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : String(k));
  return el;
};
const svg = (tag, attrs = {}) => {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};

/* ---------- formatting ---------- */
const fmtTok = (n) => (n == null ? '—' : n >= 1e9 ? (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n));
const fmtUsd = (n) => {
  if (n == null || Number.isNaN(n)) return '—';
  const a = Math.abs(n);
  const d = a === 0 ? 2 : a < 0.01 ? 4 : a < 1 ? 3 : 2;
  return (n < 0 ? '−$' : '$') + a.toFixed(d);
};
const fmtPct = (r, d = 0) => (r == null ? '—' : (r * 100).toFixed(d) + '%');
const fmtSigned = (n) => (n == null ? '—' : n > 0 ? '+' + fmtUsd(n).slice(0) : fmtUsd(n));
const fmtTime = (iso) => {
  const d = new Date(iso);
  const same = new Date().toDateString() === d.toDateString();
  return same ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};
const shortModel = (m) => (m || '').split('/').pop();
const pairName = (p) => (p || '').replace(/^albireo\//, '');

/* ---------- data ---------- */
const DEMO = new URLSearchParams(location.search).has('demo');
const get = async (path) => {
  if (DEMO) return demo(path);
  const res = await fetch(path, { credentials: 'same-origin' });
  if (res.status === 401) throw Object.assign(new Error('unauthorized'), { status: 401 });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};

const state = { range: '7d', cursor: null, open: new Set() };

/* ---------- tiles ---------- */
function renderTiles(s) {
  const t = s.totals;
  const baseLabel = singleBaseline(s.pairs);
  $('[data-t-spend]').textContent = fmtUsd(t.costUsd ?? 0);
  $('[data-t-spend-sub]').textContent = `${t.calls.toLocaleString()} calls${t.pricedCalls < t.calls ? ` · ${t.calls - t.pricedCalls} unpriced` : ''}`;

  const tile = $('[data-t-saved-tile]');
  tile.classList.remove('is-good', 'is-bad');
  if (t.savedUsd == null || !t.baselineCalls) {
    $('[data-t-saved-label]').textContent = 'Saved vs single model';
    $('[data-t-saved]').textContent = '—';
    $('[data-t-saved-sub]').textContent = 'No priced baseline yet';
  } else if (t.savedUsd >= 0) {
    tile.classList.add('is-good');
    $('[data-t-saved-label]').textContent = `Saved vs ${baseLabel}`;
    $('[data-t-saved]').textContent = fmtUsd(t.savedUsd);
    $('[data-t-saved-sub]').textContent = `${fmtPct(t.savedPct)} less · routing ${fmtUsd(t.routeSavedUsd)}, cache ${fmtUsd(t.cacheSavedUsd)}`;
  } else {
    tile.classList.add('is-bad');
    $('[data-t-saved-label]').textContent = `Cost more than ${baseLabel}`;
    $('[data-t-saved]').textContent = fmtUsd(-t.savedUsd);
    $('[data-t-saved-sub]').textContent = `${fmtPct(-t.savedPct)} over · routing ${fmtUsd(t.routeSavedUsd)}, cache ${fmtUsd(t.cacheSavedUsd)}`;
  }

  $('[data-t-cache]').textContent = fmtPct(t.cacheHitRate);
  $('[data-t-cache-sub]').textContent = `${fmtTok(t.cacheReadTokens)} read · ${fmtTok(t.cacheWriteTokens)} written`;
  $('[data-t-tokens]').textContent = fmtTok(t.tokensIn + t.tokensOut);
  $('[data-t-tokens-sub]').textContent = `${fmtTok(t.tokensIn)} in · ${fmtTok(t.tokensOut)} out${t.reasoningTokens ? ` (${fmtTok(t.reasoningTokens)} reasoning)` : ''} · ${fmtPct(t.sidekickTokenShare)} on Sidekicks`;
}

// "Sonnet 5.5" when every pair compares against the same model, else "single model".
function singleBaseline(pairs) {
  const labels = new Set(pairs.filter((p) => p.baselineCalls).map((p) => p.baselineLabel));
  return labels.size === 1 ? [...labels][0] : 'single model';
}

/* ---------- chart ---------- */
function renderChart(days) {
  const box = $('[data-chart]');
  box.replaceChildren();
  if (!days.some((d) => d.calls)) { box.append(h('div', { class: 'usage__empty' }, 'No calls in this range yet.')); return; }
  const W = Math.max(320, box.clientWidth || 720), H = 240, L = 52, R = 8, T = 10, B = 26;
  const max = Math.max(...days.map((d) => Math.max(d.costUsd ?? 0, d.baselineUsd ?? 0)), 0.0001);
  const nice = niceMax(max);
  const iw = W - L - R, ih = H - T - B, bw = iw / days.length;
  const y = (v) => T + ih - (v / nice) * ih;
  const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `Daily spend for ${days.length} days, compared with the single-model baseline` });
  const grid = svg('g', { class: 'grid' }), axis = svg('g', { class: 'axis' });
  for (let i = 0; i <= 4; i++) {
    const v = (nice / 4) * i, yy = y(v);
    grid.append(svg('line', { x1: L, x2: W - R, y1: yy, y2: yy }));
    const t = svg('text', { x: L - 8, y: yy + 4, 'text-anchor': 'end' }); t.textContent = fmtUsd(v); axis.append(t);
  }
  s.append(grid, axis);
  const every = Math.ceil(days.length / 8);
  const tip = h('div', { class: 'usage__tip', hidden: true });
  days.forEach((d, i) => {
    const x = L + i * bw, pad = Math.min(6, bw * 0.18), cost = d.costUsd ?? 0;
    const col = svg('g', { class: 'col' });
    col.append(svg('rect', { class: 'bar', x: x + pad, width: Math.max(1, bw - pad * 2), y: y(cost), height: Math.max(0, T + ih - y(cost)), rx: 1.5 }));
    if (d.baselineUsd != null && d.baselineUsd > 0) col.append(svg('rect', { class: 'base', x: x + pad, width: Math.max(1, bw - pad * 2), y: y(d.baselineUsd), height: Math.max(0, T + ih - y(d.baselineUsd)) }));
    const hit = svg('rect', { class: 'hit', x, y: T, width: bw, height: ih });
    const show = () => {
      tip.hidden = false;
      tip.style.left = `${((x + bw / 2) / W) * 100}%`;
      tip.style.top = `${(Math.min(y(cost), y(d.baselineUsd ?? 0)) / H) * 100}%`;
      const saved = d.savedUsd;
      tip.textContent = `${d.day} · ${d.calls} calls\npaid ${fmtUsd(cost)} · baseline ${fmtUsd(d.baselineUsd)}\n${saved == null ? '' : saved >= 0 ? `saved ${fmtUsd(saved)}` : `cost ${fmtUsd(-saved)} more`} · cache ${fmtPct(d.cacheHitRate)}`;
      tip.style.whiteSpace = 'pre';
    };
    hit.addEventListener('mouseenter', show);
    hit.addEventListener('mouseleave', () => { tip.hidden = true; });
    col.append(hit);
    s.append(col);
    if (i % every === 0) {
      const t = svg('text', { x: x + bw / 2, y: H - 8, 'text-anchor': 'middle' });
      t.textContent = new Date(d.day + 'T00:00:00Z').toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: 'UTC' });
      axis.append(t);
    }
  });
  box.append(s, tip);
}
function niceMax(v) {
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

/* ---------- pairs ---------- */
function renderPairs(pairs) {
  const tb = $('[data-pairs] tbody');
  tb.replaceChildren();
  if (!pairs.length) { tb.append(h('tr', {}, h('td', { colspan: 8, class: 'muted' }, 'No calls in this range.'))); return; }
  for (const p of pairs) {
    const loss = p.savedUsd != null && p.savedUsd < 0;
    const savedCell = p.savedUsd == null
      ? h('td', { class: 'n muted' }, '—')
      : h('td', { class: `n ${loss ? 'bad' : 'good'}`, title: `routing ${fmtUsd(p.routeSavedUsd)} · cache ${fmtUsd(p.cacheSavedUsd)}` },
        loss ? `${fmtUsd(-p.savedUsd)} more (${fmtPct(-p.savedPct)})` : `${fmtUsd(p.savedUsd)} (${fmtPct(p.savedPct)})`);
    tb.append(h('tr', { class: loss ? 'is-loss' : null },
      h('td', { class: 'id' }, pairName(p.pair)),
      h('td', { class: 'n' }, p.calls.toLocaleString()),
      h('td', { class: 'n', title: `${p.sidekickCalls} of ${p.calls} calls on the Sidekick` }, fmtPct(p.sidekickTokenShare)),
      h('td', { class: 'n' }, fmtPct(p.cacheHitRate)),
      h('td', { class: 'n' }, fmtUsd(p.costUsd)),
      h('td', {}, p.baselineLabel ? `vs ${p.baselineLabel}` : h('span', { class: 'muted' }, 'unpriced')),
      h('td', { class: 'n' }, fmtUsd(p.baselineUsd)),
      savedCell,
    ));
  }
}

/* ---------- calls ---------- */
function callRow(c) {
  const saved = c.savedUsd;
  const role = c.fallback ? h('span', { class: 'usage__role usage__role--fallback', title: `Sidekick failed: ${c.fallback}` }, `${c.role} · ${c.fallback}`) : h('span', { class: `usage__role usage__role--${c.role}` }, c.role);
  const tr = h('tr', { class: 'row', tabindex: 0, 'aria-expanded': 'false' },
    h('td', {}, fmtTime(c.createdAt)),
    h('td', { class: 'id' }, pairName(c.pair)),
    h('td', {}, role),
    h('td', {}, h('code', {}, shortModel(c.model))),
    h('td', { class: 'n' }, fmtTok(c.tokensIn)),
    h('td', { class: 'n' }, c.tokensIn ? fmtPct(c.cacheReadTokens / c.tokensIn) : '—'),
    h('td', { class: 'n' }, fmtTok(c.tokensOut)),
    h('td', { class: 'n' }, fmtUsd(c.costUsd)),
    h('td', { class: `n ${saved == null ? 'muted' : saved < 0 ? 'bad' : 'good'}` }, saved == null ? '—' : fmtSigned(saved)),
  );
  const detail = h('tr', { class: 'usage__detail', hidden: true }, h('td', { colspan: 9 }, h('dl', { class: 'usage__dl' },
    ...[
      ['Model', c.model], ['Reason', c.reason], ['Status', c.status], ['Provider', c.provider || '—'], ['Finish', c.finishReason || '—'],
      ['Input tokens', (c.tokensIn ?? 0).toLocaleString()], ['Uncached input', (c.uncachedInputTokens ?? 0).toLocaleString()],
      ['Cache read', (c.cacheReadTokens ?? 0).toLocaleString()], ['Cache write', (c.cacheWriteTokens ?? 0).toLocaleString()],
      ['Output tokens', (c.tokensOut ?? 0).toLocaleString()], ['Reasoning tokens', (c.reasoningTokens ?? 0).toLocaleString()],
      ['Input cost', fmtUsd(c.inputUsd)], ['Cache read cost', fmtUsd(c.cacheReadUsd)], ['Cache write cost', fmtUsd(c.cacheWriteUsd)], ['Output cost', fmtUsd(c.outputUsd)],
      ['Paid', fmtUsd(c.costUsd)], ['Baseline', c.baselineModel ? `${fmtUsd(c.baselineUsd)} on ${c.baselineLabel || c.baselineModel}` : '—'],
      ['Saved by routing', fmtUsd(c.routeSavedUsd)], ['Saved by cache', fmtUsd(c.cacheSavedUsd)],
      ['First token', c.ttftMs != null ? `${c.ttftMs} ms` : '—'], ['Total time', c.latencyMs != null ? `${c.latencyMs} ms` : '—'],
    ].map(([k, v]) => h('div', {}, h('dt', {}, k), h('dd', {}, String(v ?? '—'))))),
  ));
  const toggle = () => {
    const open = detail.hidden;
    detail.hidden = !open;
    tr.setAttribute('aria-expanded', String(open));
  };
  tr.addEventListener('click', toggle);
  tr.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
  return [tr, detail];
}

async function loadCalls(reset) {
  const tb = $('[data-calls] tbody');
  if (reset) { state.cursor = null; tb.replaceChildren(); }
  const q = state.cursor ? `?cursor=${encodeURIComponent(state.cursor)}` : '';
  const r = await get(`/api/usage/calls${q}`);
  if (reset && !r.calls.length) tb.append(h('tr', {}, h('td', { colspan: 9, class: 'muted' }, 'No calls yet. Point a tool at the gateway with an Albireo key.')));
  for (const c of r.calls) tb.append(...callRow(c));
  state.cursor = r.nextCursor;
  $('[data-more]').hidden = !r.nextCursor;
}

/* ---------- page ---------- */
let lastDaily = [];
async function load() {
  const s = await get(`/api/usage/summary?range=${state.range}`);
  renderTiles(s);
  lastDaily = s.daily;
  renderChart(s.daily);
  renderPairs(s.pairs);
}

async function init() {
  try {
    await Promise.all([load(), loadCalls(true)]);
    $('[data-gate]').hidden = true;
    $('[data-body]').hidden = false;
    renderChart(lastDaily); // re-measure now that the card is visible
  } catch (err) {
    $('[data-gate-title]').textContent = err.status === 401 ? 'Sign in to see your usage.' : 'Could not load usage.';
    $('[data-gate-text]').textContent = err.status === 401 ? 'Usage is tied to your Albireo account.' : 'Please try again in a moment.';
    $('[data-gate-actions]').hidden = err.status !== 401;
  }
}

document.querySelectorAll('[data-range]').forEach((b) => b.addEventListener('click', async () => {
  state.range = b.dataset.range;
  document.querySelectorAll('[data-range]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  try { await load(); } catch { /* keep previous view */ }
}));
$('[data-more]').addEventListener('click', () => loadCalls(false).catch(() => {}));
let rz;
window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => renderChart(lastDaily), 150); });
init();

/* ---------- demo data (?demo) ---------- */
function demo(path) {
  const days = { '24h': 2, '7d': 8, '30d': 31 }[(path.match(/range=(\w+)/) || [])[1]] || 8;
  const pair = (id, base, calls, side, cache, cost, baseline) => ({
    pair: id, baselineModel: base, baselineLabel: base.includes('sonnet') ? 'Sonnet 5.5' : base.includes('gemini') ? 'Gemini 4 Neon' : 'Opus 5.5',
    calls, sidekickCalls: Math.round(calls * side), tokensIn: calls * 30000, tokensOut: calls * 900, reasoningTokens: calls * 200,
    cacheReadTokens: Math.round(calls * 30000 * cache), cacheWriteTokens: calls * 1500, sidekickTokens: Math.round(calls * 30900 * side),
    costUsd: cost, pricedCalls: calls, baselineUsd: baseline, baselineCalls: calls, savedUsd: baseline - cost,
    routeSavedUsd: (baseline - cost) * 0.7, cacheSavedUsd: (baseline - cost) * 0.3, fallbackCalls: 1, errorCalls: 0,
    cacheHitRate: cache, sidekickTokenShare: side, sidekickCallShare: side, savedPct: (baseline - cost) / baseline,
  });
  const pairs = [pair('albireo/vega', 'anthropic/claude-sonnet-5.5', 412, 0.58, 0.81, 4.12, 9.85), pair('albireo/deneb', 'google/gemini-4-neon', 96, 0.04, 0.22, 3.31, 3.02), pair('albireo/rigel', 'anthropic/claude-opus-5.5', 40, 0.4, 0.7, 2.2, 4.1)];
  const sum = (k) => pairs.reduce((a, p) => a + p[k], 0);
  const totals = Object.fromEntries(Object.keys(pairs[0]).filter((k) => typeof pairs[0][k] === 'number').map((k) => [k, sum(k)]));
  Object.assign(totals, { cacheHitRate: totals.cacheReadTokens / totals.tokensIn, sidekickTokenShare: totals.sidekickTokens / (totals.tokensIn + totals.tokensOut), savedPct: totals.savedUsd / totals.baselineUsd });
  if (path.startsWith('/api/usage/summary')) {
    const daily = Array.from({ length: days }, (_, i) => {
      const day = new Date(Date.now() - (days - 1 - i) * 864e5).toISOString().slice(0, 10);
      const c = 0.4 + Math.abs(Math.sin(i * 1.7)) * 1.6, b = c * (1.6 + Math.cos(i) * 0.5);
      return { day, calls: Math.round(c * 40), costUsd: c, baselineUsd: b, savedUsd: b - c, cacheHitRate: 0.7 };
    });
    return { range: 'demo', totals, pairs, models: [], daily };
  }
  const calls = Array.from({ length: 12 }, (_, i) => {
    const side = i % 3 !== 0, tin = 20000 + i * 1300, cached = Math.round(tin * (side ? 0.6 : 0.85));
    const cost = side ? 0.0021 + i * 0.0001 : 0.031 + i * 0.001, base = 0.046 + i * 0.002;
    return { id: 'c' + i, createdAt: new Date(Date.now() - i * 7 * 6e4).toISOString(), pair: i === 5 ? 'albireo/deneb' : 'albireo/vega',
      role: side ? 'sidekick' : 'lead', model: side ? 'qwen/qwen4-35b-a3b' : 'anthropic/claude-sonnet-5.5', reason: side ? 'tool_continuation' : 'boundary_lead',
      status: 200, fallback: i === 4 ? 'sidekick_timeout' : null, finishReason: 'tool_calls', provider: side ? 'Alibaba' : 'Anthropic',
      tokensIn: tin, tokensOut: 400 + i * 30, reasoningTokens: 120, cacheReadTokens: cached, cacheWriteTokens: 900, uncachedInputTokens: tin - cached - 900,
      inputUsd: cost * 0.3, outputUsd: cost * 0.5, cacheReadUsd: cost * 0.1, cacheWriteUsd: cost * 0.1, costUsd: cost,
      baselineModel: 'anthropic/claude-sonnet-5.5', baselineLabel: 'Sonnet 5.5', baselineUsd: i === 5 ? cost * 0.9 : base, savedUsd: i === 5 ? -cost * 0.1 : base - cost,
      routeSavedUsd: side ? base - cost * 1.4 : 0, cacheSavedUsd: cost * 0.4, ttftMs: side ? 410 : 980, latencyMs: side ? 2400 : 5200 };
  });
  return { calls, nextCursor: null };
}
