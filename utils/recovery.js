import { randomUUID } from 'node:crypto'
import { link, lstat, readFile, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { decodeRecord, encodeRecord } from './archivePaths.js'
import { checksum } from './checksum.js'
import { directory, syncDirectory, writeNew } from './durableFiles.js'

const partName = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.part$/

async function inspect(path) {
    try {
        return await lstat(path)
    } catch (error) {
        if (error.code !== 'ENOENT') throw error
    }
}

// Read an existing intent without creating directories or processing temporary files.
export async function readPendingOperation(root, archiveId) {
    const folder = join(root, '.archiver', 'temporary')
    if (await realpath(folder) !== folder) throw new Error('Unsafe recovery path')
    const path = join(folder, 'pending.json')
    const stats = await inspect(path)
    if (stats) {
        if (!stats.isFile() || stats.nlink !== 1) throw new Error('Unsafe pending.json')
        const raw = JSON.parse(await readFile(path, 'utf8'))
        if (raw.status !== 'moved' && (raw.archiveId !== archiveId || !partName.test(raw.operationId + '.part') ||
            !['duplicate', 'copied'].includes(raw.status) || !/^[0-9a-f]{64}$/.test(raw.sha256) ||
            (raw.status === 'duplicate' && typeof raw.originalTarget !== 'string') ||
            typeof raw.source !== 'string' || !Number.isSafeInteger(raw.bytes) || raw.bytes < 0 ||
            !/^(?:duplicates\/)?(?:unknown|\d{4}\/\d{2})\/[^/]+$/.test(raw.target) ||
            (raw.status === 'duplicate') !== raw.target.startsWith('duplicates/'))) {
            throw new Error('Invalid pending.json')
        }
        return decodeRecord(root, archiveId, raw)
    }
    return null
}

// Only one file is in flight. Retain its verified metadata until both logs are durable.
export async function recoveryState(root, archiveId) {
    const folder = await directory(join(root, '.archiver', 'temporary'))
    const path = join(folder, 'pending.json')
    let pending = await readPendingOperation(root, archiveId)

    // Ignore user files and temporary names from older versions outside this private folder.
    for (const item of await readdir(folder, { withFileTypes: true })) {
        if (!item.isFile() || !partName.test(item.name)) continue
        if (pending && item.name === pending.operationId + '.part') continue
        const recovery = await directory(join(root, '.archiver', 'recovery'))
        const saved = join(recovery, randomUUID() + '.part')
        await rename(join(folder, item.name), saved)
        await syncDirectory(recovery)
        await syncDirectory(folder)
        console.warn('Saved incomplete copy: ' + saved)
    }

    async function prepare(record) {
        if (pending) throw new Error('Another archive operation is pending')
        const temp = join(folder, randomUUID() + '.part')
        const line = encodeRecord(root, archiveId, record)
        await writeNew(temp, line)
        await rename(temp, path)
        pending = { ...record, archiveId }
        await syncDirectory(folder)
    }

    async function finish() {
        await unlink(path)
        pending = null
        await syncDirectory(folder)
    }

    async function published() {
        if (pending.status === 'moved') throw new Error('Relocation requires separate recovery')
        const parent = dirname(pending.target)
        if (await realpath(parent) !== parent) throw new Error('Unsafe recovery path')
        const temporary = join(folder, pending.operationId + '.part')
        const part = await inspect(temporary)
        const target = await inspect(pending.target)
        if (part && target && (part.dev !== target.dev || part.ino !== target.ino)) {
            throw new Error('Recovery path already exists: ' + pending.target)
        }
        const stats = target ?? part
        if (!stats) return false
        const candidate = target ? pending.target : temporary
        if (!stats.isFile() || stats.size !== pending.bytes || await checksum(candidate) !== pending.sha256) {
            throw new Error('Could not verify incomplete copy: ' + candidate)
        }
        if (!target) {
            if (part.nlink !== 1) throw new Error('Unsafe temporary copy')
            await link(temporary, pending.target)
        }
        await syncDirectory(parent)
        if (part) {
            await unlink(temporary)
            await syncDirectory(folder)
        }
        return true
    }

    return { folder, prepare, finish, published, get pending() { return pending } }
}
