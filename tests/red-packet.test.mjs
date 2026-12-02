import {
  parseRedPacketRow, extractRedPacketIdentity, verifyRowStillMatches, findByExpectation,
  assertNotAborted, createIrreversibleNotifier, isValidExpectation,
  previewRedPacket, performSendRedPacket, RED_PACKET_SELECTORS,
} from '../miniapp/node/lib/red-packet.mjs';

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
};

const noSleep = async () => ({ ok: true });

// ---- 1) 纯解析 ----
{
  const r = parseRedPacketRow('测试红包 A  ¥5.88  100个  未生效');
  check('parse amount and count', r.amount === 5.88 && r.count === 100, r);
  const r2 = parseRedPacketRow('￥10 50份 未生效');
  check('parse full-width currency and 份', r2.amount === 10 && r2.count === 50, r2);
  const r3 = parseRedPacketRow('无金额无份数');
  check('unparseable yields nulls', r3.amount === null && r3.count === null, r3);
}
{
  check('identity uses first cell when present', extractRedPacketIdentity('整行文本', '首格') === '首格');
  const long = 'x'.repeat(100);
  check('identity falls back to first 60 chars', extractRedPacketIdentity(long, '') === long.slice(0, 60));
}

// ---- 2) 行复核 ----
const rowOf = (text, cell0 = '') => ({
  textContent: async () => text,
  $$: async (sel) => (sel === 'td' ? [{ textContent: async () => cell0 }] : []),
  $: async () => null,
});
const EXP = { identity: '首格', amount: 5.88, count: 100 };
{
  const row = rowOf('首格 ¥5.88 100个 未生效', '首格');
  check('row still matches when unchanged', await verifyRowStillMatches(row, EXP) === true);
}
{
  const row = rowOf('首格 ¥9.99 100个 未生效', '首格');
  check('amount change fails recheck', await verifyRowStillMatches(row, EXP) === false);
}
{
  const row = rowOf('首格 ¥5.88 50个 未生效', '首格');
  check('count change fails recheck', await verifyRowStillMatches(row, EXP) === false);
}
{
  const row = rowOf('另一个 ¥5.88 100个 未生效', '另一个');
  check('identity change fails recheck', await verifyRowStillMatches(row, EXP) === false);
}
{
  const row = rowOf('首格 ¥5.88 100个 生效中', '首格');
  check('already-active row fails recheck', await verifyRowStillMatches(row, EXP) === false);
}
{
  const row = rowOf(null, '首格');
  check('detached row fails recheck', await verifyRowStillMatches(row, EXP) === false);
}

// ---- 3) 定位必须按快照，不退化成第一行 ----
{
  const rows = [
    rowOf('别人的 ¥1.00 10个 未生效', '别人的'),
    rowOf('首格 ¥5.88 100个 未生效', '首格'),
  ];
  const page = { $$: async () => rows };
  const found = await findByExpectation(page, EXP);
  check('finds the matching row, not the first', found && found.row === rows[1], Boolean(found));
}
{
  const rows = [rowOf('别人的 ¥1.00 10个 未生效', '别人的')];
  const page = { $$: async () => rows };
  const found = await findByExpectation(page, EXP);
  check('missing expectation returns null (never first row)', found === null, found);
}

// ---- 4) 不可逆防护 ----
{
  const c = new AbortController();
  let threw = false;
  try { assertNotAborted(c.signal); } catch { threw = true; }
  check('assertNotAborted passes when not aborted', threw === false);
  c.abort();
  let aborted = false;
  try { assertNotAborted(c.signal); } catch (e) { aborted = e?.name === 'AbortError'; }
  check('assertNotAborted throws AbortError when aborted', aborted === true);
}
{
  let n = 0;
  const notify = createIrreversibleNotifier(() => { n++; });
  notify(); notify(); notify();
  check('irreversible notifier is idempotent', n === 1, n);
}
{
  check('expectation with null amount is invalid', isValidExpectation({ identity: 'a', amount: null, count: 1 }) === false);
  check('expectation with zero amount is invalid', isValidExpectation({ identity: 'a', amount: 0, count: 1 }) === false);
  check('expectation with empty identity is invalid', isValidExpectation({ identity: '', amount: 5, count: 1 }) === false);
  check('valid expectation accepted', isValidExpectation(EXP) === true);
}

