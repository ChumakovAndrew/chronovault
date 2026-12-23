import { lstat, readdir } from 'node:fs/promises'
import { basename, join, parse, relative, sep } from 'node:path'
import { createDirectoryPlanner } from '../helpers/planDirectories.js'
import { targetName } from './archivePaths.js'
import { planHistory } from './planSkips.js'

// Inventory excludes symlinks and directories, but their names are still occupied.
export async function occupiedNames(dest, folder) {
    let current = dest
    for (const part of ['', ...relative(dest, folder).split(sep)]) {
        current = join(current, part)
        const stats = await lstat(current).catch(error => {
            if (error.code !== 'ENOENT') throw error
        })
        if (!stats) return new Set()
        if (!stats.isDirectory()) throw Object.assign(new Error('Unsafe directory ' + current), { code: 'ENOTDIR' })
    }
    return new Set(await readdir(folder))
}

export function reserveNames(folder, files, occupied, owners, targets) {
    const pending = new Map()
    // Give original names priority over generated suffixes.
    for (const { path } of files) {
        const name = basename(path)
        const target = join(folder, name)
        if (!occupied.has(name) && (!owners.has(target) || owners.get(target) === path)) {
            occupied.add(name)
            targets.set(path, target)
        } else {
            if (!pending.has(name)) pending.set(name, [])
            pending.get(name).push(path)
        }
    }
    for (const [base, paths] of pending) {
        const parsed = parse(base)
        const held = new Map()
        let suffix = 0
        for (const source of paths) {
            // A lower suffix may have been reserved for this source during an earlier import.
            let name = held.get(source)
            while (!name) {
                const candidate = targetName(parsed, ++suffix)
                if (occupied.has(candidate)) continue
                const target = join(folder, candidate)
                const owner = owners.get(target)
                if (owners.has(target) && owner !== source) {
                    if (!held.has(owner)) held.set(owner, candidate)
                    continue
                }
                name = candidate
            }
            occupied.add(name)
            targets.set(source, join(folder, name))
        }
    }
}

// Return planned paths only. Publication still requires an exclusive filesystem operation.
export async function planTargets(roots, groups, options) {
    const { dest, sources } = roots
    const { skips, owners } = await planHistory(dest, groups, options)
    const directories = createDirectoryPlanner(roots)
    const order = new Map(sources.map((root, index) => [root, index]))
    const entries = []
    for (const group of groups) {
        // A skipped source may only have a surviving duplicate. It cannot supply a new main copy.
        const members = group.members.filter(file => file.origin !== 'source' || !skips.has(file.path))
        const plan = directories({ ...group, members })
        for (const file of group.members) {
            if (file.origin !== 'source') continue
            entries.push({ file, group, primary: plan.primary, folder: plan.directories.get(file.path) })
        }
    }
    // Use one stable order for both filename allocation and eventual operations.
    entries.sort(({ file: a }, { file: b }) => order.get(a.root) - order.get(b.root) ||
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    const folders = new Map()
    for (const { file, folder } of entries) {
        if (skips.has(file.path)) continue
        if (!folders.has(folder)) folders.set(folder, [])
        folders.get(folder).push(file)
    }
    const targets = new Map()
    for (const folder of [...folders.keys()].sort()) {
        options.signal?.throwIfAborted()
        await options.check()
        reserveNames(folder, folders.get(folder), await occupiedNames(dest, folder), owners, targets)
    }
    await options.check()
    options.signal?.throwIfAborted()
    return { targets, skips, entries }
}
