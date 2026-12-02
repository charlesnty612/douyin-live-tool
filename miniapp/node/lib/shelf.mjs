// 抖音自动上车/上下架：移植自 platforms/douyin/shelf.ts + shelfPromotion.ts + core/shelfHttp.ts + shelfScan.ts
// 真实口径：页面上下文内 fetch(credentials:'include')，不点 DOM、不在 Node 拼 cookie；ADD 非幂等，异常只回查。
import { ok, fail, isOk, isFail } from './result.mjs';

export const CART_LIMIT = 200;
export const CART_FULL_MESSAGE = '车满了，先删几个';
const API = { BASIC_LIST: '/api/anchor/livepc/basic_list', BIND: '/pc/live/bind' };
const PROMOTION_LIST = '/pc/selection_tool/promotion/list';
const BATCH_LINK = '/pc/selection_tool/batch_link';
const LIST_KEYS = ['promotions', 'promotion_list', 'list', 'items', 'products'];
const REQUEST_TIMEOUT_MS = 15000;
const LOGIN_RE = /登录|登陆|重新登录|未登录|login|会话.{0,4}(过期|失效)|身份.{0,4}(过期|失效)/i;
const CART_FULL_RE = /上限|已满|装满|满了|超出.{0,6}(数量|限制|个|件)/;
const RATE_RE = /风控|频繁|操作过快|过快|频率/;
const MESSAGE_FIELDS = ['filter_status_msg','filterStatusMsg','error_msg','errorMsg','sub_msg','subMsg','message','msg','reason'];
const CODE_FIELDS = ['code','status_code','errno','result'];
const AUTH_CODES = [109];

const asRecord = (v) => v && typeof v === 'object' ? v : {};
const toCode = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
};
const textOf = (...vals) => { for (const v of vals) if (typeof v === 'string' && v.trim() !== '') return v; return ''; };
const textOfNum = (...vals) => { for (const v of vals) { if (typeof v === 'string' && v.trim() !== '') return v; if (typeof v === 'number' && Number.isFinite(v)) return String(v); } return ''; };
const platformMessage = (body) => textOf(...MESSAGE_FIELDS.map(f => body[f]));
const bizCode = (body) => { for (const f of CODE_FIELDS) { const v = body[f]; if (v !== null && v !== undefined) return toCode(v); } return null; };
const pickArray = (body, ...keys) => { const data = asRecord(body.data); for (const k of keys) for (const src of [body, data]) if (Array.isArray(src[k])) return src[k]; return []; };

function shelfError(code, message) { return Object.assign(new Error(`上车失败[${code}]：${message || ''}`), { code, platformMessage: message }); }
const classify = (msg) => {
  if (CART_FULL_RE.test(msg)) return shelfError('cart-full', CART_FULL_MESSAGE);
  if (LOGIN_RE.test(msg)) return shelfError('auth-expired', msg || '登录态已失效，请重新登录');
  if (RATE_RE.test(msg)) return shelfError('rate-limited', msg);
  return shelfError('unknown', msg || '平台驳回，未提供原因');
};
function readAuth(body) { const code = bizCode(body); if (code !== null && AUTH_CODES.includes(code)) return shelfError('auth-expired', platformMessage(body)); if (LOGIN_RE.test(platformMessage(body))) return shelfError('auth-expired', platformMessage(body)); return null; }

// 页面内 fetch（凭据随页面，Node 不接触 cookie）
async function callApi(page, { url, method = 'GET', body, timeoutMs = REQUEST_TIMEOUT_MS }) {
  try {
    const envelope = await page.evaluate(async ({ url, method, body, timeoutMs }) => {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const init = { method, credentials: 'include', signal: controller.signal };
          if (method === 'POST') { init.headers = { 'Content-Type': 'application/json' }; init.body = JSON.stringify(body ?? {}); }
          const resp = await fetch(url, init);
          let parsed = null; try { parsed = await resp.json(); } catch {}
          return { status: resp.status, ok: resp.ok, body: parsed };
        } finally { clearTimeout(timer); }
      } catch (e) { return { status: 0, ok: false, body: { message: `网络请求失败或超时：${e?.message || String(e)}` } }; }
    }, { url, method, body: body ?? null, timeoutMs });
    const b = asRecord(envelope.body);
    const msg = platformMessage(b);
    if (envelope.status === 0) return fail(shelfError('network', msg || '请求失败或超时'));
    if (envelope.status === 401 || envelope.status === 403) return fail(shelfError('auth-expired', msg || '登录态已失效'));
    if (!envelope.ok) {
      if (LOGIN_RE.test(msg)) return fail(shelfError('auth-expired', msg));
      if (CART_FULL_RE.test(msg)) return fail(shelfError('cart-full', CART_FULL_MESSAGE));
      return fail(shelfError('network', msg || `HTTP ${envelope.status}`));
    }
    const code = bizCode(b);
    if (code !== null && AUTH_CODES.includes(code)) return fail(shelfError('auth-expired', msg));
    if (LOGIN_RE.test(msg)) return fail(shelfError('auth-expired', msg));
    return ok(b);
  } catch (e) { return fail(shelfError('network', e?.message || String(e))); }
}

