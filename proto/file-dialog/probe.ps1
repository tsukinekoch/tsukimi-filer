# Runs each case: the watcher (stand-in for Tsukimi) waits for a dialog,
# the host (stand-in for another app) opens one.
$ErrorActionPreference = "Continue"
$bin = "$PSScriptRoot\target\debug"
$t = Join-Path $env:RUNNER_TEMP "fd"
New-Item -ItemType Directory -Force "$t\m" | Out-Null
Set-Content "$t\m\a.txt" "a"; Set-Content "$t\m\b.txt" "b"; Set-Content "$t\exists.png" "x"

function Start-P($exe, [string[]]$a) {
  $si = [System.Diagnostics.ProcessStartInfo]::new("$bin\$exe.exe")
  foreach ($x in $a) { $si.ArgumentList.Add($x) }
  $si.RedirectStandardOutput = $true; $si.UseShellExecute = $false
  $p = [System.Diagnostics.Process]::Start($si)
  # Read while it runs: a full pipe would block it (screenshots are long).
  $script:out[$p.Id] = $p.StandardOutput.ReadToEndAsync()
  return $p
}
$script:out = @{}
function Finish($p, $ms, $tag) {
  if (-not $p.WaitForExit($ms)) { Write-Output "[$tag] TIMEOUT, killed"; $p.Kill() }
  $script:out[$p.Id].Result -split "`n" | Where-Object { $_ } | ForEach-Object { "[$tag] $_" }
}
function Case($name, $script, [string[]]$hostArgs, $script2 = $null) {
  Write-Output "===== $name"
  $w = Start-P "watch" @($script); Start-Sleep -Milliseconds 800
  $h = Start-P "host" $hostArgs
  if ($script2) {
    Finish $w 8000 "watch1"
    Start-Sleep -Milliseconds 800
    $w = Start-P "watch" @($script2)
  }
  Finish $w 15000 "watch"
  Finish $h 5000 "host"
}

Case "save (set text)" "fill:$t\out.png;ok" @("save", $t)
Case "save (typed)" "info;overlay;wait:300;shot:save;type:$t\out.png;ok" @("save", $t)
Case "save-no-extension, type Text" "type:$t\noext;ok" @("save", $t)
Case "overwrite" "type:$t\exists.png;ok;wait:800;confirm;shot:confirm;confirm-close;wait:300;cancel" @("save", $t)
Case "multi (go to folder, then names)" "fill:$t\m;ok;wait:800;fill:`"a.txt`" `"b.txt`";ok" @("multi", $t)
Case "multi (full paths)" "fill:`"$t\m\a.txt`" `"$t\m\b.txt`";ok" @("multi", "$t\m")
Case "open one" "info;fill:$t\m\a.txt;ok" @("open", $t)
Case "folder" "info;fill:$t\m;ok" @("folder", $t)
Case "custom controls" "info;overlay;wait:300;shot:custom;type:$t\custom.png;ok" @("custom", $t)
Case "watcher dies with overlay up" "overlay;wait:800;die" @("save", $t) "scan;type:$t\after.png;ok"
