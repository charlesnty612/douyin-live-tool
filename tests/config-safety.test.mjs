// Phase 4 回归：配置「先校验后保存」与「运行中不静默覆盖」。
// 覆盖 P1-03 / P2-25 / P2-30 的服务端契约（表单回填在 client-account 用例里覆盖）。
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { start } from '../miniapp/node/server.mjs';
import { ok } from '../miniapp/node/lib/result.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');

let pass = 0;
const fails = [];
const check = (name, cond, detail) => {
  if (cond) { pass++; return; }
  fails.push(name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
};

const fakePage = (tag) => ({
  tag, isClosed: () => false, on() {}, off() {},
  evaluate: async () => ({ readyState: 'complete', hasBody: true }),
  async $() { return null; }, async $$() { return []; },
});
const seed = (domain, key) => {
  const s = { tag: key, page: fakePage(key), context: { isClosed: () => false, on() {}, async close() {} }, userDataDir: 'stub:' + key };
  domain.runtime.contexts.set(key, s);
  return s;
};
const deps = {
  connectPage: async () => ok(true), login: async () => ok(true), getAccountName: async () => ok('acc'),
  isLive: async () => ok(false), performPopup: async () => ok(true), cancelPopup: async () => ok(true),
  fetchGoodsList: async () => ok({ items: [], skipped: 0 }), postComment: async () => ok(false),
  startControlListener: () => () => {}, startCompassListener: async () => ok({ stop: async () => {} }),
  listAvailable: async () => ok([]), listLive: async () => ok([]), addGoods: async () => ok({ items: [] }),
  removeGoods: async () => ok({ items: [] }), previewRedPacket: async () => ok({ identity: 'x', amount: 1, count: 1 }),
  sendRedPacket: async () => ok({}),
};

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-cfg-'));
const app = await start({
  listen: { port: 0, host: '127.0.0.1' }, dataDir: tmpRoot,
  logger: { info() {}, warn() {}, error() {} },
  signal: new AbortController().signal, pluginRoot: PLUGIN_ROOT, agent: null,
});
const { port, domain } = app;
domain.deps = deps;
domain.runtime.getSession = async (sk) => ok(seed(domain, sk));
const post = (p, body) => new Promise((resolve, reject) => {
  const data = JSON.stringify(body);
  const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: p,
    headers: { 'content-type': 'application/json', 'x-miniapp-request': '1', 'content-length': Buffer.byteLength(data) } }, (res) => {
    let buf = ''; res.setEncoding('utf8');
    res.on('data', (c) => { buf += c; });
    res.on('end', () => { let j = null; try { j = JSON.parse(buf); } catch {} resolve({ status: res.statusCode, body: j }); });
  });
  req.on('error', reject);
  req.write(data); req.end();
});
const savedCfg = () => domain.state.configs['talent::a'] || {};

try {
  await post('/api/connect', { identity: 'talent', accountId: 'a' });

  // ===== 1. 坏配置不落盘 =====
  {
    const r = await post('/api/popup/start', { identity: 'talent', accountId: 'a', config: { goodsItems: [], goodsSequences: [] } });
    check('1.1 空商品队列被拒', r.status === 400, r.body);
    check('1.2 坏配置没有写盘（旧实现会先保存再校验）', savedCfg().popup === undefined, savedCfg());
  }
  {
    const r = await post('/api/comment/start', { identity: 'talent', accountId: 'a', config: { messages: [{ content: '   ' }] } });
    check('1.3 全空白话术被拒', r.status === 400 && /at least|至少一条/i.test(String(r.body?.error)), r.body);
    check('1.4 空白话术没有写盘', savedCfg().comment === undefined, savedCfg());
  }

  // ===== 2. 合法配置先保存后启动 =====
  {
    const r = await post('/api/popup/start', {
      identity: 'talent', accountId: 'a',
      config: { loopMode: 'sequential', displayMs: 3000, gapMs: 500, goodsItems: [{ id: 1, name: 'A' }] },
    });
    check('2.1 合法配置启动成功', r.status === 200, r.body);
    check('2.2 配置已写盘', savedCfg().popup && savedCfg().popup.displayMs === 3000, savedCfg().popup);
  }

  // ===== 3. 运行中改配置必须被拒（不静默覆盖）=====
  {
    const r = await post('/api/popup/start', {
      identity: 'talent', accountId: 'a',
      config: { loopMode: 'random', displayMs: 9000, gapMs: 0, goodsItems: [{ id: 2, name: 'B' }] },
    });
    check('3.1 运行中启动被 409 TASK_RUNNING 拒绝', r.status === 409 && r.body?.code === 'TASK_RUNNING', r.body);
    check('3.2 明确提示本次未保存', /未保存/.test(String(r.body?.error)), r.body?.error);
    check('3.3 运行中配置未被覆盖', savedCfg().popup.displayMs === 3000 && savedCfg().popup.loopMode === 'sequential', savedCfg().popup);
  }

  // ===== 4. 停止后可以改配置并真正生效 =====
  {
    const stop = await post('/api/task/stop', { identity: 'talent', accountId: 'a', type: 'popup' });
    check('4.1 停止成功', stop.status === 200 && stop.body?.data?.status === 'stopped', stop.body);
    const r = await post('/api/popup/start', {
      identity: 'talent', accountId: 'a',
      config: { loopMode: 'random', displayMs: 9000, gapMs: 0, goodsItems: [{ id: 2, name: 'B' }] },
    });
    check('4.2 停止后新配置可启动', r.status === 200, r.body);
    check('4.3 新配置已写盘', savedCfg().popup.displayMs === 9000 && savedCfg().popup.loopMode === 'random', savedCfg().popup);
    await post('/api/task/stop', { identity: 'talent', accountId: 'a', type: 'popup' });
  }

  // ===== 5. 自动发言同样：运行中拒绝覆盖，停止后可改 =====
  {
    const first = await post('/api/comment/start', {
      identity: 'talent', accountId: 'a',
      config: { messages: [{ content: '第一版' }], scheduler: { interval: 6000 } },
    });
    check('5.1 发言启动成功', first.status === 200, first.body);
    const second = await post('/api/comment/start', {
      identity: 'talent', accountId: 'a',
      config: { messages: [{ content: '第二版' }], scheduler: { interval: 7000 } },
    });
    check('5.2 运行中改发言配置被 409 拒绝', second.status === 409 && second.body?.code === 'TASK_RUNNING', second.body);
    check('5.3 旧话术未被覆盖', savedCfg().comment.messages[0].content === '第一版', savedCfg().comment?.messages);
    await post('/api/task/stop', { identity: 'talent', accountId: 'a', type: 'comment' });
    const third = await post('/api/comment/start', {
      identity: 'talent', accountId: 'a',
      config: { messages: [{ content: '第二版' }], scheduler: { interval: 7000 } },
    });
    check('5.4 停止后可改', third.status === 200, third.body);
    check('5.5 新话术已写盘', savedCfg().comment.messages[0].content === '第二版', savedCfg().comment?.messages);
    await post('/api/task/stop', { identity: 'talent', accountId: 'a', type: 'comment' });
  }
} finally {
  try { await app.dispose(); } catch {}
  try { await fs.rm(tmpRoot, { recursive: true, force: true }); } catch {}
}

console.log('SUMMARY', pass, 'passed,', fails.length, 'failed');
for (const f of fails) console.log('  FAIL', f);
process.exit(fails.length ? 1 : 0);
