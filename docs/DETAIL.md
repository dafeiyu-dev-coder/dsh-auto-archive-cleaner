# dsh-auto-archive-cleaner

## 一句话

把 DSH 的会话按规则自动清理：归档的等宽限期、太久没动的先归档、超容量按最旧清，删除前还能先进隔离区。

## 解决的问题

DSH 的「归档」只是把会话从列表里收起来，磁盘上的会话日志（`~/.dsh/sessions/**`）和投影缓存都还在。长期使用下来，归档会话会越积越多，一个几百 MB 的会话目录被遗忘很久也无人清理。这个插件把「归档 → 等一等 → 真删」变成自动流程，同时提供闲置清理、容量上限和隔离区恢复。

## 工作机制

每一轮（默认 10 分钟）会：

- 读取 `~/.dsh/storages/workspace.json` 的 `global.archivedSessionIds`
- **归档宽限**：第一次看到某个归档会话时只登记时间，满 `graceHours`（默认 24 小时）才删；未到期时会在日志、`/run` `/preview` 响应和面板里给出宽限期内的数量与最早到期时间
- **自动归档**（可选）：超过 `autoArchiveDays` 天没写入的会话先加进归档集合，只改注册表、不动文件
- **闲置删除**（可选，需 `idleIncludeActive: true`）：未归档会话超过 `idleDays` 天没写入就删
- **容量上限**（可选）：会话总量超过 `maxTotalMB`/`maxTotalGB`，或磁盘剩余低于 `minFreeGB`，按最旧优先删
- **隔离区**（可选）：`trashDays > 0` 时删除改为移进 `auto-archive-cleaner/trash`，保留 N 天后才真删，面板可一键恢复
- 删除动作统一：删会话目录、从归档集合与各工作区 `sessionIds` 移除、删投影缓存、收走空的分组目录
- 写注册表前比对 mtime：宿主在本轮改过就跳过，下一轮再试，避免覆盖宿主写入
- 白名单（`protect.ids` / `protect.workspaces`）命中的会话不会被自动删除
- 单轮最多删 `maxDeletesPerRun` 个，失败会退避 30 分钟

## 配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关；关闭后停止定时清理，手动按钮仍可用 |
| `intervalMinutes` | `10` | 检查间隔（分钟），上限 10080 |
| `startupDelaySeconds` | `30` | DSH 启动后延迟多久先跑一轮 |
| `graceHours` | `24` | 归档后保留多少小时才删除，`0` 表示下一轮就删 |
| `autoArchiveDays` | `0` | 大于 0 时，这么多天没动的会话先移进归档（不删文件） |
| `idleDays` | `0` | 闲置删除天数，需配合 `idleIncludeActive` |
| `idleIncludeActive` | `false` | 是否允许闲置规则删除未归档会话 |
| `keepRecent` | `0` | 最近 N 个会话不按闲置/容量规则删 |
| `trashDays` | `0` | 大于 0 时删除先移进隔离区，保留这么多天 |
| `maxTotalMB` / `maxTotalGB` | `0` | 会话总量上限，GB 优先于 MB，0 为关闭 |
| `minFreeGB` | `0` | 磁盘剩余下限，低于它开始清理 |
| `maxDeletesPerRun` | `50` | 单轮最多删几个，`0` 表示只观察 |
| `dryRun` | `false` | `true` 时只写日志，不删任何文件 |
| `protect` | 空 | 白名单：`ids` 按正则，`workspaces` 按路径字面量或标题正则 |
| `runHoursStart` / `runHoursEnd` | `-1` | 定时清理的执行窗口，`-1` 表示全天 |
| `protectActiveMinutes` | `5` | 删除前保护：会话目录这么多分钟内有写入就跳过本轮；`0` 关闭 |
| `notifyWebhook` | 空 | 每轮有删除时向该地址 POST 一段 JSON 摘要；失败只记日志 |
| `notifyWebhookIncludeIds` | `false` | 为 `true` 时摘要里附带被删会话 id（默认只发计数） |
| `home` / `sessionsRoot` | 自动探测 | 多台机器或多数据目录时显式指定 |

在 profile 的 `cordis.patch.yml` 里以同 id 覆盖即可，也可以在设置面板里改。

## 安全边界

- 归档会话只走宽限期删除，不会因为闲置规则提前被删
- 闲置删除默认关闭，必须显式打开 `idleIncludeActive`
- 白名单命中的会话不会被自动删除；手动删除不受白名单限制（由用户明确选择）
- 隔离区优先：`trashDays > 0` 时删除可恢复，过期才真删
- 手动「立即清理」和「删除所选」需要点两次确认；手动删除「删除所选」同样跳过当前正在使用的会话（返回 `skippedCurrent`），即使已经确认
- 投影缓存按会话真实目录名清理（不误删另一个会话的裸 UUID 缓存）；工作区白名单在自动归档阶段和归档清理阶段都会应用
- 写注册表前做 mtime 守卫；跨进程有 `run.lock`，避免两个实例互抢
- 删除前双保险：会话目录 `protectActiveMinutes` 分钟内有写入、或宿主给出的当前会话 id 命中，本轮一律跳过
- 面板接口以 `auth: 'required'` 注册到 DSH 0.3 的 WebServer，由宿主在进入 handler 之前做准入
  （要求已登录的浏览器会话 / 存活 Peer）；插件不再读 `connection.requestRejection`，也不自行按回环地址放行
- 任何异常只记日志，不影响 DSH 主体

## 适用场景

- 有「看完就归档」习惯、又不希望归档会话永远占磁盘的 DSH 用户
- 会话多、日志体积大的长期使用者
- 想按容量自动控制磁盘占用，同时保留误删恢复能力的人

## 安装

```bash
dsh plugin --profile <profile> add dsh-auto-archive-cleaner
```

## 排查

- 没生效：先看 `global.archivedSessionIds` 是否非空，或确认总开关与执行窗口
- 想先观察：把 `dryRun` 设为 `true`，日志里会出现 `[dryRun] 将删除 ...`
- 闲置规则不生效：确认 `idleIncludeActive: true`
- 一直不删：先看面板「本次没有删除」或上一轮结果里的宽限期数量／最早到期时间，再检查 `state.json` 的首次出现时间和退避记录
- 面板读不到配置：确认插件版本 ≥ 1.10.5（总开关关闭时接口仍在线）

## 更新记录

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
