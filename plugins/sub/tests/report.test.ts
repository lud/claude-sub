import type { On, PromptComposeSection } from 'claude-code'
import { type Engine, describe, expect, mock, test } from 'claude-code/testing'

type World = { expansions: string[] }

function briefing(parent: string, task: string, parentId?: string): string {
  const idLine = parentId ? `Parent session id: ${parentId}\n` : ''
  return `# Briefing for sub-4

Parent session nickname: ${parent}
${idLine}Working directory: /work
Your briefing file: /cfg/sub-tasks/sub-4.md

## Protocol

- Report when done.

## Task

${task}
`
}

// A sub's pane: the environment the parent passed it, and the briefings on disk.
function world(on: On, env: Record<string, string>, files: Record<string, string>): World {
  const expansions: string[] = []

  mock.env(on, { HERDR_ENV: '1', CLAUDE_CONFIG_DIR: '/cfg', HOME: '/home/u', ...env })
  on('process.hookEnv', () => ({ value: { CLAUDE_PID: '5001' } }))
  on('fs.exists', (_, e) => ({ value: e.path in files }))
  on('fs.list', (_, e) => ({
    value: Object.keys(files)
      .filter(path => path.startsWith(`${e.path}/`) && !path.slice(e.path.length + 1).includes('/'))
      .map(path => ({ name: path.slice(e.path.length + 1), kind: 'file' as const, size: 1, mtimeMs: 0, isLink: false })),
  }))
  on('fs.read', (_, e) => {
    const text = files[e.path]
    return text === undefined ? { deny: `ENOENT ${e.path}` } : { value: text }
  })
  on('command.run', (_, e) => {
    expansions.push(e.command)
    return { text: `the body of /${e.command}` }
  })

  return { expansions }
}

function report($: Engine) {
  return $.command.run({
    command: 'sub:report',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  })
}

describe('/sub:report, in a sub', () => {
  test('SUB_PARENT set: the command expands as usual, and its context gives the parent nickname, the briefing path and the start of the briefing’s task', async ($, on) => {
    const w = world(
      on,
      { SUB_PARENT: 'pm-parent', SUB_BRIEFING: '/cfg/sub-tasks/sub-4.md', SUB_NAME: 'sub-4' },
      { '/cfg/sub-tasks/sub-4.md': briefing('briefing-parent', 'Tidy the parser in src/parser.ts.') },
    )

    const answer = await report($)

    expect(w.expansions).toEqual(['sub:report'])
    expect(answer.text).toBe('the body of /sub:report')
    expect(answer.isTextDisplayOnly).toBeUndefined()
    const context = answer.context?.join('\n') ?? ''
    expect(context).toContain('pm-parent')
    expect(context).not.toContain('briefing-parent')
    expect(context).toContain('/cfg/sub-tasks/sub-4.md')
    expect(context).toContain('Tidy the parser in src/parser.ts.')
  })

  test('no SUB_PARENT, SUB_BRIEFING names a briefing: the parent is the briefing’s Parent session nickname', async ($, on) => {
    world(
      on,
      { SUB_BRIEFING: '/elsewhere/brief.md', SUB_NAME: 'sub-4' },
      {
        '/elsewhere/brief.md': briefing('briefing-parent', 'Tidy the parser.'),
        '/cfg/sub-tasks/sub-4.md': briefing('named-parent', 'Something else.'),
      },
    )

    const context = (await report($)).context?.join('\n') ?? ''

    expect(context).toContain('briefing-parent')
    expect(context).not.toContain('named-parent')
    expect(context).toContain('/elsewhere/brief.md')
  })

  test('neither, SUB_NAME set: the briefing read is <tasks dir>/<SUB_NAME>.md', async ($, on) => {
    world(on, { SUB_NAME: 'sub-4' }, { '/cfg/sub-tasks/sub-4.md': briefing('named-parent', 'Tidy the parser.') })

    const context = (await report($)).context?.join('\n') ?? ''

    expect(context).toContain('named-parent')
    expect(context).toContain('/cfg/sub-tasks/sub-4.md')
  })

  describe('the parent was renamed since the spawn: the session id finds its nickname of now in the session registry', () => {
    const renamed = { '/cfg/sessions/4242.json': JSON.stringify({ pid: 4242, sessionId: 'parent-session', name: 'renamed-parent' }) }

    test('SUB_PARENT_ID set: the context addresses the new nickname and says the parent was renamed from the old one', async ($, on) => {
      world(
        on,
        { SUB_PARENT: 'old-parent', SUB_PARENT_ID: 'parent-session', SUB_BRIEFING: '/cfg/sub-tasks/sub-4.md', SUB_NAME: 'sub-4' },
        { ...renamed, '/cfg/sub-tasks/sub-4.md': briefing('old-parent', 'Tidy the parser.', 'parent-session') },
      )

      const context = (await report($)).context?.join('\n') ?? ''

      expect(context).toContain('reports to its parent: renamed-parent')
      expect(context).toContain('renamed from old-parent')
    })

    test('SUB_PARENT_ID and the briefing’s id differ: SUB_PARENT_ID wins', async ($, on) => {
      world(
        on,
        { SUB_PARENT_ID: 'parent-session', SUB_NAME: 'sub-4' },
        {
          ...renamed,
          '/cfg/sessions/4343.json': JSON.stringify({ pid: 4343, sessionId: 'briefed-session', name: 'briefed-parent' }),
          '/cfg/sub-tasks/sub-4.md': briefing('old-parent', 'Tidy the parser.', 'briefed-session'),
        },
      )

      const context = (await report($)).context?.join('\n') ?? ''

      expect(context).toContain('reports to its parent: renamed-parent')
      expect(context).not.toContain('briefed-parent')
    })

    test('no SUB_PARENT_ID: the briefing’s Parent session id is used', async ($, on) => {
      world(on, { SUB_NAME: 'sub-4' }, { ...renamed, '/cfg/sub-tasks/sub-4.md': briefing('old-parent', 'Tidy the parser.', 'parent-session') })

      const context = (await report($)).context?.join('\n') ?? ''

      expect(context).toContain('reports to its parent: renamed-parent')
    })
  })

  test('the parent’s session id has no registry with a nickname: the briefed nickname is kept, with no rename note', async ($, on) => {
    world(on, { SUB_NAME: 'sub-4' }, { '/cfg/sub-tasks/sub-4.md': briefing('old-parent', 'Tidy the parser.', 'gone-session') })

    const context = (await report($)).context?.join('\n') ?? ''

    expect(context).toContain('reports to its parent: old-parent')
    expect(context).not.toMatch(/renamed/)
  })

  test('no parent found: the context says the parent is unknown, to ask the user, and not to pick a nickname from a listing', async ($, on) => {
    const w = world(on, {}, {})

    const answer = await report($)

    expect(w.expansions).toEqual(['sub:report'])
    const context = answer.context?.join('\n') ?? ''
    expect(context).toMatch(/unknown/i)
    expect(context).toMatch(/ask the user/i)
    expect(context).toMatch(/listing/i)
  })
})

