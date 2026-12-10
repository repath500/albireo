// Albireo page script: scroll text reveal and the hero's star annotations.
// Everything rests under prefers-reduced-motion; without this script every word is visible.

const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ---------- text reveal: headings rise word by word, their lead lines follow ---------- */
function splitWords(el) {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  let i = 0;
  for (const node of nodes) {
    const parts = node.textContent.split(/(\s+)/);
    const frag = document.createDocumentFragment();
    // a long dash joins two words with no space ("breakthroughs—without"): split after it so the
    // pair can wrap on a phone instead of running past the edge
    for (const part of parts.flatMap((x) => (/^\s+$/.test(x) ? [x] : x.split(/(?<=[—–])/)))) {
      if (!part) continue;
      if (/^\s+$/.test(part)) { frag.append(document.createTextNode(part)); continue; }
      const outer = document.createElement('span');
      outer.className = 'rv-w';
      const inner = document.createElement('span');
      inner.className = 'rv-i';
      inner.style.setProperty('--i', i++);
      inner.textContent = part;
      outer.append(inner);
      frag.append(outer);
    }
    node.replaceWith(frag);
  }
  return i;
}

if (!reduced && 'IntersectionObserver' in window) {
  const heads = [...document.querySelectorAll('main section:not(.hero) h2:not(.eyebrow):not(.sr-only), footer.closing h2')];
  const follows = [...document.querySelectorAll('main section:not(.hero) .eyebrow, main section:not(.hero) .t-lead, main section:not(.hero) .section-head > p, footer.closing .section-head > p')];
  heads.forEach((h) => { h.setAttribute('aria-label', h.textContent.trim()); const n = splitWords(h); h.style.setProperty('--n', n); h.classList.add('rv'); });
  follows.forEach((p) => p.classList.add('rv-line'));
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      e.target.classList.add('is-in');
      io.unobserve(e.target);
    }
  }, { rootMargin: '0px 0px -12% 0px', threshold: 0.15 });
  [...heads, ...follows].forEach((el) => io.observe(el));
  document.documentElement.classList.add('rv-on');
}

/* ---------- hero: pin the Lead and Sidekick pills to the two stars in the engraving ---------- */
function placeAnchors() {
  document.querySelectorAll('[data-anchors]').forEach((stage) => {
    const img = stage.querySelector('img');
    if (!img || !img.naturalWidth) return;
    const w = stage.clientWidth, h = stage.clientHeight;
    const W = img.naturalWidth, H = img.naturalHeight;
    const s = Math.max(w / W, h / H);
    const pos = (getComputedStyle(img).objectPosition || '50% 50%').split(' ').map((v) => parseFloat(v) / 100);
    const ox = (w - W * s) * (pos[0] ?? 0.5);
    const oy = (h - H * s) * (pos[1] ?? 0.5);
    stage.querySelectorAll('[data-at]').forEach((pin) => {
      const [fx, fy] = pin.dataset.at.split(',').map(Number);
      const x = ox + fx * W * s, y = oy + fy * H * s;
      pin.style.left = `${x}px`;
      pin.style.top = `${y}px`;
      pin.hidden = x < 0 || x > w || y < 0 || y > h;
    });
  });
}
const heroImg = document.querySelector('[data-anchors] img');
if (heroImg) {
  if (heroImg.complete) placeAnchors(); else heroImg.addEventListener('load', placeAnchors, { once: true });
  addEventListener('resize', placeAnchors, { passive: true });
}

