// Human-readable catalog rows and selection guidance; no inference requests.
import {
  boldText,
  colorText,
  columnWidths,
  displayWidth,
  formatTokens,
  italicText,
  mark,
  priceRamp,
  printableCell,
  rampShade,
  renderTable,
  unicodeEnabled,
  type ColorDepth,
  type TableColumn,
} from "./terminal"
import { redactedMarker } from "./redact"

export interface ListedModel {
  // The exact upstream ID, as it may be displayed.
  id: string
  // The catalog's display name, when it has one.
  name?: string
  // Why request admission refuses this ID, as a probe result label; absent when it is routable.
  unusable?: string
  // False for a model the catalog says is not a chat model; the plain listing hides those.
  chat?: boolean
  // The catalog's context window in tokens, when it reports one.
  contextWindow?: number
  // USD per million input and output tokens, when the catalog reports token prices.
  price?: { input: number; output: number }
  // Premium requests per call, when the catalog reports only a multiplier.
  multiplier?: number
  // One-based position in the selection; the first model is the default.
  selected?: number
}

// A price keeps the digits the catalog sent: whole dollars as "$8", cents as "$0.4".
const dollars = (value: number): string => `$${value}`

// What a call costs, from what the catalog reports: token prices first, then a multiplier, else the
// mark for a missing value.
export const costOf = (model: ListedModel, unicode: boolean): string => {
  if (model.price !== undefined) {
    return `${dollars(model.price.input)}/${dollars(model.price.output)}`
  }

  if (model.multiplier === undefined) {
    return mark("off", unicode)
  }

  return `${model.multiplier}${unicode ? "×" : "x"}`
}

export interface ModelSearch {
  // Whether every listed model contains the search; when false, the closest IDs are listed instead.
  found: boolean
  models: ListedModel[]
  // The one routable model the search names, used in the exact deep-probe hint.
  chosen?: ListedModel
}

// A search compares letters and digits only, so "GPT 5.6 sol fast" finds gpt-5.6-sol-fast.
export const normalizeModelSearch = (text: string): string =>
  text.toLowerCase().replace(/[^a-z0-9]/g, "")

// IDs and names arrive whole, with secrets and sensitive URLs already replaced by the redaction
// marker. The text on each side of a marker is searched on its own, so neither the hidden text, the
// word "redacted", nor the two sides joined together can match.
const segments = (text: string): string[] =>
  text.split(redactedMarker).map(normalizeModelSearch).filter((segment) => segment !== "")

const contains = (model: ListedModel, fragment: string): boolean =>
  [...segments(model.id), ...segments(model.name ?? "")].some((segment) => segment.includes(fragment))

// Shorter fragments, such as "gpt", match most of a catalog and narrow nothing down.
const minimumFragment = 4

const firstMatches = (models: ListedModel[], fragments: string[]): ListedModel[] => {
  for (const fragment of fragments) {
    const matches = models.filter((model) => contains(model, fragment))

    if (matches.length > 0) {
      return matches
    }
  }

  return []
}

// Without a full match, the closest IDs share the search's longest start or its longest end, so
// "gpt6-fast" suggests both the gpt-6 models and the fast one.
const closestModels = (models: ListedModel[], search: string): ListedModel[] => {
  const starts: string[] = []
  const ends: string[] = []

  for (let length = search.length - 1; length >= minimumFragment; length--) {
    starts.push(search.slice(0, length))
    ends.push(search.slice(search.length - length))
  }

  const near = new Set([...firstMatches(models, starts), ...firstMatches(models, ends)])

  return models.filter((model) => near.has(model))
}

export const searchModels = (models: ListedModel[], search: string): ModelSearch => {
  const wanted = normalizeModelSearch(search)
  const matches = models.filter((model) => contains(model, wanted))

  if (matches.length === 0) {
    return { found: false, models: closestModels(models, wanted) }
  }

  const usable = matches.filter((model) => model.unusable === undefined)
  // An exact ID wins over the longer IDs that contain it.
  const exact = usable.find((model) => !model.id.includes(redactedMarker) && normalizeModelSearch(model.id) === wanted)
  const chosen = exact ?? (usable.length === 1 ? usable[0] : undefined)

  return { found: true, models: matches, chosen }
}

const lowerFirst = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1)

// The window the relay offers: a known window of at least 1M carries [1m], the suffix Claude Code
// reads as a 1M model.
export const contextOf = (model: ListedModel, unicode: boolean): string => {
  if (model.contextWindow === undefined) {
    return mark("off", unicode)
  }

  const size = formatTokens(model.contextWindow)
  return model.contextWindow >= 1_000_000 ? `${size} [1m]` : size
}

// The table's line budget: a two-space indent and a two-space gutter between columns.
const lineWidth = 120
const indent = 2
const gutter = 2

const noteOf = (model: ListedModel, unicode: boolean, color = false): string => {
  const parts: Array<{ text: string; tone: "good" | "warning" }> = []
  if (model.selected !== undefined) {
    parts.push({ text: `${unicode ? "◀" : "<"} ${model.selected} ${model.selected === 1 ? "default" : "selected"}`, tone: "good" })
  }

  if (model.unusable !== undefined) {
    parts.push({ text: printableCell(`${mark("warn", unicode)} ${lowerFirst(model.unusable)}`).trimEnd(), tone: "warning" })
  }

  const text = parts.map((part) => part.text).join("  ")
  const safe = printableCell(text)
  // A redaction crossing the separator invalidates the run boundaries. Show it unstyled.
  return color && text === safe ? parts.map((part) => colorText(part.text, part.tone, color)).join("  ") : safe
}

