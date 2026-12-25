# dsh-auto-archive-cleaner

> Clean up DSH sessions on your rules: archived ones after a grace period, idle ones moved to the archive first, and the oldest removed when a size limit is hit — with an optional trash you can restore from and a post-restore protection period.

DSH's "archive" only moves a session into the archived set; the session data stays on disk and keeps growing. This plugin checks on a timer, deletes what has been archived long enough, and can also clean idle sessions and enforce disk limits, with a whitelist, trash and a settings panel.

> Compatibility: 1.11.4 targets DSH 0.3 (`engines.dsh: ^0.3.0-rc.4`, verified on 0.3.0-rc.4). Hosts still on 0.2.x should keep using 1.11.3.
> 1.11.5 fixes real-DSH 0.3 data issues: raw-UUID sessions keep their original id when auto-archived or restored (a `session-` prefix is no longer forced), legacy trash entries recover it from the log header, workspace directory encoding matches the host exactly, `^session-` whitelist patterns work, and the `notifyWebhookIncludeIds` toggle is no longer reset on save.
> 1.11.6 fixes cleanup accuracy against real DSH data: projection caches are removed using the session's real directory name (with a fallback for ghost caches), skipped in-grace sessions report how many remain and the earliest due time, manual deletion skips the current session, the workspace whitelist applies during auto-archiving, and settings load errors are shown.
> 1.12.0 adds full trash management (restore, permanent delete per entry, empty trash) and a restore protection period (`restoreProtectHours`, default 24 hours); saves validate fields, types, ranges and regexes. It fixes whitelist regex/path-literal semantics, fail-closed invalid protection config, quota backfilling after protected candidates, preview/execution planning consistency, atomic registry reattachment with rollback on restore, partial manual deletion (`partial`), live-process locks being preempted by age, and request-body error codes. New trash entries use short directory names with sidecar manifests while remaining compatible with legacy entries.
> 1.13.0 is a full code-structure refactor plus a new “Mist Teal Aurora” settings-panel palette (dark/light theme and narrow layouts supported). The backend is split into focused modules and the frontend is split into sources built by a zero-dependency script; configuration keys, on-disk data formats, HTTP API and cleanup behavior are unchanged.
> 1.14.0 adds size-based sorting to manual cleanup: “Oldest first” (default), “Largest first” and “Smallest first”. Sorting runs on the full candidate set before the top 100 are returned.
> 1.14.1 fixes checked sessions being dropped when the sort changes: selections now survive re-sorting even when they fall outside the new top 100, with a visible note, and “Delete selected” still includes them.
> 1.14.2 fixes panel number steppers wiping other fields, decimal input, hidden selections being dropped by ordinary refreshes, and stale configuration used in warnings right after saving. Every POST now validates JSON and the 1 MB limit, the Content-Type check is exact and case-insensitive, and a webhook 4xx/5xx is no longer reported as a successful test. Cross-volume trash moves keep the last complete copy on failure, new-format trash entries without a manifest are no longer mistaken for legacy entries, and doctor fix rechecks an empty workspace before removing it.
> 1.14.3 sends every registry change for cleanup, deletion, auto-archive and restore through the host's `workspaceRegistry` service instead of writing `workspace.json` directly; manual cleanup protects every open live session; an invalid protection regex fails closed (including “Clean now” and preview), while a half-open run window only disables scheduled cleanup; when a restore's unarchive fails and the newly added membership cannot be detached (including a host without `detachSession`), the directory is kept in place instead of being rolled back to the trash, returning `rolledBack:false`, `compensated:false` and `preservedAt` to avoid a dangling registry entry; the release scripts add failure handling and staging cleanup, and CI runs the full unit, end-to-end and client-build checks.
> 2.21.0 adds **schedule visibility**: the top of the settings panel shows the live automatic cleanup state — paused, invalid run window, running, or the countdown/time until the next run. The time comes from a read-only snapshot of the real server scheduler, including server time to avoid browser-clock skew; it never changes cleanup behaviour. `GET /state` now includes `schedule`, and there is a new read-only `GET /schedule`. An older backend without the field simply shows no badge instead of claiming the scheduler is paused. A scheduled round shows “running” and returns to the next run time when it finishes; manual “Clean now” does not change the scheduled state. The same release makes the 7-day forecast match real cleanup: forecast buckets follow the host’s local calendar (no misplaced dates or boundary overflow across DST weeks) and respect whitelists, restore protection, current/open live sessions, recent-write protection, backoff and `keepRecent`; invalid protection regexes or invalid workspace rules no longer count sessions that cleanup would block as cleanable. `keepRecent` now keeps the newest N **all non-archived sessions** per workspace on every path (idle, auto-archive and quota), not only the newest N among candidates already due. Frontend pre-save validation now mirrors the backend’s workspace-rule count/path-length limits and literal Webhook URL rules, avoiding a submit-only rejection. The polling schedule badge also no longer interrupts screen readers every 15 seconds. The system/light/dark Appearance control introduced in 2.20.0 remains available.
> 2.20.0 adds a three-way **Appearance** control at the top of the settings panel: **Follow system / Day / Night**. The default follows the system colour scheme and reacts live when it changes. Choosing Day or Night restyles only this panel immediately — no host theme change, no refresh. The choice is stored locally in the browser (`localStorage: aac.appearance.v1`) and survives reloads; other tabs stay in sync. If storage is blocked, the choice works for the current session only; read failures fall back to Follow system. Both colour sets keep the section tones and contrast ratios.
> 2.19.1 fixes the seven-day cleanup forecast being permanently empty, counting auto-archive too early (before the grace period), and double-counting a session's bytes across days. Insights and forecast now report an explicit error for a corrupt registry or state file instead of returning plausible-looking empty data. Every complete non-dry-run cleanup round — including zero candidates, in-grace and observe-only rounds — records the daily usage sample. An invalid workspace rule no longer crashes plugin assembly, and hand-written Windows rule paths with different case or slashes no longer appear twice or fail on save. The settings panel uses distinct section tones (ocean rules, violet workspace rules, emerald protection, amber actions/forecast, sky trends/health, rose manual/quarantine) while keeping the teal brand accent and AA contrast in light and dark themes.
> 2.19.0 adds per-workspace rules (never auto-clean, archive grace, idle days, auto-archive days, keep recent and a workspace size cap), a read-only seven-day cleanup forecast, and workspace usage ranking with a daily usage trend. Global protections and manual cleanup stay unchanged.
> 2.18.4 hardens data safety and consistency across the plugin. The run lock now uses an OS-owned exclusive endpoint that the system releases when a process crashes; legacy `run.lock` files are removed by the doctor only when no live process holds them. Scheduled cleanup computes the next run from the window phase and invalid windows fail closed. Session IDs use lossless encoding, and incomplete scans or read failures make cleanup, manual deletion and the doctor fail closed instead of treating missing entries as deleted. Cleanup, manual deletion, restore and trash emptying re-check that the operation still owns the run lock before each destructive step, stop immediately if it is lost, and report `aborted` / `leaseLost` / `partial` with completed changes and pending cleanup preserved. Releases require `main` and a clean worktree, run all three gates before changing files, verify the remote after pushing, package from the committed snapshot, and verify the exact archive contents; CI actions are pinned to verified commit SHAs. The panel now removes only confirmed selections, keeps selections after failures, disables selection changes while busy, stops claiming deletion when zero items were removed, and preserves data with diagnostics when scans fail.
> 1.14.4 is a full hardening release: the cross-process run lock is now a directory lock with lease heartbeats, scheduling follows run-window phases instead of a fixed timer cadence, incomplete scans and malformed requests fail closed, session ids are no longer conflated by normalization, cross-volume trash restores handle destination races safely, doctor/cleanup refuse to act on incomplete scans, and the panel manages selections accurately with truthful feedback. Release scripts require a clean worktree and stage only `package.json`; publishing runs only from matching `v*` tags after the full tests. See [docs/DETAIL.md](docs/DETAIL.md).