/* ---------- pricing: savings calculator (EUR per 1M tokens) ---------- */
const RATES = {
  mira:   { lead: 'MiniMax M4',    alone: [0.69, 2.68],  us: [0.25, 0.95] },
  altair: { lead: 'GLM 5.4',       alone: [1.04, 3.46],  us: [0.40, 1.50] },
  vega:   { lead: 'Sonnet 5.5',    alone: [1.73, 8.65],  us: [0.65, 3.10] },
  deneb:  { lead: 'Gemini 4 Neon', alone: [2.60, 12.98], us: [1.00, 4.65] },
  rigel:  { lead: 'Opus 5.5',      alone: [3.46, 17.30], us: [1.95, 8.40] },
  sirius: { lead: 'Fable 5.2',     alone: [6.92, 34.60], us: [4.35, 21.65] },
  antares: { lead: 'Fable 5.2',    alone: [6.92, 34.60], us: [5.00, 25.00] },
};
const eur = (n) => '€' + n.toLocaleString('en-IE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
document.querySelectorAll('[data-calc]').forEach((form) => {
  const q = (k) => form.querySelector(`[data-c="${k}"]`);
  const run = () => {
    const pair = form.querySelector('input[name="pair"]:checked').value;
    const tin = +form.in.value, tout = +form.out.value;
    form.querySelector('#c-in-o').textContent = `${tin}M`;
    form.querySelector('#c-out-o').textContent = `${tout}M`;
    const r = RATES[pair];
    const alone = tin * r.alone[0] + tout * r.alone[1];
    const us = tin * r.us[0] + tout * r.us[1];
    q('alone').textContent = eur(alone); q('lead').textContent = r.lead;
    q('us').textContent = eur(us); q('pairname').textContent = pair;
    q('save').textContent = eur(alone - us); q('pct').textContent = `${Math.round((1 - us / alone) * 100)}% less`;
  };
  form.addEventListener('input', run);
  run();
});

/* ---------- mobile menu: a section with a submenu is one row that opens it ---------- */
// system.js adds a chevron button next to the section's link; in the phone sheet the link is hidden
// (site.css) and the button carries the section's name, so there is one control per row.
document.querySelectorAll('.nav__item > .nav__expand').forEach((btn) => {
  const link = btn.parentElement.querySelector('.nav__link');
  if (!link || btn.querySelector('.nav__expand-text')) return;
  const text = document.createElement('span');
  text.className = 'nav__expand-text';
  text.textContent = link.textContent.trim();
  btn.prepend(text);
  btn.removeAttribute('aria-label');
});

/* ---------- blog: topic filters ---------- */
document.querySelectorAll('[data-topics]').forEach((bar) => {
  const items = [...document.querySelectorAll('[data-topic]')];
  const buttons = [...bar.querySelectorAll('button[data-filter]')];
  const status = document.querySelector('[data-topic-status]');
  const pick = (topic) => {
    buttons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.filter === topic)));
    let shown = 0;
    items.forEach((el) => { const on = topic === 'all' || el.dataset.topic.split(' ').includes(topic); el.hidden = !on; if (on) shown++; });
    if (status) status.textContent = topic === 'all' ? '' : `${shown} ${shown === 1 ? 'post' : 'posts'}`;
  };
  buttons.forEach((b) => b.addEventListener('click', () => pick(b.dataset.filter)));
});

/* ---------- benchmark: wide tables announce that they scroll sideways ---------- */
document.querySelectorAll('.bm-table-wrap').forEach((wrap) => {
  const hint = document.createElement('p');
  hint.className = 'bm-scroll-hint';
  hint.setAttribute('aria-hidden', 'true');
  hint.textContent = 'Scroll the table sideways →';
  wrap.before(hint);
  if (!wrap.hasAttribute('tabindex')) { wrap.tabIndex = 0; wrap.setAttribute('role', 'region'); wrap.setAttribute('aria-label', 'Scrollable table'); }
  const update = () => {
    const scrollable = wrap.scrollWidth > wrap.clientWidth + 2;
    wrap.classList.toggle('is-scrollable', scrollable);
    wrap.classList.toggle('is-end', wrap.scrollLeft + wrap.clientWidth >= wrap.scrollWidth - 4);
    hint.classList.toggle('is-on', scrollable);
  };
  wrap.addEventListener('scroll', update, { passive: true });
  addEventListener('resize', update, { passive: true });
  wrap.closest('details')?.addEventListener('toggle', update);
  update();
});

