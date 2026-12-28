import type { CommandRunResult, On } from 'claude-code'
import { type Engine, describe, expect, mock, test } from 'claude-code/testing'

import { agentNotFound, agentNotRunning, herdrError, herdrOk } from './fixtures/herdr'
import { messagingSocketPath, peerMessage } from './fixtures/peer-message'

type Status = 'idle' | 'done' | 'working' | 'blocked'

type SubSpec = {
  name: string
  // The nickname its briefing names as parent: this session's unless given.
  parent?: string
  // The session id its briefing names as parent; a briefing written before ids
  // were recorded has none.
  parentId?: string
  // Its herdr agent status; a sub with none is one herdr no longer knows.
  status?: Status
  // herdr gives no `agent_session` for it.
  hasNoSession?: boolean
  // No registry file matches its session.
  hasNoRegistry?: boolean
  // Its registry name, when it differs from the one it reported under.
  nickname?: string
  // Its `/exit` prompt: answered as herdr does for a clean exit (the default),
  // or failed another way (a timeout).
  exit?: 'clean' | 'times-out'
  // An agent is still shown in its pane right after a clean exit.
  isStillShown?: boolean
  // herdr fails to answer about it: an error other than an unknown agent.
  herdrFails?: boolean
  // herdr refuses to close its pane.
  paneCloseFails?: boolean
  // How long ago its briefing was last modified: 10 minutes unless given.
  briefingAgeMs?: number
}

type Sub = Required<Pick<SubSpec, 'name'>> & SubSpec & { pane: string; pid: number; sessionId: string }

type World = {
  files: Map<string, string>
  herdrCalls: string[][]
  expansions: string[]
  subs: Map<string, Sub>
}

const TASKS = '/cfg/sub-tasks'
const NOW = Date.UTC(2026, 11, 17, 12)
const MINUTE = 60_000

function briefing(name: string, parent: string, parentId?: string): string {
  const idLine = parentId === undefined ? '' : `Parent session id: ${parentId}\n`
  return `# Briefing for ${name}

Parent session nickname: ${parent}
${idLine}Working directory: /work
Your briefing file: ${TASKS}/${name}.md

## Task

Do the ${name} part.
`
}

