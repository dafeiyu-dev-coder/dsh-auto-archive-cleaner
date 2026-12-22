# dsh-auto-archive-cleaner

> 按规则自动清理 DSH 会话：归档的等宽限期、太久没动的先归档、超容量按最旧清，删除前可先进隔离区。

DSH 的「归档」只是把会话收进归档集合，磁盘上的会话记录仍然在，越攒越多。这个插件定时检查，过了后悔期就删，也能按闲置天数和容量上限主动清理，并提供白名单、隔离区恢复和设置面板。

> 兼容性：1.11.4 起适配 DSH 0.3（`engines.dsh: ^0.3.0-rc.4`，已在 0.3.0-rc.4 上验证）；仍在使用 0.2.x 的宿主请继续用 1.11.3。
> 1.11.5 修复了与真实 DSH 0.3 数据相关的几处问题：裸 UUID 会话的自动归档/恢复会保留原始 id（不再硬加 `session-` 前缀），旧隔离区条目也会按日志 header 还原；工作区目录编码与宿主完全对齐；白名单 `^session-` 写法可用；`notifyWebhookIncludeIds` 开关保存后不再被重置。
> 1.11.6 修复了真实数据下的清理准确性：删除时按会话真实目录名清理投影缓存（不再漏删）并补清只有幽灵缓存；宽限期内不删时界面会说明「还剩几个、最早何时到期」；手动删除也跳过当前会话；自动归档阶段就应用工作区白名单；修复设置面板读取失败后的错误提示。

### 执行窗口

`runHoursStart` / `runHoursEnd` 可以把定时清理限制在某个时间段（例如 `2` 到 `6`），跨零点也行；不填就是全天。手动点「立即清理」不受窗口限制。

### 容量上限

三个可选上限：`maxTotalMB`、`maxTotalGB`（会话总量，GB 优先）和 `minFreeGB`（磁盘剩余）。任一越线就按会话日志的最后写入时间从旧到新删，直到回到线内；白名单、keepRecent 和隔离区规则照常生效。

和只提供手动删除按钮的插件不同，这里的清理是**定时自动**执行的：每轮都会记日志，面板里能**预览**候选、查看**历史**和**概况**，误删可以从**隔离区一键恢复**，所有规则都能在设置里**配置**。

## 设置面板

安装后在 DSH 的「设置」里会多出一节「自动归档清理」，可以直接勾选和填写：总开关、dryRun、检查间隔、宽限期、自动归档天数、闲置天数、白名单、隔离区天数、容量上限、执行窗口、单轮上限、keepRecent。面板还提供概况、最近清理历史、隔离区恢复和手动清理候选；保存后插件自动重载，不用手改 YAML。

## 它做什么

每一轮检查（默认 10 分钟一次，DSH 启动 30 秒后先跑一次）会：

1. 读取 `~/.dsh/storages/workspace.json` 的 `global.archivedSessionIds`
2. 对**归档时间已满宽限期**（默认 24 小时）的会话：
   - 删除会话目录 `~/.dsh/sessions/<工作区>/<会话>/`
   - 从 `archivedSessionIds` 和各工作区 `sessionIds` 里移除
   - 删除会话投影缓存 `session_projcache/sessions/<名称>.json`（名称跟会话真实目录名一致：多数是裸 UUID，少数带 `session-` 前缀）
   - 收走因此变空的会话分组目录
3. 未满宽限期的归档会话只记录时间，不删除

## 安全设计

- **归档会话按宽限期处理**：第一次看到只登记时间，满 `graceHours` 才删，手滑归档还有救。
- **未归档会话默认不动**：闲置删除必须显式打开 `idleIncludeActive`；容量规则只在设了上限时生效。
- **白名单**：`protect.ids` / `protect.workspaces` 命中的会话不会被自动删除。
- **隔离区**：`trashDays > 0` 时删除先进回收站，过期才真删，可在面板一键恢复。
- **dryRun**：设成 `true` 只写日志不删任何东西，适合先观察一轮。
- **不覆盖宿主的写入**：写注册表前比对文件 mtime，宿主这一轮改过就跳过，下一轮再来。
- **删除前双保险**：会话目录 5 分钟内有写入就跳过本轮（`protectActiveMinutes` 可调），宿主给出当前会话 id 时永不删它。
- **手动删除也守同一把锁**：即使你勾选并确认，当前正在使用的会话仍然会被跳过并在结果里提示。
- **看得见**：每轮删除数、释放空间、各原因跳过数都会记录，面板「上一轮结果」直接显示，也能选配 Webhook 推一段 JSON。
- **说清楚为什么没删**：宽限期内的归档会话没被删时，面板会直接显示「N 个仍在宽限期内，最早何时到期」；这是安全机制，立即清理不会绕过它。
- **异常不外溢**：所有错误只记日志，不会影响 DSH 主体。

