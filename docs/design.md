# github_project_initiator 设计方案

> 目标：在本地提供一个统一入口，管理 Desktop 下的 GitHub 项目——查看状态、启动/停止、批量更新。
>
> 本文是设计定稿。第 9 节是分期实施计划。

---

## 1. 问题定义与边界

### 1.1 现状痛点

桌面散落 8 个项目，启动方式各不相同：

- `LibreTV` → `start-libretv.cmd`（内部还会判断有没有 `.next/BUILD_ID`，没有就先 build）
- `githubPopularProjects` → `start.bat`（内部首次跑会 `npm install`，生产模式失败还会回退 dev）
- `AutoTestHub` → `start.vbs`（无窗口启动，同时拉起 FastAPI 8686 + Vite 5173 两个服务）
- `qoder2api-hub` → `start-qoder-proxy.bat`（四级 Python 探测：项目自带 → PATH → py launcher → Codex 缓存）
- `wb2api-panel` → 裸 `wb2api.exe` + `config.json`
- `REA` → 无启动脚本，是 CLI/MCP 工具（`bin: rea`）
- `2048` → pygame 桌面程序
- `Grimoire-Echoes` → Godot 4 工程

结果是：想知道"哪个在跑"要挨个开窗口；想停一个要 `netstat | findstr` 找 PID 再 `taskkill`；想更新要挨个 `cd` + `git pull`；LibreTV 这种 fork 还得记得同步上游。

### 1.2 明确不做的（YAGNI）

| 不做 | 原因 |
|---|---|
| Docker 化 | 本机没装 Docker，方案必须在当前环境可用 |
| 远程/多机管理 | 需求是"本地统一管理"，单机足够 |
| 日志聚合平台 | 只需能看每个项目最近若干行日志，落盘即可 |
| CI/CD、部署流水线 | 这些项目本身就是产物，不需要再包一层 |
| 多用户/权限 | 单机单人 |
| 自动拉取代码后自动重启 | 更新是显式动作；自动重启会影响正在跑的服务 |
| 深度健康检查（探活业务接口） | 只做 TCP 端口探测，够用且不会误报 |

### 1.3 目标

1. **看得见**：一个页面列出所有项目，标注运行状态、端口、git 分支/落后提交数。
2. **点得动**：启动 / 停止 / 重启，不用记任何脚本路径和端口。
3. **更新得了**：批量或单个 `git pull`；fork 项目额外支持同步上游；非 git 项目标记为不可更新。
4. **不打扰**：管理服务自己常驻，不抢占被管项目的端口，不注入任何环境变量。

---

## 2. 总体架构

### 2.1 单进程 + 子进程托管

```
┌─────────────────────────────────────────────────────────┐
│  manager (Node.js 单进程, 端口 8780)                     │
│                                                          │
│  ┌──────────────┐  ┌───────────────┐  ┌──────────────┐  │
│  │ HTTP API     │  │ 静态看板      │  │ 进程管理器  │  │
│  │ /api/*       │  │ public/       │  │ ProcessMgr   │  │
│  └──────┬───────┘  └───────────────┘  └──────┬───────┘  │
│         │                                    │          │
│         │         ┌──────────────────────────┤          │
│         │         │                          │          │
│         └─────────┼────── 每 3s 轮询 ────────┤          │
│                   │                          │          │
│  ┌────────────────▼──┐  ┌─────────────────▼──────────┐  │
│  │ 状态探测          │  │ 子进程 (spawn, detached)    │  │
│  │ · TCP connect     │  │                             │  │
│  │ · tasklist/PID    │  │  LibreTV      :8090         │  │
│  │ · git ls-remote   │  │  gpp          :3000         │  │
│  └───────────────────┘  │  AutoTestHub  :8686/:5173   │  │
│                         │  qoder2api    :8790         │  │
│  ┌───────────────────┐  │  wb2api       :7863         │  │
│  │ 存储              │  └─────────────────────────────┘  │
│  │ data/registry.json│                                   │
│  │ data/logs/*.log   │                                   │
│  └───────────────────┘                                   │
└─────────────────────────────────────────────────────────┘
```

**为什么是单进程 Node 服务，而不是装个现成的面板（如 Portainer/n8n）？**

- 被管对象是本机**桌面进程**，不是容器——Portainer 类工具管不了裸 exe 和 Godot。
- 需求本身很薄（8 个项目、几个动作），引入数据库 + 前端框架 + 鉴权是纯负担。
- 零依赖单文件服务，`node src/index.js` 就能跑，符合"统一管理"应有的轻量。

### 2.2 技术选型

| 层 | 选择 | 理由 |
|---|---|---|
| 运行时 | Node.js 22+（本机 24.16.0 可用） | 桌面已有；`child_process` 托管子进程是强项 |
| HTTP 框架 | 内置 `node:http` | 零依赖，路由只有十来个 |
| 静态看板 | 原生 HTML + `fetch` 的单页 | 无构建步骤，改完刷新即生效 |
| 存储 | `data/registry.json` | 8 条记录，JSON 足够；避免引入 SQLite 依赖 |
| 日志 | 每个项目一个 `data/logs/<id>.log` | `spawn` 的 stdout/stderr 管道落盘 |
| 更新 | `git` CLI（已装 2.47.1） | 不自己实现 git 协议 |

**不用 TypeScript**：本机跑单文件服务，TS 的编译步骤换不来收益。若后续要长成正式项目再迁。

**不用 Electron/Tauri 桌面壳**：浏览器书签即可访问，省一层打包。

---

## 3. 核心概念：项目描述符

所有异构性收敛到一份配置里。管理服务只认这份配置，不关心背后是 Next 还是 Godot。

