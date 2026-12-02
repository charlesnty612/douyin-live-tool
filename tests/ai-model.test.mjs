import { normalizeModelSelection, AIReplyEngine } from '../miniapp/node/lib/ai-reply.mjs';

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
};

// 1) 校验函数：字符串一律拒绝（这是 [object Object] 缺陷的防复现断言）
check('reject string', normalizeModelSelection('[object Object]').ok === false);
check('reject empty object', normalizeModelSelection({}).ok === false);
check('reject array', normalizeModelSelection([]).ok === false);
check('null -> null', normalizeModelSelection(null).ok === true && normalizeModelSelection(null).value === null);
const good = normalizeModelSelection({ providerId: 'minimax', modelId: 'MiniMax-M3.1-Flash', variant: 'thinking', thinking: { effort: 'high' } });
check('accept object', good.ok === true && good.value.providerId === 'minimax' && good.value.modelId === 'MiniMax-M3.1-Flash');
check('keep variant', good.value.variant === 'thinking');
check('keep thinking', good.value.thinking.effort === 'high');
const bare = normalizeModelSelection({ providerId: 'minimax', modelId: 'M3' });
check('bare selection has no extra keys', bare.ok === true && Object.keys(bare.value).join(',') === 'providerId,modelId');

// 2) 引擎：默认不传 model；选了模型就传对象（不是字符串）
const calls = [];
const fakeAgent = { run: async (input) => { calls.push(input); return { sessionId: 's1', status: 'done', text: '你好呀' }; } };
const mk = () => new AIReplyEngine({ agent: fakeAgent, logger: { warn() {} }, emit() {}, send: async () => ({ ok: true }) });

const e1 = mk();
const r1 = await e1.generate({ content: '这个多少钱', nick_name: '小王' });
check('generate ok', r1.ok === true && r1.value === '你好呀');
check('no model by default', calls[0].model === undefined);

calls.length = 0;
const e2 = mk();
e2.setConfig({ model: { providerId: 'minimax', modelId: 'MiniMax-M3.1-Flash' } });
const r2 = await e2.generate({ content: '在吗', nick_name: '小李' });
check('generate with model ok', r2.ok === true);
check('model passed as object', calls[0].model && typeof calls[0].model === 'object' && calls[0].model.providerId === 'minimax' && calls[0].model.modelId === 'MiniMax-M3.1-Flash');
check('first turn has no sessionId', calls[0].sessionId === undefined);
// 同一引擎第二次调用必须复用会话，避免每条评论新开会话
await e2.generate({ content: '第二句', nick_name: '小李' });
check('sessionId reused on second turn', calls[1].sessionId === 's1', { got: calls[1].sessionId });

// 3) setConfig 必须拒绝非法模型而不是静默忽略
const e3 = mk();
let threw = null;
try { e3.setConfig({ model: '[object Object]' }); } catch (err) { threw = err.message; }
check('setConfig rejects string model', typeof threw === 'string' && threw.includes('不接受字符串'));
check('config unchanged after rejection', e3.snapshot().model === null);

// 4) 清空模型回到 Host 默认
const e4 = mk();
e4.setConfig({ model: { providerId: 'a', modelId: 'b' } });
e4.setConfig({ model: null });
check('model clearable', e4.snapshot().model === null);

// 5) Agent 返回空文本必须失败，不得编造文案
const e5 = new AIReplyEngine({ agent: { run: async () => ({ status: 'done', text: '   ' }) }, logger: { warn() {} }, emit() {}, send: async () => ({ ok: true }) });
const r5 = await e5.generate({ content: 'x', nick_name: 'y' });
check('empty text fails', r5.ok === false && /未返回可用文本/.test(r5.error.message));

console.log('SUMMARY', pass, 'passed,', fail, 'failed');
process.exit(fail === 0 ? 0 : 1);
