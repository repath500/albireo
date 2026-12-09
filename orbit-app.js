/* Albireo Orbit — chat app (vanilla JS, no build step).
 * Talks to the control plane (/api/orbit/*) and the VM tunnel (WebSocket) exactly as
 * docs/ORBIT_PROTOCOL.md specifies. `?mock=1` (or a failing /api/orbit/vm on localhost)
 * swaps in an in-browser mock VM that streams scripted runs covering every RunEvent.
 */
(() => {
"use strict";

/* ============================================================ utils */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ESC[c]);
const escText = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ESC[c]);
const uid = (p = "") => p + Math.random().toString(36).slice(2, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const store = {
  get(k, d = null) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "html") el.innerHTML = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(kid));
  return el;
}
const domain = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return String(u || ""); } };
const fmtMs = (ms) => ms < 1000 ? `${Math.round(ms)}ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
const fmtTok = (n) => n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n);
const fmtUsd = (n, d = 2) => "$" + Number(n || 0).toFixed(d);
// Run-footer telemetry (protocol v0.2 RunUsage): "Sonnet 5.5" from "anthropic/claude-sonnet-5.5", and the hover breakdown.
const baselineName = (m) => String(m || "").split("/").pop().replace(/^claude-/, "").replace(/-(?=[a-z])/gi, " ").replace(/-/g, " ").replace(/\b[a-z]/g, (c) => c.toUpperCase()).replace(/^Gpt\b/, "GPT");
const usageTip = (u) => [
  `${u.inputTokens} input tokens` + (u.cacheReadTokens != null ? ` (${u.cacheReadTokens} cache read, ${u.cacheWriteTokens || 0} cache write)` : ""),
  `${u.outputTokens} output tokens` + (u.reasoningTokens ? ` (${u.reasoningTokens} reasoning)` : ""),
  u.costUsd != null ? `Paid ${fmtUsd(u.costUsd, 4)}` : null,
  u.baselineUsd != null ? `${baselineName(u.baselineModel)} alone at list price: ${fmtUsd(u.baselineUsd, 4)}` : null,
].filter(Boolean).join("\n");
const fmtBytes = (b) => b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`;
function relTime(ts) {
  const d = (Date.now() - ts) / 1000;
  if (d < 45) return "now";
  if (d < 3600) return Math.round(d / 60) + "m";
  if (d < 86400) return Math.round(d / 3600) + "h";
  if (d < 86400 * 7) return Math.round(d / 86400) + "d";
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
function hue(s) { let x = 0; for (const c of String(s)) x = (x * 31 + c.charCodeAt(0)) >>> 0; return x % 360; }

/* ============================================================ icons (24px stroke) */
const ICONS = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  sidebar: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M9.5 4v16"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4L6 18M18 6l1.4-1.4"/>',
  moon: '<path d="M20.5 13.2A8.5 8.5 0 1 1 10.8 3.5a6.8 6.8 0 0 0 9.7 9.7z"/>',
  settings: '<path d="M10.3 3.2h3.4l.5 2.4 1.8 1 2.3-.8 1.7 2.9-1.8 1.6v2.1l1.8 1.6-1.7 2.9-2.3-.8-1.8 1-.5 2.4h-3.4l-.5-2.4-1.8-1-2.3.8-1.7-2.9 1.8-1.6v-2.1L3.5 8.7l1.7-2.9 2.3.8 1.8-1z"/><circle cx="12" cy="12" r="3"/>',
  "arrow-up": '<path d="M12 19V5M5.5 11.5L12 5l6.5 6.5"/>',
  "arrow-down": '<path d="M12 5v14M18.5 12.5L12 19l-6.5-6.5"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2.5"/>',
  paperclip: '<path d="M20.5 11.5l-8.3 8.3a5.2 5.2 0 0 1-7.4-7.4l8.6-8.6a3.5 3.5 0 0 1 5 5l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l7.9-7.9"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  telescope: '<path d="M3.5 13.5l11-5.5 2 4-11 5.5zM14.5 8l3.3-1.6 2 4-3.3 1.6M10 16.5L8 21M10 16.5L12 21"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.8-3.8"/>',
  "chevron-down": '<path d="M6 9l6 6 6-6"/>',
  "chevron-right": '<path d="M9 6l6 6-6 6"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/>',
  terminal: '<path d="M4.5 17l5.5-5-5.5-5M12 18.5h7.5"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
  folder: '<path d="M3 7.5a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.2 2"/>',
  book: '<path d="M5 18V6a2 2 0 0 1 2-2h12v13H7a2 2 0 0 0-2 2 2 2 0 0 0 2 2h12"/>',
  wrench: '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3.5 17.5l3 3 5.8-5.8a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-.6-.6-2.4z"/>',
  browser: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M3 9h18M6.5 6.5h.01M9 6.5h.01"/>',
  sunrise: '<path d="M12 3v5M9 5.5L12 3l3 2.5M4.9 10.9l1.4 1.4M19.1 10.9l-1.4 1.4M3 19h18M7 19a5 5 0 0 1 10 0"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
  send: '<path d="M21 3L10.5 13.5M21 3l-6.5 18-4-7.5L3 9.5z"/>',
  sliders: '<path d="M4 6h8M16 6h4M4 12h2M10 12h10M4 18h10M18 18h2"/><circle cx="14" cy="6" r="2"/><circle cx="8" cy="12" r="2"/><circle cx="16" cy="18" r="2"/>',
  cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9.5" y="9.5" width="5" height="5" rx="1"/><path d="M9 2.5V6M15 2.5V6M9 18v3.5M15 18v3.5M2.5 9H6M2.5 15H6M18 9h3.5M18 15h3.5"/>',
  key: '<circle cx="7.5" cy="15.5" r="4"/><path d="M10.4 12.6L20 3M16 7l3 3M18.5 4.5l2 2"/>',
  message: '<path d="M20.5 12a8.5 8.5 0 0 1-12.4 7.5L3.5 20.5l1-4.4A8.5 8.5 0 1 1 20.5 12z"/>',
  gauge: '<path d="M12 14l4.5-4.5M3.6 18a9 9 0 1 1 16.8 0"/>',
  server: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>',
  more: '<path d="M5.5 12h.01M12 12h.01M18.5 12h.01" stroke-width="3"/>',
  refresh: '<path d="M20 11a8 8 0 0 0-14.6-4.5M4 4v4h4M4 13a8 8 0 0 0 14.6 4.5M20 20v-4h-4"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
  play: '<path d="M7 5l12 7-12 7z"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M21 16l-5-5L5 20"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5h.01"/>',
  bot: '<rect x="4.5" y="8" width="15" height="11" rx="3"/><path d="M12 4v4M9.5 13h.01M14.5 13h.01"/>',
  download: '<path d="M12 4v11M7 10.5l5 5 5-5M5 20h14"/>',
  camera: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
  power: '<path d="M12 3v9M6.3 7a8 8 0 1 0 11.4 0"/>',
  spark: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M6 18l2.5-2.5M15.5 8.5L18 6"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  snapshot: '<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/><circle cx="12" cy="12" r="3"/>',
};
const icon = (n, cls = "i") => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${ICONS[n] || ""}</svg>`;
const iconEl = (n) => { const t = document.createElement("template"); t.innerHTML = icon(n); return t.content.firstChild; };
function hydrateIcons(root = document) {
  $$("[data-icon]", root).forEach((el) => { if (!el.querySelector(":scope > svg.i")) el.insertAdjacentHTML("afterbegin", icon(el.dataset.icon)); });
}
const LOBE = {};
let lobeN = 0;
function lobe(k) {
  if (!LOBE[k]) { const s = document.querySelector(`#lobe`)?.content.querySelector(`[data-k="${k}"]`); LOBE[k] = s ? s.innerHTML : ""; }
  const ids = [...LOBE[k].matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
  if (!ids.length) return LOBE[k];
  const n = ++lobeN; let out = LOBE[k];
  for (const id of ids) out = out.split(`"${id}"`).join(`"${id}-c${n}"`).split(`#${id})`).join(`#${id}-c${n})`);
  return out;
}

/* ============================================================ markdown (small, safe) */
const SAFE_URL = /^(https?:|mailto:|\/|#|\.\/)/i;
function safeUrl(u) { u = String(u || "").trim(); return SAFE_URL.test(u) ? u : null; }
function inline(src, ctx) {
  const codes = [];
  let s = String(src).replace(/`([^`\n]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  s = escText(s);
  // links [text](url)
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, t, u) => {
    const url = safeUrl(u.replace(/&amp;/g, "&"));
    return url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${t}</a>` : t;
  });
  // citations [n]
  s = s.replace(/\[(\d{1,2})\](?!\()/g, (m, n) => {
    const src = ctx?.sources?.get(+n);
    const href = src && safeUrl(src.url);
    if (!src || !href) return ctx?.streaming ? `<span class="cite" aria-hidden="true">${n}</span>` : m;
    return `<a class="cite" href="${esc(href)}" target="_blank" rel="noopener noreferrer" title="${esc(src.title + " — " + domain(src.url))}" aria-label="Source ${n}: ${esc(src.title)}">${n}</a>`;
  });
  // bare URLs
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g, (m, pre, u) => `${pre}<a href="${esc(u.replace(/&amp;/g, "&"))}" target="_blank" rel="noopener noreferrer">${u}</a>`);
  s = s.replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>").replace(/__([^_\n]+?)__/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*\w])\*(?!\s)([^*\n]+?)\*(?!\*)/g, "$1<em>$2</em>").replace(/(^|[^\w])_(?!\s)([^_\n]+?)_(?!\w)/g, "$1<em>$2</em>");
  s = s.replace(/~~([^~\n]+?)~~/g, "<del>$1</del>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${escText(codes[+i])}</code>`);
}
const KW = "const|let|var|function|return|if|else|elif|for|while|import|from|export|class|new|async|await|def|in|of|true|false|null|undefined|None|True|False|try|catch|except|with|as|type|interface|fn|pub|struct|use|echo|then|fi|do|done|lambda|yield|SELECT|FROM|WHERE|INSERT|UPDATE|AND|OR";
function highlight(code, lang) {
  const hashCmt = /^(sh|bash|zsh|shell|py|python|yaml|yml|toml|rb|ruby|conf|ini|dockerfile)$/i.test(lang || "");
  const re = new RegExp(`(${hashCmt ? "#[^\\n]*|" : ""}\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)|("(?:[^"\\\\\\n]|\\\\.)*"|'(?:[^'\\\\\\n]|\\\\.)*'|\`[^\`]*\`)|\\b(\\d+(?:\\.\\d+)?)\\b|\\b(${KW})\\b`, "g");
  let out = "", last = 0, m;
  while ((m = re.exec(code))) {
    out += escText(code.slice(last, m.index));
    const cls = m[1] ? "tk-c" : m[2] ? "tk-s" : m[3] ? "tk-n" : "tk-k";
    out += `<span class="${cls}">${escText(m[0])}</span>`;
    last = re.lastIndex;
  }
  return out + escText(code.slice(last));
}
function codeBlock(code, lang) {
  return `<div class="code"><div class="code__bar"><span>${esc(lang || "text")}</span><button type="button" class="code__copy" data-copy-code aria-label="Copy code">${icon("copy")}<span>Copy</span></button></div><pre><code>${highlight(code, lang)}</code></pre></div>`;
}
function splitRow(line) {
  let l = line.trim();
  if (l.startsWith("|")) l = l.slice(1);
  if (l.endsWith("|") && !l.endsWith("\\|")) l = l.slice(0, -1);
  return l.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}
const LIST_RE = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/;
function md(src, ctx = {}) {
  const lines = String(src || "").replace(/\r\n?/g, "\n").split("\n");
  let i = 0, out = "";
  const isBlockStart = (l) => /^\s*```/.test(l) || /^#{1,4}\s/.test(l) || LIST_RE.test(l) || /^>\s?/.test(l) || /^(\*\*\*|---|___)\s*$/.test(l);
  function list(indent) {
    const first = lines[i].match(LIST_RE);
    const ordered = /\d/.test(first[2]);
    const start = ordered ? parseInt(first[2], 10) : 1;
    let html = ordered ? `<ol${start !== 1 ? ` start="${start}"` : ""}>` : "<ul>";
    while (i < lines.length) {
      const m = lines[i].match(LIST_RE);
      if (!m) {
        // continuation line (indented text) or blank
        if (lines[i].trim() === "" ) {
          const nx = lines[i + 1];
          if (nx && LIST_RE.test(nx) && nx.match(LIST_RE)[1].length >= indent) { i++; continue; }
          break;
        }
        if (/^\s+\S/.test(lines[i]) && !isBlockStart(lines[i].trim())) { html = html.replace(/<\/li>$/, "") + " " + inline(lines[i].trim(), ctx) + "</li>"; i++; continue; }
        break;
      }
      const ind = m[1].length;
      if (ind < indent) break;
      if (ind > indent) { html = html.replace(/<\/li>$/, "") + list(ind) + "</li>"; continue; }
      let body = m[3];
      const task = body.match(/^\[( |x)\]\s+(.*)/i);
      if (task) body = `<input type="checkbox" disabled${task[1] !== " " ? " checked" : ""}> ` + inline(task[2], ctx);
      else body = inline(body, ctx);
      html += `<li>${body}</li>`;
      i++;
    }
    return html + (ordered ? "</ol>" : "</ul>");
  }
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const fence = line.match(/^\s*```\s*([\w+-]*)/);
    if (fence) {
      const buf = []; i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) buf.push(lines[i++]);
      i++;
      out += codeBlock(buf.join("\n"), fence[1]);
      continue;
    }
    const hd = line.match(/^(#{1,4})\s+(.*)$/);
    if (hd) { out += `<h${hd[1].length}>${inline(hd[2].replace(/\s#+\s*$/, ""), ctx)}</h${hd[1].length}>`; i++; continue; }
    if (/^(\*\*\*|---|___)\s*$/.test(line)) { out += "<hr>"; i++; continue; }
    if (line.includes("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
      const head = splitRow(line);
      const al = splitRow(lines[i + 1]).map((c) => (c.endsWith(":") ? (c.startsWith(":") ? "c" : "r") : ""));
      i += 2;
      let t = `<div class="tbl"><table><thead><tr>${head.map((c, k) => `<th${al[k] ? ` class="${al[k]}"` : ""}>${inline(c, ctx)}</th>`).join("")}</tr></thead><tbody>`;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        const row = splitRow(lines[i++]);
        t += `<tr>${head.map((_, k) => `<td${al[k] ? ` class="${al[k]}"` : ""}>${inline(row[k] ?? "", ctx)}</td>`).join("")}</tr>`;
      }
      out += t + "</tbody></table></div>";
      continue;
    }
    if (/^>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, ""));
      out += `<blockquote>${md(buf.join("\n"), ctx)}</blockquote>`;
      continue;
    }
    if (LIST_RE.test(line)) { out += list(line.match(LIST_RE)[1].length); continue; }
    const buf = [];
    while (i < lines.length && lines[i].trim() && !(buf.length && isBlockStart(lines[i])) && !(buf.length && lines[i].includes("|") && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || ""))) buf.push(lines[i++]);
    out += `<p>${buf.map((b) => inline(b, ctx)).join("<br>")}</p>`;
  }
  return out;
}

/* ============================================================ models & cron helpers */
const MODEL_INFO = {
  "albireo/mira": { name: "mira", pair: "MiniMax M4 + Inkling-2-Mini", ic: ["minimax", "thinkingmachines"], note: "Everyday chat, crons, heartbeats" },
  "albireo/altair": { name: "altair", pair: "GLM 5.4 + Particle-1", ic: ["zai", "particle"], note: "Fast tool use" },
  "albireo/vega": { name: "vega", pair: "Sonnet 5.5 + Qwen4 35B", ic: ["anthropic", "qwen"], note: "Best all-rounder for agents" },
  "albireo/deneb": { name: "deneb", pair: "Gemini 4 Neon + Inkling-2-Small", ic: ["gemini", "thinkingmachines"], note: "Long context, documents" },
  "albireo/rigel": { name: "rigel", pair: "Opus 5.5 + GLM 5.4", ic: ["anthropic", "zai"], note: "Hard reasoning, code" },
  "albireo/sirius": { name: "sirius", pair: "Fable 5.2 + Gemini 4 Neon", ic: ["anthropic", "gemini"], note: "Frontier, use sparingly" },
};
const LAB_IC = { anthropic: "anthropic", openai: "openai", google: "gemini", qwen: "qwen", zai: "zai", meta: "meta", minimax: "minimax", tencent: "hunyuan", "thinking-machines": "thinkingmachines", deepseek: "deepseek", openrouter: "openrouter" };
function modelInfo(m) {
  const id = typeof m === "string" ? m : m?.id;
  const base = MODEL_INFO[id];
  const model = (typeof m === "object" && m) || state.models.find((x) => x.id === id) || { id, label: id, tier: "higher" };
  if (base) return { ...model, ...base };
  const lab = Object.keys(LAB_IC).find((k) => id?.includes(k));
  return { ...model, name: model.label || id, pair: model.tier === "byok" ? "Billed to your own key" : "Single-lab Constellation", ic: lab ? [LAB_IC[lab]] : [], note: "" };
}
const shortModel = (id) => modelInfo(id).name || id;
// Fusion tier icons (img/tiers/, cloned from #lobe); constellations and BYOK keep their lab logos.
const TIERS = ["free", "mira", "altair", "vega", "deneb", "rigel", "sirius", "sky"];
function tierKey(id = "") {
  const s = String(id).toLowerCase();
  if (s.startsWith("sky/")) return "sky";
  const k = s.startsWith("albireo/") ? s.slice(8) : "";
  return TIERS.find((t) => k === t || (t === "free" && k.startsWith("free"))) || "";
}
const tierIc = (id) => { const k = tierKey(id); return k ? lobe(`tier-${k}`) : ""; };
const modelIc = (id, fallback = "cpu") => tierIc(id) || (modelInfo(id).ic || []).slice(0, 2).map(lobe).join("") || (fallback ? icon(fallback) : "");
const pairIcons = (id) => tierIc(id) || (modelInfo(id).ic || []).map(lobe).join("");
const BILLED = { mira: ["mira · free", "badge--free"], allowance: ["allowance", "badge--allow"], credits: ["credits", "badge--allow"], byok: ["your key", "badge--byok"] };
const TIER = { mira: ["Unlimited", "badge--free"], higher: ["$15 allowance", "badge--allow"], byok: ["Your key", "badge--byok"] };

