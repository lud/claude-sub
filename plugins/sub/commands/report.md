---
description: Push a status or result update from this sub session to the parent that started it.
argument-hint: "[<parent-nickname>]"
allowed-tools: [SendMessage]
---

# sub:report

Send the parent session an update on the work in this pane.

The plugin's hooks module resolves the parent from this pane's environment and
its briefing, and gives it to you in a note beside this command. If there is no
such note in your context, the module did not load: tell the user so, and do
nothing else.

If `$ARGUMENTS` names a nickname, it wins over the note. If the note says the
parent is unknown and the user passed nothing, ask the user. Do not pick a
nickname from `ListAgents` because it looks plausible — a wrong address sends the
user's work to an unrelated session.

## Send it

One `SendMessage` to the bare nickname. Cover what changed **since your last
report**, not the whole history:

- What was done, and the current state.
- Files changed, with paths.
- Decisions the user made in this pane that diverge from the briefing — the parent
  has no visibility into this conversation.
- What remains, or what you are blocked on.

Open by naming yourself and the task in one line: the parent may have started you
many turns ago and has never seen your pane. It sees only this message — no
transcript, no tool output, no plain text. Make it self-contained and report
outcomes faithfully.

Then tell the user which nickname you reported to and, in a line, what you sent.
This does not end the session — carry on.

## Invocation

$ARGUMENTS
