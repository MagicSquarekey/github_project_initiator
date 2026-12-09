# 悬浮球 / 悬浮条（Windows 桌面快捷管理）

不想每次打开看板页面时用：桌面常驻一个小球，悬停看 CPU+内存，点一下展开管理面板。

- 源码：`float/GpiFloat.cs`（单文件）
- 产物：`float/bin/GpiFloat.exe`（约 30 KB，gitignore）
- 依赖：系统自带 .NET Framework 4.x（Win10/11 自带），**不联网、不装 npm 包**

## 四种形态

| 形态 | 样子 | 怎么进入 |
|---|---|---|
| **球**（默认） | 64px 圆球，显示内存占用百分比；环的颜色随用量变（绿 / 黄 / 红） | 启动默认；面板点「—」；模式选「球」；热键 |
| **框** | 球展开后的面板：CPU/内存 + 项目列表 + 全部启停 + 模式选择 | 单击球；热键；托盘「显示面板」 |
| **条** | 同框的内容，但失焦不收起（常驻横条） | 模式选「条」；托盘「常驻横条」 |
| **隐藏** | 只剩托盘图标 | 面板「✕」；模式选「隐」；托盘「隐藏到托盘」 |

## 操作

| 操作 | 效果 |
|---|---|
| 鼠标悬停球 | 球旁浮出气泡：`CPU 32% · 内存 79%` |
| 单击球 | 展开成面板（拖动球可以移动位置） |
| 面板「—」 | 收回球 |
| 面板「✕」 | 退到托盘（热键/托盘可再唤出） |
| 面板右下「球 / 条 / 隐」 | 切换形态，当前形态高亮，与球联动 |
| `Ctrl+Alt+M` | 隐藏 → 上次形态；球 → 面板；面板/条 → 球 |
| `Esc` | 面板/条 → 球 |
| 托盘左键 | 同热键；右键菜单：显示面板 / 悬浮球 / 常驻横条 / 隐藏 / 打开看板 / 退出 |
| 每行按钮 | 运行中「停止 / 重启」，已停止「启动」；部分运行显示「补齐」 |
| `仅观察` | `observe-only` 项目（如 PostgreSQL）没有启停权限，只显示状态 |
| 底部 | 全部启动 / 全部停止 / 打开看板 |
| 管理器未运行 | 面板顶部红色提示条 + 「启动管理器」按钮；球环变红、气泡显示「管理器未运行」 |

数据每 3 秒刷新：球形态只轮询 `/api/host`（CPU/内存），展开后才额外拉 `/api/projects`；隐藏时不轮询。
操作结果在面板底部提示，同时写入日志。

## 快速开始

```bat
npm run float:build
float\bin\GpiFloat.exe
```

首次启动默认是球（右下角），按 `Ctrl+Alt+M` 或点球展开。

## 开机自启（可选）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-floatbar-startup.ps1
```

脚本把 exe 复制到 `%LOCALAPPDATA%\gpi-float\`，写入 HKCU Run 键，并以 `--ball --root <仓库路径>` 启动：
登录后**默认以球形态出现**（不管上次退出时是条还是隐藏），`--root` 让副本在仓库外也能「启动管理器」。
不需要管理员权限。卸载：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-floatbar-startup.ps1 -Uninstall
```

## 调试参数

| 参数 | 用途 |
|---|---|
| `--ball` | 强制以球形态启动，忽略上次保存的形态（开机自启用） |
| `--root <path>` | 指定管理器仓库路径（自启副本不在仓库里时用） |
| `--show` | 启动后直接展开面板（默认是球） |
| `--pin` | 禁用"面板失焦自动收回球"，方便截图/调试 |
| `--selftest` | 读一次 `/api/health`、`/api/host`、`/api/projects`，结果写 `%TEMP%\gpi-float-selftest.txt` 后退出 |
| `--action <id> <start\|stop\|restart>` | 走与按钮完全相同的动作通道，结果写 `%TEMP%\gpi-float-action.txt` |

## 状态与日志

| 文件 | 内容 |
|---|---|
| `%APPDATA%\gpi-float\settings.json` | 球/面板位置、上次形态 |
| `%APPDATA%\gpi-float\float.log` | 操作结果、热键注册失败等 |

## 已知限制

- 仅 Windows（WinForms + 系统 csc 编译）
- 管理器无鉴权，悬浮球只连 `127.0.0.1:8780`，不要指向公网地址
- `Ctrl+Alt+M` 被其他程序占用时注册会失败（日志有记录），仍可用托盘图标
- 面板显示的是管理器返回的项目清单；增删项目请回看板操作
- 球的位置会校验是否在当前显示器范围内，换屏/改分辨率后自动回到右下角
