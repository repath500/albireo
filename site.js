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
    for (const part of parts) {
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
  const heads = [...document.querySelectorAll('main section:not(.hero) h2, footer.closing h2')];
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
