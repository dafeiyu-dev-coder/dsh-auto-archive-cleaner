# dsh-auto-archive-cleaner

## 一句话

把 DSH 的会话按规则自动清理：归档的等宽限期、太久没动的先归档、超容量按最旧清；删除前可先进隔离区，恢复后还有保护期，隔离区也能完整管理。

## 更新记录

- **2.21.0**：新增“调度可观测”只读能力。`lib/schedule.js` 的 `createScheduleSnapshot(state, now)` 把插件真实维护的 `{ enabled, windowValid, running:boolean, nextRunAt, serverTime }` 克隆为 JSON 安全快照（只认严格 `true`、只输出有限正时间，未知字段不泄漏）；`lib/plugin.js` 在装配时维护 `schedulerState`：每次 `scheduleNext` 重排/清空时同步 `nextRunAt`，定时器触发时清空，自动 `run()` 的 `running` 在 `finally` 归位，销毁清空，不再另起一套可能与真实定时器漂移的估算。`GET /auto-archive-cleaner/api/state` 新增 `schedule`，并新增只读 `GET /auto-archive-cleaner/api/schedule` 返回 `{ ok:true, schedule }`；无调度状态时返回安全的全停快照，临时读失败不伪造下一次时间。面板 Hero 在外观切换下方/同排新增 `role="status" aria-live="polite"` 调度徽标（`SchedulePill` → `formatScheduleStatus`）：关闭显示“自动清理已暂停”，窗口非法显示“自动清理已停用 · 执行窗口无效”，自动轮次在途显示“自动清理运行中…”，未安排/非法时间显示“下一次自动清理待安排”，≤60 秒“不到 1 分钟后自动清理”，<1 小时“约 N 分钟后自动清理”，否则按本地日期“今天/明天 M/D HH:mm 自动清理”，标题给完整本地时间；倒计时以服务端快照 `serverTime` 为基准，缺失/非法时才退回浏览器时间。旧后端无 `schedule` 字段或轮询失败时保留上次快照/不显示，不把未知状态说成暂停。控制器每 15 秒只读轮询 `/schedule`，只更新 `state.schedule`，不动配置、表单、勾选、洞察或错误；轮询在无 `setInterval` 的极简测试环境中自动跳过，卸载时清理定时器并使过期响应失效。新增 `test/schedule-ui.test.cjs` 覆盖格式边界、aria/样式接入与轮询清理；`test/schedule.test.cjs` 覆盖快照纯函数及真实插件定时器/停用/销毁行为。调度徽标不再把每 15 秒可能变化的时间放进 live region，保留可见文字与 title，避免周期性打断读屏；真正的一次性操作状态区仍使用 `role="status" aria-live="polite"`。同日修复预测/清理一致性：`lib/insights.js` 的 7 天桶按宿主本地日历逐日推进并以 `[startAt, endAt)` 查找归属，`horizon` 为第 7 个本地日桶的 `endAt`，在夏令时切换周不产生错日或 25 小时桶；`buildInsights`/`buildForecast` 接受可选 `ctx`，`GET /insights`/`GET /forecast` 传入宿主上下文，让预测使用与清理相同的 `liveSessionIds(ctx)`、`state.restored`、`restoreProtectHours`、`protectActiveMinutes`、`protect.ids/titles/workspaces`、退避与 `keepRecent` 保护；白名单/恢复保护/当前或打开会话/最近写入/退避中的会话不计入 `cleanableBytes` 或预测，无效保护正则与无效工作区规则时不对任何会话预测可删。`keepRecent` 在 `cleanup.js` 中一次算出每个工作区**全部非归档且存在会话日志**的会话按 mtime 降序前 N 个，作为闲置、自动归档、容量三条路径共同保留集合（已归档宽限删除不受 `keepRecent` 影响），旧实现只对已到期候选截取 N 个的偏差被消除。预测处理恢复保护时间戳等与清理共用同一套判定，`runCleanup` 相关既有测试更新为真实归档生命周期。前端校验补齐 `workspaceRules` 最多 100 条/路径 1–1024 字符与 Webhook 字面 `https?://`、无空白/反斜杠/可解析主机，错误在保存前明确显示；新增 `test/forecast-dst.test.cjs`、`test/insights-parity.test.cjs`、`test/contract-ui.test.cjs`，以及 `test/appearance.test.cjs`/`test/appearance-ui.test.cjs` 覆盖三态外观的持久化、系统订阅清理、存储异常降级与显式浅色兜底。
- **2.20.0**：设置面板新增“外观”三态分段按钮：`跟随系统`（默认，实时监听 `prefers-color-scheme`）、`白天`（强制浅色）、`夜晚`（强制深色）。纯前端能力，不新增服务端字段或 API。选择只作用于 `.aac-panel`，不会改 DSH/UEG 宿主或 550C 皮肤的主题；强制模式通过显式 `data-color-mode="light|dark"` 和 `color-scheme` 驱动原有 `light-dark()` 语义变量，旧浏览器/隐私模式下浅色还有完整显式变量 fallback，深色保留默认兜底。偏好保存在本机 `localStorage["aac.appearance.v1"]`（仅 `system|light|dark`，其他值归 `system`），跨刷新保留并通过 `storage` 事件跨标签同步；存储读取/写入抛错时降级为默认 `system` 或仅当前会话生效，`prefers-color-scheme` 不可用按浅色处理。按钮是可键盘聚焦的原生按钮，带 `aria-pressed`、`aria-label` 组和 `aria-live` 状态提示（“跟随系统 · 当前深色/浅色”“白天模式”“夜晚模式”）；组标题和图标始终可见，不单靠颜色传递状态。窄容器下按钮组自动换行。
- **2.19.1**：修复 2.19.0 首批用户可见问题，并为设置面板按功能区拆色。`GET /insights?days=7` 现在真的返回 `forecast`（与 `/forecast` 同一套口径；旧路由保留），所以“未来 7 天清理预测”能显示数据；每个会话只按最早的**真实可删除时间**出现一次：未归档取闲置到期与自动归档后满宽限的较早者，已归档取首次登记 + 宽限，`never` 不出现；跨天 `totals.count` / `totals.bytes` 按唯一会话去重，`cleanableBytes` 只算此刻已到期的会话，`days` 返回请求值（1–90）。`workspace.json` 缺失/损坏或已有 `state.json` 损坏时，洞察与预测明确返回 `ok:false, blocked:true, error`，不再用空排行或空预测冒充成功。每个非 dryRun、扫描完整的正常清理轮次（含 0 个可清理、宽限期内、只观察）都会在同一次状态写入里更新当日 `usageHistory` 样本；同一天替换，dryRun 和中止轮次不写。修复无效 `workspaceRules` 时 `logger` 暂时性死区异常导致整个插件装配失败：现在记录配置警告并停用自动清理，其他 API 仍可用。Windows 上手写/导入的规则路径在客户端按盘符路径 canonical key（统一斜杠、去尾斜杠、小写）归属到工作区行，不再重复显示或点编辑后重复拒绝；服务端保留 POSIX 大小写及根路径 `/`。设置面板不再满屏同一青色：概览/规则、工作区规则、保护、执行/预测、趋势/体检、手动/隔离区/历史分别使用海蓝、紫罗兰、翡翠、琥珀、天青、玫红等语义色，浅/深色均提供对比度达标的 token。
- **2.19.0**：新增 `workspaceRules` 按工作区覆盖自动清理（`never`、`graceHours`、`idleDays`、`autoArchiveDays`、`keepRecent`、`maxTotalMB`，未填字段继承全局；最多 100 条，重复路径/非法值整组拒绝并暂停自动清理）。闲置、自动归档、归档宽限、保留最近 N 个与工作区容量上限均按会话所属工作区的有效规则计算；全局白名单、当前会话、刚写入保护、退避和恢复保护期继续叠加，手动清理不受影响。新增只读 `GET /insights?days=7`（总量、工作区占用排行、每日用量趋势）与 `GET /forecast`（未来 7 天按天到期的归档宽限/闲置/自动归档预测）；正常清理轮次把每日面积写入状态 `usageHistory`（最多 90 天，仅天/时间/字节/会话数，不含会话 id 或路径）。设置面板新增“工作区规则”“未来 7 天预测”“工作区占用与趋势”三块；扫描不完整时接口失败关闭。

