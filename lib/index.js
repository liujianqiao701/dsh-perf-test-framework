/**
 * dsh-perf-test-framework —— cordis 宿主侧入口。
 *
 * 提供：5 个 perf_* 工具（perf_plan / perf_run / perf_discover / perf_concurrency / perf_status）、1 个 runtime skill（performance-test）、
 * 一段触发提示词、/perf-status 命令。零静态 @deepseek-ai/* import，
 * 所有服务按「就绪后再注册」处理，插件异常不会拖挂 DSH 启动。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SKILLS } from './skills.js'
import { TOOLS, setRuntimeConfig } from './tools.js'
import { statusPerformance, cwdOf } from './perf.js'

export const name = 'dsh-perf-test-framework'
export const inject = []

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROMPT_SECTION = 'dsh-perf-test-framework'
const PROMPT_ORDER = 910

function readOwnVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')).version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

function serviceOf(ctx, serviceName) {
  for (const getter of [
    () => ctx?.get?.(serviceName),
    () => ctx?.[serviceName],
    () => ctx?.root?.[serviceName],
  ]) {
    try {
      const value = getter()
      if (value !== undefined && value !== null) return value
    } catch {
      /* 试下一个 */
    }
  }
  return undefined
}

function pickMethod(target, names) {
  if (target === undefined || target === null) return undefined
  for (const n of names) {
    try {
      const fn = target[n]
      if (typeof fn === 'function') return { fn: fn.bind(target), via: n }
    } catch {
      /* 属性访问可能抛错 */
    }
  }
  return undefined
}

function warn(message) {
  try {
    process.stderr.write(`dsh-perf-test-framework: ${message}\n`)
  } catch {
    /* 忽略 */
  }
}

function msgOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function registerSkills(ctx) {
  const skills = serviceOf(ctx, 'skills')
  const register = pickMethod(skills, ['register'])
  if (register === undefined) {
    warn('当前 dsh 没有可用的 skills 服务，跳过 runtime skill「performance-test」的注册。工具不受影响。')
    return
  }
  for (const skill of SKILLS) {
    try {
      register.fn({
        name: skill.name,
        description: skill.description,
        ...(skill.whenToUse ? { whenToUse: skill.whenToUse } : {}),
        content: skill.content,
        source: 'runtime',
      })
    } catch (error) {
      warn(`注册 skill「${skill.name}」失败（已跳过）—— ${msgOf(error)}`)
    }
  }
  try {
    process.stderr.write(`dsh-perf-test-framework: 已注册 ${SKILLS.length} 个 runtime skill（${SKILLS.map((s) => s.name).join(', ')}）。\n`)
  } catch {
    /* 忽略 */
  }
}

const TOOL_REGISTER_METHODS = ['register', 'defineTool', 'define', 'add']

function registerTools(ctx) {
  const tools = serviceOf(ctx, 'tools')
  const register = pickMethod(tools, TOOL_REGISTER_METHODS)
  if (register === undefined) {
    warn(`当前 dsh 的 tools 服务没有可用的注册方法（试过 ${TOOL_REGISTER_METHODS.join('/')}），跳过 ${TOOLS.length} 个工具注册。`)
    return
  }
  let ok = 0
  for (const tool of TOOLS) {
    try {
      register.fn(tool)
      ok += 1
    } catch (error) {
      warn(`注册工具「${tool.name}」失败（已跳过）—— ${msgOf(error)}`)
    }
  }
  if (ok > 0) {
    try {
      process.stderr.write(`dsh-perf-test-framework: 已注册 ${ok}/${TOOLS.length} 个工具（${TOOLS.map((t) => t.name).join(', ')}）。\n`)
    } catch {
      /* 忽略 */
    }
  }
}

