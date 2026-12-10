// Albireo accounts: sign in / sign up (Better Auth at /api/auth) and the account page (/api/*).
const PLAN_LABELS = { pro: 'Go', ultra: 'Max', power: 'Power', starter: 'Starter' };

const api = async (path, opts = {}) => {
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  return { ok: res.ok, status: res.status, data };
};

const getSession = async () => {
  const r = await api('/api/auth/get-session');
  return r.ok && r.data && r.data.user ? r.data : null;
};

/* ---------- nav: Sign in becomes Account when signed in ---------- */
const navLinks = document.querySelectorAll('[data-auth-link]');
if (navLinks.length) {
  getSession().then((s) => {
    if (!s) return;
    navLinks.forEach((a) => { a.textContent = 'Account'; a.href = 'account.html'; });
  }).catch(() => {});
}

/* ---------- sign-in page ---------- */
const forms = document.querySelectorAll('[data-auth]');
if (forms.length) {
  const tabs = document.querySelectorAll('[data-tab]');
  const title = document.querySelector('[data-auth-title]');
  const show = (name) => {
    tabs.forEach((t) => t.setAttribute('aria-selected', String(t.dataset.tab === name)));
    forms.forEach((f) => { f.hidden = f.dataset.auth !== name; });
    title.textContent = name === 'signup' ? 'Create your Albireo account' : 'Sign in to Albireo';
  };
  tabs.forEach((t) => t.addEventListener('click', () => { show(t.dataset.tab); history.replaceState(null, '', t.dataset.tab === 'signup' ? '#signup' : '#'); }));
  show(location.hash === '#signup' ? 'signup' : 'signin');

  getSession().then((s) => { if (s) location.replace('account.html'); }).catch(() => {});

  document.querySelectorAll('[data-pw-toggle]').forEach((b) => b.addEventListener('click', () => {
    const input = document.getElementById(b.getAttribute('aria-controls'));
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    b.textContent = show ? 'Hide' : 'Show';
    b.setAttribute('aria-pressed', String(show));
    input.focus();
  }));
  const forgot = document.querySelector('[data-forgot]');
  if (forgot) forgot.addEventListener('click', () => {
    const note = document.getElementById(forgot.getAttribute('aria-controls'));
    note.hidden = !note.hidden;
    forgot.setAttribute('aria-expanded', String(!note.hidden));
  });

  const MESSAGES = {
    USER_ALREADY_EXISTS: 'An account with this email already exists. Sign in instead.',
    INVALID_EMAIL_OR_PASSWORD: 'That email and password do not match.',
    PASSWORD_TOO_SHORT: 'Use a password of at least 10 characters.',
    INVALID_EMAIL: 'Write an email address with an @, like name@example.com.',
  };

  forms.forEach((form) => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const status = form.querySelector('[data-status]');
      const btn = form.querySelector('button[type="submit"]');
      const fd = Object.fromEntries(new FormData(form));
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fd.email || '')) { status.textContent = MESSAGES.INVALID_EMAIL; return; }
      if ((fd.password || '').length < 10) { status.textContent = MESSAGES.PASSWORD_TOO_SHORT; return; }
      btn.disabled = true; status.textContent = 'Working…';
      const path = form.dataset.auth === 'signup' ? '/api/auth/sign-up/email' : '/api/auth/sign-in/email';
      const body = form.dataset.auth === 'signup'
        ? { name: (fd.name || '').trim() || fd.email.split('@')[0], email: fd.email, password: fd.password }
        : { email: fd.email, password: fd.password };
      const r = await api(path, { method: 'POST', body });
      btn.disabled = false;
      if (r.ok) { location.href = 'account.html'; return; }
      const code = r.data && (r.data.code || r.data.message);
      status.textContent = MESSAGES[code] || (r.status === 429 ? 'Too many tries. Wait a minute and try again.' : 'Something went wrong. Try again.');
    });
  });
}

