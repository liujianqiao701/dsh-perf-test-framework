# 性能测试插件使用说明（JMeter 驱动）

## 何时触发

在会话里说 **「进行性能测试」**（或 压测 / 并发测试 / 负载测试 / 压力测试 / 稳定性测试 / 性能优化 / 测某个模块 / 测整个产品）即会加载 `performance-test` skill 并走插件流程。插件同时在系统提示词里注入了触发规则，不依赖你记住工具名。

## 运行环境（无需本机安装 JMeter）

**运行时策略：执行前先检测本机 JMeter —— 本机优先，内置兜底。**

- **本机有 JMeter**：优先用本机 JMeter 执行性能测试，并按**本机 JMeter 版本**生成可导入脚本（`jmeter="<本机版本>"`）。导入你自己的 JMeter 即可使用。
- **本机没有 JMeter**：回退插件自带便携运行时 `vendor/jmeter`（Apache JMeter 5.6.3）+ `vendor/jre`（JRE 1.8.0_441，约 368 MB），生成通用可导入脚本（JMeter 5.6.3 格式）；用户电脑没装 JMeter / Java 也能执行性能测试和一键导入 JMeter GUI，可离线使用。

定位顺序：
- JMeter：调用参数/插件配置 `jmeterHome` → 本机 `JMETER_HOME` → 系统常见目录 → PATH → 插件内置 `vendor/jmeter`（兜底）；
- Java：调用参数/插件配置 `javaHome` → 本机 `JAVA_HOME` → 系统常见目录 → PATH（Java 8+）→ 插件内置 `vendor/jre`（兜底）。

`perf_plan` 体检、报告和 `doctor` 会标注运行时来源（本机：环境变量/配置指定/系统目录/PATH；兜底：插件内置）以及脚本按哪个 JMeter 版本生成。本机 JMeter 低于 3.0 时不支持 `-e -o` HTML Dashboard，插件会自动跳过该步，Markdown 报告与脚本仍正常生成。

仅当回退到内置运行时时，插件才把它复制到 `%LOCALAPPDATA%\dsh-perf-test-framework\runtime`（约 378 MB，约 20 秒，仅一次）再执行，避免工作区目录的 Windows 完整性标签/ACL 限制 Java 写文件；缓存位置可用环境变量 `DSH_PERF_RUNTIME_DIR` 调整。本机已有 JMeter 时不会触发复制。

## 标准流程（用户看到的）

1. **你只说「进行性能测试」**：模型调用 `perf_plan`。
2. **插件列出前置条件**：产品/环境、目标 URL 与请求、鉴权（Basic/Bearer/自定义头）、测试类型、并发、时长、SLA（可选）、目标服务器规格（可选）、CSV 参数化（可选）。缺失的会明确列为「需要补充」，用了默认值的会列为「需要确认」。
3. **插件先给耗时预估**：`约 X 分 Y 秒（测试执行 + JMeter 启动/HTML 报告开销）`。模型会把预计耗时告诉你并等你确认。
4. **你确认后**：模型调用 `perf_run`（传 `planId`）；插件执行 JMeter、生成报告、返回结论/关键指标/报告路径/前几条优化建议。**30/60 分钟稳定性测试**加传 `background:true`：工具立即返回 running 与 runId，之后用 `perf_status` 轮询进度/结果。
5. **看报告**：打开 `<产品>/_性能测试/报告/<runId>-性能测试报告.md`；原生交互式看板在 `数据/<runId>/html/index.html`（JMeter 官方 HTML Dashboard）。

之后无论再跑并发、负载、压力还是稳定性测试，只要还是这个产品，报告与证据都会归档在 `<产品>/_性能测试/` 下，`perf_status` 可随时查看历史。

## 线程数 / 并发数与自动复测

