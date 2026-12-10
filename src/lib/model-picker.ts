import { costOf, contextOf, type ListedModel } from "./model-listing"
import { boldText, colorText, cutCell, displayWidth, italicText, printableCell } from "./terminal"

// Keep focus outside the green selection. Clip the printable row as a whole before adding SGR.
export const choiceLine = (label: string, focused: boolean, checked: boolean, width: number, marker: string, color: boolean): string => {
  const line = cutCell(`${focused ? ">" : " "} ${printableCell(label)}`, width, marker)
  return checked && line.length > 2 ? line.slice(0, 2) + colorText(line.slice(2), "good", color) : line
}

// The filtered cursor never owns the selection. Only toggling a pick changes its order.
export class ModelPicker {
  private query = ""
  private filtering = false
  private choosingDefault = false
  private defaultCursor = 0
  private cursor = 0
  private notice = ""
  private defaultId: string | undefined
  private picks: string[]
  private readonly names = new Map<string, number>()
  private readonly catalog: ListedModel[]

  constructor(catalog: ListedModel[], selected: readonly string[]) {
    this.catalog = catalog
    this.defaultId = selected[0]
    this.picks = selected.filter((id) => catalog.some((row) => row.id === id))
    for (const { name } of catalog) {
      if (name) {
        this.names.set(name, (this.names.get(name) ?? 0) + 1)
      }
    }
  }

  private visible(): ListedModel[] {
    const query = this.query.toLowerCase()
    return this.catalog.filter((row) => [row.id, row.name ?? ""].some((text) => text.toLowerCase().includes(query)))
  }

  private label(id: string): string {
    const name = this.catalog.find((row) => row.id === id)?.name
    if (!name) {
      return id
    }

    return this.names.get(name) === 1 ? name : `${name} (${id})`
  }

  private promote(id: string): void {
    this.defaultId = id
    this.picks = [id, ...this.picks.filter((pick) => pick !== id)]
  }

  back(): void {
    this.choosingDefault = false
  }

  key(name: string, text = ""): string[] | undefined {
    this.notice = ""
    if (this.filtering) {
      if (name === "return" || name === "escape") {
        this.filtering = false
        if (name === "escape") {
          this.query = ""
        }
      } else if (name === "backspace") {
        this.query = [...this.query].slice(0, -1).join("")
      } else if (text && printableCell(text) === text) {
        this.query += text
      }

      this.cursor = 0
      return
    }

    const visible = this.visible()
    const step = Number(name === "down") - Number(name === "up")
    if (this.choosingDefault) {
      this.defaultCursor = Math.max(0, Math.min(this.picks.length - 1, this.defaultCursor + step))
      if (name === "return") {
        this.promote(this.picks[this.defaultCursor])
      } else {
        return
      }
    } else if (name === "return") {
      if (!this.picks.length) {
        this.notice = "Select at least one model."
        return
      }

      if (!this.picks.includes(this.defaultId ?? "") && this.picks.length > 1) {
        this.choosingDefault = true
        this.defaultCursor = 0
        return
      }
    } else {
      this.cursor = Math.max(0, Math.min(visible.length - 1, this.cursor + step))
      const id = visible[this.cursor]?.id
      if (name === "space" && id !== undefined) {
        if (this.picks.includes(id)) {
          this.picks = this.picks.filter((pick) => pick !== id)
          if (id === this.defaultId) {
            this.defaultId = undefined
          }
        } else {
          this.picks.push(id)
        }
      } else if (name === "d" && id && this.picks.includes(id)) {
        this.promote(id)
      } else if (text === "/") {
        this.filtering = true
        this.query = ""
        this.cursor = 0
      }

      return
    }

    this.defaultId = this.picks[0]

    return [...this.picks]
  }

  lines(width: number, height: number, unicode: boolean, color = false): string[] {
    const rows = this.choosingDefault ? this.picks : this.visible().map((row) => row.id)
    const cursor = this.choosingDefault ? this.defaultCursor : this.cursor
    const focused = this.catalog.find((row) => row.id === rows[cursor])
    const canPromote = !this.filtering && !this.choosingDefault && focused && this.picks.includes(focused.id)
    const count = Math.max(1, height - 9 - Number(Boolean(canPromote)))
    const start = Math.max(0, Math.min(rows.length - count, cursor - Math.floor(count / 2)))
    const marker = unicode ? "…" : ">"
    const cut = (text: string) => cutCell(printableCell(text), width, marker)
    const hint = (text: string) => italicText(cut(text), color)
    const lines = [boldText(cut(this.choosingDefault ? "Choose the default" : "Select models"), color), cut(`Filter: ${this.query || "(all)"}`)]
    for (const [index, id] of rows.slice(start, start + count).entries()) {
      const position = this.picks.indexOf(id) + 1
      const checked = position > 0
      const badge = id === this.defaultId ? " [default]" : ""
      lines.push(choiceLine(`${checked ? `[x] #${position}` : "[ ]"}${badge} ${this.label(id)}`, start + index === cursor, checked, width, marker, color))
    }

    if (focused) {
      const cost = `Cost: ${costOf(focused, unicode)}`
      const context = `Context: ${contextOf(focused, unicode)}`
      const metadata = `${cost}  ${context}`
      lines.push(cut(`ID: ${focused.id}`), ...(displayWidth(metadata) <= width ? [metadata] : [cost, context]).map(cut))
    } else {
      lines.push(cut("No matching models."))
    }

    if (this.notice) {
      lines.push(colorText(cut(this.notice), "warning", color))
    }

    if (this.filtering) {
      lines.push(hint("Type to filter; Enter to browse."))
    } else if (this.choosingDefault) {
      lines.push(hint("Up/Down: move  Enter: choose"))
    } else {
      lines.push(hint("Up/Down: move  Space: toggle"), hint("/: filter  Enter: review"))
      if (canPromote) {
        lines.push(hint("d: make default"))
      }
    }

    lines.push(hint("Ctrl-C: cancel"))

    return lines
  }
}
