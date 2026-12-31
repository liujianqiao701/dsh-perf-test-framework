/**
 * JMeter 适配层：
 *   · 定位 Java / JMeter（环境变量、配置、常见安装目录）
 *   · 生成 .jmx（TestPlan + 串行 ThreadGroup 阶段 + HTTP 采样器 + 断言 + CSV 参数化 + 定时器）
 *   · 非 GUI 执行（-n -t -l -j -e -o），支持超时与环境采样
 *
 * 约定：凭据不写进 .jmx / 计划 JSON，统一用 JMeter 属性占位符 ${__P(key,)}，
 * 执行时通过 `-Jkey=value` 传入。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ensureDir, isDir, isFile, xmlEscape } from './util.js'

const javaCache = new Map()
const jmeterCache = new Map()
const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, '..')

/** 插件自带的便携运行时路径（vendor/jre + vendor/jmeter）。 */
export function bundledRuntime() {
  return {
    javaHome: path.join(PLUGIN_ROOT, 'vendor', 'jre'),
    jmeterHome: path.join(PLUGIN_ROOT, 'vendor', 'jmeter'),
  }
}

function runtimeUsable(javaHome, jmeterHome) {
  return Boolean(javaHome && jmeterHome)
    && Boolean(javaExeInHome(javaHome))
    && isFile(path.join(jmeterHome, 'bin', 'ApacheJMeter.jar'))
}

function runtimeCacheRoot() {
  if (process.env.DSH_PERF_RUNTIME_DIR) return path.resolve(process.env.DSH_PERF_RUNTIME_DIR)
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    return path.join(base, 'dsh-perf-test-framework', 'runtime')
  }
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')
  return path.join(base, 'dsh-perf-test-framework', 'runtime')
}

let bundledExecCache

/**
 * 内置运行时默认先复制到用户缓存目录（%LOCALAPPDATA%\dsh-perf-test-framework\runtime）再执行：
 * 框架目录/工作区目录可能带 Windows 低完整性标签或收紧的 ACL，直接运行 java.exe 会被系统限制写文件；
 * 复制到缓存后文件继承正常权限，且不要求用户本机安装 Java/JMeter。仅首次复制。
 */
function getBundledRuntime() {
  if (bundledExecCache !== undefined) return bundledExecCache
  const vendor = bundledRuntime()
  if (!runtimeUsable(vendor.javaHome, vendor.jmeterHome)) {
    bundledExecCache = null
    return null
  }
  const root = runtimeCacheRoot()
  const target = { javaHome: path.join(root, 'jre'), jmeterHome: path.join(root, 'jmeter') }
  if (runtimeUsable(target.javaHome, target.jmeterHome)) {
    bundledExecCache = { ...target, copied: true, source: vendor }
    return bundledExecCache
  }
  try {
    fs.rmSync(root, { recursive: true, force: true })
    ensureDir(root)
    fs.cpSync(vendor.javaHome, target.javaHome, { recursive: true, force: true })
    fs.cpSync(vendor.jmeterHome, target.jmeterHome, { recursive: true, force: true })
    fs.writeFileSync(path.join(root, '.ready'), JSON.stringify({
      source: vendor.jmeterHome, createdAt: new Date().toISOString(), note: 'dsh-perf-test-framework bundled runtime cache',
    }))
    bundledExecCache = { ...target, copied: true, source: vendor }
  } catch (error) {
    // 复制失败时退回直接使用 vendor（普通目录权限下仍可运行）
    bundledExecCache = { ...vendor, copied: false, error: String(error?.message || error) }
  }
  return bundledExecCache
}

export function sourceLabel(source) {
  const map = {
    config: '调用参数/插件配置指定',
    bundled: '插件内置',
    env: '环境变量',
    scan: '系统常见目录',
    path: 'PATH',
  }
  return map[source] || source || '未知来源'
}

function runSync(bin, args, timeout = 15000, options = {}) {
  try {
    const r = spawnSync(bin, args, {
      encoding: 'utf8',
      timeout,
      windowsHide: true,
      cwd: options.cwd,
      env: { ...process.env },
    })
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error }
  } catch (error) {
    return { status: null, stdout: '', stderr: '', error }
  }
}

