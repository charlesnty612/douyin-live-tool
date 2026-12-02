// 第三轮修复回归：P1-2 遮挡守卫以 sessionKey 为键 + 换页定向重建
// 全部进程内替身，不触发真实平台操作。当前实现以 page 为键，以下断言应红。
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DouyinDomain } from '../miniapp/node/lib/domain.mjs';
import { ok } from '../miniapp/node/lib/result.mjs';

let pass = 0; const fails = [];
const check = (name, cond, detail) => { if (cond) { pass++; return; } fails.push(name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail))); };
const noopLogger = { info(){}, warn(){}, error(){} };
const baseDeps = () => ({
  connectPage: async () => ok(true), login: async () => ok(true), getAccountName: async () => ok('acc'),
  isLive: async () => ok(false), performPopup: async () => ok(true), cancelPopup: async () => ok(true),
  fetchGoodsList: async () => ok({ items: [], skipped: 0 }), postComment: async () => ok(false),
  startControlListener: () => () => {}, startCompassListener: async () => ok({ stop: async () => {} }),
  listAvailable: async () => ok([]), listLive: async () => ok([]),
  addGoods: async () => ok({ items: [] }), removeGoods: async () => ok({ items: [] }),
  previewRedPacket: async () => ok({ identity: 'x', amount: 1, count: 1 }), sendRedPacket: async () => ok({}),
});
const roots = [];
const fakePage = (tag) => ({ tag, isClosed: () => false, on(){}, off(){}, async $$(){ return []; }, async $(){ return null; }, async close(){} });
const makeDomain = async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-r3-obs-'));
  roots.push(dataDir);
  const d = new DouyinDomain({ dataDir, logger: noopLogger, emit(){}, agent: null, deps: { ...baseDeps(), platform: 'win32' } });
  await d.init();
  d.runtime.purgeAccount = async () => ok(true);
  return d;
};
const seedSession = (d, key, page) => {
  d.runtime.contexts.set(key, { page, context: { isClosed: () => false, on(){}, async close(){} } });
  d.state.runtime.identity = 'talent'; d.state.runtime.accountId = 'acc1';
};
const runTask = (d) => d.tasks.set(d.key('talent', 'acc1', 'popup'), { isRunning: () => true });

try {
  const key = 'talent::acc1';
  // 1. 换页后同 key 只有一个守卫，旧守卫已 stop
  {
    const d = await makeDomain();
    const p1 = fakePage('P1');
    seedSession(d, key, p1); runTask(d);
    d.refreshObstacle('talent', 'acc1');
    const g1 = d.obstacleGuards.get(key);
    check('1.1 初次 refresh 以 sessionKey 建守卫', Boolean(g1));
    check('1.2 初次轮询开启', g1 && g1.isPolling() === true);
    const p2 = fakePage('P2');
    seedSession(d, key, p2);
    d.refreshObstacle('talent', 'acc1');
    const g2 = d.obstacleGuards.get(key);
    check('1.3 换页后 Map 只有一个守卫', d.obstacleGuards.size === 1, d.obstacleGuards.size);
    check('1.4 换页后守卫被替换', Boolean(g2) && g2 !== g1);
    check('1.5 旧守卫已 stop', g1 && g1.isPolling() === false, g1 && g1.isPolling());
    check('1.6 新守卫在轮询', g2 && g2.isPolling() === true, g2 && g2.isPolling());
    await d.dispose();
  }
  // 2. 换页不出现两个守卫都点同一引导：只有一个守卫在轮询
  {
    const d = await makeDomain();
    seedSession(d, key, fakePage('P1')); runTask(d);
    d.refreshObstacle('talent', 'acc1');
    seedSession(d, key, fakePage('P2'));
    d.refreshObstacle('talent', 'acc1');
    const polling = [...d.obstacleGuards.values()].filter(g => g.isPolling());
    check('2.1 换页后只有一个守卫在轮询', polling.length === 1, polling.length);
    await d.dispose();
  }
  // 3. purge 后守卫移出表（当前实现也满足，防回归）
  {
    const d = await makeDomain();
    seedSession(d, key, fakePage('P1')); runTask(d);
    d.refreshObstacle('talent', 'acc1');
    check('3.1 purge 前守卫存在', d.obstacleGuards.size === 1, d.obstacleGuards.size);
    await d.purgeAccount('talent', 'acc1');
    check('3.2 purge 后 key 不在表里', d.obstacleGuards.has(key) === false, [...d.obstacleGuards.keys()]);
    await d.dispose();
  }
  // 4. 防回归：同页重复 refresh 复用同一守卫
  {
    const d = await makeDomain();
    seedSession(d, key, fakePage('P1')); runTask(d);
    d.refreshObstacle('talent', 'acc1');
    const g1 = d.obstacleGuards.get(key);
    d.refreshObstacle('talent', 'acc1');
    check('4.1 同页 refresh 复用同一守卫', d.obstacleGuards.get(key) === g1);
    await d.dispose();
  }
} finally {
  for (const dir of roots) { try { await fs.rm(dir, { recursive: true, force: true }); } catch {} }
}
console.log('SUMMARY', pass, 'passed,', fails.length, 'failed');
for (const f of fails) console.log('  FAIL', f);
process.exit(fails.length ? 1 : 0);
