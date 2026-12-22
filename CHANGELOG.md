# Changelog

All notable changes to this project will be documented in this file.

## [0.3.0] - 2026-12-22

### 🚀 Features

- New simplified commands
- Start a sub on a slash command with --/
- Set a sub's effort level with --model <id>:<effort>
- Define the plugin as a mod
- Port /sub:report and /sub:prune to the mod, drop every bash script
- *(sub)* Unique sub names from a counter, briefing cleanup on spawn, prune grace for starting subs

### 🐛 Bug Fixes

- Announce user-spawned subs on the parent's next turn
- Always split a sub's pane to the right
- Refuse --model and --name placed after --/<name>
- *(just)* Validate the checkout, add the marketplace when a config directory does not have it yet

### 📚 Documentation

- *(spec)* Specs for better pruning and agent naming

### ⚙️ Miscellaneous Tasks

- Setup STIR

