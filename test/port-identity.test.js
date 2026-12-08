/**
 * 端口归属校验测试。
 *
 * 背景：3000 端口被 Remotion 渲染占用时，githubPopularProjects 被误判为
 * "运行中"，点它的停止还会把渲染进程杀掉。这组测试锁住三条行为：
 *   1. 主端口被外部进程占用时，probe 不判定为运行；
 *   2. 主端口被外部进程占用时，start 拒绝启动（不误杀、不端口冲突）；
 *   3. 停止前核对命令行，外部进程不会被杀。
 *
 * 同时覆盖主端口语义：前端端口活着、后端主端口死了，不能算运行中，
 * 启动也不能被"已在运行"挡住。
 */

import test from 'node:test';
import assert from 'node:assert';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { startProject, stopProject } from '../src/core/process.js';
import {
  probeProject,
  isPortOpen,
  classifyPidOwnership,
  portOwnership,
} from '../src/core/probe.js';
import { parseNetstatListeners, parseSsListeners } from '../src/core/platform.js';

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor(fn, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

function listenScript(port) {
  return `
    const http = require('http');
    const server = http.createServer((req, res) => res.end('ok'));
    server.listen(${port}, '127.0.0.1', () => console.log('READY ${port}'));
    setInterval(() => {}, 1000);
  `;
}

function makeProject(id, primaryPort, overrides = {}) {
  return {
    id,
    name: id,
    path: process.cwd(),
    kind: 'node-service',
    start: {
      command: process.execPath,
      args: ['-e', listenScript(primaryPort)],
      detached: true,
    },
    stop: { strategy: 'port', port: primaryPort },
    url: null,
    port: primaryPort,
    startupTimeoutMs: 15000,
    startupMatch: 'READY',
    update: { strategy: 'none' },
    ...overrides,
  };
}

function spawnListener(port) {
  return spawn(process.execPath, ['-e', listenScript(port)], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
}

async function killChild(child) {
  try {
    process.kill(child.pid, 'SIGKILL');
  } catch {
    // 已退出
  }
}

test('主端口被外部进程占用：不算运行、拒绝启动、拒绝停止', { timeout: 40000 }, async () => {
  const port = await freePort();
  const foreign = spawnListener(port);
  const project = makeProject('identity-foreign', port, {
    stop: { strategy: 'port', port, match: 'this-command-never-matches-anything' },
  });

  try {
    assert.equal(await waitFor(() => isPortOpen(port)), true, '外部监听应已就绪');

    const probe = await probeProject(project);
    assert.equal(probe.running, false, '外部进程占用主端口不能被判定为项目运行');
    assert.equal((probe.foreignPorts || []).length > 0, true, '应报告被外部进程占用的端口');

    const started = await startProject(project);
    assert.equal(started.ok, false, '主端口被外部占用时必须拒绝启动');
    assert.match(started.message, /占用|拒绝/);

    const stopped = await stopProject(project);
    assert.equal(stopped.ok, false, '不能把外部进程当成项目进程停止');
    assert.match(stopped.message, /拒绝|不属于/);
    assert.equal(await isPortOpen(port), true, '外部进程必须在停止请求后仍然存活');
  } finally {
    await killChild(foreign);
    await waitFor(async () => !(await isPortOpen(port)), 4000);
  }
});

test('match 命中时正常启停', { timeout: 40000 }, async () => {
  const port = await freePort();
  const project = makeProject('identity-own', port, {
    // node -e 的脚本内容会出现在命令行里，用它证明身份核对能匹配真实进程
    stop: { strategy: 'port', port, match: 'http\\.createServer' },
  });

  try {
    const started = await startProject(project);
    assert.equal(started.ok, true, started.message);
    assert.equal(await isPortOpen(port), true);

    const probe = await probeProject(project);
    assert.equal(probe.running, true, '命令行匹配的项目应判定为运行中');

    const stopped = await stopProject(project);
    assert.equal(stopped.ok, true, stopped.message);
    assert.equal(await waitFor(async () => !(await isPortOpen(port))), true, '项目端口应释放');
  } finally {
    await stopProject(project);
  }
});

test('包装器场景：镜像名是解释器、声明的 exe 名只出现在命令行里，仍算本项目', { timeout: 40000 }, async () => {
  const port = await freePort();
  const wrapperName = 'openviking-server.exe';
  // 模拟 pip console-script：解释器镜像 + 参数里带脚本 exe 名
  const arg = process.platform === 'win32'
    ? `C:\\wrapper\\${wrapperName}`
    : `/tmp/wrapper/${wrapperName}`;
  const wrapper = spawn(process.execPath, ['-e', listenScript(port), arg], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  const project = makeProject('identity-wrapper', port, {
    stop: { strategy: 'port', port, imageNames: [wrapperName] },
  });

  try {
    assert.equal(await waitFor(() => isPortOpen(port)), true, '模拟包装器服务应已监听');
    const probe = await probeProject(project);
    assert.equal(probe.running, true, '命令行带声明的 exe 名应判定为本项目进程');
    assert.equal((probe.foreignPorts || []).length, 0, '不应再报成外部进程');
  } finally {
    await killChild(wrapper);
    await waitFor(async () => !(await isPortOpen(port)), 4000);
  }
});

test('只有前端端口活着、后端主端口死了：不算运行，启动仍会拉后端', { timeout: 40000 }, async () => {
  const backendPort = await freePort();
  const frontendPort = await freePort();
  const frontend = spawnListener(frontendPort);
  const project = makeProject('identity-frontend-only', backendPort, {
    ports: [backendPort, frontendPort],
    stop: { strategy: 'port', ports: [backendPort, frontendPort], match: 'http\\.createServer' },
  });

  try {
    assert.equal(await waitFor(() => isPortOpen(frontendPort)), true, '模拟前端应已监听');
    assert.equal(await isPortOpen(backendPort), false);

    const probe = await probeProject(project);
    assert.equal(probe.running, false, '只有前端端口活着不能算项目运行');

    const started = await startProject(project);
    assert.equal(started.ok, true, started.message);
    assert.doesNotMatch(started.message, /已在运行/, '不能被前端端口挡住启动');
    assert.equal(await isPortOpen(backendPort), true, '后端主端口应被拉起');
  } finally {
    await stopProject(project);
    await killChild(frontend);
    await waitFor(async () => !(await isPortOpen(frontendPort)), 4000);
  }
});

test('classifyPidOwnership：命中 / 确认外部 / 无法确认 三态', () => {
  const project = {
    id: 'classify',
    name: 'classify',
    port: 3000,
    stop: { strategy: 'port', port: 3000, match: 'githubPopularProjects' },
  };

  // 命令行读不到：无法确认，绝不能当成"已验证的外部进程"
  const unknown = classifyPidOwnership(project, 123, { commandLine: null });
  assert.equal(unknown.owned, false);
  assert.equal(unknown.verified, false);
  assert.equal(unknown.commandLine, null);

  // 命令行可读但不匹配：确认外部
  const foreign = classifyPidOwnership(project, 123, { commandLine: 'remotion render video' });
  assert.equal(foreign.owned, false);
  assert.equal(foreign.verified, true);

  // 命令行命中 stop.match：确认属于本项目
  const owned = classifyPidOwnership(project, 123, {
    commandLine: 'node ...\\githubPopularProjects\\node_modules\\next\\dist\\bin\\next start',
  });
  assert.equal(owned.owned, true);
  assert.equal(owned.verified, true);

  // 包装器场景：镜像名是解释器，声明的 exe 名只出现在命令行里
  const wrapperProject = {
    stop: { strategy: 'port', port: 1933, imageNames: ['openviking-server.exe'] },
  };
  const wrapper = classifyPidOwnership(wrapperProject, 456, {
    commandLine: 'python.exe C:\\venv\\Scripts\\openviking-server.exe --port 1933',
    imageName: 'python.exe',
  });
  assert.equal(wrapper.owned, true);
  assert.equal(wrapper.verified, true);

  // 包装器判断必须有路径/词边界：声明 app.exe 不能命中 myapp.exe
  const boundaryProject = { stop: { strategy: 'port', port: 3000, imageNames: ['app.exe'] } };
  const boundary = classifyPidOwnership(boundaryProject, 457, {
    commandLine: 'C:/tools/myapp.exe --serve',
    imageName: 'myapp.exe',
  });
  assert.equal(boundary.owned, false, 'myapp.exe 不能被当成声明的 app.exe');
  assert.equal(boundary.verified, true, '命令行可读且不匹配，应确认外部');

  // 镜像名直接命中
  const imageProject = { stop: { strategy: 'port', port: 3000, imageName: 'node.exe' } };
  const image = classifyPidOwnership(imageProject, 789, {
    commandLine: 'node server.js',
    imageName: 'node.exe',
  });
  assert.equal(image.owned, true);
  assert.equal(image.verified, true);

  // 没有身份规则：保持旧语义（端口开着就算项目的，但不做身份验证）
  const legacy = classifyPidOwnership(
    { stop: { strategy: 'port', port: 3000 } },
    101,
    { commandLine: null },
  );
  assert.equal(legacy.owned, true);
  assert.equal(legacy.verified, false);
});

test('portOwnership：命令行读不到时归入 unverified，不算外部进程', { timeout: 60000 }, async () => {
  const port = await freePort();
  const project = makeProject('identity-unverified', port, {
    stop: { strategy: 'port', port, match: 'http\\.createServer' },
  });

  // 用一个不可能存在的 PID 真实走到"命令行读不到"的路径。
  // 2147483647 超出 Linux 默认 pid_max（4194304）和 Windows 常态 PID 范围，
  // 比 999999 更不容易在 CI 上撞到真实进程。
  const absentPid = 2147483647;
  const own = await portOwnership(project, port, { pids: [absentPid] });
  assert.equal(own.open, true);
  assert.equal(own.owned, false);
  assert.equal(own.verified, false, 'unverified 非空时 verified 必须为 false');
  assert.equal(own.foreign.length, 0, '读不到命令行不能算确认外部');
  assert.equal(own.unverified.length, 1);
  assert.equal(own.unverified[0].pid, absentPid);
});

test('netstat 全表解析：端口 → PID 去重', () => {
  const sample = [
    '  TCP    0.0.0.0:8686           0.0.0.0:0              LISTENING       43544',
    '  TCP    [::]:8686              [::]:0                 LISTENING       43544',
    '  TCP    0.0.0.0:5173           0.0.0.0:0              LISTENING       44716',
    '  TCP    127.0.0.1:3000         0.0.0.0:0              LISTENING       81068',
    '  TCP    127.0.0.1:54321        127.0.0.1:54322        ESTABLISHED     12345',
    '  TCP    0.0.0.0:51730          0.0.0.0:0              LISTENING       99999',
  ].join('\r\n');
  const map = parseNetstatListeners(sample);
  assert.deepEqual(map.get(8686), [43544], 'IPv4/IPv6 同端口应去重');
  assert.deepEqual(map.get(5173), [44716]);
  assert.deepEqual(map.get(3000), [81068]);
  assert.equal(map.has(54321), false, 'ESTABLISHED 不算监听');
  assert.equal(map.has(51730), true, '端口前缀相同不能互相误伤');
});

test('ss 全表解析：端口 → PID', () => {
  const sample = [
    'LISTEN 0 128 0.0.0.0:8686 0.0.0.0:* users:(("python3",pid=43544,fd=7))',
    'LISTEN 0 128 [::]:5173 [::]:* users:(("node",pid=44716,fd=20))',
  ].join('\n');
  const map = parseSsListeners(sample);
  assert.deepEqual(map.get(8686), [43544]);
  assert.deepEqual(map.get(5173), [44716]);
});
