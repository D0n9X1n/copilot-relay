import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { stripVTControlCharacters } from "node:util"
import { testHomeEnv } from "../fixtures/test-home.mjs"

const entry = new URL("../../src/main.ts", import.meta.url)
const cwd = fileURLToPath(new URL("../../", import.meta.url))

// The runner's environment without the relaunch marker, which would make a child skip the very
// relaunch a test checks.
const runnerEnv = (): NodeJS.ProcessEnv => {
  const { COPILOT_RELAY_YOUNG_GENERATION_MIB: _marker, ...rest } = process.env
  return rest
}

interface Run {
  code: number
  output: string
}

// Runs `copilot-relay <command>` in a child with a stubbed process.execve that prints its call and
// exits, and with every network path closed, so a relaunch shows as EXECVE and anything that
// reaches authentication or a stop shows as NETWORK_ACCESS_FORBIDDEN or STOP_SCAN.
const runRelay = async (
  home: string,
  command: "start" | "restart",
  env: NodeJS.ProcessEnv = {},
  withExecve = true,
): Promise<Run> => {
  const script = `
    import net from "node:net";
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    import { promisify } from "node:util";
    const forbidden = () => {
      console.log("NETWORK_ACCESS_FORBIDDEN");
      throw new Error("NETWORK_ACCESS_FORBIDDEN");
    };
    net.Socket.prototype.connect = forbidden;
    globalThis.fetch = async () => forbidden();
    // A private HOME does not isolate stop's global process scan. No child here can read the
    // process table or send a signal, so a regression cannot reach a real relay.
    const scan = () => {
      console.log("STOP_SCAN");
      throw new Error("STOP_SCAN");
    };
    for (const name of ["execFile", "execFileSync", "spawn", "spawnSync", "exec", "execSync"]) {
      childProcess[name] = scan;
    }
    childProcess.execFile[promisify.custom] = async (file, args) => {
      // Restart first asks the system about a background job; there is none.
      if (file === "launchctl") throw Object.assign(new Error("no job"), { code: 113 });
      if (file === "systemctl" || args.join(" ").includes("Get-ScheduledTask")) return { stdout: "", stderr: "" };
      return scan();
    };
    process.kill = () => {
      console.log("UNEXPECTED_SIGNAL");
      throw new Error("UNEXPECTED_SIGNAL");
    };
    syncBuiltinESMExports();
    ${withExecve ? `process.execve = (file, args, env) => {
      console.log("EXECVE " + JSON.stringify({
        sameNode: file === process.execPath,
        argv0: args[0] === process.argv0,
        args: args.slice(1).map((arg) => arg.replaceAll("\\\\", "/").split("/").pop()),
        nodeOptions: env.NODE_OPTIONS,
        marker: env.COPILOT_RELAY_YOUNG_GENERATION_MIB,
      }));
      process.exit(0);
    };` : "delete process.execve;"}
    process.argv = [process.execPath, ${JSON.stringify(fileURLToPath(entry))}, ${JSON.stringify(command)}];
    await import(${JSON.stringify(entry.href)});
  `

  return await new Promise<Run>((resolve, reject) => {
    const child = execFile(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", script],
      {
        cwd,
        // tsx compiles the relay without its disk cache, which can take over 10 seconds on Windows.
        timeout: 60_000,
        env: { ...runnerEnv(), ...testHomeEnv(home), NO_COLOR: "1", NODE_OPTIONS: "", ...env },
      },
      (error, stdout, stderr) => {
        const code = error ? error.code : 0

        if (error?.killed || typeof code !== "number") {
          reject(error ?? new Error("Missing exit code"))
          return
        }

        resolve({ code, output: stripVTControlCharacters(stdout + stderr) })
      },
    )

    child.stdin?.end()
  })
}

const withHome = async (config: string | undefined, run: (home: string) => Promise<void>): Promise<void> => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-young-gen-"))

  try {
    if (config !== undefined) {
      const configPath = path.join(home, ".copilot-relay", "config.yaml")
      await fs.mkdir(path.dirname(configPath), { recursive: true })
      // A port no relay on this machine uses, since start first asks whether one answers there.
      await fs.writeFile(configPath, `${config}port: 45001\n`)
    }

    await run(home)
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
}

