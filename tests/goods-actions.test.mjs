// 商品卡片操作区回归（P2-03 / P2-01 / P2-02）：
//   1) 「讲解」按钮必须按文案在操作区里找，不能盲取第一个 button（首个可能是「更多」）；
//   2) 商品卡片查找在第一个选择器返回空数组时要回退第二个；
//   3) 商品列表里出现超长编号时不得静默折叠成「购物车为空」。
import { togglePopup, closePopup, findGoodsItem, fetchGoodsList, SELECTORS, TEXTS } from '../miniapp/node/lib/douyin-dom.mjs';

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
};

function makeButton(text, onClick) {
  let cur = text;
  return {
    get text() { return cur; },
    clicked: 0,
    async textContent() { return cur; },
    async isDisabled() { return false; },
    async dispatchEvent(ev) {
      if (ev !== 'click') return true;
      this.clicked += 1;
      if (onClick) cur = onClick(cur);
      return true;
    },
  };
}

// 卡片：操作区里第一个按钮是「更多」，讲解按钮在第二个
function makeCard({ buttons, seq = 1, title = '商品A' } = {}) {
  const action = { $$: async () => buttons };
  return {
    async $(sel) {
      if (sel === SELECTORS.GOODS_ACTION) return action;
      if (sel === SELECTORS.GOODS_ID_INPUT) return { inputValue: async () => String(seq) };
      if (sel === '[class*="title"], [class*="name"]') return { textContent: async () => title };
      return null;
    },
    async $$(sel) { return sel === 'button' ? buttons : []; },
  };
}

try {
  // ===== 1. 首个按钮是「更多」时仍要命中「讲解」=====
  {
    const more = makeButton('更多');
    const talk = makeButton(TEXTS.POPUP, () => TEXTS.POPUP_CANCEL);
    const card = makeCard({ buttons: [more, talk] });
    const r = await togglePopup({}, card);
    check('1.1 讲解成功（命中第二个按钮）', r.ok === true, r.error?.message);
    check('1.2 没有误点「更多」', more.clicked === 0, more.clicked);
    check('1.3 点的是「讲解」', talk.clicked === 1, talk.clicked);
  }

  // ===== 2. 已在讲解（取消讲解）时绝不反点 =====
  {
    const more = makeButton('更多');
    const cancelBtn = makeButton(TEXTS.POPUP_CANCEL);
    const card = makeCard({ buttons: [more, cancelBtn] });
    const r = await togglePopup({}, card);
    check('2.1 已是取消讲解态 → 直接成功不点击', r.ok === true && cancelBtn.clicked === 0, { ok: r.ok, clicked: cancelBtn.clicked });
  }

  // ===== 3. 操作区里没有讲解按钮：明确失败，不点别的按钮 =====
  {
    const more = makeButton('更多');
    const edit = makeButton('编辑');
    const card = makeCard({ buttons: [more, edit] });
    const r = await togglePopup({}, card);
    check('3.1 找不到讲解按钮 → 失败', r.ok === false && r.error.name === 'ElementNotFoundError', r.error?.name);
    check('3.2 没有任何误点', more.clicked === 0 && edit.clicked === 0, { more: more.clicked, edit: edit.clicked });
  }

  // ===== 4. 取消讲解同样按文案定位 =====
  {
    const more = makeButton('更多');
    const cancelBtn = makeButton(TEXTS.POPUP_CANCEL);
    const card = makeCard({ buttons: [more, cancelBtn] });
    const r = await closePopup({}, card);
    check('4.1 取消讲解命中正确按钮', r.ok === true && cancelBtn.clicked === 1, { ok: r.ok, clicked: cancelBtn.clicked });
    check('4.2 没点「更多」', more.clicked === 0);
  }

  // ===== 5. findGoodsItem：第一个选择器空数组时回退第二个 =====
  {
    const card = makeCard({ seq: 7 });
    const page = {
      isClosed: () => false,
      // 第一个候选选择器永远返回空，第二个才有数据（改版后的真实情形）
      async $$(sel) { return sel === SELECTORS.GOODS_ITEM[1] ? [card] : []; },
      async $() { return null; },
    };
    const r = await findGoodsItem(page, null, 7);
    check('5.1 回退第二个选择器并找到商品', r.ok === true, r.error?.message);
  }

  // ===== 6. fetchGoodsList：序号是安全整数，超长编号如实说明 =====
  {
    const mk = (raw, title) => ({
      async $(sel) {
        if (sel === SELECTORS.GOODS_ID_INPUT) return { inputValue: async () => raw };
        if (sel === '[class*="title"], [class*="name"]') return { textContent: async () => title };
        return null;
      },
    });
    const page = {
      isClosed: () => false,
      async $() { return null; },
      async $$() { return [mk('1', '甲'), mk('2', '乙')]; },
    };
    const r = await fetchGoodsList(page);
    check('6.1 正常列表返回 seq', r.ok === true && r.value.items.map(i => i.seq).join(',') === '1,2', r.value?.items);
    check('6.2 id 与 seq 一致（兼容旧调用方）', r.value.items.every(i => i.id === i.seq));
  }
  {
    const page = {
      isClosed: () => false,
      async $() { return null; },
      async $$() { return [{ async $(sel) { return sel === SELECTORS.GOODS_ID_INPUT ? { inputValue: async () => '3700000000000001234' } : null; } }]; },
    };
    const r = await fetchGoodsList(page);
    check('6.3 超长编号不折叠成「购物车为空」', r.ok === false && r.error.name === 'GoodsListUnreadableError', r.error?.name);
    check('6.4 错误里说明是编号超出序号范围', /序号范围/.test(r.error.message || ''), r.error?.message);
  }
} catch (e) {
  check('用例执行未抛异常', false, String(e && e.stack));
}

console.log('SUMMARY', pass, 'passed,', fail, 'failed');
process.exit(fail === 0 ? 0 : 1);
