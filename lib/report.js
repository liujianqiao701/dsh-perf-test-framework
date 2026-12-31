/**
 * 性能测试报告：
 *   · SLA 判定 + 未设 SLA 时的健康参考
 *   · 基于实测指标生成优化建议（规则可解释，给出依据与验证方法）
 *   · 生成 Markdown 报告（结论先行、表格化，证据落到数据目录）
 */
import path from 'node:path'
import { formatBytes, formatDuration, formatNumber, round } from './util.js'

export const SCENARIO_LABELS = {
  benchmark: '基准测试',
  concurrency: '并发测试',
  load: '负载测试',
  stress: '压力测试',
  soak: '稳定性测试',
  spike: '尖峰/浪涌测试',
  capacity: '容量测试',
  scalability: '可扩展性/配置测试',
}

export function scenarioLabel(scenario) {
  return SCENARIO_LABELS[scenario] || scenario || '性能测试'
}

export function evaluateSla(summary, plan) {
  const sla = plan?.sla && typeof plan.sla === 'object' ? plan.sla : {}
  const m = summary?.metrics || {}
  const checks = []
  const add = (name, target, actual, pass) => checks.push({ name, target, actual, pass })
  if (Number.isFinite(Number(sla.p95Ms)) && Number(sla.p95Ms) > 0) {
    add('P95 时延', `≤ ${sla.p95Ms} ms`, `${m.p95Ms} ms`, m.p95Ms <= Number(sla.p95Ms))
  }
  if (Number.isFinite(Number(sla.p99Ms)) && Number(sla.p99Ms) > 0) {
    add('P99 时延', `≤ ${sla.p99Ms} ms`, `${m.p99Ms} ms`, m.p99Ms <= Number(sla.p99Ms))
  }
  if (Number.isFinite(Number(sla.avgMs)) && Number(sla.avgMs) > 0) {
    add('平均时延', `≤ ${sla.avgMs} ms`, `${m.avgMs} ms`, m.avgMs <= Number(sla.avgMs))
  }
  if (Number.isFinite(Number(sla.errorRatePct)) && Number(sla.errorRatePct) >= 0) {
    add('错误率', `≤ ${sla.errorRatePct}%`, `${m.errorRatePct}%`, m.errorRatePct <= Number(sla.errorRatePct))
  }
  if (Number.isFinite(Number(sla.minRps)) && Number(sla.minRps) > 0) {
    add('吞吐量', `≥ ${sla.minRps} req/s`, `${m.throughputRps} req/s`, m.throughputRps >= Number(sla.minRps))
  }
  const eb = summary?.errorBreakdown || {}
  for (const [key, name, slaKey] of [
    ['server5xx', '服务端 5xx 错误率', 'serverErrorRatePct'],
    ['timeout', '超时错误率', 'timeoutRatePct'],
    ['business', '业务/断言失败率', 'businessErrorRatePct'],
  ]) {
    if (Number.isFinite(Number(sla[slaKey])) && Number(sla[slaKey]) >= 0) {
      const rate = eb[key]?.ratePct ?? 0
      add(name, `≤ ${sla[slaKey]}%`, `${rate}%`, rate <= Number(sla[slaKey]))
    }
  }
  return {
    configured: checks.length > 0,
    checks,
    passed: checks.length > 0 ? checks.every((c) => c.pass) : null,
    failedCount: checks.filter((c) => !c.pass).length,
  }
}

export function deriveVerdict({ summary, sla, resourceSummary, loadgenSaturated, sameHost }) {
  const m = summary.metrics
  const st = summary?.stability
  if (st && st.applicable && st.verdict?.kind === 'degraded') {
    const slaFailed = sla?.configured && !sla.passed
    const tail = slaFailed ? `；另有 ${sla.failedCount} 项 SLA 未达标` : (sla?.configured ? '；SLA 阈值虽满足，但连续性稳定性判定未通过' : '')
    return { kind: 'fail', label: '未通过（稳定性劣化）', note: `${st.verdict.note}${tail}` }
  }
  const stNote = st && st.applicable
    ? (st.verdict?.kind === 'stable' ? '；稳定性分析通过' : (st.verdict?.kind === 'insufficient' ? '；稳定性观察窗口不足（建议至少 30 分钟）' : ''))
    : ''
  if (sla?.configured) {
    return sla.passed
      ? { kind: 'pass', label: '通过', note: '满足全部已配置的 SLA 阈值' + stNote + (loadgenSaturated ? '（但压测机资源接近上限，建议分离压测机后复测）' : '') }
      : { kind: 'fail', label: '未通过', note: `有 ${sla.failedCount} 项 SLA 未达标（见 SLA 判定）${stNote}` }
  }
  const risk = m.errorRatePct >= 5
  const attention = m.errorRatePct >= 1 || m.p95Ms >= 1500 || loadgenSaturated || sameHost
  if (risk) return { kind: 'fail', label: '风险（未设 SLA）', note: `错误率 ${m.errorRatePct}% 偏高；未配置 SLA，按健康参考判定${stNote}` }
  if (attention) {
    const why = []
    if (m.errorRatePct >= 1) why.push(`错误率 ${m.errorRatePct}%`)
    if (m.p95Ms >= 1500) why.push(`P95 ${m.p95Ms} ms`)
    if (loadgenSaturated) why.push('压测机资源接近上限')
    if (sameHost) why.push('压测机与目标同机')
    return { kind: 'warn', label: '需关注（未设 SLA）', note: `未配置 SLA；健康参考提示需关注：${why.join('、')}${stNote}` }
  }
  return { kind: 'pass', label: '健康（未设 SLA）', note: `未配置 SLA；按健康参考（错误率 <1% 且 P95 <1500 ms）未见明显异常${stNote}` }
}

/**
 * 规则化优化建议。
 * @returns {{suggestions: Array<{priority:string,title:string,evidence:string,advice:string,verify:string}>, generic: string[]}}
 */