function parseJavaVersion(text) {
  const m = String(text).match(/version "([^"]+)"/)
  if (!m) return { version: 'unknown', major: 0 }
  const version = m[1]
  const parts = version.split(/[._-]/)
  let major = Number(parts[0])
  if (major === 1) major = Number(parts[1] ?? 0)
  return { version, major: Number.isFinite(major) ? major : 0 }
}

/** 读 Java 版本（带缓存）；bin 可以是 java.exe 或 java。 */
export function getJavaVersion(bin) {
  if (!bin) return { version: 'unknown', major: 0, bin: '' }
  if (javaCache.has(bin)) return javaCache.get(bin)
  const r = runSync(bin, ['-version'], 10000)
  const info = { ...parseJavaVersion(`${r.stdout}\n${r.stderr}`), bin }
  javaCache.set(bin, info)
  return info
}

function javaExeInHome(home) {
  if (!home) return ''
  const candidates = [
    path.join(home, 'bin', 'java.exe'),
    path.join(home, 'bin', 'java'),
    path.join(home, 'jre', 'bin', 'java.exe'),
  ]
  return candidates.find((p) => isFile(p)) || ''
}

function scanDirsForJava() {
  const dirs = []
  const roots = process.platform === 'win32'
    ? ['C:\\Program Files\\Java', 'C:\\Program Files\\Eclipse Adoptium', 'C:\\Program Files\\Microsoft',
       'C:\\Program Files\\Zulu', 'D:\\Program Files\\Java', 'C:\\Program Files\\BellSoft']
    : ['/usr/lib/jvm', '/usr/local/sdkman/candidates/java']
  for (const root of roots) {
    if (!isDir(root)) continue
    try {
      for (const name of fs.readdirSync(root)) dirs.push(path.join(root, name))
    } catch {
      /* 忽略无法读取的目录 */
    }
  }
  return dirs
}

/** 定位 Java。优先配置 > 本机 JAVA_HOME / 常见目录 / PATH（Java 8+）> 插件内置 JRE（兜底）。 */
export function locateJava(preferredHome = '') {
  const tryHome = (home, source, allowOld = false) => {
    if (!home) return null
    const bin = javaExeInHome(home)
    if (!bin) return null
    const info = getJavaVersion(bin)
    if (!allowOld && info.major && info.major < 8) return null
    return { bin, home, version: info.version, major: info.major, source }
  }
  const configured = tryHome(preferredHome, 'config', true)
  if (configured) return configured
  const fromEnv = tryHome(process.env.JAVA_HOME, 'env')
  if (fromEnv) return fromEnv
  for (const home of scanDirsForJava()) {
    const found = tryHome(home, 'scan')
    if (found) return found
  }
  const onPath = runSync(process.platform === 'win32' ? 'where' : 'which', ['java'], 5000)
  const first = String(onPath.stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean)
  if (first && isFile(first)) {
    const info = getJavaVersion(first)
    if (!info.major || info.major >= 8) {
      return { bin: first, home: path.dirname(path.dirname(first)), version: info.version, major: info.major, source: 'path' }
    }
  }
  // PATH 里直接能起 java 但找不到绝对路径时，仍然返回命令名
  const probe = getJavaVersion('java')
  if (probe.major >= 8) return { bin: 'java', home: '', version: probe.version, major: probe.major, source: 'path' }
  // 本机没有可用的 Java 8+ 时，兜底用插件内置 JRE
  const bundled = getBundledRuntime()
  const fromBundled = tryHome(bundled?.javaHome, 'bundled')
  if (fromBundled) return fromBundled
  return null
}

function scanJmeterDirs() {
  const roots = [
    path.join(os.homedir(), 'jmeter'),
    path.join(os.homedir(), 'apache-jmeter'),
    '/opt',
    '/usr/local',
    'C:\\',
    'D:\\',
  ]
  const found = []
  for (const root of roots) {
    if (!isDir(root)) continue
    try {
      for (const name of fs.readdirSync(root)) {
        if (/^apache-jmeter/i.test(name) || name === 'jmeter') {
          found.push(path.join(root, name))
        }
      }
    } catch {
      /* 忽略 */
    }
  }
  return found
}

function parseJmeterVersion(text) {
  const s = String(text || '')
  const byName = s.match(/Apache JMeter[^\d]*(\d+\.\d+(?:\.\d+)?)/i)
  if (byName) return byName[1]
  const all = s.match(/\b\d+\.\d+(?:\.\d+)?\b/g) || []
  return all.length ? all[all.length - 1] : 'unknown'
}

