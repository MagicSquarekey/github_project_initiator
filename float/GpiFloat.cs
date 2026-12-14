/**
 * 项目管理器 · Windows 悬浮球 / 悬浮条
 *
 * 四种形态，一套状态机：
 *   Ball    默认：小圆球，只显示内存占用；悬停浮出 CPU+内存；单击展开面板
 *   Panel   球展开后的面板：CPU/内存 + 项目列表 + 全部启停 + 模式选择
 *   Bar     常驻横条：同 Panel 内容，但失焦不收起
 *   Hidden  只剩托盘图标，热键/托盘可再唤出
 *
 * 面板右上角：— 收回球，✕ 退到托盘；右下角：球 / 条 / 隐 三选一，与球联动。
 *
 * 设计要点：
 *   - 只做 HTTP 客户端：状态与动作全部走管理器现有 /api（无鉴权，仅本机回环）
 *   - 零第三方依赖：系统自带 .NET Framework + csc 编译，产物约几十 KB
 *   - 可见时 3 秒轮询；球形态只取 /api/host，展开后才取 /api/projects
 *
 * 编译：float\build.cmd（或 npm run float:build）
 * 自检：GpiFloat.exe --selftest（读一次 API 后退出，便于无人值守验证）
 *
 * 注意：csc 4.0 只支持 C# 5，别用字符串插值、?.、表达式体成员等新语法。
 */

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Timer = System.Windows.Forms.Timer;

namespace GpiFloat
{
    // ============================================================
    // Win32
    // ============================================================
    internal static class Native
    {
        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        public static extern bool RegisterHotKey(IntPtr hWnd, int id, int fsModifiers, int vk);

        [DllImport("user32.dll")]
        public static extern bool UnregisterHotKey(IntPtr hWnd, int id);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("dwmapi.dll")]
        public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

        // ---- 分层窗口（球形态用 per-pixel alpha，圆外全透明，没有边框/锯齿）----
        [StructLayout(LayoutKind.Sequential)]
        public struct POINT { public int X; public int Y; public POINT(int x, int y) { X = x; Y = y; } }

        [StructLayout(LayoutKind.Sequential)]
        public struct SIZE { public int CX; public int CY; public SIZE(int x, int y) { CX = x; CY = y; } }

        [StructLayout(LayoutKind.Sequential, Pack = 1)]
        public struct BLENDFUNCTION
        {
            public byte BlendOp;
            public byte BlendFlags;
            public byte SourceConstantAlpha;
            public byte AlphaFormat;
        }

        [DllImport("user32.dll")]
        public static extern IntPtr GetDC(IntPtr hWnd);
        [DllImport("user32.dll")]
        public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
        [DllImport("user32.dll")]
        public static extern int GetWindowLong(IntPtr hWnd, int index);
        [DllImport("user32.dll")]
        public static extern int SetWindowLong(IntPtr hWnd, int index, int newValue);
        [DllImport("user32.dll")]
        public static extern bool UpdateLayeredWindow(
            IntPtr hwnd, IntPtr hdcDst, ref POINT pptDst, ref SIZE psize,
            IntPtr hdcSrc, ref POINT pptSrc, int crKey, ref BLENDFUNCTION pblend, int dwFlags);
        [DllImport("gdi32.dll")]
        public static extern IntPtr CreateCompatibleDC(IntPtr hdc);
        [DllImport("gdi32.dll")]
        public static extern IntPtr SelectObject(IntPtr hdc, IntPtr h);
        [DllImport("gdi32.dll")]
        public static extern bool DeleteObject(IntPtr hObject);
        [DllImport("gdi32.dll")]
        public static extern bool DeleteDC(IntPtr hdc);

        public const int GWL_EXSTYLE = -20;
        public const int WS_EX_LAYERED = 0x00080000;
        public const int ULW_ALPHA = 2;
        public const byte AC_SRC_ALPHA = 1;