// 会话标识 ewid：从 performance 资源倒序找（对齐 readEwid）
export async function readEwid(page) {
  try {
    const v = await page.evaluate(() => {
      const entries = performance.getEntriesByType('resource');
      const re = /[?&]ewid=([0-9a-f]{16,})/i;
      for (let i = entries.length - 1; i >= 0; i--) { const m = re.exec(entries[i].name); if (m) return m[1]; }
      return null;
    });
    if (!v) return fail(shelfError('session-missing', '会话标识缺失，请刷新页面'));
    return ok(v);
  } catch (e) { return fail(shelfError('unknown', `读取会话标识失败：${e.message}`)); }
}

const withEwid = (path, ewid) => ewid ? `${path}${path.includes('?') ? '&' : '?'}ewid=${encodeURIComponent(ewid)}` : path;

function parsePromotion(entry) {
  const c = asRecord(entry);
  const layers = [c, asRecord(c.promotion), asRecord(c.promotionInfo)];
  let promotionId = '', productId = '', itemType = '', filterStatus = null, filterStatusMsg = '', title = '';
  for (const l of layers) {
    if (!promotionId) promotionId = textOfNum(l.promotion_id, l.promotionId, l.id);
    if (!productId) productId = textOfNum(l.product_id, l.productId);
    if (!itemType) itemType = textOfNum(l.item_type, l.itemType);
    if (filterStatus === null) filterStatus = toCode(l.filter_status);
    if (!filterStatusMsg) filterStatusMsg = textOfNum(l.filter_status_msg, l.filterStatusMsg);
    if (!title) title = textOfNum(l.title, l.name, l.product_name, l.productName, l.goods_name, l.goodsName);
  }
  if (!promotionId) return null;
  return { promotionId, productId, itemType, filterStatus, filterStatusMsg, title };
}
function scanRows(entries, parse) {
  const out = [], seen = new Set();
  for (const e of entries) { const r = parse(e); if (!r || !r.id || seen.has(r.id)) continue; seen.add(r.id); out.push(r.name ? { id: r.id, name: r.name } : { id: r.id }); }
  return out;
}

export async function listAvailable(page) {
  const ew = await readEwid(page); if (isFail(ew)) return ew;
  const resp = await callApi(page, { url: withEwid(PROMOTION_LIST, ew.value), method: 'POST', body: { pool_type: '3', filter_bound: true } });
  if (isFail(resp)) return resp;
  const auth = readAuth(resp.value); if (auth) return fail(auth);
  return ok(scanRows(pickArray(resp.value, ...LIST_KEYS), parsePromotion));
}
export async function listLive(page) {
  const ew = await readEwid(page);
  const ewid = isOk(ew) ? ew.value : '';
  const resp = await callApi(page, { url: withEwid(`${API.BASIC_LIST}?source_type=force`, ewid) });
  if (isFail(resp)) return resp;
  const auth = readAuth(resp.value); if (auth) return fail(auth);
  return ok(scanRows(pickArray(resp.value, 'basic_list', ...LIST_KEYS), (e) => {
    const i = parsePromotion(e), raw = asRecord(e);
    const id = i?.promotionId || textOfNum(raw.promotion_id, raw.promotionId, raw.id);
    if (!id) return null;
    return i?.title ? { id, name: i.title } : { id };
  }));
}

