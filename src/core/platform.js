/**
 * 平台适配层：把"端口反查 PID""按名杀进程""按 PID 杀"这些
 * 平台强相关的操作收敛到一处，上层完全不感知平台差异。
 *
 * 为什么需要这一层：管理器要在 Windows 和 Linux/macOS 上跑同一份代码。
 * Windows 用 netstat/tasklist/taskkill，POSIX 用 ss/lsof/pkill/kill，
 * 输出格式、字段位置、信号语义全都不同。散落在业务代码里会让每个调用点
 * 都要判平台，必然漏。
 *
 * 支持矩阵：
 *   win32   netstat -ano / tasklist / taskkill    完整支持
 *   linux   ss -ltnp / ps / pkill / kill          完整支持（需 procps + iproute2）
 *   darwin  lsof -i / ps / pkill / kill           完整支持
 */

import fs from 'node:fs';
import os from 'node:os';
import { exec, execPowershell } from '../util/exec.js';
import { logger } from '../util/logger.js';

/** @typedef {'win32'|'linux'|'darwin'|'unsupported'} Platform */

/** @returns {Platform} */
export function currentPlatform() {
  const p = process.platform;
  if (p === 'win32' || p === 'linux' || p === 'darwin') return p;
  return 'unsupported';
}

export const IS_WINDOWS = process.platform === 'win32';

/* ============================================================
   端口 → PID
   ============================================================ */

/**
 * 从 netstat -ano（Windows）输出解析监听某端口的 PID。
 *
 * 导出为纯函数以便脱离平台单测——解析逻辑正是最容易出错的部分。
 *
 * @param {string} output
 * @param {number} port
 * @returns {number[]}
 */
export function parseNetstatPids(output, port) {
  if (!output) return [];
  // 端口必须紧跟空白或行尾，否则 :8090 会误命中 :80901 / :18090
  const re = new RegExp(
    `^\\s*(?:TCP|TCP6)\\s+\\S+:${port}(?:\\s|$)\\S*\\s+\\S+\\s+LISTENING\\s+(\\d+)\\s*$`,
    'gim',
  );
  const pids = new Set();
  for (const m of output.matchAll(re)) {
    const pid = Number.parseInt(m[1], 10);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids].sort((a, b) => a - b);
}

/**
 * 从 ss -ltnp（Linux）输出解析监听某端口的 PID。
 *
 * 形如：
 *   LISTEN 0  128  0.0.0.0:3000  0.0.0.0:*  users:(("node",pid=32268,fd=20))
 * 同一端口可能挂多个进程，全部取出。
 *
 * @param {string} output
 * @param {number} port
 * @returns {number[]}
 */
export function parseSsPids(output, port) {
  if (!output) return [];
  const pids = new Set();
  // 按行找包含 :port 的行，再从中抽所有 pid=
  const portRe = new RegExp(`[:.]${port}\\s`);
  for (const line of output.split('\n')) {
    if (!portRe.test(line)) continue;
    for (const m of line.matchAll(/pid=(\d+)/g)) {
      const pid = Number.parseInt(m[1], 10);
      if (Number.isInteger(pid) && pid > 0) pids.add(pid);
    }
  }
  return [...pids].sort((a, b) => a - b);
}

/**
 * 从 lsof -iTCP:PORT -sTCP:LISTEN（macOS）输出解析 PID。
 *
 * 形如：
 *   COMMAND PID  USER   FD   TYPE  DEVICE  NODE  NAME
 *   node    32268 user   20u  IPv4  ...     TCP *:3000 (LISTEN)
 *
 * @param {string} output
 * @param {number} port
 * @returns {number[]}
 */
export function parseLsofPids(output) {
  if (!output) return [];
  const pids = new Set();

  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // -t 模式：整行就是一个 PID
    if (/^\d+$/.test(trimmed)) {
      const pid = Number.parseInt(trimmed, 10);
      if (pid > 0) pids.add(pid);
      continue;
    }

    // 表格模式：跳过表头，取第二列
    const cells = trimmed.split(/\s+/);
    if (cells.length < 2) continue;
    if (/^pid$/i.test(cells[1])) continue;
    const pid = Number.parseInt(cells[1], 10);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }

  return [...pids].sort((a, b) => a - b);
}