// The subs of this session: a briefing each in the tasks directory, naming the
// parent; herdr knows the live ones by name and pane; the session of each live
// sub has a registry file with its sessionId, nickname and messaging socket.
function world(
  on: On,
  specs: SubSpec[],
  env: Record<string, string> = {},
  store: Record<string, unknown> = {},
): World {
  const files = new Map<string, string>([
    ['/cfg/sessions/4242.json', JSON.stringify({ sessionId: 'test-session', name: 'test-parent' })],
  ])
  const herdrCalls: string[][] = []
  const expansions: string[] = []
  const subs = new Map<string, Sub>()
  const live = new Map<string, Sub>()
  const mtimes = new Map<string, number>()

  specs.forEach((spec, i) => {
    const sub: Sub = { ...spec, pane: `w1:p${11 + i}`, pid: 5001 + i, sessionId: `sess-${spec.name}` }
    subs.set(sub.name, sub)
    files.set(`${TASKS}/${sub.name}.md`, briefing(sub.name, sub.parent ?? 'test-parent', sub.parentId))
    mtimes.set(`${TASKS}/${sub.name}.md`, NOW - (sub.briefingAgeMs ?? 10 * MINUTE))
    if (!sub.status) return
    live.set(sub.name, sub)
    if (sub.hasNoRegistry) return
    files.set(
      `/cfg/sessions/${sub.pid}.json`,
      JSON.stringify({
        pid: sub.pid,
        sessionId: sub.sessionId,
        name: sub.nickname ?? `${sub.name} nick`,
        messagingSocketPath: messagingSocketPath(sub.pid),
      }),
    )
  })

  const findLive = (target: string) => [...live.values()].find(sub => sub.name === target || sub.pane === target)

  mock.clock(on, { now: NOW })
  mock.store(on, store)
  mock.env(on, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', CLAUDE_CONFIG_DIR: '/cfg', HOME: '/home/u', ...env })
  on('process.hookEnv', () => ({ value: { CLAUDE_PID: '4242' } }))
  on('session.id', () => ({ value: 'test-session' }))
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.list', (_, e) => ({
    value: [...files.keys()]
      .filter(path => path.startsWith(`${e.path}/`) && !path.slice(e.path.length + 1).includes('/'))
      .map(path => ({
        name: path.slice(e.path.length + 1),
        kind: 'file' as const,
        size: 1,
        mtimeMs: mtimes.get(path) ?? 0,
        isLink: false,
      })),
  }))
  on('fs.stat', (_, e) =>
    files.has(e.path)
      ? { value: { kind: 'file', size: 1, mtimeMs: mtimes.get(e.path) ?? 0, isLink: false, version: 1 } }
      : { deny: `ENOENT: no such file or directory, stat '${e.path}'` },
  )
  on('fs.read', (_, e) => {
    const text = files.get(e.path)
    return text === undefined ? { deny: `ENOENT ${e.path}` } : { value: text }
  })
  on('fs.remove', (_, e) => {
    files.delete(e.path)
    return { value: undefined }
  })
  on('command.run', (_, e) => {
    expansions.push(e.command)
    return { text: `the body of /${e.command}` }
  })
  on('session.receive', (_, e) => ({ text: e.text }))
  on('process.run', (_, e) => {
    const [program, ...args] = e.argv
    if (program !== 'herdr') throw new Error(`unexpected ${program}`)
    herdrCalls.push(args)
    const [noun, verb, target = ''] = args
    if (noun === 'agent' && verb === 'get') {
      if (subs.get(target)?.herdrFails) return herdrError('cli:agent:get', 'server_unavailable', 'herdr server is not running')
      const sub = findLive(target)
      if (!sub) return agentNotFound(target)
      return herdrOk({
        result: {
          agent: {
            name: sub.name,
            pane_id: sub.pane,
            agent_status: sub.status,
            ...(sub.hasNoSession ? {} : { agent_session: { value: sub.sessionId } }),
          },
        },
      })
    }
    if (noun === 'agent' && verb === 'prompt' && args.includes('/exit')) {
      const sub = findLive(target)
      if (!sub) return agentNotFound(target)
      if (sub.exit === 'times-out') return herdrError('cli:agent:prompt', 'timeout', 'timed out after 15000 ms')
      if (!sub.isStillShown) live.delete(sub.name)
      return agentNotRunning()
    }
    if (noun === 'pane' && verb === 'close') {
      const sub = findLive(target) ?? [...subs.values()].find(s => s.pane === target)
      if (sub?.paneCloseFails) return herdrError('cli:pane:close', 'pane_close_failed', `could not close pane ${target}`)
      if (sub) live.delete(sub.name)
      return herdrOk({ result: {} })
    }
    return herdrOk({ result: {} })
  })

  return { files, herdrCalls, expansions, subs }
}

function prune($: Engine, args = ''): Promise<CommandRunResult> {
  return $.command.run({
    command: 'sub:prune',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  })
}

function sub(w: World, name: string): Sub {
  const found = w.subs.get(name)
  if (!found) throw new Error(`no sub ${name} in this world`)
  return found
}

async function reported($: Engine, w: World, name: string) {
  const { pid, nickname } = sub(w, name)
  return $.session.receive(peerMessage(pid, nickname ?? `${name} nick`))
}

const lines = (answer: CommandRunResult) => (answer.text ?? '').split('\n')
const lastLine = (answer: CommandRunResult) => (answer.text ?? '').trimEnd().split('\n').at(-1)
const hasBriefing = (w: World, name: string) => w.files.has(`${TASKS}/${name}.md`)

// Every herdr call but the lookups (`agent get`), which neither prompt nor close.
const actions = (w: World) => w.herdrCalls.filter(call => !(call[0] === 'agent' && call[1] === 'get'))

// The herdr calls that act on a sub: prompting its agent or closing its pane.
function actedOn(w: World, name: string): string[][] {
  const { pane } = sub(w, name)
  return actions(w).filter(call => call.includes(name) || call.includes(pane))
}

function closedLine(w: World, name: string): string {
  return `CLOSED ${name} — exited, pane ${sub(w, name).pane} closed`
}

