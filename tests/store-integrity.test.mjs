// Phase 1 回归：状态存档可靠性（并发/损坏/形状）、账号目录隔离、清除原子序。
// 全程用临时 dataDir 与替身，不接触真实抖音页面、不写仓库。
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Store, defaultState } from '../miniapp/node/lib/store.mjs';
import { DouyinDomain } from '../miniapp/node/lib/domain.mjs';
import { ok, fail } from '../miniapp/node/lib/result.mjs';
import { profileDirName, BrowserRuntime } from '../miniapp/node/lib/browser-runtime.mjs';

let pass = 0;
const fails = [];
const check = (name, cond, detail) => {
  if (cond) { pass++; return; }
  fails.push(name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
};
const eq = (name, actual, expected) => check(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected });

const noopLogger = { info() {}, warn() {}, error() {} };
const baseDeps = () => ({
  connectPage: async () => ok(true),
  login: async () => ok(true),
  getAccountName: async () => ok('acc'),
  isLive: async () => ok(false),
  performPopup: async () => ok(true),
  cancelPopup: async () => ok(true),
  fetchGoodsList: async () => ok({ items: [], skipped: 0 }),
  postComment: async () => ok(false),
  startControlListener: () => () => {},
  startCompassListener: async () => ok({ stop: async () => {} }),
  listAvailable: async () => ok([]),
  listLive: async () => ok([]),
  addGoods: async () => ok({ items: [] }),
  removeGoods: async () => ok({ items: [] }),
  previewRedPacket: async () => ok({ identity: 'x', amount: 1, count: 1 }),
  sendRedPacket: async () => ok({}),
});

const roots = [];
const newDomain = async (dataDir) => {
  const d = new DouyinDomain({ dataDir, logger: noopLogger, emit() {}, agent: null, deps: { ...baseDeps(), platform: 'win32' } });
  await d.init();
  return d;
};

