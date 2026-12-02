import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
};

// 上次会话留下错误 → 重开时不得作为“本次连接错误”展示
{
  const dataDir = path.join(os.tmpdir(), 'lerr-' + Date.now());
  await fs.mkdir(dataDir, { recursive: true });
  // 预置一份带 lastError 的状态（模拟上次会话异常结束）
  await fs.writeFile(path.join(dataDir, 'state.json'), JSON.stringify({
    accounts: [], configs: {}, listenerState: {},
    runtime: { connected: false, accountId: null, accountName: '', tasks: {}, lastError: '上次会话的错误：超时' },
  }), 'utf8');

  const { DouyinDomain } = await import('../miniapp/node/lib/domain.mjs');
  const d = new DouyinDomain({ dataDir, logger: { info() {}, warn() {}, error() {} }, emit() {}, agent: null });
  await d.init();
  const snap = d.snapshot().runtime;
  check('reopen clears current lastError', snap.lastError === null, snap.lastError);
  check('reopen keeps it as history', snap.lastErrorHistory === '上次会话的错误：超时', snap.lastErrorHistory);
  check('connected stays false', snap.connected === false);

  // 持久化后再次重开：仍是历史，不会反复冒成当前错误
  const d2 = new DouyinDomain({ dataDir, logger: { info() {}, warn() {}, error() {} }, emit() {}, agent: null });
  await d2.init();
  const snap2 = d2.snapshot().runtime;
  check('second reopen: lastError still null', snap2.lastError === null, snap2.lastError);
  check('second reopen: history preserved', snap2.lastErrorHistory === '上次会话的错误：超时', snap2.lastErrorHistory);

  // 本次真实错误仍必须正常显示为当前错误
  d2.failResult('本次真实错误：找不到中控台');
  const snap3 = d2.snapshot().runtime;
  check('real new error surfaces as current', snap3.lastError === '本次真实错误：找不到中控台', snap3.lastError);

  await d.runtime.dispose(); await d2.runtime.dispose();
  await fs.rm(dataDir, { recursive: true, force: true });
}

console.log('SUMMARY', pass, 'passed,', fail, 'failed');
process.exit(fail === 0 ? 0 : 1);
