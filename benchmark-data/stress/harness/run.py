#!/usr/bin/env python3
"""Paired benchmark: one model alone vs an Albireo Fusion pair, using Docker and live OpenRouter.

Defaults reproduce the Sonnet 5.5 vs albireo/vega runs; --baseline, --pair, --sidekick and --dial select others."""
import argparse
import concurrent.futures
import contextlib
import datetime as dt
import hashlib
import json
import os
import random
import re
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from statistics import median

from tasks import SYSTEM, TASKS
import verify

HERE = Path(__file__).resolve().parent
SITE = HERE.parents[1] / "site"
ENDPOINT = "https://openrouter.ai/api/v1/chat/completions"
SONNET = "anthropic/claude-sonnet-5.5"
VEGA = "albireo/vega"
QWEN = "qwen/qwen4-35b-a3b"
# Set from the command line in main().
CFG = {"baseline": SONNET, "pair": VEGA, "sidekick": QWEN, "dial": "balanced", "live_url": None, "solo_model": None}
IMAGE = "python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016"
MAX_TOKENS = 24_576
EFFORT = "medium"
TIMEOUT = 20
SEED = 801626
VERIFIER_TOOL = {
    "type": "function",
    "function": {
        "name": "read_verifier",
        "description": "Retrieve the local verifier results for the latest implementation",
        "parameters": {"type": "object", "properties": {}, "additionalProperties": False},
    },
}
BLOCK = re.compile(r"^```(?:python|py)?(?:[ \t]+([a-z0-9_]+\.py))?[ \t]*\r?\n(.*?)^```[ \t]*\r?$", re.M | re.S)


class InfrastructureError(RuntimeError):
    pass


@contextlib.contextmanager
def local_gateway(key):
    with tempfile.TemporaryDirectory(prefix="vega-gateway-") as directory:
        bundle = Path(directory) / "gateway.mjs"
        subprocess.run(
            [SITE / "node_modules/.bin/esbuild", HERE / "gateway.ts", "--bundle", "--platform=node",
             "--format=esm", f"--outfile={bundle}", "--log-level=error"],
            check=True,
        )
        with subprocess.Popen(
            ["node", bundle], stdout=subprocess.PIPE, text=True,
            env={**os.environ, "OPENROUTER_API_KEY": key},
        ) as process:
            try:
                url = process.stdout.readline().strip()
                if not url.startswith("http://127.0.0.1:"):
                    raise InfrastructureError("Gateway failed to bind")
                yield url
            finally:
                process.terminate()


def request(arm, vega_url, key, messages, *, max_tokens=MAX_TOKENS):
    use_live = bool(CFG.get("live_url"))
    solo_model = CFG.get("solo_model") or CFG["baseline"]
    payload = {
        "model": solo_model if arm == "solo" else CFG["pair"],
        "max_tokens": max_tokens,
        "reasoning": {"effort": EFFORT, "exclude": True},
        "usage": {"include": True},
        "messages": messages,
        "tools": [VERIFIER_TOOL],
        "tool_choice": "none",
        "stream": False,
    }
    opts = {
        "Content-Type": "application/json",
        "User-Agent": "Albireo-Benchmark/1.0",
        "Authorization": "Bearer " + (key if (arm == "solo" or use_live) else "alb_benchmark_local"),
        "HTTP-Referer": "https://albireo.founder2app.workers.dev",
        "X-Title": "Albireo Fusion",
    }
    if arm != "solo":
        opts["x-albireo-dial"] = CFG["dial"]
    elif use_live:
        opts["x-albireo-dial"] = "max"
        opts["x-albireo-effort"] = EFFORT
    req = urllib.request.Request(
        (vega_url if use_live else ENDPOINT) if arm == "solo" else vega_url, json.dumps(payload).encode(), opts, method="POST"
    )
    started = time.monotonic()
    for retry in range(3):
        try:
            with urllib.request.urlopen(req, timeout=360) as response:
                data = json.load(response)
                headers = response.headers
            break
        except urllib.error.HTTPError as error:
            if error.code not in {429, 502, 503, 504} or retry == 2:
                # Messages are returned by our gateway or OpenRouter. Keys are never included in the report.
                detail = error.read(700).decode(errors="replace").replace(key, "[redacted]")
                raise InfrastructureError(f"{arm} HTTP {error.code}: {detail}") from None
            time.sleep(2 ** retry)
        except (urllib.error.URLError, TimeoutError) as error:
            # A timeout may already have incurred spend; avoid reissuing it blindly.
            raise InfrastructureError(f"{arm} transport failure: {type(error).__name__}") from None
    if not data.get("choices"):
        raise InfrastructureError(f"{arm} returned no choices: {str(data.get('error'))[:350]}")
    choice = data["choices"][0]
    if choice.get("finish_reason") == "error":
        raise InfrastructureError(f"{arm} upstream generation error")
    usage = data.get("usage") or {}
    text = choice["message"].get("content") or ""
    if not isinstance(text, str):
        raise InfrastructureError(f"{arm} response content was not text")
    return {
        "text": text,
        "provider": data.get("provider"),
        "generation_id": data.get("id"),
        "response_model": data.get("model"),
        "model": headers.get("x-albireo-model", CFG["baseline"]),
        "role": headers.get("x-albireo-role", "lead"),
        "route": headers.get("x-albireo-reason", "solo"),
        "finish_reason": choice.get("finish_reason"),
        "native_finish_reason": choice.get("native_finish_reason"),
        "usage": usage,
        "latency_seconds": round(time.monotonic() - started, 3),
        "transport_retries": retry,
    }


