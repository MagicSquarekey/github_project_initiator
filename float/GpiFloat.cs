/**
 * 项目管理器 · Windows 悬浮条
 *
 * 目的：不必打开看板页面，按一个热键就能看到所有项目的状态并一键启停。
 *
 * 设计要点：
 *   - 无边框、置顶、不进任务栏；平时完全隐藏，Ctrl+Alt+M 呼出，失焦/Esc 收起
 *   - 托盘图标常驻（左键显隐、右键菜单），保证热键之前也有入口
 *   - 只做 HTTP 客户端：状态与动作全部走管理器现有 /api（无鉴权，仅本机回环）
 *   - 零第三方依赖：系统自带的 .NET Framework + csc 编译，产物约几十 KB
 *
 * 编译：float\build.cmd（或 npm run float:build）
 * 自检：GpiFloat.exe --selftest（读一次 API，打印结果后退出，便于无人值守验证）
 *
 * 注意：csc 4.0 只支持 C# 5，别用字符串插值、?.、表达式体成员等新语法。
 */

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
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

        public const int MOD_ALT = 0x0001;
        public const int MOD_CONTROL = 0x0002;
        public const int MOD_SHIFT = 0x0004;
        public const int MOD_WIN = 0x0008;
        public const int WM_HOTKEY = 0x0312;
        public const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
        public const int DWMWCP_ROUND = 2;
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

        /** 看板行上显示的端口文本：主端口优先，没有就空着 */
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
            // 本机回环，显式绕开系统代理（Node 侧踩过同样的坑）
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

        /** 拉全量项目状态；失败抛异常（调用方决定怎么提示） */
        public static List<ProjectInfo> Projects()
        {
            string text = ReadText(Request("/api/projects", "GET", 2500));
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
    // 设置（只存窗口位置）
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

        public static Point LoadPosition()
        {
            try
            {
                if (!File.Exists(FilePath)) return Point.Empty;
                string text = File.ReadAllText(FilePath, Encoding.UTF8);
                JavaScriptSerializer ser = new JavaScriptSerializer();
                Dictionary<string, object> d = ser.DeserializeObject(text) as Dictionary<string, object>;
                if (d == null || !d.ContainsKey("x") || !d.ContainsKey("y")) return Point.Empty;
                return new Point(Convert.ToInt32(d["x"]), Convert.ToInt32(d["y"]));
            }
            catch
            {
                return Point.Empty;
            }
        }

        public static void SavePosition(Point p)
        {
            try
            {
                Directory.CreateDirectory(Dir);
                Dictionary<string, object> d = new Dictionary<string, object>();
                d["x"] = p.X;
                d["y"] = p.Y;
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
            _name.SetBounds(S(18, scale), 0, S(148, scale), Height);

            _port = new Label();
            _port.AutoSize = false;
            _port.Font = new Font("Consolas", 8.5f);
            _port.ForeColor = Color.FromArgb(130, 138, 152);
            _port.TextAlign = ContentAlignment.MiddleRight;
            _port.SetBounds(S(168, scale), 0, S(94, scale), Height);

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
            _name.Text = Fit(info.Name, _name.Width - S(2, _owner.UiScale));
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

            // 失败原因挂在名称上，鼠标悬停可看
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
    // 主窗口
    // ============================================================
    internal sealed class FloatBar : Form
    {
        private const int HOTKEY_ID = 0xB001;
        private const int WM_HOTKEY = Native.WM_HOTKEY;

        private readonly int _scale;
        private readonly Panel _header;
        private readonly Label _title;
        private readonly Label _status;
        private readonly FlowLayoutPanel _rows;
        private readonly Panel _footer;
        private readonly Label _toast;
        private readonly Panel _offline;
        private readonly Button _startManager;
        private readonly NotifyIcon _tray;
        private readonly ContextMenuStrip _menu;
        private readonly Timer _poll;
        private readonly Timer _toastTimer;
        private readonly Dictionary<string, ProjectRow> _rowById = new Dictionary<string, ProjectRow>();
        private readonly ToolTip _tooltip = new ToolTip();

        private Point _lastPos = Point.Empty;
        private bool _dragging;
        private Point _dragOrigin;
        private bool _busy;
        private int _shownAt;

        public ToolTip RowTooltip
        {
            get { return _tooltip; }
        }

        public int UiScale
        {
            get { return _scale; }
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
            Width = S(392);

            // 顶栏：标题 + 状态（可拖动）
            _header = new Panel();
            _header.Height = S(36);
            _header.BackColor = Color.Transparent;
            _header.MouseDown += HeaderMouseDown;
            _header.MouseMove += HeaderMouseMove;
            _header.MouseUp += delegate { _dragging = false; };

            _title = new Label();
            _title.Text = "项目管理器";
            _title.Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Bold);
            _title.ForeColor = Color.FromArgb(230, 232, 238);
            _title.AutoSize = false;
            _title.SetBounds(S(12), 0, S(120), S(36));
            _title.TextAlign = ContentAlignment.MiddleLeft;
            _title.MouseDown += HeaderMouseDown;
            _title.MouseMove += HeaderMouseMove;
            _title.MouseUp += delegate { _dragging = false; };

            _status = new Label();
            _status.Font = new Font("Microsoft YaHei UI", 8.5f);
            _status.ForeColor = Color.FromArgb(130, 138, 152);
            _status.AutoSize = false;
            _status.TextAlign = ContentAlignment.MiddleRight;
            _status.SetBounds(Width - S(212), 0, S(200), S(36));
            _status.Text = "连接中…";

            _header.Controls.Add(_title);
            _header.Controls.Add(_status);

            // 离线提示条
            _offline = new Panel();
            _offline.Height = S(34);
            _offline.Visible = false;
            _offline.BackColor = Color.FromArgb(52, 32, 34);

            Label offlineText = new Label();
            offlineText.Text = "管理器未运行（127.0.0.1:8780）";
            offlineText.Font = new Font("Microsoft YaHei UI", 8.5f);
            offlineText.ForeColor = Color.FromArgb(248, 81, 73);
            offlineText.AutoSize = false;
            offlineText.SetBounds(S(12), 0, S(220), S(34));
            offlineText.TextAlign = ContentAlignment.MiddleLeft;

            _startManager = SmallButton("启动管理器", S(84), S(24), _scale);
            _startManager.SetBounds(Width - S(96), S(5), S(84), S(24));
            _startManager.Click += delegate { StartManager(); };

            _offline.Controls.Add(offlineText);
            _offline.Controls.Add(_startManager);

            // 项目行容器
            _rows = new FlowLayoutPanel();
            _rows.FlowDirection = FlowDirection.TopDown;
            _rows.WrapContents = false;
            _rows.AutoScroll = true;
            _rows.BackColor = Color.Transparent;
            _rows.Height = 0;

            // 提示条
            _toast = new Label();
            _toast.Height = S(0);
            _toast.Font = new Font("Microsoft YaHei UI", 8.5f);
            _toast.ForeColor = Color.FromArgb(130, 138, 152);
            _toast.AutoEllipsis = true;
            _toast.TextAlign = ContentAlignment.MiddleLeft;
            _toast.Padding = new Padding(S(12), 0, S(12), 0);
            _toast.Visible = false;

            // 底栏
            _footer = new Panel();
            _footer.Height = S(44);
            _footer.BackColor = Color.Transparent;

            Button startAll = SmallButton("全部启动", S(112), S(28), _scale);
            startAll.SetBounds(S(12), S(8), S(112), S(28));
            startAll.Click += delegate { DoBulk("start"); };

            Button stopAll = SmallButton("全部停止", S(112), S(28), _scale);
            stopAll.SetBounds(S(130), S(8), S(112), S(28));
            stopAll.Click += delegate { DoBulk("stop"); };

            Button open = SmallButton("打开看板", S(112), S(28), _scale);
            open.SetBounds(S(248), S(8), S(112), S(28));
            open.Click += delegate { OpenDashboard(); };

            _footer.Controls.Add(startAll);
            _footer.Controls.Add(stopAll);
            _footer.Controls.Add(open);

            Controls.Add(_footer);
            Controls.Add(_toast);
            Controls.Add(_rows);
            Controls.Add(_offline);
            Controls.Add(_header);

            // 托盘
            _menu = new ContextMenuStrip();
            _menu.Items.Add("显示 / 隐藏\tCtrl+Alt+M", null, delegate { Toggle(); });
            _menu.Items.Add("打开看板", null, delegate { OpenDashboard(); });
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add("退出", null, delegate { Close(); });

            _tray = new NotifyIcon();
            _tray.Icon = MakeTrayIcon();
            _tray.Text = "项目管理器（Ctrl+Alt+M）";
            _tray.Visible = true;
            _tray.ContextMenuStrip = _menu;
            _tray.MouseClick += delegate(object s, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left) Toggle();
            };

            // 轮询：只在可见时跑，隐藏时省 CPU
            _poll = new Timer();
            _poll.Interval = 3000;
            _poll.Tick += delegate { if (Visible) RefreshAsync(); };

            _toastTimer = new Timer();
            _toastTimer.Interval = 6000;
            _toastTimer.Tick += delegate
            {
                _toastTimer.Stop();
                HideToast();
            };

            Point pos = Settings.LoadPosition();
            _lastPos = pos.IsEmpty ? DefaultPosition() : pos;
            Location = _lastPos;
            Height = S(36 + 44 + 34 * 6);

            Deactivate += delegate
            {
                if (Program.Pin) return;
                if (Visible && Environment.TickCount - _shownAt > 600) HideBar();
            };

            // 窗口平时不显示，但热键必须已注册——这里强制创建句柄，
            // 触发 OnHandleCreated 里的 RegisterHotKey。
            IntPtr forced = Handle;
            if (forced == IntPtr.Zero) Settings.AppendLog("创建窗口句柄失败，热键不可用");

            if (Program.ShowAtStart)
            {
                BeginInvoke(new Action(delegate { ShowBar(); }));
            }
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

        private Point DefaultPosition()
        {
            Rectangle area = Screen.PrimaryScreen.WorkingArea;
            return new Point(area.Right - Width - S(24), area.Top + S(80));
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            ApplyRoundedCorners();
            if (!Native.RegisterHotKey(Handle, HOTKEY_ID, Native.MOD_CONTROL | Native.MOD_ALT, (int)Keys.M))
            {
                Settings.AppendLog("注册热键 Ctrl+Alt+M 失败（可能被其他程序占用）");
                ShowToast("热键 Ctrl+Alt+M 注册失败，可用托盘图标打开", true);
            }
        }

        protected override void OnHandleDestroyed(EventArgs e)
        {
            Native.UnregisterHotKey(Handle, HOTKEY_ID);
            base.OnHandleDestroyed(e);
        }

        private void ApplyRoundedCorners()
        {
            try
            {
                int pref = Native.DWMWCP_ROUND;
                Native.DwmSetWindowAttribute(Handle, Native.DWMWA_WINDOW_CORNER_PREFERENCE, ref pref, sizeof(int));
            }
            catch
            {
            }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_HOTKEY && m.WParam.ToInt32() == HOTKEY_ID)
            {
                Toggle();
                return;
            }
            base.WndProc(ref m);
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Escape)
            {
                HideBar();
                e.Handled = true;
                return;
            }
            base.OnKeyDown(e);
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            _poll.Start();
            RefreshAsync();
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            _poll.Stop();
            _tray.Visible = false;
            _tray.Dispose();
            base.OnFormClosed(e);
        }

        // ---------------- 显示 / 隐藏 ----------------

        private void Toggle()
        {
            if (Visible) HideBar();
            else ShowBar();
        }

        private void ShowBar()
        {
            if (_lastPos.IsEmpty) _lastPos = DefaultPosition();
            Location = _lastPos;
            _shownAt = Environment.TickCount;
            Show();
            Activate();
            Native.SetForegroundWindow(Handle);
            RefreshAsync();
        }

        private void HideBar()
        {
            Settings.SavePosition(Location);
            _lastPos = Location;
            Hide();
        }

        private void HeaderMouseDown(object sender, MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left) return;
            _dragging = true;
            _dragOrigin = e.Location;
        }

        private void HeaderMouseMove(object sender, MouseEventArgs e)
        {
            if (!_dragging) return;
            Point screen = PointToScreen(e.Location);
            Location = new Point(screen.X - _dragOrigin.X, screen.Y - _dragOrigin.Y);
        }

        protected override void OnLocationChanged(EventArgs e)
        {
            base.OnLocationChanged(e);
            if (Visible) _lastPos = Location;
        }

        // ---------------- 数据刷新 ----------------

        public void RefreshAsync()
        {
            RunBackground(
                delegate { return Api.Projects(); },
                delegate(object result, Exception error)
                {
                    if (error != null)
                    {
                        SetOffline(true);
                        return;
                    }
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
            if (offline)
            {
                _status.Text = "● 管理器未运行";
                _status.ForeColor = Color.FromArgb(248, 81, 73);
                _rows.Controls.Clear();
                _rowById.Clear();
                _rows.Height = 0;
                LayoutHeight();
            }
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
            _status.Text = "● 运行中 " + running + " / " + total;
            _status.ForeColor = running > 0
                ? Color.FromArgb(63, 185, 80)
                : Color.FromArgb(130, 138, 152);

            int rowWidth = ClientSize.Width - S(16);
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

            // 注册表里已移除的项目：把行也删掉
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

            LayoutHeight();
        }

        private void LayoutHeight()
        {
            int width = ClientSize.Width;
            int y = 0;

            _header.SetBounds(0, y, width, S(36));
            y += S(36);

            if (_offline.Visible)
            {
                _offline.SetBounds(0, y, width, S(34));
                _startManager.SetBounds(width - S(96), S(5), S(84), S(24));
                y += S(34);
            }

            int rows = _rowById.Count;
            int rowsHeight = Math.Min(rows * S(34), S(34 * 8));
            _rows.SetBounds(0, y, width, rowsHeight);
            y += rowsHeight;

            int toastHeight = _toast.Visible ? S(24) : 0;
            _toast.SetBounds(0, y, width, toastHeight);
            y += toastHeight;

            int height = y + S(44);
            _footer.SetBounds(0, y, width, S(44));
            if (Height != height) Height = height;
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
                    RefreshAsync();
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
                    RefreshAsync();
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
                    RefreshAsync();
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
            _toast.Height = S(24);
            _toast.Visible = true;
            LayoutHeight();
            _toastTimer.Stop();
            _toastTimer.Start();
            Settings.AppendLog((error ? "ERR " : "OK  ") + text);
        }

        private void HideToast()
        {
            _toast.Visible = false;
            _toast.Height = 0;
            LayoutHeight();
        }

        // ---------------- 托盘图标 ----------------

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
        /** --show：启动后立即显示悬浮条（默认隐藏，只靠热键） */
        public static bool ShowAtStart;

        /** --pin：禁用"失焦自动收起"（截图/调试用） */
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
                Application.Run(new FloatBar());
            }
        }
    }
}
