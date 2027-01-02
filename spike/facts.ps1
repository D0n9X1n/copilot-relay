$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force spike/out | Out-Null
"PS $($PSVersionTable.PSVersion) apartment $([Threading.Thread]::CurrentThread.GetApartmentState()) language $($ExecutionContext.SessionState.LanguageMode) interactive $([Environment]::UserInteractive) session $((Get-Process -Id $PID).SessionId)"
Add-Type -AssemblyName PresentationFramework, System.Windows.Forms, System.Drawing
$xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml" WindowStyle="None" AllowsTransparency="True" Background="Transparent" ShowInTaskbar="False" Topmost="True" SizeToContent="Height" Width="384" FontFamily="Segoe UI Variable Text, Segoe UI">
 <Border CornerRadius="8" Background="#FCFEFE" BorderBrush="#D3DFE0" BorderThickness="1" Margin="12">
  <StackPanel Margin="16,14"><TextBlock Text="Running" FontSize="14" FontWeight="SemiBold" Foreground="#14242A"/>
  <Grid Height="54"><TextBlock Text="Claude Opus 5.6" FontSize="13" FontWeight="SemiBold" VerticalAlignment="Center"/><Canvas Width="104" Height="32" HorizontalAlignment="Right" x:Name="C"><Polyline Points="4,20 20,10 50,15 100,4" Stroke="#007A87" StrokeThickness="1.8"/></Canvas></Grid></StackPanel>
 </Border></Window>
'@
$w = [Windows.Markup.XamlReader]::Parse($xaml)
$area = [Windows.SystemParameters]::WorkArea
"work area $area"
$w.Left = $area.Right - 384; $w.Top = $area.Bottom - 200
$w.Show(); $w.UpdateLayout()
$n = New-Object System.Windows.Forms.NotifyIcon
$bmp = New-Object System.Drawing.Bitmap 32, 32
$g = [Drawing.Graphics]::FromImage($bmp); $g.Clear([Drawing.Color]::FromArgb(0, 122, 135)); $g.Dispose()
$n.Icon = [Drawing.Icon]::FromHandle($bmp.GetHicon()); $n.Text = 'Copilot Relay'; $n.Visible = $true
"notify icon visible $($n.Visible)"
$frame = New-Object Windows.Threading.DispatcherFrame
$t = New-Object Windows.Threading.DispatcherTimer; $t.Interval = [TimeSpan]::FromSeconds(3); $t.Add_Tick({ $frame.Continue = $false }); $t.Start()
[Windows.Threading.Dispatcher]::PushFrame($frame)
$r = New-Object Windows.Media.Imaging.RenderTargetBitmap ([int]($w.ActualWidth * 2)), ([int]($w.ActualHeight * 2)), 192, 192, ([Windows.Media.PixelFormats]::Pbgra32)
$r.Render($w.Content); $e = New-Object Windows.Media.Imaging.PngBitmapEncoder; $e.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($r))
$s = [IO.File]::Create("$PWD/spike/out/window.png"); $e.Save($s); $s.Close()
$b = [Windows.Forms.SystemInformation]::VirtualScreen; $shot = New-Object Drawing.Bitmap $b.Width, $b.Height
$g = [Drawing.Graphics]::FromImage($shot); try { $g.CopyFromScreen($b.Location, [Drawing.Point]::Empty, $b.Size); $shot.Save("$PWD/spike/out/desktop.png") } catch { "screen copy failed $_" }
$p = Get-Process -Id $PID; "memory working set $([int]($p.WorkingSet64/1MB)) MB private $([int]($p.PrivateMemorySize64/1MB)) MB"
Get-ItemProperty HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize -ErrorAction SilentlyContinue | Format-List AppsUseLightTheme, SystemUsesLightTheme | Out-String
$n.Dispose(); $w.Close()
