// Phase 5 回归：不可逆流程（红包）防护与「停止讲解只取消真正在讲解的那件」。
// 全部用替身，绝不触碰真实页面/真实投放。
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  performSendRedPacket, waitForNewActiveRow, findModalButton,
  RED_PACKET_SELECTORS, RED_PACKET_DURATION_WHITELIST, isValidDuration,
} from '../miniapp/node/lib/red-packet.mjs';
import { DouyinDomain, RED_PACKET_TOKEN_TTL_MS, RED_PACKET_TOKEN_MAX } from '../miniapp/node/lib/domain.mjs';
import { ok, fail, Abort } from '../miniapp/node/lib/result.mjs';

let pass = 0;
const fails = [];
const check = (name, cond, detail) => {
  if (cond) { pass++; return; }
  fails.push(name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
};
const noSleep = async () => ({ ok: true });
const EXP = { identity: '首格', amount: 5.88, count: 100 };

// ---- 1) 时长白名单：非法档位在碰页面之前就被拒 ----
{
  check('1.1 白名单覆盖四档', RED_PACKET_DURATION_WHITELIST.join(',') === '10分钟,30分钟,1小时,2小时', RED_PACKET_DURATION_WHITELIST);
  check('1.2 合法档位通过校验', isValidDuration('10分钟') && isValidDuration('2小时'));
  check('1.3 非法档位被拒', !isValidDuration('15分钟') && !isValidDuration('10分钟\'; DROP TABLE'));
  const touched = [];
  const page = { isClosed: () => false, async $() { touched.push('$'); return null; }, async $$() { touched.push('$$'); return []; } };
  const r = await performSendRedPacket(page, { duration: '15分钟', expectation: EXP, sleep: noSleep });
  check('1.4 非法档位直接失败', r.ok === false && /必须是/.test(r.error.message), r.error?.message);
  check('1.5 非法档位零页面操作', touched.length === 0, touched);
}

// ---- 2) 确认按钮必须限定在模态容器里，找不到就失败（绝不全页回退）----
function deployPageWithFullPageButtonOnly() {
  const clicked = [];
  const page = {
    isClosed: () => false,
    async waitForSelector(sel) {
      if (sel === RED_PACKET_SELECTORS.openButton) return { getAttribute: async () => null, click: async () => clicked.push('open') };
      if (sel === RED_PACKET_SELECTORS.shopTab) return { click: async () => clicked.push('tab') };
      if (sel === RED_PACKET_SELECTORS.durationDropdown) return { click: async () => clicked.push('dropdown') };
      if (sel === RED_PACKET_SELECTORS.durationOption('10分钟')) return { click: async () => clicked.push('option') };
      return null;
    },
    // 全页存在一个「确定」，但它不在任何红包模态里（例如下播确认框）
    async $$(sel) {
      if (sel === RED_PACKET_SELECTORS.modalContainer) {
        return [{
          isVisible: async () => true,
          textContent: async () => '确认结束本场直播？',
          $$: async (s) => (s === 'button' ? [{ textContent: async () => '确定', isDisabled: async () => false, click: async () => clicked.push('WRONG-CONFIRM') }] : []),
        }];
      }
      if (sel === 'tr.auxo-table-row') {
        return [{
          textContent: async () => '首格 ¥5.88 100个 未生效',
          $$: async (s) => (s === 'td' ? [{ textContent: async () => '首格' }] : []),
          $: async (s) => (s.includes('投放') ? { click: async () => clicked.push('deploy') } : null),
        }];
      }
      return [];
    },
    async $() { return null; },
  };
  return { page, clicked };
}
{
  const { page, clicked } = deployPageWithFullPageButtonOnly();
  const r = await performSendRedPacket(page, { duration: '10分钟', expectation: EXP, sleep: noSleep, readbackTimeoutMs: 0, baselineRecheckMs: 0 });
  check('2.1 红包弹窗缺失时明确失败', r.ok === false && /找不到投放确认弹窗/.test(r.error.message), r.error?.message);
  check('2.2 绝不点别的模态的「确定」', !clicked.includes('WRONG-CONFIRM'), clicked);
  check('2.3 也绝不点全页回退按钮', !clicked.includes('confirm'), clicked);
}
{
  // findModalButton 直测：没有容器 → null；容器正文不像红包 → null
  const none = await findModalButton({ async $$() { return []; } }, ['确定'], ['投放', '红包', '限时']);
  check('2.4 无容器返回 null', none === null);
  const unrelated = await findModalButton({
    async $$() { return [{ isVisible: async () => true, textContent: async () => '确认结束本场直播？', $$: async () => [{ textContent: async () => '确定', isDisabled: async () => false }] }]; },
  }, ['确定'], ['投放', '红包', '限时']);
  check('2.5 正文与红包无关的模态不放行', unrelated === null);
}

// ---- 3) 回读判据：基线里已有的同键旧行不算本次新增 ----
{
  const row = (text) => ({
    textContent: async () => text,
    $$: async (s) => (s === 'td' ? [{ textContent: async () => String(text).split(' ')[0] }] : []),
  });
  const key = '首格|5.88|100';
  const page = { async $$() { return [row('首格 ¥5.88 100个 生效中')]; } };
  const r1 = await waitForNewActiveRow(page, { baselineKeys: new Set([key]), expectKey: key, timeoutMs: 0, sleep: noSleep });
  check('3.1 基线已有同键 → 不算新增', r1.ok === false && r1.reason === 'timeout', r1);
  const r2 = await waitForNewActiveRow(page, { baselineKeys: new Set(), expectKey: key, timeoutMs: 0, sleep: noSleep });
  check('3.2 基线没有同键 → 认作本次新增', r2.ok === true, r2);
}

// ---- 4) domain：token TTL / 跨账号不消费 / 新预览作废旧预览 ----
const noopLogger = { info() {}, warn() {}, error() {} };
const roots = [];
const makeDomain = async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-rps-'));
  roots.push(dataDir);
  const d = new DouyinDomain({ dataDir, logger: noopLogger, emit() {}, agent: null, deps: { platform: 'win32' } });
  await d.init();
  d.state.runtime.identity = 'talent';
  d.state.runtime.accountId = 'a1';
  d.state.runtime.connected = true;
  d.state.accounts.push({ id: 'a1', identity: 'talent', platform: 'douyin', name: 'A' });
  const page = { isClosed: () => false };
  d.runtime.contexts.set('talent::a1', { page, context: { isClosed: () => false, on() {}, async close() {} } });
  d.deps.previewRedPacket = async () => ok({ identity: '测试红包', amount: 5.88, count: 100 });
  d.deps.sendRedPacket = async (p, opts) => ok({ voided: 0, ...opts.expectation });
  return d;
};

