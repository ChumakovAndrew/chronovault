import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, join, parse, resolve } from 'node:path'
import { dateFromFilename } from '../helpers/resolveCaptureDate.js'
import { resolveSources } from '../helpers/resolveSources.js'
import { withArchiveLock } from './archiveLock.js'
import { archiveIdentity, decodeRecord, encodeRecord } from './archivePaths.js'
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

async function directory(path) {
    try {
        await mkdir(path)
    } catch (error) {
        if (error.code !== 'EEXIST') throw error
    }
    if (!(await lstat(path)).isDirectory()) throw new Error('Небезопасный каталог ' + path)
    return path
}

async function copyUnique(source, folder, stats, duplicates) {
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
                return { status: 'copied', target, ...await copyFileSafe(source, target, stats) }
            } catch (error) {
                if (error.code !== 'EEXIST') throw error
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

async function processFile(source, dest, record, dedup) {
    const stats = await lstat(source, { bigint: true })
    if (!stats.isFile()) throw new Error('Ожидался обычный файл')
    for (const field of ['birthtimeNs', 'mtimeNs', 'atimeNs', 'ctimeNs']) {
        record[field] = String(stats[field])
    }
    try {
        const { capture, tags } = await readMetadata(source)
        record.capture = capture
        record.warning = tags['ExifTool:Warning']
    } catch (error) {
        record.capture = dateFromFilename(source)
        record.warning = error.message
    }
    const current = await lstat(source, { bigint: true })
    if (['ino', 'dev', 'ctimeNs', 'mtimeNs', 'size'].some(key => stats[key] !== current[key])) {
        throw new Error('Источник изменился при чтении метаданных')
    }
    const parts = record.capture ? record.capture.date.split('-').slice(0, 2) : ['unknown']
    const match = await dedup?.index.find(source, stats)
    if (match?.source === source) {
        return { status: 'skipped', target: match.target, sha256: match.sha256 }
    }
    let folder = match ? dedup.folder : dest
    for (const part of parts) folder = await directory(join(folder, part))
    const result = await copyUnique(source, folder, stats, match && { match, owners: dedup.owners })
    if (match) {
        result.originalSource = match.source
        result.originalTarget = match.target
        result.bytes = Number(stats.size)
        if (result.status === 'copied') result.status = 'duplicate'
    } else if (dedup && result.status === 'copied') {
        await dedup.index.add({ source, ...result })
    }
    return result
}

async function openJournal(dest, name, format) {
    const path = join(dest, name)
    const header = JSON.stringify({ format }) + '\n'
    try {
        const file = await open(path, 'ax+', 0o600)
        try {
            await file.writeFile(header)
            return file
        } catch (error) {
            await file.close()
            throw error
        }
    } catch (error) {
        if (error.code !== 'EEXIST') throw error
    }
    const stats = await lstat(path)
    if (!stats.isFile() || stats.nlink !== 1) throw new Error('Небезопасный журнал')
    const file = await open(path, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW)
    try {
        const buffer = Buffer.alloc(header.length)
        await file.read(buffer, 0, buffer.length, 0)
        if (buffer.toString() !== header) throw new Error('Чужой файл ' + name)
        return file
    } catch (error) {
        await file.close()
        throw error
    }
}

async function prepareDedup(dest, archiveId) {
    const folder = await directory(join(dest, 'duplicates'))
    const index = await createDuplicateIndex(dest, archiveId)
    const report = await openJournal(dest, 'duplicates.jsonl', 'archiver-duplicates-v1')
    const owners = new Map()
    try {
        // Only compare stored paths with generated destinations. Never write through a log path.
        for await (const line of report.readLines({ start: 0, autoClose: false })) {
            const row = JSON.parse(line)
            if (!row.duplicateTarget) continue
            const previous = decodeRecord(dest, archiveId, row)
            owners.set(previous.duplicateTarget, previous)
        }
        return { folder, index, report, owners, dest, archiveId }
    } catch (error) {
        await report.close()
        throw error
    }
}

async function logDuplicate({ report, owners, dest, archiveId }, record) {
    const previous = owners.get(record.target)
    if (record.status === 'skipped' && previous?.duplicateSource === record.source &&
        previous.originalTarget === record.originalTarget && previous.sha256 === record.sha256) return
    const row = {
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

export async function archive(src, dest, confirm, { dedup = false } = {}) {
    if ((await inspect(resolve(dest)))?.isSymbolicLink()) throw new Error('Назначение является ссылкой')
    dest = await canonical(resolve(dest))
    const inputs = Array.isArray(src) ? src : [src]
    const { sources, failures, omitted } = await resolveSources(inputs, dest)
    for (const failure of failures) console.error(failure.source, failure.error)
    if (!sources.length) throw new Error('Нет доступных источников')
    if (confirm && !await confirm({ sources, dest, omitted, dedup })) return

    // The user may have changed the destination while the prompt was open.
    if (await canonical(dest) !== dest) throw new Error('Назначение изменилось')
    await mkdir(dest, { recursive: true })
    return withArchiveLock(dest, () => runArchive(dest, sources, failures, dedup))
}

async function runArchive(dest, sources, failures, dedup) {
    const archiveId = await archiveIdentity(dest)
    const manifest = await openJournal(dest, 'manifest.jsonl', 'archiver-v1')
    let state
    const totals = { copied: 0, skipped: 0, failed: 0, warnings: 0 }

    async function log(record) {
        if (state) {
            if (record.originalTarget) await logDuplicate(state, record)
            if (record.status === 'duplicate') {
                totals.duplicates++
                totals.duplicateBytes += record.bytes
            }
            if (record.status === 'copied') totals.uniqueBytes += record.bytes
        }
        if (record.status !== 'duplicate') totals[record.status]++
        if (record.warning) totals.warnings++
        await manifest.writeFile(encodeRecord(dest, archiveId, record))
    }

    async function visit(folder) {
        let entries
        try {
            if (!(await lstat(folder)).isDirectory()) throw new Error('Нужен каталог источника')
            entries = await readdir(folder, { withFileTypes: true })
        } catch (error) {
            console.error(folder, error.message)
            await log({ source: folder, status: 'failed', error: error.message })
            return
        }
        for (const entry of entries) {
            if (!entry.isFile() && !entry.isDirectory()) continue
            const source = join(folder, entry.name)
            if (entry.isDirectory()) {
                await visit(source)
                continue
            }
            const record = { source }
            try {
                Object.assign(record, await processFile(source, dest, record, state))
            } catch (error) {
                record.status = 'failed'
                record.error = error.message
                console.error(source, error.message)
            }
            await log(record)
        }
    }

    try {
        if (dedup) {
            state = await prepareDedup(dest, archiveId)
            Object.assign(totals, { duplicates: 0, uniqueBytes: 0, duplicateBytes: 0 })
        }
        for (const failure of failures) await log(failure)
        for (const source of sources) await visit(source)
        await state?.report.sync()
        await manifest.sync()
        return totals
    } finally {
        try {
            await state?.report.close()
        } finally {
            await manifest.close()
        }
    }
}
