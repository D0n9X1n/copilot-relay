// Render the README example with a fixed catalog and the same table as the CLI. This script
// needs no credentials, client settings, catalog requests, or running relay.
import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { renderModelRows, renderSelectionGuide, type ListedModel } from "../src/lib/model-listing"

// GitHub's dark theme, so the window reads as a terminal on a light page or a dark one.
const theme = {
  background: "#0d1117",
  frame: "#161b22",
  border: "#30363d",
  title: "#8b949e",
  text: "#e6edf3",
}

// The 16 named colors as GitHub's dark theme draws them.
const namedColors: Record<number, string> = {
  30: "#484f58", 31: "#ff7b72", 32: "#3fb950", 33: "#d29922", 34: "#58a6ff", 35: "#bc8cff", 36: "#39c5cf", 37: "#b1bac4",
  90: "#8b949e", 91: "#ffa198", 92: "#56d364", 93: "#e3b341", 94: "#79c0ff", 95: "#d2a8ff", 96: "#56d4dd", 97: "#ffffff",
}

const hex = (red: number, green: number, blue: number): string =>
  `#${[red, green, blue].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`

// A 256-color index from the 6×6×6 cube or the gray ramp, as xterm defines them.
const cubeColor = (index: number): string => {
  if (index >= 232) {
    const level = 8 + (index - 232) * 10
    return hex(level, level, level)
  }

  const cube = index - 16
  const level = (step: number): number => step === 0 ? 0 : step * 40 + 55
  return hex(level(Math.floor(cube / 36)), level(Math.floor(cube / 6) % 6), level(cube % 6))
}

interface Style {
  bold: boolean
  italic?: boolean
  fill?: string
}

// Applies one SGR sequence's parameters to the current style.
const applySgr = (style: Style, parameters: Array<number>): Style => {
  let next = { ...style }

  for (let index = 0; index < parameters.length; index++) {
    const code = parameters[index]

    if (code === 0) {
      next = { bold: false }
    } else if (code === 1) {
      next.bold = true
    } else if (code === 22) {
      next.bold = false
    } else if (code === 3 || code === 23) {
      next.italic = code === 3
    } else if (code === 39) {
      next.fill = undefined
    } else if (code === 38 && parameters[index + 1] === 5) {
      next.fill = cubeColor(parameters[index + 2])
      index += 2
    } else if (code === 38 && parameters[index + 1] === 2) {
      next.fill = hex(parameters[index + 2], parameters[index + 3], parameters[index + 4])
      index += 4
    } else if (namedColors[code] !== undefined) {
      next.fill = namedColors[code]
    }
  }

  return next
}

const escapeXml = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;")

// One line of terminal text as tspans: each run of text in one style is one span.
const lineSpans = (line: string): string => {
  let style: Style = { bold: false }
  let spans = ""

  for (const part of line.split(/(\u001b\[[\d;]*m)/)) {
    const sgr = /^\u001b\[([\d;]*)m$/.exec(part)

    if (sgr !== null) {
      style = applySgr(style, sgr[1] === "" ? [0] : sgr[1].split(";").map(Number))
    } else if (part !== "") {
      const fill = style.fill === undefined ? "" : ` fill="${style.fill}"`
      const weight = style.bold ? " font-weight=\"bold\"" : ""
      const italic = style.italic ? " font-style=\"italic\"" : ""
      const attributes = fill + weight + italic
      spans += attributes === "" ? escapeXml(part) : `<tspan${attributes}>${escapeXml(part)}</tspan>`
    }
  }

  return spans
}

const characterWidth = 8.4
const lineHeight = 19
const padding = 20
const titleBar = 34

/** Terminal lines, with their SGR styling, as an SVG drawing of a terminal window. */
export const terminalSvg = (lines: Array<string>, title: string): string => {
  const columns = Math.max(...lines.map((line) => line.replace(/\u001b\[[\d;]*m/g, "").length))
  const width = Math.ceil(columns * characterWidth + padding * 2)
  const height = titleBar + padding + lines.length * lineHeight + padding / 2
  const dots = ["#ff5f57", "#febc2e", "#28c840"]
    .map((color, index) => `<circle cx="${padding + index * 20}" cy="${titleBar / 2}" r="6" fill="${color}"/>`)
    .join("")
  // Chromium defaults SVG text to nowrap even under a whitespace-preserving group.
  const text = lines
    .map((line, index) => `<text x="${padding}" y="${titleBar + padding + index * lineHeight}" style="white-space: pre">${lineSpans(line)}</text>`)
    .join("\n    ")

  // The title bar fills the top of the window, and the border is drawn last so nothing covers it.
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `  <rect width="${width}" height="${height}" rx="10" fill="${theme.background}"/>`,
    `  <path d="M0 10a10 10 0 0 1 10-10h${width - 20}a10 10 0 0 1 10 10v${titleBar - 10}h-${width}z" fill="${theme.frame}"/>`,
    `  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="10" fill="none" stroke="${theme.border}"/>`,
    `  ${dots}`,
    `  <text x="${width / 2}" y="${titleBar / 2 + 4}" text-anchor="middle" fill="${theme.title}" font-family="-apple-system,Segoe UI,Helvetica,Arial,sans-serif" font-size="12">${escapeXml(title)}</text>`,
    `  <g font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="14" fill="${theme.text}" xml:space="preserve">`,
    `    ${text}`,
    "  </g>",
    "</svg>",
    "",
  ].join("\n")
}

// Synthetic catalog, prices in example USD per million tokens; not a current pricing quote.
const selected = ["claude-opus-5.6", "gpt-6.3-astra", "gemini-4-neon"]
const model = (id: string, name: string, input: number, output: number, contextWindow: number): ListedModel => {
  const position = selected.indexOf(id)
  return { id, name, chat: true, contextWindow, price: { input, output }, selected: position < 0 ? undefined : position + 1 }
}

const catalog = [
  model("claude-haiku-5.5", "Claude Haiku 5.5", 0.1, 0.5, 1_000_000),
  model("claude-opus-5.6", "Claude Opus 5.6", 4, 20, 1_000_000),
  model("claude-sonnet-5.6", "Claude Sonnet 5.6", 2, 10, 1_000_000),
  model("gemini-4-neon", "Gemini 4 Neon", 3, 15, 1_000_000),
  model("gpt-4.1", "GPT-4.1", 0, 0, 128_000),
  model("gpt-5.3-codex", "GPT-5.3-Codex", 1.75, 14, 400_000),
  model("gpt-6-luna", "GPT-6 Luna", 0.1, 0.5, 1_000_000),
  model("gpt-6.3-astra", "GPT-6.3 Astra", 8, 40, 1_050_000),
  model("grok-4.7", "Grok 4.7", 2, 6, 500_000),
  model("mai-code-2.1", "MAI Code 2.1 (Early Access)", 1, 5, 1_050_000),
]

const repoRoot = fileURLToPath(new URL("..", import.meta.url))

const main = async (): Promise<void> => {
  const lines = ["\u001b[1m$\u001b[22m copilot-relay models", "", ...renderModelRows(catalog, 24, true), "", ...renderSelectionGuide(selected, catalog, true)]
  const target = path.join(repoRoot, ".github/assets/models.svg")

  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, terminalSvg(lines, "copilot-relay models"))
  console.log(`Wrote ${path.relative(repoRoot, target)}`)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