/** 读 JMeter 版本（带缓存）。找不到版本返回 unknown，不抛错。 */
export function getJmeterVersion(home, javaBin = '') {
  if (!home) return 'unknown'
  if (jmeterCache.has(home)) return jmeterCache.get(home)
  let version = 'unknown'
  const extDir = path.join(home, 'lib', 'ext')
  try {
    const jar = fs.readdirSync(extDir).find((n) => /^ApacheJMeter_core-.*\.jar$/i.test(n))
    if (jar) {
      const m = jar.match(/ApacheJMeter_core-(.+)\.jar$/i)
      if (m) version = m[1]
    }
  } catch {
    /* 忽略 */
  }
  if (version === 'unknown' && javaBin) {
    const jar = path.join(home, 'bin', 'ApacheJMeter.jar')
    if (isFile(jar)) {
      // 版本探测在系统临时目录执行，避免 JMeter 在插件/框架根目录留下 jmeter.log
      const r = runSync(javaBin, ['-Xms64m', '-Xmx128m', '-Djava.awt.headless=true', '-jar', jar, '--version'], 25000, { cwd: os.tmpdir() })
      const found = parseJmeterVersion(`${r.stdout}\n${r.stderr}`)
      if (found !== 'unknown') version = found
    }
  }
  jmeterCache.set(home, version)
  return version
}

/** 定位 JMeter。优先配置 > 本机 JMETER_HOME / 常见目录 / PATH > 插件内置 JMeter（兜底）。 */
export function locateJmeter(preferredHome = '', javaBin = '') {
  const tryHome = (home, source) => {
    if (home && isDir(home) && isFile(path.join(home, 'bin', 'ApacheJMeter.jar'))) {
      return {
        home,
        jar: path.join(home, 'bin', 'ApacheJMeter.jar'),
        version: getJmeterVersion(home, javaBin),
        source,
      }
    }
    return null
  }
  const configured = tryHome(preferredHome, 'config')
  if (configured) return configured
  const fromEnv = tryHome(process.env.JMETER_HOME, 'env')
  if (fromEnv) return fromEnv
  for (const home of scanJmeterDirs()) {
    const found = tryHome(home, 'scan')
    if (found) return found
  }
  const onPath = runSync(process.platform === 'win32' ? 'where' : 'which', ['jmeter'], 5000)
  const first = String(onPath.stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean)
  if (first) {
    const home = path.resolve(path.dirname(first), '..')
    if (isFile(path.join(home, 'bin', 'ApacheJMeter.jar'))) {
      return { home, jar: path.join(home, 'bin', 'ApacheJMeter.jar'), version: getJmeterVersion(home, javaBin), source: 'path' }
    }
  }
  // 本机没有安装 JMeter 时，兜底用插件内置便携运行时（首次会复制到用户缓存目录）
  const bundled = getBundledRuntime()
  const fromBundled = tryHome(bundled?.jmeterHome, 'bundled')
  if (fromBundled) return fromBundled
  return null
}

/** 从版本字符串取主版本号（如 "5.6.3" → 5）。 */
export function jmeterMajor(version) {
  const m = String(version ?? '').match(/^(\d+)/)
  return m ? Number(m[1]) : 0
}

/** 本机/内置 JMeter 是否支持 `-e -o` HTML Dashboard（JMeter 3.0+）。 */
export function supportsDashboard(version) {
  const major = jmeterMajor(version)
  return major === 0 || major >= 3
}

