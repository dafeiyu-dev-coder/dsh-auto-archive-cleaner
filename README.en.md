# dsh-auto-archive-cleaner

> Automatically and permanently delete archived DSH sessions after a grace period: session directory, archive registry and projection cache, all in one pass.

DSH's "archive" only moves a session into the archived set; the session data stays on disk and keeps growing. This plugin checks the archived set on a timer and removes what has been archived long enough.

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

- Only sessions in the archived set are touched; active and non-archived sessions are never affected.
- **24h grace period**: the first time an archived session is seen, only its timestamp is recorded; deletion waits until the grace period passes.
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
    idleDays: 0
    idleIncludeActive: false
    keepRecent: 0
    maxDeletesPerRun: 50
    dryRun: false
    # Multi-machine: point at this host's DSH data dir explicitly, or let it autodetect
    # home: D:/somewhere/.dsh
    # sessionsRoot: D:/somewhere/.dsh/sessions
```

Two delete rules can run together:

1. **Archive grace** — delete `graceHours` after the session enters the archived set, so an accidental archive stays recoverable.
2. **Idle delete** — needs both `idleDays` and `idleIncludeActive: true`; `idleDays` alone does nothing (the startup log warns). It only handles non-archived sessions whose log has not been written for that many days. The conversation you are in keeps writing, so it never matches. Archived sessions are rule 1's job.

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
