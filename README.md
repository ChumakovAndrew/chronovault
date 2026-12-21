# ChronoVault

![Linux](https://img.shields.io/badge/platform-Linux-334155)
![Node.js 22 or later](https://img.shields.io/badge/Node.js-22%2B-43853D)
![MIT license](https://img.shields.io/badge/license-MIT-2563eb)

ChronoVault copies photos, videos, documents, and other files from multiple
folders or drives into one archive organized by **year and month**.
It verifies each copy with SHA-256 and leaves the originals in place.

## How it works

Suppose you have two identical copies of a phone photo, a video, a camera
photo named `vacation.jpg` taken in May 2024, and an undated text file.

**Before**

```text
Phone/
├── IMG_20240512_143522.jpg
└── VID_20231231_235959.mp4
Camera/
├── vacation.jpg
└── IMG_20240512_143522.jpg
Downloads/
└── notes.txt
```

**Run** from the directory containing those three folders after [installation](#installation).

```bash
chronovault -src Phone -src Camera -src Downloads -dest Archive -dedup
```

Review the paths and type `yes` to start copying.

**After** (archived files only)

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

## Features

- **Storage inspection.** Use [`--inspect`](#check-storage-before-copying)
  to check mount points and available space before an import.
- **Date sorting.** ChronoVault reads embedded dates first, so `vacation.jpg`
  lands in May even without a date in its name. It then tries filenames like
  `VID_20231231_235959.mp4`. Files without a recognized date go to `unknown/`.
- **Duplicate detection.** With `-dedup`, matching size and SHA-256 identify
  identical files across the archive, even under different names. Each extra
  copy takes up space in `duplicates/`.
- **Repeat imports.** Run the same command again to add new files. ChronoVault
  skips verified matches and adds a suffix such as `_1` to resolve name conflicts.

## Installation

On Linux, install Node.js 22+, npm, Perl, and `flock` from util-linux.
From the repository root, run these commands.

```bash
npm ci
npm install --global --prefix "$HOME/.local" .
export PATH="$HOME/.local/bin:$PATH"
chronovault --help
```

Keep the checkout in place because npm may link to it. To run directly
after `npm ci`, use `npm start --` in place of `chronovault`.

## Usage

### Check storage before copying

For an external drive, first confirm that the expected device is mounted
at `/mnt/backup`. Then inspect the source and destination filesystems.

```bash
findmnt --mountpoint /mnt/backup
chronovault --inspect -src "$HOME/Photos" -dest /mnt/backup/Archive -mount /mnt/backup
```

Inspection reads filesystem information without scanning folder contents,
creating directories, or changing archive journals. If the archive folder
doesn't exist yet, `Measured at` shows the nearest existing parent.

Example destination report:

```text
Destination: /mnt/backup/Archive
  Measured at: /mnt/backup
  Mount point: /mnt/backup
  Filesystem: ext4
  Device ID: 8:17
  Mount mode: read-write
  Total: 1.8 TiB
  Used: 620.0 GiB
  Available: 1.1 TiB
```

`Device ID` is the Linux filesystem device number (`major:minor`).
Different IDs can belong to partitions on the same physical drive.
A `read-write` mount still requires write permission for your account.
`Available` shows space available to ordinary users and excludes reserved
blocks. Inspection does not estimate the size of the import.

### Copy files

Run the command without `--inspect`, review the paths, and type `yes` to start.

```bash
chronovault -src "$HOME/Photos" -dest /mnt/backup/Archive -mount /mnt/backup
```

### Options

| Option | Purpose |
| --- | --- |
| `-src DIR` | Scan a folder recursively, including hidden files. Repeat for more folders. |
| `-sources FILE` | Read one source per line. Relative paths start at the list file's directory. |
| `-dest DIR` | Set the required archive folder outside all source trees. |
| `-dedup` | Keep exact duplicates separately. |
| `-mount DIR` | Require a specific mount point. Repeat for multiple drives. |
| `--inspect` | Report filesystem details and space usage, then exit. Cannot be combined with `-dedup`. |
| `--help`, `--version` | Show usage or print the version. |

## Data safety

- Use a destination that supports hard links, such as ext4. FAT32 and exFAT
  work as sources only.
- ChronoVault checks free space before each copy, then reads the copy back
  to verify its size and SHA-256 before giving it its final name.
- To stop, press **Ctrl+C** and wait before disconnecting a drive. After
  an interruption, rerun the same command. Keep `.archiver/`, `manifest.jsonl`,
  and `duplicates.jsonl` (if present) with the archive for recovery and tracking.
- Keep a separate backup in case the archive drive fails.

## License

[MIT](LICENSE) © 2024–2026 Andrew Chumakov
