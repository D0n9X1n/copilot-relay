import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { stripVTControlCharacters } from "node:util"

import { displayWidth } from "../../src/lib/terminal"
import { testHomeEnv } from "../fixtures/test-home.mjs"
import { replyJson, startFakeGitHub } from "../fixtures/network"

test("only reopened prepared files carry private proof, even for an import still awaiting the user", async (t) => {
  const { readFileSnapshot } = await import("../../src/lib/atomic-file")
  const { prepareFiles, verifiedFiles } = await import("../../src/lib/setup-files")
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "prepared-proof-"))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  const file = path.join(home, "import.json")
  const content = '{"label":"測試","credential":"private"}\r\n'
  const snapshot = await readFileSnapshot(file)
  const plan = prepareFiles(file, [{ snapshot, content, ownerOnly: true }], { status: "manual" })
  assert.deepEqual(verifiedFiles(plan), [])
  const result = await plan.apply()
  assert.equal(result.status, "manual")
  const digest = createHash("sha256").update(content, "utf8").digest("hex")
  assert.deepEqual(verifiedFiles(result), [{ requestedPath: file, resolvedPath: await fs.realpath(file), digest, ownerOnly: true }])
  assert.doesNotMatch(JSON.stringify(result), /private|digest|ownerOnly|requestedPath|resolvedPath/)
  await fs.writeFile(file, "unverified bytes")
  const conflict = await plan.apply()
  assert.equal(conflict.status, "failed")
  assert.deepEqual(verifiedFiles(conflict), [])
})

test("verification of a published import cannot repair a changed file or attach proof to its preview", async (t) => {
  const { readFileSnapshot } = await import("../../src/lib/atomic-file")
  const { verifySetupFiles, verifiedFiles } = await import("../../src/lib/setup-files")
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "import-proof-"))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  const pathName = path.join(home, "import.json")
  const content = '{"private":"intended"}'
  const snapshot = await readFileSnapshot(pathName)
  const outcome = { status: "manual", path: pathName } as const
  const verify = () => verifySetupFiles(outcome, [{ snapshot, content, ownerOnly: true }])
  await fs.writeFile(pathName, "unexpected", { mode: 0o600 })
  await assert.rejects(verify, /changed/i)
  assert.equal(await fs.readFile(pathName, "utf8"), "unexpected")
  await fs.writeFile(pathName, content)
  if (process.platform !== "win32") {
    await fs.chmod(pathName, 0o644)
    await assert.rejects(verify, /changed/i)
    assert.equal((await fs.stat(pathName)).mode & 0o777, 0o644)
    await fs.chmod(pathName, 0o600)
  }

  const verified = await verify()
  assert.equal(verified.status, "manual")
  assert.deepEqual(verifiedFiles(outcome), [])
  assert.equal(verifiedFiles(verified)[0]?.digest, createHash("sha256").update(content).digest("hex"))
})

test("a lossy UTF-8 read cannot certify bytes that differ from the intended content", async (t) => {
  const { readFileSnapshot } = await import("../../src/lib/atomic-file")
  const { verifySetupFiles, verifiedFiles } = await import("../../src/lib/setup-files")
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "proof-encoding-"))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  const file = path.join(home, "config.toml")
  const snapshot = await readFileSnapshot(file)
  const content = "# �\n"
  const outcome = { status: "unchanged", path: file } as const
  const verify = () => verifySetupFiles(outcome, [{ snapshot, content }])
  await fs.writeFile(file, Buffer.from([35, 32, 255, 10]))
  await assert.rejects(verify)
  assert.deepEqual(verifiedFiles(outcome), [])
  await fs.writeFile(file, content)
  const exact = await verify()
  assert.equal(exact.status, "unchanged")
  assert.equal(verifiedFiles(exact)[0]?.digest, createHash("sha256").update(content).digest("hex"))
})