try {
  // ===== 1. 30 路并发写：不报 ENOENT、最终文件可解析 =====
  {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-store-'));
    roots.push(dir);
    const store = new Store(dir);
    const results = await Promise.allSettled(
      Array.from({ length: 30 }, (_, i) => store.write({ n: i, accounts: [], configs: {}, listenerState: {} })),
    );
    const rejected = results.filter((r) => r.status === 'rejected');
    check('1.1 并发写无异常（旧实现 26 次 ENOENT）', rejected.length === 0, rejected.map((r) => String(r.reason)).slice(0, 3));
    const raw = await fs.readFile(path.join(dir, 'state.json'), 'utf8');
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch (e) { parsed = { parseError: String(e) }; }
    check('1.2 最终状态文件是完整 JSON（不是交错半截）', parsed && typeof parsed.n === 'number', parsed);
    const leftovers = (await fs.readdir(dir)).filter((f) => f.endsWith('.tmp'));
    eq('1.3 没有残留临时文件', leftovers, []);
  }

  // ===== 2. 损坏状态：备份 .corrupt-<ts> 并正常启动，不静默覆盖 =====
  {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-corrupt-'));
    roots.push(dir);
    await fs.writeFile(path.join(dir, 'state.json'), '{"accounts": [1, 2', 'utf8');
    const store = new Store(dir);
    const loaded = await store.load();
    check('2.1 截断 JSON 被判为损坏', loaded.corrupt === true && typeof loaded.reason === 'string', loaded);
    const files = await fs.readdir(dir);
    check('2.2 原文件被备份为 .corrupt-<ts>', files.some((f) => f.startsWith('state.json.corrupt-')), files);
    eq('2.3 返回默认空状态', loaded.state, defaultState());

    // 上一次 load 已把坏文件改名备份；这里再写一份坏文件，验证「启动时」同一条路径
    await fs.writeFile(path.join(dir, 'state.json'), '{"configs": {', 'utf8');
    const d = await newDomain(dir);
    check('2.4 损坏文件后 domain.init 正常启动', Array.isArray(d.state.accounts) && d.state.runtime.connected === false, { accounts: d.state.accounts });
    check('2.5 损坏原因进入界面可见的历史提示',
      /损坏/.test(String(d.state.runtime.lastErrorHistory || '')) && /corrupt-/.test(String(d.state.runtime.lastErrorHistory || '')),
      d.state.runtime.lastErrorHistory);
    await d.dispose();
  }

  // ===== 3. 合法 JSON 但形状非法（null / 数组 / 奇怪元素）不得崩溃 =====
  {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-shape-'));
    roots.push(dir);
    await fs.writeFile(path.join(dir, 'state.json'), 'null', 'utf8');
    const d = await newDomain(dir);
    check('3.1 state=null 不抛 TypeError 且能启动', Array.isArray(d.state.accounts), d.state.accounts);
    check('3.2 null 状态被备份', (await fs.readdir(dir)).some((f) => f.startsWith('state.json.corrupt-')));
    await d.dispose();

    const dir2 = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-shape2-'));
    roots.push(dir2);
    await fs.writeFile(path.join(dir2, 'state.json'), JSON.stringify({
      accounts: [null, 'x', { id: 'a', identity: 'talent', name: 5 }, { id: 'a', identity: 'talent' }, { id: '', identity: 'talent' }],
      configs: { 'talent::a': { comment: { messages: [] } }, bad: 'not-object', 'talent::b': null },
      runtime: { tasks: { 'talent::a:popup': 'running', bogus: 7 }, connected: 'yes' },
      listenerState: { recent: [{ content: 'ok' }, null, 'bad'] },
    }), 'utf8');
    const d2 = await newDomain(dir2);
    eq('3.3 accounts 过滤非法项并按身份+id 去重', d2.state.accounts.map((a) => a.id), ['a']);
    eq('3.4 configs 只保留对象值', Object.keys(d2.state.configs).sort(), ['talent::a']);
    eq('3.5 tasks 只保留字符串状态', Object.keys(d2.state.runtime.tasks), ['talent::a:popup']);
    eq('3.6 runtime.connected 非法值回落 false', d2.state.runtime.connected, false);
    eq('3.7 listenerState.recent 只保留对象', d2.state.listenerState.recent.length, 1);
    await d2.dispose();
  }

  // ===== 4. 账号目录隔离：不同 accountId 永不碰撞 =====
  {
    const ids = ['a/b', 'a_b', '达人A', '达人B', '中文账号', 'default'];
    const dirs = ids.map((id) => profileDirName(id));
    eq('4.1 目录名两两不同', new Set(dirs).size, ids.length);
    check('4.2 目录名带可读前缀 + hash 后缀', dirs[0].startsWith('a_b__') && dirs.every((d) => /__[0-9a-f]{12}$/.test(d)), dirs);
    check('4.3 纯中文账号回落到 acct 前缀（不再是一串下划线）', dirs[4].startsWith('acct__'), dirs[4]);
    const rt = new BrowserRuntime({ dataDir: path.join(os.tmpdir(), 'dylt-profiles-' + Date.now()), logger: noopLogger });
    const p1 = rt.userDataDir('a/b');
    const p2 = rt.userDataDir('a_b');
    check('4.4 userDataDir 路径不碰撞', p1 !== p2, { p1, p2 });
    check('4.5 都在 browser-profiles 下', p1.includes('browser-profiles') && p2.includes('browser-profiles'));
  }

  // ===== 5. 单账号清除：删盘失败保留账号记录与配置（可重试） =====
  {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-purge-'));
    roots.push(dir);
    const d = await newDomain(dir);
    d.state.runtime.identity = 'talent';
    d.state.runtime.accountId = 'acc1';
    d.state.runtime.connected = true;
    d.state.accounts.push({ id: 'acc1', identity: 'talent', platform: 'douyin', name: '旧号' });
    d.state.configs['talent::acc1'] = { comment: { messages: [{ content: 'x' }] } };
    d.runtime.purgeAccount = async () => fail(new Error('目录被占用'));
    const r = await d.purgeAccount('talent', 'acc1');
    check('5.1 删盘失败时返回失败', r.ok === false && /占用/.test(r.error.message), r);
    check('5.2 账号记录保留', d.state.accounts.some((a) => a.id === 'acc1' && a.identity === 'talent'), d.state.accounts);
    check('5.3 标记 purgeFailed 供重试', Boolean(d.state.accounts[0].purgeFailed), d.state.accounts[0]);
    check('5.4 配置未被删除', Boolean(d.state.configs['talent::acc1']), Object.keys(d.state.configs));
    // 重试成功后才允许删记录
    d.runtime.purgeAccount = async () => ok(true);
    const ok2 = await d.purgeAccount('talent', 'acc1');
    check('5.5 重试成功', ok2.ok === true, ok2);
    eq('5.6 成功后账号记录删除', d.state.accounts.length, 0);
    eq('5.7 成功后配置删除', Object.keys(d.state.configs), []);
    await d.dispose();
  }

  // ===== 6. 全部清除：扫盘删除未打开会话的 profile =====
  {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-purgeall-'));
    roots.push(dir);
    const d = await newDomain(dir);
    const profiles = path.join(dir, 'browser-profiles');
    const names = [profileDirName('talent::acc1'), profileDirName('merchant::acc2'), 'legacy_dir'];
    for (const n of names) {
      await fs.mkdir(path.join(profiles, n), { recursive: true });
      await fs.writeFile(path.join(profiles, n, 'Cookies'), 'x', 'utf8');
    }
    d.state.accounts.push(
      { id: 'acc1', identity: 'talent', platform: 'douyin', name: 'A' },
      { id: 'acc2', identity: 'merchant', platform: 'douyin', name: 'B' },
    );
    d.state.listenerState = { recent: [{ content: 'old', identity: 'talent', accountId: 'acc1' }] };
    d.pendingRedPacket.set('rp-old', { identity: 'talent', accountId: 'acc1', at: Date.now(), expectation: { identity: 'x', amount: 1, count: 1 } });
    const r = await d.purgeAll();
    check('6.1 全清成功', r.ok === true, r);
    const left = await fs.readdir(profiles).catch(() => []);
    eq('6.2 磁盘上所有 profile 目录都被删掉（旧实现保留未打开会话的目录）', left, []);
    eq('6.3 账号记录清空', d.state.accounts, []);
    eq('6.4 评论分区清空', d.state.listenerState.recent, []);
    eq('6.5 红包 token 清空', d.pendingRedPacket.size, 0);
    await d.dispose();
  }

  // ===== 7. 全部清除部分失败：只保留失败目录对应的账号，其余已清 =====
  {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-purgefail-'));
    roots.push(dir);
    const d = await newDomain(dir);
    d.state.accounts.push(
      { id: 'acc1', identity: 'talent', platform: 'douyin', name: 'A' },
      { id: 'acc2', identity: 'merchant', platform: 'douyin', name: 'B' },
    );
    const badDir = profileDirName('merchant::acc2');
    d.runtime.purgeAllProfiles = async () => fail(Object.assign(new Error('占用'), { code: 'PURGE_FAILED', failed: [{ dir: badDir, message: '占用' }] }));
    const r = await d.purgeAll();
    check('7.1 部分失败返回 PURGE_FAILED 可重试', r.ok === false && r.error.code === 'PURGE_FAILED', r.error?.code);
    eq('7.2 只保留失败目录的账号记录', d.state.accounts.map((a) => a.identity + '::' + a.id), ['merchant::acc2']);
    check('7.3 保留记录标记 purgeFailed', Boolean(d.state.accounts[0].purgeFailed), d.state.accounts[0]);
    check('7.4 运行态已复位（不谎报仍连接）', d.state.runtime.connected === false && d.state.runtime.accountId === null, d.state.runtime);
    await d.dispose();
  }
} finally {
  for (const dir of roots) { try { await fs.rm(dir, { recursive: true, force: true }); } catch {} }
}

console.log('SUMMARY', pass, 'passed,', fails.length, 'failed');
for (const f of fails) console.log('  FAIL', f);
process.exit(fails.length ? 1 : 0);
