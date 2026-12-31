/**
 * 性能测试核心编排（工具与 CLI 共用）：
 *   perf_plan   —— 前置条件收集 / 环境体检 / 生成计划 / 预计耗时
 *   perf_run    —— 按计划执行 JMeter，生成报告、HTML Dashboard、优化建议并归档
 *   perf_status —— 查看产品级 _性能测试 目录、环境与历史测试
 *
 * 产品级落点（全部以当前产品目录为根）：
 *   <产品>/_性能测试/
 *     README.md                目录说明 + 历史测试记录
 *     环境与账密.md             环境入口 + 账密（明文只在这里）
 *     硬件信息.md               最近一次压测机硬件/软件快照
 *     性能测试登记.json         机器可读登记（环境不含密码、历史运行索引）
 *     环境配置/<env>.json       环境非敏感配置（凭据字段掩码）
 *     计划/<planId>.json        本次计划（不含密码/Token）
 *     报告/<runId>-性能测试报告.md
 *     数据/<runId>/             plan.json / test-plan.jmx / result.jtl / jmeter.log
 *                              / html/index.html / summary.json / hardware.json
 *                              / loadgen-samples.json / run.json
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import {
  clone, ensureDir, formatDuration, formatNumber, humanTime, isDir, isFile, isSensitiveHeader,
  normalizeHeaders, readJson, readText, round, safeSegment, stamp, writeJson, tailOf,
} from './util.js'
import {
  collectHardware, isSameHost, renderHardwareMd, ResourceSampler, recommendLoadgenThreads,
} from './hardware.js'
import {
  doctor, buildJmx, runJmeter, generateHtmlReport, parseTargetUrl, writePropertiesFile, runJmeterGui,
  sourceLabel, supportsDashboard,
} from './jmeter.js'
import { analyzeJtl } from './stats.js'
import {
  scenarioLabel, evaluateSla, deriveVerdict, generateSuggestions, renderReport, renderRunSummaryText,
} from './report.js'
import {
  dbDriverStatus, dbConfigOf, isDbConfigured, evaluateDataChecks, runDataPrepSql, runPostChecks,
} from './db.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
let PLUGIN_VERSION = '0.1.0'
try {
  PLUGIN_VERSION = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')).version || PLUGIN_VERSION
} catch {
  /* 忽略 */
}

export const SCENARIO_DEFAULTS = {
  benchmark: { label: '基准测试', threads: 1, durationSec: 30 },
  concurrency: { label: '并发测试', threads: 10, durationSec: 30 },
  load: { label: '负载测试', threads: 50, durationSec: 120 },
  stress: { label: '压力测试', threads: 100, durationSec: 150 },
  soak: { label: '稳定性测试', threads: 10, durationSec: 300 },
  spike: { label: '尖峰/浪涌测试', threads: 50, durationSec: 60 },
  capacity: { label: '容量测试', threads: 100, durationSec: 150 },
  scalability: { label: '可扩展性/配置测试', threads: 50, durationSec: 90 },
}

const MAX_TOTAL_DURATION_SEC = 3600
const MAX_SOAK_DURATION_SEC = 7 * 24 * 3600
const ENV_START = '<!-- perf-env-json:start -->'
const ENV_END = '<!-- perf-env-json:end -->'

// ---------------------------------------------------------------------------
// 根 / 产品 / 路径
// ---------------------------------------------------------------------------

/** 会话工作目录（多路兜底）。 */
export function cwdOf(exec) {
  const agent = exec?.agent
  return path.resolve(
    agent?.session?.header?.cwd
    ?? agent?.session?.cwd
    ?? agent?.cwd
    ?? process.env.DSH_WORKSPACE
    ?? process.cwd(),
  )
}

export function resolveRoot(args, exec) {
  const raw = args?.root
  return typeof raw === 'string' && raw.trim() !== '' ? path.resolve(raw.trim()) : cwdOf(exec)
}

const RESERVED_DIRS = new Set(['skills', 'tools', 'data', 'temps', '_templates', '_plugin', '_archive'])

export function listProducts(root) {
  if (!isDir(root)) return []
  const out = []
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith('_') || entry.name.startsWith('.') || RESERVED_DIRS.has(entry.name)) continue
    const dir = path.join(root, entry.name)
    if (isDir(path.join(dir, '_框架配置')) || isDir(path.join(dir, '_性能测试'))) out.push(entry.name)
  }
  return out.sort()
}

export function resolveProduct(root, productArg) {
  const products = listProducts(root)
  const name = typeof productArg === 'string' && productArg.trim() !== '' ? productArg.trim() : ''
  if (name) {
    if (/[\\/]|\.\./.test(name) || name.startsWith('_') || name.startsWith('.')) {
      throw new Error(`product 不合法：${name}`)
    }
    const dir = path.join(root, name)
    if (!isDir(dir)) {
      throw new Error(`产品目录不存在：${dir}。可选产品：${products.join('、') || '（无）'}`)
    }
    return name
  }
  if (products.length === 1) return products[0]
  if (products.length === 0) {
    throw new Error(`在 ${root} 下没有找到产品目录（需要 <产品>/_框架配置 或 <产品>/_性能测试）。请先在测试框架里初始化产品，再运行性能测试。`)
  }
  throw new Error(`当前框架下有多个产品，请用 product 指定：${products.join('、')}`)
}

export function perfPaths(root, product) {
  const productDir = path.join(root, product)
  const perfDir = path.join(productDir, '_性能测试')
  return {
    root, product, productDir, perfDir,
    reportDir: path.join(perfDir, '报告'),
    dataDir: path.join(perfDir, '数据'),
    envDir: path.join(perfDir, '环境配置'),
    planDir: path.join(perfDir, '计划'),
    scriptDir: path.join(perfDir, '脚本'),
    baselineDir: path.join(perfDir, '基线'),
    baselineHistoryDir: path.join(perfDir, '基线', '历史'),
    dataPrepDir: path.join(perfDir, '数据准备'),
    inventoryDir: path.join(perfDir, '接口清单'),
    batchDir: path.join(perfDir, '接口清单', '批次'),
    envMd: path.join(perfDir, '环境与账密.md'),
    hardwareMd: path.join(perfDir, '硬件信息.md'),
    registryFile: path.join(perfDir, '性能测试登记.json'),
    readme: path.join(perfDir, 'README.md'),
  }
}

function ensureSkeleton(paths) {
  for (const dir of [paths.perfDir, paths.reportDir, paths.dataDir, paths.envDir, paths.planDir, paths.scriptDir, paths.baselineDir, paths.baselineHistoryDir, paths.dataPrepDir, paths.inventoryDir, paths.batchDir]) ensureDir(dir)
  if (!isFile(paths.readme)) updateReadme(paths, null)
  if (!isFile(paths.envMd)) saveEnvStore(paths, {})
  if (!isFile(paths.registryFile)) saveRegistry(paths, loadRegistry(paths))
  if (!isFile(path.join(paths.scriptDir, 'README.md'))) updateScriptReadme(paths)
}

// ---------------------------------------------------------------------------
// 登记文件 / 环境与账密
// ---------------------------------------------------------------------------

function emptyRegistry(product) {
  return {
    schema: 'dsh-perf-test-registry/1',
    product,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    environments: [],
    runs: [],
    plans: [],
  }
}

export function loadRegistry(paths) {
  const reg = readJson(paths.registryFile, null)
  if (reg && typeof reg === 'object') {
    reg.environments = Array.isArray(reg.environments) ? reg.environments : []
    reg.runs = Array.isArray(reg.runs) ? reg.runs : []
    reg.plans = Array.isArray(reg.plans) ? reg.plans : []
    reg.product = reg.product || paths.product
    return reg
  }
  return emptyRegistry(paths.product)
}

export function saveRegistry(paths, registry) {
  registry.updatedAt = new Date().toISOString()
  writeJson(paths.registryFile, registry)
}

export function loadEnvStore(paths) {
  const md = readText(paths.envMd, '')
  const start = md.indexOf(ENV_START)
  const end = md.indexOf(ENV_END)
  if (start < 0 || end < 0 || end <= start) return {}
  let body = md.slice(start + ENV_START.length, end).trim()
  body = body.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim()
  try {
    const obj = JSON.parse(body)
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {}
  } catch {
    return {}
  }
}

export function saveEnvStore(paths, store) {
  ensureDir(paths.perfDir)
  const names = Object.keys(store).sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const lines = []
  lines.push(`# 性能测试 · 环境与账密（${paths.product}）`, '')
  lines.push('> 由 `dsh-perf-test-framework` 维护。**明文账号、口令、Token、Cookie 只写在本文件**；')
  lines.push('> `性能测试登记.json`、`环境配置/*.json`、`计划/*.json` 与 `.jmx` 只存掩码或引用，不含明文凭据。')
  lines.push('> ⚠️ 本文件含敏感信息，请勿提交到代码仓库或外传。', '')
  lines.push('## 环境清单', '')
  lines.push('| 环境 | 目标 URL | 账号 | 认证方式 | 凭据 | 备注 |')
  lines.push('| --- | --- | --- | --- | --- | --- |')
  for (const name of names) {
    const e = store[name] || {}
    const hasSecret = e.password || e.token || (e.headers && Object.keys(e.headers).some(isSensitiveHeader))
    lines.push(`| ${name} | ${e.url || '—'} | ${e.account || '—'} | ${e.authType || 'none'} | ${hasSecret ? '已提供（见下方结构化数据）' : '未提供'} | ${(e.note || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')} |`)
  }
  if (!names.length) lines.push('| （暂无） | — | — | — | — | — |')
  lines.push('', '## 结构化数据（插件读写用，请保留首尾标记）', '')
  lines.push(ENV_START)
  lines.push('```json')
  lines.push(JSON.stringify(store, null, 2))
  lines.push('```')
  lines.push(ENV_END, '')
  fs.writeFileSync(paths.envMd, lines.join('\n'), 'utf8')
}

function writeEnvConfigJson(paths, env) {
  const headers = {}
  for (const [k, v] of Object.entries(env.headers || {})) headers[k] = isSensitiveHeader(k) ? '***（见 ../环境与账密.md）' : v
  const cfg = {
    schema: 'dsh-perf-env/1',
    name: env.name,
    url: env.url || '',
    account: env.account || '',
    authType: env.authType || 'none',
    headers,
    hasPassword: Boolean(env.password),
    hasToken: Boolean(env.token),
    dbHost: env.dbHost || '',
    dbPort: env.dbPort || '',
    dbName: env.dbName || '',
    dbSchema: env.dbSchema || '',
    dbUser: env.dbUser || '',
    hasDbPassword: Boolean(env.dbPassword),
    note: env.note || '',
    updatedAt: env.updatedAt || new Date().toISOString(),
    passwordStored: '../环境与账密.md（明文，勿外传）',
  }
  writeJson(path.join(paths.envDir, `${safeSegment(env.name, 'env')}.json`), cfg)
}

function normalizeAuth(value) {
  const v = String(value ?? '').trim().toLowerCase()
  if (!v || v === 'none' || v === '无' || v === 'no' || v === 'noauth') return 'none'
  if (v === 'bearer' || v === 'token' || v === 'jwt' || v === 'oauth2') return 'bearer'
  if (v === 'basic' || v === 'basicauth' || v === '账号密码') return 'basic'
  throw new Error(`不支持的 authType：${value}（可选 none / bearer / basic）`)
}

function findRegisteredEnv(registry, envName) {
  if (!registry || !Array.isArray(registry.environments)) return null
  const list = registry.environments
  return list.find((e) => e && e.name === envName)
    || list.find((e) => e && (String(e.name).includes(envName) || envName.includes(String(e.name))))
    || null
}

export function resolveEnvContext(args, registry, store) {
  const envName = String(args.env || args.envName || '主环境').trim() || '主环境'
  const regEnv = findRegisteredEnv(registry, envName) || null
  const stored = store[envName] ? clone(store[envName]) : {}
  const argHeaders = normalizeHeaders(args.headers)
  const mergedHeaders = { ...(stored.headers || {}), ...argHeaders }
  let authType
  if (args.authType !== undefined && args.authType !== null && args.authType !== '') {
    authType = normalizeAuth(args.authType)
  } else if (args.token) {
    authType = 'bearer'
  } else if (args.password) {
    authType = 'basic'
  } else {
    authType = normalizeAuth(stored.authType || 'none')
  }
  const env = {
    name: envName,
    // 环境入口优先用 baseUrl / 已登记的环境 URL；单个压测目标的完整 URL 存在计划 steps 里，
    // 避免同一环境下不同接口的测试把“环境入口”覆盖成最后一个接口地址。
    url: args.baseUrl || stored.url || regEnv?.url || args.url || '',
    account: args.account ?? stored.account ?? (regEnv?.account && !/[、/]/.test(regEnv.account) ? regEnv.account : '') ?? '',
    password: args.password ?? stored.password ?? '',
    token: args.token ?? stored.token ?? '',
    authType,
    headers: mergedHeaders,
    dbHost: args.dbHost ?? stored.dbHost ?? regEnv?.dbHost ?? '',
    dbPort: args.dbPort ?? stored.dbPort ?? regEnv?.dbPort ?? '',
    dbName: args.dbName ?? stored.dbName ?? regEnv?.dbName ?? '',
    dbSchema: args.dbSchema ?? stored.dbSchema ?? regEnv?.schema ?? stored.dbSchema ?? '',
    dbUser: args.dbUser ?? stored.dbUser ?? '',
    dbPassword: args.dbPassword ?? stored.dbPassword ?? '',
    note: args.envNote ?? stored.note ?? regEnv?.note ?? '',
    updatedAt: new Date().toISOString(),
  }
  if (args.baseUrl && !args.url) env.url = args.baseUrl
  if (args.account !== undefined) env.account = String(args.account)
  if (args.password !== undefined) env.password = String(args.password)
  if (args.token !== undefined) env.token = String(args.token)
  if (args.dbHost !== undefined) env.dbHost = String(args.dbHost)
  if (args.dbPort !== undefined) env.dbPort = String(args.dbPort)
  if (args.dbName !== undefined) env.dbName = String(args.dbName)
  if (args.dbSchema !== undefined) env.dbSchema = String(args.dbSchema)
  if (args.dbUser !== undefined) env.dbUser = String(args.dbUser)
  if (args.dbPassword !== undefined) env.dbPassword = String(args.dbPassword)
  return { envName, env, regEnv, stored }
}

export function upsertEnv(store, registry, paths, env, regEnv) {
  store[env.name] = env
  saveEnvStore(paths, store)
  writeEnvConfigJson(paths, env)
  const entry = {
    name: env.name,
    url: env.url || '',
    account: env.account || '',
    authType: env.authType || 'none',
    dbHost: env.dbHost || '',
    dbPort: env.dbPort || '',
    dbName: env.dbName || '',
    dbSchema: env.dbSchema || '',
    passwordStored: '环境与账密.md',
    note: env.note || regEnv?.note || '',
    source: regEnv ? 'test-framework 框架登记.json + 性能测试补充' : 'perf_plan 录入',
    updatedAt: env.updatedAt,
  }
  const i = registry.environments.findIndex((e) => e && e.name === env.name)
  if (i >= 0) registry.environments[i] = entry
  else registry.environments.push(entry)
}

// ---------------------------------------------------------------------------
// 计划构建
// ---------------------------------------------------------------------------

function normalizeScenario(value) {
  const v = String(value ?? '').trim().toLowerCase()
  const map = {
    benchmark: 'benchmark', 基准: 'benchmark', 基准测试: 'benchmark', 'benchmark测试': 'benchmark',
    concurrency: 'concurrency', 并发: 'concurrency', 并发测试: 'concurrency', 并发压测: 'concurrency',
    load: 'load', 负载: 'load', 负载测试: 'load', 阶梯负载: 'load', 阶梯: 'load',
    stress: 'stress', 压力: 'stress', 压力测试: 'stress', 极限测试: 'stress',
    soak: 'soak', stability: 'soak', 'stability test': 'soak', stabilitytest: 'soak', endurance: 'soak',
    稳定性: 'soak', 稳定性测试: 'soak', 稳定测试: 'soak', 持续测试: 'soak', 浸泡: 'soak', 耐力: 'soak', 耐久: 'soak', 疲劳: 'soak', 疲劳测试: 'soak',
    spike: 'spike', 尖峰: 'spike', 浪涌: 'spike', 尖峰测试: 'spike', 浪涌测试: 'spike', '尖峰/浪涌测试': 'spike',
    capacity: 'capacity', 容量: 'capacity', 容量测试: 'capacity',
    scalability: 'scalability', 可扩展性: 'scalability', 可扩展性测试: 'scalability', 配置测试: 'scalability', '可扩展性/配置测试': 'scalability',
  }
  return map[v] || (v === '' ? '' : null)
}

