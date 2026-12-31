/**
 * 页面接口探索 + 接口清单 + 逐接口并发阶梯（最大并发探测）。
 *
 *   perf_discover     Playwright 打开页面 → 抓取 XHR/fetch → 方法+规范路径去重 → 接口清单
 *   perf_concurrency  按接口清单逐个接口做并发阶梯（同一阶段所有线程同时发起）→ 最大安全并发
 *
 * 浏览器只用 Playwright（与框架 playwright MCP 同一引擎）；默认无头、默认只抓同源 XHR/fetch。
 * 明文凭据只写 `_性能测试/环境与账密.md`；接口清单/计划/报告/JMX 只保留 header 名或占位符。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import {
  perfPaths, resolveRoot, resolveProduct, loadRegistry, loadEnvStore, saveRegistry,
  resolveEnvContext, upsertEnv, preparePlan, runPerformance, saveEnvStore,
} from './perf.js'
import { ensureDir, isFile, isSensitiveHeader, readJson, readText, round, stamp, writeJson, humanTime } from './util.js'

const STATIC_EXT_RE = /\.(?:css|js|mjs|cjs|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|otf|mp4|webm|mp3|wav|ogg|pdf|zip|7z|rar|docx?|xlsx?|pptx?)(?:$|\?)/i
const DANGER_CLICK_RE = /删除|移除|清空|提交|保存|审核|通过|驳回|拒绝|下发|作废|启用|停用|新建|新增|添加|导入|导出|确认|同意|终止|修改密码|重置密码|退出|注销/
const SAFE_CLICK_TEXTS = ['查询', '搜索', '详情', '查看', '刷新']
const SENSITIVE_QUERY_RE = /token|secret|password|passwd|pwd|auth|cookie|session|sign|signature|access[-_]?key/i
const SENSITIVE_BODY_KEY_RE = /password|passwd|pwd|token|secret|credential|captcha|验证码/i
// 写动作路径段：命中则 POST 也按写语义处理（需 includeUnsafe:true 才允许压测）
const MUTATION_SEGMENTS = new Set([
  'save', 'savebatch', 'insert', 'insertbatch', 'add', 'addbatch', 'create', 'new', 'update', 'updatebatch', 'edit', 'modify',
  'delete', 'del', 'remove', 'removebatch', 'clear', 'clean', 'submit', 'commit', 'rollback', 'apply', 'approve', 'reject',
  'refuse', 'audit', 'confirm', 'cancel', 'revoke', 'enable', 'disable', 'switch', 'import', 'export', 'deliver', 'push',
  'sync', 'send', 'receive', 'bind', 'unbind', 'login', 'logout', 'register', 'reset', 'pass', 'set', 'change', 'operate',
  'handle', 'execute', 'finish', 'complete', 'open', 'close', 'lock', 'unlock', 'mark',
])

function mutationSegmentsOf(pathTemplate) {
  return String(pathTemplate || '').toLowerCase().split('/').filter(Boolean).filter((seg) => MUTATION_SEGMENTS.has(seg))
}

function toList(value) {
  if (Array.isArray(value)) return value.flatMap((v) => toList(v))
  if (value === undefined || value === null || value === '') return []
  return String(value).split(/[\n,，、]/).map((s) => s.trim()).filter(Boolean)
}

function canonicalHeader(name) {
  const lower = String(name || '').toLowerCase()
  const map = {
    'content-type': 'Content-Type', accept: 'Accept', authorization: 'Authorization', cookie: 'Cookie',
    origin: 'Origin', referer: 'Referer', 'accept-language': 'Accept-Language', 'x-requested-with': 'X-Requested-With',
  }
  return map[lower] || name
}

function isReplayHeader(name) {
  const lower = String(name || '').toLowerCase()
  if (!lower || lower.startsWith(':')) return false
  if (lower === 'host' || lower === 'connection' || lower === 'content-length' || lower === 'accept-encoding'
    || lower === 'user-agent' || lower === 'upgrade-insecure-requests' || lower === 'cache-control'
    || lower === 'pragma' || lower === 'dnt' || lower === 'priority' || lower === 'te'
    || lower.startsWith('sec-') || lower === 'if-none-match' || lower === 'if-modified-since'
    || lower === 'cookie' || lower === 'authorization') return false
  return true
}

function normalizePath(pathname) {
  let p = String(pathname || '/').replace(/\/+/g, '/')
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1)
  return p.split('/').map((seg) => {
    if (!seg) return seg
    if (/^\d+$/.test(seg)) return '{id}'
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) return '{uuid}'
    if (/^[0-9a-f]{16,}$/i.test(seg)) return '{hex}'
    if (/^\d{4}-\d{2}-\d{2}$/.test(seg)) return '{date}'
    return seg
  }).join('/') || '/'
}

function endpointKey(method, urlString) {
  const u = new URL(urlString)
  const pathTemplate = normalizePath(u.pathname)
  const queryKeys = [...new Set(u.searchParams.keys())].sort()
  return { key: `${method} ${pathTemplate}${queryKeys.length ? `?${queryKeys.join('&')}` : ''}`, pathTemplate, queryKeys }
}

function bodyLooksJson(text, contentType) {
  return /json/i.test(String(contentType || '')) || /^\s*[\[{]/.test(String(text || '').slice(0, 20))
}

function hasSensitiveBody(text, contentType) {
  const raw = String(text || '')
  if (!raw) return false
  if (!bodyLooksJson(raw, contentType)) return false
  try {
    const obj = JSON.parse(raw)
    const walk = (v, depth = 0) => {
      if (depth > 6 || v === null || v === undefined) return false
      if (Array.isArray(v)) return v.some((x) => walk(x, depth + 1))
      if (typeof v === 'object') {
        return Object.entries(v).some(([k, val]) => SENSITIVE_BODY_KEY_RE.test(k) || walk(val, depth + 1))
      }
      return false
    }
    return walk(obj)
  } catch {
    return false
  }
}

function redactQuery(urlString) {
  try {
    const u = new URL(urlString)
    let changed = false
    for (const k of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY_RE.test(k)) { u.searchParams.set(k, '***'); changed = true }
    }
    return { url: u.toString(), changed }
  } catch {
    return { url: urlString, changed: false }
  }
}

function deriveBaseUrl(value) {
  if (!value) return ''
  try {
    const u = new URL(String(value))
    u.hash = ''
    u.search = ''
    if (/\/login\/?$/i.test(u.pathname)) return `${u.origin}/`
    if (!u.pathname.endsWith('/')) u.pathname += '/'
    return u.toString()
  } catch {
    return String(value)
  }
}

function resolvePlaywrightModule(args = {}) {
  const candidates = []
  if (args.playwrightModule) candidates.push(path.resolve(String(args.playwrightModule)))
  if (process.env.DSH_PERF_PLAYWRIGHT) candidates.push(process.env.DSH_PERF_PLAYWRIGHT)
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  candidates.push(path.join(appData, 'npm', 'node_modules', '@playwright', 'mcp', 'node_modules', 'playwright'))
  candidates.push(path.join(appData, 'npm', 'node_modules', 'playwright'))
  try { candidates.push(createRequire(import.meta.url).resolve('playwright')) } catch { /* 本插件目录未装 playwright */ }
  const tried = []
  for (const candidate of candidates) {
    try {
      const mod = createRequire(import.meta.url)(candidate)
      const pw = mod && mod.chromium ? mod : (mod?.default?.chromium ? mod.default : null)
      if (pw) return { pw, path: candidate }
    } catch (error) {
      tried.push(`${candidate}: ${String(error?.message || error).split('\n')[0]}`)
    }
  }
  throw new Error('未检测到 Playwright 浏览器驱动。请安装 @playwright/mcp（其自带 playwright），或传 playwrightModule=<playwright 模块路径> / 设置 DSH_PERF_PLAYWRIGHT。尝试过：\n- ' + tried.join('\n- '))
}

async function launchBrowser(pw, args = {}) {
  const interactive = Number(args.interactiveLoginSec) > 0
  const headless = interactive ? false : args.headless !== false
  const variants = []
  if (args.browserExecutablePath) variants.push({ executablePath: String(args.browserExecutablePath) })
  else {
    variants.push({ channel: args.browserChannel || 'msedge' })
    if (!args.browserChannel) variants.push({ channel: 'chrome' })
    variants.push({})
  }
  let lastError = null
  for (const variant of variants) {
    try {
      return await pw.chromium.launch({ ...variant, headless })
    } catch (error) {
      lastError = error
    }
  }
  throw new Error(`Playwright 无法启动浏览器（已尝试 ${variants.map((v) => v.channel || v.executablePath || 'default').join(' / ')}）：${String(lastError?.message || lastError).split('\n')[0]}。可传 browserChannel 或 browserExecutablePath。`)
}

function extractRoute(raw) {
  const s = String(raw ?? '').trim()
  if (!s || s.includes('——') || s.includes('`') || s.includes('<')) return ''
  const m = s.match(/\/(?:[A-Za-z0-9_\-.:~%]+(?:\/[A-Za-z0-9_\-.:~%]+)*\/?)/)
  if (!m) return ''
  const r = m[0]
  if (r.includes('<')) return ''
  return r
}

