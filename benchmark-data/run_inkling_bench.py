#!/usr/bin/env python3
"""
Albireo Live Benchmark:
  Solo:   thinkingmachines/inkling-2-small (up to 2 attempts with test feedback)
  Fusion: thinkingmachines/inkling-2-small (Lead) + thinkingmachines/inkling-2-mini (Sidekick)
          (Sidekick attempts first -> real unit tests -> escalate to Lead with traceback on failure)

Reads OPENROUTER_API_KEY from environment. Never hardcodes secrets.
Writes full reproducible JSON results to bench/results_inkling.json.
"""

import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

API_KEY = os.environ.get("OPENROUTER_API_KEY", "").strip()
if not API_KEY:
    print("ERROR: set OPENROUTER_API_KEY in environment", file=sys.stderr)
    sys.exit(1)

LEAD_MODEL = "thinkingmachines/inkling-2-small"
SIDEKICK_MODEL = "thinkingmachines/inkling-2-mini"

# Standard OpenRouter list pricing ($ per 1M tokens) from lab-editions-pricing-standard.json
PRICES = {
    LEAD_MODEL: {"in": 0.15, "out": 0.50},
    SIDEKICK_MODEL: {"in": 0.025, "out": 0.10},
}

TASKS = [
    {
        "id": "01_merge_intervals",
        "difficulty": "easy",
        "prompt": (
            "Write a Python function `merge_intervals(intervals: list[tuple[int, int]]) -> list[tuple[int, int]]` "
            "that merges all overlapping or adjacent (touching, e.g. (1,3) and (3,5)) closed intervals and returns them sorted by start."
        ),
        "tests": """
assert merge_intervals([]) == []
assert merge_intervals([(5, 7), (1, 3), (2, 6)]) == [(1, 7)]
assert merge_intervals([(1, 2), (2, 3), (4, 5)]) == [(1, 3), (4, 5)]
assert merge_intervals([(1, 10), (2, 3), (4, 5)]) == [(1, 10)]
assert merge_intervals([(-5, -1), (-2, 0), (3, 3)]) == [(-5, 0), (3, 3)]
""",
    },
    {
        "id": "02_lru_cache",
        "difficulty": "easy",
        "prompt": (
            "Write a Python class `LRUCache(capacity: int)` with `get(key: str) -> int | None` and `put(key: str, value: int) -> None`. "
            "Evict the least recently used key when inserting past capacity. Updating an existing key refreshes its recency. "
            "If capacity <= 0, `put` is a no-op and `get` always returns None."
        ),
        "tests": """
c = LRUCache(2)
c.put("a", 1); c.put("b", 2)
assert c.get("a") == 1
c.put("c", 3)
assert c.get("b") is None
assert c.get("a") == 1 and c.get("c") == 3
c.put("c", 30)
c.put("d", 4)
assert c.get("a") is None and c.get("c") == 30 and c.get("d") == 4
z = LRUCache(0); z.put("x", 1); assert z.get("x") is None
""",
    },
    {
        "id": "03_semver_sort",
        "difficulty": "easy",
        "prompt": (
            "Write a Python function `sort_semver(versions: list[str]) -> list[str]` that sorts Semantic Versioning 2.0.0 strings "
            "in ascending order (handling MAJOR.MINOR.PATCH, optional `-prerelease` dot-separated identifiers where numeric identifiers "
            "compare numerically and are lower than alphanumeric, pre-release < normal release, and ignoring `+build` metadata for precedence)."
        ),
        "tests": """
inp = ["1.0.0", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "2.0.0", "1.10.0", "1.2.0"]
exp = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.2.0", "1.10.0", "2.0.0"]
assert sort_semver(inp) == exp
assert sort_semver(["1.0.0+20130313", "1.0.0-alpha+001"]) == ["1.0.0-alpha+001", "1.0.0+20130313"]
""",
    },
    {
        "id": "04_token_bucket",
        "difficulty": "medium",
        "prompt": (
            "Write a Python class `TokenBucket(rate_per_sec: float, capacity: float)` with method "
            "`allow(cost: float, now: float) -> bool`. Tokens start full at `capacity` at the first call's `now`. "
            "Before checking `cost`, refill `(now - last_now) * rate_per_sec` capped at `capacity` (never go backwards if `now < last_now`). "
            "If tokens >= cost, deduct cost and return True; else do not deduct and return False."
        ),
        "tests": """
tb = TokenBucket(rate_per_sec=2.0, capacity=5.0)
assert tb.allow(3.0, 10.0) is True
assert tb.allow(3.0, 10.0) is False
assert tb.allow(2.0, 10.0) is True
assert tb.allow(1.0, 10.4) is False
assert tb.allow(1.0, 10.5) is True
assert tb.allow(5.0, 20.0) is True
assert tb.allow(1.0, 19.0) is False
""",
    },
    {
        "id": "05_topo_sort_cycle",
        "difficulty": "medium",
        "prompt": (
            "Write a Python function `topo_sort(deps: dict[str, list[str]]) -> list[str]` where `deps[node]` lists nodes that "
            "`node` depends on (must appear BEFORE `node`). Return the lexicographically smallest valid topological ordering "
            "(Kahn's algorithm with min-heap). Include nodes that appear only as dependencies. Raise `ValueError` if a cycle exists."
        ),
        "tests": """
assert topo_sort({"b": ["a"], "c": ["a"], "d": ["b", "c"]}) == ["a", "b", "c", "d"]
assert topo_sort({"z": [], "a": [], "m": ["z"]}) == ["a", "z", "m"]
assert topo_sort({"c": ["b"], "b": ["a"]}) == ["a", "b", "c"]
try:
    topo_sort({"a": ["b"], "b": ["a"]})
    assert False, "expected ValueError"
except ValueError:
    pass
""",
    },
    {
        "id": "06_rle_escape",
        "difficulty": "medium",
        "prompt": (
            "Write `rle_encode(s: str) -> str` and `rle_decode(s: str) -> str` that faithfully round-trip ANY ASCII string "
            "(including digits, backslashes, empty strings, and single characters). Use your own unambiguous escaping format, "
            "and ensure runs of >= 4 identical characters actually compress shorter than the raw run."
        ),
        "tests": """
cases = ["", "a", "abc", "12345", "aaaaaaa", "111111111122222", "\\\\\\\\a10b", "aaabbbccccdddddeeeee11111", "0\\0\\999999"]
for c in cases:
    enc = rle_encode(c)
    assert rle_decode(enc) == c, f"failed on {c!r} -> {enc!r}"
assert len(rle_encode("a" * 50)) < 15
""",
    },
    {
        "id": "07_glob_match",
        "difficulty": "medium",
        "prompt": (
            "Write a Python function `glob_match(pattern: str, path: str) -> bool` supporting: "
            "`?` (any single char except `/`), `*` (zero or more chars except `/`), and `**` (zero or more path segments, "
            "including matching zero segments like `a/**/b` matching `a/b`). Do NOT use `fnmatch` or `pathlib`."
        ),
        "tests": """
assert glob_match("src/*.ts", "src/index.ts") is True
assert glob_match("src/*.ts", "src/a/index.ts") is False
assert glob_match("src/**/*.ts", "src/index.ts") is True
assert glob_match("src/**/*.ts", "src/a/b/index.ts") is True
assert glob_match("a/**/b/*.py", "a/b/test.py") is True
assert glob_match("a/**/b/*.py", "a/x/y/b/test.py") is True
assert glob_match("file?.txt", "file1.txt") is True
assert glob_match("file?.txt", "file/.txt") is False
assert glob_match("**", "a/b/c") is True
""",
    },
    {
        "id": "08_expr_eval",
        "difficulty": "hard",
        "prompt": (
            "Write a Python function `eval_expr(expr: str) -> float` that parses and evaluates arithmetic expressions with "
            "`+`, `-`, `*`, `/`, right-associative `^` (exponentiation, higher precedence than `*`/`/`), unary `-` and `+`, "
            "nested parentheses, and floats/ints—WITHOUT using `eval`, `exec`, or `ast`. "
            "Note: `-2^2` should follow standard math precedence `-(2^2) = -4`, and `2^3^2 = 2^(3^2) = 512`. Raise `ValueError` on invalid syntax or division by zero."
        ),
        "tests": """
assert abs(eval_expr("2 + 3 * 4") - 14) < 1e-9
assert abs(eval_expr("(2 + 3) * 4") - 20) < 1e-9
assert abs(eval_expr("2^3^2") - 512) < 1e-9
assert abs(eval_expr("-2^2") - (-4)) < 1e-9
assert abs(eval_expr("(-2)^2") - 4) < 1e-9
assert abs(eval_expr("10 / 4 + 1.5 * -2") - (-0.5)) < 1e-9
assert abs(eval_expr("--5 + +3") - 8) < 1e-9
for bad in ["2 +", "(1 + 2", "1 / 0", ""]:
    try:
        eval_expr(bad)
        assert False, f"expected ValueError for {bad!r}"
    except ValueError:
        pass
""",
    },
    {
        "id": "09_json_patch",
        "difficulty": "hard",
        "prompt": (
            "Write a Python function `apply_patch(doc, ops: list[dict])` implementing RFC 6902 JSON Patch for "
            "`add`, `remove`, `replace`, `move`, and `test` operations on JSON-compatible dicts/lists/primitives. "
            "Support JSON Pointer escaping (`~1` -> `/`, `~0` -> `~`) and `-` for list append. "
            "Do not mutate the input `doc`; raise `ValueError` if a `test` op fails or a target path is invalid."
        ),
        "tests": """
d = {"a": {"b": [1, 2]}, "x/y": 10}
r = apply_patch(d, [
    {"op": "test", "path": "/x~1y", "value": 10},
    {"op": "add", "path": "/a/b/-", "value": 3},
    {"op": "replace", "path": "/a/b/0", "value": 9},
    {"op": "move", "from": "/x~1y", "path": "/z"},
    {"op": "remove", "path": "/a/b/1"},
])
assert d == {"a": {"b": [1, 2]}, "x/y": 10}
assert r == {"a": {"b": [9, 3]}, "z": 10}
try:
    apply_patch(d, [{"op": "test", "path": "/x~1y", "value": 99}])
    assert False
except ValueError:
    pass
""",
    },
    {
        "id": "10_cron_next",
        "difficulty": "hard",
        "prompt": (
            "Write a Python function `next_cron(expr: str, after: tuple[int, int, int, int, int]) -> tuple[int, int, int, int, int]` "
            "where `after` is `(year, month, day, hour, minute)` and `expr` is a standard 5-field cron expression "
            "`minute hour dom month dow` (supporting `*`, `*/n`, `a-b`, `a-b/n`, comma lists; `dow` 0 or 7 = Sunday, 1 = Monday .. 6 = Saturday). "
            "Return the strictly next matching `(year, month, day, hour, minute)` after `after`. "
            "Follow standard Vixie cron semantics when both `dom` and `dow` are restricted (non-`*`): match if EITHER `dom` OR `dow` matches."
        ),
        "tests": """
assert next_cron("*/15 * * * *", (2026, 12, 7, 10, 0)) == (2026, 12, 7, 10, 15)
assert next_cron("30 2 29 2 *", (2026, 1, 1, 0, 0)) == (2028, 2, 29, 2, 30)
assert next_cron("0 9 * * 1-5", (2026, 12, 5, 10, 0)) == (2026, 12, 7, 9, 0)  # Sat Dec 5 -> Mon Dec 7
assert next_cron("0 0 15 * 1", (2026, 12, 7, 0, 0)) == (2026, 12, 14, 0, 0)   # Mon Dec 14 comes before Tue Dec 15 (OR semantics)
""",
    },
    {
        "id": "11_mini_diff",
        "difficulty": "hard",
        "prompt": (
            "Write `apply_unified_diff(original: str, patch: str) -> str` that applies a standard unified diff "
            "(containing one or more `@@ -old_start,old_count +new_start,new_count @@` hunks, context lines `' '`, "
            "deletions `'-'`, additions `'+'`, optional `---`/`+++` headers) to `original`. "
            "Raise `ValueError` if context/deleted lines do not match `original`."
        ),
        "tests": """
orig = "a\\nb\\nc\\nd\\ne\\nf\\n"
patch = '''--- a/f.txt
+++ b/f.txt
@@ -1,3 +1,4 @@
 a
-b
+B1
+B2
 c
@@ -5,2 +6,2 @@
 e
-f
+F
'''
assert apply_unified_diff(orig, patch) == "a\\nB1\\nB2\\nc\\nd\\ne\\nF\\n"
try:
    apply_unified_diff("x\\ny\\n", "@@ -1,2 +1,2 @@\\n a\\n-b\\n+c\\n")
    assert False
except ValueError:
    pass
""",
    },
    {
        "id": "12_dijkstra_k_stops",
        "difficulty": "medium",
        "prompt": (
            "Write a Python function `cheapest_route(n: int, edges: list[tuple[int, int, int]], src: int, dst: int, max_stops: int) -> int` "
            "where `edges` are `(u, v, cost)` directed edges, returning the minimum cost from `src` to `dst` using at most `max_stops` intermediate nodes "
            "(i.e., at most `max_stops + 1` edges). Return `-1` if unreachable."
        ),
        "tests": """
edges = [(0, 1, 100), (1, 2, 100), (2, 0, 100), (1, 3, 600), (2, 3, 200)]
assert cheapest_route(4, edges, 0, 3, 1) == 700
assert cheapest_route(4, edges, 0, 3, 2) == 400
assert cheapest_route(4, edges, 0, 3, 0) == -1
assert cheapest_route(3, [(0, 1, 1), (1, 2, 1), (0, 2, 5)], 0, 2, 1) == 2
assert cheapest_route(2, [], 0, 0, 0) == 0
""",
    },
]


