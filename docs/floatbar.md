# 悬浮条（Windows 桌面快捷管理）

不想每次打开看板页面时用：按 `Ctrl+Alt+M` 呼出一个置顶小面板，直接看状态、点启停。

- 源码：`float/GpiFloat.cs`（单文件，约 900 行）
- 产物：`float/bin/GpiFloat.exe`（约 30 KB，gitignore）
- 依赖：系统自带 .NET Framework 4.x（Win10/11 自带），**不联网、不装 npm 包**

## 快速开始

```bat
npm run float:build
float\bin\GpiFloat.exe
```

首次启动是隐藏的（只在托盘），按 `Ctrl+Alt+M` 呼出。

## 操作

| 操作 | 说明 |
|---|---|
| `Ctrl+Alt+M` | 呼出 / 收起悬浮条 |
| `Esc` / 点击别处 | 自动收起 |
| 托盘左键 | 显隐；右键菜单：显示/隐藏、打开看板、退出 |
| 每行按钮 | 运行中显示「停止 / 重启」，已停止显示「启动」 |
| 部分运行 | 主服务在、伴随服务缺失时按钮变「补齐」，点一次补齐 |
| `仅观察` | `observe-only` 项目（如 PostgreSQL）没有启停权限，只显示状态 |
| 底部 | 全部启动 / 全部停止 / 打开看板 |
| 管理器未运行 | 顶部红色提示条 + 「启动管理器」按钮（调 `scripts\start-manager-hidden.vbs`） |

状态每 3 秒刷新一次，且只在面板可见时轮询；操作结果在面板底部提示，同时写入日志。

## 开机自启（可选）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-floatbar-startup.ps1
```

脚本会把 exe 复制到 `%LOCALAPPDATA%\gpi-float\` 并写入 HKCU Run 键（登录后隐藏启动），不需要管理员权限。卸载：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-floatbar-startup.ps1 -Uninstall
```

## 调试参数

| 参数 | 用途 |
|---|---|
| `--show` | 启动后立即显示（默认隐藏，只靠热键） |
| `--pin` | 禁用"失焦自动收起"，方便截图/调试 |
| `--selftest` | 读一次 `/api/projects`，结果写 `%TEMP%\gpi-float-selftest.txt` 后退出 |
| `--action <id> <start\|stop\|restart>` | 走与按钮完全相同的动作通道，结果写 `%TEMP%\gpi-float-action.txt` |

日志：`%APPDATA%\gpi-float\float.log`（只记操作结果与热键注册失败）
窗口位置：`%APPDATA%\gpi-float\settings.json`

## 已知限制

- 仅 Windows（用 WinForms + 系统 csc 编译）
- 管理器无鉴权，悬浮条只连 `127.0.0.1:8780`，不要指向公网地址
- `Ctrl+Alt+M` 被其他程序占用时，热键注册会失败（日志有记录），仍可用托盘图标
- 面板显示的是管理器返回的项目清单；增删项目请回看板操作
