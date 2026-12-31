/**
 * JTL（CSV）解析与性能指标统计：
 *   · 吞吐、成功率/错误率、平均/P50/P90/P95/P99/最大时延、发送/接收字节
 *   · 按阶段（[阶段N] 标签前缀）聚合，识别拐点
 *   · 错误码/错误消息 Top、失败样例
 *   · 时间桶趋势（吞吐/平均时延/错误），用于稳定性劣化判断
 *
 * 不依赖第三方库；逐行解析 CSV，避免一次性把所有原始行读入内存。
 */
import fs from 'node:fs'
import { round } from './util.js'

function forEachCsvRow(text, onRow) {
  let row = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        field += c
      }
    } else if (c === '"') {
      inQuotes = true
    } else if (c === ',') {
      row.push(field)
      field = ''
    } else if (c === '\n') {
      row.push(field)
      onRow(row)
      row = []
      field = ''
    } else if (c === '\r') {
      // 忽略 CR
    } else {
      field += c
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    onRow(row)
  }
}

export function percentile(sorted, p) {
  if (!sorted || sorted.length === 0) return 0
  const idx = Math.ceil((p / 100) * sorted.length) - 1
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))]
}

function avgOf(arr) {
  return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0
}

function stddevOf(arr, mean) {
  if (arr.length < 2) return 0
  let sum = 0
  for (const v of arr) sum += (v - mean) ** 2
  return Math.sqrt(sum / arr.length)
}

function stageInfo(label) {
  const m = /^\[阶段(\d+)\]\s*(.*)$/.exec(label)
  if (m) return { stage: Number(m[1]), shortLabel: m[2] }
  return { stage: 1, shortLabel: label }
}

/** 失败分类：超时 / 服务端 5xx / 客户端 4xx / 业务断言 / 网络 / 其他（分开统计）。 */
function classifyFailure(code, message, failureMessage = '') {
  const c = String(code || '').trim()
  const text = `${message || ''} ${failureMessage || ''}`
  if (/^5\d\d$/.test(c)) return 'server5xx'
  if (/^4\d\d$/.test(c)) return 'client4xx'
  if (/timeout|timed out|ConnectTimeout|SocketTimeout|Read timed out|connect timed out/i.test(`${c} ${text}`)) return 'timeout'
  if (/^2\d\d$/.test(c)) return 'business'
  if (/Non HTTP|Connection refused|UnknownHost|NoRouteToHost|ConnectException|SSLHandshake|java\.net\./i.test(`${c} ${text}`)) return 'network'
  return 'other'
}

function emptyErrorCats() {
  return { timeout: 0, server5xx: 0, client4xx: 0, business: 0, network: 0, other: 0 }
}

function newBucket() {
  return { count: 0, fail: 0, sum: 0, hist: new Map() }
}

function percentileFromHist(hist, p) {
  if (!hist || hist.size === 0) return null
  const keys = [...hist.keys()].sort((a, b) => a - b)
  let total = 0
  for (const c of hist.values()) total += c
  if (total === 0) return null
  const idx = Math.max(0, Math.ceil((p / 100) * total) - 1)
  let cum = 0
  for (const k of keys) {
    cum += hist.get(k) || 0
    if (cum > idx) return k
  }
  return keys[keys.length - 1]
}

function histMin(hist) {
  let min = null
  for (const k of hist.keys()) if (min === null || k < min) min = k
  return min
}

function histMax(hist) {
  let max = null
  for (const k of hist.keys()) if (max === null || k > max) max = k
  return max
}

function mergeHist(target, source) {
  for (const [k, c] of source) target.set(k, (target.get(k) || 0) + (c || 0))
}

/** 稳定性时间窗长度：默认按总时长选择，使窗口数不超过 40（30 分钟→60s、1 小时→120s）。 */
function pickStabilityWindowSec(spanSec, requested) {
  const span = Math.max(1, Number(spanSec) || 1)
  if (Number.isFinite(Number(requested)) && Number(requested) >= 1) {
    return Math.min(Math.round(Number(requested)), Math.max(1, Math.ceil(span)))
  }
  const candidates = [1, 2, 5, 10, 15, 20, 30, 60, 120, 180, 300, 600, 900, 1800, 3600]
  for (const c of candidates) if (span / c <= 40) return c
  return candidates[candidates.length - 1]
}