/* ---------- orbit: interactive harness switcher in the live VM preview ---------- */
const ORBIT_HARNESSES = {
  openclaw: {
    files: [
      ['SOUL.md', 'identity'],
      ['HEARTBEAT.md', '30m tick'],
      ['cron/jobs.json', '4 jobs'],
      ['skills/exa-brief/', 'SKILL.md'],
    ],
    step1: 'OpenClaw spawned 2 sub-agents on <code>mira</code> (unlimited)',
    step4: 'Wrote <code>cron/jobs.json</code> (07:00 UTC) + updated <code>HEARTBEAT.md</code>',
    lead: 'Lead · vega (Sonnet 5.5 + Qwen4)',
    reply: 'Baseline saved to <code>/workspace/research/pricing.md</code>. Daily 07:00 UTC cron is live on unlimited <code>mira</code>; I will only wake your Telegram channel and pull <code>vega</code> if a real price diff appears.',
    badge: 'OpenClaw · mira + vega',
  },
  hermes: {
    files: [
      ['MEMORY.md', 'persistent'],
      ['USER.md', 'prefs'],
      ['sessions.sqlite', 'FTS5'],
      ['skills/price-watch/', 'SKILL.md'],
    ],
    step1: 'Hermes delegated 2 concurrent child sub-agents on <code>mira</code>',
    step4: 'Saved reusable <code>SKILL.md</code> playbook + indexed run in SQLite FTS5',
    lead: 'Lead · vega (Sonnet 5.5 + Qwen4)',
    reply: 'Captured the full workflow as <code>price-watch/SKILL.md</code> so future runs skip trial-and-error. Daily 07:00 UTC schedule is active on unlimited <code>mira</code>, with Telegram alerts on real diffs.',
    badge: 'Hermes · mira + vega',
  },
  fx: {
    files: [
      ['fx.toml', 'config'],
      ['timers/brief.timer', 'systemd'],
      ['scripts/diff.sh', 'Unix pipe'],
      ['mcp.json', 'Exa + Chrome'],
    ],
    step1: '<code>fx ask --json</code> ran 2 parallel workers on <code>mira</code>',
    step4: 'Enabled <code>brief.timer</code> (07:00 UTC) piping JSON diff to Telegram webhook',
    lead: 'Lead · vega (Sonnet 5.5 + Qwen4)',
    reply: 'Pipeline verified and committed under <code>/workspace/scripts/diff.sh</code>. Runs headless via <code>fx ask</code> every morning on unlimited <code>mira</code>, escalating to <code>vega</code> only when the JSON diff is non-empty.',
    badge: 'fx · mira + vega',
  },
};
document.querySelectorAll('[data-orbit-demo]').forEach((win) => {
  const tabs = [...win.querySelectorAll('[data-harness-tab]')];
  const filesEl = win.querySelector('[data-orbit-files]');
  const step1El = win.querySelector('[data-orbit-step1]');
  const step4El = win.querySelector('[data-orbit-step4]');
  const leadEl = win.querySelector('[data-orbit-lead]');
  const replyEl = win.querySelector('[data-orbit-reply]');
  const badgeEl = win.querySelector('[data-orbit-badge]');
  const panelEl = win.querySelector('[role="tabpanel"]');
  const select = (key) => {
    const d = ORBIT_HARNESSES[key];
    if (!d) return;
    tabs.forEach((t) => {
      const on = t.dataset.harnessTab === key;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
    });
    if (panelEl) panelEl.setAttribute('aria-labelledby', `otab-${key}`);
    if (filesEl) filesEl.innerHTML = d.files.map(([f, m]) => `<div class="orbit-file"><code>${f}</code><em>${m}</em></div>`).join('');
    if (step1El) step1El.innerHTML = d.step1;
    if (step4El) step4El.innerHTML = d.step4;
    if (leadEl) leadEl.textContent = d.lead;
    if (replyEl) replyEl.innerHTML = d.reply;
    if (badgeEl) badgeEl.textContent = d.badge;
  };
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => select(t.dataset.harnessTab));
    t.addEventListener('keydown', (e) => {
      const last = tabs.length - 1;
      const to = e.key === 'ArrowRight' ? (i + 1) % tabs.length : e.key === 'ArrowLeft' ? (i + last) % tabs.length : e.key === 'Home' ? 0 : e.key === 'End' ? last : -1;
      if (to < 0) return;
      e.preventDefault();
      select(tabs[to].dataset.harnessTab); tabs[to].focus();
    });
  });
});

/* ---------- orbit: harness config tabs (bring your own harness) ---------- */
document.querySelectorAll('[data-orbit-connect]').forEach((box) => {
  const tabs = [...box.querySelectorAll('[role="tab"]')];
  const select = (tab) => {
    tabs.forEach((t) => {
      const on = t === tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      const panel = document.getElementById(t.getAttribute('aria-controls'));
      if (panel) panel.hidden = !on;
    });
  };
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => select(t));
    t.addEventListener('keydown', (e) => {
      const last = tabs.length - 1;
      const to = e.key === 'ArrowRight' ? (i + 1) % tabs.length : e.key === 'ArrowLeft' ? (i + last) % tabs.length : e.key === 'Home' ? 0 : e.key === 'End' ? last : -1;
      if (to < 0) return;
      e.preventDefault();
      select(tabs[to]); tabs[to].focus();
    });
  });
});

/* ---------- used by: prev/next and a counter for the snap carousel (the rail scrolls without this) ---------- */
document.querySelectorAll('[data-carousel]').forEach((rail) => {
  const ctl = rail.closest('section')?.querySelector('[data-carousel-ctl]');
  if (!ctl) return;
  const cards = [...rail.children];
  const prev = ctl.querySelector('[data-carousel-prev]');
  const next = ctl.querySelector('[data-carousel-next]');
  const at = ctl.querySelector('[data-carousel-at]');
  ctl.querySelector('[data-carousel-of]').textContent = cards.length;
  const step = () => cards[1] ? cards[1].offsetLeft - cards[0].offsetLeft : rail.clientWidth;
  const sync = () => {
    const max = rail.scrollWidth - rail.clientWidth;
    ctl.hidden = max < 4;
    const i = Math.round(rail.scrollLeft / step());
    at.textContent = rail.scrollLeft >= max - 4 ? cards.length : Math.min(i + 1, cards.length);
    prev.disabled = rail.scrollLeft <= 4;
    next.disabled = rail.scrollLeft >= max - 4;
  };
  prev.addEventListener('click', () => rail.scrollBy({ left: -step(), behavior: reduced ? 'auto' : 'smooth' }));
  next.addEventListener('click', () => rail.scrollBy({ left: step(), behavior: reduced ? 'auto' : 'smooth' }));
  rail.addEventListener('keydown', (e) => {
    const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    rail.scrollBy({ left: d * step(), behavior: reduced ? 'auto' : 'smooth' });
  });
  rail.addEventListener('scroll', () => requestAnimationFrame(sync), { passive: true });
  addEventListener('resize', sync);
  sync();
});
