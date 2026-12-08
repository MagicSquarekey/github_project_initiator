/**
 * MCP stdio 服务集成测试。
 *
 * 用 node:http 起一个随机端口的 stub 管理器，真实 spawn src/mcp.js，
 * 验证 JSON-RPC 协议与工具代理行为。
 * 全程不接触真实 registry，也不访问默认的 8780 管理器。
 */

import test from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import readline from 'node:readline';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const DEMO = {
  id: 'demo',
  name: 'Demo',
  kind: 'node-service',
  running: true,
  runningVia: 'port',
  openPorts: [5173],
  pids: [4242],
  version: '1.2.3',
  phase: 'running',
  degraded: false,
  lastError: null,
};

const BROKEN = {
  id: 'broken',
  name: 'Broken',
  kind: 'python-service',
  running: false,
  runningVia: null,
  openPorts: [],
  pids: [],
  version: null,
  phase: 'stopped',
  degraded: false,
  lastError: '上次启动失败',
};

/**
 * 起一个固定数据的 stub 管理器。
 *
 * @returns {{ server: http.Server, calls: string[] }}
 */
function createStubManager() {
  const calls = [];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method ?? 'GET';
    calls.push(`${method} ${url.pathname}${url.search}`);
    req.resume();

    /** @param {number} status @param {any} body */
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    if (method === 'GET' && url.pathname === '/api/health') {
      send(200, {
        ok: true,
        version: 'V0.0.6',
        platform: 'win32',
        arch: 'x64',
        uptimeSec: 123,
      });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/projects') {
      send(200, { projects: [DEMO, BROKEN] });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/projects/demo') {
      send(200, { ...DEMO, path: 'C:/demo', urls: ['http://127.0.0.1:5173'] });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/projects/broken') {
      send(200, { ...BROKEN, path: 'C:/broken', urls: [] });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/projects/demo/logs') {
      send(200, { id: 'demo', lines: ['line1', 'line2'] });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/projects/demo/start') {
      send(200, { ok: true, message: '已启动 Demo' });
      return;
    }
    if (method === 'POST' && url.pathname === '/api/projects/demo/stop') {
      send(200, { ok: true, message: '已停止 Demo' });
      return;
    }
    if (method === 'POST' && url.pathname === '/api/projects/demo/restart') {
      send(200, { ok: true, message: '已重启 Demo' });
      return;
    }
    if (method === 'POST' && url.pathname === '/api/projects/demo/update') {
      send(200, { ok: true, message: '已更新 Demo', output: 'git pull 输出' });
      return;
    }
    if (method === 'POST' && url.pathname === '/api/projects/broken/stop') {
      send(200, { ok: false, message: '已拒绝停止' });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/host') {
      send(200, {
        hostname: 'stub-host',
        platform: 'windows',
        uptimeSec: 3600,
        cpu: { usage: 0.25, perCore: [0.25], cores: 8, model: 'Stub CPU', load: null },
        memory: { totalBytes: 16 * 1024 ** 3, usedBytes: 8 * 1024 ** 3, usage: 0.5 },
        disks: [{ label: 'C:', mount: 'C:\\', totalBytes: 100 * 1024 ** 3, usedBytes: 50 * 1024 ** 3, usage: 0.5 }],
        gpus: [{ index: 0, name: 'Stub GPU', util: 0.1, memUsedBytes: null, memTotalBytes: null, tempC: 40, source: 'name' }],
      });
      return;
    }

    send(404, { ok: false, error: 'NOT_FOUND', message: `未知端点：${method} ${url.pathname}` });
  });

  return { server, calls };
}

