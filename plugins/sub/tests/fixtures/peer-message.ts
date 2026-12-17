import type { SessionReceiveInput } from 'claude-code'

// The `session.receive` event of a peer's SendMessage, as observed on Claude Code
// 2.1.341. The `from` address is `uds:` followed by the sender's
// `messagingSocketPath`, the one its registry file `<config dir>/sessions/<pid>.json`
// holds.

export function messagingSocketPath(pid: number): string {
  return `/run/user/1000/cc-socks/${pid}.sock`
}

export function peerMessage(pid: number, fromName: string): SessionReceiveInput {
  return {
    origin: { kind: 'peer' },
    text: `<cross-session-message from="uds:${messagingSocketPath(pid)}" from-name="${fromName}" from-mode="prompting">\nProbe message: …\n</cross-session-message>`,
  }
}
