# Win32 message helper for E2E tests that must reach windows `win32.ps1` does not know about
# (30-robustness.mjs): the event-loop window that receives WM_ENDSESSION at logoff, and the
# WebView2 child windows that receive real key messages. Only ever used with the PID of a test
# instance the calling test spawned itself.
#
#   winmsg.ps1 class <pid> <class name>             -> hwnd (decimal) of that process's top-level window of the class, or 0
#   winmsg.ps1 children <hwnd>                      -> one "<hwnd> <class>" line per descendant window
#   winmsg.ps1 post <hwnd> <msg> <wparam> <lparam>  -> PostMessage
param([Parameter(Mandatory = $true)][string]$Action, [string]$A = '0', [string]$B = '0', [string]$C = '0', [string]$D = '0')

Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class RiffWinMsg {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  static string Cls(IntPtr h) { var sb = new StringBuilder(256); GetClassName(h, sb, 256); return sb.ToString(); }
  public static long FindClass(uint wantPid, string cls) {
    long found = 0;
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid == wantPid && Cls(h) == cls) { found = h.ToInt64(); return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static List<string> Children(IntPtr parent) {
    var list = new List<string>();
    EnumChildWindows(parent, (h, l) => { list.Add(h.ToInt64() + " " + Cls(h)); return true; }, IntPtr.Zero);
    return list;
  }
}
"@

switch ($Action) {
  'class'    { [RiffWinMsg]::FindClass([uint32]$A, $B) }
  'children' { [RiffWinMsg]::Children([IntPtr][long]$A) }
  'post'     { [RiffWinMsg]::PostMessage([IntPtr][long]$A, [uint32]$B, [IntPtr][long]$C, [IntPtr][long]$D) }
  default    { Write-Error "unknown action $Action"; exit 1 }
}
