import { AIReplyEngine } from '../miniapp/node/lib/ai-reply.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
};

// ---- 1) applyPersisted：配置真实恢复，但绝不自动运行 ----
{
  const engine = new AIReplyEngine({ agent: null, logger: { warn() {} }, emit() {}, send: async () => ({ ok: true }) });
  const saved = {
    enabled: true,                       // 上次是开着的
    autoSend: true,
    prompt: '你是客服，回答简短',
    triggerKeywords: ['价格', '多少钱'],
    excludeKeywords: ['退款'],
    perMinute: 12,
    maxConcurrent: 2,
    model: { providerId: 'minimax', modelId: 'MiniMax-M3.1-Flash' },
  };
  engine.applyPersisted(saved);
  const snap = engine.snapshot();
  check('prompt restored', snap.prompt === '你是客服，回答简短', snap.prompt);
  check('triggerKeywords restored', snap.triggerKeywords.length === 2 && snap.triggerKeywords[0] === '价格');
  check('excludeKeywords restored', snap.excludeKeywords[0] === '退款');
  check('perMinute restored', snap.perMinute === 12, snap.perMinute);
  check('model restored as object', snap.model && snap.model.providerId === 'minimax' && snap.model.modelId === 'MiniMax-M3.1-Flash');
  check('autoSend preference restored', snap.autoSend === true, snap.autoSend);
  check('must NOT auto-run after restore', snap.running === false && snap.enabled === false, { running: snap.running, enabled: snap.enabled });
}

// ---- 2) 非法/异常持久化数据不应崩溃，也不应打开运行 ----
{
  const engine = new AIReplyEngine({ agent: null, logger: { warn() {} }, emit() {}, send: async () => ({ ok: true }) });
  engine.applyPersisted({ prompt: 123, triggerKeywords: 'not-array', model: '[object Object]', perMinute: -5 });
  const snap = engine.snapshot();
  check('bad prompt ignored', snap.prompt === '', snap.prompt);
  check('bad keywords ignored', Array.isArray(snap.triggerKeywords) && snap.triggerKeywords.length === 0);
  check('bad model falls back to null', snap.model === null, snap.model);
  check('bad perMinute ignored', snap.perMinute === 6, snap.perMinute);
  check('still not running', snap.running === false);
}

// ---- 3) 通过 domain 读写：单层存储 + init 回灌（真实 Store 落地文件）----
{
  const dataDir = path.join(os.tmpdir(), 'ai-config-test-' + Date.now());
  await fs.mkdir(dataDir, { recursive: true });
  const { DouyinDomain } = await import('../miniapp/node/lib/domain.mjs');

  const d1 = new DouyinDomain({ dataDir, logger: { info() {}, warn() {}, error() {} }, emit() {}, agent: null });
  await d1.init();
  const r1 = await d1.aiSetConfig({
    prompt: '旧提示词', triggerKeywords: ['a'], excludeKeywords: [], perMinute: 9,
    model: { providerId: 'minimax', modelId: 'MiniMax-M3' }, autoSend: true,
  });
  check('save ok', r1.ok === true);
  const saved = JSON.parse(await fs.readFile(path.join(dataDir, 'state.json'), 'utf8'));
  check('single-level storage (no configs.ai.ai)', saved.configs && saved.configs.ai && !('ai' in saved.configs.ai), Object.keys(saved.configs.ai || {}));
  check('persisted prompt is the value itself', saved.configs.ai.prompt === '旧提示词', saved.configs.ai.prompt);
  check('persisted model is an object', saved.configs.ai.model && saved.configs.ai.model.modelId === 'MiniMax-M3');
  await d1.runtime.dispose();

  // 重新打开：配置必须真实恢复，但运行态必须是停止
  const d2 = new DouyinDomain({ dataDir, logger: { info() {}, warn() {}, error() {} }, emit() {}, agent: null });
  await d2.init();
  const snap = d2.snapshot().ai;
  check('config restored on reopen', snap.prompt === '旧提示词', snap.prompt);
  check('keywords restored on reopen', snap.triggerKeywords[0] === 'a');
  check('model restored on reopen', snap.model && snap.model.modelId === 'MiniMax-M3');
  check('reopen restores autoSend', snap.autoSend === true, snap.autoSend);
  check('reopen keeps tasks stopped', snap.running === false && snap.enabled === false, { running: snap.running, enabled: snap.enabled });
  check('runtime tasks all stopped', Object.values(d2.snapshot().runtime.tasks).every(s => s === 'stopped'));
  await d2.runtime.dispose();
  await fs.rm(dataDir, { recursive: true, force: true });
}

console.log('SUMMARY', pass, 'passed,', fail, 'failed');
process.exit(fail === 0 ? 0 : 1);