const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const CRON_FIELD = /^(\*|\d+|\*\/\d+|\d+-\d+|\d+(,\d+)+)$/;
function cronHuman(expr, short = false) {
  const f = String(expr || "").trim().split(/\s+/);
  if (f.length !== 5 || !f.every((x) => CRON_FIELD.test(x))) return null;
  const [m, hr, dom, mon, dow] = f;
  const pad = (n) => String(n).padStart(2, "0");
  const T = /^\d+$/.test(m) && /^\d+$/.test(hr) ? `${pad(hr)}:${pad(m)}` : null;
  const tz = short ? "" : " UTC";
  if (/^\*\/\d+$/.test(m) && hr === "*" && dom === "*" && mon === "*" && dow === "*") return `Every ${m.slice(2)} min`;
  if (/^\d+$/.test(m) && hr === "*" && dom === "*" && dow === "*") return short ? `Hourly :${pad(m)}` : `Every hour at :${pad(m)}`;
  if (/^\d+$/.test(m) && /^\*\/\d+$/.test(hr) && dom === "*" && dow === "*") return `Every ${hr.slice(2)}h${short ? "" : ` at :${pad(m)}`}`;
  if (!T || mon !== "*") return short ? expr : "Custom schedule";
  if (dom === "*" && dow === "*") return short ? `Daily ${T}` : `Every day at ${T}${tz}`;
  if (dom === "*" && dow === "1-5") return `Weekdays ${short ? "" : "at "}${T}${tz}`;
  if (dom === "*" && (dow === "0,6" || dow === "6,0")) return `Weekends ${short ? "" : "at "}${T}${tz}`;
  if (dom === "*" && /^[\d,]+$/.test(dow)) return `${short ? "" : "Every "}${dow.split(",").map((d) => DOW[+d % 7]).join(", ")} ${short ? "" : "at "}${T}${tz}`;
  if (/^\d+$/.test(dom) && dow === "*") { const n = +dom; const sfx = n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th"; return short ? `Monthly ${n}${sfx}` : `Monthly on the ${n}${sfx} at ${T}${tz}`; }
  return short ? expr : "Custom schedule";
}

/* ============================================================ transport: real */
class RealTransport {
  constructor() { this.kind = "real"; this.ws = null; this.pending = new Map(); this.listeners = new Set(); this.retry = 0; this.timer = null; this.closedByUs = false; }
  on(fn) { this.listeners.add(fn); }
  emit(f) { this.listeners.forEach((fn) => fn(f)); }
  async api(path, opts = {}) {
    const res = await fetch("/api/orbit" + path, { credentials: "same-origin", ...opts, headers: { "content-type": "application/json", ...(opts.headers || {}) }, body: opts.body ? JSON.stringify(opts.body) : undefined });
    let data = null; try { data = await res.json(); } catch {}
    if (!res.ok) { const e = new Error(data?.error || res.statusText); e.status = res.status; e.data = data; throw e; }
    return data;
  }
  connect() {
    clearTimeout(this.timer);
    this.closedByUs = false;
    const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/orbit/tunnel`;
    let ws;
    try { ws = new WebSocket(url); } catch { return this.scheduleReconnect(); }
    this.ws = ws;
    this.emit({ type: "_conn", state: "connecting" });
    ws.onopen = () => { this.retry = 0; this.emit({ type: "_conn", state: "online" }); };
    ws.onmessage = (e) => {
      let f; try { f = JSON.parse(e.data); } catch { return; }
      if (f.type === "rpc.result" && this.pending.has(f.id)) {
        const p = this.pending.get(f.id); this.pending.delete(f.id); clearTimeout(p.t);
        f.ok ? p.resolve(f.result) : p.reject(new Error(f.error || "RPC failed"));
        return;
      }
      this.emit(f);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.pending.forEach((p) => { clearTimeout(p.t); p.reject(new Error("Tunnel closed")); }); this.pending.clear();
      if (!this.closedByUs) this.scheduleReconnect();
    };
    ws.onerror = () => {};
  }
  scheduleReconnect() {
    const delay = Math.min(30000, 1000 * 2 ** this.retry) * (0.75 + Math.random() * 0.5);
    this.retry = Math.min(this.retry + 1, 6);
    this.emit({ type: "_conn", state: "offline", retryAt: Date.now() + delay });
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), delay);
  }
  reconnectNow() { if (this.ws) { this.closedByUs = true; try { this.ws.close(); } catch {} } this.connect(); }
  get open() { return this.ws?.readyState === 1; }
  send(frame) { if (!this.open) throw new Error("Your VM tunnel is offline"); this.ws.send(JSON.stringify(frame)); }
  rpc(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (!this.open) return reject(new Error("Your VM tunnel is offline"));
      const id = uid("r_");
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out`)); }, 20000);
      this.pending.set(id, { resolve, reject, t });
      this.ws.send(JSON.stringify({ id, type: "rpc", method, params }));
    });
  }
}

/* ============================================================ transport: mock VM */
function makeScreenshot() {
  const c = document.createElement("canvas"); c.width = 1280; c.height = 800;
  const g = c.getContext("2d");
  g.fillStyle = "#ffffff"; g.fillRect(0, 0, 1280, 800);
  g.fillStyle = "#0e1726"; g.fillRect(0, 0, 1280, 64);
  g.fillStyle = "#4fd1c5"; g.beginPath(); g.arc(48, 32, 12, 0, 7); g.fill();
  g.fillStyle = "#e6edf7"; g.font = "600 20px system-ui, sans-serif"; g.fillText("datacrunch", 70, 39);
  g.font = "15px system-ui, sans-serif"; ["Products", "Pricing", "Docs", "Company"].forEach((t, k) => g.fillText(t, 760 + k * 110, 39));
  g.fillStyle = "#0e1726"; g.font = "700 44px system-ui, sans-serif"; g.fillText("GPU instances", 64, 150);
  g.fillStyle = "#5a6577"; g.font = "18px system-ui, sans-serif"; g.fillText("On-demand pricing · Helsinki (FIN-01) · billed per minute", 64, 188);
  const rows = [["Instance", "GPUs", "vCPU", "RAM", "Price / hour"], ["1H100.80S.30V", "1× H100 SXM5 80GB", "30", "120 GB", "€2.19"], ["2H100.80S.60V", "2× H100 SXM5 80GB", "60", "240 GB", "€4.38"], ["4H100.80S.120V", "4× H100 SXM5 80GB", "120", "480 GB", "€8.76"], ["8H100.80S.176V", "8× H100 SXM5 80GB", "176", "960 GB", "€17.52"], ["1A100.80S.22V", "1× A100 SXM4 80GB", "22", "120 GB", "€1.29"]];
  rows.forEach((r, k) => {
    const y = 250 + k * 72;
    if (k === 2) { g.fillStyle = "#fff6db"; g.fillRect(48, y - 40, 1184, 64); g.strokeStyle = "#e3b35a"; g.lineWidth = 3; g.strokeRect(48, y - 40, 1184, 64); }
    g.fillStyle = k ? "#0e1726" : "#5a6577"; g.font = (k ? "17px" : "600 15px") + " system-ui, sans-serif";
    [64, 330, 640, 760, 1040].forEach((x, j) => g.fillText(r[j], x, y));
    g.fillStyle = "#e7ebf1"; g.fillRect(48, y + 24, 1184, 1);
  });
  return c.toDataURL("image/jpeg", 0.82);
}

function textChunks(str) {
  const out = []; let i = 0;
  while (i < str.length) { const n = 2 + Math.floor(Math.random() * 7); out.push(str.slice(i, i + n)); i += n; }
  return out;
}
/* script = [[delayMs, RunEvent], …] */
function scriptBuilder() {
  const S = [];
  const api = {
    S,
    ev(ms, e) { S.push([ms, e]); return api; },
    reason(str) { textChunks(str).forEach((c) => S.push([22 + Math.random() * 18, { kind: "reasoning.delta", text: c }])); return api; },
    text(str) { textChunks(str).forEach((c) => S.push([14 + Math.random() * 22, { kind: "text.delta", text: c }])); return api; },
  };
  return api;
}
const SRC = [
  { url: "https://datacrunch.io/products", title: "DataCrunch — GPU instance pricing", snippet: "On-demand H100 SXM5 80GB from €2.19/h, billed per minute. Helsinki, Finland. 100% renewable energy.", publishedAt: "2026-12-02" },
  { url: "https://nebius.com/prices", title: "Nebius AI Cloud — Pricing", snippet: "NVIDIA H100 SXM: €2.35 per GPU-hour on demand; commitments from 3 months reduce price by up to 35%.", publishedAt: "2026-11-28" },
  { url: "https://www.scaleway.com/en/pricing/gpu/", title: "Scaleway GPU Instances pricing", snippet: "H100-2-80G: 2× H100 PCIe 80GB, €5.40/hour, Paris region PAR2.", publishedAt: "2026-11-30" },
  { url: "https://www.ovhcloud.com/en/public-cloud/prices/", title: "OVHcloud Public Cloud prices", snippet: "H100 instances in Gravelines from €2.99/hour per GPU. Monthly billing available.", publishedAt: "2026-11-21" },
  { url: "https://aws.amazon.com/ec2/pricing/on-demand/", title: "Amazon EC2 On-Demand Pricing", snippet: "p5.48xlarge (8× H100) in eu-central-1 (Frankfurt)…", publishedAt: "2026-12-01" },
  { url: "https://www.hetzner.com/dedicated-rootserver/matrix-gpu/", title: "Hetzner GPU dedicated servers", snippet: "GEX130 with RTX 6000 Ada. No H100 offering currently listed.", publishedAt: "2026-10-14" },
  { url: "https://getdeploying.com/reference/cloud-gpu/nvidia-h100", title: "H100 cloud pricing compared (Dec 2026)", snippet: "Comparison of 40+ providers renting NVIDIA H100 GPUs, updated weekly.", publishedAt: "2026-12-06" },
  { url: "https://www.theregister.com/2026/11/18/eu_gpu_clouds/", title: "Europe's neoclouds undercut hyperscalers on H100 rentals", snippet: "Prices at EU-based GPU clouds fell another 18% this quarter as supply caught up…", publishedAt: "2026-11-18" },
];
const ANSWER = `## EU GPU clouds: 2×H100 on demand, December 2026

**Short version:** the EU neoclouds cost about half what the hyperscalers charge for the same 2×H100 box. DataCrunch is cheapest right now at **€4.38/h** [1], with Nebius close behind [2].

| Vendor | Region | 2×H100 / hour | Notes |
|---|---|--:|---|
| DataCrunch | Helsinki | €4.38 | SXM5, per-minute billing [1] |
| Nebius | Paris | €4.70 | Up to 35% off with a commitment [2] |
| Scaleway | Paris | €5.40 | PCIe, not SXM [3] |
| OVHcloud | Gravelines | €5.98 | Bot wall, so I read it via Exa [4] |
| AWS p5 | Frankfurt | €7.90 | Sold as 8×, pro-rated [5] |

### What I set up
- A baseline in \`/workspace/research/gpu-pricing.json\` and a readable report in \`/workspace/research/eu-gpu-pricing.md\`.
- A daily **07:00 UTC** cron, *EU GPU price watch*, on unlimited \`mira\`. It only messages you on Telegram when a price moves by more than 5%.
- Hetzner doesn't sell H100s yet, so I'm only watching it for announcements.

The cron runs this on your VM:

\`\`\`bash
# compare today's prices against the baseline, notify on >5% moves
python3 scripts/price_diff.py research/gpu-pricing.json --threshold 0.05 --notify telegram
\`\`\`

Should I add spot prices, or include US regions for comparison?`;

function fullScript(model) {
  const b = scriptBuilder();
  b.reason("They want current EU pricing for a 2×H100 box and an ongoing watch. Plan: search Exa for live pricing pages, crawl the top vendors, split the extraction across two sub-agents on mira so it stays free, check the cheapest table in Chromium, then save a baseline and schedule a daily diff that only pings when something moves.");
  b.ev(380, { kind: "step.start", stepId: "s1", title: "Search the web for current pricing" })
   .ev(160, { kind: "tool.call", callId: "c1", stepId: "s1", name: "web_search_exa", input: { query: "EU GPU cloud 2x H100 on-demand hourly price December 2026", numResults: 8, type: "neural", startPublishedDate: "2026-10-01" } })
   .ev(1100, { kind: "search.results", callId: "c1", query: "EU GPU cloud 2x H100 on-demand hourly price December 2026", results: SRC })
   .ev(60, { kind: "tool.result", callId: "c1", ok: true, output: { results: 8, costDollars: { total: 0 }, included: "142/1000 this month" }, ms: 1184 })
   .ev(80, { kind: "step.end", stepId: "s1", status: "ok" })
   .ev(240, { kind: "step.start", stepId: "s2", title: "Read the top 4 sources" })
   .ev(120, { kind: "tool.call", callId: "c2", stepId: "s2", name: "crawling_exa", input: { urls: SRC.slice(0, 4).map((s) => s.url), maxCharacters: 12000 } })
   .ev(1500, { kind: "tool.result", callId: "c2", ok: true, output: { pages: SRC.slice(0, 4).map((s, k) => ({ url: s.url, title: s.title, chars: [8412, 11873, 6204, 9930][k] })) }, ms: 1491 })
   .ev(80, { kind: "step.end", stepId: "s2", status: "ok" })
   .ev(260, { kind: "step.start", stepId: "s3", title: "Compare vendors in parallel" })
   .ev(160, { kind: "subagent.start", agentId: "a1", name: "Hyperscalers", model: "albireo/mira", task: "Pull on-demand 2×H100 pricing for AWS Frankfurt, GCP europe-west4 and Azure West Europe." })
   .ev(90, { kind: "subagent.start", agentId: "a2", name: "Neoclouds", model: "albireo/mira", task: "Pull 2×H100 pricing from DataCrunch, Nebius, Scaleway, OVHcloud and Hetzner." })
   .ev(200, { kind: "step.start", stepId: "s3a", parentId: "s3", title: "Hyperscalers: read 3 pricing pages" })
   .ev(120, { kind: "step.start", stepId: "s3b", parentId: "s3", title: "Neoclouds: read 5 pricing pages" })
   .ev(300, { kind: "step.start", stepId: "s3b1", parentId: "s3b", title: "Open OVHcloud in Chromium" })
   .ev(120, { kind: "tool.call", callId: "c3", stepId: "s3b1", name: "browser.navigate", input: { url: SRC[3].url } })
   .ev(900, { kind: "tool.result", callId: "c3", ok: false, output: "403 Forbidden: bot protection challenge (cf-mitigated)", ms: 884 })
   .ev(60, { kind: "step.end", stepId: "s3b1", status: "error" })
   .ev(80, { kind: "error", message: "OVHcloud blocked headless Chromium (403). The Neoclouds agent fell back to an Exa crawl." })
   .ev(200, { kind: "tool.call", callId: "c4", stepId: "s3b", name: "crawling_exa", input: { urls: [SRC[3].url], livecrawl: "always" } })
   .ev(1100, { kind: "tool.result", callId: "c4", ok: true, output: { pages: [{ url: SRC[3].url, title: SRC[3].title, chars: 14210 }] }, ms: 1093 })
   .ev(500, { kind: "step.end", stepId: "s3a", status: "ok" })
   .ev(60, { kind: "subagent.end", agentId: "a1", status: "ok", summary: "AWS p5 ≈ €7.90/h pro-rated, GCP a3-high ≈ €8.40/h, Azure ND H100 v5 ≈ €8.95/h." })
   .ev(700, { kind: "step.end", stepId: "s3b", status: "ok" })
   .ev(60, { kind: "subagent.end", agentId: "a2", status: "ok", summary: "DataCrunch €4.38/h, Nebius €4.70/h, Scaleway €5.40/h, OVHcloud €5.98/h. Hetzner has no H100." })
   .ev(80, { kind: "step.end", stepId: "s3", status: "ok" })
   .ev(240, { kind: "step.start", stepId: "s4", title: "Check the cheapest table in Chromium" })
   .ev(120, { kind: "tool.call", callId: "c5", stepId: "s4", name: "browser.navigate", input: { url: SRC[0].url } })
   .ev(700, { kind: "tool.result", callId: "c5", ok: true, output: { status: 200, title: "GPU instances | DataCrunch" }, ms: 688 })
   .ev(100, { kind: "tool.call", callId: "c6", stepId: "s4", name: "browser.screenshot", input: { fullPage: false, viewport: { width: 1280, height: 800 } } })
   .ev(650, { kind: "tool.result", callId: "c6", ok: true, output: { imageDataUrl: "__SHOT__", width: 1280, height: 800 }, ms: 612 })
   .ev(80, { kind: "step.end", stepId: "s4", status: "ok" })
   .ev(240, { kind: "step.start", stepId: "s5", title: "Save the baseline and schedule the watch" })
   .ev(120, { kind: "tool.call", callId: "c7", stepId: "s5", name: "shell.exec", input: { cmd: "python3 scripts/price_diff.py --init research/gpu-pricing.json" } })
   .ev(900, { kind: "tool.result", callId: "c7", ok: true, output: { stdout: "fetched 8 vendors, 11 SKUs\nbaseline written: research/gpu-pricing.json (3.2 KB)\ncheapest 2xH100: datacrunch 4.38 EUR/h", stderr: "warn: hetzner has no H100 SKU, tracking announcements only", code: 0 }, ms: 874 })
   .ev(120, { kind: "tool.call", callId: "c8", stepId: "s5", name: "fs.write", input: { path: "/workspace/research/eu-gpu-pricing.md", content: ANSWER.slice(0, 220) + "…" } })
   .ev(260, { kind: "tool.result", callId: "c8", ok: true, output: { bytes: 4812 }, ms: 41 })
   .ev(40, { kind: "file.write", path: "/workspace/research/eu-gpu-pricing.md", bytes: 4812 })
   .ev(300, { kind: "cron.created", cronId: "cr_gpu", schedule: "0 7 * * *", name: "EU GPU price watch" })
   .ev(80, { kind: "step.end", stepId: "s5", status: "ok" });
  SRC.slice(0, 5).forEach((s, k) => b.ev(30, { kind: "source", url: s.url, title: s.title, index: k + 1 }));
  b.ev(200, { kind: "text.delta", text: "" }).text(ANSWER);
  return b.S;
}
function briefScript() {
  const b = scriptBuilder();
  b.reason("Morning brief: search Exa for the last 24h of AI and markets news, keep three items that matter, then send the digest to Telegram.");
  b.ev(300, { kind: "step.start", stepId: "b1", title: "Search the last 24 hours" })
   .ev(100, { kind: "tool.call", callId: "bc1", stepId: "b1", name: "web_search_exa", input: { query: "AI industry and markets news last 24 hours", numResults: 6, startPublishedDate: "2026-12-08" } })
   .ev(900, { kind: "search.results", callId: "bc1", query: "AI industry and markets news last 24 hours", results: SRC.slice(5, 8).concat(SRC.slice(1, 3)) })
   .ev(40, { kind: "tool.result", callId: "bc1", ok: true, output: { results: 5 }, ms: 902 })
   .ev(60, { kind: "step.end", stepId: "b1", status: "ok" })
   .ev(80, { kind: "source", url: SRC[7].url, title: SRC[7].title, index: 1 })
   .ev(20, { kind: "source", url: SRC[6].url, title: SRC[6].title, index: 2 })
   .ev(200, { kind: "text.delta", text: "" })
   .text("**Your 07:00 brief**\n\n1. EU GPU clouds cut H100 prices another 18% this quarter [1].\n2. The weekly H100 price index is down for the sixth week running [2].\n3. Nothing moved on your watchlist overnight.\n\nSent to Telegram.");
  return b.S;
}
function helloScript(harness) {
  const b = scriptBuilder();
  b.reason("A greeting. Answer briefly and say what this VM can do.");
  b.ev(200, { kind: "text.delta", text: "" }).text(`Hi. I'm your Orbit agent, running **${harness}** on your own VM. I can:\n\n- search and read the web with Exa, and use a real Chromium browser\n- run shell commands and write files in \`/workspace\`\n- run work on a schedule (\`/cron\`) and message you on Telegram, Slack or Discord\n- split big jobs across sub-agents\n\nWhat should I work on?`);
  return b.S;
}