describe('a delivery reaching the session (session.receive)', () => {
  test('a peer message from a sub’s messaging socket: the sub counts as reported at the next /sub:prune, and the delivery reaches the model unchanged', async ($, on) => {
    const w = world(on, [{ name: 'sub-1', status: 'idle' }])
    const message = peerMessage(sub(w, 'sub-1').pid, 'sub-1 nick')
    // The session keeps what the module records, where a reload finds it.
    const recorded: unknown[] = []
    on('state.set', (_, e, next) => {
      if (e.plugin === 'sub' && e.key === 'reported') recorded.push(e.value)
      return next(e)
    })

    expect(await $.session.receive(message)).toEqual({ text: message.text })
    expect(recorded.at(-1)).toContain(`uds:${messagingSocketPath(sub(w, 'sub-1').pid)}`)

    const answer = await prune($)
    expect(lines(answer)).toContain(closedLine(w, 'sub-1'))
  })

  test('two reports that arrive together: both subs count as reported', async ($, on) => {
    const w = world(on, [
      { name: 'sub-1', status: 'idle' },
      { name: 'sub-2', status: 'idle' },
    ])

    await Promise.all([reported($, w, 'sub-1'), reported($, w, 'sub-2')])

    const answer = await prune($)
    expect(lines(answer)).toContain(closedLine(w, 'sub-1'))
    expect(lines(answer)).toContain(closedLine(w, 'sub-2'))
  })

  test('the sub’s nickname changed since it reported: it still counts as reported', async ($, on) => {
    const w = world(on, [{ name: 'sub-1', status: 'idle', nickname: 'renamed since' }])

    await $.session.receive(peerMessage(sub(w, 'sub-1').pid, 'sub-1 nick'))

    expect(lines(await prune($))).toContain(closedLine(w, 'sub-1'))
  })

  test('a report received before the module was loaded again in the same session: it still counts as reported', async ($, on) => {
    const w = world(on, [{ name: 'sub-1', status: 'idle' }])
    // What the module loaded before the reload recorded, kept by the session.
    on('state.get', (_, e, next) =>
      e.key === 'reported'
        ? { value: { value: [`uds:${messagingSocketPath(sub(w, 'sub-1').pid)}`], version: 1 } }
        : next(e),
    )

    expect(lines(await prune($))).toContain(closedLine(w, 'sub-1'))
  })

  describe('a report received before the module was loaded again', () => {
    test('the record is kept with the conversation, so a resume brings it back', async ($, on) => {
      const w = world(on, [{ name: 'sub-1', status: 'idle' }])
      const writes: { value: unknown; lasts?: string }[] = []
      on('state.set', (_, e, next) => {
        if (e.plugin === 'sub' && e.key === 'reported') writes.push({ value: e.value, lasts: e.lasts })
        return next(e)
      })

      await reported($, w, 'sub-1')

      expect(writes.at(-1)?.value).toContain(`uds:${messagingSocketPath(sub(w, 'sub-1').pid)}`)
      expect(writes.at(-1)?.lasts).toBe('transcript')
    })
  })

  test('a report another session received: the sub has not reported to this session', async ($, on) => {
    const address = `uds:${messagingSocketPath(5001)}`
    // Another session of this plugin recorded the sub's report in the shared store.
    const w = world(on, [{ name: 'sub-1', status: 'idle' }], {}, { reported: [address], 'reported:other-session': [address] })

    const answer = await prune($)

    expect(sub(w, 'sub-1').pid).toBe(5001)
    expect(lines(answer)).toContain('SKIPPED sub-1 — has not reported yet')
    expect(actedOn(w, 'sub-1')).toEqual([])
    expect(hasBriefing(w, 'sub-1')).toBe(true)
  })

  test('any other delivery: records nothing, and reaches the model unchanged', async ($, on) => {
    const w = world(on, [{ name: 'sub-1', status: 'idle' }])
    const delivery = { ...peerMessage(sub(w, 'sub-1').pid, 'sub-1 nick'), origin: { kind: 'task-notification' as const } }

    expect(await $.session.receive(delivery)).toEqual({ text: delivery.text })

    expect(lines(await prune($))).toContain('SKIPPED sub-1 — has not reported yet')
    expect(actedOn(w, 'sub-1')).toEqual([])
  })
})

