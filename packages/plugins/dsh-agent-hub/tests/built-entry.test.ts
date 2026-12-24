import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it('reads the shared skill from the built package entry', () => {
  const packageRoot = new URL('..', import.meta.url)
  const entry = new URL('lib/index.js', packageRoot)
  const source = new URL('skills/dsh/SKILL.md', packageRoot)
  const script = `
    import { readSharedSkill } from ${JSON.stringify(entry.href)}
    console.log(JSON.stringify(readSharedSkill()))
  `
  const skill = JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }),
  )
  expect(skill.path).toBe(fileURLToPath(source))
  expect(skill.name).toBe('dsh')
  expect(skill.content).toBe(readFileSync(source, 'utf8'))
})

it('exports only the public SDK contract from the built entry and declarations', () => {
  const packageRoot = new URL('..', import.meta.url)
  const entry = new URL('lib/index.js', packageRoot)
  const declarations = new URL('lib/index.d.ts', packageRoot)
  const script = `
    import * as entry from ${JSON.stringify(entry.href)}
    console.log(JSON.stringify(Object.keys(entry).sort()))
  `
  const keys: string[] = JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }),
  )
  expect(keys).toEqual(
    expect.arrayContaining([
      'name',
      'Config',
      'apply',
      'readSharedSkill',
      'sharedSkillPath',
      'HARNESS_PROTOCOL_VERSION',
      'HUB_SESSION_PREFIX',
      'harnessProviderId',
      'negotiateCapabilities',
    ]),
  )
  expect(keys).not.toContain('AgentHubService')
  expect(keys.some((key) => /Hub.*ToolView/.test(key))).toBe(false)

  const dts = readFileSync(declarations, 'utf8')
  expect(dts).toContain('interface AgentHubService')
  for (const member of [
    'registerAdapter',
    'listAdapters',
    'adapterStatus',
    'sharedSkill',
    'describeCatalog',
    'startAgent',
  ]) {
    expect(dts).toContain(member)
  }
  expect(dts).toContain("declare module '@deepseek-ai/cordis'")
  expect(dts).not.toMatch(/Hub[A-Za-z]*ToolView/)
  for (const internal of [
    'class AdapterRegistry',
    'class SessionGroupManager',
    'class SessionLifecycle',
    'class SessionOperations',
    'class LiveAgentPublisher',
    'class HubRelations',
  ]) {
    expect(dts).not.toContain(internal)
  }
})

it('builds the browser client without the Zod runtime', () => {
  const packageRoot = new URL('..', import.meta.url)
  const source = readFileSync(new URL('lib/client.js', packageRoot), 'utf8')
  expect(source).not.toMatch(/require\(["']zod["']\)|from\s+["']zod["']/)
  expect(source).not.toContain('ZodError')
  expect(source).not.toContain('@deepseek-ai/dsh-util-crypto')
})

it('publishes client declarations for typed client API imports', () => {
  const packageRoot = new URL('..', import.meta.url)
  const dts = readFileSync(new URL('lib/client.d.ts', packageRoot), 'utf8')
  expect(dts).toContain('configureHubSession')
  expect(dts).toContain('fetchHubSession')
  expect(dts).toContain('HUB_DRAFT_PROVIDER_OPTIONS_SLOT')
  expect(dts).toContain('DraftProviderOptionsOwnerProps')
  expect(dts).toContain('agentHub.draft.providerOptions')
  const manifest = readFileSync(new URL('package.json', packageRoot), 'utf8')
  expect(manifest).toContain('"types": "./lib/client.d.ts"')
  expect(manifest).toContain('"lib/client.d.ts"')
})
