/**
 * MCP（Model Context Protocol）stdio 服务。
 *
 * 职责：把编辑器（ZCode / Claude Desktop / Cursor 等）的 MCP 请求代理到
 * 本机管理器的 HTTP API，让编辑器能查看和操作纳管项目。
 *
 * 为什么是代理而不是直接 import core：
 *   管理器的运行期状态（phase / PID / uptime）保存在管理器进程内存里；
 *   MCP 由编辑器另起进程，直接调用 core 会得到另一份 runtime，和看板各说各话。
 *   所以这里只做 HTTP 客户端，管理器必须先运行。
 *
 * 协议：JSON-RPC 2.0，stdin/stdout 每行一条 JSON（换行分隔）。
 * stdout 只能写协议消息；调试/错误一律写 stderr。
 */

import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { VERSION } from './core/registry.js';

/** 支持的 MCP 协议版本：客户端传这些版本时原样回显，其他版本回落到首个稳定版 */
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';

/**
 * 管理器地址。
 *
 * GPI_MANAGER_URL 优先（测试/多实例用）；否则跟随 GPI_PORT，默认 8780。
 * 去掉末尾斜杠，拼接路径时避免出现双斜杠。
 */
const MANAGER_URL = (process.env.GPI_MANAGER_URL || `http://127.0.0.1:${process.env.GPI_PORT || 8780}`)
  .replace(/\/+$/, '');

/**
 * 各类操作的 HTTP 超时。
 *
 * 读操作保持短超时，避免编辑器卡住；
 * 启停/更新本身就是慢操作（更新可能包含 git pull、安装依赖、构建），按最坏情况给足。
 */
const TIMEOUT_MS = {
  read: 20 * 1000,
  start: 360 * 1000,
  stop: 120 * 1000,
  restart: 420 * 1000,
  update: 960 * 1000,
};

/** 项目 id 的合法格式：大小写不敏感，直接用于 URL encode */
const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/i;

/**
 * JSON-RPC 协议层错误。
 *
 * 工具执行失败走 tools/call 的 isError 内容，只有协议/参数错误才抛这个。
 */
