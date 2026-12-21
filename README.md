# ChronoVault

![Linux](https://img.shields.io/badge/platform-Linux-334155)
![Node.js 22 or later](https://img.shields.io/badge/Node.js-22%2B-43853D)
![MIT license](https://img.shields.io/badge/license-MIT-2563eb)

ChronoVault copies files from one or more directories into a single archive,
groups them by year and month, and verifies each new copy with SHA-256.
Your originals stay in place.

Use it to bring together photos, videos, documents, and other files from
several drives. **Every regular file in the source tree is eligible, including
hidden files.** Start with a small folder you have reviewed.

[Quick start](#quick-start) · [Options](#options) · [Duplicates](#duplicates) · [Recovery](#recovery) · [Troubleshooting](#troubleshooting)

## Quick start

From the repository root on Linux, use Node.js 22 or newer, npm, Perl
(for the bundled ExifTool), and `flock` from util-linux. The destination
must support hard links, as ext4 does. Use FAT32 and exFAT only as sources.

```bash
npm ci
npm start -- --help
npm start -- -src "$HOME/Photos" -dest "$HOME/PhotoArchive"
```

Choose separate, non-overlapping directories. Review the listed sources,
destination, and available space. Enter `yes` to copy or `no` to cancel.
In an interactive terminal, the progress display shows the current file,
copy and verification progress, throughput, and elapsed time.

To install the command from this checkout without a registry release,
use a user-writable npm prefix. The examples below assume this installation.

```bash
npm install --global --prefix "$HOME/.local" .
export PATH="$HOME/.local/bin:$PATH"
chronovault --version
chronovault --help
```

Keep the checkout in place because npm can link to it. To run directly
from the checkout instead, replace `chronovault` with `npm start --`.

## Options

Supply at least one source and one destination. Quote paths containing spaces.

| Option | Purpose |
| --- | --- |
| `-src DIR` | Scan a directory recursively. Repeat for multiple sources. |
| `-sources FILE` | Read one path per line. Relative paths start at the list file's directory. Blank lines are ignored. |
| `-dest DIR` | Set the archive root. Specify once. |
| `-dedup` | Find exact matches across the main archive and copy duplicates separately. |
| `-mount DIR` | Require this exact mount point for a source or destination. Repeat for multiple drives. |
| `--help` | Show usage and exit. |
| `--version` | Print the package version and exit. |

Combine a list with individual directories. Repeated or nested source paths
are filtered so that each tree is scanned once.

```bash
chronovault -src "$HOME/Photos" -sources "$HOME/sources.txt" -dest "$HOME/PhotoArchive"
```

### External drives

Check the device identity and filesystem before confirming. A mounted path
alone cannot tell ChronoVault whether you connected the intended drive.

```bash
findmnt --mountpoint /mnt/backup
```

If the expected device appears, use its mount point with `-mount`.

```bash
chronovault -src "$HOME/Photos" -src "$HOME/Videos" \
  -dest /mnt/backup/Archive -mount /mnt/backup -dedup
```

ChronoVault also checks mount points under `/mnt`, `/media`, and `/run/media`
automatically. It checks free space before each new copy. The initial free
space figure does not guarantee that the whole collection will fit.

## Archive layout

```text
PhotoArchive/
├── 2024/
│   └── 05/
│       └── IMG_20240512_143522.jpg
├── unknown/
│   └── notes.txt
├── duplicates/
│   └── 2024/05/vacation.jpg
├── manifest.jsonl
├── duplicates.jsonl
└── .archiver/
```

The duplicate directory and report are specific to duplicate handling.
Keep the hidden `.archiver/` directory. It holds the archive identity,
lock, and recovery state.

### How dates are chosen

1. ChronoVault checks embedded dates in EXIF, XMP, QuickTime, PNG, PDF,
   and document metadata. It keeps the recorded calendar day without
   converting it to the computer's time zone. Optional `pdfinfo` and
   `unzip` tools provide fallback readers for PDF and Office documents.
2. If no valid date is available, it tries recognized filenames such as
   `IMG_20240512_143522.jpg`, `Screenshot from 2024-10-05 17-22-40.png`,
   `IMG-20240101-WA0001.jpg`, and legacy `2016-04-16_562949953423130.jpg`.
   Ten-digit Unix timestamps in supported media filenames use UTC.
3. Files without a recognized date go to `unknown/`. Filesystem timestamps
   and GPS data do not determine the destination.

A date may reflect an export or document template. Check `capture.source`
in the manifest if a file lands in an unexpected month. A new import does
not reorganize existing files in `unknown/`.

## Duplicates

By default, ChronoVault checks the original name and numbered variants
in the selected folder. It skips a matching size and SHA-256 digest.
If the name is taken by different content, it tries `photo_1.jpg`,
`photo_2.jpg`, and so on. Different names can hold identical content.

```bash
chronovault -src "$HOME/Photos" -src "$HOME/Camera" -dest "$HOME/PhotoArchive" -dedup
```

With `-dedup`, ChronoVault indexes the main archive by size and verifies
potential matches by SHA-256, even across different names and folders.
**Each duplicate from a separate source gets an independent physical copy
in `duplicates/`. Budget space for all copies.** Existing main copies stay
in place. Files with different embedded metadata can have different hashes.

Repeat the command with the same paths and both journals intact to skip
verified copies. Removing a source file leaves its archived copy intact.

## Verification and recovery

### Verification

ChronoVault writes a temporary copy while hashing the source, syncs it,
then reads it back to verify the size and SHA-256 digest. It checks for
source changes and creates the final name using a hard link to the verified
temporary copy. It removes the temporary name. The original remains independent.
Keep the temporary directory and final files on the same filesystem.

Embedded metadata travels with the file bytes. Sidecar files are handled
separately. ChronoVault attempts to preserve access and modification times.
Ownership, permissions, extended attributes, and creation time are not
replicated. Reading a source can update its access time.

Use trusted directories and avoid changing files during a run. Keep a second
backup on a separate device. Verification at copy time cannot protect against
future drive failure.

### Recovery

- Press **Ctrl+C** once and wait for the current operation and journal
  writes to finish before ejecting a drive. Only one writer can hold the
  archive lock at a time.
- After an interruption, reconnect the correct drives and rerun the same
  command. ChronoVault checks pending copies and fills in missing journal
  records. A conflicting target stops recovery without overwriting it.
- Inspect `.archiver/recovery/` for incomplete fragments and journal backups.
  Repairable journal damage triggers a backup before rewriting. Empty or
  unrecognized journals require manual inspection. Keep the original files
  and avoid editing `pending.json` or deleting the lock.
- To move an archive, stop all writers and copy the entire directory,
  including hidden files and both journals when present. Use the new
  destination path on the next run.

## Results and journals

`copied` counts verified new main copies, `skipped` counts existing matches,
and `failed` counts errors. Metadata `warnings` can overlap these counts.
With `-dedup`, the summary also reports `duplicates`, `uniqueBytes`, and
`duplicateBytes` for this run.

| Exit code | Meaning |
| --- | --- |
| 0 | Completed without failures or cancelled at confirmation. Warnings alone are allowed. |
| 1 | Partial or complete failure. |
| 130 / 143 | Interrupted by SIGINT / SIGTERM during processing. |

The append-only history in `manifest.jsonl` includes source paths and dates.
Review it for private information before sharing. To inspect recent records
and filter errors with optional `jq`, run these commands.

```bash
tail -n 10 "$HOME/PhotoArchive/manifest.jsonl"
jq 'select(.status == "failed" or .warning) | {source, error, warning}' "$HOME/PhotoArchive/manifest.jsonl"
```

The duplicate report links `originalSource` (when known), `originalTarget`,
`duplicateSource`, and `duplicateTarget`. Historical paths can become stale
after manual moves. Check both files before deleting anything.

```bash
jq -r 'select(.duplicateTarget) | [.originalTarget, .duplicateTarget] | @tsv' "$HOME/PhotoArchive/duplicates.jsonl"
```

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| A source is missing | Verify permissions and mounts. Available sources can still run. An unreadable list file stops the run. |
| Archive is locked | Wait for the other process to finish. Check that `flock` is installed. |
| Drive disconnected or changed | Stop, check the mount and device identity, then rerun. |
| `ENOSPC` | Free space for the remaining files and duplicate copies before retrying. |
| Hard link creation failed | Use a destination with hard-link support and check for nested mounts. |

## Development

Run from the checkout with the Linux prerequisites listed above.

```bash
npm ci
npm test
```

The tests cover CLI behavior, archive layout, metadata, copy verification,
duplicate detection, locking, recovery, storage checks, and progress output.

## License

[MIT](LICENSE) © 2024–2026 Andrew Chumakov