- 本插件中 **1 线程 = 1 个并发虚拟用户**：每个线程同一时刻最多 1 个在途请求，多步场景按顺序执行，`rampUpSec` 内逐步爬升到设定线程数。`threads` 与 `concurrency` 是等价别名（同时给以 `threads` 为准）。
- `perf_plan` 会根据压测机硬件给出**线程数/并发数推荐范围**（`min`–`max`、建议起步 `start`、依据 `basis`）。例如 8 逻辑核 / 16 GB 内存的压测机 → 推荐 16–160、建议起步 30（经验公式 `min(2000, 逻辑核×20, 内存GB×25)`，非硬上限）。可以用 `loadgenThreadsLimit` 直接指定你认可的压测机线程上限。
- 你设置的线程数**超过推荐上限**，或实测压测机 CPU/内存**饱和**（CPU 平均 ≥80% / 峰值 ≥90%、内存峰值 ≥95% 或空闲 <0.3 GB）时：
  1. 结果会明确提示“压测机并发超限 / 结果可能受压测机限制”；
  2. 默认**自动按推荐并发复测一次**（`autoRetryOnOverload` 默认 `true`，可传 `false` 关闭；复测保持接口/场景/时长不变，阶段按比例缩放）；
  3. 工具返回 `autoRetry`、`effectiveRun`；汇报以复测结果为准，原始超限运行保留并标注“仅供参考”。关闭自动复测时给出 `autoRetry.suggestedThreads`，建议按该并发重测。
- 要测**最大并发/容量拐点**：用 `scenario:"stress"` 在推荐范围内阶梯升压（如 `start → max`），报告分阶段结果给出每级并发的吞吐、平均/P95/P99 和错误率；以错误率/SLA 越界前一级作为最大安全并发及对应响应时间。推荐上限内仍未出现拐点 → 说明可能受限于压测机，需要独立/分布式压测机。
- **接口与响应时间**：报告会写清测试接口（方法 + URL + 标签 + 请求头名称 + 请求体字节数 + 断言 + 超时），并给出逐接口的请求数、失败数、错误率、吞吐、平均/P50/P95/P99/最大时延；`perf_run` 返回的 `interfaces` 和工具摘要同样包含逐接口响应时间。

## 8 类测试与标准流程

`perf_plan` 输出前置条件检查清单（`checklist`），按流程向用户确认：

1. **SLO 定义**：如 P95 < 500ms、错误率 < 0.1%，还可细分 `serverErrorRatePct` / `timeoutRatePct` / `businessErrorRatePct`；
2. **场景建模**：接口列表 + 流量比例（`steps[].weight`，用 ThroughputController 按百分比混合）、思考时间、测试类型；
3. **脚本/参数化**：CSV 数据、断言（`expectStatus`/`expectText`）、多形态数据；
4. **环境准备**：测试数据量是否接近生产、预热（`warmupSec`，预热阶段采样不计入统计）、压测机是否独立/容量、服务端监控（`observability`）；
5. **执行 + 监控**：压测机 CPU/内存采样 + JTL；错误分开统计（超时 / 5xx / 4xx / 业务断言失败 / 网络 / 其他）；
6. **定位与调优复测**：报告优化建议 + 基准对比（benchmark 自动保存基线；后续同环境/同接口测试自动对比）+ 容量水位/线性度。

测试类型：`benchmark` 基准（单接口 1 线程，保存基线）、`load` 负载、`stress` 压力（找拐点）、`soak`（别名 `stability`）稳定性（最长 7 天）、`concurrency` 并发争抢、`spike` 尖峰浪涌、`capacity` 容量水位、`scalability` 可扩展性/配置测试。

### 稳定性测试（soak / stability）