function numOrUndef(value) {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

function normalizeStages(args, scenario, threads, durationSec) {
  const raw = Array.isArray(args.stages) ? args.stages : null
  const maxTotal = scenario === 'soak' ? MAX_SOAK_DURATION_SEC : MAX_TOTAL_DURATION_SEC
  if (raw && raw.length) {
    if (scenario === 'benchmark') throw new Error('基准测试（benchmark）固定单用户单接口，不支持自定义 stages；请只用 durationSec')
    if (raw.length > 20) throw new Error('stages 最多 20 个阶段')
    return raw.map((s, i) => {
      const t = numOrUndef(s.threads ?? s.concurrency)
      const d = numOrUndef(s.durationSec ?? s.duration ?? s.seconds)
      if (!t || t < 1 || t > 5000) throw new Error(`stages[${i}].threads 需为 1~5000`)
      if (!d || d < 1 || d > maxTotal) throw new Error(`stages[${i}].durationSec 需为 1~${maxTotal}`)
      const r = numOrUndef(s.rampUpSec ?? s.rampUp)
      return {
        threads: Math.round(t),
        durationSec: Math.round(d),
        rampUpSec: r === undefined ? Math.min(5, Math.max(0, Math.floor(d / 3))) : Math.max(0, Math.round(r)),
      }
    })
  }
  const defaults = SCENARIO_DEFAULTS[scenario]
  const targetThreads = Math.round(numOrUndef(args.threads ?? args.concurrency) ?? defaults.threads)
  const totalDur = Math.round(numOrUndef(durationSec) ?? numOrUndef(args.durationSec) ?? defaults.durationSec)
  if (targetThreads < 1 || targetThreads > 5000) throw new Error('threads 需为 1~5000')
  if (totalDur < 1 || totalDur > maxTotal) throw new Error(`durationSec 需为 1~${maxTotal}`)
  if (scenario === 'benchmark') {
    return [{ threads: 1, durationSec: totalDur, rampUpSec: 0 }]
  }
  if (scenario === 'concurrency' || scenario === 'soak') {
    const ramp = args.rampUpSec !== undefined && args.rampUpSec !== ''
      ? Math.max(0, Math.round(numOrUndef(args.rampUpSec) ?? 0))
      : Math.min(5, Math.max(0, Math.floor(totalDur / 3)))
    return [{ threads: targetThreads, durationSec: totalDur, rampUpSec: Math.min(ramp, totalDur) }]
  }
  if (scenario === 'spike') {
    if (totalDur < 15) return [{ threads: targetThreads, durationSec: totalDur, rampUpSec: Math.min(5, totalDur) }]
    const per = Math.max(5, Math.floor(totalDur / 3))
    const base = Math.max(1, Math.round(targetThreads * 0.1))
    const ramp = Math.min(numOrUndef(args.rampUpSec) ?? 1, Math.max(1, Math.floor(per / 5)))
    return [
      { threads: base, durationSec: per, rampUpSec: ramp },
      { threads: targetThreads, durationSec: per, rampUpSec: Math.min(1, per) },
      { threads: base, durationSec: per, rampUpSec: ramp },
    ]
  }
  // load / stress / capacity / scalability：未给 stages 时按阶梯生成
  let baseN = 4
  if (scenario === 'stress' || scenario === 'capacity') baseN = 5
  else if (scenario === 'scalability') baseN = 3
  let n = Math.min(baseN, Math.max(1, Math.floor(totalDur / 10)))
  const per = Math.max(1, Math.floor(totalDur / n))
  if (n === 1) {
    return [{ threads: targetThreads, durationSec: totalDur, rampUpSec: Math.min(numOrUndef(args.rampUpSec) ?? 5, totalDur) }]
  }
  const stages = []
  const explicitFractions = scenario === 'scalability' && n === 3 ? [0.25, 0.5, 1] : null
  for (let i = 1; i <= n; i += 1) {
    const ratio = explicitFractions ? explicitFractions[i - 1] : i / n
    stages.push({
      threads: i === n ? targetThreads : Math.max(1, Math.round(targetThreads * ratio)),
      durationSec: per,
      rampUpSec: Math.min(numOrUndef(args.rampUpSec) ?? 5, Math.max(1, Math.floor(per / 3))),
    })
  }
  return stages
}

function validateStages(stages, scenario = '') {
  const maxPerStage = scenario === 'soak' ? MAX_SOAK_DURATION_SEC : 7200
  const maxTotal = scenario === 'soak' ? MAX_SOAK_DURATION_SEC : MAX_TOTAL_DURATION_SEC
  for (const s of stages) {
    if (!Number.isInteger(s.threads) || s.threads < 1 || s.threads > 10000) throw new Error('阶段 threads 需为 1~10000')
    if (!Number.isInteger(s.durationSec) || s.durationSec < 1 || s.durationSec > maxPerStage) throw new Error(`阶段 durationSec 需为 1~${maxPerStage}`)
  }
  const total = stages.reduce((sum, s) => sum + s.durationSec, 0)
  if (total > maxTotal) {
    throw new Error(`全部阶段总时长 ${total}s 超过上限 ${maxTotal}s。请拆成多轮测试，或降低单轮时长（soak 最长支持 7 天）。`)
  }
  return stages
}

function normalizeSla(raw) {
  if (raw === undefined || raw === null || raw === '') return null
  let obj = raw
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw) } catch { throw new Error('sla 需为对象，例如 {"p95Ms":500,"errorRatePct":1,"minRps":100}') }
  }
  if (typeof obj !== 'object' || Array.isArray(obj)) throw new Error('sla 需为对象')
  const out = {}
  const keys = {
    p95Ms: 'p95Ms', p99Ms: 'p99Ms', avgMs: 'avgMs', errorRatePct: 'errorRatePct', minRps: 'minRps',
    serverErrorRatePct: 'serverErrorRatePct', timeoutRatePct: 'timeoutRatePct', businessErrorRatePct: 'businessErrorRatePct',
  }
  for (const [k, outKey] of Object.entries(keys)) {
    const n = numOrUndef(obj[k])
    if (n !== undefined) {
      if (n < 0) throw new Error(`sla.${k} 不能为负数`)
      out[outKey] = n
    }
  }
  return Object.keys(out).length ? out : null
}

/** 稳定性判定阈值（soak 场景）：全部字段可选，未给用报告中的默认阈值。 */
function normalizeStabilityConfig(raw) {
  if (raw === undefined || raw === null || raw === '') return null
  let obj = raw
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw) } catch { throw new Error('stability 需为对象，例如 {"windowSec":60,"maxLatencyDriftPct":50,"maxThroughputDropPct":20,"maxErrorRateIncreasePct":1}') }
  }
  if (typeof obj !== 'object' || Array.isArray(obj)) throw new Error('stability 需为对象')
  const out = {}
  const keyMap = {
    windowSec: 'windowSec', maxLatencyDriftPct: 'maxLatencyDriftPct', maxThroughputDropPct: 'maxThroughputDropPct',
    maxErrorRateIncreasePct: 'maxErrorRateIncreasePct', maxErrorRatePct: 'maxErrorRatePct',
  }
  for (const [k, outKey] of Object.entries(keyMap)) {
    const n = numOrUndef(obj[k])
    if (n === undefined) continue
    if (n < 0) throw new Error(`stability.${k} 不能为负数`)
    if (outKey === 'windowSec' && n < 1) throw new Error('stability.windowSec 需 ≥ 1 秒')
    out[outKey] = n
  }
  return Object.keys(out).length ? out : null
}

function toBodyString(body) {
  if (body === undefined || body === null) return ''
  if (typeof body === 'string') return body
  if (typeof body === 'object') return JSON.stringify(body)
  return String(body)
}

function normalizeSteps(args) {
  const globalHeaders = normalizeHeaders(args.headers)
  const rawSteps = Array.isArray(args.steps) && args.steps.length ? args.steps : null
  const baseUrl = args.baseUrl || (rawSteps ? args.url : '')
  const makeStep = (raw, i) => {
    let url = raw.url
    if (!url && raw.path) {
      if (!baseUrl) throw new Error(`steps[${i}] 给了 path 但缺少 baseUrl/url 作为基地址`)
      url = new URL(String(raw.path), String(baseUrl)).toString()
    }
    if (!url) throw new Error(`步骤 ${i + 1} 缺少 url`)
    parseTargetUrl(url)
    const method = String(raw.method || 'GET').toUpperCase()
    if (!['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'].includes(method)) {
      throw new Error(`步骤 ${i + 1} 的 method 不支持：${method}`)
    }
    const headers = normalizeHeaders(raw.headers)
    const u = new URL(url)
    const weight = numOrUndef(raw.weight)
    if (weight !== undefined && weight <= 0) throw new Error(`步骤 ${i + 1} 的 weight 必须大于 0`)
    return {
      method,
      url,
      headers,
      body: toBodyString(raw.body),
      label: String(raw.label || `${method} ${u.pathname}${u.search}`),
      expectStatus: raw.expectStatus !== undefined ? raw.expectStatus : args.expectStatus,
      expectText: raw.expectText !== undefined ? raw.expectText : args.expectText,
      ...(weight !== undefined ? { weight } : {}),
    }
  }
  let steps
  if (rawSteps) steps = rawSteps.map(makeStep)
  else if (args.url) steps = [makeStep(args, 0)]
  else steps = []
  // 步骤级敏感头统一提升为全局头（持久化到环境账密，JMX 用属性引用）
  for (const step of steps) {
    for (const [k, v] of Object.entries(step.headers)) {
      if (isSensitiveHeader(k)) {
        globalHeaders[k] = v
        delete step.headers[k]
      }
    }
  }
  if (steps.some((s) => s.weight !== undefined)) {
    const total = steps.reduce((sum, s) => sum + (s.weight ?? 1), 0)
    for (const s of steps) {
      s.weight = s.weight ?? 1
      s.weightPct = Math.round((s.weight / total) * 10000) / 100
    }
  }
  return { steps, globalHeaders }
}

function estimateOf(stages, warmupSec = 0) {
  const warm = Math.max(0, Number(warmupSec) || 0)
  const testSec = stages.reduce((sum, s) => sum + s.durationSec, 0) + warm
  const overhead = 15 + stages.length * 2
  const total = testSec + overhead
  const text = `约 ${formatDuration(total)}（测试执行 ${formatDuration(testSec)}${warm ? `（含预热 ${warm} 秒）` : ''} + JMeter 启动/HTML 报告约 ${formatDuration(overhead)}）`
  return { estimateSeconds: total, testDurationSec: testSec, overheadSeconds: overhead, estimateText: text }
}

function probeTcp(url, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let u
    try { u = parseTargetUrl(url) } catch (error) {
      resolve({ ok: false, error: String(error?.message || error), host: '', port: 0, ms: 0 })
      return
    }
    const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80)
    const started = Date.now()
    let done = false
    const socket = net.connect({ host: u.hostname, port })
    const finish = (ok, error) => {
      if (done) return
      done = true
      try { socket.destroy() } catch { /* 忽略 */ }
      resolve({ ok, error: error || null, host: u.hostname, port, ms: Date.now() - started })
    }
    socket.setTimeout(timeoutMs, () => finish(false, '连接超时'))
    socket.on('connect', () => finish(true, null))
    socket.on('error', (error) => finish(false, error?.code || error?.message || '连接失败'))
  })
}

function uniqueName(dir, base) {
  let name = base
  let i = 2
  while (fs.existsSync(path.join(dir, name))) {
    name = `${base}-${i}`
    i += 1
  }
  return name
}

/**
 * 建计划并把计划/环境/硬件文件落盘。
 * @returns {object} 上下文（含 plan、env、paths、hardware、software、doctor、missing、confirmItems、probe）
 */
