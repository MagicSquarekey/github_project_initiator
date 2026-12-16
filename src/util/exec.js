/**
 * execFile 的 Promise 封装，统一超时与错误语义。
 *
 * 为什么要包一层：子进程错误信息散落在 err.code / err.killed / err.stderr
 * 各处，调用方每次都要判一遍。这里统一成 { ok, code, stdout, stderr, error }。
 */

import { execFile, spawn } from 'node:child_process';

/** @typedef {{ ok: boolean, code: number|null, stdout: string, stderr: string, error: string|null }} ExecResult */

/**
 * 执行命令并等待结束。
 *
 * @param {string} file 可执行文件或命令名
 * @param {string[]} args 参数
 * @param {{ cwd?: string, timeoutMs?: number, encoding?: BufferEncoding, windowsVerbatim?: boolean, maxBuffer?: number }} [options]
 * @returns {Promise<ExecResult>}
 */
export function exec(file, args = [], options = {}) {
  const {
    cwd,
    timeoutMs = 30000,
    encoding = 'utf8',
    windowsVerbatim = false,
    maxBuffer = 16 * 1024 * 1024,
  } = options;

  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { cwd, encoding, windowsVerbatim, maxBuffer, windowsHide: true, timeout: timeoutMs },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, code: 0, stdout: stdout ?? '', stderr: stderr ?? '', error: null });
          return;
        }
        // 超时：err.killed 为 true 且 signal 为 SIGTERM
        if (err.killed) {
          resolve({
            ok: false,
            code: null,
            stdout: stdout ?? '',
            stderr: stderr ?? '',
            // 不拼 args：版本/更新命令的参数里可能带 token，错误信息会进日志和 API
            error: `命令超时（${timeoutMs}ms）：${file}`,
          });
          return;
        }
        resolve({
          ok: false,
          code: typeof err.code === 'number' ? err.code : null,
          stdout: stdout ?? '',
          stderr: stderr ?? '',
          // ENOENT 是最常见的：命令不存在
          error: err.code === 'ENOENT' ? `命令不存在：${file}` : (err.message || String(err)),
        });
      },
    );
  });
}

/**
 * 执行 PowerShell 脚本（-NoProfile 提速，-ExecutionPolicy Bypass 避免策略拦截）。
 *
 * @param {string} script 脚本内容
 * @param {{ cwd?: string, timeoutMs?: number }} [options]
 * @returns {Promise<ExecResult>}
 */
export function execPowershell(script, options = {}) {
  return exec(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { windowsVerbatim: true, ...options },
  );
}

/**
 * 判断 spawn cmd.exe 时是否需要改用原样命令行（windowsVerbatimArguments）。
 *
 * 只在"命令是 cmd.exe，且某个参数元素同时含空白和引号"时为真——那是把一整段
 * cmd 命令行写进了一个数组元素（如 "start \"\" \"C:\\app\\app.exe\""）。其余情况
 * 一律保持 Node 默认的参数转义，行为与以前逐字节一致。
 *
 * @param {string} file
 * @param {string[]} args
 * @returns {boolean}
 */
export function needsCmdVerbatim(file, args) {
  if (process.platform !== 'win32') return false;
  const base = String(file).split(/[\\/]/).pop() ?? '';
  if (!/^cmd(\.exe)?$/i.test(base)) return false;
  return args.some((arg) => /["]/.test(String(arg)) && /[ \t]/.test(String(arg)));
}

/**
 * 把 args 拼成给 cmd.exe 的原样命令行。
 *
 * - 含空白且含引号的元素：视为 cmd 语法片段，原样输出；
 * - 其余元素沿用 Node(libuv) 在 Windows 上的转义规则，保证没踩坑的参数不受影响。
 *
 * @param {string[]} args
 * @returns {string}
 */
export function buildCmdCommandLine(args) {
  return args.map(quoteWindowsArg).join(' ');
}

/**
 * 单个参数的 Windows 转义（与 libuv 的 quote_cmd_arg 一致，即 MSVCRT 规则）：
 * 不含空白和引号时原样输出；否则整体加引号，引号前的反斜杠加倍再转义引号。
 *
 * @param {string} arg
 * @returns {string}
 */
function quoteWindowsArg(arg) {
  const s = String(arg);
  // 带空白又带引号：是写给 cmd 看的命令行片段，不能转义
  if (/[ \t]/.test(s) && s.includes('"')) return s;
  if (s === '') return '""';
  if (!/[ \t"]/.test(s)) return s;

  let out = '"';
  let backslashes = 0;
  for (const ch of s) {
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
    } else {
      out += '\\'.repeat(backslashes) + ch;
    }
    backslashes = 0;
  }
  return `${out}${'\\'.repeat(backslashes * 2)}"`;
}

/**
 * 派生一个不阻塞当前进程的子进程，stdout/stderr 以行缓冲回调。
 *
 * 与 exec 的区别：这个用于需要长时间存活或边跑边收输出的场景。
 *
 * @param {string} file
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, onStdout?: (line: string) => void, onStderr?: (line: string) => void, onExit?: (info: { code: number|null, signal: string|null }) => void, onError?: (err: Error) => void, detached?: boolean }} handlers
 * @returns {{ pid: number|null, kill: (signal?: NodeJS.Signals) => void }}
 */
export function spawnLineReader(file, args, handlers = {}) {
  const { cwd, env, onStdout, onStderr, onExit, onError, detached = false } = handlers;

  // cmd.exe 的内置命令（start / cd / call…）自己解析引号，不认 Node 转义出来的 \"：
  // registry 里写 ["/c", "start \"\" \"C:\\app\\app.exe\""] 本意是 start "" "C:\app\app.exe"，
  // 经 Node 转义后变成 start \"\" \"C:\app\app.exe\"，cmd 会永久卡住、一个子进程都不拉起
  // （Magpie 启动超时的根因）。只要参数里有"带引号的命令行片段"，就改用原样命令行。
  const verbatim = needsCmdVerbatim(file, args);

  const child = spawn(file, verbatim ? [buildCmdCommandLine(args)] : args, {
    cwd,
    env,
    detached,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    // 让 .cmd/.bat 能被 cmd.exe 之外的方式调用时也能找到
    shell: false,
    windowsVerbatimArguments: verbatim,
  });

  let outBuf = '';
  let errBuf = '';

  child.stdout?.on('data', (chunk) => {
    outBuf += chunk.toString('utf8');
    // 同时兼容 \n 与 \r\n：Windows 脚本常输出 CRLF
    const lines = outBuf.split(/\r?\n/);
    outBuf = lines.pop() ?? '';
    for (const line of lines) onStdout?.(line);
  });

  child.stderr?.on('data', (chunk) => {
    errBuf += chunk.toString('utf8');
    const lines = errBuf.split(/\r?\n/);
    errBuf = lines.pop() ?? '';
    for (const line of lines) onStderr?.(line);
  });

  child.on('exit', (code, signal) => {
    // 冲刷残留的半行，避免最后一行没有换号时被丢弃
    if (outBuf) onStdout?.(outBuf);
    if (errBuf) onStderr?.(errBuf);
    onExit?.({ code: code ?? null, signal: signal ?? null });
  });

  child.on('error', (err) => {
    onStderr?.(`[spawn error] ${err.message}`);
    onError?.(err);
  });

  return {
    pid: child.pid ?? null,
    kill: (signal = 'SIGTERM') => {
      try {
        child.kill(signal);
      } catch {
        // 进程已退出时 kill 会抛 ESRCH，属正常
      }
    },
  };
}
