/**
 * 三级状态探测：TCP / 进程名 / PID，任一命中即算运行中。
 *
 * 刻意不做 HTTP 探活：探活要等首字节，慢，且可能被路由 404 干扰。
 * TCP 连上就说明端口在监听，对"启停"这个目的足够。
 */

import net from 'node:net';
import {
  pidsByImageName,
  pidsOnPort,
  imageNameOfPid,
  commandLineOfPid,
  listeningPortMap,
} from './platform.js';

/**
 * TCP 连接测试：能连上说明端口在监听。
 *
 * @param {number} port
 * @param {string} [host]
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
export function isPortOpen(port, host = '127.0.0.1', timeoutMs = 1200) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));

    socket.connect(port, host);
  });
}

/**
 * 批量探测端口，任一开放即返回 true。
 *
 * @param {number[]} ports
 * @returns {Promise<boolean>}
 */
export async function anyPortOpen(ports) {
  for (const port of ports) {
    if (await isPortOpen(port)) return true;
  }
  return false;
}

/**
 * 按镜像名探测进程是否存活。
 *
 * @param {string} imageName
 * @returns {Promise<boolean>}
 */
export async function isProcessRunning(imageName) {
  return (await pidsByImageName(imageName)).length > 0;
}

/**
 * PID 存活探测（process.kill(pid, 0) 不抛错即活着）。
 *
 * @param {number|null|undefined} pid
 * @returns {boolean}
 */
export function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM 表示进程存在但无权发信号——也算活着
    return err.code === 'EPERM';
  }
}

/**
 * 端口是否在监听。
 *
 * 以 netstat 监听表为准、TCP 连接为兜底：机器 100% CPU 时，连 127.0.0.1
 * 的 TCP 握手也可能超过 1.2s 超时，旧实现会把活着的后端判成"未运行"，
 * 而点启动又走 netstat 判定"已在运行"——看板因此来回闪。
 *
 * @param {number} port
 * @param {{ fresh?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
export async function isPortListening(port, options = {}) {
  const map = await listeningPortMap(options.fresh === true);
  if (map.has(port)) return true;
  return isPortOpen(port);
}

/**
 * 主端口：项目自己的主服务端口。
 *
 * 为什么不能拿 ports 全集当主端口：AutoTestHub 的 ports = [8686, 5173]，
 * 后端死了但前端 Vite 还活着时，只看"任意端口开着"会误判整个项目在运行，
 * 启动逻辑也会因此拒绝拉起后端。主端口只认 project.port。
 *
 * @param {any} project
 * @returns {number|null}
 */
export function primaryPortOf(project) {
  if (Number.isInteger(project?.port) && project.port > 0) return project.port;
  if (Array.isArray(project?.ports)) {
    const p = project.ports.find((n) => Number.isInteger(n) && n > 0);
    if (p) return p;
  }
  return null;
}

/**
 * 是否配置了"端口归属校验"规则。
 *
 * 没有配置时保持旧行为（端口开着就算项目的），保证老项目不被这次改动影响；
 * 配置了 stop.match / imageName 的项目才会做命令行身份核对，避免把
 * 占用同一端口的其他程序（如 Remotion 的 3000）误认成项目进程。
 *
 * @param {any} project
 * @returns {boolean}
 */
export function hasIdentityRule(project) {
  const stop = project?.stop;
  return Boolean(
    (typeof stop?.match === 'string' && stop.match.trim()) ||
      (typeof stop?.imageName === 'string' && stop.imageName) ||
      (Array.isArray(stop?.imageNames) && stop.imageNames.length > 0),
  );
}

/**
 * 编译 stop.match。非法正则视为未配置（registry 校验会提前拦截）。
 *
 * @param {any} project
 * @returns {RegExp|null}
 */
function matchRegexOf(project) {
  const raw = project?.stop?.match;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return new RegExp(raw, 'i');
  } catch {
    return null;
  }
}

/**
 * 取出项目声明的镜像名（stop.imageName + stop.imageNames），统一小写。
 *
 * @param {any} project
 * @returns {string[]}
 */
