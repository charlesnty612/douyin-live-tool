// 第三轮修复回归：P2-1 单品 gapMs / 并发点名提前 resume / stop 不中止在途点名
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DouyinDomain } from '../miniapp/node/lib/domain.mjs';
import { ok, fail, isAbort } from '../miniapp/node/lib/result.mjs';

let pass = 0; const fails = [];
const check = (name, cond, detail) => { if (cond) { pass++; return; } fails.push(name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail))); };
const noopLogger = { info(){}, warn(){}, error(){} };
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const waitFor = async (fn, ms = 2000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await wait(10); } return false; };
const guard = (p, ms) => Promise.race([Promise.resolve(p).then(v => ({ v }), e => ({ e })), wait(ms).then(() => ({ timeout: true }))]);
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
const makeDomain = async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-r3-jump-'));
  roots.push(dataDir);
  const d = new DouyinDomain({ dataDir, logger: noopLogger, emit(){}, agent: null, deps: { ...baseDeps(), platform: 'win32' } });
  await d.init();
  const key = d.sessionKey('talent', 'acc1');
  d.runtime.contexts.set(key, { page: { isClosed: () => false, on(){}, off(){} }, context: { isClosed: () => false, on(){}, async close(){} } });
  d.state.runtime.identity = 'talent'; d.state.runtime.accountId = 'acc1';
  d.state.accounts.push({ id: 'acc1', identity: 'talent', platform: 'douyin', name: 'A' });
  return d;
};
const popupTask = (d) => d.tasks.get(d.key('talent', 'acc1', 'popup'));
const goods = [{ id: 1, name: 'A' }, { id: 2, name: 'B' }];

try {
  // ① 单品 gapMs 生效：全局 gap=1000、单品 gap=150，第二轮应在 900ms 内到达
  {
    const d = await makeDomain();
    const calls = [];
    d.deps.performPopup = async () => { calls.push(Date.now()); return ok(true); };
    await d.startPopup('talent', 'acc1', { goodsItems: [{ id: 1, name: 'A', displayMs: 1, gapMs: 150 }], gapMs: 1000, loopMode: 'sequential' });
    const gotSecond = await waitFor(() => calls.length >= 2, 900);
    check('1.1 单品 gap 生效：第二轮在 900ms 内到达', gotSecond === true, { n: calls.length, gaps: calls.slice(1).map((t, i) => t - calls[i]) });
    await guard(d.stopTask('talent', 'acc1', 'popup'), 3000); await guard(d.dispose(), 2000);
  }

  // ② 并发点名：J1 先完成不恢复轮播，J2 完成后才恢复
  {
    const d = await makeDomain();
    const deferred = [];
    let popupCalls = 0;
    d.deps.performPopup = async () => { popupCalls++; if (popupCalls === 1) return ok(true); return new Promise(resolve => deferred.push(resolve)); };
    d.deps.cancelPopup = async () => ok(true);
    await d.startPopup('talent', 'acc1', { goodsItems: goods, displayMs: 0, gapMs: 100000, loopMode: 'sequential' });
    await wait(30);
    const task = popupTask(d);
    const j1 = task.jump(1);
    await waitFor(() => deferred.length >= 1, 1000);
    const j2 = task.jump(2);
    await wait(20);
    deferred.shift()(ok(true));
    await waitFor(() => deferred.length >= 2, 1000);
    check('2.1 J1 完成后 J2 在途时轮播仍暂停', task.isSuspended() === true, { suspended: task.isSuspended() });
    deferred.shift()(ok(true));
    await guard(Promise.all([j1, j2]), 2000);
    check('2.2 J2 完成后轮播恢复', task.isSuspended() === false, { suspended: task.isSuspended() });
    d.deps.performPopup = async () => ok(true);
    while (deferred.length) deferred.shift()(ok(true));
    await guard(d.stopTask('talent', 'acc1', 'popup'), 3000); await guard(d.dispose(), 2000);
  }

  // ③ 点名进行中点停止：jump 返回 Abort，不再继续点击
  {
    const d = await makeDomain();
    let clickedAfterStop = 0, gateResolve = null, popupCalls = 0;
    d.deps.performPopup = async (_p, id, signal) => {
      popupCalls++;
      if (popupCalls === 1) return ok(true);
      if (signal && signal.aborted) return fail(new Error('aborted'));
      await new Promise(res => { gateResolve = res; });
      if (signal && signal.aborted) return fail(new Error('aborted'));
      clickedAfterStop++;
      return ok(true);
    };
    d.deps.cancelPopup = async () => ok(true);
    await d.startPopup('talent', 'acc1', { goodsItems: goods, displayMs: 0, gapMs: 100000, loopMode: 'sequential' });
    await wait(30);
    const task = popupTask(d);
    const j = task.jump(2);
    await waitFor(() => gateResolve !== null, 1000);
    await guard(d.stopTask('talent', 'acc1', 'popup'), 3000);
    if (gateResolve) gateResolve();
    d.deps.performPopup = async () => ok(true);
    const jr = await guard(j, 1500);
    check('3.1 停止后 jump 返回 Abort', !jr.timeout && jr.v && jr.v.ok === false && isAbort(jr.v.error), jr.timeout ? { timeout: true } : { ok: jr.v && jr.v.ok, name: jr.v && jr.v.error && jr.v.error.name });
    check('3.2 停止后不再执行点击', clickedAfterStop === 0, { clickedAfterStop });
    await guard(d.dispose(), 2000);
  }

  // ④ 防回归：未被抢占的单次点名行为不变
  {
    const d = await makeDomain();
    const clicked = [];
    d.deps.performPopup = async (_p, id) => { clicked.push(id); return ok(true); };
    d.deps.cancelPopup = async () => ok(true);
    await d.startPopup('talent', 'acc1', { goodsItems: goods, displayMs: 0, gapMs: 100000, loopMode: 'sequential' });
    const task = popupTask(d);
    const r = await guard(task.jump(2), 1500);
    check('4.1 单次点名成功', !r.timeout && r.v && r.v.ok === true, { ok: r.v && r.v.ok, timeout: r.timeout });
    check('4.2 点名落在目标商品 2', clicked.includes(2), { clicked });
    check('4.3 单次点名后轮播恢复', task.isSuspended() === false, { suspended: task.isSuspended() });
    await guard(d.stopTask('talent', 'acc1', 'popup'), 3000); await guard(d.dispose(), 2000);
  }
} finally {
  for (const dir of roots) { try { await fs.rm(dir, { recursive: true, force: true }); } catch {} }
}
console.log('SUMMARY', pass, 'passed,', fails.length, 'failed');
for (const f of fails) console.log('  FAIL', f);
process.exit(fails.length ? 1 : 0);