class MockTransport {
  constructor() {
    this.kind = "mock"; this.listeners = new Set(); this.runs = new Map(); this.shot = null;
    const now = Date.now(), H = 3600e3, D = 24 * H;
    this.vm = { id: "vm_mock01", status: "running", harness: "openclaw", region: "eu", hostname: "orbit-eu-01.vm", specs: { vcpu: 2, ramGb: 4, diskGb: 40 }, connected: true, createdAt: now - 12 * D };
    const start = new Date(); start.setUTCDate(1); start.setUTCHours(0, 0, 0, 0);
    const end = new Date(start); end.setUTCMonth(end.getUTCMonth() + 1);
    this.usage = { period: { start: +start, end: +end }, mira: { unlimited: true, requests: 1284 }, allowance: { limitUsd: 15, usedUsd: 1.6 }, credits: { balanceUsd: 8 }, exa: { searches: 142, searchLimit: 1000, crawls: 61, crawlLimit: 1000 } };
    const star = ["mira", "altair", "vega", "deneb", "rigel", "sirius"].map((k) => ({ id: `albireo/${k}`, label: k[0].toUpperCase() + k.slice(1), tier: k === "mira" ? "mira" : "higher", included: true }));
    const cons = [["anthropic-i", "Anthropic I"], ["anthropic-ii", "Anthropic II"], ["openai-i", "OpenAI I"], ["openai-ii", "OpenAI II"], ["google-i", "Google I"], ["google-ii", "Google II"], ["qwen-i", "Qwen I"], ["zai-i", "Z.ai I"], ["meta-i", "Meta I"], ["minimax-i", "MiniMax I"], ["tencent-i", "Tencent I"], ["thinking-machines-i", "Thinking Machines I"]].map(([k, l]) => ({ id: `albireo/${k}`, label: l, tier: "higher", included: true }));
    const byok = [{ id: "byok/anthropic/claude-opus-5.5", label: "Opus 5.5 · your Anthropic key", tier: "byok", included: false }, { id: "byok/openai/gpt-6.1-sol", label: "GPT-6.1 Sol · your OpenAI key", tier: "byok", included: false }, { id: "byok/openrouter/auto", label: "OpenRouter auto · your key", tier: "byok", included: false }];
    this.models = [...star, ...cons, ...byok];
    this.settings = { defaultModel: "albireo/mira", cronModel: "albireo/mira", heartbeatMinutes: 30, persona: "# SOUL.md\n\nYou are Orbit, a calm, precise operator living on a dedicated VM.\n\n- Prefer doing over asking; confirm only before spending money or deleting things.\n- Keep messages short. Lead with the answer, then the evidence.\n- Run routine work on mira; escalate to vega only for hard synthesis.\n- Never paste secrets into chat. They live in /workspace/secrets.\n" };
    this.crons = [
      { id: "cr_brief", name: "Daily market & AI brief", schedule: "0 7 * * *", prompt: "Brief me on AI and markets news from the last 24h. Three items max, with sources.", model: "albireo/mira", channel: "telegram", enabled: true, lastRun: { at: now - 5 * H, status: "ok" } },
      { id: "cr_hb", name: "Heartbeat", schedule: "*/30 * * * *", prompt: "Read HEARTBEAT.md. Only message me if something needs action.", model: "albireo/mira", channel: "telegram", enabled: true, lastRun: { at: now - 12 * 60e3, status: "ok" } },
      { id: "cr_inbox", name: "Inbox & RSS triage", schedule: "0 */2 * * *", prompt: "Triage new RSS items and forwarded mail; file anything important in /workspace/inbox.", model: "albireo/mira", channel: null, enabled: true, lastRun: { at: now - 70 * 60e3, status: "ok" } },
      { id: "cr_digest", name: "Weekly release digest", schedule: "0 17 * * 5", prompt: "Summarise this week's releases from the repos in /workspace/watch.txt.", model: "albireo/vega", channel: "slack", enabled: true, lastRun: { at: now - 4 * D, status: "error" } },
    ];
    this.files = {
      "/workspace": [["SOUL.md", "file", 612, "identity"], ["HEARTBEAT.md", "file", 418, "30m tick"], ["AGENTS.md", "file", 1290, ""], ["MEMORY.md", "file", 3402, ""], ["cron", "dir"], ["skills", "dir"], ["research", "dir"]],
      "/workspace/cron": [["jobs.json", "file", 1840, "4 jobs"]],
      "/workspace/skills": [["exa-brief", "dir"], ["price-watch", "dir"]],
      "/workspace/skills/exa-brief": [["SKILL.md", "file", 980, ""]],
      "/workspace/skills/price-watch": [["SKILL.md", "file", 1210, ""]],
      "/workspace/research": [["cloud-vendors.md", "file", 6020, ""]],
    };
    this.fileText = {
      "/workspace/SOUL.md": this.settings.persona,
      "/workspace/HEARTBEAT.md": "# HEARTBEAT.md\n\nEvery 30 minutes:\n\n1. Diff ~/inbox and the RSS cache against the last tick (no LLM call if nothing changed).\n2. If something needs me, message Telegram with one line and a link.\n3. Otherwise stay silent.\n",
      "/workspace/AGENTS.md": "# AGENTS.md\n\nSub-agents run on mira by default, max 3 in parallel.\n",
      "/workspace/MEMORY.md": "# MEMORY.md\n\n- Prefers EU regions for anything with customer data.\n- Telegram for alerts, Slack for weekly digests.\n",
    };
    this.skills = [{ name: "exa-brief", description: "Morning brief from Exa search + RSS" }, { name: "price-watch", description: "Baseline a pricing page and diff it daily" }, { name: "inbox-triage", description: "Sort mail and RSS into /workspace/inbox" }, { name: "deploy-check", description: "Check a URL, screenshot it, report regressions" }];
    this.secrets = [{ name: "ANTHROPIC_API_KEY", last4: "7Qx0", updatedAt: now - 9 * D }, { name: "GITHUB_TOKEN", last4: "9f2a", updatedAt: now - 3 * D }, { name: "NOTION_API_KEY", last4: "c81e", updatedAt: now - 11 * D }, { name: "TELEGRAM_BOT_TOKEN", last4: "aa41", updatedAt: now - 12 * D }];
    this.channels = [{ kind: "web", connected: true, account: "This chat" }, { kind: "telegram", connected: true, account: "@orbit_eu01_bot" }, { kind: "slack", connected: false }, { kind: "discord", connected: false }];
    const flat = (script) => script.map(([, e]) => e).reduce((acc, e) => { const l = acc[acc.length - 1]; if (l && (e.kind === "text.delta" || e.kind === "reasoning.delta") && l.kind === e.kind) l.text += e.text; else acc.push({ ...e }); return acc; }, []);
    this.threads = [
      { id: "t_brief", title: "Daily market & AI brief", kind: "cron", updatedAt: now - 5 * H, messages: [{ role: "user", text: this.crons[0].prompt, at: now - 5 * H, via: "cron" }, { role: "assistant", runId: "run_old1", model: "albireo/mira", startedAt: now - 5 * H, events: flat(briefScript()), end: { status: "done", usage: { inputTokens: 18420, outputTokens: 412, costUsd: 0, billedTo: "mira" } } }] },
      { id: "t_hello", title: "What can you do?", kind: "chat", updatedAt: now - 2 * D, messages: [{ role: "user", text: "What can you do?", at: now - 2 * D }, { role: "assistant", runId: "run_old2", model: "albireo/mira", startedAt: now - 2 * D, events: flat(helloScript("OpenClaw")), end: { status: "done", usage: { inputTokens: 2210, outputTokens: 164, costUsd: 0, billedTo: "mira" } } }] },
    ];
  }
  on(fn) { this.listeners.add(fn); }
  emit(f) { this.listeners.forEach((fn) => { try { fn(structuredClone(f)); } catch (e) { console.error(e); } }); }
  connect() {
    this.emit({ type: "_conn", state: "online" });
    setTimeout(() => this.emit({ type: "vm.status", connected: this.vm.connected, harness: this.vm.harness, cpu: 4, ramMb: 1180 }), 150);
    clearInterval(this.tick);
    this.tick = setInterval(() => { if (this.vm.connected) this.emit({ type: "vm.status", connected: true, harness: this.vm.harness, cpu: Math.round(this.runs.size ? 38 + Math.random() * 30 : 2 + Math.random() * 5), ramMb: Math.round(1100 + Math.random() * 300 + this.runs.size * 600) }); }, 5000);
  }
  reconnectNow() { this.vm.connected = true; this.connect(); }
  /* dev hook: window.orbitMock.offline() */
  setOffline(off) { this.vm.connected = !off; off ? this.emit({ type: "_conn", state: "offline", retryAt: Date.now() + 8000 }) : this.connect(); }
  get open() { return this.vm.connected; }
  async api(path, opts = {}) {
    await sleep(120 + Math.random() * 120);
    const m = (opts.method || "GET").toUpperCase();
    if (path === "/vm" && m === "GET") return { ...this.vm };
    if (path === "/vm" && m === "PATCH") { Object.assign(this.vm, opts.body || {}); setTimeout(() => this.emit({ type: "vm.status", connected: true, harness: this.vm.harness }), 600); return { ...this.vm }; }
    if (path === "/vm/actions") {
      const a = opts.body?.action;
      if (a === "stop") { this.vm.status = "stopped"; this.vm.connected = false; this.emit({ type: "vm.status", connected: false, harness: this.vm.harness }); }
      if (a === "start" || a === "restart") { this.vm.connected = false; this.emit({ type: "vm.status", connected: false, harness: this.vm.harness }); setTimeout(() => { this.vm.status = "running"; this.vm.connected = true; this.emit({ type: "vm.status", connected: true, harness: this.vm.harness }); }, 2500); }
      return { ok: true };
    }
    if (path === "/vm" && m === "DELETE") return { ok: true };
    if (path === "/usage") return structuredClone(this.usage);
    if (path === "/models") return { models: structuredClone(this.models) };
    const e = new Error("not found"); e.status = 404; throw e;
  }
  async rpc(method, p = {}) {
    if (!this.vm.connected) throw new Error("Your VM tunnel is offline");
    await sleep(90 + Math.random() * 160);
    const th = (id) => this.threads.find((t) => t.id === id);
    switch (method) {
      case "threads.list": return this.threads.map(({ id, title, kind, updatedAt }) => ({ id, title, kind, updatedAt, running: [...this.runs.values()].some((r) => r.threadId === id) })).sort((a, b) => b.updatedAt - a.updatedAt);
      case "threads.get": { const t = th(p.threadId); if (!t) throw new Error("No such thread"); return structuredClone({ id: t.id, title: t.title, messages: t.messages }); }
      case "threads.delete": this.threads = this.threads.filter((t) => t.id !== p.threadId); return { ok: true };
      case "threads.rename": { const t = th(p.threadId); if (t) t.title = p.title; return { ok: true }; }
      case "crons.list": return structuredClone(this.crons);
      case "crons.upsert": { let c = this.crons.find((x) => x.id === p.id); if (c) Object.assign(c, p); else { c = { enabled: true, ...p, id: uid("cr_") }; this.crons.push(c); } return structuredClone(c); }
      case "crons.delete": this.crons = this.crons.filter((c) => c.id !== p.id); return { ok: true };
      case "crons.run": { const c = this.crons.find((x) => x.id === p.id); if (c) { c.lastRun = { at: Date.now(), status: "ok" }; setTimeout(() => this.startRun({ threadId: null, text: c.prompt, model: c.model, title: c.name, kind: "cron", script: briefScript() }), 300); } return { ok: true }; }
      case "skills.list": return structuredClone(this.skills);
      case "files.list": return (this.files[p.path || "/workspace"] || []).map(([name, type, size, note]) => ({ name, type, size, note, path: `${p.path || "/workspace"}/${name}` }));
      case "files.read": return { path: p.path, content: this.fileText[p.path] ?? (p.path.endsWith("eu-gpu-pricing.md") ? ANSWER : `# ${p.path.split("/").pop()}\n\n(mock file contents)`) };
      case "secrets.list": return structuredClone(this.secrets);
      case "secrets.set": { const s = { name: p.name, last4: String(p.value).slice(-4), updatedAt: Date.now() }; this.secrets = this.secrets.filter((x) => x.name !== p.name).concat(s); return { ok: true }; }
      case "secrets.delete": this.secrets = this.secrets.filter((x) => x.name !== p.name); return { ok: true };
      case "channels.list": return structuredClone(this.channels);
      case "channels.connect": { const c = this.channels.find((x) => x.kind === p.kind); if (c) { c.connected = true; c.account = p.config?.channel || p.config?.account || "connected"; } return { ok: true }; }
      case "settings.get": return structuredClone(this.settings);
      case "settings.set": Object.assign(this.settings, p); if (p.persona != null) this.fileText["/workspace/SOUL.md"] = p.persona; return structuredClone(this.settings);
      case "harness.info": return { harness: this.vm.harness, version: { openclaw: "2026.11.3", hermes: "0.14.2", goose: "1.31.0", opencode: "0.19.4", pi: "0.8.1", fx: "0.6.0" }[this.vm.harness], capabilities: ["chat", "cron", "heartbeat", "subagents", "browser", "shell", "mcp", "skills"] };
    }
    throw new Error(`Unknown method ${method}`);
  }
  send(frame) {
    if (!this.vm.connected) throw new Error("Your VM tunnel is offline");
    if (frame.type === "chat.send") {
      const short = frame.text.trim().length < 24 && !frame.tools?.search && !frame.tools?.research;
      const hn = { openclaw: "OpenClaw", hermes: "Hermes", goose: "Goose", opencode: "OpenCode", pi: "Pi", fx: "fx" }[this.vm.harness];
      this.startRun({ threadId: frame.threadId, text: frame.text, attachments: frame.attachments, model: frame.model, script: short ? helloScript(hn) : fullScript(frame.model) });
    } else if (frame.type === "chat.stop") {
      const r = this.runs.get(frame.runId); if (r) this.finish(r, "stopped");
    }
  }
  startRun({ threadId, text, attachments, model, script, title, kind = "chat" }) {
    let t = threadId && this.threads.find((x) => x.id === threadId);
    if (!t) { t = { id: uid("t_"), title: title || text.replace(/\s+/g, " ").slice(0, 48) + (text.length > 48 ? "…" : ""), kind, updatedAt: Date.now(), messages: [] }; this.threads.unshift(t); }
    t.updatedAt = Date.now();
    t.messages.push({ role: "user", text, attachments: attachments?.map((a) => ({ name: a.name, mime: a.mime, dataUrl: a.mime.startsWith("image/") ? a.dataUrl : undefined })), at: Date.now(), via: kind === "cron" ? "cron" : undefined });
    const runId = uid("run_");
    const msg = { role: "assistant", runId, model, startedAt: Date.now(), events: [] };
    t.messages.push(msg);
    const r = { runId, threadId: t.id, model, msg, timers: [], t0: Date.now(), out: 0 };
    this.runs.set(runId, r);
    let at = 450;
    r.timers.push(setTimeout(() => this.emit({ type: "run.start", runId, threadId: t.id, model, startedAt: Date.now(), via: kind === "cron" ? "cron" : undefined, userText: kind === "cron" ? text : undefined }), at));
    for (const [ms, ev0] of script) {
      at += ms;
      r.timers.push(setTimeout(() => {
        const ev = { ...ev0 };
        if (ev.kind === "tool.result" && ev.output?.imageDataUrl === "__SHOT__") ev.output = { ...ev.output, imageDataUrl: (this.shot ||= makeScreenshot()) };
        if (ev.kind === "text.delta") { if (!ev.text) return; r.out += ev.text.length; }
        if (ev.kind === "cron.created" && !this.crons.find((c) => c.id === ev.cronId)) this.crons.push({ id: ev.cronId, name: ev.name, schedule: ev.schedule, prompt: "Diff EU GPU pricing against research/gpu-pricing.json; notify on >5% moves.", model: "albireo/mira", channel: "telegram", enabled: true });
        if (ev.kind === "file.write") { const dir = this.files["/workspace/research"]; if (!dir.find((f) => f[0] === "eu-gpu-pricing.md")) dir.unshift(["eu-gpu-pricing.md", "file", ev.bytes, "new"]); }
        if (ev.kind === "search.results") this.usage.exa.searches++;
        if (ev.kind === "tool.result" && /crawl/.test(ev.callId)) this.usage.exa.crawls++;
        const last = msg.events[msg.events.length - 1];
        if (last && (ev.kind === "text.delta" || ev.kind === "reasoning.delta") && last.kind === ev.kind) last.text += ev.text; else msg.events.push({ ...ev });
        this.emit({ type: "run.event", runId, event: ev });
      }, at));
    }
    r.timers.push(setTimeout(() => this.finish(r, "done"), at + 250));
  }
  finish(r, status) {
    r.timers.forEach(clearTimeout);
    this.runs.delete(r.runId);
    const tier = this.models.find((m) => m.id === r.model)?.tier || "mira";
    const inputTokens = status === "done" ? 30000 + Math.round(Math.random() * 25000) : 8000 + Math.round(Math.random() * 4000);
    const outputTokens = Math.max(40, Math.round(r.out / 3.6));
    const costUsd = tier === "higher" ? +(inputTokens * 2e-6 + outputTokens * 10e-6).toFixed(4) : 0;
    const billedTo = tier === "mira" ? "mira" : tier === "byok" ? "byok" : "allowance";
    if (billedTo === "allowance") this.usage.allowance.usedUsd = +(this.usage.allowance.usedUsd + costUsd).toFixed(4);
    if (billedTo === "mira") this.usage.mira.requests += 6;
    const cacheReadTokens = Math.round(inputTokens * (0.6 + Math.random() * 0.3)), cacheWriteTokens = Math.round(inputTokens * 0.05);
    const baselineUsd = tier === "higher" ? +(inputTokens * 2e-6 + outputTokens * 10e-6 + 0.02).toFixed(4) : undefined;
    const telemetry = tier === "higher" ? { baselineModel: "anthropic/claude-sonnet-5.5", baselineUsd, savedUsd: +(baselineUsd - costUsd).toFixed(4) } : {};
    const usage = { inputTokens, outputTokens, costUsd, billedTo, cacheReadTokens, cacheWriteTokens, reasoningTokens: Math.round(outputTokens * 0.3), ...telemetry };
    r.msg.end = { status, usage };
    this.emit({ type: "run.end", runId: r.runId, status, usage });
  }
}

/* ============================================================ state */
const state = {
  t: null, mock: false, vm: null, usage: null, models: [], settings: {}, harness: null,
  threads: [], crons: [], skills: null,
  threadId: null, threadTitle: "New thread",
  model: store.get("orbit.model", "albireo/mira"),
  tools: { search: false, research: false },
  attachments: [],
  views: new Map(),          // runId → RunView
  runThread: new Map(),      // runId → threadId
  pendingView: null,         // RunView waiting for run.start
  active: null,              // { runId, threadId }
  lastUser: null,            // { text, model, tools } for regenerate
  conn: "connecting",
  stick: true,
};

/* ============================================================ DOM refs */
const app = $("[data-app]");
const main = $("#main");
const log = $("[data-log]");
const scroller = $("[data-chat-scroll]");
const input = $("[data-input]");
const composer = $("[data-composer]");
const sendBtn = $("[data-send]");
const stopBtn = $("[data-stop]");
const jumpBtn = $("[data-jump]");