function resolveTargets(args, root, product, baseUrl) {
  const explicit = toList(args.urls ?? args.paths ?? args.routes)
  const moduleNames = toList(args.modules ?? args.module)
  let scope = String(args.scope || '').trim().toLowerCase()
  if (!scope) scope = explicit.length ? 'page' : (moduleNames.length ? 'module' : 'product')
  const skippedModules = []
  const targets = []
  if (explicit.length) {
    for (const raw of explicit) {
      let full
      try { full = /^https?:\/\//i.test(raw) ? new URL(raw).toString() : new URL(raw, baseUrl).toString() } catch {
        skippedModules.push({ name: raw, reason: 'URL 不合法' }); continue
      }
      targets.push({ url: full, name: raw, route: raw, modules: [] })
    }
  } else {
    const fwFile = path.join(root, product, '_框架配置', '框架登记.json')
    const fw = readJson(fwFile, null)
    const modules = Array.isArray(fw?.modules) ? fw.modules : []
    if (!modules.length) {
      if (scope === 'module') throw new Error('scope=module 需要产品 _框架配置/框架登记.json 里有 modules；也可以传 modules/urls 显式指定。')
      if (!explicit.length) throw new Error(`产品 ${product} 的框架登记.json 里没有 modules；请传 urls（如 ["/dashboard","/orders"]）或先登记模块路由。`)
    }
    if (scope === 'module' && !moduleNames.length) throw new Error('scope=module 需要 modules（模块名，可逗号分隔或数组）。')
    let selected = modules
    if (moduleNames.length) {
      selected = []
      for (const n of moduleNames) {
        const matches = modules.filter((m) => m && (m.name === n || String(m.name).includes(n) || n.includes(String(m.name))))
        if (!matches.length) throw new Error(`框架登记.json 的 modules 里没找到模块：${n}。可用模块：${modules.map((m) => m.name).join('、')}`)
        selected.push(...matches)
      }
    }
    const seen = new Set()
    for (const m of selected) {
      const route = extractRoute(m.route)
      if (!route) { skippedModules.push({ name: m.name, reason: '登记里没有可用的后台路由（非后台/占位/仅说明）', raw: m.route }); continue }
      let full
      try { full = new URL(route, baseUrl).toString() } catch { skippedModules.push({ name: m.name, reason: 'route 不合法' }); continue }
      if (seen.has(full)) {
        const prev = targets.find((t) => t.url === full)
        if (prev) prev.modules = [...new Set([...(prev.modules || []), m.name])]
        continue
      }
      seen.add(full)
      targets.push({ url: full, name: m.name, route, modules: [m.name], menuPath: m.menuPath, end: m.end })
    }
  }
  const maxPages = Math.max(1, Math.round(Number(args.maxPages) || 100))
  if (targets.length > maxPages) {
    for (const t of targets.slice(maxPages)) skippedModules.push({ name: t.name, reason: `超过 maxPages=${maxPages}` })
    targets.length = maxPages
  }
  return { scope, targets, skippedModules }
}

function loginCandidates(args, baseUrl, envEntryUrl) {
  const out = []
  const add = (v) => {
    if (!v) return
    try {
      const s = /^https?:\/\//i.test(String(v)) ? new URL(String(v)).toString() : new URL(String(v), baseUrl).toString()
      if (!out.includes(s)) out.push(s)
    } catch { /* ignore */ }
  }
  if (args.loginUrl) add(args.loginUrl)
  add(baseUrl)
  try { add(new URL('login', baseUrl).toString()) } catch { /* ignore */ }
  add(envEntryUrl)
  return out
}

function parseCookieHeader(value) {
  return String(value || '').split(';').map((s) => s.trim()).filter(Boolean).map((pair) => {
    const i = pair.indexOf('=')
    if (i <= 0) return null
    return { name: pair.slice(0, i), value: pair.slice(i + 1) }
  }).filter(Boolean)
}

async function hasPasswordForm(page) {
  return (await page.locator('input[type="password"]:visible').count().catch(() => 0)) > 0
}

async function settle(page, ms) {
  await page.waitForLoadState('networkidle', { timeout: Math.min(5000, Math.max(1000, Number(ms) || 1500)) }).catch(() => {})
  await page.waitForTimeout(Math.max(0, Number(ms) || 800)).catch(() => {})
}

async function waitLogin(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!(await hasPasswordForm(page))) return true
    await page.waitForTimeout(500)
  }
  return !(await hasPasswordForm(page))
}

async function fillAndLogin(page, account, password) {
  const pwd = page.locator('input[type="password"]:visible').first()
  if (!(await pwd.count().catch(() => 0))) return { ok: false, reason: '未找到密码输入框' }
  const userSelectors = [
    'input[name*="user" i]', 'input[name*="account" i]', 'input[name*="login" i]', 'input[id*="user" i]',
    'input[placeholder*="账号"]', 'input[placeholder*="用户名"]', 'input[placeholder*="用户"]', 'input[placeholder*="user" i]',
    'input[type="text"]:visible', 'input[type="email"]:visible',
  ]
  let filled = false
  for (const sel of userSelectors) {
    const loc = page.locator(sel).first()
    if (await loc.count().catch(() => 0) && await loc.isVisible().catch(() => false)) {
      try { await loc.fill(String(account)); filled = true; break } catch { /* next */ }
    }
  }
  if (!filled) return { ok: false, reason: '未找到可见的用户名输入框' }
  await pwd.fill(String(password))
  const captchaVisible = await page.locator('input[placeholder*="验证码"], input[name*="captcha" i], img[src*="captcha" i]').first().isVisible().catch(() => false)
  if (captchaVisible) return { ok: false, needCaptcha: true, reason: '登录页存在验证码，无法自动完成登录（请用 storageState，或传 interactiveLoginSec>0 打开有头浏览器人工登录）' }
  const btn = page.locator('button:has-text("登录"):visible, button:has-text("登 录"):visible, button[type="submit"]:visible, input[type="submit"]:visible').first()
  let clicked = false
  if (await btn.count().catch(() => 0)) {
    try { await btn.click({ timeout: 3000 }); clicked = true } catch { /* fallback Enter */ }
  }
  if (!clicked) await pwd.press('Enter').catch(() => {})
  const ok = await waitLogin(page, 15000)
  if (ok) return { ok: true }
  return { ok: false, needCaptcha: (await page.locator('input[placeholder*="验证码"], input[name*="captcha" i], img[src*="captcha" i]').first().isVisible().catch(() => false)), reason: '登录后仍停留在登录页（账号/密码错误、需要验证码或登录按钮识别失败）' }
}

