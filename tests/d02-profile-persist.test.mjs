// D-02 回归：登录态落盘必须可发现。
// ① 目录不可写 → 启动前就失败，返回 PROFILE_NOT_WRITABLE + 可执行提示，且根本不拉起浏览器；
// ② 正常目录 → connect() 回 persisted:true；
// ③ 边界：目录带只读属性但实际可写，探针不得误判（属性位/权限位不是判据）。
// 取证（2026-12-03，真实 Chrome + launchPersistentContext）：目录不可写时 launch 直接抛错，
// 文案把权限问题报成「profile 已被另一个实例占用」，context 未创建；目录带只读属性但实际可写时一切正常。
// 所以判据只有一条：在这个目录上做一次真实写入并读回，不看属性位、不看权限位。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserRuntime, probeProfileWritable, probeFilePath, PROFILE_NOT_WRITABLE } from '../miniapp/node/lib/browser-runtime.mjs';
import { DouyinDomain } from '../miniapp/node/lib/domain.mjs';
import { ok, fail } from '../miniapp/node/lib/result.mjs';
import { loadClientSource } from '../miniapp/node/lib/client-source.mjs';

let pass = 0;
const fails = [];
const check = (name, cond, detail) => {
  if (cond) { pass++; return; }
  fails.push(name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
};
const noopLogger = { info() {}, warn() {}, error() {} };
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const cleanup = [];
const tmpDir = async (tag) => {
  const d = await fsp.mkdtemp(path.join(os.tmpdir(), 'dylt-d02-' + tag + '-'));
  cleanup.push(d);
  return d;
};

// 浏览器替身：只复刻 launch 依赖的最小面（context/page），并可选地写下真实标记文件。
const fakePage = () => ({ isClosed: () => false, on() {}, off() {}, url: () => 'about:blank' });
const fakeContext = (dir, mark) => {
  if (mark) {
    // 真实 Chrome 会自己把 profile 目录建成，替身必须复刻这一点，否则探针与落盘校验会互相依赖
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'Local State'), '{}');
    fs.mkdirSync(path.join(dir, 'Default'), { recursive: true });
  }
  const page = fakePage();
  return { isClosed: () => false, on() {}, async close() {}, pages: () => [page], async newPage() { return page; } };
};
const fakeBrowser = (calls, mark) => ({
  launchPersistentContext: async (dir) => { calls.push(dir); return fakeContext(dir, mark); },
});

