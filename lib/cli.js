#!/usr/bin/env node
/**
 * CLI 兜底（不经过 DSH 也能用）：
 *   node lib/cli.js doctor
 *   node lib/cli.js plan  --root <框架根> --product <产品> --args '{"url":"...","threads":10,"durationSec":30}'
 *   node lib/cli.js run   --planId <id> [--root <框架根>]
 *   node lib/cli.js status --root <框架根> [--product <产品>]
 * 也支持 --args @file.json；--json 输出 dataJson。
 */
import fs from 'node:fs'
import path from 'node:path'
import { doctor, sourceLabel, bundledRuntime } from './jmeter.js'
import { planPerformance, runPerformance, statusPerformance, openInJmeter } from './perf.js'

function usage() {
  return [
    'dsh-perf-test-framework CLI',
    '',
    '用法：',
    '  node lib/cli.js doctor [--json]',
    '  node lib/cli.js plan   --root <框架根> [--product <产品>] [--args <JSON|@file>] [--json]',
    '  node lib/cli.js run    --planId <计划ID> [--root <框架根>] [--product <产品>] [--args <JSON|@file>] [--json]',
    '  node lib/cli.js gui    --planId <计划ID> [--root <框架根>] [--product <产品>] [--dry-run]',
    '  node lib/cli.js status [--root <框架根>] [--product <产品>] [--runId <运行ID>] [--json]',
    '  node lib/cli.js help',
    '',
    '示例：',
    "  node lib/cli.js plan --root D:\\dsh-framework --product 示例产品 --args '{\"env\":\"示例环境\",\"url\":\"http://192.168.1.100:8000/login\",\"threads\":5,\"durationSec\":20}'",
    '  node lib/cli.js run --root D:\\dsh-framework --planId 20261231-113000-concurrency-5u',
    '  node lib/cli.js gui --root D:\\dsh-framework --product 示例产品 --planId 20261231-113000-concurrency-5u',
    '',
    '凭据提示：password/token/headers 会写入 <产品>/_性能测试/环境与账密.md；执行期凭据只通过 JMeter -J 传入，不落入 JMX/计划。',
  ].join('\n')
}

function parse(argv) {
  const out = { cmd: '', args: {}, json: false }
  const rest = [...argv]
  if (rest.length && !rest[0].startsWith('-')) out.cmd = rest.shift()
  while (rest.length) {
    const token = rest.shift()
    if (token === '--json') { out.json = true; continue }
    if (token === '--dry-run') { out.args.dryRun = true; continue }
    if (token === '--config') {
      const val = rest.shift()
      if (!val) throw new Error('--config 缺少文件路径')
      Object.assign(out.args, JSON.parse(fs.readFileSync(val, 'utf8').replace(/^\uFEFF/, '')))
      continue
    }
    if (token === '--args') {
      const val = rest.shift() || '{}'
      let text = val
      if (val.startsWith('@')) text = fs.readFileSync(val.slice(1), 'utf8')
      Object.assign(out.args, JSON.parse(text))
      continue
    }
    if (token.startsWith('--')) {
      const key = token.slice(2)
      const val = rest.shift()
      if (val === undefined) throw new Error(`参数 ${token} 缺少值`)
      if (key === 'json') { out.json = true; continue }
      out.args[key] = val
      continue
    }
    throw new Error(`无法识别的参数：${token}`)
  }
  return out
}

async function main() {
  const parsed = parse(process.argv.slice(2))
  const { cmd, args, json } = parsed
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    process.stdout.write(usage() + '\n')
    return
  }
  if (cmd === 'doctor') {
    const d = doctor(args)
    if (json) process.stdout.write(JSON.stringify(d, null, 2) + '\n')
    else {
      process.stdout.write(`Java: ${d.java ? `${d.java.version} [${sourceLabel(d.java.source)}] (${d.java.bin})` : '未检测到'}\n`)
      process.stdout.write(`JMeter: ${d.jmeter ? `${d.jmeter.version} [${sourceLabel(d.jmeter.source)}] (${d.jmeter.home})` : '未检测到'}\n`)
      const bundled = bundledRuntime()
      process.stdout.write(`插件内置运行时: ${fs.existsSync(path.join(bundled.javaHome, 'bin', 'java.exe')) || fs.existsSync(path.join(bundled.javaHome, 'bin', 'java')) ? 'JRE 已内置' : 'JRE 缺失'} / ${fs.existsSync(path.join(bundled.jmeterHome, 'bin', 'ApacheJMeter.jar')) ? 'JMeter 已内置' : 'JMeter 缺失'}\n`)
      process.stdout.write(`可执行: ${d.ok ? '是' : '否'}\n`)
      for (const e of d.errors) process.stdout.write(`  ❌ ${e}\n`)
      for (const w of d.warnings) process.stdout.write(`  ⚠️ ${w}\n`)
    }
    process.exitCode = d.ok ? 0 : 2
    return
  }
  let result
  if (cmd === 'plan') result = await planPerformance(args, undefined)
  else if (cmd === 'run') result = await runPerformance(args, undefined)
  else if (cmd === 'gui') result = await openInJmeter(args, undefined)
  else if (cmd === 'status') result = await statusPerformance(args, undefined)
  else throw new Error(`未知子命令：${cmd}（用 help 查看用法）`)
  process.stdout.write((json ? result.dataJson : result.text) + '\n')
}

main().catch((error) => {
  process.stderr.write(`dsh-perf-test-framework: ${error?.message || error}\n`)
  process.exitCode = 1
})
