/**
 * registry.json 的读写与校验。
 *
 * 设计约束：这是唯一一份用户可手改的配置，所以校验要严（写坏了一启动就报错），
 * 但报错要具体（指出第几个项目的哪个字段），不能只抛 "invalid config"。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '../util/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
/** 默认注册表路径；GPI_REGISTRY_FILE 可指向另一份配置（测试/多套环境） */
const REGISTRY_PATH = path.join(ROOT, 'data', 'registry.json');

/**
 * 当前生效的注册表路径。
 *
 * 做成函数而不是常量：测试可以在进程内切换 GPI_REGISTRY_FILE，
 * 不会误写到用户的 data/registry.json。
 *
 * @returns {string}
 */
export function registryPath() {
  return process.env.GPI_REGISTRY_FILE || REGISTRY_PATH;
}

export const VALID_KINDS = [
  'node-service',
  'python-service',
  'java-service',
  'go-binary',
  'cli-tool',
  'desktop-app',
  'observe-only',
];
export const VALID_STOP_STRATEGIES = ['port', 'procname', 'command', 'none'];
export const VALID_UPDATE_STRATEGIES = ['git', 'git-fork', 'command', 'release', 'none'];

/** 管理器自身端口，注册表校验时用来检测被管项目是否冲突 */
export const MANAGER_PORT = 8780;

/** 管理器自身在看板里的条目 id。日志读取会自然命中 data/logs/manager.log */
export const SELF_PROJECT_ID = 'manager';

/** 管理器自身在看板里的显示名 */
export const SELF_PROJECT_NAME = '项目管理器';

/**
 * 用户可见版本号（带 V 前缀）。
 * package.json 的 version 字段按 npm 规范不带 V 前缀，两者语义一致。
 */
export const VERSION = 'V0.0.6';

/** 当前平台是否受支持（停止能力依赖 netstat/taskkill，仅 Windows 完整可用） */
export const PLATFORM_SUPPORTED = process.platform === 'win32';

/**
 * 展开配置里的可移植路径写法。
 *
 * 支持两种占位：
 *   ~/xxx          → 用户主目录
 *   ${ENV_NAME}    → 环境变量
 *
 * 为什么需要：开源仓库里不能写死 C:/Users/<你的名字>/...。
 * 示例配置用 ~ 表示；用户本机那份 registry.json（不入库）写绝对路径也可以。
 *
 * @param {string} value
 * @returns {string}
 */
export function expandPath(value) {
  if (typeof value !== 'string' || value.length === 0) return value;

  let out = value;
  if (out === '~') out = os.homedir();
  else if (out.startsWith('~/') || out.startsWith('~\\')) out = path.join(os.homedir(), out.slice(2));

  out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name) =>
    process.env[name] !== undefined ? process.env[name] : whole,
  );
  return out;
}

/**
 * 返回一份路径已展开的项目副本（不修改入参）。
 *
 * @param {any} project
 * @returns {any}
 */
function withExpandedPaths(project) {
  const next = { ...project, path: expandPath(project.path) };
  if (project.start) {
    next.start = {
      ...project.start,
      command:
        typeof project.start.command === 'string' ? expandPath(project.start.command) : project.start.command,
      args: Array.isArray(project.start.args) ? project.start.args.map(expandPath) : project.start.args,
    };
    if (project.start.afterReady) {
      next.start.afterReady = {
        ...project.start.afterReady,
        command:
          typeof project.start.afterReady.command === 'string'
            ? expandPath(project.start.afterReady.command)
            : project.start.afterReady.command,
        args: Array.isArray(project.start.afterReady.args)
          ? project.start.afterReady.args.map(expandPath)
          : project.start.afterReady.args,
      };
    }
    if (Array.isArray(project.start.companions)) {
      next.start.companions = project.start.companions.map((c) => ({
        ...c,
        command: typeof c?.command === 'string' ? expandPath(c.command) : c?.command,
        args: Array.isArray(c?.args) ? c.args.map(expandPath) : c?.args,
      }));
    }
  }
  if (project.stop) {
    next.stop = {
      ...project.stop,
      command: typeof project.stop.command === 'string' ? expandPath(project.stop.command) : project.stop.command,
      args: Array.isArray(project.stop.args) ? project.stop.args.map(expandPath) : project.stop.args,
    };
  }
  if (project.versionCommand) {
    next.versionCommand = {
      ...project.versionCommand,
      command:
        typeof project.versionCommand.command === 'string'
          ? expandPath(project.versionCommand.command)
          : project.versionCommand.command,
      args: Array.isArray(project.versionCommand.args)
        ? project.versionCommand.args.map(expandPath)
        : project.versionCommand.args,
    };
  }
  if (project.update?.strategy === 'command') {
    next.update = {
      ...project.update,
      command: typeof project.update.command === 'string' ? expandPath(project.update.command) : project.update.command,
      args: Array.isArray(project.update.args) ? project.update.args.map(expandPath) : project.update.args,
    };
  }
  return next;
}