export async function preparePlan(args, exec) {
  const root = resolveRoot(args, exec)
  const product = resolveProduct(root, args.product)
  const paths = perfPaths(root, product)
  ensureSkeleton(paths)
  const registry = loadRegistry(paths)
  const envStore = loadEnvStore(paths)

  const scenarioInput = normalizeScenario(args.scenario)
  if (scenarioInput === null) throw new Error(`不支持的 scenario：${args.scenario}（可选 benchmark / load / stress / soak(stability) / concurrency / spike / capacity / scalability，或中文 基准/负载/压力/稳定性/并发/尖峰/容量/可扩展性）`)
  const scenario = scenarioInput || 'concurrency'
  const scenarioWasDefault = !scenarioInput
  const defaults = SCENARIO_DEFAULTS[scenario]
  const threadsExplicit = (args.threads !== undefined && args.threads !== '')
    || (args.concurrency !== undefined && args.concurrency !== '')
    || (Array.isArray(args.stages) && args.stages.length > 0)
  const durationMin = numOrUndef(args.durationMin)
  if (durationMin !== undefined && durationMin <= 0) throw new Error('durationMin 需为正数（单位：分钟）')
  if (durationMin !== undefined && Array.isArray(args.stages) && args.stages.length) throw new Error('durationMin 与 stages 只能二选一（stages 里已含 durationSec）')
  const durationSecFromMin = durationMin !== undefined ? Math.round(durationMin * 60) : undefined
  if (durationSecFromMin !== undefined && durationSecFromMin < 1) throw new Error('durationMin 换算后至少 1 秒')
  if (durationSecFromMin !== undefined && args.durationSec !== undefined && args.durationSec !== '' && Math.round(numOrUndef(args.durationSec) ?? NaN) !== durationSecFromMin) {
    throw new Error('durationMin 与 durationSec 同时给出时需一致（例如 durationMin:60 等价于 durationSec:3600）')
  }
  const durationExplicit = durationSecFromMin !== undefined || (args.durationSec !== undefined && args.durationSec !== '')
  const stages = validateStages(normalizeStages(args, scenario, numOrUndef(args.threads ?? args.concurrency) ?? defaults.threads, durationSecFromMin ?? numOrUndef(args.durationSec) ?? defaults.durationSec), scenario)
  const maxThreads = Math.max(...stages.map((s) => s.threads))
  const totalDur = stages.reduce((sum, s) => sum + s.durationSec, 0)
  const warmupSec = Math.max(0, Math.round(numOrUndef(args.warmupSec) ?? 0))
  if (warmupSec > 3600) throw new Error('warmupSec 最长 3600 秒')
  const suggestedWarmupSec = Math.min(15, Math.max(3, Math.round(totalDur * 0.1)))

  const { steps, globalHeaders } = normalizeSteps(args)
  const envCtx = resolveEnvContext(args, registry, envStore)
  // 参数里的 headers 优先合并进环境
  for (const [k, v] of Object.entries(globalHeaders)) envCtx.env.headers[k] = v
  const sla = normalizeSla(args.sla)
  const env = envCtx.env

  const missing = []
  if (steps.length === 0) missing.push({ field: 'url', question: '压测目标 URL 是什么？（例如 http://192.168.x.x:8000/api/xxx；也支持用 steps 数组描述多步场景）' })
  if (env.authType === 'basic') {
    const hasAuthHeader = Object.keys(env.headers || {}).some((k) => k.toLowerCase() === 'authorization' && env.headers[k])
    if (!hasAuthHeader && !env.account) missing.push({ field: 'account', question: 'Basic 认证的用户名（account）是什么？' })
    if (!hasAuthHeader && !env.password) missing.push({ field: 'password', question: 'Basic 认证的密码（password）是什么？（只写入 _性能测试/环境与账密.md）' })
  }
  if (env.authType === 'bearer') {
    const hasAuthHeader = Object.keys(env.headers || {}).some((k) => k.toLowerCase() === 'authorization' && env.headers[k])
    if (!hasAuthHeader && !env.token) missing.push({ field: 'token', question: 'Bearer Token 是什么？（或直接传 headers.Authorization）' })
  }
  const csvFileRaw = args.csvFile || args.csv || ''
  const csvFile = csvFileRaw ? path.resolve(root, String(csvFileRaw)) : ''
  if (csvFile && !isFile(csvFile)) missing.push({ field: 'csvFile', question: `参数化 CSV 文件不存在：${csvFile}` })

  const planId = typeof args.planId === 'string' && args.planId.trim() !== ''
    ? args.planId.trim()
    : uniqueName(paths.planDir, `${stamp()}-${scenario}-${maxThreads}u`)
  const estimate = estimateOf(stages, warmupSec)
  const timeoutMs = Math.max(100, Math.round(numOrUndef(args.timeoutMs) ?? 10000))
  const connectTimeoutMs = Math.max(100, Math.round(numOrUndef(args.connectTimeoutMs) ?? 5000))
  const thinkTimeMs = Math.max(0, Math.round(numOrUndef(args.thinkTimeMs) ?? 0))
  const serverSpec = typeof args.serverSpec === 'string' ? args.serverSpec.trim() : ''
  const note = typeof args.note === 'string' ? args.note.trim() : ''
  const nonSecretHeaders = {}
  for (const [k, v] of Object.entries(env.headers || {})) {
    if (!isSensitiveHeader(k)) nonSecretHeaders[k] = v
  }

  const plan = {
    schema: 'dsh-perf-plan/1',
    planId,
    root,
    product,
    createdAt: new Date().toISOString(),
    envName: env.name,
    scenario,
    scenarioLabel: scenarioLabel(scenario),
    steps,
    headers: nonSecretHeaders,
    auth: { type: env.authType, account: env.account || '' },
    threads: maxThreads,
    durationSec: totalDur,
    ...(durationMin !== undefined ? { durationMin } : {}),
    rampUpSec: args.rampUpSec !== undefined && args.rampUpSec !== '' ? Math.round(numOrUndef(args.rampUpSec) ?? 0) : undefined,
    stages,
    maxThreads,
    warmupSec,
    suggestedWarmupSec,
    thinkTimeMs,
    timeoutMs,
    connectTimeoutMs,
    csvFile,
    csvIgnoreFirstLine: Boolean(args.csvIgnoreFirstLine),
    sla,
    stability: normalizeStabilityConfig(args.stability),
    serverSpec,
    note,
    heapMb: numOrUndef(args.heapMb),
    dataReady: args.dataReady === true || args.dataAcceptable === true,
    dataVolumePct: numOrUndef(args.dataVolumePct),
    dataChecks: Array.isArray(args.dataChecks) ? args.dataChecks : [],
    prepareData: args.prepareData === true,
    dataPrepSqlFile: args.dataPrepSqlFile ? path.resolve(root, String(args.dataPrepSqlFile)) : '',
    postChecks: Array.isArray(args.postChecks) ? args.postChecks : [],
    observability: typeof args.observability === 'string' ? args.observability.trim() : '',
    frontendMetrics: typeof args.frontendMetrics === 'string' ? args.frontendMetrics.trim() : '',
    autoSaveBaseline: args.autoSaveBaseline !== false,
    ...estimate,
    status: 'planned',
    updatedAt: new Date().toISOString(),
  }
  writeJson(path.join(paths.planDir, `${planId}.json`), plan)

  upsertEnv(envStore, registry, paths, env, envCtx.regEnv)
  // 计划登记
  const planEntry = {
    planId, createdAt: plan.createdAt, scenario, scenarioLabel: plan.scenarioLabel, envName: env.name,
    threads: maxThreads, stages: stages.length, durationSec: totalDur, estimateSeconds: estimate.estimateSeconds,
    status: 'planned', updatedAt: new Date().toISOString(),
  }
  const pi = registry.plans.findIndex((p) => p && p.planId === planId)
  if (pi >= 0) registry.plans[pi] = planEntry
  else registry.plans.push(planEntry)
  registry.plans = registry.plans.slice(-80)
  saveRegistry(paths, registry)
  updateReadme(paths, registry.runs)

  const doc = doctor({ jmeterHome: args.jmeterHome, javaHome: args.javaHome })
  const software = {
    jmeter: doc.jmeter, java: doc.java, node: process.version, pluginVersion: PLUGIN_VERSION,
  }
  const hardware = collectHardware()
  writeJson(path.join(paths.perfDir, 'hardware.json'), { hardware, software })
  fs.writeFileSync(paths.hardwareMd, renderHardwareMd(hardware, software), 'utf8')
  const loadgenLimit = numOrUndef(args.loadgenThreadsLimit)
  const loadgenRecommendation = recommendLoadgenThreads(hardware, loadgenLimit)
  plan.loadgenRecommendation = loadgenRecommendation
  plan.loadgenThreadsLimit = loadgenLimit || null
  // 稳定性/长稳测试默认不自动复测（30–60 分钟的重跑代价大，且压测机饱和应先处理）；需要时显式传 true。
  plan.autoRetryOnOverload = args.autoRetryOnOverload === true ? true : (args.autoRetryOnOverload === false ? false : scenario !== 'soak')
  plan.retryEstimateSeconds = plan.autoRetryOnOverload ? estimateOf(stages, warmupSec).estimateSeconds : 0
  writeJson(path.join(paths.planDir, `${planId}.json`), plan)

  // 测试数据就绪检查 / 数据准备计划
  const db = dbConfigOf(env)
  let dataReadiness
  if (plan.dataReady) {
    dataReadiness = {
      status: 'confirmed', ok: true, items: [], error: null, checks: plan.dataChecks,
      dbConfigured: isDbConfigured(db), note: '用户确认测试数据量/分布可接受（dataReady=true）',
    }
  } else if (!plan.dataChecks.length) {
    dataReadiness = {
      status: 'missing', ok: false, items: [], error: null, checks: [], dbConfigured: isDbConfigured(db),
      note: '未说明测试数据是否接近生产，且未提供 dataChecks / 数据库配置',
    }
    missing.push({
      field: 'dataReadiness',
      question: '测试环境数据量是否接近生产？请选择：① 确认数据量/分布可接受 → 传 dataReady:true；② 需要插件核对/准备数据 → 提供 dbHost/dbPort/dbName/dbSchema/dbUser/dbPassword 与 dataChecks（如 [{"table":"rcps.medcom_drug_inventory","minRows":100000}]）；数据不足时再提供 dataPrepSqlFile 并传 prepareData:true（测试前执行造数 SQL 并复核）；③ 用 dataVolumePct 说明当前数据量约为生产的百分比。',
    })
  } else if (!isDbConfigured(db)) {
    dataReadiness = {
      status: 'missing', ok: false, items: [], error: '数据库连接信息不完整', checks: plan.dataChecks,
      dbConfigured: false, note: '需要数据库地址/库名/账号/密码才能核对或准备数据',
    }
    missing.push({
      field: 'dataReadiness',
      question: '已提供 dataChecks，但缺少数据库连接信息（dbHost/dbPort/dbName/dbSchema/dbUser/dbPassword）。请补充后重新 perf_plan；密码只写入 _性能测试/环境与账密.md。',
    })
  } else {
    const chk = evaluateDataChecks(db, plan.dataChecks)
    dataReadiness = { status: chk.ok ? 'pass' : 'fail', ok: chk.ok, items: chk.items, error: chk.error, checks: plan.dataChecks, dbConfigured: true }
    if (!chk.ok) {
      const detail = chk.error || chk.items.filter((i) => !i.pass).map((i) => `${i.table} 实际 ${i.actual} 行 < 目标 ${i.minRows}`).join('；')
      const prepHint = plan.dataPrepSqlFile
        ? (plan.prepareData ? `已提供 dataPrepSqlFile=${plan.dataPrepSqlFile}，perf_run 会在测试前执行并复核。` : `已提供 dataPrepSqlFile=${plan.dataPrepSqlFile}，请传 prepareData:true 允许执行并复核。`)
        : '请提供 dataPrepSqlFile（要执行的造数 SQL）并传 prepareData:true，或修正 dataChecks / 确认 dataReady:true 接受现状。'
      missing.push({ field: 'dataReadiness', question: `数据量检查未通过：${detail}。${prepHint}` })
    }
  }
  if (plan.prepareData && !plan.dataPrepSqlFile) {
    missing.push({ field: 'dataPrepSqlFile', question: 'prepareData=true 但未提供 dataPrepSqlFile（测试前要执行的 SQL 文件路径）。' })
  }
  if (plan.dataPrepSqlFile && !isFile(plan.dataPrepSqlFile)) {
    missing.push({ field: 'dataPrepSqlFile', question: `数据准备 SQL 文件不存在：${plan.dataPrepSqlFile}` })
  }
  plan.dataReadiness = dataReadiness
  writeJson(path.join(paths.planDir, `${planId}.json`), plan)

  let probe = null
  if (steps.length) probe = await probeTcp(steps[0].url, 3000)

  const confirmItems = []
  if (scenarioWasDefault) confirmItems.push('测试类型未指定，默认按「并发测试（concurrency）」规划；可选 benchmark 基准 / load 负载 / stress 压力 / soak 稳定性 / concurrency 并发 / spike 尖峰 / capacity 容量 / scalability 可扩展性（配置）测试。')
  if (!threadsExplicit) confirmItems.push(`线程数/并发数未指定，默认 ${maxThreads}；压测机推荐范围 ${loadgenRecommendation.min}–${loadgenRecommendation.max}（建议起步 ${loadgenRecommendation.start}）；请确认或修改 threads（或 concurrency）。`)
  if (maxThreads > loadgenRecommendation.max) {
    confirmItems.push(`⚠️ 你设置的线程数/并发数 ${maxThreads} 超过压测机推荐上限 ${loadgenRecommendation.max}（${loadgenRecommendation.basis}）；${plan.autoRetryOnOverload ? '测试后将按实测压测机资源判断并按推荐并发自动复测（可传 autoRetryOnOverload:false 关闭）' : '已关闭自动复测，测试后只给出推荐并发'}。`)
  }
  if (!durationExplicit && !(Array.isArray(args.stages) && args.stages.length)) confirmItems.push(`时长未指定，默认总时长 ${totalDur} 秒（${scenarioLabel(scenario)}）；请确认或修改 durationSec。`)
  if (scenario === 'soak' && !durationExplicit) confirmItems.push('稳定性测试建议时长：30 分钟或 1 小时（传 durationMin:30 或 durationMin:60；等价于 durationSec:1800 / 3600）。')
  if (!sla) confirmItems.push('未设置 SLA（可选）：如需判定通过/不通过，请提供 p95Ms / p99Ms / errorRatePct / minRps。')
  if (!serverSpec) confirmItems.push('未提供目标服务器规格（可选）：建议补充 CPU/内存/OS/部署方式/数据库，报告会一并列出。')
  if (env.authType === 'none' && !Object.keys(env.headers || {}).some((k) => isSensitiveHeader(k))) {
    confirmItems.push('未提供鉴权信息（可选）：若目标接口需要登录态，请提供 authType=basic/bearer 及账号口令/Token，或 headers（如 Cookie）。')
  }
  if (warmupSec <= 0) {
    confirmItems.push(`未设置预热（warmupSec=0）：建议至少 ${suggestedWarmupSec} 秒预热（避免 JVM/缓存/连接池冷启动污染基线；已外部预热可忽略）。`)
  }
  if (!plan.observability) {
    confirmItems.push('未说明服务端监控（可选但强烈建议）：本插件只采集压测机 CPU/内存；目标服务 CPU/内存/GC/慢 SQL/连接数 需 SkyWalking/Arthas/数据库监控等配合采集，可用 observability 字段说明已就绪。')
  }
  if (scenario === 'concurrency') {
    const hasAssert = steps.some((s) => (s.expectStatus !== undefined && s.expectStatus !== null && String(s.expectStatus) !== '') || (s.expectText !== undefined && s.expectText !== null && String(s.expectText) !== ''))
    if (!hasAssert && !plan.postChecks.length) {
      confirmItems.push('并发/争抢测试重点看超卖、死锁、脏读、唯一约束冲突：当前未设置业务断言（expectStatus/expectText）也没有 postChecks（SQL 业务核对），建议补充；否则只能看到 HTTP 成功，不能证明业务正确。')
    }
  }
  if (scenario === 'benchmark' && steps.length > 1) {
    confirmItems.push(`基准测试（benchmark）建议只测单个接口；当前有 ${steps.length} 个接口/步骤，基线含义可能不清晰。`)
  }
  const ready = missing.length === 0 && doc.ok
  let script = null
  if (steps.length) {
    try {
      script = exportPlanScript({ paths, plan, env, jmeterVersion: doc.jmeter?.version })
    } catch (error) {
      script = { error: String(error?.message || error) }
    }
  }
  // 真正阻止执行的是：缺 url / 缺凭据（按声明的 authType）/ JMeter 或 Java 不可用 / CSV 不存在
  return {
    root, product, paths, registry, envStore, env, plan, stages,
    hardware, software, doctor: doc, missing, confirmItems, probe,
    script,
    ready: missing.length === 0 && doc.ok,
  }
}

// ---------------------------------------------------------------------------
// perf_plan / perf_run / perf_status
// ---------------------------------------------------------------------------

function renderPlanText(ctx) {
  const { plan, doctor: doc, hardware, software, missing, confirmItems, probe, paths, ready } = ctx
  const lines = []
  lines.push(`# 性能测试前置条件与计划（${plan.product}）`)
  lines.push('')
  lines.push(`- **环境**：${plan.envName} ｜ **计划 ID**：\`${plan.planId}\``)
  lines.push(`- **目标**：${plan.steps.length ? plan.steps.map((s) => `${s.method} ${s.url}`).join('；') : '（未提供 URL）'}`)
  lines.push(`- **测试类型**：${scenarioLabel(plan.scenario)}（${plan.scenario}）`)
  lines.push(`- **负载配置**：${plan.stages.map((s, i) => `阶段${i + 1}: ${s.threads} 并发 / ${s.durationSec}s / ramp ${s.rampUpSec}s`).join('；')}`)
  const rec = plan.loadgenRecommendation
  if (rec) {
    lines.push(`- **线程数 / 并发数**：**${plan.maxThreads}**（本插件中 1 线程 = 1 个并发虚拟用户；每个线程同一时刻最多 1 个在途请求，多步场景按步骤顺序执行；rampUp 内逐步爬升到该值）`)
    lines.push(`- **压测机线程数推荐范围**：${rec.min}–${rec.max}（建议起步 ${rec.start}）｜ 依据：${rec.basis}。${rec.note}`)
    if (plan.maxThreads > rec.max) {
      lines.push(`- ⚠️ **并发提醒**：你设置的 ${plan.maxThreads} 超过推荐上限 ${rec.max}，可能先压垮压测机；测试后插件会按实测资源判断并${plan.autoRetryOnOverload ? '自动按推荐并发复测' : '在结果中提示推荐并发（未开启自动复测）'}。`)
    } else if (plan.maxThreads < rec.min) {
      lines.push(`- ℹ️ 你设置的 ${plan.maxThreads} 低于推荐范围下限 ${rec.min}，偏保守；可逐步升压观察响应时间与吞吐。`)
    } else {
      lines.push(`- ✅ 你设置的 ${plan.maxThreads} 在压测机推荐范围内。`)
    }
  }
  lines.push(`- **压测机饱和时的处理**：${plan.autoRetryOnOverload ? `默认自动按推荐并发复测一次（仅当线程数超限或实测压测机 CPU/内存接近上限时触发；额外约 ${formatDuration(plan.retryEstimateSeconds || estimateOf(plan.stages).estimateSeconds)}；可用 autoRetryOnOverload:false 关闭）` : '已关闭自动复测（autoRetryOnOverload:false）；超限时只在结果中提示推荐并发'}`)
  lines.push(`- **预计耗时**：${plan.estimateText}`)
  lines.push(`- **预热**：${plan.warmupSec > 0 ? `${plan.warmupSec} 秒（预热采样不计入统计）` : `0（未预热；建议 ${plan.suggestedWarmupSec || 5} 秒，避免冷启动污染结果）`}`)
  if (plan.scenario === 'soak') {
    const st = plan.stability || {}
    lines.push(`- **稳定性测试方式**：${plan.maxThreads} 个线程各自**无限循环**请求目标接口，直到 ${plan.durationSec} 秒调度时长结束（JMeter LoopController loops=-1 + scheduler）；每个线程同一时刻最多 1 个在途请求`)
    lines.push(`- **稳定性判定**：按时间窗统计吞吐/平均/P95/P99/错误率；前/后各 20% 窗口对比，默认阈值 P95 漂移 ≤ ${st.maxLatencyDriftPct ?? 50}%、吞吐下降 ≤ ${st.maxThroughputDropPct ?? 20}%、错误率上升 ≤ ${st.maxErrorRateIncreasePct ?? 1} 个百分点；失败请求（超出 SLO 容忍）或任一时间窗超 SLO 判不稳定。阈值可用 \`stability\` 字段调整`)
    lines.push(`- **长稳执行建议**：30/60 分钟测试请给 \`perf_run\` 传 \`background:true\`，立即返回运行 ID 后用 \`perf_status\` 查询进度与结果（避免长时间阻塞一次工具调用）`)
  }
  if (plan.dataReady) lines.push('- **测试数据**：用户已确认数据量/分布可接受（dataReady=true）')
  else if (plan.dataReadiness?.status === 'pass') lines.push(`- **测试数据**：数据量检查通过（${plan.dataReadiness.items.map((i) => `${i.table}=${i.actual}`).join('，')}）`)
  else if (plan.dataReadiness?.status === 'fail') lines.push(`- **测试数据**：❌ 数据量检查未通过（${plan.dataReadiness.error || plan.dataReadiness.items.filter((i) => !i.pass).map((i) => `${i.table} ${i.actual}/${i.minRows}`).join('；')}）`)
  else if (plan.dataReadiness?.status === 'missing') lines.push('- **测试数据**：⚠️ 尚未确认测试数据量是否接近生产（见下方待确认项）')
  if (plan.prepareData) lines.push(`- **测试前数据准备**：将执行 \`${plan.dataPrepSqlFile}\` 并复核 dataChecks`)
  if (plan.thinkTimeMs) lines.push(`- **思考时间**：${plan.thinkTimeMs} ms`)
  lines.push(`- **压测机**：${hardware.hostname || '—'} ｜ ${hardware.osCaption || hardware.platformLabel || ''} ｜ ${hardware.cpu?.logicalCores ?? '—'} 逻辑核 ｜ ${hardware.memory?.totalGB ?? '—'} GB 内存`)
  lines.push(`- **软件**：JMeter ${software.jmeter?.version || '未检测到'}${software.jmeter?.source ? `（${sourceLabel(software.jmeter.source)}）` : ''} ｜ Java ${software.java?.version || '未检测到'}${software.java?.source ? `（${sourceLabel(software.java.source)}）` : ''}`)
  if (doc.jmeter) {
    if (doc.jmeter.source === 'bundled') {
      lines.push(`- **运行时选择**：未检测到本机 JMeter → 使用插件内置 JMeter ${doc.jmeter.version}；可导入脚本按该版本生成（通用 JMeter 5.x 格式）`)
    } else {
      lines.push(`- **运行时选择**：检测到本机 JMeter ${doc.jmeter.version}（${sourceLabel(doc.jmeter.source)}）→ 按本机版本执行并生成可导入脚本（\`jmeter="${doc.jmeter.version}"\`）`)
      if (doc.java?.source === 'bundled') lines.push('- **Java 选择**：未检测到本机 Java 8+ → 使用插件内置 JRE 运行本机 JMeter')
    }
  }
  if (probe) {
    lines.push(probe.ok
      ? `- **目标连通性**：TCP 可达（${probe.host}:${probe.port}，${probe.ms} ms）`
      : `- **目标连通性**：⚠️ 不可达（${probe.host || '—'}:${probe.port || '—'}，${probe.error}）—— 执行前请先确认网络/地址。`)
  }
  lines.push('')
  lines.push('## 执行环境体检')
  lines.push('')
  if (doc.ok) {
    lines.push(`- ✅ Java：${doc.java.version}（${doc.java.bin}）`)
    lines.push(`- ✅ JMeter：${doc.jmeter.version}（${doc.jmeter.home}）`)
  } else {
    for (const e of doc.errors) lines.push(`- ❌ ${e}`)
  }
  for (const w of doc.warnings) lines.push(`- ⚠️ ${w}`)
  lines.push('')
  if (missing.length) {
    lines.push('## 需要你补充的前置条件（必填）')
    lines.push('')
    for (const m of missing) lines.push(`- **${m.field}**：${m.question}`)
    lines.push('')
  }
  if (confirmItems.length) {
    lines.push('## 需要你确认的前置条件')
    lines.push('')
    for (const c of confirmItems) lines.push(`- ${c}`)
    lines.push('')
  }
  if (ctx.checklist?.length) {
    lines.push('## 前置条件检查清单')
    lines.push('')
    const icon = (s) => (s === 'pass' ? '✅' : s === 'ok' ? '✅' : s === 'fail' ? '❌' : '⚠️')
    for (const item of ctx.checklist) lines.push(`- ${icon(item.status)} **${item.name}**：${item.detail}`)
    lines.push('')
  }
  lines.push('## 产物落点')
  lines.push('')
  lines.push(`- 性能测试目录：\`${paths.perfDir}\``)
  lines.push(`- 环境与账密：\`${paths.envMd}\`（明文凭据只写入这里）`)
  lines.push(`- 硬件信息：\`${paths.hardwareMd}\``)
  lines.push(`- 本次计划：\`${path.join(paths.planDir, `${plan.planId}.json`)}\``)
  if (ctx.script?.jmxPath) {
    lines.push(`- **JMeter 可导入脚本**：\`${ctx.script.jmxPath}\`（JMeter ${ctx.script.jmeterVersion} 格式）`)
    lines.push(`- **一键导入 JMeter GUI**：\`${ctx.script.launcherPath}\`（双击即可；凭据自动从 环境与账密.md 临时注入，不写入脚本）`)
  }
  lines.push('')
  if (ready && missing.length === 0) {
    lines.push(`→ 前置条件已齐。确认后调用 \`perf_run\`（传 planId="${plan.planId}"；如凭据未保存请同时传 password/token）。执行预计耗时 ${plan.estimateText}。`)
  } else if (!doc.ok) {
    lines.push('→ 执行环境未就绪（见上）。请先安装/配置 Java 与 JMeter，或设置 JAVA_HOME / JMETER_HOME 后重试。')
  } else {
    lines.push('→ 请先用一条回复把上面「需要补充/确认」的前置条件填齐，再调用 `perf_plan` 确认；确认后调用 `perf_run` 执行。')
  }
  lines.push('')
  lines.push('> 提示：我不会在回复里展示密码/Token；它们会写入 `_性能测试/环境与账密.md`，其余文件与 `.jmx` 只保留引用或掩码。')
  return lines.join('\n')
}