/**
 * 查询本机监听某端口的 PID（跨平台）。
 *
 * @param {number} port
 * @returns {Promise<number[]>}
 */
export async function pidsOnPort(port) {
  const platform = currentPlatform();

  if (platform === 'win32') {
    const r = await exec('netstat', ['-ano'], { timeoutMs: 6000 });
    return r.ok ? parseNetstatPids(r.stdout, port) : [];
  }

  if (platform === 'linux') {
    const r = await exec('ss', ['-ltnp'], { timeoutMs: 6000 });
    // ss 拿不到（老版本内核或未装 iproute2）时退到 lsof
    if (r.ok) {
      const pids = parseSsPids(r.stdout, port);
      if (pids.length > 0) return pids;
    }
    const l = await exec('lsof', ['-iTCP:' + port, '-sTCP:LISTEN', '-t'], { timeoutMs: 6000 });
    return l.ok ? parseLsofPids(l.stdout) : [];
  }

  if (platform === 'darwin') {
    const l = await exec('lsof', ['-iTCP:' + port, '-sTCP:LISTEN', '-t'], { timeoutMs: 6000 });
    return l.ok ? parseLsofPids(l.stdout) : [];
  }

  return [];
}

/**
 * 从 netstat -ano（Windows）输出解析全部监听端口 → PID。
 *
 * 与 parseNetstatPids 的区别：一次扫全表，供看板轮询使用。
 * 高负载时 TCP 连接探测会超时（1.2s 都可能连不上 127.0.0.1），
 * 但 netstat 仍能准确列出监听 socket，因此状态判定以它为准。
 *
 * @param {string} output
 * @returns {Map<number, number[]>}
 */
export function parseNetstatListeners(output) {
  const map = new Map();
  if (!output) return map;
  const re = /^\s*(?:TCP|TCP6)\s+\S+:(\d+)(?:\s|$)\S*\s+\S+\s+LISTENING\s+(\d+)\s*$/gim;
  for (const m of output.matchAll(re)) {
    const port = Number.parseInt(m[1], 10);
    const pid = Number.parseInt(m[2], 10);
    if (!Number.isInteger(port) || port < 1) continue;
    if (!map.has(port)) map.set(port, []);
    if (Number.isInteger(pid) && pid > 0 && !map.get(port).includes(pid)) map.get(port).push(pid);
  }
  return map;
}

/**
 * 从 ss -ltnp（Linux）输出解析监听端口 → PID。
 *
 * @param {string} output
 * @returns {Map<number, number[]>}
 */
export function parseSsListeners(output) {
  const map = new Map();
  if (!output) return map;
  for (const line of output.split('\n')) {
    if (!/^LISTEN\s/.test(line.trim())) continue;
    // 本地地址列形如 0.0.0.0:3000 / [::]:3000 / *:3000
    const m = line.match(/\s(?:[\d.]+|\[[0-9a-fA-F:]*\]|\*):(\d+)\s/);
    if (!m) continue;
    const port = Number.parseInt(m[1], 10);
    if (!Number.isInteger(port) || port < 1) continue;
    if (!map.has(port)) map.set(port, []);
    for (const pm of line.matchAll(/pid=(\d+)/g)) {
      const pid = Number.parseInt(pm[1], 10);
      if (Number.isInteger(pid) && pid > 0 && !map.get(port).includes(pid)) map.get(port).push(pid);
    }
  }
  return map;
}

/**
 * 监听端口表缓存。
 *
 * 看板 3 秒轮询一次、9 个项目共享，不能每个项目各跑一次 netstat。
 * 2 秒缓存既避免重复进程，又保证停止/启动后的状态能很快反映出来。
 */
let listenerCache = { at: 0, map: new Map() };

/**
 * 同一轮看板轮询里，多个项目会并发探测，共享同一个 in-flight 查询。
 * 没有它时 9 个项目会在缓存为空时同时起 9 个 netstat/ss/lsof。
 */
let listenerInFlight = null;