test("applied and unchanged Codex outcomes retain both verified files when a model was omitted", async () => {
  const { readSelectionDocument } = await import("../../src/lib/app-config")
  const { applyClientSetup, planClientSetup } = await import("../../src/lib/client-setup")
  const { verifiedFiles } = await import("../../src/lib/setup-files")
  const { paths } = await import("../../src/lib/paths")
  const { config } = await readSelectionDocument()
  const appConfig = { ...config, models: ["eligible", "omitted"], apiKey: secret }
  const catalog = { baseUrl: config.copilotBaseUrl, models: new Map([["eligible", { supportedEndpoints: ["/responses"] }]]) }
  for (const status of ["applied", "unchanged"]) {
    const plan = await planClientSetup(["codex-cli", "codex-app"], { appConfig, baseUrl: "http://127.0.0.1:4142", catalog, force: true })
    assert.deepEqual(plan.rows.map(verifiedFiles), [[], []])
    const outcomes = await applyClientSetup(plan)
    const files = [paths.codexCatalogPath, path.join(process.env.CODEX_HOME!, "config.toml")]
    const expected = await Promise.all(files.map(async (file) => ({
      requestedPath: file, resolvedPath: await fs.realpath(file), digest: createHash("sha256").update(await fs.readFile(file)).digest("hex"), ownerOnly: file !== paths.codexCatalogPath,
    })))
    for (const row of outcomes) {
      assert.equal(row.status, status)
      assert.deepEqual(row.omittedModels, ["omitted"])
      assert.deepEqual(verifiedFiles(row), expected)
      assert.doesNotMatch(JSON.stringify(row), /requestedPath|resolvedPath|digest|ownerOnly|test-private-api-key/)
    }
  }
})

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
  // Status checks only a port owned by this fixture, never a developer's listening relay.
  const original = `# keep this comment\nport: ${new URL(catalog.origin).port}\nupdateCheck: false\ncopilotBaseUrl: ${catalog.origin}/fixture\napiKey: ${secret}\nmodels:\n  - alpha\n  - beta\n`
  if (!options.fresh) {
    await fs.writeFile(config, original)
  }

  await fs.writeFile(path.join(dir, "github_token"), options.signIn ? "" : token)
  await fs.writeFile(path.join(dir, "copilot_token.json"), JSON.stringify({ token, refreshedAt: Date.now(), refreshIn: 3600 }))
  const run = async (args: string[], steps?: Array<[string, string, string?]>, size = [24, 80], color = false, codexHome = path.dirname(client)) => {
    const script = `
      import assert from "node:assert/strict";
      import childProcess from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      import { promisify } from "node:util";
      import { redirectGitHubTo, refuseExternalConnections } from "./tests/fixtures/network.ts";
      const listenerLookups = [];
      for (const [key, value] of Object.entries(${JSON.stringify({ ...testHomeEnv(home), CODEX_HOME: codexHome })})) {
        assert.equal(process.env[key], value, key);
      }
      if (${args[0] === "status"}) {
        childProcess.execFile = () => { throw new Error("Unexpected process inspection"); };
        childProcess.execFile[promisify.custom] = async (file, args) => {
          const port = ${JSON.stringify(new URL(catalog.origin).port)};
          if (process.platform === "win32") {
            assert.equal(file, "powershell.exe");
            assert.ok(args.some((arg) => arg.startsWith("Get-NetTCPConnection -LocalPort " + port + " -State Listen ")));
          } else {
            assert.equal(file, "lsof");
            assert.ok(args.includes("-iTCP:" + port) && args.includes("-sTCP:LISTEN"));
          }
          listenerLookups.push(port);
          return { stdout: "", stderr: "" };
        };
        syncBuiltinESMExports();
      }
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
      if (${args[0] === "status"}) {
        assert.deepEqual(listenerLookups, [${JSON.stringify(new URL(catalog.origin).port)}]);
      }
    `
    const command = [process.execPath, "--import", "tsx", "--input-type=module", "-e", script]
    const launcher = steps ? ["python3", "-I", path.join(cwd, "tests/integration/models-select-pty.py"), JSON.stringify(steps), JSON.stringify(size), ...command] : command
    const result = await new Promise<{ code: number; output: string }>((resolve, reject) => {
      const child = execFile(launcher[0], launcher.slice(1), {
        cwd, timeout: 15_000,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: os.tmpdir(), TMP: os.tmpdir(), TEMP: os.tmpdir(), TSX_DISABLE_CACHE: "1", ...testHomeEnv(home), CODEX_HOME: codexHome, TERM: "xterm-256color", ...(!color && { NO_COLOR: "" }), LANG: "C", LC_ALL: "C" },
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
  assert.match(result.output, /GitHub Copilot app +! manual/)
  assert.match(result.output, /^[\x09\x0a\x0d\x20-\x7e]*$/, "ASCII fixture output stays ASCII in a C locale without color")
  assert.match(await fs.readFile(f.client, "utf8"), /model = "beta"/)
  const receipts = await fs.readdir(path.join(f.home, ".copilot-relay", "setup-receipts"))
  assert.ok(receipts.includes("codex-cli.json"))
  assert.ok(!receipts.includes("copilot-app.json"))
})

test("a damaged client choice blocks apply without guessing, but does not block saving models alone", async (t) => {
  const f = await fixture(t)
  const picks = path.join(f.home, ".copilot-relay", "client-picks.json")
  const invalid = '{"targets":"test-private-api-key"}'
  await fs.writeFile(picks, invalid)
  const apply = await f.run(["setup", "codex-cli"])
  assert.equal(apply.code, 1, apply.output)
  assert.match(apply.output, /saved client choice/i)
  assert.equal(await fs.readFile(f.client, "utf8"), f.originalClient)
  const save = await f.run(["models", "select", "gamma"])
  assert.equal(save.code, 0, save.output)
  assert.match(save.output, /Client settings unchanged/)
  assert.equal(await fs.readFile(picks, "utf8"), invalid)
  assert.equal(await fs.readFile(f.client, "utf8"), f.originalClient)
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

test("confirmed named choices include failed, skipped and manual clients without replacing other picks", async (t) => {
  const f = await fixture(t)
  const picks = path.join(f.home, ".copilot-relay", "client-picks.json")
  const pending = await f.run(["setup", "copilot-app", "copilot-cli"])
  assert.equal(pending.code, 0, pending.output)
  assert.deepEqual(JSON.parse(await fs.readFile(picks, "utf8")).targets, ["copilot-cli", "copilot-app"])
  await fs.writeFile(f.client, "[not valid TOML")
  const failed = await f.run(["setup", "codex-cli", "--yes"])
  assert.equal(failed.code, 2, failed.output)
  assert.match(failed.output, /Codex CLI.*failed/)
  assert.deepEqual(JSON.parse(await fs.readFile(picks, "utf8")).targets, ["codex-cli", "copilot-cli", "copilot-app"])
  const verifications = path.join(path.dirname(picks), "client-verifications")
  assert.deepEqual((await fs.readdir(verifications)).sort(), ["codex-cli.json", "copilot-app.json", "copilot-cli.json"])
  const metadata = async () => Promise.all([picks, ...["codex-cli", "copilot-cli", "copilot-app"].map((id) => path.join(verifications, `${id}.json`))].map(async (file) => ({
    content: await fs.readFile(file, "utf8"), modified: (await fs.stat(file, { bigint: true })).mtimeNs,
  })))
  const before = await metadata()
  const save = await f.run(["models", "select", "gamma"])
  assert.equal(save.code, 0, save.output)
  if (process.platform !== "win32") {
    const cancelled = await f.run(["setup", "codex-cli"], [["Save and apply", "\u0003"]])
    assert.match(cancelled.output, /Cancelled/)
  }

  assert.deepEqual(await metadata(), before)
})

test("whole review starts from the saved picks and an empty confirmation stays empty", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t)
  const picks = path.join(f.home, ".copilot-relay", "client-picks.json")
  const named = await f.run(["setup", "codex-cli", "--yes"])
  assert.equal(named.code, 0, named.output)
  const before = await fs.readFile(f.client)
  const down = "\u001b[B"
  const openChoices: Array<[string, string]> = [["Enter: review", "\r"], ["Save and apply", down.repeat(2) + "\r"]]
  const confirmed = await f.run(["setup"], [...openChoices, ["Space: toggle", down.repeat(2) + " \r"], ["Save and apply", "\r"]])
  assert.equal(confirmed.code, 0, confirmed.output)
  assert.match(confirmed.output, /\[ \] claude-code-cli/)
  assert.match(confirmed.output, /\[x\] codex-cli/)
  assert.doesNotMatch(confirmed.output, /\[x\] codex-app/)
  assert.deepEqual(JSON.parse(await fs.readFile(picks, "utf8")).targets, [])
  assert.deepEqual(await fs.readFile(f.client), before)
  const reopened = await f.run(["setup"], [...openChoices, ["Space: toggle", "\u0003"]])
  assert.equal(reopened.code, 0, reopened.output)
  assert.doesNotMatch(reopened.output.slice(reopened.output.lastIndexOf("Choose clients")), /\[x\]/)
  const limited = await f.run(["setup", "codex-cli"], [["Save and apply", down.repeat(2) + "\r"], ["Space: toggle", "\u0003"]])
  assert.equal(limited.code, 0, limited.output)
  assert.match(limited.output, /\[x\] codex-cli/)
  assert.deepEqual(JSON.parse(await fs.readFile(picks, "utf8")).targets, [])
})

test("status rechecks both shared Codex files against confirmed setup without changing historical setup JSON", async (t) => {
  const f = await fixture(t)
  await fs.unlink(f.client)
  const pid = path.join(f.home, ".copilot-relay", "copilot-relay.pid")
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "parent-profile-"))
  const overrides = testHomeEnv(outside)
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]))
  Object.assign(process.env, overrides)
  t.after(async () => {
    Object.assign(process.env, previous)
    await fs.rm(outside, { recursive: true, force: true })
  })
  await assert.rejects(fs.lstat(pid), { code: "ENOENT" })
  const applied = await f.run(["setup", "codex-cli", "codex-app"])
  assert.equal(applied.code, 0, applied.output)
  await assert.rejects(fs.lstat(pid), { code: "ENOENT" })
  const status = async (codexHome?: string) => {
    const result = await f.run(["status", "--json"], undefined, undefined, false, codexHome)
    assert.equal(result.code, 1, result.output)
    assert.doesNotMatch(result.output, /requestedPath|resolvedPath|ownerOnly|digest|fixture-rotated-key/)
    const { setup, clientSetup, running } = JSON.parse(result.output)
    assert.equal(running, false)
    await assert.rejects(fs.lstat(pid), { code: "ENOENT" })
    assert.deepEqual(await fs.readdir(outside), [])
    assert.equal(clientSetup.choice, "saved")
    assert.deepEqual(setup, {
      "claude-code-cli": "unknown", "claude-code-app": "unknown", "codex-cli": "current", "codex-app": "current", "copilot-cli": "unknown", "copilot-app": "unknown",
    })
    assert.deepEqual(clientSetup.picked.map((row: { target: string }) => row.target), ["codex-cli", "codex-app"])
    return clientSetup.picked.map((row: { state: string }) => row.state)
  }

  assert.deepEqual(await status(), ["match", "match"])
  const newProfile = path.join(f.home, "different-codex")
  await fs.mkdir(newProfile)
  await fs.copyFile(f.client, path.join(newProfile, "config.toml"))
  assert.deepEqual(await status(newProfile), ["profile-changed", "profile-changed"])
  const contents = await fs.readFile(f.client)
  await fs.appendFile(f.client, "# user edit\n")
  assert.deepEqual(await status(), ["changed", "changed"])
  await fs.writeFile(f.client, contents)
  if (process.platform !== "win32") {
    await fs.chmod(f.client, 0o644)
    assert.deepEqual(await status(), ["changed", "changed"])
    await fs.chmod(f.client, 0o600)
  }

  await fs.writeFile(f.config, f.original.replace(secret, "fixture-rotated-key"))
  assert.deepEqual(await status(), ["selection-changed", "selection-changed"])
  await fs.writeFile(f.config, f.original)
  await fs.unlink(path.join(f.home, ".copilot-relay", "codex-models.json"))
  assert.deepEqual(await status(), ["missing", "missing"])
  assert.equal(f.catalog.requests.length, 1, "status does not fetch models or probe a relay")
})

