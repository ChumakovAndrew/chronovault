import { planTargets } from './planTargets.js'

// Consume the analyzed inventory without rescanning files or writing to the archive.
export async function planOperations(roots, { groups, failures = [] }, options) {
    const { entries, targets, skips } = await planTargets(roots, groups, options)
    const operations = entries.map(({ file, group, primary }) => {
        const source = file.path
        const skipped = skips.has(source)
        const target = skipped ? skips.get(source) : targets.get(source)
        const action = skipped ? 'skip' : file === primary ? 'copy' : 'duplicate'
        const operation = { action, source, target, size: file.size, sha256: group.sha256, capture: group.capture }
        if (action === 'duplicate') {
            operation.originalTarget = primary.origin === 'archive' ? primary.path : targets.get(primary.path)
        }
        return operation
    })
    return { operations, failures }
}
