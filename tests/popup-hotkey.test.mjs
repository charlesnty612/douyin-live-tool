// 页内讲解热键回归：用最小 DOM 替身真实执行拼接后的客户端源码，
// 对 Ctrl+Alt+J 的触发/焦点守卫/防抖/提示/修饰键匹配做具体断言（不靠宽松正则）。
import path from 'node:path';
import vm from 'node:vm';
import { clientSource } from './_client-source.mjs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const source = clientSource();

let pass = 0;
const fails = [];
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fails.push(name + (extra === undefined ? '' : ' :: ' + JSON.stringify(extra))); console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
};
const tick = () => new Promise((r) => setTimeout(r, 10));

function makeHarness(opts = {}) {
  const fetchCalls = [];
  let keydownHandler = null;
  const els = new Map();
  const makeEl = (id, tag) => ({
    id, tagName: tag || 'DIV', value: '', checked: false, textContent: '', innerHTML: '',
    hidden: false, disabled: false, title: '', scrollTop: 0, scrollHeight: 0,
    children: [], options: [], dataset: {}, style: {}, onclick: null,
    setAttribute(k, v) { (this.__attrs ||= {})[k] = v; },
    removeAttribute(k) { if (this.__attrs) delete this.__attrs[k]; },
    getAttribute(k) { return (this.__attrs || {})[k] ?? null; },
    addEventListener(type, fn) { (this.__listeners ||= {})[type] = fn; },
    removeEventListener() {},
    appendChild(c) { this.children.push(c); if (c && c.tagName === 'OPTION') this.options.push(c); return c; },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); return c; },
    querySelector() { return null; }, querySelectorAll() { return []; },
    closest() { return null; }, focus() {}, remove() {},
    get firstChild() { return this.children[0] || null; },
  });
  const INPUT_IDS = new Set(['popup-jump', 'popup-display', 'popup-gap', 'goods-filter', 'shelf-filter', 'comment-interval', 'auth-account-input']);
  const SELECT_IDS = new Set(['popup-mode', 'ai-model', 'live-reply-source']);
  const getEl = (id) => {
    if (!els.has(id)) els.set(id, makeEl(id, INPUT_IDS.has(id) ? 'INPUT' : SELECT_IDS.has(id) ? 'SELECT' : 'DIV'));
    return els.get(id);
  };

  const tabButtons = ['auth', 'popup', 'comment', 'shelf', 'ai', 'redpacket', 'live'].map((t) => {
    const b = makeEl('tab-' + t, 'BUTTON');
    b.dataset.tab = t;
    b.querySelector = (sel) => (sel === '.side-item-name' ? { textContent: t } : null);
    return b;
  });
  const panels = ['auth', 'popup', 'comment', 'shelf', 'ai', 'redpacket', 'live'].map((p) => {
    const el = makeEl('panel-' + p, 'SECTION');
    el.dataset.panel = p;
    el.hidden = p !== 'auth';
    els.set('panel-' + p, el);
    return el;
  });
  const navEl = makeEl('side-nav', 'NAV');
  const document = {
    getElementById: getEl,
    querySelectorAll: (sel) => (sel === '[data-tab]' ? tabButtons : sel === '[data-panel]' ? panels : []),
    querySelector: (sel) => (sel === '.side-nav' ? navEl : null),
    createElement: (tag) => makeEl(tag, String(tag).toUpperCase()),
    createTextNode: (t) => ({ textContent: String(t) }),
    addEventListener: (type, fn) => { if (type === 'keydown') keydownHandler = fn; },
    activeElement: null,
    body: makeEl('body', 'BODY'),
    documentElement: makeEl('html', 'HTML'),
    visibilityState: 'visible',
  };

  const jumpResponse = opts.jumpResponse || { ok: true, data: { position: 2, total: 3, name: '商品B', goodsId: '202' } };
  const responseFor = (url) => {
    if (url === '/api/state') return { ok: true, data: { active: { identity: 'talent', accountId: 'shop1' }, runtime: { connected: true, tasks: {} }, configs: {} } };
    if (url === '/api/popup/jump') return jumpResponse;
    return { ok: true, data: null };
  };
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, JSON, Math, Number, String, Array, Object, Promise, RegExp, Error, Boolean, Infinity,
    document,
    localStorage: { getItem() { return null; }, setItem() {} },
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      const data = opts.jumpHttpOk === false && url === '/api/popup/jump'
        ? { ok: false, status: 200, body: jumpResponse }
        : { ok: true, status: 200, body: responseFor(url) };
      return { ok: data.ok, status: data.status, text: async () => JSON.stringify(data.body) };
    },
    EventSource: class { constructor() {} close() {} addEventListener() {} },
    confirm: () => false,
    scrollTo() {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'app.js' });

  const keydown = (overrides = {}) => {
    const ev = {
      code: 'KeyJ', ctrlKey: true, altKey: true, shiftKey: false, metaKey: false, repeat: false,
      prevented: false,
      preventDefault() { this.prevented = true; },
      ...overrides,
    };
    if (keydownHandler) keydownHandler(ev);
    return ev;
  };
  const jumpCalls = () => fetchCalls.filter((c) => c.url === '/api/popup/jump');
  return { sandbox, document, getEl, keydown, jumpCalls, fetchCalls, hasHandler: () => typeof keydownHandler === 'function' };
}

// ---- 0) 热键层确实注册到 document，且面板上有可发现提示 ----
{
  const h = makeHarness();
  check('0.1 注册了 document keydown 处理器', h.hasHandler() === true);
  check('0.2 点名按钮 title 写明键位', /Ctrl\+Alt\+J/.test(h.getEl('btn-popup-jump').title), h.getEl('btn-popup-jump').title);
  check('0.3 开始按钮 title 写明键位', /Ctrl\+Alt\+J/.test(h.getEl('btn-popup-start').title), h.getEl('btn-popup-start').title);
}

