import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"
import { fileURLToPath } from "node:url"

import { displayWidth } from "../../src/lib/terminal"
import { testHomeEnv } from "../fixtures/test-home.mjs"
import { replyJson, startFakeGitHub } from "../fixtures/network"

const cwd = fileURLToPath(new URL("../../", import.meta.url))
const secret = "test-private-api-key"
const token = "test-private-token"

async function fixture(t: TestContext, options: { catalogFails?: boolean; signIn?: boolean; fresh?: boolean; longPath?: boolean } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "pick-models-"))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  const dir = path.join(home, ".copilot-relay")
  await fs.mkdir(dir)
  const client = path.join(home, options.longPath ? ".codex-" + "long-profile-".repeat(7) + "destination" : ".codex", "config.toml")
  await fs.mkdir(path.dirname(client))
  const originalClient = "# user settings\n"
  await fs.writeFile(client, originalClient)
  const github = await startFakeGitHub((url, _req, res) => {
    if (url.pathname === "/user") {
      replyJson(res, { login: "fixture" })
    } else if (url.pathname === "/login/device/code") {
      replyJson(res, { device_code: token, user_code: "USER-CODE", verification_uri: "https://github.com/login/device", expires_in: 30, interval: 0 })
    } else if (url.pathname === "/login/oauth/access_token") {
      replyJson(res, { access_token: token })
    } else if (url.pathname === "/copilot_internal/v2/token") {
      replyJson(res, { token, refresh_in: 3600 })
    } else {
      replyJson(res, {}, 404)
    }
  })
  t.after(() => github.close())
  const catalog = await startFakeGitHub((_url, _req, res) => {
    const model = (id: string, name: string) => ({ id, name, supported_endpoints: ["/responses"], capabilities: { type: "chat", limits: { max_context_window_tokens: 200000, max_prompt_tokens: 190000, max_output_tokens: 10000 } }, billing: { multiplier: 2 } })
    replyJson(res, options.catalogFails ? { error: secret } : { data: [model("alpha", "Twins"), model("beta", "Twins"), model("gamma", `Gamma ${options.fresh ? token : secret}`), model(options.fresh ? token : secret, token), { id: "embed", capabilities: { type: "embeddings" } }] }, options.catalogFails ? 503 : 200)
  })
  t.after(() => catalog.close())
  const config = path.join(dir, "config.yaml")
  const original = `# keep this comment\ncopilotBaseUrl: ${catalog.origin}/fixture\napiKey: ${secret}\nmodels:\n  - alpha\n  - beta\n`
  if (!options.fresh) {
    await fs.writeFile(config, original)
  }

  await fs.writeFile(path.join(dir, "github_token"), options.signIn ? "" : token)
  await fs.writeFile(path.join(dir, "copilot_token.json"), JSON.stringify({ token, refreshedAt: Date.now(), refreshIn: 3600 }))
  const run = async (args: string[], steps?: Array<[string, string, string?]>, size = [24, 80]) => {
    const script = `
      import { redirectGitHubTo, refuseExternalConnections } from "./tests/fixtures/network.ts";
      redirectGitHubTo(${JSON.stringify(github.origin)});
      refuseExternalConnections();
      ${options.fresh ? `
        const { Agent } = await import("undici");
        const dispatch = Agent.prototype.dispatch;
        Agent.prototype.dispatch = function (options, handler) {
          if (String(options.origin) === "https://api.githubcopilot.com") {
            options = { ...options, origin: ${JSON.stringify(catalog.origin)}, path: "/fixture/models" };
          }
          return dispatch.call(this, options, handler);
        };
      ` : ""}
      process.argv = [process.execPath, "src/main.ts", ...${JSON.stringify(args)}];
      await import("./src/main.ts");
    `
    const command = [process.execPath, "--import", "tsx", "--input-type=module", "-e", script]
    const launcher = steps ? ["python3", "-I", path.join(cwd, "tests/integration/models-select-pty.py"), JSON.stringify(steps), JSON.stringify(size), ...command] : command
    const result = await new Promise<{ code: number; output: string }>((resolve, reject) => {
      const child = execFile(launcher[0], launcher.slice(1), {
        cwd, timeout: 15_000,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: os.tmpdir(), TMP: os.tmpdir(), TEMP: os.tmpdir(), TSX_DISABLE_CACHE: "1", ...testHomeEnv(home), CODEX_HOME: path.dirname(client), NO_COLOR: "1", LANG: "C", LC_ALL: "C" },
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") {
          reject(error)
          return
        }

        resolve({ code: Number(error?.code ?? 0), output: stdout + stderr })
      })
      child.stdin?.end()
    })
    assert.doesNotMatch(result.output, /test-private-api-key|test-private-token/)
    return result
  }

  return { run, home, config, original, client, originalClient, github, catalog }
}

