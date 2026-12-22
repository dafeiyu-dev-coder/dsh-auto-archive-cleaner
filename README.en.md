# dsh-auto-archive-cleaner

> Clean up DSH sessions on your rules: archived ones after a grace period, idle ones moved to the archive first, and the oldest removed when a size limit is hit — with an optional trash you can restore from.

DSH's "archive" only moves a session into the archived set; the session data stays on disk and keeps growing. This plugin checks on a timer, deletes what has been archived long enough, and can also clean idle sessions and enforce disk limits, with a whitelist, trash and a settings panel.

> Compatibility: 1.11.4 targets DSH 0.3 (`engines.dsh: ^0.3.0-rc.4`, verified on 0.3.0-rc.4). Hosts still on 0.2.x should keep using 1.11.3.
> 1.11.5 fixes real-DSH 0.3 data issues: raw-UUID sessions keep their original id when auto-archived or restored (a `session-` prefix is no longer forced), legacy trash entries recover it from the log header, workspace directory encoding matches the host exactly, `^session-` whitelist patterns work, and the `notifyWebhookIncludeIds` toggle is no longer reset on save.

Unlike plugins that only add manual delete buttons, cleanup here runs **on a schedule**: every run is logged, the panel lets you **preview** candidates, inspect **history** and **stats**, **restore** from the trash with one click, and **configure** every rule.

## Settings panel

After installing, a "Auto archive cleaner" section appears in DSH Settings with checkboxes and number fields for the master switch, dryRun, grace period, idle days, whitelist, trash retention, per-run cap and keepRecent. Saving reloads the plugin; no YAML editing needed.

## What it does

Each round (every 10 minutes by default, with one run 30s after DSH starts):

1. Reads `global.archivedSessionIds` from `~/.dsh/storages/workspace.json`
2. For sessions archived longer than the grace period (24h by default):
   - deletes the session directory `~/.dsh/sessions/<workspace>/<session>/`
   - removes the id from `archivedSessionIds` and from each workspace's `sessionIds`
   - deletes the projection cache `session_projcache/sessions/<id>.json`
   - prunes workspace group directories left empty
3. Sessions still inside the grace period are only registered, never deleted

## Safety

- Archived sessions follow the grace period: the first time one is seen only its timestamp is recorded; deletion waits for `graceHours`.
- Non-archived sessions are left alone unless `idleIncludeActive` is true, and size rules only apply when a limit is configured.
- **Whitelist**: entries in `protect.ids` / `protect.workspaces` are never deleted automatically.
- **Trash**: with `trashDays > 0`, deletions move to a trash folder first and can be restored from the panel.
- **dryRun**: set `true` to log what would be deleted without deleting anything.
- **Never clobbers the host**: the registry write is guarded by an mtime check; if DSH wrote it in the meantime, the round is skipped and retried later.
- All errors are logged, never propagated into DSH.

## Configuration

Override by id in the profile's `cordis.patch.yml`:

```yaml
- id: auto-archive-cleaner
  config:
    enabled: true
    intervalMinutes: 10
    startupDelaySeconds: 30
    graceHours: 24
    autoArchiveDays: 0
    idleDays: 0
    idleIncludeActive: false
    keepRecent: 0
    trashDays: 0
    maxTotalMB: 0
    maxTotalGB: 0
    minFreeGB: 0
    protect:
      ids: ['^session-important']
      workspaces: ['Work notes']
    maxDeletesPerRun: 50
    dryRun: false
    # runHoursStart: 2
    # runHoursEnd: 6
    # Multi-machine: point at this host's DSH data dir explicitly, or let it autodetect
    # home: D:/somewhere/.dsh
    # sessionsRoot: D:/somewhere/.dsh/sessions
```

Several rules can run together:

1. **Archive grace** — delete `graceHours` after the session enters the archived set, so an accidental archive stays recoverable.
2. **Idle delete** — needs both `idleDays` and `idleIncludeActive: true`; it only handles non-archived sessions.
3. **Size limits** — with `maxTotalMB`/`maxTotalGB` or `minFreeGB`, the oldest sessions are removed until the limit is met.
4. **Auto archive** — with `autoArchiveDays > 0`, old sessions are moved into the archived set first (files kept).

Try `dryRun: true` for a day and read the "would delete" list before switching it off.

The data directory is resolved as `DSH_HOME` → the parent of `DSH_PROFILE_DIR` → `~/.dsh`. When the host has no `storages/workspace.json`, the plugin logs one line and skips instead of failing.

## Install

```bash
dsh plugin --profile <profile> add dsh-auto-archive-cleaner
```

Local bundle during development:

```bash
dsh plugin --profile <profile> add link:<absolute path>
```

## Known limits

- DSH's archive set has no timestamp, so the plugin keeps its own first-seen record in `~/.dsh/auto-archive-cleaner/state.json`. Sessions archived before the plugin was installed start their 24h window when the plugin first sees them.
- A running DSH host may rewrite the archive list from memory; the next round cleans it again, and a restart settles it.
- Deletion is permanent — that is why the grace period exists. Raise `graceHours` to be more conservative.

## License

MIT
