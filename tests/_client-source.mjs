// 取法辅助：把前端按能力拆出的分片按 server.mjs 的固定顺序拼回单一源码，
// 与浏览器实际收到的 /app.js 逐字一致。只改变「从哪里取源码」，不改任何断言语义。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.resolve(HERE, '../miniapp/client');
const PARTS = ['views/state.mjs','api.mjs','views/common.mjs','views/auth.mjs','views/popup.mjs','views/comment.mjs','views/shelf.mjs','views/ai.mjs','views/realtime.mjs','views/live.mjs','views/redpacket.mjs','app.js'];

export function clientSource() {
  return PARTS.map(f => readFileSync(path.join(CLIENT, f), 'utf8')).join('');
}
