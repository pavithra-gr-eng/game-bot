# Isolated SuperTux test driver (Windows). For AUTOMATED TESTING ONLY, in a separate SuperTux process.
#
# Safety design:
# - It launches its own SuperTux process (separate --userdir) and only ever targets windows owned by THAT process id.
#   Every command re-checks the window's owner pid; any other window (the user's game) is refused.
# - Input is posted as window messages (PostMessage) to the test window. It never uses SendInput/keybd_event, so the
#   physical keyboard state (GetAsyncKeyState, which the human-play observer reads) and the foreground window are untouched.
# - The test window is launched without activation, moved off-screen and to the bottom of the z-order.
# - A watchdog thread samples the foreground window every 5 ms and records any moment the test process owned it.
# Protocol: one JSON request per line on stdin, one JSON response per line on stdout.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -ReferencedAssemblies System.Drawing, System.Windows.Forms -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class GaaTest {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFO {
    public int cb; public string lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcess(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [StructLayout(LayoutKind.Sequential)] struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public bool bInheritHandle; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateFile(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa, uint disp, uint flags, IntPtr tmpl);
  static IntPtr LogFile(string path) {
    var sa = new SECURITY_ATTRIBUTES(); sa.nLength = Marshal.SizeOf(sa); sa.bInheritHandle = true;
    IntPtr h = CreateFile(path, 0x40000000 /* GENERIC_WRITE */, 3, ref sa, 2 /* CREATE_ALWAYS */, 0x80, IntPtr.Zero);
    if (h == new IntPtr(-1)) throw new Exception("cannot create " + path);
    return h;
  }
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint flags);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);

  static Process proc; static int pid; static IntPtr hwnd = IntPtr.Zero;
  static int offX, offY;
  // Foreground watchdog.
  static long fgSamples, fgOwnedByTest; static string fgFirstOwned = "";
  static Dictionary<long, long> fgCounts = new Dictionary<long, long>();
  static Thread watch; static volatile bool stopping;
  // Physical key state seen while the driver posts keys (must stay "up": posted messages do not change it).
  static long asyncChecks, asyncDownSeen;
  // Scheduled run.
  static Thread runThread, capThread; static volatile bool runDone = true; static volatile int runSent; static string runLog = "";

  static long Now() { return Stopwatch.GetTimestamp() * 1000 / Stopwatch.Frequency; }

  // stdout/stderr go to files in the test dir (logDir), so SuperTux does not open its default log in the user's folder.
  public static string Launch(string exe, string args, string cwd, int offscreenX, int offscreenY, string logDir) {
    if (proc != null && !proc.HasExited) throw new Exception("test instance already running");
    offX = offscreenX; offY = offscreenY;
    var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(si); si.dwFlags = 1; /* STARTF_USESHOWWINDOW */ si.wShowWindow = 4; /* SW_SHOWNOACTIVATE */
    IntPtr hOut = LogFile(Path.Combine(logDir, "test-stdout.log")), hErr = LogFile(Path.Combine(logDir, "test-stderr.log"));
    si.dwFlags |= 0x100; /* STARTF_USESTDHANDLES */ si.hStdOutput = hOut; si.hStdError = hErr;
    PROCESS_INFORMATION pi;
    var cmd = new StringBuilder("\"" + exe + "\" " + args);
    bool created = CreateProcess(exe, cmd, IntPtr.Zero, IntPtr.Zero, true, 0, IntPtr.Zero, cwd, ref si, out pi);
    CloseHandle(hOut); CloseHandle(hErr);
    if (!created) throw new Exception("CreateProcess failed " + Marshal.GetLastWin32Error());
    CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
    pid = pi.dwProcessId; proc = Process.GetProcessById(pid); hwnd = IntPtr.Zero;
    stopping = false;
    watch = new Thread(Watchdog) { IsBackground = true }; watch.Start();
    return "{\"pid\":" + pid + "}";
  }

  static IntPtr FindOwnWindow() {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid || !IsWindowVisible(h)) return true;
      var c = new StringBuilder(64); GetClassName(h, c, 64);
      if (c.ToString() != "SDL_app") return true;
      found = h; return false;
    }, IntPtr.Zero);
    return found;
  }

  static void Watchdog() {
    long lastPark = 0;
    while (!stopping) {
      IntPtr fg = GetForegroundWindow(); uint fp; GetWindowThreadProcessId(fg, out fp);
      lock (fgCounts) {
        fgSamples++;
        long k = fg.ToInt64(); long c; fgCounts.TryGetValue(k, out c); fgCounts[k] = c + 1;
        if (fp == pid && pid != 0) { fgOwnedByTest++; if (fgFirstOwned == "") fgFirstOwned = DateTime.Now.ToString("HH:mm:ss.fff"); }
      }
      try {
        if (proc != null && !proc.HasExited) {
          if (hwnd == IntPtr.Zero) { hwnd = FindOwnWindow(); if (hwnd != IntPtr.Zero) Park(); }
          else if (Now() - lastPark > 250) { lastPark = Now(); RECT r; GetWindowRect(hwnd, out r); if (r.Left != offX || r.Top != offY) Park(); }
        }
      } catch { }
      Thread.Sleep(5);
    }
  }

  // Off-screen, bottom of the z-order, never activated.
  static void Park() { SetWindowPos(hwnd, new IntPtr(1) /* HWND_BOTTOM */, offX, offY, 0, 0, 0x0001 /* NOSIZE */ | 0x0010 /* NOACTIVATE */); }

  static IntPtr Own() {
    if (proc == null || proc.HasExited) throw new Exception("test instance is not running");
    if (hwnd == IntPtr.Zero) hwnd = FindOwnWindow();
    if (hwnd == IntPtr.Zero) throw new Exception("test window not found yet");
    uint p; GetWindowThreadProcessId(hwnd, out p);
    if (p != pid) throw new Exception("refusing: window is not owned by the test process");
    return hwnd;
  }

  public static string Info() {
    bool alive = proc != null && !proc.HasExited;
    IntPtr h = alive ? FindOwnWindow() : IntPtr.Zero;
    RECT r = new RECT(), c = new RECT(); if (h != IntPtr.Zero) { GetWindowRect(h, out r); GetClientRect(h, out c); }
    return "{\"pid\":" + pid + ",\"alive\":" + (alive ? "true" : "false") + ",\"hwnd\":" + h.ToInt64() + ",\"x\":" + r.Left + ",\"y\":" + r.Top +
      ",\"width\":" + (c.Right - c.Left) + ",\"height\":" + (c.Bottom - c.Top) + "}";
  }

  public static string Safety() {
    lock (fgCounts) {
      var sb = new StringBuilder("{\"samples\":" + fgSamples + ",\"foregroundOwnedByTest\":" + fgOwnedByTest + ",\"firstOwnedAt\":\"" + fgFirstOwned + "\"");
      sb.Append(",\"asyncKeyChecks\":" + asyncChecks + ",\"physicalKeyDownWhilePosting\":" + asyncDownSeen + ",\"foregroundWindows\":{");
      bool first = true; foreach (var kv in fgCounts) { if (!first) sb.Append(","); first = false; sb.Append("\"" + kv.Key + "\":" + kv.Value); }
      sb.Append("}}"); return sb.ToString();
    }
  }

  static uint Ext(int vk) { return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E ? 1u : 0u; }
  static void Post(IntPtr h, int vk, bool down) {
    uint scan = MapVirtualKey((uint)vk, 0);
    uint l = 1u | (scan << 16) | (Ext(vk) << 24);
    if (!down) l |= (1u << 30) | (1u << 31);
    PostMessage(h, down ? 0x0100u : 0x0101u, new IntPtr(vk), new IntPtr(unchecked((int)l)));
    // Posted messages must not show up as physically held keys (the human-play observer reads this state).
    asyncChecks++; if ((GetAsyncKeyState(vk) & 0x8000) != 0) asyncDownSeen++;
  }

  public static string Keys(int[] down, int[] up) {
    IntPtr h = Own();
    foreach (int vk in up) Post(h, vk, false);
    foreach (int vk in down) Post(h, vk, true);
    return "true";
  }

  /// Run a key schedule ("ms:vk:d|u;...") with precise timing, capturing PNG frames every captureMs into outDir.
  public static string Run(string schedule, int captureMs, string outDir) {
    IntPtr h = Own();
    if (!runDone) throw new Exception("a run is already in progress");
    var ev = new List<long[]>();
    foreach (var part in schedule.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries)) {
      var f = part.Split(':'); ev.Add(new long[] { long.Parse(f[0]), long.Parse(f[1]), f[2] == "d" ? 1 : 0 });
    }
    Directory.CreateDirectory(outDir);
    runDone = false; runSent = 0;
    long t0 = Now();
    long end = ev.Count > 0 ? ev[ev.Count - 1][0] + 500 : 0;
    var log = new StringBuilder();
    runThread = new Thread(() => {
      try {
        foreach (var e in ev) {
          while (Now() - t0 < e[0]) { long left = e[0] - (Now() - t0); if (left > 3) Thread.Sleep(1); else Thread.SpinWait(200); }
          if (proc.HasExited) break;
          Post(Own(), (int)e[1], e[2] == 1); runSent++;
          log.Append((Now() - t0) + ":" + e[1] + ":" + (e[2] == 1 ? "d" : "u") + ";");
        }
      } catch (Exception x) { log.Append("ERR " + x.Message); }
      runLog = log.ToString(); runDone = true;
    }) { IsBackground = true, Priority = ThreadPriority.Highest };
    capThread = new Thread(() => {
      long next = 0;
      while (!runDone || next == 0) {
        long t = Now() - t0;
        if (t >= next) {
          try { CapturePng(Own(), Path.Combine(outDir, t.ToString("D7") + ".png")); } catch { }
          next = t - (t % captureMs) + captureMs;
        }
        Thread.Sleep(2);
        if (proc.HasExited) break;
      }
    }) { IsBackground = true };
    runThread.Start(); capThread.Start();
    return "{\"events\":" + ev.Count + ",\"durationMs\":" + end + "}";
  }

  public static string RunStatus() { return "{\"done\":" + (runDone ? "true" : "false") + ",\"sent\":" + runSent + ",\"log\":\"" + (runDone ? runLog : "") + "\"}"; }

  static void CapturePng(IntPtr h, string path) {
    RECT r; GetClientRect(h, out r);
    int w = r.Right - r.Left, hh = r.Bottom - r.Top;
    if (w <= 0 || hh <= 0) throw new Exception("no client area");
    using (var bmp = new Bitmap(w, hh, PixelFormat.Format32bppArgb)) {
      using (var g = Graphics.FromImage(bmp)) { IntPtr dc = g.GetHdc(); bool ok = PrintWindow(h, dc, 3); g.ReleaseHdc(dc); if (!ok) throw new Exception("PrintWindow failed"); }
      bmp.Save(path, ImageFormat.Png);
    }
  }
  public static string Capture(string path) { CapturePng(Own(), path); return "true"; }

  public static string Kill() {
    stopping = true;
    if (proc != null && !proc.HasExited) { proc.Kill(); proc.WaitForExit(5000); }
    return "true";
  }
}
'@

