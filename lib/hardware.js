/**
 * 测试机硬件/系统信息采集 + 执行期资源采样（CPU / 内存）。
 * Windows 用 PowerShell CIM 取物理机信息；取不到时退回 Node os 模块。
 * Linux/macOS 用 os 模块 + 少量系统命令；不依赖第三方包。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { formatBytes, round } from './util.js'

function runPowerShell(script, timeout = 20000) {
  try {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout,
      windowsHide: true,
      windowsVerbatimArguments: false,
    })
    const out = String(r.stdout || '').trim().replace(/^\uFEFF/, '')
    if (!out) return { ok: false, error: r.stderr || 'PowerShell 无输出' }
    return { ok: true, data: JSON.parse(out) }
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
}

function collectWindowsWmi() {
  const script = [
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8",
    "$ErrorActionPreference='SilentlyContinue'",
    "$os = Get-CimInstance Win32_OperatingSystem",
    "$cs = Get-CimInstance Win32_ComputerSystem",
    "$cpu = @(Get-CimInstance Win32_Processor)",
    "$mem = @(Get-CimInstance Win32_PhysicalMemory | ForEach-Object { @{ capacityGB=[math]::Round($_.Capacity/1GB,1); speedMHz=$_.Speed; manufacturer=$_.Manufacturer; partNumber=$_.PartNumber } })",
    "$disk = @(Get-CimInstance Win32_DiskDrive | Where-Object { $_.Size -gt 0 } | ForEach-Object { @{ model=$_.Model; sizeGB=[math]::Round($_.Size/1GB,1); mediaType=$_.MediaType } })",
    "$gpu = @(Get-CimInstance Win32_VideoController | ForEach-Object { @{ name=$_.Name } })",
    "$net = @(Get-CimInstance Win32_NetworkAdapter | Where-Object { $_.PhysicalAdapter -eq $true -and $_.NetEnabled -eq $true } | ForEach-Object { @{ name=$_.Name; mac=$_.MACAddress; speedMbps=$_.Speed } })",
    "[pscustomobject]@{ osCaption=$os.Caption; osVersion=$os.Version; osArch=$os.OSArchitecture; manufacturer=$cs.Manufacturer; model=$cs.Model; cpuName=($cpu | Select-Object -First 1).Name; cpuCores=($cpu | Measure-Object -Property NumberOfCores -Sum).Sum; cpuLogical=($cpu | Measure-Object -Property NumberOfLogicalProcessors -Sum).Sum; cpuMaxMHz=($cpu | Select-Object -First 1).MaxClockSpeed; memModules=$mem; disk=$disk; gpu=$gpu; net=$net } | ConvertTo-Json -Depth 6 -Compress",
  ].join('; ')
  return runPowerShell(script)
}

function collectUnix() {
  const tryRun = (cmd, args) => {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000, windowsHide: true })
    return r.status === 0 ? String(r.stdout || '').trim() : ''
  }
  const cpuModel = tryRun('sh', ['-c', "lscpu 2>/dev/null | awk -F: '/Model name/{print $2; exit}'"])
  const diskText = tryRun('sh', ['-c', "df -h / 2>/dev/null | tail -1 | awk '{print $2}'"])
  return {
    osCaption: tryRun('sh', ['-c', 'cat /etc/os-release 2>/dev/null | grep PRETTY_NAME | cut -d= -f2- | tr -d \\"']),
    osVersion: tryRun('uname', ['-r']),
    osArch: os.arch(),
    manufacturer: tryRun('sh', ['-c', 'cat /sys/class/dmi/id/sys_vendor 2>/dev/null']),
    model: tryRun('sh', ['-c', 'cat /sys/class/dmi/id/product_name 2>/dev/null']),
    cpuName: cpuModel,
    cpuCores: os.cpus().length,
    cpuLogical: os.cpus().length,
    cpuMaxMHz: os.cpus()[0]?.speed || 0,
    disk: diskText ? [{ model: '根文件系统', sizeGB: diskText }] : [],
    gpu: [],
    net: [],
  }
}

/** 采集本机硬件/系统信息（约 1~2 秒）。 */
export function collectHardware() {
  const cpus = os.cpus() || []
  const totalMem = os.totalmem()
  const base = {
    collectedAt: new Date().toISOString(),
    collectedAtLocal: new Date().toLocaleString('zh-CN', { hour12: false }),
    hostname: os.hostname(),
    platform: process.platform,
    platformLabel: process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux',
    release: os.release(),
    arch: os.arch(),
    cpu: {
      model: cpus[0]?.model || 'unknown',
      physicalCores: 0,
      logicalCores: cpus.length,
      maxSpeedMHz: cpus[0]?.speed || 0,
    },
    memory: {
      totalGB: round(totalMem / 1024 ** 3, 1),
      freeGB: round(os.freemem() / 1024 ** 3, 1),
    },
    system: { manufacturer: '', model: '' },
    disks: [],
    gpus: [],
    network: [],
    osCaption: '',
    osVersion: '',
    osArch: os.arch(),
    source: 'node',
  }
  let wmi = null
  if (process.platform === 'win32') {
    const r = collectWindowsWmi()
    if (r.ok) {
      wmi = r.data
    } else {
      base.wmiError = r.error
    }
  } else {
    const u = collectUnix()
    wmi = u
  }
  if (wmi) {
    base.source = process.platform === 'win32' ? 'node+wmi' : 'node+unix'
    base.osCaption = wmi.osCaption || ''
    base.osVersion = wmi.osVersion || base.release
    base.osArch = wmi.osArch || base.arch
    base.system.manufacturer = wmi.manufacturer || ''
    base.system.model = wmi.model || ''
    if (wmi.cpuName) base.cpu.model = wmi.cpuName
    base.cpu.physicalCores = Number(wmi.cpuCores) || 0
    base.cpu.logicalCores = Number(wmi.cpuLogical) || base.cpu.logicalCores
    base.cpu.maxSpeedMHz = Number(wmi.cpuMaxMHz) || base.cpu.maxSpeedMHz
    base.disks = (wmi.disk || []).map((d) => ({ model: d.model || '', sizeGB: d.sizeGB ?? 0, mediaType: d.mediaType || '' }))
    base.gpus = (wmi.gpu || []).map((g) => ({ name: g.name || '' }))
    base.network = (wmi.net || []).map((n) => ({ name: n.name || '', mac: n.mac || '', speedMbps: n.speedMbps ?? 0 }))
    base.memoryModules = (wmi.memModules || []).map((m) => ({
      capacityGB: m.capacityGB ?? 0, speedMHz: m.speedMHz ?? 0, manufacturer: m.manufacturer || '', partNumber: m.partNumber || '',
    }))
  }
  return base
}

