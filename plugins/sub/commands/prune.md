---
description: Close the subs this session started that have already reported back.
argument-hint: "[--force] [<sub-name>...]"
---

# sub:prune

The plugin's hooks module answers this command and closes the subs, costing no
model turn. If you are reading this, the module did not load — older CLI, or
plugin modules refused by policy.

Tell the user the module did not load, so nothing has been closed, and do nothing
else.