```jsonc
// data/registry.json
{
  "version": 1,
  "projects": [
    {
      "id": "libretv",
      "name": "LibreTV",
      "path": "~/Desktop/LibreTV",
      "enabled": true,

      // —— 运行描述 ——
      "kind": "node-service",        // 见 3.1 类型表
      "start": {
        "command": "cmd.exe",
        "args": ["/c", "start-libretv.cmd"],
        "cwd": "~/Desktop/LibreTV",
        "detached": true,            // 脱离管理器，管理器退出不影响它
        // 可选：主服务就绪后共同拉起的伴随服务（见 3.5）
        "companions": [
          {
            "name": "worker",
            "command": "~/.myapp/bin/worker.exe",
            "args": ["--port", "18900"],
            "env": { "WORKER_SERVER_URL": "http://127.0.0.1:8090" },
            "port": 18900,           // 声明端口才会校验就绪、参与停止/重启
            "timeoutMs": 60000,
            "required": true         // 没起来则本次启动判失败
          }
        ]
      },
      "stop": {
        "strategy": "port",           // port | pidfile | command | none
        "port": 8090
      },
      "url": "http://127.0.0.1:8090",
      "port": 8090,
      "startupTimeoutMs": 180000,     // 含首次 build，给足 3 分钟
      "startupMatch": "ready|Local:", // 日志出现此正则即认为就绪（可选）

      // —— 更新描述 ——
      "update": {
        "strategy": "git",            // git | git-fork | none
        "remote": "origin",
        "branch": "main",
        "upstream": "upstream"        // fork 时同步上游
      },

      // —— 运行时状态（由管理器维护，不手改）——
      "state": {
        "running": true,
        "pid": null,
        "startedAt": "2026-10-19T10:00:00.000Z",
        "lastError": null
      }
    }
  ]
}
```

### 3.1 kind 与启动方式对照

| kind | 项目 | start.command | 说明 |
|---|---|---|---|
| `node-service` | LibreTV, githubPopularProjects, AutoTestHub(frontend) | `cmd.exe /c <脚本>` | 复用项目自带脚本，保持行为一致 |
| `python-service` | qoder2api-hub, AutoTestHub(backend) | `cmd.exe /c <脚本>` | 同上，脚本内含 Python 探测逻辑 |
| `java-service` | Elasticsearch | `cmd.exe /c bin\elasticsearch.bat` | zip 发行版；端口 9200，停止走端口反查 |
| `go-binary` | wb2api-panel | 直接 `wb2api.exe` | 读同目录 `config.json` |
| `cli-tool` | REA | 无（仅记录信息） | 不常驻，无启停概念 |
| `desktop-app` | 2048, Grimoire-Echoes, Magpie | `cmd.exe /c <脚本>`、`cmd.exe /c start "" "<exe>"` 或直达 exe | 声明的进程名出现才算启动成功（见 4.1），停止用进程名 |

**`start.args` 里写引号的规矩**：Node 在 Windows 上会把参数元素里的 `"` 转义成 `\"`，
这对普通程序没问题，但 cmd.exe 的内置命令（`start` / `cd` / `call`…）自己解析引号，不认 `\"`。
`["/c", "start \"\" \"C:\\app\\app.exe\""]` 经转义后变成 `start \"\" \"C:\app\app.exe\"`，
cmd 会永久卡住、一个子进程都不拉起，管理器只能等到超时（Magpie 启动失败的根因，2026-12-16 修正）。
现在只要某个元素同时含空白和引号，管理器就把整条命令行原样交给 cmd.exe，
写法与在 cmd 窗口里敲的完全一致；不含引号的参数不受影响。

### 3.2 为什么"复用项目自带脚本"而不是管理器自己拼命令

这是本方案最重要的一个决策。

每个项目的启动脚本都已经处理了自己的坑：
- LibreTV 的脚本会检查 `.next/BUILD_ID`，缺了就 `npm run build`
- githubPopularProjects 的脚本会检测 `node_modules`，首次自动 `npm install`，生产失败回退 dev
- qoder 的脚本有四级 Python 探测兜底
- AutoTestHub 的 vbs 会先清理旧进程再拉起双服务

如果管理器绕过脚本、自己执行 `npm start`，就要把这些逻辑全部重实现一遍——重复且必然腐化。**管理器只负责"调用脚本 + 看结果"，把语义留给项目自己。**

代价是：`detached` 启动后管理器拿不到子进程 PID（`cmd.exe /c` 会立刻退出）。所以停止策略不能依赖 PID，改用**端口反查**（见 4.2）。

### 3.3 管理器自身也是看板里的一个条目

看板不仅列出被管项目，也把管理器自己列进去（`id=manager`）。实现上它不是
`registry.json` 的一部分，而是 `loadRegistry()` 每次动态注入的合成条目：

| 字段 | 取值 | 原因 |
|---|---|---|
| `self` | `true` | 业务层据此识别自身条目 |
| `kind` | `observe-only` | 只观察，不启动、不停止 |
| `path` | 代码根目录 | 天然可移植，不需要写进用户配置 |
| `port` | 8780 | 唯一允许占用管理器端口的条目 |
| `stop` / `update` | `none` | 项目级接口不能停/更新自己；自管理走 `/api/self/*` 专用接口 |

为什么这样设计：

- **不写进 registry.json**：那份文件含本机绝对路径、不入库；自身条目写进去既破坏可移植性，又可能被误删。
- **不落盘**：`saveRegistry()` 会剥离 `self: true` 的条目，避免 `loadRegistry()` 的结果被原样回写时把合成条目固化。
- **状态不做探测**：请求能到达 `/api/projects`，就说明进程活着，直接返回 `runningVia: 'self'` 和当前 PID；运行时长取自 `process.uptime()`。
- **启停仍然拒绝，自管理走专用通道**：停止自己等于看板立即消失，所以项目级 `start/stop/restart/update` 对自身一律拒绝；看板自身卡片只提供「重启 / 更新」两个按钮，走 `/api/self/restart|update`。systemd 下以非 0 退出，交给 unit 的 `Restart=on-failure` 拉起；Windows 下先派生一个脱离的重启助手，等旧进程退出、端口释放后再拉起新进程并做健康检查。更新走 git（stash → `pull --ff-only` → stash pop），拉完先在随机端口起一个 canary 自检，新代码起不来就保留旧进程继续服务。批量停止/更新同样排除自身。
- **日志天然对齐**：`id=manager` 对应 `data/logs/manager.log`，日志按钮不需要特殊分支。
- **后台仍会 fetch**：自身 `update.strategy` 是 `none`（项目级接口不更新自己），但仍参与每 5 分钟的 `git fetch`，所以卡片上的落后提交数是新鲜的；升级用卡片上的「更新」按钮（git pull + 自检 + 重启），自检失败时旧进程继续服务。

### 3.4 版本号从哪来

看板每张卡片都显示版本号。启动器不改项目，所以版本只能"读"出来，按可靠性排序：

1. 管理器自己记录的版本（`data/versions.json`，release 更新成功后写入）
2. `registry.json` 的 `version` 静态覆盖
3. `versionCommand` 动态查询（如 OpenViking 查 pip 元数据）
4. 根目录清单：`package.json` / `pyproject.toml` / `Cargo.toml` / `project.godot` / `VERSION` / `.release-please-manifest.json`
5. monorepo 常见子目录：`frontend/package.json`、`backend/pyproject.toml`、`game/project.godot` 等
6. 根目录 Python 的 `VERSION` / `__version__` 常量（如 qoder2api-hub）
7. Elasticsearch 的 `lib/elasticsearch-<x.y.z>.jar`
8. `git describe --tags --always`（无清单的 git 项目，如 2048 / Grimoire-Echoes）

