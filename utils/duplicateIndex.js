import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { decodeRecord } from './archivePaths.js'
import { checksum } from './checksum.js'

const reserved = new Set(['.archiver', 'duplicates', 'duplicates.jsonl', 'manifest.jsonl'])
const temporary = /^\.[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\.part$/i

async function inspect(path) {
    try {
        return await lstat(path, { bigint: true })
    } catch (error) {
        if (error.code !== 'ENOENT') throw error
    }
}

function unchanged(a, b) {
    return b?.isFile() && a.dev === b.dev && a.ino === b.ino &&
        a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs
}

// Only use the manifest to prioritize candidates. Never open a path supplied by a record.
async function loadHints(root, files, archiveId) {
    const path = join(root, 'manifest.jsonl')
    if (!(await inspect(path))?.isFile()) return
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
        for await (const line of file.readLines()) {
            let row
            try {
                row = JSON.parse(line)
            } catch {
                continue // A partial record cannot establish a match.
            }
            if (row?.status !== 'copied' || typeof row.target !== 'string') continue
            const entry = files.get(decodeRecord(root, archiveId, row).target)
            if (entry && /^[a-f0-9]{64}$/.test(row.sha256)) {
                entry.hint = row.sha256
                entry.source = typeof row.source === 'string' ? row.source : null
            }
        }
    } finally {
        await file.close()
    }
}

function group(map, key) {
    if (!map.has(key)) map.set(key, new Set())
    return map.get(key)
}

// One index per sequential archive run. Keep the archive tree stable during the run.
export async function createDuplicateIndex(destination, archiveId) {
    const root = resolve(destination)
    const files = new Map()
    const sizes = new Map()
    const hashes = new Map()

    async function scan(folder) {
        for (const item of await readdir(folder, { withFileTypes: true })) {
            if (folder === root && reserved.has(item.name)) continue
            const target = join(folder, item.name)
            if (item.isDirectory()) await scan(target)
            else if (item.isFile() && !temporary.test(item.name)) {
                const stats = await inspect(target)
                if (stats?.isFile()) files.set(target, { target, size: stats.size })
            }
        }
    }

    if (!(await lstat(root)).isDirectory()) throw new Error('Expected archive directory')
    await scan(root)
    await loadHints(root, files, archiveId)
    for (const entry of files.values()) {
        group(sizes, entry.size).add(entry)
        if (entry.hint) group(hashes, entry.hint).add(entry)
    }
    files.clear()

    async function verify(entry, wanted, input) {
        const stats = await inspect(entry.target)
        if (stats?.isFile() && stats.dev === input.dev && stats.ino === input.ino) return null
        if (!entry.stats || !unchanged(entry.stats, stats)) {
            const hash = stats?.isFile() ? await checksum(entry.target) : null
            if (hash && !unchanged(stats, await inspect(entry.target))) {
                throw new Error('Archive file changed during hashing')
            }
            sizes.get(entry.size).delete(entry)
            hashes.get(entry.hash ?? entry.hint)?.delete(entry)
            if (!hash) return null
            if (hash !== entry.hint) entry.source = null
            Object.assign(entry, { stats, hash, size: stats.size })
            group(sizes, entry.size)
            group(hashes, hash).add(entry)
        }
        if (entry.hash !== wanted || entry.size !== input.size) return null
        return { target: entry.target, source: entry.source, sha256: wanted }
    }

    async function find(source, stats) {
        const pending = sizes.get(stats.size)
        if (!pending) return null
        const wanted = await checksum(source)
        if (!unchanged(stats, await inspect(source))) throw new Error('Source changed during hashing')
        // An older archive may already contain several identical main copies.
        const candidates = hashes.get(wanted) ?? []
        for (const entry of candidates) {
            if (entry.source !== source) continue
            const match = await verify(entry, wanted, stats)
            if (match) return match
        }
        for (const entry of candidates) {
            const match = await verify(entry, wanted, stats)
            if (match) return match
        }
        for (const entry of pending) {
            const match = await verify(entry, wanted, stats)
            if (match) return match
        }
        return null
    }

    // Register the result of copyFileSafe so subsequent sources can match it.
    async function add({ source, target, sha256 }) {
        const stats = await lstat(target, { bigint: true })
        if (!stats.isFile()) throw new Error('Expected a regular archive file')
        const entry = { target, size: stats.size, source, hint: sha256 }
        group(sizes, stats.size).add(entry)
        group(hashes, sha256).add(entry)
    }

    return { find, add }
}