/**
 * 管理器自身的看板条目。
 *
 * 它不是用户配置的一部分：loadRegistry() 每次动态注入，saveRegistry() 写盘时剥离。
 * 不写进 registry.json 的理由：
 *   - 路径就是代码根目录，写死绝对路径会破坏开源配置的可移植性；
 *   - 不允许用户误删或改成可启停——停止自己等于关掉看板；
 *   - 端口 8780 本来就禁止被其他条目占用，自身是唯一的合法使用者。
 *
 * kind=observe-only：状态由进程自身提供，不做 TCP 自连、不启动、不停止。
 * id=manager 与日志文件名对齐，日志按钮直接读 data/logs/manager.log。
 *
 * @returns {any}
 */
export function buildSelfProject() {
  return {
    id: SELF_PROJECT_ID,
    name: SELF_PROJECT_NAME,
    path: ROOT,
    enabled: true,
    self: true,
    // 内部标记：只有 loadRegistry() 动态注入的条目才带它。
    // saveRegistry() 据此剥离合成条目，而不会误删用户手写的 self 条目。
    _syntheticSelf: true,
    kind: 'observe-only',
    start: { command: null, args: [] },
    stop: { strategy: 'none' },
    url: `http://127.0.0.1:${MANAGER_PORT}`,
    port: MANAGER_PORT,
    startupTimeoutMs: 0,
    update: { strategy: 'none' },
    notes: '管理器自身：状态由当前进程提供，不能在看板里启停；可在卡片上重启或更新自己（重启期间看板会断开几秒）。',
  };
}

/**
 * 校验单个项目条目，返回错误信息数组（空数组 = 合法）。
 *
 * @param {any} p
 * @param {number} index
 * @returns {string[]}
 */