/** 按「需求与指标定义 → 场景建模 → 脚本参数化 → 环境与数据准备」输出前置条件检查清单。 */
function buildPreconditionChecklist(ctx) {
  const { plan, doctor: doc, probe, env } = ctx
  const items = []
  const add = (key, name, status, detail) => items.push({ key, name, status, detail })
  add('runtime', '运行环境（Java/JMeter，本机优先内置兜底）', doc.ok ? 'pass' : 'fail',
    doc.ok ? `${doc.jmeter.version}（${sourceLabel(doc.jmeter.source)}） / ${doc.java.version}（${sourceLabel(doc.java.source)}）` : (doc.errors || []).join('；'))
  if (!plan.steps.length) add('target', '测试目标接口', 'fail', '未提供 URL / steps')
  else if (probe && !probe.ok) add('target', '测试目标可达性', 'warn', `TCP 不可达：${probe.host}:${probe.port} ${probe.error}`)
  else add('target', '测试目标接口', 'pass', plan.steps.map((s) => `${s.method} ${s.url}`).join('；'))
  add('slo', 'SLO / 指标定义', plan.sla ? 'pass' : 'warn',
    plan.sla ? `已定义：${JSON.stringify(plan.sla)}` : '未定义 SLO（建议 P95/P99、错误率、吞吐阈值，例如 P95<500ms、错误率<0.1%）')
  const weighted = plan.steps.filter((s) => s.weight !== undefined && s.weight !== null)
  let modelStatus = 'pass'
  let modelDetail = `${plan.steps.length} 个接口/步骤${weighted.length ? `，权重：${plan.steps.map((s) => `${s.label}=${s.weight ?? 1}`).join('、')}` : '（顺序执行，未设置权重）'}`
  if (plan.steps.length > 1 && !weighted.length) { modelStatus = 'warn'; modelDetail += '；多接口建议设置 steps[].weight 模拟真实流量比例' }
  if (plan.scenario === 'benchmark' && plan.steps.length > 1) { modelStatus = 'warn'; modelDetail += '；基准测试建议单接口' }
  if (plan.scenario === 'concurrency') {
    const hasAssert = plan.steps.some((s) => (s.expectStatus !== undefined && s.expectStatus !== null && String(s.expectStatus) !== '') || (s.expectText !== undefined && s.expectText !== null && String(s.expectText) !== ''))
    if (!hasAssert && !(plan.postChecks || []).length) { modelStatus = 'warn'; modelDetail += '；并发争抢测试建议设置业务断言或 postChecks（库存/唯一约束等）' }
  }
  add('model', '场景建模（接口、比例、断言）', modelStatus, modelDetail)
  add('param', '脚本与参数化（CSV/数据多样性）', plan.csvFile ? 'pass' : 'warn',
    plan.csvFile ? `CSV：${plan.csvFile}` : '未使用 CSV 参数化（可能命中缓存/单一数据；多种数据形态更接近生产）')
  const readiness = plan.dataReadiness || {}
  if (plan.dataReady) add('data', '测试数据量接近生产（环境可比）', 'pass', '用户确认可接受（dataReady=true）')
  else if (readiness.status === 'pass') add('data', '测试数据量（dataChecks）', 'pass', (readiness.items || []).map((i) => `${i.table} ${i.actual} 行（≥${i.minRows}）`).join('；'))
  else if (readiness.status === 'fail') add('data', '测试数据量（dataChecks）', 'fail', readiness.error || (readiness.items || []).filter((i) => !i.pass).map((i) => `${i.table} 实际 ${i.actual} 行 < 目标 ${i.minRows}`).join('；'))
  else add('data', '测试数据量（环境可比）', 'fail', readiness.note || '尚未确认测试数据量；请传 dataReady:true 或提供数据库配置 + dataChecks + dataPrepSqlFile 进行数据准备')
  const sameTarget = plan.steps.some((s) => { try { return isSameHost(new URL(s.url).hostname) } catch { return false } })
  const sameDb = env?.dbHost ? isSameHost(env.dbHost) : false
  add('isolation', '压测机隔离 / 环境可比', (sameTarget || sameDb) ? 'warn' : 'pass',
    (sameTarget || sameDb) ? `压测机与目标${sameTarget ? '服务' : ''}${sameDb ? '数据库' : ''}同机，会争抢 CPU/内存/IO，结果偏悲观` : '压测机与目标服务/数据库分离（以实际网络为准）')
  const rec = plan.loadgenRecommendation
  if (rec && plan.maxThreads > rec.max) add('capacity', '压测机线程数容量', 'warn', `设置 ${plan.maxThreads} 线程 > 推荐上限 ${rec.max}（${rec.basis}）；${plan.autoRetryOnOverload ? '将按实测资源自动复测（可用 autoRetryOnOverload:false 关闭）' : '已关闭自动复测（稳定性测试默认不复测以避免再跑一整轮），请关注压测机资源并优先降低并发'}`)
  else if (rec) add('capacity', '压测机线程数容量', 'pass', `设置 ${plan.maxThreads} 线程，推荐范围 ${rec.min}–${rec.max}`)
  add('warmup', '预热（避免冷启动）', plan.warmupSec > 0 ? 'pass' : 'warn',
    plan.warmupSec > 0 ? `warmupSec=${plan.warmupSec}（预热采样不计入统计）` : `未设置预热（warmupSec=0）；建议 ${plan.suggestedWarmupSec || 5} 秒`)
  if (plan.scenario === 'soak') {
    const st = plan.stability || {}
    const durMin = Math.round((plan.durationSec / 60) * 10) / 10
    add('stability', '稳定性判定标准与持续时长', plan.durationSec >= 1800 ? 'pass' : 'warn',
      `持续循环请求 ${plan.durationSec} 秒（${durMin} 分钟）× ${plan.maxThreads} 线程；时间窗 ${st.windowSec || '自动（按总时长选 60/120 秒等）'}；前/后各 20% 窗口对比阈值：P95 漂移 ≤ ${st.maxLatencyDriftPct ?? 50}%、吞吐下降 ≤ ${st.maxThroughputDropPct ?? 20}%、错误率上升 ≤ ${st.maxErrorRateIncreasePct ?? 1} 个百分点；失败请求或时间窗超 SLO 判不稳定。${plan.durationSec >= 1800 ? '' : '当前时长不足 30 分钟，建议 durationMin:30 或 60。'}`)
  }
  add('monitor', '服务端与数据库监控', plan.observability ? 'pass' : 'warn',
    plan.observability ? plan.observability : '本插件仅采压测机 CPU/内存；目标 CPU/GC/慢SQL/连接数需 SkyWalking/Arthas/数据库监控等提供（可用 observability 说明）；前端首屏/可交互时间需前端工具（可选 frontendMetrics）')
  if (plan.frontendMetrics) add('frontend', '前端性能指标（可选）', 'pass', plan.frontendMetrics)
  return items
}

export async function planPerformance(args, exec) {
  const ctx = await preparePlan(args, exec)
  ctx.checklist = buildPreconditionChecklist(ctx)
  const text = renderPlanText(ctx)
  const data = {
    kind: 'perf_plan',
    planId: ctx.plan.planId,
    product: ctx.plan.product,
    envName: ctx.plan.envName,
    ready: ctx.ready,
    missing: ctx.missing,
    confirmItems: ctx.confirmItems,
    estimateSeconds: ctx.plan.estimateSeconds,
    estimateText: ctx.plan.estimateText,
    loadgenRecommendation: ctx.plan.loadgenRecommendation || null,
    exceedsRecommended: Boolean(ctx.plan.loadgenRecommendation && ctx.plan.maxThreads > ctx.plan.loadgenRecommendation.max),
    autoRetryOnOverload: ctx.plan.autoRetryOnOverload !== false,
    retryEstimateSeconds: ctx.plan.retryEstimateSeconds || 0,
    warmupSec: ctx.plan.warmupSec || 0,
    dataReady: Boolean(ctx.plan.dataReady),
    dataReadiness: ctx.plan.dataReadiness || null,
    stability: ctx.plan.stability || null,
    durationMin: ctx.plan.durationMin ?? null,
    checklist: ctx.checklist || [],
    testDurationSec: ctx.plan.testDurationSec,
    stages: ctx.plan.stages,
    scenario: ctx.plan.scenario,
    scenarioLabel: ctx.plan.scenarioLabel,
    threads: ctx.plan.maxThreads,
    probe: ctx.probe,
    doctor: { ok: ctx.doctor.ok, errors: ctx.doctor.errors, warnings: ctx.doctor.warnings, jmeter: ctx.doctor.jmeter, java: ctx.doctor.java },
    planPath: path.join(ctx.paths.planDir, `${ctx.plan.planId}.json`),
    scriptPath: ctx.script?.jmxPath || null,
    launcherPath: ctx.script?.launcherPath || null,
    scriptJmeterVersion: ctx.script?.jmeterVersion || null,
    scriptError: ctx.script?.error || null,
    scriptDir: ctx.paths.scriptDir,
    scriptReadme: path.join(ctx.paths.scriptDir, 'README.md'),
    jmeterVersion: ctx.doctor.jmeter?.version || '',
    jmeterSource: ctx.doctor.jmeter?.source || '',
    jmeterLocal: ctx.doctor.jmeter?.source !== 'bundled',
    javaVersion: ctx.doctor.java?.version || '',
    javaSource: ctx.doctor.java?.source || '',
    perfDir: ctx.paths.perfDir,
    reportDir: ctx.paths.reportDir,
    envMd: ctx.paths.envMd,
    hardwareMd: ctx.paths.hardwareMd,
    urls: ctx.plan.steps.map((s) => `${s.method} ${s.url}`),
  }
  return { text, dataJson: JSON.stringify(data) }
}

function findPlanFile(root, args) {
  const planId = String(args.planId || '').trim()
  if (!planId) return null
  if (args.product) {
    const product = resolveProduct(root, args.product)
    const file = path.join(perfPaths(root, product).planDir, `${planId}.json`)
    if (isFile(file)) return { file, product }
  }
  for (const product of listProducts(root)) {
    const file = path.join(perfPaths(root, product).planDir, `${planId}.json`)
    if (isFile(file)) return { file, product }
  }
  return null
}

async function loadPlanContext(args, exec) {
  let root = resolveRoot(args, exec)
  const found = findPlanFile(root, args)
  if (!found) {
    throw new Error(`未找到计划 planId="${args.planId}"（在 ${root} 的产品 _性能测试/计划 下）。请先调用 perf_plan，或不传 planId、直接给出参数让 perf_run 自动建计划。`)
  }
  const planFile = found.file
  const plan = readJson(planFile, null)
  if (!plan) throw new Error(`计划文件读取失败：${planFile}`)
  if (plan.root && isDir(plan.root)) root = plan.root
  const product = plan.product || found.product
  const paths = perfPaths(root, product)
  ensureSkeleton(paths)
  const registry = loadRegistry(paths)
  const envStore = loadEnvStore(paths)
  const envName = plan.envName || '主环境'
  const stored = envStore[envName] ? clone(envStore[envName]) : { name: envName, headers: {}, authType: plan.auth?.type || 'none' }
  stored.name = envName
  stored.headers = { ...(stored.headers || {}) }
  stored.authType = normalizeAuth(args.authType ?? plan.auth?.type ?? stored.authType ?? 'none')
  if (args.account !== undefined) stored.account = String(args.account)
  if (args.password !== undefined) stored.password = String(args.password)
  if (args.token !== undefined) stored.token = String(args.token)
  if (args.headers !== undefined) Object.assign(stored.headers, normalizeHeaders(args.headers))
  for (const k of ['dbHost', 'dbPort', 'dbName', 'dbSchema', 'dbUser', 'dbPassword']) {
    if (args[k] !== undefined) stored[k] = String(args[k])
  }
  if (args.dataReady !== undefined) plan.dataReady = args.dataReady === true
  if (args.dataChecks !== undefined) plan.dataChecks = Array.isArray(args.dataChecks) ? args.dataChecks : plan.dataChecks
  if (args.prepareData !== undefined) plan.prepareData = args.prepareData === true
  if (args.dataPrepSqlFile !== undefined) plan.dataPrepSqlFile = args.dataPrepSqlFile ? path.resolve(root, String(args.dataPrepSqlFile)) : ''
  if (args.postChecks !== undefined) plan.postChecks = Array.isArray(args.postChecks) ? args.postChecks : plan.postChecks
  if (args.warmupSec !== undefined) plan.warmupSec = Math.max(0, Math.round(numOrUndef(args.warmupSec) ?? 0))
  if (args.stability !== undefined) plan.stability = normalizeStabilityConfig(args.stability)
  if (args.autoSaveBaseline !== undefined) plan.autoSaveBaseline = args.autoSaveBaseline !== false
  for (const k of ['observability', 'frontendMetrics']) {
    if (args[k] !== undefined) plan[k] = String(args[k] || '')
  }
  if (!stored.account && plan.auth?.account) stored.account = plan.auth.account
  stored.updatedAt = new Date().toISOString()
  envStore[envName] = stored
  saveEnvStore(paths, envStore)
  writeEnvConfigJson(paths, stored)
  const regEnv = findRegisteredEnv(registry, envName)
  upsertEnv(envStore, registry, paths, stored, regEnv)
  saveRegistry(paths, registry)

  const doc = doctor({ jmeterHome: args.jmeterHome || plan.jmeterHome, javaHome: args.javaHome || plan.javaHome })
  const software = { jmeter: doc.jmeter, java: doc.java, node: process.version, pluginVersion: PLUGIN_VERSION }
  const hardware = collectHardware()
  writeJson(path.join(paths.perfDir, 'hardware.json'), { hardware, software })
  fs.writeFileSync(paths.hardwareMd, renderHardwareMd(hardware, software), 'utf8')
  if (!plan.loadgenRecommendation) {
    plan.loadgenRecommendation = recommendLoadgenThreads(hardware, plan.loadgenThreadsLimit)
  }
  if (plan.autoRetryOnOverload === undefined) plan.autoRetryOnOverload = plan.scenario !== 'soak'

  // 运行前校验
  const problems = []
  if (!Array.isArray(plan.steps) || !plan.steps.length) problems.push('计划里没有目标 URL/steps，请重新 perf_plan 并提供 url')
  for (const s of plan.steps || []) {
    try { parseTargetUrl(s.url) } catch (error) { problems.push(`步骤 URL 不合法：${error.message}`) }
  }
  const authType = normalizeAuth(plan.auth?.type || stored.authType || 'none')
  const hasAuthHeader = Object.keys(stored.headers || {}).some((k) => k.toLowerCase() === 'authorization' && stored.headers[k])
  if (authType === 'basic' && !hasAuthHeader) {
    if (!stored.account) problems.push('缺少 Basic 认证用户名：请传 account 或重新 perf_plan 时提供')
    if (!stored.password) problems.push('缺少 Basic 认证密码：请传 password（或 headers 中直接给 Authorization）')
  }
  if (authType === 'bearer' && !hasAuthHeader && !stored.token) {
    problems.push('缺少 Bearer Token：请传 token（或 headers.Authorization）')
  }
  if (plan.csvFile && !isFile(plan.csvFile)) {
    problems.push(`参数化 CSV 不存在：${plan.csvFile}（请重新准备文件并重新 perf_plan）`)
  }
  if (!doc.ok) problems.push(...doc.errors)
  if (problems.length) {
    throw new Error(`无法执行性能测试：\n- ${problems.join('\n- ')}`)
  }
  const script = exportPlanScript({ paths, plan, env: stored, jmeterVersion: doc.jmeter?.version })
  return {
    root, product, paths, registry, envStore, env: stored, plan, stages: plan.stages,
    hardware, software, doctor: doc, envName, missing: [], confirmItems: [], ready: true, script,
  }
}