/** 本机所有 IPv4/IPv6 地址，用于判断目标是否与压测机同机。 */
export function localAddresses() {
  const set = new Set(['127.0.0.1', '::1', 'localhost', '0.0.0.0'])
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const item of list || []) {
        if (item.address) set.add(item.address)
      }
    }
  } catch {
    /* 忽略 */
  }
  set.add(os.hostname().toLowerCase())
  return set
}

export function isSameHost(hostname) {
  const h = String(hostname || '').toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || localAddresses().has(h)
}

/**
 * 压测机（JMeter 执行机）线程数/并发数经验推荐范围。
 * 这是估算，不是硬上限：实际能力取决于请求响应体大小、时延、JMeter 堆与网络；
 * 执行后会按压测机 CPU/内存实测判断是否超限并按推荐并发复测。
 * @param {object} hw 压测机硬件快照
 * @param {number|undefined} limitOverride 用户指定的压测机线程数上限（可选）
 */
export function recommendLoadgenThreads(hw, limitOverride) {
  const cores = Math.max(1, Number(hw?.cpu?.logicalCores) || 4)
  const memGB = Math.max(1, Number(hw?.memory?.totalGB) || 8)
  const limit = Number(limitOverride)
  let max
  let basis
  if (Number.isFinite(limit) && limit >= 1) {
    max = Math.max(1, Math.round(limit))
    basis = `用户指定的压测机线程数上限 ${max}`
  } else {
    const rawMax = Math.min(2000, cores * 20, Math.floor(memGB * 25))
    max = Math.max(10, Math.floor(rawMax / 10) * 10)
    basis = `压测机 ${cores} 逻辑核 / ${memGB} GB 内存（经验公式：min(2000, 逻辑核×20, 内存GB×25)）`
  }
  const startRaw = Math.round(max / 5 / 5) * 5
  const start = Math.max(1, Math.min(max, startRaw || 1))
  const min = Math.max(1, Math.min(start, Math.round(max / 10) || 1))
  return {
    min, start, max, basis,
    note: '经验推荐范围（非硬上限）；实际以压测时压测机 CPU/内存实测为准；超过上限会提示并按推荐并发自动复测',
  }
}

