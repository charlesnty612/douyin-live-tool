# 模块化拆分进度与债务（分支 fix/code-review-round2-2026-12-02）

> 本文件随每步提交更新，供验收与交接；数据以实测为准。

## 第一步（结构门禁 + 通用基座）— 已完成
- 结构判据脚本 `scripts/structure-check.mjs` 已并入 `scripts/test-all.mjs`。
- 基线外置在 `scripts/structure-baseline.json`（显式、可 review 的改动）。
- 新增基座：`ports/clock.mjs`、`ports/events.mjs`、`jobs-runtime.mjs`。
- `domain.mjs`：1935 → 1919 行（净减 16）；`app.js` 1398 未动。
- 全量回归：35 文件 / 1086 项 / 0 崩溃 / 0 失败。

## 债务台账
| # | 债务 | 触发删除的时点 | 状态 |
|---|------|----------------|------|
| D1 | `tasks.mjs` 的 5 个基座兼容再导出 | 第二步结束时删除并迁调用方 | **已关闭**：`tasks.mjs` 再导出已删；`code-review-round2.test.mjs` 的 `createIntervalTask`、`loop-regression.test.mjs` 的 `runWithRetry` 改从 `jobs-runtime.mjs` 导入（`buildQueue/prepareMessages` 仍从 `tasks.mjs`），断言语义未改 |

## 第二步（搬 accounts 与 live-watch）— 已完成
- 新增 `services/accounts.mjs`(666) 与 `services/live-watch.mjs`(221)，纯搬迁：方法体逐字取自 domain，仅两个 #私有方法改 _ 前缀（私有语法搬出类后不可用，行为不变）；install 装回 domain 实例，this.X 仍指向同一份状态。
- `domain.mjs`：1919 → 1072 行（净减 847）；`app.js` 1398 未动。
- 债务 D1 已关闭（见上表）；两处测试只改导入取法，断言语义未改。
- 结构门禁 5/5 PASS；全量 35/1086/0/0。

## 后续步骤
第三步搬 catalog/shelf 与 red-packet；第四步搬 ai 与 logs/stats，domain 退成门面。
