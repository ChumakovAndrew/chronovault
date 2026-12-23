import { lstat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { auditInventory } from './auditInventory.js'
import { auditJournals } from './auditJournals.js'
import { checksum } from './checksum.js'
import { monitorArchive, rethrowStorageError } from './storage.js'

// Recovery may publish a file before both journals are durable. Never run recovery here.
async function hasPendingWrite(root) {
    let folder = root
    try {
        for (const name of ['.archiver', 'temporary']) {
            folder = join(folder, name)
            if (!(await lstat(folder)).isDirectory()) throw new Error('Unsafe directory ' + folder)
        }
        await lstat(join(folder, 'pending.json'))
        return true
    } catch (error) {
        if (error.code === 'ENOENT') return false
        throw error
    }
}

function referenceIndex({ manifest, duplicates, conflicts }, pending) {
    const disputed = new Set(conflicts)
    const damaged = journal => journal.status === 'invalid' || journal.status === 'incomplete'
    const references = new Map()
    for (const journal of [manifest, duplicates]) {
        for (const [path, entry] of journal.entries) {
            const uncertain = pending || damaged(manifest) || disputed.has(path) ||
                (entry.originalTarget && damaged(duplicates))
            references.set(path, uncertain ? null : entry)
        }
    }
    return references
}

function blockedByFailure(path, failures) {
    for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
        if (failures.has(parent)) return true
    }
    return false
}

// Hash every accessible path, including singletons and files with no historical checksum.
export async function auditIntegrity(dest, { signal } = {}) {
    signal?.throwIfAborted()
    const root = resolve(dest)
    const check = await monitorArchive(root)
    const pending = await hasPendingWrite(root)
    const journals = await auditJournals(root, { signal })
    await check()
    const inventory = await auditInventory(root, { signal })
    const remaining = referenceIndex(journals, pending)
    const files = []
    const failures = new Map()
    for (const failure of inventory.failures) {
        failures.set(failure.path, { ...failure, status: 'unreadable' })
        remaining.delete(failure.path)
    }
    for (const file of inventory.files) {
        signal?.throwIfAborted()
        await check()
        const expected = remaining.get(file.path)
        remaining.delete(file.path)
        let sha256
        try {
            sha256 = await checksum(file.path, { expected: file, signal })
        } catch (error) {
            signal?.throwIfAborted()
            rethrowStorageError(error)
            failures.set(file.path, { path: file.path, status: 'unreadable', code: error.code, error: error.message })
            continue
        }
        let status = 'unverified'
        if (expected) {
            status = sha256 === expected.sha256 && file.size === expected.bytes ? 'verified' : 'modified'
        } else if (expected === undefined && !pending && journals.manifest.status === 'ok' &&
            (file.origin !== 'duplicate' || ['ok', 'missing'].includes(journals.duplicates.status))) {
            status = 'unregistered'
        }
        files.push({ ...file, sha256, expected, status })
    }
    const missing = []
    for (const [path, expected] of remaining) {
        if (expected && !blockedByFailure(path, failures)) missing.push({ path, expected, status: 'missing' })
    }
    await check()
    signal?.throwIfAborted()
    if (!pending && await hasPendingWrite(root)) throw new Error('Archive write started during audit')
    return { root, journals, pending, files, missing, failures: [...failures.values()] }
}
