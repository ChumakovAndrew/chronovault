# ChronoVault

![Linux](https://img.shields.io/badge/platform-Linux-334155)
![Node.js 22 or later](https://img.shields.io/badge/Node.js-22%2B-43853D)
![MIT license](https://img.shields.io/badge/license-MIT-2563eb)

ChronoVault is a Linux command-line tool for building a local file archive.
It copies photos, videos and documents into **year/month folders**, verifies
each copy with **SHA-256** and leaves the originals in place. Import journals
let you trace a file back to its source, find duplicates and investigate failures.

Use `--verify` to check the archive years later, `--audit` to investigate
dates and duplicates, and `--organize` to relocate files after review.

[Quick start](#quick-start) · [Options](#options) · [Exit codes](#exit-codes) · [Archive layout](#archive-layout) · [Import journals](#import-journals) · [Storage checks](#storage-checks) · [Recovery](#recovery) · [Tech stack](#tech-stack)

## Quick start

Install Node.js 22 or later, npm, Perl and `flock` (from util-linux).
Applying archive moves also requires `/usr/bin/python3` with `ctypes`
and Linux support for `renameat2` with `RENAME_NOREPLACE`.
Run the following commands from the repository root.

```bash
npm ci
npm install --global --prefix "$HOME/.local" .
export PATH="$HOME/.local/bin:$PATH"
chronovault --help
```

Keep the checkout in place because npm may link to it. You can also run
`node main.js` directly after `npm ci`.

### 1. Check the destination

This example assumes your backup drive is mounted at `/mnt/backup`.
Choose a destination **outside all source folders** on a filesystem that
supports hard links, such as ext4.

```bash
findmnt --mountpoint /mnt/backup
chronovault --inspect -src "$HOME/Photos" -dest /mnt/backup/Archive -mount /mnt/backup
```

Check that `findmnt` shows the drive you intended to use. The `-mount`
option requires a mount at that path but cannot identify a particular drive.
Inspection reads storage information without scanning files, creating the
archive or writing journals.

### 2. Import the files

```bash
chronovault -src "$HOME/Photos" -dest /mnt/backup/Archive -mount /mnt/backup
```

Review the paths and storage warnings. Type `yes` to start. ChronoVault
rechecks the destination mount before creating the archive.

### 3. Add another collection

Repeat `-src` for each folder. Add `-dedup` to keep extra copies of identical
files under `duplicates/`. **Each duplicate still uses disk space.**

```bash
chronovault -src "$HOME/Photos" -src "$HOME/Camera" -dest /mnt/backup/Archive -mount /mnt/backup -dedup
```

### 4. Check an existing archive

Choose the check that fits your goal. Each command below reads the entire
archive. You can disconnect the original source drives before running it.

```bash
# Check file integrity against recorded checksums.
chronovault --verify -dest /mnt/backup/Archive

# Also review duplicates, dates and folder placement.
chronovault --audit -dest /mnt/backup/Archive

# Preview proposed moves without writing anything.
chronovault --organize --dry-run -dest /mnt/backup/Archive
```

To apply changes, read the [confirmation and recovery rules](#--organize)
and run `chronovault --organize -dest /mnt/backup/Archive`.

## Archive layout

Suppose `Photos` contains a video, a photo and some undated notes.
`Camera` contains an identical copy of the photo and a second picture
named `vacation.jpg` with an embedded capture date of May 12, 2024.

```text
Archive/
├── .archiver/
├── manifest.jsonl
├── duplicates.jsonl
├── 2023/12/
│   └── VID_20231231_235959.mp4
├── 2024/05/
│   ├── IMG_20240512_143522.jpg
│   └── vacation.jpg
├── duplicates/2024/05/
│   └── IMG_20240512_143522.jpg
└── unknown/
    └── notes.txt
```

- **Dates.** During import each file gets its own date. Embedded metadata takes priority
  over the filename. Files without a recognized date go to `unknown/`.
- **Duplicates.** With `-dedup`, ChronoVault compares file size and SHA-256
  across the archive. Different names can identify identical content.
  The first copy stays in the main archive.
- **Repeat imports.** Verified matches are skipped. If a name is already
  taken by different content, ChronoVault adds a suffix such as `_1`.

## Import journals

ChronoVault writes JSON Lines files in the archive root. The first line
identifies the format. Each following line is a separate JSON record.

| File | What it records |
| --- | --- |
| `manifest.jsonl` | Import outcomes (`copied`, `duplicate`, `skipped`, `failed`), source paths, archive targets, checksums and errors when available. |
| `duplicates.jsonl` | With `-dedup`, links each duplicate to the main copy by source and target paths, size, SHA-256 and detection time. |

Reorganization appends `moved` events to the manifest and, when the
relationship is affected, the duplicate journal. Each event identifies the
operation, previous and new paths, size and SHA-256. Keep the full history
together. Older journal formats are unsupported.

New records store target paths relative to the archive root. Source paths
can reveal personal information, so review the journals before sharing them.

To list failed imports across all runs, use [jq](https://jqlang.org/) (optional).

```bash
jq -r 'select(.status == "failed") | [.source, .error] | @tsv' /mnt/backup/Archive/manifest.jsonl
```

## Storage checks

Every import checks storage before asking for confirmation. Use `--inspect`
to see the full report. A destination that does not exist yet is measured
at its nearest existing parent.

| Report field | What to check |
| --- | --- |
| `Mount mode` | A read-only destination blocks import. A writable mount still requires account permissions. |
| `Hard links` | Known incompatible destinations block import. Unknown support triggers a warning. FAT32 and exFAT can serve as sources. |
| `Available` | Space available to ordinary users. Inspection does not calculate the size of your collection. |
| `Backing disk` | Two partitions with different device IDs may share one physical drive. A failure could destroy both copies. |
| `Storage plan` | Suggested move strategy and concurrency limits based on disks, CPU and memory. Imports currently copy one file at a time. |

If the backing disk is unknown, check the physical drives yourself.
Keep an independent backup of the archive.

## Options

Use the exact spelling below. The five path and import options use one
leading dash. Modes and informational flags use two. Separate each option
from its value with a space. Quote paths containing spaces. For a relative
path beginning with a dash, use a prefix such as `./-photos`.

| Task | Required arguments | Optional arguments | Writes to the archive |
| --- | --- | --- | --- |
| Import | `-src DIR` or `-sources FILE`, plus `-dest DIR` | More sources, `-mount DIR`, `-dedup` | After confirmation |
| Inspect storage | `--inspect`, at least one source, `-dest DIR` | More sources, `-mount DIR` | No |
| Verify content | `--verify -dest DIR` | None | No |
| Audit content and layout | `--audit -dest DIR` | None | No |
| Preview a new layout | `--organize --dry-run -dest DIR` | None | No |
| Apply a new layout | `--organize -dest DIR` | None | After confirmation |
| Show help or version | `--help` or `--version` alone | None | No |

### `-src DIR`

Add a readable source directory. Repeat for multiple collections or combine
with `-sources`. Relative paths start in the current working directory.
Imports scan regular files recursively, including hidden files, and skip
symbolic links. A source root must itself be a directory. Repeated roots
and roots already covered by a parent are scanned once.

```bash
chronovault -src "$HOME/Family Photos" -src "$HOME/Videos" -dest /mnt/backup/Archive
```

If one source is unavailable, an import can proceed with the remaining
sources and record the failure. Inspection reports the failure and stops.
At least one accessible source is required for import.

### `-sources FILE`

Read one source directory per line from a text file. You can supply multiple
lists. Blank lines are ignored and surrounding whitespace is trimmed.
Relative paths start in **the directory containing the list**. Use literal
paths without shell quotes, comments, wildcards, `~` or environment variables.

For example, save these lines in `/home/andrew/lists/photos.txt`.

```text
../Family Photos
../Videos
/media/andrew/CAMERA/DCIM
```

The first entry resolves to `/home/andrew/Family Photos`. Keep the list
outside the source folders to avoid importing the list itself.

```bash
chronovault -sources /home/andrew/lists/photos.txt -dest /mnt/backup/Archive
```

### `-dest DIR`

Specify exactly one archive root. During import, ChronoVault can create
missing directories after confirmation. The destination cannot be a
symbolic link, a source directory, a parent of a source or inside a source.
Inspection can report on a destination that does not exist yet.

For archive maintenance, point to the **existing root containing
`manifest.jsonl`**, such as `/mnt/backup/Archive`. A year folder or the
`duplicates/` subtree alone lacks the full history. These commands work
without the original sources.

```bash
chronovault --verify -dest /mnt/backup/Archive
```

### `-dedup`

Enable duplicate detection during import. ChronoVault checks size and
SHA-256 against the archive, including files imported earlier in the run.
An additional copy goes under `duplicates/YYYY/MM/` or `duplicates/unknown/`.
The duplicate journal records its relationship to the main copy.

```bash
chronovault -src "$HOME/Photos" -src "$HOME/Camera" -dest /mnt/backup/Archive -dedup
```

**Budget space for every new copy.** This option preserves separate files.
It neither deletes originals nor replaces duplicates with hard links.
Without it, imports use the main date folders and still check for matching
files at candidate destinations. Existing files stay in their current folders.
Use `--organize` to review their dates later.

### `-mount DIR`

Require an exact mount point for a source or destination during import or
inspection. Use the mounted directory itself, such as `/mnt/backup`, even
when the archive is several folders below it. Repeat for separate drives.
The root mount `/` and unrelated paths are rejected.

```bash
chronovault --inspect -src /mnt/camera/DCIM -dest /mnt/backup/Archive \
  -mount /mnt/camera -mount /mnt/backup
```

This protects against writing to an empty directory on the system disk
when an external drive is disconnected. ChronoVault also checks for mounts
under `/mnt`, `/media` and `/run/media` automatically. An explicit requirement
pins the exact mount location. It does **not** check the drive's UUID.
For local folders on the system disk, omit `-mount`.

### `--inspect`

Check storage before an import. The report includes filesystem type, mount
mode, available space, hard-link support and shared physical disks where
detectable. See [Storage checks](#storage-checks) for interpretation.

```bash
chronovault --inspect -src "$HOME/Photos" -dest /mnt/backup/Archive
```

Inspection reads storage information only. It does not enumerate the
collection, hash files, predict individual paths or reserve disk space.
The suggested transfer strategy and task limits are advisory. Omit `-dedup`
and `--dry-run` in this mode.

### `--verify`

Read the journals and calculate SHA-256 for every accessible archive file,
including duplicates. Run this after moving an archive to another disk or
as a periodic integrity check. A full pass can take hours on a large drive.

```bash
chronovault --verify -dest /mnt/backup/Archive
```

| Result | Meaning |
| --- | --- |
| Verified | The size and SHA-256 match the recorded values. |
| Modified | The size or SHA-256 differs from the recorded value. |
| Missing | A recorded path could not be found. |
| Unregistered | A file exists without a corresponding trusted history entry in an otherwise valid journal. |
| Unverified | The file was hashed, but the journal state or an unfinished operation prevents a reliable comparison. |
| Unreadable | A file or directory could not be checked safely, for example due to permissions or a symbolic link. |

Review journal warnings before interpreting the counts. A missing
`duplicates.jsonl` can be normal for an archive created without `-dedup`.
A missing or invalid main manifest prevents a complete check. Verification
does not repair files or establish their original contents without a trusted
reference.

### `--audit`

Run the integrity check and analyze identical content, capture dates and
folder placement in the same pass. Use this to understand **why** files
might need attention before planning any changes.

```bash
chronovault --audit -dest /mnt/backup/Archive
```

The report highlights hard links, missing or multiple main copies, metadata
warnings, nonstandard folders and date disagreements. Embedded dates take
priority over names. If the highest-priority dates disagree, the group has
a conflict. A group with no date is counted for information and does not
by itself cause a warning exit code.

### `--organize --dry-run`

Add `--dry-run` to `--organize` to preview the current archive layout plan.
This flag is only available for reorganization. It cannot preview an import
or run on its own.

```bash
chronovault --organize --dry-run -dest /mnt/backup/Archive
```

| Action | What happens when you later confirm a plan |
| --- | --- |
| `MOVE` | Relocate the file to the displayed target. An occupied or reserved name may require a suffix. |
| `SKIP` | Leave the file alone because it is already in place or the date is unknown. |
| `REVIEW` | Leave the group unchanged. Check the reported reason, such as conflicting dates, shared inodes or a mount boundary. |

For example, the date in a duplicate's name can place an undated main
copy in the correct month. Both files keep their contents and metadata.

```text
Before                             After
unknown/family.jpg              →  2022/09/family.jpg
duplicates/2022/09/20220904.jpg →  duplicates/2022/09/20220904.jpg
```

The preview never prompts, moves files or saves a plan for later execution.

### `--organize`

Generate a fresh plan and display it before moving files. Review the paths
again even if you just ran a preview. Applying moves requires Linux
`renameat2` with `RENAME_NOREPLACE` and `/usr/bin/python3` with `ctypes`.

```bash
chronovault --organize -dest /mnt/backup/Archive
```

1. Check the proposed changes. An incomplete check blocks new moves.
   If there are no moves, the command exits without asking for confirmation.
2. Type `yes` to apply the displayed `MOVE` entries. The answer is
   case-insensitive. Other answers, including `y`, or closing input cancel
   the operation. Groups marked `REVIEW` can coexist with safe moves.
3. ChronoVault locks the archive, rechecks the plan and moves files one at
   a time on the same mount. Each rename is atomic and refuses to overwrite
   an existing target. The entire batch has no automatic rollback.
4. After successful moves, ChronoVault reads the entire archive again under
   the lock, verifies SHA-256 and journals, and checks folder placement.
   Remaining moves are reported for a future run. No second batch starts.

Avoid editing the archive during this process. The lock coordinates
ChronoVault writers. Other applications can still change files.
See [Recovery](#recovery) if a previous move was interrupted.

### `--help`

Print accepted command forms, option descriptions and exit codes. Run alone.

```bash
chronovault --help
```

### `--version`

Print the version of the running ChronoVault installation. Run alone.
Include this value when reporting a problem.

```bash
chronovault --version
```

## Exit codes

| Command | `0` | `1` | `2` |
| --- | --- | --- | --- |
| Import | No reported failures, or confirmation declined | Failed sources, failed files or command error | — |
| `--inspect` | Report generated | Invalid arguments or inspection failed | — |
| `--verify` | All checks passed | Differences found | Check incomplete or command error |
| `--audit` | No findings | Differences or items to review | Audit incomplete or command error |
| `--organize --dry-run` | No review items or differences, even if moves are proposed | Differences or review items | Incomplete check or error |
| `--organize` | Clean plan or clean final check | Differences, review items or remaining moves after applying | Incomplete check, recovery requiring a fresh plan or error |

Declining a reorganization keeps the preview's exit code. A zero exit code
alone cannot tell you whether files moved. Look for `Moves completed` and
the final check. An interrupted run can exit with `130` (Ctrl+C) or
`143` (SIGTERM).

## Recovery

Before each copy, ChronoVault checks available space. It writes a temporary
file, reads it back and verifies the size and SHA-256 before publishing the
final name with a hard link. Run `--verify` to check all archived copies again later.

To interrupt an import, press **Ctrl+C** and wait for ChronoVault to exit
before disconnecting a drive. Keep `.archiver/`, `manifest.jsonl` and
`duplicates.jsonl` (when present) with the archive. Rerun the same command
to resume importing. On startup, ChronoVault checks any pending operation
before scanning sources. If a verified temporary copy survived the interruption,
it can finish creating the final name and add missing journal entries.

If `--organize` reports an interrupted move, check the previous and target
paths. Confirm with `yes` to reconcile **only that operation**. The command
exits with code `2` so you can rerun it for a fresh plan. If the state is
ambiguous, preserve both paths and `.archiver/temporary/pending.json` for
investigation. A pending import must be resumed through import.
Read-only checks leave pending operations untouched.

## Tech stack

| Component | Implementation |
| --- | --- |
| CLI and runtime | JavaScript ES modules on Node.js 22+ for Linux. |
| Metadata | ExifTool via [exiftool-vendored](https://www.npmjs.com/package/exiftool-vendored), the only direct npm dependency. ExifTool requires Perl on Linux. |
| File integrity | Node.js `fs/promises` and `crypto` process files in 1 MiB chunks and compare SHA-256 hashes of the source and copy. |
| Archive safety | Linux `flock` coordinates imports and reorganization within the same archive. Hard links give verified copies their final names without overwriting existing files. |
| Persistence | Local JSONL journals and recovery state in `.archiver/`. No database server is required. |

## Development

Run `npm ci` and `npm test` from the repository root. The suite uses the
built-in Node.js test runner. [GitHub Actions](.github/workflows/ci.yml)
runs it on Ubuntu with Node.js 22, 24 and 26.

The [group date diagram (Ukrainian)](docs/group-date.md)
explains how identical files can share a date when only one filename
contains it. Import sorts each file independently. Audit and reorganization
evaluate dates across the group.

## License

[MIT](LICENSE) © 2024–2026 Andrew Chumakov
