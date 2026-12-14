// SandboxRuntime: one interface over the places a Workspace session can run.
//   - VirtualSandbox: the instant D1-backed file sandbox (zero setup; no shell), with overlay worktrees.
//   - E2BSandbox:     Firecracker microVMs (create / resume / pause, envd process + file APIs).
//   - DaytonaSandbox: stateful Daytona sandboxes (toolbox process + file APIs).
//   - OrbitSandbox:   the user's Orbit VM (orbitd `shell.exec` RPC through ORBIT_TUNNEL) or a saved `vm_url`.
// VM runtimes share ShellSandbox, which implements files, search, git and worktrees on top of `exec`.
// Secrets (GitHub token, provider keys) never enter a VM: git pushes and PRs go through the host.

export type RuntimeKind = "virtual" | "e2b" | "daytona" | "orbit";

export interface RuntimeCapabilities {
  shell: boolean;
  git: boolean;
  worktrees: boolean;
  preview: "port" | "srcdoc";
  persistent: boolean;
  pause: boolean;
}

export interface RuntimeInfo {
  kind: RuntimeKind;
  label: string;
  capabilities: RuntimeCapabilities;
  sandboxId: string | null;
  /** Set when a configured VM could not start and the session fell back to the virtual sandbox. */
  fallbackFrom?: RuntimeKind;
  note?: string;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  worktree?: string | null;
  /** Aborts the underlying request promptly (per-run Stop). Timeout still applies as the outer bound. */
  signal?: AbortSignal;
}

export interface ScopeOpts {
  worktree?: string | null;
}

export interface ChangedFile {
  path: string;
  /** null when the file was deleted. */
  content: string | null;
  /** '' when the file is new. */
  originalContent: string;
}

export interface MergeResult {
  ok: boolean;
  conflicts: string[];
  changedFiles: string[];
}

export interface SandboxRuntime {
  readonly kind: RuntimeKind;
  readonly label: string;
  readonly capabilities: RuntimeCapabilities;
  info(): RuntimeInfo;
  /** Create or resume the underlying sandbox; idempotent. */
  ensure(): Promise<void>;
  exec(command: string, opts?: ExecOptions): Promise<ExecResult>;
  readFile(path: string, opts?: ScopeOpts & { startLine?: number; endLine?: number }): Promise<{ content: string; totalLines: number } | null>;
  writeFile(path: string, content: string, opts?: ScopeOpts): Promise<{ created: boolean; before: string }>;
  deleteFile(path: string, opts?: ScopeOpts): Promise<{ deleted: boolean; before: string }>;
  listFiles(opts?: ScopeOpts & { glob?: string; limit?: number }): Promise<string[]>;
  search(query: string, opts?: ScopeOpts & { glob?: string; regex?: boolean; limit?: number }): Promise<string[]>;
  gitStatus(opts?: ScopeOpts): Promise<Array<{ path: string; status: string }>>;
  gitDiff(opts?: ScopeOpts & { path?: string }): Promise<string>;
  changedFiles(opts?: ScopeOpts): Promise<ChangedFile[]>;
  revertFile(path: string): Promise<boolean>;
  createWorktree(name: string): Promise<{ worktree: string; branch: string }>;
  mergeWorktree(name: string, message?: string): Promise<MergeResult>;
  removeWorktree(name: string): Promise<void>;
  previewUrl(port?: number): Promise<string | null>;
  pause(): Promise<void>;
}

/* ====================================================================================
 * Helpers
 * ==================================================================================== */

export function sanitizePath(raw: string): string | null {
  const clean = String(raw || "").trim().replace(/^\.\//, "").replace(/^\/+/, "").replace(/\\/g, "/");
  if (!clean || clean.length > 240 || clean.split("/").includes("..") || clean === ".git" || clean.startsWith(".git/")) return null;
  return clean;
}

/** Shell single-quote. */
export const sq = (s: string) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export function globToRegExp(glob: string): RegExp {
  let re = "";
  const g = glob.trim().replace(/^\.\//, "");
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        re += ".*";
        i++;
        if (g[i + 1] === "/") i++;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") {
      const end = g.indexOf("}", i);
      if (end > i) {
        re += `(${g.slice(i + 1, end).split(",").map((p) => p.replace(/[.+^$()|[\]\\]/g, "\\$&")).join("|")})`;
        i = end;
      } else re += "\\{";
    } else re += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  // A bare pattern without a slash matches at any depth (like rg -g).
  return new RegExp(g.includes("/") ? `^${re}$` : `(^|/)${re}$`);
}

export function diffStat(before: string, after: string): { added: number; removed: number } {
  const a = before ? before.split("\n") : [];
  const b = after ? after.split("\n") : [];
  const counts = new Map<string, number>();
  for (const l of a) counts.set(l, (counts.get(l) || 0) + 1);
  let common = 0;
  for (const l of b) {
    const n = counts.get(l) || 0;
    if (n > 0) {
      common++;
      counts.set(l, n - 1);
    }
  }
  return { added: Math.max(0, b.length - common), removed: Math.max(0, a.length - common) };
}

/** Minimal unified diff (LCS over lines; falls back to replace-all for very large files). */
export function unifiedDiff(path: string, before: string | null, after: string | null, context = 3): string {
  const a = before ? before.split("\n") : [];
  const b = after ? after.split("\n") : [];
  const ops: Array<{ t: " " | "-" | "+"; s: string }> = [];
  if (a.length * b.length > 4_000_000) {
    for (const s of a) ops.push({ t: "-", s });
    for (const s of b) ops.push({ t: "+", s });
  } else {
    const n = a.length;
    const m = b.length;
    const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) { ops.push({ t: " ", s: a[i] }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ t: "-", s: a[i] }); i++; }
      else { ops.push({ t: "+", s: b[j] }); j++; }
    }
    while (i < n) ops.push({ t: "-", s: a[i++] });
    while (j < m) ops.push({ t: "+", s: b[j++] });
  }
  if (!ops.some((o) => o.t !== " ")) return "";
  const header = [`diff --git a/${path} b/${path}`, before === null ? "new file mode 100644" : after === null ? "deleted file mode 100644" : "", `--- ${before === null ? "/dev/null" : `a/${path}`}`, `+++ ${after === null ? "/dev/null" : `b/${path}`}`].filter(Boolean);
  const out: string[] = [...header];
  // Hunks
  let idx = 0;
  let aLine = 1;
  let bLine = 1;
  const pos: Array<{ a: number; b: number }> = [];
  for (const o of ops) {
    pos.push({ a: aLine, b: bLine });
    if (o.t !== "+") aLine++;
    if (o.t !== "-") bLine++;
  }
  while (idx < ops.length) {
    while (idx < ops.length && ops[idx].t === " ") idx++;
    if (idx >= ops.length) break;
    const start = Math.max(0, idx - context);
    let end = idx;
    let lastChange = idx;
    while (end < ops.length && (ops[end].t !== " " || end - lastChange <= context * 2)) {
      if (ops[end].t !== " ") lastChange = end;
      end++;
    }
    end = Math.min(ops.length, lastChange + context + 1);
    const slice = ops.slice(start, end);
    const aCount = slice.filter((o) => o.t !== "+").length;
    const bCount = slice.filter((o) => o.t !== "-").length;
    out.push(`@@ -${pos[start].a},${aCount} +${pos[start].b},${bCount} @@`);
    for (const o of slice) out.push(`${o.t}${o.s}`);
    idx = end;
  }
  return out.join("\n");
}