function Send-Reply($id, $ok, $result, $err) {
  $o = if ($ok) { '{"id":' + $id + ',"ok":true,"result":' + $result + '}' } else { '{"id":' + $id + ',"ok":false,"error":' + ($err | ConvertTo-Json) + '}' }
  [Console]::Out.WriteLine($o); [Console]::Out.Flush()
}
Send-Reply 0 $true '{"ready":true}' $null
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { [GaaTest]::Kill() | Out-Null; break }
  try {
    $r = $line | ConvertFrom-Json
    $res = switch ($r.cmd) {
      'launch' { [GaaTest]::Launch($r.exe, $r.args, $r.cwd, [int]$r.x, [int]$r.y, $r.logDir) }
      'info' { [GaaTest]::Info() }
      'safety' { [GaaTest]::Safety() }
      'keys' { [GaaTest]::Keys([int[]]@($r.down), [int[]]@($r.up)) }
      'run' { [GaaTest]::Run($r.schedule, [int]$r.captureMs, $r.outDir) }
      'runStatus' { [GaaTest]::RunStatus() }
      'capture' { [GaaTest]::Capture($r.path) }
      'kill' { [GaaTest]::Kill() }
      default { throw "unknown command $($r.cmd)" }
    }
    Send-Reply $r.id $true $res $null
  } catch { Send-Reply $r.id $false $null $_.Exception.Message }
}
