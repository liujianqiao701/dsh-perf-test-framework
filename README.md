# dsh-perf-test-framework · 性能测试插件（JMeter 驱动）

[![GitHub stars](https://img.shields.io/github/stars/liujianqiao701/dsh-perf-test-framework?style=social)](https://github.com/liujianqiao701/dsh-perf-test-framework)
[![npm version](https://img.shields.io/npm/v/dsh-perf-test-framework?color=blue)](https://www.npmjs.com/package/dsh-perf-test-framework)
[![license MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

面向 `dsh-test-framework` 测试工作框架的**性能测试插件**。中文 ｜ [English](README.en.md)

用户只要说「进行性能测试 / 压测 / 并发测试 / 负载测试 / 压力测试 / 稳定性测试」，插件就会：

1. **前置条件与体检**（`perf_plan`）：检查 Java / JMeter / 压测机硬件 / 目标连通性，生成测试计划，**给出预计执行耗时**；缺失或待确认的前置条件会明确列出（目标 URL、环境、鉴权/账号、并发、时长、SLA 等）。
2. **执行**（`perf_run`）：用本机 JMeter **非 GUI** 模式运行（`-n -t -l -j -e -o`），支持 HTTP 方法/请求头/请求体、Basic/Bearer 鉴权、多步场景、响应断言、CSV 参数化、Constant Timer、超时、多阶段串行升压；同时采样压测机 CPU/内存。
3. **报告与优化建议**：生成 Markdown 报告 + JMeter 官方 HTML Dashboard + 结构化 `summary.json`，包含吞吐/错误率/平均/P50/P90/P95/P99/最大时延、分阶段结果、SLA 判定、压测机硬件与运行期资源、错误分析、按优先级排序的优化建议（每条带「依据 → 建议 → 怎么验证」）。
4. **产品级归档**：所有产物统一落到 `<产品>\_性能测试\`，同一产品的多次并发/负载/压力/稳定性测试都按 `runId` 归档在同一个产品目录下，并登记历史记录（`性能测试登记.json` + `README.md`）。
5. **可导入 JMeter 脚本**：每轮计划在 `_性能测试\脚本\` 生成 `<planId>.jmx`（可直接用 JMeter GUI 打开）与 `<planId>-一键导入.cmd`（双击自动启动 JMeter GUI 并加载脚本）；非敏感配置内联，凭据不入脚本，一键导入时从 `环境与账密.md` 临时读取、GUI 关闭即清理。

## 目录落点

```
<框架根>/<产品>/_性能测试/
├── README.md                 目录说明 + 历史测试记录（插件自动维护）
├── 环境与账密.md              环境入口、账号、密码/Token（明文只在这里）
├── 硬件信息.md                最近一次压测机硬件/软件快照
├── 性能测试登记.json          机器可读登记（不含密码）
├── 环境配置/<环境>.json       非敏感环境配置（凭据字段掩码）
├── 计划/<planId>.json         计划（不含密码/Token）
├── 脚本/<planId>.jmx          可直接导入 JMeter GUI 的脚本（非敏感配置内联，凭据为属性占位符）
├── 脚本/<planId>-一键导入.cmd  双击一键导入 JMeter GUI（自动临时注入凭据）
├── 脚本/<planId>-data.csv     CSV 参数化数据副本（如有）
├── 脚本/README.md             脚本清单与两种导入方式说明
├── 报告/<runId>-性能测试报告.md
└── 数据/<runId>/
    ├── test-plan.jmx          JMeter 测试计划
    ├── result.jtl             原始采样
    ├── jmeter.log / jmeter-console.log
    ├── html/index.html        JMeter 官方 HTML Dashboard
    ├── summary.json           指标/阶段/错误/时间桶/建议
    ├── hardware.json          硬件快照
    ├── loadgen-samples.json   压测机 CPU/内存采样
    ├── plan.json              本次运行配置（脱敏）
    └── run.json               运行元数据
```

> `_性能测试` 是**产品级辅助目录**（`_` 开头，不是模块目录），与 `_冒泡测试` / `_渗透测试` 同级。
> 凭据只在 `环境与账密.md` 明文保存；`性能测试登记.json`、环境配置 JSON、计划 JSON、`.jmx` 与报告只保留引用或掩码，执行期通过 JMeter `-q` 临时 properties 文件传参（`-J` 只放非敏感属性）。

## 安装（DSH）

**从插件市场 / npm（推荐）**：

```powershell
dsh plugin --profile desktop add dsh-perf-test-framework
```

**从 GitHub 源码安装**（仓库自带便携运行时，clone 约 380 MB，可离线执行）：

```powershell
dsh plugin --profile desktop add github:liujianqiao701/dsh-perf-test-framework
```

**本地开发 / 框架内使用**（本机 link 安装，推荐用插件管理器自动写 profile）：

- `plugin_manager`：`action: install_bundle`，`target: D:\dsh-framework\_plugin\dsh-perf-test-framework`
- 或安装后在 Plugins 中确认 `dsh-perf-test-framework` 行已启用；新会话里说「进行性能测试」即可触发。

> 兼容范围：**DSH 0.4.x**（`engines.dsh: >=0.4.0-rc.1 <0.5.0-0`）、Node ≥ 20。插件市场条目：`awesome-dsh-plugin` → `liujianqiao701/dsh-perf-test-framework`（分类 workflow），页面 <https://awesome-dsh-plugin.com/p/liujianqiao701/dsh-perf-test-framework/>。

**运行时策略：本机优先，内置兜底。** 每次执行前（`perf_plan` / `perf_run` / 一键导入）都会重新检测本机：

1. **检测到本机 JMeter**：优先用本机 JMeter 执行，并生成与**本机 JMeter 版本一致的 `.jmx`**（版本标记 `jmeter="<本机版本>"`），这样用户把脚本导入自己的 JMeter 即可直接使用；
2. **未检测到本机 JMeter**：回退到插件自带的便携运行时 `vendor/jmeter`（Apache JMeter 5.6.3）+ `vendor/jre`（JRE 1.8.0_441），并生成**通用可导入脚本**（按 JMeter 5.6.3 格式）。用户电脑无需安装 JMeter / Java，可离线执行，一键导入 JMeter GUI 也使用同一套运行时。

定位顺序（先命中先用）：
- JMeter：调用参数/插件配置 `jmeterHome` → **本机** `JMETER_HOME` → 系统常见目录 → PATH → **插件内置 `vendor/jmeter`**（兜底）；
- Java：调用参数/插件配置 `javaHome` → **本机** `JAVA_HOME` → 系统常见目录 → PATH（需 Java 8+）→ **插件内置 `vendor/jre`**（兜底）。

`doctor` 会标明当前来源（本机：环境变量 / 配置指定 / 系统目录 / PATH；兜底：插件内置）。本机 JMeter 版本低于 3.0 时跳过 HTML Dashboard（`-e -o`），其余功能与脚本仍按本机版本生成并执行。

> 仅在回退到内置运行时时，插件才会把它复制到用户缓存目录 `%LOCALAPPDATA%\dsh-perf-test-framework\runtime`（约 378 MB，约 20 秒，仅一次；可用环境变量 `DSH_PERF_RUNTIME_DIR` 改位置），再从缓存执行——避免框架目录的 Windows 低完整性标签/ACL 限制 Java 写文件。本机已有 JMeter 时不会触发复制。

## 五个工具

| 工具 | 作用 | 关键返回 |
| --- | --- | --- |
| `perf_plan` | 收集前置条件、体检、建计划、给出压测机线程数推荐范围、写产品级 `_性能测试` 目录与硬件/环境信息 | `missing`、`confirmItems`、`estimateText`、`loadgenRecommendation`、`exceedsRecommended`、`planId`、`ready` |
| `perf_run` | 执行 JMeter、采样资源、生成报告/HTML/优化建议、超限时自动复测、登记历史；`background:true` 立即返回 running，供 30/60 分钟长稳使用 | `status`（completed/running）、`runId`、`metrics`、`interfaces`、`verdict`、`stability`、`autoRetry`、`effectiveRun`、`reportPath`、`suggestions` |
| `perf_discover` | 模块/整产品的页面接口探索：Playwright 打开页面、自动登录/人工登录、抓同源 XHR/fetch、按方法+路径模板+query key 去重成接口清单（`_性能测试/接口清单/`） | `inventoryId`、`inventoryPath`、`inventoryMdPath`、`summary`（只读/可自动压测/写接口/不可重放）、`endpoints`、`login`、`warnings` |
| `perf_concurrency` | 读接口清单，对选中的接口逐个做并发阶梯（rampUp=0 同时发起），按 SLA 求最大安全并发；默认只读接口、可后台批次 | `status`、`batchId`、`items`（maxSafeThreads/安全吞吐/P95/首次越界阶段/单接口报告）、`batchReportPath`、`statePath` |
| `perf_status` | 查看产品性能测试状态与历史（可带 `runId` 看单次详情、`batchId` 看接口并发批次进度/结果） | 环境列表（不含密码）、历史测试、批次进度、报告路径 |

`perf_plan` / `perf_run` 主要参数：`product`、`env`、`url`、`method`、`headers`、`body`、`steps`、`authType`（none/basic/bearer）、`account`、`password`、`token`、`scenario`（benchmark/load/stress/soak(stability)/concurrency/spike/capacity/scalability）、`threads`（线程数，等价 `concurrency` 别名）、`durationSec`、`durationMin`、`stages`、`rampUpSec`、`thinkTimeMs`、`timeoutMs`、`connectTimeoutMs`、`sla`、`stability`、`serverSpec`、`csvFile`、`csvIgnoreFirstLine`、`expectStatus`、`expectText`、`loadgenThreadsLimit`、`autoRetryOnOverload`、`note`、`planId`；`perf_run` 另有 `background`。

场景默认值：
| scenario | 行为 | 默认 |
| --- | --- | --- |
| `benchmark` 基准测试 | 强制单接口、1 线程；完成后保存基准，后续同环境/同接口自动对比 | 1 并发 / 30 秒 |
| `load` 负载测试 | 未给 stages 时 25%→50%→75%→100% 阶梯 | 50 并发 / 120 秒（4 段） |
| `stress` 压力测试 | 未给 stages 时 20%→…→100% 阶梯 | 100 并发 / 150 秒（5 段） |
| `soak`（别名 `stability`）稳定性测试 | 固定并发、每线程无限循环持续请求某个接口/功能（最长 7 天）；常用 `durationMin:30/60`；报告输出时间窗趋势 + 前后段漂移 + 稳定性判定 | 10 并发 / 300 秒 |
| `concurrency` 并发争抢测试 | 固定并发；秒杀/抢券/库存扣减，靠业务断言 + postChecks 核对 | 10 并发 / 30 秒 |
| `spike` 尖峰/浪涌测试 | 10% → 100% 短时暴涨 → 10% 回落 | 50 并发 / 60 秒 |
| `capacity` 容量测试 | 20%→…→100% 阶梯；报告输出容量水位（安全并发/吞吐/P95/P99、70–80% 水位、越界阶段） | 100 并发 / 150 秒 |
| `scalability` 可扩展性/配置测试 | 25%→50%→100% 阶梯；报告输出线性度（并发倍率 vs 吞吐效率） | 50 并发 / 90 秒 |

单轮总时长上限：一般测试 3600 秒；`soak` 最长 7 天。30/60 分钟长稳**用 `perf_run background:true`**（立即返回 running/runId，用 `perf_status` 查询进度与结果）。给 `sla`（`p95Ms`/`p99Ms`/`avgMs`/`errorRatePct`/`minRps`/`serverErrorRatePct`/`timeoutRatePct`/`businessErrorRatePct`）才会判定通过/不通过；不给则给「健康参考」结论并明确标注未设 SLA。

### 稳定性测试（soak / stability）怎么用

- **持续请求方式**：`threads` 个线程并发，每个线程在 JMeter 的 LoopController 中无限循环（`loops=-1`）请求同一个接口/功能，直到调度时长（`durationSec`/`durationMin`）结束；因此这是“多线程 + 循环”的持续负载，不是只跑固定次数。
- **时长**：`durationMin:30`（半小时）或 `durationMin:60`（1 小时），等价于 `durationSec:1800/3600`；不传默认 300 秒（仅用于冒烟，正式长稳建议 ≥30 分钟）。
- **稳定性判定**（报告第三节「稳定性分析」）：自动按时间窗统计（30 分钟约 60 秒一窗、1 小时约 120 秒一窗），比较前/后各 20% 窗口：平均/P95/P99、吞吐、错误率。默认超过以下任一阈值即判 **不稳定**：P95 或平均漂移 > 50%、吞吐下降 > 20%、错误率上升 > 1 个百分点；此外有失败请求（超出 SLO 错误率容忍，未设 SLO 时任意失败）或任一时间窗超出 SLA（P95/P99/平均/错误率/最低吞吐）也判不稳定。可用 `stability:{windowSec,maxLatencyDriftPct,maxThroughputDropPct,maxErrorRateIncreasePct,maxErrorRatePct}` 调整。
- **长稳后台执行**：`perf_plan` → 用户确认 → `perf_run {planId, background:true}` 立即返回 `status:running`、`runId`；`perf_status {product, runId}` 查询进度（已运行时长、JTL 大小），完成后返回指标、SLA、稳定性判定与报告路径。后台任务在当前 DSH 进程内运行，退出 DSH 会中断；断线后需继续时用生成的 JMX 在 JMeter GUI 中运行。
- **自动复测**：稳定性测试**默认不自动复测**（避免 30–60 分钟再跑一整轮）；压测机超限/饱和时只提示推荐并发。需要自动复测可显式传 `autoRetryOnOverload:true`。

### 模块 / 整产品：页面接口探索 → 逐接口最大并发

当用户说「测某个模块 / 整个产品」而没有指定具体接口时，插件提供两个工具（不是只压登录页）：

1. **`perf_discover`** —— 页面接口探索与采集：
   - 范围：`scope:"product"`（按框架 `_框架配置/框架登记.json` 的 `modules[].route` 抓全部可用模块页面）、`scope:"module"` + `modules:["模块名"]`、或 `scope:"page"` + `urls:["/path"]`。**不猜路由**；带占位符/非后台/无路由的模块跳过并报告。
   - 登录：账号密码自动登录（`account`/`password`）；验证码/SSO 用 `storageState`（Playwright 登录态 JSON 路径）或 `interactiveLoginSec>0` 打开有头浏览器等用户人工登录；也可传已认证 headers/token。`baseUrl` 指向产品真正入口（如 `http://host:8000/PSH/`）；入口 404 时修正 `baseUrl`。
   - 采集：Playwright 打开页面（默认同源、默认无头），默认每个页面停留 `settleMs` 并做只读安全交互（页签、查询/搜索/详情/查看/刷新、下一页；**绝不点删除/提交/保存/审核/通过/下发/确认等危险按钮**）；可 `interact:false` 只抓页面加载。抓 XHR/fetch，按「方法 + 规范化路径 + query key」去重（数字 ID→`{id}`、UUID→`{uuid}` 等），记录样例 URL/请求体/非敏感请求头/状态、只读/写接口、可重放/不可重放原因、来源页面。
   - 清单落 `_性能测试/接口清单/<inventoryId>.json` 与 `.md`；捕获的 Cookie/Authorization 只写 `_性能测试/环境与账密.md`，清单/报告/JMX 不会出现明文凭据；敏感 query/请求体会脱敏并标为不可自动重放。
   - 覆盖限制：是“模块路由页面加载 + 安全交互触发的 XHR/fetch”，深层弹窗/表单提交/完整 CRUD 流程不会自动全部覆盖；需要提供操作步骤/更多 urls 或后续人工补充。不要把已抓到的清单说成系统全部接口。
2. **`perf_concurrency`** —— 逐接口并发阶梯求最大并发：
   - 读清单，默认只选**只读/读语义且可重放（2xx 样例）**接口：GET/HEAD/OPTIONS；以及页面加载/只读安全交互触发、**路径不含写动作段**的 POST 查询类接口（如 `/getList`、`/page`、`/dashboard/...`，`readOnlyBasis:"post-read-path"`）。`endpointIds`/`methods`/`include`/`exclude`/`maxEndpoints` 过滤。**路径含写动作段（save/update/delete/submit/approve 等）的 POST 与 PUT/PATCH/DELETE 默认不测**，用户明确同意才传 `includeUnsafe:true`（有副作用、不会回滚数据）；鉴权/登录/验证码类及不可重放接口始终跳过。
   - 每个接口**独立** plan + 运行，逐级并发阶梯默认 `1→2→4→8→16→32→50` 线程，每阶段 5 秒、`rampUp=0`（同一阶段所有线程**同时发起**）、预热 2 秒、`thinkTimeMs=0`；可用 `maxThreads`/`minThreads`/`stageDurationSec`/`stages`/`warmupSec` 调整。
   - 最大安全并发 = **满足 SLA 的最高并发阶段**（错误率、P95/P99/平均、最低吞吐；未传 SLA 默认错误率 ≤1%）。输出每接口：最大安全并发、对应安全吞吐/P95/P99、70–80% 水位建议、首次越界阶段（含原因）与单接口报告；全部阶段通过标 `*`（测试上限内未探到上限，建议提高 `maxThreads` 复测）。阈值判定已在容量分析中按 SLA 全量校验。
   - 接口多/耗时长时传 `background:true`：立即返回 `batchId` 与预计耗时，之后用 `perf_status({product,batchId})` 轮询；批次报告落 `_性能测试/报告/<batchId>-接口并发批次报告.md`，状态落 `_性能测试/接口清单/批次/<batchId>.json`。后台批次在当前 DSH 进程内执行，退出会中断。

## 标准流程 / 前置条件检查

`perf_plan` 会输出「前置条件检查清单」`checklist`，并按标准流程逐项向用户确认：

1. **需求与 SLO**：先定 SLO（如 P95<500ms、错误率<0.1%；可细分 5xx/超时/业务断言失败率）；
2. **场景建模**：接口列表 + 比例（`steps[].weight`，JMeter ThroughputController 百分比混合，真实流量比例）、思考时间、测试类型；
3. **脚本与参数化**：CSV 数据、多形态数据、断言；
4. **环境准备**：测试数据量是否接近生产、**预热 `warmupSec`**（预热阶段标签 `[预热]`，采样不计入统计）、压测机是否独立/容量是否够、服务端监控是否就绪（`observability`）；
5. **执行 + 监控**：压测机 CPU/内存自动采样 + JMeter JTL；错误率**分开统计**：超时 / 服务端 5xx / 客户端 4xx / 业务断言失败 / 网络 / 其他（请求类业务失败可用 `expectStatus`/`expectText` 断言）；
6. **定位瓶颈**：报告给优化建议 + 逐接口响应时间（平均/P50/P95/P99/最大/错误率）；
7. **调优复测**：`benchmark` 自动保存基线（`_性能测试/基线/`），后续同环境/同接口自动做**基准对比**（平均/P95/P99/吞吐/错误率变化 + 改善/退化判定）；`capacity`/`scalability` 输出容量水位与线性度。

### 测试数据就绪与数据库准备（不满足时向用户要数据库配置）

- `perf_plan` 未确认数据量时会把 `dataReadiness` 列入 `missing`：要求用户确认测试数据量/分布可接受（`dataReady:true`，可用 `dataVolumePct` 说明比例），或提供数据库连接（`dbHost/dbPort/dbName/dbSchema/dbUser/dbPassword`，**密码只写入 `_性能测试/环境与账密.md`**）与数据量要求 `dataChecks`（如 `[{table:"rcps.medcom_drug_inventory",minRows:100000}]`）；
- 插件用本机 Python + psycopg2 连库只读核对行数；数据不足时，按框架 `db-seeding` 规范准备造数 SQL 文件，提供 `dataPrepSqlFile` 并传 `prepareData:true`：`perf_run` 在压测前执行 SQL 并重新核对 `dataChecks`，不通过会**阻止开测**；执行记录落 `_性能测试/数据准备/`；
- 测试后可用 `postChecks: [{name,sql,expectValue}]` 做业务正确性核对（库存/唯一约束/计数等，SQL 返回标量与期望比较），结果写入报告（并发争抢测试尤其重要）；
- 数据库驱动不可用时，检查清单会说明原因，请用户确认 `dataReady:true` 或安装 psycopg2 / 手动核对。

## 线程数 / 并发数与自动复测

- 本插件中 **1 线程 = 1 个并发虚拟用户（VU）**：每个线程同一时刻最多 1 个在途请求，多步场景按步骤顺序执行；`rampUpSec` 内逐步爬升到设定线程数。`threads` 与 `concurrency` 两个参数等价（同时给时以 `threads` 为准）。
- `perf_plan` 会根据压测机硬件给出**线程数/并发数推荐范围** `loadgenRecommendation`（`min`–`max`、建议起步 `start`、`basis` 依据），例如压测机 8 逻辑核 / 16 GB 内存 → 推荐范围 16–160、起步 30（经验公式：`min(2000, 逻辑核×20, 内存GB×25)`；只是经验值、非硬上限）。可用 `loadgenThreadsLimit` 直接指定你认可的压测机线程数上限。
- **超限处理**：若你设置的线程数超过推荐上限，或实测压测机 CPU/内存饱和（CPU 平均 ≥80% / 峰值 ≥90%、内存峰值 ≥95% 或空闲 <0.3 GB），`perf_run` 会：
  1. 在结果中明确提示「压测机并发超限 / 可能被压测机限制」；
  2. 默认**自动按推荐并发复测一次**（`autoRetryOnOverload` 对一般场景默认 `true`；`soak` 稳定性场景默认 `false`，可在 plan/run 显式传 `true` 打开；复测按推荐并发等比例缩放阶段、保持接口/场景/时长不变）；
  3. 返回 `autoRetry.triggered`、`autoRetry.retry`（复测运行、指标、报告）与 `effectiveRun`；工具文本以**复测结果**为有效结论，原始超限运行保留并标注仅供参考。关闭自动复测时只给出 `autoRetry.suggestedThreads` 推荐并发与提示。
- **测最大并发/容量拐点**：建议使用 `scenario:"stress"` 在推荐范围内阶梯升压（如 `start → max`），报告「分阶段结果」会给出每级并发的吞吐、平均/P95/P99、错误率；取错误率/SLA 越界前一级作为最大安全并发及对应响应时间。若推荐上限内仍未出现拐点，说明目标容量可能受限于压测机，需要独立/分布式压测机。
- **接口与响应时间**：报告新增「六、接口与响应时间」，列出每个测试接口（方法 + URL + 标签 + 请求头名称 + 请求体字节数 + 断言 + 超时）和逐接口的请求数、失败数、错误率、吞吐、平均/P50/P95/P99/最大时延；`perf_run` 返回的 `interfaces` 也带同样数据，工具摘要会直接列出。

## 命令行兜底

```powershell
node D:\dsh-framework\_plugin\dsh-perf-test-framework\lib\cli.js doctor
node D:\dsh-framework\_plugin\dsh-perf-test-framework\lib\cli.js plan --root D:\dsh-framework --product 示例产品 --args '{"env":"示例环境","url":"http://192.168.1.100:8000/login","threads":5,"durationSec":20}'
node D:\dsh-framework\_plugin\dsh-perf-test-framework\lib\cli.js run --root D:\dsh-framework --planId <计划ID>
node D:\dsh-framework\_plugin\dsh-perf-test-framework\lib\cli.js gui --root D:\dsh-framework --product 示例产品 --planId <计划ID>
node D:\dsh-framework\_plugin\dsh-perf-test-framework\lib\cli.js status --root D:\dsh-framework --product 示例产品
```

## 测试

```powershell
cd D:\dsh-framework\_plugin\dsh-perf-test-framework
npm test
```

测试会启动本地 HTTP 服务（/ok、/slow、/fail）并用真实 JMeter 在临时目录跑完整 `perf_plan` → `perf_run` → `perf_status` 流程，不污染框架产品目录。需要本机可用的 Java + JMeter；没有时测试会明确跳过端到端部分并给出原因。

## 已知边界

- 目标服务器内部指标（CPU/内存/GC/线程池/慢 SQL）需另行采集；优化建议基于客户端可观测指标 + 通用工程经验，不臆造服务端数据。
- 压测机 CPU/内存按 1 秒采样整机资源；若压测机资源接近上限，报告会提示结果可能受压测机限制（建议分布式/独立压测机）。
- 服务端 CPU/内存/GC/慢 SQL/连接数、数据库运行指标、磁盘 IO/网络带宽、前端首屏/可交互时间 **不由本插件自动采集**（插件只采压测机 CPU/内存 + 客户端 JTL）；需外部监控/前端工具配合，报告会明确说明未采集项。
- JTL 以整文件读入解析（在 JMeter 结束后进行）；30–60 分钟长稳在高吞吐（数千 req/s）下 JTL 可能达到 GB 级，建议合理设置并发/时长、监控磁盘空间并及时归档；必要时缩短时长或降低并发后再复测。
- `soak` 支持最长 7 天；**30/60 分钟长稳请用 `background:true`**，避免一次工具调用长时间阻塞。后台任务在当前 DSH 进程内运行，退出 DSH 会中断；执行前需确认时间窗、压测机不休眠，必要时由用户用生成的 JMX 在 JMeter 中运行并回传结果。
- 压测机与目标同机时会提示结果仅供参考。
- `perf_discover` 需要 Playwright 浏览器驱动（自动找 `@playwright/mcp` 自带的 playwright / 全局 npm / `DSH_PERF_PLAYWRIGHT` / `playwrightModule`）与本机 Edge/Chrome；默认用 `msedge`。页面接口探索只覆盖模块路由页面加载 + 只读安全交互触发的同源 XHR/fetch（深层弹窗/表单提交流程不会自动全覆盖）；默认不抓跨域第三方与静态资源；需要完整覆盖时提供操作步骤/更多 urls 或 HAR 后补充。接口清单/批次状态在 `_性能测试/接口清单/` 下，属于产品级归档，不写模块目录。
- 支持 HTTP(S)；WebSocket/gRPC/JDBC 等协议暂未覆盖（可后续扩展 JMeter 插件/采样器）。
