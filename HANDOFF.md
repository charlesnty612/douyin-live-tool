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

## 第三步-a（搬 catalog/shelf 选品与货架编排）— 已完成
- 新增 `services/catalog.mjs`(254)，纯搬迁：8 个方法 startPopup / startPopupWithConfig / jumpTo / fetchGoods / shelfListAvailable / shelfListLive / shelfAdd / shelfRemove，函数体逐字取自 domain，install 装回实例，调用方零改动。
- `domain.mjs`：1072 → 834 行（净减 238）；`app.js` 1398 未动。
- 测试取法变更 1 处：`popup-sequence.test.mjs` 第 100-101 行源码取法由单读 domain.mjs 改为拼接 domain.mjs + services/catalog.mjs；5 条断言文本/语义均未改（仍校验 gate.stillCurrent / shouldCancelAfterDisplay / gate.bumpJump / popup-schedule import / 无 turnEpoch）。
- 基线随步收紧：domain.mjs 1935 → 834 实测值。结构门禁 PASS；全量 35/1086/0/0。

## 后续步骤
第三步-b 搬 red-packet（含夹在 AI 段的 redPacketSnapshot）；第四步搬 ai 与 logs/stats，domain 退成门面；前端拆 api.mjs 与 views/。
