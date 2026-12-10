# Game AI Assist — Windows native bridge.
# A long-running helper: reads one JSON request per line on stdin, writes one JSON response per line on stdout.
# Provides window discovery, window-targeted input (PostMessage: never global SendInput), window capture
# (PrintWindow) and keyboard/mouse state polling (GetAsyncKeyState) for observing the HUMAN player's input.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;

public static class GaaWin {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFO { public int cb; public string lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcess(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

  /// Start a process whose first window is shown WITHOUT activation (it never steals keyboard focus).
  /// Environment variables in envPairs ("K=V" separated by newlines) are added to the current environment.
  public static int LaunchNoActivate(string exe, string args, string cwd, string envPairs) {
    var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(si); si.dwFlags = 1; si.wShowWindow = 4; // STARTF_USESHOWWINDOW, SW_SHOWNOACTIVATE
    var old = new Dictionary<string, string>();
    foreach (var kv in (envPairs ?? "").Split('\n')) { int i = kv.IndexOf('='); if (i <= 0) continue; var k = kv.Substring(0, i); old[k] = Environment.GetEnvironmentVariable(k); Environment.SetEnvironmentVariable(k, kv.Substring(i + 1)); }
    try {
      PROCESS_INFORMATION pi;
      var cmd = new StringBuilder("\"" + exe + "\" " + args);
      if (!CreateProcess(exe, cmd, IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, cwd, ref si, out pi)) throw new Exception("CreateProcess failed: " + Marshal.GetLastWin32Error());
      CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
      return pi.dwProcessId;
    } finally { foreach (var kv in old) Environment.SetEnvironmentVariable(kv.Key, kv.Value); }
  }

  static string Esc(string s) { return s.Replace("\\", "\\\\").Replace("\"", "\\\""); }

  public static string ListWindows(int pidFilter, string titleContains) {
    var sb = new StringBuilder("[");
    bool first = true;
    IntPtr fg = GetForegroundWindow();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pidFilter > 0 && pid != pidFilter) return true;
      var t = new StringBuilder(512); GetWindowText(h, t, 512);
      var title = t.ToString();
      if (title.Length == 0) return true;
      if (!string.IsNullOrEmpty(titleContains) && title.IndexOf(titleContains, StringComparison.OrdinalIgnoreCase) < 0) return true;
      var c = new StringBuilder(256); GetClassName(h, c, 256);
      RECT r; GetClientRect(h, out r);
      POINT p = new POINT(); ClientToScreen(h, ref p);
      if (!first) sb.Append(",");
      first = false;
      sb.AppendFormat("{{\"hwnd\":{0},\"pid\":{1},\"title\":\"{2}\",\"className\":\"{3}\",\"x\":{4},\"y\":{5},\"width\":{6},\"height\":{7},\"minimized\":{8},\"foreground\":{9}}}",
        h.ToInt64(), pid, Esc(title), Esc(c.ToString()), p.X, p.Y, r.Right - r.Left, r.Bottom - r.Top,
        IsIconic(h) ? "true" : "false", h == fg ? "true" : "false");
      return true;
    }, IntPtr.Zero);
    sb.Append("]");
    return sb.ToString();
  }

  public static bool Alive(long hwnd) { return IsWindow(new IntPtr(hwnd)); }
  public static long Foreground() { return GetForegroundWindow().ToInt64(); }

  /// Capture the client area of a window (works for background windows that are not minimized).
  /// Returns "width,height,base64(RGB bytes)" downscaled by an integer factor, and optionally writes a PNG.
  public static string Capture(long hwnd, int scale, string pngPath) {
    IntPtr h = new IntPtr(hwnd);
    RECT r; GetClientRect(h, out r);
    int w = r.Right - r.Left, hh = r.Bottom - r.Top;
    if (w <= 0 || hh <= 0) throw new Exception("Window has no client area (minimized?)");
    using (var bmp = new Bitmap(w, hh, PixelFormat.Format32bppArgb)) {
      using (var g = Graphics.FromImage(bmp)) {
        IntPtr dc = g.GetHdc();
        bool ok = PrintWindow(h, dc, 3); // PW_CLIENTONLY | PW_RENDERFULLCONTENT
        g.ReleaseHdc(dc);
        if (!ok) throw new Exception("PrintWindow failed");
      }
      if (!string.IsNullOrEmpty(pngPath)) bmp.Save(pngPath, ImageFormat.Png);
      if (scale < 1) scale = 1;
      int ow = w / scale, oh = hh / scale;
      var data = bmp.LockBits(new Rectangle(0, 0, w, hh), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
      byte[] src = new byte[data.Stride * hh];
      Marshal.Copy(data.Scan0, src, 0, src.Length);
      bmp.UnlockBits(data);
      byte[] dst = new byte[ow * oh * 3];
      for (int y = 0; y < oh; y++) for (int x = 0; x < ow; x++) {
        int s = (y * scale) * data.Stride + (x * scale) * 4, d = (y * ow + x) * 3;
        dst[d] = src[s + 2]; dst[d + 1] = src[s + 1]; dst[d + 2] = src[s];
      }
      return "{\"width\":" + ow + ",\"height\":" + oh + ",\"rgb\":\"" + Convert.ToBase64String(dst) + "\"}";
    }
  }

  /// Post a key event to ONE window (not global input). vk = Windows virtual-key code.
  public static bool PostKey(long hwnd, int vk, bool down) {
    uint sc = MapVirtualKey((uint)vk, 0);
    bool ext = vk == 0x25 || vk == 0x26 || vk == 0x27 || vk == 0x28 || vk == 0x2D || vk == 0x2E || vk == 0x24 || vk == 0x23 || vk == 0x21 || vk == 0x22 || vk == 0xA3 || vk == 0xA5;
    long lp = 1 | ((long)sc << 16) | (ext ? (1L << 24) : 0);
    if (!down) lp |= (1L << 30) | (1L << 31);
    return PostMessage(new IntPtr(hwnd), down ? 0x0100u : 0x0101u, new IntPtr(vk), new IntPtr(lp));
  }

  /// Post a mouse click at client coordinates to ONE window.
  public static bool PostClick(long hwnd, int x, int y, bool right) {
    IntPtr h = new IntPtr(hwnd);
    IntPtr lp = new IntPtr((y << 16) | (x & 0xFFFF));
    PostMessage(h, 0x0200, IntPtr.Zero, lp);
    bool a = PostMessage(h, right ? 0x0204u : 0x0201u, new IntPtr(right ? 2 : 1), lp);
    bool b = PostMessage(h, right ? 0x0205u : 0x0202u, IntPtr.Zero, lp);
    return a && b;
  }

  /// Which of the given virtual keys are currently held (physical keyboard/mouse state, for observing the human).
  public static string KeysDown(int[] vks) {
    var sb = new StringBuilder("[");
    bool first = true;
    foreach (int vk in vks) {
      if ((GetAsyncKeyState(vk) & 0x8000) != 0) { if (!first) sb.Append(","); sb.Append(vk); first = false; }
    }
    sb.Append("]");
    return sb.ToString();
  }

  public static string Cursor() { POINT p; GetCursorPos(out p); return "{\"x\":" + p.X + ",\"y\":" + p.Y + "}"; }

  /// Move a window (used to park isolated training windows off to the side). Does not activate it.
  public static bool Move(long hwnd, int x, int y) { return SetWindowPos(new IntPtr(hwnd), IntPtr.Zero, x, y, 0, 0, 0x0001 | 0x0004 | 0x0010); }
}
'@

