import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

// Why: wiki/ is the only in-repo documentation tree and the source for the
// GitHub Wiki tab. This suite pins the structural contract that makes that
// true -- flatness, EN/ZH parity, resolvable links, a publish transform that
// leaves no broken link behind, and Commands pages that cover every command. It
// checks emitted setup links against the published guides. Command definitions
// are parsed with the TypeScript compiler API; Python runs with an isolated home.
const repoRoot = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "../..")
const wikiDir = path.join(repoRoot, "wiki")

const listWikiEntries = (): fs.Dirent[] =>
  fs.readdirSync(wikiDir, { withFileTypes: true })

const wikiPages = (): string[] =>
  listWikiEntries()
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .sort()

const readPage = (name: string): string =>
  fs.readFileSync(path.join(wikiDir, name), "utf8")

// Why: the docs/ tree is gone, so nothing tracked may point a reader at it.
// External URLs are stripped first so docs.anthropic.com and docs.github.com --
// including path segments like /en/docs/claude-code -- survive untouched.
const stripUrls = (line: string): string => line.replace(/https?:\/\/\S+/g, "")
const internalDocsReferencePattern = /(?<![\w.])docs\/[A-Za-z0-9._-]/

test("docs/ directory no longer exists", () => {
  assert.equal(
    fs.existsSync(path.join(repoRoot, "docs")),
    false,
    "docs/ must be deleted; wiki/ is the only in-repo documentation tree",
  )
})

test("wiki/ is flat", () => {
  const directories = listWikiEntries()
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)

  assert.deepEqual(
    directories,
    [],
    "wiki/ must stay flat: the publish workflow only copies top-level wiki/*.md",
  )
})

test("every EN page has a ZH counterpart and vice versa", () => {
  const pages = wikiPages()
  const english = pages
    .filter((name) => name.startsWith("EN-"))
    .map((name) => name.slice("EN-".length))
  const chinese = pages
    .filter((name) => name.startsWith("ZH-"))
    .map((name) => name.slice("ZH-".length))

  assert.deepEqual(
    english,
    chinese,
    "English and 中文 pages must stay synchronized as matching pairs",
  )
})

test("Cloud Agent guides explain draft enrollment", () => {
  const english = readPage("EN-Cloud-Agent.md").split("### 6. Let Copilot follow up")[1]?.split("### 7.")[0] ?? ""
  const chinese = readPage("ZH-Cloud-Agent.md").split("### 6. 让 Copilot 跟进")[1]?.split("### 7.")[0] ?? ""

  assert.match(english, /If a draft is not enrolled, it is enrolled after you mark it ready for review\./)
  assert.match(english, /To start earlier, select \*\*Watch and fix\*\* on the draft\./)
  assert.match(chinese, /如果草稿没有加入，标记为可以审查后就会加入。/)
  assert.match(chinese, /要提前开始，请在草稿上选择 \*\*Watch and fix\*\*。/)
})

test("the consolidated documentation pages exist in both languages", () => {
  const pages = new Set(wikiPages())

  for (const required of [
    "EN-Architecture.md",
    "ZH-Architecture.md",
    "EN-Internals.md",
    "ZH-Internals.md",
    "EN-Development.md",
    "ZH-Development.md",
    "EN-Cloud-Agent.md",
    "ZH-Cloud-Agent.md",
    "EN-Logging-Troubleshooting.md",
    "ZH-Logging-Troubleshooting.md",
    "EN-How-It-Works.md",
    "ZH-How-It-Works.md",
    "EN-Configuration.md",
    "ZH-Configuration.md",
    "EN-Commands.md",
    "ZH-Commands.md",
    "EN-Prompt-Caching.md",
    "ZH-Prompt-Caching.md",
    "EN-Codex.md",
    "ZH-Codex.md",
    "EN-Copilot-App.md",
    "ZH-Copilot-App.md",
    "EN-Models.md",
    "ZH-Models.md",
    "README.md",
  ]) {
    assert.ok(pages.has(required), `wiki/${required} must exist`)
  }
})

// The Commands pages are the reference for every command and option.
const sourceFile = (file: string): ts.SourceFile =>
  ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true)

// The key of an object literal property, or undefined for a spread or a computed key.
const propertyKey = (property: ts.ObjectLiteralElementLike): string | undefined => {
  if (ts.isSpreadAssignment(property)) {
    return undefined
  }

  if (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) {
    return property.name.text
  }

  return undefined
}

// A spread or a computed key could supply the property under a name this cannot read, so the
// lookup fails rather than report the property missing.
const findProperty = (
  object: ts.ObjectLiteralExpression,
  name: string,
): ts.ObjectLiteralElementLike | undefined => {
  if (object.properties.some((property) => propertyKey(property) === undefined)) {
    throw new Error(`${object.getSourceFile().fileName}: an object literal has a spread or a computed key`)
  }

  return object.properties.find((property) => propertyKey(property) === name)
}

