// Draws the status icon and its window for the README, from fixed example numbers. This script needs
// no running relay and no credentials.
import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

type IconState = "running" | "failing" | "stopped"

interface Row {
  name: string
  requests: number
  failed: number
  cache: string
  // Requests and failures in each twelfth of the time range.
  slots: Array<number>
  failures: Array<number>
}

interface Theme {
  bar: string
  panel: string
  border: string
  text: string
  muted: string
  line: string
  good: string
  bad: string
  cache: string
  area: string
  track: string
}

export const light: Theme = {
  bar: "#f3f8f8", panel: "#fcfefe", border: "#d3dfe0", text: "#14242a", muted: "#5a6c71", line: "#e2eaeb",
  good: "#1c8a4c", bad: "#c8321f", cache: "#007a87", area: "#d8ecee", track: "#dbe6e7",
}
const dark: Theme = {
  bar: "#182528", panel: "#1d2a2d", border: "#3a4c50", text: "#ecf3f3", muted: "#a0b2b5", line: "#324347",
  good: "#58cf8a", bad: "#ff7a66", cache: "#4cc0cb", area: "#20464b", track: "#3a4c50",
}

const none = Array<number>(12).fill(0)
export const running: Array<Row> = [
  { name: "Claude Opus 5.6", requests: 58, failed: 1, cache: "95%", slots: [3, 4, 5, 5, 6, 7, 5, 4, 6, 6, 4, 3], failures: none.with(5, 1) },
  { name: "GPT-6.3 Astra", requests: 22, failed: 0, cache: "92%", slots: [1, 1, 2, 2, 2, 3, 2, 1, 2, 3, 2, 1], failures: none },
  { name: "Gemini 4 Neon", requests: 4, failed: 0, cache: "81%", slots: [0, 1, 0, 0, 1, 0, 1, 0, 0, 1, 0, 0], failures: none },
]
const failing: Array<Row> = [
  { ...running[0], requests: 71, failed: 14, slots: running[0].slots.with(11, 16), failures: none.with(5, 1).with(11, 13) },
  { ...running[1], requests: 27, failed: 5, slots: running[1].slots.with(11, 6), failures: none.with(11, 5) },
]

const words: Record<IconState, string> = { running: "Running", failing: "Too many failures", stopped: "Stopped" }
const logoColors: Record<IconState, [string, string, string]> = {
  running: ["#007A87", "#FFFFFF", "#FFD23F"],
  failing: ["#C8321F", "#FFFFFF", "#FFD23F"],
  stopped: ["#7C8A8E", "#E4EAEB", "#A9B4B7"],
}

/** The project logo in the colors of one state, which is the whole icon. */
export const logo = (state: IconState, x: number, y: number, size: number): string => {
  const [tile, letter, dot] = logoColors[state]
  return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 128 128"><rect width="128" height="128" rx="29" fill="${tile}"/><path d="M37 98V46a14 14 0 0 1 14-14H70a20 20 0 0 1 0 40H58L73 88" fill="none" stroke="${letter}" stroke-width="13" stroke-linecap="round" stroke-linejoin="round"/><circle cx="91" cy="98" r="11" fill="${dot}"/></svg>`
}

interface TextStyle {
  fill: string
  size?: number
  weight?: number
  anchor?: "start" | "middle" | "end"
}

export const text = (content: string, x: number, y: number, { fill, size = 13, weight = 400, anchor = "start" }: TextStyle): string =>
  `<text x="${x}" y="${y}" fill="${fill}" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}">${content}</text>`

const sum = (rows: Array<Row>, key: "requests" | "failed"): number =>
  rows.reduce((total, row) => total + row[key], 0)

const failedSpan = (count: number, theme: Theme): string =>
  count === 0 ? "" : ` · <tspan fill="${theme.bad}" font-weight="600">${count} failed</tspan>`

const chart = (row: Row, x: number, y: number, theme: Theme): string => {
  const top = Math.max(4, ...row.slots)
  const points = row.slots.map((count, index) => [x + 4 + index * 96 / 11, y + 27 - count / top * 21].map((value) => value.toFixed(1)))
  const line = points.map((point) => point.join(",")).join(" ")
  const failures = points
    .filter((_, index) => row.failures[index] > 0)
    .map(([cx, cy]) => `<circle cx="${cx}" cy="${cy}" r="3.4" fill="${theme.bad}" stroke="${theme.panel}" stroke-width="1.2"/>`)
  return [
    `<polygon points="${x + 4},${y + 27} ${line} ${x + 100},${y + 27}" fill="${theme.area}"/>`,
    `<polyline points="${line}" fill="none" stroke="${theme.cache}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>`,
    ...failures,
  ].join("")
}

