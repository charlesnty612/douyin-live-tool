import { removeGoods } from '../miniapp/node/lib/shelf.mjs';

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
};

// 替身：复刻生产依赖形态（page.$ / $$ / dispatchEvent / listLive 的 page.evaluate）
function makeHandle({ text = '', disabled = false, children = {} } = {}) {
  const h = {
    _text: text, _disabled: disabled, clicked: 0,
    async textContent() { return h._text; },
    async isDisabled() { return h._disabled; },
    async dispatchEvent(ev) { if (ev === 'click') h.clicked += 1; return true; },
    async $(sel) { return (children[sel] || []).__single || null; },
    async $$(sel) { return (children[sel] || []).__list || []; },
    async inputValue() { return h._input || ''; },
  };
  return h;
}

// 场景构造：车内商品 101/202；101 有「移出」按钮，202 只有「更多」
function makePage({ live = ['101', '202'], withRemoveButton = true, removeWorks = true, recheckFails = false } = {}) {
  const state = { live: new Set(live), clicks: [], dialogs: 0, recheckFails: false };
  const mkItem = (id) => {
    const removeBtn = makeHandle({ text: '移出' });
    const moreBtn = makeHandle({ text: '更多' });
    const buttons = withRemoveButton ? [removeBtn, moreBtn] : [moreBtn];
    const action = makeHandle({ children: { button: { __list: buttons } } });
    const idInput = { inputValue: async () => String(id) };
    const item = makeHandle({
      children: {
        'div[class^="goodsAction"]': { __single: action },
        'div[class^="indexWrapper"] input': { __single: idInput },
      },
    });
    // 点击移出按钮 → 模拟平台真的把商品移出（可关闭以测回查失败）
    removeBtn.dispatchEvent = async (ev) => {
      if (ev !== 'click') return true;
      removeBtn.clicked += 1;
      state.clicks.push(id);
      if (removeWorks) state.live.delete(String(id));
      // 点击之后让回查接口失败：用于验证"回查失败"不会被说成"仍在车内"
      if (recheckFails) state.recheckFails = true;
      return true;
    };
    return item;
  };
  const items = [mkItem(101), mkItem(202)];
  const page = {
    isClosed: () => false,
    async $(sel) { return null; },
    async $$(sel) { return items; },
    async evaluate() {
      if (state.recheckFails) {
        return { status: 0, ok: false, body: { message: '网络请求失败或超时' } };
      }
      return { status: 200, ok: true, body: { data: { promotions: [...state.live].map(id => ({ promotion_id: id })) } } };
    },
  };
  return { page, state };
}

// listLive 的真实形状参考：shelf.mjs 内部用它回查，这里通过 page.evaluate 提供
// 1) 全部已在车外 → already-present，不点任何按钮
{
  const { page, state } = makePage({ live: [] });
  const r = await removeGoods(page, ['101'], { logger: { info() {} } });
  check('absent id -> already-present', r.ok && r.value.items[0].status === 'already-present', r.value?.items);
  check('no clicks when absent', state.clicks.length === 0);
}

// 2) 正常情况下真实点击 → 回查确认 → removed
{
  const { page, state } = makePage();
  const r = await removeGoods(page, ['101'], { logger: { info() {} } });
  check('clicked the real remove button', state.clicks.includes(101), state.clicks);
  check('recheck confirms removal', r.ok && r.value.items[0].status === 'removed', r.value?.items);
  check('currentLiveIds reflects removal', r.ok && !r.value.currentLiveIds.map(i => String(i.id)).includes('101'));
}

// 3) 点击了但平台没真移出 → 必须 failed，不得谎报成功
{
  const { page } = makePage({ removeWorks: false });
  const r = await removeGoods(page, ['101'], { logger: { info() {} } });
  check('click without effect -> failed', r.ok && r.value.items[0].status === 'failed', r.value?.items);
  check('failure carries a reason', /仍在车内/.test(r.value.items[0].message || ''), r.value?.items?.[0]);
}

// 4) 没有「移出」按钮 → failed 且说明原因（不是固定桩）
{
  const { page, state } = makePage({ withRemoveButton: false });
  const r = await removeGoods(page, ['101'], { logger: { info() {} } });
  check('missing remove button -> failed', r.ok && r.value.items[0].status === 'failed');
  check('reason mentions button', r.value.items[0].message.includes('找不到') && r.value.items[0].message.includes('按钮'), r.value?.items?.[0]);
  check('no phantom click', state.clicks.length === 0);
}

// 5) 参数校验：空/非法输入必须明确失败
{
  const { page } = makePage();
  const r1 = await removeGoods(page, [], {});
  check('empty ids rejected', r1.ok === false && /请提供/.test(r1.error.message));
  const r2 = await removeGoods(page, ['abc'], { logger: { info() {} } });
  check('non-numeric id rejected', r2.ok === false && /必须是数字/.test(r2.error.message), r2.error?.message);
  const r3 = await removeGoods(undefined, ['101'], {});
  check('missing page rejected', r3.ok === false && /页面已关闭/.test(r3.error.message));
}

// 6) 多处混合：已在车外 + 成功 + 找不到按钮，一次调用各自结论
{
  const { page } = makePage({ live: ['101', '202'], withRemoveButton: true, removeWorks: true });
  const r = await removeGoods(page, ['101', '999'], { logger: { info() {} } });
  check('mixed results kept per id', r.ok && r.value.items.length === 2, r.value?.items);
  const missing = r.value.items.find(i => i.id === '999');
  check('unknown id reported, not silently ok', missing && missing.status !== 'removed', missing);
}

// 7) 回查接口失败：不得断言"仍在车内"，必须报需人工核实
{
  const { page, state } = makePage({ recheckFails: true });
  const r = await removeGoods(page, ['101'], { logger: { info() {} } });
  check('clicked before recheck failure', state.clicks.includes(101), state.clicks);
  const item = r.value.items.find(i => i.id === '101');
  check('recheck failure is not reported as removed', item.status !== 'removed', item);
  check('recheck failure is not reported as 仍在车内', !/仍在车内/.test(item.message || ''), item);
  check('recheck failure asks for manual confirmation', item.status === 'unknown-needs-check' && /人工确认/.test(item.message || ''), item);
  check('recheckError surfaced for diagnosis', r.value.recheckFailed === true && /失败|超时/.test(r.value.recheckError || ''), r.value.recheckError);
}
// 8) 回查成功且商品还在：这才是"仍在车内"
{
  const { page } = makePage({ removeWorks: false });
  const r = await removeGoods(page, ['101'], { logger: { info() {} } });
  const item = r.value.items.find(i => i.id === '101');
  check('real recheck says still in cart', item.status === 'failed' && /仍在车内/.test(item.message), item);
  check('recheckFailed flag false when recheck succeeded', r.value.recheckFailed === false, r.value.recheckFailed);
}

console.log('SUMMARY', pass, 'passed,', fail, 'failed');
process.exit(fail === 0 ? 0 : 1);
