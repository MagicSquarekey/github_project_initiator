/**
 * 共同启停集成测试。
 *
 * 用真实的 node 监听进程验证 start.companions 的完整生命周期：
 * 启动时一并拉起、主服务已运行时只补齐缺失项、required 失败要报错、
 * 停止/重启覆盖伴随服务端口。
 *
 * 不 mock 端口与进程：这套能力最容易出错的地方就是"端口真的开了没有"，
 * mock 掉就失去了测试意义。
 *
 * 无端口的桌面程序（Magpie 这类）用真实进程验证：启动器怎么写才不会卡死、
 * 就绪看什么、启动失败后卡住的启动器有没有被回收。
 */

import test from 'node:test';
import assert from 'node:assert';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { startProject, stopProject, restartProject, getRuntime } from '../src/core/process.js';
import { isPortOpen, isPidAlive, isProcessRunning } from '../src/core/probe.js';
import { pidsByImageName } from '../src/core/platform.js';

const win32Only = { skip: process.platform !== 'win32' };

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

async function distinctPorts(count) {
  const ports = [];
  while (ports.length < count) {
    const p = await freePort();
    if (!ports.includes(p)) ports.push(p);
  }
  return ports;
}

/**
 * 一个最小的 HTTP 监听脚本；可选地要求环境变量，用来证明 env 被透传。
 *
 * @param {number} port
 * @param {{ requireEnv?: string }} [options]
 */
function listenScript(port, options = {}) {
  const envCheck = options.requireEnv
    ? `if (process.env[${JSON.stringify(options.requireEnv)}] !== 'yes') {
         console.error('missing env');
         process.exit(1);
       }`
    : '';
  return `
    ${envCheck}
    const http = require('http');
    const server = http.createServer((req, res) => res.end('ok'));
    server.listen(${port}, '127.0.0.1', () => console.log('READY ${port}'));
    setInterval(() => {}, 1000);
  `;
}

async function waitFor(fn, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

function makeProject(id, mainPort, botPort, overrides = {}) {
  return {
    id,
    name: id,
    path: process.cwd(),
    kind: 'node-service',
    start: {
      command: process.execPath,
      args: ['-e', listenScript(mainPort)],
      detached: true,
      companions: [
        {
          name: 'bot',
          command: process.execPath,
          args: ['-e', listenScript(botPort, { requireEnv: 'GPI_COMPANION_OK' })],
          env: { GPI_COMPANION_OK: 'yes' },
          port: botPort,
          timeoutMs: 10000,
          required: true,
        },
      ],
    },
    stop: { strategy: 'port', ports: [mainPort, botPort] },
    url: null,
    port: mainPort,
    startupTimeoutMs: 10000,
    startupMatch: 'READY',
    update: { strategy: 'none' },
    ...overrides,
  };
}

test('启动同时拉起伴随服务，停止同时回收', async () => {
  const [mainPort, botPort] = await distinctPorts(2);
  const project = makeProject('companion-start-stop', mainPort, botPort);

  try {
    const started = await startProject(project);
    assert.equal(started.ok, true, started.message);
    assert.match(started.message, /伴随服务/);
    assert.equal(await isPortOpen(mainPort), true, '主服务端口应就绪');
    assert.equal(await isPortOpen(botPort), true, '伴随服务端口应就绪');

    const stopped = await stopProject(project);
    assert.equal(stopped.ok, true, stopped.message);
    assert.equal(await waitFor(async () => !(await isPortOpen(mainPort))), true, '主服务端口应释放');
    assert.equal(await waitFor(async () => !(await isPortOpen(botPort))), true, '伴随服务端口应释放');
  } finally {
    await stopProject(project);
  }
});

test('主服务已在运行时启动只补齐缺失的伴随服务', async () => {
  const [mainPort, botPort] = await distinctPorts(2);
  const project = makeProject('companion-ensure', mainPort, botPort);

  // 模拟"服务是别处启动的、bot 掉了"：只拉起主服务
  const main = spawn(process.execPath, ['-e', listenScript(mainPort)], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });

  try {
    assert.equal(await waitFor(() => isPortOpen(mainPort)), true, '主服务应已监听');
    assert.equal(await isPortOpen(botPort), false);

    const r = await startProject(project);
    assert.equal(r.ok, true, r.message);
    assert.match(r.message, /已在运行/);
    assert.match(r.message, /已启动 bot/);
    assert.equal(await isPortOpen(botPort), true, '缺失的伴随服务应被补齐');
  } finally {
    await stopProject(project);
    try {
      process.kill(main.pid);
    } catch {
      // 已经随 stopProject 一起退出
    }
  }
});