/** 环境体检：检查本机是否安装 Java/JMeter；本机没有时使用插件内置运行时（兜底）。 */
export function doctor(config = {}) {
  const errors = []
  const warnings = []
  const java = locateJava(config.javaHome)
  const jmeter = locateJmeter(config.jmeterHome, java?.bin)
  const bundledExec = (jmeter?.source === 'bundled' || java?.source === 'bundled') ? getBundledRuntime() : null
  if (bundledExec?.error) {
    warnings.push(`内置运行时复制到可写缓存失败（${bundledExec.error}），将尝试直接使用插件 vendor 目录（可能受目录权限限制）。`)
  }
  if (!java) {
    errors.push('未找到 Java。安装 JDK/JRE 8+，或设置环境变量 JAVA_HOME / 在插件配置里给 javaHome。')
  } else if (java.major && java.major < 8) {
    errors.push(`Java 版本过低（${java.version}）。JMeter 5.6 需要 Java 8 及以上。`)
  }
  if (!jmeter) {
    errors.push('未找到 Apache JMeter（需要 bin/ApacheJMeter.jar）。设置环境变量 JMETER_HOME，或在插件配置里给 jmeterHome。')
  } else if (jmeter.version === 'unknown') {
    warnings.push('已找到 JMeter 目录，但未能识别版本（可能是目录不完整）。')
  } else if (Number(String(jmeter.version).split('.')[0]) < 5) {
    warnings.push(`JMeter 版本较旧（${jmeter.version}），建议使用 5.6.x。`)
  }
  if (jmeter && jmeter.source !== 'bundled' && !supportsDashboard(jmeter.version)) {
    warnings.push(`本机 JMeter ${jmeter.version} 过旧：不支持 HTML Dashboard（-e -o），本次跳过 HTML Dashboard，Markdown 报告仍正常生成。`)
  }
  if (jmeter && jmeter.source !== 'bundled' && java?.source === 'bundled') {
    warnings.push('本机 JMeter 使用插件内置 JRE 运行（未检测到可用的本机 Java 8+）。')
  }
  return {
    ok: errors.length === 0, java, jmeter, errors, warnings,
    usingLocalJmeter: Boolean(jmeter && jmeter.source !== 'bundled'),
    usingLocalJava: Boolean(java && java.source !== 'bundled'),
  }
}

export function parseTargetUrl(raw) {
  let u
  try {
    u = new URL(String(raw))
  } catch {
    throw new Error(`URL 不合法：${raw}`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`只支持 http/https 协议：${raw}`)
  }
  if (!u.hostname) throw new Error(`URL 缺少主机名：${raw}`)
  return u
}

function headerEntries(headers) {
  return Object.entries(headers || {}).filter(([k]) => k)
}

function headerManagerXml(headers, testname = 'HTTP Header Manager') {
  const rows = headerEntries(headers).map(([k, v]) => `
              <elementProp name="" elementType="Header">
                <stringProp name="Header.name">${xmlEscape(k)}</stringProp>
                <stringProp name="Header.value">${xmlEscape(v)}</stringProp>
              </elementProp>`).join('')
  return `<HeaderManager guiclass="HeaderPanel" testclass="HeaderManager" testname="${xmlEscape(testname)}" enabled="true">
            <collectionProp name="HeaderManager.headers">${rows}
            </collectionProp>
          </HeaderManager>`
}

function responseAssertionXml(step) {
  const parts = []
  if (step.expectStatus !== undefined && step.expectStatus !== null && String(step.expectStatus).trim() !== '') {
    parts.push(`
            <ResponseAssertion guiclass="AssertionGui" testclass="ResponseAssertion" testname="断言-响应码" enabled="true">
              <collectionProp name="Asserion.test_strings">
                <stringProp name="0">${xmlEscape(String(step.expectStatus).trim())}</stringProp>
              </collectionProp>
              <stringProp name="Assertion.custom_message">响应码不符合期望：${xmlEscape(String(step.expectStatus).trim())}</stringProp>
              <stringProp name="Assertion.test_field">Assertion.response_code</stringProp>
              <boolProp name="Assertion.assume_success">false</boolProp>
              <intProp name="Assertion.test_type">16</intProp>
            </ResponseAssertion>
            <hashTree/>`)
  }
  if (step.expectText !== undefined && step.expectText !== null && String(step.expectText) !== '') {
    parts.push(`
            <ResponseAssertion guiclass="AssertionGui" testclass="ResponseAssertion" testname="断言-响应文本" enabled="true">
              <collectionProp name="Asserion.test_strings">
                <stringProp name="0">${xmlEscape(String(step.expectText))}</stringProp>
              </collectionProp>
              <stringProp name="Assertion.custom_message">响应体未包含期望文本</stringProp>
              <stringProp name="Assertion.test_field">Assertion.response_data</stringProp>
              <boolProp name="Assertion.assume_success">false</boolProp>
              <intProp name="Assertion.test_type">16</intProp>
            </ResponseAssertion>
            <hashTree/>`)
  }
  return parts.join('')
}