// 入参解析：链接走 batch_link，款号走 promotion/list（严格→放宽），>2 命中不加
async function resolveInput(page, ewid, inputId) {
  const isLink = /^https?:\/\//i.test(inputId);
  if (isLink) {
    const r = await callApi(page, { url: withEwid(`${BATCH_LINK}?urls=${encodeURIComponent(inputId)}&request_from=203&scene=1`, ewid) });
    if (isFail(r)) return { inputId, promotions: [], status: 'unknown-needs-check', error: r.error.code, message: r.error.message };
    const auth = readAuth(r.value); if (auth) return { inputId, promotions: [], status: 'failed', error: auth.code, message: auth.message };
    const infos = pickArray(r.value, 'batch_shop_manage_promotions', 'promotions', 'list').map(parsePromotion).filter(Boolean);
    if (!infos.length) return { inputId, promotions: [], status: 'failed', error: 'unknown', message: '未从链接解析到商品，平台接口可能已变动，请更新版本' };
    return addable(inputId, infos);
  }
  let matches = [];
  for (const filterBound of [true, false]) {
    const r = await callApi(page, { url: withEwid(PROMOTION_LIST, ewid), method: 'POST', body: { title: inputId, pool_type: '3', filter_bound: filterBound } });
    if (isFail(r)) return { inputId, promotions: [], status: 'unknown-needs-check', error: r.error.code, message: r.error.message };
    const auth = readAuth(r.value); if (auth) return { inputId, promotions: [], status: 'failed', error: auth.code, message: auth.message };
    const esc = inputId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const exact = new RegExp(`(?<![0-9A-Za-z])${esc}(?![0-9A-Za-z])`);
    matches = pickArray(r.value, ...LIST_KEYS).map(parsePromotion).filter(i => i && exact.test(i.title));
    if (matches.length) break;
  }
  if (matches.length > 2) return { inputId, promotions: [], status: 'failed', error: 'ambiguous-match', message: `款号「${inputId}」命中 ${matches.length} 个商品，超过 2 个，未添加，请核对款号` };
  if (!matches.length) return { inputId, promotions: [], status: 'failed', error: 'unknown', message: `未找到款号「${inputId}」对应的商品` };
  return addable(inputId, matches);
}
function addable(inputId, infos) {
  const a = infos.filter(i => i.filterStatus === 0);
  if (!a.length) { const f = infos[0]; return { inputId, promotions: [], status: 'failed', error: 'goods-not-addable', message: f.filterStatusMsg || `商品不可加（filter_status=${f.filterStatus ?? '缺失'}）` }; }
  return { inputId, promotions: a };
}