const panelWidth = 360

const panelHeight = (rows: Array<Row>, idle?: string): number => 66 + rows.length * 54 + (idle ? 36 : 0) + 88

const stateDot = (state: IconState, x: number, y: number, theme: Theme): string =>
  state === "failing" ?
    `<rect x="${x - 4.5}" y="${y - 4.5}" width="9" height="9" rx="1" fill="${theme.bad}" transform="rotate(45 ${x} ${y})"/>`
  : `<circle cx="${x}" cy="${y}" r="4.5" fill="${theme.good}"/>`

export const panel = (x: number, y: number, state: IconState, rows: Array<Row>, theme: Theme, idle?: string): string => {
  const height = panelHeight(rows, idle)
  const right = x + panelWidth - 16
  const rule = (at: number): string => `<path d="M${x} ${at}h${panelWidth}" stroke="${theme.line}"/>`
  const parts = [
    `<rect x="${x}" y="${y}" width="${panelWidth}" height="${height}" rx="12" fill="${theme.panel}" stroke="${theme.border}" filter="url(#shadow)"/>`,
    stateDot(state, x + 21, y + 22, theme),
    text(words[state], x + 34, y + 27, { fill: theme.text, size: 14, weight: 600 }),
    text(`${sum(rows, "requests")} requests${failedSpan(sum(rows, "failed"), theme)}`, right, y + 27, { fill: theme.muted, size: 12, anchor: "end" }),
    text("Model", x + 16, y + 56, { fill: theme.muted, size: 11 }),
    text("Requests", x + 186, y + 56, { fill: theme.muted, size: 11 }),
    text("Cache", right, y + 56, { fill: theme.muted, size: 11, anchor: "end" }),
  ]

  let top = y + 66
  for (const row of rows) {
    parts.push(
      `<path d="M${x + 16} ${top}h${panelWidth - 32}" stroke="${theme.line}"/>`,
      text(row.name, x + 16, top + 23, { fill: theme.text, weight: 600 }),
      text(`${row.requests} requests${failedSpan(row.failed, theme)}`, x + 16, top + 41, { fill: theme.muted, size: 12 }),
      chart(row, x + 182, top + 11, theme),
      text(row.cache, right, top + 33, { fill: theme.cache, size: 16, weight: 600, anchor: "end" }),
    )
    top += 54
  }

  if (idle !== undefined) {
    parts.push(rule(top), `<path d="M${x + 17} ${top + 14}l4 4l-4 4" fill="none" stroke="${theme.muted}" stroke-width="1.5"/>`, text(idle, x + 30, top + 22, { fill: theme.muted, size: 12 }))
    top += 36
  }

  parts.push(
    rule(top),
    text("Copilot quota left", x + 16, top + 22, { fill: theme.muted, size: 12 }),
    text("820,000 (82%)", right, top + 22, { fill: theme.text, size: 12, weight: 600, anchor: "end" }),
    `<rect x="${x + 16}" y="${top + 32}" width="${panelWidth - 32}" height="4" rx="2" fill="${theme.track}"/>`,
    `<rect x="${x + 16}" y="${top + 32}" width="${(panelWidth - 32) * 0.82}" height="4" rx="2" fill="${theme.muted}"/>`,
    rule(top + 50),
    ...["Restart", "Stop", "Logs"].map((label, index) => text(label, x + 16 + [0, 58, 100][index], top + 74, { fill: theme.text, size: 12, weight: 500 })),
    text("Last hour", right - 14, top + 74, { fill: theme.text, size: 12, weight: 500, anchor: "end" }),
    `<path d="M${right - 8} ${top + 72}l4-4l4 4" fill="none" stroke="${theme.text}" stroke-width="1.5"/>`,
  )
  return parts.join("\n    ")
}

const font = "-apple-system,BlinkMacSystemFont,Segoe UI,Helvetica,Arial,sans-serif"

