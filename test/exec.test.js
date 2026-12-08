/**
 * exec 超时测试。
 *
 * 背景：exec 一直解构了 timeoutMs，却没有把它传给 execFile，
 * 导致所有命令的"超时"都是假的——PowerShell/WMI 卡住时调用方会无限等待。
 * 这里用真实子进程锁住行为：到点必须被杀掉，并返回明确的超时错误。
 */

import test from 'node:test';
import assert from 'node:assert';
import { exec } from '../src/util/exec.js';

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