// 加车：只读比对 → 差集 → 单次 bind → 回执；写异常只回查，绝不二次 ADD
export async function addGoods(page, ids) {
  const ew = await readEwid(page); if (isFail(ew)) return ew;
  const ewid = ew.value;
  const live = await listLive(page); if (isFail(live)) return live;
  const currentIds = live.value.map(i => i.id);
  const currentSet = new Set(currentIds);
  const statusMap = new Map();
  if (currentIds.length >= CART_LIMIT) {
    for (const id of ids) statusMap.set(id, { id, status: 'failed', error: 'cart-full', message: CART_FULL_MESSAGE });
    return ok({ items: ids.map(id => statusMap.get(id)), currentLiveIds: currentIds });
  }
  const resolutions = [];
  for (const id of [...new Set(ids)]) {
    const r = await resolveInput(page, ewid, id);
    resolutions.push(r);
    if (r.status) statusMap.set(id, { id, status: r.status, error: r.error, message: r.message });
  }
  const toAdd = [];
  for (const r of resolutions) {
    if (r.status) continue;
    const missing = r.promotions.filter(p => !currentSet.has(p.promotionId));
    if (!missing.length) { statusMap.set(r.inputId, { id: r.inputId, status: 'already-present' }); continue; }
    toAdd.push(...missing);
  }
  if (!toAdd.length) return ok({ items: ids.map(id => statusMap.get(id) || { id, status: 'unknown-needs-check', error: 'unknown', message: '平台回执未包含该项结果' }), currentLiveIds: currentIds });
  const unique = [...new Map(toAdd.map(p => [p.promotionId, p])).values()];
  const bind = await callApi(page, { url: withEwid(API.BIND, ewid), method: 'POST', body: { promotions: unique.map(p => ({ promotion_id: p.promotionId, bind_source: '0', product_id: p.productId, item_type: p.itemType })), auction_campaign_id: '' } });
  if (isFail(bind)) {
    // 确定失败（鉴权/车满/限流）直接判 failed；只有结果未知才落 unknown-needs-check 并回查
    const definitive = ['auth-expired', 'cart-full', 'rate-limited'].includes(bind.error.code);
    const status = definitive ? 'failed' : 'unknown-needs-check';
    for (const r of resolutions) if (!statusMap.has(r.inputId)) statusMap.set(r.inputId, { id: r.inputId, status, error: bind.error.code, message: bind.error.message });
    if (definitive) return ok({ items: ids.map(id => statusMap.get(id)), currentLiveIds: currentIds });
    const re = await listLive(page);
    return ok({ items: ids.map(id => statusMap.get(id)), currentLiveIds: isOk(re) ? re.value.map(i => i.id) : currentIds });
  }
  const auth = readAuth(bind.value);
  if (auth) { for (const r of resolutions) if (!statusMap.has(r.inputId)) statusMap.set(r.inputId, { id: r.inputId, status: 'failed', error: auth.code, message: auth.message }); return ok({ items: ids.map(id => statusMap.get(id)), currentLiveIds: currentIds }); }
  const data = asRecord(bind.value.data);
  const successCount = toCode(data.success_count ?? bind.value.success_count);
  if (successCount === null) {
    for (const r of resolutions) if (!statusMap.has(r.inputId)) statusMap.set(r.inputId, { id: r.inputId, status: 'unknown-needs-check', error: 'unknown', message: '平台回执缺少 success_count，接口可能已变动，请更新版本' });
    const re = await listLive(page);
    return ok({ items: ids.map(id => statusMap.get(id)), currentLiveIds: isOk(re) ? re.value.map(i => i.id) : currentIds });
  }
  const failureRaw = data.failure_list ?? bind.value.failure_list;
  const failures = Array.isArray(failureRaw) ? failureRaw : [];
  const failedById = new Map();
  for (const e of failures) { const it = asRecord(e); failedById.set(textOfNum(it.promotion_id, it.promotionId, it.id), classify(textOfNum(it.message, it.error_msg, it.errorMsg, it.reason, it.filter_status_msg))); }
  const outcomes = new Map(); let assigned = 0;
  for (const p of unique) {
    const fd = failedById.get(p.promotionId);
    if (fd) outcomes.set(p.promotionId, { id: p.promotionId, status: 'failed', error: fd.code, message: fd.message });
    else if (assigned >= successCount) outcomes.set(p.promotionId, { id: p.promotionId, status: 'unknown-needs-check', error: 'unknown', message: '平台回执未明确该项结果' });
    else { outcomes.set(p.promotionId, { id: p.promotionId, status: 'added' }); assigned++; }
  }
  for (const r of resolutions) {
    if (statusMap.has(r.inputId)) continue;
    const related = r.promotions.map(p => outcomes.get(p.promotionId)).filter(Boolean);
    const failed = related.find(x => x.status === 'failed');
    if (failed) { statusMap.set(r.inputId, { id: r.inputId, status: 'failed', error: failed.error, message: failed.message }); continue; }
    const unknown = related.find(x => x.status === 'unknown-needs-check');
    if (unknown) { statusMap.set(r.inputId, { id: r.inputId, status: 'unknown-needs-check', error: unknown.error, message: unknown.message }); continue; }
    statusMap.set(r.inputId, { id: r.inputId, status: related.length && related.every(x => x.status === 'added') ? 'added' : 'unknown-needs-check', error: related.length ? undefined : 'unknown', message: related.length ? undefined : '平台回执未包含该项结果' });
  }
  const re = await listLive(page);
  return ok({ items: ids.map(id => statusMap.get(id)), currentLiveIds: isOk(re) ? re.value.map(i => i.id) : currentIds });
}