export const NO_SHELL_MESSAGE =
  "Shell commands are not available on the Instant Sandbox. Connect E2B, Daytona or an Orbit VM in Environment to run commands, tests and git.";

const capsVirtual: RuntimeCapabilities = { shell: false, git: false, worktrees: true, preview: "srcdoc", persistent: true, pause: false };
const capsVm = (persistent: boolean, pause: boolean): RuntimeCapabilities => ({ shell: true, git: true, worktrees: true, preview: "port", persistent, pause });

/* ====================================================================================
 * Virtual sandbox (D1 files)
 * ==================================================================================== */

export interface VirtualFileStore {
  /** All rows, including tombstones (deleted originals kept so diffs and PRs can see the deletion). */
  load(): Promise<Array<{ path: string; content: string; originalContent: string; deleted?: boolean }>>;
  /** Insert (isNew) or update a file; updating also clears a tombstone. */
  put(path: string, content: string, originalContent: string, isNew: boolean): Promise<void>;
  /** Delete a file. `tombstone` keeps the row (for files that existed in the base) so the deletion stays visible. */
  remove(path: string, tombstone: boolean): Promise<void>;
}

export function d1FileStore(db: D1Database, taskId: string, now = () => new Date().toISOString()): VirtualFileStore {
  return {
    async load() {
      const r = await db.prepare(`SELECT path, content, originalContent, deleted FROM workspace_file WHERE taskId = ? ORDER BY path ASC`).bind(taskId).all();
      return (r.results as Array<{ path: string; content: string; originalContent: string; deleted: number }>).map((f) => ({ ...f, deleted: Boolean(f.deleted) }));
    },
    async put(path, content, originalContent, isNew) {
      const t = now();
      if (isNew) {
        await db.prepare(`INSERT INTO workspace_file (id, taskId, path, content, originalContent, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`)
          .bind(crypto.randomUUID(), taskId, path, content, originalContent, t).run();
      } else {
        await db.prepare(`UPDATE workspace_file SET content = ?, deleted = 0, updatedAt = ? WHERE taskId = ? AND path = ?`).bind(content, t, taskId, path).run();
      }
    },
    async remove(path, tombstone) {
      if (tombstone) {
        await db.prepare(`UPDATE workspace_file SET content = '', deleted = 1, updatedAt = ? WHERE taskId = ? AND path = ?`).bind(now(), taskId, path).run();
      } else {
        await db.prepare(`DELETE FROM workspace_file WHERE taskId = ? AND path = ?`).bind(taskId, path).run();
      }
    },
  };
}

export function memoryFileStore(files: Array<{ path: string; content: string; originalContent?: string }> = []): VirtualFileStore & { files: Map<string, { content: string; originalContent: string; deleted: boolean }> } {
  const map = new Map(files.map((f) => [f.path, { content: f.content, originalContent: f.originalContent ?? f.content, deleted: false }]));
  return {
    files: map,
    async load() {
      return [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([path, f]) => ({ path, ...f }));
    },
    async put(path, content, originalContent) {
      map.set(path, { content, originalContent, deleted: false });
    },
    async remove(path, tombstone) {
      const f = map.get(path);
      if (tombstone && f) map.set(path, { ...f, content: "", deleted: true });
      else map.delete(path);
    },
  };
}

interface Overlay {
  /** path → new content (null = deleted) */
  writes: Map<string, string | null>;
  /** path → main-tree content when the worktree first touched it (for conflict detection) */
  base: Map<string, string | null>;
}

export class VirtualSandbox implements SandboxRuntime {
  readonly kind = "virtual" as const;
  readonly label = "Instant Sandbox";
  readonly capabilities = capsVirtual;
  /** Main tree. `deleted` rows are tombstones for base files removed in this session. */
  private files: Map<string, { content: string; originalContent: string; deleted: boolean }> | null = null;
  private overlays = new Map<string, Overlay>();

  constructor(private readonly store: VirtualFileStore, private readonly extra: Partial<RuntimeInfo> = {}) {}

  info(): RuntimeInfo {
    return { kind: "virtual", label: this.label, capabilities: this.capabilities, sandboxId: null, ...this.extra };
  }

  async ensure() {
    if (!this.files) {
      const rows = await this.store.load();
      this.files = new Map(rows.map((r) => [r.path, { content: r.content, originalContent: r.originalContent, deleted: Boolean(r.deleted) }]));
    }
  }

  private async map() {
    await this.ensure();
    return this.files!;
  }

  private overlay(wt: string | null | undefined): Overlay | null {
    if (!wt) return null;
    const o = this.overlays.get(wt);
    if (!o) throw new Error(`Unknown worktree: ${wt}`);
    return o;
  }

  /** Live main-tree content of a path (null when absent or deleted). */
  private async mainContent(p: string): Promise<string | null> {
    const f = (await this.map()).get(p);
    return f && !f.deleted ? f.content : null;
  }

  private async view(wt?: string | null): Promise<Map<string, string>> {
    const main = await this.map();
    const out = new Map<string, string>();
    for (const [p, f] of main) if (!f.deleted) out.set(p, f.content);
    const o = this.overlay(wt);
    if (o) for (const [p, c] of o.writes) (c === null ? out.delete(p) : out.set(p, c));
    return out;
  }

  async exec(_command?: string, _opts?: ExecOptions): Promise<ExecResult> {
    return { exitCode: 127, stdout: "", stderr: NO_SHELL_MESSAGE, durationMs: 0, timedOut: false };
  }

  async readFile(path: string, opts: ScopeOpts & { startLine?: number; endLine?: number } = {}) {
    const p = sanitizePath(path);
    if (!p) return null;
    const v = await this.view(opts.worktree);
    const c = v.get(p);
    if (c === undefined) return null;
    return sliceLines(c, opts.startLine, opts.endLine);
  }