- **持续请求**：`threads` 个线程同时运行，每线程用 JMeter LoopController 无限循环（loops=-1）请求同一接口/功能，直到 `durationSec`/`durationMin` 调度时长结束——多线程 + 循环的持续负载。
- **时长**：`durationMin:30`（半小时）/ `durationMin:60`（1 小时），等价 `durationSec:1800/3600`；默认 300 秒仅适合冒烟。
- **稳定性判定**：报告第三节按时间窗统计（30 分钟约 60 秒一窗、1 小时约 120 秒一窗），前/后各 20% 窗口对比平均/P95/P99、吞吐、错误率。默认阈值：P95/平均漂移 > 50%、吞吐下降 > 20%、错误率上升 > 1 个百分点 → 判不稳定；失败请求（超出 SLO 错误率容忍，或无 SLO 时任意失败）或任一时间窗超出 SLA 也判不稳定。可用 `stability` 对象调整 `windowSec / maxLatencyDriftPct / maxThroughputDropPct / maxErrorRateIncreasePct / maxErrorRatePct`。
- **后台运行**：`perf_run {planId, background:true}` 立即返回 `status=running`、`runId`；`perf_status {product, runId}` 显示已运行时长、JTL 大小、进度，完成后给出指标、SLA、稳定性判定与报告路径。后台任务在当前 DSH 进程内运行，退出 DSH 会中断；断线后继续请用生成的 JMX 在 JMeter GUI 运行。
- **自动复测**：soak 默认不自动复测（避免重跑 30–60 分钟）；显式 `autoRetryOnOverload:true` 才开启。

### 测试数据就绪检查 / 数据准备 / 业务核对

- 未确认数据量时，`perf_plan` 把 `dataReadiness` 列入 `missing`，请用户确认 `dataReady:true`，或提供 `dbHost/dbPort/dbName/dbSchema/dbUser/dbPassword` + `dataChecks`（如 `[{table:"rcps.xxx",minRows:100000}]`）。密码只写入 `../环境与账密.md`。
- 插件用本机 Python + psycopg2 连库只读核对行数；数据不足时可按框架 `db-seeding` 准备造数 SQL，传 `dataPrepSqlFile` + `prepareData:true`，`perf_run` 在执行压测前跑 SQL 并复核，不通过会阻止开测；记录在 `数据准备/`。
- 测试后 `postChecks`（`[{name,sql,expectValue}]`）做业务正确性核对（库存/唯一约束/计数），结果写入报告；并发争抢类测试尤其需要。
- 本插件不自动采集服务端 CPU/GC/慢 SQL/连接数/磁盘 IO/网络/前端指标；这些需外部监控/前端工具配合，报告会写明未采集项。

## 模块 / 整产品：页面接口探索 → 逐接口并发测最大并发

当用户要测**某个模块**或**整个产品**（没有指定单个接口）时：先 `perf_discover`，再 `perf_concurrency`。

### 1. perf_discover（页面接口探索）

- 范围：`scope:"product"` 按 `_框架配置/框架登记.json` 的 `modules[].route` 遍历所有可用模块；`scope:"module"` + `modules:["模块名"]`；`scope:"page"` + `urls:["/path"]`。不猜路由，带占位符/非后台/无路由的模块跳过并列入结果。
- 登录：`account`/`password` 自动登录；验证码/SSO 用 `storageState`（Playwright 登录态 JSON 文件路径）或 `interactiveLoginSec>0`（打开有头 Edge 等用户人工登录，先告知用户）；已认证会话可传 `headers`/`token`。`baseUrl` 要指向真实入口（上下文路径如 `/PSH/` 必须带）。
- 采集：Playwright 默认无头、同源，抓 XHR/fetch；每页等待网络稳定 + `settleMs`，默认 `interact:true` 做**只读安全交互**（页签、查询/搜索/详情/查看/刷新、下一页；不点删除/提交/保存/审核/通过/下发/确认等）；`interact:false` 只抓页面加载。
- 去重与标记：按「方法 + 规范化路径 + query key」去重（数字→`{id}`、UUID→`{uuid}`、16+ hex→`{hex}`、日期→`{date}`），记录样例 URL/请求体/非敏感头/响应状态、来源页面、`readOnly`、`replayable`、`autoTestable` 及原因；敏感 query / 敏感请求体 / 非 2xx / 二进制 multipart 等标为不可自动重放并脱敏。
- 产物：`_性能测试/接口清单/<inventoryId>.json` 与 `.md`；捕获的 Cookie/Authorization 只写 `_性能测试/环境与账密.md`，清单/报告/JMX 无明文凭据。
- 覆盖边界：抓取到的是「模块路由页面加载 + 只读安全交互」触发的接口；深层弹窗、表单提交、完整 CRUD 流程不会自动全覆盖，需补充操作步骤 / 更多 urls / HAR。

