import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import fs from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { syncBuiltinESMExports } from "node:module"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"
import { promisify } from "node:util"

const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-background-"))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.CONSOLA_LEVEL = "0"
delete process.env.XDG_CONFIG_HOME

// Every command the job code would run, answered by a fake service manager. A command with no
// answer fails the test, so nothing here can reach a real job or process.
type Answer = { code?: number; stdout?: string; stderr?: string }
let answer: (file: string, args: Array<string>) => Answer = () => {
  throw new Error("unexpected command")
}

let commands: Array<string> = []
const execute = async (file: string, args: Array<string>) => {
  commands.push([file, ...args].join(" "))
  const { code = 0, stdout = "", stderr = "" } = answer(file, args)
  if (code !== 0) {
    throw Object.assign(new Error("failed"), { code, stdout, stderr })
  }

  return { stdout, stderr }
}

childProcess.execFile = Object.assign(() => {
  throw new Error("unexpected execFile")
}, { [promisify.custom]: execute }) as never

syncBuiltinESMExports()

const { findMissingProgram, findOtherJobs, jobName, loadBackgroundJob, readBackgroundJob, readJobCommand, unloadBackgroundJob } = await import("../../src/lib/background-job")
const { startInBackground } = await import("../../src/background")
const { flushLogs, log } = await import("../../src/lib/log")
const { renderStatus } = await import("../../src/status")

test.after(async () => {
  await flushLogs()
  await fs.rm(home, { recursive: true, force: true })
})

const onPlatform = (t: TestContext, name: NodeJS.Platform) => {
  const real = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { ...real, value: name })
  const realGetuid = process.getuid
  process.getuid = () => 501
  commands = []
  t.after(() => {
    Object.defineProperty(process, "platform", real)
    process.getuid = realGetuid
  })
}

/** One service manager's behavior: a loaded job stays listed for a while after it is told to go. */
const fakeManager = (onLoad: () => void = () => {}) => {
  const job = { loaded: false, running: false, lingers: 0, exitStatus: 0 }
  const load = () => {
    if (job.loaded) {
      return { code: 5, stderr: "Bootstrap failed: 5: Input/output error\nmore" }
    }

    Object.assign(job, { loaded: true, running: true })
    onLoad()
    return {}
  }

  const unload = () => {
    job.running = false
    job.lingers = 2
    return {}
  }

  const list = () => {
    if (job.loaded && !job.running && job.lingers > 0 && --job.lingers === 0) {
      job.loaded = false
    }

    return job.loaded
  }

  answer = (file, args) => {
    // The job's renamed Node, tried once on Windows.
    if (args[0] === "--version") {
      return {}
    }

    const command = `${file} ${args.filter((arg) => arg !== "--user")[0]}`
    switch (command) {
      case "launchctl enable":
      case "systemctl daemon-reload": {
        return {}
      }

      case "launchctl bootstrap":
      case "systemctl enable": {
        return load()
      }

      case "schtasks.exe /Create": {
        return {}
      }

      case "schtasks.exe /Run": {
        return load()
      }

      case "launchctl bootout":
      case "systemctl disable":
      case "schtasks.exe /Delete": {
        return unload()
      }

      // Ending the task's process leaves the task, which would start it again within a minute.
      case "schtasks.exe /End": {
        job.running = false
        return {}
      }

      case "launchctl print": {
        assert.equal(args[1], `gui/501/${jobName}`)
        return list()
          ? { stdout: `gui/501/${jobName} = {\n${job.running ? "\tpid = 42\n" : ""}\tlast exit code = ${job.exitStatus || "(never exited)"}\n}` }
          : { code: 113 }
      }

      // The relay the job started, as stop and status identify one: pid 42 holds the port.
      case "lsof -a": {
        return { stdout: "p42\nfcwd\nn/" }
      }

      // No process holds the port or looks like a relay.
      case "lsof -nP": {
        return { code: 1 }
      }

      case "ps -axo": {
        return {}
      }

      case "ps -p": {
        return { stdout: args.at(-1) === "lstart=" ? "Thu Dec 24 12:00:00 2026" : "node /usr/local/bin/copilot-relay start" }
      }

      case "systemctl show": {
        const loaded = list()
        return { stdout: `LoadState=${loaded ? "loaded" : "not-found"}\nActiveState=${job.running ? "active" : "inactive"}\nUnitFileState=${loaded ? "enabled" : ""}\nExecMainCode=${job.running ? 0 : 1}\nExecMainStatus=${job.exitStatus}\nNRestarts=0\n` }
      }

      case "powershell.exe -NoProfile": {
        return { stdout: args.at(-1)!.includes("TaskName -eq") && list() ? `${job.running ? 4 : 3}\r\n` : "" }
      }

      default: {
        throw new Error(`unexpected command ${command}`)
      }
    }
  }

  return job
}

