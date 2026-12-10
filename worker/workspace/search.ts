// Workspace Chat Mode web tools: `web_search` and `web_fetch`. Backends in priority order:
// Exa (user `exa` key or env.EXA_API_KEY) → Brave (env.BRAVE_API_KEY) → zero-key DuckDuckGo HTML with
// a Wikipedia OpenSearch fallback. `web_fetch` reads one public page behind an SSRF guard. Everything
// takes an injected `fetch`, so it is unit-tested without the network.
import { buildLlmRequest, callLlm, type FetchLike, type ToolDef } from "./fusion";

export type WebSearchMode = "auto" | "always" | "off";
export const WEB_SEARCH_MODES = new Set<WebSearchMode>(["auto", "always", "off"]);
export function asWebSearch(v: unknown, fallback: WebSearchMode = "auto"): WebSearchMode {
  const s = String(v || "").toLowerCase();
  return WEB_SEARCH_MODES.has(s as WebSearchMode) ? (s as WebSearchMode) : fallback;
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  domain: string;
}

export interface SourceRef {
  title: string;
  url: string;
  domain: string;
}

export interface FetchedPage {
  url: string;
  title: string;
  domain: string;
  text: string;
  truncated: boolean;
}

export type SearchBackend = "openrouter" | "exa" | "brave" | "duckduckgo" | "wikipedia";

export interface SearchClient {
  readonly backend: SearchBackend;
  search(query: string, maxResults?: number): Promise<{ results: SearchResult[]; backend: SearchBackend }>;
  fetchPage(url: string): Promise<FetchedPage>;
}

export const FETCH_TIMEOUT_MS = 10_000;
export const PAGE_TEXT_CAP = 12_000;
export const MAX_RESULTS = 8;
const UA = "Mozilla/5.0 (compatible; AlbireoChat/1.0; +https://albireo.dev)";

/* ---------- Tool schemas (module constants → byte-stable for prompt caching) ---------- */

export const WEB_TOOLS: ToolDef[] = [
  {
    type: "function",
    function: {
      name: "web_search",
      description: "Search the web. Use for current events, recent facts, prices, documentation, or anything you are unsure about. Returns titles, URLs and snippets.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "A concise search query" },
          max_results: { type: "integer", description: "Number of results (1-8, default 5)" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_fetch",
      description: "Fetch a public web page and return its readable text (capped). Use to read a specific result or a URL the user gave.",
      parameters: {
        type: "object",
        properties: { url: { type: "string", description: "Absolute http(s) URL" } },
        required: ["url"],
      },
    },
  },
];

/* ---------- SSRF guard ---------- */

export class UnsafeUrlError extends Error {}

function ipv4Parts(host: string): number[] | null {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return null;
  const p = host.split(".").map(Number);
  return p.every((n) => n >= 0 && n <= 255) ? p : null;
}

function privateIpv4(p: number[]): boolean {
  const [a, b] = p;
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** Throws UnsafeUrlError unless `raw` is an http(s) URL to a public host. Returns the parsed URL. */
export function assertPublicUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(String(raw || "").trim());
  } catch {
    throw new UnsafeUrlError("Invalid URL.");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new UnsafeUrlError(`Blocked scheme ${u.protocol}`);
  if (u.username || u.password) throw new UnsafeUrlError("URLs with credentials are not allowed.");
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) throw new UnsafeUrlError("Missing host.");
  if (
    host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") ||
    host.endsWith(".lan") || host.endsWith(".home.arpa") || host === "metadata" || host === "metadata.google.internal"
  ) throw new UnsafeUrlError(`Blocked host ${host}`);
  const v4 = ipv4Parts(host);
  if (v4 && privateIpv4(v4)) throw new UnsafeUrlError(`Blocked private address ${host}`);
  // Integer / hex / octal IPv4 spellings (http://2130706433/, http://0x7f.1/) are never legitimate here.
  if (!v4 && /^(0x[0-9a-f]+|\d+)(\.(0x[0-9a-f]+|\d+))*$/i.test(host)) throw new UnsafeUrlError(`Blocked numeric host ${host}`);
  if (host.startsWith("[")) {
    const h6 = host.slice(1, -1);
    const mapped = h6.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
    if (
      h6 === "::" || h6 === "::1" || /^f[cd]/i.test(h6) || /^fe[89ab]/i.test(h6) || /^::ffff:/i.test(h6) && (!mapped || privateIpv4(ipv4Parts(mapped[1]) || [0])) ||
      /^ff/i.test(h6) || /^64:ff9b:/i.test(h6)
    ) throw new UnsafeUrlError(`Blocked private address ${host}`);
  }
  return u;
}

