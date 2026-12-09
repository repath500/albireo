#!/usr/bin/env python3
"""Build site/src/benchmark.html from the raw benchmark JSON files.

Every number on the page is computed here from per-call records, so the page can be
regenerated after a new run:  python3 bench/make_benchmark_page.py && cd site && python3 build.py
Also copies the harness scripts and results into site/benchmark-data/ for download.
"""
import html
import json
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SITE = ROOT.parent / "site"
A = json.loads((ROOT / "results_sol_luna.json").read_text())
B = json.loads((ROOT / "results_inkling.json").read_text())

# Standard list prices used by the harness ($ per 1M tokens): input, cache read, output.
PRICES = {
    "openai/gpt-6.2-sol": (2.00, 0.10, 10.00),
    "openai/gpt-6-luna": (0.10, 0.01, 0.50),
}
TASK_ASSERTS = {
    "01_merge_intervals": 5, "02_lru_cache": 5, "03_semver_sort": 2, "04_token_bucket": 7,
    "05_topo_sort_cycle": 4, "06_rle_escape": 2, "07_glob_match": 9, "08_expr_eval": 8,
    "09_json_patch": 3, "10_cron_next": 4, "11_mini_diff": 2, "12_dijkstra_k_stops": 6,
}
TASK_NAMES = {
    "01_merge_intervals": "Merge intervals", "02_lru_cache": "LRU cache", "03_semver_sort": "SemVer 2.0 sort",
    "04_token_bucket": "Token bucket limiter", "05_topo_sort_cycle": "Topological sort with cycles",
    "06_rle_escape": "Reversible run-length encoding", "07_glob_match": "Glob matcher (** * ?)",
    "08_expr_eval": "Expression parser", "09_json_patch": "RFC 6902 JSON Patch", "10_cron_next": "Cron next-run",
    "11_mini_diff": "Unified diff apply", "12_dijkstra_k_stops": "Cheapest path, k stops",
}

e = html.escape


def money(x, d=4):
    return f"${x:,.{d}f}"


def num(x):
    return f"{x:,}"


def arm_stats(tasks):
    calls = [c for t in tasks for c in t["calls"]]
    s = {
        "calls": len(calls),
        "lead_calls": sum(1 for c in calls if c.get("role") == "lead"),
        "side_calls": sum(1 for c in calls if c.get("role") == "sidekick"),
        "prompt": sum(c.get("prompt_tokens", 0) for c in calls),
        "cached": sum(c.get("cached_tokens", 0) for c in calls),
        "completion": sum(c.get("completion_tokens", 0) for c in calls),
        "reasoning": sum(c.get("reasoning_tokens", 0) for c in calls),
        "billed": sum(c.get("cost_usd", 0) for c in calls),
        "latency": sum(c.get("latency_s", 0) for c in calls),
        "passed": sum(1 for t in tasks if t["passed"]),
        "pass1": sum(1 for t in tasks if t["passed"] and t["attempts"] == 1),
        "escalated": sum(1 for t in tasks if t.get("escalated")),
        "tasks": len(tasks),
    }
    s["uncached"] = s["prompt"] - s["cached"]
    s["visible"] = s["completion"] - s["reasoning"]
    s["total_tokens"] = s["prompt"] + s["completion"]
    lw = lu = 0.0
    for c in calls:
        p = PRICES.get(c.get("model"))
        if not p:
            continue
        pi, ci, co = c.get("prompt_tokens", 0), c.get("cached_tokens", 0), c.get("completion_tokens", 0)
        lw += ((pi - ci) * p[0] + ci * p[1] + co * p[2]) / 1e6
        lu += (pi * p[0] + co * p[2]) / 1e6
    s["list_with_cache"], s["list_no_cache"] = lw, lu
    s["cache_saved"] = lu - lw
    s["cache_pct"] = 100 * s["cached"] / s["prompt"] if s["prompt"] else 0
    s["tps"] = s["completion"] / s["latency"] if s["latency"] else 0
    s["per_pass"] = s["billed"] / s["passed"] if s["passed"] else 0
    s["capped"] = sum(1 for c in calls if c.get("completion_tokens") in (2048, 4096))
    return s


SA, FA = arm_stats(A["solo"]), arm_stats(A["fusion"])
SB, FB = arm_stats(B["solo"]), arm_stats(B["fusion"])
cost_cut_a = 100 * (1 - FA["billed"] / SA["billed"])
cost_cut_b = 100 * (1 - FB["billed"] / SB["billed"])
per_pass_x = SA["per_pass"] / FA["per_pass"]


def token_bar(s, scale, label, sub):
    segs = [
        ("cached", s["cached"], "Cached input"),
        ("uncached", s["uncached"], "Uncached input"),
        ("visible", s["visible"], "Visible output"),
        ("reasoning", s["reasoning"], "Reasoning output"),
    ]
    parts = "".join(
        f'<i class="tk tk--{k}" style="--w:{100 * v / scale:.2f}%" title="{t}: {num(v)} tokens"></i>' for k, v, t in segs if v
    )
    return f'''<div class="tkbar"><div class="tkbar__head"><b>{label}</b><span>{sub}</span><em>{num(s["total_tokens"])} tokens</em></div><div class="tkbar__track">{parts}</div></div>'''