function aggregateStabilityWindows(list) {
  let count = 0
  let fail = 0
  let sum = 0
  let dur = 0
  const hist = new Map()
  for (const w of list) {
    count += w.count
    fail += w.fail
    sum += w.sum
    dur += (w.endSec - w.startSec)
    mergeHist(hist, w.hist)
  }
  return {
    samples: count,
    failed: fail,
    errorRatePct: count ? round((fail / count) * 100, 3) : 0,
    throughputRps: dur > 0 ? round(count / dur, 2) : 0,
    avgMs: count ? round(sum / count, 1) : null,
    p95Ms: count ? round(percentileFromHist(hist, 95), 1) : null,
    p99Ms: count ? round(percentileFromHist(hist, 99), 1) : null,
    maxMs: count ? round(histMax(hist), 1) : null,
  }
}

function pctChangeOf(base, current) {
  const b = Number(base)
  const c = Number(current)
  if (!Number.isFinite(b) || !Number.isFinite(c) || b <= 0) return null
  return round(((c - b) / b) * 100, 1)
}

/**
 * 稳定性分析（soak）：把整个压测窗口切成若干时间窗，比较前/后各 20% 窗口的
 * 平均时延、P95/P99、吞吐与错误率，识别后段劣化；并检查每个时间窗是否超出 SLA。
 */