  async writeFile(path: string, content: string, opts: ScopeOpts = {}) {
    const p = sanitizePath(path);
    if (!p) throw new Error("Invalid file path");
    const o = this.overlay(opts.worktree);
    const main = await this.map();
    if (o) {
      const v = await this.view(opts.worktree);
      const before = v.get(p);
      if (!o.base.has(p)) o.base.set(p, await this.mainContent(p));
      o.writes.set(p, content);
      return { created: before === undefined, before: before ?? "" };
    }
    const prev = main.get(p);
    const originalContent = prev ? prev.originalContent : "";
    main.set(p, { content, originalContent, deleted: false });
    await this.store.put(p, content, originalContent, !prev);
    const live = prev && !prev.deleted;
    return { created: !live, before: live ? prev.content : "" };
  }

  async deleteFile(path: string, opts: ScopeOpts = {}) {
    const p = sanitizePath(path);
    if (!p) return { deleted: false, before: "" };
    const o = this.overlay(opts.worktree);
    const main = await this.map();
    if (o) {
      const v = await this.view(opts.worktree);
      if (!v.has(p)) return { deleted: false, before: "" };
      if (!o.base.has(p)) o.base.set(p, await this.mainContent(p));
      o.writes.set(p, null);
      return { deleted: true, before: v.get(p) ?? "" };
    }
    const prev = main.get(p);
    if (!prev || prev.deleted) return { deleted: false, before: "" };
    const tombstone = prev.originalContent !== "";
    if (tombstone) main.set(p, { content: "", originalContent: prev.originalContent, deleted: true });
    else main.delete(p);
    await this.store.remove(p, tombstone);
    return { deleted: true, before: prev.content };
  }

  async listFiles(opts: ScopeOpts & { glob?: string; limit?: number } = {}) {
    const v = await this.view(opts.worktree);
    const re = opts.glob ? globToRegExp(opts.glob) : null;
    return [...v.keys()].filter((p) => !re || re.test(p)).sort().slice(0, opts.limit ?? 2000);
  }