        public const int MOD_ALT = 0x0001;
        public const int MOD_CONTROL = 0x0002;
        public const int MOD_SHIFT = 0x0004;
        public const int MOD_WIN = 0x0008;
        public const int WM_HOTKEY = 0x0312;
        public const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
        public const int DWMWCP_ROUND = 2;
        public const int DWMWA_BORDER_COLOR = 34;
        public const int DWMWA_COLOR_NONE = unchecked((int)0xFFFFFFFE);
        // 非客户区渲染策略：关掉后 DWM 不再给无边框窗口画投影
        public const int DWMWCP_DONOTROUND = 1;
        public const int DWMWA_NCRENDERING_POLICY = 2;
        public const int DWMNCRP_USEWINDOWSTYLE = 0;
        public const int DWMNCRP_DISABLED = 1;
    }

    // ============================================================
    // 数据模型
    // ============================================================
    internal sealed class ProjectInfo
    {
        public string Id;
        public string Name;
        public string Kind;
        public string RunningVia;
        public string LastError;
        public string Url;
        public bool Running;
        public bool Startable;
        public bool Self;
        public bool Degraded;
        public int Port;

        public string PortText
        {
            get { return Port > 0 ? Port.ToString() : ""; }
        }
    }

    internal sealed class ActionResult
    {
        public bool Ok;
        public string Message;
    }

    internal sealed class HealthInfo
    {
        public bool Ok;
        public string Version;
        public int UptimeSec;
    }

    /** 本机资源：球和面板顶部只用得到 CPU/内存 */
    internal sealed class HostStats
    {
        public bool Ok;
        public double CpuUsage;
        public double MemUsage;
        public long MemUsedBytes;
        public long MemTotalBytes;
    }

    internal enum UiMode
    {
        Ball,
        Panel,
        Bar,
        Hidden,
    }

    // ============================================================
    // API 客户端（同步方法，调用方放到线程池里跑）
    // ============================================================
    internal static class Api
    {
        public const string DefaultBase = "http://127.0.0.1:8780";

        private static readonly JavaScriptSerializer Ser = new JavaScriptSerializer();

        private static HttpWebRequest Request(string path, string method, int timeoutMs)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(DefaultBase + path);
            req.Method = method;
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            // 本机回环，显式绕开系统代理
            req.Proxy = null;
            req.KeepAlive = false;
            if (method == "POST") req.ContentLength = 0;
            return req;
        }

        private static string ReadText(HttpWebRequest req)
        {
            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            using (Stream stream = resp.GetResponseStream())
            using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
            {
                return reader.ReadToEnd();
            }
        }

        private static string ReadErrorBody(WebException err)
        {
            try
            {
                if (err.Response == null) return null;
                using (Stream stream = err.Response.GetResponseStream())
                using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
                {
                    return reader.ReadToEnd();
                }
            }
            catch
            {
                return null;
            }
        }

        private static string Str(Dictionary<string, object> d, string key)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return null;
            return Convert.ToString(v);
        }

        private static bool Bool(Dictionary<string, object> d, string key)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return false;
            try { return Convert.ToBoolean(v); }
            catch { return false; }
        }

        private static int Int(Dictionary<string, object> d, string key)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return 0;
            try { return Convert.ToInt32(v); }
            catch { return 0; }
        }

        private static double Dbl(Dictionary<string, object> d, string key)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return 0;
            try { return Convert.ToDouble(v); }
            catch { return 0; }
        }

        private static int ToInt(object v)
        {
            if (v == null) return 0;
            try { return Convert.ToInt32(v); }
            catch { return 0; }
        }

        /** 管理器健康检查；不可达返回 null（不抛异常） */
        public static HealthInfo Health()
        {
            try
            {
                string text = ReadText(Request("/api/health", "GET", 1500));
                Dictionary<string, object> d =
                    Ser.DeserializeObject(text) as Dictionary<string, object>;
                if (d == null) return null;
                HealthInfo h = new HealthInfo();
                h.Ok = Bool(d, "ok");
                h.Version = Str(d, "version");
                h.UptimeSec = Int(d, "uptimeSec");
                return h;
            }
            catch
            {
                return null;
            }
        }

        /** CPU/内存快照；失败返回 Ok=false（不抛异常，球形态要静默降级） */
        public static HostStats Host()
        {
            HostStats stats = new HostStats();
            try
            {
                string text = ReadText(Request("/api/host", "GET", 4000));
                Dictionary<string, object> d =
                    Ser.DeserializeObject(text) as Dictionary<string, object>;
                if (d == null) return stats;

                Dictionary<string, object> cpu = d.ContainsKey("cpu")
                    ? d["cpu"] as Dictionary<string, object>
                    : null;
                Dictionary<string, object> mem = d.ContainsKey("memory")
                    ? d["memory"] as Dictionary<string, object>
                    : null;

                stats.CpuUsage = cpu != null ? Dbl(cpu, "usage") : 0;
                stats.MemUsage = mem != null ? Dbl(mem, "usage") : 0;
                stats.MemUsedBytes = mem != null ? (long)Dbl(mem, "usedBytes") : 0;
                stats.MemTotalBytes = mem != null ? (long)Dbl(mem, "totalBytes") : 0;
                stats.Ok = true;
                return stats;
            }
            catch
            {
                return stats;
            }
        }

        /** 拉全量项目状态；失败抛异常（调用方决定怎么提示） */
        public static List<ProjectInfo> Projects()
        {
            string text = ReadText(Request("/api/projects", "GET", 8000));
            Dictionary<string, object> root =
                Ser.DeserializeObject(text) as Dictionary<string, object>;
            object[] items = root != null && root.ContainsKey("projects")
                ? root["projects"] as object[]
                : null;
            if (items == null) throw new InvalidDataException("响应里没有 projects 数组");

            List<ProjectInfo> list = new List<ProjectInfo>();
            foreach (object item in items)
            {
                Dictionary<string, object> d = item as Dictionary<string, object>;
                if (d == null) continue;
                ProjectInfo p = new ProjectInfo();
                p.Id = Str(d, "id");
                p.Name = Str(d, "name");
                p.Kind = Str(d, "kind");
                p.RunningVia = Str(d, "runningVia");
                p.LastError = Str(d, "lastError");
                p.Url = Str(d, "url");
                p.Running = Bool(d, "running");
                p.Startable = Bool(d, "startable");
                p.Self = Bool(d, "self");
                p.Degraded = Bool(d, "degraded");
                p.Port = Int(d, "port");
                if (p.Port == 0 && d.ContainsKey("ports"))
                {
                    object[] ports = d["ports"] as object[];
                    if (ports != null)
                    {
                        foreach (object raw in ports)
                        {
                            int n = ToInt(raw);
                            if (n > 0) { p.Port = n; break; }
                        }
                    }
                }
                if (!string.IsNullOrEmpty(p.Id)) list.Add(p);
            }
            return list;
        }

        /** 执行启停动作；HTTP 错误也尽量把 message 带回来 */
        public static ActionResult PostAction(string id, string action)
        {
            ActionResult result = new ActionResult();
            try
            {
                string text = ReadText(Request("/api/projects/" + id + "/" + action, "POST", 120000));
                Dictionary<string, object> d =
                    Ser.DeserializeObject(text) as Dictionary<string, object>;
                result.Ok = Bool(d, "ok");
                result.Message = Str(d, "message");
                if (string.IsNullOrEmpty(result.Message)) result.Message = result.Ok ? "已完成" : "操作失败";
                return result;
            }
            catch (WebException err)
            {
                result.Ok = false;
                string body = ReadErrorBody(err);
                string message = null;
                if (!string.IsNullOrEmpty(body))
                {
                    try
                    {
                        Dictionary<string, object> d =
                            Ser.DeserializeObject(body) as Dictionary<string, object>;
                        message = Str(d, "message");
                    }
                    catch
                    {
                        message = null;
                    }
                }
                result.Message = !string.IsNullOrEmpty(message)
                    ? message
                    : "请求失败：" + err.Message;
                return result;
            }
            catch (Exception err)
            {
                result.Ok = false;
                result.Message = "请求失败：" + err.Message;
                return result;
            }
        }
    }

    // ============================================================
    // 设置（位置 + 上次的形态）
    // ============================================================
    internal static class Settings
    {
        private static string Dir
        {
            get
            {
                return Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                    "gpi-float");
            }
        }

        private static string FilePath
        {
            get { return Path.Combine(Dir, "settings.json"); }
        }

        public sealed class Data
        {
            public Point BallPos = Point.Empty;
            public Point PanelPos = Point.Empty;
            public UiMode Mode = UiMode.Ball;
        }

        public static Data Load()
        {
            Data data = new Data();
            try
            {
                if (!File.Exists(FilePath)) return data;
                string text = File.ReadAllText(FilePath, Encoding.UTF8);
                JavaScriptSerializer ser = new JavaScriptSerializer();
                Dictionary<string, object> d = ser.DeserializeObject(text) as Dictionary<string, object>;
                if (d == null) return data;

                if (d.ContainsKey("ballX") && d.ContainsKey("ballY"))
                    data.BallPos = new Point(Convert.ToInt32(d["ballX"]), Convert.ToInt32(d["ballY"]));
                if (d.ContainsKey("panelX") && d.ContainsKey("panelY"))
                    data.PanelPos = new Point(Convert.ToInt32(d["panelX"]), Convert.ToInt32(d["panelY"]));

                string mode = d.ContainsKey("mode") ? Convert.ToString(d["mode"]) : null;
                if (mode == "ball") data.Mode = UiMode.Ball;
                else if (mode == "bar") data.Mode = UiMode.Bar;
                else if (mode == "hidden") data.Mode = UiMode.Hidden;
                else if (mode == "panel") data.Mode = UiMode.Panel;
                return data;
            }
            catch
            {
                return data;
            }
        }

        public static void Save(Data data)
        {
            try
            {
                Directory.CreateDirectory(Dir);
                Dictionary<string, object> d = new Dictionary<string, object>();
                d["ballX"] = data.BallPos.X;
                d["ballY"] = data.BallPos.Y;
                d["panelX"] = data.PanelPos.X;
                d["panelY"] = data.PanelPos.Y;
                d["mode"] = data.Mode == UiMode.Ball ? "ball"
                    : data.Mode == UiMode.Bar ? "bar"
                    : data.Mode == UiMode.Hidden ? "hidden"
                    : "panel";
                JavaScriptSerializer ser = new JavaScriptSerializer();
                File.WriteAllText(FilePath, ser.Serialize(d), Encoding.UTF8);
            }
            catch
            {
                // 位置存不下不影响使用
            }
        }

        public static void AppendLog(string line)
        {
            try
            {
                Directory.CreateDirectory(Dir);
                File.AppendAllText(
                    Path.Combine(Dir, "float.log"),
                    DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + line + Environment.NewLine,
                    Encoding.UTF8);
            }
            catch
            {
            }
        }
    }

    // ============================================================
    // 一行项目
    // ============================================================
    internal sealed class ProjectRow : Panel
    {
        private readonly Label _led;
        private readonly Label _name;
        private readonly Label _port;
        private readonly Button _primary;
        private readonly Button _restart;
        private readonly Label _readonly;
        private readonly FloatBar _owner;

        public ProjectInfo Info;

        public ProjectRow(FloatBar owner, int width, int scale)
        {
            _owner = owner;
            Width = width;
            Height = S(34, scale);
            BackColor = Color.Transparent;
            DoubleBuffered = true;

            _led = new Label();
            _led.Text = "●";
            _led.Font = new Font("Segoe UI", 8f);
            _led.AutoSize = false;
            _led.TextAlign = ContentAlignment.MiddleLeft;
            _led.SetBounds(S(2, scale), 0, S(14, scale), Height);

            _name = new Label();
            _name.AutoSize = false;
            _name.AutoEllipsis = true;
            _name.Font = new Font("Microsoft YaHei UI", 9f);
            _name.ForeColor = Color.FromArgb(230, 232, 238);
            _name.TextAlign = ContentAlignment.MiddleLeft;
            _name.SetBounds(S(18, scale), 0, width - S(234, scale), Height);

            _port = new Label();
            _port.AutoSize = false;
            _port.Font = new Font("Consolas", 8.5f);
            _port.ForeColor = Color.FromArgb(130, 138, 152);
            _port.TextAlign = ContentAlignment.MiddleRight;
            _port.SetBounds(width - S(208, scale), 0, S(90, scale), Height);

            _primary = FloatBar.SmallButton("启动", S(56, scale), S(24, scale), scale);
            _primary.SetBounds(width - S(114, scale), S(5, scale), S(56, scale), S(24, scale));
            _primary.Click += delegate { OnPrimary(); };

            _restart = FloatBar.SmallButton("重启", S(46, scale), S(24, scale), scale);
            _restart.SetBounds(width - S(54, scale), S(5, scale), S(46, scale), S(24, scale));
            _restart.Click += delegate { _owner.DoAction(Info, "restart"); };

            _readonly = new Label();
            _readonly.AutoSize = false;
            _readonly.Font = new Font("Microsoft YaHei UI", 8f);
            _readonly.ForeColor = Color.FromArgb(110, 118, 132);
            _readonly.TextAlign = ContentAlignment.MiddleRight;
            _readonly.SetBounds(width - S(120, scale), 0, S(112, scale), Height);
            _readonly.Text = "仅观察";

            Controls.Add(_led);
            Controls.Add(_name);
            Controls.Add(_port);
            Controls.Add(_primary);
            Controls.Add(_restart);
            Controls.Add(_readonly);

            // 行内空白/文字也能拖动整框（按钮保持点击语义）
            _owner.AttachDrag(this);
            _owner.AttachDrag(_led);
            _owner.AttachDrag(_name);
            _owner.AttachDrag(_port);
            _owner.AttachDrag(_readonly);
        }

        private static int S(int v, int scale)
        {
            return (int)Math.Round(v * scale / 100.0);
        }

        private void OnPrimary()
        {
            if (Info == null) return;
            // 部分运行（主服务在、伴随服务缺失）：点一次补齐缺失服务
            _owner.DoAction(Info, Info.Running ? "stop" : "start");
        }

        /** 按可用像素宽度截断，超出加省略号（Label 关不掉自动换行，只能自己截） */
        private string Fit(string text, int width)
        {
            if (string.IsNullOrEmpty(text)) return text;
            if (TextRenderer.MeasureText(text, _name.Font).Width <= width) return text;
            string s = text;
            while (s.Length > 1 && TextRenderer.MeasureText(s + "…", _name.Font).Width > width)
            {
                s = s.Substring(0, s.Length - 1);
            }
            return s + "…";
        }

        public void SetData(ProjectInfo info)
        {
            Info = info;
            _name.Text = Fit(info.Name, _name.Width - S(10, _owner.UiScale));
            _port.Text = info.PortText;

            bool showActions = info.Startable && !info.Self;
            _primary.Visible = showActions;
            _restart.Visible = showActions && info.Running;
            _readonly.Visible = !showActions;

            if (info.Degraded)
            {
                _primary.Text = "补齐";
                _led.ForeColor = Color.FromArgb(210, 153, 34);
            }
            else if (info.Running)
            {
                _primary.Text = "停止";
                _led.ForeColor = Color.FromArgb(63, 185, 80);
            }
            else
            {
                _primary.Text = "启动";
                _led.ForeColor = Color.FromArgb(74, 81, 96);
            }

            ToolTip tip = _owner.RowTooltip;
            tip.SetToolTip(this, info.LastError != null ? info.LastError : info.Name);
        }

        public void SetBusy(bool busy)
        {
            _primary.Enabled = !busy;
            _restart.Enabled = !busy;
            if (busy)
            {
                _primary.Text = "…";
            }
            else if (Info != null)
            {
                SetData(Info);
            }
        }
    }

    // ============================================================
    // 悬停气泡（球形态下显示 CPU + 内存）
    // ============================================================
    internal sealed class HoverTip : Form
    {
        private readonly Label _text;

        public HoverTip(int scale)
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            BackColor = Color.FromArgb(28, 32, 40);
            Width = S(176, scale);
            Height = S(36, scale);

            _text = new Label();
            _text.Dock = DockStyle.Fill;
            _text.TextAlign = ContentAlignment.MiddleCenter;
            _text.Font = new Font("Microsoft YaHei UI", 8.5f);
            _text.ForeColor = Color.FromArgb(220, 223, 230);
            _text.BackColor = Color.Transparent;
            Controls.Add(_text);
        }

        private static int S(int v, int scale)
        {
            return (int)Math.Round(v * scale / 100.0);
        }

        protected override bool ShowWithoutActivation
        {
            get { return true; }
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= 0x08000000; // WS_EX_NOACTIVATE
                return cp;
            }
        }

        public void SetText(string text)
        {
            _text.Text = text;
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            using (Pen pen = new Pen(Color.FromArgb(60, 66, 78)))
            {
                e.Graphics.DrawRectangle(pen, 0, 0, Width - 1, Height - 1);
            }
        }
    }

    // ============================================================
    // 主窗口
    // ============================================================
    internal sealed class FloatBar : Form
    {
        private const int HOTKEY_ID = 0xB001;
        private const int WM_HOTKEY = Native.WM_HOTKEY;

        // 逻辑尺寸（96dpi），实际按 DPI 缩放
        private const int BALL_SIZE = 64;
        private const int PANEL_WIDTH = 420;
        private const int HEADER_H = 40;
        private const int FOOTER_H = 44;
        private const int ROW_H = 34;
        private const int TOAST_H = 24;
        private const int OFFLINE_H = 34;
        private const int MAX_ROWS = 8;

        private readonly int _scale;

        // 面板部件（球形态下整体隐藏）
        private readonly Panel _body;
        private readonly Panel _header;
        private readonly Label _title;
        private readonly Label _stats;
        private readonly Button _collapse;
        private readonly Button _close;
        private readonly FlowLayoutPanel _rows;
        private readonly Panel _footer;
        private readonly Label _toast;
        private readonly Panel _offline;
        private readonly Label _offlineText;
        private readonly Button _startManager;
        private readonly Button _modeBall;
        private readonly Button _modeBar;
        private readonly Button _modeHidden;

        private readonly NotifyIcon _tray;
        private readonly ContextMenuStrip _menu;
        private readonly Timer _poll;
        private readonly Timer _toastTimer;
        private readonly HoverTip _tip;

        private readonly Dictionary<string, ProjectRow> _rowById = new Dictionary<string, ProjectRow>();
        private readonly ToolTip _tooltip = new ToolTip();

        private UiMode _mode = UiMode.Ball;
        private UiMode _lastShown = UiMode.Panel;
        private Point _ballPos = Point.Empty;
        private Point _panelPos = Point.Empty;
        private HostStats _host = new HostStats();
        private int _runningCount;
        private int _totalCount;
        private bool _busy;
        private bool _started;
        private bool _layered;
        private bool _projectsInFlight;
        private int _projectFailures;

        // 拖动/点击判定（球和面板标题栏共用）
        private bool _pressed;
        private bool _dragged;
        private Point _pressScreen;
        private Point _pressForm;

        public ToolTip RowTooltip
        {
            get { return _tooltip; }
        }

        public int UiScale
        {
            get { return _scale; }
        }

        public UiMode CurrentMode
        {
            get { return _mode; }
        }

        public FloatBar()
        {
            using (Graphics g = Graphics.FromHwnd(IntPtr.Zero))
            {
                _scale = (int)Math.Round(100.0 * g.DpiX / 96.0);
            }

            Text = "项目管理器";
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            BackColor = Color.FromArgb(28, 32, 40);
            DoubleBuffered = true;
            KeyPreview = true;
            Width = S(PANEL_WIDTH);

            _body = new Panel();
            _body.BackColor = Color.Transparent;

            // ---------------- 顶栏 ----------------
            _header = new Panel();
            _header.BackColor = Color.Transparent;
            _header.MouseDown += HeaderMouseDown;
            _header.MouseMove += HeaderMouseMove;
            _header.MouseUp += HeaderMouseUp;

            _title = new Label();
            _title.Text = "项目管理器";
            _title.Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Bold);
            _title.ForeColor = Color.FromArgb(230, 232, 238);
            _title.AutoSize = false;
            _title.TextAlign = ContentAlignment.MiddleLeft;
            _title.MouseDown += HeaderMouseDown;
            _title.MouseMove += HeaderMouseMove;
            _title.MouseUp += HeaderMouseUp;

            _stats = new Label();
            _stats.Font = new Font("Microsoft YaHei UI", 8.5f);
            _stats.ForeColor = Color.FromArgb(130, 138, 152);
            _stats.AutoSize = false;
            _stats.TextAlign = ContentAlignment.MiddleLeft;
            _stats.Text = "CPU – · 内存 –";

            _collapse = SmallButton("—", S(24), S(24), _scale);
            _collapse.Click += delegate { SetMode(UiMode.Ball); };

            _close = SmallButton("✕", S(24), S(24), _scale);
            _close.Click += delegate { SetMode(UiMode.Hidden); };

            _header.Controls.Add(_title);
            _header.Controls.Add(_stats);
            _header.Controls.Add(_collapse);
            _header.Controls.Add(_close);

            // ---------------- 离线提示 ----------------
            _offline = new Panel();
            _offline.Visible = false;
            _offline.BackColor = Color.FromArgb(52, 32, 34);

            _offlineText = new Label();
            _offlineText.Text = "管理器未运行（127.0.0.1:8780）";
            _offlineText.Font = new Font("Microsoft YaHei UI", 8.5f);
            _offlineText.ForeColor = Color.FromArgb(248, 81, 73);
            _offlineText.AutoSize = false;
            _offlineText.AutoEllipsis = true;
            _offlineText.TextAlign = ContentAlignment.MiddleLeft;

            _startManager = SmallButton("启动管理器", S(84), S(24), _scale);
            _startManager.Click += delegate { StartManager(); };

            _offline.Controls.Add(_offlineText);
            _offline.Controls.Add(_startManager);

            // ---------------- 项目行 ----------------
            _rows = new FlowLayoutPanel();
            _rows.FlowDirection = FlowDirection.TopDown;
            _rows.WrapContents = false;
            _rows.AutoScroll = true;
            _rows.BackColor = Color.Transparent;

            // ---------------- 提示条 ----------------
            _toast = new Label();
            _toast.Font = new Font("Microsoft YaHei UI", 8.5f);
            _toast.ForeColor = Color.FromArgb(130, 138, 152);
            _toast.AutoEllipsis = true;
            _toast.TextAlign = ContentAlignment.MiddleLeft;
            _toast.Padding = new Padding(S(12), 0, S(12), 0);
            _toast.Visible = false;

            // ---------------- 底栏 ----------------
            _footer = new Panel();
            _footer.BackColor = Color.Transparent;

            Button startAll = SmallButton("全部启动", S(84), S(28), _scale);
            startAll.Click += delegate { DoBulk("start"); };

            Button stopAll = SmallButton("全部停止", S(84), S(28), _scale);
            stopAll.Click += delegate { DoBulk("stop"); };

            Button open = SmallButton("打开看板", S(84), S(28), _scale);
            open.Click += delegate { OpenDashboard(); };

            _modeBall = ModeButton("球", _scale);
            _modeBall.Click += delegate { SetMode(UiMode.Ball); };
            _modeBar = ModeButton("条", _scale);
            _modeBar.Click += delegate { SetMode(UiMode.Bar); };
            _modeHidden = ModeButton("隐", _scale);
            _modeHidden.Click += delegate { SetMode(UiMode.Hidden); };

            _footer.Controls.Add(startAll);
            _footer.Controls.Add(stopAll);
            _footer.Controls.Add(open);
            _footer.Controls.Add(_modeBall);
            _footer.Controls.Add(_modeBar);
            _footer.Controls.Add(_modeHidden);

            _body.Controls.Add(_header);
            _body.Controls.Add(_offline);
            _body.Controls.Add(_rows);
            _body.Controls.Add(_toast);
            _body.Controls.Add(_footer);
            Controls.Add(_body);

            // 整框可拖：容器、标题、统计、行区、底栏、离线条、提示条
            AttachDrag(_body);
            AttachDrag(_header);
            AttachDrag(_title);
            AttachDrag(_stats);
            AttachDrag(_rows);
            AttachDrag(_footer);
            AttachDrag(_toast);
            AttachDrag(_offline);
            AttachDrag(_offlineText);

            // ---------------- 托盘 ----------------
            _menu = new ContextMenuStrip();
            _menu.Items.Add("显示面板", null, delegate { SetMode(UiMode.Panel); });
            _menu.Items.Add("悬浮球", null, delegate { SetMode(UiMode.Ball); });
            _menu.Items.Add("常驻横条", null, delegate { SetMode(UiMode.Bar); });
            _menu.Items.Add("隐藏到托盘", null, delegate { SetMode(UiMode.Hidden); });
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add("打开看板", null, delegate { OpenDashboard(); });
            _menu.Items.Add("退出", null, delegate { Close(); });

            _tray = new NotifyIcon();
            _tray.Icon = MakeTrayIcon();
            _tray.Text = "项目管理器（Ctrl+Alt+M）";
            _tray.Visible = true;
            _tray.ContextMenuStrip = _menu;
            _tray.MouseClick += delegate(object s, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left) HotkeyToggle();
            };

            // ---------------- 轮询 ----------------
            _poll = new Timer();
            _poll.Interval = 3000;
            _poll.Tick += delegate { OnTick(); };

            _toastTimer = new Timer();
            _toastTimer.Interval = 6000;
            _toastTimer.Tick += delegate
            {
                _toastTimer.Stop();
                HideToast();
            };

            _tip = new HoverTip(_scale);

            // 球形态的鼠标交互
            MouseDown += BallMouseDown;
            MouseMove += BallMouseMove;
            MouseUp += BallMouseUp;
            MouseEnter += BallMouseEnter;
            MouseLeave += BallMouseLeave;
            Paint += BallPaint;

            // ---------------- 载入设置 ----------------
            Settings.Data saved = Settings.Load();
            _ballPos = saved.BallPos;
            _panelPos = saved.PanelPos;
            _mode = saved.Mode;
            if (_mode == UiMode.Panel || _mode == UiMode.Bar) _lastShown = _mode;
            if (Program.ForceBall) _mode = UiMode.Ball;

            // 窗口平时不显示，但热键必须已注册——这里强制创建句柄，
            // 触发 OnHandleCreated 里的 RegisterHotKey。
            IntPtr forced = Handle;
            if (forced == IntPtr.Zero) Settings.AppendLog("创建窗口句柄失败，热键不可用");

            // 应用上次的形态（默认球）
            if (_mode == UiMode.Hidden)
            {
                _poll.Start();
            }
            else
            {
                SetMode(_mode);
            }
            _started = true;
        }

        private int S(int v)
        {
            return (int)Math.Round(v * _scale / 100.0);
        }

        public static Button SmallButton(string text, int width, int height, int scale)
        {
            Button b = new Button();
            b.Text = text;
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderSize = 0;
            b.BackColor = Color.FromArgb(38, 43, 53);
            b.ForeColor = Color.FromArgb(207, 211, 220);
            b.Font = new Font("Microsoft YaHei UI", 8.5f);
            b.Size = new Size(width, height);
            b.Cursor = Cursors.Hand;
            b.TabStop = false;
            return b;
        }

        private static Button ModeButton(string text, int scale)
        {
            Button b = SmallButton(text, S2(34, scale), S2(26, scale), scale);
            b.Font = new Font("Microsoft YaHei UI", 8f);
            b.Tag = text;
            return b;
        }

        private static int S2(int v, int scale)
        {
            return (int)Math.Round(v * scale / 100.0);
        }

        // ---------------- 形态切换 ----------------

        public void SetMode(UiMode mode)
        {
            if (mode == UiMode.Hidden)
            {
                SaveCurrentPosition();
                if (_mode == UiMode.Panel || _mode == UiMode.Bar) _lastShown = _mode;
                _mode = UiMode.Hidden;
                _tip.Hide();
                Hide();
                UpdateModeButtons();
                SaveSettings();
                return;
            }

            SaveCurrentPosition();
            UiMode prev = _mode;
            _mode = mode;
            if (mode != UiMode.Hidden) _lastShown = mode;

            if (mode == UiMode.Ball)
            {
                _body.Visible = false;
                _tip.Hide();
                // 先复位成正方再设位置：任何迟到的面板布局都不能改这个尺寸
                Size = new Size(S(BALL_SIZE), S(BALL_SIZE));
                if (_ballPos.IsEmpty || !IsOnScreen(_ballPos, Size)) _ballPos = DefaultBallPos();
                Location = _ballPos;
                EnterBallRendering();
            }
            else
            {
                ExitBallRendering();
                _body.Visible = true;
                LayoutPanel();
                int height = PanelHeight();
                Size = new Size(S(PANEL_WIDTH), height);
                // 从球展开：面板贴着球展开（按球所在象限对齐到球的角），
                // 不再跳到上次面板的位置；球本身的位置保持不变
                if (prev == UiMode.Ball) _panelPos = PanelPosFromBall(height);
                if (_panelPos.IsEmpty || !IsOnScreen(_panelPos, new Size(S(PANEL_WIDTH), height)))
                    _panelPos = DefaultPanelPos(height);
                Location = _panelPos;
                ApplyRoundRegion();
                RefreshProjects();
            }

            if (!Visible) Show();
            if (_started)
            {
                Activate();
                Native.SetForegroundWindow(Handle);
            }
            UpdateModeButtons();
            SaveSettings();
            RefreshHost();
            if (!_poll.Enabled) _poll.Start();
        }

        /** 面板变高/变矮后，保证整窗仍在工作区内（默认位置按 0 行算过高度） */
        private void EnsureOnScreen()
        {
            if (_mode == UiMode.Ball || !Visible) return;
            Rectangle area = Screen.FromControl(this).WorkingArea;
            int x = Location.X;
            int y = Location.Y;
            if (x + Width > area.Right) x = area.Right - Width;
            if (y + Height > area.Bottom) y = area.Bottom - Height;
            if (x < area.Left) x = area.Left;
            if (y < area.Top) y = area.Top;
            if (x != Location.X || y != Location.Y)
            {
                Location = new Point(x, y);
                _panelPos = Location;
            }
        }

        /** 保存的位置是否仍落在当前显示器范围内（换屏/改分辨率后可能失效） */
        private bool IsOnScreen(Point p, Size size)
        {
            Rectangle v = SystemInformation.VirtualScreen;
            Rectangle rect = new Rectangle(p, size);
            Rectangle hit = Rectangle.Intersect(v, rect);
            return hit.Width >= S(40) && hit.Height >= S(40);
        }

        /**
         * 从球的位置推导面板位置：球在屏幕右半边就把面板右边缘对齐球的右边缘，
         * 在下半边就把底边对齐球的底边，最后夹回工作区。
         * 效果是"球在原地展开成面板"，而不是跳到别处。
         */
        private Point PanelPosFromBall(int height)
        {
            // 必须按"球"的位置取屏幕：此时窗口已经被改成面板尺寸，
            // FromControl 会按跨屏后的中心判到另一块显示器上。
            Point ballCenter = new Point(
                _ballPos.X + S(BALL_SIZE) / 2,
                _ballPos.Y + S(BALL_SIZE) / 2);
            Rectangle area = Screen.FromPoint(ballCenter).WorkingArea;
            int w = S(PANEL_WIDTH);
            int x = _ballPos.X;
            int y = _ballPos.Y;

            if (_ballPos.X + S(BALL_SIZE) / 2 >= area.Left + area.Width / 2)
                x = _ballPos.X + S(BALL_SIZE) - w;
            if (_ballPos.Y + S(BALL_SIZE) / 2 >= area.Top + area.Height / 2)
                y = _ballPos.Y + S(BALL_SIZE) - height;

            if (x + w > area.Right) x = area.Right - w;
            if (y + height > area.Bottom) y = area.Bottom - height;
            if (x < area.Left) x = area.Left;
            if (y < area.Top) y = area.Top;
            return new Point(x, y);
        }

        /** 默认位置：球贴右下角，面板在球上方展开 */
        private Point DefaultBallPos()
        {
            Rectangle area = Screen.PrimaryScreen.WorkingArea;
            return new Point(
                area.Right - S(BALL_SIZE) - S(24),
                area.Bottom - S(BALL_SIZE) - S(80));
        }

        private Point DefaultPanelPos(int height)
        {
            Rectangle area = Screen.PrimaryScreen.WorkingArea;
            return new Point(
                area.Right - S(PANEL_WIDTH) - S(24),
                area.Bottom - height - S(80));
        }

        private void SaveCurrentPosition()
        {
            if (!Visible) return;
            if (_mode == UiMode.Ball) _ballPos = Location;
            else if (_mode == UiMode.Panel || _mode == UiMode.Bar) _panelPos = Location;
        }

        private void SaveSettings()
        {
            Settings.Data data = new Settings.Data();
            data.BallPos = _ballPos;
            data.PanelPos = _panelPos;
            data.Mode = _mode;
            Settings.Save(data);
        }

        private void UpdateModeButtons()
        {
            Button[] buttons = new Button[] { _modeBall, _modeBar, _modeHidden };
            foreach (Button b in buttons)
            {
                string tag = b.Tag as string;
                bool active =
                    (tag == "球" && _mode == UiMode.Ball) ||
                    (tag == "条" && (_mode == UiMode.Bar || _mode == UiMode.Panel)) ||
                    (tag == "隐" && _mode == UiMode.Hidden);
                b.BackColor = active ? Color.FromArgb(124, 108, 240) : Color.FromArgb(38, 43, 53);
                b.ForeColor = active ? Color.White : Color.FromArgb(207, 211, 220);
            }
        }

        private void ApplyCircleRegion()
        {
            using (GraphicsPath path = new GraphicsPath())
            {
                path.AddEllipse(0, 0, Width, Height);
                Region = new Region(path);
            }
        }

        private void ApplyRoundRegion()
        {
            int r = S(10);
            using (GraphicsPath path = RoundRect(new Rectangle(0, 0, Width, Height), r))
            {
                Region = new Region(path);
            }
            try
            {
                int pref = Native.DWMWCP_ROUND;
                Native.DwmSetWindowAttribute(Handle, Native.DWMWA_WINDOW_CORNER_PREFERENCE, ref pref, sizeof(int));
            }
            catch
            {
            }
        }

        private int PanelHeight()
        {
            int rows = Math.Min(_rowById.Count * S(ROW_H), S(ROW_H * MAX_ROWS));
            int height = S(HEADER_H) + rows + S(FOOTER_H);
            if (_offline.Visible) height += S(OFFLINE_H);
            if (_toast.Visible) height += S(TOAST_H);
            return height;
        }

        /** 面板内各块的显式布局（不依赖 Dock 顺序） */
        private void LayoutPanel()
        {
            int width = S(PANEL_WIDTH);
            int y = 0;

            _header.SetBounds(0, y, width, S(HEADER_H));
            _title.SetBounds(S(12), 0, S(96), S(HEADER_H));
            _stats.SetBounds(S(110), 0, width - S(110) - S(72), S(HEADER_H));
            _close.SetBounds(width - S(34), S(8), S(24), S(24));
            _collapse.SetBounds(width - S(62), S(8), S(24), S(24));
            y += S(HEADER_H);

            if (_offline.Visible)
            {
                _offline.SetBounds(0, y, width, S(OFFLINE_H));
                _offlineText.SetBounds(S(12), 0, width - S(104), S(OFFLINE_H));
                _startManager.SetBounds(width - S(96), S(5), S(84), S(24));
                y += S(OFFLINE_H);
            }

            int rowsHeight = Math.Min(_rowById.Count * S(ROW_H), S(ROW_H * MAX_ROWS));
            _rows.SetBounds(0, y, width, rowsHeight);
            y += rowsHeight;

            if (_toast.Visible)
            {
                _toast.SetBounds(0, y, width, S(TOAST_H));
                y += S(TOAST_H);
            }

            _footer.SetBounds(0, y, width, S(FOOTER_H));
            int fy = (S(FOOTER_H) - S(28)) / 2;
            _footer.Controls[0].SetBounds(S(10), fy, S(84), S(28));
            _footer.Controls[1].SetBounds(S(100), fy, S(84), S(28));
            _footer.Controls[2].SetBounds(S(190), fy, S(84), S(28));
            int modeW = S(34);
            int modeY = (S(FOOTER_H) - S(26)) / 2;
            int modeX = width - S(10) - (modeW * 3 + S(8));
            _modeBall.SetBounds(modeX, modeY, modeW, S(26));
            _modeBar.SetBounds(modeX + modeW + S(4), modeY, modeW, S(26));
            _modeHidden.SetBounds(modeX + (modeW + S(4)) * 2, modeY, modeW, S(26));

            int rowWidth = width - S(20);
            foreach (ProjectRow row in _rowById.Values) row.Width = rowWidth;

            // 容器必须跟着内容一起长，否则子控件会被默认 200x100 裁掉
            _body.SetBounds(0, 0, width, y + S(FOOTER_H));
        }

        // ---------------- 球的绘制与交互 ----------------

        private void BallPaint(object sender, PaintEventArgs e)
        {
            if (_mode != UiMode.Ball || _layered) return;
            DrawBall(e.Graphics);
        }

        /** 球的绘制：普通窗口与分层窗口共用 */
        private void DrawBall(Graphics g)
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
            Rectangle rect = new Rectangle(S(3), S(3), Width - S(6), Height - S(6));

            using (SolidBrush bg = new SolidBrush(Color.FromArgb(30, 34, 42)))
            {
                g.FillEllipse(bg, rect);
            }

            double usage = _host.Ok ? _host.MemUsage : 0;
            Color ring = !_host.Ok
                ? Color.FromArgb(248, 81, 73)
                : usage >= 0.9 ? Color.FromArgb(248, 81, 73)
                : usage >= 0.7 ? Color.FromArgb(210, 153, 34)
                : Color.FromArgb(63, 185, 80);

            using (Pen basePen = new Pen(Color.FromArgb(52, 58, 70), S(4)))
            {
                g.DrawEllipse(basePen, rect);
            }
            if (usage > 0.005)
            {
                using (Pen arc = new Pen(ring, S(4)))
                {
                    arc.StartCap = LineCap.Round;
                    arc.EndCap = LineCap.Round;
                    g.DrawArc(arc, rect, -90f, (float)(360.0 * Math.Min(1.0, usage)));
                }
            }
            else
            {
                using (Pen arc = new Pen(ring, S(4)))
                {
                    g.DrawEllipse(arc, rect);
                }
            }

            string text = _host.Ok ? Math.Round(_host.MemUsage * 100) + "%" : "–";
            using (Font font = new Font("Microsoft YaHei UI", 10.5f, FontStyle.Bold))
            using (StringFormat fmt = new StringFormat())
            {
                fmt.Alignment = StringAlignment.Center;
                fmt.LineAlignment = StringAlignment.Center;
                using (SolidBrush fg = new SolidBrush(Color.FromArgb(235, 237, 242)))
                {
                    g.DrawString(text, font, fg, new RectangleF(rect.X, rect.Y, rect.Width, rect.Height), fmt);
                }
            }
        }

        // ---------------- 分层窗口：球形态的 per-pixel alpha ----------------

        private void EnterBallRendering()
        {
            if (!_layered)
            {
                int ex = Native.GetWindowLong(Handle, Native.GWL_EXSTYLE);
                Native.SetWindowLong(Handle, Native.GWL_EXSTYLE, ex | Native.WS_EX_LAYERED);
                _layered = true;
            }
            // 关掉 DWM 的非客户区渲染，并把圆角偏好复位为 DONOTROUND：
            // 面板模式设置过 DWMWCP_ROUND，如果不复位，DWM 会按"圆角窗口"
            // 给球画一圈圆角投影，在浅色背景上就是一个明显的白框。
            try
            {
                int policy = Native.DWMNCRP_DISABLED;
                Native.DwmSetWindowAttribute(Handle, Native.DWMWA_NCRENDERING_POLICY, ref policy, sizeof(int));
                int corner = Native.DWMWCP_DONOTROUND;
                Native.DwmSetWindowAttribute(Handle, Native.DWMWA_WINDOW_CORNER_PREFERENCE, ref corner, sizeof(int));
            }
            catch
            {
            }
            Region = null; // 形状交给 alpha 通道，避免 1 位掩码的锯齿边
            RenderBallLayer();
        }

        private void ExitBallRendering()
        {
            if (!_layered) return;
            int ex = Native.GetWindowLong(Handle, Native.GWL_EXSTYLE);
            Native.SetWindowLong(Handle, Native.GWL_EXSTYLE, ex & ~Native.WS_EX_LAYERED);
            _layered = false;
            try
            {
                int policy = Native.DWMNCRP_USEWINDOWSTYLE;
                Native.DwmSetWindowAttribute(Handle, Native.DWMWA_NCRENDERING_POLICY, ref policy, sizeof(int));
            }
            catch
            {
            }
            Invalidate();
        }

        /** 把球画到 32bpp 位图，再用 UpdateLayeredWindow 推上去（圆外 alpha=0） */
        private void RenderBallLayer()
        {
            if (!_layered || Width <= 0 || Height <= 0) return;

            using (Bitmap bmp = new Bitmap(Width, Height, PixelFormat.Format32bppArgb))
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.Clear(Color.Transparent);
                DrawBall(g);

                IntPtr screenDc = Native.GetDC(IntPtr.Zero);
                IntPtr memDc = Native.CreateCompatibleDC(screenDc);
                IntPtr hBitmap = bmp.GetHbitmap(Color.FromArgb(0));
                IntPtr oldBitmap = Native.SelectObject(memDc, hBitmap);
                try
                {
                    Native.SIZE size = new Native.SIZE(bmp.Width, bmp.Height);
                    Native.POINT src = new Native.POINT(0, 0);
                    Native.POINT dst = new Native.POINT(Left, Top);
                    Native.BLENDFUNCTION blend = new Native.BLENDFUNCTION();
                    blend.BlendOp = 0;
                    blend.BlendFlags = 0;
                    blend.SourceConstantAlpha = 255;
                    blend.AlphaFormat = Native.AC_SRC_ALPHA;
                    Native.UpdateLayeredWindow(
                        Handle, screenDc, ref dst, ref size, memDc, ref src, 0, ref blend, Native.ULW_ALPHA);
                }
                finally
                {
                    Native.SelectObject(memDc, oldBitmap);
                    Native.DeleteObject(hBitmap);
                    Native.DeleteDC(memDc);
                    Native.ReleaseDC(IntPtr.Zero, screenDc);
                }
            }
        }

        private void BallMouseDown(object sender, MouseEventArgs e)
        {
            if (_mode != UiMode.Ball || e.Button != MouseButtons.Left) return;
            _pressed = true;
            _dragged = false;
            _pressScreen = Cursor.Position;
            _pressForm = Location;
        }

        private void BallMouseMove(object sender, MouseEventArgs e)
        {
            if (!_pressed || _mode != UiMode.Ball) return;
            Point now = Cursor.Position;
            if (!_dragged &&
                (Math.Abs(now.X - _pressScreen.X) > 4 || Math.Abs(now.Y - _pressScreen.Y) > 4))
            {
                _dragged = true;
                _tip.Hide();
            }
            if (_dragged)
            {
                Location = new Point(
                    _pressForm.X + (now.X - _pressScreen.X),
                    _pressForm.Y + (now.Y - _pressScreen.Y));
            }
        }

        private void BallMouseUp(object sender, MouseEventArgs e)
        {
            if (!_pressed) return;
            _pressed = false;
            if (_mode != UiMode.Ball) return;
            if (_dragged)
            {
                _ballPos = Location;
                _panelPos = Location;
                SaveSettings();
                return;
            }
            SetMode(UiMode.Panel);
        }

        private void BallMouseEnter(object sender, EventArgs e)
        {
            if (_mode != UiMode.Ball) return;
            ShowTip();
        }

        private void BallMouseLeave(object sender, EventArgs e)
        {
            _tip.Hide();
        }

        private void ShowTip()
        {
            _tip.SetText(_host.Ok
                ? "CPU " + Math.Round(_host.CpuUsage * 100) + "% · 内存 " + Math.Round(_host.MemUsage * 100) + "%"
                : "管理器未运行");

            Rectangle area = Screen.FromControl(this).WorkingArea;
            int x = Right + S(8);
            int y = Top + (Height - _tip.Height) / 2;
            if (x + _tip.Width > area.Right) x = Left - _tip.Width - S(8);
            if (y < area.Top) y = area.Top;
            if (y + _tip.Height > area.Bottom) y = area.Bottom - _tip.Height;
            _tip.Location = new Point(x, y);
            _tip.Show();
        }

        // ---------------- 窗口事件 ----------------

        /** 尺寸变化后必须重算 Region：否则圆角/圆形裁剪仍按旧尺寸，下半截会被裁掉 */
        protected override void OnSizeChanged(EventArgs e)
        {
            base.OnSizeChanged(e);
            if (Width <= 0 || Height <= 0) return;
            if (_mode == UiMode.Ball)
            {
                if (_layered) RenderBallLayer();
                else ApplyCircleRegion();
            }
            else
            {
                ApplyRoundRegion();
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);

            // 关掉 DWM 的窗口描边：球是圆形 Region，方形边框会在四角露出来
            try
            {
                int none = Native.DWMWA_COLOR_NONE;
                Native.DwmSetWindowAttribute(Handle, Native.DWMWA_BORDER_COLOR, ref none, sizeof(int));
            }
            catch
            {
            }

            if (!Native.RegisterHotKey(Handle, HOTKEY_ID, Native.MOD_CONTROL | Native.MOD_ALT, (int)Keys.M))
            {
                Settings.AppendLog("注册热键 Ctrl+Alt+M 失败（可能被其他程序占用）");
            }
        }

        protected override void OnHandleDestroyed(EventArgs e)
        {
            Native.UnregisterHotKey(Handle, HOTKEY_ID);
            base.OnHandleDestroyed(e);
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_HOTKEY && m.WParam.ToInt32() == HOTKEY_ID)
            {
                HotkeyToggle();
                return;
            }
            base.WndProc(ref m);
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Escape)
            {
                if (_mode == UiMode.Panel || _mode == UiMode.Bar) SetMode(UiMode.Ball);
                e.Handled = true;
                return;
            }
            base.OnKeyDown(e);
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            if (!_poll.Enabled) _poll.Start();
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            _poll.Stop();
            _tip.Dispose();
            _tray.Visible = false;
            _tray.Dispose();
            SaveSettings();
            base.OnFormClosed(e);
        }

        /** 热键/托盘左键：Hidden → 上次形态；Ball → Panel；Panel/Bar → Ball */
        private void HotkeyToggle()
        {
            if (_mode == UiMode.Hidden) SetMode(_lastShown == UiMode.Bar ? UiMode.Bar : UiMode.Panel);
            else if (_mode == UiMode.Ball) SetMode(UiMode.Panel);
            else SetMode(UiMode.Ball);
        }

        /** 把"拖动窗口"挂到任意控件上（按钮除外），实现整框可拖 */
        public void AttachDrag(Control c)
        {
            c.MouseDown += HeaderMouseDown;
            c.MouseMove += HeaderMouseMove;
            c.MouseUp += HeaderMouseUp;
        }

        private void HeaderMouseDown(object sender, MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left) return;
            _pressed = true;
            _dragged = false;
            _pressScreen = Cursor.Position;
            _pressForm = Location;
        }

        private void HeaderMouseMove(object sender, MouseEventArgs e)
        {
            if (!_pressed) return;
            Point now = Cursor.Position;
            if (!_dragged &&
                (Math.Abs(now.X - _pressScreen.X) > 4 || Math.Abs(now.Y - _pressScreen.Y) > 4))
            {
                _dragged = true;
            }
            if (_dragged)
            {
                Location = new Point(
                    _pressForm.X + (now.X - _pressScreen.X),
                    _pressForm.Y + (now.Y - _pressScreen.Y));
            }
        }

        private void HeaderMouseUp(object sender, MouseEventArgs e)
        {
            if (!_pressed) return;
            _pressed = false;
            if (_dragged)
            {
                // 面板拖到哪，收回球时就回到哪：两者共用一个锚点
                _panelPos = Location;
                _ballPos = Location;
                SaveSettings();
            }
            _dragged = false;
        }

        // ---------------- 轮询 ----------------

        private void OnTick()
        {
            if (!Visible || _mode == UiMode.Hidden) return;
            RefreshHost();
            if (_mode != UiMode.Ball) RefreshProjects();
        }

        public void RefreshHost()
        {
            RunBackground(
                delegate { return Api.Host(); },
                delegate(object result, Exception error)
                {
                    HostStats stats = result as HostStats;
                    _host = (error == null && stats != null) ? stats : new HostStats();
                    UpdateStatsLabel();
                    if (_mode == UiMode.Ball)
                    {
                        if (_layered) RenderBallLayer();
                        else Invalidate();
                        if (_tip.Visible) ShowTip();
                    }
                });
        }

        private void UpdateStatsLabel()
        {
            string head = _totalCount > 0 ? _runningCount + "/" + _totalCount + " · " : "";
            _stats.Text = head + (_host.Ok
                ? "CPU " + Math.Round(_host.CpuUsage * 100) + "% · 内存 " + Math.Round(_host.MemUsage * 100) + "%"
                : "CPU – · 内存 –");
        }

        public void RefreshProjects()
        {
            // 同一时间只允许一个在途请求，避免管理器忙时自己把队列堆满
            if (_projectsInFlight) return;
            _projectsInFlight = true;

            RunBackground(
                delegate { return Api.Projects(); },
                delegate(object result, Exception error)
                {
                    _projectsInFlight = false;

                    if (error != null)
                    {
                        _projectFailures++;
                        // 一次超时很常见（机器满载、管理器刚重启），先保留旧数据；
                        // 连续两次才提示，连续三次才清空列表。
                        if (_projectFailures >= 2) SetOffline(true);
                        return;
                    }

                    _projectFailures = 0;
                    SetOffline(false);
                    RenderRows(result as List<ProjectInfo>);
                });
        }

        private void RunBackground(Func<object> work, Action<object, Exception> done)
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                object value = null;
                Exception error = null;
                try { value = work(); }
                catch (Exception err) { error = err; }
                try
                {
                    BeginInvoke(new Action(delegate
                    {
                        if (IsDisposed) return;
                        done(value, error);
                    }));
                }
                catch
                {
                    // 窗口已关闭
                }
            });
        }

        private void SetOffline(bool offline)
        {
            _offline.Visible = offline;
            if (_mode == UiMode.Ball) return;

            // 只有确认连续失败（>=3 次）才清空项目行，避免一次超时把列表抹掉
            if (offline && _projectFailures >= 3 && _rowById.Count > 0)
            {
                _rows.Controls.Clear();
                _rowById.Clear();
                _runningCount = 0;
                _totalCount = 0;
                UpdateStatsLabel();
            }
            LayoutPanel();
            int height = PanelHeight();
            if (Height != height) Height = height;
            EnsureOnScreen();
        }

        private void RenderRows(List<ProjectInfo> projects)
        {
            if (projects == null) return;

            int running = 0;
            int total = 0;
            foreach (ProjectInfo p in projects)
            {
                if (p.Self) continue;
                total++;
                if (p.Running) running++;
            }
            _runningCount = running;
            _totalCount = total;
            UpdateStatsLabel();

            int rowWidth = ClientSize.Width - S(20);
            List<string> seen = new List<string>();

            foreach (ProjectInfo p in projects)
            {
                if (p.Self) continue;
                seen.Add(p.Id);

                ProjectRow row;
                if (!_rowById.TryGetValue(p.Id, out row))
                {
                    row = new ProjectRow(this, rowWidth, _scale);
                    row.Margin = Padding.Empty;
                    _rowById[p.Id] = row;
                    _rows.Controls.Add(row);
                }
                row.Width = rowWidth;
                row.SetData(p);
            }

            List<string> gone = new List<string>();
            foreach (KeyValuePair<string, ProjectRow> pair in _rowById)
            {
                if (!seen.Contains(pair.Key)) gone.Add(pair.Key);
            }
            foreach (string id in gone)
            {
                ProjectRow row = _rowById[id];
                _rows.Controls.Remove(row);
                row.Dispose();
                _rowById.Remove(id);
            }

            if (_mode != UiMode.Ball)
            {
                LayoutPanel();
                int height = PanelHeight();
                if (Height != height) Height = height;
                EnsureOnScreen();
            }
        }

        // ---------------- 动作 ----------------

        public void DoAction(ProjectInfo info, string action)
        {
            if (info == null || _busy) return;
            _busy = true;
            ProjectRow row;
            if (_rowById.TryGetValue(info.Id, out row)) row.SetBusy(true);
            ShowToast(action == "stop" ? "正在停止 " + info.Name + "…" : "正在操作 " + info.Name + "…", false);

            RunBackground(
                delegate { return Api.PostAction(info.Id, action); },
                delegate(object result, Exception error)
                {
                    _busy = false;
                    if (_rowById.TryGetValue(info.Id, out row)) row.SetBusy(false);

                    ActionResult res = result as ActionResult;
                    if (error != null || res == null)
                    {
                        ShowToast("操作失败：" + (error != null ? error.Message : "未知错误"), true);
                    }
                    else
                    {
                        ShowToast(res.Message, !res.Ok);
                    }
                    RefreshProjects();
                });
        }

        private void DoBulk(string action)
        {
            if (_busy) return;
            List<ProjectInfo> targets = new List<ProjectInfo>();
            foreach (ProjectRow row in _rowById.Values)
            {
                ProjectInfo p = row.Info;
                if (p == null || !p.Startable) continue;
                if (action == "start" && !p.Running) targets.Add(p);
                if (action == "stop" && p.Running) targets.Add(p);
            }
            if (targets.Count == 0)
            {
                ShowToast(action == "start" ? "没有需要启动的项目" : "没有正在运行的项目", false);
                return;
            }

            _busy = true;
            ShowToast("正在" + (action == "start" ? "启动 " : "停止 ") + targets.Count + " 个项目…", false);
            RunBackground(
                delegate
                {
                    List<string> failures = new List<string>();
                    foreach (ProjectInfo p in targets)
                    {
                        ActionResult r = Api.PostAction(p.Id, action);
                        if (!r.Ok) failures.Add(p.Name);
                    }
                    return failures;
                },
                delegate(object result, Exception error)
                {
                    _busy = false;
                    List<string> failures = result as List<string>;
                    if (error != null)
                    {
                        ShowToast("批量操作失败：" + error.Message, true);
                    }
                    else if (failures != null && failures.Count > 0)
                    {
                        ShowToast("部分失败：" + string.Join("、", failures.ToArray()), true);
                    }
                    else
                    {
                        ShowToast("已完成", false);
                    }
                    RefreshProjects();
                });
        }

        private void StartManager()
        {
            string root = FindRepoRoot();
            if (root == null)
            {
                ShowToast("找不到管理器目录（src/index.js）", true);
                return;
            }
            string vbs = Path.Combine(root, Path.Combine("scripts", "start-manager-hidden.vbs"));
            try
            {
                if (File.Exists(vbs))
                {
                    Process.Start(new ProcessStartInfo("wscript.exe", "\"" + vbs + "\"") { UseShellExecute = false });
                }
                else
                {
                    Process.Start(new ProcessStartInfo("node", "src/index.js")
                    {
                        WorkingDirectory = root,
                        UseShellExecute = false,
                        CreateNoWindow = true,
                    });
                }
                ShowToast("已请求启动管理器，稍候…", false);
                Timer retry = new Timer();
                retry.Interval = 4000;
                retry.Tick += delegate
                {
                    retry.Stop();
                    retry.Dispose();
                    RefreshProjects();
                };
                retry.Start();
            }
            catch (Exception err)
            {
                ShowToast("启动失败：" + err.Message, true);
            }
        }

        private static string FindRepoRoot()
        {
            if (!string.IsNullOrEmpty(Program.RepoRoot))
            {
                string given = Program.RepoRoot;
                if (File.Exists(Path.Combine(given, Path.Combine("src", "index.js")))) return given;
            }
            string dir = AppDomain.CurrentDomain.BaseDirectory;
            for (int i = 0; i < 5 && !string.IsNullOrEmpty(dir); i++)
            {
                if (File.Exists(Path.Combine(dir, Path.Combine("src", "index.js")))) return dir;
                DirectoryInfo parent = Directory.GetParent(dir);
                dir = parent == null ? null : parent.FullName;
            }
            return null;
        }

        private void OpenDashboard()
        {
            try
            {
                Process.Start(new ProcessStartInfo(Api.DefaultBase + "/") { UseShellExecute = true });
            }
            catch (Exception err)
            {
                ShowToast("打开看板失败：" + err.Message, true);
            }
        }

        // ---------------- 提示条 ----------------

        private void ShowToast(string text, bool error)
        {
            if (string.IsNullOrEmpty(text)) return;
            _toast.Text = text.Replace("\r", " ").Replace("\n", " ");
            _toast.ForeColor = error ? Color.FromArgb(248, 81, 73) : Color.FromArgb(139, 148, 158);
            _toast.Visible = true;
            _toastTimer.Stop();
            _toastTimer.Start();
            Settings.AppendLog((error ? "ERR " : "OK  ") + text);
            if (_mode != UiMode.Ball)
            {
                LayoutPanel();
                int height = PanelHeight();
                if (Height != height) Height = height;
                EnsureOnScreen();
            }
        }

        private void HideToast()
        {
            _toast.Visible = false;
            if (_mode != UiMode.Ball)
            {
                LayoutPanel();
                int height = PanelHeight();
                if (Height != height) Height = height;
                EnsureOnScreen();
            }
        }

        // ---------------- 图标 ----------------

        private static Icon MakeTrayIcon()
        {
            Bitmap bmp = new Bitmap(32, 32);
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);
                using (GraphicsPath path = RoundRect(new Rectangle(2, 2, 28, 28), 7))
                using (SolidBrush brush = new SolidBrush(Color.FromArgb(124, 108, 240)))
                {
                    g.FillPath(brush, path);
                }
                using (Font font = new Font("Segoe UI", 15f, FontStyle.Bold, GraphicsUnit.Pixel))
                using (SolidBrush white = new SolidBrush(Color.White))
                {
                    StringFormat fmt = new StringFormat();
                    fmt.Alignment = StringAlignment.Center;
                    fmt.LineAlignment = StringAlignment.Center;
                    g.DrawString("P", font, white, new RectangleF(0, 0, 32, 32), fmt);
                }
            }
            IntPtr handle = bmp.GetHicon();
            return Icon.FromHandle(handle);
        }

        private static GraphicsPath RoundRect(Rectangle rect, int radius)
        {
            GraphicsPath path = new GraphicsPath();
            int d = radius * 2;
            path.AddArc(rect.X, rect.Y, d, d, 180, 90);
            path.AddArc(rect.Right - d, rect.Y, d, d, 270, 90);
            path.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0, 90);
            path.AddArc(rect.X, rect.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }
    }

    // ============================================================
    // 自检模式：不显示窗口，读一次 API 后退出
    // ============================================================
    internal static class SelfTest
    {
        public static int Run()
        {
            StringBuilder sb = new StringBuilder();
            string outFile = Path.Combine(Path.GetTempPath(), "gpi-float-selftest.txt");

            HealthInfo health = Api.Health();
            if (health == null)
            {
                sb.AppendLine("FAIL manager unreachable at " + Api.DefaultBase);
                File.WriteAllText(outFile, sb.ToString(), Encoding.UTF8);
                return 1;
            }
            sb.AppendLine("health ok=" + health.Ok + " version=" + health.Version);

            HostStats host = Api.Host();
            sb.AppendLine(
                "host ok=" + host.Ok
                + " cpu=" + Math.Round(host.CpuUsage * 100) + "%"
                + " mem=" + Math.Round(host.MemUsage * 100) + "%");

            List<ProjectInfo> projects = Api.Projects();
            int running = 0;
            foreach (ProjectInfo p in projects)
            {
                if (p.Self) continue;
                if (p.Running) running++;
                sb.AppendLine(
                    "row " + p.Id + " | " + p.Name + " | port=" + p.Port
                    + " | running=" + p.Running + " | startable=" + p.Startable
                    + " | degraded=" + p.Degraded);
            }
            sb.AppendLine("projects=" + projects.Count + " running=" + running);
            File.WriteAllText(outFile, sb.ToString(), Encoding.UTF8);
            return 0;
        }

        /** 走与按钮相同的 Api.PostAction，把结果写文件后退出（无人值守验证用） */
        public static int RunAction(string id, string action)
        {
            ActionResult res = Api.PostAction(id, action);
            string outFile = Path.Combine(Path.GetTempPath(), "gpi-float-action.txt");
            File.WriteAllText(
                outFile,
                "id=" + id + " action=" + action + " ok=" + res.Ok + " message=" + res.Message,
                Encoding.UTF8);
            return res.Ok ? 0 : 1;
        }
    }

    internal static class Program
    {
        /** --show：启动后直接展开面板（默认是球） */
        public static bool ShowAtStart;

        /** --ball：强制以球形态启动，忽略上次保存的形态（开机自启用） */
        public static bool ForceBall;

        /** --root <path>：管理器仓库路径（自启副本不在仓库里时用） */
        public static string RepoRoot;

        /** --pin：禁用"面板失焦自动收回球"（截图/调试用） */
        public static bool Pin;

        [STAThread]
        private static void Main(string[] args)
        {
            if (args != null && args.Length > 0 && args[0] == "--selftest")
            {
                Environment.ExitCode = SelfTest.Run();
                return;
            }

            if (args != null)
            {
                for (int i = 0; i < args.Length; i++)
                {
                    if (args[i] == "--show") Program.ShowAtStart = true;
                    if (args[i] == "--pin") Program.Pin = true;
                    if (args[i] == "--ball") Program.ForceBall = true;
                    if (args[i] == "--root" && i + 1 < args.Length) Program.RepoRoot = args[i + 1];
                    if (args[i] == "--action" && i + 2 < args.Length)
                    {
                        Environment.ExitCode = SelfTest.RunAction(args[i + 1], args[i + 2]);
                        return;
                    }
                }
            }

            bool created;
            using (Mutex mutex = new Mutex(true, "GpiFloatBar-7c6cf0", out created))
            {
                if (!created)
                {
                    // 已有实例：热键仍然有效，直接退出
                    return;
                }
                Native.SetProcessDPIAware();
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);

                FloatBar bar = new FloatBar();
                if (Program.ShowAtStart && bar.CurrentMode != UiMode.Panel)
                {
                    bar.SetMode(UiMode.Panel);
                }
                Application.Run(bar);
            }
        }
    }
}
