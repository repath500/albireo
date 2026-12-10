// Host-side GitHub proxy: commits workspace changes to a new branch and opens a pull request with the
// user's AES-GCM encrypted token, decrypted only inside the Worker. The token never enters a VM.
import type { ChangedFile } from "./sandbox";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export function repoSlug(raw: string): string | null {
  const clean = String(raw || "").trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/^\/|\/$/g, "");
  return /^[\w.-]+\/[\w.-]+$/.test(clean) ? clean : null;
}

export function branchName(raw: string | undefined, fallbackSeed: string): string {
  const b = String(raw || "").trim().replace(/[^\w./-]/g, "-").replace(/\.{2,}/g, ".").replace(/^[-/.]+|[-/.]+$/g, "").slice(0, 80);
  return b || `albireo/${fallbackSeed.replace(/[^\w-]/g, "").slice(0, 8)}-${Date.now().toString(36)}`;
}

export interface CreatePrInput {
  token: string;
  repo: string;
  title: string;
  body?: string;
  branch?: string;
  base?: string;
  draft?: boolean;
  files: ChangedFile[];
  seed: string;
  fetch?: FetchLike;
}

function client(slug: string, token: string, fetchImpl?: FetchLike) {
  const f = fetchImpl || ((u: string, init?: RequestInit) => fetch(u, init));
  return async (path: string, init: RequestInit = {}) => {
    const r = await f(`https://api.github.com/repos/${slug}${path}`, {
      ...init,
      headers: { "user-agent": "Albireo-Workspace/2.0", accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers || {}) },
    });
    const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) throw new Error(`GitHub ${path.split("?")[0] || "repo"} → ${r.status}: ${String(j.message || "request failed")}`);
    return j;
  };
}

/** Commits the changed files on top of the base branch (blobs → tree → commit → ref) via the GitHub API. */
export async function pushBranchHostSide(i: CreatePrInput): Promise<{ branch: string; base: string; url: string; slug: string }> {
  const slug = repoSlug(i.repo);
  if (!slug) throw new Error("This session is not linked to a GitHub repository. Import a repo to push branches and open pull requests.");
  if (!i.files.length) throw new Error("There are no changes to commit.");
  const gh = client(slug, i.token, i.fetch);
  const repo = await gh("");
  const base = i.base || String(repo.default_branch || "main");
  const ref = await gh(`/git/ref/heads/${encodeURIComponent(base)}`);
  const baseSha = String((ref.object as Record<string, unknown>)?.sha || "");
  const baseCommit = await gh(`/git/commits/${baseSha}`);
  const tree: Array<Record<string, unknown>> = [];
  for (const file of i.files.slice(0, 300)) {
    if (file.content === null) tree.push({ path: file.path, mode: "100644", type: "blob", sha: null });
    else {
      const blob = await gh("/git/blobs", { method: "POST", body: JSON.stringify({ content: file.content, encoding: "utf-8" }) });
      tree.push({ path: file.path, mode: "100644", type: "blob", sha: blob.sha });
    }
  }
  const newTree = await gh("/git/trees", { method: "POST", body: JSON.stringify({ base_tree: (baseCommit.tree as Record<string, unknown>)?.sha, tree }) });
  const commit = await gh("/git/commits", { method: "POST", body: JSON.stringify({ message: i.title, tree: newTree.sha, parents: [baseSha] }) });
  const branch = branchName(i.branch, i.seed);
  await gh("/git/refs", { method: "POST", body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: commit.sha }) });
  return { branch, base, slug, url: `https://github.com/${slug}/tree/${encodeURIComponent(branch)}` };
}

export async function createPullRequestHostSide(i: CreatePrInput): Promise<{ url: string; number: number; branch: string }> {
  const pushed = await pushBranchHostSide(i);
  const gh = client(pushed.slug, i.token, i.fetch);
  const pr = await gh("/pulls", {
    method: "POST",
    body: JSON.stringify({ title: i.title, head: pushed.branch, base: pushed.base, body: i.body || "Opened from Albireo Workspace.", draft: i.draft === true }),
  });
  return { url: String(pr.html_url || ""), number: Number(pr.number || 0), branch: pushed.branch };
}
