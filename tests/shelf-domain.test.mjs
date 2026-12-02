import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
};

// 替身页面：车内商品 101/202，101 有「移出」按钮，点击后真的移出
function makeDom({ live = ['101'], removeWorks = true, hasRemoveBtn = true } = {}) {
  const state = { live: new Set(live), clicks: [] };
  const mkItem = (id) => {
    const removeBtn = { _t: '移出', textContent: async () => '移出', isDisabled: async () => false,
      dispatchEvent: async (ev) => { if (ev === 'click') { state.clicks.push(id); if (removeWorks) state.live.delete(String(id)); } return true; } };
    const moreBtn = { _t: '更多', textContent: async () => '更多', isDisabled: async () => false, dispatchEvent: async () => true };
    const action = { $$: async () => (hasRemoveBtn ? [removeBtn, moreBtn] : [moreBtn]) };
    return { $: async (sel) => (sel === 'div[class^="goodsAction"]' ? action : sel.includes('input') ? { inputValue: async () => String(id) } : null) };
  };
  const items = [mkItem(101), mkItem(202)];
  const page = {
    isClosed: () => false,
    async $(sel) { return null; },
    async $$() { return items; },
    async evaluate() { return { status: 200, ok: true, body: { data: { promotions: [...state.live].map(id => ({ promotion_id: id })) } } }; },
  };
  return { page, state };
}

async function makeDomain(page) {
  const dataDir = path.join(os.tmpdir(), 'shelf-domain-' + Date.now() + '-' + Math.random());
  await fs.mkdir(dataDir, { recursive: true });
  const { DouyinDomain } = await import('../miniapp/node/lib/domain.mjs');
  const events = [];
  const d = new DouyinDomain({ dataDir, logger: { info() {}, warn() {}, error() {} }, emit: (t, p) => events.push({ t, p }), agent: null });
  await d.init();
  // 新契约：运行时只有一个活动身份。这里只设定身份指针（不开浏览器），
  // 再注入会话替身，等价于「用户已选商家并连上」的最小前置。
  await d.switchIdentity('merchant', 'default');
  d.runtime.contexts.set(d.sessionKey('merchant', 'default'), { page, context: { close: async () => {} } });
  return { d, events, dataDir };
}

// ---- 1) domain.shelfRemove 必须真的调到 removeGoods 并返回逐项回执 ----
{
  const { page, state } = makeDom();
  const { d, events, dataDir } = await makeDomain(page);
  const r = await d.shelfRemove('merchant', 'default', ['101']);
  check('shelfRemove ok', r.ok === true, r.error?.message);
  check('returns per-item report', Array.isArray(r.value.items) && r.value.items.length === 1, r.value?.items);
  check('clicked the real remove control', state.clicks.includes(101), state.clicks);
  check('status is removed after recheck', r.value.items[0].status === 'removed', r.value?.items?.[0]);
  check('report persisted for UI', d.snapshot().shelf.lastReport && d.snapshot().shelf.lastReport.items.length === 1);
  const ev = events.find(e => e.t === 'shelf');
  check('shelf event phase removed', ev && ev.p.phase === 'removed', ev?.p?.phase);
  check('event carries report for SSE rendering', ev && ev.p.report && ev.p.report.items.length === 1);
  await d.runtime.dispose(); await fs.rm(dataDir, { recursive: true, force: true });
}

// ---- 2) 未连接必须拒绝，不得凭空成功 ----
{
  const { page } = makeDom();
  const { d, dataDir } = await makeDomain(page);
  d.runtime.contexts.clear();
  const r = await d.shelfRemove('merchant', 'default', ['101']);
  check('no session -> rejected', r.ok === false && /请先连接/.test(r.error.message), r.error?.message);
  await d.runtime.dispose(); await fs.rm(dataDir, { recursive: true, force: true });
}

// ---- 3) 空 ID 必须拒绝 ----
{
  const { page } = makeDom();
  const { d, dataDir } = await makeDomain(page);
  const r = await d.shelfRemove('merchant', 'default', []);
  check('empty ids -> rejected', r.ok === false && /请提供/.test(r.error.message), r.error?.message);
  await d.runtime.dispose(); await fs.rm(dataDir, { recursive: true, force: true });
}

// ---- 4) 平台没真移出时必须如实失败（domain 层不能掩盖）----
{
  const { page } = makeDom({ removeWorks: false });
  const { d, dataDir } = await makeDomain(page);
  const r = await d.shelfRemove('merchant', 'default', ['101']);
  check('ineffective remove reported as failure', r.ok === true && r.value.items[0].status === 'failed', r.value?.items?.[0]);
  const ev = { phase: 'removed' };
  check('report shown to user, not silently ok', /仍在车内/.test(r.value.items[0].message || ''), r.value?.items?.[0]?.message);
  await d.runtime.dispose(); await fs.rm(dataDir, { recursive: true, force: true });
}

// ---- 5) 找不到移出按钮 → failed，不得是固定桩文案 ----
{
  const { page } = makeDom({ hasRemoveBtn: false });
  const { d, dataDir } = await makeDomain(page);
  const r = await d.shelfRemove('merchant', 'default', ['101']);
  check('missing button -> failed', r.ok === true && r.value.items[0].status === 'failed');
  check('not the old fixed-stub message', !/未在本期契约中定义/.test(r.value.items[0].message || ''), r.value?.items?.[0]?.message);
  await d.runtime.dispose(); await fs.rm(dataDir, { recursive: true, force: true });
}

console.log('SUMMARY', pass, 'passed,', fail, 'failed');
process.exit(fail === 0 ? 0 : 1);
