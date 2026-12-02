import {
  matchObstacle, createObstacleGuard, forgetObstacleGuard,
  OBSTACLE_SELECTORS, DEFAULT_OBSTACLE_KEYWORDS, RECENT_DISMISS_COOLDOWN_MS,
} from '../miniapp/node/lib/obstacle.mjs';

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
};

// ---- 1) 纯判定：AND 两步 + 整串相等 + 危险优先 ----
{
  const r = matchObstacle('讲解录制及分发', '', ['确定']);
  check('target modal with safe button is clickable', r.isTarget === true && r.button === '确定', r);
}
{
  const r = matchObstacle('提示', '开启讲解录制后可分发到多个账号', ['我知道了']);
  check('body keyword also identifies target', r.isTarget === true && r.button === '我知道了', r);
}
{
  const r = matchObstacle('发红包', '请选择要投放的店铺红包', ['确定']);
  check('unrelated modal is never target', r.isTarget === false && r.button === null, r);
}
{
  const r = matchObstacle('讲解录制提示', '', ['取消', '关闭']);
  check('danger buttons are never returned', r.isTarget === true && r.button === null, r);
}
{
  // I86：includes 会把「不确定」判成「确定」——这是拒绝语义，绝不能点
  const r = matchObstacle('讲解录制提示', '', ['不确定']);
  check('「不确定」is not treated as confirm', r.button === null, r);
}
{
  // 「确定删除」包含「确定」，但它是破坏性操作
  const r = matchObstacle('讲解录制提示', '', ['确定删除']);
  check('「确定删除」is not treated as confirm', r.button === null, r);
}
{
  // 白名单与黑名单同时命中：黑名单优先
  const r = matchObstacle('讲解录制提示', '', ['取消', '确定']);
  check('danger-first then pick safe button', r.button === '确定', r);
}
{
  const r = matchObstacle('', '', []);
  check('empty modal is not target', r.isTarget === false && r.button === null, r);
}
{
  check('recording guide selectors match desktop', OBSTACLE_SELECTORS.RECORDING_GUIDE.container === 'div.auxo-modal-content'
    && OBSTACLE_SELECTORS.RECORDING_GUIDE.text === 'div.auxo-modal-title, div.auxo-modal-body'
    && OBSTACLE_SELECTORS.RECORDING_GUIDE.titleIncludes.includes('讲解录制'));
  check('default confirm texts are 确定/我知道了',
    DEFAULT_OBSTACLE_KEYWORDS.confirmTexts.join(',') === '确定,我知道了', DEFAULT_OBSTACLE_KEYWORDS.confirmTexts);
}

// ---- 2) 守卫：命中即点一次，随后冷却内不再点 ----
function el(text, { visible = true } = {}) {
  return {
    textContent: async () => text,
    isVisible: async () => visible,
    $(sel) { return containerOf(this, sel); },
    $$(sel) { return listOf(this, sel); },
    dispatchEvent: async (ev) => { (this.clicks ||= []).push(ev); },
  };
}
// 极简假页面：按选择器返回预置节点
function makePage(nodes) {
  const page = {
    _closed: false,
    clicks: [],
    isClosed() { return page._closed; },
    async $(sel) { return nodes[sel] ?? null; },
    async $$(sel) { return nodes[sel] ?? []; },
  };
  return page;
}
function listOf() { return []; }
function containerOf() { return null; }

function buildModalPage({ title = '讲解录制及分发', buttons = ['确定'], visible = true, key = 'recording-guide' } = {}) {
  const btnHandles = buttons.map((t) => ({
    text: t,
    textContent: async () => t,
    isVisible: async () => visible,
    dispatchEvent: async () => { clicks.push(t); },
  }));
  const clicks = [];
  const titleNode = { textContent: async () => title };
  const container = {
    async $$(sel) { return sel === OBSTACLE_SELECTORS.RECORDING_GUIDE.text ? [titleNode] : []; },
    async $(sel) {
      const idx = OBSTACLE_SELECTORS.RECORDING_GUIDE.confirm.indexOf(sel);
      if (idx === -1) return null;
      return btnHandles[idx] ?? null;
    },
  };
  const page = {
    clicks,
    isClosed: () => false,
    async $$(sel) { return sel === OBSTACLE_SELECTORS.RECORDING_GUIDE.container ? [container] : []; },
    async $(sel) { return null; },
  };
  return { page, clicks };
}