// The relay relaunches only where a failed execve throws instead of aborting, and never on Windows.
const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number)
const relaunchSkip = process.platform === "win32" || nodeMajor < 26 || (nodeMajor === 26 && nodeMinor < 1)
  ? "the relay does not relaunch on this platform or Node version"
  : false

const execveCall = (output: string): Record<string, unknown> | undefined => {
  const line = output.split(/\r?\n/).find((text) => text.startsWith("EXECVE "))
  return line === undefined ? undefined : JSON.parse(line.slice("EXECVE ".length)) as Record<string, unknown>
}

for (const command of ["start", "restart"] as const) {
  test(`${command} relaunches with the young generation sized before any other startup work`, { skip: relaunchSkip }, async () => {
    await withHome("youngGenerationMiB: 4\n", async (home) => {
      const result = await runRelay(home, command, { NODE_OPTIONS: "--no-deprecation" })

      assert.equal(result.code, 0, result.output)
      const call = execveCall(result.output)
      assert.ok(call, result.output)
      const args = call.args as Array<string>

      // The same Node switches, then the entry and command the process was started with.
      assert.equal(call.sameNode, true)
      assert.deepEqual(args.slice(0, 5).filter((arg) => arg !== args[4]), ["--import", "tsx", "--input-type=module", "--eval"])
      assert.deepEqual(args.slice(-2), ["main.ts", command])
      // argv[0] is passed through, so ps shows the command the process was started with.
      assert.equal(call.argv0, true)
      assert.equal(call.nodeOptions, "--no-deprecation --max-semi-space-size=4")
      assert.equal(call.marker, "4")
      assert.doesNotMatch(result.output, /NETWORK_ACCESS_FORBIDDEN|STOP_SCAN|UNEXPECTED_SIGNAL|Starting copilot-relay/)
      // No log file is created before the relaunch.
      await assert.rejects(fs.readdir(path.join(home, ".copilot-relay", "logs")), { code: "ENOENT" })
    })
  })
}

test("a fresh install relaunches with the shipped 4 MiB default", { skip: relaunchSkip }, async () => {
  await withHome(undefined, async (home) => {
    const result = await runRelay(home, "start")

    assert.equal(execveCall(result.output)?.nodeOptions, "--max-semi-space-size=4", result.output)
    assert.match(
      await fs.readFile(path.join(home, ".copilot-relay", "config.yaml"), "utf8"),
      /^youngGenerationMiB: 4$/m,
    )
  })
})

for (const [label, config, env, withExecve] of [
  ["youngGenerationMiB is 0", "youngGenerationMiB: 0\n", {}, true],
  ["NODE_OPTIONS already sizes it", "youngGenerationMiB: 4\n", { NODE_OPTIONS: "--max-semi-space-size=16" }, true],
  ["process.execve is unavailable", "youngGenerationMiB: 4\n", {}, false],
] as const) {
  test(`start does not relaunch when ${label}`, async () => {
    await withHome(config, async (home) => {
      const result = await runRelay(home, "start", env, withExecve)

      assert.equal(execveCall(result.output), undefined, result.output)
      // Startup carries on past the relaunch point to authentication, which the test forbids.
      assert.match(result.output, /NETWORK_ACCESS_FORBIDDEN|Young generation:/)
    })
  })
}

test("an invalid youngGenerationMiB stops start before any relaunch", async () => {
  await withHome("youngGenerationMiB: 99\n", async (home) => {
    const result = await runRelay(home, "start")

    assert.equal(result.code, 1)
    assert.match(result.output, /Invalid youngGenerationMiB/)
    assert.equal(execveCall(result.output), undefined)
  })
})