// ===== 移出购物车（下架）=====
// 抖音侧没有已取证的移出 HTTP 契约（原仓库 douyin/shelf.ts 亦为显式失败），
// 因此走「商品卡片自身操作区」这一有证据的真实 DOM 路径：
//   选择器 div[class^="goodsAction"] 来自原仓库 constant.ts:21，讲解按钮就是按文字在其中匹配的。
// 逐项点击后一律用 listLive 回查确认，绝不返回固定失败桩，也不编造未取证接口。
const REMOVE_TEXTS = ['移出', '下架', '移除', '删除'];
const MORE_TEXTS = ['更多', '···', '...'];
const CONFIRM_TEXTS = ['确定', '确认', '移出', '下架', '删除'];
const DIALOG_SELECTORS = ['div.auxo-modal-content', '[role="dialog"]', '[class*="modal"]'];
const MENU_SELECTORS = ['.auxo-dropdown', '[class*="dropdown"]', '[class*="popover"]', '[class*="menu"]'];
export const REMOVE_TIMEOUT_MS = 90000;

const delay = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(Object.assign(new Error('已取消'), { name: 'AbortError' }));
  const timer = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); reject(Object.assign(new Error('已取消'), { name: 'AbortError' })); };
  signal?.addEventListener?.('abort', onAbort, { once: true });
});

async function textOfHandle(h) {
  try { return ((await h.textContent()) || '').trim(); } catch { return ''; }
}

// 在容器内按文字找按钮（与 element-finder 找「讲解」按钮同一手法）
async function findButtonByText(container, texts) {
  if (!container) return null;
  let buttons = [];
  try { buttons = await container.$$('button'); } catch { buttons = []; }
  if (!buttons.length) { try { buttons = await container.$$('[role="button"], li, a'); } catch { buttons = []; } }
  for (const b of buttons) {
    const t = await textOfHandle(b);
    if (!t) continue;
    if (texts.some(x => t === x || t.includes(x))) {
      const disabled = await b.isDisabled?.().catch?.(() => false);
      if (disabled) continue;
      return b;
    }
  }
  return null;
}

async function findFirst(page, selectors) {
  for (const sel of selectors) {
    const h = await page.$(sel).catch(() => null);
    if (h) return h;
  }
  return null;
}

async function readLiveIds(page) {
  const r = await listLive(page);
  if (!isOk(r)) return r;
  return ok(r.value.map(i => String(i.id)));
}

// 定位商品卡片（复用虚拟滚动查找）
async function findItem(itemFinder, page, id, signal) {
  const numeric = Number(id);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    return fail(shelfError('invalid-input', `商品 ID 必须是数字：${id}`));
  }
  const r = await itemFinder(page, null, numeric, signal);
  if (isOk(r)) return r;
  return fail(shelfError('not-found', `车内找不到商品 ${id}：${r.error.message}`));
}

async function clickHandle(h, what) {
  try { await h.dispatchEvent('click'); return ok(true); }
  catch (e) { return fail(shelfError('click-failed', `${what}失败：${e?.message || String(e)}`)); }
}

// 单项移出：定位 → 打开操作区 → 点「移出/下架」→ 确认弹窗
async function removeOne(deps, page, id, signal, logger) {
  const item = await findItem(deps.itemFinder, page, id, signal);
  if (!isOk(item)) return { id, status: 'failed', message: item.error.message };

  const action = await item.value.$(deps.actionSelector).catch(() => null);
  if (!action) return { id, status: 'failed', message: '找不到商品操作区（页面可能已改版）' };

  let btn = await findButtonByText(action, REMOVE_TEXTS);
  if (!btn) {
    // 抖音 2025.11 起操作区首个按钮被折叠为「更多」，展开后再找一次
    const more = await findButtonByText(action, MORE_TEXTS);
    if (more) {
      const opened = await clickHandle(more, '展开更多操作');
      if (!isOk(opened)) return { id, status: 'failed', message: opened.error.message };
      await delay(800, signal);
      const menu = await findFirst(page, MENU_SELECTORS);
      if (menu) btn = await findButtonByText(menu, REMOVE_TEXTS);
    }
  }
  if (!btn) return { id, status: 'failed', message: '找不到「移出/下架」按钮：该商品当前不可移出，或控制台已改版' };

  const clicked = await clickHandle(btn, '点击移出');
  if (!isOk(clicked)) return { id, status: 'failed', message: clicked.error.message };

  await delay(600, signal);
  const dialog = await findFirst(page, DIALOG_SELECTORS);
  if (dialog) {
    const okBtn = await findButtonByText(dialog, CONFIRM_TEXTS);
    if (okBtn) {
      const confirmed = await clickHandle(okBtn, '确认移出');
      if (!isOk(confirmed)) return { id, status: 'failed', message: confirmed.error.message };
    }
  }
  await delay(1200, signal);
  logger?.info?.(`已提交移出请求：${id}，等待回查确认`);
  return { id, status: 'clicked' };
}