test('MCP stdio 服务：协议与工具代理', { timeout: 30000 }, async (t) => {
  const { server, calls } = createStubManager();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const stubUrl = `http://127.0.0.1:${address.port}`;

  const child = spawn(process.execPath, ['src/mcp.js'], {
    cwd: repoRoot,
    env: { ...process.env, GPI_MANAGER_URL: stubUrl },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  /** @type {Map<number, { resolve: (msg: any) => void, reject: (err: Error) => void, timer: NodeJS.Timeout }>} */
  const pending = new Map();
  const unexpected = [];
  let nextId = 1;

  const stdoutRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  stdoutRl.on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      unexpected.push(`非 JSON 输出：${line}`);
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) {
      unexpected.push(message);
      return;
    }
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    waiter.resolve(message);
  });

  child.once('exit', (code, signal) => {
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`MCP 进程提前退出（code=${code}, signal=${signal}）：${stderr}`));
    }
    pending.clear();
  });

  await once(child, 'spawn');

  /**
   * 发送一条 JSON-RPC 请求并等待对应 id 的响应。
   *
   * @param {string} method
   * @param {any} [params]
   * @returns {Promise<any>}
   */
  function request(method, params) {
    const id = nextId++;
    const message = { jsonrpc: '2.0', id, method };
    if (params !== undefined) message.params = params;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`等待 ${method} 响应超时：${stderr}`));
      }, 10000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify(message)}\n`);
    });
  }

  t.after(async () => {
    stdoutRl.close();
    try {
      child.stdin.end();
    } catch {
      // stdin 可能已经关闭
    }
    if (child.exitCode === null) {
      const exited = await Promise.race([
        once(child, 'exit').then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 3000)),
      ]);
      if (!exited) child.kill();
    }
    await new Promise((resolve) => server.close(resolve));
  });

  await t.test('initialize 回显 2024-11-05', async () => {
    const res = await request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.equal(res.result.protocolVersion, '2024-11-05');
    assert.equal(res.result.serverInfo.name, 'project-manager');
    assert.equal(res.result.capabilities.tools !== undefined, true);
  });

  await t.test('initialize 回显 2025-03-26', async () => {
    const res = await request('initialize', { protocolVersion: '2025-03-26' });
    assert.equal(res.result.protocolVersion, '2025-03-26');
  });

  await t.test('tools/list 包含核心工具且都有 inputSchema', async () => {
    const res = await request('tools/list');
    const tools = res.result.tools;
    const names = tools.map((tool) => tool.name);
    for (const name of ['list_projects', 'start_project', 'stop_project', 'read_project_logs']) {
      assert.ok(names.includes(name), `缺少工具 ${name}`);
    }
    for (const tool of tools) {
      assert.equal(tool.inputSchema?.type, 'object', `${tool.name} 缺少 inputSchema`);
      assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} 未禁止额外参数`);
    }
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    assert.equal(byName.get('list_projects').annotations.readOnlyHint, true);
    assert.equal(byName.get('stop_project').annotations.destructiveHint, true);
  });

  await t.test('list_projects 文本包含 Demo 和 运行中', async () => {
    const res = await request('tools/call', { name: 'list_projects', arguments: {} });
    const text = res.result.content[0].text;
    assert.match(text, /Demo/);
    assert.match(text, /运行中/);
    assert.match(text, /共 2 个项目，运行中 1 个/);
  });

  await t.test('get_project 返回 JSON 且 id=demo', async () => {
    const res = await request('tools/call', { name: 'get_project', arguments: { id: 'demo' } });
    const data = JSON.parse(res.result.content[0].text);
    assert.equal(data.id, 'demo');
  });

  await t.test('start_project 返回 stub 的 message', async () => {
    const res = await request('tools/call', { name: 'start_project', arguments: { id: 'demo' } });
    assert.equal(res.result.isError, undefined);
    assert.match(res.result.content[0].text, /已启动 Demo/);
    assert.ok(calls.includes('POST /api/projects/demo/start'));
  });

  await t.test('stop_project broken 返回 isError', async () => {
    const res = await request('tools/call', { name: 'stop_project', arguments: { id: 'broken' } });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /操作失败：已拒绝停止/);
  });

  await t.test('read_project_logs 返回日志行', async () => {
    const res = await request('tools/call', {
      name: 'read_project_logs',
      arguments: { id: 'demo', lines: 2 },
    });
    const text = res.result.content[0].text;
    assert.match(text, /line1/);
    assert.match(text, /line2/);
    assert.ok(calls.includes('GET /api/projects/demo/logs?lines=2'));
  });

  await t.test('未知方法返回 JSON-RPC -32601', async () => {
    const res = await request('no/such-method');
    assert.equal(res.error?.code, -32601);
    assert.equal(res.result, undefined);
  });

  await t.test('通知不回复且服务继续工作', async () => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const res = await request('ping');
    assert.deepEqual(res.result, {});
  });

  assert.deepEqual(unexpected, [], `stdout 出现非协议消息：${JSON.stringify(unexpected)}`);
});