async function prepareSession(page, args, env, baseUrl, envEntryUrl, timeoutMs) {
  const interactiveSec = Math.max(0, Math.round(Number(args.interactiveLoginSec) || 0))
  const candidates = loginCandidates(args, baseUrl, envEntryUrl)
  let usedUrl = ''
  let lastStatus = null
  let lastError = ''
  let loginForm = false
  for (const cand of candidates) {
    try {
      const resp = await page.goto(cand, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
      lastStatus = resp?.status() ?? null
      await settle(page, 1000)
      usedUrl = cand
      if (await hasPasswordForm(page)) { loginForm = true; break }
      // baseUrl 已经打开一个正常页面（非登录页）→ 视为已有会话；不再盲目尝试 /login
      if (cand === baseUrl && !(lastStatus >= 400) && !/\/login\/?$/i.test(new URL(page.url()).pathname)) break
    } catch (error) {
      lastError = String(error?.message || error).split('\n')[0]
    }
  }
  if (!usedUrl) throw new Error(`无法打开登录/入口页：${lastError || '未知错误'}`)
  if (!loginForm) {
    if (lastStatus >= 400) {
      throw new Error(`入口页返回 HTTP ${lastStatus}（${usedUrl}）。请确认 baseUrl 正确（例如带上下文路径 /PSH/）、或传 baseUrl/loginUrl。`)
    }
    return { ok: true, mode: 'existing-session', loginUrl: usedUrl, message: '未检测到登录页，按已有会话继续（若接口 401/403 请提供 storageState 或账号密码）。' }
  }
  const account = args.account ?? env.account ?? ''
  const password = args.password ?? env.password ?? ''
  if (!account || !password) {
    if (interactiveSec > 0) {
      const ok = await waitLogin(page, interactiveSec * 1000)
      if (!ok) throw new Error(`等待人工登录超时（${interactiveSec}s）：请在有头浏览器中完成登录后重试。`)
      return { ok: true, mode: 'interactive-login', loginUrl: usedUrl, message: `已在有头浏览器中完成登录（等待 ${interactiveSec}s 上限）。` }
    }
    throw new Error('需要登录：请传 account/password（可选 interactiveLoginSec 或 storageState），或传已认证的 headers/token。')
  }
  let attempt = await fillAndLogin(page, account, password)
  if (attempt.ok) return { ok: true, mode: 'auto-login', loginUrl: usedUrl, message: '已自动填写账号密码并检测到登录表单消失。' }
  if (interactiveSec > 0) {
    const ok = await waitLogin(page, interactiveSec * 1000)
    if (ok) return { ok: true, mode: 'interactive-login', loginUrl: usedUrl, message: `自动登录未完成（${attempt.reason || '需要验证码/人工'}），已在有头浏览器中等待人工完成（上限 ${interactiveSec}s）。` }
    throw new Error(`自动登录失败：${attempt.reason || '未知'}；等待人工登录超时（${interactiveSec}s）。`)
  }
  throw new Error(`自动登录失败：${attempt.reason || '未知'}。${attempt.needCaptcha ? '请用 storageState，或传 interactiveLoginSec>0 打开有头浏览器人工登录。' : '可通过 storageState / 已认证 headers/token 继续。'}`)
}

function installResponseCapture(context, { baseUrl, includeExternal, settleMs }) {
  const records = new Map()
  const pending = []
  const stats = { apiResponses: 0, externalSkipped: 0, staticSkipped: 0, ignored: 0, handlerErrors: 0 }
  const capturedSensitive = {}
  const baseOrigin = new URL(baseUrl).origin
  let currentPath = ''
  let capturing = false
  const record = (info) => {
    const { method, url, status, contentType, headers, body, sourcePage, bodyBuffer } = info
    const u = new URL(url)
    const { key, pathTemplate, queryKeys } = endpointKey(method, url)
    let rec = records.get(key)
    if (!rec) {
      rec = {
        key, method, pathTemplate, queryKeys, occurrences: 0, sourcePages: new Set(),
        firstSeenAt: null, lastSeenAt: null, sensitiveHeaderNames: new Set(), headers: {},
        sampleUrl: '', sampleStatus: null, sampleOk: false, sampleContentType: '', bodySample: null, bodyKind: 'none',
        sensitiveQuery: false, sensitiveBody: false, unsupportedBody: false, bodyTooBig: false,
        sampleId: 0, lastSampleAt: 0,
      }
      records.set(key, rec)
    }
    rec.occurrences += 1
    const now = new Date().toISOString()
    if (!rec.firstSeenAt) rec.firstSeenAt = now
    rec.lastSeenAt = now
    if (sourcePage) rec.sourcePages.add(sourcePage)
    const headerNames = Object.keys(headers || {})
    for (const h of headerNames) {
      const lower = h.toLowerCase()
      if (isSensitiveHeader(h)) {
        rec.sensitiveHeaderNames.add(canonicalHeader(h))
        const v = headers[h]
        if (v) {
          const ck = canonicalHeader(h)
          // Cookie 统一由 context.cookies() 在探索结束时汇总；这里先保留最新请求里的值兜底
          if (ck === 'Cookie' && capturedSensitive.Cookie) { /* keep first/context cookie later */ } else capturedSensitive[ck] = v
        }
      }
    }
    const bodyText = body || ''
    const bodySize = bodyBuffer ? bodyBuffer.length : Buffer.byteLength(bodyText)
    const reqContentType = String(headers?.['content-type'] || headers?.['Content-Type'] || '')
    const tooBig = bodySize > 64 * 1024
    const unsupported = /^multipart\//i.test(reqContentType) || /^application\/octet-stream/i.test(reqContentType)
    const sQuery = [...u.searchParams.keys()].some((k) => SENSITIVE_QUERY_RE.test(k))
    const sBody = hasSensitiveBody(bodyText, reqContentType)
    rec.sensitiveQuery = rec.sensitiveQuery || sQuery
    rec.sensitiveBody = rec.sensitiveBody || sBody
    rec.unsupportedBody = rec.unsupportedBody || unsupported || tooBig
    if (tooBig) rec.bodyTooBig = true
    const ok = status >= 200 && status < 300
    const score = (ok ? 1000 : 0) + (bodyText ? 100 : 0) + (rec.sampleId ? 0 : 10)
    if (!rec.sampleId || score > rec.sampleScore) {
      rec.sampleScore = score
      rec.sampleId += 1
      rec.sampleOk = ok
      rec.sampleStatus = status
      rec.sampleContentType = contentType || ''
      rec.sampleUrl = sQuery ? redactQuery(url).url : url
      rec.bodyKind = bodyText ? (bodyLooksJson(bodyText, reqContentType) ? 'json' : (/^[\w.-]+\/.*form/i.test(reqContentType) ? 'form' : 'text')) : 'none'
      rec.bodySample = (sBody || unsupported || tooBig) ? null : bodyText
      const outHeaders = {}
      for (const h of headerNames) {
        if (isReplayHeader(h)) {
          const v = headers[h]
          if (v !== undefined && v !== null && String(v).length <= 4096) outHeaders[canonicalHeader(h)] = String(v)
        }
      }
      rec.headers = outHeaders
    }
    void settleMs
    void currentPath
  }
  const onResponse = (response) => {
    if (!capturing) return
    const req = response.request()
    const rt = req.resourceType()
    if (!['xhr', 'fetch'].includes(rt)) { stats.ignored += 1; return }
    let u
    try { u = new URL(req.url()) } catch { stats.ignored += 1; return }
    if (!/^https?:/i.test(u.protocol)) { stats.ignored += 1; return }
    if (!includeExternal && u.origin !== baseOrigin) { stats.externalSkipped += 1; return }
    if (STATIC_EXT_RE.test(u.pathname)) { stats.staticSkipped += 1; return }
    stats.apiResponses += 1
    const p = (async () => {
      try {
        const headers = await req.allHeaders().catch(() => ({}))
        let body = ''
        let bodyBuffer = null
        try { bodyBuffer = req.postDataBuffer() } catch { bodyBuffer = null }
        try { body = bodyBuffer ? bodyBuffer.toString('utf8') : (req.postData() || '') } catch { body = '' }
        let contentType = ''
        try { contentType = String((await response.allHeaders().catch(() => ({})))['content-type'] || '').split(';')[0].trim() } catch { /* ignore */ }
        let sourcePage = ''
        try { sourcePage = new URL(req.frame().page().url()).pathname } catch { sourcePage = currentPath || '' }
        record({
          method: req.method().toUpperCase(), url: req.url(), status: response.status(), contentType,
          headers, body, bodyBuffer, sourcePage,
        })
      } catch {
        stats.handlerErrors += 1
      }
    })()
    pending.push(p)
  }
  return {
    start() { context.on('response', onResponse) },
    stop() { context.off('response', onResponse) },
    setCapturing(v) { capturing = v },
    setCurrentPath(p) { currentPath = p },
    async flush() { await Promise.allSettled(pending.splice(0)) },
    records,
    stats,
    capturedSensitive,
  }
}

async function safeInteract(page, settleMs, maxClicks = 14) {
  let clicks = 0
  const clickIf = async (loc) => {
    if (clicks >= maxClicks) return false
    try {
      const n = await loc.count()
      if (!n) return false
      for (let i = 0; i < Math.min(n, 8); i += 1) {
        const el = loc.nth(i)
        if (!(await el.isVisible().catch(() => false))) continue
        if (await el.isDisabled?.().catch(() => false)) continue
        const text = (await el.innerText({ timeout: 800 }).catch(() => '')).trim()
        if (DANGER_CLICK_RE.test(text)) continue
        const tag = await el.evaluate((n) => n.tagName.toLowerCase()).catch(() => '')
        const type = await el.getAttribute('type').catch(() => '')
        if (tag === 'button' && type === 'submit' && !/查询|搜索|详情|查看/.test(text)) continue
        await el.click({ timeout: 1500, force: true }).catch(() => {})
        clicks += 1
        await page.waitForTimeout(500).catch(() => {})
        await page.waitForLoadState('networkidle', { timeout: 2000 }).catch(() => {})
        if (clicks >= maxClicks) return true
      }
      return true
    } catch { return false }
  }
  // 页签（通常只触发 GET 查询）
  for (const sel of ['[role="tab"]:visible', '.el-tabs__item:visible', '.ant-tabs-tab:visible', '.tab-item:visible']) {
    await clickIf(page.locator(sel))
    if (clicks >= maxClicks) break
  }
  // 只读动作按钮
  for (const text of SAFE_CLICK_TEXTS) {
    if (clicks >= maxClicks) break
    await clickIf(page.getByRole('button', { name: text, exact: false }))
  }
  // 分页（最多 2 次）
  const next = page.locator('.el-pagination .btn-next:visible, .ant-pagination-next:visible, [aria-label="下一页"]:visible, button:has-text("下一页"):visible')
  for (let k = 0; k < 2 && clicks < maxClicks; k += 1) {
    try {
      const n = await next.count()
      if (!n) break
      const el = next.first()
      if (await el.isDisabled?.().catch(() => false)) break
      await el.click({ timeout: 1200, force: true }).catch(() => {})
      clicks += 1
      await page.waitForTimeout(500).catch(() => {})
    } catch { break }
  }
  void settleMs
  return clicks
}

function mergeEnvAfterDiscovery({ paths, registry, envStore, envCtx, capturedSensitive, baseUrl }) {
  const env = envCtx.env
  const merged = { ...(env.headers || {}) }
  for (const [k, v] of Object.entries(capturedSensitive || {})) {
    if (v !== undefined && v !== null && String(v) !== '') merged[canonicalHeader(k)] = String(v)
  }
  env.headers = merged
  env.url = baseUrl
  env.updatedAt = new Date().toISOString()
  upsertEnv(envStore, registry, paths, env, envCtx.regEnv)
  saveRegistry(paths, registry)
  return env
}

function buildInventorySummary(inventory) {
  const endpoints = inventory.endpoints || []
  const byMethod = {}
  for (const e of endpoints) byMethod[e.method] = (byMethod[e.method] || 0) + 1
  return {
    total: endpoints.length,
    byMethod,
    readOnly: endpoints.filter((e) => e.readOnly).length,
    autoTestable: endpoints.filter((e) => e.autoTestable).length,
    replayable: endpoints.filter((e) => e.replayable).length,
    unsafeWrite: endpoints.filter((e) => !e.readOnly && e.replayable).length,
    notReplayable: endpoints.filter((e) => !e.replayable).length,
    readOnlyByMethod: endpoints.filter((e) => e.readOnly && e.readOnlyBasis === 'method').length,
    postReadOnly: endpoints.filter((e) => e.readOnly && e.readOnlyBasis === 'post-read-path').length,
    unsafePost: endpoints.filter((e) => e.method === 'POST' && !e.readOnly).length,
  }
}

function redactSensitiveValues(endpoint, sensitiveValues) {
  if (!sensitiveValues.length) return
  const contains = (text) => sensitiveValues.some((v) => v && v.length >= 6 && String(text || '').includes(v))
  if (endpoint.bodySample && contains(endpoint.bodySample)) {
    endpoint.sensitiveBody = true
    endpoint.bodySample = null
  }
  if (endpoint.sampleUrl && contains(endpoint.sampleUrl)) {
    endpoint.sensitiveQuery = true
    // 敏感值出现在 query 以外的位置（如路径里的 token）时，直接丢弃样例 URL，避免清单泄密
    endpoint.sampleUrl = ''
  }
  if (endpoint.requestHeaders) {
    for (const [k, v] of Object.entries(endpoint.requestHeaders)) {
      if (contains(v)) delete endpoint.requestHeaders[k]
    }
  }
}

function renderInventoryMd(inventory) {
  const lines = []
  lines.push(`# 接口清单 · ${inventory.product} / ${inventory.envName}`)
  lines.push('')
  lines.push(`- **清单 ID**：${inventory.inventoryId}`)
  lines.push(`- **探索时间**：${inventory.createdAt} ｜ **范围**：${inventory.scope} ｜ **基地址**：${inventory.baseUrl}`)
  lines.push(`- **页面**：访问 ${inventory.capture.pagesVisited} 个，失败 ${inventory.capture.pagesFailed} 个；**请求**：XHR/fetch 响应 ${inventory.capture.apiResponses} 个，去重后 **${inventory.endpoints.length} 个接口**`)
  lines.push(`- **分类**：只读/读语义 ${inventory.summary.readOnly}（方法只读 ${inventory.summary.readOnlyByMethod ?? '—'}，POST 读语义 ${inventory.summary.postReadOnly ?? '—'}）｜ 自动可压测（只读+可重放）${inventory.summary.autoTestable} ｜ 写接口（可重放，需显式允许）${inventory.summary.unsafeWrite} ｜ 不可自动重放 ${inventory.summary.notReplayable}`)
  if (inventory.login?.message) lines.push(`- **登录**：${inventory.login.message}`)
  lines.push('')
  if (inventory.warnings?.length) {
    lines.push('## 探索说明 / 缺口')
    for (const w of inventory.warnings) lines.push(`- ${w}`)
    lines.push('')
  }
  lines.push('## 接口清单')
  lines.push('')
  lines.push('| ID | 方法 | 接口（路径模板 + query key） | 只读 | 可自动压测 | 状态 | 出现次数 | 来源页面 | 原因/备注 |')
  lines.push('| --- | --- | --- | --- | --- | ---: | ---: | --- | --- |')
  for (const e of inventory.endpoints) {
    const src = [...(e.sourcePages || [])].slice(0, 3).join('<br>')
    lines.push(`| ${e.id} | ${e.method} | \`${e.key.replace(/`/g, "'")}\` | ${e.readOnly ? '是' : '否'} | ${e.autoTestable ? '是' : '否'} | ${e.responseStatus ?? '—'} | ${e.occurrences} | ${src || '—'} | ${(e.reason || '').replace(/\|/g, '\\|')} |`)
  }
  if (!inventory.endpoints.length) lines.push('| — | — | — | — | — | — | — | — | 未抓到任何 XHR/fetch 接口 |')
  lines.push('')
  lines.push('> 凭据只保存在 `../环境与账密.md`；接口清单不包含 Cookie/Authorization/密码等明文值。')
  lines.push('')
  lines.push('## 页面')
  lines.push('')
  lines.push('| 页面 | 模块 | HTTP | 标题/错误 |')
  lines.push('| --- | --- | ---: | --- |')
  for (const pg of inventory.pages) {
    lines.push(`| ${pg.url} | ${(pg.modules || [pg.moduleName]).filter(Boolean).join('、') || '—'} | ${pg.status ?? '—'} | ${String(pg.title || pg.error || '').replace(/\|/g, '\\|').slice(0, 120)} |`)
  }
  lines.push('')
  return lines.join('\n')
}

