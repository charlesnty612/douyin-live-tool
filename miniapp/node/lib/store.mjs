// 轻量持久化：dataDir 原子写（写临时文件后 rename），敏感字段不落明文日志
import fs from 'node:fs/promises';
import path from 'node:path';

export class Store {
  constructor(dataDir) { this.dataDir = dataDir; this.file = path.join(dataDir, 'state.json'); }
  async load() {
    try { const raw = await fs.readFile(this.file, 'utf8'); return JSON.parse(raw); }
    catch { return { accounts: [], configs: {}, listenerState: {} }; }
  }
  async write(state) {
    await fs.mkdir(this.dataDir, { recursive: true });
    const tmp = this.file + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
    await fs.rename(tmp, this.file);
  }
}
