// The icon in the macOS menu bar and its window, run by the osascript that macOS has built in.
// It draws what the relay writes to status-icon.json; src/lib/status-icon.ts explains the two sides.
//
// Arguments: the file, the id this helper must find in it, and the Node and the script that the
// buttons run. `--render <png> [dark] [idle]` draws the window to a picture instead, for the tests.
ObjC.import("Cocoa")
ObjC.bindFunction("kill", ["int", ["int", "int"]])

const pollSeconds = 5
// The relay writes at least every 30 seconds. Counted in polls, so a sleeping Mac is no failure.
const maxUnchangedPolls = 18
const confirmSeconds = 4
const width = 380
const nameWidth = 184
const chartLeft = 204
const cacheLeft = 312
const margin = 16
const rowHeight = 54
const idleRowHeight = 34
const maxVisibleRows = 7
const defaultRange = "1h"

const words = { running: "Running", failing: "Too many failures", stopped: "Stopped" }
const logoColors = {
  running: ["#007A87", "#FFFFFF", "#FFD23F"],
  failing: ["#C8321F", "#FFFFFF", "#FFD23F"],
  stopped: ["#7C8A8E", "#E4EAEB", "#A9B4B7"],
}
const themes = {
  light: { good: "#1C8A4C", bad: "#C8321F", cache: "#007A87", area: "#D8ECEE", track: "#DBE6E7", muted: "#5A6C71", ground: "#FFFFFF" },
  dark: { good: "#58CF8A", bad: "#FF7A66", cache: "#4CC0CB", area: "#20464B", track: "#3A4C50", muted: "#A0B2B5", ground: "#1D2A2D" },
}

let file
let id
let node
let entry
let statusItem
let popover
let controller
let text = ""
let data
let unchangedPolls = 0
let state = ""
let range = defaultRange
let showsIdle = false
// A command that waits for its second click, and one that runs.
let armed
let running
let closedAt = 0
// Drawn last, so the window is rebuilt only when something it shows changed.
let drawn = ""

const seconds = () => $.NSProcessInfo.processInfo.systemUptime

const readText = (path) => {
  const content = $.NSString.stringWithContentsOfFileEncodingError(path, 4, null)
  return content.isNil() ? undefined : content.js
}

const hexColor = (hex) => {
  const value = parseInt(hex.slice(1), 16)
  return $.NSColor.colorWithSRGBRedGreenBlueAlpha((value >> 16) / 255, (value >> 8 & 255) / 255, (value & 255) / 255, 1)
}

const svgImage = (svg, imageWidth, imageHeight) => {
  const image = $.NSImage.alloc.initWithData($(svg).dataUsingEncoding(4))
  image.size = $.NSMakeSize(imageWidth, imageHeight)
  return image
}

const logoImage = (name) => {
  const [tile, letter, dot] = logoColors[name]
  return svgImage(`<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><rect width="128" height="128" rx="29" fill="${tile}"/><path d="M37 98V46a14 14 0 0 1 14-14H70a20 20 0 0 1 0 40H58L73 88" fill="none" stroke="${letter}" stroke-width="13" stroke-linecap="round" stroke-linejoin="round"/><circle cx="91" cy="98" r="11" fill="${dot}"/></svg>`, 18, 18)
}

const chartSvg = (model, theme) => {
  const points = model.points.map((height, index) => [4 + index * 96 / (model.points.length - 1), 27 - height * 21])
  const line = points.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ")
  const marks = points
    .filter((_, index) => model.marks[index])
    .map(([x, y]) => `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.4" fill="${theme.bad}" stroke="${theme.ground}" stroke-width="1.2"/>`)
    .join("")
  return `<svg xmlns="http://www.w3.org/2000/svg" width="104" height="32" viewBox="0 0 104 32"><polygon points="4,27 ${line} 100,27" fill="${theme.area}"/><polyline points="${line}" fill="none" stroke="${theme.cache}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>${marks}</svg>`
}

// AppKit measures from the bottom. The window is built from the top, so a flipped view holds it.
const flippedView = (viewWidth, height) => $.RelayIconView.alloc.initWithFrame($.NSMakeRect(0, 0, viewWidth, height))

