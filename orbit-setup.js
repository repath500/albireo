// Albireo Orbit: 1-step onboarding wizard.
// Contract: docs/ORBIT_PROTOCOL.md. REST only here (GET/POST /api/orbit/vm); optional provider keys never
// go through REST. They are sent to the VM over the tunnel (`secrets.set` RPC) once orbitd is online.
// If the control plane is not deployed yet, the same page turns into the waitlist form (plan "orbit").
// ?mock=1 runs the whole flow against an in-memory fake so the UI can be tried without a backend.

const root = document.querySelector('[data-setup]');
if (root) {
  const $ = (s, r = root) => r.querySelector(s);
  const MOCK = new URLSearchParams(location.search).get('mock') === '1';
  const HARNESS = { openclaw: 'OpenClaw', hermes: 'Hermes Agent', goose: 'Goose', opencode: 'OpenCode', fx: 'fx', pi: 'Pi' };
  const REGION = { eu: 'Europe', us: 'United States' };
  const POLL_MS = 2000;
  const POLL_MAX = 150; // about five minutes

  /* ---------- tiny fetch wrapper: never throws ---------- */
  const realApi = async (path, opts = {}) => {
    try {
      const res = await fetch(path, {
        credentials: 'same-origin',
        ...opts,
        headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
      });
      const isJson = (res.headers.get('content-type') || '').includes('json');
      let data = null;
      if (isJson) { try { data = await res.json(); } catch { /* empty body */ } }
      return { ok: res.ok, status: res.status, data, isJson, net: false };
    } catch {
      return { ok: false, status: 0, data: null, isJson: false, net: true };
    }
  };

  /* ---------- mock backend (?mock=1) ---------- */
  const mockState = { vm: null, t0: 0 };
  const mockApi = async (path, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    const reply = (status, data) => ({ ok: status < 300, status, data, isJson: true, net: false });
    await new Promise((r) => setTimeout(r, 250));
    if (path === '/api/orbit/vm' && method === 'POST') {
      mockState.t0 = Date.now();
      mockState.vm = { id: 'vm_mock', harness: opts.body.harness, region: opts.body.region, hostname: `orbit-${opts.body.region}-01.vm`, specs: { vcpu: 2, ramGb: 4, diskGb: 40 }, createdAt: mockState.t0 };
      return reply(201, { ...mockState.vm, status: 'provisioning', connected: false });
    }
    if (path === '/api/orbit/vm') {
      if (!mockState.vm) return reply(404, { error: 'none' });
      const age = Date.now() - mockState.t0;
      return reply(200, { ...mockState.vm, status: age < 4000 ? 'provisioning' : 'running', connected: age > 8000 });
    }
    if (path === '/api/waitlist') return reply(200, { ok: true });
    if (path === '/api/auth/get-session') return reply(200, { user: { email: 'you@example.com' } });
    return reply(404, null);
  };
  const api = MOCK ? mockApi : realApi;

  /* ---------- screens ---------- */
  const screens = [...root.querySelectorAll('[data-screen]')];
  const show = (name) => {
    screens.forEach((s) => { s.hidden = s.dataset.screen !== name; });
    const target = root.querySelector(`[data-screen="${name}"]`);
    const h = target && target.querySelector('h1, h2');
    if (h && name !== 'loading') { h.setAttribute('tabindex', '-1'); h.focus({ preventScroll: true }); }
  };

  const form = $('[data-screen="form"]');
  const statusEl = $('[data-status]');
  const sumHarness = $('[data-sum-harness]');
  const sumRegion = $('[data-sum-region]');
  const val = (name) => form.querySelector(`input[name="${name}"]:checked`).value;
  const syncSummary = () => {
    sumHarness.textContent = HARNESS[val('harness')];
    sumRegion.textContent = REGION[val('region')];
  };
  form.addEventListener('change', syncSummary);

  // ?harness=hermes&region=us preselects from a link
  const qs = new URLSearchParams(location.search);
  [['harness', HARNESS], ['region', REGION]].forEach(([name, map]) => {
    const v = qs.get(name);
    const input = v && map[v] && form.querySelector(`input[name="${name}"][value="${v}"]`);
    if (input) input.checked = true;
  });
  syncSummary();

  let mode = 'launch'; // launch | waitlist
  const setMode = async (m) => {
    mode = m;
    $('[data-launch-only]').hidden = m !== 'launch';
    $('[data-waitlist-only]').hidden = m !== 'waitlist';
    $('[data-keys-set]').hidden = m !== 'launch';
    if (m === 'waitlist') {
      const email = $('#wl-email');
      if (!email.value) {
        const s = await api('/api/auth/get-session');
        const mail = s.ok && s.data && s.data.user && s.data.user.email;
        if (mail && !email.value) email.value = mail;
      }
    }
  };

  /* ---------- waitlist ---------- */
  const joinWaitlist = async () => {
    const email = $('#wl-email').value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { statusEl.textContent = 'Write an email address with an @, like name@example.com.'; $('#wl-email').focus(); return; }
    const btn = $('[data-waitlist]');
    btn.disabled = true; statusEl.textContent = 'Saving…';
    const r = await api('/api/waitlist', { method: 'POST', body: { email, plan: 'orbit' } });
    btn.disabled = false;
    if (r.ok) {
      statusEl.textContent = `You are on the list. We will write to ${email} when Orbit opens.`;
      btn.textContent = 'On the waitlist'; btn.disabled = true;
    } else {
      statusEl.textContent = 'Could not save that. Try again in a moment.';
    }
  };

  /* ---------- progress ---------- */
  const stepEls = Object.fromEntries([...root.querySelectorAll('[data-step]')].map((li) => [li.dataset.step, li]));
  const progStatus = $('[data-prog-status]');
  const setStep = (active, doneThrough) => {
    const order = ['provision', 'boot', 'connect', 'keys'];
    order.forEach((k, i) => {
      const li = stepEls[k];
      li.classList.toggle('is-done', i <= doneThrough);
      li.classList.toggle('is-active', i === active);
      if (i === active) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
    });
  };

  // keys live only in this closure until sent; never in storage
  let pendingKeys = [];
  const collectKeys = () => [...form.querySelectorAll('.osu__keyrows input')]
    .map((i) => ({ name: i.name, value: i.value.trim() })).filter((k) => k.value);
  const wipeKeys = () => { pendingKeys = []; form.querySelectorAll('.osu__keyrows input').forEach((i) => { i.value = ''; }); };

  const sendKeys = (keys) => new Promise((resolve) => {
    if (!keys.length) return resolve({ sent: 0, total: 0 });
    if (MOCK) return setTimeout(() => resolve({ sent: keys.length, total: keys.length }), 800);
    let sent = 0; let got = 0; let done = false; let ws;
    let timer;
    const finish = () => { if (done) return; done = true; clearTimeout(timer); try { ws.close(); } catch { /* closed */ } resolve({ sent, total: keys.length }); };
    try { ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/orbit/tunnel`); } catch { return resolve({ sent: 0, total: keys.length }); }
    timer = setTimeout(finish, 20000);
    ws.onopen = () => keys.forEach((k, i) => ws.send(JSON.stringify({ id: `k${i}`, type: 'rpc', method: 'secrets.set', params: { name: k.name, value: k.value } })));
    ws.onmessage = (e) => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.type !== 'rpc.result' || !/^k\d+$/.test(m.id || '')) return;
      got += 1; if (m.ok) sent += 1;
      if (got >= keys.length) finish();
    };
    ws.onerror = finish;
    ws.onclose = finish;
  });

  let pollToken = 0;
  let progressVm = null;
  const trackVm = async (vm) => {
    progressVm = vm;
    const token = ++pollToken;
    show('progress');
    $('[data-prog-retry]').hidden = true; $('[data-prog-actions]').hidden = true;
    $('[data-prog-title]').textContent = 'Starting your VM…';
    $('[data-prog-sub]').textContent = 'This usually takes about 30 seconds. You can leave this page open.';
    $('[data-region-label]').textContent = vm.region ? ` in ${REGION[vm.region] || vm.region}` : '';
    $('[data-harness-label]').textContent = HARNESS[vm.harness] || 'your harness';
    stepEls.keys.hidden = pendingKeys.length === 0;
    progStatus.textContent = '';
    let keysDone = false;
    for (let i = 0; i < POLL_MAX; i += 1) {
      const r = await api('/api/orbit/vm');
      if (token !== pollToken) return;
      if (r.status === 401) { show('signin'); return; }
      if (r.ok && r.data) {
        vm = r.data;
        if (vm.status === 'error') {
          progressVm = vm;
          setStep(-1, -1);
          $('[data-prog-title]').textContent = 'Your VM hit a problem';
          $('[data-prog-sub]').textContent = 'Something went wrong while starting it. Check again in a minute, or email us and we will sort it out.';
          $('[data-prog-retry]').hidden = false;
          return;
        }
        if (vm.status === 'provisioning') setStep(0, -1);
        else if (vm.status === 'running' && !vm.connected) { setStep(1, 0); $('[data-prog-actions]').hidden = false; }
        else if (vm.status === 'running' && vm.connected) {
          if (pendingKeys.length && !keysDone) {
            setStep(3, 2);
            progStatus.textContent = 'Saving your keys to the VM vault…';
            const res = await sendKeys(pendingKeys);
            if (token !== pollToken) return;
            keysDone = true;
            const n = pendingKeys.length;
            wipeKeys();
            progStatus.textContent = res.sent === n
              ? `${n === 1 ? 'Your key is' : `All ${n} keys are`} in the VM vault.`
              : 'We could not reach your VM to save the keys. Add them in Orbit under Settings, Secrets.';
          }
          setStep(-1, 3);
          $('[data-prog-title]').textContent = 'Your VM is live';
          $('[data-prog-sub]').textContent = `${vm.hostname ? `${vm.hostname} is` : 'It is'} running ${HARNESS[vm.harness] || 'your harness'} and connected. Open the chat to say hello.`;
          $('[data-prog-actions]').hidden = false;
          return;
        }
        // keep the "Open Orbit" link available once the VM itself is running
        if (vm.status === 'running') $('[data-prog-actions]').hidden = false;
      } else if (r.status === 404 && r.isJson) {
        $('[data-prog-title]').textContent = 'We lost track of your VM';
        $('[data-prog-sub]').textContent = 'It no longer shows up on your account. Go back and launch again.';
        $('[data-prog-retry]').hidden = false;
        return;
      }
      await new Promise((res) => setTimeout(res, POLL_MS));
    }
    if (token !== pollToken) return;
    $('[data-prog-title]').textContent = 'Taking longer than usual';
    $('[data-prog-sub]').textContent = 'Your VM is still starting. You can keep waiting, or check again in a minute.';
    $('[data-prog-retry]').hidden = false;
  };
  $('[data-retry]').addEventListener('click', async () => {
    const r = await api('/api/orbit/vm');
    if (r.ok && r.data) trackVm(r.data); else { await setMode('launch'); show('form'); }
  });
  const relaunch = $('[data-relaunch]');
  if (relaunch) relaunch.addEventListener('click', async () => {
    const vm = progressVm || {};
    relaunch.disabled = true;
    relaunch.textContent = 'Retrying…';
    const r = await api('/api/orbit/vm', {
      method: 'POST',
      body: { harness: vm.harness || val('harness'), region: vm.region || val('region') },
    });
    relaunch.disabled = false;
    relaunch.textContent = 'Retry launch';
    if (r.ok && r.data) { trackVm(r.data); return; }
    progStatus.textContent = (r.data && (r.data.message || r.data.error))
      ? `Retry failed: ${r.data.message || r.data.error}.`
      : 'Retry failed. Check again in a minute.';
  });

  /* ---------- launch ---------- */
  const launch = async () => {
    const btn = $('[data-launch]');
    pendingKeys = collectKeys();
    btn.disabled = true; statusEl.textContent = 'Reserving your VM…';
    const r = await api('/api/orbit/vm', { method: 'POST', body: { harness: val('harness'), region: val('region') } });
    btn.disabled = false;
    if (r.ok && r.data) { statusEl.textContent = ''; trackVm(r.data); return; }
    if (r.status === 401) { show('signin'); return; }
    if (r.status === 409) { const g = await api('/api/orbit/vm'); if (g.ok && g.data) { trackVm(g.data); return; } }
    if (r.status === 402 || r.status === 403) {
      await setMode('waitlist');
      statusEl.textContent = 'Orbit billing is not open yet. Join the waitlist and we will write when it is.';
      return;
    }
    if (r.net || !r.isJson || r.status >= 500 || r.status === 404) {
      await setMode('waitlist');
      statusEl.textContent = 'Orbit is not open for launches yet. Join the waitlist and we will write when it is.';
      return;
    }
    statusEl.textContent = (r.data && (r.data.message || r.data.error)) ? `Could not launch: ${r.data.message || r.data.error}.` : 'Could not launch your VM. Try again.';
  };

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (mode === 'waitlist') joinWaitlist(); else launch();
  });

  /* ---------- first paint: what state is this account in? ---------- */
  const existingFill = (vm) => {
    $('[data-ex-host]').textContent = vm.hostname || 'Your Orbit VM';
    $('[data-ex-status]').textContent = vm.status === 'running' ? (vm.connected ? 'Running, connected' : 'Running, connecting') : vm.status;
    $('[data-ex-harness]').textContent = HARNESS[vm.harness] || vm.harness || '—';
    $('[data-ex-region]').textContent = REGION[vm.region] || vm.region || '—';
  };
  (async () => {
    const r = await api('/api/orbit/vm');
    if (r.status === 401) { show('signin'); return; }
    if (r.ok && r.data && r.data.id) {
      if (r.data.status === 'provisioning' || (r.data.status === 'running' && !r.data.connected && Date.now() - (r.data.createdAt || 0) < 5 * 60 * 1000)) { trackVm(r.data); return; }
      existingFill(r.data); show('existing'); return;
    }
    if (r.status === 404 && r.isJson) { await setMode('launch'); show('form'); return; }
    await setMode('waitlist'); show('form'); // control plane not reachable yet
  })();
}
