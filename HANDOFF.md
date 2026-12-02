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
| D1 | `tasks.mjs` 仍再导出 `createBreaker / sleep / runWithRetry / STOP_IDLE_TIMEOUT_MS / createIntervalTask` 五个基座函数，仅为兼容 `code-review-round2.test.mjs`、`loop-regression.test.mjs` 的旧导入路径 | **搬 accounts/live-watch（第二步）结束时**：必须删除这 5 个再导出，并把两处测试导入迁到 `jobs-runtime.mjs`（`buildQueue/prepareMessages` 仍留在 `tasks.mjs`），不许长期留着 | 待第二步关闭 |

## 第二步（搬 accounts 与 live-watch）— 待做
纯搬迁、单独一次提交；若方案与代码不符先隔离取证再报裁决。
