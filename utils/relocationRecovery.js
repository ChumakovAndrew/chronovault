import { lstat, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { encodeRecord } from './archivePaths.js'
import { previewRecoveredHistory } from './auditJournals.js'
import { checksum, unchanged } from './checksum.js'
import { syncDirectory } from './durableFiles.js'
import { openJournal } from './journal.js'
import { archiveMountLookup } from './storage.js'

async function inspect(path) {
    try {
        return await lstat(path, { bigint: true })
    } catch (error) {
        if (error.code !== 'ENOENT') throw error
    }
}

// Both parent directories must have been created and synced before preparing the intent.
async function inspectMove(root, { previousTarget, target }) {
    const mountFor = await archiveMountLookup()
    for (const path of [previousTarget, target]) {
        const parent = dirname(path)
        if (await realpath(parent) !== parent || mountFor(path) !== mountFor(root)) {
            throw new Error('Unsafe relocation recovery path: ' + path)
        }
    }
    const before = await inspect(previousTarget)
    const after = await inspect(target)
    if (Boolean(before) === Boolean(after)) throw new Error('Ambiguous relocation: expected exactly one file')
    const stats = before ?? after
    if (!stats.isFile() || stats.nlink !== 1n) throw new Error('Unsafe relocation file')
    return { path: before ? previousTarget : target, stats }
}

// Sync the published path before recording it, keeping the same order on recovery.
export async function commitRelocation(move, line, main, report, shared, check) {
    await syncDirectory(dirname(move.target))
    await syncDirectory(dirname(move.previousTarget))
    if (shared) {
        if (!report) throw new Error('Missing duplicate journal for relocation')
        if (!report.logged) await report.file.writeFile(line)
        await report.file.sync()
        await check()
    }
    if (!main.logged) await main.file.writeFile(line)
    await main.file.sync()
}

// Called only under the archive lock. Reconcile the journals, never move or delete user data.
export async function recoverRelocation(root, archiveId, recovery, check) {
    const move = recovery.pending
    if (move?.status !== 'moved' || move.archiveId !== archiveId) throw new Error('Invalid pending relocation')
    const line = encodeRecord(root, archiveId, move)
    await check()
    const { path, stats } = await inspectMove(root, move)
    if (stats.size !== BigInt(move.bytes) || await checksum(path, { expected: stats }) !== move.sha256) {
        throw new Error('Relocation checksum mismatch: ' + path)
    }
    async function verifyCurrentFile() {
        await check()
        const current = await inspectMove(root, move)
        if (current.path !== path || !unchanged(stats, current.stats)) throw new Error('Relocation file changed')
    }
    await check()
    if (!await inspect(join(root, 'manifest.jsonl'))) throw new Error('Missing relocation manifest')
    const main = await openJournal(root, 'manifest.jsonl', 'archiver-v1', archiveId, move.operationId)
    let report
    try {
        if (await inspect(join(root, 'duplicates.jsonl'))) {
            report = await openJournal(root, 'duplicates.jsonl', 'archiver-duplicates-v1', archiveId, move.operationId)
        }
        const history = await previewRecoveredHistory(root, move)
        await verifyCurrentFile()
        if (path === move.previousTarget) {
            if (main.logged || report?.logged) throw new Error('Recorded relocation still at original path')
        } else {
            await commitRelocation(move, line, main, report, history.manifest.sharedMoves.has(move.operationId), check)
        }
    } finally {
        try {
            await report?.file.close()
        } finally {
            await main.file.close()
        }
    }
    await verifyCurrentFile()
    await recovery.finish()
    return path === move.target ? 'completed' : 'cancelled'
}
