# The icon in the Windows taskbar and its window, run by the PowerShell 5.1 that Windows has built in.
# It draws what the relay writes to status-icon.json; src/lib/status-icon.ts explains the two sides.
# This file is ASCII only, because PowerShell 5.1 reads a script without a byte order mark as ANSI.
#
# -Render <png> draws the window to a picture instead, for the tests.
param(
  [string]$File,
  # The id this helper must find in the file.
  [string]$Id,
  # The Node and the script that the buttons run.
  [string]$Node,
  [string]$Entry,
  [string]$Render,
  [switch]$Dark,
  [switch]$Idle
)

$ErrorActionPreference = 'Stop'
# A computer that allows only signed scripts blocks what follows, so there is no icon.
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
  exit 1
}

Add-Type -AssemblyName System.Windows.Forms, System.Drawing

$pollSeconds = 5
# The relay writes at least every 30 seconds. Counted in polls, so a sleeping PC is no failure.
$maxUnchangedPolls = 18
$confirmSeconds = 4
$rowHeight = 54
$idleRowHeight = 34
$maxVisibleRows = 7
$defaultRange = '1h'
$dotSeparator = " $([char]0x00B7) "
$ellipsis = [string][char]0x2026

$words = @{ running = 'Running'; failing = 'Too many failures'; stopped = 'Stopped' }
$logoColors = @{
  running = '#007A87', '#FFFFFF', '#FFD23F'
  failing = '#C8321F', '#FFFFFF', '#FFD23F'
  stopped = '#7C8A8E', '#E4EAEB', '#A9B4B7'
}
$themes = @{
  light = @{ ground = '#FCFEFE'; border = '#D3DFE0'; text = '#14242A'; muted = '#5A6C71'; line = '#E2EAEB'; hover = '#EAF1F1'; good = '#1C8A4C'; bad = '#C8321F'; cache = '#007A87'; area = '#D8ECEE'; track = '#DBE6E7' }
  dark = @{ ground = '#1D2A2D'; border = '#3A4C50'; text = '#ECF3F3'; muted = '#A0B2B5'; line = '#324347'; hover = '#2C3C3F'; good = '#58CF8A'; bad = '#FF7A66'; cache = '#4CC0CB'; area = '#20464B'; track = '#3A4C50' }
}

$script:text = ''
$script:data = $null
$script:relay = $null
$script:unchangedPolls = 0
$script:state = ''
$script:range = $defaultRange
$script:showsIdle = [bool]$Idle
# A command that waits for its second click, and the word for one that runs.
$script:armed = ''
$script:armedUntil = [DateTime]::MinValue
$script:progress = ''
$script:window = $null
$script:closedAt = [DateTime]::MinValue
# Drawn last, so the window is rebuilt only when something it shows changed.
$script:drawn = ''
$rangeFile = $File -replace '\.json$', '-range'

# The relay replaces the file while this reads it, which Windows allows only with shared deletion.
function Read-Shared([string]$Path) {
  try {
    $stream = New-Object IO.FileStream $Path, 'Open', 'Read', 'ReadWrite, Delete'
  } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] {
    return $null
  }

  $reader = New-Object IO.StreamReader $stream
  try {
    return $reader.ReadToEnd()
  } finally {
    $reader.Dispose()
  }
}

# True while the file still belongs to this helper. Another relay's helper replaces this one.
function Read-State {
  $next = Read-Shared $File
  if ($null -eq $next) {
    return $false
  }

  if ($next -eq $script:text) {
    $script:unchangedPolls++
    return $true
  }

  $parsed = ConvertFrom-Json $next
  if ($parsed.id -ne $Id) {
    return $false
  }

  if ($null -eq $script:data -or $script:data.pid -ne $parsed.pid) {
    try {
      $script:relay = [Diagnostics.Process]::GetProcessById($parsed.pid)
    } catch {
      $script:relay = $null
    }
  }

  $script:text = $next
  $script:data = $parsed
  $script:unchangedPolls = 0
  return $true
}

