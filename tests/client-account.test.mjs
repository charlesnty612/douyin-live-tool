// Phase 1 回归：账号标识回填（P0-01）。
// 两件事必须同时成立：
//   1) 页面重开后活动账号从服务端回填，业务请求只作用于它（不再回退到 default）；
//   2) 账号输入框变成只读展示，切换账号走明确的按钮。
// 用最小 DOM 替身真实执行 app.js（不是只 grep 字符串），再核对回填规则本身。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JS = path.resolve(HERE, '../miniapp/client/app.js');
const HTML = path.resolve(HERE, '../miniapp/client/index.html');
const source = fs.readFileSync(JS, 'utf8');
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
    hidden: false, disabled: false, title: '', scrollTop: 0, scrollHeight: 0, children: [], dataset: {}, style: {},
    onclick: null,
    setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
    addEventListener() {}, removeEventListener() {},
    appendChild(c) { el.children.push(c); return c; },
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
    createElement: (tag) => makeEl(tag),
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

console.log('SUMMARY', pass, 'passed,', fails.length, 'failed');
for (const f of fails) console.log('  FAIL', f);
process.exit(fails.length ? 1 : 0);
