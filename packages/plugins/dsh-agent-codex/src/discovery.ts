/** 本机 Codex CLI 发现、版本探测与诊断。 */

import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'

export interface DiscoveredCodex {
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

export class CodexDiscoveryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CodexDiscoveryError'
  }
}

const VERSION_PROBE_TIMEOUT_MS = 10_000
const MAX_DIAGNOSTIC_CANDIDATES = 24
/** 低于该版本没有本 adapter 依赖的 app-server 协议能力。 */
const MINIMUM_VERSION: readonly [number, number, number] = [0, 170, 0]

export function expandHomePath(value: string, home: string = homedir()): string {
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(home, value.slice(2))
  return value
}

function candidateNames(platform: NodeJS.Platform): readonly string[] {
  return platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex'] : ['codex']
}

function commonCandidates(home: string, platform: NodeJS.Platform): string[] {
  const names = candidateNames(platform)
  const directories = [
    join(home, '.local', 'bin'),
    join(home, '.local', 'share', 'pnpm', 'bin'),
    join(home, '.npm-global', 'bin'),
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
          reject(new Error(`${file} --version failed: ${detail}`, { cause: error }))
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
  const [major, minor, patch] = version
  const [requiredMajor, requiredMinor, requiredPatch] = MINIMUM_VERSION
  if (major !== requiredMajor) return major > requiredMajor
  if (minor !== requiredMinor) return minor > requiredMinor
  return patch >= requiredPatch
}

function describeCandidates(candidates: readonly string[]): string {
  const shown = candidates.slice(0, MAX_DIAGNOSTIC_CANDIDATES)
  const suffix =
    candidates.length > shown.length ? ` ... (${candidates.length - shown.length} more)` : ''
  return shown.length === 0 ? '(empty PATH)' : shown.join(', ') + suffix
}

/** 查找本机 Codex CLI，执行 --version 并确认 app-server 协议所需的最低版本。 */
export async function discoverCodexExecutable(
  options: DiscoveryOptions = {},
): Promise<DiscoveredCodex> {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const platform = options.platform ?? process.platform
  if (options.explicit !== undefined) {
    const explicit = options.explicit.trim()
    if (explicit.length === 0)
      throw new CodexDiscoveryError('Configured Codex executable path is empty')
    const configured = expandHomePath(explicit, home)
    const file = isAbsolute(configured) ? configured : resolve(configured)
    if (!(await isExecutable(file, platform))) {
      throw new CodexDiscoveryError(
        `Configured Codex executable is not an executable file: ${file}`,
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
  throw new CodexDiscoveryError(
    'Codex CLI was not found. Install it or set the plugin executable path.' +
      `\nSearched: ${describeCandidates(candidates)}${detail}`,
  )
}

function validateVersion(file: string, output: string): DiscoveredCodex {
  const parsed = parseVersion(output)
  if (parsed === undefined) {
    const newline = output.indexOf('\n')
    const firstLine = newline === -1 ? output : output.slice(0, newline)
    throw new CodexDiscoveryError(`Cannot parse Codex version from ${file}: ${firstLine}`)
  }
  if (!versionAtLeast(parsed)) {
    const found = parsed.join('.')
    const required = MINIMUM_VERSION.join('.')
    throw new CodexDiscoveryError(
      `Codex ${found} at ${file} is too old; ${required} or newer is required`,
    )
  }
  return { executable: file, version: parsed.join('.') }
}