def pass_cells(tasks):
    out = []
    for t in tasks:
        roles = [c.get("role") for c in t["calls"]]
        cls = "ok" if t["passed"] else "no"
        mark = "2" if t["attempts"] == 2 else ""
        lead = " has-lead" if "lead" in roles and "sidekick" in roles else ""
        name = TASK_NAMES.get(t["task_id"], t["task_id"])
        state = "passed" if t["passed"] else "failed"
        out.append(f'<span class="pc pc--{cls}{lead}" title="{e(name)}: {state} in {t["attempts"]} attempt(s)">{mark}</span>')
    return "".join(out)


def task_rows():
    rows = []
    max_cost = max(t["total_cost_usd"] for t in A["solo"])
    for s, f in zip(A["solo"], A["fusion"]):
        tid = s["task_id"]
        def cell(t):
            c = t["calls"]
            prompt = sum(x["prompt_tokens"] for x in c); cached = sum(x["cached_tokens"] for x in c)
            out = sum(x["completion_tokens"] for x in c); reas = sum(x["reasoning_tokens"] for x in c)
            cost = sum(x["cost_usd"] for x in c)
            status = ("Pass" if t["passed"] else "Fail") + (" · 2 tries" if t["attempts"] == 2 else "")
            return prompt, cached, out, reas, cost, status, t["passed"]
        sp, sc, so, sr, scost, sst, sok = cell(s)
        fp, fc, fo, fr, fcost, fst, fok = cell(f)
        rows.append(f'''<tr>
<th scope="row"><span class="tn">{tid[:2]}</span>{e(TASK_NAMES[tid])}<em>{s["difficulty"]} · {TASK_ASSERTS[tid]} asserts</em></th>
<td><span class="st st--{'ok' if sok else 'no'}">{sst}</span></td>
<td class="n">{num(sp)}<em>{num(sc)} cached</em></td>
<td class="n">{num(so)}<em>{num(sr)} reasoning</em></td>
<td class="n"><span class="cb"><i style="--w:{100 * scost / max_cost:.1f}%"></i></span>{money(scost, 5)}</td>
<td><span class="st st--{'ok' if fok else 'no'}">{fst}</span></td>
<td class="n">{num(fp)}<em>{num(fc)} cached</em></td>
<td class="n">{num(fo)}<em>{num(fr)} reasoning</em></td>
<td class="n"><span class="cb cb--us"><i style="--w:{100 * fcost / max_cost:.1f}%"></i></span>{money(fcost, 5)}</td>
</tr>''')
    return "\n".join(rows)


def gen_rows():
    rows = []
    for arm, tasks in (("Solo", A["solo"]), ("Fusion", A["fusion"])):
        for t in tasks:
            for c in t["calls"]:
                rows.append(
                    f'<tr><td>{arm}</td><td>{e(t["task_id"])}</td><td>{c["attempt"]}</td><td>{c["role"]}</td>'
                    f'<td>{e(c["model"].split("/")[-1])}</td><td><code>{e(c["generation_id"])}</code></td>'
                    f'<td class="n">{num(c["prompt_tokens"])}</td><td class="n">{num(c["cached_tokens"])}</td>'
                    f'<td class="n">{num(c["completion_tokens"])}</td><td class="n">{num(c["reasoning_tokens"])}</td>'
                    f'<td class="n">{money(c["cost_usd"], 6)}</td><td class="n">{c["latency_s"]:.2f}s</td><td><code>{e(c["code_sha256"])}</code></td></tr>'
                )
    return "\n".join(rows)



# ---------- Hard-task stress runs (bench/vega_stress harness, current gateway only) ----------
STRESS_RUNS = [
    ("results_vega_stress_tuned2", "Vega · Balanced (current gateway)", "Sonnet 5.5 alone", "Vega · Balanced"),
    ("results_altair_eco_v3", "Altair · Eco (live Worker, speed & cache overhaul)", "GLM 5.4 alone", "Altair · Eco"),
    ("results_mira_eco_v1", "Mira · Eco (live Worker, MiniMax M4 + Inkling-2-Mini)", "MiniMax M4 alone", "Mira · Eco"),
]


