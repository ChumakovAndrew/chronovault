import { open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

const usage = 'Usage: chronovault -src /photos [-src /camera] [-sources paths.txt] -dest /archive [-dedup | --inspect] [-mount /mnt/backup]'

export const help = `ChronoVault — organize files by date and verify copies with SHA-256.

${usage}

  -src DIR       Add a source directory (repeatable).
  -sources FILE  Read source directories, one per line, relative to FILE.
  -dest DIR      Set the archive directory.
  -dedup         Copy duplicates to duplicates/.
  -mount DIR     Require a mounted filesystem at DIR (repeatable).
  --inspect      Show filesystem and space information without copying or creating directories.
  --help         Show this help.
  --version      Print the version.

Provide at least one source using -src or -sources and a destination.
Original files stay in place. Confirm with yes to start copying.`

export async function getArgs(args) {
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