const command = { node: process.execPath, entry: "/opt/a&b/100%$x/copilot-relay" }
const program = (name = "Copilot Relay") => path.join(home, ".copilot-relay", "background", name)
const jobFiles = {
  darwin: path.join(home, "Library", "LaunchAgents", `${jobName}.plist`),
  linux: path.join(home, ".config", "systemd", "user", `${jobName}.service`),
}

for (const platform of ["darwin", "linux", "win32"] as const) {
  test(`the ${platform} job loads, reloads once the old one is gone, and unloads`, async (t) => {
    onPlatform(t, platform)
    fakeManager()
    assert.equal(await readBackgroundJob(), undefined)
    assert.equal(await unloadBackgroundJob(true), false)

    await loadBackgroundJob(command)
    assert.equal((await readBackgroundJob())?.running, true)

    // Loading while the old job is still going would fail, so the unload waits for it.
    assert.equal(await unloadBackgroundJob(false), true)
    await loadBackgroundJob(command)
    assert.equal(await unloadBackgroundJob(true), true)
    assert.equal(await readBackgroundJob(), undefined)
    if (platform !== "win32") {
      await assert.rejects(fs.stat(jobFiles[platform]), { code: "ENOENT" })
    }
  })
}

for (const platform of ["darwin", "linux", "win32"] as const) {
  test(`the ${platform} job runs Node under the relay's name, and forgetting it removes that program`, async (t) => {
    onPlatform(t, platform)
    fakeManager()
    const file = program(platform === "win32" ? "Copilot Relay.exe" : "Copilot Relay")
    await loadBackgroundJob(command)
    if (platform === "win32") {
      assert.equal((await fs.stat(file)).size, (await fs.stat(process.execPath)).size)
    } else {
      assert.equal(await fs.readlink(file), process.execPath)
    }

    await unloadBackgroundJob(true)
    await assert.rejects(fs.lstat(file), { code: "ENOENT" })
  })
}

test("an upgrade removes the program under its old name and keeps the user's own files", async (t) => {
  onPlatform(t, "linux")
  fakeManager()
  const oldProgram = program("copilot-relay")
  const userFile = program("notes.txt")
  await fs.mkdir(path.dirname(oldProgram), { recursive: true })
  await fs.writeFile(oldProgram, "")
  await fs.writeFile(userFile, "mine")

  await loadBackgroundJob(command)
  await assert.rejects(fs.lstat(oldProgram), { code: "ENOENT" })
  assert.equal(await fs.readFile(userFile, "utf8"), "mine")

  await unloadBackgroundJob(true)
  assert.equal(await fs.readFile(userFile, "utf8"), "mine")
  await fs.rm(userFile)
})

test("Windows copies Node when it may not be linked", async (t) => {
  onPlatform(t, "win32")
  fakeManager()
  const node = path.join(home, "protected-node.exe")
  await fs.writeFile(node, "node")
  t.mock.method(fs, "link", async () => {
    throw Object.assign(new Error("denied"), { code: "EPERM" })
  })
  await loadBackgroundJob({ ...command, node })
  assert.equal(await fs.readFile(program("Copilot Relay.exe"), "utf8"), "node")
  await unloadBackgroundJob(true)
})

