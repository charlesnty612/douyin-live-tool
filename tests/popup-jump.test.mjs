import { pickJumpTarget, performJump } from '../miniapp/node/lib/popup-jump.mjs';

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
};

const queue = [
  { id: 101, name: '商品A' },
  { id: 202, name: '商品B' },
  { id: 303, name: '商品C' },
];

// 1) 序号 → 队列项：必须真的取对应项，不能忽略 position
check('pos1 -> A', pickJumpTarget(queue, 1).value.item.id === 101);
check('pos2 -> B', pickJumpTarget(queue, 2).value.item.id === 202);
check('pos3 -> C', pickJumpTarget(queue, 3).value.item.id === 303);
check('index is 0-based', pickJumpTarget(queue, 2).value.index === 1);

// 2) 越界/非法必须失败，不得静默回退
check('pos0 rejected', pickJumpTarget(queue, 0).ok === false);
check('pos4 out of range', pickJumpTarget(queue, 4).ok === false);
check('non-integer rejected', pickJumpTarget(queue, 1.5).ok === false);
check('NaN rejected', pickJumpTarget(queue, NaN).ok === false);
check('empty queue rejected', pickJumpTarget([], 1).ok === false);
check('missing id rejected', pickJumpTarget([{ name: 'x' }], 1).ok === false);

// 3) 编排：真实调用 performPopup 用目标商品；与当前不同则先取消当前
{
  const calls = { popup: [], cancel: [] };
  const r = await performJump({
    queue, position: 2, currentIndex: 0, page: {}, signal: undefined,
    performPopup: async (_p, id) => { calls.popup.push(id); return { ok: true, value: true }; },
    cancelPopup: async (_p, id) => { calls.cancel.push(id); return { ok: true, value: true }; },
    emit: () => {}, accountId: 'default', logger: { warn() {} },
  });
  check('jump calls performPopup with target id', calls.popup.length === 1 && calls.popup[0] === 202, calls);
  check('jump cancels previous different item', calls.cancel.length === 1 && calls.cancel[0] === 101, calls);
  check('jump returns real position', r.ok === true && r.value.position === 2 && r.value.goodsId === 202, r.value);
}

// 4) 同商品点名：不取消自己
{
  const calls = { popup: [], cancel: [] };
  await performJump({
    queue, position: 2, currentIndex: 1, page: {}, signal: undefined,
    performPopup: async (_p, id) => { calls.popup.push(id); return { ok: true, value: true }; },
    cancelPopup: async (_p, id) => { calls.cancel.push(id); return { ok: true, value: true }; },
    emit: () => {}, accountId: 'default', logger: { warn() {} },
  });
  check('no self-cancel when same item', calls.cancel.length === 0, calls);
  check('still performs popup', calls.popup[0] === 202);
}

// 5) 真实失败必须透传（不能假报成功）
{
  const r = await performJump({
    queue, position: 3, currentIndex: -1, page: {}, signal: undefined,
    performPopup: async () => ({ ok: false, error: new Error('找不到讲解按钮') }),
    cancelPopup: async () => ({ ok: true, value: true }),
    emit: () => {}, accountId: 'default', logger: { warn() {} },
  });
  check('popup failure propagates', r.ok === false && /找不到讲解按钮/.test(r.error.message));
}

// 6) 取消上一个失败必须停止点名（P2-32）
// 平台可能把紧接着的点击当成「取消/切换」，继续点会给出「已点名」的假结论。
{
  let performed = null;
  const r = await performJump({
    queue, position: 1, currentIndex: 2, page: {}, signal: undefined,
    performPopup: async (_p, id) => { performed = id; return { ok: true, value: true }; },
    cancelPopup: async () => ({ ok: false, error: new Error('取消失败') }),
    emit: () => {}, accountId: 'default', logger: { warn() {} },
  });
  check('cancel failure stops the jump', r.ok === false && /取消当前讲解失败/.test(r.error.message), r.error?.message);
  check('no popup is performed after failed cancel', performed === null, performed);
}

// 6b) 取消成功时照常点名（证明上面不是因为点名整体失效）
{
  let performed = null;
  const r = await performJump({
    queue, position: 1, currentIndex: 2, page: {}, signal: undefined,
    performPopup: async (_p, id) => { performed = id; return { ok: true, value: true }; },
    cancelPopup: async () => ({ ok: true, value: true }),
    emit: () => {}, accountId: 'default', logger: { warn() {} },
  });
  check('cancel success lets the jump proceed', r.ok === true && performed === 101, { performed, ok: r.ok });
}

console.log('SUMMARY', pass, 'passed,', fail, 'failed');
process.exit(fail === 0 ? 0 : 1);
