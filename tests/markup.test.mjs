// 静态契约：客户端 HTML 的结构与属性必须是可渲染的真实属性。
// 背景：client/index.html 曾有 6 处 input/textarea 的属性名被一个无关取值顶替，
// 浏览器会当未知属性忽略，页面照常显示——所以只靠肉眼点页面发现不了。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clientSource } from './_client-source.mjs'; // 取法：前端已拆片，改从拼接源读取，断言不变

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HTML = path.resolve(HERE, '../miniapp/client/index.html');
const JS = path.resolve(HERE, '../miniapp/client/app.js');
const html = fs.readFileSync(HTML, 'utf8');
const js = clientSource(); // 取法变更：原为 readFileSync(app.js)，现按 server 顺序拼接分片

let pass = 0;
const fails = [];
const check = (name, cond, extra) => {
  if (cond) { pass++; return; }
  fails.push(name + (extra === undefined ? '' : ' :: ' + JSON.stringify(extra)));
};

const ALLOWED = new Set([
  'id', 'class', 'type', 'value', 'rows', 'cols', 'min', 'max', 'step', 'placeholder',
  'aria-label', 'aria-selected', 'aria-live', 'aria-hidden', 'role', 'hidden', 'checked',
  'autocomplete', 'style', 'name', 'disabled', 'readonly', 'for', 'tabindex', 'title',
  'data-tab', 'data-panel', 'src', 'href', 'rel', 'charset', 'lang', 'content', 'target',
]);

// 逐个标签属性名白名单校验：任何未知属性名（含被顶替的占位符形状）都必须暴露
const tagRe = /<(input|textarea)\b([^>]*)>/gi;
let tagCount = 0;
const offenders = [];
let m;
while ((m = tagRe.exec(html))) {
  tagCount++;
  const attrs = m[2];
  // 属性名 = 空白后跟 name= 形式；排除引号内的内容
  const stripped = attrs.replace(/"[^"]*"/g, '""');
  const nameRe = /([^\s=/>]+)=/g;
  let a;
  while ((a = nameRe.exec(stripped))) {
    const name = a[1];
    if (!ALLOWED.has(name.toLowerCase())) offenders.push({ tag: m[1], name });
  }
}
check('表单标签数量符合预期', tagCount >= 15, tagCount);
check('input/textarea 没有未知属性名', offenders.length === 0, offenders);

// 占位符形状的残留：用字符码拼接，避免测试文件自身被替换
const OPEN = String.fromCharCode(123, 123);
const CLOSE = String.fromCharCode(125, 125);
check('HTML 无占位符形状残留', !html.includes(OPEN) && !html.includes(CLOSE));

// 双入口按钮与全清入口必须同时存在（本轮需求的可见契约）
for (const id of ['btn-authorize-talent', 'btn-authorize-merchant', 'btn-connect', 'btn-purge', 'btn-purge-all']) {
  check('存在 #' + id, new RegExp('id="' + id + '"').test(html));
}
check('不再有单入口授权按钮', !/id="btn-authorize"/.test(html));

