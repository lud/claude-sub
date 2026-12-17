import type { EngineInterface } from 'claude-code'

export type HerdrAgent = {
  name?: string
  pane_id?: string
  agent_status?: string
  agent_session?: { value?: string }
}

type HerdrAnswer = {
  exitCode: number
  said: string
  json: { result?: { agent?: HerdrAgent; pane?: { pane_id?: string } }; error?: { code?: string } } | undefined
}

export class HerdrFailed extends Error {}

export async function herdr($: EngineInterface, args: string[], timeoutMs?: number): Promise<HerdrAnswer> {
  let run
  try {
    run = await $.process.run(['herdr', ...args], timeoutMs ? { timeoutMs } : undefined)
  } catch (error) {
    throw new HerdrFailed(`herdr did not run to completion: ${error instanceof Error ? error.message : String(error)}`)
  }

  return { exitCode: run.exitCode, said: `${run.stdout}${run.stderr}`.trim(), json: parseJson(run.stdout) ?? parseJson(run.stderr) }
}

// A success is JSON on stdout; an error is JSON on stderr, with stdout empty.
function parseJson(text: string) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// Takes an agent name or a pane id. By pane id it answers for an agent that never
// took a name, which is what tells a session that never came up from one that
// came up and went straight to work.
export async function agentGet($: EngineInterface, target: string): Promise<HerdrAgent | undefined> {
  const { json, said } = await herdr($, ['agent', 'get', target])
  if (json?.error?.code === 'agent_not_found') return undefined
  if (!json?.result?.agent) throw new HerdrFailed(`herdr agent get ${target} failed: ${said}`)

  return json.result.agent
}

export async function paneSplit(
  $: EngineInterface,
  from: string,
  cwd: string,
  env: Record<string, string>,
): Promise<{ pane?: string; said: string }> {
  const envFlags = Object.entries(env).flatMap(([key, value]) => ['--env', `${key}=${value}`])
  const { json, said } = await herdr($, [
    'pane',
    'split',
    '--pane',
    from,
    '--direction',
    'right',
    '--cwd',
    cwd,
    '--no-focus',
    ...envFlags,
  ])

  return { pane: json?.result?.pane?.pane_id, said }
}

// Blocks until the session sits at an idle prompt, which takes as long as Claude
// Code's boot: measured between 4.4s and 12.5s.
export async function agentStart(
  $: EngineInterface,
  name: string,
  pane: string,
  claudeArgs: string[],
): Promise<{ isReady: boolean; said: string }> {
  try {
    const { json, said } = await herdr(
      $,
      ['agent', 'start', name, '--kind', 'claude', '--pane', pane, '--timeout', '90000', '--', ...claudeArgs],
      100_000,
    )
    return { isReady: json?.result !== undefined, said }
  } catch (error) {
    if (error instanceof HerdrFailed) return { isReady: false, said: error.message }
    throw error
  }
}

export async function agentRename($: EngineInterface, target: string, name: string): Promise<void> {
  await herdr($, ['agent', 'rename', target, name])
}

export async function notify($: EngineInterface, title: string, body: string): Promise<void> {
  await herdr($, ['notification', 'show', title, '--body', body, '--sound', 'request'])
}