- **2.18.7**：`manualDelete` 两处历史写入都带上 `toTrash: manualTrashDays > 0`，使“最近清理”能按真实模式区分“移入隔离区 · 占用”与“永久删除 · 释放”；旧历史条目没有该字段时仍显示中性“处理 N 个 · 涉及空间”。
- **2.18.6**：`restoreFromTrash` 在目录 rename 与注册表 `reattach` 都成功后，若最终清除 pending/写入受保护时间戳的 `updateState` 因 lease 失效失败，返回 `ok:false, aborted:true, leaseLost:true, rolledBack:false, restored:true, preservedAt,dest,reattached:true,id,legacy,warning`，保留已恢复目录与工作区挂载、不回滚；HTTP `/restore` 因 `aborted` 返回 409。普通状态文件 I/O 失败维持已恢复但带警告的返回。面板 `doRestore` 对 `aborted && restored` 显示“已恢复但保护记录未保存”的警告文案。
- **2.18.5**：`doctorFix` 创建注册表 client 时传入运行锁 `lease`，删除幽灵归档条目期间丢失锁会立即中止并返回 `ok:false, aborted:true, leaseLost:true`（保留真实已完成计数），不再把 `LOCK_LOST` 吞成普通警告或报成功；`ghostsRemoved` 改为按注册表返回的 `removedKeys` 归一化后与目标幽灵 ID 求交，`remainingGhosts` 和最终成败也按这份真实证据计算，避免体检后已被并发移除的条目录虚报为已清理。
- **发布规则（2026-12-24，未单独发版）**：版本号改为严格逐号递增：补丁修复 `2.18.4 → 2.18.5`，进入下一个 minor `2.18.5 → 2.19.0`，新 minor 出 bug 修补丁 `2.19.0 → 2.19.1`，下一轮 minor `2.19.1 → 2.20.0`；不接受跳号、重复、回退、预发布号或随手跨大版本。本地发版 `preflight` 在零改动阶段校验；独立直发和 registry 上传前按 npm `latest` 再校验一次；tag CI 复用同一函数。此规则改动只更新仓库策略、发布脚本、测试与文档，不发布新 npm 版本。
- **2.18.4**：数据安全与一致性大修。运行锁换成操作系统独占端点（锁随进程退出/崩溃自动释放），不再依赖易受时钟/回收竞态影响的心跳租约；旧版普通 `run.lock` 若被活 PID 占用继续阻断，只有体检确认死锁后才会移除。自动清理、手动删除、恢复、过期隔离区清理和清空隔离区在每个破坏性步骤前后复核锁归属（lease fence），失锁立即停止后续操作并如实返回 `aborted` / `leaseLost` / `partial`，保留已完成项、待补清与部分状态。扫描读错、会话身份歧义、已有注册表快照却无法读取时失败关闭，避免把扫描失败当成会话消失；恢复与移入隔离区加强跨卷竞态与回滚保护。定时清理按执行窗口计算下一次运行时间，不再因固定 interval 相位永久错过窗口；非法窗口失败关闭，手动操作不受影响。HTTP 对已知 action 严格匹配路径与方法、未知路径 404，Webhook 测试读取并取消响应体，配置报错只含安全字段。发布脚本强制 `main` 且干净工作树、改动前真实跑全部门禁、只提交 `package.json`，推送并核验远端 SHA 后才从提交快照打包发布，校验 tgz 精确成员、拒绝敏感/忽略/属性偏差文件，registry 拒绝重复或倒退版本；GitHub workflows 动作固定 SHA、最小权限并避免与本地发布重复。设置面板按服务端确认 ID 精确对账勾选，失败/忙碌/部分失败/零删除/扫描失败都有准确文案并保留数据；页面刷新不丢隐藏勾选，也不覆盖未保存表单。测试扩充到完整单测、24 项端到端、客户端同步与发布安全回归。
- **1.14.4**：全面加固。运行锁升级为目录锁 v2：持有者心跳租约（15 秒续期，120 秒过期）、存活 token 登记、确认死亡后经守卫目录串行回收，清理守卫忙时体检不虚报已移除；调度器按执行窗口相位计算下次运行并支持定时器重排，非法窗口不调度而手动清理仍可用，窗口外日志会说明下次运行时间。扫描不可读或归一化碰撞时自动清理、手动删除和体检全部失败关闭；会话 id 用无损编码单射还原，清理/隔离区/状态不再用模糊归一化键合并不同会话；隔离区跨卷恢复在目标竞态出现时不删除别的进程新建的目录，旧条目从日志 header 还原。HTTP 路由只接受规范挂载点下的精确 action，未知路径 404；Webhook 响应会被读取并取消，避免连接泄漏。面板只按实际删除的 id 精确移除勾选，请求期间禁用候选，失败保留选择，0 删除时提示准确。发布前校验干净工作树、只暂存 `package.json`，发布工作流仅标签触发并跑完整测试。
- **1.14.3**：自动归档、清理、手动删除和恢复所需的注册表变更改为经宿主 `workspaceRegistry` 服务提交（诊断和状态读取仍看保存的 `workspace.json` 快照），不再直接写 `workspace.json`，也移除了危险的文件直写回退；手动清理保护当前所有打开的 live 会话，状态写入失败会以 `partial` 返回。恢复先挂回工作区再取消归档；若取消归档失败且本次新增成员无法撤回（`detachSession` 抛错或宿主没有该方法），保留会话目录在原位置并返回 `rolledBack:false`、`compensated:false`、`preservedAt`，避免注册表指向不存在的目录；无需补偿或补偿成功时照常撤销恢复。`autoArchiveDays`、`trashDays`、`protectActiveMinutes` 只接受整数；手写 YAML 的非法半开执行窗口失败关闭，只禁止定时清理，「立即清理」不受窗口限制仍可用。`/candidates` 只返回当前排序的前 100 条并新增 `total` 总数。发布脚本补上 git/发布失败处理与临时目录清理，CI 跑完整单测、端到端和前端产物检查。
- **1.14.2**：修复设置面板数字框 `+/−` 步进清空其它字段、受控小数输入被抹掉、普通刷新丢弃隐藏勾选、保存成功但 `/state` 尚未刷新时确认提示仍按旧配置的问题；设置面板的 Webhook 4xx/5xx 现在显示失败。HTTP 接口对全部 POST 统一校验 JSON 与 1 MB 上限，`Content-Type` 改为大小写不敏感的精确媒体类型匹配。隔离区移入/恢复的跨卷失败回滚不再删除唯一完整副本；缺失清单的新格式隔离条目标为元数据损坏；体检修复空工作区前即时复查并以非递归方式删除。运行锁回收竞态本轮未更换协议，已在 README 已知边界说明。
- **1.14.1**：修复切换排序时已勾选会话被裁掉的问题。排序切换成功后保留全部勾选（即使选中的会话不在新排序的前 100 条内）；界面会提示有多少已选项不在当前前 100 条内，「删除所选」仍会一起处理。
- **1.14.0**：手动清理候选新增按体积排序（最旧在前 / 体积从大到小 / 体积从小到大）。`GET /candidates` 接受 `sort=age-desc|size-desc|size-asc`（未知值回退 `age-desc`），响应新增 `sort` 字段；先对全量候选按原始字节数排序再截取前 100 条，同体积按最旧在前、再按 id。排序切换成功后才更新高亮，失败保留旧列表。
- **1.13.0**：后端拆成职责模块、前端拆成 `client-src/` 源码并生成 `client.js`，设置面板换用「雾青极光」配色并支持深色/浅色/窄屏。