function samplerXml(step, label, connectTimeoutMs, responseTimeoutMs) {
  const u = parseTargetUrl(step.url)
  const method = String(step.method || 'GET').toUpperCase()
  const body = step.body === undefined || step.body === null ? '' : String(step.body)
  const hasBody = body.length > 0
  const headers = { ...(step.headers || {}) }
  const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')
  if (hasBody && !hasContentType) headers['Content-Type'] = 'application/json; charset=UTF-8'

  const argsXml = hasBody
    ? `
            <elementProp name="" elementType="HTTPArgument">
              <boolProp name="HTTPArgument.always_encode">false</boolProp>
              <stringProp name="Argument.value">${xmlEscape(body)}</stringProp>
              <stringProp name="Argument.metadata">=</stringProp>
            </elementProp>`
    : ''
  const pathWithQuery = `${u.pathname || '/'}${u.search || ''}`
  const port = u.port || ''
  return `
        <HTTPSamplerProxy guiclass="HttpTestSampleGui" testclass="HTTPSamplerProxy" testname="${xmlEscape(label)}" enabled="true">
          <boolProp name="HTTPSampler.postBodyRaw">${hasBody ? 'true' : 'false'}</boolProp>
          <elementProp name="HTTPsampler.Arguments" elementType="Arguments" guiclass="HTTPArgumentsPanel" testclass="Arguments" testname="User Defined Variables" enabled="true">
            <collectionProp name="Arguments.arguments">${argsXml}
            </collectionProp>
          </elementProp>
          <stringProp name="HTTPSampler.domain">${xmlEscape(u.hostname)}</stringProp>
          <stringProp name="HTTPSampler.port">${xmlEscape(port)}</stringProp>
          <stringProp name="HTTPSampler.protocol">${xmlEscape(u.protocol.replace(':', ''))}</stringProp>
          <stringProp name="HTTPSampler.contentEncoding">UTF-8</stringProp>
          <stringProp name="HTTPSampler.path">${xmlEscape(pathWithQuery)}</stringProp>
          <stringProp name="HTTPSampler.method">${xmlEscape(method)}</stringProp>
          <boolProp name="HTTPSampler.follow_redirects">true</boolProp>
          <boolProp name="HTTPSampler.auto_redirects">false</boolProp>
          <boolProp name="HTTPSampler.use_keepalive">true</boolProp>
          <boolProp name="HTTPSampler.DO_MULTIPART_POST">false</boolProp>
          <stringProp name="HTTPSampler.embedded_url_re"></stringProp>
          <stringProp name="HTTPSampler.connect_timeout">${Number(connectTimeoutMs) || 5000}</stringProp>
          <stringProp name="HTTPSampler.response_timeout">${Number(responseTimeoutMs) || 10000}</stringProp>
        </HTTPSamplerProxy>
        <hashTree>
          ${headerEntries(headers).length ? headerManagerXml(headers) : ''}
          ${responseAssertionXml(step)}
        </hashTree>`
}

function csvDataSetXml(ignoreFirstLine, bakedCsvPath = '') {
  const filename = bakedCsvPath
    ? xmlEscape(bakedCsvPath)
    : '${__P(perfCsvFile,)}'
  return `
        <CSVDataSet guiclass="TestBeanGUI" testclass="CSVDataSet" testname="CSV 参数化" enabled="true">
          <stringProp name="delimiter">,</stringProp>
          <stringProp name="fileEncoding">UTF-8</stringProp>
          <stringProp name="filename">${filename}</stringProp>
          <boolProp name="ignoreFirstLine">${ignoreFirstLine ? 'true' : 'false'}</boolProp>
          <boolProp name="quotedData">true</boolProp>
          <boolProp name="recycle">true</boolProp>
          <stringProp name="shareMode">shareMode.all</stringProp>
          <boolProp name="stopThread">false</boolProp>
          <stringProp name="variableNames"></stringProp>
        </CSVDataSet>
        <hashTree/>`
}

/**
 * 生成 TestPlan JMX。
 * @param {object} plan 运行配置（steps / headers 已就绪；敏感头已替换成 ${__P(...)}）
 * @param {Array} stages [{threads, durationSec, rampUpSec}]
 * @param {string|null} csvPath 参数化 CSV 绝对路径（null 表示不用）
 */