// 授权链替身：每次 launch 都真实建目录并写 profile 标记（模拟 Chrome 启动自写 profile），
// cookies() 返回「磁盘上能读到的 cookie」——用来验证授权后复检确实靠关闭+重开读盘，而不是读内存。
const authBrowser = (calls, disk) => ({
  launchPersistentContext: async (dir) => {
    calls.launch++;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'Local State'), '{}');
    fs.mkdirSync(path.join(dir, 'Default'), { recursive: true });
    const page = fakePage();
    // 复刻真实 Playwright：context 关闭后 cookies() 抛错（否则「读内存」会被误当成「读到磁盘」）
    let closed = false;
    return {
      isClosed: () => closed,
      on() {},
      async close() { closed = true; calls.close++; },
      pages: () => [page],
      async newPage() { return page; },
      cookies: async () => {
        if (closed) throw new Error('Target page, context or browser has been closed');
        return disk.cookies.slice();
      },
    };
  },
});
try {
  // ===== 1. 真实文件系统：可写目录 → 探针通过 =====
  {
    const dir = await tmpDir('writable');
    const r = await probeProfileWritable(dir);
    check('1.1 可写目录探针通过', r.ok === true, r);
    const left = fs.readdirSync(dir).filter((f) => f.indexOf('.miniapp-write-probe-') === 0);
    check('1.2 探针不残留临时文件', left.length === 0, left);
  }

  // ===== 2. 真实文件系统：路径落在一个普通文件下（目录建不出来）→ 探针必须失败 =====
  {
    const holder = await tmpDir('as-file');
    const file = path.join(holder, 'not-a-dir');
    fs.writeFileSync(file, 'x');
    const r = await probeProfileWritable(path.join(file, 'profile'));
    check('2.1 目录不可建时探针失败', r.ok === false, r);
    check('2.2 失败原因带系统错误码', /ENOTDIR|EEXIST|EPERM|EACCES/.test(String(r.reason)), r.reason);
  }

  // ===== 3. 边界：带只读属性但实际可写 → 探针不得误判（Windows 目录的 R 属性不阻止写入）=====
  {
    const dir = await tmpDir('readonly-attr');
    await fsp.chmod(dir, 0o444);
    const r = await probeProfileWritable(dir);
    await fsp.chmod(dir, 0o777);
    check('3.1 只读属性目录仍判可写（不看属性位）', r.ok === true, r);
  }

  // ===== 4. getSession：目录不可写 → 明确错误码 + 可执行提示 + 不启动浏览器 =====
  {
    const holder = await tmpDir('unwritable-root');
    const dataDir = path.join(holder, 'file-instead-of-dir');
    fs.writeFileSync(dataDir, 'x');
    const calls = [];
    const rt = new BrowserRuntime({ dataDir, logger: noopLogger, executablePath: process.execPath, browser: fakeBrowser(calls, true) });
    const r = await rt.getSession('talent::acc1', { headless: true });
    check('4.1 不可写目录连接失败', r.ok === false, r.ok);
    check('4.2 错误码为 PROFILE_NOT_WRITABLE', r.error && r.error.code === PROFILE_NOT_WRITABLE, r.error && r.error.code);
    const msg = String(r.error && r.error.message);
    check('4.3 提示含真实目录路径', msg.indexOf(rt.userDataDir('talent::acc1')) >= 0, msg);
    check('4.4 提示含可执行处置', msg.indexOf('处理：') >= 0 && msg.indexOf('写权限') >= 0, msg);
    check('4.5 探针失败绝不拉起浏览器', calls.length === 0, calls.length);
    check('4.6 未建立会话', rt.listSessions().length === 0, rt.listSessions());
  }

  // ===== 5. getSession：正常目录 → 会话带落盘回执 persisted:true =====
  {
    const dataDir = await tmpDir('normal');
    const calls = [];
    const rt = new BrowserRuntime({ dataDir, logger: noopLogger, executablePath: process.execPath, browser: fakeBrowser(calls, true) });
    const r = await rt.getSession('talent::acc1', { headless: true });
    check('5.1 可写目录正常启动', r.ok === true, r.error && r.error.message);
    check('5.2 启动前探针实际执行过一次', calls.length === 1, calls.length);
    const p = r.ok ? rt.persistenceOf('talent::acc1') : null;
    check('5.3 会话落盘回执 persisted:true', p && p.persisted === true, p);
    check('5.4 回执带目录', p && p.dir === rt.userDataDir('talent::acc1'), p && p.dir);
    await rt.closeSession('talent::acc1');
  }

  // ===== 6. 启动成功但浏览器没把自己的 profile 写到磁盘 → persisted:false + 原因 =====
  {
    const dataDir = await tmpDir('no-markers');
    const rt = new BrowserRuntime({ dataDir, logger: noopLogger, executablePath: process.execPath, browser: fakeBrowser([], false) });
    const r = await rt.getSession('talent::acc1', { headless: true });
    check('6.1 启动本身成功', r.ok === true, r.error && r.error.message);
    const p = r.ok ? rt.persistenceOf('talent::acc1') : null;
    check('6.2 未落盘必须报 persisted:false', p && p.persisted === false, p);
    check('6.3 原因说清缺什么', p && /未把 profile 写到本机/.test(String(p.reason)), p && p.reason);
    await rt.closeSession('talent::acc1');
  }

  // ===== 7. connect() 回执透传：persisted:true，幂等分支同样带 =====
  {
    const dataDir = await tmpDir('domain-ok');
    const d = new DouyinDomain({ dataDir, logger: noopLogger, emit() {}, deps: { platform: 'win32', connectPage: async () => ok(true), getAccountName: async () => ok('acc') } });
    await d.init();
    const dir = d.runtime.userDataDir('talent::acc1');
    d.runtime.getSession = async (sk) => {
      const page = fakePage();
      d.runtime.contexts.set(sk, { page, context: { isClosed: () => false, on() {}, async close() {} }, headless: false, sessionId: 1, persistence: { persisted: true, dir, reason: null } });
      return ok({ page });
    };
    const r = await d.connect('talent', 'acc1');
    check('7.1 连接成功', r.ok === true, r.error && r.error.message);
    check('7.2 connect 回 persisted:true', r.ok && r.value.persisted === true, r.value);
    check('7.3 成功时无失败原因', r.ok && r.value.persistReason === null, r.value && r.value.persistReason);
    check('7.4 回执带目录', r.ok && r.value.persistDir === dir, r.value && r.value.persistDir);
    const again = await d.connect('talent', 'acc1');
    check('7.5 幂等分支同样带 persisted:true', again.ok && again.value.already === true && again.value.persisted === true, again.value);
    await d.dispose();
  }

  // ===== 8. connect() 回执透传：未落盘时把原因交给客户端 =====
  {
    const dataDir = await tmpDir('domain-bad');
    const d = new DouyinDomain({ dataDir, logger: noopLogger, emit() {}, deps: { platform: 'win32', connectPage: async () => ok(true), getAccountName: async () => ok('acc') } });
    await d.init();
    const dir = d.runtime.userDataDir('talent::acc2');
    d.runtime.getSession = async (sk) => {
      const page = fakePage();
      d.runtime.contexts.set(sk, { page, context: { isClosed: () => false, on() {}, async close() {} }, headless: false, sessionId: 1, persistence: { persisted: false, dir, reason: '目录不可写（EPERM: 拒绝访问）' } });
      return ok({ page });
    };
    const r = await d.connect('talent', 'acc2');
    check('8.1 连接本身仍成功（会话可用）', r.ok === true, r.error && r.error.message);
    check('8.2 未落盘报 persisted:false', r.ok && r.value.persisted === false, r.value && r.value.persisted);
    check('8.3 原因原样透传给客户端', r.ok && /EPERM/.test(String(r.value.persistReason)), r.value && r.value.persistReason);
    await d.dispose();
  }

  // ===== 10. authorize() 同样回执：授权正是写 cookie 的时刻 =====
  {
    const dataDir = await tmpDir('domain-auth');
    const d = new DouyinDomain({ dataDir, logger: noopLogger, emit() {}, deps: {
      platform: 'win32', login: async () => ok({ page: fakePage() }), getAccountName: async () => ok('acc') } });
    await d.init();
    const dir = d.runtime.userDataDir('talent::acc3');
    d.runtime.getSession = async (sk) => {
      const page = fakePage();
      d.runtime.contexts.set(sk, { page, context: { isClosed: () => false, on() {}, async close() {} }, headless: false, sessionId: 1, persistence: { persisted: false, dir, reason: '磁盘已满' } });
      return ok({ page });
    };
    // 授权回执现在取自「登录后复检」的返回值；这里固定复检结果为未落盘，验证回执透传
    d.runtime.verifyAuthorizationPersisted = async () => ({ persisted: false, dir, reason: '磁盘已满', cookies: 0 });
    const r = await d.authorize('talent', 'acc3');
    check('10.1 授权成功', r.ok === true, r.error && r.error.message);
    check('10.2 authorize 回 persisted:false', r.ok && r.value.persisted === false, r.value && r.value.persisted);
    check('10.3 授权未落盘原因透传', r.ok && r.value.persistReason === '磁盘已满', r.value && r.value.persistReason);
    await d.dispose();
  }

  // ===== 11. authorize：目录不可写时错误码同样透传（否则客户端只能看到一句「授权失败」）=====
  {
    const dataDir = await tmpDir('domain-auth-fail');
    const d = new DouyinDomain({ dataDir, logger: noopLogger, emit() {}, deps: { platform: 'win32' } });
    await d.init();
    d.runtime.getSession = async () => fail(Object.assign(new Error('登录态目录不可写，已停止启动浏览器：X'), { code: PROFILE_NOT_WRITABLE, dir: 'X' }));
    const r = await d.authorize('talent', 'acc4');
    check('11.1 授权失败', r.ok === false, r.ok);
    check('11.2 错误码透传 PROFILE_NOT_WRITABLE', r.error && r.error.code === PROFILE_NOT_WRITABLE, r.error && r.error.code);
    await d.dispose();
  }
  // ===== 12. authorize：登录后没落盘 → persisted:false（回执来自关闭后重开的读回，不是启动时的事实）=====
  {
    const dataDir = await tmpDir('auth-not-flushed');
    const calls = { launch: 0, close: 0 };
    const disk = { cookies: [] };
    const d = new DouyinDomain({ dataDir, logger: noopLogger, emit() {}, deps: {
      platform: 'win32', getAccountName: async () => ok('acc'),
      login: async () => { disk.cookies = []; return ok({ page: fakePage() }); } } });
    await d.init();
    d.runtime = new BrowserRuntime({ dataDir, logger: noopLogger, executablePath: process.execPath, browser: authBrowser(calls, disk) });
    const r = await d.authorize('talent', 'acc5');
    check('12.1 授权本身成功', r.ok === true, r.error && r.error.message);
    check('12.2 登录后没读回 cookie → persisted:false', r.ok && r.value.persisted === false, r.value);
    check('12.3 原因指向没读回授权 cookie', r.ok && /没有读回授权 cookie/.test(String(r.value.persistReason)), r.value && r.value.persistReason);
    check('12.4 复检确实关闭并重开过（launch 2 / close 1）', calls.launch === 2 && calls.close === 1, calls);
    await d.dispose();
  }

  // ===== 13. authorize：登录后 cookie 真的在磁盘 → persisted:true，且来自重开读回 =====
  {
    const dataDir = await tmpDir('auth-flushed');
    const calls = { launch: 0, close: 0 };
    const disk = { cookies: [] };
    const d = new DouyinDomain({ dataDir, logger: noopLogger, emit() {}, deps: {
      platform: 'win32', getAccountName: async () => ok('acc'),
      login: async () => { disk.cookies = [{ name: 'sessionid', value: 'fake', domain: '.jinritemai.com' }]; return ok({ page: fakePage() }); } } });
    await d.init();
    d.runtime = new BrowserRuntime({ dataDir, logger: noopLogger, executablePath: process.execPath, browser: authBrowser(calls, disk) });
    const r = await d.authorize('talent', 'acc7');
    check('13.1 授权成功', r.ok === true, r.error && r.error.message);
    check('13.2 persisted:true', r.ok && r.value.persisted === true, r.value);
    check('13.3 回执来自登录后的重开读回（launch 2 / close 1）', calls.launch === 2 && calls.close === 1, calls);
    check('13.4 回执带 profile 目录', r.ok && r.value.persistDir === d.runtime.userDataDir('talent::acc7'), r.value && r.value.persistDir);
    await d.dispose();
  }

  // ===== 14. 探针放行但 launch 抛 ProcessSingleton → 错误含目录与处置，并保留原文 =====
  {
    const dataDir = await tmpDir('boot-fail');
    const boom = new Error('Failed to create a ProcessSingleton for your profile directory. This usually means that the profile is already in use by another instance of Chromium.');
    const rt = new BrowserRuntime({ dataDir, logger: noopLogger, executablePath: process.execPath,
      browser: { launchPersistentContext: async () => { throw boom; } } });
    const r = await rt.getSession('talent::acc6', { headless: true });
    const msg = String(r.error && r.error.message);
    check('14.1 探针放行但 launch 失败 → 返回失败', r.ok === false, r && r.ok);
    check('14.2 保留原始错误原文', msg.indexOf('ProcessSingleton') >= 0, msg);
    check('14.3 带登录态目录路径', msg.indexOf(rt.userDataDir('talent::acc6')) >= 0, msg);
    check('14.4 带可执行处置', msg.indexOf('处理：') >= 0 && msg.indexOf('写权限') >= 0, msg);
    check('14.5 失败后不留下会话', rt.listSessions().length === 0, rt.listSessions());
  }

  // ===== 15. authorize：复检期间发生断开 → ABORTED，不回写、无残留会话 =====
  {
    const dataDir = await tmpDir('auth-race');
    const calls = { launch: 0, close: 0 };
    const disk = { cookies: [{ name: 'sessionid', value: 'fake', domain: '.jinritemai.com' }] };
    const d = new DouyinDomain({ dataDir, logger: noopLogger, emit() {}, deps: {
      platform: 'win32', getAccountName: async () => ok('acc'),
      login: async () => ok({ page: fakePage() }) } });
    await d.init();
    const rt = new BrowserRuntime({ dataDir, logger: noopLogger, executablePath: process.execPath, browser: authBrowser(calls, disk) });
    d.runtime = rt;
    let verifyArgs = null;
    const realVerify = rt.verifyAuthorizationPersisted.bind(rt);
    rt.verifyAuthorizationPersisted = async (...args) => {
      verifyArgs = args;
      // 不 await：disconnect 会等 authorize 退出，await 会互相等待；触发代次作废即可
      void d.disconnect();
      return realVerify(...args);
    };
    const r = await d.authorize('talent', 'acc8');
    check('15.1 复检期间断开 → ABORTED', !r.ok && r.error?.code === 'ABORTED', r);
    check('15.2 复检传参含 headless:true', verifyArgs && verifyArgs[1] && verifyArgs[1].headless === true, verifyArgs);
    check('15.3 断开后无残留会话', rt.listSessions().length === 0, rt.listSessions());
    // disconnect 是 fire-and-forget（等 authorize 退出后才继续清状态），给它一个短暂窗口跑完
    await new Promise((resolve) => setTimeout(resolve, 50));
    check('15.4 断开最终清空授权状态', d.state.runtime.authorized !== true, d.state.runtime);
    await d.dispose();
  }

  // ===== 16. 并发探针：连续生成的路径互不相同，且并发写入无残留 =====
  // 只断言 ok===true 是假绿：同毫秒同 PID 的旧文件名三次并发也会全绿。
  // 随机后缀的唯一可测判据是「同步连续调用生成的路径互不相同」。
  {
    const dir = await tmpDir('probe-concurrent');
    const paths = [probeFilePath(dir), probeFilePath(dir), probeFilePath(dir)];
    check('16.1 连续三次探针路径互不相同', new Set(paths).size === 3, paths);
    const rs = await Promise.all([
      probeProfileWritable(dir), probeProfileWritable(dir), probeProfileWritable(dir),
    ]);
    check('16.2 三次并发探针全部成功', rs.every((r) => r.ok === true), rs);
    const left = fs.readdirSync(dir).filter((f) => f.indexOf('.miniapp-write-probe-') === 0);
    check('16.3 并发后无临时文件残留', left.length === 0, left);
  }

  // ===== 17. verifyAuthorizationPersisted：重开期间 dispose → 池外 context 被关闭，返回「运行时已释放」=====
  // 精确命中 disposed 分支：让 getSession 在「重开 await 期间」触发 dispose，
  // 复检必须用返回的池外 context 判 disposed，主动关掉它，绝不留孤儿浏览器。
  {
    const dataDir = await tmpDir('verify-disposed');
    const disk = { cookies: [{ name: 'sessionid', value: 'fake', domain: '.jinritemai.com' }] };
    const rt = new BrowserRuntime({ dataDir, logger: noopLogger, executablePath: process.execPath, browser: authBrowser({ launch: 0, close: 0 }, disk) });
    const boot = await rt.getSession('talent::acc9', { headless: true });
    check('17.0 前置：已建立可复检会话', boot.ok === true, boot.ok);
    let reopenedClosed = false, cookiesCalled = false;
    const reopened = {
      context: {
        isClosed: () => reopenedClosed,
        on() {},
        async close() { reopenedClosed = true; },
        async cookies() { cookiesCalled = true; return disk.cookies.slice(); },
      },
      page: fakePage(),
      userDataDir: rt.userDataDir('talent::acc9'),
    };
    // dispose 在「重开」期间发生：此时 before 已被复检删除，重开的 context 属于池外，dispose 关不到它
    rt.getSession = async () => { await rt.dispose(); return ok(reopened); };
    const v = await rt.verifyAuthorizationPersisted('talent::acc9', { headless: true });
    check('17.1 disposed 分支返回 reason=运行时已释放', v.reason === '运行时已释放', v);
    check('17.2 disposed 分支 persisted:false', v.persisted === false, v);
    check('17.3 池外重开 context 被主动关闭（无孤儿）', reopenedClosed === true, { reopenedClosed });
    check('17.4 disposed 后不再读回 cookie', cookiesCalled === false, { cookiesCalled });
  }

  // ===== 9. 客户端提示必须真的进到浏览器拿到的产物里 =====
  {
    const src = loadClientSource(path.join(ROOT, 'miniapp/client'));
    check('9.1 产物含未落盘提示函数', src.indexOf('function persistWarning') >= 0);
    check('9.2 产物含「重启后需要重新扫码」', src.indexOf('重启后需要重新扫码授权') >= 0);
    const hits = (src.match(/d\.data\.persisted === false/g) || []).length;
    check('9.3 connect 与 authorize 两处都按 persisted===false 提示', hits >= 2, hits);
  }
} catch (e) {
  check('uncaught', false, e && (e.stack || String(e)));
} finally {
  for (const d of cleanup) { try { await fsp.rm(d, { recursive: true, force: true }); } catch {} }
}

console.log('SUMMARY', pass, 'passed,', fails.length, 'failed');
for (const f of fails) console.log('  FAIL', f);
process.exit(fails.length ? 1 : 0);