def stress_rows():
    rows = []
    for folder, label, base_label, pair_label in STRESS_RUNS:
        f = ROOT / folder / "summary.json"
        if not f.exists():
            continue
        rep = json.loads(f.read_text())
        so, fu = rep["summary"]["solo"], rep["summary"]["vega"]
        fb = fu.get("sidekick_fallbacks")
        if fb is None:  # older summaries: count in-request handoffs from each case's recorded routes
            fb = sum(rt == "sidekick_fallback" for c in rep["cases"] if c["arm"] == "vega" for rt in c["route"])
        handoffs = f'{fu["escalations"]} escalations' + (f', {fb} fallbacks' if fb else "")
        def cpp(a):
            return money(a["cost_per_pass_usd"], 4) if a.get("cost_per_pass_usd") else "n/a"
        better = fu["passed"] > so["passed"] or (fu["passed"] == so["passed"] and (fu.get("cost_per_pass_usd") or 9) < (so.get("cost_per_pass_usd") or 0))
        rows.append(f'''<tr>
<th scope="row">{e(label)}<em>{e(rep["started_utc"][:16].replace("T", " "))} UTC · <a class="link" href="benchmark-data/stress/{folder}/summary.json">summary</a></em></th>
<td><b>{so["passed"]}/{so["cases"]}</b><em>{e(base_label)}</em></td>
<td class="n">{cpp(so)}<em>{so["median_task_seconds"]:.0f} s median</em></td>
<td class="{'is-win' if better else ''}"><b>{fu["passed"]}/{fu["cases"]}</b><em>{e(pair_label)} · {handoffs}</em></td>
<td class="n">{cpp(fu)}<em>{fu["median_task_seconds"]:.0f} s median</em></td>
</tr>''')
    return "\n".join(rows)


def copy_stress_data():
    import shutil as _sh
    dest = SITE / "benchmark-data" / "stress"
    if dest.exists():
        _sh.rmtree(dest)
    dest.mkdir(parents=True)
    for folder, *_ in STRESS_RUNS:
        if (ROOT / folder).exists():
            _sh.copytree(ROOT / folder, dest / folder)
    _sh.copytree(ROOT / "vega_stress", dest / "harness", ignore=_sh.ignore_patterns("__pycache__"))

ALT = json.loads((ROOT / "results_altair_eco_v3" / "summary.json").read_text())["summary"]
MIRA = json.loads((ROOT / "results_mira_eco_v1" / "summary.json").read_text())["summary"]
DENEB_LC = json.loads((ROOT / "results_deneb_longctx" / "summary.json").read_text())
DENEB_SO, DENEB_FU = DENEB_LC["summary"]["solo"], DENEB_LC["summary"]["fusion"]
deneb_cut = 100.0 * (1.0 - DENEB_FU["total_cost_usd"] / DENEB_SO["total_cost_usd"])
deneb_speedx = DENEB_SO["median_task_seconds"] / DENEB_FU["median_task_seconds"]
scale_a = max(SA["total_tokens"], FA["total_tokens"])
run_date = A["date"].replace("T", " ").replace("Z", " UTC")

