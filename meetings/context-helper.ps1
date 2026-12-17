$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public class VoxaFgCtx {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  public static string[] Read() {
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) return new string[] { "", "" };
    var sb = new StringBuilder(512);
    GetWindowText(h, sb, sb.Capacity);
    uint pid = 0;
    GetWindowThreadProcessId(h, out pid);
    string proc = "";
    try { proc = Process.GetProcessById((int)pid).ProcessName; } catch {}
    return new string[] { proc ?? "", sb.ToString() ?? "" };
  }
}
"@

$r = [VoxaFgCtx]::Read()
$obj = @{ processName = $r[0]; windowTitle = $r[1] }
[Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress))