// The initializers that take text are missing in JavaScript, so text is added to an empty one.
const styledText = (parts, size) => {
  const full = $.NSMutableAttributedString.alloc.init
  for (const { content, color, weight = 0 } of parts) {
    const range = $.NSMakeRange(Number(full.length), content.length)
    full.mutableString.appendString(content)
    full.addAttributeValueRange("NSFont", $.NSFont.monospacedDigitSystemFontOfSizeWeight(size, weight), range)
    full.addAttributeValueRange("NSColor", color, range)
  }

  return full
}

const addText = (view, parts, x, y, textWidth, { size = 13, isRight = false } = {}) => {
  const full = styledText(parts, size)
  const label = $.NSTextField.labelWithAttributedString(full)
  label.lineBreakMode = $.NSLineBreakByTruncatingMiddle
  label.usesSingleLineMode = true
  // A label keeps two points free at each side. Styled text ignores the label's alignment.
  const shift = isRight ? Math.max(0, textWidth - Math.ceil(full.size.width)) : 0
  label.frame = $.NSMakeRect(x - 2 + shift, y, textWidth + 4 - shift, Math.ceil(size * 1.35))
  view.addSubview(label)
  return label
}

const addLine = (view, y, x = 0) => {
  const line = $.NSBox.alloc.initWithFrame($.NSMakeRect(x, y, width - x * 2, 1))
  line.boxType = $.NSBoxSeparator
  view.addSubview(line)
}

const addBar = (view, x, y, barWidth, color) => {
  const bar = $.NSBox.alloc.initWithFrame($.NSMakeRect(x, y, barWidth, 4))
  bar.boxType = $.NSBoxCustom
  bar.borderWidth = 0
  bar.cornerRadius = 2
  bar.fillColor = color
  view.addSubview(bar)
}

const addButton = (view, title, action, x, y, color) => {
  const button = $.NSButton.buttonWithTitleTargetAction(title, controller, action)
  button.bordered = false
  button.attributedTitle = styledText([{ content: title, color, weight: 0.23 }], 12)
  button.sizeToFit
  const buttonWidth = button.frame.size.width
  button.frame = $.NSMakeRect(x, y, buttonWidth, 24)
  view.addSubview(button)
  return buttonWidth
}

const addModel = (view, model, y, theme) => {
  const label = $.NSColor.labelColor
  const muted = $.NSColor.secondaryLabelColor
  const isIdle = model.requests === ""
  const name = addText(view, [{ content: model.name, color: isIdle ? muted : label, weight: isIdle ? 0 : 0.3 }], margin, y + (isIdle ? 8 : 9), isIdle ? cacheLeft - margin * 2 : nameWidth)
  name.toolTip = model.id
  if (!isIdle) {
    const failed = model.failed === "" ? [] : [{ content: " · ", color: muted }, { content: model.failed, color: hexColor(theme.bad), weight: 0.3 }]
    addText(view, [{ content: model.requests, color: muted }, ...failed], margin, y + 28, nameWidth, { size: 12 })
    const chart = $.NSImageView.alloc.initWithFrame($.NSMakeRect(chartLeft - 4, y + 11, 104, 32))
    chart.image = svgImage(chartSvg(model, theme), 104, 32)
    view.addSubview(chart)
  }

  const color = model.cache === "N/A" ? muted : hexColor(theme.cache)
  const size = isIdle ? 13 : 16
  addText(view, [{ content: model.cache, color, weight: isIdle ? 0 : 0.3 }], cacheLeft, y + (isIdle ? 8 : 16), width - margin - cacheLeft, { size, isRight: true })
}

const addModels = (view, models, y, height, theme, { lines }) => {
  const visible = Math.min(models.length, maxVisibleRows)
  const list = flippedView(width, models.length * height)
  models.forEach((model, index) => {
    if (lines) {
      addLine(list, index * height, margin)
    }

    addModel(list, model, index * height, theme)
  })

  const scroll = $.NSScrollView.alloc.initWithFrame($.NSMakeRect(0, y, width, visible * height))
  scroll.drawsBackground = false
  scroll.hasVerticalScroller = models.length > visible
  scroll.autohidesScrollers = true
  scroll.documentView = list
  scroll.alphaValue = state === "stopped" ? 0.62 : 1
  view.addSubview(scroll)
  return y + visible * height
}

