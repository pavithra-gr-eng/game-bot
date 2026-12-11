# Game AI Assist — Windows native bridge.
# A long-running helper: reads one JSON request per line on stdin, writes one JSON response per line on stdout.
# Provides window discovery, background window capture (PrintWindow), keyboard state polling (GetAsyncKeyState)
# for OBSERVING the human player's input, and a hint overlay drawn on top of a window that never takes focus.
# It has no command that sends keys or clicks to any window.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -ReferencedAssemblies System.Drawing, System.Windows.Forms -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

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
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint flags);
  // Keeps one of the assistant's OWN windows (the floating chat) on top beside the game; never used on the game.
  public static bool PinTopmost(long hwnd, int x, int y, int w, int hh) {
    return SetWindowPos(new IntPtr(hwnd), new IntPtr(-1), x, y, w, hh, 0x0010 /* SWP_NOACTIVATE */);
  }
  public static string WorkArea() {
    var a = System.Windows.Forms.Screen.PrimaryScreen.WorkingArea;
    return "{\"x\":" + a.X + ",\"y\":" + a.Y + ",\"width\":" + a.Width + ",\"height\":" + a.Height + "}";
  }
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);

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

}

/// Hint overlay: a borderless, click-through, never-activated, topmost window drawn over the game window.
/// It runs its own UI thread; Show() only posts to it, so the bridge never blocks.
public class GaaOverlayForm : Form {
  const int WS_EX_TOPMOST = 0x8, WS_EX_TRANSPARENT = 0x20, WS_EX_TOOLWINDOW = 0x80, WS_EX_LAYERED = 0x80000, WS_EX_NOACTIVATE = 0x08000000;
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("gdi32.dll")] static extern IntPtr CreateRoundRectRgn(int l, int t, int r, int b, int w, int h);
  readonly Label label;
  readonly System.Windows.Forms.Timer timer;
  public GaaOverlayForm() {
    FormBorderStyle = FormBorderStyle.None; ShowInTaskbar = false; TopMost = true; StartPosition = FormStartPosition.Manual;
    BackColor = Color.FromArgb(255, 205, 0); Padding = new Padding(3); Opacity = 0.97; AutoScaleMode = AutoScaleMode.None;
    label = new Label { AutoSize = false, ForeColor = Color.White, BackColor = Color.FromArgb(52, 16, 92), Font = new Font("Segoe UI Emoji", 11f, FontStyle.Bold), TextAlign = ContentAlignment.MiddleCenter, Dock = DockStyle.Fill, UseMnemonic = false };
    // Yellow outline (form padding), then a red outline (inner panel), then the dark purple message.
    var red = new Panel { BackColor = Color.FromArgb(220, 30, 40), Padding = new Padding(2), Dock = DockStyle.Fill };
    red.Controls.Add(label);
    Controls.Add(red);
    timer = new System.Windows.Forms.Timer();
    timer.Tick += (s, e) => { timer.Stop(); Hide(); };
  }
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams { get { var cp = base.CreateParams; cp.ExStyle |= WS_EX_TOPMOST | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_LAYERED | WS_EX_NOACTIVATE; return cp; } }
  // Never take focus, even if clicked (clicks pass through anyway: WS_EX_TRANSPARENT).
  protected override void WndProc(ref Message m) { if (m.Msg == 0x21) { m.Result = (IntPtr)3; return; } base.WndProc(ref m); }
  public void Present(string text, int x, int y, int width, int ms) {
    if (!text.StartsWith("\U0001F4A1")) text = "\U0001F4A1  " + text;
    label.Text = text;
    int maxW = Math.Max(240, Math.Min(width - 40, 620));
    Size sz = TextRenderer.MeasureText(text, label.Font, new Size(maxW - 40, 400), TextFormatFlags.WordBreak);
    int w = Math.Min(maxW, sz.Width + 40), h = sz.Height + 20;
    SetBounds(x + Math.Max(0, (width - w) / 2), y + 14, w, h);
    Region = Region.FromHrgn(CreateRoundRectRgn(0, 0, w + 1, h + 1, 10, 10));
    if (!Visible) ShowWindow(Handle, 4); // SW_SHOWNOACTIVATE
    SetWindowPos(Handle, new IntPtr(-1), Left, Top, w, h, 0x0010 | 0x0040); // HWND_TOPMOST, SWP_NOACTIVATE | SWP_SHOWWINDOW
    timer.Stop(); timer.Interval = Math.Max(1000, ms); timer.Start();
  }
}

public static class GaaOverlay {
  static GaaOverlayForm form;
  static readonly ManualResetEvent ready = new ManualResetEvent(false);
  static void Ensure() {
    if (form != null) return;
    var t = new Thread(() => {
      form = new GaaOverlayForm();
      var h = form.Handle; // create the window on this thread
      ready.Set();
      Application.Run();
    });
    t.IsBackground = true;
    t.SetApartmentState(ApartmentState.STA);
    t.Start();
    ready.WaitOne(5000);
  }
  public static bool Show(string text, int x, int y, int width, int ms) {
    Ensure();
    if (form == null) return false;
    form.BeginInvoke((Action)(() => form.Present(text, x, y, width, ms)));
    return true;
  }
  public static bool Hide() {
    if (form == null) return true;
    form.BeginInvoke((Action)(() => form.Hide()));
    return true;
  }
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
      'keysDown'  { [GaaWin]::KeysDown([int[]]@($req.vks)) }
      'overlay'   { ConvertTo-JsonValue ([GaaOverlay]::Show([string]$req.text, [int]$req.x, [int]$req.y, [int]$req.width, [int]$req.ms)) }
      'overlayHide' { ConvertTo-JsonValue ([GaaOverlay]::Hide()) }
      'pin'       { ConvertTo-JsonValue ([GaaWin]::PinTopmost([long]$req.hwnd, [int]$req.x, [int]$req.y, [int]$req.w, [int]$req.h)) }
      'workArea'  { [GaaWin]::WorkArea() }
      'ping'      { '"pong"' }
      default     { throw "Unknown command $($req.cmd)" }
    }
    Send-Raw ('{"id":' + [int]$req.id + ',"ok":true,"result":' + $raw + '}')
  } catch {
    $id = if ($req) { $req.id } else { -1 }
    Send-Raw ('{"id":' + [int]$id + ',"ok":false,"error":' + ($_.Exception.Message | ConvertTo-Json -Compress) + '}')
  }
}
