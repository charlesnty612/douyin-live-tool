// Phase 6 回归（附加能力 + 主链调度）：
//   · AI：停止后 inflight 不变负、生成总预算超时释放并发、msg_id 去重；
//   · 发送确认：取消返回 Abort、页面关闭返回 PageNotFound（都不再谎报「未确认」）；
//   · 主链：商品讲解「空档」真的进入调度，点名期间不并发起新一轮。
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AIReplyEngine } from '../miniapp/node/lib/ai-reply.mjs';
import { createMessageDeduper, commentDedupeKey } from '../miniapp/node/lib/dedupe.mjs';
import { postComment, SELECTORS } from '../miniapp/node/lib/douyin-dom.mjs';
import { DouyinDomain } from '../miniapp/node/lib/domain.mjs';
import { ok } from '../miniapp/node/lib/result.mjs';

let pass = 0;
const fails = [];
const check = (name, cond, detail) => {
  if (cond) { pass++; return; }
  fails.push(name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
};
const noopLogger = { info() {}, warn() {}, error() {} };

// ---------- 1) AI：停止后 inflight 不变负 ----------
{
  let release;
  const agent = { run: () => new Promise((resolve) => { release = resolve; }), models: async () => ({ models: [] }) };
  const engine = new AIReplyEngine({ agent, logger: noopLogger, emit() {} });
  engine.start({ identity: 'talent', accountId: 'a' });
  const p = engine.onComment({ msg_id: 'm1', content: '多少钱', nick_name: '甲' }, { identity: 'talent', accountId: 'a' });
  await new Promise(r => setTimeout(r, 20));
  check('1.1 在途时有 1 条 inflight', engine.inflight === 1, engine.inflight);
  engine.stop();
  check('1.2 停止不清零掩盖真实在途', engine.inflight === 1, engine.inflight);
  release({ text: '回复', sessionId: 's1' });
  await p;
  check('1.3 在途结束后 inflight 归零', engine.inflight === 0, engine.inflight);
  check('1.4 永不为负', engine.inflight >= 0, engine.inflight);
  // 重启后并发上限仍然有效
  engine.start({ identity: 'talent', accountId: 'a' });
  check('1.5 重启后 inflight 仍为 0', engine.inflight === 0, engine.inflight);
}

// ---------- 2) AI 生成总预算：超时释放并发 ----------
{
  const agent = { run: () => new Promise(() => {}), models: async () => ({ models: [] }) };
  const engine = new AIReplyEngine({ agent, logger: noopLogger, emit() {} });
  engine.budgetMs = 30;
  engine.start({ identity: 'talent', accountId: 'a' });
  const r = await engine.generate({ content: '你好', nick_name: '乙' });
  check('2.1 超时明确失败', r.ok === false && /超时/.test(r.error.message), r.error?.message);
  const p = engine.onComment({ msg_id: 'm2', content: '在吗', nick_name: '丙' }, { identity: 'talent', accountId: 'a' });
  await new Promise(r => setTimeout(r, 120));
  check('2.2 超时后 inflight 已释放（并发不会被永久占用）', engine.inflight === 0, engine.inflight);
  await p;
  engine.stop();
}

// ---------- 3) msg_id 去重门 ----------
{
  const d = createMessageDeduper();
  check('3.1 不同 msg_id 同一文本都放行', d.accept({ msg_id: 'a1', nick_name: '甲', content: '多少' }) === true
    && d.accept({ msg_id: 'a2', nick_name: '甲', content: '多少' }) === true);
  check('3.2 同 msg_id 重放被拦', d.accept({ msg_id: 'a1', nick_name: '甲', content: '多少' }) === false);
  check('3.3 无 id 时退回昵称+内容', d.accept({ nick_name: '乙', content: '包邮吗' }) === true
    && d.accept({ nick_name: '乙', content: '包邮吗' }) === false);
  check('3.4 键优先用 id', commentDedupeKey({ msg_id: 'x9', nick_name: 'n', content: 'c' }).startsWith('id:'));
}

// ---------- 4) 发送确认：取消返回 Abort ----------
function fakeCommentPage({ neverClears = true } = {}) {
  const clicks = [];
  let closed = false;
  const ta = {
    async isVisible() { return true; },
    async fill() { return true; },
    async inputValue() { return neverClears ? '要发送的内容' : ''; },
    async press() { return true; },
  };
  const submit = { async isDisabled() { return false; }, async dispatchEvent(ev) { if (ev === 'click') { clicks.push('submit'); closed = true; } return true; } };
  return {
    clicks,
    setClosed(v) { closed = v; },
    isClosed: () => false,
    async $(sel) {
      if (SELECTORS.COMMENT_TEXTAREA.includes(sel)) return ta;
      if (SELECTORS.COMMENT_SUBMIT.includes(sel)) return submit;
      return null;
    },
    async $$() { return []; },
  };
}
{
  const page = fakeCommentPage();
  const controller = new AbortController();
  const p = postComment(page, '要发送的内容', { signal: controller.signal, verifyTimeoutMs: 5000 });
  await new Promise(r => setTimeout(r, 60));
  // 点击发送后、验证窗口内取消：必须是 Abort，而不是「未确认」
  controller.abort();
  const r = await p;
  check('4.1 取消返回 AbortError', r.ok === false && r.error.name === 'AbortError', r.error?.name);
  check('4.2 不谎报未确认', r.error?.code !== 'SEND_UNCONFIRMED' && !/未确认/.test(r.error?.message || ''), r.error?.message);
}
{
  // 页面在验证窗口内被关闭：PageNotFound，而不是「未确认」
  const page = fakeCommentPage();
  let closed = false;
  page.isClosed = () => closed;
  const p = postComment(page, '要发送的内容', { verifyTimeoutMs: 5000 });
  await new Promise(r => setTimeout(r, 60));
  closed = true;
  const r = await p;
  check('4.3 页面关闭返回 PageNotFound', r.ok === false && r.error.name === 'PageNotFoundError', r.error?.name);
}

// ---------- 5) 主链：空档进入调度 + 点名暂停轮播 ----------
const roots = [];
const makeDomain = async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-p6-'));
  roots.push(dataDir);
  const d = new DouyinDomain({ dataDir, logger: noopLogger, emit() {}, agent: null, deps: { platform: 'win32' } });
  await d.init();
  d.state.runtime.identity = 'talent';
  d.state.runtime.accountId = 'a';
  d.state.runtime.connected = true;
  d.state.accounts.push({ id: 'a', identity: 'talent', platform: 'douyin', name: 'A' });
  d.runtime.contexts.set('talent::a', { page: { isClosed: () => false }, context: { isClosed: () => false, on() {}, async close() {} } });
  return d;
};
try {
  {
    // gapMs=0 → 连续切换；gapMs 大 → 间隔长。用「同样时间内讲了几次」作为行为证据。
    const fast = await makeDomain();
    let fastCount = 0;
    fast.deps.performPopup = async () => { fastCount++; return ok(true); };
    fast.deps.cancelPopup = async () => ok(true);
    await fast.startPopup('talent', 'a', { loopMode: 'sequential', displayMs: 10, gapMs: 0, goodsItems: [{ id: 1 }, { id: 2 }] });
    await new Promise(r => setTimeout(r, 400));
    await fast.stopTask('talent', 'a', 'popup');
    await fast.dispose();

    const slow = await makeDomain();
    let slowCount = 0;
    slow.deps.performPopup = async () => { slowCount++; return ok(true); };
    slow.deps.cancelPopup = async () => ok(true);
    await slow.startPopup('talent', 'a', { loopMode: 'sequential', displayMs: 10, gapMs: 400, goodsItems: [{ id: 1 }, { id: 2 }] });
    await new Promise(r => setTimeout(r, 400));
    await slow.stopTask('talent', 'a', 'popup');
    await slow.dispose();

    check('5.1 空档 0 时快速轮播（旧实现恒为 1 秒一次）', fastCount >= 4, { fastCount });
    check('5.2 空档 400ms 时明显更慢', slowCount <= 3 && slowCount >= 1, { slowCount, fastCount });
  }
  {
    // 点名期间不得并发起新一轮讲解（旧实现 updateConfig 会立刻起 tick 抢锁）
    const d = await makeDomain();
    const performed = [];
    d.deps.performPopup = async (page, id) => { performed.push(id); return ok(true); };
    d.deps.cancelPopup = async () => ok(true);
    await d.startPopup('talent', 'a', { loopMode: 'sequential', displayMs: 30, gapMs: 20, goodsItems: [{ id: 1 }, { id: 2 }, { id: 3 }] });
    await new Promise(r => setTimeout(r, 80));
    const before = performed.length;
    const jumped = await d.jumpTo('talent', 'a', 3);
    check('5.3 点名成功', jumped.ok === true, jumped.error?.message);
    const afterJump = performed.slice(before);
    // 点名本身必须是「第一件被讲解的东西」：旧实现 updateConfig 会立刻起一轮 tick 抢锁，
    // 在点名之前先讲一次队列里的下一个商品（afterJump[0] 就不是 3）。
    // 点名结束后轮播恢复、继续按顺序讲，是正常行为，不在本条断言范围内。
    check('5.4 点名抢占成功：点名后第一件被讲解的就是目标商品', afterJump[0] === 3, afterJump);
    await d.stopTask('talent', 'a', 'popup');
    await d.dispose();
  }
  {
    // 批量发送：非数组/非字符串一律拒绝，绝不把 "undefined"/"[object Object]" 发出去
    const d = await makeDomain();
    const posted = [];
    d.deps.postComment = async (page, msg) => { posted.push(msg); return ok(false); };
    const r1 = await d.sendBatch('talent', 'a', undefined, 1);
    check('7.1 messages 非数组被拒', r1.ok === false && r1.error.code === 'BAD_MESSAGES', r1.error?.code);
    const r2 = await d.sendBatch('talent', 'a', [{ a: 1 }], 1);
    check('7.2 非字符串元素被拒', r2.ok === false && r2.error.code === 'BAD_MESSAGES', r2.error?.code);
    check('7.3 被拒时零发送', posted.length === 0, posted);
    // 取消信号：第一条发完后取消，必须如实报告已发条数，不再继续发
    const ac = new AbortController();
    d.deps.postComment = async (page, msg) => { posted.push(msg); ac.abort(); return ok(false); };
    const r3 = await d.sendBatch('talent', 'a', ['甲', '乙', '丙'], 1, { signal: ac.signal, delayMs: 0 });
    check('7.4 取消后如实报告已发条数', r3.ok === false && r3.error.code === 'BATCH_CANCELLED' && /已发送 1 条/.test(r3.error.message), r3.error?.message);
    check('7.5 取消后不再继续发送', posted.length === 1, posted);
    await d.dispose();
  }
  {
    // 开播边沿：没启用自动启停时不得消耗边沿（否则之后启用也等不到下一次开播）
    const d = await makeDomain();
    d.state.configs['talent::a'] = { autoStart: { enabled: false, autoMessage: true } };
    const none = await d.handleLiveEdge('talent::a', true, { baseline: false });
    check('6.1 未启用编排时不做动作', none === null);
    check('6.2 边沿没有被消耗（去重表为空）', !d.liveTransitions.has('talent::a'), [...d.liveTransitions.keys()]);
    await d.setAutoStartConfig('talent', 'a', { enabled: true, autoMessage: true });
    const acted = await d.handleLiveEdge('talent::a', true, { baseline: false });
    check('6.3 启用后同一「直播中」状态仍能被编排', Boolean(acted) && acted.taskTypes.includes('comment'), acted);
    await d.stopTask('talent', 'a', 'comment');
    await d.dispose();
  }
} finally {
  for (const dir of roots) { try { await fs.rm(dir, { recursive: true, force: true }); } catch {} }
}

console.log('SUMMARY', pass, 'passed,', fails.length, 'failed');
for (const f of fails) console.log('  FAIL', f);
process.exit(fails.length ? 1 : 0);
