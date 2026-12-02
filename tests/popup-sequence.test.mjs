import { createPopupGate, shouldCancelAfterDisplay, jumpIsPreempted, shouldCancelBeforeJump } from '../miniapp/node/lib/popup-schedule.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 不依赖当前工作目录：按本文件位置解析生产源码
const HERE = path.dirname(fileURLToPath(import.meta.url));

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
};

// ---- 1) 复刻生产时序：轮播正在讲解 101（显示期）→ 用户点名同一商品 101 → 收尾不得 cancel ----
{
  const gate = createPopupGate();
  const item = { id: 101, gapMs: 500 };
  const epochAtStart = gate.epoch;      // 轮播本轮开始时的代次
  let cancels = [];

  // 用户在显示期点名同一商品：bumpJump 递增 epoch
  gate.bumpJump();

  // 显示期结束，收尾判定（生产代码就是调用这个函数）
  const should = shouldCancelAfterDisplay({ epochAtStart, gate, signal: undefined, item });
  if (should) cancels.push(item.id);

  check('stale rotation must not cancel after same-item jump', cancels.length === 0, { cancels, should });
}

// ---- 2) 未被打断时，轮播收尾照常 cancel（证明上面的断言不是因为功能失效）----
{
  const gate = createPopupGate();
  const item = { id: 101, gapMs: 500 };
  const epochAtStart = gate.epoch;
  let cancels = [];
  if (shouldCancelAfterDisplay({ epochAtStart, gate, signal: undefined, item })) cancels.push(item.id);
  check('normal rotation still cancels at gap', cancels.length === 1 && cancels[0] === 101, cancels);
}

// ---- 3) 点名不同商品时，收尾也不得在点名中间 cancel（旧轮播必须作废）----
{
  const gate = createPopupGate();
  const item = { id: 101, gapMs: 500 };
  const epochAtStart = gate.epoch;
  gate.bumpJump();
  check('jump to different item also invalidates stale cancel',
    shouldCancelAfterDisplay({ epochAtStart, gate, signal: undefined, item }) === false);
}

// ---- 4) abort（updateConfig 打断在飞 execute）后不得 cancel ----
{
  const gate = createPopupGate();
  const item = { id: 101, gapMs: 500 };
  const epochAtStart = gate.epoch;
  const controller = new AbortController();
  controller.abort();
  check('aborted rotation must not cancel',
    shouldCancelAfterDisplay({ epochAtStart, gate, signal: controller.signal, item }) === false);
}

// ---- 5) gapMs<=0 时本来就不 cancel ----
{
  const gate = createPopupGate();
  const epochAtStart = gate.epoch;
  check('zero gap never cancels',
    shouldCancelAfterDisplay({ epochAtStart, gate, signal: undefined, item: { id: 101, gapMs: 0 } }) === false);
}

// ---- 6) 跳转被新操作抢占 → 作废，不得继续改状态 ----
{
  const gate = createPopupGate();
  const myEpoch = gate.bumpJump();
  gate.bumpJump(); // 又来一次点名
  check('preempted jump is invalidated', jumpIsPreempted(myEpoch, gate) === true);
  const solo = createPopupGate();
  const mine = solo.bumpJump();
  check('uncontested jump stays valid', jumpIsPreempted(mine, solo) === false);
}

// ---- 7) 同商品点名不得 cancel 自己；不同商品才 cancel ----
{
  check('same item: no self cancel', shouldCancelBeforeJump({ id: 101 }, { id: 101 }) === false);
  check('different item: cancel previous', shouldCancelBeforeJump({ id: 101 }, { id: 202 }) === true);
  check('no previous: nothing to cancel', shouldCancelBeforeJump(null, { id: 202 }) === false);
}

// ---- 8) 单飞锁：并发动作必须串行，不得交错 ----
{
  const gate = createPopupGate();
  const order = [];
  const a = gate.withLock(async () => { order.push('a-start'); await new Promise(r => setTimeout(r, 30)); order.push('a-end'); });
  const b = gate.withLock(async () => { order.push('b-start'); order.push('b-end'); });
  await Promise.all([a, b]);
  check('page actions are serialized (no interleave)', order.join(',') === 'a-start,a-end,b-start,b-end', order);
}

// ---- 9) domain 必须真的引用这套模块（防止回归成各自维护副本）----
{
  // 取法变更（第三步 catalog 坏死搬迁）：popup 编排方法体已迁到 services/catalog.mjs，
  // 断言语义不变（仍校验「domain 体系真的引用这套模块」），只把源码取法扩展为两文件拼接。
  const domainPath = path.join(HERE, '..', 'miniapp', 'node', 'lib', 'domain.mjs');
  const catalogPath = path.join(HERE, '..', 'miniapp', 'node', 'lib', 'services', 'catalog.mjs');
  const src = (await fs.readFile(domainPath, 'utf8')) + (await fs.readFile(catalogPath, 'utf8'));
  check('domain imports popup-schedule', src.includes("from './popup-schedule.mjs'"));
  check('domain uses gate.stillCurrent', src.includes('gate.stillCurrent('));
  check('domain uses shouldCancelAfterDisplay for gap cancel', src.includes('shouldCancelAfterDisplay({'));
  check('domain uses gate.bumpJump on jump', src.includes('gate.bumpJump()'));
  check('no stale local turnEpoch copy', !src.includes('turnEpoch'));
}

console.log('SUMMARY', pass, 'passed,', fail, 'failed');
process.exit(fail === 0 ? 0 : 1);