describe('/sub:prune, no argument', () => {
  test('answers without a model turn: display-only text, the command’s body is not expanded', async ($, on) => {
    const w = world(on, [{ name: 'sub-1', status: 'working' }])

    const answer = await prune($)

    expect(answer.isTextDisplayOnly).toBe(true)
    expect(answer.text).toBeTruthy()
    expect(w.expansions).toEqual([])
  })

  describe('a sub that reported and is idle', () => {
    test('/exit is sent to it first, then its pane is closed and its briefing removed', async ($, on) => {
      const w = world(on, [{ name: 'sub-1', status: 'idle' }])
      await reported($, w, 'sub-1')

      const answer = await prune($)

      const acts = actedOn(w, 'sub-1')
      expect(acts).toHaveLength(2)
      expect(acts[0]?.slice(0, 2)).toEqual(['agent', 'prompt'])
      expect(acts[0]).toContain('/exit')
      expect(acts[1]).toEqual(['pane', 'close', 'w1:p11'])
      expect(hasBriefing(w, 'sub-1')).toBe(false)
      expect(lines(answer)).toContain('CLOSED sub-1 — exited, pane w1:p11 closed')
    })

    test('herdr refuses to close the pane: the briefing stays, the sub is not reported as CLOSED, and the failure is shown', async ($, on) => {
      const w = world(on, [{ name: 'sub-1', status: 'idle', paneCloseFails: true }])
      await reported($, w, 'sub-1')

      const answer = await prune($)

      expect(actions(w)).toContainEqual(['pane', 'close', 'w1:p11'])
      expect(hasBriefing(w, 'sub-1')).toBe(true)
      expect(answer.text ?? '').not.toMatch(/^CLOSED sub-1/m)
      expect(answer.text ?? '').toContain('herdr')
      expect(answer.isTextDisplayOnly).toBe(true)
      expect(w.expansions).toEqual([])
    })

    test('the /exit prompt answers as herdr does for a clean exit, even with an agent still shown in the pane right after: the exit is confirmed', async ($, on) => {
      const w = world(on, [{ name: 'sub-1', status: 'idle', isStillShown: true }])
      await reported($, w, 'sub-1')

      const answer = await prune($)

      expect(actions(w)).toContainEqual(['pane', 'close', 'w1:p11'])
      expect(hasBriefing(w, 'sub-1')).toBe(false)
      expect(lines(answer)).toContain('CLOSED sub-1 — exited, pane w1:p11 closed')
    })

    test('the /exit prompt fails any other way: the pane is still closed and the briefing removed, and its line says the exit was never confirmed', async ($, on) => {
      const w = world(on, [{ name: 'sub-1', status: 'idle', exit: 'times-out' }])
      await reported($, w, 'sub-1')

      const answer = await prune($)

      expect(actions(w)).toContainEqual(['pane', 'close', 'w1:p11'])
      expect(hasBriefing(w, 'sub-1')).toBe(false)
      const line = lines(answer).find(l => l.startsWith('CLOSED sub-1 '))
      expect(line).toContain('pane w1:p11 closed')
      expect(line).toContain('never confirmed the exit')
    })
  })

  test('a sub that reported and is done: closed like an idle one', async ($, on) => {
    const w = world(on, [{ name: 'sub-1', status: 'done' }])
    await reported($, w, 'sub-1')

    const answer = await prune($)

    const acts = actedOn(w, 'sub-1')
    expect(acts[0]).toContain('/exit')
    expect(acts.at(-1)).toEqual(['pane', 'close', 'w1:p11'])
    expect(hasBriefing(w, 'sub-1')).toBe(false)
    expect(lines(answer)).toContain('CLOSED sub-1 — exited, pane w1:p11 closed')
  })

  test('a sub whose agent herdr no longer knows: its briefing is removed, no herdr call touches a pane', async ($, on) => {
    const w = world(on, [{ name: 'sub-1' }])

    const answer = await prune($)

    expect(hasBriefing(w, 'sub-1')).toBe(false)
    expect(actions(w)).toEqual([])
    expect(lines(answer)).toContain('CLEARED sub-1')
  })

  test('herdr fails to answer about a sub: the sub is not cleared, its briefing stays, and the failure is shown', async ($, on) => {
    const w = world(on, [{ name: 'sub-1', herdrFails: true }])

    const answer = await prune($)

    expect(answer.text ?? '').not.toContain('CLEARED sub-1')
    expect(answer.text ?? '').toContain('herdr')
    expect(answer.isTextDisplayOnly).toBe(true)
    expect(w.expansions).toEqual([])
    expect(hasBriefing(w, 'sub-1')).toBe(true)
    expect(actions(w)).toEqual([])
  })

  describe('a sub that has not reported', () => {
    test('left alone', async ($, on) => {
      const w = world(on, [{ name: 'sub-1', status: 'idle' }])

      const answer = await prune($)

      expect(actedOn(w, 'sub-1')).toEqual([])
      expect(hasBriefing(w, 'sub-1')).toBe(true)
      expect(lines(answer)).toContain('SKIPPED sub-1 — has not reported yet')
    })

    test('a live sub whose session cannot be resolved yet: counts as not reported, and the other subs are still pruned', async ($, on) => {
      const w = world(on, [
        { name: 'sub-1', status: 'blocked', hasNoRegistry: true },
        { name: 'sub-2', status: 'idle' },
        { name: 'sub-3', status: 'blocked', hasNoSession: true },
      ])
      await reported($, w, 'sub-2')
      await reported($, w, 'sub-3')

      const answer = await prune($)

      for (const name of ['sub-1', 'sub-3']) {
        expect(actedOn(w, name)).toEqual([])
        expect(hasBriefing(w, name)).toBe(true)
        expect(lines(answer)).toContain(`SKIPPED ${name} — has not reported yet`)
      }
      expect(lines(answer)).toContain(closedLine(w, 'sub-2'))
    })
  })

  test('a sub that reported and is not idle: left alone', async ($, on) => {
    const w = world(on, [{ name: 'sub-1', status: 'blocked' }])
    await reported($, w, 'sub-1')

    const answer = await prune($)

    expect(actedOn(w, 'sub-1')).toEqual([])
    expect(hasBriefing(w, 'sub-1')).toBe(true)
    expect(lines(answer)).toContain('SKIPPED sub-1 — blocked, so it has been given something since it reported')
  })

  test('another session’s sub: left alone, and not listed', async ($, on) => {
    const w = world(on, [
      { name: 'sub-1', status: 'idle', parent: 'someone-else' },
      { name: 'sub-2' },
    ])
    await reported($, w, 'sub-1')

    const answer = await prune($)

    expect(lines(answer)).toContain('CLEARED sub-2')
    expect(actedOn(w, 'sub-1')).toEqual([])
    expect(hasBriefing(w, 'sub-1')).toBe(true)
    expect(answer.text).not.toContain('sub-1')
  })

  test('at least one sub closed or cleared: the text ends with the number of subs closed and the number left alone', async ($, on) => {
    const w = world(on, [
      { name: 'sub-1', status: 'idle' },
      { name: 'sub-2' },
      { name: 'sub-3', status: 'working' },
    ])
    await reported($, w, 'sub-1')

    expect(lastLine(await prune($))).toBe('2 closed, 1 left alone')
  })

  test('the model is told, in context, which subs were closed', async ($, on) => {
    const w = world(on, [
      { name: 'sub-1', status: 'idle' },
      { name: 'sub-2' },
      { name: 'sub-3', status: 'working' },
    ])
    await reported($, w, 'sub-1')

    const context = (await prune($)).context?.join('\n') ?? ''

    expect(context).toContain('sub-1')
    expect(context).toContain('sub-2')
    expect(context).not.toContain('sub-3')
  })

  test('no sub is closed or cleared: each sub of this session still gets its SKIPPED line, then a last line says there is nothing to prune', async ($, on) => {
    const w = world(on, [
      { name: 'sub-1', status: 'idle' },
      { name: 'sub-2', status: 'working' },
    ])
    await reported($, w, 'sub-2')

    const answer = await prune($)

    expect(lines(answer)).toContain('SKIPPED sub-1 — has not reported yet')
    expect(lines(answer)).toContain('SKIPPED sub-2 — working, so it has been given something since it reported')
    expect(lastLine(answer)).toMatch(/nothing to prune/i)
    expect(answer.text).not.toMatch(/\d+ closed, \d+ left alone/)
    expect(actions(w)).toEqual([])
  })

  test('this session started no sub: says so, closes nothing', async ($, on) => {
    const w = world(on, [{ name: 'sub-1', status: 'idle', parent: 'someone-else' }])
    await reported($, w, 'sub-1')

    const answer = await prune($)

    expect(answer.text).toMatch(/no sub/i)
    expect(actions(w)).toEqual([])
    expect(hasBriefing(w, 'sub-1')).toBe(true)
  })
})

