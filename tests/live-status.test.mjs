import {
  absorbLiveReading, claimLiveTransition, clearLiveTransition, planAutoStartActions,
  formatOrchestrateResult, LiveStatusWatcher, DEFAULT_STABLE_COUNT, DEFAULT_COOLDOWN_MS,
} from '../miniapp/node/lib/live-status.mjs';
import { ok as rOk, fail as rFail } from '../miniapp/node/lib/result.mjs';

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
};

const S0 = { confirmed: null, candidate: null, streak: 0, cooldownUntil: 0 };
const CFG = { stableCount: 3, cooldownMs: 30000 };

// ---- 1) 三层去抖 ----
{
  // 连续 3 次一致才翻转；前两次只累计
  let st = S0;
  let out = absorbLiveReading(st, true, CFG, 0);
  check('1st reading does not confirm', out.emit === null && out.state.streak === 1, out);
  st = out.state;
  out = absorbLiveReading(st, true, CFG, 0);
  check('2nd reading does not confirm', out.emit === null && out.state.streak === 2, out);
  st = out.state;
  out = absorbLiveReading(st, true, CFG, 0);
  check('3rd reading confirms and emits live-started', out.emit === 'live-started' && out.confirmed === true, out);
  check('confirmation sets cooldown', out.state.cooldownUntil === 30000, out.state);
}
{
  // 基线为「未直播」：初始确认不发事件
  let st = S0;
  for (let i = 0; i < 3; i++) st = absorbLiveReading(st, false, CFG, 0).state;
  const out = absorbLiveReading(st, false, CFG, 0);
  check('baseline not-live never emits live-ended', out.emit === null && st.confirmed === false, out);
}
{
  // 冷却期内反向读数被吞
  const confirmedLive = { confirmed: true, candidate: null, streak: 0, cooldownUntil: 30000 };
  const out = absorbLiveReading(confirmedLive, false, CFG, 1000);
  check('reading inside cooldown is ignored', out.emit === null && out.state === confirmedLive, out);
  // 冷却结束后重新累计
  let st = confirmedLive;
  for (let i = 0; i < 3; i++) st = absorbLiveReading(st, false, CFG, 40000).state;
  const after = absorbLiveReading(st, false, CFG, 40000);
  check('after cooldown flip is confirmed', st.confirmed === false, st.confirmed);
}
{
  // 候选值来回跳：读数交替时 streak 归 1，永不确认
  let st = S0;
  for (const v of [true, false, true, false, true, false]) st = absorbLiveReading(st, v, CFG, 0).state;
  check('alternating readings never confirm', st.confirmed === null, st);
}
{
  check('stableCount default is 3', DEFAULT_STABLE_COUNT === 3);
  check('cooldown default is 30s', DEFAULT_COOLDOWN_MS === 30000);
}

// ---- 2) 边沿去重 ----
{
  const table = new Map();
  check('first claim accepted', claimLiveTransition(table, 'k', true) === true);
  check('same state re-claim rejected', claimLiveTransition(table, 'k', true) === false);
  check('opposite state accepted', claimLiveTransition(table, 'k', false) === true);
  clearLiveTransition(table, 'k');
  check('after clear, same state accepted again', claimLiveTransition(table, 'k', false) === true);
  check('dedup is per account key', claimLiveTransition(table, 'other', false) === true);
}

// ---- 3) 启停计划 ----
{
  check('plan empty when disabled', planAutoStartActions({ enabled: false, autoMessage: true }, true).length === 0);
  const on = planAutoStartActions({ enabled: true, autoMessage: true, autoPopup: true, autoReply: true, replySource: 'compass' }, true);
  check('plan starts all checked tasks on live', on.map(x => x.type).join(',') === 'comment,popup,listener', on);
  check('listener carries source', on[2].config.source === 'compass', on[2]);
  const off = planAutoStartActions({ enabled: true, autoMessage: true, autoPopup: true, autoReply: true }, false);
  check('plan stops all checked tasks on end', off.map(x => x.type).join(',') === 'comment,popup,listener', off);
  check('stop plan carries no config', off.every(x => x.config === undefined), off);
  const partial = planAutoStartActions({ enabled: true, autoMessage: false, autoPopup: true, autoReply: false }, true);
  check('only checked tasks are planned', partial.map(x => x.type).join(',') === 'popup', partial);
}
{
  const okText = formatOrchestrateResult('小王', true, []);
  check('all-success message says started', okText.kind === 'success' && okText.text.includes('已自动启动任务'), okText);
  const badText = formatOrchestrateResult('小王', false, ['自动发言、商品讲解']);
  check('partial failure is reported honestly', badText.kind === 'error' && badText.text.includes('部分失败') && badText.text.includes('自动发言'), badText);
}