class RpcError extends Error {
  /**
   * @param {number} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
  }
}

const PROJECT_ID_SCHEMA = {
  type: 'string',
  pattern: '^[a-z0-9][a-z0-9-]*$',
  description: '项目 id（大小写不敏感，只允许字母、数字和连字符）',
};

/** 工具清单：名字、参数、读写属性与用途 */
const TOOLS = [
  {
    name: 'list_projects',
    title: '列出项目',
    description: '列出本机纳管的所有项目及运行状态。只读操作；管理器必须运行（默认 http://127.0.0.1:8780）。',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    annotations: { title: '列出项目', readOnlyHint: true },
  },
  {
    name: 'get_project',
    title: '查看项目详情',
    description: '查看单个项目的详细状态（端口、PID、git、错误等）。只读操作；管理器必须运行。',
    inputSchema: {
      type: 'object',
      properties: { id: PROJECT_ID_SCHEMA },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { title: '查看项目详情', readOnlyHint: true },
  },
  {
    name: 'start_project',
    title: '启动项目',
    description: '启动指定项目。写操作，会真实启动本机进程；管理器必须运行。',
    inputSchema: {
      type: 'object',
      properties: { id: PROJECT_ID_SCHEMA },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { title: '启动项目' },
  },
  {
    name: 'stop_project',
    title: '停止项目',
    description: '停止指定项目。写操作，可能终止本机进程；管理器必须运行。',
    inputSchema: {
      type: 'object',
      properties: { id: PROJECT_ID_SCHEMA },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { title: '停止项目', destructiveHint: true },
  },
  {
    name: 'restart_project',
    title: '重启项目',
    description: '重启指定项目（先停止再启动）。写操作，可能终止并重新拉起本机进程；管理器必须运行。',
    inputSchema: {
      type: 'object',
      properties: { id: PROJECT_ID_SCHEMA },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { title: '重启项目', destructiveHint: true },
  },
  {
    name: 'update_project',
    title: '更新项目',
    description: '更新指定项目（git pull / fork 同步等）。写操作，可能耗时数分钟；管理器必须运行。',
    inputSchema: {
      type: 'object',
      properties: { id: PROJECT_ID_SCHEMA },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { title: '更新项目', destructiveHint: true },
  },
  {
    name: 'read_project_logs',
    title: '读取项目日志',
    description: '读取指定项目最近的日志。只读操作；管理器必须运行。',
    inputSchema: {
      type: 'object',
      properties: {
        id: PROJECT_ID_SCHEMA,
        lines: {
          type: 'integer',
          minimum: 1,
          maximum: 1000,
          default: 200,
          description: '读取的行数（1-1000，默认 200）',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { title: '读取项目日志', readOnlyHint: true },
  },
  {
    name: 'manager_status',
    title: '管理器状态',
    description: '查看项目管理器自身的健康状态（版本、平台、运行时长）。只读操作；管理器必须运行。',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    annotations: { title: '管理器状态', readOnlyHint: true },
  },
  {
    name: 'host_stats',
    title: '本机资源',
    description: '查看本机 CPU / 内存 / 磁盘 / GPU 摘要。只读操作；管理器必须运行。',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    annotations: { title: '本机资源', readOnlyHint: true },
  },
];

/**
 * 判断 fetch 异常是否由超时导致。
 *
 * Node 的 AbortSignal.timeout 在不同版本/底层实现下可能表现为
 * TimeoutError 或 AbortError，原因也可能包在 cause 里，所以逐层检查。
 *
 * @param {any} err
 * @returns {boolean}
 */
function isTimeoutError(err) {
  return (
    err?.name === 'TimeoutError' ||
    err?.name === 'AbortError' ||
    err?.code === 'ABORT_ERR' ||
    err?.cause?.name === 'TimeoutError' ||
    err?.cause?.name === 'AbortError' ||
    err?.cause?.code === 'ABORT_ERR'
  );
}

/**
 * 创建一个调管理器 HTTP API 的客户端。
 *
 * 网络不通与超时都转成人话错误，方便在编辑器里直接看到原因。
 * 做成工厂是为了让 HTTP 传输按请求动态决定回环地址（Host/环境变量），
 * 而 stdio 传输继续用固定的 MANAGER_URL。
 *
 * @param {string} baseUrl
 * @returns {(pathname: string, options?: { method?: string, timeoutMs?: number }) => Promise<any>}
 */
export function createManagerClient(baseUrl) {
  const root = String(baseUrl).replace(/\/+$/, '');

  return async function managerRequest(
    pathname,
    { method = 'GET', timeoutMs = TIMEOUT_MS.read } = {},
  ) {
    const url = `${root}${pathname}`;
    let response;
    try {
      response = await fetch(url, { method, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      if (isTimeoutError(err)) {
        throw new Error(`请求超时（${timeoutMs} 毫秒）：${method} ${url}`);
      }
      throw new Error(`无法连接项目管理器（${root}），请先运行 node src/index.js`);
    }

    let text;
    try {
      text = await response.text();
    } catch (err) {
      if (isTimeoutError(err)) {
        throw new Error(`请求超时（${timeoutMs} 毫秒）：${method} ${url}`);
      }
      throw new Error(`读取管理器响应失败：${err?.message ?? err}`);
    }

    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        // 非 JSON 响应交给下面统一报错，保留原始文本用于排查
      }
    }

    if (!response.ok) {
      const detail = data?.message || data?.error || text || response.statusText || '未知错误';
      throw new Error(`管理器返回 HTTP ${response.status}：${detail}`);
    }
    if (data === null) {
      throw new Error(`管理器返回了无法解析的响应（HTTP ${response.status}）`);
    }
    return data;
  };
}

/** stdio 传输默认的管理器客户端 */
const managerRequest = createManagerClient(MANAGER_URL);

/**
 * 格式化百分比。
 *
 * @param {any} value 0-1 的小数
 * @returns {string}
 */
function formatPercent(value) {
  return Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '未知';
}

/**
 * 格式化字节数。
 *
 * @param {any} bytes
 * @returns {string}
 */
function formatGiB(bytes) {
  return Number.isFinite(bytes) ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : '未知';
}

/**
 * 格式化项目列表的一行。
 *
 * @param {any} project
 * @returns {string}
 */
function formatProjectLine(project) {
  const status = project.degraded ? '部分运行' : project.running ? '运行中' : '未运行';
  const ports = Array.isArray(project.openPorts) && project.openPorts.length > 0
    ? project.openPorts.join(', ')
    : '无';
  const version = project.version ? `v${String(project.version).replace(/^v/i, '')}` : 'v未知';
  return `- [${status}] ${project.name} (${project.id}) · ${project.kind} · ports: ${ports} · ${version} · 错误：${project.lastError ?? '无'}`;
}

/**
 * 生成本机资源摘要（完整 JSON 附在后面）。
 *
 * @param {any} data
 * @returns {string}
 */
function formatHostSummary(data) {
  const cpu = data?.cpu ?? {};
  const memory = data?.memory ?? {};
  const disks = Array.isArray(data?.disks) ? data.disks : [];
  const gpus = Array.isArray(data?.gpus) ? data.gpus : [];

  const diskText = disks.length > 0
    ? disks.map((d) => `${d.label ?? d.mount ?? '?'} ${formatPercent(d.usage)}`).join('，')
    : '无数据';
  const gpuText = gpus.length > 0
    ? gpus.map((g) => `${g.name ?? '未知 GPU'}${Number.isFinite(g.util) ? ` ${formatPercent(g.util)}` : ''}`).join('，')
    : '无数据';

  return [
    `主机：${data?.hostname ?? '未知'}（${data?.platform ?? '未知'}）`,
    `CPU：${formatPercent(cpu.usage)}，${cpu.cores ?? '?'} 核${cpu.model ? `，${cpu.model}` : ''}`,
    `内存：${formatGiB(memory.usedBytes)} / ${formatGiB(memory.totalBytes)}（${formatPercent(memory.usage)}）`,
    `磁盘：${diskText}`,
    `GPU：${gpuText}`,
  ].join('\n');
}

/**
 * 读取必填的项目 id 参数。
 *
 * @param {any} args
 * @returns {string}
 */
function requireProjectId(args) {
  const id = args?.id;
  if (typeof id !== 'string' || !PROJECT_ID_PATTERN.test(id)) {
    throw new RpcError(-32602, '参数错误：id 必须匹配 ^[a-z0-9][a-z0-9-]*$');
  }
  return id;
}

/** tools/call 成功结果 */
function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

/** tools/call 失败结果（MCP 工具错误，不是 JSON-RPC 错误） */
function errorResult(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

/**
 * 处理 tools/call。
 *
 * @param {any} params
 * @returns {Promise<any>}
 */
async function callTool(params, request = managerRequest) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new RpcError(-32602, '参数错误：tools/call 的 params 必须是对象');
  }
  const name = params.name;
  if (typeof name !== 'string' || name.length === 0) {
    throw new RpcError(-32602, '参数错误：缺少工具名 name');
  }
  const args = params.arguments ?? {};
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new RpcError(-32602, '参数错误：arguments 必须是对象');
  }

  try {
    switch (name) {
      case 'list_projects': {
        const data = await request('/api/projects');
        const projects = Array.isArray(data?.projects) ? data.projects : [];
        const running = projects.filter((p) => p.running).length;
        const lines = [
          `共 ${projects.length} 个项目，运行中 ${running} 个：`,
          ...projects.map(formatProjectLine),
        ];
        return textResult(lines.join('\n'));
      }

      case 'get_project': {
        const id = requireProjectId(args);
        const data = await request(`/api/projects/${encodeURIComponent(id)}`);
        return textResult(JSON.stringify(data, null, 2));
      }

      case 'start_project': {
        const id = requireProjectId(args);
        const data = await request(`/api/projects/${encodeURIComponent(id)}/start`, {
          method: 'POST',
          timeoutMs: TIMEOUT_MS.start,
        });
        if (data?.ok === false) return errorResult(`操作失败：${data.message ?? '管理器拒绝了启动请求'}`);
        return textResult(data?.message ?? '启动请求已完成');
      }

      case 'stop_project': {
        const id = requireProjectId(args);
        const data = await request(`/api/projects/${encodeURIComponent(id)}/stop`, {
          method: 'POST',
          timeoutMs: TIMEOUT_MS.stop,
        });
        if (data?.ok === false) return errorResult(`操作失败：${data.message ?? '管理器拒绝了停止请求'}`);
        return textResult(data?.message ?? '停止请求已完成');
      }

      case 'restart_project': {
        const id = requireProjectId(args);
        const data = await request(`/api/projects/${encodeURIComponent(id)}/restart`, {
          method: 'POST',
          timeoutMs: TIMEOUT_MS.restart,
        });
        if (data?.ok === false) return errorResult(`操作失败：${data.message ?? '管理器拒绝了重启请求'}`);
        return textResult(data?.message ?? '重启请求已完成');
      }

      case 'update_project': {
        const id = requireProjectId(args);
        const data = await request(`/api/projects/${encodeURIComponent(id)}/update`, {
          method: 'POST',
          timeoutMs: TIMEOUT_MS.update,
        });
        const output = data?.output ? String(data.output).slice(-4000) : '';
        if (data?.ok === false) {
          const text = `操作失败：${data.message ?? '更新失败'}${output ? `\n\n${output}` : ''}`;
          return errorResult(text);
        }
        const text = `${data?.message ?? '更新完成'}${output ? `\n\n${output}` : ''}`;
        return textResult(text);
      }

      case 'read_project_logs': {
        const id = requireProjectId(args);
        let lines = 200;
        if (args.lines !== undefined) {
          if (!Number.isInteger(args.lines) || args.lines < 1 || args.lines > 1000) {
            throw new RpcError(-32602, '参数错误：lines 必须是 1-1000 的整数');
          }
          lines = args.lines;
        }
        const data = await request(`/api/projects/${encodeURIComponent(id)}/logs?lines=${lines}`);
        const logLines = Array.isArray(data?.lines) ? data.lines : [];
        return textResult(logLines.length > 0 ? logLines.join('\n') : '（无日志）');
      }

      case 'manager_status': {
        const data = await request('/api/health');
        return textResult(JSON.stringify(data, null, 2));
      }

      case 'host_stats': {
        const data = await request('/api/host');
        return textResult(`${formatHostSummary(data)}\n\n${JSON.stringify(data, null, 2)}`);
      }

      default:
        return errorResult(`未知工具：${name}`);
    }
  } catch (err) {
    if (err instanceof RpcError) throw err;
    return errorResult(err.message);
  }
}

/**
 * 分发一个 JSON-RPC 方法。
 *
 * @param {string} method
 * @param {any} params
 * @returns {Promise<any>}
 */
async function dispatch(method, params, request = managerRequest) {
  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
        ? requested
        : DEFAULT_PROTOCOL_VERSION;
      return {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'project-manager', version: VERSION },
        instructions:
          '项目管理器 MCP：列出/查看/启停/重启/更新本机纳管项目、读取日志。管理器需先运行：node src/index.js（默认 http://127.0.0.1:8780）。',
      };
    }

    case 'ping':
      return {};

    case 'tools/list':
      return { tools: TOOLS };

    case 'tools/call':
      return await callTool(params, request);

    case 'resources/list':
      return { resources: [] };

    case 'prompts/list':
      return { prompts: [] };

    case 'logging/setLevel':
      return {};

    default:
      throw new RpcError(-32601, `未知方法：${method}`);
  }
}

/**
 * 写一条协议消息到 stdout。
 *
 * 不用 console.log：console.log 会经过格式化且可能被重定向，
 * 这里必须保证 stdout 的每一行都是合法 JSON。
 *
 * @param {any} message
 */
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/**
 * 处理单条 JSON-RPC 消息，返回响应对象；通知返回 null。
 *
 * @param {any} message
 * @param {(pathname: string, options?: any) => Promise<any>} [request]
 * @returns {Promise<any|null>}
 */
export async function handleMessage(message, request = managerRequest) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: '无效请求' } };
  }

