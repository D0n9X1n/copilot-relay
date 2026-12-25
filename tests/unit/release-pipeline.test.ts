import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"

const execute = promisify(execFile)
const root = fileURLToPath(new URL("../../", import.meta.url))
const bootstrap = pathToFileURL(path.join(root, "scripts/test-bootstrap.mjs")).href
const tsx = pathToFileURL(path.join(root, "node_modules/tsx/dist/loader.mjs")).href

// Run the actual preload before a static source import, including a simulated
// inherited home. Never use the developer's home even while this test is RED.
test("test preload isolates static imports per child and cleans only owned temporary files", async () => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "relay-bootstrap-guard-"))
  const inheritedHome = path.join(fixture, "inherited-home")
  await fs.mkdir(inheritedHome)
  await fs.writeFile(path.join(inheritedHome, "keep"), "not owned by the bootstrap")
  const probe = path.join(fixture, "probe.mts")
  await fs.writeFile(probe, `
    import fs from "node:fs/promises"
    import os from "node:os"
    import path from "node:path"
    import { paths } from ${JSON.stringify(new URL("../../src/lib/paths.ts", import.meta.url).href)}
    import { log } from ${JSON.stringify(new URL("../../src/lib/log.ts", import.meta.url).href)}
    const suiteHome = await fs.mkdtemp(path.join(os.tmpdir(), "suite-home-"))
    const result = {
      home: process.env.HOME, userprofile: process.env.USERPROFILE,
      appDir: paths.appDir, level: String(log.level),
      temporary: os.tmpdir(), suiteHome,
      diskCaches: (await fs.readdir(os.tmpdir())).filter(name => /^tsx(?:-|$)/.test(name)),
    }
    // A suite can still select its own home. Cleanup must not follow env.HOME.
    process.env.HOME = process.env.INHERITED_HOME
    process.env.USERPROFILE = process.env.INHERITED_HOME
    console.log(JSON.stringify(result))
  `)

  try {
    // Each child inherits a home, a verbose logger and tsx disk caching that the
    // bootstrap must override.
    const run = () => execute(process.execPath, ["--import", bootstrap, "--import", tsx, probe], {
      cwd: root,
      env: {
        ...process.env, HOME: inheritedHome, USERPROFILE: inheritedHome,
        INHERITED_HOME: inheritedHome, CONSOLA_LEVEL: "5", TSX_DISABLE_CACHE: "",
      },
    })

    const results = await Promise.all([run(), run()])
    const homes = new Set<string>()
    for (const { stdout } of results) {
      const result = JSON.parse(stdout) as {
        home: string; userprofile: string; appDir: string; level: string
        temporary: string; suiteHome: string; diskCaches: string[]
      }
      assert.notEqual(result.home, inheritedHome)
      assert.equal(result.userprofile, result.home, "Windows must use the isolated home too")
      assert.equal(result.appDir, path.join(result.home, ".copilot-relay"))
      assert.equal(result.level, "0")
      assert.deepEqual(result.diskCaches, [], "tsx must not leave asynchronous disk-cache writes racing exit cleanup")
      assert.equal(path.dirname(result.temporary), path.dirname(result.home))
      homes.add(result.home)

      for (const owned of [result.home, result.temporary, result.suiteHome]) {
        await assert.rejects(fs.access(owned), { code: "ENOENT" })
      }
    }

    assert.equal(homes.size, 2, "each test process owns a distinct home")
    assert.equal(await fs.readFile(path.join(inheritedHome, "keep"), "utf8"), "not owned by the bootstrap")
  } finally {
    await fs.rm(fixture, { recursive: true, force: true })
  }
})

test("bootstrap silences its logger without silencing a spawned CLI help command", async () => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "relay-help-guard-"))
  const probe = path.join(fixture, "help.mjs")
  await fs.writeFile(probe, `
    import { execFileSync } from "node:child_process"
    const output = execFileSync(process.execPath, ["--import", ${JSON.stringify(tsx)}, ${JSON.stringify(path.join(root, "src/main.ts"))}, "--help"], { encoding: "utf8", env: { ...process.env, CI: "true" } })
    process.stdout.write(output)
  `)

  try {
    // Without an inherited level, a silent --help can only mean the bootstrap leaked its own.
    const env = { ...process.env }
    delete env.CONSOLA_LEVEL
    const { stdout } = await execute(process.execPath, ["--import", bootstrap, probe], { cwd: root, env })

    assert.match(stdout, /USAGE/)
    assert.match(stdout, /copilot-relay/)
  } finally {
    await fs.rm(fixture, { recursive: true, force: true })
  }
})

for (const suite of ["chat-completions", "auth-recovery", "model-limits", "web-search", "url-leak-evidence"]) {
  test(`${suite} teardown drains delayed log writes before removing its home`, async () => {
    const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "relay-log-teardown-"))
    const guard = path.join(fixture, "guard.mjs")
    await fs.writeFile(guard, `
      import assert from "node:assert/strict";
      import fs from "node:fs/promises";
      import os from "node:os";
      import path from "node:path";
      import test from "node:test";
      const after = test.after;
      test.after = (hook, ...options) => after(async (...args) => {
        const { log, flushLogs } = await import(${JSON.stringify(new URL("../../src/lib/log.ts", import.meta.url).href)});
        const { paths } = await import(${JSON.stringify(new URL("../../src/lib/paths.ts", import.meta.url).href)});
        await flushLogs();
        const home = os.homedir();
        const mkdir = fs.mkdir, open = fs.open, rm = fs.rm;
        let release, entered, closed = false;
        const waiting = new Promise(resolve => { entered = resolve });
        const gate = new Promise(resolve => { release = resolve });
        fs.mkdir = async (...args) => {
          if (args[0] === paths.logsDir) { entered(); await gate }
          return mkdir(...args);
        };
        fs.open = async (...args) => {
          const handle = await open(...args);
          // The log file is named for the day its entry was logged, which may no longer be today.
          if (path.dirname(String(args[0])) === paths.logsDir) {
            const close = handle.close.bind(handle);
            handle.close = async () => { await close(); closed = true };
          }
          return handle;
        };
        fs.rm = async (target, ...args) => {
          if (path.resolve(String(target)) === path.resolve(home)) {
            assert.equal(closed, true, "LOG_WRITE_PENDING_AT_HOME_REMOVAL");
          }
          return rm(target, ...args);
        };
        try {
          log.info("Teardown log-drain fixture");
          await waiting;
          setImmediate(release);
          await hook(...args);
          assert.equal(closed, true);
          await assert.rejects(fs.access(home), { code: "ENOENT" });
          console.log("LOG_TEARDOWN_DRAIN_VERIFIED");
        } finally {
          release();
          await flushLogs();
          fs.mkdir = mkdir; fs.open = open; fs.rm = rm;
        }
      }, ...options);
    `)

    try {
      // Run the suite as a top-level test run, not as a child of this one. The
      // name pattern matches no test, so only the suite's setup and teardown run.
      const env = { ...process.env }
      delete env.NODE_TEST_CONTEXT
      const { stdout } = await execute(process.execPath, [
        "--import", bootstrap, "--import", tsx, "--import", pathToFileURL(guard).href,
        "--test", "--test-name-pattern=^__teardown_order_only__$", path.join(root, "tests/unit", `${suite}.test.ts`),
      ], { cwd: root, env, timeout: 20_000, maxBuffer: 1024 * 1024 })

      assert.match(stdout, /LOG_TEARDOWN_DRAIN_VERIFIED/)
    } finally {
      await fs.rm(fixture, { recursive: true, force: true })
    }
  })
}

