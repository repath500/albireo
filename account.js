// Albireo accounts: sign in / sign up (Better Auth at /api/auth) and the account page (/api/*).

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

    // Populate Sky pair catalog & saved named pairs
    let catalog = Array.isArray(me.skyCatalog) ? me.skyCatalog : [];
    const leadSel = $('[name="leadModel"]');
    const sideSel = $('[name="sidekickModel"]');
    if (leadSel && sideSel && !leadSel.options.length && catalog.length) {
      catalog.forEach((m) => {
        const label = `${m.name} ($${m.inputUsd} / $${m.outputUsd})`;
        leadSel.add(new Option(label, m.id));
        sideSel.add(new Option(label, m.id));
      });
      leadSel.value = 'anthropic/claude-opus-5.5';
      sideSel.value = 'anthropic/claude-haiku-5.5';
    }
    const updateSkyWarn = () => {
      const wEl = $('[data-sky-warn]');
      if (!wEl || !leadSel || !sideSel) return;
      const l = catalog.find((m) => m.id === leadSel.value);
      const s = catalog.find((m) => m.id === sideSel.value);
      if (l && s && s.outputUsd >= l.outputUsd && l.outputUsd > 0) {
        wEl.hidden = false;
        wEl.textContent = `Warning: ${s.name} ($${s.outputUsd}/M out) costs as much as or more than ${l.name} ($${l.outputUsd}/M out) — this pair will not save money.`;
      } else {
        wEl.hidden = true;
        wEl.textContent = '';
      }
    };
    if (leadSel && sideSel && !leadSel.dataset.wired) {
      leadSel.dataset.wired = '1';
      leadSel.addEventListener('change', updateSkyWarn);
      sideSel.addEventListener('change', updateSkyWarn);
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