  async search(query: string, opts: ScopeOpts & { glob?: string; regex?: boolean; limit?: number } = {}) {
    const v = await this.view(opts.worktree);
    const limit = opts.limit ?? 80;
    const globRe = opts.glob ? globToRegExp(opts.glob) : null;
    let re: RegExp | null = null;
    if (opts.regex) {
      try { re = new RegExp(query, "i"); } catch { re = null; }
    }
    const q = query.toLowerCase();
    const hits: string[] = [];
    for (const [p, c] of [...v.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (globRe && !globRe.test(p)) continue;
      const lines = c.split("\n");
      for (let i = 0; i < lines.length && hits.length < limit; i++) {
        const l = lines[i];
        if (re ? re.test(l) : l.toLowerCase().includes(q)) hits.push(`${p}:${i + 1}: ${l.trim().slice(0, 240)}`);
      }
      if (hits.length >= limit) break;
    }
    return hits;
  }

  async changedFiles(opts: ScopeOpts = {}): Promise<ChangedFile[]> {
    const main = await this.map();
    const v = await this.view(opts.worktree);
    const out: ChangedFile[] = [];
    const paths = new Set([...main.keys(), ...v.keys()]);
    for (const p of [...paths].sort()) {
      // An empty originalContent marks a file created in this session (legacy convention).
      const orig = main.get(p)?.originalContent ?? "";
      const cur = v.has(p) ? v.get(p)! : null;
      if (cur === null) {
        if (orig !== "") out.push({ path: p, content: null, originalContent: orig });
      } else if (cur !== orig) {
        out.push({ path: p, content: cur, originalContent: orig });
      }
    }
    return out;
  }

  async gitStatus(opts: ScopeOpts = {}) {
    return (await this.changedFiles(opts)).map((f) => ({ path: f.path, status: f.content === null ? "D" : f.originalContent === "" ? "A" : "M" }));
  }

  async gitDiff(opts: ScopeOpts & { path?: string } = {}) {
    const files = await this.changedFiles(opts);
    return files
      .filter((f) => !opts.path || f.path === opts.path)
      .map((f) => unifiedDiff(f.path, f.originalContent === "" ? null : f.originalContent, f.content))
      .filter(Boolean)
      .join("\n");
  }

  async revertFile(path: string) {
    const p = sanitizePath(path);
    const main = await this.map();
    const f = p ? main.get(p) : undefined;
    if (!p || !f) return false;
    if (f.originalContent === "") {
      main.delete(p);
      await this.store.remove(p, false);
    } else {
      main.set(p, { content: f.originalContent, originalContent: f.originalContent, deleted: false });
      await this.store.put(p, f.originalContent, f.originalContent, false);
    }
    return true;
  }

  async createWorktree(name: string) {
    const wt = name.replace(/[^\w.-]/g, "-").slice(0, 60);
    if (!this.overlays.has(wt)) this.overlays.set(wt, { writes: new Map(), base: new Map() });
    return { worktree: wt, branch: `albireo/${wt}` };
  }

  async mergeWorktree(name: string): Promise<MergeResult> {
    const o = this.overlays.get(name);
    if (!o) return { ok: false, conflicts: [], changedFiles: [] };
    const conflicts: string[] = [];
    for (const [p, base] of o.base) {
      const now = await this.mainContent(p);
      if (now !== base && now !== o.writes.get(p)) conflicts.push(p);
    }
    if (conflicts.length) return { ok: false, conflicts, changedFiles: [...o.writes.keys()] };
    for (const [p, c] of o.writes) {
      if (c === null) await this.deleteFile(p);
      else await this.writeFile(p, c);
    }
    this.overlays.delete(name);
    return { ok: true, conflicts: [], changedFiles: [...o.writes.keys()] };
  }

  async removeWorktree(name: string) {
    this.overlays.delete(name);
  }

  async previewUrl() {
    return null;
  }

  async pause() { /* nothing to pause */ }
}

export function sliceLines(content: string, startLine?: number, endLine?: number): { content: string; totalLines: number } {
  const lines = content.split("\n");
  const total = lines.length;
  if (!startLine && !endLine) return { content, totalLines: total };
  const s = Math.max(1, Math.floor(startLine || 1));
  const e = Math.min(total, Math.floor(endLine || total));
  return { content: lines.slice(s - 1, e).join("\n"), totalLines: total };
}

/* ====================================================================================
 * Shell-backed sandboxes (VMs)
 * ==================================================================================== */

const B64_CHUNK = 64_000;
const toB64 = (s: string) => {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
const WT_DIR = ".albireo-worktrees";
/** Tag pinned at the commit the session started from; diffs, reverts and PRs compare against it. */
export const BASE_REF = "albireo-base";
const GIT_ID = "-c user.email=agent@albireo.dev -c user.name=Albireo";

export abstract class ShellSandbox implements SandboxRuntime {
  abstract readonly kind: RuntimeKind;
  abstract readonly label: string;
  abstract readonly capabilities: RuntimeCapabilities;
  /** Shell expression for the repo root inside the VM (already quoted if needed). */
  protected abstract readonly root: string;
  protected sandboxId: string | null = null;
  private booting: Promise<void> | null = null;
  /** Files written into a fresh VM workspace (template or host-imported repo). */
  private seedFiles: Array<{ path: string; content: string }> = [];
  /** Public repo URL cloned into a fresh VM workspace (no credentials ever enter the VM). */
  private cloneUrl: string | null = null;

  /** Run a raw shell command (bash -lc) in the VM, without the root `cd`. */
  protected abstract rawExec(command: string, timeoutMs: number, signal?: AbortSignal): Promise<ExecResult>;
  abstract ensure(): Promise<void>;
  abstract previewUrl(port?: number): Promise<string | null>;
  abstract pause(): Promise<void>;

  info(): RuntimeInfo {
    return { kind: this.kind, label: this.label, capabilities: this.capabilities, sandboxId: this.sandboxId };
  }

  /** Configure how a fresh workspace is populated (only used when the VM has no repo yet). */
  setSeed(seed: { files?: Array<{ path: string; content: string }>; cloneUrl?: string | null }) {
    this.seedFiles = seed.files || [];
    this.cloneUrl = seed.cloneUrl || null;
  }

  private async writeChunked(dirExpr: string, p: string, content: string) {
    const b64 = toB64(content);
    const dir = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
    const tmp = `${p}.albireo-tmp`;
    await this.rawExec(`cd ${dirExpr} && ${dir ? `mkdir -p ${sq(dir)} && ` : ""}: > ${sq(tmp)}`, 30_000);
    for (let i = 0; i < b64.length; i += B64_CHUNK) {
      await this.rawExec(`cd ${dirExpr} && printf %s ${sq(b64.slice(i, i + B64_CHUNK))} >> ${sq(tmp)}`, 30_000);
    }
    return this.rawExec(`cd ${dirExpr} && base64 -d < ${sq(tmp)} > ${sq(p)} && rm -f ${sq(tmp)}`, 30_000);
  }

  private async boot() {
    const pin = `cd ${this.root} && (grep -qx ${sq(WT_DIR)} .git/info/exclude 2>/dev/null || echo ${sq(WT_DIR)} >> .git/info/exclude) && (git rev-parse -q --verify ${BASE_REF} >/dev/null || git tag ${BASE_REF} HEAD)`;
    const chk = await this.rawExec(`mkdir -p ${this.root} && cd ${this.root} && if [ -d .git ]; then echo ALB_READY; else echo ALB_FRESH; fi`, 60_000);
    if (chk.stdout.includes("ALB_READY")) {
      await this.rawExec(pin, 30_000);
      return;
    }
    if (this.cloneUrl) {
      const r = await this.rawExec(`cd ${this.root} && git clone -q --depth 50 ${sq(this.cloneUrl)} . 2>&1`, 300_000);
      if (r.exitCode === 0) {
        await this.rawExec(pin, 30_000);
        return;
      }
    }
    for (const f of this.seedFiles.slice(0, 400)) {
      const p = sanitizePath(f.path);
      if (p) await this.writeChunked(this.root, p, f.content);
    }
    await this.rawExec(`cd ${this.root} && git init -q && git add -A && git ${GIT_ID} commit -qm 'Albireo base' --allow-empty && ${pin.replace(`cd ${this.root} && `, "")}`, 60_000);
  }

  protected dir(wt?: string | null) {
    return wt ? `${this.root}/${WT_DIR}/${wt.replace(/[^\w.-]/g, "-")}` : this.root;
  }

  async exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    await this.ensure();
    if (!this.booting) {
      const b = this.boot();
      this.booting = b;
      // A failed boot must not poison every later exec: clear the cached promise so the next call retries.
      b.catch(() => { if (this.booting === b) this.booting = null; });
    }
    await this.booting;
    const sub = opts.cwd ? sanitizePath(opts.cwd) : null;
    const baseDir = this.dir(opts.worktree);
    // Quote the user-supplied subdir as one shell word (dir() itself is a trusted shell expression,
    // e.g. Orbit's "$HOME/..." root, so only the appended segment is quoted).
    const cwd = sub ? `${baseDir}/${sq(sub)}` : baseDir;
    return this.rawExec(`cd ${cwd} && ${command}`, Math.min(Math.max(opts.timeoutMs ?? 120_000, 1_000), 600_000), opts.signal);
  }

  async readFile(path: string, opts: ScopeOpts & { startLine?: number; endLine?: number } = {}) {
    const p = sanitizePath(path);
    if (!p) return null;
    const s = Math.max(1, Math.floor(opts.startLine || 1));
    const range = opts.endLine ? `${s},${Math.floor(opts.endLine)}p` : `${s},$p`;
    const r = await this.exec(`if [ -f ${sq(p)} ]; then wc -l < ${sq(p)}; echo '@@ALB@@'; sed -n '${range}' ${sq(p)}; else exit 44; fi`, { worktree: opts.worktree, timeoutMs: 30_000 });
    if (r.exitCode !== 0) return null;
    const at = r.stdout.indexOf("@@ALB@@\n");
    if (at < 0) return { content: r.stdout, totalLines: r.stdout.split("\n").length };
    const total = Number(r.stdout.slice(0, at).trim()) + 1;
    let content = r.stdout.slice(at + 8);
    if (content.endsWith("\n")) content = content.slice(0, -1);
    return { content, totalLines: total };
  }

  async writeFile(path: string, content: string, opts: ScopeOpts = {}) {
    const p = sanitizePath(path);
    if (!p) throw new Error("Invalid file path");
    const prev = await this.readFile(p, opts);
    const r = await this.writeChunked(this.dir(opts.worktree), p, content);
    if (r.exitCode !== 0) throw new Error(r.stderr || "write failed");
    return { created: !prev, before: prev?.content ?? "" };
  }

  async deleteFile(path: string, opts: ScopeOpts = {}) {
    const p = sanitizePath(path);
    if (!p) return { deleted: false, before: "" };
    const prev = await this.readFile(p, opts);
    if (!prev) return { deleted: false, before: "" };
    await this.exec(`rm -f ${sq(p)}`, { worktree: opts.worktree });
    return { deleted: true, before: prev.content };
  }

  async listFiles(opts: ScopeOpts & { glob?: string; limit?: number } = {}) {
    const r = await this.exec(
      `{ git ls-files -co --exclude-standard 2>/dev/null || find . -type f -not -path './.git/*' -not -path '*/node_modules/*' | sed 's|^\\./||'; } | grep -v '^${WT_DIR}/' | head -n 5000`,
      { worktree: opts.worktree, timeoutMs: 30_000 },
    );
    const re = opts.glob ? globToRegExp(opts.glob) : null;
    return r.stdout.split("\n").map((s) => s.trim()).filter(Boolean).filter((p) => !re || re.test(p)).slice(0, opts.limit ?? 2000);
  }

  async search(query: string, opts: ScopeOpts & { glob?: string; regex?: boolean; limit?: number } = {}) {
    const limit = opts.limit ?? 80;
    const glob = opts.glob ? ` -g ${sq(opts.glob)}` : "";
    const fixed = opts.regex ? "" : " -F";
    const cmd = `if command -v rg >/dev/null 2>&1; then rg -n --no-heading -S${fixed} --max-columns 240${glob} -g '!${WT_DIR}' -e ${sq(query)} . ; else grep -rnI${opts.regex ? "E" : "F"}i --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=${WT_DIR} -e ${sq(query)} . ; fi | sed 's|^\\./||' | head -n ${limit}`;
    const r = await this.exec(cmd, { worktree: opts.worktree, timeoutMs: 60_000 });
    return r.stdout.split("\n").filter(Boolean).map((l) => l.replace(/^([^:]+):(\d+):/, "$1:$2: ").slice(0, 300));
  }

  async gitStatus(opts: ScopeOpts = {}) {
    const r = await this.exec(`git add -A -N . 2>/dev/null; git diff ${BASE_REF} --name-status --no-renames`, { worktree: opts.worktree, timeoutMs: 30_000 });
    return r.stdout.split("\n").filter((l) => l.trim()).map((l) => {
      const [status, ...rest] = l.split("\t");
      return { status: (status || "M").trim(), path: rest.join("\t").replace(/^"|"$/g, "") };
    }).filter((x) => x.path && !x.path.startsWith(`${WT_DIR}/`));
  }

  async gitDiff(opts: ScopeOpts & { path?: string } = {}) {
    const p = opts.path ? sanitizePath(opts.path) : null;
    const r = await this.exec(`git add -A -N . 2>/dev/null; git diff ${BASE_REF} --no-color${p ? ` -- ${sq(p)}` : ""}`, { worktree: opts.worktree, timeoutMs: 60_000 });
    return r.stdout;
  }

  async changedFiles(opts: ScopeOpts = {}): Promise<ChangedFile[]> {
    const st = await this.gitStatus(opts);
    const out: ChangedFile[] = [];
    for (const s of st.slice(0, 60)) {
      const cur = s.status.includes("D") ? null : (await this.readFile(s.path, opts))?.content ?? null;
      const orig = await this.exec(`git show ${BASE_REF}:${sq(s.path)} 2>/dev/null`, { worktree: opts.worktree, timeoutMs: 30_000 });
      out.push({ path: s.path, content: cur, originalContent: orig.exitCode === 0 ? orig.stdout : "" });
    }
    return out;
  }

  async revertFile(path: string) {
    const p = sanitizePath(path);
    if (!p) return false;
    const r = await this.exec(`if git cat-file -e ${BASE_REF}:${sq(p)} 2>/dev/null; then git checkout ${BASE_REF} -- ${sq(p)}; else git rm -q --cached ${sq(p)} 2>/dev/null; rm -f ${sq(p)}; fi`);
    return r.exitCode === 0;
  }

  async createWorktree(name: string) {
    const wt = name.replace(/[^\w.-]/g, "-").slice(0, 60);
    const branch = `albireo/${wt}`;
    // Snapshot uncommitted main-tree work so the worktree starts from what the user sees.
    await this.exec(`git add -A && git ${GIT_ID} commit -qm 'Albireo checkpoint' 2>/dev/null; mkdir -p ${WT_DIR} && (git worktree add -q -b ${sq(branch)} ${sq(`${WT_DIR}/${wt}`)} HEAD 2>&1 || true)`);
    return { worktree: wt, branch };
  }

  async mergeWorktree(name: string, message = "Albireo subagent changes"): Promise<MergeResult> {
    const wt = name.replace(/[^\w.-]/g, "-");
    const branch = `albireo/${wt}`;
    const commit = await this.exec(`git add -A && git ${GIT_ID} commit -qm ${sq(message)} 2>/dev/null; git diff --name-only HEAD@{1} HEAD 2>/dev/null || git diff --name-only HEAD~1 HEAD 2>/dev/null`, { worktree: wt });
    const changed = commit.stdout.split("\n").filter(Boolean);
    // Checkpoint the main tree first so a merge never trips over uncommitted work.
    const merge = await this.exec(`git add -A && git ${GIT_ID} commit -qm 'Albireo checkpoint' 2>/dev/null; git ${GIT_ID} merge --no-ff -q -m ${sq(`Merge ${branch}`)} ${sq(branch)} 2>&1`);
    if (merge.exitCode !== 0) {
      const conf = await this.exec(`git diff --name-only --diff-filter=U; git merge --abort 2>/dev/null; true`);
      return { ok: false, conflicts: conf.stdout.split("\n").filter(Boolean), changedFiles: changed };
    }
    await this.removeWorktree(wt);
    return { ok: true, conflicts: [], changedFiles: changed };
  }

  async removeWorktree(name: string) {
    const wt = name.replace(/[^\w.-]/g, "-");
    await this.exec(`git worktree remove --force ${sq(`${WT_DIR}/${wt}`)} 2>/dev/null; git branch -D ${sq(`albireo/${wt}`)} 2>/dev/null; true`);
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/* ---------- E2B (Firecracker microVMs) ---------- */

const E2B_API = "https://api.e2b.app";
const E2B_ENVD_PORT = 49983;

/** Encodes one Connect-protocol envelope (flags byte + big-endian length + JSON). */
export function connectEnvelope(msg: unknown, flags = 0): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(msg));
  const out = new Uint8Array(5 + body.length);
  out[0] = flags;
  new DataView(out.buffer).setUint32(1, body.length);
  out.set(body, 5);
  return out;
}

/** Decodes a buffer of Connect envelopes into JSON messages (end-stream frames flagged). */
export function parseConnectFrames(buf: Uint8Array): Array<{ end: boolean; msg: Record<string, unknown> }> {
  const out: Array<{ end: boolean; msg: Record<string, unknown> }> = [];
  let i = 0;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  while (i + 5 <= buf.length) {
    const flags = buf[i];
    const len = dv.getUint32(i + 1);
    if (i + 5 + len > buf.length) break;
    const text = new TextDecoder().decode(buf.subarray(i + 5, i + 5 + len));
    try { out.push({ end: (flags & 0x02) !== 0, msg: JSON.parse(text) as Record<string, unknown> }); } catch { /* skip */ }
    i += 5 + len;
  }
  return out;
}

const b64decode = (s: unknown) => {
  if (typeof s !== "string" || !s) return "";
  try {
    const bin = atob(s);
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return "";
  }
};

export class E2BSandbox extends ShellSandbox {
  readonly kind = "e2b" as const;
  readonly label = "E2B microVM";
  readonly capabilities = capsVm(true, true);
  protected readonly root = "/home/user/workspace";
  private envdToken: string | null = null;
  private domain = "e2b.app";
  private ready = false;

