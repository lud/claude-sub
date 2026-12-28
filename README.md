# claude-sub

A Claude Code plugin for delegating a task to a **new interactive Claude Code
session** in a sibling [Herdr](https://herdr.dev) pane — one you can talk to
directly, unlike a subagent.

`/sub:spawn` costs the parent **no model turn at all**: the plugin's hooks module
(a TypeScript mod, `plugins/sub/hooks/register.ts`) answers the command itself,
does the whole spawn, and hands the model a note about the new sub in the same
step. The prompt is submitted like any other: the input box clears and the line
goes into the prompt history, so a spawn is one up-arrow away from the next.

There are two doors, and which one you want is decided by one question: does the
task make sense to a session that has never seen this conversation?

## Install

```
claude plugin marketplace add ~/src/claude-sub
claude plugin install sub@claude-sub
```

## The two ways a sub gets started

| | who starts it | parent turns | the sub's briefing |
|---|---|---|---|
| `/sub:spawn <task>` | the user | **0** | the task text, verbatim |
| `/sub:delegate <task>` | the user, or the parent on its own initiative | 1 | written by the parent |

Both funnel through `spawnSub` in `hooks/spawn.ts`, which is the only place a sub
is ever created, and both return as soon as the pane exists.

### `/sub:spawn [--model <id>[:<effort>]] [--name <id>] <task>`

The module answers the command: it writes the briefing, splits the pane and shows
you the sub's name and pane. The task text is the briefing, verbatim, and that is
all the sub will ever know. The parent model reads a note about the sub on its
next turn. The right door for work that stands on its own: "bump the deps and run
the suite".

`--model` takes an optional effort suffix, passed to the sub as `--effort`:
`--model sonnet:high`, or `--model :max` to keep the parent's model. The levels are
`low`, `medium`, `high`, `xhigh` and `max`. Without a suffix the sub runs at Claude
Code's default effort.

To hand the sub a skill or command, write its leading slash as `--/`:
`/sub:spawn --/pm-hello`. Claude Code's prompt removes a known `/<name>` placed
right after `/sub:spawn`, so the module would receive nothing. The module turns the
leading `--/` back into `/` and starts the sub with that command as its first
prompt, so it expands there as if the user had typed it — skills marked
`disable-model-invocation` included. The briefing's protocol rides in the sub's
system prompt instead (`--append-system-prompt-file`), which also keeps it
through compaction.

`--model` and `--name` go before `--/<name>`: `/sub:spawn --model sonnet
--/implement-tests`. Everything after `--/<name>` is that command's arguments, so
the module refuses a `--model` or `--name` found there, starts nothing, and shows
the invocation with the flags moved to the front.

Waiting for the new session to reach a prompt is 4.4–12.5s of Claude Code boot,
and nothing in the turn reads that result, so it runs on a timer and the prompt
comes straight back. A start that goes wrong is reported when it happens.

### `/sub:delegate <task>` — the `delegate` skill

One turn, spent writing the briefing. The right door whenever the task leans on
the conversation: "tidy the parser module" means nothing to a session that has
never seen it.

The same skill is how the *parent* spawns subs on its own initiative. Either way
the model calls the `mcp__sub__spawn` tool once per sub, with the task and the
whole briefing as parameters. The tool is registered in sessions running inside
Herdr (`HERDR_ENV=1`).

Because the context lands in the briefing **file**, the sub reads it before its
first move and still has it after a compaction.

A sub started by `/sub:spawn` can still be given context: once it has written to
the parent, its `from-name` is its address, and the parent fills it in with
`SendMessage`.

## How the parent learns things

- **That the user started a sub** — from the note `/sub:spawn` leaves the model,
  read on its very next turn, possibly the turn the sub's own report wakes. The
  note says the user started it, so a report the parent never asked for is not
  taken for a stray. Subs the parent started itself through `mcp__sub__spawn` need
  no note: it read the tool's result.
- **That a sub finished** — one cross-session message from the sub. This one does
  wake the parent, deliberately: the user may type nothing after `/sub:spawn`, and
  the sub's report is then the only thing that can advance the parent's turn.

Subs open their report by naming themselves and their task, because a parent that
spent zero turns spawning them has no memory of doing so.

- **That a sub is waiting at a dialog** — a herdr notification and a toast at the
  moment it happens, since a folder-trust or permission dialog is the user's to
  answer, plus a note the parent model reads on its next turn. The sub is running;
  it just has not read its briefing yet.
- **That a sub failed to start** — the same three ways, and only when no agent
  ever appeared in the pane at all. `herdr agent start` saying `agent_not_ready`
  is a different case: it reports whether the pane is at an idle prompt, and a sub
  that went straight to work on its queued briefing is not at one either. The pane
  is asked directly before anything is called a failure.

The pane and the briefing are proven before the prompt comes back, and the boot
that follows reports only when it goes wrong, so a sub sends exactly one message:
its report.

## Reclaiming panes

A sub stays at its prompt after reporting, because the user may still want it.
`/sub:prune` is how those panes come back, and only the user can call it. The
module answers it without a model turn: the answer is shown line by line, and the
model is told which subs were closed so it does not keep addressing them.

What the parent can know about a sub is whether it has **reported**, so that is
what decides:

- **Reported** — disposable. It said what it had to say, and the user typing
  `/sub:prune` is the judgement call that it is no longer wanted.
- **Never reported** — left alone. Its work is in flight, and nothing here knows
  how much of it is in that pane. Naming it explicitly plus `--force` is the only
  way past that.
- **Reported, but working or blocked again** — left alone. It has been given
  something since, and that something did not come from here.
- **Gone** — only its briefing file is left to remove.

Which subs are this session's comes from the briefings it wrote: each names the
parent's session id, which a `/rename` keeps (a briefing with no id is matched on
the parent's nickname instead). Whether one reported comes from the parent's own
`session.receive` hook: a peer message carries the sender's address
(`uds:<socket path>`), which the module records in `$.state`, kept with the
transcript (`$.store` is shared by every session of the user, so it holds no
report). A sub has reported when the messaging socket of its session, found
through herdr's `agent_session` and the registry file under
`<config dir>/sessions/`, is a recorded address. The address is kept, not the
nickname, which changes with the session's title. All of it outlives a
compaction, a reload and a resume, so `/sub:prune` still works in a conversation
that has forgotten spawning anything.

With no name it closes the subs that reported and clears the briefings of the gone
ones; with names, exactly those. `--force`, with names only, overrides the two
refusals.

Each sub is sent `/exit` and given a moment to end itself before its pane is
closed, so the session writes its own ending rather than being hung up on.

## Reporting

`/sub:report`, typed in a sub, costs a turn: the model writes the report. The
module resolves the parent the sub reports to — the pane environment first, the
briefing next, never a nickname picked from a listing — and gives it to the model
beside the command. The parent's session id, from `SUB_PARENT_ID` or the briefing,
finds its nickname of now in the session registry, so a parent renamed since the
spawn is still reached; the nickname recorded at spawn time is the fallback. In
a sub, the system prompt also carries the sub protocol (who the parent is, the
task, the duty to report), so it survives a compaction. It is composed again for
every prompt sent, so it follows a rename too.

## Layering

What happens when something is missing:

- Hooks module cannot load (older CLI, plugin modules refused by policy) → the
  plugin does nothing. The bodies of `/sub:spawn` and `/sub:prune`, the body of
  `/sub:report` finding no parent note in its context, and the delegate skill,
  finding no `mcp__sub__spawn` tool, tell the user the module did not load.
- `herdr agent start` never sees an idle prompt → the pane decides. A live agent
  there is a running sub, and only an empty pane is a failure. The name the start
  never registered is applied to the pane agent afterwards, so `/sub:report` and
  `herdr agent read` still resolve it.
- The parent never reads the note → it still learns everything from the sub's
  report.
- `herdr` missing, or `HERDR_ENV != 1` → the spawn refuses with a reason rather
  than half-starting something.

## Layout

```
plugins/sub/
  commands/spawn.md        /sub:spawn  — answered by the module; its body says it did not load
  commands/report.md       /sub:report — update from the sub's pane
  commands/prune.md        /sub:prune  — answered by the module; its body says it did not load
  skills/delegate/         /sub:delegate — the briefing-writing path
  hooks/hooks.json         names the hooks module
  hooks/register.ts        /sub:spawn, /sub:prune, /sub:report, the mcp__sub__spawn tool
  hooks/spawn.ts           the only place a sub is created, and the boot wait
  hooks/args.ts            /sub:spawn arguments, model and effort, sub names
  hooks/briefing.ts        briefing rendering
  hooks/herdr.ts           herdr calls, by argument vector
  hooks/session.ts         config dir, this session's nickname, session registries
  hooks/prune.ts           /sub:prune: which subs are closed, and closing them
  hooks/reports.ts         the addresses that reported, in $.state, kept with the transcript
  hooks/parent.ts          the parent a sub reports to, the sub protocol
  tests/                   claude plugin test
  templates/briefing.md    what the sub reads in its first turn
```

Briefings are written to `$CLAUDE_CONFIG_DIR/sub-tasks/<sub-name>.md`, named after
the sub's own agent name so it can find its briefing again after compaction. The
directory is created on first use. A briefing is written only while its file is
absent, so two sessions sharing the directory never take the same name.

`CLAUDE_CONFIG_DIR` is honoured everywhere, falling back to `~/.claude`: the
nickname registry and the plugin's own files follow it. It is also forwarded into
the sub's pane explicitly — the pane is launched by the herdr server rather than
by the parent session, so nothing of the parent's environment reaches it
otherwise, and a sub reading a different config dir than the parent wrote to
would not find its own nickname. Set `SUB_TASKS_DIR` to move just the plugin's
files elsewhere.

## Facts this relies on

Probed on 2026-12-02, Claude Code 2.1.334 — the mod API is early access, so
re-check if a version bump breaks it:

- One `hooks/hooks.json` can name a hooks module under `modules` beside classic
  command hooks under `hooks`; both run.
- A `command.run` hook matching `sub:spawn` fires for the plugin's markdown
  command. Answering `{ text, context }` without `next` runs no command body (its
  `!` pre-run included) and costs no model turn. The prompt clears and the line
  goes into the prompt history; `text` shows under the plugin's name, and
  `isTextDisplayOnly` keeps it out of the model's requests.
- `context` entries are hidden user messages the model reads on its next turn.
- `$.session.append` with a `user` row, made later from a timer, also reaches the
  model on its next turn.
- `$.clock.after` timers keep running after the hook that set them returned.
- `$.process.hookEnv()` carries `CLAUDE_PID`, and `$.env.get` reads
  `HERDR_PANE_ID`; `$.process.run` finds `herdr` on the session's `PATH`.
- `$.session.model()` answers the session's exact model id.
- A `tool.run` hook receives the tool's arguments on the event itself, beside
  `tool` and `tool_use_id`. An MCP-style tool's `result` is a string or a list of
  content blocks.
- The plugin, installed from this folder's marketplace, is read from the folder
  itself: `/reload-plugins` picks up an edit, hooks module included.
- A session's messaging nickname is `.name` in `<config-dir>/sessions/<pid>.json`.
- `herdr agent start` has no no-wait mode — `--timeout` only caps the wait — and
  what it waits for is an idle prompt ready for input. Measured between 4.4s and
  12.5s across runs on one machine. Every other herdr call is 2-4ms.
- A start that does not reach that prompt returns `agent_not_ready` and registers
  no name: `herdr agent get <name>` then answers `agent_not_found` for a session
  that is running. A sub is started with its first prompt already queued, so going
  straight to work looks exactly like never coming up — observed on 2026-09-15,
  twice, on subs that went on to complete their task and report.
- `herdr agent get <pane-id>` answers for the agent in a pane whether or not it
  ever took a name, with `agent_status` and `agent_session.value`. That is what
  separates a running sub from an empty pane, and `herdr agent rename <pane-id>
  <name>` gives the name back afterwards.
- `agent_status` is `blocked` while the session sits at a dialog, which is the one
  case where the user has to act.
- `herdr agent prompt <name> "/exit" --wait --until done` ends a sub cleanly, and
  `herdr pane close <pane-id>` reclaims the pane whether or not the exit landed.
- A peer message reaches `session.receive` with `origin.kind` `peer` and a text
  wrapped as `<cross-session-message from="uds:<socket path>" from-name="…">`;
  the socket path is the `messagingSocketPath` of the sender's registry file,
  which is what makes "has it reported yet" answerable.

## Context never travels through a shell

A briefing quotes this conversation and the repository, so it will contain
backticks, `$(...)`, quotes and backslashes. It reaches the sub by two routes,
both as plain parameters:

- **At spawn**, as the `/sub:spawn` arguments or the `mcp__sub__spawn` parameters,
  which the module writes to the briefing file. Every herdr call is an argument
  vector run with no shell.
- **Afterwards**, as `SendMessage`, which takes the text as a parameter.

## Testing

```
just test
```

`claude plugin test plugins/sub` runs `plugins/sub/tests/*.test.ts` against the
engine: argument parsing, name validation, briefing rendering, the pane split and
the `herdr agent start` arguments, and how a start that never reports ready is
classified. Beneath the plugin, the tests answer `$.fs`, `$.env`, `$.clock` and a
`herdr` on `$.process.run` from memory, so they touch neither the real config
directory nor herdr.

## Iterating

The marketplace is this folder, so the installed plugin is read from it: edit,
then `/reload-plugins` in a session.

`claude plugin validate plugins/sub` type-checks the module and its tests and
lists what the module hooks and calls.

## Known rough edges

If the cwd has never been trusted by Claude Code, the new session stops on the
folder-trust dialog. The pane reads back as `blocked`, and every path is told to
surface it to the user rather than answer the dialog for them. A pane where no
agent ever appeared is the failure case, and only then does anything say
`FAILED TO START`.

A sub started by `/sub:spawn` has only its one line of task text, so a task
phrased against the conversation produces a sub that will guess. `/sub:delegate`
is the door for those, and the `--brief` refusal says so.