const PROMPT_TEXT = [
  '【性能测试插件 dsh-perf-test-framework 已启用（JMeter）】',
  '当用户说「进行性能测试 / 压测 / 并发测试 / 负载测试 / 压力测试 / 稳定性测试 / 性能优化」时，按固定流程：',
  '1. 先调用 perf_plan 收集前置条件：目标 URL/请求、环境、鉴权/账号、线程数/并发数（先看压测机推荐范围）、测试类型（benchmark/load/stress/soak/concurrency/spike/capacity/scalability）、时长、SLO/SLA 阈值、目标服务器规格（可选）。',
  '   perf_plan 会返回 missing/confirmItems/estimateText，并生成产品级 `<产品>\\_性能测试\\` 目录（报告/环境配置/环境与账密/硬件信息）。',
  '1.5 若用户要测「某个模块」或「整个产品」而不是指定具体接口：先调用 perf_discover（scope=product/module/page；Playwright 打开模块路由页面，自动登录/可用 storageState 或 interactiveLoginSec 人工登录，采集同源 XHR/fetch，按方法+路径模板+query key 去重成接口清单 → `_性能测试/接口清单/`；只读安全交互，不点删除/提交/保存/审核等；写接口默认不测）。把清单摘要（接口数、只读/可自动压测/写接口/不可重放）与预计耗时告知用户并确认测试范围；再用 perf_concurrency 对选中的只读接口逐个做并发阶梯（默认 1→2→4→8→16→32→50 线程、每阶段 5 秒、rampUp=0 同时发起、未给 SLA 默认错误率≤1%）求每个接口的最大安全并发与首次越界阶段；写接口必须用户明确同意后才传 includeUnsafe:true（有副作用）。接口多/耗时长传 background:true，返回 batchId 后用 perf_status({product,batchId}) 轮询。不要猜路由；只把抓到的 XHR/fetch 说成“已抓到的清单”，不要声称覆盖系统全部接口。',
  '2. 把缺失与待确认的前置条件一次性问用户，并明确告知预计执行耗时（estimateText）与压测机线程数推荐范围（loadgenRecommendation）；按 checklist 检查 SLO、接口比例、参数化、测试数据量是否接近生产（dataReady / dataChecks）、预热、服务端监控；等用户确认。',
  '3. 用户确认后调用 perf_run（传 planId；凭据缺失时同时传 password/token/headers；测试数据未确认时问用户要 dbHost/dbPort/dbName/dbSchema/dbUser/dbPassword + dataChecks，必要时按 db-seeding 准备 dataPrepSqlFile 并传 prepareData:true；并发测试配 postChecks）。',
  '   稳定性测试（scenario=soak 或 stability）：时长用 durationMin:30 / durationMin:60（半小时/1 小时），线程持续循环请求；**长稳压测必须传 background:true** —— perf_run 立即返回 status=running 与 runId，随后用 perf_status(runId) 查询进度，completed 后读取报告第三节稳定性分析（前/后段 P95/吞吐/错误率漂移与稳定性判定）。不要用同步调用等 30–60 分钟。',
  '4. 结束后汇报：结论、关键指标与逐接口响应时间、报告绝对路径、前 2-3 条优化建议与复测建议；若 autoRetry.triggered=true，以复测 effectiveRun 结果为准并说明原设置超限原因。不要把完整报告粘贴进对话，不要把密码/Token 回显。',
  '产物统一归档到同一产品的 `_性能测试` 目录，不要放到模块 report/data 下；不要手工拼 JMeter 命令绕过插件。',
].join('\n')

function registerPromptSection(ctx) {
  const systemPrompt = serviceOf(ctx, 'systemPrompt')
  const section = pickMethod(systemPrompt, ['section'])
  if (section === undefined) {
    warn('当前 dsh 没有可用的 systemPrompt 服务，跳过性能测试触发提示段落（skill 与工具仍可用）。')
    return
  }
  try {
    section.fn({
      name: PROMPT_SECTION,
      order: PROMPT_ORDER,
      text: () => PROMPT_TEXT.replace(/\{\{/g, '{ {'),
    })
    process.stderr.write('dsh-perf-test-framework: 已注册系统提示词段落（性能测试触发流程）。\n')
  } catch (error) {
    warn(`注册系统提示词段落失败（已跳过）—— ${msgOf(error)}`)
  }
}

function registerCommands(ctx) {
  const commands = serviceOf(ctx, 'commands')
  const register = pickMethod(commands, ['register'])
  if (register === undefined) return
  try {
    register.fn({
      name: 'perf-status',
      description: '查看性能测试状态与历史（等价于 perf_status 工具，不消耗模型回合）',
      handler: async () => {
        try {
          const result = await statusPerformance({ root: cwdOf(), product: undefined }, undefined)
          return { kind: 'success', text: result.text }
        } catch (error) {
          return { kind: 'error', text: `dsh-perf-test-framework: ${msgOf(error)}` }
        }
      },
    })
  } catch (error) {
    warn(`注册命令 /perf-status 失败（已跳过）—— ${msgOf(error)}`)
  }
}

function registerWhenReady(ctx, serviceName, label, register) {
  const attempt = (target) => {
    if (serviceOf(target, serviceName) === undefined) return false
    try {
      register(target)
    } catch (error) {
      warn(`注册${label}时发生未捕获异常（已忽略）—— ${msgOf(error)}`)
    }
    return true
  }
  if (attempt(ctx)) return
  if (typeof ctx?.inject !== 'function') {
    warn(`${label}未注册：拿不到 ${serviceName} 服务，且当前 cordis 不支持 ctx.inject 等待`)
    return
  }
  try {
    ctx.inject([serviceName], (sub) => {
      if (!attempt(sub)) warn(`${serviceName} 已就绪但仍取不到，${label}未注册`)
    })
  } catch (error) {
    warn(`等待 ${serviceName} 服务失败，${label}未注册 —— ${msgOf(error)}`)
  }
}

export function apply(ctx, config) {
  setRuntimeConfig(config)
  // 版本号只在日志里用
  try {
    process.stderr.write(`dsh-perf-test-framework ${config?.pluginVersion ?? readOwnVersion()}: 激活中…\n`)
  } catch {
    /* 忽略 */
  }
  registerWhenReady(ctx, 'skills', 'skill', registerSkills)
  registerWhenReady(ctx, 'tools', '工具', registerTools)
  registerWhenReady(ctx, 'systemPrompt', '提示词段落', registerPromptSection)
  registerWhenReady(ctx, 'commands', '命令', registerCommands)
}

export { SKILLS, TOOLS }
export { planPerformance, runPerformance, statusPerformance } from './perf.js'