function Get-RelayState {
  $isAlive = $null -ne $script:relay -and -not $script:relay.HasExited -and $script:unchangedPolls -lt $maxUnchangedPolls
  if ($isAlive) {
    return $script:data.state
  }

  return 'stopped'
}

# The project logo, 128 units wide, in the colors of one state.
function New-LogoIcon([string]$State) {
  $tile, $letter, $dot = $logoColors[$State] | ForEach-Object { [Drawing.ColorTranslator]::FromHtml($_) }
  $bitmap = New-Object Drawing.Bitmap 32, 32
  $graphics = [Drawing.Graphics]::FromImage($bitmap)
  $graphics.SmoothingMode = 'AntiAlias'
  $graphics.ScaleTransform(0.25, 0.25)
  $shape = New-Object Drawing.Drawing2D.GraphicsPath
  $shape.AddArc(0, 0, 58, 58, 180, 90)
  $shape.AddArc(70, 0, 58, 58, 270, 90)
  $shape.AddArc(70, 70, 58, 58, 0, 90)
  $shape.AddArc(0, 70, 58, 58, 90, 90)
  $shape.CloseFigure()
  $graphics.FillPath((New-Object Drawing.SolidBrush $tile), $shape)
  $stroke = New-Object Drawing.Drawing2D.GraphicsPath
  $stroke.AddLine(37, 98, 37, 46)
  $stroke.AddArc(37, 32, 28, 28, 180, 90)
  $stroke.AddArc(50, 32, 40, 40, 270, 180)
  $stroke.AddLine(58, 72, 73, 88)
  $pen = New-Object Drawing.Pen $letter, 13
  $pen.StartCap = 'Round'
  $pen.EndCap = 'Round'
  $pen.LineJoin = 'Round'
  $graphics.DrawPath($pen, $stroke)
  $graphics.FillEllipse((New-Object Drawing.SolidBrush $dot), 80, 87, 22, 22)
  $graphics.Dispose()
  # The three icons live as long as this process, so their handles are never freed.
  return [Drawing.Icon]::FromHandle($bitmap.GetHicon())
}

function ConvertTo-Xaml([string]$Value) {
  return [Security.SecurityElement]::Escape($Value)
}

