// Phase 1 回归：账号标识回填（P0-01）。
// 两件事必须同时成立：
//   1) 页面重开后活动账号从服务端回填，业务请求只作用于它（不再回退到 default）；
//   2) 账号输入框变成只读展示，切换账号走明确的按钮。
// 用最小 DOM 替身真实执行 app.js（不是只 grep 字符串），再核对回填规则本身。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { clientSource } from './_client-source.mjs'; // 取法：前端已拆片，改从拼接源读取，断言不变
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JS = path.resolve(HERE, '../miniapp/client/app.js');
const HTML = path.resolve(HERE, '../miniapp/client/index.html');
const source = clientSource(); // 取法变更：原为 readFileSync(app.js)，现按 server 顺序拼接分片
const html = fs.readFileSync(HTML, 'utf8');

let pass = 0;
const fails = [];
const check = (name, cond, detail) => {
  if (cond) { pass++; return; }
  fails.push(name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
};

// ---- 最小 DOM 替身：只要能让 app.js 正常加载并注册处理器 ----
function makeEl(id) {
  const el = {
    id, value: id === 'auth-account-input' ? 'default' : '', checked: false, textContent: '', innerHTML: '',
    hidden: false, disabled: false, title: '', scrollTop: 0, scrollHeight: 0, children: [], options: [], dataset: {}, style: {},
    onclick: null,
    setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
    addEventListener() {}, removeEventListener() {},
    appendChild(c) { el.children.push(c); if (c && c.tagName === 'option') el.options.push(c); return c; },
    removeChild(c) { const i = el.children.indexOf(c); if (i >= 0) el.children.splice(i, 1); return c; },
    querySelector() { return null; }, querySelectorAll() { return []; },
    closest() { return null; }, focus() {}, remove() {},
    get firstChild() { return el.children[0] || null; },
  };
  return el;
}
const els = new Map();
const getEl = (id) => { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); };
const sandbox = {
  console,
  setTimeout, clearTimeout, setInterval, clearInterval,
  Date, JSON, Math, Number, String, Array, Object, Promise, RegExp, Error, Boolean,
  document: {
    getElementById: getEl,
    querySelectorAll: () => [],
    querySelector: () => null,
    createElement: (tag) => { const e = makeEl(tag); e.tagName = tag; return e; },
    createTextNode: (t) => ({ textContent: String(t) }),
    addEventListener() {},
  },
  localStorage: { getItem() { return null; }, setItem() {} },
  fetch: async () => ({ ok: true, status: 200, text: async () => '{"ok":true,"data":null}' }),
  EventSource: class { constructor() {} close() {} addEventListener() {} },
  confirm: () => false,
  scrollTo() {},
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

let loaded = true;
let loadError = null;
try { vm.runInContext(source, sandbox, { filename: 'app.js' }); }
catch (e) { loaded = false; loadError = String(e && e.message); }

check('1. app.js 能在最小 DOM 上加载（没有加载期崩溃）', loaded, loadError);
check('2. 暴露活动账号回填规则', typeof sandbox.resolveActiveAccount === 'function', typeof sandbox.resolveActiveAccount);

if (typeof sandbox.resolveActiveAccount === 'function') {
  const resolve = sandbox.resolveActiveAccount;
  check('3.1 服务端确认的账号优先', resolve({ active: { identity: 'talent', accountId: 'shop2' } }, 'default') === 'shop2', resolve({ active: { identity: 'talent', accountId: 'shop2' } }, 'default'));
  check('3.2 账号是数字也按字符串处理', resolve({ active: { identity: 'talent', accountId: 42 } }, null) === '42');
  check('3.3 只确认身份时保留用户填的目标', resolve({ active: { identity: 'talent', accountId: null } }, 'default') === 'default');
  check('3.4 什么都没有时清空（不沿用上一次账号）', resolve({ active: { identity: null, accountId: null } }, 'shop2') === null);
  check('3.5 快照缺失时清空', resolve(null, 'shop2') === null);
}

// ---- 接线与标记：回填必须真的被 applyState 使用，账号框必须只读 ----
check('4.1 applyState 用回填规则写入活动账号', /resolveActiveAccount\(snap, activeAccountId\)/.test(source));
check('4.2 业务请求用活动账号（不回退输入框默认值）', /const accountId = \(\) => activeAccountId \|\| targetAccountId\(\);/.test(source));
check('4.3 授权/连接用目标账号', /const target = targetAccountId\(\)/.test(source));
check('5.1 活动账号输入框只读', /id="auth-account"[^>]*readonly/.test(html));
check('5.2 提供目标账号输入框', /id="auth-account-input"/.test(html));
check('5.3 提供明确的「切换账号」按钮', /id="btn-account-switch"[^>]*>切换账号</.test(html));
check('5.4 有「当前活动账号」可见提示', /id="auth-account-hint"/.test(html));
check('5.5 app.js 处理切换账号按钮', /\$\('btn-account-switch'\)\.onclick/.test(source));

// ---- 6/7. 配置回填：真实执行 fillFormsFromState（服务端快照 → 表单）----
if (typeof sandbox.fillFormsFromState === 'function') {
  const fill = sandbox.fillFormsFromState;
  const el = (id) => getEl(id);
  const snapA = {
    active: { identity: 'talent', accountId: 'shop1' },
    configs: {
      'talent::shop1': {
        popup: { loopMode: 'random', displayMs: 8000, gapMs: 0, goodsItems: [{ id: 3, name: '商品C' }] },
        comment: {
          messages: [{ content: '第一条' }, { content: '第二条', pinTop: true }],
          random: true, extraSpaces: true, scheduler: { interval: 9000 },
        },
      },
    },
    ai: {
      autoSend: true, perMinute: 9, prompt: '自定义提示词',
      triggerKeywords: ['多少钱', '价格'], excludeKeywords: ['广告'],
      model: { providerId: 'provider-x', modelId: 'model-y' },
      stats: {}, pending: [],
    },
  };
  fill(snapA);
  check('6.1 讲解时长回填', Number(el('popup-display').value) === 8000, el('popup-display').value);
  check('6.2 空档 0 也能回填（不被 || 兜成默认值）', Number(el('popup-gap').value) === 0, el('popup-gap').value);
  check('6.3 轮播模式回填', el('popup-mode').value === 'random', el('popup-mode').value);
  check('6.4 话术回填并保留置顶前缀', el('comment-messages').value === '第一条\n置顶 第二条', JSON.stringify(el('comment-messages').value));
  check('6.5 随机顺序/随机空格回填', el('comment-random').checked === true && el('comment-spaces').checked === true);
  check('6.6 发言间隔回填', Number(el('comment-interval').value) === 9000, el('comment-interval').value);
  check('6.7 AI 自动发送回填', el('ai-auto').checked === true);
  check('6.8 每分钟上限回填', Number(el('ai-rate').value) === 9, el('ai-rate').value);
  check('6.9 提示词回填', el('ai-prompt').value === '自定义提示词', el('ai-prompt').value);
  check('6.10 关键词回填', el('ai-trigger').value === '多少钱,价格' && el('ai-exclude').value === '广告', { t: el('ai-trigger').value, e: el('ai-exclude').value });
  check('6.11 已保存模型用稳定键回填（不依赖下标）', el('ai-model').value === 'provider-x::model-y', el('ai-model').value);
  check('6.12 已保存模型自动补进选项（重开页面没点过读取模型也不丢）',
    el('ai-model').options.some((o) => o.value === 'provider-x::model-y'), el('ai-model').options.map((o) => o.value));

  // 用户开始编辑后，SSE 回填不得覆盖
  el('popup-display').value = 1234;
  sandbox.markFormDirty('popup');
  el('comment-interval').value = 4321;
  sandbox.markFormDirty('comment');
  fill({
    active: { identity: 'talent', accountId: 'shop1' },
    configs: { 'talent::shop1': { popup: { displayMs: 3000 }, comment: { messages: [{ content: '服务端旧值' }], scheduler: { interval: 5000 } } } },
    ai: { autoSend: false, perMinute: 6, prompt: '', triggerKeywords: [], excludeKeywords: [], stats: {}, pending: [] },
  });
  check('7.1 讲解表单编辑中不被覆盖', Number(el('popup-display').value) === 1234, el('popup-display').value);
  check('7.2 发言表单编辑中不被覆盖', el('comment-messages').value === '第一条\n置顶 第二条' && Number(el('comment-interval').value) === 4321, el('comment-messages').value);
  check('7.3 未编辑的 AI 表单照常更新为服务端值', el('ai-auto').checked === false && Number(el('ai-rate').value) === 6, { auto: el('ai-auto').checked, rate: el('ai-rate').value });
} else {
  check('6.0 暴露 fillFormsFromState', false, typeof sandbox.fillFormsFromState);
}

console.log('SUMMARY', pass, 'passed,', fails.length, 'failed');
for (const f of fails) console.log('  FAIL', f);
process.exit(fails.length ? 1 : 0);