test("explicit IDs replace the ordered selection without writing any client", async (t) => {
  const f = await fixture(t)
  const result = await f.run(["models", "select", "gamma", "beta"])
  assert.equal(result.code, 0, result.output)
  assert.match(result.output, /A running relay picks it up for new requests\./)
  assert.match(result.output, /Default: gamma/)
  assert.match(result.output, /Added: gamma/)
  assert.match(result.output, /Removed: alpha/)
  assert.equal(await fs.readFile(f.config, "utf8"), f.original.replace("  - alpha", "  - gamma"))
  assert.equal(await fs.readFile(f.client, "utf8"), f.originalClient)
  assert.equal(f.catalog.requests.length, 1)
})

test("missing, duplicate, unavailable and misspelled options never write", async (t) => {
  const f = await fixture(t)
  for (const ids of [[], ["alpha", "alpha"], ["missing"], ["embed"], ["alpha", "--aply"], [secret]]) {
    const result = await f.run(["models", "select", ...ids])
    assert.equal(result.code, 1, result.output)
    assert.equal(await fs.readFile(f.config, "utf8"), f.original)
    assert.equal(await fs.readFile(f.client, "utf8"), f.originalClient)
  }
})

test("--apply saves the explicit order, applies eligible clients and records only verified targets", async (t) => {
  const f = await fixture(t)
  const result = await f.run(["models", "select", "beta", "alpha", "--apply"])
  assert.equal(result.code, 0, result.output)
  assert.match(result.output, /Default: beta/)
  assert.match(result.output, /Reordered: yes/)
  assert.match(result.output, /copilot-app +! manual/)
  assert.match(result.output, /^[\x09\x0a\x0d\x20-\x7e]*$/, "ASCII fixture output stays ASCII in a C locale without color")
  assert.match(await fs.readFile(f.client, "utf8"), /model = "beta"/)
  const receipts = await fs.readdir(path.join(f.home, ".copilot-relay", "setup-receipts"))
  assert.ok(receipts.includes("codex-cli.json"))
  assert.ok(!receipts.includes("copilot-app.json"))
})

test("a failed catalog cannot apply a client or change the selection", async (t) => {
  const f = await fixture(t, { catalogFails: true })
  for (const command of [["models", "select", "gamma", "--apply"], ["setup", "codex-cli", "--yes"]]) {
    const result = await f.run(command)
    assert.equal(result.code, 1, result.output)
    assert.match(result.output, /catalog/i)
    assert.equal(await fs.readFile(f.config, "utf8"), f.original)
    assert.equal(await fs.readFile(f.client, "utf8"), f.originalClient)
  }
})

test("bare non-TTY commands give usage guidance without authenticating, fetching or writing", async (t) => {
  const f = await fixture(t)
  for (const [command, guidance] of [
    [["models", "select"], "Without a terminal, pass ordered IDs: copilot-relay models select <id> [id...]."],
    [["setup"], "Name the setup targets or pass --yes to apply the configured selection."],
  ] as const) {
    const result = await f.run([...command])
    assert.equal(result.code, 1, result.output)
    assert.equal(result.output.trim(), guidance)
    assert.deepEqual(f.github.requests, [])
    assert.deepEqual(f.catalog.requests, [])
    assert.equal(await fs.readFile(f.config, "utf8"), f.original)
    assert.equal(await fs.readFile(f.client, "utf8"), f.originalClient)
  }
})

test("unattended setup --yes reports missing authentication without device login or new config", async (t) => {
  const f = await fixture(t, { signIn: true, fresh: true })
  const result = await f.run(["setup", "--yes"])
  assert.equal(result.code, 1, result.output)
  assert.equal(result.output.trim(), "Could not authenticate. Run copilot-relay auth interactively, then retry.")
  await assert.rejects(fs.stat(f.config), { code: "ENOENT" })
  assert.equal(await fs.readFile(f.client, "utf8"), f.originalClient)
  assert.deepEqual(f.github.requests, [])
  assert.deepEqual(f.catalog.requests, [])
})

