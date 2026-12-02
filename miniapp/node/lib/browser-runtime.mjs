// BrowserRuntime：为每个账号建立独立的持久浏览器上下文。
// 每个账号一个独立 userDataDir，登录态不共用，杜绝跨账号串号。
import { createRequire } from 'node:module';
import path from 'node:path';
import { ok, fail, isOk } from './result.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('../vendor/playwright-core');

// 平台支持范围：候选路径只有 Windows 的 Chrome/Edge，且未在 macOS/Linux 上验证过，
// 所以只声明支持 Windows，不做兼容性承诺（未验证的平台不许宣称支持）。
export const SUPPORTED_PLATFORMS = ['win32'];
export function platformSupportError(platform = process.platform) {
  if (SUPPORTED_PLATFORMS.includes(platform)) return null;
  return `当前平台（${platform}）不受支持：本工具目前只支持 Windows。` +
    '未在 macOS/Linux 上验证过浏览器路径，因此不承诺可用；请在 Windows 上运行 Mini App。';
}

// 候选 Chromium 可执行文件：优先系统 Chrome / Edge，交由调用方注入覆盖
export const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];

export class BrowserRuntime {
  constructor({ dataDir, logger, executablePath } = {}) {
    if (!dataDir) throw new Error('dataDir 缺失');
    this.dataDir = dataDir;
    this.logger = logger || { info(){}, warn(){}, error(){} };
    this.executablePath = executablePath || null;
    this.contexts = new Map(); // accountId -> { context, page, userDataDir }
    this.disposed = false;
  }
  resolveExecutable() {
    const fs = require('node:fs');
    if (this.executablePath && fs.existsSync(this.executablePath)) return this.executablePath;
    for (const c of CHROME_CANDIDATES) if (fs.existsSync(c)) return c;
    return null;
  }
  // 会话隔离：每个「身份:账号」一个独立 userDataDir，达人/商家绝不共用 cookie 目录
  userDataDir(accountId) {
    const safe = String(accountId).replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.dataDir, 'browser-profiles', safe);
  }
  async getSession(accountId, { headless = false } = {}) {
    if (this.disposed) return fail(new Error('运行时已释放'));
    const existing = this.contexts.get(accountId);
    if (existing && !existing.context.isClosed?.()) return ok(existing);
    const exe = this.resolveExecutable();
    if (!exe) return fail(new Error('未找到本机 Chromium/Chrome/Edge，请先安装浏览器'));
    const dir = this.userDataDir(accountId);
    try {
      const context = await chromium.launchPersistentContext(dir, {
        executablePath: exe,
        headless,
        args: ['--no-sandbox', '--disable-blink-features=AutomationControlled'],
        viewport: { width: 1280, height: 800 },
      });
      const page = context.pages()[0] || await context.newPage();
      const session = { context, page, userDataDir: dir, accountId };
      context.on('close', () => { if (this.contexts.get(accountId) === session) this.contexts.delete(accountId); });
      this.contexts.set(accountId, session);
      this.logger.info(`浏览器会话已建立：${accountId}`);
      return ok(session);
    } catch (e) {
      return fail(new Error(`浏览器启动失败：${e.message}`));
    }
  }
  // 账号作用域新页：等价于 BrowserSession.newTab，杜绝共享 context 串号
  async newTab(accountId, url) {
    const s = this.contexts.get(accountId);
    if (!s) return fail(new Error('账号尚未连接'));
    try {
      const page = await s.context.newPage();
      if (url && url !== 'about:blank') await page.goto(url, { waitUntil: 'domcontentloaded' });
      return ok(page);
    } catch (e) { return fail(new Error(`新开标签失败：${e.message}`)); }
  }
  // 当前持有浏览器上下文的账号列表（供失败路径与断开时全量回收）
  listSessions() { return [...this.contexts.keys()]; }
  // 断开：关闭该账号浏览器上下文（登录态保留在 userDataDir 磁盘）
  async closeSession(accountId) {
    const s = this.contexts.get(accountId);
    if (!s) return;
    this.contexts.delete(accountId);
    try { await s.context.close(); } catch (e) { this.logger.warn(`关闭浏览器失败：${e.message}`); }
  }
  // 删除账号：关闭后清除磁盘登录态（对齐 AccountPartitionStorage.destroy 顺序）
  async purgeAccount(accountId) {
    await this.closeSession(accountId);
    const fs = require('node:fs/promises');
    try { await fs.rm(this.userDataDir(accountId), { recursive: true, force: true }); return ok(true); }
    catch (e) { return fail(new Error(`清除登录数据失败：${e.message}`)); }
  }
  // dispose：关闭全部自启浏览器进程（2 秒内完成）
  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const entries = [...this.contexts.values()];
    this.contexts.clear();
    await Promise.all(entries.map(s => s.context.close().catch(() => {})));
    this.logger.info('浏览器运行时已释放');
  }
}