// 移出主入口：参数完整（page + ids + signal），错误分类型，结果一律回查
export async function removeGoods(page, ids, { signal, logger, itemFinder, actionSelector } = {}) {
  if (!page || page.isClosed?.()) return fail(shelfError('page-closed', '页面已关闭，请重新连接中控台后重试'));
  const inputIds = [...new Set((Array.isArray(ids) ? ids : []).map(v => String(v).trim()).filter(Boolean))];
  if (!inputIds.length) return fail(shelfError('invalid-input', '请提供要移出的商品 ID'));
  // 先校验形态：否则非法 ID 会被当成「不在车内」，给出误导性的「无需移出」
  const malformed = inputIds.filter(id => !/^[0-9]+$/.test(id));
  if (malformed.length) return fail(shelfError('invalid-input', `商品 ID 必须是数字：${malformed.join(', ')}`));

  const deps = {
    itemFinder: itemFinder || (await import('./douyin-dom.mjs')).findGoodsItem,
    actionSelector: actionSelector || (await import('./douyin-dom.mjs')).SELECTORS.GOODS_ACTION,
  };

  const before = await readLiveIds(page);
  if (!isOk(before)) return fail(before.error);
  const current = before.value;
  const statusById = new Map();
  for (const id of inputIds) {
    statusById.set(id, current.includes(id)
      ? { id, status: 'pending' }
      : { id, status: 'already-present', message: '商品已不在车内，无需移出' });
  }
  const toRemove = inputIds.filter(id => current.includes(id));
  if (!toRemove.length) return ok({ items: inputIds.map(i => statusById.get(i)), currentLiveIds: before.value });

  const controller = new AbortController();
  const combined = signal ? AbortSignal.any?.([signal, controller.signal]) ?? controller.signal : controller.signal;
  const timer = setTimeout(() => controller.abort(), REMOVE_TIMEOUT_MS);
  try {
    for (const id of toRemove) {
      if (combined.aborted) { statusById.set(id, { id, status: 'unknown-needs-check', message: '操作已取消或超时，请回查车内商品' }); continue; }
      try {
        statusById.set(id, await removeOne(deps, page, id, combined, logger));
      } catch (e) {
        statusById.set(id, { id, status: 'unknown-needs-check', message: `移出过程异常：${e?.message || String(e)}` });
      }
    }
  } finally { clearTimeout(timer); }

  // 回查：只有车内确实没有该商品才算移出成功。
  // 「回查失败」与「回查显示仍在车内」是两种完全不同的结论，不能合并：
  //   - 回查失败 → 我们并不知道结果，必须报 unknown-needs-check，请用户到中控台核实；
  //   - 回查成功且商品还在 → 才可以说「已点击但仍在车内」。
  // 过去两者都落在 failed/「仍在车内」，等于凭一次失败的请求断言平台没执行。
  const after = await readLiveIds(page);
  const recheckOk = isOk(after);
  const currentLiveIds = recheckOk ? after.value : current;
  const liveSet = new Set(currentLiveIds);
  const recheckReason = recheckOk ? '' : (after.error?.message || '接口失败');
  const items = inputIds.map(id => {
    const st = statusById.get(id);
    if (st.status === 'clicked' || st.status === 'unknown-needs-check') {
      if (!recheckOk) {
        return {
          id,
          status: 'unknown-needs-check',
          message: '已点击移出，但回查车内商品失败（' + recheckReason + '）：请到中控台人工确认该商品是否已移出',
        };
      }
      if (!liveSet.has(id)) return { id, status: 'removed' };
      return { id, status: 'failed', message: st.message || '已点击移出，但回查显示商品仍在车内' };
    }
    return st;
  });
  return ok({ items, currentLiveIds, recheckFailed: !recheckOk, recheckError: recheckOk ? null : recheckReason });
}
