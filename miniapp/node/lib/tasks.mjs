// 任务调度：移植 IntervalTask / retry / BaseTask 熔断 / popupLoopPlan 的核心语义
import { ok, fail, isOk, isFail, isAbort } from './result.mjs';

// 连续失败熔断（对齐 BaseTask 默认阈值 5）
export function createBreaker(threshold = 5) {
  let failures = 0;
  return {
    reset() { failures = 0; },
    success() { failures = 0; },
    failure() { failures++; return { tripped: failures >= threshold, failures }; },
    get count() { return failures; },
  };
}

// 可中断 sleep
export const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new DOMException('已取消', 'AbortError'));
  const onAbort = () => { clearTimeout(timer); reject(new DOMException('已取消', 'AbortError')); };
  const timer = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, ms);
  signal?.addEventListener?.('abort', onAbort, { once: true });
});

// runWithRetry（对齐 tasks/retry.ts：maxRetries 3, delay 1000，可中断）
export async function runWithRetry(fn, { maxRetries = 3, retryDelay = 1000, signal, onRetryError, logger, shouldRetry } = {}) {
  let attempt = 0, last;
  while (attempt <= maxRetries) {
    if (signal?.aborted) return fail(new DOMException('已取消', 'AbortError'));
    try {
      const r = await fn(attempt);
      if (isOk(r)) return r;
      last = r;
    } catch (e) {
      last = fail(e);
    }
    if (isAbort(last.error)) return fail(new DOMException('已取消', 'AbortError'));
    // 调用方可声明「这类失败不许重试」：发送结果未确认就是这类——重试等于可能重复对外发言
    if (typeof shouldRetry === 'function' && !shouldRetry(last.error)) return last;
    if (attempt < maxRetries) {
      try { onRetryError?.(last.error, attempt); } catch {}
      logger?.warn?.(`第 ${attempt + 1} 次失败，${retryDelay}ms 后重试：${last.error?.message || last.error}`);
      try { await sleep(retryDelay, signal); } catch { return fail(new DOMException('已取消', 'AbortError')); }
    }
    attempt++;
  }
  return last;
}

// 商品轮播计划（对齐 shared/popupLoopPlan.ts）
export function buildQueue(config) {
  const ids = Array.isArray(config.goodsItems) && config.goodsItems.length > 0
    ? config.goodsItems.map(g => ({ id: g.id, name: g.name, displayMs: g.displayMs, gapMs: g.gapMs }))
    : (config.goodsSequences || []).map(id => ({ id, name: undefined, displayMs: config.displayMs, gapMs: config.gapMs }));
  return ids.filter(g => Number.isInteger(g.id) && g.id > 0).map(g => ({
    ...g,
    displayMs: Number.isFinite(g.displayMs) && g.displayMs > 0 ? g.displayMs : (Number.isFinite(config.displayMs) ? config.displayMs : 3000),
    // 空档允许 0（界面明确写「空档可设 0」）：只有缺失/负数才回落 500
    gapMs: Number.isFinite(g.gapMs) && g.gapMs >= 0 ? g.gapMs : (Number.isFinite(config.gapMs) && config.gapMs >= 0 ? config.gapMs : 500),
  }));
}
export const FALLBACK_GAP_MS = 500;
export function selectNext(mode, queue, index) {
  if (!queue.length) return null;
  let i;
  if (mode === 'single') i = 0;
  else if (mode === 'random') i = Math.floor(Math.random() * queue.length);
  else i = (index + 1) % queue.length;
  return { index: i, item: queue[i] };
}

// 定时循环任务：对齐 IntervalTask 的 setTimeout 链 + AbortController + 熔断
export function createIntervalTask({ execute, getConfig, taskName, onEvent, onStop, logger }) {
  const breaker = createBreaker();
  let running = false, timer = null, controller = null, lastError = null;
  const clear = () => { if (timer) { clearTimeout(timer); timer = null; } };
  const stop = async () => {
    if (!running) return;
    running = false; clear();
    if (controller) { controller.abort(); controller = null; }
    try { await onStop?.(); } catch {}
    onEvent?.({ type: 'stopped', taskName, reason: 'manual' });
  };
  const start = () => {
    if (running) return;
    running = true; breaker.reset(); lastError = null;
    onEvent?.({ type: 'running', taskName });
    tick();
  };
  const tick = async () => {
    if (!running) return;
    clear();
    if (controller) controller.abort();
    controller = new AbortController();
    const signal = controller.signal;
    const cfg = getConfig();
    const interval = Number.isFinite(cfg.scheduler?.interval) && cfg.scheduler.interval > 0 ? cfg.scheduler.interval : 1000;
    try {
      const r = await execute(signal, cfg);
      if (isOk(r)) { breaker.success(); }
      else if (!signal.aborted && !isAbort(r.error)) {
        lastError = r.error?.message || String(r.error);
        const s = breaker.failure();
        if (s.tripped) {
          logger?.error?.(`${taskName} 连续失败 ${s.failures} 次，已熔断停机`);
          await stop();
          onEvent?.({ type: 'stopped', taskName, reason: 'error', error: lastError });
          return;
        }
      }
    } catch (e) {
      if (signal.aborted) return;
      lastError = e?.message || String(e);
      const s = breaker.failure();
      if (s.tripped) { await stop(); onEvent?.({ type: 'stopped', taskName, reason: 'error', error: lastError }); return; }
    }
    if (running && !signal.aborted) timer = setTimeout(tick, interval);
  };
  const updateConfig = () => { if (running) { clear(); controller?.abort(); controller = null; tick(); } };
  return { start, stop, updateConfig, isRunning: () => running, get lastError() { return lastError; }, get failures() { return breaker.count; } };
}

// 话术准备（对齐 AutoCommentTask：变量替换 + 随机空格 + 50字校验）
export function prepareMessages(config) {
  const messages = (config.messages || []).filter(m => (m.content || '').trim());
  if (!messages.length) return fail(new Error('必须提供至少一条消息'));
  if (!config.unlimitedLength) {
    const bad = messages.findIndex(m => maxLen(m.content) > 50);
    if (bad >= 0) return fail(new Error(`第 ${bad + 1} 条消息字数超出 50 字`));
  }
  return ok(messages);
}
function maxLen(msg) {
  let n = 0;
  for (let i = 0; i < msg.length; i++) {
    if (msg[i] === '{') { const j = msg.indexOf('}', i + 1); if (j < 0) { n += msg.length - i; break; } n += Math.max(...msg.slice(i + 1, j).split('/').map(v => v.length)); i = j; }
    else n++;
  }
  return n;
}
export function renderMessage(content, extraSpaces) {
  let out = String(content).replace(/\{([^{}]+)\}/g, (_, alt) => { const arr = alt.split('/'); return arr[Math.floor(Math.random() * arr.length)]; });
  if (extraSpaces) out = out.split('').map(c => c + (Math.random() < 0.25 ? ' ' : '')).join('');
  return out;
}
export function nextIndex(config, prev) {
  const msgs = config.messages || [];
  if (!msgs.length) return 0;
  if (!config.random) return (prev + 1) % msgs.length;
  if (msgs.length <= 1) return 0;
  let i = Math.floor(Math.random() * (msgs.length - 1));
  return i < prev ? i : i + 1;
}