function validateProject(p, index) {
  const errors = [];
  const where = `projects[${index}]${p?.id ? ` (${p.id})` : ''}`;

  if (!p || typeof p !== 'object') {
    errors.push(`${where}: 必须是对象`);
    return errors;
  }
  // 合成条目是唯一允许声明管理器端口的项目（它本来就是管理器）
  const isSelf = p.self === true;
  if (typeof p.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(p.id)) {
    errors.push(`${where}.id: 必填，且只能含小写字母/数字/连字符`);
  }
  if (typeof p.name !== 'string' || p.name.length === 0) {
    errors.push(`${where}.name: 必填字符串`);
  }
  if (typeof p.path !== 'string' || p.path.length === 0) {
    errors.push(`${where}.path: 必填字符串`);
  }
  if (!VALID_KINDS.includes(p.kind)) {
    errors.push(`${where}.kind: 必须是 ${VALID_KINDS.join(' / ')}，得到 "${p.kind}"`);
  }

  // start
  const start = p.start;
  if (!start || typeof start !== 'object') {
    errors.push(`${where}.start: 必填对象`);
  } else if (start.command !== null && start.command !== undefined) {
    if (typeof start.command !== 'string') {
      errors.push(`${where}.start.command: 必须是字符串或 null`);
    }
    if (start.command !== null && !Array.isArray(start.args)) {
      errors.push(`${where}.start.args: command 非空时必须是数组`);
    }
  }
  // command 为 null 表示不可启动。两种正当场景：
  //   cli-tool     —— REA 这类 CLI/MCP 工具，无启停概念
  //   observe-only —— 只观察状态不启动（如与他人共用启动脚本的从属条目）
  if (start?.command === null && !['cli-tool', 'observe-only'].includes(p.kind)) {
    errors.push(`${where}.start.command 为 null 仅允许用于 kind=cli-tool 或 observe-only`);
  }
  if (start?.afterReady !== undefined) {
    const ar = start.afterReady;
    if (!ar || typeof ar !== 'object' || Array.isArray(ar)) {
      errors.push(`${where}.start.afterReady: 必须是对象`);
    } else {
      if (typeof ar.command !== 'string' || ar.command.length === 0) {
        errors.push(`${where}.start.afterReady.command: 必填字符串`);
      }
      if (ar.args !== undefined && (!Array.isArray(ar.args) || ar.args.some((a) => typeof a !== 'string'))) {
        errors.push(`${where}.start.afterReady.args: 必须是字符串数组`);
      }
      if (ar.detached !== undefined && typeof ar.detached !== 'boolean') {
        errors.push(`${where}.start.afterReady.detached: 必须是布尔值`);
      }
    }
  }

  // start.env：启动时附加的环境变量（如 vikingbot 需要声明外部 OpenViking 服务）。
  if (start?.env !== undefined) {
    if (!start.env || typeof start.env !== 'object' || Array.isArray(start.env)) {
      errors.push(`${where}.start.env: 必须是对象`);
    } else {
      for (const [k, v] of Object.entries(start.env)) {
        if (typeof v !== 'string') errors.push(`${where}.start.env.${k}: 必须是字符串`);
      }
    }
  }

  // companions：主服务就绪后需要一并拉起的伴随服务（如 OpenViking 的 vikingbot）。
  // 与 afterReady 的区别是带 port 就绪校验、参与启动结果与停止/重启端口集合。
  if (start?.companions !== undefined) {
    if (!Array.isArray(start.companions)) {
      errors.push(`${where}.start.companions: 必须是数组`);
    } else {
      start.companions.forEach((c, ci) => {
        const cw = `${where}.start.companions[${ci}]`;
        if (!c || typeof c !== 'object' || Array.isArray(c)) {
          errors.push(`${cw}: 必须是对象`);
          return;
        }
        if (typeof c.command !== 'string' || c.command.length === 0) {
          errors.push(`${cw}.command: 必填字符串`);
        }
        if (c.args !== undefined && (!Array.isArray(c.args) || c.args.some((a) => typeof a !== 'string'))) {
          errors.push(`${cw}.args: 必须是字符串数组`);
        }
        if (c.env !== undefined) {
          if (!c.env || typeof c.env !== 'object' || Array.isArray(c.env)) {
            errors.push(`${cw}.env: 必须是对象`);
          } else {
            for (const [k, v] of Object.entries(c.env)) {
              if (typeof v !== 'string') errors.push(`${cw}.env.${k}: 必须是字符串`);
            }
          }
        }
        if (c.detached !== undefined && typeof c.detached !== 'boolean') {
          errors.push(`${cw}.detached: 必须是布尔值`);
        }
        if (c.port !== undefined) {
          if (!Number.isInteger(c.port) || c.port < 1 || c.port > 65535) {
            errors.push(`${cw}.port: 必须是 1-65535 的整数`);
          } else if (c.port === MANAGER_PORT) {
            errors.push(`${cw}.port: ${MANAGER_PORT} 是管理器自身端口，不能复用`);
          }
        }
        if (c.timeoutMs !== undefined && (typeof c.timeoutMs !== 'number' || c.timeoutMs < 0)) {
          errors.push(`${cw}.timeoutMs: 必须是非负数`);
        }
        if (c.required !== undefined && typeof c.required !== 'boolean') {
          errors.push(`${cw}.required: 必须是布尔值`);
        }
        if (c.name !== undefined && (typeof c.name !== 'string' || c.name.length === 0)) {
          errors.push(`${cw}.name: 必须是非空字符串`);
        }
      });
    }
  }

  // stop
  const stop = p.stop;
  if (!stop || typeof stop !== 'object') {
    errors.push(`${where}.stop: 必填对象`);
  } else {
    if (!VALID_STOP_STRATEGIES.includes(stop.strategy)) {
      errors.push(`${where}.stop.strategy: 必须是 ${VALID_STOP_STRATEGIES.join(' / ')}`);
    }
    // 端口归属校验：端口上的进程命令行必须匹配该正则才算本项目。
    // 防止 3000 被 Remotion 等无关进程占用时，githubPopularProjects 被误判为
    // "运行中"，更防止点停止把它们误杀。
    if (stop.match !== undefined) {
      if (typeof stop.match !== 'string' || !stop.match.trim()) {
        errors.push(`${where}.stop.match: 必须是非空正则字符串`);
      } else {
        try {
          new RegExp(stop.match);
        } catch (err) {
          errors.push(`${where}.stop.match: 不是合法正则（${err.message}）`);
        }
      }
    }
    if (stop.strategy === 'port') {
      const ports = stop.ports ?? (stop.port !== undefined && stop.port !== null ? [stop.port] : []);
      if (!Array.isArray(ports) || ports.length === 0) {
        errors.push(`${where}.stop: strategy=port 需要 port 或 ports 数组`);
      } else {
        for (const pt of ports) {
          if (!Number.isInteger(pt) || pt < 1 || pt > 65535) {
            errors.push(`${where}.stop: 端口 "${pt}" 不是有效端口号`);
          }
        }
      }
      if (stop.imageName !== undefined) {
        if (typeof stop.imageName !== 'string' || !stop.imageName.toLowerCase().endsWith('.exe')) {
          errors.push(`${where}.stop.imageName: 必须以 .exe 结尾`);
        }
      }
      if (stop.imageNames !== undefined) {
        if (
          !Array.isArray(stop.imageNames) ||
          stop.imageNames.some((n) => typeof n !== 'string' || !n.toLowerCase().endsWith('.exe'))
        ) {
          errors.push(`${where}.stop.imageNames: 必须是 .exe 字符串数组`);
        }
      }
    }
    if (stop.strategy === 'procname') {
      if (typeof stop.imageName !== 'string' || !stop.imageName) {
        errors.push(`${where}.stop.imageName: strategy=procname 时必填`);
      } else if (!stop.imageName.toLowerCase().endsWith('.exe')) {
        errors.push(`${where}.stop.imageName: 必须以 .exe 结尾（taskkill /IM 的要求）`);
      }
    }
    if (stop.strategy === 'command') {
      if (typeof stop.command !== 'string' || !stop.command) {
        errors.push(`${where}.stop.command: strategy=command 时必填`);
      }
    }
  }

  // 端口字段
  if (p.port !== undefined && p.port !== null) {
    if (!Number.isInteger(p.port) || p.port < 1 || p.port > 65535) {
      errors.push(`${where}.port: 必须是 1-65535 的整数`);
    } else if (p.port === MANAGER_PORT && !isSelf) {
      errors.push(`${where}.port: ${MANAGER_PORT} 是管理器自身端口，不能复用`);
    }
  }
  if (p.ports !== undefined) {
    if (!Array.isArray(p.ports)) {
      errors.push(`${where}.ports: 必须是数组`);
    } else {
      for (const pt of p.ports) {
        if (!Number.isInteger(pt) || pt < 1 || pt > 65535) {
          errors.push(`${where}.ports: "${pt}" 不是有效端口号`);
        } else if (pt === MANAGER_PORT && !isSelf) {
          errors.push(`${where}.ports: ${MANAGER_PORT} 是管理器自身端口，不能复用`);
        }
      }
    }
  }

  // update
  const update = p.update;
  if (!update || typeof update !== 'object') {
    errors.push(`${where}.update: 必填对象`);
  } else if (!VALID_UPDATE_STRATEGIES.includes(update.strategy)) {
    errors.push(`${where}.update.strategy: 必须是 ${VALID_UPDATE_STRATEGIES.join(' / ')}`);
  } else if (update.strategy === 'command') {
    if (typeof update.command !== 'string' || update.command.length === 0) {
      errors.push(`${where}.update.command: strategy=command 时必填字符串`);
    }
    if (update.args !== undefined && (!Array.isArray(update.args) || update.args.some((a) => typeof a !== 'string'))) {
      errors.push(`${where}.update.args: 必须是字符串数组`);
    }
    if (update.timeoutMs !== undefined && (typeof update.timeoutMs !== 'number' || update.timeoutMs < 0)) {
      errors.push(`${where}.update.timeoutMs: 必须是非负数`);
    }
  } else if (update.strategy === 'release') {
    if (typeof update.repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(update.repo)) {
      errors.push(`${where}.update.repo: strategy=release 时必填 owner/name`);
    }
    if (!['binary', 'overlay'].includes(update.mode)) {
      errors.push(`${where}.update.mode: 必须是 binary / overlay`);
    }
    if (update.mode === 'binary' && (typeof update.target !== 'string' || update.target.length === 0)) {
      errors.push(`${where}.update.target: mode=binary 时必填目标文件名`);
    }
    if (update.asset !== undefined && typeof update.asset !== 'string') {
      errors.push(`${where}.update.asset: 必须是字符串（资产名 glob）`);
    }
    if (update.checksums !== undefined && typeof update.checksums !== 'string') {
      errors.push(`${where}.update.checksums: 必须是字符串（checksums 资产名）`);
    }
    if (
      update.preserve !== undefined &&
      (!Array.isArray(update.preserve) || update.preserve.some((x) => typeof x !== 'string'))
    ) {
      errors.push(`${where}.update.preserve: 必须是字符串数组`);
    }
    if (
      update.stripComponents !== undefined &&
      (!Number.isInteger(update.stripComponents) || update.stripComponents < 0)
    ) {
      errors.push(`${where}.update.stripComponents: 必须是非负整数`);
    }
    if (update.timeoutMs !== undefined && (typeof update.timeoutMs !== 'number' || update.timeoutMs < 0)) {
      errors.push(`${where}.update.timeoutMs: 必须是非负数`);
    }
  }

  if (update && typeof update === 'object') {
    for (const key of ['stopBefore', 'startAfter']) {
      if (update[key] !== undefined && typeof update[key] !== 'boolean') {
        errors.push(`${where}.update.${key}: 必须是布尔值`);
      }
    }
  }

  // 可选：版本号覆盖 / 动态版本命令
  if (p.version !== undefined && p.version !== null) {
    if (typeof p.version !== 'string' || p.version.trim().length === 0) {
      errors.push(`${where}.version: 必须是非空字符串`);
    }
  }
  if (p.versionCommand !== undefined && p.versionCommand !== null) {
    const vc = p.versionCommand;
    if (!vc || typeof vc !== 'object' || Array.isArray(vc)) {
      errors.push(`${where}.versionCommand: 必须是对象`);
    } else {
      if (typeof vc.command !== 'string' || vc.command.length === 0) {
        errors.push(`${where}.versionCommand.command: 必填字符串`);
      }
      if (!Array.isArray(vc.args) || vc.args.some((a) => typeof a !== 'string')) {
        errors.push(`${where}.versionCommand.args: 必须是字符串数组`);
      }
      if (vc.timeoutMs !== undefined && (typeof vc.timeoutMs !== 'number' || vc.timeoutMs < 0)) {
        errors.push(`${where}.versionCommand.timeoutMs: 必须是非负数`);
      }
      // match：可选正则，用于从 JSON 等输出里提取版本字段
      if (vc.match !== undefined) {
        if (typeof vc.match !== 'string' || vc.match.length === 0) {
          errors.push(`${where}.versionCommand.match: 必须是非空字符串（正则）`);
        } else {
          try {
            new RegExp(vc.match);
          } catch (err) {
            errors.push(`${where}.versionCommand.match: 不是合法正则：${err.message}`);
          }
        }
      }
    }
  }

  if (typeof p.startupTimeoutMs !== 'number' || p.startupTimeoutMs < 0) {
    errors.push(`${where}.startupTimeoutMs: 必须是非负整数（毫秒）`);
  }

  return errors;
}