def extract_files(task, text):
    blocks = BLOCK.findall(text)
    if len(blocks) != len(task.files):
        return None
    files = {}
    for filename, code in blocks:
        if not filename:
            first, _, tail = code.partition("\n")
            if first.strip() in task.files:
                filename, code = first.strip(), tail
            elif len(task.files) == 1:
                filename = task.files[0]
        if filename not in task.files or filename in files:
            return None
        files[filename] = code
    return files

def sandbox(task, files, phase):
    test_class = getattr(verify, task.id.capitalize())
    expected = sum(name.startswith(phase + "_") for name in dir(test_class))

    def fail(reason, diagnostic):
        return {"count": expected, "failures": [{"case": reason, "exception": diagnostic}], "passed_count": 0, "verifier_exit_code": 1}

    if files is None:
        return fail("submission_format", "Expected one named Python fence per requested file.")
    with tempfile.TemporaryDirectory(prefix=".vega-submission-", dir=HERE.parent) as directory:
        for name, code in files.items():
            (Path(directory) / name).write_text(code, encoding="utf-8")
        name = "vega-grade-" + uuid.uuid4().hex[:12]
        command = [
            "docker", "run", "--rm", "--name", name,
            "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL",
            "--security-opt=no-new-privileges", "--user=65534:65534", "--pids-limit=64",
            "--memory=256m", "--cpus=1", "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777",
            "--mount", f"type=bind,source={directory},target=/submission,readonly",
            "--mount", f"type=bind,source={HERE / 'grade.py'},target=/grader/grade.py,readonly",
            "--mount", f"type=bind,source={HERE / 'verify.py'},target=/grader/verify.py,readonly",
            "-w", "/submission", IMAGE, "python", "-BI", "/grader/grade.py", test_class.__name__, phase,
        ]
        # The sandbox can read only the mounted benchmark sources and submission, never run outputs or credentials.
        Path(directory).chmod(0o755)
        try:
            process = subprocess.run(command, capture_output=True, timeout=TIMEOUT)
        except subprocess.TimeoutExpired:
            subprocess.run(["docker", "rm", "-f", name], capture_output=True, timeout=10)
            return fail("sandbox_timeout", f"Verifier exceeded {TIMEOUT}s.")
        if process.returncode == 125:
            raise InfrastructureError(f"Docker could not start the verifier: {process.stderr.decode(errors='replace')[-500:]}")
        marker = process.stdout.decode(errors="replace").rpartition("\nGRADE_JSON:")[2]
        if process.returncode not in (0, 1) or not marker:
            return fail("submission_process", f"Verifier ended without a report (exit {process.returncode}).")
        result = json.loads(marker)
        if result["count"] != expected:
            raise InfrastructureError(f"{task.id}: test count mismatch for {phase}")
        result["passed_count"] = result["count"] - len(result["failures"])
        result["verifier_exit_code"] = process.returncode
        if bool(process.returncode) != bool(result["failures"]):
            raise InfrastructureError("Verifier report does not match its exit code")
        return result


def passed(grade):
    return not grade["failures"]