  const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
  const id = message.id ?? null;

  if (!hasId) {
    // 通知（如 notifications/initialized）不需要回复
    return null;
  }

  if (typeof message.method !== 'string' || message.method.length === 0) {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: '无效请求：缺少 method' } };
  }

  try {
    const result = await dispatch(message.method, message.params ?? {}, request);
    return { jsonrpc: '2.0', id, result };
  } catch (err) {
    if (err instanceof RpcError) {
      return { jsonrpc: '2.0', id, error: { code: err.code, message: err.message } };
    }
    process.stderr.write(`[mcp] 请求处理异常：${err?.stack ?? err}\n`);
    return { jsonrpc: '2.0', id, error: { code: -32603, message: `内部错误：${err?.message ?? err}` } };
  }
}

/**
 * 处理一条或多条 JSON-RPC 消息（支持 batch）。
 *
 * @param {any} payload
 * @param {(pathname: string, options?: any) => Promise<any>} [request]
 * @returns {Promise<any|null>} 通知只返回 null；batch 返回响应数组
 */
export async function handlePayload(payload, request = managerRequest) {
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: '无效请求' } };
    }
    const responses = [];
    for (const message of payload) {
      const response = await handleMessage(message, request);
      if (response) responses.push(response);
    }
    return responses.length > 0 ? responses : null;
  }
  return handleMessage(payload, request);
}