async function runDiscovery(args, exec) {
  const root = resolveRoot(args, exec)
  const product = resolveProduct(root, args.product)
  const paths = perfPaths(root, product)
  ensureDir(paths.inventoryDir)
  const registry = loadRegistry(paths)
  const envStore = loadEnvStore(paths)
  const envArgs = { ...args }
  if (envArgs.authType === undefined || envArgs.authType === null || envArgs.authType === '') envArgs.authType = 'none'
  const pre = resolveEnvContext({ ...envArgs }, registry, envStore)
  const envEntryUrl = pre.env.url || ''
  const baseUrl = deriveBaseUrl(args.baseUrl || envEntryUrl)
  if (!baseUrl) throw new Error('缺少 baseUrl / 环境入口 URL：请传 baseUrl（产品入口，如 http://host:8000/PSH/）或在环境中登记 URL。')
  const envCtx = resolveEnvContext({ ...envArgs, baseUrl, url: undefined }, registry, envStore)
  const env = envCtx.env
  const timeoutMs = Math.max(5000, Math.round(Number(args.timeoutMs) || 30000))
  const settleMs = Math.max(100, Math.round(Number(args.settleMs) || 800))
  const targetsInfo = resolveTargets(args, root, product, baseUrl)
  if (!targetsInfo.targets.length) throw new Error('没有可探索的页面：' + (targetsInfo.skippedModules.map((m) => `${m.name}(${m.reason})`).join('；') || '请传 urls'))
  const { pw, path: pwPath } = resolvePlaywrightModule(args)
  const browser = await launchBrowser(pw, args)
  const warnings = []
  const login = { ok: false, mode: '', message: '' }
  let context
  let pages = []
  let inventory = null
  try {
    const explicitHeaders = {}
    for (const [k, v] of Object.entries(env.headers || {})) {
      // 仅显式参数/已有 token 或 无登录凭据时沿用已保存 headers；避免旧 Basic 头干扰新账号登录
      if (args.headers && Object.prototype.hasOwnProperty.call(args.headers, k)) explicitHeaders[k] = v
    }
    const useStoredAuth = !(args.account || args.password || args.storageState || Number(args.interactiveLoginSec) > 0)
    const authHeaders = { ...(useStoredAuth ? (env.headers || {}) : {}), ...(args.headers || {}), ...explicitHeaders }
    const storedAuth = envStore[env.name] || {}
    const hasAuthHeader = (h) => Object.keys(h).some((k) => k.toLowerCase() === 'authorization')
    if (args.token && !Object.keys(authHeaders).some((k) => k.toLowerCase() === 'authorization')) {
      authHeaders.Authorization = `Bearer ${args.token}`
    }
    if (args.authType === 'basic' && !hasAuthHeader(authHeaders)) {
      const acc = args.account ?? env.account ?? ''
      const pwd = args.password ?? env.password ?? ''
      if (acc && pwd) authHeaders.Authorization = `Basic ${Buffer.from(`${acc}:${pwd}`).toString('base64')}`
    }
    if (useStoredAuth && !hasAuthHeader(authHeaders)) {
      if (storedAuth.authType === 'bearer' && storedAuth.token) authHeaders.Authorization = `Bearer ${storedAuth.token}`
      else if (storedAuth.authType === 'basic' && storedAuth.account && storedAuth.password) {
        authHeaders.Authorization = `Basic ${Buffer.from(`${storedAuth.account}:${storedAuth.password}`).toString('base64')}`
      }
    }
    if (args.storageState && !isFile(path.resolve(root, String(args.storageState)))) {
      throw new Error(`storageState 文件不存在：${path.resolve(root, String(args.storageState))}`)
    }
    const storageState = args.storageState ? path.resolve(root, String(args.storageState)) : undefined
    context = await browser.newContext({
      viewport: { width: 1440, height: 900 }, locale: 'zh-CN', storageState,
      extraHTTPHeaders: (() => { const h = { ...authHeaders }; delete h.Cookie; delete h.cookie; return h })(),
    })
    const authCookie = authHeaders.Cookie || authHeaders.cookie
    if (authCookie) {
      const host = new URL(baseUrl).hostname
      const cookies = parseCookieHeader(authCookie).map((c) => ({ ...c, domain: host, path: '/' }))
      if (cookies.length) await context.addCookies(cookies).catch(() => {})
    }
    const page = await context.newPage()
    page.setDefaultTimeout(timeoutMs)
    const loginResult = await prepareSession(page, args, env, baseUrl, envEntryUrl, timeoutMs)
    Object.assign(login, loginResult)
    const capture = installResponseCapture(context, { baseUrl, includeExternal: args.includeExternal === true, settleMs })
    capture.start()
    capture.setCapturing(true)
    const settleMsForPage = settleMs
    for (const target of targetsInfo.targets) {
      const rec = { url: target.url, moduleName: target.name, modules: target.modules || [target.name], status: null, title: '', error: '' }
      capture.setCurrentPath(new URL(target.url).pathname)
      try {
        const resp = await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
        rec.status = resp?.status() ?? null
        await page.waitForLoadState('networkidle', { timeout: Math.min(5000, timeoutMs) }).catch(() => {})
        await page.waitForTimeout(settleMsForPage).catch(() => {})
        rec.title = await page.title().catch(() => '')
        if (await hasPasswordForm(page)) { rec.error = '页面停留在登录页（会话无效）'; warnings.push(`页面 ${target.url} 需要登录/会话失效`); }
        if (args.interact !== false) await safeInteract(page, settleMsForPage)
        await capture.flush()
      } catch (error) {
        rec.error = String(error?.message || error).split('\n')[0]
        warnings.push(`页面访问失败：${target.url}（${rec.error}）`)
      }
      pages.push(rec)
    }
    capture.setCapturing(false)
    await capture.flush()
    capture.stop()
    let cookies = []
    try { cookies = await context.cookies(baseUrl) } catch { /* ignore */ }
    if (cookies.length) capture.capturedSensitive.Cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ')
    // 额外兜底：如果没有任何请求带 Cookie/Authorization，保留原 env headers（不覆盖成空）
    const endpoints = []
    for (const rec of capture.records.values()) {
      const methodRead = ['GET', 'HEAD', 'OPTIONS'].includes(rec.method)
      const mutationSegments = mutationSegmentsOf(rec.pathTemplate)
      const mutationByPath = mutationSegments.length > 0
      let readOnly = false
      let readOnlyBasis = 'write-method'
      if (methodRead) { readOnly = true; readOnlyBasis = 'method' }
      else if (rec.method === 'POST' && !mutationByPath) { readOnly = true; readOnlyBasis = 'post-read-path' }
      else { readOnly = false; readOnlyBasis = mutationByPath ? 'mutation-path' : 'write-method' }
      const authRelated = /\/(login|logout|captcha|oauth|sso|refresh)(\/|$)|refreshToken/i.test(rec.pathTemplate || '')
      const replayable = Boolean(rec.sampleOk && !rec.sensitiveQuery && !rec.sensitiveBody && !rec.unsupportedBody)
      const autoTestable = Boolean(readOnly && replayable && !authRelated)
      let reason = ''
      if (!rec.sampleOk) reason = '没有 2xx 响应样例（未登录/鉴权失败/页面报错）'
      else if (rec.sensitiveQuery) reason = 'URL 含敏感 query 参数（已脱敏，不可自动重放）'
      else if (rec.sensitiveBody) reason = '请求体含敏感字段（已脱敏，不可自动重放）'
      else if (rec.unsupportedBody) reason = '二进制/多部分/过大的请求体（不支持自动重放）'
      else if (!readOnly) reason = `写语义接口（${mutationByPath ? `路径含写动作段 ${mutationSegments.join('/')}` : rec.method}，有副作用；需显式 includeUnsafe:true）`
      else if (authRelated) reason = '登录/鉴权/验证码相关接口（不作为并发压测对象）'
      endpoints.push({
        key: rec.key, method: rec.method, pathTemplate: rec.pathTemplate, queryKeys: rec.queryKeys,
        sampleUrl: rec.sampleUrl, requestHeaders: rec.headers || {}, sensitiveHeaderNames: [...rec.sensitiveHeaderNames],
        bodySample: rec.bodySample, bodyKind: rec.bodyKind, responseStatus: rec.sampleStatus,
        responseContentType: rec.sampleContentType, occurrences: rec.occurrences,
        sourcePages: [...rec.sourcePages], firstSeenAt: rec.firstSeenAt, lastSeenAt: rec.lastSeenAt,
        readOnly, readOnlyBasis, mutationSegments, replayable, autoTestable, authRelated,
        sensitiveQuery: rec.sensitiveQuery, sensitiveBody: rec.sensitiveBody, unsupportedBody: rec.unsupportedBody,
        reason,
      })
    }
    const sensitiveValues = Object.values(capture.capturedSensitive).filter((v) => v && v.length >= 6)
    for (const e of endpoints) {
      redactSensitiveValues(e, sensitiveValues)
      if (e.replayable && (e.sensitiveQuery || e.sensitiveBody)) {
        e.replayable = false
        e.autoTestable = false
        e.reason = e.reason || '敏感值脱敏后不可自动重放'
      }
    }
    endpoints.sort((a, b) => a.method.localeCompare(b.method) || a.pathTemplate.localeCompare(b.pathTemplate) || a.key.localeCompare(b.key))
    endpoints.forEach((e, i) => { e.id = `EP${String(i + 1).padStart(3, '0')}` })
    // 保存鉴权头（只写 env md，不进清单）
    mergeEnvAfterDiscovery({ paths, registry, envStore, envCtx, capturedSensitive: capture.capturedSensitive, baseUrl })
    if (!Object.keys(capture.capturedSensitive).length) warnings.push('未捕获到带 Cookie/Authorization 的请求头；若后续压测返回 401/403，请用 storageState 或重新登录采集。')
    const inventoryId = uniqueInventoryId(paths.inventoryDir, `${stamp()}-${args.scope ? String(args.scope) : 'discovery'}`)
    const captureStats = {
      pagesVisited: pages.filter((p) => p.status !== null).length,
      pagesFailed: pages.filter((p) => p.error && !p.title).length,
      apiResponses: capture.stats.apiResponses, externalSkipped: capture.stats.externalSkipped,
      staticSkipped: capture.stats.staticSkipped, ignored: capture.stats.ignored, handlerErrors: capture.stats.handlerErrors,
      interact: args.interact !== false, settleMs, externalIncluded: args.includeExternal === true,
    }
    inventory = {
      schema: 'dsh-perf-inventory/1', inventoryId, product, envName: env.name, scope: targetsInfo.scope,
      baseUrl, createdAt: new Date().toISOString(), capture: captureStats,
      login: { ok: login.ok, mode: login.mode, message: login.message, loginUrl: login.loginUrl || '' },
      modules: targetsInfo.targets.map((t) => ({ name: t.name, route: t.route, url: t.url, modules: t.modules || [] })),
      skippedModules: targetsInfo.skippedModules, pages, endpoints, warnings,
      playwright: pwPath,
    }
    inventory.summary = buildInventorySummary(inventory)
    const inventoryPath = path.join(paths.inventoryDir, `${inventoryId}.json`)
    const inventoryMdPath = path.join(paths.inventoryDir, `${inventoryId}.md`)
    writeJson(inventoryPath, inventory)
    fs.writeFileSync(inventoryMdPath, renderInventoryMd(inventory), 'utf8')
    inventory._file = inventoryPath
    inventory._mdFile = inventoryMdPath
    return { root, product, paths, inventory, env }
  } finally {
    try { await context?.close() } catch { /* ignore */ }
    try { await browser.close() } catch { /* ignore */ }
  }
}