`versionCommand` 支持可选的 `match` 正则：命令输出是 JSON 之类时，用捕获组提取版本字段，
而不是把首行整段当版本号。典型例子是 wb2api-panel——二进制不带版本资源、目录里没有清单，
唯一可信的来源是运行中服务的 `/panel/api/overview`（`"version":"2026.10.23.1859"`）。
`match` 配了但没命中时不再退回首行，继续找下一个来源；服务停止时该命令失败，
版本显示"版本未知"。

**教训：二进制会被手动替换的项目不要用静态 `version` 覆盖**。wb2api-panel 曾静态写死
`1.13.0`，二进制实际已换到日期版构建，看板一直显示旧值，还让一键更新误判"已是最新"。
配套教训：**更新源必须指向实际在用的发布仓库**——版本显示修正为真实值后，若更新源
还停在旧 fork（最新 v1.13.0），一键更新会把新构建替换回旧版本。另外换更新源时要核对
Release 资产清单：misakano 仓库不发 checksums.txt，配置里留着 `checksums` 会让更新直接失败。

结果缓存 60 秒：看板每 3 秒轮询，不能让 Python/git 子进程每 3 秒起一次。无 tag 时 `git describe` 只给短 SHA，看板显示为 `@abc1234`；完全无来源显示"版本未知"。

### 3.5 伴随服务：共同启停

有些项目天然是两个进程：主服务 + 依赖它的伴随进程（一个 worker、一个 gateway）。
只拉起主服务会让功能残缺，用户却很难从看板上看出缺了什么。
`start.companions` 把这种关系声明出来，让管理器按一个整体处理：

| 环节 | 行为 |
|---|---|
| 启动 | 主服务就绪后依次拉起 companions；声明了 `port` 就轮询到端口监听为止 |
| 失败 | `required: true`（默认）的伴随服务没起来 → 本次启动返回失败；主服务保持运行，错误信息说明缺了谁 |
| 补齐 | 主服务已在运行时不重复拉起，只启动缺失的 companions（看板的"补齐服务"按钮） |
| 停止 | 停止端口集合 = `stop.ports` ∪ 主服务端口 ∪ `services` 端口 ∪ companion 端口，再按 `imageNames` 回收包装器；配置 `stop.match` 时先核对端口占用进程命令行，不属于本项目的进程拒绝杀死 |
| 重启 | 先等上述全部端口释放，再一起拉起 |
| 状态 | 主服务端口（`project.port`，缺省取 `ports[0]`）决定 `running`；required companion 缺失时 `degraded=true`，看板显示"部分运行"+ 琥珀灯 + 补齐按钮 |

**与 `afterReady` 的区别**：`afterReady` 是旧机制，只"尽力执行一条命令"，不校验端口、
不参与停止集合；保留它只为兼容旧配置。需要共同启停的服务一律用 `companions`。

**OpenViking 为什么反而没用 companions**：它的 server 和 bot 在同一个 pip wheel 里，
server 加 `--with-bot --bot-port 18791` 就会自己拉起并托管 gateway（bot 成为子进程）。
这比"两个平级进程"更省事——停止时按 1933 反查 PID 就能连 bot 一起收掉，也不用维护
两套启动参数。所以它的 `services` 只声明 18791 给看板点亮，`start.companions` 留空。
companions 适合的是"无法内嵌、必须是独立进程"的被管项目。

**为什么把 `env` 放进配置**：`start.env` 与 `companions[].env` 都支持。前者解决
"启动器必须多给一个环境变量"的场景（OpenViking 需要 `PYTHONUTF8=1`，否则 bot 打印
Unicode 时按 GBK 编码退出）；后者让伴随进程知道主服务在哪。写在 registry 里就不用
往被管项目目录塞启动脚本——"启动器不修改被管项目"的边界得以保持。

**取舍**：只支持一层伴随关系（主服务 → companions），不做通用启动依赖图。
AutoTestHub 那种"一个脚本同时拉起两个服务"的场景继续由项目脚本负责，
管理器只按多端口探测/停止。

---

## 4. 状态探测：怎么知道"在不在跑"

### 4.1 三级探测，任一命中即算运行中

```
1. 端口探测（首选）
   a. netstat -ano 监听表（2 秒缓存，所有项目共享）里有该端口 = 监听
   b. 表里没有时用 TCP net.connect(port) 兜底（高负载下 TCP 握手可能超时）
   适用于所有 HTTP 服务。对 0.0.0.0 和 127.0.0.1 都有效。

2. 进程名探测（兜底）
   tasklist /fi "IMAGENAME eq wb2api.exe"
   适用于无端口服务（桌面程序、CLI 工具）。

3. PID 存活（辅助）
   process.kill(pid, 0) → 不抛错 = 活着
   仅用于管理器自己 spawn 且拿到了 PID 的情况。
```

**主服务端口决定 `running`。** 主服务端口 = `project.port`；没有时取 `project.ports[0]`。
声明了主端口后，只有它监听才算运行中；`ports` 里的其他端口（如 AutoTestHub 的 Vite 5173）、
伴随端口活着都不算。典型场景：后端 8686 已死、前端 5173 还活着，旧逻辑会误判"运行中"，
并让启动逻辑返回"已在运行"而永远不拉后端——2026-11-19 已修正。
这些端口仍会出现在 `openPorts` 里，看板据此点亮子服务 LED。
没有主服务端口的项目（桌面程序、CLI）退化为"任一端口/进程名命中"。

**不做 HTTP 探活**：探活要等首字节，慢且可能被路由 404 干扰。TCP 连上就说明端口被监听，对"启停"这个目的足够了。就绪判定交给日志匹配（`startupMatch`）或超时。

**2026-11-19 修正：状态判定以 netstat 监听表为主、TCP 为兜底。** 机器 100% CPU 时，
连 `127.0.0.1` 的 TCP 握手也可能超过 1.2s 超时，旧实现连续几轮探测都返回 false，
看板在"运行中/未运行"之间闪；点启动又走 netstat 判定"已在运行"，形成"启动不起来"的假象。
现在每次轮询先取一次 `netstat -ano`（2 秒缓存，所有项目共享），表里有的端口直接算监听，
表里没有才用 TCP 兜底。启动就绪、伴随服务等待、重启释放检测也都走同一套。

