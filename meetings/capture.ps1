param(
  [int]$Port = 0,
  [string]$Token = '',
  [string]$Mic = 'default',
  [string]$Render = 'default',
  [switch]$ListDevices
)

$ErrorActionPreference = 'Stop'
$enc = New-Object System.Text.UTF8Encoding($false)
try { [Console]::OutputEncoding = $enc; [Console]::InputEncoding = $enc } catch {}

$cs = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace VoxaCapture {
  [StructLayout(LayoutKind.Sequential)]
  public struct PROPERTYKEY {
    public Guid fmtid;
    public uint pid;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct PROPVARIANT {
    public ushort vt;
    public ushort r1;
    public ushort r2;
    public ushort r3;
    public IntPtr p1;
    public IntPtr p2;
  }

  [StructLayout(LayoutKind.Sequential, Pack = 1)]
  public struct WAVEFORMATEX {
    public ushort wFormatTag;
    public ushort nChannels;
    public uint nSamplesPerSec;
    public uint nAvgBytesPerSec;
    public ushort nBlockAlign;
    public ushort wBitsPerSample;
    public ushort cbSize;
  }

  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
  public class MMDeviceEnumeratorComObject {}

  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IMMDeviceEnumerator {
    [PreserveSig] int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IMMDeviceCollection ppDevices);
    [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
    [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string pwstrId, out IMMDevice ppDevice);
    [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr pClient);
    [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr pClient);
  }

  [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IMMDeviceCollection {
    [PreserveSig] int GetCount(out uint pcDevices);
    [PreserveSig] int Item(uint nDevice, out IMMDevice ppDevice);
  }

  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IMMDevice {
    [PreserveSig] int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
    [PreserveSig] int OpenPropertyStore(int stgmAccess, out IPropertyStore ppProperties);
    [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
    [PreserveSig] int GetState(out int pdwState);
  }

  [ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IPropertyStore {
    [PreserveSig] int GetCount(out uint cProps);
    [PreserveSig] int GetAt(uint iProp, out PROPERTYKEY pkey);
    [PreserveSig] int GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
  }

  [ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IAudioClient {
    [PreserveSig] int Initialize(int ShareMode, uint StreamFlags, long hnsBufferDuration, long hnsPeriodicity, IntPtr pFormat, IntPtr AudioSessionGuid);
    [PreserveSig] int GetBufferSize(out uint pNumBufferFrames);
    [PreserveSig] int GetStreamLatency(out long phnsLatency);
    [PreserveSig] int GetCurrentPadding(out uint pNumPaddingFrames);
    [PreserveSig] int IsFormatSupported(int ShareMode, IntPtr pFormat, out IntPtr ppClosestMatch);
    [PreserveSig] int GetMixFormat(out IntPtr ppDeviceFormat);
    [PreserveSig] int GetDevicePeriod(out long phnsDefaultDevicePeriod, out long phnsMinimumDevicePeriod);
    [PreserveSig] int Start();
    [PreserveSig] int Stop();
    [PreserveSig] int Reset();
    [PreserveSig] int SetEventHandle(IntPtr eventHandle);
    [PreserveSig] int GetService(ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object ppv);
  }

  [ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IAudioCaptureClient {
    [PreserveSig] int GetBuffer(out IntPtr ppData, out uint pNumFramesToRead, out uint pdwFlags, out ulong pu64DevicePosition, out ulong pu64QPCPosition);
    [PreserveSig] int ReleaseBuffer(uint NumFramesRead);
    [PreserveSig] int GetNextPacketSize(out uint pNumFramesInNextPacket);
  }

  public static class Native {
    [DllImport("ole32.dll")] public static extern int PropVariantClear(ref PROPVARIANT pvar);
    [DllImport("ole32.dll")] public static extern void CoTaskMemFree(IntPtr pv);
  }

  public class SampleRing {
    private readonly short[] buf;
    private int head;
    private int tail;
    private int count;
    private readonly object sync = new object();

    public SampleRing(int capacity) {
      buf = new short[capacity];
    }

    public void Push(short[] data, int len) {
      if (len <= 0) return;
      lock (sync) {
        if (len >= buf.Length) {
          Array.Copy(data, len - buf.Length, buf, 0, buf.Length);
          head = 0;
          tail = 0;
          count = buf.Length;
          return;
        }
        int overflow = count + len - buf.Length;
        if (overflow > 0) {
          head = (head + overflow) % buf.Length;
          count -= overflow;
        }
        int first = Math.Min(len, buf.Length - tail);
        Array.Copy(data, 0, buf, tail, first);
        int rem = len - first;
        if (rem > 0) Array.Copy(data, first, buf, 0, rem);
        tail = (tail + len) % buf.Length;
        count += len;
      }
    }

    public int Pop(short[] dst, int offset, int maxLen) {
      lock (sync) {
        int n = Math.Min(count, maxLen);
        if (n == 0) return 0;
        int first = Math.Min(n, buf.Length - head);
        Array.Copy(buf, head, dst, offset, first);
        int rem = n - first;
        if (rem > 0) Array.Copy(buf, 0, dst, offset + first, rem);
        head = (head + n) % buf.Length;
        count -= n;
        return n;
      }
    }

    public void Clear() {
      lock (sync) { head = tail = count = 0; }
    }
  }

  public class MonoResampler {
    private readonly bool passThrough;
    private readonly bool downsample;
    private readonly double ratio;
    private readonly double b0, b1, b2, a1, a2;
    private double frac;
    private float prev;
    private double z1, z2;
    private float[] filtBuf;

    public MonoResampler(uint srcRate, uint dstRate) {
      if (dstRate == 0) dstRate = 16000;
      if (srcRate == 0) srcRate = dstRate;
      passThrough = (srcRate == dstRate);
      downsample = (srcRate > dstRate);
      ratio = (double)srcRate / (double)dstRate;
      frac = 0.0;
      prev = 0f;
      z1 = 0.0;
      z2 = 0.0;
      filtBuf = null;

      if (!passThrough) {
        double fs = downsample ? (double)srcRate : (double)dstRate;
        double fc = downsample ? (0.45 * (double)dstRate) : (0.45 * (double)srcRate);
        double maxFc = 0.49 * fs;
        if (fc > maxFc) fc = maxFc;
        double k = Math.Tan(Math.PI * fc / fs);
        double k2 = k * k;
        double sqrt2 = Math.Sqrt(2.0);
        double norm = 1.0 / (1.0 + sqrt2 * k + k2);
        b0 = k2 * norm;
        b1 = 2.0 * b0;
        b2 = b0;
        a1 = 2.0 * (k2 - 1.0) * norm;
        a2 = (1.0 - sqrt2 * k + k2) * norm;
      }
    }

    private double StepBiquad(double x) {
      if (double.IsNaN(x) || double.IsInfinity(x)) x = 0.0;
      double y = b0 * x + z1;
      z1 = b1 * x - a1 * y + z2;
      z2 = b2 * x - a2 * y;
      if (double.IsNaN(y) || double.IsInfinity(y)) {
        y = 0.0;
        z1 = 0.0;
        z2 = 0.0;
      }
      return y;
    }

    private static short FloatToShort(float val) {
      if (float.IsNaN(val) || float.IsInfinity(val)) val = 0f;
      else if (val > 1f) val = 1f;
      else if (val < -1f) val = -1f;
      return (short)Math.Round(val * 32767f);
    }

    public int Process(float[] mono, int len, short[] outBuf) {
      if (len <= 0 || outBuf == null || outBuf.Length == 0) return 0;
      int maxOut = outBuf.Length;

      if (passThrough) {
        int count = Math.Min(len, maxOut);
        for (int i = 0; i < count; i++) {
          outBuf[i] = FloatToShort(mono[i]);
        }
        return count;
      }

      float[] src;
      if (downsample) {
        if (filtBuf == null || filtBuf.Length < len) filtBuf = new float[Math.Max(len, 4096)];
        for (int i = 0; i < len; i++) {
          filtBuf[i] = (float)StepBiquad(mono[i]);
        }
        src = filtBuf;
      } else {
        src = mono;
      }

      int outCount = 0;
      double pos = frac;
      while (pos < len - 1 && outCount < maxOut) {
        int idx = (int)Math.Floor(pos);
        double t = pos - idx;
        float s0 = idx < 0 ? prev : src[idx];
        int idx1 = idx + 1;
        if (idx1 < 0) idx1 = 0;
        else if (idx1 >= len) idx1 = len - 1;
        float s1 = src[idx1];
        if (float.IsNaN(s0) || float.IsInfinity(s0)) s0 = 0f;
        if (float.IsNaN(s1) || float.IsInfinity(s1)) s1 = 0f;
        double interp = s0 + (s1 - s0) * t;
        float val = downsample ? (float)interp : (float)StepBiquad(interp);
        outBuf[outCount++] = FloatToShort(val);
        pos += ratio;
      }

      double nextFrac = pos - len;
      if (nextFrac < -1.0) nextFrac = -1.0;
      frac = nextFrac;
      float last = src[len - 1];
      prev = (float.IsNaN(last) || float.IsInfinity(last)) ? 0f : last;
      return outCount;
    }
  }

  public class DeviceInfo {
    public string Id;
    public string Name;
    public string Flow;
    public bool IsDefault;
  }

  public static class Engine {
    private static readonly Guid IID_IAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
    private static readonly Guid IID_IAudioCaptureClient = new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");
    private static readonly Guid KSDATAFORMAT_SUBTYPE_IEEE_FLOAT = new Guid("00000003-0000-0010-8000-00aa00389b71");
    private static readonly Guid KSDATAFORMAT_SUBTYPE_PCM = new Guid("00000001-0000-0010-8000-00aa00389b71");
    private static readonly PROPERTYKEY PKEY_FriendlyName = new PROPERTYKEY { fmtid = new Guid("A45C254E-DF1C-4EFD-8020-67D146A850E0"), pid = 14 };

    private static volatile bool running = true;
    private static volatile bool paused = false;
    private static volatile string activeSysMainId = "";
    private static readonly object logSync = new object();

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

    public static void EmitJson(string json) {
      lock (logSync) {
        try {
          Console.WriteLine(json);
          Console.Out.Flush();
        } catch {}
      }
    }

    private static string GetFriendlyName(IMMDevice dev) {
      IPropertyStore ps = null;
      try {
        if (dev.OpenPropertyStore(0, out ps) != 0 || ps == null) return "Unknown Audio Device";
        PROPERTYKEY key = PKEY_FriendlyName;
        PROPVARIANT pv;
        if (ps.GetValue(ref key, out pv) != 0) return "Unknown Audio Device";
        try {
          if (pv.vt == 31 && pv.p1 != IntPtr.Zero) return Marshal.PtrToStringUni(pv.p1) ?? "Unknown Audio Device";
          return "Unknown Audio Device";
        } finally {
          Native.PropVariantClear(ref pv);
        }
      } catch {
        return "Unknown Audio Device";
      } finally {
        if (ps != null) Marshal.ReleaseComObject(ps);
      }
    }

    private static string GetDeviceIdSafe(IMMDevice dev) {
      try {
        string id;
        return dev.GetId(out id) == 0 ? (id ?? "") : "";
      } catch { return ""; }
    }

    public static List<DeviceInfo> EnumDevices(int flow, string flowLabel) {
      var list = new List<DeviceInfo>();
      IMMDeviceEnumerator en = null;
      IMMDeviceCollection col = null;
      IMMDevice defDev = null;
      try {
        en = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();
        string defId = "";
        if (en.GetDefaultAudioEndpoint(flow, 1, out defDev) == 0 && defDev != null) {
          defId = GetDeviceIdSafe(defDev);
          Marshal.ReleaseComObject(defDev);
          defDev = null;
        }
        if (en.EnumAudioEndpoints(flow, 1, out col) == 0 && col != null) {
          uint count;
          col.GetCount(out count);
          for (uint i = 0; i < count; i++) {
            IMMDevice d = null;
            try {
              if (col.Item(i, out d) == 0 && d != null) {
                string id = GetDeviceIdSafe(d);
                string name = GetFriendlyName(d);
                list.Add(new DeviceInfo { Id = id, Name = name, Flow = flowLabel, IsDefault = (id == defId) });
              }
            } finally {
              if (d != null) Marshal.ReleaseComObject(d);
            }
          }
        }
      } finally {
        if (defDev != null) Marshal.ReleaseComObject(defDev);
        if (col != null) Marshal.ReleaseComObject(col);
        if (en != null) Marshal.ReleaseComObject(en);
      }
      return list;
    }

    public static void PrintDevicesJson() {
      var mics = EnumDevices(1, "capture");
      var renders = EnumDevices(0, "render");
      var sb = new StringBuilder();
      sb.Append("{\"type\":\"devices\",\"mics\":[");
      for (int i = 0; i < mics.Count; i++) {
        if (i > 0) sb.Append(',');
        sb.AppendFormat("{{\"id\":\"{0}\",\"name\":\"{1}\",\"isDefault\":{2}}}", JsonEsc(mics[i].Id), JsonEsc(mics[i].Name), mics[i].IsDefault ? "true" : "false");
      }
      sb.Append("],\"renders\":[");
      for (int i = 0; i < renders.Count; i++) {
        if (i > 0) sb.Append(',');
        sb.AppendFormat("{{\"id\":\"{0}\",\"name\":\"{1}\",\"isDefault\":{2}}}", JsonEsc(renders[i].Id), JsonEsc(renders[i].Name), renders[i].IsDefault ? "true" : "false");
      }
      sb.Append("]}");
      EmitJson(sb.ToString());
    }

    private static IMMDevice FindDevice(IMMDeviceEnumerator en, int flow, string selector, int defaultRole) {
      IMMDevice dev = null;
      if (!string.IsNullOrEmpty(selector) && !selector.Equals("default", StringComparison.OrdinalIgnoreCase)) {
        if (en.GetDevice(selector, out dev) == 0 && dev != null) {
          int st;
          if (dev.GetState(out st) == 0 && (st & 1) != 0) return dev;
          Marshal.ReleaseComObject(dev);
          dev = null;
        }
        IMMDeviceCollection col = null;
        try {
          if (en.EnumAudioEndpoints(flow, 1, out col) == 0 && col != null) {
            uint count;
            col.GetCount(out count);
            IMMDevice partial = null;
            for (uint i = 0; i < count; i++) {
              IMMDevice d = null;
              if (col.Item(i, out d) == 0 && d != null) {
                string nm = GetFriendlyName(d);
                if (nm.Equals(selector, StringComparison.OrdinalIgnoreCase)) {
                  if (partial != null) Marshal.ReleaseComObject(partial);
                  return d;
                }
                if (partial == null && (nm.StartsWith(selector, StringComparison.OrdinalIgnoreCase) || selector.StartsWith(nm, StringComparison.OrdinalIgnoreCase) || nm.IndexOf(selector, StringComparison.OrdinalIgnoreCase) >= 0)) {
                  partial = d;
                } else {
                  Marshal.ReleaseComObject(d);
                }
              }
            }
            if (partial != null) return partial;
          }
        } finally {
          if (col != null) Marshal.ReleaseComObject(col);
        }
      }
      if (en.GetDefaultAudioEndpoint(flow, defaultRole, out dev) == 0 && dev != null) return dev;
      if (defaultRole != 0 && en.GetDefaultAudioEndpoint(flow, 0, out dev) == 0 && dev != null) return dev;
      return null;
    }

    private static void DecodeToMonoFloat(IntPtr dataPtr, uint numFrames, int channels, int bitsPerSample, bool isFloat, bool isSilent, float[] monoOut, ref byte[] rawTmp) {
      if (isSilent || dataPtr == IntPtr.Zero) {
        Array.Clear(monoOut, 0, (int)numFrames);
        return;
      }
      int blockBytes = channels * (bitsPerSample / 8);
      int totalBytes = (int)numFrames * blockBytes;
      if (totalBytes <= 0) {
        Array.Clear(monoOut, 0, (int)numFrames);
        return;
      }
      if (rawTmp == null || rawTmp.Length < totalBytes) {
        rawTmp = new byte[Math.Max(totalBytes * 2, 16384)];
      }
      Marshal.Copy(dataPtr, rawTmp, 0, totalBytes);
      float invCh = (channels > 2) ? 0.5f : (1f / Math.Max(1, channels));

      if (isFloat && bitsPerSample == 32) {
        for (int f = 0; f < numFrames; f++) {
          float sum = 0f;
          int baseIdx = f * blockBytes;
          for (int c = 0; c < channels; c++) {
            float sample = BitConverter.ToSingle(rawTmp, baseIdx + c * 4);
            if (!float.IsNaN(sample) && !float.IsInfinity(sample)) sum += sample;
          }
          float v = sum * invCh;
          if (v > 1f) v = 1f;
          else if (v < -1f) v = -1f;
          monoOut[f] = v;
        }
      } else if (!isFloat && bitsPerSample == 16) {
        for (int f = 0; f < numFrames; f++) {
          float sum = 0f;
          int baseIdx = f * blockBytes;
          for (int c = 0; c < channels; c++) {
            sum += BitConverter.ToInt16(rawTmp, baseIdx + c * 2) / 32768f;
          }
          float v = sum * invCh;
          if (v > 1f) v = 1f;
          else if (v < -1f) v = -1f;
          monoOut[f] = v;
        }
      } else if (!isFloat && bitsPerSample == 32) {
        for (int f = 0; f < numFrames; f++) {
          float sum = 0f;
          int baseIdx = f * blockBytes;
          for (int c = 0; c < channels; c++) {
            sum += BitConverter.ToInt32(rawTmp, baseIdx + c * 4) / 2147483648f;
          }
          float v = sum * invCh;
          if (v > 1f) v = 1f;
          else if (v < -1f) v = -1f;
          monoOut[f] = v;
        }
      } else if (!isFloat && bitsPerSample == 24) {
        for (int f = 0; f < numFrames; f++) {
          float sum = 0f;
          int baseIdx = f * blockBytes;
          for (int c = 0; c < channels; c++) {
            int o = baseIdx + c * 3;
            int s = rawTmp[o] | (rawTmp[o + 1] << 8) | ((sbyte)rawTmp[o + 2] << 16);
            sum += s / 8388608f;
          }
          float v = sum * invCh;
          if (v > 1f) v = 1f;
          else if (v < -1f) v = -1f;
          monoOut[f] = v;
        }
      } else {
        Array.Clear(monoOut, 0, (int)numFrames);
      }
    }

    private static string GetDefaultDeviceId(IMMDeviceEnumerator en, int flow, int role) {
      if (en == null) return "";
      IMMDevice dev = null;
      try {
        if (en.GetDefaultAudioEndpoint(flow, role, out dev) == 0 && dev != null) {
          return GetDeviceIdSafe(dev);
        }
      } catch {} finally {
        if (dev != null) Marshal.ReleaseComObject(dev);
      }
      return "";
    }

    private static void CaptureLoop(string trackName, int flow, bool loopback, string selector, int defaultRole, SampleRing ring) {
      bool isDefaultSel = string.IsNullOrEmpty(selector) || selector.Equals("default", StringComparison.OrdinalIgnoreCase);
      while (running) {
        IMMDeviceEnumerator en = null;
        IMMDevice dev = null;
        IAudioClient client = null;
        IAudioCaptureClient cap = null;
        IntPtr fmtPtr = IntPtr.Zero;
        try {
          en = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();

          if (defaultRole == 2) {
            string commId = GetDefaultDeviceId(en, 0, 2);
            if (string.IsNullOrEmpty(commId) || commId == activeSysMainId) {
              ring.Clear();
              Thread.Sleep(500);
              continue;
            }
          }

          dev = FindDevice(en, flow, selector, defaultRole);
          if (dev == null) {
            if (trackName == "sys") activeSysMainId = "";
            EmitJson(string.Format("{{\"type\":\"warn\",\"track\":\"{0}\",\"message\":\"No audio endpoint found\"}}", trackName));
            Thread.Sleep(1500);
            continue;
          }

          string activeDevId = GetDeviceIdSafe(dev);
          if (trackName == "sys") {
            activeSysMainId = activeDevId;
          } else if (defaultRole == 2 && (string.IsNullOrEmpty(activeDevId) || activeDevId == activeSysMainId)) {
            ring.Clear();
            Thread.Sleep(500);
            continue;
          }

          string devName = GetFriendlyName(dev);
          Guid iidClient = IID_IAudioClient;
          object objClient;
          int hr = dev.Activate(ref iidClient, 23, IntPtr.Zero, out objClient);
          if (hr < 0 || objClient == null) throw new COMException("Activate IAudioClient failed", hr);
          client = (IAudioClient)objClient;

          hr = client.GetMixFormat(out fmtPtr);
          if (hr < 0 || fmtPtr == IntPtr.Zero) throw new COMException("GetMixFormat failed", hr);
          WAVEFORMATEX wf = (WAVEFORMATEX)Marshal.PtrToStructure(fmtPtr, typeof(WAVEFORMATEX));

          bool isFloat = false;
          bool supportedFormat = false;
          if (wf.wFormatTag == 1) {
            isFloat = false;
            supportedFormat = true;
          } else if (wf.wFormatTag == 3) {
            isFloat = true;
            supportedFormat = true;
          } else if (wf.wFormatTag == 0xFFFE && wf.cbSize >= 22) {
            byte[] guidBytes = new byte[16];
            Marshal.Copy(new IntPtr(fmtPtr.ToInt64() + 24), guidBytes, 0, 16);
            Guid sub = new Guid(guidBytes);
            if (sub == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT) {
              isFloat = true;
              supportedFormat = true;
            } else if (sub == KSDATAFORMAT_SUBTYPE_PCM) {
              isFloat = false;
              supportedFormat = true;
            }
          }

          if (!supportedFormat) {
            EmitJson(string.Format(
              "{{\"type\":\"warn\",\"track\":\"{0}\",\"message\":\"Unsupported mix format tag 0x{1:X4} ({2} bit)\"}}",
              trackName, wf.wFormatTag, wf.wBitsPerSample
            ));
            Thread.Sleep(1500);
            continue;
          }

          uint flags = loopback ? 0x00020000u : 0u;
          long bufferDuration = 1000000; // 100 ms in 100-ns units
          hr = client.Initialize(0, flags, bufferDuration, 0, fmtPtr, IntPtr.Zero);
          if (hr < 0) throw new COMException("IAudioClient.Initialize failed", hr);

          Guid iidCap = IID_IAudioCaptureClient;
          object objCap;
          hr = client.GetService(ref iidCap, out objCap);
          if (hr < 0 || objCap == null) throw new COMException("GetService IAudioCaptureClient failed", hr);
          cap = (IAudioCaptureClient)objCap;

          hr = client.Start();
          if (hr < 0) throw new COMException("IAudioClient.Start failed", hr);

          EmitJson(string.Format(
            "{{\"type\":\"track_ready\",\"track\":\"{0}\",\"device\":\"{1}\",\"sampleRate\":{2},\"channels\":{3},\"bits\":{4},\"float\":{5}}}",
            trackName, JsonEsc(devName), wf.nSamplesPerSec, wf.nChannels, wf.wBitsPerSample, isFloat ? "true" : "false"
          ));

          var resampler = new MonoResampler(wf.nSamplesPerSec, 16000);
          byte[] rawTmp = new byte[16384];
          float[] monoTmp = new float[16384];
          short[] outTmp = new short[16384];
          var defCheckSw = Stopwatch.StartNew();

          while (running) {
            if (isDefaultSel && defCheckSw.ElapsedMilliseconds >= 1000) {
              defCheckSw.Restart();
              string curDef = GetDefaultDeviceId(en, flow, defaultRole);
              if (defaultRole == 2 && (string.IsNullOrEmpty(curDef) || curDef == activeSysMainId)) {
                ring.Clear();
                break;
              }
              if (!string.IsNullOrEmpty(curDef) && curDef != activeDevId) {
                break;
              }
            }

            uint nextPacket = 0;
            hr = cap.GetNextPacketSize(out nextPacket);
            if (hr < 0) throw new COMException("GetNextPacketSize failed", hr);

            if (nextPacket == 0) {
              Thread.Sleep(5);
              continue;
            }

            while (running && nextPacket > 0) {
              IntPtr dataPtr;
              uint framesRead, bufFlags;
              ulong devPos, qpcPos;
              hr = cap.GetBuffer(out dataPtr, out framesRead, out bufFlags, out devPos, out qpcPos);
              if (hr == 0x08890001) break; // AUDCLNT_S_BUFFER_EMPTY
              if (hr < 0) throw new COMException("GetBuffer failed", hr);
              try {
                if (!paused && framesRead > 0) {
                  if (monoTmp.Length < framesRead) monoTmp = new float[framesRead * 2];
                  bool isSilent = (bufFlags & 0x2u) != 0;
                  DecodeToMonoFloat(dataPtr, framesRead, wf.nChannels, wf.wBitsPerSample, isFloat, isSilent, monoTmp, ref rawTmp);
                  int estOut = (int)Math.Ceiling(framesRead * 16000.0 / Math.Max(1u, wf.nSamplesPerSec)) + 16;
                  if (outTmp.Length < estOut) outTmp = new short[estOut * 2];
                  int produced = resampler.Process(monoTmp, (int)framesRead, outTmp);
                  if (produced > 0) ring.Push(outTmp, produced);
                }
              } finally {
                cap.ReleaseBuffer(framesRead);
              }
              hr = cap.GetNextPacketSize(out nextPacket);
              if (hr < 0) throw new COMException("GetNextPacketSize loop failed", hr);
            }
          }
        } catch (Exception ex) {
          if (running) {
            EmitJson(string.Format("{{\"type\":\"warn\",\"track\":\"{0}\",\"message\":\"{1}\"}}", trackName, JsonEsc(ex.Message)));
            Thread.Sleep(1000);
          }
        } finally {
          if (fmtPtr != IntPtr.Zero) Native.CoTaskMemFree(fmtPtr);
          if (client != null) { try { client.Stop(); } catch {} }
          if (cap != null) Marshal.ReleaseComObject(cap);
          if (client != null) Marshal.ReleaseComObject(client);
          if (dev != null) Marshal.ReleaseComObject(dev);
          if (en != null) Marshal.ReleaseComObject(en);
        }
      }
    }

    private static string GetDefaultDeviceId(int flow, int role) {
      IMMDeviceEnumerator en = null;
      try {
        en = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();
        return GetDefaultDeviceId(en, flow, role);
      } catch {} finally {
        if (en != null) Marshal.ReleaseComObject(en);
      }
      return "";
    }

    public static void Run(int port, string token, string micSel, string renderSel) {
      running = true;
      paused = false;

      if (string.IsNullOrEmpty(token)) {
        string authLine = null;
        try {
          authLine = Console.In.ReadLine();
        } catch {}
        if (authLine == null) {
          EmitJson("{\"type\":\"error\",\"message\":\"Missing auth token on stdin\"}");
          return;
        }
        authLine = authLine.Trim().TrimStart('\uFEFF').Trim();
        if (authLine.StartsWith("AUTH:", StringComparison.Ordinal)) {
          token = authLine.Substring(5).Trim();
        } else {
          token = authLine;
        }
        if (string.IsNullOrEmpty(token)) {
          EmitJson("{\"type\":\"error\",\"message\":\"Empty auth token on stdin\"}");
          return;
        }
      }

      // Stdin control thread (PAUSE / RESUME / STOP)
      Thread stdinThread = new Thread(delegate() {
        try {
          string line;
          while ((line = Console.In.ReadLine()) != null) {
            line = line.Trim().TrimStart('\uFEFF').Trim();
            if (line == "PAUSE") paused = true;
            else if (line == "RESUME") paused = false;
            else if (line == "STOP") { running = false; break; }
          }
        } catch {}
        running = false;
      });
      stdinThread.IsBackground = true;
      stdinThread.Start();

      var micRing = new SampleRing(16000);       // 1s capacity @ 16 kHz
      var sysRingMain = new SampleRing(16000);
      var sysRingComm = new SampleRing(16000);

      bool useDefaultRender = string.IsNullOrEmpty(renderSel) || renderSel.Equals("default", StringComparison.OrdinalIgnoreCase);
      activeSysMainId = useDefaultRender ? GetDefaultDeviceId(0, 1) : "";

      var micThread = new Thread(() => CaptureLoop("mic", 1, false, micSel, 1, micRing));
      micThread.IsBackground = true;
      micThread.SetApartmentState(ApartmentState.MTA);
      micThread.Start();

      var sysThread1 = new Thread(() => CaptureLoop("sys", 0, true, renderSel, 1, sysRingMain));
      sysThread1.IsBackground = true;
      sysThread1.SetApartmentState(ApartmentState.MTA);
      sysThread1.Start();

      Thread sysThread2 = null;
      if (useDefaultRender) {
        sysThread2 = new Thread(() => CaptureLoop("sys_comm", 0, true, "default", 2, sysRingComm));
        sysThread2.IsBackground = true;
        sysThread2.SetApartmentState(ApartmentState.MTA);
        sysThread2.Start();
      }

      if (running) {
        using (var tcp = new TcpClient()) {
          tcp.NoDelay = true;
          tcp.Connect("127.0.0.1", port);
          using (var stream = tcp.GetStream()) {
            stream.WriteTimeout = 3000;
            byte[] tokBytes = Encoding.ASCII.GetBytes(token + "\n");
            stream.Write(tokBytes, 0, tokBytes.Length);
            stream.Flush();
            EmitJson("{\"type\":\"ready\",\"sampleRate\":16000,\"channels\":2}");

            const int frameSamples = 320; // 20 ms @ 16 kHz
            short[] micChunk = new short[frameSamples];
            short[] sysChunk1 = new short[frameSamples];
            short[] sysChunk2 = new short[frameSamples];
            byte[] interleaved = new byte[frameSamples * 4]; // 2 channels * 2 bytes

            var sw = Stopwatch.StartNew();
            long frameIdx = 0;

            while (running) {
              long targetMs = (frameIdx + 1) * 20;
              long nowMs = sw.ElapsedMilliseconds;
              int waitMs = (int)(targetMs - nowMs);
              if (waitMs > 1) Thread.Sleep(waitMs);
              else if (waitMs < -200) {
                // Resync clock if thread was stalled
                frameIdx = nowMs / 20;
              }
              frameIdx++;

              if (paused) {
                micRing.Clear();
                sysRingMain.Clear();
                sysRingComm.Clear();
                try {
                  if (tcp.Client.Poll(0, SelectMode.SelectRead) && tcp.Client.Available == 0) {
                    running = false;
                    break;
                  }
                } catch {
                  running = false;
                  break;
                }
                continue;
              }

              int nm = micRing.Pop(micChunk, 0, frameSamples);
              if (nm < frameSamples) Array.Clear(micChunk, nm, frameSamples - nm);

              int ns1 = sysRingMain.Pop(sysChunk1, 0, frameSamples);
              if (ns1 < frameSamples) Array.Clear(sysChunk1, ns1, frameSamples - ns1);

              int ns2 = sysRingComm.Pop(sysChunk2, 0, frameSamples);
              if (ns2 > 0 && ns2 < frameSamples) Array.Clear(sysChunk2, ns2, frameSamples - ns2);

              for (int i = 0; i < frameSamples; i++) {
                short m = micChunk[i];
                int sVal = sysChunk1[i];
                if (ns2 > 0) sVal += sysChunk2[i];
                if (sVal > 32767) sVal = 32767;
                else if (sVal < -32768) sVal = -32768;
                short s = (short)sVal;

                int o = i * 4;
                interleaved[o] = (byte)(m & 0xFF);
                interleaved[o + 1] = (byte)((m >> 8) & 0xFF);
                interleaved[o + 2] = (byte)(s & 0xFF);
                interleaved[o + 3] = (byte)((s >> 8) & 0xFF);
              }

              try {
                stream.Write(interleaved, 0, interleaved.Length);
              } catch {
                running = false;
                break;
              }
            }
          }
        }
      }
      running = false;
      try { micThread.Join(150); } catch {}
      try { sysThread1.Join(150); } catch {}
      if (sysThread2 != null) { try { sysThread2.Join(150); } catch {} }
      EmitJson("{\"type\":\"stopped\"}");
    }
  }
}
'@

Add-Type -TypeDefinition $cs -Language CSharp

if ($ListDevices) {
  [VoxaCapture.Engine]::PrintDevicesJson()
  exit 0
}

if ($Port -le 0) {
  [Console]::Error.WriteLine("Port is required unless -ListDevices is set")
  exit 2
}

[VoxaCapture.Engine]::Run($Port, $Token, $Mic, $Render)
