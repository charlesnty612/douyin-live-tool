// 第二轮代码审查（b5b9d507）P0 缺陷回归看守。
// 全部用进程内替身，绝不触发真实平台操作（不扫码/不发言/不投放/不上车下车）。
// 每条都能在「把对应修复改回缺陷版」时变红（突变验证）。
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { clientSource } from './_client-source.mjs'; // 取法：前端已拆片，改从拼接源读取，断言不变
import { fileURLToPath } from 'node:url';
import { DouyinDomain } from '../miniapp/node/lib/domain.mjs';
import { listAvailable, removeGoods } from '../miniapp/node/lib/shelf.mjs';
import { startCompassListener } from '../miniapp/node/lib/douyin-dom.mjs';
import { BrowserRuntime } from '../miniapp/node/lib/browser-runtime.mjs';
import { selectVoidTarget } from '../miniapp/node/lib/red-packet.mjs';
import { createIntervalTask } from '../miniapp/node/lib/jobs-runtime.mjs';
import { ok, fail, isOk, SendUnconfirmed } from '../miniapp/node/lib/result.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB = path.resolve(HERE, '..', 'miniapp', 'node', 'lib');

let pass = 0;
const fails = [];
const check = (name, cond, detail) => {
  if (cond) { pass++; return; }
  fails.push(name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
};
const noopLogger = { info() {}, warn() {}, error() {} };

const makeDomain = async (deps = {}) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-r2-'));
  const allEvents = [];
  const d = new DouyinDomain({ dataDir, logger: noopLogger, emit(t, p) { allEvents.push({ t, p }); }, agent: null,
    deps: { platform: 'win32', ...deps } });
  await d.init();
  d.state.runtime.identity = 'talent';
  d.state.runtime.accountId = 'a';
  d.state.runtime.connected = true;
  d.state.accounts.push({ id: 'a', identity: 'talent', platform: 'douyin', name: 'A' });
  d.runtime.contexts.set(d.sessionKey('talent', 'a'), {
    page: { isClosed: () => false, on() {}, off() {} },
    context: { isClosed: () => false, on() {}, async close() {} },
  });
  return { d, allEvents };
};

// ===== P0-1：自动发言成功后引用未定义 cfg =====
{
  const { d, allEvents } = await makeDomain({ postComment: async () => ok(true), cancelPopup: async () => ok(true) });
  const r = await d.startAutoComment('talent', 'a', {
    messages: [{ content: '甲' }, { content: '乙' }],
    scheduler: { interval: 5 },
  });
  check('P0-1 自动发言启动成功', isOk(r), r);
  await new Promise(res => setTimeout(res, 120));
  const task = d.tasks.get(d.key('talent', 'a', 'comment'));
  const commentEvents = allEvents.filter(e => e.t === 'comment' && typeof e.p?.total === 'number');
  check('P0-1 任务仍在运行（未熔断）', task && task.isRunning() === true, { running: task?.isRunning() });
  check('P0-1 comment 事件 total=消息数 2（非 undefined/未抛 cfg 错误）',
    commentEvents.length >= 6 && commentEvents.every(e => e.p.total === 2),
    { count: commentEvents.length, totals: commentEvents.map(e => e.p.total) });
  await task.stop();
}

// ===== P0-4：listAvailable 字段名不匹配（列表恒空）=====
{
  const page = {
    evaluate: async (fn) => {
      const src = String(fn);
      if (src.includes('performance.getEntriesByType')) return 'abcdef0123456789';
      return { status: 200, ok: true, body: { promotions: [
        { promotion_id: '3700000000000001234', title: '商品甲' },
        { promotionInfo: { promotion_id: '3700000000000005678', name: '商品乙' } },
      ] } };
    },
  };
  const r = await listAvailable(page);
  check('P0-4 listAvailable 返回成功', isOk(r), r);
  check('P0-4 可上车列表非空（2 条）', isOk(r) && r.value.length === 2, r.value);
  check('P0-4 列表 id 使用 promotion_id', isOk(r) && r.value[0].id === '3700000000000001234', r.value?.[0]);
}

