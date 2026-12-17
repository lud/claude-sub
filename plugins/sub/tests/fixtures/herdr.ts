// herdr's answers as `$.process.run` gives them, in the shapes observed on the
// herdr CLI:
//
// - a success is JSON on stdout, exit code 0;
// - an error is JSON on stderr, stdout empty, exit code 1. Observed:
//   `herdr agent get zz-no-such-agent` wrote
//   {"error":{"code":"agent_not_found","message":"agent target zz-no-such-agent not found"},"id":"cli:agent:get"}
//   and `herdr agent prompt <name> /exit --wait --until done --timeout 15000`, on
//   a session that exits cleanly, wrote
//   {"error":{"code":"agent_not_running","message":"agent is no longer running in the target pane"},"id":"cli:agent:prompt"}

type Run = {
  value: {
    exitCode: number
    stdout: string
    stderr: string
    isStdoutTruncated: boolean
    isStderrTruncated: boolean
  }
}

export function herdrOk(json: unknown): Run {
  return {
    value: { exitCode: 0, stdout: `${JSON.stringify(json)}\n`, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  }
}

// `id` names the command, as herdr does: `cli:<noun>:<verb>`.
export function herdrError(id: string, code: string, message: string): Run {
  return {
    value: {
      exitCode: 1,
      stdout: '',
      stderr: `${JSON.stringify({ error: { code, message }, id })}\n`,
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
  }
}

export function agentNotFound(target: string): Run {
  return herdrError('cli:agent:get', 'agent_not_found', `agent target ${target} not found`)
}

export function agentNotRunning(): Run {
  return herdrError('cli:agent:prompt', 'agent_not_running', 'agent is no longer running in the target pane')
}