// The object literal passed to citty's defineCommand; each command file makes exactly one call.
const commandDefinition = (file: string): ts.ObjectLiteralExpression => {
  const found: ts.ObjectLiteralExpression[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "defineCommand") {
      const argument = node.arguments[0]
      if (argument === undefined || !ts.isObjectLiteralExpression(argument)) {
        throw new Error(`${file}: defineCommand takes an object literal`)
      }

      found.push(argument)
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile(file))
  if (found.length !== 1) {
    throw new Error(`${file}: expected one defineCommand call, found ${found.length}`)
  }

  return found[0]
}

// The module a command's loader imports: the ./name in async () => (await import("./name")).name.
const importedModule = (loader: ts.Node): string | undefined => {
  if (ts.isCallExpression(loader) && loader.expression.kind === ts.SyntaxKind.ImportKeyword) {
    const [specifier] = loader.arguments
    return specifier !== undefined && ts.isStringLiteral(specifier) ? specifier.text : undefined
  }

  return ts.forEachChild(loader, importedModule)
}

const isBooleanLiteral = (node: ts.Expression): boolean =>
  node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword

// How citty's --help names each option and positional argument of a command: an option as
// --name; a positional as <NAME>, or [NAME] when it is optional (required: false or a default).
const argumentLabels = (file: string): string[] => {
  const args = findProperty(commandDefinition(file), "args")
  if (args === undefined) {
    return []
  }

  if (!ts.isPropertyAssignment(args) || !ts.isObjectLiteralExpression(args.initializer)) {
    throw new Error(`${file}: args must be an object literal`)
  }

  return args.initializer.properties.map((property) => {
    const name = propertyKey(property)
    if (name === undefined || !ts.isPropertyAssignment(property) || !ts.isObjectLiteralExpression(property.initializer)) {
      throw new Error(`${file}: each argument must be a named object literal`)
    }

    const argumentType = findProperty(property.initializer, "type")
    if (argumentType === undefined || !ts.isPropertyAssignment(argumentType) || !ts.isStringLiteral(argumentType.initializer)) {
      throw new Error(`${file}: argument ${name} needs a literal type`)
    }

    if (argumentType.initializer.text !== "positional") {
      return `--${name}`
    }

    const required = findProperty(property.initializer, "required")
    if (required !== undefined && (!ts.isPropertyAssignment(required) || !isBooleanLiteral(required.initializer))) {
      throw new Error(`${file}: argument ${name} needs a literal required`)
    }

    const hasDefault = findProperty(property.initializer, "default") !== undefined
    const markedOptional = required !== undefined
      && ts.isPropertyAssignment(required)
      && required.initializer.kind === ts.SyntaxKind.FalseKeyword

    return hasDefault || markedOptional ? `[${name.toUpperCase()}]` : `<${name.toUpperCase()}>`
  })
}

// The commands src/main.ts registers, by name, each with its argument labels.
const registeredCommands = (): Map<string, string[]> => {
  const mainFile = path.join(repoRoot, "src", "main.ts")
  const subCommands = findProperty(commandDefinition(mainFile), "subCommands")
  if (subCommands === undefined || !ts.isPropertyAssignment(subCommands) || !ts.isObjectLiteralExpression(subCommands.initializer)) {
    throw new Error("src/main.ts: subCommands must be an object literal")
  }

  const commands = new Map<string, string[]>()
  for (const property of subCommands.initializer.properties) {
    const name = propertyKey(property)
    const module = importedModule(property)
    if (name === undefined || module === undefined) {
      throw new Error("src/main.ts: each command must be a named property that imports its module")
    }

    commands.set(name, argumentLabels(path.join(repoRoot, "src", `${module}.ts`)))
  }

  return commands
}

