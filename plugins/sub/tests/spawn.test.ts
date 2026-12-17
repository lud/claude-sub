import type { On } from 'claude-code'
import { type Engine, describe, expect, mock, test } from 'claude-code/testing'

import { agentNotFound, herdrError, herdrOk } from './fixtures/herdr'

type Agent = { name?: string; agent_status: string; pane_id?: string }

type World = {
  files: Map<string, string>
  herdrCalls: string[][]
  agents: Map<string, Agent>
}

type Options = {
  start?: 'ready' | 'not_ready' | 'times_out'
  paneAgent?: Agent
  env?: Record<string, string>
}

const TEMPLATE = 'Parent: {{PARENT}}\nCwd: {{CWD}}\nBriefing: {{BRIEFING_PATH}}\n\n## Task\n\n{{BODY}}\n'

// Beneath the plugin: a config dir holding this session's registry, and a herdr
// that splits w1:p9 and starts agents as the case says.
function world(on: On, options: Options = {}): World {
  const files = new Map<string, string>([
    ['/cfg/sessions/4242.json', JSON.stringify({ sessionId: 'test-session', name: 'test-parent' })],
  ])
  const herdrCalls: string[][] = []
  const agents = new Map<string, Agent>()

  mock.env(on, {
    HERDR_ENV: '1',
    HERDR_PANE_ID: 'w1:p1',
    CLAUDE_CONFIG_DIR: '/cfg',
    HOME: '/home/u',
    ...options.env,
  })
  on('process.hookEnv', () => ({ value: { CLAUDE_PID: '4242' } }))
  on('session.id', () => ({ value: 'test-session' }))
  on('session.model', () => ({ value: 'test-model' }))
  on('session.cwd', () => ({ value: '/work' }))
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.list', () => ({ value: [] }))
  on('fs.read', (_, e) => {
    if (e.path.endsWith('/templates/briefing.md')) return { value: TEMPLATE }
    const text = files.get(e.path)
    return text === undefined ? { deny: `ENOENT ${e.path}` } : { value: text }
  })
  on('fs.write', (_, e) => {
    if (e.ifVersion === 0 && files.has(e.path)) return { value: { isSet: false, version: 1 } }
    files.set(e.path, e.text)
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: 1 } }
  })
  on('process.run', (_, e) => {
    const [program, ...args] = e.argv
    if (program !== 'herdr') throw new Error(`unexpected ${program}`)
    herdrCalls.push(args)
    const [noun, verb, target = ''] = args
    if (noun === 'pane' && verb === 'split') return herdrOk({ result: { pane: { pane_id: 'w1:p9' } } })
    if (noun === 'agent' && verb === 'get') {
      const agent = agents.get(target)
      return agent ? herdrOk({ result: { agent } }) : agentNotFound(target)
    }
    if (noun === 'agent' && verb === 'start') {
      if (options.paneAgent) agents.set('w1:p9', options.paneAgent)
      if (options.start === 'times_out') return { deny: 'timed out after 100000 ms' }
      return options.start === 'not_ready'
        ? herdrError('cli:agent:start', 'agent_not_ready', `agent ${target} did not become ready`)
        : herdrOk({ result: { agent: { name: target } } })
    }
    return herdrOk({ result: {} })
  })

  return { files, herdrCalls, agents }
}

function typed($: Engine, args: string) {
  return $.command.run({
    command: 'sub:spawn',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  })
}

const calls = (w: World, noun: string, verb: string) => w.herdrCalls.filter(c => c[0] === noun && c[1] === verb)

