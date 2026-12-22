import { lstat } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { isArchiveEntry } from './archivePaths.js'
import { scanFiles } from './scanFiles.js'
import { rethrowStorageError } from './storage.js'

// Only groups with multiple paths need hashing to check for identical content.
export function groupFilesBySize(files) {
    return Map.groupBy(files, file => file.size)
}

// Use resolved, non-overlapping roots from resolveArchivePaths. Never create the archive.
export async function collectInventory({ sources, dest, failures = [] }, { check, signal }) {
    const files = []
    const errors = [...failures]
    const duplicates = join(dest, 'duplicates') + sep

    async function collect(root, archive) {
        const verify = () => check(archive ? undefined : root)
        function report(path, error) {
            // An incomplete archive could hide existing copies.
            if (archive) throw error
            errors.push({ source: path, status: 'failed', error: error.message })
        }
        await scanFiles(root, {
            signal,
            check: verify,
            include: archive ? (folder, entry) => isArchiveEntry(entry, folder === root, true) : undefined,
            onDirectoryError: report,
            async onFile(path) {
                try {
                    const stats = await lstat(path, { bigint: true })
                    if (!stats.isFile()) throw new Error('Expected a regular file')
                    const { dev, ino, size, mtimeNs, ctimeNs } = stats
                    const origin = archive ? (path.startsWith(duplicates) ? 'duplicate' : 'archive') : 'source'
                    files.push({ path, root, origin, dev, ino, size, mtimeNs, ctimeNs })
                } catch (error) {
                    rethrowStorageError(error)
                    await verify()
                    report(path, error)
                }
            }
        })
        signal?.throwIfAborted()
        await verify()
    }

    for (const source of sources) await collect(source, false)
    signal?.throwIfAborted()
    await check()
    try {
        await lstat(dest)
    } catch (error) {
        if (error.code !== 'ENOENT') throw error
        signal?.throwIfAborted()
        return { files, failures: errors }
    }
    await collect(dest, true)
    signal?.throwIfAborted()
    return { files, failures: errors }
}
