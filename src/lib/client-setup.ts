// A plan is an in-process capability: its public rows are safe to preview, but contain neither
// credentials nor the originals used for compare-before-write.
import path from "node:path"

import type { CatalogModel } from "~/codex/catalog"
import { planCodexSetup } from "~/codex/setup"
import { selectCopilotEndpoint } from "~/copilot/endpoint"
import type { CopilotModelCatalog } from "~/copilot/models"
import type { AppConfig } from "./app-config"
import { checkDesktopProfile, planClaudeDesktop } from "./claude-app"
import { planClaudeConfig } from "./claude-settings"
import { planCopilotApp, planCopilotCli } from "./copilot-setup"
import { readProxyConfig } from "./config"
import { getClaudeConfigPath, getCodexHome, getCopilotProvidersPath } from "./defaults"
import { canonicalModelId, isClaudeModelId } from "./models"
import { paths } from "./paths"
import { carryVerification, checkClientProfile, SetupInputError, staticSetup, type FileOutcome, type PreparedSetup } from "./setup-files"
import { printableCell } from "./terminal"

export const setupTargets = ["claude-code-cli", "claude-code-app", "codex-cli", "codex-app", "copilot-cli", "copilot-app"] as const
export type SetupTarget = typeof setupTargets[number]
export const isSetupTarget = (value: string): value is SetupTarget => (setupTargets as readonly string[]).includes(value)

export interface SetupOutcome extends FileOutcome {
  target: SetupTarget
}

interface SetupContext {
  appConfig: AppConfig
  baseUrl: string
  catalog: CopilotModelCatalog | undefined
  force: boolean
  namedTargets?: boolean
}

export interface ClientSetupPlan {
  rows: SetupOutcome[]
}

interface SelectedModel extends CatalogModel {
  // Absent when the relay route is eligible; otherwise a safe explanation, not a fallback model.
  messages?: string
  responses?: string
}

const safeText = (text: string, apiKey: string): string => {
  const safe = printableCell(text)
  return apiKey ? safe.replaceAll(apiKey, "[redacted]") : safe
}

export const selectedModels = ({ appConfig, catalog }: Pick<SetupContext, "appConfig" | "catalog">): SelectedModel[] => {
  const proxy = { ...readProxyConfig(appConfig), modelCatalog: catalog }
  const ids = new Set(appConfig.models.map((id) => canonicalModelId(id, catalog?.models)))
  return [...ids].map((id) => {
    const entry = catalog?.models.get(id)
    const capabilities = entry?.name ? { ...entry, name: safeText(entry.name, appConfig.apiKey) } : entry
    let reason: string | undefined
    if (safeText(id, appConfig.apiKey) !== id) {
      reason = "unsafe model identifier"
    } else if (!catalog || catalog.baseUrl !== appConfig.copilotBaseUrl) {
      reason = "no matching upstream catalog"
    } else if (!capabilities) {
      reason = "not listed in the upstream catalog"
    } else if (capabilities.type && capabilities.type !== "chat") {
      reason = "not a chat model"
    } else if (!capabilities.supportedEndpoints) {
      reason = "missing endpoint metadata"
    }

    if (reason) {
      return { id, capabilities, messages: reason, responses: reason }
    }

    const selection = selectCopilotEndpoint(proxy, id)
    const endpoints = capabilities!.supportedEndpoints!
    const required = isClaudeModelId(id) ? "/v1/messages" : "/responses"
    return {
      id,
      capabilities,
      messages: selection.endpoint && endpoints.includes(selection.endpoint) ? undefined : "no compatible Messages route under claudeUpstreamApi",
      responses: endpoints.includes(required) ? undefined : `the Responses route requires upstream ${required}`,
    }
  })
}