function declaredImageNames(project) {
  return [
    project?.stop?.imageName,
    ...(Array.isArray(project?.stop?.imageNames) ? project.stop.imageNames : []),
  ]
    .filter((n) => typeof n === 'string' && n)
    .map((n) => n.toLowerCase());
}

/** 正则转义，用于把声明的 exe 名安全地嵌进边界匹配。 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 命令行里是否出现了声明的 exe 名（按路径/空白/引号边界匹配）。
 *
 * 不能用 includes：声明 app.exe 时，C:/tools/myapp.exe 会被误判成同一个程序。
 *
 * @param {string} commandLine
 * @param {string} name 已转小写的声明名
 * @returns {boolean}
 */
function commandLineMentionsExe(commandLine, name) {
  if (!name.includes('.')) return false;
  const re = new RegExp(`(?:^|[\\\\/\\s"'])${escapeRegExp(name)}(?:$|[\\s"'])`, 'i');
  return re.test(commandLine);
}

/**
 * 根据已有证据判定 PID 归属——纯函数，便于单测，也把三态语义集中在一处。
 *
 * 三种结果（调用方必须区别对待）：
 *   1. owned=true  / verified=true  确认属于本项目
 *   2. owned=false / verified=true  确认是外部进程（命令行可读且不匹配任何规则）
 *   3. owned=false / verified=false 无法确认（命令行读不到，不能当成外部进程）
 *
 * 没有配置身份规则时保持旧语义：owned=true / verified=false。
 *
 * @param {any} project
 * @param {number} pid
 * @param {{ commandLine?: string|null, imageName?: string|null }} [evidence]
 * @returns {{ owned: boolean, verified: boolean, commandLine: string|null, imageName: string|null }}
 */
export function classifyPidOwnership(project, pid, evidence = {}) {
  const commandLine =
    typeof evidence.commandLine === 'string' && evidence.commandLine.trim()
      ? evidence.commandLine
      : null;
  const imageName =
    typeof evidence.imageName === 'string' && evidence.imageName ? evidence.imageName : null;

  if (!hasIdentityRule(project)) {
    return { owned: true, verified: false, commandLine, imageName };
  }

  // 规则 1：命令行命中 stop.match
  const rgx = matchRegexOf(project);
  if (rgx && commandLine && rgx.test(commandLine)) {
    return { owned: true, verified: true, commandLine, imageName };
  }

  const images = declaredImageNames(project);

  // 规则 2：镜像名命中声明的 imageName/imageNames
  if (images.length > 0 && imageName && images.includes(imageName.toLowerCase())) {
    return { owned: true, verified: true, commandLine, imageName };
  }

  // 规则 3：包装器场景。pip 的 console-script（openviking-server.exe 等）真正跑在
  // python.exe 里，镜像名永远是 python.exe，被声明的 exe 名只出现在命令行参数中。
  // 只比对带扩展名的名字，并按路径/空白/引号边界匹配，避免 myapp.exe 命中 app.exe。
  if (images.length > 0 && commandLine) {
    const wrapper = images.find((n) => commandLineMentionsExe(commandLine, n));
    if (wrapper) {
      return { owned: true, verified: true, commandLine, imageName };
    }
  }

  // 命令行读不到：无法确认。绝不能当成"已验证的外部进程"，
  // 否则 PowerShell/WMI 瞬时失败就会让运行中的项目被判成未运行、停止被拒绝。
  if (!commandLine) {
    return { owned: false, verified: false, commandLine: null, imageName };
  }

  // 命令行可读但不匹配任何规则：确认外部
  return { owned: false, verified: true, commandLine, imageName };
}

/**
 * 判断一个 PID 是否属于该项目。
 *
 * 返回三态：
 *   owned=true                 属于本项目
 *   owned=false, verified=true 确认是外部进程（典型：3000 端口被 Remotion 渲染占用，
 *                              而 githubPopularProjects 的主端口也是 3000）
 *   owned=false, verified=false 无法确认（命令行读不到），调用方不能据此拒绝启停
 *
 * @param {any} project
 * @param {number} pid
 * @param {{ fresh?: boolean }} [options]
 * @returns {Promise<{ owned: boolean, verified: boolean, commandLine: string|null, imageName: string|null }>}
 */
