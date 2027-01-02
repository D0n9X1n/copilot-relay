const { spawn } = require("node:child_process"), fs = require("node:fs"), path = require("node:path")
const dir = process.argv[2], mode = process.argv[3]
const ps = (name) => ["-NoProfile", "-Command", `$host.UI.RawUI.WindowTitle; Set-Content '${path.join(dir, name)}' $PID; Start-Sleep 90`]
const d = spawn("powershell.exe", ps("detached.pid"), { detached: true, windowsHide: true, stdio: "ignore" }); d.unref()
const n = spawn("powershell.exe", ps("normal.pid"), { windowsHide: true, stdio: "ignore" }); n.unref()
const inner = `powershell.exe -NoProfile -Command "Set-Content '${path.join(dir, "wmi.pid")}' $PID; Start-Sleep 90"`
spawn("powershell.exe", ["-NoProfile", "-Command", `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$env:INNER}`], { env: { ...process.env, INNER: inner }, windowsHide: true, stdio: "ignore" })
fs.writeFileSync(path.join(dir, "job.pid"), String(process.pid))
if (mode === "crash") setTimeout(() => process.exit(1), 12000); else setInterval(() => {}, 1000)
