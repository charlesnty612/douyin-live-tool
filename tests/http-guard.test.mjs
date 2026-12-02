// Phase 1 回归：本地 HTTP 信任边界（Content-Type / Host / Origin / 自定义头 / 1MB 上限）
// 与启动顺序、优雅停机。用真实 http 请求打真实 server.mjs，不触发任何抖音业务。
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

// 直接发请求，headers 完全由用例决定（模拟攻击面）
function raw(port, { method = 'POST', pathname = '/api/state', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    let settled = false;
    const h = { ...headers };
    // 显式声明 chunked 时不能再塞 content-length（同时给两个会让服务端走长度预检而不是流式上限）
    if (data && !/chunked/i.test(String(h['transfer-encoding'] || ''))) h['content-length'] = Buffer.byteLength(data);
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers: h }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      const finish = () => {
        if (settled) return;
        settled = true;
        let json = null;
        try { json = JSON.parse(buf); } catch {}
        resolve({ status: res.statusCode, body: json, text: buf });
      };
      res.on('data', (c) => { buf += c; });
      res.on('end', finish);
      // 超限请求在响应写完后就断连：客户端可能先收到 ECONNRESET，已拿到状态码时应视为完成
      res.on('error', finish);
    });
    req.on('error', (e) => { if (!settled) reject(e); });
    // 服务端在 413 后主动断连：底层 socket 的 error 必须自己吞掉，
    // 否则 request 结束后它就是一个没有监听者的 'error' 事件（会直接打崩进程）
    req.on('socket', (s) => s.on('error', () => {}));
    if (data) {
      // 大体积用例的服务端会先回 413 再断连：写入失败属预期，不能让 write 抛出去
      try { req.write(data); } catch { /* 连接已被对端关闭 */ }
    }
    try { req.end(); } catch { /* 同上 */ }
  });
}
const JSON_HEADERS = { 'content-type': 'application/json', 'x-miniapp-request': '1' };

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-http-'));
// 预置一个损坏状态文件：验证「先 init 再 listen」且启动不崩
await fs.writeFile(path.join(tmpRoot, 'state.json'), '{"accounts":', 'utf8');

const app = await start({
  listen: { port: 0, host: '127.0.0.1' },
  dataDir: tmpRoot,
  logger: { info() {}, warn() {}, error() {} },
  signal: new AbortController().signal,
  pluginRoot: PLUGIN_ROOT,
  agent: null,
});
const { port, domain } = app;
domain.deps = {
  connectPage: async () => ok(true), login: async () => ok(true), getAccountName: async () => ok('acc'),
  isLive: async () => ok(false), performPopup: async () => ok(true), cancelPopup: async () => ok(true),
  fetchGoodsList: async () => ok({ items: [], skipped: 0 }), postComment: async () => ok(false),
  startControlListener: () => () => {}, startCompassListener: async () => ok({ stop: async () => {} }),
  listAvailable: async () => ok([]), listLive: async () => ok([]), addGoods: async () => ok({ items: [] }),
  removeGoods: async () => ok({ items: [] }), previewRedPacket: async () => ok({ identity: 'x', amount: 1, count: 1 }),
  sendRedPacket: async () => ok({}),
};

