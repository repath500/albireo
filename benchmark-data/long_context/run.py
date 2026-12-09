#!/usr/bin/env python3
"""Long-context multi-turn agentic benchmark: single model vs Albireo Fusion tier.

Unlike single-shot benchmarks, this runner executes a real multi-turn coding agent loop
with `read_file`, `grep_search`, `write_file`, and `run_tests` tools in an offline Docker
sandbox over a multi-file Python repository (~10-25k token conversations), measuring:
- Pass rate on public + held-out hidden tests
- Prompt cache hit rate (`cached_tokens / prompt_tokens`)
- Lead vs Sidekick turn share & escalation behavior
- Wall-clock latency & billed OpenRouter cost
"""
from __future__ import annotations

import argparse
import concurrent.futures
import contextlib
import datetime as dt
import json
import os
import re
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from statistics import median

from repo import REPO_FILES, TASKS

HERE = Path(__file__).resolve().parent
SITE = HERE.parents[1] / "site"
VEGA_GW = HERE.parent / "vega_stress" / "gateway.ts"
OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions"
IMAGE = "python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016"

TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "read_file",
            "description": "Read a file from the Helios Exchange repository.",
            "parameters": {
                "type": "object",
                "properties": {"path": {"type": "string", "description": "Relative filename, e.g. storage.py"}},
                "required": ["path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "grep_search",
            "description": "Search across repository files for a regex pattern.",
            "parameters": {
                "type": "object",
                "properties": {"pattern": {"type": "string"}},
                "required": ["pattern"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "write_file",
            "description": "Overwrite a Python file in the workspace with complete, updated contents.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Relative filename, e.g. storage.py"},
                    "content": {"type": "string", "description": "Full file contents"},
                },
                "required": ["path", "content"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "run_tests",
            "description": "Run the public unit test suite in the sandbox and return stdout/stderr + exit code.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
]

# Build a realistic long-context system prompt (> 4,000 tokens baseline + grows to 15-25k across turns)
def build_system_prompt() -> str:
    sections = [
        "You are a senior staff engineer working on the Helios Exchange Engine.",
        "Use `read_file`, `grep_search`, `write_file`, and `run_tests` to inspect, fix, and verify the code.",
        "Rules: (1) Never use float for prices/quantities—always use `Decimal` via `q()`. "
        "(2) Always run `run_tests` after your edits until all public tests pass with exit code 0. "
        "(3) When all public tests pass, stop calling tools and write a concise summary of your changes.",
        "\n--- REPOSITORY SNAPSHOT (FOR REFERENCE; USE TOOLS TO INSPECT & EDIT) ---",
    ]
    for name, content in REPO_FILES.items():
        sections.append(f"\n### FILE: {name}\n```\n{content}\n```")
    return "\n".join(sections)


SYSTEM_PROMPT = build_system_prompt()


@contextlib.contextmanager
def local_gateway(key: str):
    with tempfile.TemporaryDirectory(prefix="longctx-gw-") as directory:
        bundle = Path(directory) / "gateway.mjs"
        subprocess.run(
            [SITE / "node_modules/.bin/esbuild", VEGA_GW, "--bundle", "--platform=node",
             "--format=esm", f"--outfile={bundle}", "--log-level=error"],
            check=True,
        )
        with subprocess.Popen(
            ["node", bundle], stdout=subprocess.PIPE, text=True,
            env={**os.environ, "OPENROUTER_API_KEY": key},
        ) as proc:
            try:
                url = proc.stdout.readline().strip()
                if not url.startswith("http://127.0.0.1:"):
                    raise RuntimeError("Local gateway failed to start")
                yield url
            finally:
                proc.terminate()


def run_docker_unittest(workspace: Path, test_code: str, label: str) -> tuple[int, str]:
    test_file = workspace / f"_test_{label}.py"
    test_file.write_text(test_code, encoding="utf-8")
    name = f"lc-test-{uuid.uuid4().hex[:10]}"
    cmd = [
        "docker", "run", "--rm", "--name", name,
        "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL",
        "--security-opt=no-new-privileges", "--user=65534:65534", "--pids-limit=64",
        "--memory=256m", "--cpus=1", "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777",
        "--mount", f"type=bind,source={workspace},target=/work,readonly",
        "-w", "/work", IMAGE, "python", "-B", "-m", "unittest", "-v", f"_test_{label}.py",
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
        out = (proc.stdout + "\n" + proc.stderr).strip()
        return proc.returncode, out[-4000:]
    except subprocess.TimeoutExpired:
        subprocess.run(["docker", "rm", "-f", name], capture_output=True, timeout=10)
        return 124, "Test execution timed out after 20s"
    finally:
        test_file.unlink(missing_ok=True)


def call_llm(
    url: str,
    api_key: str,
    model: str,
    messages: list[dict],
    *,
    is_fusion: bool,
    dial: str,
    session_id: str,
    max_tokens: int = 16384,
) -> dict:
    payload = {
        "model": model,
        "messages": messages,
        "tools": TOOLS,
        "tool_choice": "auto",
        "max_tokens": max_tokens,
        "reasoning": {"effort": "medium", "exclude": True},
        "usage": {"include": True},
        "stream": False,
    }
    headers = {
        "Content-Type": "application/json",
        "User-Agent": "Albireo-LongCtx-Bench/1.0",
        "Authorization": f"Bearer {api_key}",
        "HTTP-Referer": "https://albireo.founder2app.workers.dev",
        "X-Title": "Albireo Long-Context Benchmark",
    }
    if is_fusion:
        headers["x-albireo-dial"] = dial
        headers["x-albireo-session"] = session_id
    req = urllib.request.Request(url, json.dumps(payload).encode(), headers, method="POST")
    t0 = time.monotonic()
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=240) as resp:
                data = json.load(resp)
                rh = resp.headers
            break
        except urllib.error.HTTPError as e:
            detail = e.read(500).decode(errors="replace")
            if e.code not in {429, 502, 503, 504} or attempt == 2:
                raise RuntimeError(f"HTTP {e.code}: {detail}") from None
            time.sleep(2 ** attempt)
    elapsed = round(time.monotonic() - t0, 3)
    choice = (data.get("choices") or [{}])[0]
    msg = choice.get("message") or {}
    usage = data.get("usage") or {}
    return {
        "message": msg,
        "finish_reason": choice.get("finish_reason"),
        "provider": data.get("provider"),
        "model": rh.get("x-albireo-model", data.get("model", model)),
        "role": rh.get("x-albireo-role", "lead"),
        "reason": rh.get("x-albireo-reason", "solo"),
        "effort": rh.get("x-albireo-effort", "medium"),
        "cache_injected": rh.get("x-albireo-cache-injected", "0"),
        "fallback": rh.get("x-albireo-fallback"),
        "usage": usage,
        "latency_seconds": elapsed,
    }


def run_task(task: dict, arm: str, cfg: dict, gw_url: str, or_key: str, max_turns: int = 8) -> dict:
    is_fusion = arm == "fusion"
    url = gw_url if is_fusion else OPENROUTER_URL
    api_key = "alb_benchmark_local" if is_fusion else or_key
    model = cfg["pair"] if is_fusion else cfg["baseline"]
    session_id = f"lc-{arm}-{task['id']}-{uuid.uuid4().hex[:6]}"

    with tempfile.TemporaryDirectory(prefix=f".lc-{task['id']}-{arm}-", dir=HERE) as td:
        ws = Path(td)
        ws.chmod(0o755)
        for fname, content in REPO_FILES.items():
            (ws / fname).write_text(content, encoding="utf-8")

        messages: list[dict] = [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": task["prompt"]},
        ]
        turns = []
        t_start = time.monotonic()
        err_msg = None

        for turn_idx in range(1, max_turns + 1):
            try:
                res = call_llm(url, api_key, model, messages, is_fusion=is_fusion, dial=cfg["dial"], session_id=session_id)
            except Exception as exc:
                err_msg = str(exc)
                break

            msg = res["message"]
            tool_calls = msg.get("tool_calls") or []
            turns.append({
                "turn": turn_idx,
                "model": res["model"],
                "role": res["role"],
                "reason": res["reason"],
                "effort": res["effort"],
                "cache_injected": res["cache_injected"],
                "fallback": res["fallback"],
                "provider": res["provider"],
                "latency_seconds": res["latency_seconds"],
                "tool_calls": [tc.get("function", {}).get("name") for tc in tool_calls],
                "usage": res["usage"],
            })

            assistant_msg: dict = {"role": "assistant", "content": msg.get("content") or ""}
            if tool_calls:
                assistant_msg["tool_calls"] = tool_calls
            messages.append(assistant_msg)

            if not tool_calls:
                break

            for tc in tool_calls:
                tc_id = tc.get("id") or f"call_{turn_idx}"
                fn = tc.get("function") or {}
                name = fn.get("name", "")
                try:
                    args = json.loads(fn.get("arguments") or "{}")
                except json.JSONDecodeError:
                    args = {}

                if name == "read_file":
                    p = ws / Path(str(args.get("path", ""))).name
                    out = p.read_text(encoding="utf-8") if p.exists() else f"File not found: {p.name}"
                elif name == "grep_search":
                    pat = str(args.get("pattern", ""))
                    hits = []
                    for f in sorted(ws.glob("*")):
                        if f.is_file() and not f.name.startswith("_test_"):
                            for ln, line in enumerate(f.read_text(encoding="utf-8").splitlines(), 1):
                                if re.search(pat, line):
                                    hits.append(f"{f.name}:{ln}: {line}")
                    out = "\n".join(hits[:80]) if hits else "(no matches)"
                elif name == "write_file":
                    p = ws / Path(str(args.get("path", ""))).name
                    if p.name in REPO_FILES and p.name.endswith(".py"):
                        p.write_text(str(args.get("content", "")), encoding="utf-8")
                        out = f"Wrote {p.name} ({len(str(args.get('content', '')))} bytes)"
                    else:
                        out = f"Refused to write unknown file: {p.name}"
                elif name == "run_tests":
                    rc, test_out = run_docker_unittest(ws, task["public_test"], "public")
                    out = f"exit code {rc}\n{test_out}"
                else:
                    out = f"Unknown tool: {name}"

                messages.append({"role": "tool", "tool_call_id": tc_id, "name": name, "content": out})

        # Final grading in Docker (public + held-out hidden tests)
        pub_rc, pub_out = run_docker_unittest(ws, task["public_test"], "public")
        hid_rc, hid_out = run_docker_unittest(ws, task["hidden_test"], "hidden")
        total_secs = round(time.monotonic() - t_start, 3)

    passed = err_msg is None and pub_rc == 0 and hid_rc == 0
    prompt_toks = sum((t["usage"].get("prompt_tokens") or 0) for t in turns)
    cached_toks = sum(((t["usage"].get("prompt_tokens_details") or {}).get("cached_tokens") or 0) for t in turns)
    comp_toks = sum((t["usage"].get("completion_tokens") or 0) for t in turns)
    cost = sum((t["usage"].get("cost") or 0.0) for t in turns)
    print(
        f"{task['id']:24s} {arm:6s} pass={str(passed):5s} turns={len(turns)} "
        f"pub={pub_rc} hid={hid_rc} cost=${cost:.4f} cache={cached_toks}/{prompt_toks} "
        f"time={total_secs:.1f}s routes={[t['reason'] for t in turns]}",
        flush=True,
    )
    return {
        "task_id": task["id"],
        "arm": arm,
        "passed": passed,
        "public_rc": pub_rc,
        "hidden_rc": hid_rc,
        "error": err_msg,
        "runtime_seconds": total_secs,
        "turns": turns,
        "prompt_tokens": prompt_toks,
        "cached_tokens": cached_toks,
        "completion_tokens": comp_toks,
        "cost_usd": round(cost, 6),
    }


def summarize(rows: list[dict]) -> dict:
    turns = [t for r in rows for t in r["turns"]]
    passed = sum(r["passed"] for r in rows)
    cost = sum(r["cost_usd"] for r in rows)
    prompt = sum(r["prompt_tokens"] for r in rows)
    cached = sum(r["cached_tokens"] for r in rows)
    comp = sum(r["completion_tokens"] for r in rows)
    lead_turns = sum(1 for t in turns if t["role"] == "lead")
    side_turns = sum(1 for t in turns if t["role"] == "sidekick")
    return {
        "tasks": len(rows),
        "passed": passed,
        "turns": len(turns),
        "lead_turns": lead_turns,
        "sidekick_turns": side_turns,
        "sidekick_share_pct": round(100 * side_turns / max(1, len(turns)), 1),
        "prompt_tokens": prompt,
        "cached_tokens": cached,
        "cache_hit_pct": round(100 * cached / max(1, prompt), 1),
        "completion_tokens": comp,
        "total_cost_usd": round(cost, 6),
        "cost_per_pass_usd": round(cost / passed, 6) if passed else None,
        "median_task_seconds": round(median(r["runtime_seconds"] for r in rows), 2) if rows else None,
    }


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--baseline", default="google/gemini-4-neon")
    p.add_argument("--pair", default="albireo/deneb")
    p.add_argument("--dial", default="balanced", choices=["eco", "balanced", "max"])
    p.add_argument("--output", required=True, type=Path)
    p.add_argument("--max-turns", default=8, type=int)
    p.add_argument("--self-check", action="store_true", help="Verify Docker sandbox fails cleanly on unmodified repo")
    opts = p.parse_args()

    if opts.self_check:
        with tempfile.TemporaryDirectory(prefix=".lc-check-", dir=HERE) as td:
            ws = Path(td)
            ws.chmod(0o755)
            for fname, content in REPO_FILES.items():
                (ws / fname).write_text(content, encoding="utf-8")
            for task in TASKS:
                prc, pout = run_docker_unittest(ws, task["public_test"], "public")
                hrc, hout = run_docker_unittest(ws, task["hidden_test"], "hidden")
                print(f"self-check {task['id']:24s}: public_rc={prc} hidden_rc={hrc} (expected 1)")
                assert prc == 1 and hrc == 1, f"{task['id']} unexpected rc: pub={prc} ({pout[:200]}) hid={hrc} ({hout[:200]})"
        print(f"System prompt length: {len(SYSTEM_PROMPT)} chars (~{len(SYSTEM_PROMPT)//4} tokens)")
        return

    key = os.environ.get("OPENROUTER_API_KEY")
    if not key:
        p.error("OPENROUTER_API_KEY must be set")
    opts.output.mkdir(parents=True, exist_ok=True)
    cfg = {"baseline": opts.baseline, "pair": opts.pair, "dial": opts.dial}

    with local_gateway(key) as gw_url:
        started = dt.datetime.now(dt.timezone.utc).isoformat()
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            futs = [
                pool.submit(run_task, task, arm, cfg, gw_url, key, opts.max_turns)
                for task in TASKS
                for arm in ("solo", "fusion")
            ]
            rows = [f.result() for f in concurrent.futures.as_completed(futs)]

    rows.sort(key=lambda r: (r["task_id"], r["arm"]))
    report = {
        "started_utc": started,
        "finished_utc": dt.datetime.now(dt.timezone.utc).isoformat(),
        "baseline": opts.baseline,
        "pair": opts.pair,
        "dial": opts.dial,
        "system_prompt_chars": len(SYSTEM_PROMPT),
        "summary": {
            "solo": summarize([r for r in rows if r["arm"] == "solo"]),
            "fusion": summarize([r for r in rows if r["arm"] == "fusion"]),
        },
        "results": rows,
    }
    (opts.output / "summary.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report["summary"], indent=2), flush=True)


if __name__ == "__main__":
    main()
