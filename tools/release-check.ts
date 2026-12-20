// 按 publish-plan 逐个检查即将发布的插件，避免发布未通过 CI 检查的版本。
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const pluginsDir = join(root, 'packages', 'plugins')

type ReleaseKind = 'publish' | 'tag-only'

interface PublishEntry {
  readonly kind: ReleaseKind
  readonly name: string
}

interface PublishPlan {
  readonly version: 1
  readonly plan: readonly (readonly PublishEntry[])[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePublishPlan(filePath: string): PublishPlan {
  const raw: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.plan)) {
    throw new Error(`无效的发布计划文件：${filePath}`)
  }
  const plan: PublishEntry[][] = []
  for (const chunk of raw.plan) {
    if (!Array.isArray(chunk)) throw new Error(`发布计划的 plan 条目不是数组：${filePath}`)
    const entries: PublishEntry[] = []
    for (const entry of chunk) {
      if (!isRecord(entry) || typeof entry.name !== 'string') {
        throw new Error(`发布计划包含无效条目：${filePath}`)
      }
      const kind = parseReleaseKind(entry.kind, filePath)
      entries.push({ kind, name: entry.name })
    }
    plan.push(entries)
  }
  return { version: 1, plan }
}

function parseReleaseKind(value: unknown, filePath: string): ReleaseKind {
  if (value === 'publish' || value === 'tag-only') return value
  throw new Error(`发布计划包含未知的 kind：${JSON.stringify(value)}（${filePath}）`)
}

function pluginDirsByName(): Map<string, string> {
  const result = new Map<string, string>()
  for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const manifestPath = join(pluginsDir, entry.name, 'package.json')
    if (!existsSync(manifestPath)) continue
    const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!isRecord(manifest) || typeof manifest.name !== 'string') {
      throw new Error(`插件清单缺少 name：${manifestPath}`)
    }
    result.set(manifest.name, entry.name)
  }
  return result
}

function run(command: string, args: readonly string[]): void {
  execFileSync(command, args, { cwd: root, stdio: 'inherit' })
}

function main(): void {
  const planPath = process.argv[2]
  if (planPath === undefined) {
    throw new Error('用法：node tools/release-check.ts <publish-plan.json>')
  }
  const plan = parsePublishPlan(planPath)
  const names = new Set<string>()
  for (const chunk of plan.plan) {
    for (const entry of chunk) {
      switch (entry.kind) {
        case 'publish':
          names.add(entry.name)
          break
        case 'tag-only':
          break
        default: {
          const unexpected: never = entry.kind
          throw new Error(`发布计划包含未知的 kind：${String(unexpected)}`)
        }
      }
    }
  }
  if (names.size === 0) throw new Error('发布计划中没有待发布包')
  const dirs = pluginDirsByName()
  for (const name of names) {
    const dir = dirs.get(name)
    if (dir === undefined) throw new Error(`发布计划中的包不是插件：${name}`)
    const rel = `packages/plugins/${dir}`
    process.stdout.write(`release-check: ${name}\n`)
    run('pnpm', ['--filter', `${name}...`, 'run', 'build'])
    run('pnpm', ['exec', 'oxlint', rel])
    run('pnpm', ['--filter', name, 'run', 'typecheck'])
    run('pnpm', ['exec', 'vitest', 'run', `${rel}/tests`])
    run('bash', ['tools/verify-git-install.sh', dir])
  }
}

main()
