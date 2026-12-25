# Real (OS-level) mouse for the drag-out check: CDP input stays inside the
# page, but a drag to another app must go through Windows.
#   mouse.ps1 place <pid> <x> <y> <w> <h>   move a process's window; prints its client origin
#   mouse.ps1 drag <x1> <y1> <x2> <y2>      press, move, rest, release
param([string]$cmd)
$a = @($args | ForEach-Object { "$_" })
$n = $a | ForEach-Object { $v = 0; if ([int]::TryParse($_, [ref]$v)) { $v } else { 0 } }
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Threading;
public static class M {
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref PT p);
  [DllImport("user32.dll")] static extern bool MoveWindow(IntPtr h, int x, int y, int w, int hh, bool r);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
  [DllImport("user32.dll")] static extern void mouse_event(uint f, int x, int y, uint d, UIntPtr e);
  public struct PT { public int X; public int Y; }
  public static string Place(IntPtr h, int x, int y, int w, int hh) {
    MoveWindow(h, x, y, w, hh, true); SetForegroundWindow(h); Thread.Sleep(300);
    var p = new PT(); ClientToScreen(h, ref p); return p.X + " " + p.Y;
  }
  static void To(int x, int y) {
    mouse_event(0x8001, x * 65535 / (GetSystemMetrics(0) - 1), y * 65535 / (GetSystemMetrics(1) - 1), 0, UIntPtr.Zero);
  }
  public static void Down(int x1, int y1, int x2, int y2) {
    To(x1, y1); Thread.Sleep(200);
    mouse_event(2, 0, 0, 0, UIntPtr.Zero); Thread.Sleep(200);
    for (int i = 1; i <= 40; i++) { To(x1 + (x2 - x1) * i / 40, y1 + (y2 - y1) * i / 40); Thread.Sleep(25); }
    for (int i = 0; i < 10; i++) { To(x2 + i, y2); Thread.Sleep(60); }
  }
  public static void Up() { mouse_event(4, 0, 0, 0, UIntPtr.Zero); Thread.Sleep(300); }
}
"@
function Shot($name) {
  Add-Type -AssemblyName System.Drawing
  $b = [System.Drawing.Bitmap]::new(1024, 768); $g = [System.Drawing.Graphics]::FromImage($b)
  $g.CopyFromScreen(0, 0, 0, 0, $b.Size)
  $s = [System.Drawing.Bitmap]::new($b, 512, 384); $ms = [System.IO.MemoryStream]::new()
  $s.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $t = [Convert]::ToBase64String($ms.ToArray())
  for ($i = 0; $i -lt $t.Length; $i += 3000) { "SHOT $name " + $t.Substring($i, [Math]::Min(3000, $t.Length - $i)) }
}
if ($cmd -eq "place") {
  # by process id, or by the start of a window title
  $h = 0
  for ($i = 0; $i -lt 50 -and $h -eq 0; $i++) {
    if ($n[0] -gt 0) { $p = Get-Process -Id $n[0] -ErrorAction SilentlyContinue; if ($p) { $h = $p.MainWindowHandle } }
    else { $p = Get-Process | Where-Object { $_.MainWindowTitle -like "$($a[0])*" } | Select-Object -First 1; if ($p) { $h = $p.MainWindowHandle } }
    if ($h -eq 0) { Start-Sleep -Milliseconds 200 }
  }
  if ($h -eq 0) { throw "no window for $($a[0])" }
  [M]::Place($h, $n[1], $n[2], $n[3], $n[4])
} elseif ($cmd -eq "drag") {
  [M]::Down($n[0], $n[1], $n[2], $n[3])
  Shot $a[4]
  [M]::Up()
  Start-Sleep -Milliseconds 500
  Shot "$($a[4])-after"
}