**无端口项目的启动就绪（2026-12-16 修正）**：桌面程序没有端口可探测。旧逻辑只看"启动器退出"，
而 `cmd /c start "" app.exe` 不等程序初始化就返回——程序秒退也照样报"启动成功"。
现在：声明了 `stop.imageName` / `stop.imageNames` 的项目，轮询到这些进程出现才算就绪，
超时也没出现就明确报"未检测到进程 X"；已在运行时点启动直接返回"已在运行"，不重复拉起。
没声明进程名的项目（CLI）仍以启动器退出为准。
启动失败时如果脚本型启动器（cmd / wscript / cscript / powershell）还卡着，一并回收，
避免点几次启动留下几个僵尸进程；只杀启动器本身，它拉起的子进程归停止策略管。
直达 exe 的项目启动器就是程序本身，不会被动。

**第 0 级：管理器自身。** 请求能到达 API，就说明进程活着——不需要也不应该去 TCP 自连 8780。`probeProject()` 对 `self: true` 的条目直接返回 `runningVia: 'self'` 与 `process.pid`。

### 4.2 端口反查 PID（停止的核心）

Node 没有内置 API 查"谁占用了端口"。Windows 上有三条路：

| 方案 | 命令 | 评价 |
|---|---|---|
| `netstat -ano \| findstr :8090` | 解析第 5 列 PID | **采用**。无需额外依赖，输出格式稳定 |
| `Get-NetTCPConnection` (PowerShell) | 结构化 | 每次停服务都要起一个 PowerShell，慢 |
| `@nestjs/...` 之类 npm 包 | — | 为零依赖原则，不引 |

实现要点：
- 必须精确匹配 `:8090` 后紧跟空白或行尾，否则 `:8090` 会误匹配 `:80901`
- 同一个端口可能同时有 IPv4(`0.0.0.0`)和 IPv6(`[::]`)两条 LISTENING，PID 相同，去重
- `netstat` 输出受代码页影响，用 `chcp 437` 或解析时只取 ASCII 数字列

```js
async function pidsOnPort(port) {
  const { stdout } = await execFileAsync('netstat', ['-ano']);
  const re = new RegExp(`^\\s*TCP\\s+\\S+:${port}\\s+\\S+\\s+LISTENING\\s+(\\d+)\\s*$`, 'gmi');
  return [...new Set([...stdout.matchAll(re)].map(m => +m[1]))];
}
```

### 4.3 停止策略分级

| strategy | 动作 | 适用 |
|---|---|---|
| `port` | 反查 PID → `taskkill /F /PID` | LibreTV, gpp, qoder, wb2api |
| `port` (多端口) | 对每个端口反查，合并 PID 集合后一起杀 | AutoTestHub（8686 + 5173） |
| `port` + `imageNames` | 端口反查（含 services / companions 声明的端口）+ 进程名，回收包装器/伴随进程 | OpenViking（1933/18791 + openviking-server.exe/vikingbot.exe） |
| `port` + `match` | 端口反查后，用正则核对占用进程的命令行；命令行可读且不匹配才视为外部程序（停止拒绝杀死、启动拒绝拉起），读不到则按"无法确认"降级处理 | githubPopularProjects（3000 常被 Remotion 占用）、AutoTestHub（区分 main.py 与外部进程） |
| `procname` | `taskkill /F /IM <name>.exe` | 2048、Grimoire-Echoes 等桌面程序 |
| `command` | 执行项目自带停止脚本 | 有 `stop.bat` 的项目 |
| `none` | 仅置状态位 | REA 这类 CLI 工具 |

**为什么需要 `stop.match`（2026-11-19）**：只看端口无法确认"占用者是不是这个项目"。
Remotion 渲染视频时也会监听 3000，导致 githubPopularProjects 在看板上莫名显示"运行中"；
点它的停止还会把渲染进程杀掉。配置 `stop.match` 后，探测与启停都会核对命令行，
外部进程会被明确拒绝，并在提示里带出 PID 与命令行片段。未配置的项目保持原行为。

**包装器 exe 的身份核对**：pip 安装的 console-script（`openviking-server.exe`、`vikingbot.exe`）
实际由 `python.exe` 执行，进程镜像名永远是 `python.exe`，声明的 exe 名只出现在命令行参数里。
因此镜像名比对失败后还会检查"命令行是否包含声明的 exe 文件名"；OpenViking 另外配置了
`stop.match: openviking-server|vikingbot` 作为显式规则。否则这类项目会被误判为外部进程，
卡片显示未运行，启动和停止都会以"端口被其他进程占用"被拒绝（2026-11-20 修复）。

**身份核对的第三种结果：未知（2026-12-08 修复）**：旧实现把"读不到命令行"直接当成
"已验证的外部进程"（`{ owned: false, verified: true }`）。命令行查询偶尔失败时（PowerShell/WMI
批量查询失败、快照里缺少该 PID、进程刚退出、权限不足等），运行中的项目会被判成未运行，
停止也会返回"端口上的进程不属于本项目"而拒绝执行。现在核对结果分三态：

| 结果 | 条件 | 状态展示 | 启动 | 停止 |
|---|---|---|---|---|
| 属于本项目 | 命令行命中 `stop.match`、镜像名命中 `imageName/imageNames`，或命令行包含声明的包装器 exe 名 | 运行中 | 按已在运行处理 | 正常杀死 |
| 确认外部 | 命令行可读且不匹配任何规则 | 未运行，`foreignPorts` 带出 PID/命令行 | 拒绝启动 | 拒绝停止 |
| 无法确认 | 命令行读不到（null/空） | 按旧语义视为运行中，`unverifiedPorts` 带出端口/PID | 按已在运行处理并在返回消息里告警 | 不误杀，提示"无法确认身份，请稍后重试" |

几个配套约束：

- **镜像名回收不能绕过三态**：端口循环里已判定为"确认外部"或"无法确认"的 PID，
  不会再被 `imageName/imageNames` 按同名拉回 targets。
- **停止后复核端口**：port 策略杀完 targets 后会 fresh 复查全部 stop 端口；只要还有监听，
  就返回 `ok:false`，避免 update 把"部分停止"当成完全停止后覆盖运行中的文件。
- **批量查询失败有负缓存**：5 秒内不重复起 PowerShell，直接走按 PID 精确查询；
  失败时也不再立即刷新整表，避免 WMI 故障时多个项目的并发探测形成查询风暴。
