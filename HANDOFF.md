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

## 第三步-b（搬 red-packet 红包编排）— 已完成
- 新增 `services/red-packet.mjs`(185)，纯搬迁：7 个方法 redPacketSnapshot / previewRedPacket / sendRedPacket / clearIrreversible / prunePendingRedPackets / discardRedPacketsFor / discardRedPackets。其中 redPacketSnapshot 夹在 AI 段（aiModels 之后、红包段注释之前），按能力归红包一并迁出，domain 不留。
- 两个 token 常量 RED_PACKET_TOKEN_TTL_MS / RED_PACKET_TOKEN_MAX 迁到服务内并透明再导出，对外导入路径不变（red-packet-safety.test.mjs 断言未改）。
- `domain.mjs`：834 → 667 行（净减 167）；`app.js` 1398 未动。
- 测试取法变更 1 处：`code-review-round2.test.mjs` 第 285 行 domSrc 取法由单读 domain.mjs 改为拼接 domain.mjs + services/red-packet.mjs；P1-3 断言文本与语义未改。（P1-4 aiSetConfig 将在第四步-a 拼 ai 服务时同样处理。）
- 基线随步收紧：domain.mjs 834 → 667 实测值。结构门禁 PASS；全量 35/1086/0/0。

## 第四步-a（搬 ai 到 services）— 已完成
- 新增 `services/ai.mjs`(68)，纯搬迁：7 个方法 persistAi / aiSetConfig / aiStart / aiStop / aiConfirm / aiReject / aiModels，函数体逐字取自 domain，install 装回实例，调用方零改动。
- `domain.mjs`：667 → 612 行（净减 55）；`app.js` 1398 未动。
- 关于 logs/stats 的取证结论：全仓扫描（排除 vendor）+ server.mjs 路由清单确认——domain.mjs 与 node/lib 中**没有**任何名为 log/stats/getStats 的领域方法，也没有 `/api/logs`、`/api/stats` 路由；「logs/stats」只存在于客户端（app.js 的 runlog 运行日志面板 + AI stats 展示 + 状态栏计数）。因此 node 侧无「logs/stats 方法」可搬，该能力将在第四步-b 前端拆分时落成 `client/views/` 下的日志/统计视图模块。这一步是方案措辞与代码事实的对齐，不是跳过。
- 测试取法变更 1 处：`code-review-round2.test.mjs` domSrc 拼接再加 services/ai.mjs；P1-4 断言文本与语义未改。
- 基线随步收紧：domain.mjs 667 → 612 实测值。结构门禁 PASS；全量 35/1086/0/0。