  constructor(
    private readonly apiKey: string,
    private readonly opts: { sandboxId?: string | null; template?: string; fetch?: FetchLike; onSandboxId?: (id: string) => void | Promise<void>; metadata?: Record<string, string> } = {},
  ) {
    super();
    this.sandboxId = opts.sandboxId || null;
  }

  private get f(): FetchLike {
    return this.opts.fetch || ((u, i) => fetch(u, i));
  }

  private api(path: string, init: RequestInit = {}) {
    return this.f(`${E2B_API}${path}`, { ...init, headers: { "content-type": "application/json", "x-api-key": this.apiKey, ...(init.headers || {}) } });
  }

  private absorbSandbox(j: Record<string, unknown>) {
    const id = String(j.sandboxID || j.sandboxId || j.id || "");
    if (id) this.sandboxId = id;
    if (typeof j.envdAccessToken === "string") this.envdToken = j.envdAccessToken;
    if (typeof j.domain === "string" && j.domain) this.domain = j.domain;
  }

  async ensure() {
    if (this.ready) return;
    if (this.sandboxId) {
      // Resume a paused sandbox (memory + disk preserved) or reconnect to a running one.
      for (const path of [`/sandboxes/${this.sandboxId}/connect`, `/sandboxes/${this.sandboxId}/resume`]) {
        const r = await this.api(path, { method: "POST", body: JSON.stringify({ timeout: 900, autoPause: true }) });
        if (r.ok || r.status === 409) {
          if (r.ok) this.absorbSandbox((await r.json().catch(() => ({}))) as Record<string, unknown>);
          this.ready = true;
          return;
        }
      }
    }
    const r = await this.api("/sandboxes", {
      method: "POST",
      body: JSON.stringify({ templateID: this.opts.template || "base", timeout: 900, autoPause: true, metadata: this.opts.metadata || {} }),
    });
    if (!r.ok) throw new Error(`E2B sandbox create failed (${r.status}): ${(await r.text().catch(() => "")).slice(0, 200)}`);
    this.absorbSandbox((await r.json()) as Record<string, unknown>);
    if (!this.sandboxId) throw new Error("E2B did not return a sandbox id");
    await this.opts.onSandboxId?.(this.sandboxId);
    this.ready = true;
  }