function uniqueInventoryId(dir, base) {
  let name = base
  let i = 2
  while (fs.existsSync(path.join(dir, `${name}.json`))) { name = `${base}-${i}`; i += 1 }
  return name
}

function inventoryText(inventory, paths) {
  const s = inventory.summary
  const lines = []
  lines.push('# 页面接口探索完成（接口清单）')
  lines.push('')
  lines.push(`- **产品 / 环境**：${inventory.product} / ${inventory.envName}`)
  lines.push(`- **范围 / 基地址**：${inventory.scope} ｜ ${inventory.baseUrl}`)
  lines.push(`- **登录**：${inventory.login.message || (inventory.login.ok ? '成功' : '—')}`)
  lines.push(`- **页面**：访问 ${inventory.capture.pagesVisited} 个（失败 ${inventory.capture.pagesFailed}），XHR/fetch 响应 ${inventory.capture.apiResponses} 个`)
  lines.push(`- **接口**：去重后 **${s.total} 个**；只读/读语义 ${s.readOnly}（方法只读 ${s.readOnlyByMethod ?? '—'}、POST 读语义 ${s.postReadOnly ?? '—'}）、自动可压测 ${s.autoTestable}、写接口 ${s.unsafeWrite}、不可自动重放 ${s.notReplayable}`)
  if (s.postReadOnly) lines.push(`- **POST 读语义**：${s.postReadOnly} 个 POST 接口在页面加载/只读安全交互中触发，且路径不含写动作段 → 归为读语义可测（如 /getList、/page、/dashboard/...）；仍含写动作段的 POST / PUT / PATCH / DELETE 默认不测`)
  if (inventory.capture.externalSkipped) lines.push(`- **外部域请求已跳过**：${inventory.capture.externalSkipped} 个（需要时传 includeExternal:true）`)
  if (inventory.capture.staticSkipped) lines.push(`- **静态资源已过滤**：${inventory.capture.staticSkipped} 个`)
  lines.push(`- **接口清单**：\`${inventory._file}\``)
  lines.push(`- **可读清单**：\`${inventory._mdFile}\``)
  lines.push(`- **凭据**：捕获的 Cookie/Authorization 已写入 \`${paths.envMd}\`（清单/报告不含明文）`)
  lines.push('')
  if (inventory.warnings?.length) {
    lines.push('## 注意事项')
    for (const w of inventory.warnings.slice(0, 12)) lines.push(`- ${w}`)
    lines.push('')
  }
  lines.push('## 接口（前 80 条）')
  lines.push('')
  if (inventory.endpoints.length) {
    lines.push('| ID | 方法 | 接口 | 只读 | 自动可压测 | 状态 | 备注 |')
    lines.push('| --- | --- | --- | --- | --- | ---: | --- |')
    for (const e of inventory.endpoints.slice(0, 80)) {
      lines.push(`| ${e.id} | ${e.method} | \`${e.key.replace(/`/g, "'")}\` | ${e.readOnly ? '是' : '否'} | ${e.autoTestable ? '是' : '否'} | ${e.responseStatus ?? '—'} | ${(e.reason || '').replace(/\|/g, '\\|')} |`)
    }
    if (inventory.endpoints.length > 80) lines.push(`| … | | 其余 ${inventory.endpoints.length - 80} 个见接口清单 | | | | |`)
  } else {
    lines.push('未抓到任何 XHR/fetch 接口。请检查登录是否成功、baseUrl 是否正确，或传入 `urls` / `storageState`。')
  }
  lines.push('')
  lines.push('## 下一步')
  lines.push(`- 对接口做并发阶梯并求最大安全并发：调用 \`perf_concurrency\`（传 inventoryId="${inventory.inventoryId}"）；默认只测只读且可重放的接口；写接口必须显式 includeUnsafe:true（会产生副作用，需用户确认）。`)
  lines.push('- 接口多 / 测试时间长时传 `background:true`，返回批次 ID 后用 `perf_status {batchId}` 轮询。')
  lines.push('- 默认并发阶梯 1→2→4→8→16→32→50（每阶段 5 秒、同阶段所有线程同时发起，rampUp=0），SLA 未给时以错误率 ≤1% 兜底；可用 maxThreads/stages/stageDurationSec/sla 调整。')
  return lines.join('\n')
}

export async function discoverPerformance(args = {}, exec) {
  const out = await runDiscovery(args, exec)
  const { inventory, paths } = out
  const text = inventoryText(inventory, paths)
  const data = {
    kind: 'perf_discover', inventoryId: inventory.inventoryId, product: inventory.product, envName: inventory.envName,
    scope: inventory.scope, baseUrl: inventory.baseUrl, inventoryPath: inventory._file, inventoryMdPath: inventory._mdFile,
    summary: inventory.summary, capture: inventory.capture, login: inventory.login, warnings: inventory.warnings,
    pages: inventory.pages, skippedModules: inventory.skippedModules,
    endpoints: inventory.endpoints.slice(0, 200).map(({ id, key, method, pathTemplate, queryKeys, readOnly, readOnlyBasis, replayable, autoTestable, authRelated, responseStatus, occurrences, reason, sampleUrl, sensitiveHeaderNames }) => ({
      id, key, method, pathTemplate, queryKeys, readOnly, readOnlyBasis, replayable, autoTestable, authRelated, responseStatus, occurrences, reason, sampleUrl, sensitiveHeaderNames,
    })),
    endpointsTruncated: Math.max(0, inventory.endpoints.length - 200),
    envMd: paths.envMd,
  }
  return { text, dataJson: JSON.stringify(data) }
}

