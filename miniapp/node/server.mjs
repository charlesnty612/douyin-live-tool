// Node 入口：持有 Host 分配的 loopback 端口，托管 Client + REST + SSE
// 所有业务变更经 DouyinDomain 单一路径；dispose 在 2 秒内关闭 HTTP/SSE/浏览器/任务。
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DouyinDomain } from './lib/domain.mjs';
import { isOk } from './lib/result.mjs';

const SURFACE = '/dashboard';

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw new Error('请求体不是合法 JSON'); }
}
function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

export async function start(context) {
  const { listen, dataDir, logger, signal } = context;
  const log = {
    info: (code, fields) => logger.info(code, fields || {}),
    warn: (code, fields) => logger.warn(code, fields || {}),
    error: (code, fields) => logger.error(code, fields || {}),
  };

  const clients = new Set();
  let domain;
  const emit = (type, payload) => {
    const msg = JSON.stringify({ type, payload, at: Date.now() });
    for (const res of clients) { try { res.write(`data: ${msg}\n\n`); } catch {} }
  };
  // 身份只由用户选择传入；缺失或未知一律交给 domain 拒绝，不在这里猜默认。
  // 每个涉及身份的调用都必须把同一份体里的 identity 原样传下去——
  // 这正是上一轮回归的根因：路由改了签名却漏传参数。
  const readIdentity = (body) => (body && typeof body.identity === 'string' ? body.identity : undefined);
  const readAccountId = (body) => String((body && body.accountId) || 'default');
  // 全清必须由用户显式选择 scope=all；默认只清「本身份+本账号」
  const readPurgeScope = (body) => (body && body.scope === 'all' ? 'all' : 'one');

  const clientHtml = await readFile(join(context.pluginRoot, 'miniapp/client/index.html'));
  const clientJs = await readFile(join(context.pluginRoot, 'miniapp/client/app.js'));
  const clientCss = await readFile(join(context.pluginRoot, 'miniapp/client/app.css'));

  const server = createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url || '/', 'http://miniapp.local'); }
    catch { return sendJson(res, 400, { error: 'bad_request' }); }
    const p = url.pathname;

    if (req.method === 'GET' && (p === SURFACE || p === '/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(clientHtml);
    }
    if (req.method === 'GET' && p === '/app.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(clientJs);
    }
    if (req.method === 'GET' && p === '/app.css') {
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(clientCss);
    }
    if (req.method === 'GET' && p === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' });
      res.write(`: connected\n\n`);
      clients.add(res);
      try { res.write(`data: ${JSON.stringify({ type: 'state', payload: domain.snapshot(), at: Date.now() })}\n\n`); } catch {}
      req.on('close', () => clients.delete(res));
      return;
    }

    try {
      if (req.method === 'GET' && p === '/api/state') return sendJson(res, 200, { ok: true, data: domain.snapshot() });

      if (req.method === 'POST' && p === '/api/connect') {
        const body = await readBody(req);
        const r = await domain.connect(readIdentity(body), String(body.accountId || 'default'), { headless: body.headless !== false });
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      // 显式切换活动身份：有任务/授权时返回 409 + 阻断清单，force 才停旧身份
      if (req.method === 'POST' && p === '/api/identity/switch') {
        const body = await readBody(req);
        const r = await domain.switchIdentity(readIdentity(body), readAccountId(body), { force: body.force === true });
        if (isOk(r)) return sendJson(res, 200, { ok: true, data: r.value });
        const code = r.error?.code === 'NEED_STOP' ? 409 : 400;
        return sendJson(res, code, { ok: false, code: r.error?.code || null, blockers: r.error?.blockers || [], error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/authorize') {
        const body = await readBody(req);
        // 扫码授权一律使用可见浏览器窗口；headless 只对已授权的连接/任务生效
        const r = await domain.authorize(readIdentity(body), String(body.accountId || 'default'), { timeoutMs: Number(body.timeoutMs) || undefined });
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/authorize/cancel') {
        const body = await readBody(req);
        const r = readIdentity(body)
          ? await domain.cancelAuthorize(readIdentity(body), String(body.accountId || 'default'))
          : await domain.cancelAnyAuthorize(String(body.accountId || 'default'));
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/disconnect') {
        const r = await domain.disconnect();
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true } : { ok: false, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/purge') {
        const body = await readBody(req);
        // 单身份清除绝不牵连另一身份；全部清除必须显式 scope=all
        const r = readPurgeScope(body) === 'all'
          ? await domain.purgeAll()
          : await domain.purgeAccount(readIdentity(body), readAccountId(body));
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/goods') {
        const body = await readBody(req);
        const r = await domain.fetchGoods(readIdentity(body), String(body.accountId || 'default'));
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/popup/start') {
        const body = await readBody(req);
        await domain.saveConfig(readIdentity(body), readAccountId(body), { popup: body.config });
        const r = await domain.startPopup(readIdentity(body), readAccountId(body), body.config || {});
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/popup/jump') {
        const body = await readBody(req);
        const r = await domain.jumpTo(readIdentity(body), readAccountId(body), Number(body.position));
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/comment/start') {
        const body = await readBody(req);
        await domain.saveConfig(readIdentity(body), readAccountId(body), { comment: body.config });
        const r = await domain.startAutoComment(readIdentity(body), readAccountId(body), body.config || {});
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/comment/send') {
        const body = await readBody(req);
        const r = await domain.sendBatch(readIdentity(body), readAccountId(body), body.messages, body.count);
        // code 是附加字段：老客户端忽略，新客户端据此把「未确认」显示成待人工核查
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, code: r.error?.code || null, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/listener/start') {
        const body = await readBody(req);
        const r = await domain.startListener(readIdentity(body), String(body.accountId || 'default'), body.config || { source: 'control' });
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/listener/reply') {
        const body = await readBody(req);
        const r = await domain.reply(readIdentity(body), readAccountId(body), String(body.content || ''));
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, code: r.error?.code || null, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/shelf/available') {
        const body = await readBody(req);
        const r = await domain.shelfListAvailable(readIdentity(body), String(body.accountId || 'default'));
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/shelf/live') {
        const body = await readBody(req);
        const r = await domain.shelfListLive(readIdentity(body), String(body.accountId || 'default'));
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/shelf/add') {
        const body = await readBody(req);
        const r = await domain.shelfAdd(readIdentity(body), String(body.accountId || 'default'), body.ids);
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/shelf/remove') {
        const body = await readBody(req);
        const r = await domain.shelfRemove(readIdentity(body), String(body.accountId || 'default'), body.ids);
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/ai/config') {
        const body = await readBody(req);
        const r = await domain.aiSetConfig(body.config || {});
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/ai/confirm') {
        const body = await readBody(req);
        const r = await domain.aiConfirm(String(body.id || ''));
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, code: r.error?.code || null, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/ai/reject') {
        const body = await readBody(req);
        const r = await domain.aiReject(String(body.id || ''));
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true } : { ok: false, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/ai/start') {
        const body = await readBody(req);
        // AI 必须绑定到明确的中控台；不传身份一律拒绝，由 domain 明确报错
        const r = await domain.aiStart(readIdentity(body), readAccountId(body));
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/ai/stop') {
        const r = await domain.aiStop();
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      if (req.method === 'GET' && p === '/api/ai/models') {
        const r = await domain.aiModels();
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      // ===== 开播探测 + 自动启停 =====
      if (req.method === 'POST' && p === '/api/live/config') {
        const body = await readBody(req);
        const r = await domain.setAutoStartConfig(readIdentity(body), readAccountId(body), body.config || {});
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/live/watch') {
        const body = await readBody(req);
        const id = readIdentity(body), acc = readAccountId(body);
        const r = body.enabled === false
          ? await domain.stopLiveWatch(id, acc)
          : await domain.startLiveWatch(id, acc, body.config || undefined);
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      // ===== 红包 / 福袋 =====
      if (req.method === 'POST' && p === '/api/redpacket/preview') {
        const body = await readBody(req);
        const r = await domain.previewRedPacket(readIdentity(body), readAccountId(body));
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/redpacket/send') {
        const body = await readBody(req);
        // confirm 必须为字面量 true：不可逆操作不接受"缺省即同意"
        const r = await domain.sendRedPacket(readIdentity(body), readAccountId(body), {
          token: body.token, duration: body.duration, confirm: body.confirm === true,
        });
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/redpacket/clear-irreversible') {
        const body = await readBody(req);
        // 必须带身份：标记属于「哪个身份的红包被作废/投放」，不允许另一身份清除
        const r = await domain.clearIrreversible(readIdentity(body));
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
      if (req.method === 'POST' && p === '/api/task/stop') {
        const body = await readBody(req);
        // 停止必须显式身份：两个身份可能共用同一 accountId，按账号反推会停错任务
        const r = await domain.stopTask(readIdentity(body), readAccountId(body), String(body.type || ''));
        return sendJson(res, isOk(r) ? 200 : 400, isOk(r) ? { ok: true, data: r.value } : { ok: false, error: r.error.message });
      }
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e?.message || '请求处理失败' });
    }
    return sendJson(res, 404, { error: 'not_found' });
  });

  await new Promise((resolve, reject) => {
    const onError = (e) => reject(e);
    server.once('error', onError);
    server.listen(listen.port, listen.host, () => { server.off('error', onError); resolve(); });
  });

  domain = new DouyinDomain({ dataDir, logger: log, emit, agent: context.agent || null });
  await domain.init();
  log.info('miniapp.douyin.listening');

  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    // 先中止进行中的扫码授权等待，否则 dispose 会被未完成的 login 拖住
    try { domain.cancelAllAuth(); } catch {}
    signal.removeEventListener('abort', onAbort);
    for (const res of clients) { try { res.end(); } catch {} }
    clients.clear();
    await new Promise(r => server.close(r));
    await domain.dispose();
    log.info('miniapp.douyin.disposed');
  };
  const onAbort = () => { void dispose(); };
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) await dispose();

  // port/domain 供「HTTP 路由 → domain → 会话」整链回归使用（Host 只取 dispose）
  return { dispose, port: server.address()?.port, domain };
}