// ===== P0-5：startCompassListener 成功分支用 ok() 包装 =====
{
  let roomHandler = null;
  const page = {
    on(ev, fn) { if (ev === 'response') roomHandler = fn; },
    off() {},
    isClosed: () => false,
  };
  const compassPage = { goto: async () => {}, waitForSelector: async () => {}, close: async () => {}, off() {}, on() {} };
  const context = { newPage: async () => compassPage };
  const pending = startCompassListener(page, context, () => {}, () => {});
  await new Promise(res => setTimeout(res, 10));
  const resp = { url: () => 'https://x/promotions_v2?a=1', json: async () => ({ data: { room_id: '999' } }) };
  if (roomHandler) await roomHandler(resp);
  const r = await pending;
  check('P0-5 成功分支 isOk=true', isOk(r), { ok: r?.ok, err: r?.error?.message });
  check('P0-5 返回可调用的 stop', isOk(r) && typeof r.value.stop === 'function');
}

// ===== P0-6：红包基线重读后 selectVoidTarget 传错快照 =====
{
  const src = readFileSync(path.join(LIB, 'red-packet.mjs'), 'utf8');
  check('P0-6 作废选靶使用重读快照 baselineRecheck.candidates',
    /selectVoidTarget\(baselineRecheck\.candidates, duration\)/.test(src));
  check('P0-6 不存在旧快照误传 selectVoidTarget(baselineSnap.candidates',
    !/selectVoidTarget\(baselineSnap\.candidates/.test(src));
  const emptyChoice = selectVoidTarget([], '10分钟');
  check('P0-6 旧空快照得到 none（不会作废腾位）', emptyChoice.action === 'none', emptyChoice);
  const one = [{ key: 'k1', text: '首格|5.88元|100份 生效中', identity: '首格' }];
  check('P0-6 重读快照结果不同于空快照（传入差异有实际后果）', selectVoidTarget(one, '10分钟').action !== 'none');
}

// ===== P0-7：removeGoods 中止项漏 promotionId，回查误报 removed =====
{
  const PID1 = '3700000000000001234';
  const PID2 = '3700000000000005678';
  const controller = new AbortController();
  controller.abort(); // 预先中止：所有未执行项都必须走 aborted 分支
  const mkItem = (seq, pid, title, onFirstClick) => {
    const btn = {
      async textContent() { return '移出'; },
      async isDisabled() { return false; },
      async dispatchEvent(ev) { if (ev === 'click') { onFirstClick?.(); } return true; },
      async $() { return null; },
    };
    const action = { $$: async () => [btn] };
    return {
      seq,
      async $(sel) {
        if (sel === 'div[class^="goodsAction"]') return action;
        if (sel === 'div[class^="indexWrapper"] input') return { inputValue: async () => String(seq) };
        if (sel === '[class*="title"], [class*="name"]') return { textContent: async () => title };
        return null;
      },
      async $$() { return []; },
    };
  };
  let firstClick = true;
  const items = [
    mkItem(1, PID1, PID1 + '-A', null),
    mkItem(2, PID2, PID2 + '-B'),
  ];
  const live = [PID1, PID2];
  const page = {
    isClosed: () => false,
    async $() { return null; },
    async $$(sel) { return String(sel).includes('goodsItem') || String(sel).includes('goods-item') ? items : []; },
    async evaluate() { return { status: 200, ok: true, body: { data: { basic_list: live.map(id => ({ promotion_id: id })) } } }; },
  };
  const itemFinder = async (_page, _null, seq) => { const it = items.find(i => i.seq === seq); return it ? ok(it) : fail(new Error('not found')); };
  const r = await removeGoods(page, [PID1, PID2], { signal: controller.signal, itemFinder,
    actionSelector: 'button', itemSelectors: {} });
  check('P0-7 removeGoods 返回成功', isOk(r), r);
  const byId = Object.fromEntries((r.value?.items || []).map(i => [i.id, i]));
  check('P0-7 未执行项标 cancelled（不误报 removed）', byId[PID1]?.status === 'cancelled' && byId[PID2]?.status === 'cancelled', byId);
  check('P0-7 未执行项带 promotionId（回查有身份）', String(byId[PID1]?.promotionId) === PID1 && String(byId[PID2]?.promotionId) === PID2, byId);
  check('P0-7 危险路径未被走到：没有任何项被误报 removed', !(r.value?.items || []).some(i => i.status === 'removed'), r.value?.items);
}

// ===== P0-8：空 accountId 越界 + 历史目录跨账号碰撞 =====
{
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-r2-br-'));
  const rt = new BrowserRuntime({ dataDir, logger: noopLogger });
  check('P0-8 userDataDir 拒绝空 accountId', (() => { try { rt.userDataDir(''); return false; } catch { return true; } })());
  check('P0-8 legacyUserDataDir 拒绝空 accountId', (() => { try { rt.legacyUserDataDir(''); return false; } catch { return true; } })());
  const rootBefore = await fs.readdir(rt.profilesRoot()).catch(() => null);
  let threw = false;
  try { await rt.purgeAccount(''); } catch { threw = true; }
  check('P0-8 purgeAccount("") 被拒（抛错）', threw);
  const rootAfter = await fs.readdir(rt.profilesRoot()).catch(() => null);
  check('P0-8 purgeAccount("") 未清空 profiles 根目录', JSON.stringify(rootBefore) === JSON.stringify(rootAfter),
    { rootBefore, rootAfter });
  const src = readFileSync(path.join(LIB, 'browser-runtime.mjs'), 'utf8');
  check('P0-8 删除边界守卫存在（拒绝根目录/越界）',
    /resolved === root \|\| !resolved\.startsWith\(root \+ path\.sep\)/.test(src));
  check('P0-8 ENOENT 才判删除成功（EACCES 不误判）',
    /if \(e && e\.code === 'ENOENT'\) return \{ ok: true \}/.test(src));
}

// ===== P0-2：未确认自锁（execute 内 await stop 15s 死锁 + manual 覆盖）=====
{
  const evs = [];
  const task = createIntervalTask({
    taskName: 't', logger: noopLogger, getConfig: () => ({}),
    execute: async () => {
      // 模拟未确认：异步触发停机（不 await，避免自锁），reason 必须保留
      void task.stop({ waitIdle: false, reason: 'unconfirmed' });
      return fail(SendUnconfirmed());
    },
    onEvent: (e) => evs.push(e),
  });
  const t0 = Date.now();
  task.start();
  await new Promise(r => setTimeout(r, 300));
  const elapsed = Date.now() - t0;
  const stopped = evs.filter(e => e.type === 'stopped');
  check('P0-2 未确认停机 < 1s（无 15s 自锁）', elapsed < 1000, elapsed);
  check('P0-2 stopped reason=unconfirmed（未被 manual 覆盖）',
    stopped.length >= 1 && stopped.every(e => e.reason === 'unconfirmed'), stopped);
}
// ===== P0-3：cancelAllAuth 立即 clear 使 waitAuthIdle 失效 =====
{
  const { d } = await makeDomain();
  const key = d.sessionKey('talent', 'a');
  const controller = new AbortController();
  d.authControllers.set(key, controller);
  let released = false;
  const done = new Promise(r => setTimeout(() => { d.authControllers.delete(key); released = true; r(); }, 80));
  d.cancelAllAuth();
  check('P0-3 cancelAllAuth 只 abort 不 clear（键仍在）',
    d.authControllers.has(key) === true && controller.signal.aborted === true);
  const idle = await d.waitAuthIdle(500);
  await done;
  check('P0-3 waitAuthIdle 等到 finally 真正删除后才返回', idle === true && released === true, { idle, released });
  await d.dispose();
}

// ===== P0-9：getSession 单飞 + 孤儿进程防线（源码守卫）=====
{
  const src = readFileSync(path.join(LIB, 'browser-runtime.mjs'), 'utf8');
  check('P0-9 启动单飞 Map 存在', /launchFlights = new Map\(\)/.test(src));
  check('P0-9 launch 后复查 disposed 并关闭 context',
    /if \(this\.disposed\) \{[\s\S]*?await context\.close\(\)/.test(src));
  check('P0-9 启动失败时关闭刚拉起的 context（不留孤儿）',
    /catch \(e\) \{[\s\S]*?if \(context\) \{ try \{ await context\.close\(\); \}/.test(src));
}

// ===== P0-10：updateConfig 与在途 tick 并发覆盖 inFlight =====
{
  let active = 0, maxActive = 0;
  let release;
  const gate = new Promise(r => { release = r; });
  const task = createIntervalTask({
    taskName: 't2', logger: noopLogger, getConfig: () => ({}),
    execute: async () => { active++; maxActive = Math.max(maxActive, active); await gate; active--; return ok(true); },
    onEvent: () => {},
  });
  task.start();
  await new Promise(r => setTimeout(r, 20));
  task.updateConfig();
  await new Promise(r => setTimeout(r, 20));
  check('P0-10 updateConfig 不产生并发 execute（同一时刻最多一轮）', maxActive === 1, maxActive);
  release();
  await new Promise(r => setTimeout(r, 20));
  await task.stop();
}
// ===== Phase 3：前端防连点 / 实时刷新 / 多账号（P0-11/12/13）=====
{
  const appSrc = clientSource(); // 取法变更：原为 readFileSync(app.js)，现按 server 顺序拼接分片
  // P0-11：syncTaskUi 保留忙碌态 + 红包发送前消耗 token
  check('P0-11 忙碌态不被 syncTaskUi 覆写', /start\.disabled = Boolean\(why\) \|\| start\.dataset\.busy === '1'/.test(appSrc));
  check('P0-11 红包发送前立即消耗 token 并禁用', /const token = rpToken;[\s\S]*?rpToken = null;[\s\S]*?btn-rp-send'\)\.disabled = true;[\s\S]*?api\('\/api\/redpacket\/send'/.test(appSrc));
  // P0-12：AI 候选实时刷新 + 按钮防连点
  check('P0-12 AI 关键阶段触发快照刷新', /generated'.*pending-confirm'.*unconfirmed'.*sent'.*rejected'.*failed'[\s\S]*?refreshStateSoon\(\)/.test(appSrc));
  check('P0-12 确认按钮点击后立即禁用', /okBtn\.disabled = true; noBtn\.disabled = true;/.test(appSrc));
  check('P0-12 忽略按钮请求期间禁用', /noBtn\.disabled = true;[\s\S]*?finally \{ refreshStateSoon\(\); \}/.test(appSrc));
  // P0-13：账号列表可点击切换（复用本地登录态）
  check('P0-13 账号列表渲染为可点击按钮', /btn\.onclick = async \(\) => \{[\s\S]*?'\/api\/identity\/switch'/.test(appSrc));
  check('P0-13 点击后恢复活动身份与账号', /activeIdentity = a\.identity;[\s\S]*?activeAccountId = d\.data\?\.accountId \|\| a\.id/.test(appSrc));
}
// ===== Phase 4：服务端健壮性 + P2 关键守卫 =====
{
  const srvSrc = readFileSync(path.resolve(LIB, '..', 'server.mjs'), 'utf8');
  const storeSrc = readFileSync(path.join(LIB, 'store.mjs'), 'utf8');
  const aiSrc = readFileSync(path.join(LIB, 'ai-reply.mjs'), 'utf8');
  // P1-15: socket error 监听每连接一次
  check('P1-15 socket error 监听移到 connection 事件', /server\.on\('connection', \(socket\) => socket\.on\('error'/.test(srvSrc));
  check('P1-15 请求回调内不再逐请求挂 socket error', !/req\.socket\?\.on\?\('error'/.test(srvSrc));
  // P1-16: dispose 缓存 promise 防重入
  check('P1-16 dispose 缓存 disposePromise', /let disposePromise = null;[\s\S]*?const dispose = \(\) => \{[\s\S]*?if \(disposed\) return disposePromise/.test(srvSrc));
  // P1-17: 有意保留 404（安全语义，测试 stop-contract 5.1/5.3 看守）——报告此条 rejected
  check('P1-17 停止未命中仍返回 404（安全语义，不改）', /if \(body\.enabled === false\) \{[\s\S]*?sendJson\(res, 404/.test(srvSrc));
  // P2-10: readBody 顶层对象校验 + sendFail blockers
  check('P2-10 readBody 拒绝非对象顶层', /parsed === null \|\| typeof parsed !== 'object' \|\| Array\.isArray\(parsed\)/.test(srvSrc));
  check('P2-10 sendFail 透传 blockers', /blockers: r\.error\?\.blockers \|\| undefined/.test(srvSrc));
  // P2-13: Store.write 入口同步序列化 + 随机临时文件名
  check('P2-13 write 入口同步序列化 body', /write\(state\) \{[\s\S]*?const body = JSON\.stringify\(state, null, 2\);[\s\S]*?#writeOnce\(body\)/.test(storeSrc));
  check('P2-13 临时文件名含随机后缀', /Math\.random\(\)\.toString\(36\)/.test(storeSrc));
  // P2-6: 去重校验在限频之后 + refund
  check('P2-6 限频在前去重在后', /limiter\.tryTake\(\)[\s\S]*?deduper\.isDuplicate/.test(aiSrc));
  check('P2-6 令牌桶有 refund', /refund\(\) \{ tokens = Math\.min/.test(aiSrc));
}
// ===== 补充 P1 守卫：P1-3/4/8/9 =====
{
  // 取法变更（第三步-b red-packet 纯搬迁）：clearIrreversible 的 P1-3 守卫源码已迁到
  // services/red-packet.mjs，断言文本/语义不变，只把源码取法扩展为 domain + red-packet 拼接。
  const domSrc = readFileSync(path.join(LIB, 'domain.mjs'), 'utf8')
    + readFileSync(path.join(LIB, 'services', 'red-packet.mjs'), 'utf8')
    // 取法变更（第四步-a ai 纯搬迁）：aiSetConfig 的 P1-4 守卫源码已迁到 services/ai.mjs，断言文本/语义不变。
    + readFileSync(path.join(LIB, 'services', 'ai.mjs'), 'utf8');
  const ddSrc = readFileSync(path.join(LIB, 'douyin-dom.mjs'), 'utf8');
  const shSrc = readFileSync(path.join(LIB, 'shelf.mjs'), 'utf8');
  check('P1-3 空 accountId 不能绕过不可逆标记归属校验', /ownerAccount && \(!accountId \|\| ownerAccount !== accountId\)/.test(domSrc));
  check('P1-4 aiSetConfig 剥离 enabled 防绕过启停校验', /const safe = \{ \.\.\.\(patch \|\| \{\}\) \};[\s\S]*?delete safe\.enabled/.test(domSrc));
  check('P1-8 closePopup 同时搜取消讲解与讲解文案', /findActionButton\(item, \[TEXTS\.POPUP_CANCEL, TEXTS\.POPUP\]\)/.test(ddSrc));
  check('P1-9 标题读不到时直接失败不跳过防误删校验', /if \(!title\) \{[\s\S]*?标题读不到/.test(shSrc));
}
console.log('SUMMARY ' + pass + ' passed, ' + fails.length + ' failed');
for (const f of fails) console.log('FAIL', f);
process.exit(fails.length === 0 ? 0 : 1);