test("setup applies only the named target and reports verified results", async (t) => {
  const f = await fixture(t)
  const first = await f.run(["setup", "codex-cli"])
  assert.equal(first.code, 0, first.output)
  assert.match(first.output, /codex-cli +(?:ok|✓) applied/)
  assert.match(await fs.readFile(f.client, "utf8"), /alpha/)
  const second = await f.run(["setup", "codex-cli", "--yes"])
  assert.equal(second.code, 0, second.output)
  assert.match(second.output, /codex-cli +(?:ok|✓) unchanged/)
})

test("real terminal selection filters, reviews, goes back and saves only once", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t, { signIn: true })
  const result = await f.run(["models", "select"], [
    ["Enter: review", " /gamma\r \r"], ["Choose the default", "\u001b[B\r"],
    ["Save and apply", "\u001b[B\u001b[B\r"], ["Enter: review", "\r"], ["Save and apply", "\r"],
  ])
  assert.equal(result.code, 0, result.output)
  for (const phrase of ["USER-CODE", "Twins (alpha)", "Cost: 2x", "Context: 200K", "Default: gamma", "Added: gamma", "Removed: alpha", "config.toml", "Terminal restored"]) {
    assert.ok(result.output.includes(phrase), phrase + "\\n" + result.output)
  }

  const review = result.output.slice(result.output.lastIndexOf("Review model selection"), result.output.indexOf("Model selection saved."))
  for (const phrase of ["Default: gamma", "Order: gamma, beta", "Added: gamma", "Removed: alpha", "Reordered: no", "codex-cli: applied", "config.toml", "copilot-app: manual", "claude-code-cli: skipped", "> Save only"]) {
    assert.ok(review.includes(phrase), review)
  }

  assert.doesNotMatch(result.output, /\u001b\[[\d;]+m/)
  assert.equal(await fs.readFile(f.config, "utf8"), f.original.replace("  - alpha", "  - gamma"))
  assert.equal(await fs.readFile(f.client, "utf8"), f.originalClient)
})

test("terminal EOF at review cancels setup without writing", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t)
  const result = await f.run(["setup", "codex-cli"], [["Save and apply", "\u0004"]])
  assert.match(result.output, /Cancelled/)
  assert.match(result.output, /Terminal restored/)
  assert.equal(await fs.readFile(f.config, "utf8"), f.original)
  assert.equal(await fs.readFile(f.client, "utf8"), f.originalClient)
})

test("setup on a fresh home uses the picker and restores the terminal on Ctrl-C", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t, { fresh: true, signIn: true })
  const result = await f.run(["setup", "codex-cli"], [["Enter: review", "\u0003"]])
  assert.match(result.output, /USER-CODE/)
  assert.match(result.output, /Cancelled/)
  assert.match(result.output, /Terminal restored/)
  await assert.rejects(fs.stat(f.config), { code: "ENOENT" })
  assert.equal(await fs.readFile(f.client, "utf8"), f.originalClient)
})

test("a config edit while the keyboard preview is open prevents all client writes", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t)
  const result = await f.run(["setup", "codex-cli"], [["Save and apply", "\r", f.config]])
  assert.equal(result.code, 1, result.output)
  assert.match(result.output, /changed since/i)
  assert.equal(await fs.readFile(f.config, "utf8"), f.original + "# concurrent edit\n")
  assert.equal(await fs.readFile(f.client, "utf8"), f.originalClient)
})

test("untargeted interactive setup starts at the picker even when auth already created config.yaml", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t)
  const result = await f.run(["setup"], [["Ctrl-C: cancel", "\u0003"]])
  assert.match(result.output, /Select models/)
  assert.doesNotMatch(result.output, /Review model selection/)
  assert.match(result.output, /Terminal restored/)
  assert.equal(await fs.readFile(f.config, "utf8"), f.original)
  assert.equal(await fs.readFile(f.client, "utf8"), f.originalClient)
})