test("dependency lock pins the manifest and all platform-specific build dependencies", async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"))
  const lock = JSON.parse(await fs.readFile(path.join(root, "package-lock.json"), "utf8"))

  assert.equal(lock.lockfileVersion, 3)
  assert.equal(lock.version, manifest.version)
  assert.deepEqual(lock.packages[""].dependencies, manifest.dependencies)
  assert.deepEqual(lock.packages[""].devDependencies, manifest.devDependencies)

  for (const [location, value] of Object.entries(lock.packages)) {
    if (!location) {
      continue
    }

    const entry = value as { version: string; resolved: string; integrity: string; optionalDependencies?: Record<string, string> }
    assert.match(entry.version, /^\d+\./)
    assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\//, location)
    assert.match(entry.integrity, /^sha512-/, location)
    for (const dependency of Object.keys(entry.optionalDependencies ?? {})) {
      assert.ok(lock.packages[`node_modules/${dependency}`], `missing ${dependency} for other CI platforms`)
    }
  }
})

// These are dependency assertions over the actual workflow, not a mock runner.
const workflowJobs = (yaml: string): Record<string, string> => Object.fromEntries(
  [...yaml.matchAll(/^  ([a-z][a-z0-9-]*):\r?\n([\s\S]*?)(?=^  [a-z][a-z0-9-]*:\r?\n|$(?![\s\S]))/gm)]
    .filter((match) => match.index! > yaml.indexOf("\njobs:"))
    .map((match) => [match[1], match[2]]),
)

