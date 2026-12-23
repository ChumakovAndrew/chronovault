import { join, resolve, sep } from 'node:path'
import { decodeRecord, readArchiveIdentity } from './archivePaths.js'
import { visitJournal } from './journal.js'
import { createRelocationHistory } from './relocationHistory.js'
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

async function inspectJournal(root, archiveId, report, signal, relocation) {
    const name = report ? 'duplicates.jsonl' : 'manifest.jsonl'
    const format = report ? 'archiver-duplicates-v1' : 'archiver-v1'
    const history = createRelocationHistory(root, report)
    const issues = []
    function issue(code, line) {
        issues.push({ code, line })
    }
    function visit(row, line) {
        if (relocation && row.operationId === relocation.operationId && row.status !== 'moved') {
            throw new Error('Relocation ID belongs to another operation')
        }
        if (row.status === 'moved') {
            history.move(decodeRecord(root, archiveId, row))
            return
        }
        try {
            const entry = decodeEntry(root, archiveId, row, report)
            if (entry) history.add(entry)
        } catch (error) {
            issues.push({ code: 'invalid-record', line, error: error.message })
        }
    }
    try {
        const present = await visitJournal(root, name, format, archiveId, visit, signal, issue)
        // Simulate the missing append before recovery changes either journal.
        // Replaying an existing move also checks that its full signature agrees.
        if (present && relocation) history.move(relocation)
        const status = !present ? 'missing' : issues.length ? 'incomplete' : 'ok'
        return { name, status, entries: history.entries, issues, sharedMoves: history.sharedMoves }
    } catch (error) {
        signal?.throwIfAborted()
        rethrowStorageError(error)
        // Never retain a partial index from a foreign or unreadable journal.
        issues.push({ code: 'journal-error', error: error.message })
        return { name, status: 'invalid', entries: new Map(), issues }
    }
}

export function readManifest(root, archiveId, signal) {
    return inspectJournal(root, archiveId, false, signal)
}

// Import and planning require complete, consistent history even if an audit can show partial results.
export function requireHistory({ manifest, duplicates, conflicts }) {
    for (const journal of [manifest, duplicates]) {
        if (journal.status === 'invalid') throw new Error(journal.issues.at(-1).error)
        if (journal.status === 'incomplete') throw new Error('Journal requires recovery: ' + journal.name)
    }
    if (conflicts.length) throw new Error('Conflicting duplicate history')
}

// Journal paths are lookup keys only. Never open a path supplied by a record.
export async function auditJournals(dest, { signal } = {}) {
    return readHistory(dest, signal)
}

export async function previewRecoveredHistory(root, relocation) {
    const result = await readHistory(root, undefined, relocation)
    requireHistory(result)
    const entry = result.manifest.entries.get(relocation.target)
    if (result.archiveId !== relocation.archiveId || !entry || entry.sha256 !== relocation.sha256 ||
        entry.bytes !== BigInt(relocation.bytes) || result.manifest.entries.has(relocation.previousTarget)) {
        throw new Error('Relocation does not match archive history')
    }
    return result
}

async function readHistory(dest, signal, relocation) {
    signal?.throwIfAborted()
    const root = resolve(dest)
    const check = await monitorArchive(root)
    const archiveId = await readArchiveIdentity(root, signal)
    await check()
    const manifest = await inspectJournal(root, archiveId, false, signal, relocation)
    await check()
    const duplicates = await inspectJournal(root, archiveId, true, signal, relocation)
    await check()
    signal?.throwIfAborted()
    const conflicts = new Set()
    // A move involving duplicates affects both journals. Neither path can be
    // trusted until both sides agree on the operation.
    for (const [left, right] of [[manifest, duplicates], [duplicates, manifest]]) {
        for (const [id, move] of left.sharedMoves ?? []) {
            if (right.sharedMoves?.get(id)?.signature !== move.signature) {
                conflicts.add(move.previousTarget)
                conflicts.add(move.target)
            }
        }
    }
    for (const [path, copy] of duplicates.entries) {
        const entry = manifest.entries.get(path)
        if (entry && (entry.sha256 !== copy.sha256 || entry.bytes !== copy.bytes ||
            entry.originalTarget !== copy.originalTarget || entry.source !== copy.source)) {
            conflicts.add(path)
        }
    }
    return { archiveId, manifest, duplicates, conflicts: [...conflicts] }
}