  private envdUrl(path: string) {
    return `https://${E2B_ENVD_PORT}-${this.sandboxId}.${this.domain}${path}`;
  }

  protected async rawExec(command: string, timeoutMs: number, signal?: AbortSignal): Promise<ExecResult> {
    const t0 = Date.now();
    const ac = new AbortController();
    let timedOut = false;
    const onAbort = () => ac.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs);
    let stdout = "";
    let stderr = "";
    let exitCode = -1;
    try {
      let res: Response | null = null;
      // A 404/502/503 from envd usually means the sandbox auto-paused (or its proxy dropped) during a
      // long run: the command never started, so re-ensure (resume/connect, which also extends the
      // lifetime) and retry exactly once instead of failing the step.
      for (let attempt = 0; attempt < 2; attempt++) {
        res = await this.f(this.envdUrl("/process.Process/Start"), {
          method: "POST",
          headers: {
            "content-type": "application/connect+json",
            "connect-protocol-version": "1",
            ...(this.envdToken ? { "x-access-token": this.envdToken } : {}),
          },
          body: connectEnvelope({ process: { cmd: "/bin/bash", args: ["-lc", command], envs: {} }, stdin: false }),
          signal: ac.signal,
        });
        if (res.ok || attempt === 1 || ![404, 502, 503].includes(res.status)) break;
        this.ready = false;
        try { await this.ensure(); } catch { break; }
        if (signal?.aborted || timedOut) break;
      }
      if (!res || !res.ok) {
        return { exitCode: 1, stdout: "", stderr: `E2B exec failed (${res?.status ?? "no response"})`, durationMs: Date.now() - t0, timedOut: false };
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      for (const { end, msg } of parseConnectFrames(buf)) {
        if (end) {
          const err = msg.error as Record<string, unknown> | undefined;
          if (err && exitCode < 0) stderr += String(err.message || "");
          continue;
        }
        const ev = (msg.event || {}) as Record<string, unknown>;
        const data = ev.data as Record<string, unknown> | undefined;
        if (data) {
          stdout += b64decode(data.stdout);
          stderr += b64decode(data.stderr);
        }
        const endEv = ev.end as Record<string, unknown> | undefined;
        if (endEv) exitCode = Number(endEv.exitCode ?? endEv.exit_code ?? (endEv.exited ? 0 : 1)) || 0;
      }
      if (exitCode < 0) exitCode = 1;
    } catch {
      if (!timedOut) stderr += "E2B exec connection failed";
      exitCode = timedOut ? 124 : 1;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    return { exitCode, stdout, stderr, durationMs: Date.now() - t0, timedOut };
  }

  async previewUrl(port = 3000) {
    await this.ensure();
    return `https://${port}-${this.sandboxId}.${this.domain}`;
  }

  async pause() {
    if (!this.sandboxId) return;
    await this.api(`/sandboxes/${this.sandboxId}/pause`, { method: "POST" }).catch(() => null);
    this.ready = false;
  }
}

/* ---------- Daytona (stateful sandboxes) ---------- */

const DAYTONA_API = "https://app.daytona.io/api";

export class DaytonaSandbox extends ShellSandbox {
  readonly kind = "daytona" as const;
  readonly label = "Daytona Sandbox";
  readonly capabilities = capsVm(true, true);
  protected readonly root = "/home/daytona/workspace";
  private ready = false;

  constructor(
    private readonly apiKey: string,
    private readonly opts: { sandboxId?: string | null; fetch?: FetchLike; onSandboxId?: (id: string) => void | Promise<void>; labels?: Record<string, string>; apiBase?: string; pollMs?: number } = {},
  ) {
    super();
    this.sandboxId = opts.sandboxId || null;
  }

