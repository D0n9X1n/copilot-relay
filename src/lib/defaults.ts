// Where each client keeps its settings.
import path from "node:path"
import os from "node:os"

// Claude Code reads $CLAUDE_CONFIG_DIR/settings.json, or ~/.claude/settings.json when it is unset.
export const getClaudeConfigPath = (): string =>
  path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "settings.json")

// Codex reads $CODEX_HOME, or ~/.codex when it is unset. Resolved on each call so a test that
// redirects the home directory or CODEX_HOME sees its own.
export const getCodexHome = (): string =>
  process.env.CODEX_HOME || path.join(os.homedir(), ".codex")

// An explicit file takes precedence over both the default home and the legacy provider environment.
export const getCopilotProvidersPath = (): string => path.resolve(process.env.COPILOT_PROVIDERS_CONFIG ||
  path.join(process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot"), "providers.json"))
