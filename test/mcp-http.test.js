/**
 * MCP Streamable HTTP 端点测试。
 *
 * 直接 createServer() 监听临时端口，用临时 registry，验证 /mcp 的
 * JSON-RPC 协议、工具代理、通知、batch、禁用开关与错误处理。
 * 全程不接触真实 registry，也不启停任何真实项目。
 */

import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createServer } from '../src/server.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * 用 http.request 发请求，便于精确控制 Accept / Content-Type。
 *
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string,string>, body?: string }} [options]
 * @returns {Promise<{ status: number, headers: http.IncomingHttpHeaders, text: string, json: any }>}
 */
function request(url, options = {}) {
  const { method = 'GET', headers = {}, body } = options;
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/**
 * 发一条 JSON-RPC 消息到 /mcp。
 *
 * @param {string} base
 * @param {any} payload
 */
function postMcp(base, payload) {
  return request(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(payload),
  });
}

test('MCP Streamable HTTP：协议与工具代理', { timeout: 30000 }, async (t) => {
  const registryFile = path.join(tmpDir('gpi-mcp-registry-'), 'registry.json');
  const projectDir = tmpDir('gpi-mcp-project-');
  fs.writeFileSync(
    registryFile,
    JSON.stringify({
      version: 1,
      projects: [
        {
          id: 'mcp-demo',
          name: 'MCP Demo',
          path: projectDir,
          enabled: true,
          kind: 'cli-tool',
          start: { command: null, args: [] },
          stop: { strategy: 'none' },
          url: null,
          port: null,
          startupTimeoutMs: 0,
          update: { strategy: 'none' },
        },
      ],
    }),
    'utf8',
  );

  const previousRegistry = process.env.GPI_REGISTRY_FILE;
  const previousDisabled = process.env.GPI_MCP;
  process.env.GPI_REGISTRY_FILE = registryFile;

  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    if (previousRegistry === undefined) delete process.env.GPI_REGISTRY_FILE;
    else process.env.GPI_REGISTRY_FILE = previousRegistry;
    if (previousDisabled === undefined) delete process.env.GPI_MCP;
    else process.env.GPI_MCP = previousDisabled;
  });

  await t.test('initialize 回显协议版本并声明 tools 能力', async () => {
    const r = await postMcp(base, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.result.protocolVersion, '2025-03-26');
    assert.equal(r.json.result.serverInfo.name, 'project-manager');
    assert.ok(r.json.result.capabilities.tools !== undefined);
  });

  await t.test('tools/list 包含全部核心工具且都有 inputSchema', async () => {
    const r = await postMcp(base, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = r.json.result.tools;
    const names = tools.map((tool) => tool.name);
    for (const name of [
      'list_projects',
      'get_project',
      'start_project',
      'stop_project',
      'restart_project',
      'update_project',
      'read_project_logs',
      'manager_status',
      'host_stats',
    ]) {
      assert.ok(names.includes(name), `缺少工具 ${name}`);
    }
    for (const tool of tools) {
      assert.equal(tool.inputSchema?.type, 'object', `${tool.name} 缺少 inputSchema`);
      assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} 未禁止额外参数`);
    }
  });

  await t.test('list_projects 通过回环 API 读到临时 registry', async () => {
    const r = await postMcp(base, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'list_projects', arguments: {} },
    });
    assert.equal(r.status, 200, r.text);
    const text = r.json.result.content[0].text;
    assert.match(text, /MCP Demo/);
    assert.match(text, /共 \d+ 个项目/);
  });

  await t.test('get_project 返回项目 JSON', async () => {
    const r = await postMcp(base, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'get_project', arguments: { id: 'mcp-demo' } },
    });
    const data = JSON.parse(r.json.result.content[0].text);
    assert.equal(data.id, 'mcp-demo');
  });

  await t.test('manager_status 返回管理器健康状态', async () => {
    const r = await postMcp(base, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'manager_status', arguments: {} },
    });
    const data = JSON.parse(r.json.result.content[0].text);
    assert.equal(data.ok, true);
  });

  await t.test('通知不返回 JSON-RPC 响应（202 空 body）', async () => {
    const r = await postMcp(base, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    assert.equal(r.status, 202);
    assert.equal(r.text, '');
  });

  await t.test('未知方法返回 -32601', async () => {
    const r = await postMcp(base, { jsonrpc: '2.0', id: 6, method: 'no/such-method' });
    assert.equal(r.status, 200);
    assert.equal(r.json.error?.code, -32601);
  });

  await t.test('JSON-RPC batch 返回数组', async () => {
    const r = await postMcp(base, [
      { jsonrpc: '2.0', id: 7, method: 'ping' },
      { jsonrpc: '2.0', id: 8, method: 'tools/list' },
    ]);
    assert.equal(r.status, 200, r.text);
    assert.ok(Array.isArray(r.json));
    assert.equal(r.json.length, 2);
    assert.deepEqual(r.json[0].result, {});
    assert.ok(Array.isArray(r.json[1].result.tools));
  });

  await t.test('非法 JSON 返回 400 / -32700', async () => {
    const r = await request(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: '{bad',
    });
    assert.equal(r.status, 400);
    assert.equal(r.json.error?.code, -32700);
  });

  await t.test('GET /mcp 返回 405 且 Allow: POST', async () => {
    const r = await request(`${base}/mcp`, { method: 'GET' });
    assert.equal(r.status, 405);
    assert.match(String(r.headers.allow), /POST/);
  });

  await t.test('GPI_MCP=0 时端点返回 404', async () => {
    process.env.GPI_MCP = '0';
    const r = await postMcp(base, { jsonrpc: '2.0', id: 9, method: 'ping' });
    assert.equal(r.status, 404);
    assert.equal(r.json.error, 'MCP_DISABLED');
    delete process.env.GPI_MCP;
  });
});
