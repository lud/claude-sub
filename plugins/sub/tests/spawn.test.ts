import type { CommandRunResult, On } from 'claude-code'
import { type Engine, describe, expect, mock, test } from 'claude-code/testing'

import { agentNotFound, herdrError, herdrOk } from './fixtures/herdr'

type Agent = { name?: string; agent_status: string; pane_id?: string }

// A link carries the modification time of what it leads to, which `fs.stat`
// answers and `fs.list` does not.
type Entry = { kind: 'dir' | 'other'; isLink: boolean; target?: { kind: 'file' | 'dir'; mtimeMs: number } }

type World = {
  files: Map<string, string>
  // Modification times by path; a file with none was written at the world's `now`.
  mtimes: Map<string, number>
  // Directory entries that are not regular files: subdirectories and links.
  entries: Map<string, Entry>
  removed: string[]
  // Paths whose removal is refused.
  undeletable: Set<string>
  herdrCalls: string[][]
  agents: Map<string, Agent>
  // The next versioned `$.store` write misses: another session drew a number
  // between this spawn's read and its write, and advanced the stored counter.
  raceCounterWrite: () => void
}

type Options = {
  start?: 'ready' | 'not_ready' | 'times_out'
  paneAgent?: Agent
  env?: Record<string, string>
  // The time the files written during the test get, as the mocked clock reads.
  now?: number
  // The sub-tasks directory does not exist yet.
  hasNoTasksDir?: boolean
}

const TEMPLATE = 'Parent: {{PARENT}}\nParent id: {{PARENT_ID}}\nCwd: {{CWD}}\nBriefing: {{BRIEFING_PATH}}\n\n## Task\n\n{{BODY}}\n'

const TASKS = '/cfg/sub-tasks'

