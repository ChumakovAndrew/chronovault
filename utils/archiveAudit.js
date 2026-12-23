import { resolve } from 'node:path'
import { archiveDateFolder } from '../helpers/archiveDateFolder.js'
import { describeGroupDate } from '../helpers/resolveGroupDate.js'
import { auditIntegrity } from './auditIntegrity.js'
import { analyzeHashedInventory } from './inventory.js'
import { monitorArchive } from './storage.js'

export function reviewArchiveGroups(groups) {
    const findings = []
    const totals = { groups: groups.length, duplicateGroups: 0, extraPaths: 0, unknownDates: 0, conflicts: 0, folders: 0 }
    for (const { members, capture } of groups) {
        const primary = members.filter(file => file.origin === 'archive')
        if (members.length > 1) {
            totals.duplicateGroups++
            totals.extraPaths += members.length - 1
            const physical = new Set(members.map(file => file.dev + ':' + file.ino))
            if (physical.size < members.length) {
                findings.push({ code: 'shared-inode', paths: members.map(file => file.path), copies: physical.size })
            }
        }
        if (!primary.length) {
            // A missing, inaccessible or modified original may still exist under a different hash.
            findings.push({ code: 'no-matching-original', paths: members.map(file => file.path) })
        } else if (primary.length > 1) {
            findings.push({ code: 'multiple-originals', paths: primary.map(file => file.path) })
        }
        const suggestions = []
        for (const file of members) {
            if (file.warning) findings.push({ code: 'metadata-warning', path: file.path, message: file.warning })
            const suggestion = archiveDateFolder(file, capture)
            if (suggestion?.folder) suggestions.push(suggestion)
            else if (suggestion) findings.push(suggestion)
        }
        if (capture.status === 'unknown') totals.unknownDates++
        if (capture.status === 'conflict') totals.conflicts++
        if (capture.status === 'conflict' || capture.status === 'resolved-by-priority' || suggestions.length) {
            const { evidence } = describeGroupDate(members)
            const code = capture.status === 'conflict' ? 'date-conflict' :
                capture.status === 'resolved-by-priority' ? 'date-disagreement' : 'group-date'
            findings.push({ code, date: capture.date, evidence })
            totals.folders += suggestions.length
            findings.push(...suggestions)
        }
    }
    return { findings, totals }
}

export async function auditArchive(dest, { signal } = {}) {
    signal?.throwIfAborted()
    const root = resolve(dest)
    const check = await monitorArchive(root)
    const integrity = await auditIntegrity(root, { signal })
    await check()
    const { groups } = await analyzeHashedInventory({ files: integrity.files }, { check, signal })
    await check()
    signal?.throwIfAborted()
    return { integrity, groups, ...reviewArchiveGroups(groups) }
}