export async function pidOwnership(project, pid, options = {}) {
  if (!hasIdentityRule(project)) {
    return { owned: true, verified: false, commandLine: null, imageName: null };
  }

  const commandLine = await commandLineOfPid(pid, { fresh: options.fresh === true });
  const rgx = matchRegexOf(project);
  if (rgx && commandLine && rgx.test(commandLine)) {
    return classifyPidOwnership(project, pid, { commandLine, imageName: null });
  }

  // 镜像名只在声明了 imageName/imageNames 时才查——多一次 tasklist 是成本
  let imageName = null;
  if (declaredImageNames(project).length > 0) {
    imageName = await imageNameOfPid(pid);
  }

  return classifyPidOwnership(project, pid, { commandLine, imageName });
}

/**
 * 判断端口的占用者是否属于该项目。
 *
 * 返回里的三个数组互斥：
 *   matched    确认属于本项目
 *   foreign    确认是外部进程
 *   unverified 无法确认（命令行读不到）
 * verified 仅在 unverified 为空时为 true。
 *
 * @param {any} project
 * @param {number} port
 * @param {{ fresh?: boolean, pids?: number[] }} [options]
 * @returns {Promise<{ open: boolean, owned: boolean, pids: number[], matched: any[], foreign: any[], unverified: any[], verified: boolean }>}
 */
export async function portOwnership(project, port, options = {}) {
  let pids = Array.isArray(options.pids) ? options.pids : null;
  if (!pids || pids.length === 0) pids = await pidsOnPort(port);
  if (pids.length === 0) {
    // 查不到 PID 不等于端口空闲：netstat/ss/lsof 可能失败或权限不足。
    // 用 TCP 兜底确认；端口在监听但拿不到 PID 时按旧语义视为"已在运行"，
    // 避免 startProject 误判空闲后拉起一个 bind 失败的新进程。
    const open = await isPortOpen(port);
    return {
      open,
      owned: true,
      pids: [],
      matched: [],
      foreign: [],
      unverified: [],
      verified: false,
    };
  }
  if (!hasIdentityRule(project)) {
    return {
      open: true,
      owned: true,
      pids,
      matched: [],
      foreign: [],
      unverified: [],
      verified: false,
    };
  }

  const matched = [];
  const foreign = [];
  const unverified = [];
  for (const pid of pids) {
    const own = await pidOwnership(project, pid, options);
    const item = { pid, ...own };
    if (own.owned) matched.push(item);
    else if (own.verified) foreign.push(item);
    else unverified.push(item);
  }
  return {
    open: true,
    owned: matched.length > 0,
    pids,
    matched,
    foreign,
    unverified,
    verified: unverified.length === 0,
  };
}

/**
 * 综合探测一个项目是否在运行。
 *
 * 优先级：端口（最可靠）→ 进程名 → PID。
 * 返回值带上判定依据，便于看板提示用户"这个状态是怎么来的"。
 *
 * 主端口的三态处理：
 *   - 确认属于本项目：running=true
 *   - 确认是外部进程：running=false，foreignPorts 带出 PID/命令行
 *   - 无法确认（命令行读不到）：按旧语义 running=true，unverifiedPorts 带出排障信息
 *
 * @param {any} project registry 中的项目条目
 * @returns {Promise<{ running: boolean, via: 'port'|'procname'|'pid'|'self'|null, pids: number[], openPorts: number[], foreignPorts: any[], unverifiedPorts: any[] }>}
 */
