# dsh-perf-test-framework · performance testing for DeepSeek Harness (JMeter)

[![GitHub stars](https://img.shields.io/github/stars/liujianqiao701/dsh-perf-test-framework?style=social)](https://github.com/liujianqiao701/dsh-perf-test-framework)
[![npm version](https://img.shields.io/npm/v/dsh-perf-test-framework?color=blue)](https://www.npmjs.com/package/dsh-perf-test-framework)
[![license MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

English ｜ [中文](README.md)

A performance-testing plugin for the `dsh-test-framework` test workflow in DeepSeek Harness (DSH). Say "run a performance test / load test / stress test / soak test / concurrency test" and the agent will:

1. **Plan first** (`perf_plan`): check Java / JMeter / load-generator hardware / target reachability, collect preconditions (target URL, environment, auth, concurrency, duration, SLA), and give a time estimate before running anything.
2. **Discover APIs** (`perf_discover`): open the product's module pages with Playwright (auto-login or manual login), capture same-origin XHR/fetch calls, de-duplicate them into an API inventory (read/write semantics, replayability, sample requests), and avoid dangerous clicks (delete / submit / save / approve ...).
3. **Probe per-endpoint max safe concurrency** (`perf_concurrency`): for every read-only/replayable endpoint, run an independent concurrency ladder (default 1→2→4→8→16→32→50 threads, 5 s per stage, ramp-up 0 so all threads start together), judge each stage against the SLA, and report the highest safe stage, its throughput/P95/P99, and the first breaching stage. Large inventories run as a background batch polled with `perf_status`.
4. **Run tests** (`perf_run`): 8 scenarios — `benchmark`, `load`, `stress`, `soak` (stability, 30/60 min, background), `concurrency`, `spike`, `capacity`, `scalability`; optional CSV parameterization, multi-step scenarios, warm-up, business assertions and post-test SQL checks; long soaks report window-by-window stability drift.
5. **Report & archive**: Markdown report + official JMeter HTML dashboard + `summary.json` + capture data + optimization suggestions, all under `<product>/_性能测试/`; each plan also produces a `.jmx` importable into JMeter GUI and a one-click launcher. Credentials are stored only in `环境与账密.md` and never written into reports, JMX or logs.

## Install

**From the plugin market / npm (recommended):**

```powershell
dsh plugin --profile desktop add dsh-perf-test-framework
```

**From GitHub** (the repository bundles a portable runtime; clone ≈ 380 MB, works offline):

```powershell
dsh plugin --profile desktop add github:liujianqiao701/dsh-perf-test-framework
```

**Local development** (link install, e.g. inside the test framework):

- `plugin_manager`: `action: install_bundle`, `target: <framework>\_plugin\dsh-perf-test-framework`
- or after installing, make sure the `dsh-perf-test-framework` row is enabled under Plugins.

> Compatible with **DSH 0.4.x** (`engines.dsh: >=0.4.0-rc.1 <0.5.0-0`) and Node ≥ 20.
> Marketplace entry: `awesome-dsh-plugin` → `liujianqiao701/dsh-perf-test-framework` (category *workflow*), page <https://awesome-dsh-plugin.com/p/liujianqiao701/dsh-perf-test-framework/>.

## Runtime policy: local first, bundled fallback

Before every run the plugin probes the machine again:

1. **A local JMeter is found**: it runs the test with that JMeter and generates a `.jmx` matching its version.
2. **No local JMeter**: it falls back to the bundled portable runtime — `vendor/jmeter` (Apache JMeter 5.6.3) + `vendor/jre` (JRE 1.8.0_441) — and generates a generic JMeter 5.6.3 script. No local JMeter/Java is required; the run can work offline.
   On first fallback the runtime is copied to `%LOCALAPPDATA%\dsh-perf-test-framework\runtime` (≈ 378 MB, once; override with `DSH_PERF_RUNTIME_DIR`) so Java is not blocked by workspace ACLs.

Resolution order — JMeter: call argument / plugin config `jmeterHome` → `JMETER_HOME` → common install dirs → PATH → bundled `vendor/jmeter`. Java: `javaHome` → `JAVA_HOME` → common install dirs → PATH (Java 8+) → bundled `vendor/jre`.

## Tools

| Tool | Purpose |
| --- | --- |
| `perf_plan` | Preconditions, environment checks, plan, load-generator thread range, product-level archive skeleton, time estimate |
| `perf_run` | Run JMeter non-GUI, sample resources, render report/HTML/suggestions, register history; `background:true` for long runs |
| `perf_discover` | Playwright page/API discovery → API inventory (`_性能测试/接口清单/`) |
| `perf_concurrency` | Per-endpoint concurrency ladder → max safe concurrency; background batch via `batchId` |
| `perf_status` | Product status/history; details by `runId`; batch progress by `batchId` |

Key details:

- **Read vs write endpoints**: GET/HEAD/OPTIONS are read-only. A **POST whose path has no mutation segment** (save/add/create/update/edit/delete/remove/clear/submit/commit/approve/reject/audit/confirm/cancel/export/import/deliver/push/sync/send/login/logout/... ) and that was triggered by page load or read-only interaction is treated as **read semantics** (`readOnlyBasis: "post-read-path"`) and is testable by default. Mutation-path POST and PUT/PATCH/DELETE are excluded unless the user explicitly passes `includeUnsafe: true`. Auth/login endpoints are never tested.
- **Max safe concurrency** = the highest stage that satisfies the SLA (error rate, P95/P99/avg, min RPS; default error rate ≤ 1% when no SLA is given); stages are judged on the full SLA. When every stage passes, the value is marked `*` (limit not found within `maxThreads`).
- **Coverage boundary**: `perf_discover` covers APIs triggered by module-route pages plus read-only interactions. Deep modal/form/CRUD flows are not automatically covered; provide more `urls`/steps or a HAR to extend. Do not claim this is "all APIs of the system".
- **Credentials**: only written to `<product>/_性能测试/环境与账密.md`; inventories, plans, JMX, reports and status output never contain plaintext passwords, tokens or cookies.

## Output layout

```
<framework>/<product>/_性能测试/
├── README.md                  directory guide + history (auto-maintained)
├── 环境与账密.md               environment URL / accounts / tokens (plaintext only here)
├── 硬件信息.md                 load-generator hardware snapshot
├── 性能测试登记.json           machine-readable history (no secrets)
├── 环境配置/<env>.json         non-sensitive env config (credential fields masked)
├── 计划/<planId>.json          plan (no passwords/tokens)
├── 接口清单/<inventoryId>.json|.md   discovered API inventory
├── 接口清单/批次/<batchId>.json      concurrency batch state
├── 脚本/<planId>.jmx           importable into JMeter GUI (credentials via placeholders)
├── 脚本/<planId>-一键导入.cmd   double-click launcher for JMeter GUI
├── 报告/<runId>-性能测试报告.md
├── 报告/<batchId>-接口并发批次报告.md
└── 数据/<runId>/               JTL, JMX, logs, HTML dashboard, summary.json, hardware, samples
```

All artifacts go to the product-level `_性能测试` directory, never into module directories.

## Requirements & known boundaries

- Node ≥ 20; DSH 0.4.x. Java/JMeter optional thanks to the bundled runtime.
- `perf_discover` needs Playwright (auto-detected from `@playwright/mcp`, global npm, `DSH_PERF_PLAYWRIGHT`, or `playwrightModule`) plus Edge/Chrome; headless by default.
- Server-side CPU/GC/slow SQL/connection-pool metrics and front-end metrics are not collected automatically; the report states what was not collected.
- Long soaks (30/60 min) should run with `background:true` and be polled with `perf_status`; background jobs run inside the current DSH process and stop if DSH exits.
- The plugin itself does not modify business data for read-only tests; write endpoints or any endpoint with side effects require explicit user approval.

## Test

```powershell
npm test
```

The suite starts local HTTP servers and runs real JMeter flows in temp directories (`perf_plan` → `perf_run` → `perf_status`, soaks, capacity, error cases, CSV, multi-step, auth isolation, plus Playwright discovery and a background concurrency batch). Local Java + JMeter are used when present, otherwise the bundled runtime is exercised.

## License

MIT © liujianqiao
