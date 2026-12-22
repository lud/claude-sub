test:
  claude plugin test plugins/sub

validate:
  claude plugin validate --strict plugins/sub
  claude plugin validate --strict .

# `claude plugin` writes to the config directory its own environment points at, so
# a machine that sets CLAUDE_CONFIG_DIR needs one pass per directory holding a copy.

# Reinstall the plugin from this checkout.
install: validate test
  #!/usr/bin/env bash
  set -euo pipefail

  reinstall() { # reinstall [env-args...]
    if env "$@" claude plugin marketplace list --json | jq -e 'any(.[]; .name == "claude-sub")' >/dev/null; then
      env "$@" claude plugin marketplace update claude-sub
    else
      env "$@" claude plugin marketplace add "{{justfile_directory()}}"
    fi
    env "$@" claude plugin uninstall sub@claude-sub || true
    env "$@" claude plugin install sub@claude-sub
  }

  if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then
    echo "==> $CLAUDE_CONFIG_DIR"
    reinstall
    if [ -d "$HOME/.claude" ]; then
      echo "==> $HOME/.claude"
      reinstall -u CLAUDE_CONFIG_DIR
    fi
  else
    echo "==> $HOME/.claude"
    reinstall
  fi

release bump: validate test
  release-this {{bump}}

push-release:
  release-this --push
