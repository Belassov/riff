# Tiny Win32 helper for E2E tests that must poke the native window of a TEST instance
# (taskbar thumbnail buttons, close-to-tray). Never used on anything but the test exe's own window:
# `find` only returns a window titled exactly "Riff [TEST]" that belongs to the given PID.
#
#   win32.ps1 find <pid>                     -> hwnd (decimal) or 0
#   win32.ps1 post <hwnd> <msg> <wparam>     -> PostMessage(hwnd, msg, wparam, 0)
#   win32.ps1 visible <hwnd>                 -> True / False (IsWindowVisible)
param([Parameter(Mandatory = $true)][string]$Action, [long]$A = 0, [long]$B = 0, [long]$C = 0)

Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class RiffE2EWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  public static long Find(uint wantPid, string title) {
    long found = 0;
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid != wantPid) return true;
      var sb = new StringBuilder(256); GetWindowText(h, sb, 256);
      if (sb.ToString() == title) { found = h.ToInt64(); return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@

switch ($Action) {
  'find'    { [RiffE2EWin]::Find([uint32]$A, 'Riff [TEST]') }
  'post'    { [RiffE2EWin]::PostMessage([IntPtr]$A, [uint32]$B, [IntPtr]$C, [IntPtr]::Zero) }
  'visible' { [RiffE2EWin]::IsWindowVisible([IntPtr]$A) }
  default   { Write-Error "unknown action $Action"; exit 1 }
}