// ---- 5) 预览只读：不点作废/投放 ----
function fakePanelPage({ rows = [], title = '10分钟' } = {}) {
  const clicks = [];
  const btn = { getAttribute: async () => null, click: async () => clicks.push('open-redpacket') };
  const tab = { click: async () => clicks.push('shop-tab') };
  return {
    clicks,
    isClosed: () => false,
    async waitForSelector(sel) {
      if (sel === RED_PACKET_SELECTORS.openButton) return btn;
      if (sel === RED_PACKET_SELECTORS.shopTab) return tab;
      if (sel === RED_PACKET_SELECTORS.inactiveRow) return rows[0] ?? null;
      return null;
    },
    async $$(sel) { return sel === 'tr.auxo-table-row' ? rows : []; },
    async $() { return null; },
  };
}
{
  const row = rowOf('首格 ¥5.88 100个 未生效', '首格');
  const page = fakePanelPage({ rows: [row] });
  const r = await previewRedPacket(page, { sleep: noSleep });
  check('preview ok', r.ok === true, r.error?.message);
  check('preview reads identity/amount/count', r.value.identity === '首格' && r.value.amount === 5.88 && r.value.count === 100, r.value);
  check('preview only opened panel and tab (no void/deploy)',
    page.clicks.join(',') === 'open-redpacket,shop-tab', page.clicks);
}
{
  // 金额读不到 → amount null（上层据此禁止确认）
  const row = rowOf('首格 未生效', '首格');
  const page = fakePanelPage({ rows: [row] });
  const r = await previewRedPacket(page, { sleep: noSleep });
  check('preview keeps amount null when unreadable', r.ok === true && r.value.amount === null, r.value);
}
{
  // 没有未生效行 → 明确失败，不编造
  const page = fakePanelPage({ rows: [] });
  const r = await previewRedPacket(page, { sleep: noSleep });
  check('preview fails when no inactive row', r.ok === false && /未生效/.test(r.error.message), r.error?.message);
}

// ---- 6) 投放：金额 null 直接拒绝，不碰页面 ----
{
  const page = fakePanelPage({ rows: [rowOf('首格 ¥5.88 100个 未生效', '首格')] });
  const r = await performSendRedPacket(page, {
    duration: '10分钟', expectation: { identity: '首格', amount: null, count: 100 }, sleep: noSleep,
  });
  check('send refuses null amount', r.ok === false && /金额必须为正数/.test(r.error.message), r.error?.message);
  check('refused send touches nothing', page.clicks.length === 0, page.clicks);
}
{
  const page = fakePanelPage({ rows: [] });
  const r = await performSendRedPacket(page, { duration: '', expectation: EXP, sleep: noSleep });
  check('send refuses empty duration', r.ok === false && /时长/.test(r.error.message), r.error?.message);
}

// ---- 7) 投放：找不到预览行 → 失败且绝不点投放 ----
function deployPage({ rows, onDeploy } = {}) {
  const page = fakePanelPage({ rows });
  const clicked = [];
  page.waitForSelector = async (sel) => {
    if (sel === RED_PACKET_SELECTORS.openButton) return { getAttribute: async () => null, click: async () => clicked.push('open') };
    if (sel === RED_PACKET_SELECTORS.shopTab) return { click: async () => clicked.push('tab') };
    return null;
  };
  page.clicked = clicked;
  return page;
}
{
  const page = deployPage({ rows: [rowOf('别人的 ¥1.00 10个 未生效', '别人的')] });
  const r = await performSendRedPacket(page, { duration: '10分钟', expectation: EXP, sleep: noSleep });
  check('send fails when preview row is gone', r.ok === false && /找不到预览时的那个未生效红包/.test(r.error.message), r.error?.message);
  check('no deploy click when row missing', page.clicked.join(',') === 'open,tab', page.clicked);
}
{
  // 作废流程：生效中行有作废按钮 → 点作废 → 点确认 → 立即上报不可逆
  let notified = 0;
  const voidBtn = { click: async () => { order.push('void'); } };
  const order = [];
  const activeRow = {
    textContent: async () => '旧红包 ¥1.00 10个 生效中',
    $: async (sel) => (sel.includes('作废') ? voidBtn : null),
    $$: async () => [],
  };
  const confirm = {
    textContent: async () => '作废',
    isDisabled: async () => false,
    click: async () => order.push('void-confirm'),
  };
  // 真实页面里确认按钮在 .auxo-modal-content 内：替身必须复刻这个结构，
  // 因为生产代码现在只在「可见且像红包作废」的模态里找按钮（不再全页回退）。
  const voidModal = {
    isVisible: async () => true,
    textContent: async () => '确认作废该红包？作废后不可恢复',
    $$: async (sel) => (sel === 'button' ? [confirm] : []),
  };
  const page = {
    clicked: order,
    isClosed: () => false,
    async waitForSelector(sel) {
      if (sel === RED_PACKET_SELECTORS.openButton) return { getAttribute: async () => null, click: async () => order.push('open') };
      if (sel === RED_PACKET_SELECTORS.shopTab) return { click: async () => order.push('tab') };
      return null;
    },
    async $$(sel) {
      if (sel === RED_PACKET_SELECTORS.activeRows) return [activeRow];
      if (sel === RED_PACKET_SELECTORS.modalContainer) return [voidModal];
      return [];
    },
    async $() { return null; },
  };
  const r = await performSendRedPacket(page, {
    duration: '10分钟', expectation: EXP, sleep: noSleep,
    onIrreversible: () => { notified++; order.push('notify'); },
  });
  check('voiding happened before deploy attempt', order.includes('void') && order.includes('void-confirm'), order);
  check('irreversible notified right after void confirm',
    order.indexOf('notify') > order.indexOf('void-confirm') && notified >= 1, { order, notified });
  check('send fails after voiding when target row is missing', r.ok === false, r.ok);
  check('voided count not claimed as success', r.ok === false);
}

