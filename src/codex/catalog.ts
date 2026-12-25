// The model catalog Codex gets from copilot-relay: every model the relay exposes, as upstream IDs
// without [1m], in selected order. Codex reads it from model_catalog_json as its
// whole model list.
import type { CopilotModel } from "~/copilot/models"

type JsonRecord = Record<string, unknown>

export interface CatalogModel {
  id: string
  capabilities?: CopilotModel
}

// Codex's reasoning levels, lowest first, with the descriptions its picker shows.
const effortDescriptions: Record<string, string> = {
  none: "No extra reasoning",
  minimal: "Minimal reasoning",
  low: "Fast responses with lighter reasoning",
  medium: "Balances speed and reasoning depth for everyday tasks",
  high: "Greater reasoning depth for complex problems",
  xhigh: "Extra high reasoning depth for complex problems",
  max: "Maximum reasoning depth for the hardest problems",
}

// The window Codex works in, and compacts at 90% of: the most input Copilot accepts that still leaves
// room for a full reply, or the whole input limit when a full reply may fill the total window. Codex
// takes a window of 0 as already full. max_context_window, Copilot's input limit, only bounds a
// model_context_window override in config.toml.
const contextWindows = (model: CatalogModel): JsonRecord => {
  const limits = model.capabilities?.limits
  if (limits === undefined) {
    return {}
  }

  const roomBesideReply = limits.max_context_window_tokens - limits.max_output_tokens
  return {
    context_window: roomBesideReply > 0 ? Math.min(limits.max_prompt_tokens, roomBesideReply) : limits.max_prompt_tokens,
    max_context_window: limits.max_prompt_tokens,
  }
}

// What a model Codex does not ship is told to do. Codex adds the sandbox rules, the tool definitions
// and the project's AGENTS.md itself, and refuses a catalog with an entry that has no instructions.
const generatedInstructions = `Your job is to do software work for the user through Codex, directly in the project folder on their machine.

# Working in the repository
- Read the code around a change before you make it, and match its style, naming and structure.
- Follow every AGENTS.md that covers a file you touch. The nearest one wins, and the user's own request wins over all of them.
- Solve the cause of the problem with the smallest change that fully works. Leave unrelated code alone, and mention other problems instead of fixing them.
- The worktree may hold the user's unfinished work. Never discard or overwrite edits that are not yours, and do not commit or push unless asked.

# Tools
- Edit files with apply_patch. Run everything else in the shell: searching, reading files, builds and tests. Prefer rg for searching.
- Run independent reads and searches in parallel.
- Ask before a destructive action that the user did not request.

# Finishing
- Keep going until the request is done. Ask only when a choice is the user's to make and the repository does not answer it.
- Check your work with the project's own tests, type checks or build, starting with the narrowest one. Say so plainly when you could not run a check or it failed.
- For a question or a review, reply without changing any files.
- Close with a short summary: what changed, where, and how you checked it. Name files by path. Skip filler and do not paste whole files.
`

const displayName = (model: CatalogModel): string =>
  model.capabilities?.name?.trim() || model.id

/**
 * A catalog entry for a model Codex does not ship.
 *
 * It enables Codex's freeform apply_patch tool and its shell tool, lists the reasoning levels Copilot
 * advertises, and carries the relay's own short instructions.
 */
const generatedEntry = (model: CatalogModel, priority: number): JsonRecord => {
  const levels = (model.capabilities?.reasoningEfforts ?? [])
    .filter((effort) => Object.hasOwn(effortDescriptions, effort))
    .map((effort) => ({ effort, description: effortDescriptions[effort] }))
  const defaultLevel = levels.find((level) => level.effort === "medium") ?? levels[0]

  return {
    slug: model.id,
    display_name: displayName(model),
    description: `${displayName(model)} through copilot-relay`,
    ...(defaultLevel && { default_reasoning_level: defaultLevel.effort }),
    supported_reasoning_levels: levels,
    shell_type: "shell_command",
    visibility: "list",
    supported_in_api: true,
    priority,
    support_verbosity: false,
    truncation_policy: { mode: "tokens", limit: 10_000 },
    experimental_supported_tools: [],
    apply_patch_tool_type: "freeform",
    supports_parallel_tool_calls: true,
    input_modalities: ["text", "image"],
    ...contextWindows(model),
    model_messages: { instructions_template: generatedInstructions },
  }
}

/**
 * The catalog for these models, in order: the first is Codex's default.
 *
 * A model in `bundled`, the installed Codex's entries by slug, keeps that entry, so its tuned
 * instructions and settings are unchanged; only its name, position, visibility and context window
 * change, the window to the one Copilot allows. Any other model, such as a Claude model, gets a
 * generated entry.
 */
export const buildCodexCatalog = (models: Array<CatalogModel>, bundled: ReadonlyMap<string, JsonRecord>): JsonRecord => {
  const seen = new Set<string>()
  const entries: Array<JsonRecord> = []
  for (const model of models) {
    if (seen.has(model.id)) {
      continue
    }

    seen.add(model.id)
    const priority = entries.length + 1
    const own = bundled.get(model.id)
    entries.push(own ? { ...own, display_name: displayName(model), visibility: "list", priority, ...contextWindows(model) } : generatedEntry(model, priority))
  }

  return { models: entries }
}