describe('/sub:prune, a briefing that names the parent’s session id', () => {
  test('this session was renamed since the spawn: the briefing’s old nickname is no matter, the sub is this session’s and is closed', async ($, on) => {
    const w = world(on, [{ name: 'sub-1', status: 'idle', parent: 'name-before-rename', parentId: 'test-session' }])
    await reported($, w, 'sub-1')

    const answer = await prune($)

    expect(lines(answer)).toContain(closedLine(w, 'sub-1'))
    expect(hasBriefing(w, 'sub-1')).toBe(false)
  })

  test('this session’s nickname cannot be resolved: the id alone makes the sub this session’s, and it is closed', async ($, on) => {
    const w = world(on, [{ name: 'sub-1', status: 'idle', parentId: 'test-session' }])
    w.files.delete('/cfg/sessions/4242.json')
    await reported($, w, 'sub-1')

    const answer = await prune($)

    expect(lines(answer)).toContain(closedLine(w, 'sub-1'))
  })

  for (const [label, parentId] of [['empty', ''], ['still the template’s placeholder', '{{PARENT_ID}}']] as const) {
    test(`the id is ${label}: the briefing’s nickname decides, so a sub briefed with this session’s nickname is closed`, async ($, on) => {
      const w = world(on, [{ name: 'sub-1', status: 'idle', parentId }])
      await reported($, w, 'sub-1')

      const answer = await prune($)

      expect(lines(answer)).toContain(closedLine(w, 'sub-1'))
    })
  }

  test('another session’s id beside this session’s nickname: the sub is not this session’s, left alone', async ($, on) => {
    const w = world(on, [{ name: 'sub-1', status: 'idle', parent: 'test-parent', parentId: 'other-session' }])
    await reported($, w, 'sub-1')

    const answer = await prune($)

    expect(answer.text).toMatch(/no sub/i)
    expect(actions(w)).toEqual([])
    expect(hasBriefing(w, 'sub-1')).toBe(true)
  })
})

