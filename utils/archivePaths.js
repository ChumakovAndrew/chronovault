import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const targetFields = ['target', 'originalTarget', 'duplicateTarget']

// If a transfer omitted hidden files, do not assign a new ID to existing records.
async function journalIdentity(root) {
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
                let row
                try {
                    row = JSON.parse(line)
                } catch {
                    continue
                }
                if (row?.archiveId == null) continue
                if (typeof row.archiveId !== 'string' || !uuid.test(row.archiveId) || (id && row.archiveId !== id)) {
                    throw new Error('Несогласованные идентификаторы архива')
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
    const folder = join(root, '.archiver')
    try {
        await mkdir(folder, { mode: 0o700 })
    } catch (error) {
        if (error.code !== 'EEXIST') throw error
        if (!(await lstat(folder)).isDirectory()) throw new Error('Небезопасный каталог .archiver')
    }

    return folder
}

export async function archiveIdentity(root) {
    const path = join(await archiveDirectory(root), 'archive.json')
    const stats = await lstat(path).catch(error => {
        if (error.code !== 'ENOENT') throw error
    })
    if (stats) {
        if (!stats.isFile() || stats.nlink !== 1) throw new Error('Небезопасный archive.json')
        const existing = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
        try {
            const data = JSON.parse(await existing.readFile('utf8'))
            if (data?.version !== 2 || typeof data.id !== 'string' || !uuid.test(data.id)) throw new Error('Некорректный archive.json')
            return data.id
        } finally {
            await existing.close()
        }
    }

    const id = await journalIdentity(root) ?? randomUUID()
    const file = await open(path, 'wx', 0o600)
    try {
        await file.writeFile(JSON.stringify({ version: 2, id }) + '\n')
        await file.sync()
        return id
    } finally {
        await file.close()
    }
}

function checked(path) {
    const parts = path.split(sep)
    if (parts[0] === '.archiver' || path.includes('\0') ||
        parts.some(part => !part || part === '.' || part === '..')) {
        throw new Error('Недопустимый путь в журнале: ' + path)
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
        throw new Error('Журнал относится к другому архиву')
    }
    const base = record.archiveId ? root : legacyRoot(record, root)
    const row = { ...record }
    for (const key of targetFields) {
        const path = row[key]
        if (path == null) continue
        if (isAbsolute(path) && record.archiveId) throw new Error('Ожидался относительный путь в журнале')
        if (path.split(sep).includes('..')) throw new Error('Недопустимый путь в журнале: ' + path)
        row[key] = join(root, checked(isAbsolute(path) ? relative(base, path) : path))
    }
    return row
}
