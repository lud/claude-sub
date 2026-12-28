import type { EngineInterface } from 'claude-code'

import { type SpawnRequest, splitModel, validSubName } from './args'
import { briefingBody, renderBriefing, taskLine } from './briefing'
import { HerdrFailed, agentGet, agentRename, agentStart, notify, paneSplit } from './herdr'
import { myNickname, tasksDir } from './session'

export type Spawned = {
  name: string
  pane: string
  model: string
  effort?: string
  command?: string
  cwd: string
  briefing: string
  parent: string
  task: string
}

export class SpawnRefused extends Error {}

const PROBE_MS = 10_000

// The one place a sub is created. It returns as soon as the pane exists and the
// briefing is written; the boot is waited on by a timer, which reports a start
// that went wrong on the parent's next turn.
export async function spawnSub($: EngineInterface, request: SpawnRequest): Promise<Spawned> {
  try {
    return await spawnInHerdr($, request)
  } catch (error) {
    if (error instanceof HerdrFailed) throw new SpawnRefused(error.message)
    throw error
  }
}

async function spawnInHerdr($: EngineInterface, request: SpawnRequest): Promise<Spawned> {
  if ((await $.env.get('HERDR_ENV')) !== '1') throw new SpawnRefused('not running inside Herdr (HERDR_ENV != 1)')
  const from = await $.env.get('HERDR_PANE_ID')
  if (!from) throw new SpawnRefused('HERDR_PANE_ID is not set, so there is no pane to split')

  const { command } = request
  if (command !== undefined && !/^\/./.test(command)) throw new SpawnRefused(`the command must start with /: ${command}`)
  const body = briefingBody(request.task, command)
  if (!body.trim()) throw new SpawnRefused('empty briefing body — nothing to delegate')

  const parent = await myNickname($)
  if (!parent) throw new SpawnRefused("could not resolve this session's messaging nickname")
  const parentId = await $.session.id()

  const dir = await tasksDir($)
  const name = request.name ? await givenName($, request.name) : await nextSubName($, dir)

  const { model: askedModel, effort } = splitModel(request.model)
  const model = askedModel || (await $.session.model())

  const briefing = `${dir}/${name}.md`

  const cwd = await $.session.cwd()
  const template = await $.fs.read(`${$.plugin.root}/templates/briefing.md`)
  const text = renderBriefing(template, { parent, parentId, cwd, name, briefingPath: briefing, body })
  // Written only while absent, so two parents sharing the directory never both
  // take the same name.
  const { isSet } = await $.fs.write(briefing, text, { ifVersion: 0 })
  if (!isSet) throw new SpawnRefused(`briefing already exists: ${briefing} (pick another name)`)

  await removeOldBriefings($, dir)

  const pane = await splitForSub($, from, cwd, { name, briefing, parent, parentId })
  const spawned: Spawned = { name, pane, model, effort, command, cwd, briefing, parent, task: taskLine(body) }
  $.clock.after(0, () => {
    finishSpawn($, spawned).catch(error => $.ui.log(`sub: the wait for ${name} to start failed: ${String(error)}`))
  })

  return spawned
}

// The pane is launched by the herdr server, so nothing of this session's
// environment reaches it but what is passed here. Without CLAUDE_CONFIG_DIR the
// sub would read a different session registry than the parent wrote to.
async function splitForSub(
  $: EngineInterface,
  from: string,
  cwd: string,
  sub: { name: string; briefing: string; parent: string; parentId: string },
): Promise<string> {
  const env: Record<string, string> = {
    SUB_BRIEFING: sub.briefing,
    SUB_PARENT: sub.parent,
    SUB_PARENT_ID: sub.parentId,
    SUB_NAME: sub.name,
  }
  const configDir = await $.env.get('CLAUDE_CONFIG_DIR')
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir
  const subTasksDir = await $.env.get('SUB_TASKS_DIR')
  if (subTasksDir) env.SUB_TASKS_DIR = subTasksDir

  const { pane, said } = await paneSplit($, from, cwd, env)
  if (!pane) throw new SpawnRefused(`pane split failed: ${said}`)

  return pane
}

async function givenName($: EngineInterface, name: string): Promise<string> {
  if (!validSubName(name)) throw new SpawnRefused(`sub name must match [a-z][a-z0-9_-]{0,31}: ${name}`)
  if (await agentGet($, name)) throw new SpawnRefused(`agent name already live: ${name} (pick another name)`)

  return name
}

const COUNTER_KEY = 'subCounter'
const BRIEFING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

