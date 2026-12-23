import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { archive, resolveArchivePaths } from '../utils/archive.js'
import { analyzeInventory } from '../utils/inventory.js'
import { buildImportPlan } from '../utils/importPlan.js'
import { planOperations } from '../utils/planOperations.js'
import { closeMetadataReader } from '../utils/readMetadata.js'
import { monitorStorage } from '../utils/storage.js'

after(closeMetadataReader)

async function setup(t) {
    const dir = await mkdtemp(join(tmpdir(), 'operations-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const sources = ['phone', 'telegram', 'backup'].map(name => join(dir, name))
    for (const root of sources) await mkdir(root)
    return resolveArchivePaths(sources, join(dir, 'archive'))
}

async function plan(roots) {
    const storage = await monitorStorage(roots.sources, roots.dest, [])
    const inventory = await analyzeInventory(roots, storage)
    const result = await planOperations(roots, inventory, storage)
    assert.deepEqual(result.failures, [])
    return result.operations
}

test('plans one operation per source with shared dates and a reserved main path in any scan order', async t => {
    const roots = await setup(t)
    const { sources: [phone, telegram, backup], dest } = roots
    const files = [join(phone, 'notes.txt'), join(telegram, '2022-09-04_123.txt'), join(backup, 'notes.txt')]
    for (const path of files) await writeFile(path, 'same')
    const folder = join(dest, '2022/09')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'notes.txt'), 'unrelated')
    const before = await readdir(dest, { recursive: true })
    const storage = await monitorStorage(roots.sources, dest, [])
    const inventory = await analyzeInventory(roots, storage)
    const result = await planOperations(roots, inventory, storage)
    const { operations } = result
    assert.deepEqual(operations.map(op => op.source), files)
    assert.deepEqual(operations.map(op => op.action), ['copy', 'duplicate', 'duplicate'])
    assert.equal(operations[0].target, join(folder, 'notes_1.txt'))
    for (const op of operations.slice(1)) assert.equal(op.originalTarget, operations[0].target)
    for (const op of operations) {
        assert.deepEqual(op.capture, { status: 'resolved', date: '2022-09-04' })
        assert.equal(op.size, 4n)
        assert.match(op.sha256, /^[a-f0-9]{64}$/)
    }
    const reversed = inventory.groups.slice().reverse().map(group => ({
        ...group, members: group.members.slice().reverse()
    }))
    assert.deepEqual(await planOperations(roots, { groups: reversed }, storage), result)
    assert.deepEqual(await readdir(dest, { recursive: true }), before)
})

test('combines a verified skip, a new duplicate and an unhashed singleton', async t => {
    const roots = await setup(t)
    const { sources: [phone, telegram, backup], dest } = roots
    await writeFile(join(phone, 'first.txt'), 'same')
    await archive(phone, dest, undefined, { dedup: true })
    await writeFile(join(telegram, 'copy.txt'), 'same')
    await writeFile(join(backup, 'other.txt'), 'different')
    const operations = await plan(roots)
    assert.deepEqual(operations.map(op => op.action), ['skip', 'duplicate', 'copy'])
    const [skip, duplicate, copy] = operations
    assert.equal(skip.target, join(dest, 'unknown/first.txt'))
    assert.equal(duplicate.originalTarget, skip.target)
    assert.equal(duplicate.target, join(dest, 'duplicates/unknown/copy.txt'))
    assert.equal(copy.target, join(dest, 'unknown/other.txt'))
    assert.equal(copy.sha256, null)
})

test('a date recommendation leaves the actual archived target and directory tree intact', async t => {
    const roots = await setup(t)
    const { sources: [phone, telegram], dest } = roots
    await writeFile(join(phone, 'notes.txt'), 'same')
    await archive(phone, dest, undefined, { dedup: true })
    await writeFile(join(telegram, '2022-09-04_123.txt'), 'same')
    const before = await readdir(dest, { recursive: true })
    const storage = await monitorStorage(roots.sources, dest, [])
    const inventory = await analyzeInventory(roots, storage)
    const result = await buildImportPlan(roots, inventory, storage)
    const path = join(dest, 'unknown/notes.txt')
    assert.deepEqual(result.operations.map(op => op.action), ['skip', 'duplicate'])
    assert.equal(result.operations[0].target, path)
    assert.equal(result.operations[1].originalTarget, path)
    assert.deepEqual(result.recommendations, [
        { code: 'review-date-folder', path, folder: join(dest, '2022/09'), date: '2022-09-04' }
    ])
    assert.deepEqual(await readdir(dest, { recursive: true }), before)
})

test('a skipped duplicate cannot become the main target after the original disappears', async t => {
    const roots = await setup(t)
    const { sources: [phone, telegram, backup], dest } = roots
    for (const root of [phone, telegram]) await writeFile(join(root, 'photo.txt'), 'same')
    await archive([telegram, phone], dest, undefined, { dedup: true })
    await rm(join(dest, 'unknown/photo.txt'))
    await writeFile(join(backup, 'extra.txt'), 'same')
    const operations = await plan(roots)
    assert.deepEqual(operations.map(op => op.action), ['skip', 'copy', 'duplicate'])
    assert.equal(operations[0].target, join(dest, 'duplicates/unknown/photo.txt'))
    assert.equal(operations[1].target, join(dest, 'unknown/photo.txt'))
    assert.equal(operations[2].originalTarget, operations[1].target)
})

test('preserves inventory failures without inventing operations or creating the archive', async t => {
    const roots = await setup(t)
    const failures = [{ source: 'missing', status: 'failed', error: 'unavailable' }]
    const storage = await monitorStorage(roots.sources, roots.dest, [])
    const result = await planOperations(roots, { groups: [], failures }, storage)
    assert.deepEqual(result, { operations: [], failures })
    await assert.rejects(readdir(roots.dest), { code: 'ENOENT' })
})