function buildRuntime(plan, env, options = {}) {
  const lenient = Boolean(options.lenient)
  const headers = { ...(env.headers || {}), ...(plan.headers || {}) }
  const secretProps = {}
  const authType = normalizeAuth(plan.auth?.type || env.authType || 'none')
  const hasAuthHeader = Object.keys(headers).some((k) => k.toLowerCase() === 'authorization' && headers[k])
  if (!hasAuthHeader) {
    if (authType === 'bearer') {
      const token = env.token
      if (!token && !lenient) throw new Error('缺少 Bearer Token：请在 perf_plan/perf_run 中提供 token')
      headers.Authorization = 'Bearer ${__P(perfToken,)}'
      if (token) secretProps.perfToken = token
    } else if (authType === 'basic') {
      const user = env.account || plan.auth?.account
      const pass = env.password
      if ((!user || !pass) && !lenient) throw new Error('缺少 Basic 认证账号或密码：请提供 account/password')
      headers.Authorization = 'Basic ${__base64Encode(${__P(perfUser,)}:${__P(perfPass,)})}'
      if (user) secretProps.perfUser = user
      if (pass) secretProps.perfPass = pass
    }
  }
  let i = 0
  for (const [k, v] of Object.entries(headers)) {
    if (isSensitiveHeader(k) && !String(v).includes('${__P(')) {
      const key = `perfSecret${i}`
      i += 1
      if (v !== '') secretProps[key] = v
      headers[k] = `\${__P(${key},)}`
    }
  }
  const steps = plan.steps.map((s) => ({ ...s, headers: { ...headers, ...(s.headers || {}) } }))
  return { plan: { ...plan, steps, headers }, secretProps }
}

function psQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`
}

/** 生成可导入 JMeter GUI 的 .jmx（非敏感参数全部内联；凭据只留 ${__P(...)} 占位符）+ 一键导入启动器。 */
export function exportPlanScript({ paths, plan, env, jmeterVersion }) {
  ensureDir(paths.scriptDir)
  const runtime = buildRuntime(plan, env, { lenient: true })
  let bakedCsvPath = ''
  if (plan.csvFile && isFile(plan.csvFile)) {
    const target = path.join(paths.scriptDir, `${plan.planId}-data.csv`)
    fs.copyFileSync(plan.csvFile, target)
    bakedCsvPath = target
  }
  const scriptJmeterVersion = String(jmeterVersion || plan.jmeterVersion || '5.6.3')
  const jmx = buildJmx(runtime.plan, plan.stages || [], bakedCsvPath || null, {
    ...(bakedCsvPath ? { bakedCsvPath } : {}),
    jmeterVersion: scriptJmeterVersion,
  })
  const jmxPath = path.join(paths.scriptDir, `${plan.planId}.jmx`)
  fs.writeFileSync(jmxPath, jmx, 'utf8')

  const ps1Path = path.join(paths.scriptDir, `${plan.planId}-open.ps1`)
  const launcherPath = path.join(paths.scriptDir, `${plan.planId}-一键导入.cmd`)
  const cliPath = path.join(HERE, 'cli.js')
  const ps1 = [
    '$ErrorActionPreference = "Stop"',
    `$node = ${psQuote(process.execPath)}`,
    `$cli = ${psQuote(cliPath)}`,
    `& $node $cli gui --root ${psQuote(paths.root)} --product ${psQuote(paths.product)} --planId ${psQuote(plan.planId)}`,
    'if ($LASTEXITCODE -ne 0) { Read-Host "按 Enter 退出" }',
    '',
  ]
  // Windows PowerShell 5 需要 BOM 才能正确识别 UTF-8 中文路径
  fs.writeFileSync(ps1Path, `\uFEFF${ps1.join('\r\n')}`, 'utf8')
  const cmd = [
    '@echo off',
    `powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0${path.basename(ps1Path)}"`,
    'if errorlevel 1 pause',
    '',
  ]
  // .cmd 内容纯 ASCII（靠 %~dp0 传递中文路径），避免 cmd 代码页把中文路径读坏
  fs.writeFileSync(launcherPath, cmd.join('\r\n'), 'ascii')
  updateScriptReadme(paths)
  return {
    jmxPath, launcherPath, ps1Path, csvPath: bakedCsvPath,
    jmeterVersion: scriptJmeterVersion, generatedAt: new Date().toISOString(),
  }
}

function updateScriptReadme(paths) {
  const lines = []
  lines.push('# 性能测试 · JMeter 脚本（可导入 / 一键导入）', '')
  lines.push('> 每轮性能测试的计划都会在这里生成可直接用 JMeter GUI 打开的 `.jmx`：')
  lines.push('> 线程组、并发、时长、URL/方法/请求头/请求体、断言、CSV 参数化等**非敏感配置已内联**；')
  lines.push('> Basic/Bearer/Token/Cookie 等凭据不写入脚本，只保留 `${__P(...)}` 占位符（明文只存在 `../环境与账密.md`）。')
  lines.push('> **脚本版本**：执行前插件会先检测本机 JMeter —— 检测到则按本机版本执行并生成对应版本标记（`jmeter="..."`）的脚本；')
  lines.push('> 未检测到本机 JMeter 时使用插件内置 JMeter 5.6.3，生成通用可导入脚本。第三方 JMeter 插件/language 特性未使用，HTTP 压测、断言、CSV、定时器均为 JMeter 标准组件。')
  lines.push('> 压缩包之外的整个文件夹可直接拷走，但 CSV 参数化脚本里记录的是本机绝对路径，换机器请重新生成或修改 CSV 路径。', '')
  lines.push('## 两种导入方式', '')
  lines.push('1. **一键导入（推荐）**：双击 `脚本/<计划ID>-一键导入.cmd` —— 自动启动 JMeter GUI 加载 `.jmx`，并从 `../环境与账密.md` 临时注入凭据（不落脚本文件）。关闭 JMeter 后临时凭据文件自动清理。')
  lines.push('2. **手动导入**：JMeter GUI → File → Open → 选择 `脚本/<计划ID>.jmx`。**无鉴权/无敏感请求头**的计划可直接运行；带鉴权/敏感请求头的计划请改用一键导入，或自行在 JMeter 的 `bin/user.properties` 里配置脚本引用的属性（`perfToken` / `perfUser` + `perfPass` / `perfSecretN`，对应关系可看 `../环境与账密.md`）。', '')
  lines.push('> 说明：一键导入调用的 CLI 会先校验计划与凭据，再执行 `jmeter -t <jmx> -q <临时属性文件>`（GUI 模式，不自动开跑，需你在 JMeter 里点 ▶ 运行）。', '')
  lines.push('## 脚本清单', '')
  let files = []
  try {
    files = fs.readdirSync(paths.scriptDir).filter((n) => n.endsWith('.jmx')).sort().reverse()
  } catch { /* 忽略 */ }
  if (!files.length) {
    lines.push('（暂无脚本 —— 先调用 `perf_plan` 生成计划）')
  } else {
    lines.push('| 计划 ID | 场景 | 并发 | 总时长 | 脚本 | 脚本 JMeter 版本 | 一键导入 | 生成时间 |')
    lines.push('| --- | --- | ---: | ---: | --- | --- | --- | --- |')
    for (const f of files) {
      const id = f.replace(/\.jmx$/i, '')
      const p = readJson(path.join(paths.planDir, `${id}.json`), null)
      const launcher = `${id}-一键导入.cmd`
      const hasLauncher = isFile(path.join(paths.scriptDir, launcher))
      const jmxHead = readText(path.join(paths.scriptDir, f), '')
      const versionMatch = jmxHead.match(/<jmeterTestPlan[^>]*\sjmeter="([^"]+)"/)
      lines.push(`| ${id} | ${p?.scenarioLabel || p?.scenario || '—'} | ${p?.maxThreads ?? p?.threads ?? '—'} | ${p?.durationSec ?? '—'}s | [${f}](${f}) | ${versionMatch ? versionMatch[1] : '—'} | ${hasLauncher ? `[双击导入](${launcher})` : '—'} | ${p?.createdAt ? humanTime(p.createdAt) : '—'} |`)
    }
  }
  lines.push('')
  fs.writeFileSync(path.join(paths.scriptDir, 'README.md'), lines.join('\n'), 'utf8')
}

function updateReadme(paths, runs) {
  const list = Array.isArray(runs) ? runs : []
  const lines = []
  lines.push(`# 性能测试 · ${paths.product}`)
  lines.push('')
  lines.push('> 本目录由 `dsh-perf-test-framework` 维护。**同一产品的并发 / 负载 / 压力 / 稳定性测试报告与证据都归档在这里**，不散落到模块目录。')
  lines.push('')
  lines.push('## 怎么触发')
  lines.push('')
  lines.push('在会话里说「进行性能测试 / 压测 / 并发测试 / 负载测试 / 压力测试 / 稳定性测试」，插件会：')
  lines.push('')
  lines.push('1. `perf_plan`：先列出前置条件（目标 URL、环境、账号/鉴权、并发、时长、SLA 等），体检 Java/JMeter/硬件与目标连通性，给出**预计执行耗时**；')
  lines.push('2. 用户确认后 `perf_run`：调用本机 JMeter（非 GUI）执行，生成 Markdown 报告 + JMeter 官方 HTML Dashboard + 优化建议；')
  lines.push('3. 结果按运行 ID 归档到本目录，可随时 `perf_status` 查看历史。')
  lines.push('')
  lines.push('## 目录结构')
  lines.push('')
  lines.push('```')
  lines.push('_性能测试/')
  lines.push('├── README.md                本说明 + 历史测试记录')
  lines.push('├── 环境与账密.md             环境入口、账号、口令/Token（明文只在这里）')
  lines.push('├── 硬件信息.md               最近一次压测机硬件/软件快照')
  lines.push('├── 性能测试登记.json         机器可读登记（不含密码）')
  lines.push('├── 环境配置/<环境>.json      非敏感环境配置（凭据掩码）')
  lines.push('├── 计划/<planId>.json        测试计划（不含密码/Token）')
  lines.push('├── 脚本/<planId>.jmx        可导入 JMeter GUI 的脚本（非敏感配置已内联，凭据为属性占位符）')
  lines.push('├── 脚本/<planId>-一键导入.cmd  双击一键导入 JMeter GUI（自动临时注入凭据）')
  lines.push('├── 脚本/<planId>-data.csv    CSV 参数化数据副本（如有）')
  lines.push('├── 基线/<环境+接口哈希>.json  benchmark 保存的基线（另有 基线/历史/ 版本）')
  lines.push('├── 数据准备/                 dataChecks / 造数 SQL / postChecks 执行记录')
  lines.push('├── 报告/<runId>-性能测试报告.md')
  lines.push('└── 数据/<runId>/             JMX / JTL / jmeter.log / html / summary.json / hardware.json / loadgen-samples.json')
  lines.push('```')
  lines.push('')
  lines.push('## 历史测试记录')
  lines.push('')
  if (list.length) {
    lines.push('| 运行 ID | 时间 | 场景 | 最大并发 | 吞吐(req/s) | P95(ms) | 错误率 | 结论 | 报告 |')
    lines.push('| --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- |')
    for (const r of [...list].reverse().slice(0, 100)) {
      const report = r.report ? `[查看](${r.report})` : '—'
      lines.push(`| ${r.runId} | ${r.startedAtLocal || r.startedAt || ''} | ${r.scenarioLabel || r.scenario || ''} | ${r.threads ?? '—'} | ${r.metrics?.throughputRps ?? '—'} | ${r.metrics?.p95Ms ?? '—'} | ${r.metrics?.errorRatePct ?? '—'}% | ${r.verdict?.label || r.status || ''} | ${report} |`)
    }
  } else {
    lines.push('（暂无测试记录）')
  }
  lines.push('')
  lines.push('> 注意：`环境与账密.md` 含明文凭据，仅用于本机压测；不要提交到代码库或外发。')
  lines.push('')
  fs.writeFileSync(paths.readme, lines.join('\n'), 'utf8')
}

function upsertRun(registry, entry) {
  const i = registry.runs.findIndex((r) => r && r.runId === entry.runId)
  if (i >= 0) registry.runs[i] = entry
  else registry.runs.push(entry)
}

function relativeOf(paths, file) {
  return path.relative(paths.perfDir, file).replace(/\\/g, '/')
}

function writeFailureReport({ paths, plan, run, reason, logTail, hardware, software }) {
  const lines = []
  lines.push(`# ${plan.product} · 性能测试执行失败报告`, '')
  lines.push(`- **运行 ID**：${run.runId}`)
  lines.push(`- **计划 ID**：${plan.planId}`)
  lines.push(`- **时间**：${run.startedAtLocal} ~ ${run.finishedAtLocal}`)
  lines.push(`- **场景**：${scenarioLabel(plan.scenario)}，最大并发 ${plan.maxThreads}`)
  lines.push(`- **失败原因**：${reason}`)
  lines.push('')
  lines.push('## 已排查方向')
  lines.push('')
  lines.push('- 目标连通性（TCP 连接）、Java/JMeter 环境体检结果见下方与执行日志；')
  lines.push('- 若为 401/403/404：属压测配置/凭据/路径问题，修正后重新 `perf_plan` → `perf_run`；')
  lines.push('- 若为连接超时/拒绝：检查网络、目标端口、防火墙、服务是否启动；')
  lines.push('- 若为 JMeter 启动失败：确认 JMETER_HOME、JAVA_HOME 与磁盘/内存。')
  lines.push('')
  lines.push('## 目标与环境')
  lines.push('')
  lines.push(`- 目标：${plan.steps.map((s) => `${s.method} ${s.url}`).join('；')}`)
  lines.push(`- 压测机：${hardware.hostname || '—'} ｜ ${hardware.osCaption || hardware.platformLabel || ''} ｜ ${hardware.cpu?.logicalCores ?? '—'} 逻辑核 ｜ ${hardware.memory?.totalGB ?? '—'} GB`)
  lines.push(`- JMeter：${software.jmeter?.version || '未检测到'} ｜ Java：${software.java?.version || '未检测到'}`)
  lines.push('')
  if (logTail) {
    lines.push('## 执行日志尾部（截断）')
    lines.push('')
    lines.push('```text')
    lines.push(tailOf(logTail, 1500))
    lines.push('```')
    lines.push('')
  }
  lines.push('## 产物')
  lines.push('')
  lines.push(`- 数据目录：\`${run.runDir}\``)
  if (isFile(path.join(run.runDir, 'test-plan.jmx'))) lines.push(`- JMX：\`${path.join(run.runDir, 'test-plan.jmx')}\``)
  if (isFile(path.join(run.runDir, 'jmeter.log'))) lines.push(`- JMeter 日志：\`${path.join(run.runDir, 'jmeter.log')}\``)
  lines.push('')
  const md = lines.join('\n')
  fs.writeFileSync(run.reportFile, md, 'utf8')
  return md
}

function registerAndFinish(ctx, runEntry) {
  const { paths, registry } = ctx
  upsertRun(registry, runEntry)
  saveRegistry(paths, registry)
  updateReadme(paths, registry.runs)
}

/** 按目标最大线程数等比例缩放各阶段（保持阶梯形状与各阶段时长不变）。 */
function scaleStagesForMax(stages, targetMax) {
  const list = Array.isArray(stages) && stages.length ? stages : [{ threads: targetMax, durationSec: 1, rampUpSec: 0 }]
  const origMax = Math.max(...list.map((s) => Number(s.threads) || 1))
  const factor = targetMax / origMax
  const scaled = list.map((s) => ({
    ...s,
    threads: Math.max(1, Math.round((Number(s.threads) || 1) * factor)),
    rampUpSec: Math.min(Number(s.rampUpSec) || 0, Number(s.durationSec) || 1),
  }))
  const maxIdx = scaled.reduce((best, s, i) => (s.threads > scaled[best].threads ? i : best), 0)
  scaled[maxIdx].threads = targetMax
  return scaled
}

/**
 * 评估压测机容量是否被超出，并给出推荐复测线程数。
 * · 线程数 > 推荐上限 → 超限（建议降到推荐上限）；
 * · 压测机 CPU/内存实际饱和 → 即使线程数在推荐范围内，也按实测资源折算更低线程数。
 */
function evaluateLoadgenCapacity(plan, recommendation, resourceSummary, loadgenSaturated) {
  const current = Math.max(1, Number(plan.maxThreads) || 1)
  const max = Math.max(1, Number(recommendation?.max) || current)
  const overRecommended = current > max
  const saturated = Boolean(loadgenSaturated)
  const peakCpu = Math.max(Number(resourceSummary?.cpuMaxPct) || 0, Number(resourceSummary?.cpuAvgPct) || 0)
  const peakMem = Math.max(Number(resourceSummary?.memMaxPct) || 0, Number(resourceSummary?.memMinFreeGB) < 0.3 ? 95 : 0)
  let suggested = null
  if (overRecommended) {
    suggested = max
  } else if (saturated) {
    const peak = Math.max(peakCpu, peakMem)
    const factor = peak > 0 ? Math.min(0.8, 70 / peak) : 0.7
    suggested = Math.floor(current * factor)
  }
  if (suggested !== null) {
    suggested = Math.max(1, Math.min(current - 1, suggested))
    if (suggested >= current) suggested = null
  }
  return {
    currentThreads: current,
    overRecommended,
    loadgenSaturated: saturated,
    peakCpuPct: peakCpu,
    peakMemPct: peakMem,
    suggestedThreads: suggested,
    shouldRetry: Boolean(suggested && suggested < current),
  }
}

function endpointsSignature(plan) {
  return (plan.steps || []).map((s) => `${s.method} ${s.url}`).sort().join('|')
}

function baselineKey(plan) {
  const hash = crypto.createHash('sha1').update(`${plan.envName}|${endpointsSignature(plan)}`).digest('hex').slice(0, 10)
  return `${safeSegment(plan.envName, 'env')}-${hash}`
}

function baselineFile(paths, plan) {
  return path.join(paths.baselineDir, `${baselineKey(plan)}.json`)
}

function metricDelta(name, base, current, higherIsBetter, thresholdPct = 10) {
  const b = Number(base); const c = Number(current)
  if (!Number.isFinite(b) || !Number.isFinite(c)) return { name, base: b, current: c, deltaPct: null, judge: '—' }
  let deltaPct = b === 0 ? (c === 0 ? 0 : null) : round(((c - b) / Math.abs(b)) * 100, 1)
  let judge = '持平'
  if (b === 0 && c > 0) judge = higherIsBetter ? '改善' : '变差'
  else if (deltaPct !== null) {
    if (higherIsBetter) judge = deltaPct > thresholdPct ? '改善' : deltaPct < -thresholdPct ? '变差' : '持平'
    else judge = deltaPct > thresholdPct ? '变差' : deltaPct < -thresholdPct ? '改善' : '持平'
  }
  return { name, base: b, current: c, deltaPct, judge }
}

