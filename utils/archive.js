import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, join, parse, resolve } from 'node:path'
import { dateFromFilename } from '../helpers/resolveCaptureDate.js'
import { resolveSources } from '../helpers/resolveSources.js'
import { withArchiveLock } from './archiveLock.js'
import { archiveIdentity, decodeRecord, encodeRecord } from './archivePaths.js'
import { directory, syncDirectory } from './durableFiles.js'
import { openJournal } from './journal.js'
import { recoveryState } from './recovery.js'
import { availableBytes, monitorStorage, rethrowStorageError } from './storage.js'
import { checksum } from './checksum.js'
import { createDuplicateIndex } from './duplicateIndex.js'
import { copyFileSafe } from './copyFileSafe.js'
import { readMetadata } from './readMetadata.js'

async function inspect(path) {
    try {
        return await lstat(path, { bigint: true })
    } catch (error) {
        if (error.code !== 'ENOENT') throw error
    }
}

async function canonical(path) {
    if (await inspect(path)) return realpath(path)
    return join(await canonical(dirname(path)), basename(path))
}

async function copyUnique(source, folder, stats, duplicates, recovery, record, check, progress) {
    const { name, ext } = parse(source)
    let sha256 = duplicates?.match.sha256
    for (let i = 0; ; i++) {
        const target = join(folder, i ? name + '_' + i + ext : basename(source))
        // Reserve previously assigned names even if an earlier duplicate was removed.
        const previous = duplicates?.owners.get(target)
        if (previous && previous.duplicateSource !== source) continue
        const existing = await inspect(target)
        if (!existing) {
            try {
                await check()
                await availableBytes(recovery.folder, stats.size)
                const operationId = randomUUID()
                const status = duplicates ? 'duplicate' : 'copied'
                const copy = await copyFileSafe(source, target, stats, {
                    folder: recovery.folder, operationId, check, progress,
                    prepare: result => recovery.prepare({ ...record, ...result, target, status, operationId }),
                    cancel: recovery.finish
                })
                return { status, target, operationId, ...copy }
            } catch (error) {
                if (recovery.pending || error.code !== 'EEXIST') throw error
                // A concurrent writer published this name. Compare it on the next pass.
                i--
                continue
            }
        }
        if (duplicates && existing.nlink !== 1n) continue
        if (existing.dev === stats.dev && existing.ino === stats.ino) continue
        if (!existing.isFile() || existing.size !== stats.size) continue
        sha256 ??= await checksum(source)
        if (sha256 === await checksum(target)) return { status: 'skipped', target, sha256 }
    }
}

async function processFile(source, dest, record, dedup, recovery, check, progress) {
    progress?.stage('Reading metadata', source)
    const stats = await lstat(source, { bigint: true })
    if (!stats.isFile()) throw new Error('Expected a regular file')
    for (const field of ['birthtimeNs', 'mtimeNs', 'atimeNs', 'ctimeNs']) {
        record[field] = String(stats[field])
    }
    try {
        const { capture, tags } = await readMetadata(source)
        record.capture = capture
        record.warning = tags['ExifTool:Warning']
    } catch (error) {
        rethrowStorageError(error)
        record.capture = dateFromFilename(source)
        record.warning = error.message
    }
    const current = await lstat(source, { bigint: true })
    if (['ino', 'dev', 'ctimeNs', 'mtimeNs', 'size'].some(key => stats[key] !== current[key])) {
        throw new Error('Source changed while reading metadata')
    }
    const parts = record.capture ? record.capture.date.split('-').slice(0, 2) : ['unknown']
    progress?.stage('Comparing files', source)
    const match = await dedup?.index.find(source, stats)
    if (match?.source === source) {
        return { status: 'skipped', target: match.target, sha256: match.sha256 }
    }
    await check()
    let folder = match ? dedup.folder : dest
    for (const part of parts) folder = await directory(join(folder, part), 0o777)
    if (match) {
        record.originalSource = match.source
        record.originalTarget = match.target
        record.bytes = Number(stats.size)
    }
    const duplicates = match && { match, owners: dedup.owners }
    const result = await copyUnique(source, folder, stats, duplicates, recovery, record, check, progress)
    if (dedup && result.status === 'copied') await dedup.index.add({ source, ...result })
    return result
}

async function prepareDedup(dest, archiveId, report) {
    const folder = await directory(join(dest, 'duplicates'), 0o777)
    const index = await createDuplicateIndex(dest, archiveId)
    const owners = new Map()
    for await (const line of report.readLines({ start: 0, autoClose: false })) {
        const row = JSON.parse(line)
        if (!row.duplicateTarget) continue
        const previous = decodeRecord(dest, archiveId, row)
        owners.set(previous.duplicateTarget, previous)
    }
    return { folder, index, report, owners, dest, archiveId }
}

async function logDuplicate({ report, owners, dest, archiveId }, record) {
    const previous = owners.get(record.target)
    if (record.status === 'skipped' && previous?.duplicateSource === record.source &&
        previous.originalTarget === record.originalTarget && previous.sha256 === record.sha256) return
    const row = {
        operationId: record.operationId,
        sha256: record.sha256,
        bytes: record.bytes,
        originalSource: record.originalSource,
        originalTarget: record.originalTarget,
        duplicateSource: record.source,
        duplicateTarget: record.target,
        detectedAt: new Date().toISOString()
    }
    await report.writeFile(encodeRecord(dest, archiveId, row))
    owners.set(record.target, row)
}

