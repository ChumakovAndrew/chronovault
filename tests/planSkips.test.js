import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, link, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { archive, resolveArchivePaths } from '../utils/archive.js'
import { collectInventory, groupByContent, hashCandidates } from '../utils/inventory.js'
import { planSkips } from '../utils/planSkips.js'
import { planTargets } from '../utils/planTargets.js'
import { closeMetadataReader } from '../utils/readMetadata.js'

after(closeMetadataReader)
const options = { check: async () => {} }

async function setup(t, count = 1) {
    const dir = await mkdtemp(join(tmpdir(), 'skip-plan-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const dest = join(dir, 'archive')
    const sources = []
    for (let i = 0; i < count; i++) {
        const root = join(dir, String(i))
        await mkdir(root)
        await writeFile(join(root, 'photo.txt'), 'same')
        sources.push(root)
    }
    return { sources, dest }
}

async function inventory(sources, dest) {
    const roots = await resolveArchivePaths(sources, dest)
    const files = await collectInventory(roots, options)
    const { groups, failures } = groupByContent(await hashCandidates(files, options))
    assert.deepEqual(failures, [])
    return groups
}

test('finds the correct duplicate beyond a free suffix and keeps new source paths distinct', async t => {
    const { sources, dest } = await setup(t, 5)
    const first = await archive(sources.slice(0, 4), dest, undefined, { dedup: true })
    assert.equal(first.duplicates, 3)
    const duplicates = join(dest, 'duplicates', 'unknown')
    await rm(join(duplicates, 'photo_1.txt'))
    const groups = await inventory(sources, dest)
    const expected = new Map([
        [join(sources[0], 'photo.txt'), join(dest, 'unknown/photo.txt')],
        [join(sources[1], 'photo.txt'), join(duplicates, 'photo.txt')],
        [join(sources[3], 'photo.txt'), join(duplicates, 'photo_2.txt')]
    ])
    assert.deepEqual(await planSkips(dest, groups, options), expected)
    groups[0].members.reverse()
    assert.deepEqual(await planSkips(dest, groups, options), expected)

    // The new source has priority, but the deleted name still belongs to its previous owner.
    const roots = { dest, sources: [...sources].reverse() }
    const plan = await planTargets(roots, groups, options)
    assert.deepEqual(plan.skips, expected)
    assert.deepEqual(plan.targets, new Map([
        [join(sources[2], 'photo.txt'), join(duplicates, 'photo_1.txt')],
        [join(sources[4], 'photo.txt'), join(duplicates, 'photo_3.txt')]
    ]))
    await assert.rejects(readFile(join(duplicates, 'photo_1.txt')), { code: 'ENOENT' })
})

test('does not invent ownership for missing journals or create a new archive', async t => {
    const { sources, dest } = await setup(t)
    assert.equal((await planSkips(dest, await inventory(sources, dest), options)).size, 0)
    await assert.rejects(readdir(dest), { code: 'ENOENT' })
    await mkdir(dest)
    await writeFile(join(dest, 'photo.txt'), 'same')
    assert.equal((await planSkips(dest, await inventory(sources, dest), options)).size, 0)
    assert.deepEqual(await readdir(dest), ['photo.txt'])
})

test('rejects changed snapshots and never skips stale content or a hard link to the source', async t => {
    const { sources, dest } = await setup(t)
    await archive(sources, dest)
    const target = join(dest, 'unknown/photo.txt')
    const source = join(sources[0], 'photo.txt')
    const groups = await inventory(sources, dest)
    await writeFile(target, 'different')
    await assert.rejects(planSkips(dest, groups, options), /changed after inventory/)
    await writeFile(target, 'xxxx')
    assert.equal((await planSkips(dest, await inventory(sources, dest), options)).size, 0)
    await writeFile(source, 'xxxx')
    assert.equal((await planSkips(dest, await inventory(sources, dest), options)).size, 0)
    await writeFile(source, 'same')
    await rm(target)
    await link(source, target)
    assert.equal((await planSkips(dest, await inventory(sources, dest), options)).size, 0)
})

test('reads relocated legacy history without creating metadata or repairing a damaged journal', async t => {
    const { sources, dest } = await setup(t)
    await archive(sources, dest)
    const path = join(dest, 'manifest.jsonl')
    const [header, row] = (await readFile(path, 'utf8')).trim().split('\n').map(JSON.parse)
    delete row.archiveId
    row.target = join(dest, row.target)
    await writeFile(path, [header, row].map(item => JSON.stringify(item)).join('\n') + '\n')
    await rm(join(dest, '.archiver'), { recursive: true })
    const moved = dest + '-moved'
    await rename(dest, moved)
    const groups = await inventory(sources, moved)
    assert.equal((await planSkips(moved, groups, options)).get(row.source), join(moved, 'unknown/photo.txt'))
    const journal = join(moved, 'manifest.jsonl')
    await appendFile(journal, '{"partial"')
    const before = await readFile(journal)
    await assert.rejects(planSkips(moved, groups, options), /requires recovery/)
    assert.deepEqual(await readFile(journal), before)
    await assert.rejects(readdir(join(moved, '.archiver')), { code: 'ENOENT' })
})
