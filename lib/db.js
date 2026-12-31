/**
 * 可选数据库辅助（数据量检查 / 测试前数据准备 / 测试后业务正确性核对）。
 * 不强制依赖：优先用本机 Python + psycopg2（框架 db-seeding 环境已有）；不可用时返回明确原因，
 * 由 perf_plan 检查清单提示用户确认数据可接受（dataReady）或安装依赖/提供环境。
 * 密码只通过 stdin JSON 传给子进程，不出现在命令行/日志/计划 JSON 中。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { isFile } from './util.js'

const PY_SCRIPT = String.raw`
import sys, json
try:
    import psycopg2
except Exception as e:
    print(json.dumps({'ok': False, 'error': 'psycopg2 unavailable: ' + str(e)}, ensure_ascii=False))
    sys.exit(0)
try:
    cfg = json.loads(sys.stdin.read() or '{}')
    conn = psycopg2.connect(
        host=cfg.get('host', ''), port=int(cfg.get('port') or 5432),
        dbname=cfg.get('dbName') or '', user=cfg.get('user') or '',
        password=cfg.get('password') or '', connect_timeout=6,
        application_name='dsh-perf-test-framework'
    )
    conn.autocommit = True
    cur = conn.cursor()
    results = []
    for item in cfg.get('queries', []):
        sql = item.get('sql') or ''
        cur.execute(sql)
        if item.get('mode') == 'scalar':
            row = cur.fetchone()
            val = row[0] if row else None
            results.append({'name': item.get('name'), 'value': val})
        else:
            results.append({'name': item.get('name'), 'rowcount': cur.rowcount})
    conn.close()
    print(json.dumps({'ok': True, 'results': results}, ensure_ascii=False, default=str))
except Exception as e:
    print(json.dumps({'ok': False, 'error': str(e)}, ensure_ascii=False))
    sys.exit(0)
`

let pythonCache

function findPython() {
  if (pythonCache !== undefined) return pythonCache
  const candidates = [
    process.env.DSH_PERF_PYTHON,
    process.env.DSH_PYTHON,
    'python',
    'python3',
    'py',
  ].filter(Boolean)
  for (const bin of candidates) {
    try {
      const r = spawnSync(bin, ['-c', 'import psycopg2'], { encoding: 'utf8', timeout: 15000, windowsHide: true })
      if (r.status === 0) {
        pythonCache = { bin, ok: true, error: null }
        return pythonCache
      }
      const err = String(r.stderr || r.stdout || '').trim()
      if (r.error) {
        // 命令不存在时继续换下一个
        continue
      }
      pythonCache = { bin, ok: false, error: err || 'psycopg2 import failed' }
      return pythonCache
    } catch (error) {
      // 尝试下一个候选
    }
  }
  pythonCache = { bin: '', ok: false, error: '未找到可用的 python / psycopg2' }
  return pythonCache
}

export function dbDriverStatus() {
  const py = findPython()
  return { available: Boolean(py.ok), python: py.bin, error: py.error || null }
}

/** 从环境对象里提取数据库连接配置（密码来自 环境与账密.md，不进 plan）。 */
export function dbConfigOf(env, overrides = {}) {
  const pick = (k1, k2) => (overrides[k1] !== undefined && overrides[k1] !== '' ? overrides[k1] : (env?.[k2] || env?.[k1] || ''))
  const cfg = {
    host: String(pick('dbHost', 'dbHost') || '').trim(),
    port: String(pick('dbPort', 'dbPort') || '').trim(),
    dbName: String(pick('dbName', 'dbName') || '').trim(),
    schema: String(pick('dbSchema', 'dbSchema') || '').trim(),
    user: String(pick('dbUser', 'dbUser') || '').trim(),
    password: String(overrides.dbPassword !== undefined ? overrides.dbPassword : (env?.dbPassword || '')),
  }
  return cfg
}

export function isDbConfigured(db) {
  return Boolean(db && db.host && db.dbName && db.user)
}