/**
 * 一次性获取"端口 → 监听 PID[]"。
 *
 * @param {boolean} [fresh] true 时绕过缓存（停止/释放等待用）
 * @returns {Promise<Map<number, number[]>>}
 */
export async function listeningPortMap(fresh = false) {
  const now = Date.now();
  if (!fresh && now - listenerCache.at < 2000) return listenerCache.map;
  if (!fresh && listenerInFlight) return listenerInFlight;

  const task = (async () => {
    const platform = currentPlatform();
    const map = new Map();

    if (platform === 'win32') {
      const r = await exec('netstat', ['-ano'], { timeoutMs: 6000 });
      if (r.ok) for (const [port, pids] of parseNetstatListeners(r.stdout)) map.set(port, pids);
    } else if (platform === 'linux') {
      const r = await exec('ss', ['-ltnp'], { timeoutMs: 6000 });
      if (r.ok) for (const [port, pids] of parseSsListeners(r.stdout)) map.set(port, pids);
    } else if (platform === 'darwin') {
      const r = await exec('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { timeoutMs: 6000 });
      if (r.ok) {
        for (const line of r.stdout.split('\n')) {
          const cells = line.trim().split(/\s+/);
          if (cells.length < 9) continue;
          const pid = Number.parseInt(cells[1], 10);
          const m = cells[8]?.match(/:(\d+)$/);
          if (!m) continue;
          const port = Number.parseInt(m[1], 10);
          if (!Number.isInteger(port) || port < 1) continue;
          if (!map.has(port)) map.set(port, []);
          if (Number.isInteger(pid) && pid > 0 && !map.get(port).includes(pid)) map.get(port).push(pid);
        }
      }
    }

    listenerCache = { at: Date.now(), map };
    return map;
  })();

  if (!fresh) {
    listenerInFlight = task;
    const clear = () => {
      if (listenerInFlight === task) listenerInFlight = null;
    };
    task.then(clear, clear);
  }
  return task;
}

/**
 * 查询多个端口上监听的 PID 并集。
 *
 * @param {number[]} ports
 * @returns {Promise<number[]>}
 */
export async function pidsOnPorts(ports) {
  const all = new Set();
  for (const port of ports) {
    for (const pid of await pidsOnPort(port)) all.add(pid);
  }
  return [...all].sort((a, b) => a - b);
}

/* ============================================================
   进程名 → PID
   ============================================================ */

/**
 * 按镜像名查 PID（跨平台）。
 *
 * Windows: tasklist /fi "imagename eq X.exe" /nh /fo csv
 * POSIX:   ps -Ao pid=,comm= 后本地过滤（pgrep 输出不含完整路径，兼容性差）
 *
 * @param {string} imageName 例如 "wb2api.exe" 或 "node"
 * @returns {Promise<number[]>}
 */
export async function pidsByImageName(imageName) {
  const platform = currentPlatform();
  const target = imageName.toLowerCase();
  // Windows 的 tasklist 用 imagename eq，区分大小写不敏感；这里统一小写比较
  const bare = target.replace(/\.exe$/, '');

  if (platform === 'win32') {
    const r = await exec('tasklist', ['/fi', `imagename eq ${imageName}`, '/nh', '/fo', 'csv']);
    if (!r.ok) return [];
    const pids = [];
    for (const line of r.stdout.split(/\r?\n/)) {
      const cells = line.match(/"([^"]*)"/g)?.map((c) => c.slice(1, -1));
      if (!cells || cells.length < 2) continue;
      if (cells[0]?.toLowerCase() !== target) continue;
      const pid = Number.parseInt(cells[1], 10);
      if (Number.isInteger(pid) && pid > 0) pids.push(pid);
    }
    return [...new Set(pids)].sort((a, b) => a - b);
  }

  // POSIX：ps -Ao pid=,comm= 输出 "PID COMMAND"
  const r = await exec('ps', ['-Ao', 'pid=,comm=']);
  if (!r.ok) return [];
  const pids = [];
  for (const line of r.stdout.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number.parseInt(m[1], 10);
    const name = m[2].trim().toLowerCase();
    // comm 可能是 "node" 或 "wb2api"，做包含匹配以兼容路径形式
    if (name === bare || name.includes(bare)) {
      if (Number.isInteger(pid) && pid > 0) pids.push(pid);
    }
  }
  return [...new Set(pids)].sort((a, b) => a - b);
}