test("explicit unattended whole apply authorizes all targets after a narrower setup", async (t) => {
  const f = await fixture(t)
  const picks = path.join(f.home, ".copilot-relay", "client-picks.json")
  for (const command of [["setup", "--yes"], ["models", "select", "gamma", "--apply"]]) {
    await fs.rm(picks, { force: true })
    const named = await f.run(["setup", "codex-cli"])
    assert.equal(named.code, 0, named.output)
    const all = await f.run(command)
    assert.equal(all.code, 0, all.output)
    assert.deepEqual(JSON.parse(await fs.readFile(picks, "utf8")).targets, ["claude-code-cli", "claude-code-app", "codex-cli", "codex-app", "copilot-cli", "copilot-app"])
  }
})

test("a failed proof write reports partial success and still records independent client results and history", async (t) => {
  const f = await fixture(t)
  await fs.unlink(f.client)
  const dir = path.join(f.home, ".copilot-relay")
  const proofs = path.join(dir, "client-verifications")
  await fs.mkdir(path.join(proofs, "codex-cli.json"), { recursive: true })
  const result = await f.run(["setup", "codex-cli", "codex-app"])
  assert.equal(result.code, 2, result.output)
  assert.match(result.output, /Codex CLI and app +ok applied/)
  assert.match(result.output, /could not record.*codex-cli/i)
  assert.match(await fs.readFile(f.client, "utf8"), /model = "alpha"/)
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, "client-picks.json"), "utf8")).targets, ["codex-cli", "codex-app"])
  assert.deepEqual((await fs.readdir(path.join(dir, "setup-receipts"))).sort(), ["codex-app.json", "codex-cli.json"])
  assert.ok((await fs.stat(path.join(proofs, "codex-app.json"))).isFile())
})