def call_openrouter(model: str, messages: list[dict]) -> dict:
    payload = json.dumps({
        "model": model,
        "messages": messages,
        "temperature": 0.0,
        "max_tokens": 2048,
    }).encode("utf-8")
    req = urllib.request.Request(
        "https://openrouter.ai/api/v1/chat/completions",
        data=payload,
        headers={
            "Authorization": f"Bearer {API_KEY}",
            "Content-Type": "application/json",
            "HTTP-Referer": "https://albireo.founder2app.workers.dev",
            "X-Title": "Albireo Inkling Benchmark",
        },
        method="POST",
    )
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {e.code} for {model}: {body[:300]}") from e
    dt = time.perf_counter() - t0
    msg = data["choices"][0]["message"]
    text = msg.get("content") or ""
    usage = data.get("usage") or {}
    pin = int(usage.get("prompt_tokens") or 0)
    pout = int(usage.get("completion_tokens") or 0)
    # Use OpenRouter's reported cost if present, else compute from standard rates
    cost = usage.get("cost")
    if cost is None:
        r = PRICES[model]
        cost = (pin * r["in"] + pout * r["out"]) / 1_000_000.0
    return {
        "model": model,
        "text": text,
        "prompt_tokens": pin,
        "completion_tokens": pout,
        "cost_usd": float(cost),
        "latency_s": round(dt, 3),
    }