### Version policy

Every release advances exactly one step from the previous version: fixes increment the patch (`2.18.4 → 2.18.5`); a new minor increments the middle number and resets the patch (`2.18.5 → 2.19.0`); a bug in that new minor is fixed with a patch (`2.19.0 → 2.19.1`, then the next minor is `2.20.0`). Skipping, reusing, downgrading or casually bumping the major version is rejected by the release preflight, the direct npm publisher and the tag CI gate. See [PUBLISH.md](PUBLISH.md) for the enforced rules and examples.

> 2.18.5 makes doctor fix subject to the same run-lock lease fencing: if the lock is lost while removing ghost registry entries, the result is `aborted/leaseLost` instead of success. `ghostsRemoved` now counts only entries proven removed by the registry's `removedKeys`, so ghosts already removed elsewhere no longer inflate the count.

> 2.18.6: if the run lock is lost while saving the restore protection record after the files and workspace membership were already restored, restore no longer reports success. It now returns `ok:false, aborted:true, leaseLost:true, restored:true, rolledBack:false, preservedAt` with HTTP 409, clearly stating that the session was restored but the protection timestamp was not saved, and the panel shows a warning rather than a failure or rollback message.

> 2.18.7: manual-delete history rows now record the actual `toTrash` flag, so “Recent cleanups” shows moved-to-trash with occupied space or permanent-delete with freed space instead of a generic “handled N”. Legacy rows without the flag keep the neutral wording.

