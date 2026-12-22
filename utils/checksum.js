import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'

export function unchanged(a, b) {
    return b?.isFile() && a.dev === b.dev && a.ino === b.ino &&
        a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs
}

export async function checksum(path, { expected, signal } = {}) {
    signal?.throwIfAborted()
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
        if (expected && !unchanged(expected, await file.stat({ bigint: true }))) {
            throw new Error('File changed before hashing')
        }
        const hash = createHash('sha256')
        const stream = file.createReadStream({ autoClose: false, signal })
        for await (const chunk of stream) hash.update(chunk)
        // The path may have been replaced while the open handle still points to the original.
        if (expected && (BigInt(stream.bytesRead) !== expected.size ||
            !unchanged(expected, await file.stat({ bigint: true })) ||
            !unchanged(expected, await lstat(path, { bigint: true })))) {
            throw new Error('File changed during hashing')
        }
        return hash.digest('hex')
    } finally {
        await file.close()
    }
}