test("release graph validates tags then gates immutable publishers on every platform and Node", async () => {
  const publish = await fs.readFile(path.join(root, ".github/workflows/publish.yml"), "utf8")
  const ci = await fs.readFile(path.join(root, ".github/workflows/ci.yml"), "utf8")
  const jobs = workflowJobs(publish)

  assert.ok(jobs.validate, "tag validation must be a separate prerequisite")
  assert.match(jobs.validate, /refs\/tags\//)
  assert.match(jobs.validate, /manifest\.version/)

  assert.match(jobs.candidates, /needs: validate/)
  assert.match(jobs.candidates, /npm ci/)
  assert.equal((jobs.candidates.match(/npm run build/g) ?? []).length, 1)
  assert.equal((jobs.candidates.match(/npm pack --ignore-scripts/g) ?? []).length, 2)
  assert.match(jobs.candidates, /actions\/upload-artifact@v4/)
  assert.match(jobs.candidates, /SHA256SUMS/)

  assert.match(jobs.test, /needs: \[validate, candidates\]/)
  for (const workflow of [jobs.test, ci]) {
    assert.match(workflow, /node-version: \[22, 26\]/)
    assert.match(workflow, /os: \[ubuntu-latest, macos-latest, windows-latest\]/)
    assert.match(workflow, /npm ci/)
    // The wiki publisher and code-style tests run Python.
    assert.match(workflow, /actions\/setup-python@v5\r?\n +with:\r?\n +python-version: "3\.12"/)
    for (const gate of ["typecheck", "test:unit", "test:integration", "build"]) {
      assert.ok(workflow.includes(`npm run ${gate}`), gate)
    }
  }

  assert.match(jobs.test, /actions\/download-artifact@v4/)
  assert.equal((jobs.test.match(/node scripts\/package-smoke\.mjs candidates\//g) ?? []).length, 2)
  assert.ok(jobs.test.indexOf("npm run build") < jobs.test.indexOf("node scripts/package-smoke.mjs"))
  for (const id of ["publish-npm", "publish-github", "github-release"]) {
    assert.match(jobs[id], /needs: \[validate, candidates, test\]/, id)
    assert.match(jobs[id], /actions\/download-artifact@v4/, id)
    assert.match(jobs[id], /package-smoke\.mjs --verify/, id)
    assert.doesNotMatch(jobs[id], /npm (?:pack|run build|ci)|--clobber/, id)
  }

  for (const id of ["publish-npm", "publish-github"]) {
    assert.match(jobs[id], /dist\.integrity/)
    assert.match(jobs[id], /npm publish "\$tarball" --ignore-scripts/)
    assert.match(jobs[id], /E404/)
    assert.match(jobs[id], /sha512/)
  }

  assert.match(jobs["github-release"], /gh release download/)
  assert.match(jobs["github-release"], /cmp --/)
  assert.match(publish, /concurrency:\r?\n  group:.*(?:inputs\.tag|github\.ref_name)/)
  assert.match(publish, /cancel-in-progress: false/)
  assert.doesNotMatch(publish + ci, /npm install --no-audit/)
})

test("only version tags start a release", async () => {
  const publish = await fs.readFile(publishWorkflow, "utf8")
  const jobs = workflowJobs(publish)

  // A mistyped tag such as "vnext" must not start a run that fails late.
  assert.ok(publish.includes('      - "v[0-9]+.[0-9]+.[0-9]+*"'), "tag trigger must require a version")
  assert.ok(!publish.includes('      - "v*"'), "a bare v* trigger starts runs for any v-prefixed tag")
  assert.match(jobs.provenance, /actions: read/)
  assert.match(jobs.validate, /needs: provenance/)
})

test("offline provenance passes the checked commit on for a commit on main with green main CI", async () => {
  const result = await offlineWorkflow("provenance")

  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.outputs, `commit=${fixtureCommit}\n`)
})

for (const [label, scenario, refusal] of [
  ["a commit that is not on main", { onMain: false }, /is not on main; refusing/],
  ["a commit with no successful main CI run", { mainRuns: 0 }, /No successful main CI run/],
] as const) {
  test(`offline provenance refuses ${label}`, async () => {
    const result = await offlineWorkflow("provenance", scenario)

    assert.notEqual(result.code, 0)
    assert.match(result.stderr, refusal)
    assert.equal(result.outputs, "", "a refused commit must not be passed on")
  })
}

test("offline validation refuses a tag that moved after provenance checked it", async () => {
  const result = await offlineWorkflow("validate", { checkedCommit: "b".repeat(40) })

  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /tag moved after the main and CI check/)
  assert.equal(result.outputs, "")
})

test("a release is titled with the package name, and a prerelease never becomes latest", async () => {
  const jobs = workflowJobs(await fs.readFile(publishWorkflow, "utf8"))

  assert.match(jobs["github-release"], /--title "copilot-relay \$\{tag\}"/)
  for (const id of ["publish-npm", "publish-github"]) {
    assert.match(jobs[id], /--tag next/, id)
  }
})

type OfflineOperation = { sentinel: string; program: string; args: string[]; bytes?: string; notes?: string }
type OfflineScenario = {
  tag?: string; version?: string; packageName?: string; lockVersion?: string; lockRootVersion?: string
  head?: string; registry?: "matching" | "different" | "missing" | "unavailable"
  // provenance: whether the commit is on main, how many successful main CI runs it has, and the
  // commit provenance checked, which validate must still see.
  onMain?: boolean; mainRuns?: number; checkedCommit?: string
  // github-release: the commit the remote tag names at each read, the last one repeating; and
  // whether ls-remote also lists another ref whose name ends in the tag's.
  remoteTagCommits?: Array<string>; suffixDecoy?: boolean
  // github-release: the remote tag names this commit from the first asset download on.
  remoteTagAfterDownload?: string
  // github-release: no release tag precedes this one; GitHub cannot generate the notes; or the
  // tagged commit holds hand-written sections, as Git lists their file and prints its blob.
  noPreviousTag?: boolean; notesUnavailable?: boolean; handWrittenNotes?: { entry: string; blob: string }
  release?: "matching" | "different" | "missing-tarball" | "missing-checksum" | "partial-different" | "missing" | "unavailable"
}

const fixtureVersion = "1.2.3"
const fixtureCommit = "a".repeat(40)
const fixtureTarball = `copilot-relay-${fixtureVersion}.tgz`
const fixtureBytes = Buffer.from("offline packed candidate bytes\n")
const fixtureChecksum = `${createHash("sha256").update(fixtureBytes).digest("hex")}  ${fixtureTarball}\n`
const publishWorkflow = path.join(root, ".github/workflows/publish.yml")

// Extract, do not reimplement, the shell that Actions executes. Each selected
// job has one literal block; fail loudly if that contract changes.
const workflowRunBlock = (yaml: string, job: string): string => {
  const section = workflowJobs(yaml)[job]
  assert.ok(section, `missing workflow job ${job}`)
  const lines = section.split(/\r?\n/)
  const starts = lines.flatMap((line, index) => line === "        run: |" ? [index] : [])
  assert.equal(starts.length, 1, `expected one shell block in ${job}`)

  // The literal block ends at the first non-empty line indented less than its body.
  const block: string[] = []
  for (const line of lines.slice(starts[0] + 1)) {
    if (line && !line.startsWith("          ")) {
      break
    }

    block.push(line.slice(10))
  }

  assert.ok(block.length)
  return `${block.join("\n").trimEnd()}\n`
}

test("release workflow extraction preserves the same jobs and shell blocks with LF or CRLF", async () => {
  const lf = (await fs.readFile(publishWorkflow, "utf8")).replace(/\r\n/g, "\n")
  const crlf = lf.replace(/\n/g, "\r\n")

  const jobs = workflowJobs(lf)
  assert.deepEqual(Object.keys(jobs), ["provenance", "validate", "candidates", "test", "publish-npm", "publish-github", "github-release"])
  assert.deepEqual(Object.fromEntries(Object.entries(workflowJobs(crlf))
    .map(([name, body]) => [name, body.replace(/\r\n/g, "\n")])), jobs)
  for (const name of ["provenance", "validate", "candidates", "publish-npm", "publish-github", "github-release"]) {
    assert.equal(workflowRunBlock(crlf, name), workflowRunBlock(lf, name))
  }
})

// The only executable CLIs on PATH are these fakes and wrappers around a small
// set of local shell utilities. Windows deliberately uses Git Bash, not WSL or
// cmd.exe. Forward-slash drive paths work in both Git Bash and native Node.
const bashPath = (value: string): string => value.replace(/\\/g, "/")
const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`
const offlineWorkflow = async (job: string, scenario: OfflineScenario = {}, mutation?: (yaml: string) => string) => {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), "relay offline workflow "))
  try {
    const home = path.join(work, "home")
    const bin = path.join(work, "mock-bin")
    const temporary = path.join(work, "tmp")
    for (const directory of [home, bin, temporary, path.join(work, "candidates/npm"), path.join(work, "candidates/github")]) {
      await fs.mkdir(directory, { recursive: true })
    }

    const bashCandidates = process.platform === "win32" ? [
      path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git/bin/bash.exe"),
      path.join(process.env.ProgramW6432 ?? "C:\\Program Files", "Git/bin/bash.exe"),
    ] : ["/bin/bash", "/usr/bin/bash"]
    let bash: string | undefined
    for (const candidate of bashCandidates) {
      if (await fs.access(candidate).then(() => true, () => false)) {
        bash = candidate
        break
      }
    }

    assert.ok(bash, "Git Bash (Windows) or bash is required; publishing behavior is never skipped")

    const env: NodeJS.ProcessEnv = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (/^(?:SystemRoot|WINDIR|ComSpec|PATHEXT)$/i.test(key)) {
        env[key] = value
      }
    }

    Object.assign(env, {
      HOME: home, USERPROFILE: home, TMPDIR: bashPath(temporary), TMP: temporary, TEMP: temporary,
      CONSOLA_LEVEL: "0", BASH_ENV: "", ENV: "", LANG: "C", LC_ALL: "C",
    })

    const utilityNames = ["mkdir", "cp", "mktemp", "rm", "basename", "cmp", "grep", "jq"]
    const inheritedPath = Object.entries(process.env).find(([key]) => key.toLowerCase() === "path")?.[1]
    const { stdout: discovered } = await execute(bash, ["--noprofile", "--norc", "-c",
      `export PATH="/usr/bin:/bin:$PATH"; for utility in ${utilityNames.join(" ")}; do type -P "$utility" || exit 1; done`,
    ], { cwd: work, env: { ...env, PATH: inheritedPath }, timeout: 10_000 })
    const utilities = discovered.trim().split(/\r?\n/)
    assert.equal(utilities.length, utilityNames.length)
    for (const [index, name] of utilityNames.entries()) {
      await fs.writeFile(path.join(bin, name), `#!/bin/bash\nexec ${shellQuote(utilities[index])} "$@"\n`, { mode: 0o700 })
    }

    const version = scenario.version ?? fixtureVersion
    const tag = scenario.tag ?? `v${version}`
    const archive = fixtureBytes.toString("base64")
    const checksum = Buffer.from(fixtureChecksum).toString("base64")
    const assets: Record<string, string> = { [fixtureTarball]: archive, SHA256SUMS: checksum }

    if (["different", "partial-different"].includes(scenario.release ?? "")) {
      assets[fixtureTarball] = Buffer.from("different immutable bytes").toString("base64")
    }

    if (scenario.release === "missing-tarball") {
      delete assets[fixtureTarball]
    }

    if (["missing-checksum", "partial-different"].includes(scenario.release ?? "")) {
      delete assets.SHA256SUMS
    }

    if (scenario.release === "missing") {
      delete assets[fixtureTarball]
      delete assets.SHA256SUMS
    }

    const state = {
      sentinel: path.basename(work), tag, commit: fixtureCommit, head: scenario.head ?? fixtureCommit,
      registry: scenario.registry ?? "matching", release: scenario.release ?? "matching", assets,
      onMain: scenario.onMain ?? true, mainRuns: scenario.mainRuns ?? 1,
      remoteTagCommits: scenario.remoteTagCommits ?? [fixtureCommit], remoteTagReads: 0,
      suffixDecoy: scenario.suffixDecoy ?? false, remoteTagAfterDownload: scenario.remoteTagAfterDownload ?? null,
      downloaded: false,
      noPreviousTag: scenario.noPreviousTag ?? false, notesUnavailable: scenario.notesUnavailable ?? false,
      handWrittenNotes: scenario.handWrittenNotes ?? null,
      integrity: `sha512-${createHash("sha512").update(fixtureBytes).digest("base64")}`,
    }

    await fs.writeFile(path.join(work, "state.json"), JSON.stringify(state))
    await fs.writeFile(path.join(work, "operations.jsonl"), "")
    await fs.writeFile(path.join(work, "package.json"), JSON.stringify({ name: scenario.packageName ?? "copilot-relay", version }))
    await fs.writeFile(path.join(work, "package-lock.json"), JSON.stringify({
      version: scenario.lockVersion ?? version, packages: { "": { version: scenario.lockRootVersion ?? version } },
    }))
    if (scenario.handWrittenNotes) {
      // The checkout's copy differs from the commit's, so notes that hold it were read from the wrong place.
      await fs.mkdir(path.join(work, "release-notes"))
      await fs.writeFile(path.join(work, "release-notes", `${tag}.md`), "Read from the working tree.\n")
    }

    // Candidates carry the scenario's own version, as the candidates job names them.
    const candidate = `copilot-relay-${version}.tgz`
    for (const [directory, filename] of [["npm", candidate], ["github", `owner-${candidate}`]]) {
      await fs.writeFile(path.join(work, "candidates", directory, filename), fixtureBytes)
      await fs.writeFile(path.join(work, "candidates", directory, "SHA256SUMS"), fixtureChecksum)
    }

    // These fakes model CLI responses and record effects, not release decisions.
    // Any unexpected command fails closed; nothing delegates to installed npm/gh.
    await fs.writeFile(path.join(work, "mock-cli.cjs"), `
      const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
      const [program, ...args] = process.argv.slice(2);
      const state = JSON.parse(fs.readFileSync(process.env.FIXTURE_STATE, "utf8"));
      const operation = { sentinel: state.sentinel, program, args };
      const file = program === "npm" && args[0] === "publish" ? args[1]
        : program === "gh" && args[1] === "upload" ? args[3] : undefined;
      if (file) operation.bytes = fs.readFileSync(file).toString("base64");
      if (args.includes("--notes-file")) operation.notes = fs.readFileSync(args[args.indexOf("--notes-file") + 1], "utf8");
      fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(operation) + "\\n");
      const save = () => fs.writeFileSync(process.env.FIXTURE_STATE, JSON.stringify(state));
      if (program === "npm") {
        if (args[0] === "view") {
          assert.equal(args[2], "dist.integrity");
          if (state.registry === "matching" || state.registry === "different") {
            console.log(JSON.stringify(state.registry === "matching" ? state.integrity : "sha512-different-bytes"));
          } else {
            console.log(JSON.stringify({ error: { code: state.registry === "missing" ? "E404" : "E503" } }));
            process.exitCode = 1;
          }
        } else { assert.equal(args[0], "publish"); assert.ok(file.endsWith(".tgz")); }
      } else if (program === "git") {
        if (args.length === 2 && args.join(" ") === "rev-parse HEAD") console.log(state.head);
        else if (args[0] === "fetch") assert.deepEqual(args, ["fetch", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
        else if (args[0] === "merge-base") {
          assert.deepEqual(args, ["merge-base", "--is-ancestor", state.commit, "refs/remotes/origin/main"]);
          if (!state.onMain) process.exitCode = 1;
        } else if (args[0] === "ls-remote") {
          assert.deepEqual(args, ["ls-remote", "--tags", "origin", "refs/tags/" + state.tag, "refs/tags/" + state.tag + "^{}"]);
          // An annotated tag: its own object first, then the commit it peels to.
          const peeled = state.downloaded && state.remoteTagAfterDownload
            ? state.remoteTagAfterDownload
            : state.remoteTagCommits[Math.min(state.remoteTagReads, state.remoteTagCommits.length - 1)];
          state.remoteTagReads += 1; save();
          if (peeled === "unreadable") { console.error("fatal: unable to access remote"); process.exit(128); }
          console.log("f".repeat(40) + "\trefs/tags/" + state.tag);
          console.log(peeled + "\trefs/tags/" + state.tag + "^{}");
          // ls-remote matches by suffix: a ref such as refs/tags/year/refs/tags/<tag> is listed too.
          if (state.suffixDecoy) console.log("d".repeat(40) + "\trefs/tags/year/refs/tags/" + state.tag + "^{}");
        } else if (args[0] === "describe") {
          if (state.noPreviousTag) { console.error("fatal: No names found, cannot describe anything."); process.exit(128); }
          console.log("v1.2.2");
        } else if (args[0] === "ls-tree") {
          assert.deepEqual(args, ["ls-tree", state.commit, "--", "release-notes/" + state.tag + ".md"]);
          if (state.handWrittenNotes) console.log(state.handWrittenNotes.entry);
        } else if (args[0] === "cat-file") {
          assert.deepEqual(args, ["cat-file", "blob", state.commit + ":release-notes/" + state.tag + ".md"]);
          console.log(state.handWrittenNotes.blob);
        } else {
          assert.deepEqual(args, ["rev-parse", "--verify", "--end-of-options", "refs/tags/" + state.tag + "^{commit}"]);
          console.log(state.commit);
        }
      } else if (program === "gh") {
        if (args[0] === "api" && args[1].includes("/actions/workflows/ci.yml/runs?")) {
          assert.deepEqual(args, ["api", "repos/owner/copilot-relay/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&head_sha=" + state.commit + "&per_page=100", "--jq", ".total_count"]);
          console.log(String(state.mainRuns));
        } else if (args[0] === "api" && args[1].endsWith("/releases/generate-notes")) {
          assert.deepEqual(args, ["api", "repos/owner/copilot-relay/releases/generate-notes", "-X", "POST",
            "-f", "tag_name=" + state.tag, "-f", "previous_tag_name=v1.2.2", "--jq", ".body"]);
          if (state.notesUnavailable) { console.error("gh: fixture (HTTP 503)"); process.exit(1); }
          console.log("Offline generated notes.");
        } else if (args[0] === "api") {
          assert.deepEqual(args, ["api", "repos/owner/copilot-relay/releases/tags/" + state.tag]);
          if (state.release === "missing" || state.release === "unavailable") {
            console.error("gh: fixture (HTTP " + (state.release === "missing" ? "404" : "503") + ")"); process.exitCode = 1;
          } else console.log(JSON.stringify({ assets: Object.keys(state.assets).map(name => ({ name })) }));
        } else {
          assert.equal(args[0], "release"); assert.equal(args[2], state.tag); assert.ok(!args.includes("--clobber"));
          if (args[1] === "download") {
            const name = args[args.indexOf("--pattern") + 1], directory = args[args.indexOf("--dir") + 1];
            assert.ok(Object.hasOwn(state.assets, name)); fs.writeFileSync(path.join(directory, name), Buffer.from(state.assets[name], "base64"));
            state.downloaded = true; save();
          } else if (args[1] === "upload") {
            const name = path.basename(file); assert.ok(!Object.hasOwn(state.assets, name)); state.assets[name] = operation.bytes; save();
          } else if (args[1] === "create") {
            assert.equal(state.release, "missing");
            for (const asset of args.slice(3, args.indexOf("--verify-tag"))) state.assets[path.basename(asset)] = fs.readFileSync(asset).toString("base64");
            save();
          } else assert.equal(args[1], "edit");
        }
      } else assert.fail("unrecognized offline CLI: " + program);
    `)

    // Native Node cannot exec a Git Bash script as git on Windows. Redirect only
    // that one execFileSync call to the same fake CLI; refuse every other child
    // launch and all sockets/fetches. Hashing, JSON and assertions remain real.
    await fs.writeFile(path.join(work, "offline-guard.cjs"), `
      const fs = require("node:fs"), net = require("node:net"), tls = require("node:tls"), cp = require("node:child_process");
      fs.writeFileSync(process.env.FIXTURE_GUARD, "offline guard active");
      const deny = () => { fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ program: "denied" }) + "\\n"); throw new Error("OFFLINE_EXTERNAL_ACCESS_DENIED"); };
      globalThis.fetch = deny; net.Socket.prototype.connect = deny; tls.connect = deny;
      const execute = cp.execFileSync;
      cp.execFileSync = (file, args, options) => file === "git"
        ? execute(process.execPath, [process.env.FIXTURE_CLI, "git", ...args], options) : deny();
      for (const name of ["exec", "execSync", "execFile", "spawn", "spawnSync", "fork"]) cp[name] = deny;
      require("node:module").syncBuiltinESMExports();
    `)

    Object.assign(env, {
      PATH: bashPath(bin), NODE_OPTIONS: `--require="${bashPath(path.join(work, "offline-guard.cjs"))}"`,
      FIXTURE_NODE: bashPath(process.execPath), FIXTURE_CLI: bashPath(path.join(work, "mock-cli.cjs")),
      FIXTURE_STATE: path.join(work, "state.json"), FIXTURE_LOG: path.join(work, "operations.jsonl"),
      FIXTURE_GUARD: path.join(work, "guard-active"), GITHUB_OUTPUT: path.join(work, "outputs"),
      GITHUB_REPOSITORY: "owner/copilot-relay", GITHUB_REPOSITORY_OWNER: "OwNeR",
      RELEASE_TAG: tag, VERSION: version, OWNER: "owner", CHECKED_COMMIT: scenario.checkedCommit ?? fixtureCommit,
      VALIDATED_COMMIT: scenario.checkedCommit ?? fixtureCommit,
    })
    for (const program of ["npm", "gh", "git", "node"]) {
      const command = program === "node" ? 'exec "$FIXTURE_NODE" "$@"'
        : `exec "$FIXTURE_NODE" "$FIXTURE_CLI" ${program} "$@"`
      await fs.writeFile(path.join(bin, program), `#!/bin/bash\n${command}\n`, { mode: 0o700 })
    }

    const original = await fs.readFile(publishWorkflow, "utf8")
    const yaml = mutation ? mutation(original) : original
    // Mutants exist only here, never in the working workflow.
    const copy = path.join(work, "publish.fixture.yml")
    await fs.writeFile(copy, yaml)
    const script = path.join(work, "run.sh")
    await fs.writeFile(script, workflowRunBlock(await fs.readFile(copy, "utf8"), job))

    let code = 0
    let stdout = ""
    let stderr = ""
    try {
      // Bash's own PWD is already /c/... on Windows; use it for PATH rather
      // than a drive-letter colon, and avoid executable search via the host.
      ({ stdout, stderr } = await execute(
        bash,
        ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", 'export PATH="$PWD/mock-bin"; source ./run.sh'],
        { cwd: work, env, timeout: 20_000, maxBuffer: 1024 * 1024 },
      ))
    } catch (error) {
      const failure = error as { code: number | string; stdout: string; stderr: string; killed?: boolean }
      assert.equal(failure.killed, false, `workflow fixture timed out: ${failure.stderr}`)
      assert.equal(typeof failure.code, "number", `bash did not execute: ${failure.stderr}`)
      code = Number(failure.code)
      stdout = failure.stdout
      stderr = failure.stderr
    }

    assert.equal(await fs.readFile(env.FIXTURE_GUARD!, "utf8"), "offline guard active")
    const operations: OfflineOperation[] = (await fs.readFile(env.FIXTURE_LOG!, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(line => JSON.parse(line))
    for (const operation of operations) {
      assert.equal(operation.sentinel, state.sentinel, "only fixture CLI operations are allowed")
    }

    return {
      code,
      stdout,
      stderr,
      operations,
      outputs: await fs.readFile(env.GITHUB_OUTPUT!, "utf8").catch(() => ""),
      assets: JSON.parse(await fs.readFile(env.FIXTURE_STATE!, "utf8")).assets as Record<string, string>,
    }
  } finally {
    await fs.rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
}

const assertRegistryRefused = (result: Awaited<ReturnType<typeof offlineWorkflow>>) => {
  assert.notEqual(result.code, 0, "different immutable registry bytes must fail")
  assert.match(result.stderr, /different integrity; refusing/)
  assert.deepEqual(result.operations.map(op => op.args[0]), ["view"], "mismatch must never publish")
}

test("offline registry mutation proof rejects removal of the real integrity comparison", async () => {
  for (const job of ["publish-npm", "publish-github"]) {
    const mutant = await offlineWorkflow(job, { registry: "different" }, yaml => {
      const jobText = workflowJobs(yaml)[job]
      const mutated = jobText.replace(/^[ \t]+test "\$existing" = "\$integrity".*\r?\n/m, "")
      assert.notEqual(mutated, jobText, "mutation must remove exactly the integrity guard")
      return yaml.replace(jobText, () => mutated)
    })

    assert.equal(mutant.code, 0, "the mutant incorrectly succeeds on different bytes")
    assert.throws(() => assertRegistryRefused(mutant), /different immutable registry bytes must fail/)

    // The real workflow, guard intact, refuses the same bytes.
    assertRegistryRefused(await offlineWorkflow(job, { registry: "different" }))
  }
})

test("offline tag validation emits the exact committed identity only on success", async () => {
  const result = await offlineWorkflow("validate")

  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.outputs, `commit=${fixtureCommit}\nversion=${fixtureVersion}\nowner=owner\n`)
  assert.deepEqual(result.operations.map(op => [op.program, ...op.args]), [
    ["git", "rev-parse", "--verify", "--end-of-options", `refs/tags/v${fixtureVersion}^{commit}`],
    ["git", "rev-parse", "HEAD"],
  ])
})

test("offline validation and asset comparisons reject temporary fail-open mutations", async () => {
  const mutations: Array<{
    job: string; scenario: OfflineScenario; guard: RegExp
    check: (result: Awaited<ReturnType<typeof offlineWorkflow>>) => void
  }> = [
    {
      job: "validate", scenario: { tag: "v1.2.4" }, guard: /^[ \t]+assert\.equal\(tag,.*\r?\n/m,
      check: result => {
        assert.notEqual(result.code, 0, "tag mismatch must fail")
        assert.equal(result.outputs, "")
      },
    },
    {
      job: "validate", scenario: { lockVersion: "1.2.4" }, guard: /^[ \t]+assert\.equal\(lock\.version,.*\r?\n/m,
      check: result => {
        assert.notEqual(result.code, 0, "lock mismatch must fail")
        assert.equal(result.outputs, "")
      },
    },
    {
      job: "validate", scenario: { lockRootVersion: "1.2.4" }, guard: /^[ \t]+assert\.equal\(lock\.packages.*\r?\n/m,
      check: result => {
        assert.notEqual(result.code, 0, "lock root mismatch must fail")
        assert.equal(result.outputs, "")
      },
    },
    ...(["publish-npm", "publish-github"] as const).map(job => ({
      job, scenario: { registry: "unavailable" as const }, guard: /^[ \t]+node -e .*E404.*\r?\n/m,
      check: (result: Awaited<ReturnType<typeof offlineWorkflow>>) => {
        assert.notEqual(result.code, 0, "non-404 registry lookup must fail")
        assert.ok(result.operations.every(op => op.args[0] !== "publish"))
      },
    })),
    {
      job: "github-release", scenario: { release: "partial-different" }, guard: /^[ \t]+cmp --.*\r?\n/m,
      check: result => {
        assert.notEqual(result.code, 0, "different release assets must fail")
        assert.ok(result.operations.every(op => !["upload", "edit"].includes(op.args[1])))
      },
    },
  ]

  for (const { job, scenario, guard, check } of mutations) {
    const mutant = await offlineWorkflow(job, scenario, yaml => {
      const section = workflowJobs(yaml)[job]
      // Leave a valid no-op in either the Node heredoc or Bash if body.
      const replacement = section.replace(guard, job === "validate" ? "          void 0;\n" : "            :\n")
      assert.notEqual(replacement, section, `mutation must remove ${guard}`)
      // A function replacement preserves literal $' and $& inside shell text.
      return yaml.replace(section, () => replacement)
    })

    assert.equal(mutant.code, 0, mutant.stderr)
    assert.throws(() => check(mutant), /must fail/)

    // The real workflow, guard intact, passes the same check.
    check(await offlineWorkflow(job, scenario))
  }
})

for (const [description, scenario] of [
  ["non-tag ref", { tag: "main" }],
  ["noncanonical SemVer", { tag: "v01.2.3" }],
  ["tag/package version mismatch", { tag: "v1.2.4" }],
  ["wrong package name", { packageName: "unrelated-package" }],
  ["lockfile version mismatch", { lockVersion: "1.2.4" }],
  ["lockfile root version mismatch", { lockRootVersion: "1.2.4" }],
  ["checkout/tag commit mismatch", { head: "b".repeat(40) }],
] as const) {
  test(`offline tag validation rejects ${description} without publisher outputs`, async () => {
    const result = await offlineWorkflow("validate", scenario)

    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /AssertionError/)
    assert.equal(result.outputs, "", "failed validation cannot authorize candidate creation")
    assert.ok(result.operations.every(op => op.program === "git"))
  })
}

for (const [job, packageName, directory, registry] of [
  ["publish-npm", "copilot-relay", "npm", "https://registry.npmjs.org"],
  ["publish-github", "@owner/copilot-relay", "github", "https://npm.pkg.github.com"],
] as const) {
  for (const behavior of ["matching", "different", "missing", "unavailable"] as const) {
    test(`offline ${job} handles ${behavior} registry bytes without live publication`, async () => {
      const result = await offlineWorkflow(job, { registry: behavior })

      assert.deepEqual(result.operations[0].args, ["view", `${packageName}@${fixtureVersion}`, "dist.integrity", "--json", `--registry=${registry}`])
      assert.ok(result.operations.every(op => op.program === "npm"), "actual workflow must reach only the fake npm")

      if (behavior === "different") {
        assertRegistryRefused(result)
        return
      }

      if (behavior === "unavailable") {
        assert.notEqual(result.code, 0)
        assert.match(result.stderr, /lookup failed; refusing publication/)
        assert.equal(result.operations.length, 1)
        return
      }

      assert.equal(result.code, 0, result.stderr)
      if (behavior === "matching") {
        assert.match(result.stdout, /exact bytes; skipping/)
        assert.equal(result.operations.length, 1, "an existing matching version must not publish again")
      } else {
        assert.equal(result.operations.length, 2)
        const filename = directory === "npm" ? fixtureTarball : `owner-${fixtureTarball}`
        assert.deepEqual(result.operations[1].args, ["publish", `candidates/${directory}/${filename}`, "--ignore-scripts", "--access", "public", `--registry=${registry}`])
        assert.equal(result.operations[1].bytes, fixtureBytes.toString("base64"), "publish exactly the candidate, not the checkout")
      }
    })
  }
}

for (const [job, directory, registry] of [
  ["publish-npm", "npm", "https://registry.npmjs.org"],
  ["publish-github", "github", "https://npm.pkg.github.com"],
] as const) {
  test(`offline ${job} publishes a prerelease to the next dist-tag, never latest`, async () => {
    const version = "1.2.4-rc.1"
    const result = await offlineWorkflow(job, { registry: "missing", version })

    assert.equal(result.code, 0, result.stderr)
    const filename = directory === "npm" ? `copilot-relay-${version}.tgz` : `owner-copilot-relay-${version}.tgz`
    assert.deepEqual(result.operations[1].args,
      ["publish", `candidates/${directory}/${filename}`, "--ignore-scripts", "--access", "public", "--tag", "next", `--registry=${registry}`])
  })
}

const generatesNotes = (op: OfflineOperation) => op.program === "gh" && op.args[1].endsWith("/releases/generate-notes")

// The calls that read or write the release itself; generating the notes text does neither.
const githubOperations = (result: Awaited<ReturnType<typeof offlineWorkflow>>) =>
  result.operations.filter(op => op.program === "gh" && !generatesNotes(op))
const expectedReleaseAssets = { [fixtureTarball]: fixtureBytes.toString("base64"), SHA256SUMS: Buffer.from(fixtureChecksum).toString("base64") }

test("offline GitHub release rerun compares existing assets without replacing them", async () => {
  const result = await offlineWorkflow("github-release")

  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(result.assets, expectedReleaseAssets)
  assert.deepEqual(githubOperations(result).map(op => op.args.slice(0, 2)), [
    ["api", `repos/owner/copilot-relay/releases/tags/v${fixtureVersion}`],
    ["release", "download"], ["release", "download"], ["release", "edit"],
  ])
  assert.deepEqual(githubOperations(result).filter(op => op.args[1] === "download").map(op => op.args[4]).sort(), ["SHA256SUMS", fixtureTarball].sort())
})

for (const behavior of ["different", "partial-different"] as const) {
  test(`offline GitHub release ${behavior} bytes fail before any asset upload or release edit`, async () => {
    const result = await offlineWorkflow("github-release", { release: behavior })

    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /Existing release asset differs; refusing replacement/)
    assert.ok(githubOperations(result).some(op => op.args[1] === "download"))
    assert.ok(githubOperations(result).every(op => op.args[0] === "api" || op.args[1] === "download"))
    assert.equal(result.assets[fixtureTarball], Buffer.from("different immutable bytes").toString("base64"))

    if (behavior === "partial-different") {
      assert.ok(!Object.hasOwn(result.assets, "SHA256SUMS"), "do not upload a missing checksum before comparing every existing asset")
    }
  })
}

for (const [behavior, missing] of [["missing-tarball", fixtureTarball], ["missing-checksum", "SHA256SUMS"]] as const) {
  test(`offline GitHub release partial rerun uploads only ${missing}`, async () => {
    const result = await offlineWorkflow("github-release", { release: behavior })

    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(result.assets, expectedReleaseAssets)

    const uploads = githubOperations(result).filter(op => op.args[1] === "upload")
    assert.equal(uploads.length, 1)
    assert.deepEqual(uploads[0].args, ["release", "upload", `v${fixtureVersion}`, `release/${missing}`])
    assert.equal(uploads[0].bytes, expectedReleaseAssets[missing])
    assert.deepEqual(githubOperations(result).map(op => op.args[1]), [
      `repos/owner/copilot-relay/releases/tags/v${fixtureVersion}`, "download", "upload", "edit",
    ])
  })
}

test("offline GitHub release 404 creates only the candidate archive and checksum", async () => {
  const result = await offlineWorkflow("github-release", { release: "missing" })

  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(result.assets, expectedReleaseAssets)

  const operations = githubOperations(result)
  assert.equal(operations.length, 2)
  assert.deepEqual(operations[1].args.slice(0, 6), ["release", "create", `v${fixtureVersion}`, `release/${fixtureTarball}`, "release/SHA256SUMS", "--verify-tag"])
  assert.deepEqual(operations[1].args.slice(6, 8), ["--title", `copilot-relay v${fixtureVersion}`])
  assert.ok(!operations[1].args.includes("--prerelease"), "a stable release is not a prerelease")
})

for (const [label, release, command] of [
  ["creates", "missing", "create"],
  ["edits", "matching", "edit"],
] as const) {
  test(`offline GitHub release ${label} a prerelease for an RC tag, titled with the package name`, async () => {
    const version = "1.2.4-rc.1"
    const result = await offlineWorkflow("github-release", { release, version })

    assert.equal(result.code, 0, result.stderr)
    const call = githubOperations(result).find(op => op.args[1] === command)
    assert.ok(call, `gh release ${command} must run`)
    assert.equal(call.args[call.args.indexOf("--title") + 1], `copilot-relay v${version}`)
    assert.ok(call.args.includes("--prerelease"), "an RC tag must be a GitHub prerelease")
  })
}

test("offline GitHub release refuses a tag that moved after validation, before rendering or uploading", async () => {
  const result = await offlineWorkflow("github-release", { release: "missing", checkedCommit: "b".repeat(40) })

  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /moved after validation, or could not be read; refusing/)
  assert.ok(result.operations.every(op => op.program === "git"), "no notes, lookup or upload after a moved tag")
})

test("offline GitHub release refuses when the remote tag names another commit than the checkout", async () => {
  const result = await offlineWorkflow("github-release", { release: "missing", remoteTagCommits: ["b".repeat(40)] })

  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /moved after validation, or could not be read; refusing/)
  assert.ok(result.operations.every(op => op.program === "git"), "no notes, lookup or upload after a moved remote tag")
})