- **包装器匹配有边界**：声明 `app.exe` 不会再命中 `myapp.exe`。

Windows 上批量 `Get-CimInstance Win32_Process` 失败时，会退到按 PID 精确查询
（`Get-CimInstance Win32_Process -Filter "ProcessId=<pid>"`，超时 5 秒，exec 失败后 200ms 重试一次）；
Linux 读 `/proc/<pid>/cmdline`，macOS 用 `ps -p <pid> -o command=`。批量查询失败不会写入缓存，
并打一条 30 秒节流的 warn，便于下次排查。

**`taskkill /F` 是强杀，不给清理机会。** 对会写状态文件的项目（qoder 的 `accounts/`、wb2api 的 `data/state.json`）有损坏风险。缓解：先发 `taskkill`（无 `/F`，等同 WM_CLOSE），等 3 秒仍在再 `/F`。见 9.1 的"已知取舍"。

---

## 5. 更新能力

### 5.1 五种更新策略

| strategy | 动作 | 适用 |
|---|---|---|
| `git` | `git fetch` + `git pull --ff-only` | 普通 git 仓库 |
| `git-fork` | `git fetch upstream` + `git merge upstream/<branch>` | fork 项目 |
| `command` | 执行项目自己的升级命令（如 `pip install -U`） | pip 安装的服务 |
| `release` | 从 GitHub Release 下载资产，校验后覆盖/替换 | 非 git 的 zip / 二进制分发 |
| `none` | 标记不可更新 | 数据库等高风险项目 |

**只允许 fast-forward**：`--ff-only` 保证本地有未推送提交时**明确失败并报告**，而不是悄悄生成一个 merge commit。用户看到冲突提示后自己决定，比自动 merge 安全。

### 5.2 落后提交数（"有没有更新"）

每个项目启动时 `git fetch` 一次，之后每 5 分钟刷新：

```bash
git rev-list --count HEAD..@{upstream}     # 落后几个提交
git rev-list --left-right --count HEAD...@{upstream}   # 左右分列
```

看板显示 `↓3` 表示远程领先 3 个提交，此时"更新"按钮可用。

### 5.3 fork 上游同步

LibreTV 的 remote 是 `LibreSpark/LibreTV`，本地有修改（`start-libretv.cmd`、`tools/` 未跟踪）。同步流程：

1. `git fetch upstream`
2. `git merge upstream/main --no-edit`
3. 冲突则中止（`git merge --abort`）并报告，**绝不自动解冲突**

未跟踪文件（`start-libretv.cmd`、`tools/`）不受 pull 影响，这点要让用户放心。

### 5.4 非 git 项目的一键更新

非 git 项目不再一律"手动更新"，按上游分发方式选择策略：

- **`command`**：执行项目自己的升级命令。例：OpenViking 用
  `python -m pip install -U openviking`。
- **`release`**：从 GitHub 最新 Release 下载资产。
  - `mode: binary`：下载 Windows zip，按 `checksums.txt` 校验，停进程 → 备份旧 exe →
    替换 → 重启。例：wb2api-panel。
  - `mode: overlay`：下载源码归档，按 `preserve` 列表保留本地状态（`accounts/` 等），
    覆盖代码；更新前备份被覆盖文件，失败回滚。例：qoder2api-hub。

安全顺序：查询最新版本 → 下载 → 校验 → 解压 → 预检目标 → 停服务 → 备份 → 覆盖 → 启动。
任何一步失败都回滚；启动失败也会恢复旧文件并尝试拉起旧版本。备份落在
`data/backups/<project>-<timestamp>/`（不入库）。

仍然不做的事：不为"让它可更新"而 `git init` 或改造项目结构；`release` 只是显式更新动作。
Elasticsearch 这类数据库仍保持手动升级（数据/配置迁移风险高）。

### 5.5 更新前置检查

执行更新前必须校验：

- **git 策略**：不在 detached HEAD；当前分支与 `registry.json` 里配置的 branch 一致；
  工作区有未提交改动时自动 stash，成功后恢复、失败回滚
- **release 策略**：资产存在、checksum 匹配、目标文件在包内
- **command 策略**：命令可执行；失败时恢复已停止的服务

---

## 6. API 设计

 RESTful，全部返回 JSON。端口 `8780`（避开 8 个项目的所有端口）。

