import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, open, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { syncDirectory } from './durableFiles.js'

async function digestFile(input, output, progress) {
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let position = 0

    while (true) {
        const { bytesRead } = await input.read(buffer, 0, buffer.length, position)
        if (!bytesRead) break
        position += bytesRead
        const chunk = buffer.subarray(0, bytesRead)
        hash.update(chunk)
        if (output) await output.writeFile(chunk)
        progress?.advance(bytesRead, Boolean(output))
    }

    return { bytes: position, sha256: hash.digest('hex') }
}

function checkSource(before, after) {
    for (const key of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']) {
        if (before[key] !== after[key]) throw new Error('Source changed during copy')
    }
}

// Both parent directories must be trusted and already exist.
// The destination filesystem must support hard links for exclusive publication.
export async function copyFileSafe(source, destination, initialStats, operation) {
    const temporary = operation
        ? join(operation.folder, operation.operationId + '.part')
        : join(dirname(destination), '.' + randomUUID() + '.part')
    const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
        const before = await input.stat({ bigint: true })
        if (!before.isFile()) throw new Error('Expected a regular file')

        if (initialStats) checkSource(initialStats, before)
        const output = await open(temporary, 'wx+', 0o600)
        try {
            const progress = operation?.progress
            progress?.stage('Копирование', source, Number(before.size))
            const original = await digestFile(input, output, progress)
            await output.sync()
            progress?.stage('Проверка SHA-256', source, Number(before.size))
            const copy = await digestFile(output, null, progress)
            if (BigInt(original.bytes) !== before.size ||
                copy.bytes !== original.bytes || copy.sha256 !== original.sha256) {
                throw new Error('Copy verification failed')
            }

            await output.utimes(Number((initialStats ?? before).atimeNs) / 1e9, Number(before.mtimeNs) / 1e9)
            await output.sync()
            checkSource(before, await input.stat({ bigint: true }))
            checkSource(before, await lstat(source, { bigint: true }))

            // Only the verified temporary copy is linked, never the original.
            await operation?.check()
            await operation?.prepare(original)
            try {
                await link(temporary, destination)
            } catch (error) {
                await operation?.cancel()
                throw error
            }
            await syncDirectory(dirname(destination))
            return original
        } finally {
            try {
                await output.close()
            } finally {
                await operation?.check()
                await unlink(temporary)
                await syncDirectory(dirname(temporary))
            }
        }
    } finally {
        await input.close()
    }
}