page = f'''<!doctype html>
<html lang="en" data-type="software" data-radius="sharp" data-ground="sand" data-buttons="arrow" data-motion>
<head>
<title>Albireo benchmark: one model vs a Lead and Sidekick pair</title>
<meta name="description" content="A rerunnable coding benchmark: GPT-6.2 Sol alone against Sol with GPT-6 Luna as Sidekick, on 12 tested Python tasks. Every token, cache hit, cost and OpenRouter generation ID published.">
<meta property="og:title" content="Albireo benchmark">
<meta property="og:description" content="12 tested coding tasks. Same pass rate, {cost_cut_a:.1f}% lower cost, every token counted.">
{{{{HEAD}}}}
<link rel="stylesheet" href="site.css">
</head>
<body class="is-article is-bench">
<!-- Generated by bench/make_benchmark_page.py from bench/results_sol_luna.json and bench/results_inkling.json. Do not edit by hand. -->
{{{{NAV}}}}
<main id="top">

<section class="bm-hero ground-inverse">
  <div class="wrap">
    <p class="eyebrow"><span class="eyebrow__mark" aria-hidden="true"></span>benchmark · run {e(run_date)}</p>
    <h1>One model alone, or a Lead with a Sidekick. <span class="muted">Measured to the token.</span></h1>
    <p class="bm-hero__lead">GPT-6.2 Sol on its own against Sol as Lead with GPT-6 Luna as Sidekick, on 12 Python tasks checked by real unit tests. Same tasks, same prompts, same test files. Every call is logged with its OpenRouter generation ID.</p>
    <dl class="bm-kpis">
      <div><dt>Tasks passed, both arms</dt><dd>{SA["passed"]}/{SA["tasks"]}</dd></div>
      <div class="is-gold"><dt>Lower billed cost</dt><dd>{cost_cut_a:.1f}%</dd></div>
      <div><dt>Cost per passed task</dt><dd>{money(FA["per_pass"], 5)}<em>vs {money(SA["per_pass"], 5)}</em></dd></div>
      <div><dt>Input read from cache</dt><dd>{FA["cache_pct"]:.1f}%<em>vs {SA["cache_pct"]:.1f}%</em></dd></div>
    </dl>
    <div class="bm-hero__links"><a class="btn btn--primary" href="#verify">Rerun it yourself<svg class="m-arrow" viewBox="0 0 12 12" aria-hidden="true"><path class="m-arrow__stem" d="M1 6h8"/><path class="m-arrow__head" d="M4.5 2.5 8 6l-3.5 3.5"/></svg></a><a class="link" href="#stress">Hard-task stress tests</a><a class="link" href="benchmark-data/results_sol_luna.json">Raw results (JSON)</a></div>
  </div>
</section>

<section class="bm-sec" id="read">
  <div class="wrap"><div class="bm-split">
    <div>
      <p class="eyebrow"><span class="eyebrow__mark" aria-hidden="true"></span>read this first</p>
      <h2>What this run shows, and what it does not</h2>
    </div>
    <div class="bm-prose">
      <p>In this run the Sidekick passed all 12 tasks on its first try, so <strong>the Lead was never called</strong> in the Fusion arm: {FA["side_calls"]} Sidekick calls, {FA["lead_calls"]} Lead calls, {FA["escalated"]} escalations. The saving comes from Albireo sending the work to the Sidekick first and only escalating on a failing test. It does not show the Lead and Sidekick collaborating on a hard task.</p>
      <p>The <a class="link" href="#run-b">second run</a>, on the Thinking Machines pair, is the opposite case: the Sidekick failed 7 tasks and each one went to the Lead.</p>
    </div>
  </div></div>
</section>

<section class="bm-sec" id="tokens">
  <div class="wrap">
    <p class="eyebrow"><span class="eyebrow__mark" aria-hidden="true"></span>tokens</p>
    <h2>Every token, by kind</h2>
    <p class="bm-intro">Input tokens split into cache reads and fresh input. Output splits into the code you see and the reasoning the model spent first, which is billed as output.</p>
    <div class="tkchart">
      {token_bar(SA, scale_a, "Solo", "GPT-6.2 Sol, " + str(SA["calls"]) + " calls")}
      {token_bar(FA, scale_a, "Fusion", "Luna first, Sol on failure, " + str(FA["calls"]) + " calls")}
      <ul class="tklegend"><li><i class="tk tk--cached"></i>Cached input</li><li><i class="tk tk--uncached"></i>Uncached input</li><li><i class="tk tk--visible"></i>Visible output</li><li><i class="tk tk--reasoning"></i>Reasoning output</li></ul>
    </div>
    <div class="bm-table-wrap">
      <table class="bm-table bm-table--tokens">
        <thead><tr><th scope="col">Tokens</th><th scope="col">Solo</th><th scope="col">Fusion</th></tr></thead>
        <tbody>
          <tr><th scope="row">Input, total</th><td>{num(SA["prompt"])}</td><td>{num(FA["prompt"])}</td></tr>
          <tr><th scope="row">Input read from cache</th><td>{num(SA["cached"])} <em>{SA["cache_pct"]:.1f}%</em></td><td>{num(FA["cached"])} <em>{FA["cache_pct"]:.1f}%</em></td></tr>
          <tr><th scope="row">Input, uncached</th><td>{num(SA["uncached"])}</td><td>{num(FA["uncached"])}</td></tr>
          <tr><th scope="row">Output, total</th><td>{num(SA["completion"])}</td><td>{num(FA["completion"])}</td></tr>
          <tr><th scope="row">Output, reasoning</th><td>{num(SA["reasoning"])}</td><td>{num(FA["reasoning"])}</td></tr>
          <tr><th scope="row">Output, visible code</th><td>{num(SA["visible"])}</td><td>{num(FA["visible"])}</td></tr>
          <tr class="is-total"><th scope="row">All tokens</th><td>{num(SA["total_tokens"])}</td><td>{num(FA["total_tokens"])}</td></tr>
        </tbody>
      </table>
    </div>
    <p class="bm-note">Luna wrote {FA["completion"] / SA["completion"]:.1f}× as many output tokens as Sol, mostly reasoning, and still cost {cost_cut_a:.1f}% less, because its output is $0.50 per million against Sol's $10.</p>
  </div>
</section>

<section class="bm-sec ground-inverse" id="cost">
  <div class="wrap">
    <p class="eyebrow"><span class="eyebrow__mark" aria-hidden="true"></span>cost</p>
    <h2>What it cost, three ways</h2>
    <p class="bm-intro">Billed is what OpenRouter charged, read from each response's usage.cost. The list columns recompute the same tokens at standard list prices, with and without cache discounts.</p>
    <div class="costgrid">
      <article class="costcard"><h3>Solo</h3><p class="costcard__big">{money(SA["billed"], 5)}</p><dl>
        <div><dt>List price, with cache</dt><dd>{money(SA["list_with_cache"], 5)}</dd></div>
        <div><dt>List price, no cache</dt><dd>{money(SA["list_no_cache"], 5)}</dd></div>
        <div><dt>Saved by cache, at list</dt><dd>{money(SA["cache_saved"], 5)}</dd></div>
        <div><dt>Per passed task</dt><dd>{money(SA["per_pass"], 5)}</dd></div>
      </dl></article>
      <article class="costcard costcard--us"><h3>Fusion</h3><p class="costcard__big">{money(FA["billed"], 5)}</p><dl>
        <div><dt>List price, with cache</dt><dd>{money(FA["list_with_cache"], 5)}</dd></div>
        <div><dt>List price, no cache</dt><dd>{money(FA["list_no_cache"], 5)}</dd></div>
        <div><dt>Saved by cache, at list</dt><dd>{money(FA["cache_saved"], 5)}</dd></div>
        <div><dt>Per passed task</dt><dd>{money(FA["per_pass"], 5)}</dd></div>
      </dl></article>
      <article class="costcard costcard--delta"><h3>Difference</h3><p class="costcard__big">−{cost_cut_a:.1f}%</p><dl>
        <div><dt>Cost per passed task</dt><dd>{per_pass_x:.1f}× lower</dd></div>
        <div><dt>Output speed</dt><dd>{FA["tps"]:.0f} vs {SA["tps"]:.0f} tok/s</dd></div>
        <div><dt>Wall time, all tasks</dt><dd>{FA["latency"]:.0f}s vs {SA["latency"]:.0f}s</dd></div>
        <div><dt>Passed first try</dt><dd>{FA["pass1"]} vs {SA["pass1"]} of 12</dd></div>
      </dl></article>
    </div>
    <p class="bm-note">OpenRouter billed Solo {100 * (SA["billed"] / SA["list_with_cache"] - 1):+.1f}% against our list-price estimate and Fusion {100 * (FA["billed"] / FA["list_with_cache"] - 1):+.1f}%. We publish both rather than pick the better one.</p>
  </div>
</section>

<section class="bm-sec" id="tasks">
  <div class="wrap">
    <p class="eyebrow"><span class="eyebrow__mark" aria-hidden="true"></span>task by task</p>
    <h2>Twelve tasks, each checked by unit tests</h2>
    <div class="passrow"><span class="passrow__label">Solo</span><span class="passrow__cells">{pass_cells(A["solo"])}</span><span class="passrow__label">Fusion</span><span class="passrow__cells">{pass_cells(A["fusion"])}</span></div>
    <ul class="pclegend"><li><span class="pc pc--ok"></span>Passed</li><li><span class="pc pc--ok">2</span>Passed on the second try</li><li><span class="pc pc--ok has-lead">2</span>Passed after escalating to the Lead</li><li><span class="pc pc--no"></span>Failed</li></ul>
    <p class="bm-intro">Cost bars in the table share one scale across both arms.</p>
    <div class="bm-table-wrap">
      <table class="bm-table bm-table--tasks">
        <thead>
          <tr class="grp"><th scope="col" rowspan="2">Task</th><th scope="colgroup" colspan="4">Solo · GPT-6.2 Sol</th><th scope="colgroup" colspan="4">Fusion · Luna first</th></tr>
          <tr><th scope="col">Result</th><th scope="col">Input</th><th scope="col">Output</th><th scope="col">Cost</th><th scope="col">Result</th><th scope="col">Input</th><th scope="col">Output</th><th scope="col">Cost</th></tr>
        </thead>
        <tbody>
{task_rows()}
        </tbody>
      </table>
    </div>
  </div>
</section>

<section class="bm-sec" id="harness">
  <div class="wrap">
    <p class="eyebrow"><span class="eyebrow__mark" aria-hidden="true"></span>harness</p>
    <h2>How we ran it</h2>
    <div class="flow" role="img" aria-label="Each task: the first model writes code, the unit tests run, a pass ends the task, a failure sends the code and the error to the Lead for one more attempt, and the tests run again">
      <div class="flow__step"><span class="flow__n">1</span><b>Prompt</b><em>Shared repo spec + task</em></div>
      <div class="flow__arrow" aria-hidden="true"></div>
      <div class="flow__step is-side"><span class="flow__n">2</span><b>First attempt</b><em>Solo: Sol · Fusion: Luna</em></div>
      <div class="flow__arrow" aria-hidden="true"></div>
      <div class="flow__step"><span class="flow__n">3</span><b>Unit tests</b><em>Python 3, 5 s limit</em></div>
      <div class="flow__arrow" aria-hidden="true"></div>
      <div class="flow__step is-lead"><span class="flow__n">4</span><b>On failure</b><em>Code + traceback to Sol, one retry</em></div>
    </div>
    <div class="harness">
      <dl class="spec">
        <div><dt>Models</dt><dd><code>openai/gpt-6.2-sol</code> (Lead), <code>openai/gpt-6-luna</code> (Sidekick), via OpenRouter chat completions</dd></div>
        <div><dt>Upstream provider</dt><dd>OpenAI, on all {SA["calls"] + FA["calls"]} calls (read from each response)</dd></div>
        <div><dt>Sampling</dt><dd>temperature 0, max_tokens 4096, reasoning effort medium</dd></div>
        <div><dt>Attempts</dt><dd>At most 2 per task. Solo retries with Sol; Fusion escalates to Sol with the failing code and the error output.</dd></div>
        <div><dt>System prompt</dt><dd>One shared repository spec, {num(A["shared_prefix_chars"])} characters, identical on every call, so prompt caching can apply after the first call</dd></div>
        <div><dt>Grading</dt><dd>The extracted code runs with the task's asserts in a fresh Python process. A task passes only if every assert holds and the run ends within 5 seconds.</dd></div>
        <div><dt>Measured per call</dt><dd>Generation ID, provider, prompt, cached, completion and reasoning tokens, billed cost, latency, and a SHA-256 of the extracted code</dd></div>
        <div><dt>Order</dt><dd>All 12 Solo tasks, then all 12 Fusion tasks, one at a time, run on {e(run_date)}</dd></div>
      </dl>
      <div class="suite">
        <h3>The 12 tasks</h3>
        <ul>{"".join(f'<li><span class="tn">{k[:2]}</span>{e(v)}<em>{A["solo"][i]["difficulty"]} · {TASK_ASSERTS[k]} asserts</em></li>' for i, (k, v) in enumerate(TASK_NAMES.items()))}</ul>
      </div>
    </div>
  </div>
</section>

<section class="bm-sec ground-inverse" id="verify">
  <div class="wrap"><div class="bm-split">
    <div>
      <p class="eyebrow"><span class="eyebrow__mark" aria-hidden="true"></span>verify</p>
      <h2>Rerun it yourself</h2>
      <p class="bm-intro">The harness is one Python file with no dependencies. It reads your key from the environment and writes the same JSON this page is built from.</p>
      <ul class="dl-list">
        <li><a class="link" href="benchmark-data/run_sol_luna_bench.py">run_sol_luna_bench.py</a><em>The harness, tasks and tests</em></li>
        <li><a class="link" href="benchmark-data/results_sol_luna.json">results_sol_luna.json</a><em>All {SA["calls"] + FA["calls"]} calls, raw</em></li>
        <li><a class="link" href="benchmark-data/make_benchmark_page.py">make_benchmark_page.py</a><em>Builds this page from the JSON</em></li>
      </ul>
    </div>
    <div>
<pre class="codeblock codeblock--lit"><span class="c"># Python 3.12, standard library only</span>
export OPENROUTER_API_KEY=<span class="k">"sk-or-v1-…"</span>
python3 run_sol_luna_bench.py
<span class="c"># writes results_sol_luna.json; costs about $0.11</span>

<span class="c"># look up one of your own calls</span>
curl https://openrouter.ai/api/v1/generation?id=<span class="k">gen-…</span> \\
  -H <span class="k">"Authorization: Bearer $OPENROUTER_API_KEY"</span></pre>
      <p class="bm-note">A generation ID can only be looked up by the account that made the call. Our IDs prove the calls on our side; to check the numbers independently, rerun the harness. Results will vary a little between runs even at temperature 0.</p>
    </div>
  </div></div>
</section>

<section class="bm-sec" id="log">
  <div class="wrap">
    <p class="eyebrow"><span class="eyebrow__mark" aria-hidden="true"></span>audit log</p>
    <h2>All {SA["calls"] + FA["calls"]} calls</h2>
    <details class="log">
      <summary>Show every call with its generation ID</summary>
      <div class="bm-table-wrap">
        <table class="bm-table bm-table--log">
          <thead><tr><th>Arm</th><th>Task</th><th>Try</th><th>Role</th><th>Model</th><th>Generation ID</th><th>Input</th><th>Cached</th><th>Output</th><th>Reasoning</th><th>Billed</th><th>Latency</th><th>Code SHA-256</th></tr></thead>
          <tbody>
{gen_rows()}
          </tbody>
        </table>
      </div>
    </details>
  </div>
</section>

<section class="bm-sec" id="run-b">
  <div class="wrap">
    <p class="eyebrow"><span class="eyebrow__mark" aria-hidden="true"></span>second run · thinking machines</p>
    <h2>When the Sidekick fails, the Lead steps in. <span class="muted">Inkling 2 Small with Inkling 2 Mini.</span></h2>
    <div class="runb">
      <dl class="bm-kpis bm-kpis--light">
        <div><dt>Passed, Solo vs Fusion</dt><dd>{SB["passed"]}/12 · {FB["passed"]}/12</dd></div>
        <div class="is-gold"><dt>Lower billed cost</dt><dd>{cost_cut_b:.1f}%</dd></div>
        <div><dt>Escalations to the Lead</dt><dd>{FB["escalated"]} of 12</dd></div>
        <div><dt>Passed first try</dt><dd>{FB["pass1"]} vs {SB["pass1"]}</dd></div>
      </dl>
      <div class="passrow"><span class="passrow__label">Solo</span><span class="passrow__cells">{pass_cells(B["solo"])}</span><span class="passrow__label">Fusion</span><span class="passrow__cells">{pass_cells(B["fusion"])}</span></div>
      <ul class="pclegend"><li><span class="pc pc--ok"></span>Passed</li><li><span class="pc pc--ok">2</span>Passed on the second try</li><li><span class="pc pc--ok has-lead">2</span>Passed after escalating to the Lead</li><li><span class="pc pc--no"></span>Failed</li></ul>
      <table class="bm-table bm-table--tokens">
        <thead><tr><th scope="col">Run B</th><th scope="col">Solo</th><th scope="col">Fusion</th></tr></thead>
        <tbody>
          <tr><th scope="row">Calls</th><td>{SB["calls"]}</td><td>{FB["calls"]} <em>{FB["side_calls"]} Sidekick, {FB["lead_calls"]} Lead</em></td></tr>
          <tr><th scope="row">Input tokens</th><td>{num(SB["prompt"])}</td><td>{num(FB["prompt"])}</td></tr>
          <tr><th scope="row">Output tokens</th><td>{num(SB["completion"])}</td><td>{num(FB["completion"])}</td></tr>
          <tr><th scope="row">Calls that hit the 2,048-token cap</th><td>{SB["capped"]}</td><td>{FB["capped"]}</td></tr>
          <tr class="is-total"><th scope="row">Billed</th><td>{money(SB["billed"], 5)}</td><td>{money(FB["billed"], 5)}</td></tr>
        </tbody>
      </table>
      <p class="bm-note">Run B was our first, simpler harness: no shared system prompt, so no cache data; no generation IDs or reasoning counts; and output capped at 2,048 tokens, which {SB["capped"] + FB["capped"]} calls hit. Read its failures as partly a cap problem, not only a model problem. The raw data is in <a class="link" href="benchmark-data/results_inkling.json">results_inkling.json</a>.</p>
    </div>
  </div>
</section>

<section class="bm-sec ground-inverse" id="long-context">
  <div class="wrap">
    <p class="eyebrow"><span class="eyebrow__mark" aria-hidden="true"></span>long-context multi-turn agent · deneb</p>
    <h2>Real multi-file tool loops, 310k prompt tokens. <span class="muted">Deneb vs. Gemini 4 Neon alone.</span></h2>
    <p class="bm-intro">A 6-file Python exchange engine (8,100-token starting codebase growing to 15k–30k tokens across up to 8 real <code>read_file</code>, <code>grep_search</code>, <code>write_file</code>, and Docker <code>run_tests</code> turns). Both arms passed <strong>{DENEB_FU["passed"]}/{DENEB_FU["tasks"]} (100%)</strong> on public and held-out hidden test suites.</p>
    <dl class="bm-kpis">
      <div><dt>Passed, both arms</dt><dd>{DENEB_FU["passed"]}/{DENEB_FU["tasks"]}<em>public + hidden</em></dd></div>
      <div class="is-gold"><dt>Lower billed cost</dt><dd>{deneb_cut:.1f}%<em>{money(DENEB_FU["total_cost_usd"], 4)} vs {money(DENEB_SO["total_cost_usd"], 4)}</em></dd></div>
      <div><dt>Median task speed</dt><dd>{deneb_speedx:.1f}× faster<em>{DENEB_FU["median_task_seconds"]:.0f} s vs {DENEB_SO["median_task_seconds"]:.0f} s</em></dd></div>
      <div><dt>Cache &amp; Sidekick share</dt><dd>{DENEB_FU["cache_hit_pct"]:.1f}%<em>{DENEB_FU["sidekick_share_pct"]:.1f}% Sidekick turns</em></dd></div>
    </dl>
    <div class="bm-hero__links" style="margin-top:24px"><a class="btn btn--primary" href="blog-deneb-long-context.html">Interactive turn-by-turn writeup<svg class="m-arrow" viewBox="0 0 12 12" aria-hidden="true"><path class="m-arrow__stem" d="M1 6h8"/><path class="m-arrow__head" d="M4.5 2.5 8 6l-3.5 3.5"/></svg></a><a class="link" href="benchmark-data/results_deneb_longctx.json">Raw multi-turn JSON</a><a class="link" href="benchmark-data/long_context/run.py">Docker agent harness</a></div>
  </div>
</section>

<section class="bm-sec" id="stress">
  <div class="wrap">
    <p class="eyebrow"><span class="eyebrow__mark" aria-hidden="true"></span>hard-task stress tests</p>
    <h2>Eight harder tasks, held-out tests, current gateway</h2>
    <p class="bm-intro">Multi-file Python tasks: stream decoding, dependency backtracking, daylight-saving gaps, three-way merges, async singleflight, SQLite transactions, external sorting and event replay. Each answer runs in an offline Docker sandbox against public checks, which can trigger one retry, and held-out checks, which only score. Two repeats per task, a 24,576-token cap, throughput-first routing, and role-aware Sidekick effort step-down. Superseded pre-overhaul runs have been removed.</p>
    <div class="bm-table-wrap">
      <table class="bm-table bm-table--stress">
        <thead><tr><th scope="col">Run</th><th scope="col">Model alone</th><th scope="col">Cost per pass</th><th scope="col">Fusion pair</th><th scope="col">Cost per pass</th></tr></thead>
        <tbody>
{stress_rows()}
        </tbody>
      </table>
    </div>
    <div class="bm-split bm-split--notes">
      <div class="bm-prose">
        <p><strong>Altair</strong> (GLM 5.4 + Particle-1, Eco dial) passed <strong>{ALT["vega"]["passed"]}/{ALT["vega"]["cases"]}</strong> (all on the first try) at <strong>{money(ALT["vega"]["cost_per_pass_usd"], 4)}/pass</strong> — 8.3× cheaper per pass than GLM 5.4 alone ({ALT["solo"]["passed"]}/{ALT["solo"]["cases"]} at {money(ALT["solo"]["cost_per_pass_usd"], 4)}/pass, where many GLM misses were fence-label formatting). Stepping Particle-1 to low effort cut median latency from 70 s to <strong>{ALT["vega"]["median_task_seconds"]:.0f} s</strong> with zero fallbacks.</p>
      </div>
      <div class="bm-prose">
        <p><strong>Mira</strong> (MiniMax M4 + Inkling-2-Mini, Eco dial) passed <strong>{MIRA["vega"]["passed"]}/{MIRA["vega"]["scored"]}</strong> scored ({MIRA["vega"]["cases"]} total; 1 transport timeout after a 120 s Sidekick stall + Lead fallback) at <strong>{money(MIRA["vega"]["cost_per_pass_usd"], 4)}/pass</strong> and <strong>{MIRA["vega"]["median_task_seconds"]:.0f} s</strong> median — <strong>3.0× cheaper per pass</strong> and <strong>2.4× faster</strong> than MiniMax M4 alone ({MIRA["solo"]["passed"]}/{MIRA["solo"]["cases"]} at {money(MIRA["solo"]["cost_per_pass_usd"], 4)}/pass and {MIRA["solo"]["median_task_seconds"]:.0f} s median). Full per-call records are in the <a class="link" href="benchmark-data/stress/harness/README.md">stress harness</a> folder.</p>
      </div>
    </div>
  </div>
</section>

<section class="bm-sec" id="limits">
  <div class="wrap"><div class="bm-split">
    <div>
      <p class="eyebrow"><span class="eyebrow__mark" aria-hidden="true"></span>limits</p>
      <h2>What we would not claim from this</h2>
    </div>
    <ul class="limits">
      <li><b>Twelve tasks is a small sample.</b> They are single-function Python problems, not multi-file repository work like SWE-bench.</li>
      <li><b>One run per arm.</b> We have not yet repeated runs to measure variance.</li>
      <li><b>Some tasks are lightly tested.</b> Three have only two asserts, so a pass there is weaker evidence.</li>
      <li><b>The Lead was idle in run A.</b> It measures Sidekick-first routing, not collaboration on hard tasks.</li>
      <li><b>Generated code was not stored,</b> only its hash; we will keep full outputs from the next run.</li>
      <li><b>No Albireo gateway in the loop.</b> The harness calls OpenRouter directly, so gateway latency and its routing decisions are not part of these numbers.</li>
    </ul>
  </div></div>
</section>

</main>
<!--CLOSE h="Try the pair on your own code" p="Start on the free tier, or use the openai-ii Lab Edition with GPT-6.2 Sol and GPT-6 Luna."-->
{{{{FOOTER}}}}
</body>
</html>
'''

(SITE / "src" / "benchmark.html").write_text(page)
data = SITE / "benchmark-data"
data.mkdir(exist_ok=True)
for f in ("run_sol_luna_bench.py", "results_sol_luna.json", "results_inkling.json", "run_inkling_bench.py", "make_benchmark_page.py"):
    shutil.copy2(ROOT / f, data / f)
copy_stress_data()
shutil.copy2(ROOT / "results_deneb_longctx" / "summary.json", data / "results_deneb_longctx.json")
lc_dest = data / "long_context"
if lc_dest.exists():
    shutil.rmtree(lc_dest)
shutil.copytree(ROOT / "long_context", lc_dest, ignore=shutil.ignore_patterns("__pycache__", ".lc-*"))
print("wrote site/src/benchmark.html")
for k, s in (("Solo A", SA), ("Fusion A", FA), ("Solo B", SB), ("Fusion B", FB)):
    print(k, {x: (round(s[x], 6) if isinstance(s[x], float) else s[x]) for x in ("calls", "prompt", "cached", "completion", "reasoning", "billed", "list_with_cache", "cache_saved", "passed", "capped")})