### Restore protection and trash management

`restoreProtectHours` (0–87600, default 24, 0 disables it) only protects sessions just restored from the trash: while it is active they are not selected by idle, quota or auto-archive rules, but manual deletion is still allowed. The protection record lives under `restored` in the state file, survives restarts, and is cleaned up after expiry. It is separate from the archive grace period `graceHours`.

With `trashDays > 0`, cleanup or manual deletion moves the session directory into the trash. A new entry is a short directory `trash/<13-digit timestamp>__h<first 8 chars of the workspace path hash>__<12 random hex chars>`, holding the original session directory contents directly; a sidecar manifest `trash/<entry name>.json` stores `{ version: 1, at, workspace, id }` next to it. The manifest is outside the session directory and is never restored into it. Legacy entries named `time__h<workspace hex>__id` remain readable, restorable and subject to expiry. Entries with a corrupt manifest or an unrecognized directory name are listed as unrecoverable and can only be permanently deleted.

The panel lists every trash entry and its size, and supports restoring one entry, permanently deleting one entry, and emptying the whole trash (neither delete path uses the system Recycle Bin, and neither is recoverable). Emptying removes every direct child of the trash directory, including legacy entries, corrupt leftovers, orphaned manifests and temporary files, regardless of `trashDays`. With `trashDays = 0` there is no trash step: deletion is immediately permanent.

### Run window

`runHoursStart` / `runHoursEnd` limit scheduled cleanup to a time window (for example `2` to `6`); the window may cross midnight. The only valid forms are both sides `-1` (all day), or both sides integers in `0..23`; `start === end` also means all day. Leaving just one side unset, using decimals or strings, or going out of range is rejected with 400 by the save API. If YAML is hand-edited into an illegal half-open window (only one side set), the plugin fails closed and disables scheduled cleanup until it is fixed; it is never treated as all day. Clicking “Clean now” is not limited by the window and still works.

Unlike plugins that only add manual delete buttons, cleanup here runs **on a schedule**: every run is logged, the panel lets you **preview** candidates, inspect **history** and **stats**, **restore** from the trash, and **configure** every rule.

## Settings panel

After installing, a "Auto archive cleaner" section appears in DSH Settings with checkboxes and number fields for the master switch, dryRun, grace period, restore protection, idle days, whitelist, trash retention, size limits, run window, per-run cap and keepRecent. It also provides stats, history, full trash management and manual-cleanup candidates. Saving reloads the plugin; no YAML editing needed.

Both the trash list and the candidate list can be expanded to show everything (the candidates endpoint returns only the first 100 items in the current order and includes a `total` count). Cleanup, restore, “Delete selected”, permanent deletion and emptying the trash all require a two-step confirmation, with a large warning before emptying. A failed load is shown as an error with a retry action, never as an empty trash; previewing or cleaning refreshes dynamic data without overwriting unsaved form edits.

Manual-cleanup candidates are ordered oldest first by default, and the list can be switched to largest first or smallest first. Sizes are compared in raw bytes (not rounded display values) across all candidates before the first 100 in that order are returned; `total` reports the size of the full candidate set, and equal sizes keep oldest first. Switching sort keeps your current selections, and a failed load keeps the previous list and the order that is still active.