const currentRange = () => data.ranges.find(({ key }) => key === range) ?? data.ranges.find(({ key }) => key === defaultRange)

const buildView = (isDark) => {
  const theme = themes[isDark ? "dark" : "light"]
  const label = $.NSColor.labelColor
  const muted = $.NSColor.secondaryLabelColor
  const { models, idle, idleLabel, requests, failed, label: rangeLabel } = currentRange()
  const visibleRows = (rows, height) => Math.min(rows.length, maxVisibleRows) * height
  const height = 44 + (models.length > 0 ? 20 : 0) + visibleRows(models, rowHeight)
    + (idle.length > 0 ? 34 : 0) + (showsIdle ? visibleRows(idle, idleRowHeight) : 0) + 48 + 36
  const view = flippedView(width, height)

  const dot = $.NSImageView.alloc.initWithFrame($.NSMakeRect(margin, 16, 12, 12))
  const dots = {
    running: `<circle cx="6" cy="6" r="4.500" fill="${theme.good}"/>`,
    failing: `<rect x="1.500" y="1.500" width="9" height="9" rx="1" fill="${theme.bad}" transform="rotate(45 6 6)"/>`,
    stopped: `<circle cx="6" cy="6" r="3.700" fill="none" stroke="${theme.muted}" stroke-width="2"/>`,
  }
  dot.image = svgImage(`<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 12 12">${dots[state]}</svg>`, 12, 12)
  view.addSubview(dot)
  addText(view, [{ content: running ?? words[state], color: label, weight: 0.3 }], margin + 18, 13, 150, { size: 14 })
  const totals = requests === "" ? [{ content: "N/A", color: muted }] : [{ content: requests, color: muted }]
  if (failed !== "") {
    totals.push({ content: " · ", color: muted }, { content: failed, color: hexColor(theme.bad), weight: 0.3 })
  }

  addText(view, totals, 180, 14, width - margin - 180, { size: 12, isRight: true })

  let y = 44
  if (models.length > 0) {
    addText(view, [{ content: "Model", color: muted }], margin, y, 100, { size: 11 })
    addText(view, [{ content: "Requests", color: muted }], chartLeft, y, 90, { size: 11 })
    addText(view, [{ content: "Cache", color: muted }], cacheLeft, y, width - margin - cacheLeft, { size: 11, isRight: true })
    y = addModels(view, models, y + 20, rowHeight, theme, { lines: true })
  }

  if (idle.length > 0) {
    addLine(view, y)
    const toggle = $.NSButton.buttonWithTitleTargetAction(" " + idleLabel, controller, "toggleIdle:")
    toggle.bordered = false
    toggle.image = $.NSImage.imageWithSystemSymbolNameAccessibilityDescription(showsIdle ? "chevron.down" : "chevron.right", $())
      toggle.imagePosition = $.NSImageLeft
    toggle.alignment = $.NSTextAlignmentLeft
    toggle.font = $.NSFont.systemFontOfSize(12)
    toggle.contentTintColor = muted
    toggle.frame = $.NSMakeRect(margin - 2, y + 5, width - margin * 2, 24)
    view.addSubview(toggle)
    y += 34
    if (showsIdle) {
      y = addModels(view, idle, y, idleRowHeight, theme, { lines: false })
    }
  }

  addLine(view, y)
  addText(view, [{ content: "Copilot quota left", color: muted }], margin, y + 10, 150, { size: 12 })
  addText(view, [{ content: data.quota?.text ?? "N/A", color: data.quota ? label : muted, weight: data.quota ? 0.3 : 0 }], 170, y + 10, width - margin - 170, { size: 12, isRight: true })
  if (data.quota) {
    addBar(view, margin, y + 32, width - margin * 2, hexColor(theme.track))
    addBar(view, margin, y + 32, Math.max(4, (width - margin * 2) * data.quota.left), hexColor(theme.muted))
  }

  y += 48
  addLine(view, y)
  let x = margin - 2
  const red = hexColor(theme.bad)
  const commands = state === "stopped" ? [["Start", "start:"]] : [["Restart", "restart:"], ["Stop", "stop:"]]
  for (const [title, action] of commands) {
    const isArmed = armed?.action === action
    x += addButton(view, isArmed ? `${title} now?` : title, action, x, y + 6, isArmed ? red : label) + 12
  }

  addButton(view, "Logs", "openLogs:", x, y + 6, label)
  const ranges = $.NSPopUpButton.alloc.initWithFramePullsDown($.NSMakeRect(0, 0, 140, 24), false)
  ranges.bordered = false
  ranges.font = $.NSFont.systemFontOfSizeWeight(12, 0.23)
  for (const { label: title } of data.ranges) {
    ranges.addItemWithTitle(title)
  }

  ranges.selectItemWithTitle(rangeLabel)
  ranges.target = controller
  ranges.action = "chooseRange:"
  ranges.synchronizeTitleAndSelectedItem
  const rangeWidth = styledText([{ content: rangeLabel, color: label, weight: 0.23 }], 12).size.width + 32
  ranges.frame = $.NSMakeRect(width - margin - rangeWidth + 6, y + 6, rangeWidth, 24)
  view.addSubview(ranges)
  return view
}