/* ============================================================ scrolling */
let scrollQueued = false;
function nearBottom() { return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 72; }
function autoScroll(force = false) {
  if (force) state.stick = true;
  if (scrollQueued) return;
  scrollQueued = true;
  requestAnimationFrame(() => {
    scrollQueued = false;
    if (state.stick) scroller.scrollTop = scroller.scrollHeight;
    jumpBtn.hidden = state.stick || !main.classList.contains("is-thread");
  });
}
scroller.addEventListener("scroll", () => { state.stick = nearBottom(); jumpBtn.hidden = state.stick || !main.classList.contains("is-thread"); }, { passive: true });
scroller.addEventListener("wheel", (e) => { if (e.deltaY < 0) { state.stick = false; } }, { passive: true });
scroller.addEventListener("touchmove", () => { state.stick = nearBottom(); }, { passive: true });
new ResizeObserver(() => { main.style.setProperty("--dock-h", $("[data-dock]").offsetHeight + "px"); autoScroll(); }).observe($("[data-dock]"));

/* ============================================================ run rendering */
const TOOL_META = {
  web_search_exa: { label: "Exa search", ic: "lobe:exa" },
  web_search_advanced_exa: { label: "Exa search", ic: "lobe:exa" },
  crawling_exa: { label: "Exa crawl", ic: "lobe:exa" },
  "browser.navigate": { label: "Browser", ic: "browser" },
  "browser.screenshot": { label: "Screenshot", ic: "camera" },
  "shell.exec": { label: "Shell", ic: "terminal" },
  "fs.write": { label: "Write file", ic: "file" },
  "fs.read": { label: "Read file", ic: "file" },
};
function toolIcon(name) { const m = TOOL_META[name]?.ic || "wrench"; return m.startsWith("lobe:") ? lobe(m.slice(5)) : icon(m); }
function toolArg(name, inp = {}) {
  if (inp.query) return `“${inp.query}”`;
  if (inp.urls) return inp.urls.length === 1 ? domain(inp.urls[0]) : `${inp.urls.length} pages · ${inp.urls.slice(0, 3).map(domain).join(", ")}${inp.urls.length > 3 ? "…" : ""}`;
  if (inp.url) { try { const u = new URL(inp.url); return u.hostname.replace(/^www\./, "") + (u.pathname.length > 1 ? u.pathname : ""); } catch { return String(inp.url); } }
  if (inp.cmd) return inp.cmd;
  if (inp.path) return inp.path;
  const k = Object.keys(inp)[0];
  return k ? `${k}: ${typeof inp[k] === "string" ? inp[k] : JSON.stringify(inp[k])}` : "";
}
function trimForDisplay(v, depth = 0) {
  if (typeof v === "string") {
    if (v.startsWith("data:")) return `${v.slice(0, 22)}… (${fmtBytes(Math.round(v.length * 0.75))})`;
    return v.length > 600 ? v.slice(0, 600) + `… (+${v.length - 600} chars)` : v;
  }
  if (Array.isArray(v)) return depth > 4 ? "[…]" : v.slice(0, 30).map((x) => trimForDisplay(x, depth + 1));
  if (v && typeof v === "object") { if (depth > 4) return "{…}"; const o = {}; for (const [k, x] of Object.entries(v)) o[k] = trimForDisplay(x, depth + 1); return o; }
  return v;
}
function jsonHtml(v) {
  const s = typeof v === "string" ? v : JSON.stringify(trimForDisplay(v), null, 2);
  if (typeof v === "string") return escText(trimForDisplay(v));
  return escText(s).replace(/("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b/g, (m, str, colon, b) => str ? (colon ? `<span class="k">${str}</span>${colon}` : `<span class="s">${str}</span>`) : b ? `<span class="b">${m}</span>` : `<span class="n">${m}</span>`);
}
function favEl(url, favicon) {
  const d = domain(url);
  const el = h("span", { class: "fav", style: `background:hsl(${hue(d)} 42% 42%)`, "aria-hidden": "true" }, d.charAt(0).toUpperCase());
  if (favicon && safeUrl(favicon)) { const img = h("img", { src: favicon, alt: "", loading: "lazy" }); img.addEventListener("error", () => img.remove()); el.append(img); }
  return el;
}
const statusIcon = (s) => s === "run" ? h("span", { class: "spin", role: "img", "aria-label": "Running" }) : s === "ok" ? h("span", { class: "ok-ic", role: "img", "aria-label": "Done", html: icon("check") }) : h("span", { class: "err-ic", role: "img", "aria-label": "Failed", html: icon("x") });
function disclosure(label, open, cls = "disc") {
  const id = uid("d_");
  const btn = h("button", { type: "button", class: cls, "aria-expanded": String(open), "aria-controls": id });
  return { btn, id };
}

class RunView {
  constructor({ runId = null, model, startedAt = Date.now(), live = true }) {
    this.runId = runId; this.model = model; this.t0 = startedAt; this.live = live;
    this.parts = []; this.steps = new Map(); this.open = []; this.tools = new Map(); this.agents = new Map();
    this.sources = new Map(); this.texts = []; this.dirty = new Set(); this.ended = false; this.reasonPart = null;
    this.counts = { steps: 0, tools: 0 };
    this.el = h("li", { class: "msg msg--agent", "aria-busy": "true" });
    this.headStatus = h("span", { class: "shimmer" }, runId ? "Working" : "Sending to your VM");
    this.headIc = h("span", { class: "pair", "aria-hidden": "true" });
    this.setHeadIc();
    this.head = h("div", { class: "agent-head" }, this.headIc, h("span", { "data-model-lbl": "" }, `Orbit · ${shortModel(model)}`), this.headStatus);
    this.body = h("div", { class: "msg__body", style: "display:grid;gap:12px;min-width:0" });
    this.srcEl = h("div", { class: "sources", hidden: true }, h("div", { class: "sources__h" }, "Sources"), h("div", { class: "sources__row" }));
    this.foot = h("div", { class: "run-foot" });
    this.el.append(this.head, this.body, this.srcEl, this.foot);
    if (live) this.timer = setInterval(() => this.tickTimers(), 500);
  }
  setHeadIc() {
    const ic = tierIc(this.model);
    if (ic) { this.headIc.className = "pair pair--tier"; this.headIc.innerHTML = ic; }
    else { this.headIc.className = "pair"; this.headIc.replaceChildren(h("i"), h("i")); }
  }
  bind(runId, model, startedAt) { this.runId = runId; if (model) this.model = model; if (startedAt) this.t0 = startedAt; this.headStatus.textContent = "Working"; $("[data-model-lbl]", this.head).textContent = `Orbit · ${shortModel(this.model)}`; this.setHeadIc(); }
  tickTimers() {
    this.agents.forEach((a) => { if (!a.done) a.time.textContent = fmtMs(Date.now() - a.t0).replace(/\.\ds$/, "s"); });
    if (!this.ended && this.runId) this.headStatus.textContent = `Working · ${Math.round((Date.now() - this.t0) / 1000)}s`;
  }
  lastPart() { return this.parts[this.parts.length - 1]; }
  addPart(p) { this.parts.push(p); this.body.append(p.el); return p; }
  closeReasoning() {
    const r = this.reasonPart; if (!r || r.closed) return;
    r.closed = true;
    const secs = Math.max(1, Math.round((Date.now() - r.t0) / 1000));
    r.lbl.className = "disc__lbl"; r.lbl.textContent = this.live ? `Thought for ${secs}s` : "Thought process";
    r.btn.setAttribute("aria-expanded", "false"); r.bodyEl.hidden = true;
    this.reasonPart = null;
  }
  target(stepId) {
    if (stepId && this.steps.has(stepId)) return this.steps.get(stepId).bodyEl;
    for (let k = this.open.length - 1; k >= 0; k--) { const s = this.steps.get(this.open[k]); if (s && !s.done) return s.bodyEl; }
    return null;
  }
  place(el, stepId) {
    const t = this.target(stepId);
    if (t) { t.append(el); this.reveal(t); return; }
    this.addPart({ type: "block", el });
  }
  reveal(bodyEl) { /* ensure ancestors of a live item are expanded */
    let s = bodyEl.closest(".step");
    while (s) { const row = s.querySelector(":scope > .step__row"); const b = s.querySelector(":scope > .step__body"); if (row && b && row.getAttribute("aria-expanded") === "false" && !s.dataset.userToggled) { row.setAttribute("aria-expanded", "true"); b.hidden = false; } s = s.parentElement.closest(".step"); }
  }
  apply(ev) {
    if (ev.kind !== "reasoning.delta") this.closeReasoning();
    switch (ev.kind) {
      case "text.delta": return this.onText(ev.text);
      case "reasoning.delta": return this.onReason(ev.text);
      case "step.start": return this.onStepStart(ev);
      case "step.end": return this.onStepEnd(ev);
      case "tool.call": return this.onToolCall(ev);
      case "tool.result": return this.onToolResult(ev);
      case "search.results": return this.onSearch(ev);
      case "source": return this.onSource(ev);
      case "subagent.start": return this.onAgentStart(ev);
      case "subagent.end": return this.onAgentEnd(ev);
      case "file.write": this.wroteFiles = true; return this.place(this.fileChip(ev.path, ev.bytes));
      case "cron.created": return this.onCron(ev);
      case "error": return this.place(h("div", { class: "err-box", role: "alert", html: icon("alert") }, h("span", { text: ev.message })));
    }
  }
  onText(t) {
    let p = this.lastPart();
    if (!p || p.type !== "text") { p = this.addPart({ type: "text", el: h("div", { class: "md" }), buf: "" }); this.texts.push(p); }
    p.buf += t;
    this.markDirty(p);
  }
  markDirty(p) { this.dirty.add(p); if (!this.raf) this.raf = requestAnimationFrame(() => this.flush()); }
  flush() {
    this.raf = 0;
    const lastText = this.texts[this.texts.length - 1];
    this.dirty.forEach((p) => {
      if (p.type === "text") {
        const streaming = !this.ended && p === lastText && this.lastPart() === p;
        p.el.innerHTML = md(p.buf, { sources: this.sources, streaming });
        if (streaming && this.live) {
          let tgt = p.el.lastElementChild;
          while (tgt && /^(UL|OL|BLOCKQUOTE|DIV)$/.test(tgt.tagName) && tgt.lastElementChild && !tgt.classList.contains("code") && !tgt.classList.contains("tbl")) tgt = tgt.lastElementChild;
          if (tgt && /^(P|LI|H\d)$/.test(tgt.tagName)) tgt.insertAdjacentHTML("beforeend", '<span class="caret" aria-hidden="true"></span>');
        }
      } else if (p.type === "reason") {
        p.md.innerHTML = md(p.buf);
      }
    });
    this.dirty.clear();
    autoScroll();
  }
  onReason(t) {
    let p = this.reasonPart;
    if (!p) {
      const { btn, id } = disclosure();
      const lbl = h("span", { class: "disc__lbl shimmer" }, "Thinking");
      btn.append(h("span", { html: icon("spark") }), lbl, h("span", { class: "disc__chev", html: icon("chevron-right") }));
      const bodyEl = h("div", { class: "reason__body", id }, h("div", { class: "md" }));
      btn.setAttribute("aria-expanded", "true");
      btn.addEventListener("click", () => { const o = btn.getAttribute("aria-expanded") !== "true"; btn.setAttribute("aria-expanded", String(o)); bodyEl.hidden = !o; });
      p = this.addPart({ type: "reason", el: h("div", { class: "reason" }, btn, bodyEl), btn, lbl, bodyEl, md: bodyEl.firstChild, buf: "", t0: Date.now() });
      this.reasonPart = p;
      if (!this.live) { this.markDirty(p); }
    }
    p.buf += t;
    this.markDirty(p);
  }
  stepsGroup() {
    let g = this.lastPart();
    if (g && g.type === "steps") return g;
    const { btn, id } = disclosure();
    const ic = h("span", { class: "step__ic" }, statusIcon("run"), h("span", { class: "disc__chev", html: icon("chevron-right") }));
    const lbl = h("span", { class: "disc__lbl" }, "Working");
    btn.className = "step__row steps__trigger"; btn.setAttribute("aria-expanded", "true");
    btn.append(ic, lbl);
    const bodyEl = h("div", { class: "steps__body", id });
    btn.addEventListener("click", () => { const o = btn.getAttribute("aria-expanded") !== "true"; btn.setAttribute("aria-expanded", String(o)); bodyEl.hidden = !o; });
    g = this.addPart({ type: "steps", el: h("div", { class: "steps" }, btn, bodyEl), btn, ic, lbl, bodyEl, t0: Date.now(), n: 0, err: 0 });
    this.group = g;
    return g;
  }
  updateGroup(g) {
    const running = [...this.steps.values()].some((s) => s.group === g && !s.done);
    const top = [...this.steps.values()].filter((s) => s.group === g && !s.parentId);
    const cur = top.filter((s) => !s.done).pop();
    g.lbl.textContent = running && cur ? cur.title : `${g.n} step${g.n === 1 ? "" : "s"}${g.tools ? ` · ${g.tools} tool call${g.tools === 1 ? "" : "s"}` : ""}${g.err ? ` · ${g.err} issue${g.err === 1 ? "" : "s"}` : ""}${this.live && g.t1 ? ` · ${fmtMs(g.t1 - g.t0)}` : ""}`;
    g.lbl.classList.toggle("shimmer", running);
    const stIc = g.ic.firstChild;
    const want = running ? "spin" : g.err && !top.some((s) => s.status === "ok") ? "err-ic" : "ok-ic";
    if (!stIc.classList.contains(want)) stIc.replaceWith(statusIcon(running ? "run" : want === "ok-ic" ? "ok" : "err"));
  }
  onStepStart(ev) {
    const parent = ev.parentId && this.steps.get(ev.parentId);
    const g = parent ? parent.group : this.stepsGroup();
    const { btn, id } = disclosure();
    btn.className = "step__row"; btn.setAttribute("aria-expanded", "true");
    const ic = h("span", { class: "step__ic" }, statusIcon("run"), h("span", { class: "disc__chev", html: icon("chevron-right") }));
    const ms = h("span", { class: "step__ms" });
    btn.append(ic, h("span", { class: "step__title" }, ev.title), ms);
    const bodyEl = h("div", { class: "step__body", id });
    const el = h("div", { class: "step is-run" }, btn, bodyEl);
    btn.addEventListener("click", () => { const o = btn.getAttribute("aria-expanded") !== "true"; btn.setAttribute("aria-expanded", String(o)); bodyEl.hidden = !o; el.dataset.userToggled = "1"; });
    const s = { el, btn, ic, ms, bodyEl, title: ev.title, t0: Date.now(), group: g, parentId: ev.parentId, done: false };
    this.steps.set(ev.stepId, s); this.open.push(ev.stepId);
    (parent ? parent.bodyEl : g.bodyEl).append(el);
    if (!ev.parentId) g.n++;
    this.counts.steps++;
    this.updateGroup(g);
    autoScroll();
  }
  onStepEnd(ev) {
    const s = this.steps.get(ev.stepId); if (!s) return;
    s.done = true; s.status = ev.status;
    this.open = this.open.filter((x) => x !== ev.stepId);
    s.el.classList.remove("is-run"); s.el.classList.toggle("is-err", ev.status === "error");
    s.ic.firstChild.replaceWith(statusIcon(ev.status === "error" ? "err" : "ok"));
    if (this.live) s.ms.textContent = fmtMs(Date.now() - s.t0);
    if (ev.status === "error") s.group.err++;
    // collapse finished leaf-heavy steps so the list stays scannable (keep previews of special tools visible)
    if (ev.status === "ok" && s.parentId && !s.el.dataset.userToggled) { s.btn.setAttribute("aria-expanded", "false"); s.bodyEl.hidden = true; }
    if (![...this.steps.values()].some((x) => x.group === s.group && !x.done)) s.group.t1 = Date.now();
    this.updateGroup(s.group);
  }
  onToolCall(ev) {
    const name = ev.name;
    const head = h("button", { type: "button", class: "tool__head", "aria-expanded": "false" });
    const st = h("span", { class: "tool__meta" }, statusIcon("run"));
    head.append(h("span", { class: "tool__ic", html: toolIcon(name) }), h("span", { class: "tool__name" }, name), h("span", { class: "tool__arg", title: toolArg(name, ev.input) }, toolArg(name, ev.input)), st, h("span", { class: "disc__chev", html: icon("chevron-right") }));
    const detailId = uid("td_");
    head.setAttribute("aria-controls", detailId);
    const detail = h("div", { class: "tool__detail", id: detailId, hidden: true },
      h("div", {}, h("div", { class: "tool__label" }, "input"), h("pre", { class: "json", html: jsonHtml(ev.input || {}) })));
    const preview = h("div", { class: "tool__preview", hidden: true });
    const el = h("div", { class: "tool", "data-call": ev.callId }, head, preview, detail);
    head.addEventListener("click", () => { const o = head.getAttribute("aria-expanded") !== "true"; head.setAttribute("aria-expanded", String(o)); detail.hidden = !o; });
    const t = { el, head, st, detail, preview, name, input: ev.input || {}, t0: Date.now(), stepId: ev.stepId };
    this.tools.set(ev.callId, t);
    if (name === "shell.exec") { t.term = h("pre", { class: "term", html: `<span class="p">$ </span>${escText(ev.input?.cmd || "")}\n<span class="x">running…</span>` }); preview.append(t.term); preview.hidden = false; }
    this.place(el, ev.stepId);
    const g = this.steps.get(ev.stepId)?.group || this.group; if (g) { g.tools = (g.tools || 0) + 1; this.updateGroup(g); }
    this.counts.tools++;
    autoScroll();
  }
  onToolResult(ev) {
    const t = this.tools.get(ev.callId); if (!t) return;
    t.st.replaceChildren(document.createTextNode(fmtMs(ev.ms ?? Date.now() - t.t0)), statusIcon(ev.ok ? "ok" : "err"));
    t.el.classList.toggle("is-err", !ev.ok);
    t.detail.append(h("div", {}, h("div", { class: "tool__label" }, ev.ok ? "output" : "error"), h("pre", { class: "json", html: jsonHtml(ev.output) })));
    const o = ev.output || {};
    if (t.name === "shell.exec" && t.term) {
      const out = typeof o === "string" ? o : [o.stdout && escText(o.stdout), o.stderr && `<span class="e">${escText(o.stderr)}</span>`].filter(Boolean).join("\n");
      t.term.innerHTML = `<span class="p">$ </span>${escText(t.input.cmd || "")}\n${out}\n<span class="x">exit ${o.code ?? (ev.ok ? 0 : 1)} · ${fmtMs(ev.ms || 0)}</span>`;
    } else if (t.name === "browser.screenshot" && o.imageDataUrl && /^data:image\//.test(o.imageDataUrl)) {
      const b = h("button", { type: "button", class: "shot", "aria-label": "Open screenshot" }, h("img", { src: o.imageDataUrl, alt: `Screenshot of the page${t.input.url ? " " + domain(t.input.url) : ""}`, loading: "lazy", width: o.width || 1280, height: o.height || 800 }));
      b.addEventListener("click", () => openLightbox(o.imageDataUrl));
      t.preview.replaceChildren(b); t.preview.hidden = false;
    } else if (t.name === "fs.write" && ev.ok) {
      t.preview.replaceChildren(h("div", { style: "padding:8px 10px" }, this.fileChip(t.input.path, o.bytes))); t.preview.hidden = false;
    } else if (!ev.ok) {
      t.preview.replaceChildren(h("div", { class: "err-box", style: "margin:8px 10px;border:0", html: icon("alert") }, h("span", { text: typeof o === "string" ? o : o.error || "Tool failed" }))); t.preview.hidden = false;
    } else if (t.name === "crawling_exa" && o.pages) {
      t.preview.replaceChildren(this.resultList(o.pages.map((p) => ({ url: p.url, title: p.title, meta: `${fmtTok(p.chars)} chars` })), 4)); t.preview.hidden = false;
    }
    autoScroll();
  }
  resultList(items, max = 5) {
    const ul = h("ul", { class: "sr" });
    const row = (r) => h("li", {}, h("a", { href: safeUrl(r.url) || "#", target: "_blank", rel: "noopener noreferrer", title: r.snippet || r.title }, favEl(r.url, r.favicon), h("span", { class: "sr__t" }, r.title || r.url), h("span", { class: "sr__d" }, r.meta || domain(r.url))));
    items.slice(0, max).forEach((r) => ul.append(row(r)));
    if (items.length > max) {
      const more = h("button", { type: "button", class: "sr__more" }, `Show ${items.length - max} more`);
      more.addEventListener("click", () => { items.slice(max).forEach((r) => ul.append(row(r))); more.remove(); });
      return h("div", {}, ul, more);
    }
    return ul;
  }
  onSearch(ev) {
    const t = this.tools.get(ev.callId);
    const list = this.resultList(ev.results.map((r) => ({ ...r, meta: `${domain(r.url)}${r.publishedAt ? " · " + new Date(r.publishedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : ""}` })));
    if (t) { t.preview.replaceChildren(list); t.preview.hidden = false; }
    else this.place(h("div", { class: "tool" }, h("div", { class: "tool__head" }, h("span", { class: "tool__ic", html: lobe("exa") }), h("span", { class: "tool__name" }, "search"), h("span", { class: "tool__arg" }, `“${ev.query}”`)), h("div", { class: "tool__preview" }, list)));
    autoScroll();
  }
  onSource(ev) {
    this.sources.set(ev.index, { url: ev.url, title: ev.title });
    const row = $(".sources__row", this.srcEl);
    const a = h("a", { class: "src", href: safeUrl(ev.url) || "#", target: "_blank", rel: "noopener noreferrer", title: ev.title }, favEl(ev.url), h("span", { class: "src__n" }, String(ev.index)), h("span", { class: "src__t" }, domain(ev.url)));
    const after = [...row.children].find((c) => +c.dataset.n > ev.index);
    a.dataset.n = ev.index;
    row.insertBefore(a, after || null);
    this.srcEl.hidden = false;
    this.texts.forEach((p) => this.markDirty(p));
  }
  onAgentStart(ev) {
    const tgt = this.target() || null;
    let grid = tgt ? tgt.lastElementChild : this.lastPart()?.el;
    if (!grid || !grid.classList.contains("agents")) { grid = h("div", { class: "agents", role: "list", "aria-label": "Sub-agents" }); tgt ? (tgt.append(grid), this.reveal(tgt)) : this.addPart({ type: "agents", el: grid }); }
    const time = h("span", {}, "0s");
    const st = h("span", { class: "step__ic" }, statusIcon("run"));
    const tier = modelInfo(ev.model).tier;
    const el = h("div", { class: "agent is-run", role: "listitem" },
      h("div", { class: "agent__top" }, st, h("span", { class: "agent__name" }, ev.name), h("span", { class: `badge ${TIER[tier]?.[1] || ""}`, title: modelInfo(ev.model).pair }, h("span", { html: pairIcons(ev.model), style: "display:inline-flex" }), shortModel(ev.model))),
      h("p", { class: "agent__task" }, ev.task),
      h("div", { class: "agent__foot" }, h("span", {}, "sub-agent"), time));
    grid.append(el);
    this.agents.set(ev.agentId, { el, st, time, t0: Date.now(), done: false });
    autoScroll();
  }
  onAgentEnd(ev) {
    const a = this.agents.get(ev.agentId); if (!a) return;
    a.done = true; a.el.classList.remove("is-run");
    a.st.replaceChildren(statusIcon(ev.status === "ok" ? "ok" : "err"));
    if (!this.live) a.time.textContent = ev.status === "ok" ? "done" : "failed";
    if (ev.summary) a.el.insertBefore(h("p", { class: "agent__sum" }, ev.summary), a.el.lastElementChild);
    autoScroll();
  }
  fileChip(path, bytes) {
    const b = h("button", { type: "button", class: "file-chip", title: `Open ${path}` }, h("span", { class: "ok-ic", html: icon("file") }), h("span", {}, path), bytes != null ? h("em", {}, fmtBytes(bytes)) : null);
    b.addEventListener("click", () => openFile(path));
    return b;
  }
  onCron(ev) {
    const human = cronHuman(ev.schedule) || ev.schedule;
    const btn = h("button", { type: "button", class: "btn btn--sm" }, "Edit");
    btn.addEventListener("click", async () => { await loadCrons(); const c = state.crons.find((x) => x.id === ev.cronId); openCronEditor(c || { id: ev.cronId, name: ev.name, schedule: ev.schedule }); });
    this.addPart({ type: "block", el: h("div", { class: "cron-card" }, h("span", { class: "cron-card__ic", html: icon("clock") }), h("span", { class: "cron-card__t" }, h("b", {}, `Cron created · ${ev.name}`), h("em", {}, `${human} · `, h("code", { class: "mono", style: "font-size:12px" }, ev.schedule))), btn) });
    if (this.live) { toast({ title: "Cron scheduled", body: `${ev.name} · ${human}`, ic: "clock" }); loadCrons(); }
  }
  end({ status, usage }) {
    if (this.ended) return;
    this.ended = true; clearInterval(this.timer);
    this.closeReasoning();
    this.el.removeAttribute("aria-busy");
    // close dangling steps on stop/error
    this.open.forEach((id) => { const s = this.steps.get(id); if (s && !s.done) { s.done = true; s.el.classList.remove("is-run"); s.ic.firstChild.replaceWith(statusIcon(status === "done" ? "ok" : "err")); } });
    this.agents.forEach((a) => { if (!a.done) { a.done = true; a.el.classList.remove("is-run"); a.st.replaceChildren(statusIcon("err")); } });
    this.tools.forEach((t) => { if (t.st.querySelector(".spin")) t.st.replaceChildren(statusIcon("err")); });
    this.parts.filter((p) => p.type === "steps").forEach((g) => {
      if (!g.t1) g.t1 = Date.now();
      this.updateGroup(g);
      const hasTextAfter = this.parts.indexOf(g) < this.parts.length - 1 && this.texts.length;
      if (hasTextAfter && status === "done") { g.btn.setAttribute("aria-expanded", "false"); g.bodyEl.hidden = true; }
    });
    this.headStatus.remove();
    this.texts.forEach((p) => this.markDirty(p));
    this.flush();
    const u = usage || {};
    const [bl, bc] = BILLED[u.billedTo] || [u.billedTo || "", ""];
    const copy = h("button", { type: "button", class: "icon-btn", "aria-label": "Copy answer", title: "Copy", html: icon("copy") });
    copy.addEventListener("click", () => copyText(this.texts.map((p) => p.buf).join("\n\n"), copy));
    const regen = h("button", { type: "button", class: "icon-btn", "aria-label": "Regenerate", title: "Regenerate", html: icon("refresh") });
    regen.addEventListener("click", () => regenerate());
    const dur = this.live ? fmtMs(Date.now() - this.t0) : null;
    this.foot.replaceChildren(...[
      h("span", { class: "run-foot__actions" }, copy, regen),
      status !== "done" ? h("span", { class: status === "stopped" ? "stopped" : "errored" }, status === "stopped" ? "Stopped" : "Failed") : null,
      h("span", { class: "run-foot__model", title: modelInfo(this.model).pair }, h("span", { html: tierIc(this.model), "aria-hidden": "true", style: "display:inline-flex" }), shortModel(this.model)),
      u.inputTokens != null ? h("span", { class: "sep" }, "·") : null,
      u.inputTokens != null ? h("span", { title: usageTip(u) }, `${fmtTok(u.inputTokens)} in${u.cacheReadTokens != null && u.inputTokens ? ` · ${Math.round((u.cacheReadTokens / u.inputTokens) * 100)}% cached` : ""} · ${fmtTok(u.outputTokens)} out`) : null,
      u.costUsd != null ? h("span", { class: "sep" }, "·") : null,
      u.costUsd != null ? h("span", {}, u.costUsd > 0 && u.costUsd < 0.01 ? fmtUsd(u.costUsd, 4) : fmtUsd(u.costUsd)) : null,
      u.savedUsd != null && u.baselineModel ? h("span", { class: "sep" }, "·") : null,
      u.savedUsd != null && u.baselineModel ? h("span", { title: usageTip(u) }, `${u.savedUsd >= 0 ? "saved" : "cost"} ${fmtUsd(Math.abs(u.savedUsd), Math.abs(u.savedUsd) < 0.1 ? 3 : 2)}${u.savedUsd >= 0 ? "" : " more"} vs ${baselineName(u.baselineModel)}`) : null,
      dur ? h("span", { class: "sep" }, "·") : null, dur ? h("span", {}, dur) : null,
      bl ? h("span", { class: `badge ${bc}` }, bl) : null,
    ].filter(Boolean));
    autoScroll();
  }
}

/* ============================================================ conversation */
function setThreadMode(on) { main.classList.toggle("is-thread", on); }
function userMsg(text, attachments = [], via) {
  const li = h("li", { class: "msg msg--user" });
  if (attachments?.length) {
    const row = h("div", { class: "att-row" });
    attachments.forEach((a) => row.append(a.dataUrl && /^data:image\//.test(a.dataUrl) ? h("img", { src: a.dataUrl, alt: a.name }) : h("span", { class: "att-file", html: icon("file") }, a.name)));
    li.append(row);
  }
  if (via === "cron") li.append(h("span", { class: "badge badge--allow", style: "align-self:flex-end" }, h("span", { html: icon("clock"), style: "display:inline-flex" }), "cron"));
  li.append(h("div", { class: "bubble" }, text));
  const edit = h("button", { type: "button", class: "icon-btn", "aria-label": "Edit and resend", title: "Edit", html: icon("edit") });
  edit.addEventListener("click", () => { input.value = text; onInput(); input.focus(); });
  const cp = h("button", { type: "button", class: "icon-btn", "aria-label": "Copy message", title: "Copy", html: icon("copy") });
  cp.addEventListener("click", () => copyText(text, cp));
  li.append(h("div", { class: "msg__tools" }, cp, edit));
  log.append(li);
  return li;
}
function clearLog() {
  state.views.forEach((v) => clearInterval(v.timer));
  state.views.clear(); state.pendingView = null;
  log.replaceChildren();
}
function renderMessages(messages) {
  for (const m of messages) {
    if (m.role === "user") { userMsg(m.text, m.attachments, m.via); state.lastUser = { text: m.text, model: state.model, tools: {} }; }
    else if (m.role === "assistant") {
      const v = new RunView({ runId: m.runId, model: m.model, startedAt: m.startedAt, live: !m.end });
      log.append(v.el);
      (m.events || []).forEach((e) => v.apply(e));
      if (m.end) v.end(m.end); else { state.views.set(m.runId, v); v.flush(); }
      if (m.end) state.views.set(m.runId, v);
    }
  }
}
async function openThread(id, { push = true } = {}) {
  if (!id) return newThread();
  saveDraft();
  state.threadId = id;
  const t = state.threads.find((x) => x.id === id);
  setTitle(t?.title || "Thread");
  clearLog(); setThreadMode(true);
  renderThreadList();
  if (push) history.replaceState(null, "", urlWith({ t: id }));
  closeDrawer();
  try {
    const data = await state.t.rpc("threads.get", { threadId: id });
    if (state.threadId !== id) return;
    clearLog();
    renderMessages(Array.isArray(data) ? data : data.messages || []);
    if (data.title) setTitle(data.title);
  } catch (e) {
    log.append(h("li", { class: "err-box", role: "alert", html: icon("alert") }, h("span", { text: `Couldn't load this thread: ${e.message}` })));
  }
  loadDraft();
  autoScroll(true);
  syncRunning();
}
function newThread() {
  saveDraft();
  state.threadId = null; state.lastUser = null;
  clearLog(); setThreadMode(false); setTitle("New thread");
  renderThreadList();
  history.replaceState(null, "", urlWith({ t: null }));
  loadDraft(); closeDrawer();
  syncRunning();
  input.focus();
}
function setTitle(t) { state.threadTitle = t; $("[data-thread-title]").textContent = t; document.title = `${t === "New thread" ? "Orbit" : t} · Albireo Orbit`; }
function urlWith(o) { const u = new URL(location.href); for (const [k, v] of Object.entries(o)) v == null ? u.searchParams.delete(k) : u.searchParams.set(k, v); return u; }

function send(text, opts = {}) {
  text = (text ?? input.value).trim();
  if (!text && !state.attachments.length) return;
  if (state.active) return;
  if (!state.t.open) { toast({ title: "VM offline", body: "Your message is still in the box. It'll send when the tunnel is back.", ic: "alert" }); return; }
  const model = opts.model || state.model;
  const tools = opts.tools || { ...state.tools };
  const attachments = opts.attachments || state.attachments.map(({ name, mime, dataUrl }) => ({ name, mime, dataUrl }));
  const frame = { type: "chat.send", text, model, ...(state.threadId ? { threadId: state.threadId } : {}), ...(attachments.length ? { attachments } : {}), ...((tools.search || tools.research) ? { tools } : {}) };
  try { state.t.send(frame); } catch (e) { toast({ title: "Couldn't send", body: e.message, ic: "alert" }); return; }
  state.lastUser = { text, model, tools, threadId: state.threadId };
  setThreadMode(true);
  if (!state.threadId) setTitle(text.replace(/\s+/g, " ").slice(0, 60));
  userMsg(text, attachments);
  const v = new RunView({ model, live: true });
  log.append(v.el);
  state.pendingView = v;
  state.active = { runId: null, threadId: state.threadId };
  if (!opts.keepInput) { input.value = ""; clearDraft(state.threadId); state.attachments = []; renderAttachments(); onInput(); }
  setRunning(true);
  autoScroll(true);
}
function regenerate() {
  if (!state.lastUser || state.active) return;
  send(state.lastUser.text, { model: state.model, tools: state.lastUser.tools, attachments: [], keepInput: true });
}
function stop() {
  if (!state.active?.runId) return;
  try { state.t.send({ type: "chat.stop", runId: state.active.runId }); } catch {}
}
function setRunning(on) {
  sendBtn.hidden = on; stopBtn.hidden = !on;
  if (!on) onInput();
}
function syncRunning() { setRunning(!!state.active && (state.active.threadId === state.threadId || (!state.active.threadId && !state.threadId))); }

/* frames from VM */
function onFrame(f) {
  switch (f.type) {
    case "_conn": return setConn(f.state, f.retryAt);
    case "vm.status": return onVmStatus(f);
    case "run.start": {
      const known = state.threads.find((t) => t.id === f.threadId);
      state.runThread.set(f.runId, f.threadId);
      const ours = f.via !== "cron" && state.active && !state.active.runId && (!state.active.threadId || state.active.threadId === f.threadId);
      if (ours) {
        const fromThread = state.active.threadId;
        state.active = { runId: f.runId, threadId: f.threadId };
        if (state.pendingView) {
          const v = state.pendingView; state.pendingView = null;
          v.bind(f.runId, f.model, Date.now());
          state.views.set(f.runId, v);
          if (!state.threadId && !fromThread) { state.threadId = f.threadId; history.replaceState(null, "", urlWith({ t: f.threadId })); }
        }
        if (!known) state.threads.unshift({ id: f.threadId, title: (state.lastUser?.text || "New thread").replace(/\s+/g, " ").slice(0, 60), updatedAt: Date.now(), running: true, kind: "chat" });
      } else if (!known) {
        state.threads.unshift({ id: f.threadId, title: f.userText ? f.userText.slice(0, 48) : "New run", updatedAt: Date.now(), running: true, kind: f.via || "chat" });
        if (f.via === "cron") loadThreads();
      }
      const t = state.threads.find((x) => x.id === f.threadId); if (t) { t.running = true; t.updatedAt = Date.now(); }
      syncRunning(); renderThreadList();
      return;
    }
    case "run.event": { const v = state.views.get(f.runId); if (v && !v.ended) v.apply(f.event); return; }
    case "run.end": {
      const v = state.views.get(f.runId); if (v) v.end(f);
      if (state.active?.runId === f.runId) state.active = null;
      const t = state.threads.find((x) => x.id === state.runThread.get(f.runId)); if (t) { t.running = false; t.updatedAt = Date.now(); }
      syncRunning(); renderThreadList(); loadUsage();
      if (v?.wroteFiles) loadFiles();
      return;
    }
  }
}

/* ============================================================ connection / VM status */
let retryTicker = null;
function setConn(s, retryAt) {
  state.conn = s;
  const banner = $("[data-banner]"), txt = $("[data-banner-text]"), tun = $("[data-tunnel]");
  clearInterval(retryTicker);
  tun.classList.toggle("is-off", s === "offline");
  if (state.mock) { tun.classList.add("is-mock"); $("[data-tunnel-text]").textContent = s === "offline" ? "Mock VM offline" : "Mock VM · ?mock=1"; }
  else $("[data-tunnel-text]").textContent = s === "online" ? "Direct VM tunnel" : s === "connecting" ? "Connecting…" : "Tunnel offline";
  if (s === "offline") {
    banner.hidden = false; banner.classList.remove("is-mock");
    const upd = () => { const sec = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000)); txt.textContent = `Your VM is offline. Reconnecting${retryAt ? ` in ${sec}s` : ""}… Messages stay in the box until it's back.`; };
    upd(); retryTicker = setInterval(upd, 1000);
    if (state.active) { const v = state.views.get(state.active.runId) || state.pendingView; v?.end({ status: "error", usage: null }); state.active = null; state.pendingView = null; syncRunning(); }
  } else if (s === "online" && state.vmAgentDown) {
    showAgentDown();
  } else banner.hidden = true;
  updateVmPill();
  if (s === "online" && !state.loaded) { state.loaded = true; loadAll(); }
}
function showAgentDown() { const b = $("[data-banner]"); b.hidden = false; $("[data-banner-text]").textContent = "Tunnel is up, but orbitd on your VM isn't answering. It may be restarting."; }
function onVmStatus(f) {
  state.vmAgentDown = !f.connected;
  if (state.vm) { state.vm.connected = f.connected; if (f.harness) state.vm.harness = f.harness; }
  state.vmLive = { cpu: f.cpu, ramMb: f.ramMb };
  if (!f.connected) showAgentDown(); else if (state.conn === "online") $("[data-banner]").hidden = true;
  if (f.connected && !state.loaded) { state.loaded = true; loadAll(); }
  updateVmPill(); renderHarnessBadge();
}
const HARNESS = {
  openclaw: { name: "OpenClaw", ic: "openclaw", d: "Multi-channel operator with crons and adaptive heartbeats." },
  hermes: { name: "Hermes", ic: "hermes", d: "Self-improving researcher with persistent memory and skills." },
  goose: { name: "Goose", ic: "goose", d: "MCP-first automation; plug in dozens of tools." },
  opencode: { name: "OpenCode", ic: "opencode", d: "Engineering harness that also ships code and repos." },
  pi: { name: "Pi", ic: "pi", d: "Minimal, hackable agent loop for tinkerers." },
  fx: { name: "fx", ic: "fx", d: "Tiny Unix-native harness for fast cron pipelines." },
};
function renderHarnessBadge() {
  const hn = HARNESS[state.vm?.harness];
  $("[data-harness-badge]").innerHTML = hn ? `${lobe(hn.ic)}${esc(hn.name)}` : "";
}
function updateVmPill() {
  const dot = $("[data-vm-dot]");
  const vm = state.vm;
  const up = state.conn === "online" && vm?.connected !== false;
  dot.className = "vm-pill__dot " + (up ? "is-on" : state.conn === "connecting" ? "" : "is-off");
  $("[data-vm-host]").textContent = vm?.hostname || (state.conn === "connecting" ? "connecting…" : "no VM");
  const live = state.vmLive?.cpu != null ? ` · ${state.vmLive.cpu}% cpu` : "";
  $("[data-vm-sub]").textContent = vm ? `${HARNESS[vm.harness]?.name || vm.harness} · ${up ? "online" : vm.status === "stopped" ? "stopped" : "offline"}${up ? live : ""}` : "Orbit VM";
}

/* ============================================================ sidebar data */
async function loadAll() {
  await Promise.allSettled([loadThreads(), loadCrons(), loadFiles(), loadSettings()]);
  const t = new URL(location.href).searchParams.get("t");
  if (t && !state.threadId) state.threads.find((x) => x.id === t) ? openThread(t, { push: false }) : history.replaceState(null, "", urlWith({ t: null }));
}
async function loadThreads() { try { state.threads = await state.t.rpc("threads.list"); } catch { } renderThreadList(); }
async function loadCrons() { try { state.crons = await state.t.rpc("crons.list"); } catch { } renderCronList(); }
async function loadSettings() {
  try { state.settings = await state.t.rpc("settings.get"); if (!store.get("orbit.model") && state.settings.defaultModel) setModel(state.settings.defaultModel, false); } catch {}
}
async function loadUsage() { try { state.usage = await state.t.api("/usage"); } catch {} renderUsage(); }
function renderThreadList() {
  const ul = $("[data-thread-list]");
  ul.replaceChildren();
  if (!state.threads.length) { ul.append(h("li", { class: "side__empty" }, "No threads yet")); return; }
  state.threads.slice(0, 50).forEach((t) => {
    const btn = h("button", { type: "button", class: "side__item", "aria-current": t.id === state.threadId ? "true" : null },
      h("span", { class: `st ${t.running ? "st--run" : t.kind === "cron" ? "st--off" : "st--ok"}`, "aria-hidden": "true", style: t.running ? "" : "opacity:.7" }),
      h("span", { class: "t" }, h("b", {}, t.title || "Untitled"), h("em", {}, `${t.running ? "running" : relTime(t.updatedAt)}${t.kind === "cron" ? " · cron" : ""}`)));
    btn.addEventListener("click", () => openThread(t.id));
    const more = h("button", { type: "button", class: "icon-btn side__more", "aria-label": `More for ${t.title}`, "aria-haspopup": "menu", html: icon("more") });
    more.addEventListener("click", (e) => { e.stopPropagation(); openMenu(more, [
      { label: "Rename", ic: "edit", run: () => renameThread(t) },
      { label: "Delete", ic: "trash", danger: true, run: () => deleteThread(t) },
    ]); });
    ul.append(h("li", { class: "side__row" }, btn, more));
  });
}
function renderCronList() {
  const ul = $("[data-cron-list]");
  ul.replaceChildren();
  if (!state.crons.length) { ul.append(h("li", { class: "side__empty" }, "No crons yet. Try /cron")); return; }
  state.crons.forEach((c) => {
    const btn = h("button", { type: "button", class: "side__item" },
      h("span", { class: `st ${c.lastRun?.status === "error" ? "st--err" : c.enabled === false ? "st--off" : "st--ok"}`, "aria-hidden": "true" }),
      h("span", { class: "t" }, h("b", {}, c.name), h("em", {}, `${cronHuman(c.schedule, true) || c.schedule} · ${shortModel(c.model)}${c.channel ? " · " + c.channel : ""}`)));
    btn.addEventListener("click", () => openCronEditor(c));
    ul.append(h("li", {}, btn));
  });
}
async function loadFiles(path = "/workspace", into = $("[data-file-list]")) {
  let items = [];
  try { items = await state.t.rpc("files.list", { path }); } catch { into.replaceChildren(h("li", { class: "side__empty" }, "Unavailable")); return; }
  into.replaceChildren();
  items.sort((a, b) => (a.type === b.type ? 0 : a.type === "dir" ? -1 : 1)).forEach((f) => {
    const isDir = f.type === "dir";
    const btn = h("button", { type: "button", class: `side__item${isDir ? " is-dir" : ""}`, "aria-expanded": isDir ? "false" : null, html: icon(isDir ? "folder" : "file") }, h("span", { class: "t" }, h("b", {}, f.name + (isDir ? "/" : ""))), f.note ? h("em", {}, f.note) : null);
    const li = h("li", {}, btn);
    if (isDir) {
      const sub = h("ul", { hidden: true, role: "list" });
      li.append(sub);
      btn.addEventListener("click", async () => { const o = btn.getAttribute("aria-expanded") !== "true"; btn.setAttribute("aria-expanded", String(o)); sub.hidden = !o; if (o && !sub.childElementCount) await loadFiles(f.path, sub); });
    } else btn.addEventListener("click", () => openFile(f.path));
    into.append(li);
  });
}
async function renameThread(t) {
  const name = await promptDialog({ title: "Rename thread", label: "Name", value: t.title, confirm: "Rename" });
  if (!name) return;
  try { await state.t.rpc("threads.rename", { threadId: t.id, title: name }); t.title = name; if (t.id === state.threadId) setTitle(name); renderThreadList(); } catch (e) { toast({ title: "Rename failed", body: e.message, ic: "alert" }); }
}
async function deleteThread(t) {
  if (!(await confirmDialog({ title: "Delete thread?", body: `“${t.title}” and its history are deleted from your VM. This can't be undone.`, confirm: "Delete", danger: true }))) return;
  try { await state.t.rpc("threads.delete", { threadId: t.id }); state.threads = state.threads.filter((x) => x.id !== t.id); if (state.threadId === t.id) newThread(); renderThreadList(); toast({ title: "Thread deleted", ic: "trash" }); } catch (e) { toast({ title: "Delete failed", body: e.message, ic: "alert" }); }
}

/* ============================================================ composer */
function onInput() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, window.innerHeight * 0.4) + "px";
  sendBtn.disabled = !(input.value.trim() || state.attachments.length);
  queueDraft();
  updateSlash();
}
input.addEventListener("input", onInput);
input.addEventListener("keydown", (e) => {
  if (slash.open && handleSlashKey(e)) return;
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !e.altKey) {
    e.preventDefault();
    const v = input.value.trim();
    const m = v.match(/^\/(\w+)\s*(.*)$/s);
    if (m && SLASH.find((c) => c.cmd === m[1])) { runSlash(m[1], m[2]); return; }
    if (!state.active) send();
  } else if (e.key === "Escape" && state.active && !input.value) { stop(); }
});
composer.addEventListener("submit", (e) => { e.preventDefault(); send(); });
stopBtn.addEventListener("click", stop);
let draftT = null;
const draftKey = (id) => `orbit.draft.${id || "new"}`;
function queueDraft() { clearTimeout(draftT); draftT = setTimeout(saveDraft, 250); }
function saveDraft() { const v = input.value; v.trim() ? store.set(draftKey(state.threadId), v) : store.del(draftKey(state.threadId)); }
function loadDraft() { input.value = store.get(draftKey(state.threadId), "") || ""; onInput(); }
function clearDraft(id) { clearTimeout(draftT); store.del(draftKey(id)); }