// Runs `restart` with a refused execve and a stubbed process scan. With failStop, the scan
// itself fails, as a stop that cannot discover processes does.
const runFailedRestart = async (home: string, failStop: boolean): Promise<{ events: Array<string>; output: string }> => {
  const script = `
    import childProcess from "node:child_process";
    import net from "node:net";
    import { syncBuiltinESMExports } from "node:module";
    import { promisify } from "node:util";
    const events = [];
    const print = () => console.log("EVENTS " + JSON.stringify(events));
    process.on("exit", print);
    process.execve = () => {
      events.push("execve");
      throw Object.assign(new Error("execve refused"), { code: "EACCES" });
    };
    // stop scans every process on the machine; this answers that nothing is running, or fails,
    // and refuses every signal, so the test cannot reach a real relay.
    const scan = () => {
      events.push("stop-scan");
      throw new Error("STOP_SCAN");
    };
    for (const name of ["execFile", "execFileSync", "spawn", "spawnSync", "exec", "execSync"]) {
      childProcess[name] = scan;
    }
    childProcess.execFile[promisify.custom] = async (file, args) => {
      // Restart first asks the system about a background job; there is none.
      if (file === "launchctl") throw Object.assign(new Error("no job"), { code: 113 });
      if (file === "systemctl" || args.join(" ").includes("Get-ScheduledTask")) return { stdout: "", stderr: "" };
      events.push("stop-scan");
      ${failStop ? 'throw Object.assign(new Error("scan failed"), { code: "EPERM" });' : 'return { stdout: "", stderr: "" };'}
    };
    process.kill = () => {
      events.push("signal");
      throw new Error("UNEXPECTED_SIGNAL");
    };
    syncBuiltinESMExports();
    net.Socket.prototype.connect = () => {
      events.push("network");
      throw new Error("NETWORK_ACCESS_FORBIDDEN");
    };
    globalThis.fetch = async () => {
      events.push("network");
      throw new Error("NETWORK_ACCESS_FORBIDDEN");
    };
    process.argv = [process.execPath, ${JSON.stringify(fileURLToPath(entry))}, "restart"];
    await import(${JSON.stringify(entry.href)});
  `
  const output = await new Promise<string>((resolve) => {
    execFile(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", script],
      { cwd, timeout: 60_000, env: { ...runnerEnv(), ...testHomeEnv(home), NO_COLOR: "1", NODE_OPTIONS: "" } },
      (_error, stdout, stderr) => resolve(stripVTControlCharacters(stdout + stderr)),
    ).stdin?.end()
  })
  const line = output.split(/\r?\n/).find((text) => text.startsWith("EVENTS "))
  assert.ok(line, output)

  return { events: JSON.parse(line.slice("EVENTS ".length)) as Array<string>, output }
}

test("restart attempts the relaunch once, before it stops anything, and starts after a failed one", { skip: relaunchSkip }, async () => {
  await withHome("youngGenerationMiB: 4\n", async (home) => {
    const { events, output } = await runFailedRestart(home, false)

    assert.equal(events.filter((event) => event === "execve").length, 1, output)
    assert.equal(events[0], "execve", output)
    assert.ok(events.includes("stop-scan"), `the stop ran after the failed relaunch: ${output}`)
    assert.ok(!events.includes("signal"), `no signal was sent: ${output}`)
    // Startup went on past the stop to authentication, which the test forbids.
    assert.ok(events.lastIndexOf("network") > events.indexOf("stop-scan"), `startup continued after the stop: ${output}`)
    assert.match(output, /Young generation: Node default \(relaunch failed\)/)
    assert.match(output, /Relaunch error code: EACCES/)
  })
})

test("a failed relaunch is reported at logLevel error even when the stop then fails", { skip: relaunchSkip }, async () => {
  await withHome("youngGenerationMiB: 4\nlogLevel: error\n", async (home) => {
    const { events, output } = await runFailedRestart(home, true)

    assert.equal(events.filter((event) => event === "execve").length, 1, output)
    assert.ok(events.includes("stop-scan"), `the stop ran: ${output}`)
    assert.ok(!events.includes("signal"), `no signal was sent: ${output}`)
    // The failed stop ends the command before authentication.
    assert.ok(!events.includes("network"), `startup stopped at the failed stop: ${output}`)
    assert.match(output, /Relaunch error code: EACCES/)
  })
})

test("the start that converts an old config.yaml defers the relaunch, and the next start makes it", { skip: relaunchSkip }, async () => {
  await withHome("gpt_model: gpt-manual\nopusModel: claude-opus-5.5\nyoungGenerationMiB: 4\n", async (home) => {
    const converting = await runRelay(home, "start")

    assert.match(converting.output, /Converted config\.yaml\. Original saved at:/, converting.output)
    assert.equal(execveCall(converting.output), undefined, converting.output)
    assert.match(converting.output, /Young generation: Node default; next start applies the limit/)

    const next = await runRelay(home, "start")

    assert.doesNotMatch(next.output, /Converted config\.yaml/)
    assert.equal(execveCall(next.output)?.nodeOptions, "--max-semi-space-size=4", next.output)
  })
})