## 配置

在 profile 的 `cordis.patch.yml` 里用同 id 覆盖：

```yaml
- id: auto-archive-cleaner
  config:
    enabled: true
    intervalMinutes: 10      # 检查间隔（分钟）
    startupDelaySeconds: 30  # 启动后多久先跑一次
    graceHours: 24           # 归档后保留多少小时才删
    autoArchiveDays: 0       # >0 时把这么多天没动的会话先移进归档（不删）
    idleDays: 0              # 多久没动过就删（>0 才启用，默认关闭）
    idleIncludeActive: false # 是否启用闲置删除（默认关闭，只处理未归档会话）
    keepRecent: 0            # 最近 N 个会话不按闲置删（兜底，0=不保护）
    trashDays: 0             # >0 时先移进 auto-archive-cleaner/trash，保留这么多天再真删
    maxTotalMB: 0            # 会话总量超过这个 MB 就按最旧优先清
    maxTotalGB: 0            # 同上，用 GB 表示（优先于 maxTotalMB）
    minFreeGB: 0             # 磁盘剩余低于这个 GB 就按最旧优先清
    protect:                 # 白名单，命中的永不删除（字符串按正则匹配）
      ids: ['^session-important']
      workspaces: ['工作笔记']
    maxDeletesPerRun: 50     # 单轮最多删几个，剩下的下一轮继续
    dryRun: false            # true = 只记日志不删除
    # runHoursStart: 2       # 只在 2 点到 6 点之间跑（-1 或不填 = 全天）
    # runHoursEnd: 6
    # 多台电脑：DSH 数据目录不一样时显式指定，缺省自动探测
    # home: D:/somewhere/.dsh
    # sessionsRoot: D:/somewhere/.dsh/sessions
```

几条规则可以同时开：

1. **归档宽限**：进入归档集合后满 `graceHours` 小时再删，给后悔期。
2. **闲置删除**：需要同时设置 `idleDays` 和 `idleIncludeActive: true`，只填 `idleDays` 不会生效（启动日志会提示）。只处理未归档会话，归档的由规则 1 负责。
3. **容量上限**：设了 `maxTotalMB`/`maxTotalGB` 或 `minFreeGB` 后，越线就按最旧优先删。
4. **自动归档**：`autoArchiveDays > 0` 时，太久没动的会话先移进归档集合，不删文件。

建议先设 `dryRun: true` 跑一天，看日志里“将删除”的名单合不合心意，再关掉 dryRun 真删。

数据目录的探测顺序是 `DSH_HOME` 环境变量 → `DSH_PROFILE_DIR` 的上一级 → `~/.dsh`。宿主机没有 `storages/workspace.json` 时插件只记一行日志并跳过，不会报错。

## 安装

```bash
dsh plugin --profile <profile> add dsh-auto-archive-cleaner
```

或把本目录装成本地 bundle（开发时）：

```bash
dsh plugin --profile <profile> add link:<本目录绝对路径>
```

## 已知边界

- DSH 的归档集合没有「归档时间」字段，插件用自己的状态文件记第一次看到的时间：`~/.dsh/auto-archive-cleaner/state.json`。装插件之前就已经归档的会话，从插件第一次看到它开始计算 24 小时。
- 宿主进程如果还缓存着旧归档列表，可能在下一次全局写盘时把 id 写回来；插件下一轮会再清一次，重启 DSH 后彻底干净。
- 删除不可恢复。这正是宽限期存在的原因；想更保守就把 `graceHours` 调大。

## License

MIT
