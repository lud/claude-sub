import type { CommandRunResult, EngineInterface } from 'claude-code'

import { briefingField, briefingParentId } from './briefing'
import { HerdrFailed, agentGet, herdr, type HerdrAgent } from './herdr'
import { reportedAddresses } from './reports'
import { myNickname, readRegistries, tasksDir } from './session'

type Sub = { name: string; agent?: HerdrAgent; hasReported: boolean; briefingMtimeMs: number }
type Outcome = { name: string; line: string; isClosed: boolean }

const STARTING_MS = 2 * 60_000

const refuse = (text: string): CommandRunResult => ({ text, isTextDisplayOnly: true })

export async function pruneCommand($: EngineInterface, args: string): Promise<CommandRunResult> {
  try {
    return await prune($, args)
  } catch (error) {
    if (!(error instanceof HerdrFailed)) throw error
    return refuse(error.message)
  }
}

async function prune($: EngineInterface, args: string): Promise<CommandRunResult> {
  const words = args.split(/\s+/).filter(Boolean)
  const unknown = words.find(word => word.startsWith('-') && word !== '--force')
  if (unknown) return refuse(`unknown argument: ${unknown}`)
  const isForced = words.includes('--force')
  const named = words.filter(word => word !== '--force')
  if (isForced && named.length === 0) return refuse('--force needs the names of the subs to close')
  if ((await $.env.get('HERDR_ENV')) !== '1') return refuse('not running inside Herdr (HERDR_ENV != 1)')

  const dir = await tasksDir($)
  const subs = await subsOfThisSession($, dir, named)
  if (named.length === 0 && subs.length === 0) return refuse('No sub was started by this session.')

  const names = named.length > 0 ? named : subs.map(sub => sub.name)
  const outcomes: Outcome[] = []
  for (const name of names) {
    const sub = subs.find(candidate => candidate.name === name)
    outcomes.push(sub ? await pruneSub($, dir, sub, isForced) : { name, line: `SKIPPED ${name} — not a sub of this session`, isClosed: false })
  }

  const closed = outcomes.filter(outcome => outcome.isClosed)
  const summary = closed.length > 0 ? `${closed.length} closed, ${outcomes.length - closed.length} left alone` : 'Nothing to prune.'
  const result: CommandRunResult = {
    text: [...outcomes.map(outcome => outcome.line), '', summary].join('\n'),
    isTextDisplayOnly: true,
  }
  if (closed.length === 0) return result

  const closedNames = closed.map(outcome => outcome.name).join(', ')
  return { ...result, context: [`The user pruned these subs: ${closedNames}. They are closed: do not address them again.`] }
}

// With names, only those are looked up: herdr failing about another sub is no
// reason to abort.
async function subsOfThisSession($: EngineInterface, dir: string, only: string[]): Promise<Sub[]> {
  const myId = await $.session.id()
  const me = await myNickname($)
  const reported = await reportedAddresses($)
  const registries = await readRegistries($)

  const subs: Sub[] = []
  for (const entry of await $.fs.list(dir)) {
    if (!entry.name.endsWith('.md')) continue
    if (only.length > 0 && !only.includes(entry.name.slice(0, -'.md'.length))) continue
    if (!isBriefedBy(await $.fs.read(`${dir}/${entry.name}`), myId, me)) continue

    const name = entry.name.slice(0, -'.md'.length)
    const agent = await agentGet($, name)
    const socket = registries.find(registry => registry.sessionId === agent?.agent_session?.value)?.messagingSocketPath
    subs.push({ name, agent, hasReported: socket !== undefined && reported.includes(`uds:${socket}`), briefingMtimeMs: entry.mtimeMs })
  }

  return subs
}

// Matched on the session id, which a /rename keeps. A briefing with no id has
// only the nickname to go by.
function isBriefedBy(briefing: string, sessionId: string, nickname: string | undefined): boolean {
  const id = briefingParentId(briefing)
  if (id) return id === sessionId

  return nickname !== undefined && briefingField(briefing, 'Parent session nickname') === nickname
}

async function pruneSub($: EngineInterface, dir: string, sub: Sub, isForced: boolean): Promise<Outcome> {
  const { name, agent } = sub
  const briefing = `${dir}/${name}.md`
  if (!agent) {
    if ((await $.clock.now()) - sub.briefingMtimeMs < STARTING_MS) return { name, line: `SKIPPED ${name} — still starting`, isClosed: false }
    await $.fs.remove(briefing)
    return { name, line: `CLEARED ${name}`, isClosed: true }
  }

  if (!sub.hasReported && !isForced) return { name, line: `SKIPPED ${name} — has not reported yet`, isClosed: false }
  if (agent.agent_status !== 'idle' && agent.agent_status !== 'done' && !isForced) {
    return { name, line: `SKIPPED ${name} — ${agent.agent_status}, so it has been given something since it reported`, isClosed: false }
  }

  // /exit first, so the session writes its own ending rather than being hung up on.
  const pane = agent.pane_id
  if (!pane) throw new HerdrFailed(`herdr gave no pane for ${name}`)
  const isExited = await exit($, name)
  const closing = await herdr($, ['pane', 'close', pane])
  if (closing.exitCode !== 0) throw new HerdrFailed(`herdr pane close ${pane} failed: ${closing.said}`)
  await $.fs.remove(briefing)

  const line = isExited ? `CLOSED ${name} — exited, pane ${pane} closed` : `CLOSED ${name} — pane ${pane} closed, but it never confirmed the exit`
  return { name, line, isClosed: true }
}

async function exit($: EngineInterface, name: string): Promise<boolean> {
  try {
    const { exitCode, json } = await herdr($, ['agent', 'prompt', name, '/exit', '--wait', '--until', 'done', '--timeout', '15000'], 20_000)
    // A session that exited cleanly is no longer running when the wait ends.
    return exitCode === 0 || json?.error?.code === 'agent_not_running'
  } catch (error) {
    if (error instanceof HerdrFailed) return false
    throw error
  }
}