### 6.1 端点表

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/projects` | 项目列表 + 实时状态（看板轮询用） |
| POST | `/api/projects` | 添加监测项目（校验后写 registry.json） |
| DELETE | `/api/projects/:id` | 从看板移除项目（只改配置，不删文件） |
| GET | `/api/projects/:id` | 单个项目详情 |
| POST | `/api/projects/:id/start` | 启动 |
| POST | `/api/projects/:id/stop` | 停止 |
| POST | `/api/projects/:id/restart` | 重启（stop → 等端口释放 → start） |
| POST | `/api/projects/:id/update` | 更新（git / command / release） |
| GET | `/api/projects/:id/logs?lines=200` | 最近 N 行日志 |
| POST | `/api/update-all` | 批量更新（顺序执行，逐个回显） |
| POST | `/api/scan` | 扫描目录发现新项目（见 6.3） |
| GET | `/api/inspect?path=` | 识别单个目录的启动方式 / 端口 / 更新方式 |
| GET | `/api/browse?path=` | 文件夹选择器（只列目录，不读文件） |
| GET | `/api/health` | 管理器自身健康 |

### 6.2 关键响应示例

`GET /api/projects`：

```json
{
  "projects": [
    {
      "id": "libretv",
      "name": "LibreTV",
      "kind": "node-service",
      "running": true,
      "port": 8090,
      "url": "http://127.0.0.1:8090",
      "branch": "main",
      "dirty": false,
      "behind": 3,
      "updatable": true,
      "pid": 51392,
      "uptimeSec": 3600,
      "lastError": null
    }
  ]
}
```

`POST /api/projects/:id/start`：

```json
{ "ok": true, "state": "starting", "message": "已启动，等待端口就绪" }
```

启动是异步的（Next.js 要几十秒）。API 立即返回 `starting`，前端靠轮询 `/api/projects` 看 `running` 翻转。

错误响应统一：

```json
{ "ok": false, "error": "PORT_IN_USE", "message": "端口 8090 已被占用 (PID 51392)" }
```

### 6.3 添加监测项目（扫描 + 识别 + 写盘）

开源用户最常见的卡点是"不知道 registry.json 怎么写"。看板提供一条完整的添加路径：

```
[添加项目] → 浏览/输入目录 → 自动识别 → 表单确认 → POST /api/projects → 写 registry.json
```

**目录识别（`GET /api/inspect`）** 只做建议，不自动保存：

| 线索 | 识别结果 |
|---|---|
| `start.bat` / `start.cmd` / `start.vbs` / `start.ps1` / `run.*` / `dev.*` | 启动命令（Windows 用 `cmd.exe /c`，`.ps1` 走 `powershell -File`） |
| `package.json` 的 `scripts.start` / `dev` / `serve` | `npm start` / `npm run dev`（Windows 包一层 `cmd.exe /c`） |
| 与目录同名的 `.exe`，或唯一的 `.exe` | 直接运行该程序 |
| `*.jar` | `java -jar` |
| `main.py` / `app.py` / `server.py` / `manage.py` | `python ...` |
| `.env` 的 `PORT`、`config.json` 的 `listen`、Spring 的 `server.port`、Vite/Next 的 `port` | 端口建议 |
| `.git` | 更新方式建议 `git`，否则 `none` |
| `package.json` / `pyproject.toml` / `project.godot` / `pom.xml` / `go.mod` … | kind 建议 |

**扫描（`POST /api/scan`）** 遍历根目录（默认 `~/Desktop`，最多 2 层），跳过 `node_modules`、`.git`、隐藏目录等，返回候选并标记 `managed`（已在 registry 里的显示"已添加"）。扫描**不写盘**，避免把临时目录误纳管。

**写盘（`POST /api/projects`）** 的约束：

- 归一化层（`src/api/manage.js`）补默认值：`startupTimeoutMs=120000`、`update.strategy=none`、端口→`url`、端口→`stop.strategy=port`；
- 最终仍交给 `validateRegistry()`：id 格式、目录存在、同名/同目录去重、端口唯一、start/stop/update 结构，全部复用同一套规则；
- 路径按用户输入原样保存（支持 `~` / `${ENV}`），只在检查时展开；
- `saveRegistry()` 原子写（临时文件 + rename），写坏不会留下半截 JSON；
- 只改 `data/registry.json`，**绝不创建、修改或删除被管项目的文件**。

**移除（`DELETE /api/projects/:id`）** 只删除 registry 条目，二次确认文案明确"不会删除任何文件"；管理器自身（`manager`）拒绝移除。

**目录浏览（`GET /api/browse`）** 为浏览器补上"选择文件夹"能力（网页拿不到本地绝对路径）：只返回目录名，跳过 `node_modules`、`AppData` 等重目录，不读取文件内容。由于它会暴露目录结构，CORS 从 `*` 收紧为"仅本机来源 + `file://`"。

---

## 7. 看板界面

单页 `public/index.html`，原生 JS。布局：

```
┌──────────────────────────────────────────────────────────────┐
│  github_project_initiator   [+ 添加项目] [全部启动] [全部停止] [批量更新] │
├──────────────────────────────────────────────────────────────┤
│ ┌────────────┐ ┌────────────┐ ┌────────────┐ ┌────────────┐  │
│ │ LibreTV    │ │ gpp        │ │ AutoTestHub│ │ qoder2api  │  │
│ │ ● 运行中   │ │ ● 运行中   │ │ ● 运行中   │ │ ● 运行中   │  │
│ │ :8090 ↓3   │ │ :3000      │ │ :8686:5173 │ │ :8790      │  │
│ │ [停止][重启]│ │ [停止][重启]│ │ [停止][重启]│ │ [停止][重启]│  │
│ │ [更新]     │ │ [更新]     │ │ [更新]     │ │ 手动更新   │  │
│ └────────────┘ └────────────┘ └────────────┘ └────────────┘  │
│ ┌────────────┐ ┌────────────┐ ┌────────────┐                 │
│ │ wb2api     │ │ REA        │ │ 2048       │                 │
│ │ ● 运行中   │ │ ○ 未运行   │ │ ○ 未运行   │                 │
│ │ :7863      │ │ CLI 工具   │ │ 桌面程序   │                 │
│ └────────────┘ └────────────┘ └────────────┘                 │
└──────────────────────────────────────────────────────────────┘
```

设计要点：
- 卡片显示：状态圆点、端口、git 分支、`↓N` 落后数、运行时长
- 每 3 秒轮询一次 `/api/projects`，只更新变化字段（避免整页重绘）
- 点击卡片展开最近 20 行日志（折叠面板，不跳页）
- 无端口项目（2048、Grimoire-Echoes、REA）不显示 URL，"运行中"靠进程名探测
- 全部操作有二次确认的只有"全部停止"（会杀 6 个正在跑的服务）和"移除项目"
- 顶栏"添加项目"打开弹窗：目录浏览 → 扫描候选 → 自动预填 → 确认添加；表单里每个字段都带一句说明，避免用户猜"启动命令该写什么"
- 卡片底部有"移除"：只从看板删除条目，不动项目文件

---

## 8. 项目结构

```
github_project_initiator/
├── README.md
├── docs/
│   └── design.md              ← 本文档
├── src/
│   ├── index.js               # 入口：HTTP 服务 + 定时任务
│   ├── server.js              # 路由与静态资源
│   ├── api/
│   │   ├── projects.js        # 状态聚合 + 启停/更新编排
│   │   ├── manage.js          # 添加/移除项目（归一化 + 写盘）
│   │   ├── inspect.js         # 单目录识别（启动方式/端口/kind）
│   │   ├── scan.js            # 目录扫描（复用 inspect）
│   │   └── browse.js          # 文件夹选择器（只列目录）
│   ├── core/
│   │   ├── registry.js        # registry.json 读写 + 校验
│   │   ├── process.js         # spawn 封装、日志管道
│   │   ├── probe.js           # TCP/进程名探测
│   │   ├── netstat.js         # 端口反查 PID
│   │   └── git.js             # git 命令封装
│   └── util/
│       ├── logger.js
│       └── exec.js            # execFile Promise 化 + 超时
├── public/
│   └── index.html             # 单页看板
├── data/
│   ├── registry.json          # 项目登记表（用户可手改）
│   └── logs/
│       └── <id>.log
├── scripts/
│   ├── install-startup.ps1    # 注册开机自启（可选）
│   └── manager-supervisor.vbs # 守护进程：管理器掉了自动拉起
└── test/
    ├── netstat.test.js        # 端口反查精度（含 :8090 vs :80901）
    ├── probe.test.js          # 三级探测
    └── git.test.js            # --ff-only 行为、脏工作区拒绝
```

