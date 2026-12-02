// 第三轮修复回归：P1-6 已开播后启用 autoStart 主动求值一次
// 全部进程内替身，不触发真实平台操作。当前实现启用只写盘，以下断言应红。
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DouyinDomain } from '../miniapp/node/lib/domain.mjs';
import { LiveStatusWatcher } from '../miniapp/node/lib/live-status.mjs';
import { ok as rOk } from '../miniapp/node/lib/result.mjs';

let pass = 0; const fails = [];
const check = (name, cond, detail) => { if (cond) { pass++; return; } fails.push(name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail))); };
const noopLogger = { info(){}, warn(){}, error(){} };
const baseDeps = () => ({
  connectPage: async () => rOk(true), login: async () => rOk(true), getAccountName: async () => rOk('acc'),
  isLive: async () => rOk(false), performPopup: async () => rOk(true), cancelPopup: async () => rOk(true),
  fetchGoodsList: async () => rOk({ items: [], skipped: 0 }), postComment: async () => rOk(false),
  startControlListener: () => () => {}, startCompassListener: async () => rOk({ stop: async () => {} }),
  listAvailable: async () => rOk([]), listLive: async () => rOk([]),
  addGoods: async () => rOk({ items: [] }), removeGoods: async () => rOk({ items: [] }),
  previewRedPacket: async () => rOk({ identity: 'x', amount: 1, count: 1 }), sendRedPacket: async () => rOk({}),
});
function makeClock() {
  const timers = []; let id = 0;
  return {
    setTimeout(fn, ms) { const t = { id: ++id, fn, ms }; timers.push(t); return t.id; },
    clearTimeout(idv) { const i = timers.findIndex(t => t.id === idv); if (i >= 0) timers.splice(i, 1); },
    async tick() {
      const t = timers.shift();
      if (!t) return false;
      t.fn();
      await new Promise(r => setTimeout(r, 0));
      await new Promise(r => setTimeout(r, 0));
      return true;
    },
  };
}
const stablePage = { isClosed: () => false, async evaluate() { return { readyState: 'complete', hasBody: true }; }, on(){}, off(){} };
const roots = []; let events = [];
const makeDomain = async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-r3-auto-'));
  roots.push(dataDir);
  const d = new DouyinDomain({ dataDir, logger: noopLogger, emit(t, p) { events.push({ t, p }); }, agent: null, deps: { ...baseDeps(), platform: 'win32' } });
  await d.init();
  return d;
};
const wait = (ms) => new Promise(res => setTimeout(res, ms));

try {
  const key = 'talent::acc1';
  const d = await makeDomain();
  let popCalls = 0;
  d.deps.performPopup = async () => { popCalls++; return rOk(true); };
  d.runtime.contexts.set(key, { page: stablePage, context: { isClosed: () => false, on(){}, async close(){} } });
  d.state.runtime.identity = 'talent'; d.state.runtime.accountId = 'acc1';
  const clock = makeClock(); let now = 0; let liveValue = true;
  const w = new LiveStatusWatcher({
    isLive: async () => rOk(liveValue), getPage: () => stablePage, now: () => now,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    onEdge: (k, live, meta) => { void d.handleLiveEdge(k, live, meta); },
  });
  w.watch(key, { watch: true, stableCount: 1, cooldownMs: 30000 });
  d.liveWatchers.set(key, w);
  await clock.tick();
  check('0.1 watcher 已锁存 confirmed=true', w.stateOf(key).confirmed === true, w.stateOf(key));
  check('0.2 autoStart 关时未启动任务', d.tasks.has(d.key('talent', 'acc1', 'popup')) === false);
  await d.saveConfig('talent', 'acc1', { popup: { goodsItems: [{ id: 1, name: 'A' }], displayMs: 10, gapMs: 10 } });
  const cfg = { enabled: true, autoPopup: true, autoMessage: false, autoReply: false, replySource: 'control' };
  const r = await d.setAutoStartConfig('talent', 'acc1', cfg);
  check('1.1 setAutoStartConfig 成功', r.ok === true, r);
  const task = d.tasks.get(d.key('talent', 'acc1', 'popup'));
  check('1.2 启用后 popup 任务被启动', Boolean(task) && task.isRunning() === true, { has: Boolean(task), running: task && task.isRunning() });
  await wait(60);
  const actionsBefore = events.filter(e => e.t === 'live' && e.p?.edge === 'live-started').length;
  // 连续再调一次启用：不应产生第二次编排
  await d.setAutoStartConfig('talent', 'acc1', { ...cfg });
  await wait(60);
  const actionsAfter = events.filter(e => e.t === 'live' && e.p?.edge === 'live-started').length;
  check('2.1 重复启用不产生第二次编排', actionsAfter === actionsBefore, { actionsBefore, actionsAfter });
  // 下播后再开播仍走原边沿路径触发一次
  await d.stopTask('talent', 'acc1', 'popup');
  check('3.1 popup 已停', d.tasks.has(d.key('talent', 'acc1', 'popup')) === false);
  now = 40000; liveValue = false; await clock.tick();
  now = 80000; liveValue = true; await clock.tick();
  await wait(60);
  const task2 = d.tasks.get(d.key('talent', 'acc1', 'popup'));
  check('3.2 下播再开播走边沿路径重新启动', Boolean(task2) && task2.isRunning() === true, { has: Boolean(task2) });
  const actionsFinal = events.filter(e => e.t === 'live' && e.p?.edge === 'live-started').length;
  check('3.3 开播边沿产生新编排', actionsFinal === actionsAfter + 1, { actionsAfter, actionsFinal });
  await d.dispose();
} finally {
  for (const dir of roots) { try { await fs.rm(dir, { recursive: true, force: true }); } catch {} }
}
console.log('SUMMARY', pass, 'passed,', fails.length, 'failed');
for (const f of fails) console.log('  FAIL', f);
process.exit(fails.length ? 1 : 0);
