import { join } from "node:path"

// Each client can override its normal location independently of the OS home directory.
/** @param {string} home */
export const testHomeEnv = (home) => ({
  HOME: home,
  USERPROFILE: home,
  CODEX_HOME: join(home, ".codex"),
  CLAUDE_CONFIG_DIR: join(home, ".claude"),
  COPILOT_HOME: join(home, ".copilot"),
  APPDATA: join(home, "AppData", "Roaming"),
  LOCALAPPDATA: join(home, "AppData", "Local"),
  XDG_CONFIG_HOME: join(home, ".config"),
  COPILOT_PROVIDERS_CONFIG: join(home, ".copilot", "providers.json"),
})