def extract_code(text: str) -> str:
    blocks = re.findall(r"```(?:python)?\s*\n(.*?)```", text, flags=re.S | re.I)
    if blocks:
        return max(blocks, key=len).strip()
    return text.strip()


def run_tests(code: str, tests: str) -> tuple[bool, str]:
    with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False) as f:
        f.write(code + "\n\n" + tests + "\nprint('__ALL_TESTS_PASSED__')\n")
        path = f.name
    try:
        proc = subprocess.run(
            [sys.executable, path],
            capture_output=True,
            text=True,
            timeout=5,
        )
        ok = proc.returncode == 0 and "__ALL_TESTS_PASSED__" in proc.stdout
        err = (proc.stderr or proc.stdout).strip()
        return ok, err[-800:]
    except subprocess.TimeoutExpired:
        return False, "TimeoutError: execution exceeded 5s"
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


SYS = "You are an expert Python engineer. Return ONLY clean, self-contained Python 3 code inside a single ```python``` block. No explanations."


def run_task(task: dict, mode: str) -> dict:
    assert mode in ("solo", "fusion")
    first_model = LEAD_MODEL if mode == "solo" else SIDEKICK_MODEL
    second_model = LEAD_MODEL

    calls = []
    # Attempt 1
    msgs1 = [
        {"role": "system", "content": SYS},
        {"role": "user", "content": task["prompt"]},
    ]
    c1 = call_openrouter(first_model, msgs1)
    calls.append({"attempt": 1, "role": "lead" if mode == "solo" else "sidekick", **{k: v for k, v in c1.items() if k != "text"}})
    code1 = extract_code(c1["text"])
    ok1, err1 = run_tests(code1, task["tests"])
    if ok1:
        return {
            "task_id": task["id"],
            "difficulty": task["difficulty"],
            "passed": True,
            "attempts": 1,
            "escalated": False,
            "calls": calls,
            "total_cost_usd": sum(c["cost_usd"] for c in calls),
            "total_latency_s": round(sum(c["latency_s"] for c in calls), 3),
            "total_prompt_tokens": sum(c["prompt_tokens"] for c in calls),
            "total_completion_tokens": sum(c["completion_tokens"] for c in calls),
        }

    # Attempt 2 (retry on Lead with stripped handoff: task + previous code + exact traceback)
    msgs2 = [
        {"role": "system", "content": SYS},
        {
            "role": "user",
            "content": (
                f"Task:\n{task['prompt']}\n\n"
                f"Previous attempt failed unit tests:\n```python\n{code1}\n```\n\n"
                f"Error output:\n```\n{err1}\n```\n\n"
                "Fix the implementation and return ONLY the corrected Python code in a single ```python``` block."
            ),
        },
    ]
    c2 = call_openrouter(second_model, msgs2)
    calls.append({"attempt": 2, "role": "lead", **{k: v for k, v in c2.items() if k != "text"}})
    code2 = extract_code(c2["text"])
    ok2, err2 = run_tests(code2, task["tests"])
    return {
        "task_id": task["id"],
        "difficulty": task["difficulty"],
        "passed": ok2,
        "attempts": 2,
        "escalated": (mode == "fusion"),
        "error": "" if ok2 else err2,
        "calls": calls,
        "total_cost_usd": sum(c["cost_usd"] for c in calls),
        "total_latency_s": round(sum(c["latency_s"] for c in calls), 3),
        "total_prompt_tokens": sum(c["prompt_tokens"] for c in calls),
        "total_completion_tokens": sum(c["completion_tokens"] for c in calls),
    }