/* toggles + tool chips + suggestions */
$$("[data-toggle]").forEach((b) => b.addEventListener("click", () => {
  const k = b.dataset.toggle; state.tools[k] = !state.tools[k];
  b.setAttribute("aria-pressed", String(state.tools[k]));
  $$(`[data-tool="${k}"]`).forEach((c) => c.setAttribute("aria-pressed", String(state.tools[k])));
}));
$$("[data-tool]").forEach((b) => b.addEventListener("click", () => {
  const k = b.dataset.tool;
  if (k === "search") $(`[data-toggle="search"]`).click();
  else if (k === "browser") insertText("Use the browser to ");
  else if (k === "shell") insertText("Run in the shell: ");
  else if (k === "cron") openCronEditor({ prompt: input.value.trim() });
  else if (k === "skill") { input.value = "/skill "; onInput(); input.focus(); }
}));
$$("[data-suggest-text]").forEach((b) => b.addEventListener("click", () => { input.value = b.dataset.suggestText; onInput(); input.focus(); input.setSelectionRange(input.value.length, input.value.length); }));
function insertText(t) { input.value = (input.value && !/\s$/.test(input.value) ? input.value + " " : input.value) + t; onInput(); input.focus(); }

/* attachments */
const MAX_FILE = 10 * 1024 * 1024;
async function addFiles(files) {
  for (const f of files) {
    if (state.attachments.length >= 6) { toast({ title: "Up to 6 attachments", ic: "alert" }); break; }
    if (f.size > MAX_FILE) { toast({ title: `${f.name} is too big`, body: "Attachments go up to 10 MB. Put larger files in /workspace.", ic: "alert" }); continue; }
    const dataUrl = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(f); });
    state.attachments.push({ name: f.name || "pasted-image.png", mime: f.type || "application/octet-stream", dataUrl, size: f.size });
  }
  renderAttachments(); onInput();
}
function renderAttachments() {
  const ul = $("[data-attach-list]");
  ul.hidden = !state.attachments.length;
  ul.replaceChildren(...state.attachments.map((a, i) => {
    const rm = h("button", { type: "button", "aria-label": `Remove ${a.name}`, html: icon("x") });
    rm.addEventListener("click", () => { state.attachments.splice(i, 1); renderAttachments(); onInput(); input.focus(); });
    return h("li", {}, a.mime.startsWith("image/") ? h("img", { src: a.dataUrl, alt: "" }) : h("span", { class: "att-ic", html: icon("file") }), h("span", { class: "n", title: a.name }, a.name), rm);
  }));
}
const fileInput = $("[data-file-input]");
fileInput.addEventListener("change", () => { addFiles([...fileInput.files]); fileInput.value = ""; });
input.addEventListener("paste", (e) => { const files = [...(e.clipboardData?.files || [])]; if (files.length) { e.preventDefault(); addFiles(files); } });
let dragDepth = 0;
main.addEventListener("dragenter", (e) => { if (e.dataTransfer?.types?.includes("Files")) { dragDepth++; composer.classList.add("is-drag"); } });
main.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; composer.classList.remove("is-drag"); } });
main.addEventListener("dragover", (e) => { if (e.dataTransfer?.types?.includes("Files")) e.preventDefault(); });
main.addEventListener("drop", (e) => { if (!e.dataTransfer?.files?.length) return; e.preventDefault(); dragDepth = 0; composer.classList.remove("is-drag"); addFiles([...e.dataTransfer.files]); });

