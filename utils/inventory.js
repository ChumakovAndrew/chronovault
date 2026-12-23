import { lstat } from 'node:fs/promises'
import { extname, join, sep } from 'node:path'
import { collectCaptureDates } from '../helpers/resolveCaptureDate.js'
import { analyzeGroupDate } from '../helpers/resolveGroupDate.js'
import { isArchiveEntry } from './archivePaths.js'
import { checksum, unchanged } from './checksum.js'
import { readMetadata } from './readMetadata.js'
import { scanFiles } from './scanFiles.js'
import { rethrowStorageError } from './storage.js'

// Only groups with multiple paths need hashing to check for identical content.
export function groupFilesBySize(files) {
    return Map.groupBy(files, file => file.size)
}

// Storage failures and incomplete archives invalidate the whole analysis.
async function readInventoryFile(file, { check, signal }, failures, read) {
    const source = file.origin === 'source' ? file.root : undefined
    signal?.throwIfAborted()
    await check(source)
    signal?.throwIfAborted()
    let value
    try {
        value = await read()
    } catch (error) {
        signal?.throwIfAborted()
        rethrowStorageError(error)
        if (file.origin !== 'source') throw error
        failures.push({ source: file.path, status: 'failed', error: error.message })
    }
    await check(source)
    signal?.throwIfAborted()
    return value
}

// Keep the inventory order and only publish hashes from stable reads.
export async function hashCandidates({ files, failures = [] }, options) {
    const { signal } = options
    signal?.throwIfAborted()
    const sizes = groupFilesBySize(files)
    const result = { files: [], failures: [...failures] }
    for (const file of files) {
        signal?.throwIfAborted()
        if (sizes.get(file.size).length === 1) {
            result.files.push(file)
            continue
        }
        const sha256 = await readInventoryFile(file, options, result.failures,
            () => checksum(file.path, { expected: file, signal }))
        if (sha256) result.files.push({ ...file, sha256 })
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

async function readMemberDates(file, cache) {
    const { path } = file
    if (!unchanged(file, await lstat(path, { bigint: true }))) {
        throw new Error('File changed before reading metadata')
    }
    // Document metadata readers depend on the extension. Filenames always contribute separately.
    const extension = extname(path).toLowerCase()
    let tags = cache?.get(extension)
    if (!tags) {
        try {
            tags = (await readMetadata(path)).tags
        } catch (error) {
            rethrowStorageError(error)
            tags = { 'ExifTool:Warning': error.message }
        }
        if (!unchanged(file, await lstat(path, { bigint: true }))) {
            throw new Error('File changed while reading metadata')
        }
        if (!tags['ExifTool:Warning']) cache?.set(extension, tags)
    }
    const dates = collectCaptureDates(tags, path)
    return { ...file, dates, warning: tags['ExifTool:Warning'] }
}

// Read-only analysis. The caller owns the metadata reader for the entire batch.
export async function analyzeInventory(roots, options) {
    const inventory = await collectInventory(roots, options)
    return analyzeHashedInventory(await hashCandidates(inventory, options), options)
}

// Audits already have a SHA-256 for every readable file. Only read metadata here.
export async function analyzeHashedInventory(inventory, options) {
    const { groups, failures } = groupByContent(inventory)
    const analyzed = []
    for (const group of groups) {
        const cache = group.members.length > 1 ? new Map() : null
        const members = []
        for (const file of group.members) {
            const member = await readInventoryFile(file, options, failures, () => readMemberDates(file, cache))
            if (member) members.push(member)
        }
        if (members.length) analyzed.push({ ...group, members, capture: analyzeGroupDate(members) })
    }
    return { groups: analyzed, failures }
}

export function createInventoryEntry(root, archive) {
    const duplicates = archive && join(root, 'duplicates') + sep
    return (path, stats) => {
        if (!stats.isFile()) throw new Error('Expected a regular file')
        const { dev, ino, size, mtimeNs, ctimeNs } = stats
        const origin = !archive ? 'source' : path.startsWith(duplicates) ? 'duplicate' : 'archive'
        return { path, root, origin, dev, ino, size, mtimeNs, ctimeNs }
    }
}

// Use resolved, non-overlapping roots from resolveArchivePaths. Never create the archive.
export async function collectInventory({ sources, dest, failures = [] }, { check, signal }) {
    const files = []
    const errors = [...failures]

    async function collect(root, archive) {
        const entryFor = createInventoryEntry(root, archive)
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
                    files.push(entryFor(path, stats))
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
