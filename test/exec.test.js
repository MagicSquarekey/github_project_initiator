/**
 * exec 测试。
 *
 * 两块：
 * 1. 超时——exec 一直解构了 timeoutMs，却没有把它传给 execFile，
 *    导致所有命令的"超时"都是假的；PowerShell/WMI 卡住时调用方会无限等待。
 *    这里用真实子进程锁住行为：到点必须被杀掉，并返回明确的超时错误。
 * 2. cmd.exe 的引号——Node 在 Windows 上会把参数里的 " 转义成 \"，
 *    而 cmd 的内置命令（start / cd…）自己解析引号、不认 \"。
 *    registry 里把 `start "" "C:\app\app.exe"` 写进一个数组元素时，
 *    cmd 会永久卡住且一个子进程都不拉起（Magpie 启动超时的根因）。
 */

import test from 'node:test';
import assert from 'node:assert';
import { exec, spawnLineReader, buildCmdCommandLine, needsCmdVerbatim } from '../src/util/exec.js';

const win32Only = { skip: process.platform !== 'win32' };

test('exec：超时后杀死子进程并返回超时错误', { timeout: 10000 }, async () => {
  const started = Date.now();
  const r = await exec(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    timeoutMs: 300,
  });

  assert.equal(r.ok, false, '超时的命令必须返回失败');
  assert.match(r.error, /超时/, '错误信息应明确说明超时');
  assert.ok(
    Date.now() - started < 5000,
    `应在 timeoutMs 附近返回，而不是挂到默认 30 秒（实际 ${Date.now() - started}ms）`,
  );
});

test('buildCmdCommandLine：cmd 语法片段原样输出，其余沿用 Node 的转义规则', () => {
  // Magpie 的 registry 写法：一整段 start 命令行塞在一个元素里
  assert.equal(
    buildCmdCommandLine(['/c', 'start "" "C:\\Apps\\App Data\\magpie.exe"']),
    '/c start "" "C:\\Apps\\App Data\\magpie.exe"',
  );
  // 不含引号的元素：和 Node 默认转义逐字节一致
  assert.equal(buildCmdCommandLine(['/c']), '/c');
  assert.equal(buildCmdCommandLine(['']), '""');
  assert.equal(buildCmdCommandLine(['/c', 'echo', 'hello world']), '/c echo "hello world"');
  assert.equal(buildCmdCommandLine(['C:\\dir\\']), 'C:\\dir\\');
  // 只含引号、不含空白的元素不是 cmd 片段，仍按 MSVCRT 规则转义
  assert.equal(buildCmdCommandLine(['x"y']), '"x\\"y"');
  assert.equal(buildCmdCommandLine(['{"a":"b"}']), '"{\\"a\\":\\"b\\"}"');
  // 引号前的反斜杠要加倍，否则 \" 会被目标程序当成转义
  assert.equal(buildCmdCommandLine(['a\\"b']), '"a\\\\\\"b"');
  // 混排：片段原样，其余照常
  assert.equal(
    buildCmdCommandLine(['/c', 'start "" "C:\\app b\\app.exe"', '', 'a b', 'x"y']),
    '/c start "" "C:\\app b\\app.exe" "" "a b" "x\\"y"',
  );
});

test('needsCmdVerbatim：只在 cmd.exe 且参数含"空白+引号"的片段时才启用', win32Only, () => {
  assert.equal(needsCmdVerbatim('cmd.exe', ['/c', 'start "" "C:\\app\\app.exe"']), true);
  assert.equal(needsCmdVerbatim('C:\\Windows\\System32\\CMD.EXE', ['/c', '{"a": "b"}']), true);
  // 参数拆开写、或根本不含引号：保持 Node 默认行为
  assert.equal(needsCmdVerbatim('cmd.exe', ['/c', 'start', '', 'C:\\app\\app.exe']), false);
  assert.equal(needsCmdVerbatim('cmd.exe', ['/c', 'ping -n 60 127.0.0.1 > nul']), false);
  // 其他程序不受影响
  assert.equal(needsCmdVerbatim(process.execPath, ['-e', 'console.log("a b")']), false);
  assert.equal(needsCmdVerbatim('git.exe', ['commit', '-m', 'a "b" c']), false);
});

test('spawnLineReader：cmd.exe 内置命令收到的是原始引号，不是 \\"（Magpie 启动卡死回归）', {
  ...win32Only,
  timeout: 20000,
}, async () => {
  const run = (args) =>
    new Promise((resolve) => {
      const lines = [];
      const spawned = spawnLineReader('cmd.exe', args, {
        detached: true,
        onStdout: (line) => lines.push(line),
        onStderr: (line) => lines.push(line),
        onExit: ({ code }) => {
          clearTimeout(timer);
          resolve({ code, lines });
        },
      });
      // 旧实现在这类命令上永不退出：兜底杀掉，测试失败也不留僵尸启动器
      const timer = setTimeout(() => {
        spawned.kill('SIGKILL');
        resolve({ code: 'hang', lines });
      }, 8000);
    });

  const r = await run(['/c', 'echo "a b" "c"']);
  assert.equal(r.code, 0, `启动器应正常退出，实际 code=${r.code}`);
  assert.equal(r.lines.join('').trim(), '"a b" "c"');
});
