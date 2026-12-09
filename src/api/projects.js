/**
 * 项目 API：状态聚合 + 生命周期 + 更新。
 *
 * 这一层把所有 core 能力编排成看板需要的数据形状。
 * 关键约束：GET /api/projects 会被前端每 3 秒轮询一次，所以必须快——
 * git fetch 这种慢操作只在后台定时做，绝不放在这个请求里。
 */

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { loadRegistry, portsOf, VERSION, MANAGER_PORT } from '../core/registry.js';
import { probeProject } from '../core/probe.js';
import { detectVersion } from '../core/version.js';
import { gitSnapshot } from '../core/git.js';
import { startProject, stopProject, restartProject, getRuntime } from '../core/process.js';
import { updateProject } from '../core/update.js';
import { readProjectLog } from '../util/logger.js';
import { logger } from '../util/logger.js';

/**
 * 虚拟网卡/容器网桥：远程访问用不到，列出来只会添乱。
 * 保留真实网卡（以太网/WLAN）、Tailscale 和常见 VPN（tun/tap）。
 */
const VIRTUAL_IFACE_RE = /vmnet|vmware|vbox|virtualbox|hyper-?v|vethernet|wsl|docker|podman|br-|virbr|veth|loopback|bluetooth|teredo|isatap/i;

/** Tailscale 地址段 100.64.0.0/10 */
function isTailscaleIp(ip) {
  const m = /^100\.(\d+)\./.exec(ip);
  return Boolean(m) && Number(m[1]) >= 64 && Number(m[1]) <= 127;
}

/** 本机所有非回环 IPv4（过滤虚拟网卡，Tailscale 排最前） */
function localIPv4s() {
  const out = [];
  for (const [iface, list] of Object.entries(os.networkInterfaces())) {
    if (VIRTUAL_IFACE_RE.test(iface)) continue;
    for (const info of list ?? []) {
      if (info.family !== 'IPv4' && info.family !== 4) continue;
      if (info.internal) continue;
      if (info.address.startsWith('169.254.')) continue; // link-local
      out.push({ address: info.address, iface });
    }
  }
  const rank = (a) => (isTailscaleIp(a.address) ? 0 : 1);
  return out.sort((a, b) => rank(a) - rank(b) || a.iface.localeCompare(b.iface));
}

/** host（不含端口）是否为本机回环 */
function isLoopbackHost(host) {
  return ['127.0.0.1', 'localhost', '::1'].includes(host);
}

/** 从 Host 头（如 100.65.61.59:8780）取 hostname；非法返回 null */
function hostnameOf(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return null;
  if (!/^[A-Za-z0-9.:[\]-]{1,255}$/.test(hostHeader)) return null;
  try {
    return new URL(`http://${hostHeader}`).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return null;
  }
}

/** 是否从非回环地址访问（决定地址列表里要不要保留 127.0.0.1） */
function isRemoteAccess(hostHeader) {
  const host = hostnameOf(hostHeader);
  return host !== null && !isLoopbackHost(host);
}

/**
 * 去掉根路径末尾的 "/"：http://h:80/ → http://h:80
 *
 * 项目地址常被写成 `http://100.65.61.59/`。同一张卡片同时显示配置地址和
 * 各网卡地址，末尾斜杠会让它们长得不一致（"100.65.61.59/" vs "10.8.0.18"）。
 * 真正的路径（如 /panel/）保持原样。
 *
 * @param {string} url
 * @returns {string}
 */