## 解决的问题

DSH 的「归档」只是把会话从列表里收起来，磁盘上的会话日志（`~/.dsh/sessions/**`）和投影缓存都还在。长期使用下来，归档会话会越积越多，一个几百 MB 的会话目录被遗忘很久也无人清理。这个插件把「归档 → 等一等 → 真删」变成自动流程，同时提供闲置清理、容量上限、隔离区恢复与恢复保护。

## 工作机制

每一轮（默认 10 分钟）会：

- 从保存的 `~/.dsh/storages/workspace.json` 快照读取 `global.archivedSessionIds` 和工作区信息；插件不直接写这个文件，所有注册表变更都提交给宿主的 `workspaceRegistry` 服务，也没有直接写文件的回退路径
- **归档宽限**：第一次看到某个归档会话时只登记时间，满 `graceHours`（默认 24 小时）才删；未到期时会在日志、`/run` `/preview` 响应和面板里给出宽限期内的数量与最早到期时间
- **自动归档**（可选）：超过 `autoArchiveDays` 天没写入的会话先经 `workspaceRegistry` 加进归档集合，只改注册表、不动文件
- **闲置删除**（可选，需 `idleIncludeActive: true`）：未归档会话超过 `idleDays` 天没写入就删；跳过当前所有打开的 live 会话、最近写入和恢复保护期内的会话
- **容量上限**（可选）：会话总量超过 `maxTotalMB`/`maxTotalGB`，或磁盘剩余低于 `minFreeGB`，按最旧优先选；受保护或暂不可删的目标先跳过且不占释放额度，继续向后补选，直到达到差额或候选耗尽
- **恢复保护**（可选，`restoreProtectHours` 默认 24 小时）：刚从隔离区恢复的会话在这段时间内不参与闲置、容量和自动归档选择；`0` 关闭。记录在状态文件的 `restored` 中，重启仍有效、过期自动清除；手动删除不受限制
- **隔离区**（可选）：`trashDays > 0` 时删除改为移进 `auto-archive-cleaner/trash`，保留 N 天后才永久删除；`trashDays = 0` 时直接永久删除
- 删除动作统一：处理会话目录（移入隔离区或删除）、经 `workspaceRegistry` 从归档集合与各工作区 `sessionIds` 移除、删投影缓存、收走空的分组目录；失败会退避 30 分钟，注册表没写成功会记入 `pendingCleanup` 稍后补清
- 注册表变更统一提交给宿主的 `workspaceRegistry` 服务：服务不可用或更新失败时不会降级为直接改写 `workspace.json`；待补清的变更留到后续轮次，手动清理则如实返回部分失败
- 白名单（`protect.ids`、可选的 `protect.titles`、`protect.workspaces`）命中的会话不会被自动删除；保护正则写错时失败关闭，本轮暂停清理（含「立即清理」和预览；「删除所选」仍可用，或先修正配置）。执行窗口如果只填了一端（半开窗口），同样失败关闭，但只禁止定时清理，此时「立即清理」不受窗口限制仍可用
- 单轮最多删 `maxDeletesPerRun` 个（`0` 表示只观察）；定时清理同时受 `runHoursStart`/`runHoursEnd` 窗口限制

