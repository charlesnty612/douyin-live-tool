#!/usr/bin/env node
// 结构判据机械卡口：domain 行数 / 前端单文件行数 / 单服务行数 / 服务间 import 禁则。
// 逐项打印「检查项 / 当前值 / 基线 / 是否超标 / 超多少」，任一项超标则 exit 1。
// 判据的唯一事实源是 structure-baseline.json（显式、可 review 的基线改动）；
// 本脚本只读它，不把基线写死在代码里。并入 test-all，靠脚本卡而不是靠自觉。
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOMAIN = path.join(ROOT, 'miniapp/node/lib/domain.mjs');
const APP = path.join(ROOT, 'miniapp/client/app.js');
const SERVICES = path.join(ROOT, 'miniapp/node/lib/services');
const BASELINE = path.join(ROOT, 'scripts/structure-baseline.json');

let baseline;
try {
  baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
} catch (e) {
  console.error('STRUCTURE FAIL: 无法读取基线文件 ' + BASELINE + '：' + (e?.message || e));
  process.exit(1);
}
const MAX = baseline.maxLines || {};
for (const key of ['miniapp/node/lib/domain.mjs', 'miniapp/client/app.js']) {
  if (!Number.isInteger(MAX[key])) {
    console.error('STRUCTURE FAIL: 基线文件缺少 ' + key + ' 的行数上限');
    process.exit(1);
  }
}
if (!Number.isInteger(baseline.serviceMaxLines)) {
  console.error('STRUCTURE FAIL: 基线文件缺少 serviceMaxLines');
  process.exit(1);
}
if (!Number.isInteger(baseline.clientMaxLines)) {
  console.error('STRUCTURE FAIL: 基线文件缺少 clientMaxLines');
  process.exit(1);
}

// 与 wc -l 同口径：末尾换行不额外算一行。
function lineCount(file) {
  const text = readFileSync(file, 'utf8');
  if (!text.length) return 0;
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

const checks = [];
function check(name, current, baseline, { upper = true } = {}) {
  const over = upper ? current - baseline : baseline - current;
  const bad = over > 0;
  checks.push({ name, current, baseline, over, bad, upper });
}

// 1) domain.mjs 行数：基线来自 structure-baseline.json（当前工作分支实测），只准降不准升。
check('domain.mjs 行数', lineCount(DOMAIN), MAX['miniapp/node/lib/domain.mjs']);
// 2) 前端单文件 app.js 行数：同上。
check('app.js 行数', lineCount(APP), MAX['miniapp/client/app.js']);

// 2b) 前端拆分文件登记进单文件上限 clientMaxLines：client/api.mjs 与 client/views/*.mjs 逐文件卡。
const CLIENT_API = path.join(ROOT, 'miniapp/client/api.mjs');
if (existsSync(CLIENT_API)) check('client/api.mjs 行数', lineCount(CLIENT_API), baseline.clientMaxLines);
const VIEWS = path.join(ROOT, 'miniapp/client/views');
const viewFiles = existsSync(VIEWS) ? readdirSync(VIEWS).filter((f) => f.endsWith('.mjs')) : [];
for (const f of viewFiles) check('view ' + f + ' 行数', lineCount(path.join(VIEWS, f)), baseline.clientMaxLines);

// 3) 单服务文件 ≤ 700 行（lib/services/ 下；目录不存在则 0 个文件，自然通过）。
// 4) lib/services/ 下服务之间不得互相 import（只能依赖 ports / 纯工具）。
const serviceFiles = existsSync(SERVICES)
  ? readdirSync(SERVICES).filter((f) => f.endsWith('.mjs'))
  : [];
for (const f of serviceFiles) {
  check(`服务 ${f} 行数`, lineCount(path.join(SERVICES, f)), baseline.serviceMaxLines);
}
let crossImports = [];
for (const f of serviceFiles) {
  const text = readFileSync(path.join(SERVICES, f), 'utf8');
  const re = /(?:from\s+|import\s*\()\s*['"]\.\/([^'"]+\.mjs)['"]/g;
  let m;
  while ((m = re.exec(text))) {
    if (serviceFiles.includes(m[1])) crossImports.push(`${f} -> ${m[1]}`);
  }
}
check('服务间互相 import（处）', crossImports.length, 0);

let failed = 0;
for (const c of checks) {
  const cmp = c.upper ? '<=' : '>=';
  const tag = c.bad ? 'FAIL' : 'OK  ';
  if (c.bad) failed++;
  const detail = c.bad ? `超 ${c.over}` : `余 ${-c.over}`;
  console.log(tag + ' | ' + c.name.padEnd(30) + ' | 当前 ' + String(c.current).padStart(5)
    + ' | 基线 ' + String(c.baseline).padStart(5) + ' (' + cmp + ') | ' + detail);
}
if (crossImports.length) {
  console.log('  服务间 import 明细：' + crossImports.join(', '));
}
console.log('STRUCTURE ' + (failed === 0 ? 'PASS' : 'FAIL') + ' ' + (checks.length - failed) + '/' + checks.length);
process.exit(failed === 0 ? 0 : 1);
