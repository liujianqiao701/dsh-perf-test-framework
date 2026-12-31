/**
 * 模型可见工具定义（perf_plan / perf_run / perf_discover / perf_concurrency / perf_status）。
 * 手写等价形状，不静态 import @deepseek-ai/*（link 安装时解析不到 profile 的依赖）。
 */
import { planPerformance, runPerformance, statusPerformance } from './perf.js'
import { discoverPerformance, concurrencyBatch } from './discover.js'

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    text: { type: 'string', description: '中文人读报告。' },
    dataJson: { type: 'string', description: '结构化结果的 JSON 字符串（机器读）。' },
  },
  required: ['text', 'dataJson'],
}
const renderText = (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }]

let runtimeConfig = {}
export function setRuntimeConfig(config) {
  runtimeConfig = config && typeof config === 'object' ? config : {}
}
function withDefaults(args) {
  const merged = { ...(args || {}) }
  if (merged.jmeterHome === undefined && runtimeConfig.jmeterHome) merged.jmeterHome = runtimeConfig.jmeterHome
  if (merged.javaHome === undefined && runtimeConfig.javaHome) merged.javaHome = runtimeConfig.javaHome
  return merged
}

const COMMON_PROPS = {
  root: { type: 'string', description: '框架根路径；省略 = 当前会话工作区。' },
  product: { type: 'string', description: '产品目录名（框架根下 <产品>/）；只有一个产品时可省略，多个产品时必须指定。' },
  env: { type: 'string', description: '环境名称（对应 <产品>/_性能测试/环境与账密.md 与 _框架配置/框架登记.json 里的环境）；省略 = 主环境。' },
  envNote: { type: 'string', description: '环境备注（例如 预发/生产/测试，测试时间窗说明）。' },
  url: { type: 'string', description: '压测目标完整 URL（http/https）；若同时给了 steps，则作为相对 path 的基地址。' },
  method: { type: 'string', description: 'HTTP 方法，默认 GET；可选 GET/POST/PUT/DELETE/PATCH/HEAD/OPTIONS。' },
  headers: { type: ['object', 'string'], description: '请求头对象（或 JSON 字符串）。Authorization/Cookie/Token 等敏感头会自动走 JMeter 属性引用，不写入 .jmx/计划文件；明文只进 环境与账密.md。' },
  body: { type: ['string', 'object'], description: '请求体（字符串或对象；对象会 JSON 序列化）。未显式给 Content-Type 时默认 application/json; charset=UTF-8。' },
  steps: { type: 'array', items: { type: 'object' }, description: '多步场景：[{method,url|path,headers,body,expectStatus,expectText,label,weight}]。不给 weight 时每个虚拟用户按顺序执行全部步骤；给 weight（相对权重）时用 JMeter ThroughputController 按比例混合流量（模拟多接口真实比例）。' },
  expectStatus: { type: ['string', 'number'], description: '响应码断言（子串匹配，如 "200"）；不设时按 JMeter 默认（<400 算成功）。' },
  expectText: { type: 'string', description: '响应体必须包含的文本（响应断言）。' },
  authType: { type: 'string', description: '鉴权方式：none（默认）/ basic / bearer。basic 用 account+password；bearer 用 token；也可直接通过 headers.Authorization 给。' },
  account: { type: 'string', description: '登录账号 / Basic 用户名（会写入 环境与账密.md）。' },
  password: { type: 'string', description: '账号密码（Basic 认证用；只写入 _性能测试/环境与账密.md，不进入计划/JMX）。' },
  token: { type: 'string', description: 'Bearer Token（只写入 _性能测试/环境与账密.md，不进入计划/JMX）。' },
  scenario: { type: 'string', description: '测试类型：benchmark 基准（单接口单用户）/ load 负载 / stress 压力 / soak 稳定性（疲劳，最长 7 天）/ concurrency 并发争抢 / spike 尖峰浪涌 / capacity 容量水位 / scalability 可扩展性与配置测试（也接受中文名）；省略默认 concurrency。' },
  threads: { type: 'integer', description: '线程数（= 最大并发虚拟用户数，1~5000；本插件中 1 线程同一时刻最多 1 个在途请求，多步场景按顺序执行）。省略用场景默认：并发 10 / 负载 50 / 压力 100 / 稳定性 10；请结合 perf_plan 返回的压测机推荐范围确认。' },
  concurrency: { type: 'integer', description: '并发数（可选别名，等价于 threads；同时给出时以 threads 为准）。1 线程 = 1 个并发虚拟用户。' },
  durationSec: { type: 'integer', description: '测试总时长（秒，1~3600）。省略用场景默认：并发 30 / 负载 120 / 压力 150 / 稳定性 300。给了 stages 时以 stages 为准。' },
  durationMin: { type: 'number', description: '测试时长（分钟，正数）。稳定性测试常用：durationMin:30（半小时）或 durationMin:60（1 小时）；等价于 durationSec=durationMin×60。给了 stages 时不可再用；与 durationSec 同时给时必须一致。' },
  stages: { type: 'array', items: { type: 'object' }, description: '自定义阶段（按顺序执行）：[{threads,durationSec,rampUpSec}]；总数最多 20，总时长 ≤3600 秒。' },
  rampUpSec: { type: 'integer', description: '每阶段爬坡时间（秒）；省略时自动取 min(5, 阶段时长的 1/3)。' },
  thinkTimeMs: { type: 'integer', description: '每次请求后的思考时间（毫秒，默认 0 = 极限吞吐）。' },
  timeoutMs: { type: 'integer', description: '响应超时（毫秒，默认 10000）。' },
  connectTimeoutMs: { type: 'integer', description: '连接超时（毫秒，默认 5000）。' },
  sla: { type: 'object', description: 'SLO/SLA 阈值（可选但建议先定义）：{p95Ms,p99Ms,avgMs,errorRatePct,minRps,serverErrorRatePct,timeoutRatePct,businessErrorRatePct}；给了才能判定通过/不通过。' },
  stability: { type: 'object', description: '稳定性判定阈值（soak 场景）：{windowSec?,maxLatencyDriftPct?,maxThroughputDropPct?,maxErrorRateIncreasePct?,maxErrorRatePct?}。默认按时间窗（30–60 分钟自动取 60/120 秒）分析，前/后各 20% 窗口对比：P95 漂移≤50%、吞吐下降≤20%、错误率上升≤1 个百分点；另有失败请求/时间窗超 SLO 即判不稳定。' },
  warmupSec: { type: 'integer', description: '预热秒数（默认 0；建议 5–15 秒，按目标最大并发先跑预热阶段，预热采样不计入统计）。' },
  dataReady: { type: 'boolean', description: '测试环境数据量/分布是否可接受（接近生产）：true = 用户确认可接受，跳过数据量检查；false/省略时需提供 dataChecks + 数据库配置，或说明数据准备计划。' },
  dataVolumePct: { type: 'number', description: '当前测试数据量约为生产数据的百分比（可选，用于判断环境可比性）。' },
  dataChecks: { type: 'array', items: { type: 'object' }, description: '数据量检查项：[{name?,table:"rcps.xxx",minRows:100000,where?}]；需要数据库连接配置（dbHost/dbPort/dbName/dbUser/dbPassword），由插件连库核对行数。' },
  dbHost: { type: 'string', description: '测试数据库 host（数据量检查/造数/测试后业务核对用；可从框架登记环境继承）。' },
  dbPort: { type: 'string', description: '测试数据库端口（默认 5432）。' },
  dbName: { type: 'string', description: '测试数据库名。' },
  dbSchema: { type: 'string', description: '默认 schema（dataChecks 的 table 不含 schema 时使用）。' },
  dbUser: { type: 'string', description: '数据库用户名。' },
  dbPassword: { type: 'string', description: '数据库密码（只写入 _性能测试/环境与账密.md，不进入计划/报告/日志）。' },
  prepareData: { type: 'boolean', description: '是否允许在 perf_run 执行性能测试前执行 dataPrepSqlFile（数据准备 SQL）；默认 false。执行后会重新做 dataChecks，未通过则阻止开测。' },
  dataPrepSqlFile: { type: 'string', description: '测试前数据准备 SQL 文件路径（相对框架根或绝对路径）；需同时传 prepareData:true。' },
  postChecks: { type: 'array', items: { type: 'object' }, description: '测试后业务正确性核对（尤其并发/争抢测试）：[{name,sql,expectValue?}]，SQL 返回标量与 expectValue 比较（如库存数量、唯一约束计数），结果写入报告；需数据库配置。' },
  observability: { type: 'string', description: '服务端/数据库监控说明（如已开 SkyWalking/Arthas/慢 SQL/连接数监控），写入前置条件检查清单与报告。' },
  frontendMetrics: { type: 'string', description: '前端性能指标说明（可选，如首屏/可交互时间及采集工具）；前端性能不属于压测范畴但可一起记录。' },
  autoSaveBaseline: { type: 'boolean', description: 'benchmark 场景完成后是否自动保存/更新基准（默认 true）。' },
  loadgenThreadsLimit: { type: 'integer', description: '压测机线程数上限（可选）：如果你知道这台压测机最多适合多少线程，可显式给出；省略则按压测机逻辑核/内存估算推荐范围。设置超过上限会触发提示并按推荐并发自动复测。' },
  autoRetryOnOverload: { type: 'boolean', description: '线程数超过压测机推荐上限或实测压测机 CPU/内存饱和时，是否自动按推荐并发复测一次（默认 true；复测会新增一次运行与报告，传 false 关闭、仅在结果中提示推荐并发）。' },
  serverSpec: { type: 'string', description: '目标服务器规格（可选）：CPU/内存/OS/部署方式/数据库等，会写入报告。' },
  csvFile: { type: 'string', description: '参数化 CSV 文件路径（相对框架根或绝对路径）；可用 ${变量名} 引用。' },
  csvIgnoreFirstLine: { type: 'boolean', description: 'CSV 首行是否作为表头忽略（默认 false：首行作为变量名）。' },
  heapMb: { type: 'integer', description: 'JMeter 堆内存上限 MB（可选；默认按最大并发 1024/1536/2048）。' },
  jmeterHome: { type: 'string', description: 'JMeter 安装目录（可选；省略时先探测本机 JMeter：JMETER_HOME → 常见目录 → PATH，未检测到才使用插件内置 vendor/jmeter）。' },
  javaHome: { type: 'string', description: 'Java 安装目录（可选；省略时先探测本机 Java 8+：JAVA_HOME → 常见目录 → PATH，未检测到才使用插件内置 vendor/jre）。' },
  note: { type: 'string', description: '本次测试备注（写入计划与报告）。' },
  planId: { type: 'string', description: '已有计划 ID（perf_run 用）；省略则按参数自动生成计划。' },
}