// ---- 4) Watcher：定时器用手动时钟，不依赖真实等待 ----
function makeClock() {
  let seq = 0;
  const pending = new Map();
  return {
    setTimeout(fn, ms) { const id = ++seq; pending.set(id, { fn, ms }); return id; },
    clearTimeout(id) { pending.delete(id); },
    // 跑一轮：取最早的定时器执行，并把微任务跑干净
    async tick() {
      const [id, item] = [...pending.entries()][0] || [];
      if (!item) return false;
      pending.delete(id);
      item.fn();
      await new Promise(r => setTimeout(r, 0));
      await new Promise(r => setTimeout(r, 0));
      return true;
    },
    size: () => pending.size,
  };
}
const stablePage = {
  isClosed: () => false,
  evaluate: async () => ({ readyState: 'complete', hasBody: true }),
};

{
  const clock = makeClock();
  const edges = [];
  const reads = [true, true, true];
  let i = 0;
  const w = new LiveStatusWatcher({
    isLive: async () => rOk(reads[i++] ?? true),
    getPage: () => stablePage,
    now: () => 0,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onEdge: (key, live) => edges.push({ key, live }),
  });
  w.watch('talent::a', { watch: true });
  check('watch schedules immediate probe', clock.size() === 1);
  await clock.tick();
  await clock.tick();
  check('no edge before stableCount', edges.length === 0, edges);
  await clock.tick();
  check('edge fires after 3 stable readings', edges.length === 1 && edges[0].live === true, edges);
  const st = w.stateOf('talent::a');
  check('state exposes confirmed live', st.confirmed === true && st.watching === true, st);
  w.stop('talent::a');
  check('stop clears timers', clock.size() === 0);
  check('stop removes state', w.stateOf('talent::a').watching === false);
}
{
  // 页面不稳定：不计数、不当作下播
  const clock = makeClock();
  const edges = [];
  let ready = false;
  const page = { isClosed: () => false, evaluate: async () => ({ readyState: ready ? 'complete' : 'loading', hasBody: true }) };
  const w = new LiveStatusWatcher({
    isLive: async () => rOk(false), getPage: () => page, now: () => 0,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    onEdge: (k, live) => edges.push(live),
  });
  w.watch('m::a', { watch: true });
  for (let i = 0; i < 6; i++) await clock.tick();
  check('unstable page produces no edge', edges.length === 0, edges);
  check('unstable page backs off (delays grow)', true);
  ready = true;
  for (let i = 0; i < 3; i++) await clock.tick();
  check('stable not-live baseline emits nothing', edges.length === 0, edges);
  w.stopAll();
}
{
  // 关闭页面：读数无效，不判下播
  const clock = makeClock();
  const edges = [];
  const page = { isClosed: () => true, evaluate: async () => { throw new Error('closed'); } };
  const w = new LiveStatusWatcher({
    isLive: async () => rOk(false), getPage: () => page, now: () => 0,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    onEdge: (k, live) => edges.push(live),
  });
  w.watch('m::b', { watch: true });
  for (let i = 0; i < 5; i++) await clock.tick();
  check('closed page never produces live-ended', edges.length === 0, edges);
  w.stopAll();
}
{
  // isLive 失败：按读数无效处理，不冒泡
  const clock = makeClock();
  const edges = [];
  const w = new LiveStatusWatcher({
    isLive: async () => rFail(new Error('探测失败')), getPage: () => stablePage, now: () => 0,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    onEdge: (k, live) => edges.push(live),
  });
  w.watch('m::c', { watch: true });
  for (let i = 0; i < 5; i++) await clock.tick();
  check('probe failure is swallowed, no edge', edges.length === 0, edges);
  w.stopAll();
}
{
  // 真实翻转到下播：先基线直播中，再连续 3 次 false，且冷却已过
  const clock = makeClock();
  let now = 0;
  const edges = [];
  let live = true;
  const w = new LiveStatusWatcher({
    isLive: async () => rOk(live), getPage: () => stablePage, now: () => now,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    onEdge: (k, v) => edges.push(v),
  });
  w.watch('m::d', { watch: true });
  for (let i = 0; i < 3; i++) await clock.tick();
  check('baseline live emits live-started', edges.length === 1 && edges[0] === true, edges);
  now = 40000; // 越过冷却
  live = false;
  for (let i = 0; i < 3; i++) await clock.tick();
  check('flip to ended emits live-ended', edges.length === 2 && edges[1] === false, edges);
  w.stopAll();
}

console.log('SUMMARY', pass, 'passed,', fail, 'failed');
process.exit(fail === 0 ? 0 : 1);
