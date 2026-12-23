import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { directory, syncDirectory, writeNew } from './durableFiles.js'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const targetFields = ['target', 'originalTarget', 'duplicateTarget']

const reserved = new Set(['.archiver', 'duplicates.jsonl', 'manifest.jsonl'])
const temporary = /^\.[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\.part$/i

export function targetName({ base, name, ext }, suffix) {
    return suffix ? name + '_' + suffix + ext : base
}

export function isArchiveEntry(entry, atRoot, includeDuplicates = false) {
    if (atRoot && reserved.has(entry.name)) return false
    if (atRoot && entry.name === 'duplicates') return includeDuplicates && entry.isDirectory()
    return !entry.isFile() || !temporary.test(entry.name)
}

// If a transfer omitted hidden files, do not assign a new ID to existing records.
async function journalIdentity(root, signal) {
    let id
    for (const name of ['manifest.jsonl', 'duplicates.jsonl']) {
        const path = join(root, name)
        let file
        try {
            if (!(await lstat(path)).isFile()) continue
            file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
        } catch (error) {
            if (error.code === 'ENOENT') continue
            throw error
        }
        try {
            for await (const line of file.readLines()) {
                signal?.throwIfAborted()
                let row
                try {
                    row = JSON.parse(line)
                } catch {
                    continue
                }
                if (row?.archiveId == null) continue
                if (typeof row.archiveId !== 'string' || !uuid.test(row.archiveId) || (id && row.archiveId !== id)) {
                    throw new Error('Mismatched archive IDs')
                }
                id = row.archiveId
            }
        } finally {
            await file.close()
        }
    }
    return id
}

export async function archiveDirectory(root) {
    return directory(join(root, '.archiver'))
}

async function storedIdentity(path) {
    const stats = await lstat(path).catch(error => {
        if (error.code !== 'ENOENT') throw error
    })
    if (stats) {
        if (!stats.isFile() || stats.nlink !== 1) throw new Error('Unsafe archive.json')
        const existing = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
        try {
            const data = JSON.parse(await existing.readFile('utf8'))
            if (data?.version !== 2 || typeof data.id !== 'string' || !uuid.test(data.id)) throw new Error('Invalid archive.json')
            return data.id
        } finally {
            await existing.close()
        }
    }
}

// Planning must never create .archiver or assign a new identity.
export async function readArchiveIdentity(root, signal) {
    const folder = join(root, '.archiver')
    const stats = await lstat(folder).catch(error => {
        if (error.code !== 'ENOENT') throw error
    })
    if (stats && !stats.isDirectory()) throw new Error('Unsafe directory ' + folder)
    const id = stats && await storedIdentity(join(folder, 'archive.json'))
    return id ?? journalIdentity(root, signal)
}

export async function archiveIdentity(root) {
    const path = join(await archiveDirectory(root), 'archive.json')
    const existing = await storedIdentity(path)
    if (existing) return existing
    const id = await journalIdentity(root) ?? randomUUID()
    await writeNew(path, JSON.stringify({ version: 2, id }) + '\n')
    await syncDirectory(dirname(path))
    return id
}

function checked(path) {
    const parts = path.split(sep)
    if (parts[0] === '.archiver' || path.includes('\0') ||
        parts.some(part => !part || part === '.' || part === '..')) {
        throw new Error('Invalid journal path: ' + path)
    }
    return path
}

export function encodeRecord(root, archiveId, record) {
    const row = { ...record, archiveId }
    for (const key of targetFields) {
        if (row[key] != null) row[key] = checked(relative(root, row[key]))
    }
    return JSON.stringify(row) + '\n'
}

// Version 1 wrote absolute paths. Only infer the old root from layouts generated
// by the archiver, never by searching for an arbitrary basename on disk.
function legacyRoot(row, root) {
    const path = row.duplicateTarget ?? row.target
    if (!isAbsolute(path)) return root
    const suffix = row.duplicateTarget
        ? /\/duplicates\/(?:unknown|\d{4}\/(?:0[1-9]|1[0-2]))\/[^/]+$/
        : /\/(?:unknown|\d{4}\/(?:0[1-9]|1[0-2]))\/[^/]+$/
    const match = suffix.exec(path)
    return match ? path.slice(0, match.index) || sep : root
}

// Decoded names are lookup keys only. Files are opened using scanned/generated paths.
export function decodeRecord(root, archiveId, record) {
    if (record.archiveId != null && archiveId && record.archiveId !== archiveId) {
        throw new Error('Journal belongs to another archive')
    }
    const base = record.archiveId ? root : legacyRoot(record, root)
    const row = { ...record }
    for (const key of targetFields) {
        const path = row[key]
        if (path == null) continue
        if (isAbsolute(path) && record.archiveId) throw new Error('Expected a relative path in the journal')
        if (path.split(sep).includes('..')) throw new Error('Invalid journal path: ' + path)
        row[key] = join(root, checked(isAbsolute(path) ? relative(base, path) : path))
    }
    return row
}