// ---- 8) 取消信号：投放前中止则不点确定 ----
{
  const c = new AbortController();
  const order = [];
  const page = {
    isClosed: () => false,
    async waitForSelector(sel) {
      if (sel === RED_PACKET_SELECTORS.openButton) { c.abort(); return { getAttribute: async () => null, click: async () => order.push('open') }; }
      return null;
    },
    async $$() { return []; },
    async $() { return null; },
  };
  const r = await performSendRedPacket(page, { duration: '10分钟', expectation: EXP, signal: c.signal, sleep: noSleep });
  check('aborted before irreversible clicks fails with cancel', r.ok === false && /取消/.test(r.error.message), r.error?.message);
  check('aborted run never opened panel', order.length === 0, order);
}

// ---- 9) 生产函数直测：完整投放成功路径，不可逆必须在"确定"点击处上报 ----
// 说明：这里的 onIrreversible 只记录调用，不由替身主动"补发"——上报必须来自生产代码。
function fullDeployPage({ onConfirm, onDeploy, activeRows = [], activeRowsAfterConfirm, confirmStaysOpen = false } = {}) {
  const order = [];
  let confirmed = false;
  const activeRow = (text) => ({
    textContent: async () => text,
    $: async () => null,
    // 首格 = 身份：真实表格里 td[0] 就是红包名，键要靠它
    $$: async (sel) => (sel === 'td' ? [{ textContent: async () => String(text).split(' ')[0] }] : []),
  });
  const targetRow = {
    textContent: async () => '首格 ¥5.88 100个 未生效',
    $$: async (sel) => (sel === 'td' ? [{ textContent: async () => '首格' }] : []),
    $: async (sel) => {
      if (sel.includes('投放')) return { click: async () => { order.push('deploy'); onDeploy?.(); } };
      return null;
    },
  };
  const page = {
    order,
    isClosed: () => false,
    async waitForSelector(sel) {
      if (sel === RED_PACKET_SELECTORS.openButton) return { getAttribute: async () => null, click: async () => order.push('open') };
      if (sel === RED_PACKET_SELECTORS.shopTab) return { click: async () => order.push('tab') };
      if (sel === RED_PACKET_SELECTORS.voidConfirm) return null;
      if (sel === RED_PACKET_SELECTORS.durationDropdown) return { click: async () => order.push('dropdown') };
      if (sel === RED_PACKET_SELECTORS.durationOption('10分钟')) return { click: async () => order.push('option') };
      return null;
    },
    async $$(sel) {
      // 投放设置弹窗：确认前一直在；confirmStaysOpen=true 时确认后仍留着（模拟「弹窗没关」）
      if (sel === RED_PACKET_SELECTORS.modalContainer) {
        if (confirmed && !confirmStaysOpen) return [];
        return [{
          isVisible: async () => true,
          textContent: async () => '店铺红包 投放设置 限时领取',
          $$: async (s) => (s === 'button' ? [{
            textContent: async () => '确定',
            isDisabled: async () => false,
            click: async () => { order.push('confirm'); confirmed = true; onConfirm?.(); },
          }] : []),
        }];
      }
      if (sel === RED_PACKET_SELECTORS.activeRows) {
        const list = confirmed && activeRowsAfterConfirm ? activeRowsAfterConfirm : activeRows;
        return list.map(activeRow);
      }
      if (sel === 'tr.auxo-table-row') return [targetRow];
      return [];
    },
    async $(sel) {
      // 回读确认弹窗是否真关掉：confirmStaysOpen=true 时模拟「弹窗没关」的假成功陷阱
      if (sel === RED_PACKET_SELECTORS.confirmButton) return confirmStaysOpen && confirmed ? { } : null;
      return null;
    },
  };
  return page;
}
{
  let notified = 0;
  const notifyOrder = [];
  // 投放成功不再只看「点完确定」，必须回读到「相对基线新增的生效中行」。
  // 这里让替身在点确定后真实多出一条生效中行——这是回归必须提供的证据，不是生产代码补发。
  const page = fullDeployPage({
    onConfirm: () => { /* 点击本身不补发任何信号 */ },
    // 首格必须是预览的同一身份（expectation.identity='首格'）：投放生效后该行仍带同一首格，
    // 这正是「本次投放 = 预览那一行变成生效中」的判据。
    activeRowsAfterConfirm: ['首格 ¥5.88 100个 生效中'],
  });
  const r = await performSendRedPacket(page, {
    duration: '10分钟', expectation: EXP, sleep: noSleep,
    onIrreversible: () => { notified += 1; notifyOrder.push(page.order.length); },
  });
  check('happy path succeeds', r.ok === true, r.error?.message);
  check('happy path clicked through to confirm', page.order.join(',') === 'open,tab,deploy,dropdown,option,confirm', page.order);
  check('irreversible reported exactly once on success', notified === 1, notified);
  check('irreversible reported at confirm (no later than click)', notifyOrder[0] === page.order.indexOf('confirm') + 1, { notifyOrder, order: page.order });
  check('success result names the commit point', r.value?.irreversible === '投放确定', r.value);
}
{
  // 无「生效中」红包 + 投放成功：也要上报（这正是独立探针发现的反例）
  let notified = 0;
  const page = fullDeployPage({ activeRowsAfterConfirm: ['首格 ¥5.88 100个 生效中'] });
  const r = await performSendRedPacket(page, { duration: '10分钟', expectation: EXP, sleep: noSleep, onIrreversible: () => { notified += 1; } });
  check('no-active-void still reports irreversible after deploy confirm', r.ok === true && notified === 1, { ok: r.ok, notified });
}