### 2. perf_concurrency（逐接口并发阶梯求最大并发）

- 读清单（`inventoryId`，省略取最新；`endpointIds`/`methods`/`include`/`exclude`/`maxEndpoints` 过滤）；默认选**只读/读语义且可自动重放**接口：GET/HEAD/OPTIONS，以及页面加载/只读安全交互触发、**路径不含写动作段**的 POST 查询类接口（如 `/getList`、`/page`、`/dashboard/...`；`readOnlyBasis="post-read-path"`）。**路径含写动作段（save/update/delete/submit/approve 等）的 POST 与 PUT/PATCH/DELETE 默认不测**，用户明确同意后才传 `includeUnsafe:true`（有副作用、不回滚数据）；鉴权/登录/验证码类不可测。
- 每接口独立 plan/run；逐级阶梯默认 `1→2→4→8→16→32→50` 线程，每阶段 5 秒、**rampUp=0（同阶段所有线程同时发起）**、预热 2 秒、thinkTime 0；可传 `minThreads`/`maxThreads`/`stageDurationSec`/`stages`/`warmupSec`。
- 判定：某阶段安全 = 满足 SLA（错误率、P95/P99/平均、最低吞吐；未给 SLA 默认错误率 ≤1%）；**最大安全并发 = 满足 SLA 的最高阶段**；输出安全吞吐/P95/P99、首次越界阶段（含原因）、单接口报告。所有阶段通过标 `*`（测试上限内未探到上限，建议提高 maxThreads 复测）。
- 批次：`background:true` 立即返回 `batchId`、`statePath`、预计耗时；用 `perf_status({product,batchId})` 轮询；批次报告 `_性能测试/报告/<batchId>-接口并发批次报告.md`；状态 `_性能测试/接口清单/批次/<batchId>.json`；后台在当前 DSH 进程内，退出会中断。

## 自己导入 JMeter 运行

每轮计划（`perf_plan`）都会在 `<产品>/_性能测试/脚本/` 生成：

- `<计划ID>.jmx`：可直接在 JMeter GUI → File → Open 打开。线程组、并发、时长、目标 URL、方法、请求头/请求体、断言、CSV 参数化等**非敏感配置已内联**，在 JMeter 里点 ▶ 即可运行。
- `<计划ID>-一键导入.cmd`（配套 `<计划ID>-open.ps1`）：**双击一键导入** —— 自动启动 JMeter GUI 并加载该脚本；Basic/Bearer/Token/Cookie 等凭据会自动从 `../环境与账密.md` 读取并临时注入（系统临时 properties 文件，关闭 JMeter 后删除），不会写进 `.jmx`。
- `<计划ID>-data.csv`：CSV 参数化数据的副本（如有）。
- `脚本/README.md`：脚本清单与两种导入方式说明。

说明：
- 脚本里的凭据字段只有 `${__P(perfToken,)}` / `${__P(perfUser,)}` / `${__P(perfPass,)}` / `${__P(perfSecretN,)}` 占位符，**不含明文密码/Token**。无鉴权计划直接打开 `.jmx` 就能跑；带鉴权的计划请用一键导入，或自行在 JMeter 的 `bin/user.properties` 里配置这些属性后再打开。
- 一键导入只加载脚本，**不会自动开始压测**；请在 JMeter GUI 里确认后点 ▶ 运行。
- 一键导入等价于：`node <插件>/lib/cli.js gui --root <框架根> --product <产品> --planId <计划ID>`；加 `--dry-run` 只校验、不启动 GUI。
- CSV 在脚本里是本机绝对路径（已复制到 `脚本/` 下）；换机器拷贝整个 `_性能测试` 文件夹时请重新生成或修改 CSV 路径。

