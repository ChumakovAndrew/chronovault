import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, join, parse, resolve, sep } from 'node:path'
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

async function checksum(path) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
        const hash = createHash('sha256')
        for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk)
        return hash.digest('hex')
    } finally {
        await file.close()
    }
}

async function copyUnique(source, folder, stats) {
    const { name, ext } = parse(source)
    let sha256
    for (let i = 0; ; i++) {
        const target = join(folder, i ? name + '_' + i + ext : basename(source))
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
        if (existing.dev === stats.dev && existing.ino === stats.ino) continue
        if (!existing.isFile() || existing.size !== stats.size) continue
        sha256 ??= await checksum(source)
        if (sha256 === await checksum(target)) return { status: 'skipped', target, sha256 }
    }
}

async function processFile(source, dest, record) {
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
        record.capture = null
        record.warning = error.message
    }
    const current = await lstat(source, { bigint: true })
    if (['ino', 'dev', 'ctimeNs', 'mtimeNs', 'size'].some(key => stats[key] !== current[key])) {
        throw new Error('Источник изменился при чтении метаданных')
    }
    const parts = record.capture ? record.capture.date.split('-').slice(0, 2) : ['unknown']
    let folder = dest
    for (const part of parts) folder = await directory(join(folder, part))
    return copyUnique(source, folder, stats)
}

async function openManifest(dest) {
    const path = join(dest, 'manifest.jsonl')
    const header = '{"format":"archiver-v1"}\n'
    try {
        const file = await open(path, 'wx', 0o600)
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
        if (buffer.toString() !== header) throw new Error('Чужой файл manifest.jsonl')
        return file
    } catch (error) {
        await file.close()
        throw error
    }
}

export async function archive(src, dest) {
    if (!(await lstat(resolve(src))).isDirectory()) throw new Error('Нужен каталог источника')
    src = await realpath(resolve(src))
    if ((await inspect(resolve(dest)))?.isSymbolicLink()) throw new Error('Назначение является ссылкой')
    dest = await canonical(resolve(dest))
    if (src === dest || src.startsWith(join(dest, sep)) || dest.startsWith(join(src, sep))) {
        throw new Error('Каталоги не должны пересекаться')
    }
    await mkdir(dest, { recursive: true })
    const manifest = await openManifest(dest)
    const totals = { copied: 0, skipped: 0, failed: 0, warnings: 0 }

    async function visit(folder, entries) {
        for (const entry of entries) {
            if (!entry.isFile() && !entry.isDirectory()) continue
            const source = join(folder, entry.name)
            const record = { source }
            let children
            try {
                if (entry.isDirectory()) children = await readdir(source, { withFileTypes: true })
                else Object.assign(record, await processFile(source, dest, record))
            } catch (error) {
                record.status = 'failed'
                record.error = error.message
                console.error(source, error.message)
            }
            if (children) {
                await visit(source, children)
                continue
            }
            totals[record.status]++
            if (record.warning) totals.warnings++
            await manifest.writeFile(JSON.stringify(record) + '\n')
        }
    }

    try {
        await visit(src, await readdir(src, { withFileTypes: true }))
        await manifest.sync()
        return totals
    } finally {
        await manifest.close()
    }
}