/* ---------- Text helpers ---------- */

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", copy: "©", reg: "®", middot: "·" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

const stripTags = (s: string) => decodeEntities(s.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();

export function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** Readable text from HTML: drops scripts, styles, nav chrome and tags; keeps paragraph breaks. */
export function htmlToText(html: string, cap = PAGE_TEXT_CAP): { title: string; text: string; truncated: boolean } {
  const title = stripTags((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "");
  let body = (html.match(/<body[^>]*>([\s\S]*)<\/body>/i) || [])[1] ?? html;
  const main = body.match(/<(main|article)[^>]*>([\s\S]*?)<\/\1>/i);
  if (main && main[2].length > 500) body = main[2];
  const text = decodeEntities(
    body
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|noscript|svg|template|iframe|canvas|nav|footer|header|form|aside)[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|section|article|li|tr|h[1-6]|pre|blockquote|table|ul|ol)>/gi, "\n")
      .replace(/<li[^>]*>/gi, "\n• ")
      .replace(/<h([1-6])[^>]*>/gi, "\n\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const truncated = text.length > cap;
  return { title, text: truncated ? `${text.slice(0, cap).trimEnd()}…` : text, truncated };
}

/* ---------- Fetch with timeout ---------- */

async function timedFetch(f: FetchLike, url: string, init: RequestInit = {}, ms = FETCH_TIMEOUT_MS): Promise<Response> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    return await f(url, { ...init, signal: ac.signal });
  } finally {
    clearTimeout(t);
  }
}

const clampMax = (n: unknown) => Math.min(MAX_RESULTS, Math.max(1, Math.round(Number(n) || 5)));

function uniq(results: SearchResult[], max: number): SearchResult[] {
  const seen = new Set<string>();
  const out: SearchResult[] = [];
  for (const r of results) {
    if (!r.url || seen.has(r.url)) continue;
    seen.add(r.url);
    out.push({ ...r, title: r.title.slice(0, 200), snippet: r.snippet.slice(0, 400), domain: r.domain || domainOf(r.url) });
    if (out.length >= max) break;
  }
  return out;
}

/* ---------- Backends ---------- */

export async function exaSearch(f: FetchLike, key: string, query: string, max: number): Promise<SearchResult[]> {
  const res = await timedFetch(f, "https://api.exa.ai/search", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key },
    body: JSON.stringify({ query, numResults: max, type: "auto", contents: { text: { maxCharacters: 400 }, highlights: { numSentences: 2, highlightsPerUrl: 1 } } }),
  });
  if (!res.ok) throw new Error(`Exa search failed (${res.status})`);
  const j = (await res.json()) as { results?: Array<{ title?: string; url?: string; text?: string; highlights?: string[] }> };
  return (j.results || []).map((r) => ({
    title: String(r.title || r.url || ""),
    url: String(r.url || ""),
    snippet: String(r.highlights?.[0] || r.text || "").replace(/\s+/g, " ").trim(),
    domain: domainOf(String(r.url || "")),
  }));
}

export async function braveSearch(f: FetchLike, key: string, query: string, max: number): Promise<SearchResult[]> {
  const res = await timedFetch(f, `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${max}`, {
    headers: { accept: "application/json", "x-subscription-token": key },
  });
  if (!res.ok) throw new Error(`Brave search failed (${res.status})`);
  const j = (await res.json()) as { web?: { results?: Array<{ title?: string; url?: string; description?: string }> } };
  return (j.web?.results || []).map((r) => ({ title: stripTags(String(r.title || "")), url: String(r.url || ""), snippet: stripTags(String(r.description || "")), domain: domainOf(String(r.url || "")) }));
}

