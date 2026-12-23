import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { archiveDateFolder } from '../helpers/archiveDateFolder.js'
import { withArchiveLock } from './archiveLock.js'
import { encodeRecord } from './archivePaths.js'
import { auditJournals, requireHistory } from './auditJournals.js'
import { checksum, unchanged } from './checksum.js'
import { directory } from './durableFiles.js'
import { openJournal } from './journal.js'
import { recoveryState } from './recovery.js'
import { createRelocationHistory } from './relocationHistory.js'
import { commitRelocation, recoverRelocation } from './relocationRecovery.js'
import { archiveMountLookup, monitorArchive } from './storage.js'

const helper = fileURLToPath(new URL('./renameNoReplace.py', import.meta.url))
const flags = constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW

function renameNoReplace(args, handles = []) {
    const result = spawnSync('/usr/bin/python3', ['-I', '-B', helper, ...args], {
        stdio: ['ignore', 'ignore', 'pipe', ...handles], encoding: 'utf8'
    })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error('Cannot rename without replacement: ' + result.stderr.trim())
}

function prepareMoves(plan, history) {
    const { root, journals, files } = plan.integrity
    requireHistory(history)
    if (!history.archiveId || history.archiveId !== journals.archiveId || history.manifest.status !== 'ok') {
        throw new Error('Archive identity or history changed')
    }
    const snapshots = new Map(files.map(file => [file.path, file]))
    const main = createRelocationHistory(root, false)
    const report = createRelocationHistory(root, true)
    for (const entry of history.manifest.entries.values()) main.add({ ...entry })
    for (const entry of history.duplicates.entries.values()) report.add({ ...entry })
    const moves = []
    for (const item of plan.operations) {
        if (item.action !== 'move') continue
        const file = snapshots.get(item.path)
        const entry = history.manifest.entries.get(item.path)
        if (file?.status !== 'verified' || file.root !== root || file.sha256 !== item.sha256 ||
            !entry || entry.source !== file.expected?.source || resolve(item.path) !== item.path ||
            resolve(item.target) !== item.target || !item.target.startsWith(root + sep) ||
            archiveDateFolder(file, item)?.folder !== dirname(item.target)) {
            throw new Error('Invalid or stale relocation plan')
        }
        const move = {
            status: 'moved', operationId: randomUUID(), previousTarget: file.path, target: item.target,
            bytes: Number(file.size), sha256: file.sha256, reason: item.reason, movedAt: new Date().toISOString()
        }
        const line = encodeRecord(root, history.archiveId, move)
        main.move(move)
        if (history.duplicates.status === 'ok') report.move(move)
        const shared = main.sharedMoves.has(move.operationId)
        if (shared !== report.sharedMoves.has(move.operationId)) throw new Error('Incomplete duplicate history')
        moves.push({ move, line, shared, file })
    }
    return moves
}

// An unchanged sibling may have supplied the date used for every move in its group.
async function checkGroupSnapshots(files, moves, signal) {
    const hashes = new Set(moves.map(item => item.file.sha256))
    for (const file of files) {
        if (!hashes.has(file.sha256)) continue
        signal?.throwIfAborted()
        if (file.status !== 'verified' || await realpath(dirname(file.path)) !== dirname(file.path)) {
            throw new Error('Unsafe relocation group')
        }
        const current = await lstat(file.path, { bigint: true })
        if (current.nlink !== 1n || !unchanged(file, current)) throw new Error('Relocation source changed or linked')
    }
}

async function publish(root, { move, file }, recovery, lock, check, signal) {
    const from = dirname(file.path)
    const to = dirname(move.target)
    const mountFor = await archiveMountLookup()
    const mount = mountFor(root)
    if (!mount || mountFor(file.path) !== mount || mountFor(move.target) !== mount || await realpath(from) !== from) {
        throw new Error('Unsafe relocation path or mount')
    }
    const stats = await lstat(file.path, { bigint: true })
    if (!unchanged(file, stats) || stats.nlink !== 1n) throw new Error('Relocation source changed or linked')
    if (await checksum(file.path, { expected: file, signal }) !== file.sha256) throw new Error('Source checksum mismatch')
    await check()
    let parent = root
    for (const part of relative(root, to).split(sep)) parent = await directory(join(parent, part), 0o777)
    if (await realpath(to) !== to) throw new Error('Unsafe relocation destination')
    const sourceDir = await open(from, flags)
    try {
        const targetDir = await open(to, flags)
        try {
            await sourceDir.sync()
            await targetDir.sync()
            const occupied = await lstat(move.target).catch(error => {
                if (error.code !== 'ENOENT') throw error
            })
            if (occupied) throw new Error('Relocation target already exists')
            signal?.throwIfAborted()
            await recovery.prepare(move)
            await check()
            // Keep the lock in the child too, even if the parent is killed during the syscall.
            const identity = [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs]
            renameNoReplace([basename(file.path), basename(move.target), ...identity.map(String)],
                [sourceDir.fd, targetDir.fd, lock])
            await targetDir.sync()
            await sourceDir.sync()
        } finally {
            await targetDir.close()
        }
    } finally {
        await sourceDir.close()
    }
    await check()
    const after = await lstat(move.target, { bigint: true })
    if (!after.isFile() || after.nlink !== 1n || after.dev !== file.dev || after.ino !== file.ino ||
        after.size !== file.size || await checksum(move.target, { expected: after }) !== file.sha256) {
        throw new Error('Moved file verification failed')
    }
    return after
}

// Internal executor for an approved preview. No prompt or CLI dispatch in this layer.
export async function relocateArchive(plan, { signal, recoveryId, afterMoves } = {}) {
    signal?.throwIfAborted()
    const { root, pending } = plan.integrity
    const check = await monitorArchive(root)
    if (await realpath(root) !== root) throw new Error('Unsafe archive root')
    return withArchiveLock(root, async lock => {
        await check()
        const history = await auditJournals(root, { signal })
        if (!history.archiveId || history.archiveId !== plan.integrity.journals.archiveId) {
            throw new Error('Archive identity changed or missing')
        }
        const recovery = await recoveryState(root, history.archiveId)
        if (pending && recovery.pending?.status === 'moved' && recovery.pending.operationId === recoveryId) {
            await recoverRelocation(root, history.archiveId, recovery, check)
            return 0
        }
        if (pending || recovery.pending || recoveryId) throw new Error('Pending operation changed. Generate a new plan')
        const moves = prepareMoves(plan, history)
        if (!moves.length) return 0
        await checkGroupSnapshots(plan.integrity.files, moves, signal)
        await check()
        renameNoReplace(['--check'])
        const main = await openJournal(root, 'manifest.jsonl', 'archiver-v1', history.archiveId)
        let report
        try {
            if (moves.some(item => item.shared)) {
                report = await openJournal(root, 'duplicates.jsonl', 'archiver-duplicates-v1', history.archiveId)
            }
            for (const item of moves) {
                signal?.throwIfAborted()
                await check()
                const published = await publish(root, item, recovery, lock, check, signal)
                await commitRelocation(item.move, item.line, main, report, item.shared, check)
                await check()
                if (!unchanged(published, await lstat(item.move.target, { bigint: true }))) {
                    throw new Error('Moved file changed during journal update')
                }
                await recovery.finish()
            }
        } finally {
            try {
                await report?.file.close()
            } finally {
                await main.file.close()
            }
        }
        // Keep other writers out until the caller finishes checking the durable journals.
        if (afterMoves) {
            await check()
            await afterMoves(moves.length)
            await check()
        }
        return moves.length
    })
}