const isDarkView = () => $.NSApplication.sharedApplication.effectiveAppearance.name.js.includes("Dark")

const draw = () => {
  const visible = JSON.stringify([state, currentRange(), data.ranges.length, data.quota, showsIdle, armed?.action, running, isDarkView()])
  if (visible !== drawn) {
    drawn = visible
    const view = buildView(isDarkView())
    popover.contentViewController.view = view
    popover.contentSize = view.frame.size
  }
}

const showState = (next) => {
  if (next === state) {
    return
  }

  state = next
  running = undefined
  armed = undefined
  const image = logoImage(state)
  image.accessibilityDescription = `Copilot Relay: ${words[state]}`
  statusItem.button.image = image
  statusItem.button.toolTip = `Copilot Relay: ${words[state]}`
}

// True while the file still belongs to this helper. Another relay's helper replaces this one.
const readState = () => {
  const next = readText(file)
  if (next === undefined) {
    return false
  }

  if (next === text) {
    unchangedPolls++
  } else {
    const parsed = JSON.parse(next)
    if (parsed.id !== id) {
      return false
    }

    text = next
    data = parsed
    unchangedPolls = 0
  }

  return true
}

const poll = () => {
  if (!readState()) {
    $.NSApplication.sharedApplication.terminate(null)
    return
  }

  const isAlive = $.kill(data.pid, 0) === 0 && unchangedPolls < maxUnchangedPolls
  showState(isAlive ? data.state : "stopped")
  if (armed && seconds() > armed.until) {
    armed = undefined
  }

  // A closed window costs nothing: it is built when it opens.
  if (popover.shown) {
    draw()
  }
}

const runCommand = (command, progress) => {
  // The relay may have been replaced since the last poll; the click was not meant for the new one.
  if (!readState()) {
    return
  }

  const task = $.NSTask.alloc.init
  const environment = ObjC.deepUnwrap($.NSProcessInfo.processInfo.environment)
  // The job's own PATH has no Node, and a restart looks it up there.
  environment.PATH = `${node.replace(/\/[^/]*$/, "")}:${environment.PATH ?? "/usr/bin:/bin"}`
  task.launchPath = node
  task.arguments = $([entry, ...command])
  task.environment = $(environment)
  task.standardInput = $.NSFileHandle.fileHandleWithNullDevice
  task.standardOutput = $.NSFileHandle.fileHandleWithNullDevice
  task.standardError = $.NSFileHandle.fileHandleWithNullDevice
  // Never waited for here: a wait runs this timer again inside itself.
  task.launch
  running = progress
}

// Restart and Stop cut the answers that are running, so they need a second click.
const confirm = (action, command, progress) => {
  if (armed?.action === action && seconds() <= armed.until) {
    armed = undefined
    runCommand(command, progress)
  } else {
    armed = { action, until: seconds() + confirmSeconds }
  }

  draw()
}

const logPath = () => {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, "0")
  const folder = file.replace(/[^/]*$/, "logs")
  const today = `${folder}/copilot-relay.${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.log`
  return $.NSFileManager.defaultManager.fileExistsAtPath(today) ? today : folder
}