/**
 * 校验整份注册表。
 *
 * @param {any} data
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateRegistry(data) {
  const errors = [];
  if (!data || typeof data !== 'object') return { valid: false, errors: ['注册表必须是 JSON 对象'] };
  if (data.version !== 1) errors.push(`version: 目前只支持 1，得到 "${data.version}"`);
  if (!Array.isArray(data.projects)) {
    errors.push('projects: 必须是数组');
    return { valid: false, errors };
  }

  const seen = new Set();
  for (let i = 0; i < data.projects.length; i++) {
    errors.push(...validateProject(data.projects[i], i));
    const id = data.projects[i]?.id;
    if (typeof id === 'string') {
      if (seen.has(id)) errors.push(`projects[${i}].id: "${id}" 重复`);
      seen.add(id);
    }
  }

  // 端口唯一性：两个不同项目占同一端口必然有一个起不来。
  // 注意同一项目的 port / ports / stop.port 可能声明同一端口（如 backend 的 8686），
  // 这是合法的——所以先按项目归并，再跨项目比对。
  const portOwners = new Map();
  for (const p of data.projects) {
    const own = new Set([
      ...(Array.isArray(p.ports) ? p.ports : []),
      ...(p.port ? [p.port] : []),
      ...(Array.isArray(p.stop?.ports) ? p.stop.ports : []),
      ...(p.stop?.port ? [p.stop.port] : []),
      ...(Array.isArray(p.services) ? p.services.map((s) => s?.port).filter(Number.isInteger) : []),
      ...(Array.isArray(p.start?.companions)
        ? p.start.companions.map((c) => c?.port).filter(Number.isInteger)
        : []),
    ]);
    for (const pt of own) {
      if (!Number.isInteger(pt)) continue;
      if (portOwners.has(pt) && portOwners.get(pt) !== p.id) {
        errors.push(`端口 ${pt} 同时被 "${portOwners.get(pt)}" 和 "${p.id}" 使用`);
      } else {
        portOwners.set(pt, p.id);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * 读取磁盘上的原始注册表：不含合成 self 条目、不展开 ~ / ${ENV}。
 *
 * 新增/删除项目必须基于原始数据回写，否则 loadRegistry() 展开后的绝对路径
 * 会把用户手写的 ~ / ${ENV} 固化成本机路径。
 *
 * @returns {{ version: number, projects: any[] }}
 */