// Beneath the plugin: a config dir holding this session's registry and the
// sub-tasks directory, a store in memory, and a herdr that splits w1:p9 and
// starts agents as the case says.
function world(on: On, options: Options = {}): World {
  const now = options.now ?? 0
  const files = new Map<string, string>([
    ['/cfg/sessions/4242.json', JSON.stringify({ sessionId: 'test-session', name: 'test-parent' })],
  ])
  const mtimes = new Map<string, number>()
  const entries = new Map<string, Entry>()
  const dirs = new Set<string>(['/cfg/sessions', ...(options.hasNoTasksDir ? [] : [TASKS])])
  const removed: string[] = []
  const undeletable = new Set<string>()
  const herdrCalls: string[][] = []
  const agents = new Map<string, Agent>()
  const store = new Map<string, { value: unknown; version: number }>()
  let isRaced = false

  const children = (dir: string) => (path: string) => path.startsWith(`${dir}/`) && !path.slice(dir.length + 1).includes('/')
  const isDir = (path: string) =>
    dirs.has(path) || [...files.keys(), ...entries.keys()].some(child => child.startsWith(`${path}/`))
  const mtimeOf = (path: string) => mtimes.get(path) ?? now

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
  on('fs.exists', (_, e) => ({ value: files.has(e.path) || entries.has(e.path) || isDir(e.path) }))
  on('fs.list', (_, e) => {
    if (!isDir(e.path)) return { deny: `ENOENT: no such file or directory, scandir '${e.path}'` }
    const inDir = children(e.path)
    const name = (path: string) => path.slice(e.path.length + 1)
    return {
      value: [
        ...[...files.keys()].filter(inDir).map(path => ({
          name: name(path),
          kind: 'file' as const,
          size: files.get(path)?.length ?? 0,
          mtimeMs: mtimeOf(path),
          isLink: false,
        })),
        ...[...entries.entries()]
          .filter(([path]) => inDir(path))
          .map(([path, entry]) => ({ name: name(path), kind: entry.kind, size: 0, mtimeMs: 0, isLink: entry.isLink })),
      ],
    }
  })
  on('fs.stat', (_, e) => {
    const text = files.get(e.path)
    if (text !== undefined) return { value: { kind: 'file', size: text.length, mtimeMs: mtimeOf(e.path), isLink: false, version: 1 } }
    const entry = entries.get(e.path)
    if (entry?.target) return { value: { kind: entry.target.kind, size: 1, mtimeMs: entry.target.mtimeMs, isLink: entry.isLink, version: 1 } }
    if (entry) return { value: { kind: entry.kind, size: 0, mtimeMs: mtimes.get(e.path) ?? 0, isLink: entry.isLink, version: 1 } }
    if (isDir(e.path)) return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, version: 1 } }
    return { deny: `ENOENT: no such file or directory, stat '${e.path}'` }
  })
  on('fs.read', (_, e) => {
    if (e.path.endsWith('/templates/briefing.md')) return { value: TEMPLATE }
    const text = files.get(e.path)
    return text === undefined ? { deny: `ENOENT ${e.path}` } : { value: text }
  })
  on('fs.write', (_, e) => {
    if (e.ifVersion === 0 && files.has(e.path)) return { value: { isSet: false, version: 1 } }
    files.set(e.path, e.text)
    mtimes.set(e.path, now)
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: 1 } }
  })
  on('fs.remove', (_, e) => {
    if (undeletable.has(e.path)) return { deny: `EACCES: permission denied, unlink '${e.path}'` }
    removed.push(e.path)
    files.delete(e.path)
    entries.delete(e.path)
    return { value: e.ifVersion === undefined ? undefined : { isDeleted: true, version: 0 } }
  })
  on('store.get', (_, e) => {
    const held = store.get(e.key)
    return e.isVersioned ? { value: held?.value, version: held?.version ?? 0 } : { value: held?.value }
  })
  on('store.set', (_, e) => {
    if (e.ifVersion !== undefined && isRaced) {
      isRaced = false
      const held = store.get(e.key)
      const drawn = typeof held?.value === 'number' ? held.value + 1 : e.value
      store.set(e.key, { value: drawn, version: (held?.version ?? 0) + 1 })
    }
    const version = store.get(e.key)?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== version) return { value: { isSet: false, version } }
    store.set(e.key, { value: JSON.parse(JSON.stringify(e.value)), version: version + 1 })
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: version + 1 } }
  })
  on('store.delete', (_, e) => {
    const version = store.get(e.key)?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== version) return { value: { isDeleted: false, version } }
    store.delete(e.key)
    return { value: e.ifVersion === undefined ? undefined : { isDeleted: true, version: 0 } }
  })
  on('store.keys', () => ({ value: [...store.keys()] }))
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

  const raceCounterWrite = () => {
    isRaced = true
  }

  return { files, mtimes, entries, removed, undeletable, herdrCalls, agents, raceCounterWrite }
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
    expect(briefing).toContain('Parent id: test-session')
    expect(briefing).toContain('Cwd: /work')
    expect(briefing).toContain('## Task\n\nbump the deps\n')

    expect(calls(w, 'pane', 'split')[0]).toEqual([
      'pane', 'split', '--pane', 'w1:p1', '--direction', 'right', '--cwd', '/work', '--no-focus',
      '--env', 'SUB_BRIEFING=/cfg/sub-tasks/sub-1.md', '--env', 'SUB_PARENT=test-parent',
      '--env', 'SUB_PARENT_ID=test-session', '--env', 'SUB_NAME=sub-1', '--env', 'CLAUDE_CONFIG_DIR=/cfg',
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

const NOW = Date.UTC(2026, 11, 17, 12)
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

function oldBriefing(name: string, parent: string): string {
  return `# Briefing for ${name}\n\nParent session nickname: ${parent}\nWorking directory: /work\nYour briefing file: ${TASKS}/${name}.md\n`
}

// A file of the sub-tasks directory, last modified `age` before NOW.
function put(w: World, name: string, age: number, text = oldBriefing(name.replace(/\.md$/, ''), 'test-parent')) {
  w.files.set(`${TASKS}/${name}`, text)
  w.mtimes.set(`${TASKS}/${name}`, NOW - age)
}

const starting = (answer: CommandRunResult) => /^(\S+) is starting in pane/.exec(answer.text ?? '')?.[1]

const saysNothingOfTheCleanup = (answer: CommandRunResult, deleted: string[]) => {
  const said = [answer.text ?? '', ...(answer.context ?? [])].join('\n')
  for (const name of deleted) expect(said).not.toContain(name)
  expect(said).not.toMatch(/clean|delet|remov|older than/i)
}

describe('a spawn with no name given', () => {
  describe('the counter is unset', () => {
    test('the sub-tasks directory does not exist yet: the sub is sub-1 and starts', async ($, on) => {
      const clock = mock.clock(on, { now: NOW })
      const w = world(on, { now: NOW, hasNoTasksDir: true })

      const answer = await typed($, 'x')
      await clock.settle()

      expect(answer.text).toContain('sub-1 is starting in pane w1:p9')
      expect(w.files.has(`${TASKS}/sub-1.md`)).toBe(true)
      expect(calls(w, 'agent', 'start').map(call => call[2])).toEqual(['sub-1'])
    })

    test('no briefing in the sub-tasks directory: the sub is sub-1', async ($, on) => {
      mock.clock(on, { now: NOW })
      world(on, { now: NOW })

      expect(starting(await typed($, 'x'))).toBe('sub-1')
    })

    test('briefings sub-3.md and sub-12.md in the sub-tasks directory: the sub is sub-13', async ($, on) => {
      mock.clock(on, { now: NOW })
      const w = world(on, { now: NOW })
      put(w, 'sub-3.md', DAY)
      put(w, 'sub-12.md', 2 * DAY)

      expect(starting(await typed($, 'x'))).toBe('sub-13')
    })

    test('briefings whose names are not sub-<number> beside sub-4.md: they are ignored, the sub is sub-5', async ($, on) => {
      mock.clock(on, { now: NOW })
      const w = world(on, { now: NOW })
      put(w, 'sub-parser.md', DAY)
      put(w, 'notes.md', DAY)
      put(w, 'sub-4.md', DAY)

      expect(starting(await typed($, 'x'))).toBe('sub-5')
    })

    test('the highest sub-<n>.md briefing is older than 7 days: the sub still follows it, and that briefing is deleted by the cleanup', async ($, on) => {
      const clock = mock.clock(on, { now: NOW })
      const w = world(on, { now: NOW })
      put(w, 'sub-2.md', DAY)
      put(w, 'sub-8.md', 8 * DAY)

      const answer = await typed($, 'x')
      await clock.settle()

      expect(starting(answer)).toBe('sub-9')
      expect(w.files.has(`${TASKS}/sub-8.md`)).toBe(false)
      expect(w.removed).toEqual([`${TASKS}/sub-8.md`])
    })
  })

  describe('the counter is set', () => {
    test('two spawns in a row: the second sub is the next number after the first', async ($, on) => {
      mock.clock(on, { now: NOW })
      const w = world(on, { now: NOW })
      put(w, 'sub-6.md', DAY)

      expect(starting(await typed($, 'first'))).toBe('sub-7')
      expect(starting(await typed($, 'second'))).toBe('sub-8')
    })

    test('the first sub’s briefing was deleted before the second spawn: the second sub still takes the next number, the first name is not drawn again', async ($, on) => {
      mock.clock(on, { now: NOW })
      const w = world(on, { now: NOW })

      expect(starting(await typed($, 'first'))).toBe('sub-1')
      w.files.delete(`${TASKS}/sub-1.md`)

      expect(starting(await typed($, 'second'))).toBe('sub-2')
    })
  })

  test('another spawn advanced the counter between this spawn’s read and its write: the sub takes the number after the one the other spawn drew, and both subs start under different names', async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    const w = world(on, { now: NOW })
    expect(starting(await typed($, 'first'))).toBe('sub-1')
    w.raceCounterWrite()

    const answer = await typed($, 'second')
    await clock.settle()

    expect(starting(answer)).toBe('sub-3')
    expect(starting(answer)).not.toBe('sub-2')
    expect(w.files.get(`${TASKS}/sub-3.md`)).toContain('second')
    expect(calls(w, 'agent', 'start').map(call => call[2])).toEqual(['sub-1', 'sub-3'])
  })

  test('the drawn name is live in herdr: it is skipped, the sub takes the next number, and the spawn after it does not draw the skipped one again', async ($, on) => {
    mock.clock(on, { now: NOW })
    const w = world(on, { now: NOW })
    w.agents.set('sub-1', { name: 'sub-1', agent_status: 'working' })

    expect(starting(await typed($, 'first'))).toBe('sub-2')
    w.agents.delete('sub-1')
    w.files.delete(`${TASKS}/sub-2.md`)

    expect(starting(await typed($, 'second'))).toBe('sub-3')
  })

  test('a briefing for the drawn name already exists: it is skipped, the sub takes the next number, and that briefing is left unchanged', async ($, on) => {
    mock.clock(on, { now: NOW })
    const w = world(on, { now: NOW })

    expect(starting(await typed($, 'first'))).toBe('sub-1')
    w.files.set(`${TASKS}/sub-2.md`, 'someone else')

    expect(starting(await typed($, 'second'))).toBe('sub-3')
    expect(w.files.get(`${TASKS}/sub-2.md`)).toBe('someone else')
    expect(w.files.get(`${TASKS}/sub-3.md`)).toContain('second')
  })

  test('the counter is past 99: the sub is sub-100, a plain name drawn from the counter like any other', async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    const w = world(on, { now: NOW })
    put(w, 'sub-99.md', DAY)

    const answer = await typed($, 'x')
    await clock.settle()

    expect(starting(answer)).toBe('sub-100')
    expect(w.files.has(`${TASKS}/sub-100.md`)).toBe(true)
    expect(calls(w, 'agent', 'start').map(call => call[2])).toEqual(['sub-100'])
  })
})

