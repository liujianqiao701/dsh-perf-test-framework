/**
 * 通用小工具：路径 / 时间 / 格式化 / CSV / 敏感字段识别。
 * 零第三方依赖。
 */
import fs from 'node:fs'
import path from 'node:path'

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJson(file, data) {
  ensureDir(path.dirname(file))
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8')
}

export function readText(file, fallback = '') {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return fallback
  }
}

export function isFile(file) {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

export function isDir(dir) {
  try {
    return fs.statSync(dir).isDirectory()
  } catch {
    return false
  }
}

export function pad(n, width = 2) {
  return String(n).padStart(width, '0')
}

/** 本地时间 yyyyMMdd-HHmmss */
export function stamp(date = new Date()) {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** 本地时间 yyyy-MM-dd HH:mm:ss */
export function humanTime(value = new Date()) {
  const d = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(d.getTime())) return String(value ?? '')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export function round(n, digits = 1) {
  if (!Number.isFinite(n)) return 0
  const f = 10 ** digits
  return Math.round(n * f) / f
}

export function formatNumber(n, digits = 1) {
  if (!Number.isFinite(n)) return '—'
  const fixed = Number(n).toFixed(digits)
  const [int, frac] = fixed.split('.')
  const withSep = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return frac && Number(frac) !== 0 ? `${withSep}.${frac}` : withSep
}

export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0))
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  const r = s % 60
  if (m < 60) return r ? `${m} 分 ${r} 秒` : `${m} 分钟`
  const h = Math.floor(m / 60)
  const rm = m % 60
  return rm ? `${h} 小时 ${rm} 分` : `${h} 小时`
}

export function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return `${round(v, i === 0 ? 0 : 1)} ${units[i]}`
}

export function xmlEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function safeSegment(value, fallback = 'env') {
  const cleaned = String(value ?? '').trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
  return cleaned.slice(0, 60) || fallback
}

export function maskSecret(value) {
  if (value === undefined || value === null || value === '') return ''
  return '***'
}

/** 请求头名是否属于凭据类（值不落入计划/配置 JSON，只走 JMeter -J 传参）。 */
export function isSensitiveHeader(name) {
  return /authorization|cookie|token|secret|api[-_\s]?key|password|session|credential/i.test(String(name ?? ''))
}

/** 请求头对象归一化：接受对象或 JSON 字符串。 */
export function normalizeHeaders(headers) {
  if (headers === undefined || headers === null || headers === '') return {}
  let obj = headers
  if (typeof headers === 'string') {
    try {
      obj = JSON.parse(headers)
    } catch {
      throw new Error('headers 必须是对象，或内容为 JSON 对象的字符串')
    }
  }
  if (typeof obj !== 'object' || Array.isArray(obj)) throw new Error('headers 必须是对象')
  const out = {}
  for (const [k, v] of Object.entries(obj)) {
    if (!k) continue
    out[String(k)] = v === null || v === undefined ? '' : String(v)
  }
  return out
}

/** RFC4180 CSV 解析（支持引号、转义引号、字段内逗号/换行）。 */
export function parseCsv(text) {
  const rows = []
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
      rows.push(row)
      row = []
      field = ''
    } else if (c === '\r') {
      // 跳过 CR，按 LF 分行
    } else {
      field += c
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

export function truncate(text, max = 200) {
  const s = String(text ?? '')
  return s.length > max ? `${s.slice(0, max)}…` : s
}

export function tailOf(text, max = 1200) {
  const s = String(text ?? '')
  return s.length > max ? `…${s.slice(-max)}` : s
}

/** 深拷贝（仅 JSON 可表示的数据）。 */
export function clone(obj) {
  return obj === undefined ? obj : JSON.parse(JSON.stringify(obj))
}
