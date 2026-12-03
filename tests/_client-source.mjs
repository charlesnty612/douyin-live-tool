// 取法辅助：把前端按能力拆出的分片按 parts.json 登记的顺序拼回单一源码，
// 与浏览器实际收到的 /app.js 逐字一致。只改变「从哪里取源码」，不改任何断言语义。
// 取法变更（本批）：拼接实现收口到与 server 共用的 miniapp/node/lib/client-source.mjs，两处不再各写一份。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadClientSource } from '../miniapp/node/lib/client-source.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.resolve(HERE, '../miniapp/client');

export function clientSource() {
  return loadClientSource(CLIENT);
}
