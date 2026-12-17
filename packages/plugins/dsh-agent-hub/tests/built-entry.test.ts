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
  const skill = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }))
  expect(skill.path).toBe(fileURLToPath(source))
  expect(skill.name).toBe('dsh')
  expect(skill.content).toBe(readFileSync(source, 'utf8'))
})