describe('/sub:prune, a sub of this session whose agent herdr does not know', () => {
  test('its briefing is younger than 2 minutes, named or not, with --force too: its line is SKIPPED <name> saying it is still starting, its briefing stays, it is not counted as closed', async ($, on) => {
    const w = world(on, [
      { name: 'sub-1', briefingAgeMs: 2 * MINUTE - 1 },
      { name: 'sub-2', briefingAgeMs: 0 },
      { name: 'sub-3', briefingAgeMs: MINUTE },
    ])

    const unnamed = await prune($)
    const named = await prune($, 'sub-2')
    const forced = await prune($, '--force sub-3')

    for (const [answer, names] of [
      [unnamed, ['sub-1', 'sub-2', 'sub-3']],
      [named, ['sub-2']],
      [forced, ['sub-3']],
    ] as const) {
      for (const name of names) {
        const line = lines(answer).find(l => l.startsWith(`SKIPPED ${name} `))
        expect(line).toMatch(/still starting/)
      }
      expect(answer.text).not.toMatch(/CLEARED|CLOSED/)
      expect(lastLine(answer)).toMatch(/nothing to prune/i)
      expect(answer.context).toBeUndefined()
    }
    for (const name of ['sub-1', 'sub-2', 'sub-3']) expect(hasBriefing(w, name)).toBe(true)
    expect(actions(w)).toEqual([])
  })

  test('its briefing is 2 minutes old or older: cleared as before', async ($, on) => {
    const w = world(on, [{ name: 'sub-1', briefingAgeMs: 2 * MINUTE }])

    const answer = await prune($)

    expect(lines(answer)).toContain('CLEARED sub-1')
    expect(hasBriefing(w, 'sub-1')).toBe(false)
    expect(lastLine(answer)).toBe('1 closed, 0 left alone')
  })
})

