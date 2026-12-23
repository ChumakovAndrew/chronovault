import { open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

const usage = `Usage: chronovault -src /photos [-src /camera] [-sources paths.txt] -dest /archive [-dedup | --inspect] [-mount /mnt/backup]
       chronovault --verify -dest /archive
       chronovault --audit -dest /archive
       chronovault --organize -dest /archive
       chronovault --organize --dry-run -dest /archive`

export const help = `ChronoVault — organize files by date and verify copies with SHA-256.

${usage}

  -src DIR       Add a source directory (repeatable).
  -sources FILE  Read source directories, one per line, relative to FILE.
  -dest DIR      Set the archive directory.
  -dedup         Copy duplicates to duplicates/.
  -mount DIR     Require a mounted filesystem at DIR (repeatable).
  --inspect      Show filesystem and space information without copying or creating directories.
  --verify       Read all archived files and compare SHA-256 checksums with the journals.
  --audit        Verify files and review duplicates, capture dates and archive folders.
  --organize     Show the plan and apply only MOVE entries after confirmation with yes.
                 After moves, recheck the entire archive and report remaining work.
  --dry-run      Show planned paths without modifying the archive.
  --help         Show this help.
  --version      Print the version.

Verification and audit require only an existing archive and make no changes.
Verification exits with 0 on success, 1 for differences, or 2 for an incomplete check.
Audit also returns 1 for items to review. Missing dates alone are informational.
Organization exits with 0 for a clean plan, 1 for items to review, or 2 for an incomplete check or error.
Applying moves requires /usr/bin/python3 and Linux renameat2 with RENAME_NOREPLACE.

For import or inspection, provide at least one source using -src or -sources and a destination.
Original files stay in place. Confirm with yes to start copying.`

export async function getArgs(args) {
    if (args.includes('--organize', 2) || args.includes('--dry-run', 2)) {
        const index = args.indexOf('-dest', 2)
        const dest = args[index + 1]
        const dryRun = args.includes('--dry-run', 2)
        if (args.length !== (dryRun ? 6 : 5) || index < 0 || !dest?.trim() || dest.startsWith('-') ||
            !args.includes('--organize', 2)) throw new Error(usage)
        return { organize: true, dryRun, dest }
    }
    const mode = args.slice(2).find(arg => arg === '--verify' || arg === '--audit')
    if (mode) {
        const index = args[2] === mode ? 3 : 2
        const dest = args[index + 1]
        if (args.length !== 5 || args[index] !== '-dest' || !dest?.trim() || dest.startsWith('-')) throw new Error(usage)
        return mode === '--audit' ? { audit: true, dest } : { verify: true, dest }
    }
    const sources = []
    const mounts = []
    let dest
    let dedup = false
    let inspect = false
    for (let i = 2; i < args.length; i++) {
        const option = args[i]
        if (option === '--inspect' && !inspect) {
            inspect = true
            continue
        }
        if (option === '-dedup' && !dedup) {
            dedup = true
            continue
        }
        const value = args[++i]
        if (!value?.trim() || value.startsWith('-')) throw new Error(usage)
        if (option === '-dest' && !dest) dest = value
        else if (option === '-mount') mounts.push(value)
        else if (option === '-src') sources.push(value)
        else if (option === '-sources') {
            const list = await open(value)
            try {
                for await (const line of list.readLines()) {
                    if (line.trim()) sources.push(resolve(dirname(value), line.trim()))
                }
            } finally {
                await list.close()
            }
        } else throw new Error(usage)
    }
    if (!dest || !sources.length || (inspect && dedup)) throw new Error(usage)
    return { sources, dest, dedup, mounts, inspect }
}
