import { AIReplyEngine } from '../miniapp/node/lib/ai-reply.mjs';

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
};
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

// 可控完成时序：生成挂起，直到测试放行
function makeGatedAgent() {
  const state = { pending: [], calls: [] };
  const agent = {
    run: (input, opts) => {
      state.calls.push({ input, hasSignal: Boolean(opts?.signal), aborted: Boolean(opts?.signal?.aborted) });
      return new Promise((resolve, reject) => {
        state.pending.push({ resolve, reject });
        opts?.signal?.addEventListener?.('abort', () => {
          state.abortedOnAbort = true;
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    },
  };
  return { agent, state };
}

function makeEngine(agent) {
  const sends = [];
  const engine = new AIReplyEngine({
    agent,
    logger: { warn() {}, info() {}, error() {} },
    emit() {},
    send: async (content) => { sends.push(content); return { ok: true, value: true }; },
  });
  return { engine, sends };
}

// 1) 生成途中停止 → 最终发送次数必须为 0
{
  const { agent, state } = makeGatedAgent();
  const { engine, sends } = makeEngine(agent);
  engine.setConfig({ autoSend: true, prompt: '', triggerKeywords: [], excludeKeywords: [], perMinute: 30 });
  engine.start();

  const p = engine.onComment({ content: '这个多少钱', nick_name: '小王' });
  await flush();                       // 让 generate 真正进入 await agent.run
  check('generation in flight', state.calls.length === 1);

  engine.stop();                       // 用户停止
  check('abort signal passed to agent', state.calls[0].hasSignal === true);
  check('controller aborted on stop', state.abortedOnAbort === true);

  // 放行（模拟忽略取消、照样返回文本的“不听话”实现）——仍不得发送
  state.pending.forEach(x => x.resolve({ sessionId: 's', status: 'done', text: '十八块' }));
  await p;
  check('no auto-send after stop', sends.length === 0, { sends });

  const snap = engine.snapshot();
  check('stopped reflected in snapshot', snap.running === false);
  check('skipped counter moved', snap.stats.skipped >= 1, snap.stats);
}

// 2) 停止后在途生成不得落成候选
{
  const { agent, state } = makeGatedAgent();
  const { engine, sends } = makeEngine(agent);
  engine.setConfig({ autoSend: false, prompt: '', triggerKeywords: [], excludeKeywords: [], perMinute: 30 });
  engine.start();
  const p = engine.onComment({ content: '在吗', nick_name: '小李' });
  await flush();
  engine.stop();
  state.pending.forEach(x => x.resolve({ sessionId: 's', status: 'done', text: '在的' }));
  await p;
  check('no pending candidate after stop', engine.snapshot().pending.length === 0);
  check('still no send', sends.length === 0);
}

// 2b) 停止后人工确认也不得发送：必须用「真实存在」的候选验证，
// 否则命中的是「候选不存在」而不是「已停止」，等于没验证停止拦截。
{
  const { agent, state } = makeGatedAgent();
  const { engine, sends } = makeEngine(agent);
  engine.setConfig({ autoSend: false, prompt: '', triggerKeywords: [], excludeKeywords: [], perMinute: 30 });
  engine.start();
  const p = engine.onComment({ content: '在吗', nick_name: '小李' });
  await flush();
  state.pending.forEach(x => x.resolve({ sessionId: 's', status: 'done', text: '在的' }));
  await p;
  const cand = engine.snapshot().pending[0];
  check('candidate exists before stop', Boolean(cand && cand.id), engine.snapshot().pending.length);
  engine.stop();
  const r = await engine.confirm(cand.id);
  check('confirm blocked while stopped', r.ok === false && /已停止/.test(r.error.message), r.error?.message);
  check('candidate not silently consumed', engine.snapshot().pending.length === 1);
  check('still no send', sends.length === 0);
}

// 3) 正常路径：不停就照常发送（证明上面的断言不是因为功能失效）
{
  const { agent, state } = makeGatedAgent();
  const { engine, sends } = makeEngine(agent);
  engine.setConfig({ autoSend: true, prompt: '', triggerKeywords: [], excludeKeywords: [], perMinute: 30 });
  engine.start();
  const p = engine.onComment({ content: '有货吗', nick_name: '小张' });
  await flush();
  state.pending.forEach(x => x.resolve({ sessionId: 's', status: 'done', text: '有货' }));
  await p;
  check('normal path still sends', sends.length === 1, { sends });
  check('sent counter moved', engine.snapshot().stats.sent === 1);
}

// 4) 停止后重启：新代次可以继续工作
{
  const { agent, state } = makeGatedAgent();
  const { engine, sends } = makeEngine(agent);
  engine.setConfig({ autoSend: true, prompt: '', triggerKeywords: [], excludeKeywords: [], perMinute: 30 });
  engine.start();
  engine.stop();
  check('generation increased on stop', engine.snapshot().generation >= 2);
  engine.start();
  check('restart sets running', engine.snapshot().running === true);
  const p = engine.onComment({ content: '多少钱', nick_name: '小赵' });
  await flush();
  state.pending[state.pending.length - 1].resolve({ sessionId: 's', status: 'done', text: '二十' });
  await p;
  check('works again after restart', sends.length === 1, { sends });
}

// 5) Agent 忽略取消信号、照常返回文本：必须靠 await 后的代次复查挡住发送
{
  const state = { pending: [] };
  const agent = {
    // 故意不监听 signal：立刻/稍后照常 resolve
    run: (input) => new Promise((resolve) => { state.pending.push(resolve); }),
  };
  const sends = [];
  const engine = new AIReplyEngine({
    agent,
    logger: { warn() {}, info() {}, error() {} },
    emit() {},
    send: async (c) => { sends.push(c); return { ok: true, value: true }; },
  });
  engine.setConfig({ autoSend: true, prompt: '', triggerKeywords: [], excludeKeywords: [], perMinute: 30 });
  engine.start();
  const p = engine.onComment({ content: '能便宜吗', nick_name: '小周' });
  await flush();
  engine.stop();
  // 停止后这个“不听话”的 Agent 仍返回文本
  state.pending.forEach(fn => fn({ sessionId: 's', status: 'done', text: '便宜五块' }));
  await p;
  check('ignoring-abort agent cannot send after stop', sends.length === 0, { sends });
  check('ignoring-abort result is discarded', engine.snapshot().pending.length === 0);
}

console.log('SUMMARY', pass, 'passed,', fail, 'failed');
process.exit(fail === 0 ? 0 : 1);