/** 硬件信息 Markdown（给 _性能测试/硬件信息.md 和报告用）。 */
export function renderHardwareMd(hw, software = {}, title = '性能测试 · 硬件与运行环境') {
  const lines = []
  lines.push(`# ${title}`)
  lines.push('')
  lines.push(`> 采集时间：${hw.collectedAtLocal || hw.collectedAt || ''}（压测机本地）`)
  lines.push('')
  lines.push('## 压测机')
  lines.push('')
  lines.push('| 项目 | 值 |')
  lines.push('| --- | --- |')
  lines.push(`| 主机名 | ${hw.hostname || '—'} |`)
  lines.push(`| 操作系统 | ${[hw.osCaption, hw.osVersion, hw.osArch].filter(Boolean).join(' / ') || hw.platformLabel || '—'} |`)
  lines.push(`| 机型 | ${[hw.system?.manufacturer, hw.system?.model].filter(Boolean).join(' ') || '—'} |`)
  lines.push(`| CPU | ${hw.cpu?.model || '—'}（物理核 ${hw.cpu?.physicalCores || '—'} / 逻辑核 ${hw.cpu?.logicalCores || '—'} / 主频 ${hw.cpu?.maxSpeedMHz || '—'} MHz） |`)
  lines.push(`| 内存 | ${hw.memory?.totalGB ?? '—'} GB（采集时空闲 ${hw.memory?.freeGB ?? '—'} GB） |`)
  if (hw.memoryModules?.length) {
    lines.push(`| 内存条 | ${hw.memoryModules.map((m) => `${m.capacityGB}GB ${m.speedMHz ? `@${m.speedMHz}MHz` : ''} ${m.manufacturer || ''}`).join('；')} |`)
  }
  if (hw.disks?.length) {
    lines.push(`| 磁盘 | ${hw.disks.map((d) => `${d.model || '磁盘'} ${d.sizeGB ? `${d.sizeGB}GB` : ''}`).join('；')} |`)
  }
  if (hw.gpus?.length) {
    lines.push(`| GPU | ${hw.gpus.map((g) => g.name).filter(Boolean).join('；') || '—'} |`)
  }
  if (hw.network?.length) {
    lines.push(`| 网卡 | ${hw.network.map((n) => `${n.name}${n.mac ? ` (${n.mac})` : ''}${n.speedMbps ? ` ${n.speedMbps}Mbps` : ''}`).join('；')} |`)
  }
  if (hw.wmiError) lines.push(`| 备注 | WMI 读取失败，已退回 Node 基础信息：${hw.wmiError} |`)
  lines.push('')
  lines.push('## 软件环境')
  lines.push('')
  lines.push('| 项目 | 值 |')
  lines.push('| --- | --- |')
  const runtimeSource = (source) => ({ bundled: '插件内置', env: '环境变量', config: '配置指定', scan: '系统目录', path: 'PATH' }[source] || source || '')
  lines.push(`| Java | ${software.java?.version || '未检测到'}${software.java?.source ? `（${runtimeSource(software.java.source)}）` : ''}${software.java?.bin ? `：${software.java.bin}` : ''} |`)
  lines.push(`| JMeter | ${software.jmeter?.version || '未检测到'}${software.jmeter?.source ? `（${runtimeSource(software.jmeter.source)}）` : ''}${software.jmeter?.home ? `：${software.jmeter.home}` : ''} |`)
  lines.push(`| Node.js | ${software.node || process.version} |`)
  lines.push(`| 插件 | dsh-perf-test-framework ${software.pluginVersion || ''} |`)
  lines.push('')
  lines.push('> 说明：以上是**压测机**（JMeter 运行所在机器）的硬件。目标服务器硬件请在测试前置条件里提供（serverSpec），报告会一并列出；若压测机与目标同机，结果会受资源争抢影响。')
  lines.push('')
  return lines.join('\n')
}