/** 相对基准（benchmark）做对比：响应时间越低越好，吞吐越高越好，错误率越低越好。 */
function compareToBaseline(baseline, summary) {
  const base = baseline.metrics || {}
  const cur = summary.metrics || {}
  const rows = [
    metricDelta('平均时延(ms)', base.avgMs, cur.avgMs, false),
    metricDelta('P95 时延(ms)', base.p95Ms, cur.p95Ms, false),
    metricDelta('P99 时延(ms)', base.p99Ms, cur.p99Ms, false),
    metricDelta('吞吐(req/s)', base.throughputRps, cur.throughputRps, true),
    metricDelta('错误率(%)', base.errorRatePct, cur.errorRatePct, false),
  ]
  const labelRows = []
  for (const curLabel of summary.labels || []) {
    const baseLabel = (baseline.labels || []).find((l) => l.label === curLabel.label)
    if (baseLabel) {
      labelRows.push({ label: curLabel.label, ...metricDelta(`${curLabel.label} P95(ms)`, baseLabel.p95Ms, curLabel.p95Ms, false) })
    }
  }
  const relevant = rows.filter((r) => ['P95 时延(ms)', '吞吐(req/s)', '错误率(%)'].includes(r.name))
  const worse = relevant.filter((r) => r.judge === '变差').length
  const better = relevant.filter((r) => r.judge === '改善').length
  const verdict = better > 0 && worse > 0 ? 'mixed' : worse > 0 ? 'regressed' : better > 0 ? 'improved' : 'stable'
  const verdictLabel = { mixed: '有改善也有退化', regressed: '劣于基线', improved: '优于基线', stable: '基本持平' }[verdict]
  return {
    baselineRunId: baseline.runId || null,
    baselineCapturedAt: baseline.capturedAt || null,
    baselineScenario: baseline.scenario || null,
    baselineReport: baseline.reportRel || null,
    rows, labelRows, verdict, verdictLabel,
  }
}

function saveBaselineFile(paths, plan, summary, run, reportFile) {
  const file = baselineFile(paths, plan)
  const data = {
    schema: 'dsh-perf-baseline/1',
    key: baselineKey(plan),
    envName: plan.envName,
    scenario: plan.scenario,
    scenarioLabel: plan.scenarioLabel || scenarioLabel(plan.scenario),
    planId: plan.planId,
    runId: run.runId,
    capturedAt: new Date().toISOString(),
    endpoints: (plan.steps || []).map((s) => `${s.method} ${s.url}`),
    metrics: summary.metrics,
    labels: summary.labels || [],
    sla: plan.sla || null,
    reportRel: relativeOf(paths, reportFile),
  }
  writeJson(file, data)
  writeJson(path.join(paths.baselineHistoryDir, `${baselineKey(plan)}-${run.runId}.json`), data)
  return file
}

/** 容量水位 / 可扩展性线性度（基于各阶段实测）。 */
function computeStageInsights(plan, summary) {
  const stages = (summary.stages || []).filter((s) => s.samples > 0)
  const result = {}
  if (['capacity', 'scalability', 'stress', 'load'].includes(plan.scenario) && stages.length) {
    const sla = plan.sla && typeof plan.sla === 'object' ? plan.sla : {}
    const errLimit = Number.isFinite(Number(sla.errorRatePct)) ? Number(sla.errorRatePct) : 1
    const lim = (k) => (Number.isFinite(Number(sla[k])) && Number(sla[k]) > 0 ? Number(sla[k]) : null)
    const stageSafe = (s) => {
      if (!s || !(s.samples > 0)) return false
      if (s.errorRatePct > errLimit) return false
      const p95 = lim('p95Ms'); if (p95 !== null && s.p95Ms > p95) return false
      const p99 = lim('p99Ms'); if (p99 !== null && s.p99Ms > p99) return false
      const avg = lim('avgMs'); if (avg !== null && s.avgMs > avg) return false
      const minRps = lim('minRps'); if (minRps !== null && s.throughputRps < minRps) return false
      return true
    }
    const safe = stages.filter(stageSafe)
    const maxSafe = safe.reduce((best, s) => ((s.threads ?? 0) > (best?.threads ?? -1) ? s : best), null)
    const breach = stages.find((s) => !stageSafe(s))
    if (plan.scenario === 'capacity' || plan.scenario === 'scalability') {
      result.capacity = {
        maxSafeThreads: maxSafe?.threads ?? null,
        maxSafeThroughputRps: maxSafe?.throughputRps ?? null,
        maxSafeP95Ms: maxSafe?.p95Ms ?? null,
        maxSafeP99Ms: maxSafe?.p99Ms ?? null,
        maxSafeAvgMs: maxSafe?.avgMs ?? null,
        watermarkThreads: maxSafe ? Math.max(1, Math.floor(maxSafe.threads * 0.8)) : null,
        breachStage: breach ? {
          index: breach.index, threads: breach.threads, samples: breach.samples,
          errorRatePct: breach.errorRatePct, p95Ms: breach.p95Ms, p99Ms: breach.p99Ms,
          avgMs: breach.avgMs, throughputRps: breach.throughputRps,
        } : null,
        note: `容量水位 = 满足 SLA 的最高阶段（错误率阈值 ${errLimit}%${lim('p95Ms') !== null ? `、P95 ≤ ${lim('p95Ms')}ms` : ''}${lim('p99Ms') !== null ? `、P99 ≤ ${lim('p99Ms')}ms` : ''}${lim('avgMs') !== null ? `、平均 ≤ ${lim('avgMs')}ms` : ''}${lim('minRps') !== null ? `、吞吐 ≥ ${lim('minRps')} req/s` : ''}${Number.isFinite(Number(sla.errorRatePct)) ? '' : '；未设错误率 SLO，以 1% 兜底'}）；建议按 70–80% 水位配置并留余量`,
      }
    }
    if (plan.scenario === 'scalability' && stages.length >= 2) {
      const first = stages[0]
      result.linearity = stages.slice(1).map((s) => {
        const threadRatio = first.threads ? s.threads / first.threads : null
        const expected = first.throughputRps * (threadRatio || 1)
        return {
          stage: s.index, threads: s.threads, throughputRps: s.throughputRps,
          threadRatio: threadRatio === null ? null : round(threadRatio, 2),
          expectedThroughputRps: round(expected, 2),
          efficiencyPct: expected > 0 ? round((s.throughputRps / expected) * 100, 1) : null,
        }
      })
    }
  }
  return result
}

