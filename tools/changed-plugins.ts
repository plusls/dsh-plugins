// 依赖图的变更传播交给 pnpm 的 --filter "...[$base]" 选择器。
// 本脚本只处理 pnpm 命令行选择器覆盖不到的部分：从 GitHub event 取 base、
// 检查插件目录之外的共享文件改动并回退全部插件、输出 workflow matrix。
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const pluginsDir = join(root, 'packages', 'plugins')

function listPlugins(): string[] {
  return readdirSync(pluginsDir, { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && existsSync(join(pluginsDir, entry.name, 'package.json')),
    )
    .map((entry) => entry.name)
    .toSorted()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// 命令失败时直接抛出原始错误；不要把它当成空输出或缺失值。
function run(command: string, args: string[]): string {
  return execFileSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function gitStatus(args: string[]): { status: number; stderr: string } {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error !== undefined) throw result.error
  if (result.status === null) {
    throw new Error(`git ${args.join(' ')} 被信号 ${String(result.signal)} 终止`)
  }
  return { status: result.status, stderr: result.stderr }
}

// base 不存在或不是 HEAD 的祖先时返回 false，让调用方检查全部插件；
// git 本身执行失败直接抛出，避免把环境错误误判成需要全量检查。
function canCompareFromBase(base: string): boolean {
  const exists = gitStatus(['rev-parse', '--verify', '--quiet', `${base}^{commit}`])
  if (exists.status === 1) return false
  if (exists.status !== 0) throw new Error(`git rev-parse 失败：${exists.stderr.trim()}`)
  const ancestor = gitStatus(['merge-base', '--is-ancestor', base, 'HEAD'])
  if (ancestor.status === 0) return true
  if (ancestor.status === 1) return false
  throw new Error(`git merge-base 失败：${ancestor.stderr.trim()}`)
}

// 返回 null 表示没有可用于比较的基准提交（本地手动运行、workflow_dispatch、
// 显式传入空值或 GitHub 的全零 SHA），调用方需要检查全部插件。
function eventBase(): string | null {
  const eventName = process.env.GITHUB_EVENT_NAME
  const eventPath = process.env.GITHUB_EVENT_PATH
  if (eventName === undefined || eventPath === undefined) return null
  const event: unknown = JSON.parse(readFileSync(eventPath, 'utf8'))
  if (!isRecord(event)) throw new Error('GitHub event 内容不是对象')
  if (eventName === 'pull_request' || eventName === 'pull_request_target') {
    const pullRequest = event.pull_request
    if (!isRecord(pullRequest)) throw new Error(`${eventName} event 缺少 pull_request`)
    const base = pullRequest.base
    if (!isRecord(base) || typeof base.sha !== 'string') {
      throw new Error(`${eventName} event 缺少 pull_request.base.sha`)
    }
    return base.sha
  }
  if (eventName === 'push') {
    if (typeof event.before !== 'string') throw new Error('push event 缺少 before')
    return event.before
  }
  return null
}

// 返回 null 表示没有基准提交；显式空参数也按没有基准处理，不回退到事件推断。
function resolveBase(): string | null {
  const explicit = process.argv[2]
  const raw = explicit === undefined ? eventBase() : explicit
  if (raw === null || raw === '' || /^0+$/.test(raw)) return null
  return raw
}

// 返回空数组表示确实没有文件改动；git 执行失败直接抛出。
function changedFiles(base: string): string[] {
  return run('git', ['diff', '--name-only', '--no-renames', '-z', base, 'HEAD'])
    .split('\0')
    .filter((file) => file.length > 0)
}

function belongsToPlugin(file: string, pluginSet: ReadonlySet<string>): boolean {
  const match = /^packages\/plugins\/([^/]+)\//.exec(file)
  const plugin = match?.[1]
  return plugin !== undefined && pluginSet.has(plugin)
}

// .changeset 下的 changeset 文件只记录发版意图，不改变插件代码；配置仍按共享文件处理。
function isChangesetEntry(file: string): boolean {
  return /^\.changeset\/[^/]+\.md$/.test(file)
}

// pnpm 执行失败或输出不是数组时直接抛出，不用空结果掩盖失败。
function pnpmAffected(base: string): string[] {
  const output = run('pnpm', ['--filter', `...[${base}]`, 'list', '--depth', '-1', '--json'])
  const parsed: unknown = JSON.parse(output)
  if (!Array.isArray(parsed)) {
    throw new Error('pnpm list --json 输出不是数组')
  }
  const entries: unknown[] = parsed
  const selected = new Set<string>()
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    const entryPath = entry.path
    if (typeof entryPath !== 'string') continue
    const rel = relative(pluginsDir, entryPath)
    if (
      rel.length > 0 &&
      !rel.startsWith('..') &&
      !rel.includes(sep) &&
      existsSync(join(pluginsDir, rel, 'package.json'))
    ) {
      selected.add(rel)
    }
  }
  return listPlugins().filter((plugin) => selected.has(plugin))
}

function main(): void {
  const plugins = listPlugins()
  const pluginSet = new Set(plugins)
  const base = resolveBase()
  let affected: string[]
  if (base === null || !canCompareFromBase(base)) {
    affected = plugins
  } else {
    const changed = changedFiles(base)
    const relevant = changed.filter((file) => !isChangesetEntry(file))
    if (relevant.length === 0) {
      affected = []
    } else if (relevant.some((file) => !belongsToPlugin(file, pluginSet))) {
      affected = plugins
    } else {
      affected = pnpmAffected(base)
    }
  }
  const payload = JSON.stringify(affected)
  const outputFile = process.env.GITHUB_OUTPUT
  if (outputFile) {
    appendFileSync(outputFile, `packages=${payload}\nhas=${affected.length > 0}\n`)
  } else {
    process.stdout.write(`${payload}\n`)
  }
}

main()