export function generateSuggestions({ summary, plan, resourceSummary, hardware, loadgenSaturated, sameHost, hostname }) {
  const suggestions = []
  const m = summary.metrics
  const stages = summary.stages || []
  const errors = summary.errors?.byCode || []
  const res = resourceSummary || {}
  const push = (priority, title, evidence, advice, verify) => suggestions.push({ priority, title, evidence, advice, verify })
  const rec = plan?.loadgenRecommendation
  const has = (re) => errors.some((e) => re.test(String(e.code)) || re.test(String(e.message)))
  const codeSummary = errors.slice(0, 5).map((e) => `${e.code}${e.message ? ` ${e.message}` : ''} ×${e.count}`).join('；')

  if (m.failed > 0) {
    if (has(/^401$|^403$/) || errors.some((e) => /^\d+\s+.*(Unauthorized|Forbidden)/i.test(`${e.code} ${e.message}`))) {
      push('高', '鉴权失败（401/403）先修压测前置条件',
        `失败 ${m.failed} 次，错误码分布：${codeSummary || '—'}`,
        '核对账号/口令/Token 是否有效、是否过期、是否有接口权限；需要登录的先获取 Cookie/Token，再作为 Authorization/Cookie 头传入。该类失败是压测配置问题，不代表服务端性能。',
        '修正后重跑同一计划，确认 401/403 归零再解读性能指标。')
    }
    if (has(/^404$/)) {
      push('高', '请求路径 404，先核对 URL',
        `失败 ${m.failed} 次，错误码分布：${codeSummary || '—'}`,
        '对照接口文档/路由登记核对 path 与网关前缀；不要拿 404 响应当作接口性能数据。',
        '单请求先能返回期望响应码，再跑并发。')
    }
    if (has(/^429$/)) {
      push('高', '触发限流（429），当前并发超过限流阈值或配额不足',
        `失败 ${m.failed} 次，错误码分布：${codeSummary || '—'}`,
        '确认网关/WAF/应用的限流策略；若压测目标是验证容量，与运维确认压测白名单或限流阈值；若目标是限流验证，则记录限流拐点并据此设置容量告警。',
        '在限流阈值以下复测基线；再逐步升压确认 429 出现的并发拐点。')
    }
    if (has(/^5\d\d$/)) {
      push('高', '服务端 5xx 错误，应用/依赖出现过载或异常',
        `失败 ${m.failed} 次（错误率 ${m.errorRatePct}%），错误码分布：${codeSummary || '—'}`,
        '排查应用日志与异常栈；重点检查数据库连接池、应用线程池、下游依赖超时/重试风暴、GC 停顿；确认是否因并发升高触发资源耗尽。修复后从低并发重新阶梯验证。',
        '服务端同步采集 CPU/内存/GC/线程池/连接池，确认 5xx 出现时间点与资源曲线对应；修复后同场景复测错误率 <1%。')
    }
    if (has(/Non HTTP response code|SocketTimeout|ConnectTimeout|UnknownHost|Connection refused|timed out|Read timed out/i)) {
      push('高', '出现网络超时/连接失败，先区分网络、服务与超时配置',
        `失败 ${m.failed} 次；错误分布：${codeSummary || '—'}`,
        '检查目标地址/端口、网络连通性与 DNS；确认压测机与目标之间的防火墙、连接数限制；核对 JMeter responseTimeout/connectTimeout 是否过短（当前 connectTimeoutMs=' + (plan.connectTimeoutMs ?? 5000) + ', timeoutMs=' + (plan.timeoutMs ?? 10000) + '）。',
        '先用单请求确认可稳定返回，再逐级升压观察失败是否随并发出现；若仅高并发出现，优先排查服务端连接池/线程池。')
    }
    if (!has(/^401$|^403$|^404$|^429$|^5\d\d$|Non HTTP response code|SocketTimeout|Connection refused/i)) {
      push('高', '存在失败的请求（错误率 ' + m.errorRatePct + '%）',
        `失败 ${m.failed} 次，错误分布：${codeSummary || '—'}`,
        '按错误码/响应消息定位：4xx 多为压测参数或权限问题，非 4xx 多为服务端/网络问题；先查看失败样例的 URL 与 failureMessage，再修复后复测。',
        '确认同一场景错误率降到 SLA 以内（默认健康参考 <1%）。')
    }
  }

  const p95 = Number(m.p95Ms) || 0
  const p99 = Number(m.p99Ms) || 0
  if (p95 > 1000 || (plan.sla?.p95Ms && p95 > Number(plan.sla.p95Ms))) {
    push('高', 'P95 响应时延偏高',
      `P95 ${m.p95Ms} ms，P99 ${m.p99Ms} ms，平均 ${m.avgMs} ms（并发 ${plan.maxThreads}，吞吐 ${m.throughputRps} req/s）`,
      '先定位慢接口：查看应用日志/链路追踪中耗时最长的下游调用；检查慢 SQL 与索引、缓存命中率、序列化/大报文、外部依赖超时。若时延随并发明显放大，优先排查连接池/线程池与锁竞争。',
      '优化后在相同压测机、相同数据量与相同并发下复测，对比 P95/P99 与吞吐；以 SLA 为验收线。')
  }
  if (p99 > 0 && p95 > 0 && p99 > p95 * 3 && p99 > 1000) {
    push('中', '长尾明显：P99 远高于 P95',
      `P95 ${m.p95Ms} ms → P99 ${m.p99Ms} ms（约 ${round(p99 / Math.max(p95, 0.1), 1)} 倍）`,
      '长尾通常来自 GC 停顿、锁等待、连接池排队、慢 SQL 或偶发重试。检查 GC 日志与 FULL GC 次数、数据库慢查询与锁等待、下游依赖超时重试；对超时/重试设置合理上限与熔断。',
      '优化后同场景复测，观察 P99/P95 倍率是否收敛到 2 倍以内。')
  }

  const withThreads = stages.filter((s) => s.samples > 0 && s.threads)
  if (withThreads.length >= 2) {
    for (let i = 1; i < withThreads.length; i += 1) {
      const prev = withThreads[i - 1]
      const cur = withThreads[i]
      const threadGrow = cur.threads / Math.max(prev.threads, 1)
      const rpsGrow = cur.throughputRps / Math.max(prev.throughputRps, 0.001)
      if (threadGrow >= 1.4 && rpsGrow < 1.1) {
        push('高', `吞吐量在「阶段${cur.index}（${cur.threads} 并发）」附近趋于平台`,
          `并发 ${prev.threads}→${cur.threads}（×${round(threadGrow, 2)}），吞吐 ${prev.throughputRps}→${cur.throughputRps} req/s（仅 ×${round(rpsGrow, 2)}），P95 ${prev.p95Ms}→${cur.p95Ms} ms`,
          `当前系统在 ${cur.threads} 并发附近接近瓶颈：继续加压收益很小。结合服务端监控定位是 CPU、数据库、连接池还是下游依赖成为瓶颈；优先优化瓶颈资源而非继续加并发。`,
          `在瓶颈资源优化后复测阶梯负载，确认吞吐随并发继续上升；同时记录拐点作为容量基线与告警阈值。`)
        break
      }
    }
    const first = withThreads[0]
    const last = withThreads[withThreads.length - 1]
    if (last.threads >= first.threads * 1.5 && first.p95Ms > 0 && last.p95Ms / first.p95Ms >= 1.8) {
      push('中', '并发升高后时延明显放大，存在资源竞争/排队',
        `P95 从阶段${first.index}（${first.threads} 并发）${first.p95Ms} ms 升到阶段${last.index}（${last.threads} 并发）${last.p95Ms} ms（×${round(last.p95Ms / first.p95Ms, 2)}）`,
        '检查线程池/连接池队列长度、数据库锁等待、GC 频率；为关键资源设置监控与限流；在满足 SLA 的前提下选择合适的目标并发，而非盲目提高并发。',
        '在目标并发下复测时延分布；通过服务端监控确认队列/连接池使用率是否回到安全水位。')
    }
    const breaking = withThreads.find((s) => s.errorRatePct > 5 || (plan.sla?.p95Ms && s.p95Ms > Number(plan.sla.p95Ms)))
    if (breaking) {
      push('高', `性能风险拐点出现在「阶段${breaking.index}（${breaking.threads} 并发）」`,
        `该阶段错误率 ${breaking.errorRatePct}%、P95 ${breaking.p95Ms} ms、吞吐 ${breaking.throughputRps} req/s`,
        `该并发已越过稳定区。请以拐点前一级作为当前容量上限；定位拐点对应的资源瓶颈（服务端 CPU/内存/GC/连接池/数据库/下游）。`,
        '优化后重复同一阶梯，确认拐点后移；将拐点前一级写入容量基线。')
    }
  }

  if (loadgenSaturated || res.cpuAvgPct >= 80 || res.cpuMaxPct >= 90) {
    push('高', '压测机资源接近上限，结果可能被压测机限制',
      `压测机 CPU 平均 ${res.cpuAvgPct ?? '—'}%、峰值 ${res.cpuMaxPct ?? '—'}%；内存使用峰值 ${res.memMaxPct ?? '—'}%（空闲最低 ${res.memMinFreeGB ?? '—'} GB）；本机：${hardware?.cpu?.logicalCores ?? '—'} 逻辑核 / ${hardware?.memory?.totalGB ?? '—'} GB；当前设置 ${plan.maxThreads} 线程${rec ? `，推荐范围 ${rec.min}–${rec.max}（建议起步 ${rec.start}）` : ''}`,
      `将压测机与目标服务器分开；按推荐并发 ≤ ${rec?.max ?? '推荐上限'} 重新测试（建议从 ${rec?.start ?? '较低并发'} 起步）；增加压测机核数/内存，或使用 JMeter 分布式压测（多台压测机）分摊并发；保持非 GUI 模式、少用监听器（本插件已只保留 JTL + HTML Dashboard）；必要时提高 JMeter 堆内存（当前约 ${plan.heapMb || 'auto'} MB）。`,
      '压测机 CPU 峰值降到 70% 以下后，同场景复测：若吞吐上升/时延下降，说明上一次结果受压测机限制；若不变，瓶颈在服务端，再查服务端监控。')
  }
  if (res.memMaxPct >= 95 || (res.memMinFreeGB !== undefined && res.memMinFreeGB < 0.3)) {
    push('高', '压测机内存吃紧，可能触发 GC/换页影响结果',
      `压测机内存使用峰值 ${res.memMaxPct ?? '—'}%，最低空闲 ${res.memMinFreeGB ?? '—'} GB`,
      '减少并发或分压测机执行；确认没有其它大内存进程；适当调整 JMeter 堆（-Xmx）并避免在压测机跑被测服务；必要时使用分布式压测。',
      '复测并检查压测机内存使用曲线与 JMeter 日志是否出现 OutOfMemoryError。')
  }
  if (sameHost) {
    push('中', '压测机与目标服务在同一台机器上',
      `目标主机 ${hostname || 'localhost'} 与压测机相同（或被解析为本机地址）`,
      '压测进程会与被测服务争抢 CPU、内存与 IO，结果通常偏悲观且波动大。建议将 JMeter 部署到独立压测机（同网段），本机结果仅用于冒烟/调试。',
      '独立压测机复测同一计划，对比吞吐/时延差异；报告中注明压测机与目标机部署关系。')
  }
  if (Number(plan.durationSec) < 30 && stages.length === 1) {
    push('低', '单阶段压测时长偏短（<30 秒）',
      `计划时长 ${plan.durationSec} 秒，实际采样窗口 ${summary.metrics.spanSec} 秒`,
      '短测试受 JVM 预热、连接建立、缓存冷启动影响大；建议正式基线测试 ≥ 60 秒，稳定性测试 ≥ 30 分钟。',
      '将时长增至 60–120 秒复测，比较 P95/P99 与吞吐是否稳定。')
  }
  if (plan.scenario === 'soak') {
    const st = summary.stability
    if (st?.verdict?.kind === 'degraded') {
      const high = (st.issues || []).filter((i) => i.severity === 'high')
      push('高', `稳定性测试未通过：${high[0]?.title || '后段性能劣化'}`,
        high.map((i) => i.detail).join('；') || `前/后段对比：P95 ${st.early?.p95Ms} → ${st.late?.p95Ms} ms`,
        '重点排查资源泄漏与累积：堆/元空间/直接内存、连接/文件/线程句柄未释放、连接池耗尽、缓存/会话无限增长、日志/临时文件堆积；同时定位时间窗越界对应的服务端资源/GC/慢 SQL。',
        '修复后使用相同计划复测（至少 30–60 分钟），确认 P95/平均时延、吞吐与错误率的前后段漂移回到阈值内。')
    } else if (st?.verdict?.kind === 'insufficient') {
      push('低', '稳定性观察窗口不足', st.verdict.note,
        '稳定性测试建议持续 30 分钟或 1 小时（durationMin:30 / durationMin:60），时间窗至少覆盖 4 个窗口后再判定。',
        '延长到 30–60 分钟后复测，查看报告第三节的稳定性分析。')
    } else if (st) {
      push('低', '稳定性测试通过（未见明显劣化）',
        `前/后段对比：P95 ${st.early?.p95Ms} → ${st.late?.p95Ms} ms（${st.drift?.p95Pct ?? '—'}%），吞吐 ${st.early?.throughputRps} → ${st.late?.throughputRps} req/s（${st.drift?.throughputPct ?? '—'}%），错误率 ${st.early?.errorRatePct}% → ${st.late?.errorRatePct}%`,
        '当前时长内表现平稳；若用于上线前验证，建议保持 30–60 分钟并配合服务端内存/GC/连接池监控，排除慢泄漏。',
        '用相同计划在变更前后复测，比较时间窗趋势与前后段漂移是否保持稳定。')
    } else {
      const tr = summary.trend
      if (tr && tr.ratio >= 1.5) {
        push('高', '稳定性测试后段性能劣化，疑似资源泄漏或累积',
          `前段平均时延 ${tr.earlyAvgMs} ms → 后段 ${tr.lateAvgMs} ms（×${tr.ratio}）`,
          '重点排查内存泄漏（堆/元空间/直接内存）、连接未释放、文件/线程句柄增长、日志/临时文件堆积、缓存/会话无限增长；对比前后段服务端内存与 GC。',
          '延长稳定性测试到 30–60 分钟并持续观察内存/GC/错误率是否随时间单调上升；修复后复测对比前后段。')
      } else if (tr && tr.ratio > 0) {
        push('低', '稳定性观察期内未见明显劣化',
          `前段平均时延 ${tr.earlyAvgMs} ms → 后段 ${tr.lateAvgMs} ms（×${tr.ratio}），错误率 ${m.errorRatePct}%`,
          '当前时长内表现平稳；若用于上线前容量验证，建议延长到 30–60 分钟并配合服务端内存/GC 监控，排除慢泄漏。',
          '延长压测时长复测，观察趋势比值与内存曲线是否保持平稳。')
      }
    }
    if (Number(plan.durationSec) < 1800) {
      push('低', '稳定性测试时长不足 30 分钟',
        `当前计划时长 ${plan.durationSec} 秒；稳定性测试建议 30 分钟或 1 小时（durationMin:30 / 60）`,
        '短时测试只能说明当前窗口内平稳，无法排除慢泄漏/连接池耗尽/缓存击穿等问题；正式验收前请延长到 30–60 分钟并确认压测机不休眠、时间窗足够。',
        '用 durationMin:30 或 durationMin:60 复测，比较时间窗趋势与前后段漂移。')
    }
  }
  if (plan.scenario === 'stress') {
    const unstable = stages.find((s) => s.errorRatePct > 5)
    if (!unstable) {
      push('低', '压力测试最大并发下未出现明显拐点',
        `最大并发 ${plan.maxThreads}、最大阶段错误率 ${Math.max(...stages.map((s) => s.errorRatePct), 0)}%、P95 ${m.p95Ms} ms`,
        '当前压力未触达容量上限。可在资源允许下继续升高并发/延长保持时间，直到错误率或时延越界，找出容量拐点与最先耗尽的资源。',
        '下一轮将最大并发提高 1.5–2 倍并记录拐点；同步监控服务端资源。')
    }
  }
  if (Number(plan.thinkTimeMs) === 0 && m.errorRatePct < 1 && p95 < 1000) {
    push('低', '当前为无思考时间的极限吞吐测试',
      `thinkTimeMs=0，${plan.maxThreads} 并发下吞吐 ${m.throughputRps} req/s、P95 ${m.p95Ms} ms、错误率 ${m.errorRatePct}%`,
      '无思考时间测的是极限吞吐，不等于真实用户节奏。若目标是验证业务容量，请按真实用户停留/操作间隔设置 thinkTimeMs，或使用阶梯负载模拟真实并发。',
      '设置合理 thinkTimeMs 后复测，对比吞吐、时延与错误率，选定目标并发。')
  }
  const findingsBeforeCapacity = suggestions.length
  if (plan.scenario !== 'stress' && rec) {
    push('低', '如需测出最大并发/容量拐点，建议用 stress 阶梯升压',
      `当前场景为 ${plan.scenario}，本次最大并发 ${plan.maxThreads}，压测机线程数推荐范围 ${rec.min}–${rec.max}（建议起步 ${rec.start}）`,
      `使用 scenario="stress" 在推荐范围内阶梯升压（例如 ${rec.start} → ${rec.max}），观察每级并发下的响应时间、错误率与吞吐，直到错误率/时延超过 SLA；若推荐上限内仍未出现拐点，说明目标容量可能受限于压测机，需要独立/分布式压测机扩展并发能力。`,
      '查看报告“分阶段结果”的每级并发/吞吐/平均/P95/P99/错误率，取越界前一级作为当前最大安全并发，并记录对应响应时间。')
  }
  if (findingsBeforeCapacity === 0) {
    push('低', '本次压测未发现明显异常',
      `${plan.maxThreads} 并发、实际 ${summary.metrics.spanSec} 秒：吞吐 ${m.throughputRps} req/s，平均 ${m.avgMs} ms，P95 ${m.p95Ms} ms，错误率 ${m.errorRatePct}%`,
      '当前负载在已观测指标上健康。建议固化本次配置为基线，并逐步升压寻找容量拐点；同时补齐服务端监控（CPU/内存/GC/数据库）以定位潜在瓶颈。',
      '用同一计划在变更前后各跑一次做回归对比；差异超过 10–20% 时排查变更与资源。')
  }

  const generic = [
    '建立并固化 SLA 基线（P95/P99、错误率、吞吐、目标并发），每次发布前后用同一计划回归对比；没有 SLA 时不要只看“跑通了”。',
    '在目标服务器同步采集 CPU、内存、GC、线程池、数据库连接池/慢 SQL、下游依赖耗时，并与压测时间窗对齐；单看客户端指标无法定位瓶颈。',
    '压测机与被测服务分离部署；使用 JMeter 非 GUI、仅保留必要结果文件；高并发（如 >500–1000 线程）考虑分布式压测并监控每台压测机资源。',
    '用 CSV 参数化准备多种测试数据（避免同一 token/用户/缓存命中造成虚高），并隔离测试数据；测后按数据策略清理。',
    '测试组合建议：单用户基线 → 并发测试 → 阶梯负载找拐点 → 压力测试探上限 → 稳定性测试（≥30–60 分钟）看泄漏。',
    '每轮至少复测 2–3 次并记录波动；变更数据库/缓存/网关/线程池后重新建立基线。',
  ]

  const order = { 高: 0, 中: 1, 低: 2 }
  suggestions.sort((a, b) => (order[a.priority] ?? 9) - (order[b.priority] ?? 9))
  return { suggestions: suggestions.slice(0, 10), generic }
}