async function runPerformanceCore(args, exec) {
  let ctx
  let envOverride = false
  if (args.planId) {
    ctx = await loadPlanContext(args, exec)
  } else {
    ctx = await preparePlan(args, exec)
    envOverride = true
  }
  const { paths, plan, env, stages, doctor: doc, hardware, software, registry } = ctx
  const loadgenRec = plan.loadgenRecommendation || recommendLoadgenThreads(hardware, plan.loadgenThreadsLimit)
  plan.loadgenRecommendation = loadgenRec
  const autoRetryEnabled = args.autoRetryOnOverload === false
    ? false
    : (args.autoRetryOnOverload === true ? true : plan.autoRetryOnOverload !== false)
  if (!envOverride) {
    // 计划模式下也确保环境已写入登记
    upsertEnv(ctx.envStore, registry, paths, env, findRegisteredEnv(registry, env.name))
    saveRegistry(paths, registry)
  }
  if (ctx.missing?.length) {
    throw new Error(`前置条件未齐，先补齐：\n- ${ctx.missing.map((m) => `${m.field}: ${m.question}`).join('\n- ')}`)
  }
  if (!ctx.ready) {
    throw new Error(`执行环境未就绪：${(ctx.doctor?.errors || []).join('；') || '请检查 JAVA_HOME / JMETER_HOME'}`)
  }
  if (plan.csvFile && !isFile(plan.csvFile)) throw new Error(`参数化 CSV 不存在：${plan.csvFile}`)

  // 测试数据前置条件：确认数据量可接受（dataReady）或核对 dataChecks；如已确认 prepareData 则先执行造数 SQL
  const db = dbConfigOf(env, args)
  let dataPrepResult = null
  let dataCheckResult = null
  if (plan.dataReady !== true) {
    if (plan.prepareData && plan.dataPrepSqlFile) {
      dataPrepResult = runDataPrepSql(db, plan.dataPrepSqlFile)
      try {
        writeJson(path.join(paths.dataPrepDir, `${plan.planId}-data-prep.json`), { ...dataPrepResult, at: new Date().toISOString() })
      } catch { /* 忽略日志写入失败 */ }
      if (!dataPrepResult.ok) throw new Error(`测试前数据准备失败：${dataPrepResult.error || '未知错误'}`)
    }
    if (!Array.isArray(plan.dataChecks) || plan.dataChecks.length === 0) {
      throw new Error('测试数据前置条件未满足：未传 dataReady:true 且没有 dataChecks。请重新 perf_plan 并确认测试数据量是否接近生产（或提供 dataChecks + 数据库配置/造数 SQL）。')
    }
    dataCheckResult = evaluateDataChecks(db, plan.dataChecks)
    try {
      writeJson(path.join(paths.dataPrepDir, `${plan.planId}-data-check.json`), { ...dataCheckResult, at: new Date().toISOString() })
    } catch { /* 忽略 */ }
    if (!dataCheckResult.ok) {
      const detail = dataCheckResult.error || dataCheckResult.items.filter((i) => !i.pass).map((i) => `${i.table} 实际 ${i.actual} 行 < 目标 ${i.minRows} 行`).join('；')
      throw new Error(`测试数据前置条件未满足：${detail}。请先准备数据（提供 dataPrepSqlFile 并传 prepareData:true 在测试前执行），或确认 dataReady:true 后重试。`)
    }
  }

  const runtime = buildRuntime(plan, env)
  // 刷新“可导入 JMeter GUI”的脚本与一键导入启动器
  const script = exportPlanScript({ paths, plan, env, jmeterVersion: doc.jmeter?.version })
  const runId = uniqueName(paths.dataDir, plan.planId)
  ensureDir(paths.dataDir)
  const runDir = path.join(paths.dataDir, runId)
  ensureDir(runDir)
  const htmlDir = path.join(runDir, 'html')
  const jtlPath = path.join(runDir, 'result.jtl')
  const jmxPath = path.join(runDir, 'test-plan.jmx')
  const logPath = path.join(runDir, 'jmeter.log')
  const consoleLogPath = path.join(runDir, 'jmeter-console.log')
  const reportFile = path.join(paths.reportDir, `${runId}-性能测试报告.md`)
  const summaryFile = path.join(runDir, 'summary.json')
  const hardwareFile = path.join(runDir, 'hardware.json')
  const loadgenFile = path.join(runDir, 'loadgen-samples.json')
  const runPlanFile = path.join(runDir, 'plan.json')
  const runJsonFile = path.join(runDir, 'run.json')

  // CSV 参数化：复制到 run 目录，避免执行期间源文件被改
  let csvPath = null
  if (plan.csvFile && isFile(plan.csvFile)) {
    csvPath = path.join(runDir, 'data.csv')
    fs.copyFileSync(plan.csvFile, csvPath)
  }
  writeJson(runPlanFile, { plan, envName: plan.envName, authType: env.authType || plan.auth?.type || 'none', note: '不含密码/Token；凭据只存于产品 _性能测试/环境与账密.md' })
  fs.writeFileSync(jmxPath, buildJmx(runtime.plan, stages, csvPath, { jmeterVersion: doc.jmeter?.version }), 'utf8')

  const startedAt = new Date()
  const run = {
    runId, planId: plan.planId, product: plan.product, envName: plan.envName,
    scenario: plan.scenario, scenarioLabel: scenarioLabel(plan.scenario),
    threads: plan.maxThreads, startedAt: startedAt.toISOString(), startedAtLocal: humanTime(startedAt),
    finishAt: null, finishedAt: null, finishedAtLocal: '',
    status: 'running', reportFile, runDir,
  }

  // 执行前 TCP 可达性检查
  const probes = []
  const seenHosts = new Set()
  for (const step of plan.steps) {
    const u = new URL(step.url)
    const key = `${u.hostname}:${u.port || (u.protocol === 'https:' ? 443 : 80)}`
    if (seenHosts.has(key)) continue
    seenHosts.add(key)
    probes.push(await probeTcp(step.url, 3000))
  }
  const failedProbe = probes.find((p) => !p.ok)
  if (failedProbe) {
    const finishedAt = new Date()
    run.finishedAt = finishedAt.toISOString()
    run.finishedAtLocal = humanTime(finishedAt)
    run.status = 'failed'
    run.error = `目标不可达：${failedProbe.host}:${failedProbe.port}（${failedProbe.error}）`
    run.actualSeconds = Math.round((finishedAt - startedAt) / 1000)
    writeJson(hardwareFile, { hardware, software })
    writeFailureReport({ paths, plan, run, reason: run.error, logTail: '', hardware, software })
    registerAndFinish(ctx, {
      runId, planId: plan.planId, envName: plan.envName, scenario: plan.scenario, scenarioLabel: run.scenarioLabel,
      startedAtLocal: run.startedAtLocal, finishedAtLocal: run.finishedAtLocal, status: 'failed', threads: plan.maxThreads,
      durationSec: plan.durationSec, estimateSeconds: plan.estimateSeconds, actualSeconds: run.actualSeconds,
      error: run.error, report: relativeOf(paths, reportFile), dataDir: relativeOf(paths, runDir), verdict: { kind: 'fail', label: '执行失败' },
      metrics: {}, updatedAt: new Date().toISOString(),
    })
    plan.status = 'failed'
    plan.lastRunId = runId
    plan.updatedAt = new Date().toISOString()
    writeJson(path.join(paths.planDir, `${plan.planId}.json`), plan)
    return {
      text: `# 性能测试执行失败\n\n- **运行 ID**：${runId}\n- **原因**：${run.error}\n- **失败报告**：\`${reportFile}\`\n\n请确认目标服务已启动、网络可达、端口正确，再重新运行。`,
      dataJson: JSON.stringify({ kind: 'perf_run', runId, planId: plan.planId, status: 'failed', error: run.error, reportPath: reportFile, dataDir: runDir }),
    }
  }

  // 先登记 running（后台模式立即返回、perf_status 可查进度；sync 模式执行中也可见）
  writeJson(runJsonFile, {
    ...run, durationSec: plan.durationSec, estimateSeconds: plan.estimateSeconds, threads: plan.maxThreads,
  })
  registerAndFinish(ctx, {
    runId, planId: plan.planId, envName: plan.envName, scenario: plan.scenario, scenarioLabel: run.scenarioLabel,
    startedAt: run.startedAt, startedAtLocal: run.startedAtLocal, finishedAt: null, finishedAtLocal: '', status: 'running',
    threads: plan.maxThreads, durationSec: plan.durationSec, estimateSeconds: plan.estimateSeconds, actualSeconds: 0,
    report: relativeOf(paths, reportFile), dataDir: relativeOf(paths, runDir),
    verdict: { kind: 'running', label: '运行中' }, metrics: {}, updatedAt: new Date().toISOString(),
  })
  if (typeof args.__onStarted === 'function') {
    try {
      args.__onStarted({
        runId, planId: plan.planId, product: plan.product, envName: plan.envName, scenario: plan.scenario,
        scenarioLabel: run.scenarioLabel, threads: plan.maxThreads, durationSec: plan.durationSec,
        estimateSeconds: plan.estimateSeconds, reportFile, runDir, scriptPath: script.jmxPath,
        launcherPath: script.launcherPath, paths, startedAt: run.startedAt, startedAtLocal: run.startedAtLocal,
      })
    } catch { /* 回调异常不影响压测执行 */ }
  }

  // 执行 JMeter + 资源采样
  const sampler = new ResourceSampler(1000).start()
  let jm
  const htmlCapable = supportsDashboard(doc.jmeter?.version)
  try {
    jm = await runJmeter({
      java: doc.java, jmeter: doc.jmeter, plan: { ...runtime.plan, stages }, stages,
      jmxPath, jtlPath, logPath, consoleLogPath, htmlDir, runDir,
      secretProps: runtime.secretProps, csvPath, supportsHtmlReport: htmlCapable,
    })
  } finally {
    // 若 runJmeter 抛错，也要停止采样
  }
  const resource = sampler.stop()
  const finishedAt = new Date()
  run.finishedAt = finishedAt.toISOString()
  run.finishedAtLocal = humanTime(finishedAt)
  run.actualSeconds = Math.max(1, Math.round((finishedAt - startedAt) / 1000))
  run.exitCode = jm.exitCode
  run.timedOut = jm.timedOut
  run.durationMs = jm.durationMs
  const heapThreads = Math.max(...stages.map((s) => Number(s.threads) || 1))
  run.heapMb = plan.heapMb || (heapThreads > 300 ? 2048 : heapThreads > 100 ? 1536 : 1024)

  writeJson(hardwareFile, { hardware, software })
  writeJson(loadgenFile, {
    intervalMs: resource.intervalMs, startedAt: resource.startedAt, stoppedAt: resource.stoppedAt,
    summary: resource.summary, samples: resource.samples,
  })

  // HTML Dashboard 兜底：若 -e -o 没生成，单独用 -g 生成
  let htmlNote = ''
  if (!htmlCapable) {
    htmlNote = `本机 JMeter ${doc.jmeter?.version || ''} 不支持 HTML Dashboard（-e -o），已跳过（Markdown 报告正常生成）`
  } else if (!isFile(path.join(htmlDir, 'index.html')) && isFile(jtlPath) && fs.statSync(jtlPath).size > 0) {
    const gen = await generateHtmlReport({ java: doc.java, jmeter: doc.jmeter, jtlPath, htmlDir, logPath, runDir })
    if (!isFile(path.join(htmlDir, 'index.html'))) htmlNote = `JMeter HTML 报告生成失败（exitCode=${gen.exitCode}）`
  }

  let summary = null
  let parseError = ''
  if (isFile(jtlPath) && fs.statSync(jtlPath).size > 0 && !jm.timedOut) {
    try {
      summary = analyzeJtl(jtlPath, { ...plan, stages })
    } catch (error) {
      parseError = String(error?.message || error)
    }
  }
  const failedRun = !summary || summary.empty || jm.spawnError
  if (failedRun) {
    let reason = jm.spawnError ? `JMeter 启动失败：${jm.spawnError}` : (parseError || (jm.timedOut ? '执行超时被终止' : 'JMeter 未产生有效 JTL 结果'))
    if (!jm.spawnError && !parseError && !jm.timedOut) reason += `（exitCode=${jm.exitCode}；请查看 jmeter.log）`
    run.status = 'failed'
    run.error = reason
    writeJson(runJsonFile, run)
    const logTail = readText(logPath, '') + '\n' + readText(consoleLogPath, '') + '\n' + jm.tail
    writeFailureReport({ paths, plan, run, reason, logTail, hardware, software })
    registerAndFinish(ctx, {
      runId, planId: plan.planId, envName: plan.envName, scenario: plan.scenario, scenarioLabel: run.scenarioLabel,
      startedAtLocal: run.startedAtLocal, finishedAtLocal: run.finishedAtLocal, status: 'failed', threads: plan.maxThreads,
      durationSec: plan.durationSec, estimateSeconds: plan.estimateSeconds, actualSeconds: run.actualSeconds,
      exitCode: jm.exitCode, error: reason, report: relativeOf(paths, reportFile), dataDir: relativeOf(paths, runDir),
      verdict: { kind: 'fail', label: '执行失败' }, metrics: {}, updatedAt: new Date().toISOString(),
    })
    plan.status = 'failed'
    plan.lastRunId = runId
    plan.updatedAt = new Date().toISOString()
    writeJson(path.join(paths.planDir, `${plan.planId}.json`), plan)
    return {
      text: `# 性能测试执行失败\n\n- **运行 ID**：${runId}\n- **原因**：${reason}\n- **失败报告**：\`${reportFile}\`\n- **JMeter 日志**：\`${logPath}\`\n\n查看日志尾部确认环境/脚本问题后重试。`,
      dataJson: JSON.stringify({ kind: 'perf_run', runId, planId: plan.planId, status: 'failed', error: reason, reportPath: reportFile, dataDir: runDir, logTail: tailOf(logTail, 800) }),
    }
  }

  run.status = 'completed'
  run.error = null
  const sameHost = plan.steps.some((s) => isSameHost(new URL(s.url).hostname))
  const hostname = new URL(plan.steps[0].url).hostname
  const loadgenSaturated = resource.summary.cpuMaxPct >= 90 || resource.summary.cpuAvgPct >= 80
    || resource.summary.memMinFreeGB < 0.3 || resource.summary.memMaxPct >= 95
  const sla = evaluateSla(summary, plan)
  const verdict = deriveVerdict({ summary, sla, resourceSummary: resource.summary, loadgenSaturated, sameHost })
  const { suggestions, generic } = generateSuggestions({
    summary, plan, resourceSummary: resource.summary, hardware, loadgenSaturated, sameHost, hostname,
  })
  const htmlIndexFile = isFile(path.join(htmlDir, 'index.html')) ? path.join(htmlDir, 'index.html') : ''
  const artifacts = {
    reportFile,
    runDir,
    jmxFile: jmxPath,
    jtlFile: jtlPath,
    htmlIndexFile,
    logFile: logPath,
    consoleLogFile: consoleLogPath,
    summaryFile,
    hardwareFile,
    loadgenFile,
    runPlanFile,
    runJsonFile,
  }
  summary.plan = {
    planId: plan.planId, envName: plan.envName, scenario: plan.scenario, maxThreads: plan.maxThreads,
    stages, sla: plan.sla || null, serverSpec: plan.serverSpec || '', csvFile: plan.csvFile || '',
  }
  summary.verdict = verdict
  summary.sla = sla
  summary.suggestions = suggestions
  summary.resource = resource.summary
  summary.sameHost = sameHost

  // 测试后业务正确性核对（concurrency 场景尤其重要：超卖/死锁/脏读/唯一约束等）
  let postCheckResult = null
  if (Array.isArray(plan.postChecks) && plan.postChecks.length) {
    postCheckResult = runPostChecks(db, plan.postChecks)
    try {
      writeJson(path.join(runDir, 'post-checks.json'), { ...postCheckResult, at: new Date().toISOString() })
    } catch { /* 忽略 */ }
  }
  const insights = computeStageInsights(plan, summary)
  const baselineBefore = readJson(baselineFile(paths, plan), null)
  const baselineComparison = baselineBefore ? compareToBaseline(baselineBefore, summary) : null
  let baselineSavedPath = null
  if (plan.scenario === 'benchmark' && plan.autoSaveBaseline !== false) {
    baselineSavedPath = saveBaselineFile(paths, plan, summary, run, reportFile)
  }
  summary.dataPrep = dataPrepResult
  summary.dataCheck = dataCheckResult
  summary.postChecks = postCheckResult
  summary.baseline = {
    comparison: baselineComparison,
    savedPath: baselineSavedPath ? relativeOf(paths, baselineSavedPath) : null,
  }
  summary.capacity = insights.capacity || null
  summary.linearity = insights.linearity || null
  summary.warmupSamples = summary.warmupSamples || 0
  writeJson(summaryFile, summary)

  const reportMd = renderReport({
    plan, summary, run, hardware, software, resource, sla, verdict, suggestions, generic, artifacts, sameHost,
  })
  fs.writeFileSync(reportFile, reportMd, 'utf8')

  // run.json（元数据）
  const runMeta = {
    ...run, summary: { metrics: summary.metrics, sla, verdict }, artifacts: Object.fromEntries(
      Object.entries(artifacts).map(([k, v]) => [k, relativeOf(paths, v)]),
    ), htmlNote: htmlNote || undefined, jmeterConsoleTail: tailOf(jm.tail, 800),
  }
  writeJson(runJsonFile, runMeta)

  const registryRun = {
    runId, planId: plan.planId, envName: plan.envName, scenario: plan.scenario, scenarioLabel: run.scenarioLabel,
    startedAt: run.startedAt, startedAtLocal: run.startedAtLocal, finishedAt: run.finishedAt, finishedAtLocal: run.finishedAtLocal,
    status: 'completed', threads: plan.maxThreads, durationSec: plan.durationSec,
    estimateSeconds: plan.estimateSeconds, actualSeconds: run.actualSeconds, exitCode: jm.exitCode,
    metrics: {
      samples: summary.metrics.samples, failed: summary.metrics.failed, errorRatePct: summary.metrics.errorRatePct,
      throughputRps: summary.metrics.throughputRps, avgMs: summary.metrics.avgMs, p95Ms: summary.metrics.p95Ms, p99Ms: summary.metrics.p99Ms,
    },
    sla: { configured: sla.configured, passed: sla.passed, failedCount: sla.failedCount },
    verdict, report: relativeOf(paths, reportFile), dataDir: relativeOf(paths, runDir),
    htmlReport: artifacts.htmlIndexFile ? relativeOf(paths, artifacts.htmlIndexFile) : '',
    ...(summary.stability ? {
      stability: {
        verdict: summary.stability.verdict, windowSec: summary.stability.windowSec,
        drift: summary.stability.drift || null, issueCount: summary.stability.issues?.length || 0,
      },
    } : {}),
    updatedAt: new Date().toISOString(),
  }
  registerAndFinish(ctx, registryRun)
  plan.status = 'completed'
  plan.lastRunId = runId
  plan.updatedAt = new Date().toISOString()
  writeJson(path.join(paths.planDir, `${plan.planId}.json`), plan)

  const text = renderRunSummaryText({ plan, run, summary, sla, verdict, suggestions, artifacts })
    + `\n\n## JMeter 脚本（可自行导入/一键导入）\n\n`
    + `- **可导入脚本**：\`${script.jmxPath}\`（JMeter GUI → File → Open 可直接打开；非敏感配置已内联）\n`
    + `- **一键导入**：双击 \`${script.launcherPath}\`（自动启动 JMeter GUI 并注入凭据；不把密码/Token 写进脚本）\n`
    + `- 脚本目录：\`${paths.scriptDir}\`（说明见 \`脚本/README.md\`）`
  const data = {
    kind: 'perf_run', status: 'completed', runId, planId: plan.planId, product: plan.product, envName: plan.envName,
    scenario: plan.scenario, scenarioLabel: run.scenarioLabel, threads: plan.maxThreads,
    estimateSeconds: plan.estimateSeconds, actualSeconds: run.actualSeconds,
    metrics: summary.metrics, stages: summary.stages, sla, verdict,
    stability: summary.stability || null,
    interfaces: summary.labels || [],
    endpoints: plan.steps.map((s) => ({ method: s.method, url: s.url, label: s.label })),
    loadgenRecommendation: loadgenRec,
    postChecks: postCheckResult,
    dataPrepResult, dataCheckResult,
    baselineComparison, baselineSavedPath: baselineSavedPath || null,
    capacity: summary.capacity, linearity: summary.linearity, warmupSamples: summary.warmupSamples,
    suggestions: suggestions.slice(0, 5), resource: resource.summary, sameHost,
    reportPath: reportFile, htmlReportPath: artifacts.htmlIndexFile || '', dataDir: runDir, summaryPath: summaryFile,
    scriptPath: script.jmxPath, launcherPath: script.launcherPath, scriptDir: paths.scriptDir,
    scriptJmeterVersion: script.jmeterVersion, jmeterVersion: doc.jmeter?.version || '', jmeterSource: doc.jmeter?.source || '',
    jmeterLocal: doc.jmeter?.source !== 'bundled', htmlNote: htmlNote || '',
    perfDir: paths.perfDir, exitCode: jm.exitCode,
  }

  // 压测机并发容量评估：线程数超过推荐上限，或实测压测机 CPU/内存饱和 → 提示并按推荐并发自动复测
  const capacity = evaluateLoadgenCapacity(plan, loadgenRec, resource.summary, loadgenSaturated)
  const autoRetry = {
    enabled: autoRetryEnabled,
    triggered: false,
    ...capacity,
    recommendedRange: loadgenRec,
    retry: null,
    error: null,
  }
  if (capacity.shouldRetry && autoRetryEnabled) {
    try {
      const retryArgs = {
        root: ctx.root,
        product: plan.product,
        env: plan.envName,
        steps: plan.steps,
        headers: plan.headers || {},
        scenario: plan.scenario,
        stages: scaleStagesForMax(plan.stages, capacity.suggestedThreads),
        threads: capacity.suggestedThreads,
        durationSec: plan.durationSec,
        thinkTimeMs: plan.thinkTimeMs,
        timeoutMs: plan.timeoutMs,
        connectTimeoutMs: plan.connectTimeoutMs,
        sla: plan.sla || undefined,
        serverSpec: plan.serverSpec || undefined,
        csvFile: plan.csvFile || undefined,
        csvIgnoreFirstLine: plan.csvIgnoreFirstLine,
        note: `${plan.note ? `${plan.note}；` : ''}自动复测：压测机并发超限（原 ${plan.maxThreads} → 推荐 ${capacity.suggestedThreads}）`,
        loadgenThreadsLimit: plan.loadgenThreadsLimit || undefined,
        autoRetryOnOverload: false,
        dataReady: plan.dataReady === true,
        dataChecks: plan.dataChecks || undefined,
        prepareData: false,
        dataPrepSqlFile: plan.dataPrepSqlFile || undefined,
        postChecks: plan.postChecks || undefined,
        warmupSec: plan.warmupSec || 0,
        stability: plan.stability || undefined,
        observability: plan.observability || undefined,
        frontendMetrics: plan.frontendMetrics || undefined,
        autoSaveBaseline: plan.autoSaveBaseline !== false,
        jmeterHome: args.jmeterHome,
        javaHome: args.javaHome,
      }
      const retryCtx = await preparePlan(retryArgs, exec)
      const retryRes = await runPerformance({
        root: ctx.root, product: plan.product, planId: retryCtx.plan.planId, autoRetryOnOverload: false,
      }, exec)
      const retryData = JSON.parse(retryRes.dataJson)
      autoRetry.retry = {
        planId: retryCtx.plan.planId,
        runId: retryData.runId || null,
        status: retryData.status || 'failed',
        threads: retryData.threads ?? capacity.suggestedThreads,
        reportPath: retryData.reportPath || null,
        scriptPath: retryData.scriptPath || null,
        launcherPath: retryData.launcherPath || null,
        metrics: retryData.metrics || null,
        verdict: retryData.verdict || null,
        error: retryData.error || null,
      }
      if (retryData.status === 'completed') autoRetry.triggered = true
      else autoRetry.error = retryData.error || '复测未完成'
    } catch (error) {
      autoRetry.error = String(error?.message || error)
    }
  }
  data.autoRetry = autoRetry
  data.effectiveRun = autoRetry.triggered
    ? {
      runId: autoRetry.retry.runId, planId: autoRetry.retry.planId, threads: autoRetry.retry.threads,
      reportPath: autoRetry.retry.reportPath, metrics: autoRetry.retry.metrics, verdict: autoRetry.retry.verdict,
    }
    : { runId, planId: plan.planId, threads: plan.maxThreads, reportPath: reportFile, metrics: summary.metrics, verdict }

  let finalText = text
  if (autoRetry.triggered) {
    const rr = autoRetry.retry
    const rm = rr.metrics || {}
    finalText = [
      '# 性能测试结果（检测到压测机并发超限，已按推荐并发自动复测）',
      '',
      `> ⚠️ 原设置线程数/并发数 **${plan.maxThreads}**${capacity.overRecommended ? ` 超过压测机经验推荐上限 ${loadgenRec.max}` : ''}${capacity.loadgenSaturated ? `；实测压测机资源达到饱和（CPU 峰值 ${resource.summary.cpuMaxPct}%、平均 ${resource.summary.cpuAvgPct}%、内存峰值 ${resource.summary.memMaxPct}%）` : ''}。原结果可能受压测机限制。`,
      `> 已按推荐并发 **${rr.threads}** 自动复测（同样接口/场景/时长）；**请以复测结果作为有效结论**。`,
      '',
      '## 推荐并发复测结果（有效结论）',
      '',
      `- **运行 ID**：${rr.runId} ｜ **线程数/并发数**：${rr.threads} ｜ **结论**：${rr.verdict?.label || rr.status}`,
      `- **关键指标**：吞吐 ${rm.throughputRps} req/s ｜ 平均 ${rm.avgMs} ms ｜ P95 ${rm.p95Ms} ms ｜ P99 ${rm.p99Ms} ms ｜ 错误率 ${rm.errorRatePct}%`,
      `- **报告**：\`${rr.reportPath}\``,
      `- **可导入脚本**：\`${rr.scriptPath || '—'}\``,
      '',
      `## 原始设置运行（${plan.maxThreads} 线程，结果可能受压测机限制，仅供参考）`,
      '',
      text,
    ].join('\n')
  } else if (capacity.overRecommended || capacity.loadgenSaturated) {
    const why = capacity.overRecommended
      ? `设置 ${plan.maxThreads} 线程超过压测机经验推荐上限 ${loadgenRec.max}（建议并发 ${capacity.suggestedThreads ?? loadgenRec.max}）`
      : `实测压测机资源接近上限（CPU 峰值 ${resource.summary.cpuMaxPct}%、内存峰值 ${resource.summary.memMaxPct}%）`
    const tail = capacity.suggestedThreads == null
      ? '当前线程数已经很低，无法再自动降低；请使用独立/分布式压测机后复测。'
      : autoRetryEnabled
        ? `已尝试自动按推荐并发 ${capacity.suggestedThreads} 复测，但未成功（${autoRetry.error || '未知原因'}）；请按推荐并发 ${capacity.suggestedThreads} 重测。`
        : `本次未自动复测（autoRetryOnOverload=false）；建议按推荐并发 ${capacity.suggestedThreads} 重测。`
    finalText = `# 性能测试结果（⚠️ 压测机并发超限）\n\n> ${why}。${tail}\n\n${text}`
  }
  return { text: finalText, dataJson: JSON.stringify(data) }
}

/**
 * perf_run 入口：
 *   · 默认同步执行（runPerformanceCore）并返回完整结果；
 *   · background=true 时立即返回 status=running、runId，JMeter 在当前 DSH 进程内继续执行；
 *     之后用 perf_status(runId) 查看进度/结果。用于 30/60 分钟稳定性测试，避免一次工具调用长时间阻塞。
 */
