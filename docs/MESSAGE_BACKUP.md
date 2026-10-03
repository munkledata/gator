# Message Backup

This is a message-content archive, not a backup of Gator settings, credentials, RCS state, or
idempotency records. See the [operator runbook](OPERATOR_RUNBOOK.md#know-which-data-you-are-handling)
for application-state backup and restore boundaries.

Automatic backup of iMessage history (the Messages database, readable per-conversation
exports, and attachment files) to a local folder or a Windows/SMB network share.
Configured in the dashboard under **Settings → Features → "Automatically back up
messages and attachments"**.

> Naming note: the code lives in `packages/bbd/src/message-backup/`. It is unrelated to
> `packages/bbd/src/backups/`, which stores client **theme/settings** blobs for
> cross-device sync.

## What a backup run produces

```
<destination>/GatorMessageBackup/
  snapshots/chat-2026-07-23T14-30-00.123-1a2b3c4d5e6f7890.db
                                        ← full standalone DB snapshot, one per run
  conversations/<name>-<hash>.json        ← one readable JSON per conversation (latest)
  attachments/…                           ← attachment files, mirrors Apple's layout
  attachments-manifest.json               ← incremental-state manifest
  backup-info.json                        ← last-run summary (counts, bytes, snapshot)
```

- **Snapshots** are taken with SQLite's online-backup API on a dedicated read-only
  connection, so they are consistent even while Messages.app is writing, and each is a
  single self-contained `.db` you can open with any SQLite tool
  (`sqlite3 chat-….db 'SELECT COUNT(*) FROM message'`). Retention ("keep last N")
  prunes only this folder.
- **Conversation JSONs** use the same serializers as the API (Unix-ms dates, decoded
  message text, attachment metadata whose `guid` locates the file under
  `attachments/`). Every run reads the exported content and computes its SHA-256 digest,
  including message edits/status, participants and attachment metadata. The digest and
  JSON payload come from the same short database snapshot. An unchanged digest skips
  rewriting only when the destination file still matches its saved size and hash;
  missing/corrupt output is rebuilt. Older manifests rebuild once to establish these
  digests. Reading unchanged content costs more than checking counts and dates, but
  those fields alone cannot detect edits.
- **Attachments** copy incrementally: a file is copied when it is new or its size
  changed, and is **never deleted from the backup** — the backup is an archive, so
  attachments deleted on the Mac stay backed up. Path resolution goes through the same
  containment guard as the download API (a hostile `chat.db` filename cannot make the
  server copy arbitrary files).
- The manifest lives **on the destination**, so wiping or switching the destination
  simply triggers a full re-copy; a corrupt manifest degrades to "copy everything
  again" (idempotent overwrites, never data loss).

## Destinations

**Local folder** — any writable directory, including a share you mounted yourself in
Finder (`/Volumes/...`). The server validates existence/writability and warns if it's
missing.

**Windows share (SMB)** — enter `smb://server/share` (Windows `\\server\share` is
accepted), a username, and a password. Per run the server:

1. Reuses the share if it's already mounted and healthy (and then never unmounts it).
2. Otherwise mounts it via AppleScript `mount volume` (the Finder code path). The
   credentials are interpolated into the script text fed to `osascript` **stdin** —
   they never appear in a process argument list.
3. A pre-existing mount that fails a 10s health probe (stale after sleep/network
   change) is force-unmounted and remounted.
4. After the run (success or failure) it unmounts **only if it did the mounting**.

The password is vaulted in the macOS Keychain (`VaultedConfigStore`) and stripped from
every config read path; the dashboard never echoes it back.

## Scheduling & status

- Interval: hourly / daily / weekly. A run is due when `lastRun.startedAt + interval`
  has passed; a 60s ticker (unref'd) checks. Timestamps are persisted in the
  `message_backup_runs` table, so restarts resume correctly.
- After a **failed** run the next automatic attempt still waits the full interval —
  use **Back up now** for an immediate retry.
- One backup at a time: an overlapping request returns `already_running`.
- A daemon crash mid-run marks that run `failed: "interrupted by restart"` on the next
  boot.
- Missing Full Disk Access fails fast with a hint in the run history.
- Live progress streams over the `message-backup-status` socket event (throttled
  during the attachment phase); history keeps the last 50 runs.

## API (adminOnly — trusted local dashboard only)

| Operation                        | REST                                          | Purpose                                  |
| -------------------------------- | --------------------------------------------- | ---------------------------------------- |
| `message-backup-run-now`         | `POST /api/v1/message-backup/run`             | Start a run (returns immediately)        |
| `message-backup-status`          | `GET /api/v1/message-backup/status`           | Running flag, next due time, recent runs |
| `message-backup-test-connection` | `POST /api/v1/message-backup/test-connection` | Mount + write-probe without backing up   |

## Restore notes

There is no in-app restore. The snapshot is a standard `chat.db` (usable by any tool
that reads Apple's schema, or for manual inspection with `sqlite3`); the JSON exports
are readable anywhere; attachments are plain files. To recover a single attachment or
conversation, browse the share directly.

Never overwrite Apple's live `~/Library/Messages/chat.db` with one of these snapshots. Work on a
copy with a read-only inspection tool, or use a separately reviewed Apple Messages recovery process.
Restoring this archive does not restore Gator's configuration or its Keychain data key.

## Troubleshooting

- **"Cannot open the Messages database — is Full Disk Access granted?"** — grant Full
  Disk Access to the app (System Settings → Privacy & Security), then retry.
- **"Could not connect to smb://…"** — the OS error text is included (wrong password,
  host unreachable). Use _Test connection_ to check credentials without a full run.
- **Backup seems to re-copy everything** — the destination's
  `attachments-manifest.json` was deleted/corrupted or the destination changed; this
  is by design and harmless (one slow run, then incremental again).
