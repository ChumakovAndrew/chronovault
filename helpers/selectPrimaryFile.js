// Build once per import using the canonical roots from resolveArchivePaths.
export function createPrimarySelector(sources) {
    const priorities = new Map(sources.map((root, index) => [root, index]))

    return function selectPrimaryFile({ members }) {
        let primary = null
        let best = Infinity
        for (const file of members) {
            // An existing duplicate cannot become a main copy without a separate operation.
            if (file.origin === 'duplicate') continue
            const rank = file.origin === 'archive' ? -1 : priorities.get(file.root)
            if (rank === undefined) throw new Error('Unknown source root: ' + file.root)
            if (rank < best || (rank === best && file.path < primary.path)) {
                primary = file
                best = rank
            }
        }
        return primary
    }
}