// arity 校验：HTML 里引用的元素 id，app.js 里必须都能取到；反之 app.js 不能取不存在的 id
const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map(x => x[1]));
const jsIds = new Set([...js.matchAll(/\$\('([^']+)'\)/g)].map(x => x[1]));
const missing = [...jsIds].filter(id => !htmlIds.has(id));
check('app.js 引用的元素都在 HTML 中', missing.length === 0, missing);

// 业务请求必须带身份：除白名单外的 /api POST 调用都要出现 identity
const NO_IDENTITY_NEEDED = new Set([
  '/api/disconnect', '/api/ai/config', '/api/ai/stop', '/api/ai/confirm', '/api/ai/reject', '/api/ai/models', '/api/state',
  // 注意：/api/redpacket/clear-irreversible 不在此列——不可逆标记属于某个身份，
  // 清除必须带 identity，否则 B 身份能一键抹掉 A 身份的警告（跨身份串号）。
]);
const calls = [...js.matchAll(/api\('(\/api\/[a-z\/]+)'/g)].map(x => x[1]);
const uniqueCalls = [...new Set(calls)];
const badCalls = uniqueCalls.filter(route => {
  if (NO_IDENTITY_NEEDED.has(route)) return false;
  const idx = js.indexOf("'" + route + "'");
  if (idx < 0) return true;
  const window = js.slice(idx, idx + 260);
  return !/identity/.test(window);
});
check('业务请求都携带身份（白名单除外）', badCalls.length === 0, badCalls);

// 切换作废的渲染必须可被页面直接核对（沿用 window.shelfEventText 的先例），
// 且 SSE 分支必须调用这两个函数，不能留一份内联副本各走各的。
check('暴露 aiDiscardNotice', /window\.aiDiscardNotice\s*=/.test(js));
check('暴露 clearAiPending', /window\.clearAiPending\s*=/.test(js));
check('SSE 作废分支调用 clearAiPending', /discarded-pending[\s\S]{0,220}clearAiPending\(\)/.test(js));
check('SSE 作废分支调用 aiDiscardNotice', /discarded-pending[\s\S]{0,260}aiDiscardNotice\(/.test(js));
check('作废文案带条数', /已作废\s*\$\{n\}\s*条待确认回复/.test(js), 'notice text template');

// 侧栏改版：7 个顶级入口，评论监听并入「自动回复」，开播自动启停归「系统」
const NAV = ['auth', 'popup', 'comment', 'shelf', 'ai', 'redpacket', 'live'];
const navTabs = [...html.matchAll(/data-tab="([^"]+)"/g)].map(m => m[1]);
check('侧栏入口恰好 7 个', navTabs.length === 7, navTabs);
check('侧栏入口与顺序符合中控台映射', navTabs.join(',') === NAV.join(','), navTabs);
check('评论监听不再是顶级入口', !navTabs.includes('listener'));
check('评论监听并入自动回复面板', /data-panel="ai"[\s\S]*id="listener-source"/.test(html) && !/data-panel="listener"/.test(html));
check('侧栏有品牌与分组标签', /class="side-nav"/.test(html) && /工作台/.test(html) && /直播自动化/.test(html) && /增长工具/.test(html) && /系统/.test(html));
check('入口带图标与运行指示点', (html.match(/class="ico"/g) || []).length === 7 && (html.match(/class="dot"/g) || []).length === 7);
for (const term of ['打开中控台', '自动弹窗', '自动发言', '自动上车', '自动回复', '一键发红包', '开播自动启停']) {
  check('中控台术语出现：' + term, html.includes(term));
}
check('页面标题为 h1.page-title', (html.match(/class="page-title"/g) || []).length === 7);
check('面板采用竖排卡片', (html.match(/class="card"/g) || []).length >= 14);
// 主任务按钮范式：开始/停止同一位置切换，且未满足前置条件时给出原因节点
for (const [start, stop, reason] of [
  ['btn-popup-start', 'btn-popup-stop', 'popup-reason'],
  ['btn-comment-start', 'btn-comment-stop', 'comment-reason'],
  ['btn-ai-start', 'btn-ai-stop', 'ai-reason'],
  ['btn-live-start', 'btn-live-stop', 'live-reason'],
]) {
  check('存在主任务按钮 ' + start, new RegExp('id="' + start + '"').test(html));
  check('存在成对的停止按钮 ' + stop, new RegExp('id="' + stop + '"').test(html));
  check('存在禁用原因节点 ' + reason, new RegExp('id="' + reason + '"').test(html));
}
check('停止按钮默认隐藏（开始为初始态）', /id="btn-popup-stop"[^>]*hidden/.test(html));
check('客户端按状态切换开始/停止', /function syncTaskUi\(snap\)/.test(js) && /start\.hidden = on/.test(js) && /stop\.hidden = !on/.test(js));
check('前置条件不满足时禁用主按钮', /start\.disabled = Boolean\(why\)/.test(js));
// 独立空态：四个列表各有一个列表外的空态节点，不往列表里塞占位行
for (const [list, empty] of [['goods-list', 'goods-empty'], ['shelf-list', 'shelf-empty'], ['comment-stream', 'stream-empty'], ['ai-pending', 'pending-empty']]) {
  check('存在独立空态 ' + empty, new RegExp('id="' + empty + '"').test(html));
  check(empty + ' 是列表外的独立节点', new RegExp('</ul>\\s*<p class="list-empty" id="' + empty + '"').test(html));
  check('列表 ' + list + ' 不注入占位行', !new RegExp("renderList\\('" + list + "'").test(js) || !/dataset\.empty = '1'/.test(js));
}
check('AI 作废计数排除占位行', /filter\(li => li\.dataset\.empty !== '1'\)/.test(js));
// 切页滚动重置：必须回到顶部，且标题不再被吸顶区覆盖
check('存在切页滚动重置', /function resetMainScroll\(\)/.test(js) && /showTab[\s\S]{0,600}resetMainScroll\(\)/.test(js));
check('移除了整块吸顶区', !/class="topstack"/.test(html) && !/position:sticky[^}]*top:0[^}]*\.topstack/.test(html));
check('侧栏替代顶部状态条', /class="side-status"/.test(html) && /id="sb-identity"/.test(html));
// 底部运行日志：只能由真实 setStatus/setError 写入
check('存在可展开运行日志', /id="btn-runlog"/.test(html) && /aria-expanded="false"/.test(html) && /id="runlog-list"/.test(html));
check('日志由真实状态/错误写入', /function logLine\(text, tone\)/.test(js) && /logLine\(t, tone \|\| 'info'\)/.test(js) && /logLine\(text, 'err'\)/.test(js));
check('日志不编造事件（无写死样例）', !/runlog-list[\s\S]{0,400}(示例|样例|demo)/.test(html));

// 本轮新增界面：开播自动启停 / 红包投放 / 逐条置顶
for (const id of ['btn-live-save', 'btn-live-start', 'btn-live-stop', 'btn-rp-preview', 'btn-rp-send', 'btn-rp-clear']) {
  check('存在 #' + id, new RegExp('id="' + id + '"').test(html));
}
check('导航含开播自动启停页签', /data-tab="live"/.test(html));
check('导航含红包投放页签', /data-tab="redpacket"/.test(html));
check('存在开播面板', /data-panel="live"/.test(html));
check('存在红包面板', /data-panel="redpacket"/.test(html));
// 不可逆按钮默认必须禁用：不允许页面一打开就能点投放
check('投放按钮默认 disabled', /id="btn-rp-send"[^>]*disabled/.test(html));
// 逐条置顶：客户端必须按行解析置顶前缀，且把 pinTop 发出去
check('客户端解析逐行置顶前缀', /置顶\\s\+/.test(js) && /pinTop:\s*true/.test(js), 'pinTop parse');
check('置顶用法写进了界面提示', /置顶/.test(html) && /逐条/.test(html));
// 红包必须带显式确认
check('投放请求带 confirm: true', /api\('\/api\/redpacket\/send'[\s\S]{0,400}confirm:\s*true/.test(js));
check('投放前有浏览器二次确认', /confirm\('确认投放红包/.test(js));
// 未选身份时必须客户端先拦：不允许把"未知身份：undefined"这种技术错误丢给用户
// 守卫必须用独立命名：文件名里已有无参 requireIdentity()，同名会被函数提升覆盖，
// 结果两边行为都坏掉（本轮真实踩到过）
check('存在身份前置守卫', /function requireActiveIdentity\(errorId, statusId\)/.test(js));
check('开播入口先过身份守卫', /btn-live-start'\)\.onclick = async \(\) => \{\s*if \(!requireActiveIdentity\('live-error'/.test(js));
check('红包预览先过身份守卫', /btn-rp-preview'\)\.onclick = async \(\) => \{\s*if \(!requireActiveIdentity\('rp-error'/.test(js));
check('红包投放先过身份守卫', /btn-rp-send'\)\.onclick = async \(\) => \{\s*if \(!requireActiveIdentity/.test(js));
check('没有同名函数遮蔽', (js.match(/function requireIdentity\(\)/g) || []).length === 1 && !/function requireIdentity\(errorId/.test(js));
// 清除不可逆标记必须带身份（跨身份清除风险）
check('清除不可逆标记携带身份', /api\('\/api\/redpacket\/clear-irreversible'[\s\S]{0,160}identity/.test(js));

console.log('SUMMARY ' + pass + ' passed, ' + fails.length + ' failed');
for (const f of fails) console.log('  FAIL ' + f);
process.exit(fails.length ? 1 : 0);