{
  const { page, clicks } = buildModalPage();
  const guard = createObstacleGuard(page, [OBSTACLE_SELECTORS.RECORDING_GUIDE], { logger: { debug() {}, info() {}, warn() {} } });
  const r1 = await guard.dismiss(page);
  check('target modal dismissed once', r1 === 'dismissed' && clicks.join(',') === '确定', { r1, clicks });
  const r2 = await guard.dismiss(page);
  check('same modal not clicked twice within cooldown', r2 === 'none' && clicks.length === 1, { r2, clicks });
  const r3 = await guard.forceDismiss(page);
  check('forceDismiss shares cooldown with polling', r3 === 'none' && clicks.length === 1, { r3, clicks });
  guard.reset();
  const r4 = await guard.dismiss(page);
  check('after reset it may dismiss again', r4 === 'dismissed' && clicks.length === 2, { r4, clicks });
  guard.stop();
  forgetObstacleGuard(page);
}

// 非目标模态：绝不点
{
  const { page, clicks } = buildModalPage({ title: '直播总结', buttons: ['确定'] });
  const guard = createObstacleGuard(page, [OBSTACLE_SELECTORS.RECORDING_GUIDE], { logger: { debug() {}, info() {}, warn() {} } });
  const r = await guard.dismiss(page);
  check('non-target modal never clicked', r === 'none' && clicks.length === 0, { r, clicks });
  guard.stop(); forgetObstacleGuard(page);
}

// 目标模态但只有危险按钮：绝不点
{
  const { page, clicks } = buildModalPage({ buttons: ['取消', '去开启'] });
  const guard = createObstacleGuard(page, [OBSTACLE_SELECTORS.RECORDING_GUIDE], { logger: { debug() {}, info() {}, warn() {} } });
  const r = await guard.dismiss(page);
  check('target modal with only danger buttons is not clicked', r === 'none' && clicks.length === 0, { r, clicks });
  guard.stop(); forgetObstacleGuard(page);
}

// 按钮不可见：不点
{
  const { page, clicks } = buildModalPage({ visible: false });
  const guard = createObstacleGuard(page, [OBSTACLE_SELECTORS.RECORDING_GUIDE], { logger: { debug() {}, info() {}, warn() {} } });
  const r = await guard.dismiss(page);
  check('invisible confirm button is skipped', r === 'none' && clicks.length === 0, { r, clicks });
  guard.stop(); forgetObstacleGuard(page);
}

// 容器为空：立即返回 none，不等待
{
  const page = { isClosed: () => false, async $$() { return []; }, async $() { return null; } };
  const guard = createObstacleGuard(page, [OBSTACLE_SELECTORS.RECORDING_GUIDE], { logger: { debug() {}, info() {}, warn() {} } });
  const t0 = Date.now();
  const r = await guard.dismiss(page);
  check('no container returns none quickly', r === 'none' && Date.now() - t0 < 500, Date.now() - t0);
  guard.stop(); forgetObstacleGuard(page);
}

// 页面已关闭：不点
{
  const { page, clicks } = buildModalPage();
  page.isClosed = () => true;
  const guard = createObstacleGuard(page, [OBSTACLE_SELECTORS.RECORDING_GUIDE], { logger: { debug() {}, info() {}, warn() {} } });
  const r = await guard.dismiss(page);
  check('closed page is never clicked', r === 'none' && clicks.length === 0, { r, clicks });
  guard.stop(); forgetObstacleGuard(page);
}

// 单飞：一轮挂起期间新调用直接 none
{
  let release;
  const hanging = new Promise((res) => { release = res; });
  const page = {
    isClosed: () => false,
    async $$() { await hanging; return []; },
    async $() { return null; },
  };
  const guard = createObstacleGuard(page, [OBSTACLE_SELECTORS.RECORDING_GUIDE], {
    roundTimeoutMs: 50, logger: { debug() {}, info() {}, warn() {} },
  });
  const first = guard.dismiss(page);
  const second = await guard.dismiss(page);
  check('single-flight blocks concurrent round', second === 'none', second);
  release();
  const firstResult = await first;
  check('timed out round returns none', firstResult === 'none', firstResult);
  guard.stop(); forgetObstacleGuard(page);
}

// 同一页面复用同一 guard；轮询重复启动不叠加
{
  const { page } = buildModalPage({ title: '无关弹窗' });
  const guard = createObstacleGuard(page, [OBSTACLE_SELECTORS.RECORDING_GUIDE], { logger: { debug() {}, info() {}, warn() {} } });
  const again = createObstacleGuard(page, [OBSTACLE_SELECTORS.RECORDING_GUIDE]);
  check('same page reuses same guard', again === guard);
  check('guard is not polling before start', guard.isPolling() === false);
  guard.startPolling(() => page);
  guard.startPolling(() => page);
  check('startPolling starts polling exactly once', guard.isPolling() === true);
  guard.stop(); guard.stop();
  check('stop really stops polling', guard.isPolling() === false);
  forgetObstacleGuard(page);
  check('cooldown constant matches desktop', RECENT_DISMISS_COOLDOWN_MS === 5000, RECENT_DISMISS_COOLDOWN_MS);
}

console.log('SUMMARY', pass, 'passed,', fail, 'failed');
process.exit(fail === 0 ? 0 : 1);
