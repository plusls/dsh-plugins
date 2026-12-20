import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { discoverClaudeExecutable } from '../src/discovery.ts'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function scratch(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-claude-discovery-'))
  roots.push(root)
  return root
}

async function fakeClaude(directory: string, version: string): Promise<string> {
  await mkdir(directory, { recursive: true })
  const file = join(directory, 'claude')
  await writeFile(file, "#!/bin/sh\nprintf '" + version + " (Claude Code)\\n'\n")
  await chmod(file, 0o755)
  return file
}

describe('Claude Code discovery', () => {
  it('accepts an explicit executable and parses its version', async () => {
    const root = await scratch()
    const file = await fakeClaude(root, '2.1.336')
    await expect(discoverClaudeExecutable({ explicit: file })).resolves.toEqual({
      executable: file,
      version: '2.1.336',
    })
  })

  it('finds claude on PATH', async () => {
    const root = await scratch()
    const file = await fakeClaude(join(root, 'bin'), '2.1.400')
    const result = await discoverClaudeExecutable({
      env: { ...process.env, PATH: join(root, 'bin') },
      home: join(root, 'home'),
    })
    expect(result.executable).toBe(file)
    expect(result.version).toBe('2.1.400')
  })

  it('rejects an old Claude Code version', async () => {
    const root = await scratch()
    const file = await fakeClaude(root, '2.1.100')
    await expect(discoverClaudeExecutable({ explicit: file })).rejects.toThrow(/too old/)
  })

  it('reports an invalid explicit path', async () => {
    const root = await scratch()
    await expect(discoverClaudeExecutable({ explicit: join(root, 'missing') })).rejects.toThrow(
      /not an executable file/,
    )
  })
})