def run_case(task, arm, repeat, vega_url, key, directory):
    base = [{"role": "system", "content": SYSTEM}, {"role": "user", "content": task.prompt}]
    output = {"task": task.id, "arm": arm, "repeat": repeat, "prompt_chars": len(task.prompt), "calls": []}
    started = time.monotonic()
    messages = base
    for attempt in (1, 2):
        try:
            call = request(arm, vega_url, key, messages)
        except InfrastructureError as error:
            output["infrastructure_error"] = str(error)
            break
        files = extract_files(task, call["text"])
        public = sandbox(task, files, "public")
        call.update(attempt=attempt, public=public, files=files, output_sha256=hashlib.sha256(call["text"].encode()).hexdigest())
        output["calls"].append(call)
        if passed(public):
            break
        # The controller attaches genuine public test results as tool output. The hidden set is never fed back.
        report = f"Public verifier exit code {public['verifier_exit_code']}. Failed checks: " + json.dumps(
            public["failures"], ensure_ascii=False
        )
        messages = base + [
            {"role": "assistant", "content": call["text"], "tool_calls": [
                {"id": "call_verifier", "type": "function", "function": {"name": "read_verifier", "arguments": "{}"}}
            ]},
            {"role": "tool", "tool_call_id": "call_verifier", "content": report},
        ]
    output["runtime_seconds"] = round(time.monotonic() - started, 3)
    for call in output["calls"]:
        call["hidden"] = sandbox(task, call["files"], "hidden")
        call["passed"] = passed(call["public"]) and passed(call["hidden"])
    calls = output["calls"]
    output["passed"] = calls[-1]["passed"] if calls and not output.get("infrastructure_error") else None
    output["pass_at_1"] = calls[0]["passed"] if calls else None
    output["escalated"] = any(call["route"] == "stumble_escalation" and call["role"] == "lead"
                              for call in calls[1:]) and bool(calls and calls[0]["role"] == "sidekick")
    # An in-request handoff: the Sidekick's answer was unusable and the gateway re-sent it to the Lead.
    output["fallbacks"] = sum(call["route"] == "sidekick_fallback" for call in calls)
    path = directory / f"{repeat}-{task.id}-{arm}.json"
    path.with_suffix(".tmp").write_text(json.dumps(output, indent=2, ensure_ascii=False) + "\n")
    path.with_suffix(".tmp").replace(path)
    route = " → ".join(call["model"].split("/")[-1] for call in calls)
    grades = " → ".join(f"{c['public']['passed_count']}/{c['public']['count']} public, "
                        f"{c['hidden']['passed_count']}/{c['hidden']['count']} hidden" for c in calls)
    print(f"{repeat} {task.id:12} {arm:4} {output['passed']!s:5} {route} | {grades}"
          + (f" | {output['infrastructure_error']}" if output.get("infrastructure_error") else ""), flush=True)
    return output


def total_token(calls, *path):
    def value(call):
        field = call["usage"]
        for part in path:
            field = (field or {}).get(part)
        return field
    values = [value(call) for call in calls]
    return sum(x for x in values if x is not None) if any(x is not None for x in values) else None