/** 执行一组查询；queries: [{name, sql, mode:'scalar'|'exec'}] */
export function runDbQueries(db, queries, timeout = 60000) {
  if (!isDbConfigured(db)) {
    return { ok: false, error: '数据库连接信息不完整（需要 dbHost/dbPort/dbName/dbUser/dbPassword）', results: [] }
  }
  const py = findPython()
  if (!py.ok) {
    return { ok: false, error: `数据库检查不可用：${py.error || 'python/psycopg2 不可用'}`, results: [] }
  }
  const payload = JSON.stringify({
    host: db.host, port: db.port || 5432, dbName: db.dbName, user: db.user, password: db.password || '',
    queries: (queries || []).map((q) => ({ name: q.name, sql: q.sql, mode: q.mode || 'scalar' })),
  })
  try {
    const r = spawnSync(py.bin, ['-c', PY_SCRIPT], {
      input: payload,
      encoding: 'utf8',
      timeout,
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      maxBuffer: 16 * 1024 * 1024,
    })
    const text = String(r.stdout || '').trim()
    if (!text) return { ok: false, error: String(r.stderr || r.error?.message || '数据库查询无输出').slice(0, 500), results: [] }
    let parsed
    try { parsed = JSON.parse(text.split(/\r?\n/).filter(Boolean).pop()) } catch {
      return { ok: false, error: `数据库查询返回无法解析：${text.slice(0, 300)}`, results: [] }
    }
    return { ok: Boolean(parsed.ok), error: parsed.error || null, results: parsed.results || [] }
  } catch (error) {
    return { ok: false, error: String(error?.message || error).slice(0, 500), results: [] }
  }
}

function safeIdentifier(name) {
  const s = String(name || '').trim()
  if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(s)) {
    throw new Error(`表名不合法：${name}（仅支持 schema.table / table，字母数字下划线）`)
  }
  return s
}

/** 数据量检查：checks: [{name?, table, minRows, where?}] */
export function evaluateDataChecks(db, checks = []) {
  if (!Array.isArray(checks) || checks.length === 0) {
    return { ran: false, ok: false, items: [], error: '未提供 dataChecks（如 [{table:"rcps.xxx", minRows:100000}]）' }
  }
  const queries = []
  const meta = []
  try {
    for (const c of checks) {
      const table = safeIdentifier(c.table)
      const full = table.includes('.') || !db.schema ? table : `${safeIdentifier(db.schema)}.${table}`
      const where = c.where ? ` WHERE ${c.where}` : ''
      queries.push({ name: c.name || full, sql: `SELECT count(*) FROM ${full}${where}`, mode: 'scalar' })
      meta.push({ ...c, table: full, name: c.name || full })
    }
  } catch (error) {
    return { ran: false, ok: false, items: [], error: String(error?.message || error) }
  }
  const res = runDbQueries(db, queries)
  if (!res.ok) return { ran: true, ok: false, items: [], error: res.error, results: res.results || [] }
  const items = meta.map((m, i) => {
    const actual = Number(res.results[i]?.value ?? NaN)
    const minRows = Number(m.minRows)
    const pass = Number.isFinite(actual) && (!Number.isFinite(minRows) || actual >= minRows)
    return { name: m.name, table: m.table, minRows: Number.isFinite(minRows) ? minRows : null, actual: Number.isFinite(actual) ? actual : null, pass }
  })
  return { ran: true, ok: items.every((i) => i.pass), items, error: null }
}

/** 测试前数据准备：执行用户提供的 SQL 文件（prepareData=true 时才调用）。 */
export function runDataPrepSql(db, sqlFile) {
  if (!isFile(sqlFile)) return { ok: false, error: `数据准备 SQL 文件不存在：${sqlFile}`, durationMs: 0 }
  const sql = fs.readFileSync(sqlFile, 'utf8')
  const started = Date.now()
  const res = runDbQueries(db, [{ name: 'data-prep', sql, mode: 'exec' }], 180000)
  return { ok: res.ok, error: res.error || null, durationMs: Date.now() - started, sqlFile, results: res.results || [] }
}

/** 测试后业务正确性核对：checks: [{name, sql, expectValue?}] */
export function runPostChecks(db, checks = []) {
  if (!Array.isArray(checks) || checks.length === 0) return { ran: false, ok: true, items: [], error: null }
  if (!isDbConfigured(db)) return { ran: false, ok: false, items: [], error: '数据库连接信息不完整，无法执行 postChecks' }
  const queries = []
  const meta = []
  for (const c of checks) {
    if (!c || !c.sql) continue
    queries.push({ name: c.name || `check${queries.length + 1}`, sql: c.sql, mode: 'scalar' })
    meta.push(c)
  }
  if (!queries.length) return { ran: false, ok: true, items: [], error: null }
  const res = runDbQueries(db, queries)
  if (!res.ok) return { ran: true, ok: false, items: [], error: res.error }
  const items = meta.map((c, i) => {
    const actual = res.results[i]?.value ?? null
    const hasExpect = c.expectValue !== undefined && c.expectValue !== null
    const pass = hasExpect ? String(actual) === String(c.expectValue) : true
    return { name: c.name || `check${i + 1}`, sql: c.sql, expectValue: hasExpect ? String(c.expectValue) : null, actual: actual === null ? null : String(actual), pass }
  })
  return { ran: true, ok: items.every((i) => i.pass), items, error: null }
}

export { PY_SCRIPT as DB_PY_SCRIPT }
