import { lstat } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { isArchiveEntry } from './archivePaths.js'
import { checksum } from './checksum.js'
import { scanFiles } from './scanFiles.js'
import { rethrowStorageError } from './storage.js'

// Only groups with multiple paths need hashing to check for identical content.
export function groupFilesBySize(files) {
    return Map.groupBy(files, file => file.size)
}

// Keep the inventory order and only publish hashes from stable reads.
export async function hashCandidates({ files, failures = [] }, { check, signal }) {
    signal?.throwIfAborted()
    const sizes = groupFilesBySize(files)
    const result = { files: [], failures: [...failures] }
    for (const file of files) {
        signal?.throwIfAborted()
        if (sizes.get(file.size).length === 1) {
            result.files.push(file)
            continue
        }
        const source = file.origin === 'source' ? file.root : undefined
        await check(source)
        let sha256
        try {
            sha256 = await checksum(file.path, { expected: file, signal })
        } catch (error) {
            signal?.throwIfAborted()
            rethrowStorageError(error)
            if (file.origin !== 'source') throw error
            await check(source)
            result.failures.push({ source: file.path, status: 'failed', error: error.message })
            continue
        }
        await check(source)
        result.files.push({ ...file, sha256 })
    }
    signal?.throwIfAborted()
    return result
}

// Consume hashCandidates output in inventory order. An unhashed path stands alone.
export function groupByContent({ files, failures = [] }) {
    const groups = []
    const byContent = new Map()
    for (const file of files) {
        const { size, sha256 = null } = file
        if (!sha256) {
            groups.push({ size, sha256: null, members: [file] })
            continue
        }
        const key = size + ':' + sha256
        let group = byContent.get(key)
        if (!group) {
            group = { size, sha256, members: [] }
            byContent.set(key, group)
            groups.push(group)
        }
        group.members.push(file)
    }
    return { groups, failures }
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