/** One screen with the icon in its bar and the open window: a light Mac beside a dark Windows PC. */
export const statusIconSvg = (): string => {
  const screen = { width: 424, height: 424 }
  const mac = { x: 24, y: 24 }
  const windows = { x: 24 + screen.width + 24, y: 24 }
  const width = screen.width * 2 + 72
  const height = screen.height + 88
  const idle = "1 model had no requests"
  const windowsPanelTop = windows.y + screen.height - 46 - 12 - panelHeight(failing, idle)
  const wifi = (x: number, y: number, color: string): string =>
    `<g fill="none" stroke="${color}" stroke-width="1.7"><path d="M${x} ${y + 4}a10 10 0 0 1 14 0M${x + 2.800} ${y + 7}a6 6 0 0 1 8.400 0"/><circle cx="${x + 7}" cy="${y + 10.200}" r="1" fill="${color}" stroke="none"/></g>`
  const caption = (content: string, x: number): string =>
    text(content, x + screen.width / 2, mac.y + screen.height + 36, { fill: "#8b949e", size: 14, anchor: "middle" })

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${font}" role="img">`,
    "  <title>The copilot-relay status icon and its window, on macOS and on Windows (example numbers)</title>",
    "  <defs>",
    "    <linearGradient id=\"day\" x1=\"0\" y1=\"0\" x2=\"1\" y2=\"1\"><stop offset=\"0\" stop-color=\"#8fc3c9\"/><stop offset=\"1\" stop-color=\"#f0dfae\"/></linearGradient>",
    "    <linearGradient id=\"night\" x1=\"0\" y1=\"0\" x2=\"1\" y2=\"1\"><stop offset=\"0\" stop-color=\"#0f4a54\"/><stop offset=\"1\" stop-color=\"#4a3f2a\"/></linearGradient>",
    "    <filter id=\"shadow\" x=\"-10%\" y=\"-10%\" width=\"120%\" height=\"125%\"><feDropShadow dx=\"0\" dy=\"9\" stdDeviation=\"11\" flood-color=\"#00181c\" flood-opacity=\"0.3\"/></filter>",
    `    <clipPath id="mac"><rect x="${mac.x}" y="${mac.y}" width="${screen.width}" height="${screen.height}" rx="14"/></clipPath>`,
    `    <clipPath id="windows"><rect x="${windows.x}" y="${windows.y}" width="${screen.width}" height="${screen.height}" rx="14"/></clipPath>`,
    "  </defs>",
    "  <g clip-path=\"url(#mac)\">",
    `    <rect x="${mac.x}" y="${mac.y}" width="${screen.width}" height="${screen.height}" fill="url(#day)"/>`,
    `    <rect x="${mac.x}" y="${mac.y}" width="${screen.width}" height="30" fill="${light.bar}"/>`,
    `    ${text("Terminal", mac.x + 18, mac.y + 20, { fill: light.text, weight: 600 })}${text("Shell", mac.x + 88, mac.y + 20, { fill: light.text })}${text("Edit", mac.x + 134, mac.y + 20, { fill: light.text })}`,
    `    <rect x="${mac.x + 234}" y="${mac.y + 3}" width="32" height="24" rx="5" fill="#dbe7e8"/>${logo("running", mac.x + 241, mac.y + 6, 18)}`,
    `    ${wifi(mac.x + 280, mac.y + 9, light.text)}${text("Sat 2 Jan 15:42", mac.x + screen.width - 16, mac.y + 20, { fill: light.text, anchor: "end" })}`,
    `    ${panel(mac.x + screen.width - panelWidth - 16, mac.y + 38, "running", running, light, idle)}`,
    "  </g>",
    "  <g clip-path=\"url(#windows)\">",
    `    <rect x="${windows.x}" y="${windows.y}" width="${screen.width}" height="${screen.height}" fill="url(#night)"/>`,
    `    <rect x="${windows.x}" y="${windows.y + screen.height - 46}" width="${screen.width}" height="46" fill="${dark.bar}"/>`,
    `    <rect x="${windows.x + 264}" y="${windows.y + screen.height - 39}" width="34" height="32" rx="5" fill="#2c3c3f"/>${logo("failing", windows.x + 271, windows.y + screen.height - 33, 20)}`,
    `    ${wifi(windows.x + 312, windows.y + screen.height - 29, dark.text)}${text("15:42", windows.x + screen.width - 16, windows.y + screen.height - 26, { fill: dark.text, size: 11, anchor: "end" })}${text("02/01/2027", windows.x + screen.width - 16, windows.y + screen.height - 11, { fill: dark.text, size: 11, anchor: "end" })}`,
    `    ${panel(windows.x + screen.width - panelWidth - 16, windowsPanelTop, "failing", failing, dark, idle)}`,
    "  </g>",
    `  ${caption("macOS menu bar: all good", mac.x)}`,
    `  ${caption("Windows taskbar: too many requests fail", windows.x)}`,
    "</svg>",
    "",
  ].join("\n")
}

const main = async (): Promise<void> => {
  const target = fileURLToPath(new URL("../.github/assets/status-icon.svg", import.meta.url))
  await fs.writeFile(target, statusIconSvg())
  console.log(`Wrote ${path.relative(process.cwd(), target)}`)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