function computeStability({ secBuckets, spanSec, plan, firstTs, metrics }) {
  const cfg = plan.stability && typeof plan.stability === 'object' ? plan.stability : {}
  const sla = plan.sla && typeof plan.sla === 'object' ? plan.sla : null
  const windowSec = pickStabilityWindowSec(spanSec, cfg.windowSec)
  const windowCount = Math.max(1, Math.ceil(spanSec / windowSec))
  const wins = Array.from({ length: windowCount }, (_, i) => ({
    index: i + 1,
    startSec: i * windowSec,
    endSec: Math.min(spanSec, (i + 1) * windowSec),
    count: 0,
    fail: 0,
    sum: 0,
    hist: new Map(),
  }))
  for (const [sec, b] of secBuckets) {
    const idx = Math.min(windowCount - 1, Math.max(0, Math.floor(sec / windowSec)))
    const w = wins[idx]
    w.count += b.count
    w.fail += b.fail
    w.sum += b.sum
    mergeHist(w.hist, b.hist)
  }
  const windows = wins.map((w) => {
    const dur = Math.max(0.001, w.endSec - w.startSec)
    return {
      index: w.index,
      startSec: round(w.startSec, 1),
      endSec: round(w.endSec, 1),
      startTime: new Date(firstTs + w.startSec * 1000).toLocaleTimeString('zh-CN', { hour12: false }),
      samples: w.count,
      failed: w.fail,
      errorRatePct: w.count ? round((w.fail / w.count) * 100, 3) : 0,
      throughputRps: round(w.count / dur, 2),
      avgMs: w.count ? round(w.sum / w.count, 1) : 0,
      p95Ms: w.count ? round(percentileFromHist(w.hist, 95), 1) : 0,
      p99Ms: w.count ? round(percentileFromHist(w.hist, 99), 1) : 0,
      maxMs: w.count ? round(histMax(w.hist), 1) : 0,
    }
  })

  const nonEmptyCount = windows.filter((w) => w.samples > 0).length
  const k = Math.max(1, Math.floor(windows.length * 0.2))
  const early = aggregateStabilityWindows(wins.slice(0, k))
  const late = aggregateStabilityWindows(wins.slice(-k))
  const drift = {
    avgPct: pctChangeOf(early.avgMs, late.avgMs),
    p95Pct: pctChangeOf(early.p95Ms, late.p95Ms),
    p99Pct: pctChangeOf(early.p99Ms, late.p99Ms),
    throughputPct: pctChangeOf(early.throughputRps, late.throughputRps),
    errorRateDeltaPct: round((Number(late.errorRatePct) || 0) - (Number(early.errorRatePct) || 0), 3),
  }
  const numOrDefault = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d)
  const errorBudget = Number.isFinite(Number(cfg.maxErrorRatePct))
    ? Number(cfg.maxErrorRatePct)
    : (sla && Number.isFinite(Number(sla.errorRatePct)) ? Number(sla.errorRatePct) : null)
  const thresholds = {
    maxLatencyDriftPct: numOrDefault(cfg.maxLatencyDriftPct, 50),
    maxThroughputDropPct: numOrDefault(cfg.maxThroughputDropPct, 20),
    maxErrorRateIncreasePct: numOrDefault(cfg.maxErrorRateIncreasePct, 1),
    maxErrorRatePct: errorBudget,
  }

  // 每个时间窗是否超出 SLA（P95/P99/平均/错误率/最低吞吐）
  const sloViolationWindows = []
  if (sla) {
    for (const w of windows) {
      const v = []
      if (w.samples > 0) {
        if (Number(sla.p95Ms) > 0 && w.p95Ms > Number(sla.p95Ms)) v.push(`P95 ${w.p95Ms}ms > ${sla.p95Ms}ms`)
        if (Number(sla.p99Ms) > 0 && w.p99Ms > Number(sla.p99Ms)) v.push(`P99 ${w.p99Ms}ms > ${sla.p99Ms}ms`)
        if (Number(sla.avgMs) > 0 && w.avgMs > Number(sla.avgMs)) v.push(`平均 ${w.avgMs}ms > ${sla.avgMs}ms`)
        if (Number.isFinite(Number(sla.errorRatePct)) && Number(sla.errorRatePct) >= 0 && w.errorRatePct > Number(sla.errorRatePct)) v.push(`错误率 ${w.errorRatePct}% > ${sla.errorRatePct}%`)
      }
      if (Number(sla.minRps) > 0 && w.throughputRps < Number(sla.minRps)) v.push(`吞吐 ${w.throughputRps} req/s < ${sla.minRps} req/s`)
      if (v.length) sloViolationWindows.push({ index: w.index, startSec: w.startSec, startTime: w.startTime, details: v })
    }
  }

  const issues = []
  if (metrics.failed > 0) {
    if (errorBudget === null) {
      issues.push({ severity: 'high', code: 'errors', title: '稳定性压测期间出现失败请求', detail: `失败 ${metrics.failed} 次（错误率 ${metrics.errorRatePct}%）` })
    } else if (metrics.errorRatePct > errorBudget) {
      issues.push({ severity: 'high', code: 'errors', title: '请求错误率超过容忍阈值', detail: `失败 ${metrics.failed} 次，总错误率 ${metrics.errorRatePct}% > 容忍 ${errorBudget}%` })
    }
  }
  if (sloViolationWindows.length > 0) {
    const first = sloViolationWindows[0]
    issues.push({
      severity: 'high', code: 'slo_window',
      title: `有 ${sloViolationWindows.length} 个时间窗超出 SLA`,
      detail: `例如窗口 #${first.index}（${first.startTime} 起）：${first.details.join('，')}`,
    })
  }
  if (early.samples > 0 && late.samples > 0) {
    const lat = []
    if (drift.p95Pct !== null && drift.p95Pct > thresholds.maxLatencyDriftPct) {
      lat.push(`P95 ${early.p95Ms} → ${late.p95Ms} ms（${drift.p95Pct >= 0 ? '+' : ''}${drift.p95Pct}%）`)
    }
    if (drift.avgPct !== null && drift.avgPct > thresholds.maxLatencyDriftPct) {
      lat.push(`平均 ${early.avgMs} → ${late.avgMs} ms（${drift.avgPct >= 0 ? '+' : ''}${drift.avgPct}%）`)
    }
    if (lat.length) {
      issues.push({ severity: 'high', code: 'latency_drift', title: '后段时延相对前段上升，疑似性能劣化', detail: `${lat.join('；')}；阈值 +${thresholds.maxLatencyDriftPct}%` })
    }
    if (drift.throughputPct !== null && drift.throughputPct < -thresholds.maxThroughputDropPct) {
      issues.push({ severity: 'high', code: 'throughput_drop', title: '后段吞吐相对前段下降', detail: `吞吐 ${early.throughputRps} → ${late.throughputRps} req/s（${drift.throughputPct}%）；阈值 -${thresholds.maxThroughputDropPct}%` })
    }
    if (drift.errorRateDeltaPct > thresholds.maxErrorRateIncreasePct) {
      issues.push({ severity: 'high', code: 'error_increase', title: '后段错误率相对前段上升', detail: `错误率 ${early.errorRatePct}% → ${late.errorRatePct}%（+${drift.errorRateDeltaPct} 个百分点）；阈值 +${thresholds.maxErrorRateIncreasePct}pp` })
    }
  } else if (early.samples > 0 && late.samples === 0) {
    issues.push({ severity: 'high', code: 'no_late_samples', title: '后段没有任何采样（请求可能中断）', detail: `最后 ${k} 个时间窗（共 ${late.samples} 条样本）无请求` })
  }

  const highIssues = issues.filter((i) => i.severity === 'high')
  const fmtPct = (v) => (v === null || v === undefined ? '—' : `${v >= 0 ? '+' : ''}${v}%`)
  let verdict
  if (windows.length < 4 || nonEmptyCount < 4) {
    verdict = {
      kind: 'insufficient', label: '样本不足',
      note: `有效时间窗 ${nonEmptyCount}/${windows.length} 个（每窗 ${windowSec} 秒），不足以可靠判断稳定性；建议至少 30 分钟（或调小 \`stability.windowSec\`）`,
    }
  } else if (highIssues.length > 0) {
    verdict = {
      kind: 'degraded', label: '不稳定',
      note: `${highIssues.length} 项稳定性检查未通过：${highIssues.map((i) => i.title).join('；')}`,
    }
  } else {
    verdict = {
      kind: 'stable', label: '稳定',
      note: `前/后各 ${k} 个时间窗对比：P95 变化 ${fmtPct(drift.p95Pct)}，吞吐变化 ${fmtPct(drift.throughputPct)}，错误率变化 ${drift.errorRateDeltaPct >= 0 ? '+' : ''}${drift.errorRateDeltaPct} 个百分点；未超过阈值，且无超 SLO/失败请求`,
    }
  }

  return {
    applicable: true,
    windowSec,
    windowCount: windows.length,
    earlyWindowCount: k,
    windows,
    early,
    late,
    drift,
    thresholds,
    sloViolationCount: sloViolationWindows.length,
    sloViolationWindows: sloViolationWindows.slice(0, 30),
    issues,
    verdict,
  }
}