/**
 * 查 PID 对应的进程名（用于错误提示"端口被谁占了"）。
 *
 * @param {number} pid
 * @returns {Promise<string|null>}
 */
export async function imageNameOfPid(pid) {
  const platform = currentPlatform();

  if (platform === 'win32') {
    const r = await exec('tasklist', ['/fi', `pid eq ${pid}`, '/nh', '/fo', 'csv']);
    if (!r.ok) return null;
    for (const line of r.stdout.split(/\r?\n/)) {
      const cells = line.match(/"([^"]*)"/g)?.map((c) => c.slice(1, -1));
      if (cells?.[0] && Number.parseInt(cells[1], 10) === pid) return cells[0];
    }
    return null;
  }

  const r = await exec('ps', ['-o', 'comm=', '-p', String(pid)]);
  return r.ok ? r.stdout.trim() || null : null;
}

/* ============================================================
   进程 → 命令行
   ============================================================ */

/**
 * 进程命令行缓存。
 *
 * 为什么缓存：看板每 3 秒轮询一次 /api/projects，如果每个项目都单独
 * 起一个 PowerShell 查命令行，9 个项目就是 9 次 300ms 的进程启动。
 * 这里一次查全机、共享 5 秒，探测开销可以忽略。
 *
 * 为什么不用 wmic：Windows 11 24H2（本机 build 26100）已经移除 wmic，
 * 必须走 Get-CimInstance。PowerShell 启动慢，所以更不能按 PID 逐个查。
 */
let processInfoCache = { at: 0, map: new Map() };

/** 批量查询失败时间。短时间内不重复起 PowerShell，避免 WMI 故障时形成查询风暴。 */
let processInfoFailAt = 0;

/** 批量查询失败告警节流：看板 3 秒轮询一次，30 秒内只记一条，避免刷屏 */
let processInfoWarnAt = 0;

/**
 * 批量查询失败时记录一次 warn（30 秒节流），便于下次排查"命令行为什么读不到"。
 *
 * @param {string} reason
 */
function warnProcessInfoFailure(reason) {
  const now = Date.now();
  if (now - processInfoWarnAt < 30000) return;
  processInfoWarnAt = now;
  logger.warn('进程命令行批量查询失败，已降级为按 PID 精确查询', { reason });
}

/**
 * 拉取全机 PID → 命令行映射（Windows）或 PID → 命令行（POSIX）。
 *
 * 返回 { map, ok }：ok=false 表示本次查询失败（或结果为空），调用方不能把它
 * 当成"机器上没有任何进程"的有效缓存——否则运行中的项目会被误判为外部进程。
 *
 * @param {boolean} [fresh] true 时绕过缓存（停止前校验用，避免拿到 5 秒前的旧进程）
 * @returns {Promise<{ map: Map<number, string|null>, ok: boolean }>}
 */
