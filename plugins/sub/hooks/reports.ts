import { type EngineInterface, update } from 'claude-code'

import type { ReportedAddresses } from '../types'

const REPORTED = { plugin: 'sub', key: 'reported' } as const

// Kept with the conversation alone: the store is shared by every session of the
// user, and a message another session received is no report to this one.
export async function reportedAddresses($: EngineInterface): Promise<ReportedAddresses> {
  const { value } = await $.state.get(REPORTED)

  return value ?? []
}

export async function recordReport($: EngineInterface, text: string): Promise<void> {
  const address = text.match(/<cross-session-message from="([^"]+)"/)?.[1]
  if (!address) return
  await update($, REPORTED, known => (known?.includes(address) ? known : [...(known ?? []), address]), { lasts: 'transcript' })
}
