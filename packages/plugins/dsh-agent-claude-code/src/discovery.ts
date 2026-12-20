/** 本机 Claude Code CLI 发现、版本探测与诊断。 */

import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'

export interface DiscoveredClaude {
  readonly executable: string
  readonly version: string
}

export interface DiscoveryOptions {
  /** 显式指定的可执行文件；未指定时按 PATH 和常见安装目录查找。 */
  readonly explicit?: string
  readonly env?: NodeJS.ProcessEnv
  readonly home?: string
  readonly platform?: NodeJS.Platform
}

export class ClaudeCodeDiscoveryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ClaudeCodeDiscoveryError'
  }
}

const VERSION_PROBE_TIMEOUT_MS = 10_000
const MAX_DIAGNOSTIC_CANDIDATES = 24
/** 低于该版本没有 initialize MCP 配置投递能力；配置里带 token，不能改用 argv 传。 */
const MINIMUM_VERSION: readonly [number, number, number] = [2, 1, 326]

export function expandHomePath(value: string, home: string = homedir()): string {
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(home, value.slice(2))
  return value
}

function candidateNames(platform: NodeJS.Platform): readonly string[] {
  return platform === 'win32' ? ['claude.exe', 'claude.cmd', 'claude'] : ['claude']
}

function commonCandidates(home: string, platform: NodeJS.Platform): string[] {
  const names = candidateNames(platform)
  const directories = [
    join(home, '.local', 'bin'),
    join(home, '.claude', 'local'),
    '/usr/local/bin',
    '/opt/homebrew/bin',
  ]
  return directories.flatMap((directory) => names.map((name) => join(directory, name)))
}

function pathCandidates(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const pathValue = env['PATH']
  if (pathValue === undefined || pathValue.length === 0) return []
  const names = candidateNames(platform)
  return pathValue
    .split(delimiter)
    .filter((directory) => directory.length > 0)
    .flatMap((directory) => names.map((name) => join(directory, name)))
}

async function isExecutable(file: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const info = await stat(file)
    if (!info.isFile()) return false
    await access(file, platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

function probeVersion(file: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      file,
      ['--version'],
      {
        env,
        timeout: VERSION_PROBE_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
        windowsHide: true,
        shell: false,
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const detail = stderr.trim() || error.message
          reject(new Error(`${file} --version failed: ${detail}`))
          return
        }
        const output = stdout.trim()
        if (output.length === 0) {
          reject(new Error(`${file} --version returned no output`))
          return
        }
        resolvePromise(output)
      },
    )
  })
}

function parseVersion(output: string): readonly [number, number, number] | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(output)
  if (match === null) return undefined
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function versionAtLeast(version: readonly [number, number, number]): boolean {
  for (let index = 0; index < 3; index++) {
    if (version[index] !== MINIMUM_VERSION[index])
      return (version[index] ?? 0) > (MINIMUM_VERSION[index] ?? 0)
  }
  return true
}

function describeCandidates(candidates: readonly string[]): string {
  const shown = candidates.slice(0, MAX_DIAGNOSTIC_CANDIDATES)
  const suffix =
    candidates.length > shown.length ? ` ... (${candidates.length - shown.length} more)` : ''
  return shown.length === 0 ? '(empty PATH)' : shown.join(', ') + suffix
}

/** 查找本机 Claude Code CLI，执行 --version 并确认协议所需的最低版本。 */
export async function discoverClaudeExecutable(
  options: DiscoveryOptions = {},
): Promise<DiscoveredClaude> {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const platform = options.platform ?? process.platform
  if (options.explicit !== undefined && options.explicit.trim().length > 0) {
    const configured = expandHomePath(options.explicit.trim(), home)
    const file = isAbsolute(configured) ? configured : resolve(configured)
    if (!(await isExecutable(file, platform))) {
      throw new ClaudeCodeDiscoveryError(
        `Configured Claude Code executable is not an executable file: ${file}`,
      )
    }
    const output = await probeVersion(file, env)
    return validateVersion(file, output)
  }
  const candidates = [
    ...new Set([...pathCandidates(env, platform), ...commonCandidates(home, platform)]),
  ]
  const failures: string[] = []
  for (const candidate of candidates) {
    if (!(await isExecutable(candidate, platform))) continue
    let output: string
    try {
      output = await probeVersion(candidate, env)
    } catch (error: unknown) {
      failures.push(error instanceof Error ? error.message : String(error))
      continue
    }
    try {
      return validateVersion(candidate, output)
    } catch (error: unknown) {
      failures.push(error instanceof Error ? error.message : String(error))
    }
  }
  const detail =
    failures.length === 0 ? '' : `\nProbe failures:\n${failures.slice(0, 4).join('\n')}`
  throw new ClaudeCodeDiscoveryError(
    'Claude Code CLI was not found. Install it or set the plugin executable path.' +
      `\nSearched: ${describeCandidates(candidates)}${detail}`,
  )
}

function validateVersion(file: string, output: string): DiscoveredClaude {
  const parsed = parseVersion(output)
  if (parsed === undefined) {
    throw new ClaudeCodeDiscoveryError(
      `Cannot parse Claude Code version from ${file}: ${output.split('\n')[0] ?? output}`,
    )
  }
  if (!versionAtLeast(parsed)) {
    const found = parsed.join('.')
    const required = MINIMUM_VERSION.join('.')
    throw new ClaudeCodeDiscoveryError(
      `Claude Code ${found} at ${file} is too old; ${required} or newer is required`,
    )
  }
  return { executable: file, version: parsed.join('.') }
}
