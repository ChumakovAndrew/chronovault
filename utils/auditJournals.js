import { join, resolve, sep } from 'node:path'
import { decodeRecord, readArchiveIdentity } from './archivePaths.js'
import { visitJournal } from './journal.js'
import { monitorArchive, rethrowStorageError } from './storage.js'

function text(value) {
    return typeof value === 'string' && value.length > 0
}

// Only completed writes establish a baseline. A skip must not overwrite an earlier copy.
function decodeEntry(root, archiveId, row, report) {
    const source = report ? row.duplicateSource : row.source
    if (!text(source)) throw new Error('Missing source')
    if (!report && row.status === 'failed') return
    if (!report && !['copied', 'duplicate', 'skipped'].includes(row.status)) {
        throw new Error('Unknown status')
    }
    const duplicate = report || row.status === 'duplicate' || row.originalTarget != null
    const target = report ? row.duplicateTarget : row.target
    if (!text(target) || (duplicate && !text(row.originalTarget))) throw new Error('Missing target')
    const decoded = decodeRecord(root, archiveId, row)
    const path = report ? decoded.duplicateTarget : decoded.target
    const prefix = join(root, 'duplicates') + sep
    if (duplicate !== path.startsWith(prefix) || decoded.originalTarget?.startsWith(prefix) ||
        (duplicate && row.status === 'copied')) throw new Error('Unexpected target directory')
    if (!report && row.status === 'skipped') return
    if (!Number.isSafeInteger(row.bytes) || row.bytes < 0 ||
        !text(row.sha256) || !/^[a-f0-9]{64}$/.test(row.sha256)) throw new Error('Invalid size or SHA-256')
    return { path, source, bytes: BigInt(row.bytes), sha256: row.sha256, originalTarget: decoded.originalTarget }
}

async function inspectJournal(root, archiveId, report, signal) {
    const name = report ? 'duplicates.jsonl' : 'manifest.jsonl'
    const format = report ? 'archiver-duplicates-v1' : 'archiver-v1'
    const entries = new Map()
    const issues = []
    function issue(code, line) {
        issues.push({ code, line })
    }
    function visit(row, line) {
        try {
            const entry = decodeEntry(root, archiveId, row, report)
            if (entry) entries.set(entry.path, entry)
        } catch (error) {
            issues.push({ code: 'invalid-record', line, error: error.message })
        }
    }
    try {
        const present = await visitJournal(root, name, format, archiveId, visit, signal, issue)
        const status = !present ? 'missing' : issues.length ? 'incomplete' : 'ok'
        return { name, status, entries, issues }
    } catch (error) {
        signal?.throwIfAborted()
        rethrowStorageError(error)
        // Never retain a partial index from a foreign or unreadable journal.
        issues.push({ code: 'journal-error', error: error.message })
        return { name, status: 'invalid', entries: new Map(), issues }
    }
}

// Journal paths are lookup keys only. Never open a path supplied by a record.
export async function auditJournals(dest, { signal } = {}) {
    signal?.throwIfAborted()
    const root = resolve(dest)
    const check = await monitorArchive(root)
    const archiveId = await readArchiveIdentity(root, signal)
    await check()
    const manifest = await inspectJournal(root, archiveId, false, signal)
    await check()
    const duplicates = await inspectJournal(root, archiveId, true, signal)
    await check()
    signal?.throwIfAborted()
    const conflicts = []
    for (const [path, copy] of duplicates.entries) {
        const entry = manifest.entries.get(path)
        if (entry && (entry.sha256 !== copy.sha256 || entry.bytes !== copy.bytes ||
            entry.originalTarget !== copy.originalTarget || entry.source !== copy.source)) {
            conflicts.push(path)
        }
    }
    return { archiveId, manifest, duplicates, conflicts }
}