// Each "## `name`" section of a Commands page, by command name.
const commandSections = (body: string): Map<string, string> => {
  const sections = new Map<string, string>()
  for (const section of body.split(/^## /m).slice(1)) {
    const heading = section.split("\n", 1)[0]
    const match = /^`([a-z]+)`\s*$/.exec(heading)
    if (match?.[1] === undefined) {
      continue
    }

    assert.equal(sections.has(match[1]), false, `the ${match[1]} section appears twice`)
    sections.set(match[1], section)
  }

  return sections
}

test("each Commands page documents every registered command and its options", () => {
  const commands = registeredCommands()

  assert.ok(commands.size > 0, "src/main.ts must register commands")
  for (const page of ["EN-Commands.md", "ZH-Commands.md"]) {
    const sections = commandSections(readPage(page))

    assert.deepEqual(
      [...sections.keys()].sort(),
      [...commands.keys()].sort(),
      `wiki/${page} must have one section for each command src/main.ts registers`,
    )

    for (const [name, labels] of commands) {
      for (const label of labels) {
        assert.ok(
          sections.get(name)?.includes(`\`${label}\``),
          `wiki/${page} must name ${label} in the ${name} section`,
        )
      }
    }
  }
})

test("both Commands guides cover the nested selector's declared options", () => {
  const labels = argumentLabels(path.join(repoRoot, "src", "models-select.ts"))
  for (const language of ["EN", "ZH"]) {
    const section = commandSections(readPage(`${language}-Commands.md`)).get("models")!
    assert(section.includes("models select"))
    for (const label of labels) {
      assert(section.includes(`\`${label}\``), `${language} models select: ${label}`)
    }
  }
})

test("the Commands coverage check reads literal definitions and rejects shapes it cannot read", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "relay-commands-"))
  const write = (name: string, definition: string): string => {
    const file = path.join(directory, name)
    fs.writeFileSync(file, `import { defineCommand } from "citty"\nexport const command = defineCommand(${definition})\n`)
    return file
  }

  try {
    assert.deepEqual(
      argumentLabels(write("literal.ts", `{ args: { extra: { type: "boolean" }, target: { type: "positional", required: true }, search: { type: "positional", required: false }, since: { type: "positional", default: "1d" } } }`)),
      ["--extra", "<TARGET>", "[SEARCH]", "[SINCE]"],
    )

    assert.throws(() => argumentLabels(write("outer-spread.ts", `{ ...{ args: { extra: { type: "boolean" } } } }`)), /spread or a computed key/)
    assert.throws(() => argumentLabels(write("computed-key.ts", `{ ["args"]: { extra: { type: "boolean" } } }`)), /spread or a computed key/)
    assert.throws(() => argumentLabels(write("args-spread.ts", `{ args: { ...{ extra: { type: "boolean" } } } }`)), /named object literal/)
    assert.throws(() => argumentLabels(write("option-spread.ts", `{ args: { extra: { ...{ type: "boolean" } } } }`)), /spread or a computed key/)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3")

// Execute production publishing code, never a second copy of its transform.
const runWikiScript = (script: string, args: string[], home: string): void => {
  const result = spawnSync(python, [path.join(repoRoot, "scripts", script), ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONIOENCODING: "utf-8",
      PYTHONUTF8: "1",
    },
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
}

test("wiki publishing preserves code examples and verifies real navigation fixtures", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "relay-wiki-fixtures-"))

  try {
    runWikiScript("publish-wiki_tests.py", [], home)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

// Build validates source .md links, flat targets and no cross-page anchors;
// verify checks the extensionless published targets using that same code parser.
test("the actual publish script validates navigation and every terminal setup link", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "relay-wiki-publish-"))
  const destination = path.join(home, "wiki")
  fs.mkdirSync(destination)

  try {
    runWikiScript("publish-wiki.py", ["build", wikiDir, destination], home)
    assert.ok(fs.existsSync(path.join(destination, "Home.md")))
    assert.equal(fs.existsSync(path.join(destination, "README.md")), false)

    runWikiScript("publish-wiki.py", ["verify", destination], home)
    const { renderSetupReport } = await import("../../src/setup")
    const { setupTargets } = await import("../../src/lib/client-setup")
    for (const target of setupTargets) {
      const lines = renderSetupReport([{ target, path: "", status: "unchanged" }], "localhost")
      const [address] = lines.filter((line) => line.startsWith("https://"))
      const link = /^https:\/\/github\.com\/D0n9X1n\/copilot-relay\/wiki\/(EN-[\w-]+)#([a-z0-9-]+)$/.exec(address)
      assert(link, `missing project Wiki destination for ${target}`)
      const page = fs.readFileSync(path.join(destination, `${link[1]}.md`), "utf8")
      // All CLI link destinations use plain, unique English headings, with no slug punctuation.
      const headings = [...page.matchAll(/^#{2,3} ([A-Za-z0-9 ]+)\r?$/gm)].map((match) => match[1].toLowerCase().replaceAll(" ", "-"))
      assert.equal(headings.filter((slug) => slug === link[2]).length, 1, address)
      assert.ok(page.includes(`](ZH-${link[1].slice(3)})`), `no published Chinese counterpart on ${address}`)
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("wiki workflow and verification guides use the shared publishing script", () => {
  const workflow = fs.readFileSync(path.join(repoRoot, ".github/workflows/publish-wiki.yml"), "utf8")

  assert.match(workflow, /"scripts\/publish-wiki\.py"/)
  assert.match(workflow, /"scripts\/publish-wiki_tests\.py"/)
  assert.match(workflow, /actions\/setup-python@/)
  assert.match(workflow, /python3 scripts\/publish-wiki\.py build wiki wiki-repo/)
  assert.match(workflow, /python3 scripts\/publish-wiki\.py verify wiki-repo/)
  assert.doesNotMatch(workflow, /sed -i|find wiki-repo|cp wiki\/\*\.md/)

  for (const name of ["CLAUDE.md", "wiki/EN-Development.md", "wiki/ZH-Development.md"]) {
    const body = fs.readFileSync(path.join(repoRoot, name), "utf8")
    assert.ok(body.includes("python3 scripts/publish-wiki.py verify /tmp/relay-wiki"), name)
    assert.doesNotMatch(body, /grep -rn/, name)
  }
})

// The style rules live in prose and in a test; every guide must name the enforcing test.
test("contributor guides point at the test that enforces the code style", () => {
  for (const name of ["CLAUDE.md", "wiki/EN-Development.md", "wiki/ZH-Development.md"]) {
    const body = fs.readFileSync(path.join(repoRoot, name), "utf8")
    assert.ok(body.includes("tests/unit/code-style.test.ts"), `${name} does not name the enforcing test`)
  }
})

test("paired architecture guides use Mermaid for overview, request, and lifecycle flows", () => {
  for (const language of ["EN", "ZH"]) {
    const architecture = readPage(`${language}-Architecture.md`)
    const overview = readPage(`${language}-How-It-Works.md`)

    // A checkout may carry either line ending, so each page is checked as LF and as CRLF.
    for (const body of [architecture, overview].flatMap(text => [
      text.replace(/\r\n/g, "\n"), text.replace(/\r?\n/g, "\r\n"),
    ])) {
      assert.match(body, /```mermaid\r?\nflowchart/)
      assert.match(body, /```mermaid\r?\nsequenceDiagram/)
      assert.doesNotMatch(body, /```text\r?\nClaude Code/)
      assert.ok(body.includes("`src/start.ts`"))
      assert.ok(body.includes("`startRelay`"))
      assert.ok(body.includes("`src/routes/claude.ts`"))
      assert.ok(body.includes("`claudeRoutes`"))
      assert.ok(body.includes("SIGTERM"))
      assert.ok(body.includes("closeIdleConnections"))
    }

    assert.ok(architecture.includes("`findRelayOnPort`"))
    assert.ok(architecture.includes("`findRelayProcessIds`"))
  }
})

test("no tracked file points at the removed docs/ tree", () => {
  const skipDirectories = new Set([
    ".git",
    "node_modules",
    "dist",
    ".claude",
    "coverage",
  ])

  const offenders: string[] = []

  const walk = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name)

      if (entry.isDirectory()) {
        if (!skipDirectories.has(entry.name)) {
          walk(absolute)
        }

        continue
      }

      if (!/\.(ts|js|md|yaml|yml|json)$/.test(entry.name)) {
        continue
      }

      const relative = path.relative(repoRoot, absolute)
      if (relative === path.join("tests", "unit", "wiki-docs.test.ts")) {
        continue
      }

      const lines = fs.readFileSync(absolute, "utf8").split("\n")

      lines.forEach((line, index) => {
        if (internalDocsReferencePattern.test(stripUrls(line))) {
          offenders.push(`${relative}:${index + 1}: ${line.trim()}`)
        }
      })
    }
  }

  walk(repoRoot)

  assert.deepEqual(
    offenders,
    [],
    `these tracked files still reference the removed docs/ tree:\n${offenders.join("\n")}`,
  )
})

// Why: CLAUDE.md tells agents not to add routes outside the surface it lists,
// so a route the server actually registers but the list omits reads as
// forbidden. src/server.ts registers GET|HEAD /api/hello -- Claude Code's
// reachability probe -- and an agent trusting an incomplete list could remove
// it. The list must name every current surface.
test("CLAUDE.md names every public API surface the server registers", () => {
  const claudeMd = fs.readFileSync(path.join(repoRoot, "CLAUDE.md"), "utf8")
  const publicApiSection = claudeMd.split("## Public API")[1] ?? ""

  assert.notEqual(publicApiSection, "", "CLAUDE.md must have a Public API section")

  for (const surface of [
    "POST /v1/messages",
    "POST /v1/messages/count_tokens",
    "GET /v1/models",
    "GET /healthz",
    "GET|HEAD /api/hello",
    "POST /v1/responses",
  ]) {
    assert.ok(
      publicApiSection.includes(surface),
      `CLAUDE.md Public API section must name ${surface}`,
    )
  }
})

// Why: /v1/models maps config and never contacts Copilot, so an expired token
// or a denied model passes it. Telling a user with an auth/model-access error
// to "re-check /v1/models" sends them to a probe that cannot detect the thing
// they are debugging. Only POST /v1/messages -- via `status --deep` or real
// traffic -- exercises token refresh and upstream model access.
test("auth troubleshooting sends users to a probe that reaches upstream", () => {
  // The 400/500 section is where an auth or model-access error surfaces.
  const sectionOf = (body: string, heading: string): string => {
    const after = body.split(heading)[1] ?? ""
    return after.split("\n## ")[0] ?? ""
  }

  const pages: [string, string][] = [
    ["EN-Logging-Troubleshooting.md", "## Request returns 400 or 500"],
    ["ZH-Logging-Troubleshooting.md", "## 请求返回 400 或 500"],
  ]

  for (const [page, heading] of pages) {
    const section = sectionOf(readPage(page), heading)

    assert.notEqual(section, "", `${page} must have the 400/500 section`)

    assert.ok(
      section.includes("status --deep"),
      `wiki/${page} 400/500 section must point at status --deep, the only check that reaches upstream`,
    )

    // Reject directing the reader back to the local listing to confirm auth.
    for (const misdirection of ["re-check `/v1/models`", "再检查一次 `/v1/models`"]) {
      assert.ok(
        !section.includes(misdirection),
        `wiki/${page} must not tell users to verify auth with /v1/models; it never contacts Copilot`,
      )
    }
  }
})

test("both Models guides give the ordered defaults and separate selection from client setup", () => {
  for (const name of ["EN-Models.md", "ZH-Models.md"]) {
    const page = readPage(name)
    assert.match(page, /^models:\r?\n  - gpt-6\.2-astra\r?\n  - claude-opus-5\.5$/m, name)
    for (const term of ["copilot-relay models select", "copilot-relay setup", "modelPicker", "models.list", "GET /v1/models"]) {
      assert(page.includes(term), `${name} needs ${term}`)
    }
  }
})

test("the Models and Commands guides name the default and review paging controls", () => {
  for (const language of ["EN", "ZH"]) {
    for (const guide of ["Models", "Commands"]) {
      const page = `${language}-${guide}.md`
      const body = readPage(page)
      for (const control of ["[default]", "d", "PgUp", "PgDn"]) {
        assert(body.includes(`\`${control}\``), `${page} must show ${control}`)
      }
    }
  }
})

test("the Commands guides distinguish keyboard focus from selection even without color", () => {
  for (const language of ["EN", "ZH"]) {
    const models = commandSections(readPage(`${language}-Commands.md`)).get("models")!
    for (const marker of ["`>`", "`[x]`", "`[ ]`", "`[default]`"]) {
      assert.ok(models.includes(marker), `${language}: ${marker}`)
    }

    assert.doesNotMatch(models, /The ID a config key\s+names is bold|选中的 ID 用粗体/)
  }
})

test("the picker example in each Models guide labels the ordered IDs without replacing their identity", () => {
  for (const name of ["EN-Models.md", "ZH-Models.md"]) {
    const page = readPage(name)
    const json = page.match(/```json\r?\n([\s\S]*?)\r?\n```/)
    assert(json, `${name}: show the generated picker fields`)
    const example = JSON.parse(json[1])
    assert.equal(example.model, "gpt-6.2-astra[1m]")
    assert.deepEqual(example.modelPicker, {
      replaceBuiltInOptions: true,
      options: [
        { model: "gpt-6.2-astra[1m]", label: "GPT-6.2 Astra (1M context)", description: "Via Copilot Relay · $8 input / $40 output per 1M tokens" },
        { model: "claude-opus-5.5[1m]", label: "Claude Opus 5.5 (1M context)", description: "Via Copilot Relay · $4 input / $20 output per 1M tokens" },
      ],
    })
  }
})

test("both Models guides give separate working steps for the Claude CLI and Desktop", () => {
  for (const language of ["EN", "ZH"]) {
    const page = readPage(`${language}-Models.md`)
    const cli = page.split("### Claude Code CLI")[1]?.split(/^###? /m)[0] ?? ""
    for (const term of ["copilot-relay setup claude-code-cli", "/model", "CLAUDE_CONFIG_DIR", "Via Copilot Relay"]) {
      assert.ok(cli.includes(term), `${language} Claude Code CLI: ${term}`)
    }

    const desktop = page.split("### Claude Desktop")[1]?.split(/^###? /m)[0] ?? ""
    for (const term of ["copilot-relay setup claude-code-app", "Ready to import", "~/.copilot-relay/imports/", "Import configuration", "Apply Changes", "Relaunch now", "models.list", "apiKey"]) {
      assert.ok(desktop.includes(term), `${language} Claude Desktop: ${term}`)
    }
  }
})

test("both setup references distinguish post-apply details from targeted consent and installation", () => {
  for (const language of ["EN", "ZH"]) {
    const setup = commandSections(readPage(`${language}-Commands.md`)).get("setup")!
    assert.ok(setup.includes("`--details`"))
    assert.ok(setup.includes(`](${language}-Models.md)`))
    assert.match(setup, /does not install|不会安装/)
  }

  const readme = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8")
  const quickStart = readme.split("## Quick start")[1].split("## Everyday commands")[0]
  for (const language of ["EN", "ZH"]) {
    assert.ok(quickStart.includes(`](wiki/${language}-Models.md)`))
  }
})

test("both command summaries distinguish read-only legacy projection from backed-up conversion", () => {
  for (const language of ["EN", "ZH"]) {
    const summary = readPage(`${language}-Commands.md`).split(/^## `start`/m)[0].split("| `completion` |").at(-1)!
    const lookup = summary.split(/\r?\n\r?\n/).find((text) => text.includes("`auth`") && text.includes("`completion --models`"))
    assert.ok(lookup, `${language}: read-only command list`)
    for (const command of ["stop", "status", "models", "usage", "cache"]) {
      assert.ok(lookup.includes(`\`${command}\``), `${language}: ${command}`)
    }

    assert.match(lookup, /in memory|在内存中/)
    assert.match(summary, /back up|备份/)
    assert.ok(summary.includes(`](${language}-Configuration.md)`))
  }
})

test("client status guides distinguish explicit client choices, file evidence and legacy JSON", () => {
  for (const language of ["EN", "ZH"]) {
    const status = commandSections(readPage(`${language}-Commands.md`)).get("status")!
    for (const term of ["`setup`", "`clientSetup`", "`current`", "`stale`", "`unknown`"]) {
      assert.ok(status.includes(term), `${language} status: ${term}`)
    }

    assert.match(status, /any byte|任一字节|一个空格/i)
    assert.match(status, /does not mean.*broken|不代表.*损坏/i)
    assert.match(status, /Codex CLI/)
    const models = readPage(`${language}-Models.md`)
    for (const term of ["**Choose clients**", "**Save only**", "`copilot-relay setup codex-cli`", "`copilot-relay status`"]) {
      assert.ok(models.includes(term), `${language} Models: ${term}`)
    }
  }
})

test("both Models guides scope picker verification to real clients with synthetic upstream data", () => {
  for (const language of ["EN", "ZH"]) {
    const section = readPage(`${language}-Models.md`).split(/^### (?:What was verified|验证范围)\r?$/m)[1] ?? ""
    for (const term of ["2.1.332", "1.0.119", "Atlas Preview (1M context)", "Birch Standard (200K context)", "1.5×", "beta", "/v1/messages", "/v1/responses"]) {
      assert.ok(section.includes(term), `${language}: ${term}`)
    }

    assert.match(section, /not.*billing|不.*计费/)
  }
})

test("active operational guides do not direct readers to retired client or model settings", () => {
  for (const language of ["EN", "ZH"]) {
    for (const guide of ["Architecture", "Internals", "How-It-Works", "Commands", "Models", "Codex", "Copilot-App", "Logging-Troubleshooting", "Background"]) {
      const page = `${language}-${guide}.md`
      assert.doesNotMatch(readPage(page), /\b(?:gptModel|opusModel|claudeSetup|codexSetup)\b/, page)
    }

    const commands = readPage(`${language}-Commands.md`)
    for (const result of ["applied", "unchanged", "manual", "overridden", "skipped", "failed"]) {
      assert(commands.includes(`\`${result}\``), `${language} must explain ${result}`)
    }
  }
})

test("cache command guides show an unknown rate rather than a miss for unobserved configured models", () => {
  for (const language of ["EN", "ZH"]) {
    const section = commandSections(readPage(`${language}-Commands.md`)).get("cache")!
    assert(section.includes('"route": null'), language)
    assert(section.includes('"hitRate": null'), language)
  }
})

test("both guides recommend a bounded auto-compact window with explicit limits", () => {
  for (const name of ["EN-Configuration.md", "ZH-Configuration.md"]) {
    const page = readPage(name)
    for (const text of ["/autocompact 800k", "--autocompact 800k", '"autoCompactWindow": 800000', "CLAUDE_CODE_AUTO_COMPACT_WINDOW=800000", "/autocompact auto", "872", "128", "https://code.claude.com/docs/en/model-config"]) {
      assert(page.includes(text), `${name} must explain ${text}`)
    }
  }
})

test("both guides document failure capture defaults, opt-out, folders and the keys that need a restart", () => {
  for (const language of ["EN", "ZH"]) {
    const name = `${language}-Configuration.md`
    const page = readPage(name)
    assert.match(page, /^captureFailures: true\r?$/m, `${name}: default in the config example`)
    assert.match(page, /^\| `captureFailures` \|[^\n]*`false`[^\n]*`debug`/m, `${name}: opt-out does not disable debug capture`)
    const reload = page.split(/^### (?:Hot reload vs restart|热重载与重启)\r?$/m)[1]?.split(/^##/m)[0] ?? ""
    for (const key of ["host", "port", "upstreamProxy", "youngGenerationMiB"]) {
      assert.ok(reload.includes(`\`${key}\``), `${name}: ${key} needs a restart`)
    }

    const troubleshooting = readPage(`${language}-Logging-Troubleshooting.md`)
    for (const root of ["captures", "failures"]) {
      assert.ok(troubleshooting.includes(`${root}/<local-date>/<request-id>/`), `${language}: ${root} folder`)
    }
  }
})

test("both guides say what the update check sends, how often it asks and how to turn it off", () => {
  for (const language of ["EN", "ZH"]) {
    const configuration = readPage(`${language}-Configuration.md`)
    assert.match(configuration, /^updateCheck: true\r?$/m)
    assert.match(configuration, /^\| `updateCheck` \|[^\n]*`false`/m)
    const status = commandSections(readPage(`${language}-Commands.md`)).get("status")!
    for (const term of ["registry.npmjs.org", "`updateCheck: false`", "`upstreamProxy`", "`update`", "npm install -g copilot-relay@latest"]) {
      assert.ok(status.includes(term), `${language} status: ${term}`)
    }
  }
})

test("both troubleshooting guides distinguish probe evidence from private replay", () => {
  for (const name of ["EN-Logging-Troubleshooting.md", "ZH-Logging-Troubleshooting.md"]) {
    const page = readPage(name)
    for (const text of ["models --deep --model claude-opus-5.5 --details", "request_id", "capture=off", "capture=incomplete", "MATCH", "NO_COLOR", "800K", "`INCOMPLETE`", "`SKIPPED`", "`NOT_TESTED`"]) {
      assert(page.includes(text), `${name} must explain ${text}`)
    }
  }
})

test("routing documentation covers catalog selection and explicit no-effort capabilities in both languages", () => {
  const requiredTerms = ["supported_endpoints", "/responses", "/chat/completions", "reasoning_effort", "route_source"]

  for (const prefix of ["EN", "ZH"]) {
    for (const suffix of ["Configuration", "Internals", "Logging-Troubleshooting"]) {
      const name = `${prefix}-${suffix}.md`
      const page = readPage(name)

      for (const term of requiredTerms) {
        assert(page.includes(term), `${name} must explain ${term}`)
      }
    }

    assert(readPage(`${prefix}-Architecture.md`).includes("src/copilot/endpoint.ts"))
  }
})

test("README stays a concise feature overview and quick start with valid Wiki links", () => {
  const body = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8")

  assert(body.split("\n").length <= 80)
  assert.doesNotMatch(body, /\bv\d+\.\d+\.\d+\b/, "README describes current features, not release-version requirements")
  for (const required of ["## Features", "## Quick start", "copilot-relay auth", "copilot-relay start", "copilot-relay setup", "models select", "models --deep", "Wiki"]) {
    assert(body.includes(required))
  }

  for (const match of body.matchAll(/\]\((wiki\/[^)#]+)\)/g)) {
    assert(fs.existsSync(path.join(repoRoot, match[1]!)))
  }
})

// Why: every request the relay forwards runs on the stored token's Copilot seat,
// and the relay only checks apiKey, so it cannot tell whose request it serves.
// The docs must say the relay is for the account owner alone, not only that an
// open port is a security risk.
test("README and both Configuration guides limit the relay to the account owner", () => {
  const readme = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8")

  assert.match(readme, /personal use/i, "README must say the relay is for personal use")
  assert(readme.includes("](wiki/EN-Configuration.md#personal-use-only)"), "README must link the English personal-use section")
  assert(readme.includes("](wiki/ZH-Configuration.md#仅限个人使用)"), "README must link the Chinese personal-use section")

  const pages: [string, string, string[]][] = [
    ["EN-Configuration.md", "### Personal use only", ["seat", "limits", "0.0.0.0", "tunnel", "GitHub Copilot app", "github-terms-of-service"]],
    ["ZH-Configuration.md", "### 仅限个人使用", ["席位", "配额", "0.0.0.0", "隧道", "GitHub Copilot app", "github-terms-of-service"]],
  ]

  for (const [page, heading, terms] of pages) {
    const body = readPage(page)
    const keySection = body.split(/^## /m).find((section) => /^(Require a client key|要求客户端密钥)/.test(section)) ?? ""
    const personalUse = keySection.split(heading)[1]?.split(/^### /m)[0] ?? ""

    assert.notEqual(personalUse, "", `${page} must have ${heading} under the client-key section`)
    for (const term of terms) {
      assert(personalUse.includes(term), `${page} ${heading} must mention ${term}`)
    }
  }
})

// Why: the GitHub Copilot app and Copilot CLI default an OpenAI-compatible
// provider to chat completions, a route the relay does not serve. Only the
// Responses wire API on the /v1 base URL, or the Anthropic type on the bare
// base URL, reaches a relay route. Each runnable example is checked whole, so a
// wrong value in one example cannot pass on a right value elsewhere on the page.
test("both Copilot app guides give the provider settings that reach a relay route", () => {
  const pages: [string, string, string][] = [
    ["EN-Copilot-App.md", "| Base URL | `http://127.0.0.1:4142/v1` |", "| Wire API | Responses |"],
    ["ZH-Copilot-App.md", "| Base URL | `http://127.0.0.1:4142/v1` |", "| Wire API | Responses |"],
  ]

  for (const [name, baseUrlRow, wireApiRow] of pages) {
    const page = readPage(name)
    const block = (language: string): string => {
      const match = new RegExp(`\`\`\`${language}\\r?\\n([\\s\\S]*?)\`\`\``).exec(page)
      assert(match?.[1], `${name} needs a ${language} example`)
      return match[1]
    }

    assert(page.includes("`copilot-relay setup copilot-cli --details`"), `${name} must show how to diagnose provider and session overrides`)
    assert(page.includes(baseUrlRow), `${name} app form must use the /v1 base URL`)
    assert(page.includes(wireApiRow), `${name} app form must choose the Responses wire API`)

    const posix = block("sh")
    for (const line of [
      "export COPILOT_PROVIDER_BASE_URL=http://127.0.0.1:4142/v1",
      "export COPILOT_PROVIDER_TYPE=openai",
      "export COPILOT_PROVIDER_WIRE_API=responses",
      "export COPILOT_PROVIDER_API_KEY=",
      "export COPILOT_MODEL=gpt-6.2-astra",
    ]) {
      assert(posix.includes(line), `${name} shell example must set ${line}`)
    }

    const powershell = block("powershell")
    for (const line of [
      '$env:COPILOT_PROVIDER_BASE_URL = "http://127.0.0.1:4142/v1"',
      '$env:COPILOT_PROVIDER_TYPE = "openai"',
      '$env:COPILOT_PROVIDER_WIRE_API = "responses"',
      "$env:COPILOT_PROVIDER_API_KEY = ",
      '$env:COPILOT_MODEL = "gpt-6.2-astra"',
    ]) {
      assert(powershell.includes(line), `${name} PowerShell example must set ${line}`)
    }

    for (const text of [
      "COPILOT_PROVIDER_TYPE=anthropic",
      "http://127.0.0.1:4142`",
      "claude-opus-5.5",
      "GPT-6.2 Astra · Relay",
      "Claude Opus 5.5 · Relay",
      "Copilot Relay (local)",
      "/v1/chat/completions",
      "Unsupported Claude API route",
      "copilot-relay cache",
      "Configuration.md",
    ]) {
      assert(page.includes(text), `${name} must give ${text}`)
    }
  }
})

test("both upgrade guides explain where the first original goes and how to get it back", () => {
  for (const [page, restore, readOnly] of [["EN-Configuration.md", /restore/i, /read.only/i], ["ZH-Configuration.md", /恢复/, /只读/]] as const) {
    const body = readPage(page)
    assert.ok(body.includes("~/.copilot-relay/backups/"), page)
    assert.match(body, restore)
    assert.match(body, readOnly)
  }
})

test("Configuration documents live model discovery and simple updates", () => {
  for (const page of ["EN-Configuration.md", "ZH-Configuration.md"]) {
    const body = readPage(page)

    assert.match(body, /^models:\r?\n  - gpt-6\.2-astra\r?\n  - claude-opus-5\.5$/m)
    for (const retired of ["gptModel", "opusModel", "claudeSetup", "codexSetup"]) {
      assert(!new RegExp(`^${retired}:`, "m").test(body), `${page} must not recommend a retired setting`)
      assert(body.includes(`\`${retired}\``), `${page} must identify the incompatible setting ${retired}`)
    }

    assert.match(body, /tool_choice/)
    assert.match(body, /^\| `claude-opus-5\.5`[^\n|]*\| 1,000,000 \| 1,000,000 \| 128,000 \|$/m)
    for (const required of [
      "/model",
      "GET /v1/models",
      "gpt-6-astra",
      "claude-opus-5.5",
      "thinkEffort",
      "yq -i",
      "copilot-relay restart",
      "models --deep",
      "[1m]",
    ]) {
      assert.ok(
        body.includes(required),
        `wiki/${page} must document ${required}`,
      )
    }
  }
})

// Why: prompt_cache_key is SHA-256 derived and exposes nothing, but
// buildResponsesRequestPayload ALSO sets `user: sanitizeUserIdentifier(...)`,
// and sanitizeUserIdentifier only truncates to 64 chars -- it does not hash.
// Documenting the hashed key as though it were the whole story reads as an
// anonymization guarantee the relay does not make.
test("prompt-cache docs separate the hashed key from the forwarded user field", () => {
  const sectionOf = (body: string, heading: string): string => {
    const after = body.split(heading)[1] ?? ""
    return after.split("\n## ")[0] ?? ""
  }

  const pages: [string, string, string[]][] = [
    [
      "EN-Internals.md",
      "## Prompt caching",
      ["Keys are SHA-256 hashed, so the raw id is never forwarded upstream"],
    ],
    [
      "ZH-Internals.md",
      "## Prompt 缓存",
      ["因此原始 id 永远不会转发到上游"],
    ],
  ]

  for (const [page, heading, falseClaims] of pages) {
    const section = sectionOf(readPage(page), heading)

    assert.notEqual(section, "", `${page} must have a prompt caching section`)

    for (const claim of falseClaims) {
      assert.ok(
        !section.includes(claim),
        `wiki/${page} claims the identifier is never forwarded; responses.ts sends it in the user field`,
      )
    }

    assert.ok(
      section.includes("prompt_cache_key"),
      `wiki/${page} must name prompt_cache_key`,
    )

    assert.ok(
      /SHA-256/.test(section),
      `wiki/${page} must say the cache key is SHA-256 derived`,
    )

    // The separately forwarded identifier must be described, with its limit.
    assert.ok(
      /`user`/.test(section),
      `wiki/${page} must document the separate upstream user field`,
    )

    assert.ok(
      section.includes("64"),
      `wiki/${page} must state the identifier is truncated to 64 characters`,
    )
  }
})

// Why: src/lib/log.ts pipes every emitted value through scrubSensitiveUrls
// before either sink, so secret-bearing upstream URL tails are redacted at
// every level including debug. Saying diagnostics are logged "without
// redaction" is false. The real hazard is different and still real: debug
// payloads carry prompt text, tool definitions, and request bodies, which no
// URL scrubber touches.
test("Architecture logging sections describe redaction accurately", () => {
  const sectionOf = (body: string, heading: string): string => {
    const after = body.split(heading)[1] ?? ""
    return after.split("\n## ")[0] ?? ""
  }

  const pages: [string, string, string[]][] = [
    [
      "EN-Architecture.md",
      "\n## Logging",
      ["request diagnostics are logged without\nredaction"],
    ],
    [
      "ZH-Architecture.md",
      "\n## 日志",
      ["请求诊断会**不做脱敏**地记录"],
    ],
  ]

  for (const [page, heading, falseClaims] of pages) {
    const section = sectionOf(readPage(page), heading)

    assert.notEqual(section, "", `${page} must have a logging section`)

    for (const claim of falseClaims) {
      assert.ok(
        !section.includes(claim),
        `wiki/${page} claims debug logs are unredacted; log.ts scrubs URL tails at every level`,
      )
    }

    // The URL redaction that does happen must be stated.
    assert.ok(
      /scrubSensitiveUrls|redact|脱敏/.test(section),
      `wiki/${page} logging section must say upstream URL tails are redacted`,
    )

    // And the hazard a URL scrubber cannot address must survive.
    assert.ok(
      /prompt|tool|payload|提示词|工具|请求体/.test(section),
      `wiki/${page} must warn that debug payloads carry prompts and tool data`,
    )
  }
})