## 第四步-b（前端拆分）— 已完成
- app.js 1398 行按原顺序纯拆成 12 个分片：`views/state.mjs`(174) / `api.mjs`(94，所有 fetch 与错误归一) / `views/common.mjs`(31) / `views/auth.mjs`(338) / `views/popup.mjs`(46) / `views/comment.mjs`(86) / `views/shelf.mjs`(92) / `views/ai.mjs`(190) / `views/realtime.mjs`(151) / `views/live.mjs`(70) / `views/redpacket.mjs`(73) / 瘦入口 `app.js`(64)。拼接字节与原 app.js 完全一致（仅每片顶部加了一行 `//` 说明注释）。
- server.mjs 按固定顺序把分片拼回单一 `/app.js` 响应：URL、事件名、字段、文案零变更，浏览器行为不变，无构建步骤。
- logs/stats 在此步落成前端能力：运行日志在 api.mjs（setStatus/setError/logLine/runlog 归一），统计/任务状态在 views/realtime.mjs（renderStatusBar/syncTaskUi）与 views/ai.mjs（AI stats 展示）——与上一步取证结论一致。
- 基线随步收紧：app.js 1398 → 64；新增 clientMaxLines=700，登记 api.mjs 与 views/*.mjs 单文件上限。
- 测试取法变更 3 处（断言文本/语义均未改）：新增 `tests/_client-source.mjs` 按 server 顺序拼接前端源码；`client-account.test.mjs`、`markup.test.mjs`、`code-review-round2.test.mjs` 的源码取法由单读 app.js 改为 `clientSource()`（拼接源）。P0-11/12/13、$() id 校验、账号回填断言全部保持原样。
- 结构门禁 PASS；全量 35/1086/0/0。

## 第五步-a（前端分片清单外置 + 登记守卫）— 已完成
- 顺序表从 `server.mjs` 抽到 `miniapp/client/parts.json`（12 项有序数组），server 与 `tests/_client-source.mjs` 共读同一份，消除两处顺序表漂移。
- 新增 `tests/client-parts.test.mjs`：views/*.mjs 每个恰好登记一次、清单无幽灵文件、拼接顺序钉死快照、app.js 必须在最后。
- 取法变更 1 处（断言语义未变）：`tests/_client-source.mjs` 的 PARTS 由内建常量改为读 parts.json；`server.mjs` 的 CLIENT_PARTS 同理由内建常量改为读清单。
- 突变验证两向均成立：①临时加未登记 `views/__mutation_probe.mjs` → `FAIL views/__mutation_probe.mjs 恰好登记一次 :: 实际 0 次`（红），删除回 `SUMMARY 16 passed, 0 failed`；②清单临时登记不存在的 `views/__phantom_not_on_disk.mjs` → 3 条 FAIL（红），还原回绿。
- 全量 36 文件 / 1102 项 / 0 崩溃 / 0 失败；STRUCTURE OK。

## 第六步-a（搬 comment/listener 到 services）— 已完成
- 新增 `services/comment.mjs`(213)，纯搬迁：7 个方法 startAutoComment / startCommentWithConfig / sendBatch / startListener / onComment / listenerRecent / reply，函数体逐字取自 domain，仅 class 方法声明改为顶层函数声明（行为不变）；install 装回实例，this.X 仍指向同一份状态。服务间零 import。
- `domain.mjs`：612 → 413 行（净减 199；搬走 201 行块 + 2 行 install/import）；`app.js` 64 行未动。
- 测试零改动（这批无源码文本断言落在 comment 段）；全量 36/1102/0/0；STRUCTURE PASS 20/20。
- 基线随步收紧：domain.mjs 612 → 413。

## 第六步-b（搬 obstacle 到 services）— 已完成
- 新增 `services/obstacle.mjs`(59)，纯搬迁：4 个方法 obstacleGuardFor / refreshObstacle / stopObstacleFor / stopAllObstacles，函数体逐字取自 domain，仅 class 方法声明改顶层函数声明；install 装回实例。只依赖 `../obstacle.mjs` 纯工具，服务间零 import。
- `domain.mjs`：413 → 366 行（净减 47；搬走 49 行块 + 2 行 install/import）；`app.js` 64 行未动。
- 命名说明：保留 obstacle 而非 popup-guard，因为它守的是「弹窗遮挡引导」这一类页面遮挡，且 domain 早有同名纯工具 `obstacle.mjs`（createObstacleGuard / OBSTACLE_SELECTORS），服务与工具同名同prefix 便于定位。
- 测试零改动（无源码文本断言落在 obstacle 段）；全量 36/1102/0/0；STRUCTURE PASS 21/21。
- 基线随步收紧：domain.mjs 413 → 366。

## 第六步-c（搬 stop/cleanup 到 services）— 已完成
- 新增 `services/lifecycle.mjs`(124)，纯搬迁：5 个方法 stopTask / stopAllFor / stopAllTasks / saveConfig / dispose，函数体逐字取自 domain，仅 class 方法声明改顶层函数声明；模块级 `TASK_LABELS` 随 stopTask 一并迁入（值未变）；install 装回实例。服务间零 import。
- `domain.mjs`：366 → 257 行（净减 109；搬走 110 行块 + 2 行 install/import − 1 行 TASK_LABELS）；`app.js` 64 行未动。
- 命名说明：用 lifecycle 而非 stop/cleanup —— 这一块除停止/清理外还含 `saveConfig`（配置落盘）与 `dispose`（整体释放），覆盖的是「实例生命周期」而非单纯停止；stop/cleanup 只是其中一段。
- 测试零改动（无源码文本断言落在 lifecycle 段）；全量 36/1102/0/0；STRUCTURE PASS 22/22。
- 基线随步收紧：domain.mjs 366 → 257。

## 剩余内容与不再继续拆的理由
domain.mjs 257 行，剩余为：`constructor`（装配依赖/状态/装 8 个服务）、`sanitizeState`（磁盘状态形状校验）、`init`（加载+迁移+启动广播）、`migrateConfigs`（旧配置迁移）、`snapshot`（对外状态视图）、`persist` / `publish`（落盘/广播）。
- 这些是「纯状态入口 + 装配门面」：所有业务能力已迁至 8 个服务，domain 只持有 this.* 状态并把同名公开方法装回实例；再拆只会得到一堆只读写 this.state 的碎文件，既不减少耦合也不改善边界，属于为凑数字硬拆。
- 早前遗留的两行 `// ===== 身份边界 =====` 注释（其描述的方法在第二步已迁到 accounts.mjs）原样保留，不在本批改动范围，不为此引入额外 diff。

## 后续步骤
无。domain.mjs 257 行（目标 ≤600 已达标）；待 Bunny 验收。


## 配置备份：可持久化字段清单（导出白名单口径）

口径：只备份配置；不备份 cookie / 登录态 / 令牌 / 账号凭据 / 本机路径 / 运行态（绑定、任务、日志）。
机器可读的分类表在 `miniapp/node/lib/config-backup.mjs`（`CONFIG_FIELDS` / `STATE_SECTIONS`），下表是它的人类可读版。
白名单完整性由 `tests/config-backup.test.mjs` 看守：新增字段漏归类会变红，不会静默带出。

| 持久化位置 | 字段 | 归类 | 导出 | 理由 |
|---|---|---|---|---|
| state.configs.ai | autoSend、model、prompt、triggerKeywords、excludeKeywords、keywordReply、perMinute、maxConcurrent | 用户偏好 | 是 | 回复策略与关键词固定话术，属于用户配置 |
| state.configs.ai | enabled | 运行态 | 否 | AI 是否在运行；导出等于把上次开关当配置，导入等于绕过启停授权 |
| state.configs.ai | bind | 运行态 | 否 | 绑定的中控台会话，换机/换号后失效 |
| state.configs.ai | sessionId | 运行态 | 否 | AI 生成会话 id，仅内存，不落 state |
| configs['身份::账号'].popup | loopMode、displayMs、gapMs | 用户偏好 | 是 | 讲解参数 |
| configs['身份::账号'].popup | goodsItems、goodsSequences | 场次数据 | 否 | 商品 ID/名称与序号，只对同一场直播有效 |
| configs['身份::账号'].comment | messages（含 pinTop）、random、extraSpaces、scheduler.interval | 用户偏好 | 是 | 话术库与节奏 |
| configs['身份::账号'].comment | unlimitedLength | 内部开关 | 否 | 界面不提供的调试口，不进备份 |
| configs['身份::账号'].autoStart | enabled、autoMessage、autoPopup、autoReply、replySource | 用户偏好 | 是 | 保存的编排意图（不是运行中的任务状态） |
| state.accounts[] | id、identity、platform、name | 账号标识 | 否 | 平台账号 ID + 主播/店铺名；不是凭据，但属于账号信息，且导入会造出没有登录态的账号记录。配置键本身已带 identity::accountId，不靠它也能恢复配置 |
| state.runtime | connected、authorized、identity、accountId、accountName、tasks、live、irreversible、lastError 等 | 运行态 | 否 | 连接/任务/不可逆标记/日志 |
| state.listenerState | recent、partitions | 运行态（评论流） | 否 | 含观众昵称与评论内容 |
| 浏览器 userDataDir | cookie / 登录态 | 凭据 | 否 | 存在浏览器分区，不在 state.json；备份不读取也不写入 |
| 内存 | 红包预览 token、AI sessionId、连接/授权 token | 凭据/运行态 | 否 | 一次性、不可跨会话复用 |
| localStorage | dylt.tab | 视图偏好 | 否 | 不在服务端 state.json，不属于配置备份范围 |

当前 state.json 里没有凭据字段；分类表保留 credential 一类，并让测试断言导出中零凭据键，防止以后有人把 token 写进配置。

实现落点：`lib/config-backup.mjs`（白名单/版本/校验单一事实源）、`services/lifecycle.mjs`（导出、导入与原子应用；与 saveConfig 同属配置落盘职责）、`server.mjs`（/api/config/export、/api/config/import）、`client/views/auth.mjs` + `client/index.html`（设置区入口、下载、预览确认）。结构基线未动：domain.mjs 257 行、STRUCTURE 22/22。

## 本批记录：配置备份导入导出
- `lib/config-backup.mjs`：schemaVersion=1 单点定义；分类表覆盖每个可持久化字段；导出只取 preference；导入整体校验、字段级错误、未知字段/运行态字段忽略并提示；复用 normalizeKeywordReply / normalizeModelSelection / prepareMessages。
- `services/lifecycle.mjs`：导出只读；导入先整包校验再一次性应用，落盘失败回滚内存；有运行中任务时拒绝导入；支持 dryRun 预览（将覆盖的作用域、字段数、话术条数）。
- 前端：工作台「打开中控台」面板增设配置备份卡片，导出触发 JSON 下载，导入选文件后先显示将覆盖内容，确认后才应用。既有 7 个入口与结构断言未改。
- 测试：新增 `tests/config-backup.test.mjs`，覆盖白名单完整性、凭据零导出、信封、往返、版本不匹配、未知字段、原子导入、校验复用、运行中拒绝、空配置、dryRun、HTTP 路由与页面接线。


## 本批记录：增量审查修复方案执行（分支 fix/incremental-review-2026-12-03）
- 来源：修复方案 md（2026-12-03），基线 HEAD `1c61411`（工作树干净）。两批提交：
  - `c2f6222` Batch 1：P1-1 授权复检改 headless 并在写回前加 `_staleForWrite(epoch)` 代次复检；browser-runtime 复检重开期间 dispose 则关池外 context 返回「运行时已释放」；P1-2 导入失败回滚 `ai.limiter` + 运行态守卫改用 `stateOf(key).watching`；P1-3 `popup.displayMs` 下限 0 → 300。
  - `8d3fff0` Batch 2：P2-1 AI 回复 `deliver()` 加 generation 参数、stop/切号后 `SendUnconfirmed` 不回插 pending、前端文案按自动发送开关区分；P2-2 抽出 `probeFilePath(dir)`、探针文件名加随机后缀；P2-3 授权文件选择后 `cfgFile.value = ''`。
- 方案与真实代码的两处对齐（未照抄）：方案写 `tokenEpoch`，真实变量名为 `epoch`；方案写 `domain.liveWatcher.watches`，真实是 `domain.liveWatchers`（Map），判据改用与 `stopLiveWatch` 同口径的 `stateOf(key).watching`，避免残留未探测 watcher 误拒导入。
- 突变验证（改回缺陷版→对应测试必须红，均已恢复）：
  - 删 accounts `_staleForWrite` → d02 `15.1/15.3` 红；
  - 删 limiter 回滚 → config-backup `14.3` 红；
  - 删 liveWatchers 守卫 → config-backup `15.1/15.2` 红；
  - displayMs `min:300` 改回 `min:0` → config-backup `16.1/16.2/16.3` 红；
  - 回退 AI generation 守卫 → ai-keyword-reply `8c.2/8c.3` 红；
  - 去探针随机后缀 → d02 `16.1` 红；
  - 回退 `cfgFile.value=''` → config-backup `13.9a` 红；
  - 删 browser-runtime disposed 分支 → d02 `17.1/17.2/17.3/17.4` 红（本批补 `17.x` 用例覆盖该分支）。
- 假绿纠正：并发探针测试最初只断言 `ok===true`+无残留，突变验证发现旧文件名并发也全绿；改为导出 `probeFilePath(dir)` 并断言连续三次路径互不相同后才真绿。
- 全量回归：`node scripts/test-all.mjs` → FILES 40 / TOTAL 1413 / CRASH 0 / FAILSET 0 / STRUCTURE OK（22/22）。
- 未改风险（超出方案范围，留痕不扩大）：`saveConfig` 不校验 `popup.displayMs` 下限，前端 `index.html` 虽有 `min="300"`，但 API 直调可存 1–299，此类配置导出后再导入会被 `BACKUP_INVALID` 拒绝。写侧校验属写侧职责，本批只收紧导入侧下限，未改写侧。