const ENGINE_SECTIONS: PromptComposeSection[] = [
  { id: 'intro', text: 'You are Claude Code.', scope: 'shared' },
  { id: 'memory', text: 'The user’s memory.', scope: 'session' },
]

function compose($: Engine, on: On) {
  on('prompt.compose', () => ({ sections: ENGINE_SECTIONS }))
  return $.prompt.compose({
    model: 'test-model',
    promptModel: 'test-model',
    surfaces: ['terminal'],
    tools: [],
    outputStyle: null,
    traits: [],
  })
}

describe('the system prompt (prompt.compose)', () => {
  test('in a sub: a section is added that names the parent’s address, the task, and the duty to report to it; the engine’s sections are kept', async ($, on) => {
    world(
      on,
      { SUB_PARENT: 'pm-parent', SUB_BRIEFING: '/cfg/sub-tasks/sub-4.md', SUB_NAME: 'sub-4' },
      { '/cfg/sub-tasks/sub-4.md': briefing('pm-parent', 'Tidy the parser in src/parser.ts.') },
    )

    const { sections } = await compose($, on)

    expect(sections.filter(s => ENGINE_SECTIONS.some(engine => engine.id === s.id))).toEqual(ENGINE_SECTIONS)
    const added = sections.filter(s => !ENGINE_SECTIONS.some(engine => engine.id === s.id))
    expect(added).toHaveLength(1)
    expect(added[0]?.text).toContain('pm-parent')
    expect(added[0]?.text).toContain('Tidy the parser in src/parser.ts.')
    expect(added[0]?.text).toMatch(/report/i)
  })

  test('the parent was renamed since the spawn: the section addresses its nickname of now and names the old one', async ($, on) => {
    world(
      on,
      { SUB_PARENT: 'old-parent', SUB_PARENT_ID: 'parent-session', SUB_NAME: 'sub-4' },
      {
        '/cfg/sessions/4242.json': JSON.stringify({ pid: 4242, sessionId: 'parent-session', name: 'renamed-parent' }),
        '/cfg/sub-tasks/sub-4.md': briefing('old-parent', 'Tidy the parser.', 'parent-session'),
      },
    )

    const section = (await compose($, on)).sections.find(s => s.id === 'sub:protocol')

    expect(section?.text).toContain('addressed to renamed-parent')
    expect(section?.text).toContain('renamed from old-parent')
  })

  test('in a session that is not a sub: the sections are unchanged', async ($, on) => {
    world(on, {}, {})

    expect((await compose($, on)).sections).toEqual(ENGINE_SECTIONS)
  })
})