def summary(results):
    calls = [call for result in results for call in result["calls"]]
    scored = [result for result in results if result["passed"] is not None]
    costs = [call["usage"].get("cost") for call in calls]
    cost = sum(costs) if all(x is not None for x in costs) and costs else None
    successes = sum(result["passed"] for result in scored)
    return {
        "cases": len(results), "scored": len(scored), "passed": successes,
        "pass_at_1": sum(result["pass_at_1"] is True for result in scored),
        "recovered_on_retry": sum(result["passed"] and not result["pass_at_1"] for result in scored),
        "escalations": sum(result["escalated"] for result in results),
        "escalation_recoveries": sum(result["escalated"] and result["passed"] is True for result in results),
        "calls": len(calls),
        "lead_calls": sum(call["role"] == "lead" for call in calls),
        "sidekick_calls": sum(call["role"] == "sidekick" for call in calls),
        "sidekick_fallbacks": sum(result.get("fallbacks", 0) for result in results),
        "reached_output_limit": sum(call["finish_reason"] == "length" for call in calls),
        "prompt_tokens": total_token(calls, "prompt_tokens"),
        "completion_tokens": total_token(calls, "completion_tokens"),
        "reasoning_tokens": total_token(calls, "completion_tokens_details", "reasoning_tokens"),
        "cache_read_tokens": total_token(calls, "prompt_tokens_details", "cached_tokens"),
        "upstream_cost_usd": round(cost, 8) if cost is not None else None,
        "cost_per_pass_usd": round(cost / successes, 8) if cost is not None and successes else None,
        "median_task_seconds": round(median(result["runtime_seconds"] for result in scored), 3) if scored else None,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rounds", default=2, type=int, choices=range(1, 6))
    parser.add_argument("--jobs", default=4, type=int, choices=range(1, 9))
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--preflight", action="store_true", help="Check all three inference paths without running the suite")
    parser.add_argument("--baseline", default=SONNET, help="Model called directly in the solo arm (normally the pair's Lead)")
    parser.add_argument("--pair", default=VEGA, help="Albireo model id for the Fusion arm")
    parser.add_argument("--sidekick", default=QWEN, help="The pair's Sidekick model id, for the preflight")
    parser.add_argument("--dial", default="balanced", choices=["eco", "balanced", "max"])
    parser.add_argument("--live-url", default=None, help="Call a live Albireo Worker /v1/chat/completions endpoint instead of local_gateway")
    parser.add_argument("--solo-model", default=None, help="Albireo model id for solo arm when using --live-url (e.g. albireo/sky)")
    parser.add_argument("--albireo-key-file", default=None, type=Path, help="File containing an alb_... key for --live-url")
    opts = parser.parse_args()
    CFG.update(baseline=opts.baseline, pair=opts.pair, sidekick=opts.sidekick, dial=opts.dial, live_url=opts.live_url, solo_model=opts.solo_model)
    if opts.live_url:
        if opts.albireo_key_file:
            key = opts.albireo_key_file.read_text().strip()
        else:
            key = os.environ.get("ALBIREO_API_KEY", "")
        if not key:
            parser.error("set --albireo-key-file or ALBIREO_API_KEY when using --live-url")
    else:
        key = os.environ.get("OPENROUTER_API_KEY")
        if not key:
            parser.error("set OPENROUTER_API_KEY in the environment")
    opts.output.mkdir(parents=True, exist_ok=True)
    version = subprocess.check_output(["git", "-C", SITE, "rev-parse", "HEAD"], text=True).strip()
    if not opts.preflight and any(opts.output.iterdir()):
        parser.error("provide a fresh output directory")
    gw_ctx = contextlib.nullcontext(opts.live_url) if opts.live_url else local_gateway(key)
    with gw_ctx as gateway:
        if opts.preflight:
            for arm, prompt, expected in [("solo", "Acknowledge this smoke test.", CFG["baseline"]),
                                          ("vega", "Acknowledge this smoke test.", CFG["sidekick"]),
                                          ("vega", "Design the architecture for a two-step smoke test.", CFG["baseline"])]:
                call = request(arm, gateway, key, [{"role": "user", "content": prompt}], max_tokens=512)
                if call["model"] != expected:
                    raise InfrastructureError(f"Unexpected preflight route: {call['route']} / {call['model']}")
                print(arm, call["model"], call["provider"], call["route"], call["finish_reason"], flush=True)
            return
        started = dt.datetime.now(dt.timezone.utc).isoformat()
        schedule = [(repeat, task) for repeat in range(1, opts.rounds + 1) for task in TASKS]
        rng = random.Random(SEED)
        rng.shuffle(schedule)

        def run_pair(repeat, task, pair_index):
            arms = ("solo", "vega") if pair_index % 2 == 0 else ("vega", "solo")
            return [run_case(task, arm, repeat, gateway, key, opts.output) for arm in arms]

        with concurrent.futures.ThreadPoolExecutor(max_workers=opts.jobs) as pool:
            jobs = [pool.submit(run_pair, repeat, task, index) for index, (repeat, task) in enumerate(schedule)]
            results = [case for future in concurrent.futures.as_completed(jobs) for case in future.result()]
    results.sort(key=lambda case: (case["task"], case["repeat"], case["arm"]))
    grouped = {arm: [r for r in results if r["arm"] == arm] for arm in ("solo", "vega")}
    compact = [{"task_id": r["task"], "repeat": r["repeat"], "arm": r["arm"], "passed": r["passed"],
                "attempts": len(r["calls"]), "route": [c["route"] for c in r["calls"]],
                "escalated": r["escalated"], "public": [c["public"] for c in r["calls"]],
                "hidden": [c["hidden"] for c in r["calls"]]} for r in results]
    report = {
        "started_utc": started, "finished_utc": dt.datetime.now(dt.timezone.utc).isoformat(),
        "gateway_site_commit": version, "gateway": "Cloudflare Worker handler, run locally with stub D1 bindings",
        "baseline": CFG["baseline"], "pair": CFG["pair"], "sidekick": CFG["sidekick"], "effort": EFFORT, "dial": CFG["dial"],
        "cap": MAX_TOKENS, "sandbox_seconds": TIMEOUT, "image": IMAGE, "rounds": opts.rounds,
        "jobs": opts.jobs, "seed": SEED, "summary": {arm: summary(group) for arm, group in grouped.items()},
        "cases": compact,
    }
    (opts.output / "summary.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report["summary"], indent=2), flush=True)


if __name__ == "__main__":
    main()