/**
 * 解析 JTL 并生成汇总。
 * @param {string} jtlFile JTL CSV 路径
 * @param {{stages?: Array, sla?: object}} plan
 */
export function analyzeJtl(jtlFile, plan = {}) {
  const text = fs.readFileSync(jtlFile, 'utf8')
  const rowsIter = []
  // 只为表头保留第一行，其余逐行回调
  let header = null
  let idx = {}
  let firstTs = null
  let lastEndTs = null
  const elapsedAll = []
  const stageMap = new Map()
  const labelMap = new Map()
  const errMap = new Map()
  const errSamples = []
  const secBuckets = new Map()
  let total = 0
  let success = 0
  let fail = 0
  let totalBytes = 0
  let totalSentBytes = 0
  let sumLatency = 0
  let sumConnect = 0
  let countLatency = 0
  let countConnect = 0
  let warmupSamples = 0
  const errorCats = emptyErrorCats()

  forEachCsvRow(text, (row) => {
    if (!header) {
      header = row.map((h) => h.trim())
      header.forEach((h, i) => { idx[h] = i })
      for (const need of ['timeStamp', 'elapsed', 'label', 'responseCode', 'success']) {
        if (!(need in idx)) {
          throw new Error(`JTL 缺少字段 ${need}（实际表头：${header.join(', ')}）`)
        }
      }
      return
    }
    if (row.length === 1 && row[0] === '') return
    const cell = (name) => {
      const i = idx[name]
      return i === undefined ? '' : (row[i] ?? '')
    }
    const ts = Number(cell('timeStamp'))
    const elapsed = Number(cell('elapsed'))
    if (!Number.isFinite(ts) || !Number.isFinite(elapsed)) return
    const label = cell('label')
    const code = String(cell('responseCode') || '')
    const message = String(cell('responseMessage') || '')
    const successCell = String(cell('success') || '').trim().toLowerCase()
    const ok = successCell === 'true' || successCell === '1'
    const bytes = Number(cell('bytes')) || 0
    const sentBytes = Number(cell('sentBytes')) || 0
    const latency = Number(cell('Latency'))
    const connect = Number(cell('Connect'))
    const { stage, shortLabel } = stageInfo(label)
    // 预热阶段的采样不参与正式统计（避免冷启动污染基线/报告）
    if (String(label).startsWith('[预热]')) {
      warmupSamples += 1
      return
    }

    total += 1
    if (ok) success += 1
    else fail += 1
    elapsedAll.push(elapsed)
    totalBytes += bytes
    totalSentBytes += sentBytes
    if (Number.isFinite(latency) && latency > 0) { sumLatency += latency; countLatency += 1 }
    if (Number.isFinite(connect) && connect > 0) { sumConnect += connect; countConnect += 1 }
    if (firstTs === null || ts < firstTs) firstTs = ts
    const endTs = ts + elapsed
    if (lastEndTs === null || endTs > lastEndTs) lastEndTs = endTs

    let st = stageMap.get(stage)
    if (!st) {
      st = { stage, count: 0, fail: 0, elapsed: [], firstTs: ts, lastEndTs: endTs }
      stageMap.set(stage, st)
    }
    st.count += 1
    if (!ok) st.fail += 1
    st.elapsed.push(elapsed)
    if (ts < st.firstTs) st.firstTs = ts
    if (endTs > st.lastEndTs) st.lastEndTs = endTs

    let lb = labelMap.get(shortLabel)
    if (!lb) {
      lb = { label: shortLabel, count: 0, fail: 0, sum: 0, elapsed: [] }
      labelMap.set(shortLabel, lb)
    }
    lb.count += 1
    if (!ok) lb.fail += 1
    lb.sum += elapsed
    lb.elapsed.push(elapsed)

    if (!ok) {
      const key = `${code} ${message}`.trim() || 'unknown'
      errMap.set(key, (errMap.get(key) || 0) + 1)
      const cat = classifyFailure(code, message, String(cell('failureMessage') || ''))
      errorCats[cat] += 1
      if (errSamples.length < 8) {
        errSamples.push({
          time: new Date(ts).toLocaleString('zh-CN', { hour12: false }),
          label: shortLabel,
          code,
          message,
          failureMessage: String(cell('failureMessage') || '').slice(0, 240),
          url: String(cell('URL') || '').slice(0, 300),
        })
      }
    }

    if (firstTs !== null) {
      const sec = Math.floor((ts - firstTs) / 1000)
      let b = secBuckets.get(sec)
      if (!b) { b = newBucket(); secBuckets.set(sec, b) }
      b.count += 1
      b.sum += elapsed
      if (!ok) b.fail += 1
      b.hist.set(elapsed, (b.hist.get(elapsed) || 0) + 1)
    }
  })

  if (total === 0) {
    return {
      empty: true,
      generatedAt: new Date().toISOString(),
      timeline: { firstTs: null, lastTs: null, spanSec: 0 },
      metrics: {
        samples: 0, success: 0, failed: 0, errorRatePct: 0, spanSec: 0, throughputRps: 0,
        avgMs: 0, minMs: 0, maxMs: 0, p50Ms: 0, p90Ms: 0, p95Ms: 0, p99Ms: 0, stddevMs: 0,
        avgLatencyMs: 0, avgConnectMs: 0, totalBytes: 0, recvKBps: 0, sentKBps: 0,
      },
      stages: [],
      labels: [],
      errors: { byCode: [], samples: [] },
      errorBreakdown: buildErrorBreakdown(errorCats, 0),
      warmupSamples,
      buckets: [],
      bucketSizeSec: 5,
      trend: null,
      stability: null,
    }
  }

  const spanSec = Math.max(0.001, (lastEndTs - firstTs) / 1000)
  const sorted = [...elapsedAll].sort((a, b) => a - b)
  const avg = avgOf(elapsedAll)
  const metrics = {
    samples: total,
    success,
    failed: fail,
    errorRatePct: round((fail / total) * 100, 3),
    spanSec: round(spanSec, 2),
    throughputRps: round(total / spanSec, 2),
    avgMs: round(avg, 1),
    minMs: round(sorted[0] || 0, 1),
    maxMs: round(sorted[sorted.length - 1] || 0, 1),
    p50Ms: round(percentile(sorted, 50), 1),
    p90Ms: round(percentile(sorted, 90), 1),
    p95Ms: round(percentile(sorted, 95), 1),
    p99Ms: round(percentile(sorted, 99), 1),
    stddevMs: round(stddevOf(elapsedAll, avg), 1),
    avgLatencyMs: countLatency ? round(sumLatency / countLatency, 1) : 0,
    avgConnectMs: countConnect ? round(sumConnect / countConnect, 1) : 0,
    totalBytes,
    recvKBps: round(totalBytes / 1024 / spanSec, 1),
    sentKBps: round(totalSentBytes / 1024 / spanSec, 1),
  }

  const plannedStages = Array.isArray(plan.stages) && plan.stages.length ? plan.stages : []
  const stageNumbers = [...new Set([...stageMap.keys(), ...plannedStages.map((_s, i) => i + 1)])].sort((a, b) => a - b)
  const stages = stageNumbers.map((no) => {
    const s = stageMap.get(no)
    const planStage = plannedStages[no - 1] || {}
    if (!s || s.count === 0) {
      return {
        index: no, label: `阶段${no}`, threads: planStage.threads ?? null, plannedDurationSec: planStage.durationSec ?? null,
        actualDurationSec: 0, samples: 0, failed: 0, errorRatePct: 0, throughputRps: 0,
        avgMs: 0, p95Ms: 0, p99Ms: 0, maxMs: 0,
      }
    }
    const sortedStage = [...s.elapsed].sort((a, b) => a - b)
    const dur = Math.max(0.001, (s.lastEndTs - s.firstTs) / 1000)
    return {
      index: no,
      label: `阶段${no}`,
      threads: planStage.threads ?? null,
      plannedDurationSec: planStage.durationSec ?? null,
      actualDurationSec: round(dur, 1),
      samples: s.count,
      failed: s.fail,
      errorRatePct: round((s.fail / s.count) * 100, 2),
      throughputRps: round(s.count / dur, 2),
      avgMs: round(avgOf(s.elapsed), 1),
      p95Ms: round(percentile(sortedStage, 95), 1),
      p99Ms: round(percentile(sortedStage, 99), 1),
      maxMs: round(sortedStage[sortedStage.length - 1] || 0, 1),
    }
  })

  const labels = [...labelMap.values()].map((l) => {
    const sortedLabel = [...l.elapsed].sort((a, b) => a - b)
    return {
      label: l.label,
      samples: l.count,
      failed: l.fail,
      errorRatePct: round((l.fail / l.count) * 100, 2),
      throughputRps: round(l.count / spanSec, 2),
      avgMs: round(l.sum / l.count, 1),
      minMs: round(sortedLabel[0] || 0, 1),
      maxMs: round(sortedLabel[sortedLabel.length - 1] || 0, 1),
      p50Ms: round(percentile(sortedLabel, 50), 1),
      p95Ms: round(percentile(sortedLabel, 95), 1),
      p99Ms: round(percentile(sortedLabel, 99), 1),
    }
  }).sort((a, b) => b.samples - a.samples).slice(0, 30)

  // 1 秒桶 → 合并成展示桶（5s / 10s / 30s）
  const bucketSizeSec = spanSec <= 120 ? 5 : spanSec <= 600 ? 10 : 30
  const merged = new Map()
  for (const [sec, b] of secBuckets) {
    const g = Math.floor(sec / bucketSizeSec)
    let m = merged.get(g)
    if (!m) { m = newBucket(); merged.set(g, m) }
    m.count += b.count
    m.fail += b.fail
    m.sum += b.sum
    mergeHist(m.hist, b.hist)
  }
  const buckets = [...merged.entries()].sort((a, b) => a[0] - b[0]).map(([g, b]) => {
    const windowStart = g * bucketSizeSec
    const windowSec = Math.max(0.1, Math.min(bucketSizeSec, spanSec - windowStart))
    return {
      tSec: windowStart,
      requests: b.count,
      failed: b.fail,
      throughputRps: round(b.count / windowSec, 2),
      avgMs: b.count ? round(b.sum / b.count, 1) : 0,
      errorRatePct: b.count ? round((b.fail / b.count) * 100, 3) : 0,
      p95Ms: b.count ? round(percentileFromHist(b.hist, 95), 1) : 0,
      p99Ms: b.count ? round(percentileFromHist(b.hist, 99), 1) : 0,
    }
  })

  // 前后段对比（稳定性趋势）：按请求数取前 20% 与后 20% 的时间桶
  let trend = null
  const nonEmpty = buckets.filter((b) => b.requests > 0)
  if (nonEmpty.length >= 4) {
    const k = Math.max(1, Math.floor(nonEmpty.length * 0.2))
    const early = nonEmpty.slice(0, k)
    const late = nonEmpty.slice(-k)
    const weighted = (arr) => {
      const n = arr.reduce((s, b) => s + b.requests, 0)
      const avg = n ? arr.reduce((s, b) => s + b.avgMs * b.requests, 0) / n : 0
      return { avg, n }
    }
    const e = weighted(early)
    const l = weighted(late)
    trend = {
      earlyAvgMs: round(e.avg, 1),
      lateAvgMs: round(l.avg, 1),
      ratio: e.avg > 0 ? round(l.avg / e.avg, 2) : 1,
      earlyRequests: e.n,
      lateRequests: l.n,
    }
  }

  const byCode = [...errMap.entries()].map(([key, count]) => {
    const [code, ...rest] = key.split(' ')
    return { code, message: rest.join(' '), count }
  }).sort((a, b) => b.count - a.count).slice(0, 20)

  const errorBreakdown = buildErrorBreakdown(errorCats, total)
  const stability = plan.scenario === 'soak'
    ? computeStability({ secBuckets, spanSec, plan, firstTs, metrics })
    : null

  return {
    empty: false,
    generatedAt: new Date().toISOString(),
    source: { jtl: jtlFile, sizeBytes: Buffer.byteLength(text) },
    timeline: {
      firstTs,
      lastTs: lastEndTs,
      spanSec: round(spanSec, 2),
      startTime: new Date(firstTs).toLocaleString('zh-CN', { hour12: false }),
      endTime: new Date(lastEndTs).toLocaleString('zh-CN', { hour12: false }),
    },
    metrics,
    stages,
    labels,
    errors: { byCode, samples: errSamples },
    errorBreakdown,
    warmupSamples,
    buckets,
    bucketSizeSec,
    trend,
    stability,
  }
}

function buildErrorBreakdown(cats, total) {
  const out = {}
  for (const [k, count] of Object.entries(cats)) {
    out[k] = { count, ratePct: total > 0 ? round((count / total) * 100, 3) : 0 }
  }
  return out
}
