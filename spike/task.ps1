$node = (Get-Command node).Source
function Alive($f) { if (-not (Test-Path $f)) { return 'never started' }; $p = Get-Process -Id ([int](Get-Content $f)) -ErrorAction SilentlyContinue; if ($p) { "alive (window handle $($p.MainWindowHandle))" } else { 'gone' } }
function State { (Get-ScheduledTask -TaskName spike-relay).State }
foreach ($mode in 'crash', 'end') {
  $dir = Join-Path $env:TEMP "spike-$mode"; New-Item -ItemType Directory -Force $dir | Out-Null
  $xml = @"
<?xml version="1.0" encoding="UTF-16"?><Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Triggers/><Principals><Principal id="Author"><UserId>$env:USERDOMAIN\$env:USERNAME</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings><Actions Context="Author"><Exec><Command>conhost.exe</Command><Arguments>--headless "$node" "$PWD\spike\job.cjs" "$dir" $mode</Arguments></Exec></Actions></Task>
"@
  [IO.File]::WriteAllText("$dir\t.xml", $xml, [Text.Encoding]::Unicode)
  schtasks /Create /TN spike-relay /XML "$dir\t.xml" /F; schtasks /Run /TN spike-relay
  Start-Sleep 9
  "[$mode] before: state $(State) relay $(Alive $dir\job.pid) | detached $(Alive $dir\detached.pid) | normal $(Alive $dir\normal.pid) | wmi $(Alive $dir\wmi.pid)"
  if ($mode -eq 'end') { schtasks /End /TN spike-relay } else { Start-Sleep 6 }
  Start-Sleep 3
  "[$mode] last result $((Get-ScheduledTaskInfo spike-relay).LastTaskResult)"; "[$mode] after: state $(State) relay $(Alive $dir\job.pid) | detached $(Alive $dir\detached.pid) | normal $(Alive $dir\normal.pid) | wmi $(Alive $dir\wmi.pid)"
  schtasks /Run /TN spike-relay; Start-Sleep 2; "[$mode] second run: state $(State)"
  schtasks /End /TN spike-relay; schtasks /Delete /TN spike-relay /F
  Get-Process powershell | Where-Object Id -ne $PID | Stop-Process -Force
}