export function buildJmx(plan, stages, csvPath, options = {}) {
  const connectTimeoutMs = Number(plan.connectTimeoutMs) || 5000
  const responseTimeoutMs = Number(plan.timeoutMs) || 10000
  const multiStage = stages.length > 1
  // 有本机 JMeter 时按本机版本生成 JMX 标记；无本机 JMeter 时按插件内置版本（5.6.3）生成通用脚本。
  const jmxJmeterVersion = String(options.jmeterVersion || plan.jmeterVersion || '5.6.3')
  const weighted = plan.steps.some((s) => s.weight !== undefined && s.weight !== null)
  const weightTotal = plan.steps.reduce((sum, s) => sum + (Number(s.weight) || 1), 0)
  const buildGroup = (stage, tag, labelPrefix) => {
    const children = []
    if (csvPath || options.bakedCsvPath) {
      children.push(csvDataSetXml(Boolean(plan.csvIgnoreFirstLine), options.bakedCsvPath || ''))
    }
    if (Number(plan.thinkTimeMs) > 0) {
      children.push(`
        <ConstantTimer guiclass="ConstantTimerGui" testclass="ConstantTimer" testname="思考时间" enabled="true">
          <stringProp name="ConstantTimer.delay">${Number(plan.thinkTimeMs)}</stringProp>
        </ConstantTimer>
        <hashTree/>`)
    }
    for (const step of plan.steps) {
      const label = `${tag}${step.label}`
      const sampler = samplerXml(step, label, connectTimeoutMs, responseTimeoutMs)
      if (weighted) {
        const pct = Number(step.weightPct) || ((Number(step.weight ?? 1) / weightTotal) * 100)
        // 接口混合场景：用 JMeter ThroughputController（Percent Executions）按权重分配流量
        children.push(`
        <ThroughputController guiclass="ThroughputControllerGui" testclass="ThroughputController" testname="流量比例-${xmlEscape(step.label)}" enabled="true">
          <intProp name="ThroughputController.style">1</intProp>
          <boolProp name="ThroughputController.perThread">false</boolProp>
          <intProp name="ThroughputController.maxThroughput">1</intProp>
          <FloatProperty>
            <name>ThroughputController.throughput</name>
            <value>${Math.round(pct * 100) / 100}</value>
          </FloatProperty>
        </ThroughputController>
        <hashTree>${sampler}
        </hashTree>`)
      } else {
        children.push(sampler)
      }
    }
    const ramp = Math.max(0, Math.round(Number(stage.rampUpSec) || 0))
    return `
      <ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="${xmlEscape(labelPrefix)}" enabled="true">
        <stringProp name="ThreadGroup.on_sample_error">continue</stringProp>
        <elementProp name="ThreadGroup.main_controller" elementType="LoopController" guiclass="LoopControlPanel" testclass="LoopController" testname="Loop Controller" enabled="true">
          <boolProp name="LoopController.continue_forever">false</boolProp>
          <stringProp name="LoopController.loops">-1</stringProp>
        </elementProp>
        <stringProp name="ThreadGroup.num_threads">${Number(stage.threads)}</stringProp>
        <stringProp name="ThreadGroup.ramp_time">${ramp}</stringProp>
        <boolProp name="ThreadGroup.scheduler">true</boolProp>
        <stringProp name="ThreadGroup.duration">${Number(stage.durationSec)}</stringProp>
        <stringProp name="ThreadGroup.delay">0</stringProp>
        <boolProp name="ThreadGroup.same_user_on_next_iteration">true</boolProp>
      </ThreadGroup>
      <hashTree>${children.join('')}
      </hashTree>`
  }
  const groupList = []
  const warmupSec = Number(plan.warmupSec) || 0
  if (warmupSec > 0) {
    const maxThreads = Math.max(...stages.map((s) => Number(s.threads) || 1))
    groupList.push(buildGroup(
      { threads: maxThreads, durationSec: warmupSec, rampUpSec: Math.min(5, Math.max(0, Math.floor(warmupSec / 3))) },
      '[预热] ',
      `预热-${maxThreads}并发`,
    ))
  }
  stages.forEach((stage, index) => {
    groupList.push(buildGroup(stage, `[阶段${index + 1}] `, `阶段${index + 1}-${stage.threads}并发`))
  })
  const groups = groupList.join('')

  return `<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan version="1.2" properties="5.0" jmeter="${xmlEscape(jmxJmeterVersion)}">
  <hashTree>
    <TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="DSH 性能测试 - ${xmlEscape(plan.planId || 'plan')}" enabled="true">
      <stringProp name="TestPlan.comments">${xmlEscape(`scenario=${plan.scenario}; env=${plan.envName || ''}; stages=${multiStage ? stages.length : 1}`)}</stringProp>
      <boolProp name="TestPlan.functional_mode">false</boolProp>
      <boolProp name="TestPlan.tearDown_on_shutdown">true</boolProp>
      <boolProp name="TestPlan.serialize_threadgroups">true</boolProp>
      <elementProp name="TestPlan.user_defined_variables" elementType="Arguments" guiclass="ArgumentsPanel" testclass="Arguments" testname="User Defined Variables" enabled="true">
        <collectionProp name="Arguments.arguments"/>
      </elementProp>
      <stringProp name="TestPlan.user_define_classpath"></stringProp>
    </TestPlan>
    <hashTree>${groups}
    </hashTree>
  </hashTree>
</jmeterTestPlan>
`
}