function Send-Raw([string]$json) {
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}
function ConvertTo-JsonValue($v) {
  if ($v -is [bool]) { if ($v) { return 'true' } else { return 'false' } }
  if ($v -is [int] -or $v -is [long]) { return [string]$v }
  return ($v | ConvertTo-Json -Compress)
}

Send-Raw '{"id":0,"ok":true,"ready":true}'
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim().Length -eq 0) { continue }
  $req = $null
  try {
    $req = $line | ConvertFrom-Json
    # $raw: a JSON string produced here; commands that return plain values are converted.
    $raw = switch ($req.cmd) {
      'list'      { [GaaWin]::ListWindows([int]$req.pid, [string]$req.title) }
      'alive'     { ConvertTo-JsonValue ([GaaWin]::Alive([long]$req.hwnd)) }
      'foreground'{ ConvertTo-JsonValue ([GaaWin]::Foreground()) }
      'capture'   { [GaaWin]::Capture([long]$req.hwnd, [int]$req.scale, [string]$req.png) }
      'key'       { ConvertTo-JsonValue ([GaaWin]::PostKey([long]$req.hwnd, [int]$req.vk, [bool]$req.down)) }
      'click'     { ConvertTo-JsonValue ([GaaWin]::PostClick([long]$req.hwnd, [int]$req.x, [int]$req.y, [bool]$req.right)) }
      'keysDown'  { [GaaWin]::KeysDown([int[]]@($req.vks)) }
      'cursor'    { [GaaWin]::Cursor() }
      'move'      { ConvertTo-JsonValue ([GaaWin]::Move([long]$req.hwnd, [int]$req.x, [int]$req.y)) }
      'launch'    { ConvertTo-JsonValue ([GaaWin]::LaunchNoActivate([string]$req.exe, [string]$req.args, [string]$req.cwd, [string]$req.env)) }
      'ping'      { '"pong"' }
      default     { throw "Unknown command $($req.cmd)" }
    }
    Send-Raw ('{"id":' + [int]$req.id + ',"ok":true,"result":' + $raw + '}')
  } catch {
    $id = if ($req) { $req.id } else { -1 }
    Send-Raw ('{"id":' + [int]$id + ',"ok":false,"error":' + ($_.Exception.Message | ConvertTo-Json -Compress) + '}')
  }
}