/** 执行期资源采样器（每 intervalMs 采一次 CPU 使用率与内存）。 */
export class ResourceSampler {
  constructor(intervalMs = 1000) {
    this.intervalMs = intervalMs
    this.samples = []
    this.timer = null
    this.last = null
    this.startedAt = null
    this.stoppedAt = null
  }

  snapshot() {
    const cpus = os.cpus() || []
    let idle = 0
    let total = 0
    for (const c of cpus) {
      const t = c.times
      idle += t.idle
      total += t.user + t.nice + t.sys + t.idle + t.irq
    }
    const totalMem = os.totalmem()
    const freeMem = os.freemem()
    return { idle, total, totalMem, freeMem }
  }

  tick() {
    const cur = this.snapshot()
    if (!this.last) {
      this.last = cur
      return
    }
    const idleDelta = cur.idle - this.last.idle
    const totalDelta = cur.total - this.last.total
    const cpuPct = totalDelta > 0 ? (1 - idleDelta / totalDelta) * 100 : 0
    const usedMem = cur.totalMem - cur.freeMem
    const memUsedPct = cur.totalMem > 0 ? (usedMem / cur.totalMem) * 100 : 0
    this.samples.push({
      t: this.startedAt ? round((Date.now() - this.startedAt) / 1000, 1) : this.samples.length,
      cpuPct: round(Math.max(0, Math.min(100, cpuPct)), 1),
      memUsedPct: round(memUsedPct, 1),
      memFreeGB: round(cur.freeMem / 1024 ** 3, 2),
    })
    this.last = cur
  }

  start() {
    this.startedAt = Date.now()
    this.last = this.snapshot()
    this.timer = setInterval(() => this.tick(), this.intervalMs)
    if (this.timer.unref) this.timer.unref()
    return this
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    if (this.last && this.startedAt && Date.now() - this.startedAt > 300) this.tick()
    this.stoppedAt = Date.now()
    const cpu = this.samples.map((s) => s.cpuPct)
    const mem = this.samples.map((s) => s.memUsedPct)
    const avg = (arr) => (arr.length ? round(arr.reduce((a, b) => a + b, 0) / arr.length, 1) : 0)
    return {
      intervalMs: this.intervalMs,
      startedAt: this.startedAt ? new Date(this.startedAt).toISOString() : null,
      stoppedAt: this.stoppedAt ? new Date(this.stoppedAt).toISOString() : null,
      samples: this.samples,
      summary: {
        sampleCount: this.samples.length,
        cpuAvgPct: avg(cpu),
        cpuMaxPct: cpu.length ? Math.max(...cpu) : 0,
        memAvgPct: avg(mem),
        memMaxPct: mem.length ? Math.max(...mem) : 0,
        memMinFreeGB: this.samples.length ? Math.min(...this.samples.map((s) => s.memFreeGB)) : 0,
      },
    }
  }
}

export function renderLoadgenResourceMd(resourceSummary, hw) {
  const s = resourceSummary || {}
  const lines = []
  lines.push('| 压测机资源 | 平均 | 峰值/最低 |')
  lines.push('| --- | --- | --- |')
  lines.push(`| CPU 使用率 | ${s.cpuAvgPct ?? '—'}% | ${s.cpuMaxPct ?? '—'}% |`)
  lines.push(`| 内存使用率 | ${s.memAvgPct ?? '—'}% | ${s.memMaxPct ?? '—'}%（空闲最低 ${s.memMinFreeGB ?? '—'} GB） |`)
  if (hw?.memory?.totalGB) lines.push(`| 压测机总内存 | ${hw.memory.totalGB} GB | — |`)
  return lines.join('\n')
}

export { formatBytes }