export const TOOLS = [
  {
    name: 'perf_plan',
    description:
      '性能测试第一步（JMeter 驱动）：检查前置条件、体检 Java/JMeter/压测机硬件与目标连通性、生成测试计划，并给出预计执行耗时。'
      + '执行前先检测本机 JMeter：有则按本机版本规划并生成对应版本的可导入脚本；没有则回退插件自带便携 JRE + JMeter 5.6.3，生成通用可导入脚本（无需本机安装）。'
      + '支持 8 类测试：benchmark 基准 / load 负载 / stress 压力 / soak 稳定性（stability 别名；固定并发持续请求，检查时间窗趋势、P95/吞吐/错误率劣化）/ concurrency 并发争抢 / spike 尖峰 / capacity 容量 / scalability 可扩展性（配置）。'
      + '稳定性测试传 durationMin:30 或 durationMin:60（半小时/1 小时）；长稳压测建议 perf_run 传 background:true 后台执行，再用 perf_status 查询进度与结果。'
      + '按标准流程输出前置条件检查清单：SLO 定义、场景/接口比例、脚本参数化、测试数据量是否接近生产（dataReady 或 dataChecks+数据库配置+dataPrepSqlFile）、压测机隔离/容量/预热/服务端监控；不满足的会要求用户补充（含数据库账号密码，密码只写入 _性能测试/环境与账密.md）。'
      + '用户说「进行性能测试 / 压测 / 并发 / 负载 / 压力 / 稳定性测试」时**先调它**。'
      + '返回 ready、missing（必填缺项）、confirmItems（待确认）、estimateText（预计耗时）、planId。'
      + '同时返回压测机线程数/并发数推荐范围 loadgenRecommendation（min/start/max），以及你的设置是否超出上限。'
      + '产品级产物目录 `<产品>/_性能测试/` 会自动创建（报告/环境配置/环境与账密/硬件信息）。'
      + '把 missing 与 confirmItems 一次性问用户后，再调用 perf_run（传 planId）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: COMMON_PROPS,
      required: [],
    },
    output: { schema: OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      return planPerformance(withDefaults(args), exec)
    },
  },
  {
    name: 'perf_run',
    description:
      '执行性能测试（JMeter 非 GUI；本机 JMeter 优先，未检测到则用插件内置运行时，无需本机安装 JMeter/Java）：按 perf_plan 生成的计划（传 planId）或直接按参数执行，采样压测机 CPU/内存，生成完整 Markdown 报告、'
      + 'JMeter 官方 HTML Dashboard、summary.json 与规则化性能优化建议，并登记到产品级 `<产品>/_性能测试/` 历史记录。'
      + '测试前会校验/准备测试数据（dataReady 或 dataChecks；可执行 dataPrepSqlFile 造数 SQL 并复核）；测试后执行 postChecks 业务正确性核对（超卖/唯一约束等）；benchmark 会保存基准，后续同环境/同接口测试自动做基准对比。'
      + 'soak 会输出稳定性分析（时间窗趋势、前/后段漂移、是否劣化）。默认同步阻塞，耗时 = 测试时长 + 约 15 秒以上；**长稳压测（30/60 分钟）必须传 background:true**（立即返回 status=running 与 runId，之后用 perf_status 轮询到 completed）；调用前必须先告诉用户 perf_plan 返回的预计耗时并等确认。'
      + '若目标是生产环境或高并发/长时间压测，先向用户确认授权与时间窗。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...COMMON_PROPS,
        background: { type: 'boolean', description: 'true=后台运行：perf_run 立即返回 status=running、runId、reportPath；JMeter 在当前 DSH 进程内继续执行，之后用 perf_status(runId) 查看进度/结果。稳定性测试 30/60 分钟建议传 true，避免长时间阻塞工具调用（当前 DSH 退出会中断后台任务）。' },
      },
      required: [],
    },
    output: { schema: OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      return runPerformance(withDefaults(args), exec)
    },
  },
  {
    name: 'perf_discover',
    description:
      '页面接口探索与采集（用户要求测某个模块/整个产品、没有给出具体接口时先调用它）：用 Playwright 打开产品模块路由/页面，'
      + '采集同源 XHR/fetch 请求，按「方法 + 规范化路径 + query key」去重成接口清单，记录样例请求/请求体/状态、只读/写接口、可重放/敏感标记，'
      + '保存到产品级 `_性能测试/接口清单/<inventoryId>.json|.md`。明文 Cookie/Authorization 只写入 `_性能测试/环境与账密.md`，清单/报告不含明文凭据。'
      + '支持 scope=product（整产品，按框架登记 modules 的路由）、module（modules 指定模块）或 page（urls 指定页面）；'
      + '支持账号自动登录（有验证码时用 storageState 或 interactiveLoginSec>0 有头人工登录）。默认只读安全交互（页签/查询/搜索/详情/查看/刷新/分页），不点击删除/提交/保存等危险按钮；默认只抓同源、不抓静态资源。'
      + '注意：若系统用 POST 承载查询（常见），标注 readOnly 时按“POST + 路径不含写动作段（save/update/delete/submit/approve 等）”判为读语义（readOnlyBasis=post-read-path），清单会保留该依据；写动作 POST 与 PUT/PATCH/DELETE 仍默认不测。'
      + '完成后用 perf_concurrency 对接口清单做逐接口并发阶梯测最大并发。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        root: COMMON_PROPS.root,
        product: COMMON_PROPS.product,
        env: COMMON_PROPS.env,
        envNote: COMMON_PROPS.envNote,
        scope: { type: 'string', description: '探索范围：product（整个产品，按框架登记 modules 的 route 抓页面）/ module（配合 modules 指定模块）/ page（配合 urls 显式页面）。省略时按 modules/urls 推断，否则 product。' },
        modules: { type: ['array', 'string'], items: { type: 'string' }, description: '模块名（支持数组或逗号分隔；与产品 _框架配置/框架登记.json 的 modules[].name 匹配，支持包含匹配）。scope=module 时必填。' },
        urls: { type: ['array', 'string'], items: { type: 'string' }, description: '显式要探索的页面 URL 或路由（如 ["/drugStorage","/homeView"]）；传了它就不按模块登记抓。' },
        baseUrl: { type: 'string', description: '产品入口/基地址（如 http://192.168.1.100:8000/ 或 http://192.168.1.100:8000/PSH/）。省略时由环境登记 URL 推导（/login 会取 origin）。' },
        loginUrl: { type: 'string', description: '登录页地址（可选）；省略时自动尝试 baseUrl、环境登记 URL。' },
        account: COMMON_PROPS.account,
        password: COMMON_PROPS.password,
        token: COMMON_PROPS.token,
        authType: COMMON_PROPS.authType,
        headers: COMMON_PROPS.headers,
        storageState: { type: 'string', description: 'Playwright storageState JSON 文件路径（已登录会话）；用于验证码/SSO 等无法自动登录的环境。路径可相对框架根。' },
        interactiveLoginSec: { type: 'integer', description: '有头浏览器等待人工登录的秒数（验证码场景用）；>0 时强制有头。需要先告知用户在弹出的浏览器窗口完成登录。' },
        headless: { type: 'boolean', description: '是否无头（默认 true；interactiveLoginSec>0 时强制有头）。' },
        interact: { type: 'boolean', description: '是否做只读安全交互（默认 true）：点击页签、查询/搜索/详情/查看/刷新按钮、下一页；绝不点击删除/提交/保存/审核/通过/下发/确认等危险文案；设 false 只抓页面加载接口。' },
        settleMs: { type: 'integer', description: '每个页面停留/等待网络稳定的毫秒数（默认 800；SPA 慢可加大到 2000–3000）。' },
        timeoutMs: { type: 'integer', description: '页面导航/操作超时毫秒（默认 30000）。' },
        maxPages: { type: 'integer', description: '最多探索页面数（默认 100）。' },
        includeExternal: { type: 'boolean', description: '是否抓跨域 XHR/fetch（默认 false，只抓同源；跨域第三方通常不是被测系统接口）。' },
        browserChannel: { type: 'string', description: 'Playwright 浏览器通道（默认 msedge；可试 chrome）。' },
        browserExecutablePath: { type: 'string', description: '指定浏览器可执行文件路径（可选，覆盖 channel）。' },
        playwrightModule: { type: 'string', description: 'Playwright 模块路径（可选；省略自动找 @playwright/mcp 自带的 playwright / 全局 / 环境变量 DSH_PERF_PLAYWRIGHT）。' },
        note: COMMON_PROPS.note,
      },
      required: [],
    },
    output: { schema: OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      return discoverPerformance(withDefaults(args), exec)
    },
  },
  {
    name: 'perf_concurrency',
    description:
      '对接口清单中的接口逐个做「最大并发」探测：每个接口单独创建容量阶梯计划并执行，同一并发阶段内所有线程**同时发起**（rampUp=0），'
      + '逐级加压（默认 1→2→4→8→16→32→50 线程，每阶段 5 秒，预热 2 秒，thinkTime=0）；按 SLA 判定每个阶段是否安全（未传 SLA 时默认错误率≤1%），'
      + '输出每个接口的**最大安全并发**、对应吞吐/P95/P99、首次越界阶段与单接口报告。默认只测只读/读语义且可重放的接口：GET/HEAD/OPTIONS，以及在页面加载/只读安全交互中触发、路径不含写动作段的 POST 查询类接口（如 /getList、/page、/dashboard/...；读语义依据记录在 readOnlyBasis=post-read-path）；'
      + '写动作路径的 POST（含 save/update/delete/submit/approve 等段）与 PUT/PATCH/DELETE 默认排除，需显式 includeUnsafe:true（会产生副作用且不回滚数据）。'
      + '接口多/耗时长时传 background:true，立即返回 batchId，用 perf_status({product,batchId}) 轮询批次状态与结果。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        root: COMMON_PROPS.root,
        product: COMMON_PROPS.product,
        env: { ...COMMON_PROPS.env, description: '环境名（可选；默认取接口清单的 envName；与清单不一致会报错）。' },
        inventoryId: { type: 'string', description: '接口清单 ID（perf_discover 返回）；省略取该产品最近一次的接口清单。' },
        endpointIds: { type: ['array', 'string'], items: { type: 'string' }, description: '要测的接口 ID（如 ["EP001","EP005"]，可逗号分隔）；省略=按过滤条件选全部。' },
        methods: { type: ['array', 'string'], items: { type: 'string' }, description: '只测这些 HTTP 方法（如 ["GET"]）；省略=不限（但默认仅只读安全接口）。' },
        include: { type: 'string', description: '接口 key 正则包含（可选），如 "/rcps/api/"。' },
        exclude: { type: 'string', description: '接口 key 正则排除（可选）。' },
        onlySafe: { type: 'boolean', description: '默认 true=只选只读且可重放接口；false 等价于允许写接口。' },
        includeUnsafe: { type: 'boolean', description: '显式允许写接口（POST/PUT/PATCH/DELETE）参与并发压测（默认 false）。写接口有副作用、可能改数据，必须经用户确认且不会回滚。' },
        maxEndpoints: { type: 'integer', description: '最多测多少个接口（默认全部符合条件；大清单建议先限定数量或后台运行）。' },
        minThreads: { type: 'integer', description: '并发阶梯起始线程数（默认 1）。' },
        maxThreads: { type: 'integer', description: '并发阶梯上限（默认 50；建议不超过压测机推荐上限 240）。' },
        stageDurationSec: { type: 'integer', description: '每个并发阶段持续秒数（默认 5）。' },
        stages: { type: 'array', items: { type: 'object' }, description: '显式并发阶段（可选）：[{threads,durationSec,rampUpSec?}]；默认每阶段 rampUp=0（同阶段所有线程同时发起）。给了 stages 时忽略 minThreads/maxThreads/stageDurationSec。' },
        warmupSec: { type: 'integer', description: '每个接口测试的预热秒数（默认 2；0 关闭）。' },
        thinkTimeMs: { type: 'integer', description: '接口每次请求后的思考时间（默认 0=极限并发；求最大并发用 0）。' },
        sla: { type: 'object', description: '每个接口的最大并发判定阈值（可选但建议传）：{p95Ms,p99Ms,avgMs,errorRatePct,minRps}；未传默认 errorRatePct=1%；最大安全并发=满足 SLA 的最高并发阶段。' },
        background: { type: 'boolean', description: 'true=后台批次运行：立即返回 status=running、batchId、statePath、预计耗时；之后用 perf_status({product,batchId}) 轮询。大批量接口建议 true。' },
        note: COMMON_PROPS.note,
      },
      required: [],
    },
    output: { schema: OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      return concurrencyBatch(withDefaults(args), exec)
    },
  },
  {
    name: 'perf_status',
    description:
      '查看某产品性能测试状态：产品级 `_性能测试` 目录、Java/JMeter 可执行性、已登记环境（不含密码）、历史测试列表与报告路径；'
      + '传 runId 可看单次运行的指标、SLA 与报告/数据路径；传 batchId 可看接口并发批次进度/结果（perf_concurrency background 运行）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        root: COMMON_PROPS.root,
        product: COMMON_PROPS.product,
        runId: { type: 'string', description: '只看某次运行（可选）。' },
        batchId: { type: 'string', description: '只看某个接口并发批次（perf_concurrency 返回的 batchId，可选）。' },
        jmeterHome: COMMON_PROPS.jmeterHome,
        javaHome: COMMON_PROPS.javaHome,
      },
      required: [],
    },
    output: { schema: OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      return statusPerformance(withDefaults(args), exec)
    },
  },
]