async function loadProcessInfo(fresh = false) {
  const now = Date.now();
  if (!fresh && now - processInfoCache.at < 5000) {
    return { map: processInfoCache.map, ok: true };
  }
  // 批量查询刚失败过：短时间内不要反复起 PowerShell（看板 3 秒一轮、多个项目
  // 并发探测时会放大成查询风暴），直接返回失败让调用方走按 PID 精确查询。
  if (!fresh && now - processInfoFailAt < 5000) {
    return { map: new Map(), ok: false };
  }

  /** @type {Map<number, string|null>} */
  const map = new Map();
  let ok = false;
  let reason = '';
  const platform = currentPlatform();

  if (platform === 'win32') {
    const r = await execPowershell(
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' +
        'Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress',
      { timeoutMs: 8000 },
    );
    if (!r.ok) {
      reason = r.error || 'PowerShell 执行失败';
    } else {
      try {
        const text = r.stdout.replace(/^\uFEFF/, '').trim();
        if (text) {
          const data = JSON.parse(text);
          for (const item of Array.isArray(data) ? data : [data]) {
            const pid = Number.parseInt(item?.ProcessId, 10);
            if (!Number.isInteger(pid) || pid <= 0) continue;
            map.set(pid, typeof item.CommandLine === 'string' ? item.CommandLine : null);
          }
          ok = map.size > 0;
          if (!ok) reason = 'PowerShell 返回的进程表为空';
        } else {
          reason = 'PowerShell 输出为空';
        }
      } catch {
        // PowerShell 输出被截断/混入告警时放弃本次缓存，调用方按"未知"处理
        reason = 'PowerShell 输出无法解析为 JSON';
      }
    }
  } else if (platform === 'linux') {
    try {
      for (const entry of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const raw = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8');
          map.set(Number(entry), raw.split('\0').join(' ').trim() || null);
        } catch {
          // 进程已退出或权限不足，跳过
        }
      }
      ok = map.size > 0;
      if (!ok) reason = '/proc 下没有可读的进程命令行';
    } catch {
      // /proc 不可用
      reason = '/proc 不可用';
    }
  } else if (platform === 'darwin') {
    const r = await exec('ps', ['-Ao', 'pid=,command=']);
    if (!r.ok) {
      reason = r.error || 'ps 执行失败';
    } else {
      for (const line of r.stdout.split('\n')) {
        const m = line.trim().match(/^(\d+)\s+(.*)$/);
        if (!m) continue;
        map.set(Number.parseInt(m[1], 10), m[2] || null);
      }
      ok = map.size > 0;
      if (!ok) reason = 'ps 返回的进程表为空';
    }
  } else {
    reason = `不支持的平台：${platform}`;
  }

  if (ok) {
    processInfoCache = { at: Date.now(), map };
    processInfoFailAt = 0;
  } else {
    // 查询失败：不要把空 Map 当成有效缓存（保留旧缓存与时间戳），
    // 并记录一次便于排查——这是"运行中的项目被判成外部进程"的源头。
    processInfoFailAt = Date.now();
    warnProcessInfoFailure(reason || '未知原因');
  }
  return { map, ok };
}

/**
 * 按 PID 精确查询命令行（批量表缺失或读不到时的兜底）。
 *
 * 批量查询偶尔会整体失败（PowerShell 超时、WMI 忙），此时旧实现直接返回
 * null，调用方会把"读不到"误判成"已验证的外部进程"。这里按 PID 单查一次：
 * Windows 用 Get-CimInstance 的 -Filter；Linux 读 /proc/<pid>/cmdline；
 * macOS 用 ps -p <pid> -o command=。
 *
 * Windows 仅在 exec 失败（ok=false）时等 200ms 重试一次；ok=true 但输出为空
 * 说明进程不存在或没有命令行，重试没有意义。
 *
 * @param {number} pid
 * @returns {Promise<string|null>}
 */
