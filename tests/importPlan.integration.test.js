import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { archive, resolveArchivePaths } from '../utils/archive.js'
import { buildImportPlan } from '../utils/importPlan.js'
import { analyzeInventory } from '../utils/inventory.js'
import { closeMetadataReader } from '../utils/readMetadata.js'
import { monitorStorage } from '../utils/storage.js'

after(closeMetadataReader)

async function collection(t, names) {
    const dir = await mkdtemp(join(tmpdir(), 'import-plan-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const dest = join(dir, 'archive')
    const sources = []
    for (const name of names) {
        const root = join(dir, String(sources.length))
        await mkdir(root)
        await writeFile(join(root, name), 'same')
        sources.push(root)
    }
    return { sources, dest }
}

async function preview(sources, dest) {
    const roots = await resolveArchivePaths(sources, dest)
    const storage = await monitorStorage(roots.sources, roots.dest, [])
    return buildImportPlan(roots, await analyzeInventory(roots, storage), storage)
}

async function snapshot(dest) {
    const entries = (await readdir(dest, { recursive: true })).sort()
    const manifest = await readFile(join(dest, 'manifest.jsonl'))
    const duplicates = await readFile(join(dest, 'duplicates.jsonl'))
    return { entries, manifest, duplicates }
}

test('plans three identical files without creating the archive, then skips all after import', async t => {
    const name = '2022-09-04_123.txt'
    const { sources, dest } = await collection(t, Array(3).fill(name))
    const first = await preview(sources, dest)
    assert.deepEqual(first.failures, [])
    assert.deepEqual(first.operations.map(op => op.action), ['copy', 'duplicate', 'duplicate'])
    const targets = [
        join(dest, '2022/09', name),
        join(dest, 'duplicates/2022/09', name),
        join(dest, 'duplicates/2022/09/2022-09-04_123_1.txt')
    ]
    assert.deepEqual(first.operations.map(op => op.target), targets)
    const [volume] = first.space.filesystems.values()
    assert.equal(volume.copyBytes, 4n)
    assert.equal(volume.duplicateBytes, 8n)
    assert.ok(first.space.requiredBytes >= 12n)
    assert.deepEqual((await preview(sources, dest)).operations, first.operations)
    await assert.rejects(readdir(dest), { code: 'ENOENT' })

    await archive(sources, dest, undefined, { dedup: true })
    const before = await snapshot(dest)
    const repeat = await preview(sources, dest)
    assert.deepEqual(repeat.operations.map(op => op.action), ['skip', 'skip', 'skip'])
    assert.deepEqual(repeat.operations.map(op => op.target), targets)
    assert.equal(repeat.space.requiredBytes, 0n)
    assert.deepEqual(repeat.blockers, [])
    assert.deepEqual(await snapshot(dest), before)
})

test('a gap in duplicate numbering requires space only for the missing copy', async t => {
    const { sources, dest } = await collection(t, Array(4).fill('photo.txt'))
    await archive(sources, dest, undefined, { dedup: true })
    const folder = join(dest, 'duplicates/unknown')
    const missing = join(folder, 'photo_1.txt')
    await rm(missing)
    const before = await snapshot(dest)
    const { operations, space } = await preview(sources, dest)
    assert.deepEqual(operations.map(op => op.action), ['skip', 'skip', 'duplicate', 'skip'])
    assert.equal(operations[2].target, missing)
    assert.equal(operations[2].originalTarget, join(dest, 'unknown/photo.txt'))
    assert.equal(operations[3].target, join(folder, 'photo_2.txt'))
    const [volume] = space.filesystems.values()
    assert.equal(volume.copyBytes, 0n)
    assert.equal(volume.duplicateBytes, 4n)
    assert.deepEqual(await snapshot(dest), before)
})

test('keeps a missing source separate from a date conflict across available sources', async t => {
    const names = ['2022-09-04_123.txt', '2023-01-01_456.txt']
    const { sources, dest } = await collection(t, names)
    const missing = join(sources[0], '..', 'missing')
    const plan = await preview([...sources, missing], dest)
    assert.deepEqual(plan.failures.map(item => item.source), [missing])
    assert.deepEqual(plan.operations.map(op => op.target), [
        join(dest, 'unknown', names[0]), join(dest, 'duplicates/unknown', names[1])
    ])
    const conflicts = plan.warnings.filter(item => item.code === 'date-conflict')
    assert.equal(conflicts.length, 1)
    assert.deepEqual(conflicts[0].paths, sources.map((root, i) => join(root, names[i])))
    assert.deepEqual(plan.recommendations, [])
    await assert.rejects(readdir(dest), { code: 'ENOENT' })
})