const releaseWrites = (result: Awaited<ReturnType<typeof offlineWorkflow>>) =>
  result.operations.filter(op => op.program === "gh" && op.args[0] === "release" && op.args[1] !== "download").map(op => op.args[1])

test("offline GitHub release creates nothing when the remote tag moves while the notes render", async () => {
  const result = await offlineWorkflow("github-release", { release: "missing", remoteTagCommits: [fixtureCommit, "b".repeat(40)] })

  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /moved after validation, or could not be read; refusing/)
  assert.deepEqual(releaseWrites(result), [])
})

test("offline GitHub release uploads and edits nothing when the remote tag moves during the asset comparison", async () => {
  // The tag holds through the notes and the lookup, then moves while the existing tarball downloads.
  const result = await offlineWorkflow("github-release", { release: "missing-checksum", remoteTagAfterDownload: "b".repeat(40) })

  assert.notEqual(result.code, 0)
  assert.deepEqual(releaseWrites(result), [])
})

test("offline GitHub release edits nothing when the remote tag moves while matching assets are compared", async () => {
  // A rerun where both assets already match uploads nothing, so only the check before the edit stops it.
  const result = await offlineWorkflow("github-release", { release: "matching", remoteTagAfterDownload: "b".repeat(40) })

  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /moved after validation, or could not be read; refusing/)
  assert.deepEqual(releaseWrites(result), [])
})