test("a computer that blocks the renamed program runs Node itself", async (t) => {
  onPlatform(t, "win32")
  fakeManager()
  const respond = answer
  let task = ""
  answer = (file, args) => {
    if (args[0] === "--version") {
      return { code: 1, stderr: "This program is blocked by group policy." }
    }

    if (args[0] === "/Create") {
      task = readFileSync(args[args.indexOf("/XML") + 1]!, "utf16le")
    }

    return respond(file, args)
  }

  await loadBackgroundJob(command)
  assert.ok(task.includes(`<Arguments>--headless &#34;${process.execPath}&#34; `), task)
  await assert.rejects(fs.stat(program("Copilot Relay.exe")), { code: "ENOENT" })
  await unloadBackgroundJob(true)
})

test("the LaunchAgent restarts only after a failed exit and is not slowed down by macOS", async (t) => {
  onPlatform(t, "darwin")
  fakeManager()
  await loadBackgroundJob(command)
  const plist = await fs.readFile(jobFiles.darwin, "utf8")

  assert.ok(plist.includes(`<array><string>${program()}</string>`))
  assert.match(plist, /<string>\/opt\/a&#38;b\/100%\$x\/copilot-relay<\/string><string>start<\/string><\/array>/)
  assert.match(plist, /<key>KeepAlive<\/key><dict><key>SuccessfulExit<\/key><false\/><\/dict>/)
  assert.match(plist, /<key>ProcessType<\/key><string>Interactive<\/string>/)
  assert.doesNotMatch(plist, /StandardOutPath|StandardErrorPath/)

  // macOS tells the user of every write, so the same content is not written again.
  const { mtimeMs } = await fs.stat(jobFiles.darwin)
  await unloadBackgroundJob(false)
  await loadBackgroundJob(command)
  assert.equal((await fs.stat(jobFiles.darwin)).mtimeMs, mtimeMs)
  await unloadBackgroundJob(true)
})

test("the systemd unit escapes its paths and keeps retrying once a minute", async (t) => {
  onPlatform(t, "linux")
  fakeManager()
  await loadBackgroundJob(command)
  const unit = await fs.readFile(jobFiles.linux, "utf8")

  assert.match(unit, /^ExecStart="[^"]*Copilot Relay" "\/opt\/a&b\/100%%\$\$x\/copilot-relay" start$/m)
  assert.match(unit, /^Restart=on-failure\nRestartSec=60$/m)
  assert.match(unit, /^StartLimitIntervalSec=0$/m)
  await unloadBackgroundJob(true)
})

test("the scheduled task belongs to the user, has no time limit and never runs twice", async (t) => {
  onPlatform(t, "win32")
  fakeManager()
  const respond = answer
  let task = ""
  let file = ""
  answer = (program, args) => {
    if (args[0] === "/Create") {
      file = args[args.indexOf("/XML") + 1]!
      task = readFileSync(file, "utf16le")
    }

    return respond(program, args)
  }

  await loadBackgroundJob({ node: process.execPath, entry: "C:\\a&b\\main.js" })

  assert.match(task, /^\uFEFF<\?xml version="1\.0" encoding="UTF-16"\?>/)
  assert.ok(task.includes(`<Arguments>--headless &#34;${program("Copilot Relay.exe")}&#34; `))
  assert.match(task, /&#34; &#34;C:\\a&#38;b\\main\.js&#34; start<\/Arguments>/)
  assert.match(task, /<Interval>PT1M<\/Interval>/)
  assert.match(task, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/)
  assert.match(task, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/)
  assert.match(task, /<RunLevel>LeastPrivilege<\/RunLevel>/)
  await assert.rejects(fs.stat(file), { code: "ENOENT" })
})

test("the last run's ending is read from each system", async (t) => {
  for (const [platform, answered, expected] of [
    ["darwin", { stdout: "x = {\n\tstate = spawn scheduled\n\tlast exit code = 1\n}" }, { running: false, lastExit: "exit 1" }],
    ["darwin", { stdout: "x = {\n\tpid = 4\n\tlast terminating signal = Killed: 9\n}" }, { running: true, lastExit: "signal 9" }],
    ["darwin", { stdout: "x = {\n\tpid = 4\n\tlast exit code = (never exited)\n}" }, { running: true }],
    ["darwin", { code: 113 }, undefined],
    ["linux", { stdout: "LoadState=loaded\nActiveState=activating\nUnitFileState=enabled\nExecMainCode=1\nExecMainStatus=1\n" }, { running: false, lastExit: "exit 1" }],
    ["linux", { stdout: "LoadState=loaded\nActiveState=activating\nUnitFileState=enabled\nExecMainCode=2\nExecMainStatus=9\n" }, { running: false, lastExit: "signal 9" }],
    ["linux", { code: 1, stderr: "Failed to connect to bus" }, undefined],
    ["win32", { stdout: "3\r\n" }, { running: false }],
    ["win32", { stdout: "" }, undefined],
  ] as const) {
    onPlatform(t, platform)
    answer = () => answered
    assert.deepEqual(await readBackgroundJob(), expected, `${platform} ${JSON.stringify(answered)}`)
  }
})

test("a job that cannot be loaded gives one line with the system's reason", async (t) => {
  onPlatform(t, "linux")
  answer = (_file, args) => args.includes("daemon-reload") ? { code: 1, stderr: "Failed to connect to bus: No medium found\nhint" } : {}

  await assert.rejects(loadBackgroundJob(command), {
    message: "Could not start the background job: systemctl daemon-reload failed (Failed to connect to bus: No medium found).",
  })
  await assert.rejects(fs.stat(jobFiles.linux), { code: "ENOENT" })
})

test("only an installed copilot-relay can become a job", () => {
  assert.throws(() => readJobCommand("/repo/src/main.ts"), /npm install -g copilot-relay/)
  assert.throws(() => readJobCommand(path.join("/home/u/.npm/_npx/ab12/node_modules/.bin/copilot-relay")), /npm install -g copilot-relay/)
  assert.equal(readJobCommand("/usr/local/bin/copilot-relay").entry, "/usr/local/bin/copilot-relay")
})

// The commands below really listen on a port, as the relay the job starts would.
const relayConfig = async (port: number) => {
  await fs.mkdir(path.join(home, ".copilot-relay"), { recursive: true })
  await fs.writeFile(path.join(home, ".copilot-relay", "config.yaml"), `host: 127.0.0.1\nport: ${port}\nmodels:\n  - gpt-6.2-astra\n`)
  await fs.writeFile(path.join(home, ".copilot-relay", "github_token"), "test-token")
}

const freePort = async (): Promise<number> => {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as { port: number }
  await new Promise((resolve) => server.close(resolve))
  return port
}

const captureLog = (t: TestContext): Array<string> => {
  const lines: Array<string> = []
  for (const level of ["info", "error"] as const) {
    t.mock.method(log, level, (line: string) => {
      lines.push(line)
    })
  }

  return lines
}

const installed = (t: TestContext) => {
  const argv = process.argv
  t.mock.method(process, "kill", (pid: number, signal: number) => {
    assert.deepEqual([pid, signal], [42, 0], "only the fake relay's existence may be asked")
    return true
  })
  process.argv = [argv[0]!, "/usr/local/bin/copilot-relay"]
  t.after(() => {
    process.argv = argv
    process.exitCode = undefined
  })
}

test("start --background waits for the relay, leaves a running one alone, and refuses beside another job", async (t) => {
  onPlatform(t, "darwin")
  installed(t)
  const lines = captureLog(t)
  const port = await freePort()
  await relayConfig(port)
  let relay: Server | undefined
  t.after(() => relay?.close())
  const pidFile = path.join(home, ".copilot-relay", "copilot-relay.pid")
  const job = fakeManager(() => {
    writeFileSync(pidFile, JSON.stringify({ host: "127.0.0.1", port, pid: 42, startedAt: "" }))
    relay = createServer((_request, response) => response.end("{\"ok\":true,\"version\":\"1.0.0\"}")).listen(port, "127.0.0.1")
  })

  const foreign = path.join(home, "Library", "LaunchAgents", "com.example.relay.plist")
  await fs.mkdir(path.dirname(foreign), { recursive: true })
  await fs.writeFile(foreign, "<string>/usr/local/bin/copilot-relay</string>")
  assert.deepEqual(await findOtherJobs(), [foreign])
  await startInBackground()
  assert.equal(job.loaded, false)
  assert.match(lines.at(-1)!, /com\.example\.relay\.plist.*left unchanged/)
  assert.equal(process.exitCode, 1)
  assert.equal(await fs.readFile(foreign, "utf8"), "<string>/usr/local/bin/copilot-relay</string>")
  await fs.rm(foreign)

  process.exitCode = undefined
  await startInBackground()
  assert.equal(process.exitCode, undefined)
  assert.ok(lines.some((line) => line.includes(`runs in the background on http://127.0.0.1:${port}`)), lines.join("\n"))

  commands = []
  await startInBackground()
  assert.match(lines.at(-1)!, /already runs in the background/)
  assert.ok(commands.every((line) => line.startsWith("launchctl print")), commands.join("\n"))
  await unloadBackgroundJob(true)
})

test("a relay that does not come up is removed again, with the reason", async (t) => {
  onPlatform(t, "darwin")
  installed(t)
  const lines = captureLog(t)
  await relayConfig(await freePort())
  const logs = path.join(home, ".copilot-relay", "logs")
  await fs.mkdir(logs, { recursive: true })
  const { getLogPath } = await import("../../src/lib/paths")
  const job = fakeManager(() => {
    setTimeout(async () => {
      await fs.appendFile(getLogPath(), `${new Date().toISOString()} error Startup preflight failed: no network\n`)
      job.running = false
      job.exitStatus = 1
    }, 700)
  })

  await startInBackground()
  assert.match(lines.at(-1)!, /did not start, so the background job was removed\. Reason: Startup preflight failed: no network/)
  assert.equal(process.exitCode, 1)
  assert.equal(job.loaded, false)
  await assert.rejects(fs.stat(jobFiles.darwin), { code: "ENOENT" })
})

test("a restart that does not come up keeps the job, which goes on trying", async (t) => {
  onPlatform(t, "darwin")
  installed(t)
  const lines = captureLog(t)
  await fs.rm(path.join(home, ".copilot-relay", "copilot-relay.pid"), { force: true })
  await relayConfig(await freePort())
  const job = fakeManager(() => {
    setTimeout(() => {
      job.running = false
      job.exitStatus = 1
    }, 700)
  })

  await loadBackgroundJob(command)
  await startInBackground({ restart: true })
  assert.match(lines.at(-1)!, /did not start yet; the background job tries again every minute/)
  assert.equal(process.exitCode, 1)
  assert.equal(job.loaded, true)
  await unloadBackgroundJob(true)
})

test("a restart onto a port another program holds changes nothing", async (t) => {
  onPlatform(t, "darwin")
  installed(t)
  const lines = captureLog(t)
  const other = createServer().listen(0, "127.0.0.1")
  await new Promise((resolve) => other.once("listening", resolve))
  t.after(() => other.close())
  await relayConfig((other.address() as { port: number }).port)
  const job = fakeManager()

  await loadBackgroundJob(command)
  commands = []
  await startInBackground({ restart: true })
  assert.match(lines.at(-1)!, /Port \d+ is in use/)
  assert.equal(job.loaded, true)
  assert.ok(!commands.some((line) => /bootout|bootstrap/.test(line)), commands.join("\n"))
  await unloadBackgroundJob(true)
})

test("a scheduled task that cannot be run is deleted, or Windows would start it within a minute", async (t) => {
  onPlatform(t, "win32")
  answer = (_file, args) => args.includes("/Run") ? { code: 1, stderr: "Access is denied." } : {}
  await assert.rejects(loadBackgroundJob(command), /Could not start the background job/)
  assert.ok(commands.some((line) => line.startsWith("schtasks.exe /Delete /TN copilot-relay-background")), commands.join("\n"))
  await assert.rejects(fs.stat(program("Copilot Relay.exe")), { code: "ENOENT" })
})

test("a file of that name the user wrote is refused, not replaced or deleted", async (t) => {
  onPlatform(t, "linux")
  fakeManager()
  await fs.mkdir(path.dirname(jobFiles.linux), { recursive: true })
  const own = path.join(home, "own.service")
  await fs.writeFile(own, "[Service]\nExecStart=/my/relay\n")
  // Creating a link needs a special right on Windows.
  const link = os.platform() === "win32" ? [] : [() => fs.symlink(own, jobFiles.linux)]
  for (const place of [() => fs.copyFile(own, jobFiles.linux), ...link]) {
    await place()
    await assert.rejects(loadBackgroundJob(command), /was not written by copilot-relay/)
    await assert.rejects(unloadBackgroundJob(true), /was not written by copilot-relay/)
    assert.equal(await fs.readFile(jobFiles.linux, "utf8"), "[Service]\nExecStart=/my/relay\n")
    await fs.unlink(jobFiles.linux)
  }

  assert.ok(!commands.some((line) => /enable|disable/.test(line)), commands.join("\n"))
})

test("a system that cannot be asked is an error, not an absent job", async (t) => {
  onPlatform(t, "win32")
  answer = () => ({ code: 1, stderr: "Access is denied." })
  await assert.rejects(readBackgroundJob(), /Could not ask the system.*Access is denied/)
  await assert.rejects(unloadBackgroundJob(true), /Could not ask the system/)
})

test("a second start that loses the race leaves the winner's job", async (t) => {
  onPlatform(t, "darwin")
  const job = fakeManager()
  await loadBackgroundJob(command)
  await assert.rejects(loadBackgroundJob(command), /Input\/output error/)
  assert.equal(job.loaded, true)
  await fs.stat(jobFiles.darwin)
  await unloadBackgroundJob(true)
})

test("a taken port is reported before any job is written", async (t) => {
  onPlatform(t, "linux")
  installed(t)
  const lines = captureLog(t)
  const other = createServer().listen(0, "127.0.0.1")
  await new Promise((resolve) => other.once("listening", resolve))
  t.after(() => other.close())
  await relayConfig((other.address() as { port: number }).port)
  const job = fakeManager()

  await startInBackground()
  assert.match(lines.at(-1)!, /Port \d+ is in use.*copilot-relay stop/)
  assert.equal(job.loaded, false)
  await assert.rejects(fs.stat(jobFiles.linux), { code: "ENOENT" })
})

test("status names a path the job needs and that is gone", { skip: process.platform === "win32" && "POSIX paths" }, async (t) => {
  onPlatform(t, "linux")
  installed(t)
  fakeManager()
  // Characters each format escapes are read back as the real path.
  const kept = path.join(home, "a&b 100%$x \\q")
  await fs.writeFile(kept, "")
  for (const platform of ["darwin", "linux"] as const) {
    Object.defineProperty(process, "platform", { configurable: true, value: platform })
    await loadBackgroundJob({ node: kept, entry: "/gone/a&b/copilot-relay" })
    assert.equal(await findMissingProgram(), "/gone/a&b/copilot-relay", platform)
    await unloadBackgroundJob(true)

    await loadBackgroundJob({ node: kept, entry: kept })
    assert.equal(await findMissingProgram(), undefined, platform)
    await unloadBackgroundJob(true)
  }
})

test("status shows the login job only when there is one", () => {
  const status = {
    clientSetup: { choice: "unrecorded" as const, picked: [], unpicked: [], previous: [] },
    config: { models: [] } as never, configPath: "/c", logPath: "/l", logLevel: "info", running: false, setup: {}, thinkEffort: "max", version: "1.0.0",
  }
  const row = (background?: Parameters<typeof renderStatus>[0]["background"]) =>
    renderStatus({ ...status, ...(background && { background }) }, false, true).find((line) => line.includes("login job"))

  assert.equal(row(), undefined)
  assert.equal(row({ running: true }), "  ✓ login job on")
  assert.equal(row({ running: true, lastExit: "signal 9" }), "  ✓ login job on (last ended: signal 9)")
  assert.equal(row({ running: false, lastExit: "exit 1" }), "  ! login job on (last ended: exit 1)")
  assert.equal(row({ running: false, missing: "/gone/node" }), "  ✗ login job broken — /gone/node is gone; run copilot-relay restart")
})
