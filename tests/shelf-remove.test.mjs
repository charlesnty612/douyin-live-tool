// 商品移出回归：DOM 序号与商品 ID 是两套编号（P1-02）。
// 关键不变量：
//   · 短数字 = 车内序号（只用于定位卡片）；长数字 = promotion_id（商品身份，绝不 Number()）；
//   · 先用 listLive 回查身份，再定位卡片，并核对标题；
//   · 结论只按 promotion_id 回查得出，回查失败绝不判成功。
import { removeGoods, classifyGoodsRef, resolveRemovalTarget } from '../miniapp/node/lib/shelf.mjs';

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
};

const PID1 = '3700000000000001234';
const PID2 = '3700000000000005678';

function makeHandle({ text = '', disabled = false } = {}) {
  const h = {
    _text: text, _disabled: disabled, clicked: 0,
    async textContent() { return h._text; },
    async isDisabled() { return h._disabled; },
    async dispatchEvent(ev) { if (ev === 'click') h.clicked += 1; return true; },
    async $() { return null; },
    async $$() { return []; },
    async inputValue() { return h._input || ''; },
  };
  return h;
}

// 场景：车内商品 PID1/PID2，DOM 卡片序号 1/2，标题与接口一致
function makePage({ live = [PID1, PID2], titles = [PID1 + '-商品A', PID2 + '-商品B'], withRemoveButton = true, removeWorks = true, recheckFails = false, bodyCode = null } = {}) {
  const state = { live: live.map(String), clicks: [], recheckFails: false, removedPids: [] };
  const mkItem = (seq, pid, title) => {
    const removeBtn = makeHandle({ text: '移出' });
    const moreBtn = makeHandle({ text: '更多' });
    const buttons = withRemoveButton ? [removeBtn, moreBtn] : [moreBtn];
    const action = { $$: async () => buttons };
    removeBtn.dispatchEvent = async (ev) => {
      if (ev !== 'click') return true;
      removeBtn.clicked += 1;
      state.clicks.push(seq);
      if (removeWorks) {
        state.live = state.live.filter((x) => x !== String(pid));
        state.removedPids.push(String(pid));
      }
      if (recheckFails) state.recheckFails = true;
      return true;
    };
    return {
      async $(sel) {
        if (sel === 'div[class^="goodsAction"]') return action;
        if (sel === 'div[class^="indexWrapper"] input') return { inputValue: async () => String(seq) };
        if (sel === '[class*="title"], [class*="name"]') return { textContent: async () => title };
        return null;
      },
      async $$() { return []; },
    };
  };
  const items = state.live.map((pid, i) => mkItem(i + 1, pid, titles[i] || ''));
  const page = {
    isClosed: () => false,
    async $() { return null; },
    async $$(sel) { return String(sel).includes('goodsItem') || String(sel).includes('goods-item') ? items : []; },
    async evaluate() {
      if (state.recheckFails) return { status: 0, ok: false, body: { message: '网络请求失败或超时' } };
      if (bodyCode) return { status: 200, ok: true, body: { code: bodyCode, message: '平台风控拦截' } };
      return {
        status: 200, ok: true,
        body: { data: { basic_list: state.live.map((id, i) => ({ promotion_id: id, title: titles[i] || '' })) } },
      };
    },
  };
  return { page, state };
}

// ===== A. 纯函数：两套编号的判定 =====
{
  check('A1 短数字判为序号', classifyGoodsRef('1').kind === 'seq' && classifyGoodsRef('1').value === 1);
  check('A2 19 位数字判为商品 ID（不接受 Number 化）', classifyGoodsRef(PID1).kind === 'promotionId' && classifyGoodsRef(PID1).value === PID1);
  check('A3 非数字被拒', classifyGoodsRef('abc').ok === false && /必须是数字/.test(classifyGoodsRef('abc').message));
  check('A4 序号 0 被拒', classifyGoodsRef('0').ok === false);
  const live = [{ promotionId: PID1, seq: 1, name: 'A' }, { promotionId: PID2, seq: 2, name: 'B' }];
  const byId = resolveRemovalTarget(PID2, live);
  check('A5 按商品 ID 能解析出序号与标题', byId.ok === true && byId.seq === 2 && byId.name === 'B', byId);
  const bySeq = resolveRemovalTarget('1', live);
  check('A6 按序号能解析出商品 ID', bySeq.ok === true && bySeq.promotionId === PID1, bySeq);
  const absent = resolveRemovalTarget('3700000000000009999', live);
  check('A7 不在车内判 already-present 语义', absent.ok === false && absent.code === 'not-in-cart', absent);
  const outRange = resolveRemovalTarget('9', live);
  check('A8 序号越界判参数错误', outRange.ok === false && outRange.code === 'out-of-range', outRange);
}

