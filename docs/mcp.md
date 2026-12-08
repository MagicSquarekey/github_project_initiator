# MCP 接入

本项目管理器自带零依赖的 MCP（Model Context Protocol）接入，让 ZCode、Claude Desktop、Cursor 等支持 MCP 的编辑器直接查看和操作本机纳管的项目。

## 两种接入方式

| 方式 | 地址 / 命令 | 适用 |
|---|---|---|
| **HTTP（推荐）** | `http://127.0.0.1:8780/mcp` | ZCode 等支持 Streamable HTTP 的编辑器；管理器启动即生效，不需要额外进程 |
| **stdio** | `node src/mcp.js` | 只支持 stdio 子进程的编辑器（Claude Desktop、Cursor 等） |

两种方式暴露同一套 9 个工具，内部都代理到管理器的 HTTP API。

## 是什么

- HTTP：管理器进程内的 `POST /mcp`，无状态 JSON-RPC 2.0；不需要新增端口，也不需要另起进程。
- stdio：编辑器作为子进程拉起 `src/mcp.js`，stdin/stdout 每行一条 JSON-RPC 2.0 消息。
- 提供 9 个工具：列出/查看项目、启停/重启/更新项目、读取日志、查看管理器状态和本机资源。

## 为什么是代理

两种接入都**不直接 import 管理器的 core 模块**，而是作为 HTTP 客户端代理到管理器的 `/api/*`：HTTP 端点走同进程回环，stdio 进程走 `GPI_MANAGER_URL`。

原因是管理器的运行期状态（`phase`、PID、启动时长等）保存在管理器进程内存里。stdio 由编辑器另起一个进程，如果直接调用 core，会得到另一份独立的 runtime，和看板显示的状态各说各话。

因此：**使用 MCP 前必须先启动管理器**，否则工具调用会提示无法连接。

```bash
# 启动管理器（二选一）
node src/index.js
npm start
```

## HTTP 接入（推荐 ZCode）

管理器启动后自带 Streamable HTTP MCP 端点：`POST http://127.0.0.1:8780/mcp`（无状态 JSON-RPC 2.0）。

在 `~/.zcode/cli/config.json` 的 `mcp.servers` 下增加：

```json
"project-manager": {
  "type": "http",
  "url": "http://127.0.0.1:8780/mcp",
  "timeoutMs": 1200000
}
```

不需要额外进程，管理器在运行端点就在。改完**重载 MCP 或重启 ZCode**，新工具才会出现。
`timeoutMs` 仍建议 1200000：`update_project` 的服务端超时是 960 秒。

> 管理器只监听 LAN 地址（`GPI_HOST` 不含 127.0.0.1）时，MCP 内部回环可能连不上：
> 设置 `GPI_MCP_BASE_URL=http://<管理器实际地址>:8780`，或在 `GPI_HOST` 里保留 127.0.0.1。

## ZCode 配置（stdio，可选）

如果编辑器只支持 stdio，编辑 `~/.zcode/cli/config.json`（Windows 通常是 `C:\Users\<用户名>\.zcode\cli\config.json`），在 `mcp.servers` 下增加：

```json
"project-manager": {
  "type": "stdio",
  "command": "C:\\Program Files\\nodejs\\node.exe",
  "args": ["E:\\VibeCoding\\MagicSquareKey\\github_project_initiator\\src\\mcp.js"],
  "env": { "GPI_MANAGER_URL": "http://127.0.0.1:8780" },
  "timeoutMs": 1200000
}
```

`timeoutMs` 建议给到 1200000（20 分钟）：`update_project` 的服务端超时是 960 秒，编辑器侧超时必须不小于它。

改完配置后需要**重启 ZCode 或重载 MCP**（具体入口以当前版本为准），新工具才会出现。

## 通用 mcpServers 配置（Claude Desktop / Cursor 等）

大多数编辑器使用 `mcpServers` 字段。以 Windows 为例：

```json
{
  "mcpServers": {
    "project-manager": {
      "command": "node",
      "args": ["E:/VibeCoding/MagicSquareKey/github_project_initiator/src/mcp.js"],
      "env": { "GPI_MANAGER_URL": "http://127.0.0.1:8780" }
    }
  }
}
```

常见位置：

- Claude Desktop：`%APPDATA%\Claude\claude_desktop_config.json`
- Cursor：项目内 `.cursor/mcp.json` 或全局 MCP 配置