// ---------------------------------------------------------------------------
// 接口并发批次（最大并发）
// ---------------------------------------------------------------------------

function loadLatestInventory({ root, product, args }) {
  const paths = perfPaths(root, product)
  ensureDir(paths.inventoryDir)
  const id = args.inventoryId ? String(args.inventoryId).trim() : ''
  let file = ''
  let inv = null
  if (id) {
    file = path.join(paths.inventoryDir, `${id}.json`)
    inv = readJson(file, null)
    if (!inv) throw new Error(`找不到接口清单：${file}（先调用 perf_discover）`)
  } else {
    const files = fs.readdirSync(paths.inventoryDir).filter((f) => f.endsWith('.json'))
    const sorted = files.map((f) => ({ f, p: path.join(paths.inventoryDir, f) })).sort((a, b) => {
      const ta = fs.statSync(a.p).mtimeMs
      const tb = fs.statSync(b.p).mtimeMs
      return tb - ta
    })
    const envName = args.env ? String(args.env).trim() : ''
    for (const { f, p } of sorted) {
      const obj = readJson(p, null)
      if (!obj || obj.schema !== 'dsh-perf-inventory/1') continue
      if (envName && obj.envName !== envName) continue
      file = p; inv = obj; break
    }
    if (!inv) throw new Error(`还没有接口清单（_性能测试/接口清单/）。请先调用 perf_discover 探索产品/模块页面。`)
  }
  if (inv.schema !== 'dsh-perf-inventory/1') throw new Error(`不是有效的接口清单：${file}`)
  return { paths, inventory: inv, file }
}

function buildLadder(minThreads, maxThreads) {
  const min = Math.max(1, Math.round(Number(minThreads) || 1))
  const max = Math.max(min, Math.round(Number(maxThreads) || 50))
  const out = [min]
  let t = min
  while (t < max) {
    const next = t === 1 ? 2 : t * 2
    t = Math.min(max, next)
    if (out[out.length - 1] !== t) out.push(t)
  }
  return out
}

function selectEndpoints(inventory, args) {
  const all = Array.isArray(inventory.endpoints) ? inventory.endpoints : []
  const ids = new Set(toList(args.endpointIds ?? args.ids))
  const methods = new Set(toList(args.methods).map((m) => m.toUpperCase()))
  let includeRe = null
  let excludeRe = null
  try { if (args.include) includeRe = new RegExp(String(args.include), 'i') } catch { throw new Error('include 不是合法正则表达式') }
  try { if (args.exclude) excludeRe = new RegExp(String(args.exclude), 'i') } catch { throw new Error('exclude 不是合法正则表达式') }
  const allowUnsafe = args.includeUnsafe === true || args.onlySafe === false
  const skip = { unsafe: 0, notReplayable: 0, authRelated: 0, filtered: 0, capped: 0 }
  const matched = []
  for (const e of all) {
    if (ids.size && !ids.has(e.id)) { skip.filtered += 1; continue }
    if (methods.size && !methods.has(e.method)) { skip.filtered += 1; continue }
    if (includeRe && !includeRe.test(e.key)) { skip.filtered += 1; continue }
    if (excludeRe && excludeRe.test(e.key)) { skip.filtered += 1; continue }
    if (e.authRelated) { skip.authRelated += 1; continue }
    if (!e.replayable) { skip.notReplayable += 1; continue }
    if (!allowUnsafe && !e.readOnly) { skip.unsafe += 1; continue }
    matched.push(e)
  }
  const cap = Math.max(0, Math.round(Number(args.maxEndpoints) || 0))
  let selected = matched
  if (cap && matched.length > cap) { selected = matched.slice(0, cap); skip.capped = matched.length - cap }
  return { selected, skip, allowUnsafe, total: all.length, matched: matched.length }
}

function batchIdFor(paths) {
  const base = `${stamp()}-concurrency-batch`
  let name = base
  let i = 2
  while (fs.existsSync(path.join(paths.batchDir, `${name}.json`))) { name = `${base}-${i}`; i += 1 }
  return name
}

function stagePlan(args) {
  if (Array.isArray(args.stages) && args.stages.length) {
    const stages = args.stages.map((s, i) => {
      const t = Number(s.threads ?? s.concurrency)
      const d = Number(s.durationSec ?? s.duration ?? s.seconds)
      if (!Number.isFinite(t) || t < 1) throw new Error(`stages[${i}].threads 需 ≥1`)
      if (!Number.isFinite(d) || d < 1) throw new Error(`stages[${i}].durationSec 需 ≥1 秒`)
      return { threads: Math.round(t), durationSec: Math.round(d), rampUpSec: Number.isFinite(Number(s.rampUpSec)) ? Math.max(0, Math.round(Number(s.rampUpSec))) : 0 }
    })
    return { stages, maxThreads: Math.max(...stages.map((s) => s.threads)), minThreads: Math.min(...stages.map((s) => s.threads)) }
  }
  const stageDurationSec = Math.max(1, Math.round(Number(args.stageDurationSec) || 5))
  const minThreads = Math.max(1, Math.round(Number(args.minThreads) || 1))
  const maxThreads = Math.max(minThreads, Math.round(Number(args.maxThreads) || 50))
  const ladder = buildLadder(minThreads, maxThreads)
  return {
    stages: ladder.map((t) => ({ threads: t, durationSec: stageDurationSec, rampUpSec: 0 })),
    maxThreads, minThreads,
  }
}

function normalizeBatchSla(raw) {
  if (raw === undefined || raw === null || raw === '') return { sla: { errorRatePct: 1 }, defaulted: true, note: '未提供 SLA，默认以错误率 ≤1% 作为最大安全并发判据；建议显式传 sla（如 p95Ms/p99Ms/avgMs/errorRatePct/minRps）' }
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw) } catch { throw new Error('sla 需为对象，如 {"p95Ms":500,"errorRatePct":0.1}') }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('sla 需为对象')
  return { sla: raw, defaulted: false, note: '按传入 SLA 判定各阶段是否安全' }
}

async function prepareBatch(args, exec) {
  const root = resolveRoot(args, exec)
  const product = resolveProduct(root, args.product)
  const loaded = loadLatestInventory({ root, product, args })
  const { paths, inventory, file } = loaded
  if (args.env && String(args.env) !== inventory.envName) {
    throw new Error(`清单 ${inventory.inventoryId} 属于环境 ${inventory.envName}，与传入 env=${args.env} 不一致；请重新 perf_discover 或省略 env。`)
  }
  if (inventory.envName && !args.env) args = { ...args, env: inventory.envName }
  const sel = selectEndpoints(inventory, args)
  if (!sel.selected.length) {
    const detail = `清单共 ${sel.total} 个接口；不满足条件：写接口 ${sel.skip.unsafe}、不可自动重放 ${sel.skip.notReplayable}、鉴权相关 ${sel.skip.authRelated}、被过滤 ${sel.skip.filtered}。`
    throw new Error(`没有可测试的接口。${detail}${sel.skip.unsafe ? ' 如确认要压写接口，请显式传 includeUnsafe:true（会产生副作用）。' : ''}`)
  }
  const sg = stagePlan(args)
  const slaInfo = normalizeBatchSla(args.sla)
  const batchId = batchIdFor(paths)
  const warmupSec = Math.max(0, Math.round(Number(args.warmupSec ?? 2)))
  const totalStageSec = sg.stages.reduce((s, x) => s + x.durationSec, 0)
  const estimatePerEndpoint = totalStageSec + warmupSec + 20
  const state = {
    schema: 'dsh-perf-concurrency-batch/1', batchId, product, envName: inventory.envName, inventoryId: inventory.inventoryId,
    inventoryFile: file, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    status: 'queued', background: args.background === true,
    config: {
      maxThreads: sg.maxThreads, minThreads: sg.minThreads, stages: sg.stages, stageDurationSec: args.stageDurationSec ?? null,
      warmupSec, sla: slaInfo.sla, slaDefaulted: slaInfo.defaulted, recommendSla: slaInfo.defaulted,
      includeUnsafe: sel.allowUnsafe, onlySafe: !sel.allowUnsafe, thinkTimeMs: Number(args.thinkTimeMs) || 0, maxEndpoints: args.maxEndpoints ?? null,
    },
    estimateSeconds: estimatePerEndpoint * sel.selected.length,
    counts: { total: sel.selected.length, pending: sel.selected.length, running: 0, completed: 0, failed: 0, skipped: sel.skip },
    items: sel.selected.map((e) => ({
      endpointId: e.id, key: e.key, method: e.method, pathTemplate: e.pathTemplate, sampleUrl: e.sampleUrl,
      status: 'pending', planId: null, runId: null, reportPath: null, maxSafeThreads: null, maxSafeThroughputRps: null,
      maxSafeP95Ms: null, maxSafeP99Ms: null, watermarkThreads: null, breachStage: null, reachedTestedLimit: false,
      error: null, startedAt: null, finishedAt: null,
    })),
    endpointById: null,
  }
  delete state.endpointById
  state.reportPath = path.join(paths.reportDir, `${batchId}-接口并发批次报告.md`)
  state.statePath = path.join(paths.batchDir, `${batchId}.json`)
  state.slaNote = slaInfo.note
  state.selected = sel.selected
  return {
    root, product, paths, inventory, inventoryFile: file, batchId, state, selected: sel.selected,
    sg, sla: slaInfo.sla, warmupSec, allowUnsafe: sel.allowUnsafe, skip: sel.skip, done: 0,
  }
}

function saveBatch(prep) {
  prep.state.updatedAt = new Date().toISOString()
  const { selected, ...persist } = prep.state
  writeJson(prep.state.statePath, persist)
}

function updateBatchCounts(prep) {
  const items = prep.state.items
  prep.state.counts = {
    ...prep.state.counts,
    total: items.length,
    pending: items.filter((i) => i.status === 'pending').length,
    running: items.filter((i) => i.status === 'running').length,
    completed: items.filter((i) => i.status === 'completed').length,
    failed: items.filter((i) => i.status === 'failed').length,
  }
}