function mdLink(fromFile, target) {
  if (!target) return ''
  const rel = path.relative(path.dirname(fromFile), target).replace(/\\/g, '/')
  return rel.startsWith('.') ? rel : `./${rel}`
}

function statusIcon(kind) {
  return kind === 'pass' ? '✅' : kind === 'fail' ? '❌' : '⚠️'
}

/**
 * 生成 Markdown 报告。
 * @param {object} ctx {plan, summary, run, hardware, software, resource, sla, verdict:{kind,label,note}, suggestions, generic, artifacts}
 */
export function renderReport(ctx) {
  const { plan, summary, run, hardware, software, resource, sla, verdict, suggestions, generic, artifacts } = ctx
  const m = summary.metrics
  const r = resource?.summary || {}
  const reportFile = artifacts.reportFile
  const lines = []
  const push = (...xs) => lines.push(...xs)
  const dur = summary.timeline?.spanSec ?? m.spanSec

  push(`# ${plan.product} · 性能测试报告`, '')
  push(`| 项目 | 内容 |`)
  push('| --- | --- |')
  push(`| 报告编号 | ${run.runId} |`)
  push(`| 测试时间 | ${run.startedAtLocal || ''} ~ ${run.finishedAtLocal || ''} |`)
  push(`| 产品 / 环境 | ${plan.product} / ${plan.envName || '未命名环境'} |`)
  push(`| 测试类型 | ${scenarioLabel(plan.scenario)}（${plan.scenario}） |`)
  push(`| 执行状态 | ${run.status === 'completed' ? '完成' : run.status === 'failed' ? '失败' : run.status} |`)
  push(`| 报告生成时间 | ${new Date().toLocaleString('zh-CN', { hour12: false })} |`, '')

  push('## 一、结论', '')
  push(`- **测试结论：${statusIcon(verdict.kind)} ${verdict.label}** —— ${verdict.note}`)
  push(`- **一句话概括**：${scenarioLabel(plan.scenario)}，最大 ${plan.maxThreads} 并发、压测窗口约 ${formatDuration(dur)}：总请求 ${m.samples}，吞吐 ${m.throughputRps} req/s，平均 ${m.avgMs} ms，P95 ${m.p95Ms} ms，P99 ${m.p99Ms} ms，错误率 ${m.errorRatePct}%。`)
  if (sla.configured) {
    push(`- **SLA 判定**：${sla.passed ? '全部达标' : `${sla.failedCount} 项未达标`}（${sla.checks.map((c) => `${c.name} ${c.actual}（要求 ${c.target}）${c.pass ? '✅' : '❌'}`).join('；')}）`)
  } else {
    push('- **SLA 判定**：未设置 SLA 阈值；本报告给出健康参考结论，建议补充 P95/P99、错误率、吞吐目标后作为验收基线。')
  }
  if (summary.stability) {
    const st = summary.stability
    const stIcon = st.verdict.kind === 'stable' ? '✅' : st.verdict.kind === 'degraded' ? '❌' : '⚠️'
    push(`- **稳定性判定**：${stIcon} ${st.verdict.label} —— ${st.verdict.note}`)
  }
  if (summary.baseline?.comparison) {
    const bc = summary.baseline.comparison
    push(`- **基准对比（vs 基线 ${bc.baselineRunId || '—'}）**：${bc.verdictLabel}（P95 ${bc.rows.find((r) => r.name.startsWith('P95'))?.judge || '—'}，吞吐 ${bc.rows.find((r) => r.name.startsWith('吞吐'))?.judge || '—'}，错误率 ${bc.rows.find((r) => r.name.startsWith('错误率'))?.judge || '—'}）`)
  }
  if (summary.baseline?.savedPath) push(`- **已保存为基准**：\`${summary.baseline.savedPath}\`（后续同接口/同环境测试会自动对比）`)
  if (suggestions.length) push(`- **首要优化项**：${suggestions[0].title}`)
  push('')

  push('## 二、关键指标', '')
  push('| 指标 | 数值 | 说明 |')
  push('| --- | --- | --- |')
  push(`| 总请求数 | ${formatNumber(m.samples, 0)} | 成功 ${formatNumber(m.success, 0)} / 失败 ${formatNumber(m.failed, 0)} |`)
  push(`| 吞吐量 | ${m.throughputRps} req/s | 接收 ${m.recvKBps} KB/s，发送 ${m.sentKBps} KB/s |`)
  push(`| 错误率 | ${m.errorRatePct}% | 失败请求数 / 总请求数 |`)
  push(`| 平均时延 | ${m.avgMs} ms | 标准差 ${m.stddevMs} ms |`)
  push(`| P50 / P90 | ${m.p50Ms} / ${m.p90Ms} ms | 中位数 / 90 分位 |`)
  push(`| P95 / P99 | ${m.p95Ms} / ${m.p99Ms} ms | 95 / 99 分位 |`)
  push(`| 最小 / 最大时延 | ${m.minMs} / ${m.maxMs} ms | — |`)
  push(`| 平均 Latency / Connect | ${m.avgLatencyMs} / ${m.avgConnectMs} ms | JMeter Latency / 建连耗时 |`)
  push(`| 压测窗口 | ${dur} 秒 | ${summary.timeline?.startTime || ''} ~ ${summary.timeline?.endTime || ''} |`)
  push(`| 总流量 | ${formatBytes(m.totalBytes)} | 接收字节（含响应头/体） |`, '')
  const eb = summary.errorBreakdown || {}
  push('**错误分类（分开统计，分母为总请求数）**：', '')
  push(`- 超时：${eb.timeout?.count ?? 0} 次（${eb.timeout?.ratePct ?? 0}%）｜ 服务端 5xx：${eb.server5xx?.count ?? 0} 次（${eb.server5xx?.ratePct ?? 0}%）｜ 客户端 4xx：${eb.client4xx?.count ?? 0} 次（${eb.client4xx?.ratePct ?? 0}%）`)
  push(`- 业务/断言失败（HTTP 2xx 但断言不通过）：${eb.business?.count ?? 0} 次（${eb.business?.ratePct ?? 0}%）｜ 网络/连接失败：${eb.network?.count ?? 0} 次（${eb.network?.ratePct ?? 0}%）｜ 其他：${eb.other?.count ?? 0} 次（${eb.other?.ratePct ?? 0}%）`)
  if (summary.warmupSamples) push(`- 预热阶段采样 ${summary.warmupSamples} 条已排除（不参与统计）`)
  push('')

  push('## 三、分阶段结果', '')
  if (summary.stages?.length) {
    push('| 阶段 | 并发 | 计划时长 | 实际窗口 | 请求数 | 吞吐(req/s) | 平均(ms) | P95(ms) | P99(ms) | 错误率 |')
    push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |')
    for (const s of summary.stages) {
      push(`| ${s.label} | ${s.threads ?? '—'} | ${s.plannedDurationSec ?? '—'}s | ${s.actualDurationSec}s | ${s.samples} | ${s.throughputRps} | ${s.avgMs} | ${s.p95Ms} | ${s.p99Ms} | ${s.errorRatePct}% |`)
    }
    push('')
  } else {
    push('（无阶段数据）', '')
  }
  if (summary.capacity) {
    const cap = summary.capacity
    push(`- **容量水位**：安全并发 ≤ ${cap.maxSafeThreads ?? '—'} 线程；对应吞吐 ${cap.maxSafeThroughputRps ?? '—'} req/s、P95 ${cap.maxSafeP95Ms ?? '—'} ms、P99 ${cap.maxSafeP99Ms ?? '—'} ms；建议按 70–80% 水位配置（约 ${cap.watermarkThreads ?? '—'} 线程）。${cap.breachStage ? `越界阶段：阶段${cap.breachStage.index}（${cap.breachStage.threads} 并发，错误率 ${cap.breachStage.errorRatePct}%、P95 ${cap.breachStage.p95Ms} ms）。` : '推荐范围内未出现越界阶段（若需测更大容量需独立/分布式压测机）。'}`)
    push('')
  }
  if (summary.linearity?.length) {
    push('**可扩展性线性度（以第一阶段为基准，吞吐效率 = 实测 / 按并发数线性外推）**：', '')
    push('| 阶段 | 并发 | 吞吐(req/s) | 并发倍率 | 线性预期吞吐(req/s) | 效率 |')
    push('| --- | ---: | ---: | ---: | ---: | ---: |')
    for (const l of summary.linearity) push(`| 阶段${l.stage} | ${l.threads} | ${l.throughputRps} | ×${l.threadRatio} | ${l.expectedThroughputRps} | ${l.efficiencyPct ?? '—'}% |`)
    push('')
  }
  if (summary.stability) {
    const st = summary.stability
    const stIcon = st.verdict.kind === 'stable' ? '✅' : st.verdict.kind === 'degraded' ? '❌' : '⚠️'
    const pct = (v) => (v === null || v === undefined ? '—' : `${v >= 0 ? '+' : ''}${v}%`)
    push('### 稳定性分析（soak 时间窗趋势）', '')
    push(`- **稳定性判定**：${stIcon} **${st.verdict.label}** —— ${st.verdict.note}`)
    push(`- **分析窗口**：每 ${st.windowSec} 秒 1 个，共 ${st.windowCount} 个；基线 = 前 ${st.earlyWindowCount} 个窗口，后段 = 后 ${st.earlyWindowCount} 个窗口（各约 20%）`)
    if (st.early && st.late) {
      push('')
      push('| 指标 | 前段（基线） | 后段 | 变化 | 判定阈值/说明 |')
      push('| --- | ---: | ---: | ---: | --- |')
      push(`| 平均时延(ms) | ${st.early.avgMs ?? '—'} | ${st.late.avgMs ?? '—'} | ${pct(st.drift.avgPct)} | 上升 > ${st.thresholds.maxLatencyDriftPct}% 判劣化 |`)
      push(`| P95(ms) | ${st.early.p95Ms ?? '—'} | ${st.late.p95Ms ?? '—'} | ${pct(st.drift.p95Pct)} | 上升 > ${st.thresholds.maxLatencyDriftPct}% 判劣化 |`)
      push(`| P99(ms) | ${st.early.p99Ms ?? '—'} | ${st.late.p99Ms ?? '—'} | ${pct(st.drift.p99Pct)} | 参考（阈值不单独检查 P99） |`)
      push(`| 吞吐(req/s) | ${st.early.throughputRps ?? '—'} | ${st.late.throughputRps ?? '—'} | ${pct(st.drift.throughputPct)} | 下降 > ${st.thresholds.maxThroughputDropPct}% 判劣化 |`)
      push(`| 错误率 | ${st.early.errorRatePct ?? '—'}% | ${st.late.errorRatePct ?? '—'}% | ${st.drift.errorRateDeltaPct >= 0 ? '+' : ''}${st.drift.errorRateDeltaPct} 个百分点 | 上升 > ${st.thresholds.maxErrorRateIncreasePct}pp 判劣化 |`)
    }
    if (st.issues?.length) {
      push('')
      push('**稳定性问题**：')
      for (const it of st.issues) push(`- ${it.severity === 'high' ? '❌' : '⚠️'} **${it.title}**：${it.detail}`)
    }
    push('')
    push('**时间窗明细**：')
    push('| 窗口 | 起始时间 | 请求数 | 吞吐(req/s) | 平均(ms) | P95(ms) | P99(ms) | 错误率 |')
    push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |')
    for (const w of st.windows) {
      push(`| #${w.index} | ${w.startTime} | ${w.samples} | ${w.throughputRps} | ${w.avgMs} | ${w.p95Ms} | ${w.p99Ms} | ${w.errorRatePct}% |`)
    }
    push('')
    if (st.sloViolationCount > 0) push(`- **超出 SLA 的时间窗**：${st.sloViolationCount} 个（明细见 summary.json 的 stability.sloViolationWindows）`)
    push(`> 说明：按样本 timeStamp 分组为时间窗；基线为前约 20% 窗口、后段为后约 20% 窗口。阈值可由 plan.stability 调整（P95 漂移 +${st.thresholds.maxLatencyDriftPct}%、吞吐下降 -${st.thresholds.maxThroughputDropPct}%、错误率上升 +${st.thresholds.maxErrorRateIncreasePct}pp${st.thresholds.maxErrorRatePct !== null && st.thresholds.maxErrorRatePct !== undefined ? `、错误率容忍 ${st.thresholds.maxErrorRatePct}%` : ''}）。失败请求或任一时间窗超出 SLA 判不稳定。`)
    push('')
  }

  push('## 四、SLA 判定与基准对比', '')
  if (sla.configured) {
    push('| 检查项 | 目标 | 实测 | 结果 |')
    push('| --- | --- | --- | --- |')
    for (const c of sla.checks) push(`| ${c.name} | ${c.target} | ${c.actual} | ${c.pass ? '✅ 通过' : '❌ 未通过'} |`)
    push('')
  } else {
    push('未设置 SLA。健康参考：错误率 <1%、P95 <1500 ms；本报告“结论”按上述参考给出提示，不能替代业务 SLA 验收。', '')
  }
  if (summary.baseline?.comparison) {
    const bc = summary.baseline.comparison
    push(`**基准对比（基线运行 ${bc.baselineRunId}，${bc.baselineCapturedAt || ''}；结论：${bc.verdictLabel}）**`, '')
    push('| 指标 | 基线 | 本次 | 变化 | 判定 |')
    push('| --- | ---: | ---: | ---: | --- |')
    for (const r of bc.rows) push(`| ${r.name} | ${r.base} | ${r.current} | ${r.deltaPct === null ? '—' : `${r.deltaPct >= 0 ? '+' : ''}${r.deltaPct}%`} | ${r.judge} |`)
    if (bc.labelRows?.length) {
      push('')
      push('| 接口 P95 | 基线(ms) | 本次(ms) | 变化 | 判定 |')
      push('| --- | ---: | ---: | ---: | --- |')
      for (const r of bc.labelRows) push(`| ${r.label} | ${r.base} | ${r.current} | ${r.deltaPct === null ? '—' : `${r.deltaPct >= 0 ? '+' : ''}${r.deltaPct}%`} | ${r.judge} |`)
    }
    push('')
  } else {
    push('**基准对比**：尚无基准（先运行一次 `benchmark` 单用户基准测试，后续同环境/同接口测试会自动对比）。', '')
  }

  push('## 五、压测环境与硬件', '')
  push(`- **目标**：${plan.steps.map((s) => `${s.method} ${s.url}`).join('；')}`)
  push(`- **压测机**：${hardware?.hostname || '—'} ｜ ${hardware?.osCaption || hardware?.platformLabel || ''} ${hardware?.osVersion || ''} ｜ CPU ${hardware?.cpu?.model || '—'}（${hardware?.cpu?.physicalCores || '—'} 物理核 / ${hardware?.cpu?.logicalCores || '—'} 逻辑核）｜ 内存 ${hardware?.memory?.totalGB ?? '—'} GB`)
  push(`- **目标服务器规格**：${plan.serverSpec ? String(plan.serverSpec) : '（未提供；建议在测试前置条件中补充 CPU/内存/OS/部署方式/数据库）'}`)
  const srcLabel = (source) => ({ bundled: '插件内置', env: '环境变量', config: '配置指定', scan: '系统目录', path: 'PATH' }[source] || source || '')
  push(`- **软件版本**：JMeter ${software?.jmeter?.version || '—'}${software?.jmeter?.source ? `（${srcLabel(software.jmeter.source)}）` : ''} ｜ Java ${software?.java?.version || '—'}${software?.java?.source ? `（${srcLabel(software.java.source)}）` : ''} ｜ Node ${software?.node || process.version}`)
  push(`- **部署关系**：${ctx.sameHost ? '⚠️ 压测机与目标同机（结果受资源争抢影响，仅供调试/冒烟参考）' : '压测机与目标分离（以实际网络为准）'}`)
  push(`- **思考时间 / 超时**：thinkTimeMs=${plan.thinkTimeMs ?? 0} ｜ connectTimeoutMs=${plan.connectTimeoutMs ?? 5000} ｜ timeoutMs=${plan.timeoutMs ?? 10000}`)
  if (plan.csvFile) push(`- **参数化数据**：${plan.csvFile}（${plan.csvIgnoreFirstLine ? '首行忽略' : '首行作表头'}）`)
  push('')
  push('**压测机执行期资源采样（1 秒粒度）**', '')
  push('| 项目 | 平均 | 峰值/最低 |')
  push('| --- | --- | --- |')
  push(`| CPU 使用率 | ${r.cpuAvgPct ?? '—'}% | ${r.cpuMaxPct ?? '—'}% |`)
  push(`| 内存使用率 | ${r.memAvgPct ?? '—'}% | ${r.memMaxPct ?? '—'}%（空闲最低 ${r.memMinFreeGB ?? '—'} GB） |`)
  push(`| 采样点数 | ${r.sampleCount ?? 0} | 间隔 ${resource?.intervalMs ?? 1000} ms |`)
  push('')
  push('> 说明：以上为**压测机**硬件。目标服务器硬件由用户提供（serverSpec）；服务端 CPU/GC/DB 等运行期指标需另行采集，本报告不臆造。', '')

  push('## 六、接口与响应时间', '')
  push('**测试接口清单**', '')
  if (plan.steps?.length) {
    plan.steps.forEach((s, i) => {
      const headerNames = Object.keys(s.headers || {})
      const bodyLen = Buffer.byteLength(String(s.body || ''), 'utf8')
      const asserts = []
      if (s.expectStatus !== undefined && s.expectStatus !== null && String(s.expectStatus) !== '') asserts.push(`响应码包含 ${s.expectStatus}`)
      if (s.expectText !== undefined && s.expectText !== null && String(s.expectText) !== '') asserts.push('响应体包含指定文本')
      push(`- **接口 ${i + 1}**：\`${s.method} ${s.url}\` ｜ 标签：\`${s.label}\` ｜ 请求头（仅名称）：${headerNames.length ? headerNames.join('、') : '无'} ｜ 请求体：${bodyLen ? `${bodyLen} 字节` : '无'} ｜ 断言：${asserts.length ? asserts.join('；') : 'JMeter 默认（HTTP 状态码 <400 视为成功）'} ｜ 超时：连接 ${plan.connectTimeoutMs ?? 5000} ms / 响应 ${plan.timeoutMs ?? 10000} ms`)
    })
  } else {
    push('（计划中没有接口信息）')
  }
  push('')
  push('**逐接口响应时间（按 JMeter 标签聚合，跨阶段合并）**', '')
  const ifaces = summary.labels || []
  if (ifaces.length) {
    push('| 接口（标签） | 请求数 | 失败 | 错误率 | 吞吐(req/s) | 平均(ms) | P50(ms) | P95(ms) | P99(ms) | 最大(ms) |')
    push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |')
    for (const l of ifaces) {
      push(`| ${l.label} | ${l.samples} | ${l.failed} | ${l.errorRatePct}% | ${l.throughputRps ?? '—'} | ${l.avgMs} | ${l.p50Ms ?? '—'} | ${l.p95Ms} | ${l.p99Ms ?? '—'} | ${l.maxMs ?? '—'} |`)
    }
  } else {
    push('（没有接口级采样）')
  }
  push('')
  push('> 说明：响应时间来自 JMeter JTL 原始采样；"接口（标签）"为 `[阶段N]` 前缀去掉后的请求标签；吞吐按整个压测窗口折算。多步场景每个步骤按顺序执行，同一标签跨阶段合并统计。', '')

  if (summary.postChecks) {
    const pc = summary.postChecks
    push('**业务正确性核对（postChecks，测试后 SQL 校验）**', '')
    if (!pc.ran) {
      push(`- 未执行：${pc.error || '无数据库连接信息'}`)
    } else {
      push('| 核对项 | 期望 | 实际 | 结果 |')
      push('| --- | --- | --- | --- |')
      for (const item of pc.items || []) push(`| ${item.name} | ${item.expectValue ?? '（仅记录）'} | ${item.actual ?? '—'} | ${item.pass ? '✅ 通过' : '❌ 未通过'} |`)
      if (pc.error) push(`- 错误：${pc.error}`)
    }
    push('')
  }

  push('## 七、错误分析', '')
  {
    const eb2 = summary.errorBreakdown || {}
    push('| 错误分类 | 次数 | 占比 |')
    push('| --- | ---: | ---: |')
    const names = { timeout: '超时', server5xx: '服务端 5xx', client4xx: '客户端 4xx', business: '业务/断言失败', network: '网络/连接', other: '其他' }
    for (const [k, n] of Object.entries(names)) push(`| ${n} | ${eb2[k]?.count ?? 0} | ${eb2[k]?.ratePct ?? 0}% |`)
    push('')
  }
  if (!summary.errors?.byCode?.length && m.failed === 0) {
    push('本次测试没有失败请求（JMeter 判定 success=true；含 HTTP 状态码与断言结果）。', '')
  } else {
    push('| 错误码 / 消息 | 次数 |')
    push('| --- | ---: |')
    for (const e of (summary.errors?.byCode || []).slice(0, 12)) push(`| ${e.code}${e.message ? ` ${e.message}` : ''} | ${e.count} |`)
    push('')
    if (summary.errors?.samples?.length) {
      push('**失败样例（最多 8 条）**', '')
      summary.errors.samples.forEach((s, i) => {
        push(`${i + 1}. [${s.time}] ${s.label} → ${s.code} ${s.message}${s.failureMessage ? ` ｜ ${s.failureMessage}` : ''}${s.url ? ` ｜ ${s.url}` : ''}`)
      })
      push('')
    }
  }

  push('## 八、性能优化建议', '')
  if (suggestions.length) {
    suggestions.forEach((s, i) => {
      push(`### ${i + 1}. [${s.priority}] ${s.title}`)
      push(`- **依据（本次实测）**：${s.evidence}`)
      push(`- **建议**：${s.advice}`)
      push(`- **怎么验证**：${s.verify}`)
      push('')
    })
  } else {
    push('本次未生成针对性建议（见结论）。', '')
  }
  push('### 后续测试建议（通用）', '')
  generic.forEach((g, i) => push(`${i + 1}. ${g}`))
  push('')

  push('## 九、测试配置与执行', '')
  push(`- **计划 / 运行 ID**：${plan.planId || '—'} / ${run.runId}`)
  push(`- **场景**：${scenarioLabel(plan.scenario)}（${plan.scenario}）`)
  push(`- **阶段配置**：${(plan.stages || []).map((s, i) => `阶段${i + 1}: ${s.threads} 并发 / ${s.durationSec}s / ramp ${s.rampUpSec ?? 0}s`).join('；')}`)
  if (plan.warmupSec) push(`- **预热**：${plan.warmupSec} 秒（JMeter [预热] 阶段采样不计入统计）`)
  if (plan.steps?.some((s) => s.weight !== undefined)) push(`- **接口流量比例**：${plan.steps.map((s) => `${s.label}=${s.weightPct ?? s.weight}%`).join('；')}`)
  if (summary.dataCheck) {
    push(`- **测试数据量检查**：${summary.dataCheck.ok ? '通过' : '未通过'}${summary.dataCheck.items?.length ? `（${summary.dataCheck.items.map((i) => `${i.table} ${i.actual} 行 / 目标 ≥${i.minRows}`).join('；')}）` : ''}${summary.dataCheck.error ? `；错误：${summary.dataCheck.error}` : ''}`)
  } else if (plan.dataReady) {
    push('- **测试数据量**：用户确认可接受（dataReady=true）')
  }
  if (summary.dataPrep) push(`- **测试前数据准备**：${summary.dataPrep.ok ? '已执行' : '失败'}（${summary.dataPrep.sqlFile || ''}，耗时 ${summary.dataPrep.durationMs ?? 0} ms）`)
  if (plan.prepareData && !summary.dataPrep) push('- **测试前数据准备**：未执行（dataReady=true 或无需准备）')
  if (plan.postChecks?.length) push(`- **测试后业务核对（postChecks）**：${summary.postChecks?.ok ? '全部通过' : '存在未通过项/未执行'}（详见第六节）`)
  if (plan.observability) push(`- **服务端监控说明**：${plan.observability}`)
  if (plan.loadgenRecommendation) {
    push(`- **线程数/并发数**：${plan.maxThreads}（1 线程 = 1 个并发虚拟用户）｜ 压测机推荐范围 ${plan.loadgenRecommendation.min}–${plan.loadgenRecommendation.max}（建议起步 ${plan.loadgenRecommendation.start}）`)
  }
  push(`- **预计耗时**：${plan.estimateText || formatDuration(plan.estimateSeconds || 0)}；**实际耗时**：${formatDuration(run.actualSeconds || 0)}（含 JMeter 启动、执行、HTML 报告与解析）`)
  push(`- **执行结果**：exitCode=${run.exitCode ?? '—'}${run.timedOut ? '（超时被终止）' : ''}${run.error ? `；错误：${run.error}` : ''}`)
  push(`- **JMeter 参数**：非 GUI（-n），-t 测试计划 -l JTL -e -o HTML Dashboard；堆约 ${run.heapMb || 'auto'} MB`)
  push('')
  push('**产物与证据**（相对本报告路径链接）', '')
  const art = artifacts
  const addLink = (label, target) => { if (target) push(`- [${label}](${mdLink(reportFile, target)}) ｜ \`${target}\``) }
  addLink('JMeter 测试计划 .jmx', art.jmxFile)
  addLink('原始结果 .jtl', art.jtlFile)
  addLink('JMeter 官方 HTML Dashboard', art.htmlIndexFile)
  addLink('JMeter 日志', art.logFile)
  addLink('指标汇总 summary.json', art.summaryFile)
  addLink('硬件快照 hardware.json', art.hardwareFile)
  addLink('压测机资源采样 loadgen-samples.json', art.loadgenFile)
  addLink('执行配置 plan.json', art.runPlanFile)
  push('')

  push('## 十、局限与说明', '')
  push('- 本报告指标来自 JMeter JTL 原始采样（非 GUI 模式），吞吐 = 总请求数 / 压测窗口；分阶段指标按标签 `[阶段N]` 聚合。')
  push('- 压测机 CPU/内存由 Node `os` 按 1 秒间隔采样，反映整机资源，不是 JMeter 单进程；压测机资源接近上限时，结果可能被压测机而非被测服务限制。')
  push('- 未采集目标服务器内部指标（CPU/内存/GC/线程池/慢 SQL 等）；报告中“优化建议”基于客户端可观测指标与通用工程经验，需结合服务端监控进一步定位。')
  push('- 目标服务器硬件规格来自用户提供（serverSpec），未提供时报告明确标注；不臆造。')
  push('- JMeter HTML Dashboard 为 JMeter 原生生成；Markdown 报告为插件汇总，二者数据同源（同一 JTL）。')
  push('- 本插件自动采集的是压测机 CPU/内存与（由 JMeter JTL 得出的）P95/P99、错误分类、逐接口响应时间；目标服务器 CPU/内存/GC、慢 SQL、数据库连接数、磁盘 IO/网络带宽需由外部监控提供并对照时间窗，报告不会臆造这些数据。')
  push('- 稳定性分析基于客户端 JTL 的时间窗统计（均值/P95/P99/吞吐/错误率前后段漂移与 SLA 越界）；能发现“后段变慢/吞吐下降/错误率升高”，但无法单凭客户端指标证明目标是内存泄漏——需结合服务端内存/GC/连接池/句柄监控与日志确认。')
  push('')
  return lines.join('\n')
}