---

## 9. 实施计划

> **状态：已全部完成。** 以下各期的验收标准均已在真机验证通过，测试见 `test/`（190 项全过）。

### Phase 0：骨架与配置 ✅

- [x] `git init` + `.gitignore`（忽略 `data/logs/`、`node_modules/`）
- [x] `src/core/registry.js`：读写 + 校验（报错指出具体项目与字段）
- [x] `data/registry.json`：录入 8 个项目
- [x] `src/index.js`：HTTP 服务起在 8780

### Phase 1：状态探测 ✅

- [x] `core/netstat.js`：端口 → PID 列表，`:8090` vs `:80901` 边界有测试
- [x] `core/probe.js`：三级探测（TCP / 进程名 / PID），多来源端口去重
- [x] `api/projects.js`：`GET /api/projects` 聚合
- [x] `core/git.js`：`fetch` + `rev-list` 取 behind 数 + dirty 检测

### Phase 2：启停 ✅

- [x] `core/process.js`：`spawn` + 日志落盘 + `detached`
- [x] `api/lifecycle.js`：start / stop / restart
- [x] 停止策略三级（port / procname / command）+ 软杀 3 秒后强杀
- [x] `startupMatch` 就绪判定 + 端口探测兜底

**实测修正**：`start.vbs` 用 `WScript.Shell.Run(..., 0)` 隐藏窗口启动，启动器拉起后台进程后立即退出。初版把这判为"启动失败"，实际服务已就绪。已改为：启动器退出不判失败，继续等到超时后用端口探测裁决。

**2026-12-16 修正**：无端口的桌面程序改按进程名判就绪，卡死的脚本型启动器在启动失败后回收（见 4.1）；`cmd.exe` 参数里带引号的命令行片段原样传递（见 3.1）。

### Phase 3：更新 ✅

- [x] `core/update.js`：`git pull --ff-only`，脏工作区/detached HEAD/分支不匹配拒绝
- [x] fork 同步：fetch upstream + merge --no-edit，冲突 abort
- [x] `POST /api/update-all`：顺序执行 + 逐个结果

### Phase 4：看板 ✅

- [x] `public/index.html`：卡片布局 + 3 秒轮询 + 增量渲染
- [x] 启停/更新按钮 + 二次确认（仅"全部停止"）
- [x] 日志折叠面板
- [x] 静态服务防目录穿越

### Phase 5：常驻与收尾 ✅

- [x] `scripts/install-startup.ps1`：注册 HKCU 自启 + 守护进程（可选，默认不做）
- [x] `test/` 190 项测试全过
- [x] README 使用说明

### Phase 6：看板内添加项目 ✅

- [x] `api/manage.js`：输入归一化 + 复用 `validateRegistry` + 原子写盘
- [x] `api/inspect.js` / `scan.js`：启动脚本、npm scripts、端口、git 识别
- [x] `api/browse.js`：文件夹选择器（只列目录，不读文件）
- [x] 看板：添加项目弹窗、扫描候选、自动预填、移除按钮
- [x] CORS 收紧为本机来源；`GPI_REGISTRY_FILE` 支持测试/多环境
- [x] `test/manage|scan|server|startable.test.js`：新增 39 项，总计 190 项全过

---

## 10. 已知取舍与风险

| # | 问题 | 取舍 | 后续 |
|---|---|---|---|
| 1 | `taskkill /F` 强杀可能损坏 qoder/wb2api 的状态文件 | 先软杀等 3 秒再强杀 | 若仍出问题，为这两个项目加 `stop.strategy: command` 走项目自己的停止逻辑 |
| 2 | `cmd.exe /c` 启动后管理器拿不到真实 PID | 停止靠端口反查，不靠 PID | 端口被别的程序占用时会误杀。启动时不再拒绝：主服务端口已监听即视为"已在运行"，只补齐缺失的 companions（否则 bot 掉线时无法单独补齐）；停止会连带停掉占用者——与"端口即项目"的探测假设一致，发现误占用需人工确认 |
| 3 | 6 个服务已在运行，是"外部启动"的 | Phase 1 只读探测，Phase 2 起停时对"非我启动的"也能停（端口反查天然支持） | 停止外部启动的服务需用户确认，提示"该服务非本管理器启动" |
| 4 | 非 git 项目无法更新 | 标为手动更新，不自动 init | 用户自行决定是否纳入 git |
| 5 | `netstat` 解析依赖输出格式 | 加边界测试锁定 `:8090` vs `80901` | Windows 版本升级导致格式变化时测试会先失败 |
| 6 | 日志无限增长 | 单文件超 10MB 自动轮转到 `.1` | 暂不接日志清理，量太小 |
| 7 | LibreTV 端口：脚本用 8090，但 `package.json` 的 `dev`/`start` 是 8080 | 以脚本为准（8090），registry 记 8090 | 在卡片上显示脚本实际端口，避免看 `package.json` 的人困惑 |
| 8 | 目录浏览接口会暴露本机目录结构 | 只监听 127.0.0.1；CORS 只放行本机来源与 `file://`；只列目录不读文件 | 若将来要多机访问，必须先加鉴权 |
| 9 | 自动识别是启发式，可能猜错启动方式或端口 | 只预填表单，不自动保存；用户确认后才写盘 | 识别不到时手填，`notes` 里记录端口来源 |
| 10 | 通过看板写 registry 可能写坏 | 归一化 + `validateRegistry` + 原子写；错误逐条返回 | 保留 `registry.example.json` 作为可回退模板 |
| 11 | 项目自带启动脚本会弹浏览器（gpp 的 `start http://localhost:3000`、AutoTestHub 的 `shell.Run "http://localhost:5173"`） | 管理器侧提供等价的无浏览器启动器：`scripts/start-gpp-hidden.cmd`、`scripts/start-autotesthub-hidden.vbs`；不改项目文件 | 新项目接入时若脚本会弹窗，按同样方式加一个管理器侧包装器 |
| 12 | `detached` 启动 `powershell.exe` 时没有控制台，`Start-Process` 会静默失效（退出码 0、什么都不做） | 启动命令必须经 `cmd.exe` 或 `wscript.exe` 包装；`spawnLineReader` 只直接启动 `cmd.exe` / `wscript.exe` / 可执行文件 | 若确实要用 PowerShell 编排，写成 `.ps1` 文件用 `cmd /c powershell -File` 调，别把 `-Command` 作为 detached 启动命令 |
| 13 | `Register-ScheduledTask` 注册登录任务在普通用户下被拒绝（拒绝访问） | 开机自启用 HKCU Run 键 + `scripts/manager-supervisor.vbs`（守护进程，8s 探活，管理器掉线自动拉起），无需管理员 | 若用户坚持用计划任务，需以管理员身份执行安装脚本 |