## 报告里看什么

- **一、结论**：通过/未通过（有 SLA）或健康/需关注（未设 SLA），一句话概括关键指标。
- **二、关键指标**：总请求、成功率、吞吐 req/s、平均/P50/P90/P95/P99/最大时延、错误率、流量。
- **三、分阶段结果**：阶梯负载/压力测试每阶段的并发→吞吐→时延→错误率，用于识别瓶颈拐点；**soak** 还包含「稳定性分析」：稳定性判定、前/后段对比表、超 SLO 时间窗/问题清单、每个时间窗的请求数/吞吐/平均/P95/P99/错误率明细。
- **四、SLA 判定**：P95/P99/平均时延、错误率、最小吞吐逐项对照。
- **五、压测环境与硬件**：压测机 CPU/内存/磁盘/网卡、目标服务器规格（用户提供）、JMeter/Java 版本、压测机执行期 CPU/内存采样；压测机与目标同机时明确警告。
- **六、接口与响应时间**：测试接口清单（方法/URL/标签/请求头名称/请求体大小/断言/超时）+ 逐接口请求数、平均、P50/P95/P99、最大时延、错误率。
- **七、错误分析**：错误码/消息 Top、失败样例（最多 8 条）。
- **八、性能优化建议**：每条含「依据（本次实测）→ 建议 → 怎么验证」，按高/中/低优先级排序；另有通用后续测试建议与最大并发测法建议。
- **九、测试配置与执行**：线程数/并发数与压测机推荐范围、阶段配置、预计 vs 实际耗时、产物链接（JMX/JTL/HTML/log/JSON）。
- **十、局限与说明**：明确未采集服务端内部指标，避免过度解读。

## 凭据处理

- 明文账号/口令/Token/Cookie/Authorization **只写入** `<产品>/_性能测试/环境与账密.md`（结构化 JSON 区块供插件复跑时读取）。
- `性能测试登记.json`、`环境配置/<env>.json`、`计划/<planId>.json`、`.jmx`、报告均不含明文密码/Token。
- 执行时通过 JMeter `-q` 临时 properties 文件传入凭据（`perfUser/perfPass/perfToken/perfSecretN`），执行结束即删除；`.jmx` 里是 `${__P(key,)}` 占位符。
- 模型回复中不会回显密码/Token；如你担心明文落盘，可在压测完成后手动清理 `环境与账密.md` 中的对应字段。

## 优化建议怎么来的

基于本次实测数据 + 规则化工程经验，例如：
- 5xx / 429 / 401 / 404 / 超时 → 区分服务端过载、限流、鉴权、路径或网络问题；
- P95 偏高 / P99 远高于 P95 → 慢接口、连接池排队、GC 停顿、锁等待、慢 SQL；
- 阶梯升压后吞吐平台 / 时延放大 / 某阶段错误率越界 → 定位容量拐点与瓶颈资源；
- 压测机 CPU/内存接近上限 → 结果可能被压测机限制，建议分布式或扩容压测机；
- 压测机与目标同机 → 结果仅供参考；
- 稳定性测试时间窗前/后段 P95/平均时延、吞吐、错误率漂移 + SLA 越界 → 判稳定/不稳定（提示泄漏/累积风险；客户端指标无法单独证明内存泄漏，需结合服务端监控）；
- 测试时长过短、无思考时间 → 提示基线复测方式。

这些建议是**排查起点**，不是对服务端内部状态的断言；结合服务端监控（CPU/GC/线程池/DB 连接池/慢 SQL）一起看才能定性。
