/** Hub 拥有的共享 DSH skill 读取：单一 SKILL.md 源文件，供各 adapter 挂载。 */

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { DSH_SHARED_SKILL_NAME, type HarnessSharedSkill } from '../shared/contract.ts'

export function sharedSkillPath(): string {
  return createRequire(import.meta.url).resolve('@plusls/dsh-agent-hub/skills/dsh/SKILL.md')
}

export function readSharedSkill(): HarnessSharedSkill {
  const path = sharedSkillPath()
  return {
    name: DSH_SHARED_SKILL_NAME,
    path,
    content: readFileSync(path, 'utf8'),
  }
}
