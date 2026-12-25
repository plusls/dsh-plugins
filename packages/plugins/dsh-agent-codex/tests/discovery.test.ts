import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { discoverCodexExecutable, expandHomePath } from '../src/discovery.ts'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function scratch(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-discovery-'))
  roots.push(root)
  return root
}

async function fakeCodex(directory: string, version: string): Promise<string> {
  await mkdir(directory, { recursive: true })
  const file = join(directory, 'codex')
  await writeFile(file, "#!/bin/sh\nprintf 'codex-cli " + version + "\\n'\n")
  await chmod(file, 0o755)
  return file
}

describe('Codex discovery', () => {
  it('accepts an explicit executable and parses its version', async () => {
    const root = await scratch()
    const file = await fakeCodex(root, '0.170.0')
    await expect(discoverCodexExecutable({ explicit: file })).resolves.toEqual({
      executable: file,
      version: '0.170.0',
    })
  })

  it('finds codex on PATH', async () => {
    const root = await scratch()
    const file = await fakeCodex(join(root, 'bin'), '0.171.2')
    const result = await discoverCodexExecutable({
      env: { ...process.env, PATH: join(root, 'bin') },
      home: join(root, 'home'),
    })
    expect(result.executable).toBe(file)
    expect(result.version).toBe('0.171.2')
  })

  it('rejects an old Codex version', async () => {
    const root = await scratch()
    const file = await fakeCodex(root, '0.169.9')
    await expect(discoverCodexExecutable({ explicit: file })).rejects.toThrow(/too old/)
  })

  it('reports an invalid explicit path and expands home paths', async () => {
    const root = await scratch()
    await expect(discoverCodexExecutable({ explicit: join(root, 'missing') })).rejects.toThrow(
      /not an executable file/,
    )
    expect(expandHomePath('~/bin/codex', '/home/me')).toBe('/home/me/bin/codex')
    expect(expandHomePath('~', '/home/me')).toBe('/home/me')
    expect(expandHomePath('/abs/codex', '/home/me')).toBe('/abs/codex')
    await expect(discoverCodexExecutable({ explicit: '   ' })).rejects.toThrow(/empty/)
  })
})