test("offline GitHub release fails without deleting when the remote tag moves or cannot be read after the write", async () => {
  for (const after of ["b".repeat(40), "unreadable"]) {
    const result = await offlineWorkflow("github-release", { release: "missing", remoteTagCommits: [fixtureCommit, fixtureCommit, after] })

    assert.notEqual(result.code, 0, after)
    assert.match(result.stderr, /moved after validation, or could not be read; refusing/)
    assert.deepEqual(releaseWrites(result), ["create"], "nothing is deleted")
  }
})

test("offline GitHub release reads only the exact remote tag, not a ref whose name ends in it", async () => {
  const result = await offlineWorkflow("github-release", { release: "missing", suffixDecoy: true })

  assert.equal(result.code, 0, result.stderr)
  assert.ok(result.operations.some(op => op.program === "gh" && op.args[1] === "create"))
})

for (const [label, release, command] of [
  ["creates a release", "missing", "create"],
  ["edits an existing release", "matching", "edit"],
] as const) {
  test(`offline GitHub release ${label} with GitHub's generated notes under the install and checksum lines`, async () => {
    const result = await offlineWorkflow("github-release", { release })

    assert.equal(result.code, 0, result.stderr)
    const call = githubOperations(result).find(op => op.args[1] === command)
    assert.equal(call?.notes, [
      `Install from npm: \`npm install -g copilot-relay@${fixtureVersion}\``,
      "",
      `Checksum of the attached npm tarball: [\`SHA256SUMS\`](https://github.com/owner/copilot-relay/releases/download/v${fixtureVersion}/SHA256SUMS)`,
      "",
      "Offline generated notes.",
      "",
    ].join("\n"))
  })
}