  private api(path: string, init: RequestInit = {}) {
    const f = this.opts.fetch || ((u: string, i?: RequestInit) => fetch(u, i));
    return f(`${this.opts.apiBase || DAYTONA_API}${path}`, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}`, ...(init.headers || {}) } });
  }

  async ensure() {
    if (this.ready) return;
    if (this.sandboxId) {
      const r = await this.api(`/sandbox/${this.sandboxId}`);
      if (r.ok) {
        const j = (await r.json()) as Record<string, unknown>;
        const st = String(j.state || "").toLowerCase();
        if (st && st !== "started") await this.api(`/sandbox/${this.sandboxId}/start`, { method: "POST" });
        await this.waitStarted();
        this.ready = true;
        return;
      }
    }
    const r = await this.api("/sandbox", { method: "POST", body: JSON.stringify({ language: "typescript", autoStopInterval: 15, labels: this.opts.labels || {} }) });
    if (!r.ok) throw new Error(`Daytona sandbox create failed (${r.status}): ${(await r.text().catch(() => "")).slice(0, 200)}`);
    const j = (await r.json()) as Record<string, unknown>;
    this.sandboxId = String(j.id || "");
    if (!this.sandboxId) throw new Error("Daytona did not return a sandbox id");
    await this.opts.onSandboxId?.(this.sandboxId);
    await this.waitStarted();
    this.ready = true;
  }

  private async waitStarted() {
    for (let i = 0; i < 30; i++) {
      const r = await this.api(`/sandbox/${this.sandboxId}`);
      if (r.ok) {
        const st = String(((await r.json()) as Record<string, unknown>).state || "").toLowerCase();
        if (!st || st === "started") return;
        if (st === "error" || st === "destroyed") throw new Error(`Daytona sandbox is ${st}`);
      }
      await new Promise((res) => setTimeout(res, this.opts.pollMs ?? 2000));
    }
  }

  protected async rawExec(command: string, timeoutMs: number, signal?: AbortSignal): Promise<ExecResult> {
    const t0 = Date.now();
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => ac.abort(), timeoutMs + 5_000);
    let r: Response;
    try {
      r = await this.api(`/toolbox/${this.sandboxId}/toolbox/process/execute`, {
        method: "POST",
        body: JSON.stringify({ command: `bash -lc ${sq(command)}`, timeout: Math.ceil(timeoutMs / 1000) }),
        signal: ac.signal,
      });
    } catch {
      return { exitCode: signal?.aborted ? 1 : 124, stdout: "", stderr: signal?.aborted ? "Stopped." : `Daytona exec timed out`, durationMs: Date.now() - t0, timedOut: !signal?.aborted };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    if (!r.ok) return { exitCode: 1, stdout: "", stderr: `Daytona exec failed (${r.status})`, durationMs: Date.now() - t0, timedOut: false };
    const j = (await r.json()) as Record<string, unknown>;
    const exitCode = Number(j.exitCode ?? j.code ?? 0);
    // Daytona returns combined output in `result`.
    return { exitCode, stdout: String(j.result ?? j.stdout ?? ""), stderr: String(j.stderr ?? ""), durationMs: Date.now() - t0, timedOut: exitCode === 124 };
  }

  async previewUrl(port = 3000) {
    await this.ensure();
    const r = await this.api(`/sandbox/${this.sandboxId}/ports/${port}/preview-url`);
    if (!r.ok) return null;
    const j = (await r.json()) as Record<string, unknown>;
    return typeof j.url === "string" ? j.url : null;
  }

  async pause() {
    if (!this.sandboxId) return;
    await this.api(`/sandbox/${this.sandboxId}/stop`, { method: "POST" }).catch(() => null);
    this.ready = false;
  }
}

/* ---------- Orbit VM / remote vm_url (orbitd shell.exec RPC) ---------- */

export type OrbitTransport = (method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal) => Promise<Record<string, unknown>>;

/** HTTP transport for a saved `vm_url` endpoint: POST {vm_url}/rpc with an orbitd rpc frame. */
export function httpOrbitTransport(vmUrl: string, fetchImpl?: FetchLike, token?: string): OrbitTransport {
  const base = vmUrl.replace(/\/+$/, "");
  return async (method, params, timeoutMs, signal) => {
    const f = fetchImpl || ((u: string, i?: RequestInit) => fetch(u, i));
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => ac.abort(), timeoutMs + 5_000);
    try {
      const r = await f(`${base}/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ id: crypto.randomUUID(), type: "rpc", method, params }),
        signal: ac.signal,
      });
      const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
      if (!r.ok || j.ok === false) throw new Error(String(j.error || `VM RPC failed (${r.status})`));
      return (j.result ?? j) as Record<string, unknown>;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  };
}

/** WebSocket transport through the OrbitTunnel Durable Object (role=browser), one RPC per socket. */
export function tunnelOrbitTransport(stub: { fetch(req: Request): Promise<Response> }, vmId: string, harness = "hermes"): OrbitTransport {
  return async (method, params, timeoutMs, signal) => {
    const res = await stub.fetch(new Request(`https://orbit-tunnel/connect?role=browser&vmId=${encodeURIComponent(vmId)}&harness=${encodeURIComponent(harness)}`, { headers: { upgrade: "websocket" } }));
    const ws = (res as Response & { webSocket?: WebSocket | null }).webSocket;
    if (!ws) throw new Error("Orbit tunnel unavailable");
    ws.accept();
    const id = crypto.randomUUID();
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => { try { ws.close(1000); } catch { /* closed */ } reject(new Error("Orbit VM timed out")); }, timeoutMs + 5_000);
      const onAbort = () => { clearTimeout(timer); try { ws.close(1000); } catch { /* closed */ } reject(new Error("Stopped.")); };
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener("abort", onAbort, { once: true });
      ws.addEventListener("message", (ev) => {
        let f: Record<string, unknown>;
        try { f = JSON.parse(String(ev.data)) as Record<string, unknown>; } catch { return; }
        if (f.type === "vm.status" && f.connected === false) {
          clearTimeout(timer);
          try { ws.close(1000); } catch { /* closed */ }
          reject(new Error("Orbit VM is offline"));
        }
        if (f.type === "rpc.result" && f.id === id) {
          clearTimeout(timer);
          try { ws.close(1000); } catch { /* closed */ }
          if (f.ok === false) reject(new Error(String(f.error || "VM RPC failed")));
          else resolve((f.result || {}) as Record<string, unknown>);
        }
      });
      ws.send(JSON.stringify({ id, type: "rpc", method, params }));
    });
  };
}