async function commandLineOfPidExact(pid) {
  const platform = currentPlatform();

  if (platform === 'win32') {
    const script =
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' +
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).CommandLine`;
    let r = await execPowershell(script, { timeoutMs: 5000 });
    if (!r.ok) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      r = await execPowershell(script, { timeoutMs: 5000 });
    }
    if (!r.ok) return null;
    return r.stdout.replace(/^\uFEFF/, '').trim() || null;
  }

  if (platform === 'linux') {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      return raw.split('\0').join(' ').trim() || null;
    } catch {
      return null;
    }
  }

  if (platform === 'darwin') {
    const r = await exec('ps', ['-p', String(pid), '-o', 'command='], { timeoutMs: 5000 });
    return r.ok ? r.stdout.trim() || null : null;
  }

  return null;
}

/**
 * 查 PID 的完整命令行。
 *
 * 用于判断"端口上的进程到底是不是这个项目的"——只看端口会误判：
 * 例如 Remotion 渲染也在 3000 端口，会让 githubPopularProjects 显示运行中。
 *
 * 查询顺序：批量表 → 按 PID 精确查 →（非 fresh 时）强制刷新批量表再查一遍 →
 * 再按 PID 精确查一遍。任何一步拿到就返回，全拿不到返回 null。
 * 这里绝不抛异常：调用方要据此区分"确认外部"与"无法确认"。
 *
 * @param {number} pid
 * @param {{ fresh?: boolean }} [options]
 * @returns {Promise<string|null>}
 */
export async function commandLineOfPid(pid, options = {}) {
  const id = Number(pid);
  if (!Number.isInteger(id) || id <= 0) return null;

  // 1. 批量表
  const first = await loadProcessInfo(options.fresh === true);
  const cached = first.map.get(id);
  if (typeof cached === 'string' && cached) return cached;

  // 2. 批量表没有/值为 null：按 PID 精确查
  const exact = await commandLineOfPidExact(id);
  if (exact) return exact;

  // 3. 仍拿不到且不是 fresh 请求：可能是 5 秒内刚启动的新进程，强制刷新一次。
  //    但如果批量查询本身失败了（first.ok=false），再刷一次大概率还是失败，
  //    而按 PID 精确查询已经试过——直接返回 null，避免多等一次 8 秒超时。
  if (options.fresh !== true && first.ok) {
    const refreshed = await loadProcessInfo(true);
    const again = refreshed.map.get(id);
    if (typeof again === 'string' && again) return again;

    const exactAgain = await commandLineOfPidExact(id);
    if (exactAgain) return exactAgain;
  }

  return null;
}

/* ============================================================
   进程终止
   ============================================================ */

/**
 * 结束一个进程。
 *
 * force=false 时先软杀（Windows 的 taskkill 无 /F 等同 WM_CLOSE；
 * POSIX 发 SIGTERM），给程序自己清理状态文件的机会。
 * force=true 时强杀（Windows /F；POSIX SIGKILL）。
 *
 * @param {number} pid
 * @param {boolean} force
 * @returns {Promise<{ ok: boolean, error: string|null }>}
 */
export async function killPid(pid, force) {
  const platform = currentPlatform();

  if (platform === 'win32') {
    const args = force ? ['/F', '/PID', String(pid)] : ['/PID', String(pid)];
    const r = await exec('taskkill', args, { timeoutMs: 10000 });
    // 进程已退出时 taskkill 返回非 0，属正常
    if (!r.ok && /not found|不存在|没有找到/i.test(`${r.stdout}${r.stderr}`)) {
      return { ok: true, error: null };
    }
    return { ok: r.ok, error: r.ok ? null : (r.stderr || r.stdout) };
  }

  const r = await exec('kill', [force ? '-9' : '-15', String(pid)], { timeoutMs: 10000 });
  if (!r.ok && /no such process/i.test(r.stderr)) {
    return { ok: true, error: null };
  }
  return { ok: r.ok, error: r.ok ? null : r.stderr };
}

/**
 * 结束一批进程。
 *
 * @param {number[]} pids
 * @param {boolean} force
 * @returns {Promise<void>}
 */
export async function killPids(pids, force) {
  for (const pid of pids) {
    await killPid(pid, force);
  }
}

/* ============================================================
   脚本执行
   ============================================================ */

/**
 * 平台相关的启动命令包装。
 *
 * Windows 的 .bat/.cmd 必须经 cmd.exe /c；POSIX 的 .sh 直接用 bash。
 * 这样 registry 里可以统一写脚本名，不必为每个平台各写一条。
 *
 * @param {string} script 脚本文件名，如 "start.bat" 或 "start.sh"
 * @returns {{ command: string, args: string[] }}
 */
export function wrapScript(script) {
  if (IS_WINDOWS) {
    return { command: 'cmd.exe', args: ['/c', script] };
  }
  return { command: 'bash', args: [script] };
}

/**
 * 打开一个 URL（跨平台）。
 *
 * @param {string} url
 * @returns {Promise<{ ok: boolean }>}
 */
export async function openUrl(url) {
  const platform = currentPlatform();
  const map = {
    win32: ['cmd', ['/c', 'start', '', url]],
    darwin: ['open', [url]],
    linux: ['xdg-open', [url]],
  };
  const cmd = map[platform];
  if (!cmd) return { ok: false };
  const r = await exec(cmd[0], cmd[1], { timeoutMs: 10000 });
  return { ok: r.ok };
}

/** 供错误提示用：当前平台名 */
export function platformLabel() {
  return `${os.platform()} ${os.arch()}`;
}