## What it does

Each round (every 10 minutes by default, with one run 30s after DSH starts):

1. Reads the saved `~/.dsh/storages/workspace.json` snapshot for `global.archivedSessionIds` and workspace information
2. For sessions archived longer than the grace period (24h by default):
   - moves the session directory `~/.dsh/sessions/<workspace>/<session>/` into the trash when `trashDays > 0`, otherwise deletes it permanently
   - removes the id from `archivedSessionIds` and from each workspace's `sessionIds` through `workspaceRegistry`
   - deletes the projection cache `session_projcache/sessions/<id>.json`
   - prunes workspace group directories left empty
3. Sessions still inside the grace period are only registered, never deleted

## Safety

- Archived sessions follow the grace period: the first time one is seen only its timestamp is recorded; deletion waits for `graceHours`.
- Non-archived sessions are left alone unless `idleIncludeActive` is true, and size rules only apply when a limit is configured.
- **Whitelist**: `protect.ids` and the optional `protect.titles` are always case-insensitive regular expressions; `protect.workspaces` entries are always literal workspace paths (case-insensitive, `/` and `\` equivalent, trailing separators ignored), never guessed as regexes. Invalid `ids`/`titles` regexes are rejected on save. An invalid regex written directly in the config fails closed: cleanup pauses (including “Clean now” and preview) and the error is reported in `/state`'s `configErrors`; “Delete selected” is still available, or fix the config first. A half-open run window also fails closed, but only for scheduled cleanup: “Clean now” ignores the window and remains available. `titles` is read-only protection and is never written back.
- **Trash**: with `trashDays > 0`, deletions move to the trash first, expire there, and can be restored or manually purged from the panel. With `trashDays = 0` they are permanently deleted immediately. Emptying the trash is irreversible and is not limited by `trashDays`.
- **Restore protection**: a successfully restored session is not selected by idle, quota or auto-archive rules for `restoreProtectHours`; manual deletion is not blocked by this period.
- **Where files go when a restore fails**: restore first adds the session back to its original workspace through `workspaceRegistry.attachSession`, then unarchives it through `unarchiveSession`. If the second step fails, membership added by this restore must be removed again; if the session was already a member, no compensation is needed. When no compensation is needed or `detachSession` succeeds, the failure path attempts to move the directory back to the trash as usual and reports whether that worked in `rolledBack`. If the newly added membership cannot be removed (including a host without `detachSession` or a failing detach), the directory is **not** moved back to the trash: it stays in its original session location, and the response is `ok:false`, `rolledBack:false`, `compensated:false`, `preservedAt:<original location>` (plus `unavailable` and `error`). This avoids a registry entry pointing at a missing directory; retry unarchiving or run the doctor later.
- **dryRun**: for scheduled cleanup, `true` logs what would be deleted without deleting anything. “Clean now” uses the saved configuration and ignores both `dryRun` and the run window.
- **No direct registry-file writes**: archive-set and workspace-membership changes for auto-archive, cleanup, manual deletion and restore are submitted through the host's `workspaceRegistry` service. The plugin no longer writes `workspace.json` directly and never falls back to doing so when the service is unavailable or rejects an update; an unsuccessful update is retained for a later retry or reported as a partial failure rather than as success.
- **Preview and planning**: preview uses the saved configuration, excludes unsaved edits and has no side effects. Entries marked `delete` are only the planned batch; execution rechecks recent writes and all currently open live sessions before acting. “Clean now” still obeys the whitelist, grace period, `keepRecent`, restore protection, recent-write and live-session protection and the per-run cap.
- **Incomplete data stops the operation**: a scan read error, an ambiguous session identity, or an existing but unreadable registry snapshot is never treated as “the session was deleted”. Cleanup, manual deletion and the doctor fail closed with `blocked` / `scanErrors` and keep data for a later retry.
- **The run lock follows the process lifetime**: run lock v3 is an OS-owned exclusive endpoint (not a lease file that can be stolen by age). Different spellings of the same data directory map to the same endpoint, and the OS releases it immediately when the process exits or crashes. Every destructive step re-checks that the operation still owns its lock and stops reporting completed changes if not. A legacy plain `run.lock` left by an older version blocks with 409 while its PID is alive and is never stolen by age; only a confirmed-dead legacy file may be removed by the doctor.
- **Manual deletion limits**: “Delete selected” still skips every currently open live session reported by the host and sessions written within `protectActiveMinutes`; bypassing the whitelist, `keepRecent`, run window and per-run cap is intentional, while the `trashDays` isolation rule still applies. If files were processed but the registry or state write failed, the result is `partial`, never presented as complete success.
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
    autoArchiveDays: 0     # integer only; >0 auto-archives idle sessions without deleting files
    idleDays: 0
    idleIncludeActive: false
    keepRecent: 0          # most recently written N are never picked by idle, quota or auto-archive rules
    trashDays: 0           # integer only; >0 moves deletions to trash first
    restoreProtectHours: 24
    maxTotalMB: 0
    maxTotalGB: 0
    minFreeGB: 0
    protect:
      ids: ['^session-important']
      titles: ['^Important project']   # optional; read-only title protection
      workspaces: ['D:\work\notes(2026)']  # literal path, not a regex
    maxDeletesPerRun: 50
    dryRun: false
    protectActiveMinutes: 5   # integer only; protect sessions written within this many minutes (0 disables)
    notifyWebhook: ''         # optional: POST a summary when a scheduled round deleted something (http/https)
    notifyWebhookIncludeIds: false  # include deleted session ids in the webhook summary
    # runHoursStart: 2        # both sides 0..23, or both unset for all day
    # runHoursEnd: 6          # setting only one side is not "all day": save rejects it and a hand-written half-open window disables scheduled cleanup
    # Multi-machine: point at this host's DSH data dir explicitly, or let it autodetect
    # home: D:/somewhere/.dsh
    # sessionsRoot: D:/somewhere/.dsh/sessions
```

Several rules can run together:

1. **Archive grace** — delete `graceHours` after the session enters the archived set, so an accidental archive stays recoverable.
2. **Idle delete** — needs both `idleDays` and `idleIncludeActive: true`; it only handles non-archived sessions.
3. **Size limits** — with `maxTotalMB`/`maxTotalGB` or `minFreeGB`, the oldest sessions are removed until the limit is met. Protected candidates are skipped without consuming the quota, and later deletable candidates are selected to fill the gap.
4. **Auto archive** — with `autoArchiveDays > 0`, old sessions are moved into the archived set first (files kept).

Try `dryRun: true` for a day and read the "would delete" list before switching it off.

`protect.titles` is optional. `ids` and `titles` are always case-insensitive regular expressions; `workspaces` entries are always literal workspace paths. `autoArchiveDays`, `trashDays` and `protectActiveMinutes` accept integers only. The save API rejects invalid regexes, unknown keys, wrong types, non-integers and invalid run windows. An invalid protection regex placed directly in the config file pauses cleanup (including “Clean now” and preview; “Delete selected” is still available or fix the config first) until it is fixed; a hand-written half-open run window (only one side set) fails closed and disables scheduled cleanup, is never treated as all day, and “Clean now” ignores the window and remains available.

The data directory is resolved as `DSH_HOME` → the parent of `DSH_PROFILE_DIR` → `~/.dsh`. Diagnostics and state reads still use the saved `workspace.json` snapshot; every registry mutation is submitted to the host's `workspaceRegistry` service, with no direct-file fallback. When the host exposes no usable workspace registry service, the plugin fails or skips the related cleanup honestly and leaves it for a later retry, without throwing into the host or pretending success.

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
- Registry updates go through the host's `workspaceRegistry` service; if that service is unavailable, the plugin does not write `workspace.json` directly and leaves the update for a later retry or reports it as partial.
- Deletion with `trashDays = 0`, expired trash entries, permanent deletion of a trash entry and “Empty trash” are permanent and do not use the system Recycle Bin. Raise `graceHours` and keep a positive `trashDays` to be more conservative.
- Run lock v3 relies on a local exclusive endpoint provided by the operating system. Do not manually delete a legacy `run.lock` while the service is running or bypass the plugin to modify its data directory. After an interrupted process, the next instance can acquire the new lock immediately; remove a legacy leftover only through the doctor's guidance.

## License

MIT