/* slash commands */
const SLASH = [
  { cmd: "cron", d: "Schedule a recurring task", ic: "clock" },
  { cmd: "model", d: "Switch model", ic: "cpu" },
  { cmd: "skill", d: "Use a skill from /workspace/skills", ic: "book" },
  { cmd: "settings", d: "Open settings", ic: "settings" },
  { cmd: "new", d: "Start a new thread", ic: "plus" },
];
const slash = { open: false, items: [], idx: 0, mode: "cmd" };
const slashEl = $("[data-slash]");
async function updateSlash() {
  const v = input.value;
  const skillM = v.match(/^\/skill\s+(\S*)$/);
  const cmdM = v.match(/^\/(\w*)$/);
  if (skillM) {
    if (!state.skills) { try { state.skills = await state.t.rpc("skills.list"); } catch { state.skills = []; } }
    const q = skillM[1].toLowerCase();
    slash.mode = "skill";
    slash.items = state.skills.filter((s) => s.name.includes(q)).map((s) => ({ cmd: s.name, d: s.description, ic: "book" }));
  } else if (cmdM) {
    slash.mode = "cmd";
    slash.items = SLASH.filter((c) => c.cmd.startsWith(cmdM[1].toLowerCase()));
  } else slash.items = [];
  slash.open = slash.items.length > 0;
  slash.idx = clamp(slash.idx, 0, Math.max(0, slash.items.length - 1));
  renderSlash();
}
function renderSlash() {
  slashEl.hidden = !slash.open;
  input.setAttribute("aria-expanded", String(slash.open));
  if (!slash.open) { input.removeAttribute("aria-activedescendant"); return; }
  slashEl.replaceChildren(h("div", { class: "slash__h" }, slash.mode === "skill" ? "skills on your VM" : "commands"), ...slash.items.map((c, i) => {
    const el = h("div", { class: "slash__item", role: "option", id: `slash-${i}`, "aria-selected": String(i === slash.idx), html: icon(c.ic) }, h("code", {}, (slash.mode === "cmd" ? "/" : "") + c.cmd), h("span", {}, c.d));
    el.addEventListener("mousedown", (e) => { e.preventDefault(); pickSlash(i); });
    return el;
  }));
  input.setAttribute("aria-activedescendant", `slash-${slash.idx}`);
}
function handleSlashKey(e) {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); slash.idx = (slash.idx + (e.key === "ArrowDown" ? 1 : -1) + slash.items.length) % slash.items.length; renderSlash(); return true; }
  if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); pickSlash(slash.idx); return true; }
  if (e.key === "Escape") { e.preventDefault(); slash.open = false; renderSlash(); return true; }
  return false;
}
function pickSlash(i) {
  const c = slash.items[i]; if (!c) return;
  slash.open = false; renderSlash();
  if (slash.mode === "skill") { input.value = `Use the \`${c.cmd}\` skill: `; onInput(); input.focus(); return; }
  if (c.cmd === "skill") { input.value = "/skill "; onInput(); input.focus(); return; }
  runSlash(c.cmd, "");
}
function runSlash(cmd, rest) {
  input.value = ""; onInput(); slash.open = false; renderSlash();
  if (cmd === "cron") openCronEditor({ prompt: rest });
  else if (cmd === "model") openModels();
  else if (cmd === "settings") openSettings();
  else if (cmd === "new") newThread();
  else if (cmd === "skill") { input.value = rest ? `Use the \`${rest}\` skill: ` : "/skill "; onInput(); input.focus(); }
}

/* ============================================================ model picker */
const pop = $("[data-models-pop]");
const modelBtn = $("[data-model-btn]");
const mSearch = $("[data-model-search]");
const mList = $("[data-model-list]");
let mItems = [], mIdx = 0;
function setModel(id, persist = true) {
  state.model = id;
  if (persist) store.set("orbit.model", id);
  const info = modelInfo(id);
  $("[data-model-name]").textContent = info.name || id;
  $("[data-model-ic]").innerHTML = modelIc(id);
  renderUsage();
}
function renderUsage() {
  const u = state.usage; const btn = $("[data-usage-btn]");
  const tier = modelInfo(state.model).tier;
  btn.classList.toggle("is-unlim", tier === "mira");
  if (!u) return;
  const left = Math.max(0, u.allowance.limitUsd - u.allowance.usedUsd);
  if (tier === "mira") { $("[data-usage-txt]").textContent = "mira · unlimited"; btn.title = `mira is unlimited on your VM. ${fmtUsd(left)} of ${fmtUsd(u.allowance.limitUsd, 0)} allowance left for higher tiers.`; }
  else if (tier === "byok") { $("[data-usage-txt]").textContent = "your key"; btn.title = "Billed to your own provider key, 0% markup."; }
  else { $("[data-usage-txt]").textContent = `${fmtUsd(left)} / ${fmtUsd(u.allowance.limitUsd, 0)}`; btn.title = `${fmtUsd(left)} left of this month's ${fmtUsd(u.allowance.limitUsd, 0)} allowance${u.credits.balanceUsd ? `, then ${fmtUsd(u.credits.balanceUsd)} credits` : ""}.`; }
  $("[data-usage-fill]").style.width = `${(left / u.allowance.limitUsd) * 100}%`;
  btn.setAttribute("aria-label", btn.title);
}
function openModels() {
  if (!pop.hidden) return closeModels();
  pop.hidden = false; modelBtn.setAttribute("aria-expanded", "true");
  mSearch.value = ""; renderModelList();
  mIdx = Math.max(0, mItems.findIndex((m) => m.id === state.model)); markModel();
  positionPop(); mSearch.focus();
}
function positionPop() {
  const r = modelBtn.getBoundingClientRect();
  const above = r.top - 20, below = innerHeight - r.bottom - 20;
  const up = above >= 300 || above >= below;
  pop.style.maxHeight = Math.min(520, up ? above : below) + "px";
  const w = pop.offsetWidth, hgt = pop.offsetHeight;
  pop.style.left = clamp(r.left, 12, innerWidth - w - 12) + "px";
  pop.style.top = (up ? r.top - hgt - 8 : r.bottom + 8) + "px";
}
function closeModels(focus = true) { if (pop.hidden) return; pop.hidden = true; modelBtn.setAttribute("aria-expanded", "false"); if (focus) modelBtn.focus(); }
function renderModelList() {
  const q = mSearch.value.trim().toLowerCase();
  const all = state.models.map(modelInfo).filter((m) => !q || [m.id, m.name, m.label, m.pair, m.note].join(" ").toLowerCase().includes(q));
  const u = state.usage;
  const left = u ? fmtUsd(Math.max(0, u.allowance.limitUsd - u.allowance.usedUsd)) + " left" : "";
  const groups = [["mira", "Included · unlimited", "on your VM"], ["higher", "Higher tiers · $15 monthly allowance", left], ["byok", "Your keys (BYOK)", "0% markup"]];
  mList.replaceChildren(); mItems = [];
  groups.forEach(([tier, title, sub]) => {
    const ms = all.filter((m) => m.tier === tier);
    if (!ms.length) return;
    mList.append(h("div", { class: "pop__group", role: "presentation" }, h("span", {}, title), h("em", {}, sub)));
    ms.forEach((m) => {
      const i = mItems.length; mItems.push(m);
      const sel = m.id === state.model;
      const el = h("div", { class: "opt", role: "option", id: `mopt-${i}`, "aria-selected": "false", "aria-checked": String(sel), "data-i": i },
        h("span", { class: "opt__ic", html: modelIc(m.id, "key") }),
        h("span", { class: "opt__n" }, m.name, sel ? h("span", { class: "chk", html: icon("check"), "aria-label": "current" }) : null),
        h("span", { class: "opt__d" }, [m.pair, m.note].filter(Boolean).join(" · ")),
        h("span", { class: `badge ${TIER[tier][1]}` }, TIER[tier][0]));
      el.addEventListener("click", () => pickModel(i));
      el.addEventListener("mousemove", () => { if (mIdx !== i) { mIdx = i; markModel(false); } });
      mList.append(el);
    });
  });
  if (!mItems.length) mList.append(h("div", { class: "pop__empty" }, "No models match."));
  $("[data-model-foot]").replaceChildren(h("span", {}, "mira never touches your allowance"), h("span", {}, "↑↓ · Enter · Esc"));
  mIdx = clamp(mIdx, 0, Math.max(0, mItems.length - 1)); markModel();
}
function markModel(scroll = true) {
  $$(".opt", mList).forEach((el) => el.setAttribute("aria-selected", String(+el.dataset.i === mIdx)));
  const cur = $(`#mopt-${mIdx}`);
  if (cur) { mSearch.setAttribute("aria-activedescendant", cur.id); if (scroll) cur.scrollIntoView({ block: "nearest" }); }
}
function pickModel(i) { const m = mItems[i]; if (!m) return; setModel(m.id); closeModels(); toast({ title: `Model: ${m.name}`, body: m.tier === "mira" ? "Unlimited on your VM." : m.tier === "byok" ? "Billed to your own key." : "Draws from your $15 allowance.", ic: "cpu", short: true }); input.focus(); }
mSearch.addEventListener("input", () => { mIdx = 0; renderModelList(); });
mSearch.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown") { e.preventDefault(); mIdx = (mIdx + 1) % mItems.length; markModel(); }
  else if (e.key === "ArrowUp") { e.preventDefault(); mIdx = (mIdx - 1 + mItems.length) % mItems.length; markModel(); }
  else if (e.key === "Home") { e.preventDefault(); mIdx = 0; markModel(); }
  else if (e.key === "End") { e.preventDefault(); mIdx = mItems.length - 1; markModel(); }
  else if (e.key === "Enter") { e.preventDefault(); pickModel(mIdx); }
  else if (e.key === "Escape") { e.preventDefault(); closeModels(); }
  else if (e.key === "Tab") { closeModels(false); }
});
document.addEventListener("mousedown", (e) => { if (!pop.hidden && !pop.contains(e.target) && !modelBtn.contains(e.target)) closeModels(false); });
addEventListener("resize", () => { if (!pop.hidden) positionPop(); });

