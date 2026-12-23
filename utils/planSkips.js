import { lstat } from 'node:fs/promises'
import { auditJournals, requireHistory } from './auditJournals.js'
import { unchanged } from './checksum.js'

// Only paths from the hashed inventory may be inspected. Journal paths are lookup keys.
export async function planSkips(dest, groups, options) {
    return (await planHistory(dest, groups, options)).skips
}

export async function planHistory(dest, groups, { check, signal }) {
    signal?.throwIfAborted()
    await check()
    // Check the archive root before looking up any journal through it.
    const root = await lstat(dest).catch(error => {
        if (error.code !== 'ENOENT') throw error
    })
    signal?.throwIfAborted()
    if (!root) {
        if (groups.some(group => group.members.some(file => file.origin !== 'source'))) {
            throw new Error('Archive disappeared after inventory')
        }
        return { skips: new Map(), owners: new Map() }
    }
    if (!root.isDirectory()) throw new Error('Unsafe directory ' + dest)
    const history = await auditJournals(dest, { signal })
    requireHistory(history)
    const targets = new Map()
    for (const group of groups) {
        if (!group.sha256 || !group.members.some(file => file.origin === 'source')) continue
        for (const file of group.members) {
            if (file.origin !== 'source') targets.set(file.path, { file, group })
        }
    }

    const owners = new Map()
    for (const [path, row] of history.duplicates.entries) owners.set(path, row.source)
    for (const [path, entry] of targets) {
        const journal = entry.file.origin === 'archive' ? history.manifest : history.duplicates
        const row = journal.entries.get(path)
        if (row?.sha256 === entry.group.sha256 && row.bytes === entry.group.size) entry.source = row.source
    }

    const skips = new Map()
    for (const group of groups) {
        signal?.throwIfAborted()
        if (!group.sha256) continue
        const sources = new Map()
        for (const file of group.members) {
            if (file.origin === 'source') sources.set(file.path, file)
        }
        for (const target of group.members) {
            const source = sources.get(targets.get(target.path)?.source)
            if (!source || (source.dev === target.dev && source.ino === target.ino)) continue
            signal?.throwIfAborted()
            await check(source.root)
            const stats = await lstat(target.path, { bigint: true })
            if (!unchanged(target, stats) || !unchanged(source, await lstat(source.path, { bigint: true }))) {
                throw new Error('File changed after inventory')
            }
            if (target.origin === 'duplicate' && stats.nlink !== 1n) continue
            const previous = skips.get(source.path)
            if (!previous || target.path < previous) skips.set(source.path, target.path)
        }
    }
    await check()
    signal?.throwIfAborted()
    return { skips, owners }
}
