# Sonnet 5.5 versus Vega stress benchmark

The suite runs eight Python implementation tasks twice in each arm. The tasks cover streaming frame decoding, dependency backtracking, daylight-saving gaps and folds, three-way edit reconciliation, asynchronous singleflight, SQLite transaction and replay semantics, stable external sorting, and event replay. Each task has public checks and separate held-out checks. Some tasks use multiple source files. The held-out cases include generated inputs, independent oracles, and resource limits.

## Treatment and baseline

The baseline calls `anthropic/claude-sonnet-5.5` directly through OpenRouter. The Vega arm calls `albireo/vega` through the same Cloudflare Worker handler checked into the site repository. The local adapter stands in for D1, key validation and usage-log persistence. The handler itself selects the model and calls OpenRouter normally. This setup measures the shipped default Balanced routing policy and actual provider inference. Hosted authentication, billing and network overhead are outside the comparison.

Both arms receive the same system prompt, task specification, medium reasoning setting and 24,576-token output cap per call. Provider sampling defaults apply. Each arm gets up to two attempts. The runner grades the first submission. If its public checks fail, it attaches the failure summary as a tool result. Vega handles that turn using the same router as the first turn. The runner also scores the first and final submissions on the held-out tests. Held-out failures never inform routing, feedback or retry eligibility. In each arm, a case passes only when the final submission clears all its public and held-out tests.

The runner shuffles task-repeat pairs using seed 801626 and alternates arm order. Four pairs run concurrently by default. Per-task runtime includes inference, any eligible retry, and public grading. It excludes held-out grading. Use OpenRouter's reported cost for the comparison. The estimated retail cost of the Vega plan requires separate billing data. Raw attempt records include the route, upstream model and provider, generation ID, finish reason, usage, model output, parsed files, and test results. A routing preflight is outside the scored sample.

Generated candidates execute in an unprivileged, offline, read-only Docker container with a 20-second wall timeout, 256 MB memory limit and one CPU. Only the candidate files and the test runner are mounted into that container. Grading imports the candidate into the test process. This setup assumes submissions follow the instruction to leave grading code alone.

## Reproduce

Run from the workspace root with Docker, Node.js 22, Python 3.10 or later, and the site's dependencies installed. On Colima, keep the workspace under a directory shared with the Docker VM. Set `OPENROUTER_API_KEY` in the environment.

```sh
docker pull python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016
python3 bench/vega_stress/run.py --rounds 2 --jobs 4 --output bench/vega_rerun
```

The output directory must be fresh. It receives one JSON file per task, repeat, and arm, plus `summary.json`. Results can vary with provider routing and model sampling.
