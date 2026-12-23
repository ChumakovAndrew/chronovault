import { basename, resolve } from 'node:path'
import { archiveDateFolder } from '../helpers/archiveDateFolder.js'
import { auditArchive } from './archiveAudit.js'
import { occupiedNames, reserveNames } from './planTargets.js'
import { archiveMountLookup, monitorArchive } from './storage.js'

function reviewReason({ members, capture }, suggestions) {
    if (members.some(file => file.status !== 'verified')) return 'unverified-content'
    if (capture.status === 'conflict') return 'date-conflict'
    if (members.some(file => file.warning)) return 'metadata-warning'
    if (suggestions.some(item => item?.code === 'custom-folder')) return 'custom-folder'
    const originals = members.filter(file => file.origin === 'archive')
    if (!originals.length) return 'no-matching-original'
    if (originals.length > 1) return 'multiple-originals'
    if (members.some(file => file.expected.originalTarget && file.expected.originalTarget !== originals[0].path)) {
        return 'original-path-mismatch'
    }
    const physical = new Set(members.map(file => file.dev + ':' + file.ino))
    if (physical.size !== members.length) return 'shared-inode'
}

// Reserve paths only in memory. Keep current names occupied even if a move would free them.
export async function planReorganization({ integrity, groups }, { check, signal, mountFor }) {
    const { root, journals } = integrity
    const operations = []
    const occupied = new Map()
    const reserved = new Map()
    for (const journal of [journals.manifest, journals.duplicates]) {
        for (const path of journal.entries.keys()) reserved.set(path, null)
    }
    for (const group of groups) {
        signal?.throwIfAborted()
        const { members, capture } = group
        const suggestions = members.map(file => archiveDateFolder(file, capture))
        let reason = reviewReason(group, suggestions)
        for (const [i, file] of members.entries()) {
            if (reason) break
            const folder = suggestions[i]?.folder
            if (!folder) continue
            if (!mountFor(file.path) || mountFor(file.path) !== mountFor(folder)) {
                reason = 'cross-mount'
                break
            }
            if (!occupied.has(folder)) {
                await check()
                try {
                    occupied.set(folder, await occupiedNames(root, folder))
                } catch (error) {
                    if (!['ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)) throw error
                    occupied.set(folder, null)
                }
            }
            if (!occupied.get(folder)) reason = 'unsafe-destination'
        }
        for (const [i, file] of members.entries()) {
            const entry = { path: file.path, sha256: file.sha256, date: capture.date }
            if (reason) operations.push({ ...entry, action: 'review', reason })
            else if (!suggestions[i]) {
                operations.push({ ...entry, action: 'skip', reason: capture.date ? 'already-organized' : 'unknown-date' })
            } else {
                operations.push({ ...entry, action: 'move', folder: suggestions[i].folder, reason: 'group-date' })
            }
        }
    }
    operations.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    const moves = operations.filter(item => item.action === 'move')
    const targets = new Map()
    for (const [folder, entries] of Map.groupBy(moves, item => item.folder)) {
        reserveNames(folder, entries, occupied.get(folder), reserved, targets)
    }
    for (const move of moves) {
        move.target = targets.get(move.path)
        move.renamed = basename(move.target) !== basename(move.path)
    }
    await check()
    signal?.throwIfAborted()
    return { integrity, operations }
}

export async function previewReorganization(dest, { signal } = {}) {
    signal?.throwIfAborted()
    const root = resolve(dest)
    const check = await monitorArchive(root)
    const audit = await auditArchive(root, { signal })
    await check()
    return planReorganization(audit, { check, signal, mountFor: await archiveMountLookup() })
}