test("setup applies only the named target and reports verified results", async (t) => {
  const f = await fixture(t)
  const first = await f.run(["setup", "codex-cli"])
  assert.equal(first.code, 0, first.output)
  assert.match(first.output, /Codex CLI +(?:ok|✓) applied/)
  assert.match(await fs.readFile(f.client, "utf8"), /alpha/)
  const second = await f.run(["setup", "codex-cli", "--yes"])
  assert.equal(second.code, 0, second.output)
  assert.match(second.output, /Codex CLI +(?:ok|✓) unchanged/)
})

test("real terminal selection filters, reviews, goes back and saves only once", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t, { signIn: true })
  const result = await f.run(["models", "select"], [
    ["Enter: review", " /gamma\r \r"], ["Choose the default", "\u001b[B\r"],
    ["Save and apply", "\u001b[B\u001b[B\r"], ["Enter: review", "\r"], ["Save and apply", "\r"],
  ])
  assert.equal(result.code, 0, result.output)
  assert.match(result.output, /\[x\] #1 \[default\] Twins \(alpha\)/)
  assert.match(result.output, /\[x\] #2 Twins \(beta\)/)
  assert.match(result.output, /\[x\] #1 Twins \(beta\)/)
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

test("a changed client choice at confirmation is not overwritten or applied to another set", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t)
  const picks = path.join(f.home, ".copilot-relay", "client-picks.json")
  const result = await f.run(["models", "select", "gamma", "--apply"], [["Enter: review", "\r"], ["Save and apply", "\r", picks]])
  assert.equal(result.code, 1, result.output)
  assert.match(result.output, /changed since/i)
  assert.equal(await fs.readFile(picks, "utf8"), "# concurrent edit\n")
  assert.equal(await fs.readFile(f.client, "utf8"), f.originalClient)
  assert.equal(await fs.readFile(f.config, "utf8"), f.original)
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
      assert.match(visible, /Choose clients/)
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

test("terminal color distinguishes checks from focus throughout selection and review", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t)
  const down = "\u001b[B"
  const steps: Array<[string, string]> = [
    ["Enter: review", " " + down + down], ["> [ ] Gamma", "\r"],
    ["Save and apply", down.repeat(3) + "\r"], ["Space: toggle", " "],
    ["> [ ] claude-code-cli", "\u0003"],
  ]
  const size = [14, 40]
  const plain = await f.run(["models", "select"], steps, size)
  const styled = await f.run(["models", "select"], steps, size, true)
  assert.equal(plain.code, 0, plain.output)
  assert.equal(styled.code, 0, styled.output)
  assert.doesNotMatch(plain.output, /\u001b\[[\d;]*m/)
  assert.equal(stripVTControlCharacters(styled.output), stripVTControlCharacters(plain.output))
  assert.match(styled.output, /> \u001b\[32m\[x\] #1 \[default\] Twins \(alpha\)\u001b\[0m/)
  assert.match(styled.output, /> \[ \] Gamma/)
  assert.match(styled.output, /\u001b\[1mReview model selection\u001b\[22m/)
  assert.match(styled.output, /\u001b\[33mRemoved: alpha\u001b\[0m/)
  assert.match(styled.output, /\u001b\[1m[^\r\n]*Save only/)
  assert.match(styled.output, /\u001b\[3mCtrl-C: cancel\u001b\[23m/)
  assert.match(styled.output, /\u001b\[1mChoose clients\u001b\[22m/)
  assert.match(styled.output, /> \u001b\[32m\[x\] claude-code-cli\u001b\[0m/)
  assert.match(styled.output, /> \[ \] claude-code-cli/)
  assert.equal(await fs.readFile(f.config, "utf8"), f.original)
  assert.equal(await fs.readFile(f.client, "utf8"), f.originalClient)
})

test("apply reports shared Codex results once and reserves override diagnostics for --details", async (t) => {
  const f = await fixture(t)
  const claude = path.join(f.home, ".claude")
  await fs.mkdir(claude)
  await fs.writeFile(path.join(claude, "settings.json"), JSON.stringify({ env: { ANTHROPIC_MODEL: "another-model" } }))
  const args = ["models", "select", "gamma", "beta", "--apply"]
  const compact = await f.run(args, undefined, undefined, true)
  assert.equal(compact.code, 0, compact.output)
  assert.match(compact.output, /Codex CLI and app +ok applied/)
  assert.equal(compact.output.match(/ok applied/g)?.length, 1)
  assert.match(compact.output, /Claude Code CLI +! overridden/)
  assert.match(compact.output, /Copilot CLI +- skipped/)
  assert.doesNotMatch(compact.output, /If applied to clients:|ANTHROPIC_MODEL|wire API Responses, models|\u001b/)
  const detailed = await f.run([...args, "--details"])
  assert.equal(detailed.code, 0, detailed.output)
  assert.match(detailed.output, /Details[\s\S]*ANTHROPIC_MODEL/)
  assert.equal(detailed.output.match(/ANTHROPIC_MODEL/g)?.length, 1)
  assert.equal(await fs.readFile(f.config, "utf8"), f.original.replace("  - alpha", "  - gamma"))
  assert.doesNotMatch(await fs.readFile(f.client, "utf8"), /\u001b/)
})

test("small terminals refuse picker input until the choices can be seen", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t)
  const result = await f.run(["models", "select"], [["Ctrl-C: cancel", "\r\u0003"]], [8, 24], true)
  assert.equal(result.code, 0, result.output)
  const frames = result.output.split("\u001b[H\u001b[J").slice(1).map(stripVTControlCharacters)
  assert.ok(frames.length > 0)
  for (const frame of frames) {
    assert.match(frame, /Enlarge the terminal/)
    assert.doesNotMatch(frame, /Review model selection|Select models/)
    const notice = frame.split("Ctrl-C: cancel")[0]
    assert.ok(notice.split("\n").length < 8)
  }

  assert.equal(await fs.readFile(f.config, "utf8"), f.original)
})

test("a narrow save-only confirmation fits and distinguishes the next command", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t)
  const result = await f.run(["models", "select"], [["Enter: review", "\r"], ["Save only", "\r"]], [14, 40], true)
  assert.equal(result.code, 0, result.output)
  const saved = result.output.slice(result.output.lastIndexOf("Model selection saved."))
  assert.match(saved, /\u001b\[1mcopilot-relay setup\u001b\[22m/)
  assert.doesNotMatch(saved, /Client setup|https:\/\//)
  assert.ok(stripVTControlCharacters(saved).split(/\r?\n/).every((line) => displayWidth(line) <= 40), saved)
  assert.equal(await fs.readFile(f.config, "utf8"), f.original)
})

test("the paged review explains a skipped target without printing raw diagnostics", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t)
  await fs.unlink(f.client)
  await fs.rmdir(path.dirname(f.client))
  const result = await f.run(["setup", "codex-cli", "codex-app"], [["Ctrl-C: cancel", "\u001b[6~".repeat(3)], ["Ctrl-C: cancel", "\u0003"]], [14, 40], true)
  assert.equal(result.code, 0, result.output)
  const preview = stripVTControlCharacters(result.output).split("Cancelled.")[0]
  assert.match(preview, /codex-cli: skipped/)
  assert.match(preview, /codex-app: skipped/)
  assert.match(preview, /Codex settings not found\./)
  assert.doesNotMatch(preview, /has not run here|model_providers|inferenceModels|\/responses/)
  assert.equal(await fs.readFile(f.config, "utf8"), f.original)
  await assert.rejects(fs.stat(path.dirname(f.client)), { code: "ENOENT" })
})