// ---- 1) 正常触发：Ctrl+Alt+J 走与「立即点名」相同的 API，并写入既有状态通道 ----
{
  const h = makeHarness();
  await tick(); // 等第一帧 /api/state 回填活动身份
  h.getEl('popup-jump').value = '2';
  h.document.activeElement = null;
  const ev = h.keydown();
  await tick();
  check('1.1 正常触发调用点名 API 一次', h.jumpCalls().length === 1, { n: h.jumpCalls().length });
  const body = JSON.parse(h.jumpCalls()[0]?.init?.body || '{}');
  check('1.2 点名序号取自输入框（真值 2，不是默认 1）', body.position === 2, body);
  check('1.3 请求带活动身份与账号', body.identity === 'talent' && body.accountId === 'shop1', body);
  check('1.4 成功写入既有状态文案', /已点名第 2\/3 个：商品B/.test(h.getEl('popup-status').textContent), h.getEl('popup-status').textContent);
  check('1.5 组合键阻止浏览器默认行为', ev.prevented === true);
}

// ---- 2) 焦点守卫：输入框/下拉/可编辑区获焦时不触发 ----
{
  const h = makeHarness();
  await tick();
  const fireGuarded = async (name, makeEl) => {
    const fresh = makeHarness();
    await tick();
    fresh.document.activeElement = makeEl(fresh);
    fresh.keydown();
    check(name, fresh.jumpCalls().length === 0, { n: fresh.jumpCalls().length });
  };
  await fireGuarded('2.1 点名序号输入框获焦不触发', (x) => x.getEl('popup-jump'));
  await fireGuarded('2.2 讲解时长输入框获焦不触发', (x) => x.getEl('popup-display'));
  await fireGuarded('2.3 空档输入框获焦不触发', (x) => x.getEl('popup-gap'));
  await fireGuarded('2.4 筛选框获焦不触发', (x) => x.getEl('goods-filter'));
  await fireGuarded('2.5 下拉框获焦不触发', (x) => x.getEl('popup-mode'));
  await fireGuarded('2.6 文本域获焦不触发', () => ({ tagName: 'TEXTAREA', isContentEditable: false, closest: () => null }));
  await fireGuarded('2.7 contenteditable 获焦不触发', () => {
    const ce = { tagName: 'DIV', isContentEditable: true, closest: (sel) => (sel.includes('contenteditable') ? ce : null) };
    return ce;
  });
}

// ---- 3) 防抖：同一动作 1000ms 内只触发一次（trailing:false） ----
{
  const h = makeHarness();
  await tick();
  h.document.activeElement = null;
  h.keydown();
  h.keydown();
  h.keydown();
  check('3.1 窗口内三次按键只触发一次', h.jumpCalls().length === 1, { n: h.jumpCalls().length });
  await new Promise((r) => setTimeout(r, 1100));
  h.keydown();
  check('3.2 超出 1000ms 后可再次触发', h.jumpCalls().length === 2, { n: h.jumpCalls().length });
}

// ---- 4) 面板未打开 / 任务未运行：复用既有文案与提示通道，不静默失败 ----
{
  const h = makeHarness();
  await tick();
  h.getEl('panel-popup').hidden = true;
  h.document.activeElement = null;
  h.keydown();
  await tick();
  check('4.1 面板未打开时切回弹窗面板（提示落在可见处）', h.getEl('panel-popup').hidden === false, { hidden: h.getEl('panel-popup').hidden });
  check('4.2 面板未打开时仍发起点名，由服务端给出既有错误', h.jumpCalls().length === 1, { n: h.jumpCalls().length });
}
{
  const h = makeHarness({
    jumpResponse: { ok: false, error: '弹窗任务未运行，请先点「开始讲解」' },
    jumpHttpOk: false,
  });
  await tick();
  h.document.activeElement = null;
  h.keydown();
  await tick();
  check('4.3 任务未运行时复用服务端既有错误文案', h.getEl('popup-error').textContent === '弹窗任务未运行，请先点「开始讲解」', h.getEl('popup-error').textContent);
  check('4.4 错误节点可见（不是静默失败）', h.getEl('popup-error').hidden === false);
  check('4.5 状态通道沿用既有「点名未执行」', h.getEl('popup-status').textContent === '点名未执行', h.getEl('popup-status').textContent);
}

// ---- 5) 修饰键/键位不匹配时不触发，且不吞掉默认行为 ----
{
  const h = makeHarness();
  await tick();
  h.document.activeElement = null;
  const cases = [
    ['5.1 只按 Ctrl 不按 Alt', { altKey: false }],
    ['5.2 只按 Alt 不按 Ctrl', { ctrlKey: false, altKey: true }],
    ['5.3 多按 Shift', { shiftKey: true }],
    ['5.4 多按 Meta', { metaKey: true }],
    ['5.5 浏览器保留键 KeyR', { code: 'KeyR' }],
    ['5.6 长按重复事件', { repeat: true }],
  ];
  for (const [name, over] of cases) {
    const ev = h.keydown(over);
    check(name + ' 不触发点名', h.jumpCalls().length === 0, { n: h.jumpCalls().length });
    check(name + ' 不拦截默认行为', ev.prevented === false);
  }
}

console.log('SUMMARY ' + pass + ' passed, ' + fails.length + ' failed');
for (const f of fails) console.log('  FAIL ' + f);
process.exit(fails.length ? 1 : 0);
