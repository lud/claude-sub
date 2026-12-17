import type { CommandRunResult, EngineInterface, Register, ToolCallResult } from 'claude-code'

import { parseSpawnArgs } from './args'
import { reportNote, protocolSection, resolveParent } from './parent'
import { pruneCommand } from './prune'
import { recordReport } from './reports'
import { SpawnRefused, type Spawned, describeModel, spawnSub } from './spawn'

const SPAWN_TOOL = {
  name: 'spawn',
  description:
    'Start a sub: a new interactive Claude Code session in a sibling Herdr pane, briefed with what you write here. Load the sub:delegate skill before the first call.',
  isDeferred: false,
  inputSchema: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'The task, concretely: what to change and what done looks like.' },
      briefing: {
        type: 'string',
        description: 'Everything from this conversation the sub needs and cannot discover: decisions, paths, constraints, scope.',
      },
      name: { type: 'string', description: 'The sub name, [a-z][a-z0-9_-]{0,31}, unique among live agents.' },
      model: { type: 'string', description: 'A model id, with an optional :<effort> suffix. Omit to inherit this session\'s model.' },
      command: { type: 'string', description: 'A slash command the sub starts on, as "/<name> [arguments]".' },
    },
    required: ['task', 'briefing'],
    additionalProperties: false,
  },
} as const

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    if ((await $.env.get('HERDR_ENV')) === '1') await $.tool.register(SPAWN_TOOL)

    return next(e)
  })

  on('command.run', { command: 'sub:spawn' }, async ($, e) => spawnCommand($, e.args))

  on('tool.run', { tool: 'mcp__sub__spawn' }, async ($, e) => spawnTool($, e))

  on('command.run', { command: 'sub:prune' }, async ($, e) => pruneCommand($, e.args))

  on('command.run', { command: 'sub:report' }, async ($, e, next) => {
    const answer = await next(e)

    return { ...answer, context: [...(answer.context ?? []), reportNote(await resolveParent($))] }
  })

  on('session.receive', async ($, e, next) => {
    if (e.origin.kind === 'peer') await recordReport($, e.text)

    return next(e)
  })

  on('prompt.compose', async ($, e, next) => {
    const { sections } = await next(e)
    const parent = await resolveParent($)

    return { sections: parent ? [...sections, protocolSection(parent)] : sections }
  })
}

async function spawnCommand($: EngineInterface, args: string): Promise<CommandRunResult> {
  const parsed = parseSpawnArgs(args)
  if (parsed.kind === 'refuse') return { text: parsed.text, isTextDisplayOnly: true }

  let sub: Spawned
  try {
    sub = await spawnSub($, parsed.request)
  } catch (error) {
    if (!(error instanceof SpawnRefused)) throw error
    return { text: error.message, isTextDisplayOnly: true }
  }

  const briefed = sub.command
    ? `First prompt: ${sub.command}, run as if typed there — it has none of this\nconversation.`
    : "Briefing: the task text, verbatim — it has none of this conversation."

  return {
    text: `${sub.name} is starting in pane ${sub.pane} on ${describeModel(sub)}.

${briefed} It reports
back here by message when it is done, and you can talk to it in its pane now.

To fill it in from here, ask me to brief ${sub.name}.`,
    context: [startedByUserNote(sub)],
    isTextDisplayOnly: true,
  }
}

function startedByUserNote(sub: Spawned): string {
  return `The user started a sub-session by typing /sub:spawn. It cost you no turn, so
this note is the first you hear of it:

- ${sub.name} — pane ${sub.pane}, model ${describeModel(sub)}, cwd ${sub.cwd}
  address: not known yet; it is the from-name of its first message
  task: ${sub.task}

Its briefing is the task text alone; it has none of this conversation. It reports
back by cross-session message when it is done — possibly already, in the message
that woke you this turn. That report is expected: it is not misaddressed and not a
bug. Do not poll it, do not ask whether it is done, and do not re-spawn it.
Mention it to the user only if it bears on what they just asked.

If the user asks you to fill it in, send what it is missing with \`SendMessage\` to
its address.`
}

// The tool's arguments sit on the event beside `tool` and `tool_use_id`.
async function spawnTool($: EngineInterface, call: object): Promise<ToolCallResult> {
  const text = (key: string) => {
    const value = (call as Record<string, unknown>)[key]
    return typeof value === 'string' ? value : undefined
  }
  const task = [text('task'), text('briefing')].filter(part => part?.trim()).join('\n\n')

  let sub: Spawned
  try {
    sub = await spawnSub($, { task, name: text('name'), model: text('model'), command: text('command') })
  } catch (error) {
    if (!(error instanceof SpawnRefused)) throw error
    return { deny: `sub: ${error.message}` }
  }

  return {
    result: `SUB_STARTING
  sub name:   ${sub.name}
  pane:       ${sub.pane}
  model:      ${sub.model}
  effort:     ${sub.effort ?? 'default'}
  cwd:        ${sub.cwd}
  briefing:   ${sub.briefing}
  reports to: ${sub.parent}

The pane is open and the briefing is written. The session is still booting. If
it fails to start or stops at a dialog, you are told on a later turn; otherwise
it reports by message when it is done.`,
  }
}
