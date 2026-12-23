import { join } from 'node:path'
import { captureDirectoryParts } from './resolveCaptureDate.js'
import { createPrimarySelector } from './selectPrimaryFile.js'

// Candidate directories for deduplicated imports. Existing archive paths stay in place.
export function createDirectoryPlanner({ sources, dest }) {
    const selectPrimary = createPrimarySelector(sources)
    return function planDirectories(group) {
        const primary = selectPrimary(group)
        const parts = captureDirectoryParts(group.capture)
        const main = join(dest, ...parts)
        const duplicates = join(dest, 'duplicates', ...parts)
        const directories = new Map()
        for (const file of group.members) {
            if (file.origin !== 'source') continue
            directories.set(file.path, file === primary ? main : duplicates)
        }
        return { primary, directories }
    }
}