export class OrbitSandbox extends ShellSandbox {
  readonly kind = "orbit" as const;
  readonly label: string;
  readonly capabilities = capsVm(true, false);
  protected readonly root: string;

  constructor(private readonly transport: OrbitTransport, private readonly opts: { taskId: string; label?: string; previewBase?: string | null; sandboxId?: string | null }) {
    super();
    this.label = opts.label || "Orbit VM";
    this.root = `"$HOME/albireo-workspace/${opts.taskId.replace(/[^\w-]/g, "")}"`;
    this.sandboxId = opts.sandboxId || null;
  }

  async ensure() { /* Orbit VMs are always on; the tunnel reports offline per call. */ }

  protected async rawExec(command: string, timeoutMs: number, signal?: AbortSignal): Promise<ExecResult> {
    const t0 = Date.now();
    try {
      const r = await this.transport("shell.exec", { cmd: command, timeoutMs }, timeoutMs, signal);
      const code = Number(r.code ?? r.exitCode ?? 0);
      return { exitCode: code, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? ""), durationMs: Date.now() - t0, timedOut: code === 124 };
    } catch (e) {
      return { exitCode: 1, stdout: "", stderr: e instanceof Error ? e.message : "VM RPC failed", durationMs: Date.now() - t0, timedOut: false };
    }
  }

  async previewUrl(port = 3000) {
    return this.opts.previewBase ? `${this.opts.previewBase.replace(/\/+$/, "")}/__port/${port}/` : null;
  }

  async pause() { /* persistent VM */ }
}

/* ====================================================================================
 * Worktree-scoped view (subagents)
 * ==================================================================================== */

/** Wraps a runtime so every operation targets one worktree (used for editing subagents). */
export function scopedSandbox(base: SandboxRuntime, worktree: string | null): SandboxRuntime {
  if (!worktree) return base;
  const w = { worktree };
  return {
    kind: base.kind,
    label: base.label,
    capabilities: base.capabilities,
    info: () => ({ ...base.info(), note: `worktree ${worktree}` }),
    ensure: () => base.ensure(),
    exec: (c, o = {}) => base.exec(c, { ...o, ...w }),
    readFile: (p, o = {}) => base.readFile(p, { ...o, ...w }),
    writeFile: (p, c, o = {}) => base.writeFile(p, c, { ...o, ...w }),
    deleteFile: (p, o = {}) => base.deleteFile(p, { ...o, ...w }),
    listFiles: (o = {}) => base.listFiles({ ...o, ...w }),
    search: (q, o = {}) => base.search(q, { ...o, ...w }),
    gitStatus: (o = {}) => base.gitStatus({ ...o, ...w }),
    gitDiff: (o = {}) => base.gitDiff({ ...o, ...w }),
    changedFiles: (o = {}) => base.changedFiles({ ...o, ...w }),
    revertFile: (p) => base.revertFile(p),
    createWorktree: (n) => base.createWorktree(n),
    mergeWorktree: (n, m) => base.mergeWorktree(n, m),
    removeWorktree: (n) => base.removeWorktree(n),
    previewUrl: (p) => base.previewUrl(p),
    pause: () => base.pause(),
  };
}

/* ====================================================================================
 * Runtime selection
 * ==================================================================================== */

export type RuntimePreference = "auto" | RuntimeKind;

export interface RuntimeSecrets {
  e2b?: string | null;
  daytona?: string | null;
  vmUrl?: string | null;
  /** Orbit VM bound to the user (running + tunnel available). */
  orbit?: { vmId: string; hostname: string | null; transport: OrbitTransport } | null;
}

export interface SelectRuntimeInput {
  preference: RuntimePreference;
  taskId: string;
  sandboxId?: string | null;
  storedKind?: RuntimeKind | null;
  secrets: RuntimeSecrets;
  fileStore: VirtualFileStore;
  fetch?: FetchLike;
  onSandboxId?: (kind: RuntimeKind, id: string) => void | Promise<void>;
}

/** Which runtime a preference resolves to given the configured credentials (no network). */
export function resolveRuntimeKind(pref: RuntimePreference, s: RuntimeSecrets): RuntimeKind {
  const has = (k: RuntimeKind) =>
    k === "virtual" ||
    (k === "e2b" && Boolean(s.e2b)) ||
    (k === "daytona" && Boolean(s.daytona)) ||
    (k === "orbit" && Boolean(s.orbit || (s.vmUrl && /^https?:\/\//i.test(s.vmUrl))));
  if (pref !== "auto") return has(pref) ? pref : "virtual";
  for (const k of ["orbit", "daytona", "e2b"] as RuntimeKind[]) if (has(k)) return k;
  return "virtual";
}

export function createRuntime(input: SelectRuntimeInput): SandboxRuntime {
  const kind = resolveRuntimeKind(input.preference, input.secrets);
  // A stored sandbox id only belongs to the runtime that created it.
  const sid = input.storedKind === kind ? input.sandboxId ?? null : null;
  const onId = (id: string) => input.onSandboxId?.(kind, id);
  const s = input.secrets;
  if (kind === "e2b") return new E2BSandbox(s.e2b!, { sandboxId: sid, fetch: input.fetch, onSandboxId: onId, metadata: { albireoTask: input.taskId } });
  if (kind === "daytona") return new DaytonaSandbox(s.daytona!, { sandboxId: sid, fetch: input.fetch, onSandboxId: onId, labels: { albireoTask: input.taskId } });
  if (kind === "orbit") {
    if (s.orbit) return new OrbitSandbox(s.orbit.transport, { taskId: input.taskId, label: "Orbit VM", previewBase: s.orbit.hostname ? `https://${s.orbit.hostname}` : null, sandboxId: s.orbit.vmId });
    return new OrbitSandbox(httpOrbitTransport(s.vmUrl!, input.fetch), { taskId: input.taskId, label: "Remote VM", previewBase: s.vmUrl });
  }
  return new VirtualSandbox(input.fileStore);
}

/**
 * Starts the chosen runtime; when a VM fails to come up (bad key, quota, offline) the session falls
 * back to the instant sandbox instead of failing the run, and says so.
 */
export async function ensureRuntimeWithFallback(rt: SandboxRuntime, fileStore: VirtualFileStore): Promise<SandboxRuntime> {
  if (rt.kind === "virtual") {
    await rt.ensure();
    return rt;
  }
  try {
    await rt.ensure();
    return rt;
  } catch (e) {
    const v = new VirtualSandbox(fileStore, { fallbackFrom: rt.kind, note: e instanceof Error ? e.message.slice(0, 200) : "VM unavailable" });
    await v.ensure();
    return v;
  }
}