test('required 伴随服务起不来时启动返回失败', async () => {
  const [mainPort, botPort] = await distinctPorts(2);
  const project = makeProject('companion-fail', mainPort, botPort, {
    start: {
      command: process.execPath,
      args: ['-e', listenScript(mainPort)],
      detached: true,
      companions: [
        {
          name: 'bot',
          command: process.execPath,
          args: ['-e', 'process.exit(3)'],
          port: botPort,
          timeoutMs: 3000,
          required: true,
        },
      ],
    },
  });

  try {
    const r = await startProject(project);
    assert.equal(r.ok, false);
    assert.match(r.message, /伴随服务 bot 未就绪/);
    assert.match(r.message, /code=3/);
    // 主服务本身仍然在跑——失败只针对伴随服务
    assert.equal(await isPortOpen(mainPort), true);
  } finally {
    await stopProject(project);
  }
});

test('重启会先回收伴随服务端口再一起拉起', async () => {
  const [mainPort, botPort] = await distinctPorts(2);
  const project = makeProject('companion-restart', mainPort, botPort);

  try {
    const first = await startProject(project);
    assert.equal(first.ok, true, first.message);

    const restarted = await restartProject(project);
    assert.equal(restarted.ok, true, restarted.message);
    assert.equal(await isPortOpen(mainPort), true);
    assert.equal(await isPortOpen(botPort), true);
  } finally {
    await stopProject(project);
  }
});

/* ---------------- 无端口的桌面程序 ---------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 伪造一个"桌面程序"：把 wscript.exe 复制成唯一文件名，跑一个只 Sleep 的脚本。
 *
 * GUI 子系统 + 没有窗口：测试过程中桌面上不会冒出任何东西。
 * 文件名唯一：tasklist 按进程名找不会撞上机器上已有的进程。
 *
 * @returns {{ name: string, exe: string, script: string, cleanup: () => void }}
 */
function makeFakeDesktopApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpi-desktop-'));
  const name = `gpi-fake-desktop-${process.pid}-${Date.now().toString(36)}.exe`;
  const exe = path.join(dir, name);
  const script = path.join(dir, 'idle.vbs');
  fs.copyFileSync(path.join(process.env.SystemRoot ?? 'C:\Windows', 'System32', 'wscript.exe'), exe);
  fs.writeFileSync(script, 'WScript.Sleep 120000\r\n');
  return { name, exe, script, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** 一个永远不会出现在进程表里的名字，用来模拟"程序没起来" */
function ghostImageName() {
  return `gpi-never-running-${process.pid}-${Date.now().toString(36)}.exe`;
}

/**
 * 启动一个会卡住的启动器（ping 跑得比超时长），并记下它的 PID。
 *
 * @param {any} project
 * @param {number} [timeoutMs]
 */
async function startAndCatchLauncher(project, timeoutMs = 6000) {
  const pending = startProject(project);
  let launcherPid = null;
  for (let i = 0; i < timeoutMs / 100 && !launcherPid; i++) {
    await sleep(100);
    const rt = getRuntime(project.id);
    if (rt.phase === 'starting') launcherPid = rt.pid;
  }
  assert.ok(launcherPid && Number.isInteger(launcherPid), '应能拿到启动器 PID');
  return { result: await pending, launcherPid };
}

test('无端口桌面程序：cmd /c start "" "带引号的路径" 能拉起，进程名出现即就绪', {
  ...win32Only,
  timeout: 60000,
}, async () => {
  const app = makeFakeDesktopApp();
  // 与 Magpie 的 registry 写法一致：整段 start 命令行放在一个数组元素里
  const project = {
    id: 'fake-desktop',
    name: 'fake-desktop',
    path: path.dirname(app.exe),
    kind: 'desktop-app',
    port: null,
    start: {
      command: 'cmd.exe',
      args: ['/c', `start "" "${app.exe}" //B //nologo "${app.script}"`],
      detached: true,
    },
    stop: { strategy: 'procname', imageName: app.name },
    startupTimeoutMs: 15000,
  };

  try {
    const r = await startProject(project);
    assert.equal(r.ok, true, r.message);
    assert.match(r.message, /进程 .+ 已出现/, '应以"进程出现"为就绪依据，而不是启动器退出');
    assert.equal(await isProcessRunning(app.name), true);

    // 已在运行：不重复拉起
    const again = await startProject(project);
    assert.equal(again.ok, true, again.message);
    assert.match(again.message, /已在运行（进程 /);
    assert.equal((await pidsByImageName(app.name)).length, 1, '不应拉起第二份');

    const stopped = await stopProject(project);
    assert.equal(stopped.ok, true, stopped.message);
    assert.equal(await isProcessRunning(app.name), false);
  } finally {
    app.cleanup();
  }
});

test('无端口也没声明进程名：仍以"启动器退出"为就绪依据', { timeout: 15000 }, async () => {
  const project = {
    id: 'bare-cli',
    name: 'bare-cli',
    path: process.cwd(),
    kind: 'cli-tool',
    port: null,
    start: { command: process.execPath, args: ['-e', 'console.log("bye")'], detached: true },
    stop: { strategy: 'none' },
    startupTimeoutMs: 5000,
  };

  const r = await startProject(project);
  assert.equal(r.ok, true, r.message);
  assert.match(r.message, /已启动（启动器已退出）/);
});

test('启动器秒退但声明的进程没出现：判失败，不再误报成功', {
  ...win32Only,
  timeout: 15000,
}, async () => {
  const project = {
    id: 'ghost-desktop',
    name: 'ghost-desktop',
    path: process.cwd(),
    kind: 'desktop-app',
    port: null,
    start: { command: 'cmd.exe', args: ['/c', 'rem 什么也不启动'], detached: true },
    stop: { strategy: 'procname', imageName: ghostImageName() },
    startupTimeoutMs: 2500,
  };

  const r = await startProject(project);
  assert.equal(r.ok, false, '程序没起来不能报成功');
  assert.match(r.message, /启动器已退出，但未检测到进程 /);
  assert.doesNotMatch(r.message, /已回收/, '启动器已经退出，没有东西可回收');
});

test('启动器卡死且没拉起声明的进程：超时后回收启动器', {
  ...win32Only,
  timeout: 20000,
}, async () => {
  const project = {
    id: 'stuck-desktop',
    name: 'stuck-desktop',
    path: process.cwd(),
    kind: 'desktop-app',
    port: null,
    start: { command: 'cmd.exe', args: ['/c', 'ping -n 12 127.0.0.1 > nul'], detached: true },
    stop: { strategy: 'procname', imageName: ghostImageName() },
    startupTimeoutMs: 3000,
  };

  const { result, launcherPid } = await startAndCatchLauncher(project);
  try {
    assert.equal(result.ok, false);
    assert.match(result.message, /未检测到进程 .*，已回收卡死的启动器/);
    assert.equal(getRuntime(project.id).pid, null, '启动器已回收，运行期 PID 应清空');
    assert.equal(isPidAlive(launcherPid), false, '卡死的启动器必须被回收');
  } finally {
    // 只杀启动器不杀它的子进程：把 ping 一并收掉，不给机器留尾巴
    try {
      execFileSync('taskkill', ['/PID', String(launcherPid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      // 整棵树已经不在了
    }
  }
});

test('有端口的项目启动超时：不回收启动器（可能只是启动慢）', {
  ...win32Only,
  timeout: 20000,
}, async () => {
  const project = {
    id: 'slow-port',
    name: 'slow-port',
    path: process.cwd(),
    kind: 'node-service',
    port: await freePort(),
    start: { command: 'cmd.exe', args: ['/c', 'ping -n 12 127.0.0.1 > nul'], detached: true },
    stop: { strategy: 'procname', imageName: ghostImageName() },
    startupTimeoutMs: 2500,
  };

  const { result, launcherPid } = await startAndCatchLauncher(project);
  try {
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.message, /已回收/);
    assert.equal(isPidAlive(launcherPid), true, '有端口的项目超时后不能动启动器');
  } finally {
    try {
      execFileSync('taskkill', ['/PID', String(launcherPid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      // 整棵树已经不在了
    }
  }
});