try {
  // 0. 启动：损坏状态时仍能起来，并把原因暴露出来
  check('0.1 先 init 后 listen：损坏状态不影响启动', typeof port === 'number' && port > 0, port);
  check('0.2 损坏原因可在 state 里看到', /损坏/.test(String((await raw(port, { method: 'GET', pathname: '/api/state', headers: {} })).body?.data?.runtime?.lastErrorHistory || '')));

  // 1. Content-Type：text/plain 简单请求必须 415
  {
    const r = await raw(port, { headers: { 'content-type': 'text/plain' }, body: { scope: 'all' }, pathname: '/api/purge' });
    check('1.1 text/plain 被 415 拒绝', r.status === 415 && r.body?.code === 'unsupported_media_type', r);
  }
  // 2. 缺自定义头：跨站简单请求无法携带，必须 403
  {
    const r = await raw(port, { headers: { 'content-type': 'application/json' }, body: {}, pathname: '/api/purge' });
    check('2.1 缺 X-Miniapp-Request 被 403 拒绝', r.status === 403 && r.body?.code === 'missing_request_header', r);
  }
  // 3. 跨源 Origin
  {
    const r = await raw(port, { headers: { ...JSON_HEADERS, origin: 'http://evil.example' }, body: {} });
    check('3.1 跨源 Origin 被 403 拒绝', r.status === 403 && r.body?.code === 'origin_not_allowed', r);
  }
  // 4. 非回环 Host（DNS rebinding）
  {
    const r = await raw(port, { headers: { ...JSON_HEADERS, host: 'evil.example:1234' }, body: {} });
    check('4.1 非本机 Host 被 403 拒绝', r.status === 403 && r.body?.code === 'host_not_allowed', r);
  }
  // 5. 1 MB 上限
  {
    const big = 'x'.repeat(1024 * 1024 + 16);
    const r = await raw(port, { headers: JSON_HEADERS, pathname: '/api/purge', body: '{"pad":"' + big + '"}' });
    check('5.1 超过 1 MB 被 413 拒绝', r.status === 413 && r.body?.code === 'payload_too_large', { status: r.status, code: r.body?.code });
  }
  // 5b. 无 Content-Length（chunked）超限：仍按读到的字节数拦下
  {
    const r = await raw(port, { headers: { 'content-type': 'application/json', 'x-miniapp-request': '1', 'transfer-encoding': 'chunked' }, pathname: '/api/purge', body: 'x'.repeat(1024 * 1024 + 32) });
    check('5b.1 chunked 超限被 413 拒绝', r.status === 413 && r.body?.code === 'payload_too_large', { status: r.status, code: r.body?.code });
  }
  // 6. 合法请求放行（证明上面不是全拒）
  {
    const r = await raw(port, { headers: JSON_HEADERS, body: { id: 'no-such' }, pathname: '/api/ai/reject' });
    check('6.1 同源 + JSON + 自定义头的请求被放行', r.status === 200 && r.body?.ok === true, r);
    const g = await raw(port, { method: 'GET', pathname: '/api/state', headers: {} });
    check('6.2 GET /api/state 正常', g.status === 200 && g.body?.ok === true, g.status);
    const page = await raw(port, { method: 'GET', pathname: '/dashboard', headers: {} });
    check('6.3 页面路由正常', page.status === 200 && /<!doctype html>/i.test(page.text), page.status);
  }
  // 7. 坏 JSON 明确 400（不是 500）
  {
    const r = await raw(port, { headers: JSON_HEADERS, pathname: '/api/purge', body: '{oops' });
    check('7.1 非法 JSON 返回 400 bad_json', r.status === 400 && r.body?.code === 'bad_json', r);
  }
  // 8. 优雅停机：SSE 长连接不能让 dispose 卡住
  {
    const sse = http.request({ host: '127.0.0.1', port, method: 'GET', path: '/api/events', headers: {} });
    sse.on('error', () => {});
    sse.on('socket', (s) => s.on('error', () => {}));
    const opened = await new Promise((resolve) => {
      sse.on('response', (res) => { res.once('data', () => resolve(true)); res.resume(); });
      sse.on('error', () => resolve(false));
      sse.end();
    });
    check('8.1 SSE 已连接', opened === true);
    const t0 = Date.now();
    await app.dispose();
    const cost = Date.now() - t0;
    check('8.2 dispose 在 2 秒内完成（SSE 已显式结束）', cost < 2000, cost);
    const closed = await raw(port, { method: 'GET', pathname: '/api/state', headers: {} }).then(() => false, () => true);
    check('8.3 dispose 后端口不再接受请求', closed === true);
    try { sse.destroy(); } catch {}
  }
} finally {
  try { await app.dispose(); } catch {}
  try { await fs.rm(tmpRoot, { recursive: true, force: true }); } catch {}
}

console.log('SUMMARY', pass, 'passed,', fails.length, 'failed');
for (const f of fails) console.log('  FAIL', f);
process.exit(fails.length ? 1 : 0);