for (const [height, width] of [[24, 80], [14, 40]]) {
  test(`on a ${width}x${height} PTY the review keeps default, changes and consent visible while paging`, { skip: process.platform === "win32" }, async (t) => {
    const f = await fixture(t, { longPath: true })
    const pgDown = "\u001b[6~"
    const result = await f.run(["models", "select"], [
      ["Enter: review", "\u001b[Bd/beta\r\r"],
      ["Ctrl-C: cancel", pgDown.repeat(12) + "\u001b[B\u001b[B\r"],
      ["Enter: review", "\r"], ["Save and apply", "\r"],
    ], [height, width])
    assert.equal(result.code, 0, result.output)
    // Each draw homes and clears the actual PTY. Count the physical lines it occupied including
    // its final line feed: a frame taller than winsize scrolls its pinned summary off screen.
    const frames = result.output.split("\u001b[H\u001b[J").filter((frame) => frame.startsWith("Review model selection"))
    assert.ok(frames.length >= 3, result.output)
    const details: string[] = []
    for (const frame of frames) {
      const end = frame.indexOf("Ctrl-C: cancel")
      assert.notEqual(end, -1, frame)
      const visible = frame.slice(0, end + "Ctrl-C: cancel".length).replaceAll("\r", "")
      for (const line of visible.split("\n")) {
        assert.ok(displayWidth(line) <= width, `wrapped ${displayWidth(line)} columns at ${width}: ${line}`)
      }

      assert.equal(visible.split("\n").length, height - 1, `consent footer should stay pinned at row ${height - 1}: ${visible}`)
      assert.match(visible, /Default: beta/)
      assert.match(visible, /Order: beta, alpha/)
      assert.match(visible, /Added: none/)
      assert.match(visible, /Removed: none/)
      assert.match(visible, /Reordered: yes/)
      assert.match(visible, /Save only/)
      assert.match(visible, /Save and apply/)
      assert.match(visible, /Back/)
      assert.match(visible, /^[\x20-\x7e\n]*$/)
      const body = visible.split("\n").slice(7)
      details.push(body.slice(0, body.findIndex((line) => /[ >]Save only/.test(line))).join(""))
    }

    const reviewed = details.join("\n")
    assert.match(reviewed, /claude-code-cli: skipped/)
    assert.match(reviewed, /copilot-app: manual/)
    assert.match(reviewed, /codex-cli: applied/)
    const fullPath = "~/" + path.relative(f.home, f.client)
    assert.ok(details.join("").includes(fullPath), "pages retain the full destination, including the middle of a long path")
    assert.match(result.output, /Twins \(alpha\)/)
    assert.match(result.output, /\[default\].*Twins \(beta\)/)
    assert.equal(await fs.readFile(f.config, "utf8"), f.original.replace("  - alpha\n  - beta", "  - beta\n  - alpha"))
    assert.equal(await fs.readFile(f.client, "utf8"), f.originalClient)
    const reopen = await f.run(["models", "select"], [["Enter: review", "\u0003"]], [height, width])
    assert.match(reopen.output, /\[default\].*Twins \(beta\)/)
  })
}

test("first setup selects models and applies only checked clients after the review", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t, { fresh: true, signIn: true })
  await fs.mkdir(path.join(f.home, ".claude"))
  await fs.mkdir(path.join(f.home, ".copilot"))
  const down = "\u001b[B"
  const result = await f.run(["setup"], [
    ["Enter: review", " \r"], ["Save and apply", down.repeat(2) + "\r"],
    ["Space: toggle", " " + down + " " + down.repeat(2) + " " + down + " " + down + " \r"],
    ["Save and apply", "\r"],
  ])
  assert.equal(result.code, 0, result.output)
  const beforeApply = result.output.split("Model selection saved.")[0]
  const review = beforeApply.slice(beforeApply.lastIndexOf("Review model selection"))
  for (const phrase of ["Default: alpha", "Order: alpha", "Added: alpha", "Removed: gpt-6.2-astra, claude-opus-5.5", "Reordered: no", "codex-cli: applied", "config.toml", "> Save and apply"]) {
    assert.ok(review.includes(phrase), review)
  }

  assert.doesNotMatch(review, /claude-code-cli|copilot-app|codex-app/)
  assert.match(await fs.readFile(f.config, "utf8"), /^models:\n  - alpha$/m)
  assert.match(await fs.readFile(f.client, "utf8"), /model = "alpha"/)
  const relay = path.join(f.home, ".copilot-relay")
  assert.deepEqual(await fs.readdir(path.join(relay, "setup-receipts")), ["codex-cli.json"])
  await fs.access(path.join(relay, "codex-models.json"))
  for (const name of [".claude/settings.json", ".copilot/providers.json"]) {
    await assert.rejects(fs.stat(path.join(f.home, name)), { code: "ENOENT" })
  }
})

test("when the full consent summary cannot fit, Enter cannot apply unseen changes", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t)
  const result = await f.run(["setup", "codex-cli"], [["Ctrl-C: cancel", "\r\u0003"]], [8, 24])
  assert.match(result.output, /Enlarge the terminal/)
  assert.doesNotMatch(result.output, /Model selection saved/)
  assert.equal(await fs.readFile(f.client, "utf8"), f.originalClient)
  assert.equal(await fs.readFile(f.config, "utf8"), f.original)
})