try {
  {
    const d = await makeDomain();
    const p = await d.previewRedPacket('talent', 'a1');
    check('4.1 预览返回 token 与 TTL', p.ok && typeof p.value.token === 'string' && p.value.ttlMs === RED_PACKET_TOKEN_TTL_MS, p.value);
    const item = d.pendingRedPacket.get(p.value.token);
    check('4.2 token 记录过期时刻', item && item.expiresAt > Date.now(), item);
    // 手工把过期时刻推到过去：模拟「几小时前的预览」
    item.expiresAt = Date.now() - 1;
    const s = await d.sendRedPacket('talent', 'a1', { token: p.value.token, duration: '10分钟', confirm: true });
    check('4.3 过期 token 不能投放', s.ok === false && /过期/.test(s.error.message), s.error?.message);
    check('4.4 过期 token 已被清理', !d.pendingRedPacket.has(p.value.token));
    await d.dispose();
  }
  {
    const d = await makeDomain();
    const p = await d.previewRedPacket('talent', 'a1');
    // 切到同身份的另一个账号再点投放：不能消费掉 a1 的预览
    d.state.runtime.accountId = 'a2';
    d.state.accounts.push({ id: 'a2', identity: 'talent', platform: 'douyin', name: 'B' });
    d.runtime.contexts.set('talent::a2', { page: { isClosed: () => false }, context: { isClosed: () => false, on() {}, async close() {} } });
    const bad = await d.sendRedPacket('talent', 'a2', { token: p.value.token, duration: '10分钟', confirm: true });
    check('4.5 跨账号投放被拒', bad.ok === false && /不一致/.test(bad.error.message), bad.error?.message);
    check('4.6 跨账号误点不消费预览', d.pendingRedPacket.has(p.value.token));
    const good = await d.sendRedPacket('talent', 'a1', { token: p.value.token, duration: '10分钟', confirm: true });
    check('4.7 切回正确账号仍可投放（一次性）', good.ok === true, good.error?.message);
    check('4.8 投放后 token 被消费', !d.pendingRedPacket.has(p.value.token));
    await d.dispose();
  }
  {
    const d = await makeDomain();
    const p1 = await d.previewRedPacket('talent', 'a1');
    const p2 = await d.previewRedPacket('talent', 'a1');
    check('4.9 新预览作废同账号旧预览', !d.pendingRedPacket.has(p1.value.token) && d.pendingRedPacket.has(p2.value.token), [...d.pendingRedPacket.keys()]);
    for (let i = 0; i < 8; i++) await d.previewRedPacket('talent', 'a1');
    check('4.10 token 数量有上限', d.pendingRedPacket.size <= RED_PACKET_TOKEN_MAX, d.pendingRedPacket.size);
    await d.dispose();
  }
  // ---- 5) 不可逆标记：跨账号不能清除 ----
  {
    const d = await makeDomain();
    d.state.runtime.irreversible = { kind: 'red-packet', at: Date.now(), identity: 'talent', accountId: 'a1', expectation: EXP };
    const bad = await d.clearIrreversible('talent', 'a2');
    check('5.1 另一个账号不能清除标记', bad.ok === false && /账号 a1/.test(bad.error.message), bad.error?.message);
    check('5.2 标记仍在', Boolean(d.state.runtime.irreversible));
    const good = await d.clearIrreversible('talent', 'a1');
    check('5.3 所属账号可以清除', good.ok === true && good.value.accountId === 'a1', good.value);
    check('5.4 标记已清', d.state.runtime.irreversible === null);
    await d.dispose();
  }
  // ---- 6) 结果优先：落盘失败不影响业务结论 ----
  {
    const d = await makeDomain();
    const p = await d.previewRedPacket('talent', 'a1');
    d.store.write = async () => { throw new Error('磁盘只读'); };
    const s = await d.sendRedPacket('talent', 'a1', { token: p.value.token, duration: '10分钟', confirm: true });
    check('6.1 业务成功仍返回成功', s.ok === true, s.error?.message);
    check('6.2 附带落盘失败提示', /磁盘只读/.test(String(s.value?.persistError)), s.value);
    await d.dispose();
  }
  // ---- 7) 停止讲解：只取消真正在讲解的那件 ----
  {
    const d = await makeDomain();
    const cancelled = [];
    const performed = [];
    d.deps.performPopup = async (page, id) => { performed.push(id); return ok(true); };
    d.deps.cancelPopup = async (page, id) => { cancelled.push(id); return ok(true); };
    const started = await d.startPopup('talent', 'a1', { loopMode: 'sequential', displayMs: 60_000, gapMs: 500, goodsItems: [{ id: 3, name: 'C' }, { id: 9, name: 'D' }] });
    check('7.1 讲解启动', started.ok === true, started.error?.message);
    for (let i = 0; i < 50 && performed.length === 0; i++) await new Promise(r => setTimeout(r, 10));
    check('7.2 已开始讲解第一个商品', performed[0] === 3, performed);
    await d.stopTask('talent', 'a1', 'popup');
    check('7.3 停止只取消真正在讲解的那件', cancelled.length === 1 && cancelled[0] === 3, cancelled);
    await d.dispose();
  }
  {
    // 还没讲过任何商品就停止：绝不取消 queue[0]（用户在页面手动开的讲解不能被误杀）
    const d = await makeDomain();
    const cancelled = [];
    d.deps.performPopup = async () => fail(Abort());
    d.deps.cancelPopup = async (page, id) => { cancelled.push(id); return ok(true); };
    const started = await d.startPopup('talent', 'a1', { loopMode: 'sequential', displayMs: 1000, gapMs: 500, goodsItems: [{ id: 3 }, { id: 9 }] });
    check('7.4 启动成功但首轮未讲解', started.ok === true);
    const r = await d.stopTask('talent', 'a1', 'popup');
    check('7.5 停止成功', r.ok === true, r.error?.message);
    check('7.6 没有取消任何商品（不再是 Math.max(0,-1) 取消第 0 个）', cancelled.length === 0, cancelled);
    await d.dispose();
  }
} finally {
  for (const dir of roots) { try { await fs.rm(dir, { recursive: true, force: true }); } catch {} }
}

console.log('SUMMARY', pass, 'passed,', fails.length, 'failed');
for (const f of fails) console.log('  FAIL', f);
process.exit(fails.length ? 1 : 0);
