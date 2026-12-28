export type BriefingFields = {
  parent: string
  parentId: string
  cwd: string
  name: string
  briefingPath: string
  body: string
}

// A sub given a command starts on it as its first prompt, so the briefing rides
// in its system prompt and its task names the command.
export function briefingBody(task: string, command?: string): string {
  if (!command) return task
  const intro = `Your first message runs the slash command \`${command}\`. Its instructions are the task.`

  return task.trim() ? `${intro}\n\n${task}` : intro
}

export function renderBriefing(template: string, fields: BriefingFields): string {
  const lines = template.replace(/\n$/, '').split('\n')
  const rendered = lines.map(line => {
    if (line === '{{BODY}}') return fields.body.replace(/\n+$/, '')

    return line
      .split('{{PARENT}}')
      .join(fields.parent)
      .split('{{PARENT_ID}}')
      .join(fields.parentId)
      .split('{{CWD}}')
      .join(fields.cwd)
      .split('{{SUB_NAME}}')
      .join(fields.name)
      .split('{{BRIEFING_PATH}}')
      .join(fields.briefingPath)
  })

  return `${rendered.join('\n')}\n`
}

export function taskLine(body: string): string {
  return body.replaceAll('\n', ' ').slice(0, 200)
}

export function briefingField(briefing: string, label: string): string | undefined {
  return briefing.match(new RegExp(`^${label}: *(.*)$`, 'm'))?.[1]
}

// A briefing rendered by a module older than its template keeps the placeholder.
export function briefingParentId(briefing: string): string | undefined {
  const id = briefingField(briefing, 'Parent session id')?.trim()

  return id && !id.includes('{{') ? id : undefined
}

export function briefingTask(briefing: string): string | undefined {
  return briefing.split(/^## Task\n/m)[1]?.trim()
}