/**
 * 处理一行输入。
 *
 * @param {string} line
 */
async function handleLine(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败' } });
    return;
  }

  const response = await handlePayload(message);
  if (response) send(response);
}

/**
 * 请求处理队列：保证逐条处理、响应顺序与输入顺序一致。
 *
 * 管理器的启停/更新是慢操作，多个请求并发处理会让状态互相踩踏，
 * 串行执行也符合编辑器的调用习惯。
 */
let queue = Promise.resolve();

/**
 * 把一行请求排进串行队列。
 *
 * @param {string} line
 */
function enqueueLine(line) {
  queue = queue
    .then(() => handleLine(line))
    .catch((err) => {
      process.stderr.write(`[mcp] 队列异常：${err?.stack ?? err}\n`);
    });
}

/**
 * 启动 stdio 服务。
 */
function main() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (trimmed) enqueueLine(trimmed);
  });

  rl.on('close', () => {
    // stdin 关闭：等队列里最后几条请求处理完、stdout 刷干净再退出，避免丢掉响应
    queue.finally(() => {
      process.stdout.write('', () => process.exit(0));
    });
  });
}

// 只有直接运行 src/mcp.js 时才启动 stdio 服务；被 server.js import 时只导出协议层，
// 不能抢占管理器的 stdin，也不能重复注册进程级错误处理。
const isMain =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  // 单个请求的异常已在 handleLine 内兜底；这里只做最后一道记录，不退出进程
  process.on('uncaughtException', (err) => {
    process.stderr.write(`[mcp] 未捕获异常：${err?.stack ?? err}\n`);
  });
  process.on('unhandledRejection', (err) => {
    process.stderr.write(`[mcp] 未处理拒绝：${err?.stack ?? err}\n`);
  });

  main();
}
