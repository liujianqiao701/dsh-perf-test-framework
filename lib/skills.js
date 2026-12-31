/**
 * 内嵌 runtime skill：只要用户提到「性能测试 / 压测 / 并发 / 负载 / 压力 / 稳定性」就会匹配加载。
 * 工具名必须与 lib/tools.js 里的注册名逐字一致：perf_plan / perf_run / perf_discover / perf_concurrency / perf_status。
 */
export const SKILLS = [
  {
    name: 'performance-test',
    description:
      '性能测试插件（dsh-perf-test-framework，JMeter 驱动）。凡涉及「进行性能测试 / 压测 / 压测一下 / '
      + '并发测试 / 负载测试 / 压力测试 / 稳定性测试 / 浸泡测试 / 性能优化建议 / QPS / 吞吐 / P95 / '
      + '响应时延 / 性能报告 / JMeter」时加载。流程：先 perf_plan 收集前置条件（目标 URL、环境、账号/鉴权、'
      + '并发、时长、SLA）并给出预计耗时，用户确认后 perf_run 执行并生成完整报告（指标、硬件、环境、优化建议），'
      + '产物统一归档到 <产品>\\_性能测试\\（报告 / 环境配置 / 环境与账密 / 硬件信息），同一产品多轮测试都在该目录下；'
      + '每轮计划还会生成可导入 JMeter GUI 的 .jmx 脚本与一键导入启动器（_性能测试\\脚本\\）。'
      + '执行前先探测本机 JMeter：有则按本机版本执行并生成对应版本脚本；没有则用插件内置 JRE + JMeter 5.6.3 生成通用可导入脚本，无需本机安装。'
      + 'perf_plan 会给出压测机线程数/并发数推荐范围；超限或压测机资源饱和时自动按推荐并发复测；报告记录接口清单与逐接口响应时间。'
      + '用户要求测某个模块/整个产品（不指定具体接口）时：perf_discover 用 Playwright 探索页面并抓取 XHR/fetch 接口清单 → 逐接口 perf_concurrency 并发阶梯测最大安全并发（默认只测只读接口，写接口需显式 includeUnsafe:true）；大清单用 background + perf_status(batchId)。',
    whenToUse: '用户说「进行性能测试」或任何性能/压测/负载/并发/性能优化相关请求时。',
    content: `# 性能测试（dsh-perf-test-framework / JMeter）

> 工具：**perf_plan**（前置条件 + 体检 + 耗时预估）、**perf_run**（执行 + 报告 + 优化建议）、**perf_discover**（模块/产品页面接口探索与清单）、**perf_concurrency**（逐接口并发阶梯测最大并发）、**perf_status**（历史归档 / 批次进度）。
> 产物统一落：\`<产品>\\_性能测试\\\` —— 报告在 \`报告\\\`、证据在 \`数据\\<runId>\\\`、环境在 \`环境配置\\\`、
> 账密在 \`环境与账密.md\`、硬件在 \`硬件信息.md\`。同一个产品的多轮并发/负载/压力/稳定性测试全都归档在这里，不要放到模块目录。

## 铁律（必须照做）

1. **用户只要说「进行性能测试 / 压测 / 负载测试 / 并发测试 / 压力测试 / 稳定性测试」，第一步就调 \`perf_plan\`**，
   不要先手工跑 JMeter 命令，也不要直接跳到 \`perf_run\` 不告诉用户耗时。
2. **前置条件要提前问用户**。\`perf_plan\` 会返回 \`missing\`（必填缺项）与 \`confirmItems\`（待确认，含默认值）。
   把这两份清单用**一条简洁消息**问用户（问题多时用 \`ask_user_question\`），并说明已采用的默认值。
   需要确认的典型前置条件：
   - 产品（框架下有多个产品时必须明确）与环境名称；
   - 要压的目标：完整 URL（或 steps 多步场景）、HTTP 方法、请求头/请求体；
   - 鉴权：无需鉴权 / Basic（账号+密码）/ Bearer Token / 自定义 Cookie 等；
   - 测试类型：并发（concurrency）/ 负载（load）/ 压力（stress）/ 稳定性（soak）；
   - **线程数/并发数**（先看 \`perf_plan\` 返回的**压测机线程数推荐范围** \`loadgenRecommendation.min/start/max\`，再让用户设定；
     本插件中 **1 线程 = 1 个并发虚拟用户**，每个线程同一时刻最多 1 个在途请求，多步场景按顺序执行；参数可用 \`threads\` 或 \`concurrency\` 别名）、
     时长（或显式 stages）、思考时间（可选）；
   - SLA 阈值（可选：p95Ms / p99Ms / errorRatePct / minRps——给了才能判定通过/不通过）；
   - 目标服务器规格（可选：CPU/内存/OS/部署方式/数据库）；
   - 参数化 CSV（可选，路径 + 变量）。
3. **必须告诉用户大概执行多久**：引用 \`perf_plan\` 返回的 \`estimateText\` / \`estimateSeconds\`
   （= 测试执行时长 + JMeter 启动与 HTML 报告开销）。**在调用 \`perf_run\` 之前**就把预计耗时告诉用户并等确认；
   \`perf_run\` 默认同步执行，执行期间用户看不到中间进度；**长时间稳定性测试（30 分钟 / 1 小时）必须传 \`background:true\`**，
   工具会立即返回 \`status=running\` 与 \`runId\`，之后用 \`perf_status(runId)\` 轮询进度和结果。
   同时把**压测机线程数推荐范围**（\`loadgenRecommendation\`：min–max、建议起步 start）与用户设置的线程数是否超限告诉用户；
   \`perf_plan\` 默认开启「压测机超限时按推荐并发自动复测一次」，若会触发会额外增加约 \`retryEstimateSeconds\` 秒，也要提前说明（可传 \`autoRetryOnOverload:false\` 关闭）。
4. 用户确认后调用 \`perf_run\`：
   - 传 \`planId\`（来自 perf_plan）即可，凭据已在 \`环境与账密.md\` 时不需再传；
   - 稳定性测试（30/60 分钟）加传 \`background:true\`；返回 \`running\` 后告诉用户运行 ID 与查询方式，定期调用 \`perf_status\` 直到 \`status=completed\`；
   - 若用户是在确认消息里才给密码/Token，把 \`password\`/\`token\`/\`account\`/\`headers\` 一并传给 \`perf_run\`（会写入环境账密）；
   - 若用户一次就把全部前置条件给齐且明确要求直接测，可以先 \`perf_plan\` 再立即 \`perf_run\`（仍需先告知预计耗时）。
5. **不绕过插件**：不要手工拼 .jmx 或直接跑 jmeter 命令（除非用户明确要求用 CLI 或排查环境）。
6. **结果必须汇报**：结论（SLA 判定 / 未设 SLA 时的健康参考）、关键指标（吞吐、平均/P95/P99、错误率）、
   报告绝对路径、前 2–3 条最高优先级优化建议、下一步复测建议。**不要把完整报告正文粘贴到对话**——
   读 \`报告/<runId>-性能测试报告.md\` 后给用户要点，完整内容让用户看文件。
   **同时告诉用户 JMeter 脚本位置**：\`_性能测试/脚本/<planId>.jmx\` 可在 JMeter GUI 用 File → Open 导入；
   想一键导入就双击 \`_性能测试/脚本/<planId>-一键导入.cmd\`（自动启动 JMeter GUI 并从环境与账密.md 临时注入凭据，不写入脚本）。
   **逐接口响应时间**：用返回的 \`interfaces\` 汇报每个接口（标签）的请求数、平均/P50/P95/P99、错误率；报告第六节有完整接口清单与逐接口响应时间。
7. **密码/Token 不回显**：不要把它们贴进回复或报告；只告诉用户已保存到 \`<产品>\\_性能测试\\环境与账密.md\`。
8. **生产环境谨慎**：如果是生产环境，先向用户确认是否允许压测、时间窗和最大并发；不要擅自对生产做高并发/长时间压测。
9. **失败也要交代**：\`perf_run\` 返回 status=failed 时，把失败原因（目标不可达 / 鉴权缺失 / JMeter 未就绪）、
   失败报告路径和排查建议告诉用户；修正后重新 \`perf_plan\` → \`perf_run\`。
10. **同一产品多轮测试**都走插件，插件自动把每次运行登记到 \`性能测试登记.json\` 与 \`README.md\` 历史表；
    不要手工另建目录或把报告挪走。
11. **执行前先检测本机 JMeter：本机优先、内置兜底**。插件会自动探测本机 JMeter（调用参数/配置 \`jmeterHome\` → \`JMETER_HOME\` → 常见目录 → PATH）；
    检测到本机 JMeter 就用**本机版本**执行，并生成版本标记一致（\`jmeter="<本机版本>"\`）的可导入脚本；
    未检测到则回退插件内置 JMeter 5.6.3 + JRE，生成**通用可导入脚本**（JMeter 5.6.3 格式），用户电脑无需安装 JMeter/Java。
    用户若说「我电脑没装 JMeter」，直接告诉他插件会自动使用内置运行时、无需安装，继续按流程执行；
    用户若想指定某个版本，可用 \`jmeterHome\` 显式指定。\`perf_plan\` 的体检结果会显示运行时来源与脚本按哪个 JMeter 版本生成。
12. **压测机并发容量与自动复测**：
    - \`perf_run\` 返回 \`autoRetry.triggered=true\`：说明你设置的线程数/并发超过压测机推荐上限，或实测压测机 CPU/内存饱和；
      插件已按推荐并发复测一次。汇报时**以 \`effectiveRun\` / \`autoRetry.retry\`（复测）结果为准**，并说明原设置为何不可靠；
    - \`autoRetry.overRecommended\` 或 \`autoRetry.loadgenSaturated\` 为 true 但未触发（如用户关闭了自动复测）：把 \`autoRetry.suggestedThreads\`（建议并发）告诉用户并建议重测；
    - 想测出目标服务的**最大并发/容量拐点**：建议用 \`scenario:"stress"\` 在压测机推荐范围内阶梯升压（报告分阶段结果列出每级并发的吞吐、平均/P95/P99、错误率）；推荐范围内仍未出现拐点时说明可能受限于压测机，需要独立/分布式压测机，不要无限加大线程；
    - 接口与响应时间要写清楚：测试的是哪个接口（方法 + URL + 标签）、请求头/请求体概况、断言、超时，以及每个接口的响应时间。
13. **8 类测试按目的选，不要都当成并发压**：
    - \`benchmark\` 基准：单接口、单用户（强制 1 线程），拿干净基线；完成后自动存基线（\`基线/\`），后续同环境/同接口测试报告自动做基准对比；
    - \`load\` 负载：阶梯升到预期业务量，看能否扛住且 SLO 达标；
    - \`stress\` 压力：持续阶梯加压找拐点（TPS 不再随并发上升、时延飙升），回答最多能撑多少；
    - \`soak\`（别名 \`stability\`）稳定性/疲劳：固定并发、多线程**无限循环**持续请求某个接口/功能直到时长结束（JMeter LoopController loops=-1 + scheduler；最长支持 7 天）。常用 \`durationMin:30\`（半小时）或 \`durationMin:60\`（1 小时）；建议在预期业务负载的 70–80% 下运行，检查时间窗趋势、P95/吞吐/错误率前后段漂移，抓内存泄漏/连接池耗尽/日志磁盘/缓存击穿。30/60 分钟必须用 \`perf_run background:true\` + \`perf_status\` 轮询（见下）；
    - \`concurrency\` 并发/争抢：秒杀、抢券、库存扣减，重点不是 TPS 而是超卖/死锁/脏读/唯一约束冲突——必须配业务断言和/或 \`postChecks\`（测试后 SQL 核对）；
    - \`spike\` 尖峰/浪涌：低负载 → 短时暴涨 → 回落，验证限流/熔断/自动扩容；
    - \`capacity\` 容量：阶梯升压，报告输出容量水位（安全并发、对应吞吐与 P95/P99、建议 70–80% 水位、越界阶段）；
    - \`scalability\` 可扩展性/配置：报告给出阶段线性度（并发×倍数 vs 吞吐效率），用于评估加机器/调线程/JVM/连接池后的扩展性；配置/机器变更需用户执行后用同计划复测对比。
14. **标准流程：先把前置条件问清、查清，再开测**。\`perf_plan\` 的 \`checklist\` 就是逐项检查表，要在回复里把缺失/待确认项一次性问用户：
    ① **需求与 SLO**：先定义 SLO（如 P95<500ms、错误率<0.1%；可细到 \`serverErrorRatePct/timeoutRatePct/businessErrorRatePct\`）；未定义要问用户；
    ② **场景建模**：哪些接口（steps）、比例（\`steps[].weight\`，多接口强烈建议）、数据/参数化（CSV）、思考时间、测试类型；
    ③ **脚本与参数化**：CSV 是否准备、是否覆盖多形态数据；
    ④ **环境准备**：测试环境数据量是否接近生产（\`dataReady\` 或 \`dataChecks\`）、数据库配置与密码、是否需要造数（\`dataPrepSqlFile\` + \`prepareData\`）、预热 \`warmupSec\`、压测机是否独立/资源是否够、服务端监控 \`observability\`、前端指标（可选）；
    ⑤ **执行与监控**：本插件自动采压测机 CPU/内存 + JMeter JTL；服务端 CPU/GC/慢 SQL/连接数需外部监控（报告会明确说明未采集服务端内部指标）；
    ⑥ **定位与调优复测**：报告给优化建议；调优/改配置后同计划复测，对比基准/容量水位。
15. **测试数据就绪检查与数据准备（必须做，不许假设数据够）**：
    - 用户未明确确认数据量可接受时，\`perf_plan\` 会把 \`dataReadiness\` 放进 \`missing\`：必须问用户“测试环境数据量是否接近生产（dataVolumePct）？”
    - 用户答“数据可接受” → 传 \`dataReady:true\`；
    - 用户答“不满足/不确定” → **问用户要数据库连接与密码**（\`dbHost/dbPort/dbName/dbSchema/dbUser/dbPassword\`，密码只写入 _性能测试/环境与账密.md）+ 数据规模要求 \`dataChecks\`（如 \`[{table:"rcps.xxx",minRows:100000}]\`）；\`perf_plan\` 会连库核对行数；
    - 若数据不足，按框架 \`db-seeding\` 规范准备造数 SQL 文件（页面真实流程优先/共享库先快照，不臆造），把 \`dataPrepSqlFile\` 与 \`prepareData:true\` 交给 \`perf_run\`：插件会在压测前执行 SQL 并重新核对 \`dataChecks\`，不通过会阻止开测；
    - \`perf_run\` 的数据库只读/核对能力用系统 Python + psycopg2；不可用时会说明原因，请用户确认 \`dataReady:true\` 或安装依赖/手动准备；
    - 并发/争抢测试建议配置 \`postChecks\`（SQL 核对库存/唯一约束/计数等，期望值与实际值比较）；结果写入报告第六节。
16. **稳定性测试（soak / stability）专有约定**：
    - 时长用 \`durationMin:30\` 或 \`durationMin:60\`（等价 \`durationSec:1800 / 3600\`）；不传时 soak 默认只有 300 秒，不足以判断长稳；
    - \`perf_plan\` 会给出稳定性判定标准：按时间窗统计（30 分钟约 60 秒一窗、1 小时约 120 秒一窗），前/后各 20% 窗口对比：P95/平均时延漂移 ≤ 50%、吞吐下降 ≤ 20%、错误率上升 ≤ 1 个百分点；有失败请求（超出 SLO 错误率容忍，或未设 SLO 时任意失败）或任一时间窗超出 SLA 即判**不稳定**；可用 \`stability:{windowSec,maxLatencyDriftPct,maxThroughputDropPct,maxErrorRateIncreasePct,maxErrorRatePct}\` 调整；
    - 稳定性测试**默认不自动复测**（30–60 分钟重跑代价大）；压测机超限或资源饱和时只提示，不会悄悄再跑一轮；需要时显式传 \`autoRetryOnOverload:true\`；
    - 启动后 \`perf_run\` 返回 \`status=running\` 与 \`runId\`，用 \`perf_status\` 查询：运行中会显示已运行时长、JTL 大小；完成后显示指标、SLA、稳定性判定与报告路径。后台任务在当前 DSH 进程内执行，退出 DSH 会中断；报告第三节有完整时间窗明细。
17. **用户要测「某个模块」或「整个产品」（没给出具体接口）时：页面接口探索 → 接口清单 → 逐接口最大并发**：
    - 这是**另一个入口**：不要只拿一个登录页/首页 URL 去压。先确认：产品、环境、模块名（或整产品）、baseUrl、登录方式（账号密码 / storageState / 验证码→interactiveLoginSec）、默认只读范围、SLA、maxThreads、每阶段秒数、是否后台。
    - **不要猜路由**：页面列表按产品 \`_框架配置/框架登记.json\` 的 \`modules[].route\`（或用户给的 \`urls\`）来；带占位符/非后台/无路由的模块会被跳过并在结果里列出。\`baseUrl\` 要指向产品真正入口（如 \`http://192.168.1.100:8000/PSH/\`）；框架登记 URL 只是 /login 或入口 404 时以用户确认/可访问的 baseUrl 为准。
    - 第一步调用 **\`perf_discover\`**（scope=product / module / page）：Playwright 打开页面（默认无头、同源 XHR/fetch），自动登录（账号密码；有验证码则改用 \`storageState\` 或 \`interactiveLoginSec>0\` 有头人工登录），每个页面停留 + 只读安全交互（页签/查询/搜索/详情/查看/刷新/分页；**绝不点**删除/提交/保存/审核/通过/拒绝/下发/确认等）；采集到的接口按「方法 + 路径模板 + query key」去重，生成 \`_性能测试/接口清单/<inventoryId>.json|.md\`。捕获的 Cookie/Authorization 只写入 \`_性能测试/环境与账密.md\`，清单/报告/JMX 不回显凭据。
    - 先读 \`perf_discover\` 的清单摘要（页面数/失败、接口总数、只读/可自动压测/写接口/不可重放），**一次性向用户确认**要测哪些接口（默认全部只读/读语义且可自动重放）。注意很多系统**查询也用 POST**：若 POST 路径不含写动作段（save/update/delete/submit/approve 等）且来自页面加载/只读安全交互，插件会标为读语义（\`readOnlyBasis="post-read-path"\`）并默认纳入；路径含写动作段的 POST 与 PUT/PATCH/DELETE **默认不测**，必须用户明确同意后才传 \`includeUnsafe:true\`（有副作用、不会回滚数据）。不可自动重放（敏感参数/请求体已脱敏、非 2xx 样例、二进制/多部分）要说明原因。
    - 第二步调用 **\`perf_concurrency\`**（传 \`inventoryId\`，可 \`endpointIds\`/\`methods\`/\`include\`/\`exclude\` 过滤）：**每个接口独立**创建容量阶梯 plan 并跑；默认并发阶梯 1→2→4→8→16→32→50、每阶段 5 秒、**rampUp=0（同一阶段所有线程同时发起）**、预热 2 秒、思考时间 0；SLA 未给时默认错误率 ≤1%。输出每个接口的**最大安全并发**（满足 SLA 的最高阶段）、对应安全吞吐/P95/P99、首次越界阶段与单接口报告；所有阶段都通过标 \`*\`（上限未探到，建议提高 maxThreads 复测）。说明时强调：最大并发是按该 SLO 判定的**测试上限内**结果，不是理论无限并发。默认选中集合是 **GET/HEAD/OPTIONS + POST 读语义**；如果清单里全是 POST 查询接口，默认也能直接测，不要因为 method 是 POST 就误报“无可测接口”。
    - 接口多/预计耗时长（约 (阶梯总时长 + 预热 + 20 秒) × 接口数）→ 传 \`background:true\`，立即返回 \`batchId\`，用 \`perf_status({product, batchId})\` 轮询；后台批次在当前 DSH 进程内运行，退出 DSH 会中断。测试接口很多时可先用 \`maxEndpoints\` 或 \`endpointIds\` 分批确认。
    - **覆盖范围要如实交代**：\`perf_discover\` 的“每个接口”是模块路由页面加载 + 只读安全交互触发到的 XHR/fetch（默认同源、过滤静态资源）；深层弹窗/表单/提交流程触发的接口**不会自动全部覆盖**，需要用户提供操作步骤/更多 \`urls\`/HAR 或后续手工补充。不要把“已抓到的清单”说成系统全部接口。

## 工具用法速查

### perf_plan
输入（都可选，缺什么由工具返回 missing/confirmItems）：
\`\`\`json
{
  "product": "示例产品",
  "env": "示例环境",
  "url": "http://192.168.1.100:8000/rcps/api/xxx",
  "method": "POST",
  "headers": {"Content-Type": "application/json"},
  "body": "{\\"key\\":\\"value\\"}",
  "scenario": "load",
  "threads": 50,
  "durationSec": 120,
  "thinkTimeMs": 0,
  "sla": {"p95Ms": 500, "errorRatePct": 1, "minRps": 100},
  "authType": "basic",
  "account": "user",
  "password": "***",
  "serverSpec": "4C8G / CentOS 7 / Nginx + Spring Boot + PostgreSQL",
  "note": "预发环境压测"
}
\`\`\`
多步场景用 \`steps: [{method,url|path,headers,body,expectStatus,expectText}] + baseUrl/url\`。
给了 \`url\` 又给 \`steps\` 时，\`url\` 作为基地址。
返回：\`ready\`、\`missing\`、\`confirmItems\`、\`estimateText\`、\`planId\`、\`planPath\`、\`perfDir\`、体检结果。

### perf_run
\`\`\`json
{"planId": "20261231-113000-load-50u"}
\`\`\`
可选同时传 \`root\`/\`product\` 与凭据字段（\`account\`/\`password\`/\`token\`/\`headers\`）。
**调用前先告诉用户预计耗时**。执行期间会采样压测机 CPU/内存并生成 JMeter HTML Dashboard。
长稳压测示例：\`{"planId":"...","background":true}\` —— 立即返回 \`status:"running"\`、\`runId\`、\`reportPath\`，之后用 \`perf_status\` 轮询。
同步执行返回：\`status\`、\`runId\`、\`metrics\`、\`verdict\`、\`sla\`、\`stability\`、\`reportPath\`、\`htmlReportPath\`、\`suggestions\` 等。
若没传 planId：直接用与 perf_plan 相同的参数调用也可以（工具会先建计划再执行）。

### perf_status
\`\`\`json
{"product": "示例产品"}
\`\`\`
看已登记环境、历史测试、最近报告路径；带 \`runId\` 看单次详情。
带 \`batchId\` 看接口并发批次进度/结果。

### perf_discover（模块/整产品页面接口探索）
\`\`\`json
{
  "product": "示例产品",
  "env": "示例环境",
  "scope": "product",
  "baseUrl": "http://192.168.1.100:8000/",
  "account": "账号",
  "password": "***",
  "interact": true,
  "includeExternal": false
}
\`\`\`
scope=module 时传 \`modules:["模块名"]\`；scope=page 时传 \`urls:["/drugStorage","/homeView"]\`。验证码账号用 \`storageState\`（Playwright 登录态 JSON 路径）或 \`interactiveLoginSec\`（>0 打开有头浏览器等用户登录，先告知用户）。\`baseUrl\` 不传时由环境登记 URL 推导（/login 取 origin；上下文路径如 /PSH/ 请显式传）。
返回：\`inventoryId\`、\`inventoryPath\`（JSON）、\`inventoryMdPath\`、\`summary\`（总数/只读/可自动压测/写接口/不可重放）、\`endpoints\`（前 200 条）、\`login\`、\`warnings\`。

### perf_concurrency（逐接口并发阶梯求最大并发）
\`\`\`json
{
  "product": "示例产品",
  "inventoryId": "20261231-120000-product",
  "endpointIds": ["EP001","EP002"],
  "maxThreads": 50,
  "stageDurationSec": 5,
  "warmupSec": 2,
  "sla": {"p95Ms": 500, "errorRatePct": 1},
  "background": true
}
\`\`\`
默认选只读/读语义且可重放接口（GET/HEAD/OPTIONS；POST 读语义指路径不含写动作段且来自页面加载/只读安全交互，\`readOnlyBasis="post-read-path"\`）；写动作 POST/PUT/PATCH/DELETE 需显式 \`includeUnsafe:true\`（先征得用户同意）。返回：\`status\`（completed/running）、\`batchId\`、\`items\`（每接口最大安全并发/安全吞吐/安全P95/首次越界阶段/单接口报告）、\`batchReportPath\`、\`statePath\`。后台运行用 \`perf_status({product,batchId})\` 轮询。

## 场景说明

| scenario | 中文 | 行为 |
| --- | --- | --- |
| benchmark | 基准测试 | 强制 1 线程、单接口（默认 30 秒）；完成后保存基准，后续同环境/同接口自动对比 |
| load | 负载测试 | 未给 stages 时 25%→50%→75%→100% 阶梯（默认 50 并发 / 120 秒，4 段），验证业务峰值是否达标 |
| stress | 压力测试 | 未给 stages 时 20%→…→100% 阶梯（默认 100 并发 / 150 秒，5 段），找拐点/容量上限 |
| soak（stability） | 稳定性测试 | 固定并发、每线程无限循环持续请求；常用 durationMin:30/60（最长 7 天）。报告第三节输出时间窗趋势 + 前/后段 P95/吞吐/错误率漂移 + 稳定/不稳定判定；长稳用 background:true + perf_status |
| concurrency | 并发争抢测试 | 固定并发（默认 10 并发 / 30 秒）；秒杀/抢券/库存扣减，重点靠业务断言 + postChecks 查超卖/死锁/脏读/唯一约束 |
| spike | 尖峰/浪涌测试 | 10% → 100% 短时暴涨 → 10% 回落（默认 50 并发 / 60 秒），验证限流/熔断/自动扩容 |
| capacity | 容量测试 | 20%→…→100% 阶梯（默认 100 并发 / 150 秒），报告给出容量水位（安全并发/吞吐/P95/P99、建议 70–80% 水位、越界阶段） |
| scalability | 可扩展性/配置测试 | 25%→50%→100%（默认 50 并发 / 90 秒），报告给出线性度（并发倍率 vs 吞吐效率），用于评估扩容/调参效果 |

自定义阶段：\`stages: [{threads:10,durationSec:30,rampUpSec:5}, ...]\`（按顺序执行）。
单轮总时长上限：一般测试 3600 秒；soak 最长 7 天（259200 秒）。**30/60 分钟长稳务必用 \`perf_run background:true\`**：立即返回 running/runId，之后用 \`perf_status\` 查询进度与结果；后台任务在当前 DSH 进程内运行，退出 DSH 会中断（需断线后继续跑时改用生成的一键导入脚本在 JMeter GUI 运行）。执行前确认用户时间窗与压测机不休眠。

## 报告里有什么
- 结论 + SLA 判定（未设 SLA 时给健康参考）；
- 关键指标：总请求/错误率/吞吐/平均/P50/P90/P95/P99/最大时延/流量；
- 错误分类：超时 / 服务端 5xx / 客户端 4xx / 业务断言失败 / 网络连接 / 其他（分开统计）；预热采样单列且不计入统计；
- 分阶段结果（并发→吞吐→时延→错误率，识别拐点）；
- **稳定性分析（soak）**：稳定性判定（稳定/不稳定/样本不足）+ 时间窗明细（每窗请求数/吞吐/平均/P95/P99/错误率）+ 前/后各 20% 窗口对比（平均/P95/P99/吞吐/错误率变化）+ 超 SLO 的时间窗与问题清单；
- 容量水位/线性度（capacity、scalability 场景）；
- 基准对比（相对同环境/同接口的最近 benchmark 基线：平均/P95/P99/吞吐/错误率变化与改善/退化判定）；
- **接口与响应时间**：测试接口清单（方法/URL/标签/请求头名称/请求体字节数/断言/超时）+ 逐接口请求数、平均、P50/P95/P99、最大时延、错误率；
- 压测环境与硬件（压测机 CPU/内存/磁盘/网卡 + 目标服务器规格 + JMeter/Java 版本 + 压测机执行期 CPU/内存采样）；
- 错误分析（错误码 Top、失败样例、失败原因）；
- 业务正确性核对（postChecks：期望值 vs 实际值）；
- 优化建议（每条：依据→建议→怎么验证）+ 通用后续建议；
- 产物链接：JMX、JTL、JMeter HTML Dashboard、jmeter.log、summary.json、hardware.json、loadgen-samples.json。

## JMeter 脚本（用户想自己导入 JMeter 时）
- 每轮计划生成在 \`<产品>/_性能测试/脚本/\`：
  - \`<planId>.jmx\` —— 可直接用 JMeter GUI 打开：线程组、并发、时长、URL/方法/头/体、断言、CSV 参数化等**非敏感配置已内联**；
  - \`<planId>-一键导入.cmd\`（配套 \`<planId>-open.ps1\`）—— 双击启动 JMeter GUI 并加载脚本，自动从 \`环境与账密.md\` 临时注入凭据（GUI 关闭后临时文件删除）；
  - \`<planId>-data.csv\` —— CSV 参数化数据副本（如有）；
  - \`脚本/README.md\` —— 脚本清单与两种导入方式说明。
- **鉴权脚本**：脚本里只有 \`\${__P(perfToken,)}\` / \`\${__P(perfUser,)}\` / \`\${__P(perfPass,)}\` / \`\${__P(perfSecretN,)}\` 占位符，**不明文含密码/Token**；请让用户用一键导入，或在 JMeter 的 \`bin/user.properties\` 配置对应属性后手动打开。无鉴权计划可直接 File → Open。
- 用户说「我要自己用 JMeter 跑」「把脚本给我」时：告诉他上述路径；若要直接拉起 JMeter GUI，可运行
  \`node <插件>/lib/cli.js gui --root <框架根> --product <产品> --planId <计划ID>\`（\`--dry-run\` 只校验不启动）。

## 失败排查速查
- \`目标不可达\`：服务未启动/端口/防火墙/网络；先用单请求确认可达再压。
- \`缺少 Basic 账号/密码\` / \`缺少 Bearer Token\`：补充凭据或 headers；凭据存 \`环境与账密.md\`。
- \`未找到 Java / JMeter\`：设置 \`JAVA_HOME\` / \`JMETER_HOME\`，或在调用时传 \`javaHome\`/\`jmeterHome\`。
- \`参数化 CSV 不存在\`：确认 \`csvFile\` 路径（相对框架根解析）。
- 401/403/404 在 JMeter 结果里：属压测配置问题，修正后再看性能指标。
- \`perf_discover 无法登录/有验证码\`：传 \`storageState\`（已登录会话 JSON）或 \`interactiveLoginSec>0\`（会打开有头 Edge，用户在窗口里完成登录后自动继续）；也可以显式传已认证的 \`headers\`/\`token\`。入口页 404 时确认 \`baseUrl\` 带正确上下文路径（如 \`/PSH/\`）。
- \`perf_discover 抓不到接口\`：确认 \`baseUrl\`/页面是否加载成功（看返回的 pages/status）、登录是否有效、是否同源（跨域传 \`includeExternal:true\`）、是否 XHR/fetch、是否需要把接口触发出来（加大 settleMs 或传 urls 指定具体页面/操作后重试）。
- \`perf_concurrency 没有可测接口\`：默认只测只读且可重放（2xx 样例）；看清单里 reason（敏感参数/请求体、非 2xx、二进制等）；写接口需用户确认后 \`includeUnsafe:true\`。
`,
  },
]
