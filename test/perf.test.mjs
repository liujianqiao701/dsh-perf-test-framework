/**
 * 性能测试插件自测：
 *   1) 纯函数单测（计划阶段、CSV、统计、SLA、JMX）
 *   2) 端到端：本地 HTTP 服务 + 真实 JMeter，在临时“框架根”跑 perf_plan → perf_run → perf_status
 * 不写框架真实产品目录；结束后清理临时目录。没有 Java/JMeter 时跳过端到端并说明原因。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { doctor, buildJmx, parseTargetUrl, supportsDashboard } from '../lib/jmeter.js'
import { recommendLoadgenThreads } from '../lib/hardware.js'
import { analyzeJtl, percentile } from '../lib/stats.js'
import { evaluateSla } from '../lib/report.js'
import { parseCsv, xmlEscape } from '../lib/util.js'
import { internals, planPerformance, runPerformance, statusPerformance, openInJmeter } from '../lib/perf.js'
import { discoverPerformance, concurrencyBatch, discoverInternals } from '../lib/discover.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
let passed = 0
function ok(name) {
  passed += 1
  console.log(`  ✅ ${name}`)
}
function eq(actual, expected, msg) {
  assert.deepEqual(actual, expected, msg)
  ok(msg)
}

console.log('\n[1/4] 纯函数单测')
{
  const quoted = parseCsv('a,b\n"x,1","he said ""hi"""\n')
  eq(quoted.length, 2, 'CSV 行数')
  eq(quoted[1], ['x,1', 'he said "hi"'], 'CSV 引号/逗号解析')
  eq(parseCsv('a,b\n1,2\n')[1], ['1', '2'], 'CSV 普通行')
  eq(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10, 'percentile P95')
  eq(xmlEscape('a&b<c>"d"'), 'a&amp;b&lt;c&gt;&quot;d&quot;', 'XML 转义')
}
{
  const stages = internals.normalizeStages({ threads: 50, durationSec: 120 }, 'load', 50, 120)
  eq(stages.length, 4, '负载测试默认 4 段')
  eq(stages.map((s) => s.threads), [13, 25, 38, 50], '负载测试阶梯并发 25/50/75/100%')
  eq(stages.map((s) => s.durationSec), [30, 30, 30, 30], '负载测试各段 30 秒')
  const s2 = internals.normalizeStages({ threads: 100, durationSec: 150 }, 'stress', 100, 150)
  eq(s2.length, 5, '压力测试默认 5 段')
  eq(s2.map((s) => s.threads), [20, 40, 60, 80, 100], '压力测试阶梯并发 20%~100%')
  const single = internals.normalizeStages({ threads: 5, durationSec: 10 }, 'concurrency', 5, 10)
  eq(single, [{ threads: 5, durationSec: 10, rampUpSec: 3 }], '并发测试单阶段 + ramp 自动')
  const custom = internals.normalizeStages({ stages: [{ threads: 1, durationSec: 2 }, { threads: 2, durationSec: 3, rampUpSec: 0 }] }, 'load', 2, 5)
  eq(custom, [{ threads: 1, durationSec: 2, rampUpSec: 0 }, { threads: 2, durationSec: 3, rampUpSec: 0 }], '自定义 stages 保留')
  const est = internals.estimateOf(stages)
  eq(est.estimateSeconds, 120 + 15 + 2 * 4, '耗时预估 = 测试时长 + 15 + 2*阶段数')
  assert.ok(est.estimateText.includes('约'), '耗时预估有人读文本'); ok('耗时预估文本')
  const rec = recommendLoadgenThreads({ cpu: { logicalCores: 8 }, memory: { totalGB: 16 } })
  eq([rec.min, rec.start, rec.max], [16, 30, 160], '压测机线程数推荐范围（8 核/16GB → 16–160，起步 30）')
  const recLimit = recommendLoadgenThreads({ cpu: { logicalCores: 8 }, memory: { totalGB: 16 } }, 5)
  eq([recLimit.min, recLimit.start, recLimit.max], [1, 1, 5], '用户指定压测机线程上限 5 → 推荐 1–5')
  eq(internals.evaluateLoadgenCapacity({ maxThreads: 300 }, { max: 160 }, { cpuMaxPct: 50 }, false),
    { currentThreads: 300, overRecommended: true, loadgenSaturated: false, peakCpuPct: 50, peakMemPct: 0, suggestedThreads: 160, shouldRetry: true },
    '线程数 300 超过上限 160 → 建议降到 160 自动复测')
  const sat = internals.evaluateLoadgenCapacity({ maxThreads: 100 }, { max: 160 }, { cpuMaxPct: 100, cpuAvgPct: 90 }, true)
  eq([sat.overRecommended, sat.suggestedThreads, sat.shouldRetry], [false, 70, true], '线程数未超上限但压测机 CPU 饱和 → 按资源折算 70 线程复测')
  eq(internals.evaluateLoadgenCapacity({ maxThreads: 2 }, { max: 5 }, { cpuMaxPct: 30 }, false).shouldRetry, false, '范围内且不饱和 → 不复测')
  eq(internals.scaleStagesForMax([{ threads: 200, durationSec: 30, rampUpSec: 5 }, { threads: 400, durationSec: 30, rampUpSec: 5 }], 100).map((s) => s.threads), [50, 100], '复测阶段按比例缩放到最大 100 线程')
  eq(internals.normalizeStages({ threads: 50, durationSec: 60 }, 'spike', 50, 60).map((s) => s.threads), [5, 50, 5], '尖峰/浪涌测试 10%→100%→10% 三阶段')
  eq(internals.normalizeStages({ threads: 100, durationSec: 150 }, 'capacity', 100, 150).map((s) => s.threads), [20, 40, 60, 80, 100], '容量测试 20%→100% 五阶段')
  eq(internals.normalizeStages({ threads: 50, durationSec: 90 }, 'scalability', 50, 90).map((s) => s.threads), [13, 25, 50], '可扩展性测试 25%→50%→100% 三阶段')
  eq(internals.normalizeStages({ threads: 10, durationSec: 30 }, 'benchmark', 10, 30), [{ threads: 1, durationSec: 30, rampUpSec: 0 }], '基准测试强制 1 线程单用户')
  eq(internals.normalizeStages({ threads: 10, durationSec: 8 * 3600 }, 'soak', 10, 8 * 3600)[0].durationSec, 8 * 3600, 'soak 支持 8 小时时长')
  assert.throws(() => internals.normalizeStages({ threads: 10, durationSec: 8 * 3600 }, 'load', 10, 8 * 3600), /3600/, '非 soak 场景仍限制 3600 秒')
  ok('8 类测试场景参数生成（benchmark/load/stress/soak/concurrency/spike/capacity/scalability）')
}
{
  const compare = internals.compareToBaseline(
    { runId: 'base', metrics: { avgMs: 100, p95Ms: 200, p99Ms: 300, throughputRps: 100, errorRatePct: 0 }, labels: [{ label: 'GET /a', p95Ms: 200 }] },
    { metrics: { avgMs: 110, p95Ms: 250, p99Ms: 350, throughputRps: 90, errorRatePct: 0.5 }, labels: [{ label: 'GET /a', p95Ms: 250 }] },
  )
  eq(compare.verdict, 'regressed', '基准对比：P95 变差 + 吞吐下降 + 错误率上升 → 劣于基线')
  eq(compare.labelRows[0].judge, '变差', '逐接口 P95 基准对比')
  ok('基准对比判定（改善/退化）')
}
{
  const warmPlan = {
    planId: 'unit-warm', scenario: 'concurrency', envName: 'test', warmupSec: 5, thinkTimeMs: 0, timeoutMs: 10000, connectTimeoutMs: 5000,
    stages: [{ threads: 2, durationSec: 3, rampUpSec: 1 }],
    steps: [{ method: 'GET', url: 'http://example.com/a', label: 'GET /a', headers: {}, body: '' }],
  }
  const warmJmx = buildJmx(warmPlan, warmPlan.stages, null)
  assert.ok(warmJmx.includes('testname="预热-2并发"') && warmJmx.includes('[预热] GET /a'), 'JMX 预热阶段使用 [预热] 标签并在正式阶段之前')
  ok('JMX 预热阶段生成')
}
{
  const jtl = [
    'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect',
    '500,5,"[预热] GET /a",200,OK,t0,text,true,,100,10,1,1,http://x/a,5,0,1',
    '1000,10,"[阶段1] GET /a",200,OK,t1,text,true,,100,10,1,1,http://x/a,8,0,2',
    '2000,30,"[阶段1] GET /a",500,Internal Server Error,t1,text,false,boom,50,10,1,1,http://x/a,25,0,3',
    '3000,20,"[阶段1] GET /a",200,OK,t1,text,false,"assert fail",50,10,1,1,http://x/a,15,0,2',
    '4000,5000,"[阶段1] GET /a",Non HTTP response code: java.net.SocketTimeoutException,SocketTimeoutException,t1,text,false,Read timed out,0,10,1,1,http://x/a,0,0,0',
  ].join('\n')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-perf-err-'))
  const file = path.join(tmp, 'result.jtl')
  fs.writeFileSync(file, jtl + '\n', 'utf8')
  const s = analyzeJtl(file, { stages: [{ threads: 1, durationSec: 2, rampUpSec: 0 }] })
  eq(s.metrics.samples, 4, '预热采样不计入正式统计')
  eq(s.warmupSamples, 1, '预热采样数单独记录')
  eq([s.metrics.failed, s.metrics.errorRatePct], [3, 75], '失败 3 次 / 错误率 75%')
  eq([s.errorBreakdown.server5xx.count, s.errorBreakdown.business.count, s.errorBreakdown.timeout.count], [1, 1, 1], '错误分类：5xx / 业务断言失败 / 超时 分开统计')
  assert.ok(s.labels[0].p99Ms !== undefined && s.labels[0].p50Ms !== undefined, '逐接口响应时间含 P50/P95/P99')
  fs.rmSync(tmp, { recursive: true, force: true })
  ok('JTL 错误分类（超时/5xx/业务断言/网络）+ 预热排除 + 接口 P50/P95/P99')
}
{
  const plan = {
    planId: 'unit-test', scenario: 'concurrency', envName: 'test', stages: [{ threads: 2, durationSec: 3, rampUpSec: 1 }],
    thinkTimeMs: 0, timeoutMs: 10000, connectTimeoutMs: 5000,
    steps: [{
      method: 'POST', url: 'https://example.com:8443/a/b?x=1&y=2', label: 'POST /a/b',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ${__P(perfSecret0,)}' }, body: '{"a":"<x>"}',
      expectStatus: '200', expectText: 'ok',
    }],
  }
  const jmx = buildJmx(plan, plan.stages, 'C:\\tmp\\data.csv')
  assert.ok(jmx.includes('<ThreadGroup ') && jmx.includes('ThreadGroup.scheduler">true'), 'JMX ThreadGroup scheduler')
  assert.ok(jmx.includes('<HTTPSamplerProxy ') && jmx.includes('HTTPSampler.path">/a/b?x=1&amp;y=2'), 'JMX path 转义')
  assert.ok(jmx.includes('${__P(perfSecret0,)}'), 'JMX 凭据用属性占位符')
  assert.ok(!jmx.includes('unit-test-secret'), 'JMX 不含明文凭据')
  assert.ok(jmx.includes('<ResponseAssertion ') && jmx.includes('<CSVDataSet '), 'JMX 断言 + CSV 参数化')
  assert.ok(jmx.includes('TestPlan.serialize_threadgroups">true'), 'JMX 阶段串行')
  assert.ok(jmx.includes('jmeter="5.6.3"'), 'JMX 默认标注内置 JMeter 5.6.3')
  const jmxLocal = buildJmx(plan, plan.stages, null, { jmeterVersion: '5.4.3' })
  assert.ok(jmxLocal.includes('jmeter="5.4.3"'), 'JMX 按本机 JMeter 版本生成版本标记')
  assert.equal(supportsDashboard('5.6.3'), true, 'JMeter 5.x 支持 HTML Dashboard')
  assert.equal(supportsDashboard('2.13'), false, 'JMeter 2.x 不支持 -e -o HTML Dashboard')
  ok('JMX 生成结构正确')
  eq(parseTargetUrl('http://localhost/x').port, '', 'URL 默认端口为空')
  eq(parseTargetUrl('http://localhost:8080/x').port, '8080', 'URL 显式端口保留')
}
{
  const jtl = [
    'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect',
    '1000,10,"[阶段1] GET /a",200,OK,t1,text,true,,100,10,1,1,http://x/a,8,0,2',
    '1000,20,"[阶段1] GET /a",200,OK,t1,text,true,,100,10,1,1,http://x/a,18,0,2',
    '2000,30,"[阶段2] GET /a",500,Internal Server Error,t2,text,false,"boom",50,10,2,2,http://x/a,25,0,3',
    '3000,40,"[阶段2] GET /a",500,Internal Server Error,t2,text,false,"boom",50,10,2,2,http://x/a,35,0,3',
  ].join('\n')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-perf-stats-'))
  const file = path.join(tmp, 'result.jtl')
  fs.writeFileSync(file, jtl + '\n', 'utf8')
  const plan = { stages: [{ threads: 1, durationSec: 2, rampUpSec: 0 }, { threads: 2, durationSec: 2, rampUpSec: 0 }], sla: { p95Ms: 30, errorRatePct: 1, minRps: 1 } }
  const s = analyzeJtl(file, plan)
  eq(s.metrics.samples, 4, 'JTL 总采样 4')
  eq(s.metrics.failed, 2, 'JTL 失败 2')
  eq(s.metrics.errorRatePct, 50, 'JTL 错误率 50%')
  eq(s.metrics.p50Ms, 20, 'JTL P50（最近秩）')
  eq(s.stages.length, 2, 'JTL 分阶段 2 段')
  eq(s.stages[0].samples, 2, '阶段1 采样 2')
  eq(s.stages[1].errorRatePct, 100, '阶段2 错误率 100%')
  eq(s.errors.byCode[0].code, '500', '错误码聚合 500')
  const sla = evaluateSla(s, plan)
  eq(sla.configured, true, 'SLA 已配置')
  eq(sla.passed, false, 'SLA 未通过（错误率 50%）')
  fs.rmSync(tmp, { recursive: true, force: true })
  ok('JTL 统计 + 错误聚合 + SLA')
}
{
  // 稳定性分析：11 个时间窗（每窗 10 秒），前段 10ms、后段 100ms → 判不稳定（P95 漂移）
  const header = 'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect'
  const makeJtl = (elapsedAt) => {
    const rows = [header]
    const base = 1000000
    for (let s = 0; s < 110; s += 1) {
      rows.push(`${base + s * 1000},${elapsedAt(s)},"[阶段1] GET /stable",200,OK,t1,text,true,,100,10,1,1,http://x/stable,1,0,1`)
    }
    return rows.join('\n') + '\n'
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-perf-stability-'))
  const file = path.join(tmp, 'result.jtl')
  const plan = { scenario: 'soak', stability: { windowSec: 10 }, stages: [{ threads: 1, durationSec: 110, rampUpSec: 0 }], sla: { p95Ms: 500, errorRatePct: 0.1 } }
  fs.writeFileSync(file, makeJtl(() => 10), 'utf8')
  const flat = analyzeJtl(file, plan)
  eq(flat.stability.verdict.kind, 'stable', '稳定性分析：全程平稳 → 判稳定')
  eq(flat.stability.windowSec, 10, '稳定性分析：尊重 stability.windowSec')
  assert.ok(flat.stability.windows.length >= 10 && flat.stability.windows[0].p95Ms !== undefined, '稳定性分析输出时间窗及每窗 P95')
  fs.writeFileSync(file, makeJtl((s) => (s < 44 ? 10 : s >= 88 ? 100 : 50)), 'utf8')
  const deg = analyzeJtl(file, plan)
  assert.equal(deg.stability.verdict.kind, 'degraded', '稳定性分析：前段 10ms → 后段 100ms 判不稳定')
  assert.ok(deg.stability.issues.some((i) => i.code === 'latency_drift'), '稳定性问题含时延漂移')
  assert.ok(deg.stability.drift.p95Pct > 500, `P95 漂移百分比计算（实际 ${deg.stability.drift.p95Pct}%）`)
  fs.rmSync(tmp, { recursive: true, force: true })
  ok('稳定性分析：时间窗 P95/趋势漂移 → 稳定 / 不稳定判定')
}
{
  eq(internals.normalizeScenario('stability'), 'soak', 'stability 别名归一为 soak')
  eq(internals.normalizeScenario('持续测试'), 'soak', '中文 持续测试 归一为 soak')
  eq(internals.normalizeStabilityConfig({ windowSec: 60, maxLatencyDriftPct: 30 }).windowSec, 60, '稳定性判定阈值可配置 windowSec')
  assert.throws(() => internals.normalizeStabilityConfig({ windowSec: 0 }), /windowSec/, 'stability.windowSec 需 ≥ 1 秒')
  ok('稳定性测试入参：stability 别名 + stability 阈值校验')
}
{
  eq(discoverInternals.normalizePath('/api/detail/123'), '/api/detail/{id}', '接口路径归一：数字 ID → {id}')
  eq(discoverInternals.normalizePath('/api/order/7f3e2a1b-1234-5678-9abc-def012345678'), '/api/order/{uuid}', '接口路径归一：UUID → {uuid}')
  eq(discoverInternals.endpointKey('GET', 'http://x/api/list?page=2&size=20').key, 'GET /api/list?page&size', '接口去重 key = 方法+路径模板+query key（不含 query 值）')
  eq(discoverInternals.buildLadder(1, 50), [1, 2, 4, 8, 16, 32, 50], '并发阶梯 1→50（逐级翻倍）')
  eq(discoverInternals.buildLadder(5, 5), [5], '并发阶梯起止相同 → 单阶段')
  eq(discoverInternals.deriveBaseUrl('http://host:8000/login'), 'http://host:8000/', '环境入口是 /login 时基地址取 origin')
  eq(discoverInternals.deriveBaseUrl('http://host:8000/PSH/'), 'http://host:8000/PSH/', '上下文路径 /PSH/ 保留')
  eq(discoverInternals.extractRoute('/drugStorage'), '/drugStorage', '框架模块 route 解析')
  eq(discoverInternals.extractRoute('`/CPR/patient/?orgCode=<机构编码>`'), '', '带占位符/反引号的 route 不猜（跳过）')
  eq(discoverInternals.mutationSegmentsOf('/rcps/stockout/funcset/stockoutLimit'), [], '无写动作段的 POST 路径可判为读语义（如 stockoutLimit）')
  eq(discoverInternals.mutationSegmentsOf('/rcps/order/save'), ['save'], '路径含 save → 写语义')
  eq(discoverInternals.mutationSegmentsOf('/rcps/order/123/delete'), ['delete'], '路径含 delete → 写语义')
  const inv = { endpoints: [
    { id: 'EP001', key: 'GET /a', method: 'GET', readOnly: true, replayable: true, autoTestable: true, authRelated: false },
    { id: 'EP002', key: 'POST /b', method: 'POST', readOnly: false, replayable: true, autoTestable: false, authRelated: false },
    { id: 'EP003', key: 'GET /c', method: 'GET', readOnly: true, replayable: false, autoTestable: false, authRelated: false },
  ] }
  const s1 = discoverInternals.selectEndpoints(inv, {})
  eq(s1.selected.map((e) => e.id), ['EP001'], '默认只选只读且可重放接口（写接口默认排除）')
  eq(s1.skip.unsafe, 1, '写接口被计入 unsafe 跳过')
  const s2 = discoverInternals.selectEndpoints(inv, { includeUnsafe: true })
  eq(s2.selected.map((e) => e.id), ['EP001', 'EP002'], 'includeUnsafe:true 才包含写接口')
  ok('接口探索工具函数：路径归一/去重 key/并发阶梯/范围筛选')
}

console.log('\n[2/4] 环境体检')
const doc = doctor()
console.log(`  Java: ${doc.java ? `${doc.java.version} (${doc.java.source || '?'}: ${doc.java.bin})` : '未检测到'}`)
console.log(`  JMeter: ${doc.jmeter ? `${doc.jmeter.version} (${doc.jmeter.source || '?'}: ${doc.jmeter.home})` : '未检测到'}`)
if (!doc.ok) {
  console.log('  ⚠️ 未检测到可用 Java/JMeter，跳过端到端测试：')
  for (const e of doc.errors) console.log(`     - ${e}`)
  console.log(`\n单测通过 ${passed} 项；端到端跳过。`)
  process.exit(0)
}
ok('Java / JMeter 可执行')
if (process.env.JMETER_HOME && fs.existsSync(path.join(process.env.JMETER_HOME, 'bin', 'ApacheJMeter.jar'))) {
  eq(doc.jmeter.source, 'env', '检测到本机 JMETER_HOME 时优先使用本机 JMeter')
  eq(doc.jmeter.home, path.resolve(process.env.JMETER_HOME), '选中的是本机 JMeter 路径')
} else {
  console.log('  （未设置本机 JMETER_HOME：本机优先断言跳过，端到端仍会验证当前探测到的运行时）')
}

console.log('\n[3/4] 端到端（本地 HTTP 服务 + 真实 JMeter，临时框架根）')
const requests = []
const server = http.createServer((req, res) => {
  requests.push(req.url)
  const url = new URL(req.url, 'http://localhost')
  if (url.pathname === '/slow') {
    setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}') }, 80)
    return
  }
  if (url.pathname === '/fail') {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end('{"error":"boom"}')
    return
  }
  if (url.pathname === '/auth') {
    if (req.headers.authorization === 'Bearer TOP-SECRET-TOKEN-123') {
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}')
    } else {
      res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"error":"unauthorized"}')
    }
    return
  }
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end('{"ok":true}')
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const base = `http://127.0.0.1:${port}`
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-perf-e2e-'))
const product = '演示产品'
fs.mkdirSync(path.join(root, product, '_框架配置'), { recursive: true })
fs.writeFileSync(path.join(root, product, '_框架配置', '框架登记.json'), JSON.stringify({
  schema: 'test', product, environments: [{ name: '测试环境', url: base, account: 'demo', note: '来自 test-framework 登记' }], modules: [],
}, null, 2), 'utf8')
let failure = null
try {
  // 0) 未确认测试数据量 → 应被前置条件检查拦下并要求 dataReady / dataChecks / 数据库配置
  const pNoData = await planPerformance({
    root, product, env: '测试环境', url: `${base}/ok`, scenario: 'concurrency', threads: 2, durationSec: 3,
  }, undefined)
  const dNoData = JSON.parse(pNoData.dataJson)
  assert.equal(dNoData.ready, false, '未确认测试数据量时计划未就绪')
  assert.ok(dNoData.missing.some((m) => m.field === 'dataReadiness'), '缺失项包含 dataReadiness（要求确认数据量或提供数据库/造数配置）')
  assert.ok(Array.isArray(dNoData.checklist) && dNoData.checklist.some((c) => c.key === 'data' && c.status === 'fail'), '检查清单标出测试数据量未满足')
  ok('前置条件检查：未确认测试数据量（dataReady/dataChecks）时会被列为缺失项并提示数据库配置')

  // 0.1) 基准测试（单用户单接口）→ 保存基线
  const pBase = await planPerformance({
    root, product, env: '测试环境', url: `${base}/ok`, scenario: 'benchmark', durationSec: 1, dataReady: true,
  }, undefined)
  const dBase = JSON.parse(pBase.dataJson)
  assert.equal(dBase.ready, true, `benchmark plan ready: ${JSON.stringify(dBase.missing)}`)
  assert.equal(dBase.threads, 1, '基准测试固定 1 线程（单用户）')
  const rBase = await runPerformance({ root, planId: dBase.planId }, undefined)
  const rdBase = JSON.parse(rBase.dataJson)
  assert.equal(rdBase.status, 'completed', `${rdBase.error || ''}\n${rBase.text}`)
  assert.ok(rdBase.baselineSavedPath && fs.existsSync(rdBase.baselineSavedPath), '基准测试完成后保存基线文件')
  assert.ok(fs.readFileSync(rdBase.reportPath, 'utf8').includes('已保存为基准'), '基准报告标注已保存为基准')
  ok('benchmark：单用户基准测试成功并保存基准文件（后续同接口测试可自动对比）')

  // 1) 并发测试 + SLA
  const args1 = {
    root,
    product,
    env: '测试环境',
    url: `${base}/ok`,
    headers: { 'X-Demo': 'yes' },
    scenario: 'concurrency',
    threads: 2,
    durationSec: 3,
    dataReady: true,
    sla: { p95Ms: 1000, errorRatePct: 1, minRps: 1 },
    serverSpec: '4C8G / 测试用',
    note: 'e2e 并发冒烟',
  }
  const p1 = await planPerformance(args1, undefined)
  const d1 = JSON.parse(p1.dataJson)
  assert.equal(d1.ready, true, `plan ready: ${JSON.stringify(d1.missing)}`)
  assert.equal(d1.missing.length, 0)
  assert.equal(d1.estimateSeconds, 3 + 15 + 2)
  assert.ok(d1.planPath && fs.existsSync(d1.planPath), '计划文件存在')
  const perfDir = path.join(root, product, '_性能测试')
  assert.ok(d1.scriptPath && d1.scriptPath.includes('脚本') && fs.existsSync(d1.scriptPath), '可导入 JMeter 脚本已生成')
  assert.ok(d1.launcherPath && fs.existsSync(d1.launcherPath), '一键导入启动器已生成')
  assert.equal(d1.scriptJmeterVersion, d1.jmeterVersion, '脚本 JMeter 版本跟随当前运行时版本')
  assert.equal(d1.jmeterSource, doc.jmeter.source, '计划记录运行时来源')
  assert.ok(d1.loadgenRecommendation && d1.loadgenRecommendation.max >= 10, '计划返回压测机线程数推荐范围')
  assert.equal(d1.autoRetryOnOverload, true, '默认开启超限自动按推荐并发复测')
  assert.ok(p1.text.includes('压测机线程数推荐范围') && p1.text.includes('线程数 / 并发数'), '计划文本明确列出线程数/并发数与推荐范围')
  assert.ok(!d1.exceedsRecommended, '测试设置 2 线程在推荐范围内')
  for (const rel of ['README.md', '环境与账密.md', '硬件信息.md', '性能测试登记.json', '环境配置/测试环境.json', '脚本/README.md']) {
    assert.ok(fs.existsSync(path.join(perfDir, rel)), `产物存在：${rel}`)
  }
  {
    const exportJmx = fs.readFileSync(d1.scriptPath, 'utf8')
    assert.ok(exportJmx.includes('<ThreadGroup ') && exportJmx.includes('<HTTPSamplerProxy '), '导出 JMX 含线程组与 HTTP 采样器')
    assert.ok(exportJmx.includes('ThreadGroup.num_threads">2<'), '导出 JMX 已内联并发数')
    assert.ok(exportJmx.includes(`jmeter="${d1.scriptJmeterVersion}"`), '导出 JMX 版本标记 = 当前 JMeter 版本')
    assert.ok(!exportJmx.includes('TOP-SECRET-TOKEN-123'), '导出 JMX 不含明文凭据')
    const cmd = fs.readFileSync(d1.launcherPath, 'utf8')
    assert.ok(cmd.includes('powershell') && cmd.includes('-open.ps1'), '一键导入 .cmd 调起 PowerShell 启动器')
    assert.ok(/^[\x00-\x7F]*$/.test(cmd), '一键导入 .cmd 为纯 ASCII（中文路径由 %~dp0 传入）')
  }
  ok('perf_plan：前置条件齐、耗时预估、产品级 _性能测试 目录与文件')

  const r1 = await runPerformance({ root, planId: d1.planId }, undefined)
  const rd1 = JSON.parse(r1.dataJson)
  assert.equal(rd1.status, 'completed', `${rd1.error || ''}\n${r1.text}`)
  assert.ok(rd1.metrics.samples > 0, '有采样')
  assert.equal(rd1.metrics.errorRatePct, 0, '无错误')
  assert.equal(rd1.sla.configured, true)
  assert.equal(rd1.sla.passed, true)
  assert.ok(fs.existsSync(rd1.reportPath), 'Markdown 报告存在')
  assert.ok(fs.existsSync(rd1.htmlReportPath), 'JMeter HTML Dashboard 存在')
  assert.ok(fs.existsSync(path.join(rd1.dataDir, 'result.jtl')), 'JTL 存在')
  assert.ok(fs.existsSync(path.join(rd1.dataDir, 'test-plan.jmx')), 'JMX 存在')
  assert.ok(fs.existsSync(path.join(rd1.dataDir, 'summary.json')), 'summary.json 存在')
  assert.ok(fs.existsSync(path.join(rd1.dataDir, 'hardware.json')), 'hardware.json 存在')
  assert.ok(fs.existsSync(path.join(rd1.dataDir, 'loadgen-samples.json')), 'loadgen-samples.json 存在')
  assert.ok(rd1.scriptPath && fs.existsSync(rd1.scriptPath), '运行结果返回导出脚本路径')
  assert.ok(rd1.launcherPath && fs.existsSync(rd1.launcherPath), '运行结果返回一键导入路径')
  assert.ok(Array.isArray(rd1.interfaces) && rd1.interfaces.length >= 1, '结果返回逐接口统计')
  assert.ok(Number.isFinite(rd1.interfaces[0].avgMs) && Number.isFinite(rd1.interfaces[0].p99Ms), '逐接口响应时间含平均/P99')
  assert.ok(rd1.interfaces[0].label.includes('GET') && rd1.interfaces[0].label.includes('/ok'), '逐接口标签含方法与路径')
  assert.equal(rd1.autoRetry.triggered, false, '在推荐范围内且压测机不饱和 → 不触发自动复测')
  assert.ok(rd1.baselineComparison && rd1.baselineComparison.baselineRunId === rdBase.runId, '后续同环境/同接口测试自动对比 benchmark 基线')
  {
    const runHw = JSON.parse(fs.readFileSync(path.join(rd1.dataDir, 'hardware.json'), 'utf8'))
    assert.equal(runHw.software.jmeter.home, doc.jmeter.home, '运行记录显示实际使用的 JMeter')
    assert.equal(runHw.software.java.home, doc.java.home, '运行记录显示实际使用的 Java')
    assert.ok(rd1.scriptPath && fs.readFileSync(rd1.scriptPath, 'utf8').includes(`jmeter="${doc.jmeter.version}"`), '运行后导出脚本按当前运行时版本生成')
  }
  const report1 = fs.readFileSync(rd1.reportPath, 'utf8')
  for (const must of ['一、结论', '二、关键指标', '三、分阶段结果', '四、SLA 判定', '五、压测环境与硬件', '六、接口与响应时间', '七、错误分析', '八、性能优化建议', '九、测试配置与执行', 'JMeter 官方 HTML Dashboard', `GET ${base}/ok`, '逐接口响应时间', 'P99(ms)', '基准对比', '错误分类']) {
    assert.ok(report1.includes(must), `报告包含：${must}`)
  }
  assert.ok(report1.includes('4C8G / 测试用'), '报告含目标服务器规格')
  assert.ok(report1.includes('X-Demo') || report1.includes('压测机'), '报告含环境信息')
  const reg = JSON.parse(fs.readFileSync(path.join(perfDir, '性能测试登记.json'), 'utf8'))
  assert.equal(reg.runs.length, 2, '登记 2 次运行（benchmark 基准 + 本次并发）')
  assert.equal(reg.runs[1].status, 'completed')
  assert.ok(!/"password"\s*:/.test(JSON.stringify(reg)), '登记不含密码字段')
  const readme = fs.readFileSync(path.join(perfDir, 'README.md'), 'utf8')
  assert.ok(readme.includes(d1.planId), 'README 历史记录含运行 ID')
  ok('perf_run（并发 + SLA）：执行成功、报告/HTML/证据齐全、登记与历史更新')

  // 2) Bearer 鉴权 + 凭据不泄露（除 环境与账密.md 外）
  const args2 = {
    root, product, env: '鉴权环境', url: `${base}/auth`, authType: 'bearer', token: 'TOP-SECRET-TOKEN-123',
    account: 'demo', scenario: 'concurrency', threads: 2, durationSec: 3, sla: { errorRatePct: 1 }, dataReady: true,
  }
  const p2 = await planPerformance(args2, undefined)
  const d2 = JSON.parse(p2.dataJson)
  assert.equal(d2.ready, true, `auth plan ready: ${JSON.stringify(d2.missing)}`)
  const r2 = await runPerformance({ root, planId: d2.planId }, undefined)
  const rd2 = JSON.parse(r2.dataJson)
  assert.equal(rd2.status, 'completed', `${rd2.error || ''}\n${r2.text}`)
  assert.equal(rd2.metrics.errorRatePct, 0, 'Bearer 鉴权通过，错误率 0')
  const envMd = fs.readFileSync(path.join(perfDir, '环境与账密.md'), 'utf8')
  assert.ok(envMd.includes('TOP-SECRET-TOKEN-123'), 'Token 保存于 环境与账密.md')
  const leaks = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name)
      if (entry.isDirectory()) { if (entry.name !== 'html') walk(p); continue }
      if (path.resolve(p) === path.resolve(path.join(perfDir, '环境与账密.md'))) continue
      let content = ''
      try { content = fs.readFileSync(p, 'utf8') } catch { continue }
      if (content.includes('TOP-SECRET-TOKEN-123')) leaks.push(p)
    }
  }
  walk(perfDir)
  eq(leaks, [], '凭据未泄露到 环境与账密.md 之外的文件')
  const jmx2 = fs.readFileSync(path.join(rd2.dataDir, 'test-plan.jmx'), 'utf8')
  assert.ok(jmx2.includes('${__P(perfToken,)}') || jmx2.includes('${__P(perfSecret'), 'JMX 用属性占位符承载凭据')
  const exportJmx2 = fs.readFileSync(rd2.scriptPath, 'utf8')
  assert.ok(exportJmx2.includes('${__P(perfToken,)}'), '导出 JMX 用属性占位符承载 Token')
  assert.ok(!exportJmx2.includes('TOP-SECRET-TOKEN-123'), '导出 JMX 不含明文 Token')
  const dry = await openInJmeter({ root, planId: d2.planId, dryRun: true }, undefined)
  const dryData = JSON.parse(dry.dataJson)
  assert.equal(dryData.status, 'dry-run')
  assert.equal(dryData.jmxPath, rd2.scriptPath)
  assert.ok(!dry.text.includes('TOP-SECRET-TOKEN-123'), '一键导入 dry-run 不回显 Token')
  const launcher = spawnSync('powershell.exe', ['-NoProfile', '-Command', `& '${rd2.launcherPath.replace(/'/g, "''")}'`], {
    encoding: 'utf8',
    timeout: 90000,
    env: { ...process.env, DSH_PERF_GUI_DRY_RUN: '1' },
  })
  assert.equal(launcher.status, 0, `一键导入 .cmd 执行失败：${launcher.stderr || launcher.stdout || launcher.error}`)
  assert.ok(`${launcher.stdout || ''}`.includes('dry-run') || `${launcher.stdout || ''}`.includes(rd2.scriptPath), '一键导入 .cmd 端到端无 GUI 校验通过')
  ok('Bearer 鉴权执行通过 + 凭据仅落 环境与账密.md')

  // 2.5) CSV 参数化 -> 导出脚本内联 CSV 副本路径
  const csvPath = path.join(root, 'users.csv')
  fs.writeFileSync(csvPath, 'id\n1\n2\n', 'utf8')
  const pCsv = await planPerformance({
    root, product, env: '测试环境', url: `${base}/ok?id=${'${id}'}`, csvFile: csvPath,
    scenario: 'concurrency', threads: 1, durationSec: 5, dataReady: true,
  }, undefined)
  const dCsv = JSON.parse(pCsv.dataJson)
  assert.equal(dCsv.ready, true, `CSV 计划 ready: ${JSON.stringify(dCsv.missing)}`)
  const csvJmx = fs.readFileSync(dCsv.scriptPath, 'utf8')
  assert.ok(csvJmx.includes('<CSVDataSet '), '导出 JMX 含 CSV 参数化')
  assert.ok(csvJmx.includes(`${dCsv.planId}-data.csv`), '导出 JMX 内联 CSV 副本绝对路径')
  assert.ok(fs.existsSync(path.join(path.dirname(dCsv.scriptPath), `${dCsv.planId}-data.csv`)), 'CSV 副本已复制到 脚本 目录')
  ok('CSV 参数化：导出 JMX 内联副本路径并复制数据到 脚本/')

  // 2.6) 多接口按权重混合（ThroughputController 百分比）
  const pMix = await planPerformance({
    root, product, env: '测试环境',
    steps: [
      { method: 'GET', url: `${base}/ok`, label: 'GET /ok', weight: 3 },
      { method: 'GET', url: `${base}/slow`, label: 'GET /slow', weight: 1 },
    ],
    scenario: 'concurrency', threads: 1, durationSec: 2, dataReady: true,
  }, undefined)
  const dMix = JSON.parse(pMix.dataJson)
  assert.equal(dMix.ready, true, `weighted plan ready: ${JSON.stringify(dMix.missing)}`)
  const mixJmx = fs.readFileSync(dMix.scriptPath, 'utf8')
  assert.ok(mixJmx.includes('<ThroughputController ') && mixJmx.includes('流量比例-GET /ok'), '多接口权重生成 ThroughputController')
  const rMix = await runPerformance({ root, planId: dMix.planId }, undefined)
  const rdMix = JSON.parse(rMix.dataJson)
  assert.equal(rdMix.status, 'completed', `${rdMix.error || ''}\n${rMix.text}`)
  assert.ok(rdMix.interfaces.some((i) => i.label.includes('/ok')) && rdMix.interfaces.some((i) => i.label.includes('/slow')), '混合流量两接口均有采样')
  ok('多接口权重混合（3:1）→ JMeter ThroughputController 执行成功，逐接口响应时间均记录')

  // 3) 多阶段（串行 ThreadGroup）+ 失败错误分析
  const args3 = {
    root, product, env: '测试环境', url: `${base}/slow`,
    stages: [{ threads: 1, durationSec: 2, rampUpSec: 0 }, { threads: 2, durationSec: 2, rampUpSec: 0 }],
    scenario: 'load', sla: { p95Ms: 1000, errorRatePct: 1 }, dataReady: true, warmupSec: 1,
  }
  const p3 = await planPerformance(args3, undefined)
  const d3 = JSON.parse(p3.dataJson)
  assert.equal(d3.ready, true)
  const r3 = await runPerformance({ root, planId: d3.planId }, undefined)
  const rd3 = JSON.parse(r3.dataJson)
  assert.equal(rd3.status, 'completed', `${rd3.error || ''}\n${r3.text}`)
  assert.equal(rd3.stages.length, 2, '两阶段均产出')
  assert.ok(rd3.stages[0].samples > 0 && rd3.stages[1].samples > 0, '两阶段均有采样')
  assert.ok(rd3.warmupSamples > 0, '预热阶段有采样但被排除在正式统计外')
  assert.ok(fs.readFileSync(rd3.reportPath, 'utf8').includes('预热'), '报告正确渲染预热说明')
  ok('多阶段（串行 ThreadGroup）执行：两阶段均有结果')

  const args4 = {
    root, product, env: '测试环境', url: `${base}/fail`, scenario: 'concurrency', threads: 2, durationSec: 2,
    sla: { errorRatePct: 1 }, dataReady: true,
  }
  const p4 = await planPerformance(args4, undefined)
  const d4 = JSON.parse(p4.dataJson)
  const r4 = await runPerformance({ root, planId: d4.planId }, undefined)
  const rd4 = JSON.parse(r4.dataJson)
  assert.equal(rd4.status, 'completed', `${rd4.error || ''}\n${r4.text}`)
  assert.ok(rd4.metrics.errorRatePct > 90, '500 场景错误率高')
  assert.equal(rd4.sla.passed, false, 'SLA 未通过')
  assert.ok(rd4.suggestions.some((s) => /5xx|服务端/.test(s.title)), '错误场景给出 5xx 优化建议')
  assert.ok(fs.readFileSync(rd4.reportPath, 'utf8').includes('错误分析'), '失败场景报告含错误分析')
  ok('错误场景：错误率/SLA 未通过 + 服务端错误优化建议')

  // 4) 状态查询
  const st = await statusPerformance({ root, product }, undefined)
  const sd = JSON.parse(st.dataJson)
  assert.equal(sd.totalRuns, 6, '状态查询 6 次历史运行（含基准与多接口混合）')
  assert.ok(sd.environments.some((e) => e.name === '测试环境' && String(e.url).startsWith(base)), '状态含已登记环境')
  assert.ok(!st.text.includes('TOP-SECRET-TOKEN-123'), '状态输出不回显 Token')
  ok('perf_status：历史/环境/状态输出正常且不回显凭据')

  // 4.5) 线程数超过压测机推荐上限 → 自动按推荐并发复测
  const pOver = await planPerformance({
    root, product, env: '测试环境', url: `${base}/ok`, scenario: 'concurrency',
    threads: 8, durationSec: 2, loadgenThreadsLimit: 5, sla: { errorRatePct: 1 }, dataReady: true,
  }, undefined)
  const dOver = JSON.parse(pOver.dataJson)
  assert.equal(dOver.loadgenRecommendation.max, 5, '用户指定压测机线程上限 5')
  assert.equal(dOver.exceedsRecommended, true, '设置 8 线程超过推荐上限 5')
  assert.ok(pOver.text.includes('超过推荐上限 5') && pOver.text.includes('自动按推荐并发复测'), '计划文本警告超限并说明自动复测')
  const rOver = await runPerformance({ root, planId: dOver.planId }, undefined)
  const rdOver = JSON.parse(rOver.dataJson)
  assert.equal(rdOver.status, 'completed', `${rdOver.error || ''}\n${rOver.text}`)
  assert.equal(rdOver.autoRetry.triggered, true, '超限触发自动复测')
  assert.equal(rdOver.autoRetry.retry.status, 'completed', '自动复测运行完成')
  assert.equal(rdOver.autoRetry.retry.threads, 5, '自动复测使用推荐并发 5')
  assert.equal(rdOver.effectiveRun.threads, 5, 'effectiveRun 指向推荐并发复测')
  assert.ok(rdOver.autoRetry.retry.reportPath && fs.existsSync(rdOver.autoRetry.retry.reportPath), '复测报告存在')
  assert.notEqual(rdOver.autoRetry.retry.reportPath, rdOver.reportPath, '复测是独立运行/独立报告')
  assert.ok(fs.existsSync(rdOver.reportPath), '原始运行报告也保留')
  assert.ok(rOver.text.includes('推荐并发复测结果') && rOver.text.includes('原始设置运行'), '工具文本以复测结果为主并保留原始运行说明')
  const regAfterOver = JSON.parse(fs.readFileSync(path.join(perfDir, '性能测试登记.json'), 'utf8'))
  assert.ok(regAfterOver.runs.length >= 6, '原始运行与自动复测都登记到同产品目录')
  const rerunReport = fs.readFileSync(rdOver.autoRetry.retry.reportPath, 'utf8')
  assert.ok(rerunReport.includes('接口与响应时间') && rerunReport.includes('压测机线程数'), '复测报告含接口与响应时间/推荐范围')
  ok('线程数超过压测机推荐上限（8 > 5）：自动按推荐并发 5 复测，最终结论以复测为准')

  const pNoRetry = await planPerformance({
    root, product, env: '测试环境', url: `${base}/ok`, scenario: 'concurrency',
    threads: 8, durationSec: 2, loadgenThreadsLimit: 5, autoRetryOnOverload: false, dataReady: true,
  }, undefined)
  const dNoRetry = JSON.parse(pNoRetry.dataJson)
  assert.equal(dNoRetry.autoRetryOnOverload, false, 'plan 记录关闭自动复测')
  assert.ok(pNoRetry.text.includes('已关闭自动复测'), '计划文本明确说明已关闭自动复测')
  ok('autoRetryOnOverload:false → 计划明确提示关闭自动复测')

  // 5) 无本机 JMeter 时回退插件内置运行时（清空 JMETER_HOME / JAVA_HOME / PATH）
  if (process.platform === 'win32') {
    const savedEnv = { JMETER_HOME: process.env.JMETER_HOME, JAVA_HOME: process.env.JAVA_HOME, PATH: process.env.PATH }
    try {
      process.env.JMETER_HOME = ''
      process.env.JAVA_HOME = ''
      process.env.PATH = 'C:\\Windows\\System32'
      const bundledDoc = doctor()
      assert.equal(bundledDoc.ok, true, `内置兜底环境体检失败：${bundledDoc.errors.join('；')}`)
      if (bundledDoc.jmeter?.source === 'bundled') {
        assert.equal(bundledDoc.jmeter.version, '5.6.3', '插件内置 JMeter 版本为 5.6.3')
        const pB = await planPerformance({
          root, product, env: '内置回退环境', url: `${base}/ok`,
          scenario: 'concurrency', threads: 1, durationSec: 2, dataReady: true,
        }, undefined)
        const dB = JSON.parse(pB.dataJson)
        assert.equal(dB.jmeterSource, 'bundled', '未检测到本机 JMeter 时使用插件内置运行时')
        assert.equal(dB.scriptJmeterVersion, '5.6.3', '无本机 JMeter 时按内置 5.6.3 生成通用脚本')
        const bJmx = fs.readFileSync(dB.scriptPath, 'utf8')
        assert.ok(bJmx.includes('jmeter="5.6.3"'), '通用可导入脚本版本标记为 5.6.3')
        const rB = await runPerformance({ root, planId: dB.planId }, undefined)
        const rdB = JSON.parse(rB.dataJson)
        assert.equal(rdB.status, 'completed', `${rdB.error || ''}\n${rB.text}`)
        assert.equal(rdB.jmeterSource, 'bundled', '执行结果标注使用插件内置运行时')
        const bHw = JSON.parse(fs.readFileSync(path.join(rdB.dataDir, 'hardware.json'), 'utf8'))
        assert.equal(bHw.software.jmeter.source, 'bundled', '内置兜底运行实际使用插件内置 JMeter')
        assert.ok(fs.existsSync(rdB.htmlReportPath), '内置 JMeter 5.6.3 仍生成 HTML Dashboard')
        ok('无本机 JMeter（清空 JMETER_HOME/JAVA_HOME/PATH）：回退插件内置运行时执行成功，生成通用 5.6.3 脚本')
      } else {
        console.log(`  （当前机器在清空环境变量后仍可探测到本机 JMeter：${bundledDoc.jmeter?.source}，跳过内置兜底断言）`)
      }
    } finally {
      if (savedEnv.JMETER_HOME === undefined) delete process.env.JMETER_HOME
      else process.env.JMETER_HOME = savedEnv.JMETER_HOME
      if (savedEnv.JAVA_HOME === undefined) delete process.env.JAVA_HOME
      else process.env.JAVA_HOME = savedEnv.JAVA_HOME
      process.env.PATH = savedEnv.PATH ?? ''
    }
  }

  // 6) 稳定性测试：stability 别名 + durationMin + background:true + perf_status 轮询 + 时间窗稳定性分析
  const pStab = await planPerformance({
    root, product, env: '测试环境', url: `${base}/slow`, scenario: 'stability', threads: 1,
    durationMin: 0.1, warmupSec: 0,
    stability: { windowSec: 1, maxLatencyDriftPct: 80, maxThroughputDropPct: 50, maxErrorRateIncreasePct: 5 },
    sla: { p95Ms: 1000, errorRatePct: 1 }, dataReady: true,
  }, undefined)
  const dStab = JSON.parse(pStab.dataJson)
  assert.equal(dStab.ready, true, `stability plan ready: ${JSON.stringify(dStab.missing)}`)
  assert.equal(dStab.scenario, 'soak', 'stability 别名归一为 soak')
  assert.equal(dStab.stages[0].durationSec, 6, 'durationMin:0.1 → 6 秒')
  assert.equal(dStab.stability.windowSec, 1, '计划保留 stability.windowSec')
  assert.ok(pStab.text.includes('稳定性判定') && pStab.text.includes('无限循环'), '计划文本说明持续循环方式与稳定性判定')
  const rStabStart = await runPerformance({ root, planId: dStab.planId, background: true }, undefined)
  const dStart = JSON.parse(rStabStart.dataJson)
  assert.equal(dStart.status, 'running', `background 运行立即返回 running：${rStabStart.text}`)
  assert.ok(dStart.runId && dStart.reportPath, 'background 返回 runId 与报告路径')
  let stabDone = null
  const stabDeadline = Date.now() + 180000
  while (Date.now() < stabDeadline) {
    const stRes = await statusPerformance({ root, product, runId: dStart.runId }, undefined)
    const sd2 = JSON.parse(stRes.dataJson)
    const rec = sd2.runs.find((r) => r.runId === dStart.runId)
    if (rec && rec.status !== 'running') { stabDone = rec; break }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  assert.ok(stabDone, '后台稳定性测试在超时前完成')
  assert.equal(stabDone.status, 'completed', `后台稳定性运行完成：${stabDone?.error || ''}`)
  assert.ok(stabDone.stability?.verdict, '运行登记含稳定性判定')
  const stabSummary = JSON.parse(fs.readFileSync(path.join(dStart.dataDir, 'summary.json'), 'utf8'))
  assert.ok(stabSummary.stability && stabSummary.stability.windows.length >= 4, '稳定性分析产出多个时间窗')
  const stabReport = fs.readFileSync(dStart.reportPath, 'utf8')
  assert.ok(stabReport.includes('稳定性分析') && stabReport.includes('时间窗明细'), '报告含稳定性分析章节')
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.ok(fs.existsSync(path.join(dStart.dataDir, 'result.txt')) && fs.existsSync(path.join(dStart.dataDir, 'result.json')), '后台运行结果落盘')
  const stabJmx = fs.readFileSync(path.join(dStart.dataDir, 'test-plan.jmx'), 'utf8')
  assert.ok(stabJmx.includes('LoopController.loops">-1<') && stabJmx.includes('ThreadGroup.duration">6<'), 'JMX 无限循环 + 调度时长 6 秒')
  ok('稳定性测试：stability + durationMin 0.1 + background + perf_status 轮询 + 时间窗稳定性分析')

  // 7) 页面接口探索 + 接口并发批次（最大并发）
  let pwInfo = null
  try { pwInfo = discoverInternals.resolvePlaywrightModule({}) } catch { pwInfo = null }
  if (!pwInfo) {
    console.log('  ⚠️ 未检测到 Playwright（@playwright/mcp 自带），跳过页面接口探索/并发批次端到端测试')
  } else {
    const server2 = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x')
      const send = (code, body, headers = {}) => { res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', ...headers }); res.end(body) }
      const json = (obj, code = 200, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(obj)) }
      if (u.pathname === '/') { res.writeHead(302, { Location: '/login' }); res.end(); return }
      if (u.pathname === '/login') {
        send(200, `<!doctype html><html><title>登录</title><body><input id="u" type="text" placeholder="账号"><input id="p" type="password" placeholder="密码"><button id="b" type="button">登录</button><script>
          document.getElementById('b').onclick = async () => { const r = await fetch('/api/login', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({username: document.getElementById('u').value, password: document.getElementById('p').value})}); const j = await r.json(); localStorage.setItem('token', j.token); location.href='/home' }
        </script></body></html>`)
        return
      }
      if (u.pathname === '/api/login' && req.method === 'POST') { json({ token: 'TOP-SECRET-DISCOVER-TOKEN' }, 200, { 'Set-Cookie': 'sid=COOKIE-SECRET; Path=/; HttpOnly' }); return }
      if (u.pathname === '/home') { send(200, '<!doctype html><html><title>首页</title><body>home</body></html>'); return }
      if (u.pathname === '/app/a') {
        send(200, `<!doctype html><html><title>A</title><body><div role="tab" id="tab">详情</div><script>
          fetch('/api/list?page=1', {headers:{'Authorization':'Bearer '+localStorage.getItem('token'),'X-Custom':'abc'}})
          document.getElementById('tab').addEventListener('click', () => fetch('/api/detail/123', {headers:{'Authorization':'Bearer '+localStorage.getItem('token')}}))
        </script></body></html>`); return
      }
      if (u.pathname === '/app/b') {
        send(200, `<!doctype html><html><title>B</title><body><script>
          fetch('/api/summary', {headers:{'Authorization':'Bearer '+localStorage.getItem('token')}})
          fetch('/api/query', {method:'POST', headers:{'Content-Type':'application/json','Authorization':'Bearer '+localStorage.getItem('token')}, body:'{"q":"x"}'})
          fetch('/api/save', {method:'POST', headers:{'Content-Type':'application/json','Authorization':'Bearer '+localStorage.getItem('token')}, body:'{"q":"x"}'})
        </script></body></html>`); return
      }
      if (u.pathname === '/api/summary') { json({ ok: true }); return }
      if (u.pathname === '/api/detail/123') { json({ id: 123 }); return }
      if (u.pathname === '/api/list') { json({ items: [] }); return }
      if (u.pathname === '/api/query') { json({ rows: [] }); return }
      if (u.pathname === '/api/save') { json({ ok: true }); return }
      send(404, 'not found')
    })
    await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve))
    const base2 = `http://127.0.0.1:${server2.address().port}`
    const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-perf-discover-'))
    const product2 = '接口探索演示'
    fs.mkdirSync(path.join(root2, product2, '_框架配置'), { recursive: true })
    fs.writeFileSync(path.join(root2, product2, '_框架配置', '框架登记.json'), JSON.stringify({ modules: [
      { name: '模块A', route: '/app/a', menuPath: '模块A', end: '中心端' },
      { name: '模块B', route: '/app/b', menuPath: '模块B', end: '中心端' },
    ] }), 'utf8')
    let discFailure = null
    try {
      const dRes = await discoverPerformance({ root: root2, product: product2, env: '测试环境', baseUrl: `${base2}/login`, account: 'demo', password: 'demo123', scope: 'product', interact: true, settleMs: 300, timeoutMs: 15000, headless: true }, undefined)
      const dd = JSON.parse(dRes.dataJson)
      assert.ok(dd.summary.total >= 5, `接口探索接口数：${JSON.stringify(dd.summary)}`)
      assert.ok(dd.login.ok && /auto-login|interactive|existing/.test(dd.login.mode), '接口探索完成登录（自动/已有会话）')
      assert.ok(dd.endpoints.some((e) => e.method === 'GET' && e.pathTemplate === '/api/list'), '抓到页面加载的 GET /api/list')
      assert.ok(dd.endpoints.some((e) => e.method === 'GET' && e.pathTemplate === '/api/detail/{id}'), '点击页签后抓到 GET /api/detail/{id}')
      assert.ok(dd.endpoints.some((e) => e.method === 'POST' && e.pathTemplate === '/api/query'), '抓到 POST /api/query')
      const listEp = dd.endpoints.find((e) => e.pathTemplate === '/api/list')
      const postEp = dd.endpoints.find((e) => e.pathTemplate === '/api/query')
      const saveEp = dd.endpoints.find((e) => e.pathTemplate === '/api/save')
      assert.equal(listEp.autoTestable, true, '只读接口自动可测')
      assert.equal(postEp.autoTestable, true, 'POST 读语义接口（/query，无写动作段）自动可测')
      assert.equal(postEp.readOnly, true, 'POST 读语义接口标记为只读（post-read-path）')
      assert.equal(postEp.readOnlyBasis, 'post-read-path', '只读依据为 POST 路径语义')
      assert.equal(saveEp.autoTestable, false, 'POST 写动作接口（/save）默认不自动压测')
      assert.equal(saveEp.readOnly, false, 'POST 写动作接口标记为非只读')
      const invText = fs.readFileSync(dd.inventoryPath, 'utf8')
      assert.ok(!invText.includes('TOP-SECRET-DISCOVER-TOKEN') && !invText.includes('COOKIE-SECRET'), '接口清单不含明文 Token/Cookie')
      assert.ok(!dRes.text.includes('TOP-SECRET-DISCOVER-TOKEN') && !dRes.text.includes('COOKIE-SECRET'), '探索结果文本不回显凭据')
      const envMd2 = fs.readFileSync(dd.envMd, 'utf8')
      assert.ok(envMd2.includes('TOP-SECRET-DISCOVER-TOKEN') && envMd2.includes('COOKIE-SECRET'), '捕获的 Token/Cookie 仅保存在环境与账密.md')
      const cStart = await concurrencyBatch({
        root: root2, product: product2, inventoryId: dd.inventoryId, endpointIds: [listEp.id],
        stages: [{ threads: 1, durationSec: 1, rampUpSec: 0 }, { threads: 2, durationSec: 1, rampUpSec: 0 }],
        warmupSec: 0, sla: { p95Ms: 1000, errorRatePct: 1 }, thinkTimeMs: 0, background: true,
      }, undefined)
      const cs = JSON.parse(cStart.dataJson)
      assert.equal(cs.status, 'running', '接口并发批次 background:true 立即返回 running')
      assert.ok(cs.batchId, '接口并发批次返回 batchId')
      let cDone = null
      const cDeadline = Date.now() + 180000
      while (Date.now() < cDeadline) {
        const bStatus = await statusPerformance({ root: root2, product: product2, batchId: cs.batchId }, undefined)
        const bData = JSON.parse(bStatus.dataJson)
        if (bData.batch && bData.batch.status !== 'running' && bData.batch.status !== 'queued') {
          cDone = { batch: bData.batch, text: bStatus.text }
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
      assert.ok(cDone, '接口并发批次在超时前完成')
      assert.equal(cDone.batch.status, 'completed', `接口并发批次完成：${cDone.batch.error || ''}`)
      assert.equal(cDone.batch.counts.completed, 1, '接口并发批次完成 1 个接口')
      const cItem = cDone.batch.items[0]
      assert.equal(cItem.status, 'completed', `单接口并发测试完成：${cItem.error || ''}`)
      assert.equal(cItem.maxSafeThreads, 2, '2 线程阶段满足 SLA → 最大安全并发 2')
      assert.equal(cItem.reachedTestedLimit, true, '测试上限内均满足阈值标记 *（未探到上限）')
      assert.ok(cItem.reportPath && fs.existsSync(cItem.reportPath), '单接口并发报告存在')
      assert.ok(fs.existsSync(cDone.batch.reportPath), '批次报告存在')
      assert.ok(cDone.text.includes(cs.batchId) && cDone.text.includes(listEp.id), 'perf_status(batchId) 显示接口并发批次进度/结果')
      const batchMd = fs.readFileSync(cDone.batch.reportPath, 'utf8')
      assert.ok(batchMd.includes('最大安全并发') && batchMd.includes(listEp.id), '批次报告含最大安全并发结果')
      ok('页面接口探索 + 接口并发最大并发批次（Playwright 登录/抓 XHR/安全点击/凭据不泄露/后台 batch 轮询）')
    } catch (error) {
      discFailure = error
      throw error
    } finally {
      await new Promise((resolve) => server2.close(resolve))
      if (!discFailure) fs.rmSync(root2, { recursive: true, force: true })
      else console.error(`接口探索端到端临时目录保留：${root2}`)
    }
  }
} catch (error) {
  failure = error
  console.error('\n❌ 端到端失败：', error?.stack || error)
} finally {
  await new Promise((resolve) => server.close(resolve))
  if (!failure) fs.rmSync(root, { recursive: true, force: true })
  else console.error(`端到端临时目录保留用于排查：${root}`)
}
if (failure) process.exit(1)

console.log(`\n[4/4] 完成：${passed} 项断言全部通过。`)
