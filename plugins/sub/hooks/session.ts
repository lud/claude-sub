import type { EngineInterface } from 'claude-code'

export type Registry = { name?: string; sessionId?: string; messagingSocketPath?: string }

export async function claudeDir($: EngineInterface): Promise<string> {
  const configured = await $.env.get('CLAUDE_CONFIG_DIR')
  if (configured) return configured

  return `${await $.env.get('HOME')}/.claude`
}

export async function tasksDir($: EngineInterface): Promise<string> {
  return (await $.env.get('SUB_TASKS_DIR')) || `${await claudeDir($)}/sub-tasks`
}

// The SendMessage address of this session: `.name` in its registry file, which
// is named after the session's process id.
export async function myNickname($: EngineInterface): Promise<string | undefined> {
  const dir = `${await claudeDir($)}/sessions`
  const { CLAUDE_PID } = await $.process.hookEnv()
  if (CLAUDE_PID) {
    const own = await readRegistry($, `${dir}/${CLAUDE_PID}.json`)
    if (own?.name) return own.name
  }

  return nicknameOf($, await $.session.id())
}

// A session keeps its id through a /rename, so the id finds its nickname of now.
export async function nicknameOf($: EngineInterface, sessionId: string): Promise<string | undefined> {
  return (await readRegistries($)).find(registry => registry.sessionId === sessionId && registry.name)?.name
}

async function readRegistry($: EngineInterface, path: string): Promise<Registry | undefined> {
  try {
    return JSON.parse(await $.fs.read(path))
  } catch {
    return undefined
  }
}

export async function readRegistries($: EngineInterface): Promise<Registry[]> {
  const dir = `${await claudeDir($)}/sessions`
  const registries: Registry[] = []
  for (const entry of await $.fs.list(dir)) {
    if (!entry.name.endsWith('.json')) continue
    const registry = await readRegistry($, `${dir}/${entry.name}`)
    if (registry) registries.push(registry)
  }

  return registries
}