describe('/sub:spawn', () => {
  test('starts a sub with no model turn and tells the model in the same step', async ($, on) => {
    const clock = mock.clock(on)
    const w = world(on)

    const answer = await typed($, 'bump the deps')

    expect(answer.text).toContain('sub-1 is starting in pane w1:p9 on test-model')
    expect(answer.isTextDisplayOnly).toBe(true)
    expect(answer.context?.[0]).toContain('The user started a sub-session by typing /sub:spawn')
    expect(answer.context?.[0]).toContain('task: bump the deps')

    const briefing = w.files.get('/cfg/sub-tasks/sub-1.md') ?? ''
    expect(briefing).toContain('Parent: test-parent')
    expect(briefing).toContain('Cwd: /work')
    expect(briefing).toContain('## Task\n\nbump the deps\n')

    expect(calls(w, 'pane', 'split')[0]).toEqual([
      'pane', 'split', '--pane', 'w1:p1', '--direction', 'right', '--cwd', '/work', '--no-focus',
      '--env', 'SUB_BRIEFING=/cfg/sub-tasks/sub-1.md', '--env', 'SUB_PARENT=test-parent',
      '--env', 'SUB_NAME=sub-1', '--env', 'CLAUDE_CONFIG_DIR=/cfg',
    ])

    expect(calls(w, 'agent', 'start')).toHaveLength(0)
    await clock.settle()
    expect(calls(w, 'agent', 'start')[0]).toEqual([
      'agent', 'start', 'sub-1', '--kind', 'claude', '--pane', 'w1:p9', '--timeout', '90000',
      '--', '--model', 'test-model', '@/cfg/sub-tasks/sub-1.md',
    ])
  })

  test('passes the effort and starts a command with the briefing as system prompt', async ($, on) => {
    const clock = mock.clock(on)
    const w = world(on)

    const answer = await typed($, '--model sonnet:high --name sub-cmd --/pm-hello now')
    await clock.settle()

    expect(answer.text).toContain('on sonnet at high effort')
    expect(answer.text).toContain('First prompt: /pm-hello now')
    expect(w.files.get('/cfg/sub-tasks/sub-cmd.md')).toContain('runs the slash command `/pm-hello now`')
    expect(calls(w, 'agent', 'start')[0]?.slice(9)).toEqual([
      '--', '--model', 'sonnet', '--effort', 'high',
      '--append-system-prompt-file', '/cfg/sub-tasks/sub-cmd.md', '/pm-hello now',
    ])
  })

  test('the next free name skips live agents and leftover briefings', async ($, on) => {
    mock.clock(on)
    const w = world(on)
    w.agents.set('sub-1', { name: 'sub-1', agent_status: 'idle' })
    w.files.set('/cfg/sub-tasks/sub-2.md', 'old')

    expect((await typed($, 'x')).text).toContain('sub-3 is starting')
  })

  test('SUB_TASKS_DIR moves the briefings and is passed on', async ($, on) => {
    mock.clock(on)
    const w = world(on, { env: { SUB_TASKS_DIR: '/elsewhere' } })

    await typed($, 'x')

    expect(w.files.has('/elsewhere/sub-1.md')).toBe(true)
    expect(calls(w, 'pane', 'split')[0]).toContain('SUB_TASKS_DIR=/elsewhere')
  })

  test('refusals start nothing', async ($, on) => {
    mock.clock(on)
    const w = world(on)

    expect((await typed($, '--name sub.bad --/pm-hello')).text).toContain('must match')
    expect((await typed($, '')).text).toContain('Nothing to delegate')
    w.agents.set('taken', { name: 'taken', agent_status: 'idle' })
    expect((await typed($, '--name taken x')).text).toContain('already live')
    expect(calls(w, 'pane', 'split')).toHaveLength(0)
  })

  test('a name whose briefing exists is refused before any pane', async ($, on) => {
    mock.clock(on)
    const w = world(on)
    w.files.set('/cfg/sub-tasks/sub-x.md', 'someone else')

    expect((await typed($, '--name sub-x do it')).text).toContain('briefing already exists')
    expect(w.files.get('/cfg/sub-tasks/sub-x.md')).toBe('someone else')
    expect(calls(w, 'pane', 'split')).toHaveLength(0)
  })

  test('outside Herdr it refuses', async ($, on) => {
    mock.clock(on)
    const w = world(on, { env: { HERDR_ENV: '0' } })

    expect((await typed($, 'x')).text).toContain('not running inside Herdr')
    expect(w.herdrCalls).toHaveLength(0)
  })
})