function jmeterJvmArgs(jmeter, plan, extraArgs) {
  const maxThreads = Math.max(...(plan.stages || [{ threads: 1 }]).map((s) => Number(s.threads) || 1))
  const heapMb = Number(plan.heapMb) || (maxThreads > 300 ? 2048 : maxThreads > 100 ? 1536 : 1024)
  const durationSec = (plan.stages || []).reduce((sum, s) => sum + (Number(s.durationSec) || 0), 0)
  const granularity = durationSec <= 180 ? 5000 : durationSec <= 600 ? 10000 : 30000
  return [
    '-Xms256m',
    `-Xmx${heapMb}m`,
    '-XX:MaxMetaspaceSize=256m',
    '-Djava.awt.headless=true',
    '-Dfile.encoding=UTF-8',
    '-jar',
    jmeter.jar,
    ...extraArgs,
    '-Jjmeter.save.saveservice.output_format=csv',
    '-Jjmeter.save.saveservice.autoflush=true',
    '-Jjmeter.save.saveservice.subresults=false',
    `-Jjmeter.reportgenerator.overall_granularity=${granularity}`,
  ]
}

/** Java .properties 值转义（非 ASCII 用 \\uXXXX，避免 JMeter 以 ISO-8859-1 读取时乱码）。 */
function propEscape(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
    .replace(/[^\x20-\x7E]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

export function writePropertiesFile(file, props) {
  const lines = ['# dsh-perf-test-framework temporary credentials file (removed after run)']
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null) continue
    lines.push(`${k}=${propEscape(v)}`)
  }
  fs.writeFileSync(file, lines.join('\n') + '\n', 'latin1')
}

function spawnJava({ java, jmeter, args, cwd, timeoutMs }) {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    let child
    try {
      child = spawn(java.bin, args, {
        cwd,
        env: {
          ...process.env,
          ...(java.home ? { JAVA_HOME: java.home } : {}),
          JMETER_HOME: jmeter.home,
        },
        windowsHide: true,
      })
    } catch (error) {
      resolve({ exitCode: null, signal: null, timedOut: false, durationMs: 0, tail: '', spawnError: String(error?.message || error) })
      return
    }
    let tail = ''
    let timedOut = false
    const capture = (buf) => {
      tail += buf.toString('utf8')
      if (tail.length > 20000) tail = tail.slice(-20000)
    }
    child.stdout?.on('data', capture)
    child.stderr?.on('data', capture)
    let killTimer = null
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill()
      } catch {
        /* 忽略 */
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* 忽略 */
        }
      }, 5000)
      if (killTimer.unref) killTimer.unref()
    }, timeoutMs)
    let settled = false
    const finish = (exitCode, signal, spawnError) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      resolve({
        exitCode,
        signal: signal ?? null,
        timedOut,
        durationMs: Date.now() - startedAt,
        tail,
        spawnError,
      })
    }
    child.on('error', (error) => finish(null, null, String(error?.message || error)))
    child.on('close', (code, signal) => finish(code, signal, undefined))
  })
}

/**
 * 非 GUI 执行 JMeter：写 JTL、jmeter.log、JMeter HTML Dashboard。
 * @returns {Promise<{exitCode:number|null, signal:string|null, timedOut:boolean, durationMs:number, tail:string, spawnError?:string}>}
 */