/* ============================================================ dialogs, menus, toasts */
const dlg = $("[data-dialog]");
const dlgBody = $("[data-dialog-body]");
function showDialog(build, { wide = false } = {}) {
  return new Promise((resolve) => {
    dlg.classList.toggle("modal--wide", wide);
    let done = false;
    const finish = (v) => { if (done) return; done = true; dlg.close(); resolve(v); };
    dlgBody.replaceChildren(build(finish));
    hydrateIcons(dlgBody);
    dlg.onclose = () => finish(undefined);
    if (!dlg.open) dlg.showModal();
    ($("[autofocus]", dlgBody) || $("input,textarea,select,button", dlgBody))?.focus();
  });
}
dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
function confirmDialog({ title, body, confirm = "Confirm", danger = false, typeToConfirm }) {
  return showDialog((done) => {
    const inp = typeToConfirm ? h("input", { class: "inp mono", "aria-label": `Type ${typeToConfirm} to confirm`, placeholder: typeToConfirm, autocomplete: "off", autofocus: true }) : null;
    const ok = h("button", { type: "submit", class: `btn btn--pri${danger ? " btn--danger" : ""}`, disabled: !!typeToConfirm }, confirm);
    inp?.addEventListener("input", () => { ok.disabled = inp.value.trim() !== typeToConfirm; });
    const f = h("form", { class: "dlg", style: "padding:0" }, h("h2", { id: "dlg-h" }, title), h("p", {}, body),
      inp ? h("div", { class: "field", style: "margin:0" }, h("label", {}, "Type ", h("code", {}, typeToConfirm), " to confirm"), inp) : null,
      h("div", { class: "actions" }, h("button", { type: "button", class: "btn", onclick: () => done(false), autofocus: !typeToConfirm }, "Cancel"), ok));
    f.addEventListener("submit", (e) => { e.preventDefault(); if (!ok.disabled) done(true); });
    return f;
  });
}
function promptDialog({ title, label, value = "", confirm = "Save" }) {
  return showDialog((done) => {
    const inp = h("input", { class: "inp", value, autofocus: true });
    const f = h("form", { class: "dlg", style: "padding:0" }, h("h2", { id: "dlg-h" }, title), h("div", { class: "field", style: "margin:0" }, h("label", {}, label, inp)),
      h("div", { class: "actions" }, h("button", { type: "button", class: "btn", onclick: () => done(null) }, "Cancel"), h("button", { type: "submit", class: "btn btn--pri" }, confirm)));
    f.addEventListener("submit", (e) => { e.preventDefault(); done(inp.value.trim() || null); });
    setTimeout(() => inp.select(), 0);
    return f;
  });
}
async function openFile(path) {
  let content = "";
  try { content = (await state.t.rpc("files.read", { path })).content; } catch (e) { return toast({ title: "Couldn't open file", body: e.message, ic: "alert" }); }
  showDialog((done) => h("div", { style: "display:grid;gap:12px" },
    h("div", { style: "display:flex;align-items:center;gap:8px" }, h("h2", { id: "dlg-h", style: "font:500 14px var(--font-mono);flex:1;overflow-wrap:anywhere" }, path),
      h("button", { type: "button", class: "btn btn--sm", onclick: (e) => copyText(content, e.currentTarget) }, "Copy"),
      h("button", { type: "button", class: "icon-btn", "aria-label": "Close", onclick: () => done(), html: icon("x") })),
    /\.md$/i.test(path) ? h("div", { class: "md", html: md(content) }) : h("pre", { class: "dlg__pre" }, content)), { wide: true });
}
function openLightbox(src) {
  showDialog((done) => h("div", { style: "display:grid;gap:10px" },
    h("div", { style: "display:flex;align-items:center" }, h("h2", { id: "dlg-h", style: "flex:1;font-size:18px" }, "Screenshot"), h("button", { type: "button", class: "icon-btn", "aria-label": "Close", onclick: () => done(), html: icon("x") })),
    h("img", { class: "dlg__img", src, alt: "Browser screenshot from your VM" })), { wide: true });
}
let menuEl = null;
function openMenu(anchor, items) {
  closeMenu();
  menuEl = h("div", { class: "menu", role: "menu" });
  items.forEach((it) => { const b = h("button", { type: "button", role: "menuitem", class: it.danger ? "is-danger" : "", html: icon(it.ic) }, it.label); b.addEventListener("click", () => { closeMenu(); it.run(); }); menuEl.append(b); });
  document.body.append(menuEl);
  const r = anchor.getBoundingClientRect();
  menuEl.style.left = clamp(r.right - menuEl.offsetWidth, 8, innerWidth - menuEl.offsetWidth - 8) + "px";
  menuEl.style.top = clamp(r.bottom + 4, 8, innerHeight - menuEl.offsetHeight - 8) + "px";
  anchor.setAttribute("aria-expanded", "true");
  menuEl._anchor = anchor;
  menuEl.firstChild.focus();
  menuEl.addEventListener("keydown", (e) => {
    const bs = $$("button", menuEl); const i = bs.indexOf(document.activeElement);
    if (e.key === "ArrowDown") { e.preventDefault(); bs[(i + 1) % bs.length].focus(); }
    if (e.key === "ArrowUp") { e.preventDefault(); bs[(i - 1 + bs.length) % bs.length].focus(); }
    if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); closeMenu(true); }
  });
}
function closeMenu(refocus = false) { if (!menuEl) return; menuEl._anchor?.setAttribute("aria-expanded", "false"); if (refocus) menuEl._anchor?.focus(); menuEl.remove(); menuEl = null; }
document.addEventListener("mousedown", (e) => { if (menuEl && !menuEl.contains(e.target)) closeMenu(); });
function toast({ title, body, ic = "check", short = false }) {
  const el = h("div", { class: "toast" }, h("span", { class: "toast__ic", html: icon(ic) }), h("span", {}, h("b", {}, title), body ? h("em", {}, body) : null));
  $("[data-toasts]").append(el);
  setTimeout(() => { el.classList.add("is-out"); setTimeout(() => el.remove(), 220); }, short ? 2200 : 4800);
}
async function copyText(t, btn) {
  try { await navigator.clipboard.writeText(t); } catch { const ta = h("textarea", {}, t); document.body.append(ta); ta.select(); document.execCommand("copy"); ta.remove(); }
  if (btn) { const old = btn.innerHTML; btn.innerHTML = icon("check") + (btn.classList.contains("code__copy") ? "<span>Copied</span>" : ""); setTimeout(() => { btn.innerHTML = old; }, 1400); }
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-copy-code]");
  if (b) copyText(b.closest(".code").querySelector("pre").innerText, b);
});

/* ============================================================ cron editor */
const PRESETS = [["Every 30 min", "*/30 * * * *"], ["Hourly", "0 * * * *"], ["Daily 07:00", "0 7 * * *"], ["Weekdays 09:00", "0 9 * * 1-5"], ["Fridays 17:00", "0 17 * * 5"], ["Monthly 1st", "0 9 1 * *"]];
function modelOptions(sel) { return state.models.map((m) => { const i = modelInfo(m); return h("option", { value: m.id, selected: m.id === sel }, `${i.name} — ${TIER[m.tier]?.[0] || ""}`); }); }
async function openCronEditor(c = {}) {
  if (!state.models.length) await loadModels();
  const isNew = !c.id || !state.crons.find((x) => x.id === c.id);
  const res = await showDialog((done) => {
    const name = h("input", { class: "inp", value: c.name || "", placeholder: "Morning brief", required: true, autofocus: true });
    const sched = h("input", { class: "inp mono", value: c.schedule || "0 7 * * *", spellcheck: "false", "aria-describedby": "cron-human" });
    const human = h("p", { class: "cron-human", id: "cron-human", "aria-live": "polite" });
    const upd = () => { const hu = cronHuman(sched.value); human.textContent = hu ? `${hu}` : "Not a valid 5-field cron expression"; human.classList.toggle("is-bad", !hu); };
    sched.addEventListener("input", upd); upd();
    const presets = h("div", { class: "presets" }, ...PRESETS.map(([l, v]) => h("button", { type: "button", class: "chip", onclick: () => { sched.value = v; upd(); } }, l)));
    const prompt = h("textarea", { class: "ta", style: "min-height:110px;font-family:var(--font-text);font-size:14px", placeholder: "What should the agent do each time?" }, c.prompt || "");
    const model = h("select", { class: "sel" }, ...modelOptions(c.model || state.settings.cronModel || "albireo/mira"));
    const chan = h("select", { class: "sel" }, ...[["", "No message (just run)"], ["web", "This chat"], ["telegram", "Telegram"], ["slack", "Slack"], ["discord", "Discord"]].map(([v, l]) => h("option", { value: v, selected: (c.channel || "") === v }, l)));
    const f = h("form", { class: "dlg", style: "padding:0" },
      h("h2", { id: "dlg-h" }, isNew ? "New cron" : "Edit cron"),
      h("p", {}, "Runs on your VM on schedule, even when this tab is closed. Times are UTC."),
      h("div", { class: "field", style: "margin:0" }, h("label", {}, "Name"), name),
      h("div", { class: "field", style: "margin:0" }, h("label", {}, "Schedule"), sched, human, presets),
      h("div", { class: "field", style: "margin:0" }, h("label", {}, "Prompt"), prompt),
      h("div", { class: "row2" }, h("div", { class: "field", style: "margin:0" }, h("label", {}, "Model"), model), h("div", { class: "field", style: "margin:0" }, h("label", {}, "Send result to"), chan)),
      h("div", { class: "actions" },
        !isNew ? h("button", { type: "button", class: "btn btn--danger", style: "margin-right:auto", onclick: () => done({ del: true }) }, "Delete") : null,
        !isNew ? h("button", { type: "button", class: "btn", onclick: () => done({ run: true }) }, "Run now") : null,
        h("button", { type: "button", class: "btn", onclick: () => done(null) }, "Cancel"),
        h("button", { type: "submit", class: "btn btn--pri" }, isNew ? "Create cron" : "Save")));
    f.addEventListener("submit", (e) => {
      e.preventDefault();
      if (!name.value.trim()) { name.focus(); return; }
      if (!cronHuman(sched.value)) { sched.focus(); return; }
      done({ save: { ...(isNew ? {} : { id: c.id }), name: name.value.trim(), schedule: sched.value.trim(), prompt: prompt.value.trim(), model: model.value, ...(chan.value ? { channel: chan.value } : {}) } });
    });
    return f;
  });
  if (!res) return;
  try {
    if (res.del) { if (await confirmDialog({ title: "Delete cron?", body: `“${c.name}” stops running. Past runs stay in their threads.`, confirm: "Delete", danger: true })) { await state.t.rpc("crons.delete", { id: c.id }); toast({ title: "Cron deleted", ic: "trash" }); } }
    else if (res.run) { await state.t.rpc("crons.run", { id: c.id }); toast({ title: `Running ${c.name}`, body: "It shows up in Threads.", ic: "play" }); }
    else if (res.save) { await state.t.rpc("crons.upsert", res.save); toast({ title: isNew ? "Cron created" : "Cron saved", body: `${res.save.name} · ${cronHuman(res.save.schedule)}`, ic: "clock" }); }
  } catch (e) { toast({ title: "Cron update failed", body: e.message, ic: "alert" }); }
  await loadCrons();
  if (settingsDlg.open && curTab === "crons") renderTab("crons");
}

