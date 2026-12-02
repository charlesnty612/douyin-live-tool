#!/usr/bin/env node
// 全量非 E2E 回归入口（项目内唯一测试命令）：node scripts/test-all.mjs
//
// 为什么单独写成脚本而不是塞进 package.json 的 scripts：
// 根 package.json 是 Mini App 的清单文件（mcode.schemaVersion / miniApp 入口），
// 往里加字段有触发宿主清单校验失败的风险，而测试命令只影响本地开发。
//
// 逐个子进程跑每个 *.test.mjs，并**显式检测空 SUMMARY**：
// 若某个测试崩在加载阶段（语法错误、循环导入、顶层 throw），它不会打印 SUMMARY，
// 只把各进程的 passed 相加会看不到这处崩溃——这里把"没有 SUMMARY"当作失败上报。
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TESTS = path.resolve(HERE, '..', 'tests');

const files = readdirSync(TESTS).filter((f) => f.endsWith('.test.mjs')).sort();
if (files.length === 0) {
  console.error('没有找到任何 *.test.mjs');
  process.exit(1);
}

let totalPassed = 0;
const failures = [];
const crashed = [];

// 结构判据门禁：并入 test-all，靠脚本卡而不是靠自觉（见 structure-check.mjs）。
const sc = spawnSync(process.execPath, [path.join(HERE, 'structure-check.mjs')], { encoding: 'utf8' });
process.stdout.write(sc.stdout || '');
process.stderr.write(sc.stderr || '');
const structureOk = sc.status === 0;

for (const file of files) {
  const res = spawnSync(process.execPath, [path.join(TESTS, file)], { encoding: 'utf8' });
  const out = `${res.stdout || ''}${res.stderr || ''}`;
  const line = out.split(/\r?\n/).find((l) => l.startsWith('SUMMARY'));
  if (!line) {
    crashed.push(file);
    console.error(`CRASH ${file}\n${out.split(/\r?\n/).slice(-6).join('\n')}`);
    continue;
  }
  const passed = Number(line.replace(/SUMMARY (\d+) passed.*/, '$1'));
  const failed = Number(line.replace(/.*, (\d+) failed/, '$1'));
  totalPassed += Number.isFinite(passed) ? passed : 0;
  if (failed > 0 || res.status !== 0) {
    failures.push(file);
    for (const l of out.split(/\r?\n/).filter((l) => l.startsWith('FAIL'))) console.error(l);
  }
  console.log(`${file.padEnd(30)} ${line}`);
}

console.log(`FILES ${files.length} TOTAL ${totalPassed} CRASH ${crashed.length} FAILSET ${failures.length} STRUCTURE ${structureOk ? 'OK' : 'FAIL'}`);
process.exit(crashed.length === 0 && failures.length === 0 && structureOk ? 0 : 1);