export async function probeProject(project) {
  // 主服务端口：只认 project.port（没有时退到 ports 第一个）。
  // 只有主端口决定 running——前端/伴随端口单独活着不能把项目显示成运行中。
  const primary = primaryPortOf(project);
  const mainPorts = new Set(
    primary
      ? [primary]
      : [
          ...(Array.isArray(project.ports) ? project.ports : []),
          ...(project.port ? [project.port] : []),
        ].filter(Number.isInteger),
  );

  // 探测范围要覆盖所有声明过的端口：主服务、子服务、伴随服务、停止端口。
  // 同一端口常被重复声明（如 backend 的 8686 同时出现在 port 和 stop.port），去重后再探测。
  const portSet = new Set([
    ...mainPorts,
    ...(Array.isArray(project.ports) ? project.ports : []),
    ...(Array.isArray(project.services) ? project.services.map((s) => s?.port) : []),
    ...(Array.isArray(project.start?.companions)
      ? project.start.companions.map((c) => c?.port)
      : []),
    ...(Array.isArray(project.stop?.ports) ? project.stop.ports : []),
    ...(project.stop?.port ? [project.stop.port] : []),
  ]);
  const ports = [...portSet].filter(Number.isInteger);

  // 0. 管理器自身：请求能走到这里，就说明这个进程一定活着。
  //    不连自己的端口——TCP 自连虽然也能成功，但多一次无意义的连接。
  if (project.self === true) {
    return {
      running: true,
      via: 'self',
      openPorts: ports,
      pids: [process.pid],
      foreignPorts: [],
      unverifiedPorts: [],
    };
  }

  // 1. 端口探测
  const open = [];
  /** @type {any[]} */
  const foreignPorts = [];
  /** @type {any[]} */
  const unverifiedPorts = [];
  if (ports.length > 0) {
    // netstat 监听表优先：高负载下 TCP 握手会超时，造成状态乱闪。
    // 表里没有的端口再用 TCP 兜底（覆盖 netstat 不可用/权限不足的场景）。
    const listeners = await listeningPortMap();
    for (const port of ports) {
      if (listeners.has(port) || (await isPortOpen(port))) open.push(port);
    }

    if (primary) {
      if (open.includes(primary)) {
        const own = await portOwnership(project, primary, { pids: listeners.get(primary) });
        if (own.owned) {
          return {
            running: true,
            via: 'port',
            openPorts: open,
            pids: [],
            foreignPorts,
            unverifiedPorts,
          };
        }
        // 有无法确认身份的进程（哪怕同时混着确认外部的）：不能判成未运行，
        // 否则点启动会被"已在运行"挡住、停止又会拒绝，项目彻底失控。
        // 按旧语义视为运行中，并带出 unverifiedPorts 供排障。
        if (own.unverified.length > 0) {
          unverifiedPorts.push({
            port: primary,
            pids: own.pids,
            reason: 'command-line-unavailable',
          });
          return {
            running: true,
            via: 'port',
            openPorts: open,
            pids: [],
            foreignPorts,
            unverifiedPorts,
          };
        }
        // 主端口被别的程序占着：不能算项目在运行（否则点启动会被"已在运行"挡住），
        // 也不能出现在 openPorts 里点亮服务 LED。
        foreignPorts.push({
          port: primary,
          pids: own.pids,
          // 只带出截断后的命令行：API 无鉴权，避免把任意进程的完整参数
          // （可能含 token/账号）原样暴露给能访问看板的人。
          commands: own.foreign
            .map((f) => f.commandLine)
            .filter(Boolean)
            .map((c) => (c.length > 200 ? `${c.slice(0, 200)}…` : c)),
        });
        const idx = open.indexOf(primary);
        if (idx >= 0) open.splice(idx, 1);
      }
    } else if (open.some((p) => mainPorts.has(p))) {
      // 没有声明主端口的旧项目：保持原来的"任一主端口开着即运行"
      return {
        running: true,
        via: 'port',
        openPorts: open,
        pids: [],
        foreignPorts,
        unverifiedPorts,
      };
    }
  }

  // 2. 进程名探测
  const imageName = project.stop?.imageName;
  if (imageName) {
    const pids = await pidsByImageName(imageName);
    if (pids.length > 0) {
      return { running: true, via: 'procname', openPorts: open, pids, foreignPorts, unverifiedPorts };
    }
  }

  // 3. PID 探测（管理器自己启动且拿到了 PID 时）
  if (project.state?.pid && isPidAlive(project.state.pid)) {
    return {
      running: true,
      via: 'pid',
      openPorts: open,
      pids: [project.state.pid],
      foreignPorts,
      unverifiedPorts,
    };
  }

  // 主服务没起来：openPorts 仍返回仍活着的伴随端口，看板据此点亮子服务 LED
  return { running: false, via: null, openPorts: open, pids: [], foreignPorts, unverifiedPorts };
}
