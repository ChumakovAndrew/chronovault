import { join, sep } from 'node:path'

// Fold completed moves in journal order. Keep references to the current duplicate
// entries so changing an original costs only the number of copies linked to it.
export function createRelocationHistory(root, report) {
    const entries = new Map()
    const references = new Map()
    const applied = new Map()
    const sharedMoves = new Map()
    const prefix = join(root, 'duplicates') + sep

    function add(entry) {
        const previous = entries.get(entry.path)
        if (previous?.originalTarget) {
            const copies = references.get(previous.originalTarget)
            copies.delete(previous)
            if (!copies.size) references.delete(previous.originalTarget)
        }
        entries.set(entry.path, entry)
        if (entry.originalTarget) {
            if (!references.has(entry.originalTarget)) references.set(entry.originalTarget, new Set())
            references.get(entry.originalTarget).add(entry)
        }
    }

    function move({ previousTarget, target, operationId, bytes, sha256, reason, movedAt }) {
        const signature = JSON.stringify([previousTarget, target, bytes, sha256, reason, movedAt])
        if (applied.has(operationId)) {
            if (applied.get(operationId) !== signature) throw new Error('Conflicting relocation ID')
            return
        }
        const entry = entries.get(previousTarget)
        const duplicate = previousTarget.startsWith(prefix)
        // The duplicate journal only carries references to primary files.
        if (!report || duplicate) {
            if (!entry || entry.bytes !== BigInt(bytes) || entry.sha256 !== sha256) {
                throw new Error('Relocation does not match recorded content')
            }
        }
        if (entries.has(target) || references.get(target)?.size) throw new Error('Relocation target already registered')
        const linked = references.get(previousTarget)
        if (linked) {
            for (const copy of linked) {
                if (copy.sha256 !== sha256 || copy.bytes !== BigInt(bytes)) {
                    throw new Error('Relocation conflicts with duplicate history')
                }
            }
            for (const copy of linked) copy.originalTarget = target
            references.delete(previousTarget)
            references.set(target, linked)
        }
        if (entry) {
            entries.delete(previousTarget)
            entry.path = target
            entry.relocated = true
            entries.set(target, entry)
        }
        applied.set(operationId, signature)
        if (duplicate || linked) sharedMoves.set(operationId, { previousTarget, target, signature })
    }
    return { entries, add, move, sharedMoves }
}