function buildEndpointPlanArgs(prep, item, ep) {
  const stages = prep.sg.stages
  return {
    root: prep.root, product: prep.product, env: prep.inventory.envName, baseUrl: prep.inventory.baseUrl,
    steps: [{
      method: ep.method, url: ep.sampleUrl,
      headers: { ...(ep.requestHeaders || {}) },
      body: ep.bodySample || undefined,
      label: `${ep.id} ${ep.method} ${ep.pathTemplate}`,
    }],
    scenario: 'capacity', threads: prep.sg.maxThreads, stages, durationSec: stages.reduce((s, x) => s + x.durationSec, 0),
    warmupSec: prep.warmupSec, thinkTimeMs: Number(prep.state.config.thinkTimeMs) || 0,
    sla: prep.sla, dataReady: true, autoRetryOnOverload: false,
    note: `接口并发探测（最大并发）：接口清单 ${prep.inventory.inventoryId} / ${ep.id}；来源页面 ${(ep.sourcePages || []).slice(0, 2).join(', ') || '—'}${prep.allowUnsafe && !ep.readOnly ? '；⚠️ 写接口（已显式 includeUnsafe）' : ''}`,
    planId: `${prep.batchId}-${ep.id}`,
  }
}

async function runBatchLoop(prep, exec) {
  const st = prep.state
  st.status = 'running'
  st.startedAt = new Date().toISOString()
  saveBatch(prep)
  const epById = new Map(prep.selected.map((e) => [e.id, e]))
  try {
    for (let idx = 0; idx < st.items.length; idx += 1) {
      const item = st.items[idx]
      const ep = epById.get(item.endpointId)
      if (!ep) continue
      item.status = 'running'
      item.startedAt = new Date().toISOString()
      st.current = { endpointId: item.endpointId, index: idx + 1, total: st.items.length }
      updateBatchCounts(prep)
      saveBatch(prep)
      try {
        const planRes = await preparePlan(buildEndpointPlanArgs(prep, item, ep), exec)
        if (!planRes.ready) {
          const miss = (planRes.missing || []).map((m) => `${m.field}: ${m.question}`).join('；')
          throw new Error(`接口 ${ep.id} 计划不就绪：${miss || '未知原因'}`)
        }
        item.planId = planRes.plan.planId
        saveBatch(prep)
        const runRes = await runPerformance({ root: prep.root, product: prep.product, planId: planRes.plan.planId }, exec)
        const data = JSON.parse(runRes.dataJson)
        item.runId = data.runId || null
        item.reportPath = data.reportPath || null
        if (data.status === 'completed') {
          const cap = data.capacity || {}
          item.status = 'completed'
          item.threadsTested = data.threads
          item.maxSafeThreads = cap.maxSafeThreads ?? null
          item.maxSafeThroughputRps = cap.maxSafeThroughputRps ?? null
          item.maxSafeP95Ms = cap.maxSafeP95Ms ?? null
          item.maxSafeP99Ms = cap.maxSafeP99Ms ?? null
          item.maxSafeAvgMs = cap.maxSafeAvgMs ?? null
          item.watermarkThreads = cap.watermarkThreads ?? null
          item.breachStage = cap.breachStage || null
          item.reachedTestedLimit = Boolean(!cap.breachStage && cap.maxSafeThreads)
          item.verdict = data.verdict || null
          item.metrics = data.metrics || null
          item.error = null
        } else {
          item.status = 'failed'
          item.error = data.error || `运行状态 ${data.status || '未知'}`
        }
      } catch (error) {
        item.status = 'failed'
        item.error = String(error?.message || error)
      }
      item.finishedAt = new Date().toISOString()
      st.current = null
      updateBatchCounts(prep)
      st.updatedAt = new Date().toISOString()
      saveBatch(prep)
    }
    st.status = 'completed'
  } catch (error) {
    st.status = 'failed'
    st.error = String(error?.message || error)
  }
  st.finishedAt = new Date().toISOString()
  st.current = null
  updateBatchCounts(prep)
  st.reportPath = writeBatchReport(prep)
  saveBatch(prep)
  return st
}

function fmtMaybe(v) { return v === null || v === undefined ? '—' : v }

function writeBatchReport(prep) {
  const st = prep.state
  const lines = []
  lines.push(`# ${st.product} · 接口并发阶梯测试批次报告`)
  lines.push('')
  lines.push(`- **批次 ID**：${st.batchId} ｜ **环境**：${st.envName} ｜ **接口清单**：${st.inventoryId}`)
  lines.push(`- **开始 / 结束**：${humanTime(st.startedAt || st.createdAt)} ~ ${humanTime(st.finishedAt || st.updatedAt)}`)
  lines.push(`- **状态**：${st.status} ｜ **接口数**：${st.counts.total}（完成 ${st.counts.completed}，失败 ${st.counts.failed}）`)
  lines.push(`- **并发阶梯**：${st.config.stages.map((s) => `${s.threads} 线程 × ${s.durationSec}s`).join(' → ')}（每阶段 rampUp=0：同阶段所有线程同时发起）`)
  lines.push(`- **预热**：${st.config.warmupSec} 秒 ｜ **思考时间**：${st.config.thinkTimeMs} ms ｜ **SLA**：${JSON.stringify(st.config.sla)}${st.config.slaDefaulted ? '（未提供 SLA，默认错误率 ≤1% 兜底）' : ''}`)
  lines.push(`- **选择范围**：${st.config.includeUnsafe ? '包含写接口（❗有副作用，已显式 includeUnsafe:true）' : '仅只读且可自动重放接口'}`)
  lines.push(`- **预计耗时**：约 ${st.estimateSeconds} 秒（实际 ${Math.max(1, Math.round((new Date(st.finishedAt || Date.now()) - new Date(st.startedAt || st.createdAt)) / 1000))} 秒）`)
  lines.push('')
  lines.push('## 最大安全并发结果（每个接口独立压测）')
  lines.push('')
  lines.push('| 接口 | 方法 | 接口路径 | 状态 | 最大安全并发 | 安全吞吐(req/s) | 安全 P95(ms) | 安全 P99(ms) | 首次越界阶段 | 说明 |')
  lines.push('| --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- |')
  for (const it of st.items) {
    let maxText = fmtMaybe(it.maxSafeThreads)
    if (it.status === 'completed' && it.maxSafeThreads !== null && it.maxSafeThreads !== undefined && it.reachedTestedLimit) maxText = `${it.maxSafeThreads}*`
    let breach = '—'
    if (it.breachStage) {
      const b = it.breachStage
      const why = []
      if (Number(b.errorRatePct) > (Number(st.config.sla.errorRatePct) || 1)) why.push(`错误率 ${b.errorRatePct}%`)
      if (st.config.sla.p95Ms && Number(b.p95Ms) > Number(st.config.sla.p95Ms)) why.push(`P95 ${b.p95Ms}ms`)
      if (st.config.sla.p99Ms && Number(b.p99Ms) > Number(st.config.sla.p99Ms)) why.push(`P99 ${b.p99Ms}ms`)
      if (st.config.sla.avgMs && Number(b.avgMs) > Number(st.config.sla.avgMs)) why.push(`平均 ${b.avgMs}ms`)
      if (st.config.sla.minRps && Number(b.throughputRps) < Number(st.config.sla.minRps)) why.push(`吞吐 ${b.throughputRps}<${st.config.sla.minRps}`)
      breach = `第${b.index}阶段 ${b.threads} 线程（${why.join('、') || '超阈值'}）`
    }
    const note = it.error ? it.error : (it.reachedTestedLimit ? '测试上限内均未越界（* 上限未再提高，建议提高 maxThreads 复测）' : (it.status === 'completed' && it.maxSafeThreads === null ? '首阶段即越界/无安全阶段' : ''))
    const rp = it.reportPath ? path.basename(it.reportPath) : ''
    lines.push(`| ${it.endpointId} | ${it.method} | \`${String(it.pathTemplate).replace(/\|/g, '\\|')}\` | ${it.status} | ${maxText} | ${fmtMaybe(it.maxSafeThroughputRps)} | ${fmtMaybe(it.maxSafeP95Ms)} | ${fmtMaybe(it.maxSafeP99Ms)} | ${breach} | ${(note + (rp ? `；报告 \`${rp}\`` : '')).replace(/\|/g, '\\|')} |`)
  }
  lines.push('')
  lines.push('## 判定口径')
  lines.push('')
  lines.push('- **最大安全并发**：在逐级升高的并发阶段中，**满足 SLA 的最高并发阶段**；SLA 未传时默认错误率 ≤1%。如还设置了 P95/P99/平均时延/最低吞吐，则同时校验。')
  lines.push('- 每个接口独立压测（不是多接口混合）：同一阶段内所有线程 **同时发起**（`rampUpSec=0`），无思考时间（`thinkTimeMs=0`）即最大压力并发。')
  lines.push('- `*` 表示在设定 `maxThreads` 内所有阶段都满足阈值，**未探测到上限**；要找到真正上限，提高 `maxThreads` 复测。')
  lines.push('- 首次越界阶段之后可能还有更高阶段；以通过的最高并发为“最大安全并发”，越界阶段用于定位瓶颈。')
  lines.push('- 只读接口默认纳入；写接口（POST/PUT/PATCH/DELETE）可能有副作用，默认排除，只有显式 `includeUnsafe:true` 才测且不会回滚数据。')
  lines.push('- 凭据来自 perf_discover 捕获并存入 `_性能测试/环境与账密.md`；若过期需重新采集。报告/清单不含明文凭据。')
  lines.push('')
  lines.push('## 失败/跳过')
  lines.push('')
  const failed = st.items.filter((i) => i.status === 'failed')
  if (failed.length) for (const it of failed) lines.push(`- ${it.endpointId} ${it.key}：${it.error || '未知错误'}`)
  else lines.push('- 无失败项')
  if (st.counts.skipped) lines.push(`- 选择阶段跳过：写接口 ${st.counts.skipped.unsafe}、不可自动重放 ${st.counts.skipped.notReplayable}、鉴权相关 ${st.counts.skipped.authRelated}、被过滤 ${st.counts.skipped.filtered}、超过 maxEndpoints ${st.counts.skipped.capped}`)
  lines.push('')
  fs.writeFileSync(st.reportPath, lines.join('\n'), 'utf8')
  return st.reportPath
}

function batchResultText(prep, mode) {
  const st = prep.state
  const lines = []
  if (mode === 'running') {
    lines.push('# 接口并发阶梯测试已启动（后台运行）')
    lines.push('')
    lines.push('- **状态**：running（每个接口会独立创建一个容量阶梯测试并执行；本次工具调用已返回）')
  } else {
    lines.push('# 接口并发阶梯测试结果（最大并发探测）')
    lines.push('')
    lines.push(`- **状态**：${st.status} ｜ **完成** ${st.counts.completed} / ${st.counts.total} ｜ **失败** ${st.counts.failed}`)
  }
  lines.push(`- **批次 ID**：${st.batchId} ｜ **环境**：${st.envName} ｜ **接口清单**：${st.inventoryId}`)
  lines.push(`- **并发阶梯**：${st.config.stages.map((s) => `${s.threads}×${s.durationSec}s`).join(' → ')}（rampUp=0，同一阶段所有线程同时发起）`)
  lines.push(`- **SLA**：${JSON.stringify(st.config.sla)}${st.config.slaDefaulted ? '（未提供，默认错误率≤1%）' : ''}`)
  lines.push(`- **范围**：${st.config.includeUnsafe ? '包含写接口（❗已显式 includeUnsafe:true，有副作用）' : '仅只读且可自动重放接口'} ｜ **接口数**：${st.counts.total}`)
  if (mode === 'running') {
    lines.push(`- **预计耗时**：约 ${Math.round(st.estimateSeconds / 60 * 10) / 10} 分钟`)
    lines.push(`- **状态文件**：\`${st.statePath}\``)
    lines.push(`- **下一步**：用 \`perf_status { product: "${st.product}", batchId: "${st.batchId}" }\` 查询进度；完成后查看批次报告。`)
    lines.push('- 后台任务在当前 DSH 进程内运行，退出 DSH 会中断。')
    lines.push('')
    lines.push('## 测试列表（按接口逐项，可能较慢）')
    lines.push('')
    lines.push('| 接口 | 方法 | 路径 | 状态 |')
    lines.push('| --- | --- | --- | --- |')
    for (const it of st.items.slice(0, 40)) lines.push(`| ${it.endpointId} | ${it.method} | \`${it.pathTemplate}\` | ${it.status} |`)
    if (st.items.length > 40) lines.push(`| … | | 其余 ${st.items.length - 40} 个见批次状态文件 | |`)
    lines.push('')
    return lines.join('\n')
  }
  lines.push(`- **实际耗时**：约 ${Math.max(1, Math.round((new Date(st.finishedAt || Date.now()) - new Date(st.startedAt || st.createdAt)) / 1000))} 秒`)
  lines.push(`- **批次报告**：\`${st.reportPath}\``)
  lines.push(`- **批次状态**：\`${st.statePath}\``)
  lines.push('')
  lines.push('## 最大安全并发（每个接口独立压测）')
  lines.push('')
  lines.push('| 接口 | 方法 | 路径 | 最大安全并发 | 安全吞吐(req/s) | 安全 P95(ms) | 首次越界阶段 | 状态 |')
  lines.push('| --- | --- | --- | ---: | ---: | ---: | --- | --- |')
  for (const it of st.items.slice(0, 40)) {
    const mx = it.maxSafeThreads === null || it.maxSafeThreads === undefined ? '—' : `${it.maxSafeThreads}${it.reachedTestedLimit ? '*' : ''}`
    let br = '—'
    if (it.breachStage) br = `第${it.breachStage.index}阶段 ${it.breachStage.threads} 线程`
    lines.push(`| ${it.endpointId} | ${it.method} | \`${it.pathTemplate}\` | ${mx} | ${fmtMaybe(it.maxSafeThroughputRps)} | ${fmtMaybe(it.maxSafeP95Ms)} | ${br} | ${it.status} |`)
  }
  if (st.items.length > 40) lines.push(`| … | | 其余 ${st.items.length - 40} 个见批次报告 | | | | | |`)
  lines.push('')
  lines.push('> `*` = 在设定 maxThreads 内均满足阈值，未探到上限；需提高 maxThreads 复测。写接口默认不测；传 includeUnsafe:true 才包含且不会回滚数据。')
  lines.push('')
  const failed = st.items.filter((i) => i.status === 'failed')
  if (failed.length) {
    lines.push('## 失败项')
    for (const it of failed.slice(0, 20)) lines.push(`- ${it.endpointId} ${it.key}：${it.error || '未知错误'}`)
    lines.push('')
  }
  return lines.join('\n')
}