const prepareTarget = async (target: SetupTarget, context: SetupContext, models: SelectedModel[]): Promise<PreparedSetup> => {
  const claude = target.startsWith("claude-")
  const copilot = target.startsWith("copilot-")
  const codex = target.startsWith("codex-")
  let configPath = ""
  if (target === "claude-code-cli") {
    configPath = getClaudeConfigPath()
  } else if (target === "copilot-cli") {
    configPath = getCopilotProvidersPath()
  } else if (codex) {
    configPath = path.join(getCodexHome(), "config.toml")
  }

  const reason = (model: SelectedModel) => {
    if (copilot) {
      return model.responses && model.messages
    }

    return claude ? model.messages : model.responses
  }

  const names: Record<SetupTarget, string> = {
    "claude-code-cli": "Claude Code", "claude-code-app": "Claude Desktop", "copilot-cli": "Copilot CLI",
    "copilot-app": "GitHub Copilot", "codex-cli": "Codex", "codex-app": "Codex",
  }
  const client = names[target]
  const eligible = models.filter((model) => !reason(model))
  const excluded = models.filter(reason)
  const labels = excluded.map((model) => model.capabilities?.name?.trim() || model.id)
  const detail = excluded.map((model) => `${model.id}: ${reason(model)}`).join("; ")
  try {
    if (target === "claude-code-app") {
      const unavailable = await checkDesktopProfile(Boolean(context.namedTargets || context.force))
      if (unavailable) {
        return unavailable
      }
    }

    if (configPath && (!eligible.length || target === "claude-code-cli")) {
      const unavailable = await checkClientProfile(client, configPath, context.force)
      if (unavailable) {
        return unavailable
      }
    }

    if (!eligible.length) {
      let summary = "No models selected."
      if (excluded.length) {
        const subject = labels.length === 1 ? labels[0] : "these models"
        const unverified = excluded.some((model) => !model.capabilities?.supportedEndpoints) || context.catalog?.baseUrl !== context.appConfig.copilotBaseUrl
        summary = unverified ? `Could not check whether ${client} can use ${subject}.` : `${client} can’t use ${subject} through this relay.`
      }

      return staticSetup({ path: configPath, status: "skipped", summary, action: "Choose another model with copilot-relay models select.", detail: detail || summary })
    }

    let prepared: PreparedSetup
    if (target === "claude-code-cli") {
      prepared = await planClaudeConfig({ ...context, configPath, models: eligible, apiKey: context.appConfig.apiKey })
    } else if (target === "claude-code-app") {
      prepared = planClaudeDesktop(context.baseUrl, eligible, context.appConfig.apiKey)
    } else if (codex) {
      prepared = await planCodexSetup({ ...context, apiKey: context.appConfig.apiKey, catalogPath: paths.codexCatalogPath, codexHome: getCodexHome(), models: eligible })
    } else if (target === "copilot-app") {
      prepared = planCopilotApp(context.baseUrl, {
        responses: eligible.filter((model) => !model.responses),
        messages: eligible.filter((model) => model.responses && !model.messages),
      })
    } else {
      prepared = await planCopilotCli({ ...context, apiKey: context.appConfig.apiKey, configPath, models: eligible })
    }

    return withOmissions(prepared, labels, detail)
  } catch (error) {
    return staticSetup({ path: configPath, status: "failed", detail: error instanceof SetupInputError ? error.message : "Could not safely read the client settings." })
  }
}

const withOmissions = (prepared: PreparedSetup, labels: string[], detail: string): PreparedSetup => {
  if (!labels.length || prepared.status === "skipped" || prepared.status === "failed") {
    return prepared
  }

  const append = (row: FileOutcome): FileOutcome => {
    if (row.status === "failed" || row.status === "skipped") {
      return row
    }

    return carryVerification(row, { ...row, omittedModels: [...(row.omittedModels ?? []), ...labels], detail: [row.detail, detail].filter(Boolean).join(" ") })
  }

  return { ...append(prepared), apply: async () => append(await prepared.apply()) }
}

const plans = new WeakMap<ClientSetupPlan, () => Promise<SetupOutcome[]>>()

export const planClientSetup = async (targets: readonly SetupTarget[], context: SetupContext): Promise<ClientSetupPlan> => {
  const models = selectedModels(context)
  const groups = new Map<string, PreparedSetup>()
  const rows: SetupOutcome[] = []
  const entries: Array<{ target: SetupTarget; prepared: PreparedSetup }> = []
  const asRow = (target: SetupTarget, outcome: FileOutcome): SetupOutcome => {
    const { apiKey } = context.appConfig
    const clean = (text: string) => safeText(text, apiKey)

    return carryVerification(outcome, {
      target, path: clean(outcome.path), status: outcome.status,
      ...(outcome.summary && { summary: clean(outcome.summary) }),
      ...(outcome.action && { action: clean(outcome.action) }),
      ...(outcome.omittedModels?.length && { omittedModels: outcome.omittedModels.map(clean) }),
      ...(outcome.backups?.length && { backups: outcome.backups.map(({ original, copy }) => ({ original: clean(original), copy: clean(copy) })) }),
      ...(outcome.detail && { detail: clean(outcome.detail) }),
    })
  }

  for (const target of new Set(targets)) {
    const group = target === "codex-app" ? "codex-cli" : target
    const prepared = groups.get(group) ?? await prepareTarget(target, context, models)
    groups.set(group, prepared)
    entries.push({ target, prepared })
    rows.push(asRow(target, prepared))
  }

  const plan = { rows }
  plans.set(plan, async () => {
    const results = new Map<PreparedSetup, FileOutcome>()
    const outcomes: SetupOutcome[] = []
    for (const { target, prepared } of entries) {
      const result = results.get(prepared) ?? await prepared.apply()
      results.set(prepared, result)
      outcomes.push(asRow(target, result))
    }

    return outcomes
  })
  return plan
}

export const applyClientSetup = async (plan: ClientSetupPlan): Promise<SetupOutcome[]> => {
  const apply = plans.get(plan)
  if (!apply) {
    throw new Error("Apply the original client setup plan.")
  }

  return apply()
}
