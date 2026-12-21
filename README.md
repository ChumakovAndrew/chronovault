# ChronoVault

![Linux](https://img.shields.io/badge/platform-Linux-334155)
![Node.js 22 or later](https://img.shields.io/badge/Node.js-22%2B-43853D)
![MIT license](https://img.shields.io/badge/license-MIT-2563eb)

ChronoVault is a Linux command-line tool for organizing personal photos,
videos and documents by **year and month**. It copies files from one or
more folders, verifies each copy with SHA-256 and leaves the originals in place.

[Quick start](#quick-start) · [Archive layout](#archive-layout) · [Storage checks](#storage-checks) · [Options](#options) · [Recovery](#recovery)

## Quick start

Install Node.js 22 or later, npm, Perl and `flock` (from util-linux).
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

## Archive layout

Suppose `Photos` contains a video, a photo and some undated notes.
`Camera` contains an identical copy of the photo and a second picture
named `vacation.jpg` with an embedded capture date of May 12, 2024.

```text
Archive/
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

- **Dates.** Each file gets its own date. Embedded metadata takes priority
  over the filename. Files without a recognized date go to `unknown/`.
- **Duplicates.** With `-dedup`, ChronoVault compares file size and SHA-256
  across the archive. Different names can identify identical content.
  The first copy stays in the main archive.
- **Repeat imports.** Verified matches are skipped. If a name is already
  taken by different content, ChronoVault adds a suffix such as `_1`.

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

Supply at least one source and one destination for an import or inspection.

| Option | Purpose |
| --- | --- |
| `-src DIR` | Scan a folder recursively, including hidden files. Repeat for additional folders. |
| `-sources FILE` | Read one source folder per line. Relative paths start at the list file's directory. |
| `-dest DIR` | Set the archive directory. |
| `-dedup` | Store additional copies under `duplicates/`. |
| `-mount DIR` | Require a mount point. Repeat for multiple drives. |
| `--inspect` | Report storage details and exit. Cannot be combined with `-dedup`. |
| `--help`, `--version` | Print usage or the installed version. |

## Recovery

Before each copy, ChronoVault checks available space. It writes a temporary
file, reads it back and verifies the size and SHA-256 before publishing the
final name with a hard link. Verification covers the copy at import time.
There is currently no command to recheck the entire archive later.

To interrupt an import, press **Ctrl+C** and wait for ChronoVault to exit
before disconnecting a drive. Keep `.archiver/`, `manifest.jsonl` and
`duplicates.jsonl` (when present) with the archive. Rerun the same command
to resume importing.

## Development

Run `npm test` from the repository root. The [B1 group date diagram (Ukrainian)](docs/group-date.md)
explains how identical files can share a date when only one filename
contains it. This logic is tested separately. The CLI still sorts each
file independently.

## License

[MIT](LICENSE) © 2024–2026 Andrew Chumakov
