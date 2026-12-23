import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { isArchiveEntry } from './archivePaths.js'
import { createInventoryEntry } from './inventory.js'
import { scanFiles } from './scanFiles.js'
import { monitorArchive, rethrowStorageError } from './storage.js'

// Opening the file checks read access. Full content verification belongs to the hash pass.
async function inspectFile(path) {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
        return await handle.stat({ bigint: true })
    } finally {
        await handle.close()
    }
}

export async function auditInventory(dest, { signal } = {}) {
    signal?.throwIfAborted()
    const root = resolve(dest)
    const check = await monitorArchive(root)
    const entryFor = createInventoryEntry(root, true)
    const files = []
    const failures = []
    let totalBytes = 0n

    function report(path, error) {
        if (path === root) throw error
        failures.push({ path, code: error.code, error: error.message })
    }

    await scanFiles(root, {
        signal, check,
        include(folder, entry) {
            const atRoot = folder === root
            if (atRoot && entry.name === 'duplicates' && !entry.isDirectory()) {
                failures.push({ path: join(folder, entry.name), code: 'invalid-duplicates-directory' })
                return false
            }
            if (!isArchiveEntry(entry, atRoot, true)) return false
            if (!entry.isFile() && !entry.isDirectory()) {
                const code = entry.isSymbolicLink() ? 'symbolic-link' : 'unsupported-entry'
                failures.push({ path: join(folder, entry.name), code })
                return false
            }
            return true
        },
        onDirectoryError: report,
        async onFile(path) {
            try {
                const file = entryFor(path, await inspectFile(path))
                files.push(file)
                totalBytes += file.size
            } catch (error) {
                rethrowStorageError(error)
                await check()
                report(path, error)
            }
        }
    })
    await check()
    signal?.throwIfAborted()
    return { root, files, failures, totalBytes }
}