const rangeFile = () => file.replace(/\.json$/, "-range")

const handlers = {
  "poll:": () => poll(),
  "toggle:": () => {
    // The click that closes an open window also arrives here.
    if (popover.shown || seconds() - closedAt < 0.3) {
      popover.close
      return
    }

    poll()
    draw()
    popover.showRelativeToRectOfViewPreferredEdge(statusItem.button.bounds, statusItem.button, $.NSMinYEdge)
    // Only an active program is told of a click elsewhere, which closes the window.
    $.NSApplication.sharedApplication.activateIgnoringOtherApps(true)
  },
  "popoverDidClose:": () => {
    closedAt = seconds()
    armed = undefined
    // Gives the window's memory back until it opens again.
    drawn = ""
    popover.contentViewController = $.NSViewController.alloc.init
    popover.contentViewController.view = flippedView(1, 1)
  },
  "toggleIdle:": () => {
    showsIdle = !showsIdle
    draw()
  },
  "restart:": () => confirm("restart:", ["restart"], "Restarting…"),
  "stop:": () => confirm("stop:", ["stop"], "Stopping…"),
  "start:": () => {
    runCommand(["start", "--background"], "Starting…")
    draw()
  },
  "openLogs:": () => {
    $.NSWorkspace.sharedWorkspace.openURL($.NSURL.fileURLWithPath(logPath()))
    popover.close
  },
  "chooseRange:": (sender) => {
    range = data.ranges[Number(sender.indexOfSelectedItem)].key
    $(range).writeToFileAtomicallyEncodingError(rangeFile(), true, 4, null)
    draw()
  },
}

const registerClasses = () => {
  ObjC.registerSubclass({
    name: "RelayIconView",
    superclass: "NSView",
    methods: { isFlipped: () => true },
  })
  ObjC.registerSubclass({
    name: "RelayIconController",
    methods: Object.fromEntries(Object.entries(handlers).map(([name, implementation]) =>
      [name, { types: ["void", ["id"]], implementation }])),
  })
}

const render = (target, options) => {
  state = $.kill(data.pid, 0) === 0 ? data.state : "stopped"
  showsIdle = options.includes("idle")
  const isDark = options.includes("dark")
  const view = buildView(isDark)
  const window = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer(view.frame, 0, 2, false)
  window.appearance = $.NSAppearance.appearanceNamed(isDark ? "NSAppearanceNameDarkAqua" : "NSAppearanceNameAqua")
  const ground = $.NSBox.alloc.initWithFrame(view.frame)
  ground.boxType = $.NSBoxCustom
  ground.borderWidth = 0
  ground.contentViewMargins = $.NSMakeSize(0, 0)
  ground.fillColor = hexColor(themes[isDark ? "dark" : "light"].ground)
  ground.addSubview(view)
  window.contentView = ground
  const picture = ground.bitmapImageRepForCachingDisplayInRect(ground.bounds)
  ground.cacheDisplayInRectToBitmapImageRep(ground.bounds, picture)
  picture.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $()).writeToFileAtomically(target, true)
}

function run(args) {
  [file, id, node, entry] = args
  const app = $.NSApplication.sharedApplication
  // An accessory: no Dock icon and no menu of its own.
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory)
  registerClasses()
  controller = $.RelayIconController.alloc.init
  range = readText(rangeFile())?.trim() ?? defaultRange
  if (!readState()) {
    return
  }

  if (args[4] === "--render") {
    render(args[5], args.slice(6))
    return
  }

  statusItem = $.NSStatusBar.systemStatusBar.statusItemWithLength($.NSSquareStatusItemLength)
  statusItem.button.target = controller
  statusItem.button.action = "toggle:"
  popover = $.NSPopover.alloc.init
  popover.behavior = $.NSPopoverBehaviorTransient
  popover.animates = false
  popover.delegate = controller
  popover.contentViewController = $.NSViewController.alloc.init
  poll()
  const timer = $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(pollSeconds, controller, "poll:", $(), true)
  // Lets macOS wake the processor for several programs at once.
  timer.tolerance = pollSeconds / 2
  app.run
}