function Format-Failed([string]$Failed, $Theme) {
  if ($Failed -eq '') {
    return ''
  }

  return "<Run Text=`"$dotSeparator`"/><Run Text=`"$(ConvertTo-Xaml $Failed)`" Foreground=`"$($Theme.bad)`" FontWeight=`"SemiBold`"/>"
}

function Format-Chart($Model, $Theme) {
  $last = $Model.points.Count - 1
  $points = @(for ($index = 0; $index -le $last; $index++) {
    "$([Math]::Round(2 + $index * 96 / $last, 1)),$([Math]::Round(27 - $Model.points[$index] * 21, 1))"
  })
  $line = $points -join ' '
  $marks = for ($index = 0; $index -le $last; $index++) {
    if ($Model.marks[$index]) {
      $x, $y = $points[$index] -split ','
      "<Ellipse Canvas.Left=`"$([double]$x - 4)`" Canvas.Top=`"$([double]$y - 4)`" Width=`"8`" Height=`"8`" Fill=`"$($Theme.bad)`" Stroke=`"$($Theme.ground)`" StrokeThickness=`"1.2`"/>"
    }
  }

  return "<Canvas Width=`"100`" Height=`"32`" Grid.Column=`"1`" HorizontalAlignment=`"Left`"><Polygon Points=`"2,27 $line 98,27`" Fill=`"$($Theme.area)`"/><Polyline Points=`"$line`" Stroke=`"$($Theme.cache)`" StrokeThickness=`"1.8`" StrokeLineJoin=`"Round`"/>$($marks -join '')</Canvas>"
}

$columns = '<Grid.ColumnDefinitions><ColumnDefinition/><ColumnDefinition Width="108"/><ColumnDefinition Width="52"/></Grid.ColumnDefinitions>'

function Format-Model($Model, $Theme) {
  $name = ConvertTo-Xaml $Model.name
  $tip = ConvertTo-Xaml $Model.id
  $color = $Theme.cache
  if ($Model.cache -eq 'N/A') {
    $color = $Theme.muted
  }

  if ($Model.requests -eq '') {
    return "<Grid Height=`"$idleRowHeight`">$columns<TextBlock Grid.ColumnSpan=`"2`" Text=`"$name`" ToolTip=`"$tip`" Foreground=`"$($Theme.muted)`" VerticalAlignment=`"Center`" TextTrimming=`"CharacterEllipsis`"/><TextBlock Grid.Column=`"2`" Text=`"$($Model.cache)`" Foreground=`"$color`" TextAlignment=`"Right`" VerticalAlignment=`"Center`"/></Grid>"
  }

  return "<Border Height=`"$rowHeight`" BorderBrush=`"$($Theme.line)`" BorderThickness=`"0,1,0,0`"><Grid>$columns<StackPanel VerticalAlignment=`"Center`" Margin=`"0,0,10,0`"><TextBlock Text=`"$name`" ToolTip=`"$tip`" FontWeight=`"SemiBold`" TextTrimming=`"CharacterEllipsis`"/><TextBlock FontSize=`"12`" Foreground=`"$($Theme.muted)`"><Run Text=`"$(ConvertTo-Xaml $Model.requests)`"/>$(Format-Failed $Model.failed $Theme)</TextBlock></StackPanel>$(Format-Chart $Model $Theme)<TextBlock Grid.Column=`"2`" Text=`"$($Model.cache)`" FontSize=`"16`" FontWeight=`"SemiBold`" Foreground=`"$color`" TextAlignment=`"Right`" VerticalAlignment=`"Center`"/></Grid></Border>"
}