export async function resolveArchivePaths(src, dest) {
    if ((await inspect(resolve(dest)))?.isSymbolicLink()) throw new Error('Destination is a symbolic link')
    dest = await canonical(resolve(dest))
    const inputs = Array.isArray(src) ? src : [src]
    return { dest, ...await resolveSources(inputs, dest) }
}

export async function archive(src, destination, confirm, { dedup = false, signal, mounts = [], progress } = {}) {
    const { dest, sources, failures, omitted } = await resolveArchivePaths(src, destination)
    for (const failure of failures) console.error(failure.source, failure.error)
    if (!sources.length) throw new Error('No sources available')
    const storage = await monitorStorage(sources, dest, mounts)
    if (confirm && !await confirm({ sources, dest, omitted, dedup, free: storage.free, plan: storage.plan })) return

    if (signal?.aborted) return
    progress?.start()
    // The user may have changed the destination while the prompt was open.
    if (await canonical(dest) !== dest) throw new Error('Destination changed')
    await storage.beforeCreate()
    const created = await mkdir(dest, { recursive: true })
    if (created) {
        for (let dir = dest; dir !== dirname(created); dir = dirname(dir)) {
            await syncDirectory(dirname(dir))
        }
    }
    await storage.bindArchive()
    return withArchiveLock(dest, () => runArchive(dest, sources, failures, dedup, signal, storage, progress))
}

async function runArchive(dest, sources, failures, dedup, signal, storage, progress) {
    await storage.check()
    const archiveId = await archiveIdentity(dest)
    const recovery = await recoveryState(dest, archiveId)
    const pending = recovery.pending
    const main = await openJournal(dest, 'manifest.jsonl', 'archiver-v1', archiveId, pending?.operationId)
    const manifest = main.file
    let report
    let unsynced = 0
    let state
    const totals = { copied: 0, skipped: 0, failed: 0, warnings: 0 }

    async function checkpoint() {
        await report?.file.sync()
        await manifest.sync()
        unsynced = 0
    }

    async function log(record) {
        if (state) {
            if (record.originalTarget && record.target) await logDuplicate(state, record)
            if (record.status === 'duplicate') {
                totals.duplicates++
                totals.duplicateBytes += record.bytes
            }
            if (record.status === 'copied') totals.uniqueBytes += record.bytes
        }
        if (record.status !== 'duplicate') totals[record.status]++
        if (record.warning) totals.warnings++
        await manifest.writeFile(encodeRecord(dest, archiveId, record))
        unsynced++
        if (record.operationId || unsynced >= 100) await checkpoint()
        if (record.operationId) await recovery.finish()
        progress?.complete(record, totals)
    }

    async function visit(folder, check) {
        await check()
        let entries
        try {
            if (!(await lstat(folder)).isDirectory()) throw new Error('Source must be a directory')
            entries = await readdir(folder, { withFileTypes: true })
        } catch (error) {
            rethrowStorageError(error)
            await check()
            progress?.clear()
            console.error(folder, error.message)
            await log({ source: folder, status: 'failed', error: error.message })
            return
        }
        for (const entry of entries) {
            if (signal?.aborted) return
            if (!entry.isFile() && !entry.isDirectory()) continue
            const source = join(folder, entry.name)
            if (entry.isDirectory()) {
                await visit(source, check)
                continue
            }
            await check()
            const record = { source }
            try {
                Object.assign(record, await processFile(source, dest, record, state, recovery, check, progress))
            } catch (error) {
                rethrowStorageError(error)
                if (recovery.pending) throw error
                record.status = 'failed'
                record.error = error.message
                progress?.clear()
                console.error(source, error.message)
            }
            await check()
            await log(record)
        }
    }

    try {
        if (dedup || pending?.status === 'duplicate') {
            report = await openJournal(dest, 'duplicates.jsonl', 'archiver-duplicates-v1', archiveId, pending?.operationId)
        }
        if (pending) {
            if (await recovery.published()) {
                if (pending.status === 'duplicate' && !report.logged) {
                    await logDuplicate({ report: report.file, owners: new Map(), dest, archiveId }, pending)
                }
                if (!main.logged) await manifest.writeFile(encodeRecord(dest, archiveId, pending))
                await checkpoint()
                console.warn('Verified interrupted operation: ' + pending.target)
            } else {
                console.warn('Copy incomplete. Retry this source: ' + pending.source)
            }
            await recovery.finish()
        }
        progress?.stage(dedup ? 'Indexing archive' : 'Scanning directories')
        if (dedup) {
            state = await prepareDedup(dest, archiveId, report.file)
            Object.assign(totals, { duplicates: 0, uniqueBytes: 0, duplicateBytes: 0 })
        }
        for (const failure of failures) await log(failure)
        for (const source of sources) {
            if (signal?.aborted) break
            progress?.stage('Scanning directories')
            const check = () => storage.check(source)
            await visit(source, check)
            await check()
        }
        await checkpoint()
        await storage.check()
        return totals
    } finally {
        try {
            await report?.file.close()
        } finally {
            await manifest.close()
        }
    }
}
