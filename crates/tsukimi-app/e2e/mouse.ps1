# Real (OS-level) mouse for the drag-out check: CDP input stays inside the
# page, but a drag to another app must go through Windows.
#   mouse.ps1 place <pid> <x> <y> <w> <h>   move a process's window; prints its client origin
#   mouse.ps1 drag <x1> <y1> <x2> <y2>      press, move, rest, release
param([string]$cmd, [int[]]$n)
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
  public static void Drag(int x1, int y1, int x2, int y2) {
    To(x1, y1); Thread.Sleep(200);
    mouse_event(2, 0, 0, 0, UIntPtr.Zero); Thread.Sleep(200);
    for (int i = 1; i <= 40; i++) { To(x1 + (x2 - x1) * i / 40, y1 + (y2 - y1) * i / 40); Thread.Sleep(25); }
    for (int i = 0; i < 10; i++) { To(x2 + i, y2); Thread.Sleep(60); }
    mouse_event(4, 0, 0, 0, UIntPtr.Zero); Thread.Sleep(300);
  }
}
"@
if ($cmd -eq "place") {
  $p = Get-Process -Id $n[0]
  for ($i = 0; $i -lt 50 -and $p.MainWindowHandle -eq 0; $i++) { Start-Sleep -Milliseconds 200; $p.Refresh() }
  [M]::Place($p.MainWindowHandle, $n[1], $n[2], $n[3], $n[4])
} elseif ($cmd -eq "drag") {
  [M]::Drag($n[0], $n[1], $n[2], $n[3])
}