export async function concurrencyBatch(args = {}, exec) {
  const prep = await prepareBatch(args, exec)
  const st = prep.state
  if (args.background === true) {
    st.background = true
    saveBatch(prep)
    const done = runBatchLoop(prep, exec).catch((error) => {
      st.status = 'failed'
      st.error = String(error?.message || error)
      st.finishedAt = new Date().toISOString()
      updateBatchCounts(prep)
      try { saveBatch(prep) } catch { /* ignore */ }
      return st
    })
    void done
    return {
      text: batchResultText(prep, 'running'),
      dataJson: JSON.stringify({
        kind: 'perf_concurrency', status: 'running', background: true, batchId: st.batchId, product: st.product,
        envName: st.envName, inventoryId: st.inventoryId, total: st.counts.total, estimateSeconds: st.estimateSeconds,
        batchReportPath: st.reportPath, statePath: st.statePath, config: st.config, counts: st.counts,
        message: '接口并发批次后台运行中；用 perf_status(batchId) 查询',
      }),
    }
  }
  st.background = false
  await runBatchLoop(prep, exec)
  return {
    text: batchResultText(prep, 'done'),
    dataJson: JSON.stringify({
      kind: 'perf_concurrency', status: st.status, background: false, batchId: st.batchId, product: st.product,
      envName: st.envName, inventoryId: st.inventoryId, total: st.counts.total, counts: st.counts,
      estimateSeconds: st.estimateSeconds, actualSeconds: Math.max(1, Math.round((new Date(st.finishedAt || Date.now()) - new Date(st.startedAt || st.createdAt)) / 1000)),
      batchReportPath: st.reportPath, statePath: st.statePath, config: st.config,
      items: st.items.map(({ endpointId, key, method, pathTemplate, status, planId, runId, reportPath, maxSafeThreads, maxSafeThroughputRps, maxSafeP95Ms, maxSafeP99Ms, watermarkThreads, breachStage, reachedTestedLimit, error }) => ({
        endpointId, key, method, pathTemplate, status, planId, runId, reportPath, maxSafeThreads, maxSafeThroughputRps,
        maxSafeP95Ms, maxSafeP99Ms, watermarkThreads, breachStage, reachedTestedLimit, error,
      })),
    }),
  }
}

/** 给 perf_status 的批次摘要（读状态文件，不触发任何执行）。 */
export function formatBatchStatus(batch) {
  const st = batch
  const lines = []
  lines.push(`## 接口并发批次 ${st.batchId}`)
  lines.push('')
  lines.push(`- 状态：${st.status} ｜ 环境：${st.envName} ｜ 接口清单：${st.inventoryId} ｜ 开始：${humanTime(st.startedAt || st.createdAt)}${st.finishedAt ? ` ｜ 结束：${humanTime(st.finishedAt)}` : ''}`)
  lines.push(`- 进度：完成 ${st.counts?.completed ?? 0} / ${st.counts?.total ?? 0}，失败 ${st.counts?.failed ?? 0}，运行中 ${st.counts?.running ?? 0}，待运行 ${st.counts?.pending ?? 0}`)
  if (st.current) lines.push(`- 当前：第 ${st.current.index}/${st.current.total} 个接口 ${st.current.endpointId}`)
  if (st.error) lines.push(`- 错误：${st.error}`)
  if (st.reportPath && isFile(st.reportPath)) lines.push(`- 批次报告：\`${st.reportPath}\``)
  lines.push(`- 状态文件：\`${st.statePath}\``)
  lines.push('')
  const items = Array.isArray(st.items) ? st.items : []
  if (items.length) {
    lines.push('| 接口 | 方法 | 路径 | 状态 | 最大安全并发 | 安全 P95(ms) | 首次越界 |')
    lines.push('| --- | --- | --- | --- | ---: | ---: | --- |')
    for (const it of items.slice(0, 30)) {
      const mx = it.maxSafeThreads === null || it.maxSafeThreads === undefined ? '—' : `${it.maxSafeThreads}${it.reachedTestedLimit ? '*' : ''}`
      const br = it.breachStage ? `第${it.breachStage.index}阶段 ${it.breachStage.threads} 线程` : '—'
      lines.push(`| ${it.endpointId} | ${it.method} | \`${it.pathTemplate}\` | ${it.status} | ${mx} | ${fmtMaybe(it.maxSafeP95Ms)} | ${br} |`)
    }
    if (items.length > 30) lines.push(`| … | | 其余 ${items.length - 30} 个见状态文件/批次报告 | | | | |`)
    lines.push('')
  }
  lines.push('> 后台批次在当前 DSH 进程内执行，退出 DSH 会中断；写接口默认不测（includeUnsafe:true 才包含）。')
  return lines.join('\n')
}

export { loadLatestInventory }

export const discoverInternals = {
  normalizePath, endpointKey, buildLadder, selectEndpoints, resolveTargets, deriveBaseUrl, extractRoute, stagePlan, resolvePlaywrightModule, mutationSegmentsOf,
}
