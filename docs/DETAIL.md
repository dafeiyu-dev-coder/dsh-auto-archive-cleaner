# dsh-auto-archive-cleaner

## 一句话

把已归档的 DSH 会话在宽限期后自动彻底删除，归档不占磁盘。

## 解决的问题

DSH 的「归档」只是把会话从列表里收起来，磁盘上的会话日志（`~/.dsh/sessions/**`）和投影缓存都还在。长期使用下来，归档会话会越积越多，一个几百 MB 的会话目录被遗忘很久也无人清理。这个插件把「归档 → 等一等 → 真删」变成自动流程。

## 工作机制

- 定时读取 `~/.dsh/storages/workspace.json` 中的 `global.archivedSessionIds`
- 第一次看到某个归档会话时只登记时间（`~/.dsh/auto-archive-cleaner/state.json`）
- 满宽限期（默认 24 小时）后执行删除：
  1. 会话目录 `~/.dsh/sessions/<工作区>/<会话>/` 递归删除
  2. 从 `archivedSessionIds` 与各工作区 `sessionIds` 中移除该 id
  3. 删除 `~/.dsh/storages/session_projcache/sessions/<id>.json`
  4. 清理因此变空的会话分组目录
- 写注册表前比对 mtime：宿主在本轮中改过注册表就跳过，下一轮再试，避免覆盖宿主自己的写入

## 配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `intervalMinutes` | `10` | 检查间隔（分钟） |
| `startupDelaySeconds` | `30` | DSH 启动后延迟多久先跑一轮 |
| `graceHours` | `24` | 归档后保留多少小时才删除，`0` 表示下一轮就删 |
| `dryRun` | `false` | `true` 时只写日志，不删任何文件 |

在 profile 的 `cordis.patch.yml` 里以同 id 覆盖即可，无需改插件代码。

## 安全边界

- 只处理归档集合内的会话，活跃会话与未归档会话永不被碰
- 宽限期 + dryRun 双层保护
- 删除前会记录日志：会话 id、大小、注册表处理结果
- 删除不可恢复；宽限期就是留给后悔的时间
- 宿主内存缓存导致的「归档 id 回写」会被下一轮再清一次，重启后彻底干净

## 适用场景

- 有「看完就归档」习惯、又不希望归档会话永远占磁盘的 DSH 用户
- 会话多、日志体积大的长期使用者
- 希望把归档变成「删除前的缓冲」而不是「永久收藏夹」的人

## 安装

```bash
dsh plugin --profile <profile> add dsh-auto-archive-cleaner
```

## 排查

- 没生效：先看 `~/.dsh/storages/workspace.json` 里的 `global.archivedSessionIds` 是否非空
- 想先观察：把 `dryRun` 设为 `true`，日志里会出现 `[dryRun] 将删除 ...`
- 一直不删：检查宽限期是否还没到（`state.json` 里记录了每个 id 的首次出现时间）
