export type SpawnRequest = {
  name?: string
  model?: string
  command?: string
  task: string
}

export type ParsedSpawn =
  | { kind: 'spawn'; request: SpawnRequest }
  | { kind: 'refuse'; text: string }

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']

const USAGE = `Nothing to delegate.

  /sub:spawn [--model <id>[:<effort>]] [--name <id>] <task>

The task text becomes the sub's briefing verbatim, and that is all the sub knows.
When the task leans on this conversation, use /sub:delegate instead.

To have the sub run a skill or command, write it as --/<name>: Claude Code
removes a /<name> placed right after /sub:spawn before it reaches the sub.

  /sub:spawn [--model <id>[:<effort>]] [--name <id>] --/<name> [arguments]`

// Only the leading flags are parsed off, so the task text that becomes the
// briefing survives verbatim, quoting and punctuation included.
export function parseSpawnArgs(args: string): ParsedSpawn {
  let rest = args
  let brief = false
  let name: string | undefined
  let model: string | undefined

  for (;;) {
    if (rest === '--brief') {
      brief = true
      rest = ''
      break
    }
    if (rest.startsWith('--brief ')) {
      brief = true
      rest = rest.slice('--brief '.length)
      continue
    }
    const flag = /^--(model|name) /.exec(rest)
    if (!flag) break
    rest = rest.slice(flag[0].length)
    const value = rest.split(' ', 1)[0] ?? ''
    rest = rest.slice(value.length).replace(/^ /, '')
    if (flag[1] === 'model') model = value
    else name = value
  }

  let task = rest
  let command: string | undefined
  // The prompt drops a known slash command placed right after /sub:spawn, so a
  // sub that should run one is asked for as `--/name`.
  if (task.startsWith('--/')) {
    if (/^--\/\S/.test(task)) command = `/${task.slice('--/'.length)}`
    task = ''
  }

  if (command) {
    const misplaced = misplacedFlags(command)
    if (misplaced) return { kind: 'refuse', text: misplaced }
  }

  if (brief) {
    return {
      kind: 'refuse',
      text: `--brief is now /sub:delegate.

  /sub:delegate ${task || '<task>'}

Nothing was started. /sub:delegate spends one turn writing this conversation's
context into the briefing itself, so the sub reads it up front and still has it
after a compaction.`,
    }
  }

  if (!task.trim() && !command) return { kind: 'refuse', text: USAGE }

  return { kind: 'spawn', request: { name, model, command, task } }
}

// Flag parsing stops at --/<name>, so a --model or --name written after it would
// reach the sub's command as an argument and the sub would start on the defaults.
function misplacedFlags(command: string): string | undefined {
  const [head = '', ...words] = command.split(/\s+/).filter(Boolean)
  const flags: string[] = []
  const kept: string[] = []
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? ''
    if (word === '--model' || word === '--name') {
      flags.push(word, words[i + 1] ?? '<value>')
      i++
    } else {
      kept.push(word)
    }
  }
  if (flags.length === 0) return undefined

  const fixed = ['/sub:spawn', ...flags, `--${head}`, ...kept].join(' ')
  return `${flags[0]} comes after --${head}, so it would reach ${head} as an
argument and the sub would start without it. Flags go before --/<name>:

  ${fixed}

Nothing was started.`
}

// `sonnet:high` also sets the effort, and `:high` keeps the inherited model. Only
// a known level splits, since Bedrock ids end in a `:0` of their own.
export function splitModel(spec: string | undefined): { model?: string; effort?: string } {
  if (!spec) return {}
  const colon = spec.lastIndexOf(':')
  const level = spec.slice(colon + 1)
  if (colon < 0 || !EFFORT_LEVELS.includes(level)) return { model: spec }

  return { model: spec.slice(0, colon) || undefined, effort: level }
}

// A loose check here reaches the filesystem as a briefing path and herdr as a
// pane, so anything with a dot, a slash or a space is refused before either.
export function validSubName(name: string): boolean {
  return /^[a-z][a-z0-9_-]{0,31}$/.test(name)
}