/** Resolves DuckDuckGo's `/l/?uddg=` redirect links to the target URL; drops ads. */
export function decodeDdgHref(href: string): string | null {
  let h = decodeEntities(href.trim());
  if (h.startsWith("//")) h = `https:${h}`;
  try {
    const u = new URL(h, "https://duckduckgo.com");
    if (u.hostname.endsWith("duckduckgo.com")) {
      if (u.pathname.startsWith("/y.js")) return null; // ad click-through
      const target = u.searchParams.get("uddg");
      if (!target) return null;
      const t = new URL(target);
      return t.protocol === "http:" || t.protocol === "https:" ? t.toString() : null;
    }
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

export function parseDuckDuckGoHtml(html: string, max = MAX_RESULTS): SearchResult[] {
  const out: SearchResult[] = [];
  // Each organic result: <a class="result__a" href="…">Title</a> … <a class="result__snippet" …>Snippet</a>
  const blocks = html.split(/<div[^>]+class="[^"]*\bresult\b[^"]*"/i).slice(1);
  for (const b of blocks) {
    if (/result--ad\b/i.test(b.slice(0, 200))) continue;
    const a = b.match(/<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i) || b.match(/<a[^>]+href="([^"]+)"[^>]*class="[^"]*result__a[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
    if (!a) continue;
    const url = decodeDdgHref(a[1]);
    if (!url) continue;
    const sn = b.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(a|td|div|span)>/i);
    out.push({ title: stripTags(a[2]), url, snippet: sn ? stripTags(sn[1]) : "", domain: domainOf(url) });
    if (out.length >= max) break;
  }
  if (out.length) return out;
  // Lite layout: <a rel="nofollow" href="…" class='result-link'>Title</a> … <td class='result-snippet'>…</td>
  const re = /<a[^>]+href="([^"]+)"[^>]*class=['"]result-link['"][^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>)?/gi;
  for (const m of html.matchAll(re)) {
    const url = decodeDdgHref(m[1]);
    if (!url) continue;
    out.push({ title: stripTags(m[2]), url, snippet: stripTags(m[3] || ""), domain: domainOf(url) });
    if (out.length >= max) break;
  }
  return out;
}

export async function duckDuckGoSearch(f: FetchLike, query: string, max: number): Promise<SearchResult[]> {
  const res = await timedFetch(f, `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
    headers: { "user-agent": UA, accept: "text/html", "accept-language": "en-US,en;q=0.8" },
  });
  if (!res.ok) throw new Error(`DuckDuckGo search failed (${res.status})`);
  return parseDuckDuckGoHtml(await res.text(), max);
}

export async function wikipediaSearch(f: FetchLike, query: string, max: number): Promise<SearchResult[]> {
  const res = await timedFetch(f, `https://en.wikipedia.org/w/api.php?action=opensearch&format=json&namespace=0&limit=${max}&search=${encodeURIComponent(query)}`, {
    headers: { "user-agent": UA, accept: "application/json" },
  });
  if (!res.ok) throw new Error(`Wikipedia search failed (${res.status})`);
  const j = (await res.json()) as [string, string[], string[], string[]];
  const titles = Array.isArray(j?.[1]) ? j[1] : [];
  return titles.map((t, i) => ({ title: `${t} — Wikipedia`, url: String(j[3]?.[i] || ""), snippet: String(j[2]?.[i] || ""), domain: "en.wikipedia.org" }));
}

/**
 * Runs OpenRouter's built-in web search plugin (`plugins: [{ id: "web" }]`) through our Fusion
 * request builder on the pair's Sidekick model, returning structured citations + snippets.
 */
export async function openRouterWebSearch(
  f: FetchLike,
  apiKey: string,
  model: string,
  query: string,
  max: number,
  referer?: string,
): Promise<SearchResult[]> {
  const plan = buildLlmRequest({
    role: "sidekick",
    model,
    requestedEffort: "low",
    system: "You are a web search assistant. Search the web for the user's query and return a concise, factual summary with inline citations. Do not invent URLs.",
    tools: [],
    messages: [{ role: "user", content: query }],
    stream: false,
    webPlugin: { maxResults: max },
  });
  delete plan.body.tools;
  delete plan.body.tool_choice;
  delete plan.body.parallel_tool_calls;
  plan.body.max_tokens = 1024;
  const res = await callLlm(f, apiKey, plan, () => undefined, { referer, title: "Albireo Fusion Web Search" });
  if (!res.ok) throw new Error(res.error || `OpenRouter web search failed (${res.status})`);
  const out: SearchResult[] = [];
  for (const a of res.annotations || []) {
    out.push({
      title: a.title || a.domain || a.url,
      url: a.url,
      snippet: (a.content || res.text || "").trim().slice(0, 400),
      domain: a.domain || domainOf(a.url),
    });
  }
  if (!out.length && res.text.trim()) {
    const mdLinks = [...res.text.matchAll(/\[([^\]]{1,120})\]\((https?:\/\/[^\s)]+)\)/g)];
    for (const m of mdLinks) {
      out.push({ title: m[1].trim(), url: m[2].trim(), snippet: res.text.trim().slice(0, 320), domain: domainOf(m[2].trim()) });
    }
  }
  return uniq(out, max);
}