把上面的配置合并进已有 JSON（不要覆盖其他服务器），保存后重启对应编辑器。

## 工具清单

| 工具 | 参数 | 读写 | 用途 |
|---|---|---|---|
| `list_projects` | 无 | 只读 | 列出所有项目及运行状态 |
| `get_project` | `id`（必填） | 只读 | 查看单个项目的详细状态 |
| `start_project` | `id`（必填） | 写 | 启动项目 |
| `stop_project` | `id`（必填） | 写（破坏性） | 停止项目 |
| `restart_project` | `id`（必填） | 写（破坏性） | 重启项目 |
| `update_project` | `id`（必填） | 写（破坏性） | 更新项目，可能耗时数分钟 |
| `read_project_logs` | `id`（必填）、`lines`（可选，1-1000，默认 200） | 只读 | 读取项目最近日志 |
| `manager_status` | 无 | 只读 | 查看管理器健康状态 |
| `host_stats` | 无 | 只读 | 查看本机 CPU/内存/磁盘/GPU 摘要 |

`id` 必须匹配 `^[a-z0-9][a-z0-9-]*$`（大小写不敏感）。

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `GPI_MANAGER_URL` | `http://127.0.0.1:${GPI_PORT || 8780}` | stdio 代理的管理器地址，优先级最高 |
| `GPI_PORT` | `8780` | 未设置 `GPI_MANAGER_URL` 时参与拼默认地址 |
| `GPI_MCP` | 未设置（启用） | 设为 `0` 关闭 HTTP `/mcp` 端点 |
| `GPI_MCP_BASE_URL` | 按 Host / `127.0.0.1:${GPI_PORT || 8780}` | HTTP MCP 内部回环地址覆盖（只监听 LAN 地址时用） |

请求超时：读操作 20 秒；`start_project` 360 秒；`stop_project` 120 秒；`restart_project` 420 秒；`update_project` 960 秒。

## 安全说明

- HTTP `/mcp` 只在管理器进程内提供，没有新增监听端口；stdio 服务继承启动它的用户权限，没有额外沙箱。
- `stop_project` / `restart_project` / `update_project` 会**真实操作本机项目**（终止进程、改工作区、拉取代码），调用前请确认对象。
- 只把 MCP 接入可信编辑器；任何能访问 `/mcp`（HTTP）或启动该进程（stdio）的客户端都能调用全部工具。
- 管理器没有鉴权，默认只监听 `127.0.0.1`。不要随意用 `GPI_HOST=0.0.0.0` 暴露到局域网；确需跨机访问时务必配防火墙和可信网络。
- MCP 的 stdout 只输出 JSON-RPC 协议消息；调试信息都在 stderr。

## 故障排查

**工具报错：无法连接项目管理器（http://127.0.0.1:8780），请先运行 node src/index.js**

管理器没启动。先执行 `node src/index.js`，确认 `curl http://127.0.0.1:8780/api/health` 有 JSON 返回。

**管理器端口不是 8780**

在 MCP 配置的 `env` 里显式设置 `GPI_MANAGER_URL`，例如：

```json
"env": { "GPI_MANAGER_URL": "http://127.0.0.1:9000" }
```

**ZCode 里看不到这些工具**

1. 确认配置写在 `mcp.servers` 下且 JSON 语法合法；
2. HTTP 方式确认 `url` 是 `http://127.0.0.1:8780/mcp`，且管理器已启动；
3. stdio 方式确认 `command` 指向的 `node.exe` 路径存在（可直接在终端执行验证）；
4. 修改配置后重启 ZCode / 重载 MCP。

**HTTP `/mcp` 返回 404**

管理器版本不含 HTTP MCP 端点，或设置了 `GPI_MCP=0`。确认已重启到最新代码，且环境变量里没有 `GPI_MCP=0`。

**`update_project` 超时**

确认编辑器配置的 `timeoutMs` 不小于 1200000；服务端自身超时为 960 秒。

**手动冒烟测试**

直接运行 `node src/mcp.js`，然后粘贴一行初始化请求（stdout 会返回一行 JSON）：

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}
```

再输入 `{"jsonrpc":"2.0","id":2,"method":"tools/list"}` 可查看工具清单。按 `Ctrl+D`（Windows 为 `Ctrl+Z` 回车）结束输入。