const widthOf = (columns: Array<TableColumn<ListedModel>>, models: ListedModel[]): number => {
  const widths = columnWidths(columns, models)
  return indent + gutter * (columns.length - 1) + widths.reduce((sum, width) => sum + width, 0)
}

// A name or note under its row starts two columns in from the row, so it reads as part of that row.
const noteIndent = "    "

/**
 * The listing as a table. MODEL is the exact ID, the value config.yaml takes, and is never cut so
 * it can be copied. COST and CONTEXT are numbers, right-aligned. The last column shares one place
 * for its selection order and the mark on an ID that cannot be selected. NAME is what Copilot calls
 * the model. A name or note wider than the room that is left on the line is never cut, because a cut
 * name such as "Claude Op…" loses what tells two models apart: it prints whole on its own line under
 * its row. Without Unicode every mark is ASCII; no mark relies on color.
 */
export const renderModelRows = (models: ListedModel[], color: boolean | ColorDepth = false, unicode = unicodeEnabled()): string[] => {
  // true means color at the 16 colors every terminal has; a depth asks for more.
  let depth: ColorDepth = color === true ? 4 : 0
  if (typeof color === "number") {
    depth = color
  }

  const colored = depth !== 0
  // COST runs from green at the cheapest output price to red at the dearest; see priceRamp.
  const position = priceRamp(models.flatMap((model) => model.price === undefined ? [] : [model.price.output]))
  const costShade = (model: ListedModel): string | undefined => {
    const at = position(model.price?.output)
    return at === undefined || depth === 0 ? undefined : rampShade(at, depth)
  }

  const fixed: Array<TableColumn<ListedModel>> = [
    { header: "MODEL", align: "left", cell: (model) => model.id, tone: (model) => model.selected !== undefined ? "good" : undefined },
    { header: "COST", align: "right", cell: (model) => costOf(model, unicode), tone: costShade },
    { header: "CONTEXT", align: "right", cell: (model) => contextOf(model, unicode) },
  ]
  const anyUnusable = models.some((model) => model.unusable !== undefined)
  const room = lineWidth - widthOf(fixed, models) - gutter
  const inline = (note: string): boolean => displayWidth(note) <= room
  const columns = [...fixed]

  // SELECTED when the column holds only selection positions; NOTE once it also explains a mark. It is left out when
  // every note prints under its row.
  if (models.map((model) => noteOf(model, unicode)).some((note) => note !== "" && inline(note))) {
    columns.push({
      header: anyUnusable ? "NOTE" : "SELECTED",
      align: "left",
      cell: (model) => {
        const note = noteOf(model, unicode)
        return inline(note) ? note : ""
      },
    })
  }

  // An empty NAME cell still takes a gutter, so the column is there only when it holds a name.
  // NAME repeats the ID in words, so it is muted and the ID leads.
  const nameRoom = lineWidth - widthOf(columns, models) - gutter
  const besideId = ({ name }: ListedModel): boolean => name !== undefined && displayWidth(name) <= nameRoom
  const nameColumn: TableColumn<ListedModel> = {
    header: "NAME",
    align: "left",
    cell: (model) => besideId(model) ? model.name! : "",
    tone: () => "muted",
  }
  const shown = models.some(besideId) ? [columns[0], nameColumn, ...columns.slice(1)] : columns

  const [header, ...rows] = renderTable(shown, models, colored)
  const lines = [header]
  for (const [index, row] of rows.entries()) {
    const model = models[index]
    const note = noteOf(model, unicode)
    const isNoteInline = note !== "" && inline(note)
    // NOTE is the last column. Replace only this exact suffix, never an identical ID or name.
    lines.push(isNoteInline ? row.slice(0, -note.length) + noteOf(model, unicode, colored) : row)

    if (model.name !== undefined && !besideId(model)) {
      lines.push(noteIndent + colorText(printableCell(model.name), "muted", colored))
    }

    if (note !== "" && !isNoteInline) {
      lines.push(noteIndent + noteOf(model, unicode, colored))
    }
  }

  // A note keeps the reason short; this line says what the mark means.
  if (anyUnusable) {
    lines.push("", `${mark("warn", unicode)} marks a model that cannot be selected.`)
  }

  return lines
}

export const renderSelectionGuide = (selected: readonly string[], listed: ListedModel[], color = false): string[] => {
  const lines: string[] = []
  for (const id of selected) {
    const model = listed.find((row) => row.id === id)
    if (!model) {
      lines.push(colorText(printableCell(`Warning: ${id} is not advertised by upstream.`), "warning", color))
    } else if (model.unusable) {
      lines.push(colorText(printableCell(`Warning: ${id} cannot be selected (${lowerFirst(model.unusable)}).`), "warning", color))
    }
  }

  lines.push(`${italicText("Choose models and their default with ", color)}${boldText("copilot-relay models select", color)}.`)
  return lines
}
