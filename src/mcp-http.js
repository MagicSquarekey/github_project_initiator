/**
 * MCP Streamable HTTP 传输。
 *
 * 与管理器同进程：`POST /mcp`，JSON-RPC 2.0，无状态，不需要额外拉起进程。
 * 工具实现复用 src/mcp.js 导出的 handlePayload；工具内部通过回环 HTTP
 * 调管理器自己的 /api/*，这样 runtime 状态（phase/PID/uptime）与看板完全一致。
 *
 * 为什么不做成独立进程：ZCode 等编辑器直接填 URL 就能接，管理器启动即生效；
 * stdio 版本（src/mcp.js 直接运行）继续保留给只支持 stdio 的编辑器。
 */

import { MANAGER_PORT } from './core/registry.js';
import { createManagerClient, handlePayload } from './mcp.js';

const MAX_BODY_BYTES = 1024 * 1024;

/**
 * 选择回环地址。
 *
 * - `GPI_MCP_BASE_URL` 优先（管理器只监听 LAN 地址、127.0.0.1 不可达时用）；
 * - Host 是本机回环时用它（测试随机端口、ZCode 的 8780 都走这里）；
 * - 否则回落到 `127.0.0.1:<端口>`。
 *
 * 不直接信任任意 Host：避免 MCP 端点被用来请求内网其他服务。
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {string}
 */
function resolveBaseUrl(req) {
  const override = process.env.GPI_MCP_BASE_URL;
  if (override) return override.replace(/\/+$/, '');

  const host = String(req.headers.host || '');
  if (/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host)) {
    return `http://${host}`;
  }
  return `http://127.0.0.1:${Number(process.env.GPI_PORT) || MANAGER_PORT}`;
}

/**
 * 读取并解析 JSON body；空 body / 非法 JSON 返回 undefined。
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<any|undefined>}
 */
function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    let done = false;

    /**
     * @param {any} value
     */
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };

    req.on('data', (chunk) => {
      if (done) return;
      raw += chunk;
      if (raw.length > MAX_BODY_BYTES) {
        finish(undefined);
        req.destroy();
      }
    });

    req.on('end', () => {
      if (done) return;
      if (!raw.trim()) {
        finish(undefined);
        return;
      }
      try {
        finish(JSON.parse(raw));
      } catch {
        finish(undefined);
      }
    });

    req.on('error', () => finish(undefined));
  });
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {any} body
 */
function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * 按 SSE 返回一条 JSON-RPC 响应。
 *
 * 只有客户端明确只要 text/event-stream 时才走这里；同时接受 JSON 的客户端
 * （官方 SDK、ZCode）直接拿 application/json，解析更简单。
 *
 * @param {import('node:http').ServerResponse} res
 * @param {any} payload
 */
function sendSse(res, payload) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
}

/**
 * 处理 `POST /mcp`。
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
export async function handleMcpHttp(req, res) {
  if (process.env.GPI_MCP === '0') {
    sendJson(res, 404, {
      ok: false,
      error: 'MCP_DISABLED',
      message: 'MCP 端点已通过 GPI_MCP=0 关闭',
    });
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST' });
    res.end();
    return;
  }

  const payload = await readJsonBody(req);
  if (payload === undefined) {
    sendJson(res, 400, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'JSON 解析失败' },
    });
    return;
  }

  try {
    const request = createManagerClient(resolveBaseUrl(req));
    const response = await handlePayload(payload, request);

    // 通知（notifications/initialized 等）不产生响应
    if (response === null) {
      res.writeHead(202);
      res.end();
      return;
    }

    const accept = String(req.headers.accept || '');
    const wantsSse = accept.includes('text/event-stream') && !accept.includes('application/json');
    if (wantsSse) sendSse(res, response);
    else sendJson(res, 200, response);
  } catch (err) {
    process.stderr.write(`[mcp-http] 请求处理异常：${err?.stack ?? err}\n`);
    sendJson(res, 500, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32603, message: `内部错误：${err?.message ?? err}` },
    });
  }
}