describe('/sub:prune <name>…', () => {
  test('a named sub that reported and is idle: closed; the subs not named are left alone, even those that reported, and get no line and no count', async ($, on) => {
    const w = world(on, [
      { name: 'sub-1', status: 'idle' },
      { name: 'sub-2', status: 'idle' },
    ])
    await reported($, w, 'sub-1')
    await reported($, w, 'sub-2')

    const answer = await prune($, 'sub-1')

    expect(lines(answer)).toContain(closedLine(w, 'sub-1'))
    expect(hasBriefing(w, 'sub-1')).toBe(false)
    expect(actedOn(w, 'sub-2')).toEqual([])
    expect(hasBriefing(w, 'sub-2')).toBe(true)
    expect(answer.text).not.toContain('sub-2')
    expect(lastLine(answer)).toBe('1 closed, 0 left alone')
  })

  test('a named sub whose agent herdr no longer knows: cleared, with or without --force', async ($, on) => {
    const w = world(on, [{ name: 'sub-1' }, { name: 'sub-2' }])

    const plain = await prune($, 'sub-1')
    const forced = await prune($, '--force sub-2')

    expect(hasBriefing(w, 'sub-1')).toBe(false)
    expect(hasBriefing(w, 'sub-2')).toBe(false)
    expect(actions(w)).toEqual([])
    expect(lines(plain)).toContain('CLEARED sub-1')
    expect(lines(forced)).toContain('CLEARED sub-2')
  })

  test('a named sub that has not reported: left alone', async ($, on) => {
    const w = world(on, [{ name: 'sub-1', status: 'idle' }])

    const answer = await prune($, 'sub-1')

    expect(actedOn(w, 'sub-1')).toEqual([])
    expect(hasBriefing(w, 'sub-1')).toBe(true)
    expect(lines(answer)).toContain('SKIPPED sub-1 — has not reported yet')
  })

  test('a named sub that reported and is not idle: left alone', async ($, on) => {
    const w = world(on, [{ name: 'sub-1', status: 'working' }])
    await reported($, w, 'sub-1')

    const answer = await prune($, 'sub-1')

    expect(actedOn(w, 'sub-1')).toEqual([])
    expect(hasBriefing(w, 'sub-1')).toBe(true)
    expect(lines(answer)).toContain('SKIPPED sub-1 — working, so it has been given something since it reported')
  })

  test('a name that is not a sub of this session: its line says so, with or without --force', async ($, on) => {
    const w = world(on, [{ name: 'sub-1', status: 'idle', parent: 'someone-else' }])
    await reported($, w, 'sub-1')

    const anotherParents = await prune($, '--force sub-1')
    const noBriefing = await prune($, 'sub-9')

    expect(actedOn(w, 'sub-1')).toEqual([])
    expect(hasBriefing(w, 'sub-1')).toBe(true)
    expect(lines(anotherParents)).toContain('SKIPPED sub-1 — not a sub of this session')
    expect(lines(noBriefing)).toContain('SKIPPED sub-9 — not a sub of this session')
    expect(noBriefing.text).not.toMatch(/[1-9]\d* closed/)
    expect(actions(w)).toEqual([])
  })

  describe('with --force', () => {
    test('a named sub that has not reported: closed', async ($, on) => {
      const w = world(on, [{ name: 'sub-1', status: 'idle' }])

      const answer = await prune($, '--force sub-1')

      expect(actions(w)).toContainEqual(['pane', 'close', 'w1:p11'])
      expect(hasBriefing(w, 'sub-1')).toBe(false)
      expect(lines(answer)).toContain(closedLine(w, 'sub-1'))
    })

    test('a named sub that is working: closed', async ($, on) => {
      const w = world(on, [{ name: 'sub-1', status: 'working' }])
      await reported($, w, 'sub-1')

      const answer = await prune($, 'sub-1 --force')

      expect(actions(w)).toContainEqual(['pane', 'close', 'w1:p11'])
      expect(hasBriefing(w, 'sub-1')).toBe(false)
      expect(lines(answer)).toContain(closedLine(w, 'sub-1'))
    })
  })
})

test('/sub:prune with invalid arguments: refused with a message, closes nothing', async ($, on) => {
  const w = world(on, [{ name: 'sub-1', status: 'idle' }])
  await reported($, w, 'sub-1')

  for (const args of ['--force', '--dry-run']) {
    const answer = await prune($, args)

    expect(answer.isTextDisplayOnly).toBe(true)
    expect(answer.text).toBeTruthy()
    expect(answer.text).not.toContain('CLOSED')
  }
  expect(actions(w)).toEqual([])
  expect(hasBriefing(w, 'sub-1')).toBe(true)
})

test('/sub:prune outside Herdr: refused with a message, no herdr call', async ($, on) => {
  const w = world(on, [{ name: 'sub-1', status: 'idle' }], { HERDR_ENV: '0' })
  await reported($, w, 'sub-1')

  const answer = await prune($)

  expect(answer.text).toContain('not running inside Herdr')
  expect(w.herdrCalls).toEqual([])
  expect(hasBriefing(w, 'sub-1')).toBe(true)
})
