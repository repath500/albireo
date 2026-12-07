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

    // Populate custom `sky` pair selects once
    const leadSel = $('[name="leadModel"]');
    const sideSel = $('[name="sidekickModel"]');
    if (leadSel && sideSel && !leadSel.options.length && Array.isArray(me.skyModels)) {
      me.skyModels.forEach((m) => {
        leadSel.add(new Option(m, m));
        sideSel.add(new Option(m, m));
      });
    }
    if (me.sky && leadSel && sideSel) {
      if (![...leadSel.options].some((o) => o.value === me.sky.leadModel)) leadSel.add(new Option(me.sky.leadModel, me.sky.leadModel));
      if (![...sideSel.options].some((o) => o.value === me.sky.sidekickModel)) sideSel.add(new Option(me.sky.sidekickModel, me.sky.sidekickModel));
      leadSel.value = me.sky.leadModel;
      sideSel.value = me.sky.sidekickModel;
      const effSel = $('[name="effort"]');
      if (effSel) effSel.value = me.sky.effort || 'medium';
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

  const load = async () => {
    const r = await api('/api/me');
    if (r.status === 401) { location.replace('signin.html'); return; }
    if (r.ok) render(r.data);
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
  const skyForm = $('[data-sky]');
  if (skyForm) {
    skyForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const status = $('[data-sky-status]');
      const fd = Object.fromEntries(new FormData(skyForm));
      status.textContent = 'Saving…';
      const r = await api('/api/sky', { method: 'PUT', body: fd });
      status.textContent = r.ok ? 'Saved. Use model ID albireo/sky.' : 'Could not save sky pair.';
      if (r.ok) load();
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

  $('[data-signout]').addEventListener('click', async () => { await api('/api/auth/sign-out', { method: 'POST', body: {} }); location.href = 'index.html'; });

  load();
}