describe('a start that never reports ready', () => {
  test('a live pane is not a failure, and the agent gets its name', async ($, on) => {
    const clock = mock.clock(on)
    const session = mock.session(on)
    const w = world(on, { start: 'not_ready', paneAgent: { agent_status: 'working' } })

    await typed($, '--name sub-busy x')
    await clock.settle()

    expect(calls(w, 'agent', 'rename')[0]).toEqual(['agent', 'rename', 'w1:p9', 'sub-busy'])
    expect(calls(w, 'notification', 'show')).toHaveLength(0)
    expect(session.appended()).toHaveLength(0)
  })

  test('a blocked pane is reported to the user and the model', async ($, on) => {
    const clock = mock.clock(on)
    const session = mock.session(on)
    const w = world(on, { start: 'not_ready', paneAgent: { name: 'sub-dlg', agent_status: 'blocked' } })

    await typed($, '--name sub-dlg x')
    await clock.settle()

    expect(calls(w, 'notification', 'show')[0]?.[2]).toBe('sub: sub-dlg is waiting at a dialog')
    expect(JSON.stringify(session.appended()[0]?.message.content)).toContain('waiting at a dialog in pane w1:p9')
  })

  test('an empty pane is a failure, after the probe', async ($, on) => {
    const clock = mock.clock(on)
    const session = mock.session(on)
    const w = world(on, { start: 'not_ready' })

    await typed($, '--name sub-dead x')
    await clock.settle()
    expect(session.appended()).toHaveLength(0)

    await clock.advance(10_000)
    expect(calls(w, 'notification', 'show')[0]?.[2]).toBe('sub: sub-dead failed to start')
    expect(JSON.stringify(session.appended()[0]?.message.content)).toContain('FAILED TO START in pane w1:p9')
  })
})

describe('a start whose wait times out', () => {
  test('the pane still decides', async ($, on) => {
    const clock = mock.clock(on)
    const session = mock.session(on)
    const w = world(on, { start: 'times_out', paneAgent: { agent_status: 'working' } })

    await typed($, '--name sub-slow x')
    await clock.settle()

    expect(calls(w, 'agent', 'rename')[0]).toEqual(['agent', 'rename', 'w1:p9', 'sub-slow'])
    expect(session.appended()).toHaveLength(0)
  })
})

describe('the spawn tool', () => {
  test('writes the task and the briefing into the sub briefing', async ($, on) => {
    mock.clock(on)
    const w = world(on)

    const result = await $.tool.run({
      tool: 'mcp__sub__spawn',
      tool_use_id: 'toolu_1',
      task: 'Tidy the parser.',
      briefing: 'It lives in src/parser.ts.',
      name: 'sub-parser',
    })

    expect(JSON.stringify(result)).toContain('SUB_STARTING')
    expect(w.files.get('/cfg/sub-tasks/sub-parser.md')).toContain('## Task\n\nTidy the parser.\n\nIt lives in src/parser.ts.\n')
  })

  test('a refusal is the call error', async ($, on) => {
    mock.clock(on)
    world(on)

    const result = await $.tool.run({ tool: 'mcp__sub__spawn', tool_use_id: 'toolu_2', task: 'x', briefing: '', name: 'Bad' })

    expect(result).toEqual({ deny: 'sub: sub name must match [a-z][a-z0-9_-]{0,31}: Bad' })
  })

  test('a command that does not start with /: refused, nothing is written and no pane is split', async ($, on) => {
    mock.clock(on)
    const w = world(on)
    const before = new Map(w.files)

    const result = await $.tool.run({
      tool: 'mcp__sub__spawn',
      tool_use_id: 'toolu_3',
      task: 'x',
      briefing: '',
      name: 'sub-cmd',
      command: 'pm-hello',
    })

    expect(result).toHaveProperty('deny')
    expect(w.files).toEqual(before)
    expect(calls(w, 'pane', 'split')).toHaveLength(0)
  })
})