// ===== B. 按序号移出 =====
{
  const { page, state } = makePage();
  const r = await removeGoods(page, ['1'], { logger: { info() {} } });
  check('B1 序号 1 命中第一张卡片', state.clicks[0] === 1, state.clicks);
  check('B2 按 promotion_id 回查确认移除', r.ok && r.value.items[0].status === 'removed', r.value?.items);
  check('B3 回执带 promotionId/seq 便于核对', r.value.items[0].promotionId === PID1 && r.value.items[0].seq === 1, r.value?.items?.[0]);
  check('B4 currentLiveIds 是商品 ID 而不是序号', r.value.currentLiveIds.every((x) => String(x).length > 6), r.value.currentLiveIds);
}

// ===== C. 按 19 位商品 ID 移出（旧实现在这里必然找不到商品）=====
{
  const { page, state } = makePage();
  const r = await removeGoods(page, [PID2], { logger: { info() {} } });
  check('C1 按商品 ID 定位到对应序号卡片', state.clicks[0] === 2, state.clicks);
  check('C2 回查按商品 ID 判定 removed', r.ok && r.value.items[0].status === 'removed', r.value?.items);
}

// ===== D. 不在车内 =====
{
  const { page, state } = makePage({ live: [] });
  const r = await removeGoods(page, [PID1], { logger: { info() {} } });
  check('D1 不在车内 → already-present，不点任何按钮', r.ok && r.value.items[0].status === 'already-present' && state.clicks.length === 0, r.value?.items);
}

// ===== E. 序号越界 =====
{
  const { page, state } = makePage();
  const r = await removeGoods(page, ['7'], { logger: { info() {} } });
  check('E1 序号越界明确失败（不是「无需移出」）', r.ok === true && r.value.items[0].status === 'failed' && /超出/.test(r.value.items[0].message || ''), r.value?.items?.[0]);
  check('E2 越界不点任何按钮', state.clicks.length === 0);
}

// ===== F. 平台业务码非 0：必须报错，不能当成「购物车为空」=====
{
  const { page } = makePage({ bodyCode: 10001 });
  const r = await removeGoods(page, [PID1], { logger: { info() {} } });
  check('F1 非 0 业务码按失败返回（不再折叠成空列表）', r.ok === false, r);
  check('F2 报出平台原始原因', /风控拦截/.test(r.error?.message || '') || /平台/.test(r.error?.message || ''), r.error?.message);
}

// ===== G. 点击了但平台没真移出 =====
{
  const { page } = makePage({ removeWorks: false });
  const r = await removeGoods(page, ['1'], { logger: { info() {} } });
  check('G1 点击无效 → failed', r.ok && r.value.items[0].status === 'failed', r.value?.items?.[0]);
  check('G2 原因写明仍在车内', /仍在车内/.test(r.value.items[0].message || ''), r.value?.items?.[0]?.message);
}

// ===== H. 没有「移出」按钮 =====
{
  const { page, state } = makePage({ withRemoveButton: false });
  const r = await removeGoods(page, ['1'], { logger: { info() {} } });
  check('H1 找不到按钮 → failed 且说明', r.ok && r.value.items[0].status === 'failed' && /找不到/.test(r.value.items[0].message || ''), r.value?.items?.[0]);
  check('H2 不产生幽灵点击', state.clicks.length === 0);
}

// ===== I. 回查失败：不得断言"仍在车内"，必须交人工 =====
{
  const { page } = makePage({ recheckFails: true });
  const r = await removeGoods(page, ['1'], { logger: { info() {} } });
  check('I1 回查失败 → unknown-needs-check', r.value.items[0].status === 'unknown-needs-check', r.value?.items?.[0]);
  check('I2 不判 removed', r.value.items[0].status !== 'removed');
  check('I3 不判「仍在车内」', !/仍在车内/.test(r.value.items[0].message || ''));
  check('I4 明确要求人工确认', /人工确认/.test(r.value.items[0].message || ''), r.value?.items?.[0]?.message);
  check('I5 recheckFailed 透出', r.value.recheckFailed === true);
}

// ===== J. 参数校验 =====
{
  const { page } = makePage();
  const r1 = await removeGoods(page, [], {});
  check('J1 空输入被拒', r1.ok === false && /请提供/.test(r1.error.message));
  const r2 = await removeGoods(page, ['abc'], { logger: { info() {} } });
  check('J2 非数字被拒', r2.ok === false && /必须是数字/.test(r2.error.message), r2.error?.message);
  const r3 = await removeGoods(undefined, ['1'], {});
  check('J3 页面缺失被拒', r3.ok === false && /页面已关闭/.test(r3.error.message));
}

console.log('SUMMARY', pass, 'passed,', fail, 'failed');
process.exit(fail === 0 ? 0 : 1);
