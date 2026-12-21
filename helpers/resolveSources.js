import { access, constants, lstat, realpath } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { rethrowStorageError } from '../utils/storage.js'

function hasAncestor(path, roots) {
    let parent = dirname(path)
    while (parent !== path) {
        if (roots.has(parent)) return true
        path = parent
        parent = dirname(path)
    }
    return false
}

export async function resolveSources(inputs, dest) {
    const roots = new Set()
    const failures = []
    const requested = new Set(inputs.map(path => resolve(path)))
    for (const source of requested) {
        let path
        try {
            if (!(await lstat(source)).isDirectory()) throw new Error('Source must be a directory')
            path = await realpath(source)
            await access(path, constants.R_OK | constants.X_OK)
        } catch (error) {
            rethrowStorageError(error)
            failures.push({ source, status: 'failed', error: error.message })
            continue
        }
        if (path === dest || path.startsWith(join(dest, sep)) || dest.startsWith(join(path, sep))) {
            throw new Error('Directories must not overlap: ' + path + ' and ' + dest)
        }
        roots.add(path)
    }
    const sources = [...roots].filter(path => !hasAncestor(path, roots))
    const omitted = inputs.length - sources.length - failures.length
    return { sources, failures, omitted }
}
