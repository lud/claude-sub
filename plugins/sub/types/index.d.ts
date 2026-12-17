// The `from` addresses of the peer messages this session received, as their
// `<cross-session-message>` wrapper gives them (`uds:<socket path>`).
export type ReportedAddresses = string[]

declare module 'claude-code' {
  interface PluginState {
    sub: { reported: ReportedAddresses }
  }
}
