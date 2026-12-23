import { spawnSync } from 'node:child_process'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { archiveDirectory } from './archivePaths.js'

const busy = 75

export async function withArchiveLock(root, run) {
    const path = join(await archiveDirectory(root), 'archive.lock')
    const flags = constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK
    const lock = await open(path, flags, 0o600)
    try {
        const stats = await lock.stat()
        if (!stats.isFile() || stats.nlink !== 1) throw new Error('Unsafe file archive.lock')

        // fd 3 shares the parent's open file description. The lock survives flock's exit.
        const result = spawnSync('flock', ['-n', '-E', String(busy), '3'], {
            stdio: ['ignore', 'ignore', 'pipe', lock.fd],
            encoding: 'utf8'
        })
        if (result.error?.code === 'ENOENT') throw new Error('Archive locking requires flock from util-linux')
        if (result.error) throw result.error
        if (result.status === busy) throw new Error('Archive is locked by another process: ' + root)
        if (result.status !== 0) throw new Error('Failed to lock archive: ' + (result.stderr || result.signal))
        return await run(lock.fd)
    } finally {
        // Never unlink the file: competing writers must lock the same inode.
        await lock.close()
    }
}