// The counter holds the last number drawn and only goes up, so a name is never
// drawn twice; the versioned write keeps parents spawning at once apart.
async function nextSubName($: EngineInterface, dir: string): Promise<string> {
  for (;;) {
    const held = await $.store.get(COUNTER_KEY, { isVersioned: true })
    const drawn = (Number(held.value ?? (await highestBriefingNumber($, dir)))) + 1
    const { isSet } = await $.store.set(COUNTER_KEY, drawn, { ifVersion: held.version })
    if (!isSet) continue

    const name = `sub-${drawn}`
    if (!(await agentGet($, name)) && !(await $.fs.exists(`${dir}/${name}.md`))) return name
  }
}

async function highestBriefingNumber($: EngineInterface, dir: string): Promise<number> {
  if (!(await $.fs.exists(dir))) return 0
  const numbers = (await $.fs.list(dir)).map(entry => /^sub-(\d+)\.md$/.exec(entry.name)?.[1]).filter(Boolean)

  return Math.max(0, ...numbers.map(Number))
}

async function removeOldBriefings($: EngineInterface, dir: string): Promise<void> {
  const oldest = (await $.clock.now()) - BRIEFING_MAX_AGE_MS
  for (const entry of await $.fs.list(dir)) {
    if (entry.kind !== 'file' || entry.isLink || !entry.name.endsWith('.md') || entry.mtimeMs >= oldest) continue
    try {
      await $.fs.remove(`${dir}/${entry.name}`)
    } catch {
      // a briefing that stays is no reason to stop the spawn
    }
  }
}

// `agent start` answers whether the pane reached an idle prompt. A sub starts with
// its briefing queued, so it can go straight to work and never show one: the call
// then says `agent_not_ready` about a live session, and only the pane can tell
// that apart from a session that never came up.
async function finishSpawn($: EngineInterface, sub: Spawned): Promise<void> {
  const claudeArgs = ['--model', sub.model]
  if (sub.effort) claudeArgs.push('--effort', sub.effort)
  if (sub.command) claudeArgs.push('--append-system-prompt-file', sub.briefing, sub.command)
  else claudeArgs.push(`@${sub.briefing}`)

  const started = await agentStart($, sub.name, sub.pane, claudeArgs)
  if (started.isReady) return

  let agent = await agentGet($, sub.pane)
  for (let waited = 0; !agent && waited < PROBE_MS; waited += 2000) {
    await $.clock.sleep(2000)
    agent = await agentGet($, sub.pane)
  }

  if (!agent) {
    await tellParent($, sub, failedNote(sub, started.said), {
      title: `sub: ${sub.name} failed to start`,
      body: `Pane ${sub.pane} is open but no agent ever appeared in it. Usually the folder-trust dialog for this directory.`,
    })
    return
  }

  // A start that never reported ready never registered the name, and the name is
  // what /sub:report, `herdr agent read` and the next allocation look up.
  if (agent.name !== sub.name) await agentRename($, sub.pane, sub.name)

  if (agent.agent_status === 'blocked') {
    await tellParent($, sub, blockedNote(sub), {
      title: `sub: ${sub.name} is waiting at a dialog`,
      body: `Pane ${sub.pane} is running but blocked on a prompt — folder trust, or a permission request. It starts the task once you answer.`,
    })
  }
}

// Only the user can answer a folder-trust or permission dialog, so they are told
// at once; the parent model reads the note on its next turn.
async function tellParent(
  $: EngineInterface,
  sub: Spawned,
  note: string,
  notice: { title: string; body: string },
): Promise<void> {
  await notify($, notice.title, notice.body)
  $.ui.toast(`${notice.title} (pane ${sub.pane})`)
  await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: note }] } })
}

function failedNote(sub: Spawned, said: string): string {
  return `A sub-session did not get going:

- ${sub.name} — FAILED TO START in pane ${sub.pane}
  No agent ever appeared in the pane, which is still open. Usually the folder-trust dialog for its directory. Tell the user; do not answer it for them, and do not re-spawn.
  herdr said: ${said}
  Inspect with: herdr agent read ${sub.pane} --source recent-unwrapped --lines 60`
}

function blockedNote(sub: Spawned): string {
  return `A sub-session did not get going:

- ${sub.name} — waiting at a dialog in pane ${sub.pane}
  It is running, but stopped at folder trust or a permission request, so it has not started its task. Tell the user which pane to answer; do not answer it for them, and do not re-spawn.`
}

export function describeModel(sub: Spawned): string {
  return sub.effort ? `${sub.model} at ${sub.effort} effort` : sub.model
}