/** 给工具返回的简洁执行摘要（非完整报告）。 */
export function renderRunSummaryText({ plan, run, summary, sla, verdict, suggestions, artifacts }) {
  const m = summary.metrics
  const lines = []
  lines.push('# 性能测试结果')
  lines.push('')
  lines.push(`- **结论**：${statusIcon(verdict.kind)} ${verdict.label} —— ${verdict.note}`)
  if (summary.baseline?.comparison) lines.push(`- **基准对比（vs ${summary.baseline.comparison.baselineRunId}）**：${summary.baseline.comparison.verdictLabel}`)
  if (summary.baseline?.savedPath) lines.push(`- **已保存基准**：\`${summary.baseline.savedPath}\``)
  lines.push(`- **运行 ID**：${run.runId} ｜ **场景**：${scenarioLabel(plan.scenario)} ｜ **最大并发**：${plan.maxThreads} ｜ **实际耗时**：${formatDuration(run.actualSeconds)}（预计 ${plan.estimateText || formatDuration(plan.estimateSeconds || 0)}）`)
  if (plan.loadgenRecommendation) {
    lines.push(`- **线程数/并发数**：${plan.maxThreads}（1 线程 = 1 个并发虚拟用户）｜ 压测机推荐范围 ${plan.loadgenRecommendation.min}–${plan.loadgenRecommendation.max}（建议起步 ${plan.loadgenRecommendation.start}）`)
  }
  lines.push(`- **报告**：\`${artifacts.reportFile}\``)
  if (artifacts.htmlIndexFile) lines.push(`- **JMeter HTML 报告**：\`${artifacts.htmlIndexFile}\``)
  else lines.push('- **JMeter HTML 报告**：未生成（当前 JMeter 版本不支持或生成失败），Markdown 报告不受影响')
  lines.push(`- **证据目录**：\`${artifacts.runDir}\``)
  lines.push('')
  lines.push('## 关键指标')
  lines.push('')
  lines.push('| 指标 | 数值 |')
  lines.push('| --- | --- |')
  lines.push(`| 总请求 / 失败 | ${m.samples} / ${m.failed} |`)
  lines.push(`| 吞吐量 | ${m.throughputRps} req/s |`)
  lines.push(`| 平均 / P95 / P99 | ${m.avgMs} / ${m.p95Ms} / ${m.p99Ms} ms |`)
  lines.push(`| 错误率 | ${m.errorRatePct}% |`)
  lines.push(`| 压测窗口 | ${summary.timeline?.spanSec ?? 0} 秒 |`)
  lines.push('')
  {
    const eb = summary.errorBreakdown || {}
    lines.push(`- **错误分类**：超时 ${eb.timeout?.count ?? 0}（${eb.timeout?.ratePct ?? 0}%）｜ 5xx ${eb.server5xx?.count ?? 0}（${eb.server5xx?.ratePct ?? 0}%）｜ 4xx ${eb.client4xx?.count ?? 0} ｜ 业务/断言 ${eb.business?.count ?? 0}（${eb.business?.ratePct ?? 0}%）｜ 网络 ${eb.network?.count ?? 0}`)
    if (summary.warmupSamples) lines.push(`- **预热**：${summary.warmupSamples} 条采样已排除`)
    lines.push('')
  }
  if (summary.stability) {
    const st = summary.stability
    const stIcon = st.verdict.kind === 'stable' ? '✅' : st.verdict.kind === 'degraded' ? '❌' : '⚠️'
    const pct = (v) => (v === null || v === undefined ? '—' : `${v >= 0 ? '+' : ''}${v}%`)
    lines.push(`- **稳定性判定**：${stIcon} ${st.verdict.label} —— ${st.verdict.note}`)
    if (st.early && st.late) {
      lines.push(`- **前/后段对比**：P95 ${st.early.p95Ms ?? '—'} → ${st.late.p95Ms ?? '—'} ms（${pct(st.drift.p95Pct)}）｜ 吞吐 ${st.early.throughputRps ?? '—'} → ${st.late.throughputRps ?? '—'} req/s（${pct(st.drift.throughputPct)}）｜ 错误率 ${st.early.errorRatePct ?? '—'}% → ${st.late.errorRatePct ?? '—'}%`)
    }
    lines.push('')
  }
  if (summary.capacity) {
    lines.push(`- **容量水位**：安全并发 ≤ ${summary.capacity.maxSafeThreads ?? '—'} 线程（吞吐 ${summary.capacity.maxSafeThroughputRps ?? '—'} req/s，P95 ${summary.capacity.maxSafeP95Ms ?? '—'} ms），建议 70–80% 水位约 ${summary.capacity.watermarkThreads ?? '—'} 线程`)
    lines.push('')
  }
  if (sla.configured) {
    lines.push('**SLA**：' + (sla.passed ? '全部达标' : `${sla.failedCount} 项未达标`) + ' —— ' + sla.checks.map((c) => `${c.name} ${c.actual}（${c.target}）${c.pass ? '✅' : '❌'}`).join('；'))
    lines.push('')
  }
  if (summary.labels?.length) {
    lines.push('## 接口与响应时间')
    lines.push('')
    lines.push('| 接口（标签） | 请求数 | 平均(ms) | P50(ms) | P95(ms) | P99(ms) | 错误率 |')
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |')
    for (const l of summary.labels) {
      lines.push(`| ${l.label} | ${l.samples} | ${l.avgMs} | ${l.p50Ms ?? '—'} | ${l.p95Ms} | ${l.p99Ms ?? '—'} | ${l.errorRatePct}% |`)
    }
    lines.push('')
  }
  if (summary.stages?.length > 1) {
    lines.push('## 分阶段')
    lines.push('')
    lines.push('| 阶段 | 并发 | 吞吐(req/s) | P95(ms) | 错误率 |')
    lines.push('| --- | ---: | ---: | ---: | ---: |')
    for (const s of summary.stages) lines.push(`| ${s.label} | ${s.threads ?? '—'} | ${s.throughputRps} | ${s.p95Ms} | ${s.errorRatePct}% |`)
    lines.push('')
  }
  if (summary.linearity?.length) {
    lines.push(`- **线性度**：${summary.linearity.map((l) => `阶段${l.stage} ×${l.threadRatio} 并发 → 效率 ${l.efficiencyPct ?? '—'}%`).join('；')}`)
    lines.push('')
  }
  if (summary.postChecks) {
    lines.push(summary.postChecks.ran
      ? `- **业务正确性核对（postChecks）**：${summary.postChecks.ok ? '全部通过' : `${(summary.postChecks.items || []).filter((i) => !i.pass).length} 项未通过`}`
      : `- **业务正确性核对（postChecks）**：未执行（${summary.postChecks.error || '数据库未配置'}）`)
    lines.push('')
  }
  if (suggestions.length) {
    lines.push('## 优化建议（前 3 条，完整见报告第八节）')
    lines.push('')
    suggestions.slice(0, 3).forEach((s, i) => {
      lines.push(`${i + 1}. **[${s.priority}] ${s.title}** —— 依据：${s.evidence}`)
      lines.push(`   - 建议：${s.advice}`)
    })
    lines.push('')
  }
  lines.push('完整报告（含硬件、错误分析、SLA、全部建议）已写入产品级 `_性能测试/报告` 目录；JTL/JMX/HTML Dashboard 在同产品 `_性能测试/数据` 下。')
  return lines.join('\n')
}