### 隔离区布局

- 新条目形如 `trash/<13位时间戳>__h<工作区路径sha256前8位>__<12位随机hex>/`。条目目录里直接放原会话目录内容，不再把原工作区名和会话 id 拼进长路径。
- 同目录旁放清单 `trash/<条目名>.json`，内容为 `{ "version": 1, "at": <时间戳>, "workspace": <原工作区目录名>, "id": <原会话目录名/规范 id> }`。清单位于会话目录之外，恢复时不会进入会话目录。
- 兼容旧格式 `时间__h工作区hex__id` 条目；旧条目没有 sidecar，恢复时按原逻辑读日志 header 还原裸 UUID/`session-` 前缀。
- 清单损坏或目录名无法识别的条目会在列表里标为不可恢复（`valid: false` 和 `reason`），只能永久删除，不会让列表或整轮清理崩溃。
- 过期清理按条目时间（缺失时按目录 mtime）与 `trashDays` 处理。手动清空隔离区会删除隔离区目录下的全部直属内容，包括旧格式、损坏残留、孤儿清单和临时文件，不受 `trashDays` 限制；不跟随符号链接，也不碰 `sessions/`、`workspace.json`、投影缓存或 `state.json`。永久删除不进系统回收站，不可恢复。

### 代码结构（1.13.0 起）

- 后端入口是 `index.js` → `lib/plugin.js`（组合根：归一化配置、装配模块、注册设置 API 与定时器）。具体实现拆在 `lib/` 下：`paths.js` 数据目录探测、`store.js` 状态文件读写与 `workspaceRegistry` 服务适配、`sessions.js` 会话扫描/目录大小/投影缓存、`session-id.js` 会话路径段无损编解码、`schedule.js` 执行窗口、下一次运行时间计算与只读调度快照、`protection.js` 白名单编译与过滤、`lock.js` 操作系统独占端点运行锁、`cleanup.js` 自动清理、`manual.js` 手动删除、`doctor.js` 体检修复、`trash.js` 隔离区、`candidates.js` 候选排序纯函数、`http.js` 设置面板 API、`config.js` 保存配置校验、`util.js` 通用小工具。
- 前端源码在 `client-src/`（主题 `theme.js`、基础组件 `ui-kit.js`、表单模型 `form-model.js`、API `api.js`、控制器 `controller.js`、视图 `views.js`、格式化 `format.js`、入口 `entry.js`），由零依赖脚本 `scripts/build-client.cjs` 拼装为单一 `client.js`，加载方式与宿主注册协议不变。改完前端源码运行 `npm run build:client`，用 `npm run check:client` 检查产物是否同步。
- 测试：`npm test` 运行后端单测、安全回归、HTTP、锁与调度、面板状态和发布脚本测试，`npm run test:e2e` 在临时数据目录中跑端到端 API 检查；CI 在 Node 22 上依次运行这两项以及 `npm run check:client`。

## 配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关；关闭后停止定时清理，手动按钮仍可用 |
| `intervalMinutes` | `10` | 检查间隔（分钟），范围 1～10080 |
| `startupDelaySeconds` | `30` | DSH 启动后延迟多久先跑一轮，范围 0～86400 |
| `graceHours` | `24` | 归档后保留多少小时才删除，范围 0～87600，`0` 表示下一轮就删 |
| `restoreProtectHours` | `24` | 恢复后保护小时数，范围 0～87600；`0` 关闭。保护期内不参与闲置、容量和自动归档选择，仍可手动删除；与 `graceHours` 独立 |
| `autoArchiveDays` | `0` | 大于 0 时，这么多天没动的会话先移进归档（不删文件）；必须为整数 |
| `idleDays` | `0` | 闲置删除天数，需配合 `idleIncludeActive` |
| `idleIncludeActive` | `false` | 是否允许闲置规则删除未归档会话 |
| `keepRecent` | `0` | 最近写入的 N 个会话不被闲置、容量、自动归档规则选中，范围 0～1000 的整数 |
| `trashDays` | `0` | 大于 0 时删除先移进隔离区并在那里保留这么多天；`0` 直接永久删除，不走隔离区；必须为整数 |
| `maxTotalMB` / `maxTotalGB` | `0` | 会话总量上限，GB 优先于 MB，`0` 为关闭 |
| `minFreeGB` | `0` | 磁盘剩余下限，低于它开始清理 |
| `maxDeletesPerRun` | `50` | 单轮最多处理几个，`0` 表示只观察 |
| `dryRun` | `false` | 定时清理时 `true` 只写日志，不删任何文件、不做自动归档；「立即清理」会忽略它 |
| `protect.ids` | `[]` | 会话 id 正则数组（不区分大小写）；无效正则保存时拒绝，手写无效则失败关闭 |
| `protect.titles` | 可选 | 工作区标题正则数组（不区分大小写）；只读保护，不写回标题。无效正则保存时拒绝，手写无效则失败关闭 |
| `protect.workspaces` | `[]` | 工作区路径**字面量**数组；不区分大小写、`/` 与 `\` 等价、去除末尾分隔符；括号、点、加号等不作正则解释 |
| `runHoursStart` / `runHoursEnd` | `-1` | 定时清理的执行窗口。合法值只有两端均为 `-1`（全天），或两端均为 `0..23` 的整数；`start === end` 表示全天。只填一端、小数、字符串或越界会被保存接口以 400 拒绝；手写 YAML 的半开窗口失败关闭，只禁止定时清理且不会被当成全天，手动仍可用 |
| `protectActiveMinutes` | `5` | 删除前保护：会话目录这么多分钟内有写入就跳过；`0` 关闭，范围 0～1440；必须为整数 |
| `notifyWebhook` | 空 | 每轮有删除时向该地址 POST 一段 JSON 摘要；仅支持 http(s)，失败只记日志 |
| `notifyWebhookIncludeIds` | `false` | 为 `true` 时摘要里附带被删会话 id（默认只发计数） |
| `home` / `sessionsRoot` | 自动探测 | 多台机器或多数据目录时显式指定；只写在配置文件中，不属于保存接口白名单 |

在 profile 的 `cordis.patch.yml` 里以同 id 覆盖即可，也可以在设置面板里改。保存接口只合并白名单字段，校验类型、数值范围、整数项（`autoArchiveDays`、`trashDays`、`protectActiveMinutes` 等只能为整数）、保护正则、Webhook URL 和执行窗口；未知字段、数组、`null`、`protect` 的未知子字段、`home`/`sessionsRoot` 等存储字段都会被拒绝。

白名单示例：

```yaml
protect:
  ids: ['^session-important\d+$']
  titles: ['^重要项目']      # 可选
  workspaces:
    - 'D:\work\notes(2026)'  # 字面量，含括号也按原样匹配