export function withoutRootSlash(url) {
  if (typeof url !== 'string') return url;
  return url.replace(/^(https?:\/\/[^/?#]+)\/(?=$|[?#])/i, '$1');
}

/**
 * 把一个 URL 的 host 替换成本机每个 IPv4，保留端口、路径与查询串。
 *
 * 本地访问也展开（方便把地址复制给手机/其他设备）；唯一区别是回环地址：
 * 本地访问保留它（点击最直接），远程访问丢掉它（它指向访问者自己的机器）。
 *
 * @param {string} url
 * @param {boolean} remote
 * @returns {string[]}
 */
function expandUrl(url, remote) {
  if (!url) return [];
  url = withoutRootSlash(url);
  let base;
  try {
    base = new URL(url);
  } catch {
    return [url];
  }

  const host = base.hostname.replace(/^\[|\]$/g, '');
  const locals = localIPv4s().map((i) => i.address);
  // 不是本机地址（公网域名、别的机器）：原样返回，别硬套网卡
  if (!isLoopbackHost(host) && !locals.includes(host)) return [url];

  const suffix = `${base.pathname === '/' ? '' : base.pathname}${base.search}${base.hash}`;
  const urls = [];
  const seen = new Set();
  const add = (u) => {
    if (!u || seen.has(u)) return;
    seen.add(u);
    urls.push(u);
  };

  // 配置的地址放最前（本地就是 127.0.0.1，点开最快）；远程访问时回环地址没意义
  if (!remote || !isLoopbackHost(host)) add(url);

  for (const ip of locals) {
    if (ip === host) continue;
    add(`${base.protocol}//${ip}${base.port ? `:${base.port}` : ''}${suffix}`);
  }
  return urls.length > 0 ? urls : [url];
}

/**
 * 管理器自身的可访问地址。
 *
 * 先给「当前正在使用的地址」，再列全部本机 IPv4（Tailscale 优先）。
 * 本地访问也列全部地址：把局域网/Tailscale 地址复制到手机或别的设备就能直接打开。
 *
 * @param {string} [hostHeader] 请求的 Host 头
 * @returns {string[]}
 */
function selfUrls(hostHeader) {
  const fmt = (h) => `http://${h.includes(':') ? `[${h}]` : h}:${MANAGER_PORT}`;
  const urls = [];
  const add = (u) => {
    if (u && !urls.includes(u)) urls.push(u);
  };

  const host = hostnameOf(hostHeader);
  if (host) add(`http://${hostHeader}`); // 浏览器当前使用的地址（含端口/域名）

  for (const i of localIPv4s()) add(fmt(i.address));

  if (urls.length === 0) {
    const bind = process.env.GPI_HOST || '127.0.0.1';
    add(fmt(bind === '0.0.0.0' || bind === '::' ? '127.0.0.1' : bind));
  }
  return urls;
}


/**
 * 注册表里声明的伴随服务（与主服务共同启停）。
 *
 * @param {any} project
 * @returns {any[]}
 */
function companionsOf(project) {
  const list = project.start?.companions;
  if (!Array.isArray(list)) return [];
  return list.filter((c) => c && typeof c.command === 'string' && c.command.length > 0);
}

function companionLabel(c) {
  if (typeof c.name === 'string' && c.name) return c.name;
  const base = String(c.command ?? '').split(/[\\/]/).pop() || 'companion';
  return base.replace(/\.exe$/i, '');
}

/**
 * 看板要展示的服务清单：显式声明的 services + 伴随服务（自动补一条）。
 *
 * 这样 OpenViking 的 bot 不需要在 services 和 companions 里各写一遍端口，
 * 避免两处配置漂移。
 *
 * @param {any} project
 * @returns {any[]|null}
 */
function serviceListOf(project) {
  const list = Array.isArray(project.services) ? project.services.map((s) => ({ ...s })) : [];
  const seen = new Set(list.map((s) => s?.port).filter(Number.isInteger));

  for (const c of companionsOf(project)) {
    if (!Number.isInteger(c.port) || seen.has(c.port)) continue;
    seen.add(c.port);
    list.push({
      label: companionLabel(c),
      port: c.port,
      url: c.url ?? null,
      managed: true,
      required: c.required !== false,
    });
  }

  return list.length > 0 ? list : null;
}

/**
 * 单个项目的完整状态（看板卡片需要的全部字段）。
 *
 * @param {any} project
 * @returns {Promise<any>}
 */
export async function describeProject(project, options = {}) {
  const self = project.self === true;
  const [probe, git, version] = await Promise.all([
    probeProject(project),
    gitSnapshot(project.path),
    self ? Promise.resolve(VERSION) : detectVersion(project),
  ]);
  const rt = getRuntime(project.id);
  const ports = portsOf(project);
  const services = serviceListOf(project);
  const openPorts = probe.openPorts ?? [];

  // 部分运行：主服务在跑，但有 required 的伴随服务没起来。
  // 看板据此显示"部分运行"，并提供"补齐服务"动作（start 会跳过主服务只补缺失项）。
  const degraded =
    probe.running &&
    companionsOf(project).some(
      (c) => Number.isInteger(c.port) && c.required !== false && !openPorts.includes(c.port),
    );

  // 可更新性：
  //   git / git-fork → 必须是 git 仓库（启动器绝不为更新而 git init）
  //   command / release → 非 git 项目也能一键更新
  const updateStrategy = project.update?.strategy ?? 'none';
  const updatable =
    updateStrategy === 'command' ||
    updateStrategy === 'release' ||
    (git.isRepo && updateStrategy !== 'none');

  // 启动脚本存在性：缺脚本时启动必然失败，提前暴露比让用户点了报错好
  let startable = project.start?.command !== null && project.start?.command !== undefined;
  if (startable && project.start?.command) {
    const scriptPath = resolveStartScript(project);
    if (scriptPath && !fs.existsSync(scriptPath)) {
      startable = false;
    }
  }

  return {
    id: project.id,
    name: project.name,
    kind: project.kind,
    path: project.path,
    enabled: project.enabled !== false,
    notes: project.notes ?? null,
    // 管理器自身：看板据此隐藏启停按钮、显示"自身"标记
    self,
    // 版本号：清单/命令/git/ES jar 自动探测；自身用 VERSION 常量
    version,

    running: probe.running,
    runningVia: probe.via,
    openPorts,
    // 主端口被外部进程占用的明细（端口/PID/命令行），用于排障
    foreignPorts: probe.foreignPorts ?? [],
    // 主端口上有进程但命令行读不到、身份无法确认的明细（端口/PID），用于排障
    unverifiedPorts: probe.unverifiedPorts ?? [],
    pids: probe.pids ?? [],
    phase: rt.phase,
    lastError: rt.lastError,
    // 主服务在跑但有 required 伴随服务缺失：看板显示"部分运行"并允许补齐
    degraded,

    ports,
    // 登记路径是否还在：项目被搬走/删掉时卡片要能看出来，而不是启停时才失败
    pathExists: fs.existsSync(project.path),
    url: project.url ? withoutRootSlash(project.url) : null,
    // 同一地址在本机每张网卡上的可点链接（远程访问用，不用记 IP）
    urls: self ? selfUrls(options.host) : expandUrl(project.url, options.remote),
    // 多服务/伴随服务清单，看板用来逐个显示就绪状态
    services,
    // 自身条目的运行时长来自进程本身；其他项目来自管理器的启动记录
    uptimeSec: self
      ? Math.floor(process.uptime())
      : rt.startedAt && probe.running
        ? Math.floor((Date.now() - rt.startedAt) / 1000)
        : null,

    startable,
    updatable,
    git: {
      isRepo: git.isRepo,
      branch: git.branch,
      dirty: git.dirty,
      behind: git.behind,
      ahead: git.ahead,
      head: git.head,
      remotes: git.remotes,
    },
  };
}

/**
 * 管理器自身不允许被看板控制。
 *
 * 这不是权限问题，而是物理限制：停止自己 = 看板立刻消失，
 * 重启自己 = 先杀掉唯一能重新拉起自己的进程。启动同理——看板已经停了，
 * 没有人能点这个按钮。所以把动作明确拒绝，并告诉用户该怎么做。
 *
 * @param {any} project
 * @param {'start'|'stop'|'restart'|'update'} action
 * @returns {{ ok: false, message: string }|null}
 */
export function guardSelfAction(project, action) {
  if (project?.self !== true) return null;

  const messages = {
    start: '管理器不能启动自身：它正在运行。若已停止，请从终端执行 node src/index.js。',
    stop: '管理器不能停止自身：停止后看板会立即消失。请用 Ctrl+C 或关闭终端。',
    restart: '项目接口不重启管理器：请用自身卡片上的「重启」按钮（重启期间看板会断开几秒）。',
    update: '项目接口不更新管理器：请用自身卡片上的「更新」按钮（git 更新 + 自检 + 重启）。',
  };
  return { ok: false, message: messages[action] ?? '管理器自身不可执行该操作。' };
}

/**
 * 解析启动脚本的绝对路径，用于存在性预检。
 *
 * 只处理两种可判定的形态：
 *   cmd.exe /c <脚本名>            → 脚本在 args 里
 *   <可执行文件>（无 args，如 wb2api.exe） → 就是 command 本身
 *
 * 复杂的 cmd 命令行（含 if / start / && / 管道，如桌面程序的启动命令）
 * 无法静态解析出脚本路径，直接返回 null 跳过检查——查不了不该误报成"不可启动"。
 *
 * @param {any} project
 * @returns {string|null}
 */
function resolveStartScript(project) {
  const cmd = (project.start?.command ?? '').toLowerCase();
  if (!cmd) return null;

  // cmd.exe /c xxx.bat：脚本是 /c 之后第一个参数
  if (cmd.endsWith('cmd.exe')) {
    const args = project.start.args ?? [];
    const script = args.find((a, i) => i > 0 && !a.startsWith('/') && !a.startsWith('-'));
    // 脚本名必须是单纯的文件名（可含路径分隔符），不能是复杂命令
    if (!script) return null;
    if (/[&|<>]|\bif\b|\bfor\b|\bstart\b/i.test(script)) return null;
    // 只有"看起来像文件"的 token 才做存在性检查。
    // `npm` / `node` / `python` 这类 PATH 命令在项目目录里当然找不到同名文件，
    // 不能据此判成不可启动——交给运行时决定。
    if (!/[.\\/]/.test(script)) return null;
    return path.resolve(project.path, script);
  }

  // 直接可执行文件且无参数：command 本身就是文件
  if (!project.start.args?.length) {
    if (/[&|<>]/.test(project.start.command)) return null;
    // 同理：不带扩展名/分隔符的裸命令名（node、npm…）不静态检查
    if (!/[.\\/]/.test(project.start.command)) return null;
    return path.resolve(project.path, project.start.command);
  }

  return null;
}

/**
 * 所有项目状态。
 *
 * @returns {Promise<{ projects: any[] }>}
 */
export async function describeAll(options = {}) {
  const { projects } = loadRegistry();
  const remote = isRemoteAccess(options.host);
  const described = await Promise.all(
    projects.map((p) => describeProject(p, { host: options.host, remote })),
  );
  return { projects: described };
}

/**
 * @param {string} id
 * @returns {Promise<any>}
 */
export async function describeOne(id) {
  const { projects } = loadRegistry();
  const project = projects.find((p) => p.id === id);
  if (!project) throw new Error(`项目不存在：${id}`);
  return describeProject(project);
}

/**
 * @param {string} id
 * @returns {Promise<{ ok: boolean, message: string }>}
 */
export async function start(id) {
  const { projects } = loadRegistry();
  const project = projects.find((p) => p.id === id);
  if (!project) throw new Error(`项目不存在：${id}`);
  const guarded = guardSelfAction(project, 'start');
  if (guarded) return guarded;
  const result = await startProject(project);
  logger.info('启动请求完成', { id, ...result });
  return result;
}

/**
 * @param {string} id
 * @returns {Promise<{ ok: boolean, message: string }>}
 */
export async function stop(id) {
  const { projects } = loadRegistry();
  const project = projects.find((p) => p.id === id);
  if (!project) throw new Error(`项目不存在：${id}`);
  const guarded = guardSelfAction(project, 'stop');
  if (guarded) return guarded;
  const result = await stopProject(project);
  logger.info('停止请求完成', { id, ...result });
  return result;
}

/**
 * @param {string} id
 * @returns {Promise<{ ok: boolean, message: string }>}
 */
export async function restart(id) {
  const { projects } = loadRegistry();
  const project = projects.find((p) => p.id === id);
  if (!project) throw new Error(`项目不存在：${id}`);
  const guarded = guardSelfAction(project, 'restart');
  if (guarded) return guarded;
  const result = await restartProject(project);
  logger.info('重启请求完成', { id, ...result });
  return result;
}

/**
 * @param {string} id
 * @returns {Promise<{ ok: boolean, message: string, output?: string }>}
 */
export async function update(id) {
  const { projects } = loadRegistry();
  const project = projects.find((p) => p.id === id);
  if (!project) throw new Error(`项目不存在：${id}`);
  const guarded = guardSelfAction(project, 'update');
  if (guarded) return guarded;
  const result = await updateProject(project);
  logger.info('更新请求完成', { id, ok: result.ok, message: result.message });
  return result;
}

/**
 * 批量更新。顺序执行而非并发——并发 pull 会让网络互相抢占，
 * 且输出交错后人看不懂谁失败了。
 *
 * @returns {Promise<{ results: any[] }>}
 */
export async function updateAll() {
  const { projects } = loadRegistry();
  const results = [];
  for (const project of projects) {
    // 自身不参与批量更新：它不能在看板里更新自己（见 guardSelfAction），
    // 也不该在"成功 x/y"里被算成一个失败项。
    if (project.self === true) continue;
    if (!project.enabled) {
      results.push({ id: project.id, name: project.name, ok: false, message: '已禁用，跳过' });
      continue;
    }
    try {
      const r = await updateProject(project);
      results.push({ id: project.id, name: project.name, ...r });
    } catch (err) {
      results.push({ id: project.id, name: project.name, ok: false, message: err.message });
    }
  }
  return { results };
}

/**
 * @param {string} id
 * @param {number} [lines]
 */
export function logs(id, lines = 200) {
  return { id, lines: readProjectLog(id, lines) };
}