export function loadRegistryRaw() {
  const file = registryPath();

  // 首次运行（开源用户克隆后）：创建空注册表。
  // 不复制 registry.example.json——那份示例是作者本机的项目清单，
  // 对别人的机器没有意义；看板的「添加项目」会引导用户录入自己的项目。
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ version: 1, projects: [] }, null, 2)}\n`, 'utf8');
    logger.info('未找到注册表，已创建空注册表', {
      file,
      hint: '打开看板点「添加项目」',
    });
  }

  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`无法读取注册表 ${file}：${err.message}`);
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(`注册表不是合法 JSON：${err.message}`);
  }

  const { valid, errors } = validateRegistry(data);
  if (!valid) {
    throw new Error(`注册表校验失败（共 ${errors.length} 处）：\n  - ${errors.join('\n  - ')}`);
  }
  return data;
}

/**
 * 读取注册表（业务层入口）。
 *
 * 在原始数据之上注入管理器自身条目，并展开路径占位符。
 *
 * @returns {{ version: number, projects: any[] }}
 */
export function loadRegistry() {
  const data = loadRegistryRaw();

  // 管理器自身也纳入监测：动态注入，不落盘。
  // 用户若已手工声明 self 条目（或占用 manager 这个 id），尊重用户的定义，避免重复。
  const hasSelf = data.projects.some((p) => p?.self === true || p?.id === SELF_PROJECT_ID);
  const projects = hasSelf ? data.projects : [buildSelfProject(), ...data.projects];

  // 返回展开后的副本：业务层拿到的永远是真实路径，配置里可继续用 ~ / ${ENV}
  return { ...data, projects: projects.map(withExpandedPaths) };
}

/**
 * 保存注册表（原子写：先写临时文件再 rename，避免半途崩溃留下损坏文件）。
 *
 * @param {{ version: number, projects: any[] }} data
 */
export function saveRegistry(data) {
  const { valid, errors } = validateRegistry(data);
  if (!valid) {
    throw new Error(`拒绝保存：注册表校验失败：${errors.join('；')}`);
  }
  // 只剥离 loadRegistry() 动态注入的合成条目（带 _syntheticSelf 标记）。
  // 用户手写的 self 条目属于用户配置，必须原样保留。
  const persisted = {
    ...data,
    projects: (Array.isArray(data.projects) ? data.projects : []).filter(
      (p) => p?._syntheticSelf !== true,
    ),
  };
  const file = registryPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(persisted, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  logger.debug('注册表已保存', { file, projects: persisted.projects.length });
}

/**
 * 按 id 查项目。
 *
 * @param {string} id
 * @returns {any}
 */
export function getProject(id) {
  const { projects } = loadRegistry();
  const p = projects.find((x) => x.id === id);
  if (!p) throw new Error(`项目不存在：${id}`);
  return p;
}

/**
 * 规范化项目的端口列表：兼容 port 单值与 ports 数组两种写法。
 *
 * @param {any} p
 * @returns {number[]}
 */
export function portsOf(p) {
  const set = new Set();
  if (Array.isArray(p.ports)) for (const x of p.ports) if (Number.isInteger(x)) set.add(x);
  if (Number.isInteger(p.port)) set.add(p.port);
  if (Array.isArray(p.stop?.ports)) for (const x of p.stop.ports) if (Number.isInteger(x)) set.add(x);
  if (Number.isInteger(p.stop?.port)) set.add(p.stop.port);
  return [...set];
}

export { REGISTRY_PATH, ROOT };