```

`ids` 同时匹配归一化 id 与 `session-` 前缀形式；`titles` 只用于读取工作区标题做匹配，不会修改标题或经服务写回注册表。手写配置里的无效 `ids`/`titles` 正则、或只填一端的半开执行窗口，都会失败关闭并在 `/state` 的 `configErrors` 中列出，不会悄悄退化成“不匹配”或“全天”：无效保护正则会暂停清理（「立即清理」和预览都会被拦截；「删除所选」仍可用，或先修正配置），半开执行窗口只禁止定时清理，而「立即清理」不受窗口限制仍可用。

## 安全边界

- 归档会话只走宽限期删除，不会因为闲置规则提前被删
- 闲置删除默认关闭，必须显式打开 `idleIncludeActive`
- **白名单**：`ids` 和可选的 `titles` 始终按正则处理，`workspaces` 始终按工作区路径字面量处理；保存时拒绝无效正则和非整数。手写无效保护正则失败关闭，暂停清理（含「立即清理」和预览；「删除所选」仍可用，或先修正配置）；半开执行窗口失败关闭但只禁止定时清理，「立即清理」仍可用
- **隔离区优先**：`trashDays > 0` 时删除先移入隔离区，过期才永久删除；`trashDays = 0` 时直接永久删除。手动清空隔离区、手动永久删除单个条目和清空后均不可恢复，不进系统回收站
- **恢复保护期**：恢复成功后记录在 `state.restored`（规范化 id → 恢复时间）；保护期内闲置、容量、自动归档都会跳过它，过期自动清掉。它不阻止用户手动删除
- **恢复必须完成注册表挂回**：恢复时先经 `workspaceRegistry` 的 `attachSession` 把会话重新加入原工作区，再经 `unarchiveSession` 取消归档（两步服务调用，不是单次原子事务）。第二步失败时，若该会话原本就在工作区成员中则无需补偿；否则需经 `detachSession` 撤回本次新增的成员，`detachSession` 成功才算补偿成功。只有两步都成功才返回 `ok:true, reattached:true`。无需补偿或补偿成功后，失败路径照常尝试把会话目录放回隔离区原条目，`rolledBack` 指示这次回滚是否成功；注册表无对应工作区、服务不可用/拒绝或挂载阶段失败时也走此回滚路径。**补偿失败分支不同**：本次新增了成员但宿主没有 `detachSession`，或调用抛错时，标记 `compensated:false`，此时不能把目录移回隔离区，否则注册表会指向不存在的会话；目录保留在原会话位置 `sessions/<工作区>/<id>`（即返回的 `dest`/`preservedAt`），结果失效缓存并返回 `ok:false, rolledBack:false, compensated:false, preservedAt:dest, unavailable, error`，提示稍后重试取消归档或运行体检修复。以上都不回退为直接写 `workspace.json`。恢复成功会清掉该 id 的 `seen`、`retry`、`pendingCleanup` 并写入恢复保护时间；如果状态文件写入失败会如实报告，不冒充全部成功。`pendingCleanup` 补清前若目录已重新出现则撤销待清理，避免把刚恢复的会话再注销
- **预览与执行同一套规划**：`/preview` 按已保存配置、零副作用、不包含未保存的表单修改；已归档会话的宽限/退避、白名单、恢复保护、最近写入、当前所有打开的 live 会话、孤儿目录和单轮上限都在只读规划阶段分类。`planned` 是 `{ count, bytes, toTrash }` 对象；预览的 `deleted`/`bytes` 为 0，`details` 中仅计划批次标为 `delete`，跳过和延后分别标为 `skip`/`defer`。执行前会重查活跃时间和当前打开的 live 会话，预览后发生的真实写入会转为跳过
- **立即清理的语义**：「立即清理」按已保存配置执行，忽略 `dryRun` 与执行窗口，但仍遵守白名单、宽限期、`keepRecent`、恢复保护期、所有打开的 live 会话与最近写入保护、隔离区规则及单轮上限；它不要求执行窗口配置合法，所以半开窗口下手动仍可用
- **删除所选的语义**：「删除所选」由用户主动选择，绕过白名单、`keepRecent`、单轮上限和执行窗口是设计语义，但仍跳过当前所有打开的 live 会话、`protectActiveMinutes` 内有写入的会话以及没有日志的孤儿目录，并遵守 `trashDays` 的隔离规则；手动删除同样忽略 `dryRun`。保护所有打开的 live 会话，不只是环境变量里的当前会话
- **手动删除部分失败**：目录已删除或移走但注册表/状态没写成功时，清掉相关 `seen`/`retry`/`restored` 并记入 `pendingCleanup`，返回 `ok:false, partial:true, warnings:[...]`（HTTP 200，表示请求已处理），界面明确提示「文件已处理，但注册表稍后重试」；状态写失败也走 `partial`，成功时同样清理 `seen`/`retry`/`restored`
- **白名单不绕过安全底账**：容量补选时，受保护、孤儿、恢复保护期、退避中、打开的 live 会话和最近写入的候选只记原因，不占释放额度
- **投影缓存**：按会话真实目录名清理；只有目录已不在时才回退尝试裸 UUID/`session-` 两种命名，避免误删另一个会话的缓存；工作区白名单在自动归档阶段和归档清理阶段都会应用
- **注册表写入与运行锁**：读取仍使用已保存的 `workspace.json` 快照；所有注册表变更经宿主 `workspaceRegistry` 服务完成，不再直接写 `workspace.json` 或临时文件改名，也没有服务失败后的直写回退。跨进程操作由锁 v3 的操作系统独占端点保护（Windows 命名管道，Unix 域套接字），端点路径由数据目录规范路径哈希得到，同一目录不同写法共享一把锁，进程退出/崩溃后由系统释放；取得锁后以每步 `assertHeld` 复核端点仍由本次持有，失锁抛 `LOCK_LOST` 并停止后续破坏性操作。旧版普通 `run.lock` 不参与新锁竞争：若其中活 PID 仍存在会阻断并返回 409，确认死亡或未知锁超过宽限期才由体检 `removeLegacyLock` 清除，清理不会按时间抢占活进程。释放幂等，持有者不会删除他人的锁；`doctorScan`/`doctorFix` 使用同一判定
- **删除前双保险**：会话目录 `protectActiveMinutes` 分钟内有写入，或属于宿主报告的任意一个当前打开的 live 会话，一律跳过
- **不跟随符号链接**：清空或按名清理隔离区不通过链接删到隔离区外；`names` 只接受隔离区直属短条目名，不能包含 `/`、`\` 或路径穿越
- **事务性移入**：移入隔离区先写 sidecar 清单再改名会话目录；同盘用原子改名，跨盘复制后再删源，失败清理半成品和清单并保留源会话
- **认证**：面板接口以 `auth: 'required'` 注册到 DSH 0.3 的 WebServer，由宿主在进入 handler 前做准入（要求已登录的浏览器会话 / 存活 Peer）；插件不自行按回环地址放行
- 任何异常只记日志，不影响 DSH 主体

## HTTP 接口

以下接口注册在 `/auto-archive-cleaner` 前缀下，路径形如 `/auto-archive-cleaner/api/<action>`，沿用宿主鉴权。POST 请求要求 `Content-Type` 分号前的媒体类型为 `application/json`（大小写不敏感，可带 `; charset=utf-8`）；否则返回 415。所有 POST 路由在产生任何副作用之前统一读取请求体：JSON 解析失败返回 400，超过 1 MB 返回 413，空请求体视为 `{}`；接口要求对象的（如 `/config`）传入数组、`null` 等非对象返回 400。`/notify-test` 在 Webhook 网络错误或返回非 2xx 时返回 502（带 `status`/已配置地址外的错误说明），仅 2xx 返回 200。清理/删除/恢复/清空接口共享 `run.lock`，锁被占用时返回 409。

- `GET /auto-archive-cleaner/api/state`：返回 `{ ok, config, home, lastSummary, configErrors, schedule }`。`config` 包含 `restoreProtectHours`、`protect.titles` 等生效配置；`configErrors` 列出手写保护正则错误和非法执行窗口（如半开窗口）。保护正则无效时清理（含「立即清理」和预览）失败关闭，直到修正配置；半开窗口只禁止定时清理。两种情况下「删除所选」仍可用。`schedule` 是只读调度快照 `{ enabled, windowValid, running, nextRunAt, serverTime }`：`nextRunAt` 是真实已排定定时器的毫秒时间戳（未安排/已停用/窗口非法/正在触发时为 `null`，不是预测），`serverTime` 是快照生成时的毫秒时间戳；快照不暴露路径或会话数据。
- `GET /auto-archive-cleaner/api/schedule`：只读返回 `{ ok:true, schedule }`，字段同上，不读写配置、不触发清理、不加运行锁；供设置面板轻量轮询下次自动清理时间/运行态。只接受 GET，使用其他方法返回 405；未挂载调度状态时返回 `enabled:false, windowValid:false, running:false, nextRunAt:null` 的安全快照，不伪造未来时间。
- `POST /auto-archive-cleaner/api/run`、`POST /auto-archive-cleaner/api/preview`：`/preview` 使用已保存配置且零持久副作用，`/run` 实际执行并忽略 `dryRun` 与执行窗口。响应含 `ok, logs, dryRun, deleted, bytes, planned, details, reasons, inGrace, nextDueAt`；实际清理还带 `deletedIds, deletedBytes, toTrash, partial, leaseLost, aborted, warnings, scanErrors` 等如实状态字段（旧字段保持兼容）。`planned` 是 `{ count, bytes, toTrash }` 对象，不再是数字；预览的 `deleted`/`bytes` 为 0，`details` 只把计划批次标成 `delete`，其余为 `skip`/`defer`。保护正则无效、配置/扫描失败时返回失败关闭（`ok:false, blocked:true`）和原因，不会执行清理；失锁中止返回 `aborted`，已删项与待补清仍保留；半开窗口不影响这两个接口。
- `POST /auto-archive-cleaner/api/config`：只接受已知配置键及正确类型，`protect` 结构为 `{ ids, titles, workspaces }`（`titles` 可省略）；按显式白名单校验并只合并已知键，拒绝未知字段（包括 `__proto__`）、存储/路径字段、数组、`null`、错误类型、非整数（`autoArchiveDays`、`trashDays`、`protectActiveMinutes`）、无效正则和非法执行窗口，校验失败时不调用配置保存。成功返回 `{ ok: true }`；失败返回 400 和 `{ ok: false, error, errors }`。
- `POST /auto-archive-cleaner/api/delete`：请求体 `{ ids: [会话id...] }`，返回 `ok, partial, deleted, bytes, deletedIds, skipped, skippedCurrent, orphan, failed, ghostsRemoved, ghostIdsRemoved, ghostIdsPending, cached, registry, pendingCleanup, logs, warnings, aborted, error?`。保护当前所有打开的 live 会话；部分成功（文件已处理但注册表/状态没写成功）仍为 HTTP 200，响应可为 `ok:false, partial:true, warnings:[...]`，不回滚为“完全成功”；失锁时 `aborted:true` 且已删项进入 `pendingCleanup`。只有实际移除的注册表幽灵引用才计入 `ghostsRemoved`。
- `POST /auto-archive-cleaner/api/restore`：请求体 `{ name: "<隔离区条目名>" }`。经 `workspaceRegistry` 注册表挂回成功后才返回 `ok:true, reattached:true`（以及 `dest, id, legacy, warning?`）；失败返回 `ok:false, error`，不会直接改 `workspace.json`。除补偿失败外，失败时会尝试把会话目录退回隔离区，`rolledBack` 指示是否成功（回滚本身也可能失败）。若 `unarchiveSession` 失败且新增的工作区成员未能撤回（`detachSession` 抛错或宿主无该方法），不执行回滚：目录保留在原会话位置，响应带 `rolledBack:false, compensated:false, preservedAt:<原位置>`，并带 `unavailable`（注册表是否不可用）与 `error`。
- `GET /auto-archive-cleaner/api/trash`：返回 `{ ok, items, totalItems, legacy, totalBytes }`。条目含 `name, id, workspace, ageDays, at, size, legacy, valid`，其中 `at` 是移入时间（毫秒时间戳，缺失时取目录 mtime）；损坏/无法识别的条目标为 `valid:false` 并带 `reason`，`id`/`workspace` 用占位文本。
- `POST /auto-archive-cleaner/api/trash-purge`：请求体二选一：`{ "all": true }` 清空隔离区全部直属内容；`{ "names": ["<直属短条目名>", ...] }` 按名清理枚举到的直属目录（只接受不含路径分隔符的名称，单次最多 5000 个）。返回 `{ ok, removed, bytes, failed: [{ name, error }], aborted?, abortedReason?, logs, error? }`；全部成功返回 HTTP 200，参数错误返回 400；删除过程中部分失败返回 HTTP 500、`ok:false`，但仍返回已删除的 `removed`/`bytes` 和失败列表；占用锁返回 409；执行中失锁立即停止后续条目并返回 `aborted:true`，已删除数量照常保留。永久删除不进系统回收站，不受 `trashDays` 限制，不可恢复；`all:true` 还会清掉旧格式、损坏残留、孤儿清单和临时文件，不跟随符号链接，也不碰 `sessions/`、`workspace.json`、投影缓存或 state。
- `GET /auto-archive-cleaner/api/stats`：返回 `sessions, archived, totalBytes, oldest, newest, freeBytes, trashItems, trashBytes, invalidTrashItems`；`trashItems` 统计隔离区真实目录条目（含旧格式和损坏项），`invalidTrashItems` 统计其中不可恢复的数量。
- 其它面板接口：`GET /history`、`GET /candidates`（可选 `?sort=age-desc|size-desc|size-asc`，默认 `age-desc`；对全部候选排序后只返回当前排序的前 100 条，响应带 `sort` 和全量总数 `total`）、`GET /doctor`、`POST /fix`、`POST /notify-test`。

## 适用场景

- 有「看完就归档」习惯、又不希望归档会话永远占磁盘的 DSH 用户
- 会话多、日志体积大的长期使用者
- 想按容量自动控制磁盘占用，同时保留误删恢复能力，并希望恢复后不被下一轮立刻清理的人

## 安装

```bash
dsh plugin --profile <profile> add dsh-auto-archive-cleaner
```

## 排查

- 没生效：先看 `global.archivedSessionIds` 是否非空，或确认总开关、执行窗口与保存的值；窗口只接受两端均为 `-1` 或均为 `0..23` 的整数。手写 YAML 只填一端会造成非法半开窗口（不会被当成全天），失败关闭只禁止定时清理，手动清理仍可用
- 完全无法归档/清理注册表：确认宿主提供 `workspaceRegistry` 服务；插件不直接写 `workspace.json`，服务缺失或更新失败时不会走文件直写回退
- 想先观察：把 `dryRun` 设为 `true`；定时清理只写日志，但「立即清理」会忽略 `dryRun`
- 闲置规则不生效：确认 `idleIncludeActive: true`；刚恢复的会话在 `restoreProtectHours` 保护期内不参与自动清理
- 一直不删：先看面板「本次没有删除」或上一轮结果里的宽限期数量／最早到期时间，再检查 `state.json` 的首次出现时间、`restored` 和退避记录，以及 `/state` 的 `configErrors` 是否说明保护正则无效或执行窗口非法
- 保存配置返回 400：看响应里的 `error`/`errors`，常见原因是未知字段、半开窗口、非整数（如 `autoArchiveDays`/`trashDays`/`protectActiveMinutes` 带小数）、字符串数字或无效的 `ids`/`titles` 正则
- 请求返回 413/415：分别检查请求体是否超过 1 MB、`Content-Type` 是否为 `application/json`
- 隔离区条目无法恢复：损坏清单或无法识别的条目会显示原因；它们不能恢复，只能永久删除或清空隔离区
- 清理/删除返回 409：另一个进程或本轮清理仍持有运行锁，或旧版 `run.lock` 的 PID 仍存活；新锁随持有进程退出/崩溃由系统释放，旧锁确认死亡可由体检清理，等占用结束后重试
- 扫描报错、返回 `blocked` / `scanErrors`：说明目录不完整、会话身份有歧义或注册表快照不可读；先修复文件权限/文件损坏再重试，不要手工删目录或改写注册表
- 面板读不到配置：确认插件版本 ≥ 1.10.5（总开关关闭时接口仍在线）；读取失败时面板会显示错误与重试，不会显示成空隔离区

## 更新记录

### 1.13.0

- **后端结构重构**：原本 1944 行的 `lib/plugin.js` 拆成薄组合根和 12 个职责模块（路径、存储、扫描、保护、锁、自动清理、手动删除、体检、隔离区、HTTP、配置、工具）；快照缓存由 `sessions.js` 私有管理，跨模块通过 `invalidateSnapshot()` 失效。公开导出、配置字段、状态文件/隔离区数据格式、HTTP 路径与响应、定时器行为保持 1.12.0 不变。
- **设置面板重构与换肤**：前端从单文件拆成 `client-src/` 源码并使用零依赖构建脚本生成 `client.js`；完整保留原有全部操作、二次确认、可访问性与错误处理。界面改用新的「雾青极光」配色（深色/浅色自适应，不依赖宿主内部颜色变量），重做页头、指标条、分组卡片、按钮层级和窄屏布局，移除旧的内联样式与硬编码配色。响应式布局按面板自身容器宽度（CSS container query）降级而不是按窗口宽度——设置面板嵌在宿主约 560px 宽的弹窗里，按 viewport 判断会一直卡在宽屏多列布局导致输入控件和文字被裁切。
- **兼容与测试**：仍要求 DSH `^0.3.0-rc.4` / Node ≥20；新增前端构建同步检查与行为测试，原有后端单测和 23 项端到端检查继续全部通过。

### 1.12.0

- **隔离区管理**：新增 `POST /auto-archive-cleaner/api/trash-purge`，支持按直属条目名或 `{ all: true }` 永久清理，不受 `trashDays` 限制、不进系统回收站、不跟随符号链接，也不碰会话、注册表、缓存和状态。`/trash` 支持列出新旧格式与损坏条目并给出总占用；面板可展开全部隔离区条目、逐个恢复或永久删除，并可在两段确认后清空整个隔离区。
- **隔离区新布局**：新条目使用短目录名 `trash/<13位时间戳>__h<工作区sha256前8位>__<12位随机hex>/`，原会话内容直接放入其中；清单改为同目录旁的 sidecar `trash/<条目名>.json`（`{ version: 1, at, workspace, id }`），不进入会话目录，恢复时也不会带进 DSH 数据目录。继续兼容旧 `时间__h工作区hex__id` 条目；损坏或无法识别的条目列为不可恢复，清空时会连同旧残留、孤儿清单和临时文件一起清除。
- **恢复保护期**：新增配置 `restoreProtectHours`（0～87600，默认 24，0 关闭）；恢复成功的会话被记入 `state.restored`，保护期内不参与闲置、容量和自动归档选择，仍允许手动删除，记录持久化且过期自动清理。
- **删除失败与恢复一致性**：恢复时在一次带 mtime 守卫的注册表更新中取消归档、加入工作区 `sessionIds` 并保留原始 id，成功才返回 `ok:true, reattached:true`；失败回滚到隔离区，成功清掉 `seen`/`retry`/`pendingCleanup` 并写入恢复保护。手动删除若文件已处理但注册表/状态失败，返回 `ok:false, partial:true, warnings` 并记录 `pendingCleanup`，不再伪装完全成功。
- **白名单与配置校验**：`protect.ids` 和可选的 `protect.titles` 始终按不区分大小写的正则处理，`protect.workspaces` 一律按路径字面量处理（大小写不敏感、`/` 与 `\` 等价、去尾分隔符），不再根据是否含反斜杠猜测。无效保护正则保存时拒绝；手写配置中的无效正则失败关闭，暂停自动清理并在 `/state` 的 `configErrors` 报告。`/config` 按显式白名单校验字段、类型、范围、正则和 Webhook URL，错误返回 400 和 `error`/`errors`；窗口只接受两端均 `-1` 或均 `0..23` 整数，`start === end` 为全天。
- **预览、容量与请求错误**：预览与真实执行共用只读规划，预览按已保存配置、零副作用且不包含未保存修改；`/run` 与 `/preview` 的 `planned` 改为 `{ count, bytes, toTrash }` 对象，预览的 `deleted`/`bytes` 为 0，`details` 仅计划批次为 `delete`、跳过/延后为 `skip`/`defer`。容量规则遇到白名单、恢复保护、活跃、当前会话、退避或孤儿候选时只记原因并继续补选后面可删的候选。无效 JSON 返回 400、请求体超过 1 MB 返回 413、非对象返回 400、错误 `Content-Type` 返回 415。
- **锁与面板可靠性**：锁文件带随机 owner token，PID 存活时无论多久都不抢占并返回 409，只有 PID 不存在/退出才回收，释放只删自己的锁，doctor 使用同一判定。面板隔离区全部展开、候选最多 100 条可展开；清理、恢复、删除所选和两种隔离区删除都需两段确认，清空显示大号警告；加载失败显示错误和重试而不是空列表；刷新动态数据不覆盖未保存的表单，并明确提示预览/清理按已保存配置。文案区分移入隔离区、永久删除与恢复保护期，`trashDays=0` 时明确提示直接永久删除。

### 1.11.6

- 投影缓存文件名按会话真实目录名（`header.id`）清理：`session-` 前缀会话不再漏删自己的 `session-<id>.json`；目录已不在的幽灵缓存两种历史命名都会补清；不误删另一个会话的裸 UUID 缓存。手动删除与自动清理使用同一规则。
- `/run`、`/preview` 响应与 `lastSummary` 新增 `inGrace`（仍在宽限期内的归档会话数）和 `nextDueAt`（最早到期时间戳）；没有删除时面板和日志会说明原因，不再只显示「已清理完成」。
- 手动删除（`/delete`）新增跳过当前正在使用的会话并返回 `skippedCurrent`，`logs` 分别说明最近写入与当前会话的跳过数量；`/delete` 响应另含实际清理的缓存数 `cached`。
- 工作区白名单在自动归档候选筛选前就按投影缓存识别工作区，`autoArchiveDays` 不会再绕过 `protect.workspaces`。
- 设置面板：读取状态失败并重试耗尽后显示错误与重试按钮；清理结果显示 deleted/inGrace/reasons 明细；上一轮结果卡显示宽限期与到期时间。
- 取消归档（会话不在归档集合）后旧 `seen` 计时会被清掉，重新归档重新计宽限期；恢复隔离区后候选快照立即失效。
- 测试：77 个单测、23 项端到端检查全部通过。

### 1.11.5

- 自动归档写回 `archivedSessionIds`、隔离区命名/恢复、`reattachSession` 回填工作区 `sessionIds` 时都保留会话原始目录名（真实 DSH 里约九成老会话的 `header.id` 是裸 UUID），不再统一补 `session-` 前缀。
- 旧版本生成的隔离区条目（id 已去前缀）恢复时读取 zstd 日志首行 `header.id` 还原原始 id；读不到时回退为条目里的 id。旧 prefixed 条目和新裸 UUID 条目都能放回正确目录并挂回原工作区。
- `encodeWorkspaceDir` 直接对齐 DSH `projectKey(cwd)`：逐 UTF-16 code unit 转义（含 `~` 与非 BMP 字符）、连续分隔符折叠、去掉开头 `-`、251 字符截断。
- `protect.ids` 同时匹配归一化 id 和带 `session-` 前缀的完整 id，README 示例 `^session-important` 现在生效。
- `/state` 的 `config` 补上 `notifyWebhookIncludeIds`，设置面板打开该开关后保存不再被重置为关。
