// BrowserRuntime：为每个账号建立独立的持久浏览器上下文。
// 每个账号一个独立 userDataDir，登录态不共用，杜绝跨账号串号。
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { ok, fail, isOk } from './result.mjs';

const fsSync = () => require('node:fs');
const fsPromises = () => require('node:fs/promises');

// 账号目录名：可读前缀 + accountId 的稳定 hash。
// 旧实现只做字符替换，a/b 与 a_b、达人A 与 达人B 会落到同一目录，
// 清除其中一条就等于删掉另一条的登录态。hash 后缀保证不同 accountId 永不碰撞。
const PROFILE_PREFIX_MAX = 24;
export function profileDirName(accountId) {
  const raw = String(accountId ?? '');
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, PROFILE_PREFIX_MAX);
  // 全是替换出来的下划线（例如纯中文账号）对排查没帮助，统一用 acct 作可读前缀
  const prefix = /[a-zA-Z0-9]/.test(cleaned) ? cleaned : 'acct';
  const digest = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12);
  return `${prefix}__${digest}`;
}
// 历史目录名（纯字符替换）：仅用于迁移/清除旧数据，绝不用于新会话
export function legacyProfileDirName(accountId) {
  return String(accountId ?? '').replace(/[^a-zA-Z0-9_-]/g, '_');
}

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
    return path.join(this.profilesRoot(), profileDirName(accountId));
  }
  legacyUserDataDir(accountId) {
    return path.join(this.profilesRoot(), legacyProfileDirName(accountId));
  }
  profilesRoot() { return path.join(this.dataDir, 'browser-profiles'); }
  // 磁盘上实际存在的 profile 目录名（不依赖「是否打开过会话」）
  async listProfileDirs() {
    const fs = fsPromises();
    try {
      const entries = await fs.readdir(this.profilesRoot(), { withFileTypes: true });
      return entries.filter((e) => e.isDirectory()).map((e) => e.name);
    } catch (e) {
      if (e && e.code === 'ENOENT') return [];
      throw e;
    }
  }
  // 历史目录迁移：新目录不存在而旧目录存在时改名过去，避免旧登录态丢失。
  // 迁移失败不阻断启动（仍可用新目录重新登录），但要留下 warn 便于排查。
  async migrateLegacyDir(accountId) {
    const fs = fsPromises();
    const next = this.userDataDir(accountId);
    const legacy = this.legacyUserDataDir(accountId);
    if (path.resolve(next) === path.resolve(legacy)) return false;
    try {
      await fs.access(next);
      return false; // 新目录已存在：不动旧目录（可能是另一账号的历史残留，绝不合并）
    } catch {}
    try {
      await fs.access(legacy);
    } catch { return false; }
    try {
      await fs.rename(legacy, next);
      this.logger.info('已迁移历史登录目录：' + accountId);
      return true;
    } catch (e) {
      this.logger.warn('迁移历史登录目录失败（继续使用新目录）：' + (e?.message || String(e)));
      return false;
    }
  }
  // 删除一个目录并回读校验：只有确认目录已不存在才算删掉（绝不先报告成功）
  async #removeDirVerified(dir) {
    const fs = fsPromises();
    try {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch (e) {
      return { ok: false, message: '删除目录失败：' + (e?.message || String(e)) };
    }
    try {
      await fs.access(dir);
      return { ok: false, message: '删除后目录仍存在（可能被占用）' };
    } catch {
      return { ok: true };
    }
  }
  async getSession(accountId, { headless = false } = {}) {
    if (this.disposed) return fail(new Error('运行时已释放'));
    const existing = this.contexts.get(accountId);
    if (existing && !existing.context.isClosed?.()) return ok(existing);
    const exe = this.resolveExecutable();
    if (!exe) return fail(new Error('未找到本机 Chromium/Chrome/Edge，请先安装浏览器'));
    // 旧版本用过「纯字符替换」的目录名：先迁移过来，避免升级后登录态看起来丢了
    await this.migrateLegacyDir(accountId);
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
  // 新目录与历史目录都要删；删完逐个回读，只有都不存在才返回成功。
  async purgeAccount(accountId) {
    await this.closeSession(accountId);
    const targets = [...new Set([this.userDataDir(accountId), this.legacyUserDataDir(accountId)]
      .map((p) => path.resolve(p)))];
    for (const dir of targets) {
      const r = await this.#removeDirVerified(dir);
      if (!r.ok) return fail(new Error(`清除登录数据失败：${r.message}`));
    }
    return ok(true);
  }
  // 全量清除：不依赖「当前打开过哪些会话」，直接扫描 browser-profiles 下全部目录逐个删除并回读。
  // 失败项如实返回（目录名 + 原因），由 domain 决定保留哪些账号记录。
  async purgeAllProfiles() {
    for (const id of this.listSessions()) await this.closeSession(id);
    let dirs;
    try { dirs = await this.listProfileDirs(); }
    catch (e) { return fail(new Error('读取账号登录目录失败：' + (e?.message || String(e)))); }
    const failed = [];
    for (const name of dirs) {
      const r = await this.#removeDirVerified(path.join(this.profilesRoot(), name));
      if (!r.ok) failed.push({ dir: name, message: r.message });
    }
    if (failed.length) {
      return fail(Object.assign(new Error(`有 ${failed.length} 个账号目录清除失败，可重试`), { code: 'PURGE_FAILED', failed }));
    }
    return ok({ removed: dirs.length });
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