describe('a spawn with a name given', () => {
  test('the sub has that name, and the next spawn with no name draws the number it would have drawn without this spawn', async ($, on) => {
    mock.clock(on, { now: NOW })
    world(on, { now: NOW })

    expect(starting(await typed($, 'first'))).toBe('sub-1')
    expect(starting(await typed($, '--name parser named'))).toBe('parser')
    expect(starting(await typed($, 'third'))).toBe('sub-2')
  })
})

describe('the cleanup, on any spawn that starts a sub', () => {
  test('briefings older than 7 days: deleted, whichever parent session they name, and the spawn’s answer says nothing about the cleanup', async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    const w = world(on, { now: NOW })
    put(w, 'sub-2.md', 7 * DAY + 1, oldBriefing('sub-2', 'test-parent'))
    put(w, 'sub-3.md', 30 * DAY, oldBriefing('sub-3', 'someone-else'))

    const answer = await typed($, '--name sub-new x')
    await clock.settle()

    expect(starting(answer)).toBe('sub-new')
    expect([...w.removed].sort()).toEqual([`${TASKS}/sub-2.md`, `${TASKS}/sub-3.md`])
    expect([...w.files.keys()].filter(path => path.startsWith(`${TASKS}/`))).toEqual([`${TASKS}/sub-new.md`])
    saysNothingOfTheCleanup(answer, ['sub-2', 'sub-3'])
  })

  test('briefings 7 days old or younger: kept', async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    const w = world(on, { now: NOW })
    put(w, 'sub-2.md', 7 * DAY)
    put(w, 'sub-3.md', DAY)

    await typed($, '--name sub-new x')
    await clock.settle()

    expect(w.removed).toEqual([])
    expect(w.files.has(`${TASKS}/sub-2.md`)).toBe(true)
    expect(w.files.has(`${TASKS}/sub-3.md`)).toBe(true)
  })

  test('an old briefing cannot be deleted: the spawn still starts the sub, and its answer says nothing about the cleanup', async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    const w = world(on, { now: NOW })
    put(w, 'sub-2.md', 8 * DAY)
    w.undeletable.add(`${TASKS}/sub-2.md`)

    const answer = await typed($, 'x')
    await clock.settle()

    expect(starting(answer)).toBe('sub-3')
    expect(calls(w, 'agent', 'start').map(call => call[2])).toEqual(['sub-3'])
    expect(w.files.has(`${TASKS}/sub-2.md`)).toBe(true)
    saysNothingOfTheCleanup(answer, ['sub-2'])
  })

  test('an entry of the sub-tasks directory that is not a .md file, older than 7 days: kept', async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    const w = world(on, { now: NOW })
    put(w, 'notes.txt', 30 * DAY, 'notes')
    w.entries.set(`${TASKS}/archive`, { kind: 'dir', isLink: false })
    w.mtimes.set(`${TASKS}/archive`, NOW - 30 * DAY)
    w.entries.set(`${TASKS}/linked.md`, { kind: 'other', isLink: true, target: { kind: 'file', mtimeMs: NOW - 30 * DAY } })

    await typed($, '--name sub-new x')
    await clock.settle()

    expect(w.removed).toEqual([])
    expect(w.files.has(`${TASKS}/notes.txt`)).toBe(true)
    expect(w.entries.has(`${TASKS}/archive`)).toBe(true)
    expect(w.entries.has(`${TASKS}/linked.md`)).toBe(true)
  })
})