type Git = (...args: string[]) => Promise<string>

// Real Git in a temporary repository, without the developer's own settings, such as signing or hooks.
const withGitRepository = async (use: (git: Git, repository: string) => Promise<void>) => {
  const repository = await fs.mkdtemp(path.join(os.tmpdir(), "relay-release-git-"))

  try {
    const git: Git = async (...args) => (await execute("git", args, {
      cwd: repository,
      env: {
        ...process.env, GIT_CONFIG_GLOBAL: path.join(repository, "no-config"), GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com",
      },
    })).stdout.trim()
    await git("init", "--quiet")
    await use(git, repository)
  } finally {
    await fs.rm(repository, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
}

test("offline GitHub release appends hand-written sections from the commit, and refuses a symlink in their place", async () => {
  await withGitRepository(async (git, repository) => {
    const file = `release-notes/v${fixtureVersion}.md`
    await fs.mkdir(path.join(repository, "release-notes"))
    // Set the mode in the index, so Windows needs no permission to create a symlink.
    const commitNotes = async (mode: string, text: string) => {
      await fs.writeFile(path.join(repository, file), text)
      await git("add", file)
      await git("update-index", "--cacheinfo", `${mode},${await git("rev-parse", `:${file}`)},${file}`)
      await git("commit", "--quiet", "-m", mode)
      return { entry: await git("ls-tree", "HEAD", "--", file), blob: await git("cat-file", "blob", `HEAD:${file}`) }
    }

    // An executable bit does not matter: the file is read, never run.
    for (const mode of ["100644", "100755"]) {
      const regular = await commitNotes(mode, "## Breaking changes\n")
      const appended = await offlineWorkflow("github-release", { release: "missing", handWrittenNotes: regular })
      assert.equal(appended.code, 0, appended.stderr)
      const call = githubOperations(appended).find(op => op.args[1] === "create")
      assert.match(call?.notes ?? "", /Offline generated notes\.\n\n## Breaking changes\n$/)
    }

    const symlink = await commitNotes("120000", "/etc/passwd")
    for (const release of ["missing", "missing-checksum"] as const) {
      const refused = await offlineWorkflow("github-release", { release, handWrittenNotes: symlink })
      assert.notEqual(refused.code, 0)
      assert.match(refused.stderr, /release-notes\/v1\.2\.3\.md is not a regular file; refusing/)
      assert.deepEqual(githubOperations(refused), [], "no lookup, upload, create or edit")
    }
  })
})

for (const [label, scenario, refusal] of [
  ["no release tag precedes this one", { noPreviousTag: true }, /No release tag before v1\.2\.3; refusing/],
  ["GitHub cannot generate the notes", { notesUnavailable: true }, /HTTP 503/],
] as const) {
  test(`offline GitHub release writes nothing when ${label}`, async () => {
    for (const release of ["missing", "missing-checksum"] as const) {
      const result = await offlineWorkflow("github-release", { release, ...scenario })

      assert.notEqual(result.code, 0)
      assert.match(result.stderr, refusal)
      assert.deepEqual(githubOperations(result), [], "no lookup, upload, create or edit without notes")
    }
  })
}

test("release notes start at the previous stable tag, and a prerelease's at the previous tag of any kind", async () => {
  await withGitRepository(async (git) => {
    // One commit per tag, oldest first. The tag just before v1.3.0 is not a version.
    for (const tag of ["v1.2.2", "v1.2.3-rc.1", "v1.2.3-rc.2", "v1.2.3", "v1.3.0-rc.1", "v2draft", "v1.3.0"]) {
      await git("commit", "--quiet", "--allow-empty", "-m", tag)
      await git("tag", "-a", tag, "-m", tag)
    }

    for (const [version, previous] of [
      ["1.2.3-rc.1", "v1.2.2"],
      ["1.2.3-rc.2", "v1.2.3-rc.1"],
      ["1.2.3", "v1.2.2"],
      ["1.3.0-rc.1", "v1.2.3"],
      ["1.3.0", "v1.2.3"],
    ]) {
      // Run the lookup the workflow made, from the commit this tag names.
      const result = await offlineWorkflow("github-release", { release: "missing", version })
      const lookup = result.operations.find(op => op.program === "git" && op.args[0] === "describe")
      assert.ok(lookup, result.stderr)
      assert.equal(lookup.args.at(-1), `${fixtureCommit}^`)
      const commit = await git("rev-parse", `v${version}^{commit}`)
      assert.equal(await git(...lookup.args.slice(0, -1), `${commit}^`), previous, version)
    }
  })
})

test("the GitHub release job checks out every tag, which the previous-tag lookup reads", async () => {
  const jobs = workflowJobs(await fs.readFile(publishWorkflow, "utf8"))

  assert.match(jobs["github-release"], /fetch-depth: 0/)
})

test("offline GitHub release non-404 lookup fails without uploads, creates or edits", async () => {
  const result = await offlineWorkflow("github-release", { release: "unavailable" })

  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /GitHub release lookup failed; refusing publication/)
  assert.deepEqual(githubOperations(result).map(op => op.args[0]), ["api"])
  assert.deepEqual(result.assets, expectedReleaseAssets)
})

test("packed smoke verifies exact tarballs and executes isolated help, version, tokenizer and mocked server", { timeout: 120_000 }, async () => {
  const smoke = path.join(root, "scripts/package-smoke.mjs")
  await fs.access(smoke)
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "relay-packed-test-"))

  try {
    const project = path.join(fixture, "project")
    await fs.mkdir(project)
    for (const file of ["package.json", "tsconfig.json", "tsdown.config.ts", "config.default.yaml", "LICENSE", "README.md"]) {
      await fs.copyFile(path.join(root, file), path.join(project, file))
    }

    await fs.cp(path.join(root, "src"), path.join(project, "src"), { recursive: true })
    await fs.symlink(path.join(root, "node_modules"), path.join(project, "node_modules"), process.platform === "win32" ? "junction" : "dir")
    await execute(process.execPath, [path.join(root, "node_modules/tsdown/dist/run.mjs")], { cwd: project, timeout: 60_000 })

    const manifest = JSON.parse(await fs.readFile(path.join(project, "package.json"), "utf8"))
    // Run npm's CLI script through Node: on Windows, execFile cannot launch the npm.cmd shim.
    const npmCLI = process.env.npm_execpath ?? (process.platform === "win32"
      ? path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js") : undefined)
    const pack = async (directory: string) => {
      const args = ["pack", "--ignore-scripts", "--json", "--pack-destination", directory]
      const { stdout } = await execute(npmCLI ? process.execPath : "npm", npmCLI ? [npmCLI, ...args] : args, { cwd: project, timeout: 30_000 })
      const [{ filename }] = JSON.parse(stdout) as Array<{ filename: string }>
      const digest = createHash("sha256").update(await fs.readFile(path.join(directory, filename))).digest("hex")
      await fs.writeFile(path.join(directory, "SHA256SUMS"), `${digest}  ${filename}\n`)
      return path.join(directory, filename)
    }

    for (const name of ["copilot-relay", "@owner/copilot-relay"]) {
      const directory = await fs.mkdtemp(path.join(fixture, "candidate-"))
      await fs.writeFile(path.join(project, "package.json"), JSON.stringify({ ...manifest, name }, null, 2))
      const tarball = await pack(directory)
      const { stdout } = await execute(process.execPath, [smoke, directory, name, manifest.version], { cwd: root, timeout: 45_000 })
      assert.match(stdout, /help, version, tokenizer, mocked server: ok/)

      // Bytes appended after packing must fail the checksum.
      await fs.appendFile(tarball, "tampered")
      await assert.rejects(
        execute(process.execPath, [smoke, "--verify", directory, name, manifest.version]),
        (error: unknown) => {
          assert.match((error as { stderr: string }).stderr, /checksum/i)
          return true
        },
      )
    }
  } finally {
    await fs.rm(fixture, { recursive: true, force: true })
  }
})

test("package smoke feeds checksummed bytes to tar without absolute path arguments", async () => {
  const source = await fs.readFile(path.join(root, "scripts/package-smoke.mjs"), "utf8")
  assert.match(source, /tarBytes\(\["-tzf", "-"\], bytes, unpacked\)/)
  assert.match(source, /tarBytes\(\["-xzf", "-"\], bytes, unpacked\)/)
  assert.match(source, /child\.stdin\.end\(bytes\)/)
  assert.doesNotMatch(source, /execute\("tar", \["-[tx]zf", candidate/)
})

test("package smoke rejects a checksum-matching corrupt archive without leaking temporary files", async () => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "relay-corrupt-pack-"))

  try {
    const candidate = path.join(fixture, "candidate")
    const temporary = path.join(fixture, "tmp")
    await fs.mkdir(candidate)
    await fs.mkdir(temporary)
    const filename = "copilot-relay-1.2.3.tgz"
    const bytes = Buffer.alloc(2 * 1024 * 1024, 0x78)
    await fs.writeFile(path.join(candidate, filename), bytes)
    await fs.writeFile(path.join(candidate, "SHA256SUMS"), `${createHash("sha256").update(bytes).digest("hex")}  ${filename}\n`)

    // The checksum matches, so the failure has to come from tar reading bytes
    // that are not a gzip archive.
    await assert.rejects(
      execute(process.execPath, [path.join(root, "scripts/package-smoke.mjs"), "--verify", candidate, "copilot-relay", "1.2.3"], {
        env: { ...process.env, TEMP: temporary, TMP: temporary, TMPDIR: temporary }, timeout: 30_000,
      }),
      (error: unknown) => {
        const stderr = (error as { stderr: string }).stderr
        assert.match(stderr, /tar|archive|gzip/i)
        assert.doesNotMatch(stderr, /Unhandled 'error' event|checksum mismatch/)
        return true
      },
    )
    assert.deepEqual(await fs.readdir(temporary), [])
  } finally {
    await fs.rm(fixture, { recursive: true, force: true })
  }
})

test("both package test commands preload home isolation before tsx", async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"))

  for (const name of ["test:unit", "test:integration"]) {
    assert.match(manifest.scripts[name], /^node --import \.\/scripts\/test-bootstrap\.mjs --import tsx --test /)
  }
})