function Format-List($Models, [int]$Height, $Theme) {
  $opacity = 1
  if ($script:state -eq 'stopped') {
    $opacity = 0.62
  }

  $rows = ($Models | ForEach-Object { Format-Model $_ $Theme }) -join ''
  return "<ScrollViewer VerticalScrollBarVisibility=`"Auto`" MaxHeight=`"$($Height * $maxVisibleRows)`" Opacity=`"$opacity`"><StackPanel Margin=`"16,0`">$rows</StackPanel></ScrollViewer>"
}

function Get-CurrentRange {
  $match = $script:data.ranges | Where-Object { $_.key -eq $script:range }
  if ($null -eq $match) {
    return $script:data.ranges | Where-Object { $_.key -eq $defaultRange }
  }

  return $match
}

function Format-Window($Theme) {
  $current = Get-CurrentRange
  $models = @($current.models)
  $idleModels = @($current.idle)
  $line = "<Border Height=`"1`" Background=`"$($Theme.line)`"/>"
  $dot = @{
    running = "<Ellipse Width=`"9`" Height=`"9`" Fill=`"$($Theme.good)`"/>"
    failing = "<Rectangle Width=`"9`" Height=`"9`" Fill=`"$($Theme.bad)`" RenderTransformOrigin=`"0.5,0.5`"><Rectangle.RenderTransform><RotateTransform Angle=`"45`"/></Rectangle.RenderTransform></Rectangle>"
    stopped = "<Ellipse Width=`"9`" Height=`"9`" Stroke=`"$($Theme.muted)`" StrokeThickness=`"2`"/>"
  }[$script:state]
  $title = $words[$script:state]
  if ($script:progress -ne '') {
    $title = $script:progress
  }

  $totals = 'N/A'
  if ($current.requests -ne '') {
    $totals = ConvertTo-Xaml $current.requests
  }

  $body = "<DockPanel Margin=`"16,13,16,11`"><TextBlock DockPanel.Dock=`"Right`" FontSize=`"12`" Foreground=`"$($Theme.muted)`" VerticalAlignment=`"Center`"><Run Text=`"$totals`"/>$(Format-Failed $current.failed $Theme)</TextBlock><StackPanel Orientation=`"Horizontal`">$dot<TextBlock Text=`"$title`" FontSize=`"14`" FontWeight=`"SemiBold`" Margin=`"9,0,0,0`"/></StackPanel></DockPanel>"
  if ($models.Count -gt 0) {
    $body += "<Grid Margin=`"16,0,16,4`" TextElement.FontSize=`"11`" TextElement.Foreground=`"$($Theme.muted)`">$columns<TextBlock Text=`"Model`"/><TextBlock Grid.Column=`"1`" Text=`"Requests`" Margin=`"2,0,0,0`"/><TextBlock Grid.Column=`"2`" Text=`"Cache`" TextAlignment=`"Right`"/></Grid>"
    $body += Format-List $models $rowHeight $Theme
  }

  if ($idleModels.Count -gt 0) {
    $chevron = 'M0,0 L4,4 L0,8'
    if ($script:showsIdle) {
      $chevron = 'M0,0 L4,4 L8,0'
    }

    $body += "$line<Button x:Name=`"IdleToggle`" HorizontalContentAlignment=`"Left`" Padding=`"8,7`" Margin=`"8,1`"><StackPanel Orientation=`"Horizontal`"><Path Data=`"$chevron`" Stroke=`"$($Theme.muted)`" StrokeThickness=`"1.5`" Width=`"9`" VerticalAlignment=`"Center`"/><TextBlock Text=`"$(ConvertTo-Xaml $current.idleLabel)`" Foreground=`"$($Theme.muted)`" FontWeight=`"Normal`" Margin=`"6,0,0,0`"/></StackPanel></Button>"
    if ($script:showsIdle) {
      $body += Format-List $idleModels $idleRowHeight $Theme
    }
  }

  $quotaText = 'N/A'
  $quotaColor = $Theme.muted
  $bar = ''
  if ($null -ne $script:data.quota) {
    $quotaText = ConvertTo-Xaml $script:data.quota.text
    $quotaColor = $Theme.text
    $left = [Math]::Round($script:data.quota.left, 3)
    $bar = "<Grid Height=`"4`" Margin=`"0,7,0,0`"><Border CornerRadius=`"2`" Background=`"$($Theme.track)`"/><Grid><Grid.ColumnDefinitions><ColumnDefinition Width=`"$left*`"/><ColumnDefinition Width=`"$(1 - $left)*`"/></Grid.ColumnDefinitions><Border CornerRadius=`"2`" Background=`"$($Theme.muted)`"/></Grid></Grid>"
  }

  $body += "$line<StackPanel Margin=`"16,10,16,12`"><DockPanel TextElement.FontSize=`"12`"><TextBlock DockPanel.Dock=`"Right`" Text=`"$quotaText`" Foreground=`"$quotaColor`" FontWeight=`"SemiBold`"/><TextBlock Text=`"Copilot quota left`" Foreground=`"$($Theme.muted)`"/></DockPanel>$bar</StackPanel>$line"
  $names = 'Restart', 'Stop', 'Logs'
  if ($script:state -eq 'stopped') {
    $names = 'Start', 'Logs'
  }

  $buttons = ($names | ForEach-Object {
    $label = $_
    $color = $Theme.text
    if ($script:armed -eq $_) {
      $label = "$_ now?"
      $color = $Theme.bad
    }

    "<Button x:Name=`"Command$_`" Content=`"$label`" Foreground=`"$color`"/>"
  }) -join ''
  $choices = ($script:data.ranges | ForEach-Object {
    $check = ''
    if ($_.key -eq $current.key) {
      $check = '<Path Data="M0,4 L3,7 L9,0" Stroke="' + $Theme.cache + '" StrokeThickness="1.8" HorizontalAlignment="Left" VerticalAlignment="Center"/>'
    }

    "<Button Tag=`"$($_.key)`" HorizontalContentAlignment=`"Stretch`"><Grid Width=`"140`">$check<TextBlock Text=`"$(ConvertTo-Xaml $_.label)`" FontWeight=`"Normal`" FontSize=`"13`" Margin=`"18,0,0,0`"/></Grid></Button>"
  }) -join ''
  $body += "<DockPanel Margin=`"8,5`"><Button x:Name=`"RangeButton`" DockPanel.Dock=`"Right`"><StackPanel Orientation=`"Horizontal`"><TextBlock Text=`"$(ConvertTo-Xaml $current.label)`"/><Path Data=`"M0,4 L4,0 L8,4`" Stroke=`"$($Theme.text)`" StrokeThickness=`"1.5`" VerticalAlignment=`"Center`" Margin=`"7,0,0,0`"/></StackPanel></Button><StackPanel Orientation=`"Horizontal`">$buttons</StackPanel><Popup x:Name=`"RangeMenu`" PlacementTarget=`"{Binding ElementName=RangeButton}`" Placement=`"Top`" StaysOpen=`"False`" AllowsTransparency=`"True`"><Border Background=`"$($Theme.ground)`" BorderBrush=`"$($Theme.border)`" BorderThickness=`"1`" CornerRadius=`"8`" Padding=`"4`" Margin=`"8`" TextElement.Foreground=`"$($Theme.text)`"><StackPanel x:Name=`"RangeList`">$choices</StackPanel></Border></Popup></DockPanel>"

  return @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
  Title="Copilot Relay" WindowStyle="None" AllowsTransparency="True" Background="Transparent" ShowInTaskbar="False" Topmost="True"
  ResizeMode="NoResize" SizeToContent="Height" Width="404" FontFamily="Segoe UI Variable Text, Segoe UI" FontSize="13" Foreground="$($Theme.text)"
  UseLayoutRounding="True" TextOptions.TextFormattingMode="Display">
  <Window.Resources>
    <Style TargetType="Button">
      <Setter Property="Foreground" Value="$($Theme.text)"/><Setter Property="FontSize" Value="12"/><Setter Property="FontWeight" Value="Medium"/><Setter Property="Padding" Value="8,5"/>
      <Setter Property="Template"><Setter.Value><ControlTemplate TargetType="Button">
        <Border x:Name="Ground" Background="Transparent" CornerRadius="5" Padding="{TemplateBinding Padding}"><ContentPresenter HorizontalAlignment="{TemplateBinding HorizontalContentAlignment}"/></Border>
        <ControlTemplate.Triggers>
          <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Ground" Property="Background" Value="$($Theme.hover)"/></Trigger>
          <Trigger Property="IsKeyboardFocused" Value="True"><Setter TargetName="Ground" Property="Background" Value="$($Theme.hover)"/></Trigger>
        </ControlTemplate.Triggers>
      </ControlTemplate></Setter.Value></Setter>
    </Style>
  </Window.Resources>
  <Border Margin="12" CornerRadius="8" Background="$($Theme.ground)" BorderBrush="$($Theme.border)" BorderThickness="1">
    <Border.Effect><DropShadowEffect BlurRadius="14" ShadowDepth="3" Opacity="0.25"/></Border.Effect>
    <StackPanel>$body</StackPanel>
  </Border>
</Window>
"@
}

function Get-Theme {
  $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize'
  $setting = Get-ItemProperty $key -Name AppsUseLightTheme -ErrorAction SilentlyContinue
  if ($Dark -or ($null -ne $setting -and $setting.AppsUseLightTheme -eq 0)) {
    return $themes.dark
  }

  return $themes.light
}

function Start-RelayCommand([string]$Arguments, [string]$Progress) {
  # The relay may have been replaced since the last poll; the click was not meant for the new one.
  if (-not (Read-State)) {
    return
  }

  $start = New-Object Diagnostics.ProcessStartInfo $Node, "`"$Entry`" $Arguments"
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  # A restart looks the installed Node up in PATH.
  $start.EnvironmentVariables['PATH'] = "$(Split-Path $Node);$env:PATH"
  [void][Diagnostics.Process]::Start($start)
  $script:progress = $Progress
}

# Restart and Stop cut the answers that are running, so they need a second click.
function Confirm-Command([string]$Name, [string]$Progress) {
  if ($script:armed -eq $Name -and [DateTime]::UtcNow -le $script:armedUntil) {
    $script:armed = ''
    Start-RelayCommand $Name.ToLowerInvariant() $Progress
  } else {
    $script:armed = $Name
    $script:armedUntil = [DateTime]::UtcNow.AddSeconds($confirmSeconds)
  }

  Update-Window
}

function Open-Logs {
  $folder = Join-Path (Split-Path $File) 'logs'
  $today = Join-Path $folder "copilot-relay.$([DateTime]::Now.ToString('yyyy-MM-dd', [Globalization.CultureInfo]::InvariantCulture)).log"
  if (Test-Path -LiteralPath $today) {
    Start-Process notepad.exe "`"$today`""
  } else {
    Start-Process explorer.exe "`"$folder`""
  }

  Close-Window
}

function Set-Position($Window) {
  # Screen measures in pixels and the window in units of 1/96 inch.
  $scale = [Windows.Forms.Screen]::PrimaryScreen.Bounds.Width / [Windows.SystemParameters]::PrimaryScreenWidth
  $cursor = [Windows.Forms.Cursor]::Position
  $screen = [Windows.Forms.Screen]::FromPoint($cursor)
  $area = $screen.WorkingArea
  # The corner nearest to the click, because the taskbar can be at any side of the screen.
  $Window.Left = ($area.Right / $scale) - $Window.ActualWidth
  if ($cursor.X -lt ($area.Left + $area.Right) / 2) {
    $Window.Left = $area.Left / $scale
  }

  $Window.Top = ($area.Bottom / $scale) - $Window.ActualHeight
  if ($cursor.Y -lt ($area.Top + $area.Bottom) / 2) {
    $Window.Top = $area.Top / $scale
  }
}

function Add-Handlers($Window) {
  $toggle = $Window.FindName('IdleToggle')
  if ($null -ne $toggle) {
    $toggle.Add_Click({
      $script:showsIdle = -not $script:showsIdle
      Update-Window
    })
  }

  $commands = @{
    Restart = { Confirm-Command 'Restart' "Restarting$ellipsis" }
    Stop = { Confirm-Command 'Stop' "Stopping$ellipsis" }
    Start = {
      Start-RelayCommand 'start --background' "Starting$ellipsis"
      Update-Window
    }
    Logs = { Open-Logs }
  }
  foreach ($name in $commands.Keys) {
    $button = $Window.FindName("Command$name")
    if ($null -ne $button) {
      $button.Add_Click($commands[$name])
    }
  }

  $Window.FindName('RangeButton').Add_Click({ $script:window.FindName('RangeMenu').IsOpen = $true })
  foreach ($choice in $Window.FindName('RangeList').Children) {
    $choice.Add_Click({
      $script:range = $this.Tag
      [IO.File]::WriteAllText($rangeFile, $script:range)
      Update-Window
    })
  }
}

function New-RelayWindow {
  # Loaded at the first click, because it takes more memory than the icon.
  Add-Type -AssemblyName PresentationFramework
  $window = [Windows.Markup.XamlReader]::Parse((Format-Window (Get-Theme)))
  Add-Handlers $window
  return $window
}

function Get-Visible {
  return ConvertTo-Json @($script:state, (Get-CurrentRange), $script:data.ranges.Count, $script:data.quota, $script:showsIdle, $script:armed, $script:progress) -Depth 6 -Compress
}

# Shows the new content in the open window: another window would take the focus and flicker.
function Update-Window {
  if ($null -eq $script:window) {
    return
  }

  $visible = Get-Visible
  if ($visible -ne $script:drawn -and -not $script:window.FindName('RangeMenu').IsOpen) {
    $script:drawn = $visible
    $next = New-RelayWindow
    $content = $next.Content
    $next.Content = $null
    $script:window.Resources = $next.Resources
    $script:window.Foreground = $next.Foreground
    $bottom = $script:window.Top + $script:window.ActualHeight
    $script:window.Content = $content
    [Windows.NameScope]::SetNameScope($script:window, [Windows.NameScope]::GetNameScope($next))
    $next.Close()
    $script:window.UpdateLayout()
    $script:window.Top = $bottom - $script:window.ActualHeight
  }
}

function Close-Window {
  if ($null -ne $script:window) {
    $closing = $script:window
    $script:window = $null
    $script:armed = ''
    $script:closedAt = [DateTime]::UtcNow
    $closing.Close()
  }
}

function Open-Window {
  # The click that closes an open window also arrives here.
  if ($null -ne $script:window -or ([DateTime]::UtcNow - $script:closedAt).TotalMilliseconds -lt 300) {
    Close-Window
    return
  }

  Update-State
  $script:window = New-RelayWindow
  $script:drawn = Get-Visible
  $script:window.Opacity = 0
  $script:window.Show()
  $script:window.UpdateLayout()
  Set-Position $script:window
  $script:window.Opacity = 1
  $script:window.Add_Deactivated({ Close-Window })
  [void]$script:window.Activate()
}

function Update-State {
  if (-not (Read-State)) {
    [Windows.Forms.Application]::Exit()
    return
  }

  $next = Get-RelayState
  if ($next -ne $script:state) {
    $script:state = $next
    $script:progress = ''
    $script:armed = ''
    if (-not $icons.ContainsKey($next)) {
      $icons[$next] = New-LogoIcon $next
    }

    $notify.Icon = $icons[$next]
    $notify.Text = "Copilot Relay: $($words[$next])"
  }

  if ($script:armed -ne '' -and [DateTime]::UtcNow -gt $script:armedUntil) {
    $script:armed = ''
  }

  Update-Window
}

$savedRange = Read-Shared $rangeFile
if ($savedRange) {
  $script:range = $savedRange.Trim()
}

if (-not (Read-State)) {
  exit 0
}

if ($Render) {
  $script:state = Get-RelayState
  $window = New-RelayWindow
  $window.Left = 0
  $window.Top = 0
  $window.Show()
  $window.UpdateLayout()
  $picture = New-Object Windows.Media.Imaging.RenderTargetBitmap ([int]($window.ActualWidth * 2)), ([int]($window.ActualHeight * 2)), 192, 192, ([Windows.Media.PixelFormats]::Pbgra32)
  $picture.Render($window.Content)
  $encoder = New-Object Windows.Media.Imaging.PngBitmapEncoder
  $encoder.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($picture))
  $stream = [IO.File]::Create($Render)
  $encoder.Save($stream)
  $stream.Dispose()
  $window.Close()
  exit 0
}

$icons = @{}
$notify = New-Object Windows.Forms.NotifyIcon
try {
  Update-State
  $notify.Add_MouseUp({ Open-Window })
  $notify.Visible = $true
  $timer = New-Object Windows.Forms.Timer
  $timer.Interval = $pollSeconds * 1000
  $timer.Add_Tick({ Update-State })
  $timer.Start()
  [Windows.Forms.Application]::Run()
} finally {
  # Otherwise Windows keeps drawing the icon until the pointer passes over it.
  $notify.Visible = $false
  $notify.Dispose()
}