/* ---------- account page ---------- */
const acct = document.querySelector('[data-account]');
if (acct) {
  const $ = (s) => acct.querySelector(s);
  const keysList = $('[data-keys]');

  /* ---------- custom dropdowns with icons ---------- */
  const CHEV_SVG = '<svg class="cselect__chev" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const CHECK_SVG = '<svg class="cselect__check" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 4.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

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

  const SOURCE_OPTIONS = [
    {
      value: 'credits',
      label: 'Credits',
      icon: '<img class="lobe" src="img/albireo-mark.svg" alt="" aria-hidden="true">',
    },
    {
      value: 'byok',
      label: 'BYOK key',
      icon: '<svg class="cselect__svg" viewBox="0 0 24 24" aria-hidden="true"><circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M16 7l3 3M19 4l2 2"/></svg>',
    },
    {
      value: 'connect',
      label: 'albireo-connect',
      meta: 'plan',
      icon: '<svg class="cselect__svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 7h8a5 5 0 0 1 0 10h-1M16 17H8A5 5 0 0 1 8 7h1"/></svg>',
    },
  ];

  const DIAL_OPTIONS = [
    {
      value: 'eco',
      label: 'Eco',
      meta: 'mostly Sidekick',
      icon: '<svg class="cselect__svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 19c2-6 7-11 14-13-1 7-5 12-12 13"/><path d="M5 19l5-5"/></svg>',
    },
    {
      value: 'balanced',
      label: 'Balanced',
      icon: '<svg class="cselect__svg" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 12l4-4M12 7v1M17 12h-1M7 12h1"/></svg>',
    },
    {
      value: 'max',
      label: 'Max',
      meta: 'Lead leads',
      icon: '<svg class="cselect__svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M13 3L5 14h6l-1 7 9-11h-6z"/></svg>',
    },
  ];

  const EFFORT_OPTIONS = [
    {
      value: 'low',
      label: 'Low',
      icon: '<svg class="cselect__bars" viewBox="0 0 18 18" aria-hidden="true"><rect x="2" y="11" width="3.5" height="5" rx="1"/><rect x="7.25" y="7" width="3.5" height="9" rx="1" opacity=".25"/><rect x="12.5" y="3" width="3.5" height="13" rx="1" opacity=".25"/></svg>',
    },
    {
      value: 'medium',
      label: 'Medium',
      icon: '<svg class="cselect__bars" viewBox="0 0 18 18" aria-hidden="true"><rect x="2" y="11" width="3.5" height="5" rx="1"/><rect x="7.25" y="7" width="3.5" height="9" rx="1"/><rect x="12.5" y="3" width="3.5" height="13" rx="1" opacity=".25"/></svg>',
    },
    {
      value: 'high',
      label: 'High',
      icon: '<svg class="cselect__bars" viewBox="0 0 18 18" aria-hidden="true"><rect x="2" y="11" width="3.5" height="5" rx="1"/><rect x="7.25" y="7" width="3.5" height="9" rx="1"/><rect x="12.5" y="3" width="3.5" height="13" rx="1"/></svg>',
    },
  ];

  const openSelects = new Set();
  const closeAllSelects = (except = null) => {
    openSelects.forEach((ctrl) => { if (ctrl !== except) ctrl.close(); });
  };
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.cselect')) closeAllSelects();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAllSelects();
  });

  const cselects = new Map();
  const mountSelect = (root, items, initialValue, onChange) => {
    if (!root) return null;
    const name = root.dataset.cselect;
    const id = root.dataset.id || `cs-${name}`;
    const listId = `${id}-list`;

    const flatOptions = items.filter((it) => !it.group);
    let current = flatOptions.find((o) => o.value === initialValue) || flatOptions[0];
    let activeIdx = current ? flatOptions.indexOf(current) : 0;

    root.innerHTML = '';
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = current ? current.value : '';

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.id = id;
    trigger.className = 'cselect__trigger';
    trigger.setAttribute('role', 'combobox');
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', listId);

    const trigIc = document.createElement('span');
    trigIc.className = 'cselect__ic';
    trigIc.setAttribute('aria-hidden', 'true');
    const trigVal = document.createElement('span');
    trigVal.className = 'cselect__val';
    const trigLabel = document.createElement('span');
    trigLabel.className = 'cselect__label';
    const trigMeta = document.createElement('span');
    trigMeta.className = 'cselect__meta';
    trigVal.append(trigLabel, trigMeta);
    trigger.append(trigIc, trigVal);
    trigger.insertAdjacentHTML('beforeend', CHEV_SVG);

    const menu = document.createElement('ul');
    menu.id = listId;
    menu.className = 'cselect__menu';
    menu.setAttribute('role', 'listbox');
    menu.tabIndex = -1;
    menu.hidden = true;

    const optEls = [];
    items.forEach((it) => {
      if (it.group) {
        const g = document.createElement('li');
        g.className = 'cselect__group';
        g.setAttribute('role', 'presentation');
        g.textContent = it.group;
        menu.append(g);
        return;
      }
      const li = document.createElement('li');
      li.className = 'cselect__opt';
      li.setAttribute('role', 'option');
      li.dataset.value = it.value;
      li.setAttribute('aria-selected', String(current && it.value === current.value));

      const ic = document.createElement('span');
      ic.className = 'cselect__ic';
      ic.setAttribute('aria-hidden', 'true');
      ic.innerHTML = it.icon || '';

      const txt = document.createElement('span');
      txt.className = 'cselect__val';
      const lbl = document.createElement('span');
      lbl.className = 'cselect__label';
      lbl.textContent = it.label;
      txt.append(lbl);
      if (it.meta) {
        const m = document.createElement('span');
        m.className = 'cselect__meta';
        m.textContent = it.meta;
        txt.append(m);
      }

      li.append(ic, txt);
      li.insertAdjacentHTML('beforeend', CHECK_SVG);
      const idx = optEls.length;
      li.addEventListener('mouseenter', () => setActive(idx));
      li.addEventListener('click', (e) => {
        e.stopPropagation();
        select(it.value, true);
        ctrl.close();
        trigger.focus();
      });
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
      optEls.forEach((el, i) => {
        el.setAttribute('aria-selected', String(flatOptions[i].value === current.value));
      });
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
      current = next;
      activeIdx = flatOptions.indexOf(next);
      syncTrigger();
      if (fire && changed && onChange) onChange(current.value);
    };

    const ctrl = {
      get value() { return input.value; },
      set value(v) { select(v, false); },
      open() {
        closeAllSelects(ctrl);
        const rect = trigger.getBoundingClientRect();
        const spaceBelow = window.innerHeight - rect.bottom;
        const spaceAbove = rect.top;
        root.classList.toggle('cselect--up', spaceBelow < 260 && spaceAbove > spaceBelow);
        root.classList.add('is-open');
        menu.hidden = false;
        trigger.setAttribute('aria-expanded', 'true');
        openSelects.add(ctrl);
        setActive(current ? flatOptions.indexOf(current) : 0);
      },
      close() {
        if (!root.classList.contains('is-open')) return;
        root.classList.remove('is-open', 'cselect--up');
        menu.hidden = true;
        trigger.setAttribute('aria-expanded', 'false');
        openSelects.delete(ctrl);
      },
      toggle() {
        if (root.classList.contains('is-open')) ctrl.close();
        else ctrl.open();
      },
    };

    trigger.addEventListener('click', (e) => { e.stopPropagation(); ctrl.toggle(); });
    trigger.addEventListener('keydown', (e) => {
      const isOpen = root.classList.contains('is-open');
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!isOpen) ctrl.open();
        else setActive(activeIdx + 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (!isOpen) ctrl.open();
        else setActive(activeIdx - 1);
      } else if (e.key === 'Home' && isOpen) {
        e.preventDefault(); setActive(0);
      } else if (e.key === 'End' && isOpen) {
        e.preventDefault(); setActive(optEls.length - 1);
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (isOpen && flatOptions[activeIdx]) {
          select(flatOptions[activeIdx].value, true);
          ctrl.close();
        } else {
          ctrl.open();
        }
      } else if (e.key === 'Escape' && isOpen) {
        e.preventDefault(); ctrl.close();
      } else if (e.key === 'Tab' && isOpen) {
        ctrl.close();
      }
    });

    syncTrigger();
    cselects.set(name, ctrl);
    return ctrl;
  };

  // Mount static Sky dropdowns immediately
  mountSelect($('[data-cselect="leadSource"]'), SOURCE_OPTIONS, 'credits');
  mountSelect($('[data-cselect="sidekickSource"]'), SOURCE_OPTIONS, 'credits');
  mountSelect($('[data-cselect="dial"]'), DIAL_OPTIONS, 'balanced');
  mountSelect($('[data-cselect="effort"]'), EFFORT_OPTIONS, 'medium');

  let skyCatalog = [];
  const updateSkyWarn = () => {
    const wEl = $('[data-sky-warn]');
    const leadCtrl = cselects.get('leadModel');
    const sideCtrl = cselects.get('sidekickModel');
    if (!wEl || !leadCtrl || !sideCtrl) return;
    const l = skyCatalog.find((m) => m.id === leadCtrl.value);
    const s = skyCatalog.find((m) => m.id === sideCtrl.value);
    if (l && s && s.outputUsd >= l.outputUsd && l.outputUsd > 0) {
      wEl.hidden = false;
      wEl.textContent = `Warning: ${s.name} ($${s.outputUsd}/M out) costs as much as or more than ${l.name} ($${l.outputUsd}/M out) — this pair will not save money.`;
    } else {
      wEl.hidden = true;
      wEl.textContent = '';
    }
  };

  const render = (me) => {
    $('[data-me-name]').textContent = me.user.name ? `, ${me.user.name.split(' ')[0]}` : '';
    $('[data-me-email]').textContent = me.user.email;
    keysList.innerHTML = '';
    if (!me.keys.length) {
      const li = document.createElement('li'); li.className = 'acct__empty'; li.textContent = 'No keys yet.'; keysList.append(li);
    }
    me.keys.forEach((k) => {
      const li = document.createElement('li');
      const name = document.createElement('span'); name.textContent = k.name;
      const pre = document.createElement('code'); pre.textContent = `${k.prefix}…`;
      const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'link-btn'; btn.textContent = 'Revoke';
      btn.addEventListener('click', async () => { await api(`/api/keys/${k.id}`, { method: 'DELETE' }); load(); });
      li.append(name, pre, btn); keysList.append(li);
    });
    const or = me.providerKeys.find((p) => p.provider === 'openrouter');
    $('[data-or-saved]').hidden = !or;
    if (or) $('[data-or-last4]').textContent = or.last4;
    me.waitlist.forEach((w) => {
      const b = acct.querySelector(`[data-plan="${w.plan}"]`);
      if (b && !b.disabled) { b.disabled = true; b.textContent += ' · requested'; }
    });
    const planActive = $('[data-plan-active]');
    if (planActive && me.plan && me.plan.tier && me.plan.tier !== 'free') {
      const label = PLAN_LABELS[me.plan.tier] || (me.plan.tier.charAt(0).toUpperCase() + me.plan.tier.slice(1));
      planActive.hidden = false;
      $('[data-plan-badge]').textContent = me.plan.comped ? `${label} · free grant` : `${label} · active`;
      $('[data-plan-note]').textContent = me.plan.note || 'Active on your account';
      const copy = $('[data-plans-copy]');
      if (copy) copy.textContent = `You are on the ${label} tier. You can still request add-ons or another tier below.`;
      const btn = acct.querySelector(`[data-plan="${me.plan.tier}"]`);
      if (btn && !btn.dataset.activePlan) {
        btn.dataset.activePlan = '1';
        btn.disabled = true;
        btn.classList.add('is-active-plan');
        btn.textContent = `${label} · active`;
      }
    }

    // Populate Sky pair catalog & saved named pairs
    skyCatalog = Array.isArray(me.skyCatalog) ? me.skyCatalog : [];
    if (!cselects.has('leadModel') && skyCatalog.length) {
      const toOpt = (m) => ({
        value: m.id,
        label: m.name,
        meta: `$${m.inputUsd} / $${m.outputUsd}`,
        icon: modelIconHtml(m.id, m.name),
      });
      const leads = skyCatalog.filter((m) => m.roleHint === 'lead').map(toOpt);
      const sides = skyCatalog.filter((m) => m.roleHint === 'sidekick').map(toOpt);
      const leadItems = [
        ...(leads.length ? [{ group: 'Lead models' }, ...leads] : []),
        ...(sides.length ? [{ group: 'Sidekick models' }, ...sides] : []),
      ];
      const sideItems = [
        ...(sides.length ? [{ group: 'Sidekick models' }, ...sides] : []),
        ...(leads.length ? [{ group: 'Lead models' }, ...leads] : []),
      ];
      mountSelect($('[data-cselect="leadModel"]'), leadItems, 'anthropic/claude-opus-5.5', updateSkyWarn);
      mountSelect($('[data-cselect="sidekickModel"]'), sideItems, 'anthropic/claude-haiku-5.5', updateSkyWarn);
    }
    updateSkyWarn();

    const skyList = $('[data-sky-list]');
    if (skyList) {
      skyList.innerHTML = '';
      const pairs = Array.isArray(me.skyPairs) ? me.skyPairs : [];
      if (!pairs.length) {
        const li = document.createElement('li'); li.className = 'acct__empty'; li.textContent = 'No saved Sky pairs yet.'; skyList.append(li);
      } else {
        pairs.forEach((p) => {
          const li = document.createElement('li');
          li.className = 'sky-item';
          const head = document.createElement('div');
          head.className = 'sky-item__head';
          const idCode = document.createElement('code'); idCode.textContent = `sky/${p.slug}`;
          const badge = document.createElement('span');
          badge.className = p.verified ? 'sky-badge sky-badge--ok' : 'sky-badge';
          badge.textContent = p.verified ? 'verified' : 'unverified';
          head.append(idCode, badge);

          const meta = document.createElement('span');
          meta.className = 'muted t-small';
          meta.textContent = `${p.leadModel.split('/')[1] || p.leadModel} (${p.leadSource}) + ${p.sidekickModel.split('/')[1] || p.sidekickModel} (${p.sidekickSource}) · ${p.dial}`;

          const acts = document.createElement('div');
          acts.className = 'sky-item__acts';
          const verBtn = document.createElement('button'); verBtn.type = 'button'; verBtn.className = 'link-btn';
          verBtn.textContent = p.verified ? 'Re-test' : 'Verify';
          verBtn.addEventListener('click', async () => {
            verBtn.disabled = true; verBtn.textContent = 'Testing…';
            const r = await api(`/api/sky-pairs/${p.slug}/verify`, { method: 'POST', body: {} });
            $('[data-sky-status]').textContent = r.ok && r.data?.ok
              ? `Verified sky/${p.slug} (${r.data.routed.role} → ${r.data.routed.model}).`
              : (r.data?.message || r.data?.error || 'Test failed — check your OpenRouter key.');
            load();
          });
          const delBtn = document.createElement('button'); delBtn.type = 'button'; delBtn.className = 'link-btn';
          delBtn.textContent = 'Remove';
          delBtn.addEventListener('click', async () => { await api(`/api/sky-pairs/${p.slug}`, { method: 'DELETE' }); load(); });
          acts.append(verBtn, delBtn);

          li.append(head, meta, acts);
          skyList.append(li);
        });
      }
    }

    // Live routing & usage stats
    if (me.usage) {
      const tot = me.usage.total || 0;
      const side = me.usage.sidekickCalls || 0;
      const lead = me.usage.leadCalls || 0;
      const tEl = $('[data-u-total]'); if (tEl) tEl.textContent = String(tot);
      const sEl = $('[data-u-side]'); if (sEl) sEl.textContent = tot ? `${Math.round((side / tot) * 100)}%` : '—';
      const lEl = $('[data-u-lead]'); if (lEl) lEl.textContent = String(lead);
      const uList = $('[data-usage-list]');
      if (uList) {
        uList.innerHTML = '';
        if (!me.usage.recent || !me.usage.recent.length) {
          const li = document.createElement('li'); li.className = 'acct__empty'; li.textContent = 'No gateway calls yet.'; uList.append(li);
        } else {
          me.usage.recent.forEach((row) => {
            const li = document.createElement('li');
            const badge = document.createElement('span');
            badge.className = row.role === 'lead' ? 'u-role u-role--lead' : 'u-role';
            badge.textContent = row.role;
            const info = document.createElement('code');
            info.textContent = `${row.pair} → ${row.model}`;
            const st = document.createElement('span');
            st.className = 'muted';
            st.textContent = `${row.reason.replace('_', ' ')} · ${row.status}`;
            li.append(badge, info, st);
            uList.append(li);
          });
        }
      }
    }
  };

  const gate = document.querySelector('[data-acct-gate]');
  const body = document.querySelector('[data-acct-body]');
  const showGate = (title, text) => {
    body.hidden = true; gate.hidden = false;
    gate.querySelector('[data-gate-title]').textContent = title;
    gate.querySelector('[data-gate-text]').textContent = text;
    gate.querySelector('[data-gate-actions]').hidden = false;
  };
  gate.querySelector('[data-gate-retry]').addEventListener('click', () => load());

  // The account UI stays hidden until /api/me answers with a signed-in user: signed out goes to
  // sign in, and an unreachable API shows a retry instead of an empty "Hello." page.
  const load = async () => {
    let r;
    try { r = await api('/api/me'); } catch { r = { ok: false, status: 0, data: null }; }
    if (r.status === 401) { location.replace('signin.html'); return; }
    if (!r.ok || !r.data || !r.data.user) {
      showGate('We could not load your account', 'The account service did not answer. Check your connection and try again, or sign in again.');
      return;
    }
    render(r.data);
    gate.hidden = true; body.hidden = false;
  };

  $('[data-newkey]').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = e.target.name.value.trim() || 'Default';
    const r = await api('/api/keys', { method: 'POST', body: { name } });
    if (r.ok) {
      $('[data-reveal]').hidden = false;
      $('[data-reveal-key]').textContent = r.data.key;
      e.target.reset();
      load();
    }
  });
  $('[data-copy]').addEventListener('click', async (e) => {
    try { await navigator.clipboard.writeText($('[data-reveal-key]').textContent); e.target.textContent = 'Copied'; } catch { /* clipboard blocked */ }
  });
  $('[data-orkey]').addEventListener('submit', async (e) => {
    e.preventDefault();
    const key = e.target.key.value.trim();
    const r = await api('/api/provider-keys/openrouter', { method: 'PUT', body: { key } });
    if (r.ok) { e.target.reset(); load(); }
  });
  $('[data-or-remove]').addEventListener('click', async () => { await api('/api/provider-keys/openrouter', { method: 'DELETE' }); load(); });
  acct.querySelectorAll('[data-plan]').forEach((b) => b.addEventListener('click', async () => {
    const me = await api('/api/me');
    const r = await api('/api/waitlist', { method: 'POST', body: { email: me.data.user.email, plan: b.dataset.plan } });
    $('[data-plans-status]').textContent = r.ok ? 'Request saved. We will email you when billing opens.' : 'Could not save that request.';
    load();
  }));
  const skyForm = $('[data-sky-new]');
  if (skyForm) {
    skyForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const status = $('[data-sky-status]');
      const fd = Object.fromEntries(new FormData(skyForm));
      status.textContent = 'Saving…';
      const r = await api('/api/sky-pairs', { method: 'POST', body: fd });
      if (r.ok) {
        const warn = r.data?.warnings?.length ? ` (${r.data.warnings[0]})` : '';
        status.textContent = `Saved ${r.data.modelId} as unverified.${warn}`;
        skyForm.slug.value = '';
        load();
      } else {
        status.textContent = r.data?.message || 'Could not save Sky pair.';
      }
    });
  }

  const testBtn = $('[data-test-gw]');
  if (testBtn) {
    testBtn.addEventListener('click', async () => {
      const status = $('[data-test-status]');
      testBtn.disabled = true;
      status.textContent = 'Routing test call via albireo/free…';
      const r = await api('/api/test-gateway', { method: 'POST', body: { pair: 'albireo/free' } });
      testBtn.disabled = false;
      if (r.ok && r.data && r.data.ok) {
        status.textContent = `OK (${r.data.routed.role} → ${r.data.routed.model}): "${r.data.reply}"`;
        load();
      } else {
        const msg = (r.data && (r.data.message || r.data.error)) || `Error ${r.status}`;
        status.textContent = msg;
      }
    });
  }

  // Orbit card: status from GET /api/orbit/vm when the control plane is live; otherwise a plain invitation.
  const orbitCard = $('[data-orbit-card]');
  if (orbitCard) {
    const NAMES = { openclaw: 'OpenClaw', hermes: 'Hermes Agent', goose: 'Goose', opencode: 'OpenCode', fx: 'fx', pi: 'Pi' };
    const REGIONS = { eu: 'Europe', us: 'United States' };
    const loadOrbit = async () => {
      let r;
      try { r = await api('/api/orbit/vm'); } catch { r = { ok: false, status: 0, data: null }; }
      if (!r.ok || !r.data || !r.data.id) return; // none, signed out or API not deployed yet: keep the default invitation
      const vm = r.data;
      const state = vm.status === 'running' ? (vm.connected ? 'Running' : 'Running, connecting') : vm.status === 'provisioning' ? 'Starting' : vm.status;
      $('[data-orbit-text]').textContent = `${vm.hostname || 'Your Orbit VM'} is ${state.toLowerCase()}.`;
      $('[data-orbit-harness]').textContent = NAMES[vm.harness] || vm.harness || '—';
      $('[data-orbit-region]').textContent = REGIONS[vm.region] || vm.region || '—';
      $('[data-orbit-status]').textContent = state;
      $('[data-orbit-facts]').hidden = false;
      const main = $('[data-orbit-main]');
      if (vm.status === 'running') { main.textContent = 'Open Orbit'; main.href = 'orbit-app.html'; }
      else { main.textContent = 'See launch progress'; main.href = 'orbit-setup.html'; }
    };
    loadOrbit();
  }

  $('[data-signout]').addEventListener('click', async () => { await api('/api/auth/sign-out', { method: 'POST', body: {} }); location.href = 'index.html'; });

  load();
}
