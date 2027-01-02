$ErrorActionPreference = 'Continue'
New-Item -ItemType Directory -Force spike/out, $env:TEMP\icon\logs | Out-Null
$relay = Start-Process node -ArgumentList '-e', 'setInterval(()=>{},1000)' -PassThru -WindowStyle Hidden
$file = "$env:TEMP\icon\status-icon.json"
function Put($name, $relayPid) { $d = Get-Content "spike/$name.json" -Raw -Encoding UTF8 | ConvertFrom-Json; $d.pid = $relayPid; $d.updatedAt = Get-Random; [IO.File]::WriteAllText($file, (ConvertTo-Json $d -Depth 8 -Compress)) }
$ps1 = "$PWD\src\status-icon\windows.ps1"
foreach ($c in @(@('running', '-Idle'), @('failing', '-Dark'), @('stopped', ''))) {
  if ($c[0] -eq 'stopped') { Put 'running' 999999 } else { Put $c[0] $relay.Id }
  cmd /c "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$ps1`" `"$file`" t n e -Render `"$PWD\spike\out\$($c[0]).png`" $($c[1])"
  "render $($c[0]) exit $LASTEXITCODE"
}
# The live helper, started the way the relay starts it.
Put 'running' $relay.Id
$env:STATUS_ICON_COMMAND = "conhost.exe --headless powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File `"$ps1`" `"$file`" t `"$((Get-Command node).Source)`" `"$PWD\spike\entry.cjs`""
$created = (Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:STATUS_ICON_COMMAND })
"created pid $($created.ProcessId) result $($created.ReturnValue)"
Start-Sleep 12
function Helper { Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object CommandLine -like '*windows.ps1*' }
function Say($t) { $h = Helper; if (-not $h) { "$t no helper"; return }; $p = Get-Process -Id $h.ProcessId; "$t working set $([int]($p.WorkingSet64/1MB)) MB private $([int]($p.PrivateMemorySize64/1MB)) MB cpu $([Math]::Round($p.TotalProcessorTime.TotalSeconds,2)) s session $($p.SessionId)" }
Say 'started'; Start-Sleep 30; Say 'after 30 s idle'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern void mouse_event(int f,int x,int y,int d,int e); [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y); [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();' -Name M -Namespace W
function Shot($n) { $b = [Windows.Forms.SystemInformation]::VirtualScreen; $i = New-Object Drawing.Bitmap $b.Width, $b.Height; $g = [Drawing.Graphics]::FromImage($i); $g.CopyFromScreen($b.Location, [Drawing.Point]::Empty, $b.Size); $i.Save("$PWD\spike\out\$n.png") }
function Click($e) { $r = $e.Current.BoundingRectangle; [void][W.M]::SetCursorPos([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2)); Start-Sleep -Milliseconds 300; [W.M]::mouse_event(2, 0, 0, 0, 0); [W.M]::mouse_event(4, 0, 0, 0, 0); Start-Sleep 2 }
$root = [Windows.Automation.AutomationElement]::RootElement
function Find($name) { $root.FindFirst('Descendants', (New-Object Windows.Automation.PropertyCondition ([Windows.Automation.AutomationElement]::NameProperty), $name)) }
Shot 'desktop-closed'
$icon = Find 'Copilot Relay: Running'
if (-not $icon) { $up = Find 'Show Hidden Icons'; "overflow button $([bool]$up)"; if ($up) { Click $up; Start-Sleep 1; Shot 'overflow'; $icon = Find 'Copilot Relay: Running' } }
"icon found $([bool]$icon)"
if ($icon) { Click $icon; Start-Sleep 2; Shot 'desktop-open'; Say 'window open'
  foreach ($b in 'Restart', 'Restart now?') { $e = Find $b; "button '$b' $([bool]$e)"; if ($e) { Click $e; Shot "after-$($b -replace '\W','')" } }
  $e = Find 'Last hour'; "range $([bool]$e)"; if ($e) { Click $e; Shot 'range-menu'; $t = Find 'Today'; if ($t) { Click $t; Shot 'today' } }
  [void][W.M]::SetCursorPos(200, 300); [W.M]::mouse_event(2, 0, 0, 0, 0); [W.M]::mouse_event(4, 0, 0, 0, 0); Start-Sleep 2; Shot 'clicked-away'; Say 'window closed' }
Get-Content "$env:TEMP\icon\ran" -ErrorAction SilentlyContinue; "range file: $(Get-Content "$env:TEMP\icon\status-icon-range" -ErrorAction SilentlyContinue)"
Stop-Process $relay -Force; Start-Sleep 7; Shot 'relay-gone'; "gray icon $([bool](Find 'Copilot Relay: Stopped'))"
Remove-Item $file; Start-Sleep 8; Say 'after the file is gone'