/* ============================================================ settings */
const settingsDlg = $("[data-settings]");
const setPanel = $("[data-set-panel]");
let curTab = "general";
function openSettings(tab = "general") {
  closeDrawer();
  if (!settingsDlg.open) settingsDlg.showModal();
  selectTab(tab, true);
  $(`[data-set-tab="${tab}"]`)?.focus();
}
settingsDlg.addEventListener("click", (e) => { if (e.target === settingsDlg) settingsDlg.close(); });
$$("[data-set-tab]").forEach((b) => b.addEventListener("click", () => selectTab(b.dataset.setTab, true)));
$("[data-set-tabs]").addEventListener("keydown", (e) => {
  const tabs = $$("[data-set-tab]"); const i = tabs.findIndex((t) => t.dataset.setTab === curTab);
  let n = null;
  if (e.key === "ArrowDown" || e.key === "ArrowRight") n = (i + 1) % tabs.length;
  if (e.key === "ArrowUp" || e.key === "ArrowLeft") n = (i - 1 + tabs.length) % tabs.length;
  if (e.key === "Home") n = 0; if (e.key === "End") n = tabs.length - 1;
  if (n != null) { e.preventDefault(); selectTab(tabs[n].dataset.setTab, true); tabs[n].focus(); }
});
function selectTab(tab, render) {
  curTab = tab;
  $$("[data-set-tab]").forEach((b) => { const on = b.dataset.setTab === tab; b.setAttribute("aria-selected", String(on)); b.tabIndex = on ? 0 : -1; if (on) b.scrollIntoView({ block: "nearest", inline: "nearest" }); });
  setPanel.setAttribute("aria-labelledby", `tab-${tab}`); setPanel.id = `panel-${tab}`;
  if (render) renderTab(tab);
}
const panelHead = (t, lede) => [h("h3", {}, t), lede ? h("p", { class: "set__lede" }, lede) : null].filter(Boolean);
const field = (label, ctrl, help) => h("div", { class: "field" }, h("label", {}, label), ctrl, help ? h("p", { class: "field__h" }, help) : null);
const loadingRow = () => h("p", { class: "set__lede" }, "Loading from your VM…");
async function renderTab(tab) {
  setPanel.replaceChildren(...panelHead({ general: "General", harness: "Harness", keys: "Keys & secrets", channels: "Channels", crons: "Crons", usage: "Usage", vm: "VM" }[tab]).filter(Boolean), loadingRow());
  const tok = (renderTab.tok = Symbol());
  let content;
  try { content = await TABS[tab](); } catch (e) { content = [h("div", { class: "err-box", role: "alert", html: icon("alert") }, h("span", { text: `Couldn't load from your VM: ${e.message}` }))]; }
  if (renderTab.tok !== tok) return;
  setPanel.replaceChildren(...[].concat(content).filter(Boolean));
  hydrateIcons(setPanel);
}
async function loadModels() { try { state.models = (await state.t.api("/models")).models; } catch { if (!state.models.length) state.models = Object.keys(MODEL_INFO).map((id) => ({ id, label: MODEL_INFO[id].name, tier: id.endsWith("mira") ? "mira" : "higher", included: true })); } }
const TABS = {
  async general() {
    const s = await state.t.rpc("settings.get"); state.settings = s;
    const def = h("select", { class: "sel" }, ...modelOptions(s.defaultModel));
    const cronM = h("select", { class: "sel" }, ...modelOptions(s.cronModel));
    const hb = h("select", { class: "sel" }, ...[[0, "Off"], [15, "Every 15 minutes"], [30, "Every 30 minutes"], [60, "Every hour"], [120, "Every 2 hours"], [360, "Every 6 hours"]].map(([v, l]) => h("option", { value: v, selected: +s.heartbeatMinutes === v }, l)));
    const persona = h("textarea", { class: "ta", spellcheck: "false" }, s.persona || "");
    const save = h("button", { type: "submit", class: "btn btn--pri" }, "Save changes");
    const f = h("form", {}, h("div", { class: "row2" }, field("Default chat model", def, "Used for new threads."), field("Cron & heartbeat model", cronM, "mira keeps background work free.")),
      field("Heartbeat", hb, "How often the agent wakes to read HEARTBEAT.md. Quiet ticks cost nothing on mira."),
      field("Persona · SOUL.md", persona, "Who your agent is. Saved to /workspace/SOUL.md on your VM."),
      h("div", { class: "actions" }, save));
    f.addEventListener("submit", async (e) => {
      e.preventDefault(); save.disabled = true;
      try { state.settings = await state.t.rpc("settings.set", { defaultModel: def.value, cronModel: cronM.value, heartbeatMinutes: +hb.value, persona: persona.value }); toast({ title: "Settings saved to your VM" }); }
      catch (err) { toast({ title: "Save failed", body: err.message, ic: "alert" }); }
      save.disabled = false;
    });
    return [...panelHead("General", "Defaults for chat and background work. Everything here is stored on your VM."), f];
  },
  async harness() {
    const info = await state.t.rpc("harness.info").catch(() => ({ harness: state.vm?.harness, capabilities: [] }));
    const cur = info.harness || state.vm?.harness;
    let pick = cur;
    const grid = h("div", { class: "harness-grid", role: "radiogroup", "aria-label": "Harness" });
    const btn = h("button", { type: "button", class: "btn btn--pri", disabled: true }, "Switch harness");
    Object.entries(HARNESS).forEach(([k, v]) => {
      const o = h("button", { type: "button", class: "harness-opt", role: "radio", "aria-checked": String(k === cur), tabindex: k === cur ? "0" : "-1" }, h("span", { class: "harness-opt__t", html: lobe(v.ic) }, v.name, k === cur ? h("span", { class: "badge badge--free", style: "margin-left:auto" }, "running") : null), h("p", {}, v.d));
      o.addEventListener("click", () => { pick = k; $$(".harness-opt", grid).forEach((x) => { x.setAttribute("aria-checked", String(x === o)); x.tabIndex = x === o ? 0 : -1; }); btn.disabled = k === cur; btn.textContent = k === cur ? "Switch harness" : `Switch to ${v.name}`; });
      o.addEventListener("keydown", (e) => { const all = $$(".harness-opt", grid); const i = all.indexOf(o); const n = e.key === "ArrowRight" || e.key === "ArrowDown" ? i + 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? i - 1 : null; if (n != null) { e.preventDefault(); const t = all[(n + all.length) % all.length]; t.focus(); t.click(); } });
      grid.append(o);
    });
    btn.addEventListener("click", async () => {
      const v = HARNESS[pick];
      if (!(await confirmDialog({ title: `Switch to ${v.name}?`, body: `orbitd stops ${HARNESS[cur]?.name}, starts ${v.name}, and points it at the same /workspace. Files, memory, skills and crons carry over. Takes about 20 seconds.`, confirm: `Switch to ${v.name}` }))) return;
      try { state.vm = await state.t.api("/vm", { method: "PATCH", body: { harness: pick } }); renderHarnessBadge(); updateVmPill(); toast({ title: `Switching to ${v.name}`, body: "Your workspace stays as it is." }); renderTab("harness"); }
      catch (e) { toast({ title: "Switch failed", body: e.message, ic: "alert" }); }
    });
    return [...panelHead("Harness", "The agent runtime on your VM. Every harness shares /workspace, so switching keeps your files, memory and crons."),
      h("div", { class: "specs" }, h("div", {}, h("dt", {}, "running"), h("dd", { html: `${lobe(HARNESS[cur]?.ic)} ${esc(HARNESS[cur]?.name || cur)}` })), h("div", {}, h("dt", {}, "version"), h("dd", {}, info.version || "—")), h("div", {}, h("dt", {}, "capabilities"), h("dd", { style: "font-size:13px;font-weight:400" }, (info.capabilities || []).join(", ") || "—"))),
      grid, h("div", { class: "actions" }, btn)];
  },
  async keys() {
    const list = await state.t.rpc("secrets.list");
    const ul = h("ul", { class: "list" });
    if (!list.length) ul.append(h("li", { class: "list__empty" }, "No secrets yet."));
    list.forEach((s) => {
      const del = h("button", { type: "button", class: "icon-btn", "aria-label": `Delete ${s.name}`, html: icon("trash") });
      del.addEventListener("click", async () => {
        if (!(await confirmDialog({ title: `Delete ${s.name}?`, body: "Tools and skills that use it stop working until you add it again.", confirm: "Delete", danger: true }))) return;
        try { await state.t.rpc("secrets.delete", { name: s.name }); toast({ title: `${s.name} deleted`, ic: "trash" }); renderTab("keys"); } catch (e) { toast({ title: "Delete failed", body: e.message, ic: "alert" }); }
      });
      ul.append(h("li", {}, h("span", { class: "ic", html: icon("key") }), h("span", { class: "t" }, h("b", { class: "mono", style: "font-size:13px" }, s.name), h("em", {}, `••••${s.last4}${s.updatedAt ? " · updated " + relTime(s.updatedAt) + (relTime(s.updatedAt) === "now" ? "" : " ago") : ""}`)), del));
    });
    const name = h("input", { class: "inp mono", placeholder: "STRIPE_API_KEY", autocomplete: "off", spellcheck: "false", "aria-label": "Secret name" });
    name.addEventListener("input", () => { const p = name.selectionStart; name.value = name.value.toUpperCase().replace(/[^A-Z0-9_]/g, "_"); name.setSelectionRange(p, p); });
    const val = h("input", { class: "inp mono", type: "password", placeholder: "Value", autocomplete: "new-password", "aria-label": "Secret value" });
    const f = h("form", {}, h("div", { class: "row2" }, field("Name", name), field("Value", val)), h("div", { class: "actions" }, h("button", { type: "submit", class: "btn btn--pri", html: icon("plus") }, "Add secret")));
    f.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(name.value)) { name.focus(); return toast({ title: "Use a name like STRIPE_API_KEY", ic: "alert" }); }
      if (!val.value) { val.focus(); return; }
      try { await state.t.rpc("secrets.set", { name: name.value, value: val.value }); val.value = ""; toast({ title: `${name.value} saved on your VM`, body: "Encrypted at rest in /workspace/secrets." }); renderTab("keys"); } catch (err) { toast({ title: "Save failed", body: err.message, ic: "alert" }); }
    });
    return [...panelHead("Keys & secrets", "API keys for tools, MCP servers and BYOK models. Values go straight to your VM over the tunnel and are encrypted there. Albireo never stores them, and this page only ever sees the last 4 characters."), ul, h("h4", { style: "margin:0 0 10px;font-size:14px;font-weight:500" }, "Add a secret"), f];
  },
  async channels() {
    const list = await state.t.rpc("channels.list");
    const META = { web: ["Web chat", "message", "This app. Always on."], telegram: ["Telegram", "send", "Message your agent from any Telegram client."], slack: ["Slack", "message", "Post digests and talk to the agent in a channel."], discord: ["Discord", "message", "Run the agent in your server."] };
    const ul = h("ul", { class: "list" });
    list.forEach((c) => {
      const [label, ic, d] = META[c.kind] || [c.kind, "message", ""];
      const act = c.kind === "web" ? h("span", { class: "badge badge--free" }, "on") : c.connected ? h("span", { class: "badge badge--free" }, "connected") : h("button", { type: "button", class: "btn btn--sm", onclick: () => connectChannel(c.kind, label) }, "Connect");
      ul.append(h("li", {}, h("span", { class: "ic", html: icon(ic) }), h("span", { class: "t" }, h("b", {}, label), h("em", {}, c.connected && c.account ? c.account : d)), act));
    });
    return [...panelHead("Channels", "Where your agent can reach you. Tokens are saved as secrets on your VM."), ul];
  },
  async crons() {
    await loadCrons();
    const ul = h("ul", { class: "list" });
    if (!state.crons.length) ul.append(h("li", { class: "list__empty" }, "No crons yet."));
    state.crons.forEach((c) => {
      const run = h("button", { type: "button", class: "icon-btn", "aria-label": `Run ${c.name} now`, title: "Run now", html: icon("play") });
      run.addEventListener("click", async () => { try { await state.t.rpc("crons.run", { id: c.id }); toast({ title: `Running ${c.name}`, ic: "play" }); } catch (e) { toast({ title: "Run failed", body: e.message, ic: "alert" }); } });
      const edit = h("button", { type: "button", class: "icon-btn", "aria-label": `Edit ${c.name}`, title: "Edit", html: icon("edit") });
      edit.addEventListener("click", () => openCronEditor(c));
      const del = h("button", { type: "button", class: "icon-btn", "aria-label": `Delete ${c.name}`, title: "Delete", html: icon("trash") });
      del.addEventListener("click", async () => { if (!(await confirmDialog({ title: "Delete cron?", body: `“${c.name}” stops running.`, confirm: "Delete", danger: true }))) return; try { await state.t.rpc("crons.delete", { id: c.id }); toast({ title: "Cron deleted", ic: "trash" }); renderTab("crons"); loadCrons(); } catch (e) { toast({ title: "Delete failed", body: e.message, ic: "alert" }); } });
      const last = c.lastRun ? ` · last ${relTime(c.lastRun.at)}${relTime(c.lastRun.at) === "now" ? "" : " ago"}${c.lastRun.status === "error" ? " (failed)" : ""}` : "";
      ul.append(h("li", {}, h("span", { class: "ic", html: icon("clock") }), h("span", { class: "t" }, h("b", {}, c.name), h("em", {}, `${cronHuman(c.schedule) || c.schedule} · ${shortModel(c.model)}${c.channel ? " → " + c.channel : ""}${last}`)), run, edit, del));
    });
    const add = h("button", { type: "button", class: "btn btn--pri", html: icon("plus") }, "New cron");
    add.addEventListener("click", () => openCronEditor({}));
    return [...panelHead("Crons", "Scheduled runs on your VM. They keep going when your laptop is closed."), ul, h("div", { class: "actions" }, add)];
  },
  async usage() {
    const u = (state.usage = await state.t.api("/usage")); renderUsage();
    const left = Math.max(0, u.allowance.limitUsd - u.allowance.usedUsd);
    const resets = new Date(u.period.end).toLocaleDateString(undefined, { month: "long", day: "numeric" });
    const meter = (title, v, pct, cls, note) => h("div", { class: "meter" }, h("div", { class: "meter__top" }, h("b", {}, title), h("span", { class: "meter__v", html: v })), pct != null ? h("div", { class: `meter__bar ${cls || ""}`, role: "progressbar", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.round(pct), "aria-label": title }, h("span", { style: `width:${clamp(pct, 0, 100)}%` })) : null, note ? h("p", {}, note) : null);
    return [...panelHead("Usage", `This billing period resets on ${resets}.`),
      meter("mira", `<strong>Unlimited</strong> · ${u.mira.requests.toLocaleString()} requests`, 100, "meter__bar--ok", "Included with Orbit. Fair use: 15 requests/min, 3 parallel sub-agents."),
      meter("Higher tiers allowance", `<strong>${fmtUsd(left)}</strong> left of ${fmtUsd(u.allowance.limitUsd, 0)}`, (left / u.allowance.limitUsd) * 100, "", "altair, vega, deneb, rigel, sirius and Constellations. When it runs out, runs use credits, then stop. No surprise overage."),
      meter("Credits", `<strong>${fmtUsd(u.credits.balanceUsd)}</strong>`, null, "", "Prepaid. Used after the allowance."),
      h("div", { class: "row2" },
        meter("Exa searches", `<strong>${u.exa.searches}</strong> / ${u.exa.searchLimit.toLocaleString()}`, (u.exa.searches / u.exa.searchLimit) * 100, "meter__bar--side"),
        meter("Exa page crawls", `<strong>${u.exa.crawls}</strong> / ${u.exa.crawlLimit.toLocaleString()}`, (u.exa.crawls / u.exa.crawlLimit) * 100, "meter__bar--side"))];
  },
  async vm() {
    try { state.vm = await state.t.api("/vm"); } catch {}
    const vm = state.vm || {};
    const up = vm.connected && state.conn === "online";
    const act = (action, label, ic, body, danger) => {
      const b = h("button", { type: "button", class: `btn${danger ? " btn--danger" : ""}`, html: icon(ic) }, label);
      b.addEventListener("click", async () => {
        if (!(await confirmDialog({ title: `${label}?`, body, confirm: label, danger }))) return;
        try { await state.t.api("/vm/actions", { method: "POST", body: { action } }); toast({ title: `${label}: requested`, body: action === "export" ? "You'll get a download link when the archive is ready." : action === "snapshot" ? "Encrypted snapshot is being written." : "Your VM will reconnect on its own.", ic }); setTimeout(() => selectTab("vm", true), 800); }
        catch (e) { toast({ title: `${label} failed`, body: e.message, ic: "alert" }); }
      });
      return b;
    };
    const del = h("button", { type: "button", class: "btn btn--danger btn--pri", html: icon("trash") }, "Delete VM");
    del.addEventListener("click", async () => {
      if (!(await confirmDialog({ title: "Delete your VM?", body: "This wipes the VM and everything in /workspace: chats, memory, files, secrets and crons. Export first if you want to keep them. Your subscription stays active.", confirm: "Delete forever", danger: true, typeToConfirm: vm.hostname || "delete" }))) return;
      try { await state.t.api("/vm", { method: "DELETE" }); toast({ title: "VM deleted", ic: "trash" }); settingsDlg.close(); } catch (e) { toast({ title: "Delete failed", body: e.message, ic: "alert" }); }
    });
    const live = state.vmLive || {};
    return [...panelHead("VM", "Your dedicated machine. Chats, memory and keys live here, not on Albireo's servers."),
      h("dl", { class: "specs" },
        h("div", {}, h("dt", {}, "status"), h("dd", {}, h("span", { class: `st ${up ? "st--ok" : "st--err"}`, style: "display:inline-block;margin-right:7px" }), up ? "Running" : vm.status === "stopped" ? "Stopped" : vm.status || "Offline")),
        h("div", {}, h("dt", {}, "hostname"), h("dd", { class: "mono", style: "font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis", title: vm.hostname }, vm.hostname || "—")),
        h("div", {}, h("dt", {}, "region"), h("dd", {}, { eu: "EU · Falkenstein", us: "US · Ashburn" }[vm.region] || vm.region || "—")),
        h("div", {}, h("dt", {}, "compute"), h("dd", {}, vm.specs ? `${vm.specs.vcpu} vCPU · ${vm.specs.ramGb} GB` : "—")),
        h("div", {}, h("dt", {}, "disk"), h("dd", {}, vm.specs ? `${vm.specs.diskGb} GB encrypted` : "—")),
        h("div", {}, h("dt", {}, "load"), h("dd", {}, live.cpu != null ? `${live.cpu}% · ${(live.ramMb / 1024).toFixed(1)} GB` : "—"))),
      h("div", { class: "actions" },
        act("restart", "Restart", "refresh", "Restarts the VM and harness. Running tasks stop; crons resume after boot (~30s)."),
        act("snapshot", "Snapshot", "snapshot", "Takes an encrypted snapshot of the whole disk. Safe while running."),
        act("export", "Export /workspace", "download", "Builds a tar.gz of /workspace (files, memory, skills, crons) you can take to any machine."),
        vm.status === "stopped" ? act("start", "Start", "power", "Boots the VM.") : act("stop", "Stop", "power", "Stops the VM. Crons and channels pause until you start it again.")),
      h("div", { class: "danger-zone" }, h("h4", {}, "Delete VM"), h("p", {}, "Wipes the machine and /workspace. This can't be undone."), del)];
  },
};
async function connectChannel(kind, label) {
  const res = await showDialog((done) => {
    const fields = { telegram: [["token", "Bot token", "From @BotFather, like 123456:ABC-…"]], slack: [["token", "Bot token", "xoxb-…"], ["channel", "Channel", "#agent"]], discord: [["token", "Bot token", ""], ["channel", "Channel ID", ""]] }[kind] || [];
    const inputs = fields.map(([k, l, ph]) => [k, h("input", { class: "inp mono", placeholder: ph, type: k === "token" ? "password" : "text", autocomplete: "off", "aria-label": l }), l]);
    const f = h("form", { class: "dlg", style: "padding:0" }, h("h2", { id: "dlg-h" }, `Connect ${label}`), h("p", {}, "The token is saved as a secret on your VM, then the harness starts listening."),
      ...inputs.map(([, el, l]) => h("div", { class: "field", style: "margin:0" }, h("label", {}, l), el)),
      h("div", { class: "actions" }, h("button", { type: "button", class: "btn", onclick: () => done(null) }, "Cancel"), h("button", { type: "submit", class: "btn btn--pri" }, "Connect")));
    f.addEventListener("submit", (e) => { e.preventDefault(); const cfg = Object.fromEntries(inputs.map(([k, el]) => [k, el.value.trim()])); if (!cfg.token) return inputs[0][1].focus(); done(cfg); });
    return f;
  });
  if (!res) return;
  try { await state.t.rpc("channels.connect", { kind, config: res }); toast({ title: `${label} connected` }); } catch (e) { toast({ title: "Connect failed", body: e.message, ic: "alert" }); }
  if (settingsDlg.open) renderTab("channels");
}

/* ============================================================ chrome: sidebar, theme, keys */
function closeDrawer() { app.classList.remove("is-drawer"); $(".scrim").hidden = true; }
document.addEventListener("click", (e) => {
  const a = e.target.closest("[data-action]"); if (!a) return;
  const act = a.dataset.action;
  if (act === "toggle-sidebar") { const c = !app.classList.contains("is-collapsed"); app.classList.toggle("is-collapsed", c); store.set("orbit.sidebar", c ? "collapsed" : "open"); $$('[data-action="toggle-sidebar"]').forEach((b) => b.setAttribute("aria-expanded", String(!c))); if (!c) $(".new-thread").focus(); }
  else if (act === "open-drawer") { app.classList.add("is-drawer"); $(".scrim").hidden = false; setTimeout(() => $(".new-thread").focus(), 50); }
  else if (act === "close-drawer") closeDrawer();
  else if (act === "new-thread") newThread();
  else if (act === "new-cron") openCronEditor({});
  else if (act === "open-settings") openSettings(a.dataset.tab || "general");
  else if (act === "close-modal") a.closest("dialog").close();
  else if (act === "toggle-theme") setTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light");
  else if (act === "open-models") openModels();
  else if (act === "attach") fileInput.click();
  else if (act === "jump") { autoScroll(true); }
  else if (act === "reconnect") state.t.reconnectNow();
  else if (act === "stop") stop();
});
function setTheme(t) {
  document.documentElement.dataset.theme = t; store.set("orbit.theme", t);
  try { localStorage.setItem("orbit.theme", t); } catch {}
  const b = $("[data-theme-btn]");
  b.innerHTML = icon(t === "light" ? "moon" : "sun");
  b.setAttribute("aria-label", `Switch to ${t === "light" ? "dark" : "light"} theme`);
}
document.addEventListener("keydown", (e) => {
  const mod = isMac ? e.metaKey : e.ctrlKey;
  if (mod && e.key.toLowerCase() === "k") { e.preventDefault(); newThread(); }
  else if (mod && e.key === "/") { e.preventDefault(); input.focus(); }
  else if (mod && e.key === ".") { e.preventDefault(); openModels(); }
  else if (e.key === "Escape" && app.classList.contains("is-drawer")) closeDrawer();
});
function greeting() { const hr = new Date().getHours(); return hr < 5 ? "Working late." : hr < 12 ? "Good morning." : hr < 18 ? "Good afternoon." : "Good evening."; }

/* ============================================================ boot */
async function boot() {
  hydrateIcons();
  $$("[data-mod]").forEach((el) => (el.textContent = isMac ? "⌘" : "Ctrl+"));
  setTheme(document.documentElement.dataset.theme === "light" ? "light" : "dark");
  if (store.get("orbit.sidebar") === "collapsed" && innerWidth > 860) { app.classList.add("is-collapsed"); $$('[data-action="toggle-sidebar"]').forEach((b) => b.setAttribute("aria-expanded", "false")); }
  $("[data-greeting]").textContent = greeting();
  setModel(state.model, false);
  const params = new URLSearchParams(location.search);
  const dev = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|)$/.test(location.hostname) || location.hostname.endsWith(".local");
  let vm = null, mock = params.get("mock") === "1";
  if (!mock) {
    const real = new RealTransport();
    try { vm = await real.api("/vm"); state.t = real; }
    catch (e) {
      if (dev) mock = true;
      else if (e.status === 404) return showNoVm(real);
      else if (e.status === 401 || e.status === 403) { location.href = "signin.html?next=" + encodeURIComponent(location.pathname + location.search); return; }
      else { state.t = real; }
    }
  }
  if (mock) { state.t = new MockTransport(); state.mock = true; window.orbitMock = { offline: () => state.t.setOffline(true), online: () => state.t.setOffline(false), transport: state.t }; vm = await state.t.api("/vm"); }
  state.vm = vm;
  state.t.on(onFrame);
  renderHarnessBadge(); updateVmPill();
  await loadModels();
  setModel(state.model, false);
  loadUsage();
  state.t.connect();
  loadDraft();
  if (!params.get("t")) input.focus({ preventScroll: true });
}
function showNoVm(real) {
  state.t = real;
  $("[data-greeting]").textContent = "Launch your Orbit VM.";
  $(".hello__sub").textContent = "Pick a harness and a region. It boots in about 30 seconds.";
  setConn("offline"); $("[data-banner]").hidden = true;
  const harness = h("select", { class: "sel", "aria-label": "Harness" }, ...Object.entries(HARNESS).map(([k, v]) => h("option", { value: k }, v.name)));
  const region = h("select", { class: "sel", "aria-label": "Region" }, h("option", { value: "eu" }, "EU · Falkenstein"), h("option", { value: "us" }, "US · Ashburn"));
  const go = h("button", { type: "button", class: "btn btn--pri" }, "Launch my VM");
  go.addEventListener("click", async () => {
    go.disabled = true; go.textContent = "Provisioning…";
    try { await real.api("/vm", { method: "POST", body: { harness: harness.value, region: region.value } }); for (let i = 0; i < 60; i++) { await sleep(2000); const vm = await real.api("/vm").catch(() => null); if (vm?.status === "running") return location.reload(); } }
    catch (e) { toast({ title: "Couldn't launch", body: e.message, ic: "alert" }); go.disabled = false; go.textContent = "Launch my VM"; }
  });
  $("[data-dock]").hidden = true;
  $("[data-hello]").append(h("div", { class: "row2", style: "width:min(440px,100%);margin-top:8px" }, harness, region), h("div", { class: "actions", style: "margin-top:14px" }, go));
}
boot();
})();