def summarize(results: list[dict]) -> dict:
    n = len(results)
    passed = sum(1 for r in results if r["passed"])
    pass1 = sum(1 for r in results if r["passed"] and r["attempts"] == 1)
    esc = sum(1 for r in results if r["escalated"])
    cost = sum(r["total_cost_usd"] for r in results)
    lat = sum(r["total_latency_s"] for r in results)
    pin = sum(r["total_prompt_tokens"] for r in results)
    pout = sum(r["total_completion_tokens"] for r in results)
    return {
        "tasks": n,
        "passed": passed,
        "pass_rate_pct": round(100.0 * passed / n, 1),
        "pass_at_1": pass1,
        "escalated": esc,
        "total_cost_usd": round(cost, 6),
        "total_latency_s": round(lat, 2),
        "avg_latency_s": round(lat / n, 2),
        "prompt_tokens": pin,
        "completion_tokens": pout,
    }


def main():
    solo_res = []
    fusion_res = []
    for t in TASKS:
        print(f"=== {t['id']} ({t['difficulty']}) ===", flush=True)
        s = run_task(t, "solo")
        print(f"  SOLO   pass={s['passed']} att={s['attempts']} cost=${s['total_cost_usd']:.5f} lat={s['total_latency_s']}s", flush=True)
        f = run_task(t, "fusion")
        print(f"  FUSION pass={f['passed']} att={f['attempts']} esc={f['escalated']} cost=${f['total_cost_usd']:.5f} lat={f['total_latency_s']}s", flush=True)
        solo_res.append(s)
        fusion_res.append(f)

    out = {
        "benchmark": "Albireo Inkling-2-Small Solo vs Inkling-2-Small + Inkling-2-Mini Fusion",
        "date": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "lead_model": LEAD_MODEL,
        "sidekick_model": SIDEKICK_MODEL,
        "solo_summary": summarize(solo_res),
        "fusion_summary": summarize(fusion_res),
        "solo": solo_res,
        "fusion": fusion_res,
    }
    p = Path(__file__).parent / "results_inkling.json"
    p.write_text(json.dumps(out, indent=2))
    print("\n=== SUMMARY ===")
    print("SOLO:  ", json.dumps(out["solo_summary"]))
    print("FUSION:", json.dumps(out["fusion_summary"]))
    if out["solo_summary"]["total_cost_usd"] > 0:
        sav = (1 - out["fusion_summary"]["total_cost_usd"] / out["solo_summary"]["total_cost_usd"]) * 100
        print(f"COST SAVINGS: {sav:.1f}%")


if __name__ == "__main__":
    main()