// ---- 10) 生产函数直测：点确定后立即取消，不得说"已取消"，必须报不可逆需核查 ----
{
  const controller = new AbortController();
  const sleepFollowing = async (ms, signal) => {
    if (signal?.aborted) {
      return { ok: false, error: Object.assign(new Error('已取消'), { name: 'AbortError' }) };
    }
    return { ok: true };
  };
  let notified = 0;
  const page = fullDeployPage({ onConfirm: () => { controller.abort(); } });
  const r = await performSendRedPacket(page, {
    duration: '10分钟', expectation: EXP, signal: controller.signal, sleep: sleepFollowing,
    onIrreversible: () => { notified += 1; },
  });
  check('abort right after confirm still reports failure', r.ok === false);
  check('abort right after confirm reported irreversible before abort', notified === 1, notified);
  check('abort after confirm is NOT described as plain cancel', !/^已取消$/.test(r.error.message || ''), r.error?.message);
  check('abort after confirm says irreversible + manual check', /不可逆/.test(r.error.message || '') && /人工核查/.test(r.error.message || ''), r.error?.message);
  check('abort after confirm names the commit point', /投放确定/.test(r.error.message || ''), r.error?.message);
}
{
  // 对照：确定之前取消（停在投放前）仍应报"已取消"，且不误报不可逆
  const controller = new AbortController();
  let notified = 0;
  const page = {
    isClosed: () => false,
    async waitForSelector(sel) {
      if (sel === RED_PACKET_SELECTORS.openButton) { controller.abort(); return { getAttribute: async () => null, click: async () => {} }; }
      return null;
    },
    async $$() { return []; },
    async $() { return null; },
  };
  const r = await performSendRedPacket(page, { duration: '10分钟', expectation: EXP, signal: controller.signal, sleep: noSleep, onIrreversible: () => { notified += 1; } });
  check('abort before any irreversible click stays a plain cancel', r.ok === false && notified === 0, { ok: r.ok, notified, msg: r.error?.message });
}

console.log('SUMMARY', pass, 'passed,', fail, 'failed');
process.exit(fail === 0 ? 0 : 1);