---

## 11. 后续可扩展（本次不做）

- 项目分组/标签（"游戏"、"工具"、"API 代理"）
- 更一般的启动依赖图（当前 `start.companions` 只覆盖"主服务 → 一层伴随服务"）
- 资源占用监控（CPU/内存，需定期采样，成本高于收益）
- Web 端推送替代轮询（SSE，8 个项目的状态变化频率不值得）
- 更新前自动打 tag / 备份当前 commit SHA，便于回滚
- 与 `gh` CLI 集成查看 PR/Issue（本机未装 gh，且超出"启停更新"范围）

---

## 12. MCP 接入

为方便 ZCode / Claude Desktop / Cursor 等编辑器接入，提供零依赖的 MCP 服务，支持两种传输：

- **Streamable HTTP（推荐）**：管理器进程内直接暴露 `POST /mcp`（无状态 JSON-RPC 2.0），编辑器填 `http://127.0.0.1:8780/mcp` 即可，不需要额外进程；`GPI_MCP=0` 可关闭端点，`GPI_MCP_BASE_URL` 可覆盖内部回环地址（管理器只监听 LAN 地址时用）。
- **stdio**：直接运行 `src/mcp.js`，stdin/stdout 每行一条消息；stdout 只写协议消息，调试信息写 stderr。适合只支持 stdio 子进程的编辑器。
- **协议层复用**：两种传输共用 `src/mcp.js` 里的 `TOOLS` / `handlePayload`；HTTP 传输在 `src/mcp-http.js`，只负责读 body、内容协商和状态码。
- **代理而非内嵌**：两种方式都只做 HTTP 客户端，转发到管理器的 `/api/*`（HTTP 走同进程回环，stdio 走 `GPI_MANAGER_URL`）。管理器的运行期状态（phase / PID / uptime）在管理器进程内存里，另起进程直接 import core 会得到另一份 runtime，和看板状态不一致，因此 MCP 必须先由管理器提供 HTTP 服务。
- **工具**：`list_projects`、`get_project`、`start_project`、`stop_project`、`restart_project`、`update_project`、`read_project_logs`、`manager_status`、`host_stats`。
- **安全**：MCP 继承本机用户权限；管理器无鉴权，默认只监听 `127.0.0.1`；HTTP 端点没有新增监听端口，但同样能启停真实项目，只接可信编辑器。

配置示例、环境变量与故障排查见 [mcp.md](./mcp.md)。

---

## 13. 悬浮球 / 悬浮条（Windows 桌面快捷入口）

看板适合"看全貌"，不适合"随手启停一个项目"。桌面入口把这件事压缩成"悬停看一眼 + 点一下"。

### 13.1 四态状态机

| 形态 | 尺寸 | 内容 | 进入方式 | 退出方式 |
|---|---|---|---|---|
| `Ball`（默认） | 64px 圆 | 内存占用 %（环色随用量：绿/黄/红） | 启动、`—`、模式「球」、热键 | 单击 → `Panel` |
| `Panel` | 420px 宽 | CPU/内存 + 项目列表 + 全部启停 + 模式选择 | 单击球、热键、托盘 | `—` / `Esc` / 热键 → `Ball`；`✕` → `Hidden`；失焦**不**收起 |
| `Bar` | 420px 宽 | 同 `Panel` | 模式「条」、托盘 | 失焦**不**收起；`—` → `Ball`；`✕` → `Hidden` |
| `Hidden` | — | 只剩托盘图标 | `✕`、模式「隐」、托盘 | 热键/托盘 → 上次形态 |

- **球是默认形态**，框是球的展开态，条是常驻形态；右下角「球 / 条 / 隐」与球联动，当前形态高亮。
- **悬停气泡**：球形态下 `MouseEnter` 在球旁浮出 `CPU x% · 内存 y%`，气泡是 `WS_EX_NOACTIVATE` 的独立窗口，不抢焦点、不触发失焦收起。
- **点击与拖动**：按下后位移超过 4px 视为拖动（只移动位置），否则视为单击（展开面板）。
- **展开位置**：从球展开时按球所在屏幕象限贴角（右下角的球 → 面板右下角对齐），视觉上是"球在原地展开"，而不是跳到上次面板的位置；取屏幕时按球的位置判断，避免窗口先改尺寸后跨屏误判。
- **整框可拖**：容器、标题、统计、行区、底栏、行内文字都挂了拖动（按钮保持点击语义）；拖到哪，收回球时就回到哪——球与面板共用一个锚点。

### 13.2 数据与刷新

- 球形态只轮询 `/api/host`（CPU/内存），展开后才额外拉 `/api/projects`；隐藏时完全不轮询。
- 操作结果写 `%APPDATA%\gpi-floatloat.log`；位置与上次形态写 `settings.json`。
- 位置做**屏幕范围校验**：换屏/改分辨率导致坐标落到可视区外时，自动回到右下角；面板因行数变化而变高后，会夹回工作区内。

### 13.3 技术选型

- 单个 `.cs` 用系统自带 `csc.exe` 编成约 30 KB 的 exe（WinForms + .NET Framework 4.x），不引入 Electron、不需要 npm 依赖、不联网。
- 对比：Electron 多 150 MB 且启动慢；PowerShell 常驻内存更高、启动约 1 秒；Edge `--app` 仍吃 150–300 MB，且置顶要靠额外 Win32 调用。
- **球的渲染**：球形态用分层窗口（`WS_EX_LAYERED` + `UpdateLayeredWindow`，32bpp per-pixel alpha），圆外完全透明；不再依赖 1 位 Region 掩码，也就没有窗口边框/背景色描边，边缘是抗锯齿的。切到面板/条形态时移除 `WS_EX_LAYERED`，回到普通窗口 + 圆角 Region。
- **只做客户端**：状态与动作全部走现有 `/api/projects` 与 `/api/projects/:id/{start,stop,restart}`，后端零改动；运行期状态只有管理器进程自己知道，桌面端不重复实现探测。
- **测试钩子**：`--selftest`（只读验证）与 `--action <id> <action>`（与按钮同一动作通道）让链路可无人值守验证；`--show` / `--pin` 便于截图调试。

构建与使用说明见 [floatbar.md](./floatbar.md)。