/* ---------- Client ---------- */

export interface SearchClientOptions {
  fetch?: FetchLike;
  openRouterKey?: string | null;
  openRouterModel?: string | null;
  referer?: string;
  exaKey?: string | null;
  braveKey?: string | null;
}

export function createSearchClient(o: SearchClientOptions = {}): SearchClient {
  const f: FetchLike = o.fetch || ((u, i) => fetch(u, i));
  const orModel = o.openRouterModel || "thinkingmachines/inkling-2-mini";
  const backend: SearchBackend = o.openRouterKey ? "openrouter" : o.exaKey ? "exa" : o.braveKey ? "brave" : "duckduckgo";
  return {
    backend,
    async search(query, maxResults) {
      const q = String(query || "").trim().slice(0, 400);
      if (!q) return { results: [], backend };
      const max = clampMax(maxResults);
      const chain: Array<[SearchBackend, () => Promise<SearchResult[]>]> = [];
      if (o.openRouterKey) chain.push(["openrouter", () => openRouterWebSearch(f, o.openRouterKey!, orModel, q, max, o.referer)]);
      if (o.exaKey) chain.push(["exa", () => exaSearch(f, o.exaKey!, q, max)]);
      if (o.braveKey) chain.push(["brave", () => braveSearch(f, o.braveKey!, q, max)]);
      chain.push(["duckduckgo", () => duckDuckGoSearch(f, q, max)]);
      chain.push(["wikipedia", () => wikipediaSearch(f, q, max)]);
      let lastErr: unknown = null;
      for (const [name, run] of chain) {
        try {
          const results = uniq(await run(), max);
          if (results.length) return { results, backend: name };
        } catch (e) {
          lastErr = e;
        }
      }
      if (lastErr) throw lastErr instanceof Error ? lastErr : new Error("Search failed.");
      return { results: [], backend };
    },
    async fetchPage(raw) {
      let u = assertPublicUrl(raw);
      // Follow redirects by hand so every hop passes the guard.
      for (let hop = 0; hop < 4; hop++) {
        const res = await timedFetch(f, u.toString(), { redirect: "manual", headers: { "user-agent": UA, accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5" } });
        if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
          u = assertPublicUrl(new URL(res.headers.get("location")!, u).toString());
          continue;
        }
        if (!res.ok) throw new Error(`Fetch failed (${res.status})`);
        const ct = (res.headers.get("content-type") || "").toLowerCase();
        if (ct && !/text\/|json|xml|javascript/.test(ct)) throw new Error(`Unsupported content type ${ct.split(";")[0]}`);
        const raw = (await res.text()).slice(0, 2_000_000);
        const page = ct.includes("html") || /^\s*</.test(raw) ? htmlToText(raw) : { title: "", text: raw.length > PAGE_TEXT_CAP ? `${raw.slice(0, PAGE_TEXT_CAP)}…` : raw, truncated: raw.length > PAGE_TEXT_CAP };
        return { url: u.toString(), title: page.title || domainOf(u.toString()), domain: domainOf(u.toString()), text: page.text, truncated: page.truncated };
      }
      throw new Error("Too many redirects.");
    },
  };
}

/** Compact model-facing rendering of results (numbered, one line each plus snippet). */
export function renderResults(query: string, results: SearchResult[]): string {
  if (!results.length) return `No results for "${query}".`;
  return [`Results for "${query}":`, ...results.map((r, i) => `[${i + 1}] ${r.title}\n${r.url}\n${r.snippet}`)].join("\n\n");
}

export function toSourceRefs(results: Array<{ title: string; url: string; domain?: string }>): SourceRef[] {
  return results.map((r) => ({ title: r.title, url: r.url, domain: r.domain || domainOf(r.url) }));
}
