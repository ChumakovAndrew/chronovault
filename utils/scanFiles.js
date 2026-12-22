import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { rethrowStorageError } from './storage.js'

// Process one file at a time. Errors from checks and file handlers must propagate.
export async function scanFiles(folder, options) {
    const { signal, check, onFile, onDirectoryError, include } = options
    if (signal?.aborted) return
    await check()
    let entries
    try {
        if (!(await lstat(folder)).isDirectory()) throw new Error('Source must be a directory')
        entries = await readdir(folder, { withFileTypes: true })
    } catch (error) {
        rethrowStorageError(error)
        await check()
        await onDirectoryError(folder, error)
        return
    }
    for (const entry of entries) {
        if (signal?.aborted) return
        if (include && !include(folder, entry)) continue
        if (entry.isDirectory()) {
            await scanFiles(join(folder, entry.name), options)
        } else if (entry.isFile()) {
            await check()
            await onFile(join(folder, entry.name))
        }
    }
}
