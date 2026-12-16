param(
  [int]$IntervalMs = 4000,
  [switch]$Once
)

$ErrorActionPreference = 'Stop'
$enc = New-Object System.Text.UTF8Encoding($false)
try { [Console]::OutputEncoding = $enc; [Console]::InputEncoding = $enc } catch {}

$cs = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace VoxaDetector {
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
  public class MMDeviceEnumeratorComObject {}

  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IMMDeviceEnumerator {
    [PreserveSig] int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IMMDeviceCollection ppDevices);
    [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
  }

  [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IMMDeviceCollection {
    [PreserveSig] int GetCount(out uint pcDevices);
    [PreserveSig] int Item(uint nDevice, out IMMDevice ppDevice);
  }

  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IMMDevice {
    [PreserveSig] int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
  }

  [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IAudioSessionManager2 {
    [PreserveSig] int GetAudioSessionControl(IntPtr AudioSessionGuid, uint StreamFlags, out IntPtr SessionControl);
    [PreserveSig] int GetSimpleAudioVolume(IntPtr AudioSessionGuid, uint StreamFlags, out IntPtr AudioVolume);
    [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator SessionEnum);
  }

  [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IAudioSessionEnumerator {
    [PreserveSig] int GetCount(out int SessionCount);
    [PreserveSig] int GetSession(int SessionCount, out IAudioSessionControl Session);
  }

  [ComImport, Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IAudioSessionControl {
    [PreserveSig] int GetState(out int pRetVal);
    [PreserveSig] int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
    [PreserveSig] int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string Value, ref Guid EventContext);
    [PreserveSig] int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
    [PreserveSig] int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string Value, ref Guid EventContext);
    [PreserveSig] int GetGroupingParam(out Guid pRetVal);
    [PreserveSig] int SetGroupingParam(ref Guid Override, ref Guid EventContext);
    [PreserveSig] int RegisterAudioSessionNotification(IntPtr NewNotifications);
    [PreserveSig] int UnregisterAudioSessionNotification(IntPtr NewNotifications);
  }

  [ComImport, Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IAudioSessionControl2 {
    // IAudioSessionControl base methods (slots 3..11)
    [PreserveSig] int GetState(out int pRetVal);
    [PreserveSig] int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
    [PreserveSig] int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string Value, ref Guid EventContext);
    [PreserveSig] int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
    [PreserveSig] int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string Value, ref Guid EventContext);
    [PreserveSig] int GetGroupingParam(out Guid pRetVal);
    [PreserveSig] int SetGroupingParam(ref Guid Override, ref Guid EventContext);
    [PreserveSig] int RegisterAudioSessionNotification(IntPtr NewNotifications);
    [PreserveSig] int UnregisterAudioSessionNotification(IntPtr NewNotifications);
    // IAudioSessionControl2 methods (slots 12..16)
    [PreserveSig] int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
    [PreserveSig] int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
    [PreserveSig] int GetProcessId(out uint pRetVal);
    [PreserveSig] int IsSystemSoundsSession();
    [PreserveSig] int SetDuckingPreference([MarshalAs(UnmanagedType.Bool)] bool optOut);
  }

  public static class Scanner {
    private static readonly Guid IID_IAudioSessionManager2 = new Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");
    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    public static string JsonEsc(string s) {
      if (s == null) return "";
      var sb = new StringBuilder(s.Length + 8);
      foreach (char c in s) {
        if (c == '\\') sb.Append("\\\\");
        else if (c == '"') sb.Append("\\\"");
        else if (c == '\r') sb.Append("\\r");
        else if (c == '\n') sb.Append("\\n");
        else if (c == '\t') sb.Append("\\t");
        else if (c < 32) sb.AppendFormat("\\u{0:x4}", (int)c);
        else sb.Append(c);
      }
      return sb.ToString();
    }

    private static HashSet<uint> GetActiveSessionPids(IMMDeviceEnumerator en, int flow) {
      var pids = new HashSet<uint>();
      if (en == null) return pids;
      IMMDeviceCollection col = null;
      try {
        if (en.EnumAudioEndpoints(flow, 1, out col) != 0 || col == null) return pids;
        uint devCount;
        col.GetCount(out devCount);
        for (uint i = 0; i < devCount; i++) {
          IMMDevice dev = null;
          IAudioSessionManager2 mgr = null;
          IAudioSessionEnumerator se = null;
          try {
            if (col.Item(i, out dev) != 0 || dev == null) continue;
            Guid iid = IID_IAudioSessionManager2;
            object o;
            if (dev.Activate(ref iid, 23, IntPtr.Zero, out o) != 0 || o == null) continue;
            mgr = (IAudioSessionManager2)o;
            if (mgr.GetSessionEnumerator(out se) != 0 || se == null) continue;
            int sc;
            se.GetCount(out sc);
            for (int j = 0; j < sc; j++) {
              IAudioSessionControl ctrl = null;
              try {
                if (se.GetSession(j, out ctrl) != 0 || ctrl == null) continue;
                int state;
                if (ctrl.GetState(out state) == 0 && state == 1) {
                  var ctrl2 = ctrl as IAudioSessionControl2;
                  if (ctrl2 != null) {
                    uint pid;
                    if (ctrl2.GetProcessId(out pid) == 0 && pid > 0) pids.Add(pid);
                  }
                }
              } catch {} finally {
                if (ctrl != null) Marshal.ReleaseComObject(ctrl);
              }
            }
          } catch {} finally {
            if (se != null) Marshal.ReleaseComObject(se);
            if (mgr != null) Marshal.ReleaseComObject(mgr);
            if (dev != null) Marshal.ReleaseComObject(dev);
          }
        }
      } catch {} finally {
        if (col != null) Marshal.ReleaseComObject(col);
      }
      return pids;
    }

    private static Dictionary<uint, List<string>> GetVisibleWindowTitles() {
      var map = new Dictionary<uint, List<string>>();
      EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
        if (!IsWindowVisible(hWnd)) return true;
        int len = GetWindowTextLength(hWnd);
        if (len <= 0 || len > 512) return true;
        var sb = new StringBuilder(len + 1);
        GetWindowText(hWnd, sb, sb.Capacity);
        string title = sb.ToString().Trim();
        if (string.IsNullOrEmpty(title)) return true;
        uint pid;
        GetWindowThreadProcessId(hWnd, out pid);
        if (pid > 0) {
          List<string> list;
          if (!map.TryGetValue(pid, out list)) { list = new List<string>(); map[pid] = list; }
          list.Add(title);
        }
        return true;
      }, IntPtr.Zero);
      return map;
    }

    private static string SafeProcName(uint pid) {
      try {
        using (var p = Process.GetProcessById((int)pid)) {
          return (p.ProcessName ?? "").ToLowerInvariant();
        }
      } catch {
        return "";
      }
    }

    public static string SnapshotJson() {
      HashSet<uint> capPids = null;
      HashSet<uint> renPids = null;
      IMMDeviceEnumerator en = null;
      try {
        en = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();
        capPids = GetActiveSessionPids(en, 1); // eCapture (mic)
        renPids = GetActiveSessionPids(en, 0); // eRender (speakers)
      } catch {
        if (capPids == null) capPids = new HashSet<uint>();
        if (renPids == null) renPids = new HashSet<uint>();
      } finally {
        if (en != null) Marshal.ReleaseComObject(en);
      }
      var winTitles = GetVisibleWindowTitles();

      var procMap = new Dictionary<uint, string>();
      foreach (uint p in capPids) if (!procMap.ContainsKey(p)) procMap[p] = SafeProcName(p);
      foreach (uint p in renPids) if (!procMap.ContainsKey(p)) procMap[p] = SafeProcName(p);
      foreach (uint p in winTitles.Keys) if (!procMap.ContainsKey(p)) procMap[p] = SafeProcName(p);

      var sb = new StringBuilder();
      sb.Append("{\"type\":\"scan\",\"capture\":[");
      bool first = true;
      foreach (uint p in capPids) {
        string name = procMap[p];
        if (string.IsNullOrEmpty(name)) continue;
        if (!first) sb.Append(',');
        first = false;
        sb.AppendFormat("{{\"pid\":{0},\"name\":\"{1}\"}}", p, JsonEsc(name));
      }
      sb.Append("],\"render\":[");
      first = true;
      foreach (uint p in renPids) {
        string name = procMap[p];
        if (string.IsNullOrEmpty(name)) continue;
        if (!first) sb.Append(',');
        first = false;
        sb.AppendFormat("{{\"pid\":{0},\"name\":\"{1}\"}}", p, JsonEsc(name));
      }
      sb.Append("],\"windows\":[");
      first = true;
      foreach (var kv in winTitles) {
        string name = procMap[kv.Key];
        if (string.IsNullOrEmpty(name)) continue;
        foreach (string title in kv.Value) {
          if (!first) sb.Append(',');
          first = false;
          sb.AppendFormat("{{\"pid\":{0},\"name\":\"{1}\",\"title\":\"{2}\"}}", kv.Key, JsonEsc(name), JsonEsc(title));
        }
      }
      sb.Append("]}");
      return sb.ToString();
    }

    private static volatile bool running = true;

    public static void RunLoop(int intervalMs) {
      int sleepMs = Math.Max(1000, intervalMs);
      running = true;
      var stopEvt = new ManualResetEventSlim(false);

      Thread stdinThread = new Thread(delegate() {
        try {
          string line;
          while ((line = Console.In.ReadLine()) != null) {
            line = line.Trim().TrimStart('\uFEFF').Trim();
            if (line == "STOP") break;
          }
        } catch {}
        running = false;
        try { stopEvt.Set(); } catch {}
      });
      stdinThread.IsBackground = true;
      stdinThread.Start();

      try {
        while (running) {
          string payload;
          try {
            payload = SnapshotJson();
          } catch (Exception ex) {
            payload = "{\"type\":\"error\",\"message\":\"" + JsonEsc(ex.Message) + "\"}";
          }
          try {
            Console.WriteLine(payload);
            Console.Out.Flush();
          } catch (IOException) {
            break;
          } catch (ObjectDisposedException) {
            break;
          }
          if (stopEvt.Wait(sleepMs)) break;
        }
      } finally {
        running = false;
        try { stopEvt.Set(); } catch {}
      }
    }
  }
}
'@

Add-Type -TypeDefinition $cs -Language CSharp

if ($Once) {
  Write-Output ([VoxaDetector.Scanner]::SnapshotJson())
  exit 0
}

[VoxaDetector.Scanner]::RunLoop($IntervalMs)
