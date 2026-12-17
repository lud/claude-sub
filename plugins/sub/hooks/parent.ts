import type { EngineInterface } from 'claude-code'

import { briefingField, briefingTask } from './briefing'
import { tasksDir } from './session'

export type Parent = { nickname: string; briefing?: string; task?: string }

// The pane environment first, the briefing it names next. Never a nickname
// picked from a listing: that is how a user's work reaches an unrelated session.
export async function resolveParent($: EngineInterface): Promise<Parent | undefined> {
  const name = await $.env.get('SUB_NAME')
  let briefing = await $.env.get('SUB_BRIEFING')
  if (!briefing && name) briefing = `${await tasksDir($)}/${name}.md`
  const text = briefing && (await $.fs.exists(briefing)) ? await $.fs.read(briefing) : undefined

  const nickname = (await $.env.get('SUB_PARENT')) || (text && briefingField(text, 'Parent session nickname'))
  if (!nickname) return undefined

  return { nickname, briefing: briefing || undefined, task: text ? briefingTask(text) : undefined }
}

export function reportNote(parent: Parent | undefined): string {
  if (!parent) {
    return `The parent of this session is unknown: it was not started by /sub:spawn, or its pane environment was lost.
Ask the user for the parent nickname. Do not pick one from a listing.`
  }

  return `This sub reports to its parent: ${parent.nickname}
Briefing: ${parent.briefing ?? 'unknown'}
Task: ${parent.task?.slice(0, 300) ?? 'unknown'}`
}

export function protocolSection(parent: Parent) {
  return {
    id: 'sub:protocol',
    scope: 'session',
    text: `You are a sub: a session started by ${parent.nickname} to do one task.

Briefing: ${parent.briefing ?? 'unknown'}
Task: ${parent.task?.slice(0, 300) ?? 'see your briefing'}

When you are done, or blocked, report to your parent with SendMessage, addressed to ${parent.nickname}. Having reported is what lets the user close your pane.`,
  } as const
}