export async function runPerformance(args, exec) {
  if (args?.background !== true) return runPerformanceCore(args, exec)
  let resolveStarted
  let rejectStarted
  const startedPromise = new Promise((resolve, reject) => { resolveStarted = resolve; rejectStarted = reject })
  let started = null
  const coreArgs = {
    ...args,
    background: false,
    __onStarted: (info) => {
      started = info
      resolveStarted({ info })
    },
  }
  const runPromise = runPerformanceCore(coreArgs, exec)
  runPromise.then((result) => {
    if (!started) {
      resolveStarted({ immediateResult: result })
      return
    }
    try {
      const data = JSON.parse(result.dataJson)
      fs.writeFileSync(path.join(started.runDir, 'result.txt'), result.text, 'utf8')
      writeJson(path.join(started.runDir, 'result.json'), data)
    } catch { /* 结果落盘失败不影响已完成的压测与报告 */ }
  }, (error) => {
    const message = String(error?.message || error)
    if (!started) {
      rejectStarted(error)
      return
    }
    try {
      fs.appendFileSync(path.join(started.runDir, 'background-error.log'), `${new Date().toISOString()} ${message}\n`, 'utf8')
      const now = new Date()
      const runJsonPath = path.join(started.runDir, 'run.json')
      const run = readJson(runJsonPath, null)
      if (run) {
        run.status = 'failed'
        run.error = message
        run.finishedAt = now.toISOString()
        run.finishedAtLocal = humanTime(now)
        writeJson(runJsonPath, run)
      }
      const reg = loadRegistry(started.paths)
      const entry = reg.runs.find((r) => r && r.runId === started.runId)
      if (entry) {
        entry.status = 'failed'
        entry.error = message
        entry.verdict = { kind: 'fail', label: '执行失败' }
        entry.updatedAt = now.toISOString()
        saveRegistry(started.paths, reg)
        updateReadme(started.paths, reg.runs)
      }
    } catch { /* 后台失败记录失败不再抛出 */ }
  })
  const res = await startedPromise
  if (res.immediateResult) return res.immediateResult
  const info = res.info
  const lines = []
  lines.push('# 性能测试已启动（后台运行）')
  lines.push('')
  lines.push('- **状态**：running（JMeter 正在后台执行；本次工具调用已返回，不再阻塞）')
  lines.push(`- **运行 ID**：${info.runId} ｜ **计划 ID**：${info.planId} ｜ **场景**：${info.scenarioLabel}`)
  lines.push(`- **最大并发**：${info.threads} ｜ **计划时长**：${formatDuration(info.durationSec)} ｜ **预计总耗时**：${formatDuration(info.estimateSeconds)}`)
  lines.push(`- **环境 / 产品**：${info.envName} / ${info.product}`)
  lines.push(`- **报告（完成后生成）**：\`${info.reportFile}\``)
  lines.push(`- **证据目录**：\`${info.runDir}\``)
  lines.push(`- **可导入脚本**：\`${info.scriptPath}\`（一键导入：\`${info.launcherPath}\`）`)
  lines.push('')
  lines.push('## 下一步')
  lines.push(`- 用 \`perf_status\`（product="${info.product}", runId="${info.runId}"）查询进度；完成后状态为 completed，并返回指标、SLA 与稳定性判定。`)
  lines.push('- 后台任务在当前 DSH 进程内运行；退出/重启 DSH 会中断执行。需要断线后仍跑完，请使用上面的一键导入脚本在 JMeter GUI 中运行。')
  lines.push('- 稳定性测试（soak）完成后会在报告第三节给出时间窗趋势（平均/P95/P99/吞吐/错误率）与前/后段劣化判定。')
  return {
    text: lines.join('\n'),
    dataJson: JSON.stringify({
      kind: 'perf_run', status: 'running', background: true, runId: info.runId, planId: info.planId,
      product: info.product, envName: info.envName, scenario: info.scenario, scenarioLabel: info.scenarioLabel,
      threads: info.threads, durationSec: info.durationSec, estimateSeconds: info.estimateSeconds,
      startedAt: info.startedAt, startedAtLocal: info.startedAtLocal,
      reportPath: info.reportFile, dataDir: info.runDir, runJsonPath: path.join(info.runDir, 'run.json'),
      summaryPath: path.join(info.runDir, 'summary.json'),
      scriptPath: info.scriptPath, launcherPath: info.launcherPath,
      message: '后台运行中；用 perf_status(runId) 查询，完成后查看报告',
    }),
  }
}

/**
 * 一键导入：启动 JMeter GUI 并加载指定计划的 .jmx。
 * 凭据从 环境与账密.md 读取后写入临时 properties（os.tmpdir），GUI 关闭即删除；脚本本身不含明文凭据。
 * args.dryRun=true（或环境变量 DSH_PERF_GUI_DRY_RUN=1）只做校验与路径输出，不启动 GUI。
 */
export async function openInJmeter(args, exec) {
  if (!args?.planId) throw new Error('gui 需要 planId（先 perf_plan 生成计划）')
  const ctx = await loadPlanContext(args, exec)
  const { paths, plan, env, doctor: doc } = ctx
  const script = exportPlanScript({ paths, plan, env, jmeterVersion: doc.jmeter?.version })
  const runtime = buildRuntime(plan, env)
  const dryRun = args.dryRun === true || args.dryRun === 'true' || process.env.DSH_PERF_GUI_DRY_RUN === '1'
  const hasSecrets = Object.keys(runtime.secretProps).length > 0
  const lines = []
  lines.push('# 一键导入 JMeter GUI')
  lines.push('')
  lines.push(`- **计划 ID**：${plan.planId}`)
  lines.push(`- **可导入脚本**：\`${script.jmxPath}\``)
  lines.push(`- **一键导入启动器**：\`${script.launcherPath}\``)
  lines.push(`- **JMeter 运行时**：${doc.jmeter?.version || '—'}（${sourceLabel(doc.jmeter?.source)}）→ 脚本按该版本生成（\`jmeter="${script.jmeterVersion}"\`）`)
  lines.push(`- **凭据处理**：${hasSecrets ? '从 `_性能测试/环境与账密.md` 读取 → 写入系统临时 properties（GUI 关闭即删除）；脚本内只有 `${__P(...)}` 占位符' : '本计划无凭据/敏感头，脚本完全自包含'}`)
  if (args.dryRun !== undefined) lines.push('- 模式：dry-run（只校验与打印，不启动 GUI）')
  lines.push('')
  if (dryRun) {
    return {
      text: lines.join('\n') + `\n（dry-run）校验通过：\`${script.jmxPath}\` 已生成，一键导入启动器可双击运行。`,
      dataJson: JSON.stringify({
        status: 'dry-run', planId: plan.planId, jmxPath: script.jmxPath, launcherPath: script.launcherPath,
        scriptJmeterVersion: script.jmeterVersion, jmeterVersion: doc.jmeter?.version || '', jmeterSource: doc.jmeter?.source || '',
        propsInjected: hasSecrets, dryRun: true,
      }),
    }
  }
  const propsFile = hasSecrets ? path.join(os.tmpdir(), `dsh-perf-gui-${plan.planId}-${Date.now()}.properties`) : ''
  if (propsFile) writePropertiesFile(propsFile, runtime.secretProps)
  lines.push('正在启动 JMeter GUI 并加载脚本…（关闭 JMeter 窗口后本命令退出；凭据临时文件会自动删除）')
  let result
  try {
    result = await runJmeterGui({
      java: doc.java, jmeter: doc.jmeter, jmxPath: script.jmxPath, propsFile,
      cwd: os.tmpdir(), heapMb: plan.heapMb || 1024,
    })
  } finally {
    if (propsFile) {
      try { fs.rmSync(propsFile, { force: true }) } catch { /* 忽略 */ }
    }
  }
  const ok = !result.spawnError
  lines.push('')
  lines.push(ok
    ? `JMeter 已关闭（exitCode=${result.exitCode ?? '—'}）。`
    : `❌ 启动 JMeter GUI 失败：${result.spawnError}`)
  return {
    text: lines.join('\n'),
    dataJson: JSON.stringify({
      status: ok ? 'closed' : 'failed', planId: plan.planId, jmxPath: script.jmxPath,
      launcherPath: script.launcherPath, scriptJmeterVersion: script.jmeterVersion,
      jmeterVersion: doc.jmeter?.version || '', jmeterSource: doc.jmeter?.source || '',
      exitCode: result.exitCode, error: result.spawnError || null,
    }),
  }
}

export async function statusPerformance(args, exec) {
  const root = resolveRoot(args, exec)
  const product = resolveProduct(root, args.product)
  const paths = perfPaths(root, product)
  ensureSkeleton(paths)
  const registry = loadRegistry(paths)
  updateReadme(paths, registry.runs)
  const doc = doctor({ jmeterHome: args.jmeterHome, javaHome: args.javaHome })
  if (!isFile(paths.hardwareMd)) {
    const software = { jmeter: doc.jmeter, java: doc.java, node: process.version, pluginVersion: PLUGIN_VERSION }
    const hardware = collectHardware()
    writeJson(path.join(paths.perfDir, 'hardware.json'), { hardware, software })
    fs.writeFileSync(paths.hardwareMd, renderHardwareMd(hardware, software), 'utf8')
  }
  const runs = [...registry.runs].reverse()
  const lines = []
  lines.push(`# 性能测试状态（${product}）`)
  lines.push('')
  lines.push(`- **产品级目录**：\`${paths.perfDir}\``)
  lines.push(`- **JMeter / Java**：${doc.jmeter?.version || '未检测到'}${doc.jmeter?.source ? `（${sourceLabel(doc.jmeter.source)}）` : ''} / ${doc.java?.version || '未检测到'}${doc.java?.source ? `（${sourceLabel(doc.java.source)}）` : ''}（${doc.ok ? '✅ 可执行' : '❌ ' + doc.errors.join('；')}）`)
  lines.push(`- **运行时策略**：${doc.usingLocalJmeter ? `检测到本机 JMeter ${doc.jmeter.version} → 按本机版本执行并生成脚本` : `未检测到本机 JMeter → 使用插件内置 JMeter ${doc.jmeter?.version || ''}，生成通用可导入脚本`}`)
  lines.push(`- **已登记环境**：${registry.environments.length ? registry.environments.map((e) => `${e.name}${e.url ? `（${e.url}）` : ''}`).join('、') : '（无）'}`)
  const scenarioCounts = {}
  for (const r of registry.runs) {
    const k = r.scenarioLabel || r.scenario || '未知'
    scenarioCounts[k] = (scenarioCounts[k] || 0) + 1
  }
  const scenarioSummary = Object.entries(scenarioCounts).map(([k, v]) => `${k} ${v} 次`).join('、')
  lines.push(`- **历史测试**：${registry.runs.length} 次${scenarioSummary ? `（${scenarioSummary}）` : ''}`)
  lines.push(`- **报告目录**：\`${paths.reportDir}\``)
  lines.push(`- **环境与账密**：\`${paths.envMd}\``)
  let inventoryFiles = []
  try { inventoryFiles = fs.readdirSync(paths.inventoryDir).filter((f) => f.endsWith('.json')).map((f) => path.join(paths.inventoryDir, f)) } catch { /* ignore */ }
  if (inventoryFiles.length) lines.push(`- **接口清单**：${inventoryFiles.length} 个（最近：\`${inventoryFiles.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0]}\`）`)
  lines.push('')
  let batchData = null
  if (args.runId) {
    const run = registry.runs.find((r) => r.runId === args.runId)
    if (!run) {
      lines.push(`未找到运行记录：${args.runId}`)
    } else {
      lines.push(`## 运行 ${run.runId}`)
      lines.push('')
      lines.push(`- 状态：${run.status} ｜ 场景：${run.scenarioLabel} ｜ 并发：${run.threads} ｜ 时间：${run.startedAtLocal} ~ ${run.finishedAtLocal || '—'}`)
      if (run.status === 'running') {
        const startedAtMs = Date.parse(run.startedAt || '')
        const elapsedSec = Number.isFinite(startedAtMs) ? Math.max(0, Math.round((Date.now() - startedAtMs) / 1000)) : null
        const est = Number(run.estimateSeconds) || Number(run.durationSec) || 0
        if (elapsedSec !== null) {
          lines.push(`- 进度：已运行 ${formatDuration(elapsedSec)}${est > 0 ? ` / 预计约 ${formatDuration(est)}（约 ${Math.min(99, Math.round((elapsedSec / est) * 100))}%）` : ''}`)
        }
        const dataDirAbs = path.join(paths.perfDir, run.dataDir || '')
        const jtlPath = path.join(dataDirAbs, 'result.jtl')
        const jtlSize = isFile(jtlPath) ? fs.statSync(jtlPath).size : 0
        lines.push(`- JMeter 产物：${isFile(path.join(dataDirAbs, 'jmeter.log')) ? '日志已生成' : '尚未生成日志'} ｜ JTL ${jtlSize ? `${(jtlSize / 1024 / 1024).toFixed(1)} MB` : '尚未写入'}`)
        lines.push('- 说明：后台任务在当前 DSH 进程内运行；若已远超预计时长仍为 running，可能因 DSH 退出/重启中断，可查看 `jmeter.log` 或重新执行。')
      }
      if (run.metrics) {
        lines.push(`- 指标：总请求 ${run.metrics.samples} ｜ 吞吐 ${run.metrics.throughputRps} req/s ｜ 平均 ${run.metrics.avgMs} ms ｜ P95 ${run.metrics.p95Ms} ms ｜ P99 ${run.metrics.p99Ms} ms ｜ 错误率 ${run.metrics.errorRatePct}%`)
      }
      if (run.sla?.configured) lines.push(`- SLA：${run.sla.passed ? '通过' : '未通过'}（${run.sla.failedCount} 项未达标）`)
      if (run.stability?.verdict) lines.push(`- 稳定性：${run.stability.verdict.label} —— ${run.stability.verdict.note}`)
      if (run.report) lines.push(`- 报告：\`${path.join(paths.perfDir, run.report)}\``)
      if (run.dataDir) lines.push(`- 数据：\`${path.join(paths.perfDir, run.dataDir)}\``)
    }
  }
  if (args.batchId) {
    const batchId = String(args.batchId).trim()
    const batchFile = /^[A-Za-z0-9._-]+$/.test(batchId) ? path.join(paths.batchDir, `${batchId}.json`) : ''
    const bat = batchFile ? readJson(batchFile, null) : null
    if (!bat) {
      lines.push(`未找到接口并发批次：${args.batchId}`)
    } else {
      batchData = bat
      lines.push(`## 接口并发批次 ${bat.batchId}`)
      lines.push('')
      lines.push(`- 状态：${bat.status} ｜ 环境：${bat.envName} ｜ 接口清单：${bat.inventoryId} ｜ 开始：${bat.startedAtLocal || bat.startedAt || bat.createdAt || '—'}${bat.finishedAt ? ` ｜ 结束：${bat.finishedAt}` : ''}`)
      const c = bat.counts || {}
      lines.push(`- 进度：完成 ${c.completed ?? 0} / ${c.total ?? 0}，失败 ${c.failed ?? 0}，运行中 ${c.running ?? 0}，待运行 ${c.pending ?? 0}`)
      if (bat.current) lines.push(`- 当前：第 ${bat.current.index}/${bat.current.total} 个接口 ${bat.current.endpointId}`)
      if (bat.error) lines.push(`- 错误：${bat.error}`)
      if (bat.reportPath && isFile(bat.reportPath)) lines.push(`- 批次报告：\`${bat.reportPath}\``)
      if (batchFile) lines.push(`- 状态文件：\`${batchFile}\``)
      const items = Array.isArray(bat.items) ? bat.items : []
      if (items.length) {
        lines.push('')
        lines.push('| 接口 | 方法 | 路径 | 状态 | 最大安全并发 | 安全 P95(ms) | 首次越界 |')
        lines.push('| --- | --- | --- | --- | ---: | ---: | --- |')
        for (const it of items.slice(0, 30)) {
          const mx = it.maxSafeThreads === null || it.maxSafeThreads === undefined ? '—' : `${it.maxSafeThreads}${it.reachedTestedLimit ? '*' : ''}`
          const br = it.breachStage ? `第${it.breachStage.index}阶段 ${it.breachStage.threads} 线程` : '—'
          lines.push(`| ${it.endpointId} | ${it.method} | \`${it.pathTemplate}\` | ${it.status} | ${mx} | ${it.maxSafeP95Ms ?? '—'} | ${br} |`)
        }
        if (items.length > 30) lines.push(`| … | | 其余 ${items.length - 30} 个见状态文件/批次报告 | | | | |`)
      }
      lines.push('')
      lines.push('> `*` = 在设定 maxThreads 内均满足阈值、未探到上限；写接口默认不测（includeUnsafe:true 才包含）。后台批次在当前 DSH 进程内执行，退出 DSH 会中断。')
      lines.push('')
    }
  }
  if (runs.length) {
    lines.push('## 最近测试')
    lines.push('')
    lines.push('| 运行 ID | 时间 | 场景 | 并发 | 吞吐 | P95 | 错误率 | 结论 | 报告 |')
    lines.push('| --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- |')
    for (const r of runs.slice(0, 20)) {
      const report = r.report ? `\`${path.join(paths.perfDir, r.report)}\`` : '—'
      lines.push(`| ${r.runId} | ${r.startedAtLocal || ''} | ${r.scenarioLabel || r.scenario || ''} | ${r.threads ?? '—'} | ${r.metrics?.throughputRps ?? '—'} | ${r.metrics?.p95Ms ?? '—'} | ${r.metrics?.errorRatePct ?? '—'}% | ${r.verdict?.label || r.status || ''} | ${report} |`)
    }
    lines.push('')
  } else {
    lines.push('还没有性能测试记录。说「进行性能测试」即可开始（先由 `perf_plan` 收集前置条件并预估耗时）。')
    lines.push('')
  }
  lines.push('> 密码/Token 只保存在 `环境与账密.md`，本状态输出不显示。')
  const data = {
    kind: 'perf_status', product, perfDir: paths.perfDir, reportDir: paths.reportDir, envMd: paths.envMd, hardwareMd: paths.hardwareMd,
    doctor: { ok: doc.ok, jmeter: doc.jmeter, java: doc.java, errors: doc.errors, warnings: doc.warnings },
    environments: registry.environments.map((e) => ({ name: e.name, url: e.url, account: e.account, authType: e.authType, note: e.note })),
    runs: runs.slice(0, 50), totalRuns: registry.runs.length,
    ...(batchData ? { batch: batchData } : {}),
  }
  return { text: lines.join('\n'), dataJson: JSON.stringify(data) }
}

export { renderHardwareMd, renderReport }
export const internals = {
  preparePlan, normalizeStages, normalizeSteps, normalizeSla, normalizeStabilityConfig, estimateOf, probeTcp, buildRuntime, normalizeAuth, normalizeScenario,
  evaluateLoadgenCapacity, scaleStagesForMax,
  compareToBaseline, computeStageInsights,
}