export function runJmeter({ java, jmeter, plan, stages, jmxPath, jtlPath, logPath, consoleLogPath, htmlDir, runDir, secretProps = {}, csvPath = null, supportsHtmlReport = true }) {
  ensureDir(runDir)
  fs.rmSync(htmlDir, { recursive: true, force: true })
  // 凭据不能走 -J：JMeter 会在 INFO 日志里打印 "Setting JMeter property: key=value"。
  // 改用 -q 加载临时 properties 文件，执行结束立即删除；-J 只放非敏感属性。
  const secretsFile = path.join(runDir, '.jmeter-secrets.properties')
  writePropertiesFile(secretsFile, secretProps)
  const props = []
  if (csvPath) props.push(`-JperfCsvFile=${csvPath}`)
  const runArgs = [
    '-n',
    '-t', jmxPath,
    '-l', jtlPath,
    '-j', logPath,
  ]
  if (supportsHtmlReport) runArgs.push('-e', '-o', htmlDir)
  runArgs.push('-q', secretsFile, ...props)
  const args = jmeterJvmArgs(jmeter, { ...plan, stages }, runArgs)
  const timeoutMs = ((stages.reduce((sum, s) => sum + (Number(s.durationSec) || 0), 0) * 1000) + 240000)
  return spawnJava({ java, jmeter, args, cwd: runDir, timeoutMs }).then((result) => {
    try { fs.rmSync(secretsFile, { force: true }) } catch { /* 忽略 */ }
    // JMeter 的 stdout/stderr 落盘，便于排查
    try {
      const header = `# ${new Date().toISOString()} java -jar ApacheJMeter.jar (cwd=${runDir})\n`
      fs.appendFileSync(consoleLogPath || path.join(runDir, 'jmeter-console.log'), header + result.tail + '\n', 'utf8')
    } catch {
      /* 忽略 */
    }
    return result
  })
}

/** 只根据已有 JTL 生成 HTML 报告（-g）。 */
export function generateHtmlReport({ java, jmeter, jtlPath, htmlDir, logPath, runDir }) {
  fs.rmSync(htmlDir, { recursive: true, force: true })
  const args = [
    '-Xms128m', '-Xmx512m', '-Djava.awt.headless=true', '-Dfile.encoding=UTF-8',
    '-jar', jmeter.jar,
    '-g', jtlPath,
    '-o', htmlDir,
    '-j', logPath,
    '-Jjmeter.reportgenerator.overall_granularity=5000',
  ]
  return spawnJava({ java, jmeter, args, cwd: runDir, timeoutMs: 180000 })
}

/**
 * 启动 JMeter GUI 并加载指定 .jmx（一键导入）。
 * 凭据通过 -q 临时 properties 文件注入（由调用方创建并在 GUI 关闭后删除）。
 * @returns {Promise<{exitCode:number|null, signal:string|null, spawnError?:string}>}
 */
export function runJmeterGui({ java, jmeter, jmxPath, propsFile = '', cwd = '', heapMb = 1024 }) {
  return new Promise((resolve) => {
    const args = [
      '-Xms256m',
      `-Xmx${Number(heapMb) || 1024}m`,
      '--add-opens=java.base/java.lang=ALL-UNNAMED',
      '-Dfile.encoding=UTF-8',
      '-jar',
      jmeter.jar,
      '-t', jmxPath,
      ...(propsFile ? ['-q', propsFile] : []),
    ]
    // Java 8 不认识 --add-opens（会报错）。按 Java 主版本决定是否添加。
    const javaArgs = Number(java.major) >= 9 ? args : args.filter((a) => !String(a).startsWith('--add-opens='))
    let child
    try {
      child = spawn(java.bin, javaArgs, {
        cwd: cwd || process.cwd(),
        env: {
          ...process.env,
          ...(java.home ? { JAVA_HOME: java.home } : {}),
          JMETER_HOME: jmeter.home,
        },
        windowsHide: false,
      })
    } catch (error) {
      resolve({ exitCode: null, signal: null, spawnError: String(error?.message || error) })
      return
    }
    let settled = false
    child.on('error', (error) => {
      if (settled) return
      settled = true
      resolve({ exitCode: null, signal: null, spawnError: String(error?.message || error) })
    })
    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      resolve({ exitCode: code, signal: signal ?? null })
    })
  })
}
