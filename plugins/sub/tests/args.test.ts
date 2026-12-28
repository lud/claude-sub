import { describe, expect, test } from 'claude-code/testing'

import { parseSpawnArgs, splitModel, validSubName } from '../hooks/args'
import { briefingBody, renderBriefing } from '../hooks/briefing'

function spawned(args: string) {
  const parsed = parseSpawnArgs(args)
  if (parsed.kind !== 'spawn') throw new Error(`refused: ${parsed.text}`)

  return parsed.request
}

function refused(args: string) {
  const parsed = parseSpawnArgs(args)
  if (parsed.kind !== 'refuse') throw new Error(`spawned: ${JSON.stringify(parsed.request)}`)

  return parsed.text
}

describe('/sub:spawn arguments', () => {
  test('leading flags are parsed off and the task is kept verbatim', () => {
    expect(spawned('--model sonnet:high --name sub-x do `this` & "that"')).toEqual({
      model: 'sonnet:high',
      name: 'sub-x',
      command: undefined,
      task: 'do `this` & "that"',
    })
  })

  test('flags in the middle of the task stay part of it', () => {
    expect(spawned('run it --name later').task).toBe('run it --name later')
  })

  test('an empty task is refused with the usage', () => {
    expect(refused('')).toContain('Nothing to delegate')
    expect(refused('   ')).toContain('--/<name>')
  })

  test('--brief points at /sub:delegate and starts nothing', () => {
    const text = refused('--brief tidy the parser module')
    expect(text).toContain('/sub:delegate tidy the parser module')
    expect(text).toContain('Nothing was started')
  })

  test('a leading --/ becomes the slash command', () => {
    expect(spawned('--name sub-skill --/pm-hello now')).toMatchObject({ name: 'sub-skill', command: '/pm-hello now', task: '' })
  })

  test('a bare --/ is nothing to delegate', () => {
    expect(refused('--/')).toContain('Nothing to delegate')
  })

  test('a --/ past the start is left alone', () => {
    expect(spawned('run it --/later')).toMatchObject({ command: undefined, task: 'run it --/later' })
  })

  test('a --model after --/ is refused with the flag moved to the front', () => {
    const text = refused('--/implement-tests --model sonnet')
    expect(text).toContain('--model comes after --/implement-tests')
    expect(text).toContain('/sub:spawn --model sonnet --/implement-tests')
    expect(text).toContain('Nothing was started')
  })

  test('a --name after --/ is refused, arguments kept', () => {
    expect(refused('--/implement-tests the parser --name sub-t')).toContain(
      '/sub:spawn --name sub-t --/implement-tests the parser',
    )
  })

  test('flags before --/ still apply', () => {
    expect(spawned('--model sonnet --name sub-ok --/implement-tests')).toMatchObject({
      model: 'sonnet',
      name: 'sub-ok',
      command: '/implement-tests',
    })
  })
})

describe('model and effort', () => {
  test('a level suffix sets the effort', () => {
    expect(splitModel('sonnet:high')).toEqual({ model: 'sonnet', effort: 'high' })
  })

  test('a bare suffix keeps the inherited model', () => {
    expect(splitModel(':max')).toEqual({ model: undefined, effort: 'max' })
  })

  test('a non-level suffix stays part of the id', () => {
    expect(splitModel('bedrock-v1:0')).toEqual({ model: 'bedrock-v1:0' })
  })

  test('a level-named model is not split', () => {
    expect(splitModel('high')).toEqual({ model: 'high' })
  })
})

describe('sub names', () => {
  for (const name of ['sub-1', 'sub_ok', 'a', 'good-name']) {
    test(`accepts ${name}`, () => expect(validSubName(name)).toBe(true))
  }
  for (const name of ['sub.foo', 'a b', 'a/../escape', 'Sub', '1sub', 'a'.repeat(33), '']) {
    test(`rejects ${JSON.stringify(name)}`, () => expect(validSubName(name)).toBe(false))
  }
})

describe('briefing', () => {
  const template = 'Parent: {{PARENT}} ({{PARENT_ID}})\nCwd: {{CWD}}\nName: {{SUB_NAME}} at {{BRIEFING_PATH}}\n\n## Task\n\n{{BODY}}\n'
  const fields = { parent: 'p-1', parentId: 'sess-1', cwd: '/tmp/a&b\\c $&', name: 'sub-x', briefingPath: '/t/sub-x.md' }

  test('placeholders are replaced literally', () => {
    const text = renderBriefing(template, { ...fields, body: 'task' })
    expect(text).toContain('Cwd: /tmp/a&b\\c $&')
    expect(text).toContain('Parent: p-1 (sess-1)')
    expect(text).toContain('Name: sub-x at /t/sub-x.md')
    expect(text).not.toContain('{{')
  })

  test('body metacharacters survive', () => {
    const body = 'task with & and \\ and "quotes" and `backticks` and $(date)\nsecond line'
    expect(renderBriefing(template, { ...fields, body })).toContain(`## Task\n\n${body}\n`)
  })

  test('a command is announced ahead of the task, or alone', () => {
    expect(briefingBody('ctx', '/pm-hello now')).toBe(
      'Your first message runs the slash command `/pm-hello now`. Its instructions are the task.\n\nctx',
    )
    expect(briefingBody('  ', '/pm-hello')).toBe(
      'Your first message runs the slash command `/pm-hello`. Its instructions are the task.',
    )
  })
})
