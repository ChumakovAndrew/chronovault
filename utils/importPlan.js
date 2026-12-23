import { dirname, join, relative } from 'node:path'
import { captureDirectoryParts } from '../helpers/resolveCaptureDate.js'
import { describeGroupDate } from '../helpers/resolveGroupDate.js'
import { planOperations } from './planOperations.js'
import { planSpace } from './planSpace.js'

function reviewDates(groups, warnings, recommendations) {
    for (const { members, capture } of groups) {
        if (!members.some(file => file.origin === 'source')) continue
        if (capture.status !== 'resolved') {
            const paths = members.filter(file => file.origin === 'source').map(file => file.path).sort()
            if (capture.status === 'unknown') warnings.push({ code: 'unknown-date', paths })
            else {
                const code = capture.status === 'conflict' ? 'date-conflict' : 'date-disagreement'
                warnings.push({ code, paths, ...describeGroupDate(members) })
            }
        }
        const parts = capture.date && captureDirectoryParts(capture)
        for (const file of members) {
            if (file.warning) warnings.push({ code: 'metadata-warning', path: file.path, message: file.warning })
            if (!capture.date || file.origin === 'source') continue
            const base = file.origin === 'duplicate' ? join(file.root, 'duplicates') : file.root
            const current = dirname(file.path)
            // Leave custom archive layouts alone. Suggestions never reserve or move a file.
            if (!/^(?:unknown|\d{4}\/(?:0[1-9]|1[0-2]))$/.test(relative(base, current))) continue
            const folder = join(base, ...parts)
            if (current !== folder) {
                recommendations.push({ code: 'review-date-folder', path: file.path, folder, date: capture.date })
            }
        }
    }
}

function byPath(a, b) {
    const left = a.path ?? a.paths[0]
    const right = b.path ?? b.paths[0]
    return left < right ? -1 : left > right ? 1 : 0
}

export function reviewPlan(groups, space, { destination, topology }) {
    const blockers = []
    const warnings = []
    const recommendations = []
    for (const [deviceId, volume] of space.filesystems) {
        if (volume.shortfallBytes > 0n) {
            blockers.push({ code: 'insufficient-space', deviceId, shortfallBytes: volume.shortfallBytes })
        }
    }
    for (const [folder, code] of space.blocked) blockers.push({ code, folder })
    reviewDates(groups, warnings, recommendations)
    if (destination.hardLinks === 'unknown') warnings.push({ code: 'unknown-hard-links', path: destination.path })
    for (const { disk, paths } of topology.shared) {
        if (paths.includes(destination.path)) warnings.push({ code: 'shared-disk', disk, paths })
    }
    for (const path of topology.unknown) warnings.push({ code: 'unknown-disk', path })
    return { blockers, warnings: warnings.sort(byPath), recommendations: recommendations.sort(byPath) }
}

// Read-only deduplicated import plan. Inventory failures remain separate from storage blockers.
export async function buildImportPlan(roots, inventory, storage) {
    const plan = await planOperations(roots, inventory, storage)
    const space = await planSpace(roots.dest, plan, storage)
    const review = reviewPlan(inventory.groups, space, storage.plan)
    return { ...plan, space, ...review }
}
